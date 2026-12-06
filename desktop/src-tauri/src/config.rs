use crate::dpapi;
use chrono::Local;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use url::Url;

pub const CONFIG_DIR_ENV_VAR: &str = "GEMINI_DESKTOP_CONFIG_DIR";
pub const SUPPORTED_TRANSPORT_HTTP_POLL: &str = "http_poll";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PermissionMode {
    ReadOnly,
    WorkspaceStandard,
    FullUnrestricted,
}

impl Default for PermissionMode {
    fn default() -> Self {
        Self::WorkspaceStandard
    }
}

impl PermissionMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::ReadOnly => "read_only",
            Self::WorkspaceStandard => "workspace_standard",
            Self::FullUnrestricted => "full_unrestricted",
        }
    }

    pub fn from_wire(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "read_only" => Self::ReadOnly,
            "full_unrestricted" => Self::FullUnrestricted,
            _ => Self::WorkspaceStandard,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ConfigStatus {
    Ready,
    FirstRun,
    Unreadable,
    Corrupt,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConfigLoadReport {
    pub status: ConfigStatus,
    pub config_path: String,
    pub error: String,
    pub preserved_corrupt_path: Option<String>,
    pub secret_unreadable: bool,
    pub transport_coerced: bool,
}

impl ConfigLoadReport {
    pub fn ready(path: &Path) -> Self {
        Self {
            status: ConfigStatus::Ready,
            config_path: path.to_string_lossy().to_string(),
            error: String::new(),
            preserved_corrupt_path: None,
            secret_unreadable: false,
            transport_coerced: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DesktopConfig {
    /// Public server URL (e.g. https://gemini.example.com) — configurable on first launch & anytime
    pub server_url: String,
    /// Origin (scheme://host[:port]) that `host_id` + `host_secret_dpapi` are bound to.
    #[serde(default)]
    pub bound_server_origin: String,
    pub host_id: String,
    /// DPAPI-encrypted HOST_SECRET (NEVER stored in plaintext on disk!)
    pub host_secret_dpapi: String,
    pub host_secret_salt: String,
    pub device_name: String,
    pub workspace_dir: String,
    #[serde(default)]
    pub permission_mode: PermissionMode,
    #[serde(default = "default_access_scope")]
    pub access_scope: String,
    #[serde(default = "default_transport_mode")]
    pub transport_mode: String,
    #[serde(default)]
    pub paused: bool,
    /// Origin of the current pause state: "" (none), "local" (explicit user action on desktop), or "remote" (server-initiated).
    #[serde(default)]
    pub pause_source: String,
    /// True while an explicit local pause/resume change has NOT yet been acknowledged by the remote server.
    /// While true, stale `host.paused` values from `/api/bridge/poll` MUST NEVER overwrite local `paused`!
    #[serde(default)]
    pub pause_sync_pending: bool,
    #[serde(default = "default_panel_width")]
    pub panel_width: u32,
}

fn default_access_scope() -> String {
    "owner_only".to_string()
}

fn default_transport_mode() -> String {
    SUPPORTED_TRANSPORT_HTTP_POLL.to_string()
}

fn default_panel_width() -> u32 {
    380
}

impl Default for DesktopConfig {
    fn default() -> Self {
        let dev = hostname::get()
            .ok()
            .and_then(|s| s.into_string().ok())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "Windows-PC".to_string());
        let default_ws = dirs::home_dir()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|| "C:\\".to_string());
        Self {
            server_url: String::new(),
            bound_server_origin: String::new(),
            host_id: String::new(),
            host_secret_dpapi: String::new(),
            host_secret_salt: String::new(),
            device_name: dev,
            workspace_dir: default_ws,
            permission_mode: PermissionMode::WorkspaceStandard,
            access_scope: default_access_scope(),
            transport_mode: default_transport_mode(),
            paused: false,
            pause_source: String::new(),
            pause_sync_pending: false,
            panel_width: default_panel_width(),
        }
    }
}

/// Normalizes configured transport mode to what this desktop client actually supports.
/// Returns `(normalized_mode, was_coerced_from_unsupported)`.
pub fn normalize_transport_mode(raw: &str) -> (String, bool) {
    let t = raw.trim().to_ascii_lowercase();
    if t.is_empty() || t == SUPPORTED_TRANSPORT_HTTP_POLL {
        (SUPPORTED_TRANSPORT_HTTP_POLL.to_string(), false)
    } else {
        (SUPPORTED_TRANSPORT_HTTP_POLL.to_string(), true)
    }
}

impl DesktopConfig {
    pub fn server_origin(&self) -> String {
        normalize_server_url(&self.server_url).unwrap_or_default()
    }

    pub fn has_server_url(&self) -> bool {
        normalize_server_url(&self.server_url).is_ok()
    }

    pub fn has_host_credentials(&self) -> bool {
        !self.host_id.trim().is_empty() && !self.host_secret_dpapi.trim().is_empty()
    }

    /// True ONLY when server URL is valid, host credentials exist, AND `bound_server_origin` matches
    /// the current normalized server origin (preventing credential reuse across different servers).
    pub fn credentials_match_server(&self) -> bool {
        if !self.has_server_url() || !self.has_host_credentials() {
            return false;
        }
        let cur = self.server_origin();
        let bound = normalize_server_url(&self.bound_server_origin).unwrap_or_default();
        !cur.is_empty() && !bound.is_empty() && cur.eq_ignore_ascii_case(&bound)
    }

    pub fn clear_host_credentials(&mut self) {
        self.host_id.clear();
        self.host_secret_dpapi.clear();
        self.host_secret_salt.clear();
        self.bound_server_origin.clear();
        self.pause_sync_pending = false;
        if self.pause_source == "remote" {
            self.paused = false;
            self.pause_source.clear();
        }
    }

    pub fn set_host_secret_plaintext(&mut self, plaintext: &str) -> Result<(), String> {
        let trimmed = plaintext.trim();
        if trimmed.is_empty() {
            self.host_secret_dpapi.clear();
            return Ok(());
        }
        self.host_secret_dpapi = dpapi::protect_secret(trimmed)?;
        Ok(())
    }

    pub fn decrypt_host_secret(&self) -> Result<String, String> {
        if self.host_secret_dpapi.trim().is_empty() {
            return Ok(String::new());
        }
        dpapi::unprotect_secret(&self.host_secret_dpapi)
    }
}

/// Public DTO sent to the local shell UI — NEVER exposes `host_secret_dpapi` or plaintext secret!
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PublicConfigDto {
    pub server_url: String,
    pub bound_server_origin: String,
    pub credentials_bound_to_current_server: bool,
    pub host_id: String,
    pub has_host_secret: bool,
    pub has_secret_salt: bool,
    pub device_name: String,
    pub workspace_dir: String,
    pub permission_mode: PermissionMode,
    pub access_scope: String,
    pub transport_mode: String,
    pub supported_transports: Vec<String>,
    pub paused: bool,
    pub pause_source: String,
    pub pause_sync_pending: bool,
}

impl From<&DesktopConfig> for PublicConfigDto {
    fn from(c: &DesktopConfig) -> Self {
        Self {
            server_url: c.server_url.clone(),
            bound_server_origin: c.bound_server_origin.clone(),
            credentials_bound_to_current_server: c.credentials_match_server(),
            host_id: c.host_id.clone(),
            has_host_secret: !c.host_secret_dpapi.trim().is_empty(),
            has_secret_salt: !c.host_secret_salt.trim().is_empty(),
            device_name: c.device_name.clone(),
            workspace_dir: c.workspace_dir.clone(),
            permission_mode: c.permission_mode.clone(),
            access_scope: c.access_scope.clone(),
            transport_mode: normalize_transport_mode(&c.transport_mode).0,
            supported_transports: vec![SUPPORTED_TRANSPORT_HTTP_POLL.to_string()],
            paused: c.paused,
            pause_source: c.pause_source.clone(),
            pause_sync_pending: c.pause_sync_pending,
        }
    }
}

pub fn sanitize_workspace_dir(raw: &str) -> String {
    let mut s = raw.trim();
    while s.len() >= 2
        && ((s.starts_with('"') && s.ends_with('"')) || (s.starts_with('\'') && s.ends_with('\'')))
    {
        s = s[1..s.len() - 1].trim();
    }
    s.to_string()
}

fn is_local_or_lan_host(host: &str) -> bool {
    let h = host.trim().trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
    if h == "localhost" || h == "127.0.0.1" || h == "::1" || h.ends_with(".local") || h.ends_with(".lan") {
        return true;
    }
    if let Ok(ip) = h.parse::<std::net::Ipv4Addr>() {
        let oct = ip.octets();
        return oct[0] == 10
            || oct[0] == 127
            || (oct[0] == 192 && oct[1] == 168)
            || (oct[0] == 172 && (16..=31).contains(&oct[1]));
    }
    false
}

pub fn normalize_server_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("服务器地址不能为空".to_string());
    }
    let lower = trimmed.to_ascii_lowercase();
    let with_scheme = if lower.starts_with("http://") || lower.starts_with("https://") {
        trimmed.to_string()
    } else if trimmed.contains("://") {
        return Err("仅支持 http:// 或 https:// 服务器地址".to_string());
    } else {
        let host_part = trimmed
            .split(['/', '?', '#'])
            .next()
            .unwrap_or("")
            .split('@')
            .last()
            .unwrap_or("");
        let bare_host = if host_part.starts_with('[') {
            host_part.split(']').next().unwrap_or(host_part)
        } else {
            host_part.split(':').next().unwrap_or(host_part)
        };
        let scheme = if is_local_or_lan_host(bare_host) {
            "http"
        } else {
            "https"
        };
        format!("{scheme}://{trimmed}")
    };
    let parsed = Url::parse(&with_scheme).map_err(|e| format!("服务器地址格式无效: {e}"))?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("仅支持 http:// 或 https:// 服务器地址".to_string());
    }
    if parsed.host_str().is_none() {
        return Err("服务器地址缺少主机名".to_string());
    }
    // Strip any accidental path / query / #hash (e.g. copied from #/chat/xxx) so API endpoints resolve at origin
    let origin = parsed.origin().ascii_serialization();
    if origin == "null" || origin.is_empty() {
        return Err("服务器地址缺少有效主机名".to_string());
    }
    Ok(origin.trim_end_matches('/').to_string())
}

