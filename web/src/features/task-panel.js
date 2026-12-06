/**
 * Task 模式可接管远程浏览器交互控制台（M11 Frontend-Composer）。
 * - 接入 M07 app-store 与 overlay-manager：打开任务面板时自动暂存并收起分屏画布，双向互斥。
 * - 连接只读 GET SSE（GET /api/gemini/task/stream?cid=...）渲染实时画面，瞬断自动退避重连并展示重连轻提示。
 * - 提供“接管操作”、“交还 AI 继续”与“暂停任务”；接管态按真实视口比例转发点击、双击、拖拽、滚轮、键盘按键与剪贴板粘贴至 POST /api/gemini/task/input。
 * - 关闭面板、按 Esc（唯一经 overlay-manager LIFO 调度）、打开画布、切换页面/会话与 pagehide 均自动单飞调用 POST /api/gemini/task/release 释放接管锁交还 AI。
 * - 严禁直接导入画布模块，严禁注册全局键盘/离开拦截监听或调用原生对话框。
 */

import { UI_COPY } from "../core/ui-copy.js";
import { appStore } from "../core/app-store.js";
import { OVERLAY_TYPES, overlayManager } from "../core/overlay-manager.js";
import { apiClient, translateError } from "../core/api-client.js";
import { Icons } from "../icons.js";

export const TASK_PANEL_OVERLAY_ID = "gem-task-remote-panel";
export const DEFAULT_REMOTE_VIEWPORT = Object.freeze({ width: 1280, height: 800 });
export const TASK_DRAG_THRESHOLD_PX = 6;
export const TASK_WHEEL_THROTTLE_MS = 50;
export const TASK_INPUT_MAX_QUEUE = 64;
export const REMOTE_MODIFIER_ONLY_KEYS = Object.freeze([
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "CapsLock",
  "NumLock",
  "ScrollLock",
  "Dead",
]);

const MODIFIER_ONLY_SET = new Set(REMOTE_MODIFIER_ONLY_KEYS);
const DOUBLE_CLICK_MAX_MS = 320;
const DOUBLE_CLICK_MAX_DIST_PX = 8;

function resolveViewport(viewport) {
  const w = Number(viewport?.width);
  const h = Number(viewport?.height);
  return {
    width: Number.isFinite(w) && w > 0 ? Math.round(w) : DEFAULT_REMOTE_VIEWPORT.width,
    height: Number.isFinite(h) && h > 0 ? Math.round(h) : DEFAULT_REMOTE_VIEWPORT.height,
  };
}

export function computeContainedRect(rect, viewport = DEFAULT_REMOTE_VIEWPORT) {
  const left = Number(rect?.left) || 0;
  const top = Number(rect?.top) || 0;
  const width = Number(rect?.width) || 0;
  const height = Number(rect?.height) || 0;
  if (width <= 0 || height <= 0) {
    return { left, top, width: 0, height: 0 };
  }

  const vp = resolveViewport(viewport);
  const boxRatio = width / height;
  const vpRatio = vp.width / vp.height;

  let renderWidth = width;
  let renderHeight = height;
  let offsetX = 0;
  let offsetY = 0;

  if (boxRatio > vpRatio) {
    renderHeight = height;
    renderWidth = height * vpRatio;
    offsetX = (width - renderWidth) / 2;
  } else {
    renderWidth = width;
    renderHeight = width / vpRatio;
    offsetY = (height - renderHeight) / 2;
  }

  return {
    left: left + offsetX,
    top: top + offsetY,
    width: renderWidth,
    height: renderHeight,
  };
}

export function mapClientPointToViewport(clientX, clientY, rect, viewport = DEFAULT_REMOTE_VIEWPORT) {
  const vp = resolveViewport(viewport);
  const contained = computeContainedRect(rect, vp);
  const cx = Number(clientX);
  const cy = Number(clientY);

  if (contained.width <= 0 || contained.height <= 0 || !Number.isFinite(cx) || !Number.isFinite(cy)) {
    return { x: 0, y: 0, localX: 0, localY: 0, inside: false };
  }

  const rawLocalX = cx - contained.left;
  const rawLocalY = cy - contained.top;
  const inside =
    rawLocalX >= 0 &&
    rawLocalX <= contained.width &&
    rawLocalY >= 0 &&
    rawLocalY <= contained.height;

  const clampedLocalX = Math.max(0, Math.min(contained.width, rawLocalX));
  const clampedLocalY = Math.max(0, Math.min(contained.height, rawLocalY));
  const rx = clampedLocalX / contained.width;
  const ry = clampedLocalY / contained.height;

  const x = Math.max(0, Math.min(vp.width - 1, Math.round(rx * vp.width)));
  const y = Math.max(0, Math.min(vp.height - 1, Math.round(ry * vp.height)));

  return {
    x,
    y,
    localX: clampedLocalX,
    localY: clampedLocalY,
    inside,
  };
}

export function buildKeyInputPayload(keyEvent, cid = "") {
  if (!keyEvent || typeof keyEvent !== "object") return null;
  if (keyEvent.isComposing || keyEvent.keyCode === 229) return null;

  const key = String(keyEvent.key ?? "");
  if (!key || key === "Escape" || MODIFIER_ONLY_SET.has(key)) {
    return null;
  }

  const ctrlKey = Boolean(keyEvent.ctrlKey);
  const metaKey = Boolean(keyEvent.metaKey);
  const altKey = Boolean(keyEvent.altKey);
  const shiftKey = Boolean(keyEvent.shiftKey);

  // Ctrl/Meta+V 留给原生 paste 事件转发剪贴板文本
  if ((ctrlKey || metaKey) && !altKey && key.toLowerCase() === "v") {
    return null;
  }

  const normalizedCid = String(cid ?? "").trim();
  if (key.length === 1 && !ctrlKey && !metaKey && !altKey) {
    return {
      cid: normalizedCid,
      type: "type",
      text: key,
    };
  }

  return {
    cid: normalizedCid,
    type: "key",
    key,
    code: String(keyEvent.code ?? ""),
    ctrlKey,
    metaKey,
    shiftKey,
    altKey,
  };
}

export function parseTaskFramePayload(frameData = {}) {
  if (!frameData) return null;
  if (typeof frameData === "string") {
    const trimmed = frameData.trim();
    if (!trimmed) return null;
    const isDirectUrl = /^(data:|https?:\/\/|blob:|\/)/i.test(trimmed);
    return {
      imageUrl: isDirectUrl ? trimmed : `data:image/jpeg;base64,${trimmed}`,
      viewport: null,
      url: "",
      title: "",
      timestamp: Date.now(),
    };
  }
  if (typeof frameData !== "object") return null;

  const rawImage = String(
    frameData.dataUrl ?? frameData.image ?? frameData.frame ?? frameData.data ?? "",
  ).trim();
  if (!rawImage) return null;

  const mimeType = String(frameData.mimeType ?? "image/jpeg").trim() || "image/jpeg";
  const isDirectUrl = /^(data:|https?:\/\/|blob:|\/)/i.test(rawImage);
  const imageUrl = isDirectUrl ? rawImage : `data:${mimeType};base64,${rawImage}`;

  const rawVpW = Number(frameData.viewport?.width ?? frameData.width);
  const rawVpH = Number(frameData.viewport?.height ?? frameData.height);
  const viewport =
    Number.isFinite(rawVpW) && rawVpW > 0 && Number.isFinite(rawVpH) && rawVpH > 0
      ? { width: Math.round(rawVpW), height: Math.round(rawVpH) }
      : null;

  const ts = Number(frameData.timestamp);
  return {
    imageUrl,
    viewport,
    url: String(frameData.url ?? "").trim(),
    title: String(frameData.title ?? "").trim(),
    timestamp: Number.isFinite(ts) && ts > 0 ? ts : Date.now(),
  };
}

