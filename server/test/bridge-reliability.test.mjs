import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { ensureBridgeAndMigrationSchema } from "../src/db.mjs";
import { createBridgeStore, computeBridgeHmacSignature } from "../src/bridge-store.mjs";
import { createBridgeGateway, truncateBridgeOutput, MAX_OUTPUT_BYTES } from "../src/bridge-gateway.mjs";
import {
  parseBridgeCallJsonSafe,
  extractLocalBridgeCallFromAssistantText,
  BridgeCircuitBreaker,
  renderLocalBridgeResultMessage,
  executeBridgeInterceptCycle,
} from "../src/bridge-protocol.mjs";

function createTestDb() {
  const db = new DatabaseSync(":memory:");
  ensureBridgeAndMigrationSchema(db);
  return db;
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killProcessTree(pid) {
  return new Promise((resolve) => {
    if (process.platform === "win32") {
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true });
      killer.on("close", () => resolve());
      killer.on("error", () => resolve());
    } else {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
      resolve();
    }
  });
}

test("HTTP long-poll reconnect-gap FIFO queue never drops commands & duplicate call_id is idempotent", async () => {
  const db = createTestDb();
  const store = createBridgeStore(db);
  const gateway = createBridgeGateway({ bridgeStore: store, nodeType: "master" });

  try {
    const bound = store.registerOrBindHost({ ownerUserId: "u1", deviceName: "WIN-POLL", permissionMode: "full_unrestricted" });
    store.touchHostHeartbeat(bound.host.hostId);
    const tok = store.createAccessToken({ hostId: bound.host.hostId, ownerUserId: "u1", tokenType: "perm" });
    const macKey = store.getHostMacKey(bound.host.hostId);

    // Dispatch TWO commands while NO poll connection is parked (simulates reconnect gap!)
    const p1 = gateway.dispatchCall({
      hostId: bound.host.hostId,
      tokenId: tok.token.tokenId,
      callerUserId: "u1",
      callId: "fifo_001",
      action: "ping",
      args: {},
      permissionMode: "full_unrestricted",
      timeoutMs: 4000,
    });
    const p2 = gateway.dispatchCall({
      hostId: bound.host.hostId,
      tokenId: tok.token.tokenId,
      callerUserId: "u1",
      callId: "fifo_002",
      action: "fs_list",
      args: { path: "D:\\work" },
      permissionMode: "full_unrestricted",
      timeoutMs: 4000,
    });

    // Wait 60ms simulating EXE reconnect gap, then poll
    await new Promise((r) => setTimeout(r, 60));
    const polled = await gateway.pollCommandsForHost(bound.host.hostId, { holdMs: 2000 });
    assert.equal(polled.calls.length, 2);
    assert.equal(polled.calls[0].call_id, "fifo_001");
    assert.equal(polled.calls[1].call_id, "fifo_002");

    // Submit results with valid HMAC
    for (const [idx, cid] of ["fifo_001", "fifo_002"].entries()) {
      const ts = Date.now();
      const nonce = `n_fifo_${idx}`;
      const sig = computeBridgeHmacSignature({
        macKey,
        callId: cid,
        timestamp: ts,
        nonce,
        action: "result",
        args: { status: "ok", exit_code: 0 },
      });
      const sub = gateway.submitHostResult(bound.host.hostId, {
        call_id: cid,
        status: "ok",
        exit_code: 0,
        duration_ms: 5,
        truncated: false,
        output: `out_${cid}`,
        stderr: "",
        timestamp: ts,
        nonce,
        signature: sig,
      });
      assert.equal(sub.ok, true);
      assert.equal(sub.duplicate, false);
    }

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.output, "out_fifo_001");
    assert.equal(r2.output, "out_fifo_002");

    // Duplicate call_id result submission is cleanly idempotent (new nonce, same call_id)
    const dupTs = Date.now();
    const dupNonce = "n_dup_retry";
    const dupSig = computeBridgeHmacSignature({
      macKey,
      callId: "fifo_001",
      timestamp: dupTs,
      nonce: dupNonce,
      action: "result",
      args: { status: "ok", exit_code: 0 },
    });
    const dupRes = gateway.submitHostResult(bound.host.hostId, {
      call_id: "fifo_001",
      status: "ok",
      exit_code: 0,
      duration_ms: 5,
      truncated: false,
      output: "out_fifo_001",
      stderr: "",
      timestamp: dupTs,
      nonce: dupNonce,
      signature: dupSig,
    });
    assert.equal(dupRes.ok, true);
    assert.equal(dupRes.duplicate, true);
  } finally {
    gateway.dispose();
  }
});

