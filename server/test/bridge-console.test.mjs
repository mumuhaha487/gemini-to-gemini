import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import net from "node:net";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import { ensureBridgeAndMigrationSchema } from "../src/db.mjs";
import {
  clampStrictestPermission,
  createBridgeStore,
  sanitizeUploadFilename,
  validateBridgePath,
} from "../src/bridge-store.mjs";
import { createBridgeGateway } from "../src/bridge-gateway.mjs";
import { createBridgeRouter } from "../src/bridge-routes.mjs";
import { renderLocalBridgeInitPrompt } from "../src/bridge-protocol.mjs";
import { renderBridgeConsoleHtml } from "../src/bridge-console-page.mjs";

// Valid 1x1 red PNG binary (67 bytes) for real browser <img> decoding tests
const VALID_1X1_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
  "base64"
);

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
        close: () =>
          new Promise((r) => {
            server.closeAllConnections?.();
            server.close(r);
          }),
      });
    });
  });
}

function guessMime(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  if (ext === ".txt" || ext === ".md") return "text/plain; charset=utf-8";
  return "application/octet-stream";
}

/**
 * Starts a realistic simulated local EXE worker backed by a real temp directory on disk,
 * implementing `ping`, `fs_list_detail`, `fs_read`, `set_workspace`, `shell_exec` (with persistent cwd),
 * `file_download_stream` (zero-disk streaming push), and `file_upload_stream` (zero-disk streaming pull + complete),
 * INCLUDING local EXE permission ceiling clamping!
 */
