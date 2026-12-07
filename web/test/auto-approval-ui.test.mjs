import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAppStore,
  AUTO_APPROVAL_STORAGE_KEY,
  formatAutoApprovalModeBadge,
  normalizeAutoApprovalConfig,
} from "../src/core/app-store.js";
import { createOverlayManager, OVERLAY_TYPES } from "../src/core/overlay-manager.js";
import {
  AUTO_APPROVAL_MODAL_ID,
  openAutoApprovalModal,
  closeAutoApprovalModal,
} from "../src/features/auto-approval-modal.js";
import { createSidebar } from "../src/features/sidebar.js";
import { applyTurnSseDelta, createTurnRenderer } from "../src/render/turn-renderer.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_SRC_DIR = path.resolve(__dirname, "../src");

function createFakeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(String(k), String(v)),
    removeItem: (k) => map.delete(String(k)),
  };
}

function createFakeDom() {
  class FakeClassList {
    constructor(el) {
      this.el = el;
    }
    _tokens() {
      return new Set(String(this.el.className || "").split(/\s+/).filter(Boolean));
    }
    _save(set) {
      this.el.className = Array.from(set).join(" ");
    }
    add(...cls) {
      const s = this._tokens();
      cls.forEach((c) => s.add(c));
      this._save(s);
    }
    remove(...cls) {
      const s = this._tokens();
      cls.forEach((c) => s.delete(c));
      this._save(s);
    }
    toggle(c, force) {
      const s = this._tokens();
      const next = force !== undefined ? Boolean(force) : !s.has(c);
      if (next) s.add(c);
      else s.delete(c);
      this._save(s);
      return next;
    }
    contains(c) {
      return this._tokens().has(c);
    }
  }

  class FakeEl {
    constructor(tag) {
      this.tagName = String(tag || "div").toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.attributes = new Map();
      this.listeners = new Map();
      this.style = {};
      this.className = "";
      this.classList = new FakeClassList(this);
      this._text = "";
      this.value = "";
      this.checked = false;
      this.disabled = false;
      this.hidden = false;
      this.type = "";
    }
    set textContent(v) {
      this._text = String(v ?? "");
      this.children = [];
    }
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this._text + this.children.map((c) => c.textContent).join("");
    }
    set innerHTML(v) {
      this._text = String(v ?? "");
      this.children = [];
    }
    get innerHTML() {
      return this._text;
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
    }
    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    removeAttribute(k) {
      this.attributes.delete(k);
    }
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    replaceChildren(...nodes) {
      this.children = [];
      for (const n of nodes) this.appendChild(n);
    }
    remove() {
      if (this.parentNode) {
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
      }
    }
    addEventListener(ev, fn) {
      if (!this.listeners.has(ev)) this.listeners.set(ev, []);
      this.listeners.get(ev).push(fn);
    }
    removeEventListener(ev, fn) {
      const list = this.listeners.get(ev);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
    dispatch(ev) {
      const fns = this.listeners.get(ev) || [];
      for (const fn of fns) fn({ target: this, currentTarget: this, stopPropagation() {}, preventDefault() {} });
    }
    click() {
      this.dispatch("click");
    }
    findAll(pred) {
      const out = [];
      const walk = (n) => {
        if (pred(n)) out.push(n);
        for (const c of n.children) walk(c);
      };
      walk(this);
      return out;
    }
    querySelector(sel) {
      return this.findAll((el) => {
        const attrMatch = sel.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
        if (attrMatch) {
          const val = el.getAttribute(attrMatch[1]);
          return attrMatch[2] === undefined ? val !== null : val === attrMatch[2];
        }
        if (sel.startsWith(".")) return el.classList.contains(sel.slice(1));
        return el.tagName.toLowerCase() === sel.toLowerCase();
      })[0] || null;
    }
    contains(target) {
      if (this === target) return true;
      return this.children.some((c) => c.contains(target));
    }
  }

  const body = new FakeEl("body");
  return {
    body,
    documentElement: body,
    createElement: (tag) => new FakeEl(tag),
    createTextNode: (txt) => {
      const el = new FakeEl("#text");
      el._text = String(txt ?? "");
      return el;
    },
    addEventListener() {},
    removeEventListener() {},
  };
}

