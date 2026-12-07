/**
 * Auto-Approval Policy & Card Classifier (Zero-Dependency, Deterministic).
 *
 * Classifies Gemini upstream confirmation / consent / permission / plan cards
 * into 6 user-configurable categories while strictly protecting user-decision
 * prompts (elicitation forms, follow-up chips, multi-option choices, login walls)
 * from ever being auto-clicked.
 */

export const AUTO_APPROVAL_MODES = Object.freeze([
  "off",
  "local_only",
  "standard",
  "all",
  "custom",
]);

export const AUTO_APPROVAL_CATEGORY_KEYS = Object.freeze([
  "localBridge",
  "vmCommands",
  "plugins",
  "browserActuation",
  "externalSideEffects",
  "plans",
]);

export const AUTO_APPROVAL_CATEGORY_META = Object.freeze({
  localBridge: Object.freeze({
    key: "localBridge",
    label: "本机桥接操控",
    shortLabel: "本机桥接",
    riskTag: "本机",
    description: "自动同意通过本地桥接操控本机电脑的 Allow 按钮（/api/bridge/*、/bridge-console、本地文件与终端指令）。",
  }),
  vmCommands: Object.freeze({
    key: "vmCommands",
    label: "终端命令与脚本执行",
    shortLabel: "终端命令",
    riskTag: "命令",
    description: "自动同意 Gemini Task 运行命令（Run Command / remy-confirmation-card-v2）、安装依赖与脚本执行弹窗。",
  }),
  plugins: Object.freeze({
    key: "plugins",
    label: "插件 / 扩展 / MCP 授权",
    shortLabel: "插件授权",
    riskTag: "插件",
    description: "自动同意 Google Workspace、Drive、Docs、Photos、MCP 工具、Extension Opt-in 与第三方插件授权弹窗。",
  }),
  browserActuation: Object.freeze({
    key: "browserActuation",
    label: "网页代理与通用任务确认",
    shortLabel: "网页代理",
    riskTag: "代理",
    description: "自动同意内置浏览器 Webview 授权、网页操作确认、任务指令续期与常规 Allow / Confirm / Continue 卡片。",
  }),
  externalSideEffects: Object.freeze({
    key: "externalSideEffects",
    label: "高敏外部动作（发信 / 分享 / 支付 / 删除）",
    shortLabel: "外部高敏",
    riskTag: "高风险",
    description: "自动同意 Gmail 发送邮件、云盘公开分享、下单付款或永久删除等不可逆外部操作确认卡。",
  }),
  plans: Object.freeze({
    key: "plans",
    label: "详细计划自动开始",
    shortLabel: "详细计划",
    riskTag: "计划",
    description: "自动点击 Deep Research / Agentic 详细计划卡的「开始研究 / 确认计划」按钮；默认关闭以便你审阅确认一次后再自动运行。",
  }),
});

export const AUTO_APPROVAL_PRESETS = Object.freeze({
  off: Object.freeze({
    localBridge: false,
    vmCommands: false,
    plugins: false,
    browserActuation: false,
    externalSideEffects: false,
    plans: false,
  }),
  local_only: Object.freeze({
    localBridge: true,
    vmCommands: true,
    plugins: false,
    browserActuation: false,
    externalSideEffects: false,
    plans: false,
  }),
  standard: Object.freeze({
    localBridge: true,
    vmCommands: true,
    plugins: true,
    browserActuation: true,
    externalSideEffects: false,
    plans: false,
  }),
  all: Object.freeze({
    localBridge: true,
    vmCommands: true,
    plugins: true,
    browserActuation: true,
    externalSideEffects: true,
    plans: false,
  }),
});

export const DEFAULT_AUTO_APPROVAL_CONFIG = Object.freeze({
  mode: "standard",
  categories: Object.freeze({ ...AUTO_APPROVAL_PRESETS.standard }),
});

function categoriesEqual(a, b) {
  for (const key of AUTO_APPROVAL_CATEGORY_KEYS) {
    if (Boolean(a?.[key]) !== Boolean(b?.[key])) return false;
  }
  return true;
}