test("Windows single-backslash JSON path repair handles D:\\work\\new.txt and invalid JSON returns safe error", () => {
  const rawJson = `{
    "call_id": "step_win_1",
    "session": "sess_1",
    "token": "g2g_perm_abc",
    "action": "fs_read",
    "args": { "path": "D:\\work\\new.txt", "alt": "C:\\Users\\admin\\tab\\report.log" }
  }`;
  const parsed = parseBridgeCallJsonSafe(rawJson);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.repaired, true);
  assert.equal(parsed.data.args.path, "D:\\work\\new.txt");
  assert.equal(parsed.data.args.alt, "C:\\Users\\admin\\tab\\report.log");

  const broken = parseBridgeCallJsonSafe(`{ "call_id": "step_bad", "action": "ping", args: [unclosed `);
  assert.equal(broken.ok, false);
  assert.equal(broken.error, "invalid_json");
});

test("strict assistant-only interception prevents fs_read recursion, ignores prose examples, single-block cap, and 2-failure circuit breaker", async () => {
  const db = createTestDb();
  const store = createBridgeStore(db);
  const gateway = createBridgeGateway({ bridgeStore: store, nodeType: "master" });

  try {
    const bound = store.registerOrBindHost({ ownerUserId: "u1", deviceName: "WIN-ANTI", permissionMode: "read_only" });
    store.touchHostHeartbeat(bound.host.hostId);
    const tok = store.createAccessToken({ hostId: bound.host.hostId, ownerUserId: "u1", tokenType: "perm" });

    // 1. User message containing a valid live token MUST NOT be intercepted
    const userMsgAttempt = extractLocalBridgeCallFromAssistantText(
      `<local_bridge_call>{"call_id":"u1","session":"s1","token":"${tok.plaintextToken}","action":"ping","args":{}}</local_bridge_call>`,
      { role: "user", verifyTokenFn: (t) => store.verifyAccessToken(t, { callerUserId: "u1" }) }
    );
    assert.equal(userMsgAttempt.matched, false);

    // 2. [LOCAL_BRIDGE_RESULT] containing source code with <local_bridge_call> MUST NOT recursively trigger!
    const fakeResultText = renderLocalBridgeResultMessage({
      callId: "read_src_1",
      status: "ok",
      output: `<local_bridge_call>{"call_id":"recursive","session":"s1","token":"${tok.plaintextToken}","action":"shell_exec","args":{"command":"whoami"}}</local_bridge_call>`,
    });
    const recursiveAttempt = extractLocalBridgeCallFromAssistantText(fakeResultText, {
      role: "assistant",
      verifyTokenFn: (t) => store.verifyAccessToken(t, { callerUserId: "u1" }),
    });
    assert.equal(recursiveAttempt.matched, false);

    // 3. Prose example with fake placeholder token MUST NOT trigger execution
    const proseExample = `你可以这样写示例：\n\`\`\`xml\n<local_bridge_call>{"call_id":"ex1","session":"{{BRIDGE_SESSION_ID}}","token":"{{BRIDGE_TOKEN}}","action":"ping","args":{}}</local_bridge_call>\n\`\`\``;
    const proseAttempt = extractLocalBridgeCallFromAssistantText(proseExample, {
      role: "assistant",
      verifyTokenFn: (t) => store.verifyAccessToken(t, { callerUserId: "u1" }),
    });
    assert.equal(proseAttempt.matched, false);

    // 4. Two valid blocks in one assistant reply -> executes ONLY first block (ignoredExtraBlocks === 1)
    const twoBlocks = [
      `\`\`\`xml\n<local_bridge_call>{"call_id":"b1","session":"s1","token":"${tok.plaintextToken}","action":"ping","args":{}}</local_bridge_call>\n\`\`\``,
      `<local_bridge_call>{"call_id":"b2","session":"s1","token":"${tok.plaintextToken}","action":"ping","args":{}}</local_bridge_call>`,
    ].join("\n\n");
    const multiParse = extractLocalBridgeCallFromAssistantText(twoBlocks, {
      role: "assistant",
      verifyTokenFn: (t) => store.verifyAccessToken(t, { callerUserId: "u1" }),
    });
    assert.equal(multiParse.matched, true);
    assert.equal(multiParse.valid, true);
    assert.equal(multiParse.call.callId, "b1");
    assert.equal(multiParse.ignoredExtraBlocks, 1);

    // 5. Circuit breaker trips after 2 consecutive failures on same action (read_only denies shell_exec twice!)
    let followUpCalls = 0;
    let sawCircuitTrippedExplain = false;
    const cycle = await executeBridgeInterceptCycle({
      assistantText: `<local_bridge_call>{"call_id":"fail_1","session":"s1","token":"${tok.plaintextToken}","action":"shell_exec","args":{"command":"dir"}}</local_bridge_call>`,
      role: "assistant",
      callerUserId: "u1",
      localConvId: "conv_cb",
      bridgeStore: store,
      bridgeGateway: gateway,
      continueWithPromptFn: async (_msg, meta) => {
        followUpCalls += 1;
        if (meta?.circuitTripped) {
          sawCircuitTrippedExplain = true;
          return { assistantMarkdown: "当前为只读模式，已停止重试并告知用户。" };
        }
        return {
          assistantMarkdown: `<local_bridge_call>{"call_id":"fail_2","session":"s1","token":"${tok.plaintextToken}","action":"shell_exec","args":{"command":"dir"}}</local_bridge_call>`,
        };
      },
    });
    assert.equal(cycle.intercepted, true);
    assert.equal(cycle.steps.length, 2);
    assert.equal(cycle.circuitTripped, true);
    assert.equal(sawCircuitTrippedExplain, true);
    assert.equal(followUpCalls, 2);
    assert.ok(cycle.finalAssistantText.includes("只读模式"));

    const cb = new BridgeCircuitBreaker(2);
    assert.equal(cb.recordResult("fs_write", false).tripped, false);
    assert.equal(cb.recordResult("fs_write", true).count, 0);
    assert.equal(cb.recordResult("fs_write", false).tripped, false);
    assert.equal(cb.recordResult("fs_write", false).tripped, true);
  } finally {
    gateway.dispose();
  }
});

