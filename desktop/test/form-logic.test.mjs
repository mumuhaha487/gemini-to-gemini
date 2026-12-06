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
