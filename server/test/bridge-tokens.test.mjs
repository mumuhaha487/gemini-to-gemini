import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import { ensureBridgeAndMigrationSchema } from "../src/db.mjs";
import {
  createBridgeStore,
  computeBridgeHmacSignature,
  canonicalizeArgs,
  MAX_TMP_TOKEN_TTL_MS,
} from "../src/bridge-store.mjs";
import { createBridgeGateway } from "../src/bridge-gateway.mjs";
import { createBridgeRouter } from "../src/bridge-routes.mjs";

function createTestDb() {
  const db = new DatabaseSync(":memory:");
  ensureBridgeAndMigrationSchema(db);
  return db;
}

function listenApp(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

test("temporary token > 30d rejected, <= 30d accepted, and expires cleanly", () => {
  let fakeNow = 1_700_000_000_000;
  const db = createTestDb();
  const store = createBridgeStore(db, { nowFn: () => fakeNow });

  const bound = store.registerOrBindHost({
    ownerUserId: "u_alice",
    deviceName: "WIN-DEV-01",
    workspaceDir: "D:\\work",
  });
  store.touchHostHeartbeat(bound.host.hostId, { transportMode: "http_poll" });

  // > 30 days MUST be rejected
  assert.throws(
    () =>
      store.createAccessToken({
        hostId: bound.host.hostId,
        ownerUserId: "u_alice",
        tokenType: "tmp",
        ttlMs: MAX_TMP_TOKEN_TTL_MS + 60_000,
      }),
    (err) => err?.status === 400
  );

  // <= 30 days accepted
  const created = store.createAccessToken({
    hostId: bound.host.hostId,
    ownerUserId: "u_alice",
    label: "2小时临时",
    tokenType: "tmp",
    ttlMs: 2 * 3600 * 1000,
  });
  assert.ok(created.plaintextToken.startsWith("g2g_tmp_"));
  assert.equal(created.token.tokenType, "tmp");

  // Valid before expiry
  const okCheck = store.verifyAccessToken(created.plaintextToken, { callerUserId: "u_alice" });
  assert.equal(okCheck.ok, true);
  assert.equal(okCheck.token.tokenId, created.token.tokenId);

  // Advance clock past 2h -> rejected as expired
  fakeNow += 2 * 3600 * 1000 + 1000;
  const expCheck = store.verifyAccessToken(created.plaintextToken, { callerUserId: "u_alice" });
  assert.equal(expCheck.ok, false);
  assert.equal(expCheck.reason, "token_expired");
});

test("permanent token returned ONCE in plaintext via API & store, DB stores salted hash only, revocation is immediate", async () => {
  const db = createTestDb();
  const store = createBridgeStore(db);
  const gateway = createBridgeGateway({ bridgeStore: store, nodeType: "master" });

  const app = express();
  app.use(
    createBridgeRouter({
      bridgeStore: store,
      bridgeGateway: gateway,
      requireAuth: (req, _res, next) => {
        req.user = { id: "u_alice", role: "user" };
        next();
      },
      nodeType: "master",
    })
  );
  const srv = await listenApp(app);

  try {
    const bindResp = await fetch(`${srv.baseUrl}/api/bridge/hosts/bind`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceName: "WIN-PERM-01", workspaceDir: "D:\\work" }),
    });
    assert.equal(bindResp.status, 201);
    const bound = await bindResp.json();
    assert.ok(bound.hostSecret);
    store.touchHostHeartbeat(bound.host.hostId);

    // Create permanent token via HTTP API -> returns plaintext ONCE + initPrompt containing plaintext!
    const tokResp = await fetch(`${srv.baseUrl}/api/bridge/hosts/${bound.host.hostId}/tokens`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tokenType: "perm", label: "主工作机永久令牌" }),
    });
    assert.equal(tokResp.status, 201);
    const created = await tokResp.json();
    assert.ok(created.plaintextToken.startsWith("g2g_perm_"));
    assert.ok(created.initPrompt.includes(created.plaintextToken));
    assert.equal(created.oneTimeNotice.length > 0, true);

    // Verify DB stores ONLY salted hash, NEVER plaintext
    const dbRow = db
      .prepare("SELECT token_hash, token_salt, token_mask FROM bridge_tokens WHERE token_id = ?")
      .get(created.token.tokenId);
    assert.ok(dbRow.token_hash && dbRow.token_salt);
    assert.notEqual(dbRow.token_hash, created.plaintextToken);
    assert.equal(dbRow.token_hash.includes(created.plaintextToken), false);
    assert.equal(dbRow.token_mask.includes(created.plaintextToken), false);
    assert.ok(dbRow.token_mask.startsWith("g2g_perm_"));
    assert.ok(dbRow.token_mask.includes("..."));

    // List API NEVER returns plaintext
    const listResp = await fetch(`${srv.baseUrl}/api/bridge/hosts/${bound.host.hostId}/tokens`);
    const listed = await listResp.json();
    assert.equal(listed.tokens.length, 1);
    assert.equal(listed.tokens[0].plaintextToken, undefined);
    assert.equal(listed.tokens[0].tokenMask, dbRow.token_mask);

    // Valid before revocation
    assert.equal(store.verifyAccessToken(created.plaintextToken, { callerUserId: "u_alice" }).ok, true);

    // Delete via DELETE -> immediate hard deletion & invalidation (zero gray rows left in list!)
    const delResp = await fetch(`${srv.baseUrl}/api/bridge/tokens/${created.token.tokenId}`, { method: "DELETE" });
    assert.equal(delResp.status, 200);
    const delJson = await delResp.json();
    assert.equal(delJson.deleted, true);

    const afterRevoke = store.verifyAccessToken(created.plaintextToken, { callerUserId: "u_alice" });
    assert.equal(afterRevoke.ok, false);
    assert.equal(afterRevoke.reason, "token_not_found");

    const listAfterResp = await fetch(`${srv.baseUrl}/api/bridge/hosts/${bound.host.hostId}/tokens`);
    const listedAfter = await listAfterResp.json();
    assert.equal(listedAfter.tokens.length, 0);
  } finally {
    await srv.close();
    gateway.dispose();
  }
});

