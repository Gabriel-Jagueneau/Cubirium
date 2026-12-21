use crate::services::config::{
    self, app_support_dir, expand_tilde, get_real_system_downloads_dir,
};
use crate::services::{minecraft_client, mod_filter, player_data};
use crate::AppState;
use axum::body::Body;
use axum::extract::{DefaultBodyLimit, Multipart, Query, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, post};
use axum::{Json, Router};
use futures_util::stream::Stream;
use serde::Deserialize;
use serde_json::{json, Value};
use std::convert::Infallible;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use sysinfo::System;
use tokio::net::TcpStream;
use tokio_stream::wrappers::BroadcastStream;
use tokio_stream::StreamExt;

pub const APP_VERSION: &str = env!("CARGO_PKG_VERSION");

fn is_local_host(host: &str) -> bool {
    let h = host.trim().to_lowercase();
    if h.is_empty() {
        return true;
    }
    let without_port = if h == "[::1]" || h.starts_with("[::1]:") {
        "[::1]"
    } else {
        h.split(':').next().unwrap_or("")
    };
    matches!(without_port, "localhost" | "127.0.0.1" | "[::1]")
}

fn is_allowed_origin(origin: &str) -> bool {
    let o = origin.trim();
    if o.eq_ignore_ascii_case("tauri://localhost")
        || o.eq_ignore_ascii_case("http://tauri.localhost")
        || o.eq_ignore_ascii_case("https://tauri.localhost")
    {
        return true;
    }
    let Ok(parsed) = reqwest::Url::parse(o) else {
        return false;
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return false;
    }
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let port = parsed.port_or_known_default();
    matches!(host, "localhost" | "127.0.0.1" | "::1" | "[::1]") && port == Some(4567)
}

fn api_session_token() -> &'static str {
    static TOKEN: once_cell::sync::Lazy<String> = once_cell::sync::Lazy::new(|| {
        format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple())
    });
    TOKEN.as_str()
}

fn has_valid_session_cookie(req: &Request) -> bool {
    let expected = api_session_token();
    let Some(raw) = req.headers().get(header::COOKIE).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    for part in raw.split(';') {
        if let Some((k, v)) = part.trim().split_once('=') {
            if k.trim() == "cubirium_session" {
                let got = v.trim().as_bytes();
                let exp = expected.as_bytes();
                if got.len() == exp.len() {
                    let mut diff = 0u8;
                    for (a, b) in got.iter().zip(exp.iter()) {
                        diff |= a ^ b;
                    }
                    return diff == 0;
                }
            }
        }
    }
    false
}

async fn security_middleware(req: Request, next: Next) -> Response {
    let host = req
        .headers()
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if !is_local_host(host) {
        return (StatusCode::FORBIDDEN, "Forbidden host").into_response();
    }

    let origin = req
        .headers()
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());

    if let Some(ref o) = origin {
        if !is_allowed_origin(o) {
            return (
                StatusCode::FORBIDDEN,
                Json(json!({ "error": "Origine non autorisée." })),
            )
                .into_response();
        }
    }

    if req.method() == Method::OPTIONS {
        let mut resp = StatusCode::NO_CONTENT.into_response();
        let headers = resp.headers_mut();
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_METHODS,
            HeaderValue::from_static("GET, POST, OPTIONS"),
        );
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_HEADERS,
            HeaderValue::from_static("Content-Type"),
        );
        if let Some(ref o) = origin {
            if let Ok(hv) = HeaderValue::from_str(o) {
                headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, hv);
            }
        }
        return resp;
    }

    let req_path = req.uri().path().to_string();
    if req.method() == Method::POST && req_path.starts_with("/api/") && !has_valid_session_cookie(&req) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Session locale invalide ou expirée." })),
        )
            .into_response();
    }
    let is_html_route = req_path == "/" || req_path.ends_with(".html");
    let mut resp = next.run(req).await;
    let headers = resp.headers_mut();
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::X_FRAME_OPTIONS,
        HeaderValue::from_static("SAMEORIGIN"),
    );
    if is_html_route {
        let cookie_val = format!(
            "cubirium_session={}; HttpOnly; SameSite=Strict; Path=/",
            api_session_token()
        );
        if let Ok(hv) = HeaderValue::from_str(&cookie_val) {
            headers.append(header::SET_COOKIE, hv);
        }
        headers.insert(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static(
                "default-src 'self'; img-src 'self' data: blob: https:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; connect-src 'self' http://127.0.0.1:4567 http://localhost:4567 https://api.github.com https://mc-heads.net https://minotar.net; base-uri 'self'; object-src 'none'; frame-ancestors 'none'",
            ),
        );
    }
    if is_html_route
        || req_path.ends_with(".js")
        || req_path.ends_with(".css")
        || req_path.starts_with("/api/")
    {
        headers.insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("no-store, no-cache, must-revalidate"),
        );
    }
    if let Some(ref o) = origin {
        if let Ok(hv) = HeaderValue::from_str(o) {
            headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, hv);
        }
    }
    resp
}

pub fn build_router(state: AppState) -> Router {
    Router::new()
        // SSE
        .route("/api/events", any(sse_events))
        // App & system
        .route("/api/status", get(get_status))
        .route("/api/app/welcome-dismiss", post(post_welcome_dismiss))
        .route("/api/app/welcome-finish", post(post_welcome_finish))
        .route("/api/app/open-welcome", post(post_open_welcome))
        .route("/api/app/open-about", post(post_open_about))
        .route("/api/app/close-about", post(post_close_about))
        .route("/api/app/drag-window", post(post_drag_window))
        .route("/api/app/minimize-window", post(post_minimize_window))
        .route("/api/app/toggle-maximize", post(post_toggle_maximize))
        .route("/api/app/close-window", post(post_close_window))
        .route("/api/app/version", get(get_app_version))
        .route("/api/app/release-notes", get(get_release_notes))
        .route("/api/app/check-update", get(get_check_update))
        .route("/api/app/update-summary", get(get_update_summary))
        .route("/api/app/apply-update", post(post_apply_update))
        .route("/api/app/apply-update/status", get(get_apply_update_status))
        .route("/api/app/open-external", post(post_open_external))
        .route("/api/app/uninstall", post(post_uninstall))
        .route("/api/app/uninstall/status", get(get_uninstall_status))
        .route("/api/system/open-url", post(post_open_external))
        .route("/api/system/benchmark", get(get_benchmark))
        .route("/api/system/classify-drop", post(post_classify_drop))
        // Settings & domain
        .route("/api/settings", get(get_settings).post(post_settings))
        .route("/api/settings/choose-folder", post(post_choose_folder))
        .route("/api/storage/summary", get(get_storage_summary))
        .route("/api/storage/backups/delete", post(post_storage_delete_backup))
        .route("/api/storage/clear-temp", post(post_storage_clear_temp))
        .route("/api/domain/status", get(get_domain_status))
        .route("/api/domain/check", get(get_domain_check))
        .route("/api/domain/generate", get(get_domain_generate).post(get_domain_generate))
        .route("/api/domain/claim", post(post_domain_claim))
        // Minecraft accounts, official launcher integration & in-game overlay
        .route("/api/minecraft-accounts", get(get_minecraft_accounts))
        .route("/api/minecraft-accounts/link", post(post_minecraft_account_link))
        .route("/api/minecraft-accounts/unlink", post(post_minecraft_account_unlink))
        .route("/api/minecraft-accounts/active", post(post_minecraft_account_active))
        .route("/api/minecraft-client/launch", post(post_minecraft_client_launch))
        .route("/api/overlay/shortcut", post(post_overlay_shortcut))
        .route("/api/overlay/close", post(post_overlay_close))
        .route("/api/overlay/toggle", post(post_overlay_toggle))
        // Worlds
        .route("/api/worlds", get(get_worlds))
        .route("/api/worlds/ui-state", get(get_worlds_ui_state).post(post_worlds_ui_state))
        .route("/api/worlds/create", post(post_world_create))
        .route("/api/worlds/start", post(post_world_start))
        .route("/api/worlds/stop", post(post_world_stop))
        .route("/api/worlds/repair", post(post_world_repair))
        .route("/api/worlds/internal-backup/status", get(get_backup_status))
        .route("/api/worlds/internal-backup/create", post(post_backup_create))
        .route("/api/worlds/internal-backup/restore", post(post_backup_restore))
        .route("/api/worlds/migrate-status", get(get_migrate_status))
        .route("/api/worlds/migrate", post(post_migrate))
        .route("/api/worlds/command", post(post_world_command))
        .route("/api/worlds/command-suggestions", get(get_command_suggestions))
        .route("/api/worlds/properties", get(get_world_properties).post(post_world_properties))
        .route("/api/worlds/rename", post(post_world_rename))
        .route("/api/worlds/delete", post(post_world_delete))
        .route("/api/worlds/compact", post(post_world_compact))
        .route("/api/worlds/uncompact", post(post_world_uncompact))
        .route("/api/worlds/open-folder", post(post_world_open_folder))
        .route("/api/worlds/open-properties", post(post_world_open_properties))
        .route("/api/worlds/reset-dimension", post(post_reset_dimension))
        .route("/api/worlds/export-destination", get(get_export_destination))
        .route("/api/worlds/export-all", post(post_export_all))
        .route("/api/worlds/export", get(get_export_world).post(post_export_world))
        .route("/api/worlds/download-export", get(get_download_export))
        .route("/api/worlds/inspect-zip", post(post_inspect_zip))
        .route("/api/worlds/inspect-local", post(post_inspect_local))
        .route("/api/worlds/import", post(post_import_world))
        // Players, textures & skins
        .route("/api/players", get(get_players))
        .route("/api/players/search-mojang", get(get_search_mojang))
        .route("/api/players/add", post(post_player_add))
        .route("/api/players/remove", post(post_player_remove))
        .route("/api/players/kick", post(post_player_kick))
        .route("/api/players/details", get(get_player_details))
        .route("/api/players/action", post(post_player_action))
        .route("/api/players/delete-data", post(post_player_delete_data))
        .route("/api/item-texture", get(get_item_texture))
        .route("/api/armor-texture", get(get_armor_texture))
        .route("/api/player-skin", get(get_player_skin))
        // Tunnel, versions, mods, logs
        .route("/api/tunnel/start", post(post_tunnel_start))
        .route("/api/tunnel/stop", post(post_tunnel_stop))
        .route("/api/tunnel/status", get(get_tunnel_status))
        .route("/api/tunnel/restart", post(post_tunnel_restart))
        .route("/api/vanilla/versions", get(get_vanilla_versions))
        .route("/api/modloader/versions", get(get_modloader_versions))
        .route("/api/mods/analyze", post(post_mods_analyze))
        .route("/api/mods/upload", post(post_mods_upload))
        .route("/api/mods/analyze-local", post(post_mods_analyze_local))
        .route("/api/logs", get(get_logs))
        .route("/api/logs/clear", post(post_logs_clear))
        // Fallback: unknown /api/* -> 404 JSON, else static files from manager/public
        .fallback(fallback_handler)
        .layer(DefaultBodyLimit::max(2 * 1024 * 1024 * 1024))
        .layer(middleware::from_fn(security_middleware))
        .with_state(state)
}

// ==================== SSE ====================

async fn sse_events(
    State(state): State<AppState>,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let mc_state = state.minecraft.get_state().await;
    let tun_state = state.tunnel.get_state().await;
    let init1 = json!({ "type": "status", "data": mc_state }).to_string();
    let init2 = json!({ "type": "tunnel", "data": tun_state }).to_string();

    let rx = state.sse_tx.subscribe();
    let live = BroadcastStream::new(rx).filter_map(|res| match res {
        Ok(val) => Some(Ok(Event::default().data(val.to_string()))),
        Err(_) => None,
    });

    let initial = tokio_stream::iter(vec![
        Ok(Event::default().data(init1)),
        Ok(Event::default().data(init2)),
    ]);

    Sse::new(initial.chain(live)).keep_alive(KeepAlive::new().interval(Duration::from_secs(15)).text("ping"))
}

// ==================== APP & SYSTEM ====================

pub fn is_welcome_needed() -> bool {
    let dir = app_support_dir();
    if dir.join(".welcome-v2-completed").exists() {
        return false;
    }
    true
}

async fn get_status(State(state): State<AppState>) -> Json<Value> {
    let mc = state.minecraft.get_state().await;
    let tun = state.tunnel.get_state().await;
    let welcome_needed = is_welcome_needed();
    Json(json!({
        "minecraft": mc,
        "tunnel": tun,
        "welcomeNeeded": welcome_needed,
    }))
}

async fn post_welcome_dismiss() -> Json<Value> {
    let dir = app_support_dir();
    let _ = fs::create_dir_all(&dir);
    let _ = fs::write(dir.join(".welcome-completed"), "1");
    let _ = fs::write(dir.join(".welcome-v2-completed"), "2");
    Json(json!({ "success": true }))
}

