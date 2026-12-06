import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const logic = require("../ui/form-logic.js");

const SAMPLE_JSON = JSON.stringify({
  serverUrl: "http://127.0.0.1:19001",
  hostId: "host_mock_1",
  hostSecret: "mock_secret_only_for_unit_test",
  hostSecretSalt: "0123456789abcdef0123456789abcdef",
  deviceName: "Mock-PC-From-JSON",
  workspaceDir: "C:\\Temp\\MockFromJson",
  permissionMode: "read_only",
});

test("paste then save directly parses and uses imported fields", () => {
  const tracker = logic.createImportEditTracker();
  const emptyForm = {
    serverUrl: "",
    hostId: "",
    hostSecret: "",
    hostSecretSalt: "",
    deviceName: "Default-PC",
    workspaceDir: "C:\\Users\\demo",
    permMode: "workspace_standard",
    transportMode: "http_poll",
  };
  tracker.markImportInput(SAMPLE_JSON);
  const res = tracker.resolveForSave(SAMPLE_JSON, emptyForm);
  assert.equal(res.ok, true);
  assert.equal(res.appliedUnparsed, true);
  assert.equal(res.values.serverUrl, "http://127.0.0.1:19001");
  assert.equal(res.values.hostId, "host_mock_1");
  assert.equal(res.values.hostSecret, "mock_secret_only_for_unit_test");
  assert.equal(res.values.deviceName, "Mock-PC-From-JSON");
  assert.equal(res.values.workspaceDir, "C:\\Temp\\MockFromJson");
  assert.equal(res.values.permMode, "read_only");
});

test("import JSON then manually edit fields keeps user edits on Save (never overwritten!)", () => {
  const tracker = logic.createImportEditTracker();
  const initialForm = {
    serverUrl: "",
    hostId: "",
    hostSecret: "",
    hostSecretSalt: "",
    deviceName: "Default-PC",
    workspaceDir: "C:\\Users\\demo",
    permMode: "workspace_standard",
    transportMode: "http_poll",
  };

  // Step 1: User pastes / clicks "解析填充"
  const applied = tracker.applyImportNow(SAMPLE_JSON, initialForm);
  assert.equal(applied.ok, true);
  let form = applied.nextValues;
  assert.equal(form.deviceName, "Mock-PC-From-JSON");

  // Step 2: User manually edits deviceName, workspaceDir, and permMode while SAMPLE_JSON remains in textarea!
  form = {
    ...form,
    deviceName: "Manually-Edited-PC",
    workspaceDir: "D:\\Custom\\EditedWorkspace",
    permMode: "workspace_standard",
  };
  tracker.markFieldEdited("deviceName");
  tracker.markFieldEdited("workspaceDir");
  tracker.markFieldEdited("permMode");

  // Step 3: User clicks Save -> MUST preserve ALL manual edits!
  const resolved = tracker.resolveForSave(SAMPLE_JSON, form);
  assert.equal(resolved.ok, true);
  assert.equal(resolved.appliedUnparsed, false);
  assert.equal(resolved.values.deviceName, "Manually-Edited-PC");
  assert.equal(resolved.values.workspaceDir, "D:\\Custom\\EditedWorkspace");
  assert.equal(resolved.values.permMode, "workspace_standard");
  assert.equal(resolved.values.hostId, "host_mock_1");
  assert.equal(resolved.values.hostSecret, "mock_secret_only_for_unit_test");
});

test("manual edit BEFORE new JSON paste then manual edit on another field obeys last-edit-wins per field", () => {
  const tracker = logic.createImportEditTracker();
  let form = {
    serverUrl: "http://127.0.0.1:19000",
    hostId: "old_host",
    hostSecret: "",
    hostSecretSalt: "",
    deviceName: "Old-PC",
    workspaceDir: "C:\\Old",
    permMode: "workspace_standard",
    transportMode: "http_poll",
  };

  // Manual edit #1
  form.deviceName = "Before-Paste-PC";
  tracker.markFieldEdited("deviceName");

  // New JSON entered in import box (NOT yet clicked "解析填充")
  tracker.markImportInput(SAMPLE_JSON);

  // Manual edit #2 AFTER typing in import box -> workspaceDir edited latest!
  form.workspaceDir = "D:\\Latest-Workspace";
  tracker.markFieldEdited("workspaceDir");

  // Save directly: deviceName gets newer JSON value, workspaceDir keeps even-newer manual edit!
  const resolved = tracker.resolveForSave(SAMPLE_JSON, form);
  assert.equal(resolved.ok, true);
  assert.equal(resolved.appliedUnparsed, true);
  assert.equal(resolved.values.deviceName, "Mock-PC-From-JSON");
  assert.equal(resolved.values.workspaceDir, "D:\\Latest-Workspace");
  assert.equal(resolved.values.hostId, "host_mock_1");
});

