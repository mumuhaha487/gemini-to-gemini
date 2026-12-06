/**
 * M11 Frontend-Composer 单元测试套件（Node 原生 node:test，零外部网络，零读写 control.db）。
 * 覆盖：
 * 1. 单文件取消上传断流（DELETE /api/gemini/upload/:uploadId）并完整保留正文与其他已完成附件；
 * 2. 单文件失败脱敏错误、重新上传（全新 uploadId）与移除附件独立状态机；
 * 3. 代码文件夹逐文件流式推送（峰值并发 === 1）与粘贴/拖拽事件；
 * 4. 对话/任务双模式（保留 @property 氛围光效节点）、三行图像模式、+ 工具与模型三档菜单、停止生成、排队取消与草稿同步/临时对话隔离；
 * 5. Task 面板与分屏画布双向互斥切换及画布脏数据自动暂存；
 * 6. Task 实时只读 GET SSE 帧渲染与瞬断自动重连轻提示；
 * 7. Task 接管态真实视口比例坐标换算、点击/双击/拖拽/滚轮/键盘/粘贴转发、403 租约失效回退，以及关闭/Esc/切页/切会话/pagehide 自动单飞释放锁；
 * 8. M11 全量文件静态安全、词库与解耦边界合规扫描。
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { UI_COPY, formatQueueWaiting, formatUploadProgress } from "../src/core/ui-copy.js";
import { PANEL_MODES, createAppStore } from "../src/core/app-store.js";
import { createDraftStore } from "../src/core/draft-store.js";
import { OVERLAY_TYPES, createOverlayManager } from "../src/core/overlay-manager.js";
import { ApiError, MAX_UPLOAD_BYTES, createApiClient } from "../src/core/api-client.js";

import {
  ATTACHMENT_STATUS,
  COMPOSER_IMAGE_OPT_OVERLAY_ID,
  COMPOSER_MODEL_OVERLAY_ID,
  COMPOSER_PLUS_OVERLAY_ID,
  COMPOSER_TOOL_ITEMS,
  COMPOSER_UPLOAD_ACTIONS,
  THINKING_LEVEL_OPTIONS,
  classifyAttachmentKind,
  createComposer,
  extractDroppedFilesFromDataTransfer,
  flattenCodeFolderFiles,
  formatFileSize,
  resolveAvailableModels,
  toPersistableAttachments,
} from "../src/features/composer.js";

import {
  DEFAULT_REMOTE_VIEWPORT,
  TASK_PANEL_OVERLAY_ID,
  buildKeyInputPayload,
  computeContainedRect,
  createTaskPanel,
  mapClientPointToViewport,
  parseTaskFramePayload,
} from "../src/features/task-panel.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "..");

function createMemoryStorage() {
  const store = new Map();
  return {
    get length() {
      return store.size;
    },
    key(i) {
      return Array.from(store.keys())[i] ?? null;
    },
    getItem(k) {
      return store.has(String(k)) ? store.get(String(k)) : null;
    },
    setItem(k, v) {
      store.set(String(k), String(v));
    },
    removeItem(k) {
      store.delete(String(k));
    },
    dump() {
      return Object.fromEntries(store.entries());
    },
  };
}

class FakeClassList {
  constructor(owner) {
    this._owner = owner;
    this._set = new Set();
  }
  syncFromString(cls) {
    this._set = new Set(String(cls || "").split(/\s+/).filter(Boolean));
  }
  toString() {
    return Array.from(this._set).join(" ");
  }
  add(...tokens) {
    for (const t of tokens) {
      if (t) this._set.add(String(t));
    }
    this._owner._className = this.toString();
  }
  remove(...tokens) {
    for (const t of tokens) this._set.delete(String(t));
    this._owner._className = this.toString();
  }
  toggle(token, force) {
    const t = String(token);
    const shouldAdd = force !== undefined ? Boolean(force) : !this._set.has(t);
    if (shouldAdd) this._set.add(t);
    else this._set.delete(t);
    this._owner._className = this.toString();
    return shouldAdd;
  }
  contains(token) {
    return this._set.has(String(token));
  }
}

class FakeElement {
  constructor(tagName, ownerDocument) {
    this.tagName = String(tagName || "div").toUpperCase();
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.children = [];
    this.attributes = new Map();
    this.listeners = new Map();
    this.style = {};
    this._className = "";
    this.classList = new FakeClassList(this);
    this._textContent = "";
    this._innerHTML = "";
    this.value = "";
    this.disabled = false;
    this.files = [];
    this.selectionStart = 0;
    this.selectionEnd = 0;
    this.scrollHeight = 36;
    this.isConnected = false;
    this._rect = { left: 0, top: 0, width: 1280, height: 800 };
  }

  get className() {
    return this._className;
  }
  set className(v) {
    this._className = String(v ?? "");
    this.classList.syncFromString(this._className);
  }

  get textContent() {
    if (this.children.length > 0) {
      return this.children.map((c) => c.textContent).join("");
    }
    return this._textContent;
  }
  set textContent(v) {
    this.children = [];
    this._textContent = String(v ?? "");
  }

  get innerHTML() {
    return this._innerHTML;
  }
  set innerHTML(v) {
    this._innerHTML = String(v ?? "");
    if (this._innerHTML === "") {
      for (const child of this.children) {
        child.parentNode = null;
        child._setConnected(false);
      }
      this.children = [];
      this._textContent = "";
    }
  }

  _setConnected(flag) {
    this.isConnected = flag;
    for (const c of this.children) c._setConnected(flag);
  }

  appendChild(child) {
    if (!child) return child;
    if (child.parentNode) {
      child.remove();
    }
    child.parentNode = this;
    this.children.push(child);
    child._setConnected(this.isConnected);
    return child;
  }

  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
    this._setConnected(false);
  }

  setAttribute(name, value) {
    const key = String(name);
    const val = String(value);
    this.attributes.set(key, val);
    if (key === "class") this.className = val;
  }

  getAttribute(name) {
    const key = String(name);
    return this.attributes.has(key) ? this.attributes.get(key) : null;
  }

  addEventListener(type, fn) {
    const key = String(type);
    if (!this.listeners.has(key)) this.listeners.set(key, []);
    this.listeners.get(key).push(fn);
  }

  removeEventListener(type, fn) {
    const arr = this.listeners.get(String(type));
    if (!arr) return;
    const idx = arr.indexOf(fn);
    if (idx >= 0) arr.splice(idx, 1);
  }

  dispatchEvent(type, event = {}) {
    const ev = {
      type,
      target: this,
      currentTarget: this,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {},
      ...event,
    };
    const arr = [...(this.listeners.get(String(type)) || [])];
    for (const fn of arr) fn(ev);
    return ev;
  }

  click() {
    this.dispatchEvent("click");
  }

  focus() {
    if (this.ownerDocument) {
      this.ownerDocument.activeElement = this;
    }
  }

  setSelectionRange(start, end) {
    this.selectionStart = start;
    this.selectionEnd = end;
  }

  getBoundingClientRect() {
    return { ...this._rect };
  }

  matchesSelector(selector) {
    const sel = String(selector || "").trim();
    if (!sel) return false;
    const attrMatch = sel.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/);
    if (attrMatch) {
      const [, attr, expected] = attrMatch;
      const actual = this.getAttribute(attr);
      return expected !== undefined ? actual === expected : actual !== null;
    }
    if (sel.startsWith(".")) {
      return this.classList.contains(sel.slice(1));
    }
    return this.tagName.toLowerCase() === sel.toLowerCase();
  }

  querySelectorAll(selector) {
    const results = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (child.matchesSelector(selector)) results.push(child);
        walk(child);
      }
    };
    walk(this);
    return results;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function createFakeDom() {
  const winListeners = new Map();
  const docListeners = new Map();
  const doc = {
    activeElement: null,
    documentElement: null,
    body: null,
    createElement(tag) {
      return new FakeElement(tag, doc);
    },
    querySelector(sel) {
      return doc.body.querySelector(sel);
    },
    querySelectorAll(sel) {
      return doc.body.querySelectorAll(sel);
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = docListeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    dispatchEvent(type, ev = {}) {
      for (const fn of [...(docListeners.get(type) || [])]) fn(ev);
    },
  };
  doc.documentElement = new FakeElement("html", doc);
  doc.documentElement.isConnected = true;
  doc.body = new FakeElement("body", doc);
  doc.documentElement.appendChild(doc.body);

  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = winListeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    dispatchEvent(type, ev = {}) {
      for (const fn of [...(winListeners.get(type) || [])]) fn(ev);
    },
    listenerCount(type) {
      return (winListeners.get(type) || []).length;
    },
  };

  return { doc, win };
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFakeFile(name, content = "hello", type = "text/plain", extra = {}) {
  const buf = new TextEncoder().encode(content);
  return {
    name,
    type,
    size: extra.size !== undefined ? extra.size : buf.byteLength,
    byteLength: buf.byteLength,
    webkitRelativePath: extra.webkitRelativePath || "",
    _bytes: buf,
  };
}

// ============================================================================
// 测试组 1：单文件取消上传断流（DELETE /api/gemini/upload/:uploadId），保留正文与其他已完成附件
// ============================================================================
test("1. 单文件取消上传立即调用 DELETE 断流，仅移除该附件并完整保留正文与其他已完成附件", async () => {
  const { doc, win } = createFakeDom();
  const storage = createMemoryStorage();
  const store = createAppStore({
    doc,
    win,
    themeStorage: createMemoryStorage(),
    initialState: { user: { id: "u1", role: "user" }, cid: "conv-1" },
  });
  const drafts = createDraftStore({ storage });
  const overlays = createOverlayManager({ doc, win, autoAttach: true });

  const container = doc.createElement("div");
  doc.body.appendChild(container);

  const cancelledUploadIds = [];
  const startedUploads = new Map();

  const mockApi = {
    uploadFileStream(file, opts) {
      const d = createDeferred();
      let aborted = false;
      const record = {
        file,
        opts,
        uploadId: opts.uploadId,
        resolve: d.resolve,
        reject: d.reject,
        emitProgress(percent) {
          opts.onProgress?.({
            uploadId: opts.uploadId,
            loaded: Math.round((file.size * percent) / 100),
            total: file.size,
            percent,
            label: formatUploadProgress(percent),
          });
        },
        isAborted: () => aborted,
      };
      startedUploads.set(file.name, record);
      return {
        uploadId: opts.uploadId,
        promise: d.promise,
        async cancel() {
          aborted = true;
          cancelledUploadIds.push(opts.uploadId);
          d.reject(
            new ApiError(UI_COPY.confirmToast.actionCancelled, {
              status: 499,
              code: "UPSTREAM_TIMEOUT",
              cancelled: true,
            }),
          );
        },
      };
    },
    async cancelFileUpload(uploadId) {
      cancelledUploadIds.push(uploadId);
      return { ok: true, cancelled: true };
    },
    async stopGeneration() {
      return { ok: true };
    },
  };

  const composer = createComposer({
    container,
    store,
    drafts,
    overlays,
    api: mockApi,
    doc,
    win,
    draftDebounceMs: 0,
  });

  // 1) 输入正文
  composer.setText("请基于这份架构文档帮我总结核心要点", { immediateDraft: true });

  // 2) 上传文件 A 并完成，再开始流式上传文件 B
  const fileA = makeFakeFile("architecture.pdf", "pdf-bytes", "application/pdf", { size: 4096 });
  const fileB = makeFakeFile("large-video.mp4", "video-bytes", "video/mp4", { size: 1024 * 1024 });

  const uploadAPromise = composer.enqueueFiles([fileA]);
  const recA = startedUploads.get("architecture.pdf");
  recA.emitProgress(60);
  recA.resolve({
    ok: true,
    uploadId: recA.uploadId,
    uploadPath: "/contrib_service/files/arch_001",
    name: "architecture.pdf",
    mimeType: "application/pdf",
    size: 4096,
  });
  await uploadAPromise;

  const uploadBPromise = composer.enqueueFiles([fileB]);
  const recB = startedUploads.get("large-video.mp4");
  recB.emitProgress(42);

  // 校验中途实时展示“正在流式上传（42%）”
  const midState = composer.getState();
  assert.equal(midState.attachments.length, 2);
  const attB = midState.attachments.find((a) => a.name === "large-video.mp4");
  assert.equal(attB.status, ATTACHMENT_STATUS.UPLOADING);
  assert.equal(attB.progress, 42);
  assert.equal(attB.progressLabel, "正在流式上传（42%）");
  assert.equal(composer.canSubmit(), false);

  // 3) 点击“取消上传”取消文件 B
  const cancelRes = await composer.cancelAttachment(attB.itemId);
  await uploadBPromise;

  assert.equal(cancelRes.cancelled, true);
  assert.equal(recB.isAborted(), true);
  assert.deepEqual(cancelledUploadIds, [recB.uploadId]);

  // 4) 断言：仅文件 B 移除；输入正文与已完成的文件 A 100% 保留；可立即提交；draftStore 持久化一致且零二进制
  const afterState = composer.getState();
  assert.equal(afterState.text, "请基于这份架构文档帮我总结核心要点");
  assert.equal(afterState.attachments.length, 1);
  assert.equal(afterState.attachments[0].name, "architecture.pdf");
  assert.equal(afterState.attachments[0].status, ATTACHMENT_STATUS.UPLOADED);
  assert.equal(afterState.attachments[0].uploadPath, "/contrib_service/files/arch_001");
  assert.equal(composer.canSubmit(), true);

  const persisted = drafts.loadDraft("conv-1");
  assert.equal(persisted.text, "请基于这份架构文档帮我总结核心要点");
  assert.equal(persisted.attachments.length, 1);
  assert.equal(persisted.attachments[0].uploadPath, "/contrib_service/files/arch_001");
  const rawJson = JSON.stringify(storage.dump());
  assert.equal(rawJson.includes("_fileRef"), false);
  assert.equal(rawJson.includes("previewUrl"), false);

  composer.destroy();
  overlays.destroy();
  store.destroy();
});

// ============================================================================
// 测试组 2：单文件失败温和中文提示、重新上传（新 uploadId）与移除附件独立状态机
// ============================================================================
test("2. 单文件失败展示脱敏中文错误，支持分配新 uploadId 独立重试或移除，不中断正文与其他附件", async () => {
  const { doc, win } = createFakeDom();
  const store = createAppStore({
    doc,
    win,
    themeStorage: createMemoryStorage(),
    initialState: { user: { id: "u2", role: "user" }, cid: "conv-2" },
  });
  const drafts = createDraftStore({ storage: createMemoryStorage() });
  const overlays = createOverlayManager({ doc, win, autoAttach: true });
  const container = doc.createElement("div");
  doc.body.appendChild(container);

  const uploadAttempts = [];
  let attemptIdx = 0;

  const mockApi = {
    uploadFileStream(file, opts) {
      attemptIdx += 1;
      const callNum = attemptIdx;
      uploadAttempts.push({ name: file.name, uploadId: opts.uploadId, callNum });
      if (file.name === "ok.png") {
        return {
          uploadId: opts.uploadId,
          promise: Promise.resolve({
            ok: true,
            uploadId: opts.uploadId,
            uploadPath: "/contrib_service/files/ok_png",
            name: "ok.png",
            mimeType: "image/png",
            size: file.size,
          }),
          cancel: async () => {},
        };
      }
      if (file.name === "flaky.pdf" && callNum === 2) {
        return {
          uploadId: opts.uploadId,
          promise: Promise.reject(
            new ApiError("connect ECONNREFUSED 127.0.0.1:10808 via socks5h", {
              status: 502,
              code: "PROXY_10808_ERROR",
            }),
          ),
          cancel: async () => {},
        };
      }
      if (file.name === "bad.bin") {
        return {
          uploadId: opts.uploadId,
          promise: Promise.reject(
            new ApiError("Unsupported media type", {
              status: 415,
              code: "UNSUPPORTED_FILE",
            }),
          ),
          cancel: async () => {},
        };
      }
      return {
        uploadId: opts.uploadId,
        promise: Promise.resolve({
          ok: true,
          uploadId: opts.uploadId,
          uploadPath: "/contrib_service/files/flaky_recovered",
          name: file.name,
          mimeType: file.type,
          size: file.size,
        }),
        cancel: async () => {},
      };
    },
    cancelFileUpload: async () => ({ ok: true }),
    stopGeneration: async () => ({ ok: true }),
  };

  const composer = createComposer({
    container,
    store,
    drafts,
    overlays,
    api: mockApi,
    doc,
    win,
    draftDebounceMs: 0,
  });

  composer.setText("分析这些附件");
  await composer.enqueueFiles([
    makeFakeFile("ok.png", "png", "image/png", { size: 512 }),
    makeFakeFile("flaky.pdf", "pdf", "application/pdf", { size: 2048 }),
  ]);

  const st1 = composer.getState();
  assert.equal(st1.text, "分析这些附件");
  assert.equal(st1.uploadedCount, 1);
  assert.equal(st1.failedCount, 1);
  assert.equal(composer.canSubmit(), false);

  const failedItem = st1.attachments.find((a) => a.name === "flaky.pdf");
  assert.equal(failedItem.status, ATTACHMENT_STATUS.FAILED);
  assert.equal(failedItem.canRetry, true);
  // 普通用户角色严格脱敏：严禁暴露 10808 / socks5 底层代理细节
  assert.equal(failedItem.error, UI_COPY.feedback.serviceUnavailable);
  assert.equal(failedItem.error.includes("10808"), false);
  assert.equal(failedItem.error.toLowerCase().includes("socks5"), false);

  // DOM 胶囊应呈现“重新上传”与“移除附件”按钮
  const retryBtn = container.querySelector('[data-attachment-action="retry"]');
  const removeBtn = container.querySelector('[data-attachment-action="remove"]');
  assert.ok(retryBtn);
  assert.equal(retryBtn.textContent, UI_COPY.composer.retryUpload);
  assert.ok(removeBtn);

  // 点击重试：必须分配全新 uploadId 防后端 409 冲突
  const oldUploadId = failedItem.uploadId;
  const retried = await composer.retryAttachment(failedItem.itemId);
  assert.equal(retried.status, ATTACHMENT_STATUS.UPLOADED);
  assert.notEqual(retried.uploadId, oldUploadId);
  assert.equal(retried.uploadPath, "/contrib_service/files/flaky_recovered");
  assert.equal(composer.canSubmit(), true);

  // 再测试单文件失败后直接“移除附件”恢复可提交
  await composer.enqueueFiles([makeFakeFile("bad.bin", "bin", "application/octet-stream", { size: 128 })]);
  const badItem = composer.getState().attachments.find((a) => a.name === "bad.bin");
  assert.equal(badItem.status, ATTACHMENT_STATUS.FAILED);
  assert.equal(badItem.error, UI_COPY.feedback.unsupportedFile);
  assert.equal(composer.removeAttachment(badItem.itemId), true);
  assert.equal(composer.getState().failedCount, 0);
  assert.equal(composer.getState().uploadedCount, 2);
  assert.equal(composer.getState().text, "分析这些附件");
  assert.equal(composer.canSubmit(), true);

  // 超出 2 GiB 限制的文件直接温和拒绝，不发起网络请求
  const beforeCalls = uploadAttempts.length;
  await composer.enqueueFiles([
    makeFakeFile("huge.iso", "x", "application/octet-stream", { size: MAX_UPLOAD_BYTES + 1024 }),
  ]);
  assert.equal(uploadAttempts.length, beforeCalls);
  const huge = composer.getState().attachments.find((a) => a.name === "huge.iso");
  assert.equal(huge.status, ATTACHMENT_STATUS.FAILED);
  assert.equal(huge.canRetry, false);
  assert.equal(huge.error, UI_COPY.feedback.unsupportedFile);

  composer.destroy();
  overlays.destroy();
  store.destroy();
});

// ============================================================================
// 测试组 3：代码文件夹逐文件顺序流式推送（峰值并发 === 1）与粘贴/拖拽支持
// ============================================================================
test("3. 代码文件夹过滤忽略目录并严格逐文件顺序流式推送，支持粘贴与拖拽目录展开", async () => {
  const { doc, win } = createFakeDom();
  const store = createAppStore({ doc, win, themeStorage: createMemoryStorage() });
  const drafts = createDraftStore({ storage: createMemoryStorage() });
  const overlays = createOverlayManager({ doc, win, autoAttach: true });

  // 1) flattenCodeFolderFiles 过滤 .git / node_modules / .. 穿越
  const folderFiles = [
    makeFakeFile("index.js", "export const a = 1;", "text/javascript", { webkitRelativePath: "my-app/src/index.js" }),
    makeFakeFile("config", "git", "text/plain", { webkitRelativePath: "my-app/.git/config" }),
    makeFakeFile("pkg.js", "nm", "text/javascript", { webkitRelativePath: "my-app/node_modules/x/pkg.js" }),
    makeFakeFile("app.py", "print(1)", "", { webkitRelativePath: "my-app/../src/app.py" }),
    makeFakeFile("README.md", "# hi", "text/markdown", { webkitRelativePath: "my-app/README.md" }),
  ];

  const flattened = flattenCodeFolderFiles(folderFiles);
  assert.equal(flattened.skippedCount, 2);
  assert.equal(flattened.files.length, 3);
  assert.deepEqual(
    flattened.files.map((f) => f.relativePath),
    ["my-app/src/index.js", "my-app/src/app.py", "my-app/README.md"],
  );
  assert.equal(classifyAttachmentKind("my-app/src/app.py", ""), "code");
  assert.equal(formatFileSize(1536), "1.5 KB");

  // 2) 逐文件顺序上传（验证峰值并发严格为 1）
  let currentInFlight = 0;
  let peakInFlight = 0;
  const uploadOrder = [];

  const mockApi = {
    uploadFileStream(file, opts) {
      currentInFlight += 1;
      peakInFlight = Math.max(peakInFlight, currentInFlight);
      uploadOrder.push(opts.filename);
      const promise = new Promise((resolve) => {
        setTimeout(() => {
          currentInFlight -= 1;
          resolve({
            ok: true,
            uploadId: opts.uploadId,
            uploadPath: `/contrib_service/files/${opts.uploadId}`,
            name: opts.filename,
            mimeType: opts.mimeType,
            size: opts.size,
          });
        }, 12);
      });
      return { uploadId: opts.uploadId, promise, cancel: async () => {} };
    },
    cancelFileUpload: async () => ({ ok: true }),
    stopGeneration: async () => ({ ok: true }),
  };

  const composer = createComposer({
    store,
    drafts,
    overlays,
    api: mockApi,
    doc,
    win,
    folderSequential: true,
    draftDebounceMs: 0,
  });

  const folderRes = await composer.enqueueCodeFolder(folderFiles);
  assert.equal(folderRes.skippedCount, 2);
  assert.equal(folderRes.enqueued.length, 3);
  assert.equal(peakInFlight, 1);
  assert.deepEqual(uploadOrder, ["my-app/src/index.js", "my-app/src/app.py", "my-app/README.md"]);

  // 3) 验证粘贴图片与拖拽文件夹条目提取
  const pastedImg = makeFakeFile("shot.png", "pngdata", "image/png");
  let pastePrevented = false;
  const handledPaste = composer.handlePasteEvent({
    clipboardData: { files: [pastedImg] },
    preventDefault() {
      pastePrevented = true;
    },
  });
  assert.equal(handledPaste, true);
  assert.equal(pastePrevented, true);

  const dropEntryFile = makeFakeFile("util.ts", "export {}", "text/typescript");
  let readOnce = false;
  const fakeDataTransfer = {
    items: [
      {
        webkitGetAsEntry: () => ({
          isDirectory: true,
          isFile: false,
          name: "pkg",
          createReader: () => ({
            readEntries(cb) {
              if (!readOnce) {
                readOnce = true;
                cb([
                  {
                    isDirectory: false,
                    isFile: true,
                    name: "util.ts",
                    file: (fn) => fn(dropEntryFile),
                  },
                ]);
              } else {
                cb([]);
              }
            },
          }),
        }),
      },
    ],
    files: [],
  };
  const dropped = await extractDroppedFilesFromDataTransfer(fakeDataTransfer);
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].relativePath, "pkg/util.ts");
  assert.equal(dropped[0].fromDirectory, true);

  // 验证持久化附件消毒输出零内存引用
  const persistable = toPersistableAttachments(composer.getState().attachments);
  assert.ok(persistable.length >= 3);
  assert.equal("_fileRef" in persistable[0], false);

  composer.destroy();
  overlays.destroy();
  store.destroy();
});

// ============================================================================
// 测试组 4：双模式光效、图像三行、+ 菜单与模型三档、停止生成/取消排队与草稿/临时对话隔离
// ============================================================================
test("4. 双模式切换保留光效节点、三行图像创作、菜单 LIFO Esc、停止生成/排队取消与草稿隔离", async () => {
  const { doc, win } = createFakeDom();
  const storage = createMemoryStorage();
  const store = createAppStore({
    doc,
    win,
    themeStorage: createMemoryStorage(),
    initialState: {
      user: { id: "u4", role: "user" },
      cid: "conv-draft",
      model: "auto",
      thinkingLevel: "balanced",
    },
  });
  const drafts = createDraftStore({ storage });
  const overlays = createOverlayManager({ doc, win, autoAttach: true });

  // 预存同会话画布未同步编辑，验证输入提交不会误删 canvasEdits
  drafts.saveCanvasDraft("conv-draft", {
    canvasId: "cv-1",
    title: "示例画布",
    content: "new-code",
    upstreamContent: "old-code",
  });

  const glowEl = doc.createElement("div");
  glowEl.className = "lm-glow";
  const container = doc.createElement("div");
  doc.body.appendChild(glowEl);
  doc.body.appendChild(container);

  const stoppedCalls = [];
  const submittedPayloads = [];
  const mockApi = {
    uploadFileStream: (_f, o) => ({
      uploadId: o.uploadId,
      promise: Promise.resolve({
        ok: true,
        uploadId: o.uploadId,
        uploadPath: `/contrib_service/files/${o.uploadId}`,
        name: o.filename,
        mimeType: o.mimeType,
        size: o.size,
      }),
      cancel: async () => {},
    }),
    cancelFileUpload: async () => ({ ok: true }),
    async stopGeneration(payload) {
      stoppedCalls.push(payload);
      return { ok: true };
    },
  };

  const composer = createComposer({
    container,
    ambientGlowEl: glowEl,
    store,
    drafts,
    overlays,
    api: mockApi,
    doc,
    win,
    draftDebounceMs: 0,
    onSubmit: async (payload) => {
      submittedPayloads.push(payload);
    },
  });

  // 1) 双模式切换：原地保留 glowEl 节点并自动规避 auto 模型
  assert.equal(COMPOSER_UPLOAD_ACTIONS.length, 3);
  assert.equal(COMPOSER_TOOL_ITEMS.length, 6);
  assert.equal(THINKING_LEVEL_OPTIONS.length, 3);
  composer.setMode("task");
  assert.equal(glowEl.classList.contains("mode-task"), true);
  assert.equal(store.getState().mode, "task");
  assert.notEqual(store.getState().model, "auto");
  assert.equal(resolveAvailableModels([], "task").some((m) => m.id === "auto"), false);

  composer.setMode("chat");
  assert.equal(glowEl.classList.contains("mode-task"), false);

  // 2) 开启 image_gen 切入三行图像创作模式并可切换画幅与格式
  composer.toggleTool("image_gen");
  assert.equal(composer.getState().isImageMode, true);
  assert.ok(container.querySelector(".gem-images-mid-row"));
  assert.ok(container.querySelector(".gem-images-opt-row"));
  composer.setImageOptions({ aspectRatio: "16:9", format: "gif" });
  assert.deepEqual(composer.getState().imageOptions, { aspectRatio: "16:9", format: "gif" });

  // 3) + 号菜单与模型/思考深度三档菜单经 overlayManager 注册并按 Esc 收起
  composer.openPlusMenu();
  assert.equal(overlays.has(COMPOSER_PLUS_OVERLAY_ID), true);
  await overlays.handleKeydown({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  assert.equal(overlays.has(COMPOSER_PLUS_OVERLAY_ID), false);
  assert.equal(composer.getState().openMenu, null);

  composer.openModelMenu();
  assert.equal(overlays.has(COMPOSER_MODEL_OVERLAY_ID), true);
  composer.setThinkingLevel("deep");
  assert.equal(store.getState().thinkingLevel, "deep");
  await overlays.handleKeydown({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  assert.equal(overlays.has(COMPOSER_MODEL_OVERLAY_ID), false);

  composer.openImageOptionMenu("aspect");
  assert.equal(overlays.has(COMPOSER_IMAGE_OPT_OVERLAY_ID), true);
  await overlays.handleKeydown({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  assert.equal(overlays.has(COMPOSER_IMAGE_OPT_OVERLAY_ID), false);

  // 4) 提交载荷校验（零 inlineFiles，保留 canvasEdits）
  composer.setText("画一只宇航猫");
  const subRes = await composer.submit();
  assert.equal(subRes.submitted, true);
  assert.equal(submittedPayloads.length, 1);
  assert.equal(submittedPayloads[0].prompt, "画一只宇航猫");
  assert.equal(submittedPayloads[0].thinkingLevel, "deep");
  assert.deepEqual(submittedPayloads[0].imageOptions, { aspectRatio: "16:9", format: "gif" });
  assert.equal("inlineFiles" in submittedPayloads[0], false);
  assert.equal(drafts.hasUnsyncedCanvasEdit("conv-draft", "cv-1"), true);
  assert.equal(drafts.loadDraft("conv-draft").text, "");

  // 5) 多用户共享槽位排队提示条与“取消排队” + 流式回复“停止生成”
  const streamMeta = store.beginStream({ userId: "u4", cid: "conv-draft", requestId: "req-queue-1" });
  store.setQueueState({ userId: "u4", cid: "conv-draft", requestId: streamMeta.requestId, position: 3, aheadCount: 3 });
  const queueBanner = container.querySelector(".gem-queue-banner");
  assert.ok(queueBanner);
  assert.ok(queueBanner.textContent.includes(formatQueueWaiting(3)));
  await composer.cancelQueue();
  assert.equal(store.getState().queueState, null);
  assert.equal(store.getState().activeStream.active, false);
  assert.equal(stoppedCalls.length, 1);
  assert.equal(stoppedCalls[0].requestId, "req-queue-1");

  const stream2 = store.beginStream({ userId: "u4", cid: "conv-draft", requestId: "req-stream-2" });
  const primaryBtn = container.querySelector('[data-composer-action="primary-action"]');
  assert.equal(primaryBtn.getAttribute("aria-label"), UI_COPY.composer.stopGeneration);
  await composer.stopGeneration();
  assert.equal(store.getState().activeStream.active, false);
  assert.equal(stoppedCalls.at(-1).requestId, stream2.requestId);

  // 6) 会话切换草稿恢复 & 临时对话零写 sessionStorage
  composer.setText("普通会话未发送草稿");
  store.startNewConversation({ temporary: true, tempId: "temp_secret_1" });
  assert.equal(composer.getText(), "");
  composer.setText("临时隐私内容不应落盘");
  assert.equal(storage.getItem(drafts.getStorageKey("temp_secret_1")), null);
  assert.equal(JSON.stringify(storage.dump()).includes("临时隐私内容不应落盘"), false);

  // 切回普通会话即刻恢复草稿
  store.setActiveConversation("conv-draft");
  assert.equal(composer.getText(), "普通会话未发送草稿");

  composer.destroy();
  overlays.destroy();
  store.destroy();
});

// ============================================================================
// 测试组 5：Task 面板与分屏画布双向互斥切换
// ============================================================================
test("5. Task 面板与分屏画布双向互斥切换（开任务暂存并收起画布，开画布收起任务并自动释放接管锁）", async () => {
  const { doc, win } = createFakeDom();
  const drafts = createDraftStore({ storage: createMemoryStorage() });
  const store = createAppStore({
    doc,
    win,
    themeStorage: createMemoryStorage(),
    initialState: { user: { id: "u5", role: "user" }, cid: "conv-mutex" },
  });
  const overlays = createOverlayManager({ doc, win, autoAttach: true });

  const canvasCloseReasons = [];
  const unregCanvasHook = store.registerPanelLifecycleHooks({
    onBeforeCloseCanvas: (snap) => {
      canvasCloseReasons.push(snap.reason);
      if (snap.canvasState.dirty) {
        drafts.saveCanvasDraft(snap.cid, {
          canvasId: snap.canvasState.canvasId,
          title: snap.canvasState.title,
          content: snap.canvasState.content,
          upstreamContent: snap.canvasState.upstreamContent,
        });
      }
    },
  });

  const releasedCids = [];
  let streamAbortedCount = 0;
  const mockApi = {
    openTaskStream() {
      return {
        abort() {
          streamAbortedCount += 1;
        },
        done: Promise.resolve(),
      };
    },
    async takeoverTask({ cid }) {
      return { ok: true, cid, leaseOwner: "u5" };
    },
    async releaseTask({ cid }) {
      releasedCids.push(cid);
      return { ok: true };
    },
    sendTaskInput: async () => ({ ok: true }),
    stopGeneration: async () => ({ ok: true }),
  };

  const splitEl = doc.createElement("div");
  const panelHost = doc.createElement("div");
  doc.body.appendChild(splitEl);
  doc.body.appendChild(panelHost);

  const taskPanel = createTaskPanel({
    container: panelHost,
    splitContainer: splitEl,
    store,
    overlays,
    api: mockApi,
    doc,
    win,
  });

  // 1) 先打开分屏画布并编辑脏内容
  store.openCanvasPanel({
    canvasId: "cv-mutex",
    title: "算法代码",
    content: "v1",
    upstreamContent: "v1",
  });
  store.updateCanvasContent("v2-unsynced", { markDirty: true });
  assert.equal(store.getState().canvasState.open, true);
  assert.equal(store.getState().activePanel, PANEL_MODES.CANVAS);

  // 2) 打开 Task 面板 -> 自动触发画布暂存并收起画布
  const openRes = taskPanel.open({ cid: "conv-mutex" });
  assert.equal(openRes.opened, true);
  assert.equal(openRes.closedCanvas, true);
  assert.equal(store.getState().canvasState.open, false);
  assert.equal(store.getState().taskPanelState.open, true);
  assert.equal(store.getState().activePanel, PANEL_MODES.TASK);
  assert.equal(splitEl.classList.contains("has-remote-browser"), true);
  assert.deepEqual(canvasCloseReasons, ["task_opened"]);
  assert.equal(drafts.getCanvasDraft("conv-mutex", "cv-mutex")?.content, "v2-unsynced");

  // 3) 接管 Task 后再打开画布 -> 自动收起 Task 面板、断流并释放接管锁
  const tk = await taskPanel.takeover();
  assert.equal(tk.ok, true);
  assert.equal(taskPanel.getState().takeoverActive, true);

  store.openCanvasPanel({
    canvasId: "cv-mutex",
    title: "算法代码",
    content: "v2-unsynced",
    upstreamContent: "v1",
  });
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(store.getState().canvasState.open, true);
  assert.equal(store.getState().taskPanelState.open, false);
  assert.equal(taskPanel.getState().open, false);
  assert.equal(taskPanel.getState().takeoverActive, false);
  assert.equal(splitEl.classList.contains("has-remote-browser"), false);
  assert.equal(streamAbortedCount, 1);
  assert.deepEqual(releasedCids, ["conv-mutex"]);

  unregCanvasHook();
  taskPanel.destroy();
  overlays.destroy();
  store.destroy();
});

// ============================================================================
// 测试组 6：Task 实时只读 GET SSE（经真实 M07 apiClient）帧渲染与瞬断自动重连轻提示
// ============================================================================
test("6. Task 面板连接 GET /api/gemini/task/stream 渲染实时画面，瞬断自动重连并弹出重连轻提示", async () => {
  const { doc, win } = createFakeDom();
  const store = createAppStore({
    doc,
    win,
    themeStorage: createMemoryStorage(),
    initialState: { user: { id: "u6", role: "user" }, cid: "conv-stream" },
  });
  const overlays = createOverlayManager({ doc, win, autoAttach: true });
  const host = doc.createElement("div");
  doc.body.appendChild(host);

  let streamFetchCount = 0;
  const encoder = new TextEncoder();

  const fakeFetch = async (url, init) => {
    if (String(url).startsWith("/api/gemini/task/stream")) {
      streamFetchCount += 1;
      assert.equal(init.method, "GET");
      if (streamFetchCount === 1) {
        // 首次连接推一帧后瞬断（无 done 事件）
        let sent = false;
        return new Response(
          new ReadableStream({
            pull(ctrl) {
              if (!sent) {
                sent = true;
                ctrl.enqueue(
                  encoder.encode(
                    'event: frame\ndata: {"image":"AAAA","mimeType":"image/jpeg","width":1440,"height":900,"url":"https://example.com"}\n\n',
                  ),
                );
              } else {
                ctrl.close();
              }
            },
          }),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      }
      // 重连后推第二帧并保持打开直到 abort
      return new Response(
        new ReadableStream({
          start(ctrl) {
            ctrl.enqueue(
              encoder.encode(
                'event: frame\ndata: {"dataUrl":"data:image/png;base64,BBBB","viewport":{"width":1280,"height":720}}\n\n',
              ),
            );
            init.signal?.addEventListener("abort", () => {
              try {
                ctrl.close();
              } catch {}
            });
          },
        }),
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      );
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  const realApi = createApiClient({
    fetchImpl: fakeFetch,
    sleepImpl: async () => {},
  });

  const statuses = [];
  const taskPanel = createTaskPanel({
    container: host,
    store,
    overlays,
    api: realApi,
    doc,
    win,
    maxReconnectAttempts: 3,
    reconnectBaseDelayMs: 5,
    onStateChange: (snap) => statuses.push(snap.connectionState),
  });

  taskPanel.open({ cid: "conv-stream" });

  // 等待瞬断重连完成并渲染第二帧
  for (let i = 0; i < 40; i += 1) {
    if (taskPanel.getState().frameUrl === "data:image/png;base64,BBBB") break;
    await new Promise((r) => setTimeout(r, 10));
  }

  assert.equal(streamFetchCount, 2);
  assert.ok(statuses.includes("reconnecting"));
  assert.equal(taskPanel.getState().connectionState, "connected");
  assert.equal(taskPanel.getState().frameUrl, "data:image/png;base64,BBBB");
  assert.deepEqual(taskPanel.getState().viewport, { width: 1280, height: 720 });
  assert.equal(taskPanel.getState().reconnectNotice, "");
  assert.ok(overlays.getActiveToasts().some((t) => t.message === UI_COPY.feedback.reconnecting));

  // 验证 parseTaskFramePayload 兼容裸 base64 与完整 dataUrl
  assert.equal(parseTaskFramePayload("RAWDATA").imageUrl, "data:image/jpeg;base64,RAWDATA");
  assert.equal(parseTaskFramePayload(null), null);

  await taskPanel.close({ reason: "done_test" });
  taskPanel.destroy();
  overlays.destroy();
  store.destroy();
});

// ============================================================================
// 测试组 7：比例坐标映射、完整输入转发、403 租约失效与多路径自动单飞释放锁
// ============================================================================
test("7. Task 接管态比例坐标映射、点击/拖拽/滚轮/键入/粘贴转发、403 回退与关闭/Esc/切页/pagehide 自动释放", async () => {
  // 1) 纯函数：object-fit: contain 留白扣除与比例换算
  const pillarRect = computeContainedRect({ left: 100, top: 50, width: 1000, height: 400 }, DEFAULT_REMOTE_VIEWPORT);
  // 1280/800 = 1.6 -> height 400 => width 640, left offset = (1000 - 640)/2 = 180
  assert.equal(pillarRect.width, 640);
  assert.equal(pillarRect.height, 400);
  assert.equal(pillarRect.left, 280);
  assert.equal(pillarRect.top, 50);

  const center = mapClientPointToViewport(280 + 320, 50 + 200, { left: 100, top: 50, width: 1000, height: 400 }, DEFAULT_REMOTE_VIEWPORT);
  assert.equal(center.inside, true);
  assert.equal(center.x, 640);
  assert.equal(center.y, 400);

  const outside = mapClientPointToViewport(120, 100, { left: 100, top: 50, width: 1000, height: 400 }, DEFAULT_REMOTE_VIEWPORT);
  assert.equal(outside.inside, false);

  // 键盘过滤：Escape、纯修饰键、Ctrl+V、IME 组合态均返回 null
  assert.equal(buildKeyInputPayload({ key: "Escape" }, "c1"), null);
  assert.equal(buildKeyInputPayload({ key: "Shift" }, "c1"), null);
  assert.equal(buildKeyInputPayload({ key: "v", ctrlKey: true }, "c1"), null);
  assert.equal(buildKeyInputPayload({ key: "a", isComposing: true }, "c1"), null);
  assert.deepEqual(buildKeyInputPayload({ key: "a" }, "c1"), { cid: "c1", type: "type", text: "a" });
  assert.deepEqual(buildKeyInputPayload({ key: "Enter", code: "Enter" }, "c1"), {
    cid: "c1",
    type: "key",
    key: "Enter",
    code: "Enter",
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
  });

  // 2) 接管态交互转发与非接管态拦截
  const { doc, win } = createFakeDom();
  const store = createAppStore({
    doc,
    win,
    themeStorage: createMemoryStorage(),
    initialState: { user: { id: "u7", role: "user" }, cid: "conv-input" },
  });
  const overlays = createOverlayManager({ doc, win, autoAttach: true });
  const host = doc.createElement("div");
  doc.body.appendChild(host);

  const forwardedInputs = [];
  const releaseCalls = [];
  const beaconCalls = [];
  let force403OnNextInput = false;

  const mockApi = {
    openTaskStream(_cid, opts) {
      opts.onStatus?.("open", {});
      opts.onEvent?.({
        event: "frame",
        data: { dataUrl: "data:image/jpeg;base64,FRAME", width: 1280, height: 800 },
      });
      return { abort() {}, done: Promise.resolve() };
    },
    async takeoverTask({ cid }) {
      return { ok: true, cid, leaseOwner: "u7" };
    },
    async releaseTask({ cid }) {
      releaseCalls.push(cid);
      return { ok: true };
    },
    async sendTaskInput(payload) {
      if (force403OnNextInput) {
        force403OnNextInput = false;
        throw new ApiError("租约已失效", { status: 403, code: "FORBIDDEN" });
      }
      forwardedInputs.push(payload);
      return { ok: true };
    },
    async stopGeneration() {
      return { ok: true };
    },
  };

  const taskPanel = createTaskPanel({
    container: host,
    store,
    overlays,
    api: mockApi,
    doc,
    win,
    wheelThrottleMs: 10,
    sendBeaconImpl: (url, body) => {
      beaconCalls.push({ url, body });
      return true;
    },
  });

  taskPanel.open({ cid: "conv-input" });
  host.querySelector(".gem-task-frame-img")._rect = { left: 0, top: 0, width: 640, height: 400 };

  // 非接管态严禁转发任何输入
  assert.equal(taskPanel.handlePointerDown({ clientX: 320, clientY: 200, button: 0 }).accepted, false);
  assert.equal((await taskPanel.handleKeyDown({ key: "a" })).sent, false);
  assert.equal(forwardedInputs.length, 0);

  // 点击接管后依次转发点击、双击、拖拽、滚轮、按键与粘贴
  await taskPanel.takeover();
  host.querySelector(".gem-task-frame-img")._rect = { left: 0, top: 0, width: 640, height: 400 }; // 精确 2x 缩放

  // 点击 (320, 200) -> 视口 (640, 400)
  taskPanel.handlePointerDown({ pointerId: 1, clientX: 320, clientY: 200, button: 0 });
  await taskPanel.handlePointerUp({ pointerId: 1, clientX: 320, clientY: 200, button: 0, detail: 1 });

  // 双击 (160, 100) -> 视口 (320, 200), clickCount: 2
  taskPanel.handlePointerDown({ pointerId: 11, clientX: 160, clientY: 100, button: 0 });
  await taskPanel.handlePointerUp({ pointerId: 11, clientX: 160, clientY: 100, button: 0, detail: 2 });

  // 拖拽 (100, 100) -> (200, 150) => 视口 (200, 200) -> (400, 300)
  taskPanel.handlePointerDown({ pointerId: 2, clientX: 100, clientY: 100, button: 0 });
  taskPanel.handlePointerMove({ pointerId: 2, clientX: 150, clientY: 125 });
  await taskPanel.handlePointerUp({ pointerId: 2, clientX: 200, clientY: 150, button: 0 });

  // 滚轮合流
  const w1 = taskPanel.handleWheel({ clientX: 320, clientY: 200, deltaX: 0, deltaY: 60 });
  const w2 = taskPanel.handleWheel({ clientX: 320, clientY: 200, deltaX: 10, deltaY: 40 });
  await Promise.all([w1, w2]);

  // 键盘按键 + 剪贴板粘贴
  await taskPanel.handleKeyDown({ key: "Enter", code: "Enter" });
  await taskPanel.handlePaste({ clipboardData: { getData: () => "粘贴测试文本" } });

  assert.equal(forwardedInputs.length, 6);
  assert.deepEqual(forwardedInputs[0], { cid: "conv-input", type: "click", x: 640, y: 400, button: "left", clickCount: 1 });
  assert.deepEqual(forwardedInputs[1], { cid: "conv-input", type: "click", x: 320, y: 200, button: "left", clickCount: 2 });
  assert.deepEqual(forwardedInputs[2], {
    cid: "conv-input",
    type: "drag",
    fromX: 200,
    fromY: 200,
    toX: 400,
    toY: 300,
    x: 400,
    y: 300,
    button: "left",
  });
  assert.deepEqual(forwardedInputs[3], { cid: "conv-input", type: "wheel", x: 640, y: 400, deltaX: 10, deltaY: 100 });
  assert.equal(forwardedInputs[4].type, "key");
  assert.equal(forwardedInputs[4].key, "Enter");
  assert.deepEqual(forwardedInputs[5], { cid: "conv-input", type: "paste", text: "粘贴测试文本" });

  // 验证 403 FORBIDDEN 租约失效自动回退只读态
  force403OnNextInput = true;
  const lostRes = await taskPanel.handleKeyDown({ key: "x" });
  assert.equal(lostRes.sent, false);
  assert.equal(lostRes.reason, "lease_lost");
  assert.equal(taskPanel.getState().takeoverActive, false);

  // 3) 多路径自动释放接管锁（严格单飞去重，绝不误关下层）
  // 3a. 点击关闭按钮自动释放锁（单飞去重）
  await taskPanel.takeover();
  const beforeCloseBtnRelease = releaseCalls.length;
  host.querySelector('[data-task-action="close"]').click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(taskPanel.getState().open, false);
  assert.equal(releaseCalls.length, beforeCloseBtnRelease + 1);

  // 3b. 存在更高优先级 popover 时按 Esc 仅关 popover，不关 Task 面板
  taskPanel.open({ cid: "conv-input" });
  await taskPanel.takeover();
  let popClosed = false;
  overlays.register({ id: "temp-pop", type: OVERLAY_TYPES.POPOVER, onClose: () => { popClosed = true; } });
  await overlays.handleKeydown({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  assert.equal(popClosed, true);
  assert.equal(taskPanel.getState().open, true);
  assert.equal(taskPanel.getState().takeoverActive, true);

  // 再次按 Esc 关闭 Task 面板并释放锁（单飞仅调用 1 次）
  const beforeEscRelease = releaseCalls.length;
  await overlays.handleKeydown({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  assert.equal(taskPanel.getState().open, false);
  assert.equal(releaseCalls.length, beforeEscRelease + 1);

  // 3c. 切换页面（store.setView）自动释放
  taskPanel.open({ cid: "conv-input" });
  await taskPanel.takeover();
  const beforeViewRelease = releaseCalls.length;
  store.setView("images");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(taskPanel.getState().open, false);
  assert.equal(releaseCalls.length, beforeViewRelease + 1);

  // 3c. 切换会话（store.setActiveConversation）自动释放
  store.setView("chat");
  taskPanel.open({ cid: "conv-input" });
  await taskPanel.takeover();
  const beforeConvRelease = releaseCalls.length;
  store.setActiveConversation("conv-other");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(taskPanel.getState().open, false);
  assert.equal(releaseCalls.length, beforeConvRelease + 1);

  // 3d. pagehide 通过 sendBeacon 兜底释放
  taskPanel.open({ cid: "conv-other" });
  await taskPanel.takeover();
  win.dispatchEvent("pagehide");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(taskPanel.getState().open, false);
  assert.equal(beaconCalls.length, 1);
  assert.equal(beaconCalls[0].url, "/api/gemini/task/release");

  // 3e. 暂停任务按钮
  taskPanel.open({ cid: "conv-other" });
  const pauseRes = await taskPanel.pauseTask();
  assert.equal(pauseRes.ok, true);
  assert.equal(taskPanel.getState().paused, true);

  await taskPanel.close({ reason: "cleanup" });
  taskPanel.destroy();
  overlays.destroy();
  store.destroy();
});

// ============================================================================
// 测试组 8：M11 全量文件静态安全、禁用 API 与解耦边界合规扫描
// ============================================================================
test("8. M11 源码静态合规扫描（零 TODO/FIXME、零原生弹窗/离开拦截、零重复全局 Esc 监听、零旧架构/禁止兄弟导入）", async () => {
  const m11Files = [
    path.join(WEB_ROOT, "src/features/composer.js"),
    path.join(WEB_ROOT, "src/features/task-panel.js"),
    path.join(WEB_ROOT, "src/styles/composer-task.css"),
  ];

  const forbiddenPatterns = [
    { name: "TODO stub", re: /\bTODO\b/ },
    { name: "FIXME stub", re: /\bFIXME\b/ },
    { name: "beforeunload", re: /beforeunload/i },
    { name: "window.alert", re: /\b(?:window\.)?alert\s*\(/ },
    { name: "window.confirm", re: /\b(?:window\.)?confirm\s*\(/ },
    { name: "window.prompt", re: /\b(?:window\.)?prompt\s*\(/ },
    { name: "global keydown listener", re: /\b(?:window|win|document|doc)\.addEventListener\s*\(\s*["']keydown["']/ },
    { name: "document.onkeydown", re: /\b(?:document|doc|window|win)\.onkeydown\b/ },
    { name: "base64 file upload", re: /fileToBase64|readAsDataURL|inlineFiles/ },
    { name: "legacy external worker", re: /cloudflare-worker|gemini-relay\.inc\.re/ },
    { name: "forbidden sibling import", re: /from\s+["'][^"']*(canvas-drawer|genui-sandbox|media-gallery|lightbox|turn-renderer|markdown-katex|sidebar|admin-console)[^"']*["']/ },
  ];

  for (const filePath of m11Files) {
    const content = await fs.readFile(filePath, "utf8");
    assert.ok(content.length > 200, `文件 ${filePath} 内容不应为空`);
    for (const rule of forbiddenPatterns) {
      assert.equal(
        rule.re.test(content),
        false,
        `${path.basename(filePath)} 违规命中规则: ${rule.name}`,
      );
    }
  }

  // 确认样式表保留 @property 氛围光效定义与加载态样式
  const cssContent = await fs.readFile(path.join(WEB_ROOT, "src/styles/composer-task.css"), "utf8");
  assert.ok(cssContent.includes("@property --lm-glow-base"));
  assert.ok(cssContent.includes(".lm-glow.mode-task"));
  assert.ok(cssContent.includes(".gem-task-viewport.is-takeover"));
  assert.ok(cssContent.includes(".gem-task-loading-ico"));
});

// ============================================================================
// 测试组 9：实盘审计 5 项定向修复回归验证（原地刷新、在途接管释放、跨会话切换、畸形草稿过滤与 lease 事件）
// ============================================================================
test("9. 回归验证：上传进度保活输入框、Task 高频帧原地刷新保焦点与浮层序、在途接管补发释放、跨会话换锁与畸形草稿过滤", async () => {
  // 1) Composer：上传进度原地刷新不重建 textarea（保障中文 IME 组合态），且恢复草稿自动过滤无 uploadPath 畸形项
  {
    const { doc, win } = createFakeDom();
    const storage = createMemoryStorage();
    const drafts = createDraftStore({ storage });
    // 写入包含无 uploadPath 畸形附件与正常附件的草稿
    drafts.saveDraft("conv-malformed", {
      text: "",
      attachments: [
        { uploadId: "u_bad", name: "broken.pdf", size: 100, status: "uploaded" },
      ],
    });
    const store = createAppStore({
      doc,
      win,
      themeStorage: createMemoryStorage(),
      initialState: { user: { id: "u9", role: "user" }, cid: "conv-malformed" },
    });
    const overlays = createOverlayManager({ doc, win, autoAttach: true });
    const container = doc.createElement("div");
    doc.body.appendChild(container);

    let activeUpload = null;
    const mockApi = {
      uploadFileStream(file, opts) {
        const d = createDeferred();
        activeUpload = { opts, resolve: d.resolve };
        return {
          uploadId: opts.uploadId,
          promise: d.promise,
          cancel: async () => {},
        };
      },
      cancelFileUpload: async () => ({ ok: true }),
      stopGeneration: async () => ({ ok: true }),
    };

    const composer = createComposer({
      container,
      store,
      drafts,
      overlays,
      api: mockApi,
      doc,
      win,
      draftDebounceMs: 0,
    });

    // 无 uploadPath 的异常草稿附件被过滤，避免 canSubmit() 误为 true 却发出空 uploads
    assert.equal(composer.getState().attachments.length, 0);
    assert.equal(composer.canSubmit(), false);

    // 发起流式上传后聚焦 textarea，触发多次 onProgress，校验 textarea 实例与焦点均未被重建
    const p = composer.enqueueFiles([makeFakeFile("doc.pdf", "pdf", "application/pdf", { size: 4096 })]);
    const taBefore = container.querySelector("textarea");
    assert.ok(taBefore);
    taBefore.focus();
    assert.equal(doc.activeElement, taBefore);

    activeUpload.opts.onProgress({ percent: 35, label: formatUploadProgress(35) });
    activeUpload.opts.onProgress({ percent: 78, label: formatUploadProgress(78) });

    const taAfter = container.querySelector("textarea");
    assert.equal(taAfter, taBefore);
    assert.equal(doc.activeElement, taBefore);
    const subEl = container.querySelector(".gem-attach-sub");
    const fillEl = container.querySelector(".gem-attach-progress-fill");
    assert.equal(subEl.textContent, formatUploadProgress(78));
    assert.equal(fillEl.style.width, "78%");

    activeUpload.resolve({
      ok: true,
      uploadId: activeUpload.opts.uploadId,
      uploadPath: "/contrib_service/files/doc_009",
      name: "doc.pdf",
      mimeType: "application/pdf",
      size: 4096,
    });
    await p;
    assert.equal(composer.canSubmit(), true);

    composer.destroy();
    overlays.destroy();
    store.destroy();
  }

  // 2) TaskPanel：高频帧原地更新不销毁 viewportEl/frameImgEl、保焦点与拖拽不中断、不漂移 overlay seq；兼容 lease 事件与扩展词表
  {
    const { doc, win } = createFakeDom();
    const store = createAppStore({
      doc,
      win,
      themeStorage: createMemoryStorage(),
      initialState: { user: { id: "u9", role: "user" }, cid: "conv-a" },
    });
    const overlays = createOverlayManager({ doc, win, autoAttach: true });
    const host = doc.createElement("div");
    doc.body.appendChild(host);

    let streamCallbacks = null;
    const forwarded = [];
    const releasedCids = [];
    const takeoverDeferreds = [];

    const mockApi = {
      openTaskStream(cid, opts) {
        streamCallbacks = { cid, opts };
        opts.onStatus?.("open", {});
        opts.onEvent?.({
          event: "frame",
          data: { dataUrl: "data:image/jpeg;base64,FRAME_1", width: 1280, height: 800, title: "页面1" },
        });
        return { abort() {}, done: Promise.resolve() };
      },
      takeoverTask({ cid }) {
        const d = createDeferred();
        takeoverDeferreds.push({ cid, deferred: d });
        return d.promise;
      },
      async releaseTask({ cid }) {
        releasedCids.push(cid);
        return { ok: true };
      },
      async sendTaskInput(payload) {
        forwarded.push(payload);
        return { ok: true };
      },
      async stopGeneration() {
        return { ok: true };
      },
    };

    const taskPanel = createTaskPanel({
      container: host,
      store,
      overlays,
      api: mockApi,
      doc,
      win,
    });

    taskPanel.open({ cid: "conv-a" });
    const tkPromise = taskPanel.takeover();
    takeoverDeferreds.shift().deferred.resolve({ ok: true, cid: "conv-a", leaseOwner: "u9" });
    await tkPromise;

    // 校验扩展词表状态徽章：正在接管操作
    assert.equal(host.querySelector(".gem-task-status-label").textContent, "正在接管操作");

    // 在 Task 面板上方注册另一个同优先级 DRAWER（模拟移动端侧边抽屉），校验后续高频帧不会让 Task 面板 seq 越顶
    let otherDrawerClosed = false;
    overlays.register({
      id: "sibling-mobile-drawer",
      type: OVERLAY_TYPES.DRAWER,
      onClose: () => {
        otherDrawerClosed = true;
      },
    });
    const taskSeqBefore = overlays.getStack().find((e) => e.id === TASK_PANEL_OVERLAY_ID)?.seq;

    const vpBefore = host.querySelector(".gem-task-viewport");
    const imgBefore = host.querySelector(".gem-task-frame-img");
    imgBefore._rect = { left: 0, top: 0, width: 640, height: 400 };
    vpBefore.focus();
    assert.equal(doc.activeElement, vpBefore);

    // 拖拽开始 -> 中途插入高频帧 -> 拖拽结束仍准确产出 drag
    taskPanel.handlePointerDown({ pointerId: 7, clientX: 100, clientY: 100, button: 0 });
    streamCallbacks.opts.onEvent({
      event: "frame",
      data: { dataUrl: "data:image/jpeg;base64,FRAME_2", width: 1280, height: 800, title: "页面2" },
    });
    streamCallbacks.opts.onEvent({
      event: "frame",
      data: { dataUrl: "data:image/jpeg;base64,FRAME_3", width: 1280, height: 800, title: "页面3" },
    });
    taskPanel.handlePointerMove({ pointerId: 7, clientX: 180, clientY: 160 });
    await taskPanel.handlePointerUp({ pointerId: 7, clientX: 220, clientY: 180, button: 0 });

    assert.equal(host.querySelector(".gem-task-viewport"), vpBefore);
    assert.equal(host.querySelector(".gem-task-frame-img"), imgBefore);
    assert.equal(imgBefore.src, "data:image/jpeg;base64,FRAME_3");
    assert.equal(imgBefore.alt, "页面3");
    assert.equal(doc.activeElement, vpBefore);
    assert.equal(forwarded.length, 1);
    assert.equal(forwarded[0].type, "drag");

    // 验证 overlay seq 未漂移，Esc 先关上层 sibling-mobile-drawer 而非 Task 面板
    const taskSeqAfter = overlays.getStack().find((e) => e.id === TASK_PANEL_OVERLAY_ID)?.seq;
    assert.equal(taskSeqAfter, taskSeqBefore);
    await overlays.handleKeydown({ key: "Escape", preventDefault() {}, stopPropagation() {} });
    assert.equal(otherDrawerClosed, true);
    assert.equal(taskPanel.getState().open, true);

    // 校验 SSE event: lease 释放事件平滑回退只读并提示“已交还 AI 继续”
    streamCallbacks.opts.onEvent({
      event: "lease",
      data: { active: false, released: true },
    });
    assert.equal(taskPanel.getState().takeoverActive, false);
    assert.ok(overlays.getActiveToasts().some((t) => t.message === "已交还 AI 继续"));

    // 3) 跨会话直接 open({ cid: "conv-b" })：自动释放 conv-a 接管锁并清空旧帧与接管态
    const tk2 = taskPanel.takeover();
    takeoverDeferreds.shift().deferred.resolve({ ok: true, cid: "conv-a", leaseOwner: "u9" });
    await tk2;
    assert.equal(taskPanel.getState().takeoverActive, true);

    const releaseBeforeSwitch = releasedCids.length;
    // 暂时拦截下一轮 openTaskStream 使其不立即推帧，以便断言旧帧已清空
    const origOpen = mockApi.openTaskStream;
    mockApi.openTaskStream = (cid, opts) => {
      streamCallbacks = { cid, opts };
      return { abort() {}, done: Promise.resolve() };
    };
    taskPanel.open({ cid: "conv-b" });
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(taskPanel.getState().cid, "conv-b");
    assert.equal(taskPanel.getState().takeoverActive, false);
    assert.equal(taskPanel.getState().frameUrl, "");
    assert.equal(releasedCids.length, releaseBeforeSwitch + 1);
    assert.equal(releasedCids.at(-1), "conv-a");
    mockApi.openTaskStream = origOpen;

    // 4) 在途 takeover() 期间关闭面板：早期 release 发出后，待迟到的 takeoverTask resolve 时必须补发幂等 releaseTask
    const inFlightTk = taskPanel.takeover();
    const pendingTk = takeoverDeferreds.shift();
    assert.equal(pendingTk.cid, "conv-b");

    const releaseBeforeInFlightClose = releasedCids.length;
    await taskPanel.close({ reason: "user_closed_while_taking_over" });
    assert.equal(releasedCids.length, releaseBeforeInFlightClose + 1);
    assert.equal(releasedCids.at(-1), "conv-b");

    // 模拟 takeoverTask 在早期 release 之后才到达服务端并成功建租
    pendingTk.deferred.resolve({ ok: true, cid: "conv-b", leaseOwner: "u9" });
    const lateResult = await inFlightTk;
    assert.equal(lateResult.ok, false);
    assert.equal(taskPanel.getState().takeoverActive, false);
    // 必须补发第 2 次幂等 releaseTask 防止远端租约泄漏
    assert.equal(releasedCids.length, releaseBeforeInFlightClose + 2);
    assert.equal(releasedCids.at(-1), "conv-b");

    taskPanel.destroy();
    overlays.destroy();
    store.destroy();
  }
});

test("Group2-#9: cancelQueue sends strictly 1 stop request, never claims cancelled on failure, preserves requestId for retry, and taskPanel pause distinguishes local vs server stop", async () => {
  const { doc, win } = createFakeDom();
  const store = createAppStore({
    doc,
    win,
    themeStorage: createMemoryStorage(),
    initialState: { user: { id: "u9b", role: "user" }, cid: "conv-q9" },
  });
  const drafts = createDraftStore({ storage: createMemoryStorage() });
  const overlays = createOverlayManager({ doc, win, autoAttach: true });

  const container = doc.createElement("div");
  const taskHost = doc.createElement("div");
  doc.body.appendChild(container);
  doc.body.appendChild(taskHost);

  const stopRequests = [];
  let failStopWith = null;
  const mockApi = {
    uploadFileStream: () => ({ uploadId: "u", promise: Promise.resolve({}), cancel: async () => {} }),
    cancelFileUpload: async () => ({ ok: true }),
    async stopGeneration(payload) {
      stopRequests.push(payload);
      if (failStopWith) {
        throw failStopWith;
      }
      return { ok: true, stopped: true };
    },
    openTaskStream: () => ({ abort() {}, done: Promise.resolve() }),
    takeoverTask: async () => ({ ok: true }),
    releaseTask: async () => ({ ok: true }),
    forwardTaskInput: async () => ({ ok: true }),
  };

  // Case A: When parent provides onCancelQueue (exact pattern of main.js:3668), 1 click MUST send strictly 1 stopGeneration request!
  const composer = createComposer({
    container,
    store,
    drafts,
    overlays,
    api: mockApi,
    doc,
    win,
    onCancelQueue: async ({ requestId, cid }) => {
      await mockApi.stopGeneration({ requestId, cid });
      return { ok: true, cancelled: true, localStopped: true, serverStopped: true, requestId, cid };
    },
    onStop: async ({ requestId, cid }) => {
      try {
        await mockApi.stopGeneration({ requestId, cid });
        return { ok: true, localStopped: true, serverStopped: true, requestId, cid };
      } catch (err) {
        return { ok: false, localStopped: true, serverStopped: false, requestId, cid, error: err };
      }
    },
  });

  store.beginStream({ userId: "u9b", cid: "conv-q9", requestId: "req-q-001" });
  store.setQueueState({ userId: "u9b", cid: "conv-q9", requestId: "req-q-001", position: 2, aheadCount: 2 });

  const resOk = await composer.cancelQueue();
  assert.equal(stopRequests.length, 1, "one cancel click MUST send strictly 1 stopGeneration request (no duplicate call!)");
  assert.equal(resOk.cancelled, true);
  assert.equal(resOk.serverStopped, true);
  assert.equal(store.getState().queueState, null);

  // Case B: Server rejects/times out cancelQueue -> MUST NOT claim cancelled=true, MUST preserve original requestId for retry!
  stopRequests.length = 0;
  failStopWith = new Error("504 Gateway Timeout");
  store.beginStream({ userId: "u9b", cid: "conv-q9", requestId: "req-q-002" });
  store.setQueueState({ userId: "u9b", cid: "conv-q9", requestId: "req-q-002", position: 4, aheadCount: 4 });

  const resFail = await composer.cancelQueue();
  assert.equal(stopRequests.length, 1, "failed cancel MUST still send strictly 1 request (no fallback duplicate!)");
  assert.equal(resFail.cancelled, false, "MUST NOT claim cancelled=true when server rejected/timed out");
  assert.equal(resFail.serverStopped, false);
  assert.equal(store.getState().queueState?.requestId, "req-q-002", "MUST preserve original requestId so user can retry & reconcile");

  // Retry after network recovers -> reuses EXACT same req-q-002 and succeeds!
  failStopWith = null;
  const resRetry = await composer.cancelQueue();
  assert.equal(stopRequests.length, 2);
  assert.equal(stopRequests[1].requestId, "req-q-002", "retry MUST reconcile with original requestId");
  assert.equal(resRetry.cancelled, true);
  assert.equal(resRetry.serverStopped, true);
  assert.equal(store.getState().queueState, null);

  // Case C: Normal stopGeneration when server rejects -> distinguishes localStopped=true vs serverStopped=false, no duplicate request!
  stopRequests.length = 0;
  failStopWith = new Error("Offline");
  store.beginStream({ userId: "u9b", cid: "conv-q9", requestId: "req-s-003" });
  const stopFailRes = await composer.stopGeneration();
  assert.equal(stopRequests.length, 1, "failed stopGeneration must NOT issue duplicate fallback call");
  assert.equal(stopFailRes.localStopped, true);
  assert.equal(stopFailRes.serverStopped, false);

  // Case D: Task panel pauseTask when server stop fails -> MUST NOT mark paused=true or toast fake '任务已暂停'!
  const taskPanel = createTaskPanel({
    container: taskHost,
    store,
    overlays,
    api: mockApi,
    doc,
    win,
    onPauseTask: async ({ requestId, cid }) => {
      try {
        await mockApi.stopGeneration({ requestId, cid });
        return { ok: true, localStopped: true, serverStopped: true, requestId, cid };
      } catch (err) {
        return { ok: false, localStopped: true, serverStopped: false, requestId, cid, error: err };
      }
    },
  });
  taskPanel.open({ cid: "conv-q9" });
  store.beginStream({ userId: "u9b", cid: "conv-q9", requestId: "req-t-004" });
  const pauseFail = await taskPanel.pauseTask();
  assert.equal(pauseFail.ok, false);
  assert.equal(pauseFail.serverStopped, false);
  assert.equal(taskPanel.getState().paused, false, "taskPanel must NOT claim paused when server stop failed");
  assert.equal(
    overlays.getActiveToasts().some((t) => t.message === "任务已暂停"),
    false,
    "must NOT toast fake success on failed pause"
  );

  // When server succeeds -> pauseTask succeeds cleanly with single toast
  failStopWith = null;
  const pauseOk = await taskPanel.pauseTask();
  assert.equal(pauseOk.ok, true);
  assert.equal(pauseOk.serverStopped, true);
  assert.equal(taskPanel.getState().paused, true);

  taskPanel.destroy();
  composer.destroy();
  overlays.destroy();
  store.destroy();
});
