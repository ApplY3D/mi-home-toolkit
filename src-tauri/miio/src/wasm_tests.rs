//! Compile the browser-facing API with thread-local state, without a JS adapter.
use crate::{CookieJar, HttpRequest, HttpResponse, HttpTransport, MiCloudProtocol, TransportError};
use std::cell::{Cell, RefCell};
use std::rc::Rc;
use url::Url;

#[derive(Default)]
struct LocalJar(Rc<RefCell<String>>);

impl CookieJar for LocalJar {
    fn add_cookie(&self, cookie: &str, _: &Url) {
        self.0.replace(cookie.into());
    }

    fn cookie_header(&self, _: &Url) -> String {
        self.0.borrow().clone()
    }
}

#[derive(Default)]
struct LocalTransport(Rc<Cell<Option<HttpResponse>>>);

impl HttpTransport for LocalTransport {
    type Jar = LocalJar;

    async fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        self.0.take().ok_or(TransportError::Connection)
    }
}

#[test]
fn interactive_login_accepts_local_transport_and_handler() {
    let mut client = MiCloudProtocol::new(LocalTransport::default());
    let pending = Rc::new(Cell::new(None));
    let handler = move |_, reply| pending.set(Some(reply));
    let _login = client.login_with_challenges("sample@example.invalid", "dummy", &handler);
}