async fn post_welcome_finish(
    State(state): State<AppState>,
    body: Option<Json<Value>>,
) -> Json<Value> {
    let dir = app_support_dir();
    let _ = fs::create_dir_all(&dir);
    let _ = fs::write(dir.join(".welcome-completed"), "1");
    let _ = fs::write(dir.join(".welcome-v2-completed"), "2");
    let start_walkthrough = body
        .as_ref()
        .and_then(|b| b.get("startWalkthrough").and_then(|v| v.as_bool()))
        .unwrap_or(false);
    if let Some(ref handle) = state.app_handle {
        crate::native_commands::finish_welcome_and_show_main(handle, start_walkthrough);
    }
    Json(json!({ "success": true, "startWalkthrough": start_walkthrough }))
}

async fn post_open_welcome(State(state): State<AppState>) -> Json<Value> {
    if let Some(ref handle) = state.app_handle {
        let _ = crate::native_commands::show_welcome_window_internal(handle);
    }
    Json(json!({ "success": true }))
}

async fn post_open_about(State(state): State<AppState>) -> Json<Value> {
    if let Some(ref handle) = state.app_handle {
        let _ = crate::native_commands::show_about_window_internal(handle);
    }
    Json(json!({ "success": true }))
}

async fn post_close_about(State(state): State<AppState>) -> Json<Value> {
    if let Some(ref handle) = state.app_handle {
        crate::native_commands::hide_about_window_internal(handle);
    }
    Json(json!({ "success": true }))
}

async fn post_drag_window(
    State(state): State<AppState>,
    body: Option<Json<Value>>,
) -> Json<Value> {
    let label = body
        .as_ref()
        .and_then(|b| b.get("label").and_then(|v| v.as_str()))
        .unwrap_or("main");
    if matches!(label, "main" | "welcome" | "about" | "players-overlay" | "uninstall") {
        if let Some(ref handle) = state.app_handle {
            use tauri::Manager;
            if let Some(win) = handle.get_webview_window(label) {
                let _ = win.start_dragging();
            }
        }
    }
    Json(json!({ "success": true }))
}

async fn post_minimize_window(
    State(state): State<AppState>,
    body: Option<Json<Value>>,
) -> Json<Value> {
    let label = body
        .as_ref()
        .and_then(|b| b.get("label").and_then(|v| v.as_str()))
        .unwrap_or("main");
    if matches!(label, "main") {
        if let Some(ref handle) = state.app_handle {
            use tauri::Manager;
            if let Some(win) = handle.get_webview_window(label) {
                let _ = win.minimize();
            }
        }
    }
    Json(json!({ "success": true }))
}

async fn post_toggle_maximize(
    State(state): State<AppState>,
    body: Option<Json<Value>>,
) -> Json<Value> {
    let label = body
        .as_ref()
        .and_then(|b| b.get("label").and_then(|v| v.as_str()))
        .unwrap_or("main");
    if matches!(label, "main") {
        if let Some(ref handle) = state.app_handle {
            use tauri::Manager;
            if let Some(win) = handle.get_webview_window(label) {
                let is_max = win.is_maximized().unwrap_or(false);
                if is_max {
                    let _ = win.unmaximize();
                } else {
                    let _ = win.maximize();
                }
            }
        }
    }
    Json(json!({ "success": true }))
}

async fn post_close_window(
    State(state): State<AppState>,
    body: Option<Json<Value>>,
) -> Json<Value> {
    let label = body
        .as_ref()
        .and_then(|b| b.get("label").and_then(|v| v.as_str()))
        .unwrap_or("main");
    if matches!(label, "main") {
        if let Some(ref handle) = state.app_handle {
            use tauri::Manager;
            if let Some(win) = handle.get_webview_window(label) {
                let _ = win.close();
            }
        }
    }
    Json(json!({ "success": true }))
}

async fn get_app_version() -> Json<Value> {
    Json(json!({ "version": APP_VERSION }))
}

#[derive(serde::Deserialize, Default)]
struct ReleaseNotesQuery {
    version: Option<String>,
}

async fn get_release_notes(Query(q): Query<ReleaseNotesQuery>) -> Json<Value> {
    static NOTES_CACHE: once_cell::sync::Lazy<
        tokio::sync::RwLock<std::collections::HashMap<String, (std::time::Instant, Value)>>,
    > = once_cell::sync::Lazy::new(|| tokio::sync::RwLock::new(std::collections::HashMap::new()));
    static NOTES_CLIENT: once_cell::sync::Lazy<reqwest::Client> = once_cell::sync::Lazy::new(|| {
        reqwest::Client::builder()
            .user_agent(concat!("Cubirium-Updater/", env!("CARGO_PKG_VERSION")))
            .timeout(Duration::from_secs(8))
            .build()
            .unwrap_or_default()
    });

    let raw_ver = q
        .version
        .as_deref()
        .unwrap_or(APP_VERSION)
        .trim()
        .trim_start_matches('v')
        .to_string();
    let ver = if raw_ver.is_empty()
        || raw_ver.len() > 32
        || !raw_ver
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+'))
    {
        APP_VERSION.to_string()
    } else {
        raw_ver
    };

    if let Some((ts, cached)) = NOTES_CACHE.read().await.get(&ver) {
        if ts.elapsed() < Duration::from_secs(600) {
            return Json(cached.clone());
        }
    }

    let url = format!(
        "https://api.github.com/repos/Gabriel-Jagueneau/Cubirium/releases/tags/v{}",
        ver
    );
    match NOTES_CLIENT.get(&url).send().await {
        Ok(resp) if resp.status().is_success() => {
            if let Ok(rel) = resp.json::<Value>().await {
                let body = rel["body"].as_str().unwrap_or("").trim().to_string();
                let payload = json!({
                    "success": true,
                    "version": ver,
                    "releaseName": rel["name"].as_str().unwrap_or(&format!("Cubirium v{}", ver)),
                    "releaseNotes": body,
                    "releaseUrl": rel["html_url"].as_str().unwrap_or(""),
                    "publishedAt": rel["published_at"].as_str().unwrap_or(""),
                });
                let mut guard = NOTES_CACHE.write().await;
                if guard.len() >= 16 {
                    guard.clear();
                }
                guard.insert(ver, (std::time::Instant::now(), payload.clone()));
                return Json(payload);
            }
        }
        Ok(resp) => {
            return Json(json!({
                "success": false,
                "version": ver,
                "error": format!("Notes de version introuvables sur GitHub (HTTP {}).", resp.status().as_u16()),
            }));
        }
        Err(_) => {
            return Json(json!({
                "success": false,
                "version": ver,
                "error": "Impossible de récupérer les notes de version depuis GitHub. Vérifiez votre connexion internet.",
            }));
        }
    }

    Json(json!({
        "success": false,
        "version": ver,
        "error": "Réponse invalide de GitHub.",
    }))
}

async fn get_check_update() -> Json<Value> {
    static UPDATE_CACHE: once_cell::sync::Lazy<tokio::sync::RwLock<Option<(std::time::Instant, Value)>>> =
        once_cell::sync::Lazy::new(|| tokio::sync::RwLock::new(None));
    static UPDATE_CLIENT: once_cell::sync::Lazy<reqwest::Client> = once_cell::sync::Lazy::new(|| {
        reqwest::Client::builder()
            .user_agent(concat!("Cubirium-Updater/", env!("CARGO_PKG_VERSION")))
            .timeout(Duration::from_millis(4500))
            .build()
            .unwrap_or_default()
    });

    const TTL: Duration = Duration::from_secs(300);
    if let Some((ts, cached)) = UPDATE_CACHE.read().await.as_ref() {
        if ts.elapsed() < TTL {
            return Json(cached.clone());
        }
    }

    if let Ok(resp) = UPDATE_CLIENT
        .get("https://api.github.com/repos/Gabriel-Jagueneau/Cubirium/releases/latest")
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(rel) = resp.json::<Value>().await {
                if let Some(tag) = rel["tag_name"].as_str() {
                    let latest = tag.trim_start_matches('v').to_string();
                    let update_available = compare_semver(&latest, APP_VERSION) > 0;
                    let html_url = rel["html_url"].as_str().unwrap_or("").to_string();
                    let mut download_url = html_url.clone();
                    let mut sha256_digest = String::new();
                    if let Some(assets) = rel["assets"].as_array() {
                        for a in assets {
                            let n = a["name"].as_str().unwrap_or("").to_lowercase();
                            let dl = a["browser_download_url"].as_str().unwrap_or("");
                            let matches_os = if cfg!(target_os = "windows") {
                                n.ends_with(".exe") || n.ends_with(".msi")
                            } else {
                                n.ends_with(".pkg") || n.ends_with(".dmg")
                            };
                            if matches_os && !dl.is_empty() {
                                download_url = dl.to_string();
                                if let Some(d) = a["digest"].as_str() {
                                    sha256_digest = d.strip_prefix("sha256:").unwrap_or(d).to_lowercase();
                                }
                                break;
                            }
                        }
                    }
                    let payload = json!({
                        "currentVersion": APP_VERSION,
                        "latestVersion": latest,
                        "updateAvailable": update_available,
                        "releaseName": rel["name"].as_str().unwrap_or(tag),
                        "releaseNotes": rel["body"].as_str().unwrap_or(""),
                        "releaseUrl": html_url,
                        "downloadUrl": download_url,
                        "sha256": sha256_digest,
                    });
                    *UPDATE_CACHE.write().await = Some((std::time::Instant::now(), payload.clone()));
                    return Json(payload);
                }
            }
        }
    }

    Json(json!({
        "currentVersion": APP_VERSION,
        "latestVersion": APP_VERSION,
        "updateAvailable": false,
    }))
}

fn compare_semver(a: &str, b: &str) -> i32 {
    let parse = |s: &str| -> Vec<u32> {
        s.split('.')
            .map(|p| p.chars().take_while(|c| c.is_ascii_digit()).collect::<String>().parse().unwrap_or(0))
            .collect()
    };
    let va = parse(a);
    let vb = parse(b);
    for i in 0..va.len().max(vb.len()) {
        let xa = va.get(i).copied().unwrap_or(0);
        let xb = vb.get(i).copied().unwrap_or(0);
        if xa > xb {
            return 1;
        }
        if xa < xb {
            return -1;
        }
    }
    0
}

async fn get_update_summary() -> Json<Value> {
    let p = app_support_dir().join(".update-summary.json");
    if let Ok(raw) = fs::read_to_string(&p) {
        let _ = fs::remove_file(&p);
        if let Ok(summary) = serde_json::from_str::<Value>(&raw) {
            return Json(json!({ "hasSummary": true, "summary": summary }));
        }
    }
    Json(json!({ "hasSummary": false }))
}

async fn get_apply_update_status(State(state): State<AppState>) -> Json<Value> {
    let prog = state.update_progress.read().await.clone();
    Json(json!(prog))
}

async fn set_update_progress(
    state: &AppState,
    active: bool,
    percent: u8,
    stage: &str,
    message: &str,
    done: bool,
    error: Option<String>,
) {
    let snap = {
        let mut p = state.update_progress.write().await;
        p.active = active;
        p.percent = percent;
        p.stage = stage.to_string();
        p.message = message.to_string();
        p.done = done;
        p.error = error;
        p.clone()
    };
    let _ = state.sse_tx.send(json!({
        "type": "update_progress",
        "progress": snap,
    }));
}