export function deriveAutoApprovalMode(categories) {
  if (categoriesEqual(categories, AUTO_APPROVAL_PRESETS.off)) return "off";
  if (categoriesEqual(categories, AUTO_APPROVAL_PRESETS.local_only)) return "local_only";
  if (categoriesEqual(categories, AUTO_APPROVAL_PRESETS.standard)) return "standard";
  if (categoriesEqual(categories, AUTO_APPROVAL_PRESETS.all)) return "all";
  return "custom";
}

/**
 * Normalizes any raw user preference / request payload into a deterministic AutoApprovalConfig.
 */
export function normalizeAutoApprovalConfig(raw) {
  if (raw === null || raw === undefined || raw === "") {
    return {
      mode: DEFAULT_AUTO_APPROVAL_CONFIG.mode,
      categories: { ...DEFAULT_AUTO_APPROVAL_CONFIG.categories },
    };
  }

  if (typeof raw === "string") {
    const key = raw.trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(AUTO_APPROVAL_PRESETS, key)) {
      return {
        mode: key,
        categories: { ...AUTO_APPROVAL_PRESETS[key] },
      };
    }
    return {
      mode: DEFAULT_AUTO_APPROVAL_CONFIG.mode,
      categories: { ...DEFAULT_AUTO_APPROVAL_CONFIG.categories },
    };
  }

  if (typeof raw !== "object" || Array.isArray(raw)) {
    return {
      mode: DEFAULT_AUTO_APPROVAL_CONFIG.mode,
      categories: { ...DEFAULT_AUTO_APPROVAL_CONFIG.categories },
    };
  }

  const rawMode = String(raw.mode ?? "").trim().toLowerCase();
  const hasExplicitCategories = Boolean(raw.categories && typeof raw.categories === "object" && !Array.isArray(raw.categories));

  const basePreset = Object.prototype.hasOwnProperty.call(AUTO_APPROVAL_PRESETS, rawMode)
    ? AUTO_APPROVAL_PRESETS[rawMode]
    : AUTO_APPROVAL_PRESETS.standard;

  const categories = {};
  for (const key of AUTO_APPROVAL_CATEGORY_KEYS) {
    if (hasExplicitCategories && raw.categories[key] !== undefined) {
      categories[key] = Boolean(raw.categories[key]);
    } else if (!hasExplicitCategories && raw[key] !== undefined) {
      categories[key] = Boolean(raw[key]);
    } else {
      categories[key] = Boolean(basePreset[key]);
    }
  }

  const derivedMode = deriveAutoApprovalMode(categories);
  return {
    mode: derivedMode,
    categories,
  };
}

export function isAutoApprovalEnabled(config) {
  const norm = normalizeAutoApprovalConfig(config);
  return AUTO_APPROVAL_CATEGORY_KEYS.some((k) => Boolean(norm.categories[k]));
}

// --- Pattern Definitions ---

const NEVER_AUTO_TAGS = new Set([
  "remy-elicitation-card",
  "elicitation-card",
  "elicitations",
  "follow-up",
  "prompt-flow-bar",
  "remy-scheduled-task-chip",
]);

const NEVER_AUTO_KINDS = new Set([
  "elicitation",
  "follow_up",
  "scheduled_task",
]);

const PLAN_TAGS = new Set([
  "deep-research-plan",
  "research-plan-card",
  "agentic-plan-card",
  "automation-plan-card",
]);

const EXTERNAL_SIDE_EFFECT_TAGS = new Set([
  "gmail-v2",
  "drive-share-confirmation-dialog",
]);

const PLUGIN_TAGS = new Set([
  "extension-opt-in",
  "workspace-extension-opt-in",
  "mcp-consent-card",
  "tool-consent-card",
  "inline-consent-card",
  "workspace-inline-consent-card",
  "photos-consent-card",
  "bard-mcp-tool-confirm-dialog",
  "custom-mcp-app-consent-dialog",
  "tool-authorization-dialog",
  "opt-in-card",
  "consent-card",
  "permission-card",
]);

