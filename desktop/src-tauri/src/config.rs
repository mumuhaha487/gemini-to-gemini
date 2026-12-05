use crate::dpapi;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use url::Url;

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

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DesktopConfig {
    /// Public server URL (e.g. https://gemini.example.com) — configurable on first launch & anytime
    pub server_url: String,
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
    #[serde(default = "default_panel_width")]
    pub panel_width: u32,
}

fn default_access_scope() -> String {
    "owner_only".to_string()
}

fn default_transport_mode() -> String {
    "http_poll".to_string()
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
            host_id: String::new(),
            host_secret_dpapi: String::new(),
            host_secret_salt: String::new(),
            device_name: dev,
            workspace_dir: default_ws,
            permission_mode: PermissionMode::WorkspaceStandard,
            access_scope: default_access_scope(),
            transport_mode: default_transport_mode(),
            paused: false,
            panel_width: default_panel_width(),
        }
    }
}

impl DesktopConfig {
    pub fn has_server_url(&self) -> bool {
        normalize_server_url(&self.server_url).is_ok()
    }

    pub fn has_host_credentials(&self) -> bool {
        !self.host_id.trim().is_empty() && !self.host_secret_dpapi.trim().is_empty()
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
    pub host_id: String,
    pub has_host_secret: bool,
    pub has_secret_salt: bool,
    pub device_name: String,
    pub workspace_dir: String,
    pub permission_mode: PermissionMode,
    pub access_scope: String,
    pub transport_mode: String,
    pub paused: bool,
}

impl From<&DesktopConfig> for PublicConfigDto {
    fn from(c: &DesktopConfig) -> Self {
        Self {
            server_url: c.server_url.clone(),
            host_id: c.host_id.clone(),
            has_host_secret: !c.host_secret_dpapi.trim().is_empty(),
            has_secret_salt: !c.host_secret_salt.trim().is_empty(),
            device_name: c.device_name.clone(),
            workspace_dir: c.workspace_dir.clone(),
            permission_mode: c.permission_mode.clone(),
            access_scope: c.access_scope.clone(),
            transport_mode: c.transport_mode.clone(),
            paused: c.paused,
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
    dirs::config_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("GeminiDesktop")
        .join("config.json")
}

pub fn load_config(path: &Path) -> DesktopConfig {
    let Ok(text) = fs::read_to_string(path) else {
        return DesktopConfig::default();
    };
    serde_json::from_str::<DesktopConfig>(&text).unwrap_or_default()
}

/// Atomic config write via temporary sibling file so concurrent writes or sudden shutdown never corrupt DPAPI blobs.
pub fn save_config(path: &Path, cfg: &DesktopConfig) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建配置目录失败: {e}"))?;
    }
    let json = serde_json::to_string_pretty(cfg).map_err(|e| format!("序列化配置失败: {e}"))?;
    let tmp_path = path.with_extension(format!("json.tmp.{}", std::process::id()));
    fs::write(&tmp_path, json.as_bytes()).map_err(|e| format!("写入临时配置文件失败: {e}"))?;
    if let Err(_rename_err) = fs::rename(&tmp_path, path) {
        // On Windows, fs::rename may fail if target exists; replace cleanly
        let _ = fs::remove_file(path);
        fs::rename(&tmp_path, path).map_err(|e| {
            let _ = fs::remove_file(&tmp_path);
            format!("原子替换配置文件失败: {e}")
        })?;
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
        cfg.host_id = "host_test1".to_string();
        cfg.set_host_secret_plaintext("my_super_secret_key_xyz").unwrap();
        save_config(&path, &cfg).unwrap();

        let disk_raw = fs::read_to_string(&path).unwrap();
        assert!(!disk_raw.contains("my_super_secret_key_xyz"));

        let loaded = load_config(&path);
        assert_eq!(loaded.decrypt_host_secret().unwrap(), "my_super_secret_key_xyz");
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
