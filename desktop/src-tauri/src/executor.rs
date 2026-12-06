use crate::config::{sanitize_workspace_dir, PermissionMode};
use base64::{engine::general_purpose::STANDARD as BASE64_STD, Engine as _};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;
use tokio::process::Command;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub const MAX_OUTPUT_BYTES: usize = 16 * 1024; // Hard 16KB UTF-8 truncation ceiling
pub const DEFAULT_SHELL_TIMEOUT_SEC: u64 = 60;
pub const MAX_SHELL_TIMEOUT_SEC: u64 = 300;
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

fn strip_verbatim_prefix(path: &Path) -> PathBuf {
    let s = path.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{rest}"))
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        path.to_path_buf()
    }
}

/// Resolves a path by canonicalizing its deepest existing ancestor and lexically collapsing
/// remaining segments (`..`, `.`) without allowing escape above the root.
fn canonicalize_lexically(path: &Path) -> PathBuf {
    // First collapse lexical `.` / `..` cleanly on an absolute or relative path
    let mut existing = path.to_path_buf();
    let mut tail_rev: Vec<std::ffi::OsString> = Vec::new();

    while !existing.exists() {
        match existing.file_name() {
            Some(name) => {
                tail_rev.push(name.to_os_string());
                if !existing.pop() {
                    break;
                }
            }
            None => break,
        }
    }

    let base = if existing.exists() {
        fs::canonicalize(&existing)
            .map(|p| strip_verbatim_prefix(&p))
            .unwrap_or_else(|_| strip_verbatim_prefix(&existing))
    } else {
        strip_verbatim_prefix(&existing)
    };

    let mut rebuilt = PathBuf::new();
    for comp in base.components() {
        rebuilt.push(comp.as_os_str());
    }
    for seg in tail_rev.into_iter().rev() {
        rebuilt.push(seg);
    }

    // Final strict lexical normalization handling any remaining `.` or `..`
    let mut normalized = PathBuf::new();
    for comp in rebuilt.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    normalized
}

fn path_starts_with_ci(child: &Path, base: &Path) -> bool {
    let c_comps: Vec<String> = child
        .components()
        .map(|c| {
            let s = c.as_os_str().to_string_lossy().to_string();
            if cfg!(windows) {
                s.to_ascii_lowercase()
            } else {
                s
            }
        })
        .collect();
    let b_comps: Vec<String> = base
        .components()
        .map(|c| {
            let s = c.as_os_str().to_string_lossy().to_string();
            if cfg!(windows) {
                s.to_ascii_lowercase()
            } else {
                s
            }
        })
        .collect();
    !b_comps.is_empty() && c_comps.len() >= b_comps.len() && c_comps[..b_comps.len()] == b_comps[..]
}

fn resolve_target_path(
    raw_path: &str,
    workspace_dir: &str,
    sandbox_root: &str,
    perm: &PermissionMode,
) -> Result<PathBuf, String> {
    let trimmed = sanitize_workspace_dir(raw_path);
    let clean_ws = sanitize_workspace_dir(workspace_dir);
    let clean_root = {
        let r = sanitize_workspace_dir(sandbox_root);
        if r.is_empty() { clean_ws.clone() } else { r }
    };
    let ws = PathBuf::from(&clean_ws);
    let candidate = if trimmed.is_empty() || trimmed == "." {
        ws.clone()
    } else {
        let p = PathBuf::from(&trimmed);
        if p.is_absolute() {
            p
        } else {
            ws.join(p)
        }
    };

    if matches!(perm, PermissionMode::FullUnrestricted) || clean_root.is_empty() {
        return Ok(canonicalize_lexically(&candidate));
    }

    // In workspace_standard or read_only with a sandbox_root, strictly enforce Codex-style containment
    // even for nested non-existent fs_write paths AND even when sandbox_root does not yet exist!
    let root_canon = canonicalize_lexically(Path::new(&clean_root));
    let target_canon = canonicalize_lexically(&candidate);

    if !path_starts_with_ci(&target_canon, &root_canon) {
        return Err(format!(
            "路径超出授权工作目录（{}）；如需访问任意路径请切换为全权限免审批模式",
            root_canon.display()
        ));
    }
    Ok(target_canon)
}

