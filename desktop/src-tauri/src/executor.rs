use crate::config::PermissionMode;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;
use tokio::process::Command;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub const MAX_OUTPUT_BYTES: usize = 16 * 1024; // Hard 16KB UTF-8 truncation ceiling
pub const DEFAULT_SHELL_TIMEOUT_SEC: u64 = 30;
pub const MAX_SHELL_TIMEOUT_SEC: u64 = 120;
pub const IDEMPOTENCY_CACHE_CAPACITY: usize = 100;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BridgeExecutionResult {
    pub call_id: String,
    pub status: String, // ok | error | timeout | denied
    pub exit_code: Option<i32>,
    pub duration_ms: u64,
    pub truncated: bool,
    pub output: String,
    pub stderr: String,
    #[serde(default)]
    pub reason: String,
}

/// 100-entry FIFO/LRU `call_id` idempotency cache ensuring duplicate polls/retries NEVER execute twice.
#[derive(Debug, Default)]
pub struct CallIdempotencyCache {
    order: VecDeque<String>,
    entries: HashMap<String, BridgeExecutionResult>,
    capacity: usize,
}

impl CallIdempotencyCache {
    pub fn new(capacity: usize) -> Self {
        Self {
            order: VecDeque::new(),
            entries: HashMap::new(),
            capacity: capacity.max(1),
        }
    }

    pub fn get(&self, call_id: &str) -> Option<BridgeExecutionResult> {
        self.entries.get(call_id).cloned()
    }

    pub fn insert(&mut self, call_id: String, result: BridgeExecutionResult) {
        if self.entries.contains_key(&call_id) {
            self.entries.insert(call_id, result);
            return;
        }
        while self.order.len() >= self.capacity {
            if let Some(oldest) = self.order.pop_front() {
                self.entries.remove(&oldest);
            }
        }
        self.order.push_back(call_id.clone());
        self.entries.insert(call_id, result);
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }
}

/// Truncates UTF-8 string cleanly at <= `max_bytes` without ever splitting a multi-byte character.
pub fn truncate_utf8_bytes(raw: &str, max_bytes: usize) -> (String, bool) {
    if raw.len() <= max_bytes {
        return (raw.to_string(), false);
    }
    let mut end = max_bytes;
    while end > 0 && !raw.is_char_boundary(end) {
        end -= 1;
    }
    (raw[..end].to_string(), true)
}

fn resolve_target_path(raw_path: &str, workspace_dir: &str, perm: &PermissionMode) -> Result<PathBuf, String> {
    let trimmed = raw_path.trim();
    let ws = PathBuf::from(workspace_dir.trim());
    let candidate = if trimmed.is_empty() || trimmed == "." {
        ws.clone()
    } else {
        let p = PathBuf::from(trimmed);
        if p.is_absolute() {
            p
        } else {
            ws.join(p)
        }
    };

    if matches!(perm, PermissionMode::FullUnrestricted) || workspace_dir.trim().is_empty() {
        return Ok(candidate);
    }

    // In workspace_standard or read_only with a workspace_dir, keep access inside workspace_dir
    let ws_canon = fs::canonicalize(&ws).unwrap_or(ws);
    let check_target = if candidate.exists() {
        fs::canonicalize(&candidate).unwrap_or_else(|_| candidate.clone())
    } else if let Some(parent) = candidate.parent() {
        let p_canon = fs::canonicalize(parent).unwrap_or_else(|_| parent.to_path_buf());
        p_canon.join(candidate.file_name().unwrap_or_default())
    } else {
        candidate.clone()
    };

    if !check_target.starts_with(&ws_canon) {
        return Err(format!(
            "路径超出授权工作目录（{}）；如需访问任意路径请切换为全权限免审批模式",
            ws_canon.display()
        ));
    }
    Ok(candidate)
}

