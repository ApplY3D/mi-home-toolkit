use super::*;

const FRESH: &str = r#"{"code":0,"userId":123456,"ssecurity":"Yg==","location":"https://sts.api.io.mi.com/sts","passToken":"SENTINEL-rotated"}"#;

impl TestApp {
    async fn renewable(&mut self, remember: bool) -> SessionInfo {
        self.with_pass(remember, "SENTINEL-pass").await
    }

    async fn with_pass(&mut self, remember: bool, pass: &str) -> SessionInfo {
        let task = self.sign_in(attempt(1), "de", remember);
        self.respond(response(SIGN)).await;
        self.respond(response(
            &json!({
                "userId":123456,"ssecurity":"YQ==","location":"https://sts.api.io.mi.com/sts",
                "passToken":pass
            })
            .to_string(),
        ))
        .await;
        self.respond(cookie("{}", "serviceToken=original; Path=/"))
            .await;
        bounded(task).await.unwrap().unwrap()
    }

    fn record(&self, id: Uuid) -> Value {
        serde_json::from_slice(&self.store.records.lock().unwrap()[&id]).unwrap()
    }

    async fn accept_pass(&mut self, sts_response: HttpResponse) {
        let (request, reply) = self.next().await;
        assert_eq!(request.url, "https://account.xiaomi.com/pass/serviceLogin");
        assert!(request
            .headers
            .iter()
            .any(|(k, v)| k == "Cookie" && v.contains("userId=123456; passToken=SENTINEL-pass")));
        assert!(reply.send(response(FRESH)).is_ok());
        let (sts, reply) = self.next().await;
        assert_eq!(sts.url, "https://sts.api.io.mi.com/sts");
        assert!(reply.send(sts_response).is_ok());
    }

    async fn verify_renewal(&mut self, country: &str) -> oneshot::Sender<HttpResponse> {
        self.accept_pass(cookie("{}", "serviceToken=renewed; Path=/"))
            .await;
        let (verify, reply) = self.next().await;
        assert_eq!(
            verify.url,
            format!("https://{country}.api.io.mi.com/app/home/device_list")
        );
        assert!(verify.headers.iter().any(|(k, v)| k == "Cookie"
            && v.contains("serviceToken=renewed;")
            && !v.contains("SENTINEL")));
        reply
    }

    async fn exchange(&mut self) {
        assert!(self
            .verify_renewal("de")
            .await
            .send(response(EMPTY))
            .is_ok());
    }
}

#[tokio::test]
async fn incomplete_sts_exchange_keeps_the_original_saved_account_ready_for_retry() {
    let mut app = TestApp::new().await;
    let id = app.renewable(true).await.account.unwrap();
    let original = app.record(id);
    let (mut app, _) = TestApp::start(app.store.clone()).await;
    let restore = app.restore(1, id);
    app.respond(response(EXPIRED)).await;
    app.accept_pass(response("<html>Network login</html>"))
        .await;
    assert_eq!(bounded(restore).await.unwrap(), Err(RestoreFailed));
    assert!(app.state.inner.lock().unwrap().session.is_none());
    assert_eq!(app.state.saved_accounts()[0].status, Status::Ready);
    app.check_records(&[id]).await;
    assert_eq!(app.record(id), original);

    let retry = app.restore(2, id);
    app.respond(response(EXPIRED)).await;
    let verify = app.verify_renewal("de").await;
    assert!(app.state.inner.lock().unwrap().session.is_none());
    app.check_records(&[id]).await;
    assert_eq!(app.record(id), original);
    assert!(verify.send(response(EMPTY)).is_ok());
    let saved = bounded(retry).await.unwrap().unwrap().account.unwrap();
    assert_ne!(saved, id);
    app.check_records(&[saved]).await;
    assert_eq!(
        app.record(saved)["session"]["session"]["pass_token"],
        "SENTINEL-rotated"
    );
    assert!(app.requests.try_recv().is_err());
}

#[tokio::test]
async fn restore_rotates_the_protected_pair_only_after_verification_and_reuses_inventory() {
    let mut app = TestApp::new().await;
    let original = app.renewable(true).await.account.unwrap();
    let before = app.record(original);
    let (mut app, startup) = TestApp::start(app.store.clone()).await;
    assert_eq!(startup.restore, Some(original));
    let restore = app.restore(1, original);
    app.respond(response(EXPIRED)).await;
    app.exchange().await;
    let session = bounded(restore).await.unwrap().unwrap();
    let new = session.account.unwrap();
    assert_ne!(new, original);
    assert_eq!(session.profile, Some(startup.accounts[0].profile));
    assert!(!session.warning);
    app.check_records(&[new]).await;
    let after = app.record(new);
    for key in ["user_agent", "client_id", "country"] {
        assert_eq!(before["session"][key], after["session"][key]);
    }
    let auth = &after["session"]["session"];
    assert_eq!(auth["pass_token"], "SENTINEL-rotated");
    assert_eq!(auth["service_token"], "renewed");
    assert_eq!(auth["ssecurity"], json!([98]));
    assert_eq!(auth["user_id"], "123456");
    assert!(bounded(app.state.get_devices(session.id))
        .await
        .unwrap()
        .is_empty());
    assert!(app.requests.try_recv().is_err());
    let (_, startup) = TestApp::start(app.store.clone()).await;
    assert_eq!(startup.restore, Some(new));
    assert!(!serde_json::to_string(&(startup, session))
        .unwrap()
        .contains("SENTINEL"));
}