test("appStore persists autoApproval policy to storage and derives badges accurately", () => {
  const storage = createFakeStorage();
  const doc = createFakeDom();
  const store = createAppStore({ doc, themeStorage: storage });

  assert.equal(store.getState().autoApproval.mode, "standard");
  assert.equal(formatAutoApprovalModeBadge(store.getState().autoApproval), "智能自动");

  store.setAutoApproval("local_only");
  assert.equal(store.getState().autoApproval.mode, "local_only");
  assert.equal(formatAutoApprovalModeBadge(store.getState().autoApproval), "仅本机");
  const savedRaw = JSON.parse(storage.getItem(AUTO_APPROVAL_STORAGE_KEY));
  assert.equal(savedRaw.mode, "local_only");

  // Re-initializing a fresh store hydrates saved policy
  const store2 = createAppStore({ doc, themeStorage: storage });
  assert.equal(store2.getState().autoApproval.mode, "local_only");
  assert.equal(store2.getState().autoApproval.categories.localBridge, true);
  assert.equal(store2.getState().autoApproval.categories.plugins, false);

  const custom = normalizeAutoApprovalConfig({
    mode: "custom",
    categories: { localBridge: true, vmCommands: false, plugins: true, browserActuation: false, externalSideEffects: false, plans: false },
  });
  assert.equal(custom.mode, "custom");
  assert.equal(formatAutoApprovalModeBadge(custom), "自定义 (2/6)");

  // Logout via clearSession() MUST clear stored autoApproval and reset back to default (prevent cross-user leakage!)
  store2.setAutoApproval("all");
  assert.equal(store2.getState().autoApproval.mode, "all");
  store2.clearSession();
  assert.equal(store2.getState().autoApproval.mode, "standard");
  assert.equal(storage.getItem(AUTO_APPROVAL_STORAGE_KEY), null);
});

test("Sidebar Settings menu renders Auto-Approval entry on both Web and Desktop with live mode badge", () => {
  for (const isDesktop of [false, true]) {
    const doc = createFakeDom();
    const win = {
      innerWidth: 1280,
      innerHeight: 800,
      ...(isDesktop ? { __GEMINI_DESKTOP_BRIDGE__: { version: "1.5.3" } } : {}),
    };
    const store = createAppStore({
      doc,
      win,
      themeStorage: createFakeStorage(),
      initialState: { user: { id: "u1", username: "test", role: "user" }, autoApproval: "local_only" },
    });
    const overlays = createOverlayManager({ doc, win });
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const sidebar = createSidebar({
      container,
      store,
      overlays,
      doc,
      win,
      api: { listConversations: async () => ({ items: [], pinnedItems: [], hasMore: false }) },
    });
    sidebar.mount();
    const settingsBtn = container.findAll((el) => el.getAttribute("data-sidebar-action") === "settings-menu")[0];
    assert.ok(settingsBtn);
    settingsBtn.click();

    const aaItem = doc.body.findAll((el) => el.getAttribute("data-sidebar-action") === "auto-approval-settings")[0];
    assert.ok(aaItem, `Settings menu MUST show Auto-Approval entry (isDesktop=${isDesktop})`);
    assert.match(aaItem.textContent, /自动同意设置/);
    assert.match(aaItem.textContent, /仅本机/);

    // Clicking the menu entry MUST actually open the modal cleanly (regression guard against undefined scope vars)
    aaItem.click();
    const openedModal = doc.body.querySelector('[data-auto-approval-modal="true"]');
    assert.ok(openedModal, `Clicking Auto-Approval menu entry MUST open modal (isDesktop=${isDesktop})`);
    closeAutoApprovalModal(overlays);

    sidebar.destroy();
    overlays.destroy();
  }
});

