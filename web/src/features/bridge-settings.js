/**
 * 本地桥接主机与双模式访问令牌管理视图 + 会话顶栏路由徽标/迁移链浮层。
 * 遵循 Gemini Luminous 黑白灰单色视觉体系（零自作主张蓝白配色），全部弹窗/浮层接入 overlayManager。
 */

import { Icons } from "../icons.js";
import { appStore as defaultAppStore } from "../core/app-store.js";
import { overlayManager as defaultOverlayManager, OVERLAY_TYPES } from "../core/overlay-manager.js";
import { apiClient as defaultApiClient, translateError } from "../core/api-client.js";

export const BRIDGE_TOKEN_MODAL_OVERLAY_ID = "gem-bridge-one-time-token-modal";
export const BRIDGE_BIND_MODAL_OVERLAY_ID = "gem-bridge-bind-host-modal";
export const BRIDGE_SECRET_MODAL_OVERLAY_ID = "gem-bridge-host-secret-modal";
export const ROUTE_META_POPOVER_OVERLAY_ID = "gem-route-meta-popover";

export const TEMP_TOKEN_PRESETS = Object.freeze([
  { label: "2 小时", hours: 2 },
  { label: "24 小时", hours: 24 },
  { label: "7 天", hours: 24 * 7 },
  { label: "30 天（上限）", hours: 24 * 30 },
]);

export const PERMISSION_MODE_OPTIONS = Object.freeze([
  {
    value: "read_only",
    label: "仅只读（read_only）",
    desc: "仅允许 ping、列目录与读文件，拒绝写文件与终端命令。",
  },
  {
    value: "workspace_standard",
    label: "工作区标准（workspace_standard）",
    desc: "允许在授权工作目录内读写文件与执行常规命令。",
  },
  {
    value: "full_unrestricted",
    label: "全权限免审批（full_unrestricted）",
    desc: "允许任意目录读写、终端命令与打开本机程序，无需弹窗审批。",
    warning: "当前已开启全权限免审批：持有有效令牌的指令可直接操作本机，可随时点击「一键暂停接入」或吊销令牌回收权限。",
  },
]);

export const ACCESS_SCOPE_OPTIONS = Object.freeze([
  {
    value: "owner_only",
    label: "仅限本人账号（owner_only）",
    desc: "仅允许当前登录账号发起的对话调用此主机。",
  },
  {
    value: "any_caller",
    label: "允许跨账号 / 任意机器凭令牌访问（any_caller）",
    desc: "持有有效访问令牌的任意站内账号或任意设备均可调用此主机。",
    warning: "当前已放开跨账号凭令牌访问：请妥善保管令牌，如需回收请立即吊销对应令牌或一键暂停接入。",
  },
]);

function setIconHtml(el, svg) {
  if (el) el.innerHTML = svg || "";
}

function formatTs(ts) {
  const n = Number(ts || 0);
  if (!Number.isFinite(n) || n <= 0) return "—";
  try {
    return new Date(n).toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return String(n);
  }
}

async function copyTextSafe(text, win = globalThis.window, doc = globalThis.document) {
  const val = String(text ?? "");
  if (!val) return false;
  try {
    if (win?.navigator?.clipboard && typeof win.navigator.clipboard.writeText === "function") {
      await win.navigator.clipboard.writeText(val);
      return true;
    }
  } catch {}
  try {
    if (doc && typeof doc.createElement === "function" && doc.body) {
      const ta = doc.createElement("textarea");
      ta.value = val;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      doc.body.appendChild(ta);
      ta.select?.();
      const ok = typeof doc.execCommand === "function" ? doc.execCommand("copy") : false;
      ta.remove?.();
      return Boolean(ok);
    }
  } catch {}
  return false;
}

/**
 * Formats concise top-bar route badge label from server routeMeta.
 */
export function formatRouteBadgeLabel(routeMeta) {
  if (!routeMeta || typeof routeMeta !== "object") return "";
  if (routeMeta.badgeLabel) return String(routeMeta.badgeLabel);
  const slotName = String(routeMeta.activeSlotName || routeMeta.activeSlotId || "当前槽位");
  const upstreamId = String(routeMeta.upstreamConvId || routeMeta.localConvId || "");
  const gen = Number(routeMeta.migrationGen || 0);
  if (gen > 0) {
    return `${slotName} · 官网 ID: ${upstreamId}（已接续 ${gen} 次）`;
  }
  return `${slotName} · 官网 ID: ${upstreamId}`;
}

/**
 * Opens/closes the top-bar Route Badge Migration Chain Popover (managed by overlayManager).
 */