#[tokio::test]
async fn concurrent_reads_and_an_interrupted_write_share_one_renewal_even_on_late_expiry() {
    for remember in [false, true] {
        let mut app = TestApp::new().await;
        let session = app.renewable(remember).await;
        let id = session.id;
        let raw = app.list_raw_target(id).await;
        let a = app.list(id);
        let b = app.list(id);
        let pending = [app.next().await, app.next().await];
        let state = app.state.clone();
        let rpc = tokio::spawn(async move { state.call_device(id, &raw, "write", None).await });
        let (request, late) = app.next().await;
        assert!(request.url.ends_with("/rpc/d1"));
        for (_, reply) in pending {
            assert!(reply.send(response(EXPIRED)).is_ok());
        }
        app.exchange().await;
        let first = bounded(a).await.unwrap().unwrap();
        assert!(first.is_empty());
        assert!(late.send(response(EXPIRED)).is_ok());
        assert!(bounded(b).await.unwrap().unwrap().is_empty());
        assert_eq!(bounded(rpc).await.unwrap(), Err(CommandInterrupted));
        assert!(app.requests.try_recv().is_err());
        let current = app.state.session_info(id).await.unwrap();
        assert_eq!(current.country, "de");
        // Saved-key cleanup advances the revision again.
        assert_eq!(
            current.revision,
            session.revision + if remember { 2 } else { 1 }
        );
        if remember {
            let account = current.account.unwrap();
            assert_ne!(Some(account), session.account);
            app.check_records(&[account]).await;
        } else {
            assert_eq!(current.account, None);
            app.check_records(&[]).await;
        }
        let read = app.list(id);
        let (request, reply) = app.next().await;
        assert!(request
            .headers
            .iter()
            .any(|(_, v)| v.contains("serviceToken=renewed;")));
        // A second rejection of brand-new credentials must not loop.
        assert!(reply.send(response(EXPIRED)).is_ok());
        assert_eq!(
            bounded(read).await.unwrap().unwrap_err(),
            CommandError::SessionExpired
        );
        assert!(app.requests.try_recv().is_err());
    }
}

