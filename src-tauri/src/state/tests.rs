use super::{CommandError::*, *};
use anyhow::Context;
use miio::{HttpRequest, HttpResponse, TransportError};
use serde_json::json;
use std::{
    collections::HashMap,
    future::Future,
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};
use tokio::{sync::mpsc, task::JoinHandle, time::timeout};

impl AppState<Mock> {
    async fn get_devices(&self, id: u64) -> Result<Vec<Device>> {
        Ok(self
            .refresh_inventory(id, None)
            .await?
            .inventory
            .unwrap()
            .devices)
    }

    async fn get_device(&self, id: u64, did: &str) -> Result<Vec<Device>> {
        let mut rows = self
            .refresh_inventory(id, Some(did))
            .await?
            .inventory
            .unwrap()
            .devices;
        rows.retain(|row| row.matches_id(did));
        Ok(rows)
    }

    async fn current_raw(&self, id: u64) -> miio::RawTarget {
        let reply = self.inventory_reply(id).await.unwrap();
        raw_target(
            &serde_json::to_value(&reply.inventory.unwrap().devices[0]).unwrap(),
            reply.session.revision,
        )
    }
}

fn raw_target(row: &Value, revision: u64) -> miio::RawTarget {
    serde_json::from_value(json!({
        "target":{"did":row["did"],"model":row["model"],"specType":row["spec_type"]},
        "rowRef":row["rowRef"],"revision":revision
    }))
    .unwrap()
}

impl TestApp {
    async fn list_raw_target(&mut self, id: u64) -> miio::RawTarget {
        let list = self.list(id);
        self.respond(response(renewal::DEVICES)).await;
        let rows = serde_json::to_value(bounded(list).await.unwrap().unwrap()).unwrap();
        raw_target(
            &rows[0],
            self.state.session_info(id).await.unwrap().revision,
        )
    }
}

type Gate = (oneshot::Sender<()>, std::sync::mpsc::Receiver<()>);

#[derive(Default)]
struct FakeStore {
    index: Mutex<Index>,
    records: Mutex<HashMap<Uuid, Vec<u8>>>,
    locked: AtomicBool,
    fail_write: AtomicBool,
    fail_delete: AtomicBool,
    fail_index: AtomicBool,
    block: Mutex<Option<Gate>>,
    failing_index: Mutex<Option<Gate>>,
    deleting: Mutex<Option<Gate>>,
}

impl FakeStore {
    fn gate(&self) -> (oneshot::Receiver<()>, std::sync::mpsc::Sender<()>) {
        Self::block_next(&self.block)
    }

    fn block_next(
        slot: &Mutex<Option<Gate>>,
    ) -> (oneshot::Receiver<()>, std::sync::mpsc::Sender<()>) {
        let (started, wait) = oneshot::channel();
        let (release, blocked) = std::sync::mpsc::channel();
        *slot.lock().unwrap() = Some((started, blocked));
        (wait, release)
    }

    fn wait_at(slot: &Mutex<Option<Gate>>) -> bool {
        let gate = slot.lock().unwrap().take();
        if let Some((started, blocked)) = gate {
            let _ = started.send(());
            blocked.recv_timeout(Duration::from_secs(3)).unwrap();
            return true;
        }
        false
    }

    fn access(&self) -> std::result::Result<(), ()> {
        Self::wait_at(&self.block);
        (!self.locked.load(Ordering::Relaxed))
            .then_some(())
            .ok_or(())
    }
}

impl Backend for FakeStore {
    fn read_index(&self) -> std::result::Result<Index, ()> {
        let mut index = self.index.lock().unwrap();
        let startup = index.clone();
        index.selected = None;
        Ok(startup)
    }

    fn write_index(&self, index: &Index) -> std::result::Result<(), ()> {
        if Self::wait_at(&self.failing_index) {
            return Err(());
        }
        if self.fail_index.load(Ordering::Relaxed) {
            return Err(());
        }
        *self.index.lock().unwrap() = index.clone();
        Ok(())
    }

    fn read(&self, id: Uuid) -> std::result::Result<Vec<u8>, ()> {
        self.access()?;
        self.records.lock().unwrap().get(&id).cloned().ok_or(())
    }

    fn write(&self, id: Uuid, secret: &[u8]) -> std::result::Result<(), ()> {
        self.access()?;
        if self.fail_write.load(Ordering::Relaxed) {
            return Err(());
        }
        self.records.lock().unwrap().insert(id, secret.to_vec());
        Ok(())
    }

    fn delete(&self, id: Uuid) -> std::result::Result<(), ()> {
        self.access()?;
        Self::wait_at(&self.deleting);
        if self.fail_delete.load(Ordering::Relaxed) {
            return Err(());
        }
        self.records.lock().unwrap().remove(&id);
        Ok(())
    }
}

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
        timeout(Duration::from_secs(30), rx)
            .await
            .map_err(|_| TransportError::Timeout)?
            .map_err(|_| TransportError::Connection)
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
    store: Arc<FakeStore>,
    state: Arc<AppState<Mock>>,
    requests: mpsc::UnboundedReceiver<Exchange>,
    notify: mpsc::UnboundedSender<Prompt>,
    prompts: mpsc::UnboundedReceiver<Prompt>,
}

const SIGN: &str = r#"{"_sign":"dummy"}"#;
const EXPIRED: &str = r#"{"message":"SERVICETOKEN_EXPIRED"}"#;
const EMPTY: &str = r#"{"result":{"list":[]}}"#;

impl TestApp {
    async fn new() -> Self {
        Self::start(Arc::default()).await.0
    }

    async fn start(store: Arc<FakeStore>) -> (Self, Startup) {
        let dir = std::env::temp_dir().join(format!("mi-home-toolkit-test-{}", Uuid::new_v4()));
        Self::start_on(store, Arc::new(crate::lan::fake::Offline), Some(dir)).await
    }

