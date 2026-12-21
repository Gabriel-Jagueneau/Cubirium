pub mod api;
pub mod native_commands;
pub mod services;

use crate::services::config::resolve_public_dir;
use crate::services::installers::InstallerService;
use crate::services::minecraft::MinecraftService;
use crate::services::mod_texture::ModTextureService;
use crate::services::tunnel::TunnelService;
use serde_json::Value;
use std::path::PathBuf;
use std::sync::Arc;
#[cfg(target_os = "macos")]
use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
use tauri::{Manager, WindowEvent};
use tokio::sync::{broadcast, RwLock};

#[derive(Clone)]
pub struct AppState {
    pub minecraft: Arc<MinecraftService>,
    pub tunnel: Arc<TunnelService>,
    pub textures: Arc<ModTextureService>,
    pub sse_tx: broadcast::Sender<Value>,
    pub public_dir: PathBuf,
    pub app_handle: Option<tauri::AppHandle>,
    pub uninstall_progress: Arc<RwLock<native_commands::UninstallProgress>>,
    pub update_progress: Arc<RwLock<native_commands::UpdateProgress>>,
}

impl AppState {
    pub fn new(public_dir: PathBuf) -> Self {
        Self::with_handle(public_dir, None)
    }

    pub fn with_handle(public_dir: PathBuf, app_handle: Option<tauri::AppHandle>) -> Self {
        let (sse_tx, _) = broadcast::channel::<Value>(512);
        let tunnel = Arc::new(TunnelService::new(sse_tx.clone()));
        let installers = Arc::new(InstallerService::new());
        let minecraft = Arc::new(MinecraftService::new(
            sse_tx.clone(),
            Arc::clone(&tunnel),
            installers,
        ));
        let textures = Arc::new(ModTextureService::new(public_dir.clone()));

        Self {
            minecraft,
            tunnel,
            textures,
            sse_tx,
            public_dir,
            app_handle,
            uninstall_progress: Arc::new(RwLock::new(native_commands::UninstallProgress::default())),
            update_progress: Arc::new(RwLock::new(native_commands::UpdateProgress::default())),
        }
    }
}