pub fn default_config_path() -> PathBuf {
    if let Ok(custom_dir) = std::env::var(CONFIG_DIR_ENV_VAR) {
        let trimmed = custom_dir.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("config.json");
        }
    }
    dirs::config_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("GeminiDesktop")
        .join("config.json")
}

pub fn has_custom_config_dir() -> bool {
    std::env::var(CONFIG_DIR_ENV_VAR)
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false)
}

/// Loads desktop configuration while strictly distinguishing:
/// - `FirstRun`: config file does not exist (`NotFound`).
/// - `Unreadable`: I/O or permission error preventing read (file NOT treated as first run).
/// - `Corrupt`: file exists and was read, but UTF-8/JSON/schema is invalid (corrupt file preserved untouched!).
/// - `Ready`: valid configuration loaded.
pub fn load_config_detailed(path: &Path) -> (DesktopConfig, ConfigLoadReport) {
    let path_str = path.to_string_lossy().to_string();
    let bytes = match fs::read(path) {
        Ok(b) => b,
        Err(err) if err.kind() == ErrorKind::NotFound => {
            return (
                DesktopConfig::default(),
                ConfigLoadReport {
                    status: ConfigStatus::FirstRun,
                    config_path: path_str,
                    error: String::new(),
                    preserved_corrupt_path: None,
                    secret_unreadable: false,
                    transport_coerced: false,
                },
            );
        }
        Err(err) => {
            return (
                DesktopConfig::default(),
                ConfigLoadReport {
                    status: ConfigStatus::Unreadable,
                    config_path: path_str,
                    error: format!("无法读取配置文件: {err}"),
                    preserved_corrupt_path: None,
                    secret_unreadable: false,
                    transport_coerced: false,
                },
            );
        }
    };

    let raw_text = match String::from_utf8(bytes) {
        Ok(s) => s,
        Err(err) => {
            return (
                DesktopConfig::default(),
                ConfigLoadReport {
                    status: ConfigStatus::Corrupt,
                    config_path: path_str.clone(),
                    error: format!("配置文件编码损坏（非有效 UTF-8）: {err}"),
                    preserved_corrupt_path: Some(path_str),
                    secret_unreadable: false,
                    transport_coerced: false,
                },
            );
        }
    };

    let text = raw_text.strip_prefix('\u{feff}').unwrap_or(&raw_text);
    if text.trim().is_empty() {
        return (
            DesktopConfig::default(),
            ConfigLoadReport {
                status: ConfigStatus::Corrupt,
                config_path: path_str.clone(),
                error: "配置文件为空内容（可能上次写入中断）".to_string(),
                preserved_corrupt_path: Some(path_str),
                secret_unreadable: false,
                transport_coerced: false,
            },
        );
    }

    let mut cfg = match serde_json::from_str::<DesktopConfig>(text) {
        Ok(c) => c,
        Err(err) => {
            return (
                DesktopConfig::default(),
                ConfigLoadReport {
                    status: ConfigStatus::Corrupt,
                    config_path: path_str.clone(),
                    error: format!("配置文件 JSON 损坏: {err}"),
                    preserved_corrupt_path: Some(path_str),
                    secret_unreadable: false,
                    transport_coerced: false,
                },
            );
        }
    };

    // Validate stored server_url when non-empty
    if !cfg.server_url.trim().is_empty() {
        match normalize_server_url(&cfg.server_url) {
            Ok(norm) => cfg.server_url = norm,
            Err(err) => {
                return (
                    DesktopConfig::default(),
                    ConfigLoadReport {
                        status: ConfigStatus::Corrupt,
                        config_path: path_str.clone(),
                        error: format!("配置文件中的服务器地址无效: {err}"),
                        preserved_corrupt_path: Some(path_str),
                        secret_unreadable: false,
                        transport_coerced: false,
                    },
                );
            }
        }
    }

    // Normalize unsupported transport values (e.g. legacy "wss") honestly to "http_poll"
    let (norm_tm, transport_coerced) = normalize_transport_mode(&cfg.transport_mode);
    cfg.transport_mode = norm_tm;

    // Legacy compatibility: existing valid config.json from v1.5.0 lacks `bound_server_origin`.
    // Anchor its existing credentials to its loaded server origin in memory.
    if cfg.has_server_url() && cfg.has_host_credentials() {
        if cfg.bound_server_origin.trim().is_empty() {
            cfg.bound_server_origin = cfg.server_origin();
        } else if let Ok(norm_bound) = normalize_server_url(&cfg.bound_server_origin) {
            cfg.bound_server_origin = norm_bound;
        } else {
            cfg.bound_server_origin.clear();
        }
    }

    let secret_unreadable = if cfg.has_host_credentials() {
        cfg.decrypt_host_secret().is_err()
    } else {
        false
    };

    (
        cfg,
        ConfigLoadReport {
            status: ConfigStatus::Ready,
            config_path: path_str,
            error: String::new(),
            preserved_corrupt_path: None,
            secret_unreadable,
            transport_coerced,
        },
    )
}