fn read_text_file_bounded(path: &Path, start_line: usize, max_lines: usize) -> Result<(String, bool), String> {
    use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
    const MAX_SCAN_BYTES: usize = 2 * 1024 * 1024;
    let mut f = fs::File::open(path).map_err(|e| format!("读取文件失败: {e}"))?;
    let mut probe = [0u8; 8192];
    let n = f.read(&mut probe).map_err(|e| format!("读取文件失败: {e}"))?;
    if probe[..n].contains(&0u8) {
        return Err("检测到二进制文件（包含 NUL 字节），不支持作为文本读取".to_string());
    }
    f.seek(SeekFrom::Start(0)).map_err(|e| format!("读取文件失败: {e}"))?;
    let mut reader = BufReader::new(f);
    let mut selected = Vec::new();
    let mut line_num: usize = 0;
    let mut scanned_bytes: usize = 0;
    let mut hit_scan_cap = false;
    let mut line_buf = Vec::new();
    loop {
        line_buf.clear();
        let bytes = reader
            .read_until(b'\n', &mut line_buf)
            .map_err(|e| format!("读取文件失败: {e}"))?;
        if bytes == 0 {
            break;
        }
        scanned_bytes += bytes;
        if scanned_bytes > MAX_SCAN_BYTES {
            hit_scan_cap = true;
            break;
        }
        line_num += 1;
        if line_num < start_line {
            continue;
        }
        let line_str = String::from_utf8_lossy(&line_buf);
        let clean = line_str.trim_end_matches(&['\r', '\n'][..]).to_string();
        selected.push(clean);
        if selected.len() >= max_lines {
            break;
        }
    }
    let joined = selected.join("\n");
    let (out_t, trunc_out) = truncate_utf8_bytes(&joined, MAX_OUTPUT_BYTES);
    Ok((out_t, trunc_out || hit_scan_cap))
}

fn encode_powershell_utf16le_base64(script: &str) -> String {
    let mut bytes = Vec::with_capacity(script.len() * 2);
    for u in script.encode_utf16() {
        bytes.extend_from_slice(&u.to_le_bytes());
    }
    BASE64_STD.encode(bytes)
}

async fn read_pipe_bounded<R: tokio::io::AsyncRead + Unpin>(mut pipe: R, max_capture: usize) -> (String, bool) {
    let mut captured = Vec::with_capacity(max_capture.min(16384));
    let mut overflow = false;
    let mut chunk = [0u8; 4096];
    loop {
        match pipe.read(&mut chunk).await {
            Ok(0) => break,
            Ok(n) => {
                if captured.len() < max_capture {
                    let take = (max_capture - captured.len()).min(n);
                    captured.extend_from_slice(&chunk[..take]);
                    if take < n {
                        overflow = true;
                    }
                } else {
                    overflow = true;
                }
            }
            Err(_) => break,
        }
    }
    (String::from_utf8_lossy(&captured).to_string(), overflow)
}

#[cfg(windows)]
fn open_target_windows_safe(target: &str) -> Result<(), String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: *mut std::ffi::c_void,
            lp_operation: *const u16,
            lp_file: *const u16,
            lp_parameters: *const u16,
            lp_directory: *const u16,
            n_show_cmd: i32,
        ) -> isize;
    }
    let op: Vec<u16> = OsStr::new("open").encode_wide().chain(std::iter::once(0)).collect();
    let file: Vec<u16> = OsStr::new(target).encode_wide().chain(std::iter::once(0)).collect();
    let ret = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            op.as_ptr(),
            file.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            1,
        )
    };
    if ret > 32 {
        Ok(())
    } else {
        Err(format!("ShellExecuteW 返回错误码 {ret}"))
    }
}

