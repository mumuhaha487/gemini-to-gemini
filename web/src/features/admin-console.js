/**
 * 管理员专属运维控制台（M13 Frontend-Admin）。
 * - 严格校验 role === "admin"，非管理员立即拦截并拒绝任何 /api/admin/* 请求。
 * - 提供四大页签：系统概览、账号槽位、用户管理、代理与中转。
 * - 10808 本机通道实时探活与诊断、未登录/失效槽位一键引导远程登录、密钥恒定脱敏与安全轮换。
 * - 彻底移除旧外部 Worker 节点池与明文部署命令面板，客户端与服务端双层拒绝明文密钥提交。
 * - 零原生 alert/confirm/prompt、零重复全局 Escape 监听（全部弹窗与二次确认由 M07 overlayManager 托管）。
 */

import { UI_COPY, formatProxyLatency } from "../core/ui-copy.js";
import { appStore } from "../core/app-store.js";
import { OVERLAY_TYPES, overlayManager } from "../core/overlay-manager.js";
import {
  ApiError,
  apiClient,
  redactDiagnosticText,
  translateError,
} from "../core/api-client.js";
import { Icons } from "../icons.js";

export const ADMIN_TABS = Object.freeze(["overview", "slots", "users", "relay"]);

export const ADMIN_TAB_LABELS = Object.freeze({
  overview: UI_COPY.admin.overview,
  slots: UI_COPY.admin.slots,
  users: UI_COPY.admin.users,
  relay: UI_COPY.admin.proxyRelay,
});

export const ADMIN_EXTENDED_COPY = Object.freeze({
  createUser: "新建用户",
  createSlot: "新建槽位",
  resetLoginState: "重置登录状态",
  remoteLoginInProgress: "远程登录进行中，请在新窗口完成账号验证",
  loginVerifiedSynced: "登录验证成功，已同步槽位状态",
  forbiddenTitle: "无权限访问管理控制台",
  forbiddenDesc: "仅管理员账号可查看系统概览、槽位登录状态与本机 10808 中转配置。",
});

export const ADMIN_SLOT_MODAL_OVERLAY_ID = "gem-admin-slot-modal";
export const ADMIN_USER_MODAL_OVERLAY_ID = "gem-admin-user-modal";
export const ADMIN_LOGIN_BROADCAST_CHANNEL = "gemini_slot_login";
export const LOCKED_RELAY_PROVIDER = "local-10808";
export const LOCKED_RELAY_MODE = "local-10808-stream";

export const ALLOWED_RELAY_CONFIG_KEYS = Object.freeze([
  "defaultProxy",
  "default_proxy",
  "proxyMode",
  "proxy_mode",
  "proxyHost",
  "proxy_host",
  "proxyPort",
  "proxy_port",
  "proxyUsername",
  "proxy_username",
  "proxyPassword",
  "proxy_password",
  "clearProxyPassword",
  "clear_proxy_password",
  "keepExistingProxyPassword",
  "keep_existing_proxy_password",
  "siteDomain",
  "site_domain",
  "chunkSizeBytes",
  "chunk_size_bytes",
]);

export const FORBIDDEN_RELAY_CONFIG_KEYS = Object.freeze([
  "relay_secret",
  "relaySecret",
  "secret",
  "x_relay_secret",
  "xRelaySecret",
  "deployCommand",
  "deploy_command",
  "relay_nodes",
  "relayNodes",
  "relayBaseUrl",
  "relay_base_url",
]);

const DEFAULT_LOCAL_PROXY = "direct";
const DEFAULT_STORAGE_POLICY = "zero-business-data-on-disk";
const DEFAULT_CHUNK_SIZE_BYTES = 16 * 1024 * 1024;
const MIN_CHUNK_SIZE_BYTES = 1024 * 1024;
const MAX_CHUNK_SIZE_BYTES = 64 * 1024 * 1024;
const DEFAULT_MEDIA_TOKEN_TTL_MS = 15 * 60 * 1000;

const ALLOWED_RELAY_KEY_SET = new Set(ALLOWED_RELAY_CONFIG_KEYS);
const FORBIDDEN_RELAY_KEY_SET = new Set(FORBIDDEN_RELAY_CONFIG_KEYS);
const FORBIDDEN_RELAY_KEY_RE = /(?:secret|deploy.?command|worker|nodes|base.?url|r2|token|cookie|password)/i;
const SLOT_AUTH_EXPIRED_RE = /(?:slot_auth_expired|unauthorized|expired|captcha|verify|login|失效|过期|验证|登录)/i;
const VALID_ROLES = new Set(["user", "admin"]);

export function isStrictAdminUser(user) {
  return Boolean(user && typeof user === "object" && user.role === "admin");
}

export function isSlotAuthExpired(slot) {
  if (!slot || typeof slot !== "object") return false;
  const signedIn = Boolean(slot.googleSignedIn ?? slot.signedIn);
  if (signedIn) return false;
  if (slot.authExpired === true) return true;
  const errText = String(slot.lastError ?? slot.error ?? "").trim();
  if (!errText) return false;
  return Boolean(errText) || SLOT_AUTH_EXPIRED_RE.test(errText);
}

export function getSlotPrimaryLoginActionLabel(slot) {
  if (!slot || typeof slot !== "object") return UI_COPY.admin.startRemoteLogin;
  const loginInProgress = Boolean(
    slot.loginInProgress ||
      slot.loginState === "remote_browser" ||
      slot.loginState === "starting" ||
      slot.loginState === "saving",
  );
  if (loginInProgress) return UI_COPY.admin.stopRemoteLogin;
  const signedIn = Boolean(slot.googleSignedIn ?? slot.signedIn);
  if (signedIn || isSlotAuthExpired(slot)) {
    return UI_COPY.admin.reloginVerify;
  }
  return UI_COPY.admin.startRemoteLogin;
}

export function formatProxyProbeResult(result, { role = "admin" } = {}) {
  const ok = Boolean(result && (result.ok === true || result.reachable === true));
  const rawLatency = result?.latencyMs;
  const latencyMs =
    rawLatency !== null && rawLatency !== undefined && Number.isFinite(Number(rawLatency))
      ? Math.max(0, Math.round(Number(rawLatency)))
      : null;

  if (ok) {
    return {
      ok: true,
      statusLabel: UI_COPY.admin.statusHealthy,
      message: formatProxyLatency(latencyMs ?? 0),
      latencyMs,
      detail: "",
    };
  }

  const rawDetail = String(result?.error ?? result?.detail ?? "").trim();
  const safeDetail = role === "admin" && rawDetail ? redactDiagnosticText(rawDetail) : "";

  return {
    ok: false,
    statusLabel: UI_COPY.admin.statusAbnormal,
    message: UI_COPY.admin.proxy10808Abnormal,
    latencyMs,
    detail: safeDetail,
  };
}

export function sanitizeMaskedSecretDisplay(rawMasked, configured = false) {
  const text = String(rawMasked ?? "").trim();
  if (!text) {
    return configured ? "已配置（****）" : "未配置";
  }
  const hasLongHex = /[a-f0-9]{24,}/i.test(text);
  const hasTokenPrefix = /\bcfat_[A-Za-z0-9_-]{6,}\b/i.test(text);
  const looksAlreadyMasked =
    !hasLongHex &&
    !hasTokenPrefix &&
    /\*{4,}|•{4,}/.test(text) &&
    text.length <= 28;

  if (looksAlreadyMasked) {
    return text;
  }
  if (text.length >= 10) {
    return `${text.slice(0, 4)}****${text.slice(-4)}`;
  }
  return "********";
}

function sanitizeFingerprint(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return "";
  if (/^[a-f0-9]{24,}$/i.test(text)) {
    return `sha256:${text.slice(0, 12)}`;
  }
  if (text.length > 28) {
    return `${text.slice(0, 20)}…`;
  }
  return text;
}

function normalizeChunkSizeBytes(raw) {
  const n = Number(raw);
  if (Number.isInteger(n) && n >= MIN_CHUNK_SIZE_BYTES && n <= MAX_CHUNK_SIZE_BYTES) {
    return n;
  }
  return DEFAULT_CHUNK_SIZE_BYTES;
}

function parseProxyFieldsClient(rawProxy, rawProxyCfg = null) {
  if (rawProxyCfg && typeof rawProxyCfg === "object") {
    return {
      mode: String(rawProxyCfg.mode || "http").toLowerCase(),
      host: String(rawProxyCfg.host || ""),
      port: String(rawProxyCfg.port || ""),
      username: String(rawProxyCfg.username || ""),
      hasPassword: Boolean(rawProxyCfg.hasPassword),
    };
  }
  const s = String(rawProxy || "").trim();
  if (!s || /^direct$|^none$/i.test(s)) {
    return { mode: "direct", host: "", port: "", username: "", hasPassword: false };
  }
  try {
    const u = new URL(s);
    const proto = u.protocol.replace(/:$/, "").toLowerCase();
    const mode = proto === "http" || proto === "https" || proto === "socks5h" ? proto : "http";
    let username = "";
    try {
      username = decodeURIComponent(u.username || "");
    } catch {
      username = u.username || "";
    }
    return {
      mode,
      host: String(u.hostname || "").replace(/^\[|\]$/g, ""),
      port: String(u.port || (mode === "http" ? "80" : mode === "https" ? "443" : "10808")),
      username,
      hasPassword: Boolean(u.password),
    };
  } catch {
    return { mode: "http", host: "", port: "", username: "", hasPassword: false };
  }
}

export function sanitizeRelayConfigForDisplay(rawConfig = {}) {
  const cfg =
    rawConfig && typeof rawConfig === "object"
      ? rawConfig.config && typeof rawConfig.config === "object"
        ? rawConfig.config
        : rawConfig
      : {};

  const defaultProxy =
    String(cfg.defaultProxy ?? cfg.default_proxy ?? DEFAULT_LOCAL_PROXY).trim() ||
    DEFAULT_LOCAL_PROXY;
  const proxyConfig = parseProxyFieldsClient(defaultProxy, cfg.proxyConfig ?? cfg.proxy_config ?? null);
  const siteDomain = String(cfg.siteDomain ?? cfg.site_domain ?? "").trim();
  const chunkSizeBytes = normalizeChunkSizeBytes(cfg.chunkSizeBytes ?? cfg.chunk_size_bytes);
  const rawTtl = Number(cfg.mediaTokenTtlMs ?? cfg.media_token_ttl_ms);
  const mediaTokenTtlMs =
    Number.isFinite(rawTtl) && rawTtl > 0 ? Math.round(rawTtl) : DEFAULT_MEDIA_TOKEN_TTL_MS;
  const storagePolicy =
    String(cfg.storagePolicy ?? cfg.storage_policy ?? DEFAULT_STORAGE_POLICY).trim() ||
    DEFAULT_STORAGE_POLICY;
  const rawMasked = cfg.relaySecretMasked ?? cfg.relay_secret_masked ?? "";
  const rawFingerprint = cfg.relaySecretFingerprint ?? cfg.relay_secret_fingerprint ?? "";
  const configured = Boolean(
    cfg.relaySecretConfigured ??
      cfg.relay_secret_configured ??
      (Boolean(String(rawMasked).trim()) || Boolean(String(rawFingerprint).trim())),
  );

  return Object.freeze({
    relayMode: LOCKED_RELAY_MODE,
    relayProvider: LOCKED_RELAY_PROVIDER,
    defaultProxy,
    proxyConfig: Object.freeze(proxyConfig),
    siteDomain,
    chunkSizeBytes,
    mediaTokenTtlMs,
    storagePolicy,
    externalWorkerRequired: false,
    relaySecretConfigured: configured,
    relaySecretMasked: sanitizeMaskedSecretDisplay(rawMasked, configured),
    relaySecretFingerprint: sanitizeFingerprint(rawFingerprint),
    relaySecretRotatedAt: String(
      cfg.relaySecretRotatedAt ?? cfg.relay_secret_rotated_at ?? "",
    ).trim(),
    securityNotice: UI_COPY.admin.secretMaskedNotice,
  });
}

function validateProxyUrlClient(raw, { allowEmpty = false } = {}) {
  const text = String(raw ?? "").trim();
  if (!text) {
    if (allowEmpty) return { valid: true, value: "" };
    return { valid: false, reason: "代理地址不能为空" };
  }
  if (/^(direct|none)$/i.test(text)) {
    return { valid: true, value: "direct" };
  }
  if (/[\r\n\s\x00-\x1f\x7f]/.test(text)) {
    return { valid: false, reason: "代理地址包含非法空白或控制字符" };
  }
  if (!/^(socks5h|https?):\/\//i.test(text)) {
    return { valid: false, reason: "仅支持 http://、https://、socks5h:// 或 direct 代理协议" };
  }
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return { valid: false, reason: "代理地址格式无效" };
  }
  if (!["socks5h:", "http:", "https:"].includes(parsed.protocol) || !parsed.hostname) {
    return { valid: false, reason: "仅支持 http://、https://、socks5h:// 或 direct 代理协议" };
  }
  if (parsed.port) {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return { valid: false, reason: "代理端口范围无效（1-65535）" };
    }
  }
  return { valid: true, value: text };
}

