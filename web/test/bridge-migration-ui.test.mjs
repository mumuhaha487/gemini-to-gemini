import test from "node:test";
import assert from "node:assert/strict";
import { createAppStore } from "../src/core/app-store.js";
import { createOverlayManager } from "../src/core/overlay-manager.js";
import {
  BRIDGE_TOKEN_MODAL_OVERLAY_ID,
  ROUTE_META_POPOVER_OVERLAY_ID,
  createBridgeSettingsView,
  createRouteBadgeController,
  formatRouteBadgeLabel,
} from "../src/features/bridge-settings.js";
import { createSidebar, isDesktopAppBridgeAvailable } from "../src/features/sidebar.js";

function createFakeDom() {
  class FakeEl {
    constructor(tag) {
      this.tagName = String(tag || "div").toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.attributes = new Map();
      this.listeners = new Map();
      this.style = {};
      this.className = "";
      this._text = "";
      this.value = "";
      this.disabled = false;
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
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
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
    click() {
      const fns = this.listeners.get("click") || [];
      for (const fn of fns) fn({ target: this, currentTarget: this, stopPropagation() {}, preventDefault() {} });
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
  }
  const body = new FakeEl("body");
  return {
    body,
    documentElement: body,
    createElement: (tag) => new FakeEl(tag),
  };
}

test("Route Badge formats concise label and clicking opens overlayManager migration chain popover", () => {
  const doc = createFakeDom();
  const copied = [];
  const win = {
    innerWidth: 1280,
    navigator: {
      clipboard: {
        writeText: async (txt) => {
          copied.push(txt);
        },
      },
    },
  };
  const overlays = createOverlayManager({ doc, win });
  const ctrl = createRouteBadgeController({ overlays, doc, win });

  const meta = {
    localConvId: "1",
    activeSlotId: "slot_b",
    activeSlotName: "槽位 B",
    upstreamConvId: "11",
    migrationGen: 1,
    badgeLabel: "槽位 B · 官网 ID: 11（已接续 1 次）",
    chainText: "槽位 A:#1 → 槽位 B:#11",
    migrationChain: [
      { gen: 0, slotId: "slot_a", slotName: "槽位 A", upstreamConvId: "1" },
      { gen: 1, slotId: "slot_b", slotName: "槽位 B", upstreamConvId: "11" },
    ],
  };

  assert.equal(formatRouteBadgeLabel(meta), "槽位 B · 官网 ID: 11（已接续 1 次）");

  ctrl.toggle(meta);
  assert.equal(ctrl.isOpen(), true);
  assert.equal(overlays.has(ROUTE_META_POPOVER_OVERLAY_ID), true);

  const pop = doc.body.findAll((el) => el.getAttribute("data-route-popover") === "true")[0];
  assert.ok(pop);
  assert.ok(pop.textContent.includes("槽位 A:#1"));
  assert.ok(pop.textContent.includes("槽位 B:#11"));

  // Close via overlayManager (LIFO ESC behavior)
  overlays.closeTop();
  assert.equal(ctrl.isOpen(), false);
  assert.equal(overlays.has(ROUTE_META_POPOVER_OVERLAY_ID), false);
});

test("Bridge Settings UI toggles full_unrestricted/any_caller, shows One-Time Permanent Token Modal with BOTH copy buttons, and displays mask ONLY in list", async () => {
  const doc = createFakeDom();
  const copied = [];
  const win = {
    innerWidth: 1280,
    navigator: {
      clipboard: {
        writeText: async (txt) => {
          copied.push(txt);
        },
      },
    },
  };
  const store = createAppStore();
  const overlays = createOverlayManager({ doc, win });

  const hostState = {
    hostId: "host_win1",
    deviceName: "WIN-DEV-01",
    osVersion: "Windows 11",
    workspaceDir: "D:\\work",
    permissionMode: "workspace_standard",
    accessScope: "owner_only",
    transportMode: "http_poll",
    paused: false,
    online: true,
    lastSeenAt: Date.now(),
  };
  const tokens = [];

  const api = {
    listBridgeHosts: async () => ({ ok: true, hosts: [{ ...hostState }] }),
    listBridgeTokens: async () => ({ ok: true, tokens: [...tokens] }),
    listBridgeAuditLogs: async () => ({ ok: true, logs: [] }),
    updateBridgeHost: async (_id, patch) => {
      Object.assign(hostState, patch);
      return { ok: true, host: { ...hostState } };
    },
    createBridgeToken: async (_id, body) => {
      const plaintext = `g2g_perm_a1b2c3d4secretplaintext9999`;
      const masked = `g2g_perm_a1b2...9999`;
      const row = {
        tokenId: "tok_a1b2c3d4",
        tokenType: body.tokenType,
        label: body.label || "主工作机永久令牌",
        tokenMask: masked,
        active: true,
        revoked: false,
        expired: false,
      };
      tokens.unshift(row);
      return {
        ok: true,
        token: row,
        plaintextToken: plaintext,
        initPrompt: `[LOCAL_BRIDGE_INIT]\nBridge Token: ${plaintext}`,
      };
    },
    revokeBridgeToken: async (tid) => {
      const idx = tokens.findIndex((x) => x.tokenId === tid);
      if (idx >= 0) tokens.splice(idx, 1);
      return { ok: true, tokenId: tid, deleted: true };
    },
  };

  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const view = createBridgeSettingsView({ store, overlays, api, doc, win });
  await view.mount(container);

  // 1. Toggle full_unrestricted -> updates host & renders warning callout
  const fullBtn = container.findAll((el) => el.getAttribute("data-permission-mode") === "full_unrestricted")[0];
  assert.ok(fullBtn);
  fullBtn.click();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(hostState.permissionMode, "full_unrestricted");
  assert.ok(container.textContent.includes("当前已开启全权限免审批"));

  // 2. Toggle any_caller -> updates host & renders warning callout
  const anyBtn = container.findAll((el) => el.getAttribute("data-access-scope") === "any_caller")[0];
  assert.ok(anyBtn);
  anyBtn.click();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(hostState.accessScope, "any_caller");
  assert.ok(container.textContent.includes("当前已放开跨账号凭令牌访问"));

  // 3. Select Permanent preset & create Permanent Token -> opens One-Time Plaintext Modal with BOTH copy buttons!
  const permPresetBtn = container.findAll((el) => el.getAttribute("data-token-preset") === "perm")[0];
  assert.ok(permPresetBtn);
  permPresetBtn.click();
  const createPermBtn = container.findAll((el) => el.getAttribute("data-action") === "create-perm-token")[0];
  assert.ok(createPermBtn);
  createPermBtn.click();
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(overlays.has(BRIDGE_TOKEN_MODAL_OVERLAY_ID), true);
  const modal = doc.body.findAll((el) => el.getAttribute("data-bridge-modal") === BRIDGE_TOKEN_MODAL_OVERLAY_ID)[0];
  assert.ok(modal);
  assert.ok(modal.textContent.includes("关闭后无法再次查看明文或重新生成含此令牌的提示词"));
  assert.ok(modal.textContent.includes("g2g_perm_a1b2c3d4secretplaintext9999"));

  const copyTokBtn = modal.findAll((el) => el.getAttribute("data-action") === "copy-plaintext-token")[0];
  const copyPromptBtn = modal.findAll((el) => el.getAttribute("data-action") === "copy-full-init-prompt")[0];
  assert.ok(copyTokBtn && copyPromptBtn);
  copyTokBtn.click();
  copyPromptBtn.click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(copied[0], "g2g_perm_a1b2c3d4secretplaintext9999");
  assert.ok(copied[1].includes("[LOCAL_BRIDGE_INIT]"));
  assert.ok(copied[1].includes("g2g_perm_a1b2c3d4secretplaintext9999"));

  // 4. One-Time Modal MUST NOT accidentally dismiss on backdrop click (data-dismissible="false")!
  assert.equal(modal.getAttribute("data-dismissible"), "false");
  const backdrop = doc.body.findAll((el) => el.getAttribute("data-overlay-backdrop") === BRIDGE_TOKEN_MODAL_OVERLAY_ID)[0];
  assert.ok(backdrop);
  backdrop.click();
  assert.equal(overlays.has(BRIDGE_TOKEN_MODAL_OVERLAY_ID), true, "accidental backdrop click must NOT destroy one-time secret");

  // Explicit close button closes modal -> token list displays MASK ONLY, zero plaintext!
  const explicitCloseBtn = modal.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("我已妥善保存"))[0];
  assert.ok(explicitCloseBtn);
  explicitCloseBtn.click();
  assert.equal(overlays.has(BRIDGE_TOKEN_MODAL_OVERLAY_ID), false);
  const listRow = container.findAll((el) => el.getAttribute("data-token-row") === "tok_a1b2c3d4")[0];
  assert.ok(listRow);
  assert.ok(listRow.textContent.includes("g2g_perm_a1b2...9999"));
  assert.equal(listRow.textContent.includes("secretplaintext9999"), false);

  // 5. Preset click preserves typed draft text instead of wiping it!
  const labelInput = container.findAll((el) => el.getAttribute("data-token-label-input") === "true")[0];
  assert.ok(labelInput);
  labelInput.value = "我的工作台长期令牌";
  for (const fn of labelInput.listeners.get("input") || []) fn({ target: labelInput });
  const preset7d = container.findAll((el) => el.getAttribute("data-tmp-hours") === "168")[0];
  assert.ok(preset7d);
  preset7d.click();
  const labelInputAfter = container.findAll((el) => el.getAttribute("data-token-label-input") === "true")[0];
  assert.equal(labelInputAfter.value, "我的工作台长期令牌");

  // 6. Deleting a token hard-removes it from the list (zero gray "已删除/已吊销" clutter!)
  const delBtn = container.findAll((el) => el.getAttribute("data-revoke-token") === "tok_a1b2c3d4")[0];
  assert.ok(delBtn);
  delBtn.click();
  await new Promise((r) => setTimeout(r, 15));
  const confirmDel = doc.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("确认删除"))[0];
  if (confirmDel) confirmDel.click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(container.findAll((el) => el.getAttribute("data-token-row") === "tok_a1b2c3d4").length, 0);

  view.destroy();
});

