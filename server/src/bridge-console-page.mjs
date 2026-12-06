/**
 * Self-contained lightweight Web Console for `GET /bridge-console?token=...`
 * Designed for BOTH:
 * 1. Gemini Task built-in browser automation (stable semantic DOM IDs: #shell-select, #cmd-input, #run-btn, #terminal-output, #exec-state, #image-preview).
 * 2. Human cross-device remote Windows management (PowerShell/CMD dual terminal with persistent cwd, file browser, zero-disk streaming upload/download & inline image preview).
 *
 * ZERO external CDN/font/script requests; strict `textContent` DOM rendering to prevent XSS on untrusted filenames/outputs.
 */

export function renderBridgeConsoleHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="referrer" content="no-referrer" />
  <title>Bridge Console — 云端终端与文件中转台</title>
  <style>
    :root {
      --bg: #0f1115;
      --panel: #171a21;
      --panel-2: #1e222b;
      --border: #2c3240;
      --text: #e7ebf2;
      --muted: #9aa3b2;
      --accent: #f3f5f8;
      --accent-fg: #111318;
      --ok: #34d399;
      --warn: #fbbf24;
      --err: #f87171;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      font-size: 14px;
      line-height: 1.45;
    }
    button, input, select, textarea {
      font-family: inherit;
      font-size: 13px;
      color: var(--text);
    }
    button {
      background: var(--panel-2);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 6px 12px;
      cursor: pointer;
      transition: background 0.15s ease, border-color 0.15s ease, opacity 0.15s ease;
    }
    button:hover:not(:disabled) {
      background: #282e3b;
      border-color: #465066;
    }
    button.primary {
      background: var(--accent);
      color: var(--accent-fg);
      border-color: var(--accent);
      font-weight: 600;
    }
    button.primary:hover:not(:disabled) {
      opacity: 0.9;
    }
    button:disabled, input:disabled, select:disabled, textarea:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }
    input, select, textarea {
      background: #111318;
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 7px 10px;
      outline: none;
    }
    input:focus, select:focus, textarea:focus {
      border-color: #6b7894;
    }
    a.btn-link {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      background: var(--panel-2);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 4px 9px;
      color: var(--text);
      text-decoration: none;
      font-size: 12px;
    }
    a.btn-link:hover { background: #282e3b; }

    .topbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 10px 16px;
      background: var(--panel);
      border-bottom: 1px solid var(--border);
      position: sticky;
      top: 0;
      z-index: 20;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .brand-title {
      font-weight: 700;
      font-size: 15px;
      letter-spacing: 0.01em;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 9px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      border: 1px solid var(--border);
      background: var(--panel-2);
      font-family: var(--mono);
    }
    .badge.ok { color: var(--ok); border-color: rgba(52, 211, 153, 0.4); }
    .badge.warn { color: var(--warn); border-color: rgba(251, 191, 36, 0.4); }
    .badge.err { color: var(--err); border-color: rgba(248, 113, 113, 0.4); }

    .auth-bar {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    #token-input {
      width: 260px;
      font-family: var(--mono);
    }

    .status-strip {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 12px;
      padding: 8px 16px;
      background: #13161c;
      border-bottom: 1px solid var(--border);
      font-size: 12px;
      color: var(--muted);
    }
    .status-item {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      max-width: 100%;
    }
    .status-item strong { color: var(--text); font-family: var(--mono); word-break: break-all; }

    .banner {
      margin: 10px 16px 0;
      padding: 9px 12px;
      border-radius: 6px;
      font-size: 13px;
      border: 1px solid var(--border);
      background: var(--panel);
      display: none;
    }
    .banner.show { display: block; }
    .banner.err { border-color: rgba(248, 113, 113, 0.5); color: #fecaca; background: rgba(127, 29, 29, 0.25); }
    .banner.warn { border-color: rgba(251, 191, 36, 0.45); color: #fde68a; background: rgba(120, 53, 15, 0.22); }
    .banner.ok { border-color: rgba(52, 211, 153, 0.4); color: #a7f3d0; background: rgba(6, 78, 59, 0.22); }

    .workspace {
      display: grid;
      grid-template-columns: minmax(340px, 1.15fr) minmax(340px, 1fr);
      gap: 14px;
      padding: 14px 16px 24px;
      align-items: start;
    }
    @media (max-width: 960px) {
      .workspace { grid-template-columns: 1fr; }
    }

    .card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 10px;
      overflow: hidden;
    }
    .card-hdr {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 10px 12px;
      background: var(--panel-2);
      border-bottom: 1px solid var(--border);
    }
    .card-title {
      font-weight: 600;
      font-size: 13px;
      display: inline-flex;
      align-items: center;
      gap: 8px;
    }
    .card-body { padding: 12px; }

    .term-controls {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      margin-bottom: 10px;
    }
    #cmd-input {
      width: 100%;
      font-family: var(--mono);
      min-height: 76px;
      resize: vertical;
      line-height: 1.45;
    }
    .term-actions {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-top: 8px;
    }
    #terminal-output {
      margin: 12px 0 0;
      padding: 12px;
      background: #0a0c10;
      border: 1px solid var(--border);
      border-radius: 8px;
      font-family: var(--mono);
      font-size: 12.5px;
      line-height: 1.5;
      min-height: 320px;
      max-height: 580px;
      overflow: auto;
      white-space: pre-wrap;
      word-break: break-word;
      color: #dbe4f0;
    }

    .cwd-bar {
      display: flex;
      gap: 6px;
      align-items: center;
      margin-bottom: 10px;
    }
    #cwd-input {
      flex: 1;
      min-width: 120px;
      font-family: var(--mono);
    }

    .file-table-wrap {
      max-height: 320px;
      overflow: auto;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: #111318;
    }
    table.files {
      width: 100%;
      border-collapse: collapse;
      font-size: 12.5px;
    }
    table.files th, table.files td {
      padding: 6px 8px;
      border-bottom: 1px solid #1e232d;
      text-align: left;
      vertical-align: middle;
    }
    table.files th {
      background: #181c24;
      color: var(--muted);
      font-weight: 600;
      position: sticky;
      top: 0;
    }
    table.files tr:hover td { background: #171c26; }
    .file-name-btn {
      background: transparent;
      border: none;
      padding: 2px 4px;
      text-align: left;
      color: var(--text);
      font-family: var(--mono);
      cursor: pointer;
      word-break: break-all;
    }
    .file-name-btn:hover { text-decoration: underline; background: transparent; }
    .file-name-btn.is-dir { font-weight: 700; color: #f8fafc; }
    .file-name-btn.is-img { color: #a7f3d0; }
    .file-actions { display: flex; gap: 4px; flex-wrap: nowrap; }
    .file-actions button { padding: 3px 7px; font-size: 11.5px; }
    .mono { font-family: var(--mono); }
    .muted { color: var(--muted); }

    .preview-panel {
      margin-top: 12px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: #101319;
      display: none;
      overflow: hidden;
    }
    .preview-panel.show { display: block; }
    .preview-hdr {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      padding: 8px 10px;
      background: var(--panel-2);
      border-bottom: 1px solid var(--border);
      font-size: 12px;
    }
    .preview-body { padding: 10px; }
    #image-preview {
      display: block;
      max-width: 100%;
      max-height: 460px;
      width: auto;
      height: auto;
      margin: 0 auto;
      border-radius: 6px;
      background: #080a0d;
      border: 1px solid var(--border);
    }
    #base64-output {
      display: none;
      width: 100%;
      min-height: 68px;
      margin-top: 8px;
      font-family: var(--mono);
      font-size: 11.5px;
    }
    #base64-output.show { display: block; }
    #text-preview {
      margin: 0;
      max-height: 300px;
      overflow: auto;
      white-space: pre-wrap;
      word-break: break-word;
      font-family: var(--mono);
      font-size: 12px;
      background: #0a0c10;
      padding: 10px;
      border-radius: 6px;
      border: 1px solid var(--border);
    }

    .upload-box {
      margin-top: 12px;
      border: 1px dashed #3f485c;
      border-radius: 8px;
      padding: 12px;
      background: #12151c;
    }
    .upload-box.drag-over {
      border-color: var(--accent);
      background: #1a202c;
    }
    .upload-box.is-disabled {
      opacity: 0.45;
      pointer-events: none;
    }
    .upload-row {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
      margin-bottom: 8px;
    }
    .paste-grid {
      display: flex;
      flex-direction: column;
      gap: 6px;
      margin-top: 10px;
      padding-top: 10px;
      border-top: 1px solid var(--border);
    }
    #paste-content {
      width: 100%;
      min-height: 64px;
      font-family: var(--mono);
      resize: vertical;
    }
    #upload-status {
      margin-top: 6px;
      font-size: 12px;
      font-family: var(--mono);
      color: var(--muted);
    }
    .stack-col { display: flex; flex-direction: column; gap: 14px; }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="brand">
      <span class="brand-title">Bridge Console</span>
      <span id="host-status" class="badge" data-online="false">未连接</span>
      <span id="perm-mode" class="badge" data-permission="">—</span>
      <span id="access-scope" class="badge">—</span>
    </div>
    <div class="auth-bar">
      <input id="token-input" type="password" placeholder="输入 g2g_tmp_ 或 g2g_perm_ 访问令牌" autocomplete="off" spellcheck="false" />
      <button id="connect-btn" type="button" class="primary">连接</button>
      <button id="disconnect-btn" type="button" style="display:none;">断开</button>
      <button id="refresh-status-btn" type="button" title="刷新主机状态">刷新状态</button>
    </div>
  </header>

  <section class="status-strip" aria-label="主机状态栏">
    <span class="status-item">主机：<strong id="host-name">—</strong></span>
    <span class="status-item">当前工作目录 (cwd)：<strong id="cwd-display">—</strong></span>
    <span class="status-item">工作区沙箱：<strong id="sandbox-root-display">—</strong></span>
  </section>

  <div id="auth-error" class="banner err" role="alert"></div>
  <div id="perm-notice" class="banner warn"></div>

  <main class="workspace">
    <!-- Left Column: Dual PowerShell / CMD Terminal -->
    <section class="card" aria-label="云端 PowerShell / CMD 双终端">
      <div class="card-hdr">
        <span class="card-title">
          云端双终端（持久 cwd）
          <span id="exec-state" class="badge" data-state="idle">idle</span>
        </span>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <label for="shell-select" class="muted" style="font-size:12px;">Shell:</label>
          <select id="shell-select" aria-label="终端 Shell 切换">
            <option value="powershell">PowerShell (UTF-8)</option>
            <option value="cmd">CMD (chcp 65001)</option>
          </select>
          <label for="timeout-input" class="muted" style="font-size:12px;">超时(s):</label>
          <input id="timeout-input" type="number" min="1" max="300" value="60" style="width:68px;" />
          <button id="clear-output-btn" type="button">清空输出</button>
        </div>
      </div>
      <div class="card-body">
        <textarea id="cmd-input" placeholder="输入 PowerShell 或 CMD 命令（例如 Get-ChildItem / cd sub / dir），Ctrl+Enter 或点击「执行命令」运行"></textarea>
        <div class="term-actions">
          <div class="muted mono" style="font-size:12px;">
            退出码：<span id="exit-code">—</span> · 耗时：<span id="exec-duration">—</span>
          </div>
          <button id="run-btn" type="button" class="primary">执行命令</button>
        </div>
        <pre id="terminal-output" data-last-status="idle" data-last-exit-code="">等待连接访问令牌...</pre>
      </div>
    </section>

    <!-- Right Column: File Browser + Image/Text Preview + Zero-Disk Streaming Upload -->
    <div class="stack-col">
      <section class="card" aria-label="目录浏览器与文件收发">
        <div class="card-hdr">
          <span class="card-title">本机文件浏览器（零服务端落盘透传）</span>
          <div style="display:flex;gap:6px;">
            <button id="parent-dir-btn" type="button" disabled>返回上级 ..</button>
            <button id="refresh-files-btn" type="button">刷新目录</button>
          </div>
        </div>
        <div class="card-body">
          <div class="cwd-bar">
            <input id="cwd-input" type="text" placeholder="输入目录路径并回车切换 cwd" spellcheck="false" />
            <button id="cwd-go-btn" type="button">进入目录</button>
          </div>

          <div class="file-table-wrap">
            <table class="files">
              <thead>
                <tr>
                  <th>名称</th>
                  <th style="width:86px;">大小</th>
                  <th style="width:136px;">修改时间</th>
                  <th style="width:118px;">操作</th>
                </tr>
              </thead>
              <tbody id="file-list">
                <tr><td colspan="4" class="muted">未连接</td></tr>
              </tbody>
            </table>
          </div>

          <!-- Inline High-Res Image Preview -->
          <div id="image-preview-panel" class="preview-panel" aria-label="图片内联预览区">
            <div class="preview-hdr">
              <span class="mono" id="image-preview-path">—</span>
              <span class="muted mono" id="image-preview-meta"></span>
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                <button id="copy-base64-btn" type="button">复制图片 Base64</button>
                <a id="download-image-btn" class="btn-link" href="#" download>下载原图</a>
                <button id="close-image-preview-btn" type="button">关闭</button>
              </div>
            </div>
            <div class="preview-body">
              <img id="image-preview" alt="本机图片内联预览" />
              <textarea id="base64-output" readonly aria-label="图片 Base64 编码"></textarea>
            </div>
          </div>

          <!-- Text File Preview -->
          <div id="text-preview-panel" class="preview-panel" aria-label="文本文件预览区">
            <div class="preview-hdr">
              <span class="mono" id="text-preview-path">—</span>
              <span class="muted mono" id="text-preview-meta"></span>
              <button id="close-text-preview-btn" type="button">关闭</button>
            </div>
            <div class="preview-body">
              <pre id="text-preview"></pre>
            </div>
          </div>

          <!-- Zero-Disk Streaming Upload & Paste-Text Write -->
          <div id="upload-dropzone" class="upload-box" aria-label="文件流式上传到当前目录">
            <div class="upload-row">
              <strong style="font-size:12.5px;">流式上传到当前目录</strong>
              <span class="muted" style="font-size:12px;">（拖拽文件到此处，或选择文件直接流式透传至本机）</span>
            </div>
            <div class="upload-row">
              <input id="upload-file-input" type="file" multiple />
              <button id="upload-btn" type="button" class="primary">上传所选文件</button>
            </div>
            <div class="paste-grid">
              <div class="upload-row" style="margin-bottom:0;">
                <input id="paste-filename" type="text" placeholder="直接写入文本文件名（如 notes.txt）" style="flex:1;min-width:160px;" spellcheck="false" />
                <button id="paste-upload-btn" type="button">粘贴文本直接写入</button>
              </div>
              <textarea id="paste-content" placeholder="在此粘贴文本或代码内容，将经公网零落盘流式写入当前 cwd 目录"></textarea>
            </div>
            <div id="upload-status"></div>
          </div>
        </div>
      </section>
    </div>
  </main>

  <script>
  (function () {
    const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp", "svg", "ico"]);
    const qs = (id) => document.getElementById(id);

    const el = {
      tokenInput: qs("token-input"),
      connectBtn: qs("connect-btn"),
      disconnectBtn: qs("disconnect-btn"),
      refreshStatusBtn: qs("refresh-status-btn"),
      hostStatus: qs("host-status"),
      hostName: qs("host-name"),
      permMode: qs("perm-mode"),
      accessScope: qs("access-scope"),
      cwdDisplay: qs("cwd-display"),
      sandboxRootDisplay: qs("sandbox-root-display"),
      authError: qs("auth-error"),
      permNotice: qs("perm-notice"),
      shellSelect: qs("shell-select"),
      timeoutInput: qs("timeout-input"),
      cmdInput: qs("cmd-input"),
      runBtn: qs("run-btn"),
      clearOutputBtn: qs("clear-output-btn"),
      terminalOutput: qs("terminal-output"),
      execState: qs("exec-state"),
      exitCode: qs("exit-code"),
      execDuration: qs("exec-duration"),
      cwdInput: qs("cwd-input"),
      cwdGoBtn: qs("cwd-go-btn"),
      parentDirBtn: qs("parent-dir-btn"),
      refreshFilesBtn: qs("refresh-files-btn"),
      fileList: qs("file-list"),
      imagePreviewPanel: qs("image-preview-panel"),
      imagePreview: qs("image-preview"),
      imagePreviewPath: qs("image-preview-path"),
      imagePreviewMeta: qs("image-preview-meta"),
      copyBase64Btn: qs("copy-base64-btn"),
      downloadImageBtn: qs("download-image-btn"),
      closeImagePreviewBtn: qs("close-image-preview-btn"),
      base64Output: qs("base64-output"),
      textPreviewPanel: qs("text-preview-panel"),
      textPreviewPath: qs("text-preview-path"),
      textPreviewMeta: qs("text-preview-meta"),
      textPreview: qs("text-preview"),
      closeTextPreviewBtn: qs("close-text-preview-btn"),
      uploadDropzone: qs("upload-dropzone"),
      uploadFileInput: qs("upload-file-input"),
      uploadBtn: qs("upload-btn"),
      pasteFilename: qs("paste-filename"),
      pasteContent: qs("paste-content"),
      pasteUploadBtn: qs("paste-upload-btn"),
      uploadStatus: qs("upload-status"),
    };

    const state = {
      token: "",
      session: "",
      connected: false,
      online: false,
      permissionMode: "",
      accessScope: "",
      sandboxRoot: "",
      cwd: "",
      initialUrlCwd: "",
      parentDir: "",
      currentImagePath: "",
      currentImageInlineUrl: "",
      pollTimer: null,
      busy: false,
      uploading: false,
    };

    function showAuthError(msg) {
      if (!msg) {
        el.authError.textContent = "";
        el.authError.className = "banner err";
        return;
      }
      el.authError.textContent = String(msg);
      el.authError.className = "banner err show";
    }

    function setExecState(st) {
      const s = String(st || "idle");
      el.execState.textContent = s;
      el.execState.setAttribute("data-state", s);
      el.execState.className = "badge" + (s === "ok" ? " ok" : s === "running" ? " warn" : s === "idle" ? "" : " err");
      el.terminalOutput.setAttribute("data-last-status", s);
    }

    function formatSize(bytes) {
      const n = Number(bytes || 0);
      if (!Number.isFinite(n) || n < 0) return "0 B";
      if (n < 1024) return n + " B";
      if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
      if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(2) + " MB";
      return (n / (1024 * 1024 * 1024)).toFixed(2) + " GB";
    }

    function formatTime(ms) {
      const n = Number(ms || 0);
      if (!Number.isFinite(n) || n <= 0) return "—";
      try {
        const d = new Date(n);
        const pad = (x) => String(x).padStart(2, "0");
        return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds());
      } catch {
        return "—";
      }
    }

    function getExt(name) {
      const s = String(name || "");
      const idx = s.lastIndexOf(".");
      return idx > 0 ? s.slice(idx + 1).toLowerCase() : "";
    }

    function joinRemotePath(base, child) {
      const b = String(base || "").trim();
      const c = String(child || "").trim();
      if (!b || b === ".") return c;
      const sep = b.includes("\\\\") || /^[A-Za-z]:/.test(b) ? "\\\\" : "/";
      if (b.endsWith("\\\\") || b.endsWith("/")) return b + c;
      return b + sep + c;
    }

    function buildFileUrl(filePath, inline) {
      const params = new URLSearchParams();
      params.set("token", state.token);
      params.set("path", filePath);
      if (state.session) params.set("session", state.session);
      if (state.cwd) params.set("cwd", state.cwd);
      if (inline) params.set("inline", "1");
      return "/api/bridge/v1/file?" + params.toString();
    }

    function authHeaders(extra) {
      const hdrs = Object.assign({ Authorization: "Bearer " + state.token }, extra || {});
      return hdrs;
    }

    function updateCwdUi(nextCwd, forceInput) {
      const prevCwd = state.cwd;
      const clean = String(nextCwd || "").trim();
      if (clean) {
        state.cwd = clean;
      }
      el.cwdDisplay.textContent = state.cwd || "（未指定）";
      if (forceInput || document.activeElement !== el.cwdInput || clean !== prevCwd) {
        el.cwdInput.value = state.cwd || "";
      }
    }

    function applyPermissionUi() {
      const pm = state.permissionMode;
      const isReadOnly = pm === "read_only";
      const offline = !state.online || !state.connected;

      el.permMode.textContent = pm || "—";
      el.permMode.setAttribute("data-permission", pm || "");
      el.permMode.className = "badge" + (pm === "full_unrestricted" ? " warn" : pm === "read_only" ? " err" : pm ? " ok" : "");

      el.accessScope.textContent = state.accessScope || "—";
      el.sandboxRootDisplay.textContent = pm === "full_unrestricted" ? "无限制（全盘模式）" : (state.sandboxRoot || "—");

      const disableWrite = !state.connected || isReadOnly;
      el.shellSelect.disabled = disableWrite;
      el.cmdInput.disabled = disableWrite;
      el.runBtn.disabled = disableWrite || offline || state.busy;
      el.uploadFileInput.disabled = disableWrite || state.uploading;
      el.uploadBtn.disabled = disableWrite || offline || state.uploading;
      el.pasteFilename.disabled = disableWrite || state.uploading;
      el.pasteContent.disabled = disableWrite || state.uploading;
      el.pasteUploadBtn.disabled = disableWrite || offline || state.uploading;
      el.uploadDropzone.setAttribute("aria-disabled", disableWrite ? "true" : "false");
      if (disableWrite) el.uploadDropzone.classList.add("is-disabled");
      else el.uploadDropzone.classList.remove("is-disabled");

      el.cwdInput.disabled = !state.connected;
      el.cwdGoBtn.disabled = !state.connected || offline;
      el.refreshFilesBtn.disabled = !state.connected || offline;
      el.parentDirBtn.disabled = !state.connected || offline || !state.parentDir;

      if (!state.connected) {
        el.permNotice.className = "banner";
        el.permNotice.textContent = "";
      } else if (isReadOnly) {
        el.cmdInput.placeholder = "只读模式（read_only）：已禁用命令行执行（服务端与本机 EXE 双端拒签）";
        el.permNotice.className = "banner warn show";
        el.permNotice.textContent = "当前令牌为只读模式（read_only）：已自动禁用 PowerShell/CMD 执行与文件上传写入；允许在授权目录内浏览、读取文本、下载与图片内联预览。";
      } else if (pm === "workspace_standard") {
        el.cmdInput.placeholder = "输入 PowerShell 或 CMD 命令（工作区沙箱模式，cwd 锁定在授权目录内）";
        el.permNotice.className = "banner ok show";
        el.permNotice.textContent = "工作区标准模式（workspace_standard）：终端与文件读写已锁定在授权工作目录（" + (state.sandboxRoot || "当前工作区") + "）内，服务端与本机 EXE 双端拦截 ../ 越权。";
      } else if (pm === "full_unrestricted") {
        el.cmdInput.placeholder = "输入 PowerShell 或 CMD 命令（全权限免审批模式，支持全盘路径与自由切换 Shell）";
        el.permNotice.className = "banner warn show";
        el.permNotice.textContent = "全权限免审批模式（full_unrestricted）：已开放全盘浏览、PowerShell/CMD 自由切换与流式文件收发。";
      }
    }

    async function fetchStatus(silent) {
      if (!state.token) return false;
      const wasOnline = state.online;
      try {
        const q = state.session ? "?session=" + encodeURIComponent(state.session) : "";
        const resp = await fetch("/api/bridge/v1/status" + q, {
          headers: authHeaders(),
          cache: "no-store",
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data.ok) {
          state.connected = false;
          state.online = false;
          const isPaused = data && data.reason === "host_paused";
          el.hostStatus.textContent = isPaused ? "已暂停" : "鉴权失败";
          el.hostStatus.className = "badge " + (isPaused ? "warn" : "err");
          el.hostStatus.setAttribute("data-online", "false");
          showAuthError(data.error || ("令牌校验失败 (HTTP " + resp.status + ")"));
          applyPermissionUi();
          return false;
        }
        showAuthError("");
        state.connected = true;
        state.online = Boolean(data.host && data.host.online);
        state.permissionMode = String(data.permissionMode || "");
        state.accessScope = String(data.accessScope || "");
        state.sandboxRoot = String(data.workspaceRoot || "");
        if (data.session) state.session = String(data.session);
        if (data.cwd && !state.initialUrlCwd) {
          updateCwdUi(data.cwd, false);
        }

        const devName = (data.host && data.host.deviceName) || (data.host && data.host.hostId) || "Windows-Host";
        const osVer = (data.host && data.host.osVersion) ? " (" + data.host.osVersion + ")" : "";
        el.hostName.textContent = devName + osVer;

        el.hostStatus.textContent = state.online ? "在线" : "离线";
        el.hostStatus.className = "badge " + (state.online ? "ok" : "err");
        el.hostStatus.setAttribute("data-online", state.online ? "true" : "false");
        el.disconnectBtn.style.display = "inline-block";

        applyPermissionUi();
        if (!state.online && !el.fileList.querySelector("button")) {
          el.fileList.textContent = "";
          const tr = document.createElement("tr");
          const td = document.createElement("td");
          td.colSpan = 4;
          td.className = "muted";
          td.textContent = "主机离线，等待重连...";
          tr.appendChild(td);
          el.fileList.appendChild(tr);
        } else if (silent && !wasOnline && state.online) {
          void loadDirectory(state.cwd || ".", false);
        }
        return true;
      } catch (err) {
        if (!silent) {
          showAuthError("连接服务器失败：" + String(err && err.message || err));
        }
        return false;
      }
    }

    function appendTerminalBlock(header, stdout, stderr, metaLine) {
      const existing = el.terminalOutput.textContent || "";
      const isPlaceholder = existing === "等待连接访问令牌..." || existing === "已连接，等待输入命令...";
      const parts = [];
      if (!isPlaceholder && existing.trim()) parts.push(existing);
      parts.push(header);
      if (stdout) parts.push(stdout.replace(/\\s+$/, ""));
      if (stderr) parts.push("[stderr]\\n" + stderr.replace(/\\s+$/, ""));
      if (metaLine) parts.push(metaLine);
      el.terminalOutput.textContent = parts.join("\\n") + "\\n";
      el.terminalOutput.scrollTop = el.terminalOutput.scrollHeight;
    }

    async function runCommand() {
      if (state.busy) return;
      if (!state.connected || !state.token) {
        showAuthError("请先输入有效访问令牌并连接");
        return;
      }
      if (state.permissionMode === "read_only") {
        showAuthError("只读模式（read_only）禁止执行终端命令");
        return;
      }
      const command = el.cmdInput.value.trim();
      if (!command) return;
      const shell = el.shellSelect.value || "powershell";
      const timeoutSec = Math.max(1, Math.min(300, Number(el.timeoutInput.value || 60) || 60));

      state.busy = true;
      setExecState("running");
      applyPermissionUi();
      showAuthError("");

      try {
        const resp = await fetch("/api/bridge/v1/exec", {
          method: "POST",
          headers: authHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({
            action: "shell_exec",
            session: state.session,
            args: {
              command,
              shell,
              cwd: state.cwd || undefined,
              timeout_sec: timeoutSec,
            },
          }),
        });
        const data = await resp.json().catch(() => ({}));
        const res = data.result || data;
        const st = String(res.status || (resp.ok ? "ok" : "error"));
        const exitVal = res.exit_code !== undefined && res.exit_code !== null ? String(res.exit_code) : "—";
        const durVal = res.duration_ms !== undefined ? String(res.duration_ms) + " ms" : "—";
        el.exitCode.textContent = exitVal;
        el.execDuration.textContent = durVal;
        el.terminalOutput.setAttribute("data-last-exit-code", exitVal);
        setExecState(st);

        const promptTag = (shell === "cmd" ? "[CMD " : "[PS ") + (state.cwd || ".") + "]> " + command;
        const errText = res.stderr || (!resp.ok && data.error ? data.error : "");
        const meta = "[" + st + " | exit=" + exitVal + " | " + durVal + (res.truncated ? " | truncated" : "") + (res.reason ? " | " + res.reason : "") + "]";
        appendTerminalBlock(promptTag, res.output || "", errText, meta);

        const nextCwd = data.cwd || res.cwd || data.workspaceDir;
        if (nextCwd && nextCwd !== state.cwd) {
          updateCwdUi(nextCwd, true);
        }
        if (st === "ok" && state.online) {
          void loadDirectory(state.cwd || ".", false);
        }
      } catch (err) {
        setExecState("error");
        appendTerminalBlock("[ERROR]> " + command, "", String(err && err.message || err), "[network_error]");
      } finally {
        state.busy = false;
        applyPermissionUi();
      }
    }

    function renderFileRows(entries) {
      el.fileList.textContent = "";
      if (!Array.isArray(entries) || entries.length === 0) {
        const tr = document.createElement("tr");
        const td = document.createElement("td");
        td.colSpan = 4;
        td.className = "muted";
        td.textContent = "（空目录）";
        tr.appendChild(td);
        el.fileList.appendChild(tr);
        return;
      }

      for (const item of entries) {
        const tr = document.createElement("tr");
        const isDir = Boolean(item.is_dir);
        const name = String(item.name || "");
        const fullPath = joinRemotePath(state.cwd, name);
        const isImg = !isDir && IMAGE_EXTS.has(getExt(name));

        // Name cell
        const tdName = document.createElement("td");
        const nameBtn = document.createElement("button");
        nameBtn.type = "button";
        nameBtn.className = "file-name-btn" + (isDir ? " is-dir" : isImg ? " is-img" : "");
        nameBtn.textContent = (isDir ? "[DIR] " : isImg ? "[IMG] " : "") + name;
        nameBtn.setAttribute("data-entry-name", name);
        nameBtn.setAttribute("data-entry-type", isDir ? "dir" : isImg ? "image" : "file");
        nameBtn.addEventListener("click", () => {
          if (isDir) {
            void loadDirectory(fullPath, true);
          } else if (isImg) {
            openImagePreview(fullPath, name);
          } else {
            void openTextPreview(fullPath);
          }
        });
        tdName.appendChild(nameBtn);
        tr.appendChild(tdName);

        // Size cell
        const tdSize = document.createElement("td");
        tdSize.className = "mono muted";
        tdSize.textContent = isDir ? "—" : formatSize(item.size);
        if (!isDir) tdSize.title = String(item.size || 0) + " bytes";
        tr.appendChild(tdSize);

        // Modified time cell
        const tdTime = document.createElement("td");
        tdTime.className = "mono muted";
        tdTime.textContent = formatTime(item.mtime_ms);
        tr.appendChild(tdTime);

        // Actions cell
        const tdAct = document.createElement("td");
        const actWrap = document.createElement("div");
        actWrap.className = "file-actions";
        if (isDir) {
          const enterBtn = document.createElement("button");
          enterBtn.type = "button";
          enterBtn.textContent = "进入";
          enterBtn.addEventListener("click", () => void loadDirectory(fullPath, true));
          actWrap.appendChild(enterBtn);
        } else {
          if (isImg) {
            const pvBtn = document.createElement("button");
            pvBtn.type = "button";
            pvBtn.textContent = "预览";
            pvBtn.setAttribute("data-action", "preview-image");
            pvBtn.addEventListener("click", () => openImagePreview(fullPath, name));
            actWrap.appendChild(pvBtn);
          } else {
            const rdBtn = document.createElement("button");
            rdBtn.type = "button";
            rdBtn.textContent = "读取";
            rdBtn.setAttribute("data-action", "preview-text");
            rdBtn.addEventListener("click", () => void openTextPreview(fullPath));
            actWrap.appendChild(rdBtn);
          }
          const dlLink = document.createElement("a");
          dlLink.className = "btn-link";
          dlLink.href = buildFileUrl(fullPath, false);
          dlLink.download = name;
          dlLink.textContent = "下载";
          actWrap.appendChild(dlLink);
        }
        tdAct.appendChild(actWrap);
        tr.appendChild(tdAct);
        el.fileList.appendChild(tr);
      }
    }

    async function loadDirectory(targetPath, syncCwd) {
      if (!state.connected || !state.online) return;
      try {
        const params = new URLSearchParams();
        params.set("path", targetPath || ".");
        if (state.session) params.set("session", state.session);
        params.set("sync_cwd", syncCwd ? "1" : "0");
        const resp = await fetch("/api/bridge/v1/fs/list?" + params.toString(), {
          headers: authHeaders(),
          cache: "no-store",
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data.ok) {
          showAuthError(data.error || ("读取目录失败 (HTTP " + resp.status + ")"));
          return;
        }
        showAuthError("");
        if (data.cwd) updateCwdUi(data.cwd, Boolean(syncCwd));
        state.parentDir = String(data.parent || "");
        el.parentDirBtn.disabled = !state.parentDir;
        renderFileRows(data.entries || []);
      } catch (err) {
        showAuthError("读取目录异常：" + String(err && err.message || err));
      }
    }

    function openImagePreview(filePath, name) {
      const inlineUrl = buildFileUrl(filePath, true);
      const downloadUrl = buildFileUrl(filePath, false);
      state.currentImagePath = filePath;
      state.currentImageInlineUrl = inlineUrl;

      el.imagePreviewPath.textContent = filePath;
      el.imagePreviewMeta.textContent = "正在流式加载图片...";
      el.downloadImageBtn.href = downloadUrl;
      el.downloadImageBtn.download = name || "image";
      el.base64Output.value = "";
      el.base64Output.classList.remove("show");
      el.imagePreviewPanel.classList.add("show");

      el.imagePreview.onload = () => {
        el.imagePreviewMeta.textContent = el.imagePreview.naturalWidth + " × " + el.imagePreview.naturalHeight + " px";
      };
      el.imagePreview.onerror = () => {
        el.imagePreviewMeta.textContent = "图片流加载失败（请检查权限或文件格式）";
      };
      el.imagePreview.src = inlineUrl;
    }

    async function copyCurrentImageBase64() {
      if (!state.currentImageInlineUrl) return;
      el.copyBase64Btn.disabled = true;
      const origText = el.copyBase64Btn.textContent;
      el.copyBase64Btn.textContent = "编码中...";
      try {
        const resp = await fetch(state.currentImageInlineUrl, { cache: "no-store" });
        if (!resp.ok) throw new Error("HTTP " + resp.status);
        const blob = await resp.blob();
        const dataUrl = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ""));
          reader.onerror = () => reject(new Error("FileReader 失败"));
          reader.readAsDataURL(blob);
        });
        el.base64Output.value = dataUrl;
        el.base64Output.classList.add("show");
        let copied = false;
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(dataUrl);
            copied = true;
          }
        } catch {}
        el.imagePreviewMeta.textContent = (copied ? "已复制 Base64 (" : "已生成 Base64 (") + dataUrl.length + " chars)";
      } catch (err) {
        el.imagePreviewMeta.textContent = "提取 Base64 失败: " + String(err && err.message || err);
      } finally {
        el.copyBase64Btn.disabled = false;
        el.copyBase64Btn.textContent = origText;
      }
    }

    async function openTextPreview(filePath) {
      if (!state.connected || !state.online) return;
      el.textPreviewPath.textContent = filePath;
      el.textPreviewMeta.textContent = "读取中...";
      el.textPreview.textContent = "";
      el.textPreviewPanel.classList.add("show");
      try {
        const resp = await fetch("/api/bridge/v1/exec", {
          method: "POST",
          headers: authHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({
            action: "fs_read",
            session: state.session,
            args: { path: filePath, start_line: 1, max_lines: 300 },
          }),
        });
        const data = await resp.json().catch(() => ({}));
        const res = data.result || data;
        if (!resp.ok || res.status !== "ok") {
          el.textPreviewMeta.textContent = "读取失败";
          el.textPreview.textContent = res.stderr || data.error || "无法读取该文件";
          return;
        }
        el.textPreviewMeta.textContent = res.truncated ? "已截断至前 16KB / 300 行" : "读取完成";
        el.textPreview.textContent = res.output || "";
      } catch (err) {
        el.textPreviewMeta.textContent = "读取异常";
        el.textPreview.textContent = String(err && err.message || err);
      }
    }

    async function streamUploadSingle(fileOrBlob, filename) {
      if (state.uploading) {
        el.uploadStatus.textContent = "已有上传任务进行中，请稍候...";
        return false;
      }
      if (!state.connected || !state.online) {
        el.uploadStatus.textContent = "主机未在线，无法上传";
        return false;
      }
      if (state.permissionMode === "read_only") {
        el.uploadStatus.textContent = "只读模式（read_only）禁止上传文件";
        return false;
      }
      const cleanName = String(filename || "").trim();
      if (!cleanName) {
        el.uploadStatus.textContent = "请提供有效文件名";
        return false;
      }
      state.uploading = true;
      applyPermissionUi();
      el.uploadStatus.textContent = "正在零落盘流式上传 " + cleanName + "...";
      try {
        const params = new URLSearchParams();
        params.set("dir", state.cwd || ".");
        params.set("filename", cleanName);
        if (state.session) params.set("session", state.session);
        // Always use application/octet-stream + X-Bridge-Upload-Mode: raw so uploaded .json / .multipart files
        // stream raw bytes zero-disk without ever being intercepted by JSON paste-text or multipart parsers!
        const resp = await fetch("/api/bridge/v1/upload?" + params.toString(), {
          method: "POST",
          headers: authHeaders({
            "Content-Type": "application/octet-stream",
            "X-Bridge-Upload-Mode": "raw",
            "X-Bridge-Filename": encodeURIComponent(cleanName),
          }),
          body: fileOrBlob,
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data.ok) {
          el.uploadStatus.textContent = "上传失败：" + (data.error || ("HTTP " + resp.status));
          return false;
        }
        el.uploadStatus.textContent = "上传成功：" + (data.path || cleanName) + " (" + formatSize(data.bytes) + ")";
        await loadDirectory(state.cwd || ".", false);
        return true;
      } catch (err) {
        el.uploadStatus.textContent = "上传中断：" + String(err && err.message || err);
        return false;
      } finally {
        state.uploading = false;
        applyPermissionUi();
      }
    }

    async function handleConnect(rawToken) {
      const tok = String(rawToken || "").trim();
      if (!tok) {
        showAuthError("请输入访问令牌（g2g_tmp_ 或 g2g_perm_）");
        return;
      }
      state.token = tok;
      el.tokenInput.value = tok;
      const ok = await fetchStatus(false);
      if (ok) {
        if (el.terminalOutput.textContent === "等待连接访问令牌...") {
          el.terminalOutput.textContent = "已连接，等待输入命令...";
        }
        const startCwd = state.initialUrlCwd || state.cwd || ".";
        state.initialUrlCwd = "";
        if (state.online) {
          await loadDirectory(startCwd, true);
        }
        if (state.pollTimer) clearInterval(state.pollTimer);
        state.pollTimer = setInterval(() => void fetchStatus(true), 15000);
      }
    }

    function handleDisconnect() {
      if (state.pollTimer) {
        clearInterval(state.pollTimer);
        state.pollTimer = null;
      }
      state.token = "";
      state.connected = false;
      state.online = false;
      state.permissionMode = "";
      state.accessScope = "";
      state.sandboxRoot = "";
      state.cwd = "";
      state.parentDir = "";
      el.tokenInput.value = "";
      el.hostStatus.textContent = "未连接";
      el.hostStatus.className = "badge";
      el.hostStatus.setAttribute("data-online", "false");
      el.hostName.textContent = "—";
      el.cwdDisplay.textContent = "—";
      el.cwdInput.value = "";
      el.disconnectBtn.style.display = "none";
      el.fileList.textContent = "";
      el.imagePreviewPanel.classList.remove("show");
      el.textPreviewPanel.classList.remove("show");
      el.terminalOutput.textContent = "等待连接访问令牌...";
      setExecState("idle");
      showAuthError("");
      applyPermissionUi();
      try {
        const cleanUrl = new URL(window.location.href);
        cleanUrl.searchParams.delete("token");
        window.history.replaceState({}, "", cleanUrl.pathname + cleanUrl.search);
      } catch {}
    }

    // Event bindings
    el.connectBtn.addEventListener("click", () => void handleConnect(el.tokenInput.value));
    el.tokenInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        void handleConnect(el.tokenInput.value);
      }
    });
    el.disconnectBtn.addEventListener("click", handleDisconnect);
    el.refreshStatusBtn.addEventListener("click", () => void fetchStatus(false));

    el.runBtn.addEventListener("click", () => void runCommand());
    el.cmdInput.addEventListener("keydown", (ev) => {
      if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
        ev.preventDefault();
        void runCommand();
      }
    });
    el.clearOutputBtn.addEventListener("click", () => {
      el.terminalOutput.textContent = "";
      el.exitCode.textContent = "—";
      el.execDuration.textContent = "—";
      setExecState("idle");
    });

    el.cwdGoBtn.addEventListener("click", () => {
      const p = el.cwdInput.value.trim();
      if (p) void loadDirectory(p, true);
    });
    el.cwdInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        const p = el.cwdInput.value.trim();
        if (p) void loadDirectory(p, true);
      }
    });
    el.parentDirBtn.addEventListener("click", () => {
      if (state.parentDir) void loadDirectory(state.parentDir, true);
    });
    el.refreshFilesBtn.addEventListener("click", () => void loadDirectory(state.cwd || ".", false));

    el.copyBase64Btn.addEventListener("click", () => void copyCurrentImageBase64());
    el.closeImagePreviewBtn.addEventListener("click", () => {
      el.imagePreviewPanel.classList.remove("show");
      el.imagePreview.removeAttribute("src");
    });
    el.closeTextPreviewBtn.addEventListener("click", () => {
      el.textPreviewPanel.classList.remove("show");
    });

    el.uploadBtn.addEventListener("click", async () => {
      const files = Array.from(el.uploadFileInput.files || []);
      if (files.length === 0) {
        el.uploadStatus.textContent = "请先选择至少一个文件";
        return;
      }
      for (const f of files) {
        await streamUploadSingle(f, f.name);
      }
      el.uploadFileInput.value = "";
    });

    el.pasteUploadBtn.addEventListener("click", async () => {
      const fname = el.pasteFilename.value.trim();
      if (!fname) {
        el.uploadStatus.textContent = "请先填写目标文件名（例如 notes.txt）";
        return;
      }
      const blob = new Blob([el.pasteContent.value], { type: "text/plain; charset=utf-8" });
      const ok = await streamUploadSingle(blob, fname);
      if (ok) {
        el.pasteContent.value = "";
      }
    });

    // Drag & Drop upload
    el.uploadDropzone.addEventListener("dragover", (ev) => {
      ev.preventDefault();
      if (state.permissionMode !== "read_only") {
        el.uploadDropzone.classList.add("drag-over");
      }
    });
    el.uploadDropzone.addEventListener("dragleave", () => {
      el.uploadDropzone.classList.remove("drag-over");
    });
    el.uploadDropzone.addEventListener("drop", async (ev) => {
      ev.preventDefault();
      el.uploadDropzone.classList.remove("drag-over");
      if (state.permissionMode === "read_only") return;
      const files = Array.from((ev.dataTransfer && ev.dataTransfer.files) || []);
      for (const f of files) {
        await streamUploadSingle(f, f.name);
      }
    });

    // Auto-authenticate from URL query ?token=...
    applyPermissionUi();
    try {
      const sp = new URLSearchParams(window.location.search);
      const urlSession = sp.get("session");
      if (urlSession) state.session = urlSession.trim();
      const urlShell = sp.get("shell");
      if (urlShell === "cmd" || urlShell === "powershell") el.shellSelect.value = urlShell;
      const urlCwd = sp.get("cwd");
      if (urlCwd && urlCwd.trim()) {
        state.cwd = urlCwd.trim();
        state.initialUrlCwd = urlCwd.trim();
      }
      const urlToken = sp.get("token");
      if (urlToken && urlToken.trim()) {
        void handleConnect(urlToken.trim());
      }
    } catch {}
  })();
  </script>
</body>
</html>`;
}