function resolveMouseButtonName(buttonCode) {
  if (buttonCode === 2) return "right";
  if (buttonCode === 1) return "middle";
  return "left";
}

const TASK_EXTENDED_COPY = Object.freeze({
  takingOver: "正在接管操作",
  releasedToAi: "已交还 AI 继续",
  taskPaused: "任务已暂停",
});

function getConnectionStatusMeta({ connectionState, takeoverActive, paused, streamError }) {
  if (streamError || connectionState === "error") {
    return { tone: "error", label: "画面连接异常" };
  }
  if (connectionState === "reconnecting") {
    return { tone: "reconnecting", label: "正在重连…" };
  }
  if (paused) {
    return { tone: "paused", label: TASK_EXTENDED_COPY.taskPaused };
  }
  if (takeoverActive) {
    return { tone: "takeover", label: TASK_EXTENDED_COPY.takingOver };
  }
  if (connectionState === "connected") {
    return { tone: "connected", label: "实时同步中" };
  }
  if (connectionState === "connecting") {
    return { tone: "connecting", label: "正在连接…" };
  }
  return { tone: "idle", label: "等待画面" };
}

function createIconSpan(doc, className, svgMarkup) {
  const el = doc.createElement("span");
  el.className = className;
  el.setAttribute("aria-hidden", "true");
  el.innerHTML = svgMarkup || "";
  return el;
}

function createTextSpan(doc, className, content) {
  const el = doc.createElement("span");
  if (className) el.className = className;
  el.textContent = String(content ?? "");
  return el;
}

