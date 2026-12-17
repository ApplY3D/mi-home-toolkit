//! The proxy returns one upstream exchange at a time. Only miio follows redirects.
use cookie_store::{Cookie, CookieDomain, CookieStore};
use gloo_timers::future::sleep;
use js_sys::{Array, Uint8Array};
use miio::transport::{
    CookieJar, HttpBody, HttpMethod, HttpRequest, HttpResponse, HttpTransport, TransportError,
};
use std::{cell::RefCell, collections::BTreeMap, time::Duration};
use url::{form_urlencoded, Position, Url};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::JsFuture;
use web_sys::{
    AbortController, Headers, ReadableStreamDefaultReader, ReadableStreamReadResult, RequestCache,
    RequestCredentials, RequestInit, RequestRedirect, Response,
};

#[derive(Default)]
pub struct LoginCookies(RefCell<CookieStore>);

impl CookieJar for LoginCookies {
    fn add_cookie(&self, value: &str, url: &Url) {
        let Ok(cookie) = Cookie::parse(value, url) else {
            return;
        };
        // Never share a cookie across the Xiaomi account and STS domains.
        if matches!(&cookie.domain, CookieDomain::Suffix(d) if !d.contains('.')) {
            return;
        }
        let _ = self.0.borrow_mut().insert(cookie.into_owned(), url);
    }

    fn cookie_header(&self, url: &Url) -> String {
        self.0
            .borrow()
            .get_request_values(url)
            .map(|(name, value)| format!("{name}={value}"))
            .collect::<Vec<_>>()
            .join("; ")
    }
}

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(catch)]
    async fn fetch(url: &str, init: &RequestInit) -> Result<Response, JsValue>;
}

// Dropping the login future also interrupts a fetch or a pending body read.
struct Pending(Option<AbortController>);

impl Drop for Pending {
    fn drop(&mut self) {
        if let Some(controller) = &self.0 {
            controller.abort();
        }
    }
}

#[derive(Clone)]
pub struct BrowserTransport;

impl HttpTransport for BrowserTransport {
    type Jar = LoginCookies;

    async fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
        let limit = request.response_limit;
        let (url, init) = prepare(request).map_err(|_| TransportError::Request)?;
        let controller = AbortController::new().map_err(|_| TransportError::Request)?;
        init.set_signal(Some(&controller.signal()));
        let mut pending = Pending(Some(controller));
        tokio::select! {
            biased;
            result = exchange(&url, &init, limit) => {
                if result.is_ok() || limit.is_none() {
                    pending.0 = None;
                }
                result
            }
            _ = sleep(Duration::from_secs(30)) => Err(TransportError::Timeout),
        }
    }
}

fn prepare(request: HttpRequest) -> Result<(String, RequestInit), JsValue> {
    let mut target = Url::parse(&request.url).map_err(|_| JsValue::NULL)?;
    if !request.query.is_empty() {
        target.query_pairs_mut().extend_pairs(request.query);
    }
    let url = format!(
        "http://localhost:1304{}",
        &target[Position::BeforePath..Position::AfterQuery]
    );
    let init = RequestInit::new();
    init.set_method(match request.method {
        HttpMethod::Get => "GET",
        HttpMethod::Post => "POST",
    });
    init.set_cache(RequestCache::NoStore);
    init.set_credentials(RequestCredentials::Omit);
    init.set_redirect(RequestRedirect::Error);

    let mut overrides: BTreeMap<_, _> = request.headers.into_iter().collect();
    match request.body {
        HttpBody::None => {}
        HttpBody::Form(fields) => {
            let body = form_urlencoded::Serializer::new(String::new())
                .extend_pairs(fields)
                .finish();
            overrides.insert(
                "content-type".into(),
                "application/x-www-form-urlencoded".into(),
            );
            init.set_body_opt_str(Some(&body));
        }
        HttpBody::Raw { content_type, data } => {
            overrides.insert("content-type".into(), content_type);
            init.set_body_opt_str(Some(&data));
        }
    }
    let headers = Headers::new()?;
    headers.set("x-uproxy-target", &target.origin().ascii_serialization())?;
    headers.set("x-uproxy-redirects", "manual")?;
    headers.set("x-uproxy-headers-mode", "exact")?;
    headers.set("x-uproxy-expose-headers", "extension-pragma")?;
    headers.set(
        "x-uproxy-headers",
        &serde_json::to_string(&overrides).map_err(|_| JsValue::NULL)?,
    )?;
    init.set_headers_headers(&headers);
    Ok((url, init))
}

// Bound decoded bytes even without Content-Length. Pending aborts the
// fetch if the stream is too large or stalls before the last chunk.
async fn limited_body(
    response: &Response,
    limit: usize,
) -> Result<Option<Vec<u8>>, TransportError> {
    let Some(stream) = response.body() else {
        return Ok(None);
    };
    let reader: ReadableStreamDefaultReader = stream.get_reader().unchecked_into();
    let mut body = Vec::new();
    loop {
        let result: ReadableStreamReadResult = JsFuture::from(reader.read())
            .await
            .map_err(|_| TransportError::Response)?
            .unchecked_into();
        if result.get_done() == Some(true) {
            return Ok(Some(body));
        }
        let chunk: Uint8Array = result
            .get_value()
            .dyn_into()
            .map_err(|_| TransportError::Response)?;
        let offset = body.len();
        let len = chunk.length() as usize;
        if len > limit - offset {
            return Err(TransportError::Response);
        }
        body.resize(offset + len, 0);
        chunk.copy_to(&mut body[offset..]);
    }
}

async fn exchange(
    url: &str,
    init: &RequestInit,
    limit: Option<usize>,
) -> Result<HttpResponse, TransportError> {
    let response = fetch(url, init)
        .await
        .map_err(|_| TransportError::Connection)?;
    let body = if let Some(limit) = limit {
        limited_body(&response, limit).await?
    } else {
        let buffer = response
            .array_buffer()
            .map_err(|_| TransportError::Response)?;
        let bytes = JsFuture::from(buffer)
            .await
            .map_err(|_| TransportError::Response)?;
        Some(Uint8Array::new(&bytes).to_vec())
    };
    let fields: Vec<(String, String)> =
        serde_wasm_bindgen::from_value(Array::from(&response.headers().entries()).into())
            .map_err(|_| TransportError::Response)?;
    let mut status = response.status();
    let mut headers = Vec::new();
    for (key, value) in fields {
        match key.as_str() {
            "x-uproxy-status" => {
                if let Ok(code @ 100..=599) = value.parse() {
                    status = code;
                }
            }
            "x-uproxy-redirect-location" => headers.insert(0, ("Location".into(), value)),
            "x-uproxy-set-cookies" => {
                // Expires dates contain commas. Only the proxy's JSON array separates fields.
                let cookies: Vec<String> =
                    serde_json::from_str(&value).map_err(|_| TransportError::Response)?;
                headers.extend(cookies.into_iter().map(|v| ("Set-Cookie".into(), v)));
            }
            _ if key.starts_with("x-uproxy-") => {}
            _ => headers.push((key, value)),
        }
    }
    // A null stream can be a bodyless server error. Use the effective
    // status after proxy headers, never mask a failed or oversized stream.
    let body = match body {
        Some(bytes) => bytes,
        None if (500..600).contains(&status) => Vec::new(),
        None => return Err(TransportError::Response),
    };
    Ok(HttpResponse {
        status,
        headers,
        body,
    })
}
