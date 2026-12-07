import { Icons } from "../icons.js";
import {
  appStore as defaultAppStore,
  AUTO_APPROVAL_CATEGORY_KEYS,
  AUTO_APPROVAL_PRESETS,
  normalizeAutoApprovalConfig,
  formatAutoApprovalModeBadge,
} from "../core/app-store.js";
import { apiClient as defaultApiClient, translateError } from "../core/api-client.js";
import { overlayManager as defaultOverlayManager, OVERLAY_TYPES } from "../core/overlay-manager.js";

export const AUTO_APPROVAL_MODAL_ID = "gem-auto-approval-modal";

export const AUTO_APPROVAL_PRESET_SPECS = Object.freeze([
  Object.freeze({
    mode: "standard",
    title: "智能全自动（推荐）",
    badge: "默认",
    desc: "自动点击本机操控、终端命令、插件/扩展/MCP 与网页代理的 Allow / Connect 按钮；高敏发信/支付/删除与详细计划保留人工确认。",
  }),
  Object.freeze({
    mode: "local_only",
    title: "仅本机操控与命令",
    badge: "本机优先",
    desc: "仅对操控本机电脑（Local Bridge）与终端命令执行（Run Command）自动点击 Allow；插件授权与网页操作仍暂停等待确认。",
  }),
  Object.freeze({
    mode: "all",
    title: "全部自动同意",
    badge: "全放行",
    desc: "自动同意所有 Allow / Confirm / Connect / Send 确认卡（含高敏外部动作）；详细计划仍默认停下供你确认一次，也可在下方单独开启。",
  }),
  Object.freeze({
    mode: "off",
    title: "关闭自动同意",
    badge: "全手动",
    desc: "所有操作与插件授权卡片均暂停并交由你手动点击 Allow 或拒绝。",
  }),
]);

export const AUTO_APPROVAL_CATEGORY_SPECS = Object.freeze([
  Object.freeze({
    key: "localBridge",
    label: "本机桥接操控",
    riskTag: "本机",
    desc: "调用本机 Windows 桥接接口（/api/bridge/*、/bridge-console、本地文件与终端操控）触发的 Allow 确认卡。",
  }),
  Object.freeze({
    key: "vmCommands",
    label: "终端命令与脚本执行",
    riskTag: "命令",
    desc: "Gemini Task 沙箱运行命令（Run Command / remy-confirmation-card-v2）、安装依赖与脚本执行的 Allow 按钮。",
  }),
  Object.freeze({
    key: "plugins",
    label: "插件 / 扩展 / MCP 授权",
    riskTag: "插件",
    desc: "Google Workspace、Drive、Docs、Photos、MCP 工具、Extension Opt-in 与插件连接授权（Allow / Connect / Turn on）。",
  }),
  Object.freeze({
    key: "browserActuation",
    label: "网页代理与通用任务确认",
    riskTag: "代理",
    desc: "内置浏览器 Webview 授权、网页代理操作确认、任务指令续期与常规 Allow / Confirm / Continue 卡片。",
  }),
  Object.freeze({
    key: "externalSideEffects",
    label: "高敏外部动作（发信 / 分享 / 支付 / 删除）",
    riskTag: "高风险",
    desc: "Gmail 实际发送邮件、云盘对外公开分享、下单付款或永久删除等不可逆外部操作确认卡。",
  }),
  Object.freeze({
    key: "plans",
    label: "详细计划自动开始",
    riskTag: "计划",
    desc: "Deep Research / Agentic 详细计划卡的「开始研究 / 确认计划」按钮；默认关闭，停下供你审阅确认一次后再自动跑完全程。",
  }),
]);

let activeModalRefs = null;

export function closeAutoApprovalModal(overlays = defaultOverlayManager) {
  if (activeModalRefs) {
    activeModalRefs.unsubscribe?.();
    activeModalRefs.backdrop?.remove?.();
    activeModalRefs.modal?.remove?.();
    activeModalRefs = null;
  }
  overlays?.unregister?.(AUTO_APPROVAL_MODAL_ID);
}