function startSimulatedExeWorker({
  baseUrl,
  hostId,
  hostSecret,
  localPermissionCeiling = "full_unrestricted",
  onDispatch = null,
  onUploadPullHeaders = null,
}) {
  let stopped = false;
  let ceiling = localPermissionCeiling;
  let uploadPullMethod = "GET";
  const rank = (m) => (m === "read_only" ? 0 : m === "workspace_standard" ? 1 : 2);
  const clampPerm = (incoming) => (rank(ceiling) <= rank(incoming) ? ceiling : incoming);

  const resolveLocal = (rawPath, ws, root, perm) => {
    const check = validateBridgePath({ rawPath, cwd: ws, sandboxRoot: root, permissionMode: perm });
    if (!check.ok) return check;
    const base = ws || root;
    const target = !rawPath || rawPath === "." ? path.resolve(base) : path.resolve(base, rawPath);
    return { ok: true, target };
  };

  const loop = (async () => {
    while (!stopped) {
      let resp;
      try {
        resp = await fetch(`${baseUrl}/api/bridge/poll`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Bridge-Host-Id": hostId,
            "X-Bridge-Host-Secret": hostSecret,
          },
          body: JSON.stringify({ hold_ms: 400, max: 4 }),
        });
      } catch {
        break;
      }
      if (!resp.ok) break;
      const body = await resp.json();
      for (const call of body.calls || []) {
        onDispatch?.(call);
        const effPerm = clampPerm(call.permission_mode || "workspace_standard");
        const effWs = call.workspace_dir || call.workspace_root || "";
        const root = call.workspace_root || effWs;

        if (call.action === "file_download_stream") {
          const sid = call.args?.stream_id;
          const resPath = resolveLocal(call.args?.path || "", effWs, root, effPerm);
          if (!resPath.ok) {
            await fetch(`${baseUrl}/api/bridge/internal/stream-download/${sid}`, {
              method: "POST",
              headers: {
                "X-Bridge-Host-Id": hostId,
                "X-Bridge-Host-Secret": hostSecret,
                "X-Bridge-Stream-Status": "403",
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ reason: resPath.reason, error: resPath.error }),
            });
            continue;
          }
          if (!fs.existsSync(resPath.target) || !fs.statSync(resPath.target).isFile()) {
            await fetch(`${baseUrl}/api/bridge/internal/stream-download/${sid}`, {
              method: "POST",
              headers: {
                "X-Bridge-Host-Id": hostId,
                "X-Bridge-Host-Secret": hostSecret,
                "X-Bridge-Stream-Status": "404",
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ reason: "path_not_found", error: "文件不存在" }),
            });
            continue;
          }
          const data = fs.readFileSync(resPath.target);
          await fetch(`${baseUrl}/api/bridge/internal/stream-download/${sid}`, {
            method: "POST",
            headers: {
              "X-Bridge-Host-Id": hostId,
              "X-Bridge-Host-Secret": hostSecret,
              "X-Bridge-File-Name": encodeURIComponent(path.basename(resPath.target)),
              "X-Bridge-File-Size": String(data.length),
              "X-Bridge-Content-Type": guessMime(resPath.target),
              "Content-Type": "application/octet-stream",
            },
            body: data,
          });
          continue;
        }

        if (call.action === "file_upload_stream") {
          const sid = call.args?.stream_id;
          const postComplete = (payload) =>
            fetch(`${baseUrl}/api/bridge/internal/stream-upload/${sid}/complete`, {
              method: "POST",
              headers: {
                "X-Bridge-Host-Id": hostId,
                "X-Bridge-Host-Secret": hostSecret,
                "Content-Type": "application/json",
              },
              body: JSON.stringify(payload),
            });
          if (effPerm === "read_only") {
            await postComplete({ status: "denied", reason: "read_only_mode_denied", error: "本机只读模式拒签" });
            continue;
          }
          const nameCheck = sanitizeUploadFilename(call.args?.filename || "");
          if (!nameCheck.ok) {
            await postComplete({ status: "denied", reason: nameCheck.reason, error: nameCheck.error });
            continue;
          }
          const dirRes = resolveLocal(call.args?.dir || ".", effWs, root, effPerm);
          if (!dirRes.ok) {
            await postComplete({ status: "denied", reason: dirRes.reason, error: dirRes.error });
            continue;
          }
          const finalTarget = path.join(dirRes.target, nameCheck.filename);
          try {
            const pullResp = await fetch(`${baseUrl}/api/bridge/internal/stream-upload/${sid}`, {
              method: uploadPullMethod,
              headers: {
                "X-Bridge-Host-Id": hostId,
                "X-Bridge-Host-Secret": hostSecret,
              },
            });
            onUploadPullHeaders?.({
              method: uploadPullMethod,
              status: pullResp.status,
              acceptRanges: pullResp.headers.get("accept-ranges"),
              contentLength: pullResp.headers.get("content-length"),
            });
            if (!pullResp.ok) {
              await postComplete({ status: "error", reason: "stream_pull_failed", error: `HTTP ${pullResp.status}` });
              continue;
            }
            const bytes = Buffer.from(await pullResp.arrayBuffer());
            fs.mkdirSync(path.dirname(finalTarget), { recursive: true });
            fs.writeFileSync(finalTarget, bytes);
            await postComplete({ status: "ok", path: finalTarget, filename: nameCheck.filename, bytes: bytes.length });
          } catch (err) {
            await postComplete({ status: "error", reason: "stream_read_failed", error: String(err?.message || err) }).catch(() => {});
          }
          continue;
        }

        // Standard JSON actions
        let result = {
          dispatch_id: call.dispatch_id,
          call_id: call.call_id,
          status: "ok",
          exit_code: 0,
          duration_ms: 5,
          truncated: false,
          output: "",
          stderr: "",
          reason: "",
        };

        if (effPerm === "read_only" && !["ping", "fs_list", "fs_list_detail", "fs_read", "set_workspace"].includes(call.action)) {
          result.status = "denied";
          result.exit_code = null;
          result.reason = "read_only_mode_denied";
          result.stderr = "本机只读模式拒签";
        } else if (call.action === "ping") {
          result.output = JSON.stringify({ pong: true, workspace_dir: effWs, permission_mode: effPerm });
          result.cwd = effWs;
        } else if (call.action === "fs_list_detail") {
          const dirRes = resolveLocal(call.args?.path || ".", effWs, root, effPerm);
          if (!dirRes.ok) {
            result.status = "denied";
            result.reason = dirRes.reason;
            result.stderr = dirRes.error;
          } else {
            const entries = fs.readdirSync(dirRes.target, { withFileTypes: true }).map((d) => {
              const st = fs.statSync(path.join(dirRes.target, d.name));
              return { name: d.name, is_dir: d.isDirectory(), size: d.isDirectory() ? 0 : st.size, mtime_ms: Math.round(st.mtimeMs) };
            });
            entries.sort((a, b) => Number(b.is_dir) - Number(a.is_dir) || a.name.localeCompare(b.name));
            const parentCand = path.dirname(dirRes.target);
            const parentAllowed =
              parentCand !== dirRes.target &&
              validateBridgePath({ rawPath: parentCand, cwd: effWs, sandboxRoot: root, permissionMode: effPerm }).ok
                ? parentCand
                : "";
            result.output = JSON.stringify({
              cwd: dirRes.target,
              parent: parentAllowed,
              sandbox_root: root,
              permission_mode: effPerm,
              truncated_entries: false,
              entries,
            });
            result.cwd = dirRes.target;
          }
        } else if (call.action === "fs_read") {
          const fRes = resolveLocal(call.args?.path || "", effWs, root, effPerm);
          if (!fRes.ok) {
            result.status = "denied";
            result.reason = fRes.reason;
            result.stderr = fRes.error;
          } else if (!fs.existsSync(fRes.target)) {
            result.status = "error";
            result.exit_code = 1;
            result.stderr = "文件不存在";
          } else {
            result.output = fs.readFileSync(fRes.target, "utf8");
          }
        } else if (call.action === "shell_exec") {
          const cmd = String(call.args?.command || "").trim();
          const shell = String(call.args?.shell || "powershell");
          const curDir = call.args?.cwd ? path.resolve(effWs, call.args.cwd) : path.resolve(effWs);
          const cdMatch = cmd.match(/^cd\s+(.+)$/i);
          if (cdMatch) {
            const rawNext = cdMatch[1].trim().replace(/^["']|["']$/g, "");
            const nextDir = path.resolve(curDir, rawNext);
            const allowed = validateBridgePath({ rawPath: nextDir, cwd: effWs, sandboxRoot: root, permissionMode: effPerm });
            result.cwd = allowed.ok && fs.existsSync(nextDir) ? nextDir : curDir;
            result.output = `[${shell}] changed cwd -> ${result.cwd}`;
          } else {
            result.cwd = curDir;
            result.output = `[${shell}@${path.basename(curDir)}] ${cmd}`;
          }
        }

        await fetch(`${baseUrl}/api/bridge/result`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Bridge-Host-Id": hostId,
            "X-Bridge-Host-Secret": hostSecret,
          },
          body: JSON.stringify(result),
        });
      }
    }
  })();

  return {
    setLocalCeiling(next) {
      ceiling = next;
    },
    setUploadPullMethod(method) {
      uploadPullMethod = method;
    },
    async stop() {
      stopped = true;
      await loop.catch(() => {});
    },
  };
}