#[tokio::test]
async fn failed_verification_keeps_the_saved_account_retryable_but_a_challenge_expires_it() {
    let mut app = TestApp::new().await;
    let id = app.renewable(true).await.account.unwrap();
    let original = app.record(id);
    let (mut app, _) = TestApp::start(app.store.clone()).await;
    let restore = app.restore(1, id);
    app.respond(response(EXPIRED)).await;
    app.respond(response(FRESH)).await;
    app.respond(cookie("{}", "serviceToken=fresh; Path=/"))
        .await;
    drop(app.next().await);
    assert_eq!(bounded(restore).await.unwrap(), Err(RestoreFailed));
    assert_eq!(app.state.saved_accounts()[0].status, Status::Ready);
    assert_eq!(app.record(id), original);
    let restore = app.restore(2, id);
    app.respond(response(EXPIRED)).await;
    app.respond(response(r#"{"code":0,"notificationUrl":"SENTINEL"}"#))
        .await;
    assert_eq!(
        bounded(restore).await.unwrap(),
        Err(CommandError::SessionExpired)
    );
    assert_eq!(app.state.saved_accounts()[0].status, Status::Expired);
    assert!(app.requests.try_recv().is_err());
}

#[tokio::test]
async fn active_network_failure_is_cooled_down_and_never_marks_a_record_expired() {
    let mut app = TestApp::new().await;
    let session = app.renewable(true).await;
    for n in 0..2 {
        let read = app.list(session.id);
        app.respond(response(EXPIRED)).await;
        if n == 0 {
            drop(app.next().await);
        }
        assert_eq!(bounded(read).await.unwrap().unwrap_err(), RequestFailed);
    }
    assert_eq!(app.state.saved_accounts()[0].status, Status::Ready);
    assert_eq!(app.state.session_info(session.id).await.unwrap(), session);
    assert!(app.requests.try_recv().is_err());
}

#[tokio::test]
async fn storage_denial_and_index_failure_keep_the_previous_key_and_warn() {
    for restoring in [false, true] {
        for index in [false, true] {
            let mut app = TestApp::new().await;
            let session = app.renewable(true).await;
            let id = session.account.unwrap();
            let original = app.record(id);
            if restoring {
                app = TestApp::start(app.store.clone()).await.0;
            }
            app.store.fail_write.store(!index, Ordering::Relaxed);
            app.store.fail_index.store(index, Ordering::Relaxed);
            let fresh = if restoring {
                let task = app.restore(1, id);
                app.respond(response(EXPIRED)).await;
                app.exchange().await;
                bounded(task).await.unwrap().unwrap()
            } else {
                let task = app.list(session.id);
                app.respond(response(EXPIRED)).await;
                app.exchange().await;
                assert!(bounded(task).await.unwrap().unwrap().is_empty());
                app.state.session_info(session.id).await.unwrap()
            };
            assert!(fresh.warning && fresh.account.is_none());
            app.check_records(&[id]).await;
            assert_eq!(app.record(id), original);
        }
    }
}

#[tokio::test]
async fn oversized_renewal_cookie_does_not_prevent_saving_a_usable_legacy_record() {
    let mut app = TestApp::new().await;
    let session = app.with_pass(true, &"x".repeat(2450)).await;
    assert!(!session.warning);
    let id = session.account.unwrap();
    let saved = app.record(id);
    assert_eq!(saved["session"]["version"], 1);
    assert!(saved["session"]["session"].get("pass_token").is_none());
    let mut invalid = saved;
    invalid["session"]["session"]["pass_token"] = json!("bad; other=1");
    app.store
        .records
        .lock()
        .unwrap()
        .insert(id, serde_json::to_vec(&invalid).unwrap());
    assert_eq!(
        app.state.restore(attempt(2), id).await,
        Err(StorageUnavailable)
    );
    assert!(app.requests.try_recv().is_err());
}

#[tokio::test]
async fn active_renewal_cannot_survive_logout_forget_switch_reload_or_region_change() {
    for action in ["logout", "forget", "switch", "reload", "region"] {
        let mut app = TestApp::new().await;
        let original = app.renewable(true).await;
        let account = original.account.unwrap();
        let read = app.list(original.id);
        app.respond(response(EXPIRED)).await;
        let (_, blocked) = app.next().await;
        match action {
            "logout" => app.state.logout(attempt(2)).await.unwrap(),
            "forget" => {
                app.state.forget(attempt(2), account).await.unwrap();
            }
            "switch" => {
                app.authenticate(attempt(2)).await;
            }
            "reload" => {
                app.state.frontend_ready().await.unwrap();
            }
            _ => {
                app.state
                    .set_country(original.id, "us".into())
                    .await
                    .unwrap();
            }
        }
        assert_eq!(bounded(read).await.unwrap().unwrap_err(), StaleSession);
        assert!(blocked.send(response(FRESH)).is_err());
        assert!(app.requests.try_recv().is_err());
        assert!(app
            .store
            .records
            .lock()
            .unwrap()
            .values()
            .all(|bytes| !String::from_utf8_lossy(bytes).contains("rotated")));
    }
}

#[tokio::test]
async fn cancelling_a_restore_during_rotation_discards_the_late_protected_write() {
    let mut app = TestApp::new().await;
    let account = app.renewable(true).await.account.unwrap();
    let (mut app, _) = TestApp::start(app.store.clone()).await;
    let task = app.restore(1, account);
    app.respond(response(EXPIRED)).await;
    let (started, release) = app.store.gate();
    app.exchange().await;
    bounded(started).await.unwrap();
    assert_eq!(app.state.cancel_login(attempt(1), None).await, Ok(None));
    assert_eq!(bounded(task).await.unwrap(), Err(Cancelled));
    release.send(()).unwrap();
    app.check_records(&[account]).await;
    assert!(app.state.inner.lock().unwrap().session.is_none());
    assert_eq!(app.store.index.lock().unwrap().selected, None);
}

#[tokio::test]
async fn country_change_cancels_a_renewal_started_during_the_protected_write() {
    let mut app = TestApp::new().await;
    let old = app.renewable(true).await;
    let (started, release) = app.store.gate();
    let state = app.state.clone();
    let change = tokio::spawn(async move { state.set_country(old.id, "us".into()).await });
    bounded(started).await.unwrap();

    // The first cancellation has run, but the old region is still active.
    let read = app.list(old.id);
    app.respond(response(EXPIRED)).await;
    let (login, pending) = app.next().await;
    assert_eq!(login.url, "https://account.xiaomi.com/pass/serviceLogin");
    release.send(()).unwrap();
    let current = bounded(change).await.unwrap().unwrap();
    assert_eq!(bounded(read).await.unwrap().unwrap_err(), StaleSession);
    assert!(pending.send(response(FRESH)).is_err());

    let read = app.list(current.id);
    app.respond(response(EXPIRED)).await;
    assert!(app.verify_renewal("us").await.send(response(EMPTY)).is_ok());
    assert!(bounded(read).await.unwrap().unwrap().is_empty());
    assert!(app.requests.try_recv().is_err());
}

// Split registration from the first poll instead of relying on scheduler timing.
#[tokio::test]
async fn expiry_before_country_change_cannot_poison_the_new_region_without_a_pass_token() {
    let mut app = TestApp::new().await;
    let old = app.authenticate(attempt(1)).await;
    let snapshot = app
        .state
        .inner
        .lock()
        .unwrap()
        .session(old.id)
        .unwrap()
        .clone();
    let pending = snapshot.client.renew(
        &miio::SessionExpired,
        &snapshot.client,
        &old.country,
        async |_| false,
    );
    let current = app.state.set_country(old.id, "us".into()).await.unwrap();
    let stale = pending.await;
    let read = app.list(current.id);
    app.respond(response(EXPIRED)).await;
    assert_eq!(
        bounded(read).await.unwrap().unwrap_err(),
        CommandError::SessionExpired
    );
    assert_eq!(stale.unwrap_err(), RenewalError::Superseded);
    assert!(app.requests.try_recv().is_err());
}

#[tokio::test]
async fn ownership_change_before_the_first_renewal_poll_prevents_any_token_request() {
    for action in [
        "logout",
        "delayed logout",
        "forget",
        "reload",
        "region",
        "switch",
        "cancel",
    ] {
        let mut app = TestApp::new().await;
        let old = app.renewable(true).await;
        if action == "delayed logout" {
            // Login 3 overtakes logout 2 but fails, leaving session 1 active.
            let switch = app.login(attempt(3), "us");
            app.respond(response("{}")).await;
            assert_eq!(bounded(switch).await.unwrap(), Err(LoginFailed));
        }
        let snapshot = app
            .state
            .inner
            .lock()
            .unwrap()
            .session(old.id)
            .unwrap()
            .clone();
        let pending = snapshot.client.renew(
            &miio::SessionExpired,
            &snapshot.client,
            &old.country,
            async |_| false,
        );
        match action {
            "logout" | "delayed logout" => app.state.logout(attempt(2)).await.unwrap(),
            "forget" => {
                app.state
                    .forget(attempt(2), old.account.unwrap())
                    .await
                    .unwrap();
            }
            "reload" => {
                app.state.frontend_ready().await.unwrap();
            }
            "region" => {
                app.state.set_country(old.id, "us".into()).await.unwrap();
            }
            "switch" => {
                app.authenticate(attempt(2)).await;
            }
            _ => {
                app.state.cancel_login(attempt(2), None).await.unwrap();
            }
        }
        tokio::select! {
            biased;
            result = pending => assert_eq!(result.unwrap_err(), RenewalError::Superseded),
            _ = app.requests.recv() => panic!("stale renewal sent a request after {action}"),
        }
        assert!(app.requests.try_recv().is_err());
    }
}

#[tokio::test]
async fn ordinary_failure_after_an_unsuccessful_switch_is_still_a_request_failure() {
    let mut app = TestApp::new().await;
    let old = app.renewable(false).await;
    let read = app.list(old.id);
    let (_, reply) = app.next().await;
    let switch = app.login(attempt(2), "us");
    app.respond(response("{}")).await;
    assert_eq!(switch.await.unwrap(), Err(LoginFailed));
    assert!(reply
        .send(HttpResponse {
            status: 502,
            ..response("unavailable")
        })
        .is_ok());
    assert_eq!(read.await.unwrap().unwrap_err(), RequestFailed);
    assert_eq!(app.state.session_info(old.id).await.unwrap(), old);
    assert!(app.requests.try_recv().is_err());
}

#[tokio::test]
async fn non_json_renewal_during_restore_preserves_the_saved_account_for_retry() {
    let mut app = TestApp::new().await;
    let account = app.renewable(true).await.account.unwrap();
    let original = app.record(account);
    let (mut app, _) = TestApp::start(app.store.clone()).await;
    let restore = app.restore(1, account);
    app.respond(response(EXPIRED)).await;
    app.respond(response("<html>sign in to the network</html>"))
        .await;
    assert_eq!(restore.await.unwrap(), Err(RestoreFailed));
    assert_eq!(app.state.saved_accounts()[0].status, Status::Ready);
    assert_eq!(app.record(account), original);
    let retry = app.restore(2, account);
    app.respond(response(EXPIRED)).await;
    app.exchange().await;
    assert!(retry.await.unwrap().is_ok());
}

#[tokio::test]
async fn a_transient_renewal_cooldown_survives_region_changes_and_reload() {
    let mut app = TestApp::new().await;
    let session = app.renewable(false).await;
    let read = app.list(session.id);
    app.respond(response(EXPIRED)).await;
    drop(app.next().await);
    assert_eq!(read.await.unwrap().unwrap_err(), RequestFailed);
    app.state
        .set_country(session.id, "us".into())
        .await
        .unwrap();
    let current = app.state.frontend_ready().await.unwrap().session.unwrap();
    let next = app.list(current.id);
    app.respond(response(EXPIRED)).await;
    tokio::select! {
        result = next => assert_eq!(result.unwrap().unwrap_err(), RequestFailed),
        _ = app.requests.recv() => panic!("renewed again during the cooldown"),
    }
}

#[tokio::test]
async fn cleanup_failure_follows_the_intermediate_key_change_in_metadata_order() {
    let mut app = TestApp::new().await;
    let old = app.renewable(true).await;
    let (started, release) = FakeStore::block_next(&app.store.deleting);
    let read = app.list(old.id);
    app.respond(response(EXPIRED)).await;
    app.exchange().await;
    bounded(started).await.unwrap();
    let interim = app.state.session_info(old.id).await.unwrap();
    assert_ne!(interim.account, old.account);
    assert!(old.profile.is_some() && interim.profile == old.profile);
    assert!(!interim.warning);
    app.store.fail_delete.store(true, Ordering::Relaxed);
    release.send(()).unwrap();
    bounded(read).await.unwrap().unwrap();
    let final_info = app.state.session_info(old.id).await.unwrap();
    assert_eq!(interim.account, final_info.account);
    assert!(final_info.warning);
    assert!(old.revision < interim.revision);
    assert!(interim.revision < final_info.revision);
}

#[tokio::test]
async fn dropping_the_request_cannot_strand_a_committed_rotation_or_forget_the_new_key() {
    let mut app = TestApp::new().await;
    let old = app.renewable(true).await;
    let (started, release) = FakeStore::block_next(&app.store.deleting);
    let late = app.list(old.id);
    let (_, delayed) = app.next().await;
    let read = app.list(old.id);
    app.respond(response(EXPIRED)).await;
    app.exchange().await;
    bounded(started).await.unwrap();
    let interim = app.state.session_info(old.id).await.unwrap();
    let new = interim.account.unwrap();
    read.abort();
    assert!(read.await.unwrap_err().is_cancelled());

    // The late reply can join an existing exchange, but it no longer owns
    // the client's credentials and must never initiate another one.
    assert!(delayed.send(response(EXPIRED)).is_ok());
    tokio::select! {
        result = late => assert_eq!(result.unwrap().unwrap_err(), StaleSession),
        _ = app.requests.recv() => panic!("reused credentials after rotation"),
    }

    // The stale picker still knows only the previous ID. It must refresh
    // before offering to forget the credential that actually holds the session.
    assert_eq!(
        bounded(app.state.forget(attempt(2), old.account.unwrap())).await,
        Err(StorageUnavailable)
    );
    let reloaded = app.state.frontend_ready().await.unwrap().session.unwrap();
    assert_eq!(reloaded.account, Some(new));
    release.send(()).unwrap();
    bounded(async {
        while app.state.session_info(reloaded.id).await.unwrap().revision == reloaded.revision {
            tokio::task::yield_now().await;
        }
    })
    .await;
    app.check_records(&[new]).await;
    assert_eq!(app.state.saved_accounts()[0].id, new);
    assert_eq!(app.store.index.lock().unwrap().selected, Some(new));
}

#[tokio::test]
async fn expiry_and_memory_only_switch_keep_the_actual_saved_keys_after_rotation_or_denial() {
    for denied in [false, true] {
        for expired in [false, true] {
            let mut app = TestApp::new().await;
            let old = app.renewable(true).await;
            app.store.fail_write.store(denied, Ordering::Relaxed);
            let read = app.list(old.id);
            app.respond(response(EXPIRED)).await;
            app.exchange().await;
            bounded(read).await.unwrap().unwrap();
            // Leave the rotation reply unobserved by the frontend.
            if expired {
                let next = app.list(old.id);
                app.respond(response(EXPIRED)).await;
                assert_eq!(
                    bounded(next).await.unwrap().unwrap_err(),
                    CommandError::SessionExpired
                );
            } else {
                let switched = app.authenticate(attempt(2)).await;
                assert_eq!(switched.account, None);
                app.state.logout(attempt(3)).await.unwrap();
            }
            let accounts = app.state.saved_accounts();
            assert_eq!(accounts.len(), 1);
            let saved = &accounts[0];
            assert_eq!(Some(saved.id) == old.account, denied);
            let status = if expired && !denied {
                Status::Expired
            } else {
                Status::Ready
            };
            assert_eq!(saved.status, status);
            app.check_records(&[saved.id]).await;
            assert_eq!(app.store.index.lock().unwrap().accounts, accounts);
            assert!(app.requests.try_recv().is_err());
        }
    }
}

pub(super) const DEVICES: &str = r#"{"code":0,"result":{"list":[{
        "did":"d1","name":"Lamp","model":"dummy.light.demo","isOnline":true,
        "adminFlag":1,"bssid":"","desc":"","extra":{},"family_id":0,
        "latitude":"","longitude":"","localip":"","mac":"","p2p_id":"",
        "parent_id":"","parent_model":"","pd_id":0,"permitLevel":0,"pid":"0",
        "reset_flag":0,"rssi":0,"shareFlag":0,"show_mode":0,"ssid":"","token":"dummy","uid":123456
    }]}}"#;

