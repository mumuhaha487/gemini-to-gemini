pub mod bridge_worker;
pub mod config;
pub mod crypto;
pub mod dpapi;
pub mod executor;

use crate::crypto::constant_time_eq;
use bridge_worker::{
    send_heartbeat_once, spawn_bridge_worker, sync_config_to_server, sync_pause_to_server,
    BridgeWorkerState, WorkerStatusSnapshot,
};
use config::{
    default_config_path, load_config, normalize_server_url, sanitize_workspace_dir, save_config,
    DesktopConfig, PermissionMode, PublicConfigDto,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::WebviewBuilder;
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, State, WebviewUrl, WindowEvent};
use tauri_plugin_dialog::DialogExt;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{Mutex, Notify};
use url::Url;
use uuid::Uuid;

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
    pub configured_flag: Arc<AtomicBool>,
    pub drawer_open_flag: Arc<AtomicBool>,
    pub mounted_origin: Arc<Mutex<String>>,
    pub auto_bind_port: Arc<Mutex<u16>>,
    pub auto_bind_nonce: String,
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

fn build_auto_bind_init_script(expected_origin: &str, port: u16, nonce: &str) -> String {
    let origin_json = serde_json::to_string(expected_origin).unwrap_or_else(|_| "\"\"".to_string());
    let nonce_json = serde_json::to_string(nonce).unwrap_or_else(|_| "\"\"".to_string());
    format!(
        r#"(function(){{
  try {{
    var expected = {origin_json};
    if (!expected || window.location.origin !== expected) return;
    if (window.__GEMINI_DESKTOP_BRIDGE__) return;
    var base = "http://127.0.0.1:{port}";
    var nonce = {nonce_json};
    Object.defineProperty(window, "__GEMINI_DESKTOP_BRIDGE__", {{
      configurable: false,
      enumerable: false,
      value: Object.freeze({{
        version: "1.5.0",
        autoBind: function(payload) {{
          return fetch(base + "/auto-bind", {{
            method: "POST",
            headers: {{
              "Content-Type": "application/json",
              "X-Desktop-Bind-Nonce": nonce
            }},
            body: JSON.stringify(payload || {{}})
          }}).then(function(resp) {{ return resp.json(); }});
        }},
        openSettings: function() {{
          return fetch(base + "/open-settings", {{
            method: "POST",
            headers: {{
              "Content-Type": "application/json",
              "X-Desktop-Bind-Nonce": nonce
            }},
            body: "{{}}"
          }}).then(function(resp) {{ return resp.json(); }});
        }}
      }})
    }});
  }} catch (_e) {{}}
}})();"#
    )
}

async fn write_loopback_http(
    socket: &mut tokio::net::TcpStream,
    status_line: &str,
    origin: &str,
    body: &str,
) {
    let cors_origin = if origin.is_empty() { "null" } else { origin };
    let resp = format!(
        "HTTP/1.1 {status_line}\r\n\
         Content-Type: application/json; charset=utf-8\r\n\
         Access-Control-Allow-Origin: {cors_origin}\r\n\
         Access-Control-Allow-Methods: POST, OPTIONS\r\n\
         Access-Control-Allow-Headers: Content-Type, X-Desktop-Bind-Nonce\r\n\
         Access-Control-Allow-Private-Network: true\r\n\
         Vary: Origin\r\n\
         Cache-Control: no-store\r\n\
         Content-Length: {}\r\n\
         Connection: close\r\n\r\n\
         {body}",
        body.len()
    );
    let _ = socket.write_all(resp.as_bytes()).await;
    let _ = socket.shutdown().await;
}

