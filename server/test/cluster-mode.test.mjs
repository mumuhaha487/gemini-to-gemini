import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { hashPassword } from "../src/db.mjs";
import { createServerRuntime } from "../src/server.mjs";
import {
  CLUSTER_KEY_HEADER,
  formatCompositeSlotTarget,
  normalizeSlaveEndpoint,
  parseCompositeSlotTarget,
} from "../src/cluster-manager.mjs";

function createTestControlDb(tmpDir, { slotId = "slot-1", slotName = "Slot-1", adminPass = "AdminPass123!" } = {}) {
  const dbPath = path.join(tmpDir, "control.db");
  const testDb = new DatabaseSync(dbPath);
  testDb.exec("PRAGMA journal_mode = WAL");
  testDb.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user',
      enabled INTEGER NOT NULL DEFAULT 1,
      slot_id TEXT NULL,
      remote_node_id TEXT NOT NULL DEFAULT '',
      remote_slot_id TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE gemini_slots (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      description TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      proxy_override TEXT NOT NULL DEFAULT '',
      profile_dir TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE web_sessions (
      token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE system_config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE user_conversations (
      user_id TEXT NOT NULL,
      slot_id TEXT NOT NULL,
      cid TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, slot_id, cid)
    );
  `);
  const now = new Date().toISOString();
  const profileDir = path.join(tmpDir, "slots", slotId, "profile");
  fs.mkdirSync(profileDir, { recursive: true });
  testDb
    .prepare(
      "INSERT INTO gemini_slots(id, name, description, enabled, proxy_override, profile_dir, created_at, updated_at) VALUES (?, ?, '', 1, '', ?, ?, ?)"
    )
    .run(slotId, slotName, profileDir, now, now);
  testDb
    .prepare(
      "INSERT INTO users(id, username, password_hash, role, enabled, slot_id, created_at, updated_at) VALUES (?, 'admin', ?, 'admin', 1, ?, ?, ?)"
    )
    .run(crypto.randomUUID(), hashPassword(adminPass), slotId, now, now);
  testDb
    .prepare(
      "INSERT INTO users(id, username, password_hash, role, enabled, slot_id, created_at, updated_at) VALUES (?, 'normaluser', ?, 'user', 1, ?, ?, ?)"
    )
    .run(crypto.randomUUID(), hashPassword("UserPass123!"), slotId, now, now);
  testDb.prepare("INSERT INTO system_config(key, value) VALUES ('default_proxy', 'direct')").run();
  testDb.prepare("INSERT INTO system_config(key, value) VALUES ('relay_provider', 'local-10808')").run();
  testDb.prepare("INSERT INTO system_config(key, value) VALUES ('relay_secret', ?)").run(crypto.randomBytes(24).toString("hex"));
  return testDb;
}

function createMockSlotPool(testDb) {
  const runtimes = new Map();
  const configStore = {
    getConfig(k, fb = "") {
      const r = testDb.prepare("SELECT value FROM system_config WHERE key = ?").get(String(k));
      return r ? r.value : fb;
    },
    setConfig(k, v) {
      testDb
        .prepare("INSERT INTO system_config(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(String(k), String(v));
    },
  };

  return {
    db: testDb,
    configStore,
    async listSlotStatuses() {
      const rows = testDb.prepare("SELECT id, name, enabled FROM gemini_slots").all();
      return rows.map((r) => ({
        slotId: r.id,
        id: r.id,
        name: r.name,
        enabled: Boolean(r.enabled),
        online: true,
        googleSignedIn: true,
        googleAccount: { email: `${r.id}@example.test`, name: r.name },
        busy: false,
        queueDepth: 0,
      }));
    },
    getSlotRuntime(slotId) {
      if (!runtimes.has(slotId)) {
        runtimes.set(slotId, {
          slotId,
          online: true,
          googleSignedIn: true,
          page: null,
          context: null,
          mediaUrls: new Map(),
          enqueue: async (fn) => await fn(),
          getStatus: () => ({
            slotId,
            online: true,
            googleSignedIn: true,
            googleAccount: { email: `${slotId}@example.test` },
          }),
        });
      }
      return runtimes.get(slotId);
    },
    getSlotContext(slotId) {
      return this.getSlotRuntime(slotId);
    },
    assertConversationAccess({ userId, slotId, cid }) {
      const existing = testDb
        .prepare("SELECT user_id FROM user_conversations WHERE slot_id = ? AND cid = ?")
        .get(slotId, cid);
      if (existing && existing.user_id !== userId) {
        const err = new Error("无权访问其他用户的对话");
        err.status = 403;
        err.code = "FORBIDDEN";
        throw err;
      }
    },
    registerConversationOwner(cid, { userId, slotId } = {}) {
      testDb
        .prepare("INSERT OR IGNORE INTO user_conversations(user_id, slot_id, cid, created_at) VALUES (?, ?, ?, ?)")
        .run(userId, slotId, cid, Date.now());
    },
    recordConversationOwnership({ userId, slotId, cid }) {
      this.registerConversationOwner(cid, { userId, slotId });
    },
    claimConversation(userId, slotId, cid) {
      this.recordConversationOwnership({ userId, slotId, cid });
    },
    listOwnedConversationIds(userId, slotId) {
      return new Set(
        testDb
          .prepare("SELECT cid FROM user_conversations WHERE user_id = ? AND slot_id = ?")
          .all(userId, slotId)
          .map((r) => r.cid)
      );
    },
    async reloadSlots() {},
    async shutdownAll() {},
  };
}

async function listenOnEphemeral(app) {
  const srv = await new Promise((resolve, reject) => {
    const s = app.listen({ host: "127.0.0.1", port: 0 }, () => resolve(s));
    s.once("error", reject);
  });
  const addr = srv.address();
  return { server: srv, port: addr.port, baseUrl: `http://127.0.0.1:${addr.port}` };
}

describe("Multi-Node Master / Slave Cluster Architecture", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "g2g-cluster-test-"));
  const slaveDir = path.join(tmpRoot, "slave");
  const masterDir = path.join(tmpRoot, "master");
  fs.mkdirSync(slaveDir, { recursive: true });
  fs.mkdirSync(masterDir, { recursive: true });

  let slaveDb;
  let masterDb;
  let slaveRuntime;
  let masterRuntime;
  let slaveHttp;
  let masterHttp;
  let slaveAdminToken = "";
  let masterAdminToken = "";
  let slaveKeyPlain = "";
  let createdNodeId = "";
  let prevNativeX11;

  before(async () => {
    prevNativeX11 = process.env.CHROME_NATIVE_X11;
    process.env.CHROME_NATIVE_X11 = "1";

    slaveDb = createTestControlDb(slaveDir, { slotId: "slave-slot-1", slotName: "US-Slave-Ultra" });
    masterDb = createTestControlDb(masterDir, { slotId: "master-slot-1", slotName: "Master-Local-1" });

    const slavePool = createMockSlotPool(slaveDb);
    const masterPool = createMockSlotPool(masterDb);

    const mockConversationsMod = {
      async listConversations(runtime) {
        return {
          items: [
            { cid: "c_alice_1", title: "Alice Private Chat" },
            { cid: "c_bob_1", title: "Bob Private Chat" },
          ],
          slotId: runtime.slotId,
        };
      },
      async getConversation(runtime, cid) {
        return { cid, title: `Loaded ${cid}`, turns: [{ role: "assistant", text: `From ${runtime.slotId}` }] };
      },
    };

    const mockChatActionsMod = {
      async streamChatMessage(runtime, opts, emit) {
        const cid = opts.cid || "c_alice_1";
        const stagedCount = Array.isArray(opts.stagedFiles) ? opts.stagedFiles.length : 0;
        const stagedBytes = stagedCount > 0 ? opts.stagedFiles[0].buffer.length : 0;
        emit("meta", { cid, model: opts.model || "hydrogen", slotId: runtime.slotId });
        emit("delta", {
          cid,
          text: `Slave(${runtime.slotId}) received ${stagedCount} staged(${stagedBytes}B): ${opts.prompt}`,
        });
        emit("done", {
          cid,
          text: `Slave(${runtime.slotId}) received ${stagedCount} staged(${stagedBytes}B): ${opts.prompt}`,
        });
        return { cid };
      },
    };

    const mockLoginManager = {
      getLoginStateSnapshot: () => ({ active: false, state: "idle", remoteMode: false, sseClients: 0 }),
      startLogin: async (slotId) => ({ sessionId: `sess_${slotId}`, state: "running" }),
      stopLogin: async (slotId) => ({ stopped: true, slotId }),
      getStatus: async (slotId) => ({ active: false, state: "idle", slotId }),
      stopAll: async () => {},
    };

    slaveRuntime = createServerRuntime({
      nodeType: "slave",
      dbInstance: slaveDb,
      slotPoolInstance: slavePool,
      loginManagerInstance: mockLoginManager,
      workspaceRouterOverrides: {
        conversationsMod: mockConversationsMod,
        chatActionsMod: mockChatActionsMod,
      },
      startClusterSync: false,
    });
    masterRuntime = createServerRuntime({
      nodeType: "master",
      dbInstance: masterDb,
      slotPoolInstance: masterPool,
      loginManagerInstance: mockLoginManager,
      workspaceRouterOverrides: {
        conversationsMod: mockConversationsMod,
        chatActionsMod: mockChatActionsMod,
      },
      startClusterSync: false,
    });

    slaveRuntime.setBootProxyResult({ ok: true });
    masterRuntime.setBootProxyResult({ ok: true });
    slaveHttp = await listenOnEphemeral(slaveRuntime.app);
    masterHttp = await listenOnEphemeral(masterRuntime.app);
  });

  after(async () => {
    if (prevNativeX11 === undefined) delete process.env.CHROME_NATIVE_X11;
    else process.env.CHROME_NATIVE_X11 = prevNativeX11;
    slaveRuntime?.stopBackgroundTimers?.();
    masterRuntime?.stopBackgroundTimers?.();
    await new Promise((r) => slaveHttp?.server?.close(r));
    await new Promise((r) => masterHttp?.server?.close(r));
    try { slaveDb?.close(); } catch {}
    try { masterDb?.close(); } catch {}
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("parses and normalizes slave endpoints & composite slot targets safely", () => {
    const ep = normalizeSlaveEndpoint({ protocol: "http", host: "10.0.0.8", port: 18848 });
    assert.equal(ep.baseUrl, "http://10.0.0.8:18848");
    const parsed = parseCompositeSlotTarget("node:node-abc:slot-xyz");
    assert.deepEqual(parsed, {
      isRemote: true,
      localSlotId: null,
      remoteNodeId: "node-abc",
      remoteSlotId: "slot-xyz",
    });
    assert.equal(formatCompositeSlotTarget({ remoteNodeId: "node-abc", remoteSlotId: "slot-xyz" }), "node:node-abc:slot-xyz");
  });

  it("advertises nodeType on /api/health and enforces Slave admin-only & no-direct-chat isolation", async () => {
    const sHealth = await fetch(`${slaveHttp.baseUrl}/api/health`).then((r) => r.json());
    assert.equal(sHealth.nodeType, "slave");
    assert.equal(sHealth.isSlave, true);

    const mHealth = await fetch(`${masterHttp.baseUrl}/api/health`).then((r) => r.json());
    assert.equal(mHealth.nodeType, "master");
    assert.equal(mHealth.isMaster, true);

    // Non-admin user cannot log into Slave
    const normalLogin = await fetch(`${slaveHttp.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "normaluser", password: "UserPass123!" }),
    });
    assert.equal(normalLogin.status, 403);

    // Admin logs into Slave & Master
    const sAdminRes = await fetch(`${slaveHttp.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "AdminPass123!" }),
    }).then((r) => r.json());
    assert.equal(sAdminRes.ok, true);
    assert.equal(sAdminRes.nodeType, "slave");
    slaveAdminToken = sAdminRes.token;

    const mAdminRes = await fetch(`${masterHttp.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "AdminPass123!" }),
    }).then((r) => r.json());
    assert.equal(mAdminRes.ok, true);
    masterAdminToken = mAdminRes.token;

    // Even Slave admin cannot directly access /api/gemini/* on Slave without X-Cluster-Key
    const directChatOnSlave = await fetch(`${slaveHttp.baseUrl}/api/gemini/status`, {
      headers: { Authorization: `Bearer ${slaveAdminToken}` },
    });
    assert.equal(directChatOnSlave.status, 403);
  });

  it("creates connection key on Slave, connects & syncs from Master, and proxies Slave slot management", async () => {
    // Slave admin creates key
    const createKeyRes = await fetch(`${slaveHttp.baseUrl}/api/admin/cluster/keys`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${slaveAdminToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "Main-Master-Link" }),
    });
    assert.equal(createKeyRes.status, 201);
    const keyData = await createKeyRes.json();
    assert.equal(keyData.ok, true);
    assert.ok(keyData.plainKey.startsWith("g2g_sk_"));
    slaveKeyPlain = keyData.plainKey;

    // Wrong key rejected by Slave /api/cluster/v1/info
    const badInfo = await fetch(`${slaveHttp.baseUrl}/api/cluster/v1/info`, {
      headers: { [CLUSTER_KEY_HEADER]: "g2g_sk_wrong_key_12345" },
    });
    assert.equal(badInfo.status, 401);

    // Master rejects adding Slave with wrong key
    const badAdd = await fetch(`${masterHttp.baseUrl}/api/admin/cluster/nodes`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${masterAdminToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: "US-Slave",
        protocol: "http",
        host: "127.0.0.1",
        port: slaveHttp.port,
        apiKey: "g2g_sk_wrong_key_12345",
      }),
    });
    assert.equal(badAdd.status, 400);

    // Master adds Slave with valid IP + Port + Key
    const goodAdd = await fetch(`${masterHttp.baseUrl}/api/admin/cluster/nodes`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${masterAdminToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: "US-Slave",
        protocol: "http",
        host: "127.0.0.1",
        port: slaveHttp.port,
        apiKey: slaveKeyPlain,
      }),
    });
    assert.equal(goodAdd.status, 201);
    const addJson = await goodAdd.json();
    assert.equal(addJson.ok, true);
    assert.equal(addJson.syncOk, true);
    assert.equal(addJson.node.status, "online");
    assert.equal(addJson.node.remoteSlots.length, 1);
    assert.equal(addJson.node.remoteSlots[0].slotId, "slave-slot-1");
    assert.equal(addJson.node.remoteSlots[0].googleEmail, "slave-slot-1@example.test");
    createdNodeId = addJson.node.id;

    // Master proxies creating a new slot on Slave & starting/stopping remote login on Slave
    const remoteLoginStart = await fetch(
      `${masterHttp.baseUrl}/api/admin/cluster/nodes/${createdNodeId}/slots/slave-slot-1/login/start`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${masterAdminToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ openRemoteBrowser: true }),
      }
    ).then((r) => r.json());
    assert.equal(remoteLoginStart.ok, true);
    assert.equal(remoteLoginStart.sessionId, "sess_slave-slot-1");

    const remoteLoginStop = await fetch(
      `${masterHttp.baseUrl}/api/admin/cluster/nodes/${createdNodeId}/slots/slave-slot-1/login/stop`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${masterAdminToken}`,
          "Content-Type": "text/plain",
        },
        body: JSON.stringify({ reason: "beacon_close" }),
      }
    ).then((r) => r.json());
    assert.equal(remoteLoginStop.ok, true);
    assert.equal(remoteLoginStop.stopped, true);
  });

  it("binds Master users to Slave slot, streams uploads & SSE chat through Master->Slave, and isolates users", async () => {
    const compositeTarget = `node:${createdNodeId}:slave-slot-1`;

    // Create alice & bob on Master bound to the SAME Slave slot
    for (const uname of ["alice", "bob"]) {
      const res = await fetch(`${masterHttp.baseUrl}/api/admin/users`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${masterAdminToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          username: uname,
          password: "UserPass123!",
          role: "user",
          slotId: compositeTarget,
        }),
      });
      assert.equal(res.status, 201);
      const data = await res.json();
      assert.equal(data.user.isRemoteSlot, true);
      assert.equal(data.user.remoteNodeId, createdNodeId);
      assert.equal(data.user.remoteSlotId, "slave-slot-1");
      assert.equal(data.user.nodeName, "US-Slave");
    }

    const aliceLogin = await fetch(`${masterHttp.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "alice", password: "UserPass123!" }),
    }).then((r) => r.json());
    const bobLogin = await fetch(`${masterHttp.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "bob", password: "UserPass123!" }),
    }).then((r) => r.json());

    // /api/auth/me exposes composite slotId + remoteNodeName + slotEnabled=true
    const aliceMe = await fetch(`${masterHttp.baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${aliceLogin.token}` },
    }).then((r) => r.json());
    assert.equal(aliceMe.user.slotId, compositeTarget);
    assert.equal(aliceMe.user.isRemoteSlot, true);
    assert.equal(aliceMe.user.remoteNodeName, "US-Slave");
    assert.equal(aliceMe.user.slotEnabled, true);

    // 1. Alice uploads binary PNG through Master -> Slave (zero-buffering RAM staging)
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const uploadRes = await fetch(`${masterHttp.baseUrl}/api/gemini/upload/stream`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${aliceLogin.token}`,
        "Content-Type": "image/png",
        "X-File-Name": encodeURIComponent("screenshot.png"),
        "X-File-Size": String(fakePng.length),
      },
      body: fakePng,
    });
    assert.equal(uploadRes.status, 200);
    const uploadJson = await uploadRes.json();
    assert.equal(uploadJson.ok, true);
    assert.ok(uploadJson.uploadPath.startsWith("staged://"));

    // 2. Alice streams SSE chat through Master -> Slave referencing her uploaded image
    const chatRes = await fetch(`${masterHttp.baseUrl}/api/gemini/chat/stream`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${aliceLogin.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        prompt: "What is in this image?",
        model: "hydrogen",
        uploads: [{ uploadId: uploadJson.uploadId, uploadPath: uploadJson.uploadPath, name: "screenshot.png", mimeType: "image/png" }],
      }),
    });
    assert.equal(chatRes.status, 200);
    assert.ok(chatRes.headers.get("content-type")?.includes("text/event-stream"));
    const sseText = await chatRes.text();
    assert.ok(sseText.includes("Slave(slave-slot-1) received 1 staged(12B): What is in this image?"));
    assert.ok(sseText.includes("event: done"));

    // 3. Per-user conversation isolation on Slave: Alice's c_alice_1 cannot be read by Bob!
    const aliceConv = await fetch(`${masterHttp.baseUrl}/api/gemini/conversations/c_alice_1`, {
      headers: { Authorization: `Bearer ${aliceLogin.token}` },
    });
    assert.equal(aliceConv.status, 200);

    const bobHijack = await fetch(`${masterHttp.baseUrl}/api/gemini/conversations/c_alice_1`, {
      headers: { Authorization: `Bearer ${bobLogin.token}` },
    });
    assert.equal(bobHijack.status, 403);
  });
});
