import { BRIDGE_ACTIONS } from "./bridge-store.mjs";

const VALID_ACTION_SET = new Set(BRIDGE_ACTIONS);

/**
 * Safely repairs unescaped Windows backslashes inside JSON string literals
 * (e.g. `{"path":"D:\work\new.txt"}` or `{"path":"C:\Users\admin\test.ps1"}`)
 * WITHOUT corrupting valid JSON structure or breaking already-escaped `\\`.
 */
export function repairWindowsJsonBackslashes(rawText) {
  const s = String(rawText ?? "");
  let out = "";
  let inString = false;
  let i = 0;

  // Peek ahead inside a string to tell whether a string looks like a Windows path (e.g. `D:\...` or `\\server\...`)
  const findStringEnd = (startIdx) => {
    for (let j = startIdx; j < s.length; j += 1) {
      if (s[j] === "\\" && j + 1 < s.length) {
        j += 1;
        continue;
      }
      if (s[j] === '"') return j;
    }
    return s.length;
  };

  let curStringLooksLikeWinPath = false;

  while (i < s.length) {
    const ch = s[i];
    if (!inString) {
      out += ch;
      if (ch === '"') {
        inString = true;
        const endIdx = findStringEnd(i + 1);
        const body = s.slice(i + 1, endIdx);
        // Only treat short, single-line path-like strings as Windows paths so large source files
        // containing `C:\` inside `"content"` NEVER have their `\n` newlines corrupted!
        curStringLooksLikeWinPath =
          body.length <= 320 &&
          !body.includes("\n") &&
          !body.includes("\r") &&
          (/^[A-Za-z]:\\/.test(body) || /^[A-Za-z]:\\\\/.test(body) || /^\\\\[^\\]/.test(body));
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = false;
      curStringLooksLikeWinPath = false;
      out += ch;
      i += 1;
      continue;
    }

    // Repair unescaped literal control characters (\r, \n, \t) inside JSON strings (common in large code blocks)
    if (ch === "\r") {
      out += "\\r";
      i += 1;
      continue;
    }
    if (ch === "\n") {
      out += "\\n";
      i += 1;
      continue;
    }
    if (ch === "\t") {
      out += "\\t";
      i += 1;
      continue;
    }

    if (ch === "\\") {
      const next = i + 1 < s.length ? s[i + 1] : "";
      if (!next) {
        out += "\\\\";
        i += 1;
        continue;
      }
      // Already escaped backslash
      if (next === "\\") {
        out += "\\\\";
        i += 2;
        continue;
      }
      // Valid structural JSON escapes (`\"`, `\/`, `\uXXXX`)
      if (next === '"' || next === "/") {
        out += `\\${next}`;
        i += 2;
        continue;
      }
      if (next === "u" && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 2, i + 6))) {
        out += s.slice(i, i + 6);
        i += 6;
        continue;
      }
      // Inside a Windows path like `D:\work\new.txt`, `\n`, `\t`, `\r`, `\b`, `\f` followed by word/path chars
      // are almost certainly path segments (`\new.txt`, `\temp`, `\readme`), NOT control characters!
      if ("bfnrt".includes(next)) {
        const afterNext = i + 2 < s.length ? s[i + 2] : "";
        if (curStringLooksLikeWinPath && /[A-Za-z0-9_.\-]/.test(afterNext)) {
          out += `\\\\${next}`;
          i += 2;
          continue;
        }
        out += `\\${next}`;
        i += 2;
        continue;
      }
      // Any other `\x` (like `\w`, `\U`, `\p`, `\d`) is INVALID in JSON -> escape the backslash!
      out += `\\\\${next}`;
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function hasCorruptedWindowsPathControlChars(val) {
  if (typeof val === "string") {
    // Detects e.g. "D:\temp\new.txt" parsed by JSON.parse as "D:<TAB>emp<LF>ew.txt"
    const looksLikeWinStart = /^[A-Za-z]:[\x08\x09\x0a\x0c\x0d\\]/.test(val) || /^\\[\x08\x09\x0a\x0c\x0d\\]/.test(val);
    if (looksLikeWinStart && /[\x08\x09\x0a\x0c\x0d]/.test(val)) {
      return true;
    }
    return false;
  }
  if (Array.isArray(val)) return val.some(hasCorruptedWindowsPathControlChars);
  if (val && typeof val === "object") {
    return Object.values(val).some(hasCorruptedWindowsPathControlChars);
  }
  return false;
}

export function parseBridgeCallJsonSafe(rawJsonText) {
  const cleaned = String(rawJsonText ?? "").trim();
  if (!cleaned) {
    return { ok: false, error: "invalid_json", detail: "Empty JSON payload" };
  }
  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      // Even if JSON.parse succeeded, paths like "D:\temp\new.txt" contain valid JSON escapes (\t, \n)
      // that silently corrupt Windows paths into control chars! Repair and re-parse cleanly.
      if (hasCorruptedWindowsPathControlChars(parsed)) {
        try {
          const repairedText = repairWindowsJsonBackslashes(cleaned);
          const reparsed = JSON.parse(repairedText);
          if (reparsed && typeof reparsed === "object" && !Array.isArray(reparsed)) {
            return { ok: true, data: reparsed, repaired: true };
          }
        } catch {}
      }
      return { ok: true, data: parsed, repaired: false };
    }
    return { ok: false, error: "invalid_json", detail: "JSON root must be an object" };
  } catch (firstErr) {
    // Attempt safe Windows single-backslash repair before returning structured invalid_json error
    try {
      const repairedText = repairWindowsJsonBackslashes(cleaned);
      const parsed = JSON.parse(repairedText);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { ok: true, data: parsed, repaired: true };
      }
    } catch {}
    return {
      ok: false,
      error: "invalid_json",
      detail: String(firstErr?.message || "Invalid JSON syntax"),
    };
  }
}

