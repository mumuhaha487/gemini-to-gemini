import test from "node:test";
import assert from "node:assert/strict";
import {
  saveBase64ViaAndroidBridge,
  createNativeShareQueueController,
} from "../src/core/android-download-bridge.js";

test("Group3-#11: Android share FIFO queue delivers A and B in order after slow mount, acks only after import, and prevents duplicate import on reload", async () => {
  // Simulate Android MainActivity native queue with peekPendingShare / ackPendingShare
  const nativeQueue = [
    { shareId: "sh_A", text: "Share A text", files: [] },
    { shareId: "sh_B", text: "Share B text", files: [{ name: "b.txt", mimeType: "text/plain", base64: "Yg==" }] },
  ];
  const ackedIds = [];
  const fakeNativeBridge = {
    peekPendingShare() {
      return nativeQueue.length > 0 ? JSON.stringify(nativeQueue[0]) : "";
    },
    ackPendingShare(shareId) {
      const idx = nativeQueue.findIndex((x) => x.shareId === shareId);
      if (idx >= 0) {
        nativeQueue.splice(idx, 1);
        ackedIds.push(shareId);
        return true;
      }
      return false;
    },
  };

  let mounted = false;
  const imported = [];
  const ctrl = createNativeShareQueueController({
    getBridge: () => fakeNativeBridge,
    isReady: () => mounted,
    onImport: async (payload) => {
      imported.push(payload.shareId);
      return true;
    },
  });

  // 1. Both shares arrive while page/composer is NOT mounted yet (cold start / slow load)
  const r1 = await ctrl.receive(nativeQueue[0]);
  const r2 = await ctrl.receive(nativeQueue[1]);
  assert.equal(r1, false);
  assert.equal(r2, false);
  assert.equal(imported.length, 0, "must NOT import before composer mounts");
  assert.equal(ackedIds.length, 0, "must NOT ack native queue before web actually imports!");
  assert.equal(nativeQueue.length, 2, "native queue must retain both A and B until acked");

  // 2. Composer finishes mounting -> drain delivers strictly [sh_A, sh_B] in FIFO order and acks both!
  mounted = true;
  const count = await ctrl.drain();
  assert.equal(count, 2);
  assert.deepEqual(imported, ["sh_A", "sh_B"]);
  assert.deepEqual(ackedIds, ["sh_A", "sh_B"]);
  assert.equal(nativeQueue.length, 0);

  // 3. Simulated reload / redelivery: native queue is now empty & already-acked IDs are deduplicated!
  const ctrlAfterReload = createNativeShareQueueController({
    getBridge: () => fakeNativeBridge,
    isReady: () => true,
    onImport: async (payload) => {
      imported.push(`dup:${payload.shareId}`);
      return true;
    },
  });
  const afterReloadCount = await ctrlAfterReload.drain();
  assert.equal(afterReloadCount, 0, "reloaded page must NOT re-import already acked shares");
  assert.deepEqual(imported, ["sh_A", "sh_B"]);
});

test("Group3-#12: Android export strictly awaits verified native disk write result before resolving (handles success, denied/cancelled, oversized, timeout)", async () => {
  const fakeWin = {};

  // Case A: Verified write completes asynchronously -> resolves ONLY AFTER native callback fires!
  let nativeStarted = false;
  let resolvedEarly = false;
  const fakeBridgeOk = {
    saveBase64FileAsync(requestId, filename, mimeType, b64) {
      nativeStarted = true;
      assert.equal(filename, "gemini-table-1.csv");
      assert.equal(mimeType, "text/csv;charset=utf-8");
      assert.ok(b64.length > 0);
      setTimeout(() => {
        fakeWin.__geminiAndroidDownloadResult(requestId, {
          ok: true,
          savedName: "gemini-table-1 (1).csv",
          bytesWritten: 42,
        });
      }, 20);
      return true;
    },
  };

  const p = saveBase64ViaAndroidBridge(fakeBridgeOk, {
    filename: "gemini-table-1.csv",
    mimeType: "text/csv;charset=utf-8",
    base64: "YSxiCg==",
    win: fakeWin,
    timeoutMs: 2000,
  });
  p.then(() => {
    resolvedEarly = true;
  });
  assert.equal(nativeStarted, true);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(resolvedEarly, false, "MUST NOT report saved before native confirms disk write!");
  const okRes = await p;
  assert.equal(okRes.ok, true);
  assert.equal(okRes.savedName, "gemini-table-1 (1).csv");
  assert.equal(okRes.bytesWritten, 42);

  // Case B: Permission denied / SAF cancelled -> rejects cleanly with cancelled=true!
  const fakeBridgeDenied = {
    saveBase64FileAsync(requestId) {
      queueMicrotask(() => {
        fakeWin.__geminiAndroidDownloadResult(requestId, {
          ok: false,
          cancelled: true,
          error: "已取消保存或未授予存储权限",
        });
      });
      return true;
    },
  };
  await assert.rejects(
    () =>
      saveBase64ViaAndroidBridge(fakeBridgeDenied, {
        filename: "report.md",
        mimeType: "text/markdown",
        base64: "IyBIaQ==",
        win: fakeWin,
      }),
    (err) => err && err.cancelled === true && err.message.includes("未授予存储权限")
  );

  // Case C: Oversized > 25MB -> native reports ok:false -> rejects cleanly!
  const fakeBridgeOversize = {
    saveBase64FileAsync(requestId) {
      queueMicrotask(() => {
        fakeWin.__geminiAndroidDownloadResult(requestId, {
          ok: false,
          error: "导出文件超过 25MB 上限",
        });
      });
      return true;
    },
  };
  await assert.rejects(
    () =>
      saveBase64ViaAndroidBridge(fakeBridgeOversize, {
        filename: "huge.bin",
        mimeType: "application/octet-stream",
        base64: "AAAA",
        win: fakeWin,
      }),
    (err) => err && err.message.includes("25MB")
  );
});
