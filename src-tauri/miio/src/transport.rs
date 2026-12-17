//! A transport executes exactly one exchange. Login owns the cookie scope and
//! follows redirects explicitly so intermediate headers are never hidden.
use std::future::Future;
use url::Url;

#[cfg(not(target_arch = "wasm32"))]
pub(crate) use std::marker::{Send as MaybeSend, Sync as MaybeSync};
#[cfg(target_arch = "wasm32")]
mod local {
    pub trait MaybeSend {}
    pub trait MaybeSync {}
    impl<T: ?Sized> MaybeSend for T {}
    impl<T: ?Sized> MaybeSync for T {}
}
#[cfg(target_arch = "wasm32")]
pub(crate) use local::{MaybeSend, MaybeSync};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HttpMethod {
    Get,
    Post,
}

pub enum HttpBody {
    None,
    Form(Vec<(String, String)>),
    Raw { content_type: String, data: String },
}

/// One exchange, including any credentials needed by the destination.
/// Requests and responses deliberately omit Debug and Serialize.
///
/// ```
/// use miio::transport::{HttpMethod, HttpRequest};
/// let request = HttpRequest::get("https://example.invalid").query("sid", "xiaomiio");
/// assert_eq!(request.method, HttpMethod::Get);
/// ```
pub struct HttpRequest {
    pub method: HttpMethod,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub query: Vec<(String, String)>,
    pub body: HttpBody,
    /// Stop reading the response as soon as it exceeds this many bytes.
    pub response_limit: Option<usize>,
}

impl HttpRequest {
    pub fn get(url: impl Into<String>) -> Self {
        Self {
            method: HttpMethod::Get,
            url: url.into(),
            headers: Vec::new(),
            query: Vec::new(),
            body: HttpBody::None,
            response_limit: None,
        }
    }

    pub fn post(url: impl Into<String>) -> Self {
        Self {
            method: HttpMethod::Post,
            ..Self::get(url)
        }
    }

    pub fn header(mut self, key: &str, value: impl Into<String>) -> Self {
        self.headers.push((key.into(), value.into()));
        self
    }

    pub fn query(mut self, key: &str, value: impl Into<String>) -> Self {
        self.query.push((key.into(), value.into()));
        self
    }

    pub fn form(mut self, fields: &[(&str, &str)]) -> Self {
        self.body = HttpBody::Form(fields.iter().map(|&(k, v)| (k.into(), v.into())).collect());
        self
    }

    pub fn raw_body(mut self, content_type: &str, data: String) -> Self {
        self.body = HttpBody::Raw {
            content_type: content_type.into(),
            data,
        };
        self
    }
}

pub struct HttpResponse {
    pub status: u16,
    /// Preserve repeated fields, particularly Set-Cookie.
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl HttpResponse {
    pub fn is_success(&self) -> bool {
        (200..300).contains(&self.status)
    }

    pub fn is_redirect(&self) -> bool {
        matches!(self.status, 301 | 302 | 303 | 307 | 308)
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

pub trait CookieJar: Default + MaybeSend + MaybeSync {
    fn add_cookie(&self, cookie: &str, url: &Url);
    fn cookie_header(&self, url: &Url) -> String;

    fn store_response(&self, url: &Url, response: &HttpResponse) {
        for (key, value) in &response.headers {
            if key.eq_ignore_ascii_case("set-cookie") {
                self.add_cookie(value, url);
            }
        }
    }
}

/// Native transports and jars must be `Send + Sync`. The `execute` future must be `Send`.
/// On wasm32 these bounds are empty so JS handles can stay on the event loop.
pub trait HttpTransport: MaybeSend + MaybeSync {
    type Jar: CookieJar;

    /// Never automatically follow redirects or resend a request after an error.
    fn execute(
        &self,
        request: HttpRequest,
    ) -> impl Future<Output = Result<HttpResponse, TransportError>> + MaybeSend;
}

/// Safe categories that can cross the protocol boundary. Other transport
/// errors may include a full URL or response and must be discarded.
#[derive(Debug)]
pub enum TransportError {
    Timeout,
    Connection,
    Request,
    Response,
}

impl std::fmt::Display for TransportError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Timeout => "request timed out",
            Self::Connection => "connection failed",
            Self::Request => "network request failed",
            Self::Response => "response body unavailable",
        })
    }
}

impl std::error::Error for TransportError {}
