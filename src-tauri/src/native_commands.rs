use crate::services::config::{self, app_support_dir, legacy_app_support_dir};
use crate::services::minecraft_client;
use crate::AppState;
use serde::Deserialize;
use std::fs;
use std::path::PathBuf;
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};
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
        .shadow(true)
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