export function validateRelayConfigPatch(patch = {}) {
  const reject = (adminDetail, userMessage = UI_COPY.admin.secretMaskedNotice) => ({
    valid: false,
    sanitizedPatch: {},
    error: new ApiError(userMessage, {
      status: 403,
      code: "FORBIDDEN",
      userMessage,
      adminDetail,
      retriable: false,
    }),
  });

  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return reject("中转配置更新参数必须为对象", "配置参数格式无效");
  }

  for (const key of Object.keys(patch)) {
    if (FORBIDDEN_RELAY_KEY_SET.has(key)) {
      return reject(`安全策略禁止通过配置接口提交敏感或已废弃字段: ${key}`);
    }
    if (key === "relayProvider" || key === "relay_provider") {
      const val = String(patch[key] ?? "").trim();
      if (val && val !== LOCKED_RELAY_PROVIDER) {
        return reject(
          `安全策略锁定仅允许 ${LOCKED_RELAY_PROVIDER}，拒绝切换为 ${val}`,
          "安全策略锁定仅允许本机 10808 纯流式中转模式，禁止切换至外部中转节点",
        );
      }
      continue;
    }
    if (key === "relayMode" || key === "relay_mode") {
      const val = String(patch[key] ?? "").trim();
      if (val && val !== LOCKED_RELAY_MODE) {
        return reject(
          `安全策略锁定仅允许 ${LOCKED_RELAY_MODE}，拒绝切换为 ${val}`,
          "安全策略锁定仅允许本机 10808 纯流式中转模式",
        );
      }
      continue;
    }
    if (ALLOWED_RELAY_KEY_SET.has(key)) {
      continue;
    }
    if (FORBIDDEN_RELAY_KEY_RE.test(key)) {
      return reject(`安全策略禁止通过配置接口提交敏感或已废弃字段: ${key}`);
    }
    return reject(`不允许修改未在白名单内的配置字段: ${key}`, "包含不支持的配置字段");
  }

  const sanitizedPatch = {};

  const hasStructuredProxy =
    patch.proxyMode !== undefined ||
    patch.proxy_mode !== undefined ||
    patch.proxyHost !== undefined ||
    patch.proxy_host !== undefined ||
    patch.proxyPort !== undefined ||
    patch.proxy_port !== undefined;

  if (hasStructuredProxy) {
    const mode = String(patch.proxyMode ?? patch.proxy_mode ?? "http").trim().toLowerCase();
    if (!["http", "https", "socks5h", "direct"].includes(mode)) {
      return reject("不支持的代理协议", "仅支持 HTTP、HTTPS、SOCKS5h 或直连模式");
    }
    sanitizedPatch.proxyMode = mode;
    if (mode !== "direct") {
      const host = String(patch.proxyHost ?? patch.proxy_host ?? "").trim();
      const portStr = String(patch.proxyPort ?? patch.proxy_port ?? "").trim();
      const portNum = Number(portStr);
      if (!host || /[\r\n\s/\\@#?\x00-\x1f\x7f]/.test(host)) {
        return reject("代理 IP / 主机无效", "请填写有效的代理 IP 或主机地址");
      }
      if (!portStr || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
        return reject("代理端口无效", "请填写有效的代理端口（1-65535）");
      }
      const username = String(patch.proxyUsername ?? patch.proxy_username ?? "").trim();
      const password = String(patch.proxyPassword ?? patch.proxy_password ?? "");
      const clearProxyPassword = Boolean(patch.clearProxyPassword ?? patch.clear_proxy_password ?? false);
      if (!username && password && !clearProxyPassword) {
        return reject("填写代理密码时必须填写用户名", "填写代理密码时请同时填写代理用户名");
      }
      sanitizedPatch.proxyHost = host;
      sanitizedPatch.proxyPort = String(portNum);
      sanitizedPatch.proxyUsername = username;
      if (password) sanitizedPatch.proxyPassword = password;
      if (clearProxyPassword) sanitizedPatch.clearProxyPassword = true;
      if (patch.keepExistingProxyPassword !== undefined || patch.keep_existing_proxy_password !== undefined) {
        sanitizedPatch.keepExistingProxyPassword = Boolean(
          patch.keepExistingProxyPassword ?? patch.keep_existing_proxy_password,
        );
      }
    }
  } else {
    const hasProxy = patch.defaultProxy !== undefined || patch.default_proxy !== undefined;
    if (hasProxy) {
      const rawProxy = patch.defaultProxy !== undefined ? patch.defaultProxy : patch.default_proxy;
      const checked = validateProxyUrlClient(rawProxy, { allowEmpty: false });
      if (!checked.valid) {
        return reject(checked.reason, checked.reason);
      }
      sanitizedPatch.defaultProxy = checked.value;
    }
  }

  const hasDomain = patch.siteDomain !== undefined || patch.site_domain !== undefined;
  if (hasDomain) {
    const rawDomain = patch.siteDomain !== undefined ? patch.siteDomain : patch.site_domain;
    const domain = String(rawDomain ?? "").trim();
    if (domain.length > 255 || /[\r\n\s\x00-\x1f\x7f]/.test(domain)) {
      return reject("站点域名包含非法字符或超过 255 字符", "站点域名格式无效");
    }
    sanitizedPatch.siteDomain = domain;
  }

  const hasChunk = patch.chunkSizeBytes !== undefined || patch.chunk_size_bytes !== undefined;
  if (hasChunk) {
    const rawChunk =
      patch.chunkSizeBytes !== undefined ? patch.chunkSizeBytes : patch.chunk_size_bytes;
    const num = Number(rawChunk);
    if (!Number.isInteger(num) || num < MIN_CHUNK_SIZE_BYTES || num > MAX_CHUNK_SIZE_BYTES) {
      return reject(
        `分片大小必须为 ${MIN_CHUNK_SIZE_BYTES}-${MAX_CHUNK_SIZE_BYTES} 之间的整数`,
        "分片大小必须在 1 MiB 至 64 MiB 之间",
      );
    }
    sanitizedPatch.chunkSizeBytes = num;
  }

  return {
    valid: true,
    sanitizedPatch,
    error: null,
  };
}

export function buildSlotBoundUsersMap(users = []) {
  const map = new Map();
  if (!Array.isArray(users)) return map;
  for (const item of users) {
    if (!item || typeof item !== "object") continue;
    const sid = String(item.slotId ?? item.slot_id ?? "").trim();
    if (!sid) continue;
    const list = map.get(sid) || [];
    list.push({
      id: String(item.id ?? ""),
      username: String(item.username ?? ""),
      role: item.role === "admin" ? "admin" : "user",
      enabled: Boolean(item.enabled),
    });
    map.set(sid, list);
  }
  return map;
}

function normalizeSlotItem(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id ?? raw.slotId ?? "").trim();
  if (!id) return null;
  const googleSignedIn = Boolean(raw.googleSignedIn ?? raw.signedIn);
  const loginState = String(raw.loginState ?? "idle");
  const loginInProgress = Boolean(
    raw.loginInProgress ||
      loginState === "remote_browser" ||
      loginState === "starting" ||
      loginState === "saving",
  );
  return {
    id,
    slotId: id,
    name: String(raw.name ?? id),
    description: String(raw.description ?? ""),
    enabled: raw.enabled === undefined ? true : Boolean(raw.enabled),
    proxyOverride: String(raw.proxyOverride ?? raw.proxy_override ?? ""),
    effectiveProxy: String(raw.effectiveProxy ?? DEFAULT_LOCAL_PROXY),
    boundUsersCount: Math.max(0, Number(raw.boundUsersCount) || 0),
    online: Boolean(raw.online ?? raw.ready ?? googleSignedIn),
    googleSignedIn,
    signedIn: googleSignedIn,
    googleAccount: String(raw.googleAccount ?? ""),
    loginLocked: Boolean(raw.loginLocked),
    loginInProgress,
    loginState,
    loginSessionId: raw.loginSessionId ? String(raw.loginSessionId) : null,
    queueDepth: Math.max(0, Number(raw.queueDepth) || 0),
    busy: Boolean(raw.busy),
    lastError: raw.lastError ? redactDiagnosticText(String(raw.lastError)) : "",
  };
}

function normalizeUserItem(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id ?? "").trim();
  if (!id) return null;
  const slotId = raw.slotId ?? raw.slot_id ?? null;
  const slotName = raw.slotName ?? raw.slot_name ?? null;
  return {
    id,
    username: String(raw.username ?? ""),
    role: raw.role === "admin" ? "admin" : "user",
    enabled: raw.enabled === undefined ? true : Boolean(raw.enabled),
    slotId: slotId ? String(slotId) : null,
    slotName: slotName ? String(slotName) : null,
    createdAt: String(raw.createdAt ?? raw.created_at ?? ""),
    updatedAt: String(raw.updatedAt ?? raw.updated_at ?? ""),
  };
}

function buildRemoteLoginHashForSlot(slotId, slotName = "") {
  const base = `#remote-login/${encodeURIComponent(String(slotId ?? "").trim())}`;
  const cleanName = String(slotName ?? "").trim();
  return cleanName ? `${base}?name=${encodeURIComponent(cleanName)}` : base;
}

function formatDateTimeShort(iso) {
  const s = String(iso ?? "").trim();
  if (!s) return "—";
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return s;
  return d.toISOString().replace("T", " ").slice(0, 19);
}

function formatChunkSizeLabel(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return "16 MiB";
  const mib = n / (1024 * 1024);
  return Number.isInteger(mib) ? `${mib} MiB` : `${mib.toFixed(1)} MiB`;
}

