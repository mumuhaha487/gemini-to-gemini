import crypto from "node:crypto";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import {
  BRIDGE_ACTIONS,
  READ_ONLY_BRIDGE_ACTIONS,
  HOST_OFFLINE_THRESHOLD_MS,
  computeBridgeHmacSignature,
  sanitizeUploadFilename,
  validateBridgePath,
} from "./bridge-store.mjs";

export const DEFAULT_POLL_HOLD_MS = 10_000;
export const DEFAULT_QUEUE_TIMEOUT_MS = 30_000;
export const DEFAULT_EXEC_TIMEOUT_MS = 75_000;
export const MAX_OUTPUT_BYTES = 16 * 1024; // 16KB output truncation rule
export const MAX_FS_LIST_DETAIL_BYTES = 64 * 1024; // 64KB cap for structured fs_list_detail JSON

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function createGatewayError(status, code, message, extra = {}) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

export function truncateBridgeOutput(text, maxBytes = MAX_OUTPUT_BYTES) {
  const str = String(text ?? "");
  const buf = Buffer.from(str, "utf8");
  if (buf.length <= maxBytes) {
    return { text: str, truncated: false };
  }
  let slice = buf.subarray(0, maxBytes).toString("utf8");
  // Drop possible trailing replacement char from split multi-byte UTF-8 sequence
  if (slice.endsWith("\uFFFD")) {
    slice = slice.slice(0, -1);
  }
  return { text: slice, truncated: true };
}

function encodeWsTextFrame(str) {
  const payload = Buffer.from(String(str ?? ""), "utf8");
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x81; // FIN + text opcode
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function encodeWsPongFrame(payload = Buffer.alloc(0)) {
  const len = Math.min(125, payload.length);
  const header = Buffer.from([0x8a, len]);
  return Buffer.concat([header, payload.subarray(0, len)]);
}

function decodeWsFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const b0 = buffer[offset];
    const b1 = buffer[offset + 1];
    const opcode = b0 & 0x0f;
    const masked = Boolean(b1 & 0x80);
    let payloadLen = b1 & 0x7f;
    let cursor = offset + 2;

    if (payloadLen === 126) {
      if (cursor + 2 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (payloadLen === 127) {
      if (cursor + 8 > buffer.length) break;
      payloadLen = Number(buffer.readBigUInt64BE(cursor));
      cursor += 8;
    }
    const maskLen = masked ? 4 : 0;
    if (cursor + maskLen + payloadLen > buffer.length) break;

    let payload = buffer.subarray(cursor + maskLen, cursor + maskLen + payloadLen);
    if (masked) {
      const mask = buffer.subarray(cursor, cursor + 4);
      const unmasked = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i += 1) {
        unmasked[i] = payload[i] ^ mask[i % 4];
      }
      payload = unmasked;
    }
    frames.push({ opcode, payload });
    offset = cursor + maskLen + payloadLen;
  }
  return { frames, remaining: buffer.subarray(offset) };
}