/**
 * Extracts at most ONE closed `<local_bridge_call>...</local_bridge_call>` block from an `assistant` reply.
 * Strictly enforces:
 * 1. ONLY `assistant` role text is ever inspected (user messages & `[LOCAL_BRIDGE_RESULT]` payloads are NEVER intercepted).
 * 2. Requires closed `<local_bridge_call>...</local_bridge_call>` tag (compatible with Markdown code fences).
 * 3. Validates `session` & `token` against live credentials so prose/code examples NEVER falsely trigger execution.
 * 4. Repairs Windows single-backslash paths safely; never throws uncaught exceptions.
 * 5. Single-block-per-turn rule: if a model outputs multiple blocks, ONLY the first valid block is returned.
 */
export function extractLocalBridgeCallFromAssistantText(
  assistantText,
  {
    role = "assistant",
    expectedSessionId = "",
    verifyTokenFn = null,
    callerUserId = "",
  } = {}
) {
  // Rule 1: Strictly assistant-only, never user or [LOCAL_BRIDGE_RESULT] / [LOCAL_BRIDGE_INIT]
  if (String(role || "").toLowerCase() !== "assistant") {
    return { matched: false };
  }
  const text = String(assistantText ?? "");
  if (!text) return { matched: false };
  const trimmedHead = text.trimStart();
  if (
    trimmedHead.startsWith("[LOCAL_BRIDGE_RESULT]") ||
    trimmedHead.startsWith("[LOCAL_BRIDGE_INIT]") ||
    trimmedHead.startsWith("[SLOT_MIGRATION_CONTEXT]")
  ) {
    return { matched: false };
  }

  // Rule 2: Closed tag match (supports bare XML, Markdown code fences, and HTML-entity-escaped tags)
  const normalizedTagText = text
    .replace(/&lt;\s*local_bridge_call\s*&gt;/gi, "<local_bridge_call>")
    .replace(/&lt;\s*\/\s*local_bridge_call\s*&gt;/gi, "</local_bridge_call>")
    .replace(/&lt;\s*file_content\s*&gt;/gi, "<file_content>")
    .replace(/&lt;\s*\/\s*file_content\s*&gt;/gi, "</file_content>");
  const tagRe = /<local_bridge_call>\s*([\s\S]*?)\s*<\/local_bridge_call>/gi;
  const matches = [];
  let m;
  while ((m = tagRe.exec(normalizedTagText)) !== null) {
    matches.push(m[1]);
    if (matches.length >= 8) break;
  }

  // Fallback for live Gemini Web/Task DOM where Angular DomSanitizer stripped unknown bare <local_bridge_call> tags:
  // ONLY matches fenced JSON blocks or JSON objects that carry BOTH a real g2g_tmp_/g2g_perm_ token AND call_id + action!
  if (matches.length === 0 && /\bg2g_(?:tmp|perm)_[0-9a-fA-F]{16,}/.test(text)) {
    const fenceRe = /```(?:json|xml|local_bridge_call|text|)?\s*([\s\S]*?)```/gi;
    let fm;
    while ((fm = fenceRe.exec(text)) !== null) {
      const candidate = String(fm[1] || "").trim();
      if (candidate.includes('"call_id"') && candidate.includes('"action"') && /\bg2g_(?:tmp|perm)_[0-9a-fA-F]{16,}/.test(candidate)) {
        matches.push(candidate);
        if (matches.length >= 4) break;
      }
    }
    if (matches.length === 0) {
      // Bare JSON object left behind after Angular stripped <local_bridge_call>
      const bareObjRe = /\{[\s\S]*?"call_id"\s*:\s*"[^"]+"[\s\S]*?"token"\s*:\s*"g2g_(?:tmp|perm)_[0-9a-fA-F]{16,}"[\s\S]*?\}/g;
      let bm;
      while ((bm = bareObjRe.exec(text)) !== null) {
        matches.push(bm[0]);
        if (matches.length >= 4) break;
      }
    }
  }

  if (matches.length === 0) {
    return { matched: false };
  }

  const cleanExpectedSession = String(expectedSessionId ?? "").trim();

  for (const rawInner of matches) {
    // Strip optional nested markdown code fence inside the XML tags
    let inner = String(rawInner || "")
      .trim()
      .replace(/^```(?:json|jsonc|javascript|js)?\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();

    // Optional raw <file_content>...</file_content> payload for large multi-line fs_write source files
    // (eliminates JSON string-escaping failures on 1000-line C++/Python/HTML files!)
    let rawFileContent = null;
    const fcOpenRe = /<file_content>/i;
    const fcCloseRe = /<\/file_content>/gi;
    const openM = fcOpenRe.exec(inner);
    if (openM) {
      let lastClose = null;
      let cm;
      while ((cm = fcCloseRe.exec(inner)) !== null) {
        if (cm.index >= openM.index + openM[0].length) {
          lastClose = cm;
        }
      }
      if (lastClose) {
        let extracted = inner.slice(openM.index + openM[0].length, lastClose.index);
        if (extracted.startsWith("\r\n")) extracted = extracted.slice(2);
        else if (extracted.startsWith("\n")) extracted = extracted.slice(1);
        if (extracted.endsWith("\r\n")) extracted = extracted.slice(0, -2);
        else if (extracted.endsWith("\n")) extracted = extracted.slice(0, -1);
        rawFileContent = extracted;
        inner = (inner.slice(0, openM.index) + inner.slice(lastClose.index + lastClose[0].length)).trim();
      }
    }

    // Quick guard: ignore template placeholders like `{{BRIDGE_TOKEN}}` or `{{BRIDGE_SESSION_ID}}`
    if (/\{\{\s*BRIDGE_(?:TOKEN|SESSION_ID)\s*\}\}/.test(inner)) {
      continue;
    }

    const parsedRes = parseBridgeCallJsonSafe(inner);
    if (!parsedRes.ok) {
      // Only treat malformed JSON as a real call error if it contains the live session or live token marker
      const looksLikeLiveAttempt =
        (cleanExpectedSession && inner.includes(cleanExpectedSession)) ||
        /\bg2g_(?:tmp|perm)_[0-9a-fA-F]{16,}/.test(inner);
      if (!looksLikeLiveAttempt) {
        continue;
      }
      const cidMatch = inner.match(/"call_id"\s*:\s*"([^"]+)"/);
      return {
        matched: true,
        valid: false,
        error: "invalid_json",
        callId: cidMatch ? cidMatch[1] : "unknown",
        detail: parsedRes.detail,
      };
    }

    const obj = parsedRes.data;
    const callId = String(obj.call_id ?? "").trim();
    const session = String(obj.session ?? "").trim();
    const token = String(obj.token ?? "").trim();
    const action = String(obj.action ?? "").trim().toLowerCase();
    const args = obj.args && typeof obj.args === "object" && !Array.isArray(obj.args) ? { ...obj.args } : {};
    if (rawFileContent !== null && action === "fs_write") {
      args.content = rawFileContent;
    } else if (action === "fs_write" && typeof args.content_base64 === "string" && args.content_base64.trim() && !args.content) {
      try {
        args.content = Buffer.from(args.content_base64.trim(), "base64").toString("utf8");
      } catch {}
    }

    if (!callId || !session || !token || !VALID_ACTION_SET.has(action)) {
      continue;
    }

    // Rule 2b: Must carry matching active session (if expectedSessionId specified)
    if (cleanExpectedSession && session !== cleanExpectedSession) {
      continue;
    }

    // Rule 2c: Must carry a genuine active token (prevents code examples / tutorials from executing)
    let authResult = null;
    if (typeof verifyTokenFn === "function") {
      authResult = verifyTokenFn(token, { callerUserId });
      if (!authResult?.ok) {
        // Distinguish real token format (denied/expired/revoked) vs obvious placeholder example text
        if (token.startsWith("g2g_tmp_") || token.startsWith("g2g_perm_")) {
          return {
            matched: true,
            valid: false,
            error: authResult?.reason || "invalid_token",
            callId,
            action,
            session,
            args,
          };
        }
        continue;
      }
    }

    // Rule 4: Single-block-per-turn — return the FIRST valid block immediately and ignore any rest
    return {
      matched: true,
      valid: true,
      repairedJson: Boolean(parsedRes.repaired),
      ignoredExtraBlocks: Math.max(0, matches.length - 1),
      call: {
        callId,
        session,
        token,
        action,
        args,
      },
      auth: authResult,
    };
  }

  return { matched: false };
}

/**
 * Per-conversation circuit breaker: stops auto-looping after 2 consecutive failures of the same action.
 */
export class BridgeCircuitBreaker {
  constructor(maxConsecutiveFailures = 2) {
    this.maxConsecutiveFailures = Math.max(1, Number(maxConsecutiveFailures) || 2);
    this._failuresByAction = new Map();
    this._lastSigByAction = new Map();
    this._sameSigCountByAction = new Map();
  }

  recordResult(action, ok, { status = "", reason = "", signature = "" } = {}) {
    const key = String(action || "unknown").toLowerCase();
    if (ok) {
      this._failuresByAction.set(key, 0);
      this._sameSigCountByAction.set(key, 0);
      this._lastSigByAction.delete(key);
      return { tripped: false, count: 0 };
    }
    const next = (this._failuresByAction.get(key) || 0) + 1;
    this._failuresByAction.set(key, next);

    // Track identical repeated calls (e.g., exact same shell_exec command failing twice in a row)
    const sig = String(signature || "");
    let sameCount = next;
    if (sig) {
      if (this._lastSigByAction.get(key) === sig) {
        sameCount = (this._sameSigCountByAction.get(key) || 1) + 1;
      } else {
        this._lastSigByAction.set(key, sig);
        sameCount = 1;
      }
      this._sameSigCountByAction.set(key, sameCount);
    }

    // For normal iterative coding (`shell_exec` non_zero_exit on DIFFERENT commands such as tool probes or
    // compile-fix cycles), allow up to 4 consecutive different commands while keeping strict 2-failure trip
    // for denied/timeout/transport errors or identical repeated commands!
    const isIterativeShellCompile =
      key === "shell_exec" &&
      String(status).toLowerCase() === "error" &&
      String(reason).toLowerCase() === "non_zero_exit" &&
      Boolean(sig) &&
      sameCount < this.maxConsecutiveFailures;

    const effectiveLimit = isIterativeShellCompile ? Math.max(4, this.maxConsecutiveFailures * 2) : this.maxConsecutiveFailures;
    return { tripped: next >= effectiveLimit, count: next };
  }

  isTripped(action) {
    const key = String(action || "unknown").toLowerCase();
    return (this._failuresByAction.get(key) || 0) >= this.maxConsecutiveFailures;
  }

  reset() {
    this._failuresByAction.clear();
    this._lastSigByAction.clear();
    this._sameSigCountByAction.clear();
  }
}

// ============================================================================
// THREE BUILT-IN RUNTIME PROMPT TEMPLATES (Dynamic Variable Injection)
// ============================================================================

export function renderLocalBridgeInitPrompt({
  serverUrl = "",
  publicIp = "",
  deviceName = "Windows-PC",
  hostId = "",
  bridgeSessionId = "",
  bridgeToken = "",
  tokenType = "tmp",
  tokenExpiresAt = "",
  transportMode = "http_poll",
  osVersion = "Windows 11",
  permissionMode = "workspace_standard",
  workspaceDir = "",
} = {}) {
  const tokenTypeLabel = tokenType === "perm" ? "permanent (g2g_perm_)" : "temporary (g2g_tmp_)";
  const expiresLabel =
    tokenType === "perm"
      ? "永不过期（支持随时删除）"
      : tokenExpiresAt
        ? new Date(Number(tokenExpiresAt) || tokenExpiresAt).toISOString()
        : "24 小时内有效";
  const permDesc =
    permissionMode === "full_unrestricted"
      ? "full_unrestricted（全权限免审批模式：全盘文件读写、PowerShell/CMD 与打开程序自动放行）"
      : permissionMode === "read_only"
        ? "read_only（只读模式：仅放行 ping / fs_list / fs_read）"
        : "workspace_standard（标准工作区模式：默认限定在授权目录内，高危操作需确认）";

  const cleanServerUrl = String(serverUrl || "").trim().replace(/\/+$/, "");
  const cleanPublicIp = String(publicIp || "").trim();
  const directExecV1Url = cleanServerUrl ? `${cleanServerUrl}/api/bridge/v1/exec` : "";
  const directExecLegacyUrl = cleanServerUrl ? `${cleanServerUrl}/api/bridge/exec` : "";
  const fileStreamUrl = cleanServerUrl ? `${cleanServerUrl}/api/bridge/v1/file` : "";
  const uploadStreamUrl = cleanServerUrl ? `${cleanServerUrl}/api/bridge/v1/upload` : "";
  const bridgeConsoleUrl = cleanServerUrl
    ? `${cleanServerUrl}/bridge-console?token=${encodeURIComponent(bridgeToken)}`
    : "";
  const endpointLines = [
    ...(cleanServerUrl ? [`- Public Server (公网地址): ${cleanServerUrl}`] : []),
    ...(cleanPublicIp ? [`- Public IP (公网 IP): ${cleanPublicIp}`] : []),
    ...(cleanServerUrl ? [`- Bridge Gateway: ${cleanServerUrl}/api/bridge`] : []),
    ...(directExecV1Url ? [`- Direct Exec API (优先级 1 · HTTP 直连): POST ${directExecV1Url}（兼容别名: POST ${directExecLegacyUrl}）`] : []),
    ...(bridgeConsoleUrl ? [`- Web Console (优先级 2 · 内置浏览器中转台): ${bridgeConsoleUrl}`] : []),
    ...(fileStreamUrl ? [`- File / Image Stream API (零服务端落盘透传): GET ${fileStreamUrl}?token=${bridgeToken}&path=<路径>&inline=1 | POST ${uploadStreamUrl}?token=${bridgeToken}&dir=<目录>&filename=<文件名>`] : []),
  ].join("\n");

  const priorityStrategySection = cleanServerUrl
    ? `
### 二、三级通道优先切换策略（按当前云端环境能力自动择优）
1. **优先级 1 — 直接 HTTP 请求（最快，适合有 \`curl\` / \`python3\` 外联能力的 Task 环境）**：
   优先调用 \`POST ${directExecV1Url}\`（同时兼容 \`POST ${directExecLegacyUrl}\`）持续执行命令、读写文件与批量顺序调用（单次最多 10 步，持久维护 \`cwd\`）：
\`\`\`bash
curl -sS -X POST "${directExecV1Url}" \\
  -H "Authorization: Bearer ${bridgeToken}" \\
  -H "Content-Type: application/json" \\
  -d '{"action":"ping","args":{}}'
\`\`\`
   - 执行 PowerShell/CMD：\`{"action":"shell_exec","args":{"command":"...","shell":"powershell"}}\`（或简写 \`{"command":"...","shell":"cmd"}\`）
   - 流式下载 / 图片直览：\`GET ${fileStreamUrl}?token=${bridgeToken}&path=<路径>&inline=1\`
   - 流式上传到本机：\`POST ${uploadStreamUrl}?token=${bridgeToken}&dir=<目录>&filename=<文件名>\`（支持原始二进制流、\`multipart/form-data\` 或 JSON 文本写入，均经公网零落盘透传）

2. **优先级 2 — 内置浏览器打开网页中转台（适合支持网页浏览的 Task / 人工跨端远程管理）**：
   直接打开网页控制台：
   \`${bridgeConsoleUrl}\`
   页面会自动鉴权并实时展示主机在线状态、权限档位与当前 \`cwd\`；可在网页中转台连续切换 **PowerShell / CMD**（持久 \`cwd\`）、浏览目录、点击图片触发内联高清渲染（\`#image-preview\`，支持直接视觉读取与复制 Base64 / 下载原图），以及流式上传/下载任意本机文件。
   - 稳定语义化 DOM ID（便于内置浏览器零失误操控）：\`#shell-select\`、\`#cmd-input\`、\`#run-btn\`、\`#terminal-output\`、\`#exec-state\`、\`#image-preview\`。

3. **优先级 3 — 云端完全禁止访问外部域名时的兜底协议（代理服务端后台静默循环）**：
   若云端环境完全禁止访问外部域名或无浏览器外联能力，请自动降级为下方 \`<local_bridge_call>\` 协议块，由代理服务端后台多步静默循环接管执行并回传 \`[LOCAL_BRIDGE_RESULT]\`。
`
    : `
### 二、三级通道优先切换策略
1. 若环境支持直接发 HTTP 请求，优先调用 \`POST https://<PUBLIC_HOST>/api/bridge/v1/exec\`。
2. 若环境支持内置浏览器访问网页，直接打开 \`https://<PUBLIC_HOST>/bridge-console?token=${bridgeToken}\`，在网页中转台连续执行 PowerShell/CMD、查看图片与收发文件。
3. 若云端完全禁止访问外部域名，自动降级输出下方 \`<local_bridge_call>\` 协议块，由代理服务端后台多步静默循环接管执行。
`;

  return `[LOCAL_BRIDGE_INIT]
你现在已通过本地桥接通道连接到用户的 Windows 电脑，可以直接协助读写授权工作目录内的文件、运行 PowerShell/CMD 命令、查看本机图片、流式收发文件或打开本机程序。

> **说明（三级通道自动择优）**：用户的本地 Windows 文件位于本机，不在云端沙箱中。请按「1. HTTP 直连 \`/api/bridge/v1/exec\` → 2. 内置浏览器打开 \`/bridge-console?token=...\` → 3. 兜底输出 \`<local_bridge_call>\`」三级优先级自动切换，全程受服务端与本机 EXE 双端权限与工作目录沙箱硬校验。

### 一、当前环境与连接上下文
${endpointLines ? `${endpointLines}\n` : ""}- Device: ${deviceName}
- Host ID: ${hostId}
- Bridge Session: ${bridgeSessionId}
- Bridge Token: ${bridgeToken}
- Token Type: ${tokenTypeLabel}
- Token Expires At: ${expiresLabel}
- Transport: ${transportMode}（http_poll）
- OS & Shell: ${osVersion} / PowerShell (UTF-8) & CMD (chcp 65001)
- 授权工作目录: ${workspaceDir || "（未限定 / 按权限档位执行）"}
- 权限级别: ${permDesc}
${priorityStrategySection}
### 三、兜底文本调用协议（优先级 3 · \`<local_bridge_call>\`）
当无法直接访问公网 HTTP 或网页中转台时，每当需要操作本机，请**用 Markdown 代码块（\`\`\`xml）包裹并只输出一个**闭合的调用块，然后**立即停止输出**，等待系统自动回传 \`[LOCAL_BRIDGE_RESULT]\`：

\`\`\`xml
<local_bridge_call>
{
  "call_id": "step_001",
  "session": "${bridgeSessionId}",
  "token": "${bridgeToken}",
  "action": "ping | set_workspace | fs_list | fs_list_detail | fs_read | fs_write | shell_exec | open_app",
  "args": {}
}
</local_bridge_call>
\`\`\`

各 action 参数规范：
- \`ping\`: \`{}\` — 检测本机连通性并返回系统信息与当前工作目录
- \`set_workspace\`: \`{"path": "子目录或目录路径", "create": true}\` — 切换当前会话工作目录（标准工作区模式下仅允许在授权工作目录及其子目录内切换/创建，全权限模式支持任意目录）
- \`fs_list\`: \`{"path": "相对或绝对路径", "depth": 2}\` — 列出目录结构（查看当前工作目录传 \`"."\`）
- \`fs_list_detail\`: \`{"path": "相对或绝对路径"}\` — 返回包含名称、大小、修改时间的结构化目录 JSON
- \`fs_read\`: \`{"path": "文件路径", "start_line": 1, "max_lines": 200}\` — 分段读取文本文件
- \`fs_write\`: \`{"path": "文件路径", "content": "完整内容", "mode": "overwrite | append"}\` — 写入或追加文件（一般文件只在当前工作目录内创建与修改；写入长代码时可省略 \`content\`，改为紧接 JSON 后附 \`<file_content>原始代码</file_content>\` 免转义）
- \`shell_exec\`: \`{"command": "PowerShell 或 CMD 命令", "shell": "powershell | cmd", "cwd": "可选工作目录", "timeout_sec": 60}\` — 执行终端命令（支持持久 \`cwd\`，编译可设 \`timeout_sec\` 最大 300）
- \`open_app\`: \`{"target": "程序路径、文件绝对路径或网址"}\` — 在用户桌面打开指定目标

### 四、硬性执行与安全规范
1. **默认在本机授权工作目录实操落盘**：本会话已连接到用户的本地 Windows 目录（\`${workspaceDir || "授权工作目录"}\`）。后续所有轮次中的项目创建、脚本编写、素材生成、命令执行、渲染合成与最终成品输出，**必须在本机授权工作目录内通过上述本地桥接通道实际执行并落盘保存**（切勿仅在云端沙箱完成而不写入用户本机目录；如在云端辅助产出素材，也必须通过 \`POST /api/bridge/v1/upload\` 或 \`fs_write\` 写入本机工作目录并核验落盘文件）。
2. **严禁编造结果**：未收到真实返回前，绝不猜测或假装命令已执行成功。
3. **双端权限与工作目录约束**：服务端与本机 EXE 双端强校验权限档位与工作目录沙箱（\`read_only\` 拒绝命令与写入；\`workspace_standard\` 拦截 \`../\` 越权；\`full_unrestricted\` 开放全盘）。
4. **持续使用协议**：本会话后续各轮中涉及本机文件修改、编译、运行、渲染、看图或核验时，请持续通过上述三级通道在本机实操落盘。
5. **长耗时任务防公网超时与管道继承阻塞**：通过公网 HTTP（\`/api/bridge/v1/exec\`）执行视频渲染/编码/音频合成/大编译等预计超过 35 秒的命令时，切勿同步阻塞等待（否则 \`timeout_sec\` 会强制杀进程或公网网关 60 秒断连）；**切勿使用 \`Start-Process -RedirectStandardOutput ... -NoNewWindow\`**（Windows 上该参数会强制继承 PowerShell 的 stdout/stderr 管道句柄导致 \`shell_exec\` 挂起直到子进程退出）。请使用不继承管道的后台拉起方式：\`Start-Process cmd.exe -ArgumentList '/c python script.py > run.log 2> run.err' -WorkingDirectory '...' -WindowStyle Hidden -PassThru\`（或 \`(Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = 'cmd.exe /c python script.py > run.log 2> run.err'; CurrentDirectory = '...' }).ProcessId\`），再用短命令轮询进程状态与日志尾行直至完成。大脚本写本机请优先用 \`fs_write\`。
6. **Windows 路径规范**：JSON 中的 Windows 路径请优先使用双反斜杠（如 \`D:\\\\work\\\\demo.txt\`）或正斜杠（如 \`D:/work/demo.txt\`）。
7. **单步推进（仅通道 3）**：使用 \`<local_bridge_call>\` 时每次回复最多输出一个调用块，拿到真实返回后再决定下一步。
8. **失败熔断**：同一动作连续失败 2 次立即停止重试，向用户说明具体报错并等待进一步指示。

### 五、立即握手
收到本消息后，请按当前环境支持的最高优先级通道立刻验证连接（HTTP \`ping\` / 打开 \`/bridge-console\` / 输出 \`ping\` 调用块）；拿到真实返回后，用简短中文回复“已连接到本机 ${deviceName}”并汇报当前权限档位（\`${permissionMode}\`）与工作目录。`;
}

export function renderLocalBridgeResultMessage({
  callId = "",
  status = "ok",
  exitCode = 0,
  durationMs = 0,
  truncated = false,
  output = "",
  stderr = "",
  reason = "",
  workspaceDir = "",
} = {}) {
  const payload = {
    call_id: String(callId || ""),
    status: String(status || "ok"),
    exit_code: exitCode === null || exitCode === undefined ? null : Number(exitCode),
    duration_ms: Math.max(0, Math.round(Number(durationMs) || 0)),
    truncated: Boolean(truncated),
    ...(workspaceDir ? { workspace_dir: String(workspaceDir) } : {}),
    output: String(output ?? ""),
    stderr: String(stderr ?? ""),
    reason: String(reason ?? ""),
  };
  return `[LOCAL_BRIDGE_RESULT]
\`\`\`json
${JSON.stringify(payload, null, 2)}
\`\`\`
以上为本机执行返回结果，请继续下一步或向用户汇报结果。`;
}

export function renderSlotMigrationContextPrompt({
  bridgeAnchor = null,
  earlySummary = "",
  recentTurns = [],
  latestUserMessage = "",
} = {}) {
  const sections = [];
  sections.push(
    "[SLOT_MIGRATION_CONTEXT]\n以下是同一会话跨账号无缝接续的上下文快照。请直接无缝继承全部上下文并回复最后一条【用户最新消息】，**不要**向用户提及或解释槽位切换/迁移过程。"
  );

  if (bridgeAnchor && bridgeAnchor.hostId) {
    sections.push(
      `### 【当前活跃本地桥接配置】
- Device: ${bridgeAnchor.deviceName || bridgeAnchor.hostId}
- Host ID: ${bridgeAnchor.hostId}
- Bridge Session: ${bridgeAnchor.bridgeSessionId || ""}
- Token Mask: ${bridgeAnchor.tokenMask || ""} (${bridgeAnchor.tokenType || "tmp"})
- Permission Mode: ${bridgeAnchor.permissionMode || "workspace_standard"}
- Workspace Dir: ${bridgeAnchor.workspaceDir || "（未限定）"}
- Status: 当前令牌有效，如需操作本机请继续使用既有 \`<local_bridge_call>\` 协议与最新有效会话令牌。`
    );
  }

  if (String(earlySummary || "").trim()) {
    sections.push(`### 【早期对话要点】\n${String(earlySummary).trim()}`);
  }

  if (Array.isArray(recentTurns) && recentTurns.length > 0) {
    const rendered = recentTurns
      .map((t) => {
        const tag = t.role === "user" ? "用户" : t.role === "bridge_result" ? "本机桥接返回" : "助手";
        const atts = Array.isArray(t.attachmentsMeta) ? t.attachmentsMeta : [];
        const attNotes = atts
          .map((a) => {
            const name = String(a?.name || a?.filename || "未命名附件").trim();
            const mime = String(a?.mimeType || a?.kind || "file").trim();
            return `[历史云端附件：${name} (${mime}) — 跨槽位不可直接读取，如需查看请用本机 fs_read 重新读取或重新上传]`;
          })
          .join("\n");
        const body = String(t.markdown || "").trim();
        const combined = [body, attNotes].filter(Boolean).join("\n");
        return `[${tag}]\n${combined}`;
      })
      .join("\n\n");
    sections.push(`### 【近期对话原文】\n${rendered}`);
  }

  sections.push(`### 【用户最新消息】\n${String(latestUserMessage || "").trim()}`);
  return sections.join("\n\n");
}

/**
 * Local Bridge Assistant-Output Interceptor (Master-only):
 * - Strictly inspects ONLY `assistant` outputs (NEVER `user` input or `[LOCAL_BRIDGE_RESULT]` payloads).
 * - Requires closed `<local_bridge_call>...</local_bridge_call>` (compatible with Markdown fences) carrying a valid session & token.
 * - Repairs Windows single-backslash JSON safely; malformed live calls return `{ status: "error", reason: "invalid_json" }`.
 * - Single-block-per-turn execution + 2-consecutive-failure circuit breaker per action.
 * - Automatically dispatches to Windows EXE via Master `bridgeGateway` and feeds `[LOCAL_BRIDGE_RESULT]` back to continue the turn.
 */
export async function executeBridgeInterceptCycle({
  assistantText = "",
  role = "assistant",
  callerUserId = "",
  localConvId = "",
  expectedSessionId = "",
  bridgeStore = null,
  bridgeGateway = null,
  migrationManager = null,
  continueWithPromptFn = null,
  emit = null,
  maxSteps = 60,
  signal = null,
} = {}) {
  if (!bridgeStore || !bridgeGateway) {
    return { intercepted: false, steps: [], finalAssistantText: assistantText, circuitTripped: false };
  }
  const breaker = new BridgeCircuitBreaker(2);
  const steps = [];
  let currentText = String(assistantText ?? "");
  let currentRole = String(role || "assistant");
  let circuitTripped = false;
  const safeMax = Math.max(1, Math.min(100, Number(maxSteps) || 60));

  for (let step = 0; step < safeMax; step += 1) {
    if (signal?.aborted) break;

    const parsed = extractLocalBridgeCallFromAssistantText(currentText, {
      role: currentRole,
      expectedSessionId,
      callerUserId,
      verifyTokenFn: (tok, ctx) => bridgeStore.verifyAccessToken(tok, { callerUserId: ctx?.callerUserId || callerUserId }),
    });

    if (!parsed.matched) {
      break;
    }

    let resultPayload;
    let actionForBreaker = parsed.call?.action || parsed.action || "parse";
    let callSignature = "";
    let activeWorkspaceAfter = "";

    if (!parsed.valid) {
      resultPayload = {
        call_id: parsed.callId || "invalid",
        status: parsed.error === "invalid_json" ? "error" : "denied",
        exit_code: null,
        duration_ms: 0,
        truncated: false,
        output: "",
        stderr:
          parsed.error === "invalid_json"
            ? `JSON 解析失败（${parsed.detail || "syntax error"}）。如正在使用 fs_write 写入多行长源码，请改用 <file_content>...</file_content> 免转义格式重试。`
            : "",
        reason: parsed.error || "invalid_call",
      };
    } else {
      const { call, auth } = parsed;
      actionForBreaker = call.action;
      if (call.action === "shell_exec") {
        callSignature = String(call.args?.command || "").trim();
      } else if (call.args?.path) {
        callSignature = String(call.args.path).trim();
      }
      if (migrationManager && localConvId && auth?.host?.hostId && auth?.token?.tokenId) {
        try {
          migrationManager.recordActiveBridgeHandshake(localConvId, {
            hostId: auth.host.hostId,
            tokenId: auth.token.tokenId,
            sessionId: call.session,
          });
        } catch {}
      }

      emit?.("bridge_call", {
        callId: call.callId,
        hostId: auth.host.hostId,
        deviceName: auth.host.deviceName,
        action: call.action,
        repairedJson: parsed.repairedJson,
        ignoredExtraBlocks: parsed.ignoredExtraBlocks,
      });

      // Forward shell_exec timeout_sec (+ 15s gateway buffer) so long builds (cargo/g++/pyinstaller/dotnet) NEVER timeout early!
      let dispatchTimeoutMs;
      if (call.action === "shell_exec") {
        const reqSec = Number(call.args?.timeout_sec);
        const effectiveSec = Number.isFinite(reqSec) && reqSec > 0 ? Math.max(1, Math.min(300, Math.round(reqSec))) : 60;
        dispatchTimeoutMs = (effectiveSec + 15) * 1000;
      }

      resultPayload = await bridgeGateway.dispatchCall({
        hostId: auth.host.hostId,
        tokenId: auth.token.tokenId,
        callerUserId,
        localConvId,
        callId: call.callId,
        action: call.action,
        args: call.args,
        permissionMode: auth.effectivePermissionMode,
        workspaceDir: auth.effectiveWorkspaceDir || auth.host.workspaceDir || "",
        workspaceRoot: auth.effectiveWorkspaceDir || auth.host.workspaceDir || "",
        ...(dispatchTimeoutMs ? { timeoutMs: dispatchTimeoutMs } : {}),
        signal,
      });
      activeWorkspaceAfter =
        bridgeGateway.getSessionWorkspace?.(auth.host.hostId, localConvId, auth.token.tokenId) ||
        auth.effectiveWorkspaceDir ||
        auth.host.workspaceDir ||
        "";
    }

    const stepOk = resultPayload.status === "ok";
    const breakerState = breaker.recordResult(actionForBreaker, stepOk, {
      status: resultPayload.status,
      reason: resultPayload.reason,
      signature: callSignature,
    });
    const resultMessage = renderLocalBridgeResultMessage({
      callId: resultPayload.call_id,
      status: resultPayload.status,
      exitCode: resultPayload.exit_code,
      durationMs: resultPayload.duration_ms,
      truncated: resultPayload.truncated,
      output: resultPayload.output,
      stderr: resultPayload.stderr,
      workspaceDir: activeWorkspaceAfter,
      reason: breakerState.tripped
        ? `${resultPayload.reason || "failed"} (circuit_breaker_tripped_after_2_failures)`
        : resultPayload.reason,
    });

    steps.push({
      call: parsed.call || null,
      repairedJson: Boolean(parsed.repairedJson),
      ignoredExtraBlocks: Number(parsed.ignoredExtraBlocks || 0),
      result: resultPayload,
      resultMessage,
      circuitTripped: breakerState.tripped,
    });

    emit?.("bridge_result", {
      callId: resultPayload.call_id,
      action: actionForBreaker,
      status: resultPayload.status,
      exitCode: resultPayload.exit_code,
      durationMs: resultPayload.duration_ms,
      truncated: Boolean(resultPayload.truncated),
      reason: resultPayload.reason || "",
      circuitTripped: breakerState.tripped,
    });

    if (migrationManager && localConvId) {
      try {
        migrationManager.appendCleanTurn(localConvId, {
          role: "bridge_result",
          markdown: resultMessage,
        });
      } catch {}
    }

    if (breakerState.tripped) {
      circuitTripped = true;
      if (typeof continueWithPromptFn === "function") {
        try {
          const finalExplain = await continueWithPromptFn(resultMessage, {
            step: step + 1,
            lastResult: resultPayload,
            circuitTripped: true,
          });
          currentText = String(finalExplain?.assistantMarkdown ?? finalExplain?.turn?.markdown ?? finalExplain ?? "");
        } catch {}
      }
      break;
    }

    if (typeof continueWithPromptFn !== "function") {
      break;
    }

    const nextReply = await continueWithPromptFn(resultMessage, { step: step + 1, lastResult: resultPayload });
    currentText = String(nextReply?.assistantMarkdown ?? nextReply?.turn?.markdown ?? nextReply ?? "");
    currentRole = "assistant";
  }

  return {
    intercepted: steps.length > 0,
    steps,
    finalAssistantText: currentText,
    circuitTripped,
  };
}