export function createAdminConsole({
  container = null,
  store = appStore,
  overlays = overlayManager,
  api = apiClient,
  doc = globalThis.document ?? null,
  win = globalThis.window ?? null,
  initialTab = "overview",
  broadcastChannelFactory = null,
  openWindowImpl = null,
  onOpenRemoteLogin = null,
  onUnauthorized = null,
  onBack = null,
  onStateChange = null,
} = {}) {
  let mountContainer = container;
  let mounted = false;
  let destroyed = false;
  let authorized = false;

  let activeTab = ADMIN_TABS.includes(initialTab) ? initialTab : "overview";
  let overview = null;
  let slots = [];
  let users = [];
  let relay = null;
  let proxyProbe = null;
  let proxyProbeInFlight = false;
  let relaySaving = false;
  let relayRotating = false;

  const loadingTabs = { overview: false, slots: false, users: false, relay: false };
  const tabErrors = { overview: null, slots: null, users: null, relay: null };
  const loadEpochs = { overview: 0, slots: 0, users: 0, relay: 0 };

  const busySlotIds = new Set();
  const busyUserIds = new Set();

  let activeSlotModalEl = null;
  let editingSlot = null;
  let slotModalError = "";
  let slotFormSubmitting = false;

  let activeUserModalEl = null;
  let editingUser = null;
  let userModalError = "";
  let userFormSubmitting = false;

  let relayFormDraft = null;
  let relayFormError = "";

  let unsubscribeStore = null;
  let broadcastChannel = null;
  let messageListenerAttached = false;

  function getCurrentUser() {
    return store?.getState?.()?.user ?? null;
  }

  function isCurrentUserAdmin() {
    return isStrictAdminUser(getCurrentUser());
  }

  function getCurrentUserId() {
    return String(getCurrentUser()?.id ?? "");
  }

  function notifyStateChange() {
    if (typeof onStateChange !== "function") return;
    try {
      onStateChange(getState());
    } catch {
      // 状态回调异常不影响主控台
    }
  }

  function clearAllInMemoryAdminData() {
    overview = null;
    slots = [];
    users = [];
    relay = null;
    proxyProbe = null;
    relayFormDraft = null;
    relayFormError = "";
    tabErrors.overview = null;
    tabErrors.slots = null;
    tabErrors.users = null;
    tabErrors.relay = null;
    loadingTabs.overview = false;
    loadingTabs.slots = false;
    loadingTabs.users = false;
    loadingTabs.relay = false;
    loadEpochs.overview += 1;
    loadEpochs.slots += 1;
    loadEpochs.users += 1;
    loadEpochs.relay += 1;
  }

  function clearNode(el) {
    if (!el) return;
    while (el.firstChild) {
      el.removeChild(el.firstChild);
    }
  }

  function createEl(tag, { className = "", text = "", attrs = null } = {}) {
    const el = doc.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null && text !== "") {
      el.textContent = String(text);
    }
    if (attrs && typeof attrs === "object") {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        el.setAttribute(k, v === true ? "" : String(v));
      }
    }
    return el;
  }

  function createIconSpan(iconKey, className = "gem-admin-icon") {
    const span = createEl("span", {
      className,
      attrs: { "aria-hidden": "true" },
    });
    const svg = Icons[iconKey] || "";
    if (svg) {
      span.innerHTML = svg;
    }
    return span;
  }

  function appendModalToHost(backdropEl) {
    if (!doc || !backdropEl) return;
    const host = doc.body || mountContainer;
    if (host && typeof host.appendChild === "function") {
      host.appendChild(backdropEl);
    }
  }

  function removeElementSafe(el) {
    if (!el) return;
    if (typeof el.remove === "function") {
      el.remove();
    } else if (el.parentNode && typeof el.parentNode.removeChild === "function") {
      el.parentNode.removeChild(el);
    }
  }

  function handleBackClick() {
    if (typeof onBack === "function") {
      onBack();
    } else if (typeof store?.setView === "function") {
      store.setView("chat");
    }
  }

  function revokeAccess(reason = "forbidden") {
    authorized = false;
    closeSlotModal();
    closeUserModal();
    clearAllInMemoryAdminData();
    render();
    notifyStateChange();
    if (typeof onUnauthorized === "function") {
      try {
        onUnauthorized({
          role: store?.getState?.()?.role ?? "guest",
          reason,
        });
      } catch {
        // 回调异常不外抛
      }
    }
  }

  function assertAdminOrRevoke(reason = "forbidden") {
    if (isCurrentUserAdmin()) {
      authorized = true;
      return true;
    }
    revokeAccess(reason);
    return false;
  }

  function formatErrorState(err, context = "") {
    const translated = translateError(err, { role: "admin", context });
    return {
      code: translated.code,
      message: translated.message,
      detail: translated.detail,
    };
  }

  async function loadOverview() {
    if (destroyed || !assertAdminOrRevoke()) return null;
    const epoch = (loadEpochs.overview += 1);
    loadingTabs.overview = true;
    tabErrors.overview = null;
    render();
    notifyStateChange();

    try {
      const res = await api.getAdminOverview();
      if (destroyed || epoch !== loadEpochs.overview || !isCurrentUserAdmin()) return null;
      const sanitizedRelay = res?.relay ? sanitizeRelayConfigForDisplay(res.relay) : relay;
      const normalizedSlots = Array.isArray(res?.slots)
        ? res.slots.map(normalizeSlotItem).filter(Boolean)
        : slots;

      overview = {
        service: String(res?.service ?? "gemini-native-relay-platform"),
        storagePolicy: String(res?.storagePolicy ?? DEFAULT_STORAGE_POLICY),
        relayMode: LOCKED_RELAY_MODE,
        proxy: res?.proxy ? formatProxyProbeResult(res.proxy, { role: "admin" }) : null,
        proxyUrl: String(res?.proxy?.url ?? sanitizedRelay?.defaultProxy ?? DEFAULT_LOCAL_PROXY),
        activeUploads: Math.max(0, Number(res?.activeUploads) || 0),
        queueDepth: Math.max(0, Number(res?.queueDepth ?? res?.totalQueued) || 0),
        usersCount: Math.max(0, Number(res?.usersCount) || 0),
        enabledUsersCount: Math.max(0, Number(res?.enabledUsersCount) || 0),
        slotsCount: Number.isFinite(Number(res?.slotsCount))
          ? Math.max(0, Number(res.slotsCount))
          : normalizedSlots.length,
        enabledSlotsCount: Number.isFinite(Number(res?.enabledSlotsCount))
          ? Math.max(0, Number(res.enabledSlotsCount))
          : normalizedSlots.filter((s) => s.enabled).length,
        signedInSlotsCount: Number.isFinite(Number(res?.signedInSlotsCount))
          ? Math.max(0, Number(res.signedInSlotsCount))
          : normalizedSlots.filter((s) => s.googleSignedIn).length,
        activeLoginsCount: Number.isFinite(Number(res?.activeLoginsCount))
          ? Math.max(0, Number(res.activeLoginsCount))
          : normalizedSlots.filter((s) => s.loginInProgress).length,
        checkedAt: String(res?.checkedAt ?? new Date().toISOString()),
      };

      if (Array.isArray(res?.slots)) {
        slots = normalizedSlots;
      }
      if (sanitizedRelay) {
        relay = sanitizedRelay;
        if (!relayFormDraft) {
          relayFormDraft = buildRelayDraftFromConfig(sanitizedRelay);
        }
      }
      if (overview.proxy && !proxyProbe) {
        proxyProbe = {
          ...overview.proxy,
          proxyUrl: overview.proxyUrl,
          checkedAt: overview.checkedAt,
        };
      }
      if (typeof store?.setRelayMeta === "function") {
        store.setRelayMeta({
          relayMode: LOCKED_RELAY_MODE,
          proxy: overview.proxyUrl,
          proxyReachable: overview.proxy ? overview.proxy.ok : null,
        });
      }
      tabErrors.overview = null;
      return overview;
    } catch (err) {
      if (destroyed || epoch !== loadEpochs.overview) return null;
      tabErrors.overview = formatErrorState(err, "overview");
      return null;
    } finally {
      if (epoch === loadEpochs.overview) {
        loadingTabs.overview = false;
        render();
        notifyStateChange();
      }
    }
  }

  async function loadSlots() {
    if (destroyed || !assertAdminOrRevoke()) return null;
    const epoch = (loadEpochs.slots += 1);
    loadingTabs.slots = true;
    tabErrors.slots = null;
    render();
    notifyStateChange();

    try {
      const res = await api.listAdminSlots();
      if (destroyed || epoch !== loadEpochs.slots || !isCurrentUserAdmin()) return null;
      const list = Array.isArray(res?.slots) ? res.slots : Array.isArray(res) ? res : [];
      slots = list.map(normalizeSlotItem).filter(Boolean);
      tabErrors.slots = null;
      return slots;
    } catch (err) {
      if (destroyed || epoch !== loadEpochs.slots) return null;
      tabErrors.slots = formatErrorState(err, "slots");
      return null;
    } finally {
      if (epoch === loadEpochs.slots) {
        loadingTabs.slots = false;
        render();
        notifyStateChange();
      }
    }
  }

  async function loadUsers() {
    if (destroyed || !assertAdminOrRevoke()) return null;
    const epoch = (loadEpochs.users += 1);
    loadingTabs.users = true;
    tabErrors.users = null;
    render();
    notifyStateChange();

    try {
      const res = await api.listAdminUsers();
      if (destroyed || epoch !== loadEpochs.users || !isCurrentUserAdmin()) return null;
      const list = Array.isArray(res?.users) ? res.users : Array.isArray(res) ? res : [];
      users = list.map(normalizeUserItem).filter(Boolean);
      tabErrors.users = null;
      return users;
    } catch (err) {
      if (destroyed || epoch !== loadEpochs.users) return null;
      tabErrors.users = formatErrorState(err, "users");
      return null;
    } finally {
      if (epoch === loadEpochs.users) {
        loadingTabs.users = false;
        render();
        notifyStateChange();
      }
    }
  }

  function buildRelayDraftFromConfig(cfg) {
    const pc = cfg?.proxyConfig || parseProxyFieldsClient(cfg?.defaultProxy || DEFAULT_LOCAL_PROXY);
    return {
      defaultProxy: cfg?.defaultProxy || DEFAULT_LOCAL_PROXY,
      proxyMode: pc.mode || "http",
      proxyHost: pc.host || "",
      proxyPort: pc.port || "",
      proxyUsername: pc.username || "",
      proxyPassword: "",
      hasPassword: Boolean(pc.hasPassword),
      clearProxyPassword: false,
      siteDomain: cfg?.siteDomain || "",
      chunkSizeBytes: String(cfg?.chunkSizeBytes || DEFAULT_CHUNK_SIZE_BYTES),
    };
  }

  async function loadRelayConfig() {
    if (destroyed || !assertAdminOrRevoke()) return null;
    const epoch = (loadEpochs.relay += 1);
    loadingTabs.relay = true;
    tabErrors.relay = null;
    render();
    notifyStateChange();

    try {
      const res = await api.getAdminRelayConfig();
      if (destroyed || epoch !== loadEpochs.relay || !isCurrentUserAdmin()) return null;
      relay = sanitizeRelayConfigForDisplay(res?.config ?? res ?? {});
      relayFormDraft = buildRelayDraftFromConfig(relay);
      relayFormError = "";
      tabErrors.relay = null;
      return relay;
    } catch (err) {
      if (destroyed || epoch !== loadEpochs.relay) return null;
      tabErrors.relay = formatErrorState(err, "relay");
      return null;
    } finally {
      if (epoch === loadEpochs.relay) {
        loadingTabs.relay = false;
        render();
        notifyStateChange();
      }
    }
  }

  async function refreshActiveTab() {
    if (destroyed || !assertAdminOrRevoke()) return false;
    if (activeTab === "overview") {
      const [ov] = await Promise.all([loadOverview(), users.length === 0 ? loadUsers() : null]);
      return Boolean(ov);
    }
    if (activeTab === "slots") {
      const [slotList] = await Promise.all([loadSlots(), loadUsers()]);
      return Boolean(slotList);
    }
    if (activeTab === "users") {
      const [userList] = await Promise.all([loadUsers(), slots.length === 0 ? loadSlots() : null]);
      return Boolean(userList);
    }
    if (activeTab === "relay") {
      const cfg = await loadRelayConfig();
      return Boolean(cfg);
    }
    return false;
  }

  async function refreshAll() {
    if (destroyed || !assertAdminOrRevoke()) return false;
    const results = await Promise.all([
      loadOverview(),
      loadSlots(),
      loadUsers(),
      loadRelayConfig(),
    ]);
    return results.some(Boolean);
  }

  async function setTab(tab) {
    if (destroyed || !assertAdminOrRevoke()) return false;
    const nextTab = ADMIN_TABS.includes(tab) ? tab : "overview";
    activeTab = nextTab;
    render();
    notifyStateChange();
    await refreshActiveTab();
    return true;
  }

  async function testProxy10808(proxyInput) {
    if (destroyed || !assertAdminOrRevoke()) {
      return formatProxyProbeResult({ ok: false, error: "无管理员权限" }, { role: "user" });
    }
    if (proxyProbeInFlight) {
      return (
        proxyProbe ||
        formatProxyProbeResult({ ok: false, error: "代理探活进行中" }, { role: "admin" })
      );
    }

    let requestPayload;
    let displayTarget = "";
    if (proxyInput && typeof proxyInput === "object" && !Array.isArray(proxyInput)) {
      const checkStructured = validateRelayConfigPatch({
        proxyMode: proxyInput.proxyMode,
        proxyHost: proxyInput.proxyHost,
        proxyPort: proxyInput.proxyPort,
        proxyUsername: proxyInput.proxyUsername,
        ...(proxyInput.proxyPassword ? { proxyPassword: proxyInput.proxyPassword } : {}),
        ...(proxyInput.clearProxyPassword ? { clearProxyPassword: true } : {}),
        keepExistingProxyPassword: !proxyInput.clearProxyPassword && !proxyInput.proxyPassword,
      });
      if (!checkStructured.valid) {
        const invalidRes = formatProxyProbeResult(
          { ok: false, error: checkStructured.error?.userMessage || "代理配置无效" },
          { role: "admin" },
        );
        proxyProbe = { ...invalidRes, proxyUrl: "", checkedAt: new Date().toISOString() };
        render();
        notifyStateChange();
        return invalidRes;
      }
      requestPayload = checkStructured.sanitizedPatch;
      displayTarget =
        requestPayload.proxyMode === "direct"
          ? "direct"
          : `${requestPayload.proxyMode}://${requestPayload.proxyHost}:${requestPayload.proxyPort}`;
    } else {
      const targetUrl = String(
        proxyInput ?? relayFormDraft?.defaultProxy ?? relay?.defaultProxy ?? DEFAULT_LOCAL_PROXY,
      ).trim();
      const checked = validateProxyUrlClient(targetUrl, { allowEmpty: false });
      if (!checked.valid) {
        const invalidRes = formatProxyProbeResult(
          { ok: false, error: checked.reason },
          { role: "admin" },
        );
        proxyProbe = { ...invalidRes, proxyUrl: targetUrl, checkedAt: new Date().toISOString() };
        render();
        notifyStateChange();
        return invalidRes;
      }
      requestPayload = { proxyUrl: checked.value };
      displayTarget = checked.value;
    }

    proxyProbeInFlight = true;
    render();
    notifyStateChange();

    try {
      const res = await api.testAdminProxy(requestPayload);
      if (destroyed || !isCurrentUserAdmin()) {
        return formatProxyProbeResult({ ok: false }, { role: "admin" });
      }
      const formatted = formatProxyProbeResult(res, { role: "admin" });
      proxyProbe = {
        ...formatted,
        proxyUrl: String(res?.proxyUrl ?? displayTarget),
        checkedAt: new Date().toISOString(),
      };
      if (overview) {
        overview = { ...overview, proxy: formatted, proxyUrl: proxyProbe.proxyUrl };
      }
      if (typeof store?.setRelayMeta === "function") {
        store.setRelayMeta({
          relayMode: LOCKED_RELAY_MODE,
          proxy: proxyProbe.proxyUrl,
          proxyReachable: formatted.ok,
        });
      }
      overlays?.toast?.(formatted.message, {
        type: formatted.ok ? "info" : "error",
        durationMs: 3200,
      });
      return formatted;
    } catch (err) {
      const formatted = formatProxyProbeResult(
        { ok: false, error: err?.adminDetail || err?.message || "" },
        { role: "admin" },
      );
      proxyProbe = {
        ...formatted,
        proxyUrl: displayTarget,
        checkedAt: new Date().toISOString(),
      };
      if (overview) {
        overview = { ...overview, proxy: formatted, proxyUrl: displayTarget };
      }
      overlays?.toast?.(formatted.message, { type: "error", durationMs: 3500 });
      return formatted;
    } finally {
      proxyProbeInFlight = false;
      render();
      notifyStateChange();
    }
  }

  function closeSlotModal() {
    if (activeSlotModalEl) {
      removeElementSafe(activeSlotModalEl);
      activeSlotModalEl = null;
    }
    editingSlot = null;
    slotModalError = "";
    slotFormSubmitting = false;
    if (overlays?.has?.(ADMIN_SLOT_MODAL_OVERLAY_ID)) {
      overlays.unregister(ADMIN_SLOT_MODAL_OVERLAY_ID);
    }
    notifyStateChange();
  }

  function openSlotModal(slotOrNull = null) {
    if (destroyed || !assertAdminOrRevoke()) return;
    closeSlotModal();
    editingSlot = slotOrNull ? normalizeSlotItem(slotOrNull) : null;
    slotModalError = "";
    slotFormSubmitting = false;

    let backdropEl = null;
    if (doc && typeof doc.createElement === "function") {
      backdropEl = buildSlotModalDom();
      activeSlotModalEl = backdropEl;
      appendModalToHost(backdropEl);
    }

    overlays?.register?.({
      id: ADMIN_SLOT_MODAL_OVERLAY_ID,
      type: OVERLAY_TYPES.MODAL,
      closeOnEsc: true,
      closeOnBackdrop: true,
      backdropEl,
      meta: { kind: "admin_slot_modal", slotId: editingSlot?.id || null },
      onClose: () => {
        if (activeSlotModalEl) {
          removeElementSafe(activeSlotModalEl);
          activeSlotModalEl = null;
        }
        editingSlot = null;
        slotModalError = "";
        slotFormSubmitting = false;
        notifyStateChange();
      },
    });
    notifyStateChange();
  }

  async function submitSlotForm(formData = {}, { slotId = null } = {}) {
    if (destroyed || !assertAdminOrRevoke()) {
      return { ok: false, error: formatErrorState({ status: 403, code: "FORBIDDEN" }) };
    }
    if (slotFormSubmitting) {
      return { ok: false, error: { code: "UPSTREAM_BUSY", message: UI_COPY.feedback.upstreamBusy } };
    }
    const targetId = String(slotId ?? editingSlot?.id ?? "").trim();
    const name = String(formData.name ?? "").trim();
    const description = String(formData.description ?? "").trim();
    const enabled = formData.enabled === undefined ? true : Boolean(formData.enabled);
    const rawProxyOverride = String(formData.proxyOverride ?? formData.proxy_override ?? "").trim();

    if (!name || name.length > 100) {
      slotModalError = "槽位名称不能为空且长度不能超过 100 个字符";
      updateSlotModalErrorDom();
      return { ok: false, error: { code: "FORBIDDEN", message: slotModalError } };
    }

    const proxyCheck = validateProxyUrlClient(rawProxyOverride, { allowEmpty: true });
    if (!proxyCheck.valid) {
      slotModalError = proxyCheck.reason;
      updateSlotModalErrorDom();
      return { ok: false, error: { code: "PROXY_10808_ERROR", message: proxyCheck.reason } };
    }

    slotFormSubmitting = true;
    slotModalError = "";
    updateSlotModalErrorDom();

    const payload = {
      name,
      description,
      enabled,
      proxyOverride: proxyCheck.value,
    };

    try {
      const res = targetId
        ? await api.updateAdminSlot(targetId, payload)
        : await api.createAdminSlot(payload);
      if (destroyed || !isCurrentUserAdmin()) return { ok: false };
      const savedSlot = normalizeSlotItem(res?.slot ?? null);
      closeSlotModal();
      overlays?.toast?.(UI_COPY.confirmToast.saved, { type: "info" });
      await Promise.all([loadSlots(), loadOverview()]);
      return { ok: true, slot: savedSlot };
    } catch (err) {
      const errState = formatErrorState(err, "mutation");
      slotModalError = errState.detail || errState.message;
      slotFormSubmitting = false;
      updateSlotModalErrorDom();
      overlays?.toast?.(UI_COPY.feedback.actionRollback, { type: "error" });
      return { ok: false, error: errState };
    }
  }

  async function startRemoteLogin(slotId, { slotName = "", email = "" } = {}) {
    if (destroyed || !assertAdminOrRevoke()) {
      return { ok: false, started: false, popupOpened: false, hash: "" };
    }
    const id = String(slotId ?? "").trim();
    if (!id || busySlotIds.has(id)) {
      return { ok: false, started: false, popupOpened: false, hash: "" };
    }

    const slotMeta = slots.find((s) => s.id === id);
    const resolvedName = String(slotName || slotMeta?.name || id);
    const hash = buildRemoteLoginHashForSlot(id, resolvedName);
    busySlotIds.add(id);
    render();
    notifyStateChange();

    try {
      await api.startSlotLogin(id, {
        openRemoteBrowser: true,
        email: String(email ?? "").trim(),
      });
      if (destroyed || !isCurrentUserAdmin()) {
        return { ok: false, started: false, popupOpened: false, hash };
      }

      let popupOpened = false;
      const baseOrigin =
        win?.location?.origin && win.location.origin !== "null"
          ? `${win.location.origin}${win.location.pathname || "/"}`
          : "/";
      const popupUrl = `${baseOrigin}${hash}`;

      if (typeof onOpenRemoteLogin === "function") {
        onOpenRemoteLogin({ slotId: id, slotName: resolvedName, hash, url: popupUrl });
        popupOpened = true;
      } else {
        const opener =
          typeof openWindowImpl === "function"
            ? openWindowImpl
            : typeof win?.open === "function"
              ? win.open.bind(win)
              : null;
        if (opener) {
          const openedWin = opener(
            popupUrl,
            `gemini_remote_login_${id}`,
            "width=1140,height=840,noopener=no",
          );
          popupOpened = Boolean(openedWin);
        }
        if (!popupOpened && typeof store?.setView === "function") {
          store.setView("remote-login", { slotId: id, slotName: resolvedName });
        }
      }

      overlays?.toast?.(ADMIN_EXTENDED_COPY.remoteLoginInProgress, {
        type: "info",
        durationMs: 3600,
      });
      await Promise.all([loadSlots(), loadOverview()]);
      return { ok: true, started: true, popupOpened, hash };
    } catch (err) {
      const errState = formatErrorState(err, "mutation");
      overlays?.toast?.(errState.message || UI_COPY.feedback.actionRollback, { type: "error" });
      return { ok: false, started: false, popupOpened: false, hash, error: errState };
    } finally {
      busySlotIds.delete(id);
      render();
      notifyStateChange();
    }
  }

  async function stopRemoteLogin(slotId) {
    if (destroyed || !assertAdminOrRevoke()) {
      return { ok: false };
    }
    const id = String(slotId ?? "").trim();
    if (!id || busySlotIds.has(id)) {
      return { ok: false };
    }

    busySlotIds.add(id);
    render();
    notifyStateChange();

    try {
      await api.stopSlotLogin(id, { useBeacon: false });
      if (destroyed || !isCurrentUserAdmin()) return { ok: false };
      overlays?.toast?.(UI_COPY.confirmToast.synced, { type: "info" });
      await Promise.all([loadSlots(), loadOverview()]);
      return { ok: true };
    } catch (err) {
      const errState = formatErrorState(err, "mutation");
      overlays?.toast?.(UI_COPY.feedback.actionRollback, { type: "error" });
      return { ok: false, error: errState };
    } finally {
      busySlotIds.delete(id);
      render();
      notifyStateChange();
    }
  }

  async function resetSlotLogin(slotId) {
    if (destroyed || !assertAdminOrRevoke()) {
      return { confirmed: false, ok: false };
    }
    const id = String(slotId ?? "").trim();
    if (!id || busySlotIds.has(id)) {
      return { confirmed: false, ok: false };
    }

    const confirmed = Boolean(await overlays.confirmHighRiskAction("resetSlotLogin"));
    if (!confirmed) {
      overlays?.toast?.(UI_COPY.confirmToast.actionCancelled, { type: "info", durationMs: 2000 });
      return { confirmed: false, ok: false };
    }

    busySlotIds.add(id);
    render();
    notifyStateChange();

    try {
      await api.resetAdminSlot(id);
      if (destroyed || !isCurrentUserAdmin()) return { confirmed: true, ok: false };
      overlays?.toast?.(UI_COPY.confirmToast.synced, { type: "info" });
      await Promise.all([loadSlots(), loadOverview()]);
      return { confirmed: true, ok: true };
    } catch (err) {
      const errState = formatErrorState(err, "mutation");
      overlays?.toast?.(UI_COPY.feedback.actionRollback, { type: "error" });
      return { confirmed: true, ok: false, error: errState };
    } finally {
      busySlotIds.delete(id);
      render();
      notifyStateChange();
    }
  }

  function closeUserModal() {
    if (activeUserModalEl) {
      const pwInput = activeUserModalEl.querySelector?.("input[name='password']");
      if (pwInput) pwInput.value = "";
      removeElementSafe(activeUserModalEl);
      activeUserModalEl = null;
    }
    editingUser = null;
    userModalError = "";
    userFormSubmitting = false;
    if (overlays?.has?.(ADMIN_USER_MODAL_OVERLAY_ID)) {
      overlays.unregister(ADMIN_USER_MODAL_OVERLAY_ID);
    }
    notifyStateChange();
  }

  function openUserModal(userOrNull = null) {
    if (destroyed || !assertAdminOrRevoke()) return;
    closeUserModal();
    editingUser = userOrNull ? normalizeUserItem(userOrNull) : null;
    userModalError = "";
    userFormSubmitting = false;

    let backdropEl = null;
    if (doc && typeof doc.createElement === "function") {
      backdropEl = buildUserModalDom();
      activeUserModalEl = backdropEl;
      appendModalToHost(backdropEl);
    }

    overlays?.register?.({
      id: ADMIN_USER_MODAL_OVERLAY_ID,
      type: OVERLAY_TYPES.MODAL,
      closeOnEsc: true,
      closeOnBackdrop: true,
      backdropEl,
      meta: { kind: "admin_user_modal", userId: editingUser?.id || null },
      onClose: () => {
        if (activeUserModalEl) {
          const pwInput = activeUserModalEl.querySelector?.("input[name='password']");
          if (pwInput) pwInput.value = "";
          removeElementSafe(activeUserModalEl);
          activeUserModalEl = null;
        }
        editingUser = null;
        userModalError = "";
        userFormSubmitting = false;
        notifyStateChange();
      },
    });
    notifyStateChange();
  }

  async function submitUserForm(formData = {}, { userId = null } = {}) {
    if (destroyed || !assertAdminOrRevoke()) {
      return { ok: false, error: formatErrorState({ status: 403, code: "FORBIDDEN" }) };
    }
    if (userFormSubmitting) {
      return { ok: false, error: { code: "UPSTREAM_BUSY", message: UI_COPY.feedback.upstreamBusy } };
    }
    const targetId = String(userId ?? editingUser?.id ?? "").trim();
    const isEdit = Boolean(targetId);
    const username = String(formData.username ?? "").trim();
    const password = String(formData.password ?? "");
    const role = String(formData.role ?? "user").trim();
    const enabled = formData.enabled === undefined ? true : Boolean(formData.enabled);
    const rawSlotId = String(formData.slotId ?? formData.slot_id ?? "").trim();
    const slotId = rawSlotId || null;

    if (!username || username.length > 100) {
      userModalError = "用户名不能为空且长度不能超过 100 个字符";
      updateUserModalErrorDom();
      return { ok: false, error: { code: "FORBIDDEN", message: userModalError } };
    }
    if (!VALID_ROLES.has(role)) {
      userModalError = "无效的用户角色，仅支持 user 或 admin";
      updateUserModalErrorDom();
      return { ok: false, error: { code: "FORBIDDEN", message: userModalError } };
    }
    if (!isEdit && password.length < 4) {
      userModalError = "新建用户密码长度至少为 4 位";
      updateUserModalErrorDom();
      return { ok: false, error: { code: "FORBIDDEN", message: userModalError } };
    }
    if (isEdit && password && password.length < 4) {
      userModalError = "新密码长度至少为 4 位";
      updateUserModalErrorDom();
      return { ok: false, error: { code: "FORBIDDEN", message: userModalError } };
    }
    if (isEdit && targetId === getCurrentUserId()) {
      if (!enabled) {
        userModalError = "不能停用当前登录的管理员账号";
        updateUserModalErrorDom();
        return { ok: false, error: { code: "FORBIDDEN", message: userModalError } };
      }
      if (role !== "admin") {
        userModalError = "不能降级当前登录的管理员账号权限";
        updateUserModalErrorDom();
        return { ok: false, error: { code: "FORBIDDEN", message: userModalError } };
      }
    }

    userFormSubmitting = true;
    userModalError = "";
    updateUserModalErrorDom();

    const payload = { username, role, enabled, slotId };
    if (password) {
      payload.password = password;
    }

    try {
      const res = isEdit
        ? await api.updateAdminUser(targetId, payload)
        : await api.createAdminUser(payload);
      if (destroyed || !isCurrentUserAdmin()) return { ok: false };
      const savedUser = normalizeUserItem(res?.user ?? null);
      closeUserModal();
      overlays?.toast?.(UI_COPY.confirmToast.saved, { type: "info" });
      await Promise.all([loadUsers(), loadOverview()]);
      return { ok: true, user: savedUser };
    } catch (err) {
      const errState = formatErrorState(err, "mutation");
      userModalError = errState.detail || errState.message;
      userFormSubmitting = false;
      updateUserModalErrorDom();
      overlays?.toast?.(UI_COPY.feedback.actionRollback, { type: "error" });
      return { ok: false, error: errState };
    }
  }

  async function toggleUserEnabled(userId) {
    if (destroyed || !assertAdminOrRevoke()) {
      return { ok: false };
    }
    const id = String(userId ?? "").trim();
    if (!id || busyUserIds.has(id)) return { ok: false };

    if (id === getCurrentUserId()) {
      const errState = {
        code: "FORBIDDEN",
        message: "不能停用当前登录的管理员账号",
        detail: "[FORBIDDEN] 不能停用当前登录的管理员账号",
      };
      overlays?.toast?.(errState.message, { type: "error" });
      return { ok: false, error: errState };
    }

    const idx = users.findIndex((u) => u.id === id);
    if (idx < 0) {
      return { ok: false, error: { code: "NOT_FOUND", message: "用户不存在" } };
    }

    const snapshot = users.map((u) => ({ ...u }));
    const nextEnabled = !users[idx].enabled;

    busyUserIds.add(id);
    users = users.map((u) => (u.id === id ? { ...u, enabled: nextEnabled } : u));
    render();
    notifyStateChange();

    try {
      const res = await api.updateAdminUser(id, { enabled: nextEnabled });
      if (destroyed || !isCurrentUserAdmin()) return { ok: false };
      const updated = normalizeUserItem(res?.user ?? null);
      if (updated) {
        users = users.map((u) => (u.id === id ? updated : u));
      }
      overlays?.toast?.(UI_COPY.confirmToast.saved, { type: "info" });
      await loadOverview();
      return { ok: true, user: updated || users.find((u) => u.id === id) };
    } catch (err) {
      users = snapshot;
      const errState = formatErrorState(err, "mutation");
      overlays?.toast?.(UI_COPY.feedback.actionRollback, { type: "error" });
      return { ok: false, rolledBack: true, error: errState };
    } finally {
      busyUserIds.delete(id);
      render();
      notifyStateChange();
    }
  }

  async function deleteUser(userId) {
    if (destroyed || !assertAdminOrRevoke()) {
      return { confirmed: false, ok: false };
    }
    const id = String(userId ?? "").trim();
    if (!id || busyUserIds.has(id)) {
      return { confirmed: false, ok: false };
    }

    if (id === getCurrentUserId()) {
      const errState = {
        code: "FORBIDDEN",
        message: "不能删除当前登录的管理员账号",
        detail: "[FORBIDDEN] 不能删除当前登录的管理员账号",
      };
      overlays?.toast?.(errState.message, { type: "error" });
      return { confirmed: false, ok: false, error: errState };
    }

    const confirmed = Boolean(await overlays.confirmHighRiskAction("deleteUser"));
    if (!confirmed) {
      overlays?.toast?.(UI_COPY.confirmToast.actionCancelled, { type: "info", durationMs: 2000 });
      return { confirmed: false, ok: false };
    }

    busyUserIds.add(id);
    render();
    notifyStateChange();

    try {
      await api.deleteAdminUser(id);
      if (destroyed || !isCurrentUserAdmin()) return { confirmed: true, ok: false };
      users = users.filter((u) => u.id !== id);
      overlays?.toast?.(UI_COPY.confirmToast.synced, { type: "info" });
      await Promise.all([loadUsers(), loadOverview()]);
      return { confirmed: true, ok: true };
    } catch (err) {
      const errState = formatErrorState(err, "mutation");
      overlays?.toast?.(UI_COPY.feedback.actionRollback, { type: "error" });
      return { confirmed: true, ok: false, error: errState };
    } finally {
      busyUserIds.delete(id);
      render();
      notifyStateChange();
    }
  }

  async function saveRelayConfig(patch = {}) {
    if (destroyed || !assertAdminOrRevoke()) {
      return { ok: false, error: formatErrorState({ status: 403, code: "FORBIDDEN" }) };
    }
    if (relaySaving) {
      return { ok: false, error: { code: "UPSTREAM_BUSY", message: UI_COPY.feedback.upstreamBusy } };
    }

    const validation = validateRelayConfigPatch(patch);
    if (!validation.valid) {
      const errState = formatErrorState(validation.error, "mutation");
      relayFormError = validation.error.userMessage || errState.message;
      render();
      notifyStateChange();
      overlays?.toast?.(relayFormError, { type: "error" });
      return {
        ok: false,
        error: {
          ...errState,
          status: 403,
          code: "FORBIDDEN",
          userMessage: validation.error.userMessage,
        },
      };
    }

    relaySaving = true;
    relayFormError = "";
    render();
    notifyStateChange();

    try {
      const res = await api.updateAdminRelayConfig(validation.sanitizedPatch);
      if (destroyed || !isCurrentUserAdmin()) return { ok: false };
      relay = sanitizeRelayConfigForDisplay(res?.config ?? res ?? {});
      relayFormDraft = buildRelayDraftFromConfig(relay);
      relayFormError = "";
      overlays?.toast?.(UI_COPY.admin.configUpdated, { type: "info" });
      return { ok: true, config: relay };
    } catch (err) {
      const errState = formatErrorState(err, "mutation");
      relayFormError = errState.detail || errState.message;
      overlays?.toast?.(UI_COPY.feedback.actionRollback, { type: "error" });
      return { ok: false, error: errState };
    } finally {
      relaySaving = false;
      render();
      notifyStateChange();
    }
  }

  async function rotateRelaySecret() {
    if (destroyed || !assertAdminOrRevoke()) {
      return { confirmed: false, ok: false };
    }
    if (relayRotating) {
      return { confirmed: false, ok: false };
    }

    const confirmed = Boolean(await overlays.confirmHighRiskAction("rotateRelaySecret"));
    if (!confirmed) {
      overlays?.toast?.(UI_COPY.confirmToast.actionCancelled, { type: "info", durationMs: 2000 });
      return { confirmed: false, ok: false };
    }

    relayRotating = true;
    render();
    notifyStateChange();

    try {
      const res = await api.rotateAdminRelaySecret();
      if (destroyed || !isCurrentUserAdmin()) return { confirmed: true, ok: false };
      relay = sanitizeRelayConfigForDisplay({
        ...(relay || {}),
        ...(res?.config || {}),
        relaySecretConfigured: true,
        relaySecretMasked: res?.relaySecretMasked ?? res?.config?.relaySecretMasked,
        relaySecretFingerprint:
          res?.relaySecretFingerprint ?? res?.config?.relaySecretFingerprint,
        relaySecretRotatedAt: res?.rotatedAt ?? res?.config?.relaySecretRotatedAt,
      });
      overlays?.toast?.(UI_COPY.admin.secretRotated, { type: "info" });
      return { confirmed: true, ok: true, config: relay };
    } catch (err) {
      const errState = formatErrorState(err, "mutation");
      overlays?.toast?.(UI_COPY.feedback.actionRollback, { type: "error" });
      return { confirmed: true, ok: false, error: errState };
    } finally {
      relayRotating = false;
      render();
      notifyStateChange();
    }
  }

  async function handleLoginCompleteEvent(payload = {}) {
    if (destroyed || !isCurrentUserAdmin()) return;
    overlays?.toast?.(ADMIN_EXTENDED_COPY.loginVerifiedSynced, {
      type: "info",
      durationMs: 3600,
    });
    await Promise.all([loadSlots(), loadOverview()]);
    if (payload?.slotId && typeof store?.setSlotStatus === "function") {
      const updated = slots.find((s) => s.id === payload.slotId);
      if (updated) {
        store.setSlotStatus({
          slotId: updated.id,
          googleSignedIn: updated.googleSignedIn,
          googleAccount: updated.googleAccount,
        });
      }
    }
  }

  function onCrossWindowMessage(ev) {
    if (destroyed || !isCurrentUserAdmin()) return;
    const expectedOrigin = win?.location?.origin;
    if (expectedOrigin && expectedOrigin !== "null" && ev?.origin && ev.origin !== expectedOrigin) {
      return;
    }
    const data = ev?.data;
    if (data && typeof data === "object" && data.type === "slot_login_complete") {
      void handleLoginCompleteEvent(data);
    }
  }

  function attachCrossWindowSync() {
    detachCrossWindowSync();
    const ChannelCtor =
      typeof broadcastChannelFactory === "function"
        ? broadcastChannelFactory
        : win?.BroadcastChannel ?? globalThis.BroadcastChannel ?? null;

    if (ChannelCtor) {
      try {
        broadcastChannel =
          typeof broadcastChannelFactory === "function"
            ? broadcastChannelFactory(ADMIN_LOGIN_BROADCAST_CHANNEL)
            : new ChannelCtor(ADMIN_LOGIN_BROADCAST_CHANNEL);
        if (broadcastChannel) {
          broadcastChannel.onmessage = (ev) => {
            const data = ev?.data ?? ev;
            if (data && typeof data === "object" && data.type === "slot_login_complete") {
              void handleLoginCompleteEvent(data);
            }
          };
        }
      } catch {
        broadcastChannel = null;
      }
    }

    if (win && typeof win.addEventListener === "function") {
      win.addEventListener("message", onCrossWindowMessage);
      messageListenerAttached = true;
    }
  }

  function detachCrossWindowSync() {
    if (broadcastChannel) {
      try {
        broadcastChannel.onmessage = null;
        broadcastChannel.close?.();
      } catch {
        // 忽略关闭异常
      }
      broadcastChannel = null;
    }
    if (messageListenerAttached && win && typeof win.removeEventListener === "function") {
      win.removeEventListener("message", onCrossWindowMessage);
      messageListenerAttached = false;
    }
  }

  // ==================== DOM 渲染辅助 ====================

  function updateSlotModalErrorDom() {
    if (!activeSlotModalEl) return;
    const errEl = activeSlotModalEl.querySelector?.("[data-modal-error]");
    if (errEl) {
      errEl.textContent = slotModalError;
      errEl.style.display = slotModalError ? "block" : "none";
    }
    const submitBtn = activeSlotModalEl.querySelector?.("button[type='submit']");
    if (submitBtn) submitBtn.disabled = slotFormSubmitting;
  }

  function updateUserModalErrorDom() {
    if (!activeUserModalEl) return;
    const errEl = activeUserModalEl.querySelector?.("[data-modal-error]");
    if (errEl) {
      errEl.textContent = userModalError;
      errEl.style.display = userModalError ? "block" : "none";
    }
    const submitBtn = activeUserModalEl.querySelector?.("button[type='submit']");
    if (submitBtn) submitBtn.disabled = userFormSubmitting;
  }

  function buildSlotModalDom() {
    const isEdit = Boolean(editingSlot);
    const backdrop = createEl("div", {
      className: "gem-admin-modal-backdrop",
      attrs: {
        role: "presentation",
        "data-overlay-backdrop": ADMIN_SLOT_MODAL_OVERLAY_ID,
      },
    });
    const card = createEl("div", {
      className: "gem-admin-modal-card",
      attrs: {
        role: "dialog",
        "aria-modal": "true",
        "aria-label": isEdit ? `${UI_COPY.workspace.edit}${UI_COPY.admin.slots}` : ADMIN_EXTENDED_COPY.createSlot,
      },
    });

    const head = createEl("div", { className: "gem-admin-modal-head" });
    head.appendChild(
      createEl("h3", {
        className: "gem-admin-modal-title",
        text: isEdit ? `${UI_COPY.workspace.edit} · ${editingSlot.name}` : ADMIN_EXTENDED_COPY.createSlot,
      }),
    );
    const closeBtn = createEl("button", {
      className: "gem-admin-icon-btn",
      attrs: { type: "button", "aria-label": UI_COPY.workspace.close },
    });
    closeBtn.appendChild(createIconSpan("close"));
    closeBtn.addEventListener("click", () => {
      void overlays?.close?.(ADMIN_SLOT_MODAL_OVERLAY_ID, "button");
    });
    head.appendChild(closeBtn);
    card.appendChild(head);

    const form = createEl("form", { className: "gem-admin-form" });

    const nameField = createEl("label", { className: "gem-admin-field" });
    nameField.appendChild(createEl("span", { className: "gem-admin-label", text: "槽位名称" }));
    const nameInput = createEl("input", {
      className: "gem-admin-input",
      attrs: {
        type: "text",
        name: "name",
        maxlength: "100",
        required: true,
        placeholder: "例如：Gemini-Slot-1",
      },
    });
    nameInput.value = editingSlot?.name || "";
    nameField.appendChild(nameInput);
    form.appendChild(nameField);

    const descField = createEl("label", { className: "gem-admin-field" });
    descField.appendChild(createEl("span", { className: "gem-admin-label", text: "备注说明（可选）" }));
    const descInput = createEl("input", {
      className: "gem-admin-input",
      attrs: { type: "text", name: "description", placeholder: "记录用途或归属分组" },
    });
    descInput.value = editingSlot?.description || "";
    descField.appendChild(descInput);
    form.appendChild(descField);

    const proxyField = createEl("label", { className: "gem-admin-field" });
    proxyField.appendChild(
      createEl("span", {
        className: "gem-admin-label",
        text: "代理覆盖地址（留空默认使用本机 10808）",
      }),
    );
    const proxyInput = createEl("input", {
      className: "gem-admin-input",
      attrs: {
        type: "text",
        name: "proxyOverride",
        placeholder: DEFAULT_LOCAL_PROXY,
      },
    });
    proxyInput.value = editingSlot?.proxyOverride || "";
    proxyField.appendChild(proxyInput);
    form.appendChild(proxyField);

    const checkWrap = createEl("label", { className: "gem-admin-checkbox-row" });
    const enabledCheck = createEl("input", {
      attrs: { type: "checkbox", name: "enabled" },
    });
    enabledCheck.checked = editingSlot ? Boolean(editingSlot.enabled) : true;
    checkWrap.appendChild(enabledCheck);
    checkWrap.appendChild(createEl("span", { text: UI_COPY.workspace.enabled }));
    form.appendChild(checkWrap);

    const errBox = createEl("div", {
      className: "gem-admin-form-error",
      attrs: { "data-modal-error": "true", role: "alert" },
    });
    errBox.style.display = "none";
    form.appendChild(errBox);

    const actions = createEl("div", { className: "gem-admin-modal-actions" });
    const cancelBtn = createEl("button", {
      className: "gem-admin-btn is-secondary",
      text: UI_COPY.confirmToast.cancel,
      attrs: { type: "button" },
    });
    cancelBtn.addEventListener("click", () => {
      void overlays?.close?.(ADMIN_SLOT_MODAL_OVERLAY_ID, "button");
    });
    const saveBtn = createEl("button", {
      className: "gem-admin-btn is-primary",
      text: UI_COPY.workspace.save,
      attrs: { type: "submit" },
    });
    actions.appendChild(cancelBtn);
    actions.appendChild(saveBtn);
    form.appendChild(actions);

    form.addEventListener("submit", (ev) => {
      ev.preventDefault?.();
      void submitSlotForm(
        {
          name: nameInput.value,
          description: descInput.value,
          proxyOverride: proxyInput.value,
          enabled: Boolean(enabledCheck.checked),
        },
        { slotId: editingSlot?.id || null },
      );
    });

    card.appendChild(form);
    backdrop.appendChild(card);
    return backdrop;
  }

  function buildUserModalDom() {
    const isEdit = Boolean(editingUser);
    const isSelf = isEdit && editingUser.id === getCurrentUserId();
    const backdrop = createEl("div", {
      className: "gem-admin-modal-backdrop",
      attrs: {
        role: "presentation",
        "data-overlay-backdrop": ADMIN_USER_MODAL_OVERLAY_ID,
      },
    });
    const card = createEl("div", {
      className: "gem-admin-modal-card",
      attrs: {
        role: "dialog",
        "aria-modal": "true",
        "aria-label": isEdit ? `${UI_COPY.workspace.edit}${UI_COPY.admin.users}` : ADMIN_EXTENDED_COPY.createUser,
      },
    });

    const head = createEl("div", { className: "gem-admin-modal-head" });
    head.appendChild(
      createEl("h3", {
        className: "gem-admin-modal-title",
        text: isEdit ? `${UI_COPY.workspace.edit} · ${editingUser.username}` : ADMIN_EXTENDED_COPY.createUser,
      }),
    );
    const closeBtn = createEl("button", {
      className: "gem-admin-icon-btn",
      attrs: { type: "button", "aria-label": UI_COPY.workspace.close },
    });
    closeBtn.appendChild(createIconSpan("close"));
    closeBtn.addEventListener("click", () => {
      void overlays?.close?.(ADMIN_USER_MODAL_OVERLAY_ID, "button");
    });
    head.appendChild(closeBtn);
    card.appendChild(head);

    const form = createEl("form", { className: "gem-admin-form" });

    const nameField = createEl("label", { className: "gem-admin-field" });
    nameField.appendChild(createEl("span", { className: "gem-admin-label", text: "用户名" }));
    const nameInput = createEl("input", {
      className: "gem-admin-input",
      attrs: {
        type: "text",
        name: "username",
        maxlength: "100",
        required: true,
        autocomplete: "off",
      },
    });
    nameInput.value = editingUser?.username || "";
    nameField.appendChild(nameInput);
    form.appendChild(nameField);

    const pwField = createEl("label", { className: "gem-admin-field" });
    pwField.appendChild(
      createEl("span", {
        className: "gem-admin-label",
        text: isEdit ? "重置密码（留空不修改）" : "登录密码（至少 4 位）",
      }),
    );
    const pwInput = createEl("input", {
      className: "gem-admin-input",
      attrs: {
        type: "password",
        name: "password",
        autocomplete: "new-password",
        placeholder: isEdit ? "留空保持原密码不变" : "请输入初始登录密码",
      },
    });
    pwInput.value = "";
    pwField.appendChild(pwInput);
    form.appendChild(pwField);

    const roleField = createEl("label", { className: "gem-admin-field" });
    roleField.appendChild(createEl("span", { className: "gem-admin-label", text: "账号角色" }));
    const roleSelect = createEl("select", {
      className: "gem-admin-select",
      attrs: { name: "role" },
    });
    const optUser = createEl("option", { text: "普通用户（user）", attrs: { value: "user" } });
    const optAdmin = createEl("option", { text: "管理员（admin）", attrs: { value: "admin" } });
    roleSelect.appendChild(optUser);
    roleSelect.appendChild(optAdmin);
    roleSelect.value = editingUser?.role || "user";
    if (isSelf) roleSelect.disabled = true;
    roleField.appendChild(roleSelect);
    form.appendChild(roleField);

    const slotField = createEl("label", { className: "gem-admin-field" });
    slotField.appendChild(createEl("span", { className: "gem-admin-label", text: "绑定账号槽位" }));
    const slotSelect = createEl("select", {
      className: "gem-admin-select",
      attrs: { name: "slotId" },
    });
    slotSelect.appendChild(createEl("option", { text: "未绑定槽位", attrs: { value: "" } }));
    for (const s of slots) {
      slotSelect.appendChild(
        createEl("option", {
          text: `${s.name}（${s.googleSignedIn ? UI_COPY.admin.loggedIn : UI_COPY.admin.notLoggedIn}）`,
          attrs: { value: s.id },
        }),
      );
    }
    slotSelect.value = editingUser?.slotId || "";
    slotField.appendChild(slotSelect);
    form.appendChild(slotField);

    const checkWrap = createEl("label", { className: "gem-admin-checkbox-row" });
    const enabledCheck = createEl("input", {
      attrs: { type: "checkbox", name: "enabled" },
    });
    enabledCheck.checked = editingUser ? Boolean(editingUser.enabled) : true;
    if (isSelf) enabledCheck.disabled = true;
    checkWrap.appendChild(enabledCheck);
    checkWrap.appendChild(createEl("span", { text: UI_COPY.workspace.enabled }));
    form.appendChild(checkWrap);

    const errBox = createEl("div", {
      className: "gem-admin-form-error",
      attrs: { "data-modal-error": "true", role: "alert" },
    });
    errBox.style.display = "none";
    form.appendChild(errBox);

    const actions = createEl("div", { className: "gem-admin-modal-actions" });
    const cancelBtn = createEl("button", {
      className: "gem-admin-btn is-secondary",
      text: UI_COPY.confirmToast.cancel,
      attrs: { type: "button" },
    });
    cancelBtn.addEventListener("click", () => {
      void overlays?.close?.(ADMIN_USER_MODAL_OVERLAY_ID, "button");
    });
    const saveBtn = createEl("button", {
      className: "gem-admin-btn is-primary",
      text: UI_COPY.workspace.save,
      attrs: { type: "submit" },
    });
    actions.appendChild(cancelBtn);
    actions.appendChild(saveBtn);
    form.appendChild(actions);

    form.addEventListener("submit", (ev) => {
      ev.preventDefault?.();
      const rawPw = pwInput.value;
      pwInput.value = "";
      void submitUserForm(
        {
          username: nameInput.value,
          password: rawPw,
          role: roleSelect.value,
          slotId: slotSelect.value,
          enabled: Boolean(enabledCheck.checked),
        },
        { userId: editingUser?.id || null },
      );
    });

    card.appendChild(form);
    backdrop.appendChild(card);
    return backdrop;
  }

  function renderErrorStrip(errState, onRetry) {
    const strip = createEl("div", {
      className: "gem-admin-error-strip",
      attrs: { role: "alert", "data-admin-error-strip": "true" },
    });
    const textWrap = createEl("div", { className: "gem-admin-error-copy" });
    textWrap.appendChild(createEl("strong", { text: errState.message }));
    if (errState.detail) {
      textWrap.appendChild(
        createEl("span", { className: "gem-admin-error-detail", text: errState.detail }),
      );
    }
    strip.appendChild(textWrap);
    const retryBtn = createEl("button", {
      className: "gem-admin-btn is-secondary is-sm",
      text: UI_COPY.feedback.clickToRetry,
      attrs: { type: "button", "data-admin-action": "retry-tab" },
    });
    retryBtn.addEventListener("click", () => {
      void onRetry();
    });
    strip.appendChild(retryBtn);
    return strip;
  }

  function renderForbiddenView() {
    const wrap = createEl("section", {
      className: "gem-admin-forbidden-wrap",
      attrs: { "data-admin-forbidden": "true", role: "alert" },
    });
    const card = createEl("div", { className: "gem-admin-forbidden-card" });
    const iconBox = createEl("div", { className: "gem-admin-forbidden-icon" });
    iconBox.appendChild(createIconSpan("shield"));
    card.appendChild(iconBox);
    card.appendChild(
      createEl("h2", {
        className: "gem-admin-forbidden-title",
        text: ADMIN_EXTENDED_COPY.forbiddenTitle,
      }),
    );
    card.appendChild(
      createEl("p", {
        className: "gem-admin-forbidden-desc",
        text: ADMIN_EXTENDED_COPY.forbiddenDesc,
      }),
    );
    const backBtn = createEl("button", {
      className: "gem-admin-btn is-primary",
      text: UI_COPY.workspace.back,
      attrs: { type: "button", "data-admin-action": "back" },
    });
    backBtn.addEventListener("click", handleBackClick);
    card.appendChild(backBtn);
    wrap.appendChild(card);
    return wrap;
  }

  function renderOverviewTab() {
    const panel = createEl("div", {
      className: "gem-admin-panel",
      attrs: { "data-admin-panel": "overview" },
    });

    if (tabErrors.overview) {
      panel.appendChild(renderErrorStrip(tabErrors.overview, loadOverview));
    }

    const activeProbe = proxyProbe || overview?.proxy || null;
    const isProxyHealthy = Boolean(activeProbe?.ok);

    const banner = createEl("div", {
      className: `gem-admin-health-banner ${
        proxyProbeInFlight ? "is-checking" : activeProbe ? (isProxyHealthy ? "is-ok" : "is-error") : ""
      }`,
      attrs: { "data-admin-proxy-banner": "true" },
    });
    const bannerMain = createEl("div", { className: "gem-admin-health-main" });
    const badge = createEl("span", {
      className: `gem-admin-badge ${
        proxyProbeInFlight ? "is-amber" : activeProbe ? (isProxyHealthy ? "is-green" : "is-red") : "is-neutral"
      }`,
    });
    badge.appendChild(createEl("span", { className: "gem-admin-dot" }));
    badge.appendChild(
      createEl("span", {
        text: activeProbe
          ? activeProbe.statusLabel
          : loadingTabs.overview
            ? "检测中…"
            : UI_COPY.admin.statusAbnormal,
      }),
    );
    bannerMain.appendChild(badge);
    bannerMain.appendChild(
      createEl("span", {
        className: "gem-admin-health-msg",
        text: activeProbe
          ? activeProbe.message
          : "正在读取本机 10808 纯流式中转通道状态…",
      }),
    );
    if (activeProbe && !activeProbe.ok && activeProbe.detail) {
      bannerMain.appendChild(
        createEl("span", { className: "gem-admin-health-detail", text: activeProbe.detail }),
      );
    }
    banner.appendChild(bannerMain);

    const probeBtn = createEl("button", {
      className: "gem-admin-btn is-secondary is-sm",
      attrs: {
        type: "button",
        "data-admin-action": "test-proxy",
        disabled: proxyProbeInFlight,
      },
    });
    probeBtn.appendChild(createIconSpan("bolt"));
    probeBtn.appendChild(createEl("span", { text: UI_COPY.admin.testProxy10808 }));
    probeBtn.addEventListener("click", () => {
      void testProxy10808();
    });
    banner.appendChild(probeBtn);
    panel.appendChild(banner);

    const kpiGrid = createEl("div", { className: "gem-admin-kpi-grid" });
    const kpis = [
      {
        label: "服务与 10808 通道",
        value: activeProbe ? activeProbe.statusLabel : "—",
        sub: `${overview?.proxyUrl || relay?.defaultProxy || DEFAULT_LOCAL_PROXY} · ${LOCKED_RELAY_MODE}`,
        tone: activeProbe ? (isProxyHealthy ? "green" : "red") : "neutral",
      },
      {
        label: "已登录 / 在线槽位",
        value: `${overview?.signedInSlotsCount ?? slots.filter((s) => s.googleSignedIn).length} / ${overview?.slotsCount ?? slots.length}`,
        sub: `已启用 ${overview?.enabledSlotsCount ?? slots.filter((s) => s.enabled).length} 个 · 登录中 ${overview?.activeLoginsCount ?? slots.filter((s) => s.loginInProgress).length} 个`,
        tone:
          (overview?.slotsCount ?? slots.length) > 0 &&
          (overview?.signedInSlotsCount ?? slots.filter((s) => s.googleSignedIn).length) > 0
            ? "green"
            : "amber",
      },
      {
        label: "活跃流式上传",
        value: String(overview?.activeUploads ?? 0),
        sub: "纯流式零落盘（O(1) 内存背压）",
        tone: "neutral",
      },
      {
        label: "排队任务概览",
        value: String(overview?.queueDepth ?? 0),
        sub: `已启用用户 ${overview?.enabledUsersCount ?? users.filter((u) => u.enabled).length} / ${overview?.usersCount ?? users.length}`,
        tone: (overview?.queueDepth ?? 0) > 0 ? "amber" : "neutral",
      },
    ];

    for (const kpi of kpis) {
      const card = createEl("div", { className: `gem-admin-kpi-card is-${kpi.tone}` });
      card.appendChild(createEl("div", { className: "gem-admin-kpi-label", text: kpi.label }));
      card.appendChild(createEl("div", { className: "gem-admin-kpi-value", text: kpi.value }));
      card.appendChild(createEl("div", { className: "gem-admin-kpi-sub", text: kpi.sub }));
      kpiGrid.appendChild(card);
    }
    panel.appendChild(kpiGrid);

    const unauthSlots = slots.filter((s) => s.enabled && !s.googleSignedIn);
    if (unauthSlots.length > 0) {
      const alertStrip = createEl("div", {
        className: "gem-admin-alert-strip",
        attrs: { "data-admin-unauth-guide": "true" },
      });
      const alertCopy = createEl("div", { className: "gem-admin-alert-copy" });
      alertCopy.appendChild(
        createEl("strong", {
          text: `发现 ${unauthSlots.length} 个未登录或登录失效的账号槽位，请及时引导验证`,
        }),
      );
      alertCopy.appendChild(
        createEl("span", {
          text: unauthSlots.map((s) => s.name).join("、"),
        }),
      );
      alertStrip.appendChild(alertCopy);

      const guideActions = createEl("div", { className: "gem-admin-alert-actions" });
      for (const s of unauthSlots) {
        const label = getSlotPrimaryLoginActionLabel(s);
        const btn = createEl("button", {
          className: "gem-admin-btn is-primary is-sm",
          text: `${s.name} · ${label}`,
          attrs: {
            type: "button",
            "data-admin-slot-guide": s.id,
            disabled: busySlotIds.has(s.id),
          },
        });
        btn.addEventListener("click", () => {
          if (s.loginInProgress) {
            void stopRemoteLogin(s.id);
          } else {
            void startRemoteLogin(s.id, { slotName: s.name });
          }
        });
        guideActions.appendChild(btn);
      }
      alertStrip.appendChild(guideActions);
      panel.appendChild(alertStrip);
    }

    return panel;
  }

  function renderSlotsTab() {
    const panel = createEl("div", {
      className: "gem-admin-panel",
      attrs: { "data-admin-panel": "slots" },
    });

    if (tabErrors.slots) {
      panel.appendChild(renderErrorStrip(tabErrors.slots, loadSlots));
    }

    const toolbar = createEl("div", { className: "gem-admin-toolbar" });
    toolbar.appendChild(
      createEl("div", {
        className: "gem-admin-section-title",
        text: `${UI_COPY.admin.slots}（${slots.length}）`,
      }),
    );
    const barActions = createEl("div", { className: "gem-admin-toolbar-actions" });
    const refreshBtn = createEl("button", {
      className: "gem-admin-btn is-secondary is-sm",
      attrs: { type: "button", disabled: loadingTabs.slots },
    });
    refreshBtn.appendChild(createIconSpan("refresh"));
    refreshBtn.appendChild(createEl("span", { text: UI_COPY.workspace.refreshNow }));
    refreshBtn.addEventListener("click", () => {
      void loadSlots();
    });
    const addBtn = createEl("button", {
      className: "gem-admin-btn is-primary is-sm",
      attrs: { type: "button", "data-admin-action": "create-slot" },
    });
    addBtn.appendChild(createIconSpan("plus"));
    addBtn.appendChild(createEl("span", { text: ADMIN_EXTENDED_COPY.createSlot }));
    addBtn.addEventListener("click", () => openSlotModal(null));
    barActions.appendChild(refreshBtn);
    barActions.appendChild(addBtn);
    toolbar.appendChild(barActions);
    panel.appendChild(toolbar);

    const boundMap = buildSlotBoundUsersMap(users);
    const grid = createEl("div", { className: "gem-admin-slot-grid" });

    if (slots.length === 0) {
      grid.appendChild(
        createEl("div", {
          className: "gem-admin-empty-box",
          text: loadingTabs.slots ? "正在加载账号槽位…" : "暂无账号槽位，点击“新建槽位”添加。",
        }),
      );
    }

    for (const slot of slots) {
      const card = createEl("article", {
        className: "gem-admin-slot-card",
        attrs: { "data-slot-id": slot.id },
      });

      const head = createEl("div", { className: "gem-admin-slot-head" });
      const titleWrap = createEl("div", { className: "gem-admin-slot-title-wrap" });
      titleWrap.appendChild(createEl("h3", { className: "gem-admin-slot-name", text: slot.name }));
      titleWrap.appendChild(createEl("code", { className: "gem-admin-code-chip", text: slot.id }));
      head.appendChild(titleWrap);

      const badges = createEl("div", { className: "gem-admin-badge-group" });
      const loginBadge = createEl("span", {
        className: `gem-admin-badge ${
          slot.loginInProgress ? "is-amber" : slot.googleSignedIn ? "is-green" : "is-red"
        }`,
        attrs: { "data-slot-login-badge": slot.id },
      });
      loginBadge.appendChild(
        createEl("span", {
          className: `gem-admin-dot ${slot.loginInProgress ? "is-pulse" : ""}`,
        }),
      );
      loginBadge.appendChild(
        createEl("span", {
          text: slot.loginInProgress
            ? "远程登录中"
            : slot.googleSignedIn
              ? UI_COPY.admin.loggedIn
              : UI_COPY.admin.notLoggedIn,
        }),
      );
      badges.appendChild(loginBadge);

      badges.appendChild(
        createEl("span", {
          className: `gem-admin-badge ${slot.enabled ? "is-neutral" : "is-red"}`,
          text: slot.enabled ? UI_COPY.workspace.enabled : UI_COPY.workspace.disabled,
        }),
      );
      head.appendChild(badges);
      card.appendChild(head);

      const metaList = createEl("div", { className: "gem-admin-slot-meta" });
      metaList.appendChild(
        createEl("div", {
          className: "gem-admin-meta-item",
          text: `排队任务：${slot.queueDepth} · 代理通道：${slot.effectiveProxy}`,
        }),
      );
      if (slot.googleAccount) {
        metaList.appendChild(
          createEl("div", {
            className: "gem-admin-meta-item",
            text: `已登录账号：${slot.googleAccount}`,
          }),
        );
      }
      if (slot.lastError) {
        metaList.appendChild(
          createEl("div", {
            className: "gem-admin-meta-item is-error",
            text: `诊断提示：${slot.lastError}`,
          }),
        );
      }

      const boundUsers = boundMap.get(slot.id) || [];
      const boundRow = createEl("div", { className: "gem-admin-bound-users" });
      boundRow.appendChild(
        createEl("span", {
          className: "gem-admin-bound-label",
          text: `绑定用户（${boundUsers.length || slot.boundUsersCount}）：`,
        }),
      );
      if (boundUsers.length > 0) {
        for (const u of boundUsers) {
          boundRow.appendChild(
            createEl("span", {
              className: `gem-admin-user-chip ${u.enabled ? "" : "is-disabled"}`,
              text: `${u.username}${u.role === "admin" ? " (管理员)" : ""}`,
            }),
          );
        }
      } else {
        boundRow.appendChild(
          createEl("span", { className: "gem-admin-muted", text: "暂无绑定成员" }),
        );
      }
      metaList.appendChild(boundRow);
      card.appendChild(metaList);

      const actions = createEl("div", { className: "gem-admin-slot-actions" });
      const primaryLabel = getSlotPrimaryLoginActionLabel(slot);
      const isBusy = busySlotIds.has(slot.id);

      const loginBtn = createEl("button", {
        className: `gem-admin-btn is-sm ${slot.loginInProgress ? "is-amber" : "is-primary"}`,
        attrs: {
          type: "button",
          "data-admin-slot-login": slot.id,
          disabled: isBusy || !slot.enabled,
        },
      });
      loginBtn.appendChild(createIconSpan(slot.loginInProgress ? "stop" : "monitor"));
      loginBtn.appendChild(createEl("span", { text: primaryLabel }));
      loginBtn.addEventListener("click", () => {
        if (slot.loginInProgress) {
          void stopRemoteLogin(slot.id);
        } else {
          void startRemoteLogin(slot.id, { slotName: slot.name });
        }
      });
      actions.appendChild(loginBtn);

      const editBtn = createEl("button", {
        className: "gem-admin-btn is-secondary is-sm",
        attrs: { type: "button", "data-admin-slot-edit": slot.id, disabled: isBusy },
      });
      editBtn.appendChild(createIconSpan("pencil"));
      editBtn.appendChild(createEl("span", { text: UI_COPY.workspace.edit }));
      editBtn.addEventListener("click", () => openSlotModal(slot));
      actions.appendChild(editBtn);

      const resetBtn = createEl("button", {
        className: "gem-admin-btn is-danger is-sm",
        attrs: { type: "button", "data-admin-slot-reset": slot.id, disabled: isBusy },
      });
      resetBtn.appendChild(createIconSpan("redo"));
      resetBtn.appendChild(createEl("span", { text: ADMIN_EXTENDED_COPY.resetLoginState }));
      resetBtn.addEventListener("click", () => {
        void resetSlotLogin(slot.id);
      });
      actions.appendChild(resetBtn);

      card.appendChild(actions);
      grid.appendChild(card);
    }

    panel.appendChild(grid);
    return panel;
  }

  function renderUsersTab() {
    const panel = createEl("div", {
      className: "gem-admin-panel",
      attrs: { "data-admin-panel": "users" },
    });

    if (tabErrors.users) {
      panel.appendChild(renderErrorStrip(tabErrors.users, loadUsers));
    }

    const toolbar = createEl("div", { className: "gem-admin-toolbar" });
    toolbar.appendChild(
      createEl("div", {
        className: "gem-admin-section-title",
        text: `${UI_COPY.admin.users}（${users.length}）`,
      }),
    );
    const barActions = createEl("div", { className: "gem-admin-toolbar-actions" });
    const refreshBtn = createEl("button", {
      className: "gem-admin-btn is-secondary is-sm",
      attrs: { type: "button", disabled: loadingTabs.users },
    });
    refreshBtn.appendChild(createIconSpan("refresh"));
    refreshBtn.appendChild(createEl("span", { text: UI_COPY.workspace.refreshNow }));
    refreshBtn.addEventListener("click", () => {
      void loadUsers();
    });
    const addBtn = createEl("button", {
      className: "gem-admin-btn is-primary is-sm",
      attrs: { type: "button", "data-admin-action": "create-user" },
    });
    addBtn.appendChild(createIconSpan("plus"));
    addBtn.appendChild(createEl("span", { text: ADMIN_EXTENDED_COPY.createUser }));
    addBtn.addEventListener("click", () => openUserModal(null));
    barActions.appendChild(refreshBtn);
    barActions.appendChild(addBtn);
    toolbar.appendChild(barActions);
    panel.appendChild(toolbar);

    const tableWrap = createEl("div", { className: "gem-admin-table-wrap" });
    const table = createEl("table", { className: "gem-admin-table" });

    const thead = createEl("thead");
    const headRow = createEl("tr");
    for (const label of ["用户名", "角色", "绑定槽位", "状态", "操作"]) {
      headRow.appendChild(createEl("th", { text: label }));
    }
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = createEl("tbody");
    const currentId = getCurrentUserId();

    if (users.length === 0) {
      const emptyTr = createEl("tr");
      const emptyTd = createEl("td", {
        className: "gem-admin-table-empty",
        text: loadingTabs.users ? "正在加载用户列表…" : "暂无用户记录",
        attrs: { colspan: "5" },
      });
      emptyTr.appendChild(emptyTd);
      tbody.appendChild(emptyTr);
    }

    for (const user of users) {
      const isSelf = user.id === currentId;
      const isBusy = busyUserIds.has(user.id);
      const tr = createEl("tr", { attrs: { "data-user-id": user.id } });

      const tdName = createEl("td", { attrs: { "data-label": "用户名" } });
      tdName.appendChild(createEl("strong", { text: user.username }));
      if (isSelf) {
        tdName.appendChild(
          createEl("span", { className: "gem-admin-self-tag", text: "当前账号" }),
        );
      }
      tr.appendChild(tdName);

      const tdRole = createEl("td", { attrs: { "data-label": "角色" } });
      tdRole.appendChild(
        createEl("span", {
          className: `gem-admin-badge ${user.role === "admin" ? "is-amber" : "is-neutral"}`,
          text: user.role === "admin" ? "管理员" : "普通用户",
        }),
      );
      tr.appendChild(tdRole);

      const tdSlot = createEl("td", {
        text: user.slotName || user.slotId || "未绑定",
        attrs: { "data-label": "绑定槽位" },
      });
      tr.appendChild(tdSlot);

      const tdStatus = createEl("td", { attrs: { "data-label": "状态" } });
      tdStatus.appendChild(
        createEl("span", {
          className: `gem-admin-badge ${user.enabled ? "is-green" : "is-red"}`,
          text: user.enabled ? UI_COPY.workspace.enabled : UI_COPY.workspace.disabled,
        }),
      );
      tr.appendChild(tdStatus);

      const tdOps = createEl("td", {
        className: "gem-admin-table-actions",
        attrs: { "data-label": "操作" },
      });

      const editBtn = createEl("button", {
        className: "gem-admin-btn is-secondary is-sm",
        text: UI_COPY.workspace.edit,
        attrs: { type: "button", "data-admin-user-edit": user.id, disabled: isBusy },
      });
      editBtn.addEventListener("click", () => openUserModal(user));
      tdOps.appendChild(editBtn);

      const toggleBtn = createEl("button", {
        className: "gem-admin-btn is-secondary is-sm",
        text: user.enabled ? "停用" : "启用",
        attrs: {
          type: "button",
          "data-admin-user-toggle": user.id,
          disabled: isBusy || isSelf,
        },
      });
      toggleBtn.addEventListener("click", () => {
        void toggleUserEnabled(user.id);
      });
      tdOps.appendChild(toggleBtn);

      const delBtn = createEl("button", {
        className: "gem-admin-btn is-danger is-sm",
        attrs: {
          type: "button",
          "data-admin-user-delete": user.id,
          disabled: isBusy || isSelf,
        },
      });
      delBtn.appendChild(createIconSpan("trash"));
      delBtn.appendChild(createEl("span", { text: "删除" }));
      delBtn.addEventListener("click", () => {
        void deleteUser(user.id);
      });
      tdOps.appendChild(delBtn);

      tr.appendChild(tdOps);
      tbody.appendChild(tr);
    }

    table.appendChild(tbody);
    tableWrap.appendChild(table);
    panel.appendChild(tableWrap);
    return panel;
  }

  function renderRelayTab() {
    const panel = createEl("div", {
      className: "gem-admin-panel gem-admin-relay-grid",
      attrs: { "data-admin-panel": "relay" },
    });

    if (tabErrors.relay) {
      panel.appendChild(renderErrorStrip(tabErrors.relay, loadRelayConfig));
    }

    const cfg = relay || sanitizeRelayConfigForDisplay({});
    const draft =
      relayFormDraft && typeof relayFormDraft.proxyMode === "string"
        ? relayFormDraft
        : buildRelayDraftFromConfig(cfg);
    relayFormDraft = draft;
    const activeProxyMode = String(draft.proxyMode || "http").toLowerCase();

    // 1. 代理与出口实时探活卡片
    const proxyCard = createEl("section", {
      className: "gem-admin-card gem-admin-proxy-card",
      attrs: { "data-admin-proxy-card": "true" },
    });
    const proxyHead = createEl("div", { className: "gem-admin-card-head" });
    proxyHead.appendChild(createEl("h3", { className: "gem-admin-card-title", text: "代理出口与全链路实时体检" }));
    proxyHead.appendChild(
      createEl("span", {
        className: "gem-admin-badge is-green",
        text: activeProxyMode === "direct" ? "直连出口（无代理）" : `${activeProxyMode.toUpperCase()} 代理 · ${cfg.defaultProxy}`,
      }),
    );
    proxyCard.appendChild(proxyHead);

    const probeRow = createEl("div", { className: "gem-admin-probe-row" });
    const testBtn = createEl("button", {
      className: "gem-admin-btn is-primary",
      attrs: {
        type: "button",
        "data-admin-action": "test-proxy",
        disabled: proxyProbeInFlight,
      },
    });
    testBtn.appendChild(createIconSpan("bolt"));
    testBtn.appendChild(
      createEl("span", {
        text: proxyProbeInFlight ? "正在检测出口代理连通性…" : "测试当前代理连通性",
      }),
    );
    testBtn.addEventListener("click", () => {
      void testProxy10808({ ...relayFormDraft });
    });
    probeRow.appendChild(testBtn);
    proxyCard.appendChild(probeRow);

    const activeProbe = proxyProbe || overview?.proxy || null;
    const probeBox = createEl("div", {
      className: `gem-admin-probe-result ${
        activeProbe ? (activeProbe.ok ? "is-ok" : "is-error") : "is-idle"
      }`,
      attrs: { "data-admin-probe-result": "true", role: "status" },
    });
    if (activeProbe) {
      probeBox.appendChild(
        createEl("span", {
          className: `gem-admin-badge ${activeProbe.ok ? "is-green" : "is-red"}`,
          text: activeProbe.statusLabel,
        }),
      );
      probeBox.appendChild(createEl("strong", { text: activeProbe.message }));
      if (!activeProbe.ok && activeProbe.detail) {
        probeBox.appendChild(
          createEl("span", { className: "gem-admin-probe-detail", text: activeProbe.detail }),
        );
      }
    } else {
      probeBox.appendChild(
        createEl("span", {
          className: "gem-admin-muted",
          text: "点击上方按钮，使用下方填写的 HTTP/HTTPS/SOCKS5h 代理（或直连模式）实时检测至 Google 上游的连通性与延迟。",
        }),
      );
    }
    proxyCard.appendChild(probeBox);
    panel.appendChild(proxyCard);

    // 2. HTTP 代理与中转参数配置表单（同时作用于共享浏览器与服务端全链路流式转发）
    const cfgCard = createEl("section", {
      className: "gem-admin-card",
      attrs: { "data-admin-relay-config-card": "true" },
    });
    cfgCard.appendChild(
      createEl("h3", { className: "gem-admin-card-title", text: "HTTP 代理与纯流式中转配置" }),
    );
    const metaChips = createEl("div", { className: "gem-admin-meta-chips" });
    metaChips.appendChild(
      createEl("span", { className: "gem-admin-code-chip", text: `存储策略：${cfg.storagePolicy}` }),
    );
    metaChips.appendChild(
      createEl("span", {
        className: "gem-admin-code-chip",
        text: `媒体令牌有效期：${Math.round(cfg.mediaTokenTtlMs / 60000)} 分钟`,
      }),
    );
    metaChips.appendChild(
      createEl("span", {
        className: "gem-admin-code-chip",
        text: `当前分片：${formatChunkSizeLabel(cfg.chunkSizeBytes)}`,
      }),
    );
    cfgCard.appendChild(metaChips);

    const cfgForm = createEl("form", {
      className: "gem-admin-form",
      attrs: { "data-admin-relay-form": "true" },
    });

    const modeField = createEl("label", { className: "gem-admin-field" });
    modeField.appendChild(
      createEl("span", { className: "gem-admin-label", text: "出口代理模式（同时应用于浏览器与服务器媒体/文件转发）" }),
    );
    const modeSelect = createEl("select", {
      className: "gem-admin-input",
      attrs: { name: "proxyMode", "data-admin-proxy-mode": "true" },
    });
    const modeOpts = [
      { value: "direct", label: "直连模式（默认，使用本机原始网络环境）" },
      { value: "http", label: "HTTP 代理（IP + 端口 + 可选账密）" },
      { value: "https", label: "HTTPS 代理" },
      { value: "socks5h", label: "SOCKS5h 代理（远端解析 DNS）" },
    ];
    for (const opt of modeOpts) {
      const optEl = createEl("option", { text: opt.label, attrs: { value: opt.value } });
      if (opt.value === draft.proxyMode) optEl.setAttribute("selected", "selected");
      modeSelect.appendChild(optEl);
    }
    modeSelect.value = draft.proxyMode;
    modeSelect.addEventListener("change", () => {
      relayFormDraft = { ...relayFormDraft, proxyMode: modeSelect.value };
      render();
    });
    modeField.appendChild(modeSelect);
    cfgForm.appendChild(modeField);

    if (draft.proxyMode !== "direct") {
      const hostField = createEl("label", { className: "gem-admin-field" });
      hostField.appendChild(createEl("span", { className: "gem-admin-label", text: "代理服务器 IP / 主机" }));
      const hostInput = createEl("input", {
        className: "gem-admin-input",
        attrs: { type: "text", name: "proxyHost", placeholder: "例如：127.0.0.1 或 proxy.example.com" },
      });
      hostInput.value = draft.proxyHost;
      hostInput.addEventListener("input", () => {
        relayFormDraft = { ...relayFormDraft, proxyHost: hostInput.value };
      });
      hostField.appendChild(hostInput);
      cfgForm.appendChild(hostField);

      const portField = createEl("label", { className: "gem-admin-field" });
      portField.appendChild(createEl("span", { className: "gem-admin-label", text: "代理端口（1 - 65535）" }));
      const portInput = createEl("input", {
        className: "gem-admin-input",
        attrs: { type: "number", name: "proxyPort", min: "1", max: "65535", placeholder: "例如：8080" },
      });
      portInput.value = draft.proxyPort;
      portInput.addEventListener("input", () => {
        relayFormDraft = { ...relayFormDraft, proxyPort: portInput.value };
      });
      portField.appendChild(portInput);
      cfgForm.appendChild(portField);

      const userField = createEl("label", { className: "gem-admin-field" });
      userField.appendChild(
        createEl("span", { className: "gem-admin-label", text: "代理用户名（可选，无认证请留空）" }),
      );
      const userInput = createEl("input", {
        className: "gem-admin-input",
        attrs: { type: "text", name: "proxyUsername", autocomplete: "off", placeholder: "无账号认证请留空" },
      });
      userInput.value = draft.proxyUsername;
      userInput.addEventListener("input", () => {
        relayFormDraft = { ...relayFormDraft, proxyUsername: userInput.value };
      });
      userField.appendChild(userInput);
      cfgForm.appendChild(userField);

      const passField = createEl("label", { className: "gem-admin-field" });
      passField.appendChild(
        createEl("span", {
          className: "gem-admin-label",
          text: draft.hasPassword
            ? "代理密码（已加密保存，留空保持不变，或输入新密码覆盖）"
            : "代理密码（可选，无认证请留空）",
        }),
      );
      const passInput = createEl("input", {
        className: "gem-admin-input",
        attrs: {
          type: "password",
          name: "proxyPassword",
          autocomplete: "new-password",
          placeholder: draft.hasPassword ? "••••••••（留空保持原密码）" : "无密码认证请留空",
        },
      });
      passInput.value = draft.proxyPassword;
      passInput.addEventListener("input", () => {
        relayFormDraft = { ...relayFormDraft, proxyPassword: passInput.value };
      });
      passField.appendChild(passInput);
      cfgForm.appendChild(passField);

      if (draft.hasPassword) {
        const clearWrap = createEl("label", { className: "gem-admin-checkbox-row" });
        const clearCheck = createEl("input", {
          attrs: { type: "checkbox", name: "clearProxyPassword" },
        });
        clearCheck.checked = Boolean(draft.clearProxyPassword);
        clearCheck.addEventListener("change", () => {
          relayFormDraft = { ...relayFormDraft, clearProxyPassword: Boolean(clearCheck.checked) };
        });
        clearWrap.appendChild(clearCheck);
        clearWrap.appendChild(createEl("span", { text: "清除已保存的代理密码（改为无密码连接）" }));
        cfgForm.appendChild(clearWrap);
      }
    }

    const domainField = createEl("label", { className: "gem-admin-field" });
    domainField.appendChild(createEl("span", { className: "gem-admin-label", text: "对外访问域名" }));
    const domainInput = createEl("input", {
      className: "gem-admin-input",
      attrs: { type: "text", name: "siteDomain", placeholder: "例如：gemini.example.com" },
    });
    domainInput.value = draft.siteDomain;
    domainInput.addEventListener("input", () => {
      relayFormDraft = { ...relayFormDraft, siteDomain: domainInput.value };
    });
    domainField.appendChild(domainInput);
    cfgForm.appendChild(domainField);

    const chunkField = createEl("label", { className: "gem-admin-field" });
    chunkField.appendChild(
      createEl("span", { className: "gem-admin-label", text: "流式分片大小（字节，1 MiB - 64 MiB）" }),
    );
    const chunkInput = createEl("input", {
      className: "gem-admin-input",
      attrs: {
        type: "number",
        name: "chunkSizeBytes",
        min: String(MIN_CHUNK_SIZE_BYTES),
        max: String(MAX_CHUNK_SIZE_BYTES),
        step: String(1024 * 1024),
      },
    });
    chunkInput.value = draft.chunkSizeBytes;
    chunkInput.addEventListener("input", () => {
      relayFormDraft = { ...relayFormDraft, chunkSizeBytes: chunkInput.value };
    });
    chunkField.appendChild(chunkInput);
    cfgForm.appendChild(chunkField);

    if (relayFormError) {
      cfgForm.appendChild(
        createEl("div", {
          className: "gem-admin-form-error",
          text: relayFormError,
          attrs: { role: "alert" },
        }),
      );
    }

    const saveBtn = createEl("button", {
      className: "gem-admin-btn is-primary",
      text: "保存代理与中转配置（立即热生效）",
      attrs: { type: "submit", "data-admin-action": "save-relay-config", disabled: relaySaving },
    });
    cfgForm.appendChild(saveBtn);

    cfgForm.addEventListener("submit", (ev) => {
      ev.preventDefault?.();
      const d = relayFormDraft || draft;
      const submitPayload = {
        proxyMode: d.proxyMode,
        ...(d.proxyMode !== "direct"
          ? {
              proxyHost: d.proxyHost,
              proxyPort: d.proxyPort,
              proxyUsername: d.proxyUsername,
              ...(d.proxyPassword ? { proxyPassword: d.proxyPassword } : {}),
              ...(d.clearProxyPassword ? { clearProxyPassword: true } : {}),
              keepExistingProxyPassword: !d.clearProxyPassword && !d.proxyPassword,
            }
          : {}),
        siteDomain: domainInput.value,
        chunkSizeBytes: Number(chunkInput.value),
      };
      void saveRelayConfig(submitPayload);
    });

    cfgCard.appendChild(cfgForm);
    panel.appendChild(cfgCard);

    // 3. 中转密钥脱敏展示与安全轮换卡片
    const secretCard = createEl("section", {
      className: "gem-admin-card gem-admin-secret-card",
      attrs: { "data-admin-secret-card": "true" },
    });
    secretCard.appendChild(
      createEl("h3", { className: "gem-admin-card-title", text: "中转签名密钥保护" }),
    );

    const secretRow = createEl("div", { className: "gem-admin-secret-row" });
    secretRow.appendChild(
      createEl("code", {
        className: "gem-admin-secret-code",
        text: cfg.relaySecretMasked,
        attrs: { "data-admin-secret-masked": "true" },
      }),
    );
    if (cfg.relaySecretFingerprint) {
      secretRow.appendChild(
        createEl("span", {
          className: "gem-admin-code-chip",
          text: `指纹：${cfg.relaySecretFingerprint}`,
        }),
      );
    }
    if (cfg.relaySecretRotatedAt) {
      secretRow.appendChild(
        createEl("span", {
          className: "gem-admin-muted",
          text: `最近轮换：${formatDateTimeShort(cfg.relaySecretRotatedAt)}`,
        }),
      );
    }
    secretCard.appendChild(secretRow);

    const noticeBox = createEl("div", {
      className: "gem-admin-security-notice",
      attrs: { "data-admin-security-notice": "true" },
    });
    noticeBox.appendChild(createIconSpan("shield"));
    noticeBox.appendChild(createEl("span", { text: cfg.securityNotice }));
    secretCard.appendChild(noticeBox);

    const rotateBtn = createEl("button", {
      className: "gem-admin-btn is-danger",
      attrs: {
        type: "button",
        "data-admin-action": "rotate-secret",
        disabled: relayRotating,
      },
    });
    rotateBtn.appendChild(createIconSpan("redo"));
    rotateBtn.appendChild(createEl("span", { text: UI_COPY.admin.rotateSecret }));
    rotateBtn.addEventListener("click", () => {
      void rotateRelaySecret();
    });
    secretCard.appendChild(rotateBtn);
    panel.appendChild(secretCard);

    return panel;
  }

  function render() {
    if (!mountContainer || !doc || typeof doc.createElement !== "function") return;
    clearNode(mountContainer);

    if (!authorized || !isCurrentUserAdmin()) {
      mountContainer.appendChild(renderForbiddenView());
      return;
    }

    const shell = createEl("div", {
      className: "gem-admin-shell",
      attrs: { "data-admin-console": "true" },
    });

    const header = createEl("header", { className: "gem-admin-header" });
    const titleGroup = createEl("div", { className: "gem-admin-title-group" });
    const backBtn = createEl("button", {
      className: "gem-admin-btn is-secondary is-sm",
      text: UI_COPY.workspace.back,
      attrs: { type: "button", "data-admin-action": "back" },
    });
    backBtn.addEventListener("click", handleBackClick);
    titleGroup.appendChild(backBtn);

    const heading = createEl("div", { className: "gem-admin-heading" });
    heading.appendChild(createIconSpan("shield", "gem-admin-heading-icon"));
    heading.appendChild(
      createEl("h1", { className: "gem-admin-title", text: UI_COPY.nav.adminConsole }),
    );
    titleGroup.appendChild(heading);
    header.appendChild(titleGroup);

    const refreshAllBtn = createEl("button", {
      className: "gem-admin-btn is-secondary is-sm",
      attrs: { type: "button", "data-admin-action": "refresh-all" },
    });
    refreshAllBtn.appendChild(createIconSpan("refresh"));
    refreshAllBtn.appendChild(createEl("span", { text: UI_COPY.workspace.refreshNow }));
    refreshAllBtn.addEventListener("click", () => {
      void refreshActiveTab();
    });
    header.appendChild(refreshAllBtn);
    shell.appendChild(header);

    const tabsNav = createEl("nav", {
      className: "gem-admin-tabs",
      attrs: { role: "tablist", "aria-label": UI_COPY.nav.adminConsole },
    });
    for (const tabKey of ADMIN_TABS) {
      const isActive = tabKey === activeTab;
      const tabBtn = createEl("button", {
        className: `gem-admin-tab ${isActive ? "is-active" : ""}`,
        text: ADMIN_TAB_LABELS[tabKey],
        attrs: {
          type: "button",
          role: "tab",
          "aria-selected": isActive ? "true" : "false",
          "data-admin-tab": tabKey,
        },
      });
      tabBtn.addEventListener("click", () => {
        void setTab(tabKey);
      });
      tabsNav.appendChild(tabBtn);
    }
    shell.appendChild(tabsNav);

    const body = createEl("div", { className: "gem-admin-body" });
    if (activeTab === "overview") {
      body.appendChild(renderOverviewTab());
    } else if (activeTab === "slots") {
      body.appendChild(renderSlotsTab());
    } else if (activeTab === "users") {
      body.appendChild(renderUsersTab());
    } else if (activeTab === "relay") {
      body.appendChild(renderRelayTab());
    }
    shell.appendChild(body);
    mountContainer.appendChild(shell);
  }

  async function mount(containerEl = null) {
    if (destroyed) return { authorized: false };
    if (containerEl) mountContainer = containerEl;
    mounted = true;

    if (!unsubscribeStore && typeof store?.subscribe === "function") {
      unsubscribeStore = store.subscribe((nextState) => {
        if (destroyed || !mounted) return;
        const stillAdmin = isStrictAdminUser(nextState?.user);
        if (authorized && !stillAdmin) {
          revokeAccess("role_revoked");
        }
      });
    }

    if (!isCurrentUserAdmin()) {
      revokeAccess("forbidden");
      return { authorized: false };
    }

    authorized = true;
    attachCrossWindowSync();
    render();
    notifyStateChange();
    await refreshActiveTab();
    return { authorized: true };
  }

  function getState() {
    return Object.freeze({
      mounted,
      destroyed,
      authorized,
      activeTab,
      overview: overview ? { ...overview } : null,
      slots: slots.map((s) => ({ ...s })),
      users: users.map((u) => ({ ...u })),
      relay: relay ? { ...relay } : null,
      proxyProbe: proxyProbe ? { ...proxyProbe } : null,
      proxyProbeInFlight,
      relaySaving,
      relayRotating,
      loadingTabs: { ...loadingTabs },
      tabErrors: { ...tabErrors },
      slotModalOpen: Boolean(activeSlotModalEl || overlays?.has?.(ADMIN_SLOT_MODAL_OVERLAY_ID)),
      userModalOpen: Boolean(activeUserModalEl || overlays?.has?.(ADMIN_USER_MODAL_OVERLAY_ID)),
    });
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    mounted = false;
    closeSlotModal();
    closeUserModal();
    detachCrossWindowSync();
    if (typeof unsubscribeStore === "function") {
      unsubscribeStore();
      unsubscribeStore = null;
    }
    clearAllInMemoryAdminData();
    if (mountContainer) {
      clearNode(mountContainer);
    }
    notifyStateChange();
  }

  return {
    mount,
    setTab,
    refreshAll,
    refreshActiveTab,
    loadOverview,
    loadSlots,
    loadUsers,
    loadRelayConfig,
    testProxy10808,
    openSlotModal,
    closeSlotModal,
    submitSlotForm,
    startRemoteLogin,
    stopRemoteLogin,
    resetSlotLogin,
    openUserModal,
    closeUserModal,
    submitUserForm,
    toggleUserEnabled,
    deleteUser,
    saveRelayConfig,
    rotateRelaySecret,
    handleLoginCompleteEvent,
    getState,
    destroy,
  };
}
