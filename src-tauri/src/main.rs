// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod accounts;
mod state;

use accounts::DesktopStore;
use miio::{accounts::Account, Answer, Device, ReqwestTransport};
use serde_json::Value;
use state::{AppState, AttemptId, CommandError, Prompt, SessionInfo, Startup};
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
fn saved_accounts(state: State<'_, AppState>) -> Vec<Account> {
    state.saved_accounts()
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
async fn set_country(
    state: State<'_, AppState>,
    session_id: u64,
    country: String,
) -> Result<SessionInfo, CommandError> {
    state.set_country(session_id, country).await
}

#[tauri::command]
async fn get_devices(
    state: State<'_, AppState>,
    session_id: u64,
) -> Result<Vec<Device>, CommandError> {
    state.get_devices(session_id).await
}

#[tauri::command]
async fn get_device(
    state: State<'_, AppState>,
    session_id: u64,
    did: String,
) -> Result<Vec<Device>, CommandError> {
    state.get_device(session_id, &did).await
}

#[tauri::command]
async fn call_device(
    state: State<'_, AppState>,
    session_id: u64,
    did: String,
    method: String,
    params: Option<String>,
) -> Result<Value, CommandError> {
    state
        .call_device(session_id, &did, &method, params.as_deref())
        .await
}

fn main() {
    tauri::Builder::default()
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
        .setup(|app| {
            app.manage(tauri::async_runtime::block_on(AppState::new(
                ReqwestTransport::new()?,
                Arc::new(DesktopStore(app.path().app_local_data_dir().ok())),
            )));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            frontend_ready,
            saved_accounts,
            restore_account,
            forget_account,
            login,
            cancel_login,
            answer_challenge,
            logout,
            get_countries,
            set_country,
            get_device,
            get_devices,
            call_device
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