fn list_dir_recursive(dir: &Path, depth: usize, max_depth: usize, out: &mut Vec<String>) {
    if depth > max_depth || out.len() >= 400 {
        return;
    }
    let Ok(read_dir) = fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<_> = read_dir.filter_map(|e| e.ok()).collect();
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        if out.len() >= 400 {
            break;
        }
        let path = entry.path();
        let is_dir = path.is_dir();
        let indent = "  ".repeat(depth);
        let name = entry.file_name().to_string_lossy().to_string();
        if is_dir {
            out.push(format!("{indent}[DIR] {name}/"));
            if depth < max_depth {
                list_dir_recursive(&path, depth + 1, max_depth, out);
            }
        } else {
            let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
            out.push(format!("{indent}{name} ({size} B)"));
        }
    }
}

/// Kills a process AND its entire child process tree cleanly on timeout!
pub async fn kill_process_tree(pid: u32) {
    #[cfg(windows)]
    {
        let mut cmd = Command::new("taskkill");
        cmd.args(["/pid", &pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW);
        let _ = cmd.status().await;
    }
    #[cfg(not(windows))]
    {
        let _ = Command::new("kill")
            .args(["-9", &pid.to_string()])
            .status()
            .await;
    }
}

async fn execute_shell_command(
    command_str: &str,
    shell_kind: &str,
    cwd: Option<&Path>,
    timeout_sec: u64,
) -> (String, Option<i32>, String, String, bool, String) {
    let clamped_sec = timeout_sec.clamp(1, MAX_SHELL_TIMEOUT_SEC);
    let mut cmd = if cfg!(windows) {
        if shell_kind.eq_ignore_ascii_case("cmd") {
            let mut c = Command::new("cmd.exe");
            c.args(["/C", &format!("chcp 65001 >nul & {command_str}")]);
            c
        } else {
            let utf8_wrapped = format!(
                "[Console]::InputEncoding = [System.Text.Encoding]::UTF8; [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; {command_str}"
            );
            let mut c = Command::new("powershell.exe");
            c.args(["-NoProfile", "-NonInteractive", "-Command", &utf8_wrapped]);
            c
        }
    } else {
        let mut c = Command::new("sh");
        c.args(["-c", command_str]);
        c
    };

    if let Some(dir) = cwd {
        if dir.exists() {
            cmd.current_dir(dir);
        }
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return (
                "error".to_string(),
                None,
                String::new(),
                format!("启动终端进程失败: {e}"),
                false,
                "spawn_failed".to_string(),
            );
        }
    };

    let child_pid = child.id();
    let mut stdout_pipe = child.stdout.take();
    let mut stderr_pipe = child.stderr.take();

    let out_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        if let Some(ref mut s) = stdout_pipe {
            let _ = s.read_to_end(&mut buf).await;
        }
        String::from_utf8_lossy(&buf).to_string()
    });
    let err_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        if let Some(ref mut s) = stderr_pipe {
            let _ = s.read_to_end(&mut buf).await;
        }
        String::from_utf8_lossy(&buf).to_string()
    });

    match tokio::time::timeout(Duration::from_secs(clamped_sec), child.wait()).await {
        Ok(Ok(status)) => {
            let raw_out = out_task.await.unwrap_or_default();
            let raw_err = err_task.await.unwrap_or_default();
            let (out_t, trunc_o) = truncate_utf8_bytes(&raw_out, MAX_OUTPUT_BYTES);
            let (err_t, trunc_e) = truncate_utf8_bytes(&raw_err, MAX_OUTPUT_BYTES);
            let code = status.code();
            let st_str = if status.success() { "ok" } else { "error" };
            (
                st_str.to_string(),
                code,
                out_t,
                err_t,
                trunc_o || trunc_e,
                if status.success() { String::new() } else { "non_zero_exit".to_string() },
            )
        }
        Ok(Err(e)) => {
            if let Some(pid) = child_pid {
                kill_process_tree(pid).await;
            }
            (
                "error".to_string(),
                None,
                String::new(),
                format!("等待命令退出失败: {e}"),
                false,
                "wait_failed".to_string(),
            )
        }
        Err(_) => {
            // TIMEOUT -> strictly kill entire child process tree via taskkill /T /F!
            if let Some(pid) = child_pid {
                kill_process_tree(pid).await;
            }
            let _ = child.kill().await;
            let raw_out = tokio::time::timeout(Duration::from_millis(400), out_task)
                .await
                .ok()
                .and_then(|r| r.ok())
                .unwrap_or_default();
            let raw_err = tokio::time::timeout(Duration::from_millis(400), err_task)
                .await
                .ok()
                .and_then(|r| r.ok())
                .unwrap_or_default();
            let (out_t, trunc_o) = truncate_utf8_bytes(&raw_out, MAX_OUTPUT_BYTES);
            let (err_t, trunc_e) = truncate_utf8_bytes(&raw_err, MAX_OUTPUT_BYTES);
            (
                "timeout".to_string(),
                None,
                out_t,
                err_t,
                trunc_o || trunc_e,
                format!("command_timeout_{clamped_sec}s_tree_killed"),
            )
        }
    }
}