test("permission modes (full_unrestricted vs read_only) and access scopes (any_caller vs owner_only) are runtime-toggleable", async () => {
  const db = createTestDb();
  const store = createBridgeStore(db);
  const gateway = createBridgeGateway({ bridgeStore: store, nodeType: "master" });

  try {
    const bound = store.registerOrBindHost({
      ownerUserId: "u_owner",
      deviceName: "WIN-SWITCH-01",
      workspaceDir: "D:\\project",
      permissionMode: "read_only",
      accessScope: "owner_only",
    });
    store.touchHostHeartbeat(bound.host.hostId);

    const tok = store.createAccessToken({
      hostId: bound.host.hostId,
      ownerUserId: "u_owner",
      tokenType: "perm",
    });

    // 1. owner_only rejects cross-account caller u_other
    const otherDenied = store.verifyAccessToken(tok.plaintextToken, { callerUserId: "u_other" });
    assert.equal(otherDenied.ok, false);
    assert.equal(otherDenied.reason, "access_scope_denied");

    // 2. read_only denies shell_exec / fs_write / open_app
    const shellDenied = await gateway.dispatchCall({
      hostId: bound.host.hostId,
      tokenId: tok.token.tokenId,
      callerUserId: "u_owner",
      callId: "ro_shell_1",
      action: "shell_exec",
      args: { command: "echo hi" },
      permissionMode: "read_only",
    });
    assert.equal(shellDenied.status, "denied");
    assert.equal(shellDenied.reason, "read_only_mode_denied");

    // 3. Toggle host to full_unrestricted + any_caller at runtime!
    const updated = store.updateHostConfig(bound.host.hostId, "u_owner", {
      permissionMode: "full_unrestricted",
      accessScope: "any_caller",
    });
    assert.equal(updated.permissionMode, "full_unrestricted");
    assert.equal(updated.accessScope, "any_caller");

    // Cross-account caller u_other is now allowed!
    const otherAllowed = store.verifyAccessToken(tok.plaintextToken, { callerUserId: "u_other" });
    assert.equal(otherAllowed.ok, true);
    assert.equal(otherAllowed.effectivePermissionMode, "full_unrestricted");

    // Host executes shell_exec via poll + HMAC-signed result with zero approval prompt
    const pollPromise = gateway.pollCommandsForHost(bound.host.hostId, { holdMs: 2000 });
    const dispatchPromise = gateway.dispatchCall({
      hostId: bound.host.hostId,
      tokenId: tok.token.tokenId,
      callerUserId: "u_other",
      callId: "full_shell_1",
      action: "shell_exec",
      args: { command: "echo unrestricted-ok" },
      permissionMode: otherAllowed.effectivePermissionMode,
      timeoutMs: 3000,
    });

    const polled = await pollPromise;
    assert.equal(polled.calls.length, 1);
    assert.equal(polled.calls[0].action, "shell_exec");
    assert.equal(polled.calls[0].permission_mode, "full_unrestricted");

    const macKey = store.getHostMacKey(bound.host.hostId);
    const ts = Date.now();
    const nonce = "nonce_unrestricted_1";
    const sig = computeBridgeHmacSignature({
      macKey,
      callId: "full_shell_1",
      timestamp: ts,
      nonce,
      action: "result",
      args: { status: "ok", exit_code: 0 },
    });
    const sub = gateway.submitHostResult(bound.host.hostId, {
      call_id: "full_shell_1",
      status: "ok",
      exit_code: 0,
      duration_ms: 12,
      truncated: false,
      output: "unrestricted-ok",
      stderr: "",
      timestamp: ts,
      nonce,
      signature: sig,
    });
    assert.equal(sub.ok, true);

    const finalRes = await dispatchPromise;
    assert.equal(finalRes.status, "ok");
    assert.equal(finalRes.output, "unrestricted-ok");
  } finally {
    gateway.dispose();
  }
});

