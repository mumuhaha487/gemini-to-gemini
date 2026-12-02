import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = process.env.DATA_DIR || path.resolve(__dirname, "../../data");
const DB_PATH = path.join(DATA_DIR, "control.db");
const SLOTS_DIR = path.join(DATA_DIR, "slots");

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(SLOTS_DIR, { recursive: true });

export const db = new DatabaseSync(DB_PATH);
db.exec("PRAGMA journal_mode = WAL;");
db.exec("PRAGMA foreign_keys = ON;");

// STRICT ZERO-BUSINESS-DATA SCHEMA (Red Line 3):
// Only accounts, system/proxy/relay config, Gemini slot metadata, web-user <-> slot bindings,
// and lightweight per-user conversation ID ownership (slot_id + cid + user_id ONLY; ZERO chat text/markdown/files).
db.exec(`
  CREATE TABLE IF NOT EXISTS system_config (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS gemini_slots (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    proxy_override TEXT NOT NULL DEFAULT '',
    profile_dir TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user',
    enabled INTEGER NOT NULL DEFAULT 1,
    slot_id TEXT NULL REFERENCES gemini_slots(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS web_sessions (
    token TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS user_conversations (
    slot_id TEXT NOT NULL REFERENCES gemini_slots(id) ON DELETE CASCADE,
    cid TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (slot_id, cid)
  );

  CREATE INDEX IF NOT EXISTS idx_user_conversations_user_slot
    ON user_conversations(user_id, slot_id, updated_at DESC);
`);

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(password), salt, 32).toString("hex");
  return `${salt}:${hash}`;
}

export function verifyPassword(password, stored) {
  if (!stored || !stored.includes(":")) return false;
  const [salt, expected] = stored.split(":");
  const actualBuf = crypto.scryptSync(String(password), salt, 32);
  const expectedBuf = Buffer.from(expected, "hex");
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

export function getConfig(key, fallback = "") {
  const row = db.prepare("SELECT value FROM system_config WHERE key = ?").get(key);
  return row ? row.value : fallback;
}

export function setConfig(key, value) {
  db.prepare(
    "INSERT INTO system_config(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).run(key, String(value));
}

export function getAllConfig() {
  const rows = db.prepare("SELECT key, value FROM system_config").all();
  const out = {};
  for (const r of rows) out[r.key] = r.value;
  return out;
}

// Seed default system config & initial admin account + default slot
function seedDefaults() {
  const defaults = {
    default_proxy: process.env.DEFAULT_PROXY || process.env.DEFAULT_PROXY_URL || process.env.PROXY_URL || "direct",
    relay_provider: process.env.RELAY_PROVIDER || "local-10808",
    relay_base_url: process.env.RELAY_BASE_URL || "",
    relay_secret: process.env.RELAY_SECRET || crypto.randomBytes(32).toString("hex"),
    site_domain: process.env.SITE_DOMAIN || "",
    chunk_size_bytes: String(16 * 1024 * 1024),
  };
  for (const [k, v] of Object.entries(defaults)) {
    const existing = db.prepare("SELECT key FROM system_config WHERE key = ?").get(k);
    if (!existing) setConfig(k, v);
  }

  const now = new Date().toISOString();
  const existingAdmin = db.prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1").get();
  if (!existingAdmin) {
    const adminUser = String(process.env.ADMIN_INIT_USER || "admin").trim() || "admin";
    const envAdminPw = String(process.env.ADMIN_INIT_PASSWORD || "").trim();
    const generatedOneTimePassword = !envAdminPw;
    const adminPw = envAdminPw || crypto.randomBytes(18).toString("base64url");
    db.prepare(
      "INSERT INTO users(id, username, password_hash, role, enabled, slot_id, created_at, updated_at) VALUES (?, ?, ?, 'admin', 1, NULL, ?, ?)"
    ).run(crypto.randomUUID(), adminUser, hashPassword(adminPw), now, now);
    if (generatedOneTimePassword) {
      console.warn(
        `[DB Bootstrap] Initialized admin account "${adminUser}" with one-time generated password: ${adminPw} (change immediately or set ADMIN_INIT_PASSWORD before first boot)`
      );
    } else {
      console.log(`[DB Bootstrap] Initialized admin account "${adminUser}" from ADMIN_INIT_PASSWORD.`);
    }
  }

  const slotCount = db.prepare("SELECT COUNT(*) as c FROM gemini_slots").get().c;
  if (slotCount === 0) {
    const slotId = "slot-" + crypto.randomBytes(4).toString("hex");
    const profileDir = path.join(SLOTS_DIR, slotId, "profile");
    fs.mkdirSync(profileDir, { recursive: true });
    db.prepare(
      "INSERT INTO gemini_slots(id, name, description, enabled, proxy_override, profile_dir, created_at, updated_at) VALUES (?, ?, ?, 1, '', ?, ?, ?)"
    ).run(slotId, "Gemini-Slot-1", "默认 Gemini 浏览器会话槽位 #1", profileDir, now, now);
    db.prepare("UPDATE users SET slot_id = ? WHERE role = 'admin' AND slot_id IS NULL").run(slotId);
  }
}

seedDefaults();

export const Paths = { DATA_DIR, DB_PATH, SLOTS_DIR };