pub fn load_config(path: &Path) -> DesktopConfig {
    load_config_detailed(path).0
}

/// Copies an existing corrupt config file to a timestamped `.corrupt-<ts>.bak` file in the same directory.
pub fn backup_corrupt_config(path: &Path) -> Result<PathBuf, String> {
    if !path.exists() {
        return Err("原配置文件不存在，无需备份".to_string());
    }
    let ts = Local::now().format("%Y%m%d-%H%M%S-%3f");
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("config.json");
    let backup_name = format!("{file_name}.corrupt-{ts}.bak");
    let backup_path = path
        .parent()
        .map(|p| p.join(&backup_name))
        .unwrap_or_else(|| PathBuf::from(&backup_name));
    fs::copy(path, &backup_path).map_err(|e| format!("备份损坏配置文件失败: {e}"))?;
    Ok(backup_path)
}

#[cfg(windows)]
fn atomic_replace_file(src: &Path, dst: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;
    const MOVEFILE_WRITE_THROUGH: u32 = 0x8;
    #[link(name = "kernel32")]
    extern "system" {
        fn MoveFileExW(src: *const u16, dst: *const u16, flags: u32) -> i32;
    }
    let src_w: Vec<u16> = src.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    let dst_w: Vec<u16> = dst.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    let ok = unsafe {
        MoveFileExW(
            src_w.as_ptr(),
            dst_w.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if ok == 0 {
        let os_err = std::io::Error::last_os_error();
        return Err(format!("原子替换配置文件失败: {os_err}"));
    }
    Ok(())
}

/// Atomic config write via temporary sibling file so failed writes NEVER erase or corrupt the existing file.
pub fn save_config(path: &Path, cfg: &DesktopConfig) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建配置目录失败: {e}"))?;
    }
    let json = serde_json::to_string_pretty(cfg).map_err(|e| format!("序列化配置失败: {e}"))?;
    let unique = uuid::Uuid::new_v4().simple().to_string();
    let tmp_name = format!(
        "{}.tmp.{}.{}",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("config.json"),
        std::process::id(),
        &unique[..8]
    );
    let tmp_path = path
        .parent()
        .map(|p| p.join(&tmp_name))
        .unwrap_or_else(|| PathBuf::from(&tmp_name));

    fs::write(&tmp_path, json.as_bytes()).map_err(|e| format!("写入临时配置文件失败: {e}"))?;

    #[cfg(windows)]
    let replace_res = atomic_replace_file(&tmp_path, path);

    #[cfg(not(windows))]
    let replace_res = fs::rename(&tmp_path, path).map_err(|e| format!("原子替换配置文件失败: {e}"));

    if let Err(err) = replace_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }
    Ok(())
}

