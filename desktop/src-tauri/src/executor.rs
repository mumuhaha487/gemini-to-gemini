use crate::config::{sanitize_workspace_dir, PermissionMode};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;
use tokio::process::Command;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub const MAX_OUTPUT_BYTES: usize = 16 * 1024; // Hard 16KB UTF-8 truncation ceiling
pub const DEFAULT_SHELL_TIMEOUT_SEC: u64 = 60;
pub const MAX_SHELL_TIMEOUT_SEC: u64 = 300;
pub const IDEMPOTENCY_CACHE_CAPACITY: usize = 100;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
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

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                let can_pop = matches!(normalized.components().next_back(), Some(Component::Normal(_)));
                if can_pop {
                    normalized.pop();
                } else if !normalized.has_root()
                    && !matches!(normalized.components().next(), Some(Component::Prefix(_)))
                {
                    normalized.push(comp.as_os_str());
                }
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    normalized
}

fn canonicalize_lexically_depth(path: &Path, depth: u8) -> PathBuf {
    // Step 1: Collapse lexical `.` / `..` BEFORE walking ancestors so paths like
    // `junction/nonexistent/../secret.txt` never stop `file_name()` on a trailing `..` and skip `fs::canonicalize`.
    let mut existing = normalize_lexical(path);
    let mut tail_rev: Vec<std::ffi::OsString> = Vec::new();

    while !existing.exists() {
        // Also stop at dangling symlinks / NTFS junctions so their target is resolved & checked!
        if fs::read_link(&existing).is_ok() {
            break;
        }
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
    } else if depth < 16 {
        if let Ok(link_target) = fs::read_link(&existing) {
            let clean_target = strip_verbatim_prefix(&link_target);
            let resolved_link = if clean_target.is_absolute() {
                clean_target
            } else {
                existing
                    .parent()
                    .map(|p| p.join(&clean_target))
                    .unwrap_or(clean_target)
            };
            canonicalize_lexically_depth(&resolved_link, depth + 1)
        } else {
            strip_verbatim_prefix(&existing)
        }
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

    normalize_lexical(&rebuilt)
}

/// Resolves a path by lexically normalizing `.`/`..`, canonicalizing its deepest existing ancestor
/// (and resolving dangling symlinks/NTFS junctions), and re-appending remaining segments.
fn canonicalize_lexically(path: &Path) -> PathBuf {
    canonicalize_lexically_depth(path, 0)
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

pub fn resolve_target_path(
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
    let ws = if clean_ws.is_empty() {
        dirs::home_dir()
            .filter(|p| p.is_dir())
            .or_else(|| std::env::current_dir().ok())
            .unwrap_or_else(|| {
                if cfg!(windows) {
                    PathBuf::from(r"C:\")
                } else {
                    PathBuf::from("/")
                }
            })
    } else {
        PathBuf::from(&clean_ws)
    };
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

pub fn guess_mime_type(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "pdf" => "application/pdf",
        "txt" | "log" | "ini" | "cfg" | "env" => "text/plain; charset=utf-8",
        "md" | "markdown" => "text/markdown; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "js" | "mjs" | "cjs" => "application/javascript; charset=utf-8",
        "ts" | "tsx" | "jsx" | "rs" | "py" | "go" | "java" | "c" | "cpp" | "h" | "hpp" | "ps1" | "bat" | "cmd" | "sh" | "yaml" | "yml" | "toml" => "text/plain; charset=utf-8",
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "xml" => "application/xml; charset=utf-8",
        "csv" => "text/csv; charset=utf-8",
        "zip" => "application/zip",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        _ => "application/octet-stream",
    }
}

pub fn sanitize_upload_filename(raw_name: &str) -> Result<String, String> {
    let trimmed = raw_name.trim().to_string();
    if trimmed.is_empty()
        || trimmed == "."
        || trimmed == ".."
        || trimmed.len() > 255
        || trimmed.chars().any(|c| (c as u32) < 0x20)
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains(':')
    {
        return Err("非法文件名（禁止包含路径分隔符、控制字符或相对目录跳转）".to_string());
    }
    Ok(trimmed)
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

/// Strips PowerShell `#< CLIXML ... <Objs ...>...</Objs>` noise if any nested child command emits CLIXML on stderr,
/// while preserving any plain-text stderr lines and extracting `<S S="Error">...</S>` error text cleanly.
fn clean_powershell_clixml(raw: &str) -> String {
    if !raw.contains("#< CLIXML") && !raw.contains("<Objs ") {
        return raw.to_string();
    }
    let mut kept_lines: Vec<String> = Vec::new();
    let mut rest = raw;
    while let Some(idx) = rest.find("#< CLIXML") {
        let before = rest[..idx].trim();
        if !before.is_empty() {
            kept_lines.push(before.to_string());
        }
        let after_marker = &rest[idx + "#< CLIXML".len()..];
        if let Some(end_idx) = after_marker.find("</Objs>") {
            let xml_block = &after_marker[..end_idx + "</Objs>".len()];
            // Extract genuine Error stream entries if any; drop Progress/Information XML chatter
            let mut scan = xml_block;
            while let Some(err_start) = scan.find("<S S=\"Error\">") {
                let inner_after = &scan[err_start + "<S S=\"Error\">".len()..];
                if let Some(err_end) = inner_after.find("</S>") {
                    let msg = inner_after[..err_end]
                        .replace("_x000D__x000A_", "\n")
                        .replace("&lt;", "<")
                        .replace("&gt;", ">")
                        .replace("&amp;", "&")
                        .replace("&quot;", "\"")
                        .replace("&apos;", "'");
                    let trimmed = msg.trim();
                    if !trimmed.is_empty() {
                        kept_lines.push(trimmed.to_string());
                    }
                    scan = &inner_after[err_end + "</S>".len()..];
                } else {
                    break;
                }
            }
            rest = &after_marker[end_idx + "</Objs>".len()..];
        } else {
            // Truncated CLIXML block with no closing tag — discard remaining XML noise
            rest = "";
            break;
        }
    }
    let tail = rest.trim();
    if !tail.is_empty() {
        kept_lines.push(tail.to_string());
    }
    kept_lines.join("\n")
}

const POST_EXIT_PIPE_DRAIN_MS: u64 = 500;

async fn read_pipe_bounded_into<R: tokio::io::AsyncRead + Unpin>(
    mut pipe: R,
    max_capture: usize,
    shared: Arc<StdMutex<(Vec<u8>, bool)>>,
) {
    let mut chunk = [0u8; 4096];
    loop {
        match pipe.read(&mut chunk).await {
            Ok(0) => break,
            Ok(n) => {
                if let Ok(mut guard) = shared.lock() {
                    let (ref mut captured, ref mut overflow) = *guard;
                    if captured.len() < max_capture {
                        let take = (max_capture - captured.len()).min(n);
                        captured.extend_from_slice(&chunk[..take]);
                        if take < n {
                            *overflow = true;
                        }
                    } else {
                        *overflow = true;
                    }
                }
            }
            Err(_) => break,
        }
    }
}

fn snapshot_pipe_buffer(shared: &Arc<StdMutex<(Vec<u8>, bool)>>) -> (String, bool) {
    if let Ok(guard) = shared.lock() {
        (String::from_utf8_lossy(&guard.0).to_string(), guard.1)
    } else {
        (String::new(), false)
    }
}

async fn drain_pipe_after_exit(
    mut handle: tokio::task::JoinHandle<()>,
    shared: &Arc<StdMutex<(Vec<u8>, bool)>>,
    grace_ms: u64,
) -> (String, bool) {
    if tokio::time::timeout(Duration::from_millis(grace_ms), &mut handle)
        .await
        .is_err()
    {
        // Main shell already exited, but a detached background grandchild still holds inherited stdout/stderr pipe handles.
        // Abort the reader cleanly after grace_ms and return all output already flushed by the shell (never deadlock!).
        handle.abort();
    }
    snapshot_pipe_buffer(shared)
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
) -> (String, Option<i32>, String, String, bool, String, Option<String>) {
    let clamped_sec = timeout_sec.clamp(1, MAX_SHELL_TIMEOUT_SEC);
    let clean_cmd = command_str.replace('\0', "");
    let mut temp_script_paths: Vec<PathBuf> = Vec::new();
    let cwd_sentinel_path = std::env::temp_dir().join(format!(
        "g2g_cwd_{}_{}.txt",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let cwd_sentinel_str = cwd_sentinel_path.to_string_lossy().to_string();

    let mut cmd = if cfg!(windows) {
        if shell_kind.eq_ignore_ascii_case("cmd") {
            // Normalize LF -> CRLF and invoke user commands via `call "<user_cmd>"` from an outer wrapper so:
            // 1. Calling other `.cmd`/`.bat` tools (`npm`, `npx`, `yarn`, `mvn`, `code`) returns cleanly to capture `cwd` & `%ERRORLEVEL%`!
            // 2. Explicit `exit /b N` in user commands still persists `cwd` and returns exact exit code `N`!
            let uid = uuid::Uuid::new_v4().simple().to_string();
            let user_file = std::env::temp_dir().join(format!("g2g_cmd_user_{}_{}.cmd", std::process::id(), uid));
            let wrapper_file = std::env::temp_dir().join(format!("g2g_cmd_wrap_{}_{}.cmd", std::process::id(), uid));
            let cmd_crlf = clean_cmd.replace("\r\n", "\n").replace('\n', "\r\n");
            let user_body = format!("{cmd_crlf}\r\n");
            let user_file_str = user_file.to_string_lossy().to_string();
            let wrapper_body = format!(
                "@echo off\r\nchcp 65001 >nul\r\ncall \"{user_file_str}\"\r\nset \"_g2g_ec=%ERRORLEVEL%\"\r\ncd > \"{cwd_sentinel_str}\"\r\nexit /b %_g2g_ec%\r\n"
            );
            if let Err(e) = fs::write(&user_file, user_body.as_bytes()).and_then(|_| fs::write(&wrapper_file, wrapper_body.as_bytes())) {
                let _ = fs::remove_file(&user_file);
                let _ = fs::remove_file(&wrapper_file);
                return (
                    "error".to_string(),
                    None,
                    String::new(),
                    format!("创建临时 CMD 脚本失败: {e}"),
                    false,
                    "temp_script_failed".to_string(),
                    None,
                );
            }
            temp_script_paths.push(user_file);
            temp_script_paths.push(wrapper_file.clone());
            let mut c = Command::new("cmd.exe");
            c.args(["/D", "/C", &wrapper_file.to_string_lossy()]);
            c
        } else {
            let ps_cwd_escaped = cwd_sentinel_str.replace('\'', "''");
            let utf8_wrapped = format!(
                "$ProgressPreference = 'SilentlyContinue'; [Console]::InputEncoding = [System.Text.Encoding]::UTF8; [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; $global:LASTEXITCODE = 0; $_g2g_ok = $true;\ntry {{\n{clean_cmd}\n$_g2g_ok = $?\n}} finally {{\n  try {{ $loc = Get-Location; $p = if ($loc.ProviderPath) {{ $loc.ProviderPath }} else {{ $loc.Path }}; [System.IO.File]::WriteAllText('{ps_cwd_escaped}', $p, [System.Text.Encoding]::UTF8) }} catch {{}}\n}}\nif (-not $_g2g_ok) {{ if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) {{ exit $LASTEXITCODE }} else {{ exit 1 }} }}\n"
            );
            // Always execute via an isolated UTF-8 BOM temp `.ps1` file (`-File`) instead of `-EncodedCommand`:
            // 1. Eliminates Windows PowerShell 5.1's forced `#< CLIXML ...>` XML serialization on stderr for Write-Host / Progress / Information records.
            // 2. Avoids CreateProcessW's 32,767-char command-line ceiling on long scripts.
            // 3. Preserves arbitrary single/double quotes, newlines, and UTF-8 Chinese text faithfully.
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
                    None,
                );
            }
            temp_script_paths.push(tmp_file.clone());
            let mut c = Command::new("powershell.exe");
            c.args([
                "-NoProfile",
                "-NonInteractive",
                "-OutputFormat",
                "Text",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                &tmp_file.to_string_lossy(),
            ]);
            c
        }
    } else {
        let sh_cwd_escaped = cwd_sentinel_str.replace('\'', "'\\''");
        let sh_wrapped = format!(
            "{{ {clean_cmd}; }}; _g2g_ec=$?; pwd > '{sh_cwd_escaped}' 2>/dev/null || true; exit $_g2g_ec"
        );
        let mut c = Command::new("sh");
        c.args(["-c", &sh_wrapped]);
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
            for p in &temp_script_paths {
                let _ = fs::remove_file(p);
            }
            let _ = fs::remove_file(&cwd_sentinel_path);
            return (
                "error".to_string(),
                None,
                String::new(),
                format!("启动终端进程失败: {e}"),
                false,
                "spawn_failed".to_string(),
                None,
            );
        }
    };

    let child_pid = child.id();
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let pipe_cap = MAX_OUTPUT_BYTES + 4096;
    let out_buf = Arc::new(StdMutex::new((Vec::with_capacity(pipe_cap.min(16384)), false)));
    let err_buf = Arc::new(StdMutex::new((Vec::with_capacity(pipe_cap.min(16384)), false)));

    let out_buf_clone = Arc::clone(&out_buf);
    let out_task = tokio::spawn(async move {
        if let Some(s) = stdout_pipe {
            read_pipe_bounded_into(s, pipe_cap, out_buf_clone).await;
        }
    });
    let err_buf_clone = Arc::clone(&err_buf);
    let err_task = tokio::spawn(async move {
        if let Some(s) = stderr_pipe {
            read_pipe_bounded_into(s, pipe_cap, err_buf_clone).await;
        }
    });

    let exec_result = match tokio::time::timeout(Duration::from_secs(clamped_sec), child.wait()).await {
        Ok(Ok(status)) => {
            let ((raw_out, pipe_trunc_o), (raw_err, pipe_trunc_e)) = tokio::join!(
                drain_pipe_after_exit(out_task, &out_buf, POST_EXIT_PIPE_DRAIN_MS),
                drain_pipe_after_exit(err_task, &err_buf, POST_EXIT_PIPE_DRAIN_MS),
            );
            let clean_err = clean_powershell_clixml(&raw_err);
            let (out_t, trunc_o) = truncate_utf8_bytes(&raw_out, MAX_OUTPUT_BYTES);
            let (err_t, trunc_e) = truncate_utf8_bytes(&clean_err, MAX_OUTPUT_BYTES);
            let code = status.code();
            let st_str = if status.success() { "ok" } else { "error" };
            let observed_cwd = fs::read_to_string(&cwd_sentinel_path)
                .ok()
                .map(|s| s.trim_start_matches('\u{FEFF}').trim().to_string())
                .filter(|s| !s.is_empty());
            (
                st_str.to_string(),
                code,
                out_t,
                err_t,
                trunc_o || trunc_e || pipe_trunc_o || pipe_trunc_e,
                if status.success() { String::new() } else { "non_zero_exit".to_string() },
                observed_cwd,
            )
        }
        Ok(Err(e)) => {
            if let Some(pid) = child_pid {
                kill_process_tree(pid).await;
            }
            out_task.abort();
            err_task.abort();
            (
                "error".to_string(),
                None,
                String::new(),
                format!("等待命令退出失败: {e}"),
                false,
                "wait_failed".to_string(),
                None,
            )
        }
        Err(_) => {
            // TIMEOUT -> strictly kill entire child process tree via taskkill /T /F!
            if let Some(pid) = child_pid {
                kill_process_tree(pid).await;
            }
            let _ = child.kill().await;
            let ((raw_out, pipe_trunc_o), (raw_err, pipe_trunc_e)) = tokio::join!(
                drain_pipe_after_exit(out_task, &out_buf, 400),
                drain_pipe_after_exit(err_task, &err_buf, 400),
            );
            let clean_err = clean_powershell_clixml(&raw_err);
            let (out_t, trunc_o) = truncate_utf8_bytes(&raw_out, MAX_OUTPUT_BYTES);
            let (err_t, trunc_e) = truncate_utf8_bytes(&clean_err, MAX_OUTPUT_BYTES);
            (
                "timeout".to_string(),
                None,
                out_t,
                err_t,
                trunc_o || trunc_e || pipe_trunc_o || pipe_trunc_e,
                format!("command_timeout_{clamped_sec}s_tree_killed"),
                None,
            )
        }
    };

    for p in &temp_script_paths {
        let _ = fs::remove_file(p);
    }
    let _ = fs::remove_file(&cwd_sentinel_path);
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
        && !matches!(act.as_str(), "ping" | "fs_list" | "fs_list_detail" | "fs_read" | "set_workspace")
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
            cwd: None,
        };
    }

    match act.as_str() {
        "ping" => {
            let clean_ws = sanitize_workspace_dir(workspace_dir);
            let info = json!({
                "pong": true,
                "device": device_name,
                "os": std::env::consts::OS,
                "arch": std::env::consts::ARCH,
                "workspace_dir": clean_ws,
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
                cwd: if clean_ws.is_empty() { None } else { Some(clean_ws) },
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
                                cwd: None,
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
                                    cwd: None,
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
                                cwd: None,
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
                            cwd: None,
                        };
                    }
                    let final_dir = canonicalize_lexically(&target);
                    let final_dir_str = final_dir.to_string_lossy().to_string();
                    let info = json!({
                        "workspace_dir": final_dir_str,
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
                        cwd: Some(final_dir_str),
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
                    cwd: None,
                },
            }
        }
        "fs_list_detail" => {
            let raw_path = args.get("path").and_then(|v| v.as_str()).unwrap_or(".");
            match resolve_target_path(raw_path, workspace_dir, sandbox_root, permission_mode) {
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
                            cwd: None,
                        };
                    }
                    if !target.is_dir() {
                        return BridgeExecutionResult {
                            call_id: call_id.to_string(),
                            status: "error".to_string(),
                            exit_code: Some(1),
                            duration_ms: start.elapsed().as_millis() as u64,
                            truncated: false,
                            output: String::new(),
                            stderr: format!("目标路径不是目录: {}", target.display()),
                            reason: "not_a_directory".to_string(),
                            cwd: None,
                        };
                    }
                    let cwd_canon = canonicalize_lexically(&target);
                    let cwd_str = cwd_canon.to_string_lossy().to_string();
                    let parent_str = cwd_canon
                        .parent()
                        .and_then(|p| {
                            let ps = p.to_string_lossy().to_string();
                            if ps.is_empty() || ps == cwd_str {
                                return None;
                            }
                            resolve_target_path(&ps, workspace_dir, sandbox_root, permission_mode)
                                .ok()
                                .map(|okp| okp.to_string_lossy().to_string())
                        })
                        .unwrap_or_default();

                    let mut raw_entries: Vec<(bool, String, u64, u64)> = Vec::new();
                    if let Ok(rd) = fs::read_dir(&cwd_canon) {
                        for item in rd.filter_map(|e| e.ok()) {
                            let name = item.file_name().to_string_lossy().to_string();
                            let meta = item.metadata().ok();
                            let is_dir = meta.as_ref().map(|m| m.is_dir()).unwrap_or(false);
                            let size = if is_dir { 0 } else { meta.as_ref().map(|m| m.len()).unwrap_or(0) };
                            let mtime_ms = meta
                                .as_ref()
                                .and_then(|m| m.modified().ok())
                                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                                .map(|d| d.as_millis() as u64)
                                .unwrap_or(0);
                            raw_entries.push((is_dir, name, size, mtime_ms));
                        }
                    }
                    raw_entries.sort_by(|a, b| {
                        b.0.cmp(&a.0)
                            .then_with(|| a.1.to_ascii_lowercase().cmp(&b.1.to_ascii_lowercase()))
                    });

                    // Cap payload safely below 56 KB (valid JSON always!)
                    let mut entries_json: Vec<Value> = Vec::new();
                    let mut approx_bytes: usize = 512;
                    let mut truncated_entries = false;
                    for (is_dir, name, size, mtime_ms) in raw_entries.into_iter().take(600) {
                        let est = name.len() + 72;
                        if approx_bytes + est > 52_000 {
                            truncated_entries = true;
                            break;
                        }
                        approx_bytes += est;
                        entries_json.push(json!({
                            "name": name,
                            "is_dir": is_dir,
                            "size": size,
                            "mtime_ms": mtime_ms,
                        }));
                    }

                    let payload = json!({
                        "cwd": cwd_str,
                        "parent": parent_str,
                        "sandbox_root": sanitize_workspace_dir(sandbox_root),
                        "permission_mode": permission_mode.as_str(),
                        "truncated_entries": truncated_entries,
                        "entries": entries_json,
                    });
                    BridgeExecutionResult {
                        call_id: call_id.to_string(),
                        status: "ok".to_string(),
                        exit_code: Some(0),
                        duration_ms: start.elapsed().as_millis() as u64,
                        truncated: truncated_entries,
                        output: serde_json::to_string(&payload).unwrap_or_default(),
                        stderr: String::new(),
                        reason: String::new(),
                        cwd: Some(cwd_str),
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
                    cwd: None,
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
                            cwd: None,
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
                        cwd: None,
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
                    cwd: None,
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
                        cwd: None,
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
                        cwd: None,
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
                    cwd: None,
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
                            cwd: None,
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
                            cwd: None,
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
                    cwd: None,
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
                    cwd: None,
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
                        match resolve_target_path(&clean_ws, workspace_dir, sandbox_root, permission_mode) {
                            Ok(p) => Some(p),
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
                                    cwd: None,
                                };
                            }
                        }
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
                        cwd: None,
                    };
                }
            };

            let (status, exit_code, output, stderr, truncated, reason, observed_cwd) =
                execute_shell_command(cmd_str, shell_kind, cwd_buf.as_deref(), timeout_sec).await;
            // Persist updated cwd ONLY if it remains inside sandbox_root under workspace_standard / read_only!
            let validated_cwd = observed_cwd
                .and_then(|raw_c| {
                    resolve_target_path(&raw_c, workspace_dir, sandbox_root, permission_mode)
                        .ok()
                        .filter(|p| p.is_dir())
                        .map(|p| p.to_string_lossy().to_string())
                })
                .or_else(|| cwd_buf.as_ref().map(|p| p.to_string_lossy().to_string()));
            BridgeExecutionResult {
                call_id: call_id.to_string(),
                status,
                exit_code,
                duration_ms: start.elapsed().as_millis() as u64,
                truncated,
                output,
                stderr,
                reason,
                cwd: validated_cwd,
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
                    cwd: None,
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
                            cwd: None,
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
                    cwd: None,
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
                    cwd: None,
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
            cwd: None,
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
                    cwd: None,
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

    #[tokio::test]
    async fn powershell_suppresses_clixml_for_write_host_and_progress_and_blocks_cwd_escape() {
        let dir = tempdir().unwrap();
        let ws = dir.path().join("sandbox");
        let outside = dir.path().join("outside");
        fs::create_dir_all(&ws).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let ws_str = ws.to_string_lossy().to_string();
        let out_str = outside.to_string_lossy().to_string();

        // Short -EncodedCommand path: Write-Progress + Write-Host MUST produce zero #< CLIXML noise
        let res = execute_bridge_action_scoped(
            "clixml_1",
            "shell_exec",
            &json!({
                "command": "Write-Progress -Activity 'Checking' -Status 'Preparing' -PercentComplete 50; Write-Host '=== GPU ===' -ForegroundColor DarkYellow; Write-Output 'CLEAN_OUT_OK'"
            }),
            &PermissionMode::WorkspaceStandard,
            &ws_str,
            &ws_str,
            "WIN-TEST",
        )
        .await;
        assert_eq!(res.status, "ok", "clixml test failed: {:?}", res);
        assert!(res.output.contains("CLEAN_OUT_OK"));
        assert!(!res.stderr.contains("CLIXML"), "stderr leaked CLIXML: {}", res.stderr);
        assert!(!res.stderr.contains("<Objs"), "stderr leaked XML Objs: {}", res.stderr);
        assert!(!res.output.contains("CLIXML"), "stdout leaked CLIXML: {}", res.output);

        // Long >2.5KB -File spill path: Write-Progress + Write-Host MUST also produce zero CLIXML
        let long_cmd = format!(
            "# {}\nWrite-Progress -Activity 'Long' -Status 'Step' -PercentComplete 80; Write-Host 'HOST_LINE'; Write-Output 'LONG_CLEAN_OK'",
            "x".repeat(3000)
        );
        let res_long = execute_bridge_action_scoped(
            "clixml_2",
            "shell_exec",
            &json!({ "command": long_cmd }),
            &PermissionMode::WorkspaceStandard,
            &ws_str,
            &ws_str,
            "WIN-TEST",
        )
        .await;
        assert_eq!(res_long.status, "ok", "long clixml test failed: {:?}", res_long);
        assert!(res_long.output.contains("LONG_CLEAN_OK"));
        assert!(!res_long.stderr.contains("CLIXML"), "long stderr leaked CLIXML: {}", res_long.stderr);

        // Out-of-sandbox default workspace_dir MUST be denied even when args.cwd is omitted
        let escaped_cwd = execute_bridge_action_scoped(
            "cwd_esc",
            "shell_exec",
            &json!({ "command": "Write-Output 'SHOULD_NOT_RUN'" }),
            &PermissionMode::WorkspaceStandard,
            &out_str,
            &ws_str,
            "WIN-TEST",
        )
        .await;
        assert_eq!(escaped_cwd.status, "denied", "expected denied for out-of-sandbox default cwd: {:?}", escaped_cwd);
    }

    #[tokio::test]
    async fn persistent_cwd_tracks_cd_in_powershell_and_cmd_and_fs_list_detail_respects_sandbox() {
        let dir = tempdir().unwrap();
        let ws = dir.path().join("sandbox");
        let sub = ws.join("sub_alpha");
        let outside = dir.path().join("outside");
        fs::create_dir_all(&sub).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(sub.join("photo.png"), b"\x89PNG\r\n\x1a\n").unwrap();
        fs::write(ws.join("readme.txt"), "中文测试").unwrap();

        let ws_str = ws.to_string_lossy().to_string();

        // 1. PowerShell `cd sub_alpha` returns updated cwd inside sandbox
        let ps_cd = execute_bridge_action_scoped(
            "ps_cd_1",
            "shell_exec",
            &json!({ "command": "cd sub_alpha; Write-Output 'PS_CD_OK'", "shell": "powershell" }),
            &PermissionMode::WorkspaceStandard,
            &ws_str,
            &ws_str,
            "WIN-TEST",
        )
        .await;
        assert_eq!(ps_cd.status, "ok", "ps cd failed: {:?}", ps_cd);
        assert!(ps_cd.output.contains("PS_CD_OK"));
        let ps_new_cwd = ps_cd.cwd.clone().expect("expected cwd from PowerShell cd");
        assert!(
            ps_new_cwd.to_ascii_lowercase().ends_with("sub_alpha"),
            "unexpected ps cwd: {ps_new_cwd}"
        );

        // 2. CMD `cd sub_alpha` with chcp 65001 UTF-8 returns updated cwd & Chinese output cleanly
        let cmd_cd = execute_bridge_action_scoped(
            "cmd_cd_1",
            "shell_exec",
            &json!({ "command": "cd sub_alpha && echo CMD中文OK", "shell": "cmd" }),
            &PermissionMode::WorkspaceStandard,
            &ws_str,
            &ws_str,
            "WIN-TEST",
        )
        .await;
        assert_eq!(cmd_cd.status, "ok", "cmd cd failed: {:?}", cmd_cd);
        assert!(cmd_cd.output.contains("CMD中文OK"), "cmd output: {}", cmd_cd.output);
        let cmd_new_cwd = cmd_cd.cwd.clone().expect("expected cwd from CMD cd");
        assert!(
            cmd_new_cwd.to_ascii_lowercase().ends_with("sub_alpha"),
            "unexpected cmd cwd: {cmd_new_cwd}"
        );

        // 3. Attempting `cd ..` outside sandbox_root under workspace_standard MUST NOT persist outside cwd!
        let ps_escape = execute_bridge_action_scoped(
            "ps_cd_esc",
            "shell_exec",
            &json!({ "command": "cd ..", "shell": "powershell" }),
            &PermissionMode::WorkspaceStandard,
            &ws_str,
            &ws_str,
            "WIN-TEST",
        )
        .await;
        assert_eq!(ps_escape.status, "ok");
        let kept_cwd = ps_escape.cwd.clone().unwrap_or_default();
        assert!(
            kept_cwd.to_ascii_lowercase().ends_with("sandbox"),
            "sandbox escape leaked into cwd: {kept_cwd}"
        );

        // 4. fs_list_detail lists entries with is_dir, size, mtime_ms, omits parent at sandbox root, includes parent in subdir
        let list_root = execute_bridge_action_scoped(
            "list_1",
            "fs_list_detail",
            &json!({ "path": "." }),
            &PermissionMode::ReadOnly,
            &ws_str,
            &ws_str,
            "WIN-TEST",
        )
        .await;
        assert_eq!(list_root.status, "ok", "fs_list_detail root failed: {:?}", list_root);
        let root_json: Value = serde_json::from_str(&list_root.output).unwrap();
        assert_eq!(root_json["parent"].as_str().unwrap_or(""), "");
        let entries = root_json["entries"].as_array().unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0]["name"], "sub_alpha");
        assert_eq!(entries[0]["is_dir"], true);
        assert_eq!(entries[1]["name"], "readme.txt");
        assert_eq!(entries[1]["is_dir"], false);

        let list_sub = execute_bridge_action_scoped(
            "list_2",
            "fs_list_detail",
            &json!({ "path": "sub_alpha" }),
            &PermissionMode::ReadOnly,
            &ws_str,
            &ws_str,
            "WIN-TEST",
        )
        .await;
        assert_eq!(list_sub.status, "ok");
        let sub_json: Value = serde_json::from_str(&list_sub.output).unwrap();
        assert!(sub_json["parent"].as_str().unwrap_or("").to_ascii_lowercase().ends_with("sandbox"));
        assert_eq!(sub_json["entries"][0]["name"], "photo.png");

        // 5. fs_list_detail blocks ../ escape under workspace_standard
        let list_esc = execute_bridge_action_scoped(
            "list_esc",
            "fs_list_detail",
            &json!({ "path": "../outside" }),
            &PermissionMode::WorkspaceStandard,
            &ws_str,
            &ws_str,
            "WIN-TEST",
        )
        .await;
        assert_eq!(list_esc.status, "denied");

        // 6. Helper sanity: guess_mime_type & sanitize_upload_filename
        assert_eq!(guess_mime_type(Path::new("shot.PNG")), "image/png");
        assert_eq!(guess_mime_type(Path::new("a.webp")), "image/webp");
        assert_eq!(guess_mime_type(Path::new("archive.bin")), "application/octet-stream");
        assert_eq!(sanitize_upload_filename("测试 截图.png").unwrap(), "测试 截图.png");
        assert!(sanitize_upload_filename("../evil.txt").is_err());
        assert!(sanitize_upload_filename("sub\\evil.txt").is_err());
        assert!(sanitize_upload_filename("C:evil.txt").is_err());
        assert!(sanitize_upload_filename("..").is_err());
        assert!(sanitize_upload_filename("").is_err());
        assert!(sanitize_upload_filename("bad\nname.txt").is_err());
    }

    #[tokio::test]
    async fn cmd_batch_subcall_and_powershell_exit_codes_preserve_cwd_and_status() {
        let dir = tempdir().unwrap();
        let ws = dir.path().join("sandbox");
        let sub = ws.join("sub_beta");
        fs::create_dir_all(&sub).unwrap();
        // Create a local helper `.cmd` file to mimic `npm.cmd` / `yarn.cmd` batch-to-batch chaining!
        let helper_cmd = sub.join("helper_tool.cmd");
        fs::write(&helper_cmd, "@echo HELPER_BATCH_RAN\r\n@exit /b 0\r\n").unwrap();
        let ws_str = ws.to_string_lossy().to_string();

        // 1. CMD calling another `.cmd` without `call` MUST still persist `cwd` via outer wrapper!
        let cmd_batch = execute_bridge_action_scoped(
            "cmd_batch_1",
            "shell_exec",
            &json!({ "command": "cd sub_beta && helper_tool.cmd", "shell": "cmd" }),
            &PermissionMode::WorkspaceStandard,
            &ws_str,
            &ws_str,
            "WIN-TEST",
        )
        .await;
        assert_eq!(cmd_batch.status, "ok", "cmd batch failed: {:?}", cmd_batch);
        assert!(cmd_batch.output.contains("HELPER_BATCH_RAN"));
        assert!(
            cmd_batch
                .cwd
                .as_deref()
                .unwrap_or("")
                .to_ascii_lowercase()
                .ends_with("sub_beta"),
            "CMD lost persistent cwd after invoking .cmd tool: {:?}",
            cmd_batch.cwd
        );

        // 2. CMD LF-only multiline with explicit `exit /b 5` MUST preserve both exit_code=5 and updated cwd!
        let cmd_exit = execute_bridge_action_scoped(
            "cmd_exit_5",
            "shell_exec",
            &json!({ "command": "cd sub_beta\nexit /b 5", "shell": "cmd" }),
            &PermissionMode::WorkspaceStandard,
            &ws_str,
            &ws_str,
            "WIN-TEST",
        )
        .await;
        assert_eq!(cmd_exit.status, "error");
        assert_eq!(cmd_exit.exit_code, Some(5));
        assert!(
            cmd_exit
                .cwd
                .as_deref()
                .unwrap_or("")
                .to_ascii_lowercase()
                .ends_with("sub_beta"),
            "CMD lost cwd on exit /b 5: {:?}",
            cmd_exit.cwd
        );

        // 3. PowerShell failing native command `cmd /c exit 7` MUST propagate exit_code=7 and status=error while keeping cwd!
        let ps_native_err = execute_bridge_action_scoped(
            "ps_exit_7",
            "shell_exec",
            &json!({ "command": "cd sub_beta; cmd /c exit 7", "shell": "powershell" }),
            &PermissionMode::WorkspaceStandard,
            &ws_str,
            &ws_str,
            "WIN-TEST",
        )
        .await;
        assert_eq!(ps_native_err.status, "error", "expected error on native exit 7: {:?}", ps_native_err);
        assert_eq!(ps_native_err.exit_code, Some(7));
        assert!(
            ps_native_err
                .cwd
                .as_deref()
                .unwrap_or("")
                .to_ascii_lowercase()
                .ends_with("sub_beta"),
            "PS lost cwd on native exit 7: {:?}",
            ps_native_err.cwd
        );

        // 4. PowerShell non-terminating cmdlet error MUST propagate non-zero exit code (not green ok)!
        let ps_cmdlet_err = execute_bridge_action_scoped(
            "ps_cmdlet_err",
            "shell_exec",
            &json!({ "command": "Get-Item nonexistent_bridge_target_xyz_999", "shell": "powershell" }),
            &PermissionMode::WorkspaceStandard,
            &ws_str,
            &ws_str,
            "WIN-TEST",
        )
        .await;
        assert_eq!(ps_cmdlet_err.status, "error", "expected error on failed cmdlet: {:?}", ps_cmdlet_err);
        assert_eq!(ps_cmdlet_err.exit_code, Some(1));

        // 5. Empty workspace_dir under FullUnrestricted MUST resolve "." to a valid existing directory!
        let empty_ws_list = execute_bridge_action_scoped(
            "list_empty_ws",
            "fs_list_detail",
            &json!({ "path": "." }),
            &PermissionMode::FullUnrestricted,
            "",
            "",
            "WIN-TEST",
        )
        .await;
        assert_eq!(empty_ws_list.status, "ok", "empty workspace_dir list failed: {:?}", empty_ws_list);
        assert!(empty_ws_list.cwd.as_deref().map(|s| !s.is_empty()).unwrap_or(false));
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn ntfs_junction_and_trailing_dotdot_escape_are_strictly_blocked() {
        let dir = tempdir().unwrap();
        let ws = dir.path().join("sandbox");
        let outside = dir.path().join("outside");
        let dangling_target = dir.path().join("will_be_deleted");
        fs::create_dir_all(&ws).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::create_dir_all(&dangling_target).unwrap();
        fs::write(outside.join("secret.txt"), "TOP_SECRET_OUTSIDE").unwrap();

        let junc = ws.join("junc_out");
        let dangling_junc = ws.join("junc_dangling");
        let st1 = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J", &junc.to_string_lossy(), &outside.to_string_lossy()])
            .status()
            .unwrap();
        assert!(st1.success(), "mklink /J failed");
        let st2 = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J", &dangling_junc.to_string_lossy(), &dangling_target.to_string_lossy()])
            .status()
            .unwrap();
        assert!(st2.success(), "mklink /J dangling failed");
        fs::remove_dir(&dangling_target).unwrap();

        let ws_str = ws.to_string_lossy().to_string();

        // Direct read via junction -> MUST be denied
        let r1 = execute_bridge_action_scoped(
            "j1",
            "fs_read",
            &json!({ "path": "junc_out/secret.txt" }),
            &PermissionMode::WorkspaceStandard,
            &ws_str,
            &ws_str,
            "WIN-TEST",
        )
        .await;
        assert_eq!(r1.status, "denied", "junction direct read should be denied: {:?}", r1);

        // Trailing `..` bypass `junc_out/nonexistent/../secret.txt` -> MUST be denied!
        let r2 = execute_bridge_action_scoped(
            "j2",
            "fs_read",
            &json!({ "path": "junc_out/nonexistent/../secret.txt" }),
            &PermissionMode::WorkspaceStandard,
            &ws_str,
            &ws_str,
            "WIN-TEST",
        )
        .await;
        assert_eq!(r2.status, "denied", "junction nonexistent/.. read bypass must be denied: {:?}", r2);

        // Write via `junc_out/nonexistent/../pwned.txt` -> MUST be denied and file MUST NOT exist in outside!
        let w1 = execute_bridge_action_scoped(
            "j3",
            "fs_write",
            &json!({ "path": "junc_out/nonexistent/../pwned.txt", "content": "hacked" }),
            &PermissionMode::WorkspaceStandard,
            &ws_str,
            &ws_str,
            "WIN-TEST",
        )
        .await;
        assert_eq!(w1.status, "denied", "junction write bypass must be denied: {:?}", w1);
        assert!(!outside.join("pwned.txt").exists());

        // Dangling junction pointing outside sandbox -> MUST be denied!
        let w2 = execute_bridge_action_scoped(
            "j4",
            "fs_write",
            &json!({ "path": "junc_dangling/escaped.txt", "content": "hacked" }),
            &PermissionMode::WorkspaceStandard,
            &ws_str,
            &ws_str,
            "WIN-TEST",
        )
        .await;
        assert_eq!(w2.status, "denied", "dangling junction write must be denied: {:?}", w2);
        assert!(!dangling_target.join("escaped.txt").exists());

        // Clean up junctions before tempdir drops
        let _ = std::process::Command::new("cmd").args(["/C", "rmdir", &junc.to_string_lossy()]).status();
        let _ = std::process::Command::new("cmd").args(["/C", "rmdir", &dangling_junc.to_string_lossy()]).status();
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn powershell_start_process_with_inherited_pipes_never_deadlocks_shell_exec() {
        let dir = tempdir().unwrap();
        let ws = dir.path().to_string_lossy().to_string();
        let started = Instant::now();
        // Spawns a 10s background child with -RedirectStandardOutput & -NoNewWindow (which inherits powershell's pipe handles on Windows).
        // `execute_bridge_action` MUST return in <=3.5s after powershell.exe exits (never hang 10s+!) and preserve the child PID output.
        let res = execute_bridge_action(
            "bg_pipe_1",
            "shell_exec",
            &json!({
                "command": "Start-Process ping -ArgumentList '-n','12','127.0.0.1' -RedirectStandardOutput 'bg.out' -RedirectStandardError 'bg.err' -NoNewWindow -PassThru | Select-Object -ExpandProperty Id",
                "timeout_sec": 15
            }),
            &PermissionMode::WorkspaceStandard,
            &ws,
            "WIN-TEST",
        )
        .await;
        let elapsed = started.elapsed();
        assert_eq!(res.status, "ok", "background launch failed: {:?}", res);
        let pid_num = res.output.trim().parse::<u32>().ok();
        assert!(
            pid_num.is_some(),
            "expected spawned child PID in output, got: {:?}",
            res.output
        );
        if let Some(pid) = pid_num {
            kill_process_tree(pid).await;
        }
        assert!(
            elapsed < Duration::from_secs(4),
            "shell_exec hung waiting on inherited child pipe handles ({elapsed:?})"
        );
    }
}