test("server switch notice triggers strictly when origin changes", () => {
  const same = logic.computeServerSwitchNotice({
    currentServerInput: "http://127.0.0.1:19001/#/bridge",
    boundServerOrigin: "http://127.0.0.1:19001",
    hasStoredSecret: true,
    newSecretInput: "",
  });
  assert.equal(same, "");

  const switchedNoNewSecret = logic.computeServerSwitchNotice({
    currentServerInput: "http://127.0.0.1:19002",
    boundServerOrigin: "http://127.0.0.1:19001",
    hasStoredSecret: true,
    newSecretInput: "",
  });
  assert.match(switchedNoNewSecret, /自动清空旧服务器的主机凭据/);

  const switchedWithNewSecret = logic.computeServerSwitchNotice({
    currentServerInput: "http://127.0.0.1:19002",
    boundServerOrigin: "http://127.0.0.1:19001",
    hasStoredSecret: true,
    newSecretInput: "new_secret_for_b",
  });
  assert.match(switchedWithNewSecret, /使用下方新填写的凭据重新绑定/);
});

test("Group1-#5: concurrent edits during slow save (deviceName, workspaceDir picker, importJson, hostSecret) are preserved & stay dirty", () => {
  const tracker = logic.createImportEditTracker();
  assert.equal(typeof tracker.currentVersion, "function", "tracker must expose currentVersion()");
  assert.equal(typeof logic.mergeSavedSnapshotWithConcurrentEdits, "function", "must expose mergeSavedSnapshotWithConcurrentEdits");

  // User had typed deviceName = "A" and clicks Save
  tracker.markFieldEdited("deviceName");
  const saveStartVer = tracker.currentVersion();

  // While slow IPC is in flight, user edits deviceName -> "B", picks new workspaceDir, pastes into importJson, types new hostSecret
  tracker.markFieldEdited("deviceName");
  tracker.markFieldEdited("workspaceDir");
  tracker.markImportInput('{"hostId":"host_new_during_save"}');
  tracker.markFieldEdited("hostSecret");

  const liveForm = {
    serverUrl: "http://127.0.0.1:19001",
    hostId: "host_old",
    hostSecret: "new_secret_typed_mid_save",
    hostSecretSalt: "",
    deviceName: "B",
    workspaceDir: "D:\\PickedDuringSave",
    permMode: "workspace_standard",
    transportMode: "http_poll",
    importJson: '{"hostId":"host_new_during_save"}',
  };
  const savedSnapConfig = {
    server_url: "http://127.0.0.1:19001",
    host_id: "host_old",
    device_name: "A",
    workspace_dir: "D:\\OldWorkspace",
    permission_mode: "read_only",
    transport_mode: "http_poll",
  };

  const merged = logic.mergeSavedSnapshotWithConcurrentEdits({
    saveStartVersion: saveStartVer,
    tracker,
    liveForm,
    savedConfig: savedSnapConfig,
  });

  assert.equal(merged.hasConcurrentEdits, true);
  assert.equal(merged.nextValues.deviceName, "B", "stale response MUST NOT overwrite deviceName B back to A");
  assert.equal(merged.nextValues.workspaceDir, "D:\\PickedDuringSave", "picked workspaceDir MUST be preserved");
  assert.equal(merged.nextValues.hostSecret, "new_secret_typed_mid_save", "typed secret during save MUST be preserved");
  assert.equal(merged.nextValues.importJson, '{"hostId":"host_new_during_save"}', "import box edited during save MUST NOT be cleared");
  assert.equal(merged.nextValues.permMode, "read_only", "untouched fields safely hydrate from saved snapshot");

  // Case 2: Pasting & auto-applying new JSON during slow save preserves BOTH importJson AND imported fields
  const trackerPaste = logic.createImportEditTracker();
  const verBeforePaste = trackerPaste.currentVersion();
  const pastedRaw = JSON.stringify({ serverUrl: "http://127.0.0.1:19999", hostId: "host_pasted", deviceName: "PastedPC" });
  const pastedRes = trackerPaste.applyImportNow(pastedRaw, { ...liveForm, serverUrl: "http://127.0.0.1:19001" });
  assert.equal(pastedRes.ok, true);
  const mergedAfterPaste = logic.mergeSavedSnapshotWithConcurrentEdits({
    saveStartVersion: verBeforePaste,
    tracker: trackerPaste,
    liveForm: { ...pastedRes.nextValues, importJson: pastedRaw },
    savedConfig: savedSnapConfig,
  });
  assert.equal(mergedAfterPaste.hasConcurrentEdits, true);
  assert.equal(mergedAfterPaste.nextValues.hostId, "host_pasted");
  assert.equal(mergedAfterPaste.nextValues.deviceName, "PastedPC");
  assert.equal(mergedAfterPaste.nextValues.importJson, pastedRaw);

  // Control case: no concurrent edits during save -> clears secrets/import box cleanly and hydrates snapshot
  const tracker2 = logic.createImportEditTracker();
  const ver2 = tracker2.currentVersion();
  const cleanMerged = logic.mergeSavedSnapshotWithConcurrentEdits({
    saveStartVersion: ver2,
    tracker: tracker2,
    liveForm,
    savedConfig: savedSnapConfig,
  });
  assert.equal(cleanMerged.hasConcurrentEdits, false);
  assert.equal(cleanMerged.nextValues.deviceName, "A");
  assert.equal(cleanMerged.nextValues.hostSecret, "");
  assert.equal(cleanMerged.nextValues.importJson, "");
});
