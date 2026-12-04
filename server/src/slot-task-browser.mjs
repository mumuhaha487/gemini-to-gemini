import crypto from "node:crypto";
import { RELAY_ERROR_CODES, createRelayError } from "./relay-provider.mjs";

/**
 * Gemini Task-Mode Live Remote Browser Controller (M05):
 * - Read-only GET SSE live screen stream backed by Playwright CDP `Page.startScreencast`,
 *   with seamless automatic degradation to throttled `page.screenshot` when CDP is unavailable.
 * - Multi-observer fan-out with per-observer backpressure coalescing (`writableNeedDrain`),
 *   15-second `: keep-alive\n\n` heartbeats, and automatic capture teardown when all observers leave.
 * - Slot-level single-owner user-bound takeover lease via `runtime.acquireTaskLease` &
 *   `runtime.releaseTaskLease` (freezing concurrent page navigation while active).
 * - Proportional viewport input forwarding (`click`, `dblclick`, `drag`, `wheel`, `key`, `type`, `paste`)
 *   with strict 403 FORBIDDEN enforcement against non-owner input forwarding or non-owner release.
 * - Four-way automatic unlock back to AI: release button, panel close / route-switch beacon,
 *   owner SSE disconnect, and 120-second idle timeout. `releaseTask` is strictly idempotent.
 */

export const DEFAULT_TASK_VIEWPORT = Object.freeze({ width: 1280, height: 800 });
export const DEFAULT_TASK_LEASE_TTL_MS = 120_000;
export const DEFAULT_TASK_HEARTBEAT_MS = 15_000;
export const DEFAULT_CDP_MIN_FRAME_INTERVAL_MS = 150;
export const DEFAULT_FALLBACK_CAPTURE_INTERVAL_MS = 500;
export const DEFAULT_CDP_QUALITY = 65;
export const DEFAULT_CDP_STARTUP_TIMEOUT_MS = 1500;

export const SUPPORTED_TASK_INPUT_TYPES = Object.freeze([
  "click",
  "dblclick",
  "double_click",
  "drag",
  "mousedown",
  "mouseup",
  "mousemove",
  "wheel",
  "scroll",
  "key",
  "keydown",
  "press",
  "type",
  "paste",
]);

const SUPPORTED_INPUT_SET = new Set(SUPPORTED_TASK_INPUT_TYPES);
const ALLOWED_BUTTONS = new Set(["left", "middle", "right"]);
const MODIFIER_ONLY_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock", "NumLock", "ScrollLock"]);
const RECOGNIZED_ERROR_CODE_SET = new Set(RELAY_ERROR_CODES);
const MAX_TYPE_CHARS = 16 * 1024;
const MAX_PASTE_CHARS = 64 * 1024;
const MAX_WHEEL_DELTA = 4000;
const MIN_LEASE_TTL_MS = 20;
const MAX_LEASE_TTL_MS = 10 * 60 * 1000;