fn spawn_auto_bind_loopback_server(app: AppHandle, std_listener: std::net::TcpListener) {
    tauri::async_runtime::spawn(async move {
        let Ok(listener) = tokio::net::TcpListener::from_std(std_listener) else {
            return;
        };
        loop {
            let Ok((mut socket, _peer)) = listener.accept().await else {
                continue;
            };
            let ah = app.clone();
            tauri::async_runtime::spawn(async move {
                let mut buf = Vec::with_capacity(4096);
                let mut tmp = [0u8; 2048];
                let mut header_end: Option<usize> = None;
                let mut content_len: usize = 0;

                let read_ok = tokio::time::timeout(std::time::Duration::from_secs(5), async {
                    loop {
                        let n = socket.read(&mut tmp).await.unwrap_or(0);
                        if n == 0 {
                            break;
                        }
                        buf.extend_from_slice(&tmp[..n]);
                        if buf.len() > 65_536 {
                            return false;
                        }
                        if header_end.is_none() {
                            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                                header_end = Some(pos + 4);
                                let hdr_str = String::from_utf8_lossy(&buf[..pos]);
                                for line in hdr_str.lines().skip(1) {
                                    if let Some((k, v)) = line.split_once(':') {
                                        if k.trim().eq_ignore_ascii_case("content-length") {
                                            content_len = v.trim().parse::<usize>().unwrap_or(0).min(65_536);
                                        }
                                    }
                                }
                            }
                        }
                        if let Some(hend) = header_end {
                            if buf.len() >= hend + content_len {
                                break;
                            }
                        }
                    }
                    true
                })
                .await
                .unwrap_or(false);

                if !read_ok {
                    return;
                }
                let Some(hend) = header_end else {
                    return;
                };
                let hdr_text = String::from_utf8_lossy(&buf[..hend - 4]).to_string();
                let mut lines = hdr_text.lines();
                let req_line = lines.next().unwrap_or("");
                let mut parts = req_line.split_whitespace();
                let method = parts.next().unwrap_or("");
                let path = parts.next().unwrap_or("");

                let mut origin = String::new();
                let mut req_nonce = String::new();
                let mut req_wake = String::new();
                for line in lines {
                    if let Some((k, v)) = line.split_once(':') {
                        if k.trim().eq_ignore_ascii_case("origin") {
                            origin = v.trim().to_string();
                        } else if k.trim().eq_ignore_ascii_case("x-desktop-bind-nonce") {
                            req_nonce = v.trim().to_string();
                        } else if k.trim().eq_ignore_ascii_case("x-desktop-wake-token") {
                            req_wake = v.trim().to_string();
                        }
                    }
                }

                let st = ah.state::<AppState>();

                // Local-only second-instance wake endpoint (called by local Rust TcpStream, no browser Origin)
                if method.eq_ignore_ascii_case("POST") && path == "/show-window" {
                    if !constant_time_eq(&req_wake, &st.auto_bind_nonce) {
                        write_loopback_http(&mut socket, "403 Forbidden", "", r#"{"ok":false,"error":"unauthorized"}"#).await;
                        return;
                    }
                    bring_main_window_to_front(&ah);
                    write_loopback_http(&mut socket, "200 OK", "", r#"{"ok":true}"#).await;
                    return;
                }

                let expected_origin = st.config.lock().await.server_url.trim_end_matches('/').to_string();
                let origin_ok = !expected_origin.is_empty()
                    && origin.trim_end_matches('/').eq_ignore_ascii_case(&expected_origin);

                if method.eq_ignore_ascii_case("OPTIONS") {
                    if !origin_ok {
                        write_loopback_http(&mut socket, "403 Forbidden", "", r#"{"ok":false,"error":"origin_mismatch"}"#).await;
                        return;
                    }
                    write_loopback_http(&mut socket, "204 No Content", &origin, "").await;
                    return;
                }

                if !origin_ok || !constant_time_eq(&req_nonce, &st.auto_bind_nonce) {
                    write_loopback_http(&mut socket, "403 Forbidden", &origin, r#"{"ok":false,"error":"unauthorized"}"#).await;
                    return;
                }

                if method.eq_ignore_ascii_case("POST") && path == "/open-settings" {
                    {
                        let mut d = st.drawer_open.lock().await;
                        *d = true;
                        st.drawer_open_flag.store(true, Ordering::SeqCst);
                    }
                    let configured = st.configured_flag.load(Ordering::SeqCst);
                    layout_webviews(&ah, configured, true);
                    emit_snapshot(&ah, &st).await;
                    write_loopback_http(&mut socket, "200 OK", &origin, r#"{"ok":true}"#).await;
                    return;
                }

                if method.eq_ignore_ascii_case("POST") && path == "/auto-bind" {
                    let body_bytes = &buf[hend..buf.len().min(hend + content_len)];
                    let parsed: Value = match serde_json::from_slice(body_bytes) {
                        Ok(v) => v,
                        Err(_) => {
                            write_loopback_http(&mut socket, "400 Bad Request", &origin, r#"{"ok":false,"error":"invalid_json"}"#).await;
                            return;
                        }
                    };
                    let host_id = parsed
                        .get("hostId")
                        .or_else(|| parsed.get("host_id"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    let host_secret = parsed
                        .get("hostSecret")
                        .or_else(|| parsed.get("host_secret"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    let host_salt = parsed
                        .get("hostSecretSalt")
                        .or_else(|| parsed.get("host_secret_salt"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    let device_name = parsed
                        .get("deviceName")
                        .or_else(|| parsed.get("device_name"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    let workspace_dir = parsed
                        .get("workspaceDir")
                        .or_else(|| parsed.get("workspace_dir"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    let perm_mode = parsed
                        .get("permissionMode")
                        .or_else(|| parsed.get("permission_mode"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_string();

                    if host_id.is_empty() || host_secret.is_empty() {
                        write_loopback_http(
                            &mut socket,
                            "400 Bad Request",
                            &origin,
                            r#"{"ok":false,"error":"missing_host_id_or_secret"}"#,
                        )
                        .await;
                        return;
                    }

                    let cfg_clone = {
                        let mut cfg = st.config.lock().await;
                        cfg.host_id = host_id.clone();
                        if let Err(e) = cfg.set_host_secret_plaintext(&host_secret) {
                            let err_json = json!({ "ok": false, "error": e }).to_string();
                            drop(cfg);
                            write_loopback_http(&mut socket, "500 Internal Server Error", &origin, &err_json).await;
                            return;
                        }
                        if !host_salt.is_empty() {
                            cfg.host_secret_salt = host_salt;
                        }
                        if !device_name.is_empty() {
                            cfg.device_name = device_name;
                        }
                        if !workspace_dir.is_empty() {
                            cfg.workspace_dir = sanitize_workspace_dir(&workspace_dir);
                        }
                        if !perm_mode.is_empty() {
                            cfg.permission_mode = PermissionMode::from_wire(&perm_mode);
                        }
                        cfg.paused = false;
                        if let Err(e) = save_config(&st.config_path, &cfg) {
                            let err_json = json!({ "ok": false, "error": e }).to_string();
                            drop(cfg);
                            write_loopback_http(&mut socket, "500 Internal Server Error", &origin, &err_json).await;
                            return;
                        }
                        cfg.clone()
                    };

                    // Immediately wake long-poll worker AND send an immediate online heartbeat!
                    st.reload_notify.notify_waiters();
                    let hb_res = send_heartbeat_once(&cfg_clone).await;
                    let online_now = hb_res.is_ok();
                    {
                        let mut w = st.worker.lock().await;
                        if online_now {
                            w.connected = true;
                            w.last_error.clear();
                            w.push_log("auto_bind", "auto_bind", "ok", "已从网页端自动加密绑定并上线", 0);
                        } else if let Err(ref e) = hb_res {
                            w.connected = false;
                            w.last_error = e.clone();
                            w.push_log("auto_bind", "auto_bind", "error", e, 0);
                        }
                    }
                    emit_snapshot(&ah, &st).await;
                    let ok_json = json!({
                        "ok": true,
                        "online": online_now,
                        "hostId": cfg_clone.host_id,
                        "workspaceDir": cfg_clone.workspace_dir,
                        "error": hb_res.err().unwrap_or_default(),
                    })
                    .to_string();
                    write_loopback_http(&mut socket, "200 OK", &origin, &ok_json).await;
                    return;
                }

                write_loopback_http(&mut socket, "404 Not Found", &origin, r#"{"ok":false,"error":"not_found"}"#).await;
            });
        }
    });
}

async fn ensure_remote_webview(app: &AppHandle, state: &AppState, force_nav: bool) -> Result<(), String> {
    let cfg = state.config.lock().await.clone();
    let drawer = *state.drawer_open.lock().await;
    let configured = cfg.has_server_url();
    state.configured_flag.store(configured, Ordering::SeqCst);
    state.drawer_open_flag.store(drawer, Ordering::SeqCst);
    if !configured {
        layout_webviews(app, false, drawer);
        return Ok(());
    }
    let url = Url::parse(&cfg.server_url).map_err(|e| format!("服务器地址无效: {e}"))?;
    let mut prev_origin = state.mounted_origin.lock().await;
    let origin_changed = *prev_origin != cfg.server_url;

    if let Some(existing) = app.get_webview("gemini") {
        if origin_changed {
            // Recreate child WebView when server origin changed so initialization_script binds strictly to the new origin
            let _ = existing.close();
        } else {
            if force_nav {
                existing.navigate(url).map_err(|e| format!("跳转服务器失败: {e}"))?;
            }
            drop(prev_origin);
            layout_webviews(app, true, drawer);
            return Ok(());
        }
    }

    let main_win = app.get_window("main").ok_or_else(|| "主窗口未就绪".to_string())?;
    let phys = main_win.inner_size().map_err(|e| e.to_string())?;
    let scale = main_win.scale_factor().unwrap_or(1.0).max(0.5);
    let total_w = (phys.width as f64 / scale).max(360.0);
    let total_h = (phys.height as f64 / scale).max(260.0);
    let bind_port = *state.auto_bind_port.lock().await;
    let init_js = build_auto_bind_init_script(&cfg.server_url, bind_port, &state.auto_bind_nonce);

    // Do NOT attach .auto_resize() on the child "gemini" WebView — our synchronous WindowEvent::Resized
    // handler keeps it strictly below the 44px topbar so topbar buttons are NEVER covered!
    let builder = WebviewBuilder::new("gemini", WebviewUrl::External(url))
        .initialization_script(&init_js);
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
        state.drawer_open_flag.store(open, Ordering::SeqCst);
    }
    let configured = state.config.lock().await.has_server_url();
    state.configured_flag.store(configured, Ordering::SeqCst);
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
        state.drawer_open_flag.store(false, Ordering::SeqCst);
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

fn instance_lock_info_path(config_path: &std::path::Path) -> PathBuf {
    config_path
        .parent()
        .map(|p| p.join(".instance.json"))
        .unwrap_or_else(|| PathBuf::from(".instance.json"))
}

fn bring_main_window_to_front(app: &AppHandle) {
    let st = app.state::<AppState>();
    let configured = st.configured_flag.load(Ordering::SeqCst);
    let drawer = st.drawer_open_flag.load(Ordering::SeqCst);
    if let Some(win) = app.get_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        // Proven Windows foreground-pop pattern: brief topmost toggle guarantees the window surfaces
        // above Explorer / Browser when restored from tray or second-instance double-click!
        let _ = win.set_always_on_top(true);
        let _ = win.set_focus();
        let _ = win.set_always_on_top(false);
    }
    layout_webviews(app, configured, drawer);
}

#[cfg(windows)]
fn enable_per_monitor_v2_dpi_awareness() {
    // MinGW ld.exe can drop Tauri's embedded XML manifest during .rsrc merge; explicitly invoking
    // SetProcessDpiAwarenessContext(PER_MONITOR_AWARE_V2 = -4) guarantees crisp 1:1 HiDPI scaling
    // at 125% / 150% / 200% so WebView2 NEVER overflows or clips the right-side topbar buttons!
    #[link(name = "user32")]
    extern "system" {
        fn SetProcessDpiAwarenessContext(value: isize) -> i32;
        fn SetProcessDPIAware() -> i32;
    }
    unsafe {
        if SetProcessDpiAwarenessContext(-4) == 0 {
            SetProcessDPIAware();
        }
    }
}

#[cfg(windows)]
fn try_wake_running_instance(config_path: &std::path::Path) -> bool {
    use std::io::{Read, Write};
    use std::net::{SocketAddr, TcpStream};
    use std::time::Duration;

    #[link(name = "user32")]
    extern "system" {
        fn AllowSetForegroundWindow(dw_process_id: u32) -> i32;
    }

    let info_path = instance_lock_info_path(config_path);
    let Ok(raw) = std::fs::read_to_string(&info_path) else {
        return false;
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return false;
    };
    let pid = val.get("pid").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
    let port = val.get("port").and_then(|v| v.as_u64()).unwrap_or(0) as u16;
    let wake_token = val.get("wake_token").and_then(|v| v.as_str()).unwrap_or("");
    if port == 0 || wake_token.is_empty() {
        return false;
    }
    if pid > 0 {
        unsafe {
            AllowSetForegroundWindow(pid);
        }
    }
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(600)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(800)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(600)));
    let req = format!(
        "POST /show-window HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-Desktop-Wake-Token: {wake_token}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut resp_buf = [0u8; 128];
    if let Ok(n) = stream.read(&mut resp_buf) {
        let head = String::from_utf8_lossy(&resp_buf[..n]);
        return head.contains("200 OK");
    }
    false
}

#[cfg(windows)]
fn acquire_single_instance_guard(config_path: &std::path::Path) -> Option<isize> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    const ERROR_ALREADY_EXISTS: u32 = 183;
    const SW_SHOW: i32 = 5;
    const SW_RESTORE: i32 = 9;
    const HWND_TOPMOST: isize = -1;
    const HWND_NOTOPMOST: isize = -2;
    const SWP_NOMOVE: u32 = 0x0002;
    const SWP_NOSIZE: u32 = 0x0001;
    const SWP_SHOWWINDOW: u32 = 0x0040;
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
        fn SetWindowPos(hwnd: isize, after: isize, x: i32, y: i32, cx: i32, cy: i32, flags: u32) -> i32;
        fn SetForegroundWindow(hwnd: isize) -> i32;
    }
    let mutex_name: Vec<u16> = OsStr::new("Local\\GeminiDesktopSingleInstanceMutex_v1")
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let handle = unsafe { CreateMutexW(std::ptr::null_mut(), 0, mutex_name.as_ptr()) };
    if handle != 0 && unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
        // 1. Prefer waking the existing running instance via its authenticated loopback /show-window endpoint!
        if try_wake_running_instance(config_path) {
            unsafe { CloseHandle(handle) };
            return None;
        }
        // 2. Fallback: find an existing top-level "Gemini Desktop" window directly and surface it
        let title: Vec<u16> = OsStr::new("Gemini Desktop")
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let hwnd = unsafe { FindWindowW(std::ptr::null(), title.as_ptr()) };
        if hwnd != 0 {
            unsafe {
                ShowWindow(hwnd, SW_SHOW);
                ShowWindow(hwnd, SW_RESTORE);
                SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
                SetWindowPos(hwnd, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
                SetForegroundWindow(hwnd);
                CloseHandle(handle);
            }
            return None;
        }
        // 3. If NO live window & NO responsive loopback server exists, do NOT silently exit ("没反应")!
        // Continue launching so the user ALWAYS gets a visible window cleanly.
    }
    Some(handle)
}

pub fn run() {
    #[cfg(windows)]
    enable_per_monitor_v2_dpi_awareness();

    let config_path = default_config_path();

    #[cfg(windows)]
    let _single_instance_handle = match acquire_single_instance_guard(&config_path) {
        Some(h) => h,
        None => return,
    };

    let initial_cfg = load_config(&config_path);
    let initially_configured = initial_cfg.has_server_url();

    let bind_nonce = Uuid::new_v4().simple().to_string();
    let configured_flag = Arc::new(AtomicBool::new(initially_configured));
    let drawer_open_flag = Arc::new(AtomicBool::new(!initially_configured));

    let state = AppState {
        config: Arc::new(Mutex::new(initial_cfg)),
        worker: Arc::new(Mutex::new(BridgeWorkerState::default())),
        reload_notify: Arc::new(Notify::new()),
        config_path,
        drawer_open: Arc::new(Mutex::new(!initially_configured)),
        configured_flag: Arc::clone(&configured_flag),
        drawer_open_flag: Arc::clone(&drawer_open_flag),
        mounted_origin: Arc::new(Mutex::new(String::new())),
        auto_bind_port: Arc::new(Mutex::new(0)),
        auto_bind_nonce: bind_nonce,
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
        .setup(move |app| {
            let main_win = tauri::window::WindowBuilder::new(app, "main")
                .title("Gemini Desktop")
                .inner_size(1280.0, 840.0)
                .min_inner_size(860.0, 560.0)
                .center()
                .visible(true)
                .build()?;

            let phys = main_win.inner_size()?;
            let scale = main_win.scale_factor().unwrap_or(1.0).max(0.5);
            let w = (phys.width as f64 / scale).max(360.0);
            let h = (phys.height as f64 / scale).max(260.0);

            let shell_builder = WebviewBuilder::new("shell", WebviewUrl::App("index.html".into()));
            main_win.add_child(
                shell_builder,
                LogicalPosition::new(0.0, 0.0),
                LogicalSize::new(w, h),
            )?;

            // Bind ephemeral loopback auto-bind & single-instance wake server BEFORE mounting remote WebView
            if let Ok(std_listener) = std::net::TcpListener::bind("127.0.0.1:0") {
                if let Ok(addr) = std_listener.local_addr() {
                    let _ = std_listener.set_nonblocking(true);
                    let port = addr.port();
                    let st_port = app.state::<AppState>();
                    if let Ok(mut guard) = st_port.auto_bind_port.try_lock() {
                        *guard = port;
                    }
                    let lock_path = instance_lock_info_path(&st_port.config_path);
                    if let Some(parent) = lock_path.parent() {
                        let _ = std::fs::create_dir_all(parent);
                    }
                    let info_json = json!({
                        "pid": std::process::id(),
                        "port": port,
                        "wake_token": st_port.auto_bind_nonce,
                    })
                    .to_string();
                    let _ = std::fs::write(&lock_path, info_json.as_bytes());
                    spawn_auto_bind_loopback_server(app.handle().clone(), std_listener);
                }
            }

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
                        bring_main_window_to_front(app_handle);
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
                        let st = app_handle.state::<AppState>();
                        let _ = std::fs::remove_file(instance_lock_info_path(&st.config_path));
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
                        bring_main_window_to_front(tray.app_handle());
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            let _tray = tray_builder.build(app)?;

            // Keep window resize synchronously aligned across dual webviews (never hiding 44px topbar) & hide to tray on close
            let handle_for_win = app.handle().clone();
            let cfg_flag_win = Arc::clone(&configured_flag);
            let drw_flag_win = Arc::clone(&drawer_open_flag);
            main_win.on_window_event(move |event| match event {
                WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } => {
                    let configured = cfg_flag_win.load(Ordering::SeqCst);
                    let drawer = drw_flag_win.load(Ordering::SeqCst);
                    layout_webviews(&handle_for_win, configured, drawer);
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
