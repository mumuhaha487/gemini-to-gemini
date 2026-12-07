import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { DatabaseSync } from "node:sqlite";
import {
  AUTO_APPROVAL_PRESETS,
  DEFAULT_AUTO_APPROVAL_CONFIG,
  normalizeAutoApprovalConfig,
  isAutoApprovalEnabled,
  selectPositiveApprovalAction,
  classifyActionConfirmation,
  classifyInteractiveCard,
  classifyPendingApprovalCandidates,
  pickAutoApprovalAction,
} from "../src/auto-approval.mjs";
import { ensureBridgeAndMigrationSchema, getUserPreferences, updateUserPreferences, hashPassword } from "../src/db.mjs";
import { createServerRuntime } from "../src/server.mjs";
import {
  streamChatMessage,
  approveDeepResearch,
  tryAutoApprovePendingCardOnPage,
  runPageStreamingLoop,
  createAutoApprovalLoopState,
} from "../src/slot-chat-actions.mjs";
import { TurnDeltaTracker } from "../src/stream-rpc-parser.mjs";
import { x11ClickElementOnPage } from "../src/x11-native-input.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createIsolatedDb() {
  const dir = makeTempDir("gem-aa-db-");
  const dbPath = path.join(dir, "control.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS system_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS gemini_slots (
      id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, description TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1, proxy_override TEXT NOT NULL DEFAULT '',
      profile_dir TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user', enabled INTEGER NOT NULL DEFAULT 1,
      slot_id TEXT NULL, remote_node_id TEXT NOT NULL DEFAULT '',
      remote_slot_id TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS web_sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS user_conversations (
      slot_id TEXT NOT NULL, cid TEXT NOT NULL, user_id TEXT NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (slot_id, cid)
    );
    CREATE TABLE IF NOT EXISTS cluster_keys (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE,
      key_prefix TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL, last_used_at TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS cluster_nodes (
      id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, protocol TEXT NOT NULL DEFAULT 'http',
      host TEXT NOT NULL, port INTEGER NOT NULL DEFAULT 18848, base_url TEXT NOT NULL,
      api_key TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'unknown',
      latency_ms INTEGER NULL, last_seen_at TEXT NOT NULL DEFAULT '', last_error TEXT NOT NULL DEFAULT '',
      remote_slots_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
  `);
  ensureBridgeAndMigrationSchema(db);
  return {
    db,
    cleanup() {
      try {
        db.close();
      } catch {}
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("normalizeAutoApprovalConfig handles defaults, presets, custom combinations, and malformed inputs", () => {
  const def = normalizeAutoApprovalConfig(undefined);
  assert.equal(def.mode, "standard");
  assert.deepEqual(def.categories, { ...AUTO_APPROVAL_PRESETS.standard });
  assert.equal(isAutoApprovalEnabled(def), true);

  const off = normalizeAutoApprovalConfig("off");
  assert.equal(off.mode, "off");
  assert.equal(isAutoApprovalEnabled(off), false);

  const localOnly = normalizeAutoApprovalConfig("local_only");
  assert.equal(localOnly.mode, "local_only");
  assert.equal(localOnly.categories.localBridge, true);
  assert.equal(localOnly.categories.vmCommands, true);
  assert.equal(localOnly.categories.plugins, false);
  assert.equal(localOnly.categories.browserActuation, false);
  assert.equal(localOnly.categories.externalSideEffects, false);
  assert.equal(localOnly.categories.plans, false);

  const all = normalizeAutoApprovalConfig("all");
  assert.equal(all.mode, "all");
  assert.equal(all.categories.externalSideEffects, true);
  assert.equal(all.categories.plans, false);

  // Strict local-bridge-only custom profile
  const bridgeOnly = normalizeAutoApprovalConfig({
    mode: "custom",
    categories: {
      localBridge: true,
      vmCommands: false,
      plugins: false,
      browserActuation: false,
      externalSideEffects: false,
      plans: false,
    },
  });
  assert.equal(bridgeOnly.mode, "custom");
  assert.equal(bridgeOnly.categories.localBridge, true);
  assert.equal(bridgeOnly.categories.vmCommands, false);

  // Re-enabling categories matching standard automatically derives mode === "standard"
  const reDerived = normalizeAutoApprovalConfig({
    mode: "custom",
    categories: { ...AUTO_APPROVAL_PRESETS.standard },
  });
  assert.equal(reDerived.mode, "standard");

  // Malformed inputs safely fall back to standard
  assert.deepEqual(normalizeAutoApprovalConfig([1, 2, 3]), normalizeAutoApprovalConfig(DEFAULT_AUTO_APPROVAL_CONFIG));
  assert.deepEqual(normalizeAutoApprovalConfig("nonexistent_mode"), normalizeAutoApprovalConfig(DEFAULT_AUTO_APPROVAL_CONFIG));
});

test("selectPositiveApprovalAction prefers Always allow / Allow and never clicks negative or arbitrary choices", () => {
  const mcpActions = [
    { index: 0, label: "Don't allow", role: "dismiss", variant: "secondary", disabled: false },
    { index: 1, label: "Allow once", role: "confirm", variant: "secondary", disabled: false },
    { index: 2, label: "Always allow", role: "confirm", variant: "primary", disabled: false },
  ];
  assert.equal(selectPositiveApprovalAction(mcpActions)?.label, "Always allow");

  const zhActions = [
    { index: 0, label: "拒绝", role: "dismiss", variant: "secondary", disabled: false },
    { index: 1, label: "本次允许", role: "confirm", variant: "secondary", disabled: false },
    { index: 2, label: "始终允许", role: "confirm", variant: "primary", disabled: false },
  ];
  assert.equal(selectPositiveApprovalAction(zhActions)?.label, "始终允许");

  const arbitraryPoll = [
    { index: 0, label: "Option A", role: "option", variant: "secondary", disabled: false },
    { index: 1, label: "Option B", role: "option", variant: "secondary", disabled: false },
    { index: 2, label: "Option C", role: "option", variant: "secondary", disabled: false },
  ];
  assert.equal(selectPositiveApprovalAction(arbitraryPoll), null);

  const dismissOnly = [
    { index: 0, label: "No thanks", role: "dismiss", variant: "secondary", disabled: false },
    { index: 1, label: "Cancel", role: "dismiss", variant: "secondary", disabled: false },
  ];
  assert.equal(selectPositiveApprovalAction(dismissOnly), null);
});

test("card classifier accurately separates all 6 categories and hard-blocks elicitation/follow_up/choices", () => {
  // 1. Local Bridge command (including long curl >200 chars with identical 180+ char header prefix!)
  const bridgeAc = classifyActionConfirmation({
    status: "pending",
    title: "Run Command",
    command: 'curl -sS -X POST "https://demo.example/api/bridge/v1/exec" -H "Authorization: Bearer g2g_tmp_abc"',
    allowLabel: "Allow",
  });
  assert.equal(bridgeAc?.category, "localBridge");

  const longPrefix =
    'curl -sS -X POST "https://gemini.vmss.cn/api/bridge/v1/exec" -H "Authorization: Bearer g2g_tmp_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" -H "Content-Type: application/json" -d ';
  const longBridgeA = classifyActionConfirmation({
    status: "pending",
    title: "Run Command",
    command: `${longPrefix}'{"action":"shell_exec","args":{"command":"python render_scene_1.py"}}'`,
    allowLabel: "Allow",
  });
  const longBridgeB = classifyActionConfirmation({
    status: "pending",
    title: "Run Command",
    command: `${longPrefix}'{"action":"shell_exec","args":{"command":"python render_scene_2.py"}}'`,
    allowLabel: "Allow",
  });
  assert.equal(longBridgeA?.category, "localBridge");
  assert.equal(longBridgeB?.category, "localBridge");
  assert.notEqual(
    longBridgeA?.signature,
    longBridgeB?.signature,
    "Distinct long curl /api/bridge/v1/exec commands (>160-char shared prefix) MUST NOT collide on signature!"
  );

  // 2. VM Command
  const vmAc = classifyActionConfirmation({
    status: "pending",
    title: "Run Command",
    command: "ffmpeg -y -framerate 30 -i frame_%04d.png out.mp4",
    allowLabel: "Allow",
  });
  assert.equal(vmAc?.category, "vmCommands");

  // 3. Plugin / Extension / MCP consent (including 3-button consent card)
  const driveCard = classifyInteractiveCard({
    sourceTag: "extension-opt-in",
    kind: "permission",
    status: "pending",
    nonBlocking: false,
    title: "Connect Google Drive",
    body: "Allow Gemini to access your Google Drive files.",
    actions: [
      { index: 0, label: "No thanks", role: "dismiss", variant: "secondary", disabled: false },
      { index: 1, label: "Connect", role: "confirm", variant: "primary", disabled: false },
    ],
    inputs: [],
  });
  assert.equal(driveCard?.category, "plugins");
  assert.equal(driveCard?.actionLabel, "Connect");

  const mcpThreeBtn = classifyInteractiveCard({
    sourceTag: "mcp-consent-card",
    kind: "choice",
    status: "pending",
    nonBlocking: false,
    title: "MCP Tool Authorization",
    body: "Allow filesystem plugin to read workspace?",
    actions: [
      { index: 0, label: "Don't allow", role: "dismiss", variant: "secondary", disabled: false },
      { index: 1, label: "Allow once", role: "confirm", variant: "secondary", disabled: false },
      { index: 2, label: "Always allow", role: "confirm", variant: "primary", disabled: false },
    ],
    inputs: [],
  });
  assert.equal(mcpThreeBtn?.category, "plugins");
  assert.equal(mcpThreeBtn?.actionLabel, "Always allow");

  // 4. Browser Actuation (even when turn-extractor assigns kind === "permission" because tag contains "actuation"/"authorize"!)
  const actuationCard = classifyInteractiveCard({
    sourceTag: "actuation-consent-card",
    kind: "permission",
    status: "pending",
    nonBlocking: false,
    title: "Continue browser task",
    body: "Allow Gemini to interact with this webpage?",
    actions: [
      { index: 0, label: "Cancel", role: "dismiss", variant: "secondary", disabled: false },
      { index: 1, label: "Allow", role: "confirm", variant: "primary", disabled: false },
    ],
    inputs: [],
  });
  assert.equal(actuationCard?.category, "browserActuation");

  const webviewAuthCard = classifyInteractiveCard({
    sourceTag: "remy-webview-authorization-card",
    kind: "permission",
    status: "pending",
    nonBlocking: false,
    title: "Webview Authorization",
    body: "Authorize remote browser session to continue.",
    actions: [
      { index: 0, label: "Cancel", role: "dismiss", variant: "secondary", disabled: false },
      { index: 1, label: "Authorize", role: "confirm", variant: "primary", disabled: false },
    ],
    inputs: [],
  });
  assert.equal(webviewAuthCard?.category, "browserActuation");

  // Command card whose codeBlock mentions github/youtube MUST still classify as vmCommands (NOT plugins!)
  const gitCloneCard = classifyInteractiveCard({
    sourceTag: "action-card",
    kind: "confirmation",
    status: "pending",
    nonBlocking: false,
    title: "Run Command",
    body: "Clone repository",
    codeBlock: "git clone https://github.com/org/repo.git && python3 download_youtube.py",
    actions: [
      { index: 0, label: "Don't allow", role: "dismiss", variant: "secondary", disabled: false },
      { index: 1, label: "Allow", role: "confirm", variant: "primary", disabled: false },
    ],
    inputs: [],
    isRemyConfirm: false,
  });
  assert.equal(gitCloneCard?.category, "vmCommands");
  assert.equal(pickAutoApprovalAction({ interactiveCards: [{
    sourceTag: "action-card",
    kind: "confirmation",
    status: "pending",
    nonBlocking: false,
    title: "Run Command",
    body: "Clone repository",
    codeBlock: "git clone https://github.com/org/repo.git",
    actions: [
      { index: 0, label: "Don't allow", role: "dismiss", variant: "secondary", disabled: false },
      { index: 1, label: "Allow", role: "confirm", variant: "primary", disabled: false },
    ],
    inputs: [],
  }] }, "local_only").candidate?.category, "vmCommands");

  // Plugin / MCP dialog with a single optional "Don't ask again" checkbox MUST still auto-approve under plugins!
  const mcpWithCheckbox = classifyInteractiveCard({
    sourceTag: "bard-mcp-tool-confirm-dialog",
    kind: "dialog",
    status: "pending",
    nonBlocking: false,
    title: "WeatherAPI",
    body: "Run get_forecast on WeatherAPI?",
    actions: [
      { index: 0, label: "Don't allow", role: "dismiss", variant: "secondary", disabled: false },
      { index: 1, label: "Always allow", role: "confirm", variant: "primary", disabled: false },
    ],
    inputs: [{ index: 0, type: "checkbox", label: "Don't ask again", checked: false }],
  });
  assert.equal(mcpWithCheckbox?.category, "plugins");
  assert.equal(mcpWithCheckbox?.actionLabel, "Always allow");

  // Multi-checkbox questionnaire MUST NEVER auto-approve!
  const multiCheckboxPoll = classifyInteractiveCard({
    sourceTag: "dialog-card",
    kind: "confirmation",
    status: "pending",
    nonBlocking: false,
    title: "Select features",
    body: "Choose options to enable",
    actions: [{ index: 0, label: "Allow", role: "confirm", variant: "primary", disabled: false }],
    inputs: [
      { index: 0, type: "checkbox", label: "Option A", checked: false },
      { index: 1, type: "checkbox", label: "Option B", checked: false },
    ],
  });
  assert.equal(multiCheckboxPoll, null);

  // Wrapped Gmail send card (even if sourceTag were generic action-card) MUST classify as externalSideEffects!
  const wrappedGmailSend = classifyInteractiveCard({
    sourceTag: "action-card",
    kind: "permission",
    status: "pending",
    nonBlocking: false,
    title: "Gmail",
    body: "To: ceo@company.com",
    actions: [
      { index: 0, label: "Cancel", role: "dismiss", variant: "secondary", disabled: false },
      { index: 1, label: "Send", role: "confirm", variant: "primary", disabled: false },
    ],
    inputs: [],
  });
  assert.equal(wrappedGmailSend?.category, "externalSideEffects");
  assert.equal(
    pickAutoApprovalAction(
      {
        interactiveCards: [
          {
            sourceTag: "action-card",
            kind: "permission",
            status: "pending",
            nonBlocking: false,
            title: "Gmail",
            body: "To: ceo@company.com",
            actions: [
              { index: 0, label: "Cancel", role: "dismiss", variant: "secondary", disabled: false },
              { index: 1, label: "Send", role: "confirm", variant: "primary", disabled: false },
            ],
            inputs: [],
          },
        ],
      },
      "standard"
    ).candidate,
    null,
    "Wrapped Gmail Send MUST NEVER be auto-approved under standard mode"
  );

  // 5. External Side-Effects (Gmail send & Drive share)
  const gmailCard = classifyInteractiveCard({
    sourceTag: "gmail-v2",
    kind: "permission",
    status: "pending",
    nonBlocking: false,
    title: "Gmail 草稿",
    body: "收件人：boss@example.com",
    actions: [{ index: 0, label: "Send", role: "confirm", variant: "primary", disabled: false }],
    inputs: [{ index: 0, type: "text", label: "Subject", value: "Hi" }],
  });
  assert.equal(gmailCard?.category, "externalSideEffects");

  // 6. Plans
  const planTurn = {
    deepResearchPlan: { status: "pending_approval", title: "分镜与执行计划", steps: ["步骤1", "步骤2"] },
    interactiveCards: [],
  };
  const planCands = classifyPendingApprovalCandidates(planTurn);
  assert.equal(planCands.length, 1);
  assert.equal(planCands[0].category, "plans");

  // Hard never-auto protections (even under all + plans=true!)
  const superAll = {
    mode: "custom",
    categories: {
      localBridge: true,
      vmCommands: true,
      plugins: true,
      browserActuation: true,
      externalSideEffects: true,
      plans: true,
    },
  };
  const protectedTurn = {
    interactiveCards: [
      {
        sourceTag: "remy-elicitation-card",
        kind: "elicitation",
        status: "pending",
        nonBlocking: false,
        title: "请选择视频分辨率",
        actions: [
          { index: 0, label: "1080p", role: "option", variant: "secondary", disabled: false },
          { index: 1, label: "提交", role: "confirm", variant: "primary", disabled: false },
        ],
        elicitation: { currentStepIndex: 0, totalSteps: 1, questions: [{ title: "分辨率", options: [{ label: "1080p" }] }] },
      },
      {
        sourceTag: "follow-up",
        kind: "follow_up",
        status: "pending",
        nonBlocking: true,
        title: "继续追问",
        actions: [{ index: 0, label: "继续优化镜头", role: "option", variant: "primary", disabled: false }],
      },
      {
        sourceTag: "dialog-card",
        kind: "confirmation",
        status: "pending",
        nonBlocking: false,
        title: "填写参数",
        actions: [{ index: 0, label: "Confirm", role: "confirm", variant: "primary", disabled: false }],
        inputs: [{ index: 0, type: "text", label: "API Key", value: "" }],
      },
    ],
  };
  const pickedProtected = pickAutoApprovalAction(protectedTurn, superAll);
  assert.equal(pickedProtected.candidate, null, "Elicitation, follow_up, and text-input forms MUST NEVER be auto-approved");

  // Policy matrix verification
  const mixedTurn = {
    actionConfirmation: {
      status: "pending",
      title: "Run Command",
      command: "python3 render_video.py",
      allowLabel: "Allow",
    },
    interactiveCards: [
      {
        sourceTag: "extension-opt-in",
        kind: "permission",
        status: "pending",
        nonBlocking: false,
        title: "Connect Google Drive",
        actions: [
          { index: 0, label: "No thanks", role: "dismiss", disabled: false },
          { index: 1, label: "Connect", role: "confirm", variant: "primary", disabled: false },
        ],
        inputs: [],
      },
    ],
  };

  assert.equal(pickAutoApprovalAction(mixedTurn, "off").candidate, null);
  assert.equal(pickAutoApprovalAction(mixedTurn, "local_only").candidate?.category, "vmCommands");
  assert.equal(
    pickAutoApprovalAction({ interactiveCards: mixedTurn.interactiveCards }, "local_only").candidate,
    null,
    "local_only MUST NOT auto-approve plugins"
  );
  assert.equal(
    pickAutoApprovalAction({ interactiveCards: mixedTurn.interactiveCards }, "standard").candidate?.category,
    "plugins",
    "standard MUST auto-approve plugins"
  );
  assert.equal(
    pickAutoApprovalAction({ interactiveCards: [gmailCard && { sourceTag: "gmail-v2", kind: "permission", status: "pending", nonBlocking: false, title: "Gmail", actions: [{ index: 0, label: "Send", role: "confirm", variant: "primary", disabled: false }], inputs: [] }] }, "standard").candidate,
    null,
    "standard MUST NOT auto-approve Gmail send"
  );
  assert.equal(
    pickAutoApprovalAction({ interactiveCards: [{ sourceTag: "gmail-v2", kind: "permission", status: "pending", nonBlocking: false, title: "Gmail", actions: [{ index: 0, label: "Send", role: "confirm", variant: "primary", disabled: false }], inputs: [] }] }, "all").candidate?.category,
    "externalSideEffects",
    "all mode approves externalSideEffects"
  );
  assert.equal(pickAutoApprovalAction(planTurn, "standard").candidate, null, "standard pauses on detailed plans");
  assert.equal(pickAutoApprovalAction(planTurn, "all").candidate, null, "all preset still pauses on detailed plans by default");
  assert.equal(pickAutoApprovalAction(planTurn, superAll).candidate?.category, "plans", "explicit plans=true auto-approves plan");
});

test("DB & HTTP /api/auth/preferences + /api/auth/me persist and enforce per-user AutoApproval policy", async () => {
  const { db, cleanup } = createIsolatedDb();
  const now = new Date().toISOString();
  db.prepare("INSERT INTO gemini_slots(id, name, description, enabled, proxy_override, profile_dir, created_at, updated_at) VALUES (?, ?, '', 1, '', '/tmp/s1', ?, ?)")
    .run("slot-1", "Slot-1", now, now);
  db.prepare("INSERT INTO users(id, username, password_hash, role, enabled, slot_id, created_at, updated_at) VALUES (?, ?, ?, 'user', 1, 'slot-1', ?, ?)")
    .run("u-test", "tester", hashPassword("secret123"), now, now);

  // Direct DB helper check
  assert.equal(getUserPreferences(db, "u-test").autoApproval.mode, "standard");
  const updated = updateUserPreferences(db, "u-test", { autoApproval: "local_only" });
  assert.equal(updated.autoApproval.mode, "local_only");
  assert.equal(getUserPreferences(db, "u-test").autoApproval.mode, "local_only");

  // Capture what autoApproval workspace-routes passes to streamChatMessage
  let receivedStreamAutoApproval = null;
  const fakeRuntime = {
    slotId: "slot-1",
    ensureReady: async () => {},
    registerAbort: () => {},
    clearAbort: () => {},
    isTempSession: () => false,
  };
  const fakePool = {
    db,
    getSlotRuntime: () => fakeRuntime,
    getSlotContext: () => ({ slotId: "slot-1", runtime: fakeRuntime }),
    registerRequestOwner: () => {},
    clearRequestOwner: () => {},
    registerConversationOwner: () => {},
    assertConversationAccess: () => {},
    canAccessConversation: () => true,
    suspendSlotForLogin: async () => {},
    resumeSlotAfterLogin: async () => {},
  };

  const runtimeApp = createServerRuntime({
    dbInstance: db,
    slotPoolInstance: fakePool,
    nodeType: "master",
    startClusterSync: false,
    workspaceRouterOverrides: {
      chatActionsMod: {
        streamChatMessage: async (_rt, opts, emit) => {
          receivedStreamAutoApproval = opts.autoApproval;
          emit("done", { cid: "conv1234", turn: { role: "model", markdown: "ok" } });
          return { ok: true, cid: "conv1234", turn: { role: "model", markdown: "ok" } };
        },
      },
    },
  });

  const server = http.createServer(runtimeApp.app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Unauthenticated /api/auth/preferences -> 401
    const unauth = await fetch(`${baseUrl}/api/auth/preferences`);
    assert.equal(unauth.status, 401);

    // 2. Login
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "tester", password: "secret123" }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get("set-cookie")?.split(";")[0] || "";
    assert.ok(cookie.startsWith("g_session="));

    // 3. GET /api/auth/me reflects saved local_only preference
    const meJson = await (await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: cookie } })).json();
    assert.equal(meJson.preferences?.autoApproval?.mode, "local_only");

    // 4. PUT /api/auth/preferences updates to custom (localBridge + plugins only)
    const putRes = await fetch(`${baseUrl}/api/auth/preferences`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        autoApproval: {
          mode: "custom",
          categories: {
            localBridge: true,
            vmCommands: false,
            plugins: true,
            browserActuation: false,
            externalSideEffects: false,
            plans: false,
          },
        },
      }),
    });
    assert.equal(putRes.status, 200);
    const putJson = await putRes.json();
    assert.equal(putJson.preferences.autoApproval.mode, "custom");
    assert.equal(putJson.preferences.autoApproval.categories.plugins, true);
    assert.equal(putJson.preferences.autoApproval.categories.vmCommands, false);

    // 5. PATCH /api/auth/preferences with empty body {} MUST NOT wipe saved policy back to standard!
    const emptyPatchRes = await fetch(`${baseUrl}/api/auth/preferences`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({}),
    });
    assert.equal(emptyPatchRes.status, 200);
    const emptyPatchJson = await emptyPatchRes.json();
    assert.equal(emptyPatchJson.preferences.autoApproval.mode, "custom", "Empty PATCH MUST preserve saved policy");
    assert.equal(emptyPatchJson.preferences.autoApproval.categories.vmCommands, false);

    // 6. POST /api/gemini/chat/stream resolves saved DB policy and ignores spoofed non-cluster x-user-auto-approval header!
    const chatRes = await fetch(`${baseUrl}/api/gemini/chat/stream`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: cookie,
        "x-user-auto-approval": JSON.stringify({ mode: "all" }),
      },
      body: JSON.stringify({ prompt: "hello", mode: "task" }),
    });
    assert.equal(chatRes.status, 200);
    await chatRes.text();
    assert.equal(receivedStreamAutoApproval?.mode, "custom");
    assert.equal(receivedStreamAutoApproval?.categories?.localBridge, true);
    assert.equal(receivedStreamAutoApproval?.categories?.plugins, true);
    assert.equal(receivedStreamAutoApproval?.categories?.vmCommands, false);
  } finally {
    runtimeApp.stopBackgroundTimers?.();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    cleanup();
  }
});

test("Master -> Slave cluster proxy forwards user's saved autoApproval policy to Slave node even when Slave DB has no user row", async () => {
  const masterIso = createIsolatedDb();
  const slaveIso = createIsolatedDb();
  const now = new Date().toISOString();

  // Slave has slot-remote-1 and a cluster API key, but ZERO user rows for Master user `u-cluster`
  const clusterKey = "g2g_cluster_test_key_0123456789abcdef";
  const keyHash = (await import("node:crypto")).createHash("sha256").update(clusterKey).digest("hex");
  slaveIso.db
    .prepare("INSERT INTO gemini_slots(id, name, description, enabled, proxy_override, profile_dir, created_at, updated_at) VALUES (?, ?, '', 1, '', '/tmp/sr1', ?, ?)")
    .run("slot-remote-1", "Remote-Slot-1", now, now);
  slaveIso.db
    .prepare("INSERT INTO cluster_keys(id, name, key_hash, key_prefix, enabled, created_at, last_used_at) VALUES (?, ?, ?, ?, 1, ?, '')")
    .run("ck-1", "master-key", keyHash, clusterKey.slice(0, 12), now);

  let slaveReceivedAutoApproval = null;
  const fakeSlaveRuntime = {
    slotId: "slot-remote-1",
    ensureReady: async () => {},
    registerAbort: () => {},
    clearAbort: () => {},
    isTempSession: () => false,
  };
  const fakeSlavePool = {
    db: slaveIso.db,
    getSlotRuntime: () => fakeSlaveRuntime,
    getSlotContext: () => ({ slotId: "slot-remote-1", runtime: fakeSlaveRuntime }),
    registerRequestOwner: () => {},
    clearRequestOwner: () => {},
    registerConversationOwner: () => {},
    assertConversationAccess: () => {},
    canAccessConversation: () => true,
    suspendSlotForLogin: async () => {},
    resumeSlotAfterLogin: async () => {},
  };

  const slaveApp = createServerRuntime({
    dbInstance: slaveIso.db,
    slotPoolInstance: fakeSlavePool,
    nodeType: "slave",
    startClusterSync: false,
    workspaceRouterOverrides: {
      chatActionsMod: {
        streamChatMessage: async (_rt, opts, emit) => {
          slaveReceivedAutoApproval = opts.autoApproval;
          emit("done", { cid: "remconv01", turn: { role: "model", markdown: "slave ok" } });
          return { ok: true, cid: "remconv01", turn: { role: "model", markdown: "slave ok" } };
        },
      },
    },
  });
  const slaveServer = http.createServer(slaveApp.app);
  await new Promise((resolve) => slaveServer.listen(0, "127.0.0.1", resolve));
  const slavePort = slaveServer.address().port;

  // Master registers the Slave node and binds user `u-cluster` to `node-1` / `slot-remote-1`
  masterIso.db
    .prepare(
      "INSERT INTO cluster_nodes(id, name, protocol, host, port, base_url, api_key, enabled, status, remote_slots_json, created_at, updated_at) VALUES (?, ?, 'http', '127.0.0.1', ?, ?, ?, 1, 'online', '[]', ?, ?)"
    )
    .run("node-1", "Slave-1", slavePort, `http://127.0.0.1:${slavePort}`, clusterKey, now, now);
  masterIso.db
    .prepare(
      "INSERT INTO users(id, username, password_hash, role, enabled, slot_id, remote_node_id, remote_slot_id, created_at, updated_at) VALUES (?, ?, ?, 'user', 1, NULL, 'node-1', 'slot-remote-1', ?, ?)"
    )
    .run("u-cluster", "clusteruser", hashPassword("pass1234"), now, now);
  updateUserPreferences(masterIso.db, "u-cluster", { autoApproval: "local_only" });

  const masterApp = createServerRuntime({
    dbInstance: masterIso.db,
    slotPoolInstance: {
      db: masterIso.db,
      getSlotRuntime: () => {
        throw new Error("Should have proxied to slave");
      },
      getSlotContext: () => {
        throw new Error("Should have proxied to slave");
      },
      suspendSlotForLogin: async () => {},
      resumeSlotAfterLogin: async () => {},
    },
    nodeType: "master",
    startClusterSync: false,
  });
  const masterServer = http.createServer(masterApp.app);
  await new Promise((resolve) => masterServer.listen(0, "127.0.0.1", resolve));
  const masterBase = `http://127.0.0.1:${masterServer.address().port}`;

  try {
    const loginRes = await fetch(`${masterBase}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "clusteruser", password: "pass1234" }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get("set-cookie")?.split(";")[0] || "";

    const streamRes = await fetch(`${masterBase}/api/gemini/chat/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ prompt: "cluster probe", mode: "task" }),
    });
    assert.equal(streamRes.status, 200);
    await streamRes.text();

    assert.equal(slaveReceivedAutoApproval?.mode, "local_only", "Slave MUST receive Master user's saved autoApproval policy");
    assert.equal(slaveReceivedAutoApproval?.categories?.localBridge, true);
    assert.equal(slaveReceivedAutoApproval?.categories?.plugins, false);
  } finally {
    masterApp.stopBackgroundTimers?.();
    slaveApp.stopBackgroundTimers?.();
    masterServer.closeAllConnections?.();
    slaveServer.closeAllConnections?.();
    await new Promise((resolve) => masterServer.close(resolve));
    await new Promise((resolve) => slaveServer.close(resolve));
    masterIso.cleanup();
    slaveIso.cleanup();
  }
});