async fn post_apply_update(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let Some(target) = body["targetVersion"].as_str().filter(|s| !s.trim().is_empty()) else {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "targetVersion requise" })));
    };
    let clean = target.trim().trim_start_matches('v').to_string();
    if clean.is_empty()
        || clean.len() > 32
        || !clean.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+'))
    {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "Version cible invalide" })));
    }
    // Vérifier aussi le SHA-256 directement depuis l'API GitHub (au lieu de faire confiance au POST client)
    let mut expected_sha256 = body["sha256"]
        .as_str()
        .map(|s| {
            let trimmed = s.trim();
            trimmed.strip_prefix("sha256:").unwrap_or(trimmed).to_lowercase()
        })
        .filter(|s| s.len() == 64 && s.chars().all(|c| c.is_ascii_hexdigit()));
    let release_name = body["releaseName"]
        .as_str()
        .unwrap_or(&format!("Cubirium v{}", clean))
        .to_string();
    let release_notes = body["releaseNotes"].as_str().unwrap_or("").to_string();
    let explicit_url = body["downloadUrl"].as_str().unwrap_or("").trim().to_string();

    let asset_name = if cfg!(target_os = "windows") {
        "win-Cubirium.exe"
    } else {
        "mac-Cubirium.pkg"
    };

    let download_url = if explicit_url.starts_with("https://github.com/Gabriel-Jagueneau/Cubirium/releases/")
        && !explicit_url.contains("..")
    {
        explicit_url
    } else {
        format!(
            "https://github.com/Gabriel-Jagueneau/Cubirium/releases/download/v{}/{}",
            clean, asset_name
        )
    };

    {
        let mut cur = state.update_progress.write().await;
        if cur.active {
            return (StatusCode::OK, Json(json!({ "success": true, "started": true, "version": clean })));
        }
        cur.active = true;
        cur.percent = 2;
        cur.stage = "download".to_string();
        cur.message = format!("Téléchargement de Cubirium v{}...", clean);
        cur.done = false;
        cur.error = None;
    }

    let st = state.clone();
    let target_ver = clean.clone();
    let dl_url = download_url.clone();
    let fname = asset_name.to_string();

    tokio::spawn(async move {
        use sha2::{Digest, Sha256};
        use tokio::io::AsyncWriteExt;

        let client = reqwest::Client::builder()
            .user_agent(concat!("Cubirium-Updater/", env!("CARGO_PKG_VERSION")))
            .timeout(Duration::from_secs(300))
            .build()
            .unwrap_or_default();

        // Tenter de récupérer le digest SHA-256 officiel directement depuis GitHub API
        if let Ok(meta_resp) = client
            .get(format!(
                "https://api.github.com/repos/Gabriel-Jagueneau/Cubirium/releases/tags/v{}",
                target_ver
            ))
            .send()
            .await
        {
            if meta_resp.status().is_success() {
                if let Ok(rel) = meta_resp.json::<Value>().await {
                    if let Some(assets) = rel["assets"].as_array() {
                        for a in assets {
                            let n = a["name"].as_str().unwrap_or("");
                            if n.eq_ignore_ascii_case(&fname) {
                                if let Some(d) = a["digest"].as_str() {
                                    let hex = d.strip_prefix("sha256:").unwrap_or(d).to_lowercase();
                                    if hex.len() == 64 && hex.chars().all(|c| c.is_ascii_hexdigit()) {
                                        expected_sha256 = Some(hex);
                                    }
                                }
                                break;
                            }
                        }
                    }
                }
            }
        }

        let Some(exp_hex) = expected_sha256.clone() else {
            let msg = "Impossible de vérifier l'intégrité SHA-256 de la mise à jour (API GitHub indisponible). Réessayez dans un instant.".to_string();
            set_update_progress(&st, false, 0, "error", &msg, false, Some(msg.clone())).await;
            return;
        };

        let resp = match client.get(&dl_url).send().await {
            Ok(r) if r.status().is_success() => r,
            Ok(r) => {
                let msg = format!("Téléchargement impossible (HTTP {}).", r.status().as_u16());
                set_update_progress(&st, false, 0, "error", &msg, false, Some(msg.clone())).await;
                return;
            }
            Err(e) => {
                let msg = format!("Erreur réseau : {}", e);
                set_update_progress(&st, false, 0, "error", &msg, false, Some(msg.clone())).await;
                return;
            }
        };

        let total = resp.content_length().unwrap_or(0);
        let dest_path = std::env::temp_dir().join(format!("cubirium-update-{}-{}", target_ver, fname));
        let mut file = match tokio::fs::File::create(&dest_path).await {
            Ok(f) => f,
            Err(e) => {
                let msg = format!("Impossible de créer le fichier temporaire : {}", e);
                set_update_progress(&st, false, 0, "error", &msg, false, Some(msg.clone())).await;
                return;
            }
        };

        let mut downloaded: u64 = 0;
        let mut last_pct: u8 = 2;
        let mut hasher = Sha256::new();
        let mut stream = resp.bytes_stream();
        while let Some(chunk_res) = futures_util::StreamExt::next(&mut stream).await {
            match chunk_res {
                Ok(chunk) => {
                    if let Err(e) = file.write_all(&chunk).await {
                        drop(file);
                        let _ = tokio::fs::remove_file(&dest_path).await;
                        let msg = format!("Erreur d'écriture : {}", e);
                        set_update_progress(&st, false, last_pct, "error", &msg, false, Some(msg.clone())).await;
                        return;
                    }
                    hasher.update(&chunk);
                    downloaded += chunk.len() as u64;
                    let pct = if total > 0 {
                        ((downloaded as f64 / total as f64) * 90.0).round().clamp(3.0, 92.0) as u8
                    } else {
                        (last_pct + 2).min(90)
                    };
                    if pct != last_pct {
                        last_pct = pct;
                        let mb = (downloaded as f64) / (1024.0 * 1024.0);
                        let label = if total > 0 {
                            let tot_mb = (total as f64) / (1024.0 * 1024.0);
                            format!("Téléchargement en cours ({:.1} / {:.1} Mo)...", mb, tot_mb)
                        } else {
                            format!("Téléchargement en cours ({:.1} Mo)...", mb)
                        };
                        set_update_progress(&st, true, pct, "download", &label, false, None).await;
                    }
                }
                Err(e) => {
                    drop(file);
                    let _ = tokio::fs::remove_file(&dest_path).await;
                    let msg = format!("Téléchargement interrompu : {}", e);
                    set_update_progress(&st, false, last_pct, "error", &msg, false, Some(msg.clone())).await;
                    return;
                }
            }
        }
        let _ = file.flush().await;
        drop(file);

        if downloaded < 1_000_000 {
            let _ = tokio::fs::remove_file(&dest_path).await;
            let msg = "L'installeur téléchargé semble incomplet.".to_string();
            set_update_progress(&st, false, 0, "error", &msg, false, Some(msg.clone())).await;
            return;
        }
        let actual_hex = format!("{:x}", hasher.finalize());
        if actual_hex != exp_hex {
            let _ = tokio::fs::remove_file(&dest_path).await;
            let msg = "Vérification d'intégrité SHA-256 échouée pour la mise à jour.".to_string();
            set_update_progress(&st, false, 0, "error", &msg, false, Some(msg.clone())).await;
            return;
        }

        // Sauvegarder les notes pour les afficher une fois la nouvelle version ouverte
        let summary_path = app_support_dir().join(".update-summary.json");
        let summary_json = json!({
            "version": target_ver,
            "releaseName": release_name,
            "releaseNotes": release_notes,
        });
        let _ = fs::create_dir_all(app_support_dir());
        let _ = fs::write(&summary_path, summary_json.to_string());

        set_update_progress(
            &st,
            true,
            94,
            "installing",
            "Préparation de la mise à jour...",
            false,
            None,
        )
        .await;

        let launch_path = dest_path.clone();
        let launch_res = tokio::task::spawn_blocking(move || launch_downloaded_installer(&launch_path))
            .await
            .map_err(|e| format!("Erreur interne de mise à jour : {}", e))
            .and_then(|r| r);
        match launch_res {
            Ok(should_exit_app) => {
                set_update_progress(
                    &st,
                    false,
                    100,
                    "done",
                    if should_exit_app {
                        "Mise à jour prête. Redémarrage de Cubirium en cours..."
                    } else {
                        "Mise à jour prête."
                    },
                    true,
                    None,
                )
                .await;

                if should_exit_app {
                    tokio::time::sleep(Duration::from_millis(600)).await;
                    let _ = st.minecraft.stop_world(false, None).await;
                    let _ = st.tunnel.stop().await;
                    if let Some(ref handle) = st.app_handle {
                        handle.exit(0);
                    }
                }
            }
            Err(e) => {
                let _ = tokio::fs::remove_file(&dest_path).await;
                let msg = format!("Impossible d'appliquer la mise à jour : {}", e);
                set_update_progress(&st, false, 95, "error", &msg, false, Some(msg.clone())).await;
            }
        }
    });

    (
        StatusCode::OK,
        Json(json!({
            "success": true,
            "started": true,
            "version": clean,
            "assetName": asset_name,
        })),
    )
}

#[cfg(target_os = "macos")]
fn resolve_macos_app_bundle() -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        let exe_s = exe.to_string_lossy();
        if !exe_s.contains("/AppTranslocation/") {
            for anc in exe.ancestors() {
                if anc.extension().and_then(|e| e.to_str()) == Some("app")
                    && anc.join("Contents").join("MacOS").is_dir()
                {
                    return anc.to_path_buf();
                }
            }
        }
    }
    PathBuf::from("/Applications/Cubirium.app")
}

