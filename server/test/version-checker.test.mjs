import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import { DatabaseSync } from "node:sqlite";

import {
  normalizeSemver,
  compareSemver,
  createVersionChecker,
} from "../src/version-checker.mjs";
import { createAdminRouter } from "../src/admin-routes.mjs";

function createInMemoryAdminDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE system_config (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE gemini_slots (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      profile_dir TEXT DEFAULT '',
      proxy_override TEXT DEFAULT '',
      enabled INTEGER DEFAULT 1,
      created_at INTEGER DEFAULT 0
    );
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user',
      enabled INTEGER NOT NULL DEFAULT 1,
      slot_id TEXT,
      remote_node_id TEXT NOT NULL DEFAULT '',
      remote_slot_id TEXT NOT NULL DEFAULT '',
      created_at INTEGER DEFAULT 0
    );
  `);
  return db;
}

test("normalizeSemver & compareSemver handle v-prefix, major/minor/patch, and prereleases", () => {
  assert.equal(normalizeSemver("v1.2.3"), "1.2.3");
  assert.equal(normalizeSemver("V2.0.0-beta.1"), "2.0.0-beta.1");
  assert.equal(normalizeSemver("invalid"), "");

  assert.equal(compareSemver("1.1.0", "1.0.0"), 1);
  assert.equal(compareSemver("1.0.0", "1.1.0"), -1);
  assert.equal(compareSemver("v1.2.0", "1.2.0"), 0);
  assert.equal(compareSemver("1.2.0", "1.2.0-rc.1"), 1);
  assert.equal(compareSemver("1.2.0-alpha.2", "1.2.0-alpha.10"), -1);
});

test("createVersionChecker detects GitHub Release, falls back to package.json on 404, caches, and degrades silently offline", async () => {
  let fakeNow = 1_700_000_000_000;
  let callCount = 0;

  // 1. Primary GitHub Release hit + TTL cache
  const checker1 = createVersionChecker({
    currentVersion: "1.0.0",
    nowFn: () => fakeNow,
    ttlMs: 60_000,
    minForceIntervalMs: 5_000,
    fetchJsonFn: async (url) => {
      callCount += 1;
      if (url.includes("/releases/latest")) {
        return {
          status: 200,
          json: {
            tag_name: "v1.2.0",
            name: "v1.2.0",
            html_url: "https://github.com/mumuhaha487/gemini-to-gemini/releases/tag/v1.2.0",
            published_at: "2026-12-05T00:00:00Z",
          },
        };
      }
      return { status: 404, json: null };
    },
  });

  const first = await checker1.checkForUpdates();
  assert.equal(first.ok, true);
  assert.equal(first.currentVersion, "1.0.0");
  assert.equal(first.latestVersion, "1.2.0");
  assert.equal(first.hasUpdate, true);
  assert.equal(first.source, "github_release");
  assert.equal(first.cached, false);
  assert.equal(callCount, 1);

  const second = await checker1.checkForUpdates();
  assert.equal(second.cached, true);
  assert.equal(callCount, 1);

  fakeNow += 6_000;
  const forced = await checker1.checkForUpdates({ force: true });
  assert.equal(forced.cached, false);
  assert.equal(callCount, 2);

  // 2. Fallback to raw server/package.json when releases/latest returns 404
  const checker2 = createVersionChecker({
    currentVersion: "1.0.0",
    fetchJsonFn: async (url) => {
      if (url.includes("/releases/latest")) return { status: 404, json: null };
      if (url.includes("server/package.json")) return { status: 200, json: { version: "1.1.0" } };
      return { status: 404, json: null };
    },
  });
  const pkgRes = await checker2.checkForUpdates();
  assert.equal(pkgRes.hasUpdate, true);
  assert.equal(pkgRes.latestVersion, "1.1.0");
  assert.equal(pkgRes.source, "github_package_json");

  // 3. Up-to-date & offline silent degradation
  const checker3 = createVersionChecker({
    currentVersion: "1.1.0",
    fetchJsonFn: async () => {
      throw new Error("ENETUNREACH");
    },
  });
  const offline = await checker3.checkForUpdates();
  assert.equal(offline.ok, true);
  assert.equal(offline.hasUpdate, false);
  assert.equal(offline.latestVersion, null);
  assert.equal(offline.source, "unreachable");
});

test("GET /api/admin/version strictly allows admin (200) and blocks regular users (403) & guests (401)", async () => {
  const db = createInMemoryAdminDb();
  const mockChecker = createVersionChecker({
    currentVersion: "1.0.0",
    fetchJsonFn: async (url) => {
      if (url.includes("/releases/latest")) return { status: 404, json: null };
      if (url.includes("server/package.json")) return { status: 200, json: { version: "1.1.0" } };
      return { status: 404, json: null };
    },
  });

  const requireAuth = (req, res, next) => {
    const auth = String(req.headers.authorization || "");
    if (auth === "Bearer tok-admin") {
      req.user = { id: "u-admin", username: "admin", role: "admin" };
      return next();
    }
    if (auth === "Bearer tok-user") {
      req.user = { id: "u-normal", username: "normal", role: "user" };
      return next();
    }
    res.status(401).json({ ok: false, code: "SLOT_AUTH_EXPIRED", error: "未登录" });
  };
  const requireAdmin = (req, res, next) => {
    if (!req.user || req.user.role !== "admin") {
      res.status(403).json({ ok: false, code: "FORBIDDEN", error: "当前账号无权执行该操作" });
      return;
    }
    next();
  };

  const app = express();
  app.use(
    createAdminRouter({
      db,
      requireAuth,
      requireAdmin,
      versionChecker: mockChecker,
    })
  );

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const guestRes = await fetch(`${baseUrl}/api/admin/version`);
    assert.equal(guestRes.status, 401, "未登录访问必须返回 401");

    const userRes = await fetch(`${baseUrl}/api/admin/version`, {
      headers: { Authorization: "Bearer tok-user" },
    });
    assert.equal(userRes.status, 403, "普通用户组严禁访问版本检查接口，必须返回 403");

    const adminRes = await fetch(`${baseUrl}/api/admin/version`, {
      headers: { Authorization: "Bearer tok-admin" },
    });
    assert.equal(adminRes.status, 200);
    const body = await adminRes.json();
    assert.equal(body.ok, true);
    assert.equal(body.currentVersion, "1.0.0");
    assert.equal(body.latestVersion, "1.1.0");
    assert.equal(body.hasUpdate, true);
  } finally {
    await new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
    db.close();
  }
});