#[tokio::test]
async fn readings_use_the_verified_inventory_and_never_replay_after_rotation() {
    let mut app = TestApp::new().await;
    let session = app.renewable(true).await;
    let id = session.id;
    let list = app.list(id);
    app.respond(response(DEVICES)).await;
    assert_eq!(bounded(list).await.unwrap().unwrap().len(), 1);
    let read = |state: Arc<AppState<Mock>>| {
        tokio::spawn(async move {
            let target = ReadTarget {
                did: "d1".into(),
                model: "dummy.light.demo".into(),
                spec_type: None,
            };
            state.get_readings(id, &target, false).await
        })
    };
    let first = read(app.state.clone());
    let urn = "urn:miot-spec-v2:device:light:0000A001:dummy-demo:1";
    app.respond(response(
        &json!({"instances":[{"model":"dummy.light.demo","version":1,"type":urn}]}).to_string(),
    ))
    .await;
    app.respond(response(&json!({"type":urn,"services":[{
        "iid":2,"type":"urn:miot-spec-v2:service:light:00007802",
        "properties":[{"iid":1,"type":"urn:miot-spec-v2:property:on:00000006","access":["read"],"format":"bool"}]
    }]}).to_string())).await;
    let (req, reply) = app.next().await;
    assert_eq!(req.url, "https://de.api.io.mi.com/app/miotspec/prop/get");
    assert!(reply.send(response(EXPIRED)).is_ok());
    assert!(app
        .verify_renewal("de")
        .await
        .send(response(DEVICES))
        .is_ok());
    assert!(matches!(
        bounded(first).await.unwrap(),
        Ok(Readings::Renewed)
    ));
    assert_ne!(
        app.state.session_info(id).await.unwrap().account,
        session.account
    );
    assert!(app.requests.try_recv().is_err());

    let result = r#"{"code":0,"result":[{"did":"d1","siid":2,"piid":1,"code":0,"value":false}]}"#;
    let second = read(app.state.clone());
    let (req, reply) = app.next().await;
    assert!(req
        .headers
        .iter()
        .any(|(k, v)| k == "Cookie" && v.contains("serviceToken=renewed;")));
    assert!(reply.send(response(result)).is_ok());
    let snapshot = bounded(second).await.unwrap().unwrap();
    assert_eq!(
        serde_json::to_value(snapshot).unwrap()["services"][0]["properties"][0]["state"]["value"],
        false
    );

    let late = read(app.state.clone());
    let (_, reply) = app.next().await;
    app.state.set_country(id, "us".into()).await.unwrap();
    assert!(reply.send(response(result)).is_ok());
    assert!(matches!(bounded(late).await.unwrap(), Err(StaleSession)));
    assert!(app.requests.try_recv().is_err());
}

