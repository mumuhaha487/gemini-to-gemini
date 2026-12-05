pub mod bridge_worker;
pub mod config;
pub mod crypto;
pub mod dpapi;
pub mod executor;

use bridge_worker::{
    send_heartbeat_once, spawn_bridge_worker, sync_config_to_server, sync_pause_to_server,
    BridgeWorkerState, WorkerStatusSnapshot,
};
use config::{
    default_config_path, load_config, normalize_server_url, sanitize_workspace_dir, save_config,
    DesktopConfig, PermissionMode, PublicConfigDto,
};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Arc;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::WebviewBuilder;
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, State, WebviewUrl, WindowEvent};
use tauri_plugin_dialog::DialogExt;
use tokio::sync::{Mutex, Notify};
use url::Url;

const TOPBAR_HEIGHT_PX: f64 = 44.0;
const MAIN_TRAY_ID: &str = "gemini-main-tray";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DesktopAppSnapshot {
    pub config: PublicConfigDto,
    pub configured: bool,
    pub drawer_open: bool,
    pub worker: WorkerStatusSnapshot,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SaveSettingsPayload {
    pub server_url: Option<String>,
    pub host_id: Option<String>,
    pub host_secret_plaintext: Option<String>,
    pub host_secret_salt: Option<String>,
    pub device_name: Option<String>,
    pub workspace_dir: Option<String>,
    pub permission_mode: Option<String>,
    pub transport_mode: Option<String>,
}

pub struct AppState {
    pub config: Arc<Mutex<DesktopConfig>>,
    pub worker: Arc<Mutex<BridgeWorkerState>>,
    pub reload_notify: Arc<Notify>,
    pub config_path: PathBuf,
    pub drawer_open: Arc<Mutex<bool>>,
    pub mounted_origin: Arc<Mutex<String>>,
}

impl AppState {
    pub async fn snapshot(&self) -> DesktopAppSnapshot {
        let cfg = self.config.lock().await.clone();
        let wk = self.worker.lock().await.snapshot(cfg.paused);
        let drawer = *self.drawer_open.lock().await;
        DesktopAppSnapshot {
            configured: cfg.has_server_url(),
            config: PublicConfigDto::from(&cfg),
            drawer_open: drawer,
            worker: wk,
        }
    }
}

async fn emit_snapshot(app: &AppHandle, state: &AppState) {
    let snap = state.snapshot().await;
    if let Some(tray) = app.tray_by_id(MAIN_TRAY_ID) {
        let tip = if snap.config.paused {
            "Gemini Desktop · 本机桥接已暂停"
        } else if snap.worker.connected {
            "Gemini Desktop · 本机桥接在线运行中"
        } else if snap.config.has_host_secret {
            "Gemini Desktop · 本机桥接重连中"
        } else {
            "Gemini Desktop · 未绑定本机桥接"
        };
        let _ = tray.set_tooltip(Some(tip));
    }
    let _ = app.emit_to("shell", "desktop:state", &snap);
}

fn layout_webviews(app: &AppHandle, configured: bool, drawer_open: bool) {
    let Some(main_win) = app.get_window("main") else {
        return;
    };
    let Ok(phys) = main_win.inner_size() else {
        return;
    };
    let scale = main_win.scale_factor().unwrap_or(1.0).max(0.5);
    let total_w = (phys.width as f64 / scale).max(360.0);
    let total_h = (phys.height as f64 / scale).max(260.0);

    if let Some(shell_wv) = app.get_webview("shell") {
        let _ = shell_wv.set_position(LogicalPosition::new(0.0, 0.0));
        let _ = shell_wv.set_size(LogicalSize::new(total_w, total_h));
    }

    if let Some(gem_wv) = app.get_webview("gemini") {
        if !configured || drawer_open {
            let _ = gem_wv.hide();
        } else {
            let _ = gem_wv.set_position(LogicalPosition::new(0.0, TOPBAR_HEIGHT_PX));
            let _ = gem_wv.set_size(LogicalSize::new(total_w, (total_h - TOPBAR_HEIGHT_PX).max(160.0)));
            let _ = gem_wv.show();
        }
    }
}

async fn ensure_remote_webview(app: &AppHandle, state: &AppState, force_nav: bool) -> Result<(), String> {
    let cfg = state.config.lock().await.clone();
    let drawer = *state.drawer_open.lock().await;
    if !cfg.has_server_url() {
        layout_webviews(app, false, drawer);
        return Ok(());
    }
    let url = Url::parse(&cfg.server_url).map_err(|e| format!("服务器地址无效: {e}"))?;
    let mut prev_origin = state.mounted_origin.lock().await;

    if let Some(existing) = app.get_webview("gemini") {
        if force_nav || *prev_origin != cfg.server_url {
            existing.navigate(url).map_err(|e| format!("跳转服务器失败: {e}"))?;
            *prev_origin = cfg.server_url.clone();
        }
        drop(prev_origin);
        layout_webviews(app, true, drawer);
        return Ok(());
    }

    let main_win = app.get_window("main").ok_or_else(|| "主窗口未就绪".to_string())?;
    let phys = main_win.inner_size().map_err(|e| e.to_string())?;
    let scale = main_win.scale_factor().unwrap_or(1.0).max(0.5);
    let total_w = (phys.width as f64 / scale).max(360.0);
    let total_h = (phys.height as f64 / scale).max(260.0);

    let builder = WebviewBuilder::new("gemini", WebviewUrl::External(url)).auto_resize();
    let _child = main_win
        .add_child(
            builder,
            LogicalPosition::new(0.0, TOPBAR_HEIGHT_PX),
            LogicalSize::new(total_w, (total_h - TOPBAR_HEIGHT_PX).max(160.0)),
        )
        .map_err(|e| format!("创建远程工作台 WebView 失败: {e}"))?;
    *prev_origin = cfg.server_url.clone();
    drop(prev_origin);
    layout_webviews(app, true, drawer);
    Ok(())
}

#[tauri::command]
async fn get_desktop_state(state: State<'_, AppState>) -> Result<DesktopAppSnapshot, String> {
    Ok(state.snapshot().await)
}

#[tauri::command]
async fn set_drawer_open(
    app: AppHandle,
    state: State<'_, AppState>,
    open: bool,
) -> Result<DesktopAppSnapshot, String> {
    {
        let mut d = state.drawer_open.lock().await;
        *d = open;
    }
    let configured = state.config.lock().await.has_server_url();
    layout_webviews(&app, configured, open);
    let snap = state.snapshot().await;
    let _ = app.emit_to("shell", "desktop:state", &snap);
    Ok(snap)
}

#[tauri::command]
async fn save_desktop_settings(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: SaveSettingsPayload,
) -> Result<DesktopAppSnapshot, String> {
    let mut url_changed = false;
    {
        let mut cfg = state.config.lock().await;
        if let Some(raw_url) = payload.server_url {
            let norm = normalize_server_url(&raw_url)?;
            if cfg.server_url != norm {
                cfg.server_url = norm;
                url_changed = true;
            }
        }
        if let Some(hid) = payload.host_id {
            cfg.host_id = hid.trim().to_string();
        }
        if let Some(plain_secret) = payload.host_secret_plaintext {
            if !plain_secret.trim().is_empty() {
                cfg.set_host_secret_plaintext(plain_secret.trim())?;
            }
        }
        if let Some(salt) = payload.host_secret_salt {
            if !salt.trim().is_empty() {
                cfg.host_secret_salt = salt.trim().to_string();
            }
        }
        if let Some(dev) = payload.device_name {
            if !dev.trim().is_empty() {
                cfg.device_name = dev.trim().to_string();
            }
        }
        if let Some(ws) = payload.workspace_dir {
            cfg.workspace_dir = sanitize_workspace_dir(&ws);
        }
        if let Some(pm) = payload.permission_mode {
            cfg.permission_mode = PermissionMode::from_wire(&pm);
        }
        if let Some(tm) = payload.transport_mode {
            cfg.transport_mode = if tm.eq_ignore_ascii_case("wss") {
                "wss".to_string()
            } else {
                "http_poll".to_string()
            };
        }
        save_config(&state.config_path, &cfg)?;
    }

    // Wake parked 25s long-poll immediately so new server_url / host_id / secret takes effect cleanly!
    state.reload_notify.notify_waiters();

    // Push updated device/workspace/permission config to Master (best-effort; poll will also reconcile)
    let cfg_for_sync = state.config.lock().await.clone();
    if cfg_for_sync.has_server_url() && cfg_for_sync.has_host_credentials() {
        let _ = sync_config_to_server(&cfg_for_sync).await;
    }

    if url_changed {
        ensure_remote_webview(&app, &state, true).await?;
    } else {
        ensure_remote_webview(&app, &state, false).await?;
    }
    emit_snapshot(&app, &state).await;
    Ok(state.snapshot().await)
}

#[tauri::command]
async fn pick_workspace_dir(app: AppHandle) -> Result<Option<String>, String> {
    let picked = tokio::task::spawn_blocking(move || app.dialog().file().blocking_pick_folder())
        .await
        .map_err(|e| format!("打开目录选择框失败: {e}"))?;
    Ok(picked.and_then(|fp| fp.into_path().ok()).map(|p| p.to_string_lossy().to_string()))
}

#[tauri::command]
async fn toggle_bridge_pause(
    app: AppHandle,
    state: State<'_, AppState>,
    paused: bool,
) -> Result<DesktopAppSnapshot, String> {
    let cfg_clone = {
        let mut cfg = state.config.lock().await;
        cfg.paused = paused;
        save_config(&state.config_path, &cfg)?;
        cfg.clone()
    };
    let _ = sync_pause_to_server(&cfg_clone, paused).await;
    state.reload_notify.notify_waiters();
    emit_snapshot(&app, &state).await;
    Ok(state.snapshot().await)
}

#[tauri::command]
async fn test_bridge_heartbeat(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let cfg = state.config.lock().await.clone();
    match send_heartbeat_once(&cfg).await {
        Ok(_) => {
            {
                let mut w = state.worker.lock().await;
                w.connected = true;
                w.last_error.clear();
                w.push_log("heartbeat", "heartbeat", "ok", "手动心跳探测成功", 0);
            }
            emit_snapshot(&app, &state).await;
            Ok("连接成功：Master 已收到本机在线心跳".to_string())
        }
        Err(err) => {
            {
                let mut w = state.worker.lock().await;
                w.connected = false;
                w.last_error = err.clone();
                w.push_log("heartbeat", "heartbeat", "error", &err, 0);
            }
            emit_snapshot(&app, &state).await;
            Err(err)
        }
    }
}

#[tauri::command]
async fn navigate_remote_path(
    app: AppHandle,
    state: State<'_, AppState>,
    hash_path: String,
) -> Result<(), String> {
    let base = state.config.lock().await.server_url.clone();
    if base.is_empty() {
        return Err("请先设置服务器地址".to_string());
    }
    {
        let mut d = state.drawer_open.lock().await;
        *d = false;
    }
    let full = format!("{}/{}", base.trim_end_matches('/'), hash_path.trim_start_matches('/'));
    let parsed = Url::parse(&full).map_err(|e| e.to_string())?;
    ensure_remote_webview(&app, &state, false).await?;
    if let Some(gem) = app.get_webview("gemini") {
        let _ = gem.navigate(parsed);
    }
    layout_webviews(&app, true, false);
    emit_snapshot(&app, &state).await;
    Ok(())
}

#[cfg(windows)]
fn acquire_single_instance_guard() -> Option<isize> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    const ERROR_ALREADY_EXISTS: u32 = 183;
    const SW_RESTORE: i32 = 9;
    #[link(name = "kernel32")]
    extern "system" {
        fn CreateMutexW(attrs: *mut std::ffi::c_void, initial_owner: i32, name: *const u16) -> isize;
        fn GetLastError() -> u32;
        fn CloseHandle(h: isize) -> i32;
    }
    #[link(name = "user32")]
    extern "system" {
        fn FindWindowW(class_name: *const u16, window_name: *const u16) -> isize;
        fn ShowWindow(hwnd: isize, cmd_show: i32) -> i32;
        fn SetForegroundWindow(hwnd: isize) -> i32;
    }
    let mutex_name: Vec<u16> = OsStr::new("Local\\GeminiDesktopSingleInstanceMutex_v1")
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let handle = unsafe { CreateMutexW(std::ptr::null_mut(), 0, mutex_name.as_ptr()) };
    if handle != 0 && unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
        unsafe { CloseHandle(handle) };
        let title: Vec<u16> = OsStr::new("Gemini Desktop")
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let hwnd = unsafe { FindWindowW(std::ptr::null(), title.as_ptr()) };
        if hwnd != 0 {
            unsafe {
                ShowWindow(hwnd, SW_RESTORE);
                SetForegroundWindow(hwnd);
            }
        }
        return None;
    }
    Some(handle)
}