#[cfg(target_os = "macos")]
fn restore_macos_bundle_dock_icon() {
    use std::ffi::{c_char, c_void};
    extern "C" {
        fn objc_getClass(name: *const c_char) -> *mut c_void;
        fn sel_registerName(name: *const c_char) -> *mut c_void;
        fn objc_msgSend();
    }
    unsafe {
        let cls = objc_getClass(c"NSApplication".as_ptr());
        if cls.is_null() {
            return;
        }
        let shared_sel = sel_registerName(c"sharedApplication".as_ptr());
        let set_icon_sel = sel_registerName(c"setApplicationIconImage:".as_ptr());
        let msg_shared: extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void =
            std::mem::transmute(objc_msgSend as *const ());
        let msg_set_icon: extern "C" fn(*mut c_void, *mut c_void, *mut c_void) =
            std::mem::transmute(objc_msgSend as *const ());
        let ns_app = msg_shared(cls, shared_sel);
        if !ns_app.is_null() {
            msg_set_icon(ns_app, set_icon_sel, std::ptr::null_mut());
        }
    }
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .setup(|app| {
            let res_dir = app.path().resource_dir().ok();
            let public_dir = resolve_public_dir(res_dir.as_deref());
            let app_state = AppState::with_handle(public_dir, Some(app.handle().clone()));
            app.manage(app_state.clone());

            #[cfg(target_os = "macos")]
            {
                restore_macos_bundle_dock_icon();
                let icon_handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                    let _ = icon_handle.run_on_main_thread(|| {
                        restore_macos_bundle_dock_icon();
                    });
                });
            }

            // Start embedded Axum HTTP + SSE server on 127.0.0.1:4567
            let router = api::build_router(app_state.clone());

            // Enregistrer le raccourci global natif de l'overlay Joueurs en jeu
            let init_cfg = services::config::get_settings();
            if let Err(e) = native_commands::register_overlay_shortcut(
                app.handle(),
                &init_cfg.overlay_shortcut,
                init_cfg.overlay_enabled,
            ) {
                eprintln!("[Cubirium] Raccourci overlay non enregistré: {}", e);
            }

            // Nettoyer d'éventuelles configurations temporaires Cubirium restées dans le Launcher Minecraft
            tauri::async_runtime::spawn_blocking(
                services::minecraft_client::cleanup_temporary_launcher_profiles,
            );

            // Watcher zéro-CPU sur le bus SSE : ferme immédiatement l'overlay Joueurs si l'hôte quitte son monde ou arrête le serveur
            let overlay_watch_handle = app.handle().clone();
            let mut overlay_rx = app_state.sse_tx.subscribe();
            tauri::async_runtime::spawn(async move {
                while let Ok(ev) = overlay_rx.recv().await {
                    let ev_type = ev["type"].as_str().unwrap_or("");
                    if ev_type != "status" && ev_type != "players" {
                        continue;
                    }
                    let is_visible = overlay_watch_handle
                        .get_webview_window("players-overlay")
                        .and_then(|w| w.is_visible().ok())
                        .unwrap_or(false);
                    if !is_visible {
                        continue;
                    }
                    let st = overlay_watch_handle.state::<AppState>();
                    let mc = st.minecraft.get_state().await;
                    let still_in_own_world = mc.status == "RUNNING"
                        && mc.active_world.is_some()
                        && services::minecraft_client::is_host_in_players_list(&mc.players);
                    if !still_in_own_world {
                        let h = overlay_watch_handle.clone();
                        let _ = overlay_watch_handle.run_on_main_thread(move || {
                            native_commands::hide_players_overlay_internal(&h);
                        });
                    }
                }
            });

            let welcome_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                match tokio::net::TcpListener::bind("127.0.0.1:4567").await {
                    Ok(listener) => {
                        let serve_task = tokio::spawn(async move {
                            let _ = axum::serve(listener, router).await;
                        });
                        // Le serveur HTTP local est déjà en écoute : naviguer main depuis splash.html évite tout écran d'erreur Windows WebView2
                        tokio::time::sleep(std::time::Duration::from_millis(60)).await;
                        let need_welcome = api::is_welcome_needed();
                        let h_ui = welcome_handle.clone();
                        let _ = welcome_handle.run_on_main_thread(move || {
                            if let Some(m) = h_ui.get_webview_window("main") {
                                if let Ok(target_url) = "http://127.0.0.1:4567/".parse::<tauri::Url>() {
                                    let _ = m.navigate(target_url);
                                }
                            }
                            if need_welcome {
                                if let Err(e) = native_commands::show_welcome_window_internal(&h_ui) {
                                    eprintln!("[Cubirium] Erreur ouverture fenêtre welcome: {}", e);
                                    if let Some(m) = h_ui.get_webview_window("main") {
                                        let _ = m.show();
                                        let _ = m.set_focus();
                                    }
                                }
                            } else if let Some(m) = h_ui.get_webview_window("main") {
                                let _ = m.show();
                                let _ = m.set_focus();
                            }
                        });
                        let _ = serve_task.await;
                    }
                    Err(e) => {
                        eprintln!("[Cubirium] Port 127.0.0.1:4567 déjà utilisé ou indisponible: {}", e);
                        let h_ui = welcome_handle.clone();
                        let _ = welcome_handle.run_on_main_thread(move || {
                            if let Some(m) = h_ui.get_webview_window("main") {
                                if let Ok(target_url) = "http://127.0.0.1:4567/".parse::<tauri::Url>() {
                                    let _ = m.navigate(target_url);
                                }
                                let _ = m.show();
                                let _ = m.set_focus();
                            }
                        });
                    }
                }
            });

            #[cfg(target_os = "windows")]
            if let Some(main_win) = app.get_webview_window("main") {
                let _ = main_win.set_decorations(false);
                let _ = main_win.set_shadow(true);
            }

            // Native menu bar (macOS only — avoids white Win32 menu bar inside window on Windows)
            #[cfg(target_os = "macos")]
            {
                let about_item = MenuItemBuilder::with_id("about", "À propos de Cubirium").build(app)?;
                let settings_item = MenuItemBuilder::with_id("settings", "Paramètres")
                    .accelerator("CmdOrCtrl+,")
                    .build(app)?;
                let reload_item = MenuItemBuilder::with_id("reload", "Recharger")
                    .accelerator("CmdOrCtrl+R")
                    .build(app)?;
                let quit_item = MenuItemBuilder::with_id("quit", "Quitter Cubirium")
                    .accelerator("CmdOrCtrl+Q")
                    .build(app)?;

                let app_submenu = SubmenuBuilder::new(app, "Cubirium")
                    .item(&about_item)
                    .separator()
                    .item(&settings_item)
                    .item(&reload_item)
                    .separator()
                    .item(&quit_item)
                    .build()?;

                let edit_submenu = SubmenuBuilder::new(app, "Édition")
                    .item(&PredefinedMenuItem::undo(app, None)?)
                    .item(&PredefinedMenuItem::redo(app, None)?)
                    .separator()
                    .item(&PredefinedMenuItem::cut(app, None)?)
                    .item(&PredefinedMenuItem::copy(app, None)?)
                    .item(&PredefinedMenuItem::paste(app, None)?)
                    .item(&PredefinedMenuItem::select_all(app, None)?)
                    .build()?;

                let menu = MenuBuilder::new(app)
                    .item(&app_submenu)
                    .item(&edit_submenu)
                    .build()?;
                app.set_menu(menu)?;

                app.on_menu_event(|app_handle, event| match event.id().as_ref() {
                    "about" => {
                        let _ = native_commands::show_about_window_internal(app_handle);
                    }
                    "settings" => {
                        if let Some(w) = app_handle.get_webview_window("main") {
                            let _ = w.eval("window.openGlobalSettings && window.openGlobalSettings();");
                        }
                    }
                    "reload" => {
                        if let Some(w) = app_handle.get_webview_window("main") {
                            let _ = w.eval("window.location.reload();");
                        }
                        if let Some(aw) = app_handle.get_webview_window("about") {
                            let _ = aw.eval("window.location.reload();");
                        }
                    }
                    "quit" => {
                        let st = app_handle.state::<AppState>().inner().clone();
                        let handle = app_handle.clone();
                        if let Some(m) = app_handle.get_webview_window("main") {
                            let _ = m.hide();
                        }
                        tauri::async_runtime::spawn(async move {
                            let _ = tokio::time::timeout(
                                std::time::Duration::from_secs(12),
                                async {
                                    let _ = st.minecraft.stop_world(false, None).await;
                                    let _ = st.tunnel.stop().await;
                                    let _ = tokio::task::spawn_blocking(
                                        services::minecraft_client::cleanup_temporary_launcher_profiles,
                                    )
                                    .await;
                                },
                            )
                            .await;
                            handle.exit(0);
                        });
                    }
                    _ => {}
                });
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            match event {
                WindowEvent::DragDrop(dd_event) => {
                    if window.label() == "main" {
                        use tauri::DragDropEvent;
                        if let Some(wv) = window.app_handle().get_webview_window("main") {
                            match dd_event {
                                DragDropEvent::Enter { .. } | DragDropEvent::Over { .. } => {
                                    let _ = wv.eval("window.onNativeDragEnter && window.onNativeDragEnter();");
                                }
                                DragDropEvent::Leave => {
                                    let _ = wv.eval("window.onNativeDragLeave && window.onNativeDragLeave();");
                                }
                                DragDropEvent::Drop { paths, .. } => {
                                    let str_paths: Vec<String> = paths
                                        .iter()
                                        .map(|p| p.to_string_lossy().to_string())
                                        .collect();
                                    if let Ok(json_str) = serde_json::to_string(&str_paths) {
                                        let js = format!(
                                            "window.onNativeFilesDropped && window.onNativeFilesDropped({});",
                                            json_str
                                        );
                                        let _ = wv.eval(&js);
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                }
                WindowEvent::Focused(focused) => {
                    let lbl = window.label();
                    if lbl == "about" || lbl == "welcome" {
                        if *focused {
                            native_commands::set_main_floating_backdrop(window.app_handle(), true);
                        }
                    } else if lbl == "main" && *focused {
                        native_commands::set_main_floating_backdrop(window.app_handle(), false);
                    }
                }
                WindowEvent::CloseRequested { api, .. } => {
                    if window.label() == "about" {
                        api.prevent_close();
                        let _ = window.hide();
                        native_commands::set_main_floating_backdrop(window.app_handle(), false);
                    } else if window.label() == "players-overlay" {
                        api.prevent_close();
                        let _ = window.hide();
                    } else if window.label() == "uninstall" {
                        api.prevent_close();
                    } else if window.label() == "welcome" {
                        native_commands::set_main_floating_backdrop(window.app_handle(), false);
                        if let Some(main_win) = window.app_handle().get_webview_window("main") {
                            let _ = main_win.show();
                            let _ = main_win.set_focus();
                        }
                    } else if window.label() == "main" {
                        let st = window.app_handle().state::<AppState>().inner().clone();
                        let handle = window.app_handle().clone();
                        api.prevent_close();
                        let _ = window.hide();
                        tauri::async_runtime::spawn(async move {
                            let _ = tokio::time::timeout(
                                std::time::Duration::from_secs(12),
                                async {
                                    let _ = st.minecraft.stop_world(false, None).await;
                                    let _ = st.tunnel.stop().await;
                                    let _ = tokio::task::spawn_blocking(
                                        services::minecraft_client::cleanup_temporary_launcher_profiles,
                                    )
                                    .await;
                                },
                            )
                            .await;
                            handle.exit(0);
                        });
                    }
                }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            native_commands::open_in_file_manager,
            native_commands::choose_folder,
            native_commands::choose_import_path,
            native_commands::choose_mods_paths,
            native_commands::open_external_url,
            native_commands::open_about_window,
            native_commands::close_about_window,
            native_commands::start_about_drag,
            native_commands::open_welcome_window,
            native_commands::close_welcome_window,
            native_commands::start_welcome_drag,
            native_commands::close_players_overlay,
            native_commands::start_players_overlay_drag,
            native_commands::terminate_app,
            native_commands::uninstall_app,
        ])
        .run(tauri::generate_context!())
        .expect("Erreur lors du démarrage de Cubirium");
}
