import test from "node:test";
import assert from "node:assert/strict";

import { createAppStore, COMPOSER_PREFS_STORAGE_KEY } from "../src/core/app-store.js";
import { createDraftStore } from "../src/core/draft-store.js";
import { createOverlayManager } from "../src/core/overlay-manager.js";
import { createApiClient } from "../src/core/api-client.js";
import { createComposer } from "../src/features/composer.js";
import { createTaskPanel } from "../src/features/task-panel.js";
import { createSidebar } from "../src/features/sidebar.js";
import {
  normalizeActionConfirmation,
  normalizeInteractiveCardsList,
  createInteractiveCardsStrip,
} from "../src/render/rich-cards.js";

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(String(k), String(v));
    },
    removeItem(k) {
      map.delete(String(k));
    },
    clear() {
      map.clear();
    },
  };
}

function createMinimalDom() {
  class FakeClassList {
    constructor(el) {
      this._el = el;
      this._set = new Set();
    }
    _syncFromString(str) {
      this._set = new Set(String(str || "").split(/\s+/).filter(Boolean));
    }
    _syncToEl() {
      this._el._className = [...this._set].join(" ");
    }
    add(...names) {
      for (const n of names) if (n) this._set.add(n);
      this._syncToEl();
    }
    remove(...names) {
      for (const n of names) this._set.delete(n);
      this._syncToEl();
    }
    toggle(name, force) {
      const next = force !== undefined ? Boolean(force) : !this._set.has(name);
      if (next) this._set.add(name);
      else this._set.delete(name);
      this._syncToEl();
      return next;
    }
    contains(name) {
      return this._set.has(name);
    }
  }

  class FakeEl {
    constructor(tag, doc) {
      this.tagName = String(tag || "div").toUpperCase();
      this.nodeType = 1;
      this.ownerDocument = doc;
      this.children = [];
      this.childNodes = this.children;
      this.parentNode = null;
      this.attributes = new Map();
      this.dataset = {};
      this.style = { setProperty() {}, removeProperty() {} };
      this.listeners = new Map();
      this._className = "";
      this.classList = new FakeClassList(this);
      this._textContent = "";
      this._innerHTML = "";
      this.value = "";
      this.disabled = false;
      this.hidden = false;
      this.scrollTop = 0;
      this.scrollHeight = 36;
      this.selectionStart = 0;
      this.selectionEnd = 0;
    }
    get className() {
      return this._className;
    }
    set className(val) {
      this._className = String(val || "");
      this.classList._syncFromString(this._className);
    }
    get textContent() {
      if (this.children.length > 0 && !this._textContent) {
        return this.children.map((c) => c.textContent).join("");
      }
      return this._textContent;
    }
    set textContent(val) {
      this._textContent = String(val ?? "");
      this.children = [];
      this.childNodes = this.children;
    }
    get innerHTML() {
      return this._innerHTML;
    }
    set innerHTML(val) {
      this._innerHTML = String(val ?? "");
      if (val === "") {
        this.children = [];
        this.childNodes = this.children;
      }
    }
    appendChild(child) {
      if (!child) return child;
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
    setAttribute(k, v) {
      this.attributes.set(String(k), String(v));
      if (k === "class") this.className = String(v);
    }
    getAttribute(k) {
      return this.attributes.has(String(k)) ? this.attributes.get(String(k)) : null;
    }
    removeAttribute(k) {
      this.attributes.delete(String(k));
    }
    hasAttribute(k) {
      return this.attributes.has(String(k));
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatchEvent(ev) {
      const event = typeof ev === "string" ? { type: ev } : ev;
      event.target = event.target || this;
      event.currentTarget = this;
      event.preventDefault = event.preventDefault || (() => {});
      event.stopPropagation = event.stopPropagation || (() => {});
      for (const fn of [...(this.listeners.get(event.type) || [])]) {
        fn(event);
      }
      return true;
    }
    click() {
      if (this.disabled) return;
      this.dispatchEvent({ type: "click" });
    }
    focus() {
      this.ownerDocument.activeElement = this;
    }
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 320, height: 40, right: 320, bottom: 40 };
    }
    matches(sel) {
      const s = String(sel || "").trim();
      if (s.startsWith(".")) return this.classList.contains(s.slice(1));
      const attrEq = s.match(/^\[([a-zA-Z0-9_-]+)=["']?([^"'\]]+)["']?\]$/);
      if (attrEq) return this.getAttribute(attrEq[1]) === attrEq[2];
      const attrHas = s.match(/^\[([a-zA-Z0-9_-]+)\]$/);
      if (attrHas) return this.hasAttribute(attrHas[1]);
      return this.tagName.toLowerCase() === s.toLowerCase();
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const c of node.children || []) {
          if (c.matches?.(sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    contains(target) {
      if (target === this) return true;
      for (const c of this.children) {
        if (c.contains?.(target)) return true;
      }
      return false;
    }
  }

  const doc = {
    activeElement: null,
    documentElement: null,
    body: null,
    createElement(tag) {
      return new FakeEl(tag, doc);
    },
    createTextNode(txt) {
      const el = new FakeEl("#text", doc);
      el.nodeType = 3;
      el._textContent = String(txt ?? "");
      return el;
    },
    addEventListener() {},
    removeEventListener() {},
  };
  doc.documentElement = new FakeEl("html", doc);
  doc.body = new FakeEl("body", doc);
  doc.documentElement.appendChild(doc.body);

  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  };

  return { doc, win };
}

test("Bug #1: appStore 持久化 mode/model 与会话级模型映射，刷新后不回落 Hydrogen", () => {
  const { doc, win } = createMinimalDom();
  const storage = createMemoryStorage();

  const store1 = createAppStore({
    doc,
    win,
    themeStorage: storage,
    initialState: { user: { id: "u1", role: "user" } },
  });
  store1.setMode("task");
  store1.setModel("neon");
  store1.recordConversationPrefs("conv-neon-1", { mode: "task", model: "neon" });
  assert.ok(storage.getItem(COMPOSER_PREFS_STORAGE_KEY), "mode/model 偏好必须持久化");
  store1.destroy();

  // 模拟 F5 刷新后重建 appStore
  const store2 = createAppStore({
    doc,
    win,
    themeStorage: storage,
    initialState: { user: { id: "u1", role: "user" } },
  });
  assert.equal(store2.getState().mode, "task");
  assert.equal(store2.getState().model, "neon");
  assert.deepEqual(store2.getConversationPrefs("conv-neon-1"), { mode: "task", model: "neon" });

  // 验证当模型列表为 3 项 Task 列表（无 auto）且当前值为 "auto" 时，Composer 默认命中 Neon 而非 Hydrogen
  const drafts = createDraftStore({ storage: createMemoryStorage() });
  const overlays = createOverlayManager({ doc, win, autoAttach: false });
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  store2.setMode("chat");
  store2.setModel("auto");
  store2.setModels([
    { id: "hydrogen", label: "Hydrogen", triggerLabel: "Hydrogen" },
    { id: "neon", label: "Neon", triggerLabel: "Neon" },
    { id: "carbon", label: "Carbon", triggerLabel: "Carbon" },
  ]);

  const composer = createComposer({
    container,
    store: store2,
    drafts,
    overlays,
    api: { stopGeneration: async () => ({ ok: true }) },
    doc,
    win,
  });
  assert.equal(composer.getState().modelMeta.id, "neon", "无 auto 项时不得误回退为 Hydrogen");

  // 切换到 Task 模式自动清空 Chat 专用工具
  store2.toggleTool("deep_research");
  assert.deepEqual(store2.getState().tools, ["deep_research"]);
  composer.setMode("task");
  assert.deepEqual(store2.getState().tools, []);

  composer.destroy();
  overlays.destroy();
  store2.destroy();
});

test("Bug #2: 2-arg updateStreamPhase 与停止后 TaskPanel 实时同步 paused 且不重复调 /chat/stop", async () => {
  const { doc, win } = createMinimalDom();
  const store = createAppStore({
    doc,
    win,
    themeStorage: createMemoryStorage(),
    initialState: { user: { id: "u2", role: "user" }, cid: "conv-stop-1" },
  });
  const overlays = createOverlayManager({ doc, win, autoAttach: false });

  // 2-arg updateStreamPhase 兼容验证
  store.beginStream({ userId: "u2", cid: "conv-stop-1", requestId: "req-1", phase: "connecting" });
  const ok2Arg = store.updateStreamPhase("streaming", "正在执行任务…");
  assert.equal(ok2Arg, true);
  assert.equal(store.getState().activeStream.phase, "streaming");
  assert.equal(store.getState().activeStream.statusText, "正在执行任务…");

  // TaskPanel 订阅 store.taskPanelState.paused：外部停止生成时无需 F5 立即显示已暂停
  const taskHost = doc.createElement("div");
  doc.body.appendChild(taskHost);
  const taskPanel = createTaskPanel({
    container: taskHost,
    store,
    overlays,
    api: {
      openTaskStream(_cid, opts) {
        opts.onStatus?.("open", {});
        return { abort() {}, done: Promise.resolve() };
      },
      releaseTask: async () => ({ ok: true }),
      stopGeneration: async () => ({ ok: true }),
    },
    doc,
    win,
  });
  taskPanel.open({ cid: "conv-stop-1" });
  assert.equal(taskPanel.getState().paused, false);
  store.setTaskPaused(true);
  assert.equal(taskPanel.getState().paused, true);

  // Composer stopGeneration 若 onStop 成功则不重复触发第二次 api.stopGeneration
  let apiStopCalls = 0;
  let onStopCalls = 0;
  const composerHost = doc.createElement("div");
  doc.body.appendChild(composerHost);
  const composer = createComposer({
    container: composerHost,
    store,
    drafts: createDraftStore({ storage: createMemoryStorage() }),
    overlays,
    api: {
      stopGeneration: async () => {
        apiStopCalls += 1;
        return { ok: true };
      },
    },
    onStop: async () => {
      onStopCalls += 1;
    },
    doc,
    win,
  });
  await composer.stopGeneration();
  assert.equal(onStopCalls, 1);
  assert.equal(apiStopCalls, 0, "onStop 已处理时不应重复发送第二次 /chat/stop");

  composer.destroy();
  taskPanel.destroy();
  overlays.destroy();
  store.destroy();
});

test("Bug #4: actionConfirmation 字段兼容与通用交互卡片（Google Drive 授权）透传渲染", async () => {
  const { doc } = createMinimalDom();

  // 后端真实字段名（title / warningText / disclaimerText / risksLabel / resolved）不得被丢弃
  const norm = normalizeActionConfirmation({
    title: "Confirm before proceeding",
    warningText: "Will connect Google Drive",
    disclaimerText: "You can change this in Settings",
    risksLabel: "Security notice",
    status: "pending",
    buttons: [
      { id: "cancel", label: "Cancel", kind: "cancel" },
      { id: "confirm", label: "Continue", kind: "confirm" },
    ],
  });
  assert.ok(norm, "normalizeActionConfirmation 不得返回 null");
  assert.equal(norm.heading, "Confirm before proceeding");
  assert.equal(norm.warning, "Will connect Google Drive");
  assert.equal(norm.footnote, "You can change this in Settings");

  const resolvedNorm = normalizeActionConfirmation({
    title: "Confirmed",
    status: "resolved",
  });
  assert.equal(resolvedNorm.status, "resolved");

  // 通用 Google Drive 权限卡片透传与按钮点击回调
  const cards = normalizeInteractiveCardsList([
    {
      cardId: "card_drive_0",
      kind: "permission",
      status: "pending",
      title: "Google Drive",
      body: "Get personalized help and insights, and ask for info from your Gmail, Docs, Drive, and other Workspace apps.",
      links: [{ label: "Learn more", url: "https://support.google.com/gemini" }],
      actions: [
        { actionId: "act_0", index: 0, label: "No thanks", variant: "secondary", role: "dismiss", disabled: false },
        { actionId: "act_1", index: 1, label: "Connect", variant: "primary", role: "confirm", disabled: false },
      ],
    },
  ]);
  assert.equal(cards.length, 1);

  const clicked = [];
  const strip = createInteractiveCardsStrip({
    cards,
    doc,
    onTriggerAction: async (payload) => {
      clicked.push(payload);
    },
  });
  assert.ok(strip?.element);
  const btns = strip.element.querySelectorAll(".gem-interactive-card-btn");
  assert.equal(btns.length, 2);
  assert.equal(btns[0].textContent, "No thanks");
  assert.equal(btns[1].textContent, "Connect");
  btns[1].click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(clicked.length, 1);
  assert.deepEqual(clicked[0], {
    cardId: "card_drive_0",
    cardTitle: "Google Drive",
    actionIndex: 1,
    actionLabel: "Connect",
    inputValues: null,
  });
  strip.destroy();
});

test("Bug #5: 侧边栏无关状态更新不重建列表 DOM，__pending__ 点击安全忽略，listConversations 透传 force=1", async () => {
  const { doc, win } = createMinimalDom();
  const store = createAppStore({
    doc,
    win,
    themeStorage: createMemoryStorage(),
    initialState: {
      user: { id: "u5", username: "tester", role: "user" },
      cid: "c1",
      conversations: [
        { cid: "__pending__", title: "新对话...", isGenerating: true },
        { cid: "c1", title: "会话一" },
        { cid: "c2", title: "会话二" },
      ],
    },
  });
  const overlays = createOverlayManager({ doc, win, autoAttach: false });
  const host = doc.createElement("div");
  doc.body.appendChild(host);

  const selectedCids = [];
  const sidebar = createSidebar({
    container: host,
    store,
    drafts: createDraftStore({ storage: createMemoryStorage() }),
    overlays,
    api: { listConversations: async () => ({ items: [], pinnedItems: [], hasMore: false }) },
    autoLoad: false,
    doc,
    win,
    onSelectConversation: ({ cid }) => {
      selectedCids.push(cid);
    },
  });
  await sidebar.mount(host);

  const rowBefore = host.querySelector('[data-cid="c2"]');
  assert.ok(rowBefore, "应渲染 c2 会话行");

  // 触发大量与侧边栏无关的 store 变更（流式正文、模型、状态等），DOM 节点引用必须保持不变
  store.setModel("neon");
  store.setActiveTurns([{ turnIndex: 0, role: "user", markdown: "hi" }]);
  store.setSlotStatus({ ready: true });
  const rowAfter = host.querySelector('[data-cid="c2"]');
  assert.equal(rowAfter, rowBefore, "无关 store 更新绝不可销毁重建侧边栏 DOM 行");

  // 点击 __pending__ 不得篡改 cid 或触发 onSelectConversation
  await sidebar.selectConversation("__pending__");
  assert.equal(store.getState().cid, "c1");
  assert.equal(selectedCids.length, 0);

  // 验证 apiClient.listConversations({ force: true }) 正确透传 force=1
  const requestedUrls = [];
  const api = createApiClient({
    fetchImpl: async (url) => {
      requestedUrls.push(String(url));
      return new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  await api.listConversations({ force: true, limit: 20 });
  assert.ok(requestedUrls[0].includes("force=1"), `Expected force=1 in ${requestedUrls[0]}`);

  sidebar.destroy();
  overlays.destroy();
  store.destroy();
});