test("Sidebar Settings menu hides Local Bridge entry on Web browsers and shows it ONLY in Desktop App", () => {
  const makeEnv = (hasDesktopBridge) => {
    const doc = createFakeDom();
    const win = {
      innerWidth: 390,
      innerHeight: 844,
      addEventListener() {},
      removeEventListener() {},
      ...(hasDesktopBridge
        ? { __GEMINI_DESKTOP_BRIDGE__: { version: "1.5.2", autoBind() {}, openSettings() {} } }
        : {}),
    };
    const store = createAppStore();
    store.setUser({ id: "u1", username: "demo", role: "user" });
    const overlays = createOverlayManager({ doc, win });
    const container = doc.createElement("aside");
    doc.body.appendChild(container);
    const sidebar = createSidebar({
      container,
      store,
      overlays,
      doc,
      win,
      autoLoad: false,
      api: { listConversations: async () => ({ items: [], hasMore: false }) },
    });
    sidebar.mount(container);
    const settingsBtn = container.findAll((el) => el.getAttribute("data-sidebar-action") === "settings-menu")[0];
    assert.ok(settingsBtn, "settings button should render");
    settingsBtn.click();
    const menu = doc.body.findAll((el) => String(el.className || "").includes("gem-ws-settings-menu"))[0];
    assert.ok(menu, "settings menu should open");
    const text = menu.textContent;
    sidebar.destroy();
    return { win, text };
  };

  // 1. Standard Web / Mobile browser -> MUST hide "本地桥接与令牌"
  const webRun = makeEnv(false);
  assert.equal(isDesktopAppBridgeAvailable(webRun.win), false);
  assert.equal(webRun.text.includes("本地桥接与令牌"), false, "Web browser must NOT show Local Bridge menu item");

  // 2. Windows Desktop App (with __GEMINI_DESKTOP_BRIDGE__) -> MUST show "本地桥接与令牌"
  const appRun = makeEnv(true);
  assert.equal(isDesktopAppBridgeAvailable(appRun.win), true);
  assert.equal(appRun.text.includes("本地桥接与令牌"), true, "Desktop App MUST show Local Bridge menu item");
});
