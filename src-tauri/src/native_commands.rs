use crate::services::config::{self, app_support_dir, legacy_app_support_dir};
use crate::services::minecraft_client;
use crate::AppState;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::fs;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};
use tauri_plugin_opener::OpenerExt;

#[derive(Debug, Default, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UninstallOptions {
    #[serde(default)]
    pub delete_all: bool,
    #[serde(default)]
    pub delete_data: bool,
    #[serde(default)]
    pub delete_worlds: bool,
    #[serde(default)]
    pub delete_backups: bool,
    #[serde(default)]
    pub delete_settings: bool,
    #[serde(default)]
    pub delete_caches: bool,
    #[serde(default)]
    pub keep_domain: bool,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgress {
    pub active: bool,
    pub percent: u8,
    pub stage: String,
    pub message: String,
    pub done: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UninstallStepState {
    pub id: String,
    pub label: String,
    pub status: String, // "pending" | "active" | "done" | "error"
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UninstallProgress {
    pub active: bool,
    pub percent: u8,
    pub title: String,
    pub detail: String,
    pub done: bool,
    pub error: Option<String>,
    pub steps: Vec<UninstallStepState>,
}

impl Default for UninstallProgress {
    fn default() -> Self {
        Self {
            active: false,
            percent: 0,
            title: "Préparation de la désinstallation...".to_string(),
            detail: "Fermeture de Cubirium en cours".to_string(),
            done: false,
            error: None,
            steps: vec![
                UninstallStepState {
                    id: "services".to_string(),
                    label: "Arrêt des serveurs et du tunnel".to_string(),
                    status: "pending".to_string(),
                },
                UninstallStepState {
                    id: "data".to_string(),
                    label: "Suppression des données sélectionnées".to_string(),
                    status: "pending".to_string(),
                },
                UninstallStepState {
                    id: "system".to_string(),
                    label: "Nettoyage des caches, raccourcis et profils".to_string(),
                    status: "pending".to_string(),
                },
                UninstallStepState {
                    id: "app".to_string(),
                    label: "Désinstallation système de l'application".to_string(),
                    status: "pending".to_string(),
                },
            ],
        }
    }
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

#[cfg(target_os = "macos")]
async fn pick_macos_open_panel(
    app: &AppHandle,
    title: &str,
    allow_multiple: bool,
    allow_files: bool,
    allow_dirs: bool,
    extensions: &[&str],
) -> Vec<String> {
    let (tx, rx) = tokio::sync::oneshot::channel::<Vec<String>>();
    let title_owned = title.to_string();
    let exts_owned: Vec<String> = extensions.iter().map(|s| s.to_string()).collect();

    let scheduled = app.run_on_main_thread(move || {
        use std::ffi::{c_char, c_void, CStr, CString};
        extern "C" {
            fn objc_getClass(name: *const c_char) -> *mut c_void;
            fn sel_registerName(name: *const c_char) -> *mut c_void;
            fn objc_msgSend();
        }
        unsafe {
            let panel_cls = objc_getClass(c"NSOpenPanel".as_ptr());
            let str_cls = objc_getClass(c"NSString".as_ptr());
            let arr_cls = objc_getClass(c"NSMutableArray".as_ptr());
            if panel_cls.is_null() || str_cls.is_null() {
                let _ = tx.send(Vec::new());
                return;
            }

            let open_panel_sel = sel_registerName(c"openPanel".as_ptr());
            let set_title_sel = sel_registerName(c"setTitle:".as_ptr());
            let set_files_sel = sel_registerName(c"setCanChooseFiles:".as_ptr());
            let set_dirs_sel = sel_registerName(c"setCanChooseDirectories:".as_ptr());
            let set_multi_sel = sel_registerName(c"setAllowsMultipleSelection:".as_ptr());
            let set_allowed_types_sel = sel_registerName(c"setAllowedFileTypes:".as_ptr());
            let run_modal_sel = sel_registerName(c"runModal".as_ptr());
            let urls_sel = sel_registerName(c"URLs".as_ptr());
            let count_sel = sel_registerName(c"count".as_ptr());
            let obj_at_sel = sel_registerName(c"objectAtIndex:".as_ptr());
            let path_sel = sel_registerName(c"path".as_ptr());
            let utf8_sel = sel_registerName(c"UTF8String".as_ptr());
            let str_with_utf8_sel = sel_registerName(c"stringWithUTF8String:".as_ptr());
            let arr_sel = sel_registerName(c"array".as_ptr());
            let add_obj_sel = sel_registerName(c"addObject:".as_ptr());

            let msg_0: extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void =
                std::mem::transmute(objc_msgSend as *const ());
            let msg_1_ptr: extern "C" fn(*mut c_void, *mut c_void, *mut c_void) =
                std::mem::transmute(objc_msgSend as *const ());
            let msg_1_ptr_ret: extern "C" fn(*mut c_void, *mut c_void, *const c_char) -> *mut c_void =
                std::mem::transmute(objc_msgSend as *const ());
            let msg_1_bool: extern "C" fn(*mut c_void, *mut c_void, i8) =
                std::mem::transmute(objc_msgSend as *const ());
            let msg_modal: extern "C" fn(*mut c_void, *mut c_void) -> isize =
                std::mem::transmute(objc_msgSend as *const ());
            let msg_usize: extern "C" fn(*mut c_void, *mut c_void) -> usize =
                std::mem::transmute(objc_msgSend as *const ());
            let msg_idx: extern "C" fn(*mut c_void, *mut c_void, usize) -> *mut c_void =
                std::mem::transmute(objc_msgSend as *const ());
            let msg_cstr: extern "C" fn(*mut c_void, *mut c_void) -> *const c_char =
                std::mem::transmute(objc_msgSend as *const ());

            let panel = msg_0(panel_cls, open_panel_sel);
            if panel.is_null() {
                let _ = tx.send(Vec::new());
                return;
            }

            if let Ok(c_title) = CString::new(title_owned) {
                let ns_title = msg_1_ptr_ret(str_cls, str_with_utf8_sel, c_title.as_ptr());
                if !ns_title.is_null() {
                    msg_1_ptr(panel, set_title_sel, ns_title);
                }
            }
            msg_1_bool(panel, set_files_sel, if allow_files { 1 } else { 0 });
            msg_1_bool(panel, set_dirs_sel, if allow_dirs { 1 } else { 0 });
            msg_1_bool(panel, set_multi_sel, if allow_multiple { 1 } else { 0 });

            if !exts_owned.is_empty() && !arr_cls.is_null() {
                let ns_arr = msg_0(arr_cls, arr_sel);
                if !ns_arr.is_null() {
                    for ext in &exts_owned {
                        if let Ok(ce) = CString::new(ext.as_str()) {
                            let ns_ext = msg_1_ptr_ret(str_cls, str_with_utf8_sel, ce.as_ptr());
                            if !ns_ext.is_null() {
                                msg_1_ptr(ns_arr, add_obj_sel, ns_ext);
                            }
                        }
                    }
                    msg_1_ptr(panel, set_allowed_types_sel, ns_arr);
                }
            }

            let resp = msg_modal(panel, run_modal_sel);
            let mut results = Vec::new();
            // NSModalResponseOK == 1
            if resp == 1 {
                let urls = msg_0(panel, urls_sel);
                if !urls.is_null() {
                    let count = msg_usize(urls, count_sel);
                    for i in 0..count {
                        let url_obj = msg_idx(urls, obj_at_sel, i);
                        if url_obj.is_null() {
                            continue;
                        }
                        let ns_path = msg_0(url_obj, path_sel);
                        if ns_path.is_null() {
                            continue;
                        }
                        let c_path = msg_cstr(ns_path, utf8_sel);
                        if !c_path.is_null() {
                            if let Ok(s) = CStr::from_ptr(c_path).to_str() {
                                results.push(s.to_string());
                            }
                        }
                    }
                }
            }
            let _ = tx.send(results);
        }
    });

    if scheduled.is_err() {
        return Vec::new();
    }
    rx.await.unwrap_or_default()
}

#[tauri::command]
pub async fn choose_import_path(app: AppHandle) -> Result<Option<String>, String> {
    #[cfg(target_os = "macos")]
    {
        let mut paths = pick_macos_open_panel(
            &app,
            "Sélectionnez un dossier de monde ou une archive .zip",
            false,
            true,
            true,
            &["zip"],
        )
        .await;
        return Ok(paths.pop());
    }
    #[cfg(not(target_os = "macos"))]
    {
        let picked = app
            .dialog()
            .file()
            .set_title("Sélectionnez une archive .zip de monde")
            .add_filter("Archive monde", &["zip"])
            .blocking_pick_file();
        Ok(picked.and_then(|fp| fp.into_path().ok().map(|p| p.to_string_lossy().to_string())))
    }
}

#[tauri::command]
pub async fn choose_mods_paths(app: AppHandle) -> Result<Vec<String>, String> {
    #[cfg(target_os = "macos")]
    {
        return Ok(pick_macos_open_panel(
            &app,
            "Sélectionnez des mods (.jar, .zip, .mrpack) ou un dossier",
            true,
            true,
            true,
            &["jar", "zip", "mrpack"],
        )
        .await);
    }
    #[cfg(not(target_os = "macos"))]
    {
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

    let win = WebviewWindowBuilder::new(app, "about", url)
        .title("À propos de Cubirium")
        .inner_size(520.0, 520.0)
        .resizable(false)
        .decorations(false)
        .transparent(true)
        .shadow(cfg!(target_os = "macos"))
        .center()
        .build()
        .map_err(|e| e.to_string())?;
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
        .shadow(cfg!(target_os = "macos"))
        .center();

    let win = builder.build().map_err(|e| e.to_string())?;
    let _ = win.show();
    let _ = win.set_focus();
    set_main_floating_backdrop(app, true);
    Ok(())
}

pub fn finish_welcome_and_show_main(app: &AppHandle, start_walkthrough: bool) {
    let dir = app_support_dir();
    let _ = fs::create_dir_all(&dir);
    let _ = fs::write(dir.join(".welcome-completed"), "1");
    let _ = fs::write(dir.join(".welcome-v2-completed"), "2");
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

// ==================== OVERLAY "JOUEURS" EN JEU ====================

#[cfg(target_os = "macos")]
fn configure_macos_overlay_window(win: &tauri::WebviewWindow, bring_front: bool) {
    use std::ffi::{c_char, c_void};
    extern "C" {
        fn objc_getClass(name: *const c_char) -> *mut c_void;
        fn object_getClass(obj: *mut c_void) -> *mut c_void;
        fn object_setClass(obj: *mut c_void, cls: *mut c_void) -> *mut c_void;
        fn sel_registerName(name: *const c_char) -> *mut c_void;
        fn objc_msgSend();
    }
    if let Ok(ns_win) = win.ns_window() {
        unsafe {
            // Convertir l'instance NSWindow en NSPanel (même taille d'instance sur macOS)
            // afin qu'AppKit honore NSWindowStyleMaskNonactivatingPanel et FullScreenAuxiliary
            // au-dessus d'un Space plein écran natif (ex: Minecraft en plein écran) sans changer de bureau.
            let nspanel_cls = objc_getClass(c"NSPanel".as_ptr());
            if !nspanel_cls.is_null() && object_getClass(ns_win) != nspanel_cls {
                object_setClass(ns_win, nspanel_cls);
            }

            let style_mask_sel = sel_registerName(c"styleMask".as_ptr());
            let set_style_mask_sel = sel_registerName(c"setStyleMask:".as_ptr());
            let set_floating_sel = sel_registerName(c"setFloatingPanel:".as_ptr());
            let set_becomes_key_sel = sel_registerName(c"setBecomesKeyOnlyIfNeeded:".as_ptr());
            let set_works_modal_sel = sel_registerName(c"setWorksWhenModal:".as_ptr());
            let set_behavior_sel = sel_registerName(c"setCollectionBehavior:".as_ptr());
            let set_level_sel = sel_registerName(c"setLevel:".as_ptr());
            let set_hides_sel = sel_registerName(c"setHidesOnDeactivate:".as_ptr());
            let set_can_hide_sel = sel_registerName(c"setCanHide:".as_ptr());
            let order_front_sel = sel_registerName(c"orderFrontRegardless".as_ptr());
            let make_key_sel = sel_registerName(c"makeKeyWindow".as_ptr());

            let get_usize: extern "C" fn(*mut c_void, *mut c_void) -> usize =
                std::mem::transmute(objc_msgSend as *const ());
            let msg_usize: extern "C" fn(*mut c_void, *mut c_void, usize) =
                std::mem::transmute(objc_msgSend as *const ());
            let msg_isize: extern "C" fn(*mut c_void, *mut c_void, isize) =
                std::mem::transmute(objc_msgSend as *const ());
            let msg_bool: extern "C" fn(*mut c_void, *mut c_void, i8) =
                std::mem::transmute(objc_msgSend as *const ());
            let msg_void: extern "C" fn(*mut c_void, *mut c_void) =
                std::mem::transmute(objc_msgSend as *const ());

            // NSWindowStyleMaskNonactivatingPanel (1 << 7) : ne vole jamais l'activation de l'app ni le Space plein écran.
            // setBecomesKeyOnlyIfNeeded = NO : indispensable pour que WKWebView reçoive les clics sur les boutons !
            let cur_mask = get_usize(ns_win, style_mask_sel);
            msg_usize(ns_win, set_style_mask_sel, cur_mask | (1 << 7));
            msg_bool(ns_win, set_floating_sel, 1);
            msg_bool(ns_win, set_becomes_key_sel, 0);
            msg_bool(ns_win, set_works_modal_sel, 1);

            // MoveToActiveSpace (1 << 1) | IgnoresCycle (1 << 6) | FullScreenAuxiliary (1 << 8)
            // L'overlay s'ouvre sur le Space actif (Minecraft en plein écran) et y reste ancré quand on change de bureau.
            msg_usize(
                ns_win,
                set_behavior_sel,
                (1 << 1) | (1 << 6) | (1 << 8),
            );
            // NSScreenSaverWindowLevel (1000) — strictement au-dessus des jeux plein écran, du Dock et de la barre de menus.
            msg_isize(ns_win, set_level_sel, 1000);
            msg_bool(ns_win, set_hides_sel, 0);
            msg_bool(ns_win, set_can_hide_sel, 0);
            if bring_front {
                msg_void(ns_win, order_front_sel);
                msg_void(ns_win, make_key_sel);
            }
        }
    }
}

pub fn show_players_overlay_internal(app: &AppHandle) -> Result<(), String> {
    let pos_x = 18.0_f64;
    let pos_y = if cfg!(target_os = "macos") { 42.0_f64 } else { 36.0_f64 };

    if let Some(existing) = app.get_webview_window("players-overlay") {
        let _ = existing.set_position(tauri::Position::Logical(tauri::LogicalPosition::new(pos_x, pos_y)));
        #[cfg(target_os = "macos")]
        {
            configure_macos_overlay_window(&existing, true);
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = existing.set_always_on_top(true);
            let _ = existing.set_visible_on_all_workspaces(true);
            let _ = existing.show();
            let _ = existing.set_focus();
        }
        let _ = existing.eval("window.refreshPlayersOverlay && window.refreshPlayersOverlay();");
        return Ok(());
    }

    let url = WebviewUrl::External(
        "http://127.0.0.1:4567/?view=players-overlay"
            .parse()
            .map_err(|e: url::ParseError| e.to_string())?,
    );

    let builder = WebviewWindowBuilder::new(app, "players-overlay", url)
        .title("Cubirium Joueurs")
        .inner_size(360.0, 440.0)
        .position(pos_x, pos_y)
        .resizable(false)
        .decorations(false)
        .transparent(true)
        .focused(false)
        .skip_taskbar(true)
        .shadow(cfg!(target_os = "macos"))
        .visible(false);

    #[cfg(not(target_os = "macos"))]
    let builder = builder
        .always_on_top(true)
        .visible_on_all_workspaces(true);

    let win = builder.build().map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    {
        configure_macos_overlay_window(&win, true);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = win.show();
        let _ = win.set_focus();
    }
    Ok(())
}

pub fn hide_players_overlay_internal(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("players-overlay") {
        let _ = win.hide();
    }
}

/// Bascule l'overlay "Joueurs" uniquement si l'utilisateur hôte est actuellement connecté
/// dans le monde qu'il héberge (0% CPU : utilise directement l'état live du serveur).
pub fn toggle_players_overlay_if_in_world(app: &AppHandle) {
    let cfg = config::get_settings();
    if !cfg.overlay_enabled {
        hide_players_overlay_internal(app);
        return;
    }

    // Si déjà visible, fermer immédiatement
    if let Some(win) = app.get_webview_window("players-overlay") {
        if win.is_visible().unwrap_or(false) {
            let _ = win.hide();
            return;
        }
    }

    // Sinon vérifier de façon asynchrone que l'hôte est bien connecté dans son propre monde
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let st = handle.state::<AppState>();
        let mc = st.minecraft.get_state().await;
        let in_own_world = mc.status == "RUNNING"
            && mc.active_world.is_some()
            && minecraft_client::is_host_in_players_list(&mc.players);
        if in_own_world {
            let h2 = handle.clone();
            let _ = handle.run_on_main_thread(move || {
                let _ = show_players_overlay_internal(&h2);
            });
        }
    });
}

/// Enregistre (ou met à jour) le raccourci clavier global natif pour l'overlay Joueurs.
pub fn register_overlay_shortcut(app: &AppHandle, shortcut_str: &str, enabled: bool) -> Result<(), String> {
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();
    if !enabled {
        return Ok(());
    }
    let trimmed = shortcut_str.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let parsed: Shortcut = trimmed
        .parse()
        .map_err(|e| format!("Raccourci clavier invalide (« {} ») : {:?}", trimmed, e))?;
    gs.on_shortcut(parsed, |app_handle, _shortcut, event| {
        if event.state() == ShortcutState::Pressed {
            toggle_players_overlay_if_in_world(app_handle);
        }
    })
    .map_err(|e| format!("Impossible d'enregistrer le raccourci « {} » : {}", trimmed, e))?;
    Ok(())
}

#[tauri::command]
pub async fn close_players_overlay(app: AppHandle) -> Result<(), String> {
    hide_players_overlay_internal(&app);
    Ok(())
}

#[tauri::command]
pub async fn start_players_overlay_drag(app: AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("players-overlay") {
        let _ = win.start_dragging();
    }
    Ok(())
}

#[tauri::command]
pub async fn terminate_app(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let _ = state.minecraft.stop_world(false, None).await;
    let _ = state.tunnel.stop().await;
    let _ = tokio::task::spawn_blocking(minecraft_client::cleanup_temporary_launcher_profiles).await;
    app.exit(0);
    Ok(())
}

pub fn morph_window_centered(
    app: &AppHandle,
    label: &str,
    target_w: f64,
    target_h: f64,
    duration_ms: u64,
) {
    let Some(win) = app.get_webview_window(label) else {
        return;
    };
    let scale = win.scale_factor().unwrap_or(1.0);
    let cur_size = win
        .outer_size()
        .map(|s| s.to_logical::<f64>(scale))
        .unwrap_or(tauri::LogicalSize::new(220.0, 220.0));
    let cur_pos = win
        .outer_position()
        .map(|p| p.to_logical::<f64>(scale))
        .unwrap_or(tauri::LogicalPosition::new(400.0, 300.0));

    let center_x = cur_pos.x + cur_size.width / 2.0;
    let center_y = cur_pos.y + cur_size.height / 2.0;
    let start_w = cur_size.width;
    let start_h = cur_size.height;

    if (start_w - target_w).abs() < 4.0 && (start_h - target_h).abs() < 4.0 {
        return;
    }

    let handle = app.clone();
    let lbl = label.to_string();
    if duration_ms == 0 {
        let x = center_x - target_w / 2.0;
        let y = center_y - target_h / 2.0;
        let _ = app.run_on_main_thread(move || {
            if let Some(win) = handle.get_webview_window(&lbl) {
                let _ = win.set_size(tauri::Size::Logical(tauri::LogicalSize::new(target_w, target_h)));
                let _ = win.set_position(tauri::Position::Logical(tauri::LogicalPosition::new(x, y)));
            }
        });
        return;
    }
    let dur = duration_ms.clamp(120, 480);
    tauri::async_runtime::spawn(async move {
        let steps = ((dur as f64) / 16.0).round().max(8.0) as u32;
        let step_ms = (dur as f64) / (steps as f64);
        for i in 1..=steps {
            let t = (i as f64) / (steps as f64);
            // Ease-out cubic
            let eased = 1.0 - (1.0 - t).powi(3);
            let w = start_w + (target_w - start_w) * eased;
            let h = start_h + (target_h - start_h) * eased;
            let x = center_x - w / 2.0;
            let y = center_y - h / 2.0;
            let hw = handle.clone();
            let l = lbl.clone();
            let _ = handle.run_on_main_thread(move || {
                if let Some(win) = hw.get_webview_window(&l) {
                    let _ = win.set_size(tauri::Size::Logical(tauri::LogicalSize::new(w, h)));
                    let _ = win.set_position(tauri::Position::Logical(tauri::LogicalPosition::new(x, y)));
                }
            });
            if i < steps {
                tokio::time::sleep(std::time::Duration::from_millis(step_ms.max(8.0) as u64)).await;
            }
        }
    });
}

pub fn clean_uninstall_data_dirs(support: &Path, legacy: &Path, opts: &UninstallOptions) {
    // Sauvegarder temporairement .saved-domain.json pour le préserver après suppression du dossier si demandé
    let saved_domain_bytes = if opts.keep_domain || !opts.delete_settings {
        fs::read(support.join(".saved-domain.json")).ok()
    } else {
        None
    };

    // Toujours supprimer les marqueurs d'accueil pour réafficher le panneau de bienvenue à la réinstallation
    let _ = fs::remove_file(support.join(".welcome-completed"));
    let _ = fs::remove_file(support.join(".welcome-v2-completed"));
    let _ = fs::remove_file(legacy.join(".welcome-completed"));
    let _ = fs::remove_file(legacy.join(".welcome-v2-completed"));

    let delete_all = opts.delete_all
        || opts.delete_data
        || (opts.delete_worlds && opts.delete_backups && opts.delete_settings && opts.delete_caches);

    if delete_all {
        let _ = fs::remove_dir_all(support);
        let _ = fs::remove_dir_all(legacy);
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
            let _ = fs::remove_file(support.join("minecraft-accounts.json"));
            let _ = fs::remove_file(legacy.join("app-settings.json"));
        }
        if opts.delete_caches {
            let _ = fs::remove_dir_all(support.join("cache"));
            let _ = fs::remove_dir_all(support.join("logs"));
            let _ = fs::remove_dir_all(support.join("runtime"));
            let _ = fs::remove_dir_all(support.join("mc-instances"));
            let _ = fs::remove_dir_all(legacy.join("cache"));
            let _ = fs::remove_dir_all(legacy.join("logs"));
        }
    }

    if let Some(bytes) = saved_domain_bytes {
        let _ = fs::create_dir_all(support);
        let _ = fs::write(support.join(".saved-domain.json"), bytes);
    }
}

pub fn show_uninstall_window_internal(app: &AppHandle) -> Result<(), String> {
    // Fermer/masquer toutes les autres fenêtres pour n'afficher que la fenêtre autonome de désinstallation
    for lbl in ["main", "about", "welcome", "players-overlay"] {
        if let Some(w) = app.get_webview_window(lbl) {
            let _ = w.hide();
        }
    }

    if let Some(existing) = app.get_webview_window("uninstall") {
        let _ = existing.center();
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(());
    }

    let url = WebviewUrl::External(
        "http://127.0.0.1:4567/?view=uninstall"
            .parse()
            .map_err(|e: url::ParseError| e.to_string())?,
    );

    let win = WebviewWindowBuilder::new(app, "uninstall", url)
        .title("Désinstallation de Cubirium")
        .inner_size(580.0, 520.0)
        .resizable(false)
        .decorations(false)
        .transparent(true)
        .shadow(cfg!(target_os = "macos"))
        .always_on_top(true)
        .center()
        .build()
        .map_err(|e| e.to_string())?;

    let _ = win.show();
    let _ = win.set_focus();
    Ok(())
}

async fn emit_uninstall_progress(
    state: &AppState,
    percent: u8,
    title: &str,
    detail: &str,
    step_statuses: [(&str, &str); 4],
    done: bool,
    error: Option<String>,
) {
    let snapshot = {
        let mut prog = state.uninstall_progress.write().await;
        prog.active = true;
        prog.percent = percent;
        prog.title = title.to_string();
        prog.detail = detail.to_string();
        prog.done = done;
        prog.error = error;
        for (id, st) in step_statuses {
            if let Some(step) = prog.steps.iter_mut().find(|s| s.id == id) {
                step.status = st.to_string();
            }
        }
        prog.clone()
    };
    let _ = state.sse_tx.send(json!({
        "type": "uninstall_progress",
        "progress": snapshot,
    }));
}

pub async fn start_uninstall_pipeline(state: AppState, opts: UninstallOptions) -> Result<(), String> {
    {
        let mut prog = state.uninstall_progress.write().await;
        if prog.active {
            return Ok(());
        }
        *prog = UninstallProgress::default();
        prog.active = true;
        prog.percent = 6;
        prog.title = "Désinstallation de Cubirium".to_string();
        prog.detail = "Fermeture de l'application principale...".to_string();
        if let Some(s) = prog.steps.first_mut() {
            s.status = "active".to_string();
        }
    }

    // Masquer la fenêtre principale et ouvrir immédiatement la fenêtre autonome de désinstallation
    if let Some(ref handle) = state.app_handle {
        let h = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            let _ = show_uninstall_window_internal(&h);
        });
    }

    tokio::spawn(async move {
        // Laisser la fenêtre autonome s'afficher proprement avant d'avancer
        tokio::time::sleep(std::time::Duration::from_millis(650)).await;

        // Étape 1 : Arrêt des serveurs, tunnel et profils temporaires Launcher
        let t1 = std::time::Instant::now();
        emit_uninstall_progress(
            &state,
            18,
            "Arrêt des services en cours...",
            "Fermeture propre du serveur Minecraft et du tunnel réseau",
            [
                ("services", "active"),
                ("data", "pending"),
                ("system", "pending"),
                ("app", "pending"),
            ],
            false,
            None,
        )
        .await;

        let _ = state.minecraft.stop_world(true, None).await;
        let keep_days = if opts.keep_domain { 30 } else { 0 };
        let _ = state.tunnel.release_subdomain(keep_days).await;
        let _ = state.tunnel.stop().await;
        let _ = tokio::task::spawn_blocking(minecraft_client::cleanup_temporary_launcher_profiles).await;
        if let Some(rem) = std::time::Duration::from_millis(950).checked_sub(t1.elapsed()) {
            tokio::time::sleep(rem).await;
        }

        // Étape 2 : Suppression des données sélectionnées
        let t2 = std::time::Instant::now();
        emit_uninstall_progress(
            &state,
            44,
            "Suppression des données...",
            "Nettoyage des fichiers et dossiers sélectionnés",
            [
                ("services", "done"),
                ("data", "active"),
                ("system", "pending"),
                ("app", "pending"),
            ],
            false,
            None,
        )
        .await;

        let opts_for_data = opts.clone();
        let _ = tokio::task::spawn_blocking(move || {
            let support = app_support_dir();
            let legacy = legacy_app_support_dir();
            clean_uninstall_data_dirs(&support, &legacy, &opts_for_data);
        })
        .await;
        if let Some(rem) = std::time::Duration::from_millis(1100).checked_sub(t2.elapsed()) {
            tokio::time::sleep(rem).await;
        }

        // Étape 3 : Nettoyage des caches système et raccourcis
        let t3 = std::time::Instant::now();
        emit_uninstall_progress(
            &state,
            70,
            "Nettoyage du système...",
            "Suppression des caches, préférences et raccourcis",
            [
                ("services", "done"),
                ("data", "done"),
                ("system", "active"),
                ("app", "pending"),
            ],
            false,
            None,
        )
        .await;

        let clean_caches = opts.delete_all
            || opts.delete_data
            || opts.delete_caches
            || (opts.delete_worlds && opts.delete_backups && opts.delete_settings);

        let _ = tokio::task::spawn_blocking(move || {
            #[cfg(target_os = "macos")]
            cleanup_macos_shortcuts_and_caches(clean_caches);
            #[cfg(target_os = "windows")]
            cleanup_windows_shortcuts_and_caches(clean_caches);
        })
        .await;
        if let Some(rem) = std::time::Duration::from_millis(950).checked_sub(t3.elapsed()) {
            tokio::time::sleep(rem).await;
        }

        // Étape 4 : Préparation et lancement de la désinstallation système du binaire
        emit_uninstall_progress(
            &state,
            90,
            "Désinstallation de l'application...",
            "Suppression du programme via les outils système",
            [
                ("services", "done"),
                ("data", "done"),
                ("system", "done"),
                ("app", "active"),
            ],
            false,
            None,
        )
        .await;

        tokio::time::sleep(std::time::Duration::from_millis(950)).await;

        emit_uninstall_progress(
            &state,
            100,
            "Cubirium a été désinstallé",
            "Toutes les opérations sont terminées. Fermeture...",
            [
                ("services", "done"),
                ("data", "done"),
                ("system", "done"),
                ("app", "done"),
            ],
            true,
            None,
        )
        .await;

        // Laisser l'utilisateur voir clairement la confirmation 100 % avant disparition
        tokio::time::sleep(std::time::Duration::from_millis(1600)).await;

        // Lancer le nettoyage post-fermeture du binaire / bundle / registre système
        #[cfg(target_os = "macos")]
        spawn_macos_post_exit_removal();

        #[cfg(target_os = "windows")]
        spawn_windows_post_exit_uninstaller(clean_caches);

        if let Some(ref handle) = state.app_handle {
            let h = handle.clone();
            let _ = handle.run_on_main_thread(move || {
                if let Some(w) = h.get_webview_window("uninstall") {
                    let _ = w.hide();
                }
            });
            tokio::time::sleep(std::time::Duration::from_millis(120)).await;
            handle.exit(0);
        }
    });

    Ok(())
}