#[tokio::test]
async fn property_write_cancellation_and_expiry_never_restore_or_replay_a_ticket() {
    use miio::miot::{Check, WriteResult};
    for check in [false, true] {
        let mut app = TestApp::new().await;
        let session = app.renewable(true).await;
        let id = session.id;
        let list = app.list(id);
        app.respond(response(DEVICES)).await;
        bounded(list).await.unwrap().unwrap();
        let target = json!({"did":"d1","model":"dummy.light.demo"});
        let read = |state: Arc<AppState<Mock>>| {
            let target = serde_json::from_value(target.clone()).unwrap();
            tokio::spawn(async move { state.get_readings(id, &target, false).await })
        };
        let write = |state: Arc<AppState<Mock>>, view: &Value| {
            let change = serde_json::from_value(json!({
                "target":target,"siid":2,"piid":1,"value":true,
                "ticket":view["services"][0]["properties"][0]["control"]["ticket"]
            }))
            .unwrap();
            tokio::spawn(async move { state.set_property(id, &change).await })
        };
        let first = read(app.state.clone());
        let urn = "urn:miot-spec-v2:device:light:0000A001:dummy-demo:1";
        app.respond(response(
            &json!({"instances":[{"model":"dummy.light.demo","version":1,"type":urn}]}).to_string(),
        ))
        .await;
        app.respond(response(&json!({"type":urn,"services":[{
            "iid":2,"type":"urn:miot-spec-v2:service:light:00007802",
            "properties":[{"iid":1,"type":"urn:miot-spec-v2:property:on:00000006","access":["read","write"],"format":"bool"}]
        }]}).to_string())).await;
        let off = r#"{"code":0,"result":[{"did":"d1","siid":2,"piid":1,"code":0,"value":false}]}"#;
        app.respond(response(off)).await;
        let view = serde_json::to_value(bounded(first).await.unwrap().unwrap()).unwrap();
        let cancelled = write(app.state.clone(), &view);
        let (req, reply) = app.next().await;
        assert_eq!(req.url, "https://de.api.io.mi.com/app/miotspec/prop/set");
        assert!(matches!(
            bounded(write(app.state.clone(), &view)).await.unwrap(),
            Ok(WriteResult::Busy)
        ));
        cancelled.abort();
        assert!(bounded(cancelled).await.is_err());
        assert!(reply.is_closed());
        assert!(matches!(
            bounded(write(app.state.clone(), &view)).await.unwrap(),
            Ok(WriteResult::Stale)
        ));

        let next = read(app.state.clone());
        app.respond(response(off)).await;
        let view = serde_json::to_value(bounded(next).await.unwrap().unwrap()).unwrap();
        let task = write(app.state.clone(), &view);
        let (req, reply) = app.next().await;
        assert!(req.url.ends_with("/prop/set"));
        let reply = if check {
            assert!(reply
                .send(response(
                    r#"{"code":0,"result":[{"did":"d1","siid":2,"piid":1,"code":0}]}"#
                ))
                .is_ok());
            let (get, reply) = app.next().await;
            assert!(get.url.ends_with("/prop/get"));
            reply
        } else {
            reply
        };
        assert!(reply.send(response(EXPIRED)).is_ok());
        assert!(app
            .verify_renewal("de")
            .await
            .send(response(DEVICES))
            .is_ok());
        let outcome = bounded(task).await.unwrap().unwrap();
        if check {
            assert!(matches!(
                outcome,
                WriteResult::Acknowledged {
                    pending: false,
                    check: Check::Renewed
                }
            ));
        } else {
            assert!(matches!(outcome, WriteResult::Renewed));
        }
        assert_ne!(
            app.state.session_info(id).await.unwrap().account,
            session.account
        );
        assert!(matches!(
            bounded(write(app.state.clone(), &view)).await.unwrap(),
            Ok(WriteResult::Stale)
        ));
        assert!(app.requests.try_recv().is_err());
    }
}

