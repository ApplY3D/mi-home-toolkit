use super::{fixtures::authenticated, mock_transport::response};
use crate::SessionExpired;
use serde_json::json;

// Observed on /home/device_list with HTTP 426, even though code is zero.
const EXPIRED: &str = r#"{"code":0,"message":"SERVICETOKEN_EXPIRED"}"#;

#[tokio::test]
async fn exact_marker_expires_list_refresh_and_write_without_replay() {
    for status in [426, 200, 401] {
        let mi = authenticated(vec![response(status, EXPIRED)]);
        let err = mi.get_devices(None, None).await.unwrap_err();
        assert!(err.is::<SessionExpired>());
        let sent = mi.transport.finish();
        assert_eq!(sent.len(), 1);
        assert!(sent[0].url.ends_with("/home/device_list"));

        let mi = authenticated(vec![response(status, EXPIRED)]);
        let err = mi.get_device("1", None).await.unwrap_err();
        assert!(err.is::<SessionExpired>());
        assert_eq!(mi.transport.finish().len(), 1);

        let mi = authenticated(vec![response(status, EXPIRED)]);
        let err = mi
            .call_device("1", "set_ps", Some(json!(["cfg_lan_ctrl", "0"])), None)
            .await
            .unwrap_err();
        assert!(err.is::<SessionExpired>());
        let sent = mi.transport.finish();
        assert_eq!(sent.len(), 1);
        assert!(sent[0].url.ends_with("/home/rpc/1"));
    }
}

#[tokio::test]
async fn expiry_precedes_command_error_validation() {
    for body in [
        r#"{"code":"0","message":"SERVICETOKEN_EXPIRED"}"#,
        r#"{"code":2147483648,"message":"SERVICETOKEN_EXPIRED"}"#,
        r#"{"error":{},"message":"SERVICETOKEN_EXPIRED"}"#,
        r#"{"error":"x","message":"SERVICETOKEN_EXPIRED"}"#,
    ] {
        let mi = authenticated(vec![response(426, body)]);
        assert!(mi
            .get_devices(None, None)
            .await
            .unwrap_err()
            .is::<SessionExpired>());
        assert_eq!(mi.transport.finish().len(), 1);

        let mi = authenticated(vec![response(200, body)]);
        let err = mi.call_device("1", "set_ps", None, None).await.unwrap_err();
        assert!(err.is::<SessionExpired>());
        assert_eq!(mi.transport.finish().len(), 1);
    }
}

#[tokio::test]
async fn a_device_list_tolerates_non_numeric_error_metadata() {
    for body in [
        r#"{"code":"0","result":{"list":[]}}"#,
        r#"{"error":{},"result":{"list":[]}}"#,
        r#"{"error":"","result":{"list":[]}}"#,
    ] {
        let mi = authenticated(vec![response(200, body)]);
        assert!(mi.get_devices(None, None).await.unwrap().is_empty());
        assert_eq!(mi.transport.finish().len(), 1);
    }
}

#[tokio::test]
async fn status_numeric_code_or_similar_message_alone_does_not_expire() {
    for (reply, detail) in [
        (response(426, ""), "426"),
        (
            response(426, "Upgrade Required").with("Upgrade", "h2c"),
            "426",
        ),
        (response(426, "<html>SERVICETOKEN_EXPIRED</html>"), "426"),
        (
            response(426, r#"{"message":"SERVICETOKEN_EXPIRED "}"#),
            "426",
        ),
        (
            response(426, r#"{"error":{"message":"SERVICETOKEN_EXPIRED"}}"#),
            "426",
        ),
        (
            response(401, r#"{"code":0,"message":"unauthorized"}"#),
            "401",
        ),
        (
            response(200, r#"{"code":2,"message":"invalid signature"}"#),
            "error 2",
        ),
        (
            response(200, r#"{"code":3,"result":{"list":[]}}"#),
            "error 3",
        ),
        (
            response(
                200,
                r#"{"code":0,"error":{"code":2,"message":"invalid signature"}}"#,
            ),
            "error 2",
        ),
        (
            response(200, r#"{"code":0,"message":"INVALID_SIGNATURE"}"#),
            "invalid signature",
        ),
        (
            response(200, r#"{"message":"servicetoken_expired"}"#),
            "missing result",
        ),
        (response(200, "not JSON"), "invalid JSON"),
    ] {
        let mi = authenticated(vec![reply]);
        let err = mi.get_devices(None, None).await.unwrap_err();
        assert!(!err.is::<SessionExpired>());
        assert!(err.to_string().contains(detail), "{err}");
        assert_eq!(mi.transport.finish().len(), 1);
    }
}

#[tokio::test]
async fn network_failure_is_not_expiration_or_a_reason_to_resend() {
    let mi = authenticated(vec![]);
    mi.transport.append_failure(crate::TransportError::Request);
    let err = mi.get_devices(None, None).await.unwrap_err();
    assert!(!err.is::<SessionExpired>());
    assert!(err.to_string().contains("network"));
    assert_eq!(mi.transport.finish().len(), 1);

    for status in [None, Some(307), Some(502)] {
        let mi = if let Some(code) = status {
            authenticated(vec![
                response(code, "").with("Location", "https://example.invalid")
            ])
        } else {
            let mi = authenticated(vec![]);
            mi.transport.append_failure(crate::TransportError::Timeout);
            mi
        };
        let err = mi
            .call_device("1", "set_ps", Some(json!(["cfg_lan_ctrl", "1"])), None)
            .await
            .unwrap_err();
        assert!(!err.is::<SessionExpired>());
        assert_eq!(mi.transport.finish().len(), 1);
    }
}
