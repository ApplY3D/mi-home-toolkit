// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod accounts;
mod instance;
mod lan;
mod state;

use accounts::DesktopStore;
use anyhow::Context;
use miio::{accounts::Account, Answer, Device, QrProgress, ReqwestTransport};
use serde_json::Value;
use state::{AppState, AttemptId, CommandError, Prompt, Report, SessionInfo, Startup, Written};
use std::sync::Arc;
use tauri::{ipc::Channel, Manager, State};
use tauri_plugin_log::{Builder, Target, TargetKind};
use uuid::Uuid;

#[tauri::command]
async fn frontend_ready(state: State<'_, AppState>) -> Result<Startup, CommandError> {
    state.frontend_ready().await
}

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

// A protected credential rotation may change the picker's opaque key. Keep
// session metadata outside the untrusted RPC value, even for JSON null.
#[derive(serde::Serialize)]
struct DeviceReply<T> {
    session: SessionInfo,
    result: Result<T, CommandError>,
}

async fn device_reply<T>(
    state: &AppState,
    session_id: u64,
    result: Result<T, CommandError>,
) -> Result<DeviceReply<T>, CommandError> {
    match result {
        Ok(_) | Err(CommandError::CommandInterrupted) => Ok(DeviceReply {
            session: state.session_info(session_id).await?,
            result,
        }),
        Err(error) => Err(error),
    }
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
    let result = state.run_action(session_id, &invocation).await;
    device_reply(&state, session_id, result).await
}

#[tauri::command]
async fn read_lan_control(
    state: State<'_, AppState>,
    session_id: u64,
    target: miio::miot::ReadTarget,
) -> Result<DeviceReply<miio::miot::LanControl>, CommandError> {
    let result = state.read_lan_control(session_id, &target).await;
    device_reply(&state, session_id, result).await
}

#[tauri::command]
async fn set_light(
    state: State<'_, AppState>,
    session_id: u64,
    change: miio::miot::LightChange,
) -> Result<DeviceReply<Written>, CommandError> {
    let result = state.change_light(session_id, &change).await;
    device_reply(&state, session_id, result).await
}

#[tauri::command]
async fn set_property(
    state: State<'_, AppState>,
    session_id: u64,
    change: miio::miot::Change,
) -> Result<DeviceReply<Written>, CommandError> {
    let result = state.change_property(session_id, &change).await;
    device_reply(&state, session_id, result).await
}

#[tauri::command]
async fn get_readings(
    state: State<'_, AppState>,
    session_id: u64,
    target: miio::miot::ReadTarget,
    refresh_spec: bool,
) -> Result<DeviceReply<Report>, CommandError> {
    let result = state.report(session_id, &target, refresh_spec).await;
    device_reply(&state, session_id, result).await
}

#[tauri::command]
async fn get_devices(
    state: State<'_, AppState>,
    session_id: u64,
) -> Result<DeviceReply<Vec<Device>>, CommandError> {
    device_reply(&state, session_id, state.get_devices(session_id).await).await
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
) -> Result<DeviceReply<Vec<Device>>, CommandError> {
    device_reply(&state, session_id, state.get_device(session_id, &did).await).await
}

#[tauri::command]
async fn call_device(
    state: State<'_, AppState>,
    session_id: u64,
    did: String,
    method: String,
    params: Option<String>,
) -> Result<DeviceReply<Value>, CommandError> {
    let result = state
        .run_command(session_id, &did, &method, params.as_deref())
        .await;
    device_reply(&state, session_id, result).await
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
            read_lan_control,
            set_light,
            set_property,
            invoke_action,
            call_device,
            set_lan_only
        ])
        .build(tauri::generate_context!())?;

    // Tauri creates windows before the setup hook. Claim the directory before
    // opening a webview or consuming the one-shot automatic sign-in choice.
    let data = app.path().app_local_data_dir()?;
    let Some(_guard) = instance::acquire(&data).context("Cannot lock the app data directory")?
    else {
        eprintln!("Mi Home Toolkit is already running for this data directory.");
        return Ok(());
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