#[cfg(target_os = "macos")]
fn is_dir_writable(dir: &std::path::Path) -> bool {
    if !dir.is_dir() {
        return false;
    }
    let probe = dir.join(format!(".cubirium-write-probe-{}", std::process::id()));
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
    {
        Ok(f) => {
            drop(f);
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

#[cfg(target_os = "macos")]
fn sh_single_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

fn launch_downloaded_installer(installer_path: &std::path::Path) -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::PermissionsExt;
        let pid = std::process::id();
        let target_app = resolve_macos_app_bundle();
        let target_dir = target_app
            .parent()
            .map(|p| p.to_path_buf())
            .unwrap_or_else(|| PathBuf::from("/Applications"));

        // 1. Extraire le .pkg silencieusement dans un dossier temporaire unique
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let expand_dir = std::env::temp_dir().join(format!("cubirium-update-expand-{}-{}", pid, stamp));
        let _ = std::fs::remove_dir_all(&expand_dir);

        let expand_out = std::process::Command::new("pkgutil")
            .arg("--expand-full")
            .arg(installer_path)
            .arg(&expand_dir)
            .output()
            .map_err(|e| format!("Impossible d'extraire la mise à jour : {}", e))?;
        if !expand_out.status.success() {
            let _ = std::fs::remove_dir_all(&expand_dir);
            let stderr = String::from_utf8_lossy(&expand_out.stderr).trim().to_string();
            return Err(if stderr.is_empty() {
                "Extraction du paquet de mise à jour échouée.".to_string()
            } else {
                format!("Extraction du paquet échouée : {}", stderr)
            });
        }

        let new_app = expand_dir.join("Payload").join("Cubirium.app");
        let new_bin = new_app.join("Contents").join("MacOS").join("Cubirium");
        if !new_bin.is_file() {
            let _ = std::fs::remove_dir_all(&expand_dir);
            return Err("Le paquet de mise à jour ne contient pas Cubirium.app.".to_string());
        }
        let _ = std::fs::set_permissions(&new_bin, std::fs::Permissions::from_mode(0o755));
        let _ = std::process::Command::new("xattr")
            .args(["-cr"])
            .arg(&new_app)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();

        let target_writable = is_dir_writable(&target_dir)
            && (!target_app.exists() || is_dir_writable(&target_app.join("Contents").join("MacOS")));

        if target_writable {
            // 2a. Chemin silencieux (sans mot de passe, sans assistant Installer.app)
            let stage_app = target_dir.join(format!(".Cubirium.app.update-{}", pid));
            let _ = std::fs::remove_dir_all(&stage_app);
            let copy_status = std::process::Command::new("ditto")
                .arg(&new_app)
                .arg(&stage_app)
                .status()
                .map_err(|e| {
                    let _ = std::fs::remove_dir_all(&expand_dir);
                    format!("Impossible de préparer la nouvelle version : {}", e)
                })?;
            let _ = std::fs::remove_dir_all(&expand_dir);
            if !copy_status.success() || !stage_app.join("Contents").join("MacOS").join("Cubirium").is_file() {
                let _ = std::fs::remove_dir_all(&stage_app);
                return Err("La copie de préparation de Cubirium.app a échoué.".to_string());
            }

            let swap_script = r#"
PID="$1"
TARGET="$2"
STAGE="$3"
PKG="$4"
BACKUP="${TARGET}.old-${PID}"
for _ in $(seq 1 150); do
  if ! kill -0 "$PID" 2>/dev/null; then break; fi
  sleep 0.2
done
rm -rf "$BACKUP" 2>/dev/null || true
if [ -d "$TARGET" ]; then
  if ! mv "$TARGET" "$BACKUP"; then
    rm -rf "$STAGE" "$PKG" 2>/dev/null || true
    open "$TARGET" 2>/dev/null || true
    exit 1
  fi
fi
if mv "$STAGE" "$TARGET"; then
  rm -rf "$BACKUP" "$PKG" 2>/dev/null || true
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$TARGET" 2>/dev/null || true
  touch "$TARGET" 2>/dev/null || true
  open "$TARGET" 2>/dev/null || true
else
  if [ -d "$BACKUP" ]; then
    mv "$BACKUP" "$TARGET" 2>/dev/null || true
  fi
  rm -rf "$STAGE" "$PKG" 2>/dev/null || true
  open "$TARGET" 2>/dev/null || true
  exit 1
fi
"#;
            std::process::Command::new("/bin/bash")
                .args(["-c", swap_script, "_"])
                .arg(pid.to_string())
                .arg(&target_app)
                .arg(&stage_app)
                .arg(installer_path)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .map_err(|e| {
                    let _ = std::fs::remove_dir_all(&stage_app);
                    format!("Impossible de lancer le remplacement automatique : {}", e)
                })?;
            return Ok(true);
        }

        // 2b. Repli si /Applications/Cubirium.app n'est pas inscriptible par l'utilisateur :
        //     dialogue système natif d'élévation macOS uniquement (jamais d'assistant Installer.app)
        let target_str = target_app.to_string_lossy().to_string();
        let new_str = new_app.to_string_lossy().to_string();
        let expand_str = expand_dir.to_string_lossy().to_string();
        let pkg_str = installer_path.to_string_lossy().to_string();
        let backup_str = format!("{}.old-{}", target_str, pid);
        let stage_str = format!("{}/.Cubirium.app.update-{}", target_dir.to_string_lossy(), pid);

        let priv_cmd = format!(
            "set -e; rm -rf {stage} {backup}; ditto {new_app} {stage}; (xattr -cr {stage} 2>/dev/null || true); if [ -d {target} ]; then mv {target} {backup}; fi; if mv {stage} {target}; then rm -rf {backup} {expand} {pkg}; (/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f {target} 2>/dev/null || true); touch {target} 2>/dev/null || true; else if [ -d {backup} ]; then mv {backup} {target}; fi; rm -rf {stage} {expand}; exit 1; fi",
            stage = sh_single_quote(&stage_str),
            backup = sh_single_quote(&backup_str),
            new_app = sh_single_quote(&new_str),
            target = sh_single_quote(&target_str),
            expand = sh_single_quote(&expand_str),
            pkg = sh_single_quote(&pkg_str),
        );
        let osa_escaped = priv_cmd.replace('\\', "\\\\").replace('"', "\\\"");
        let osa_script = format!("do shell script \"{}\" with administrator privileges", osa_escaped);
        let osa_out = std::process::Command::new("osascript")
            .args(["-e", &osa_script])
            .output()
            .map_err(|e| {
                let _ = std::fs::remove_dir_all(&expand_dir);
                format!("Impossible de demander l'autorisation système : {}", e)
            })?;
        if !osa_out.status.success() {
            let _ = std::fs::remove_dir_all(&expand_dir);
            let stderr = String::from_utf8_lossy(&osa_out.stderr).trim().to_string();
            return Err(if stderr.contains("-128") || stderr.to_lowercase().contains("cancel") {
                "Autorisation administrateur annulée.".to_string()
            } else if stderr.is_empty() {
                "Remplacement administrateur échoué.".to_string()
            } else {
                stderr
            });
        }

        // Relancer proprement la nouvelle version une fois l'ancien processus fermé
        let relaunch_script = r#"
PID="$1"
TARGET="$2"
for _ in $(seq 1 150); do
  if ! kill -0 "$PID" 2>/dev/null; then break; fi
  sleep 0.2
done
open "$TARGET" 2>/dev/null || true
"#;
        let _ = std::process::Command::new("/bin/bash")
            .args(["-c", relaunch_script, "_"])
            .arg(pid.to_string())
            .arg(&target_app)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn();
        return Ok(true);
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let pid = std::process::id();
        let path_esc = installer_path.to_string_lossy().replace('\'', "''");
        let exe_esc = std::env::current_exe()
            .ok()
            .map(|p| p.to_string_lossy().replace('\'', "''"))
            .unwrap_or_default();
        let ps = format!(
            r#"
$ErrorActionPreference = 'SilentlyContinue'
try {{ Wait-Process -Id {pid} -Timeout 30 -ErrorAction SilentlyContinue }} catch {{}}
Start-Sleep -Milliseconds 500
$inst = '{inst}'
$exeHint = '{exe}'
if (Test-Path $inst) {{
  $p = Start-Process -FilePath $inst -ArgumentList '/S' -Wait -PassThru
  if (-not $p -or $p.ExitCode -ne 0) {{
    Start-Process -FilePath $inst
    exit 0
  }}
  Remove-Item -Path $inst -Force -ErrorAction SilentlyContinue
  $exe = if ($exeHint -and (Test-Path $exeHint)) {{ $exeHint }} else {{ Join-Path $env:LOCALAPPDATA 'Cubirium\Cubirium.exe' }}
  if (Test-Path $exe) {{
    Start-Process -FilePath $exe
  }}
}}
"#,
            pid = pid,
            inst = path_esc,
            exe = exe_esc
        );
        std::process::Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-WindowStyle",
                "Hidden",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                &ps,
            ])
            .creation_flags(0x08000000)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map_err(|e| e.to_string())?;
        return Ok(true);
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = installer_path;
        Err("Mise à jour automatique non prise en charge sur ce système.".to_string())
    }
}

fn open_url_os(url: &str) -> Result<(), String> {
    if url.contains('\r') || url.contains('\n') || url.contains('\0') {
        return Err("URL invalide.".to_string());
    }
    let parsed = reqwest::Url::parse(url).map_err(|_| "URL invalide.".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("Schéma d'URL non autorisé.".to_string());
    }
    let safe_url = parsed.to_string();
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&safe_url)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler", &safe_url])
            .creation_flags(0x08000000)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        std::process::Command::new("xdg-open")
            .arg(&safe_url)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

async fn post_open_external(Json(body): Json<Value>) -> impl IntoResponse {
    let url = body["url"].as_str().unwrap_or("").trim();
    if !(url.starts_with("http://") || url.starts_with("https://"))
        || url.contains('\r')
        || url.contains('\n')
        || url.contains('\0')
    {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "URL externe invalide." })),
        );
    }
    match open_url_os(url) {
        Ok(_) => (StatusCode::OK, Json(json!({ "success": true }))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))),
    }
}

async fn get_uninstall_status(State(state): State<AppState>) -> Json<Value> {
    let prog = state.uninstall_progress.read().await.clone();
    Json(json!(prog))
}

async fn post_uninstall(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let opts = crate::native_commands::UninstallOptions {
        delete_all: body["deleteAll"].as_bool().unwrap_or(false),
        delete_data: body["deleteData"].as_bool().unwrap_or(false),
        delete_worlds: body["deleteWorlds"].as_bool().unwrap_or(false),
        delete_backups: body["deleteBackups"].as_bool().unwrap_or(false),
        delete_settings: body["deleteSettings"].as_bool().unwrap_or(false),
        delete_caches: body["deleteCaches"].as_bool().unwrap_or(false),
        keep_domain: body["keepDomain"].as_bool().unwrap_or(false),
    };
    match crate::native_commands::start_uninstall_pipeline(state, opts).await {
        Ok(()) => (StatusCode::OK, Json(json!({ "success": true, "started": true }))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "success": false, "error": e }))),
    }
}

async fn get_benchmark() -> Json<Value> {
    let mut sys = System::new();
    sys.refresh_memory();
    sys.refresh_cpu_all();
    let total_gb = (sys.total_memory() as f64) / (1024.0 * 1024.0 * 1024.0);
    let free_gb = (sys.available_memory() as f64) / (1024.0 * 1024.0 * 1024.0);
    let cpu_cores = sys.cpus().len().max(1);
    let cpu_model = sys
        .cpus()
        .first()
        .map(|c| c.brand().trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Processeur".to_string());

    let platform = if cfg!(target_os = "macos") {
        "macOS"
    } else if cfg!(target_os = "windows") {
        "Windows"
    } else {
        "Linux"
    };

    let t0 = Instant::now();
    let ping_res = tokio::time::timeout(Duration::from_secs(1), TcpStream::connect("1.1.1.1:443")).await;
    let (online, ping_ms, quality, detail) = match ping_res {
        Ok(Ok(_)) => {
            let ms = t0.elapsed().as_millis() as u64;
            let q = if ms < 40 {
                "Excellente"
            } else if ms < 100 {
                "Bonne"
            } else {
                "Moyenne"
            };
            (true, Some(ms), q, format!("Latence réseau {} ms", ms))
        }
        _ => (false, None, "Hors ligne", "Connexion Internet indisponible".to_string()),
    };

    let (verdict, verdict_title, verdict_desc, badge_color) = if total_gb >= 12.0 && cpu_cores >= 4 {
        (
            "host_and_play",
            "Idéal pour héberger et jouer",
            "Votre machine dispose de suffisamment de RAM et de cœurs pour héberger le serveur tout en jouant.",
            "success",
        )
    } else if total_gb >= 7.5 {
        (
            "host_only",
            "Adapté pour un petit serveur",
            "Suffisant pour héberger un serveur Vanilla ou léger, mais surveillez la RAM si vous jouez en même temps.",
            "warning",
        )
    } else {
        (
            "limited",
            "Ressources limitées",
            "Moins de 8 Go de RAM détectés : privilégiez un serveur Vanilla léger avec une distance d'affichage réduite.",
            "danger",
        )
    };

    Json(json!({
        "success": true,
        "totalRamGb": (total_gb * 10.0).round() / 10.0,
        "freeRamGb": (free_gb * 10.0).round() / 10.0,
        "cpuModel": cpu_model,
        "cpuCores": cpu_cores,
        "platform": platform,
        "arch": std::env::consts::ARCH,
        "network": {
            "online": online,
            "pingMs": ping_ms,
            "quality": quality,
            "detail": detail,
        },
        "verdict": verdict,
        "verdictTitle": verdict_title,
        "verdictDesc": verdict_desc,
        "badgeColor": badge_color,
    }))
}

// ==================== SETTINGS & DOMAIN ====================

async fn get_settings() -> Json<Value> {
    Json(config::get_settings().to_public_json())
}

fn dir_or_file_size(p: &Path) -> u64 {
    if p.is_file() {
        return fs::metadata(p).map(|m| m.len()).unwrap_or(0);
    }
    let mut total = 0u64;
    for entry in walkdir::WalkDir::new(p).into_iter().filter_map(|e| e.ok()) {
        if entry.path().is_file() {
            total = total.saturating_add(entry.metadata().map(|m| m.len()).unwrap_or(0));
        }
    }
    total
}

fn format_storage_bytes(bytes: u64) -> String {
    let base: f64 = if cfg!(target_os = "macos") { 1000.0 } else { 1024.0 };
    let kb = base;
    let mb = base * base;
    let gb = base * base * base;
    let b = bytes as f64;
    if b >= gb {
        format!("{:.2} Go", b / gb)
    } else if b >= mb {
        format!("{:.1} Mo", b / mb)
    } else if b >= kb {
        format!("{:.0} Ko", b / kb)
    } else {
        format!("{} o", bytes)
    }
}

fn collect_temp_targets() -> Vec<PathBuf> {
    let support = app_support_dir();
    let mut targets = Vec::new();
    for name in ["tmp", "temp", "cache", "exports-tmp", "imports-tmp"] {
        let p = support.join(name);
        if p.exists() {
            targets.push(p);
        }
    }
    if let Ok(rd) = fs::read_dir(&support) {
        for entry in rd.flatten() {
            let p = entry.path();
            if p.is_file() {
                let n = entry.file_name().to_string_lossy().to_lowercase();
                if n.ends_with(".tmp") || n.ends_with(".part") || n.ends_with(".download") {
                    targets.push(p);
                }
            }
        }
    }
    let games = support.join("games");
    if let Ok(rd) = fs::read_dir(&games) {
        for entry in rd.flatten() {
            let wp = entry.path();
            if !wp.is_dir() {
                continue;
            }
            let wname = entry.file_name().to_string_lossy().to_string();
            if wname.starts_with("__temp_rename_") {
                targets.push(wp);
                continue;
            }
            let crash_dir = wp.join("crash-reports");
            if crash_dir.exists() {
                targets.push(crash_dir);
            }
            let logs_dir = wp.join("logs");
            if let Ok(lrd) = fs::read_dir(&logs_dir) {
                for lentry in lrd.flatten() {
                    let lp = lentry.path();
                    if lp.is_file() {
                        let ln = lentry.file_name().to_string_lossy().to_lowercase();
                        if ln.ends_with(".log.gz") {
                            targets.push(lp);
                        }
                    }
                }
            }
        }
    }
    targets
}

async fn get_storage_summary() -> Json<Value> {
    let mut sys = System::new();
    sys.refresh_memory();
    let total_ram_gb = ((sys.total_memory() as f64) / (1024.0 * 1024.0 * 1024.0)).round() as u32;

    let support = app_support_dir();
    let mut backups: Vec<Value> = Vec::new();
    let mut backups_total_bytes = 0u64;

    for (folder_name, kind_label) in [("world-backups", "Sauvegarde interne"), ("backups", "Archive")] {
        let dir = support.join(folder_name);
        if let Ok(rd) = fs::read_dir(&dir) {
            for entry in rd.flatten() {
                let p = entry.path();
                let fname = entry.file_name().to_string_lossy().to_string();
                if fname.starts_with('.') {
                    continue;
                }
                let sz = dir_or_file_size(&p);
                backups_total_bytes = backups_total_bytes.saturating_add(sz);
                let modified_ms = entry
                    .metadata()
                    .ok()
                    .and_then(|m| m.modified().ok())
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0);
                let id = format!("{}/{}", folder_name, fname);
                let world_name = fname
                    .strip_suffix(".zip")
                    .or_else(|| fname.strip_suffix(".tar.gz"))
                    .or_else(|| fname.strip_suffix(".tar.zst"))
                    .unwrap_or(&fname)
                    .split("__")
                    .next()
                    .unwrap_or(&fname)
                    .to_string();
                backups.push(json!({
                    "id": id,
                    "name": fname,
                    "worldName": world_name,
                    "kind": kind_label,
                    "sizeBytes": sz,
                    "sizeFormatted": format_storage_bytes(sz),
                    "modifiedAt": modified_ms,
                }));
            }
        }
    }
    backups.sort_by(|a, b| {
        b["modifiedAt"]
            .as_u64()
            .unwrap_or(0)
            .cmp(&a["modifiedAt"].as_u64().unwrap_or(0))
    });

    let temp_targets = collect_temp_targets();
    let mut temp_total_bytes = 0u64;
    for t in &temp_targets {
        temp_total_bytes = temp_total_bytes.saturating_add(dir_or_file_size(t));
    }

    Json(json!({
        "totalSystemRamGb": total_ram_gb.max(4),
        "backups": backups,
        "backupsCount": backups.len(),
        "backupsTotalBytes": backups_total_bytes,
        "backupsTotalFormatted": format_storage_bytes(backups_total_bytes),
        "tempItemsCount": temp_targets.len(),
        "tempTotalBytes": temp_total_bytes,
        "tempTotalFormatted": format_storage_bytes(temp_total_bytes),
    }))
}