    async fn start_on(
        store: Arc<FakeStore>,
        network: Arc<dyn Network>,
        dir: Option<std::path::PathBuf>,
    ) -> (Self, Startup) {
        let (tx, requests) = mpsc::unbounded_channel();
        let (notify, prompts) = mpsc::unbounded_channel();
        let state = Arc::new(AppState::new(Mock(tx), store.clone(), None, network, dir).await);
        let startup = state.frontend_ready().await.unwrap();
        assert_eq!(startup.frontend, 1);
        (
            Self {
                store,
                state,
                requests,
                notify,
                prompts,
            },
            startup,
        )
    }

    fn login(&self, id: AttemptId, country: &str) -> JoinHandle<Result<SessionInfo>> {
        self.sign_in(id, country, false)
    }

    fn sign_in(
        &self,
        id: AttemptId,
        country: &str,
        remember: bool,
    ) -> JoinHandle<Result<SessionInfo>> {
        let state = self.state.clone();
        let tx = self.notify.clone();
        let country = country.to_owned();
        tokio::spawn(async move {
            state
                .login(id, "dummy", "test-password", country, remember, |prompt| {
                    tx.send(prompt).is_ok()
                })
                .await
        })
    }

    fn restore(&self, sequence: u64, account: Uuid) -> JoinHandle<Result<SessionInfo>> {
        let state = self.state.clone();
        tokio::spawn(async move { state.restore(attempt(sequence), account).await })
    }

    async fn next(&mut self) -> Exchange {
        bounded(self.requests.recv()).await.unwrap()
    }

    async fn respond(&mut self, response: HttpResponse) {
        assert!(self.next().await.1.send(response).is_ok());
    }

    async fn authenticate(&mut self, id: AttemptId) -> SessionInfo {
        let task = self.login(id, "de");
        self.respond_login(id.sequence, "dummy").await;
        bounded(task).await.unwrap().unwrap()
    }

    async fn remember(&mut self, sequence: u64, user: u64) -> SessionInfo {
        let task = self.sign_in(attempt(sequence), "de", true);
        self.respond_login(user, "SENTINEL").await;
        bounded(task).await.unwrap().unwrap()
    }

