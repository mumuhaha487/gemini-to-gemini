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

pub fn normalize_server_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("服务器地址不能为空".to_string());
    }
    let with_scheme = if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        trimmed.to_string()
    } else {
        format!("https://{trimmed}")
    };
    let parsed = Url::parse(&with_scheme).map_err(|e| format!("服务器地址格式无效: {e}"))?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("仅支持 http:// 或 https:// 服务器地址".to_string());
    }
    if parsed.host_str().is_none() {
        return Err("服务器地址缺少主机名".to_string());
    }
    Ok(parsed.as_str().trim_end_matches('/').to_string())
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

pub fn save_config(path: &Path, cfg: &DesktopConfig) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建配置目录失败: {e}"))?;
    }
    let json = serde_json::to_string_pretty(cfg).map_err(|e| format!("序列化配置失败: {e}"))?;
    fs::write(path, json).map_err(|e| format!("写入配置文件失败: {e}"))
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
}
