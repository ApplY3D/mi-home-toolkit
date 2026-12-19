use crate::transport::{
    CookieJar, HttpBody, HttpMethod, HttpRequest, HttpResponse, HttpTransport, TransportError,
};
use anyhow::anyhow;
use cookie_store::{Cookie, CookieDomain};
use flate2::read::GzDecoder;
use reqwest::cookie::{CookieStore, Jar};
use reqwest::{redirect, Client, Method, Url};
use std::{io::Read, time::Duration};

impl CookieJar for Jar {
    fn add_cookie(&self, cookie: &str, url: &Url) {
        // The default Jar has no public suffix list. As in the browser,
        // reject Domain=.com before an account cookie can reach STS.
        let Ok(parsed) = Cookie::parse(cookie, url) else {
            return;
        };
        if matches!(parsed.domain, CookieDomain::Suffix(d) if !d.contains('.')) {
            return;
        }
        self.add_cookie_str(cookie, url);
    }

    fn cookie_header(&self, url: &Url) -> String {
        self.cookies(url)
            .and_then(|value| value.to_str().ok().map(str::to_owned))
            .unwrap_or_default()
    }
}

/// One reusable client. The protocol inspects each redirect before deciding
/// whether to make another GET, even when the response contains a Location.
#[derive(Clone)]
pub struct ReqwestTransport {
    pub(crate) client: Client,
}

impl ReqwestTransport {
    pub fn new() -> anyhow::Result<Self> {
        let client = Client::builder()
            // reqwest 0.12.15 can transparently replay reusable POST bodies
            // on HTTP/2 GOAWAY or REFUSED_STREAM. Keep one exchange per send.
            .http1_only()
            .redirect(redirect::Policy::none())
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|_| anyhow!("Failed to initialize HTTP client"))?;
        Ok(Self { client })
    }

    pub(crate) fn prepare(&self, request: HttpRequest) -> reqwest::RequestBuilder {
        let method = match request.method {
            HttpMethod::Get => Method::GET,
            HttpMethod::Post => Method::POST,
        };
        let mut builder = self.client.request(method, request.url);
        for (key, value) in request.headers {
            builder = builder.header(key, value);
        }
        if !request.query.is_empty() {
            builder = builder.query(&request.query);
        }
        match request.body {
            HttpBody::None => builder,
            HttpBody::Form(fields) => builder.form(&fields),
            HttpBody::Raw { content_type, data } => builder
                .header(reqwest::header::CONTENT_TYPE, content_type)
                .body(data),
        }
    }

    pub(crate) async fn receive(
        response: reqwest::Response,
    ) -> Result<HttpResponse, TransportError> {
        Self::receive_limited(response, usize::MAX).await
    }

    async fn receive_limited(
        mut response: reqwest::Response,
        limit: usize,
    ) -> Result<HttpResponse, TransportError> {
        let status = response.status().as_u16();
        let headers = response
            .headers()
            .iter()
            .filter_map(|(key, value)| Some((key.to_string(), value.to_str().ok()?.to_owned())))
            .collect();
        // The total request deadline still applies after the headers arrive.
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|err| {
            if err.is_timeout() {
                TransportError::Timeout
            } else {
                TransportError::Response
            }
        })? {
            if chunk.len() > limit - body.len() {
                return Err(TransportError::Response);
            }
            body.extend_from_slice(&chunk);
        }
        Ok(HttpResponse {
            status,
            headers,
            body,
        })
    }
}

impl HttpTransport for ReqwestTransport {
    type Jar = Jar;

    async fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
        let limit = request.response_limit;
        let gzip = request
            .headers
            .iter()
            .any(|(name, value)| name == "Accept-Encoding" && value == "gzip");
        let response = self.prepare(request).send().await.map_err(|err| {
            if err.is_timeout() {
                TransportError::Timeout
            } else if err.is_connect() {
                TransportError::Connection
            } else {
                TransportError::Request
            }
        })?;
        match limit {
            Some(limit) => {
                let mut response = Self::receive_limited(response, limit).await?;
                if gzip {
                    decode(&mut response, limit)?;
                }
                Ok(response)
            }
            None => Self::receive(response).await,
        }
    }
}

// The checksum at the end also catches a body that was cut short.
fn decode(response: &mut HttpResponse, limit: usize) -> Result<(), TransportError> {
    let encoding = response
        .headers
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case("content-encoding"))
        .map(|(_, value)| value.trim().to_ascii_lowercase());
    match encoding.as_deref() {
        None | Some("" | "identity") => return Ok(()),
        Some("gzip") => {}
        Some(_) => return Err(TransportError::Response),
    }
    let mut body = Vec::new();
    GzDecoder::new(response.body.as_slice())
        .take(limit as u64 + 1)
        .read_to_end(&mut body)
        .map_err(|_| TransportError::Response)?;
    if body.len() > limit {
        return Err(TransportError::Response);
    }
    response.body = body;
    Ok(())
}

/// Install on every desktop log target. The cookie store logs non-Secure
/// Set-Cookie values at debug level, and HTTP traces can include redirect URLs.
pub fn filter_http_logs(metadata: &log::Metadata<'_>) -> bool {
    !matches!(
        metadata.target().split("::").next(),
        Some("cookie_store" | "reqwest" | "hyper" | "hyper_util" | "h2")
    )
}