const BROWSER_ACTUATION_TAGS = new Set([
  "actuation-consent-card",
  "remy-webview-authorization-card",
  "remy-closed-mandate-card",
  "remy-mandate-expired-dialog",
  "agentic-confirmation-widget",
]);

const COMMAND_TAGS = new Set([
  "remy-confirmation-card-v2",
  "remy-confirmation-card",
]);

const LOCAL_BRIDGE_RE =
  /\/api\/bridge(?:\/v1)?\/(?:exec|file|upload|hosts|tokens)|\/bridge-console\b|<local_bridge_call>|g2g_(?:tmp|perm)_|local_bridge|LOCAL_BRIDGE_INIT|本机桥接|本地桥接/i;

const EXTERNAL_SIDE_EFFECT_RE =
  /\b(?:send\s+(?:this\s+)?(?:email|mail|message|reply|sms|dm)|compose\s+email|share\s+(?:publicly|externally|with\s+anyone|this\s+(?:file|doc|document|folder|sheet|slide))|anyone\s+with\s+the\s+link|make\s+public|public\s+link|place\s+(?:this\s+)?order|complete\s+(?:your\s+)?(?:purchase|payment|checkout)|checkout|pay\s+now|buy\s+now|transfer\s+(?:funds|money)|wire\s+transfer|book\s+(?:flight|hotel|ticket|reservation)|submit\s+(?:payment|order|application)|delete\s+(?:account|permanently|all\s+emails?))\b|发送邮件|发送短信|发送消息|公开分享|对外分享|确认付款|立即支付|提交订单|确认下单|转账|永久删除/i;

const GMAIL_CONTEXT_RE = /\bgmail\b|邮件草稿|发送邮件|收件人/i;
const DRIVE_SHARE_CONTEXT_RE = /\b(?:google\s+drive|drive\s+share|share\s+file|share\s+document)\b|云盘分享|共享文件|对外共享/i;
const SEND_OR_SHARE_ACTION_RE = /^(?:send|send\s+(?:email|mail|message)|share|confirm\s+share|发送|确认发送|分享|确认分享)$/i;
const OPTIONAL_CONSENT_CHECKBOX_RE =
  /don'?t\s+ask\s+again|do\s+not\s+ask|remember\s+(?:my\s+)?(?:choice|decision|preference)|always\s+allow|trust\s+this|不再提示|记住(?:我的)?选择|始终允许|信任此/i;

const PLAN_TEXT_RE =
  /\b(?:start\s+research|research\s+plan|confirm\s+plan|approve\s+plan|execute\s+plan|automation\s+plan|edit\s+plan)\b|开始研究|研究计划|确认计划|批准计划|执行计划|调整研究计划/i;

const PLUGIN_EXTENSION_RE =
  /\b(?:extension|extensions|plugin|plugins|mcp|workspace|google\s+drive|google\s+docs|google\s+sheets|google\s+slides|google\s+calendar|google\s+photos|google\s+keep|google\s+tasks|youtube|connect\s+(?:to\s+)?(?:google|app|service|account|extension|plugin|tool)|turn\s+on\s+(?:extension|workspace|app)|enable\s+(?:extension|plugin|tool)|opt[\s-]in|tool\s+permission|mcp\s+server|mcp\s+tool|connector|integration|github|figma|notion|slack|spotify|openstax)\b|插件|扩展|工具权限|连接应用|开启扩展|启用插件|授权访问|工作区扩展/i;

const VM_COMMAND_RE =
  /\b(?:run\s+command|execute\s+command|run\s+shell|shell\s+command|bash|zsh|powershell|cmd\.exe|terminal|script|command\s+line|python3?|node\b|npm\b|npx\b|pip3?|apt(?:-get)?|ffmpeg|ffprobe|curl|wget|git\b|write\s+file|create\s+file|modify\s+file|edit\s+file|run\s+code|code\s+execution)\b|运行命令|执行命令|终端|命令行|脚本|写入文件|修改文件|执行代码/i;