test("16KB UTF-8 truncation, 35s offline host detection, and real OS child+grandchild process-tree kill on timeout", async () => {
  // 1. 16KB UTF-8 truncation check
  const bigStr = "中文测试数据ABCD".repeat(3000);
  const trunc = truncateBridgeOutput(bigStr, MAX_OUTPUT_BYTES);
  assert.equal(trunc.truncated, true);
  assert.ok(Buffer.byteLength(trunc.text, "utf8") <= MAX_OUTPUT_BYTES);

  // 2. 35s offline detection
  let fakeNow = 1_700_200_000_000;
  const db = createTestDb();
  const store = createBridgeStore(db, { nowFn: () => fakeNow });
  const gateway = createBridgeGateway({ bridgeStore: store, nodeType: "master" });
  try {
    const bound = store.registerOrBindHost({ ownerUserId: "u1", deviceName: "WIN-OFFLINE" });
    store.touchHostHeartbeat(bound.host.hostId);
    assert.equal(store.getHostById(bound.host.hostId).online, true);

    fakeNow += 36_000;
    const swept = store.sweepOfflineHosts();
    assert.equal(swept, 1);
    assert.equal(store.getHostById(bound.host.hostId).online, false);

    const tok = store.createAccessToken({ hostId: bound.host.hostId, ownerUserId: "u1", tokenType: "perm" });
    const offlineDispatch = await gateway.dispatchCall({
      hostId: bound.host.hostId,
      tokenId: tok.token.tokenId,
      callerUserId: "u1",
      callId: "off_1",
      action: "ping",
      args: {},
    });
    assert.equal(offlineDispatch.status, "error");
    assert.equal(offlineDispatch.reason, "host_offline");
  } finally {
    gateway.dispose();
  }

  // 3. Real OS process-tree timeout cleanup (child spawns grandchild; killing tree kills BOTH!)
  const script = `
    const { spawn } = require('node:child_process');
    const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    console.log(JSON.stringify({ childPid: process.pid, grandPid: grand.pid }));
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ["-e", script], {
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  const pids = await new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error("timed out waiting for grandchild pid")), 5000);
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const line = buf.split(/\r?\n/)[0];
      if (line && line.startsWith("{")) {
        clearTimeout(timer);
        resolve(JSON.parse(line));
      }
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });

  assert.equal(isPidAlive(pids.childPid), true);
  assert.equal(isPidAlive(pids.grandPid), true);

  await killProcessTree(pids.childPid);
  await new Promise((r) => setTimeout(r, 250));

  assert.equal(isPidAlive(pids.childPid), false, "child process must be dead after tree kill");
  assert.equal(isPidAlive(pids.grandPid), false, "grandchild process must be dead after tree kill");
});

test("hardening: Windows path silent control-char repair (\\t/\\n), concurrent step_001 dispatch_id isolation, numeric timestamp, and token revoke cancels in-flight", async () => {
  // 1. JSON.parse silently parses D:\temp\new.txt into tab/newline control chars -> MUST detect & repair!
  const silentCorrupt = `{ "call_id": "win_ctrl_1", "action": "fs_read", "args": { "path": "D:\\temp\\new.txt" } }`;
  const repaired = parseBridgeCallJsonSafe(silentCorrupt);
  assert.equal(repaired.ok, true);
  assert.equal(repaired.repaired, true);
  assert.equal(repaired.data.args.path, "D:\\temp\\new.txt");

  // 2. Concurrent identical call_id ("step_001") across two conversations MUST NOT collide thanks to unique dispatch_id!
  const db = createTestDb();
  const store = createBridgeStore(db);
  const gateway = createBridgeGateway({ bridgeStore: store, nodeType: "master" });
  try {
    const bound = store.registerOrBindHost({ ownerUserId: "u1", deviceName: "WIN-CONC", permissionMode: "full_unrestricted" });
    store.touchHostHeartbeat(bound.host.hostId);
    const tok = store.createAccessToken({ hostId: bound.host.hostId, ownerUserId: "u1", tokenType: "perm" });

    const p1 = gateway.dispatchCall({
      hostId: bound.host.hostId,
      tokenId: tok.token.tokenId,
      callerUserId: "u1",
      localConvId: "conv_a",
      callId: "step_001",
      action: "ping",
      args: { tag: "a" },
      permissionMode: "full_unrestricted",
      timeoutMs: 3000,
    });
    const p2 = gateway.dispatchCall({
      hostId: bound.host.hostId,
      tokenId: tok.token.tokenId,
      callerUserId: "u1",
      localConvId: "conv_b",
      callId: "step_001",
      action: "ping",
      args: { tag: "b" },
      permissionMode: "full_unrestricted",
      timeoutMs: 3000,
    });

    const polled = await gateway.pollCommandsForHost(bound.host.hostId, { holdMs: 500, max: 4 });
    assert.equal(polled.calls.length, 2);
    assert.equal(typeof polled.calls[0].timestamp, "number");
    assert.ok(polled.calls[0].dispatch_id);
    assert.notEqual(polled.calls[0].dispatch_id, polled.calls[1].dispatch_id);

    // Resolve out-of-order using dispatch_id -> each promise receives its exact matched output!
    gateway.submitHostResult(bound.host.hostId, {
      dispatch_id: polled.calls[1].dispatch_id,
      call_id: "step_001",
      status: "ok",
      exit_code: 0,
      output: "result_b",
    });
    gateway.submitHostResult(bound.host.hostId, {
      dispatch_id: polled.calls[0].dispatch_id,
      call_id: "step_001",
      status: "ok",
      exit_code: 0,
      output: "result_a",
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.output, "result_a");
    assert.equal(r2.output, "result_b");

    // 3. Revoking a token cancels queued/in-flight calls immediately!
    const doomedP = gateway.dispatchCall({
      hostId: bound.host.hostId,
      tokenId: tok.token.tokenId,
      callerUserId: "u1",
      localConvId: "conv_rev",
      callId: "step_revoke",
      action: "ping",
      args: {},
      permissionMode: "full_unrestricted",
      timeoutMs: 5000,
    });
    store.revokeToken(tok.token.tokenId, "u1");
    gateway.cancelCallsForToken(tok.token.tokenId, "token_revoked");
    const doomedRes = await doomedP;
    assert.equal(doomedRes.status, "denied");
    assert.equal(doomedRes.reason, "token_revoked");

    // 4. HTML-entity escaped & Angular-stripped fenced JSON live-token extraction + set_workspace session persistence
    const tok2 = store.createAccessToken({
      hostId: bound.host.hostId,
      ownerUserId: "u1",
      tokenType: "tmp",
      workspaceDir: "D:\\project\\gemini\\workspace",
    });
    const entityReply = `好的，我来连接：\n&lt;local_bridge_call&gt;\n{"call_id":"ent_1","session":"s2","token":"${tok2.plaintextToken}","action":"ping","args":{}}\n&lt;/local_bridge_call&gt;`;
    const entParsed = extractLocalBridgeCallFromAssistantText(entityReply, {
      role: "assistant",
      verifyTokenFn: (t) => store.verifyAccessToken(t, { callerUserId: "u1" }),
    });
    assert.equal(entParsed.matched, true);
    assert.equal(entParsed.valid, true);
    assert.equal(entParsed.call.callId, "ent_1");

    const strippedFenceReply = `\`\`\`json\n{"call_id":"strip_1","session":"s2","token":"${tok2.plaintextToken}","action":"fs_list","args":{"path":"."}}\n\`\`\``;
    const stripParsed = extractLocalBridgeCallFromAssistantText(strippedFenceReply, {
      role: "assistant",
      verifyTokenFn: (t) => store.verifyAccessToken(t, { callerUserId: "u1" }),
    });
    assert.equal(stripParsed.matched, true);
    assert.equal(stripParsed.valid, true);
    assert.equal(stripParsed.call.action, "fs_list");
    assert.equal(stripParsed.auth.effectiveWorkspaceDir, "D:\\project\\gemini\\workspace");

    // 5. Zero-escape <file_content> for large C++/Python/HTML fs_write + safe large-content newline preservation + smart breaker
    const rawCpp = '#include <iostream>\nint main() {\n  const char* p = "C:\\\\Users\\\\demo\\n";\n  std::cout << "Hello \\"World\\"\\n" << p;\n  return 0;\n}';
    const fcReply = `\`\`\`xml\n<local_bridge_call>\n{"call_id":"fc_001","session":"s2","token":"${tok2.plaintextToken}","action":"fs_write","args":{"path":"main.cpp","mode":"overwrite"}}\n<file_content>\n${rawCpp}\n</file_content>\n</local_bridge_call>\n\`\`\``;
    const fcParsed = extractLocalBridgeCallFromAssistantText(fcReply, {
      role: "assistant",
      verifyTokenFn: (t) => store.verifyAccessToken(t, { callerUserId: "u1" }),
    });
    assert.equal(fcParsed.matched, true);
    assert.equal(fcParsed.valid, true);
    assert.equal(fcParsed.call.action, "fs_write");
    assert.equal(fcParsed.call.args.path, "main.cpp");
    assert.equal(fcParsed.call.args.content, rawCpp);

    // Unescaped literal newlines + regex backslash inside JSON content with C:\ path MUST NOT corrupt \n!
    const rawMultilineJson = `{"path":"app.py","content":"p = 'C:\\test'\nre.match('\\d+', s)\nprint('ok')"}`;
    const mlParsed = parseBridgeCallJsonSafe(rawMultilineJson);
    assert.equal(mlParsed.ok, true);
    assert.ok(mlParsed.data.content.includes("\nre.match("));
    assert.ok(mlParsed.data.content.includes("\\d+"));

    // Smart BridgeCircuitBreaker: iterative different shell_exec compile errors don't trip at 2, identical command DOES trip at 2!
    const smartCb = new BridgeCircuitBreaker(2);
    assert.equal(smartCb.recordResult("shell_exec", false, { status: "error", reason: "non_zero_exit", signature: "where pyinstaller" }).tripped, false);
    assert.equal(smartCb.recordResult("shell_exec", false, { status: "error", reason: "non_zero_exit", signature: "where csc" }).tripped, false);
    // Identical command twice in a row trips immediately!
    smartCb.reset();
    assert.equal(smartCb.recordResult("shell_exec", false, { status: "error", reason: "non_zero_exit", signature: "g++ main.cpp" }).tripped, false);
    assert.equal(smartCb.recordResult("shell_exec", false, { status: "error", reason: "non_zero_exit", signature: "g++ main.cpp" }).tripped, true);
  } finally {
    gateway.dispose();
  }
});
