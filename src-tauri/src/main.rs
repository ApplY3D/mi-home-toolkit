// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod accounts;
mod instance;
mod lan;
mod state;

use accounts::DesktopStore;
use miio::{accounts::Account, Answer, QrProgress, ReqwestTransport};
use serde_json::Value;
use state::{
    AppState, AttemptId, CommandError, DeviceReply, Prompt, Report, SessionInfo, Startup, Written,
};
use std::sync::Arc;
use tauri::{ipc::Channel, Manager, State};
use tauri_plugin_log::{Builder, Target, TargetKind};
use uuid::Uuid;

#[tauri::command]
async fn frontend_ready(app: tauri::AppHandle) -> Result<Startup, CommandError> {
    match app.try_state::<AppState>() {
        Some(state) => state.frontend_ready().await,
        None if app.try_state::<AlreadyRunning>().is_some() => Err(CommandError::AlreadyRunning),
        None => Err(CommandError::DataUnavailable),
    }
}

struct AlreadyRunning;

#[tauri::command]
async fn login(
    state: State<'_, AppState>,
    attempt: AttemptId,
    email: String,
    password: String,
    country: String,
    remember: bool,
    prompts: Channel<Prompt>,
) -> Result<SessionInfo, CommandError> {
    state
        .login(attempt, &email, &password, country, remember, |prompt| {
            prompts.send(prompt).is_ok()
        })
        .await
}

#[tauri::command]
async fn login_qr(
    state: State<'_, AppState>,
    attempt: AttemptId,
    country: String,
    remember: bool,
    prompts: Channel<QrProgress>,
) -> Result<SessionInfo, CommandError> {
    state
        .login_qr(attempt, country, remember, |progress| {
            prompts.send(progress).is_ok()
        })
        .await
}

#[tauri::command]
fn saved_accounts(state: State<'_, AppState>) -> Result<Vec<Account>, CommandError> {
    state.account_list()
}

#[tauri::command]
async fn restore_account(
    state: State<'_, AppState>,
    attempt: AttemptId,
    account_id: Uuid,
) -> Result<SessionInfo, CommandError> {
    state.restore(attempt, account_id).await
}

#[tauri::command]
async fn forget_account(
    state: State<'_, AppState>,
    attempt: AttemptId,
    account_id: Uuid,
) -> Result<Vec<Account>, CommandError> {
    state.forget(attempt, account_id).await
}

#[tauri::command]
async fn cancel_login(
    state: State<'_, AppState>,
    attempt: AttemptId,
    prompt_id: Option<u64>,
) -> Result<Option<SessionInfo>, CommandError> {
    state.cancel_login(attempt, prompt_id).await
}

#[tauri::command]
fn answer_challenge(
    state: State<'_, AppState>,
    attempt: AttemptId,
    prompt_id: u64,
    answer: Answer,
) -> Result<(), CommandError> {
    state.answer(attempt, prompt_id, answer)
}

#[tauri::command]
async fn logout(state: State<'_, AppState>, attempt: AttemptId) -> Result<(), CommandError> {
    state.logout(attempt).await
}

#[tauri::command]
fn get_countries() -> &'static [(&'static str, &'static str)] {
    miio::COUNTRIES
}

#[tauri::command]
async fn prepare_catalog(state: State<'_, AppState>) -> Result<(), CommandError> {
    state.prepare_catalog().await;
    Ok(())
}

#[tauri::command]
async fn cache_size(state: State<'_, AppState>) -> Result<u64, CommandError> {
    state.cache_size().await
}

#[tauri::command]
async fn clear_cache(state: State<'_, AppState>) -> Result<(), CommandError> {
    state.clear_cache().await
}

#[tauri::command]
async fn set_country(
    state: State<'_, AppState>,
    session_id: u64,
    country: String,
) -> Result<SessionInfo, CommandError> {
    state.set_country(session_id, country).await
}

#[tauri::command]
async fn get_spec(
    state: State<'_, AppState>,
    session_id: u64,
    model: String,
    spec_type: Option<String>,
    refresh: Option<bool>,
) -> Result<Option<miio::miot::Specification>, CommandError> {
    state
        .get_spec(
            session_id,
            &model,
            spec_type.as_deref(),
            refresh.unwrap_or_default(),
        )
        .await
}

#[tauri::command]
async fn invoke_action(
    state: State<'_, AppState>,
    session_id: u64,
    invocation: miio::miot::Invocation,
) -> Result<DeviceReply<miio::miot::ActionResult>, CommandError> {
    state
        .device_reply(session_id, state.run_action(session_id, &invocation))
        .await
}

#[tauri::command]
async fn read_lan_control(
    state: State<'_, AppState>,
    session_id: u64,
    target: miio::miot::ReadTarget,
    setup: Option<bool>,
) -> Result<DeviceReply<miio::miot::LanControl>, CommandError> {
    state
        .device_reply(
            session_id,
            state.read_lan_control(session_id, &target, setup.unwrap_or(false)),
        )
        .await
}

#[tauri::command]
async fn set_light(
    state: State<'_, AppState>,
    session_id: u64,
    change: miio::miot::LightChange,
) -> Result<DeviceReply<Written>, CommandError> {
    state
        .device_reply(session_id, state.change_light(session_id, &change))
        .await
}

