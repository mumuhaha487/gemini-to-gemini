import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(TEST_DIR, "..");

test("Group4-#15 & #17: NSIS installer never blindly kills all gemini-desktop.exe, scopes stop strictly to target install dir, and aligns docs & package version", async () => {
  // #17 assertions
  const desktopPkg = JSON.parse(fs.readFileSync(path.join(DESKTOP_ROOT, "package.json"), "utf8"));
  const cargoToml = fs.readFileSync(path.join(DESKTOP_ROOT, "src-tauri/Cargo.toml"), "utf8");
  const cargoVerMatch = cargoToml.match(/^version\s*=\s*"([^"]+)"/m);
  assert.ok(cargoVerMatch, "Cargo.toml must have version");
  assert.equal(
    desktopPkg.version,
    cargoVerMatch[1],
    "desktop/package.json version must align with Cargo.toml version"
  );

  const buildPs1 = fs.readFileSync(path.join(DESKTOP_ROOT, "scripts/build-windows-exe.ps1"), "utf8");
  assert.equal(
    buildPs1.includes("在网页端「设置 -> 本地桥接与令牌」"),
    false,
    "build-windows-exe.ps1 README must NOT point users to regular web browser for bridge binding"
  );
  assert.ok(
    buildPs1.includes("令牌管理"),
    "build-windows-exe.ps1 README must direct users to desktop app's 「令牌管理」"
  );

  // #15 static + live two-instance isolation test on Windows
  const nsi = fs.readFileSync(path.join(DESKTOP_ROOT, "scripts/installer.nsi"), "utf8");
  assert.equal(
    /taskkill\s+\/IM\s+"?\$\{EXE_NAME\}"?/i.test(nsi),
    false,
    "installer.nsi MUST NOT blindly run taskkill /IM gemini-desktop.exe (kills unrelated portable instances!)"
  );

  const stopScriptPath = path.join(DESKTOP_ROOT, "scripts/stop-target-instance.ps1");
  assert.equal(fs.existsSync(stopScriptPath), true, "stop-target-instance.ps1 helper must exist");

  if (process.platform === "win32") {
    // Launch TWO real isolated copies of node.exe renamed as dummy target binaries in two separate temp dirs A and B!
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "g4-nsis-iso-"));
    const dirA = path.join(tmpRoot, "install-A");
    const dirB = path.join(tmpRoot, "portable-B");
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    const exeA = path.join(dirA, "gemini-desktop-sim.exe");
    const exeB = path.join(dirB, "gemini-desktop-sim.exe");
    fs.copyFileSync(process.execPath, exeA);
    fs.copyFileSync(process.execPath, exeB);

    let procA = null;
    let procB = null;
    try {
      procA = spawn(exeA, ["-e", "setInterval(() => {}, 60000);"], { stdio: "ignore" });
      procB = spawn(exeB, ["-e", "setInterval(() => {}, 60000);"], { stdio: "ignore" });
      await new Promise((r) => setTimeout(r, 400));

      const isAlive = (pid) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      assert.equal(isAlive(procA.pid), true);
      assert.equal(isAlive(procB.pid), true);

      // 1. Default graceful mode targeting A: since headless stub has no window to accept WM_CLOSE,
      //    script MUST return exit code 2 (still running, ask user!) and MUST NOT kill B OR force-kill A without -Force!
      const gracefulRes = spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          stopScriptPath,
          "-TargetExePath",
          exeA,
          "-GraceTimeoutMs",
          "400",
        ],
        { encoding: "utf8" }
      );
      assert.equal(gracefulRes.status, 2, "graceful timeout must return code 2 so installer lets user decide");
      assert.equal(isAlive(procA.pid), true, "graceful timeout without -Force must NOT force-kill A yet");
      assert.equal(isAlive(procB.pid), true, "unrelated portable B MUST stay alive");

      // 2. User confirms force-stop of ONLY target install A (-ForceAfterGrace):
      //    A is terminated cleanly, while portable B MUST stay 100% untouched & alive!
      const forceARes = spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          stopScriptPath,
          "-TargetExePath",
          exeA,
          "-GraceTimeoutMs",
          "300",
          "-ForceAfterGrace",
        ],
        { encoding: "utf8" }
      );
      assert.equal(forceARes.status, 0, `scoped force stop for A must succeed: ${forceARes.stderr}`);
      await new Promise((r) => setTimeout(r, 250));
      assert.equal(isAlive(procA.pid), false, "target install A must be stopped after user confirms");
      assert.equal(isAlive(procB.pid), true, "UNRELATED portable instance B MUST NEVER be killed!");
    } finally {
      if (procA) {
        try { process.kill(procA.pid, "SIGKILL"); } catch {}
      }
      if (procB) {
        try { process.kill(procB.pid, "SIGKILL"); } catch {}
      }
      await new Promise((r) => setTimeout(r, 200));
      try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
    }
  }
});