async fn post_storage_delete_backup(Json(body): Json<Value>) -> (StatusCode, Json<Value>) {
    let support = app_support_dir();
    let delete_all = body.get("all").and_then(|v| v.as_bool()).unwrap_or(false);
    let mut freed = 0u64;

    if delete_all {
        for folder_name in ["world-backups", "backups"] {
            let dir = support.join(folder_name);
            if let Ok(rd) = fs::read_dir(&dir) {
                for entry in rd.flatten() {
                    let p = entry.path();
                    freed = freed.saturating_add(dir_or_file_size(&p));
                    if p.is_dir() {
                        let _ = fs::remove_dir_all(&p);
                    } else {
                        let _ = fs::remove_file(&p);
                    }
                }
            }
        }
        return (
            StatusCode::OK,
            Json(json!({
                "success": true,
                "freedBytes": freed,
                "freedFormatted": format_storage_bytes(freed),
            })),
        );
    }

    let id = body.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let mut parts = id.splitn(2, '/');
    let folder = parts.next().unwrap_or("");
    let name = parts.next().unwrap_or("");
    if !matches!(folder, "world-backups" | "backups")
        || name.is_empty()
        || name.contains('/')
        || name.contains('\\')
        || name.contains("..")
    {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Identifiant de sauvegarde invalide." })),
        );
    }

    let target = support.join(folder).join(name);
    if !target.exists() {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "Sauvegarde introuvable." })),
        );
    }
    freed = dir_or_file_size(&target);
    let res = if target.is_dir() {
        fs::remove_dir_all(&target)
    } else {
        fs::remove_file(&target)
    };
    match res {
        Ok(()) => (
            StatusCode::OK,
            Json(json!({
                "success": true,
                "freedBytes": freed,
                "freedFormatted": format_storage_bytes(freed),
            })),
        ),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e.to_string() })),
        ),
    }
}

async fn post_storage_clear_temp() -> Json<Value> {
    let targets = collect_temp_targets();
    let mut freed = 0u64;
    for t in targets {
        freed = freed.saturating_add(dir_or_file_size(&t));
        if t.is_dir() {
            let _ = fs::remove_dir_all(&t);
        } else {
            let _ = fs::remove_file(&t);
        }
    }
    Json(json!({
        "success": true,
        "freedBytes": freed,
        "freedFormatted": format_storage_bytes(freed),
    }))
}

async fn post_settings(
    State(state): State<AppState>,
    Json(mut body): Json<Value>,
) -> impl IntoResponse {
    let current = config::get_settings();
    if let Some(req_sub) = body["customDomainPrefix"].as_str() {
        let clean = req_sub
            .trim()
            .to_lowercase()
            .strip_suffix(".cubirium.fr")
            .unwrap_or(&req_sub.trim().to_lowercase())
            .to_string();
        if !clean.is_empty() && clean != current.custom_domain_prefix {
            if let Err((code, msg)) = state.tunnel.claim_subdomain(Some(clean), false).await {
                return (
                    StatusCode::from_u16(code).unwrap_or(StatusCode::BAD_REQUEST),
                    Json(json!({ "error": msg })),
                );
            }
            if let Some(obj) = body.as_object_mut() {
                obj.remove("customDomainPrefix");
                obj.remove("domainClaimed");
            }
        }
    }

    match config::save_settings_patch(&body) {
        Ok(updated) => {
            state.tunnel.reload_config().await;
            (
                StatusCode::OK,
                Json(json!({ "success": true, "settings": updated.to_public_json() })),
            )
        }
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))),
    }
}

async fn post_choose_folder() -> Json<Value> {
    // Fallback if called via HTTP instead of Tauri native dialog bridge
    Json(json!({ "cancelled": true }))
}

async fn get_domain_status(State(state): State<AppState>) -> Json<Value> {
    Json(state.tunnel.get_domain_status().await)
}

#[derive(Deserialize)]
struct SubdomainQuery {
    subdomain: Option<String>,
}

async fn get_domain_check(
    State(state): State<AppState>,
    Query(q): Query<SubdomainQuery>,
) -> impl IntoResponse {
    let sub = q.subdomain.unwrap_or_default();
    match state.tunnel.check_subdomain(&sub).await {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err((code, msg)) => (
            StatusCode::from_u16(code).unwrap_or(StatusCode::BAD_GATEWAY),
            Json(json!({ "error": msg })),
        ),
    }
}

async fn get_domain_generate(State(state): State<AppState>) -> impl IntoResponse {
    match state.tunnel.generate_subdomain().await {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err((code, msg)) => (
            StatusCode::from_u16(code).unwrap_or(StatusCode::BAD_GATEWAY),
            Json(json!({ "error": msg })),
        ),
    }
}

async fn post_domain_claim(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let sub = body["subdomain"].as_str().map(|s| s.to_string());
    let auto_gen = body["autoGenerate"].as_bool().unwrap_or(false);
    match state.tunnel.claim_subdomain(sub, auto_gen).await {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err((code, msg)) => (
            StatusCode::from_u16(code).unwrap_or(StatusCode::BAD_REQUEST),
            Json(json!({ "error": msg })),
        ),
    }
}

// ==================== MINECRAFT ACCOUNTS, LAUNCHER & OVERLAY ====================

async fn get_minecraft_accounts() -> Json<Value> {
    let cfg = config::get_settings();
    let detected = tokio::task::spawn_blocking(minecraft_client::detect_launcher_accounts)
        .await
        .unwrap_or_default();
    let launcher_installed = tokio::task::spawn_blocking(minecraft_client::is_official_launcher_installed)
        .await
        .unwrap_or(false);
    Json(json!({
        "linkedAccounts": cfg.linked_accounts,
        "activeAccountUuid": cfg.active_account_uuid,
        "detectedAccounts": detected,
        "launcherInstalled": launcher_installed,
        "overlayShortcut": cfg.overlay_shortcut,
        "overlayEnabled": cfg.overlay_enabled,
    }))
}

async fn post_minecraft_account_link(Json(body): Json<Value>) -> impl IntoResponse {
    let provided_uuid = body["uuid"]
        .as_str()
        .unwrap_or("")
        .trim()
        .replace('-', "")
        .to_lowercase();

    if provided_uuid.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Seuls les comptes connectés dans le Launcher Minecraft officiel peuvent être ajoutés." })),
        );
    }

    let detected = tokio::task::spawn_blocking(minecraft_client::detect_launcher_accounts)
        .await
        .unwrap_or_default();

    let Some(matched) = detected.into_iter().find(|a| a.uuid == provided_uuid) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Ce compte n'est pas connecté dans le Launcher Minecraft officiel." })),
        );
    };

    match config::link_minecraft_account(&matched.uuid, &matched.username, "launcher") {
        Ok(cfg) => (
            StatusCode::OK,
            Json(json!({
                "success": true,
                "linkedAccounts": cfg.linked_accounts,
                "activeAccountUuid": cfg.active_account_uuid,
            })),
        ),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))),
    }
}

async fn post_minecraft_account_unlink(Json(body): Json<Value>) -> impl IntoResponse {
    let uuid = body["uuid"].as_str().unwrap_or("");
    match config::unlink_minecraft_account(uuid) {
        Ok(cfg) => (
            StatusCode::OK,
            Json(json!({
                "success": true,
                "linkedAccounts": cfg.linked_accounts,
                "activeAccountUuid": cfg.active_account_uuid,
            })),
        ),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))),
    }
}

async fn post_minecraft_account_active(Json(body): Json<Value>) -> impl IntoResponse {
    let uuid = body["uuid"].as_str().unwrap_or("");
    match config::set_active_minecraft_account(uuid) {
        Ok(cfg) => (
            StatusCode::OK,
            Json(json!({
                "success": true,
                "linkedAccounts": cfg.linked_accounts,
                "activeAccountUuid": cfg.active_account_uuid,
            })),
        ),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))),
    }
}

async fn post_minecraft_client_launch(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let wid = body["worldId"].as_str().unwrap_or("").trim().to_string();
    if wid.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "worldId requis." })),
        );
    }

    let world_path = match state.minecraft.resolve_world_path(&wid) {
        Ok(p) => p,
        Err(e) => return (StatusCode::NOT_FOUND, Json(json!({ "error": e }))),
    };

    let worlds = state.minecraft.list_worlds().await;
    let found = worlds
        .iter()
        .find(|w| w["id"].as_str() == Some(wid.as_str()));

    let world_type = found
        .and_then(|w| w["type"].as_str())
        .unwrap_or("Vanilla")
        .to_string();
    let mc_version = found
        .and_then(|w| w["version"].as_str())
        .unwrap_or("1.21.1")
        .to_string();
    let launcher_ver = found
        .and_then(|w| w["launcherVersion"].as_str())
        .unwrap_or("")
        .to_string();
    let port = found
        .and_then(|w| w["port"].as_str())
        .unwrap_or("25565")
        .to_string();

    let tun = state.tunnel.get_state().await;
    let server_address = if let Some(ref pub_addr) = tun.public_address {
        if !pub_addr.trim().is_empty() {
            pub_addr.clone()
        } else {
            format!("localhost:{}", port)
        }
    } else if let Some(ref sub) = tun.subdomain {
        if !sub.trim().is_empty() {
            format!("{}.cubirium.fr", sub.trim())
        } else {
            format!("localhost:{}", port)
        }
    } else {
        format!("localhost:{}", port)
    };

    // Résoudre un binaire Java valide (utile uniquement si un installeur client Forge/NeoForge doit tourner)
    let is_modded = world_type.eq_ignore_ascii_case("moddé") || world_type.eq_ignore_ascii_case("modded");
    let req_java = crate::services::installers::compute_required_java(&mc_version);
    let java_exec = match state.minecraft.ensure_java_ready(req_java, is_modded).await {
        Ok(info) => info.exec_file,
        Err(_) => "java".to_string(),
    };

    let client_only = body["clientOnly"].as_bool().unwrap_or(false);

    match minecraft_client::prepare_and_launch_minecraft_client(
        &world_path,
        &wid,
        &world_type,
        &mc_version,
        &launcher_ver,
        &server_address,
        &state.public_dir,
        &java_exec,
        client_only,
    )
    .await
    {
        Ok(val) => (StatusCode::OK, Json(val)),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))),
    }
}