#[tauri::command]
async fn set_property(
    state: State<'_, AppState>,
    session_id: u64,
    change: miio::miot::Change,
) -> Result<DeviceReply<Written>, CommandError> {
    state
        .device_reply(session_id, state.change_property(session_id, &change))
        .await
}

#[tauri::command]
async fn read_omitted(
    state: State<'_, AppState>,
    session_id: u64,
    listed: miio::RawTarget,
    page: usize,
) -> Result<Vec<miio::miot::ReadingService>, CommandError> {
    state
        .omitted(session_id, &listed, page)
        .await
        .ok_or(CommandError::RequestFailed)
}

#[tauri::command]
async fn get_readings(
    state: State<'_, AppState>,
    session_id: u64,
    target: miio::miot::ReadTarget,
    refresh_spec: bool,
) -> Result<DeviceReply<Report>, CommandError> {
    // Tauri moves the command future through several wrappers on the UI thread.
    // Keeping the full report inline can overflow the 1 MiB Windows stack.
    let report = Box::pin(state.report(session_id, &target, refresh_spec));
    state.device_reply(session_id, report).await
}

#[tauri::command]
async fn get_devices(
    state: State<'_, AppState>,
    session_id: u64,
) -> Result<DeviceReply<()>, CommandError> {
    state.refresh_inventory(session_id, None).await
}

#[tauri::command]
fn reveal_token(
    state: State<'_, AppState>,
    session_id: u64,
    target: miio::miot::ReadTarget,
    token_ref: Uuid,
) -> Result<Option<String>, CommandError> {
    state.reveal_token(session_id, &target, token_ref)
}

#[tauri::command]
async fn get_device(
    state: State<'_, AppState>,
    session_id: u64,
    did: String,
) -> Result<DeviceReply<()>, CommandError> {
    state.refresh_inventory(session_id, Some(&did)).await
}

#[tauri::command]
async fn call_device(
    state: State<'_, AppState>,
    session_id: u64,
    raw: miio::RawTarget,
    route: state::RawRoute,
    command_id: String,
    method: String,
    params: Option<String>,
) -> Result<DeviceReply<Value>, CommandError> {
    state
        .device_reply(
            session_id,
            state.raw_command(
                session_id,
                &raw,
                route,
                &command_id,
                &method,
                params.as_deref(),
            ),
        )
        .await
}

#[tauri::command]
async fn stop_command(
    state: State<'_, AppState>,
    session_id: u64,
    command_id: String,
) -> Result<(), ()> {
    state.stop_command(session_id, &command_id).await;
    Ok(())
}

#[tauri::command]
fn set_lan_only(state: State<'_, AppState>, only: bool) -> bool {
    state.set_lan_only(only)
}

fn main() -> anyhow::Result<()> {
    let app = tauri::Builder::default()
        .plugin(
            Builder::new()
                .filter(|metadata| {
                    miio::reqwest_transport::filter_http_logs(metadata)
                        && !matches!(
                            metadata.target().split("::").next(),
                            Some("keyring" | "dbus_secret_service" | "dbus")
                        )
                })
                .targets([
                    Target::new(TargetKind::Stdout),
                    Target::new(TargetKind::LogDir { file_name: None }),
                    Target::new(TargetKind::Webview),
                ])
                .build(),
        )
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_shell::init())
        .invoke_handler(tauri::generate_handler![
            frontend_ready,
            saved_accounts,
            restore_account,
            forget_account,
            login,
            login_qr,
            cancel_login,
            answer_challenge,
            logout,
            get_countries,
            prepare_catalog,
            cache_size,
            clear_cache,
            set_country,
            get_device,
            get_devices,
            reveal_token,
            get_spec,
            get_readings,
            read_omitted,
            read_lan_control,
            set_light,
            set_property,
            invoke_action,
            call_device,
            stop_command,
            set_lan_only
        ])
        .build(tauri::generate_context!())?;

    // Tauri creates windows before the setup hook. Claim the directory before
    // opening a webview or consuming the one-shot automatic sign-in choice.
    // The blocked window can display the startup error but has no AppState.
    // It cannot open an account, read preferences or consume automatic sign-in.
    let (data, _guard) = match app
        .path()
        .app_local_data_dir()
        .ok()
        .and_then(|data| instance::acquire(&data).ok().map(|guard| (data, guard)))
    {
        Some((data, Some(guard))) => (data, guard),
        blocked => {
            if blocked.is_some() {
                app.manage(AlreadyRunning);
            }
            app.run(|_, _| {});
            return Ok(());
        }
    };
    app.manage(tauri::async_runtime::block_on(AppState::new(
        ReqwestTransport::new()?,
        Arc::new(DesktopStore(Some(data.clone()))),
        app.path()
            .app_cache_dir()
            .ok()
            .map(|dir| dir.join("public-miot")),
        Arc::new(lan::System),
        Some(data),
    )));
    app.run(|_, _| {});
    Ok(())
}

#[test]
fn get_readings_keeps_the_dispatch_future_small() {
    // Measure the actual command without constructing a webview or an account.
    fn size<F>(
        _: impl FnOnce(State<'static, AppState>, u64, miio::miot::ReadTarget, bool) -> F,
    ) -> usize {
        std::mem::size_of::<F>()
    }

    let bytes = size(get_readings);
    assert!(bytes < 4096, "get_readings future occupies {bytes} bytes");
}
