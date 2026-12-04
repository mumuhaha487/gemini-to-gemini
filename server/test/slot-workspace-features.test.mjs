import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import { DEFAULT_MAX_UPLOAD_BYTES } from "../src/upload-stream-relay.mjs";
import { signMediaToken, verifyMediaToken } from "../src/relay-provider.mjs";
import { normalizeExtractedTurn } from "../src/turn-extractor.mjs";
import {
  GEMINI_FEATURE_URLS,
  LIBRARY_FILTERS,
  SCHEDULED_STATUS_FILTERS,
  STUDIO_ASPECT_RATIOS,
  STUDIO_IMAGE_STYLES,
  assertWorkspaceNavigationAllowed,
  attachNotebookSource,
  buildStudioImagePrompt,
  classifyWorkspaceError,
  createGem,
  createNotebook,
  createSavedInfo,
  createScheduledTask,
  deleteGem,
  deleteSavedInfo,
  deleteScheduledTask,
  generateStudioImage,
  getDailyBrief,
  getImagesStudio,
  getLibrary,
  listExtensions,
  listGems,
  listNotebooks,
  listSavedInfo,
  listScheduledTasks,
  normalizeDailyBriefDto,
  normalizeExtensionDto,
  normalizeGemDto,
  normalizeLibraryFilter,
  normalizeLibraryItem,
  normalizeNotebookDto,
  normalizeSavedInfoDto,
  normalizeScheduledStatusFilter,
  normalizeScheduledTaskDto,
  normalizeStudioImageParams,
  refreshDailyBrief,
  toggleExtension,
  updateGem,
  updateSavedInfo,
  updateScheduledTask,
  upsertSavedInfo,
} from "../src/slot-workspace-features.mjs";
import {
  DEFAULT_TASK_VIEWPORT,
  createTaskBrowserController,
  disposeTaskBrowser,
  forwardTaskInput,
  getTaskBrowserState,
  isTaskNavigationFrozen,
  mapProportionalPoint,
  normalizeTaskInputPayload,
  releaseTask,
  takeoverTask,
} from "../src/slot-task-browser.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SRC_DIR = path.resolve(__dirname, "../src");
const TEST_SECRET_HEX = crypto.randomBytes(32).toString("hex");

let tempDataDir = "";

before(() => {
  tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-m05-test-"));
  process.env.DATA_DIR = tempDataDir;
});

