(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.GeminiDesktopFormLogic = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const TRACKED_FIELDS = [
    "serverUrl",
    "hostId",
    "hostSecret",
    "hostSecretSalt",
    "deviceName",
    "workspaceDir",
    "permMode",
    "transportMode",
  ];

  function isLocalOrLanHost(host) {
    const h = String(host || "")
      .trim()
      .replace(/^\[/, "")
      .replace(/\]$/, "")
      .toLowerCase();
    if (
      h === "localhost" ||
      h === "127.0.0.1" ||
      h === "::1" ||
      h.endsWith(".local") ||
      h.endsWith(".lan")
    ) {
      return true;
    }
    const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (m) {
      const a = Number(m[1]);
      const b = Number(m[2]);
      if (a === 10 || a === 127) return true;
      if (a === 192 && b === 168) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
    }
    return false;
  }

  function normalizeClientOrigin(rawUrl) {
    const trimmed = String(rawUrl || "").trim();
    if (!trimmed) return "";
    let withScheme = trimmed;
    const lower = trimmed.toLowerCase();
    if (!lower.startsWith("http://") && !lower.startsWith("https://")) {
      if (trimmed.includes("://")) return "";
      const hostPart = trimmed.split(/[/?#]/)[0].split("@").pop() || "";
      const bareHost = hostPart.startsWith("[")
        ? hostPart.split("]")[0]
        : hostPart.split(":")[0];
      const scheme = isLocalOrLanHost(bareHost) ? "http" : "https";
      withScheme = `${scheme}://${trimmed}`;
    }
    try {
      const u = new URL(withScheme);
      if (u.protocol !== "http:" && u.protocol !== "https:") return "";
      if (!u.hostname || !u.origin || u.origin === "null") return "";
      return u.origin.replace(/\/+$/, "");
    } catch {
      return "";
    }
  }

  function parseBindingInputText(rawText) {
    const raw = String(rawText || "").trim();
    if (!raw) {
      return {
        ok: false,
        empty: true,
        error: "请先粘贴网页端导出的绑定配置 JSON 或密钥文本",
      };
    }

    const jsonCandidates = [raw];
    const braceStart = raw.indexOf("{");
    const braceEnd = raw.lastIndexOf("}");
    if (braceStart >= 0 && braceEnd > braceStart) {
      jsonCandidates.push(raw.slice(braceStart, braceEnd + 1));
    }
    for (const cand of jsonCandidates) {
      try {
        const parsed = JSON.parse(cand);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const data = {
            serverUrl: String(parsed.serverUrl || parsed.server_url || "").trim(),
            hostId: String(parsed.hostId || parsed.host_id || "").trim(),
            hostSecret: String(parsed.hostSecret || parsed.host_secret || "").trim(),
            hostSecretSalt: String(
              parsed.hostSecretSalt || parsed.host_secret_salt || ""
            ).trim(),
            deviceName: String(parsed.deviceName || parsed.device_name || "").trim(),
            workspaceDir: String(
              parsed.workspaceDir || parsed.workspace_dir || ""
            ).trim(),
            permMode: String(
              parsed.permissionMode || parsed.permission_mode || ""
            ).trim(),
          };
          if (
            data.serverUrl ||
            data.hostId ||
            data.hostSecret ||
            data.hostSecretSalt
          ) {
            return { ok: true, data };
          }
        }
      } catch {
        // fallback to next candidate / KV parser
      }
    }

    const pick = (re) => {
      const m = raw.match(re);
      return m ? String(m[1] || "").trim() : "";
    };
    const kv = {
      serverUrl: pick(/Server\s*URL\s*[:：]\s*(\S+)/i),
      hostId: pick(/Host\s*ID\s*[:：]\s*(\S+)/i),
      hostSecret: pick(/Host\s*Secret\s*[:：]\s*(\S+)/i),
      hostSecretSalt: pick(/Secret\s*Salt\s*[:：]\s*(\S+)/i),
      deviceName: pick(/(?:Device|Device\s*Name)\s*[:：]\s*([^\r\n]+)/i),
      workspaceDir: pick(/(?:Workspace(?:\s*Dir)?|授权工作目录)\s*[:：]\s*([^\r\n]+)/i),
      permMode: pick(/Permission\s*Mode\s*[:：]\s*(\S+)/i),
    };
    if (kv.hostId || kv.hostSecret || kv.hostSecretSalt) {
      return { ok: true, data: kv };
    }
    return {
      ok: false,
      empty: false,
      error: "未识别到有效的绑定配置 JSON 或 Host ID / Host Secret 字段，请检查粘贴内容",
    };
  }

  function applyParsedFields(baseValues, parsedData, predicate) {
    const next = { ...baseValues };
    const allow = (key) => (typeof predicate === "function" ? predicate(key) : true);
    if (parsedData.serverUrl && allow("serverUrl")) next.serverUrl = parsedData.serverUrl;
    if (parsedData.hostId && allow("hostId")) next.hostId = parsedData.hostId;
    if (parsedData.hostSecret && allow("hostSecret")) next.hostSecret = parsedData.hostSecret;
    if (parsedData.hostSecretSalt && allow("hostSecretSalt")) {
      next.hostSecretSalt = parsedData.hostSecretSalt;
    }
    if (parsedData.deviceName && allow("deviceName")) next.deviceName = parsedData.deviceName;
    if (parsedData.workspaceDir && allow("workspaceDir")) {
      next.workspaceDir = parsedData.workspaceDir;
    }
    if (
      ["read_only", "workspace_standard", "full_unrestricted"].includes(
        parsedData.permMode
      ) &&
      allow("permMode")
    ) {
      next.permMode = parsedData.permMode;
    }
    return next;
  }

  /**
   * Tracks monotonic edit sequence across import textarea vs individual form fields.
   * Guarantees:
   * 1. "Paste and click Save directly" parses & saves imported fields cleanly.
   * 2. "Import JSON then manually edit any field then Save" ALWAYS keeps the user's manual edits.
   * 3. "Manually edit field then paste NEW JSON then Save" respects the newer paste.
   * Always obeys "last user edit per field wins".
   */
  function createImportEditTracker() {
    let seq = 0;
    let importSeq = 0;
    let lastAppliedImportText = "";
    let fieldEditSeq = Object.create(null);

    return {
      currentVersion() {
        return seq;
      },

      getFieldsEditedAfter(version) {
        const threshold = Number(version) || 0;
        const out = [];
        for (const key of Object.keys(fieldEditSeq)) {
          if (fieldEditSeq[key] > threshold) out.push(key);
        }
        if (importSeq > threshold) out.push("importJson");
        return out;
      },

      markImportInput(rawText) {
        const trimmed = String(rawText || "").trim();
        if (trimmed !== lastAppliedImportText) {
          seq += 1;
          importSeq = seq;
        }
      },

      markFieldEdited(fieldKey) {
        if (!TRACKED_FIELDS.includes(fieldKey)) return;
        seq += 1;
        fieldEditSeq[fieldKey] = seq;
      },

      applyImportNow(rawText, currentValues) {
        const trimmed = String(rawText || "").trim();
        const res = parseBindingInputText(trimmed);
        if (!res.ok) return res;
        seq += 1;
        importSeq = seq;
        lastAppliedImportText = trimmed;
        const nextValues = applyParsedFields(currentValues, res.data, (fieldKey) => {
          fieldEditSeq[fieldKey] = seq;
          return true;
        });
        return { ok: true, data: res.data, nextValues };
      },

      resolveForSave(importRawText, currentValues) {
        const trimmed = String(importRawText || "").trim();
        // If import textarea is empty OR was ALREADY applied, DO NOT re-parse or overwrite manual edits!
        if (!trimmed || trimmed === lastAppliedImportText) {
          return {
            ok: true,
            appliedUnparsed: false,
            values: { ...currentValues },
          };
        }
        // Unapplied text exists in import textarea (e.g., pasted & immediately clicked Save):
        const res = parseBindingInputText(trimmed);
        if (!res.ok) {
          return { ok: false, appliedUnparsed: false, error: res.error };
        }
        // If markImportInput wasn't called (e.g. programmatic value set), treat import as newer than untouched fields
        const effectiveImportSeq = importSeq > 0 ? importSeq : seq + 1;
        const merged = applyParsedFields(
          currentValues,
          res.data,
          (fieldKey) => effectiveImportSeq >= (fieldEditSeq[fieldKey] || 0)
        );
        lastAppliedImportText = trimmed;
        return {
          ok: true,
          appliedUnparsed: true,
          values: merged,
        };
      },

      reset() {
        seq = 0;
        importSeq = 0;
        lastAppliedImportText = "";
        fieldEditSeq = Object.create(null);
      },

      debugState() {
        return {
          seq,
          importSeq,
          hasAppliedImport: Boolean(lastAppliedImportText),
          editedFields: Object.keys(fieldEditSeq),
        };
      },
    };
  }

  function computeServerSwitchNotice({
    currentServerInput,
    boundServerOrigin,
    hasStoredSecret,
    newSecretInput,
  }) {
    const nextOrigin = normalizeClientOrigin(currentServerInput);
    const bound = normalizeClientOrigin(boundServerOrigin);
    if (!nextOrigin || !bound) return "";
    if (nextOrigin.toLowerCase() === bound.toLowerCase()) return "";
    if (String(newSecretInput || "").trim()) {
      return `服务器来源将从 ${bound} 切换为 ${nextOrigin}，保存时将使用下方新填写的凭据重新绑定。`;
    }
    if (hasStoredSecret) {
      return `检测到服务器来源将从 ${bound} 切换为 ${nextOrigin}：为防止凭据串用，保存时会自动清空旧服务器的主机凭据（请在新服务器重新绑定或粘贴新服务器的绑定 JSON）。`;
    }
    return `服务器来源将切换为 ${nextOrigin}。`;
  }

  const FIELD_LABELS = Object.freeze({
    serverUrl: "公网服务器地址",
    hostId: "Host ID",
    hostSecret: "Host Secret",
    hostSecretSalt: "Secret Salt",
    deviceName: "设备名称",
    workspaceDir: "默认授权工作目录",
    permMode: "权限档位",
    transportMode: "传输通道",
    importJson: "绑定配置导入框",
  });

  function mergeSavedSnapshotWithConcurrentEdits({
    saveStartVersion = 0,
    tracker,
    liveForm = {},
    savedConfig = {},
  } = {}) {
    const editedKeys =
      tracker && typeof tracker.getFieldsEditedAfter === "function"
        ? tracker.getFieldsEditedAfter(saveStartVersion)
        : [];
    const editedSet = new Set(editedKeys);
    const hasConcurrentEdits = editedSet.size > 0;

    const pick = (key, fromSaved) => (editedSet.has(key) ? liveForm[key] : fromSaved);

    const nextValues = {
      serverUrl: pick("serverUrl", savedConfig.server_url || ""),
      hostId: pick("hostId", savedConfig.host_id || ""),
      hostSecret: editedSet.has("hostSecret") ? liveForm.hostSecret || "" : "",
      hostSecretSalt: editedSet.has("hostSecretSalt") ? liveForm.hostSecretSalt || "" : "",
      deviceName: pick("deviceName", savedConfig.device_name || ""),
      workspaceDir: pick("workspaceDir", savedConfig.workspace_dir || ""),
      permMode: pick("permMode", savedConfig.permission_mode || "workspace_standard"),
      transportMode: "http_poll",
      importJson: editedSet.has("importJson") ? liveForm.importJson || "" : "",
    };

    const editedLabels = editedKeys.map((k) => FIELD_LABELS[k] || k);
    return {
      hasConcurrentEdits,
      editedKeys,
      editedLabels,
      nextValues,
    };
  }

  return {
    TRACKED_FIELDS,
    normalizeClientOrigin,
    parseBindingInputText,
    createImportEditTracker,
    computeServerSwitchNotice,
    mergeSavedSnapshotWithConcurrentEdits,
  };
});