test("server-side validateBridgePath & sanitizeUploadFilename enforce Windows/POSIX containment cleanly", () => {
  // Windows sandbox checks (work identically on Linux and Windows!)
  assert.equal(
    validateBridgePath({ rawPath: "sub/file.png", cwd: "D:\\work\\app", sandboxRoot: "D:\\work\\app", permissionMode: "workspace_standard" }).ok,
    true
  );
  assert.equal(
    validateBridgePath({ rawPath: "..\\secret.txt", cwd: "D:\\work\\app", sandboxRoot: "D:\\work\\app", permissionMode: "workspace_standard" }).ok,
    false
  );
  assert.equal(
    validateBridgePath({ rawPath: "../secret.txt", cwd: "D:\\work\\app", sandboxRoot: "D:\\work\\app", permissionMode: "workspace_standard" }).ok,
    false
  );
  assert.equal(
    validateBridgePath({ rawPath: "C:\\Windows\\System32\\cmd.exe", cwd: "D:\\work\\app", sandboxRoot: "D:\\work\\app", permissionMode: "workspace_standard" }).ok,
    false
  );
  assert.equal(
    validateBridgePath({ rawPath: "D:relative_drive.txt", cwd: "D:\\work\\app", sandboxRoot: "D:\\work\\app", permissionMode: "workspace_standard" }).ok,
    false
  );
  // >500-char padding bypass, nested quotes differential, and drive-relative cwd MUST all be rejected!
  assert.equal(
    validateBridgePath({
      rawPath: "./".repeat(260) + "../../outside/secret.txt",
      cwd: "D:\\work\\app",
      sandboxRoot: "D:\\work\\app",
      permissionMode: "workspace_standard",
    }).ok,
    false
  );
  assert.equal(
    validateBridgePath({
      rawPath: '""../outside/secret.txt""',
      cwd: "D:\\work\\app",
      sandboxRoot: "D:\\work\\app",
      permissionMode: "workspace_standard",
    }).ok,
    false
  );
  assert.equal(
    validateBridgePath({
      rawPath: ".",
      cwd: "D:relative_cwd",
      sandboxRoot: "D:\\work\\app",
      permissionMode: "workspace_standard",
    }).ok,
    false
  );
  // Permission ceiling clamping: token override can narrow, NEVER escalate above host ceiling
  assert.equal(clampStrictestPermission("read_only", "full_unrestricted"), "read_only");
  assert.equal(clampStrictestPermission("workspace_standard", "full_unrestricted"), "workspace_standard");
  assert.equal(clampStrictestPermission("full_unrestricted", "read_only"), "read_only");
  assert.equal(clampStrictestPermission("full_unrestricted", null), "full_unrestricted");
  // full_unrestricted permits arbitrary paths
  assert.equal(
    validateBridgePath({ rawPath: "C:\\Windows\\System32", cwd: "D:\\work\\app", sandboxRoot: "D:\\work\\app", permissionMode: "full_unrestricted" }).ok,
    true
  );
  // POSIX sandbox checks
  assert.equal(
    validateBridgePath({ rawPath: "../../etc/passwd", cwd: "/tmp/ws", sandboxRoot: "/tmp/ws", permissionMode: "workspace_standard" }).ok,
    false
  );
  assert.equal(
    validateBridgePath({ rawPath: "nested/ok.txt", cwd: "/tmp/ws", sandboxRoot: "/tmp/ws", permissionMode: "workspace_standard" }).ok,
    true
  );
  // Filename sanitization
  assert.equal(sanitizeUploadFilename("报告 2026.png").ok, true);
  assert.equal(sanitizeUploadFilename("../evil.txt").ok, false);
  assert.equal(sanitizeUploadFilename("a\\b.txt").ok, false);
  assert.equal(sanitizeUploadFilename("C:a.txt").ok, false);
  assert.equal(sanitizeUploadFilename("..").ok, false);
  assert.equal(sanitizeUploadFilename("").ok, false);
});

