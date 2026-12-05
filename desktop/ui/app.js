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
      els.inpServerUrl.value = cfg.server_url || "";
      els.inpHostId.value = cfg.host_id || "";
      els.inpDeviceName.value = cfg.device_name || "";
      els.inpWorkspaceDir.value = cfg.workspace_dir || "";
      els.selPerm.value = cfg.permission_mode || "workspace_standard";
      els.selTransport.value = cfg.transport_mode || "http_poll";
      els.inpHostSecret.placeholder = cfg.has_host_secret
        ? "已通过 Windows DPAPI 加密保存（留空保持不变）"
        : "粘贴 Host Secret（保存即加密）";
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
    if (!invoke || !latestState) return;
    const nextPaused = !Boolean(latestState.config?.paused);
    const snap = await invoke("toggle_bridge_pause", { paused: nextPaused });
    applyState(snap);
  });

  els.btnParseJson.addEventListener("click", () => {
    try {
      const parsed = JSON.parse(els.inpImportJson.value.trim());
      if (parsed.hostId) els.inpHostId.value = parsed.hostId;
      if (parsed.hostSecret) els.inpHostSecret.value = parsed.hostSecret;
      if (parsed.hostSecretSalt) els.inpHostSalt.value = parsed.hostSecretSalt;
      if (parsed.deviceName) els.inpDeviceName.value = parsed.deviceName;
      if (parsed.workspaceDir) els.inpWorkspaceDir.value = parsed.workspaceDir;
      setFeedback("已解析绑定配置，请点击「保存并加密应用」", "ok");
    } catch {
      setFeedback("JSON 格式无效，请检查粘贴内容", "err");
    }
  });

  els.btnSave.addEventListener("click", async () => {
    if (!invoke) return;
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
      formHydrated = false;
      applyState(snap);
      setFeedback("配置已保存，根密钥已由 Windows DPAPI 加密保护", "ok");
    } catch (e) {
      setFeedback(String(e), "err");
    }
  });

  els.btnTestHb.addEventListener("click", async () => {
    if (!invoke) return;
    setFeedback("正在探测 Master 连通性…");
    try {
      const msg = await invoke("test_bridge_heartbeat");
      setFeedback(String(msg), "ok");
    } catch (e) {
      setFeedback(String(e), "err");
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
