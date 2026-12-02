import { isAllowedGoogleUrl, sanitizeMediaFilename, sanitizeMimeType } from "./relay-provider.mjs";

/**
 * Local Text-Only Conversation Cache & Sync Store (Ubuntu LAN Engine).
 *
 * Policy:
 * - Stores ONLY lightweight text/Markdown/thinking/citations/canvas-text/metadata in local SQLite
 *   so users get <10ms instant sidebar & conversation opening (`Gemini -> Ubuntu`, `Ubuntu -> User`).
 * - STRICTLY ZERO binary files, images, videos, audio, or base64 data URLs stored on disk!
 * - Large offline files & media always stream live through the encrypted tunnel & public HTTPS gateway
 *   (`https://your-domain.example.com/api/gemini/media/:token` & `/generated-file`), using freshly re-signed tokens.
 * - Strictly enforces per-user isolation (`userId` + `slotId` + `cid`) and NEVER caches temporary chats.
 */

const MAX_CACHED_TEXT_BYTES = 2 * 1024 * 1024; // 2 MiB text cap per conversation
const MAX_CANVAS_TEXT_CHARS = 300_000;

function normalizeCid(raw) {
  return String(raw ?? "").trim().replace(/^c_/, "").trim();
}

export function isGenericConversationTitle(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return true;
  return /^(untitled chat|gemini|未命名对话|新对话)$/i.test(s);
}