test("HOST_SECRET rotation, HMAC ±30s skew & anti-replay nonce, pause/resume, and Slave 400 rejection", async () => {
  let fakeNow = 1_700_100_000_000;
  const db = createTestDb();
  const store = createBridgeStore(db, { nowFn: () => fakeNow });

  const bound = store.registerOrBindHost({ ownerUserId: "u_admin", deviceName: "WIN-SEC" });
  const oldSecret = bound.hostSecret;
  const oldMacKey = store.getHostMacKey(bound.host.hostId);

  // Verify DB stores NO plaintext HOST_SECRET
  const hostRow = db.prepare("SELECT host_secret_hash, host_secret_salt FROM bridge_hosts WHERE host_id = ?").get(bound.host.hostId);
  assert.notEqual(hostRow.host_secret_hash, oldSecret);
  assert.ok(store.verifyHostSecret(bound.host.hostId, oldSecret));

  // Rotate secret -> old secret immediately fails, new secret succeeds
  const rotated = store.rotateHostSecret(bound.host.hostId, "u_admin");
  const newMacKey = store.getHostMacKey(bound.host.hostId);
  assert.notEqual(rotated.hostSecret, oldSecret);
  assert.equal(store.verifyHostSecret(bound.host.hostId, oldSecret), null);
  assert.ok(store.verifyHostSecret(bound.host.hostId, rotated.hostSecret));

  // Timestamp skew > ±30s rejected
  const skewTs = fakeNow - 45_000;
  const skewSig = computeBridgeHmacSignature({
    macKey: newMacKey,
    callId: "c1",
    timestamp: skewTs,
    nonce: "n_skew",
    action: "result",
    args: { ok: 1 },
  });
  const skewRes = store.verifyAndRecordHostHmac({
    hostId: bound.host.hostId,
    callId: "c1",
    timestamp: skewTs,
    nonce: "n_skew",
    action: "result",
    args: { ok: 1 },
    signature: skewSig,
  });
  assert.equal(skewRes.ok, false);
  assert.equal(skewRes.reason, "timestamp_out_of_window");

  // Valid HMAC succeeds once, replay with identical nonce is rejected!
  const goodSig = computeBridgeHmacSignature({
    macKey: newMacKey,
    callId: "c2",
    timestamp: fakeNow,
    nonce: "n_once",
    action: "result",
    args: { ok: 1 },
  });
  assert.equal(
    store.verifyAndRecordHostHmac({
      hostId: bound.host.hostId,
      callId: "c2",
      timestamp: fakeNow,
      nonce: "n_once",
      action: "result",
      args: { ok: 1 },
      signature: goodSig,
    }).ok,
    true
  );

  const replayUse = store.verifyAndRecordHostHmac({
    hostId: bound.host.hostId,
    callId: "c2",
    timestamp: fakeNow,
    nonce: "n_once",
    action: "result",
    args: { ok: 1 },
    signature: goodSig,
  });
  assert.equal(replayUse.ok, false);
  assert.equal(replayUse.reason, "nonce_replayed");

  // Old macKey rejected
  const oldKeySig = computeBridgeHmacSignature({
    macKey: oldMacKey,
    callId: "c3",
    timestamp: fakeNow,
    nonce: "n_oldkey",
    action: "result",
    args: { ok: 1 },
  });
  const oldKeyRes = store.verifyAndRecordHostHmac({
    hostId: bound.host.hostId,
    callId: "c3",
    timestamp: fakeNow,
    nonce: "n_oldkey",
    action: "result",
    args: { ok: 1 },
    signature: oldKeySig,
  });
  assert.equal(oldKeyRes.ok, false);
  assert.equal(oldKeyRes.reason, "invalid_signature");

  // Pause host blocks token verification immediately
  store.touchHostHeartbeat(bound.host.hostId);
  const tok = store.createAccessToken({ hostId: bound.host.hostId, ownerUserId: "u_admin", tokenType: "perm" });
  store.updateHostConfig(bound.host.hostId, "u_admin", { paused: true });
  assert.equal(store.verifyAccessToken(tok.plaintextToken, { callerUserId: "u_admin" }).reason, "host_paused");
  store.updateHostConfig(bound.host.hostId, "u_admin", { paused: false });
  assert.equal(store.verifyAccessToken(tok.plaintextToken, { callerUserId: "u_admin" }).ok, true);

  // Express router: Slave node MUST reject /api/bridge/* with 400
  const slaveGateway = createBridgeGateway({ bridgeStore: store, nodeType: "slave" });
  const slaveApp = express();
  slaveApp.use(
    createBridgeRouter({
      bridgeStore: store,
      bridgeGateway: slaveGateway,
      requireAuth: (req, _res, next) => {
        req.user = { id: "u_admin", role: "admin" };
        next();
      },
      nodeType: "slave",
    })
  );
  const srv = await listenApp(slaveApp);
  try {
    const resp = await fetch(`${srv.baseUrl}/api/bridge/hosts`);
    assert.equal(resp.status, 400);
    const data = await resp.json();
    assert.equal(data.ok, false);
  } finally {
    await srv.close();
    slaveGateway.dispose();
  }
});

