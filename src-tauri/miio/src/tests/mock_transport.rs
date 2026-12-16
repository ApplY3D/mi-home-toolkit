use crate::transport::{HttpBody, HttpRequest, HttpResponse, HttpTransport, TransportError};
use std::{collections::VecDeque, sync::Mutex};

#[derive(Default)]
pub(super) struct ScriptedTransport {
    responses: Mutex<VecDeque<Result<HttpResponse, TransportError>>>,
    requests: Mutex<Vec<HttpRequest>>,
}

impl ScriptedTransport {
    pub fn new(responses: Vec<HttpResponse>) -> Self {
        Self {
            responses: Mutex::new(responses.into_iter().map(Ok).collect()),
            ..Self::default()
        }
    }

    pub fn append_failure(&self, error: TransportError) {
        self.responses.lock().unwrap().push_back(Err(error));
    }

    pub fn count(&self) -> usize {
        self.requests.lock().unwrap().len()
    }

    pub fn finish(&self) -> Vec<HttpRequest> {
        assert!(self.responses.lock().unwrap().is_empty(), "unused response");
        std::mem::take(&mut *self.requests.lock().unwrap())
    }
}

impl HttpTransport for ScriptedTransport {
    // Use the real parser and domain/path matching in every offline script.
    type Jar = reqwest::cookie::Jar;

    async fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
        self.requests.lock().unwrap().push(request);
        self.responses
            .lock()
            .unwrap()
            .pop_front()
            .expect("unexpected request")
    }
}

pub(super) fn response(status: u16, body: &str) -> HttpResponse {
    HttpResponse {
        status,
        headers: vec![],
        body: body.as_bytes().to_vec(),
    }
}

impl HttpResponse {
    pub fn with(mut self, name: &str, value: &str) -> Self {
        self.headers.push((name.to_owned(), value.to_owned()));
        self
    }

    pub fn set_cookie(self, value: &str) -> Self {
        self.with("Set-Cookie", value)
    }
}

impl HttpRequest {
    pub fn header_value(&self, name: &str) -> &str {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .unwrap()
            .1
            .as_str()
    }

    pub fn cookie(&self, name: &str) -> Option<&str> {
        let mut matches = self
            .header_value("Cookie")
            .split(';')
            .filter_map(|pair| pair.trim().split_once('='))
            .filter_map(|(key, value)| (key == name).then_some(value));
        let result = matches.next();
        assert!(matches.next().is_none(), "duplicate {name}");
        result
    }

    pub fn form_field(&self, name: &str) -> Option<&str> {
        let HttpBody::Form(fields) = &self.body else {
            panic!("expected form")
        };
        fields
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    }
}
