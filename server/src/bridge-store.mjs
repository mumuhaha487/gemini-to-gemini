import crypto from "node:crypto";
import path from "node:path";
import { ensureBridgeAndMigrationSchema } from "./db.mjs";

export const BRIDGE_PERMISSION_MODES = Object.freeze([
  "read_only",
  "workspace_standard",
  "full_unrestricted",
]);

export const BRIDGE_ACCESS_SCOPES = Object.freeze([
  "owner_only",
  "any_caller",
]);

export const BRIDGE_TRANSPORT_MODES = Object.freeze([
  "http_poll",
  "sse",
  "wss",
]);

export const BRIDGE_ACTIONS = Object.freeze([
  "ping",
  "fs_list",
  "fs_list_detail",
  "fs_read",
  "fs_write",
  "shell_exec",
  "open_app",
  "set_workspace",
  "file_download_stream",
  "file_upload_stream",
]);

export const READ_ONLY_BRIDGE_ACTIONS = Object.freeze([
  "ping",
  "fs_list",
  "fs_list_detail",
  "fs_read",
  "set_workspace",
  "file_download_stream",
]);

export const TMP_TOKEN_PREFIX = "g2g_tmp_";
export const PERM_TOKEN_PREFIX = "g2g_perm_";
export const MAX_TMP_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // Hard 30-day cap
export const DEFAULT_TMP_TOKEN_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const HMAC_TIMESTAMP_WINDOW_MS = 30_000; // +/- 30s
export const HOST_OFFLINE_THRESHOLD_MS = 35_000; // 35s rapid offline detection

function createBridgeError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

export function normalizePermissionMode(raw, fallback = "workspace_standard") {
  const v = String(raw ?? "").trim().toLowerCase();
  if (BRIDGE_PERMISSION_MODES.includes(v)) return v;
  if (v === "standard") return "workspace_standard";
  if (v === "full" || v === "full_with_confirm" || v === "unrestricted") return "full_unrestricted";
  return fallback;
}

/**
 * Clamps effective permission to the strictest (lowest-privilege) of host ceiling vs token override
 * so a token override can narrow privileges (e.g. read_only token on a full host) but can NEVER
 * escalate above the host's live permission ceiling.
 */
export function clampStrictestPermission(hostMode, tokenOverride) {
  const hostNorm = normalizePermissionMode(hostMode, "workspace_standard");
  if (tokenOverride === null || tokenOverride === undefined || String(tokenOverride).trim() === "") {
    return hostNorm;
  }
  const tokNorm = normalizePermissionMode(tokenOverride, hostNorm);
  const rank = (m) => (m === "read_only" ? 0 : m === "workspace_standard" ? 1 : 2);
  return rank(hostNorm) <= rank(tokNorm) ? hostNorm : tokNorm;
}

export function normalizeAccessScope(raw, fallback = "owner_only") {
  const v = String(raw ?? "").trim().toLowerCase();
  if (BRIDGE_ACCESS_SCOPES.includes(v)) return v;
  return fallback;
}

export function normalizeTransportMode(raw, fallback = "http_poll") {
  const v = String(raw ?? "").trim().toLowerCase();
  if (BRIDGE_TRANSPORT_MODES.includes(v)) return v;
  return fallback;
}

export function deriveSaltedSecretHash(salt, secret) {
  return crypto
    .createHash("sha256")
    .update(`${String(salt)}:${String(secret)}`, "utf8")
    .digest("hex");
}

export function timingSafeHexEqual(aHex, bHex) {
  const a = String(aHex || "");
  const b = String(bHex || "");
  if (!a || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
  } catch {
    return false;
  }
}

function canonicalizeValue(val) {
  if (val === null) return "null";
  if (val === undefined) return "null";
  if (typeof val !== "object") return JSON.stringify(val);
  if (Array.isArray(val)) {
    return `[${val.map((item) => canonicalizeValue(item)).join(",")}]`;
  }
  const keys = Object.keys(val)
    .filter((k) => val[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeValue(val[k])}`).join(",")}}`;
}

export function canonicalizeArgs(args) {
  if (args === null || args === undefined) return "{}";
  return canonicalizeValue(args);
}

function stripPathQuotes(raw) {
  let s = String(raw ?? "").trim();
  while (
    s.length >= 2 &&
    ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))
  ) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function sanitizeWorkspaceDir(raw) {
  return stripPathQuotes(raw).slice(0, 500);
}

/**
 * Server-side filename validation for zero-disk streaming uploads (paired with Rust `sanitize_upload_filename`).
 */
export function sanitizeUploadFilename(rawName) {
  const s = String(rawName ?? "").trim();
  if (
    !s ||
    s === "." ||
    s === ".." ||
    s.length > 255 ||
    /[\x00-\x1f]/.test(s) ||
    s.includes("/") ||
    s.includes("\\") ||
    s.includes(":")
  ) {
    return {
      ok: false,
      reason: "invalid_filename",
      error: "非法文件名（禁止包含路径分隔符、控制字符或相对目录跳转）",
    };
  }
  return { ok: true, filename: s };
}

function isInsideRootWin32(targetResolved, rootResolved) {
  const rel = path.win32.relative(rootResolved.toLowerCase(), targetResolved.toLowerCase());
  if (!rel) return true;
  if (rel === ".." || rel.startsWith("..\\") || path.win32.isAbsolute(rel) || /^[a-z]:/i.test(rel)) {
    return false;
  }
  return true;
}

