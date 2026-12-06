import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import express from "express";
import { DatabaseSync } from "node:sqlite";

import { createSlotPool } from "../src/slot-pool.mjs";
import { createLocalTextCacheStore } from "../src/local-text-cache.mjs";
import { createWorkspaceRouter } from "../src/workspace-routes.mjs";
import {
  parseScheduledCadenceSpec,
  computeNextAutoDispatchAt,
  normalizeScheduledTaskDto,
} from "../src/slot-workspace-features.mjs";

function makeTempDir(prefix = "gemini-sched-iso-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function startHttpServer(app) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise((r) => {
            server.closeAllConnections?.();
            server.close(() => r());
          }),
      });
    });
  });
}

test("parseScheduledCadenceSpec & computeNextAutoDispatchAt handle exact-minute, relative, weekly & past Once", () => {
  // 2026-12-05 19:10:00 Asia/Shanghai === 2026-12-05T11:10:00.000Z
  const nowMs = Date.parse("2026-12-05T11:10:00.000Z");

  const dailyExact = parseScheduledCadenceSpec({ schedule: "每天 08:30", timezone: "Asia/Shanghai", nowMs });
  assert.equal(dailyExact.repeatMode, "daily");
  assert.equal(dailyExact.googleFrequency, "Daily");
  assert.equal(dailyExact.runTime, "08:30");
  assert.equal(dailyExact.needsExactMinuteDispatch, true);
  assert.equal(dailyExact.isPastOnce, false);
  assert.equal(dailyExact.nextAutoDispatchAt, Date.parse("2026-12-06T00:30:00.000Z"));

  const dailyHour = parseScheduledCadenceSpec({ schedule: "每天 08:00", timezone: "Asia/Shanghai", nowMs });
  assert.equal(dailyHour.repeatMode, "daily");
  assert.equal(dailyHour.needsExactMinuteDispatch, false);

  const weekly = parseScheduledCadenceSpec({ schedule: "每周一、周五 09:15", timezone: "Asia/Shanghai", nowMs });
  assert.equal(weekly.repeatMode, "weekly");
  assert.deepEqual(weekly.runDays, ["Monday", "Friday"]);
  assert.equal(weekly.runTime, "09:15");
  assert.equal(weekly.needsExactMinuteDispatch, true);

  // Exact-minute Once 2 minutes ahead: must shift Google hourly dropdown safely >= +1h while keeping exact nextAutoDispatchAt
  const onceSoon = parseScheduledCadenceSpec({
    repeatMode: "once",
    runDate: "2026-12-05",
    runTime: "19:12",
    timezone: "Asia/Shanghai",
    nowMs,
  });
  assert.equal(onceSoon.repeatMode, "once");
  assert.equal(onceSoon.googleFrequency, "Once");
  assert.equal(onceSoon.isPastOnce, false);
  assert.equal(onceSoon.needsExactMinuteDispatch, true);
  assert.equal(onceSoon.nextAutoDispatchAt, Date.parse("2026-12-05T11:12:00.000Z"));
  assert.equal(onceSoon.googleTimeLabel, "8:00 PM");

  // Past Once must be flagged as isPastOnce=true
  const oncePast = parseScheduledCadenceSpec({
    repeatMode: "once",
    runDate: "2026-12-05",
    runTime: "18:00",
    timezone: "Asia/Shanghai",
    nowMs,
  });
  assert.equal(oncePast.isPastOnce, true);

  // Relative Chinese "3分钟后"
  const rel = parseScheduledCadenceSpec({ schedule: "3分钟后", timezone: "Asia/Shanghai", nowMs });
  assert.equal(rel.repeatMode, "once");
  assert.equal(rel.runTime, "19:13");
  assert.equal(rel.needsExactMinuteDispatch, true);
  assert.equal(rel.nextAutoDispatchAt, Date.parse("2026-12-05T11:13:00.000Z"));

  // Recurring daily rollover via computeNextAutoDispatchAt
  const nextDaily = computeNextAutoDispatchAt(
    { repeatMode: "daily", runTime: "19:12", timezone: "Asia/Shanghai" },
    Date.parse("2026-12-05T11:12:01.000Z")
  );
  assert.equal(nextDaily, Date.parse("2026-12-06T11:12:00.000Z"));

  // DTO normalization keeps optional extended metadata without losing default keys
  const dto = normalizeScheduledTaskDto({
    id: "ff0eab75-dd29-4c2a-b98a-b2bafb6b293e",
    title: "备份巡检",
    prompt: "检查备份",
    schedule: "每天 08:30",
    repeatMode: "daily",
    runTime: "08:30",
    autoDispatchAt: dailyExact.nextAutoDispatchAt,
    hasUnreadRun: true,
    href: "/app/4f27231b23992370",
  });
  assert.equal(dto.cid, "4f27231b23992370");
  assert.equal(dto.exactMinute, true);
  assert.equal(dto.hasUnreadRun, true);
  assert.equal(dto.enabled, true);
});

