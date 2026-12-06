import test from "node:test";
import assert from "node:assert/strict";
import {
  buildClientReleaseLinks,
  closeClientDownloadModal,
  isRunningInsideNativeClient,
  openClientDownloadModal,
} from "../src/features/client-download-modal.js";

test("isRunningInsideNativeClient hides Get app inside GTG Windows Desktop and Android clients, shows on regular web", () => {
  assert.equal(isRunningInsideNativeClient({}), false);
  assert.equal(isRunningInsideNativeClient(null), false);
  assert.equal(isRunningInsideNativeClient({ __GEMINI_DESKTOP_BRIDGE__: { version: "1.5.2" } }), true);
  assert.equal(isRunningInsideNativeClient({ GeminiAndroidBridge: { getPendingShares: () => "[]" } }), true);
});

test("buildClientReleaseLinks builds GTG client-suffixed URLs for Windows and Android only (never server)", () => {
  const links = buildClientReleaseLinks({ version: "1.5.2" });
  assert.equal(links.version, "1.5.2");
  assert.equal(
    links.windowsStandalone,
    "https://github.com/mumuhaha487/gemini-to-gemini/releases/download/v1.5.2/GTG-1.5.2-win-x64-client.exe"
  );
  assert.equal(
    links.windowsSetup,
    "https://github.com/mumuhaha487/gemini-to-gemini/releases/download/v1.5.2/GTG-1.5.2-win-x64-setup-client.exe"
  );
  assert.equal(
    links.windowsPortable,
    "https://github.com/mumuhaha487/gemini-to-gemini/releases/download/v1.5.2/GTG-1.5.2-win-x64-portable-client.zip"
  );
  assert.equal(
    links.androidApk,
    "https://github.com/mumuhaha487/gemini-to-gemini/releases/download/v1.5.2/GTG-1.5.2-android-client.apk"
  );
  assert.equal(links.releasesPage, "https://github.com/mumuhaha487/gemini-to-gemini/releases/latest");
});

test("openClientDownloadModal renders all 4 GTG client download links and registers/closes cleanly via overlayManager", () => {
  const children = [];
  const makeNode = (tag) => {
    const node = {
      tagName: tag.toUpperCase(),
      className: "",
      textContent: "",
      innerHTML: "",
      href: "",
      target: "",
      rel: "",
      attrs: {},
      children: [],
      listeners: {},
      setAttribute(k, v) { this.attrs[k] = String(v); },
      appendChild(c) { this.children.push(c); return c; },
      addEventListener(ev, fn) { this.listeners[ev] = fn; },
      remove() {
        const idx = children.indexOf(this);
        if (idx >= 0) children.splice(idx, 1);
      },
    };
    return node;
  };
  const fakeDoc = {
    createElement: makeNode,
    body: {
      appendChild(c) { children.push(c); return c; },
    },
  };
  const registered = [];
  const unregistered = [];
  const fakeOverlays = {
    register(entry) { registered.push(entry); },
    unregister(id) { unregistered.push(id); },
  };

  const opened = openClientDownloadModal({ overlays: fakeOverlays, doc: fakeDoc, version: "1.5.2" });
  assert.equal(opened, true);
  assert.equal(children.length, 2); // backdrop + modal
  assert.equal(registered.length, 1);

  // Collect all anchor hrefs recursively
  const hrefs = [];
  const walk = (n) => {
    if (n.tagName === "A" && n.href) hrefs.push(n.href);
    for (const c of n.children || []) walk(c);
  };
  walk(children[1]);
  assert.equal(hrefs.some((h) => h.endsWith("GTG-1.5.2-win-x64-client.exe")), true);
  assert.equal(hrefs.some((h) => h.endsWith("GTG-1.5.2-win-x64-setup-client.exe")), true);
  assert.equal(hrefs.some((h) => h.endsWith("GTG-1.5.2-win-x64-portable-client.zip")), true);
  assert.equal(hrefs.some((h) => h.endsWith("GTG-1.5.2-android-client.apk")), true);
  assert.equal(hrefs.some((h) => h.endsWith("/releases/latest")), true);

  // Close via backdrop click
  children[0].listeners.click();
  assert.equal(children.length, 0);
  assert.equal(unregistered.length >= 1, true);
  closeClientDownloadModal(fakeOverlays);
});