/**
 * Opens the Auto-Approval Policy & Category Settings modal (Gemini Luminous monochrome, overlayManager-managed).
 */
export function openAutoApprovalModal({
  store = defaultAppStore,
  api = defaultApiClient,
  overlays = defaultOverlayManager,
  doc = globalThis.document,
  toast = null,
} = {}) {
  if (!doc || typeof doc.createElement !== "function") return false;
  closeAutoApprovalModal(overlays);

  let currentConfig = normalizeAutoApprovalConfig(store?.getState?.()?.autoApproval);
  let lastConfirmedConfig = currentConfig;
  let saving = false;
  let statusMessage = "设置立即同步到当前账号，对后续所有对话、任务与插件生效。";
  let statusError = false;
  let saveSeq = 0;

  const backdrop = doc.createElement("div");
  backdrop.className = "gem-aa-backdrop";
  backdrop.setAttribute("data-overlay-backdrop", AUTO_APPROVAL_MODAL_ID);

  const modal = doc.createElement("div");
  modal.className = "gem-aa-modal";
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.setAttribute("aria-label", "自动同意与授权策略");
  modal.setAttribute("data-auto-approval-modal", "true");

  const hdr = doc.createElement("div");
  hdr.className = "gem-aa-hdr";

  const titleWrap = doc.createElement("div");
  const titleRow = doc.createElement("div");
  titleRow.className = "gem-aa-title-row";
  const titleEl = doc.createElement("h2");
  titleEl.className = "gem-aa-title";
  titleEl.textContent = "自动同意与授权策略";
  const modePillEl = doc.createElement("span");
  modePillEl.className = "gem-aa-mode-pill";
  modePillEl.setAttribute("data-aa-mode-badge", "true");
  titleRow.appendChild(titleEl);
  titleRow.appendChild(modePillEl);

  const subEl = doc.createElement("p");
  subEl.className = "gem-aa-sub";
  subEl.textContent = "按场景与风险等级精细控制 Gemini 运行时自动点击 Allow / 授权的范围，中途无需人工值守。";
  titleWrap.appendChild(titleRow);
  titleWrap.appendChild(subEl);

  const closeBtn = doc.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "gem-aa-close";
  closeBtn.setAttribute("aria-label", "关闭");
  closeBtn.setAttribute("data-aa-close", "true");
  closeBtn.innerHTML = Icons.close || "×";
  closeBtn.addEventListener("click", () => closeAutoApprovalModal(overlays));

  hdr.appendChild(titleWrap);
  hdr.appendChild(closeBtn);
  modal.appendChild(hdr);

  // Section 1: Preset Mode Cards
  const presetLabel = doc.createElement("div");
  presetLabel.className = "gem-aa-section-label";
  presetLabel.textContent = "快捷模式";
  modal.appendChild(presetLabel);

  const presetGrid = doc.createElement("div");
  presetGrid.className = "gem-aa-preset-grid";
  const presetButtons = new Map();

  for (const spec of AUTO_APPROVAL_PRESET_SPECS) {
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "gem-aa-preset-card";
    btn.setAttribute("data-aa-preset", spec.mode);
    btn.setAttribute("aria-pressed", "false");

    const top = doc.createElement("div");
    top.className = "gem-aa-preset-top";
    const nameEl = doc.createElement("span");
    nameEl.className = "gem-aa-preset-title";
    nameEl.textContent = spec.title;
    const tagEl = doc.createElement("span");
    tagEl.className = "gem-aa-preset-tag";
    tagEl.textContent = spec.badge;
    top.appendChild(nameEl);
    top.appendChild(tagEl);

    const descEl = doc.createElement("p");
    descEl.className = "gem-aa-preset-desc";
    descEl.textContent = spec.desc;

    btn.appendChild(top);
    btn.appendChild(descEl);
    btn.addEventListener("click", () => {
      const next = normalizeAutoApprovalConfig({
        mode: spec.mode,
        categories: { ...AUTO_APPROVAL_PRESETS[spec.mode] },
      });
      void persistConfig(next);
    });
    presetButtons.set(spec.mode, btn);
    presetGrid.appendChild(btn);
  }
  modal.appendChild(presetGrid);

  // Section 2: Granular Category Toggles
  const catLabel = doc.createElement("div");
  catLabel.className = "gem-aa-section-label";
  catLabel.textContent = "分类细粒度开关（可自由组合，切换后自动生效）";
  modal.appendChild(catLabel);

  const catList = doc.createElement("div");
  catList.className = "gem-aa-cat-list";
  const toggleInputs = new Map();

  for (const spec of AUTO_APPROVAL_CATEGORY_SPECS) {
    const row = doc.createElement("label");
    row.className = "gem-aa-cat-row";
    row.setAttribute("data-aa-category-row", spec.key);

    const info = doc.createElement("div");
    info.className = "gem-aa-cat-info";

    const head = doc.createElement("div");
    head.className = "gem-aa-cat-head";
    const nameSpan = doc.createElement("span");
    nameSpan.className = "gem-aa-cat-name";
    nameSpan.textContent = spec.label;
    const riskSpan = doc.createElement("span");
    riskSpan.className =
      spec.key === "externalSideEffects"
        ? "gem-aa-risk-tag gem-aa-risk-tag--high"
        : "gem-aa-risk-tag";
    riskSpan.textContent = spec.riskTag;
    head.appendChild(nameSpan);
    head.appendChild(riskSpan);

    const desc = doc.createElement("div");
    desc.className = "gem-aa-cat-desc";
    desc.textContent = spec.desc;

    info.appendChild(head);
    info.appendChild(desc);

    const switchWrap = doc.createElement("span");
    switchWrap.className = "gem-aa-switch";
    const input = doc.createElement("input");
    input.type = "checkbox";
    input.className = "gem-aa-switch-input";
    input.setAttribute("role", "switch");
    input.setAttribute("data-aa-category", spec.key);
    input.setAttribute("aria-label", spec.label);
    const slider = doc.createElement("span");
    slider.className = "gem-aa-switch-slider";
    switchWrap.appendChild(input);
    switchWrap.appendChild(slider);

    input.addEventListener("change", () => {
      const nextCats = { ...currentConfig.categories, [spec.key]: Boolean(input.checked) };
      const next = normalizeAutoApprovalConfig({ mode: "custom", categories: nextCats });
      void persistConfig(next);
    });

    row.appendChild(info);
    row.appendChild(switchWrap);
    toggleInputs.set(spec.key, input);
    catList.appendChild(row);
  }
  modal.appendChild(catList);

  // Section 3: Hard-Protected Invariants
  const guardNote = doc.createElement("div");
  guardNote.className = "gem-aa-guard-note";
  const guardIcon = doc.createElement("span");
  guardIcon.className = "gem-aa-guard-ico";
  guardIcon.innerHTML = Icons.shield || "";
  const guardText = doc.createElement("div");
  guardText.className = "gem-aa-guard-text";
  guardText.textContent =
    "安全底线（永不自动点击）：多选/填空澄清问卷、追问建议气泡、Google 登录墙与账号删除弹窗始终保持人工操作；同一卡片连续 3 次未响应自动熔断回退手动。";
  guardNote.appendChild(guardIcon);
  guardNote.appendChild(guardText);
  modal.appendChild(guardNote);

  // Footer
  const footer = doc.createElement("div");
  footer.className = "gem-aa-footer";
  const statusEl = doc.createElement("span");
  statusEl.className = "gem-aa-status";
  statusEl.setAttribute("data-aa-status", "true");

  const doneBtn = doc.createElement("button");
  doneBtn.type = "button";
  doneBtn.className = "gem-aa-done-btn";
  doneBtn.setAttribute("data-aa-done", "true");
  doneBtn.textContent = "完成";
  doneBtn.addEventListener("click", () => closeAutoApprovalModal(overlays));

  footer.appendChild(statusEl);
  footer.appendChild(doneBtn);
  modal.appendChild(footer);

  function syncUi() {
    modePillEl.textContent = formatAutoApprovalModeBadge(currentConfig);
    modePillEl.setAttribute("data-mode", currentConfig.mode);
    for (const [mode, btn] of presetButtons.entries()) {
      const active = currentConfig.mode === mode;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    }
    for (const key of AUTO_APPROVAL_CATEGORY_KEYS) {
      const inp = toggleInputs.get(key);
      if (inp) {
        inp.checked = Boolean(currentConfig.categories[key]);
      }
    }
    statusEl.textContent = saving ? "正在保存设置…" : statusMessage;
    statusEl.classList.toggle("is-error", Boolean(statusError));
  }

  async function persistConfig(nextConfig) {
    const seq = ++saveSeq;
    currentConfig = normalizeAutoApprovalConfig(nextConfig);
    saving = true;
    statusError = false;
    store?.setAutoApproval?.(currentConfig);
    syncUi();

    if (typeof api?.updateUserPreferences !== "function") {
      lastConfirmedConfig = currentConfig;
      saving = false;
      statusMessage = "已保存在本地。";
      syncUi();
      return;
    }

    try {
      const res = await api.updateUserPreferences({ autoApproval: currentConfig });
      if (seq !== saveSeq) return;
      const confirmed = normalizeAutoApprovalConfig(res?.preferences?.autoApproval ?? currentConfig);
      currentConfig = confirmed;
      lastConfirmedConfig = confirmed;
      store?.setAutoApproval?.(confirmed);
      saving = false;
      statusError = false;
      statusMessage = `已保存（${formatAutoApprovalModeBadge(confirmed)}）`;
      syncUi();
    } catch (err) {
      if (seq !== saveSeq) return;
      currentConfig = lastConfirmedConfig;
      store?.setAutoApproval?.(lastConfirmedConfig);
      saving = false;
      statusError = true;
      const role = store?.getState?.()?.role || "user";
      const msg = translateError(err, { role, context: "mutation" }).message || "保存自动同意设置失败，已回滚";
      statusMessage = msg;
      syncUi();
      if (typeof toast?.error === "function") {
        toast.error(msg);
      } else {
        overlays?.toast?.(msg, { type: "error" });
      }
    }
  }

  // Hydrate latest server preference quietly on open (if logged in)
  if (typeof api?.getUserPreferences === "function") {
    const openSeq = saveSeq;
    void api
      .getUserPreferences()
      .then((res) => {
        if (!activeModalRefs || openSeq !== saveSeq) return;
        if (res?.preferences?.autoApproval) {
          currentConfig = normalizeAutoApprovalConfig(res.preferences.autoApproval);
          lastConfirmedConfig = currentConfig;
          store?.setAutoApproval?.(currentConfig);
          syncUi();
        }
      })
      .catch(() => {});
  }

  const unsubscribe =
    typeof store?.subscribe === "function"
      ? store.subscribe(
          (st) => st.autoApproval,
          (nextVal) => {
            if (!saving && nextVal) {
              currentConfig = normalizeAutoApprovalConfig(nextVal);
              lastConfirmedConfig = currentConfig;
              syncUi();
            }
          }
        )
      : null;

  syncUi();

  (doc.body || doc.documentElement)?.appendChild?.(backdrop);
  (doc.body || doc.documentElement)?.appendChild?.(modal);

  activeModalRefs = { backdrop, modal, unsubscribe };
  overlays?.register?.({
    id: AUTO_APPROVAL_MODAL_ID,
    type: OVERLAY_TYPES.MODAL,
    closeOnEsc: true,
    closeOnBackdrop: false,
    backdropEl: backdrop,
    onClose: () => closeAutoApprovalModal(overlays),
  });

  return true;
}
