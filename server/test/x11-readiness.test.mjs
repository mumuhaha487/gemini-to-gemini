import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "../..");

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "g4-x11-ready-"));
const TMP_DATA_DIR = path.join(TMP_ROOT, "data");
fs.mkdirSync(TMP_DATA_DIR, { recursive: true });
process.env.DATA_DIR = TMP_DATA_DIR;
process.env.ADMIN_INIT_USER = "testadmin";
process.env.ADMIN_INIT_PASSWORD = "test-password-isolated";

const serverMod = await import("../src/server.mjs");
const { createServerRuntime, probeNativeX11Readiness } = serverMod;

test.after(() => {
  try {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  } catch {}
});

function httpGetJson(baseUrl, reqPath) {
  return new Promise((resolve, reject) => {
    const req = http.get(`${baseUrl}${reqPath}`, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode || 0, text, json });
      });
    });
    req.on("error", reject);
  });
}

test("Group4-#16: /api/ready distinguishes normal X11, startup-failed X11, mid-run X11 death, and non-X11 mode; Dockerfile & entrypoint enforce X11 readiness", async () => {
  // Verify Dockerfile & docker-entrypoint.sh contract
  const dockerfile = fs.readFileSync(path.join(REPO_ROOT, "Dockerfile"), "utf8");
  assert.match(
    dockerfile,
    /HEALTHCHECK[\s\S]*\/api\/ready/,
    "Dockerfile HEALTHCHECK must probe /api/ready (readiness) instead of liveness-only /api/health"
  );
  const entrypoint = fs.readFileSync(path.join(REPO_ROOT, "docker-entrypoint.sh"), "utf8");
  assert.match(
    entrypoint,
    /exit 1/,
    "docker-entrypoint.sh must fail fast (exit 1) if CHROME_NATIVE_X11=1 and Xvfb fails to become ready"
  );

  let x11Alive = true;
  let nativeX11Flag = "1";

  const fakeSlotPool = {
    localTextCache: { enabled: false },
    getSlotRuntime: () => ({}),
    getSlotContext: () => ({}),
    listSlotStatuses: async () => [],
    getAdminOverview: () => ({ queueDepth: 0, slots: [] }),
    suspendSlotForLogin: async () => {},
    resumeSlotAfterLogin: async () => {},
    reloadSlots: async () => {},
    shutdownAll: async () => {},
  };

  // Direct unit check on probeNativeX11Readiness for non-X11 vs missing socket
  const probeDisabled = await probeNativeX11Readiness({ env: { CHROME_NATIVE_X11: "0" } });
  assert.equal(probeDisabled.required, false);
  assert.equal(probeDisabled.ready, true);
  const probeMissing = await probeNativeX11Readiness({
    env: { CHROME_NATIVE_X11: "1", DISPLAY: ":999" },
    platform: "linux",
  });
  assert.equal(probeMissing.required, true);
  assert.equal(probeMissing.ready, false);

  const { app, stopBackgroundTimers } = createServerRuntime({
    slotPoolInstance: fakeSlotPool,
    webDistDir: path.join(TMP_ROOT, "empty-dist"),
    startClusterSync: false,
    testProxyUpstreamFn: async () => ({ ok: true, latencyMs: 5 }),
    x11ReadinessProbeFn: async () => {
      if (nativeX11Flag !== "1") {
        return { required: false, ready: true, display: "", reason: "disabled" };
      }
      if (x11Alive) {
        return { required: true, ready: true, display: ":77", socketPath: "/tmp/.X11-unix/X77", reason: "ok" };
      }
      return {
        required: true,
        ready: false,
        display: ":77",
        socketPath: "/tmp/.X11-unix/X77",
        reason: "x11_socket_unreachable",
      };
    },
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Scenario 1: Normal X11 running -> /api/health 200 (ready:true) & /api/ready 200
    x11Alive = true;
    nativeX11Flag = "1";
    const s1Ready = await httpGetJson(baseUrl, "/api/ready");
    assert.equal(s1Ready.status, 200, "healthy X11 must return 200 on /api/ready");
    assert.equal(s1Ready.json.ready, true);
    assert.equal(s1Ready.json.x11.required, true);

    // Scenario 2 & 3: X11 startup failure or mid-run death -> /api/ready returns 503 while /api/health stays live (ready:false)
    x11Alive = false;
    const s2Ready = await httpGetJson(baseUrl, "/api/ready");
    assert.equal(s2Ready.status, 503, "dead/failed X11 must return 503 on /api/ready");
    assert.equal(s2Ready.json.ready, false);
    assert.equal(s2Ready.json.code, "X11_DISPLAY_UNAVAILABLE");

    const s2Health = await httpGetJson(baseUrl, "/api/health");
    assert.equal(s2Health.status, 200, "liveness /api/health stays 200");
    assert.equal(s2Health.json.ready, false, "/api/health must also expose ready=false when X11 is down");

    // Scenario 4: Non-X11 deployment (CHROME_NATIVE_X11=0) -> /api/ready returns 200 cleanly!
    nativeX11Flag = "0";
    x11Alive = false;
    const s4Ready = await httpGetJson(baseUrl, "/api/ready");
    assert.equal(s4Ready.status, 200, "CHROME_NATIVE_X11=0 non-X11 mode must remain healthy (200)");
    assert.equal(s4Ready.json.ready, true);
    assert.equal(s4Ready.json.x11.required, false);
  } finally {
    try { stopBackgroundTimers?.(); } catch {}
    await new Promise((resolve) => server.close(resolve));
  }
});