test("Auto-Approval Settings modal respects Bug #7 (closeOnBackdrop: false), persists presets & category toggles, and rolls back on failure", async () => {
  const doc = createFakeDom();
  const win = { innerWidth: 1280, innerHeight: 800 };
  const store = createAppStore({ doc, win, themeStorage: createFakeStorage() });
  const overlays = createOverlayManager({ doc, win });
  const savedPayloads = [];
  let shouldFail = false;
  const toasts = [];

  const api = {
    getUserPreferences: async () => ({ ok: true, preferences: { autoApproval: store.getState().autoApproval } }),
    updateUserPreferences: async (payload) => {
      savedPayloads.push(payload);
      if (shouldFail) {
        const err = new Error("server error");
        err.status = 500;
        throw err;
      }
      return { ok: true, preferences: { autoApproval: payload.autoApproval } };
    },
  };

  openAutoApprovalModal({
    store,
    api,
    overlays,
    doc,
    toast: { error: (m) => toasts.push(m) },
  });

  // Registered in overlayManager as MODAL with closeOnBackdrop: false
  const top = overlays.getTop();
  assert.equal(top.id, AUTO_APPROVAL_MODAL_ID);
  assert.equal(top.type, OVERLAY_TYPES.MODAL);
  assert.equal(top.closeOnEsc, true);
  assert.equal(top.closeOnBackdrop, false);

  const modal = doc.body.querySelector('[data-auto-approval-modal="true"]');
  assert.ok(modal);

  // 1. Click "仅本机操控与命令" preset
  const localBtn = modal.querySelector('[data-aa-preset="local_only"]');
  assert.ok(localBtn);
  localBtn.click();
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(store.getState().autoApproval.mode, "local_only");
  assert.equal(savedPayloads.length, 1);
  assert.equal(savedPayloads[0].autoApproval.categories.localBridge, true);
  assert.equal(savedPayloads[0].autoApproval.categories.plugins, false);

  // 2. Toggle individual `plugins` switch -> transitions to `custom`
  const pluginSwitch = modal.querySelector('[data-aa-category="plugins"]');
  assert.ok(pluginSwitch);
  assert.equal(pluginSwitch.checked, false);
  pluginSwitch.checked = true;
  pluginSwitch.dispatch("change");
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(store.getState().autoApproval.mode, "custom");
  assert.equal(store.getState().autoApproval.categories.plugins, true);

  // 3. Rapid overlapping failed API saves roll back to last SERVER-CONFIRMED state (not intermediate unsaved optimistic toggle!)
  shouldFail = true;
  const allBtn = modal.querySelector('[data-aa-preset="all"]');
  const offBtn = modal.querySelector('[data-aa-preset="off"]');
  allBtn.click();
  offBtn.click();
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(store.getState().autoApproval.mode, "custom", "Overlapping failed saves MUST roll back to last server-confirmed state");
  assert.equal(store.getState().autoApproval.categories.externalSideEffects, false);
  assert.equal(store.getState().autoApproval.categories.plugins, true);
  assert.equal(toasts.length, 1);

  // 4. Close via explicit close button
  modal.querySelector('[data-aa-close="true"]').click();
  assert.equal(overlays.has(AUTO_APPROVAL_MODAL_ID), false);
  closeAutoApprovalModal(overlays);
  overlays.destroy();
});