#[tauri::command]
pub async fn uninstall_app(
    _app: AppHandle,
    state: State<'_, AppState>,
    options: Option<UninstallOptions>,
) -> Result<(), String> {
    start_uninstall_pipeline(state.inner().clone(), options.unwrap_or_default()).await
}

#[cfg(target_os = "macos")]
fn cleanup_macos_shortcuts_and_caches(clean_caches: bool) {
    if let Some(home) = dirs::home_dir() {
        for link in [
            "Desktop/Cubirium.app",
            "Desktop/Cubirium",
            "Desktop/Minecraft Server Manager.app",
            "Desktop/Minecraft Server Manager",
        ] {
            let _ = fs::remove_file(home.join(link));
        }

        if clean_caches {
            for rel in [
                "Library/WebKit/fr.gabriel.cubirium",
                "Library/WebKit/com.gabriel.cubirium",
                "Library/WebKit/Cubirium",
                "Library/Caches/fr.gabriel.cubirium",
                "Library/Caches/com.gabriel.cubirium",
                "Library/Saved Application State/fr.gabriel.cubirium.savedState",
                "Library/Saved Application State/com.gabriel.cubirium.savedState",
                "Library/Preferences/fr.gabriel.cubirium.plist",
                "Library/Preferences/com.gabriel.cubirium.plist",
                "Library/WebKit/com.gabriel.minecraftservermanager",
                "Library/Caches/com.gabriel.minecraftservermanager",
            ] {
                let p = home.join(rel);
                if p.is_dir() {
                    let _ = fs::remove_dir_all(&p);
                } else {
                    let _ = fs::remove_file(&p);
                }
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn spawn_macos_post_exit_removal() {
    let pid = std::process::id();

    // Détecter le bundle .app en cours d'exécution en plus de /Applications/Cubirium.app
    let mut bundles: Vec<String> = vec!["/Applications/Cubirium.app".to_string()];
    if let Ok(exe) = std::env::current_exe() {
        let mut cur = exe.as_path();
        while let Some(parent) = cur.parent() {
            if parent.extension().and_then(|e| e.to_str()) == Some("app") {
                let s = parent.to_string_lossy().to_string();
                if !bundles.contains(&s) {
                    bundles.push(s);
                }
                break;
            }
            cur = parent;
        }
    }

    let lsregister = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
    let mut script = format!(
        "for _i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do kill -0 {} 2>/dev/null || break; sleep 0.2; done\n",
        pid
    );
    for bundle in &bundles {
        let escaped = bundle.replace('\'', "'\\''");
        script.push_str(&format!(
            "if [ -e '{b}' ]; then\n  '{ls}' -u '{b}' 2>/dev/null || true\n  rm -rf '{b}' 2>/dev/null || osascript -e 'tell application \"Finder\" to delete POSIX file \"{b}\"' 2>/dev/null || true\nfi\n",
            b = escaped,
            ls = lsregister
        ));
    }
    script.push_str(
        "pkgutil --forget com.gabriel.cubirium 2>/dev/null || true\n\
         pkgutil --forget fr.gabriel.cubirium 2>/dev/null || true\n",
    );

    let _ = std::process::Command::new("/bin/sh")
        .args(["-c", &script])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn();
}

#[cfg(target_os = "windows")]
fn cleanup_windows_shortcuts_and_caches(clean_caches: bool) {
    if let Some(desktop) = dirs::desktop_dir() {
        for lnk in ["Cubirium.lnk", "Minecraft Server Manager.lnk"] {
            let _ = fs::remove_file(desktop.join(lnk));
        }
    }
    if let Ok(appdata) = std::env::var("APPDATA") {
        let sm = PathBuf::from(&appdata).join(r"Microsoft\Windows\Start Menu\Programs");
        let _ = fs::remove_dir_all(sm.join("Cubirium"));
        let _ = fs::remove_file(sm.join("Cubirium.lnk"));
        let _ = fs::remove_dir_all(sm.join("Minecraft Server Manager"));
    }
    if clean_caches {
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            let base = PathBuf::from(&local);
            let _ = fs::remove_dir_all(base.join("MinecraftServerManager"));
        }
    }
}

#[cfg(target_os = "windows")]
fn spawn_windows_post_exit_uninstaller(clean_caches: bool) {
    use std::os::windows::process::CommandExt;

    let pid = std::process::id();
    let mut uninstaller_candidates: Vec<PathBuf> = Vec::new();

    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            uninstaller_candidates.push(dir.join("uninstall.exe"));
            uninstaller_candidates.push(dir.join("Uninstall.exe"));
        }
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        let base = PathBuf::from(&local);
        uninstaller_candidates.push(base.join("Cubirium").join("uninstall.exe"));
        uninstaller_candidates.push(base.join("Cubirium").join("Uninstall.exe"));
        uninstaller_candidates.push(base.join("Programs").join("Cubirium").join("uninstall.exe"));
    }
    uninstaller_candidates.push(PathBuf::from(r"C:\Program Files\Cubirium\uninstall.exe"));

    let found_uninstaller = uninstaller_candidates
        .into_iter()
        .find(|p| p.exists())
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();

    let uninst_escaped = found_uninstaller.replace('\'', "''");
    let clean_caches_ps = if clean_caches { "$true" } else { "$false" };

    // Script PowerShell détaché : attend la fermeture de Cubirium.exe,
    // exécute le désinstalleur NSIS officiel (/S), puis nettoie toute clé de registre
    // Uninstall orpheline, raccourci, cache WebView2 et dossier d'installation.
    let ps_script = format!(
        r#"
$ErrorActionPreference = 'SilentlyContinue'
try {{ Wait-Process -Id {pid} -Timeout 10 -ErrorAction SilentlyContinue }} catch {{}}
Start-Sleep -Milliseconds 600

$uninst = '{uninst}'
$regRoots = @(
  'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
  'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
  'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'
)
$matchedKeys = @()
foreach ($root in $regRoots) {{
  if (Test-Path $root) {{
    Get-ChildItem -Path $root -ErrorAction SilentlyContinue | ForEach-Object {{
      $props = Get-ItemProperty -Path $_.PSPath -ErrorAction SilentlyContinue
      if ($props.DisplayName -eq 'Cubirium' -or $props.DisplayName -eq 'Minecraft Server Manager' -or $_.PSChildName -in @('Cubirium', 'fr.gabriel.cubirium', 'MinecraftServerManager')) {{
        $matchedKeys += $_.PSPath
        if ((-not $uninst -or -not (Test-Path $uninst)) -and $props.UninstallString) {{
          $cleaned = $props.UninstallString.Trim('"').Split('"')[0].Trim()
          if (Test-Path $cleaned) {{
            $uninst = $cleaned
          }}
        }}
      }}
    }}
  }}
}}

if ($uninst -and (Test-Path $uninst)) {{
  try {{
    Start-Process -FilePath $uninst -ArgumentList '/S' -Wait -WindowStyle Hidden
  }} catch {{}}
  Start-Sleep -Milliseconds 500
}}

foreach ($rk in $matchedKeys) {{
  if (Test-Path $rk) {{ Remove-Item -Path $rk -Recurse -Force }}
}}

$desktop = [Environment]::GetFolderPath('Desktop')
foreach ($lnk in @('Cubirium.lnk', 'Minecraft Server Manager.lnk')) {{
  $p = Join-Path $desktop $lnk
  if (Test-Path $p) {{ Remove-Item -Path $p -Force }}
}}

$startMenu = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'
foreach ($sm in @('Cubirium', 'Cubirium.lnk', 'Minecraft Server Manager')) {{
  $p = Join-Path $startMenu $sm
  if (Test-Path $p) {{ Remove-Item -Path $p -Recurse -Force }}
}}

if ({clean_caches}) {{
  foreach ($d in @(
    (Join-Path $env:LOCALAPPDATA 'fr.gabriel.cubirium'),
    (Join-Path $env:LOCALAPPDATA 'com.gabriel.cubirium'),
    (Join-Path $env:LOCALAPPDATA 'MinecraftServerManager')
  )) {{
    if (Test-Path $d) {{ Remove-Item -Path $d -Recurse -Force }}
  }}
}}

$installDir = Join-Path $env:LOCALAPPDATA 'Cubirium'
if (Test-Path $installDir) {{
  Remove-Item -Path $installDir -Recurse -Force
}}
"#,
        pid = pid,
        uninst = uninst_escaped,
        clean_caches = clean_caches_ps
    );

    let _ = std::process::Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            &ps_script,
        ])
        .creation_flags(0x08000000)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selective_uninstall_preserves_unchecked_data_and_clears_welcome_markers() {
        let base = std::env::temp_dir().join(format!("cubirium_uninstall_sel_{}", uuid::Uuid::new_v4()));
        let support = base.join("Cubirium");
        let legacy = base.join("MinecraftServerManager");
        fs::create_dir_all(support.join("games/w1")).unwrap();
        fs::create_dir_all(support.join("world-backups")).unwrap();
        fs::create_dir_all(support.join("cache")).unwrap();
        fs::write(support.join("app-settings.json"), "{}").unwrap();
        fs::write(support.join(".welcome-completed"), "1").unwrap();
        fs::write(support.join(".welcome-v2-completed"), "2").unwrap();
        fs::create_dir_all(&legacy).unwrap();

        let opts = UninstallOptions {
            delete_worlds: true,
            delete_backups: false,
            delete_settings: false,
            delete_caches: false,
            delete_all: false,
            delete_data: false,
            keep_domain: false,
        };
        clean_uninstall_data_dirs(&support, &legacy, &opts);

        assert!(!support.join("games").exists(), "games should be deleted");
        assert!(support.join("world-backups").exists(), "backups must be preserved");
        assert!(support.join("app-settings.json").exists(), "settings must be preserved");
        assert!(support.join("cache").exists(), "cache must be preserved");
        assert!(!support.join(".welcome-completed").exists(), "welcome marker must be removed");
        assert!(!support.join(".welcome-v2-completed").exists(), "welcome v2 marker must be removed");

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn full_uninstall_removes_support_and_legacy_dirs() {
        let base = std::env::temp_dir().join(format!("cubirium_uninstall_all_{}", uuid::Uuid::new_v4()));
        let support = base.join("Cubirium");
        let legacy = base.join("MinecraftServerManager");
        fs::create_dir_all(support.join("games/w1")).unwrap();
        fs::create_dir_all(legacy.join("games/w0")).unwrap();

        let opts = UninstallOptions {
            delete_all: true,
            ..Default::default()
        };
        clean_uninstall_data_dirs(&support, &legacy, &opts);

        assert!(!support.exists());
        assert!(!legacy.exists());
        let _ = fs::remove_dir_all(&base);
    }
}