export function createRouteBadgeController({
  overlays = defaultOverlayManager,
  doc = globalThis.document,
  win = globalThis.window,
} = {}) {
  let refs = null;

  function close() {
    if (refs) {
      refs.backdrop?.remove?.();
      refs.popover?.remove?.();
      refs = null;
    }
    overlays?.unregister?.(ROUTE_META_POPOVER_OVERLAY_ID);
  }

  function toggle(routeMeta, anchorEl = null) {
    if (!routeMeta || typeof routeMeta !== "object") {
      close();
      return false;
    }
    if (refs) {
      close();
      return false;
    }
    if (!doc || typeof doc.createElement !== "function") return false;

    const backdrop = doc.createElement("div");
    backdrop.className = "gem-route-popover-backdrop";
    backdrop.setAttribute("data-overlay-backdrop", ROUTE_META_POPOVER_OVERLAY_ID);
    backdrop.addEventListener("click", () => close());

    const pop = doc.createElement("div");
    pop.className = "gem-route-popover";
    pop.setAttribute("role", "dialog");
    pop.setAttribute("aria-label", "会话槽位与迁移链路");
    pop.setAttribute("data-route-popover", "true");

    const hdr = doc.createElement("div");
    hdr.className = "gem-route-pop-hdr";
    const title = doc.createElement("span");
    title.className = "gem-route-pop-title";
    title.textContent = "会话槽位路由链路";
    const closeBtn = doc.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "gem-route-pop-close";
    closeBtn.setAttribute("aria-label", "关闭");
    setIconHtml(closeBtn, Icons.close);
    closeBtn.addEventListener("click", () => close());
    hdr.appendChild(title);
    hdr.appendChild(closeBtn);
    pop.appendChild(hdr);

    const kv = doc.createElement("div");
    kv.className = "gem-route-pop-kv";
    const rows = [
      ["稳定逻辑 ID", String(routeMeta.localConvId || "—")],
      ["当前承载槽位", String(routeMeta.activeSlotName || routeMeta.activeSlotId || "—")],
      ["最新官网会话 ID", String(routeMeta.upstreamConvId || "—")],
      ["跨槽位无缝接续次数", `${Number(routeMeta.migrationGen || 0)} 次`],
    ];
    for (const [k, v] of rows) {
      const row = doc.createElement("div");
      row.className = "gem-route-pop-row";
      const kEl = doc.createElement("span");
      kEl.className = "gem-route-pop-k";
      kEl.textContent = k;
      const vEl = doc.createElement("code");
      vEl.className = "gem-route-pop-v";
      vEl.textContent = v;
      row.appendChild(kEl);
      row.appendChild(vEl);
      kv.appendChild(row);
    }
    pop.appendChild(kv);

    const chainSection = doc.createElement("div");
    chainSection.className = "gem-route-pop-chain-sec";
    const chainLabel = doc.createElement("div");
    chainLabel.className = "gem-route-pop-chain-label";
    chainLabel.textContent = "完整迁移链";
    chainSection.appendChild(chainLabel);

    const chainList = doc.createElement("div");
    chainList.className = "gem-route-pop-chain-list";
    chainList.setAttribute("data-route-chain-text", String(routeMeta.chainText || ""));
    const hops = Array.isArray(routeMeta.migrationChain) ? routeMeta.migrationChain : [];
    if (hops.length > 0) {
      hops.forEach((hop, idx) => {
        const chip = doc.createElement("span");
        chip.className = idx === hops.length - 1 ? "gem-route-hop is-current" : "gem-route-hop";
        chip.textContent = `${hop.slotName || hop.slotId}:#${hop.upstreamConvId}`;
        chainList.appendChild(chip);
        if (idx < hops.length - 1) {
          const arrow = doc.createElement("span");
          arrow.className = "gem-route-hop-arrow";
          arrow.textContent = "→";
          chainList.appendChild(arrow);
        }
      });
    } else {
      const fallback = doc.createElement("span");
      fallback.className = "gem-route-hop is-current";
      fallback.textContent = String(routeMeta.chainText || `${routeMeta.activeSlotName}:#${routeMeta.upstreamConvId}`);
      chainList.appendChild(fallback);
    }
    chainSection.appendChild(chainList);
    pop.appendChild(chainSection);

    const footer = doc.createElement("div");
    footer.className = "gem-route-pop-footer";
    const copyIdBtn = doc.createElement("button");
    copyIdBtn.type = "button";
    copyIdBtn.className = "gem-bridge-btn gem-bridge-btn--subtle";
    copyIdBtn.textContent = "复制最新官网 ID";
    copyIdBtn.addEventListener("click", async () => {
      const ok = await copyTextSafe(routeMeta.upstreamConvId || routeMeta.localConvId || "", win, doc);
      overlays?.toast?.(ok ? "已复制最新官网会话 ID" : "复制失败，请手动复制", {
        type: ok ? "success" : "error",
      });
    });
    const copyChainBtn = doc.createElement("button");
    copyChainBtn.type = "button";
    copyChainBtn.className = "gem-bridge-btn gem-bridge-btn--subtle";
    copyChainBtn.textContent = "复制迁移链";
    copyChainBtn.addEventListener("click", async () => {
      const text =
        routeMeta.chainText ||
        hops.map((h) => `${h.slotName || h.slotId}:#${h.upstreamConvId}`).join(" → ");
      const ok = await copyTextSafe(text, win, doc);
      overlays?.toast?.(ok ? "已复制完整迁移链" : "复制失败，请手动复制", {
        type: ok ? "success" : "error",
      });
    });
    footer.appendChild(copyIdBtn);
    footer.appendChild(copyChainBtn);
    pop.appendChild(footer);

    (doc.body || doc.documentElement)?.appendChild?.(backdrop);
    (doc.body || doc.documentElement)?.appendChild?.(pop);

    const rect = anchorEl?.getBoundingClientRect?.();
    const vw = Number(win?.innerWidth) || 1280;
    const vh = Number(win?.innerHeight) || 800;
    if (rect && Number.isFinite(rect.bottom)) {
      const topPos = Math.min(Math.max(12, Math.round(rect.bottom + 8)), Math.max(12, vh - 160));
      pop.style.top = `${topPos}px`;
      if (vw <= 480) {
        pop.style.left = "12px";
        pop.style.right = "12px";
      } else {
        const rightOffset = Math.max(12, Math.min(Math.round(vw - rect.right), Math.max(12, vw - 402)));
        pop.style.right = `${rightOffset}px`;
      }
    } else {
      pop.style.top = "56px";
      if (vw <= 480) {
        pop.style.left = "12px";
        pop.style.right = "12px";
      } else {
        pop.style.right = "20px";
      }
    }

    refs = { backdrop, popover: pop };
    overlays?.register?.({
      id: ROUTE_META_POPOVER_OVERLAY_ID,
      type: OVERLAY_TYPES.POPOVER,
      closeOnEsc: true,
      closeOnBackdrop: true,
      backdropEl: backdrop,
      onClose: () => {
        if (refs) {
          refs.backdrop?.remove?.();
          refs.popover?.remove?.();
          refs = null;
        }
      },
    });
    return true;
  }

  return { toggle, close, isOpen: () => Boolean(refs) };
}

/**
 * Full-page One-Screen Local Bridge & Dual-Mode Token Manager (#/bridge).
 */
