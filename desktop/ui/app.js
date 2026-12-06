(function () {
  const invoke = window.__TAURI__?.core?.invoke;
  const listen = window.__TAURI__?.event?.listen;
  const logic = window.GeminiDesktopFormLogic;

  const els = {
    statusPill: document.getElementById("status-pill"),
    serverLabel: document.getElementById("server-label"),
    topbarErrorChip: document.getElementById("topbar-error-chip"),
    btnPause: document.getElementById("btn-pause"),
    btnWebBridge: document.getElementById("btn-web-bridge"),
    btnSettings: document.getElementById("btn-settings"),
    globalErrorBar: document.getElementById("global-error-bar"),
    globalErrorText: document.getElementById("global-error-text"),
    btnGlobalRetry: document.getElementById("btn-global-retry"),
    btnGlobalOpenSettings: document.getElementById("btn-global-open-settings"),
    btnCloseDrawer: document.getElementById("btn-close-drawer"),
    drawer: document.getElementById("drawer-overlay"),
    configStatusCard: document.getElementById("config-status-card"),
    configStatusBadge: document.getElementById("config-status-badge"),
    configStatusTitle: document.getElementById("config-status-title"),
    configStatusDesc: document.getElementById("config-status-desc"),
    configStatusActions: document.getElementById("config-status-actions"),
    btnRetryWorkspace: document.getElementById("btn-retry-workspace"),
    btnReloadConfig: document.getElementById("btn-reload-config"),
    btnBackupReset: document.getElementById("btn-backup-reset"),
    btnOpenConfigDir: document.getElementById("btn-open-config-dir"),
    inpServerUrl: document.getElementById("inp-server-url"),
    serverSwitchNotice: document.getElementById("server-switch-notice"),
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
    saveResults: document.getElementById("save-results"),
    localSaveStatus: document.getElementById("local-save-status"),
    remoteSyncStatus: document.getElementById("remote-sync-status"),
    cacheCount: document.getElementById("cache-count"),
    logList: document.getElementById("log-list"),
    diagPanel: document.getElementById("diag-panel"),
    btnRefreshDiag: document.getElementById("btn-refresh-diag"),
    btnCopyDiag: document.getElementById("btn-copy-diag"),
    diagCopyMsg: document.getElementById("diag-copy-msg"),
    diagOutput: document.getElementById("diag-output"),
  };

  const editTracker = logic.createImportEditTracker();

  let latestState = null;
  let formHydrated = false;
  let formDirty = false;
  let busySave = false;
  let busyHb = false;
  let busyPause = false;
  let retryAction = null;
  let lastGlobalError = "";
  let uiClickCount = 0;

  function rectDto(el) {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      x: Math.round(r.left),
      y: Math.round(r.top),
      w: Math.round(r.width),
      h: Math.round(r.height),
      visible: r.width > 0 && r.height > 0 && !el.classList.contains("is-hidden"),
    };
  }

  function syncTopOffsetAndBannerHeight() {
    const barVisible = !els.globalErrorBar.classList.contains("is-hidden");
    const barH = barVisible ? Math.ceil(els.globalErrorBar.getBoundingClientRect().height || 40) : 0;
    document.documentElement.style.setProperty("--top-offset", `${44 + barH}px`);
    if (invoke) {
      invoke("set_error_banner_height", { heightPx: barH }).catch(() => {});
    }
  }

  function reportUiDiagnostics() {
    if (!invoke) return;
    const payload = {
      ui_click_count: uiClickCount,
      drawer_hidden: els.drawer.classList.contains("is-hidden"),
      drawer_rect: rectDto(els.drawer),
      close_btn_visible: rectDto(els.btnCloseDrawer)?.visible || false,
      close_btn_disabled: Boolean(els.btnCloseDrawer.disabled),
      web_bridge_disabled: Boolean(els.btnWebBridge.disabled),
      global_error_visible: !els.globalErrorBar.classList.contains("is-hidden"),
      global_error_text: els.globalErrorText.textContent || "",
      topbar_error_visible: !els.topbarErrorChip.classList.contains("is-hidden"),
      status_pill_text: els.statusPill.textContent || "",
      config_status_visible: !els.configStatusCard.classList.contains("is-hidden"),
      config_status_badge: els.configStatusBadge.textContent || "",
      local_save_text: els.localSaveStatus.textContent || "",
      remote_sync_text: els.remoteSyncStatus.textContent || "",
      server_switch_notice: els.serverSwitchNotice.textContent || "",
      transport_selected: els.selTransport.value,
      wss_option_disabled: Boolean(
        els.selTransport.querySelector('option[value="wss"]')?.disabled
      ),
      rects: {
        btn_settings: rectDto(els.btnSettings),
        status_pill: rectDto(els.statusPill),
        btn_close_drawer: rectDto(els.btnCloseDrawer),
        btn_global_retry: rectDto(els.btnGlobalRetry),
        topbar_error_chip: rectDto(els.topbarErrorChip),
        btn_save: rectDto(els.btnSave),
        btn_parse_json: rectDto(els.btnParseJson),
        btn_backup_reset: rectDto(els.btnBackupReset),
        btn_reload_config: rectDto(els.btnReloadConfig),
        inp_server_url: rectDto(els.inpServerUrl),
        inp_import_json: rectDto(els.inpImportJson),
        inp_host_id: rectDto(els.inpHostId),
        inp_device_name: rectDto(els.inpDeviceName),
        inp_workspace_dir: rectDto(els.inpWorkspaceDir),
      },
      // Non-secret form snapshot for verifying import + manual edit
      form_values: {
        server_url: els.inpServerUrl.value,
        host_id: els.inpHostId.value,
        device_name: els.inpDeviceName.value,
        workspace_dir: els.inpWorkspaceDir.value,
        permission_mode: els.selPerm.value,
        transport_mode: els.selTransport.value,
        has_secret_input: Boolean(els.inpHostSecret.value.trim()),
        has_import_text: Boolean(els.inpImportJson.value.trim()),
      },
      tracker: editTracker.debugState(),
    };
    invoke("record_ui_diagnostics", { uiState: payload }).catch(() => {});
  }

  function showGlobalError(message, retryFn) {
    lastGlobalError = String(message || "发生未知错误");
    retryAction = typeof retryFn === "function" ? retryFn : null;
    els.globalErrorText.textContent = lastGlobalError;
    els.globalErrorBar.classList.remove("is-hidden");
    els.topbarErrorChip.classList.remove("is-hidden");
    els.btnGlobalRetry.classList.toggle("is-hidden", !retryAction);
    syncTopOffsetAndBannerHeight();
    reportUiDiagnostics();
  }

  function clearGlobalError() {
    lastGlobalError = "";
    retryAction = null;
    els.globalErrorText.textContent = "";
    els.globalErrorBar.classList.add("is-hidden");
    els.topbarErrorChip.classList.add("is-hidden");
    syncTopOffsetAndBannerHeight();
    reportUiDiagnostics();
  }

  function setSaveResults(localText, localKind, remoteText, remoteKind) {
    const hasAny = Boolean(localText || remoteText);
    els.saveResults.classList.toggle("is-hidden", !hasAny);

    if (localText) {
      els.localSaveStatus.classList.remove("is-hidden");
      els.localSaveStatus.textContent = localText;
      els.localSaveStatus.className =
        "result-row" +
        (localKind === "ok" ? " is-ok" : localKind === "warn" ? " is-warn" : localKind === "err" ? " is-err" : "");
    } else {
      els.localSaveStatus.classList.add("is-hidden");
      els.localSaveStatus.textContent = "";
    }

    if (remoteText) {
      els.remoteSyncStatus.classList.remove("is-hidden");
      els.remoteSyncStatus.textContent = remoteText;
      els.remoteSyncStatus.className =
        "result-row" +
        (remoteKind === "ok" ? " is-ok" : remoteKind === "warn" ? " is-warn" : remoteKind === "err" ? " is-err" : "");
    } else {
      els.remoteSyncStatus.classList.add("is-hidden");
      els.remoteSyncStatus.textContent = "";
    }
    reportUiDiagnostics();
  }

  function getFormValues() {
    return {
      serverUrl: els.inpServerUrl.value,
      hostId: els.inpHostId.value,
      hostSecret: els.inpHostSecret.value,
      hostSecretSalt: els.inpHostSalt.value,
      deviceName: els.inpDeviceName.value,
      workspaceDir: els.inpWorkspaceDir.value,
      permMode: els.selPerm.value,
      transportMode: els.selTransport.value,
    };
  }

  function writeFormValues(v) {
    els.inpServerUrl.value = v.serverUrl || "";
    els.inpHostId.value = v.hostId || "";
    els.inpHostSecret.value = v.hostSecret || "";
    els.inpHostSalt.value = v.hostSecretSalt || "";
    els.inpDeviceName.value = v.deviceName || "";
    els.inpWorkspaceDir.value = v.workspaceDir || "";
    if (["read_only", "workspace_standard", "full_unrestricted"].includes(v.permMode)) {
      els.selPerm.value = v.permMode;
    }
    els.selTransport.value = "http_poll";
  }

  function updateServerSwitchNotice() {
    const cfg = latestState?.config || {};
    const notice = logic.computeServerSwitchNotice({
      currentServerInput: els.inpServerUrl.value,
      boundServerOrigin: cfg.bound_server_origin || cfg.server_url || "",
      hasStoredSecret: Boolean(cfg.has_host_secret),
      newSecretInput: els.inpHostSecret.value,
    });
    if (notice) {
      els.serverSwitchNotice.textContent = notice;
      els.serverSwitchNotice.classList.remove("is-hidden");
    } else {
      els.serverSwitchNotice.textContent = "";
      els.serverSwitchNotice.classList.add("is-hidden");
    }
  }

  const watchedFieldBindings = [
    [els.inpServerUrl, "serverUrl"],
    [els.inpHostId, "hostId"],
    [els.inpDeviceName, "deviceName"],
    [els.inpHostSecret, "hostSecret"],
    [els.inpHostSalt, "hostSecretSalt"],
    [els.inpWorkspaceDir, "workspaceDir"],
    [els.selPerm, "permMode"],
    [els.selTransport, "transportMode"],
  ];

  for (const [el, fieldKey] of watchedFieldBindings) {
    if (!el) continue;
    const onEdit = () => {
      formDirty = true;
      editTracker.markFieldEdited(fieldKey);
      if (fieldKey === "serverUrl" || fieldKey === "hostSecret") {
        updateServerSwitchNotice();
      }
      reportUiDiagnostics();
    };
    el.addEventListener("input", onEdit);
    el.addEventListener("change", onEdit);
  }

  function renderConfigStatusCard(snap) {
    const rep = snap.config_report || { status: "first_run", error: "", config_path: "" };
    const st = rep.status || "first_run";
    const card = els.configStatusCard;
    card.className = "card config-status-card";
    els.btnBackupReset.classList.add("is-hidden");
    els.configStatusActions.classList.add("is-hidden");
    if (els.btnRetryWorkspace) els.btnRetryWorkspace.classList.add("is-hidden");

    if (st === "corrupt") {
      card.classList.add("is-corrupt");
      els.configStatusBadge.textContent = "配置损坏";
      els.configStatusTitle.textContent = "检测到配置文件损坏，原文件已原样保留（未自动覆盖）";
      els.configStatusDesc.textContent =
        `${rep.error || "配置文件解析失败"}。文件路径：${rep.config_path || ""}。` +
        `您可先打开目录检查原文件后点「重新读取配置」，或点「备份损坏文件并重置」（保存新配置前也会自动生成 .bak 备份）。`;
      els.configStatusActions.classList.remove("is-hidden");
      els.btnBackupReset.classList.remove("is-hidden");
      return;
    }

    if (st === "unreadable") {
      card.classList.add("is-unreadable");
      els.configStatusBadge.textContent = "配置不可读";
      els.configStatusTitle.textContent = "无法读取现有配置文件（非首次启动）";
      els.configStatusDesc.textContent =
        `${rep.error || "读取配置文件遇到权限或 I/O 异常"}。文件路径：${rep.config_path || ""}。` +
        `请检查文件权限或占用状态后点击「重新读取配置」，避免盲目覆盖原配置。`;
      els.configStatusActions.classList.remove("is-hidden");
      return;
    }

    if (st === "first_run") {
      card.classList.add("is-first-run");
      els.configStatusBadge.textContent = "首次启动";
      els.configStatusTitle.textContent = "欢迎使用 Gemini Desktop — 请先完成基础配置";
      els.configStatusDesc.textContent =
        `当前尚未创建配置文件（${rep.config_path || ""}）。请填写公网服务器地址后点击「保存并加密应用」即可进入工作台。`;
      return;
    }

    if (rep.secret_unreadable) {
      card.classList.add("is-warn");
      els.configStatusBadge.textContent = "密钥需重新绑定";
      els.configStatusTitle.textContent = "已保存的 DPAPI 主机根密钥无法在当前环境解密";
      els.configStatusDesc.textContent =
        "配置文件结构正常，但加密根密钥可能来自其他 Windows 账户或已被破坏。请在下方重新粘贴 Host Secret 或进入工作台重新绑定本机。";
      els.configStatusActions.classList.remove("is-hidden");
      return;
    }

    if (snap.remote_workspace_status === "load_failed" || (snap.configured && snap.remote_error)) {
      card.classList.add("is-corrupt");
      els.configStatusBadge.textContent = "工作台离线";
      els.configStatusTitle.textContent = "远程工作台暂不可达，已保留本地配置页面";
      els.configStatusDesc.textContent =
        snap.remote_error ||
        "无法连接到已配置的服务器地址；请检查网络或启动服务后点击「重试连接工作台」。";
      els.configStatusActions.classList.remove("is-hidden");
      if (els.btnRetryWorkspace) els.btnRetryWorkspace.classList.remove("is-hidden");
      return;
    }

    if (
      snap.configured &&
      !snap.has_usable_workspace &&
      (snap.remote_workspace_status === "loading" ||
        snap.remote_workspace_status === "window_created")
    ) {
      card.classList.add("is-first-run");
      els.configStatusBadge.textContent = "连接中";
      els.configStatusTitle.textContent = "正在连接并加载远程工作台…";
      els.configStatusDesc.textContent =
        "待页面确认加载完成后「进入工作台」将自动可用；您现在也可以随时修改配置。";
      return;
    }

    if (rep.transport_coerced) {
      card.classList.add("is-warn");
      els.configStatusBadge.textContent = "通道已自动规范";
      els.configStatusTitle.textContent = "历史配置中的 WSS 选项已自动切换为 HTTP 长轮询";
      els.configStatusDesc.textContent =
        "当前版本仅内置 HTTP 长轮询通道（POST /api/bridge/poll），已自动兼容运行。";
      return;
    }

    card.classList.add("is-hidden");
  }

  function applyState(snap) {
    if (!snap) return;
    latestState = snap;
    const cfg = snap.config || {};
    const wk = snap.worker || {};
    const rep = snap.config_report || {};
    const hasWorkspace = Boolean(snap.has_usable_workspace);
    const effectiveDrawerOpen = hasWorkspace ? Boolean(snap.drawer_open) : true;

    els.serverLabel.textContent = cfg.server_url || "未配置服务器";
    els.drawer.classList.toggle("is-hidden", !effectiveDrawerOpen);

    // Frontend guard: NEVER allow closing the sole configuration page when no usable workspace exists!
    els.btnCloseDrawer.classList.toggle("is-hidden", !hasWorkspace);
    els.btnCloseDrawer.disabled = !hasWorkspace;
    els.btnWebBridge.disabled = !hasWorkspace;
    // Group1-#1: Disable Pause toggle when config is Corrupt, Unreadable, or unconfigured FirstRun
    const configUnhealthy =
      rep.status === "corrupt" || rep.status === "unreadable" || !snap.configured;
    els.btnPause.disabled = busyPause || configUnhealthy;

    if (rep.status === "corrupt") {
      els.statusPill.textContent = "配置损坏 · 点此恢复";
      els.statusPill.className = "status-pill is-error";
      els.btnPause.textContent = "暂停接入";
    } else if (rep.status === "unreadable") {
      els.statusPill.textContent = "配置不可读 · 点此查看";
      els.statusPill.className = "status-pill is-error";
      els.btnPause.textContent = "暂停接入";
    } else if (cfg.paused && cfg.pause_sync_pending) {
      els.statusPill.textContent = "已本地暂停 · 待远端同步";
      els.statusPill.className = "status-pill is-error";
      els.btnPause.textContent = "恢复接入";
    } else if (!cfg.paused && cfg.pause_sync_pending) {
      els.statusPill.textContent = "已本地恢复 · 待远端同步";
      els.statusPill.className = "status-pill is-error";
      els.btnPause.textContent = "暂停接入";
    } else if (cfg.paused) {
      els.statusPill.textContent =
        cfg.pause_source === "remote" ? "已由远端暂停" : "已暂停接入";
      els.statusPill.className = "status-pill is-paused";
      els.btnPause.textContent = "恢复接入";
    } else if (snap.remote_workspace_status === "load_failed") {
      els.statusPill.textContent = "工作台离线 · 点此重试";
      els.statusPill.className = "status-pill is-error";
      els.btnPause.textContent = "暂停接入";
    } else if (wk.connected) {
      els.statusPill.textContent = "桥接在线 · HTTP长轮询";
      els.statusPill.className = "status-pill is-online";
      els.btnPause.textContent = "暂停接入";
    } else if (cfg.credentials_bound_to_current_server) {
      els.statusPill.textContent = "桥接离线 · 重连中";
      els.statusPill.className = "status-pill is-paused";
      els.btnPause.textContent = "暂停接入";
    } else {
      els.statusPill.textContent = "未绑定本机 · 点此配置";
      els.statusPill.className = "status-pill is-unbound";
      els.btnPause.textContent = "暂停接入";
    }

    renderConfigStatusCard(snap);

    if (snap.native_error) {
      showGlobalError(`原生窗口/WebView 操作失败：${snap.native_error}`, () => openSettingsDrawer("retry_native"));
    } else if (snap.pause_sync_error) {
      showGlobalError(
        `本地暂停/恢复状态已保存，但远端同步失败（不会被旧轮询撤销）：${snap.pause_sync_error}`,
        () => retryPauseSync()
      );
    } else if (snap.remote_error) {
      showGlobalError(`远程工作台连接失败：${snap.remote_error}`, () => retryRemoteWorkspace());
    } else if (lastGlobalError && retryAction) {
      clearGlobalError();
    }

    if (!formHydrated || !formDirty) {
      formHydrated = true;
      els.inpServerUrl.value = cfg.server_url || "";
      els.inpHostId.value = cfg.host_id || "";
      els.inpDeviceName.value = cfg.device_name || "";
      els.inpWorkspaceDir.value = cfg.workspace_dir || "";
      els.selPerm.value = cfg.permission_mode || "workspace_standard";
      els.selTransport.value = "http_poll";
      els.inpHostSecret.placeholder = cfg.credentials_bound_to_current_server
        ? "已通过 Windows DPAPI 加密保存（留空保持当前服务器密钥不变）"
        : "粘贴 Host Secret（保存即通过 DPAPI 加密）";
      els.inpHostSalt.placeholder = cfg.has_secret_salt
        ? "已配置双向 HMAC 盐值（留空保持不变）"
        : "32 位十六进制盐值（可选但强烈建议）";
      updateServerSwitchNotice();
    }

    els.cacheCount.textContent = String(wk.cached_idempotency_count || 0);
    const logs = Array.isArray(wk.logs) ? wk.logs : [];
    if (logs.length === 0) {
      els.logList.textContent = wk.last_error
        ? `最近状态：${wk.last_error}`
        : "暂无本机桥接执行记录";
    } else {
      els.logList.innerHTML = "";
      for (const l of logs.slice(0, 30)) {
        const div = document.createElement("div");
        div.className = "log-item";
        div.textContent = `[${l.timestamp}] ${l.action} · ${l.status} (${l.duration_ms}ms) · ${l.summary}`;
        els.logList.appendChild(div);
      }
    }

    reportUiDiagnostics();
  }

  // Requirement 1: ALWAYS open settings; repeated clicks MUST NEVER close it!
  async function openSettingsDrawer(source) {
    uiClickCount += 1;
    if (!invoke) {
      showGlobalError("Tauri IPC 通道未初始化，无法打开设置页面。", () => openSettingsDrawer(source));
      return;
    }
    try {
      const snap = await invoke("set_drawer_open", { open: true, source });
      clearGlobalError();
      applyState(snap);
    } catch (e) {
      showGlobalError(`打开本机桥接设置失败：${String(e)}`, () => openSettingsDrawer(source));
    }
  }

  async function closeSettingsDrawer(source) {
    uiClickCount += 1;
    if (!latestState || !latestState.has_usable_workspace) {
      showGlobalError("当前尚无可用的远程工作台，无法关闭唯一的配置页面。", null);
      reportUiDiagnostics();
      return;
    }
    if (!invoke) {
      showGlobalError("Tauri IPC 通道未初始化，无法切换至工作台。", () => closeSettingsDrawer(source));
      return;
    }
    try {
      const snap = await invoke("set_drawer_open", { open: false, source });
      clearGlobalError();
      applyState(snap);
    } catch (e) {
      showGlobalError(`切换至工作台失败：${String(e)}`, () => closeSettingsDrawer(source));
    }
  }

  els.statusPill.addEventListener("click", () => {
    void openSettingsDrawer("status_pill");
  });

  els.btnSettings.addEventListener("click", () => {
    void openSettingsDrawer("btn_settings");
  });

  els.btnCloseDrawer.addEventListener("click", () => {
    void closeSettingsDrawer("btn_close_drawer");
  });

  els.btnGlobalRetry.addEventListener("click", () => {
    uiClickCount += 1;
    if (typeof retryAction === "function") {
      void retryAction();
    } else {
      void boot();
    }
  });

  els.topbarErrorChip.addEventListener("click", () => {
    uiClickCount += 1;
    if (typeof retryAction === "function") {
      void retryAction();
    } else {
      void openSettingsDrawer("topbar_error_chip");
    }
  });

  els.btnGlobalOpenSettings.addEventListener("click", () => {
    void openSettingsDrawer("global_error_bar");
  });

  els.btnWebBridge.addEventListener("click", async () => {
    uiClickCount += 1;
    if (!latestState || !latestState.has_usable_workspace) {
      showGlobalError("尚未配置可用服务器，请先保存服务器地址后再进入令牌管理。", null);
      return;
    }
    if (!invoke) {
      showGlobalError("Tauri IPC 通道未初始化。", () => els.btnWebBridge.click());
      return;
    }
    try {
      const snap = await invoke("navigate_remote_path", { hashPath: "#/bridge" });
      clearGlobalError();
      applyState(snap);
    } catch (e) {
      showGlobalError(`打开令牌管理失败：${String(e)}`, () => els.btnWebBridge.click());
    }
  });

  els.btnPause.addEventListener("click", async () => {
    uiClickCount += 1;
    if (!invoke || !latestState || busyPause) return;
    busyPause = true;
    els.btnPause.disabled = true;
    try {
      const nextPaused = !Boolean(latestState.config?.paused);
      const snap = await invoke("toggle_bridge_pause", { paused: nextPaused });
      clearGlobalError();
      applyState(snap);
    } catch (e) {
      showGlobalError(`切换暂停状态失败：${String(e)}`, () => els.btnPause.click());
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
          editTracker.markFieldEdited("workspaceDir");
          setSaveResults("已选择授权工作目录，请点击「保存并加密应用」写入配置。", "ok", "", "");
        }
      } catch (e) {
        setSaveResults(`选择目录失败：${String(e)}`, "err", "", "");
      } finally {
        els.btnBrowseWs.disabled = false;
      }
    });
  }

  function applyImportBoxToForm(rawText, { silentEmpty = false } = {}) {
    const res = editTracker.applyImportNow(rawText, getFormValues());
    if (!res.ok) {
      if (!(silentEmpty && res.empty)) {
        setSaveResults(`导入解析失败：${res.error}`, "err", "", "");
      }
      return false;
    }
    writeFormValues(res.nextValues);
    formDirty = true;
    updateServerSwitchNotice();
    setSaveResults(
      "已自动填充绑定配置；您可以直接点击「保存并加密应用」，也可先手工修改任意字段后再保存。",
      "ok",
      "",
      ""
    );
    return true;
  }

  els.btnParseJson.addEventListener("click", () => {
    applyImportBoxToForm(els.inpImportJson.value);
  });

  els.inpImportJson.addEventListener("input", () => {
    editTracker.markImportInput(els.inpImportJson.value);
  });

  // Auto-parse immediately on paste; subsequent manual field edits are NEVER overwritten on Save!
  els.inpImportJson.addEventListener("paste", () => {
    setTimeout(() => {
      if (els.inpImportJson.value.trim()) {
        applyImportBoxToForm(els.inpImportJson.value, { silentEmpty: true });
      }
    }, 20);
  });

  els.btnSave.addEventListener("click", async () => {
    uiClickCount += 1;
    if (!invoke) {
      showGlobalError("Tauri IPC 通道未初始化，无法保存配置。", null);
      return;
    }
    if (busySave) return;

    // Requirement 2: preserve "paste then directly click Save", while NEVER overwriting manual edits after import!
    const resolved = editTracker.resolveForSave(els.inpImportJson.value, getFormValues());
    if (!resolved.ok) {
      setSaveResults(`导入解析失败：${resolved.error}`, "err", "本地未保存，已跳过远端同步。", "warn");
      return;
    }
    if (resolved.appliedUnparsed) {
      writeFormValues(resolved.values);
      updateServerSwitchNotice();
    }

    const v = resolved.values;
    const saveStartVersion = editTracker.currentVersion();
    busySave = true;
    els.btnSave.disabled = true;
    setSaveResults("本地保存：正在加密并原子写入配置文件…", "", "远端同步：等待本地保存完成…", "");

    try {
      const result = await invoke("save_desktop_settings", {
        payload: {
          server_url: String(v.serverUrl || "").trim(),
          host_id: String(v.hostId || "").trim(),
          host_secret_plaintext: String(v.hostSecret || "").trim() || null,
          host_secret_salt: String(v.hostSecretSalt || "").trim() || null,
          device_name: String(v.deviceName || "").trim() || null,
          workspace_dir: String(v.workspaceDir || "").trim(),
          permission_mode: v.permMode || "workspace_standard",
          transport_mode: "http_poll",
        },
      });

      let concurrentNotice = "";
      if (result.local_ok) {
        clearGlobalError();
        const liveNow = { ...getFormValues(), importJson: els.inpImportJson.value };
        const merged = logic.mergeSavedSnapshotWithConcurrentEdits({
          saveStartVersion,
          tracker: editTracker,
          liveForm: liveNow,
          savedConfig: result.snapshot?.config || {},
        });
        writeFormValues(merged.nextValues);
        els.inpImportJson.value = merged.nextValues.importJson;
        if (merged.hasConcurrentEdits) {
          // Group1-#5: Preserve new edits typed/picked while Save IPC was in flight & keep dirty state!
          formHydrated = true;
          formDirty = true;
          concurrentNotice = `（保存期间检测到新的未保存修改：${merged.editedLabels.join("、")}，已完整保留，请再次点击保存生效）`;
          updateServerSwitchNotice();
          applyState(result.snapshot);
        } else {
          editTracker.reset();
          formHydrated = false;
          formDirty = false;
          applyState(result.snapshot);
        }
      } else if (result.snapshot) {
        applyState(result.snapshot);
      }

      const localPrefix = result.local_ok ? "本地保存成功：" : "本地保存失败：";
      const localKind = result.local_ok ? (concurrentNotice ? "warn" : "ok") : "err";
      const remotePrefix = !result.remote_attempted
        ? "远端同步（已跳过）："
        : result.remote_ok
        ? "远端同步成功："
        : "远端同步失败：";
      const remoteKind = !result.remote_attempted ? "warn" : result.remote_ok ? "ok" : "err";

      setSaveResults(
        `${localPrefix}${result.local_message || ""}${concurrentNotice}`,
        localKind,
        `${remotePrefix}${result.remote_message || ""}`,
        remoteKind
      );
    } catch (e) {
      showGlobalError(`保存配置 IPC 调用失败：${String(e)}`, () => els.btnSave.click());
      setSaveResults(
        `本地保存失败（IPC 异常）：${String(e)}`,
        "err",
        "远端同步（已跳过）：本地保存未完成。",
        "warn"
      );
    } finally {
      busySave = false;
      els.btnSave.disabled = false;
      reportUiDiagnostics();
    }
  });

  els.btnTestHb.addEventListener("click", async () => {
    if (!invoke || busyHb) return;
    if (formDirty) {
      setSaveResults(
        "检测到未保存的表单修改，请先点击「保存并加密应用」再测试连通性。",
        "warn",
        "",
        ""
      );
      return;
    }
    busyHb = true;
    els.btnTestHb.disabled = true;
    setSaveResults("", "", "远端同步：正在探测 Master 心跳连通性…", "");
    try {
      const msg = await invoke("test_bridge_heartbeat");
      setSaveResults("", "", `远端连通性正常：${String(msg)}`, "ok");
    } catch (e) {
      setSaveResults("", "", `远端连通性失败：${String(e)}`, "err");
    } finally {
      busyHb = false;
      els.btnTestHb.disabled = false;
    }
  });

  async function retryRemoteWorkspace() {
    uiClickCount += 1;
    if (!invoke) return;
    if (els.btnRetryWorkspace) els.btnRetryWorkspace.disabled = true;
    try {
      const snap = await invoke("retry_remote_workspace");
      applyState(snap);
      if (snap && snap.configured && !snap.has_usable_workspace && !snap.remote_error) {
        scheduleBootWorkspaceResync(snap);
      }
    } catch (e) {
      showGlobalError(`重试连接工作台失败：${String(e)}`, () => retryRemoteWorkspace());
    } finally {
      if (els.btnRetryWorkspace) els.btnRetryWorkspace.disabled = false;
    }
  }

  async function retryPauseSync() {
    uiClickCount += 1;
    if (!invoke) return;
    try {
      const snap = await invoke("retry_pause_sync");
      applyState(snap);
    } catch (e) {
      showGlobalError(`重试同步暂停状态失败：${String(e)}`, () => retryPauseSync());
    }
  }

  if (els.btnRetryWorkspace) {
    els.btnRetryWorkspace.addEventListener("click", () => {
      void retryRemoteWorkspace();
    });
  }

  els.btnReloadConfig.addEventListener("click", async () => {
    uiClickCount += 1;
    if (!invoke) return;
    try {
      const snap = await invoke("reload_desktop_config");
      clearGlobalError();
      formHydrated = false;
      formDirty = false;
      editTracker.reset();
      applyState(snap);
      setSaveResults("已重新从磁盘读取配置文件。", "ok", "", "");
    } catch (e) {
      showGlobalError(`重新读取配置失败：${String(e)}`, () => els.btnReloadConfig.click());
    }
  });

  els.btnBackupReset.addEventListener("click", async () => {
    uiClickCount += 1;
    if (!invoke) return;
    els.btnBackupReset.disabled = true;
    try {
      const res = await invoke("backup_and_reset_config");
      clearGlobalError();
      els.inpImportJson.value = "";
      els.inpHostSecret.value = "";
      els.inpHostSalt.value = "";
      editTracker.reset();
      formHydrated = false;
      formDirty = false;
      applyState(res.snapshot);
      setSaveResults(`本地恢复完成：${res.message}`, "ok", "", "");
    } catch (e) {
      showGlobalError(`备份并重置配置失败：${String(e)}`, () => els.btnBackupReset.click());
    } finally {
      els.btnBackupReset.disabled = false;
    }
  });

  els.btnOpenConfigDir.addEventListener("click", async () => {
    if (!invoke) return;
    try {
      const dir = await invoke("open_config_dir");
      setSaveResults(`已打开配置目录：${dir}`, "ok", "", "");
    } catch (e) {
      showGlobalError(`打开配置目录失败：${String(e)}`, null);
    }
  });

  async function refreshDiagnosticsPanel() {
    if (!invoke) {
      els.diagOutput.textContent = "Tauri IPC 不可用，无法采集后端诊断信息。";
      return;
    }
    try {
      const diag = await invoke("get_diagnostics");
      els.diagOutput.textContent = JSON.stringify(diag, null, 2);
    } catch (e) {
      els.diagOutput.textContent = `获取诊断信息失败：${String(e)}`;
    }
  }

  els.btnRefreshDiag.addEventListener("click", () => {
    void refreshDiagnosticsPanel();
  });

  els.diagPanel.addEventListener("toggle", () => {
    if (els.diagPanel.open) {
      void refreshDiagnosticsPanel();
    }
  });

  els.btnCopyDiag.addEventListener("click", async () => {
    await refreshDiagnosticsPanel();
    try {
      await navigator.clipboard.writeText(els.diagOutput.textContent || "");
      els.diagCopyMsg.textContent = "已复制诊断 JSON 到剪贴板";
      setTimeout(() => {
        els.diagCopyMsg.textContent = "";
      }, 2500);
    } catch (e) {
      els.diagCopyMsg.textContent = `复制失败：${String(e)}`;
    }
  });

  let eventBound = false;
  let bootSyncTimer = null;

  function scheduleBootWorkspaceResync(snap) {
    if (bootSyncTimer) {
      clearTimeout(bootSyncTimer);
      bootSyncTimer = null;
    }
    // If config is valid & has server_url, wait for async remote WebView mount to settle and resync state cleanly
    if (snap && snap.configured && !snap.has_usable_workspace && !snap.remote_error) {
      bootSyncTimer = setTimeout(async () => {
        bootSyncTimer = null;
        if (!invoke) return;
        try {
          const fresh = await invoke("get_desktop_state");
          applyState(fresh);
          if (fresh && fresh.configured && !fresh.has_usable_workspace && !fresh.remote_error) {
            scheduleBootWorkspaceResync(fresh);
          }
        } catch {}
      }, 250);
    }
  }

  async function boot() {
    if (!invoke) {
      showGlobalError("桌面端初始化失败：未检测到 Tauri IPC 运行时（window.__TAURI__ 缺失）。", () => boot());
      return;
    }
    try {
      // Register event listener BEFORE initial invoke so no boot-time `desktop:state` update can ever be missed!
      if (listen && !eventBound) {
        await listen("desktop:state", (ev) => applyState(ev.payload));
        eventBound = true;
      }
      const snap = await invoke("get_desktop_state");
      applyState(snap);
      if (lastGlobalError) clearGlobalError();
      scheduleBootWorkspaceResync(snap);
    } catch (e) {
      showGlobalError(`桌面端初始化 IPC 失败：${String(e)}`, () => boot());
    }
  }

  let scrollTimer = null;
  els.drawer.addEventListener("scroll", () => {
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => reportUiDiagnostics(), 60);
  });

  window.addEventListener("resize", () => {
    syncTopOffsetAndBannerHeight();
    reportUiDiagnostics();
  });

  void boot();
})();