pub fn run() {
    #[cfg(windows)]
    let _single_instance_handle = match acquire_single_instance_guard() {
        Some(h) => h,
        None => return,
    };

    let config_path = default_config_path();
    let initial_cfg = load_config(&config_path);
    let initially_configured = initial_cfg.has_server_url();

    let state = AppState {
        config: Arc::new(Mutex::new(initial_cfg)),
        worker: Arc::new(Mutex::new(BridgeWorkerState::default())),
        reload_notify: Arc::new(Notify::new()),
        config_path,
        drawer_open: Arc::new(Mutex::new(!initially_configured)),
        mounted_origin: Arc::new(Mutex::new(String::new())),
    };

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(state)
        .invoke_handler(tauri::generate_handler![
            get_desktop_state,
            set_drawer_open,
            save_desktop_settings,
            toggle_bridge_pause,
            test_bridge_heartbeat,
            navigate_remote_path,
            pick_workspace_dir,
        ])
        .setup(|app| {
            let main_win = tauri::window::WindowBuilder::new(app, "main")
                .title("Gemini Desktop")
                .inner_size(1280.0, 840.0)
                .min_inner_size(860.0, 560.0)
                .build()?;

            let phys = main_win.inner_size()?;
            let scale = main_win.scale_factor().unwrap_or(1.0).max(0.5);
            let w = (phys.width as f64 / scale).max(360.0);
            let h = (phys.height as f64 / scale).max(260.0);

            let shell_builder =
                WebviewBuilder::new("shell", WebviewUrl::App("index.html".into())).auto_resize();
            main_win.add_child(
                shell_builder,
                LogicalPosition::new(0.0, 0.0),
                LogicalSize::new(w, h),
            )?;

            // Build System Tray with one-click Pause / Resume / Show / Quit
            let open_item = MenuItem::with_id(app, "tray_open", "打开 Gemini 主界面", true, None::<&str>)?;
            let pause_item = MenuItem::with_id(app, "tray_pause", "一键暂停本地桥接", true, None::<&str>)?;
            let resume_item = MenuItem::with_id(app, "tray_resume", "恢复本地桥接接入", true, None::<&str>)?;
            let sep = PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItem::with_id(app, "tray_quit", "完全退出", true, None::<&str>)?;
            let tray_menu = Menu::with_items(app, &[&open_item, &pause_item, &resume_item, &sep, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::with_id(MAIN_TRAY_ID)
                .menu(&tray_menu)
                .tooltip("Gemini Desktop · 本地桥接守护运行中")
                .on_menu_event(|app_handle, event| match event.id.as_ref() {
                    "tray_open" => {
                        if let Some(win) = app_handle.get_window("main") {
                            let _ = win.show();
                            let _ = win.unminimize();
                            let _ = win.set_focus();
                        }
                    }
                    "tray_pause" => {
                        let ah = app_handle.clone();
                        tauri::async_runtime::spawn(async move {
                            let st = ah.state::<AppState>();
                            let cfg_clone = {
                                let mut c = st.config.lock().await;
                                c.paused = true;
                                let _ = save_config(&st.config_path, &c);
                                c.clone()
                            };
                            let _ = sync_pause_to_server(&cfg_clone, true).await;
                            emit_snapshot(&ah, &st).await;
                        });
                    }
                    "tray_resume" => {
                        let ah = app_handle.clone();
                        tauri::async_runtime::spawn(async move {
                            let st = ah.state::<AppState>();
                            let cfg_clone = {
                                let mut c = st.config.lock().await;
                                c.paused = false;
                                let _ = save_config(&st.config_path, &c);
                                c.clone()
                            };
                            let _ = sync_pause_to_server(&cfg_clone, false).await;
                            emit_snapshot(&ah, &st).await;
                        });
                    }
                    "tray_quit" => {
                        app_handle.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        if let Some(win) = tray.app_handle().get_window("main") {
                            let _ = win.show();
                            let _ = win.unminimize();
                            let _ = win.set_focus();
                        }
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            let _tray = tray_builder.build(app)?;

            // Keep window resize synchronized across dual webviews & hide to tray on close
            let handle_for_win = app.handle().clone();
            main_win.on_window_event(move |event| match event {
                WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } => {
                    let ah = handle_for_win.clone();
                    tauri::async_runtime::spawn(async move {
                        let st = ah.state::<AppState>();
                        let configured = st.config.lock().await.has_server_url();
                        let drawer = *st.drawer_open.lock().await;
                        layout_webviews(&ah, configured, drawer);
                    });
                }
                WindowEvent::CloseRequested { api, .. } => {
                    // Minimize to tray instead of exiting so background local bridge keeps running!
                    api.prevent_close();
                    if let Some(w) = handle_for_win.get_window("main") {
                        let _ = w.hide();
                    }
                }
                _ => {}
            });

            // Mount remote webview if server URL is already configured
            let ah_boot = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let st = ah_boot.state::<AppState>();
                let _ = ensure_remote_webview(&ah_boot, &st, false).await;
                emit_snapshot(&ah_boot, &st).await;
            });

            // Launch persistent Rust HTTP Long-Polling + Heartbeat background daemon
            let st_ref = app.state::<AppState>();
            let ah_notify = app.handle().clone();
            let notify_cb: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
                let ah = ah_notify.clone();
                tauri::async_runtime::spawn(async move {
                    let st = ah.state::<AppState>();
                    emit_snapshot(&ah, &st).await;
                });
            });
            spawn_bridge_worker(
                Arc::clone(&st_ref.config),
                Arc::clone(&st_ref.worker),
                Arc::clone(&st_ref.reload_notify),
                notify_cb,
            );

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Gemini Desktop");
}
