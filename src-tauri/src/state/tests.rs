use super::{CommandError::*, *};
use anyhow::Context;
use miio::{HttpRequest, HttpResponse, TransportError};
use serde_json::json;
use std::{future::Future, time::Duration};
use tokio::{sync::mpsc, task::JoinHandle, time::timeout};

type Exchange = (HttpRequest, oneshot::Sender<HttpResponse>);

#[derive(Clone)]
struct Mock(mpsc::UnboundedSender<Exchange>);

impl HttpTransport for Mock {
    type Jar = <ReqwestTransport as HttpTransport>::Jar;

    async fn execute(
        &self,
        request: HttpRequest,
    ) -> std::result::Result<HttpResponse, TransportError> {
        let (tx, rx) = oneshot::channel();
        self.0.send((request, tx)).expect("unexpected request");
        rx.await.map_err(|_| TransportError::Connection)
    }
}

fn response(body: &str) -> HttpResponse {
    HttpResponse {
        status: 200,
        headers: vec![],
        body: body.as_bytes().to_vec(),
    }
}

fn cookie(body: &str, cookie: &str) -> HttpResponse {
    HttpResponse {
        headers: vec![("Set-Cookie".into(), cookie.into())],
        ..response(body)
    }
}

async fn bounded<T>(f: impl Future<Output = T>) -> T {
    timeout(Duration::from_secs(3), f)
        .await
        .expect("operation stalled")
}

struct TestApp {
    state: Arc<AppState<Mock>>,
    requests: mpsc::UnboundedReceiver<Exchange>,
    notify: mpsc::UnboundedSender<Prompt>,
    prompts: mpsc::UnboundedReceiver<Prompt>,
}

const SIGN: &str = r#"{"_sign":"dummy"}"#;
const EXPIRED: &str = r#"{"message":"SERVICETOKEN_EXPIRED"}"#;
const EMPTY: &str = r#"{"result":{"list":[]}}"#;

impl TestApp {
    fn new() -> Self {
        let (tx, requests) = mpsc::unbounded_channel();
        let (notify, prompts) = mpsc::unbounded_channel();
        let state = Arc::new(AppState::new(Mock(tx)));
        assert_eq!(state.frontend_ready().frontend, 1);
        Self {
            state,
            requests,
            notify,
            prompts,
        }
    }

    fn login(&self, id: AttemptId, country: &str) -> JoinHandle<Result<SessionInfo>> {
        let state = self.state.clone();
        let tx = self.notify.clone();
        let country = country.to_owned();
        tokio::spawn(async move {
            state
                .login(id, "dummy", "dummy", country, |prompt| {
                    tx.send(prompt).is_ok()
                })
                .await
        })
    }

    async fn next(&mut self) -> Exchange {
        bounded(self.requests.recv()).await.unwrap()
    }

    async fn respond(&mut self, response: HttpResponse) {
        assert!(self.next().await.1.send(response).is_ok());
    }

    async fn authenticate(&mut self, id: AttemptId) -> SessionInfo {
        let task = self.login(id, "de");
        self.respond(response(SIGN)).await;
        self.respond(response(&format!(
            r#"{{"userId":{},"ssecurity":"YQ==","location":"https://sts.api.io.mi.com/sts"}}"#,
            id.sequence
        )))
        .await;
        self.respond(cookie("{}", "serviceToken=dummy; Path=/"))
            .await;
        bounded(task).await.unwrap().unwrap()
    }