async fn post_overlay_shortcut(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let mut cfg = config::get_settings();
    if let Some(is_recording) = body["recording"].as_bool() {
        if let Some(ref handle) = state.app_handle {
            if is_recording {
                let _ = crate::native_commands::register_overlay_shortcut(handle, "", false);
            } else {
                let _ = crate::native_commands::register_overlay_shortcut(
                    handle,
                    &cfg.overlay_shortcut,
                    cfg.overlay_enabled,
                );
            }
        }
        return (
            StatusCode::OK,
            Json(json!({
                "success": true,
                "overlayShortcut": cfg.overlay_shortcut,
                "overlayEnabled": cfg.overlay_enabled,
            })),
        );
    }
    let shortcut = body["shortcut"]
        .as_str()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| cfg.overlay_shortcut.clone());
    let enabled = body["enabled"].as_bool().unwrap_or(cfg.overlay_enabled);

    if let Some(ref handle) = state.app_handle {
        if let Err(e) = crate::native_commands::register_overlay_shortcut(handle, &shortcut, enabled) {
            return (StatusCode::BAD_REQUEST, Json(json!({ "error": e })));
        }
        if !enabled {
            crate::native_commands::hide_players_overlay_internal(handle);
        }
    }

    let patch = json!({
        "overlayShortcut": shortcut,
        "overlayEnabled": enabled,
    });
    match config::save_settings_patch(&patch) {
        Ok(updated) => {
            cfg = updated;
            (
                StatusCode::OK,
                Json(json!({
                    "success": true,
                    "overlayShortcut": cfg.overlay_shortcut,
                    "overlayEnabled": cfg.overlay_enabled,
                })),
            )
        }
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))),
    }
}

async fn post_overlay_close(State(state): State<AppState>) -> Json<Value> {
    if let Some(ref handle) = state.app_handle {
        crate::native_commands::hide_players_overlay_internal(handle);
    }
    Json(json!({ "success": true }))
}

async fn post_overlay_toggle(State(state): State<AppState>) -> Json<Value> {
    if let Some(ref handle) = state.app_handle {
        crate::native_commands::toggle_players_overlay_if_in_world(handle);
    }
    Json(json!({ "success": true }))
}

// ==================== WORLDS ====================

fn worlds_ui_state_path() -> std::path::PathBuf {
    app_support_dir().join("games").join(".cubirium-ui-state.json")
}

async fn get_worlds_ui_state() -> Json<Value> {
    let p = worlds_ui_state_path();
    if let Ok(raw) = fs::read_to_string(&p) {
        if let Ok(val) = serde_json::from_str::<Value>(&raw) {
            return Json(json!({
                "exists": true,
                "pinnedIds": val["pinnedIds"].as_array().cloned().unwrap_or_default(),
                "collapsedIds": val["collapsedIds"].as_array().cloned().unwrap_or_default(),
                "lastInteracted": val["lastInteracted"].as_object().cloned().unwrap_or_default(),
            }));
        }
    }
    Json(json!({
        "exists": false,
        "pinnedIds": [],
        "collapsedIds": [],
        "lastInteracted": {},
    }))
}

async fn post_worlds_ui_state(Json(body): Json<Value>) -> Json<Value> {
    let p = worlds_ui_state_path();
    if let Some(parent) = p.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let payload = json!({
        "pinnedIds": body["pinnedIds"].as_array().cloned().unwrap_or_default(),
        "collapsedIds": body["collapsedIds"].as_array().cloned().unwrap_or_default(),
        "lastInteracted": body["lastInteracted"].as_object().cloned().unwrap_or_default(),
        "updatedAt": chrono::Utc::now().to_rfc3339(),
    });
    if let Ok(serialized) = serde_json::to_string_pretty(&payload) {
        let tmp = p.with_extension("json.tmp");
        if fs::write(&tmp, serialized).is_ok() {
            let _ = fs::rename(&tmp, &p);
        }
    }
    Json(json!({ "success": true }))
}

async fn get_worlds(State(state): State<AppState>) -> Json<Value> {
    let worlds = state.minecraft.list_worlds().await;
    Json(json!({ "worlds": worlds }))
}

async fn post_world_create(
    State(state): State<AppState>,
    Json(payload): Json<Value>,
) -> impl IntoResponse {
    match state.minecraft.create_world(payload).await {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))),
    }
}

async fn post_world_start(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let Some(wid) = body["worldId"].as_str().filter(|s| !s.trim().is_empty()) else {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "worldId requis." })));
    };
    let force = body["force"].as_bool().unwrap_or(false);
    match state.minecraft.start_world(wid, force).await {
        Ok(st) => (StatusCode::OK, Json(json!({ "success": true, "state": st }))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))),
    }
}

async fn post_world_stop(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let force = body["force"].as_bool().unwrap_or(false);
    let client_rt = body["clientRuntime"].as_i64();
    match state.minecraft.stop_world(force, client_rt).await {
        Ok(st) => (StatusCode::OK, Json(json!({ "success": true, "state": st }))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))),
    }
}

async fn post_world_repair(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let wid = body["worldId"].as_str().unwrap_or("");
    match state.minecraft.repair_world(wid).await {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))),
    }
}

#[derive(Deserialize)]
struct WorldIdQuery {
    #[serde(rename = "worldId")]
    world_id: Option<String>,
}

async fn get_backup_status(
    State(state): State<AppState>,
    Query(q): Query<WorldIdQuery>,
) -> Json<Value> {
    let wid = q.world_id.unwrap_or_default();
    let backup = state.minecraft.get_latest_internal_backup(&wid);
    Json(json!({ "hasBackup": backup.is_some(), "backup": backup }))
}

async fn post_backup_create(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let wid = body["worldId"].as_str().unwrap_or("");
    let reason = body["reason"].as_str().unwrap_or("manual");
    match state.minecraft.create_internal_backup(wid, reason) {
        Ok(backup) => (StatusCode::OK, Json(json!({ "success": true, "backup": backup }))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))),
    }
}

async fn post_backup_restore(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let wid = body["worldId"].as_str().unwrap_or("");
    let bid = body["backupId"].as_str();
    match state.minecraft.restore_internal_backup(wid, bid).await {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))),
    }
}

async fn get_migrate_status(
    State(state): State<AppState>,
    Query(q): Query<WorldIdQuery>,
) -> Json<Value> {
    let wid = q.world_id.unwrap_or_default();
    Json(state.minecraft.get_migration_status(&wid).await)
}

async fn post_migrate(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let wid = body["worldId"].as_str().unwrap_or("").to_string();
    let tv = body["targetVersion"].as_str().unwrap_or("").to_string();
    let create_backup = body["createBackup"].as_bool().unwrap_or(true);
    if wid.is_empty() || tv.is_empty() {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "worldId et targetVersion requis." })));
    }
    state
        .minecraft
        .migrate_world_version(wid.clone(), tv.clone(), create_backup)
        .await;
    (
        StatusCode::ACCEPTED,
        Json(json!({ "started": true, "worldId": wid, "targetVersion": tv })),
    )
}

async fn post_world_command(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let cmd = body["command"].as_str().unwrap_or("");
    let wid = body["worldId"].as_str();
    match state.minecraft.send_command(cmd, wid).await {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))),
    }
}

#[derive(Deserialize)]
struct CmdSuggestQuery {
    q: Option<String>,
}

async fn get_command_suggestions(
    State(state): State<AppState>,
    Query(q): Query<CmdSuggestQuery>,
) -> Json<Value> {
    let list = state
        .minecraft
        .get_command_suggestions(q.q.as_deref().unwrap_or(""));
    Json(json!({ "suggestions": list }))
}

async fn get_world_properties(
    State(state): State<AppState>,
    Query(q): Query<WorldIdQuery>,
) -> impl IntoResponse {
    let wid = q.world_id.unwrap_or_default();
    match state.minecraft.get_world_properties(&wid) {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))),
    }
}

async fn post_world_properties(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let wid = body["worldId"].as_str().unwrap_or("");
    let Some(content) = body["content"].as_str() else {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "content requis." })));
    };
    match state.minecraft.save_world_properties(wid, content) {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))),
    }
}

async fn post_world_rename(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let wid = body["worldId"].as_str().unwrap_or("");
    let new_name = body["newName"].as_str().unwrap_or("");
    match state.minecraft.rename_world(wid, new_name).await {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))),
    }
}

async fn post_world_delete(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let wid = body["worldId"].as_str().unwrap_or("");
    match state.minecraft.delete_world(wid).await {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))),
    }
}

async fn post_world_compact(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let wid = body["worldId"].as_str().unwrap_or("");
    match state.minecraft.compact_world(wid).await {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))),
    }
}

async fn post_world_uncompact(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let wid = body["worldId"].as_str().unwrap_or("");
    match state.minecraft.uncompact_world(wid).await {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))),
    }
}

async fn post_world_open_folder(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let target = if let Some(cp) = body["customPath"].as_str().filter(|s| !s.trim().is_empty()) {
        expand_tilde(cp)
    } else if let Some(wid) = body["worldId"].as_str().filter(|s| !s.trim().is_empty()) {
        match state.minecraft.resolve_world_path(wid) {
            Ok(p) => p,
            Err(e) => return (StatusCode::NOT_FOUND, Json(json!({ "error": e }))),
        }
    } else {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "worldId ou customPath requis." })));
    };

    let _ = fs::create_dir_all(&target);
    let path_str = target.to_string_lossy().to_string();
    #[cfg(target_os = "macos")]
    let _ = std::process::Command::new("open").arg(&path_str).spawn();
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let _ = std::process::Command::new("explorer")
            .arg(&path_str)
            .creation_flags(0x08000000)
            .spawn();
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let _ = std::process::Command::new("xdg-open").arg(&path_str).spawn();

    (StatusCode::OK, Json(json!({ "success": true, "path": path_str })))
}

async fn post_world_open_properties(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let wid = body["worldId"].as_str().unwrap_or("");
    if wid.trim().is_empty() {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "worldId requis." })));
    }
    let world_path = match state.minecraft.resolve_world_path(wid) {
        Ok(p) => p,
        Err(e) => return (StatusCode::NOT_FOUND, Json(json!({ "error": e }))),
    };
    let props_path = world_path.join("server.properties");
    if !props_path.exists() {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "Fichier server.properties introuvable." })));
    }
    let path_str = props_path.to_string_lossy().to_string();
    #[cfg(target_os = "macos")]
    let _ = std::process::Command::new("open").arg(&path_str).spawn();
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let _ = std::process::Command::new("explorer")
            .arg(&path_str)
            .creation_flags(0x08000000)
            .spawn();
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let _ = std::process::Command::new("xdg-open").arg(&path_str).spawn();

    (StatusCode::OK, Json(json!({ "success": true, "path": path_str })))
}

async fn post_reset_dimension(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let wid = body["worldId"].as_str().unwrap_or("");
    let dim = body["dimensionId"].as_str().unwrap_or("");
    match state.minecraft.reset_dimension(wid, dim).await {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))),
    }
}

async fn get_export_destination() -> Json<Value> {
    let cfg = config::get_settings();
    let def = get_real_system_downloads_dir().to_string_lossy().to_string();
    Json(json!({
        "destDir": cfg.download_path,
        "destination": cfg.download_path,
        "defaultDestDir": def,
    }))
}

async fn post_export_all(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let dest = body["destDir"].as_str();
    match state.minecraft.export_all_worlds_zip(dest).await {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))),
    }
}

async fn post_export_world(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let wid = body["worldId"].as_str().unwrap_or("");
    let dest = body["destDir"].as_str();
    match state.minecraft.export_world_zip(wid, dest).await {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))),
    }
}

async fn get_export_world(
    State(state): State<AppState>,
    Query(q): Query<WorldIdQuery>,
) -> impl IntoResponse {
    let wid = q.world_id.unwrap_or_default();
    match state.minecraft.export_world_zip(&wid, None).await {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))),
    }
}

#[derive(Deserialize)]
struct DownloadExportQuery {
    token: Option<String>,
    file: Option<String>,
}

async fn get_download_export(
    State(state): State<AppState>,
    Query(q): Query<DownloadExportQuery>,
) -> Response {
    let Some(tok) = q.token.as_deref() else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "Token invalide." }))).into_response();
    };
    let Some((path, name)) = state.minecraft.take_pending_export(tok).await else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "Export expiré ou introuvable." }))).into_response();
    };
    let file = match tokio::fs::File::open(&path).await {
        Ok(f) => f,
        Err(_) => {
            let _ = fs::remove_file(&path);
            return (StatusCode::NOT_FOUND, Json(json!({ "error": "Fichier export introuvable." }))).into_response();
        }
    };
    let dl_name: String = q
        .file
        .unwrap_or(name)
        .chars()
        .filter(|c| !matches!(c, '"' | '\\' | '\r' | '\n' | '\0'))
        .collect();
    struct TempFileGuard(Option<PathBuf>);
    impl TempFileGuard {
        fn remove_now(&mut self) {
            if let Some(p) = self.0.take() {
                let _ = std::fs::remove_file(p);
            }
        }
    }
    impl Drop for TempFileGuard {
        fn drop(&mut self) {
            self.remove_now();
        }
    }
    let cleanup_guard = TempFileGuard(Some(path.clone()));
    let stream = futures_util::stream::unfold((file, true, cleanup_guard), |(mut f, active, mut guard)| async move {
        use tokio::io::AsyncReadExt;
        if !active {
            return None;
        }
        let mut buf = vec![0u8; 64 * 1024];
        match f.read(&mut buf).await {
            Ok(0) => {
                guard.remove_now();
                None
            }
            Ok(n) => {
                buf.truncate(n);
                Some((Ok::<Vec<u8>, std::io::Error>(buf), (f, true, guard)))
            }
            Err(e) => {
                guard.remove_now();
                Some((Err(e), (f, false, guard)))
            }
        }
    });
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/zip")
        .header(
            header::CONTENT_DISPOSITION,
            format!("attachment; filename=\"{}\"", dl_name),
        )
        .body(Body::from_stream(stream))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