test("hardening: canonicalizeArgs Rust parity, tokenless any_caller dispatch blocked (403), quick-prompt ttlHours, sync-config quotes, disabled owner, initial offline status", async () => {
  assert.equal(canonicalizeArgs(null), "{}");
  assert.equal(
    canonicalizeArgs({ status: "timeout", exit_code: null }),
    '{"exit_code":null,"status":"timeout"}'
  );
  assert.equal(
    canonicalizeArgs([null, { a: null, b: [null, 1] }]),
    '[null,{"a":null,"b":[null,1]}]'
  );

  let fakeNow = 1_700_300_000_000;
  const db = createTestDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1
    );
    INSERT INTO users (id, username, enabled) VALUES ('u_owner', 'owner', 1), ('u_other', 'other', 1);
  `);

  const store = createBridgeStore(db, { nowFn: () => fakeNow });
  const gateway = createBridgeGateway({ bridgeStore: store, nodeType: "master" });

  // Newly bound host starts offline until EXE connects & strips Windows Explorer quotes
  const bound = store.registerOrBindHost({
    ownerUserId: "u_owner",
    deviceName: "WIN-HARDEN",
    workspaceDir: '  "D:\\work\\repo"  ',
    accessScope: "any_caller",
    permissionMode: "full_unrestricted",
  });
  assert.equal(bound.host.online, false);
  assert.equal(bound.host.workspaceDir, "D:\\work\\repo");
  store.touchHostHeartbeat(bound.host.hostId);
  assert.equal(store.getHostById(bound.host.hostId).online, true);

  const validTok = store.createAccessToken({
    hostId: bound.host.hostId,
    ownerUserId: "u_owner",
    tokenType: "perm",
  });

  let activeUser = { id: "u_other", role: "user" };
  const app = express();
  app.use(express.json());
  app.use(
    createBridgeRouter({
      bridgeStore: store,
      bridgeGateway: gateway,
      requireAuth: (req, _res, next) => {
        req.user = activeUser;
        next();
      },
      nodeType: "master",
    })
  );
  const srv = await listenApp(app);

  try {
    // Non-owner calling /dispatch WITHOUT a token MUST be rejected with 403 even when accessScope === 'any_caller'
    const tokenlessRes = await fetch(`${srv.baseUrl}/api/bridge/hosts/${bound.host.hostId}/dispatch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "ping", args: {} }),
    });
    assert.equal(tokenlessRes.status, 403);

    // quick-prompt MUST honor ttlHours
    activeUser = { id: "u_owner", role: "user" };
    const qpRes = await fetch(`${srv.baseUrl}/api/bridge/hosts/${bound.host.hostId}/quick-prompt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ttlHours: 24 }),
    });
    assert.equal(qpRes.status, 201);
    const qpData = await qpRes.json();
    assert.equal(qpData.token.expiresAt, fakeNow + 24 * 3600 * 1000);

    // Desktop /api/bridge/host/sync-config pushes workspaceDir (stripping quotes) & permissionMode
    const syncRes = await fetch(`${srv.baseUrl}/api/bridge/host/sync-config`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Bridge-Host-Id": bound.host.hostId,
        "X-Bridge-Host-Secret": bound.hostSecret,
      },
      body: JSON.stringify({
        workspaceDir: '"E:\\code\\app"',
        permissionMode: "read_only",
        deviceName: "WIN-SYNCED",
      }),
    });
    assert.equal(syncRes.status, 200);
    const syncedHost = store.getHostById(bound.host.hostId);
    assert.equal(syncedHost.workspaceDir, "E:\\code\\app");
    assert.equal(syncedHost.permissionMode, "read_only");
    assert.equal(syncedHost.deviceName, "WIN-SYNCED");

    // Disabling host owner immediately invalidates access tokens
    db.prepare("UPDATE users SET enabled = 0 WHERE id = ?").run("u_owner");
    const disabledCheck = store.verifyAccessToken(validTok.plaintextToken, { callerUserId: "u_other" });
    assert.equal(disabledCheck.ok, false);
    assert.equal(disabledCheck.reason, "owner_disabled");

    // Re-enable owner and test per-token custom workspaceDir scoping!
    db.prepare("UPDATE users SET enabled = 1 WHERE id = ?").run("u_owner");
    const scopedTokRes = await fetch(`${srv.baseUrl}/api/bridge/hosts/${bound.host.hostId}/tokens`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tokenType: "tmp",
        label: "scoped-ws-tok",
        ttlHours: 2,
        workspaceDir: '"D:\\project\\gemini\\workspace"',
      }),
    });
    assert.equal(scopedTokRes.status, 201);
    const scopedTokData = await scopedTokRes.json();
    assert.equal(scopedTokData.token.workspaceDir, "D:\\project\\gemini\\workspace");
    assert.equal(scopedTokData.effectiveWorkspaceDir, "D:\\project\\gemini\\workspace");
    assert.ok(scopedTokData.initPrompt.includes("D:\\project\\gemini\\workspace"));
    assert.ok(scopedTokData.initPrompt.includes("set_workspace"));
    const verifiedScoped = store.verifyAccessToken(scopedTokData.plaintextToken, { callerUserId: "u_owner" });
    assert.equal(verifiedScoped.ok, true);
    assert.equal(verifiedScoped.effectiveWorkspaceDir, "D:\\project\\gemini\\workspace");

    // CDN-safe POST /api/bridge/poll receives commands immediately & returns X-Accel-Buffering: no
    const postPollPromise = fetch(`${srv.baseUrl}/api/bridge/poll`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Bridge-Host-Id": bound.host.hostId,
        "X-Bridge-Host-Secret": bound.hostSecret,
      },
      body: JSON.stringify({
        hold_ms: 4000,
        max: 4,
        device_name: "WIN-POST-POLL",
        workspace_dir: "D:\\project\\gemini\\workspace",
      }),
    });
    await new Promise((r) => setTimeout(r, 40));
    const dispatchP = gateway.dispatchCall({
      hostId: bound.host.hostId,
      tokenId: scopedTokData.token.tokenId,
      callerUserId: "u_owner",
      callId: "post_poll_1",
      action: "ping",
      args: {},
      permissionMode: "workspace_standard",
      workspaceDir: "D:\\project\\gemini\\workspace",
      workspaceRoot: "D:\\project\\gemini\\workspace",
      timeoutMs: 4000,
    });
    const postPollRes = await postPollPromise;
    assert.equal(postPollRes.status, 200);
    assert.equal(postPollRes.headers.get("x-accel-buffering"), "no");
    const postPollBody = await postPollRes.json();
    assert.equal(postPollBody.ok, true);
    assert.equal(postPollBody.calls.length, 1);
    assert.equal(postPollBody.calls[0].call_id, "post_poll_1");
    assert.equal(postPollBody.calls[0].workspace_dir, "D:\\project\\gemini\\workspace");
    assert.equal(postPollBody.calls[0].workspace_root, "D:\\project\\gemini\\workspace");
    gateway.submitHostResult(bound.host.hostId, {
      dispatch_id: postPollBody.calls[0].dispatch_id,
      call_id: "post_poll_1",
      status: "ok",
      exit_code: 0,
      output: "post-poll-ok",
    });
    const dispatched = await dispatchP;
    assert.equal(dispatched.status, "ok");
    assert.equal(dispatched.output, "post-poll-ok");

    // Public Server URL & Public IP appear in [LOCAL_BRIDGE_INIT], and DELETE /tokens/:tokenId hard-deletes from list!
    const pubTokRes = await fetch(`${srv.baseUrl}/api/bridge/hosts/${bound.host.hostId}/tokens`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tokenType: "tmp",
        label: "public-endpoint-check",
        ttlHours: 24,
        serverUrl: "http://203.0.113.42:18848",
      }),
    });
    assert.equal(pubTokRes.status, 201);
    const pubTokData = await pubTokRes.json();
    assert.ok(pubTokData.initPrompt.includes("Public Server (公网地址): http://203.0.113.42:18848"));
    assert.ok(pubTokData.initPrompt.includes("Public IP (公网 IP): 203.0.113.42"));
    assert.ok(pubTokData.initPrompt.includes("Bridge Gateway: http://203.0.113.42:18848/api/bridge"));

    const delRes = await fetch(`${srv.baseUrl}/api/bridge/tokens/${pubTokData.token.tokenId}`, { method: "DELETE" });
    assert.equal(delRes.status, 200);
    const delBody = await delRes.json();
    assert.equal(delBody.deleted, true);
    const listAfterDelRes = await fetch(`${srv.baseUrl}/api/bridge/hosts/${bound.host.hostId}/tokens`);
    const listAfterDel = await listAfterDelRes.json();
    assert.equal(listAfterDel.tokens.some((t) => t.tokenId === pubTokData.token.tokenId), false);
    assert.equal(listAfterDel.tokens.some((t) => t.revoked), false);
  } finally {
    await srv.close();
    gateway.dispose();
  }
});

test("Task-mode direct persistent API POST /api/bridge/exec enforces token auth, sandbox root, and sequential batch calls", async () => {
  let fakeNow = 1_700_400_000_000;
  const db = createTestDb();
  const store = createBridgeStore(db, { nowFn: () => fakeNow });
  const gateway = createBridgeGateway({ bridgeStore: store, nodeType: "master" });

  const bound = store.registerOrBindHost({
    ownerUserId: "u_owner",
    deviceName: "WIN-TASK-DIRECT",
    workspaceDir: "D:\\work\\projectA",
    accessScope: "owner_only",
    permissionMode: "workspace_standard",
  });
  store.touchHostHeartbeat(bound.host.hostId);

  const tok = store.createAccessToken({
    hostId: bound.host.hostId,
    ownerUserId: "u_owner",
    tokenType: "tmp",
    ttlMs: 3600_000,
    workspaceDir: "D:\\work\\projectA",
  });

  const app = express();
  app.use(express.json());
  app.use(
    createBridgeRouter({
      bridgeStore: store,
      bridgeGateway: gateway,
      requireAuth: (req, _res, next) => {
        req.user = { id: "u_owner", role: "user" };
        next();
      },
      nodeType: "master",
    })
  );
  const srv = await listenApp(app);

  // Simulated Windows EXE poll worker replying to dispatched commands
  let stopWorker = false;
  const dispatchedCalls = [];
  const workerLoop = (async () => {
    while (!stopWorker) {
      const r = await fetch(`${srv.baseUrl}/api/bridge/poll`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Bridge-Host-Id": bound.host.hostId,
          "X-Bridge-Host-Secret": bound.hostSecret,
        },
        body: JSON.stringify({ hold_ms: 400, max: 4 }),
      });
      if (!r.ok) break;
      const body = await r.json();
      for (const c of body.calls || []) {
        dispatchedCalls.push(c);
        const out =
          c.action === "set_workspace"
            ? JSON.stringify({ workspace_dir: "D:\\work\\projectA\\sub1" })
            : `ok:${c.action}:${c.workspace_dir}`;
        gateway.submitHostResult(bound.host.hostId, {
          dispatch_id: c.dispatch_id,
          call_id: c.call_id,
          status: "ok",
          exit_code: 0,
          output: out,
        });
      }
    }
  })();

  try {
    // 1. Missing token -> 401
    const noTok = await fetch(`${srv.baseUrl}/api/bridge/exec`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "ping" }),
    });
    assert.equal(noTok.status, 401);

    // 2. Invalid token -> 401
    const badTok = await fetch(`${srv.baseUrl}/api/bridge/exec`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer g2g_tmp_00000000111111112222222233333333",
      },
      body: JSON.stringify({ action: "ping" }),
    });
    assert.equal(badTok.status, 401);

    // 3. Valid Bearer token works directly (no browser session cookie needed) and ignores malicious body.workspaceDir override!
    const singleRes = await fetch(`${srv.baseUrl}/api/bridge/exec`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tok.plaintextToken}`,
      },
      body: JSON.stringify({
        action: "ping",
        workspaceDir: "C:\\Windows\\System32",
        args: {},
      }),
    });
    assert.equal(singleRes.status, 200);
    const singleData = await singleRes.json();
    assert.equal(singleData.ok, true);
    assert.equal(singleData.permissionMode, "workspace_standard");
    assert.equal(singleData.workspaceDir, "D:\\work\\projectA");
    assert.equal(dispatchedCalls[0].workspace_dir, "D:\\work\\projectA");
    assert.equal(dispatchedCalls[0].workspace_root, "D:\\work\\projectA");

    // 4. Batch sequential `calls` executes set_workspace -> fs_list with updated active workspace while preserving workspace_root!
    const batchRes = await fetch(`${srv.baseUrl}/api/bridge/exec`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tok.plaintextToken}`,
      },
      body: JSON.stringify({
        calls: [
          { call_id: "b1", action: "set_workspace", args: { path: "sub1", create: true } },
          { call_id: "b2", action: "fs_list", args: { path: "." } },
        ],
      }),
    });
    assert.equal(batchRes.status, 200);
    const batchData = await batchRes.json();
    assert.equal(batchData.ok, true);
    assert.equal(batchData.results.length, 2);
    assert.equal(batchData.workspaceDir, "D:\\work\\projectA\\sub1");
    assert.equal(batchData.results[1].output, "ok:fs_list:D:\\work\\projectA\\sub1");

    // 5. Paused host immediately rejects POST /api/bridge/exec with 403 host_paused!
    store.updateHostConfig(bound.host.hostId, "u_owner", { paused: true });
    const pausedRes = await fetch(`${srv.baseUrl}/api/bridge/exec`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tok.plaintextToken}`,
      },
      body: JSON.stringify({ action: "ping" }),
    });
    assert.equal(pausedRes.status, 403);
    const pausedData = await pausedRes.json();
    assert.equal(pausedData.reason, "host_paused");

    // 6. [LOCAL_BRIDGE_INIT] advertises Channel A Direct Exec API URL dynamically
    store.updateHostConfig(bound.host.hostId, "u_owner", { paused: false });
    const initRes = await fetch(`${srv.baseUrl}/api/bridge/hosts/${bound.host.hostId}/tokens`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tokenType: "tmp",
        ttlHours: 2,
        serverUrl: "https://gemini.example.org",
      }),
    });
    assert.equal(initRes.status, 201);
    const initData = await initRes.json();
    assert.ok(initData.initPrompt.includes("POST https://gemini.example.org/api/bridge/exec"));
    assert.ok(initData.initPrompt.includes(`Authorization: Bearer ${initData.plaintextToken}`));
  } finally {
    stopWorker = true;
    gateway.dispose();
    await srv.close();
    await workerLoop.catch(() => {});
  }
});