function isInsideRootPosix(targetResolved, rootResolved) {
  const rel = path.posix.relative(rootResolved, targetResolved);
  if (!rel) return true;
  if (rel === ".." || rel.startsWith("../") || path.posix.isAbsolute(rel)) {
    return false;
  }
  return true;
}

/**
 * Server-side `path.resolve` containment check enforcing workspace sandbox before dispatching to EXE.
 * Handles both Windows (`C:\...`, `\\server\share`) and POSIX (`/workspace/...`) paths regardless of server OS.
 */
export function validateBridgePath({
  rawPath = ".",
  cwd = "",
  sandboxRoot = "",
  permissionMode = "workspace_standard",
} = {}) {
  const rawStr = String(rawPath ?? "");
  const cwdStr = String(cwd ?? "");
  const rootStr = String(sandboxRoot ?? "");
  if (rawStr.includes("\0") || cwdStr.includes("\0") || rootStr.includes("\0")) {
    return { ok: false, reason: "invalid_path", error: "非法路径（包含 NUL 字节）" };
  }
  if (rawStr.length > 4096 || cwdStr.length > 4096 || rootStr.length > 4096) {
    return { ok: false, reason: "invalid_path", error: "非法路径（长度超过 4096 字符上限）" };
  }
  // Never truncate rawPath before path.resolve (prevents 500-char padding bypasses) and match Rust's quote-stripping loop.
  const cleanRaw = stripPathQuotes(rawStr);
  const cleanCwd = stripPathQuotes(cwdStr);
  const cleanRoot = stripPathQuotes(rootStr);
  const mode = normalizePermissionMode(permissionMode, "workspace_standard");

  if (mode === "full_unrestricted" || !cleanRoot) {
    return { ok: true, resolved: cleanRaw || cleanCwd || ".", root: cleanRoot };
  }

  const isWin = /^[A-Za-z]:[\\/]/.test(cleanRoot) || /^\\\\/.test(cleanRoot);
  if (isWin) {
    const rootWin = cleanRoot.replace(/\//g, "\\");
    const cwdWin = cleanCwd ? cleanCwd.replace(/\//g, "\\") : "";
    const rawWin = cleanRaw ? cleanRaw.replace(/\//g, "\\") : "";

    if ((rawWin && /^[A-Za-z]:(?![\\])/.test(rawWin)) || (cwdWin && /^[A-Za-z]:(?![\\])/.test(cwdWin))) {
      return {
        ok: false,
        reason: "sandbox_denied",
        error: `禁止盘符相对路径越权访问（授权目录：${rootWin}）`,
      };
    }
    const rootResolved = path.win32.resolve(rootWin);
    const baseDir = cwdWin ? path.win32.resolve(rootResolved, cwdWin) : rootResolved;
    if (!isInsideRootWin32(baseDir, rootResolved)) {
      return {
        ok: false,
        reason: "sandbox_denied",
        error: `当前工作目录超出授权工作目录（${rootResolved}），已拦截越权访问`,
      };
    }
    const targetResolved = !rawWin || rawWin === "." ? baseDir : path.win32.resolve(baseDir, rawWin);
    if (!isInsideRootWin32(targetResolved, rootResolved)) {
      return {
        ok: false,
        reason: "sandbox_denied",
        error: `路径超出授权工作目录（${rootResolved}），已拦截 ../ 或跨目录越权访问`,
      };
    }
    return { ok: true, resolved: targetResolved, root: rootResolved };
  }

  const rootResolved = path.posix.resolve(cleanRoot);
  const baseDir = cleanCwd ? path.posix.resolve(rootResolved, cleanCwd) : rootResolved;
  if (!isInsideRootPosix(baseDir, rootResolved)) {
    return {
      ok: false,
      reason: "sandbox_denied",
      error: `当前工作目录超出授权工作目录（${rootResolved}），已拦截越权访问`,
    };
  }
  const targetResolved = !cleanRaw || cleanRaw === "." ? baseDir : path.posix.resolve(baseDir, cleanRaw);
  if (!isInsideRootPosix(targetResolved, rootResolved)) {
    return {
      ok: false,
      reason: "sandbox_denied",
      error: `路径超出授权工作目录（${rootResolved}），已拦截 ../ 或跨目录越权访问`,
    };
  }
  return { ok: true, resolved: targetResolved, root: rootResolved };
}

/**
 * Computes HMAC-SHA256(macKey, call_id + timestamp + nonce + action + canonicalArgs).
 * Both Master and Windows EXE share `macKey = SHA256(host_secret_salt + ":" + HOST_SECRET)`:
 * - Master stores ONLY the salted hash (`host_secret_hash === macKey`) in SQLite (ZERO plaintext HOST_SECRET on server).
 * - Windows EXE stores `HOST_SECRET` encrypted via Windows DPAPI and derives `macKey` locally in memory.
 */
export function computeBridgeHmacSignature({
  macKey,
  callId = "",
  timestamp = "",
  nonce = "",
  action = "",
  args = {},
}) {
  const payload = [
    String(callId ?? ""),
    String(timestamp ?? ""),
    String(nonce ?? ""),
    String(action ?? ""),
    typeof args === "string" ? args : canonicalizeArgs(args),
  ].join("\n");
  return crypto.createHmac("sha256", String(macKey || "")).update(payload, "utf8").digest("hex");
}

function buildTokenMask(prefix, tokenBody) {
  const head = tokenBody.slice(0, 4);
  const tail = tokenBody.slice(-4);
  return `${prefix}${head}...${tail}`;
}

export function createBridgeStore(dbHandle, { nowFn = () => Date.now() } = {}) {
  if (!dbHandle || typeof dbHandle.prepare !== "function") {
    throw new Error("createBridgeStore requires a valid node:sqlite DatabaseSync handle");
  }
  ensureBridgeAndMigrationSchema(dbHandle);

  const now = () => Number(nowFn());

  function formatHostRow(row) {
    if (!row) return null;
    const currentMs = now();
    const lastSeen = Number(row.last_seen_at || 0);
    const isOnline = Boolean(lastSeen > 0 && currentMs - lastSeen <= HOST_OFFLINE_THRESHOLD_MS);
    return {
      hostId: row.host_id,
      ownerUserId: row.owner_user_id,
      deviceName: row.device_name || "",
      osVersion: row.os_version || "",
      workspaceDir: row.workspace_dir || "",
      permissionMode: row.permission_mode,
      accessScope: row.access_scope,
      paused: Boolean(row.paused),
      secretVersion: Number(row.secret_version || 1),
      transportMode: row.transport_mode || "http_poll",
      status: isOnline ? "online" : "offline",
      online: isOnline,
      lastSeenAt: lastSeen || null,
      createdAt: Number(row.created_at || 0),
      updatedAt: Number(row.updated_at || 0),
    };
  }

  function formatTokenRow(row) {
    if (!row) return null;
    const currentMs = now();
    const expiresAt = row.expires_at === null || row.expires_at === undefined ? null : Number(row.expires_at);
    const revokedAt = row.revoked_at === null || row.revoked_at === undefined ? null : Number(row.revoked_at);
    const expired = expiresAt !== null && expiresAt <= currentMs;
    const active = revokedAt === null && !expired;
    return {
      tokenId: row.token_id,
      hostId: row.host_id,
      ownerUserId: row.owner_user_id,
      tokenType: row.token_type,
      label: row.label || "",
      tokenPrefix: row.token_prefix,
      tokenMask: row.token_mask,
      permissionModeOverride: row.permission_mode_override || null,
      accessScopeOverride: row.access_scope_override || null,
      workspaceDir: row.workspace_dir || "",
      expiresAt,
      revokedAt,
      lastUsedAt: row.last_used_at ? Number(row.last_used_at) : null,
      createdAt: Number(row.created_at || 0),
      expired,
      revoked: revokedAt !== null,
      active,
    };
  }

  function registerOrBindHost({
    ownerUserId,
    hostId = "",
    deviceName = "",
    osVersion = "",
    workspaceDir = "",
    permissionMode = "workspace_standard",
    accessScope = "owner_only",
    transportMode = "http_poll",
  } = {}) {
    const uid = String(ownerUserId ?? "").trim();
    if (!uid) throw createBridgeError(400, "FORBIDDEN", "缺少主机归属用户 ID");

    const cleanDevice = String(deviceName ?? "").trim().slice(0, 120) || "Windows-Host";
    const cleanOs = String(osVersion ?? "").trim().slice(0, 120);
    const hasExplicitWs = workspaceDir !== undefined && workspaceDir !== null;
    const cleanWorkspace = sanitizeWorkspaceDir(workspaceDir);
    const perm = normalizePermissionMode(permissionMode, "workspace_standard");
    const scope = normalizeAccessScope(accessScope, "owner_only");
    const transport = normalizeTransportMode(transportMode, "http_poll");

    const cleanHostId =
      String(hostId ?? "").trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64) ||
      `host_${crypto.randomBytes(8).toString("hex")}`;

    const existing = dbHandle.prepare("SELECT * FROM bridge_hosts WHERE host_id = ?").get(cleanHostId);
    if (existing && existing.owner_user_id !== uid) {
      throw createBridgeError(403, "FORBIDDEN", "该主机 ID 已被其他账号绑定");
    }

    // Generate 256-bit (32-byte) cryptographic HOST_SECRET; DB persists ONLY salted hash!
    const hostSecret = crypto.randomBytes(32).toString("hex");
    const hostSecretSalt = crypto.randomBytes(16).toString("hex");
    const hostSecretHash = deriveSaltedSecretHash(hostSecretSalt, hostSecret);
    const ts = now();

    if (existing) {
      const nextVer = Number(existing.secret_version || 1) + 1;
      dbHandle
        .prepare(
          `UPDATE bridge_hosts
           SET device_name = ?, os_version = ?, workspace_dir = ?,
               permission_mode = ?, access_scope = ?, transport_mode = ?,
               host_secret_salt = ?, host_secret_hash = ?, secret_version = ?,
               status = 'offline', last_seen_at = 0, updated_at = ?
           WHERE host_id = ?`
        )
        .run(
          cleanDevice,
          cleanOs || existing.os_version || "",
          hasExplicitWs ? cleanWorkspace : existing.workspace_dir || "",
          perm,
          scope,
          transport,
          hostSecretSalt,
          hostSecretHash,
          nextVer,
          ts,
          cleanHostId
        );
    } else {
      dbHandle
        .prepare(
          `INSERT INTO bridge_hosts(
             host_id, owner_user_id, device_name, os_version, workspace_dir,
             permission_mode, access_scope, paused,
             host_secret_salt, host_secret_hash, secret_version,
             transport_mode, status, last_seen_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 1, ?, 'offline', 0, ?, ?)`
        )
        .run(
          cleanHostId,
          uid,
          cleanDevice,
          cleanOs,
          cleanWorkspace,
          perm,
          scope,
          hostSecretSalt,
          hostSecretHash,
          transport,
          ts,
          ts
        );
    }

    const saved = dbHandle.prepare("SELECT * FROM bridge_hosts WHERE host_id = ?").get(cleanHostId);
    return {
      host: formatHostRow(saved),
      hostSecret, // Returned ONCE during bind so Windows EXE encrypts it into DPAPI
      hostSecretSalt,
    };
  }

  function rotateHostSecret(hostId, ownerUserId, { isAdmin = false } = {}) {
    const cleanId = String(hostId ?? "").trim();
    const row = dbHandle.prepare("SELECT * FROM bridge_hosts WHERE host_id = ?").get(cleanId);
    if (!row) throw createBridgeError(404, "NOT_FOUND", "桥接主机不存在");
    if (!isAdmin && row.owner_user_id !== String(ownerUserId || "")) {
      throw createBridgeError(403, "FORBIDDEN", "无权轮换该主机密钥");
    }
    const hostSecret = crypto.randomBytes(32).toString("hex");
    const hostSecretSalt = crypto.randomBytes(16).toString("hex");
    const hostSecretHash = deriveSaltedSecretHash(hostSecretSalt, hostSecret);
    const nextVer = Number(row.secret_version || 1) + 1;
    const ts = now();

    dbHandle
      .prepare(
        `UPDATE bridge_hosts
         SET host_secret_salt = ?, host_secret_hash = ?, secret_version = ?, updated_at = ?
         WHERE host_id = ?`
      )
      .run(hostSecretSalt, hostSecretHash, nextVer, ts, cleanId);

    const updated = dbHandle.prepare("SELECT * FROM bridge_hosts WHERE host_id = ?").get(cleanId);
    return {
      host: formatHostRow(updated),
      hostSecret,
      hostSecretSalt,
    };
  }

  function verifyHostSecret(hostId, providedSecret) {
    const cleanId = String(hostId ?? "").trim();
    const secret = String(providedSecret ?? "").trim();
    if (!cleanId || !secret) return null;
    const row = dbHandle.prepare("SELECT * FROM bridge_hosts WHERE host_id = ?").get(cleanId);
    if (!row) return null;
    const computed = deriveSaltedSecretHash(row.host_secret_salt, secret);
    if (!timingSafeHexEqual(computed, row.host_secret_hash)) return null;
    return {
      host: formatHostRow(row),
      macKey: row.host_secret_hash,
      row,
    };
  }

  function getHostMacKey(hostId) {
    const row = dbHandle.prepare("SELECT host_secret_hash FROM bridge_hosts WHERE host_id = ?").get(String(hostId || "").trim());
    return row ? String(row.host_secret_hash || "") : "";
  }

  function verifyAndRecordHostHmac({
    hostId,
    callId = "",
    timestamp,
    nonce,
    action = "",
    args = {},
    signature = "",
  } = {}) {
    const cleanHostId = String(hostId ?? "").trim();
    const cleanNonce = String(nonce ?? "").trim();
    const cleanSig = String(signature ?? "").trim().toLowerCase();
    const tsNum = Number(timestamp);

    if (!cleanHostId || !cleanNonce || !cleanSig || !Number.isFinite(tsNum)) {
      return { ok: false, reason: "missing_hmac_fields" };
    }
    const currentMs = now();
    if (Math.abs(currentMs - tsNum) > HMAC_TIMESTAMP_WINDOW_MS) {
      return { ok: false, reason: "timestamp_out_of_window" };
    }
    const macKey = getHostMacKey(cleanHostId);
    if (!macKey) {
      return { ok: false, reason: "host_not_found" };
    }
    const expected = computeBridgeHmacSignature({
      macKey,
      callId,
      timestamp: String(timestamp),
      nonce: cleanNonce,
      action,
      args,
    });
    if (!timingSafeHexEqual(expected, cleanSig)) {
      return { ok: false, reason: "invalid_signature" };
    }

    // Prune expired nonces and insert atomically to guarantee zero replay
    try {
      dbHandle.prepare("DELETE FROM bridge_call_nonces WHERE expires_at <= ?").run(currentMs);
      dbHandle
        .prepare("INSERT INTO bridge_call_nonces(host_id, nonce, expires_at) VALUES (?, ?, ?)")
        .run(cleanHostId, cleanNonce, currentMs + HMAC_TIMESTAMP_WINDOW_MS * 2);
    } catch (err) {
      if (String(err?.message || "").toLowerCase().includes("unique") || String(err?.message || "").toLowerCase().includes("constraint")) {
        return { ok: false, reason: "nonce_replayed" };
      }
      throw err;
    }

    return { ok: true };
  }

  function listHostsForUser(ownerUserId, { isAdmin = false, all = false } = {}) {
    const rows =
      isAdmin && all
        ? dbHandle.prepare("SELECT * FROM bridge_hosts ORDER BY updated_at DESC").all()
        : dbHandle
            .prepare("SELECT * FROM bridge_hosts WHERE owner_user_id = ? ORDER BY updated_at DESC")
            .all(String(ownerUserId || ""));
    return rows.map((row) => {
      const host = formatHostRow(row);
      const tokenRows = dbHandle
        .prepare("SELECT * FROM bridge_tokens WHERE host_id = ? ORDER BY created_at DESC")
        .all(row.host_id);
      const tokens = tokenRows.map(formatTokenRow);
      return {
        ...host,
        activeTokensCount: tokens.filter((t) => t.active).length,
        permTokensCount: tokens.filter((t) => t.active && t.tokenType === "perm").length,
        tmpTokensCount: tokens.filter((t) => t.active && t.tokenType === "tmp").length,
      };
    });
  }

  function getHostById(hostId) {
    const row = dbHandle.prepare("SELECT * FROM bridge_hosts WHERE host_id = ?").get(String(hostId || "").trim());
    return formatHostRow(row);
  }

  function updateHostConfig(hostId, ownerUserId, patch = {}, { isAdmin = false, fromHostSecret = false } = {}) {
    const cleanId = String(hostId ?? "").trim();
    const row = dbHandle.prepare("SELECT * FROM bridge_hosts WHERE host_id = ?").get(cleanId);
    if (!row) throw createBridgeError(404, "NOT_FOUND", "桥接主机不存在");
    if (!fromHostSecret && !isAdmin && row.owner_user_id !== String(ownerUserId || "")) {
      throw createBridgeError(403, "FORBIDDEN", "无权修改该主机配置");
    }
    const nextDevice = patch.deviceName !== undefined ? String(patch.deviceName).trim().slice(0, 120) || row.device_name : row.device_name;
    const nextOs = patch.osVersion !== undefined ? String(patch.osVersion).trim().slice(0, 120) : row.os_version;
    const nextWorkspace = patch.workspaceDir !== undefined ? sanitizeWorkspaceDir(patch.workspaceDir) : row.workspace_dir;
    const nextPerm = patch.permissionMode !== undefined ? normalizePermissionMode(patch.permissionMode, row.permission_mode) : row.permission_mode;
    const nextScope = patch.accessScope !== undefined ? normalizeAccessScope(patch.accessScope, row.access_scope) : row.access_scope;
    const nextPaused = patch.paused !== undefined ? (patch.paused ? 1 : 0) : row.paused;
    const nextTransport = patch.transportMode !== undefined ? normalizeTransportMode(patch.transportMode, row.transport_mode) : row.transport_mode;
    const ts = now();

    dbHandle
      .prepare(
        `UPDATE bridge_hosts
         SET device_name = ?, os_version = ?, workspace_dir = ?,
             permission_mode = ?, access_scope = ?, paused = ?, transport_mode = ?, updated_at = ?
         WHERE host_id = ?`
      )
      .run(nextDevice, nextOs, nextWorkspace, nextPerm, nextScope, nextPaused, nextTransport, ts, cleanId);

    return getHostById(cleanId);
  }

  function touchHostHeartbeat(hostId, { deviceName, osVersion, workspaceDir, transportMode } = {}) {
    const cleanId = String(hostId ?? "").trim();
    const row = dbHandle.prepare("SELECT * FROM bridge_hosts WHERE host_id = ?").get(cleanId);
    if (!row) return null;
    const ts = now();
    const nextDevice = deviceName ? String(deviceName).trim().slice(0, 120) : row.device_name;
    const nextOs = osVersion ? String(osVersion).trim().slice(0, 120) : row.os_version;
    const nextWorkspace = workspaceDir !== undefined && workspaceDir !== null && String(workspaceDir).trim()
      ? String(workspaceDir).trim().slice(0, 500)
      : row.workspace_dir;
    const nextTransport = transportMode ? normalizeTransportMode(transportMode, row.transport_mode) : row.transport_mode;

    dbHandle
      .prepare(
        `UPDATE bridge_hosts
         SET device_name = ?, os_version = ?, workspace_dir = ?, transport_mode = ?,
             status = 'online', last_seen_at = ?, updated_at = ?
         WHERE host_id = ?`
      )
      .run(nextDevice, nextOs, nextWorkspace, nextTransport, ts, ts, cleanId);

    return getHostById(cleanId);
  }

  function sweepOfflineHosts() {
    const cutoff = now() - HOST_OFFLINE_THRESHOLD_MS;
    const info = dbHandle
      .prepare(
        `UPDATE bridge_hosts
         SET status = 'offline'
         WHERE status = 'online' AND last_seen_at < ?`
      )
      .run(cutoff);
    return Number(info?.changes || 0);
  }

  function deleteHost(hostId, ownerUserId, { isAdmin = false } = {}) {
    const cleanId = String(hostId ?? "").trim();
    const row = dbHandle.prepare("SELECT * FROM bridge_hosts WHERE host_id = ?").get(cleanId);
    if (!row) throw createBridgeError(404, "NOT_FOUND", "桥接主机不存在");
    if (!isAdmin && row.owner_user_id !== String(ownerUserId || "")) {
      throw createBridgeError(403, "FORBIDDEN", "无权删除该主机");
    }
    dbHandle.prepare("DELETE FROM bridge_tokens WHERE host_id = ?").run(cleanId);
    dbHandle.prepare("DELETE FROM bridge_hosts WHERE host_id = ?").run(cleanId);
    return { ok: true, hostId: cleanId };
  }

  // ==================== DUAL-MODE ACCESS TOKENS (g2g_tmp_ / g2g_perm_) ====================

  function createAccessToken({
    hostId,
    ownerUserId,
    tokenType = "tmp",
    label = "",
    ttlMs = DEFAULT_TMP_TOKEN_TTL_MS,
    expiresAt: explicitExpiresAt = null,
    permissionModeOverride = null,
    accessScopeOverride = null,
    workspaceDir = "",
    isAdmin = false,
  } = {}) {
    const cleanHostId = String(hostId ?? "").trim();
    const hostRow = dbHandle.prepare("SELECT * FROM bridge_hosts WHERE host_id = ?").get(cleanHostId);
    if (!hostRow) throw createBridgeError(404, "NOT_FOUND", "桥接主机不存在");
    if (!isAdmin && hostRow.owner_user_id !== String(ownerUserId || "")) {
      throw createBridgeError(403, "FORBIDDEN", "无权为该主机签发访问令牌");
    }

    const type = String(tokenType ?? "tmp").trim().toLowerCase();
    if (type !== "tmp" && type !== "perm") {
      throw createBridgeError(400, "FORBIDDEN", "令牌类型仅支持 tmp（临时）或 perm（永久）");
    }

    const ts = now();
    let finalExpiresAt = null;
    if (type === "tmp") {
      let resolvedTtl = Number(ttlMs);
      if (explicitExpiresAt !== null && explicitExpiresAt !== undefined && String(explicitExpiresAt).trim() !== "") {
        const expNum = Number(explicitExpiresAt);
        if (!Number.isFinite(expNum)) {
          throw createBridgeError(400, "FORBIDDEN", "无效的令牌过期时间");
        }
        resolvedTtl = expNum - ts;
      }
      if (!Number.isFinite(resolvedTtl) || resolvedTtl <= 0) {
        throw createBridgeError(400, "FORBIDDEN", "临时令牌有效期必须大于 0");
      }
      if (resolvedTtl > MAX_TMP_TOKEN_TTL_MS) {
        throw createBridgeError(400, "FORBIDDEN", "临时令牌有效期最长不能超过 30 天（1 个月）");
      }
      finalExpiresAt = ts + Math.trunc(resolvedTtl);
    }

    const prefix = type === "perm" ? PERM_TOKEN_PREFIX : TMP_TOKEN_PREFIX;
    const tokenKeyId = crypto.randomBytes(4).toString("hex"); // 8 hex chars embedded in token for O(1) lookup
    const tokenId = `tok_${tokenKeyId}`;
    const secretPart = crypto.randomBytes(type === "perm" ? 24 : 20).toString("hex");
    const tokenBody = `${tokenKeyId}${secretPart}`;
    const plaintextToken = `${prefix}${tokenBody}`;
    const tokenMask = buildTokenMask(prefix, tokenBody);
    const tokenSalt = crypto.randomBytes(16).toString("hex");
    const tokenHash = deriveSaltedSecretHash(tokenSalt, plaintextToken);

    const permOverride =
      permissionModeOverride !== null && permissionModeOverride !== undefined && String(permissionModeOverride).trim()
        ? normalizePermissionMode(permissionModeOverride, null)
        : null;
    const scopeOverride =
      accessScopeOverride !== null && accessScopeOverride !== undefined && String(accessScopeOverride).trim()
        ? normalizeAccessScope(accessScopeOverride, null)
        : null;
    const cleanLabel =
      String(label ?? "").trim().slice(0, 80) || (type === "perm" ? "永久访问令牌" : "临时访问令牌");
    const cleanTokenWorkspace = sanitizeWorkspaceDir(workspaceDir);

    dbHandle
      .prepare(
        `INSERT INTO bridge_tokens(
           token_id, host_id, owner_user_id, token_type, label,
           token_prefix, token_mask, token_salt, token_hash,
           permission_mode_override, access_scope_override, workspace_dir,
           expires_at, revoked_at, last_used_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`
      )
      .run(
        tokenId,
        cleanHostId,
        hostRow.owner_user_id,
        type,
        cleanLabel,
        prefix,
        tokenMask,
        tokenSalt,
        tokenHash,
        permOverride,
        scopeOverride,
        cleanTokenWorkspace,
        finalExpiresAt,
        ts
      );

    const saved = dbHandle.prepare("SELECT * FROM bridge_tokens WHERE token_id = ?").get(tokenId);
    return {
      token: formatTokenRow(saved),
      host: formatHostRow(hostRow),
      plaintextToken, // ONE-TIME plaintext return (NEVER stored in DB!)
    };
  }

  function listTokensForHost(hostId, ownerUserId, { isAdmin = false, includeRevoked = false } = {}) {
    const cleanHostId = String(hostId ?? "").trim();
    const hostRow = dbHandle.prepare("SELECT * FROM bridge_hosts WHERE host_id = ?").get(cleanHostId);
    if (!hostRow) throw createBridgeError(404, "NOT_FOUND", "桥接主机不存在");
    if (!isAdmin && hostRow.owner_user_id !== String(ownerUserId || "")) {
      throw createBridgeError(403, "FORBIDDEN", "无权查看该主机的令牌列表");
    }
    const sql = includeRevoked
      ? "SELECT * FROM bridge_tokens WHERE host_id = ? ORDER BY created_at DESC"
      : "SELECT * FROM bridge_tokens WHERE host_id = ? AND revoked_at IS NULL ORDER BY created_at DESC";
    const rows = dbHandle.prepare(sql).all(cleanHostId);
    return rows.map(formatTokenRow);
  }

  function revokeToken(tokenId, ownerUserId, { isAdmin = false, hardDelete = false } = {}) {
    const cleanId = String(tokenId ?? "").trim();
    const row = dbHandle.prepare("SELECT * FROM bridge_tokens WHERE token_id = ?").get(cleanId);
    if (!row) throw createBridgeError(404, "NOT_FOUND", "访问令牌不存在");
    if (!isAdmin && row.owner_user_id !== String(ownerUserId || "")) {
      throw createBridgeError(403, "FORBIDDEN", "无权吊销该访问令牌");
    }
    if (hardDelete) {
      dbHandle.prepare("DELETE FROM bridge_tokens WHERE token_id = ?").run(cleanId);
      return { ok: true, tokenId: cleanId, deleted: true };
    }
    const ts = now();
    dbHandle.prepare("UPDATE bridge_tokens SET revoked_at = ? WHERE token_id = ?").run(ts, cleanId);
    const updated = dbHandle.prepare("SELECT * FROM bridge_tokens WHERE token_id = ?").get(cleanId);
    return { ok: true, tokenId: cleanId, token: formatTokenRow(updated) };
  }

  function verifyAccessToken(
    rawToken,
    { callerUserId = "", requireOnline = false, touchLastUsed = true, allowDirectTokenAuth = false } = {}
  ) {
    const raw = String(rawToken ?? "").trim();
    if (!raw) return { ok: false, reason: "missing_token" };

    let prefix = "";
    if (raw.startsWith(TMP_TOKEN_PREFIX)) prefix = TMP_TOKEN_PREFIX;
    else if (raw.startsWith(PERM_TOKEN_PREFIX)) prefix = PERM_TOKEN_PREFIX;
    else return { ok: false, reason: "invalid_token_prefix" };

    const body = raw.slice(prefix.length);
    if (body.length < 16) return { ok: false, reason: "invalid_token_format" };

    const tokenId = `tok_${body.slice(0, 8)}`;
    const tokenRow = dbHandle.prepare("SELECT * FROM bridge_tokens WHERE token_id = ?").get(tokenId);
    if (!tokenRow) return { ok: false, reason: "token_not_found" };

    const computedHash = deriveSaltedSecretHash(tokenRow.token_salt, raw);
    if (!timingSafeHexEqual(computedHash, tokenRow.token_hash)) {
      return { ok: false, reason: "invalid_token" };
    }

    if (tokenRow.revoked_at !== null && tokenRow.revoked_at !== undefined) {
      return { ok: false, reason: "token_revoked" };
    }

    const currentMs = now();
    if (tokenRow.expires_at !== null && tokenRow.expires_at !== undefined && Number(tokenRow.expires_at) <= currentMs) {
      return { ok: false, reason: "token_expired" };
    }

    const hostRow = dbHandle.prepare("SELECT * FROM bridge_hosts WHERE host_id = ?").get(tokenRow.host_id);
    if (!hostRow) return { ok: false, reason: "host_not_found" };

    if (hostRow.paused) {
      return { ok: false, reason: "host_paused" };
    }

    // Verify owner account has not been disabled/deleted when users table is present
    try {
      const ownerRow = dbHandle.prepare("SELECT enabled FROM users WHERE id = ?").get(hostRow.owner_user_id);
      if (ownerRow && !ownerRow.enabled) {
        return { ok: false, reason: "owner_disabled" };
      }
    } catch {}

    const effectivePermissionMode = clampStrictestPermission(
      hostRow.permission_mode,
      tokenRow.permission_mode_override
    );
    const effectiveAccessScope = tokenRow.access_scope_override || hostRow.access_scope;

    if (effectiveAccessScope === "owner_only") {
      const caller = String(callerUserId ?? "").trim();
      if (allowDirectTokenAuth) {
        if (!tokenRow.owner_user_id || tokenRow.owner_user_id !== hostRow.owner_user_id) {
          return { ok: false, reason: "access_scope_denied" };
        }
        if (caller && caller !== hostRow.owner_user_id) {
          return { ok: false, reason: "access_scope_denied" };
        }
      } else if (!caller || caller !== hostRow.owner_user_id) {
        return { ok: false, reason: "access_scope_denied" };
      }
    }

    const host = formatHostRow(hostRow);
    if (requireOnline && !host.online) {
      return { ok: false, reason: "host_offline", host, token: formatTokenRow(tokenRow) };
    }

    if (touchLastUsed) {
      try {
        dbHandle.prepare("UPDATE bridge_tokens SET last_used_at = ? WHERE token_id = ?").run(currentMs, tokenId);
      } catch {}
    }

    return {
      ok: true,
      host,
      token: formatTokenRow({ ...tokenRow, last_used_at: touchLastUsed ? currentMs : tokenRow.last_used_at }),
      effectivePermissionMode,
      effectiveAccessScope,
      tokenWorkspaceDir: tokenRow.workspace_dir || "",
      effectiveWorkspaceDir: tokenRow.workspace_dir || host.workspaceDir || "",
    };
  }

  function isTokenStillActiveById(tokenId, hostId = "") {
    const cleanTok = String(tokenId ?? "").trim();
    if (!cleanTok) return null;
    const row = dbHandle.prepare("SELECT * FROM bridge_tokens WHERE token_id = ?").get(cleanTok);
    if (!row) return null;
    if (hostId && row.host_id !== hostId) return null;
    if (row.revoked_at !== null && row.revoked_at !== undefined) return null;
    const currentMs = now();
    if (row.expires_at !== null && row.expires_at !== undefined && Number(row.expires_at) <= currentMs) return null;
    const hostRow = dbHandle.prepare("SELECT * FROM bridge_hosts WHERE host_id = ?").get(row.host_id);
    if (!hostRow || hostRow.paused) return null;
    return {
      token: formatTokenRow(row),
      host: formatHostRow(hostRow),
      effectivePermissionMode: clampStrictestPermission(
        hostRow.permission_mode,
        row.permission_mode_override
      ),
      effectiveAccessScope: row.access_scope_override || hostRow.access_scope,
      tokenWorkspaceDir: row.workspace_dir || "",
      effectiveWorkspaceDir: row.workspace_dir || hostRow.workspace_dir || "",
    };
  }

  function recordAuditLog({
    callId = "",
    hostId = "",
    tokenId = "",
    callerUserId = "",
    localConvId = "",
    action = "",
    status = "ok",
    exitCode = null,
    durationMs = 0,
    reason = "",
  } = {}) {
    try {
      dbHandle
        .prepare(
          `INSERT INTO bridge_audit_logs(
             call_id, host_id, token_id, caller_user_id, local_conv_id,
             action, status, exit_code, duration_ms, reason, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          String(callId || "").slice(0, 80),
          String(hostId || "").slice(0, 80),
          String(tokenId || "").slice(0, 80),
          String(callerUserId || "").slice(0, 80),
          String(localConvId || "").slice(0, 80),
          String(action || "").slice(0, 40),
          String(status || "ok").slice(0, 24),
          Number.isInteger(Number(exitCode)) ? Number(exitCode) : null,
          Math.max(0, Math.round(Number(durationMs) || 0)),
          String(reason || "").slice(0, 240),
          now()
        );
    } catch {}
  }

  function listAuditLogs(hostId, ownerUserId, { limit = 50, isAdmin = false } = {}) {
    const cleanHostId = String(hostId ?? "").trim();
    const hostRow = dbHandle.prepare("SELECT owner_user_id FROM bridge_hosts WHERE host_id = ?").get(cleanHostId);
    if (!hostRow) throw createBridgeError(404, "NOT_FOUND", "桥接主机不存在");
    if (!isAdmin && hostRow.owner_user_id !== String(ownerUserId || "")) {
      throw createBridgeError(403, "FORBIDDEN", "无权查看该主机审计日志");
    }
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
    return dbHandle
      .prepare(
        `SELECT id, call_id, host_id, token_id, caller_user_id, local_conv_id,
                action, status, exit_code, duration_ms, reason, created_at
         FROM bridge_audit_logs
         WHERE host_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT ?`
      )
      .all(cleanHostId, safeLimit);
  }

  function revokeAllForUser(userId, { deleteHosts = false } = {}) {
    const uid = String(userId ?? "").trim();
    if (!uid) return { hostIds: [], revokedTokens: 0 };
    const hostRows = dbHandle.prepare("SELECT host_id FROM bridge_hosts WHERE owner_user_id = ?").all(uid);
    const hostIds = hostRows.map((r) => String(r.host_id));
    const ts = now();
    let revokedTokens = 0;
    if (deleteHosts) {
      dbHandle.exec("BEGIN IMMEDIATE;");
      try {
        for (const hid of hostIds) {
          const info = dbHandle.prepare("DELETE FROM bridge_tokens WHERE host_id = ?").run(hid);
          revokedTokens += Number(info?.changes || 0);
          dbHandle.prepare("DELETE FROM bridge_call_nonces WHERE host_id = ?").run(hid);
          dbHandle.prepare("DELETE FROM bridge_audit_logs WHERE host_id = ?").run(hid);
          dbHandle.prepare("DELETE FROM bridge_hosts WHERE host_id = ?").run(hid);
        }
        dbHandle.exec("COMMIT;");
      } catch (err) {
        try {
          dbHandle.exec("ROLLBACK;");
        } catch {}
        throw err;
      }
    } else {
      const info = dbHandle
        .prepare("UPDATE bridge_tokens SET revoked_at = ? WHERE owner_user_id = ? AND revoked_at IS NULL")
        .run(ts, uid);
      revokedTokens = Number(info?.changes || 0);
      dbHandle.prepare("UPDATE bridge_hosts SET paused = 1, updated_at = ? WHERE owner_user_id = ?").run(ts, uid);
    }
    return { hostIds, revokedTokens };
  }

  return {
    registerOrBindHost,
    rotateHostSecret,
    verifyHostSecret,
    getHostMacKey,
    verifyAndRecordHostHmac,
    listHostsForUser,
    getHostById,
    updateHostConfig,
    touchHostHeartbeat,
    sweepOfflineHosts,
    deleteHost,
    revokeAllForUser,
    createAccessToken,
    listTokensForHost,
    revokeToken,
    verifyAccessToken,
    isTokenStillActiveById,
    recordAuditLog,
    listAuditLogs,
  };
}