test("GET /bridge-console HTML contains all semantic DOM IDs, valid JS syntax, security headers, and 3-tier [LOCAL_BRIDGE_INIT] prompt", async () => {
  const html = renderBridgeConsoleHtml();
  for (const id of [
    "shell-select",
    "cmd-input",
    "run-btn",
    "terminal-output",
    "exec-state",
    "image-preview",
    "token-input",
    "connect-btn",
    "host-status",
    "host-name",
    "perm-mode",
    "cwd-display",
    "file-list",
    "copy-base64-btn",
    "download-image-btn",
    "upload-dropzone",
    "paste-upload-btn",
  ]) {
    assert.ok(html.includes(`id="${id}"`), `Missing semantic DOM id #${id}`);
  }
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, "Missing inline script");
  assert.doesNotThrow(() => new Function(scriptMatch[1]), "Inline script must parse cleanly");

  // Verify 3-tier priority prompt in [LOCAL_BRIDGE_INIT]
  const initPrompt = renderLocalBridgeInitPrompt({
    serverUrl: "https://bridge.example.test",
    deviceName: "WIN-DEV",
    hostId: "host_1",
    bridgeSessionId: "br_abc",
    bridgeToken: "g2g_tmp_1234567890abcdef12345678",
    permissionMode: "workspace_standard",
    workspaceDir: "D:\\work",
  });
  assert.ok(initPrompt.includes("POST https://bridge.example.test/api/bridge/v1/exec"));
  assert.ok(initPrompt.includes("https://bridge.example.test/bridge-console?token=g2g_tmp_1234567890abcdef12345678"));
  assert.ok(initPrompt.includes("<local_bridge_call>"));
  assert.ok(initPrompt.includes("#shell-select"));
  assert.ok(initPrompt.includes("#image-preview"));

  // Check Master serves 200 with Referrer-Policy: no-referrer, Slave rejects with 400
  const db = createTestDb();
  const store = createBridgeStore(db);
  const masterGw = createBridgeGateway({ bridgeStore: store, nodeType: "master" });
  const slaveGw = createBridgeGateway({ bridgeStore: store, nodeType: "slave" });

  const masterApp = express();
  masterApp.use(createBridgeRouter({ bridgeStore: store, bridgeGateway: masterGw, requireAuth: (_q, _s, n) => n(), nodeType: "master" }));
  const slaveApp = express();
  slaveApp.use(createBridgeRouter({ bridgeStore: store, bridgeGateway: slaveGw, requireAuth: (_q, _s, n) => n(), nodeType: "slave" }));

  const mSrv = await listenApp(masterApp);
  const sSrv = await listenApp(slaveApp);
  try {
    const rMaster = await fetch(`${mSrv.baseUrl}/bridge-console`);
    assert.equal(rMaster.status, 200);
    assert.equal(rMaster.headers.get("referrer-policy"), "no-referrer");
    assert.ok(String(rMaster.headers.get("cache-control")).includes("no-store"));
    assert.ok((await rMaster.text()).includes('id="terminal-output"'));

    const rSlave = await fetch(`${sSrv.baseUrl}/bridge-console`);
    assert.equal(rSlave.status, 400);
  } finally {
    masterGw.dispose();
    slaveGw.dispose();
    await mSrv.close();
    await sSrv.close();
  }
});