#[tokio::test]
async fn native_playback_cancellation_region_and_renewal_never_repeat_an_action() {
    use miio::miot::ActionResult;
    for end in ["cancel", "region", "renew"] {
        let mut app = TestApp::new().await;
        let id = app.renewable(true).await.id;
        let devices = DEVICES.replace("dummy.light.demo", "dummy.wifispeaker.demo");
        let list = app.list(id);
        app.respond(response(&devices)).await;
        bounded(list).await.unwrap().unwrap();
        let target = json!({"did":"d1","model":"dummy.wifispeaker.demo"});
        let read = |state: Arc<AppState<Mock>>| {
            let target = serde_json::from_value(target.clone()).unwrap();
            tokio::spawn(async move { state.get_readings(id, &target, false).await })
        };
        let first = read(app.state.clone());
        let urn = "urn:miot-spec-v2:device:speaker:0000A015:dummy-demo:2";
        app.respond(response(
            &json!({"instances":[{"model":target["model"],"version":2,"type":urn}]}).to_string(),
        ))
        .await;
        app.respond(response(&json!({"type":urn,"services":[{
            "iid":3,"type":"urn:miot-spec-v2:service:play-control:0000781D:dummy-demo:1",
            "actions":[{"iid":3,"type":"urn:miot-spec-v2:action:next:0000280F:dummy-demo:1","in":[],"out":[]}]
        }]}).to_string())).await;
        let view = serde_json::to_value(bounded(first).await.unwrap().unwrap()).unwrap();
        let run = |state: Arc<AppState<Mock>>| {
            let invocation = serde_json::from_value(json!({
                "target":target,"siid":3,"aiid":3,"inputs":[],
                "ticket":view["services"][0]["actions"][0]["ticket"]
            }))
            .unwrap();
            tokio::spawn(async move { state.invoke_action(id, &invocation).await })
        };
        let task = run(app.state.clone());
        let (req, reply) = app.next().await;
        assert_eq!(req.url, "https://de.api.io.mi.com/app/miotspec/action");
        assert!(matches!(
            bounded(read(app.state.clone())).await.unwrap(),
            Ok(Readings::Busy)
        ));
        assert!(matches!(
            bounded(run(app.state.clone())).await.unwrap(),
            Ok(ActionResult::Busy)
        ));
        match end {
            "cancel" => {
                task.abort();
                assert!(bounded(task).await.is_err());
                assert!(reply.is_closed());
            }
            "region" => {
                app.state.set_country(id, "us".into()).await.unwrap();
                assert!(reply.send(response(EXPIRED)).is_ok());
                assert!(matches!(bounded(task).await.unwrap(), Err(StaleSession)));
            }
            _ => {
                assert!(reply.send(response(EXPIRED)).is_ok());
                assert!(app
                    .verify_renewal("de")
                    .await
                    .send(response(&devices))
                    .is_ok());
                assert!(matches!(
                    bounded(task).await.unwrap(),
                    Ok(ActionResult::Renewed)
                ));
            }
        }
        assert!(matches!(
            bounded(run(app.state.clone())).await.unwrap(),
            Ok(ActionResult::Stale) | Err(StaleSession)
        ));
        assert!(app.requests.try_recv().is_err());
    }
}

