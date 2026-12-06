import crypto from "node:crypto";
import dns from "node:dns";
import net from "node:net";
import express from "express";
import {
  DEFAULT_TMP_TOKEN_TTL_MS,
  MAX_TMP_TOKEN_TTL_MS,
  HOST_OFFLINE_THRESHOLD_MS,
} from "./bridge-store.mjs";
import { renderLocalBridgeInitPrompt } from "./bridge-protocol.mjs";

export const BRIDGE_HOST_ID_HEADER = "x-bridge-host-id";
export const BRIDGE_HOST_SECRET_HEADER = "x-bridge-host-secret";

function sendBridgeError(res, err, fallbackStatus = 400, fallbackCode = "FORBIDDEN") {
  const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : fallbackStatus;
  const code = typeof err?.code === "string" && err.code ? err.code : fallbackCode;
  res.status(status).json({
    ok: false,
    code,
    error: String(err?.message || "本地桥接请求失败"),
  });
}

export function createBridgeRouter({
  bridgeStore,
  bridgeGateway,
  requireAuth,
  nodeType = "master",
} = {}) {
  const router = express.Router();
  const isMaster = String(nodeType || "master").trim().toLowerCase() === "master";

  const sub = express.Router();
  sub.use((req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store, no-cache, must-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (!isMaster) {
      return res.status(400).json({
        ok: false,
        code: "FORBIDDEN",
        error: "集群模式下 /api/bridge/* 桥接网关统一收口至 Master 节点处理，Slave 节点不承载桥接状态",
      });
    }
    return next();
  });

  sub.use(express.json({ limit: "2mb" }));

  // Middleware: authenticates Windows EXE host requests via X-Bridge-Host-Id + X-Bridge-Host-Secret
  function requireHostSecret(req, res, next) {
    const hostId = String(req.headers[BRIDGE_HOST_ID_HEADER] || req.query?.host_id || req.body?.host_id || "").trim();
    const secret = String(req.headers[BRIDGE_HOST_SECRET_HEADER] || req.body?.host_secret || "").trim();
    const verified = bridgeStore.verifyHostSecret(hostId, secret);
    if (!verified) {
      return res.status(401).json({
        ok: false,
        code: "FORBIDDEN",
        error: "主机根密钥校验失败，请重新绑定或轮换密钥",
      });
    }
    req.bridgeHost = verified.host;
    req.bridgeHostId = verified.host.hostId;
    next();
  }

  // ==================== WINDOWS EXE HOST CHANNEL ENDPOINTS ====================

  // 1. Primary Transport: HTTP Long-Polling (10s CDN-safe hold; POST primary so CDNs like EdgeOne/CF NEVER retry/prefetch/cache!)
  const handleHostPoll = async (req, res) => {
    res.setHeader("X-Accel-Buffering", "no");
    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.once("close", onClose);
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const rawHold = body.hold_ms ?? body.holdMs ?? req.query?.hold_ms;
      const rawMax = body.max ?? body.maxItems ?? req.query?.max;
      const holdMs = rawHold !== undefined && rawHold !== "" ? Number(rawHold) : undefined;
      const maxItems = rawMax !== undefined && rawMax !== "" ? Number(rawMax) : 4;
      const deviceName = body.device_name ?? body.deviceName ?? req.query?.device_name;
      const osVersion = body.os_version ?? body.osVersion ?? req.query?.os_version;
      const workspaceDir = body.workspace_dir ?? body.workspaceDir ?? req.query?.workspace_dir;
      const { calls, host } = await bridgeGateway.pollCommandsForHost(req.bridgeHostId, {
        holdMs,
        maxItems,
        signal: controller.signal,
        meta: {
          deviceName: deviceName ? String(deviceName) : undefined,
          osVersion: osVersion ? String(osVersion) : undefined,
          workspaceDir: workspaceDir ? String(workspaceDir) : undefined,
          transportMode: "http_poll",
        },
      });
      if (!res.writableEnded && !res.destroyed) {
        res.json({
          ok: true,
          calls,
          host,
          serverTime: Date.now(),
        });
      }
    } catch (err) {
      if (!res.writableEnded && !res.destroyed) {
        sendBridgeError(res, err, 500, "UPSTREAM_BUSY");
      }
    } finally {
      res.off("close", onClose);
    }
  };
  sub.post("/poll", requireHostSecret, handleHostPoll);
  sub.get("/poll", requireHostSecret, handleHostPoll);

  // 2. Host Execution Result Submission (HMAC-SHA256 + ±30s timestamp + anti-replay nonce)
  sub.post("/result", requireHostSecret, (req, res) => {
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const out = bridgeGateway.submitHostResult(req.bridgeHostId, {
        ...body,
        timestamp: body.timestamp ?? req.headers["x-bridge-timestamp"],
        nonce: body.nonce ?? req.headers["x-bridge-nonce"],
        signature: body.signature ?? req.headers["x-bridge-signature"],
      });
      res.json(out);
    } catch (err) {
      sendBridgeError(res, err, 400, "FORBIDDEN");
    }
  });

  // 3. Host Heartbeat (keeps status online within 35s threshold & syncs live config)
  sub.post("/heartbeat", requireHostSecret, (req, res) => {
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const host = bridgeStore.touchHostHeartbeat(req.bridgeHostId, {
        deviceName: body.deviceName ?? body.device_name,
        osVersion: body.osVersion ?? body.os_version,
        workspaceDir: body.workspaceDir ?? body.workspace_dir,
        transportMode: body.transportMode ?? body.transport_mode,
      });
      res.json({ ok: true, host, serverTime: Date.now() });
    } catch (err) {
      sendBridgeError(res, err, 400, "FORBIDDEN");
    }
  });

  // 4. Host Tray One-Click Pause / Resume Toggle (authenticated directly by Host Secret)
  sub.post("/host/pause", requireHostSecret, (req, res) => {
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const nextPaused = Boolean(body.paused);
      const host = bridgeStore.updateHostConfig(
        req.bridgeHostId,
        req.bridgeHost.ownerUserId,
        { paused: nextPaused },
        { fromHostSecret: true }
      );
      if (nextPaused) {
        bridgeGateway.cancelPendingForHost?.(req.bridgeHostId, "host_paused");
      }
      res.json({ ok: true, host });
    } catch (err) {
      sendBridgeError(res, err, 400, "FORBIDDEN");
    }
  });

  // 5. Host Desktop Config Sync (syncs permissionMode / workspaceDir / deviceName edited in Windows EXE)
  sub.post("/host/sync-config", requireHostSecret, (req, res) => {
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const host = bridgeStore.updateHostConfig(
        req.bridgeHostId,
        req.bridgeHost.ownerUserId,
        {
          deviceName: body.deviceName ?? body.device_name,
          osVersion: body.osVersion ?? body.os_version,
          workspaceDir: body.workspaceDir ?? body.workspace_dir,
          permissionMode: body.permissionMode ?? body.permission_mode,
          transportMode: body.transportMode ?? body.transport_mode,
        },
        { fromHostSecret: true }
      );
      res.json({ ok: true, host });
    } catch (err) {
      sendBridgeError(res, err, 400, "FORBIDDEN");
    }
  });

  // ==================== USER / WEB & DESKTOP MANAGEMENT ENDPOINTS ====================

  sub.get("/hosts", requireAuth, (req, res) => {
    try {
      bridgeStore.sweepOfflineHosts();
      const showAll = req.user.role === "admin" && (req.query?.all === "1" || req.query?.all === "true");
      const hosts = bridgeStore.listHostsForUser(req.user.id, {
        isAdmin: req.user.role === "admin",
        all: showAll,
      });
      res.json({
        ok: true,
        hosts,
        offlineThresholdMs: HOST_OFFLINE_THRESHOLD_MS,
        maxTmpTokenTtlMs: MAX_TMP_TOKEN_TTL_MS,
        gatewayStats: bridgeGateway.getStats(),
      });
    } catch (err) {
      sendBridgeError(res, err, 500, "UPSTREAM_BUSY");
    }
  });

  sub.post("/hosts/bind", requireAuth, (req, res) => {
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const bound = bridgeStore.registerOrBindHost({
        ownerUserId: req.user.id,
        hostId: body.hostId ?? body.host_id ?? "",
        deviceName: body.deviceName ?? body.device_name ?? "",
        osVersion: body.osVersion ?? body.os_version ?? "",
        workspaceDir: body.workspaceDir ?? body.workspace_dir ?? "",
        permissionMode: body.permissionMode ?? body.permission_mode ?? "workspace_standard",
        accessScope: body.accessScope ?? body.access_scope ?? "owner_only",
        transportMode: body.transportMode ?? body.transport_mode ?? "http_poll",
      });
      res.status(201).json({
        ok: true,
        host: bound.host,
        hostSecret: bound.hostSecret,
        hostSecretSalt: bound.hostSecretSalt,
      });
    } catch (err) {
      sendBridgeError(res, err, 400, "FORBIDDEN");
    }
  });

  sub.patch("/hosts/:hostId", requireAuth, (req, res) => {
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const host = bridgeStore.updateHostConfig(
        req.params.hostId,
        req.user.id,
        {
          deviceName: body.deviceName ?? body.device_name,
          osVersion: body.osVersion ?? body.os_version,
          workspaceDir: body.workspaceDir ?? body.workspace_dir,
          permissionMode: body.permissionMode ?? body.permission_mode,
          accessScope: body.accessScope ?? body.access_scope,
          paused: body.paused,
          transportMode: body.transportMode ?? body.transport_mode,
        },
        { isAdmin: req.user.role === "admin" }
      );
      if (body.paused === true) {
        bridgeGateway.cancelPendingForHost?.(req.params.hostId, "host_paused");
      }
      res.json({ ok: true, host });
    } catch (err) {
      sendBridgeError(res, err, 400, "FORBIDDEN");
    }
  });

  sub.post("/hosts/:hostId/rotate-secret", requireAuth, (req, res) => {
    try {
      const rotated = bridgeStore.rotateHostSecret(req.params.hostId, req.user.id, {
        isAdmin: req.user.role === "admin",
      });
      // Immediately terminate active WS/pollers & fail stale commands signed with the old key!
      bridgeGateway.disconnectHost?.(req.params.hostId, "host_secret_rotated");
      res.json({
        ok: true,
        host: rotated.host,
        hostSecret: rotated.hostSecret,
        hostSecretSalt: rotated.hostSecretSalt,
      });
    } catch (err) {
      sendBridgeError(res, err, 400, "FORBIDDEN");
    }
  });

  sub.delete("/hosts/:hostId", requireAuth, (req, res) => {
    try {
      const out = bridgeStore.deleteHost(req.params.hostId, req.user.id, {
        isAdmin: req.user.role === "admin",
      });
      bridgeGateway.disconnectHost?.(req.params.hostId, "host_deleted");
      res.json(out);
    } catch (err) {
      sendBridgeError(res, err, 400, "FORBIDDEN");
    }
  });

  sub.get("/hosts/:hostId/tokens", requireAuth, (req, res) => {
    try {
      const tokens = bridgeStore.listTokensForHost(req.params.hostId, req.user.id, {
        isAdmin: req.user.role === "admin",
      });
      res.json({ ok: true, tokens });
    } catch (err) {
      sendBridgeError(res, err, 400, "FORBIDDEN");
    }
  });

  function resolveRequestedTtlMs(body = {}) {
    if (body.ttlMs !== undefined && body.ttlMs !== null && String(body.ttlMs).trim() !== "") {
      return Number(body.ttlMs);
    }
    const ttlHours = body.ttlHours ?? body.ttl_hours;
    if (ttlHours !== undefined && ttlHours !== null && String(ttlHours).trim() !== "") {
      return Number(ttlHours) * 3600 * 1000;
    }
    const ttlSeconds = body.ttlSeconds ?? body.ttl_seconds;
    if (ttlSeconds !== undefined && ttlSeconds !== null && String(ttlSeconds).trim() !== "") {
      return Number(ttlSeconds) * 1000;
    }
    return DEFAULT_TMP_TOKEN_TTL_MS;
  }

  const dnsIpCache = new Map(); // hostname -> { ip, ts }

  async function resolvePublicEndpointInfo(req, body = {}) {
    const normalizeOrigin = (raw) => {
      const s = String(raw ?? "").trim();
      if (!s) return "";
      try {
        const u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
        if (u.protocol !== "http:" && u.protocol !== "https:") return "";
        return u.origin.replace(/\/+$/, "");
      } catch {
        return "";
      }
    };

    const fwdProto = String(req.headers?.["x-forwarded-proto"] || "").split(",")[0].trim();
    const fwdHost = String(req.headers?.["x-forwarded-host"] || "").split(",")[0].trim();
    const reqHost = String(req.headers?.host || "").trim();
    const reqProto = fwdProto || req.protocol || "http";

    const serverUrl =
      normalizeOrigin(body.serverUrl ?? body.server_url) ||
      normalizeOrigin(req.headers?.origin) ||
      (fwdHost ? normalizeOrigin(`${reqProto}://${fwdHost}`) : "") ||
      (reqHost ? normalizeOrigin(`${reqProto}://${reqHost}`) : "") ||
      normalizeOrigin(process.env.PUBLIC_BASE_URL || "");

    let publicIp = String(process.env.PUBLIC_IP || "").trim();
    if (!publicIp && serverUrl) {
      try {
        const hostname = new URL(serverUrl).hostname.replace(/^\[|\]$/g, "");
        if (net.isIP(hostname)) {
          publicIp = hostname;
        } else if (hostname && hostname !== "localhost") {
          const cached = dnsIpCache.get(hostname);
          if (cached && Date.now() - cached.ts < 5 * 60_000) {
            publicIp = cached.ip;
          } else {
            const looked = await Promise.race([
              dns.promises.lookup(hostname, { family: 4 }).catch(() => dns.promises.lookup(hostname)),
              new Promise((r) => setTimeout(() => r(null), 1200)),
            ]);
            if (looked?.address) {
              publicIp = looked.address;
              dnsIpCache.set(hostname, { ip: publicIp, ts: Date.now() });
            }
          }
        }
      } catch {}
    }

    return { serverUrl, publicIp };
  }

  sub.post("/hosts/:hostId/tokens", requireAuth, async (req, res) => {
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const tokenType = String(body.tokenType ?? body.token_type ?? "tmp").trim().toLowerCase();
      const ttlMs = resolveRequestedTtlMs(body);
      const created = bridgeStore.createAccessToken({
        hostId: req.params.hostId,
        ownerUserId: req.user.id,
        tokenType,
        label: body.label ?? "",
        ttlMs,
        expiresAt: body.expiresAt ?? body.expires_at ?? null,
        permissionModeOverride: body.permissionModeOverride ?? body.permission_mode_override ?? null,
        accessScopeOverride: body.accessScopeOverride ?? body.access_scope_override ?? null,
        workspaceDir: body.workspaceDir ?? body.workspace_dir ?? "",
        isAdmin: req.user.role === "admin",
      });
      const sessionId = String(body.bridgeSessionId ?? body.sessionId ?? "").trim() || `br_${crypto.randomBytes(6).toString("hex")}`;
      const effectivePerm = created.token.permissionModeOverride || created.host.permissionMode;
      const effectiveWorkspace = created.token.workspaceDir || created.host.workspaceDir || "";
      const { serverUrl, publicIp } = await resolvePublicEndpointInfo(req, body);
      const initPrompt = renderLocalBridgeInitPrompt({
        serverUrl,
        publicIp,
        deviceName: created.host.deviceName,
        hostId: created.host.hostId,
        bridgeSessionId: sessionId,
        bridgeToken: created.plaintextToken,
        tokenType: created.token.tokenType,
        tokenExpiresAt: created.token.expiresAt,
        transportMode: created.host.transportMode,
        osVersion: created.host.osVersion || "Windows 11",
        permissionMode: effectivePerm,
        workspaceDir: effectiveWorkspace,
      });

      res.status(201).json({
        ok: true,
        token: created.token,
        serverUrl,
        publicIp,
        effectiveWorkspaceDir: effectiveWorkspace,
        plaintextToken: created.plaintextToken, // ONE-TIME display only!
        bridgeSessionId: sessionId,
        initPrompt,
        oneTimeNotice:
          tokenType === "perm"
            ? "关闭后无法再次查看明文或重新生成含此令牌的提示词，如需更换请删除重建"
            : "临时访问令牌已生成，到期后自动失效",
      });
    } catch (err) {
      sendBridgeError(res, err, 400, "FORBIDDEN");
    }
  });

  sub.post("/hosts/:hostId/quick-prompt", requireAuth, async (req, res) => {
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const ttlMs = resolveRequestedTtlMs(body);
      const created = bridgeStore.createAccessToken({
        hostId: req.params.hostId,
        ownerUserId: req.user.id,
        tokenType: "tmp",
        label: String(body.label || "一键连接临时令牌").slice(0, 80),
        ttlMs,
        workspaceDir: body.workspaceDir ?? body.workspace_dir ?? "",
        isAdmin: req.user.role === "admin",
      });
      const sessionId = String(body.bridgeSessionId ?? body.sessionId ?? "").trim() || `br_${crypto.randomBytes(6).toString("hex")}`;
      const effectiveWorkspace = created.token.workspaceDir || created.host.workspaceDir || "";
      const { serverUrl, publicIp } = await resolvePublicEndpointInfo(req, body);
      const initPrompt = renderLocalBridgeInitPrompt({
        serverUrl,
        publicIp,
        deviceName: created.host.deviceName,
        hostId: created.host.hostId,
        bridgeSessionId: sessionId,
        bridgeToken: created.plaintextToken,
        tokenType: "tmp",
        tokenExpiresAt: created.token.expiresAt,
        transportMode: created.host.transportMode,
        osVersion: created.host.osVersion || "Windows 11",
        permissionMode: created.host.permissionMode,
        workspaceDir: effectiveWorkspace,
      });
      res.status(201).json({
        ok: true,
        token: created.token,
        serverUrl,
        publicIp,
        effectiveWorkspaceDir: effectiveWorkspace,
        plaintextToken: created.plaintextToken,
        bridgeSessionId: sessionId,
        initPrompt,
      });
    } catch (err) {
      sendBridgeError(res, err, 400, "FORBIDDEN");
    }
  });

  sub.delete("/tokens/:tokenId", requireAuth, (req, res) => {
    try {
      // Hard-delete by default so deleted keys are purged cleanly from SQLite & list (pass ?hard=0 only if soft-revoke explicitly needed)
      const hardDelete = req.query?.hard !== "0" && req.query?.hard !== "false";
      const out = bridgeStore.revokeToken(req.params.tokenId, req.user.id, {
        isAdmin: req.user.role === "admin",
        hardDelete,
      });
      bridgeGateway.cancelCallsForToken?.(req.params.tokenId, "token_revoked");
      res.json(out);
    } catch (err) {
      sendBridgeError(res, err, 400, "FORBIDDEN");
    }
  });

  sub.get("/hosts/:hostId/audit", requireAuth, (req, res) => {
    try {
      const logs = bridgeStore.listAuditLogs(req.params.hostId, req.user.id, {
        limit: Number(req.query?.limit || 50),
        isAdmin: req.user.role === "admin",
      });
      res.json({ ok: true, logs });
    } catch (err) {
      sendBridgeError(res, err, 400, "FORBIDDEN");
    }
  });

  sub.post("/hosts/:hostId/dispatch", requireAuth, async (req, res) => {
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const host = bridgeStore.getHostById(req.params.hostId);
      if (!host) {
        return res.status(404).json({ ok: false, code: "NOT_FOUND", error: "桥接主机不存在" });
      }
      const isOwnerOrAdmin = req.user.role === "admin" || host.ownerUserId === req.user.id;
      let tokenId = "";
      let effectivePermissionMode = host.permissionMode;
      let effectiveWorkspaceDir = host.workspaceDir || "";

      if (!isOwnerOrAdmin) {
        // Cross-account callers MUST present a verified active g2g_tmp_ / g2g_perm_ token!
        const presentedToken = String(body.token || req.headers["x-bridge-token"] || "").trim();
        if (!presentedToken) {
          return res.status(403).json({
            ok: false,
            code: "FORBIDDEN",
            error: "跨账号调用本机桥接必须提供有效的访问令牌（g2g_tmp_ / g2g_perm_）",
          });
        }
        const auth = bridgeStore.verifyAccessToken(presentedToken, { callerUserId: req.user.id });
        if (!auth.ok || auth.host?.hostId !== host.hostId) {
          return res.status(403).json({
            ok: false,
            code: "FORBIDDEN",
            error: `访问令牌校验失败: ${auth.reason || "host_mismatch"}`,
          });
        }
        tokenId = auth.token.tokenId;
        effectivePermissionMode = auth.effectivePermissionMode;
        effectiveWorkspaceDir = auth.effectiveWorkspaceDir || host.workspaceDir || "";
      } else if (body.token || req.headers["x-bridge-token"]) {
        const presentedToken = String(body.token || req.headers["x-bridge-token"] || "").trim();
        const auth = bridgeStore.verifyAccessToken(presentedToken, { callerUserId: req.user.id });
        if (auth.ok && auth.host?.hostId === host.hostId) {
          tokenId = auth.token.tokenId;
          effectivePermissionMode = auth.effectivePermissionMode;
          effectiveWorkspaceDir = auth.effectiveWorkspaceDir || host.workspaceDir || "";
        }
      }

      const result = await bridgeGateway.dispatchCall({
        hostId: host.hostId,
        tokenId,
        callerUserId: req.user.id,
        localConvId: String(body.localConvId || ""),
        callId: String(body.callId || ""),
        action: String(body.action || "ping"),
        args: body.args && typeof body.args === "object" ? body.args : {},
        permissionMode: effectivePermissionMode,
        workspaceDir: effectiveWorkspaceDir,
        workspaceRoot: effectiveWorkspaceDir,
        timeoutMs: body.timeoutMs ? Number(body.timeoutMs) : undefined,
      });
      res.json({ ok: true, result });
    } catch (err) {
      sendBridgeError(res, err, 400, "FORBIDDEN");
    }
  });

  router.use("/api/bridge", sub);
  return router;
}