    async fn respond_login(&mut self, user: u64, token: &str) {
        self.respond(response(SIGN)).await;
        self.respond(response(&format!(
            r#"{{"userId":{},"ssecurity":"YQ==","location":"https://sts.api.io.mi.com/sts"}}"#,
            user
        )))
        .await;
        self.respond(cookie("{}", &format!("serviceToken={token}; Path=/")))
            .await;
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
    let mut app = TestApp::new().await;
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
        let mut app = TestApp::new().await;
        let old = app.authenticate(attempt(1)).await;
        let task = app.login(attempt(2), "us");
        let _held = if verify {
            app.verification().await;
            None
        } else {
            Some(app.next().await)
        };
        let startup = app.state.frontend_ready().await.unwrap();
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
        assert_eq!(app.state.logout(attempt(4)).await, Err(Cancelled));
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
    let mut app = TestApp::new().await;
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
    let mut app = TestApp::new().await;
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
    let mut app = TestApp::new().await;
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
    assert_eq!(
        late.finish(Ok((client, None)), "us".into(), false, None)
            .await,
        Err(Cancelled)
    );
    assert_eq!(
        late.finish(Err(LoginFailed), "us".into(), false, None)
            .await,
        Err(Cancelled)
    );
    drop(late);
    app.state.answer(prompt.attempt, prompt.id, code()).unwrap();
    app.respond(response(r#"{"code":70022,"tips":"SENTINEL"}"#))
        .await;
    assert_eq!(bounded(current).await.unwrap(), Err(RateLimited));
    assert!(app.state.frontend_ready().await.unwrap().session.is_none());
}

#[tokio::test]
async fn delayed_logout_survives_a_failed_or_cancelled_replacement() {
    for cancel in [false, true] {
        let mut app = TestApp::new().await;
        let old = app.authenticate(attempt(1)).await;
        let task = app.login(attempt(3), "us");
        if cancel {
            let prompt = app.verification().await;
            // A region change makes a new session ID for the same account.
            app.state.set_country(old.id, "cn".into()).await.unwrap();
            app.state.logout(attempt(2)).await.unwrap();
            // Cancelling this exact prompt also proves logout left it active.
            app.state.cancel(attempt(3), Some(prompt.id)).unwrap();
            assert_eq!(bounded(task).await.unwrap(), Err(Cancelled));
        } else {
            app.respond(response("{}")).await;
            assert_eq!(bounded(task).await.unwrap(), Err(LoginFailed));
            // A late cancel must not report the old account as a new success.
            assert_eq!(app.state.cancel(attempt(3), None), Ok(None));
            app.state.logout(attempt(2)).await.unwrap();
        }
        assert!(app.state.frontend_ready().await.unwrap().session.is_none());
    }
}

#[tokio::test]
async fn delayed_logout_cannot_revoke_a_newer_login_or_cross_a_reload() {
    let mut app = TestApp::new().await;
    app.authenticate(attempt(1)).await;
    let current = app.authenticate(attempt(3)).await;
    assert_eq!(app.state.logout(attempt(2)).await, Err(Cancelled));
    app.state
        .set_country(current.id, "us".into())
        .await
        .unwrap();
    let startup = app.state.frontend_ready().await.unwrap();
    assert_eq!(startup.session.unwrap().country, "us");
    assert_eq!(app.state.logout(attempt(4)).await, Err(Cancelled));
    let restored = app.state.frontend_ready().await.unwrap();
    assert_eq!(restored.session.unwrap().country, "us");
    app.state
        .logout(AttemptId {
            frontend: restored.frontend,
            sequence: 1,
        })
        .await
        .unwrap();
    assert!(app.state.frontend_ready().await.unwrap().session.is_none());
}

#[tokio::test]
async fn failed_or_cancelled_replacement_keeps_the_previous_account_and_region() {
    let mut app = TestApp::new().await;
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
    let mut app = TestApp::new().await;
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

    let raw = app.list_raw_target(first.id).await;
    let read = app.list(first.id);
    let (_, pending) = app.next().await;
    let us = app.state.set_country(first.id, "us".into()).await.unwrap();
    assert!(pending.send(response(EMPTY)).is_ok());
    assert_eq!(bounded(read).await.unwrap().unwrap_err(), StaleSession);
    assert_eq!(
        app.state.call_device(first.id, &raw, "set", None).await,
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
    app.state.logout(attempt(4)).await.unwrap();
    assert_eq!(bounded(task).await.unwrap(), Err(Cancelled));
    assert!(pending.send(response(EMPTY)).is_ok());
    assert_eq!(bounded(read).await.unwrap().unwrap_err(), StaleSession);
    assert!(app.state.frontend_ready().await.unwrap().session.is_none());
}

#[tokio::test]
async fn exact_expiry_survives_context_but_ordinary_failures_never_log_out_or_replay_writes() {
    for command in ["list", "get", "rpc", "wrapped"] {
        let mut app = TestApp::new().await;
        let id = app.authenticate(attempt(1)).await.id;
        let raw = Arc::new(app.list_raw_target(id).await);
        assert_eq!(
            app.state.call_device(id, &raw, "set", Some("{")).await,
            Err(InvalidParams)
        );
        for expired in [false, true] {
            let raw = raw.clone();
            let state = app.state.clone();
            let task = tokio::spawn(async move {
                match command {
                    "list" => state.get_devices(id).await.map(drop),
                    "get" => state.get_device(id, "1").await.map(drop),
                    "rpc" => state.call_device(id, &raw, "set", None).await.map(drop),
                    _ => {
                        state
                            .request(
                                id,
                                async |_| {
                                    if expired {
                                        Err(miio::SessionExpired).context("SENTINEL")
                                    } else {
                                        anyhow::bail!("SessionExpired SENTINEL")
                                    }
                                },
                                |_, _| Ok(()),
                            )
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
    let mut app = TestApp::new().await;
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
    let mut app = TestApp::new().await;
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

#[tokio::test]
async fn only_opted_in_sessions_restore_with_the_same_identity_and_region() {
    let mut app = TestApp::new().await;
    app.authenticate(attempt(1)).await;
    assert!(app.store.records.lock().unwrap().is_empty());
    let signed_in = app.remember(2, 123456789).await;
    let account = signed_in.account.unwrap();
    let list = app.list(signed_in.id);
    let (original, reply) = app.next().await;
    assert!(reply.send(response(EMPTY)).is_ok());
    assert!(list.await.unwrap().unwrap().is_empty());

    let (mut restarted, startup) = TestApp::start(app.store.clone()).await;
    assert!(startup.session.is_none());
    assert_eq!(startup.restore, Some(account));
    // Either random UUID can contain the old four-digit suffix by chance.
    let without_ids = |json: String| {
        json.replace(&account.to_string(), "")
            .replace(&signed_in.profile.unwrap().to_string(), "")
    };
    let picker = without_ids(serde_json::to_string(&startup).unwrap());
    assert!(picker.contains("\"12•••••89\""));
    let index = without_ids(serde_json::to_string(&*app.store.index.lock().unwrap()).unwrap());
    for secret in [
        "123456789",
        "6789",
        "test-password",
        "SENTINEL",
        "ssecurity",
        "android_",
        "user_agent",
        "service_token",
    ] {
        assert!(!picker.contains(secret));
        assert!(!index.contains(secret));
    }
    let blob = app.store.records.lock().unwrap()[&account].clone();
    let value: Value = serde_json::from_slice(&blob).unwrap();
    let record = value["session"].as_object().unwrap();
    assert_eq!(record.len(), 5);
    assert_eq!(record["session"].as_object().unwrap().len(), 3);
    assert!(!String::from_utf8(blob).unwrap().contains("password"));

    let restore = restarted.restore(1, account);
    let (request, reply) = restarted.next().await;
    assert_eq!(request.url, "https://de.api.io.mi.com/app/home/device_list");
    assert_eq!(request.headers, original.headers);
    assert!(restarted.state.inner.lock().unwrap().session.is_none());
    assert!(reply.send(response(EMPTY)).is_ok());
    let verified = bounded(restore).await.unwrap().unwrap();
    assert_eq!(verified.account, Some(account));
    assert_eq!(verified.country, "de");
    assert!(bounded(restarted.state.get_devices(verified.id))
        .await
        .unwrap()
        .is_empty());
    assert!(restarted.requests.try_recv().is_err());
    let refresh = restarted.list(verified.id);
    restarted.respond(response(EMPTY)).await;
    assert!(refresh.await.unwrap().unwrap().is_empty());
    assert_eq!(
        restarted.store.index.lock().unwrap().selected,
        Some(account)
    );
    let reloaded = restarted.state.frontend_ready().await.unwrap();
    assert_eq!(reloaded.restore, None);
    assert_ne!(reloaded.session.unwrap().id, verified.id);
}

#[tokio::test]
async fn transient_failures_keep_the_record_but_typed_expiry_requires_sign_in() {
    let mut app = TestApp::new().await;
    let id = app.remember(1, 123456).await.account.unwrap();
    let (mut app, _) = TestApp::start(app.store.clone()).await;
    for sequence in 1..=2 {
        let restore = app.restore(sequence, id);
        let (_, reply) = app.next().await;
        if sequence == 1 {
            drop(reply);
        } else {
            assert!(reply
                .send(HttpResponse {
                    status: 502,
                    ..response("offline")
                })
                .is_ok());
        }
        assert_eq!(bounded(restore).await.unwrap(), Err(RestoreFailed));
        assert_eq!(app.store.index.lock().unwrap().selected, Some(id));
        assert!(app.store.records.lock().unwrap().contains_key(&id));
        assert_eq!(app.state.saved_accounts()[0].status, Status::Ready);
        assert!(app.state.inner.lock().unwrap().session.is_none());
    }
    let stalled = app.restore(3, id);
    let (_, pending) = app.next().await;
    tokio::time::pause();
    assert_eq!(stalled.await.unwrap(), Err(RestoreFailed));
    tokio::time::resume();
    assert!(pending.send(response(EMPTY)).is_err());
    assert_eq!(app.state.saved_accounts()[0].status, Status::Ready);

    let task = app.restore(4, id);
    app.respond(response(EXPIRED)).await;
    assert_eq!(
        bounded(task).await.unwrap(),
        Err(CommandError::SessionExpired)
    );
    assert_eq!(
        app.state.restore(attempt(5), id).await,
        Err(CommandError::SessionExpired)
    );
    assert!(app.requests.try_recv().is_err());
    let (_, startup) = TestApp::start(app.store.clone()).await;
    assert_eq!(startup.restore, None);
    assert_eq!(startup.accounts[0].status, Status::Expired);
}

#[tokio::test]
async fn switching_region_and_accounts_preserves_only_the_selected_automatic_login() {
    let mut app = TestApp::new().await;
    let old = app.remember(1, 12345678).await;
    let us = app.state.set_country(old.id, "us".into()).await.unwrap();
    let first = us.account.unwrap();
    assert_ne!(old.account, us.account);
    assert_eq!(app.store.records.lock().unwrap().len(), 1);
    let second = app.remember(2, 98765678).await;
    assert_eq!(app.state.saved_accounts().len(), 2);
    assert_eq!(app.state.account_list(), Ok(app.state.saved_accounts()));
    let list = app.list(second.id);
    let (_, stale) = app.next().await;
    let task = app.restore(3, first);
    let (request, response_tx) = app.next().await;
    assert!(request.url.starts_with("https://us.api.io.mi.com/"));
    assert!(request
        .headers
        .iter()
        .any(|(k, v)| k == "Cookie" && v.contains("userId=12345678;")));
    assert!(response_tx.send(response(EMPTY)).is_ok());
    let switched = task.await.unwrap().unwrap();
    assert!(stale.send(response(EXPIRED)).is_ok());
    assert_eq!(list.await.unwrap().unwrap_err(), StaleSession);
    assert_eq!(switched.account, Some(first));
    assert_eq!(app.store.index.lock().unwrap().selected, Some(first));
    app.state.logout(attempt(4)).await.unwrap();
    let (_, startup) = TestApp::start(app.store.clone()).await;
    assert_eq!(startup.restore, None);
    assert_eq!(startup.accounts.len(), 2);
    let task = app.restore(5, second.account.unwrap());
    app.respond(response(EMPTY)).await;
    task.await.unwrap().unwrap();
    app.authenticate(attempt(6)).await;
    let (_, startup) = TestApp::start(app.store.clone()).await;
    assert_eq!(startup.restore, None);
    assert_eq!(startup.accounts.len(), 2);
}

#[tokio::test]
async fn preferences_follow_one_verified_identity_but_not_a_mask_or_a_forgotten_account() {
    let mut app = TestApp::new().await;
    let first = app.remember(1, 12345678).await;
    let profile = first.profile.unwrap();
    assert_ne!(Some(profile), first.account);
    let us = app.state.set_country(first.id, "us".into()).await.unwrap();
    let de = app.state.set_country(us.id, "de".into()).await.unwrap();
    assert_ne!(first.account, de.account);
    assert_eq!((us.profile, de.profile), (Some(profile), Some(profile)));
    app.state.logout(attempt(2)).await.unwrap();
    let again = app.remember(3, 12345678).await;
    assert_ne!(again.account, de.account);
    assert_eq!(again.profile, Some(profile));
    let other = app.remember(4, 99995678).await;
    assert!(other.profile.is_some_and(|p| p != profile));
    assert_eq!(app.authenticate(attempt(5)).await.profile, None);

    let (mut restarted, startup) = TestApp::start(app.store.clone()).await;
    let profiles: Vec<_> = startup.accounts.iter().map(|a| a.profile).collect();
    assert_eq!(profiles, [profile, other.profile.unwrap()]);
    let restore = restarted.restore(1, again.account.unwrap());
    restarted.respond(response(EMPTY)).await;
    let restored = bounded(restore).await.unwrap().unwrap();
    assert_eq!(restored.profile, Some(profile));

    restarted
        .state
        .forget(attempt(2), again.account.unwrap())
        .await
        .unwrap();
    let readded = restarted.remember(3, 12345678).await;
    assert!(readded.profile.is_some_and(|p| p != profile));
    let reloaded = restarted.state.frontend_ready().await.unwrap();
    assert_eq!(reloaded.session.unwrap().profile, readded.profile);
}

#[tokio::test]
async fn equal_and_older_masks_never_stand_in_for_the_verified_user() {
    let mut app = TestApp::new().await;
    // All four share one mask. 12345678 and 12995678 also shared an old suffix.
    let users = [12345678, 12995678, 12000078, 1277778];
    let mut sequence = 0;
    let mut sessions = vec![];
    for user in users {
        sequence += 1;
        sessions.push(app.remember(sequence, user).await);
    }
    let accounts = app.state.saved_accounts();
    assert_eq!(accounts.len(), users.len());
    assert!(accounts.iter().all(|a| a.mask == "12•••••78"));

    // Read the same records as an older version left them.
    for account in &mut app.store.index.lock().unwrap().accounts {
        let mut old = serde_json::to_value(&*account).unwrap();
        old.as_object_mut().unwrap().remove("mask");
        old["suffix"] = "5678".into();
        *account = serde_json::from_value(old).unwrap();
    }
    let (mut app, startup) = TestApp::start(app.store.clone()).await;
    assert!(!startup.warning);
    assert!(startup.accounts.iter().all(|a| a.mask == "•••••78"));

    // Signing in again replaces only that user's record and keeps its preferences.
    for (i, user) in users.into_iter().enumerate().rev() {
        sequence += 1;
        let again = app.remember(sequence, user).await;
        assert_eq!(again.profile, sessions[i].profile);
        assert_ne!(again.account, sessions[i].account);
        assert_eq!(app.state.saved_accounts().len(), users.len());
    }
    assert!(app
        .state
        .saved_accounts()
        .iter()
        .all(|a| a.mask == "12•••••78"));
}

#[tokio::test]
async fn a_verified_restore_updates_an_older_label_but_a_failed_one_keeps_it() {
    let mut app = TestApp::new().await;
    let first = app.remember(1, 123456789).await;
    let id = first.account.unwrap();
    let label = |store: &FakeStore| store.index.lock().unwrap().accounts[0].mask.clone();
    app.store.index.lock().unwrap().accounts[0].mask = "•••••89".into();
    let (mut app, _) = TestApp::start(app.store.clone()).await;
    let restore = app.restore(1, id);
    drop(app.next().await.1);
    assert_eq!(bounded(restore).await.unwrap(), Err(RestoreFailed));
    assert_eq!(label(&app.store), "•••••89");

    let restore = app.restore(2, id);
    app.respond(response(EMPTY)).await;
    let session = bounded(restore).await.unwrap().unwrap();
    assert_eq!(
        (session.account, session.profile),
        (Some(id), first.profile)
    );
    assert_eq!(label(&app.store), "12•••••89");
    assert_eq!(app.state.saved_accounts()[0].mask, "12•••••89");
}

#[tokio::test]
async fn missing_locked_oversized_and_malformed_records_never_reach_http() {
    let mut app = TestApp::new().await;
    let id = app.remember(1, 123456789).await.account.unwrap();
    let (mut app, _) = TestApp::start(app.store.clone()).await;
    app.store.locked.store(true, Ordering::Relaxed);
    assert_eq!(
        app.state.restore(attempt(1), id).await,
        Err(StorageUnavailable)
    );
    app.store.locked.store(false, Ordering::Relaxed);
    let bytes = app.store.records.lock().unwrap().remove(&id).unwrap();
    assert_eq!(
        app.state.restore(attempt(2), id).await,
        Err(StorageUnavailable)
    );
    let mut records = vec![b"{".to_vec(), b"{}".to_vec(), vec![0; 2561]];
    for (field, value) in [
        ("/id", json!(Uuid::new_v4())),
        ("/session/version", json!(2)),
        ("/session/country", json!("invalid")),
        ("/session/country", json!("cn")),
        ("/session/client_id", json!("android_bad")),
        ("/session/user_agent", json!("bad\r\nvalue")),
        ("/session/session/user_id", json!("+1")),
        ("/session/session/service_token", json!("bad;cookie")),
        ("/session/session/ssecurity", json!([])),
        ("/session/session/ssecurity", Value::Null),
    ] {
        let mut record: Value = serde_json::from_slice(&bytes).unwrap();
        *record.pointer_mut(field).unwrap() = value;
        records.push(serde_json::to_vec(&record).unwrap());
    }
    for (i, blob) in records.into_iter().enumerate() {
        app.store.records.lock().unwrap().insert(id, blob);
        assert_eq!(
            app.state.restore(attempt(i as u64 + 3), id).await,
            Err(StorageUnavailable)
        );
    }
    assert!(app.requests.try_recv().is_err());
    assert!(app.state.inner.lock().unwrap().session.is_none());
    assert_eq!(app.state.saved_accounts().len(), 1);
}

#[tokio::test]
async fn failed_save_keeps_memory_only_and_failed_forget_can_be_retried() {
    let mut app = TestApp::new().await;
    let id = app.remember(1, 123456789).await.account.unwrap();
    app.store.fail_write.store(true, Ordering::Relaxed);
    let session = app.remember(2, 223456790).await;
    assert!(session.warning && session.account.is_none());
    assert_eq!(app.store.index.lock().unwrap().selected, None);
    let list = app.list(session.id);
    app.respond(response(EMPTY)).await;
    assert!(list.await.unwrap().unwrap().is_empty());
    app.store.fail_write.store(false, Ordering::Relaxed);
    let task = app.sign_in(attempt(3), "cn", true);
    app.respond_login(123456790, &"x".repeat(2560)).await;
    let session = task.await.unwrap().unwrap();
    assert!(session.warning && session.account.is_none());
    assert_eq!(app.store.records.lock().unwrap().len(), 1);
    let task = app.restore(4, id);
    app.respond(response(EMPTY)).await;
    task.await.unwrap().unwrap();
    app.store.fail_delete.store(true, Ordering::Relaxed);
    assert_eq!(
        app.state.forget(attempt(5), id).await,
        Err(StorageUnavailable)
    );
    let (app, startup) = TestApp::start(app.store.clone()).await;
    assert_eq!(startup.restore, None);
    assert_eq!(startup.accounts[0].status, Status::Removing);
    assert_eq!(
        app.state.restore(attempt(1), id).await,
        Err(StorageUnavailable)
    );
    app.store.fail_delete.store(false, Ordering::Relaxed);
    assert!(app.state.forget(attempt(2), id).await.unwrap().is_empty());
    assert!(app.store.records.lock().unwrap().is_empty());
    assert!(app.store.index.lock().unwrap().accounts.is_empty());
}

#[tokio::test]
async fn logout_new_login_country_and_reload_interrupt_verification() {
    for action in ["logout", "login", "country", "reload", "forget"] {
        let mut app = TestApp::new().await;
        let account = app.remember(1, 123456789).await.account.unwrap();
        let active = app.authenticate(attempt(2)).await;
        let task = app.restore(3, account);
        let (_, pending) = app.next().await;
        match action {
            "logout" => app.state.logout(attempt(4)).await.unwrap(),
            "login" => {
                app.authenticate(attempt(4)).await;
            }
            "country" => {
                app.state.set_country(active.id, "us".into()).await.unwrap();
            }
            "reload" => {
                app.state.frontend_ready().await.unwrap();
            }
            _ => {
                app.state.forget(attempt(4), account).await.unwrap();
            }
        }
        assert_eq!(bounded(task).await.unwrap(), Err(Cancelled));
        assert!(pending.send(response(EMPTY)).is_err());
        assert!(app.store.index.lock().unwrap().selected.is_none());
    }
}

#[tokio::test]
async fn blocked_keyring_read_or_write_cannot_prevent_logout_or_publish_late() {
    for save in [true, false] {
        let mut app = TestApp::new().await;
        let id = app.remember(1, 123456789).await.account.unwrap();
        let (started, release) = app.store.gate();
        let task = if save {
            let task = app.sign_in(attempt(2), "cn", true);
            app.respond_login(987654321, "SENTINEL").await;
            task
        } else {
            app.restore(2, id)
        };
        bounded(started).await.unwrap();
        bounded(app.state.logout(attempt(3))).await.unwrap();
        assert_eq!(bounded(task).await.unwrap(), Err(Cancelled));
        assert_eq!(app.store.index.lock().unwrap().selected, None);
        release.send(()).unwrap();
        // Cross the keyring queue twice to drain any late write and its cleanup.
        for _ in 0..2 {
            app.state.storage.delete(Uuid::new_v4()).await.unwrap();
        }
        assert_eq!(app.store.records.lock().unwrap().len(), 1);
        assert!(app.state.frontend_ready().await.unwrap().session.is_none());
        assert!(app.requests.try_recv().is_err());
    }
}

#[tokio::test]
async fn a_discarded_session_that_cannot_be_deleted_stays_listed_until_forgotten() {
    for cancelled in [true, false] {
        let mut app = TestApp::new().await;
        let kept = app.remember(1, 123456789).await.account.unwrap();
        app.store.fail_delete.store(true, Ordering::Relaxed);
        let (started, release) = FakeStore::block_next(if cancelled {
            &app.store.block
        } else {
            &app.store.failing_index
        });
        let task = app.sign_in(attempt(2), "cn", true);
        app.respond_login(987654321, "SENTINEL").await;
        bounded(started).await.unwrap();
        if cancelled {
            app.state.cancel_login(attempt(2), None).await.unwrap();
        }
        release.send(()).unwrap();
        let result = bounded(task).await.unwrap();
        if cancelled {
            assert_eq!(result, Err(Cancelled));
        } else {
            assert!(result.unwrap().account.is_none());
        }
        // Drain the late write, its failed cleanup and the index update.
        for _ in 0..2 {
            let _ = app.state.storage.delete(Uuid::new_v4()).await;
        }
        app.state.storage.flush_index().await;
        let left: Vec<_> = app.store.records.lock().unwrap().keys().copied().collect();
        assert_eq!(left.len(), 2);

        let (app, startup) = TestApp::start(app.store.clone()).await;
        assert_eq!(startup.accounts.len(), 2, "cancelled: {cancelled}");
        for account in &startup.accounts {
            let expected = if account.id == kept {
                Status::Ready
            } else {
                Status::Removing
            };
            assert!(left.contains(&account.id));
            assert_eq!(account.status, expected);
        }
        let orphan = left.into_iter().find(|id| *id != kept).unwrap();
        app.store.fail_delete.store(false, Ordering::Relaxed);
        let accounts = app.state.forget(attempt(1), orphan).await.unwrap();
        assert_eq!(accounts.len(), 1);
        app.check_records(&[kept]).await;
    }
}

#[tokio::test]
async fn invalid_public_metadata_is_not_displayed_or_trusted() {
    let mut app = TestApp::new().await;
    app.remember(1, 123456789).await;
    app.store.index.lock().unwrap().accounts[0].mask = "SENTINEL".into();
    let (mut app, startup) = TestApp::start(app.store.clone()).await;
    assert!(startup.warning);
    assert!(startup.accounts.is_empty() && startup.restore.is_none());
    assert!(!serde_json::to_string(&startup)
        .unwrap()
        .contains("SENTINEL"));
    // The empty list is unknown, not a list without accounts.
    assert_eq!(app.state.account_list(), Err(StorageUnavailable));
    let session = app.remember(1, 987654321).await;
    assert!(session.warning && session.account.is_none());
    assert_eq!(app.store.records.lock().unwrap().len(), 1);
    assert_eq!(app.state.account_list(), Err(StorageUnavailable));
    assert_eq!(app.state.logout(attempt(3)).await, Err(StorageUnavailable));
    assert_eq!(app.state.account_list(), Err(StorageUnavailable));
}

#[tokio::test]
async fn failed_index_update_does_not_claim_a_saved_login() {
    let mut app = TestApp::new().await;
    app.store.fail_index.store(true, Ordering::Relaxed);
    let session = app.remember(1, 123456789).await;
    assert!(session.warning && session.account.is_none());
    assert!(app.state.saved_accounts().is_empty());
    let list = app.list(session.id);
    app.respond(response(EMPTY)).await;
    assert!(list.await.unwrap().unwrap().is_empty());
    app.state.storage.delete(Uuid::new_v4()).await.unwrap();
    assert!(app.store.records.lock().unwrap().is_empty());
    let (_, startup) = TestApp::start(app.store.clone()).await;
    assert!(startup.restore.is_none());
}

#[tokio::test]
async fn late_delete_cannot_clear_a_newer_login_or_change_its_region() {
    let mut app = TestApp::new().await;
    let first = app.remember(1, 123456789).await.account.unwrap();
    let second = app.remember(2, 987654321).await.account.unwrap();
    let (started, release) = app.store.gate();
    let state = app.state.clone();
    let deleting = tokio::spawn(async move { state.forget(attempt(3), first).await });
    bounded(started).await.unwrap();
    let session = app.authenticate(attempt(4)).await;
    let current = app
        .state
        .set_country(session.id, "us".into())
        .await
        .unwrap();
    release.send(()).unwrap();
    bounded(deleting).await.unwrap().unwrap();
    assert_eq!(
        app.state
            .inner
            .lock()
            .unwrap()
            .session(current.id)
            .unwrap()
            .info,
        current
    );
    let index = app.store.index.lock().unwrap();
    assert_eq!(index.selected, None);
    assert_eq!(index.accounts.len(), 1);
    assert_eq!(index.accounts[0].id, second);
}

#[tokio::test]
async fn expiry_of_a_remembered_rpc_disarms_startup_without_replaying_it() {
    let mut app = TestApp::new().await;
    let session = app.remember(1, 123456789).await;
    let state = app.state.clone();
    let raw = app.list_raw_target(session.id).await;
    let task = tokio::spawn(async move { state.call_device(session.id, &raw, "set", None).await });
    app.respond(response(EXPIRED)).await;
    assert_eq!(task.await.unwrap(), Err(CommandError::SessionExpired));
    assert!(app.requests.try_recv().is_err());
    let (_, startup) = TestApp::start(app.store.clone()).await;
    assert_eq!(startup.restore, None);
    assert_eq!(startup.accounts[0].status, Status::Expired);
}

impl TestApp {
    async fn pending_save(
        &mut self,
        sequence: u64,
        user: u64,
    ) -> (JoinHandle<Result<SessionInfo>>, std::sync::mpsc::Sender<()>) {
        let (started, release) = FakeStore::block_next(&self.store.failing_index);
        let login = self.sign_in(attempt(sequence), "us", true);
        self.respond_login(user, "SENTINEL").await;
        bounded(started).await.unwrap();
        (login, release)
    }

    async fn check_records(&self, expected: &[Uuid]) {
        // A no-op deletion crosses the credential queue after all scheduled cleanup.
        self.state.storage.delete(Uuid::new_v4()).await.unwrap();
        let records = self.store.records.lock().unwrap();
        assert_eq!(records.len(), expected.len());
        assert!(expected.iter().all(|id| records.contains_key(id)));
    }
}

#[tokio::test]
async fn failed_index_write_after_logout_cleans_up_even_if_logout_write_fails() {
    for fail_logout in [false, true] {
        let mut app = TestApp::new().await;
        let (login, release) = app.pending_save(1, 123456789).await;
        app.store.fail_index.store(fail_logout, Ordering::Relaxed);
        let state = app.state.clone();
        let logout = tokio::spawn(async move { state.logout(attempt(2)).await });
        bounded(async {
            while app.state.inner.lock().unwrap().session.is_some() {
                tokio::task::yield_now().await;
            }
        })
        .await;
        release.send(()).unwrap();
        assert_eq!(bounded(login).await.unwrap(), Err(StaleSession));
        let expected = if fail_logout {
            Err(StorageUnavailable)
        } else {
            Ok(())
        };
        assert_eq!(bounded(logout).await.unwrap(), expected);
        app.check_records(&[]).await;
        assert!(app.state.saved_accounts().is_empty());
        let disk = app.store.index.lock().unwrap();
        assert!(disk.accounts.is_empty() && disk.selected.is_none());
    }
}

#[tokio::test]
async fn failed_index_write_on_reload_restores_the_replaced_account() {
    let mut app = TestApp::new().await;
    let previous = app.remember(1, 123456789).await.account.unwrap();
    let (login, release) = app.pending_save(2, 123456789).await;
    let state = app.state.clone();
    let reload = tokio::spawn(async move { state.frontend_ready().await.unwrap() });
    bounded(async {
        while app.state.inner.lock().unwrap().frontend == 1 {
            tokio::task::yield_now().await;
        }
    })
    .await;
    release.send(()).unwrap();
    assert_eq!(bounded(login).await.unwrap(), Err(StaleSession));
    let startup = bounded(reload).await.unwrap();
    let reloaded = startup.session.unwrap();
    assert!(reloaded.warning && reloaded.account.is_none());
    assert_eq!(startup.accounts, app.state.saved_accounts());
    assert_eq!(reloaded.country, "us");
    assert_eq!(
        app.state
            .inner
            .lock()
            .unwrap()
            .session(reloaded.id)
            .unwrap()
            .info,
        reloaded
    );
    app.check_records(&[previous]).await;
    let accounts = app.state.saved_accounts();
    assert_eq!(accounts.len(), 1);
    assert_eq!(accounts[0].id, previous);
    assert_eq!(accounts[0].status, Status::Ready);
    assert_eq!(app.store.index.lock().unwrap().accounts, accounts);
}

#[tokio::test]
async fn failed_index_write_cannot_leak_into_queued_login_or_delete_the_new_key() {
    for user in [123456789, 987654321] {
        let mut app = TestApp::new().await;
        let previous = app.remember(1, 123456789).await.account.unwrap();
        let (old, release) = app.pending_save(2, 123456789).await;
        let login = app.sign_in(attempt(3), "cn", true);
        app.respond_login(user, "new").await;
        bounded(async {
            while app.state.inner.lock().unwrap().last_successful_login != 3 {
                tokio::task::yield_now().await;
            }
        })
        .await;
        release.send(()).unwrap();
        assert_eq!(bounded(old).await.unwrap(), Err(StaleSession));
        let current = bounded(login).await.unwrap().unwrap();
        let new = current.account.unwrap();
        assert!(!current.warning);
        let expected = if user == 123456789 {
            vec![new]
        } else {
            vec![previous, new]
        };
        app.check_records(&expected).await;
        let accounts = app.state.saved_accounts();
        assert_eq!(accounts.len(), expected.len());
        assert!(accounts.iter().all(|a| a.status == Status::Ready));
        let disk = app.store.index.lock().unwrap();
        assert_eq!(disk.selected, Some(new));
        assert_eq!(disk.accounts, accounts);
    }
}

#[tokio::test]
async fn late_expiry_after_failed_forget_preserves_removing_status() {
    let mut app = TestApp::new().await;
    let session = app.remember(1, 123456789).await;
    let list = app.list(session.id);
    let (_, reply) = app.next().await;
    app.store.fail_delete.store(true, Ordering::Relaxed);
    assert_eq!(
        app.state.forget(attempt(2), session.account.unwrap()).await,
        Err(StorageUnavailable)
    );
    assert!(reply.send(response(EXPIRED)).is_ok());
    assert_eq!(
        bounded(list).await.unwrap().unwrap_err(),
        CommandError::SessionExpired
    );
    assert!(app.state.inner.lock().unwrap().session.is_none());
    assert_eq!(app.state.saved_accounts()[0].status, Status::Removing);
    assert_eq!(
        app.store.index.lock().unwrap().accounts[0].status,
        Status::Removing
    );
}

#[tokio::test]
async fn dropped_login_cannot_abandon_a_failed_index_write() {
    let mut app = TestApp::new().await;
    let (login, release) = app.pending_save(1, 123456789).await;
    login.abort();
    assert!(login.await.unwrap_err().is_cancelled());
    release.send(()).unwrap();
    let startup = app.state.frontend_ready().await.unwrap();
    assert!(startup.accounts.is_empty());
    let session = startup.session.unwrap();
    assert!(session.warning && session.account.is_none());
    app.check_records(&[]).await;
}

#[tokio::test]
async fn late_cancel_waits_for_the_index_result_before_reporting_a_saved_account() {
    let mut app = TestApp::new().await;
    let (login, release) = app.pending_save(1, 123456789).await;
    let mut cancel = std::pin::pin!(app.state.cancel_login(attempt(1), None));
    tokio::select! {
        biased;
        _ = &mut cancel => panic!("cancel returned uncommitted metadata"),
        _ = std::future::ready(()) => {}
    }
    release.send(()).unwrap();
    let session = bounded(cancel).await.unwrap().unwrap();
    assert!(session.account.is_none() && session.warning);
    assert_eq!(bounded(login).await.unwrap(), Ok(session));
    app.check_records(&[]).await;
}

#[tokio::test]
async fn public_spec_is_unsigned_and_a_region_change_rejects_its_late_reply() {
    let mut app = TestApp::new().await;
    let id = app.authenticate(attempt(1)).await.id;
    let state = app.state.clone();
    let task =
        tokio::spawn(async move { state.get_spec(id, "dummy.light.demo", None, true).await });
    let (index, send) = app.next().await;
    assert_eq!(index.url, "https://miot-spec.org/miot-spec-v2/instances");
    assert_eq!(index.query, [("status".into(), "released".into())]);
    assert_eq!(index.headers, [("Accept-Encoding".into(), "gzip".into())]);
    let urn = "urn:miot-spec-v2:device:light:0000A001:dummy-demo:1";
    let catalog = json!({"instances":[{"model":"dummy.light.demo","version":1,"type":urn}]});
    assert!(send.send(response(&catalog.to_string())).is_ok());
    let (spec, send) = app.next().await;
    assert_eq!(spec.url, "https://miot-spec.org/miot-spec-v2/instance");
    assert_eq!(spec.query, [("type".into(), urn.into())]);
    assert_eq!(spec.headers, index.headers);
    let next = app.state.set_country(id, "us".into()).await.unwrap();
    assert!(send.send(response(r#"{
        "type":"urn:miot-spec-v2:device:light:0000A001:dummy-demo:1",
        "services":[{"iid":2,"type":"urn:miot-spec-v2:service:light:00007802:dummy-demo:1",
        "actions":[{"iid":1,"type":"urn:miot-spec-v2:action:toggle:00002811:dummy-demo:1","in":[],"out":[]}]}]
    }"#)).is_ok());
    assert!(matches!(bounded(task).await.unwrap(), Err(StaleSession)));
    let cached = app
        .state
        .get_spec(next.id, "dummy.light.demo", Some(urn), false)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(cached.services[0].actions[0].label, "toggle");
    assert!(app.requests.try_recv().is_err());
}

mod local;
mod qr;
mod renewal;

#[tokio::test]
async fn a_verified_save_prepared_before_a_region_rotation_retires_the_rotated_key() {
    let mut app = TestApp::new().await;
    let first = app.remember(1, 123456789).await;
    let client = app
        .state
        .inner
        .lock()
        .unwrap()
        .session(first.id)
        .unwrap()
        .client
        .clone();
    let prepared = app.state.prepare(&client, "de").await.unwrap();
    let changed = app.state.set_country(first.id, "us".into()).await.unwrap();
    assert_ne!(changed.account, first.account);
    let change = app.state.publish(
        &mut app.state.inner.lock().unwrap(),
        client,
        "de".into(),
        Some(prepared),
        None,
        false,
    );
    let latest = app.state.persist(change).await.unwrap();
    app.check_records(&[latest.account.unwrap()]).await;
    assert_eq!(app.state.saved_accounts().len(), 1);
    assert_eq!(latest.profile, first.profile);
}
