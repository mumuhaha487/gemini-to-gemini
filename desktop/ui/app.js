(function () {
  const invoke = window.__TAURI__?.core?.invoke;
  const listen = window.__TAURI__?.event?.listen;

  const els = {
    statusPill: document.getElementById("status-pill"),
    serverLabel: document.getElementById("server-label"),
    btnPause: document.getElementById("btn-pause"),
    btnWebBridge: document.getElementById("btn-web-bridge"),
    btnSettings: document.getElementById("btn-settings"),
    btnCloseDrawer: document.getElementById("btn-close-drawer"),
    drawer: document.getElementById("drawer-overlay"),
    inpServerUrl: document.getElementById("inp-server-url"),
    inpImportJson: document.getElementById("inp-import-json"),
    btnParseJson: document.getElementById("btn-parse-json"),
    inpHostId: document.getElementById("inp-host-id"),
    inpDeviceName: document.getElementById("inp-device-name"),
    inpHostSecret: document.getElementById("inp-host-secret"),
    inpHostSalt: document.getElementById("inp-host-salt"),
    inpWorkspaceDir: document.getElementById("inp-workspace-dir"),
    btnBrowseWs: document.getElementById("btn-browse-ws"),
    selPerm: document.getElementById("sel-permission-mode"),
    selTransport: document.getElementById("sel-transport-mode"),
    btnSave: document.getElementById("btn-save"),
    btnTestHb: document.getElementById("btn-test-hb"),
    feedback: document.getElementById("feedback-msg"),
    cacheCount: document.getElementById("cache-count"),
    logList: document.getElementById("log-list"),
  };

  let latestState = null;
  let formHydrated = false;
  let formDirty = false;
  let busySave = false;
  let busyHb = false;
  let busyPause = false;

  const watchedInputs = [
    els.inpServerUrl,
    els.inpHostId,
    els.inpDeviceName,
    els.inpHostSecret,
    els.inpHostSalt,
    els.inpWorkspaceDir,
    els.selPerm,
    els.selTransport,
  ];
  for (const inp of watchedInputs) {
    if (inp) {
      inp.addEventListener("input", () => { formDirty = true; });
      inp.addEventListener("change", () => { formDirty = true; });
    }
  }

  function setFeedback(text, kind) {
    els.feedback.textContent = text || "";
    els.feedback.className = "feedback-msg" + (kind === "ok" ? " is-ok" : kind === "err" ? " is-err" : "");
  }

  function applyState(snap) {
    if (!snap) return;
    latestState = snap;
    const cfg = snap.config || {};
    const wk = snap.worker || {};

    els.serverLabel.textContent = cfg.server_url || "未配置服务器";
    els.drawer.classList.toggle("is-hidden", !snap.drawer_open);
    els.btnCloseDrawer.style.display = snap.configured ? "inline-flex" : "none";

    if (cfg.paused) {
      els.statusPill.textContent = "已暂停接入";
      els.statusPill.className = "status-pill is-paused";
      els.btnPause.textContent = "恢复接入";
    } else if (wk.connected) {
      els.statusPill.textContent = "桥接在线 · HTTP长轮询";
      els.statusPill.className = "status-pill is-online";
      els.btnPause.textContent = "暂停接入";
    } else {
      els.statusPill.textContent = cfg.has_host_secret ? "桥接重连中" : "未绑定主机";
      els.statusPill.className = "status-pill is-offline";
      els.btnPause.textContent = "暂停接入";
    }

    if (!formHydrated) {
      formHydrated = true;
      formDirty = false;
      els.inpServerUrl.value = cfg.server_url || "";
      els.inpHostId.value = cfg.host_id || "";
      els.inpDeviceName.value = cfg.device_name || "";
      els.inpWorkspaceDir.value = cfg.workspace_dir || "";
      els.selPerm.value = cfg.permission_mode || "workspace_standard";
      els.selTransport.value = cfg.transport_mode || "http_poll";
      els.inpHostSecret.placeholder = cfg.has_host_secret
        ? "已通过 Windows DPAPI 加密保存（留空保持不变）"
        : "粘贴 Host Secret（保存即加密）";
      els.inpHostSalt.placeholder = cfg.has_secret_salt
        ? "已配置双向 HMAC 盐值（留空保持不变）"
        : "32 位十六进制盐值（可选但强烈建议）";
    }

    els.cacheCount.textContent = String(wk.cached_idempotency_count || 0);
    const logs = Array.isArray(wk.logs) ? wk.logs : [];
    if (logs.length === 0) {
      els.logList.textContent = wk.last_error ? `最近状态：${wk.last_error}` : "暂无本机桥接执行记录";
    } else {
      els.logList.innerHTML = "";
      for (const l of logs.slice(0, 30)) {
        const div = document.createElement("div");
        div.className = "log-item";
        div.textContent = `[${l.timestamp}] ${l.action} · ${l.status} (${l.duration_ms}ms) · ${l.summary}`;
        els.logList.appendChild(div);
      }
    }
  }

  els.btnSettings.addEventListener("click", async () => {
    if (!invoke) return;
    const nextOpen = !(latestState && latestState.drawer_open);
    const snap = await invoke("set_drawer_open", { open: nextOpen });
    applyState(snap);
  });

  els.btnCloseDrawer.addEventListener("click", async () => {
    if (!invoke) return;
    const snap = await invoke("set_drawer_open", { open: false });
    applyState(snap);
  });

  els.btnWebBridge.addEventListener("click", async () => {
    if (!invoke) return;
    try {
      await invoke("navigate_remote_path", { hashPath: "#/bridge" });
    } catch (e) {
      setFeedback(String(e), "err");
    }
  });

  els.btnPause.addEventListener("click", async () => {
    if (!invoke || !latestState || busyPause) return;
    busyPause = true;
    els.btnPause.disabled = true;
    try {
      const nextPaused = !Boolean(latestState.config?.paused);
      const snap = await invoke("toggle_bridge_pause", { paused: nextPaused });
      applyState(snap);
    } catch (e) {
      setFeedback(String(e), "err");
    } finally {
      busyPause = false;
      els.btnPause.disabled = false;
    }
  });

  if (els.btnBrowseWs) {
    els.btnBrowseWs.addEventListener("click", async () => {
      if (!invoke) return;
      els.btnBrowseWs.disabled = true;
      try {
        const picked = await invoke("pick_workspace_dir");
        if (picked) {
          els.inpWorkspaceDir.value = picked;
          formDirty = true;
          setFeedback("已选择授权工作目录，请点击「保存并加密应用」生效", "ok");
        }
      } catch (e) {
        setFeedback(String(e), "err");
      } finally {
        els.btnBrowseWs.disabled = false;
      }
    });
  }

  els.btnParseJson.addEventListener("click", () => {
    const raw = els.inpImportJson.value.trim();
    if (!raw) {
      setFeedback("请先粘贴网页端导出的绑定配置 JSON", "err");
      return;
    }
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        setFeedback("JSON 顶层必须是对象（请直接复制网页端绑定配置 JSON）", "err");
        return;
      }
      const serverUrl = parsed.serverUrl || parsed.server_url || "";
      const hostId = parsed.hostId || parsed.host_id || "";
      const hostSecret = parsed.hostSecret || parsed.host_secret || "";
      const hostSecretSalt = parsed.hostSecretSalt || parsed.host_secret_salt || "";
      const deviceName = parsed.deviceName || parsed.device_name || "";
      const workspaceDir = parsed.workspaceDir || parsed.workspace_dir || "";
      const permMode = parsed.permissionMode || parsed.permission_mode || "";

      if (!serverUrl && !hostId && !hostSecret && !hostSecretSalt) {
        setFeedback("未在 JSON 中识别到有效的 hostId / hostSecret / serverUrl 字段", "err");
        return;
      }
      if (serverUrl && !els.inpServerUrl.value.trim()) els.inpServerUrl.value = String(serverUrl);
      else if (serverUrl) els.inpServerUrl.value = String(serverUrl);
      if (hostId) els.inpHostId.value = String(hostId);
      if (hostSecret) els.inpHostSecret.value = String(hostSecret);
      if (hostSecretSalt) els.inpHostSalt.value = String(hostSecretSalt);
      if (deviceName) els.inpDeviceName.value = String(deviceName);
      if (workspaceDir) els.inpWorkspaceDir.value = String(workspaceDir);
      if (["read_only", "workspace_standard", "full_unrestricted"].includes(permMode)) {
        els.selPerm.value = permMode;
      }
      formDirty = true;
      setFeedback("已解析绑定配置，请点击「保存并加密应用」", "ok");
    } catch {
      setFeedback("JSON 格式无效，请检查粘贴内容是否完整", "err");
    }
  });

  els.btnSave.addEventListener("click", async () => {
    if (!invoke || busySave) return;
    busySave = true;
    els.btnSave.disabled = true;
    setFeedback("正在通过 Windows DPAPI 加密保存…");
    try {
      const snap = await invoke("save_desktop_settings", {
        payload: {
          server_url: els.inpServerUrl.value.trim(),
          host_id: els.inpHostId.value.trim(),
          host_secret_plaintext: els.inpHostSecret.value.trim() || null,
          host_secret_salt: els.inpHostSalt.value.trim() || null,
          device_name: els.inpDeviceName.value.trim() || null,
          workspace_dir: els.inpWorkspaceDir.value.trim(),
          permission_mode: els.selPerm.value,
          transport_mode: els.selTransport.value,
        },
      });
      els.inpHostSecret.value = "";
      els.inpHostSalt.value = "";
      formHydrated = false;
      formDirty = false;
      applyState(snap);
      setFeedback("配置已保存，根密钥已由 Windows DPAPI 加密保护", "ok");
    } catch (e) {
      setFeedback(String(e), "err");
    } finally {
      busySave = false;
      els.btnSave.disabled = false;
    }
  });

  els.btnTestHb.addEventListener("click", async () => {
    if (!invoke || busyHb) return;
    if (formDirty) {
      setFeedback("检测到未保存的修改，请先点击「保存并加密应用」再测试连通性", "err");
      return;
    }
    busyHb = true;
    els.btnTestHb.disabled = true;
    setFeedback("正在探测 Master 连通性…");
    try {
      const msg = await invoke("test_bridge_heartbeat");
      setFeedback(String(msg), "ok");
    } catch (e) {
      setFeedback(String(e), "err");
    } finally {
      busyHb = false;
      els.btnTestHb.disabled = false;
    }
  });

  async function boot() {
    if (!invoke) return;
    const snap = await invoke("get_desktop_state");
    applyState(snap);
    if (listen) {
      await listen("desktop:state", (ev) => applyState(ev.payload));
    }
  }

  void boot();
})();