test("turn-renderer handles SSE auto_approved event, clears stale waiting state, and renders collapsible audit strip", () => {
  const baseTurn = {
    turnIndex: 1,
    role: "model",
    markdown: "正在执行…",
    actionConfirmation: { status: "pending", title: "Run Command", command: "ffmpeg -i a.png b.mp4" },
    waitingForUser: { active: true, message: "Waiting for your input" },
    isStreaming: true,
  };

  const afterAuto = applyTurnSseDelta(baseTurn, "auto_approved", {
    id: "aa_1",
    index: 1,
    targetType: "action_confirmation",
    category: "vmCommands",
    categoryLabel: "终端命令与脚本执行",
    shortLabel: "终端命令",
    riskTag: "命令",
    title: "Run Command",
    actionLabel: "Allow",
    commandPreview: "ffmpeg -i a.png b.mp4",
    timestamp: Date.now(),
  });

  assert.equal(afterAuto.actionConfirmation.status, "allowed");
  assert.equal(afterAuto.waitingForUser, null);
  assert.equal(afterAuto.autoApprovals.length, 1);

  const afterDone = applyTurnSseDelta(afterAuto, "done", {
    stopped: false,
    turn: { role: "model", markdown: "视频合成完成！" },
  });
  assert.equal(afterDone.autoApprovals.length, 1, "done MUST preserve accumulated autoApprovals");

  // Render into fake DOM and assert audit strip exists
  const doc = createFakeDom();
  const container = doc.createElement("div");
  const renderer = createTurnRenderer({
    container,
    doc,
    api: {},
    store: createAppStore({ doc, themeStorage: createFakeStorage() }),
    overlays: createOverlayManager({ doc, win: {} }),
  });
  renderer.setTurns([
    { turnIndex: 0, role: "user", markdown: "制作视频" },
    afterDone,
  ]);
  const strip = container.findAll((el) => el.getAttribute("data-auto-approval-strip") === "true")[0];
  assert.ok(strip, "Turn renderer MUST display collapsible auto-approval audit strip");
  assert.match(strip.textContent, /已自动同意 1 项操作/);
  assert.match(strip.textContent, /Run Command/);

  // Interactive card & research plan auto_approved SSE transitions pending states cleanly
  const pluginPendingTurn = {
    turnIndex: 1,
    role: "model",
    markdown: "",
    interactiveCards: [
      {
        cardId: "c1",
        sourceTag: "extension-opt-in",
        kind: "permission",
        status: "pending",
        title: "Connect Google Drive",
        actions: [{ index: 0, label: "Connect", role: "confirm" }],
      },
    ],
    deepResearchPlan: { status: "pending_approval", title: "分镜计划", steps: ["S1"] },
    waitingForUser: { active: true, message: "Waiting for your input" },
  };
  const afterPluginAuto = applyTurnSseDelta(pluginPendingTurn, "auto_approved", {
    id: "aa_p1",
    index: 1,
    targetType: "interactive_card",
    sourceTag: "extension-opt-in",
    category: "plugins",
    title: "Connect Google Drive",
    actionLabel: "Connect",
  });
  assert.equal(afterPluginAuto.interactiveCards[0].status, "resolved");
  assert.equal(afterPluginAuto.interactiveCards[0].selectedLabel, "Connect");
  assert.equal(afterPluginAuto.waitingForUser, null);

  const afterPlanAuto = applyTurnSseDelta(afterPluginAuto, "auto_approved", {
    id: "aa_p2",
    index: 2,
    targetType: "research_plan",
    sourceTag: "deep-research-plan",
    category: "plans",
    title: "分镜计划",
    actionLabel: "Start research",
  });
  assert.equal(afterPlanAuto.deepResearchPlan.status, "running");

  renderer.destroy();
});

test("auto-approval-modal.js passes static compliance (zero TODO/FIXME, zero native dialog, zero global Esc, modal z-index below toast)", () => {
  const code = fs.readFileSync(path.join(WEB_SRC_DIR, "features/auto-approval-modal.js"), "utf8");
  assert.doesNotMatch(code, /\b(?:TODO|FIXME|XXX|HACK)\b/);
  assert.doesNotMatch(code, /\b(?:alert|confirm|prompt)\s*\(/);
  assert.doesNotMatch(code, /beforeunload/);
  assert.doesNotMatch(code, /addEventListener\s*\(\s*["']keydown["']/);

  const styles = fs.readFileSync(path.join(WEB_SRC_DIR, "styles.css"), "utf8");
  const toastZ = Number(styles.match(/\.gem-toast\s*\{[^}]*z-index:\s*(\d+)/)?.[1] || 0);
  const aaBackdropZ = Number(styles.match(/\.gem-aa-backdrop\s*\{[^}]*z-index:\s*(\d+)/)?.[1] || 9999);
  const aaModalZ = Number(styles.match(/\.gem-aa-modal\s*\{[^}]*z-index:\s*(\d+)/)?.[1] || 9999);
  assert.ok(toastZ > 0 && aaBackdropZ < toastZ && aaModalZ < toastZ, "Auto-approval modal z-index MUST sit below .gem-toast so error toasts stay visible");
});
