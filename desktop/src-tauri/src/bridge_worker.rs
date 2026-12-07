use crate::config::{
    detect_os_version, DesktopConfig, PermissionMode, SUPPORTED_TRANSPORT_HTTP_POLL,
};
use crate::crypto::{canonicalize_json, compute_bridge_hmac, constant_time_eq, derive_mac_key};
use crate::executor::{
    execute_bridge_action_scoped, guess_mime_type, resolve_target_path, sanitize_upload_filename,
    BridgeExecutionResult, CallIdempotencyCache, IDEMPOTENCY_CACHE_CAPACITY,
};
use chrono::Utc;
use reqwest::Client;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Value};
use std::collections::{HashSet, VecDeque};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{Mutex, Notify, Semaphore};
use tokio_util::io::ReaderStream;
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
    pub in_flight: HashSet<String>,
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
            in_flight: HashSet::new(),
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

/// Dedicated HTTP client for zero-disk file streaming (no short total wall-clock cap; relies on connect + idle read timeouts).
pub fn build_stream_http_client() -> Client {
    Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(120))
        .build()
        .expect("Failed to build streaming reqwest client")
}

/// Percent-encodes UTF-8 strings (e.g. Chinese filenames or spaces) to strict ASCII safe for HTTP headers.
pub fn percent_encode_header(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for b in raw.as_bytes() {
        let ch = *b;
        if ch.is_ascii_alphanumeric() || matches!(ch, b'-' | b'_' | b'.' | b'~') {
            out.push(ch as char);
        } else {
            out.push_str(&format!("%{ch:02X}"));
        }
    }
    out
}

fn is_valid_stream_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 96
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

async fn report_download_stream_error(
    client: &Client,
    server_url: &str,
    host_id: &str,
    host_secret: &str,
    stream_id: &str,
    http_status: u16,
    reason: &str,
    error_msg: &str,
) {
    if !is_valid_stream_id(stream_id) {
        return;
    }
    let url = format!(
        "{}/api/bridge/internal/stream-download/{}",
        server_url.trim_end_matches('/'),
        stream_id
    );
    let _ = client
        .post(&url)
        .header("X-Bridge-Host-Id", host_id)
        .header("X-Bridge-Host-Secret", host_secret)
        .header("X-Bridge-Stream-Status", http_status.to_string())
        .json(&json!({
            "reason": reason,
            "error": error_msg,
        }))
        .send()
        .await;
}

async fn report_upload_stream_complete(
    client: &Client,
    server_url: &str,
    host_id: &str,
    host_secret: &str,
    stream_id: &str,
    payload: Value,
) -> Result<(), String> {
    if !is_valid_stream_id(stream_id) {
        return Err("invalid_stream_id".to_string());
    }
    let url = format!(
        "{}/api/bridge/internal/stream-upload/{}/complete",
        server_url.trim_end_matches('/'),
        stream_id
    );
    let resp = client
        .post(&url)
        .header("X-Bridge-Host-Id", host_id)
        .header("X-Bridge-Host-Secret", host_secret)
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("回传上传状态失败: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("上传完成回调返回 HTTP {}", resp.status().as_u16()));
    }
    Ok(())
}

/// Zero-disk reverse-channel file download streamer: reads local file via `ReaderStream` and streams straight
/// to Master `POST /api/bridge/internal/stream-download/:streamId` (never loads whole file into RAM).
pub async fn handle_file_download_stream(
    stream_client: &Client,
    server_url: &str,
    host_id: &str,
    host_secret: &str,
    args: &Value,
    eff_perm: &PermissionMode,
    eff_ws: &str,
    sandbox_root: &str,
) -> (String, String) {
    let stream_id = args
        .get("stream_id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if !is_valid_stream_id(stream_id) {
        return ("error".to_string(), "invalid_stream_id".to_string());
    }
    let raw_path = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
    let target = match resolve_target_path(raw_path, eff_ws, sandbox_root, eff_perm) {
        Ok(p) => p,
        Err(msg) => {
            report_download_stream_error(
                stream_client,
                server_url,
                host_id,
                host_secret,
                stream_id,
                403,
                "sandbox_denied",
                &msg,
            )
            .await;
            return ("denied".to_string(), msg);
        }
    };

    let meta = match tokio::fs::metadata(&target).await {
        Ok(m) => m,
        Err(_) => {
            let msg = format!("文件不存在: {}", target.display());
            report_download_stream_error(
                stream_client,
                server_url,
                host_id,
                host_secret,
                stream_id,
                404,
                "path_not_found",
                &msg,
            )
            .await;
            return ("error".to_string(), "path_not_found".to_string());
        }
    };
    if !meta.is_file() {
        let msg = format!("目标路径不是普通文件: {}", target.display());
        report_download_stream_error(
            stream_client,
            server_url,
            host_id,
            host_secret,
            stream_id,
            400,
            "not_a_file",
            &msg,
        )
        .await;
        return ("error".to_string(), "not_a_file".to_string());
    }

    let file = match tokio::fs::File::open(&target).await {
        Ok(f) => f,
        Err(e) => {
            let msg = format!("打开文件失败: {e}");
            report_download_stream_error(
                stream_client,
                server_url,
                host_id,
                host_secret,
                stream_id,
                403,
                "file_open_failed",
                &msg,
            )
            .await;
            return ("error".to_string(), msg);
        }
    };

    let file_size = file
        .metadata()
        .await
        .map(|m| m.len())
        .unwrap_or_else(|_| meta.len());
    let file_name = target
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "download.bin".to_string());
    let mime = guess_mime_type(&target);
    let reader_stream = ReaderStream::with_capacity(file.take(file_size), 64 * 1024);
    let body = reqwest::Body::wrap_stream(reader_stream);
    let url = format!(
        "{}/api/bridge/internal/stream-download/{}",
        server_url.trim_end_matches('/'),
        stream_id
    );

    match stream_client
        .post(&url)
        .header("X-Bridge-Host-Id", host_id)
        .header("X-Bridge-Host-Secret", host_secret)
        .header("X-Bridge-File-Name", percent_encode_header(&file_name))
        .header("X-Bridge-File-Size", file_size.to_string())
        .header("X-Bridge-Content-Type", mime)
        .header("Content-Type", "application/octet-stream")
        .header("Content-Length", file_size.to_string())
        .body(body)
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => (
            "ok".to_string(),
            format!("流式透传 {file_name} ({file_size} B)"),
        ),
        Ok(resp) => (
            "error".to_string(),
            format!("流式透传返回 HTTP {}", resp.status().as_u16()),
        ),
        Err(e) => ("error".to_string(), format!("流式透传网络中断: {e}")),
    }
}