export function createTaskPanel(options = {}) {
  const store = options.store ?? appStore;
  const overlays = options.overlays ?? overlayManager;
  const api = options.api ?? apiClient;
  const doc = options.doc !== undefined ? options.doc : (globalThis.document ?? null);
  const win = options.win !== undefined ? options.win : (globalThis.window ?? null);
  const sendBeaconImpl = typeof options.sendBeaconImpl === "function" ? options.sendBeaconImpl : null;

  const wheelThrottleMs =
    Number.isFinite(Number(options.wheelThrottleMs)) && Number(options.wheelThrottleMs) >= 0
      ? Number(options.wheelThrottleMs)
      : TASK_WHEEL_THROTTLE_MS;
  const dragThresholdPx =
    Number.isFinite(Number(options.dragThresholdPx)) && Number(options.dragThresholdPx) >= 0
      ? Number(options.dragThresholdPx)
      : TASK_DRAG_THRESHOLD_PX;
  const maxReconnectAttempts =
    Number.isFinite(Number(options.maxReconnectAttempts)) && Number(options.maxReconnectAttempts) >= 0
      ? Math.floor(Number(options.maxReconnectAttempts))
      : 8;
  const reconnectBaseDelayMs =
    Number.isFinite(Number(options.reconnectBaseDelayMs)) && Number(options.reconnectBaseDelayMs) > 0
      ? Number(options.reconnectBaseDelayMs)
      : 1000;
  const reconnectMaxDelayMs =
    Number.isFinite(Number(options.reconnectMaxDelayMs)) && Number(options.reconnectMaxDelayMs) > 0
      ? Number(options.reconnectMaxDelayMs)
      : 15000;
  const idleTimeoutMs =
    Number.isFinite(Number(options.idleTimeoutMs)) && Number(options.idleTimeoutMs) > 0
      ? Number(options.idleTimeoutMs)
      : 120000;

  const onPauseTask = typeof options.onPauseTask === "function" ? options.onPauseTask : null;
  const onRelease = typeof options.onRelease === "function" ? options.onRelease : null;
  const onClose = typeof options.onClose === "function" ? options.onClose : null;
  const onStateChange = typeof options.onStateChange === "function" ? options.onStateChange : null;
  const onConversationSync = typeof options.onConversationSync === "function" ? options.onConversationSync : null;

  let containerEl = null;
  let splitContainerEl = options.splitContainer ?? null;
  let viewportEl = null;
  let frameImgEl = null;
  let backdropEl = null;
  let statusBadgeEl = null;
  let statusLabelEl = null;
  let captionEl = null;
  let renderedHasReconnectBar = false;
  let renderedHasStreamError = false;
  let destroyed = false;
  let unsubscribeStore = null;

  let isOpen = false;
  let activeCid = "";
  let panelTitle = UI_COPY.canvasMedia.taskRemoteScreen;
  let statusText = "";
  let connectionState = "idle";
  let reconnectNotice = "";
  let streamError = "";
  let frameUrl = "";
  let pageUrl = "";
  let pageTitle = "";
  let lastFrameAt = 0;
  let viewport = { ...DEFAULT_REMOTE_VIEWPORT };

  let localTakeoverActive = false;
  let localPaused = false;
  let localLeaseOwner = null;
  let takeoverEpoch = 0;
  let lastReleasedEpoch = 0;
  let takeoverInFlightPromise = null;
  let releaseInFlightPromise = null;
  let releaseInFlightEpoch = -1;
  let closingSelf = false;
  let streamHandle = null;
  let streamGeneration = 0;
  let reconnectNotifiedThisDrop = false;

  let dragState = null;
  let lastClickInfo = null;
  let wheelTimer = null;
  let pendingWheel = null;
  let rippleEl = null;
  let rippleTimer = null;

  const inputQueue = [];
  let inputDraining = false;

  function getCurrentRole() {
    return store.getState().role || "user";
  }

  function computeSnapshot() {
    const st = store.getState();
    return Object.freeze({
      open: isOpen,
      cid: activeCid,
      title: panelTitle,
      statusText,
      connectionState,
      reconnectNotice,
      streamError,
      frameUrl,
      pageUrl,
      pageTitle,
      lastFrameAt,
      viewport: { ...viewport },
      takeoverActive: localTakeoverActive,
      paused: localPaused,
      leaseOwner: localLeaseOwner,
      pendingInputs: inputQueue.length,
      activePanel: st.activePanel,
    });
  }

  function notifyStateChange() {
    if (destroyed || !onStateChange) return;
    try {
      onStateChange(computeSnapshot());
    } catch {
      // 忽略外部状态订阅异常
    }
  }

  function syncSplitContainerClass() {
    if (!splitContainerEl || !splitContainerEl.classList) return;
    splitContainerEl.classList.toggle("has-remote-browser", isOpen);
  }

  function clearWheelTimer(reason = "cancelled") {
    if (wheelTimer) {
      clearTimeout(wheelTimer);
      wheelTimer = null;
    }
    if (pendingWheel) {
      const resolvers = pendingWheel.resolvers || [];
      pendingWheel = null;
      for (const resolve of resolvers) {
        resolve({ sent: false, reason });
      }
    }
  }

  function clearRippleTimer() {
    if (rippleTimer) {
      clearTimeout(rippleTimer);
      rippleTimer = null;
    }
  }

  function clearPendingInputs(reason = "cancelled") {
    clearWheelTimer(reason);
    dragState = null;
    while (inputQueue.length > 0) {
      const entry = inputQueue.shift();
      entry.resolve({ sent: false, reason });
    }
  }

  function abortStreamHandle() {
    streamGeneration += 1;
    if (streamHandle && typeof streamHandle.abort === "function") {
      try {
        streamHandle.abort("TASK_PANEL_CLOSED");
      } catch {
        // 忽略中断异常
      }
    }
    streamHandle = null;
    reconnectNotifiedThisDrop = false;
  }

  function resolveSendBeaconFn() {
    if (sendBeaconImpl) return sendBeaconImpl;
    const nav = win?.navigator ?? globalThis.navigator ?? null;
    if (nav && typeof nav.sendBeacon === "function") {
      return nav.sendBeacon.bind(nav);
    }
    return null;
  }

  async function releaseTakeoverInternal({
    reason = "user",
    cid = activeCid,
    useBeacon = false,
    syncStore = true,
    silent = false,
  } = {}) {
    const resolvedCid = String(cid ?? activeCid ?? "").trim();
    const needsRelease = Boolean(
      localTakeoverActive ||
      takeoverInFlightPromise ||
      (takeoverEpoch > 0 && lastReleasedEpoch < takeoverEpoch),
    );

    if (!needsRelease) {
      return { ok: true, released: false };
    }

    const epochToRelease = takeoverEpoch || 1;
    if (releaseInFlightPromise && releaseInFlightEpoch === epochToRelease) {
      return releaseInFlightPromise;
    }

    lastReleasedEpoch = epochToRelease;
    localTakeoverActive = false;
    localLeaseOwner = null;
    localPaused = false;
    clearPendingInputs("released");

    if (syncStore && store.getState().taskPanelState.open) {
      store.setTaskTakeover(false, null);
      store.setTaskPaused(false);
    }
    if (!silent) {
      render();
      notifyStateChange();
    }

    const run = (async () => {
      let apiReleaseResponse = null;
      try {
        if (useBeacon) {
          const beaconFn = resolveSendBeaconFn();
          if (beaconFn) {
            const bodyJson = JSON.stringify({ cid: resolvedCid, reason });
            const payload =
              typeof Blob === "function"
                ? new Blob([bodyJson], { type: "application/json" })
                : bodyJson;
            const sent = Boolean(beaconFn("/api/gemini/task/release", payload));
            if (sent) {
              return { ok: true, released: true, beacon: true };
            }
          }
        }
        apiReleaseResponse = await api.releaseTask({ cid: resolvedCid, reason });
        return {
          ok: true,
          released: true,
          watchRequestId: String(apiReleaseResponse?.watchRequestId || "").trim(),
          isUpstreamGenerating: Boolean(apiReleaseResponse?.isUpstreamGenerating),
          relinquishedNative: Boolean(apiReleaseResponse?.relinquishedNative),
        };
      } catch (err) {
        return {
          ok: false,
          released: true,
          error: translateError(err, { role: getCurrentRole(), context: "mutation" }),
        };
      } finally {
        if (releaseInFlightEpoch === epochToRelease) {
          releaseInFlightPromise = null;
          releaseInFlightEpoch = -1;
        }
        if (onRelease) {
          try {
            onRelease({ cid: resolvedCid, reason, response: apiReleaseResponse });
          } catch {
            // 忽略外部回调异常
          }
        }
      }
    })();

    releaseInFlightEpoch = epochToRelease;
    releaseInFlightPromise = run;
    return run;
  }

  function updateFrameInPlace() {
    if (
      destroyed ||
      !isOpen ||
      !containerEl ||
      !frameImgEl ||
      !viewportEl ||
      frameImgEl.parentNode !== viewportEl
    ) {
      return false;
    }
    if (reconnectNotice || streamError || renderedHasReconnectBar || renderedHasStreamError) {
      return false;
    }

    frameImgEl.src = frameUrl;
    frameImgEl.alt = pageTitle || UI_COPY.canvasMedia.taskRemoteScreen;

    const statusMeta = getConnectionStatusMeta({
      connectionState,
      takeoverActive: localTakeoverActive,
      paused: localPaused,
      streamError,
    });
    if (statusBadgeEl) {
      statusBadgeEl.className = `gem-task-status-badge is-${statusMeta.tone}`;
    }
    if (statusLabelEl) {
      statusLabelEl.textContent = statusMeta.label;
    }
    if (captionEl && !localTakeoverActive) {
      if (pageUrl || statusText) {
        captionEl.textContent = statusText || pageUrl;
      } else {
        captionEl.textContent = "点击上方“接管操作”即可直接交互，随时可交还 AI 继续执行。";
      }
    }
    return true;
  }

  function handleStreamEvent(frame, gen) {
    if (destroyed || !isOpen || gen !== streamGeneration || !frame) return;
    const eventName = String(frame.event || "message").trim().toLowerCase();
    const data = frame.data;

    if (eventName === "frame" || eventName === "screenshot" || eventName === "message") {
      const parsed = parseTaskFramePayload(data);
      if (parsed) {
        const hadFrame = Boolean(frameUrl);
        frameUrl = parsed.imageUrl;
        if (parsed.viewport) {
          viewport = { ...parsed.viewport };
        }
        if (parsed.url) pageUrl = parsed.url;
        if (parsed.title) pageTitle = parsed.title;
        lastFrameAt = parsed.timestamp;
        connectionState = "connected";
        reconnectNotice = "";
        streamError = "";
        reconnectNotifiedThisDrop = false;
        store.setTaskConnectionState("connected");
        if (!hadFrame || !updateFrameInPlace()) {
          render();
        }
        notifyStateChange();
        return;
      }
    }

    if (eventName === "status" || eventName === "task_status") {
      if (data && typeof data === "object") {
        if (typeof data.statusText === "string" || typeof data.message === "string") {
          statusText = String(data.statusText ?? data.message ?? "");
        }
        if (data.clearFrame === true || data.mode === "waiting_remote_browser") {
          frameUrl = "";
          if (data.connected === true) {
            connectionState = "connected";
            reconnectNotice = "";
            streamError = "";
            store.setTaskConnectionState("connected");
          }
        }
        if (typeof data.paused === "boolean") {
          localPaused = data.paused;
          store.setTaskPaused(localPaused);
        }
        if (data.takeoverActive === false && localTakeoverActive) {
          localTakeoverActive = false;
          localLeaseOwner = null;
          lastReleasedEpoch = takeoverEpoch;
          clearPendingInputs("server_released");
          store.setTaskTakeover(false, null);
        }
        render();
        notifyStateChange();
      }
      return;
    }

    if (eventName === "lease" || eventName === "takeover") {
      if (data && typeof data === "object") {
        const isReleased =
          data.released === true ||
          data.expired === true ||
          data.active === false ||
          data.takeoverActive === false ||
          data.status === "released" ||
          data.status === "expired";
        const isActive =
          !isReleased &&
          (data.active === true || data.takeoverActive === true || data.status === "active");
        const ownerRaw = data.leaseOwner ?? data.owner ?? data.userId ?? null;
        const owner =
          ownerRaw !== null && ownerRaw !== undefined && String(ownerRaw).trim()
            ? String(ownerRaw).trim()
            : null;
        const currentUserId = store.getState().user?.id ?? null;

        if (isReleased) {
          const wasTakeover = localTakeoverActive;
          localTakeoverActive = false;
          localLeaseOwner = null;
          if (wasTakeover) {
            lastReleasedEpoch = takeoverEpoch;
            clearPendingInputs("lease_released");
            store.setTaskTakeover(false, null);
            overlays.toast(TASK_EXTENDED_COPY.releasedToAi, { type: "info", durationMs: 2600 });
          }
          render();
          notifyStateChange();
          return;
        }

        if (isActive) {
          if (owner) {
            localLeaseOwner = owner;
          }
          if (currentUserId && owner && owner === String(currentUserId)) {
            if (!localTakeoverActive) {
              localTakeoverActive = true;
              store.setTaskTakeover(true, localLeaseOwner);
            }
          } else if (currentUserId && owner && owner !== String(currentUserId) && localTakeoverActive) {
            localTakeoverActive = false;
            lastReleasedEpoch = takeoverEpoch;
            clearPendingInputs("lease_lost");
            store.setTaskTakeover(false, localLeaseOwner);
            overlays.toast(TASK_EXTENDED_COPY.releasedToAi, { type: "info", durationMs: 2600 });
          }
          render();
          notifyStateChange();
        }
      }
      return;
    }

    if (eventName === "conversation_sync") {
      if (data && typeof data === "object" && onConversationSync) {
        try {
          onConversationSync({
            ...data,
            cid: String(data.cid || activeCid || "").trim(),
          });
        } catch {
          // 忽略外部同步回调异常
        }
      }
      return;
    }

    if (eventName === "lease_released" || eventName === "takeover_released" || eventName === "lease_expired") {
      if (localTakeoverActive) {
        localTakeoverActive = false;
        localLeaseOwner = null;
        lastReleasedEpoch = takeoverEpoch;
        clearPendingInputs("lease_expired");
        store.setTaskTakeover(false, null);
        overlays.toast(TASK_EXTENDED_COPY.releasedToAi, { type: "info", durationMs: 2600 });
        render();
        notifyStateChange();
      }
    }
  }

  function connectStream(targetCid) {
    abortStreamHandle();
    const gen = streamGeneration;
    connectionState = "connecting";
    reconnectNotice = "";
    streamError = "";
    store.setTaskConnectionState("connecting");
    render();
    notifyStateChange();

    streamHandle = api.openTaskStream(targetCid, {
      allowReconnect: true,
      maxReconnectAttempts,
      reconnectBaseDelayMs,
      reconnectMaxDelayMs,
      idleTimeoutMs,
      role: getCurrentRole(),
      onStatus: (status, meta = {}) => {
        if (destroyed || !isOpen || gen !== streamGeneration) return;
        if (status === "connecting") {
          connectionState = meta.reconnectCount > 0 ? "reconnecting" : "connecting";
          store.setTaskConnectionState(connectionState);
        } else if (status === "open") {
          connectionState = "connected";
          reconnectNotice = "";
          streamError = "";
          reconnectNotifiedThisDrop = false;
          store.setTaskConnectionState("connected");
        } else if (status === "reconnecting") {
          connectionState = "reconnecting";
          reconnectNotice = UI_COPY.feedback.reconnecting;
          store.setTaskConnectionState("reconnecting");
        } else if (status === "closed") {
          if (connectionState !== "error") {
            connectionState = "idle";
            store.setTaskConnectionState("idle");
          }
        }
        render();
        notifyStateChange();
      },
      onReconnectNotice: (_attempt, message) => {
        if (destroyed || !isOpen || gen !== streamGeneration) return;
        const noticeText = String(message || UI_COPY.feedback.reconnecting);
        reconnectNotice = noticeText;
        connectionState = "reconnecting";
        if (!reconnectNotifiedThisDrop) {
          reconnectNotifiedThisDrop = true;
          overlays.toast(noticeText, { type: "info", durationMs: 3200 });
        }
        render();
        notifyStateChange();
      },
      onEvent: (frame) => {
        handleStreamEvent(frame, gen);
      },
      onError: (err, translated) => {
        if (destroyed || !isOpen || gen !== streamGeneration) return;
        const resolved = translated || translateError(err, { role: getCurrentRole() });
        connectionState = "error";
        reconnectNotice = "";
        streamError = resolved.message || UI_COPY.feedback.serviceUnavailable;
        store.setTaskConnectionState("error");
        render();
        notifyStateChange();
      },
    });
  }

  function registerPanelOverlay() {
    overlays.register({
      id: TASK_PANEL_OVERLAY_ID,
      type: OVERLAY_TYPES.DRAWER,
      closeOnEsc: true,
      closeOnBackdrop: true,
      backdropEl,
      meta: { cid: activeCid },
      onClose: ({ reason }) => close({ reason: reason || "escape" }),
    });
  }

  function open({ cid = "", title = "", statusText: initialStatus = "" } = {}) {
    if (destroyed) {
      return { opened: false, cid: "", closedCanvas: false };
    }
    const prevState = store.getState();
    const closedCanvas = Boolean(prevState.canvasState.open);
    const resolvedCid = String(cid || prevState.cid || "").trim();
    const prevCid = activeCid;
    const isSwitchingCid = Boolean(prevCid && resolvedCid !== prevCid);
    const hadActiveSession = isOpen || localTakeoverActive || Boolean(takeoverInFlightPromise);

    if (isSwitchingCid) {
      if (hadActiveSession) {
        abortStreamHandle();
        clearPendingInputs("conversation_changed");
        if (
          localTakeoverActive ||
          takeoverInFlightPromise ||
          (takeoverEpoch > 0 && lastReleasedEpoch < takeoverEpoch)
        ) {
          void releaseTakeoverInternal({
            reason: "conversation_changed",
            cid: prevCid,
            useBeacon: false,
            syncStore: false,
            silent: true,
          });
        }
      }
      localTakeoverActive = false;
      localLeaseOwner = null;
      frameUrl = "";
      pageUrl = "";
      pageTitle = "";
      lastFrameAt = 0;
      viewport = { ...DEFAULT_REMOTE_VIEWPORT };
    }

    activeCid = resolvedCid;
    panelTitle = String(title || UI_COPY.canvasMedia.taskRemoteScreen).trim() || UI_COPY.canvasMedia.taskRemoteScreen;
    statusText = String(initialStatus ?? "");
    isOpen = true;
    localPaused = false;
    streamError = "";
    reconnectNotice = "";

    // 原子互斥打开任务面板：appStore.openTaskPanel 会同步收起分屏画布并触发画布未同步编辑暂存钩子
    store.openTaskPanel({
      cid: resolvedCid,
      takeoverActive: localTakeoverActive,
      paused: false,
      connectionState: "connecting",
      leaseOwner: localLeaseOwner,
      statusText,
    });

    syncSplitContainerClass();
    render();
    registerPanelOverlay();
    connectStream(resolvedCid);

    return {
      opened: true,
      cid: resolvedCid,
      closedCanvas,
    };
  }

  async function close({ reason = "user", skipStoreSync = false, useBeacon = false } = {}) {
    const wasOpen = isOpen || store.getState().taskPanelState.open;
    const hadTakeover = Boolean(
      localTakeoverActive ||
      takeoverInFlightPromise ||
      store.getState().taskPanelState.takeoverActive,
    );

    if (!wasOpen && !hadTakeover) {
      return { closed: false, released: false };
    }

    const closingCid = activeCid || store.getState().taskPanelState.cid || store.getState().cid;
    isOpen = false;
    connectionState = "idle";
    reconnectNotice = "";
    streamError = "";
    localPaused = false;

    abortStreamHandle();
    clearPendingInputs(reason);
    overlays.unregister(TASK_PANEL_OVERLAY_ID);
    syncSplitContainerClass();

    const releaseRes = await releaseTakeoverInternal({
      reason,
      cid: closingCid,
      useBeacon,
      syncStore: false,
    });

    if (!skipStoreSync && (store.getState().taskPanelState.open || store.getState().taskPanelState.takeoverActive)) {
      closingSelf = true;
      try {
        store.closeTaskPanel({ reason });
      } finally {
        closingSelf = false;
      }
    }

    render();
    notifyStateChange();

    if (onClose) {
      try {
        onClose({ cid: closingCid, reason });
      } catch {
        // 忽略关闭回调异常
      }
    }

    return {
      closed: true,
      released: Boolean(releaseRes.released),
    };
  }

  async function takeover() {
    if (destroyed || !isOpen) {
      return { ok: false, leaseOwner: null };
    }
    if (localTakeoverActive) {
      return { ok: true, leaseOwner: localLeaseOwner };
    }
    if (takeoverInFlightPromise) {
      return takeoverInFlightPromise;
    }

    takeoverEpoch += 1;
    const myEpoch = takeoverEpoch;
    const targetCid = activeCid;

    const run = (async () => {
      try {
        const res = await api.takeoverTask({ cid: targetCid });
        if (
          destroyed ||
          !isOpen ||
          activeCid !== targetCid ||
          myEpoch !== takeoverEpoch ||
          lastReleasedEpoch >= myEpoch
        ) {
          // 接管请求在途期间面板已关闭/切换/释放：此时服务端已成功建租，无论早期是否发过 release，均须无条件补发幂等 releaseTask
          if (lastReleasedEpoch < myEpoch) {
            lastReleasedEpoch = myEpoch;
          }
          if (typeof api.releaseTask === "function") {
            try {
              await api.releaseTask({ cid: targetCid });
            } catch {
              // 幂等补发释放失败不阻塞退出流程
            }
          }
          return { ok: false, leaseOwner: null };
        }
        localTakeoverActive = true;
        localLeaseOwner = res?.leaseOwner ?? store.getState().user?.id ?? "self";
        store.setTaskTakeover(true, localLeaseOwner);
        render();
        notifyStateChange();
        if (viewportEl && typeof viewportEl.focus === "function") {
          try {
            viewportEl.focus();
          } catch {
            // 忽略聚焦异常
          }
        }
        return { ok: true, leaseOwner: localLeaseOwner };
      } catch (err) {
        if (myEpoch === takeoverEpoch && lastReleasedEpoch < myEpoch) {
          lastReleasedEpoch = myEpoch;
        }
        const translated = translateError(err, { role: getCurrentRole(), context: "task_control" });
        if (!destroyed && isOpen && activeCid === targetCid && myEpoch === takeoverEpoch) {
          overlays.toast(translated.message || UI_COPY.feedback.actionRollback, {
            type: "error",
            durationMs: 3200,
          });
          render();
          notifyStateChange();
        }
        return { ok: false, leaseOwner: null, error: translated };
      } finally {
        if (takeoverInFlightPromise === run) {
          takeoverInFlightPromise = null;
        }
      }
    })();

    takeoverInFlightPromise = run;
    return run;
  }

  async function release({ reason = "user" } = {}) {
    const res = await releaseTakeoverInternal({
      reason,
      cid: activeCid,
      useBeacon: false,
      syncStore: true,
    });
    if (res.ok && res.released && (reason === "user" || reason === "user_button")) {
      overlays.toast(TASK_EXTENDED_COPY.releasedToAi, { type: "info", durationMs: 2400 });
    }
    return res;
  }

  async function pauseTask() {
    if (destroyed || !isOpen) return { ok: false, paused: false, localStopped: false, serverStopped: false };
    const st = store.getState();
    const requestId = String(st.activeStream?.requestId || "").trim();
    const targetCid = activeCid || st.cid;
    try {
      let localStopped = true;
      let serverStopped = true;
      let rawErr = null;
      if (onPauseTask) {
        const res = await onPauseTask({ cid: targetCid, requestId, fromTaskPanel: true });
        if (res && typeof res === "object") {
          localStopped = res.localStopped !== false;
          serverStopped = res.serverStopped !== undefined ? Boolean(res.serverStopped) : res.ok !== false;
          rawErr = res.error || null;
        } else if (res === false) {
          serverStopped = false;
        }
      } else {
        await api.stopGeneration({ cid: targetCid, requestId });
      }
      if (!serverStopped) {
        const translated = translateError(rawErr || new Error("服务端停止失败"), {
          role: getCurrentRole(),
          context: "mutation",
        });
        overlays.toast("本地已停止画面显示，但服务端停止任务失败，请重试", {
          type: "error",
          durationMs: 3600,
        });
        render();
        notifyStateChange();
        return {
          ok: false,
          paused: localPaused,
          localStopped,
          serverStopped: false,
          requestId,
          error: translated,
        };
      }
      localPaused = true;
      store.setTaskPaused(true);
      overlays.toast(TASK_EXTENDED_COPY.taskPaused, { type: "info", durationMs: 2400 });
      render();
      notifyStateChange();
      return { ok: true, paused: true, localStopped, serverStopped: true, requestId };
    } catch (err) {
      const translated = translateError(err, { role: getCurrentRole(), context: "mutation" });
      overlays.toast(translated.message || UI_COPY.feedback.actionRollback, {
        type: "error",
        durationMs: 3200,
      });
      return {
        ok: false,
        paused: localPaused,
        localStopped: false,
        serverStopped: false,
        requestId,
        error: translated,
      };
    }
  }

  function reconnectStream() {
    if (destroyed || !isOpen) return;
    connectStream(activeCid);
  }

  async function drainInputQueue() {
    if (inputDraining) return;
    inputDraining = true;
    try {
      while (inputQueue.length > 0) {
        const entry = inputQueue.shift();
        if (destroyed || !isOpen || !localTakeoverActive) {
          entry.resolve({ sent: false, reason: "not_takeover" });
          continue;
        }
        try {
          const res = await api.sendTaskInput({
            cid: activeCid,
            ...entry.payload,
          });
          entry.resolve({ sent: true, response: res });
        } catch (err) {
          const translated = translateError(err, { role: getCurrentRole(), context: "task_control" });
          const isLeaseLost =
            err?.status === 403 ||
            err?.status === 409 ||
            err?.code === "FORBIDDEN" ||
            translated.code === "FORBIDDEN";

          if (isLeaseLost) {
            localTakeoverActive = false;
            localLeaseOwner = null;
            lastReleasedEpoch = takeoverEpoch;
            store.setTaskTakeover(false, null);
            clearPendingInputs("lease_lost");
            overlays.toast(translated.message || UI_COPY.feedback.actionRollback, {
              type: "error",
              durationMs: 3200,
            });
            render();
            notifyStateChange();
          }
          entry.resolve({ sent: false, reason: isLeaseLost ? "lease_lost" : "error", error: translated });
        }
      }
    } finally {
      inputDraining = false;
    }
  }

  function forwardInput(inputPayload) {
    if (destroyed || !isOpen || !localTakeoverActive) {
      return Promise.resolve({ sent: false, reason: "not_takeover" });
    }
    if (!inputPayload || typeof inputPayload !== "object") {
      return Promise.resolve({ sent: false, reason: "invalid_payload" });
    }

    if (inputQueue.length >= TASK_INPUT_MAX_QUEUE) {
      const dropped = inputQueue.shift();
      dropped?.resolve({ sent: false, reason: "queue_overflow" });
    }

    return new Promise((resolve) => {
      inputQueue.push({ payload: { ...inputPayload }, resolve });
      void drainInputQueue();
    });
  }

  function getActiveViewportRect(ev) {
    const target = frameImgEl || viewportEl || ev?.currentTarget || ev?.target;
    if (target && typeof target.getBoundingClientRect === "function") {
      return target.getBoundingClientRect();
    }
    return { left: 0, top: 0, width: viewport.width, height: viewport.height };
  }

  function showClickRipple(rect, mappedPt) {
    if (!rippleEl || !rippleEl.style) return;
    const contained = computeContainedRect(rect, viewport);
    const leftPx = (contained.left - (Number(rect?.left) || 0)) + mappedPt.localX;
    const topPx = (contained.top - (Number(rect?.top) || 0)) + mappedPt.localY;
    clearRippleTimer();
    rippleEl.style.left = `${Math.round(leftPx)}px`;
    rippleEl.style.top = `${Math.round(topPx)}px`;
    rippleEl.classList?.remove?.("is-active");
    void rippleEl.offsetWidth;
    rippleEl.classList?.add?.("is-active");
    rippleTimer = setTimeout(() => {
      rippleTimer = null;
      rippleEl?.classList?.remove?.("is-active");
    }, 360);
    rippleTimer.unref?.();
  }

  function handlePointerDown(ev) {
    if (destroyed || !isOpen || !localTakeoverActive || !ev) {
      return { accepted: false, reason: "not_takeover" };
    }
    ev.preventDefault?.();
    if (viewportEl && typeof viewportEl.focus === "function") {
      try {
        viewportEl.focus();
      } catch {
        // 忽略
      }
    }

    const rect = getActiveViewportRect(ev);
    const mapped = mapClientPointToViewport(ev.clientX, ev.clientY, rect, viewport);
    if (!mapped.inside) {
      return { accepted: false, reason: "outside_viewport" };
    }

    const button = resolveMouseButtonName(ev.button);
    dragState = {
      pointerId: ev.pointerId ?? 1,
      button,
      startClientX: Number(ev.clientX),
      startClientY: Number(ev.clientY),
      startPt: mapped,
      lastPt: mapped,
      isDragging: false,
    };
    if (ev.pointerId !== undefined && ev.currentTarget?.setPointerCapture) {
      try {
        ev.currentTarget.setPointerCapture(ev.pointerId);
      } catch {
        // 忽略不支持指针捕获的测试替身
      }
    }
    return { accepted: true, point: mapped };
  }

  function handlePointerMove(ev) {
    if (!dragState || !localTakeoverActive || !ev) return { dragging: false };
    if (ev.pointerId !== undefined && dragState.pointerId !== ev.pointerId) {
      return { dragging: dragState.isDragging };
    }
    const dx = Number(ev.clientX) - dragState.startClientX;
    const dy = Number(ev.clientY) - dragState.startClientY;
    if (Math.hypot(dx, dy) >= dragThresholdPx) {
      dragState.isDragging = true;
    }
    const rect = getActiveViewportRect(ev);
    dragState.lastPt = mapClientPointToViewport(ev.clientX, ev.clientY, rect, viewport);
    return { dragging: dragState.isDragging, point: dragState.lastPt };
  }

  function handlePointerUp(ev) {
    if (!dragState || !localTakeoverActive || !ev) {
      dragState = null;
      return Promise.resolve({ sent: false, reason: "not_takeover" });
    }
    const currentDrag = dragState;
    dragState = null;

    if (ev.pointerId !== undefined && ev.currentTarget?.releasePointerCapture) {
      try {
        ev.currentTarget.releasePointerCapture(ev.pointerId);
      } catch {
        // 忽略
      }
    }

    const rect = getActiveViewportRect(ev);
    const endPt = mapClientPointToViewport(ev.clientX, ev.clientY, rect, viewport);
    const dx = Number(ev.clientX) - currentDrag.startClientX;
    const dy = Number(ev.clientY) - currentDrag.startClientY;
    const wasDrag = currentDrag.isDragging || Math.hypot(dx, dy) >= dragThresholdPx;

    if (wasDrag) {
      lastClickInfo = null;
      return forwardInput({
        type: "drag",
        fromX: currentDrag.startPt.x,
        fromY: currentDrag.startPt.y,
        toX: endPt.x,
        toY: endPt.y,
        x: endPt.x,
        y: endPt.y,
        button: currentDrag.button,
      });
    }

    const now = Date.now();
    let clickCount = Number(ev.detail) >= 2 ? 2 : 1;
    if (
      clickCount === 1 &&
      lastClickInfo &&
      now - lastClickInfo.at <= DOUBLE_CLICK_MAX_MS &&
      Math.hypot(endPt.x - lastClickInfo.x, endPt.y - lastClickInfo.y) <= DOUBLE_CLICK_MAX_DIST_PX &&
      lastClickInfo.button === currentDrag.button
    ) {
      clickCount = 2;
      lastClickInfo = null;
    } else {
      lastClickInfo = { x: endPt.x, y: endPt.y, button: currentDrag.button, at: now };
    }

    showClickRipple(rect, endPt);
    return forwardInput({
      type: "click",
      x: endPt.x,
      y: endPt.y,
      button: currentDrag.button,
      clickCount,
    });
  }

  function flushPendingWheel() {
    wheelTimer = null;
    if (!pendingWheel || !localTakeoverActive) {
      pendingWheel = null;
      return Promise.resolve({ sent: false, reason: "not_takeover" });
    }
    const batch = pendingWheel;
    pendingWheel = null;
    const promise = forwardInput({
      type: "wheel",
      x: batch.x,
      y: batch.y,
      deltaX: batch.deltaX,
      deltaY: batch.deltaY,
    });
    for (const resolve of batch.resolvers) {
      promise.then(resolve);
    }
    return promise;
  }

  function handleWheel(ev) {
    if (destroyed || !isOpen || !localTakeoverActive || !ev) {
      return Promise.resolve({ sent: false, reason: "not_takeover" });
    }
    ev.preventDefault?.();
    const rect = getActiveViewportRect(ev);
    const mapped = mapClientPointToViewport(ev.clientX, ev.clientY, rect, viewport);
    const deltaX = Number.isFinite(Number(ev.deltaX)) ? Math.round(Number(ev.deltaX)) : 0;
    const deltaY = Number.isFinite(Number(ev.deltaY)) ? Math.round(Number(ev.deltaY)) : 0;

    if (wheelThrottleMs <= 0) {
      return forwardInput({
        type: "wheel",
        x: mapped.x,
        y: mapped.y,
        deltaX,
        deltaY,
      });
    }

    return new Promise((resolve) => {
      if (!pendingWheel) {
        pendingWheel = {
          x: mapped.x,
          y: mapped.y,
          deltaX,
          deltaY,
          resolvers: [resolve],
        };
      } else {
        pendingWheel.x = mapped.x;
        pendingWheel.y = mapped.y;
        pendingWheel.deltaX += deltaX;
        pendingWheel.deltaY += deltaY;
        pendingWheel.resolvers.push(resolve);
      }

      if (!wheelTimer) {
        wheelTimer = setTimeout(() => {
          void flushPendingWheel();
        }, wheelThrottleMs);
      }
    });
  }

  function handleKeyDown(ev) {
    if (destroyed || !isOpen || !localTakeoverActive || !ev) {
      return Promise.resolve({ sent: false, reason: "not_takeover" });
    }
    const payload = buildKeyInputPayload(ev, activeCid);
    if (!payload) {
      // Escape 与 Ctrl/Meta+V 及 IME 组合态原样放行，不阻断 overlay-manager 与原生 paste
      return Promise.resolve({ sent: false, reason: "ignored_key" });
    }
    ev.preventDefault?.();
    ev.stopPropagation?.();
    return forwardInput(payload);
  }

  function handlePaste(ev) {
    if (destroyed || !isOpen || !localTakeoverActive || !ev) {
      return Promise.resolve({ sent: false, reason: "not_takeover" });
    }
    const text =
      typeof ev.clipboardData?.getData === "function"
        ? String(ev.clipboardData.getData("text/plain") ?? "")
        : String(ev.text ?? "");
    if (!text) {
      return Promise.resolve({ sent: false, reason: "empty_paste" });
    }
    ev.preventDefault?.();
    ev.stopPropagation?.();
    return forwardInput({
      type: "paste",
      text,
    });
  }

  function handleRouteLeave(reason = "route_change") {
    return close({ reason, skipStoreSync: false, useBeacon: false });
  }

  function render() {
    if (destroyed || !containerEl || !doc || typeof doc.createElement !== "function") return;

    if (!isOpen) {
      containerEl.innerHTML = "";
      viewportEl = null;
      frameImgEl = null;
      backdropEl = null;
      rippleEl = null;
      statusBadgeEl = null;
      statusLabelEl = null;
      captionEl = null;
      renderedHasReconnectBar = false;
      renderedHasStreamError = false;
      return;
    }

    const hadViewportFocus = Boolean(viewportEl && doc.activeElement === viewportEl);

    const statusMeta = getConnectionStatusMeta({
      connectionState,
      takeoverActive: localTakeoverActive,
      paused: localPaused,
      streamError,
    });

    const wrapper = doc.createElement("aside");
    wrapper.className = "gem-task-panel remote-browser-pane";
    wrapper.setAttribute("role", "region");
    wrapper.setAttribute("aria-label", UI_COPY.canvasMedia.taskRemoteScreen);
    wrapper.setAttribute("data-task-open", "true");
    wrapper.setAttribute("data-takeover-active", String(localTakeoverActive));

    if (!backdropEl) {
      const backdrop = doc.createElement("div");
      backdrop.className = "gem-task-panel-backdrop";
      backdrop.setAttribute("data-overlay-backdrop", TASK_PANEL_OVERLAY_ID);
      backdropEl = backdrop;
    }
    wrapper.appendChild(backdropEl);

    const card = doc.createElement("div");
    card.className = "gem-task-panel-card rb-panel-card";

    // 顶栏：标题、连接状态灯、接管/交还/暂停/关闭按钮
    const hdr = doc.createElement("div");
    hdr.className = "gem-task-hdr rb-panel-hdr";

    const titleWrap = doc.createElement("div");
    titleWrap.className = "gem-task-title-wrap";
    titleWrap.appendChild(createIconSpan(doc, "gem-task-title-ico", Icons.monitor));
    titleWrap.appendChild(createTextSpan(doc, "gem-task-title-text", panelTitle));

    const badge = doc.createElement("span");
    badge.className = `gem-task-status-badge is-${statusMeta.tone}`;
    const dot = doc.createElement("span");
    dot.className = "gem-task-status-dot";
    badge.appendChild(dot);
    const labelSpan = createTextSpan(doc, "gem-task-status-label", statusMeta.label);
    badge.appendChild(labelSpan);
    statusBadgeEl = badge;
    statusLabelEl = labelSpan;
    titleWrap.appendChild(badge);
    hdr.appendChild(titleWrap);

    const controls = doc.createElement("div");
    controls.className = "gem-task-controls";

    if (!localTakeoverActive) {
      const takeoverBtn = doc.createElement("button");
      takeoverBtn.type = "button";
      takeoverBtn.className = "gem-task-btn gem-task-btn-primary";
      takeoverBtn.setAttribute("data-task-action", "takeover");
      takeoverBtn.appendChild(createIconSpan(doc, "gem-task-btn-ico", Icons.handTap));
      takeoverBtn.appendChild(createTextSpan(doc, "", UI_COPY.canvasMedia.takeoverControl));
      takeoverBtn.addEventListener("click", () => {
        void takeover();
      });
      controls.appendChild(takeoverBtn);
    } else {
      const releaseBtn = doc.createElement("button");
      releaseBtn.type = "button";
      releaseBtn.className = "gem-task-btn gem-task-btn-primary is-release";
      releaseBtn.setAttribute("data-task-action", "release");
      releaseBtn.appendChild(createIconSpan(doc, "gem-task-btn-ico", Icons.sparkleOutline));
      releaseBtn.appendChild(createTextSpan(doc, "", UI_COPY.canvasMedia.releaseToAi));
      releaseBtn.addEventListener("click", () => {
        void release({ reason: "user_button" });
      });
      controls.appendChild(releaseBtn);
    }

    const pauseBtn = doc.createElement("button");
    pauseBtn.type = "button";
    pauseBtn.className = `gem-task-btn gem-task-btn-secondary${localPaused ? " is-paused" : ""}`;
    pauseBtn.setAttribute("data-task-action", "pause");
    pauseBtn.disabled = localPaused;
    pauseBtn.appendChild(createIconSpan(doc, "gem-task-btn-ico", Icons.stop));
    pauseBtn.appendChild(createTextSpan(doc, "", UI_COPY.canvasMedia.pauseTask));
    pauseBtn.addEventListener("click", () => {
      void pauseTask();
    });
    controls.appendChild(pauseBtn);

    const closeBtn = doc.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "gem-task-close-btn";
    closeBtn.setAttribute("data-task-action", "close");
    closeBtn.setAttribute("aria-label", UI_COPY.workspace.close);
    closeBtn.setAttribute("title", UI_COPY.workspace.close);
    closeBtn.innerHTML = Icons.close;
    closeBtn.addEventListener("click", () => {
      void close({ reason: "close_button" });
    });
    controls.appendChild(closeBtn);

    hdr.appendChild(controls);
    card.appendChild(hdr);

    // 瞬断自动重连轻提示条
    if (reconnectNotice) {
      const bar = doc.createElement("div");
      bar.className = "gem-task-reconnect-bar";
      bar.setAttribute("role", "status");
      bar.appendChild(createIconSpan(doc, "gem-task-reconnect-ico", Icons.spinnerRing));
      bar.appendChild(createTextSpan(doc, "gem-task-reconnect-text", reconnectNotice));
      card.appendChild(bar);
    }

    // 视口画面区
    const body = doc.createElement("div");
    body.className = "gem-task-body rb-panel-body";

    const vpBox = doc.createElement("div");
    vpBox.className = `gem-task-viewport${localTakeoverActive ? " is-takeover" : ""}`;
    vpBox.setAttribute("tabindex", "0");
    vpBox.setAttribute("data-task-viewport", "true");
    vpBox.addEventListener("pointerdown", (ev) => handlePointerDown(ev));
    vpBox.addEventListener("pointermove", (ev) => handlePointerMove(ev));
    vpBox.addEventListener("pointerup", (ev) => {
      void handlePointerUp(ev);
    });
    vpBox.addEventListener("pointercancel", () => {
      dragState = null;
    });
    vpBox.addEventListener("wheel", (ev) => {
      void handleWheel(ev);
    });
    // 局部绑定在视口节点上，仅接管态转发按键，Escape 自动冒泡至唯一 overlay-manager
    vpBox.addEventListener("keydown", (ev) => {
      void handleKeyDown(ev);
    });
    vpBox.addEventListener("paste", (ev) => {
      void handlePaste(ev);
    });
    vpBox.addEventListener("contextmenu", (ev) => {
      if (localTakeoverActive) ev.preventDefault?.();
    });
    viewportEl = vpBox;

    if (streamError && !frameUrl) {
      const errBox = doc.createElement("div");
      errBox.className = "gem-task-empty is-error";
      const msg = doc.createElement("p");
      msg.textContent = streamError;
      errBox.appendChild(msg);

      const retryBtn = doc.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "gem-task-btn gem-task-btn-primary";
      retryBtn.setAttribute("data-task-action", "reconnect");
      retryBtn.textContent = UI_COPY.feedback.clickToRetry;
      retryBtn.addEventListener("click", () => reconnectStream());
      errBox.appendChild(retryBtn);
      vpBox.appendChild(errBox);
      frameImgEl = null;
    } else if (frameUrl) {
      const img = doc.createElement("img");
      img.className = "gem-task-frame-img rb-panel-img";
      img.src = frameUrl;
      img.alt = pageTitle || UI_COPY.canvasMedia.taskRemoteScreen;
      img.draggable = false;
      frameImgEl = img;
      vpBox.appendChild(img);

      const ripple = doc.createElement("span");
      ripple.className = "gem-task-ripple";
      ripple.setAttribute("aria-hidden", "true");
      rippleEl = ripple;
      vpBox.appendChild(ripple);
    } else {
      const loading = doc.createElement("div");
      loading.className = "gem-task-empty";
      loading.appendChild(createIconSpan(doc, "gem-task-loading-ico", Icons.spinnerRing));
      const p = doc.createElement("p");
      p.textContent = statusText || "正在同步任务远程画面…";
      loading.appendChild(p);
      vpBox.appendChild(loading);
      frameImgEl = null;
    }

    body.appendChild(vpBox);
    card.appendChild(body);

    // 底部状态与地址/提示说明
    const caption = doc.createElement("div");
    caption.className = "gem-task-caption rb-panel-caption";
    captionEl = caption;
    if (streamError && frameUrl) {
      caption.appendChild(createTextSpan(doc, "gem-task-caption-err", streamError));

      const retryBtn = doc.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "gem-task-inline-retry";
      retryBtn.setAttribute("data-task-action", "reconnect");
      retryBtn.textContent = UI_COPY.feedback.clickToRetry;
      retryBtn.addEventListener("click", () => reconnectStream());
      caption.appendChild(retryBtn);
    } else if (localTakeoverActive) {
      caption.textContent = "你已接管远程浏览器，可直接点击、拖拽、滚轮、键入与粘贴；按 Esc 或关闭面板将自动交还 AI。";
    } else if (pageUrl || statusText) {
      caption.textContent = statusText || pageUrl;
    } else {
      caption.textContent = "点击上方“接管操作”即可直接交互，随时可交还 AI 继续执行。";
    }
    card.appendChild(caption);

    renderedHasReconnectBar = Boolean(reconnectNotice);
    renderedHasStreamError = Boolean(streamError);

    wrapper.appendChild(card);
    containerEl.innerHTML = "";
    containerEl.appendChild(wrapper);

    if (hadViewportFocus && viewportEl && typeof viewportEl.focus === "function") {
      try {
        viewportEl.focus();
      } catch {
        // 忽略聚焦恢复异常
      }
    }
  }

  function mount(nextContainer, nextSplitContainer = splitContainerEl) {
    containerEl = nextContainer ?? null;
    splitContainerEl = nextSplitContainer ?? null;
    if (!unsubscribeStore && typeof store?.subscribe === "function") {
      unsubscribeStore = store.subscribe((nextState) => {
        if (destroyed || !isOpen) return;
        const storePaused = Boolean(nextState?.taskPanelState?.paused);
        if (storePaused !== localPaused) {
          localPaused = storePaused;
          if (localPaused) {
            statusText = TASK_EXTENDED_COPY.taskPaused;
          }
          render();
          notifyStateChange();
        }
      });
    }
    syncSplitContainerClass();
    render();
  }

  // 注册 M07 app-store 面板互斥与路由/会话离开生命周期钩子
  const unregisterLifecycleHooks = store.registerPanelLifecycleHooks({
    onBeforeCloseTask: (snapshot) => {
      if (destroyed || closingSelf) return;
      const reason = snapshot?.reason || "store_closed";
      const snapCid = snapshot?.cid || activeCid;
      isOpen = false;
      connectionState = "idle";
      reconnectNotice = "";
      streamError = "";
      localPaused = false;
      abortStreamHandle();
      clearPendingInputs(reason);
      overlays.unregister(TASK_PANEL_OVERLAY_ID);
      syncSplitContainerClass();
      if (snapshot?.takeoverActive || localTakeoverActive || takeoverInFlightPromise) {
        void releaseTakeoverInternal({
          reason,
          cid: snapCid,
          useBeacon: false,
          syncStore: false,
        });
      }
      render();
      notifyStateChange();
      if (onClose) {
        try {
          onClose({ cid: snapCid, reason });
        } catch {
          // 忽略
        }
      }
    },
  });

  // 严禁注册离开拦截弹窗；仅监听免拦的 pagehide / hashchange / popstate 兜底释放接管锁
  const onPageHide = () => {
    if (destroyed) return;
    if (isOpen || localTakeoverActive || takeoverInFlightPromise) {
      void close({ reason: "pagehide", skipStoreSync: false, useBeacon: true });
    }
  };
  const onRouteNavigation = () => {
    if (destroyed) return;
    if (isOpen || localTakeoverActive || takeoverInFlightPromise) {
      void handleRouteLeave("route_change");
    }
  };

  if (win && typeof win.addEventListener === "function") {
    win.addEventListener("pagehide", onPageHide);
    win.addEventListener("hashchange", onRouteNavigation);
    win.addEventListener("popstate", onRouteNavigation);
  }

  if (options.container) {
    mount(options.container, splitContainerEl);
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    unregisterLifecycleHooks?.();
    if (typeof unsubscribeStore === "function") {
      unsubscribeStore();
      unsubscribeStore = null;
    }
    if (win && typeof win.removeEventListener === "function") {
      win.removeEventListener("pagehide", onPageHide);
      win.removeEventListener("hashchange", onRouteNavigation);
      win.removeEventListener("popstate", onRouteNavigation);
    }
    clearRippleTimer();
    if (isOpen || localTakeoverActive || takeoverInFlightPromise) {
      isOpen = false;
      abortStreamHandle();
      clearPendingInputs("destroy");
      overlays.unregister(TASK_PANEL_OVERLAY_ID);
      syncSplitContainerClass();
      void releaseTakeoverInternal({ reason: "destroy", cid: activeCid, useBeacon: false, syncStore: false });
    } else {
      abortStreamHandle();
      clearPendingInputs("destroy");
      overlays.unregister(TASK_PANEL_OVERLAY_ID);
    }
    if (containerEl) {
      containerEl.innerHTML = "";
    }
    containerEl = null;
    viewportEl = null;
    frameImgEl = null;
    backdropEl = null;
    rippleEl = null;
    statusBadgeEl = null;
    statusLabelEl = null;
    captionEl = null;
    renderedHasReconnectBar = false;
    renderedHasStreamError = false;
  }

  return {
    mount,
    open,
    close,
    takeover,
    release,
    pauseTask,
    reconnectStream,
    forwardInput,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handleWheel,
    handleKeyDown,
    handlePaste,
    handleRouteLeave,
    getState: computeSnapshot,
    destroy,
  };
}
