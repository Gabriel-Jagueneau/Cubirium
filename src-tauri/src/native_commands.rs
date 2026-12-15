use crate::services::config::{app_support_dir, legacy_app_support_dir};
use crate::AppState;
use serde::Deserialize;
use std::fs;
use std::path::PathBuf;
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UninstallOptions {
    #[serde(default)]
    pub delete_data: bool,
    #[serde(default)]
    pub delete_worlds: bool,
    #[serde(default)]
    pub delete_backups: bool,
    #[serde(default)]
    pub delete_settings: bool,
}

#[tauri::command]
pub async fn open_in_file_manager(app: AppHandle, path: String) -> Result<(), String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("Chemin vide.".to_string());
    }
    let p = PathBuf::from(trimmed);
    if p.is_file() {
        app.opener()
            .reveal_item_in_dir(&p)
            .map_err(|e| e.to_string())
    } else {
        app.opener()
            .open_path(trimmed, None::<&str>)
            .map_err(|e| e.to_string())
    }
}

#[tauri::command]
pub async fn choose_folder(app: AppHandle) -> Result<Option<String>, String> {
    let picked = app
        .dialog()
        .file()
        .set_title("Sélectionnez le dossier de téléchargement")
        .blocking_pick_folder();
    Ok(picked.and_then(|fp| fp.into_path().ok().map(|p| p.to_string_lossy().to_string())))
}

#[tauri::command]
pub async fn choose_import_path(app: AppHandle) -> Result<Option<String>, String> {
    let picked = app
        .dialog()
        .file()
        .set_title("Sélectionnez une archive .zip de monde")
        .add_filter("Archive monde", &["zip"])
        .blocking_pick_file();
    Ok(picked.and_then(|fp| fp.into_path().ok().map(|p| p.to_string_lossy().to_string())))
}

#[tauri::command]
pub async fn choose_mods_paths(app: AppHandle) -> Result<Vec<String>, String> {
    let picked = app
        .dialog()
        .file()
        .set_title("Sélectionnez des fichiers .jar, .zip ou .mrpack")
        .add_filter("Mods & Modpacks", &["jar", "zip", "mrpack"])
        .blocking_pick_files();
    let paths = picked
        .unwrap_or_default()
        .into_iter()
        .filter_map(|fp| fp.into_path().ok().map(|p| p.to_string_lossy().to_string()))
        .collect();
    Ok(paths)
}

#[tauri::command]
pub async fn open_external_url(app: AppHandle, url: String) -> Result<(), String> {
    let trimmed = url.trim();
    if !(trimmed.starts_with("http://") || trimmed.starts_with("https://"))
        || trimmed.contains('\r')
        || trimmed.contains('\n')
        || trimmed.contains('\0')
    {
        return Err("URL externe invalide.".to_string());
    }
    app.opener()
        .open_url(trimmed, None::<&str>)
        .map_err(|e| e.to_string())
}

pub fn set_main_floating_backdrop(app: &AppHandle, active: bool) {
    if let Some(main_win) = app.get_webview_window("main") {
        let js = if active {
            "document.body && document.body.classList.add('has-floating-focus');"
        } else {
            "document.body && document.body.classList.remove('has-floating-focus');"
        };
        let _ = main_win.eval(js);
    }
}

pub fn show_about_window_internal(app: &AppHandle) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window("about") {
        let _ = existing.center();
        let _ = existing.show();
        let _ = existing.set_focus();
        set_main_floating_backdrop(app, true);
        return Ok(());
    }

    let url = WebviewUrl::External(
        "http://127.0.0.1:4567/?view=about"
            .parse()
            .map_err(|e: url::ParseError| e.to_string())?,
    );

    let builder = WebviewWindowBuilder::new(app, "about", url)
        .title("À propos de Cubirium")
        .inner_size(520.0, 520.0)
        .resizable(false)
        .decorations(false)
        .transparent(true)
        .shadow(true)
        .center();

    let win = builder.build().map_err(|e| e.to_string())?;
    let _ = win.show();
    let _ = win.set_focus();
    set_main_floating_backdrop(app, true);
    Ok(())
}

pub fn hide_about_window_internal(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("about") {
        let _ = win.hide();
    }
    set_main_floating_backdrop(app, false);
    if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.set_focus();
    }
}

#[tauri::command]
pub async fn open_about_window(app: AppHandle) -> Result<(), String> {
    show_about_window_internal(&app)
}