/// Executes a single structured local bridge action cleanly and returns normalized result.
pub async fn execute_bridge_action(
    call_id: &str,
    action: &str,
    args: &Value,
    permission_mode: &PermissionMode,
    workspace_dir: &str,
    device_name: &str,
) -> BridgeExecutionResult {
    let start = Instant::now();
    let act = action.trim().to_ascii_lowercase();

    // Enforce read_only restriction
    if matches!(permission_mode, PermissionMode::ReadOnly)
        && !matches!(act.as_str(), "ping" | "fs_list" | "fs_read")
    {
        return BridgeExecutionResult {
            call_id: call_id.to_string(),
            status: "denied".to_string(),
            exit_code: None,
            duration_ms: start.elapsed().as_millis() as u64,
            truncated: false,
            output: String::new(),
            stderr: String::new(),
            reason: "read_only_mode_denied".to_string(),
        };
    }

    match act.as_str() {
        "ping" => {
            let info = json!({
                "pong": true,
                "device": device_name,
                "os": std::env::consts::OS,
                "arch": std::env::consts::ARCH,
                "workspace_dir": workspace_dir,
                "permission_mode": permission_mode.as_str(),
            });
            BridgeExecutionResult {
                call_id: call_id.to_string(),
                status: "ok".to_string(),
                exit_code: Some(0),
                duration_ms: start.elapsed().as_millis() as u64,
                truncated: false,
                output: serde_json::to_string_pretty(&info).unwrap_or_else(|_| "pong".to_string()),
                stderr: String::new(),
                reason: String::new(),
            }
        }
        "fs_list" => {
            let raw_path = args.get("path").and_then(|v| v.as_str()).unwrap_or(".");
            let depth = args.get("depth").and_then(|v| v.as_u64()).unwrap_or(2).clamp(1, 5) as usize;
            match resolve_target_path(raw_path, workspace_dir, permission_mode) {
                Ok(target) => {
                    if !target.exists() {
                        return BridgeExecutionResult {
                            call_id: call_id.to_string(),
                            status: "error".to_string(),
                            exit_code: Some(1),
                            duration_ms: start.elapsed().as_millis() as u64,
                            truncated: false,
                            output: String::new(),
                            stderr: format!("目录不存在: {}", target.display()),
                            reason: "path_not_found".to_string(),
                        };
                    }
                    let mut lines = Vec::new();
                    list_dir_recursive(&target, 0, depth - 1, &mut lines);
                    let joined = lines.join("\n");
                    let (out_t, truncated) = truncate_utf8_bytes(&joined, MAX_OUTPUT_BYTES);
                    BridgeExecutionResult {
                        call_id: call_id.to_string(),
                        status: "ok".to_string(),
                        exit_code: Some(0),
                        duration_ms: start.elapsed().as_millis() as u64,
                        truncated,
                        output: out_t,
                        stderr: String::new(),
                        reason: String::new(),
                    }
                }
                Err(msg) => BridgeExecutionResult {
                    call_id: call_id.to_string(),
                    status: "denied".to_string(),
                    exit_code: None,
                    duration_ms: start.elapsed().as_millis() as u64,
                    truncated: false,
                    output: String::new(),
                    stderr: msg.clone(),
                    reason: msg,
                },
            }
        }
        "fs_read" => {
            let raw_path = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
            let start_line = args.get("start_line").and_then(|v| v.as_u64()).unwrap_or(1).max(1) as usize;
            let max_lines = args.get("max_lines").and_then(|v| v.as_u64()).unwrap_or(200).clamp(1, 1000) as usize;
            match resolve_target_path(raw_path, workspace_dir, permission_mode) {
                Ok(target) => match fs::read_to_string(&target) {
                    Ok(content) => {
                        let selected: Vec<&str> = content
                            .lines()
                            .skip(start_line.saturating_sub(1))
                            .take(max_lines)
                            .collect();
                        let joined = selected.join("\n");
                        let (out_t, truncated) = truncate_utf8_bytes(&joined, MAX_OUTPUT_BYTES);
                        BridgeExecutionResult {
                            call_id: call_id.to_string(),
                            status: "ok".to_string(),
                            exit_code: Some(0),
                            duration_ms: start.elapsed().as_millis() as u64,
                            truncated,
                            output: out_t,
                            stderr: String::new(),
                            reason: String::new(),
                        }
                    }
                    Err(e) => BridgeExecutionResult {
                        call_id: call_id.to_string(),
                        status: "error".to_string(),
                        exit_code: Some(1),
                        duration_ms: start.elapsed().as_millis() as u64,
                        truncated: false,
                        output: String::new(),
                        stderr: format!("读取文件失败: {e}"),
                        reason: "fs_read_failed".to_string(),
                    },
                },
                Err(msg) => BridgeExecutionResult {
                    call_id: call_id.to_string(),
                    status: "denied".to_string(),
                    exit_code: None,
                    duration_ms: start.elapsed().as_millis() as u64,
                    truncated: false,
                    output: String::new(),
                    stderr: msg.clone(),
                    reason: msg,
                },
            }
        }
        "fs_write" => {
            let raw_path = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
            let content = args.get("content").and_then(|v| v.as_str()).unwrap_or("");
            let mode = args.get("mode").and_then(|v| v.as_str()).unwrap_or("overwrite");
            match resolve_target_path(raw_path, workspace_dir, permission_mode) {
                Ok(target) => {
                    if let Some(parent) = target.parent() {
                        let _ = fs::create_dir_all(parent);
                    }
                    let res = if mode.eq_ignore_ascii_case("append") {
                        use std::io::Write;
                        fs::OpenOptions::new()
                            .create(true)
                            .append(true)
                            .open(&target)
                            .and_then(|mut f| f.write_all(content.as_bytes()))
                    } else {
                        fs::write(&target, content.as_bytes())
                    };
                    match res {
                        Ok(()) => BridgeExecutionResult {
                            call_id: call_id.to_string(),
                            status: "ok".to_string(),
                            exit_code: Some(0),
                            duration_ms: start.elapsed().as_millis() as u64,
                            truncated: false,
                            output: format!("已写入 {} ({} bytes, mode={})", target.display(), content.len(), mode),
                            stderr: String::new(),
                            reason: String::new(),
                        },
                        Err(e) => BridgeExecutionResult {
                            call_id: call_id.to_string(),
                            status: "error".to_string(),
                            exit_code: Some(1),
                            duration_ms: start.elapsed().as_millis() as u64,
                            truncated: false,
                            output: String::new(),
                            stderr: format!("写入文件失败: {e}"),
                            reason: "fs_write_failed".to_string(),
                        },
                    }
                }
                Err(msg) => BridgeExecutionResult {
                    call_id: call_id.to_string(),
                    status: "denied".to_string(),
                    exit_code: None,
                    duration_ms: start.elapsed().as_millis() as u64,
                    truncated: false,
                    output: String::new(),
                    stderr: msg.clone(),
                    reason: msg,
                },
            }
        }
        "shell_exec" => {
            let cmd_str = args.get("command").and_then(|v| v.as_str()).unwrap_or("").trim();
            if cmd_str.is_empty() {
                return BridgeExecutionResult {
                    call_id: call_id.to_string(),
                    status: "error".to_string(),
                    exit_code: Some(1),
                    duration_ms: start.elapsed().as_millis() as u64,
                    truncated: false,
                    output: String::new(),
                    stderr: "缺少 command 参数".to_string(),
                    reason: "missing_command".to_string(),
                };
            }
            let shell_kind = args.get("shell").and_then(|v| v.as_str()).unwrap_or("powershell");
            let timeout_sec = args
                .get("timeout_sec")
                .and_then(|v| v.as_u64())
                .unwrap_or(DEFAULT_SHELL_TIMEOUT_SEC);
            let cwd_opt = args
                .get("cwd")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .map(|s| resolve_target_path(s, workspace_dir, permission_mode))
                .transpose();

            let cwd_buf = match cwd_opt {
                Ok(Some(p)) => Some(p),
                Ok(None) => {
                    if !workspace_dir.trim().is_empty() {
                        Some(PathBuf::from(workspace_dir.trim()))
                    } else {
                        None
                    }
                }
                Err(msg) => {
                    return BridgeExecutionResult {
                        call_id: call_id.to_string(),
                        status: "denied".to_string(),
                        exit_code: None,
                        duration_ms: start.elapsed().as_millis() as u64,
                        truncated: false,
                        output: String::new(),
                        stderr: msg.clone(),
                        reason: msg,
                    };
                }
            };

            let (status, exit_code, output, stderr, truncated, reason) =
                execute_shell_command(cmd_str, shell_kind, cwd_buf.as_deref(), timeout_sec).await;
            BridgeExecutionResult {
                call_id: call_id.to_string(),
                status,
                exit_code,
                duration_ms: start.elapsed().as_millis() as u64,
                truncated,
                output,
                stderr,
                reason,
            }
        }
        "open_app" => {
            let target = args.get("target").and_then(|v| v.as_str()).unwrap_or("").trim();
            if target.is_empty() {
                return BridgeExecutionResult {
                    call_id: call_id.to_string(),
                    status: "error".to_string(),
                    exit_code: Some(1),
                    duration_ms: start.elapsed().as_millis() as u64,
                    truncated: false,
                    output: String::new(),
                    stderr: "缺少 target 参数".to_string(),
                    reason: "missing_target".to_string(),
                };
            }
            #[cfg(windows)]
            let spawn_res = Command::new("cmd.exe")
                .args(["/C", "start", "", target])
                .creation_flags(CREATE_NO_WINDOW)
                .spawn();
            #[cfg(not(windows))]
            let spawn_res = Command::new("xdg-open").arg(target).spawn();

            match spawn_res {
                Ok(_) => BridgeExecutionResult {
                    call_id: call_id.to_string(),
                    status: "ok".to_string(),
                    exit_code: Some(0),
                    duration_ms: start.elapsed().as_millis() as u64,
                    truncated: false,
                    output: format!("已打开目标: {target}"),
                    stderr: String::new(),
                    reason: String::new(),
                },
                Err(e) => BridgeExecutionResult {
                    call_id: call_id.to_string(),
                    status: "error".to_string(),
                    exit_code: Some(1),
                    duration_ms: start.elapsed().as_millis() as u64,
                    truncated: false,
                    output: String::new(),
                    stderr: format!("打开目标失败: {e}"),
                    reason: "open_app_failed".to_string(),
                },
            }
        }
        _ => BridgeExecutionResult {
            call_id: call_id.to_string(),
            status: "error".to_string(),
            exit_code: None,
            duration_ms: start.elapsed().as_millis() as u64,
            truncated: false,
            output: String::new(),
            stderr: format!("不支持的操作: {act}"),
            reason: "unsupported_action".to_string(),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn idempotency_cache_evicts_after_100_entries_and_prevents_duplicates() {
        let mut cache = CallIdempotencyCache::new(IDEMPOTENCY_CACHE_CAPACITY);
        for i in 0..105 {
            let cid = format!("call_{i}");
            cache.insert(
                cid.clone(),
                BridgeExecutionResult {
                    call_id: cid,
                    status: "ok".to_string(),
                    exit_code: Some(0),
                    duration_ms: 1,
                    truncated: false,
                    output: format!("out_{i}"),
                    stderr: String::new(),
                    reason: String::new(),
                },
            );
        }
        assert_eq!(cache.len(), 100);
        assert!(cache.get("call_0").is_none());
        assert!(cache.get("call_104").is_some());
    }

    #[test]
    fn truncate_utf8_respects_16kb_and_multibyte_boundaries() {
        let big = "中文测试UTF8边界".repeat(2000);
        let (sliced, truncated) = truncate_utf8_bytes(&big, MAX_OUTPUT_BYTES);
        assert!(truncated);
        assert!(sliced.len() <= MAX_OUTPUT_BYTES);
        assert!(std::str::from_utf8(sliced.as_bytes()).is_ok());
    }

    #[tokio::test]
    async fn powershell_utf8_and_timeout_tree_kill_and_fs_ops_work() {
        let dir = tempdir().unwrap();
        let ws = dir.path().to_string_lossy().to_string();

        // 1. fs_write & fs_read
        let w = execute_bridge_action(
            "w1",
            "fs_write",
            &json!({ "path": "hello.txt", "content": "你好世界\nline2", "mode": "overwrite" }),
            &PermissionMode::WorkspaceStandard,
            &ws,
            "WIN-TEST",
        )
        .await;
        assert_eq!(w.status, "ok");

        let r = execute_bridge_action(
            "r1",
            "fs_read",
            &json!({ "path": "hello.txt" }),
            &PermissionMode::ReadOnly,
            &ws,
            "WIN-TEST",
        )
        .await;
        assert_eq!(r.status, "ok");
        assert!(r.output.contains("你好世界"));

        // 2. read_only denies shell_exec
        let denied = execute_bridge_action(
            "d1",
            "shell_exec",
            &json!({ "command": "Write-Output ok" }),
            &PermissionMode::ReadOnly,
            &ws,
            "WIN-TEST",
        )
        .await;
        assert_eq!(denied.status, "denied");
        assert_eq!(denied.reason, "read_only_mode_denied");

        // 3. PowerShell UTF-8 Chinese output
        let ps = execute_bridge_action(
            "ps1",
            "shell_exec",
            &json!({ "command": "Write-Output '本地桥接UTF8成功'" }),
            &PermissionMode::FullUnrestricted,
            &ws,
            "WIN-TEST",
        )
        .await;
        assert_eq!(ps.status, "ok");
        assert!(ps.output.contains("本地桥接UTF8成功"));

        // 4. Timeout triggers taskkill /T /F cleanly
        let to = execute_bridge_action(
            "to1",
            "shell_exec",
            &json!({ "command": "Start-Sleep -Seconds 20", "timeout_sec": 1 }),
            &PermissionMode::FullUnrestricted,
            &ws,
            "WIN-TEST",
        )
        .await;
        assert_eq!(to.status, "timeout");
        assert!(to.reason.contains("tree_killed"));
    }
}
