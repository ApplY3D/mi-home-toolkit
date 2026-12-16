// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod state;

use miio::{Answer, Device, ReqwestTransport};
use serde_json::Value;
use state::{AppState, AttemptId, CommandError, Prompt, SessionInfo, Startup};
use tauri::{ipc::Channel, State};
use tauri_plugin_log::{Builder, Target, TargetKind};

#[tauri::command]
fn frontend_ready(state: State<'_, AppState>) -> Startup {
    state.frontend_ready()
}

#[tauri::command]
async fn login(
    state: State<'_, AppState>,
    attempt: AttemptId,
    email: String,
    password: String,
    country: String,
    prompts: Channel<Prompt>,
) -> Result<SessionInfo, CommandError> {
    state
        .login(attempt, &email, &password, country, |prompt| {
            prompts.send(prompt).is_ok()
        })
        .await
}

#[tauri::command]
fn cancel_login(
    state: State<'_, AppState>,
    attempt: AttemptId,
    prompt_id: Option<u64>,
) -> Result<Option<SessionInfo>, CommandError> {
    state.cancel(attempt, prompt_id)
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
fn logout(state: State<'_, AppState>, attempt: AttemptId) -> Result<(), CommandError> {
    state.logout(attempt)
}

#[tauri::command]
fn get_countries() -> &'static [(&'static str, &'static str)] {
    miio::COUNTRIES
}

#[tauri::command]
fn set_country(
    state: State<'_, AppState>,
    session_id: u64,
    country: String,
) -> Result<SessionInfo, CommandError> {
    state.set_country(session_id, country)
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
                .filter(miio::reqwest_transport::filter_http_logs)
                .targets([
                    Target::new(TargetKind::Stdout),
                    Target::new(TargetKind::LogDir { file_name: None }),
                    Target::new(TargetKind::Webview),
                ])
                .build(),
        )
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_shell::init())
        .manage(AppState::new(
            ReqwestTransport::new().expect("Failed to initialize HTTP client"),
        ))
        .invoke_handler(tauri::generate_handler![
            frontend_ready,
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
