import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { normalizeAutoApprovalConfig } from "./auto-approval.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = process.env.DATA_DIR || path.resolve(__dirname, "../../data");
const DB_PATH = path.join(DATA_DIR, "control.db");
const SLOTS_DIR = path.join(DATA_DIR, "slots");

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(SLOTS_DIR, { recursive: true });

export const NODE_TYPE = String(process.env.NODE_TYPE || "master").trim().toLowerCase() === "slave"
  ? "slave"
  : "master";

export const db = new DatabaseSync(DB_PATH);
db.exec("PRAGMA busy_timeout = 5000;");
db.exec("PRAGMA journal_mode = WAL;");
db.exec("PRAGMA foreign_keys = ON;");

// STRICT ZERO-BUSINESS-DATA SCHEMA (Red Line 3):
// Only accounts, system/proxy/relay config, Gemini slot metadata, cluster keys/nodes,
// web-user <-> slot bindings, and lightweight per-user conversation ID ownership.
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
    remote_node_id TEXT NOT NULL DEFAULT '',
    remote_slot_id TEXT NOT NULL DEFAULT '',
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
    user_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (slot_id, cid)
  );

  CREATE INDEX IF NOT EXISTS idx_user_conversations_user_slot
    ON user_conversations(user_id, slot_id, updated_at DESC);

  CREATE TABLE IF NOT EXISTS user_scheduled_tasks (
    slot_id TEXT NOT NULL REFERENCES gemini_slots(id) ON DELETE CASCADE,
    task_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    prompt TEXT NOT NULL DEFAULT '',
    schedule_text TEXT NOT NULL DEFAULT '',
    repeat_mode TEXT NOT NULL DEFAULT 'daily',
    run_time TEXT NOT NULL DEFAULT '',
    run_days TEXT NOT NULL DEFAULT '',
    run_date TEXT NOT NULL DEFAULT '',
    timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
    status TEXT NOT NULL DEFAULT 'active',
    thread_cid TEXT NOT NULL DEFAULT '',
    last_run_cid TEXT NOT NULL DEFAULT '',
    last_run_subtitle TEXT NOT NULL DEFAULT '',
    last_run_at INTEGER NULL,
    has_unread_run INTEGER NOT NULL DEFAULT 0,
    run_cids_json TEXT NOT NULL DEFAULT '[]',
    auto_dispatch_at INTEGER NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (slot_id, task_id)
  );

  CREATE INDEX IF NOT EXISTS idx_user_scheduled_tasks_user_slot
    ON user_scheduled_tasks(user_id, slot_id, updated_at DESC);

  CREATE INDEX IF NOT EXISTS idx_user_scheduled_tasks_dispatch
    ON user_scheduled_tasks(slot_id, status, auto_dispatch_at);

  CREATE TABLE IF NOT EXISTS cluster_keys (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    key_prefix TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    last_used_at TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS cluster_nodes (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    protocol TEXT NOT NULL DEFAULT 'http',
    host TEXT NOT NULL,
    port INTEGER NOT NULL DEFAULT 18848,
    base_url TEXT NOT NULL,
    api_key TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'unknown',
    latency_ms INTEGER NULL,
    last_seen_at TEXT NOT NULL DEFAULT '',
    last_error TEXT NOT NULL DEFAULT '',
    remote_slots_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`);

// Safe additive migration for existing control.db databases
{
  const userCols = new Set(db.prepare("PRAGMA table_info(users)").all().map((c) => c.name));
  if (!userCols.has("remote_node_id")) {
    db.exec("ALTER TABLE users ADD COLUMN remote_node_id TEXT NOT NULL DEFAULT '';");
  }
  if (!userCols.has("remote_slot_id")) {
    db.exec("ALTER TABLE users ADD COLUMN remote_slot_id TEXT NOT NULL DEFAULT '';");
  }
  if (!userCols.has("preferences_json")) {
    db.exec("ALTER TABLE users ADD COLUMN preferences_json TEXT NOT NULL DEFAULT '{}';");
  }
  // On slave nodes, user_conversations stores Master userIds (which don't exist in Slave's local users table).
  // Rebuild user_conversations without FOREIGN KEY(user_id) if an existing Slave DB had the old FK constraint.
  try {
    const fks = db.prepare("PRAGMA foreign_key_list(user_conversations)").all();
    const hasUserFk = fks.some((fk) => String(fk?.table || "").toLowerCase() === "users");
    if (hasUserFk) {
      db.exec(`
        PRAGMA foreign_keys = OFF;
        CREATE TABLE IF NOT EXISTS user_conversations_new (
          slot_id TEXT NOT NULL REFERENCES gemini_slots(id) ON DELETE CASCADE,
          cid TEXT NOT NULL,
          user_id TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (slot_id, cid)
        );
        INSERT OR IGNORE INTO user_conversations_new(slot_id, cid, user_id, created_at, updated_at)
          SELECT slot_id, cid, user_id, created_at, updated_at FROM user_conversations;
        DROP TABLE user_conversations;
        ALTER TABLE user_conversations_new RENAME TO user_conversations;
        CREATE INDEX IF NOT EXISTS idx_user_conversations_user_slot
          ON user_conversations(user_id, slot_id, updated_at DESC);
        PRAGMA foreign_keys = ON;
      `);
    }
  } catch {
    db.exec("PRAGMA foreign_keys = ON;");
  }
}

export function ensureBridgeAndMigrationSchema(targetDb) {
  if (!targetDb || typeof targetDb.exec !== "function") return;
  targetDb.exec(`
    CREATE TABLE IF NOT EXISTS bridge_hosts (
      host_id TEXT PRIMARY KEY,
      owner_user_id TEXT NOT NULL,
      device_name TEXT NOT NULL DEFAULT '',
      os_version TEXT NOT NULL DEFAULT '',
      workspace_dir TEXT NOT NULL DEFAULT '',
      permission_mode TEXT NOT NULL DEFAULT 'workspace_standard'
        CHECK (permission_mode IN ('read_only', 'workspace_standard', 'full_unrestricted')),
      access_scope TEXT NOT NULL DEFAULT 'owner_only'
        CHECK (access_scope IN ('owner_only', 'any_caller')),
      paused INTEGER NOT NULL DEFAULT 0,
      host_secret_salt TEXT NOT NULL,
      host_secret_hash TEXT NOT NULL,
      secret_version INTEGER NOT NULL DEFAULT 1,
      transport_mode TEXT NOT NULL DEFAULT 'http_poll'
        CHECK (transport_mode IN ('http_poll', 'sse', 'wss')),
      status TEXT NOT NULL DEFAULT 'offline'
        CHECK (status IN ('online', 'offline')),
      last_seen_at INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_bridge_hosts_owner
      ON bridge_hosts(owner_user_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS bridge_tokens (
      token_id TEXT PRIMARY KEY,
      host_id TEXT NOT NULL REFERENCES bridge_hosts(host_id) ON DELETE CASCADE,
      owner_user_id TEXT NOT NULL,
      token_type TEXT NOT NULL CHECK (token_type IN ('tmp', 'perm')),
      label TEXT NOT NULL DEFAULT '',
      token_prefix TEXT NOT NULL,
      token_mask TEXT NOT NULL,
      token_salt TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      permission_mode_override TEXT DEFAULT NULL
        CHECK (permission_mode_override IS NULL OR permission_mode_override IN ('read_only', 'workspace_standard', 'full_unrestricted')),
      access_scope_override TEXT DEFAULT NULL
        CHECK (access_scope_override IS NULL OR access_scope_override IN ('owner_only', 'any_caller')),
      expires_at INTEGER DEFAULT NULL,
      revoked_at INTEGER DEFAULT NULL,
      last_used_at INTEGER DEFAULT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_bridge_tokens_host
      ON bridge_tokens(host_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_bridge_tokens_hash
      ON bridge_tokens(token_hash);

    CREATE TABLE IF NOT EXISTS bridge_call_nonces (
      host_id TEXT NOT NULL,
      nonce TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY (host_id, nonce)
    );

    CREATE INDEX IF NOT EXISTS idx_bridge_nonces_exp
      ON bridge_call_nonces(expires_at);

    CREATE TABLE IF NOT EXISTS bridge_audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      call_id TEXT NOT NULL,
      host_id TEXT NOT NULL,
      token_id TEXT NOT NULL DEFAULT '',
      caller_user_id TEXT NOT NULL DEFAULT '',
      local_conv_id TEXT NOT NULL DEFAULT '',
      action TEXT NOT NULL,
      status TEXT NOT NULL,
      exit_code INTEGER DEFAULT NULL,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      reason TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_bridge_audit_host_time
      ON bridge_audit_logs(host_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS logical_conversations (
      local_conv_id TEXT PRIMARY KEY,
      owner_user_id TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '新对话',
      active_slot_id TEXT NOT NULL DEFAULT '',
      active_slot_name TEXT NOT NULL DEFAULT '',
      upstream_conv_id TEXT NOT NULL DEFAULT '',
      migration_gen INTEGER NOT NULL DEFAULT 0,
      pinned INTEGER NOT NULL DEFAULT 0,
      mode TEXT NOT NULL DEFAULT 'chat',
      model TEXT NOT NULL DEFAULT '',
      active_bridge_host_id TEXT NOT NULL DEFAULT '',
      active_bridge_token_id TEXT NOT NULL DEFAULT '',
      active_bridge_session_id TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_logical_conv_owner
      ON logical_conversations(owner_user_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_logical_conv_upstream
      ON logical_conversations(active_slot_id, upstream_conv_id);

    CREATE TABLE IF NOT EXISTS conversation_turns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      local_conv_id TEXT NOT NULL,
      turn_index INTEGER NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'bridge_result')),
      markdown TEXT NOT NULL DEFAULT '',
      thinking_json TEXT NOT NULL DEFAULT '{}',
      attachments_meta_json TEXT NOT NULL DEFAULT '[]',
      extra_json TEXT NOT NULL DEFAULT '{}',
      is_migration_injection INTEGER NOT NULL DEFAULT 0,
      source_slot_id TEXT NOT NULL DEFAULT '',
      source_upstream_cid TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE (local_conv_id, turn_index, is_migration_injection)
    );

    CREATE INDEX IF NOT EXISTS idx_conv_turns_clean
      ON conversation_turns(local_conv_id, is_migration_injection, turn_index ASC);

    CREATE TABLE IF NOT EXISTS slot_migration_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      local_conv_id TEXT NOT NULL,
      migration_gen INTEGER NOT NULL,
      from_slot_id TEXT NOT NULL,
      from_slot_name TEXT NOT NULL DEFAULT '',
      from_upstream_cid TEXT NOT NULL,
      to_slot_id TEXT NOT NULL,
      to_slot_name TEXT NOT NULL DEFAULT '',
      to_upstream_cid TEXT NOT NULL,
      packed_bytes INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'committed'
        CHECK (status IN ('committed', 'rolled_back')),
      reason TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_slot_mig_conv
      ON slot_migration_history(local_conv_id, migration_gen ASC);
  `);

  try {
    const ucCols = new Set(targetDb.prepare("PRAGMA table_info(user_conversations)").all().map((c) => c.name));
    if (ucCols.size > 0 && !ucCols.has("local_conv_id")) {
      targetDb.exec("ALTER TABLE user_conversations ADD COLUMN local_conv_id TEXT NOT NULL DEFAULT '';");
    }
  } catch {}

  try {
    const btCols = new Set(targetDb.prepare("PRAGMA table_info(bridge_tokens)").all().map((c) => c.name));
    if (btCols.size > 0 && !btCols.has("workspace_dir")) {
      targetDb.exec("ALTER TABLE bridge_tokens ADD COLUMN workspace_dir TEXT NOT NULL DEFAULT '';");
    }
  } catch {}

  try {
    const uCols = new Set(targetDb.prepare("PRAGMA table_info(users)").all().map((c) => c.name));
    if (uCols.size > 0 && !uCols.has("preferences_json")) {
      targetDb.exec("ALTER TABLE users ADD COLUMN preferences_json TEXT NOT NULL DEFAULT '{}';");
    }
  } catch {}
}

export function getUserPreferences(targetDb = db, userId = "") {
  const cleanUid = String(userId ?? "").trim();
  const fallback = {
    autoApproval: normalizeAutoApprovalConfig(null),
  };
  if (!targetDb || typeof targetDb.prepare !== "function" || !cleanUid) {
    return fallback;
  }
  try {
    const row = targetDb.prepare("SELECT preferences_json FROM users WHERE id = ?").get(cleanUid);
    if (!row || !row.preferences_json) return fallback;
    const parsed = JSON.parse(String(row.preferences_json));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return fallback;
    return {
      autoApproval: normalizeAutoApprovalConfig(parsed.autoApproval),
    };
  } catch {
    return fallback;
  }
}

export function updateUserPreferences(targetDb = db, userId = "", patch = {}) {
  const cleanUid = String(userId ?? "").trim();
  const current = getUserPreferences(targetDb, cleanUid);
  const src = patch && typeof patch === "object" && !Array.isArray(patch) ? patch : {};
  const next = {
    ...current,
    ...(src.autoApproval !== undefined ? { autoApproval: normalizeAutoApprovalConfig(src.autoApproval) } : {}),
  };
  if (targetDb && typeof targetDb.prepare === "function" && cleanUid) {
    try {
      const uCols = new Set(targetDb.prepare("PRAGMA table_info(users)").all().map((c) => c.name));
      if (uCols.size > 0 && !uCols.has("preferences_json")) {
        targetDb.exec("ALTER TABLE users ADD COLUMN preferences_json TEXT NOT NULL DEFAULT '{}';");
      }
    } catch {}
    targetDb
      .prepare("UPDATE users SET preferences_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(next), new Date().toISOString(), cleanUid);
  }
  return next;
}

ensureBridgeAndMigrationSchema(db);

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

// Seed default system config & initial admin account + default slot (atomic across concurrent starts)
function seedDefaults() {
  db.exec("BEGIN IMMEDIATE;");
  try {
    const defaults = {
      default_proxy: process.env.DEFAULT_PROXY || process.env.DEFAULT_PROXY_URL || process.env.PROXY_URL || "direct",
      relay_provider: process.env.RELAY_PROVIDER || "local-10808",
      relay_base_url: process.env.RELAY_BASE_URL || "",
      relay_secret: process.env.RELAY_SECRET || crypto.randomBytes(32).toString("hex"),
      site_domain: process.env.SITE_DOMAIN || "",
      chunk_size_bytes: String(16 * 1024 * 1024),
    };
    const insertCfg = db.prepare("INSERT OR IGNORE INTO system_config(key, value) VALUES (?, ?)");
    for (const [k, v] of Object.entries(defaults)) {
      insertCfg.run(k, String(v));
    }

    const now = new Date().toISOString();
    const existingAdmin = db.prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1").get();
    if (!existingAdmin) {
      const adminUser = String(process.env.ADMIN_INIT_USER || "user").trim() || "user";
      const envAdminPw = String(process.env.ADMIN_INIT_PASSWORD || "").trim();
      const adminPw = envAdminPw || "password";
      const info = db
        .prepare(
          "INSERT OR IGNORE INTO users(id, username, password_hash, role, enabled, slot_id, created_at, updated_at) VALUES (?, ?, ?, 'admin', 1, NULL, ?, ?)"
        )
        .run(crypto.randomUUID(), adminUser, hashPassword(adminPw), now, now);
      if (info.changes > 0) {
        if (!envAdminPw || adminPw === "password") {
          console.warn(
            `[DB Bootstrap] [SECURITY WARNING] Initialized admin account "${adminUser}" using the default password. PLEASE CHANGE BOTH USERNAME AND PASSWORD IMMEDIATELY!`
          );
        } else if (adminUser === "user") {
          console.warn(
            `[DB Bootstrap] [SECURITY WARNING] Initialized admin account "${adminUser}" from ADMIN_INIT_PASSWORD (default username in use). PLEASE RENAME THE ADMIN USERNAME IMMEDIATELY!`
          );
        } else {
          console.log(`[DB Bootstrap] Initialized admin account "${adminUser}" from ADMIN_INIT_PASSWORD.`);
        }
      }
    }

    const slotCount = db.prepare("SELECT COUNT(*) as c FROM gemini_slots").get().c;
    if (slotCount === 0) {
      const slotId = "slot-" + crypto.randomBytes(4).toString("hex");
      const profileDir = path.join(SLOTS_DIR, slotId, "profile");
      fs.mkdirSync(profileDir, { recursive: true });
      const slotInfo = db
        .prepare(
          "INSERT OR IGNORE INTO gemini_slots(id, name, description, enabled, proxy_override, profile_dir, created_at, updated_at) VALUES (?, ?, ?, 1, '', ?, ?, ?)"
        )
        .run(slotId, "Gemini-Slot-1", "默认 Gemini 浏览器会话槽位 #1", profileDir, now, now);
      if (slotInfo.changes > 0) {
        db.prepare("UPDATE users SET slot_id = ? WHERE role = 'admin' AND slot_id IS NULL").run(slotId);
      }
    }

    // Optional Slave node pre-seeded connection key for zero-click Docker Compose cluster deployments
    const envSlaveKey = String(process.env.SLAVE_INIT_KEY || "").trim();
    if (NODE_TYPE === "slave" && envSlaveKey && envSlaveKey.length >= 12) {
      const keyCount = db.prepare("SELECT COUNT(*) as c FROM cluster_keys").get().c;
      if (keyCount === 0) {
        const keyHash = crypto.createHash("sha256").update(envSlaveKey).digest("hex");
        const prefix = envSlaveKey.length > 12 ? `${envSlaveKey.slice(0, 10)}...` : `${envSlaveKey.slice(0, 4)}...`;
        db.prepare(
          "INSERT OR IGNORE INTO cluster_keys(id, name, key_hash, key_prefix, enabled, created_at, last_used_at) VALUES (?, ?, ?, ?, 1, ?, '')"
        ).run("ck-" + crypto.randomBytes(4).toString("hex"), "环境变量初始化密钥", keyHash, prefix, now);
        console.log(`[DB Bootstrap] Seeded initial Slave cluster connection key from SLAVE_INIT_KEY (${prefix}).`);
      }
    }
    db.exec("COMMIT;");
  } catch (err) {
    try {
      db.exec("ROLLBACK;");
    } catch {}
    throw err;
  }
}

seedDefaults();

export const Paths = { DATA_DIR, DB_PATH, SLOTS_DIR };
