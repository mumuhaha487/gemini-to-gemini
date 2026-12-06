use crate::config::{
    detect_os_version, DesktopConfig, PermissionMode, SUPPORTED_TRANSPORT_HTTP_POLL,
};
use crate::crypto::{canonicalize_json, compute_bridge_hmac, constant_time_eq, derive_mac_key};
use crate::executor::{
    execute_bridge_action_scoped, BridgeExecutionResult, CallIdempotencyCache,
    IDEMPOTENCY_CACHE_CAPACITY,
};
use chrono::Utc;
use reqwest::Client;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::{Mutex, Notify};
use uuid::Uuid;

const POLL_HOLD_MS: u64 = 10_000;
const HEARTBEAT_INTERVAL_SEC: u64 = 15;
const HMAC_WINDOW_MS: i64 = 30_000;
const MAX_LOGS: usize = 120;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkerLogEntry {
    pub id: String,
    pub call_id: String,
    pub action: String,
    pub status: String,
    pub summary: String,
    pub duration_ms: u64,
    pub timestamp: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkerStatusSnapshot {
    pub connected: bool,
    pub paused: bool,
    pub transport_active: String,
    pub last_poll_ok_at: Option<String>,
    pub last_error: String,
    pub executed_count: u64,
    pub cached_idempotency_count: usize,
    pub logs: Vec<WorkerLogEntry>,
}

#[derive(Debug, Deserialize)]
struct PollResponse {
    ok: bool,
    #[serde(default)]
    calls: Vec<IncomingBridgeCall>,
    #[serde(default)]
    host: Option<Value>,
}

fn deserialize_flexible_i64<'de, D>(deserializer: D) -> Result<i64, D::Error>
where
    D: Deserializer<'de>,
{
    let val = Value::deserialize(deserializer)?;
    match val {
        Value::Number(n) => Ok(n.as_i64().or_else(|| n.as_f64().map(|f| f as i64)).unwrap_or(0)),
        Value::String(s) => Ok(s.trim().parse::<i64>().unwrap_or(0)),
        _ => Ok(0),
    }
}

#[derive(Debug, Deserialize)]
struct IncomingBridgeCall {
    #[serde(default)]
    dispatch_id: String,
    call_id: String,
    action: String,
    #[serde(default)]
    args: Value,
    #[serde(default)]
    permission_mode: String,
    #[serde(default)]
    workspace_dir: String,
    #[serde(default)]
    workspace_root: String,
    #[serde(default, deserialize_with = "deserialize_flexible_i64")]
    timestamp: i64,
    #[serde(default)]
    nonce: String,
    #[serde(default)]
    signature: String,
}

pub struct BridgeWorkerState {
    pub connected: bool,
    pub transport_active: String,
    pub last_poll_ok_at: Option<String>,
    pub last_error: String,
    pub executed_count: u64,
    pub cache: CallIdempotencyCache,
    pub logs: VecDeque<WorkerLogEntry>,
}

impl Default for BridgeWorkerState {
    fn default() -> Self {
        Self {
            connected: false,
            transport_active: "http_poll".to_string(),
            last_poll_ok_at: None,
            last_error: String::new(),
            executed_count: 0,
            cache: CallIdempotencyCache::new(IDEMPOTENCY_CACHE_CAPACITY),
            logs: VecDeque::new(),
        }
    }
}

impl BridgeWorkerState {
    pub fn push_log(&mut self, call_id: &str, action: &str, status: &str, summary: &str, duration_ms: u64) {
        self.logs.push_front(WorkerLogEntry {
            id: Uuid::new_v4().simple().to_string()[..10].to_string(),
            call_id: call_id.to_string(),
            action: action.to_string(),
            status: status.to_string(),
            summary: summary.to_string(),
            duration_ms,
            timestamp: Utc::now().format("%H:%M:%S").to_string(),
        });
        while self.logs.len() > MAX_LOGS {
            self.logs.pop_back();
        }
    }

    pub fn snapshot(&self, paused: bool) -> WorkerStatusSnapshot {
        WorkerStatusSnapshot {
            connected: self.connected,
            paused,
            transport_active: self.transport_active.clone(),
            last_poll_ok_at: self.last_poll_ok_at.clone(),
            last_error: self.last_error.clone(),
            executed_count: self.executed_count,
            cached_idempotency_count: self.cache.len(),
            logs: self.logs.iter().cloned().collect(),
        }
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn build_http_client() -> Client {
    Client::builder()
        .timeout(Duration::from_secs(40))
        .connect_timeout(Duration::from_secs(10))
        .build()
        .expect("Failed to build reqwest client")
}

/// Syncs desktop UI config changes (device name / workspace / permission / transport) directly to Master.
pub async fn sync_config_to_server(cfg: &DesktopConfig) -> Result<(), String> {
    if !cfg.credentials_match_server() {
        return Err("当前服务器尚未绑定匹配的主机凭据".to_string());
    }
    let secret = cfg.decrypt_host_secret()?;
    let client = build_http_client();
    let url = format!("{}/api/bridge/host/sync-config", cfg.server_url.trim_end_matches('/'));
    let resp = client
        .post(&url)
        .header("X-Bridge-Host-Id", cfg.host_id.trim())
        .header("X-Bridge-Host-Secret", secret.trim())
        .json(&json!({
            "deviceName": cfg.device_name,
            "workspaceDir": cfg.workspace_dir,
            "permissionMode": cfg.permission_mode.as_str(),
            "transportMode": SUPPORTED_TRANSPORT_HTTP_POLL,
            "osVersion": detect_os_version(),
        }))
        .send()
        .await
        .map_err(|e| format!("同步主机配置失败: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("同步主机配置返回 HTTP {}", resp.status().as_u16()));
    }
    Ok(())
}

/// Syncs one-click tray/UI pause toggle directly to Master `/api/bridge/host/pause`.
pub async fn sync_pause_to_server(cfg: &DesktopConfig, paused: bool) -> Result<(), String> {
    if !cfg.credentials_match_server() {
        return Err("当前服务器尚未绑定匹配的主机凭据".to_string());
    }
    let secret = cfg.decrypt_host_secret()?;
    let client = build_http_client();
    let url = format!("{}/api/bridge/host/pause", cfg.server_url.trim_end_matches('/'));
    let resp = client
        .post(&url)
        .header("X-Bridge-Host-Id", cfg.host_id.trim())
        .header("X-Bridge-Host-Secret", secret.trim())
        .json(&json!({ "paused": paused }))
        .send()
        .await
        .map_err(|e| format!("同步暂停状态失败: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("同步暂停状态返回 HTTP {}", resp.status().as_u16()));
    }
    Ok(())
}

/// Sends an immediate heartbeat probe to Master `/api/bridge/heartbeat`.
pub async fn send_heartbeat_once(cfg: &DesktopConfig) -> Result<Value, String> {
    if !cfg.has_server_url() {
        return Err("尚未配置有效的服务器地址".to_string());
    }
    if !cfg.has_host_credentials() {
        return Err("尚未绑定主机根密钥".to_string());
    }
    if !cfg.credentials_match_server() {
        return Err("主机凭据与当前服务器来源不匹配，请重新绑定当前服务器".to_string());
    }
    let secret = cfg.decrypt_host_secret()?;
    let client = build_http_client();
    let url = format!("{}/api/bridge/heartbeat", cfg.server_url.trim_end_matches('/'));
    let resp = client
        .post(&url)
        .header("X-Bridge-Host-Id", cfg.host_id.trim())
        .header("X-Bridge-Host-Secret", secret.trim())
        .json(&json!({
            "deviceName": cfg.device_name,
            "osVersion": detect_os_version(),
            "workspaceDir": cfg.workspace_dir,
            "transportMode": SUPPORTED_TRANSPORT_HTTP_POLL,
        }))
        .send()
        .await
        .map_err(|e| format!("连接 Master 失败: {e}"))?;
    if !resp.status().is_success() {
        let st = resp.status().as_u16();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("Master 拒绝心跳 (HTTP {st}): {body}"));
    }
    resp.json::<Value>()
        .await
        .map_err(|e| format!("解析心跳响应失败: {e}"))
}

async fn post_result_to_master(
    client: &Client,
    server_url: &str,
    host_id: &str,
    host_secret: &str,
    mac_key: &str,
    dispatch_id: &str,
    result: &BridgeExecutionResult,
) -> Result<(), String> {
    let mut body = json!({
        "call_id": result.call_id,
        "status": result.status,
        "exit_code": result.exit_code,
        "duration_ms": result.duration_ms,
        "truncated": result.truncated,
        "output": result.output,
        "stderr": result.stderr,
        "reason": result.reason,
    });
    if !dispatch_id.is_empty() {
        body["dispatch_id"] = json!(dispatch_id);
    }

    // ONLY attach HMAC fields when mac_key is configured so missing Secret Salt never triggers 401 missing_hmac_fields
    if !mac_key.is_empty() {
        let ts = now_ms();
        let nonce = Uuid::new_v4().simple().to_string();
        let sign_args = json!({
            "status": result.status,
            "exit_code": result.exit_code,
        });
        let sig = compute_bridge_hmac(
            mac_key,
            &result.call_id,
            &ts.to_string(),
            &nonce,
            "result",
            &sign_args,
        );
        body["timestamp"] = json!(ts);
        body["nonce"] = json!(nonce);
        body["signature"] = json!(sig);
    }

    let url = format!("{}/api/bridge/result", server_url.trim_end_matches('/'));
    let resp = client
        .post(&url)
        .header("X-Bridge-Host-Id", host_id)
        .header("X-Bridge-Host-Secret", host_secret)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("回传结果网络失败: {e}"))?;

    if !resp.status().is_success() {
        let st = resp.status().as_u16();
        let err_txt = resp.text().await.unwrap_or_default();
        return Err(format!("回传结果返回 HTTP {st}: {}", err_txt.chars().take(120).collect::<String>()));
    }
    Ok(())
}

/// Reconciles server poll `host` metadata with local `DesktopConfig`.
/// Returns `true` when local explicit pause/resume state is STILL pending sync and disagrees with the server's stale `paused` value,
/// signaling the worker to retry `sync_pause_to_server` while strictly preserving local `cfg.paused`!
pub fn apply_server_poll_host_state(cfg: &mut DesktopConfig, host_val: &Value) -> bool {
    let mut needs_pause_resync = false;
    if let Some(p) = host_val.get("paused").and_then(|v| v.as_bool()) {
        if cfg.pause_sync_pending {
            if p == cfg.paused {
                // Server already reflects our local state -> reconciled!
                cfg.pause_sync_pending = false;
            } else {
                // CRITICAL (Group2-#8): NEVER let a stale server poll response undo an unsynced local pause/resume!
                needs_pause_resync = true;
            }
        } else if p != cfg.paused {
            cfg.paused = p;
            cfg.pause_source = if p {
                "remote".to_string()
            } else {
                String::new()
            };
        }
    }
    if let Some(pm) = host_val.get("permissionMode").and_then(|v| v.as_str()) {
        cfg.permission_mode = PermissionMode::from_wire(pm);
    }
    if let Some(sc) = host_val.get("accessScope").and_then(|v| v.as_str()) {
        cfg.access_scope = sc.to_string();
    }
    needs_pause_resync
}

/// Spawns the resilient background HTTP Long-Polling & Heartbeat daemon.
/// Runs continuously even when the desktop window is closed/minimized to the system tray!
pub fn spawn_bridge_worker(
    config_arc: Arc<Mutex<DesktopConfig>>,
    worker_arc: Arc<Mutex<BridgeWorkerState>>,
    pause_sync_error_arc: Arc<Mutex<String>>,
    reload_notify: Arc<Notify>,
    on_status_change: Arc<dyn Fn() + Send + Sync>,
    persist_if_healthy: Arc<dyn Fn(&DesktopConfig) -> Result<(), String> + Send + Sync>,
) {
    // 1. Background 15s heartbeat loop (guarantees online status within 35s threshold even during long execs)
    let cfg_hb = Arc::clone(&config_arc);
    let wk_hb = Arc::clone(&worker_arc);
    let reload_hb = Arc::clone(&reload_notify);
    let notify_hb = Arc::clone(&on_status_change);
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(HEARTBEAT_INTERVAL_SEC));
        loop {
            tokio::select! {
                _ = interval.tick() => {}
                _ = reload_hb.notified() => {}
            }
            let cfg = cfg_hb.lock().await.clone();
            if !cfg.credentials_match_server() {
                continue;
            }
            match send_heartbeat_once(&cfg).await {
                Ok(_) => {
                    let mut w = wk_hb.lock().await;
                    if !w.connected {
                        w.connected = true;
                        w.last_error.clear();
                        drop(w);
                        notify_hb();
                    }
                }
                Err(err) => {
                    let mut w = wk_hb.lock().await;
                    w.connected = false;
                    w.last_error = err;
                    drop(w);
                    notify_hb();
                }
            }
        }
    });

    // 2. Primary 25s HTTP Long-Polling command loop (auto-fallback from WSS, pure HTTPS proxy-friendly)
    tauri::async_runtime::spawn(async move {
        let client = build_http_client();
        let mut backoff_ms: u64 = 1000;

        loop {
            let cfg = config_arc.lock().await.clone();
            if !cfg.credentials_match_server() {
                {
                    let mut w = worker_arc.lock().await;
                    w.connected = false;
                }
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(2)) => {}
                    _ = reload_notify.notified() => {}
                }
                continue;
            }

            let host_secret = match cfg.decrypt_host_secret() {
                Ok(s) if !s.trim().is_empty() => s,
                Ok(_) => {
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_secs(2)) => {}
                        _ = reload_notify.notified() => {}
                    }
                    continue;
                }
                Err(err) => {
                    let mut w = worker_arc.lock().await;
                    w.connected = false;
                    w.last_error = format!("DPAPI 解密根密钥失败: {err}");
                    drop(w);
                    on_status_change();
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_secs(5)) => {}
                        _ = reload_notify.notified() => {}
                    }
                    continue;
                }
            };

            let mac_key = if !cfg.host_secret_salt.trim().is_empty() {
                derive_mac_key(cfg.host_secret_salt.trim(), host_secret.trim())
            } else {
                String::new()
            };

            // If a local pause/resume change is pending server acknowledgement, retry syncing BEFORE polling!
            if cfg.pause_sync_pending {
                match sync_pause_to_server(&cfg, cfg.paused).await {
                    Ok(_) => {
                        let updated_cfg = {
                            let mut cg = config_arc.lock().await;
                            if cg.host_id == cfg.host_id
                                && cg.server_url == cfg.server_url
                                && cg.paused == cfg.paused
                            {
                                cg.pause_sync_pending = false;
                                Some(cg.clone())
                            } else {
                                None
                            }
                        };
                        if let Some(c_save) = updated_cfg {
                            let _ = persist_if_healthy(&c_save);
                        }
                        pause_sync_error_arc.lock().await.clear();
                        {
                            let mut w = worker_arc.lock().await;
                            w.push_log(
                                "pause_sync",
                                if cfg.paused { "pause" } else { "resume" },
                                "ok",
                                "已成功将本地暂停/恢复状态补同步至服务器",
                                0,
                            );
                        }
                        on_status_change();
                    }
                    Err(err) => {
                        *pause_sync_error_arc.lock().await = err;
                        on_status_change();
                    }
                }
            }

            let poll_url = format!(
                "{}/api/bridge/poll",
                cfg.server_url.trim_end_matches('/')
            );

            // Use POST /api/bridge/poll (non-idempotent HTTP method) so CDNs (e.g., Tencent EdgeOne, Cloudflare)
            // NEVER cache, prefetch, or duplicate-retry the long-poll request and drop queued commands!
            let poll_fut = client
                .post(&poll_url)
                .header("X-Bridge-Host-Id", cfg.host_id.trim())
                .header("X-Bridge-Host-Secret", host_secret.trim())
                .json(&json!({
                    "hold_ms": POLL_HOLD_MS,
                    "max": 4,
                    "device_name": cfg.device_name,
                    "os_version": detect_os_version(),
                    "workspace_dir": cfg.workspace_dir,
                }))
                .send();

            let resp_res = tokio::select! {
                _ = reload_notify.notified() => {
                    backoff_ms = 1000;
                    continue;
                }
                res = poll_fut => res,
            };

            match resp_res {
                Ok(resp) if resp.status().is_success() => {
                    backoff_ms = 1000;
                    match resp.json::<PollResponse>().await {
                        Ok(parsed) if parsed.ok => {
                            // Only sync server-side fields if the user hasn't switched host/server while poll was parked!
                            let mut retry_pause_target: Option<DesktopConfig> = None;
                            let mut persist_reconciled: Option<DesktopConfig> = None;
                            if let Some(host_val) = parsed.host {
                                let mut cg = config_arc.lock().await;
                                if cg.host_id == cfg.host_id && cg.server_url == cfg.server_url {
                                    let was_pending = cg.pause_sync_pending;
                                    let needs_resync = apply_server_poll_host_state(&mut cg, &host_val);
                                    if needs_resync {
                                        retry_pause_target = Some(cg.clone());
                                    } else if was_pending && !cg.pause_sync_pending {
                                        persist_reconciled = Some(cg.clone());
                                    }
                                }
                            }
                            if let Some(c_rec) = persist_reconciled {
                                let _ = persist_if_healthy(&c_rec);
                                pause_sync_error_arc.lock().await.clear();
                            }
                            if let Some(c_retry) = retry_pause_target {
                                match sync_pause_to_server(&c_retry, c_retry.paused).await {
                                    Ok(_) => {
                                        let to_save = {
                                            let mut cg = config_arc.lock().await;
                                            if cg.host_id == c_retry.host_id
                                                && cg.server_url == c_retry.server_url
                                                && cg.paused == c_retry.paused
                                            {
                                                cg.pause_sync_pending = false;
                                                Some(cg.clone())
                                            } else {
                                                None
                                            }
                                        };
                                        if let Some(cs) = to_save {
                                            let _ = persist_if_healthy(&cs);
                                        }
                                        pause_sync_error_arc.lock().await.clear();
                                    }
                                    Err(err) => {
                                        *pause_sync_error_arc.lock().await = err;
                                    }
                                }
                            }
                            {
                                let mut w = worker_arc.lock().await;
                                w.connected = true;
                                w.transport_active = "http_poll".to_string();
                                w.last_poll_ok_at = Some(Utc::now().format("%H:%M:%S").to_string());
                                w.last_error.clear();
                            }
                            on_status_change();

                            for call in parsed.calls {
                                let live_cfg = config_arc.lock().await.clone();
                                if live_cfg.host_id != cfg.host_id || live_cfg.server_url != cfg.server_url {
                                    break;
                                }
                                // Hard local pause guard: NEVER execute commands while locally paused (even if pause sync failed!)
                                if live_cfg.paused {
                                    let denied = BridgeExecutionResult {
                                        call_id: call.call_id.clone(),
                                        status: "denied".to_string(),
                                        exit_code: None,
                                        duration_ms: 0,
                                        truncated: false,
                                        output: String::new(),
                                        stderr: "本机桥接当前处于暂停状态，已拒绝执行远端指令".to_string(),
                                        reason: "host_paused_locally".to_string(),
                                    };
                                    {
                                        let mut w = worker_arc.lock().await;
                                        w.push_log(&call.call_id, &call.action, "denied", "本机已暂停接入，拒绝执行", 0);
                                    }
                                    let _ = post_result_to_master(
                                        &client,
                                        &live_cfg.server_url,
                                        live_cfg.host_id.trim(),
                                        host_secret.trim(),
                                        &mac_key,
                                        &call.dispatch_id,
                                        &denied,
                                    )
                                    .await;
                                    on_status_change();
                                    continue;
                                }

                                // Idempotency key prefers unique server dispatch_id so sequential chats reusing "step_001" NEVER collide!
                                let idem_key = if !call.dispatch_id.is_empty() {
                                    call.dispatch_id.clone()
                                } else {
                                    format!("{}:{}:{}", call.call_id, call.action, canonicalize_json(&call.args))
                                };

                                // 1. Idempotency check (100-entry cache)
                                let cached_opt = {
                                    let w = worker_arc.lock().await;
                                    w.cache.get(&idem_key)
                                };
                                if let Some(cached_res) = cached_opt {
                                    if let Err(err) = post_result_to_master(
                                        &client,
                                        &live_cfg.server_url,
                                        live_cfg.host_id.trim(),
                                        host_secret.trim(),
                                        &mac_key,
                                        &call.dispatch_id,
                                        &cached_res,
                                    )
                                    .await
                                    {
                                        let mut w = worker_arc.lock().await;
                                        w.last_error = err.clone();
                                        w.push_log(&call.call_id, &call.action, "error", &err, 0);
                                        drop(w);
                                        on_status_change();
                                    }
                                    continue;
                                }

                                // 2. Verify incoming server HMAC-SHA256 & ±30s timestamp when salt is configured
                                if !mac_key.is_empty() && !call.signature.is_empty() {
                                    let skew = (now_ms() - call.timestamp).abs();
                                    let expected = compute_bridge_hmac(
                                        &mac_key,
                                        &call.call_id,
                                        &call.timestamp.to_string(),
                                        &call.nonce,
                                        &call.action,
                                        &call.args,
                                    );
                                    if skew > HMAC_WINDOW_MS || !constant_time_eq(&expected, &call.signature) {
                                        let denied = BridgeExecutionResult {
                                            call_id: call.call_id.clone(),
                                            status: "denied".to_string(),
                                            exit_code: None,
                                            duration_ms: 0,
                                            truncated: false,
                                            output: String::new(),
                                            stderr: "Master 下发指令 HMAC 签名或时间戳校验失败".to_string(),
                                            reason: "invalid_server_hmac".to_string(),
                                        };
                                        {
                                            let mut w = worker_arc.lock().await;
                                            w.push_log(&call.call_id, &call.action, "denied", "HMAC 验签失败", 0);
                                        }
                                        if let Err(err) = post_result_to_master(
                                            &client,
                                            &live_cfg.server_url,
                                            live_cfg.host_id.trim(),
                                            host_secret.trim(),
                                            &mac_key,
                                            &call.dispatch_id,
                                            &denied,
                                        )
                                        .await
                                        {
                                            let mut w = worker_arc.lock().await;
                                            w.last_error = err;
                                        }
                                        on_status_change();
                                        continue;
                                    }
                                }

                                // 3. Check local pause switch (transient denial — NEVER cached in idempotency cache)
                                let (result, cacheable) = if live_cfg.paused {
                                    (
                                        BridgeExecutionResult {
                                            call_id: call.call_id.clone(),
                                            status: "denied".to_string(),
                                            exit_code: None,
                                            duration_ms: 0,
                                            truncated: false,
                                            output: String::new(),
                                            stderr: "本机已开启一键暂停接入".to_string(),
                                            reason: "host_paused".to_string(),
                                        },
                                        false,
                                    )
                                } else {
                                    let eff_perm = if !call.permission_mode.is_empty() {
                                        PermissionMode::from_wire(&call.permission_mode)
                                    } else {
                                        live_cfg.permission_mode.clone()
                                    };
                                    let eff_ws = if !call.workspace_dir.trim().is_empty() {
                                        call.workspace_dir.clone()
                                    } else {
                                        live_cfg.workspace_dir.clone()
                                    };
                                    let sandbox_root = if !call.workspace_root.trim().is_empty() {
                                        call.workspace_root.clone()
                                    } else if !live_cfg.workspace_dir.trim().is_empty() {
                                        live_cfg.workspace_dir.clone()
                                    } else {
                                        eff_ws.clone()
                                    };
                                    (
                                        execute_bridge_action_scoped(
                                            &call.call_id,
                                            &call.action,
                                            &call.args,
                                            &eff_perm,
                                            &eff_ws,
                                            &sandbox_root,
                                            &live_cfg.device_name,
                                        )
                                        .await,
                                        true,
                                    )
                                };

                                {
                                    let mut w = worker_arc.lock().await;
                                    w.executed_count += 1;
                                    if cacheable {
                                        w.cache.insert(idem_key, result.clone());
                                    }
                                    let summary = if result.status == "ok" {
                                        format!("{} 成功", call.action)
                                    } else {
                                        format!("{} {}", call.action, result.reason)
                                    };
                                    w.push_log(&call.call_id, &call.action, &result.status, &summary, result.duration_ms);
                                }
                                on_status_change();

                                if let Err(err) = post_result_to_master(
                                    &client,
                                    &live_cfg.server_url,
                                    live_cfg.host_id.trim(),
                                    host_secret.trim(),
                                    &mac_key,
                                    &call.dispatch_id,
                                    &result,
                                )
                                .await
                                {
                                    let mut w = worker_arc.lock().await;
                                    w.last_error = err.clone();
                                    w.push_log(&call.call_id, &call.action, "error", &err, 0);
                                    drop(w);
                                    on_status_change();
                                }
                            }
                        }
                        Ok(_) => {}
                        Err(e) => {
                            let msg = format!("解析轮询指令响应失败: {e}");
                            {
                                let mut w = worker_arc.lock().await;
                                w.last_error = msg.clone();
                                w.push_log("poll", "poll", "error", &msg, 0);
                            }
                            on_status_change();
                        }
                    }
                }
                Ok(resp) => {
                    let st = resp.status().as_u16();
                    let body = resp.text().await.unwrap_or_default();
                    {
                        let mut w = worker_arc.lock().await;
                        w.connected = false;
                        w.last_error = format!("轮询返回 HTTP {st}: {}", body.chars().take(120).collect::<String>());
                    }
                    on_status_change();
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_millis(backoff_ms)) => {}
                        _ = reload_notify.notified() => { backoff_ms = 1000; continue; }
                    }
                    backoff_ms = (backoff_ms * 2).min(15_000);
                }
                Err(err) => {
                    {
                        let mut w = worker_arc.lock().await;
                        w.connected = false;
                        w.last_error = format!("网络中断（自动重连）: {err}");
                    }
                    on_status_change();
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_millis(backoff_ms)) => {}
                        _ = reload_notify.notified() => { backoff_ms = 1000; continue; }
                    }
                    backoff_ms = (backoff_ms * 2).min(15_000);
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn poll_response_deserializes_numeric_and_string_timestamps_and_dispatch_id() {
        let numeric_json = r#"{
            "ok": true,
            "calls": [{
                "dispatch_id": "dsp_abc123",
                "call_id": "step_001",
                "action": "ping",
                "args": {},
                "timestamp": 1733456789000,
                "nonce": "n1",
                "signature": "sig1"
            }]
        }"#;
        let p1: PollResponse = serde_json::from_str(numeric_json).unwrap();
        assert_eq!(p1.calls.len(), 1);
        assert_eq!(p1.calls[0].dispatch_id, "dsp_abc123");
        assert_eq!(p1.calls[0].timestamp, 1733456789000);

        let string_json = r#"{
            "ok": true,
            "calls": [{
                "call_id": "step_002",
                "action": "fs_list",
                "args": {"path": "."},
                "timestamp": "1733456789999",
                "nonce": "n2",
                "signature": "sig2"
            }]
        }"#;
        let p2: PollResponse = serde_json::from_str(string_json).unwrap();
        assert_eq!(p2.calls.len(), 1);
        assert_eq!(p2.calls[0].timestamp, 1733456789999);
        assert!(p2.calls[0].dispatch_id.is_empty());
    }
}
