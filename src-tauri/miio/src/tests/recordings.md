# Offline scenario provenance

The eight original HARs remain on `wasm-version` at `e7aa98c`. The six end-to-end test files adapt the April 2026 tests from `3762e49` and `3b4344a`. The examples preserve the exchange order and protocol fields from real sessions with dummy account, device and session values. The tests use synthetic image bytes and never read recordings or contact Xiaomi. Browser preflights and proxy behavior have no direct desktop equivalent.

The original HTTP examples are beside the tests for [login through both bulb reads](e2e_happy_path.rs), [email verification](e2e_login_2fa_happy_path.rs), [delivery errors](e2e_login_2fa_send_ticket_error.rs), [direct login](e2e_login_no_2fa.rs) and wrong passwords [with a CAPTCHA](e2e_login_wrong_password_captcha.rs) or [without one](e2e_login_wrong_password_no_captcha.rs).

| Recording (distinctive filename) | Observed behavior | Offline test and synthetic extensions |
| --- | --- | --- |
| 2fa error | Email delivery returned 70022 with a rate-limit tip. | `delivery_rate_limit_returns_safe_tips_after_five_calls` checks five calls and no prompt. The displayed text comes from the known code. |
| localhost_identity_auth_verifyEmail_Archive | The archive shows a single verifyEmail response with 70014. | `test_2fa_wrong_code_then_correct_code_login_succeeds` adds a synthetic successful retry in the same session. Cancellation, repeated failures and session rotation are separate synthetic cases. |
| Error- 2FA Flow- Missing 'Location' header after 'result_check' redirect | The redirect **has** a Location header. | `test_2fa_happy_path_login_succeeds` covers the visible header. `missing_location_after_result_check_stops_before_end` removes it synthetically. |
| Error- 2FA Flow- Could not extract 'ssecurity' from 'extension-pragma' header | A proxy returned 502 after result/check. | `proxy_failure_at_end_is_an_http_error`. Missing or malformed headers and keys, unterminated STS links and missing tokens are synthetic failures. |
| happy path error | Wrong password, then a new attempt with a failed preflight at /end. | `failed_end_request_after_wrong_password_is_a_separate_attempt` models the blocked exchange as a transport error. |
| wrong_password_plus_captcha | 87001, then /pass/getCode returned a JFIF JPEG with `Content-Type: application/octet-stream`. | `test_wrong_password_triggers_captcha_fetch_and_errors_without_handler` and `captcha_handler_receives_a_canonical_data_url_for_the_image_bytes` use a synthetic JPEG. Subsequent solves, rotated ick and _sign, wrong password, cancellation and limits are synthetic. |
| device list, device statuses | List, read lan_ctrl, refresh one device, read again, then set cfg_lan_ctrl to strings 0 and 1. | `list_refresh_and_toggle_lan_control_once_each_way` checks all six signed requests. The separate `test_e2e_happy_path_login_devices_rpc` preserves the original four-device example and two bulb reads. |
| success login + list of defices 502 502 200 | Successful login and three inventory responses. | `transient_inventory_failures_allow_three_explicit_reads_in_one_session` uses a synthetic empty list for the successful read. |

The original email examples show `retry=0&icode=&_json=true` on delivery and `_flag=8` on verification. The client also sends the selected channel as `_flag` on `send*Ticket`. That extra delivery field follows [hass-xiaomi-miot v1.1.6](https://github.com/al-one/hass-xiaomi-miot/tree/v1.1.6) and is absent from the recorded email delivery form.

Other synthetic cases include bare serviceToken, the tips-page retry, [delivery CAPTCHA](https://github.com/ApplY3D/mi-home-toolkit/issues/14), [verification session changes](https://github.com/al-one/hass-xiaomi-miot/blob/v1.1.6/tests/test_cloud_identity_session.py) and the [optional phone page](https://github.com/Tasshack/dreame-vacuum/issues/1929). The exact top-level SERVICETOKEN_EXPIRED message with HTTP 426 and code 0 was observed separately. Other statuses and operations in the expiry tests are synthetic.

Choosing a different channel, handling mandatory interactive phone confirmation and rejecting stale UI answers after switching accounts require desktop UI and session coordination.

## QR sign-in

The [QR exchanges](e2e_login_qr.rs) are synthetic. The [Homebridge client](https://github.com/merdok/homebridge-miot/blob/db5161206ed2e537369e8a75c68b5b765248ba66/lib/protocol/MiCloud.js#L80-L180) requests `xiaomiio` and the [CLI](https://github.com/merdok/homebridge-miot/blob/db5161206ed2e537369e8a75c68b5b765248ba66/cli/commands/cloud/login.js#L90-L114) renders `loginUrl`. [Issue 749](https://github.com/merdok/homebridge-miot/issues/749) describes why the signing key and service token must come from one successful attempt. [Do1e](https://github.com/Do1e/mijia-api/blob/2cc61f2e4ae21d9e3736e450c968bbe53c87ebd1/mijiaAPI/apis.py#L226-L300) uses `mijia` and corroborates only the general sequence.

Public reports show [eu](https://github.com/TA2k/ioBroker.mihome-cloud/issues/40) and [ru](https://github.com/PiotrMachowski/Home-Assistant-custom-components-Xiaomi-Cloud-Map-Extractor/issues/700#issuecomment-3689398988) scan hosts. The paired polling URLs and approvals in the regional tests are synthetic. The data centre in those URLs is independent of the user's device server.

The [poll timing report](https://github.com/eyaeya/xiaomi-central-hub-gateway-cli/issues/216) describes a regional `/lp/s?k=…` request held open during confirmation. Matching regional hosts, accepted query fields, timing limits and status strings are conservative assumptions. Other deployments may require password sign-in. The toolkit never fetches the remote QR image, opens a supplied link or changes hosts to work around a [reported TLS failure](https://github.com/syssi/esphome-yeelight-ceiling-light/issues/164).