export function deriveProvisionalTitleFromPrompt(prompt = "") {
  const clean = String(prompt ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return "新对话";
  return clean.length > 42 ? `${clean.slice(0, 42)}…` : clean;
}

function stripDataUrl(val) {
  const s = String(val ?? "").trim();
  if (!s || /^data:/i.test(s) || /^blob:/i.test(s)) return "";
  return s;
}

export function sanitizeTurnsForLocalTextCache(turns = [], mediaUrlMap = null) {
  if (!Array.isArray(turns)) return { turns: [], hasMedia: false };
  let hasMedia = false;

  const cleaned = turns.map((t, idx) => {
    const role = t?.role === "user" ? "user" : "model";
    const rawMedia = Array.isArray(t?.media) ? t.media : [];
    const media = rawMedia.map((m) => {
      hasMedia = true;
      const mid = String(m?.mediaId || m?.id || "").trim();
      const reg = mid && mediaUrlMap instanceof Map ? mediaUrlMap.get(mid) : null;
      const candidateUpstream = String(reg?.url || m?._upstreamUrl || "").trim();
      const safeUpstream = isAllowedGoogleUrl(candidateUpstream) ? candidateUpstream : "";
      return {
        mediaId: mid,
        kind: String(m?.kind || reg?.kind || "image"),
        name: sanitizeMediaFilename(m?.name || m?.filename || reg?.filename || "media"),
        mimeType: sanitizeMimeType(m?.mimeType || reg?.mimeType || "image/png"),
        size: Number.isFinite(Number(m?.size)) ? Number(m.size) : null,
        width: Number.isFinite(Number(m?.width)) ? Number(m.width) : null,
        height: Number.isFinite(Number(m?.height)) ? Number(m.height) : null,
        prompt: String(m?.prompt || ""),
        alt: String(m?.alt || ""),
        ...(safeUpstream ? { _upstreamUrl: safeUpstream } : {}),
      };
    });

    const rawAttachments = Array.isArray(t?.userAttachments) ? t.userAttachments : [];
    const userAttachments = rawAttachments.map((a) => {
      const mid = String(a?.mediaId || a?.id || "").trim();
      const reg = mid && mediaUrlMap instanceof Map ? mediaUrlMap.get(mid) : null;
      const candidateUpstream = String(reg?.url || a?._upstreamUrl || "").trim();
      const safeUpstream = isAllowedGoogleUrl(candidateUpstream) ? candidateUpstream : "";
      if (safeUpstream) hasMedia = true;
      return {
        mediaId: mid,
        kind: String(a?.kind || reg?.kind || "file"),
        name: sanitizeMediaFilename(a?.name || a?.filename || reg?.filename || "attachment"),
        mimeType: sanitizeMimeType(a?.mimeType || reg?.mimeType || "application/octet-stream"),
        size: Number.isFinite(Number(a?.size)) ? Number(a.size) : null,
        ...(safeUpstream ? { _upstreamUrl: safeUpstream } : {}),
      };
    });

    const rawFiles = Array.isArray(t?.generatedFiles) ? t.generatedFiles : [];
    const generatedFiles = rawFiles.map((f) => ({
      id: String(f?.id || ""),
      name: String(f?.name || f?.label || "file"),
      label: String(f?.label || f?.name || "file"),
      sizeLabel: String(f?.sizeLabel || ""),
      mimeType: String(f?.mimeType || "application/octet-stream"),
      kind: String(f?.kind || "file"),
      downloadHref: stripDataUrl(f?.downloadHref || ""),
    }));

    const rawCanvases = Array.isArray(t?.canvases) ? t.canvases : [];
    const canvases = rawCanvases.map((c) => {
      let content = String(c?.content ?? "");
      if (content.length > MAX_CANVAS_TEXT_CHARS) {
        content = content.slice(0, MAX_CANVAS_TEXT_CHARS);
      }
      return {
        canvasId: String(c?.canvasId || c?.id || ""),
        title: String(c?.title || ""),
        kind: String(c?.kind || "document"),
        language: String(c?.language || ""),
        isInteractive: Boolean(c?.isInteractive),
        openable: c?.openable !== false,
        content,
      };
    });

    const rawRichCards = Array.isArray(t?.richCards) ? t.richCards : [];
    const richCards = rawRichCards.map((rc) => ({
      ...rc,
      thumbnailUrl: stripDataUrl(rc?.thumbnailUrl || ""),
      streamThumbnailUrl: "",
    }));

    const thinking = t?.thinking && typeof t.thinking === "object"
      ? {
          title: String(t.thinking.title || ""),
          text: String(t.thinking.text || ""),
          steps: Array.isArray(t.thinking.steps) ? t.thinking.steps : [],
          durationSec: t.thinking.durationSec ?? null,
          isThinking: false,
        }
      : { title: "", text: "", steps: [], durationSec: null, isThinking: false };

    return {
      turnIndex: Number.isInteger(t?.turnIndex) ? t.turnIndex : idx,
      role,
      markdown: String(t?.markdown ?? ""),
      thinking,
      citations: Array.isArray(t?.citations) ? t.citations : [],
      richCards,
      media,
      generatedFiles,
      canvases,
      userAttachments,
      drafts: t?.drafts || { activeIndex: 0, totalCount: 1, canSwitch: false },
      feedbackState: String(t?.feedbackState || "none"),
      deepResearchPlan: t?.deepResearchPlan || null,
      actionConfirmation: t?.actionConfirmation || null,
      goalStatus: t?.goalStatus || null,
      turnActions: t?.turnActions || {
        canEdit: role === "user",
        canRedo: role === "model",
        canModify: role === "model",
        canShare: role === "model",
        canListen: role === "model",
      },
    };
  });

  return { turns: cleaned, hasMedia };
}

export function rehydrateCachedTurns(storedTurns = [], { runtime = null, userId = "", slotId = "" } = {}) {
  if (!Array.isArray(storedTurns)) return { turns: [], missingMediaSign: false };
  let missingMediaSign = false;

  const signOne = (item) => {
    const upstream = String(item?._upstreamUrl || "").trim();
    const { _upstreamUrl, ...publicItem } = item || {};
    if (!upstream || !isAllowedGoogleUrl(upstream)) {
      if (publicItem.kind === "image" || publicItem.kind === "video" || publicItem.kind === "audio") {
        missingMediaSign = true;
      }
      return { ...publicItem, streamUrl: "" };
    }
    if (typeof runtime?.signMediaToken === "function" && userId) {
      try {
        const signed = runtime.signMediaToken(userId, {
          slotId: slotId || runtime.slotId || "",
          url: upstream,
          kind: publicItem.kind === "video" || publicItem.kind === "audio" ? publicItem.kind : "image",
          filename: publicItem.name || "media",
          mimeType: publicItem.mimeType || "image/png",
        });
        const streamUrl = typeof signed === "string" ? signed : String(signed?.streamUrl || "");
        if (streamUrl) {
          return { ...publicItem, streamUrl };
        }
      } catch {}
    }
    missingMediaSign = true;
    return { ...publicItem, streamUrl: "" };
  };

  const turns = storedTurns.map((t) => ({
    ...t,
    media: Array.isArray(t?.media) ? t.media.map(signOne) : [],
    userAttachments: Array.isArray(t?.userAttachments)
      ? t.userAttachments.map((a) => {
          if (a?._upstreamUrl) return signOne(a);
          const { _upstreamUrl, ...rest } = a || {};
          return { ...rest, streamUrl: "" };
        })
      : [],
  }));

  return { turns, missingMediaSign };
}

export class LocalTextCacheStore {
  constructor(dbHandle, { enabled = true, nowFn = () => Date.now() } = {}) {
    this.db = dbHandle || null;
    this.enabled = Boolean(enabled && dbHandle && typeof dbHandle.exec === "function");
    this.nowFn = typeof nowFn === "function" ? nowFn : () => Date.now();
    if (this.enabled) {
      this._ensureSchema();
    }
  }

  _ensureSchema() {
    try {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS cached_conversation_lists (
          slot_id TEXT PRIMARY KEY,
          items_json TEXT NOT NULL DEFAULT '[]',
          pinned_json TEXT NOT NULL DEFAULT '[]',
          synced_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS cached_conversation_texts (
          slot_id TEXT NOT NULL,
          cid TEXT NOT NULL,
          user_id TEXT NOT NULL DEFAULT '',
          title TEXT NOT NULL DEFAULT '',
          turns_json TEXT NOT NULL DEFAULT '[]',
          task_meta_json TEXT NOT NULL DEFAULT '{}',
          has_media INTEGER NOT NULL DEFAULT 0,
          synced_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (slot_id, cid)
        );
        CREATE INDEX IF NOT EXISTS idx_cached_conv_texts_slot_updated
          ON cached_conversation_texts(slot_id, updated_at DESC);
      `);
    } catch {
      this.enabled = false;
    }
  }

  _buildTitleFallbackMap(slotId) {
    const map = new Map();
    if (!this.enabled) return map;
    const sid = String(slotId ?? "").trim();
    if (!sid) return map;
    try {
      const rows = this.db
        .prepare("SELECT cid, title, turns_json FROM cached_conversation_texts WHERE slot_id = ?")
        .all(sid);
      for (const r of rows) {
        const cid = normalizeCid(r?.cid);
        if (!cid) continue;
        const storedTitle = String(r?.title || "").trim();
        if (!isGenericConversationTitle(storedTitle)) {
          map.set(cid, storedTitle);
          continue;
        }
        try {
          const turns = JSON.parse(r?.turns_json || "[]");
          const firstUser = Array.isArray(turns) ? turns.find((t) => t?.role === "user" && String(t?.markdown || "").trim()) : null;
          if (firstUser) {
            map.set(cid, deriveProvisionalTitleFromPrompt(firstUser.markdown));
          }
        } catch {}
      }
    } catch {}
    return map;
  }

  resolveBetterTitle(slotId, cid, candidateTitle = "") {
    const clean = String(candidateTitle ?? "").trim();
    if (!isGenericConversationTitle(clean)) return clean;
    const sid = String(slotId ?? "").trim();
    const normCid = normalizeCid(cid);
    if (!this.enabled || !sid || !normCid) return clean || "新对话";
    try {
      const row = this.db
        .prepare("SELECT title, turns_json FROM cached_conversation_texts WHERE slot_id = ? AND cid = ?")
        .get(sid, normCid);
      if (row) {
        const storedTitle = String(row.title || "").trim();
        if (!isGenericConversationTitle(storedTitle)) return storedTitle;
        try {
          const turns = JSON.parse(row.turns_json || "[]");
          const firstUser = Array.isArray(turns) ? turns.find((t) => t?.role === "user" && String(t?.markdown || "").trim()) : null;
          if (firstUser) return deriveProvisionalTitleFromPrompt(firstUser.markdown);
        } catch {}
      }
    } catch {}
    return clean || "新对话";
  }

  saveConversationList(slotId, { items = [], pinnedItems = [] } = {}) {
    if (!this.enabled) return false;
    const sid = String(slotId ?? "").trim();
    if (!sid) return false;
    try {
      const now = this.nowFn();
      const titleFallbacks = this._buildTitleFallbackMap(sid);
      // Also preserve any existing non-generic title in previous cached list
      const prevRow = this.db
        .prepare("SELECT items_json, pinned_json FROM cached_conversation_lists WHERE slot_id = ?")
        .get(sid);
      if (prevRow) {
        try {
          for (const prev of [...JSON.parse(prevRow.items_json || "[]"), ...JSON.parse(prevRow.pinned_json || "[]")]) {
            const pcid = normalizeCid(prev?.cid || prev?.id);
            const ptitle = String(prev?.title || "").trim();
            if (pcid && !isGenericConversationTitle(ptitle) && !titleFallbacks.has(pcid)) {
              titleFallbacks.set(pcid, ptitle);
            }
          }
        } catch {}
      }

      const resolveItemTitle = (it) => {
        const cid = normalizeCid(it?.cid || it?.id);
        const incoming = String(it?.title || "").trim();
        if (!isGenericConversationTitle(incoming)) {
          // Real upstream title arrived from Google: also upgrade cached_conversation_texts title!
          try {
            this.db
              .prepare(
                `UPDATE cached_conversation_texts SET title = ?
                 WHERE slot_id = ? AND cid = ?`
              )
              .run(incoming.slice(0, 200), sid, cid);
          } catch {}
          return incoming.slice(0, 200);
        }
        return String(titleFallbacks.get(cid) || incoming || "新对话").slice(0, 200);
      };

      const safeItems = (Array.isArray(items) ? items : []).slice(0, 200).map((it) => ({
        cid: normalizeCid(it?.cid || it?.id),
        id: normalizeCid(it?.cid || it?.id),
        title: resolveItemTitle(it),
        pinned: Boolean(it?.pinned),
        updatedAt: it?.updatedAt ?? null,
        url: String(it?.url || ""),
        isTemp: false,
      })).filter((it) => it.cid);
      const safePinned = (Array.isArray(pinnedItems) ? pinnedItems : []).slice(0, 100).map((it) => ({
        cid: normalizeCid(it?.cid || it?.id),
        id: normalizeCid(it?.cid || it?.id),
        title: resolveItemTitle(it),
        pinned: true,
        updatedAt: it?.updatedAt ?? null,
        url: String(it?.url || ""),
        isTemp: false,
      })).filter((it) => it.cid);

      this.db
        .prepare(
          `INSERT INTO cached_conversation_lists(slot_id, items_json, pinned_json, synced_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(slot_id) DO UPDATE SET
             items_json = excluded.items_json,
             pinned_json = excluded.pinned_json,
             synced_at = excluded.synced_at`
        )
        .run(sid, JSON.stringify(safeItems), JSON.stringify(safePinned), now);
      return true;
    } catch {
      return false;
    }
  }

  upsertPendingConversation(slotId, cid, { userId = "", prompt = "", title = "", mode = "chat" } = {}) {
    if (!this.enabled) return false;
    const sid = String(slotId ?? "").trim();
    const normCid = normalizeCid(cid);
    if (!sid || !normCid) return false;
    try {
      const now = this.nowFn();
      const provisional = !isGenericConversationTitle(title)
        ? String(title).trim().slice(0, 200)
        : deriveProvisionalTitleFromPrompt(prompt);

      const list = this.getConversationList(sid) || { items: [], pinnedItems: [] };
      const existingPinned = list.pinnedItems.find((i) => normalizeCid(i?.cid) === normCid);
      const existingItem = list.items.find((i) => normalizeCid(i?.cid) === normCid);
      const bestTitle =
        !isGenericConversationTitle(existingPinned?.title)
          ? existingPinned.title
          : !isGenericConversationTitle(existingItem?.title)
            ? existingItem.title
            : provisional;

      if (!existingPinned) {
        const rest = list.items.filter((i) => normalizeCid(i?.cid) !== normCid);
        rest.unshift({
          cid: normCid,
          id: normCid,
          title: bestTitle,
          pinned: false,
          updatedAt: now,
          url: `https://gemini.google.com/app/${normCid}`,
          isTemp: false,
        });
        this.saveConversationList(sid, { items: rest, pinnedItems: list.pinnedItems });
      }

      const existingText = this.getRawConversationRecord(sid, normCid);
      if (!existingText || !Array.isArray(existingText.turns) || existingText.turns.length === 0) {
        const userTurn = {
          turnIndex: 0,
          role: "user",
          markdown: String(prompt ?? ""),
          thinking: { title: "", text: "", steps: [], durationSec: null, isThinking: false },
          citations: [],
          richCards: [],
          media: [],
          generatedFiles: [],
          canvases: [],
          userAttachments: [],
          drafts: { activeIndex: 0, totalCount: 1, canSwitch: false },
          feedbackState: "none",
          deepResearchPlan: null,
          actionConfirmation: null,
          goalStatus: null,
          turnActions: { canEdit: true, canRedo: false, canModify: false, canShare: false, canListen: false },
        };
        this.saveConversationText(sid, normCid, {
          userId,
          title: bestTitle,
          turns: [userTurn],
          taskMeta: mode === "task" ? { hasComputerUse: true, planStatusText: "Getting started", pendingConfirmation: false } : {},
        });
      }
      return true;
    } catch {
      return false;
    }
  }

  getConversationList(slotId) {
    if (!this.enabled) return null;
    const sid = String(slotId ?? "").trim();
    if (!sid) return null;
    try {
      const row = this.db
        .prepare("SELECT items_json, pinned_json, synced_at FROM cached_conversation_lists WHERE slot_id = ?")
        .get(sid);
      if (!row) return null;
      const rawItems = JSON.parse(row.items_json || "[]");
      const rawPinned = JSON.parse(row.pinned_json || "[]");
      const hasGeneric = [...(Array.isArray(rawItems) ? rawItems : []), ...(Array.isArray(rawPinned) ? rawPinned : [])]
        .some((it) => isGenericConversationTitle(it?.title));
      const fallbacks = hasGeneric ? this._buildTitleFallbackMap(sid) : null;
      const heal = (arr) =>
        (Array.isArray(arr) ? arr : []).map((it) => {
          const cid = normalizeCid(it?.cid || it?.id);
          if (fallbacks && isGenericConversationTitle(it?.title) && fallbacks.has(cid)) {
            return { ...it, title: fallbacks.get(cid) };
          }
          return it;
        });
      return {
        items: heal(rawItems),
        pinnedItems: heal(rawPinned),
        nextCursor: null,
        hasMore: false,
        syncedAt: Number(row.synced_at || 0),
        fromLocalTextCache: true,
      };
    } catch {
      return null;
    }
  }

  saveConversationText(
    slotId,
    cid,
    { userId = "", title = "", turns = [], taskMeta = null, mediaUrlMap = null } = {}
  ) {
    if (!this.enabled) return false;
    const sid = String(slotId ?? "").trim();
    const normCid = normalizeCid(cid);
    if (!sid || !normCid) return false;
    try {
      const { turns: safeTurns, hasMedia } = sanitizeTurnsForLocalTextCache(turns, mediaUrlMap);
      const turnsJson = JSON.stringify(safeTurns);
      if (Buffer.byteLength(turnsJson, "utf8") > MAX_CACHED_TEXT_BYTES) {
        return false;
      }
      const taskMetaJson = JSON.stringify(
        taskMeta && typeof taskMeta === "object"
          ? {
              hasComputerUse: Boolean(taskMeta.hasComputerUse),
              planStatusText: String(taskMeta.planStatusText || ""),
              pendingConfirmation: Boolean(taskMeta.pendingConfirmation),
            }
          : {}
      );
      const now = this.nowFn();
      const safeTitle = String(title || "").trim().slice(0, 200);
      const safeUid = String(userId || "").trim();
      this.db
        .prepare(
          `INSERT INTO cached_conversation_texts(slot_id, cid, user_id, title, turns_json, task_meta_json, has_media, synced_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(slot_id, cid) DO UPDATE SET
             user_id = CASE WHEN excluded.user_id <> '' THEN excluded.user_id ELSE cached_conversation_texts.user_id END,
             title = CASE WHEN excluded.title <> '' AND lower(excluded.title) <> 'untitled chat' THEN excluded.title ELSE COALESCE(NULLIF(cached_conversation_texts.title, ''), excluded.title) END,
             turns_json = excluded.turns_json,
             task_meta_json = excluded.task_meta_json,
             has_media = excluded.has_media,
             synced_at = excluded.synced_at,
             updated_at = excluded.updated_at`
        )
        .run(sid, normCid, safeUid, safeTitle, turnsJson, taskMetaJson, hasMedia ? 1 : 0, now, now);
      return true;
    } catch {
      return false;
    }
  }

  appendChatTurnText(slotId, cid, { userId = "", prompt = "", modelTurn = null, title = "", mediaUrlMap = null } = {}) {
    if (!this.enabled) return false;
    const sid = String(slotId ?? "").trim();
    const normCid = normalizeCid(cid);
    if (!sid || !normCid || !modelTurn) return false;
    try {
      const existing = this.getRawConversationRecord(sid, normCid);
      let prevTurns = Array.isArray(existing?.turns) ? [...existing.turns] : [];
      // If upsertPendingConversation already saved the pending user prompt turn at the tail, avoid duplicating it
      const lastPrev = prevTurns.length > 0 ? prevTurns[prevTurns.length - 1] : null;
      if (lastPrev && lastPrev.role === "user" && String(lastPrev.markdown || "").trim() === String(prompt ?? "").trim()) {
        prevTurns.pop();
      }
      const nextUserIdx = prevTurns.length;
      const userTurn = {
        turnIndex: nextUserIdx,
        role: "user",
        markdown: String(prompt ?? ""),
        thinking: { title: "", text: "", steps: [], durationSec: null, isThinking: false },
        citations: [],
        richCards: [],
        media: [],
        generatedFiles: [],
        canvases: [],
        userAttachments: [],
        drafts: { activeIndex: 0, totalCount: 1, canSwitch: false },
        feedbackState: "none",
        deepResearchPlan: null,
        actionConfirmation: null,
        goalStatus: null,
        turnActions: { canEdit: true, canRedo: false, canModify: false, canShare: false, canListen: false },
      };
      const normalizedModel = {
        ...modelTurn,
        turnIndex: nextUserIdx + 1,
        role: "model",
      };
      const merged = [...prevTurns, userTurn, normalizedModel];
      const hasTaskSteps = Array.isArray(normalizedModel?.thinking?.steps) && normalizedModel.thinking.steps.length > 0;
      const nextTaskMeta = existing?.taskMeta?.hasComputerUse
        ? { ...existing.taskMeta, planStatusText: normalizedModel?.goalStatus?.label || "Complete" }
        : hasTaskSteps
          ? { hasComputerUse: true, planStatusText: normalizedModel?.goalStatus?.label || "Complete", pendingConfirmation: false }
          : {};
      const resolvedTitle = !isGenericConversationTitle(title)
        ? String(title).trim().slice(0, 200)
        : !isGenericConversationTitle(existing?.title)
          ? existing.title
          : deriveProvisionalTitleFromPrompt(prompt);
      const saved = this.saveConversationText(sid, normCid, {
        userId: userId || existing?.userId || "",
        title: resolvedTitle,
        turns: merged,
        taskMeta: nextTaskMeta,
        mediaUrlMap,
      });
      // Ensure the conversation immediately exists at the top of cached_conversation_lists with a non-Untitled title
      if (saved) {
        const list = this.getConversationList(sid) || { items: [], pinnedItems: [] };
        const inPinned = list.pinnedItems.find((i) => normalizeCid(i?.cid) === normCid);
        if (!inPinned) {
          const existingListItem = list.items.find((i) => normalizeCid(i?.cid) === normCid);
          const listTitle = !isGenericConversationTitle(existingListItem?.title) ? existingListItem.title : resolvedTitle;
          const rest = list.items.filter((i) => normalizeCid(i?.cid) !== normCid);
          rest.unshift({
            cid: normCid,
            id: normCid,
            title: listTitle,
            pinned: false,
            updatedAt: this.nowFn(),
            url: `https://gemini.google.com/app/${normCid}`,
            isTemp: false,
          });
          this.saveConversationList(sid, { items: rest, pinnedItems: list.pinnedItems });
        }
      }
      return saved;
    } catch {
      return false;
    }
  }

  getRawConversationRecord(slotId, cid) {
    if (!this.enabled) return null;
    const sid = String(slotId ?? "").trim();
    const normCid = normalizeCid(cid);
    if (!sid || !normCid) return null;
    try {
      const row = this.db
        .prepare(
          "SELECT slot_id, cid, user_id, title, turns_json, task_meta_json, has_media, synced_at, updated_at FROM cached_conversation_texts WHERE slot_id = ? AND cid = ?"
        )
        .get(sid, normCid);
      if (!row) return null;
      return {
        slotId: row.slot_id,
        cid: row.cid,
        userId: row.user_id || "",
        title: row.title || "Gemini",
        turns: JSON.parse(row.turns_json || "[]"),
        taskMeta: JSON.parse(row.task_meta_json || "{}"),
        hasMedia: Boolean(row.has_media),
        syncedAt: Number(row.synced_at || 0),
        updatedAt: Number(row.updated_at || 0),
      };
    } catch {
      return null;
    }
  }

  getConversationForUser(slotId, cid, { userId = "", runtime = null } = {}) {
    const rec = this.getRawConversationRecord(slotId, cid);
    if (!rec || !Array.isArray(rec.turns) || rec.turns.length === 0) return null;
    const uid = String(userId || "").trim();
    if (rec.userId && uid && rec.userId !== uid) {
      return null;
    }
    const { turns, missingMediaSign } = rehydrateCachedTurns(rec.turns, {
      runtime,
      userId: uid,
      slotId: rec.slotId,
    });
    if (missingMediaSign) {
      // Fall back to live upstream extraction when a media URL was not yet captured for token re-signing
      return null;
    }
    const cachedList = this.getConversationList(slotId);
    const pinned = Boolean(cachedList?.pinnedItems?.some((p) => normalizeCid(p?.cid) === rec.cid));
    const listTitle =
      cachedList?.items?.find((i) => normalizeCid(i?.cid) === rec.cid)?.title ||
      cachedList?.pinnedItems?.find((i) => normalizeCid(i?.cid) === rec.cid)?.title ||
      "";
    const resolvedTitle =
      rec.title && !/^(gemini|untitled chat)$/i.test(rec.title)
        ? rec.title
        : listTitle || rec.title || "Gemini";

    return {
      cid: rec.cid,
      slotId: rec.slotId,
      title: resolvedTitle,
      pinned,
      isTemporary: false,
      isUpstreamGenerating: false,
      taskMeta: {
        hasComputerUse: Boolean(rec.taskMeta?.hasComputerUse),
        planStatusText: String(rec.taskMeta?.planStatusText || ""),
        pendingConfirmation: Boolean(rec.taskMeta?.pendingConfirmation),
      },
      turns,
      hasMedia: Boolean(rec.hasMedia),
      syncedAt: rec.syncedAt,
      fromLocalTextCache: true,
    };
  }

  updateCachedMediaUrls(slotId, cid, mediaUrlMap) {
    if (!this.enabled || !(mediaUrlMap instanceof Map) || mediaUrlMap.size === 0) return false;
    const rec = this.getRawConversationRecord(slotId, cid);
    if (!rec || !Array.isArray(rec.turns) || rec.turns.length === 0) return false;
    return this.saveConversationText(slotId, cid, {
      userId: rec.userId,
      title: rec.title,
      turns: rec.turns,
      taskMeta: rec.taskMeta,
      mediaUrlMap,
    });
  }

  updateTitle(slotId, cid, title) {
    if (!this.enabled) return false;
    const sid = String(slotId ?? "").trim();
    const normCid = normalizeCid(cid);
    const cleanTitle = String(title ?? "").trim().slice(0, 200);
    if (!sid || !normCid || !cleanTitle) return false;
    try {
      this.db
        .prepare("UPDATE cached_conversation_texts SET title = ?, updated_at = ? WHERE slot_id = ? AND cid = ?")
        .run(cleanTitle, this.nowFn(), sid, normCid);
      const list = this.getConversationList(sid);
      if (list) {
        const patchArr = (arr) => arr.map((it) => (normalizeCid(it?.cid) === normCid ? { ...it, title: cleanTitle } : it));
        this.saveConversationList(sid, {
          items: patchArr(list.items),
          pinnedItems: patchArr(list.pinnedItems),
        });
      }
      return true;
    } catch {
      return false;
    }
  }

  updatePinned(slotId, cid, pinned) {
    if (!this.enabled) return false;
    const sid = String(slotId ?? "").trim();
    const normCid = normalizeCid(cid);
    if (!sid || !normCid) return false;
    try {
      const list = this.getConversationList(sid);
      if (!list) return false;
      const inPinned = list.pinnedItems.find((i) => normalizeCid(i?.cid) === normCid);
      const inItems = list.items.find((i) => normalizeCid(i?.cid) === normCid);
      const target = inPinned || inItems;
      if (!target) return false;
      const restPinned = list.pinnedItems.filter((i) => normalizeCid(i?.cid) !== normCid);
      const restItems = list.items.filter((i) => normalizeCid(i?.cid) !== normCid);
      if (pinned) {
        restPinned.unshift({ ...target, pinned: true });
      } else {
        restItems.unshift({ ...target, pinned: false });
      }
      this.saveConversationList(sid, { items: restItems, pinnedItems: restPinned });
      return true;
    } catch {
      return false;
    }
  }

  deleteConversation(slotId, cid) {
    if (!this.enabled) return false;
    const sid = String(slotId ?? "").trim();
    const normCid = normalizeCid(cid);
    if (!sid || !normCid) return false;
    try {
      this.db.prepare("DELETE FROM cached_conversation_texts WHERE slot_id = ? AND cid = ?").run(sid, normCid);
      const list = this.getConversationList(sid);
      if (list) {
        this.saveConversationList(sid, {
          items: list.items.filter((i) => normalizeCid(i?.cid) !== normCid),
          pinnedItems: list.pinnedItems.filter((i) => normalizeCid(i?.cid) !== normCid),
        });
      }
      return true;
    } catch {
      return false;
    }
  }

  getCachedCidsNeedingSync(slotId, candidateCids = [], { staleAfterMs = 15 * 60_000, maxCount = 2 } = {}) {
    if (!this.enabled) return [];
    const sid = String(slotId ?? "").trim();
    if (!sid || !Array.isArray(candidateCids) || candidateCids.length === 0) return [];
    const now = this.nowFn();
    const out = [];
    for (const raw of candidateCids) {
      const cid = normalizeCid(raw);
      if (!cid) continue;
      const row = this.db
        .prepare("SELECT title, synced_at, turns_json FROM cached_conversation_texts WHERE slot_id = ? AND cid = ?")
        .get(sid, cid);
      if (
        !row ||
        !row.turns_json ||
        row.turns_json === "[]" ||
        /^untitled chat$/i.test(String(row.title || "").trim()) ||
        now - Number(row.synced_at || 0) >= staleAfterMs
      ) {
        out.push(cid);
        if (out.length >= maxCount) break;
      }
    }
    return out;
  }
}

export function createLocalTextCacheStore(dbHandle, opts = {}) {
  return new LocalTextCacheStore(dbHandle, opts);
}