test("SlotPool user_scheduled_tasks enforces anti-hijack, fail-closed hiding, legacy auto-claim & creator-only auto-dispatch", async () => {
  const dir = makeTempDir();
  const db = new DatabaseSync(path.join(dir, "control.db"));
  db.exec(`
    CREATE TABLE IF NOT EXISTS gemini_slots (id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, role TEXT NOT NULL DEFAULT 'user', enabled INTEGER NOT NULL DEFAULT 1, slot_id TEXT NOT NULL);
    INSERT INTO gemini_slots(id, enabled) VALUES ('slot-shared', 1);
    INSERT INTO users(id, role, enabled, slot_id) VALUES ('user-a', 'user', 1, 'slot-shared'), ('user-b', 'user', 1, 'slot-shared');
  `);
  const localTextCache = createLocalTextCacheStore({ dataDir: dir, enabled: true });
  let clockMs = Date.parse("2026-12-05T11:10:00.000Z");

  const runCalls = [];
  const listSyncedSlots = [];
  const fakeRuntime = {
    slotId: "slot-shared",
    isStarted: () => true,
    isLoginLocked: () => false,
    getTaskLease: () => null,
    getSlotState: () => ({ status: "ready", busy: false, queueDepth: 0 }),
    busy: false,
    queueDepth: 0,
  };

  const pool = createSlotPool({
    db,
    dataDir: dir,
    localTextCache,
    nowFn: () => clockMs,
    autoStartScheduledDispatcher: false,
    autoStartLocalTextSync: false,
  });
  pool.modules.workspaceFeatures.runScheduledTaskNow = async (_rt, opts) => {
    runCalls.push(opts);
    const cid = opts.id === "task-once-a" ? "auto_once_cid_a" : "auto_daily_cid_a";
    return { ok: true, id: opts.id, cid, href: `/app/${cid}`, triggeredAt: new Date(clockMs).toISOString() };
  };
  pool.modules.workspaceFeatures.updateScheduledTask = async () => ({ ok: true });
  pool.modules.conversations.getConversation = async () => null;
  pool.onLocalListSynced = (sid) => listSyncedSlots.push(sid);
  pool.getSlotRuntime = (sid) => (sid === "slot-shared" ? fakeRuntime : null);

  try {
    // 1. Pre-existing conversation owned by user-a (legacy auto-claim candidate)
    pool.registerConversationOwner("4f27231b23992370", { slotId: "slot-shared", userId: "user-a", isTemp: false });

    // 2. Register an owned task for user-a, then attempt hijack by user-b -> rejected!
    const createdA = pool.registerScheduledTaskOwner("task-a-1", {
      slotId: "slot-shared",
      userId: "user-a",
      title: "User A Task",
      prompt: "Report for A",
      scheduleText: "每天 08:30",
      status: "active",
    });
    assert.equal(createdA.userId, "user-a");

    const hijack = pool.registerScheduledTaskOwner("task-a-1", {
      slotId: "slot-shared",
      userId: "user-b",
      title: "Hijacked",
    });
    assert.equal(hijack, null, "Cross-user scheduled task hijack must be rejected");
    assert.equal(pool.getScheduledTaskOwner("task-a-1", "slot-shared").userId, "user-a");

    // 3. Reconcile upstream list containing:
    //    - task-a-1 (owned by user-a)
    //    - task-legacy-a (no owner row yet, but cid 4f27231b23992370 belongs to user-a -> safe auto-claim!)
    //    - task-unowned-cdp (unowned cid 94f6a57a4b14b160 -> STRICTLY hidden from ALL users!)
    const upstream = [
      { id: "task-a-1", title: "User A Task", schedule: "Daily", status: "active", enabled: true, cid: "" },
      { id: "task-legacy-a", title: "提醒查看系统备份状态", schedule: "Weekly", status: "active", enabled: true, cid: "4f27231b23992370" },
      { id: "task-unowned-cdp", title: "总结全球AI行业头条新闻", schedule: "Daily", status: "active", enabled: true, cid: "94f6a57a4b14b160" },
    ];

    const recA = pool.reconcileUpstreamScheduledTasks("slot-shared", upstream, { currentUserId: "user-a" });
    assert.deepEqual(
      recA.visibleTasks.map((t) => t.id).sort(),
      ["task-a-1", "task-legacy-a"],
      "User A must see only owned + safely auto-claimed tasks, NEVER unowned CDP task"
    );

    const recB = pool.reconcileUpstreamScheduledTasks("slot-shared", upstream, { currentUserId: "user-b" });
    assert.equal(recB.visibleTasks.length, 0, "User B must see ZERO of User A's or unowned tasks");

    // 4. Google cloud scheduler delivers a new runCid for task-a-1 -> attributed ONLY to user-a with unread flag!
    const recCloud = pool.reconcileUpstreamScheduledTasks(
      "slot-shared",
      [{ id: "task-a-1", title: "User A Task", schedule: "Daily", status: "active", enabled: true, cid: "cloud_run_a_777" }],
      { currentUserId: "user-a" }
    );
    assert.equal(recCloud.newlyDelivered, 1);
    assert.equal(recCloud.unreadCount, 1);
    assert.equal(pool.getConversationOwner("cloud_run_a_777", "slot-shared").userId, "user-a");
    assert.equal(pool.countUserUnreadScheduledRuns("user-a", "slot-shared"), 1);
    assert.equal(pool.countUserUnreadScheduledRuns("user-b", "slot-shared"), 0);

    // Reading the conversation clears user-a's unread badge (and user-b cannot clear user-a's!)
    pool.markScheduledTaskReadByCid("cloud_run_a_777", { slotId: "slot-shared", userId: "user-b" });
    assert.equal(pool.countUserUnreadScheduledRuns("user-a", "slot-shared"), 1);
    pool.markScheduledTaskReadByCid("cloud_run_a_777", { slotId: "slot-shared", userId: "user-a" });
    assert.equal(pool.countUserUnreadScheduledRuns("user-a", "slot-shared"), 0);

    // 5. Automatic exact-minute dispatch: one Once task + one recurring Daily task due at 19:12
    const dueMs = Date.parse("2026-12-05T11:12:00.000Z");
    pool.registerScheduledTaskOwner("task-once-a", {
      slotId: "slot-shared",
      userId: "user-a",
      title: "Once Auto Task",
      prompt: "Ping A",
      repeatMode: "once",
      runDate: "2026-12-05",
      runTime: "19:12",
      timezone: "Asia/Shanghai",
      status: "active",
      autoDispatchAt: dueMs,
    });
    pool.registerScheduledTaskOwner("task-daily-a", {
      slotId: "slot-shared",
      userId: "user-a",
      title: "Daily Auto Task",
      prompt: "Daily ping A",
      repeatMode: "daily",
      runTime: "19:12",
      timezone: "Asia/Shanghai",
      status: "active",
      autoDispatchAt: dueMs,
    });

    // Before due time -> nothing fires
    await pool.runDueScheduledDispatches();
    assert.equal(runCalls.length, 0);

    // Advance clock to due time -> both fire & bind delivered conversations exclusively to user-a!
    clockMs = dueMs + 2000;
    await pool.runDueScheduledDispatches();
    assert.equal(runCalls.length, 2);
    assert.equal(pool.getConversationOwner("auto_once_cid_a", "slot-shared").userId, "user-a");
    assert.equal(pool.getConversationOwner("auto_daily_cid_a", "slot-shared").userId, "user-a");
    assert.equal(pool.listUserConversationIds("user-b", "slot-shared").length, 0);
    assert.equal(pool.countUserUnreadScheduledRuns("user-a", "slot-shared"), 2);
    assert.equal(pool.countUserUnreadScheduledRuns("user-b", "slot-shared"), 0);
    assert.ok(listSyncedSlots.includes("slot-shared"), "onLocalListSynced should invalidate list SWR");

    const afterOnce = pool.getScheduledTaskOwner("task-once-a", "slot-shared");
    assert.equal(afterOnce.autoDispatchAt, null, "Once task must not re-fire");
    assert.equal(afterOnce.status, "paused");
    assert.equal(afterOnce.lastRunCid, "auto_once_cid_a");

    const afterDaily = pool.getScheduledTaskOwner("task-daily-a", "slot-shared");
    assert.equal(afterDaily.autoDispatchAt, Date.parse("2026-12-06T11:12:00.000Z"), "Daily task rolls to next day");
    assert.equal(afterDaily.status, "active");
  } finally {
    await pool.shutdownAll();
    try { localTextCache.close?.(); } catch {}
    try { db.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Workspace /api/gemini/scheduled routes enforce HTTP 403 cross-user isolation before touching Chrome", async () => {
  const dir = makeTempDir();
  const db = new DatabaseSync(path.join(dir, "control.db"));
  db.exec(`
    CREATE TABLE IF NOT EXISTS gemini_slots (id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, role TEXT NOT NULL DEFAULT 'user', enabled INTEGER NOT NULL DEFAULT 1, slot_id TEXT NOT NULL);
    INSERT INTO gemini_slots(id, enabled) VALUES ('slot-shared', 1);
    INSERT INTO users(id, role, enabled, slot_id) VALUES ('user-a', 'user', 1, 'slot-shared'), ('user-b', 'user', 1, 'slot-shared');
  `);
  const localTextCache = createLocalTextCacheStore({ dataDir: dir, enabled: true });

  const upstreamTasks = [
    { id: "unowned-cdp-uuid", title: "CDP Unowned", schedule: "Daily", status: "active", enabled: true, cid: "94f6a57a4b14b160" },
  ];
  const featureCalls = [];
  const fakeRuntime = {
    slotId: "slot-shared",
    isStarted: () => true,
    isLoginLocked: () => false,
    getTaskLease: () => null,
    getSlotState: () => ({ status: "ready", busy: false, queueDepth: 0 }),
    getPageForCid: () => null,
    clearAbort: () => {},
    busy: false,
    queueDepth: 0,
  };

  const pool = createSlotPool({
    db,
    dataDir: dir,
    localTextCache,
    autoStartScheduledDispatcher: false,
    autoStartLocalTextSync: false,
  });
  pool.getSlotRuntime = (sid) => (sid === "slot-shared" ? fakeRuntime : null);
  pool.getSlotMeta = () => ({ slotId: "slot-shared", enabled: true, status: "ready" });

  const users = {
    "tok-a": { id: "user-a", username: "alice", role: "user", slotId: "slot-shared", disabled: false },
    "tok-b": { id: "user-b", username: "bob", role: "user", slotId: "slot-shared", disabled: false },
  };
  const requireAuth = (req, res, next) => {
    const tok = String(req.headers["x-test-token"] || "");
    const u = users[tok];
    if (!u) return res.status(401).json({ ok: false, code: "UNAUTHORIZED" });
    req.user = u;
    next();
  };

  const router = createWorkspaceRouter({
    slotPool: pool,
    requireAuth,
    mediaStreamRelay: false,
    uploadStreamRelay: false,
    conversationsMod: {
      listConversations: async () => ({ items: [{ cid: "run_cid_a1", title: "Alice Run" }], pinnedItems: [] }),
      getConversation: async (_r, opts) => ({
        cid: opts.cid,
        title: "Chat With Chip",
        turns: [
          {
            role: "model",
            markdown: "Scheduled!",
            interactiveCards: [
              {
                cardId: "ic_1",
                kind: "scheduled_task",
                title: "Chat Created Task",
                body: "Daily",
                scheduledTaskId: "chat-chip-uuid-1",
              },
            ],
          },
        ],
      }),
      renameConversation: async (_r, opts) => ({ ok: true, cid: opts.cid, title: opts.title }),
    },
    workspaceFeaturesMod: {
      listScheduledTasks: async () => {
        featureCalls.push("list");
        return { items: [...upstreamTasks] };
      },
      getScheduledTaskDetail: async (_r, opts) => {
        featureCalls.push(`detail:${opts.id}`);
        return { task: { id: opts.id, title: "Alice Morning", prompt: "Full prompt", schedule: "每天 08:30", status: "active", enabled: true } };
      },
      createScheduledTask: async (_r, opts) => {
        featureCalls.push(`create:${opts.userId}`);
        const task = {
          id: `uuid-${opts.userId}-1`,
          title: opts.title,
          prompt: opts.prompt,
          schedule: opts.schedule || "每天 08:30",
          status: "active",
          enabled: true,
        };
        upstreamTasks.push(task);
        return { task };
      },
      updateScheduledTask: async (_r, opts) => {
        featureCalls.push(`update:${opts.id}`);
        return { task: { id: opts.id, ...opts.patch } };
      },
      runScheduledTaskNow: async (_r, opts) => {
        featureCalls.push(`run:${opts.id}`);
        return { id: opts.id, cid: "run_cid_a1", href: "/app/run_cid_a1", triggeredAt: new Date().toISOString() };
      },
      deleteScheduledTask: async (_r, opts) => {
        featureCalls.push(`delete:${opts.id}`);
        const idx = upstreamTasks.findIndex((t) => t.id === opts.id);
        if (idx >= 0) upstreamTasks.splice(idx, 1);
        return { id: opts.id, deleted: true };
      },
    },
  });

  const app = express();
  app.use(router);
  const srv = await startHttpServer(app);

  try {
    const hdrA = { "content-type": "application/json", "x-test-token": "tok-a" };
    const hdrB = { "content-type": "application/json", "x-test-token": "tok-b" };

    // 1. Alice creates a scheduled task
    const createRes = await fetch(`${srv.baseUrl}/api/gemini/scheduled`, {
      method: "POST",
      headers: hdrA,
      body: JSON.stringify({ title: "Alice Morning", prompt: "Summarize AI", schedule: "每天 08:30" }),
    });
    assert.equal(createRes.status, 200);
    const created = await createRes.json();
    assert.equal(created.task.id, "uuid-user-a-1");

    // 2. Alice sees ONLY her task (NOT unowned-cdp-uuid)
    const listA = await (await fetch(`${srv.baseUrl}/api/gemini/scheduled`, { headers: hdrA })).json();
    assert.deepEqual(listA.items.map((t) => t.id), ["uuid-user-a-1"]);
    assert.deepEqual(listA.counts, { all: 1, active: 1, paused: 0 });

    // 3. Bob on the SAME shared Google slot sees ZERO tasks!
    const listB = await (await fetch(`${srv.baseUrl}/api/gemini/scheduled`, { headers: hdrB })).json();
    assert.equal(listB.items.length, 0);
    assert.deepEqual(listB.counts, { all: 0, active: 0, paused: 0 });

    // 4. Bob tries GET / PATCH / RUN / READ / DELETE on Alice's task -> ALL 403 FORBIDDEN & ZERO upstream Chrome calls!
    const callsBefore = featureCalls.length;
    const forbiddenChecks = [
      ["GET", "/api/gemini/scheduled/uuid-user-a-1"],
      ["PATCH", "/api/gemini/scheduled/uuid-user-a-1", { enabled: false }],
      ["POST", "/api/gemini/scheduled/uuid-user-a-1/run", {}],
      ["POST", "/api/gemini/scheduled/uuid-user-a-1/read", {}],
      ["DELETE", "/api/gemini/scheduled/uuid-user-a-1"],
      ["DELETE", "/api/gemini/scheduled/unowned-cdp-uuid"],
    ];
    for (const [method, urlPath, body] of forbiddenChecks) {
      const r = await fetch(`${srv.baseUrl}${urlPath}`, {
        method,
        headers: hdrB,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      assert.equal(r.status, 403, `Expected 403 for Bob ${method} ${urlPath}, got ${r.status}`);
      const j = await r.json();
      assert.equal(j.code, "FORBIDDEN");
    }
    assert.equal(featureCalls.length, callsBefore, "Cross-user 403 must block BEFORE touching Chrome!");

    // 5. Alice triggers Run now -> gets run_cid_a1, Bob is blocked 403 on GET /conversations/run_cid_a1!
    const runRes = await fetch(`${srv.baseUrl}/api/gemini/scheduled/uuid-user-a-1/run`, {
      method: "POST",
      headers: hdrA,
    });
    assert.equal(runRes.status, 200);
    const runJson = await runRes.json();
    assert.equal(runJson.cid, "run_cid_a1");

    const convB = await fetch(`${srv.baseUrl}/api/gemini/conversations/run_cid_a1`, { headers: hdrB });
    assert.equal(convB.status, 403, "Bob must get 403 on Alice's scheduled run conversation");

    const convListB = await (await fetch(`${srv.baseUrl}/api/gemini/conversations`, { headers: hdrB })).json();
    assert.equal(convListB.items.length, 0, "Bob's sidebar must not contain Alice's scheduled run conversation");

    // 6. Reading Alice's conversation containing a <remy-scheduled-task-chip> UUID auto-registers ownership for Alice!
    const convA = await fetch(`${srv.baseUrl}/api/gemini/conversations/run_cid_a1`, { headers: hdrA });
    assert.equal(convA.status, 200);
    assert.equal(pool.getScheduledTaskOwner("chat-chip-uuid-1", "slot-shared")?.userId, "user-a");

    // 7. Unread-count endpoint reads SQLite in 0ms without invoking listScheduledTasks
    const callsBeforeUnread = featureCalls.length;
    const unreadRes = await (await fetch(`${srv.baseUrl}/api/gemini/scheduled/unread-count`, { headers: hdrA })).json();
    assert.equal(unreadRes.ok, true);
    assert.equal(unreadRes.unreadCount, 0);
    assert.equal(featureCalls.length, callsBeforeUnread);

    // 8. Alice deletes her own task -> 200 OK & ownership row removed
    const delA = await fetch(`${srv.baseUrl}/api/gemini/scheduled/uuid-user-a-1`, { method: "DELETE", headers: hdrA });
    assert.equal(delA.status, 200);
    assert.equal(pool.getScheduledTaskOwner("uuid-user-a-1", "slot-shared"), null);

    // 9. Cross-device SSE sync (/api/gemini/events): Alice's second device receives workspace_sync immediately on mutation, Bob receives ZERO cross-user events!
    const acA = new AbortController();
    const acB = new AbortController();
    const eventsA = [];
    const eventsB = [];
    const pumpSse = async (url, headers, signal, out) => {
      const resp = await fetch(url, { headers, signal });
      assert.equal(resp.status, 200);
      const reader = resp.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          const frames = buf.split("\n\n");
          buf = frames.pop() || "";
          for (const f of frames) {
            const evMatch = f.match(/^event:\s*(.+)$/m);
            const dataMatch = f.match(/^data:\s*(.+)$/m);
            if (evMatch && dataMatch) {
              try {
                out.push({ event: evMatch[1].trim(), data: JSON.parse(dataMatch[1].trim()) });
              } catch {}
            }
          }
        }
      } catch {}
    };
    const sseTaskA = pumpSse(`${srv.baseUrl}/api/gemini/events`, { "x-test-token": "tok-a" }, acA.signal, eventsA);
    const sseTaskB = pumpSse(`${srv.baseUrl}/api/gemini/events`, { "x-test-token": "tok-b" }, acB.signal, eventsB);

    const waitUntil = async (fn, ms = 1500) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (fn()) return true;
        await new Promise((r) => setTimeout(r, 25));
      }
      return fn();
    };
    assert.equal(await waitUntil(() => eventsA.some((e) => e.event === "connected") && eventsB.some((e) => e.event === "connected")), true);

    const renameRes = await fetch(`${srv.baseUrl}/api/gemini/conversations/run_cid_a1`, {
      method: "PATCH",
      headers: hdrA,
      body: JSON.stringify({ title: "跨端实时同步标题" }),
    });
    assert.equal(renameRes.status, 200);

    assert.equal(
      await waitUntil(() => eventsA.some((e) => e.event === "workspace_sync" && e.data?.reason === "conversation_renamed" && e.data?.cid === "run_cid_a1")),
      true,
      `Alice SSE must receive conversation_renamed event, got: ${JSON.stringify(eventsA)}`
    );
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(
      eventsB.some((e) => e.event === "workspace_sync"),
      false,
      `Bob SSE must NEVER receive Alice workspace_sync events, got: ${JSON.stringify(eventsB)}`
    );

    acA.abort();
    acB.abort();
    await Promise.allSettled([sseTaskA, sseTaskB]);
  } finally {
    await srv.close();
    await pool.shutdownAll();
    try { localTextCache.close?.(); } catch {}
    try { db.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
