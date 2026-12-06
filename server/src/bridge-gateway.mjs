import crypto from "node:crypto";
import {
  BRIDGE_ACTIONS,
  READ_ONLY_BRIDGE_ACTIONS,
  HOST_OFFLINE_THRESHOLD_MS,
  computeBridgeHmacSignature,
} from "./bridge-store.mjs";

export const DEFAULT_POLL_HOLD_MS = 10_000;
export const DEFAULT_QUEUE_TIMEOUT_MS = 30_000;
export const DEFAULT_EXEC_TIMEOUT_MS = 75_000;
export const MAX_OUTPUT_BYTES = 16 * 1024; // 16KB output truncation rule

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
    if (cleanAction === "set_workspace" && finalResult?.status === "ok" && finalResult?.output) {
      try {
        const parsed = JSON.parse(finalResult.output);
        if (parsed && typeof parsed.workspace_dir === "string" && parsed.workspace_dir.trim()) {
          setSessionWorkspace(cleanHostId, parsed.workspace_dir.trim(), localConvId, tokenId);
        }
      } catch {}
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

    const rawOut = truncateBridgeOutput(body.output ?? "", MAX_OUTPUT_BYTES);
    const rawErr = truncateBridgeOutput(body.stderr ?? "", MAX_OUTPUT_BYTES);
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
    };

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
    inFlightCalls.clear();
    inFlightByConv.clear();
    drainWaitersByConv.clear();
  }

  return {
    isMaster,
    dispatchCall,
    pollCommandsForHost,
    submitHostResult,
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