export function createBridgeSettingsView({
  store = defaultAppStore,
  overlays = defaultOverlayManager,
  api = defaultApiClient,
  doc = globalThis.document,
  win = globalThis.window,
  onBack = null,
} = {}) {
  let containerEl = null;
  let destroyed = false;
  let loading = false;
  let errorMsg = "";
  let hosts = [];
  let selectedHostId = "";
  let tokensByHost = new Map();
  let auditsByHost = new Map();
  let detailErrorByHost = new Map();
  let draftWorkspaceByHost = new Map();
  let draftTokenLabel = "";
  let draftTokenWorkspace = "";
  let selectedTokenValidity = "24h"; // "2h" | "24h" | "7d" | "30d" | "perm" | "custom"
  let selectedTempHours = 24;
  let activeSubTab = "tokens"; // tokens | audit
  let pingResultText = "";
  let activeModalRefs = null;
  const busyActions = new Set();

  function getCurrentOrigin() {
    return win?.location?.origin && win.location.origin !== "null" ? String(win.location.origin) : "";
  }

  function closeModal(overlayId = "") {
    if (activeModalRefs) {
      const prevId = activeModalRefs.id;
      activeModalRefs.backdrop?.remove?.();
      activeModalRefs = null;
      overlays?.unregister?.(overlayId || prevId);
    } else if (overlayId) {
      overlays?.unregister?.(overlayId);
    }
  }

  function openModalShell(overlayId, titleText, buildBodyFn, { dismissible = true } = {}) {
    closeModal();
    if (!doc || typeof doc.createElement !== "function") return null;

    const backdrop = doc.createElement("div");
    backdrop.className = "gem-bridge-modal-backdrop";
    backdrop.setAttribute("data-overlay-backdrop", overlayId);
    backdrop.addEventListener("click", (ev) => {
      if (dismissible && ev.target === backdrop) closeModal(overlayId);
    });

    const dialog = doc.createElement("div");
    dialog.className = "gem-bridge-modal";
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    dialog.setAttribute("data-bridge-modal", overlayId);
    dialog.setAttribute("data-dismissible", dismissible ? "true" : "false");

    const hdr = doc.createElement("div");
    hdr.className = "gem-bridge-modal-hdr";
    const h3 = doc.createElement("h3");
    h3.className = "gem-bridge-modal-title";
    h3.textContent = titleText;
    const xBtn = doc.createElement("button");
    xBtn.type = "button";
    xBtn.className = "gem-bridge-icon-btn";
    xBtn.setAttribute("aria-label", "关闭弹窗");
    setIconHtml(xBtn, Icons.close);
    xBtn.addEventListener("click", () => closeModal(overlayId));
    hdr.appendChild(h3);
    hdr.appendChild(xBtn);

    const body = doc.createElement("div");
    body.className = "gem-bridge-modal-body";
    buildBodyFn(body, () => closeModal(overlayId));

    dialog.appendChild(hdr);
    dialog.appendChild(body);
    backdrop.appendChild(dialog);
    (doc.body || containerEl)?.appendChild?.(backdrop);

    activeModalRefs = { id: overlayId, backdrop, dialog };
    overlays?.register?.({
      id: overlayId,
      type: OVERLAY_TYPES.MODAL,
      closeOnEsc: Boolean(dismissible),
      closeOnBackdrop: Boolean(dismissible),
      backdropEl: backdrop,
      onClose: () => {
        if (activeModalRefs && activeModalRefs.id === overlayId) {
          activeModalRefs.backdrop?.remove?.();
          activeModalRefs = null;
        }
      },
    });
    return dialog;
  }

  /**
   * Opens the mandatory One-Time Plaintext Modal for Permanent Tokens (and temp token display).
   */
  function showOneTimeTokenModal({ plaintextToken = "", initPrompt = "", tokenType = "perm", label = "" } = {}) {
    const isPerm = tokenType === "perm";
    return openModalShell(
      BRIDGE_TOKEN_MODAL_OVERLAY_ID,
      isPerm ? "永久访问令牌已创建（仅展示一次）" : "临时访问令牌已创建",
      (body, closeFn) => {
        const notice = doc.createElement("div");
        notice.className = "gem-bridge-callout gem-bridge-callout--warn";
        notice.setAttribute("data-one-time-notice", "true");
        notice.textContent = isPerm
          ? "关闭后无法再次查看明文或重新生成含此令牌的提示词，如需更换请删除重建。"
          : "临时令牌同样仅保存加盐哈希；您现在可以直接复制令牌或完整连接提示词。";
        body.appendChild(notice);

        if (label) {
          const lblP = doc.createElement("div");
          lblP.className = "gem-bridge-modal-meta";
          lblP.textContent = `备注：${label}`;
          body.appendChild(lblP);
        }

        const tokLabel = doc.createElement("label");
        tokLabel.className = "gem-bridge-field-label";
        tokLabel.textContent = isPerm ? "永久令牌明文" : "临时令牌明文";
        body.appendChild(tokLabel);

        const tokBox = doc.createElement("pre");
        tokBox.className = "gem-bridge-secret-box";
        tokBox.setAttribute("data-plaintext-token", plaintextToken);
        tokBox.textContent = plaintextToken;
        body.appendChild(tokBox);

        const btnRow = doc.createElement("div");
        btnRow.className = "gem-bridge-modal-actions";

        const copyTokBtn = doc.createElement("button");
        copyTokBtn.type = "button";
        copyTokBtn.className = "gem-bridge-btn gem-bridge-btn--primary";
        copyTokBtn.setAttribute("data-action", "copy-plaintext-token");
        copyTokBtn.textContent = isPerm ? "复制永久令牌" : "复制临时令牌";
        copyTokBtn.addEventListener("click", async () => {
          const ok = await copyTextSafe(plaintextToken, win, doc);
          overlays?.toast?.(ok ? "已复制令牌明文到剪贴板" : "复制失败，请手动选中复制", {
            type: ok ? "success" : "error",
          });
        });

        const copyPromptBtn = doc.createElement("button");
        copyPromptBtn.type = "button";
        copyPromptBtn.className = "gem-bridge-btn gem-bridge-btn--outline";
        copyPromptBtn.setAttribute("data-action", "copy-full-init-prompt");
        copyPromptBtn.textContent = isPerm
          ? "复制含此永久令牌的完整连接提示词"
          : "复制含此临时令牌的完整连接提示词";
        copyPromptBtn.addEventListener("click", async () => {
          const ok = await copyTextSafe(initPrompt, win, doc);
          overlays?.toast?.(ok ? "已复制完整 [LOCAL_BRIDGE_INIT] 连接提示词" : "复制失败，请手动复制", {
            type: ok ? "success" : "error",
          });
        });

        const openConsoleBtn = doc.createElement("button");
        openConsoleBtn.type = "button";
        openConsoleBtn.className = "gem-bridge-btn gem-bridge-btn--outline";
        openConsoleBtn.setAttribute("data-action", "open-bridge-console");
        openConsoleBtn.textContent = "打开网页中转台 (/bridge-console)";
        openConsoleBtn.addEventListener("click", () => {
          const base = getCurrentOrigin();
          const url = `${base}/bridge-console?token=${encodeURIComponent(plaintextToken)}`;
          if (typeof win?.open === "function") {
            win.open(url, "_blank", "noopener,noreferrer");
          } else {
            void copyTextSafe(url, win, doc);
            overlays?.toast?.("已复制网页中转台链接到剪贴板", { type: "success" });
          }
        });

        const doneBtn = doc.createElement("button");
        doneBtn.type = "button";
        doneBtn.className = "gem-bridge-btn gem-bridge-btn--subtle";
        doneBtn.textContent = "我已妥善保存，关闭";
        doneBtn.addEventListener("click", () => closeFn());

        btnRow.appendChild(copyTokBtn);
        btnRow.appendChild(copyPromptBtn);
        btnRow.appendChild(openConsoleBtn);
        btnRow.appendChild(doneBtn);
        body.appendChild(btnRow);
      },
      { dismissible: false }
    );
  }

  function showHostSecretModal({ host, hostSecret, hostSecretSalt, title = "主机根密钥（请填入 Windows 桌面端）" } = {}) {
    return openModalShell(BRIDGE_SECRET_MODAL_OVERLAY_ID, title, (body, closeFn) => {
      const originUrl =
        win?.location?.origin && win.location.origin !== "null" ? String(win.location.origin) : "";
      const bindPayload = {
        ...(originUrl ? { serverUrl: originUrl } : {}),
        hostId: host?.hostId || "",
        hostSecret: hostSecret || "",
        hostSecretSalt: hostSecretSalt || "",
        deviceName: host?.deviceName || "",
        workspaceDir: host?.workspaceDir || "",
        permissionMode: host?.permissionMode || "workspace_standard",
      };

      const desktopBridge = win?.__GEMINI_DESKTOP_BRIDGE__;
      const hasAutoBind = Boolean(desktopBridge && typeof desktopBridge.autoBind === "function");

      const notice = doc.createElement("div");
      notice.className = "gem-bridge-callout gem-bridge-callout--warn";
      notice.textContent = hasAutoBind
        ? "检测到您正在使用 Windows 桌面客户端，正在自动将主机根密钥通过 Windows DPAPI 加密写入本机并上线…"
        : "服务端仅保存此根密钥的加盐哈希，关闭后不可再次查看。请在 Windows 桌面端右上角点击「本机桥接设置」，粘贴下方配置 JSON 并点击「保存并加密应用」上线。";
      body.appendChild(notice);

      const triggerDesktopAutoBind = async () => {
        if (!hasAutoBind) return;
        notice.className = "gem-bridge-callout gem-bridge-callout--warn";
        notice.textContent = "正在自动加密同步到当前 Windows 桌面端并探测上线…";
        try {
          const res = await desktopBridge.autoBind(bindPayload);
          if (res?.ok && res?.online) {
            notice.className = "gem-bridge-callout";
            notice.textContent = `已自动加密绑定到当前 Windows 桌面端并上线（主机 ${host?.hostId || ""}），无需手动复制粘贴！`;
            overlays?.toast?.("已自动绑定到当前 Windows 桌面端并上线", { type: "success" });
            void loadAll();
          } else if (res?.ok) {
            notice.className = "gem-bridge-callout gem-bridge-callout--warn";
            notice.textContent = `已自动加密保存至本机桌面端，但心跳探测暂未成功（${res?.error || "请检查网络"}），桌面端后台将持续自动重连。`;
            void loadAll();
          } else {
            notice.className = "gem-bridge-callout gem-bridge-callout--danger";
            notice.textContent = `自动同步桌面端失败（${res?.error || "未知原因"}），您仍可点击下方「复制完整绑定配置 JSON」手动粘贴保存。`;
          }
        } catch (err) {
          notice.className = "gem-bridge-callout gem-bridge-callout--danger";
          notice.textContent = `自动同步桌面端异常（${String(err?.message || err)}），请点击下方「复制完整绑定配置 JSON」在桌面端右上角「本机桥接设置」粘贴保存。`;
        }
      };

      const kvText = `Host ID: ${host?.hostId || ""}\nHost Secret: ${hostSecret || ""}\nSecret Salt: ${hostSecretSalt || ""}`;
      const pre = doc.createElement("pre");
      pre.className = "gem-bridge-secret-box";
      pre.textContent = kvText;
      body.appendChild(pre);

      const actions = doc.createElement("div");
      actions.className = "gem-bridge-modal-actions";
      if (hasAutoBind) {
        const autoSyncBtn = doc.createElement("button");
        autoSyncBtn.type = "button";
        autoSyncBtn.className = "gem-bridge-btn gem-bridge-btn--primary";
        autoSyncBtn.textContent = "重新同步到当前桌面端";
        autoSyncBtn.addEventListener("click", () => void triggerDesktopAutoBind());
        actions.appendChild(autoSyncBtn);
      }
      const copyAll = doc.createElement("button");
      copyAll.type = "button";
      copyAll.className = hasAutoBind ? "gem-bridge-btn gem-bridge-btn--outline" : "gem-bridge-btn gem-bridge-btn--primary";
      copyAll.textContent = "复制完整绑定配置 JSON";
      copyAll.addEventListener("click", async () => {
        const payload = JSON.stringify(bindPayload, null, 2);
        const ok = await copyTextSafe(payload, win, doc);
        overlays?.toast?.(ok ? "已复制绑定配置 JSON，请到桌面端右上角「本机桥接设置」粘贴保存" : "复制失败", {
          type: ok ? "success" : "error",
        });
      });
      const copySec = doc.createElement("button");
      copySec.type = "button";
      copySec.className = "gem-bridge-btn gem-bridge-btn--outline";
      copySec.textContent = "仅复制 Host Secret";
      copySec.addEventListener("click", async () => {
        const ok = await copyTextSafe(hostSecret || "", win, doc);
        overlays?.toast?.(ok ? "已复制 Host Secret" : "复制失败", { type: ok ? "success" : "error" });
      });
      const closeB = doc.createElement("button");
      closeB.type = "button";
      closeB.className = "gem-bridge-btn gem-bridge-btn--subtle";
      closeB.textContent = "我已妥善保存，关闭";
      closeB.addEventListener("click", () => closeFn());
      actions.appendChild(copyAll);
      actions.appendChild(copySec);
      actions.appendChild(closeB);
      body.appendChild(actions);

      if (hasAutoBind) {
        void triggerDesktopAutoBind();
      }
    }, { dismissible: false });
  }

  function openBindHostModal() {
    return openModalShell(BRIDGE_BIND_MODAL_OVERLAY_ID, "新增 / 绑定 Windows 本机桥接", (body, closeFn) => {
      const form = doc.createElement("form");
      form.className = "gem-bridge-form";

      const mkField = (labelText, placeholder, initialVal = "") => {
        const wrap = doc.createElement("div");
        wrap.className = "gem-bridge-field";
        const l = doc.createElement("label");
        l.className = "gem-bridge-field-label";
        l.textContent = labelText;
        const inp = doc.createElement("input");
        inp.type = "text";
        inp.className = "gem-bridge-input";
        inp.placeholder = placeholder;
        inp.value = initialVal;
        wrap.appendChild(l);
        wrap.appendChild(inp);
        form.appendChild(wrap);
        return inp;
      };

      const devInp = mkField("本机设备名称", "例如：WIN-WORKSTATION-01", "Windows-PC");
      const wsInp = mkField("授权工作目录", "例如：D:\\project\\gemini", "");
      const osInp = mkField("操作系统说明（可选）", "例如：Windows 11 / PowerShell", "Windows 11");

      const actions = doc.createElement("div");
      actions.className = "gem-bridge-modal-actions";
      const submitBtn = doc.createElement("button");
      submitBtn.type = "submit";
      submitBtn.className = "gem-bridge-btn gem-bridge-btn--primary";
      submitBtn.textContent = "创建主机并生成根密钥";
      const cancelBtn = doc.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "gem-bridge-btn gem-bridge-btn--subtle";
      cancelBtn.textContent = "取消";
      cancelBtn.addEventListener("click", () => closeFn());
      actions.appendChild(submitBtn);
      actions.appendChild(cancelBtn);
      form.appendChild(actions);

      form.addEventListener("submit", async (ev) => {
        ev.preventDefault();
        submitBtn.disabled = true;
        try {
          const res = await api.bindBridgeHost({
            deviceName: devInp.value.trim() || "Windows-PC",
            workspaceDir: wsInp.value.trim(),
            osVersion: osInp.value.trim() || "Windows 11",
          });
          closeFn();
          if (res?.host?.hostId) {
            selectedHostId = res.host.hostId;
          }
          await loadAll();
          showHostSecretModal({
            host: res?.host,
            hostSecret: res?.hostSecret,
            hostSecretSalt: res?.hostSecretSalt,
            title: "主机绑定成功 · 根密钥仅展示一次",
          });
        } catch (err) {
          const t = translateError(err, { role: store.getState().role });
          overlays?.toast?.(t.message || "绑定主机失败", { type: "error" });
        } finally {
          submitBtn.disabled = false;
        }
      });

      body.appendChild(form);
    });
  }

  async function loadHostDetails(hostId) {
    if (!hostId) return;
    detailErrorByHost.delete(hostId);
    try {
      const [tokRes, audRes] = await Promise.all([
        api.listBridgeTokens(hostId),
        api.listBridgeAuditLogs(hostId, { limit: 40 }),
      ]);
      if (destroyed) return;
      tokensByHost.set(hostId, Array.isArray(tokRes?.tokens) ? tokRes.tokens : []);
      auditsByHost.set(hostId, Array.isArray(audRes?.logs) ? audRes.logs : []);
    } catch (err) {
      if (destroyed) return;
      const t = translateError(err, { role: store.getState().role });
      detailErrorByHost.set(hostId, t.message || "加载令牌与审计日志失败");
    }
  }

  async function loadAll() {
    if (destroyed) return;
    loading = true;
    errorMsg = "";
    render();
    try {
      const res = await api.listBridgeHosts();
      if (destroyed) return;
      hosts = Array.isArray(res?.hosts) ? res.hosts : [];
      if (!selectedHostId || !hosts.some((h) => h.hostId === selectedHostId)) {
        selectedHostId = hosts[0]?.hostId || "";
      }
      if (selectedHostId) {
        await loadHostDetails(selectedHostId);
      }
    } catch (err) {
      if (destroyed) return;
      const t = translateError(err, { role: store.getState().role });
      errorMsg = t.message || "加载本地桥接配置失败";
    } finally {
      loading = false;
      render();
    }
  }

  function getSelectedHost() {
    return hosts.find((h) => h.hostId === selectedHostId) || null;
  }

  async function handleUpdateHost(host, patch, successMsg = "配置已更新") {
    if (busyActions.has("updateHost")) return;
    busyActions.add("updateHost");
    render();
    try {
      const res = await api.updateBridgeHost(host.hostId, patch);
      if (res?.host) {
        hosts = hosts.map((h) => (h.hostId === host.hostId ? { ...h, ...res.host } : h));
      }
      if (Object.prototype.hasOwnProperty.call(patch, "workspaceDir")) {
        draftWorkspaceByHost.delete(host.hostId);
      }
      overlays?.toast?.(successMsg, { type: "success" });
    } catch (err) {
      const t = translateError(err, { role: store.getState().role });
      overlays?.toast?.(t.message || "更新失败", { type: "error" });
    } finally {
      busyActions.delete("updateHost");
      render();
    }
  }

  async function handleQuickCopyPrompt(host) {
    if (busyActions.has("quickPrompt")) return;
    busyActions.add("quickPrompt");
    render();
    try {
      const safeHours = Math.max(0.5, Math.min(720, Number(selectedTempHours) || 24));
      const curOrigin = getCurrentOrigin();
      const res = await api.generateBridgeQuickPrompt(host.hostId, {
        ttlHours: safeHours,
        ttlMs: Math.round(safeHours * 3600 * 1000),
        ...(draftTokenWorkspace.trim() ? { workspaceDir: draftTokenWorkspace.trim() } : {}),
        ...(curOrigin ? { serverUrl: curOrigin } : {}),
      });
      const ok = await copyTextSafe(res?.initPrompt || "", win, doc);
      await loadHostDetails(host.hostId);
      overlays?.toast?.(
        ok ? `已生成 ${safeHours} 小时临时密钥并复制连接提示词` : "提示词已生成，请手动复制",
        { type: ok ? "success" : "info" }
      );
      if (!ok && res?.plaintextToken) {
        showOneTimeTokenModal({
          plaintextToken: res.plaintextToken,
          initPrompt: res.initPrompt,
          tokenType: "tmp",
          label: res?.token?.label || "",
        });
      }
    } catch (err) {
      const t = translateError(err, { role: store.getState().role });
      overlays?.toast?.(t.message || "生成连接提示词失败", { type: "error" });
    } finally {
      busyActions.delete("quickPrompt");
      render();
    }
  }

  async function handleCreateToken(host, { tokenType, label, ttlHours, workspaceDir = "" }) {
    const busyKey = tokenType === "perm" ? "createPerm" : "createTmp";
    if (busyActions.has(busyKey)) return;
    busyActions.add(busyKey);
    render();
    try {
      const cleanWs = String(workspaceDir || "").trim();
      const curOrigin = getCurrentOrigin();
      const body =
        tokenType === "perm"
          ? {
              tokenType: "perm",
              label: label || "永久访问密钥",
              ...(cleanWs ? { workspaceDir: cleanWs } : {}),
              ...(curOrigin ? { serverUrl: curOrigin } : {}),
            }
          : {
              tokenType: "tmp",
              label: label || `${ttlHours}小时临时密钥`,
              ttlMs: Math.round(Number(ttlHours || 24) * 3600 * 1000),
              ...(cleanWs ? { workspaceDir: cleanWs } : {}),
              ...(curOrigin ? { serverUrl: curOrigin } : {}),
            };
      const res = await api.createBridgeToken(host.hostId, body);
      draftTokenLabel = "";
      draftTokenWorkspace = "";
      await loadHostDetails(host.hostId);
      if (tokenType !== "perm" && res?.initPrompt) {
        const copiedOk = await copyTextSafe(res.initPrompt, win, doc);
        if (copiedOk) {
          overlays?.toast?.("临时密钥已生成，并已自动复制完整连接提示词到剪贴板", { type: "success" });
        }
      }
      showOneTimeTokenModal({
        plaintextToken: res?.plaintextToken || "",
        initPrompt: res?.initPrompt || "",
        tokenType,
        label: res?.token?.label || label,
      });
    } catch (err) {
      const t = translateError(err, { role: store.getState().role });
      overlays?.toast?.(t.message || "创建密钥失败", { type: "error" });
    } finally {
      busyActions.delete(busyKey);
      render();
    }
  }

  async function handleRevokeToken(host, tok) {
    const busyKey = `revoke:${tok.tokenId}`;
    if (busyActions.has(busyKey)) return;
    const confirmed =
      typeof overlays?.confirm === "function"
        ? await overlays.confirm({
            title: "删除访问密钥",
            message: `确定删除密钥「${tok.label || tok.tokenMask}」吗？删除后该密钥会立即失效，并从列表中彻底移除。`,
            confirmText: "确认删除",
            cancelText: "取消",
            danger: true,
          })
        : true;
    if (!confirmed) return;
    busyActions.add(busyKey);
    render();
    try {
      await api.revokeBridgeToken(tok.tokenId);
      await loadHostDetails(host.hostId);
      overlays?.toast?.("密钥已删除", { type: "success" });
    } catch (err) {
      const t = translateError(err, { role: store.getState().role });
      overlays?.toast?.(t.message || "删除失败", { type: "error" });
    } finally {
      busyActions.delete(busyKey);
      render();
    }
  }

  async function handleRotateSecret(host) {
    if (busyActions.has("rotateSecret")) return;
    const confirmed =
      typeof overlays?.confirm === "function"
        ? await overlays.confirm({
            title: "轮换主机根密钥",
            message: `轮换后「${host.deviceName}」的旧 Host Secret 将立即失效，需要在 Windows 桌面端重新填入新密钥。是否继续？`,
            confirmText: "确认轮换",
            cancelText: "取消",
            danger: true,
          })
        : true;
    if (!confirmed) return;
    busyActions.add("rotateSecret");
    render();
    try {
      const res = await api.rotateBridgeHostSecret(host.hostId);
      await loadAll();
      showHostSecretModal({
        host: res?.host || host,
        hostSecret: res?.hostSecret,
        hostSecretSalt: res?.hostSecretSalt,
        title: "主机根密钥已轮换（旧密钥已失效）",
      });
    } catch (err) {
      const t = translateError(err, { role: store.getState().role });
      overlays?.toast?.(t.message || "轮换密钥失败", { type: "error" });
    } finally {
      busyActions.delete("rotateSecret");
      render();
    }
  }

  async function handleDeleteHost(host) {
    if (busyActions.has("deleteHost")) return;
    const confirmed =
      typeof overlays?.confirm === "function"
        ? await overlays.confirm({
            title: "解除主机绑定",
            message: `确定删除桥接主机「${host.deviceName}」吗？其下所有访问令牌将被一并清除。`,
            confirmText: "确认删除",
            cancelText: "取消",
            danger: true,
          })
        : true;
    if (!confirmed) return;
    busyActions.add("deleteHost");
    render();
    try {
      await api.deleteBridgeHost(host.hostId);
      overlays?.toast?.("已删除桥接主机", { type: "success" });
      await loadAll();
    } catch (err) {
      const t = translateError(err, { role: store.getState().role });
      overlays?.toast?.(t.message || "删除主机失败", { type: "error" });
    } finally {
      busyActions.delete("deleteHost");
      render();
    }
  }

  async function handlePingHost(host) {
    if (busyActions.has("pingHost")) return;
    busyActions.add("pingHost");
    pingResultText = "正在发送本机 ping 探测…";
    render();
    try {
      const res = await api.dispatchBridgeCall(host.hostId, {
        action: "ping",
        args: {},
      });
      const r = res?.result || {};
      if (r.status === "ok") {
        pingResultText = `连通成功（${r.duration_ms ?? 0}ms）：${String(r.output || "pong").slice(0, 140)}`;
      } else {
        pingResultText = `探测返回 ${r.status || "error"}：${r.reason || r.stderr || "本机未响应"}`;
      }
      await loadHostDetails(host.hostId);
    } catch (err) {
      const t = translateError(err, { role: store.getState().role });
      pingResultText = `探测失败：${t.message || "主机离线或网络异常"}`;
    } finally {
      busyActions.delete("pingHost");
      render();
    }
  }

  function render() {
    if (!containerEl || destroyed || !doc || typeof doc.createElement !== "function") return;
    const prevScrollTop = typeof containerEl.scrollTop === "number" ? containerEl.scrollTop : 0;
    const frag = typeof doc.createDocumentFragment === "function" ? doc.createDocumentFragment() : null;

    const page = doc.createElement("div");
    page.className = "gem-bridge-page";
    page.setAttribute("data-bridge-view", "true");

    // Top Header
    const header = doc.createElement("header");
    header.className = "gem-bridge-hdr";
    const hdrLeft = doc.createElement("div");
    const h1 = doc.createElement("h1");
    h1.className = "gem-bridge-title";
    h1.textContent = "本地桥接与访问令牌";
    const sub = doc.createElement("p");
    sub.className = "gem-bridge-sub";
    sub.textContent = "通过 Windows 桌面端安全连接本机文件系统与终端 · 支持临时 / 永久双模式令牌与全权限免审批一键切换";
    hdrLeft.appendChild(h1);
    hdrLeft.appendChild(sub);

    const hdrActions = doc.createElement("div");
    hdrActions.className = "gem-bridge-hdr-actions";
    const refreshBtn = doc.createElement("button");
    refreshBtn.type = "button";
    refreshBtn.className = "gem-bridge-btn gem-bridge-btn--subtle";
    refreshBtn.textContent = loading ? "刷新中…" : "刷新状态";
    refreshBtn.disabled = loading;
    refreshBtn.addEventListener("click", () => void loadAll());

    const bindBtn = doc.createElement("button");
    bindBtn.type = "button";
    bindBtn.className = "gem-bridge-btn gem-bridge-btn--primary";
    bindBtn.setAttribute("data-action", "open-bind-host");
    bindBtn.textContent = "+ 绑定本机";
    bindBtn.addEventListener("click", () => openBindHostModal());

    hdrActions.appendChild(refreshBtn);
    hdrActions.appendChild(bindBtn);
    if (typeof onBack === "function") {
      const backBtn = doc.createElement("button");
      backBtn.type = "button";
      backBtn.className = "gem-bridge-btn gem-bridge-btn--subtle";
      backBtn.textContent = "返回对话";
      backBtn.addEventListener("click", () => onBack());
      hdrActions.appendChild(backBtn);
    }
    header.appendChild(hdrLeft);
    header.appendChild(hdrActions);
    page.appendChild(header);

    if (errorMsg) {
      const errBox = doc.createElement("div");
      errBox.className = "gem-bridge-callout gem-bridge-callout--danger";
      errBox.textContent = errorMsg;
      page.appendChild(errBox);
    }

    if (hosts.length === 0 && !loading) {
      const empty = doc.createElement("div");
      empty.className = "gem-bridge-empty";
      const empTitle = doc.createElement("h3");
      empTitle.textContent = "尚未绑定 Windows 本机桥接";
      const empDesc = doc.createElement("p");
      empDesc.textContent = "点击上方「+ 绑定本机」生成主机 ID 与根密钥，并在 Windows 桌面端填入后即可让 Gemini 直接读写本机工作目录或执行 PowerShell 命令。";
      const empBtn = doc.createElement("button");
      empBtn.type = "button";
      empBtn.className = "gem-bridge-btn gem-bridge-btn--primary";
      empBtn.textContent = "立即绑定一台 Windows 主机";
      empBtn.addEventListener("click", () => openBindHostModal());
      empty.appendChild(empTitle);
      empty.appendChild(empDesc);
      empty.appendChild(empBtn);
      page.appendChild(empty);
      containerEl.appendChild(page);
      return;
    }

    // Host Selector Bar (One-Screen Layout)
    const layout = doc.createElement("div");
    layout.className = "gem-bridge-layout";

    const hostRail = doc.createElement("aside");
    hostRail.className = "gem-bridge-host-rail";
    for (const h of hosts) {
      const card = doc.createElement("button");
      card.type = "button";
      card.className = h.hostId === selectedHostId ? "gem-bridge-host-pill is-selected" : "gem-bridge-host-pill";
      card.setAttribute("data-host-card", h.hostId);

      const topRow = doc.createElement("div");
      topRow.className = "gem-bridge-host-pill-top";
      const nameEl = doc.createElement("span");
      nameEl.className = "gem-bridge-host-name";
      nameEl.textContent = h.deviceName || h.hostId;
      const statusBadge = doc.createElement("span");
      statusBadge.className = h.paused
        ? "gem-bridge-status-dot is-paused"
        : h.online
          ? "gem-bridge-status-dot is-online"
          : "gem-bridge-status-dot is-offline";
      statusBadge.textContent = h.paused ? "已暂停" : h.online ? "在线" : "离线";
      topRow.appendChild(nameEl);
      topRow.appendChild(statusBadge);

      const metaRow = doc.createElement("div");
      metaRow.className = "gem-bridge-host-meta";
      metaRow.textContent = `${h.transportMode === "wss" ? "WSS 隧道" : "HTTP 长轮询"} · ${h.permissionMode}`;

      card.appendChild(topRow);
      card.appendChild(metaRow);
      card.addEventListener("click", async () => {
        selectedHostId = h.hostId;
        pingResultText = "";
        render();
        await loadHostDetails(h.hostId);
        render();
      });
      hostRail.appendChild(card);
    }
    layout.appendChild(hostRail);

    const activeHost = getSelectedHost();
    if (activeHost) {
      const detail = doc.createElement("section");
      detail.className = "gem-bridge-detail";

      // Section 1: Host Summary & Quick One-Click Controls
      const summaryCard = doc.createElement("div");
      summaryCard.className = "gem-bridge-card";

      const sumTop = doc.createElement("div");
      sumTop.className = "gem-bridge-card-hdr";
      const titleGroup = doc.createElement("div");
      const hostTitle = doc.createElement("h2");
      hostTitle.className = "gem-bridge-card-title";
      hostTitle.textContent = activeHost.deviceName || activeHost.hostId;
      const hostSub = doc.createElement("div");
      hostSub.className = "gem-bridge-card-sub";
      hostSub.textContent = `Host ID: ${activeHost.hostId} · ${activeHost.osVersion || "Windows"} · 最近心跳：${formatTs(activeHost.lastSeenAt)}`;
      titleGroup.appendChild(hostTitle);
      titleGroup.appendChild(hostSub);

      const quickBtns = doc.createElement("div");
      quickBtns.className = "gem-bridge-btn-group";

      const copyPromptBtn = doc.createElement("button");
      copyPromptBtn.type = "button";
      copyPromptBtn.className = "gem-bridge-btn gem-bridge-btn--primary";
      copyPromptBtn.setAttribute("data-action", "quick-copy-prompt");
      copyPromptBtn.textContent = busyActions.has("quickPrompt") ? "生成中…" : "一键复制连接提示词";
      copyPromptBtn.disabled = busyActions.has("quickPrompt");
      copyPromptBtn.addEventListener("click", () => void handleQuickCopyPrompt(activeHost));

      const pauseBtn = doc.createElement("button");
      pauseBtn.type = "button";
      pauseBtn.className = activeHost.paused
        ? "gem-bridge-btn gem-bridge-btn--outline is-warn"
        : "gem-bridge-btn gem-bridge-btn--outline";
      pauseBtn.setAttribute("data-action", "toggle-host-pause");
      pauseBtn.textContent = activeHost.paused ? "恢复接入" : "一键暂停接入";
      pauseBtn.disabled = busyActions.has("updateHost");
      pauseBtn.addEventListener("click", () =>
        void handleUpdateHost(
          activeHost,
          { paused: !activeHost.paused },
          activeHost.paused ? "已恢复本机桥接接入" : "已暂停本机桥接接入"
        )
      );

      const pingBtn = doc.createElement("button");
      pingBtn.type = "button";
      pingBtn.className = "gem-bridge-btn gem-bridge-btn--subtle";
      pingBtn.textContent = busyActions.has("pingHost") ? "探测中…" : "连通性测试";
      pingBtn.disabled = busyActions.has("pingHost");
      pingBtn.addEventListener("click", () => void handlePingHost(activeHost));

      const rotateBtn = doc.createElement("button");
      rotateBtn.type = "button";
      rotateBtn.className = "gem-bridge-btn gem-bridge-btn--subtle";
      rotateBtn.textContent = busyActions.has("rotateSecret") ? "轮换中…" : "轮换根密钥";
      rotateBtn.disabled = busyActions.has("rotateSecret");
      rotateBtn.addEventListener("click", () => void handleRotateSecret(activeHost));

      const delBtn = doc.createElement("button");
      delBtn.type = "button";
      delBtn.className = "gem-bridge-btn gem-bridge-btn--danger-subtle";
      delBtn.textContent = busyActions.has("deleteHost") ? "删除中…" : "解绑";
      delBtn.disabled = busyActions.has("deleteHost");
      delBtn.addEventListener("click", () => void handleDeleteHost(activeHost));

      quickBtns.appendChild(copyPromptBtn);
      quickBtns.appendChild(pauseBtn);
      quickBtns.appendChild(pingBtn);
      quickBtns.appendChild(rotateBtn);
      quickBtns.appendChild(delBtn);

      sumTop.appendChild(titleGroup);
      sumTop.appendChild(quickBtns);
      summaryCard.appendChild(sumTop);

      if (pingResultText) {
        const pingBanner = doc.createElement("div");
        pingBanner.className = "gem-bridge-callout";
        pingBanner.textContent = pingResultText;
        summaryCard.appendChild(pingBanner);
      }

      // Workspace Directory inline editor
      const wsRow = doc.createElement("div");
      wsRow.className = "gem-bridge-inline-row";
      const wsLbl = doc.createElement("label");
      wsLbl.className = "gem-bridge-field-label";
      wsLbl.textContent = "授权工作目录";
      const wsInput = doc.createElement("input");
      wsInput.type = "text";
      wsInput.className = "gem-bridge-input";
      wsInput.value = draftWorkspaceByHost.has(activeHost.hostId)
        ? draftWorkspaceByHost.get(activeHost.hostId)
        : activeHost.workspaceDir || "";
      wsInput.placeholder = "例如 D:\\project\\gemini（全权限模式下仅作默认工作目录）";
      wsInput.addEventListener("input", () => {
        draftWorkspaceByHost.set(activeHost.hostId, wsInput.value);
      });
      const wsSaveBtn = doc.createElement("button");
      wsSaveBtn.type = "button";
      wsSaveBtn.className = "gem-bridge-btn gem-bridge-btn--outline";
      wsSaveBtn.textContent = busyActions.has("updateHost") ? "保存中…" : "保存目录";
      wsSaveBtn.disabled = busyActions.has("updateHost");
      wsSaveBtn.addEventListener("click", () =>
        void handleUpdateHost(activeHost, { workspaceDir: wsInput.value.trim() }, "工作目录已更新")
      );
      wsRow.appendChild(wsLbl);
      wsRow.appendChild(wsInput);
      wsRow.appendChild(wsSaveBtn);
      summaryCard.appendChild(wsRow);

      // Permission Mode One-Click Radio Cards
      const permTitle = doc.createElement("div");
      permTitle.className = "gem-bridge-section-label";
      permTitle.textContent = "执行权限档位";
      summaryCard.appendChild(permTitle);

      const permGrid = doc.createElement("div");
      permGrid.className = "gem-bridge-choice-grid";
      for (const opt of PERMISSION_MODE_OPTIONS) {
        const active = activeHost.permissionMode === opt.value;
        const btn = doc.createElement("button");
        btn.type = "button";
        btn.className = active ? "gem-bridge-choice-card is-active" : "gem-bridge-choice-card";
        btn.setAttribute("data-permission-mode", opt.value);
        const l1 = doc.createElement("div");
        l1.className = "gem-bridge-choice-title";
        l1.textContent = opt.label;
        const l2 = doc.createElement("div");
        l2.className = "gem-bridge-choice-desc";
        l2.textContent = opt.desc;
        btn.appendChild(l1);
        btn.appendChild(l2);
        btn.addEventListener("click", () => {
          if (!active) {
            void handleUpdateHost(activeHost, { permissionMode: opt.value }, `已切换权限模式：${opt.label}`);
          }
        });
        permGrid.appendChild(btn);
      }
      summaryCard.appendChild(permGrid);

      const activePermMeta = PERMISSION_MODE_OPTIONS.find((o) => o.value === activeHost.permissionMode);
      if (activePermMeta?.warning) {
        const warn = doc.createElement("div");
        warn.className = "gem-bridge-callout gem-bridge-callout--warn";
        warn.textContent = activePermMeta.warning;
        summaryCard.appendChild(warn);
      }

      // Access Scope One-Click Toggle
      const scopeTitle = doc.createElement("div");
      scopeTitle.className = "gem-bridge-section-label";
      scopeTitle.textContent = "令牌访问范围";
      summaryCard.appendChild(scopeTitle);

      const scopeGrid = doc.createElement("div");
      scopeGrid.className = "gem-bridge-choice-grid gem-bridge-choice-grid--two";
      for (const opt of ACCESS_SCOPE_OPTIONS) {
        const active = activeHost.accessScope === opt.value;
        const btn = doc.createElement("button");
        btn.type = "button";
        btn.className = active ? "gem-bridge-choice-card is-active" : "gem-bridge-choice-card";
        btn.setAttribute("data-access-scope", opt.value);
        const l1 = doc.createElement("div");
        l1.className = "gem-bridge-choice-title";
        l1.textContent = opt.label;
        const l2 = doc.createElement("div");
        l2.className = "gem-bridge-choice-desc";
        l2.textContent = opt.desc;
        btn.appendChild(l1);
        btn.appendChild(l2);
        btn.addEventListener("click", () => {
          if (!active) {
            void handleUpdateHost(activeHost, { accessScope: opt.value }, `已切换访问范围：${opt.label}`);
          }
        });
        scopeGrid.appendChild(btn);
      }
      summaryCard.appendChild(scopeGrid);

      const activeScopeMeta = ACCESS_SCOPE_OPTIONS.find((o) => o.value === activeHost.accessScope);
      if (activeScopeMeta?.warning) {
        const warn = doc.createElement("div");
        warn.className = "gem-bridge-callout gem-bridge-callout--warn";
        warn.textContent = activeScopeMeta.warning;
        summaryCard.appendChild(warn);
      }

      detail.appendChild(summaryCard);

      // Section 2: Dual-Mode Tokens & Audit Sub-Tabs
      const tokCard = doc.createElement("div");
      tokCard.className = "gem-bridge-card";

      const tabBar = doc.createElement("div");
      tabBar.className = "gem-bridge-tabs";
      const t1 = doc.createElement("button");
      t1.type = "button";
      t1.className = activeSubTab === "tokens" ? "gem-bridge-tab is-active" : "gem-bridge-tab";
      t1.textContent = `访问令牌管理（${(tokensByHost.get(activeHost.hostId) || []).length}）`;
      t1.addEventListener("click", () => {
        activeSubTab = "tokens";
        render();
      });
      const t2 = doc.createElement("button");
      t2.type = "button";
      t2.className = activeSubTab === "audit" ? "gem-bridge-tab is-active" : "gem-bridge-tab";
      t2.textContent = `调用审计日志（${(auditsByHost.get(activeHost.hostId) || []).length}）`;
      t2.addEventListener("click", () => {
        activeSubTab = "audit";
        render();
      });
      tabBar.appendChild(t1);
      tabBar.appendChild(t2);
      tokCard.appendChild(tabBar);

      const detailErr = detailErrorByHost.get(activeHost.hostId);
      if (detailErr) {
        const detErrBox = doc.createElement("div");
        detErrBox.className = "gem-bridge-callout gem-bridge-callout--danger";
        detErrBox.style.display = "flex";
        detErrBox.style.alignItems = "center";
        detErrBox.style.justifyContent = "space-between";
        detErrBox.style.gap = "10px";
        const errSpan = doc.createElement("span");
        errSpan.textContent = detailErr;
        const retryBtn = doc.createElement("button");
        retryBtn.type = "button";
        retryBtn.className = "gem-bridge-btn gem-bridge-btn--subtle";
        retryBtn.textContent = "重试加载";
        retryBtn.addEventListener("click", async () => {
          await loadHostDetails(activeHost.hostId);
          render();
        });
        detErrBox.appendChild(errSpan);
        detErrBox.appendChild(retryBtn);
        tokCard.appendChild(detErrBox);
      }

      if (activeSubTab === "tokens") {
        // Unified, minimal Token Creator (1 compact box: validity pills -> optional workspace & label -> 1 primary CTA)
        const creatorBox = doc.createElement("div");
        creatorBox.className = "gem-bridge-creator-box gem-bridge-creator-box--unified";

        const isPermSelected = selectedTokenValidity === "perm";
        const isCustomSelected = selectedTokenValidity === "custom";

        const validityRow = doc.createElement("div");
        validityRow.className = "gem-bridge-preset-row";
        const validityLbl = doc.createElement("span");
        validityLbl.className = "gem-bridge-creator-title";
        validityLbl.textContent = "新建密钥有效期：";
        validityRow.appendChild(validityLbl);

        const validityChoices = [
          { id: "2h", label: "2 小时", hours: 2 },
          { id: "24h", label: "24 小时", hours: 24 },
          { id: "7d", label: "7 天", hours: 24 * 7 },
          { id: "30d", label: "30 天", hours: 24 * 30 },
          { id: "perm", label: "永久有效", hours: null },
          { id: "custom", label: "自定义", hours: null },
        ];
        for (const vc of validityChoices) {
          const pb = doc.createElement("button");
          pb.type = "button";
          pb.className = selectedTokenValidity === vc.id ? "gem-bridge-pill is-active" : "gem-bridge-pill";
          pb.setAttribute("data-token-preset", vc.id);
          if (vc.hours) pb.setAttribute("data-tmp-hours", String(vc.hours));
          pb.textContent = vc.label;
          pb.addEventListener("click", () => {
            selectedTokenValidity = vc.id;
            if (vc.hours) selectedTempHours = vc.hours;
            render();
          });
          validityRow.appendChild(pb);
        }

        let customHoursInput = null;
        if (isCustomSelected) {
          customHoursInput = doc.createElement("input");
          customHoursInput.type = "number";
          customHoursInput.min = "1";
          customHoursInput.max = "720";
          customHoursInput.step = "1";
          customHoursInput.className = "gem-bridge-input gem-bridge-input--sm";
          customHoursInput.value = String(selectedTempHours);
          customHoursInput.placeholder = "小时";
          customHoursInput.title = "自定义小时数（1 ~ 720 小时 / 30 天）";
          customHoursInput.addEventListener("input", () => {
            const parsed = Number(customHoursInput.value);
            if (Number.isFinite(parsed) && parsed > 0 && parsed <= 720) {
              selectedTempHours = parsed;
            }
          });
          validityRow.appendChild(customHoursInput);
        }
        creatorBox.appendChild(validityRow);

        const inputRow = doc.createElement("div");
        inputRow.className = "gem-bridge-inline-row gem-bridge-creator-inputs";

        const wsInput = doc.createElement("input");
        wsInput.type = "text";
        wsInput.className = "gem-bridge-input";
        wsInput.setAttribute("data-token-workspace-input", "true");
        wsInput.placeholder = activeHost.workspaceDir
          ? `限定工作目录（可选，留空沿用：${activeHost.workspaceDir}）`
          : "限定工作目录（可选，如：D:\\project\\workspace）";
        wsInput.value = draftTokenWorkspace;
        wsInput.addEventListener("input", () => {
          draftTokenWorkspace = wsInput.value;
        });

        const labelInput = doc.createElement("input");
        labelInput.type = "text";
        labelInput.className = "gem-bridge-input";
        labelInput.setAttribute("data-token-label-input", "true");
        labelInput.placeholder = isPermSelected ? "备注名（可选，如：主力台式机）" : "备注名（可选）";
        labelInput.value = draftTokenLabel;
        labelInput.addEventListener("input", () => {
          draftTokenLabel = labelInput.value;
        });

        const submitBtn = doc.createElement("button");
        submitBtn.type = "button";
        submitBtn.className = "gem-bridge-btn gem-bridge-btn--primary";
        const busyCreate = busyActions.has("createPerm") || busyActions.has("createTmp");
        submitBtn.setAttribute("data-action", isPermSelected ? "create-perm-token" : "create-tmp-token");
        submitBtn.textContent = busyCreate
          ? "创建中…"
          : isPermSelected
            ? "生成永久密钥"
            : "生成密钥并复制提示词";
        submitBtn.disabled = busyCreate;
        submitBtn.addEventListener("click", () => {
          if (isPermSelected) {
            void handleCreateToken(activeHost, {
              tokenType: "perm",
              label: labelInput.value.trim(),
              workspaceDir: wsInput.value.trim(),
            });
            return;
          }
          const hrs = Number((customHoursInput && customHoursInput.value) || selectedTempHours);
          if (!Number.isFinite(hrs) || hrs < 0.5 || hrs > 720) {
            overlays?.toast?.("临时密钥有效期需在 0.5 ~ 720 小时（30 天）内", { type: "error" });
            return;
          }
          selectedTempHours = hrs;
          void handleCreateToken(activeHost, {
            tokenType: "tmp",
            label: labelInput.value.trim(),
            ttlHours: hrs,
            workspaceDir: wsInput.value.trim(),
          });
        });

        inputRow.appendChild(wsInput);
        inputRow.appendChild(labelInput);
        inputRow.appendChild(submitBtn);
        creatorBox.appendChild(inputRow);
        tokCard.appendChild(creatorBox);

        // Token List (Active & non-deleted only, MASKED ONLY — NEVER plaintext!)
        const tokList = (tokensByHost.get(activeHost.hostId) || []).filter((t) => !t.revoked);
        const listWrap = doc.createElement("div");
        listWrap.className = "gem-bridge-token-list";
        if (tokList.length === 0) {
          const noTok = doc.createElement("div");
          noTok.className = "gem-bridge-list-empty";
          noTok.textContent = "暂无访问密钥，选择上方有效期后点击按钮即可生成。";
          listWrap.appendChild(noTok);
        } else {
          for (const tok of tokList) {
            const row = doc.createElement("div");
            row.className = tok.active ? "gem-bridge-token-row" : "gem-bridge-token-row is-inactive";
            row.setAttribute("data-token-row", tok.tokenId);

            const info = doc.createElement("div");
            info.className = "gem-bridge-token-info";
            const line1 = doc.createElement("div");
            line1.className = "gem-bridge-token-line1";
            const typeTag = doc.createElement("span");
            typeTag.className = "gem-bridge-tag";
            typeTag.textContent = tok.tokenType === "perm" ? "永久" : "临时";
            const lbl = doc.createElement("span");
            lbl.className = "gem-bridge-token-label";
            lbl.textContent = tok.label || (tok.tokenType === "perm" ? "永久访问密钥" : "临时访问密钥");
            const maskCode = doc.createElement("code");
            maskCode.className = "gem-bridge-token-mask";
            maskCode.textContent = tok.tokenMask;
            line1.appendChild(typeTag);
            line1.appendChild(lbl);
            line1.appendChild(maskCode);

            const line2 = doc.createElement("div");
            line2.className = "gem-bridge-token-line2";
            const statusTxt = tok.expired ? "已过期" : "有效";
            const expTxt = tok.tokenType === "perm" ? "永不过期" : `过期：${formatTs(tok.expiresAt)}`;
            const wsTxt = tok.workspaceDir ? ` · 限定目录：${tok.workspaceDir}` : "";
            line2.textContent = `状态：${statusTxt} · ${expTxt}${wsTxt} · 最近使用：${formatTs(tok.lastUsedAt)}`;

            info.appendChild(line1);
            info.appendChild(line2);
            row.appendChild(info);

            const act = doc.createElement("div");
            act.className = "gem-bridge-token-act";
            const revBtn = doc.createElement("button");
            revBtn.type = "button";
            revBtn.className = "gem-bridge-btn gem-bridge-btn--danger-subtle";
            revBtn.setAttribute("data-revoke-token", tok.tokenId);
            revBtn.textContent = "删除";
            revBtn.addEventListener("click", () => void handleRevokeToken(activeHost, tok));
            act.appendChild(revBtn);
            row.appendChild(act);
            listWrap.appendChild(row);
          }
        }
        tokCard.appendChild(listWrap);
      } else {
        const logs = auditsByHost.get(activeHost.hostId) || [];
        const logList = doc.createElement("div");
        logList.className = "gem-bridge-audit-list";
        if (logs.length === 0) {
          const emptyAud = doc.createElement("div");
          emptyAud.className = "gem-bridge-list-empty";
          emptyAud.textContent = "暂无调用审计记录。";
          logList.appendChild(emptyAud);
        } else {
          for (const l of logs) {
            const row = doc.createElement("div");
            row.className = "gem-bridge-audit-row";
            row.textContent = `[${formatTs(l.created_at)}] ${l.action} · ${l.status} (${l.duration_ms ?? 0}ms) · call_id=${l.call_id}${l.reason ? ` · ${l.reason}` : ""}`;
            logList.appendChild(row);
          }
        }
        tokCard.appendChild(logList);
      }

      detail.appendChild(tokCard);
      layout.appendChild(detail);
    }

    page.appendChild(layout);
    if (frag) {
      frag.appendChild(page);
      containerEl.innerHTML = "";
      containerEl.appendChild(frag);
    } else {
      containerEl.innerHTML = "";
      containerEl.appendChild(page);
    }
    if (typeof containerEl.scrollTop === "number") {
      containerEl.scrollTop = prevScrollTop;
    }
  }

  async function mount(el) {
    containerEl = el;
    destroyed = false;
    render();
    await loadAll();
  }

  function destroy() {
    destroyed = true;
    closeModal();
    if (containerEl) containerEl.innerHTML = "";
    containerEl = null;
  }

  return {
    mount,
    loadAll,
    render,
    destroy,
    showOneTimeTokenModal,
    openBindHostModal,
  };
}