export function createTaskBrowserError(status, code, message, cause = null) {
  const safeCode = RECOGNIZED_ERROR_CODE_SET.has(code) ? code : "PROXY_10808_ERROR";
  return createRelayError(status, safeCode, String(message || "任务远程控制操作失败"), cause);
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function normalizeViewport(rawViewport) {
  const w = Number(rawViewport?.width);
  const h = Number(rawViewport?.height);
  if (Number.isFinite(w) && w >= 1 && Number.isFinite(h) && h >= 1) {
    return { width: Math.round(w), height: Math.round(h) };
  }
  return { ...DEFAULT_TASK_VIEWPORT };
}

function resolveOptionalSourceViewport(payload = {}, explicitSource = null) {
  const src = explicitSource || payload?.viewport || null;
  const w = Number(src?.width ?? payload?.viewportWidth ?? payload?.sourceWidth);
  const h = Number(src?.height ?? payload?.viewportHeight ?? payload?.sourceHeight);
  if (Number.isFinite(w) && w >= 1 && Number.isFinite(h) && h >= 1) {
    return { width: w, height: h };
  }
  return null;
}

function parseFiniteCoordinate(value) {
  if (value === null || value === undefined || typeof value === "boolean") return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

export function isTaskNavigationFrozen(runtime, nowMs = Date.now()) {
  if (!runtime || typeof runtime.getTaskLease !== "function") return false;
  const lease = runtime.getTaskLease();
  if (!lease || typeof lease !== "object" || lease.active === false || !lease.userId) return false;
  const exp = Number(lease.expiresAt);
  if (!Number.isFinite(exp) || exp <= 0) return true;
  return exp > nowMs;
}

export function mapProportionalPoint(rawPoint = {}, realViewport = DEFAULT_TASK_VIEWPORT, sourceViewport = null) {
  const vp = normalizeViewport(realViewport);
  const srcVp = resolveOptionalSourceViewport(rawPoint, sourceViewport);

  const nxVal = parseFiniteCoordinate(rawPoint?.nx ?? rawPoint?.rx);
  const nyVal = parseFiniteCoordinate(rawPoint?.ny ?? rawPoint?.ry);
  if (nxVal !== null && nyVal !== null) {
    const nx = clamp(nxVal, 0, 1);
    const ny = clamp(nyVal, 0, 1);
    return {
      x: clamp(Math.round(nx * vp.width), 0, Math.max(0, vp.width - 1)),
      y: clamp(Math.round(ny * vp.height), 0, Math.max(0, vp.height - 1)),
    };
  }

  const px = parseFiniteCoordinate(rawPoint?.x);
  const py = parseFiniteCoordinate(rawPoint?.y);
  if (px === null || py === null) {
    throw createTaskBrowserError(400, "FORBIDDEN", "缺少有效的视口坐标");
  }

  if (srcVp) {
    const scaledX = (px / srcVp.width) * vp.width;
    const scaledY = (py / srcVp.height) * vp.height;
    return {
      x: clamp(Math.round(scaledX), 0, Math.max(0, vp.width - 1)),
      y: clamp(Math.round(scaledY), 0, Math.max(0, vp.height - 1)),
    };
  }

  return {
    x: clamp(Math.round(px), 0, Math.max(0, vp.width - 1)),
    y: clamp(Math.round(py), 0, Math.max(0, vp.height - 1)),
  };
}

function normalizeButton(raw) {
  const b = String(raw ?? "left").trim().toLowerCase() || "left";
  return ALLOWED_BUTTONS.has(b) ? b : "left";
}

function normalizeRawKey(rawInput) {
  if (rawInput === null || rawInput === undefined) return "";
  const str = String(rawInput);
  if (str === " ") return "Space";
  const trimmed = str.trim();
  if (!trimmed) return "";
  if (trimmed === "Spacebar") return "Space";
  return trimmed;
}

function normalizeKeyChord(payload = {}) {
  const keyName = normalizeRawKey(payload.key);
  if (!keyName) {
    throw createTaskBrowserError(400, "FORBIDDEN", "缺少有效的按键名称");
  }
  if (MODIFIER_ONLY_KEYS.has(keyName)) {
    throw createTaskBrowserError(400, "FORBIDDEN", "不支持单独转发修饰键");
  }

  const hasNonShiftModifier = Boolean(payload.ctrlKey || payload.metaKey || payload.altKey);
  const parts = [];
  if (payload.ctrlKey) parts.push("Control");
  if (payload.metaKey) parts.push("Meta");
  if (payload.altKey) parts.push("Alt");
  if (payload.shiftKey && (keyName.length > 1 || hasNonShiftModifier)) {
    parts.push("Shift");
  }
  parts.push(keyName);
  return parts.join("+");
}

export function normalizeTaskInputPayload(payload = {}, realViewport = DEFAULT_TASK_VIEWPORT) {
  if (!payload || typeof payload !== "object") {
    throw createTaskBrowserError(400, "FORBIDDEN", "无效的任务输入载荷");
  }

  const rawType = String(payload.type ?? "").trim().toLowerCase();
  if (!SUPPORTED_INPUT_SET.has(rawType)) {
    throw createTaskBrowserError(400, "FORBIDDEN", "不支持的任务交互输入类型");
  }

  const vp = normalizeViewport(realViewport);
  const srcVp = resolveOptionalSourceViewport(payload);

  if (rawType === "click" || rawType === "dblclick" || rawType === "double_click") {
    const pt = mapProportionalPoint(payload, vp, srcVp);
    const isDouble = rawType === "dblclick" || rawType === "double_click" || Number(payload.clickCount) === 2;
    return {
      type: isDouble ? "dblclick" : "click",
      x: pt.x,
      y: pt.y,
      button: normalizeButton(payload.button),
      clickCount: isDouble ? 2 : 1,
    };
  }

  if (rawType === "drag") {
    const startPt = mapProportionalPoint(
      {
        x: payload.fromX ?? payload.startX ?? payload.x,
        y: payload.fromY ?? payload.startY ?? payload.y,
        nx: payload.fromNx ?? payload.startNx,
        ny: payload.fromNy ?? payload.startNy,
      },
      vp,
      srcVp
    );
    const endPt = mapProportionalPoint(
      {
        x: payload.toX ?? payload.endX ?? payload.x,
        y: payload.toY ?? payload.endY ?? payload.y,
        nx: payload.toNx ?? payload.endNx,
        ny: payload.toNy ?? payload.endNy,
      },
      vp,
      srcVp
    );
    const rawSteps = Number(payload.steps);
    const steps = Number.isFinite(rawSteps) ? clamp(Math.round(rawSteps), 2, 40) : 10;
    return {
      type: "drag",
      fromX: startPt.x,
      fromY: startPt.y,
      toX: endPt.x,
      toY: endPt.y,
      button: normalizeButton(payload.button),
      steps,
    };
  }

  if (rawType === "mousedown" || rawType === "mouseup" || rawType === "mousemove") {
    const pt = mapProportionalPoint(payload, vp, srcVp);
    return {
      type: rawType,
      x: pt.x,
      y: pt.y,
      button: normalizeButton(payload.button),
    };
  }

  if (rawType === "wheel" || rawType === "scroll") {
    const hasAnyCoordInput =
      payload.x !== undefined ||
      payload.y !== undefined ||
      payload.nx !== undefined ||
      payload.ny !== undefined ||
      payload.rx !== undefined ||
      payload.ry !== undefined;
    const pt = hasAnyCoordInput
      ? mapProportionalPoint(payload, vp, srcVp)
      : { x: Math.round(vp.width / 2), y: Math.round(vp.height / 2) };
    const deltaX = clamp(Math.round(Number(payload.deltaX ?? 0) || 0), -MAX_WHEEL_DELTA, MAX_WHEEL_DELTA);
    const deltaY = clamp(Math.round(Number(payload.deltaY ?? 0) || 0), -MAX_WHEEL_DELTA, MAX_WHEEL_DELTA);
    return {
      type: "wheel",
      x: pt.x,
      y: pt.y,
      deltaX,
      deltaY,
    };
  }

  if (rawType === "key" || rawType === "keydown" || rawType === "press") {
    const chord = normalizeKeyChord(payload);
    const keyName = normalizeRawKey(payload.key);
    return {
      type: "key",
      key: keyName,
      chord,
    };
  }

  if (rawType === "type") {
    if (typeof payload.text !== "string" || payload.text.length === 0) {
      throw createTaskBrowserError(400, "FORBIDDEN", "缺少需要键入的文本内容");
    }
    if (payload.text.length > MAX_TYPE_CHARS) {
      throw createTaskBrowserError(400, "FORBIDDEN", "键入文本超出长度限制");
    }
    return {
      type: "type",
      text: payload.text,
    };
  }

  // paste
  if (typeof payload.text !== "string" || payload.text.length === 0) {
    throw createTaskBrowserError(400, "FORBIDDEN", "缺少需要粘贴的剪贴板文本内容");
  }
  if (payload.text.length > MAX_PASTE_CHARS) {
    throw createTaskBrowserError(400, "FORBIDDEN", "粘贴文本超出长度限制");
  }
  return {
    type: "paste",
    text: payload.text,
  };
}

function formatSseEvent(eventName, data) {
  return `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
}

function safeReadPageMeta(page) {
  let url = "";
  let viewport = { ...DEFAULT_TASK_VIEWPORT };
  let hasExplicitViewport = false;
  try {
    if (typeof page?.url === "function") {
      url = String(page.url() || "");
    }
  } catch {}
  try {
    if (typeof page?.viewportSize === "function") {
      const vp = page.viewportSize();
      if (vp && vp.width > 0 && vp.height > 0) {
        viewport = { width: Math.round(vp.width), height: Math.round(vp.height) };
        hasExplicitViewport = true;
      }
    }
  } catch {}
  return { url, viewport, hasExplicitViewport };
}

function assertRuntime(runtime) {
  if (!runtime || typeof runtime !== "object" || !String(runtime.slotId || "").trim()) {
    throw createTaskBrowserError(502, "PROXY_10808_ERROR", "账号槽位运行上下文不可用");
  }
  return runtime;
}

export class SlotTaskBrowserController {
  constructor(options = {}) {
    this._leaseTtlMs = clamp(
      Number(options.leaseTtlMs ?? DEFAULT_TASK_LEASE_TTL_MS) || DEFAULT_TASK_LEASE_TTL_MS,
      MIN_LEASE_TTL_MS,
      MAX_LEASE_TTL_MS
    );
    this._heartbeatIntervalMs = Math.max(
      20,
      Number(options.heartbeatIntervalMs ?? DEFAULT_TASK_HEARTBEAT_MS) || DEFAULT_TASK_HEARTBEAT_MS
    );
    this._cdpMinFrameIntervalMs = Math.max(
      16,
      Number(options.cdpMinFrameIntervalMs ?? DEFAULT_CDP_MIN_FRAME_INTERVAL_MS) || DEFAULT_CDP_MIN_FRAME_INTERVAL_MS
    );
    this._fallbackCaptureIntervalMs = Math.max(
      25,
      Number(options.fallbackCaptureIntervalMs ?? DEFAULT_FALLBACK_CAPTURE_INTERVAL_MS) ||
        DEFAULT_FALLBACK_CAPTURE_INTERVAL_MS
    );
    this._cdpStartupTimeoutMs = Math.max(
      50,
      Number(options.cdpStartupTimeoutMs ?? DEFAULT_CDP_STARTUP_TIMEOUT_MS) || DEFAULT_CDP_STARTUP_TIMEOUT_MS
    );
    this._disconnectReleaseGraceMs = Math.max(0, Number(options.disconnectReleaseGraceMs ?? 0) || 0);
    this._nowFn = typeof options.nowFn === "function" ? options.nowFn : () => Date.now();
    this._slots = new Map();
  }

  _getSlotState(slotId) {
    const key = String(slotId || "").trim();
    let state = this._slots.get(key);
    if (!state) {
      state = {
        slotId: key,
        runtime: null,
        observers: new Set(),
        mode: "idle", // "idle" | "cdp" | "fallback_screenshot"
        cdpSession: null,
        cdpFrameHandler: null,
        cdpStartupTimer: null,
        cdpReceivedFirstFrame: false,
        lastBroadcastAt: 0,
        fallbackTimer: null,
        captureInFlight: false,
        postInputCaptureTimer: null,
        lastFrame: null,
        idleTimer: null,
        disconnectGraceTimer: null,
        activeLeaseTtlMs: null,
        disposing: false,
        inputChain: Promise.resolve(),
        startingCapture: false,
      };
      this._slots.set(key, state);
    }
    return state;
  }

  _getActiveLease(runtime) {
    if (!runtime || typeof runtime.getTaskLease !== "function") return null;
    const lease = runtime.getTaskLease();
    if (!lease || typeof lease !== "object" || lease.active === false || !lease.userId) return null;
    const now = this._nowFn();
    const exp = Number(lease.expiresAt);
    if (Number.isFinite(exp) && exp > 0 && exp <= now) {
      return null;
    }
    return lease;
  }

  _writeObserverEvent(observer, eventName, payload, { isFrame = false } = {}) {
    if (observer.closed || observer.res.writableEnded || observer.res.destroyed) {
      return;
    }
    const serialized = formatSseEvent(eventName, payload);
    if (isFrame && (observer.res.writableNeedDrain || observer.backpressured)) {
      // Single-frame coalescing backpressure for slow consumers: keep only latest frame
      observer.pendingFramePayload = payload;
      if (!observer.drainAttached && typeof observer.res.once === "function") {
        observer.drainAttached = true;
        observer.res.once("drain", observer.onDrain);
      }
      return;
    }
    try {
      const ok = observer.res.write(serialized);
      if (isFrame && ok === false) {
        observer.backpressured = true;
        if (!observer.drainAttached && typeof observer.res.once === "function") {
          observer.drainAttached = true;
          observer.res.once("drain", observer.onDrain);
        }
      }
    } catch {
      observer.cleanup();
    }
  }

  _broadcastEvent(state, eventName, payload, { isFrame = false } = {}) {
    for (const observer of Array.from(state.observers)) {
      this._writeObserverEvent(observer, eventName, payload, { isFrame });
    }
  }

  _clearIdleTimer(state) {
    if (state.idleTimer) {
      clearTimeout(state.idleTimer);
      state.idleTimer = null;
    }
  }

  _clearDisconnectGraceTimer(state) {
    if (state.disconnectGraceTimer) {
      clearTimeout(state.disconnectGraceTimer);
      state.disconnectGraceTimer = null;
    }
  }

  _armIdleTimer(state, runtime, { userId, cid, ttlMs }) {
    this._clearIdleTimer(state);
    if (state.disposing) return;
    const delay = clamp(Number(ttlMs) || this._leaseTtlMs, MIN_LEASE_TTL_MS, MAX_LEASE_TTL_MS);
    state.idleTimer = setTimeout(() => {
      state.idleTimer = null;
      if (state.disposing) return;
      const currentLease = typeof runtime.getTaskLease === "function" ? runtime.getTaskLease() : null;
      if (!currentLease || currentLease.active === false || currentLease.userId !== userId) return;
      this.releaseTask(runtime, {
        userId,
        cid: currentLease.cid || cid,
        force: true,
        reason: "idle_timeout",
      }).catch(() => {});
    }, delay);
    state.idleTimer.unref?.();
  }

  async _stopCapture(state) {
    if (state.cdpStartupTimer) {
      clearTimeout(state.cdpStartupTimer);
      state.cdpStartupTimer = null;
    }
    if (state.fallbackTimer) {
      clearInterval(state.fallbackTimer);
      state.fallbackTimer = null;
    }
    if (state.postInputCaptureTimer) {
      clearTimeout(state.postInputCaptureTimer);
      state.postInputCaptureTimer = null;
    }
    state.cdpReceivedFirstFrame = false;

    const cdp = state.cdpSession;
    const handler = state.cdpFrameHandler;
    state.cdpSession = null;
    state.cdpFrameHandler = null;
    state.mode = "idle";

    if (cdp) {
      try {
        if (handler && typeof cdp.off === "function") {
          cdp.off("Page.screencastFrame", handler);
        } else if (handler && typeof cdp.removeListener === "function") {
          cdp.removeListener("Page.screencastFrame", handler);
        }
      } catch {}
      try {
        await cdp.send("Page.stopScreencast");
      } catch {}
      try {
        await cdp.detach();
      } catch {}
    }
  }

  _resolveTargetPage(state, runtime) {
    const lease = this._getActiveLease(runtime);
    const activeCid = lease?.cid || Array.from(state?.observers || []).find((o) => o?.cid)?.cid || "";
    if (activeCid && typeof runtime?.getPageForCid === "function") {
      const mapped = runtime.getPageForCid(activeCid);
      if (mapped && !(typeof mapped.isClosed === "function" && mapped.isClosed())) {
        return mapped;
      }
    }
    return runtime?.page || null;
  }

  async _captureFallbackFrame(state, runtime) {
    if (state.captureInFlight || state.observers.size === 0) return;
    const page = this._resolveTargetPage(state, runtime);
    if (!page || typeof page.screenshot !== "function") return;

    state.captureInFlight = true;
    try {
      const buf = await page.screenshot({
        type: "jpeg",
        quality: DEFAULT_CDP_QUALITY,
        animations: "disabled",
      });
      if (!buf || state.observers.size === 0) return;
      const base64 = Buffer.isBuffer(buf) ? buf.toString("base64") : String(buf);
      const { url, viewport } = safeReadPageMeta(page);
      let title = "";
      try {
        if (typeof page.title === "function") title = String((await page.title()) || "");
      } catch {}
      const lease = this._getActiveLease(runtime);
      const frame = {
        slotId: state.slotId,
        cid: lease?.cid || "",
        dataUrl: base64.startsWith("data:") ? base64 : `data:image/jpeg;base64,${base64}`,
        mimeType: "image/jpeg",
        viewport,
        width: viewport.width,
        height: viewport.height,
        url,
        title,
        mode: "fallback_screenshot",
        timestamp: this._nowFn(),
      };
      state.lastFrame = frame;
      state.lastBroadcastAt = frame.timestamp;
      this._broadcastEvent(state, "frame", frame, { isFrame: true });
    } catch {
      // Transient screenshot errors do not tear down observers; next tick retries cleanly
    } finally {
      state.captureInFlight = false;
    }
  }

  async _startFallbackCapture(state, runtime, fallbackIntervalMs) {
    await this._stopCapture(state);
    if (state.disposing || state.observers.size === 0) return;

    state.mode = "fallback_screenshot";
    const lease = this._getActiveLease(runtime);
    this._broadcastEvent(state, "status", {
      slotId: state.slotId,
      cid: lease?.cid || "",
      mode: "fallback_screenshot",
      connected: true,
      takeoverActive: Boolean(lease),
      leaseOwner: lease?.userId || null,
      statusText: "任务远程画面已连接（兼容帧模式）",
    });

    await this._captureFallbackFrame(state, runtime);
    if (state.disposing || state.observers.size === 0 || state.mode !== "fallback_screenshot") return;

    const interval = Math.max(25, Number(fallbackIntervalMs) || this._fallbackCaptureIntervalMs);
    state.fallbackTimer = setInterval(() => {
      if (state.disposing || state.observers.size === 0) {
        this._stopCapture(state).catch(() => {});
        return;
      }
      this._captureFallbackFrame(state, runtime).catch(() => {});
    }, interval);
    state.fallbackTimer.unref?.();
  }

  async _startCapture(state, runtime, { fallbackCaptureIntervalMs } = {}) {
    if (state.disposing || state.mode !== "idle" || state.startingCapture || state.observers.size === 0) return;
    state.startingCapture = true;
    try {
      const page = this._resolveTargetPage(state, runtime);
      const context = runtime?.context;
      if (!page) {
        return;
      }

      if (context && typeof context.newCDPSession === "function") {
        try {
          const cdp = await context.newCDPSession(page);
          if (state.disposing || state.observers.size === 0) {
            try {
              await cdp.detach();
            } catch {}
            return;
          }
          const { viewport } = safeReadPageMeta(page);
          state.cdpSession = cdp;
          state.mode = "cdp";
          state.cdpReceivedFirstFrame = false;

          const onFrame = (evt = {}) => {
            const sessionId = evt.sessionId;
            if (sessionId !== undefined && cdp && typeof cdp.send === "function") {
              cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
            }
            if (!evt.data || state.disposing || state.observers.size === 0) return;

            state.cdpReceivedFirstFrame = true;
            if (state.cdpStartupTimer) {
              clearTimeout(state.cdpStartupTimer);
              state.cdpStartupTimer = null;
            }

            const now = this._nowFn();
            if (state.lastBroadcastAt > 0 && now - state.lastBroadcastAt < this._cdpMinFrameIntervalMs) {
              return;
            }
            state.lastBroadcastAt = now;

            const meta = evt.metadata || {};
            const pageMeta = safeReadPageMeta(page);
            const fw = Number(meta.deviceWidth) > 0 ? Math.round(Number(meta.deviceWidth)) : pageMeta.viewport.width;
            const fh = Number(meta.deviceHeight) > 0 ? Math.round(Number(meta.deviceHeight)) : pageMeta.viewport.height;
            const lease = this._getActiveLease(runtime);
            const frame = {
              slotId: state.slotId,
              cid: lease?.cid || "",
              dataUrl: String(evt.data).startsWith("data:")
                ? String(evt.data)
                : `data:image/jpeg;base64,${evt.data}`,
              mimeType: "image/jpeg",
              viewport: { width: fw, height: fh },
              width: fw,
              height: fh,
              url: pageMeta.url,
              title: "",
              mode: "cdp",
              timestamp: now,
            };
            state.lastFrame = frame;
            this._broadcastEvent(state, "frame", frame, { isFrame: true });
          };

          state.cdpFrameHandler = onFrame;
          if (typeof cdp.on === "function") {
            cdp.on("Page.screencastFrame", onFrame);
          }

          await cdp.send("Page.startScreencast", {
            format: "jpeg",
            quality: DEFAULT_CDP_QUALITY,
            maxWidth: viewport.width,
            maxHeight: viewport.height,
            everyNthFrame: 2,
          });

          if (state.disposing || state.observers.size === 0) {
            await this._stopCapture(state);
            return;
          }

          const lease = this._getActiveLease(runtime);
          this._broadcastEvent(state, "status", {
            slotId: state.slotId,
            cid: lease?.cid || "",
            mode: "cdp",
            connected: true,
            takeoverActive: Boolean(lease),
            leaseOwner: lease?.userId || null,
            statusText: "任务远程画面实时连接正常",
          });

          // Auto-degrade to fallback screenshot if CDP emits no frame before startup timeout
          state.cdpStartupTimer = setTimeout(() => {
            state.cdpStartupTimer = null;
            if (!state.disposing && state.mode === "cdp" && !state.cdpReceivedFirstFrame && state.observers.size > 0) {
              this._startFallbackCapture(state, runtime, fallbackCaptureIntervalMs).catch(() => {});
            }
          }, this._cdpStartupTimeoutMs);
          state.cdpStartupTimer.unref?.();
          return;
        } catch {
          // Seamless auto-degradation when CDP session or Page.startScreencast fails
          await this._stopCapture(state);
        }
      }

      if (!state.disposing) {
        await this._startFallbackCapture(state, runtime, fallbackCaptureIntervalMs);
      }
    } finally {
      state.startingCapture = false;
    }
  }

  _schedulePostInputRefresh(state, runtime) {
    if (state.disposing || state.observers.size === 0) return;
    if (state.postInputCaptureTimer) {
      clearTimeout(state.postInputCaptureTimer);
    }
    const triggerAt = this._nowFn();
    state.postInputCaptureTimer = setTimeout(() => {
      state.postInputCaptureTimer = null;
      if (state.disposing || state.observers.size === 0) return;
      if (state.lastBroadcastAt < triggerAt) {
        this._captureFallbackFrame(state, runtime).catch(() => {});
      }
    }, 150);
    state.postInputCaptureTimer.unref?.();
  }

  async attachTaskStream(
    runtime,
    req,
    res,
    {
      userId = "",
      cid = "",
      heartbeatIntervalMs,
      fallbackCaptureIntervalMs,
      disconnectReleaseGraceMs,
    } = {}
  ) {
    assertRuntime(runtime);
    const state = this._getSlotState(runtime.slotId);
    state.runtime = runtime;

    const uid = String(userId || "").trim();
    const normalizedCid = String(cid || "").trim();
    const effectiveHeartbeatMs = Math.max(
      20,
      Number(heartbeatIntervalMs ?? this._heartbeatIntervalMs) || this._heartbeatIntervalMs
    );
    const effectiveGraceMs = Math.max(
      0,
      Number(disconnectReleaseGraceMs ?? this._disconnectReleaseGraceMs) || 0
    );

    if (typeof res.setHeader === "function") {
      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no");
    } else if (typeof res.writeHead === "function") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
    }
    if (typeof res.flushHeaders === "function") {
      res.flushHeaders();
    }

    // Cancel any pending disconnect-release grace timer when the lease owner reconnects
    const activeLeaseAtAttach = this._getActiveLease(runtime);
    if (uid && activeLeaseAtAttach && activeLeaseAtAttach.userId === uid) {
      this._clearDisconnectGraceTimer(state);
    }

    const observer = {
      id: crypto.randomBytes(6).toString("hex"),
      userId: uid,
      cid: normalizedCid,
      req,
      res,
      closed: false,
      backpressured: false,
      drainAttached: false,
      pendingFramePayload: null,
      heartbeatTimer: null,
      onDrain: null,
      cleanup: null,
    };

    observer.onDrain = () => {
      observer.drainAttached = false;
      observer.backpressured = false;
      if (observer.closed || !observer.pendingFramePayload) return;
      const nextPayload = observer.pendingFramePayload;
      observer.pendingFramePayload = null;
      this._writeObserverEvent(observer, "frame", nextPayload, { isFrame: true });
    };

    const onDisconnect = () => cleanup();

    const cleanup = ({ suppressAutoRelease = false } = {}) => {
      if (observer.closed) return;
      observer.closed = true;
      if (observer.heartbeatTimer) {
        clearInterval(observer.heartbeatTimer);
        observer.heartbeatTimer = null;
      }
      if (observer.drainAttached && typeof res.off === "function") {
        res.off("drain", observer.onDrain);
      }
      observer.drainAttached = false;
      observer.pendingFramePayload = null;
      if (typeof req?.off === "function") {
        req.off("close", onDisconnect);
        req.off("aborted", onDisconnect);
      }
      if (typeof res?.off === "function") {
        res.off("close", onDisconnect);
        res.off("error", onDisconnect);
      }

      state.observers.delete(observer);

      // Auto-release lease if the disconnected observer was the owner and has no other SSE stream on this slot
      if (!suppressAutoRelease && !state.disposing && observer.userId) {
        const currentLease = this._getActiveLease(runtime);
        if (currentLease && currentLease.userId === observer.userId) {
          let ownerStillWatching = false;
          for (const other of state.observers) {
            if (other.userId === observer.userId) {
              ownerStillWatching = true;
              break;
            }
          }
          if (!ownerStillWatching) {
            if (effectiveGraceMs > 0) {
              this._clearDisconnectGraceTimer(state);
              state.disconnectGraceTimer = setTimeout(() => {
                state.disconnectGraceTimer = null;
                if (state.disposing) return;
                const latestLease = this._getActiveLease(runtime);
                if (latestLease && latestLease.userId === observer.userId) {
                  this.releaseTask(runtime, {
                    userId: observer.userId,
                    cid: latestLease.cid || observer.cid,
                    force: true,
                    reason: "sse_disconnected",
                  }).catch(() => {});
                }
              }, effectiveGraceMs);
              state.disconnectGraceTimer.unref?.();
            } else {
              this.releaseTask(runtime, {
                userId: observer.userId,
                cid: currentLease.cid || observer.cid,
                force: true,
                reason: "sse_disconnected",
              }).catch(() => {});
            }
          }
        }
      }

      // Stop capture completely once all observers disconnect
      if (!state.disposing && state.observers.size === 0) {
        this._stopCapture(state).catch(() => {});
      }
    };

    observer.cleanup = cleanup;
    state.observers.add(observer);

    if (typeof req?.once === "function") {
      req.once("close", onDisconnect);
      req.once("aborted", onDisconnect);
    }
    if (typeof res?.once === "function") {
      res.once("close", onDisconnect);
      res.once("error", onDisconnect);
    }

    observer.heartbeatTimer = setInterval(() => {
      if (observer.closed || res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }
      try {
        res.write(": keep-alive\n\n");
      } catch {
        cleanup();
      }
    }, effectiveHeartbeatMs);
    observer.heartbeatTimer.unref?.();

    const lease = this._getActiveLease(runtime);
    this._writeObserverEvent(observer, "status", {
      slotId: state.slotId,
      cid: normalizedCid || lease?.cid || "",
      mode: state.mode,
      connected: true,
      takeoverActive: Boolean(lease),
      leaseOwner: lease?.userId || null,
      paused: false,
      statusText: lease ? "正在接管操作" : "任务远程画面连接中",
    });

    this._writeObserverEvent(observer, "lease", {
      slotId: state.slotId,
      cid: normalizedCid || lease?.cid || "",
      active: Boolean(lease),
      takeoverActive: Boolean(lease),
      status: lease ? "active" : "idle",
      leaseOwner: lease?.userId || null,
      userId: lease?.userId || null,
      expiresAt: lease?.expiresAt || null,
    });

    if (state.lastFrame) {
      this._writeObserverEvent(observer, "frame", state.lastFrame, { isFrame: true });
    }

    if (state.mode === "idle") {
      await this._startCapture(state, runtime, { fallbackCaptureIntervalMs });
    }

    return cleanup;
  }

  async takeoverTask(runtime, { userId, cid = "", ttlMs } = {}) {
    assertRuntime(runtime);
    const uid = String(userId ?? "").trim();
    if (!uid) {
      throw createTaskBrowserError(403, "FORBIDDEN", "缺少有效的用户身份标识");
    }
    if (typeof runtime.isLoginLocked === "function" && runtime.isLoginLocked()) {
      throw createTaskBrowserError(409, "UPSTREAM_BUSY", "当前槽位正在执行远程登录验证，暂无法接管任务");
    }
    if (typeof runtime.acquireTaskLease !== "function") {
      throw createTaskBrowserError(502, "PROXY_10808_ERROR", "槽位未提供任务接管租约能力");
    }

    const state = this._getSlotState(runtime.slotId);
    state.runtime = runtime;
    const normalizedCid = String(cid ?? "").trim();
    const effectiveTtlMs = clamp(
      Number(ttlMs ?? this._leaseTtlMs) || this._leaseTtlMs,
      MIN_LEASE_TTL_MS,
      MAX_LEASE_TTL_MS
    );

    const existing = this._getActiveLease(runtime);
    if (existing && existing.userId !== uid) {
      throw createTaskBrowserError(409, "UPSTREAM_BUSY", "当前任务窗口已由其他用户接管，请稍后再试");
    }

    let acquired;
    try {
      acquired = await runtime.acquireTaskLease(uid, normalizedCid || existing?.cid || "", effectiveTtlMs);
    } catch (err) {
      if (err && typeof err.code === "string" && RECOGNIZED_ERROR_CODE_SET.has(err.code)) {
        throw err;
      }
      throw createTaskBrowserError(409, "UPSTREAM_BUSY", "当前任务窗口已被占用，请稍后再试", err);
    }

    if (!acquired || acquired.ok === false) {
      throw createTaskBrowserError(409, "UPSTREAM_BUSY", "当前任务窗口已由其他用户接管，请稍后再试");
    }

    const resolvedCid = String(acquired.cid ?? (normalizedCid || existing?.cid || "")).trim();
    const expiresAt = Number(acquired.expiresAt) || this._nowFn() + effectiveTtlMs;

    state.activeLeaseTtlMs = effectiveTtlMs;
    this._clearDisconnectGraceTimer(state);
    this._armIdleTimer(state, runtime, { userId: uid, cid: resolvedCid, ttlMs: effectiveTtlMs });

    const payload = {
      ok: true,
      slotId: state.slotId,
      cid: resolvedCid,
      takeoverActive: true,
      active: true,
      status: "active",
      leaseOwner: uid,
      userId: uid,
      expiresAt,
      ttlMs: effectiveTtlMs,
    };

    this._broadcastEvent(state, "lease", payload);
    return payload;
  }

  async releaseTask(runtime, { userId = "", cid = "", force = false, reason = "user" } = {}) {
    assertRuntime(runtime);
    const state = this._getSlotState(runtime.slotId);
    state.runtime = runtime;

    const uid = String(userId ?? "").trim();
    const normalizedCid = String(cid ?? "").trim();
    const now = this._nowFn();
    const rawLease = typeof runtime.getTaskLease === "function" ? runtime.getTaskLease() : null;

    // No lease at all or already inactive -> strictly idempotent 200
    if (!rawLease || typeof rawLease !== "object" || rawLease.active === false || !rawLease.userId) {
      this._clearIdleTimer(state);
      this._clearDisconnectGraceTimer(state);
      state.activeLeaseTtlMs = null;
      return {
        ok: true,
        slotId: state.slotId,
        cid: normalizedCid,
        released: true,
        alreadyReleased: true,
        takeoverActive: false,
        active: false,
        leaseOwner: null,
        reason: String(reason || "user"),
      };
    }

    const exp = Number(rawLease.expiresAt);
    const isExpired = Number.isFinite(exp) && exp > 0 && exp <= now;

    // Active lease held by someone else & not forced -> 403 FORBIDDEN (leave original lease untouched!)
    if (!isExpired && !force && (!uid || rawLease.userId !== uid)) {
      throw createTaskBrowserError(403, "FORBIDDEN", "无权释放其他用户的任务接管锁");
    }

    const resolvedCid = String(rawLease.cid || normalizedCid || "").trim();
    const effectiveReason = isExpired && reason === "user" ? "idle_timeout" : String(reason || "user");

    this._clearIdleTimer(state);
    this._clearDisconnectGraceTimer(state);
    state.activeLeaseTtlMs = null;

    if (typeof runtime.releaseTaskLease === "function") {
      await runtime.releaseTaskLease(rawLease.userId, resolvedCid, Boolean(force || isExpired));
    }

    const isTimeout = effectiveReason === "idle_timeout";
    const broadcastPayload = {
      slotId: state.slotId,
      cid: resolvedCid,
      active: false,
      takeoverActive: false,
      released: true,
      expired: isTimeout,
      status: isTimeout ? "expired" : "released",
      leaseOwner: null,
      userId: null,
      reason: effectiveReason,
    };
    this._broadcastEvent(state, "lease", broadcastPayload);

    return {
      ok: true,
      slotId: state.slotId,
      cid: resolvedCid,
      released: true,
      alreadyReleased: isExpired && !force,
      takeoverActive: false,
      active: false,
      leaseOwner: null,
      reason: effectiveReason,
    };
  }

  async forwardTaskInput(runtime, { userId, cid = "", ...inputPayload } = {}) {
    assertRuntime(runtime);
    const uid = String(userId ?? "").trim();
    if (!uid) {
      throw createTaskBrowserError(403, "FORBIDDEN", "缺少有效的用户身份标识");
    }
    if (typeof runtime.isLoginLocked === "function" && runtime.isLoginLocked()) {
      throw createTaskBrowserError(409, "UPSTREAM_BUSY", "当前槽位正在执行远程登录验证，无法转发输入");
    }

    const activeLease = this._getActiveLease(runtime);
    if (!activeLease) {
      throw createTaskBrowserError(403, "FORBIDDEN", "当前未持有任务接管锁，请先接管操作");
    }
    if (activeLease.userId !== uid) {
      throw createTaskBrowserError(403, "FORBIDDEN", "无权向其他用户接管的任务窗口转发输入");
    }

    const normalizedCid = String(cid ?? "").trim();
    if (normalizedCid && activeLease.cid && normalizedCid !== activeLease.cid) {
      throw createTaskBrowserError(403, "FORBIDDEN", "当前接管锁所属会话与请求会话不一致");
    }

    const state = this._getSlotState(runtime.slotId);
    state.runtime = runtime;
    const page = (typeof runtime.getPageForCid === "function" ? runtime.getPageForCid(normalizedCid) : null) || runtime.page;
    if (!page) {
      throw createTaskBrowserError(502, "PROXY_10808_ERROR", "槽位浏览器页面未就绪");
    }

    const pageMeta = safeReadPageMeta(page);
    const realViewport = pageMeta.hasExplicitViewport
      ? pageMeta.viewport
      : state.lastFrame?.viewport || DEFAULT_TASK_VIEWPORT;
    const normalizedInput = normalizeTaskInputPayload(inputPayload, realViewport);

    // Renew lease & reset idle timeout on every authorized input, preserving custom takeover ttlMs
    const leaseCid = activeLease.cid || normalizedCid;
    const renewTtlMs = state.activeLeaseTtlMs || this._leaseTtlMs;
    const renewed =
      typeof runtime.acquireTaskLease === "function"
        ? await runtime.acquireTaskLease(uid, leaseCid, renewTtlMs)
        : activeLease;
    const leaseExpiresAt = Number(renewed?.expiresAt) || this._nowFn() + renewTtlMs;
    this._armIdleTimer(state, runtime, { userId: uid, cid: leaseCid, ttlMs: renewTtlMs });

    const dispatch = async () => {
      // Re-verify ownership right before dispatching inside serialized queue
      const latestLease = this._getActiveLease(runtime);
      if (!latestLease || latestLease.userId !== uid) {
        throw createTaskBrowserError(403, "FORBIDDEN", "任务接管锁已释放或失效");
      }

      const mouse = page.mouse;
      const keyboard = page.keyboard;

      switch (normalizedInput.type) {
        case "click": {
          await mouse.click(normalizedInput.x, normalizedInput.y, {
            button: normalizedInput.button,
            clickCount: 1,
          });
          break;
        }
        case "dblclick": {
          if (typeof mouse.dblclick === "function") {
            await mouse.dblclick(normalizedInput.x, normalizedInput.y, { button: normalizedInput.button });
          } else {
            await mouse.click(normalizedInput.x, normalizedInput.y, {
              button: normalizedInput.button,
              clickCount: 2,
            });
          }
          break;
        }
        case "drag": {
          await mouse.move(normalizedInput.fromX, normalizedInput.fromY);
          await mouse.down({ button: normalizedInput.button });
          try {
            await mouse.move(normalizedInput.toX, normalizedInput.toY, { steps: normalizedInput.steps });
          } finally {
            await mouse.up({ button: normalizedInput.button });
          }
          break;
        }
        case "mousedown": {
          await mouse.move(normalizedInput.x, normalizedInput.y);
          await mouse.down({ button: normalizedInput.button });
          break;
        }
        case "mouseup": {
          await mouse.move(normalizedInput.x, normalizedInput.y);
          await mouse.up({ button: normalizedInput.button });
          break;
        }
        case "mousemove": {
          await mouse.move(normalizedInput.x, normalizedInput.y);
          break;
        }
        case "wheel": {
          if (typeof mouse.move === "function") {
            await mouse.move(normalizedInput.x, normalizedInput.y);
          }
          await mouse.wheel(normalizedInput.deltaX, normalizedInput.deltaY);
          break;
        }
        case "key": {
          await keyboard.press(normalizedInput.chord);
          break;
        }
        case "type": {
          const isPureAscii = /^[\x20-\x7E\r\n\t]*$/.test(normalizedInput.text);
          if (isPureAscii && typeof keyboard.type === "function") {
            await keyboard.type(normalizedInput.text);
          } else if (typeof keyboard.insertText === "function") {
            await keyboard.insertText(normalizedInput.text);
          } else {
            await keyboard.type(normalizedInput.text);
          }
          break;
        }
        case "paste": {
          if (typeof keyboard.insertText === "function") {
            await keyboard.insertText(normalizedInput.text);
          } else {
            await keyboard.type(normalizedInput.text);
          }
          break;
        }
        default:
          throw createTaskBrowserError(400, "FORBIDDEN", "不支持的任务交互输入类型");
      }

      this._schedulePostInputRefresh(state, runtime);
    };

    const runPromise = state.inputChain.then(dispatch, dispatch);
    state.inputChain = runPromise.catch(() => {});
    await runPromise;

    return {
      ok: true,
      slotId: state.slotId,
      cid: leaseCid,
      type: normalizedInput.type,
      viewport: realViewport,
      leaseExpiresAt,
    };
  }

  getTaskBrowserState(runtime) {
    assertRuntime(runtime);
    const state = this._slots.get(String(runtime.slotId).trim());
    const lease = this._getActiveLease(runtime);
    return {
      slotId: String(runtime.slotId).trim(),
      streaming: Boolean(state && state.mode !== "idle" && state.observers.size > 0),
      mode: state ? state.mode : "idle",
      observerCount: state ? state.observers.size : 0,
      takeoverActive: Boolean(lease),
      leaseOwner: lease?.userId || null,
      cid: lease?.cid || "",
      expiresAt: lease?.expiresAt || null,
      navigationFrozen: Boolean(lease),
    };
  }

  async forceReleaseTaskForSlot(runtime, reason = "slot_suspended") {
    return this.releaseTask(runtime, { force: true, reason });
  }

  async disposeTaskBrowser(runtimeOrSlotId) {
    const slotId =
      typeof runtimeOrSlotId === "string"
        ? runtimeOrSlotId.trim()
        : String(runtimeOrSlotId?.slotId || "").trim();
    if (!slotId) return;
    const state = this._slots.get(slotId);
    if (!state) return;

    state.disposing = true;
    this._clearIdleTimer(state);
    this._clearDisconnectGraceTimer(state);

    for (const observer of Array.from(state.observers)) {
      observer.cleanup({ suppressAutoRelease: true });
      try {
        if (!observer.res.writableEnded && !observer.res.destroyed) {
          observer.res.end();
        }
      } catch {}
    }

    await this._stopCapture(state);
    this._clearIdleTimer(state);
    this._clearDisconnectGraceTimer(state);
    if (state.cdpStartupTimer) {
      clearTimeout(state.cdpStartupTimer);
      state.cdpStartupTimer = null;
    }
    if (state.fallbackTimer) {
      clearInterval(state.fallbackTimer);
      state.fallbackTimer = null;
    }
    if (state.postInputCaptureTimer) {
      clearTimeout(state.postInputCaptureTimer);
      state.postInputCaptureTimer = null;
    }
    state.activeLeaseTtlMs = null;
    this._slots.delete(slotId);
  }
}

export function createTaskBrowserController(options = {}) {
  return new SlotTaskBrowserController(options);
}

const defaultTaskBrowserController = createTaskBrowserController();

export async function attachTaskStream(runtime, req, res, options = {}) {
  return defaultTaskBrowserController.attachTaskStream(runtime, req, res, options);
}

export async function takeoverTask(runtime, options = {}) {
  return defaultTaskBrowserController.takeoverTask(runtime, options);
}

export const takeover = takeoverTask;

export async function releaseTask(runtime, options = {}) {
  return defaultTaskBrowserController.releaseTask(runtime, options);
}

export const release = releaseTask;

export async function forwardTaskInput(runtime, options = {}) {
  return defaultTaskBrowserController.forwardTaskInput(runtime, options);
}

export const forwardInput = forwardTaskInput;

export function getTaskBrowserState(runtime) {
  return defaultTaskBrowserController.getTaskBrowserState(runtime);
}

export async function forceReleaseTaskForSlot(runtime, reason = "slot_suspended") {
  return defaultTaskBrowserController.forceReleaseTaskForSlot(runtime, reason);
}

export async function disposeTaskBrowser(runtimeOrSlotId) {
  return defaultTaskBrowserController.disposeTaskBrowser(runtimeOrSlotId);
}