async fn stage_multipart(mut multipart: Multipart) -> Result<(PathBuf, String), String> {
    let ts = chrono::Utc::now().timestamp_millis();
    let rnd = uuid::Uuid::new_v4().simple();
    let staging = std::env::temp_dir().join(format!("mc_upload_{}_{}", ts, rnd));
    fs::create_dir_all(&staging).map_err(|e| e.to_string())?;
    let mut jar_count = 0usize;
    let mut single_archive: Option<PathBuf> = None;
    let mut first_name = String::new();

    while let Some(field) = multipart.next_field().await.map_err(|e| e.to_string())? {
        let Some(fname) = field.file_name().map(|s| s.to_string()) else {
            continue;
        };
        if first_name.is_empty() {
            first_name = fname.clone();
        }
        let clean_rel: PathBuf = Path::new(&fname)
            .components()
            .filter_map(|c| match c {
                std::path::Component::Normal(os) => Some(os),
                _ => None,
            })
            .collect();
        let data = field.bytes().await.map_err(|e| e.to_string())?;
        let is_single_jar = clean_rel.components().count() == 1
            && fname.to_lowercase().ends_with(".jar");
        let out_path = if is_single_jar {
            jar_count += 1;
            staging.join("mods").join(&clean_rel)
        } else {
            staging.join(&clean_rel)
        };
        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        fs::write(&out_path, &data).map_err(|e| e.to_string())?;
        let fl = fname.to_lowercase();
        if fl.ends_with(".zip") || fl.ends_with(".mrpack") {
            single_archive = Some(out_path);
        }
    }

    let source_path = if jar_count == 0 {
        if let Some(arch) = single_archive {
            arch
        } else {
            staging
        }
    } else {
        staging
    };
    Ok((source_path, first_name))
}

async fn post_inspect_zip(
    State(state): State<AppState>,
    multipart: Multipart,
) -> impl IntoResponse {
    match stage_multipart(multipart).await {
        Ok((src, _)) => match state.minecraft.inspect_world_zip(&src) {
            Ok(mut res) => {
                if let Some(obj) = res.as_object_mut() {
                    obj.insert("uploadedPath".into(), json!(src.to_string_lossy()));
                }
                (StatusCode::OK, Json(res))
            }
            Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))),
        },
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))),
    }
}

async fn post_inspect_local(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let raw = body["path"].as_str().unwrap_or("");
    let p = expand_tilde(raw);
    match state.minecraft.inspect_world_zip(&p) {
        Ok(mut res) => {
            if let Some(obj) = res.as_object_mut() {
                obj.insert("uploadedPath".into(), json!(p.to_string_lossy()));
            }
            (StatusCode::OK, Json(res))
        }
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))),
    }
}

#[derive(Deserialize)]
struct ImportQuery {
    name: Option<String>,
    #[serde(rename = "type")]
    kind: Option<String>,
    version: Option<String>,
}

async fn post_import_world(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<ImportQuery>,
    req: Request,
) -> Response {
    let ct = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_lowercase();

    if ct.contains("application/json") {
        let Ok(bytes) = axum::body::to_bytes(req.into_body(), 50 * 1024 * 1024).await else {
            return (StatusCode::BAD_REQUEST, Json(json!({ "error": "Corps JSON invalide." }))).into_response();
        };
        let body: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        let src_str = body["stagedPath"]
            .as_str()
            .or_else(|| body["path"].as_str())
            .unwrap_or("");
        let src = expand_tilde(src_str);
        let name = body["name"].as_str();
        let wtype = body["type"].as_str().unwrap_or("vanilla");
        let version = body["version"].as_str().unwrap_or("1.21.1");
        return match state.minecraft.import_world_zip(&src, name, wtype, version).await {
            Ok(v) => (StatusCode::OK, Json(v)).into_response(),
            Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))).into_response(),
        };
    }

    // Multipart upload import
    use axum::extract::FromRequest;
    let Ok(mp) = Multipart::from_request(req, &state).await else {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "Upload multipart invalide." }))).into_response();
    };
    match stage_multipart(mp).await {
        Ok((src, _)) => {
            let wtype = q.kind.as_deref().unwrap_or("vanilla");
            let version = q.version.as_deref().unwrap_or("1.21.1");
            match state
                .minecraft
                .import_world_zip(&src, q.name.as_deref(), wtype, version)
                .await
            {
                Ok(v) => (StatusCode::OK, Json(v)).into_response(),
                Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))).into_response(),
            }
        }
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))).into_response(),
    }
}

// ==================== PLAYERS, TEXTURES & SKINS ====================

async fn get_players(
    State(state): State<AppState>,
    Query(q): Query<WorldIdQuery>,
) -> impl IntoResponse {
    let wid = q.world_id.unwrap_or_default();
    match state.minecraft.get_players_data(&wid).await {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))),
    }
}

#[derive(Deserialize)]
struct SearchMojangQuery {
    q: Option<String>,
    #[serde(rename = "worldId")]
    world_id: Option<String>,
}

async fn get_search_mojang(
    State(state): State<AppState>,
    Query(q): Query<SearchMojangQuery>,
) -> Json<Value> {
    let query = q.q.unwrap_or_default().trim().to_string();
    if query.is_empty() {
        return Json(json!({ "results": [], "exactFound": false }));
    }

    let mut results: Vec<Value> = Vec::new();
    let mut exact_found = false;

    // 1. Mojang exact lookup
    if query.len() >= 3 && query.len() <= 16 && query.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(4))
            .build()
            .unwrap_or_default();
        let urls = [
            format!("https://api.minecraftservices.com/minecraft/profile/lookup/name/{}", query),
            format!("https://api.mojang.com/users/profiles/minecraft/{}", query),
        ];
        for url in urls {
            if let Ok(resp) = client.get(&url).send().await {
                if resp.status().is_success() {
                    if let Ok(v) = resp.json::<Value>().await {
                        if let (Some(name), Some(raw_id)) = (v["name"].as_str(), v["id"].as_str()) {
                            let formatted_uuid = if raw_id.len() == 32 {
                                format!(
                                    "{}-{}-{}-{}-{}",
                                    &raw_id[0..8],
                                    &raw_id[8..12],
                                    &raw_id[12..16],
                                    &raw_id[16..20],
                                    &raw_id[20..32]
                                )
                            } else {
                                raw_id.to_string()
                            };
                            results.push(json!({
                                "name": name,
                                "uuid": formatted_uuid,
                                "source": "mojang",
                            }));
                            exact_found = true;
                            break;
                        }
                    }
                }
            }
        }
    }

    // 2. Local world players matching substring
    if let Some(wid) = q.world_id.as_deref() {
        if let Ok(pdata) = state.minecraft.get_players_data(wid).await {
            if let Some(arr) = pdata["players"].as_array() {
                let ql = query.to_lowercase();
                for p in arr {
                    if let Some(name) = p["name"].as_str() {
                        if name.to_lowercase().contains(&ql)
                            && !results
                                .iter()
                                .any(|r| r["name"].as_str().map(|s| s.eq_ignore_ascii_case(name)).unwrap_or(false))
                        {
                            results.push(json!({
                                "name": name,
                                "uuid": p["uuid"].as_str().unwrap_or(""),
                                "source": "local",
                            }));
                        }
                    }
                }
            }
        }
    }

    Json(json!({ "results": results, "exactFound": exact_found }))
}

async fn post_player_add(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let wid = body["worldId"].as_str().unwrap_or("");
    let list = body["list"]
        .as_str()
        .or_else(|| body["listType"].as_str())
        .unwrap_or("");
    let ident = body["name"]
        .as_str()
        .or_else(|| body["nameOrIp"].as_str())
        .or_else(|| body["identifier"].as_str())
        .unwrap_or("");
    let reason = body["reason"].as_str();
    let uuid = body["uuid"].as_str();
    match state.minecraft.add_player(wid, list, ident, reason, uuid).await {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))),
    }
}

async fn post_player_remove(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let wid = body["worldId"].as_str().unwrap_or("");
    let list = body["list"]
        .as_str()
        .or_else(|| body["listType"].as_str())
        .unwrap_or("");
    let ident = body["name"]
        .as_str()
        .or_else(|| body["identifier"].as_str())
        .or_else(|| body["nameOrIp"].as_str())
        .unwrap_or("");
    match state.minecraft.remove_player(wid, list, ident).await {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))),
    }
}

async fn post_player_kick(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let wid = body["worldId"].as_str().unwrap_or("");
    let name = body["name"].as_str().unwrap_or("");
    let reason = body["reason"].as_str();
    match state.minecraft.kick_player(wid, name, reason).await {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))),
    }
}

#[derive(Deserialize)]
struct PlayerDetailsQuery {
    #[serde(rename = "worldId")]
    world_id: Option<String>,
    player: Option<String>,
}

async fn get_player_details(
    State(state): State<AppState>,
    Query(q): Query<PlayerDetailsQuery>,
) -> impl IntoResponse {
    let wid = q.world_id.unwrap_or_default();
    let player = q.player.unwrap_or_default();
    match player_data::get_player_details(&wid, &player, &state.minecraft).await {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))),
    }
}

async fn post_player_action(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let wid = body["worldId"].as_str().unwrap_or("");
    let player = body["player"].as_str().unwrap_or("");
    let action = body["action"].as_str().unwrap_or("");
    let val = body.get("value").cloned();
    match player_data::execute_player_action(wid, player, action, val, &state.minecraft).await {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))),
    }
}

async fn post_player_delete_data(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let wid = body["worldId"].as_str().unwrap_or("");
    let player = body["player"].as_str().unwrap_or("");
    match player_data::delete_player_data(wid, player, &state.minecraft).await {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))),
    }
}

#[derive(Deserialize)]
struct ItemTexQuery {
    #[serde(rename = "worldId")]
    world_id: Option<String>,
    item: Option<String>,
    color: Option<u32>,
    face: Option<String>,
}

async fn get_item_texture(
    State(state): State<AppState>,
    Query(q): Query<ItemTexQuery>,
) -> Response {
    let Some(item) = q.item.as_deref().filter(|s| !s.trim().is_empty()) else {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "item manquant." }))).into_response();
    };
    let wid = match q.world_id.filter(|s| !s.is_empty()) {
        Some(w) => w,
        None => state.minecraft.get_state().await.active_world.unwrap_or_default(),
    };
    let wpath = if wid.is_empty() {
        None
    } else {
        state.minecraft.resolve_world_path(&wid).ok()
    };

    let png = if let Some(face) = q.face.as_deref().filter(|s| !s.is_empty()) {
        state
            .textures
            .get_block_face_texture(&wid, wpath.as_deref(), item, face)
    } else {
        state
            .textures
            .get_item_texture(&wid, wpath.as_deref(), item, q.color)
    };

    match png {
        Some(bytes) => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "image/png")
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .header(header::CACHE_CONTROL, "no-cache, no-store, must-revalidate")
            .body(Body::from(bytes))
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response()),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

#[derive(Deserialize)]
struct ArmorTexQuery {
    #[serde(rename = "worldId")]
    world_id: Option<String>,
    item: Option<String>,
    layer: Option<u8>,
    color: Option<u32>,
    #[serde(rename = "assetId")]
    asset_id: Option<String>,
}

async fn get_armor_texture(
    State(state): State<AppState>,
    Query(q): Query<ArmorTexQuery>,
) -> Response {
    let Some(item) = q.item.as_deref().filter(|s| !s.trim().is_empty()) else {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "item manquant." }))).into_response();
    };
    let wid = match q.world_id.filter(|s| !s.is_empty()) {
        Some(w) => w,
        None => state.minecraft.get_state().await.active_world.unwrap_or_default(),
    };
    let wpath = if wid.is_empty() {
        None
    } else {
        state.minecraft.resolve_world_path(&wid).ok()
    };

    match state.textures.get_armor_texture(
        &wid,
        wpath.as_deref(),
        item,
        q.layer.unwrap_or(1),
        q.color,
        q.asset_id.as_deref(),
    ) {
        Some(bytes) => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "image/png")
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .header(header::CACHE_CONTROL, "no-cache, no-store, must-revalidate")
            .body(Body::from(bytes))
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response()),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

