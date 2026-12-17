use super::*;

const TICKET: &str = r#"{
    "loginUrl":"https://ak.account.xiaomi.com/longPolling/login?ticket=demo&sid=xiaomiio",
    "lp":"https://ak.lp.account.xiaomi.com/lp/s?k=SENTINEL-poll"
}"#;
const APPROVAL: &str = r#"{"userId":123456,"ssecurity":"Yg==","passToken":"SENTINEL-pass",
    "location":"https://sts.api.io.mi.com/sts?ticket=SENTINEL-callback"}"#;

impl TestApp {
    fn qr(&self, sequence: u64, remember: bool) -> JoinHandle<Result<SessionInfo>> {
        let state = self.state.clone();
        tokio::spawn(async move {
            state
                .login_qr(attempt(sequence), "de".into(), remember, |event| {
                    assert!(!serde_json::to_string(&event).unwrap().contains("SENTINEL"));
                    true
                })
                .await
        })
    }

    async fn approve(&mut self) -> oneshot::Sender<HttpResponse> {
        self.respond(response(TICKET)).await;
        self.respond(response(APPROVAL)).await;
        self.respond(cookie("{}", "serviceToken=qr-token; Path=/"))
            .await;
        let (request, verify) = self.next().await;
        assert_eq!(request.url, "https://de.api.io.mi.com/app/home/device_list");
        assert!(request.headers.iter().any(|(k, v)| k == "Cookie"
            && v.contains("userId=123456;")
            && v.contains("serviceToken=qr-token;")));
        verify
    }
}

#[tokio::test]
async fn only_verified_opted_in_qr_credentials_can_replace_a_saved_account() {
    for remember in [false, true] {
        let mut app = TestApp::new().await;
        let previous = app.remember(1, 123456).await;
        let old = previous.account.unwrap();
        let failed = app.qr(2, remember);
        let verify = app.approve().await;
        assert_eq!(
            app.state.session_info(previous.id).await,
            Ok(previous.clone())
        );
        app.check_records(&[old]).await;
        assert!(verify.send(response(EXPIRED)).is_ok());
        assert_eq!(bounded(failed).await.unwrap(), Err(LoginFailed));
        assert_eq!(app.state.session_info(previous.id).await, Ok(previous));
        app.check_records(&[old]).await;

        let login = app.qr(3, remember);
        assert!(app.approve().await.send(response(EMPTY)).is_ok());
        let session = bounded(login).await.unwrap().unwrap();
        assert!(!session.warning);
        assert!(bounded(app.state.get_devices(session.id))
            .await
            .unwrap()
            .is_empty());
        assert!(app.requests.try_recv().is_err());
        assert!(!serde_json::to_string(&session)
            .unwrap()
            .contains("SENTINEL"));
        assert_eq!(app.store.index.lock().unwrap().selected, session.account);
        if remember {
            let new = session.account.unwrap();
            assert_ne!(new, old);
            app.check_records(&[new]).await;
            let records = app.store.records.lock().unwrap();
            let saved: Value = serde_json::from_slice(&records[&new]).unwrap();
            let pair = &saved["session"]["session"];
            assert_eq!(pair["pass_token"], "SENTINEL-pass");
            assert_eq!(pair["service_token"], "qr-token");
            assert_eq!(pair["ssecurity"], json!([98]));
            assert!(!saved.to_string().contains("SENTINEL-poll"));
        } else {
            assert_eq!(session.account, None);
            app.check_records(&[old]).await;
        }
    }
}

#[tokio::test(start_paused = true)]
async fn full_length_qr_timeout_repolls_immediately_within_the_original_deadline() {
    let mut app = TestApp::new().await;
    let login = app.qr(1, false);
    let mut ticket: Value = serde_json::from_str(TICKET).unwrap();
    ticket["timeout"] = json!(31);
    app.respond(response(&ticket.to_string())).await;

    // Hold the first reply until the mock transport's 30s timeout fires.
    let (first, held) = app.next().await;
    assert_eq!(first.url, ticket["lp"]);
    let start = tokio::time::Instant::now();
    let (second, pending) = timeout(Duration::from_secs(31), app.requests.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(start.elapsed(), Duration::from_secs(30));
    assert!(held.is_closed());
    assert_eq!(second.url, first.url);
    assert_eq!(bounded(login).await.unwrap(), Err(QrExpired));
    assert_eq!(start.elapsed(), Duration::from_secs(31));
    assert!(pending.is_closed());
    assert!(app.requests.try_recv().is_err());
}

#[tokio::test]
async fn late_approval_cannot_survive_an_attempt_or_region_change() {
    for action in [
        "cancel", "refresh", "password", "logout", "reload", "country",
    ] {
        let mut app = TestApp::new().await;
        let old = app.authenticate(attempt(1)).await;
        let login = app.qr(2, true);
        app.respond(response(TICKET)).await;
        let (_, pending) = app.next().await;
        match action {
            "cancel" => assert_eq!(app.state.cancel_login(attempt(2), None).await, Ok(None)),
            "refresh" => {
                let refreshed = app.qr(3, false);
                app.respond(response(r#"{"timeout":0}"#)).await;
                assert_eq!(bounded(refreshed).await.unwrap(), Err(QrExpired));
            }
            "password" => {
                app.authenticate(attempt(3)).await;
            }
            "logout" => app.state.logout(attempt(3)).await.unwrap(),
            "reload" => {
                app.state.frontend_ready().await.unwrap();
            }
            _ => {
                app.state.set_country(old.id, "us".into()).await.unwrap();
            }
        }
        assert_eq!(bounded(login).await.unwrap(), Err(Cancelled));
        assert!(pending.send(response(APPROVAL)).is_err());
        app.check_records(&[]).await;
        assert!(app.requests.try_recv().is_err());
    }
}

#[tokio::test]
async fn cancel_during_verification_or_storage_discards_the_candidate() {
    for saving in [false, true] {
        let mut app = TestApp::new().await;
        let task = app.qr(1, true);
        let verify = app.approve().await;
        if saving {
            let (started, release) = app.store.gate();
            assert!(verify.send(response(EMPTY)).is_ok());
            bounded(started).await.unwrap();
            app.state.cancel_login(attempt(1), None).await.unwrap();
            release.send(()).unwrap();
        } else {
            app.state.cancel_login(attempt(1), None).await.unwrap();
            let _ = verify.send(response(EMPTY));
        }
        assert_eq!(bounded(task).await.unwrap(), Err(Cancelled));
        assert!(app.state.frontend_ready().await.unwrap().session.is_none());
        app.check_records(&[]).await;
    }
}