pub fn open_app_target(target: &str) -> Result<(), String> {
    #[cfg(windows)]
    {
        open_target_windows_safe(target)
    }
    #[cfg(not(windows))]
    {
        std::process::Command::new("xdg-open")
            .arg(target)
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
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
    let clean_cmd = command_str.replace('\0', "");
    let mut temp_script_path: Option<PathBuf> = None;

    let mut cmd = if cfg!(windows) {
        if shell_kind.eq_ignore_ascii_case("cmd") {
            let mut c = Command::new("cmd.exe");
            c.args(["/C", &format!("chcp 65001 >nul & {clean_cmd}")]);
            c
        } else {
            let utf8_wrapped = format!(
                "[Console]::InputEncoding = [System.Text.Encoding]::UTF8; [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8;\n{clean_cmd}"
            );
            // Avoid Windows CreateProcessW 32,767-char command-line ceiling on long scripts (> 2.5 KB raw -> > 8 KB UTF-16LE Base64)
            // by spilling to an isolated UTF-8 BOM temp .ps1 file executed via `-File` and deleted right after execution!
            if utf8_wrapped.len() > 2500 {
                let tmp_file = std::env::temp_dir().join(format!(
                    "g2g_bridge_{}_{}.ps1",
                    std::process::id(),
                    uuid::Uuid::new_v4().simple()
                ));
                let mut bom_bytes = vec![0xEF, 0xBB, 0xBF];
                bom_bytes.extend_from_slice(utf8_wrapped.as_bytes());
                if let Err(e) = fs::write(&tmp_file, &bom_bytes) {
                    return (
                        "error".to_string(),
                        None,
                        String::new(),
                        format!("创建临时 PowerShell 脚本失败: {e}"),
                        false,
                        "temp_script_failed".to_string(),
                    );
                }
                temp_script_path = Some(tmp_file.clone());
                let mut c = Command::new("powershell.exe");
                c.args([
                    "-NoProfile",
                    "-NonInteractive",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-File",
                    &tmp_file.to_string_lossy(),
                ]);
                c
            } else {
                let encoded = encode_powershell_utf16le_base64(&utf8_wrapped);
                let mut c = Command::new("powershell.exe");
                c.args(["-NoProfile", "-NonInteractive", "-EncodedCommand", &encoded]);
                c
            }
        }
    } else {
        let mut c = Command::new("sh");
        c.args(["-c", &clean_cmd]);
        c
    };

    if let Some(dir) = cwd {
        if dir.is_dir() {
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
            if let Some(ref p) = temp_script_path {
                let _ = fs::remove_file(p);
            }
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
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let pipe_cap = MAX_OUTPUT_BYTES + 4096;

    let out_task = tokio::spawn(async move {
        if let Some(s) = stdout_pipe {
            read_pipe_bounded(s, pipe_cap).await
        } else {
            (String::new(), false)
        }
    });
    let err_task = tokio::spawn(async move {
        if let Some(s) = stderr_pipe {
            read_pipe_bounded(s, pipe_cap).await
        } else {
            (String::new(), false)
        }
    });

    let exec_result = match tokio::time::timeout(Duration::from_secs(clamped_sec), child.wait()).await {
        Ok(Ok(status)) => {
            let (raw_out, pipe_trunc_o) = out_task.await.unwrap_or_default();
            let (raw_err, pipe_trunc_e) = err_task.await.unwrap_or_default();
            let (out_t, trunc_o) = truncate_utf8_bytes(&raw_out, MAX_OUTPUT_BYTES);
            let (err_t, trunc_e) = truncate_utf8_bytes(&raw_err, MAX_OUTPUT_BYTES);
            let code = status.code();
            let st_str = if status.success() { "ok" } else { "error" };
            (
                st_str.to_string(),
                code,
                out_t,
                err_t,
                trunc_o || trunc_e || pipe_trunc_o || pipe_trunc_e,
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
            let (raw_out, pipe_trunc_o) = tokio::time::timeout(Duration::from_millis(400), out_task)
                .await
                .ok()
                .and_then(|r| r.ok())
                .unwrap_or_default();
            let (raw_err, pipe_trunc_e) = tokio::time::timeout(Duration::from_millis(400), err_task)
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
                trunc_o || trunc_e || pipe_trunc_o || pipe_trunc_e,
                format!("command_timeout_{clamped_sec}s_tree_killed"),
            )
        }
    };

    if let Some(ref p) = temp_script_path {
        let _ = fs::remove_file(p);
    }
    exec_result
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
    execute_bridge_action_scoped(
        call_id,
        action,
        args,
        permission_mode,
        workspace_dir,
        workspace_dir,
        device_name,
    )
    .await
}

/// Executes a single structured local bridge action with separate active `workspace_dir` and hard `sandbox_root`.
pub async fn execute_bridge_action_scoped(
    call_id: &str,
    action: &str,
    args: &Value,
    permission_mode: &PermissionMode,
    workspace_dir: &str,
    sandbox_root: &str,
    device_name: &str,
) -> BridgeExecutionResult {
    let start = Instant::now();
    let act = action.trim().to_ascii_lowercase();

    // Enforce read_only restriction (set_workspace allowed on existing directories inside sandbox_root)
    if matches!(permission_mode, PermissionMode::ReadOnly)
        && !matches!(act.as_str(), "ping" | "fs_list" | "fs_read" | "set_workspace")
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
                "workspace_dir": sanitize_workspace_dir(workspace_dir),
                "sandbox_root": sanitize_workspace_dir(sandbox_root),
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
        "set_workspace" => {
            let raw_path = args
                .get("path")
                .or_else(|| args.get("workspace_dir"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let want_create = args.get("create").and_then(|v| v.as_bool()).unwrap_or(true);
            match resolve_target_path(raw_path, workspace_dir, sandbox_root, permission_mode) {
                Ok(target) => {
                    let mut created = false;
                    if !target.exists() {
                        if matches!(permission_mode, PermissionMode::ReadOnly) {
                            return BridgeExecutionResult {
                                call_id: call_id.to_string(),
                                status: "denied".to_string(),
                                exit_code: None,
                                duration_ms: start.elapsed().as_millis() as u64,
                                truncated: false,
                                output: String::new(),
                                stderr: format!("只读模式禁止新建目录: {}", target.display()),
                                reason: "read_only_mode_denied".to_string(),
                            };
                        }
                        if want_create {
                            if let Err(e) = fs::create_dir_all(&target) {
                                return BridgeExecutionResult {
                                    call_id: call_id.to_string(),
                                    status: "error".to_string(),
                                    exit_code: Some(1),
                                    duration_ms: start.elapsed().as_millis() as u64,
                                    truncated: false,
                                    output: String::new(),
                                    stderr: format!("创建工作目录失败: {e}"),
                                    reason: "mkdir_failed".to_string(),
                                };
                            }
                            created = true;
                        } else {
                            return BridgeExecutionResult {
                                call_id: call_id.to_string(),
                                status: "error".to_string(),
                                exit_code: Some(1),
                                duration_ms: start.elapsed().as_millis() as u64,
                                truncated: false,
                                output: String::new(),
                                stderr: format!("目标工作目录不存在: {}", target.display()),
                                reason: "path_not_found".to_string(),
                            };
                        }
                    } else if !target.is_dir() {
                        return BridgeExecutionResult {
                            call_id: call_id.to_string(),
                            status: "error".to_string(),
                            exit_code: Some(1),
                            duration_ms: start.elapsed().as_millis() as u64,
                            truncated: false,
                            output: String::new(),
                            stderr: format!("目标路径不是目录: {}", target.display()),
                            reason: "not_a_directory".to_string(),
                        };
                    }
                    let final_dir = canonicalize_lexically(&target);
                    let info = json!({
                        "workspace_dir": final_dir.to_string_lossy().to_string(),
                        "sandbox_root": sanitize_workspace_dir(sandbox_root),
                        "created": created,
                        "permission_mode": permission_mode.as_str(),
                    });
                    BridgeExecutionResult {
                        call_id: call_id.to_string(),
                        status: "ok".to_string(),
                        exit_code: Some(0),
                        duration_ms: start.elapsed().as_millis() as u64,
                        truncated: false,
                        output: serde_json::to_string_pretty(&info).unwrap_or_default(),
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
        "fs_list" => {
            let raw_path = args.get("path").and_then(|v| v.as_str()).unwrap_or(".");
            let depth = args.get("depth").and_then(|v| v.as_u64()).unwrap_or(2).clamp(1, 5) as usize;
            match resolve_target_path(raw_path, workspace_dir, sandbox_root, permission_mode) {
                Ok(target) => {
                    if !target.exists() {
                        let cur_ws = sanitize_workspace_dir(workspace_dir);
                        return BridgeExecutionResult {
                            call_id: call_id.to_string(),
                            status: "error".to_string(),
                            exit_code: Some(1),
                            duration_ms: start.elapsed().as_millis() as u64,
                            truncated: false,
                            output: String::new(),
                            stderr: format!(
                                "目录不存在: {}（当前工作目录已是 {}；如需列出当前目录请直接传 \".\"）",
                                target.display(),
                                cur_ws
                            ),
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
            match resolve_target_path(raw_path, workspace_dir, sandbox_root, permission_mode) {
                Ok(target) => match read_text_file_bounded(&target, start_line, max_lines) {
                    Ok((out_t, truncated)) => BridgeExecutionResult {
                        call_id: call_id.to_string(),
                        status: "ok".to_string(),
                        exit_code: Some(0),
                        duration_ms: start.elapsed().as_millis() as u64,
                        truncated,
                        output: out_t,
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
                        stderr: e,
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
            match resolve_target_path(raw_path, workspace_dir, sandbox_root, permission_mode) {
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
                .map(|s| resolve_target_path(s, workspace_dir, sandbox_root, permission_mode))
                .transpose();

            let cwd_buf = match cwd_opt {
                Ok(Some(p)) => Some(p),
                Ok(None) => {
                    let clean_ws = sanitize_workspace_dir(workspace_dir);
                    if !clean_ws.is_empty() {
                        Some(PathBuf::from(clean_ws))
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
            let raw_target = args.get("target").and_then(|v| v.as_str()).unwrap_or("");
            let target = sanitize_workspace_dir(raw_target);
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
            let lower = target.to_ascii_lowercase();
            let is_web_uri =
                lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("mailto:");
            let effective_target = if is_web_uri {
                target.clone()
            } else {
                match resolve_target_path(&target, workspace_dir, sandbox_root, permission_mode) {
                    Ok(p) => p.to_string_lossy().to_string(),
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
                }
            };

            #[cfg(windows)]
            let open_res = open_target_windows_safe(&effective_target);
            #[cfg(not(windows))]
            let open_res = Command::new("xdg-open")
                .arg(&effective_target)
                .spawn()
                .map(|_| ())
                .map_err(|e| e.to_string());

            match open_res {
                Ok(()) => BridgeExecutionResult {
                    call_id: call_id.to_string(),
                    status: "ok".to_string(),
                    exit_code: Some(0),
                    duration_ms: start.elapsed().as_millis() as u64,
                    truncated: false,
                    output: format!("已打开目标: {effective_target}"),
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

    #[tokio::test]
    async fn sandbox_allows_nested_write_blocks_traversal_and_guards_binary_and_quotes() {
        let dir = tempdir().unwrap();
        let ws_raw = format!("\"{}\"", dir.path().to_string_lossy());

        // Nested non-existent fs_write inside workspace_standard MUST succeed (strips Explorer quotes too!)
        let nested = execute_bridge_action(
            "n1",
            "fs_write",
            &json!({ "path": "a/b/c/nested.txt", "content": "ok-nested" }),
            &PermissionMode::WorkspaceStandard,
            &ws_raw,
            "WIN-TEST",
        )
        .await;
        assert_eq!(nested.status, "ok", "nested write failed: {:?}", nested);

        // Parent traversal MUST be denied even when workspace_dir does not exist yet
        let non_exist_ws = dir.path().join("future_ws").to_string_lossy().to_string();
        let escape = execute_bridge_action(
            "esc1",
            "fs_write",
            &json!({ "path": "../escaped.txt", "content": "nope" }),
            &PermissionMode::WorkspaceStandard,
            &non_exist_ws,
            "WIN-TEST",
        )
        .await;
        assert_eq!(escape.status, "denied");

        // Binary file containing NUL bytes MUST be rejected cleanly by fs_read
        let bin_path = dir.path().join("sample.bin");
        fs::write(&bin_path, b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR").unwrap();
        let bin_res = execute_bridge_action(
            "bin1",
            "fs_read",
            &json!({ "path": "sample.bin" }),
            &PermissionMode::ReadOnly,
            &ws_raw,
            "WIN-TEST",
        )
        .await;
        assert_eq!(bin_res.status, "error");
        assert!(bin_res.stderr.contains("二进制"));

        // PowerShell -EncodedCommand preserves nested double quotes, single quotes, and Chinese UTF-8
        let quoted = execute_bridge_action(
            "q1",
            "shell_exec",
            &json!({ "command": "Write-Output \"quote='双引号UTF8'\"" }),
            &PermissionMode::FullUnrestricted,
            &ws_raw,
            "WIN-TEST",
        )
        .await;
        assert_eq!(quoted.status, "ok");
        assert!(quoted.output.contains("quote='双引号UTF8'"));

        // set_workspace creates & enters subdirectory inside sandbox_root, blocks escape above sandbox_root!
        let set_sub = execute_bridge_action_scoped(
            "sw1",
            "set_workspace",
            &json!({ "path": "sub_project", "create": true }),
            &PermissionMode::WorkspaceStandard,
            &ws_raw,
            &ws_raw,
            "WIN-TEST",
        )
        .await;
        assert_eq!(set_sub.status, "ok", "set_workspace sub failed: {:?}", set_sub);
        assert!(set_sub.output.contains("sub_project"));

        let set_escape = execute_bridge_action_scoped(
            "sw2",
            "set_workspace",
            &json!({ "path": "../../outside", "create": true }),
            &PermissionMode::WorkspaceStandard,
            &ws_raw,
            &ws_raw,
            "WIN-TEST",
        )
        .await;
        assert_eq!(set_escape.status, "denied");

        // Long 20KB PowerShell script (would overflow CreateProcessW 32KB ceiling via -EncodedCommand) MUST succeed via temp .ps1 spill!
        let big_comment = "# ".to_string() + &"a".repeat(20_000) + "\nWrite-Output 'BIG_PS1_SPILL_OK_中文'";
        let big_res = execute_bridge_action(
            "big_ps1",
            "shell_exec",
            &json!({ "command": big_comment }),
            &PermissionMode::WorkspaceStandard,
            &ws_raw,
            "WIN-TEST",
        )
        .await;
        assert_eq!(big_res.status, "ok", "big ps1 spill failed: {:?}", big_res);
        assert!(big_res.output.contains("BIG_PS1_SPILL_OK_中文"));
    }
}