#[tauri::command]
pub async fn close_about_window(app: AppHandle) -> Result<(), String> {
    hide_about_window_internal(&app);
    Ok(())
}

#[tauri::command]
pub async fn start_about_drag(app: AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("about") {
        let _ = win.start_dragging();
    }
    Ok(())
}

pub fn show_welcome_window_internal(app: &AppHandle) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window("welcome") {
        let _ = existing.center();
        let _ = existing.show();
        let _ = existing.set_focus();
        set_main_floating_backdrop(app, true);
        return Ok(());
    }

    let url = WebviewUrl::External(
        "http://127.0.0.1:4567/?view=welcome"
            .parse()
            .map_err(|e: url::ParseError| e.to_string())?,
    );

    let builder = WebviewWindowBuilder::new(app, "welcome", url)
        .title("Bienvenue sur Cubirium")
        .inner_size(820.0, 620.0)
        .resizable(false)
        .decorations(false)
        .transparent(true)
        .shadow(true)
        .center();

    let win = builder.build().map_err(|e| e.to_string())?;
    let _ = win.show();
    let _ = win.set_focus();
    set_main_floating_backdrop(app, true);
    Ok(())
}

pub fn finish_welcome_and_show_main(app: &AppHandle, start_walkthrough: bool) {
    set_main_floating_backdrop(app, false);
    if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.unminimize();
        let _ = main_win.show();
        let _ = main_win.set_focus();
    }
    if let Some(win) = app.get_webview_window("welcome") {
        let _ = win.destroy();
    }
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(320)).await;
        if let Some(main_win) = handle.get_webview_window("main") {
            let js = if start_walkthrough {
                "window.onWelcomeWindowClosed && window.onWelcomeWindowClosed(true);"
            } else {
                "window.onWelcomeWindowClosed && window.onWelcomeWindowClosed(false);"
            };
            let _ = main_win.eval(js);
        }
    });
}

#[tauri::command]
pub async fn open_welcome_window(app: AppHandle) -> Result<(), String> {
    show_welcome_window_internal(&app)
}

#[tauri::command]
pub async fn close_welcome_window(
    app: AppHandle,
    start_walkthrough: Option<bool>,
) -> Result<(), String> {
    finish_welcome_and_show_main(&app, start_walkthrough.unwrap_or(false));
    Ok(())
}

#[tauri::command]
pub async fn start_welcome_drag(app: AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("welcome") {
        let _ = win.start_dragging();
    }
    Ok(())
}

#[tauri::command]
pub async fn terminate_app(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let _ = state.minecraft.stop_world(false, None).await;
    let _ = state.tunnel.stop().await;
    app.exit(0);
    Ok(())
}

#[tauri::command]
pub async fn uninstall_app(
    app: AppHandle,
    state: State<'_, AppState>,
    options: Option<UninstallOptions>,
) -> Result<(), String> {
    let opts = options.unwrap_or_default();
    let _ = state.minecraft.stop_world(true, None).await;
    let _ = state.tunnel.stop().await;

    let support = app_support_dir();
    let legacy = legacy_app_support_dir();
    let delete_all = opts.delete_data || (opts.delete_worlds && opts.delete_backups && opts.delete_settings);

    if delete_all {
        let _ = fs::remove_dir_all(&support);
        let _ = fs::remove_dir_all(&legacy);
    } else {
        if opts.delete_worlds {
            let _ = fs::remove_dir_all(support.join("games"));
            let _ = fs::remove_dir_all(legacy.join("games"));
        }
        if opts.delete_backups {
            let _ = fs::remove_dir_all(support.join("world-backups"));
            let _ = fs::remove_dir_all(support.join("backups"));
            let _ = fs::remove_dir_all(legacy.join("backups"));
        }
        if opts.delete_settings {
            let _ = fs::remove_file(support.join("app-settings.json"));
            let _ = fs::remove_file(legacy.join("app-settings.json"));
        }
    }

    #[cfg(target_os = "macos")]
    {
        if let Some(home) = dirs::home_dir() {
            for link in [
                "Desktop/Cubirium.app",
                "Desktop/Cubirium",
                "Desktop/Minecraft Server Manager.app",
                "Desktop/Minecraft Server Manager",
            ] {
                let _ = fs::remove_file(home.join(link));
            }
        }
        let _ = fs::remove_dir_all("/Applications/Cubirium.app");
    }

    app.exit(0);
    Ok(())
}