/// Zero-disk reverse-channel file upload streamer: pulls raw chunk stream from Master
/// `GET /api/bridge/internal/stream-upload/:streamId` directly onto local target path after strict permission & sandbox validation.
pub async fn handle_file_upload_stream(
    stream_client: &Client,
    server_url: &str,
    host_id: &str,
    host_secret: &str,
    args: &Value,
    eff_perm: &PermissionMode,
    eff_ws: &str,
    sandbox_root: &str,
) -> (String, String) {
    let stream_id = args
        .get("stream_id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if !is_valid_stream_id(stream_id) {
        return ("error".to_string(), "invalid_stream_id".to_string());
    }

    // Hard local ReadOnly enforcement (second line of defense beyond Master!)
    if matches!(eff_perm, PermissionMode::ReadOnly) {
        let _ = report_upload_stream_complete(
            stream_client,
            server_url,
            host_id,
            host_secret,
            stream_id,
            json!({
                "status": "denied",
                "reason": "read_only_mode_denied",
                "error": "本机处于只读模式（read_only），禁止上传写入文件",
            }),
        )
        .await;
        return ("denied".to_string(), "read_only_mode_denied".to_string());
    }

    let raw_filename = args.get("filename").and_then(|v| v.as_str()).unwrap_or("");
    let clean_name = match sanitize_upload_filename(raw_filename) {
        Ok(n) => n,
        Err(msg) => {
            let _ = report_upload_stream_complete(
                stream_client,
                server_url,
                host_id,
                host_secret,
                stream_id,
                json!({
                    "status": "denied",
                    "reason": "invalid_filename",
                    "error": msg,
                }),
            )
            .await;
            return ("denied".to_string(), "invalid_filename".to_string());
        }
    };

    let raw_dir = args.get("dir").and_then(|v| v.as_str()).unwrap_or(".");
    let target_dir = match resolve_target_path(raw_dir, eff_ws, sandbox_root, eff_perm) {
        Ok(p) => p,
        Err(msg) => {
            let _ = report_upload_stream_complete(
                stream_client,
                server_url,
                host_id,
                host_secret,
                stream_id,
                json!({
                    "status": "denied",
                    "reason": "sandbox_denied",
                    "error": msg,
                }),
            )
            .await;
            return ("denied".to_string(), msg);
        }
    };

    let joined_target = target_dir.join(&clean_name);
    let final_target = match resolve_target_path(
        &joined_target.to_string_lossy(),
        eff_ws,
        sandbox_root,
        eff_perm,
    ) {
        Ok(p) => p,
        Err(msg) => {
            let _ = report_upload_stream_complete(
                stream_client,
                server_url,
                host_id,
                host_secret,
                stream_id,
                json!({
                    "status": "denied",
                    "reason": "sandbox_denied",
                    "error": msg,
                }),
            )
            .await;
            return ("denied".to_string(), msg);
        }
    };

    if tokio::fs::metadata(&final_target)
        .await
        .map(|m| m.is_dir())
        .unwrap_or(false)
    {
        let msg = format!("目标路径已存在同名目录，无法覆盖写入: {}", final_target.display());
        let _ = report_upload_stream_complete(
            stream_client,
            server_url,
            host_id,
            host_secret,
            stream_id,
            json!({
                "status": "error",
                "reason": "target_is_directory",
                "error": msg,
            }),
        )
        .await;
        return ("error".to_string(), "target_is_directory".to_string());
    }

    if let Some(parent) = final_target.parent() {
        if let Err(e) = tokio::fs::create_dir_all(parent).await {
            let msg = format!("创建目标目录失败: {e}");
            let _ = report_upload_stream_complete(
                stream_client,
                server_url,
                host_id,
                host_secret,
                stream_id,
                json!({
                    "status": "error",
                    "reason": "mkdir_failed",
                    "error": msg,
                }),
            )
            .await;
            return ("error".to_string(), msg);
        }
    }

    let pull_url = format!(
        "{}/api/bridge/internal/stream-upload/{}",
        server_url.trim_end_matches('/'),
        stream_id
    );
    // Use POST (non-idempotent) so CDNs like Tencent EdgeOne NEVER inject `Range: bytes=0-1048575`
    // or issue a duplicate origin pull that hits 404 on single-use rendezvous streams!
    let mut resp = match stream_client
        .post(&pull_url)
        .header("X-Bridge-Host-Id", host_id)
        .header("X-Bridge-Host-Secret", host_secret)
        .header("Content-Length", "0")
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => r,
        Ok(r) => {
            let msg = format!("拉取上传流返回 HTTP {}", r.status().as_u16());
            let _ = report_upload_stream_complete(
                stream_client,
                server_url,
                host_id,
                host_secret,
                stream_id,
                json!({
                    "status": "error",
                    "reason": "stream_pull_failed",
                    "error": msg,
                }),
            )
            .await;
            return ("error".to_string(), msg);
        }
        Err(e) => {
            let msg = format!("拉取上传流网络失败: {e}");
            let _ = report_upload_stream_complete(
                stream_client,
                server_url,
                host_id,
                host_secret,
                stream_id,
                json!({
                    "status": "error",
                    "reason": "stream_pull_failed",
                    "error": msg,
                }),
            )
            .await;
            return ("error".to_string(), msg);
        }
    };

    let tmp_name = format!(".g2g_upload_{}.tmp", Uuid::new_v4().simple());
    let tmp_path = final_target
        .parent()
        .unwrap_or(&target_dir)
        .join(&tmp_name);

    let mut out_file = match tokio::fs::File::create(&tmp_path).await {
        Ok(f) => f,
        Err(e) => {
            let msg = format!("创建临时写入文件失败: {e}");
            let _ = report_upload_stream_complete(
                stream_client,
                server_url,
                host_id,
                host_secret,
                stream_id,
                json!({
                    "status": "error",
                    "reason": "file_create_failed",
                    "error": msg,
                }),
            )
            .await;
            return ("error".to_string(), msg);
        }
    };

    let mut bytes_written: u64 = 0;
    loop {
        match resp.chunk().await {
            Ok(Some(chunk)) => {
                if let Err(e) = out_file.write_all(&chunk).await {
                    drop(out_file);
                    let _ = tokio::fs::remove_file(&tmp_path).await;
                    let msg = format!("写入本机文件失败: {e}");
                    let _ = report_upload_stream_complete(
                        stream_client,
                        server_url,
                        host_id,
                        host_secret,
                        stream_id,
                        json!({
                            "status": "error",
                            "reason": "file_write_failed",
                            "error": msg,
                        }),
                    )
                    .await;
                    return ("error".to_string(), msg);
                }
                bytes_written += chunk.len() as u64;
            }
            Ok(None) => break,
            Err(e) => {
                drop(out_file);
                let _ = tokio::fs::remove_file(&tmp_path).await;
                let msg = format!("读取上传流中断: {e}");
                let _ = report_upload_stream_complete(
                    stream_client,
                    server_url,
                    host_id,
                    host_secret,
                    stream_id,
                    json!({
                        "status": "error",
                        "reason": "stream_read_failed",
                        "error": msg,
                    }),
                )
                .await;
                return ("error".to_string(), msg);
            }
        }
    }

    if let Err(e) = out_file.flush().await {
        drop(out_file);
        let _ = tokio::fs::remove_file(&tmp_path).await;
        let msg = format!("刷新文件缓冲失败: {e}");
        let _ = report_upload_stream_complete(
            stream_client,
            server_url,
            host_id,
            host_secret,
            stream_id,
            json!({
                "status": "error",
                "reason": "file_flush_failed",
                "error": msg,
            }),
        )
        .await;
        return ("error".to_string(), msg);
    }
    drop(out_file);

    // On Windows, `rename` fails if destination already exists; remove old target first before atomic rename
    if final_target.exists() {
        let _ = tokio::fs::remove_file(&final_target).await;
    }
    if let Err(e) = tokio::fs::rename(&tmp_path, &final_target).await {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        let msg = format!("落盘重命名目标文件失败: {e}");
        let _ = report_upload_stream_complete(
            stream_client,
            server_url,
            host_id,
            host_secret,
            stream_id,
            json!({
                "status": "error",
                "reason": "file_rename_failed",
                "error": msg,
            }),
        )
        .await;
        return ("error".to_string(), msg);
    }

    let final_path_str = final_target.to_string_lossy().to_string();
    let _ = report_upload_stream_complete(
        stream_client,
        server_url,
        host_id,
        host_secret,
        stream_id,
        json!({
            "status": "ok",
            "path": final_path_str,
            "filename": clean_name,
            "bytes": bytes_written,
        }),
    )
    .await;

    (
        "ok".to_string(),
        format!("流式接收 {clean_name} ({bytes_written} B)"),
    )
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
    if let Some(ref cwd_val) = result.cwd {
        if !cwd_val.trim().is_empty() {
            body["cwd"] = json!(cwd_val);
        }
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
/// Returns the stricter (lower-privilege) of local config permission vs incoming call permission
/// so a dispatched call can NEVER escalate beyond the local Windows client's permission ceiling.
pub fn clamp_strictest_permission(local: &PermissionMode, incoming: &PermissionMode) -> PermissionMode {
    fn rank(m: &PermissionMode) -> u8 {
        match m {
            PermissionMode::ReadOnly => 0,
            PermissionMode::WorkspaceStandard => 1,
            PermissionMode::FullUnrestricted => 2,
        }
    }
    if rank(local) <= rank(incoming) {
        local.clone()
    } else {
        incoming.clone()
    }
}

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
        let stream_client = build_stream_http_client();
        let exec_semaphore = Arc::new(Semaphore::new(6));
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
                                    let act_lower = call.action.trim().to_ascii_lowercase();
                                    if act_lower == "file_download_stream" {
                                        let sid = call.args.get("stream_id").and_then(|v| v.as_str()).unwrap_or("").trim();
                                        report_download_stream_error(
                                            &stream_client,
                                            &live_cfg.server_url,
                                            live_cfg.host_id.trim(),
                                            host_secret.trim(),
                                            sid,
                                            403,
                                            "host_paused_locally",
                                            "本机桥接当前处于暂停状态，已拒绝文件读取",
                                        )
                                        .await;
                                    } else if act_lower == "file_upload_stream" {
                                        let sid = call.args.get("stream_id").and_then(|v| v.as_str()).unwrap_or("").trim();
                                        let _ = report_upload_stream_complete(
                                            &stream_client,
                                            &live_cfg.server_url,
                                            live_cfg.host_id.trim(),
                                            host_secret.trim(),
                                            sid,
                                            json!({
                                                "status": "denied",
                                                "reason": "host_paused_locally",
                                                "error": "本机桥接当前处于暂停状态，已拒绝文件上传",
                                            }),
                                        )
                                        .await;
                                    } else {
                                        let denied = BridgeExecutionResult {
                                            call_id: call.call_id.clone(),
                                            status: "denied".to_string(),
                                            exit_code: None,
                                            duration_ms: 0,
                                            truncated: false,
                                            output: String::new(),
                                            stderr: "本机桥接当前处于暂停状态，已拒绝执行远端指令".to_string(),
                                            reason: "host_paused_locally".to_string(),
                                            cwd: None,
                                        };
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
                                    }
                                    {
                                        let mut w = worker_arc.lock().await;
                                        w.push_log(&call.call_id, &call.action, "denied", "本机已暂停接入，拒绝执行", 0);
                                    }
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

                                // 2. Verify incoming server HMAC-SHA256 & ±30s timestamp whenever salt/mac_key is configured
                                if !mac_key.is_empty() {
                                    let skew = (now_ms() - call.timestamp).abs();
                                    let expected = compute_bridge_hmac(
                                        &mac_key,
                                        &call.call_id,
                                        &call.timestamp.to_string(),
                                        &call.nonce,
                                        &call.action,
                                        &call.args,
                                    );
                                    if call.signature.is_empty()
                                        || skew > HMAC_WINDOW_MS
                                        || !constant_time_eq(&expected, &call.signature)
                                    {
                                        let act_lower = call.action.trim().to_ascii_lowercase();
                                        if act_lower == "file_download_stream" {
                                            let sid = call.args.get("stream_id").and_then(|v| v.as_str()).unwrap_or("").trim();
                                            report_download_stream_error(
                                                &stream_client,
                                                &live_cfg.server_url,
                                                live_cfg.host_id.trim(),
                                                host_secret.trim(),
                                                sid,
                                                403,
                                                "invalid_server_hmac",
                                                "Master 下发流式下载指令 HMAC 签名校验失败",
                                            )
                                            .await;
                                        } else if act_lower == "file_upload_stream" {
                                            let sid = call.args.get("stream_id").and_then(|v| v.as_str()).unwrap_or("").trim();
                                            let _ = report_upload_stream_complete(
                                                &stream_client,
                                                &live_cfg.server_url,
                                                live_cfg.host_id.trim(),
                                                host_secret.trim(),
                                                sid,
                                                json!({
                                                    "status": "denied",
                                                    "reason": "invalid_server_hmac",
                                                    "error": "Master 下发流式上传指令 HMAC 签名校验失败",
                                                }),
                                            )
                                            .await;
                                        } else {
                                            let denied = BridgeExecutionResult {
                                                call_id: call.call_id.clone(),
                                                status: "denied".to_string(),
                                                exit_code: None,
                                                duration_ms: 0,
                                                truncated: false,
                                                output: String::new(),
                                                stderr: "Master 下发指令 HMAC 签名或时间戳校验失败".to_string(),
                                                reason: "invalid_server_hmac".to_string(),
                                                cwd: None,
                                            };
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
                                        }
                                        {
                                            let mut w = worker_arc.lock().await;
                                            w.push_log(&call.call_id, &call.action, "denied", "HMAC 验签失败", 0);
                                        }
                                        on_status_change();
                                        continue;
                                    }
                                }

                                // 2b. Zero-disk streaming file transfer actions run concurrently in dedicated tokio tasks so large files NEVER stall terminal commands!
                                let act_lower = call.action.trim().to_ascii_lowercase();
                                if act_lower == "file_download_stream" || act_lower == "file_upload_stream" {
                                    let incoming_perm = if !call.permission_mode.is_empty() {
                                        PermissionMode::from_wire(&call.permission_mode)
                                    } else {
                                        live_cfg.permission_mode.clone()
                                    };
                                    let eff_perm = clamp_strictest_permission(&live_cfg.permission_mode, &incoming_perm);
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
                                    let sc = stream_client.clone();
                                    let s_url = live_cfg.server_url.clone();
                                    let s_hid = live_cfg.host_id.trim().to_string();
                                    let s_sec = host_secret.trim().to_string();
                                    let s_args = call.args.clone();
                                    let s_cid = call.call_id.clone();
                                    let s_act = act_lower.clone();
                                    let w_arc = Arc::clone(&worker_arc);
                                    let on_ch = Arc::clone(&on_status_change);
                                    tokio::spawn(async move {
                                        let started = std::time::Instant::now();
                                        let (st, summary) = if s_act == "file_download_stream" {
                                            handle_file_download_stream(
                                                &sc,
                                                &s_url,
                                                &s_hid,
                                                &s_sec,
                                                &s_args,
                                                &eff_perm,
                                                &eff_ws,
                                                &sandbox_root,
                                            )
                                            .await
                                        } else {
                                            handle_file_upload_stream(
                                                &sc,
                                                &s_url,
                                                &s_hid,
                                                &s_sec,
                                                &s_args,
                                                &eff_perm,
                                                &eff_ws,
                                                &sandbox_root,
                                            )
                                            .await
                                        };
                                        {
                                            let mut w = w_arc.lock().await;
                                            w.executed_count += 1;
                                            w.push_log(
                                                &s_cid,
                                                &s_act,
                                                &st,
                                                &summary,
                                                started.elapsed().as_millis() as u64,
                                            );
                                        }
                                        on_ch();
                                    });
                                    continue;
                                }

                                // 3. Dispatch command execution concurrently (bounded by semaphore) so a long foreground `shell_exec`
                                // NEVER freezes the HTTP poll loop or starves concurrent `ping` / `fs_read` / file streams!
                                {
                                    let mut w = worker_arc.lock().await;
                                    if !w.in_flight.insert(idem_key.clone()) {
                                        continue;
                                    }
                                }
                                let incoming_perm = if !call.permission_mode.is_empty() {
                                    PermissionMode::from_wire(&call.permission_mode)
                                } else {
                                    live_cfg.permission_mode.clone()
                                };
                                let eff_perm = clamp_strictest_permission(&live_cfg.permission_mode, &incoming_perm);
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
                                let exec_client = client.clone();
                                let exec_sem = Arc::clone(&exec_semaphore);
                                let exec_config_arc = Arc::clone(&config_arc);
                                let exec_worker_arc = Arc::clone(&worker_arc);
                                let exec_on_ch = Arc::clone(&on_status_change);
                                let exec_server_url = live_cfg.server_url.clone();
                                let exec_host_id = live_cfg.host_id.trim().to_string();
                                let exec_device_name = live_cfg.device_name.clone();
                                let exec_host_secret = host_secret.trim().to_string();
                                let exec_mac_key = mac_key.clone();
                                tokio::spawn(async move {
                                    let _permit = match exec_sem.acquire_owned().await {
                                        Ok(p) => p,
                                        Err(_) => {
                                            let mut w = exec_worker_arc.lock().await;
                                            w.in_flight.remove(&idem_key);
                                            return;
                                        }
                                    };
                                    // Re-check live pause / host-binding AFTER waiting for semaphore permit so
                                    // hitting Pause or switching host blocks queued commands immediately!
                                    let (live_paused, host_changed) = {
                                        let cur = exec_config_arc.lock().await;
                                        (
                                            cur.paused,
                                            cur.host_id.trim() != exec_host_id || cur.server_url != exec_server_url,
                                        )
                                    };
                                    if host_changed {
                                        let mut w = exec_worker_arc.lock().await;
                                        w.in_flight.remove(&idem_key);
                                        return;
                                    }
                                    let (result, cacheable) = if live_paused {
                                        (
                                            BridgeExecutionResult {
                                                call_id: call.call_id.clone(),
                                                status: "denied".to_string(),
                                                exit_code: None,
                                                duration_ms: 0,
                                                truncated: false,
                                                output: String::new(),
                                                stderr: "本机桥接当前处于暂停状态，已拒绝执行远端指令".to_string(),
                                                reason: "host_paused_locally".to_string(),
                                                cwd: None,
                                            },
                                            false,
                                        )
                                    } else {
                                        (
                                            execute_bridge_action_scoped(
                                                &call.call_id,
                                                &call.action,
                                                &call.args,
                                                &eff_perm,
                                                &eff_ws,
                                                &sandbox_root,
                                                &exec_device_name,
                                            )
                                            .await,
                                            true,
                                        )
                                    };

                                    {
                                        let mut w = exec_worker_arc.lock().await;
                                        w.in_flight.remove(&idem_key);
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
                                    exec_on_ch();

                                    if let Err(err) = post_result_to_master(
                                        &exec_client,
                                        &exec_server_url,
                                        &exec_host_id,
                                        &exec_host_secret,
                                        &exec_mac_key,
                                        &call.dispatch_id,
                                        &result,
                                    )
                                    .await
                                    {
                                        let mut w = exec_worker_arc.lock().await;
                                        w.last_error = err.clone();
                                        w.push_log(&call.call_id, &call.action, "error", &err, 0);
                                        drop(w);
                                        exec_on_ch();
                                    }
                                });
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

    #[test]
    fn clamp_strictest_permission_never_escalates_above_local_ceiling() {
        assert_eq!(
            clamp_strictest_permission(&PermissionMode::ReadOnly, &PermissionMode::FullUnrestricted),
            PermissionMode::ReadOnly
        );
        assert_eq!(
            clamp_strictest_permission(&PermissionMode::ReadOnly, &PermissionMode::WorkspaceStandard),
            PermissionMode::ReadOnly
        );
        assert_eq!(
            clamp_strictest_permission(&PermissionMode::WorkspaceStandard, &PermissionMode::FullUnrestricted),
            PermissionMode::WorkspaceStandard
        );
        assert_eq!(
            clamp_strictest_permission(&PermissionMode::WorkspaceStandard, &PermissionMode::ReadOnly),
            PermissionMode::ReadOnly
        );
        assert_eq!(
            clamp_strictest_permission(&PermissionMode::FullUnrestricted, &PermissionMode::ReadOnly),
            PermissionMode::ReadOnly
        );
        assert_eq!(
            clamp_strictest_permission(&PermissionMode::FullUnrestricted, &PermissionMode::WorkspaceStandard),
            PermissionMode::WorkspaceStandard
        );
        assert_eq!(
            clamp_strictest_permission(&PermissionMode::FullUnrestricted, &PermissionMode::FullUnrestricted),
            PermissionMode::FullUnrestricted
        );
    }

    #[tokio::test]
    async fn streaming_download_and_upload_enforce_permissions_sandbox_and_byte_integrity() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path().join("sandbox");
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let ws_str = ws.to_string_lossy().to_string();

        // Write binary PNG-like payload with Chinese filename inside sandbox + secret outside sandbox
        let png_bytes: Vec<u8> = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x01, 0x02, 0xFF, 0xFE];
        std::fs::write(ws.join("测试截图.png"), &png_bytes).unwrap();
        std::fs::write(outside.join("secret.txt"), b"TOP_SECRET").unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_url = format!("http://{addr}");

        let upload_payload = b"STREAMED_UPLOAD_BINARY_\x00\x01\x02_\xE4\xB8\xAD\xE6\x96\x87".to_vec();
        let upload_payload_srv = upload_payload.clone();

        // Lightweight mock HTTP server capturing raw requests cleanly
        let captured = Arc::new(Mutex::new(Vec::<(String, String, Vec<u8>)>::new()));
        let captured_srv = Arc::clone(&captured);

        let srv_task = tokio::spawn(async move {
            for _ in 0..6 {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let cap = Arc::clone(&captured_srv);
                let up_bytes = upload_payload_srv.clone();
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut tmp = [0u8; 4096];
                    let header_end;
                    loop {
                        let n = sock.read(&mut tmp).await.unwrap_or(0);
                        if n == 0 {
                            return;
                        }
                        buf.extend_from_slice(&tmp[..n]);
                        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            header_end = pos + 4;
                            break;
                        }
                    }
                    let hdr_str = String::from_utf8_lossy(&buf[..header_end]).to_string();
                    let first_line = hdr_str.lines().next().unwrap_or("").to_string();
                    let content_len: usize = hdr_str
                        .lines()
                        .find_map(|l| {
                            let low = l.to_ascii_lowercase();
                            low.strip_prefix("content-length:")
                                .and_then(|v| v.trim().parse::<usize>().ok())
                        })
                        .unwrap_or(0);
                    let mut body = buf[header_end..].to_vec();
                    while body.len() < content_len {
                        let n = sock.read(&mut tmp).await.unwrap_or(0);
                        if n == 0 {
                            break;
                        }
                        body.extend_from_slice(&tmp[..n]);
                    }
                    body.truncate(content_len);

                    let is_pull = (first_line.starts_with("POST /api/bridge/internal/stream-upload/")
                        || first_line.starts_with("GET /api/bridge/internal/stream-upload/"))
                        && !first_line.contains("/complete");
                    cap.lock().await.push((first_line, hdr_str, body));

                    if is_pull {
                        let resp_hdr = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            up_bytes.len()
                        );
                        let _ = sock.write_all(resp_hdr.as_bytes()).await;
                        let _ = sock.write_all(&up_bytes).await;
                    } else {
                        let ok_body = r#"{"ok":true}"#;
                        let resp_hdr = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            ok_body.len(),
                            ok_body
                        );
                        let _ = sock.write_all(resp_hdr.as_bytes()).await;
                    }
                });
            }
        });

        let client = build_stream_http_client();

        // 1. Valid streaming download of Chinese PNG inside sandbox (even in read_only!)
        let (st1, _) = handle_file_download_stream(
            &client,
            &server_url,
            "host_1",
            "sec_1",
            &json!({ "stream_id": "st_dl_ok", "path": "测试截图.png" }),
            &PermissionMode::ReadOnly,
            &ws_str,
            &ws_str,
        )
        .await;
        assert_eq!(st1, "ok");

        // 2. Sandbox escape `../outside/secret.txt` MUST be denied with 403
        let (st2, _) = handle_file_download_stream(
            &client,
            &server_url,
            "host_1",
            "sec_1",
            &json!({ "stream_id": "st_dl_esc", "path": "../outside/secret.txt" }),
            &PermissionMode::WorkspaceStandard,
            &ws_str,
            &ws_str,
        )
        .await;
        assert_eq!(st2, "denied");

        // 3. Upload under ReadOnly MUST be denied immediately without touching disk
        let (st3, reason3) = handle_file_upload_stream(
            &client,
            &server_url,
            "host_1",
            "sec_1",
            &json!({ "stream_id": "st_ul_ro", "dir": ".", "filename": "blocked.bin" }),
            &PermissionMode::ReadOnly,
            &ws_str,
            &ws_str,
        )
        .await;
        assert_eq!(st3, "denied");
        assert_eq!(reason3, "read_only_mode_denied");
        assert!(!ws.join("blocked.bin").exists());

        // 4. Upload escape `../outside` under WorkspaceStandard MUST be denied
        let (st4, _) = handle_file_upload_stream(
            &client,
            &server_url,
            "host_1",
            "sec_1",
            &json!({ "stream_id": "st_ul_esc", "dir": "../outside", "filename": "evil.bin" }),
            &PermissionMode::WorkspaceStandard,
            &ws_str,
            &ws_str,
        )
        .await;
        assert_eq!(st4, "denied");
        assert!(!outside.join("evil.bin").exists());

        // 5. Valid streaming upload under WorkspaceStandard writes exact binary payload with Chinese filename!
        let (st5, _) = handle_file_upload_stream(
            &client,
            &server_url,
            "host_1",
            "sec_1",
            &json!({ "stream_id": "st_ul_ok", "dir": "nested", "filename": "上传文件.bin" }),
            &PermissionMode::WorkspaceStandard,
            &ws_str,
            &ws_str,
        )
        .await;
        assert_eq!(st5, "ok");
        let saved_bytes = std::fs::read(ws.join("nested").join("上传文件.bin")).unwrap();
        assert_eq!(saved_bytes, upload_payload);

        srv_task.abort();
        let reqs = captured.lock().await;
        let dl_ok = reqs
            .iter()
            .find(|(line, _, _)| line.contains("/stream-download/st_dl_ok"))
            .expect("missing st_dl_ok request");
        assert_eq!(dl_ok.2, png_bytes);
        assert!(dl_ok.1.to_ascii_lowercase().contains("x-bridge-content-type: image/png"));
        assert!(dl_ok.1.to_ascii_lowercase().contains("x-bridge-file-name: "));

        let dl_esc = reqs
            .iter()
            .find(|(line, _, _)| line.contains("/stream-download/st_dl_esc"))
            .expect("missing st_dl_esc request");
        assert!(dl_esc.1.to_ascii_lowercase().contains("x-bridge-stream-status: 403"));
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn streaming_blocks_ntfs_junction_escape_existing_dir_overwrite_and_handles_empty_file() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path().join("sandbox");
        let outside = dir.path().join("outside");
        let existing_sub = ws.join("existing_dir");
        std::fs::create_dir_all(&existing_sub).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("secret.txt"), b"OUTSIDE_SECRET").unwrap();
        std::fs::write(ws.join("empty.bin"), b"").unwrap();

        let junc = ws.join("junc_out");
        let st_mk = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J", &junc.to_string_lossy(), &outside.to_string_lossy()])
            .status()
            .unwrap();
        assert!(st_mk.success());

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_url = format!("http://{addr}");
        let captured = Arc::new(Mutex::new(Vec::<(String, String, Vec<u8>)>::new()));
        let captured_srv = Arc::clone(&captured);

        let srv_task = tokio::spawn(async move {
            for _ in 0..8 {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let cap = Arc::clone(&captured_srv);
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut tmp = [0u8; 4096];
                    let header_end;
                    loop {
                        let n = sock.read(&mut tmp).await.unwrap_or(0);
                        if n == 0 {
                            return;
                        }
                        buf.extend_from_slice(&tmp[..n]);
                        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            header_end = pos + 4;
                            break;
                        }
                    }
                    let hdr_str = String::from_utf8_lossy(&buf[..header_end]).to_string();
                    let first_line = hdr_str.lines().next().unwrap_or("").to_string();
                    let content_len: usize = hdr_str
                        .lines()
                        .find_map(|l| {
                            let low = l.to_ascii_lowercase();
                            low.strip_prefix("content-length:")
                                .and_then(|v| v.trim().parse::<usize>().ok())
                        })
                        .unwrap_or(0);
                    let mut body = buf[header_end..].to_vec();
                    while body.len() < content_len {
                        let n = sock.read(&mut tmp).await.unwrap_or(0);
                        if n == 0 {
                            break;
                        }
                        body.extend_from_slice(&tmp[..n]);
                    }
                    body.truncate(content_len);
                    cap.lock().await.push((first_line, hdr_str, body));
                    let ok_body = r#"{"ok":true}"#;
                    let resp_hdr = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        ok_body.len(),
                        ok_body
                    );
                    let _ = sock.write_all(resp_hdr.as_bytes()).await;
                });
            }
        });

        let client = build_stream_http_client();
        let ws_str = ws.to_string_lossy().to_string();

        // 1. Junction + nonexistent/.. download escape -> denied (403)
        let (st_dl_j, _) = handle_file_download_stream(
            &client,
            &server_url,
            "host_1",
            "sec_1",
            &json!({ "stream_id": "st_junc_dl", "path": "junc_out/nonexistent/../secret.txt" }),
            &PermissionMode::WorkspaceStandard,
            &ws_str,
            &ws_str,
        )
        .await;
        assert_eq!(st_dl_j, "denied");

        // 2. Junction + nonexistent/.. upload escape -> denied (403)
        let (st_ul_j, _) = handle_file_upload_stream(
            &client,
            &server_url,
            "host_1",
            "sec_1",
            &json!({ "stream_id": "st_junc_ul", "dir": "junc_out/nonexistent/..", "filename": "pwn.txt" }),
            &PermissionMode::WorkspaceStandard,
            &ws_str,
            &ws_str,
        )
        .await;
        assert_eq!(st_ul_j, "denied");
        assert!(!outside.join("pwn.txt").exists());

        // 3. Uploading over an existing directory fails fast with target_is_directory WITHOUT calling GET pull!
        let (st_dir, reason_dir) = handle_file_upload_stream(
            &client,
            &server_url,
            "host_1",
            "sec_1",
            &json!({ "stream_id": "st_ul_dir", "dir": ".", "filename": "existing_dir" }),
            &PermissionMode::WorkspaceStandard,
            &ws_str,
            &ws_str,
        )
        .await;
        assert_eq!(st_dir, "error");
        assert_eq!(reason_dir, "target_is_directory");

        // 4. Zero-byte file streaming download succeeds cleanly with 0 bytes!
        let (st_empty, _) = handle_file_download_stream(
            &client,
            &server_url,
            "host_1",
            "sec_1",
            &json!({ "stream_id": "st_dl_empty", "path": "empty.bin" }),
            &PermissionMode::ReadOnly,
            &ws_str,
            &ws_str,
        )
        .await;
        assert_eq!(st_empty, "ok");

        srv_task.abort();
        let reqs = captured.lock().await;
        assert!(
            !reqs.iter().any(|(line, _, _)| (line.starts_with("POST /api/bridge/internal/stream-upload/st_ul_dir")
                || line.starts_with("GET /api/bridge/internal/stream-upload/st_ul_dir"))
                && !line.contains("/complete")),
            "Must NOT pull upload stream when target is already a directory"
        );
        let dl_empty = reqs
            .iter()
            .find(|(line, _, _)| line.contains("/stream-download/st_dl_empty"))
            .expect("missing st_dl_empty request");
        assert_eq!(dl_empty.2.len(), 0);

        let _ = std::process::Command::new("cmd").args(["/C", "rmdir", &junc.to_string_lossy()]).status();
    }

    #[tokio::test]
    async fn live_rust_worker_paired_with_real_nodejs_bridge_server_e2e() {
        use std::io::{BufRead, BufReader};
        use std::process::Stdio;

        // Locate repo's `server/` directory relative to CARGO_MANIFEST_DIR (`desktop/src-tauri`)
        let manifest_dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let server_dir = manifest_dir
            .parent()
            .and_then(|p| p.parent())
            .map(|p| p.join("server"))
            .unwrap_or_default();
        if !server_dir.join("node_modules").exists() {
            // Skip gracefully in isolated Cargo-only builds without Node deps installed
            return;
        }

        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path().join("sandbox");
        let sub = ws.join("sub_live");
        std::fs::create_dir_all(&sub).unwrap();
        let png_bytes: Vec<u8> = vec![
            0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, b'I', b'H', b'D', b'R',
            0x01, 0x02, 0x03, 0xFF, 0xFE,
        ];
        std::fs::write(sub.join("测试截图.png"), &png_bytes).unwrap();
        std::fs::write(sub.join("empty.bin"), b"").unwrap();
        let ws_str = ws.to_string_lossy().to_string();

        let node_script = r#"
import http from "node:http";
import express from "express";
import { DatabaseSync } from "node:sqlite";
import { ensureBridgeAndMigrationSchema } from "./src/db.mjs";
import { createBridgeStore } from "./src/bridge-store.mjs";
import { createBridgeGateway } from "./src/bridge-gateway.mjs";
import { createBridgeRouter } from "./src/bridge-routes.mjs";

const ws = process.env.TEST_WS;
const db = new DatabaseSync(":memory:");
ensureBridgeAndMigrationSchema(db);
const store = createBridgeStore(db);
const gw = createBridgeGateway({ bridgeStore: store, nodeType: "master" });
const bound = store.registerOrBindHost({
  ownerUserId: "u_live",
  deviceName: "WIN-REAL-RUST",
  osVersion: "Windows 11",
  workspaceDir: ws,
  permissionMode: "workspace_standard",
});
store.touchHostHeartbeat(bound.host.hostId);
const tok = store.createAccessToken({
  hostId: bound.host.hostId,
  ownerUserId: "u_live",
  tokenType: "tmp",
  ttlMs: 3600_000,
});
const app = express();
app.use(createBridgeRouter({ bridgeStore: store, bridgeGateway: gw, requireAuth: (_q, _s, n) => n(), nodeType: "master" }));
const srv = http.createServer(app);
srv.listen(0, "127.0.0.1", () => {
  const { port } = srv.address();
  process.stdout.write(JSON.stringify({
    baseUrl: `http://127.0.0.1:${port}`,
    hostId: bound.host.hostId,
    hostSecret: bound.hostSecret,
    hostSecretSalt: bound.hostSecretSalt,
    token: tok.plaintextToken,
  }) + "\n");
});
process.stdin.resume();
process.stdin.on("end", () => {
  gw.dispose();
  srv.closeAllConnections?.();
  srv.close(() => process.exit(0));
});
"#;

        let mut node_child = std::process::Command::new("node")
            .args(["--input-type=module", "-e", node_script])
            .current_dir(&server_dir)
            .env("TEST_WS", &ws_str)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("failed to spawn real Node.js bridge server");

        let mut ready_line = String::new();
        {
            let mut reader = BufReader::new(node_child.stdout.take().unwrap());
            reader.read_line(&mut ready_line).unwrap();
        }
        let info: Value = serde_json::from_str(ready_line.trim())
            .unwrap_or_else(|e| panic!("invalid Node bootstrap JSON ({e}): {ready_line}"));
        let base_url = info["baseUrl"].as_str().unwrap().to_string();
        let host_id = info["hostId"].as_str().unwrap().to_string();
        let host_secret = info["hostSecret"].as_str().unwrap().to_string();
        let host_salt = info["hostSecretSalt"].as_str().unwrap().to_string();
        let token = info["token"].as_str().unwrap().to_string();
        let mac_key = derive_mac_key(&host_salt, &host_secret);

        // Spawn real Rust worker poll loop using exact production functions & HMAC verification!
        let stop_flag = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stop_w = Arc::clone(&stop_flag);
        let w_base = base_url.clone();
        let w_hid = host_id.clone();
        let w_sec = host_secret.clone();
        let w_mac = mac_key.clone();
        let w_ws = ws_str.clone();
        let worker_task = tokio::spawn(async move {
            let client = build_http_client();
            let stream_client = build_stream_http_client();
            while !stop_w.load(std::sync::atomic::Ordering::Relaxed) {
                let resp = match client
                    .post(format!("{w_base}/api/bridge/poll"))
                    .header("X-Bridge-Host-Id", &w_hid)
                    .header("X-Bridge-Host-Secret", &w_sec)
                    .json(&json!({ "hold_ms": 300, "max": 4, "workspace_dir": w_ws }))
                    .send()
                    .await
                {
                    Ok(r) if r.status().is_success() => r,
                    _ => break,
                };
                let parsed: PollResponse = match resp.json().await {
                    Ok(p) => p,
                    Err(_) => break,
                };
                for call in parsed.calls {
                    // Verify real server HMAC-SHA256 signature end-to-end!
                    let expected = compute_bridge_hmac(
                        &w_mac,
                        &call.call_id,
                        &call.timestamp.to_string(),
                        &call.nonce,
                        &call.action,
                        &call.args,
                    );
                    assert!(
                        !call.signature.is_empty() && constant_time_eq(&expected, &call.signature),
                        "Real server HMAC mismatch for action {}",
                        call.action
                    );
                    let eff_perm = clamp_strictest_permission(
                        &PermissionMode::WorkspaceStandard,
                        &PermissionMode::from_wire(&call.permission_mode),
                    );
                    let eff_ws = if !call.workspace_dir.trim().is_empty() {
                        call.workspace_dir.clone()
                    } else {
                        w_ws.clone()
                    };
                    let root = if !call.workspace_root.trim().is_empty() {
                        call.workspace_root.clone()
                    } else {
                        w_ws.clone()
                    };
                    let act = call.action.to_ascii_lowercase();
                    if act == "file_download_stream" {
                        let sc = stream_client.clone();
                        let u = w_base.clone();
                        let h = w_hid.clone();
                        let s = w_sec.clone();
                        let a = call.args.clone();
                        tokio::spawn(async move {
                            handle_file_download_stream(&sc, &u, &h, &s, &a, &eff_perm, &eff_ws, &root).await;
                        });
                    } else if act == "file_upload_stream" {
                        let sc = stream_client.clone();
                        let u = w_base.clone();
                        let h = w_hid.clone();
                        let s = w_sec.clone();
                        let a = call.args.clone();
                        tokio::spawn(async move {
                            handle_file_upload_stream(&sc, &u, &h, &s, &a, &eff_perm, &eff_ws, &root).await;
                        });
                    } else {
                        let res = execute_bridge_action_scoped(
                            &call.call_id,
                            &call.action,
                            &call.args,
                            &eff_perm,
                            &eff_ws,
                            &root,
                            "WIN-REAL-RUST",
                        )
                        .await;
                        post_result_to_master(&client, &w_base, &w_hid, &w_sec, &w_mac, &call.dispatch_id, &res)
                            .await
                            .expect("post_result_to_master with real HMAC failed");
                    }
                }
            }
        });

        let api = build_stream_http_client();

        // 1. PowerShell `cd sub_live` + UTF-8 Chinese output -> persists cwd on real Master!
        let r1: Value = api
            .post(format!("{base_url}/api/bridge/v1/exec"))
            .header("Authorization", format!("Bearer {token}"))
            .json(&json!({ "command": "cd sub_live; Write-Output 'LIVE_PS_中文成功'", "shell": "powershell" }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(r1["ok"], true, "r1 failed: {r1}");
        assert!(r1["result"]["output"].as_str().unwrap_or("").contains("LIVE_PS_中文成功"));
        assert!(r1["cwd"].as_str().unwrap_or("").to_ascii_lowercase().ends_with("sub_live"));

        // 2. CMD inherits persistent `sub_live` cwd with chcp 65001 UTF-8!
        let r2: Value = api
            .post(format!("{base_url}/api/bridge/v1/exec"))
            .header("Authorization", format!("Bearer {token}"))
            .json(&json!({ "command": "cd && echo LIVE_CMD_中文成功", "shell": "cmd" }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(r2["ok"], true, "r2 failed: {r2}");
        let r2_out = r2["result"]["output"].as_str().unwrap_or("");
        assert!(r2_out.to_ascii_lowercase().contains("sub_live"), "CMD did not inherit cwd: {r2_out}");
        assert!(r2_out.contains("LIVE_CMD_中文成功"), "CMD UTF-8 failed: {r2_out}");

        // 3. PowerShell failing native exit code 9 propagates cleanly through Master!
        let r3: Value = api
            .post(format!("{base_url}/api/bridge/v1/exec"))
            .header("Authorization", format!("Bearer {token}"))
            .json(&json!({ "command": "cmd /c exit 9", "shell": "powershell" }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(r3["ok"], false);
        assert_eq!(r3["result"]["status"], "error");
        assert_eq!(r3["result"]["exit_code"], 9);

        // 4. Real Rust ReaderStream -> Real Node.js pipeline -> Client inline PNG + 0-byte download!
        let dl_png = api
            .get(format!(
                "{base_url}/api/bridge/v1/file?token={}&path={}&inline=1",
                percent_encode_header(&token),
                percent_encode_header("测试截图.png")
            ))
            .send()
            .await
            .unwrap();
        assert_eq!(dl_png.status().as_u16(), 200);
        assert_eq!(dl_png.headers().get("content-type").unwrap().to_str().unwrap(), "image/png");
        assert!(dl_png.headers().get("content-disposition").unwrap().to_str().unwrap().starts_with("inline;"));
        assert_eq!(dl_png.bytes().await.unwrap().as_ref(), png_bytes.as_slice());

        let dl_zero = api
            .get(format!(
                "{base_url}/api/bridge/v1/file?token={}&path=empty.bin",
                percent_encode_header(&token)
            ))
            .send()
            .await
            .unwrap();
        assert_eq!(dl_zero.status().as_u16(), 200);
        assert_eq!(dl_zero.bytes().await.unwrap().len(), 0);

        // 5. Real Client -> Real Node.js pipeline -> Real Rust upload: package.json + 2MB binary!
        let pkg_body = r#"{"name":"real-rust-node-e2e","version":"1.5.2"}"#;
        let up_json: Value = api
            .post(format!("{base_url}/api/bridge/v1/upload?dir=.&filename=package.json"))
            .header("Authorization", format!("Bearer {token}"))
            .header("Content-Type", "application/octet-stream")
            .header("X-Bridge-Upload-Mode", "raw")
            .body(pkg_body)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(up_json["ok"], true, "up_json failed: {up_json}");
        assert_eq!(std::fs::read_to_string(sub.join("package.json")).unwrap(), pkg_body);

        let big_2mb: Vec<u8> = (0..(2 * 1024 * 1024)).map(|i| ((i * 31 + 7) & 0xFF) as u8).collect();
        let up_big: Value = api
            .post(format!(
                "{base_url}/api/bridge/v1/upload?dir=.&filename={}",
                percent_encode_header("大文件_2mb.bin")
            ))
            .header("Authorization", format!("Bearer {token}"))
            .header("Content-Type", "application/octet-stream")
            .header("X-Bridge-Upload-Mode", "raw")
            .body(big_2mb.clone())
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(up_big["ok"], true, "up_big failed: {up_big}");
        assert_eq!(up_big["bytes"].as_u64(), Some(big_2mb.len() as u64));
        assert_eq!(std::fs::read(sub.join("大文件_2mb.bin")).unwrap(), big_2mb);

        // Verify ZERO leftover .g2g_upload_*.tmp files in sub_live!
        let leftover_tmps: Vec<_> = std::fs::read_dir(&sub)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains(".g2g_upload_"))
            .collect();
        assert!(leftover_tmps.is_empty(), "leftover temp files: {:?}", leftover_tmps);

        stop_flag.store(true, std::sync::atomic::Ordering::Relaxed);
        drop(node_child.stdin.take());
        let _ = worker_task.await;
        let _ = node_child.wait();
    }
}