pub fn detect_os_version() -> String {
    #[cfg(windows)]
    {
        "Windows (PowerShell UTF-8)".to_string()
    }
    #[cfg(not(windows))]
    {
        std::env::consts::OS.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn config_persists_secret_strictly_via_dpapi_not_plaintext() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("config.json");
        let mut cfg = DesktopConfig::default();
        cfg.server_url = normalize_server_url("gemini.example.com/").unwrap();
        assert_eq!(cfg.server_url, "https://gemini.example.com");
        cfg.bound_server_origin = cfg.server_origin();
        cfg.host_id = "host_test1".to_string();
        cfg.set_host_secret_plaintext("my_super_secret_key_xyz").unwrap();
        save_config(&path, &cfg).unwrap();

        let disk_raw = fs::read_to_string(&path).unwrap();
        assert!(!disk_raw.contains("my_super_secret_key_xyz"));

        let (loaded, report) = load_config_detailed(&path);
        assert_eq!(report.status, ConfigStatus::Ready);
        assert!(loaded.credentials_match_server());
        assert_eq!(loaded.decrypt_host_secret().unwrap(), "my_super_secret_key_xyz");
    }

    #[test]
    fn load_config_distinguishes_first_run_unreadable_and_corrupt_and_preserves_corrupt_file() {
        let dir = tempdir().unwrap();

        // 1. Missing file => FirstRun
        let missing = dir.path().join("missing.json");
        let (_c1, r1) = load_config_detailed(&missing);
        assert_eq!(r1.status, ConfigStatus::FirstRun);
        assert!(r1.preserved_corrupt_path.is_none());

        // 2. Corrupt JSON => Corrupt & original bytes preserved untouched
        let corrupt = dir.path().join("corrupt.json");
        let bad_payload = "{ \"server_url\": \"https://example.com\", BROKEN_JSON";
        fs::write(&corrupt, bad_payload).unwrap();
        let (_c2, r2) = load_config_detailed(&corrupt);
        assert_eq!(r2.status, ConfigStatus::Corrupt);
        assert_eq!(r2.preserved_corrupt_path.as_deref(), Some(corrupt.to_string_lossy().as_ref()));
        assert_eq!(fs::read_to_string(&corrupt).unwrap(), bad_payload);

        // Backup preserves exact corrupt payload
        let bak = backup_corrupt_config(&corrupt).unwrap();
        assert!(bak.exists());
        assert_eq!(fs::read_to_string(&bak).unwrap(), bad_payload);

        // 3. Directory at config path => Unreadable (not FirstRun, not Corrupt)
        let as_dir = dir.path().join("unreadable_dir");
        fs::create_dir_all(&as_dir).unwrap();
        let (_c3, r3) = load_config_detailed(&as_dir);
        assert_eq!(r3.status, ConfigStatus::Unreadable);
    }

    #[test]
    fn origin_binding_blocks_cross_server_credential_reuse_and_normalizes_wss() {
        let mut cfg = DesktopConfig::default();
        cfg.server_url = "https://server-a.example".to_string();
        cfg.bound_server_origin = "https://server-a.example".to_string();
        cfg.host_id = "host_a".to_string();
        cfg.set_host_secret_plaintext("secret_a").unwrap();
        assert!(cfg.credentials_match_server());

        // Switching server_url without updating bound_server_origin immediately invalidates credential match
        cfg.server_url = "https://server-b.example".to_string();
        assert!(!cfg.credentials_match_server());

        // Legacy WSS transport coerces honestly to http_poll
        assert_eq!(normalize_transport_mode("wss"), ("http_poll".to_string(), true));
        assert_eq!(normalize_transport_mode("http_poll"), ("http_poll".to_string(), false));
    }

    #[test]
    fn atomic_save_failure_preserves_existing_config_untouched() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("config.json");
        let mut orig = DesktopConfig::default();
        orig.server_url = "http://127.0.0.1:18848".to_string();
        save_config(&path, &orig).unwrap();

        // Mark file read-only so atomic replace fails on Windows
        let mut perms = fs::metadata(&path).unwrap().permissions();
        perms.set_readonly(true);
        fs::set_permissions(&path, perms).unwrap();

        let mut updated = orig.clone();
        updated.server_url = "http://127.0.0.1:19999".to_string();
        let res = save_config(&path, &updated);
        assert!(res.is_err());

        // Original config on disk must still be intact!
        let (reloaded, rep) = load_config_detailed(&path);
        assert_eq!(rep.status, ConfigStatus::Ready);
        assert_eq!(reloaded.server_url, "http://127.0.0.1:18848");

        // Restore writable so tempdir cleanup succeeds
        let mut perms2 = fs::metadata(&path).unwrap().permissions();
        perms2.set_readonly(false);
        fs::set_permissions(&path, perms2).unwrap();
    }

    #[test]
    fn normalize_server_url_handles_paths_case_and_lan_ips() {
        assert_eq!(
            normalize_server_url("HTTPS://Gemini.Example.com/#/chat/abc?foo=1").unwrap(),
            "https://gemini.example.com"
        );
        assert_eq!(
            normalize_server_url("192.168.1.50:18848/app").unwrap(),
            "http://192.168.1.50:18848"
        );
        assert_eq!(
            normalize_server_url("localhost:3000/#/bridge").unwrap(),
            "http://localhost:3000"
        );
        assert_eq!(
            normalize_server_url("gemini.example.org/").unwrap(),
            "https://gemini.example.org"
        );
        assert!(normalize_server_url("ftp://example.com").is_err());
        assert_eq!(sanitize_workspace_dir("  \"D:\\project\\gemini\"  "), "D:\\project\\gemini");
    }
}