after(async () => {
  await disposeTaskBrowser("slot-default-1");
  await disposeTaskBrowser("slot-task-1");
  if (tempDataDir && fs.existsSync(tempDataDir)) {
    try {
      fs.rmSync(tempDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {}
  }
});

function createMockRuntime({
  slotId = "slot-test-1",
  page = null,
  context = null,
  tempCids = new Set(),
  loginLocked = false,
  queuePosition = null,
} = {}) {
  let activeLease = null;
  const abortedRequests = new Map();
  const clearedAborts = [];
  const invalidatedCids = [];
  const signedTokens = [];

  const runtime = {
    slotId,
    page,
    context,
    _loginLocked: loginLocked,
    _setLease(lease) {
      activeLease = lease;
    },
    _abortedRequests: abortedRequests,
    _clearedAborts: clearedAborts,
    _invalidatedCids: invalidatedCids,
    _signedTokens: signedTokens,
    getProxyUrl() {
      return "socks5h://127.0.0.1:10808";
    },
    async ensureReady() {},
    async enqueue(taskFn, opts = {}) {
      if (opts?.signal?.aborted) {
        const err = new Error("aborted");
        err.name = "AbortError";
        throw err;
      }
      if (queuePosition && typeof opts?.onQueueUpdate === "function") {
        opts.onQueueUpdate(queuePosition);
      }
      return taskFn();
    },
    async getGoogleCookieHeader() {
      return "SID=test-cookie-redacted";
    },
    signMediaToken(userId, meta = {}) {
      const signed = signMediaToken({
        userId,
        slotId,
        url: meta.url,
        kind: meta.kind || "image",
        filename: meta.filename,
        mimeType: meta.mimeType,
        ttlMs: meta.ttlMs,
        secretHex: TEST_SECRET_HEX,
      });
      signedTokens.push({ userId, slotId, meta, signed });
      return signed;
    },
    registerAbort(requestId, controller) {
      abortedRequests.set(requestId, controller);
    },
    abortRequest(requestId) {
      const ctrl = abortedRequests.get(requestId);
      if (!ctrl) return false;
      ctrl.abort();
      return true;
    },
    clearAbort(requestId) {
      abortedRequests.delete(requestId);
      clearedAborts.push(requestId);
    },
    invalidateConvCache(cid) {
      invalidatedCids.push(cid);
    },
    isTempSession(cid) {
      return tempCids.has(cid);
    },
    isLoginLocked() {
      return Boolean(runtime._loginLocked);
    },
    acquireTaskLease(userId, cid, ttlMs = 120_000) {
      const now = Date.now();
      if (activeLease && activeLease.expiresAt > now && activeLease.userId !== userId) {
        return { ok: false };
      }
      activeLease = {
        ok: true,
        userId,
        cid: String(cid || ""),
        acquiredAt: now,
        expiresAt: now + ttlMs,
      };
      return { ...activeLease };
    },
    releaseTaskLease(userId, cid, force = false) {
      if (!activeLease) return { released: true };
      if (!force && activeLease.userId !== userId) return { released: false };
      activeLease = null;
      return { released: true };
    },
    getTaskLease() {
      return activeLease ? { ...activeLease } : null;
    },
  };
  return runtime;
}

function createScriptedPage(handler) {
  let currentUrl = "https://gemini.google.com/app";
  const visitedUrls = [];
  const actions = [];
  let viewport = { width: 1280, height: 800 };

  return {
    visitedUrls,
    actions,
    setViewport(vp) {
      viewport = { ...vp };
    },
    url() {
      return currentUrl;
    },
    viewportSize() {
      return { ...viewport };
    },
    async title() {
      return "Gemini Task Sandbox";
    },
    async goto(targetUrl) {
      visitedUrls.push(targetUrl);
      currentUrl = targetUrl;
    },
    async waitForTimeout() {},
    async evaluate(fn, arg) {
      return handler({ url: currentUrl, fn, arg });
    },
    async screenshot(opts) {
      actions.push({ kind: "screenshot", opts });
      return Buffer.from("fake-jpeg-frame-bytes", "utf8");
    },
    mouse: {
      async click(x, y, opts) {
        actions.push({ kind: "click", x, y, opts });
      },
      async dblclick(x, y, opts) {
        actions.push({ kind: "dblclick", x, y, opts });
      },
      async move(x, y, opts) {
        actions.push({ kind: "move", x, y, opts });
        if (handler && typeof handler === "object" && handler.failMoveAt && x === handler.failMoveAt.x) {
          throw new Error("simulated move error");
        }
      },
      async down(opts) {
        actions.push({ kind: "down", opts });
      },
      async up(opts) {
        actions.push({ kind: "up", opts });
      },
      async wheel(dx, dy) {
        actions.push({ kind: "wheel", dx, dy });
      },
    },
    keyboard: {
      async press(chord) {
        actions.push({ kind: "press", chord });
      },
      async type(text) {
        actions.push({ kind: "type", text });
      },
      async insertText(text) {
        actions.push({ kind: "insertText", text });
      },
    },
  };
}

function createMockSsePair({ writableNeedDrain = false } = {}) {
  const req = new EventEmitter();
  const res = new EventEmitter();
  res.headers = {};
  res.chunks = [];
  res.writableEnded = false;
  res.destroyed = false;
  res.writableNeedDrain = writableNeedDrain;
  res.setHeader = (k, v) => {
    res.headers[k.toLowerCase()] = v;
  };
  res.flushHeaders = () => {
    res.flushed = true;
  };
  res.write = (chunk) => {
    res.chunks.push(String(chunk));
    return !res.writableNeedDrain;
  };
  res.end = () => {
    res.writableEnded = true;
    res.emit("close");
  };
  return { req, res };
}

function parseSseChunks(chunks) {
  const raw = chunks.join("");
  const events = [];
  let heartbeats = 0;
  for (const block of raw.split("\n\n")) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    if (trimmed === ": keep-alive") {
      heartbeats += 1;
      continue;
    }
    let eventName = "message";
    let dataLine = "";
    for (const line of trimmed.split("\n")) {
      if (line.startsWith("event:")) eventName = line.slice(6).trim();
      if (line.startsWith("data:")) dataLine += line.slice(5).trim();
    }
    if (dataLine) {
      events.push({ event: eventName, data: JSON.parse(dataLine) });
    }
  }
  return { events, heartbeats };
}

// ============================================================================
// 1. Library Aggregation & DTO Normalization
// ============================================================================

test("getLibrary aggregates /library and history, excludes temp sessions, signs M01 tokens, and filters all 6 enums", async () => {
  const page = createScriptedPage(() => [
    {
      kind: "image",
      title: "夕阳海滩",
      upstreamUrl: "https://lh3.googleusercontent.com/gg/img-sunset-1",
      width: 1024,
      height: 1024,
      cid: "c_hist_1",
    },
    {
      kind: "video",
      title: "海浪航拍",
      upstreamUrl: "https://lh3.googleusercontent.com/gg/vid-wave-1",
      posterUrl: "https://lh3.googleusercontent.com/gg/vid-poster-1",
      durationSec: 12,
      cid: "c_hist_2",
    },
    {
      kind: "audio",
      title: "钢琴独奏",
      upstreamUrl: "https://lh3.googleusercontent.com/gg/aud-piano-1",
      durationSec: 45,
      cid: "c_hist_3",
    },
    {
      kind: "canvas",
      title: "React 仪表盘",
      canvasId: "cv_dash_1",
      language: "tsx",
      cid: "c_hist_4",
    },
    {
      kind: "image",
      title: "不应暴露的临时图",
      upstreamUrl: "https://lh3.googleusercontent.com/gg/temp-secret",
      cid: "c_temp_99",
    },
    {
      kind: "image",
      title: "非法外链图",
      upstreamUrl: "https://evil.example.com/steal.png",
      cid: "c_hist_5",
    },
    {
      kind: "image",
      title: "旧版base64图",
      upstreamUrl: "data:image/png;base64,AAAA",
      cid: "c_hist_6",
    },
  ]);

  const runtime = createMockRuntime({
    slotId: "slot-lib-1",
    page,
    tempCids: new Set(["c_temp_99"]),
  });

  const historyItems = [
    {
      kind: "document",
      title: "季度产品路线图.pdf",
      subtitle: "PDF 文档",
      cid: "c_hist_doc",
    },
    {
      kind: "document",
      title: "临时对话草稿",
      cid: "c_temp_99",
    },
  ];

  const allRes = await getLibrary(runtime, { userId: "user-a", filter: "all", historyItems });
  assert.equal(page.visitedUrls[0], GEMINI_FEATURE_URLS.library);
  assert.equal(allRes.ok, true);
  assert.equal(allRes.filter, "all");
  assert.deepEqual(allRes.counts, { all: 5, image: 1, video: 1, audio: 1, document: 1, canvas: 1 });
  assert.equal(allRes.items.length, 5);
  // Temp session items and untrusted/data URLs must be stripped
  assert.equal(allRes.items.some((it) => it.cid === "c_temp_99"), false);

  const imgItem = allRes.items.find((it) => it.kind === "image");
  assert.match(imgItem.streamUrl, /^\/api\/gemini\/media\/[A-Za-z0-9_-]+$/);
  assert.equal(imgItem.cid, "c_hist_1");
  const token = imgItem.streamUrl.replace("/api/gemini/media/", "");
  const payload = verifyMediaToken(token, { secretHex: TEST_SECRET_HEX });
  assert.equal(payload.u, "user-a");
  assert.equal(payload.s, "slot-lib-1");
  assert.equal(payload.url, "https://lh3.googleusercontent.com/gg/img-sunset-1");

  // Verify every fixed filter enum works
  for (const kind of LIBRARY_FILTERS.filter((k) => k !== "all")) {
    const filtered = await getLibrary(runtime, { userId: "user-a", filter: kind, historyItems });
    assert.equal(filtered.filter, kind);
    assert.equal(filtered.items.length, 1);
    assert.equal(filtered.items[0].kind, kind);
  }

  // Invalid filter & missing userId
  assert.throws(() => normalizeLibraryFilter("invalid_kind"), (err) => err.status === 400 && err.code === "UNSUPPORTED_FILE");
  await assert.rejects(() => getLibrary(runtime, { userId: "", filter: "all" }), (err) => err.status === 403 && err.code === "FORBIDDEN");
  assert.equal(normalizeLibraryItem({ kind: "image", upstreamUrl: "data:image/png;base64,abc" }), null);
});

// ============================================================================
// 2. Images Studio Portfolio, Reference Validation & Streaming SSE Triplets
// ============================================================================

test("getImagesStudio & normalizeStudioImageParams enforce token user/slot binding and reject legacy base64", async () => {
  const page = createScriptedPage(() => [
    {
      kind: "image",
      title: "赛博夜景",
      prompt: "赛博朋克雨夜街道",
      upstreamUrl: "https://lh3.googleusercontent.com/gg/studio-1",
      width: 1280,
      height: 720,
      cid: "c_img_1",
    },
  ]);
  const runtime = createMockRuntime({ slotId: "slot-studio-1", page });

  const portfolio = await getImagesStudio(runtime, { userId: "user-a" });
  assert.equal(portfolio.ok, true);
  assert.equal(portfolio.items.length, 1);
  assert.equal(portfolio.items[0].cid, "c_img_1");
  assert.equal(portfolio.items[0].aspectRatio, "16:9");
  assert.match(portfolio.items[0].streamUrl, /^\/api\/gemini\/media\//);
  assert.deepEqual(portfolio.supportedAspectRatios, STUDIO_ASPECT_RATIOS);
  assert.deepEqual(portfolio.supportedStyles, STUDIO_IMAGE_STYLES);

  const validToken = signMediaToken({
    userId: "user-a",
    slotId: "slot-studio-1",
    url: "https://lh3.googleusercontent.com/gg/ref-ok",
    kind: "image",
    filename: "ref.png",
    mimeType: "image/png",
    secretHex: TEST_SECRET_HEX,
  });
  const otherUserToken = signMediaToken({
    userId: "user-b",
    slotId: "slot-studio-1",
    url: "https://lh3.googleusercontent.com/gg/ref-other",
    kind: "image",
    secretHex: TEST_SECRET_HEX,
  });
  const otherSlotToken = signMediaToken({
    userId: "user-a",
    slotId: "slot-other-2",
    url: "https://lh3.googleusercontent.com/gg/ref-slot2",
    kind: "image",
    secretHex: TEST_SECRET_HEX,
  });
  const expiredToken = signMediaToken({
    userId: "user-a",
    slotId: "slot-studio-1",
    url: "https://lh3.googleusercontent.com/gg/ref-old",
    kind: "image",
    ttlMs: 1000,
    nowMs: Date.now() - 60_000,
    secretHex: TEST_SECRET_HEX,
  });

  const verifyFn = (t) => verifyMediaToken(t, { secretHex: TEST_SECRET_HEX });

  // Valid params with Chinese style alias + existing media token + new stream upload
  const normalized = normalizeStudioImageParams(
    {
      userId: "user-a",
      prompt: "把背景改成雪山日出",
      aspectRatio: "16:9",
      style: "电影感",
      outputFormat: "image",
      referenceImages: [{ streamUrl: validToken.streamUrl }],
      uploads: [{ uploadId: "up_1", uploadPath: "/contrib_service/ttl_1d/ref2", name: "extra.png", mimeType: "image/png", size: 4096 }],
    },
    { runtime, userId: "user-a", verifyMediaTokenFn: verifyFn }
  );
  assert.equal(normalized.style, "cinematic");
  assert.equal(normalized.aspectRatio, "16:9");
  assert.equal(normalized.tokenReferences.length, 1);
  assert.equal(normalized.uploadedReferences.length, 1);

  const composed = buildStudioImagePrompt({
    prompt: normalized.prompt,
    aspectRatio: normalized.aspectRatio,
    style: normalized.style,
    outputFormat: "gif",
    hasReferences: true,
  });
  assert.match(composed, /把背景改成雪山日出/);
  assert.match(composed, /16:9/);
  assert.match(composed, /cinematic/);
  assert.match(composed, /GIF/);
  assert.match(composed, /reference image/);

  // Cross-user token -> 403 FORBIDDEN
  assert.throws(
    () =>
      normalizeStudioImageParams(
        { prompt: "test", referenceImages: [{ streamUrl: otherUserToken.streamUrl }] },
        { runtime, userId: "user-a", verifyMediaTokenFn: verifyFn }
      ),
    (err) => err.status === 403 && err.code === "FORBIDDEN"
  );

  // Cross-slot token -> 403 FORBIDDEN
  assert.throws(
    () =>
      normalizeStudioImageParams(
        { prompt: "test", referenceImages: [{ streamUrl: otherSlotToken.streamUrl }] },
        { runtime, userId: "user-a", verifyMediaTokenFn: verifyFn }
      ),
    (err) => err.status === 403 && err.code === "FORBIDDEN"
  );

  // Expired token -> 410 MEDIA_TOKEN_EXPIRED
  assert.throws(
    () =>
      normalizeStudioImageParams(
        { prompt: "test", referenceImages: [{ streamUrl: expiredToken.streamUrl }] },
        { runtime, userId: "user-a", verifyMediaTokenFn: verifyFn }
      ),
    (err) => err.status === 410 && err.code === "MEDIA_TOKEN_EXPIRED"
  );

  // Legacy base64 / inline upload rejected -> 400 UNSUPPORTED_FILE
  const legacyKey = "inline" + "Files";
  assert.throws(
    () => normalizeStudioImageParams({ prompt: "test", [legacyKey]: [{ data: "abc" }] }, { runtime, userId: "user-a" }),
    (err) => err.status === 400 && err.code === "UNSUPPORTED_FILE"
  );
  assert.throws(
    () =>
      normalizeStudioImageParams(
        { prompt: "test", referenceImages: [{ dataUrl: "data:image/png;base64,AAAA" }] },
        { runtime, userId: "user-a" }
      ),
    (err) => err.status === 400 && err.code === "UNSUPPORTED_FILE"
  );
});

test("generateStudioImage relays reference media via 10808, emits strict {userId, cid, requestId} triplets, and invalidates cache", async () => {
  const page = createScriptedPage(() => ({ at: "wiz-at-token", bl: "wiz-bl", sid: "wiz-sid" }));
  const runtime = createMockRuntime({
    slotId: "slot-gen-1",
    page,
    queuePosition: { position: 2, ahead: 1 },
  });

  const refToken = signMediaToken({
    userId: "user-a",
    slotId: "slot-gen-1",
    url: "https://lh3.googleusercontent.com/gg/source-ref-1",
    kind: "image",
    filename: "cat.png",
    mimeType: "image/png",
    secretHex: TEST_SECRET_HEX,
  });

  const events = [];
  let relayedProxyUrl = "";
  let capturedRpcRequest = null;

  const result = await generateStudioImage(
    runtime,
    {
      userId: "user-a",
      cid: "",
      requestId: "req-img-001",
      prompt: "将这只猫画成水彩插画",
      aspectRatio: "4:3",
      style: "水彩",
      referenceImages: [{ streamUrl: refToken.streamUrl }],
      uploads: [{ uploadId: "up-2", uploadPath: "/contrib_service/ttl_1d/second", name: "bg.png", mimeType: "image/png", size: 2048 }],
    },
    (eventName, data) => events.push({ event: eventName, data }),
    {
      verifyMediaTokenFn: (t) => verifyMediaToken(t, { secretHex: TEST_SECRET_HEX }),
      proxyStreamRequestFn: async (targetUrl, _opts, proxyUrl) => {
        relayedProxyUrl = proxyUrl;
        assert.equal(targetUrl, "https://lh3.googleusercontent.com/gg/source-ref-1");
        const payload = Buffer.from("binary-ref-image-bytes");
        return {
          status: 200,
          headers: { "content-length": String(payload.length), "content-type": "image/png" },
          stream: Readable.from([payload]),
          abort() {},
        };
      },
      initGoogleResumableUploadFn: async ({ filename, size, proxyUrl }) => {
        assert.equal(filename, "cat.png");
        assert.equal(size, 22);
        assert.equal(proxyUrl, "socks5h://127.0.0.1:10808");
        return { uploadUrl: "https://push.clients6.google.com/upload/?upload_id=mock-up-1" };
      },
      pipeStreamToGoogleResumablePutFn: async ({ uploadUrl, inputStream, size }) => {
        assert.match(uploadUrl, /^https:\/\/push\.clients6\.google\.com\/upload\//);
        let readLen = 0;
        for await (const chunk of inputStream) readLen += chunk.length;
        assert.equal(readLen, size);
        return { status: 200, uploadPath: "/contrib_service/ttl_1d/relayed-cat", bytesTransferred: readLen };
      },
      executeStreamGenerateRpcFn: async function* ({ request }) {
        capturedRpcRequest = request;
        yield {
          kind: "data",
          cid: "c_new_studio_42",
          rid: "r_1",
          rcid: "rc_1",
          hasText: true,
          text: "已为你生成水彩风格猫图。",
          hasThinking: true,
          thinking: { text: "构图与色彩分析", durationSec: 2, isThinking: true },
          media: [
            {
              mediaId: "med_gen_1",
              kind: "image",
              streamUrl: "/api/gemini/media/" + "A".repeat(48),
              posterUrl: "",
              alt: "水彩猫",
              width: 1200,
              height: 900,
              aspectRatio: "4:3",
              mimeType: "image/png",
              prompt: "将这只猫画成水彩插画",
            },
          ],
        };
      },
    }
  );

  assert.equal(relayedProxyUrl, "socks5h://127.0.0.1:10808");
  assert.ok(capturedRpcRequest);
  assert.match(capturedRpcRequest.body, /relayed-cat/);
  assert.match(capturedRpcRequest.body, /second/);

  assert.equal(result.ok, true);
  assert.equal(result.cid, "c_new_studio_42");
  assert.equal(result.requestId, "req-img-001");
  assert.equal(result.stopped, false);
  assert.equal(result.images.length, 1);
  assert.deepEqual(runtime._clearedAborts, ["req-img-001"]);
  assert.deepEqual(runtime._invalidatedCids, ["c_new_studio_42"]);

  const eventNames = events.map((e) => e.event);
  assert.ok(eventNames.includes("queue"));
  assert.ok(eventNames.includes("status"));
  assert.ok(eventNames.includes("thinking"));
  assert.ok(eventNames.includes("delta"));
  assert.ok(eventNames.includes("media"));
  assert.equal(eventNames[eventNames.length - 1], "done");

  for (const ev of events) {
    assert.equal(ev.data.userId, "user-a", `event ${ev.event} missing userId`);
    assert.equal(ev.data.requestId, "req-img-001", `event ${ev.event} missing requestId`);
    assert.equal(typeof ev.data.cid, "string", `event ${ev.event} missing cid`);
  }
  assert.equal(events.find((e) => e.event === "done").data.cid, "c_new_studio_42");
});

// ============================================================================
// 3. Scheduled Tasks CRUD & Status Filter & Write Failure Rollback Signal
// ============================================================================

test("Scheduled Tasks support all/active/paused filtering, CRUD validation, and verbatim upstream write errors", async () => {
  const tasks = [
    { id: "st_1", title: "早间科技简报", prompt: "汇总 AI 动态", schedule: "每天 08:00", status: "active", enabled: true },
    { id: "st_2", title: "周报整理", prompt: "整理本周进度", schedule: "每周五 18:00", status: "paused", enabled: false },
  ];
  let failCreate = false;

  const page = createScriptedPage(({ arg }) => {
    if (arg && arg.prompt && !arg.id && !arg.patch) {
      if (failCreate) {
        return { ok: false, status: 503, code: "UPSTREAM_BUSY", message: "上游写入被限流" };
      }
      const created = { id: "st_3", ...arg };
      tasks.push(created);
      return { ok: true, task: created };
    }
    if (arg && arg.id && arg.patch) {
      const idx = tasks.findIndex((t) => t.id === arg.id);
      if (idx === -1) return { ok: false, status: 404, code: "NOT_FOUND", message: "任务不存在" };
      tasks[idx] = { ...tasks[idx], ...arg.patch };
      return { ok: true, task: tasks[idx] };
    }
    if (typeof arg === "string") {
      const idx = tasks.findIndex((t) => t.id === arg);
      if (idx === -1) return { ok: false, status: 404, code: "NOT_FOUND", message: "任务不存在" };
      tasks.splice(idx, 1);
      return { ok: true, id: arg, deleted: true };
    }
    return tasks.map((t) => ({ ...t }));
  });

  const runtime = createMockRuntime({ slotId: "slot-sched-1", page });

  const listAll = await listScheduledTasks(runtime, { userId: "user-a", status: "all" });
  assert.equal(page.visitedUrls[0], GEMINI_FEATURE_URLS.scheduled);
  assert.deepEqual(listAll.counts, { all: 2, active: 1, paused: 1 });
  assert.equal(listAll.items.length, 2);

  const listActive = await listScheduledTasks(runtime, { userId: "user-a", status: "active" });
  assert.equal(listActive.items.length, 1);
  assert.equal(listActive.items[0].id, "st_1");

  const listPaused = await listScheduledTasks(runtime, { userId: "user-a", status: "paused" });
  assert.equal(listPaused.items.length, 1);
  assert.equal(listPaused.items[0].id, "st_2");

  assert.throws(() => normalizeScheduledStatusFilter("running"), (err) => err.status === 400 && err.code === "UNSUPPORTED_FILE");
  assert.deepEqual(SCHEDULED_STATUS_FILTERS, ["all", "active", "paused"]);

  const created = await createScheduledTask(runtime, {
    userId: "user-a",
    title: "每日汇率",
    prompt: "播报美元人民币汇率",
    schedule: "每天 09:00",
  });
  assert.equal(created.task.id, "st_3");
  assert.equal(created.task.status, "active");

  // Write failure must throw verbatim for frontend rollback
  failCreate = true;
  await assert.rejects(
    () => createScheduledTask(runtime, { userId: "user-a", prompt: "失败测试", schedule: "每天 10:00" }),
    (err) => err.status === 503 && err.code === "UPSTREAM_BUSY" && /限流/.test(err.message)
  );
  failCreate = false;

  const paused = await updateScheduledTask(runtime, { userId: "user-a", id: "st_1", patch: { status: "paused" } });
  assert.equal(paused.task.status, "paused");
  assert.equal(paused.task.enabled, false);

  await assert.rejects(
    () => updateScheduledTask(runtime, { userId: "user-a", id: "st_1", patch: { status: "broken" } }),
    (err) => err.status === 400 && err.code === "UNSUPPORTED_FILE"
  );

  const deleted = await deleteScheduledTask(runtime, { userId: "user-a", id: "st_2" });
  assert.equal(deleted.deleted, true);

  await assert.rejects(
    () => deleteScheduledTask(runtime, { userId: "user-a", id: "st_nonexistent" }),
    (err) => err.status === 404 && err.code === "NOT_FOUND"
  );
});

// ============================================================================
// 4-8. Daily Brief, Gems, Saved Info (/saved-info), Extensions, Notebooks
// ============================================================================

test("Daily Brief, Gems, Saved Info, Extensions, and Notebooks enforce official routes, DTO normalization, and CRUD guards", async () => {
  let briefRefreshed = false;
  let briefFailRefresh = false;
  const gemsStore = [
    { id: "gem_builtin_1", gemId: "gem_builtin_1", name: "编程伙伴", description: "内置助手", isBuiltIn: true },
    { id: "gem_custom_1", gemId: "gem_custom_1", name: "架构评审官", description: "自定义", instructions: "严格评审", isBuiltIn: false },
  ];
  const savedStore = [{ id: "si_1", content: "回复优先使用简体中文", enabled: true }];
  const extStore = [
    { id: "ext_workspace", key: "google_workspace", name: "Google Workspace", enabled: true },
    { id: "ext_youtube", key: "youtube", name: "YouTube", enabled: false },
  ];
  const nbStore = [
    {
      id: "nb_1",
      notebookId: "nb_1",
      title: "架构研究笔记",
      description: "核心设计资料",
      sources: [
        { sourceId: "src_1", title: "RFC-001", kind: "document", summary: "纯流式中转架构规范" },
        { sourceId: "src_2", title: "测试报告", kind: "document", summary: "端到端压测数据" },
      ],
    },
  ];

  const page = createScriptedPage(({ url, arg }) => {
    if (url.includes("/daily-brief")) {
      if (arg === undefined && briefFailRefresh) {
        return { ok: false, status: 503, code: "UPSTREAM_BUSY", message: "简报刷新暂时不可用" };
      }
      if (arg === undefined && !briefRefreshed) {
        return {
          title: "今日简报",
          summary: "AI 与云原生核心动态",
          sections: [
            {
              title: "技术热点",
              summary: "流式架构升级",
              media: [{ kind: "image", upstreamUrl: "https://lh3.googleusercontent.com/gg/brief-img-1" }],
            },
          ],
          ok: true,
        };
      }
      return {
        ok: true,
        brief: {
          title: "今日简报（已刷新）",
          summary: "最新实时摘要",
          refreshedAt: "2026-12-01T02:00:00.000Z",
          sections: [{ title: "实时更新", summary: "新增 3 条摘要" }],
        },
      };
    }

    if (url.includes("/gems/create")) {
      const created = { id: "gem_custom_2", gemId: "gem_custom_2", ...arg, isBuiltIn: false };
      gemsStore.push(created);
      return { ok: true, gem: created };
    }
    if (url.includes("/gems/view")) {
      if (arg && arg.id && arg.patch) {
        const g = gemsStore.find((x) => x.id === arg.id);
        Object.assign(g, arg.patch);
        return { ok: true, gem: g };
      }
      if (typeof arg === "string") {
        const idx = gemsStore.findIndex((x) => x.id === arg);
        gemsStore.splice(idx, 1);
        return { ok: true, id: arg, deleted: true };
      }
      return gemsStore.map((x) => ({ ...x }));
    }

    if (url.includes("/saved-info")) {
      if (arg && typeof arg === "object" && "content" in arg) {
        if (arg.id) {
          const item = savedStore.find((s) => s.id === arg.id);
          if (!item) return { ok: false, status: 404, code: "NOT_FOUND", message: "不存在" };
          if (arg.content) item.content = arg.content;
          if (typeof arg.enabled === "boolean") item.enabled = arg.enabled;
          return { ok: true, created: false, item };
        }
        const created = { id: "si_2", content: arg.content, enabled: arg.enabled ?? true };
        savedStore.push(created);
        return { ok: true, created: true, item: created };
      }
      if (typeof arg === "string") {
        const idx = savedStore.findIndex((s) => s.id === arg);
        if (idx === -1) return { ok: false, status: 404, code: "NOT_FOUND", message: "不存在" };
        savedStore.splice(idx, 1);
        return { ok: true, id: arg, deleted: true };
      }
      return { globalEnabled: true, items: savedStore.map((x) => ({ ...x })) };
    }

    if (url.includes("/extensions")) {
      if (arg && arg.id && typeof arg.enabled === "boolean") {
        const ext = extStore.find((e) => e.id === arg.id);
        if (!ext) return { ok: false, status: 404, code: "NOT_FOUND", message: "扩展不存在" };
        ext.enabled = arg.enabled;
        return { ok: true, extension: { ...ext } };
      }
      return extStore.map((x) => ({ ...x }));
    }

    if (url.includes("/notebooks")) {
      if (arg && arg.title) {
        const created = { id: "nb_2", notebookId: "nb_2", ...arg, sources: arg.sources || [] };
        nbStore.push(created);
        return { ok: true, notebook: created };
      }
      return nbStore.map((x) => ({ ...x }));
    }

    if (url.includes("/app/")) {
      return { ok: true, attached: true, payload: arg };
    }

    return null;
  });

  const runtime = createMockRuntime({ slotId: "slot-feat-1", page });

  // 4. Daily Brief
  const brief = await getDailyBrief(runtime, { userId: "user-a" });
  assert.equal(brief.ok, true);
  assert.equal(brief.sections.length, 1);
  assert.match(brief.sections[0].media[0].streamUrl, /^\/api\/gemini\/media\//);

  briefRefreshed = true;
  const refreshed = await refreshDailyBrief(runtime, { userId: "user-a" });
  assert.equal(refreshed.refreshed, true);
  assert.equal(refreshed.title, "今日简报（已刷新）");

  briefFailRefresh = true;
  await assert.rejects(
    () => refreshDailyBrief(runtime, { userId: "user-a" }),
    (err) => err.status === 503 && err.code === "UPSTREAM_BUSY"
  );
  briefFailRefresh = false;

  // 5. Gems Manager
  const gems = await listGems(runtime, { userId: "user-a" });
  assert.equal(gems.builtIn.length, 1);
  assert.equal(gems.custom.length, 1);
  assert.equal(gems.builtIn[0].editable, false);
  assert.equal(gems.builtIn[0].deletable, false);

  const createdGem = await createGem(runtime, {
    userId: "user-a",
    name: "代码审计专家",
    instructions: "逐行审查安全漏洞",
  });
  assert.equal(createdGem.gem.id, "gem_custom_2");

  // Built-in Gem cannot be edited or deleted -> 403 FORBIDDEN
  await assert.rejects(
    () => updateGem(runtime, { userId: "user-a", id: "gem_builtin_1", patch: { name: "篡改" } }),
    (err) => err.status === 403 && err.code === "FORBIDDEN"
  );
  await assert.rejects(
    () => deleteGem(runtime, { userId: "user-a", id: "gem_builtin_1" }),
    (err) => err.status === 403 && err.code === "FORBIDDEN"
  );

  const updatedGem = await updateGem(runtime, { userId: "user-a", id: "gem_custom_1", patch: { name: "资深架构评审官" } });
  assert.equal(updatedGem.gem.name, "资深架构评审官");
  const deletedGem = await deleteGem(runtime, { userId: "user-a", id: "gem_custom_2" });
  assert.equal(deletedGem.deleted, true);

  // 6. Saved Info (must route to /saved-info, NEVER /library)
  page.visitedUrls.length = 0;
  const infoList = await listSavedInfo(runtime, { userId: "user-a" });
  assert.equal(page.visitedUrls[0], GEMINI_FEATURE_URLS.savedInfo);
  assert.equal(infoList.globalEnabled, true);
  assert.equal(infoList.items.length, 1);

  const addedInfo = await createSavedInfo(runtime, { userId: "user-a", content: "代码注释保持精炼" });
  assert.equal(addedInfo.created, true);
  assert.equal(addedInfo.item.id, "si_2");

  const toggledInfo = await updateSavedInfo(runtime, { userId: "user-a", id: "si_2", patch: { enabled: false } });
  assert.equal(toggledInfo.created, false);
  assert.equal(toggledInfo.item.enabled, false);

  const upsertedInfo = await upsertSavedInfo(runtime, { userId: "user-a", id: "si_2", content: "更新后的偏好", enabled: true });
  assert.equal(upsertedInfo.item.content, "更新后的偏好");
  assert.equal(upsertedInfo.item.enabled, true);

  const delInfo = await deleteSavedInfo(runtime, { userId: "user-a", id: "si_2" });
  assert.equal(delInfo.deleted, true);

  // 7. Extensions
  const exts = await listExtensions(runtime, { userId: "user-a" });
  assert.equal(exts.items.length, 2);
  const toggledExt = await toggleExtension(runtime, { userId: "user-a", id: "ext_youtube", enabled: true });
  assert.equal(toggledExt.extension.enabled, true);
  await assert.rejects(
    () => toggleExtension(runtime, { userId: "user-a", id: "ext_youtube", enabled: "yes" }),
    (err) => err.status === 400 && err.code === "UNSUPPORTED_FILE"
  );

  // 8. Notebooks & Source Attachment
  page.visitedUrls.length = 0;
  const nbs = await listNotebooks(runtime, { userId: "user-a" });
  assert.equal(page.visitedUrls[0], GEMINI_FEATURE_URLS.notebooks);
  assert.equal(nbs.items[0].sourceCount, 2);

  const createdNb = await createNotebook(runtime, { userId: "user-a", title: "前端渲染研究" });
  assert.equal(createdNb.notebook.id, "nb_2");

  const attached = await attachNotebookSource(runtime, {
    userId: "user-a",
    id: "nb_1",
    cid: "c_target_chat",
    sourceIds: ["src_1"],
  });
  assert.equal(attached.attachedCount, 1);
  assert.equal(attached.attachedSources[0].sourceId, "src_1");
  assert.match(attached.contextSummary, /RFC-001/);
  assert.ok(runtime._invalidatedCids.includes("c_target_chat"));

  // Pure DTO helpers sanity
  assert.equal(normalizeScheduledTaskDto({ title: "T", enabled: false }).status, "paused");
  assert.equal(normalizeDailyBriefDto({}).isEmpty, true);
  assert.equal(normalizeGemDto({ name: "BuiltIn", isBuiltIn: true }).deletable, false);
  assert.equal(normalizeSavedInfoDto({ content: "Pref" }).enabled, true);
  assert.equal(normalizeExtensionDto({ name: "YouTube", enabled: 1 }).enabled, true);
  assert.equal(normalizeNotebookDto({ title: "NB" }).sourceCount, 0);
  assert.equal(classifyWorkspaceError(new Error("socks5h 10808 ECONNREFUSED")).code, "PROXY_10808_ERROR");
});

// ============================================================================
// 9. Task Remote Browser: CDP Screencast, Auto-Degradation, Multi-Observer & Keep-Alive
// ============================================================================

test("Task browser streams via CDP Page.startScreencast, coalesces slow observer backpressure, heartbeats, and stops on last disconnect", async () => {
  const cdp = new EventEmitter();
  const sentCommands = [];
  cdp.send = async (method, params = {}) => {
    sentCommands.push({ method, params });
    return {};
  };
  cdp.detach = async () => {
    sentCommands.push({ method: "detach" });
  };

  const page = createScriptedPage(() => null);
  const runtime = createMockRuntime({
    slotId: "slot-cdp-1",
    page,
    context: {
      async newCDPSession() {
        return cdp;
      },
    },
  });

  const controller = createTaskBrowserController({
    heartbeatIntervalMs: 35,
    cdpMinFrameIntervalMs: 16,
    cdpStartupTimeoutMs: 500,
  });

  const obsFast = createMockSsePair({ writableNeedDrain: false });
  const obsSlow = createMockSsePair({ writableNeedDrain: true });

  await controller.attachTaskStream(runtime, obsFast.req, obsFast.res, { userId: "user-a", cid: "c_task_1" });
  await controller.attachTaskStream(runtime, obsSlow.req, obsSlow.res, { userId: "user-b", cid: "c_task_1" });

  assert.equal(obsFast.res.headers["content-type"], "text/event-stream; charset=utf-8");
  assert.equal(sentCommands.filter((c) => c.method === "Page.startScreencast").length, 1);

  // Emit two frames rapidly (> min interval apart)
  cdp.emit("Page.screencastFrame", {
    sessionId: 11,
    data: Buffer.from("frame-one").toString("base64"),
    metadata: { deviceWidth: 1280, deviceHeight: 800 },
  });
  await new Promise((r) => setTimeout(r, 25));
  cdp.emit("Page.screencastFrame", {
    sessionId: 12,
    data: Buffer.from("frame-two").toString("base64"),
    metadata: { deviceWidth: 1280, deviceHeight: 800 },
  });

  // Wait for at least one keep-alive heartbeat
  await new Promise((r) => setTimeout(r, 50));

  const acks = sentCommands.filter((c) => c.method === "Page.screencastFrameAck").map((c) => c.params.sessionId);
  assert.deepEqual(acks, [11, 12]);

  const fastParsed = parseSseChunks(obsFast.res.chunks);
  assert.ok(fastParsed.heartbeats >= 1, "expected >=1 keep-alive heartbeat");
  const fastFrames = fastParsed.events.filter((e) => e.event === "frame");
  assert.equal(fastFrames.length, 2);
  assert.equal(fastFrames[0].data.mode, "cdp");

  // Slow observer had writableNeedDrain=true, so it coalesced and sends ONLY latest frame upon drain
  const slowBeforeDrain = parseSseChunks(obsSlow.res.chunks).events.filter((e) => e.event === "frame");
  assert.equal(slowBeforeDrain.length, 0);
  obsSlow.res.writableNeedDrain = false;
  obsSlow.res.emit("drain");
  const slowAfterDrain = parseSseChunks(obsSlow.res.chunks).events.filter((e) => e.event === "frame");
  assert.equal(slowAfterDrain.length, 1);
  assert.ok(slowAfterDrain[0].data.dataUrl.includes(Buffer.from("frame-two").toString("base64")));

  // Disconnect observer 1 -> stream stays alive for observer 2
  obsFast.req.emit("close");
  assert.equal(controller.getTaskBrowserState(runtime).observerCount, 1);
  assert.equal(sentCommands.some((c) => c.method === "Page.stopScreencast"), false);

  // Disconnect last observer -> stops CDP screencast & detaches cleanly
  obsSlow.req.emit("close");
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(controller.getTaskBrowserState(runtime).observerCount, 0);
  assert.equal(controller.getTaskBrowserState(runtime).mode, "idle");
  assert.equal(sentCommands.some((c) => c.method === "Page.stopScreencast"), true);
  assert.equal(sentCommands.some((c) => c.method === "detach"), true);
});

test("Task browser auto-degrades to throttled screenshot capture when CDP is unavailable or fails", async () => {
  const page = createScriptedPage(() => null);
  const runtime = createMockRuntime({
    slotId: "slot-fallback-1",
    page,
    context: {
      async newCDPSession() {
        throw new Error("CDP disabled in this browser context");
      },
    },
  });

  const controller = createTaskBrowserController({
    heartbeatIntervalMs: 200,
    fallbackCaptureIntervalMs: 35,
  });

  const { req, res } = createMockSsePair();
  await controller.attachTaskStream(runtime, req, res, { userId: "user-a", cid: "c_fb_1" });
  await new Promise((r) => setTimeout(r, 85));

  const state = controller.getTaskBrowserState(runtime);
  assert.equal(state.mode, "fallback_screenshot");
  assert.equal(state.streaming, true);

  const parsed = parseSseChunks(res.chunks);
  const frames = parsed.events.filter((e) => e.event === "frame");
  assert.ok(frames.length >= 2, `expected >=2 fallback frames, got ${frames.length}`);
  assert.equal(frames[0].data.mode, "fallback_screenshot");

  req.emit("close");
  await new Promise((r) => setTimeout(r, 20));
  const countAtClose = page.actions.filter((a) => a.kind === "screenshot").length;
  await new Promise((r) => setTimeout(r, 90));
  const countLater = page.actions.filter((a) => a.kind === "screenshot").length;
  assert.equal(countLater, countAtClose, "fallback capture timer must stop after all observers disconnect");
});

// ============================================================================
// 10. Task Takeover Mutex, Navigation Freeze, Proportional Input, 403, Auto-Release & Idempotency
// ============================================================================

test("Task takeover enforces single-owner mutex, freezes navigation, scales inputs, blocks non-owner 403, auto-releases & is idempotent", async () => {
  const page = createScriptedPage(() => []);
  page.setViewport({ width: 1280, height: 800 });
  const runtime = createMockRuntime({ slotId: "slot-task-1", page });

  // Pure coordinate & payload checks
  assert.deepEqual(
    mapProportionalPoint({ x: 320, y: 200 }, { width: 1280, height: 800 }, { width: 640, height: 400 }),
    { x: 640, y: 400 }
  );
  assert.deepEqual(
    mapProportionalPoint({ nx: 0.5, ny: 0.25 }, DEFAULT_TASK_VIEWPORT),
    { x: 640, y: 200 }
  );
  assert.throws(
    () => normalizeTaskInputPayload({ type: "eval_js" }, DEFAULT_TASK_VIEWPORT),
    (err) => err.status === 400 && err.code === "FORBIDDEN"
  );

  // 1. User A acquires takeover lease
  const leaseA = await takeoverTask(runtime, { userId: "user-a", cid: "c_task_9", ttlMs: 120_000 });
  assert.equal(leaseA.ok, true);
  assert.equal(leaseA.takeoverActive, true);
  assert.equal(leaseA.leaseOwner, "user-a");
  assert.equal(isTaskNavigationFrozen(runtime), true);

  // 2. Concurrent secondary navigation on same slot is frozen -> 409 UPSTREAM_BUSY
  assert.throws(() => assertWorkspaceNavigationAllowed(runtime), (err) => err.status === 409 && err.code === "UPSTREAM_BUSY");
  await assert.rejects(
    () => listScheduledTasks(runtime, { userId: "user-a" }),
    (err) => err.status === 409 && err.code === "UPSTREAM_BUSY"
  );

  // 3. User B cannot hijack takeover lease -> 409 UPSTREAM_BUSY
  await assert.rejects(
    () => takeoverTask(runtime, { userId: "user-b", cid: "c_task_9" }),
    (err) => err.status === 409 && err.code === "UPSTREAM_BUSY"
  );

  // 4. Non-owner User B forwarding input or releasing -> 403 FORBIDDEN (lease stays intact!)
  await assert.rejects(
    () => forwardTaskInput(runtime, { userId: "user-b", cid: "c_task_9", type: "click", x: 100, y: 100 }),
    (err) => err.status === 403 && err.code === "FORBIDDEN"
  );
  await assert.rejects(
    () => releaseTask(runtime, { userId: "user-b", cid: "c_task_9" }),
    (err) => err.status === 403 && err.code === "FORBIDDEN"
  );
  assert.equal(page.actions.length, 0);
  assert.equal(getTaskBrowserState(runtime).leaseOwner, "user-a");

  // 5. Owner User A forwards all 6 interaction types with proportional viewport scaling
  await forwardTaskInput(runtime, {
    userId: "user-a",
    cid: "c_task_9",
    type: "click",
    x: 320,
    y: 200,
    viewportWidth: 640,
    viewportHeight: 400,
    button: "left",
  });
  await forwardTaskInput(runtime, {
    userId: "user-a",
    cid: "c_task_9",
    type: "dblclick",
    nx: 0.25,
    ny: 0.5,
  });
  await forwardTaskInput(runtime, {
    userId: "user-a",
    cid: "c_task_9",
    type: "drag",
    fromX: 100,
    fromY: 100,
    toX: 300,
    toY: 250,
    steps: 6,
  });
  await forwardTaskInput(runtime, {
    userId: "user-a",
    cid: "c_task_9",
    type: "wheel",
    x: 500,
    y: 400,
    deltaX: 0,
    deltaY: 240,
  });
  await forwardTaskInput(runtime, {
    userId: "user-a",
    cid: "c_task_9",
    type: "key",
    key: "a",
    ctrlKey: true,
  });
  await forwardTaskInput(runtime, {
    userId: "user-a",
    cid: "c_task_9",
    type: "type",
    text: "hello",
  });
  await forwardTaskInput(runtime, {
    userId: "user-a",
    cid: "c_task_9",
    type: "paste",
    text: "剪贴板中文粘贴",
  });

  assert.deepEqual(
    page.actions.map((a) => a.kind),
    ["click", "dblclick", "move", "down", "move", "up", "move", "wheel", "press", "type", "insertText"]
  );
  assert.equal(page.actions[0].x, 640);
  assert.equal(page.actions[0].y, 400);
  assert.equal(page.actions[1].x, 320);
  assert.equal(page.actions[1].y, 400);
  assert.equal(page.actions[8].chord, "Control+a");
  assert.equal(page.actions[9].text, "hello");
  assert.equal(page.actions[10].text, "剪贴板中文粘贴");

  // 6. Panel close / route-switch beacon with empty cid releases owner lease cleanly
  const rel1 = await releaseTask(runtime, { userId: "user-a", cid: "", reason: "route_beacon" });
  assert.equal(rel1.ok, true);
  assert.equal(rel1.released, true);
  assert.equal(rel1.alreadyReleased, false);
  assert.equal(isTaskNavigationFrozen(runtime), false);

  // 7. Strict idempotency on repeated releases
  const rel2 = await releaseTask(runtime, { userId: "user-a", cid: "c_task_9" });
  const rel3 = await releaseTask(runtime, { userId: "user-b", cid: "" });
  assert.equal(rel2.ok, true);
  assert.equal(rel2.released, true);
  assert.equal(rel2.alreadyReleased, true);
  assert.equal(rel3.ok, true);
  assert.equal(rel3.alreadyReleased, true);

  // 8. Idle timeout auto-release + SSE broadcast
  const controller = createTaskBrowserController({ leaseTtlMs: 70, heartbeatIntervalMs: 500 });
  const sse = createMockSsePair();
  await controller.attachTaskStream(runtime, sse.req, sse.res, { userId: "user-a", cid: "c_idle_1" });
  await controller.takeoverTask(runtime, { userId: "user-a", cid: "c_idle_1", ttlMs: 70 });
  assert.equal(controller.getTaskBrowserState(runtime).takeoverActive, true);

  await new Promise((r) => setTimeout(r, 140));
  assert.equal(controller.getTaskBrowserState(runtime).takeoverActive, false);
  const idleEvents = parseSseChunks(sse.res.chunks).events.filter((e) => e.event === "lease");
  assert.ok(idleEvents.some((e) => e.data.expired === true && e.data.status === "expired"));
  sse.req.emit("close");

  // 9. Owner SSE disconnect auto-release
  const sseOwner = createMockSsePair();
  const sseWatcher = createMockSsePair();
  await controller.attachTaskStream(runtime, sseOwner.req, sseOwner.res, { userId: "user-a", cid: "c_disc_1" });
  await controller.attachTaskStream(runtime, sseWatcher.req, sseWatcher.res, { userId: "user-b", cid: "c_disc_1" });
  await controller.takeoverTask(runtime, { userId: "user-a", cid: "c_disc_1", ttlMs: 120_000 });
  assert.equal(controller.getTaskBrowserState(runtime).leaseOwner, "user-a");

  sseOwner.req.emit("close");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(controller.getTaskBrowserState(runtime).takeoverActive, false);
  const watcherLeaseEvents = parseSseChunks(sseWatcher.res.chunks).events.filter((e) => e.event === "lease");
  assert.ok(watcherLeaseEvents.some((e) => e.data.released === true && e.data.reason === "sse_disconnected"));
  sseWatcher.req.emit("close");

  // 10. Login lock blocks takeover & workspace navigation
  runtime._loginLocked = true;
  await assert.rejects(
    () => controller.takeoverTask(runtime, { userId: "user-a", cid: "c_lock" }),
    (err) => err.status === 409 && err.code === "UPSTREAM_BUSY"
  );
  runtime._loginLocked = false;

  // 11. Drag failure still executes mouse.up in finally (no stuck mouse button)
  const flakyPage = createScriptedPage({ failMoveAt: { x: 400 } });
  const flakyRuntime = createMockRuntime({ slotId: "slot-flaky-drag", page: flakyPage });
  await controller.takeoverTask(flakyRuntime, { userId: "user-a", cid: "c_drag_err" });
  await assert.rejects(
    () =>
      controller.forwardTaskInput(flakyRuntime, {
        userId: "user-a",
        cid: "c_drag_err",
        type: "drag",
        fromX: 50,
        fromY: 50,
        toX: 400,
        toY: 200,
      }),
    /simulated move error/
  );
  assert.deepEqual(
    flakyPage.actions.map((a) => a.kind),
    ["move", "down", "move", "up"]
  );
  await controller.disposeTaskBrowser(flakyRuntime);
  await controller.disposeTaskBrowser(runtime);
});

test("generateStudioImage handles stop/abort cleanly and emits triplet error on upstream failure", async () => {
  const page = createScriptedPage(() => ({ at: "wiz-at", bl: "wiz-bl", sid: "wiz-sid" }));
  const runtime = createMockRuntime({ slotId: "slot-gen-err", page });

  // Abort mid-stream -> stopped: true, clearAbort invoked
  const ac = new AbortController();
  const stopEvents = [];
  const stopRes = await generateStudioImage(
    runtime,
    { userId: "user-a", cid: "c_abort_1", requestId: "req-stop-1", prompt: "一座未来城市", signal: ac.signal },
    (event, data) => stopEvents.push({ event, data }),
    {
      executeStreamGenerateRpcFn: async function* () {
        yield { kind: "data", cid: "c_abort_1", hasText: true, text: "正在绘制…" };
        ac.abort();
        yield { kind: "data", cid: "c_abort_1", hasText: true, text: "不会继续" };
      },
    }
  );
  assert.equal(stopRes.stopped, true);
  assert.ok(runtime._clearedAborts.includes("req-stop-1"));
  const doneEv = stopEvents.find((e) => e.event === "done");
  assert.equal(doneEv.data.stopped, true);
  assert.equal(doneEv.data.userId, "user-a");
  assert.equal(doneEv.data.requestId, "req-stop-1");

  // Upstream failure -> emits error event with triplet and rethrows normalized code
  const errEvents = [];
  await assert.rejects(
    () =>
      generateStudioImage(
        runtime,
        { userId: "user-a", cid: "c_err_1", requestId: "req-err-1", prompt: "失败测试" },
        (event, data) => errEvents.push({ event, data }),
        {
          executeStreamGenerateRpcFn: async function* () {
            throw new Error("socks5h 10808 ECONNREFUSED");
          },
        }
      ),
    (err) => err.status === 502 && err.code === "PROXY_10808_ERROR"
  );
  const errorEv = errEvents.find((e) => e.event === "error");
  assert.ok(errorEv);
  assert.equal(errorEv.data.userId, "user-a");
  assert.equal(errorEv.data.cid, "c_err_1");
  assert.equal(errorEv.data.requestId, "req-err-1");
  assert.equal(errorEv.data.code, "PROXY_10808_ERROR");
  assert.ok(runtime._clearedAborts.includes("req-err-1"));
});

// ============================================================================
// 11. Static Decoupling & Security Compliance Verification
// ============================================================================

test("M05 source files strictly obey module decoupling, zero TODO/FIXME, and zero legacy/disk persistence rules", () => {
  const forbiddenPattern =
    /slot-conversations\.mjs|slot-chat-actions\.mjs|slot-pool\.mjs|slot-login-wizard\.mjs|admin-routes\.mjs|workspace-routes\.mjs|db\.mjs|\bTODO\b|\bFIXME\b|inlineFiles|cloudflare-worker|control\.db/;

  for (const filename of ["slot-workspace-features.mjs", "slot-task-browser.mjs"]) {
    const content = fs.readFileSync(path.join(SRC_DIR, filename), "utf8");
    assert.equal(
      forbiddenPattern.test(content),
      false,
      `${filename} matched forbidden coupling/stub/legacy pattern: ${content.match(forbiddenPattern)?.[0]}`
    );
  }
});

// ============================================================================
// 12. Rework Gap Closure: Guards (503/409), Token Verification, Chunked 10808,
//     Heartbeat/DOM Errors, Full M11 Input Coverage & Zero Timer/Socket Leaks
// ============================================================================

function craftEncryptedTokenWithPayload(payloadObj, secretHex = TEST_SECRET_HEX) {
  const key = Buffer.from(secretHex, "hex");
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from("gemini-media-token-v1", "utf8"));
  const enc = Buffer.concat([cipher.update(JSON.stringify(payloadObj), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([Buffer.from([1]), iv, enc, tag]).toString("base64url");
}

test("assertWorkspaceNavigationAllowed returns 503 on login lock, allows inactive leases, and freezes non-owner with 409", async () => {
  const page = createScriptedPage(() => []);
  const runtime = createMockRuntime({ slotId: "slot-guard-1", page, loginLocked: true });

  // Login lock -> 503 UPSTREAM_BUSY (aligned with M03/M04)
  assert.throws(
    () => assertWorkspaceNavigationAllowed(runtime),
    (err) => err.status === 503 && err.code === "UPSTREAM_BUSY"
  );
  await assert.rejects(
    () => getLibrary(runtime, { userId: "user-a", filter: "all" }),
    (err) => err.status === 503 && err.code === "UPSTREAM_BUSY"
  );
  runtime._loginLocked = false;

  // Inactive lease (active: false) must NOT freeze navigation
  runtime._setLease({ active: false, userId: "user-a", cid: "c_1", expiresAt: Date.now() + 60_000 });
  assert.doesNotThrow(() => assertWorkspaceNavigationAllowed(runtime));

  // Active lease -> default freezes navigation (409 UPSTREAM_BUSY); allowLeaseOwner permits only lease holder
  runtime._setLease({ active: true, userId: "user-a", cid: "c_1", expiresAt: Date.now() + 60_000 });
  assert.throws(
    () => assertWorkspaceNavigationAllowed(runtime),
    (err) => err.status === 409 && err.code === "UPSTREAM_BUSY"
  );
  assert.throws(
    () => assertWorkspaceNavigationAllowed(runtime, { userId: "user-b", allowLeaseOwner: true }),
    (err) => err.status === 409 && err.code === "UPSTREAM_BUSY"
  );
  assert.doesNotThrow(() =>
    assertWorkspaceNavigationAllowed(runtime, { userId: "user-a", allowLeaseOwner: true })
  );
});

test("normalizeLibraryItem verifies existing media tokens strictly and normalizeExtensionDto signs Google icons", async () => {
  const page = createScriptedPage(() => [
    {
      id: "ext_maps",
      key: "google_maps",
      name: "Google Maps",
      enabled: true,
      iconUrl: "https://www.gstatic.com/images/branding/product/2x/maps_96dp.png",
    },
  ]);
  const runtime = createMockRuntime({ slotId: "slot-sec-1", page });
  const fakeStore = { getConfig: (k) => (k === "relay_secret" ? TEST_SECRET_HEX : "") };

  const valid = signMediaToken({
    userId: "user-a",
    slotId: "slot-sec-1",
    url: "https://lh3.googleusercontent.com/gg/lib-valid",
    kind: "image",
    secretHex: TEST_SECRET_HEX,
  });
  const otherUser = signMediaToken({
    userId: "user-b",
    slotId: "slot-sec-1",
    url: "https://lh3.googleusercontent.com/gg/lib-other-u",
    kind: "image",
    secretHex: TEST_SECRET_HEX,
  });
  const otherSlot = signMediaToken({
    userId: "user-a",
    slotId: "slot-sec-2",
    url: "https://lh3.googleusercontent.com/gg/lib-other-s",
    kind: "image",
    secretHex: TEST_SECRET_HEX,
  });
  const expired = signMediaToken({
    userId: "user-a",
    slotId: "slot-sec-1",
    url: "https://lh3.googleusercontent.com/gg/lib-expired",
    kind: "image",
    ttlMs: 1000,
    nowMs: Date.now() - 60_000,
    secretHex: TEST_SECRET_HEX,
  });

  // Valid token accepted via real M01 verifyMediaToken + store option
  const okItem = normalizeLibraryItem(
    { kind: "image", title: "Valid", streamUrl: valid.streamUrl, cid: "c_1" },
    { runtime, userId: "user-a", store: fakeStore }
  );
  assert.ok(okItem);
  assert.match(okItem.streamUrl, /^\/api\/gemini\/media\/[A-Za-z0-9_-]+$/);

  // Cross-user, cross-slot, forged, short, and missing-userId tokens rejected with 403 FORBIDDEN
  assert.throws(
    () =>
      normalizeLibraryItem(
        { kind: "image", streamUrl: otherUser.streamUrl },
        { runtime, userId: "user-a", store: fakeStore }
      ),
    (err) => err.status === 403 && err.code === "FORBIDDEN"
  );
  assert.throws(
    () =>
      normalizeLibraryItem(
        { kind: "image", streamUrl: otherSlot.streamUrl },
        { runtime, userId: "user-a", store: fakeStore }
      ),
    (err) => err.status === 403 && err.code === "FORBIDDEN"
  );
  assert.throws(
    () =>
      normalizeLibraryItem(
        { kind: "image", streamUrl: "/api/gemini/media/" + "Z".repeat(64) },
        { runtime, userId: "user-a", secretHex: TEST_SECRET_HEX }
      ),
    (err) => err.status === 403 && err.code === "FORBIDDEN"
  );
  assert.throws(
    () =>
      normalizeLibraryItem(
        { kind: "image", streamUrl: "/api/gemini/media/forged-short" },
        { runtime, userId: "user-a", secretHex: TEST_SECRET_HEX }
      ),
    (err) => err.status === 403 && err.code === "FORBIDDEN"
  );
  assert.throws(
    () =>
      normalizeLibraryItem(
        { kind: "image", streamUrl: valid.streamUrl },
        { runtime, userId: "", secretHex: TEST_SECRET_HEX }
      ),
    (err) => err.status === 403 && err.code === "FORBIDDEN"
  );

  // Expired token propagates 410 MEDIA_TOKEN_EXPIRED
  assert.throws(
    () =>
      normalizeLibraryItem(
        { kind: "image", streamUrl: expired.streamUrl },
        { runtime, userId: "user-a", store: fakeStore }
      ),
    (err) => err.status === 410 && err.code === "MEDIA_TOKEN_EXPIRED"
  );

  // blob: URL rejected
  assert.equal(normalizeLibraryItem({ kind: "image", upstreamUrl: "blob:https://gemini.google.com/abc" }), null);

  // normalizeExtensionDto signs Google iconUrl when runtime + userId provided and never leaks raw upstream URL
  const signedExt = normalizeExtensionDto(
    { id: "ext_yt", name: "YouTube", iconUrl: "https://www.gstatic.com/youtube/icon.png", enabled: true },
    { runtime, userId: "user-a" }
  );
  assert.match(signedExt.iconUrl, /^\/api\/gemini\/media\/[A-Za-z0-9_-]+$/);
  const iconPayload = verifyMediaToken(signedExt.iconUrl.replace("/api/gemini/media/", ""), {
    secretHex: TEST_SECRET_HEX,
  });
  assert.equal(iconPayload.u, "user-a");
  assert.equal(iconPayload.s, "slot-sec-1");
  assert.equal(
    normalizeExtensionDto({ id: "ext_yt", name: "YouTube", iconUrl: "https://www.gstatic.com/youtube/icon.png" })
      .iconUrl,
    ""
  );
  assert.equal(
    normalizeExtensionDto(
      { id: "ext_evil", name: "Evil", iconUrl: "https://evil.example.com/icon.png" },
      { runtime, userId: "user-a" }
    ).iconUrl,
    ""
  );

  const extList = await listExtensions(runtime, { userId: "user-a" });
  assert.match(extList.items[0].iconUrl, /^\/api\/gemini\/media\/[A-Za-z0-9_-]+$/);
});

test("normalizeStudioImageParams uses real M01 verifyMediaToken with secretHex/store, blocks SSRF 403 & empty userId 403", () => {
  const runtime = createMockRuntime({ slotId: "slot-real-verify" });
  const fakeStore = { getConfig: (k) => (k === "relay_secret" ? TEST_SECRET_HEX : "") };

  const valid = signMediaToken({
    userId: "user-a",
    slotId: "slot-real-verify",
    url: "https://lh3.googleusercontent.com/gg/real-m01-ref",
    kind: "image",
    secretHex: TEST_SECRET_HEX,
  });
  const expired = signMediaToken({
    userId: "user-a",
    slotId: "slot-real-verify",
    url: "https://lh3.googleusercontent.com/gg/real-m01-exp",
    kind: "image",
    ttlMs: 1000,
    nowMs: Date.now() - 30_000,
    secretHex: TEST_SECRET_HEX,
  });
  const otherUser = signMediaToken({
    userId: "user-b",
    slotId: "slot-real-verify",
    url: "https://lh3.googleusercontent.com/gg/real-m01-other-u",
    kind: "image",
    secretHex: TEST_SECRET_HEX,
  });
  const otherSlot = signMediaToken({
    userId: "user-a",
    slotId: "slot-other-99",
    url: "https://lh3.googleusercontent.com/gg/real-m01-other-s",
    kind: "image",
    secretHex: TEST_SECRET_HEX,
  });
  const ssrfToken = craftEncryptedTokenWithPayload({
    u: "user-a",
    s: "slot-real-verify",
    url: "https://169.254.169.254/latest/meta-data/",
    k: "image",
    fn: "meta.png",
    ct: "image/png",
    exp: Date.now() + 60_000,
  });

  // Valid via store (no custom verifyMediaTokenFn)
  const ok = normalizeStudioImageParams(
    { prompt: "海边灯塔", referenceImages: [{ streamUrl: valid.streamUrl }] },
    { runtime, userId: "user-a", store: fakeStore }
  );
  assert.equal(ok.tokenReferences.length, 1);
  assert.equal(ok.tokenReferences[0].upstreamUrl, "https://lh3.googleusercontent.com/gg/real-m01-ref");

  // Valid via secretHex
  const okSecret = normalizeStudioImageParams(
    { prompt: "海边灯塔", referenceImages: [{ mediaToken: valid.token }] },
    { runtime, userId: "user-a", secretHex: TEST_SECRET_HEX }
  );
  assert.equal(okSecret.tokenReferences.length, 1);

  // Empty userId must NEVER bypass ownership check -> 403 FORBIDDEN
  assert.throws(
    () =>
      normalizeStudioImageParams(
        { prompt: "test", referenceImages: [{ streamUrl: valid.streamUrl }] },
        { runtime, userId: "", secretHex: TEST_SECRET_HEX }
      ),
    (err) => err.status === 403 && err.code === "FORBIDDEN"
  );

  // 410 expired, 403 cross-user, 403 cross-slot, 403 SSRF non-Google host
  assert.throws(
    () =>
      normalizeStudioImageParams(
        { prompt: "test", referenceImages: [{ streamUrl: expired.streamUrl }] },
        { runtime, userId: "user-a", store: fakeStore }
      ),
    (err) => err.status === 410 && err.code === "MEDIA_TOKEN_EXPIRED"
  );
  assert.throws(
    () =>
      normalizeStudioImageParams(
        { prompt: "test", referenceImages: [{ streamUrl: otherUser.streamUrl }] },
        { runtime, userId: "user-a", store: fakeStore }
      ),
    (err) => err.status === 403 && err.code === "FORBIDDEN"
  );
  assert.throws(
    () =>
      normalizeStudioImageParams(
        { prompt: "test", referenceImages: [{ streamUrl: otherSlot.streamUrl }] },
        { runtime, userId: "user-a", store: fakeStore }
      ),
    (err) => err.status === 403 && err.code === "FORBIDDEN"
  );
  assert.throws(
    () =>
      normalizeStudioImageParams(
        { prompt: "test", referenceImages: [{ mediaToken: ssrfToken }] },
        { runtime, userId: "user-a", store: fakeStore }
      ),
    (err) => err.status === 403 && err.code === "FORBIDDEN"
  );
});

test("generateStudioImage enforces chunked/length validation, destroys upstream socket on abort/PUT failure, clears heartbeat & fails on broken DOM fallback", async () => {
  const page = createScriptedPage(() => ({ at: "wiz-at", bl: "wiz-bl", sid: "wiz-sid" }));
  const fakeStore = { getConfig: (k) => (k === "relay_secret" ? TEST_SECRET_HEX : "") };
  const runtime = createMockRuntime({ slotId: "slot-chunk-1", page });
  const refToken = signMediaToken({
    userId: "user-a",
    slotId: "slot-chunk-1",
    url: "https://lh3.googleusercontent.com/gg/chunk-ref",
    kind: "image",
    secretHex: TEST_SECRET_HEX,
  });

  // 1. Invalid length / chunked cases must reject and immediately destroy upstream socket
  const badHeaderCases = [
    { name: "empty content-length", headers: { "content-length": "" }, status: 502, code: "PROXY_10808_ERROR" },
    { name: "zero content-length", headers: { "content-length": "0" }, status: 502, code: "PROXY_10808_ERROR" },
    { name: "chunked without range", headers: { "transfer-encoding": "chunked" }, status: 502, code: "PROXY_10808_ERROR" },
    {
      name: "conflicting chunked + content-length",
      headers: { "transfer-encoding": "chunked", "content-length": "22" },
      status: 502,
      code: "PROXY_10808_ERROR",
    },
    {
      name: "chunked partial content-range",
      headers: { "transfer-encoding": "chunked", "content-range": "bytes 0-10/22" },
      status: 502,
      code: "PROXY_10808_ERROR",
    },
    {
      name: "exceeds 2 GiB cap",
      headers: { "content-length": String(DEFAULT_MAX_UPLOAD_BYTES + 1) },
      status: 413,
      code: "UNSUPPORTED_FILE",
    },
  ];

  for (const tc of badHeaderCases) {
    let abortCalled = false;
    let streamDestroyed = false;
    let seenIdentityHeader = "";
    await assert.rejects(
      () =>
        generateStudioImage(
          runtime,
          { userId: "user-a", prompt: tc.name, referenceImages: [{ streamUrl: refToken.streamUrl }] },
          null,
          {
            store: fakeStore,
            proxyStreamRequestFn: async (_url, opts) => {
              seenIdentityHeader = opts?.headers?.["Accept-Encoding"] || "";
              const stream = new Readable({ read() {} });
              const origDestroy = stream.destroy.bind(stream);
              stream.destroy = (...a) => {
                streamDestroyed = true;
                return origDestroy(...a);
              };
              return {
                status: 200,
                headers: tc.headers,
                stream,
                abort() {
                  abortCalled = true;
                },
              };
            },
          }
        ),
      (err) => err.status === tc.status && err.code === tc.code,
      `failed case: ${tc.name}`
    );
    assert.equal(seenIdentityHeader, "identity", `missing Accept-Encoding: identity in ${tc.name}`);
    assert.equal(abortCalled, true, `upstream.abort() not called in ${tc.name}`);
    assert.equal(streamDestroyed, true, `upstream.stream.destroy() not called in ${tc.name}`);
  }

  // 2. Chunked WITH exact full Content-Range bytes 0-(N-1)/N passes, forwards store, signs raw RPC media, triggers & clears heartbeat
  const payloadBuf = Buffer.from("0123456789abcdefghijkl"); // 22 bytes
  let passedInitStore = null;
  let passedPutStore = null;
  const heartbeats = [];

  const okChunkRes = await generateStudioImage(
    runtime,
    { userId: "user-a", prompt: "chunked ok", referenceImages: [{ streamUrl: refToken.streamUrl }] },
    null,
    {
      store: fakeStore,
      heartbeatIntervalMs: 25,
      onHeartbeat: (line) => heartbeats.push(line),
      proxyStreamRequestFn: async () => ({
        status: 200,
        headers: {
          "Transfer-Encoding": "chunked",
          "Content-Range": `bytes 0-${payloadBuf.length - 1}/${payloadBuf.length}`,
          "Content-Type": "image/jpeg",
        },
        stream: Readable.from([payloadBuf]),
        abort() {},
      }),
      initGoogleResumableUploadFn: async ({ size, store }) => {
        assert.equal(size, payloadBuf.length);
        passedInitStore = store;
        return { uploadUrl: "https://push.clients6.google.com/upload/?id=chunk-ok" };
      },
      pipeStreamToGoogleResumablePutFn: async ({ inputStream, size, store }) => {
        passedPutStore = store;
        let len = 0;
        for await (const c of inputStream) len += c.length;
        assert.equal(len, size);
        return { status: 200, uploadPath: "/contrib_service/ttl_1d/chunked-ok", bytesTransferred: len };
      },
      executeStreamGenerateRpcFn: async function* () {
        await new Promise((r) => setTimeout(r, 70));
        yield {
          kind: "data",
          cid: "c_chunk_ok",
          hasText: true,
          text: "done",
          media: [
            {
              mediaId: "med_raw_1",
              kind: "image",
              upstreamUrl: "https://lh3.googleusercontent.com/gg/raw-rpc-out",
              mimeType: "image/png",
            },
          ],
        };
      },
    }
  );
  assert.equal(passedInitStore, fakeStore);
  assert.equal(passedPutStore, fakeStore);
  assert.equal(okChunkRes.images.length, 1);
  assert.match(okChunkRes.images[0].streamUrl, /^\/api\/gemini\/media\/[A-Za-z0-9_-]+$/);
  const hbCountAtFinish = heartbeats.length;
  assert.ok(hbCountAtFinish >= 1, `expected >=1 heartbeat, got ${hbCountAtFinish}`);
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(heartbeats.length, hbCountAtFinish, "heartbeat timer must be cleared in finally");

  // 3. Mid-PUT error MUST destroy upstream socket (no socket leak)
  let putErrAborted = false;
  let putErrStreamDestroyed = false;
  await assert.rejects(
    () =>
      generateStudioImage(
        runtime,
        { userId: "user-a", prompt: "put error", referenceImages: [{ streamUrl: refToken.streamUrl }] },
        null,
        {
          store: fakeStore,
          proxyStreamRequestFn: async () => {
            const stream = new Readable({ read() {} });
            const origDestroy = stream.destroy.bind(stream);
            stream.destroy = (...a) => {
              putErrStreamDestroyed = true;
              return origDestroy(...a);
            };
            return {
              status: 200,
              headers: { "Content-Length": "22", "Content-Type": "image/png" },
              stream,
              abort() {
                putErrAborted = true;
              },
            };
          },
          initGoogleResumableUploadFn: async () => ({
            uploadUrl: "https://push.clients6.google.com/upload/?id=put-err",
          }),
          pipeStreamToGoogleResumablePutFn: async () => {
            throw new Error("socks5h 10808 ECONNRESET during PUT");
          },
        }
      ),
    (err) => err.status === 502 && err.code === "PROXY_10808_ERROR"
  );
  assert.equal(putErrAborted, true);
  assert.equal(putErrStreamDestroyed, true);

  // 4. Client AbortSignal during PUT immediately destroys upstream socket
  const abortAc = new AbortController();
  let clientAbortCalled = false;
  let clientAbortStreamDestroyed = false;
  const abortedRes = await generateStudioImage(
    runtime,
    {
      userId: "user-a",
      prompt: "client abort",
      referenceImages: [{ streamUrl: refToken.streamUrl }],
      signal: abortAc.signal,
    },
    null,
    {
      store: fakeStore,
      proxyStreamRequestFn: async () => {
        const stream = new Readable({ read() {} });
        const origDestroy = stream.destroy.bind(stream);
        stream.destroy = (...a) => {
          clientAbortStreamDestroyed = true;
          return origDestroy(...a);
        };
        return {
          status: 200,
          headers: { "content-length": "22", "content-type": "image/png" },
          stream,
          abort() {
            clientAbortCalled = true;
          },
        };
      },
      initGoogleResumableUploadFn: async () => ({
        uploadUrl: "https://push.clients6.google.com/upload/?id=abort-put",
      }),
      pipeStreamToGoogleResumablePutFn: async ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              const e = new Error("aborted");
              e.name = "AbortError";
              reject(e);
            },
            { once: true }
          );
          setTimeout(() => abortAc.abort(), 15);
        }),
    }
  );
  assert.equal(abortedRes.stopped, true);
  assert.equal(clientAbortCalled, true);
  assert.equal(clientAbortStreamDestroyed, true);

  // 5. DOM fallback when /images form is unavailable throws explicit 503 UPSTREAM_BUSY (never silent ok)
  const brokenDomPage = createScriptedPage(({ url }) => {
    if (url.includes("/images")) return { submitted: false, reason: "no_studio_input" };
    return { at: "", bl: "", sid: "" };
  });
  const brokenDomRuntime = createMockRuntime({ slotId: "slot-dom-fail", page: brokenDomPage });
  await assert.rejects(
    () =>
      generateStudioImage(brokenDomRuntime, { userId: "user-a", prompt: "dom fallback fail" }, null, {
        executeStreamGenerateRpcFn: async function* () {
          yield { kind: "data", cid: "c_no_img", hasText: true, text: "no image returned" };
        },
      }),
    (err) => err.status === 503 && err.code === "UPSTREAM_BUSY"
  );
});

test("Task browser supports all M11 inputs (Space, Ctrl+Shift+Z, double_click, mouse*, scroll), rejects empty coords, respects inactive lease & custom TTL, and leaks zero timers on dispose", async () => {
  // T1 & T2 pure normalization checks
  assert.deepEqual(normalizeTaskInputPayload({ type: "key", key: " " }, DEFAULT_TASK_VIEWPORT), {
    type: "key",
    key: "Space",
    chord: "Space",
  });
  assert.deepEqual(
    normalizeTaskInputPayload({ type: "keydown", key: "Z", ctrlKey: true, shiftKey: true }, DEFAULT_TASK_VIEWPORT),
    { type: "key", key: "Z", chord: "Control+Shift+Z" }
  );
  assert.deepEqual(
    normalizeTaskInputPayload({ type: "press", key: "p", metaKey: true, shiftKey: true }, DEFAULT_TASK_VIEWPORT),
    { type: "key", key: "p", chord: "Meta+Shift+p" }
  );
  assert.deepEqual(
    normalizeTaskInputPayload({ type: "double_click", x: 100, y: 200 }, DEFAULT_TASK_VIEWPORT),
    { type: "dblclick", x: 100, y: 200, button: "left", clickCount: 2 }
  );
  assert.deepEqual(
    normalizeTaskInputPayload({ type: "scroll", deltaX: 10, deltaY: -120 }, DEFAULT_TASK_VIEWPORT),
    { type: "wheel", x: 640, y: 400, deltaX: 10, deltaY: -120 }
  );
  assert.throws(
    () => mapProportionalPoint({ x: "", y: 100 }, DEFAULT_TASK_VIEWPORT),
    (err) => err.status === 400 && err.code === "FORBIDDEN"
  );
  assert.throws(
    () => mapProportionalPoint({ x: null, y: null }, DEFAULT_TASK_VIEWPORT),
    (err) => err.status === 400 && err.code === "FORBIDDEN"
  );
  assert.throws(
    () => normalizeTaskInputPayload({ type: "click", nx: "", ny: 0.5 }, DEFAULT_TASK_VIEWPORT),
    (err) => err.status === 400 && err.code === "FORBIDDEN"
  );

  // T3 inactive lease (active: false)
  const page = createScriptedPage(() => null);
  const runtime = createMockRuntime({ slotId: "slot-m11-all", page });
  runtime._setLease({ active: false, userId: "user-a", cid: "c_inact", expiresAt: Date.now() + 60_000 });
  assert.equal(isTaskNavigationFrozen(runtime), false);
  assert.equal(getTaskBrowserState(runtime).takeoverActive, false);
  const idempInactive = await releaseTask(runtime, { userId: "user-b", cid: "c_inact" });
  assert.equal(idempInactive.ok, true);
  assert.equal(idempInactive.alreadyReleased, true);

  // Full M11 input forwarding + custom ttlMs preservation + lastFrame viewport fallback (T5)
  const ttlCalls = [];
  const origAcquire = runtime.acquireTaskLease.bind(runtime);
  runtime.acquireTaskLease = (u, c, ttl) => {
    ttlCalls.push(ttl);
    return origAcquire(u, c, ttl);
  };
  page.viewportSize = () => null;

  const cdp = new EventEmitter();
  cdp.send = async () => ({});
  cdp.detach = async () => {};
  runtime.context = { async newCDPSession() { return cdp; } };

  const controller = createTaskBrowserController({
    leaseTtlMs: 120_000,
    heartbeatIntervalMs: 30,
    disconnectReleaseGraceMs: 40,
  });
  const sse = createMockSsePair();
  await controller.attachTaskStream(runtime, sse.req, sse.res, { userId: "user-a", cid: "c_m11" });
  cdp.emit("Page.screencastFrame", {
    sessionId: 1,
    data: Buffer.from("vp-frame").toString("base64"),
    metadata: { deviceWidth: 1000, deviceHeight: 500 },
  });

  await controller.takeoverTask(runtime, { userId: "user-a", cid: "c_m11", ttlMs: 45_000 });
  const mdownRes = await controller.forwardTaskInput(runtime, {
    userId: "user-a",
    cid: "c_m11",
    type: "mousedown",
    nx: 0.5,
    ny: 0.5,
  });
  assert.deepEqual(mdownRes.viewport, { width: 1000, height: 500 });
  assert.equal(ttlCalls[ttlCalls.length - 1], 45_000);

  await controller.forwardTaskInput(runtime, { userId: "user-a", cid: "c_m11", type: "mousemove", x: 100, y: 120 });
  await controller.forwardTaskInput(runtime, { userId: "user-a", cid: "c_m11", type: "mouseup", x: 100, y: 120 });
  await controller.forwardTaskInput(runtime, { userId: "user-a", cid: "c_m11", type: "double_click", x: 50, y: 60 });
  await controller.forwardTaskInput(runtime, { userId: "user-a", cid: "c_m11", type: "scroll", deltaX: 0, deltaY: 80 });
  await controller.forwardTaskInput(runtime, { userId: "user-a", cid: "c_m11", type: "keydown", key: " " });
  await controller.forwardTaskInput(runtime, {
    userId: "user-a",
    cid: "c_m11",
    type: "press",
    key: "Z",
    ctrlKey: true,
    shiftKey: true,
  });

  assert.deepEqual(
    page.actions.map((a) => a.kind),
    ["move", "down", "move", "move", "up", "dblclick", "move", "wheel", "press", "press"]
  );
  assert.equal(page.actions[0].x, 500);
  assert.equal(page.actions[0].y, 250);
  assert.equal(page.actions[8].chord, "Space");
  assert.equal(page.actions[9].chord, "Control+Shift+Z");

  // T4: disposeTaskBrowser with disconnectReleaseGraceMs > 0 leaves zero dangling timers and does not fire post-dispose release
  let releaseCalledAfterDispose = false;
  const origRelease = runtime.releaseTaskLease.bind(runtime);
  runtime.releaseTaskLease = (...args) => {
    releaseCalledAfterDispose = true;
    return origRelease(...args);
  };

  await controller.disposeTaskBrowser(runtime);
  assert.equal(controller._slots.size, 0);
  const chunksAtDispose = sse.res.chunks.length;
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(releaseCalledAfterDispose, false, "disconnectGraceTimer must not fire after disposeTaskBrowser");
  assert.equal(sse.res.chunks.length, chunksAtDispose, "heartbeatTimer must not fire after disposeTaskBrowser");

  // T4: req 'aborted' cleans up observer heartbeat immediately
  const sseAborted = createMockSsePair();
  await controller.attachTaskStream(runtime, sseAborted.req, sseAborted.res, {
    userId: "user-c",
    cid: "c_abort",
    heartbeatIntervalMs: 25,
  });
  sseAborted.req.emit("aborted");
  const chunksAtAbort = sseAborted.res.chunks.length;
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(sseAborted.res.chunks.length, chunksAtAbort, "heartbeat must stop on req aborted");
  await controller.disposeTaskBrowser(runtime);
});

test("Extended static compliance: zero node:fs, res.text(), disk write APIs, or raw selector interpolation", () => {
  const extendedForbidden = /node:fs|res\.text\(|writeFile|createWriteStream/;
  const rawSelectorInterpolation = /document\.querySelector\(\s*`\[data-[^`]*\$\{/;
  for (const filename of ["slot-workspace-features.mjs", "slot-task-browser.mjs"]) {
    const content = fs.readFileSync(path.join(SRC_DIR, filename), "utf8");
    assert.equal(
      extendedForbidden.test(content),
      false,
      `${filename} matched forbidden fs/buffer pattern: ${content.match(extendedForbidden)?.[0]}`
    );
    assert.equal(
      rawSelectorInterpolation.test(content),
      false,
      `${filename} contains unescaped selector interpolation: ${content.match(rawSelectorInterpolation)?.[0]}`
    );
  }
});

test("Node-side blob: media resolution signs resolved Google HTTPS images with exact MIME and drops unresolved blob: URLs", async () => {
  const secretHex = crypto.randomBytes(32).toString("hex");
  const blobResolved = "blob:https://gemini.google.com/036e42b7-1111-2222-3333-444455556666";
  const blobUnresolved = "blob:https://gemini.google.com/99999999-aaaa-bbbb-cccc-dddddddddddd";
  const fakeRuntime = {
    slotId: "slot-blob-test",
    resolveBlobMediaMeta(u) {
      if (u === blobResolved) {
        return {
          url: "https://lh3.googleusercontent.com/rd-gg/AJWXcNf_sample_catgirl",
          mimeType: "image/webp",
        };
      }
      return null;
    },
    resolveBlobMediaUrl(u) {
      return this.resolveBlobMediaMeta(u)?.url || "";
    },
    signMediaToken(userId, meta) {
      return signMediaToken({ ...meta, userId, slotId: this.slotId, secretHex });
    },
  };

  const turn = normalizeExtractedTurn(
    {
      role: "model",
      markdown: "",
      media: [
        { kind: "image", upstreamUrl: blobResolved, alt: "Anime catgirl", width: 1376, height: 768 },
        { kind: "image", upstreamUrl: blobUnresolved, alt: "Unmapped blob", width: 512, height: 512 },
      ],
    },
    { runtime: fakeRuntime, userId: "user-blob", slotId: "slot-blob-test" }
  );

  assert.equal(turn.media.length, 1, "Resolved blob: image must be signed while unresolved blob: must be dropped");
  assert.match(turn.media[0].streamUrl, /^\/api\/gemini\/media\//);
  assert.equal(turn.media[0].mimeType, "image/webp");
  assert.equal(turn.media[0].width, 1376);
  assert.equal(turn.media[0].height, 768);

  const token = turn.media[0].streamUrl.replace(/^\/api\/gemini\/media\//, "");
  const verified = verifyMediaToken(token, { secretHex, expectedUserId: "user-blob", expectedSlotId: "slot-blob-test" });
  assert.equal(verified.url, "https://lh3.googleusercontent.com/rd-gg/AJWXcNf_sample_catgirl");
  assert.equal(verified.ct, "image/webp");
  assert.match(verified.fn, /\.webp$/);
});

test("getImagesStudio signs official gstatic template thumbnails through /api/gemini/media/:token without leaking Google URLs", async () => {
  const secretHex = crypto.randomBytes(32).toString("hex");
  const mockPage = {
    url: () => "https://gemini.google.com/images",
    goto: async () => {},
    waitForSelector: async () => {},
    evaluate: async () => ({
      items: [],
      templates: [
        {
          key: "wood",
          label: "Wood",
          upstreamUrl: "https://www.gstatic.com/bard-robin-zs/discovery/discosurf/wood_thumb.webp",
        },
        {
          key: "evil",
          label: "Evil",
          upstreamUrl: "https://evil.example.com/ssrf.png",
        },
      ],
    }),
  };
  const runtime = {
    slotId: "slot-tpl-1",
    page: mockPage,
    enqueue: (fn) => fn(),
    ensureReady: async () => {},
    signMediaToken: (userId, meta) => signMediaToken({ ...meta, userId, slotId: "slot-tpl-1", secretHex }),
  };

  const res = await getImagesStudio(runtime, { userId: "user-tpl", secretHex });
  assert.equal(res.ok, true);
  assert.equal(res.templates.length, 1);
  assert.equal(res.templates[0].label, "Wood");
  assert.match(res.templates[0].streamUrl, /^\/api\/gemini\/media\//);
  assert.equal(res.templates[0].streamUrl.includes("gstatic.com"), false);
});