export function createBridgeGateway({
  bridgeStore,
  nodeType = "master",
  pollHoldMs = DEFAULT_POLL_HOLD_MS,
  queueTimeoutMs = DEFAULT_QUEUE_TIMEOUT_MS,
  execTimeoutMs = DEFAULT_EXEC_TIMEOUT_MS,
  offlineSweepIntervalMs = 5_000,
  nowFn = () => Date.now(),
} = {}) {
  const isMaster = String(nodeType || "master").trim().toLowerCase() === "master";
  const now = () => Number(nowFn());

  // Per-host in-memory state (Master ONLY)
  // hostId -> { pendingQueue: [], pollWaiters: [], wsSocket: null, lastPollAt: 0 }
  const hostChannels = new Map();
  // callId -> { hostId, tokenId, callerUserId, localConvId, action, startedAt, resolve, reject, timer, settled }
  const inFlightCalls = new Map();
  // localConvId -> Set<callId> (for Phase 3 in-flight drain lock!)
  const inFlightByConv = new Map();
  // localConvId -> Array<() => void> drain waiters
  const drainWaitersByConv = new Map();
  // Bounded recent completed results (idempotency on result retries)
  const completedResults = new Map();
  // Active zero-disk streaming rendezvous maps (Master ONLY; ZERO server disk writes)
  const activeDownloadStreams = new Map();
  const activeUploadStreams = new Map();

  const SAFE_MIME_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}(?:\s*;\s*charset=[a-z0-9._-]+)?$/i;

  function sanitizeMimeHeader(raw) {
    const s = String(raw ?? "").trim();
    return SAFE_MIME_RE.test(s) ? s : "application/octet-stream";
  }

  function decodeHeaderFilename(raw) {
    const s = String(raw ?? "").trim();
    if (!s) return "download.bin";
    try {
      return decodeURIComponent(s).replace(/[\r\n\0]/g, "").trim() || "download.bin";
    } catch {
      return s.replace(/[\r\n\0]/g, "").trim() || "download.bin";
    }
  }

  function buildContentDisposition(filename, inline = false) {
    const clean = String(filename || "download.bin").replace(/[\r\n\0]/g, "").trim() || "download.bin";
    const asciiFallback = clean.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_") || "download.bin";
    const encoded = encodeURIComponent(clean).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    const kind = inline ? "inline" : "attachment";
    return `${kind}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
  }

  function readSmallStreamJson(req, maxBytes = 16 * 1024) {
    return new Promise((resolve) => {
      const chunks = [];
      let total = 0;
      req.on("data", (chunk) => {
        if (total < maxBytes) {
          const take = chunk.subarray(0, maxBytes - total);
          chunks.push(take);
          total += take.length;
        }
      });
      req.on("end", () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch {
          resolve({});
        }
      });
      req.on("error", () => resolve({}));
    });
  }

  function cancelStreamsMatching(pred, reason = "cancelled") {
    for (const [sid, entry] of Array.from(activeDownloadStreams.entries())) {
      if (pred(entry)) {
        entry.fail(
          createGatewayError(
            reason === "host_paused" || reason === "token_revoked" ? 403 : 503,
            reason.toUpperCase(),
            `流式文件下载已中止: ${reason}`,
            { reason }
          )
        );
        activeDownloadStreams.delete(sid);
      }
    }
    for (const [sid, entry] of Array.from(activeUploadStreams.entries())) {
      if (pred(entry)) {
        entry.fail(
          createGatewayError(
            reason === "host_paused" || reason === "token_revoked" ? 403 : 503,
            reason.toUpperCase(),
            `流式文件上传已中止: ${reason}`,
            { reason }
          )
        );
        activeUploadStreams.delete(sid);
      }
    }
  }

  function getOrCreateChannel(hostId) {
    const id = String(hostId || "").trim();
    let ch = hostChannels.get(id);
    if (!ch) {
      ch = {
        hostId: id,
        pendingQueue: [],
        pollWaiters: [],
        wsSocket: null,
        lastPollAt: 0,
      };
      hostChannels.set(id, ch);
    }
    return ch;
  }

  function removeInFlightTracking(entry) {
    if (!entry) return;
    inFlightCalls.delete(entry.trackingKey);
    if (entry.localConvId) {
      const set = inFlightByConv.get(entry.localConvId);
      if (set) {
        set.delete(entry.trackingKey);
        if (set.size === 0) {
          inFlightByConv.delete(entry.localConvId);
          const waiters = drainWaitersByConv.get(entry.localConvId);
          if (waiters && waiters.length > 0) {
            drainWaitersByConv.delete(entry.localConvId);
            for (const fn of waiters) {
              try {
                fn();
              } catch {}
            }
          }
        }
      }
    }
  }

  function hasInFlightCallsForConv(localConvId) {
    const set = inFlightByConv.get(String(localConvId || "").trim());
    return Boolean(set && set.size > 0);
  }

  function waitForInFlightDrain(localConvId, maxWaitMs = 15_000) {
    const key = String(localConvId || "").trim();
    if (!key || !hasInFlightCallsForConv(key)) {
      return Promise.resolve({ drained: true });
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = (drained) => {
        if (done) return;
        done = true;
        clearTimeout(t);
        resolve({ drained });
      };
      const t = setTimeout(() => finish(false), Math.max(50, Number(maxWaitMs) || 15_000));
      t.unref?.();
      const list = drainWaitersByConv.get(key) || [];
      list.push(() => finish(true));
      drainWaitersByConv.set(key, list);
    });
  }

  function signOutgoingCommand(
    hostId,
    { dispatchId, callId, tokenId = "", action, args, permissionMode, workspaceDir, workspaceRoot = "" }
  ) {
    const macKey = bridgeStore.getHostMacKey(hostId);
    const timestamp = now();
    const nonce = crypto.randomBytes(12).toString("hex");
    const signature = computeBridgeHmacSignature({
      macKey,
      callId,
      timestamp: String(timestamp),
      nonce,
      action,
      args,
    });
    return {
      dispatch_id: dispatchId,
      call_id: callId,
      host_id: hostId,
      token_id: tokenId || "",
      timestamp,
      nonce,
      action,
      args: args && typeof args === "object" ? args : {},
      permission_mode: permissionMode,
      workspace_dir: workspaceDir || "",
      workspace_root: workspaceRoot || workspaceDir || "",
      signature,
    };
  }

  // Per-conversation / per-token active working directory updated when Gemini calls `set_workspace`
  const sessionWorkspaces = new Map(); // `${hostId}:${convOrTok}` -> string

  function buildSessionWsKey(hostId, localConvId = "", tokenId = "") {
    const scope = String(localConvId || "").trim() || String(tokenId || "").trim();
    return scope ? `${String(hostId || "").trim()}:${scope}` : "";
  }

  function getSessionWorkspace(hostId, localConvId = "", tokenId = "") {
    const k = buildSessionWsKey(hostId, localConvId, tokenId);
    return k ? sessionWorkspaces.get(k) || "" : "";
  }

  function setSessionWorkspace(hostId, workspaceDir, localConvId = "", tokenId = "") {
    const k = buildSessionWsKey(hostId, localConvId, tokenId);
    const clean = String(workspaceDir || "").trim();
    if (!k) return;
    if (clean) {
      sessionWorkspaces.set(k, clean);
      if (sessionWorkspaces.size > 512) {
        const oldest = sessionWorkspaces.keys().next().value;
        if (oldest !== undefined) sessionWorkspaces.delete(oldest);
      }
    } else {
      sessionWorkspaces.delete(k);
    }
  }

  function isQueuedCommandStillValid(hostId, command) {
    const host = bridgeStore.getHostById(hostId);
    if (!host || host.paused) return { ok: false, reason: host?.paused ? "host_paused" : "host_deleted" };
    if (command?.token_id && !bridgeStore.isTokenStillActiveById(command.token_id, hostId)) {
      return { ok: false, reason: "token_revoked" };
    }
    return { ok: true };
  }

  function cancelPendingForHost(hostId, reason = "host_paused") {
    const cleanId = String(hostId || "").trim();
    const ch = hostChannels.get(cleanId);
    if (ch) {
      for (const item of ch.pendingQueue.splice(0)) {
        if (!item.settled) {
          item.settled = true;
          clearTimeout(item.timer);
          item.onCancelled?.(reason);
        }
      }
    }
    cancelStreamsMatching((e) => e.hostId === cleanId, reason);
  }

  function disconnectHost(hostId, reason = "host_disconnected") {
    const cleanId = String(hostId || "").trim();
    cancelPendingForHost(cleanId, reason);
    const ch = hostChannels.get(cleanId);
    if (ch) {
      for (const w of ch.pollWaiters.splice(0)) {
        w.resolve([]);
      }
      if (ch.wsSocket) {
        try {
          ch.wsSocket.destroy();
        } catch {}
        ch.wsSocket = null;
      }
    }
    for (const entry of Array.from(inFlightCalls.values())) {
      if (entry.hostId === cleanId) {
        entry.resolve({
          call_id: entry.callId,
          status: "denied",
          exit_code: null,
          duration_ms: Math.max(0, now() - entry.startedAt),
          truncated: false,
          output: "",
          stderr: "",
          reason,
        });
      }
    }
  }

  function cancelCallsForToken(tokenId, reason = "token_revoked") {
    const cleanTok = String(tokenId || "").trim();
    if (!cleanTok) return;
    cancelStreamsMatching((e) => e.tokenId === cleanTok, reason);
    for (const ch of hostChannels.values()) {
      for (let i = ch.pendingQueue.length - 1; i >= 0; i -= 1) {
        const item = ch.pendingQueue[i];
        if (item?.command?.token_id === cleanTok) {
          ch.pendingQueue.splice(i, 1);
          if (!item.settled) {
            item.settled = true;
            clearTimeout(item.timer);
            item.onCancelled?.(reason);
          }
        }
      }
    }
    for (const entry of Array.from(inFlightCalls.values())) {
      if (entry.tokenId === cleanTok) {
        entry.resolve({
          call_id: entry.callId,
          status: "denied",
          exit_code: null,
          duration_ms: Math.max(0, now() - entry.startedAt),
          truncated: false,
          output: "",
          stderr: "",
          reason,
        });
      }
    }
  }

  function deliverCommandToHost(hostId, command, { maxQueueWaitMs = queueTimeoutMs } = {}) {
    const ch = getOrCreateChannel(hostId);

    // 1. Prefer live WSS reverse socket if connected & writable
    if (ch.wsSocket && !ch.wsSocket.destroyed && ch.wsSocket.writable) {
      try {
        ch.wsSocket.write(encodeWsTextFrame(JSON.stringify({ type: "command", command })));
        return Promise.resolve({ delivered: true, via: "wss" });
      } catch {
        try {
          ch.wsSocket.destroy();
        } catch {}
        ch.wsSocket = null;
      }
    }

    // 2. Immediately wake a parked HTTP long-poll waiter if available
    while (ch.pollWaiters.length > 0) {
      const waiter = ch.pollWaiters.shift();
      if (waiter && !waiter.settled) {
        waiter.resolve([command]);
        return Promise.resolve({ delivered: true, via: "http_poll_immediate" });
      }
    }

    // 3. Otherwise hold in per-host FIFO pending queue (up to 30s) so reconnect gaps NEVER drop commands!
    return new Promise((resolve, reject) => {
      const item = {
        command,
        enqueuedAt: now(),
        settled: false,
        timer: null,
        onDelivered: (via = "http_poll_queued") => {
          if (item.settled) return;
          item.settled = true;
          clearTimeout(item.timer);
          resolve({ delivered: true, via });
        },
        onCancelled: (reason = "cancelled") => {
          reject(createGatewayError(403, reason.toUpperCase(), `本机桥接调用已取消: ${reason}`));
        },
        onExpired: () => {
          if (item.settled) return;
          item.settled = true;
          const idx = ch.pendingQueue.indexOf(item);
          if (idx >= 0) ch.pendingQueue.splice(idx, 1);
          reject(createGatewayError(504, "HOST_QUEUE_TIMEOUT", "本地桥接主机响应拉取超时（入队 30 秒未被领走）"));
        },
      };
      item.timer = setTimeout(item.onExpired, Math.max(200, Number(maxQueueWaitMs) || queueTimeoutMs));
      item.timer.unref?.();
      ch.pendingQueue.push(item);
    });
  }

  /**
   * Dispatches a verified local bridge call to the target Windows host and awaits its real execution result.
   */
  async function dispatchCall({
    hostId,
    tokenId = "",
    callerUserId = "",
    localConvId = "",
    callId = "",
    action = "",
    args = {},
    permissionMode = "",
    workspaceDir = "",
    workspaceRoot = "",
    timeoutMs = execTimeoutMs,
    maxQueueWaitMs = queueTimeoutMs,
    signal = null,
  } = {}) {
    if (!isMaster) {
      throw createGatewayError(400, "FORBIDDEN", "从节点不支持本地桥接调度，请收口至主节点执行");
    }
    const cleanHostId = String(hostId ?? "").trim();
    const cleanAction = String(action ?? "").trim().toLowerCase();
    if (!cleanHostId) {
      throw createGatewayError(400, "FORBIDDEN", "缺少目标桥接主机 ID");
    }
    if (!BRIDGE_ACTIONS.includes(cleanAction)) {
      throw createGatewayError(400, "FORBIDDEN", `不支持的桥接动作: ${cleanAction}`);
    }

    const host = bridgeStore.getHostById(cleanHostId);
    if (!host) {
      throw createGatewayError(404, "NOT_FOUND", "目标桥接主机不存在");
    }
    if (host.paused) {
      return {
        call_id: callId || `call_${crypto.randomBytes(6).toString("hex")}`,
        status: "denied",
        exit_code: null,
        duration_ms: 0,
        truncated: false,
        output: "",
        stderr: "",
        reason: "host_paused",
      };
    }

    // Fast 35s offline check: NEVER force callers to hang when EXE has been offline > 35s
    if (!host.online) {
      const ch = hostChannels.get(cleanHostId);
      const hasLivePollOrWs = Boolean(
        ch && (ch.pollWaiters.length > 0 || (ch.wsSocket && !ch.wsSocket.destroyed))
      );
      if (!hasLivePollOrWs) {
        return {
          call_id: callId || `call_${crypto.randomBytes(6).toString("hex")}`,
          status: "error",
          exit_code: null,
          duration_ms: 0,
          truncated: false,
          output: "",
          stderr: "",
          reason: "host_offline",
        };
      }
    }

    const effectivePerm = permissionMode || host.permissionMode || "workspace_standard";
    if (effectivePerm === "read_only" && !READ_ONLY_BRIDGE_ACTIONS.includes(cleanAction)) {
      bridgeStore.recordAuditLog({
        callId: callId || "denied",
        hostId: cleanHostId,
        tokenId,
        callerUserId,
        localConvId,
        action: cleanAction,
        status: "denied",
        durationMs: 0,
        reason: "read_only_mode_denied",
      });
      return {
        call_id: callId || `call_${crypto.randomBytes(6).toString("hex")}`,
        status: "denied",
        exit_code: null,
        duration_ms: 0,
        truncated: false,
        output: "",
        stderr: "",
        reason: "read_only_mode_denied",
      };
    }

    const resolvedCallId = String(callId || "").trim() || `call_${crypto.randomBytes(6).toString("hex")}`;
    const dispatchId = `dsp_${crypto.randomBytes(8).toString("hex")}`;
    const trackingKey = `${cleanHostId}:${dispatchId}`;
    const sessionWs = getSessionWorkspace(cleanHostId, localConvId, tokenId);
    const effectiveWorkspaceRoot = String(workspaceRoot || "").trim() || String(workspaceDir || "").trim() || host.workspaceDir || "";
    const effectiveWorkspaceDir = sessionWs || String(workspaceDir || "").trim() || host.workspaceDir || "";

    // Server-side `path.resolve` containment check BEFORE dispatching to EXE (dual-end enforcement!)
    if (effectivePerm !== "full_unrestricted" && effectiveWorkspaceRoot) {
      let pathToCheck = null;
      if (["fs_list", "fs_list_detail", "fs_read", "fs_write"].includes(cleanAction)) {
        pathToCheck = args?.path ?? ".";
      } else if (cleanAction === "set_workspace") {
        pathToCheck = args?.path ?? args?.workspace_dir ?? "";
      } else if (cleanAction === "shell_exec") {
        const reqCwd = typeof args?.cwd === "string" ? args.cwd.trim() : "";
        pathToCheck = reqCwd || effectiveWorkspaceDir || ".";
      } else if (cleanAction === "open_app") {
        const rawTarget = String(args?.target ?? "").trim();
        const low = rawTarget.toLowerCase();
        if (rawTarget && !low.startsWith("http://") && !low.startsWith("https://") && !low.startsWith("mailto:")) {
          pathToCheck = rawTarget;
        }
      }
      if (pathToCheck !== null) {
        const pathCheck = validateBridgePath({
          rawPath: pathToCheck,
          cwd: effectiveWorkspaceDir,
          sandboxRoot: effectiveWorkspaceRoot,
          permissionMode: effectivePerm,
        });
        if (!pathCheck.ok) {
          bridgeStore.recordAuditLog({
            callId: resolvedCallId,
            hostId: cleanHostId,
            tokenId,
            callerUserId,
            localConvId,
            action: cleanAction,
            status: "denied",
            durationMs: 0,
            reason: pathCheck.reason,
          });
          return {
            call_id: resolvedCallId,
            status: "denied",
            exit_code: null,
            duration_ms: 0,
            truncated: false,
            output: "",
            stderr: pathCheck.error,
            reason: pathCheck.reason,
          };
        }
      }
    }

    const command = signOutgoingCommand(cleanHostId, {
      dispatchId,
      callId: resolvedCallId,
      tokenId: String(tokenId || ""),
      action: cleanAction,
      args,
      permissionMode: effectivePerm,
      workspaceDir: effectiveWorkspaceDir,
      workspaceRoot: effectiveWorkspaceRoot,
    });

    const startedAt = now();

    // Register in-flight promise BEFORE delivering so ultra-fast EXE results can NEVER race ahead!
    const resultPromise = new Promise((resolve, reject) => {
      const entry = {
        trackingKey,
        dispatchId,
        callId: resolvedCallId,
        hostId: cleanHostId,
        tokenId: String(tokenId || ""),
        callerUserId: String(callerUserId || ""),
        localConvId: String(localConvId || ""),
        action: cleanAction,
        startedAt,
        settled: false,
        timer: null,
        onAbort: null,
        resolve: (resPayload) => {
          if (entry.settled) return;
          entry.settled = true;
          clearTimeout(entry.timer);
          if (signal && entry.onAbort) signal.removeEventListener("abort", entry.onAbort);
          removeInFlightTracking(entry);
          resolve(resPayload);
        },
        reject: (err) => {
          if (entry.settled) return;
          entry.settled = true;
          clearTimeout(entry.timer);
          if (signal && entry.onAbort) signal.removeEventListener("abort", entry.onAbort);
          removeInFlightTracking(entry);
          reject(err);
        },
      };

      const safeTimeout = Math.max(500, Number(timeoutMs) || execTimeoutMs);
      entry.timer = setTimeout(() => {
        const dur = Math.max(0, now() - startedAt);
        bridgeStore.recordAuditLog({
          callId: resolvedCallId,
          hostId: cleanHostId,
          tokenId,
          callerUserId,
          localConvId,
          action: cleanAction,
          status: "timeout",
          durationMs: dur,
          reason: "execution_timeout",
        });
        entry.resolve({
          call_id: resolvedCallId,
          status: "timeout",
          exit_code: null,
          duration_ms: dur,
          truncated: false,
          output: "",
          stderr: "",
          reason: "execution_timeout",
        });
      }, safeTimeout);
      entry.timer.unref?.();

      if (signal) {
        entry.onAbort = () => {
          entry.resolve({
            call_id: resolvedCallId,
            status: "error",
            exit_code: null,
            duration_ms: Math.max(0, now() - startedAt),
            truncated: false,
            output: "",
            stderr: "",
            reason: "aborted",
          });
        };
        if (signal.aborted) {
          entry.onAbort();
          return;
        }
        signal.addEventListener("abort", entry.onAbort, { once: true });
      }

      inFlightCalls.set(trackingKey, entry);
      if (entry.localConvId) {
        let set = inFlightByConv.get(entry.localConvId);
        if (!set) {
          set = new Set();
          inFlightByConv.set(entry.localConvId, set);
        }
        set.add(trackingKey);
      }
    });

    try {
      await deliverCommandToHost(cleanHostId, command, { maxQueueWaitMs });
    } catch (queueErr) {
      const pending = inFlightCalls.get(trackingKey);
      if (pending) {
        const dur = Math.max(0, now() - startedAt);
        const errCode = String(queueErr?.code || "").toLowerCase();
        const isDenied = ["host_paused", "token_revoked", "host_deleted", "host_secret_rotated"].includes(errCode);
        bridgeStore.recordAuditLog({
          callId: resolvedCallId,
          hostId: cleanHostId,
          tokenId,
          callerUserId,
          localConvId,
          action: cleanAction,
          status: isDenied ? "denied" : "timeout",
          durationMs: dur,
          reason: errCode || "queue_timeout",
        });
        pending.resolve({
          call_id: resolvedCallId,
          status: isDenied ? "denied" : "timeout",
          exit_code: null,
          duration_ms: dur,
          truncated: false,
          output: "",
          stderr: "",
          reason: isDenied ? errCode : queueErr?.code === "HOST_QUEUE_TIMEOUT" ? "host_queue_timeout" : "host_offline",
        });
      }
    }

    const finalResult = await resultPromise;
    let nextSessionCwd = "";
    if (cleanAction === "set_workspace" && finalResult?.status === "ok") {
      if (typeof finalResult.cwd === "string" && finalResult.cwd.trim()) {
        nextSessionCwd = finalResult.cwd.trim();
      } else if (finalResult.output) {
        try {
          const parsed = JSON.parse(finalResult.output);
          if (parsed && typeof parsed.workspace_dir === "string" && parsed.workspace_dir.trim()) {
            nextSessionCwd = parsed.workspace_dir.trim();
          }
        } catch {}
      }
    } else if (cleanAction === "shell_exec" && typeof finalResult?.cwd === "string" && finalResult.cwd.trim()) {
      nextSessionCwd = finalResult.cwd.trim();
    } else if (cleanAction === "fs_list_detail" && finalResult?.status === "ok" && args?.sync_cwd === true) {
      if (typeof finalResult.cwd === "string" && finalResult.cwd.trim()) {
        nextSessionCwd = finalResult.cwd.trim();
      } else if (finalResult.output) {
        try {
          const parsed = JSON.parse(finalResult.output);
          if (parsed && typeof parsed.cwd === "string" && parsed.cwd.trim()) {
            nextSessionCwd = parsed.cwd.trim();
          }
        } catch {}
      }
    }
    if (nextSessionCwd) {
      const cwdCheck = validateBridgePath({
        rawPath: nextSessionCwd,
        cwd: effectiveWorkspaceDir,
        sandboxRoot: effectiveWorkspaceRoot,
        permissionMode: effectivePerm,
      });
      if (cwdCheck.ok) {
        setSessionWorkspace(cleanHostId, nextSessionCwd, localConvId, tokenId);
      }
    }
    return finalResult;
  }

  /**
   * HTTP Long-Polling endpoint handler (default 25s hold):
   * Immediately drains queued FIFO commands if any arrived during reconnect gaps; otherwise parks up to holdMs.
   */
  function pollCommandsForHost(
    hostId,
    { maxItems = 4, holdMs = pollHoldMs, signal = null, meta = {} } = {}
  ) {
    const cleanHostId = String(hostId || "").trim();
    const updatedHost = bridgeStore.touchHostHeartbeat(cleanHostId, {
      ...meta,
      transportMode: meta.transportMode || "http_poll",
    });
    const ch = getOrCreateChannel(cleanHostId);
    ch.lastPollAt = now();

    // Drain any commands waiting in the FIFO queue first (re-checking pause/revocation before delivery!)
    if (ch.pendingQueue.length > 0) {
      const take = Math.max(1, Math.min(10, Number.isFinite(Number(maxItems)) ? Number(maxItems) : 4));
      const drained = [];
      while (ch.pendingQueue.length > 0 && drained.length < take) {
        const item = ch.pendingQueue.shift();
        if (item && !item.settled) {
          const validCheck = isQueuedCommandStillValid(cleanHostId, item.command);
          if (!validCheck.ok) {
            item.settled = true;
            clearTimeout(item.timer);
            item.onCancelled?.(validCheck.reason);
            continue;
          }
          item.onDelivered("http_poll_queued");
          drained.push(item.command);
        }
      }
      if (drained.length > 0) {
        return Promise.resolve({ calls: drained, host: updatedHost });
      }
    }

    const rawHold = holdMs !== undefined && holdMs !== null && String(holdMs).trim() !== "" ? Number(holdMs) : pollHoldMs;
    const safeHold = Math.max(0, Math.min(30_000, Number.isFinite(rawHold) ? rawHold : pollHoldMs));
    if (safeHold === 0) {
      return Promise.resolve({ calls: [], host: updatedHost });
    }

    return new Promise((resolve) => {
      const waiter = {
        settled: false,
        timer: null,
        onAbort: null,
        resolve: (calls) => {
          if (waiter.settled) return;
          waiter.settled = true;
          clearTimeout(waiter.timer);
          if (signal && waiter.onAbort) signal.removeEventListener("abort", waiter.onAbort);
          const idx = ch.pollWaiters.indexOf(waiter);
          if (idx >= 0) ch.pollWaiters.splice(idx, 1);
          resolve({ calls: Array.isArray(calls) ? calls : [], host: bridgeStore.getHostById(cleanHostId) });
        },
      };
      waiter.timer = setTimeout(() => waiter.resolve([]), safeHold);
      waiter.timer.unref?.();
      if (signal) {
        waiter.onAbort = () => waiter.resolve([]);
        if (signal.aborted) {
          waiter.onAbort();
          return;
        }
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      ch.pollWaiters.push(waiter);
    });
  }

  /**
   * Receives and verifies an execution result posted by the Windows EXE (HTTP POST or WSS).
   */
  function submitHostResult(hostId, body = {}) {
    const cleanHostId = String(hostId || "").trim();
    const callId = String(body.call_id ?? body.callId ?? "").trim();
    if (!callId) {
      throw createGatewayError(400, "FORBIDDEN", "缺少 call_id");
    }

    // Touch host heartbeat on every result delivery
    bridgeStore.touchHostHeartbeat(cleanHostId);

    // Optional strict HMAC verification if client supplied signature headers/fields
    if (body.signature !== undefined || body.nonce !== undefined) {
      const hmacCheck = bridgeStore.verifyAndRecordHostHmac({
        hostId: cleanHostId,
        callId,
        timestamp: body.timestamp,
        nonce: body.nonce,
        action: body.action || "result",
        args: {
          status: String(body.status || "ok"),
          exit_code: body.exit_code ?? null,
        },
        signature: body.signature,
      });
      if (!hmacCheck.ok) {
        throw createGatewayError(401, "FORBIDDEN", `HMAC 验签失败: ${hmacCheck.reason}`);
      }
    }

    const dispatchId = String(body.dispatch_id ?? body.dispatchId ?? "").trim();
    let entry = dispatchId ? inFlightCalls.get(`${cleanHostId}:${dispatchId}`) : null;
    if (!entry) {
      // Backwards-compatible fallback lookup by (hostId, callId) for callers omitting dispatch_id
      for (const candidate of inFlightCalls.values()) {
        if (candidate.hostId === cleanHostId && candidate.callId === callId) {
          entry = candidate;
          break;
        }
      }
    }

    const outByteLimit = entry?.action === "fs_list_detail" ? MAX_FS_LIST_DETAIL_BYTES : MAX_OUTPUT_BYTES;
    const rawOut = truncateBridgeOutput(body.output ?? "", outByteLimit);
    const rawErr = truncateBridgeOutput(body.stderr ?? "", MAX_OUTPUT_BYTES);
    const reportedCwd = typeof body.cwd === "string" ? body.cwd.trim().slice(0, 500) : "";
    const normalized = {
      call_id: callId,
      status: ["ok", "error", "timeout", "denied"].includes(String(body.status || "").toLowerCase())
        ? String(body.status).toLowerCase()
        : "ok",
      exit_code: body.exit_code === null || body.exit_code === undefined ? null : Number(body.exit_code),
      duration_ms: Math.max(0, Math.round(Number(body.duration_ms ?? body.durationMs ?? 0) || 0)),
      truncated: Boolean(body.truncated || rawOut.truncated || rawErr.truncated),
      output: rawOut.text,
      stderr: rawErr.text,
      reason: String(body.reason ?? "").slice(0, 240),
      ...(reportedCwd ? { cwd: reportedCwd } : {}),
    };

    const completedKey = dispatchId ? `${cleanHostId}:${dispatchId}` : `${cleanHostId}:${callId}`;
    if (!entry) {
      // Idempotent acknowledgement if already completed earlier
      if (completedResults.has(completedKey) || completedResults.has(`${cleanHostId}:${callId}`)) {
        return { ok: true, accepted: true, duplicate: true };
      }
      return { ok: true, accepted: false, reason: "no_in_flight_call" };
    }
    if (entry.hostId !== cleanHostId) {
      throw createGatewayError(403, "FORBIDDEN", "禁止跨主机伪造回传结果");
    }

    if (!normalized.duration_ms) {
      normalized.duration_ms = Math.max(0, now() - entry.startedAt);
    }

    bridgeStore.recordAuditLog({
      callId,
      hostId: cleanHostId,
      tokenId: entry.tokenId,
      callerUserId: entry.callerUserId,
      localConvId: entry.localConvId,
      action: entry.action,
      status: normalized.status,
      exitCode: normalized.exit_code,
      durationMs: normalized.duration_ms,
      reason: normalized.reason,
    });

    completedResults.set(entry.trackingKey, normalized);
    completedResults.set(`${cleanHostId}:${callId}`, normalized);
    while (completedResults.size > 400) {
      const oldest = completedResults.keys().next().value;
      if (oldest) completedResults.delete(oldest);
    }

    entry.resolve(normalized);
    return { ok: true, accepted: true, duplicate: false };
  }

  // ==================== ZERO-DISK STREAMING RENDEZVOUS (DOWNLOAD & UPLOAD) ====================

  function assertHostOnlineForStream(host) {
    if (!host) {
      throw createGatewayError(404, "NOT_FOUND", "目标桥接主机不存在", { reason: "host_not_found" });
    }
    if (host.paused) {
      throw createGatewayError(403, "FORBIDDEN", "目标桥接主机已暂停接入", { reason: "host_paused" });
    }
    if (!host.online) {
      const ch = hostChannels.get(host.hostId);
      const hasLive = Boolean(ch && (ch.pollWaiters.length > 0 || (ch.wsSocket && !ch.wsSocket.destroyed)));
      if (!hasLive) {
        throw createGatewayError(503, "HOST_OFFLINE", "本地桥接主机当前离线", { reason: "host_offline" });
      }
    }
  }

  /**
   * Opens a zero-disk streaming download rendezvous (`GET /api/bridge/v1/file`):
   * dispatches `file_download_stream` to EXE, and pipes EXE's reverse POST body straight into `browserRes`.
   */
  async function openDownloadStream({
    hostId,
    tokenId = "",
    callerUserId = "",
    localConvId = "",
    rawPath = "",
    permissionMode = "",
    workspaceDir = "",
    workspaceRoot = "",
    inline = false,
    hasRangeHeader = false,
    browserRes,
    connectTimeoutMs = 30_000,
  } = {}) {
    if (!isMaster) {
      throw createGatewayError(400, "FORBIDDEN", "从节点不支持本地桥接文件流式转发");
    }
    const cleanHostId = String(hostId ?? "").trim();
    const host = bridgeStore.getHostById(cleanHostId);
    assertHostOnlineForStream(host);

    const effectivePerm = permissionMode || host.permissionMode || "workspace_standard";
    const sessionWs = getSessionWorkspace(cleanHostId, localConvId, tokenId);
    const effectiveRoot = String(workspaceRoot || "").trim() || String(workspaceDir || "").trim() || host.workspaceDir || "";
    const effectiveWs = String(workspaceDir || "").trim() || sessionWs || host.workspaceDir || "";

    const pathStr = String(rawPath ?? "").trim();
    if (!pathStr) {
      throw createGatewayError(400, "FORBIDDEN", "缺少目标文件路径 path", { reason: "missing_path" });
    }

    const pathCheck = validateBridgePath({
      rawPath: pathStr,
      cwd: effectiveWs,
      sandboxRoot: effectiveRoot,
      permissionMode: effectivePerm,
    });
    if (!pathCheck.ok) {
      bridgeStore.recordAuditLog({
        callId: "dl_denied",
        hostId: cleanHostId,
        tokenId,
        callerUserId,
        localConvId,
        action: "file_download_stream",
        status: "denied",
        durationMs: 0,
        reason: pathCheck.reason,
      });
      throw createGatewayError(403, "FORBIDDEN", pathCheck.error, { reason: pathCheck.reason });
    }

    const streamId = `st_dl_${crypto.randomBytes(12).toString("hex")}`;
    const callId = `dl_${crypto.randomBytes(6).toString("hex")}`;
    const dispatchId = `dsp_${crypto.randomBytes(8).toString("hex")}`;
    const startedAt = now();

    let resolveDone;
    let rejectDone;
    const donePromise = new Promise((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });

    const entry = {
      streamId,
      callId,
      hostId: cleanHostId,
      tokenId: String(tokenId || ""),
      callerUserId: String(callerUserId || ""),
      localConvId: String(localConvId || ""),
      inline: Boolean(inline),
      hasRangeHeader: Boolean(hasRangeHeader),
      browserRes,
      hostReq: null,
      startedAt,
      connected: false,
      settled: false,
      connectTimer: null,
      onResClose: null,
      cleanup() {
        clearTimeout(entry.connectTimer);
        if (entry.onResClose) {
          browserRes.off("close", entry.onResClose);
          entry.onResClose = null;
        }
        activeDownloadStreams.delete(streamId);
      },
      succeed(info = {}) {
        if (entry.settled) return;
        entry.settled = true;
        entry.cleanup();
        resolveDone(info);
      },
      fail(err) {
        if (entry.settled) return;
        entry.settled = true;
        entry.cleanup();
        try {
          entry.hostReq?.destroy?.();
        } catch {}
        rejectDone(err);
      },
    };

    entry.onResClose = () => {
      if (!browserRes.writableEnded && !entry.settled) {
        entry.fail(createGatewayError(499, "CLIENT_ABORTED", "浏览器已中断文件下载", { reason: "client_aborted" }));
      }
    };
    browserRes.once("close", entry.onResClose);

    entry.connectTimer = setTimeout(() => {
      bridgeStore.recordAuditLog({
        callId,
        hostId: cleanHostId,
        tokenId,
        callerUserId,
        localConvId,
        action: "file_download_stream",
        status: "timeout",
        durationMs: Math.max(0, now() - startedAt),
        reason: "stream_connect_timeout",
      });
      entry.fail(createGatewayError(504, "STREAM_TIMEOUT", "等待本机回传文件流超时", { reason: "stream_connect_timeout" }));
    }, Math.max(2000, Number(connectTimeoutMs) || 30_000));
    entry.connectTimer.unref?.();

    activeDownloadStreams.set(streamId, entry);

    const command = signOutgoingCommand(cleanHostId, {
      dispatchId,
      callId,
      tokenId: String(tokenId || ""),
      action: "file_download_stream",
      args: { stream_id: streamId, path: pathStr },
      permissionMode: effectivePerm,
      workspaceDir: effectiveWs,
      workspaceRoot: effectiveRoot,
    });

    try {
      await deliverCommandToHost(cleanHostId, command, { maxQueueWaitMs: Math.min(queueTimeoutMs, connectTimeoutMs) });
    } catch (err) {
      entry.fail(err);
    }

    return donePromise;
  }

  /**
   * Handles EXE outbound `POST /api/bridge/internal/stream-download/:streamId`:
   * pipes raw bytes straight into waiting browser response (ZERO disk writes on server).
   */
  async function handleHostDownloadStreamPush(streamId, hostId, hostReq, hostRes) {
    const cleanId = String(streamId || "").trim();
    const entry = activeDownloadStreams.get(cleanId);
    if (!entry || entry.hostId !== String(hostId || "").trim() || entry.connected || entry.settled) {
      hostReq.resume();
      return hostRes.status(404).json({ ok: false, code: "NOT_FOUND", error: "文件下载流会话不存在或已结束" });
    }

    entry.connected = true;
    clearTimeout(entry.connectTimer);
    entry.hostReq = hostReq;

    const errStatusHdr = Number(hostReq.headers["x-bridge-stream-status"] || 0);
    if (errStatusHdr >= 400 && errStatusHdr < 600) {
      const errBody = await readSmallStreamJson(hostReq);
      const reason = String(errBody?.reason || "file_stream_error");
      const message = String(errBody?.error || "本机拒绝或无法读取该文件");
      const dur = Math.max(0, now() - entry.startedAt);
      bridgeStore.recordAuditLog({
        callId: entry.callId,
        hostId: entry.hostId,
        tokenId: entry.tokenId,
        callerUserId: entry.callerUserId,
        localConvId: entry.localConvId,
        action: "file_download_stream",
        status: errStatusHdr === 403 ? "denied" : "error",
        durationMs: dur,
        reason,
      });
      if (!hostRes.writableEnded && !hostRes.destroyed) {
        hostRes.status(200).json({ ok: true, forwardedError: true });
      }
      entry.fail(
        createGatewayError(errStatusHdr, errStatusHdr === 403 ? "FORBIDDEN" : "NOT_FOUND", message, { reason })
      );
      return;
    }

    const fileName = decodeHeaderFilename(hostReq.headers["x-bridge-file-name"]);
    const mimeType = sanitizeMimeHeader(hostReq.headers["x-bridge-content-type"]);
    const rawSize = hostReq.headers["x-bridge-file-size"] ?? hostReq.headers["content-length"];
    const sizeNum = rawSize !== undefined && rawSize !== "" ? Number(rawSize) : NaN;

    const browserRes = entry.browserRes;
    if (browserRes.headersSent || browserRes.writableEnded || browserRes.destroyed) {
      hostReq.destroy();
      entry.fail(createGatewayError(499, "CLIENT_ABORTED", "浏览器连接已关闭", { reason: "client_aborted" }));
      return;
    }

    browserRes.status(200);
    browserRes.setHeader("Content-Type", mimeType);
    browserRes.setHeader("Content-Disposition", buildContentDisposition(fileName, entry.inline));
    browserRes.setHeader("Accept-Ranges", "none");
    browserRes.setHeader("X-Content-Type-Options", "nosniff");
    browserRes.setHeader("Cache-Control", "private, no-store, no-cache, must-revalidate, no-transform");
    browserRes.setHeader("Pragma", "no-cache");
    browserRes.setHeader("X-Accel-Buffering", "no");
    browserRes.setHeader(
      "Content-Security-Policy",
      "sandbox; default-src 'none'; img-src 'self' data: blob:; style-src 'unsafe-inline'"
    );
    // When CDN (e.g., Tencent EdgeOne Range Origin Pull) injects `Range: bytes=0-1048575` onto GET /v1/file,
    // sending Content-Length on a non-seekable 200 OK stream causes EdgeOne to abort attempt #1 (ERR_STREAM_PREMATURE_CLOSE)
    // and retry without Range; omitting Content-Length lets EdgeOne pass the chunked 200 OK stream cleanly on attempt #1.
    if (!entry.hasRangeHeader && Number.isInteger(sizeNum) && sizeNum >= 0) {
      browserRes.setHeader("Content-Length", String(sizeNum));
    }

    try {
      await pipeline(hostReq, browserRes);
      const dur = Math.max(0, now() - entry.startedAt);
      bridgeStore.recordAuditLog({
        callId: entry.callId,
        hostId: entry.hostId,
        tokenId: entry.tokenId,
        callerUserId: entry.callerUserId,
        localConvId: entry.localConvId,
        action: "file_download_stream",
        status: "ok",
        exitCode: 0,
        durationMs: dur,
      });
      if (!hostRes.writableEnded && !hostRes.destroyed) {
        hostRes.status(200).json({ ok: true, streamed: true });
      }
      entry.succeed({ streamed: true, fileName, mimeType });
    } catch (pipeErr) {
      const dur = Math.max(0, now() - entry.startedAt);
      bridgeStore.recordAuditLog({
        callId: entry.callId,
        hostId: entry.hostId,
        tokenId: entry.tokenId,
        callerUserId: entry.callerUserId,
        localConvId: entry.localConvId,
        action: "file_download_stream",
        status: "error",
        durationMs: dur,
        reason: String(pipeErr?.code || "stream_pipe_error"),
      });
      if (!hostRes.writableEnded && !hostRes.destroyed) {
        hostRes.status(499).json({ ok: false, code: "STREAM_ABORTED", error: String(pipeErr?.message || "流转发中断") });
      }
      entry.fail(pipeErr);
    }
  }

  /**
   * Opens a zero-disk streaming upload rendezvous (`POST /api/bridge/v1/upload`):
   * dispatches `file_upload_stream` to EXE, then pipes `sourceStream` directly into EXE's GET pull response.
   */
  async function openUploadStream({
    hostId,
    tokenId = "",
    callerUserId = "",
    localConvId = "",
    targetDir = ".",
    filename = "",
    sourceStream,
    contentLength = null,
    permissionMode = "",
    workspaceDir = "",
    workspaceRoot = "",
    browserRes = null,
    connectTimeoutMs = 30_000,
  } = {}) {
    if (!isMaster) {
      throw createGatewayError(400, "FORBIDDEN", "从节点不支持本地桥接文件上传");
    }
    const cleanHostId = String(hostId ?? "").trim();
    const host = bridgeStore.getHostById(cleanHostId);
    assertHostOnlineForStream(host);

    const effectivePerm = permissionMode || host.permissionMode || "workspace_standard";
    if (effectivePerm === "read_only") {
      bridgeStore.recordAuditLog({
        callId: "ul_denied",
        hostId: cleanHostId,
        tokenId,
        callerUserId,
        localConvId,
        action: "file_upload_stream",
        status: "denied",
        durationMs: 0,
        reason: "read_only_mode_denied",
      });
      throw createGatewayError(403, "FORBIDDEN", "只读模式（read_only）禁止上传或写入文件", {
        reason: "read_only_mode_denied",
      });
    }

    const nameCheck = sanitizeUploadFilename(filename);
    if (!nameCheck.ok) {
      throw createGatewayError(400, "FORBIDDEN", nameCheck.error, { reason: nameCheck.reason });
    }
    const cleanName = nameCheck.filename;

    const sessionWs = getSessionWorkspace(cleanHostId, localConvId, tokenId);
    const effectiveRoot = String(workspaceRoot || "").trim() || String(workspaceDir || "").trim() || host.workspaceDir || "";
    const effectiveWs = String(workspaceDir || "").trim() || sessionWs || host.workspaceDir || "";
    const cleanDir = String(targetDir ?? "").trim() || ".";

    const dirCheck = validateBridgePath({
      rawPath: cleanDir,
      cwd: effectiveWs,
      sandboxRoot: effectiveRoot,
      permissionMode: effectivePerm,
    });
    if (!dirCheck.ok) {
      bridgeStore.recordAuditLog({
        callId: "ul_denied",
        hostId: cleanHostId,
        tokenId,
        callerUserId,
        localConvId,
        action: "file_upload_stream",
        status: "denied",
        durationMs: 0,
        reason: dirCheck.reason,
      });
      throw createGatewayError(403, "FORBIDDEN", dirCheck.error, { reason: dirCheck.reason });
    }

    const isWinRoot = /^[A-Za-z]:[\\/]/.test(effectiveRoot) || /^\\\\/.test(effectiveRoot);
    const joinedTarget = isWinRoot
      ? path.win32.join(dirCheck.resolved || cleanDir, cleanName)
      : path.posix.join(dirCheck.resolved || cleanDir, cleanName);
    const targetCheck = validateBridgePath({
      rawPath: joinedTarget,
      cwd: effectiveWs,
      sandboxRoot: effectiveRoot,
      permissionMode: effectivePerm,
    });
    if (!targetCheck.ok) {
      bridgeStore.recordAuditLog({
        callId: "ul_denied",
        hostId: cleanHostId,
        tokenId,
        callerUserId,
        localConvId,
        action: "file_upload_stream",
        status: "denied",
        durationMs: 0,
        reason: targetCheck.reason,
      });
      throw createGatewayError(403, "FORBIDDEN", targetCheck.error, { reason: targetCheck.reason });
    }

    if (sourceStream?.errored) {
      throw sourceStream.errored;
    }
    if (sourceStream?.destroyed && !sourceStream.readableEnded) {
      throw createGatewayError(400, "STREAM_ABORTED", "上传数据流已提前终止", {
        reason: "source_stream_destroyed",
      });
    }

    const streamId = `st_ul_${crypto.randomBytes(12).toString("hex")}`;
    const callId = `ul_${crypto.randomBytes(6).toString("hex")}`;
    const dispatchId = `dsp_${crypto.randomBytes(8).toString("hex")}`;
    const startedAt = now();

    let resolveDone;
    let rejectDone;
    const donePromise = new Promise((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });

    const entry = {
      streamId,
      callId,
      hostId: cleanHostId,
      tokenId: String(tokenId || ""),
      callerUserId: String(callerUserId || ""),
      localConvId: String(localConvId || ""),
      filename: cleanName,
      sourceStream,
      contentLength:
        contentLength !== null &&
        contentLength !== undefined &&
        String(contentLength).trim() !== "" &&
        Number.isInteger(Number(contentLength)) &&
        Number(contentLength) >= 0
          ? Number(contentLength)
          : null,
      exeRes: null,
      startedAt,
      pulled: false,
      settled: false,
      connectTimer: null,
      completeTimer: null,
      onResClose: null,
      onSourceError: null,
      cleanup() {
        clearTimeout(entry.connectTimer);
        clearTimeout(entry.completeTimer);
        if (browserRes && entry.onResClose) {
          browserRes.off("close", entry.onResClose);
          entry.onResClose = null;
        }
        if (sourceStream && entry.onSourceError) {
          sourceStream.off?.("error", entry.onSourceError);
          entry.onSourceError = null;
        }
        activeUploadStreams.delete(streamId);
      },
      succeed(result) {
        if (entry.settled) return;
        entry.settled = true;
        entry.cleanup();
        resolveDone(result);
      },
      fail(err) {
        if (entry.settled) return;
        entry.settled = true;
        entry.cleanup();
        try {
          entry.exeRes?.destroy?.();
        } catch {}
        try {
          if (sourceStream && !sourceStream.destroyed) {
            if (sourceStream.socket) {
              // Never destroy IncomingMessage socket before Express writes the 403/500 JSON error response!
              sourceStream.resume?.();
            } else {
              sourceStream.destroy();
            }
          }
        } catch {}
        rejectDone(err);
      },
    };

    if (browserRes) {
      entry.onResClose = () => {
        if (!browserRes.writableEnded && !entry.settled) {
          entry.fail(createGatewayError(499, "CLIENT_ABORTED", "浏览器已中断文件上传", { reason: "client_aborted" }));
        }
      };
      browserRes.once("close", entry.onResClose);
    }

    if (sourceStream && typeof sourceStream.on === "function") {
      entry.onSourceError = (streamErr) => {
        if (!entry.settled) {
          entry.fail(
            streamErr && Number.isInteger(streamErr.status)
              ? streamErr
              : createGatewayError(400, "STREAM_ABORTED", String(streamErr?.message || "上传数据流异常中断"), {
                  reason: String(streamErr?.code || "source_stream_error"),
                })
          );
        }
      };
      sourceStream.on("error", entry.onSourceError);
    }

    entry.connectTimer = setTimeout(() => {
      bridgeStore.recordAuditLog({
        callId,
        hostId: cleanHostId,
        tokenId,
        callerUserId,
        localConvId,
        action: "file_upload_stream",
        status: "timeout",
        durationMs: Math.max(0, now() - startedAt),
        reason: "stream_connect_timeout",
      });
      entry.fail(createGatewayError(504, "STREAM_TIMEOUT", "等待本机拉取上传文件流超时", { reason: "stream_connect_timeout" }));
    }, Math.max(2000, Number(connectTimeoutMs) || 30_000));
    entry.connectTimer.unref?.();

    activeUploadStreams.set(streamId, entry);

    const command = signOutgoingCommand(cleanHostId, {
      dispatchId,
      callId,
      tokenId: String(tokenId || ""),
      action: "file_upload_stream",
      args: { stream_id: streamId, dir: cleanDir, filename: cleanName },
      permissionMode: effectivePerm,
      workspaceDir: effectiveWs,
      workspaceRoot: effectiveRoot,
    });

    try {
      await deliverCommandToHost(cleanHostId, command, { maxQueueWaitMs: Math.min(queueTimeoutMs, connectTimeoutMs) });
    } catch (err) {
      entry.fail(err);
    }

    return donePromise;
  }

  /**
   * Handles EXE outbound `GET /api/bridge/internal/stream-upload/:streamId`:
   * pipes browser's upload stream straight into EXE response (ZERO disk writes on server).
   */
  async function handleHostUploadStreamPull(streamId, hostId, _hostReq, hostRes) {
    const cleanId = String(streamId || "").trim();
    const entry = activeUploadStreams.get(cleanId);
    if (!entry || entry.hostId !== String(hostId || "").trim() || entry.pulled || entry.settled) {
      return hostRes.status(404).json({ ok: false, code: "NOT_FOUND", error: "上传流会话不存在或已结束" });
    }

    entry.pulled = true;
    clearTimeout(entry.connectTimer);
    entry.exeRes = hostRes;

    hostRes.status(200);
    hostRes.setHeader("Content-Type", "application/octet-stream");
    hostRes.setHeader("Accept-Ranges", "none");
    hostRes.setHeader("Cache-Control", "private, no-store, no-cache, must-revalidate, no-transform");
    hostRes.setHeader("Pragma", "no-cache");
    hostRes.setHeader("X-Accel-Buffering", "no");
    // Always stream chunked (omit Content-Length) so CDNs like Tencent EdgeOne that inject `Range: bytes=0-1048575`
    // on legacy EXE GET pulls NEVER discard the single-use stream and retry GET #2 into a 404!

    try {
      await pipeline(entry.sourceStream, hostRes);
      if (!entry.settled) {
        entry.completeTimer = setTimeout(() => {
          entry.fail(createGatewayError(504, "STREAM_TIMEOUT", "等待本机确认文件落盘超时", { reason: "upload_complete_timeout" }));
        }, 30_000);
        entry.completeTimer.unref?.();
      }
    } catch (pipeErr) {
      if (!entry.settled) {
        entry.fail(
          createGatewayError(502, "STREAM_ABORTED", `上传流转发中断: ${pipeErr?.message || "pipe error"}`, {
            reason: String(pipeErr?.code || "upload_pipe_error"),
          })
        );
      }
    }
  }

  /**
   * Handles EXE outbound `POST /api/bridge/internal/stream-upload/:streamId/complete`:
   * settles the waiting browser `POST /api/bridge/v1/upload` response.
   */
  function completeHostUploadStream(streamId, hostId, body = {}) {
    const cleanId = String(streamId || "").trim();
    const entry = activeUploadStreams.get(cleanId);
    if (!entry || entry.hostId !== String(hostId || "").trim()) {
      return { ok: true, accepted: false };
    }
    const status = String(body.status || "error").toLowerCase();
    const dur = Math.max(0, now() - entry.startedAt);
    const reason = String(body.reason || "");

    bridgeStore.recordAuditLog({
      callId: entry.callId,
      hostId: entry.hostId,
      tokenId: entry.tokenId,
      callerUserId: entry.callerUserId,
      localConvId: entry.localConvId,
      action: "file_upload_stream",
      status: status === "ok" ? "ok" : status === "denied" ? "denied" : "error",
      exitCode: status === "ok" ? 0 : 1,
      durationMs: dur,
      reason,
    });

    if (status === "ok") {
      entry.succeed({
        ok: true,
        path: String(body.path || ""),
        filename: String(body.filename || entry.filename),
        bytes: Math.max(0, Number(body.bytes || 0)),
        durationMs: dur,
      });
    } else {
      const httpStatus = status === "denied" ? 403 : 500;
      const errCode = status === "denied" ? "FORBIDDEN" : "UPLOAD_FAILED";
      const errMsg = String(body.error || reason || "本机写入上传文件失败");
      entry.fail(createGatewayError(httpStatus, errCode, errMsg, { reason: reason || "upload_failed" }));
    }
    return { ok: true, accepted: true };
  }

  /**
   * Optional RFC 6455 Reverse WebSocket upgrade handler on `/api/bridge/ws`.
   * If WSS cannot connect through a proxy/CDN, EXE falls back automatically to HTTP Long-Polling.
   */
  function handleWebSocketUpgrade(req, socket) {
    if (!isMaster) {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const hostId = String(req.headers["x-bridge-host-id"] || "").trim();
    const hostSecret = String(req.headers["x-bridge-host-secret"] || "").trim();
    const wsKey = String(req.headers["sec-websocket-key"] || "").trim();

    const verified = bridgeStore.verifyHostSecret(hostId, hostSecret);
    if (!verified || !wsKey) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const acceptKey = crypto.createHash("sha1").update(wsKey + WS_GUID).digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${acceptKey}`,
        "",
        "",
      ].join("\r\n")
    );

    const ch = getOrCreateChannel(hostId);
    if (ch.wsSocket && ch.wsSocket !== socket) {
      try {
        ch.wsSocket.destroy();
      } catch {}
    }
    ch.wsSocket = socket;
    bridgeStore.touchHostHeartbeat(hostId, { transportMode: "wss" });

    // Immediately flush any queued FIFO commands to the newly connected WSS channel (re-checking pause/revocation!)
    while (ch.pendingQueue.length > 0 && !socket.destroyed && socket.writable) {
      const item = ch.pendingQueue.shift();
      if (item && !item.settled) {
        const validCheck = isQueuedCommandStillValid(hostId, item.command);
        if (!validCheck.ok) {
          item.settled = true;
          clearTimeout(item.timer);
          item.onCancelled?.(validCheck.reason);
          continue;
        }
        try {
          socket.write(encodeWsTextFrame(JSON.stringify({ type: "command", command: item.command })));
          item.onDelivered("wss");
        } catch {
          ch.pendingQueue.unshift(item);
          break;
        }
      }
    }

    const MAX_WS_RECV_BYTES = 2 * 1024 * 1024;
    let recvBuf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      if (recvBuf.length + chunk.length > MAX_WS_RECV_BYTES) {
        socket.destroy();
        return;
      }
      recvBuf = Buffer.concat([recvBuf, chunk]);
      const { frames, remaining } = decodeWsFrames(recvBuf);
      recvBuf = remaining;
      for (const frame of frames) {
        if (frame.opcode === 0x08) {
          socket.destroy();
          return;
        }
        if (frame.opcode === 0x09) {
          try {
            socket.write(encodeWsPongFrame(frame.payload));
          } catch {}
          bridgeStore.touchHostHeartbeat(hostId, { transportMode: "wss" });
          continue;
        }
        if (frame.opcode === 0x01) {
          try {
            const msg = JSON.parse(frame.payload.toString("utf8"));
            if (msg?.type === "heartbeat") {
              const updated = bridgeStore.touchHostHeartbeat(hostId, {
                deviceName: msg.deviceName,
                osVersion: msg.osVersion,
                workspaceDir: msg.workspaceDir,
                transportMode: "wss",
              });
              socket.write(encodeWsTextFrame(JSON.stringify({ type: "heartbeat_ack", host: updated })));
            } else if (msg?.type === "result") {
              submitHostResult(hostId, msg.payload || msg);
            }
          } catch {}
        }
      }
    });

    const onClose = () => {
      if (ch.wsSocket === socket) {
        ch.wsSocket = null;
      }
    };
    socket.on("close", onClose);
    socket.on("error", onClose);
  }

  function getStats() {
    let queuedCount = 0;
    let activePollers = 0;
    let activeWss = 0;
    for (const ch of hostChannels.values()) {
      queuedCount += ch.pendingQueue.length;
      activePollers += ch.pollWaiters.length;
      if (ch.wsSocket && !ch.wsSocket.destroyed) activeWss += 1;
    }
    return {
      isMaster,
      queuedCount,
      activePollers,
      activeWss,
      inFlightCount: inFlightCalls.size,
      offlineThresholdMs: HOST_OFFLINE_THRESHOLD_MS,
    };
  }

  // Periodic 35s offline host sweep (Master only)
  let sweepTimer = null;
  if (isMaster && offlineSweepIntervalMs > 0) {
    sweepTimer = setInterval(() => {
      try {
        bridgeStore.sweepOfflineHosts();
      } catch {}
    }, Math.max(1000, Number(offlineSweepIntervalMs) || 5_000));
    sweepTimer.unref?.();
  }

  function dispose() {
    if (sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
    for (const ch of hostChannels.values()) {
      for (const w of ch.pollWaiters.splice(0)) {
        w.resolve([]);
      }
      for (const item of ch.pendingQueue.splice(0)) {
        clearTimeout(item.timer);
      }
      if (ch.wsSocket) {
        try {
          ch.wsSocket.destroy();
        } catch {}
        ch.wsSocket = null;
      }
    }
    for (const entry of inFlightCalls.values()) {
      clearTimeout(entry.timer);
    }
    cancelStreamsMatching(() => true, "gateway_disposed");
    inFlightCalls.clear();
    inFlightByConv.clear();
    drainWaitersByConv.clear();
  }

  return {
    isMaster,
    dispatchCall,
    pollCommandsForHost,
    submitHostResult,
    openDownloadStream,
    handleHostDownloadStreamPush,
    openUploadStream,
    handleHostUploadStreamPull,
    completeHostUploadStream,
    handleWebSocketUpgrade,
    hasInFlightCallsForConv,
    waitForInFlightDrain,
    cancelPendingForHost,
    disconnectHost,
    cancelCallsForToken,
    getSessionWorkspace,
    setSessionWorkspace,
    getStats,
    dispose,
  };
}