    async fn verification(&mut self) -> Prompt {
        self.respond(response(SIGN)).await;
        self.respond(response(
            r#"{"notificationUrl":"/identity/start?context=test"}"#,
        ))
        .await;
        self.respond(response("")).await;
        self.respond(cookie(
            r#"{"flag":8,"options":[8]}"#,
            "identity_session=test; Path=/identity",
        ))
        .await;
        self.respond(response(r#"{"code":0}"#)).await;
        bounded(self.prompts.recv()).await.unwrap()
    }

    fn list(&self, id: u64) -> JoinHandle<Result<Vec<Device>>> {
        let state = self.state.clone();
        tokio::spawn(async move { state.get_devices(id).await })
    }
}

fn attempt(sequence: u64) -> AttemptId {
    AttemptId {
        frontend: 1,
        sequence,
    }
}

fn code() -> Answer {
    Answer::Submit {
        code: "123456".into(),
    }
}

#[tokio::test]
async fn cancel_interrupts_http_even_when_it_overtakes_login() {
    let mut app = TestApp::new();
    app.state.cancel(attempt(1), None).unwrap();
    assert_eq!(
        bounded(app.login(attempt(1), "cn")).await.unwrap(),
        Err(Cancelled)
    );
    let task = app.login(attempt(2), "cn");
    let (_, pending) = app.next().await;
    app.state.cancel(attempt(2), None).unwrap();
    assert_eq!(bounded(task).await.unwrap(), Err(Cancelled));
    assert!(pending.send(response(SIGN)).is_err());
    assert!(app.requests.try_recv().is_err());
}

#[tokio::test]
async fn reload_interrupts_http_or_verification_and_invalidates_previous_frontend() {
    for verify in [false, true] {
        let mut app = TestApp::new();
        let old = app.authenticate(attempt(1)).await;
        let task = app.login(attempt(2), "us");
        let _held = if verify {
            app.verification().await;
            None
        } else {
            Some(app.next().await)
        };
        let startup = app.state.frontend_ready();
        assert_eq!(bounded(task).await.unwrap(), Err(Cancelled));
        let current = startup.session.unwrap();
        assert_eq!(current.country, "de");
        assert_ne!(current.id, old.id);
        assert_eq!(
            app.state.get_devices(old.id).await.unwrap_err(),
            StaleSession
        );
        assert_eq!(
            bounded(app.login(attempt(3), "us")).await.unwrap(),
            Err(Cancelled)
        );
        assert_eq!(app.state.logout(attempt(4)), Err(Cancelled));
        let id = AttemptId {
            frontend: startup.frontend,
            sequence: 1,
        };
        let task = app.login(id, "cn");
        let prompt = app.verification().await;
        assert_eq!(
            app.state.answer(attempt(2), prompt.id, code()),
            Err(Cancelled)
        );
        app.state.cancel(id, Some(prompt.id)).unwrap();
        assert_eq!(bounded(task).await.unwrap(), Err(Cancelled));
    }
}

#[tokio::test]
async fn only_the_outstanding_prompt_can_be_answered_or_cancelled_once() {
    let mut app = TestApp::new();
    let id = attempt(1);
    let task = app.login(id, "cn");
    let first = app.verification().await;
    assert_eq!(first.attempt, id);
    assert!(matches!(
        first.challenge,
        Challenge::Verification { retry: false, .. }
    ));
    app.state.answer(id, first.id, code()).unwrap();
    assert_eq!(app.state.answer(id, first.id, code()), Err(StaleChallenge));
    app.respond(response(r#"{"code":70014}"#)).await;
    let retry = bounded(app.prompts.recv()).await.unwrap();
    assert!(matches!(
        retry.challenge,
        Challenge::Verification { retry: true, .. }
    ));
    assert_ne!(retry.id, first.id);
    assert_eq!(app.state.answer(id, first.id, code()), Err(StaleChallenge));
    assert_eq!(app.state.cancel(id, Some(first.id)), Err(StaleChallenge));
    app.state.cancel(id, Some(retry.id)).unwrap();
    assert_eq!(bounded(task).await.unwrap(), Err(Cancelled));
    assert!(app.requests.try_recv().is_err());
}

#[tokio::test(start_paused = true)]
async fn a_late_answer_is_cancelled_but_the_login_reports_timeout() {
    let mut app = TestApp::new();
    let task = app.login(attempt(1), "cn");
    let prompt = app.verification().await;
    let result = timeout(Duration::from_secs(181), task).await.unwrap();
    assert_eq!(result.unwrap(), Err(TimedOut));
    assert_eq!(
        app.state.answer(prompt.attempt, prompt.id, code()),
        Err(Cancelled)
    );
    assert!(app.requests.try_recv().is_err());
}

#[tokio::test]
async fn superseded_attempt_cannot_publish_a_late_success_or_clear_the_replacement() {
    let mut app = TestApp::new();
    let old = app.login(attempt(1), "us");
    let first = app.verification().await;
    let current = app.login(attempt(2), "cn");
    let prompt = app.verification().await;
    assert_eq!(bounded(old).await.unwrap(), Err(Cancelled));
    assert_eq!(app.state.cancel(first.attempt, None), Err(Cancelled));
    assert_eq!(
        app.state.answer(first.attempt, first.id, code()),
        Err(Cancelled)
    );

    // Model the final HTTP poll completing just as the next attempt starts.
    let late = Login {
        state: &app.state,
        id: first.attempt,
    };
    let client = MiCloudProtocol::new(app.state.transport.clone());
    assert_eq!(late.finish(Ok(client), "us".into()), Err(Cancelled));
    assert_eq!(
        late.finish(Err(anyhow::anyhow!("late")), "us".into()),
        Err(Cancelled)
    );
    drop(late);
    app.state.answer(prompt.attempt, prompt.id, code()).unwrap();
    app.respond(response(r#"{"code":70022,"tips":"SENTINEL"}"#))
        .await;
    assert_eq!(bounded(current).await.unwrap(), Err(RateLimited));
    assert!(app.state.frontend_ready().session.is_none());
}

#[tokio::test]
async fn delayed_logout_survives_a_failed_or_cancelled_replacement() {
    for cancel in [false, true] {
        let mut app = TestApp::new();
        let old = app.authenticate(attempt(1)).await;
        let task = app.login(attempt(3), "us");
        if cancel {
            let prompt = app.verification().await;
            // A region change makes a new session ID for the same account.
            app.state.set_country(old.id, "cn".into()).unwrap();
            app.state.logout(attempt(2)).unwrap();
            // Cancelling this exact prompt also proves logout left it active.
            app.state.cancel(attempt(3), Some(prompt.id)).unwrap();
            assert_eq!(bounded(task).await.unwrap(), Err(Cancelled));
        } else {
            app.respond(response("{}")).await;
            assert_eq!(bounded(task).await.unwrap(), Err(LoginFailed));
            // A late cancel must not report the old account as a new success.
            assert_eq!(app.state.cancel(attempt(3), None), Ok(None));
            app.state.logout(attempt(2)).unwrap();
        }
        assert!(app.state.frontend_ready().session.is_none());
    }
}

#[tokio::test]
async fn delayed_logout_cannot_revoke_a_newer_login_or_cross_a_reload() {
    let mut app = TestApp::new();
    app.authenticate(attempt(1)).await;
    let current = app.authenticate(attempt(3)).await;
    assert_eq!(app.state.logout(attempt(2)), Err(Cancelled));
    app.state.set_country(current.id, "us".into()).unwrap();
    let startup = app.state.frontend_ready();
    assert_eq!(startup.session.unwrap().country, "us");
    assert_eq!(app.state.logout(attempt(4)), Err(Cancelled));
    let restored = app.state.frontend_ready();
    assert_eq!(restored.session.unwrap().country, "us");
    app.state
        .logout(AttemptId {
            frontend: restored.frontend,
            sequence: 1,
        })
        .unwrap();
    assert!(app.state.frontend_ready().session.is_none());
}

#[tokio::test]
async fn failed_or_cancelled_replacement_keeps_the_previous_account_and_region() {
    let mut app = TestApp::new();
    let session = app.authenticate(attempt(1)).await;
    let task = app.login(attempt(2), "us");
    app.respond(response(r#"{"error":"https://example.invalid/SENTINEL"}"#))
        .await;
    assert_eq!(bounded(task).await.unwrap(), Err(LoginFailed));
    let task = app.login(attempt(3), "us");
    app.verification().await;
    let read = app.list(session.id);
    let (req, tx) = app.next().await;
    assert!(req.url.starts_with("https://de.api.io.mi.com/"));
    assert!(req
        .headers
        .iter()
        .any(|(k, v)| k == "Cookie" && v.contains("userId=1;")));
    assert!(tx.send(response(EMPTY)).is_ok());
    assert!(bounded(read).await.unwrap().unwrap().is_empty());
    app.state.cancel(attempt(3), None).unwrap();
    assert_eq!(bounded(task).await.unwrap(), Err(Cancelled));
    assert_eq!(
        app.state
            .inner
            .lock()
            .unwrap()
            .session(session.id)
            .unwrap()
            .info,
        session
    );
}

#[tokio::test]
async fn concurrent_reads_and_late_responses_are_isolated_across_region_account_and_logout() {
    let mut app = TestApp::new();
    let first = app.authenticate(attempt(1)).await;
    let a = app.list(first.id);
    let b = app.list(first.id);
    let (_, tx1) = app.next().await;
    let (_, tx2) = app.next().await;
    for tx in [tx2, tx1] {
        assert!(tx.send(response(EMPTY)).is_ok());
    }
    for read in [a, b] {
        assert!(bounded(read).await.unwrap().unwrap().is_empty());
    }

    let read = app.list(first.id);
    let (_, pending) = app.next().await;
    let us = app.state.set_country(first.id, "us".into()).unwrap();
    assert!(pending.send(response(EMPTY)).is_ok());
    assert_eq!(bounded(read).await.unwrap().unwrap_err(), StaleSession);
    assert_eq!(
        app.state.call_device(first.id, "1", "set", None).await,
        Err(StaleSession)
    );

    let read = app.list(us.id);
    let (req, pending) = app.next().await;
    assert!(req.url.starts_with("https://us.api.io.mi.com/"));
    let second = app.authenticate(attempt(2)).await;
    assert!(pending.send(response(EXPIRED)).is_ok());
    assert_eq!(bounded(read).await.unwrap().unwrap_err(), StaleSession);

    let read = app.list(second.id);
    let (req, pending) = app.next().await;
    assert!(req
        .headers
        .iter()
        .any(|(k, v)| k == "Cookie" && v.contains("userId=2;")));
    let task = app.login(attempt(3), "cn");
    app.verification().await;
    app.state.logout(attempt(4)).unwrap();
    assert_eq!(bounded(task).await.unwrap(), Err(Cancelled));
    assert!(pending.send(response(EMPTY)).is_ok());
    assert_eq!(bounded(read).await.unwrap().unwrap_err(), StaleSession);
    assert!(app.state.frontend_ready().session.is_none());
}

#[tokio::test]
async fn exact_expiry_survives_context_but_ordinary_failures_never_log_out_or_replay_writes() {
    for command in ["list", "get", "rpc", "wrapped"] {
        let mut app = TestApp::new();
        let id = app.authenticate(attempt(1)).await.id;
        assert_eq!(
            app.state.call_device(id, "1", "set", Some("{")).await,
            Err(InvalidParams)
        );
        for expired in [false, true] {
            let state = app.state.clone();
            let task = tokio::spawn(async move {
                match command {
                    "list" => state.get_devices(id).await.map(drop),
                    "get" => state.get_device(id, "1").await.map(drop),
                    "rpc" => state.call_device(id, "1", "set", None).await.map(drop),
                    _ => {
                        state
                            .request(id, async |_| {
                                if expired {
                                    Err(miio::SessionExpired).context("SENTINEL")
                                } else {
                                    anyhow::bail!("SessionExpired SENTINEL")
                                }
                            })
                            .await
                    }
                }
            });
            if command != "wrapped" {
                app.respond(response(if expired {
                    EXPIRED
                } else {
                    r#"{"message":"SENTINEL SERVICETOKEN_EXPIRED"}"#
                }))
                .await;
            }
            let error = bounded(task).await.unwrap().unwrap_err();
            let kind = if expired {
                "SessionExpired"
            } else {
                "RequestFailed"
            };
            assert_eq!(serde_json::to_value(error).unwrap(), json!({"kind":kind}));
            assert!(app.requests.try_recv().is_err());
        }
        assert_eq!(
            app.state.get_device(id, "1").await.unwrap_err(),
            StaleSession
        );
    }
}

#[tokio::test]
async fn command_teardown_drops_the_prompt_and_late_cancel_reports_an_already_committed_session() {
    let mut app = TestApp::new();
    let task = app.login(attempt(1), "us");
    let prompt = app.verification().await;
    task.abort();
    assert!(bounded(task).await.unwrap_err().is_cancelled());
    assert_eq!(
        app.state.answer(prompt.attempt, prompt.id, code()),
        Err(Cancelled)
    );
    assert!(app.state.inner.lock().unwrap().attempt.is_none());
    let session = app.authenticate(attempt(2)).await;
    assert_eq!(app.state.cancel(attempt(2), None), Ok(Some(session)));
    assert_eq!(app.state.cancel(attempt(1), None), Err(Cancelled));
}

#[tokio::test]
async fn undeliverable_captcha_does_not_wait_for_an_answer() {
    let mut app = TestApp::new();
    app.prompts.close();
    let task = app.login(attempt(1), "cn");
    app.respond(response(r#"{"captchaUrl":"/pass/getCode"}"#))
        .await;
    let mut image = cookie("", "ick=dummy; Path=/");
    image.body = vec![0xff, 0xd8, 0xff];
    app.respond(image).await;
    assert_eq!(bounded(task).await.unwrap(), Err(Cancelled));
    assert!(app.state.inner.lock().unwrap().attempt.is_none());
}