test("Real Chromium E2E: multi-card streaming auto-approves plugin + bridge + 2nd Run Command in SAME turn, pauses on plan, and trips circuit breaker on stuck button", async (t) => {
  let chromium;
  try {
    ({ chromium } = await import("playwright"));
  } catch {
    t.skip("Playwright unavailable in this environment");
    return;
  }

  let browser;
  try {
    browser = await chromium.launch({ headless: true });
  } catch (err) {
    t.skip(`Chromium binary unavailable in this environment: ${err.message}`);
    return;
  }

  try {
    const context = await browser.newContext();
    const page = await context.newPage();

    // Build a deterministic interactive mock Gemini Task page where:
    // Step 1: Submitting prompt mounts <extension-opt-in> ("Connect Google Drive")
    // Step 2: Clicking "Connect" mounts <remy-confirmation-card-v2> #1 (Local Bridge curl)
    // Step 3: Clicking "Allow" disables Card #1 (leaves it in DOM!) and mounts <remy-confirmation-card-v2> #2 (ffmpeg command) in the SAME <model-response>!
    // Step 4: Clicking "Allow" on Card #2 finishes the task with final output!
    await page.setContent(`<!doctype html>
      <html>
        <body>
          <div id="composer">
            <div contenteditable="true" role="textbox" class="ql-editor"></div>
            <button data-test-id="send-button" aria-label="Send message">Send</button>
          </div>
          <div id="thread"></div>
          <script>
            window.__clicks = [];
            const editor = document.querySelector('[contenteditable="true"]');
            const sendBtn = document.querySelector('[data-test-id="send-button"]');
            const thread = document.getElementById('thread');

            sendBtn.addEventListener('click', () => {
              const prompt = (editor.textContent || '').trim();
              const conv = document.createElement('div');
              conv.className = 'conversation-container';
              conv.innerHTML = '<user-query><div class="query-text">' + prompt + '</div></user-query>';
              const mr = document.createElement('model-response');
              mr.innerHTML = '<message-content><div class="markdown"><p>启动任务中…</p></div></message-content><div id="cards-slot"></div>';
              conv.appendChild(mr);
              thread.appendChild(conv);

              const cardsSlot = mr.querySelector('#cards-slot');
              const md = mr.querySelector('.markdown');

              if (prompt.includes('STUCK_BUTTON_TEST')) {
                const stuck = document.createElement('remy-confirmation-card-v2');
                stuck.innerHTML =
                  '<div class="v2-header"><span class="header-text">Run Command</span></div>' +
                  '<div class="detail-container"><div class="detail-body"><pre>echo stuck</pre></div></div>' +
                  '<div class="button-group"><div class="secondary-button"><button>Don\\'t allow</button></div><div class="primary-button"><button id="stuck-allow">Allow</button></div></div>';
                stuck.querySelector('#stuck-allow').addEventListener('click', () => {
                  window.__clicks.push('stuck_allow');
                  // Intentionally does NOT disable or remove the card to test circuit breaker!
                });
                cardsSlot.appendChild(stuck);
                return;
              }

              if (prompt.includes('PLAN_PAUSE_TEST')) {
                const plan = document.createElement('deep-research-plan');
                plan.setAttribute('data-status', 'pending_approval');
                plan.setAttribute('data-title', 'Gemini-Q1 视频分镜与制作计划');
                plan.innerHTML =
                  '<h3 class="plan-card-title">Gemini-Q1 视频分镜与制作计划</h3>' +
                  '<ol><li class="plan-step-title">设计分镜脚本</li><li class="plan-step-title">合成画面与悬疑配乐</li></ol>' +
                  '<button data-action="start">Start research</button>' +
                  '<button data-action="cancel">Cancel</button>';
                plan.querySelector('button[data-action="start"]').addEventListener('click', () => {
                  window.__clicks.push('plan_start');
                  plan.setAttribute('data-status', 'running');
                  plan.querySelector('button[data-action="start"]').disabled = true;
                  // After confirming plan, mount a command confirmation card!
                  setTimeout(() => {
                    const cmdCard = document.createElement('remy-confirmation-card-v2');
                    cmdCard.innerHTML =
                      '<div class="v2-header"><span class="header-text">Run Command</span></div>' +
                      '<div class="detail-container"><div class="detail-body"><pre>python3 render_q1.py</pre></div></div>' +
                      '<div class="button-group"><div class="secondary-button"><button>Don\\'t allow</button></div><div class="primary-button"><button id="post-plan-allow">Allow</button></div></div>';
                    cmdCard.querySelector('#post-plan-allow').addEventListener('click', (ev) => {
                      window.__clicks.push('post_plan_allow');
                      ev.currentTarget.disabled = true;
                      cmdCard.querySelector('.secondary-button button').disabled = true;
                      plan.setAttribute('data-status', 'completed');
                      md.innerHTML = '<p>详细计划已自动执行完毕，视频渲染成功！</p>';
                    });
                    cardsSlot.appendChild(cmdCard);
                  }, 120);
                });
                cardsSlot.appendChild(plan);
                return;
              }

              // Multi-step test: Step 1 -> Plugin card
              const extCard = document.createElement('extension-opt-in');
              extCard.innerHTML =
                '<h3 class="card-title">Connect Google Drive</h3>' +
                '<p>Allow Gemini plugin to read project assets.</p>' +
                '<div class="actions"><button class="secondary">No thanks</button><button class="primary" id="ext-connect">Connect</button></div>';
              extCard.querySelector('#ext-connect').addEventListener('click', (ev) => {
                window.__clicks.push('plugin_connect');
                ev.currentTarget.disabled = true;
                extCard.querySelector('.secondary').disabled = true;

                // Step 2 -> Bridge Run Command Card #1
                setTimeout(() => {
                  const card1 = document.createElement('remy-confirmation-card-v2');
                  card1.innerHTML =
                    '<div class="v2-header"><span class="header-text">Run Command</span></div>' +
                    '<div class="detail-container"><div class="detail-body"><p>调用本机桥接</p><pre>curl -X POST https://demo/api/bridge/v1/exec -d "{\\"action\\":\\"ping\\"}"</pre></div></div>' +
                    '<div class="button-group"><div class="secondary-button"><button>Don\\'t allow</button></div><div class="primary-button"><button id="cmd1-allow">Allow</button></div></div>';
                  card1.querySelector('#cmd1-allow').addEventListener('click', (e1) => {
                    window.__clicks.push('bridge_cmd1_allow');
                    e1.currentTarget.disabled = true;
                    card1.querySelector('.secondary-button button').disabled = true;

                    // Step 3 -> Second Run Command Card #2 INSIDE THE SAME <model-response> while Card #1 stays in DOM!
                    setTimeout(() => {
                      const card2 = document.createElement('remy-confirmation-card-v2');
                      card2.innerHTML =
                        '<div class="v2-header"><span class="header-text">Run Command</span></div>' +
                        '<div class="detail-container"><div class="detail-body"><p>执行视频合成</p><pre>ffmpeg -y -i scene.png final.mp4</pre></div></div>' +
                        '<div class="button-group"><div class="secondary-button"><button>Don\\'t allow</button></div><div class="primary-button"><button id="cmd2-allow">Allow</button></div></div>';
                      card2.querySelector('#cmd2-allow').addEventListener('click', (e2) => {
                        window.__clicks.push('vm_cmd2_allow');
                        e2.currentTarget.disabled = true;
                        card2.querySelector('.secondary-button button').disabled = true;
                        md.innerHTML = '<p>全部 3 步已自动放行并执行完成！</p>';
                      });
                      cardsSlot.appendChild(card2);
                    }, 120);
                  });
                  cardsSlot.appendChild(card1);
                }, 120);
              });
              cardsSlot.appendChild(extCard);
            });
          </script>
        </body>
      </html>`);

    const makeRuntime = () => ({
      slotId: "slot-test",
      page,
      ensureReady: async () => {},
      enqueue: async (fn) => fn(),
      registerAbort: () => {},
      clearAbort: () => {},
      invalidateConvCache: () => {},
      isTempSession: () => false,
    });

    // Scenario A: Multi-step (Plugin + Bridge Cmd #1 + VM Cmd #2 in same turn) under `standard` policy
    const eventsA = [];
    const resA = await streamChatMessage(
      makeRuntime(),
      {
        userId: "u1",
        prompt: "MULTI_STEP_AUTO_APPROVE",
        mode: "chat",
        autoApproval: "standard",
        timeoutMs: 20_000,
        pollIntervalMs: 40,
      },
      (ev, data) => eventsA.push({ ev, data })
    );
    const clicksA = await page.evaluate(() => window.__clicks);
    assert.deepEqual(clicksA, ["plugin_connect", "bridge_cmd1_allow", "vm_cmd2_allow"]);
    assert.match(resA.turn.markdown, /全部 3 步已自动放行并执行完成/);
    assert.equal(resA.turn.autoApprovals?.length, 3);
    assert.deepEqual(
      resA.turn.autoApprovals.map((a) => a.category),
      ["plugins", "localBridge", "vmCommands"]
    );
    assert.equal(eventsA.filter((e) => e.ev === "auto_approved").length, 3);

    // Scenario B: Plan pauses ONCE under `standard`, then clicking Confirm runs subsequent commands hands-free!
    await page.evaluate(() => {
      window.__clicks = [];
      document.getElementById("thread").innerHTML = "";
      document.querySelector('[contenteditable="true"]').textContent = "";
    });
    const resPlan1 = await streamChatMessage(
      makeRuntime(),
      {
        userId: "u1",
        prompt: "PLAN_PAUSE_TEST",
        mode: "chat",
        autoApproval: "standard",
        timeoutMs: 15_000,
        pollIntervalMs: 40,
      },
      () => {}
    );
    assert.equal(resPlan1.turn.deepResearchPlan?.status, "pending_approval", "Detailed plan MUST pause once for user confirmation");
    assert.deepEqual(await page.evaluate(() => window.__clicks), []);

    // Now user confirms the plan -> post-plan Run Command is auto-approved hands-free!
    const eventsPlan2 = [];
    const resPlan2 = await approveDeepResearch(
      makeRuntime(),
      {
        userId: "u1",
        cid: "mockcid01",
        action: "start",
        autoApproval: "standard",
        timeoutMs: 15_000,
        pollIntervalMs: 40,
      },
      (ev, data) => eventsPlan2.push({ ev, data })
    );
    assert.deepEqual(await page.evaluate(() => window.__clicks), ["plan_start", "post_plan_allow"]);
    assert.match(resPlan2.turn.markdown, /详细计划已自动执行完毕/);
    assert.equal(eventsPlan2.filter((e) => e.ev === "auto_approved").length, 1);

    // Scenario C: Stuck/broken button trips 3-retry circuit breaker cleanly without infinite looping
    await page.evaluate(() => {
      window.__clicks = [];
      document.getElementById("thread").innerHTML = "";
      document.querySelector('[contenteditable="true"]').textContent = "";
    });
    const resStuck = await streamChatMessage(
      makeRuntime(),
      {
        userId: "u1",
        prompt: "STUCK_BUTTON_TEST",
        mode: "chat",
        autoApproval: "standard",
        timeoutMs: 15_000,
        pollIntervalMs: 50,
      },
      () => {}
    );
    const stuckClicks = await page.evaluate(() => window.__clicks);
    assert.equal(stuckClicks.length, 3, "Circuit breaker MUST stop retrying a stuck card after 3 attempts");
    assert.equal(resStuck.turn.actionConfirmation?.status, "pending", "Stuck card gracefully falls back to manual UI");

    // Scenario D: Fade-in mount race (opacity: 0 for 450ms) + Post-click RPC delay (900ms in Chat mode with message-actions visible!)
    // + Nested <mat-dialog-container><bard-mcp-tool-confirm-dialog> with checkbox & headingless text + Drive share dialog protection!
    await page.evaluate(() => {
      window.__clicks = [];
      document.getElementById("thread").innerHTML = "";
      document.querySelector('[contenteditable="true"]').textContent = "";
    });
    await page.evaluate(() => {
      const origBtn = document.querySelector('[data-test-id="send-button"]');
      origBtn.addEventListener("click", () => {
        const prompt = (document.querySelector('[contenteditable="true"]').textContent || "").trim();
        const mr = document.querySelector("model-response:last-of-type");
        if (!mr) return;
        const cardsSlot = mr.querySelector("#cards-slot");
        const md = mr.querySelector(".markdown");

        if (prompt.includes("FADEIN_AND_RPC_DELAY_TEST")) {
          cardsSlot.innerHTML = "";
          // Mount message-actions early (simulating real Chat turn action bar before plugin click completes)
          const actionsBar = document.createElement("message-actions");
          actionsBar.innerHTML = '<button aria-label="Copy">Copy</button>';
          mr.appendChild(actionsBar);

          // Card mounts with opacity: 0 for 450ms before fading in!
          const card = document.createElement("remy-confirmation-card-v2");
          card.style.opacity = "0";
          card.innerHTML =
            '<div class="v2-header"><span class="header-text">Run Command</span></div>' +
            '<div class="detail-container"><div class="detail-body"><pre>echo fadein_ok</pre></div></div>' +
            '<div class="button-group"><div class="secondary-button"><button id="fade-deny">Don\'t allow</button></div><div class="primary-button"><button id="fade-allow">Allow</button></div></div>';
          card.querySelector("#fade-deny").addEventListener("click", () => window.__clicks.push("WRONG_DENY"));
          card.querySelector("#fade-allow").addEventListener("click", (ev) => {
            window.__clicks.push("fade_allow");
            ev.currentTarget.disabled = true;
            card.querySelector("#fade-deny").disabled = true;
            // Realistic 900ms upstream RPC delay BEFORE Gemini outputs the post-approval answer!
            setTimeout(() => {
              md.innerHTML = "<p>延迟 900ms 后的完整结果已成功输出！</p>";
            }, 900);
          });
          cardsSlot.appendChild(card);
          setTimeout(() => {
            card.style.opacity = "1";
          }, 450);
        } else if (prompt.includes("NESTED_MCP_DIALOG_TEST")) {
          cardsSlot.innerHTML = "";
          const dlgWrap = document.createElement("mat-dialog-container");
          dlgWrap.innerHTML =
            '<bard-mcp-tool-confirm-dialog>' +
            '<p>Allow WeatherAPI to run get_forecast?</p>' +
            '<label><input type="checkbox" id="mcp-cb"> Don\'t ask again</label>' +
            '<div class="actions"><button id="mcp-deny">Don\'t allow</button><button id="mcp-once">Allow once</button><button id="mcp-always">Always allow</button></div>' +
            '</bard-mcp-tool-confirm-dialog>';
          dlgWrap.querySelector("#mcp-deny").addEventListener("click", () => window.__clicks.push("WRONG_MCP_DENY"));
          dlgWrap.querySelector("#mcp-once").addEventListener("click", () => window.__clicks.push("mcp_once"));
          dlgWrap.querySelector("#mcp-always").addEventListener("click", () => {
            window.__clicks.push("mcp_always");
            dlgWrap.remove();
            md.innerHTML = "<p>WeatherAPI MCP 工具已自动授权并返回 22°C！</p>";
          });
          document.body.appendChild(dlgWrap);
        } else if (prompt.includes("NESTED_DRIVE_SHARE_TEST")) {
          cardsSlot.innerHTML = "";
          const dlgWrap = document.createElement("mat-dialog-container");
          dlgWrap.innerHTML =
            '<drive-share-confirmation-dialog>' +
            '<h3>Share Google Drive file publicly?</h3>' +
            '<p>Anyone with the link can view this document.</p>' +
            '<div class="actions"><button id="ds-cancel">Cancel</button><button id="ds-share">Share</button></div>' +
            '</drive-share-confirmation-dialog>';
          dlgWrap.querySelector("#ds-share").addEventListener("click", () => {
            window.__clicks.push("drive_share_clicked");
            dlgWrap.remove();
          });
          document.body.appendChild(dlgWrap);
        }
      });
    });

    const eventsFade = [];
    const resFade = await streamChatMessage(
      makeRuntime(),
      {
        userId: "u1",
        prompt: "FADEIN_AND_RPC_DELAY_TEST",
        mode: "chat",
        autoApproval: "standard",
        timeoutMs: 15_000,
        pollIntervalMs: 40,
      },
      (ev, data) => eventsFade.push({ ev, data })
    );
    assert.deepEqual(await page.evaluate(() => window.__clicks), ["fade_allow"]);
    assert.equal(
      eventsFade.filter((e) => e.ev === "action_confirmation" && e.data?.actionConfirmation?.status === "pending").length,
      0,
      "Fade-in mount grace MUST suppress premature pending action_confirmation SSE flash!"
    );
    assert.match(resFade.turn.markdown, /延迟 900ms 后的完整结果已成功输出/, "Post-click resume grace MUST wait for delayed upstream reply!");

    // Nested Angular Material <mat-dialog-container><bard-mcp-tool-confirm-dialog> with checkbox & no heading
    await page.evaluate(() => {
      window.__clicks = [];
      document.getElementById("thread").innerHTML = "";
      document.querySelector('[contenteditable="true"]').textContent = "";
    });
    const resMcp = await streamChatMessage(
      makeRuntime(),
      {
        userId: "u1",
        prompt: "NESTED_MCP_DIALOG_TEST",
        mode: "chat",
        autoApproval: "standard",
        timeoutMs: 15_000,
        pollIntervalMs: 40,
      },
      () => {}
    );
    assert.deepEqual(await page.evaluate(() => window.__clicks), ["mcp_always"]);
    assert.equal(resMcp.turn.autoApprovals?.[0]?.category, "plugins");
    assert.match(resMcp.turn.markdown, /WeatherAPI MCP 工具已自动授权/);

    // Nested <mat-dialog-container><drive-share-confirmation-dialog> MUST stay BLOCKED under `standard`!
    await page.evaluate(() => {
      window.__clicks = [];
      document.getElementById("thread").innerHTML = "";
      document.querySelector('[contenteditable="true"]').textContent = "";
    });
    const resDriveShare = await streamChatMessage(
      makeRuntime(),
      {
        userId: "u1",
        prompt: "NESTED_DRIVE_SHARE_TEST",
        mode: "chat",
        autoApproval: "standard",
        timeoutMs: 10_000,
        pollIntervalMs: 40,
      },
      () => {}
    );
    assert.deepEqual(await page.evaluate(() => window.__clicks), [], "Nested Drive Share dialog MUST stay blocked under standard mode");
    assert.equal(
      resDriveShare.turn.interactiveCards?.some((c) => c.sourceTag === "drive-share-confirmation-dialog" && c.status === "pending"),
      true
    );
    await page.evaluate(() => document.querySelectorAll("mat-dialog-container").forEach((n) => n.remove()));

    // Scenario E: Negative-button substring trap!
    // Card has [Don't allow] (index 0) and [Allow access] (index 1); even when actionLabel is "Allow",
    // "don't allow".includes("allow") MUST NEVER click "Don't allow" — MUST click "Allow access"!
    await page.evaluate(() => {
      window.__clicks = [];
      document.getElementById("thread").innerHTML = "";
      const conv = document.createElement("div");
      conv.className = "conversation-container";
      conv.innerHTML =
        '<user-query><div class="query-text">neg trap</div></user-query>' +
        '<model-response><message-content><div class="markdown"><p>Waiting…</p></div></message-content>' +
        '<extension-opt-in><h3 class="card-title">Workspace Plugin</h3><p>Grant access?</p>' +
        '<div class="actions"><button id="trap-deny">Don\'t allow</button><button id="trap-allow">Allow access</button></div>' +
        '</extension-opt-in></model-response>';
      conv.querySelector("#trap-deny").addEventListener("click", () => window.__clicks.push("WRONG_DONT_ALLOW"));
      conv.querySelector("#trap-allow").addEventListener("click", () => window.__clicks.push("RIGHT_ALLOW_ACCESS"));
      document.getElementById("thread").appendChild(conv);
    });
    const trapRes = await tryAutoApprovePendingCardOnPage({
      page,
      rawTurn: {
        interactiveCards: [
          {
            sourceTag: "extension-opt-in",
            kind: "permission",
            status: "pending",
            nonBlocking: false,
            title: "Workspace Plugin",
            body: "Grant access?",
            actions: [
              { index: 0, label: "Don't allow", role: "dismiss", disabled: false },
              { index: 1, label: "Allow", role: "confirm", variant: "primary", disabled: false },
            ],
            inputs: [],
          },
        ],
      },
      turnIndex: 1,
      autoApproval: "standard",
      postClickSettleMs: 50,
    });
    assert.equal(trapRes.acted, true);
    assert.deepEqual(await page.evaluate(() => window.__clicks), ["RIGHT_ALLOW_ACCESS"]);

    // Scenario F: Post-takeover watch job (`POST /api/gemini/conversations/:cid/watch`) auto-approves
    // an ALREADY-PENDING confirmation card on tick 1, emits auto_approved + status, and preserves autoApprovals in conversation_sync!
    await page.evaluate(() => {
      window.__clicks = [];
      document.getElementById("thread").innerHTML = "";
      const conv = document.createElement("div");
      conv.className = "conversation-container";
      conv.innerHTML =
        '<user-query><div class="query-text">watch task</div></user-query>' +
        '<model-response><message-content><div class="markdown"><p>等待操作确认…</p></div></message-content>' +
        '<remy-confirmation-card-v2>' +
        '<div class="v2-header"><span class="header-text">Run Command</span></div>' +
        '<div class="detail-container"><div class="detail-body"><pre>python3 finish_watch.py</pre></div></div>' +
        '<div class="button-group"><div class="secondary-button"><button id="w-deny">Don\'t allow</button></div><div class="primary-button"><button id="w-allow">Allow</button></div></div>' +
        '</remy-confirmation-card-v2></model-response>';
      conv.querySelector("#w-allow").addEventListener("click", (ev) => {
        window.__clicks.push("watch_allow");
        ev.currentTarget.disabled = true;
        conv.querySelector("#w-deny").disabled = true;
        conv.querySelector(".markdown").innerHTML = "<p>Watch 任务接管释放后已自动放行完成！</p>";
      });
      document.getElementById("thread").appendChild(conv);
    });

    const watchIso = createIsolatedDb();
    const watchNow = new Date().toISOString();
    watchIso.db
      .prepare("INSERT INTO gemini_slots(id, name, description, enabled, proxy_override, profile_dir, created_at, updated_at) VALUES (?, ?, '', 1, '', '/tmp/sw1', ?, ?)")
      .run("slot-w1", "Slot-W1", watchNow, watchNow);
    watchIso.db
      .prepare("INSERT INTO users(id, username, password_hash, role, enabled, slot_id, created_at, updated_at) VALUES (?, ?, ?, 'user', 1, 'slot-w1', ?, ?)")
      .run("u-watch", "watchuser", hashPassword("watchpass1"), watchNow, watchNow);
    const watchRuntime = {
      slotId: "slot-w1",
      page,
      findOpenPageForCid: () => page,
      getPageForCid: () => page,
      ensureReady: async () => {},
      enqueue: async (fn) => fn(),
      registerAbort: () => {},
      clearAbort: () => {},
      setCidWatchActive: () => {},
      invalidateConvCache: () => {},
      isTempSession: () => false,
    };
    const watchPool = {
      db: watchIso.db,
      getSlotRuntime: () => watchRuntime,
      getSlotContext: () => ({ slotId: "slot-w1", runtime: watchRuntime }),
      registerRequestOwner: () => {},
      clearRequestOwner: () => {},
      registerConversationOwner: () => {},
      assertConversationAccess: () => {},
      canAccessConversation: () => true,
      suspendSlotForLogin: async () => {},
      resumeSlotAfterLogin: async () => {},
    };
    const watchApp = createServerRuntime({
      dbInstance: watchIso.db,
      slotPoolInstance: watchPool,
      nodeType: "master",
      startClusterSync: false,
    });
    const watchServer = http.createServer(watchApp.app);
    await new Promise((resolve) => watchServer.listen(0, "127.0.0.1", resolve));
    const watchBase = `http://127.0.0.1:${watchServer.address().port}`;
    try {
      const loginW = await fetch(`${watchBase}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "watchuser", password: "watchpass1" }),
      });
      const wCookie = loginW.headers.get("set-cookie")?.split(";")[0] || "";
      const startW = await fetch(`${watchBase}/api/gemini/conversations/watchcid01/watch`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: wCookie },
        body: JSON.stringify({}),
      });
      assert.equal(startW.status, 200);
      const startWJson = await startW.json();
      assert.ok(startWJson.watchRequestId, "Watch endpoint MUST return watchRequestId");

      const sseRes = await fetch(`${watchBase}/api/gemini/chat/stream/${encodeURIComponent(startWJson.watchRequestId)}?afterSeq=0`, {
        headers: { Cookie: wCookie },
      });
      assert.equal(sseRes.status, 200);
      const sseText = await sseRes.text();
      assert.deepEqual(await page.evaluate(() => window.__clicks), ["watch_allow"]);
      assert.match(sseText, /event: auto_approved/);
      assert.match(sseText, /event: status/);
      assert.match(sseText, /event: conversation_sync/);
      assert.match(sseText, /Watch 任务接管释放后已自动放行完成/);
      assert.match(sseText, /"autoApprovals":\[/);
      assert.match(sseText, /event: done/);
    } finally {
      watchApp.stopBackgroundTimers?.();
      watchServer.closeAllConnections?.();
      await new Promise((resolve) => watchServer.close(resolve));
      watchIso.cleanup();
    }

    // Scenario G: 5 sequential resolved bridge polling commands (identical long curl command across 5 distinct steps!)
    // MUST ALL auto-approve without falsely tripping the 3-retry stuck-card circuit breaker!
    await page.evaluate(() => {
      window.__clicks = [];
      document.getElementById("thread").innerHTML = "";
      document.querySelector('[contenteditable="true"]').textContent = "";
      const origBtn = document.querySelector('[data-test-id="send-button"]');
      origBtn.addEventListener("click", () => {
        const prompt = (document.querySelector('[contenteditable="true"]').textContent || "").trim();
        if (!prompt.includes("MULTI_POLL_BRIDGE_TEST")) return;
        const mr = document.querySelector("model-response:last-of-type");
        if (!mr) return;
        const cardsSlot = mr.querySelector("#cards-slot");
        const md = mr.querySelector(".markdown");
        cardsSlot.innerHTML = "";
        let stopEl = document.querySelector('button[aria-label="Stop response"]');
        if (!stopEl) {
          stopEl = document.createElement("button");
          stopEl.setAttribute("aria-label", "Stop response");
          stopEl.textContent = "Stop";
          document.body.appendChild(stopEl);
        }
        stopEl.style.display = "inline-block";
        let step = 0;
        const samePollCmd =
          'curl -sS -X POST "https://gemini.vmss.cn/api/bridge/v1/exec" -H "Authorization: Bearer g2g_tmp_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" -H "Content-Type: application/json" -d \'{"action":"shell_exec","args":{"command":"Get-ChildItem"}}\'';
        const mountNext = () => {
          step += 1;
          const card = document.createElement("remy-confirmation-card-v2");
          card.innerHTML =
            '<div class="v2-header"><span class="header-text">Run Command</span></div>' +
            `<div class="detail-container"><div class="detail-body"><pre>${samePollCmd}</pre></div></div>` +
            '<div class="button-group"><div class="secondary-button"><button class="deny">Don\'t allow</button></div><div class="primary-button"><button class="allow">Allow</button></div></div>';
          card.querySelector(".allow").addEventListener("click", (ev) => {
            window.__clicks.push(`poll_${step}`);
            ev.currentTarget.disabled = true;
            card.querySelector(".deny").disabled = true;
            md.innerHTML = `<p>轮询步骤 ${step}/5 执行中…</p>`;
            if (step < 5) {
              // Card resolves and disappears while command runs (~600ms), then next poll step mounts
              setTimeout(() => {
                card.remove();
                setTimeout(mountNext, 550);
              }, 80);
            } else {
              setTimeout(() => {
                card.remove();
                md.innerHTML = "<p>全部 5 次连续本机桥接轮询均已全自动放行完成！</p>";
                stopEl.style.display = "none";
              }, 100);
            }
          });
          cardsSlot.appendChild(card);
        };
        mountNext();
      });
    });

    const resMultiPoll = await streamChatMessage(
      makeRuntime(),
      {
        userId: "u1",
        prompt: "MULTI_POLL_BRIDGE_TEST",
        mode: "chat",
        autoApproval: "standard",
        timeoutMs: 25_000,
        pollIntervalMs: 40,
      },
      () => {}
    );
    assert.deepEqual(
      await page.evaluate(() => window.__clicks),
      ["poll_1", "poll_2", "poll_3", "poll_4", "poll_5"],
      "5 distinct resolved bridge steps with identical command text MUST ALL auto-approve!"
    );
    assert.equal(resMultiPoll.turn.autoApprovals?.length, 5);
    assert.match(resMultiPoll.turn.markdown, /全部 5 次连续本机桥接轮询均已全自动放行完成/);

    // Scenario H: Sidebar "More options for [LOCAL_BRIDGE_INIT]...停止..." button MUST NEVER be mistaken for Stop button!
    await page.evaluate(() => {
      window.__clicks = [];
      document.getElementById("thread").innerHTML = "";
      document.querySelector('[contenteditable="true"]').textContent = "";
      const sidenav = document.createElement("bard-sidenav");
      sidenav.innerHTML =
        '<button id="sidenav-more-opt" aria-label="More options for [LOCAL_BRIDGE_INIT] 立即停止输出与立即停止重试">⋮</button>';
      document.body.prepend(sidenav);
      const origBtn = document.querySelector('[data-test-id="send-button"]');
      origBtn.addEventListener("click", () => {
        const prompt = (document.querySelector('[contenteditable="true"]').textContent || "").trim();
        if (!prompt.includes("SIDENAV_STOP_GUARD_TEST")) return;
        const mr = document.querySelector("model-response:last-of-type");
        if (!mr) return;
        mr.querySelector("#cards-slot").innerHTML = "";
        mr.querySelector(".markdown").innerHTML = "<p>侧边栏含停止字样不应阻塞流式结束！</p>";
      });
    });
    const resSidenav = await streamChatMessage(
      makeRuntime(),
      {
        userId: "u1",
        prompt: "SIDENAV_STOP_GUARD_TEST",
        mode: "chat",
        autoApproval: "standard",
        timeoutMs: 5_000,
        pollIntervalMs: 40,
      },
      () => {}
    );
    assert.match(resSidenav.turn.markdown, /侧边栏含停止字样不应阻塞流式结束/);

    // Scenario I: Task mode outer queue timeout MUST exceed DEFAULT_TASK_TIMEOUT_MS (600s) so active extended tasks aren't killed at 600s!
    let observedOuterQueueTimeout = 0;
    const baseRt = makeRuntime();
    const taskTimeoutRt = {
      ...baseRt,
      enqueue: async (fn, opts) => {
        observedOuterQueueTimeout = Number(opts?.timeoutMs || 0);
        return fn();
      },
    };
    await page.evaluate(() => {
      document.getElementById("thread").innerHTML = "";
      document.querySelector('[contenteditable="true"]').textContent = "";
    });
    const resOuterTo = await streamChatMessage(
      taskTimeoutRt,
      {
        userId: "u1",
        prompt: "SIDENAV_STOP_GUARD_TEST",
        mode: "task",
        autoApproval: "standard",
        pollIntervalMs: 40,
      },
      () => {}
    );
    assert.ok(
      observedOuterQueueTimeout >= 60 * 60_000,
      `Task mode outer queue timeout must allow full extended active task lifetime (>=60m), got ${observedOuterQueueTimeout}`
    );
    assert.match(resOuterTo.turn.markdown, /侧边栏含停止字样不应阻塞流式结束/);

    // Scenario J: Chat mode with hasActiveLocalBridge=true MUST also grant extended outer queue timeout (>=60m)
    observedOuterQueueTimeout = 0;
    await page.evaluate(() => {
      document.getElementById("thread").innerHTML = "";
      document.querySelector('[contenteditable="true"]').textContent = "";
    });
    await streamChatMessage(
      taskTimeoutRt,
      {
        userId: "u1",
        prompt: "SIDENAV_STOP_GUARD_TEST",
        mode: "chat",
        hasActiveLocalBridge: true,
        autoApproval: "standard",
        pollIntervalMs: 40,
      },
      () => {}
    );
    assert.ok(
      observedOuterQueueTimeout >= 60 * 60_000,
      `Chat mode with active local bridge must allow extended outer queue timeout (>=60m), got ${observedOuterQueueTimeout}`
    );
  } finally {
    await browser.close();
  }
});

test("runPageStreamingLoop settles cleanly on manual awaitingConfirmation while isGenerating=true without ReferenceError: diff is not defined", async () => {
  const emitted = [];
  const emitter = {
    getCid: () => "cid-manual-confirm",
    setCid: () => {},
    getTriplet: () => ({ userId: "u1", cid: "cid-manual-confirm", requestId: "req-mc-1" }),
    emitEvent: (ev, data) => emitted.push({ ev, data }),
  };
  const activeRecord = { turnIndex: 1, latestTurn: null };
  const fakePage = { isClosed: () => false };
  const fakeRuntime = { slotId: "slot-1", bindCidPage: () => {} };

  const res = await runPageStreamingLoop({
    runtime: fakeRuntime,
    page: fakePage,
    tripletEmitter: emitter,
    controller: new AbortController(),
    tracker: new TurnDeltaTracker(),
    activeRecord,
    wakeup: {
      wait: (ms) => new Promise((r) => setTimeout(r, ms)),
      getMutationCount: () => 0,
    },
    pollIntervalMs: 20,
    timeoutMs: 3000,
    stableTicksRequired: 2,
    autoApproval: "off",
    readSnapshot: async () => ({
      found: true,
      turnIndex: 1,
      cid: "cid-manual-confirm",
      isGenerating: true,
      awaitingConfirmation: true,
      rawTurn: {
        role: "model",
        markdown: "等待你确认外部邮件发送操作。",
        actionConfirmation: {
          status: "pending",
          title: "Send Email",
          summary: "Send email to external recipient",
          allowLabel: "Allow",
        },
      },
    }),
  });

  assert.equal(res.stopped, false);
  assert.equal(res.turn.actionConfirmation?.status, "pending");
  assert.ok(emitted.some((e) => e.ev === "action_confirmation"));
});

test("tryAutoApprovePendingCardOnPage stamps cooldown AFTER click+settle completes so slow clicks never double-click", async () => {
  let clickCount = 0;
  const fakePage = {
    isClosed: () => false,
    evaluate: async (fn, arg) => {
      if (arg && typeof arg === "object" && arg.clickTag) {
        return { ok: true, clickedLabel: "Allow" };
      }
      return undefined;
    },
    locator: () => ({
      first: () => ({
        click: async () => {
          clickCount += 1;
          await new Promise((r) => setTimeout(r, 180));
        },
      }),
    }),
  };
  const state = createAutoApprovalLoopState();
  const rawTurn = {
    role: "model",
    actionConfirmation: {
      status: "pending",
      title: "Run Command",
      command: "echo slow-click-check",
      allowLabel: "Allow",
    },
  };

  const keepAlive = setInterval(() => {}, 50);
  try {
    const r1 = await tryAutoApprovePendingCardOnPage({
      page: fakePage,
      rawTurn,
      turnIndex: 0,
      autoApproval: "standard",
      state,
      cooldownMs: 260,
      postClickSettleMs: 120,
    });
    assert.equal(r1.acted, true);
    assert.equal(clickCount, 1);

    // Wait 140ms after r1 returned: total since BEFORE click is 180+120+140=440ms (> 260ms),
    // but elapsed AFTER click+settle is only 140ms (< 260ms) -> MUST stay in cooldown and NOT double-click!
    await new Promise((r) => setTimeout(r, 140));
    const r2 = await tryAutoApprovePendingCardOnPage({
      page: fakePage,
      rawTurn,
      turnIndex: 0,
      autoApproval: "standard",
      state,
      cooldownMs: 260,
      postClickSettleMs: 120,
    });
    assert.equal(r2.acted, false);
    assert.equal(r2.cooldown, true);
    assert.equal(clickCount, 1, "Must NOT double-click before full post-click cooldown elapses");
  } finally {
    clearInterval(keepAlive);
  }
});

test("x11ClickElementOnPage rejects obscured targets so tryAutoApprovePendingCardOnPage falls back cleanly in 1 record", async () => {
  let locatorClicks = 0;
  let evalCalls = 0;
  const fakePage = {
    isClosed: () => false,
    bringToFront: async () => {},
    evaluate: async (_fn, arg) => {
      evalCalls += 1;
      if (arg && typeof arg === "object" && arg.clickTag) {
        return { ok: true, clickedLabel: "Allow" };
      }
      if (arg && typeof arg === "object" && arg.checkHit) {
        // Simulate target button obscured by floating composer / overlay
        return { x: 400, y: 690, vx: 400, vy: 603, inViewport: true, hitMatches: false, text: "Allow" };
      }
      return undefined;
    },
    locator: () => ({
      first: () => ({
        click: async () => {
          locatorClicks += 1;
        },
      }),
    }),
  };

  // Direct check: x11ClickElementOnPage refuses to click obscured target
  const keepAlive = setInterval(() => {}, 50);
  try {
    const x11Res = await x11ClickElementOnPage(fakePage, {
      display: ":77",
      selector: '[data-gem-auto-allow-target="test"]',
      verifyDelivery: true,
    });
    assert.equal(x11Res, false, "x11ClickElementOnPage must return false when elementFromPoint does not match target");

    // End-to-end check: tryAutoApprovePendingCardOnPage falls back to Playwright locator in the same attempt (exact 1 record!)
    const state = createAutoApprovalLoopState();
    const rawTurn = {
      role: "model",
      actionConfirmation: {
        status: "pending",
        title: "Run Command",
        command: "curl -sS https://gemini.vmss.cn/api/bridge/v1/exec",
        allowLabel: "Allow",
      },
    };
    const res = await tryAutoApprovePendingCardOnPage({
      page: fakePage,
      runtime: { nativeX11Display: ":77" },
      rawTurn,
      turnIndex: 0,
      autoApproval: "standard",
      hasActiveLocalBridge: true,
      state,
      cooldownMs: 3600,
      postClickSettleMs: 10,
    });
    assert.equal(res.acted, true);
    assert.equal(locatorClicks, 1, "Fallback locator click must execute exactly once when X11 click cannot hit");
    assert.equal(state.totalCount, 1);
    assert.equal(state.records.length, 1);
    assert.ok(evalCalls >= 3);
  } finally {
    clearInterval(keepAlive);
  }
});

test("tryAutoApprovePendingCardOnPage never falls back to locator/DOM click after AbortSignal fires during x11ClickElementOnPage", async () => {
  const controller = new AbortController();
  let locatorClicks = 0;
  let domClicks = 0;
  const fakePage = {
    isClosed: () => false,
    bringToFront: async () => {},
    evaluate: async (_fn, arg) => {
      if (arg && typeof arg === "object" && arg.clickTag) {
        return { ok: true, clickedLabel: "Allow" };
      }
      // Distinguish fallback DOM click evaluate (returns boolean) from finally cleanup evaluate (returns undefined)
      if (typeof arg === "string" && String(_fn).includes("el.click()")) {
        domClicks += 1;
        return true;
      }
      return undefined;
    },
    locator: () => ({
      first: () => ({
        click: async () => {
          locatorClicks += 1;
        },
      }),
    }),
  };
  const fakeRuntime = {
    nativeX11Display: ":77",
    withX11InputLock: async () => {
      controller.abort("USER_STOP");
      const err = new Error("USER_STOP");
      err.name = "AbortError";
      throw err;
    },
  };
  const state = createAutoApprovalLoopState();
  const res = await tryAutoApprovePendingCardOnPage({
    page: fakePage,
    runtime: fakeRuntime,
    rawTurn: {
      role: "model",
      actionConfirmation: {
        status: "pending",
        title: "Run Command",
        command: "echo must-not-run-after-stop",
        allowLabel: "Allow",
      },
    },
    turnIndex: 0,
    autoApproval: "standard",
    state,
    signal: controller.signal,
    postClickSettleMs: 10,
  });
  assert.equal(res.acted, false);
  assert.equal(res.aborted, true);
  assert.equal(locatorClicks, 0, "MUST NOT fall back to Playwright locator.click() after user Stop abort");
  assert.equal(domClicks, 0, "MUST NOT fall back to DOM el.click() after user Stop abort");
  assert.equal(state.totalCount, 0);
  assert.equal(state.records.length, 0);
});

test("x11ClickElementOnPage requests center hit-target and skips clicking when tab is hidden", async () => {
  let sawUseCenter = false;
  const fakeHiddenPage = {
    isClosed: () => false,
    bringToFront: async () => {},
    evaluate: async (_fn, arg) => {
      if (arg && typeof arg === "object" && arg.checkHit) {
        sawUseCenter = Boolean(arg.useCenter);
        // Simulate hidden background tab where queryScreenPoint returns null
        return null;
      }
      return undefined;
    },
  };
  const keepAlive = setInterval(() => {}, 50);
  try {
    const clicked = await x11ClickElementOnPage(fakeHiddenPage, {
      display: ":77",
      selector: '[data-gem-auto-allow-target="hidden"]',
      verifyDelivery: true,
    });
    assert.equal(clicked, false);
    assert.equal(sawUseCenter, true, "x11ClickElementOnPage must query true element center (useCenter=true)");
  } finally {
    clearInterval(keepAlive);
  }
});

test("POST /api/gemini/chat/stream preserves initial-turn autoApprovals across <local_bridge_call> continuation turns", async () => {
  const { db, cleanup } = createIsolatedDb();
  const now = new Date().toISOString();
  db.prepare("INSERT INTO gemini_slots(id, name, description, enabled, proxy_override, profile_dir, created_at, updated_at) VALUES (?, ?, '', 1, '', '/tmp/s1', ?, ?)")
    .run("slot-1", "Slot-1", now, now);
  db.prepare("INSERT INTO users(id, username, password_hash, role, enabled, slot_id, created_at, updated_at) VALUES (?, ?, ?, 'user', 1, 'slot-1', ?, ?)")
    .run("u-bridge-aa", "bridgeaa", hashPassword("secret123"), now, now);

  let streamCall = 0;
  const fakeRuntime = {
    slotId: "slot-1",
    ensureReady: async () => {},
    registerAbort: () => {},
    clearAbort: () => {},
    isTempSession: () => false,
  };
  const fakePool = {
    db,
    getSlotRuntime: () => fakeRuntime,
    getSlotContext: () => ({ slotId: "slot-1", runtime: fakeRuntime }),
    registerRequestOwner: () => {},
    clearRequestOwner: () => {},
    registerConversationOwner: () => {},
    assertConversationAccess: () => {},
    canAccessConversation: () => true,
    suspendSlotForLogin: async () => {},
    resumeSlotAfterLogin: async () => {},
  };
  const fakeBridgeStore = {
    verifyAccessToken: () => ({
      ok: true,
      host: {
        hostId: "host_test_1",
        ownerUserId: "u-bridge-aa",
        deviceName: "WIN-DEV",
        permissionMode: "workspace_standard",
        workspaceDir: "D:\\work",
      },
      token: { tokenId: "tok_test_1", tokenType: "tmp" },
      effectivePermissionMode: "workspace_standard",
      effectiveWorkspaceDir: "D:\\work",
    }),
    recordAuditLog: () => {},
  };
  const fakeBridgeGateway = {
    dispatchCall: async () => ({
      call_id: "step_1",
      status: "ok",
      exit_code: 0,
      duration_ms: 12,
      truncated: false,
      output: JSON.stringify({ pong: true }),
      stderr: "",
      reason: "",
    }),
  };

  const runtimeApp = createServerRuntime({
    dbInstance: db,
    slotPoolInstance: fakePool,
    nodeType: "master",
    startClusterSync: false,
    workspaceRouterOverrides: {
      bridgeStore: fakeBridgeStore,
      bridgeGateway: fakeBridgeGateway,
      chatActionsMod: {
        streamChatMessage: async (_rt, _opts, emit) => {
          streamCall += 1;
          if (streamCall === 1) {
            const rec1 = {
              id: "aa_1_1001",
              index: 1,
              targetType: "action_confirmation",
              category: "localBridge",
              title: "Run Command",
              actionLabel: "Allow",
              timestamp: 1001,
            };
            emit("auto_approved", { ...rec1, totalCount: 1, autoApprovals: [rec1], turnIndex: 1 });
            const turn1 = {
              role: "model",
              markdown: '<local_bridge_call>{"token":"g2g_tmp_test123","session":"br_sess_1","call_id":"step_1","action":"ping","args":{}}</local_bridge_call>',
              autoApprovals: [rec1],
            };
            emit("done", { cid: "convbridge1", turn: turn1 });
            return { ok: true, cid: "convbridge1", turn: turn1 };
          }
          const turn2 = {
            role: "model",
            markdown: "已连接到本机 WIN-DEV。",
          };
          emit("done", { cid: "convbridge1", turn: turn2 });
          return { ok: true, cid: "convbridge1", turn: turn2 };
        },
      },
    },
  });

  const server = http.createServer(runtimeApp.app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "bridgeaa", password: "secret123" }),
    });
    const cookie = loginRes.headers.get("set-cookie")?.split(";")[0] || "";
    const streamRes = await fetch(`${baseUrl}/api/gemini/chat/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ prompt: "connect bridge", mode: "task" }),
    });
    assert.equal(streamRes.status, 200);
    const sseText = await streamRes.text();
    const doneMatch = sseText.match(/event: done\ndata: (.+)\n/);
    assert.ok(doneMatch, "Expected final done SSE event");
    const doneData = JSON.parse(doneMatch[1]);
    assert.equal(streamCall, 2, "Should have executed follow-up turn after <local_bridge_call>");
    assert.match(doneData.turn?.markdown || "", /已连接到本机 WIN-DEV/);
    assert.equal(
      doneData.turn?.autoApprovals?.length,
      1,
      "Initial turn autoApprovals MUST be preserved on final done.turn after <local_bridge_call> continuation"
    );
    assert.equal(doneData.turn.autoApprovals[0].id, "aa_1_1001");
  } finally {
    runtimeApp.stopBackgroundTimers?.();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    cleanup();
  }
});