test("bridge v1 APIs enforce dual-end permissions, persistent cwd, sandbox traversal defense, and zero-disk streaming download/upload", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "g2g_console_test_"));
  const sandboxDir = path.join(tmpBase, "sandbox");
  const subDir = path.join(sandboxDir, "sub_dir");
  const outsideDir = path.join(tmpBase, "outside");
  fs.mkdirSync(subDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  fs.writeFileSync(path.join(sandboxDir, "readme.txt"), "你好桥接控制台\nline2", "utf8");
  fs.writeFileSync(path.join(subDir, "测试图片.png"), VALID_1X1_PNG);
  fs.writeFileSync(path.join(subDir, "empty.txt"), Buffer.alloc(0));
  fs.writeFileSync(path.join(outsideDir, "secret.txt"), "OUTSIDE_SECRET", "utf8");

  const db = createTestDb();
  const store = createBridgeStore(db);
  const gateway = createBridgeGateway({ bridgeStore: store, nodeType: "master" });

  const bound = store.registerOrBindHost({
    ownerUserId: "u_owner",
    deviceName: "WIN-CONSOLE-01",
    osVersion: "Windows 11",
    workspaceDir: sandboxDir,
    permissionMode: "workspace_standard",
    accessScope: "owner_only",
  });
  const tok = store.createAccessToken({
    hostId: bound.host.hostId,
    ownerUserId: "u_owner",
    tokenType: "tmp",
    ttlMs: 3600_000,
  });

  const app = express();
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

  const dispatchedToExe = [];
  const uploadPullRecords = [];
  const worker = startSimulatedExeWorker({
    baseUrl: srv.baseUrl,
    hostId: bound.host.hostId,
    hostSecret: bound.hostSecret,
    onDispatch: (c) => dispatchedToExe.push(c),
    onUploadPullHeaders: (rec) => uploadPullRecords.push(rec),
  });
  store.touchHostHeartbeat(bound.host.hostId);

  try {
    // 1. GET /api/bridge/v1/status returns online, permission, sandbox, cwd
    const stRes = await fetch(`${srv.baseUrl}/api/bridge/v1/status?token=${encodeURIComponent(tok.plaintextToken)}`);
    assert.equal(stRes.status, 200);
    const stData = await stRes.json();
    assert.equal(stData.ok, true);
    assert.equal(stData.host.online, true);
    assert.equal(stData.host.deviceName, "WIN-CONSOLE-01");
    assert.equal(stData.permissionMode, "workspace_standard");
    assert.equal(stData.cwd, sandboxDir);

    // 2. Server-side path.resolve blocks ../ escape BEFORE reaching EXE!
    const beforeDispatches = dispatchedToExe.length;
    const escFile = await fetch(
      `${srv.baseUrl}/api/bridge/v1/file?token=${encodeURIComponent(tok.plaintextToken)}&path=${encodeURIComponent("../outside/secret.txt")}`
    );
    assert.equal(escFile.status, 403);
    const escList = await fetch(
      `${srv.baseUrl}/api/bridge/v1/fs/list?token=${encodeURIComponent(tok.plaintextToken)}&path=${encodeURIComponent("../outside")}`
    );
    assert.equal(escList.status, 403);
    const escUpload = await fetch(
      `${srv.baseUrl}/api/bridge/v1/upload?token=${encodeURIComponent(tok.plaintextToken)}&dir=${encodeURIComponent("../outside")}&filename=hack.txt`,
      { method: "POST", body: "nope" }
    );
    assert.equal(escUpload.status, 403);
    assert.equal(dispatchedToExe.length, beforeDispatches, "Server MUST reject ../ traversal before dispatching to EXE!");

    // 3. Persistent cwd: cd sub_dir in PowerShell -> next command in CMD inherits sub_dir; cd .. outside sandbox does NOT escape!
    const cdRes = await fetch(`${srv.baseUrl}/api/bridge/v1/exec`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tok.plaintextToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ command: "cd sub_dir", shell: "powershell" }),
    });
    assert.equal(cdRes.status, 200);
    const cdData = await cdRes.json();
    assert.equal(cdData.cwd, subDir);

    const nextCmd = await fetch(`${srv.baseUrl}/api/bridge/v1/exec`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tok.plaintextToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ command: "echo hi", shell: "cmd" }),
    });
    const nextData = await nextCmd.json();
    assert.equal(nextData.cwd, subDir);
    assert.ok(nextData.result.output.includes("[cmd@sub_dir] echo hi"));

    // 4. Zero-disk streaming inline image preview (`inline=1`) + download mode + 0-byte file + 404 forwarding
    const imgRes = await fetch(
      `${srv.baseUrl}/api/bridge/v1/file?token=${encodeURIComponent(tok.plaintextToken)}&path=${encodeURIComponent("测试图片.png")}&inline=1`
    );
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get("content-type"), "image/png");
    assert.ok(String(imgRes.headers.get("content-disposition")).startsWith("inline;"));
    assert.ok(String(imgRes.headers.get("content-security-policy")).includes("sandbox"));
    const imgBuf = Buffer.from(await imgRes.arrayBuffer());
    assert.deepEqual(imgBuf, VALID_1X1_PNG);

    const dlRes = await fetch(
      `${srv.baseUrl}/api/bridge/v1/file?token=${encodeURIComponent(tok.plaintextToken)}&path=${encodeURIComponent("测试图片.png")}`
    );
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.headers.get("accept-ranges"), "none");
    assert.equal(dlRes.headers.get("content-length"), String(VALID_1X1_PNG.length));
    assert.ok(String(dlRes.headers.get("content-disposition")).startsWith("attachment;"));
    assert.deepEqual(Buffer.from(await dlRes.arrayBuffer()), VALID_1X1_PNG);

    // 4b. CDN Range Origin Pull guard (e.g., Tencent EdgeOne `Range: bytes=0-1048575`):
    // MUST return 200 + `Accept-Ranges: none` and omit Content-Length (chunked) so CDN never aborts attempt #1!
    const rangeDlRes = await fetch(
      `${srv.baseUrl}/api/bridge/v1/file?token=${encodeURIComponent(tok.plaintextToken)}&path=${encodeURIComponent("测试图片.png")}`,
      { headers: { Range: "bytes=0-1048575" } }
    );
    assert.equal(rangeDlRes.status, 200);
    assert.equal(rangeDlRes.headers.get("accept-ranges"), "none");
    assert.equal(rangeDlRes.headers.get("content-length"), null);
    assert.deepEqual(Buffer.from(await rangeDlRes.arrayBuffer()), VALID_1X1_PNG);

    const emptyRes = await fetch(
      `${srv.baseUrl}/api/bridge/v1/file?token=${encodeURIComponent(tok.plaintextToken)}&path=empty.txt`
    );
    assert.equal(emptyRes.status, 200);
    assert.equal((await emptyRes.arrayBuffer()).byteLength, 0);

    const missRes = await fetch(
      `${srv.baseUrl}/api/bridge/v1/file?token=${encodeURIComponent(tok.plaintextToken)}&path=no_such_file.png`
    );
    assert.equal(missRes.status, 404);

    // 5. Zero-disk streaming uploads: (a) 128KB raw binary stream, (b) JSON paste-text, (c) multipart/form-data
    const bigBin = Buffer.alloc(128 * 1024);
    for (let i = 0; i < bigBin.length; i += 1) bigBin[i] = i & 0xff;
    const rawUp = await fetch(
      `${srv.baseUrl}/api/bridge/v1/upload?dir=.&filename=${encodeURIComponent("上传二进制.bin")}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tok.plaintextToken}`,
          "Content-Type": "application/octet-stream",
        },
        body: bigBin,
      }
    );
    assert.equal(rawUp.status, 200);
    const rawUpJson = await rawUp.json();
    assert.equal(rawUpJson.ok, true);
    assert.equal(rawUpJson.bytes, bigBin.length);
    assert.deepEqual(fs.readFileSync(path.join(subDir, "上传二进制.bin")), bigBin);
    assert.equal(uploadPullRecords[0]?.method, "GET");
    assert.equal(uploadPullRecords[0]?.acceptRanges, "none");
    assert.equal(uploadPullRecords[0]?.contentLength, null, "Upload pull MUST stream chunked (no Content-Length) for EdgeOne CDN safety");

    // Verify non-idempotent POST /api/bridge/internal/stream-upload/:streamId pull also works cleanly
    worker.setUploadPullMethod("POST");
    const pasteUp = await fetch(`${srv.baseUrl}/api/bridge/v1/upload`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tok.plaintextToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ dir: ".", filename: "pasted.txt", content: "直接粘贴中文内容OK" }),
    });
    assert.equal(pasteUp.status, 200);
    assert.equal(fs.readFileSync(path.join(subDir, "pasted.txt"), "utf8"), "直接粘贴中文内容OK");
    assert.equal(uploadPullRecords[uploadPullRecords.length - 1]?.method, "POST");
    assert.equal(uploadPullRecords[uploadPullRecords.length - 1]?.acceptRanges, "none");
    assert.equal(uploadPullRecords[uploadPullRecords.length - 1]?.contentLength, null);
    worker.setUploadPullMethod("GET");

    const boundary = "----G2GTestBoundary999";
    const mpPayload = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="mp_shot.png"\r\nContent-Type: image/png\r\n\r\n`),
      VALID_1X1_PNG,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const mpUp = await fetch(`${srv.baseUrl}/api/bridge/v1/upload?dir=.`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tok.plaintextToken}`,
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
      },
      body: mpPayload,
    });
    assert.equal(mpUp.status, 200);
    assert.deepEqual(fs.readFileSync(path.join(subDir, "mp_shot.png")), VALID_1X1_PNG);

    // 5b. Uploading arbitrary `.json` file (package.json) via raw mode OR Content-Type: application/json MUST preserve exact bytes (never wiped to 0)!
    const pkgJsonText = JSON.stringify({ name: "demo-app", version: "1.5.2", scripts: { test: "node --test" } });
    const rawJsonUp = await fetch(`${srv.baseUrl}/api/bridge/v1/upload?dir=.&filename=package.json`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tok.plaintextToken}`,
        "Content-Type": "application/octet-stream",
        "X-Bridge-Upload-Mode": "raw",
        "X-Bridge-Filename": "package.json",
      },
      body: pkgJsonText,
    });
    assert.equal(rawJsonUp.status, 200);
    assert.equal(fs.readFileSync(path.join(subDir, "package.json"), "utf8"), pkgJsonText);

    const directJsonCtUp = await fetch(`${srv.baseUrl}/api/bridge/v1/upload?dir=.&filename=tsconfig.json`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tok.plaintextToken}`,
        "Content-Type": "application/json",
      },
      body: pkgJsonText,
    });
    assert.equal(directJsonCtUp.status, 200);
    assert.equal(fs.readFileSync(path.join(subDir, "tsconfig.json"), "utf8"), pkgJsonText);

    // 5c. Filenames containing literal `%25` / `%20` MUST NOT be double-URL-decoded!
    const pctName = "50%25_off%20sale.txt";
    const pctUp = await fetch(`${srv.baseUrl}/api/bridge/v1/upload?dir=.&filename=${encodeURIComponent(pctName)}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tok.plaintextToken}`,
        "Content-Type": "application/octet-stream",
        "X-Bridge-Upload-Mode": "raw",
      },
      body: "EXACT_PERCENT_NAME",
    });
    assert.equal(pctUp.status, 200);
    assert.equal(fs.readFileSync(path.join(subDir, pctName), "utf8"), "EXACT_PERCENT_NAME");

    // 5d. Truncated multipart upload (missing closing `--boundary`) MUST be rejected and NOT save partial file!
    const truncMpPayload = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="truncated.bin"\r\n\r\nPARTIAL_DATA_NO_CLOSING_BOUNDARY`
    );
    const truncMpRes = await fetch(`${srv.baseUrl}/api/bridge/v1/upload?dir=.`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tok.plaintextToken}`,
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
      },
      body: truncMpPayload,
    });
    assert.ok(truncMpRes.status >= 400, `expected 4xx/5xx on truncated multipart, got ${truncMpRes.status}`);
    assert.equal(fs.existsSync(path.join(subDir, "truncated.bin")), false);

    // 5e. Aborted multipart upload mid-headers via raw TCP disconnect MUST settle cleanly without hanging!
    await new Promise((resolve) => {
      const port = Number(new URL(srv.baseUrl).port);
      const sock = net.connect(port, "127.0.0.1", () => {
        sock.write(
          `POST /api/bridge/v1/upload?dir=. HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${tok.plaintextToken}\r\nContent-Type: multipart/form-data; boundary=${boundary}\r\nContent-Length: 5000\r\n\r\n--${boundary}\r\nContent-Dispos`
        );
        setTimeout(() => {
          sock.destroy();
          resolve();
        }, 40);
      });
      sock.on("error", () => resolve());
    });

    // 5f. Server permission ceiling clamp: token with permissionModeOverride="full_unrestricted" MUST clamp to host's read_only!
    const fullTok = store.createAccessToken({
      hostId: bound.host.hostId,
      ownerUserId: "u_owner",
      tokenType: "tmp",
      ttlMs: 3600_000,
      permissionModeOverride: "full_unrestricted",
    });
    const clampedOnStd = await fetch(`${srv.baseUrl}/api/bridge/v1/status?token=${encodeURIComponent(fullTok.plaintextToken)}`);
    assert.equal((await clampedOnStd.json()).permissionMode, "workspace_standard");

    // 5g. Server-side >500-char padding bypass MUST be rejected BEFORE dispatching to EXE!
    const dispatchesBeforePad = dispatchedToExe.length;
    const padEsc = await fetch(
      `${srv.baseUrl}/api/bridge/v1/file?token=${encodeURIComponent(tok.plaintextToken)}&path=${encodeURIComponent("./".repeat(260) + "../../outside/secret.txt")}`
    );
    assert.equal(padEsc.status, 403);
    assert.equal(dispatchedToExe.length, dispatchesBeforePad);

    // 6. Dual-end ReadOnly enforcement:
    // (a) EXE local ceiling = read_only while server still thinks workspace_standard -> EXE rejects upload with 403!
    worker.setLocalCeiling("read_only");
    const exeDeniedUp = await fetch(`${srv.baseUrl}/api/bridge/v1/upload?dir=.&filename=exe_blocked.txt`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tok.plaintextToken}` },
      body: "should be blocked by EXE",
    });
    assert.equal(exeDeniedUp.status, 403);
    assert.equal((await exeDeniedUp.json()).reason, "read_only_mode_denied");
    assert.equal(fs.existsSync(path.join(subDir, "exe_blocked.txt")), false);

    // (b) Server permissionMode = read_only -> server rejects BOTH shell_exec AND upload with 403 immediately, while allowing file download!
    store.updateHostConfig(bound.host.hostId, "u_owner", { permissionMode: "read_only" });
    const roExec = await fetch(`${srv.baseUrl}/api/bridge/v1/exec`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tok.plaintextToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ command: "whoami" }),
    });
    assert.equal(roExec.status, 403);
    assert.equal((await roExec.json()).reason, "read_only_mode_denied");

    const roUp = await fetch(`${srv.baseUrl}/api/bridge/v1/upload?dir=.&filename=srv_blocked.txt`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tok.plaintextToken}` },
      body: "blocked by server",
    });
    assert.equal(roUp.status, 403);
    assert.equal((await roUp.json()).reason, "read_only_mode_denied");

    const roImg = await fetch(
      `${srv.baseUrl}/api/bridge/v1/file?token=${encodeURIComponent(tok.plaintextToken)}&path=${encodeURIComponent("测试图片.png")}&inline=1`
    );
    assert.equal(roImg.status, 200);

    // 7. full_unrestricted unlocks outsideDir browsing & download!
    worker.setLocalCeiling("full_unrestricted");
    store.updateHostConfig(bound.host.hostId, "u_owner", { permissionMode: "full_unrestricted" });
    const fullOutside = await fetch(
      `${srv.baseUrl}/api/bridge/v1/file?token=${encodeURIComponent(tok.plaintextToken)}&path=${encodeURIComponent(path.join(outsideDir, "secret.txt"))}`
    );
    assert.equal(fullOutside.status, 200);
    assert.equal(await fullOutside.text(), "OUTSIDE_SECRET");
  } finally {
    await worker.stop();
    gateway.dispose();
    await srv.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("real Chromium E2E: /bridge-console auto-auth, PowerShell/CMD terminal with persistent cwd, folder navigation, inline image preview, paste upload, and read_only lockout", async (t) => {
  let chromium;
  try {
    const pw = await import("playwright");
    chromium = pw.chromium;
  } catch {
    t.skip("playwright not available");
    return;
  }

  let browser;
  try {
    browser = await chromium.launch({ headless: true });
  } catch (err) {
    t.skip(`Chromium binary unavailable in this environment: ${err?.message || err}`);
    return;
  }

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "g2g_console_e2e_"));
  const sandboxDir = path.join(tmpBase, "workspace");
  const mediaDir = path.join(sandboxDir, "images");
  fs.mkdirSync(mediaDir, { recursive: true });
  fs.writeFileSync(path.join(sandboxDir, "hello.txt"), "Hello Bridge Console", "utf8");
  fs.writeFileSync(path.join(mediaDir, "shot.png"), VALID_1X1_PNG);

  const db = createTestDb();
  const store = createBridgeStore(db);
  const gateway = createBridgeGateway({ bridgeStore: store, nodeType: "master" });
  const bound = store.registerOrBindHost({
    ownerUserId: "u_e2e",
    deviceName: "WIN-CHROMIUM-E2E",
    osVersion: "Windows 11",
    workspaceDir: sandboxDir,
    permissionMode: "workspace_standard",
  });
  const tok = store.createAccessToken({
    hostId: bound.host.hostId,
    ownerUserId: "u_e2e",
    tokenType: "perm",
  });

  const app = express();
  app.use(createBridgeRouter({ bridgeStore: store, bridgeGateway: gateway, requireAuth: (_q, _s, n) => n(), nodeType: "master" }));
  const srv = await listenApp(app);
  const worker = startSimulatedExeWorker({
    baseUrl: srv.baseUrl,
    hostId: bound.host.hostId,
    hostSecret: bound.hostSecret,
  });
  store.touchHostHeartbeat(bound.host.hostId);

  try {
    const page = await browser.newPage();
    const pageErrors = [];
    page.on("pageerror", (e) => pageErrors.push(String(e)));

    await page.goto(`${srv.baseUrl}/bridge-console?token=${encodeURIComponent(tok.plaintextToken)}`, {
      waitUntil: "networkidle",
    });

    // 1. Auto-auth status bar populates host online, name, permission, cwd
    await page.waitForFunction(() => document.getElementById("host-status")?.getAttribute("data-online") === "true");
    assert.equal(await page.locator("#perm-mode").getAttribute("data-permission"), "workspace_standard");
    assert.ok((await page.locator("#host-name").textContent()).includes("WIN-CHROMIUM-E2E"));

    // 2. Run PowerShell `cd images` -> persistent cwd updates automatically
    await page.selectOption("#shell-select", "powershell");
    await page.fill("#cmd-input", "cd images");
    await page.click("#run-btn");
    await page.waitForFunction(() => document.getElementById("exec-state")?.getAttribute("data-state") === "ok");
    const cwdAfterCd = await page.locator("#cwd-display").textContent();
    assert.ok(cwdAfterCd.endsWith("images"), `expected cwd to end with images, got ${cwdAfterCd}`);

    // 3. Switch to CMD and run echo -> output reflects persistent images cwd
    await page.selectOption("#shell-select", "cmd");
    await page.fill("#cmd-input", "echo hello_cmd");
    await page.click("#run-btn");
    await page.waitForFunction(() => (document.getElementById("terminal-output")?.textContent || "").includes("hello_cmd"));
    assert.ok((await page.locator("#terminal-output").textContent()).includes("[cmd@images] echo hello_cmd"));

    // 4. Click shot.png in file browser -> #image-preview renders actual decoded 1x1 PNG!
    await page.locator('#file-list button[data-entry-name="shot.png"]').click();
    await page.waitForFunction(() => {
      const img = document.getElementById("image-preview");
      return img && img.complete && img.naturalWidth === 1 && img.naturalHeight === 1;
    });

    // 5. Click "复制图片 Base64" -> #base64-output contains valid PNG data URL
    await page.click("#copy-base64-btn");
    await page.waitForFunction(() => (document.getElementById("base64-output")?.value || "").startsWith("data:image/png;base64,"));

    // 6. Paste-text upload writes directly into current cwd (images/note.txt)
    await page.fill("#paste-filename", "note.txt");
    await page.fill("#paste-content", "Uploaded via Chromium E2E");
    await page.click("#paste-upload-btn");
    await page.waitForFunction(() => (document.getElementById("upload-status")?.textContent || "").includes("上传成功"));
    assert.equal(fs.readFileSync(path.join(mediaDir, "note.txt"), "utf8"), "Uploaded via Chromium E2E");

    // 6b. Real file-picker upload of a `.json` file (browser sets File.type = "application/json") MUST preserve exact JSON bytes!
    const jsonUploadSample = JSON.stringify({ app: "bridge-e2e", ok: true, count: 42 });
    await page.setInputFiles("#upload-file-input", {
      name: "package.json",
      mimeType: "application/json",
      buffer: Buffer.from(jsonUploadSample, "utf8"),
    });
    await page.click("#upload-btn");
    await page.waitForFunction(() => (document.getElementById("upload-status")?.textContent || "").includes("package.json"));
    assert.equal(fs.readFileSync(path.join(mediaDir, "package.json"), "utf8"), jsonUploadSample);

    // 7. ReadOnly mode automatically disables terminal & upload controls in UI
    store.updateHostConfig(bound.host.hostId, "u_e2e", { permissionMode: "read_only" });
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForFunction(() => document.getElementById("perm-mode")?.getAttribute("data-permission") === "read_only");
    assert.equal(await page.locator("#run-btn").isDisabled(), true);
    assert.equal(await page.locator("#cmd-input").isDisabled(), true);
    assert.equal(await page.locator("#shell-select").isDisabled(), true);
    assert.equal(await page.locator("#upload-btn").isDisabled(), true);
    assert.equal(await page.locator("#paste-upload-btn").isDisabled(), true);

    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join("; ")}`);
    await page.close();
  } finally {
    await browser.close();
    await worker.stop();
    gateway.dispose();
    await srv.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});
