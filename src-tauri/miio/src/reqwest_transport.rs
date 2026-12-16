use crate::transport::{
    CookieJar, HttpBody, HttpMethod, HttpRequest, HttpResponse, HttpTransport, TransportError,
};
use anyhow::anyhow;
use reqwest::cookie::{CookieStore, Jar};
use reqwest::{redirect, Client, Method, Url};
use std::time::Duration;

impl CookieJar for Jar {
    fn add_cookie(&self, cookie: &str, url: &Url) {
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
    client: Client,
}

impl ReqwestTransport {
    pub fn new() -> anyhow::Result<Self> {
        let client = Client::builder()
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
}

impl HttpTransport for ReqwestTransport {
    type Jar = Jar;

    async fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
        let response = self.prepare(request).send().await.map_err(|err| {
            if err.is_timeout() {
                TransportError::Timeout
            } else if err.is_connect() {
                TransportError::Connection
            } else {
                TransportError::Request
            }
        })?;
        let status = response.status().as_u16();
        let headers = response
            .headers()
            .iter()
            .filter_map(|(key, value)| Some((key.to_string(), value.to_str().ok()?.to_owned())))
            .collect();
        let body = response
            .bytes()
            .await
            .map_err(|_| TransportError::Response)?
            .to_vec();
        Ok(HttpResponse {
            status,
            headers,
            body,
        })
    }
}

/// Install on every desktop log target. The cookie store logs non-Secure
/// Set-Cookie values at debug level, and HTTP traces can include redirect URLs.
pub fn filter_http_logs(metadata: &log::Metadata<'_>) -> bool {
    !matches!(
        metadata.target().split("::").next(),
        Some("cookie_store" | "reqwest" | "hyper" | "hyper_util" | "h2")
    )
}