#[tokio::test]
async fn memory_only_rpc_renewal_changes_revision_between_readings_and_lan() {
    let mut app = TestApp::new().await;
    let session = app.renewable(false).await;
    let id = session.id;
    let devices = DEVICES.replace("dummy.light.demo", "yeelink.light.color5");
    let list = app.list(id);
    app.respond(response(&devices)).await;
    bounded(list).await.unwrap().unwrap();

    let target = || ReadTarget {
        did: "d1".into(),
        model: "yeelink.light.color5".into(),
        spec_type: None,
    };
    let state = app.state.clone();
    let read = tokio::spawn(async move { state.get_readings(id, &target(), false).await });
    app.respond(response(r#"{"instances":[{"model":"dummy.light.demo","type":"urn:miot-spec-v2:device:light:0000A001:dummy-demo:1","version":1}]}"#)).await;
    app.respond(response(
        r#"{"code":0,"result":["on","64","4000","65280"]}"#,
    ))
    .await;
    assert!(matches!(
        bounded(read).await.unwrap(),
        Ok(Readings::Available { .. })
    ));
    assert_eq!(app.state.session_info(id).await.unwrap(), session);

    let state = app.state.clone();
    let raw = state.current_raw(id).await;
    let manual = tokio::spawn(async move { state.call_device(id, &raw, "test", None).await });
    app.respond(response(EXPIRED)).await;
    assert!(app
        .verify_renewal("de")
        .await
        .send(response(&devices))
        .is_ok());
    assert_eq!(bounded(manual).await.unwrap(), Err(CommandInterrupted));
    let renewed = app.state.session_info(id).await.unwrap();
    assert_eq!(renewed.revision, session.revision + 1);

    let state = app.state.clone();
    let lan = tokio::spawn(async move { state.read_lan_control(id, &target(), false).await });
    let (request, reply) = app.next().await;
    assert!(request.url.ends_with("/rpc/d1"));
    assert!(reply.send(response(r#"{"code":0,"result":["0"]}"#)).is_ok());
    assert!(matches!(
        bounded(lan).await.unwrap(),
        Ok(miio::miot::LanControl::Available { enabled: false, .. })
    ));
    assert_eq!(app.state.session_info(id).await.unwrap(), renewed);
    assert!(app.requests.try_recv().is_err());
}

#[tokio::test]
async fn setup_allows_a_slow_lan_setting_but_background_checks_yield() {
    let mut app = TestApp::new().await;
    let id = app.renewable(false).await.id;
    let devices = DEVICES.replace("dummy.light.demo", "yeelink.light.color5");
    let list = app.list(id);
    app.respond(response(&devices)).await;
    bounded(list).await.unwrap().unwrap();

    // Inventory waits for the index worker on a real thread. Only the LAN
    // reads should run with a clock that can jump straight to a timeout.
    tokio::time::pause();
    for setup in [false, true] {
        let state = app.state.clone();
        let target =
            serde_json::from_value(json!({"did":"d1","model":"yeelink.light.color5"})).unwrap();
        let task = tokio::spawn(async move { state.read_lan_control(id, &target, setup).await });
        let (_, reply) = app.next().await;
        tokio::time::sleep(Duration::from_secs(3)).await;
        if setup {
            assert!(reply.send(response(r#"{"code":0,"result":["0"]}"#)).is_ok());
            assert!(matches!(
                task.await.unwrap(),
                Ok(miio::miot::LanControl::Available { enabled: false, .. })
            ));
        } else {
            assert!(reply.is_closed());
            assert!(matches!(
                task.await.unwrap(),
                Ok(miio::miot::LanControl::Unavailable)
            ));
        }
    }
}

#[tokio::test]
async fn lan_ticket_is_exclusive_and_dies_on_cancel_replacement_or_verification_expiry() {
    use miio::miot::{Check, LanControl, WriteResult};
    for end in ["cancel", "replacement", "renew"] {
        let mut app = TestApp::new().await;
        let id = app.renewable(false).await.id;
        let devices = DEVICES.replace("dummy.light.demo", "yeelink.light.color5");
        let list = app.list(id);
        app.respond(response(&devices)).await;
        bounded(list).await.unwrap().unwrap();
        let target = json!({"did":"d1","model":"yeelink.light.color5"});
        let read = |state: Arc<AppState<Mock>>| {
            let target = serde_json::from_value(target.clone()).unwrap();
            tokio::spawn(async move { state.read_lan_control(id, &target, false).await })
        };
        let task = read(app.state.clone());
        app.respond(response(r#"{"code":0,"result":["0"]}"#)).await;
        let LanControl::Available {
            enabled: false,
            ticket,
        } = bounded(task).await.unwrap().unwrap()
        else {
            panic!("expected LAN disabled")
        };
        let write = |state: Arc<AppState<Mock>>| {
            let change = serde_json::from_value(json!({
                "target":target,"field":"Lan","ticket":ticket,"value":true
            }))
            .unwrap();
            tokio::spawn(async move { state.set_light(id, &change).await })
        };
        let task = write(app.state.clone());
        let (request, reply) = app.next().await;
        assert_eq!(request.url, "https://de.api.io.mi.com/app/home/rpc/d1");
        assert!(matches!(
            bounded(read(app.state.clone())).await.unwrap(),
            Ok(LanControl::Busy)
        ));
        assert!(matches!(
            bounded(write(app.state.clone())).await.unwrap(),
            Ok(WriteResult::Busy)
        ));
        assert!(matches!(
            app.state
                .call_device(id, &app.state.current_raw(id).await, "manual", None)
                .await,
            Err(RawBusy)
        ));
        if end == "cancel" {
            task.abort();
            assert!(bounded(task).await.is_err());
            assert!(reply.is_closed());
        } else {
            assert!(reply
                .send(response(r#"{"code":0,"result":["ok"]}"#))
                .is_ok());
            let (check, reply) = app.next().await;
            assert_eq!(check.url, request.url);
            if end == "replacement" {
                let list = app.list(id);
                app.respond(response(&devices)).await;
                bounded(list).await.unwrap().unwrap();
                assert!(reply.send(response(EXPIRED)).is_ok());
                assert!(matches!(
                    bounded(task).await.unwrap(),
                    Ok(WriteResult::Unknown)
                ));
            } else {
                assert!(reply.send(response(EXPIRED)).is_ok());
                assert!(app
                    .verify_renewal("de")
                    .await
                    .send(response(&devices))
                    .is_ok());
                assert!(matches!(
                    bounded(task).await.unwrap(),
                    Ok(WriteResult::Acknowledged {
                        pending: false,
                        check: Check::Renewed
                    })
                ));
            }
        }
        assert!(matches!(
            bounded(write(app.state.clone())).await.unwrap(),
            Ok(WriteResult::Stale)
        ));
        assert!(app.requests.try_recv().is_err());
    }
}

#[tokio::test]
async fn a_late_list_cannot_restore_a_removed_raw_target_or_its_token_reference() {
    for renew in [false, true] {
        let mut app = TestApp::new().await;
        let id = app.renewable(false).await.id;
        let raw = app.list_raw_target(id).await;
        let old = app.list(id);
        let (_, late) = app.next().await;
        let state = app.state.clone();
        let refresh = tokio::spawn(async move { state.refresh_inventory(id, Some("d1")).await });
        if renew {
            app.respond(response(EXPIRED)).await;
            app.exchange().await;
        } else {
            app.respond(response(EMPTY)).await;
        }
        let reply = bounded(refresh).await.unwrap().unwrap();
        assert!(reply.inventory.unwrap().devices.is_empty());
        assert_eq!(reply.session.revision, u64::from(renew));
        late.send(response(DEVICES)).ok().unwrap();
        assert!(bounded(old).await.unwrap().unwrap().is_empty());
        let current_revision = miio::RawTarget {
            revision: reply.session.revision,
            ..raw
        };
        assert_eq!(
            app.state
                .run_command(id, &current_revision, "get_prop", None)
                .await,
            Err(RawUnavailable)
        );
        assert!(app.requests.try_recv().is_err());
    }
}

#[tokio::test]
async fn interrupted_raw_reply_publishes_the_new_reveal_reference_without_replaying() {
    let mut app = TestApp::new().await;
    let id = app.renewable(false).await.id;
    let old = app.list_raw_target(id).await;
    let initial = serde_json::to_value(app.state.inventory_reply(id).await.unwrap()).unwrap();
    let state = app.state.clone();
    let send = tokio::spawn(async move {
        state
            .device_reply(id, state.run_command(id, &old, "get_prop", None))
            .await
    });
    app.respond(response(EXPIRED)).await;
    app.verify_renewal("de")
        .await
        .send(response(DEVICES))
        .ok()
        .unwrap();
    let reply = bounded(send).await.unwrap().unwrap();
    assert_eq!(reply.result, Err(CommandInterrupted));
    let renewed = serde_json::to_value(reply).unwrap();
    let before = &initial["inventory"]["devices"][0];
    let after = &renewed["inventory"]["devices"][0];
    assert_eq!(after["token"], "");
    assert_ne!(after["tokenRef"], before["tokenRef"]);
    let raw = raw_target(after, 1);
    let reveal = |row: &Value| {
        app.state
            .reveal_token(
                id,
                &raw.target,
                serde_json::from_value(row["tokenRef"].clone()).unwrap(),
            )
            .unwrap()
    };
    assert!(reveal(before).is_none());
    assert!(reveal(after).is_some());
    for stale in [raw_target(before, 1), raw_target(after, 0)] {
        assert_eq!(
            app.state.run_command(id, &stale, "get_prop", None).await,
            Err(RawUnavailable)
        );
    }
    assert!(app.requests.try_recv().is_err());
}

#[tokio::test]
async fn optional_wifi_telemetry_allows_restore_and_renewal() {
    let mut app = TestApp::new().await;
    let account = app.renewable(true).await.account.unwrap();
    let (mut app, _) = TestApp::start(app.store.clone()).await;
    let mut body: Value = serde_json::from_str(DEVICES).unwrap();
    let row = body["result"]["list"][0].as_object_mut().unwrap();
    row.remove("bssid");
    row.insert("rssi".into(), Value::Null);
    let restore = app.restore(1, account);
    app.respond(response(&body.to_string())).await;
    let session = bounded(restore).await.unwrap().unwrap();
    assert_eq!(session.account, Some(account));
    assert_eq!(
        bounded(app.state.get_devices(session.id))
            .await
            .unwrap()
            .len(),
        1
    );
    let list = app.list(session.id);
    app.respond(response(EXPIRED)).await;
    let verify = app.verify_renewal("de").await;
    assert!(verify.send(response(&body.to_string())).is_ok());
    assert_eq!(bounded(list).await.unwrap().unwrap().len(), 1);
    assert_ne!(
        app.state.session_info(session.id).await.unwrap().account,
        Some(account)
    );
}

#[tokio::test]
async fn only_explicit_rpc_rejections_are_definite() {
    let mut app = TestApp::new().await;
    let id = app.renewable(false).await.id;
    let raw = app.list_raw_target(id).await;
    let cloud =
        |code: i32, rejected: bool| json!({"kind":"RawCloudError","code":code,"rejected":rejected});
    let unknown = json!({"kind":"RequestFailed"});
    for (body, expected) in [
        (
            r#"{"error":{"code":-5001,"message":"private"}}"#,
            cloud(-5001, false),
        ),
        (r#"{"code":-9999}"#, cloud(-9999, false)),
        (r#"{"code":0,"error":{"code":-32601}}"#, cloud(-32601, true)),
        (r#"{"code":-32602}"#, cloud(-32602, true)),
        (r#"{"code":"0","result":["ok"]}"#, unknown.clone()),
        (r#"{"error":{},"result":["ok"]}"#, unknown.clone()),
        (r#"{"error":"","result":["ok"]}"#, unknown.clone()),
        (r#"{"error":{"code":0}}"#, unknown.clone()),
        (r#"{"error":{"code":"-32601"}}"#, unknown.clone()),
        (
            r#"{"error":{"code":-32601},"result":["ok"]}"#,
            unknown.clone(),
        ),
        (r#"{"error":{"code":-5001,"code":-32601}}"#, unknown.clone()),
        (r#"{"error":{"message":"private"}}"#, unknown.clone()),
        (r#"{"error":[-32601]}"#, unknown.clone()),
        (r#"{"code":-32601,"error":{"code":-9999}}"#, unknown.clone()),
        ("invalid", unknown.clone()),
        ("{}", unknown),
    ] {
        let state = app.state.clone();
        let request = state.run_command(id, &raw, "custom", None);
        let (result, ()) = tokio::join!(request, app.respond(response(body)));
        assert_eq!(serde_json::to_value(result.unwrap_err()).unwrap(), expected);
        assert!(app.requests.try_recv().is_err());
    }
}