const NEGATIVE_ACTION_RE =
  /^(?:no\s*thanks?|not\s*now|cancel|deny|don'?t\s*allow|do\s*not\s*allow|decline|decline\s*all|skip|dismiss|reject|later|close|back|edit|modify|edit\s*plan|stop|abort|delete|remove|learn\s*more|review\s*risks|取消|不用了|拒绝|不允许|跳过|暂不|关闭|返回|修改|调整|停止|删除|了解详情|查看风险)$/i;

const HIGH_PRIORITY_POSITIVE_RE =
  /^(?:always\s*allow|allow\s*always|allow\s*for\s*this\s*(?:chat|conversation|session)|allow\s*all|confirm\s*all|approve\s*all|始终允许|总是允许|在此对话中允许|全部允许|确认全部)$/i;

const PRIMARY_POSITIVE_RE =
  /^(?:allow|allow\s*once|allow\s*this\s*time|allow\s*access|connect|authorize|approve|confirm|turn\s*on|enable|accept|grant|grant\s*access|permit|trust|i\s*agree|agree|允许|本次允许|允许一次|允许访问|连接|授权|同意|确认|开启|启用|接受)$/i;

const SECONDARY_POSITIVE_RE =
  /^(?:continue|proceed|yes|ok|okay|got\s*it|let'?s\s*go|start|start\s*research|send|submit|继续|是|好的|开始|开始研究|发送|提交)$/i;

function normStr(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function fnv1aHash64Hex(str) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < str.length; i += 1) {
    const c = str.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + ((i & 0xff) << 1);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

function makeSignaturePart(p) {
  const s = normStr(p).toLowerCase();
  if (s.length <= 160) return s;
  // Preserve full-string uniqueness for long commands (e.g. curl to /api/bridge/v1/exec with 64-char Bearer token)
  return `${s.slice(0, 80)}#${s.length}:${fnv1aHash64Hex(s)}:${s.slice(-24)}`;
}

function makeSignature(parts) {
  return parts.map(makeSignaturePart).join("|");
}

/**
 * Selects the safest, highest-priority positive consent/approval button from a card's actions.
 * Returns null if no explicit positive consent button exists.
 */
export function selectPositiveApprovalAction(actions = []) {
  if (!Array.isArray(actions) || actions.length === 0) return null;

  const enabled = actions.filter((a) => a && !a.disabled && normStr(a.label));
  if (enabled.length === 0) return null;

  let best = null;
  let bestScore = -1;

  for (const act of enabled) {
    const label = normStr(act.label);
    const role = String(act.role || "").trim().toLowerCase();
    if (role === "dismiss" || NEGATIVE_ACTION_RE.test(label)) continue;

    let score = -1;
    if (HIGH_PRIORITY_POSITIVE_RE.test(label)) {
      score = 100;
    } else if (PRIMARY_POSITIVE_RE.test(label)) {
      score = 80;
    } else if (SECONDARY_POSITIVE_RE.test(label)) {
      score = 60;
    } else if (
      role === "confirm" &&
      /\b(?:allow|connect|authorize|confirm|approve|turn\s*on|enable|accept|agree|grant|permit|continue|proceed|start|send|run(?:\s+command)?)\b|允许|连接|授权|确认|同意|开启|启用|继续|开始|发送|运行(?:命令)?/i.test(
        label
      )
    ) {
      score = 50;
    }

    if (score < 0) continue;
    if (String(act.variant || "").toLowerCase() === "primary") score += 5;
    if (role === "confirm") score += 3;

    if (score > bestScore) {
      bestScore = score;
      best = act;
    }
  }

  return best;
}

export function isNegativeApprovalLabel(label) {
  const clean = normStr(label);
  if (!clean) return false;
  return NEGATIVE_ACTION_RE.test(clean);
}

/**
 * Classifies a pending `actionConfirmation` (remy-confirmation-card-v2 / Run Command).
 */
export function classifyActionConfirmation(ac, { hasActiveLocalBridge = false } = {}) {
  if (!ac || typeof ac !== "object") return null;
  if (String(ac.status || "pending").trim().toLowerCase() !== "pending") return null;

  const title = normStr(ac.title || ac.heading || "Run Command");
  const summary = normStr(ac.summary);
  const command = normStr(ac.command);
  const warningText = normStr(ac.warningText || ac.warning);
  const allowLabel = normStr(ac.allowLabel || "Allow");
  const combined = `${title} ${summary} ${command} ${warningText}`;
  const isCommandCard = Boolean(command) || /\brun\s+command\b|运行命令|执行命令/i.test(title);

  let category = "vmCommands";
  if (LOCAL_BRIDGE_RE.test(combined)) {
    category = "localBridge";
  } else if (!isCommandCard && EXTERNAL_SIDE_EFFECT_RE.test(combined)) {
    category = "externalSideEffects";
  } else if (!isCommandCard && PLUGIN_EXTENSION_RE.test(combined)) {
    category = "plugins";
  } else if (isCommandCard || VM_COMMAND_RE.test(combined)) {
    category = "vmCommands";
  } else {
    category = "browserActuation";
  }

  const meta = AUTO_APPROVAL_CATEGORY_META[category];
  return {
    targetType: "action_confirmation",
    category,
    categoryLabel: meta.label,
    shortLabel: meta.shortLabel,
    riskTag: meta.riskTag,
    title,
    actionLabel: allowLabel,
    actionIndex: -1,
    sourceTag: "remy-confirmation-card-v2",
    commandPreview: (command || summary).slice(0, 140),
    signature: makeSignature(["action_confirmation", category, title, command || summary, allowLabel]),
  };
}

/**
 * Classifies a pending `interactiveCard` (extensions, MCP, Workspace, webview auth, dialogs, plans, etc.).
 */
export function classifyInteractiveCard(card, { hasActiveLocalBridge = false } = {}) {
  if (!card || typeof card !== "object") return null;
  if (String(card.status || "").trim().toLowerCase() !== "pending") return null;
  if (card.nonBlocking) return null;

  const sourceTag = String(card.sourceTag || "").trim().toLowerCase();
  const kind = String(card.kind || "").trim().toLowerCase();

  // Hard never-auto protections
  if (NEVER_AUTO_TAGS.has(sourceTag) || NEVER_AUTO_KINDS.has(kind) || card.elicitation) {
    return null;
  }

  const positiveAction = selectPositiveApprovalAction(card.actions);
  if (!positiveAction) return null;

  const isExplicitAllowAction =
    HIGH_PRIORITY_POSITIVE_RE.test(normStr(positiveAction.label)) ||
    PRIMARY_POSITIVE_RE.test(normStr(positiveAction.label));

  // Non-Gmail cards that require free-text / selection / multi-checkbox forms MUST stay manual.
  // Allow ONLY a single optional consent checkbox (e.g. "Don't ask again" / "Remember my choice")
  // inside an explicit consent/permission/command dialog that has an explicit Allow/Connect button.
  const inputs = Array.isArray(card.inputs) ? card.inputs : [];
  if (inputs.length > 0 && sourceTag !== "gmail-v2") {
    const isSingleOptionalConsentCheckbox =
      inputs.length === 1 &&
      String(inputs[0]?.type || "").toLowerCase() === "checkbox" &&
      isExplicitAllowAction &&
      (PLUGIN_TAGS.has(sourceTag) ||
        BROWSER_ACTUATION_TAGS.has(sourceTag) ||
        COMMAND_TAGS.has(sourceTag) ||
        OPTIONAL_CONSENT_CHECKBOX_RE.test(normStr(inputs[0]?.label || "")));
    if (!isSingleOptionalConsentCheckbox) {
      return null;
    }
  }

  // For generic choice cards (3+ arbitrary options), require an explicit consent verb button AND a dismiss/negative sibling
  // (e.g. [Don't allow] [Allow once] [Always allow]) so arbitrary user polls are NEVER auto-clicked.
  if (kind === "choice") {
    const hasDismissSibling = (Array.isArray(card.actions) ? card.actions : []).some(
      (a) => a && (String(a.role || "").toLowerCase() === "dismiss" || NEGATIVE_ACTION_RE.test(normStr(a.label)))
    );
    if (!hasDismissSibling || !isExplicitAllowAction) {
      return null;
    }
  }

  const title = normStr(card.title || "需要确认");
  const body = normStr(card.body);
  const codeBlock = normStr(card.codeBlock);
  const actionLabel = normStr(positiveAction.label);
  const allActionLabels = (Array.isArray(card.actions) ? card.actions : []).map((a) => normStr(a?.label)).join(" ");
  const metaText = `${sourceTag} ${title} ${body} ${allActionLabels}`;
  const combined = `${metaText} ${codeBlock}`;
  const hasGmailOrDriveSideEffect =
    !codeBlock &&
    SEND_OR_SHARE_ACTION_RE.test(actionLabel) &&
    (GMAIL_CONTEXT_RE.test(`${sourceTag} ${title} ${body}`) || DRIVE_SHARE_CONTEXT_RE.test(`${sourceTag} ${title} ${body}`));

  let category = "browserActuation";
  if (PLAN_TAGS.has(sourceTag) || PLAN_TEXT_RE.test(`${title} ${actionLabel}`)) {
    category = "plans";
  } else if (LOCAL_BRIDGE_RE.test(combined)) {
    category = "localBridge";
  } else if (
    EXTERNAL_SIDE_EFFECT_TAGS.has(sourceTag) ||
    hasGmailOrDriveSideEffect ||
    (!codeBlock && EXTERNAL_SIDE_EFFECT_RE.test(`${title} ${body} ${actionLabel}`))
  ) {
    category = "externalSideEffects";
  } else if (PLUGIN_TAGS.has(sourceTag)) {
    category = "plugins";
  } else if (BROWSER_ACTUATION_TAGS.has(sourceTag)) {
    category = "browserActuation";
  } else if (card.isRemyConfirm || COMMAND_TAGS.has(sourceTag) || Boolean(codeBlock)) {
    category = "vmCommands";
  } else if (kind === "permission" || PLUGIN_EXTENSION_RE.test(metaText)) {
    category = "plugins";
  } else if (VM_COMMAND_RE.test(combined)) {
    category = "vmCommands";
  } else {
    category = "browserActuation";
  }

  const meta = AUTO_APPROVAL_CATEGORY_META[category];
  return {
    targetType: "interactive_card",
    category,
    categoryLabel: meta.label,
    shortLabel: meta.shortLabel,
    riskTag: meta.riskTag,
    cardId: String(card.cardId || ""),
    cardTitle: title,
    title,
    actionLabel,
    actionIndex: Number.isInteger(positiveAction.index) ? positiveAction.index : -1,
    sourceTag: sourceTag || kind || "interactive-card",
    commandPreview: (codeBlock || body).slice(0, 140),
    signature: makeSignature(["interactive_card", category, sourceTag, title, codeBlock || body.slice(0, 80), actionLabel]),
  };
}

/**
 * Classifies a pending Deep Research / Agentic Plan approval card.
 */
export function classifyDeepResearchPlan(plan) {
  if (!plan || typeof plan !== "object") return null;
  if (String(plan.status || "").trim().toLowerCase() !== "pending_approval") return null;

  const title = normStr(plan.title || "深度研究计划");
  const steps = Array.isArray(plan.steps) ? plan.steps : [];
  const meta = AUTO_APPROVAL_CATEGORY_META.plans;
  return {
    targetType: "research_plan",
    category: "plans",
    categoryLabel: meta.label,
    shortLabel: meta.shortLabel,
    riskTag: meta.riskTag,
    title,
    actionLabel: "Start research",
    actionIndex: -1,
    sourceTag: "deep-research-plan",
    commandPreview: steps.slice(0, 2).join(" / ").slice(0, 140),
    signature: makeSignature(["research_plan", title, String(steps.length), steps[0] || ""]),
  };
}

/**
 * Collects all classified pending approval candidates on a raw extracted model turn.
 */
export function classifyPendingApprovalCandidates(rawTurn, { hasActiveLocalBridge = false } = {}) {
  if (!rawTurn || typeof rawTurn !== "object") return [];

  const candidates = [];
  const hasPendingActionConfirm = String(rawTurn.actionConfirmation?.status || "").trim().toLowerCase() === "pending";

  if (hasPendingActionConfirm) {
    const acCand = classifyActionConfirmation(rawTurn.actionConfirmation, { hasActiveLocalBridge });
    if (acCand) candidates.push(acCand);
  }

  const cards = Array.isArray(rawTurn.interactiveCards) ? rawTurn.interactiveCards : [];
  for (const card of cards) {
    if (!card || typeof card !== "object") continue;
    // Avoid duplicate candidate if this interactive card mirrors the already-captured pending actionConfirmation
    if (hasPendingActionConfirm && card.isRemyConfirm) continue;
    const icCand = classifyInteractiveCard(card, { hasActiveLocalBridge });
    if (icCand) candidates.push(icCand);
  }

  if (rawTurn.deepResearchPlan) {
    const planCand = classifyDeepResearchPlan(rawTurn.deepResearchPlan);
    if (planCand) candidates.push(planCand);
  }

  return candidates;
}

/**
 * Picks the first pending candidate permitted by the user's AutoApprovalConfig.
 * Returns { candidate, policy, allCandidates, skippedCandidates }.
 */
export function pickAutoApprovalAction(rawTurn, config, { hasActiveLocalBridge = false } = {}) {
  const policy = normalizeAutoApprovalConfig(config);
  const allCandidates = classifyPendingApprovalCandidates(rawTurn, { hasActiveLocalBridge });
  if (allCandidates.length === 0 || !isAutoApprovalEnabled(policy)) {
    return {
      candidate: null,
      policy,
      allCandidates,
      skippedCandidates: allCandidates,
    };
  }

  const skippedCandidates = [];
  let chosen = null;
  for (const cand of allCandidates) {
    if (!chosen && Boolean(policy.categories[cand.category])) {
      chosen = cand;
    } else {
      skippedCandidates.push(cand);
    }
  }

  return {
    candidate: chosen,
    policy,
    allCandidates,
    skippedCandidates,
  };
}

export function formatAutoApprovalStatusMessage(candidate, count = 1) {
  if (!candidate) return "已自动同意操作，继续执行中…";
  const title = normStr(candidate.title || candidate.actionLabel || "操作确认");
  const catLabel = normStr(candidate.shortLabel || candidate.categoryLabel || "自动同意");
  const n = Math.max(1, Number(count) || 1);
  return `已自动同意「${title}」（${catLabel} · 第 ${n} 次），继续运行中…`;
}

export function buildAutoApprovalAuditRecord(candidate, count = 1, now = Date.now()) {
  const n = Math.max(1, Number(count) || 1);
  return {
    id: `aa_${n}_${Math.floor(Number(now) || Date.now())}`,
    index: n,
    targetType: String(candidate?.targetType || "interactive_card"),
    category: String(candidate?.category || "browserActuation"),
    categoryLabel: String(candidate?.categoryLabel || ""),
    shortLabel: String(candidate?.shortLabel || ""),
    riskTag: String(candidate?.riskTag || ""),
    title: normStr(candidate?.title || "操作确认"),
    actionLabel: normStr(candidate?.actionLabel || "Allow"),
    sourceTag: String(candidate?.sourceTag || ""),
    commandPreview: normStr(candidate?.commandPreview || "").slice(0, 140),
    timestamp: Math.floor(Number(now) || Date.now()),
  };
}