#[derive(Deserialize)]
struct SkinQuery {
    name: Option<String>,
    uuid: Option<String>,
}

async fn get_player_skin(
    State(state): State<AppState>,
    Query(q): Query<SkinQuery>,
) -> Response {
    let name = q.name.as_deref().unwrap_or("steve");
    let bytes = state
        .textures
        .get_player_skin(name, q.uuid.as_deref(), state.minecraft.games_dir())
        .await;
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "image/png")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(header::CACHE_CONTROL, "no-cache, no-store, must-revalidate")
        .body(Body::from(bytes))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

// ==================== TUNNEL, VERSIONS, MODS, LOGS ====================

async fn post_tunnel_start(State(state): State<AppState>) -> Json<Value> {
    Json(serde_json::to_value(state.tunnel.start(None).await).unwrap_or_default())
}

async fn post_tunnel_stop(State(state): State<AppState>) -> Json<Value> {
    Json(serde_json::to_value(state.tunnel.stop().await).unwrap_or_default())
}

async fn get_tunnel_status(State(state): State<AppState>) -> Json<Value> {
    Json(serde_json::to_value(state.tunnel.get_state().await).unwrap_or_default())
}

async fn post_tunnel_restart(
    State(state): State<AppState>,
    body: Option<Json<Value>>,
) -> Json<Value> {
    let force_new = body
        .and_then(|Json(v)| v["forceNewPort"].as_bool())
        .unwrap_or(false);
    Json(serde_json::to_value(state.tunnel.restart(force_new).await).unwrap_or_default())
}

async fn get_vanilla_versions(State(state): State<AppState>) -> Json<Value> {
    let versions = state.minecraft.installers().get_vanilla_versions().await;
    Json(json!({ "versions": versions }))
}

#[derive(Deserialize)]
struct ModloaderQuery {
    loader: Option<String>,
}

async fn get_modloader_versions(
    State(state): State<AppState>,
    Query(q): Query<ModloaderQuery>,
) -> impl IntoResponse {
    let loader = q.loader.unwrap_or_else(|| "fabric".to_string());
    match state.minecraft.installers().get_modloader_versions(&loader).await {
        Ok(versions) => (StatusCode::OK, Json(json!({ "loader": loader, "versions": versions }))),
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "error": e, "versions": [] })),
        ),
    }
}

async fn post_mods_analyze(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let raw = body["sourcePath"].as_str().unwrap_or("");
    let src = expand_tilde(raw);
    let sse = state.sse_tx.clone();
    let cb = Box::new(move |pct: u32, msg: String, cur: usize, tot: usize| {
        let _ = sse.send(json!({
            "type": "mod_analyze_progress",
            "data": { "progress": pct, "msg": msg, "current": cur, "total": tot },
        }));
    });
    match mod_filter::analyze_mods(&src, Some(cb)) {
        Ok(analysis) => (
            StatusCode::OK,
            Json(json!({ "sourcePath": src.to_string_lossy(), "analysis": analysis })),
        ),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))),
    }
}

async fn post_mods_upload(
    State(state): State<AppState>,
    multipart: Multipart,
) -> impl IntoResponse {
    match stage_multipart(multipart).await {
        Ok((src, orig_name)) => {
            let sse = state.sse_tx.clone();
            let cb = Box::new(move |pct: u32, msg: String, cur: usize, tot: usize| {
                let _ = sse.send(json!({
                    "type": "mod_analyze_progress",
                    "data": { "progress": pct, "msg": msg, "current": cur, "total": tot },
                }));
            });
            match mod_filter::analyze_mods(&src, Some(cb)) {
                Ok(analysis) => (
                    StatusCode::OK,
                    Json(json!({
                        "uploadedFile": src.to_string_lossy(),
                        "originalFilename": orig_name,
                        "analysis": analysis,
                    })),
                ),
                Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))),
            }
        }
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))),
    }
}

async fn post_classify_drop(Json(body): Json<Value>) -> Json<Value> {
    let paths: Vec<String> = body["paths"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();

    let mut is_mods = false;
    let mut is_world = false;

    for raw in &paths {
        let p = expand_tilde(raw);
        let lower = raw.to_lowercase();
        if lower.ends_with(".jar") || lower.ends_with(".mrpack") {
            is_mods = true;
            continue;
        }
        if p.is_dir() {
            if p.join("level.dat").exists()
                || p.join("server.properties").exists()
                || p.join("region").is_dir()
                || p.join("world").join("level.dat").exists()
            {
                is_world = true;
            } else if p.join("mods").is_dir()
                || fs::read_dir(&p)
                    .map(|rd| {
                        rd.flatten().any(|e| {
                            e.path()
                                .extension()
                                .map(|x| x.eq_ignore_ascii_case("jar"))
                                .unwrap_or(false)
                        })
                    })
                    .unwrap_or(false)
            {
                is_mods = true;
            } else {
                is_world = true;
            }
            continue;
        }
        if lower.ends_with(".zip") && p.is_file() {
            if let Ok(file) = fs::File::open(&p) {
                if let Ok(mut archive) = zip::ZipArchive::new(file) {
                    let mut has_level_dat = false;
                    let mut has_mod_files = false;
                    for i in 0..archive.len().min(300) {
                        if let Ok(entry) = archive.by_index(i) {
                            let n = entry.name().to_lowercase();
                            if n == "level.dat" || n.ends_with("/level.dat") {
                                has_level_dat = true;
                                break;
                            }
                            if n.ends_with(".jar")
                                || n == "manifest.json"
                                || n == "modrinth.index.json"
                            {
                                has_mod_files = true;
                            }
                        }
                    }
                    if has_level_dat {
                        is_world = true;
                    } else if has_mod_files {
                        is_mods = true;
                    } else {
                        is_world = true;
                    }
                }
            }
        }
    }

    let kind = if is_mods && !is_world { "mods" } else { "world" };
    Json(json!({ "kind": kind, "paths": paths }))
}

async fn post_mods_analyze_local(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let mut paths: Vec<PathBuf> = Vec::new();
    if let Some(arr) = body["paths"].as_array() {
        for v in arr {
            if let Some(s) = v.as_str() {
                paths.push(expand_tilde(s));
            }
        }
    } else if let Some(p) = body["path"].as_str() {
        paths.push(expand_tilde(p));
    }
    if paths.is_empty() {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "Aucun chemin fourni." })));
    }

    let (target, orig_name) = if paths.len() == 1 {
        let p = paths[0].clone();
        let n = p
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default();
        (p, n)
    } else {
        let staging = std::env::temp_dir().join(format!("mc_local_mods_{}", chrono::Utc::now().timestamp_millis()));
        let mods_dir = staging.join("mods");
        let _ = fs::create_dir_all(&mods_dir);
        for p in &paths {
            if p.is_file() {
                if let Some(n) = p.file_name() {
                    let _ = fs::copy(p, mods_dir.join(n));
                }
            }
        }
        (staging, format!("{} fichier(s)", paths.len()))
    };

    let sse = state.sse_tx.clone();
    let cb = Box::new(move |pct: u32, msg: String, cur: usize, tot: usize| {
        let _ = sse.send(json!({
            "type": "mod_analyze_progress",
            "data": { "progress": pct, "msg": msg, "current": cur, "total": tot },
        }));
    });
    match mod_filter::analyze_mods(&target, Some(cb)) {
        Ok(analysis) => (
            StatusCode::OK,
            Json(json!({
                "uploadedFile": target.to_string_lossy(),
                "originalFilename": orig_name,
                "analysis": analysis,
            })),
        ),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))),
    }
}

async fn get_logs(
    State(state): State<AppState>,
    Query(q): Query<WorldIdQuery>,
) -> Json<Value> {
    let logs = state.minecraft.get_world_logs(q.world_id.as_deref()).await;
    Json(json!({ "logs": logs, "worldId": q.world_id }))
}

async fn post_logs_clear(
    State(state): State<AppState>,
    body: Option<Json<Value>>,
) -> Json<Value> {
    let wid = body.and_then(|Json(v)| v["worldId"].as_str().map(|s| s.to_string()));
    state.minecraft.clear_logs(wid.as_deref()).await;
    Json(json!({ "success": true, "worldId": wid }))
}

// ==================== STATIC FILES & 404 FALLBACK ====================

fn mime_for_path(p: &Path) -> &'static str {
    match p.extension().and_then(|s| s.to_str()).unwrap_or("").to_lowercase().as_str() {
        "html" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" => "text/javascript; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        _ => "application/octet-stream",
    }
}

type StaticFileCacheEntry = (Option<std::time::SystemTime>, u64, axum::body::Bytes);

fn static_file_cache() -> &'static std::sync::RwLock<std::collections::HashMap<PathBuf, StaticFileCacheEntry>> {
    static CACHE: std::sync::OnceLock<std::sync::RwLock<std::collections::HashMap<PathBuf, StaticFileCacheEntry>>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::RwLock::new(std::collections::HashMap::new()))
}

async fn fallback_handler(State(state): State<AppState>, req: Request) -> Response {
    let pathname = req.uri().path();
    if pathname.starts_with("/api/") {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("Route API introuvable: {}", pathname) })),
        )
            .into_response();
    }

    let rel = pathname.trim_start_matches('/');
    let rel_path = if rel.is_empty() { "index.html" } else { rel };
    if rel_path.contains("..") || rel_path.contains('\\') || rel_path.contains('\0') {
        return (StatusCode::FORBIDDEN, "Accès refusé").into_response();
    }
    let mut candidate = state.public_dir.join(rel_path);
    if candidate.is_dir() {
        candidate = candidate.join("index.html");
    }

    let meta = match tokio::fs::metadata(&candidate).await {
        Ok(m) if m.is_file() => m,
        _ => return (StatusCode::NOT_FOUND, "404 Non trouvé").into_response(),
    };
    let mtime = meta.modified().ok();
    let flen = meta.len();

    // Fast path: zero-copy Bytes clone from RAM cache when (mtime, len) matches
    if let Ok(guard) = static_file_cache().read() {
        if let Some((cached_mtime, cached_len, cached_bytes)) = guard.get(&candidate) {
            if *cached_mtime == mtime && *cached_len == flen {
                return Response::builder()
                    .status(StatusCode::OK)
                    .header(header::CONTENT_TYPE, mime_for_path(&candidate))
                    .header(header::CACHE_CONTROL, "no-cache, no-store, must-revalidate")
                    .header(header::PRAGMA, "no-cache")
                    .header(header::EXPIRES, "0")
                    .body(Body::from(cached_bytes.clone()))
                    .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
            }
        }
    }

    // Cache miss: verify canonical path safety, read asynchronously, and cache (<= 2 MiB)
    let Ok(canon_root) = state.public_dir.canonicalize() else {
        return (StatusCode::NOT_FOUND, "404 Non trouvé").into_response();
    };
    let Ok(canon_file) = candidate.canonicalize() else {
        return (StatusCode::NOT_FOUND, "404 Non trouvé").into_response();
    };
    if !canon_file.starts_with(&canon_root) {
        return (StatusCode::FORBIDDEN, "Accès refusé").into_response();
    }

    match tokio::fs::read(&canon_file).await {
        Ok(raw) => {
            let is_html = canon_file
                .extension()
                .and_then(|s| s.to_str())
                .map(|s| s.eq_ignore_ascii_case("html"))
                .unwrap_or(false);
            let bytes = if is_html {
                let html = String::from_utf8_lossy(&raw).replace("__APP_VERSION__", APP_VERSION);
                let replaced = if html.contains("<body>") {
                    html.replacen("<body>", &format!("<body data-app-version=\"{}\">", APP_VERSION), 1)
                } else {
                    html.replacen("<body ", &format!("<body data-app-version=\"{}\" ", APP_VERSION), 1)
                };
                axum::body::Bytes::from(replaced.into_bytes())
            } else {
                axum::body::Bytes::from(raw)
            };
            if flen <= 2 * 1024 * 1024 {
                if let Ok(mut guard) = static_file_cache().write() {
                    if guard.len() >= 64 {
                        guard.clear();
                    }
                    guard.insert(candidate.clone(), (mtime, flen, bytes.clone()));
                }
            }
            Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, mime_for_path(&canon_file))
                .header(header::CACHE_CONTROL, "no-cache, no-store, must-revalidate")
                .header(header::PRAGMA, "no-cache")
                .header(header::EXPIRES, "0")
                .body(Body::from(bytes))
                .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
        }
        Err(_) => (StatusCode::NOT_FOUND, "404 Non trouvé").into_response(),
    }
}
