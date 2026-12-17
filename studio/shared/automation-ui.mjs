/**
 * Isomorphic L0 pure UI helpers for Automation Broker status, approvals,
 * takeover banners, scoped preview formatting, and 3-segment RPC dispatch.
 * Zero node:* imports and zero DOM globals or import-time side effects.
 */

const ACTIVE_STATES = new Set(['ACTIVE', 'AWAITING_APPROVAL', 'PAUSED_TAKEOVER']);
const RED_STATES = new Set(['PAUSED_TAKEOVER', 'RED']);
const SAFE_IMAGE_MIME_RE = /^image\/(?:png|jpeg|jpg|webp|gif)$/i;

function normText(value) {
  return value == null ? '' : String(value);
}

function normUpper(value) {
  return normText(value).trim().toUpperCase();
}

export function invokeAutomationRpc(rpcClient, action, payload = {}) {
  const parts = normText(action).split('.').filter(Boolean);
  let parent = null;
  let node = rpcClient;
  for (let i = 0; i < parts.length && node; i += 1) {
    parent = node;
    node = node[parts[i]];
  }
  if (typeof node === 'function') return node.call(parent, payload);
  if (typeof rpcClient?.call === 'function') return rpcClient.call(action, payload);
  return Promise.resolve({ ok: false, error: 'rpc_unavailable' });
}

export function normalizeAutomationStatus(resp) {
  return {
    ok: Boolean(resp?.ok),
    brokerEpoch: Number(resp?.brokerEpoch || 0),
    tasks: Array.isArray(resp?.tasks) ? resp.tasks : [],
    pendingApprovals: Array.isArray(resp?.pendingApprovals) ? resp.pendingApprovals : [],
  };
}

export function isActiveAutomationTask(task) {
  if (!task || typeof task !== 'object') return false;
  return ACTIVE_STATES.has(normUpper(task.state));
}

export function filterActiveAutomationTasks(tasks) {
  return Array.isArray(tasks) ? tasks.filter(isActiveAutomationTask) : [];
}

export function isTakeoverOrRedTask(task) {
  if (!task || typeof task !== 'object') return false;
  const state = normUpper(task.state);
  const tier = normUpper(task.tier || task.cls);
  return RED_STATES.has(state) || tier === 'RED';
}

export function isRedApprovalClass(cls) {
  return RED_STATES.has(normUpper(cls));
}

export function selectPrimaryAutomationTask(tasks) {
  const active = filterActiveAutomationTasks(tasks);
  if (!active.length) return null;
  const priority = (task) => {
    const state = normUpper(task.state);
    if (state === 'PAUSED_TAKEOVER' || normUpper(task.tier) === 'RED') return 3;
    if (state === 'AWAITING_APPROVAL') return 2;
    return 1;
  };
  return [...active].sort(
    (a, b) => priority(b) - priority(a) || Number(b.updatedAt || 0) - Number(a.updatedAt || 0)
  )[0];
}

export function getAutomationHudTone(primaryTask, pendingApprovals = []) {
  if (isTakeoverOrRedTask(primaryTask)) return 'takeover';
  const hasPending = Array.isArray(pendingApprovals) && pendingApprovals.length > 0;
  if (hasPending || normUpper(primaryTask?.state) === 'AWAITING_APPROVAL') return 'approval';
  return 'active';
}

export function formatTaskSummary(task, isZh = false) {
  const parts = [normText(task?.targetLabel).trim(), normText(task?.currentAction).trim()].filter(Boolean);
  return parts.join(' · ') || (isZh ? '自动化任务运行中' : 'Automation running');
}

export function formatApprovalContext(approval) {
  if (!approval || typeof approval !== 'object') return '';
  const target = normText(approval.targetLabel).trim();
  const action = normText(approval.actionLabel).trim();
  const origin = normText(approval.origin).trim();
  let body = action;
  if (origin && body && !body.toLowerCase().includes(origin.toLowerCase())) {
    body = `${body} (${origin})`;
  } else if (origin && !body) {
    body = origin;
  }
  return [target, body].filter(Boolean).join(' · ');
}

export function formatCountdown(expiresAt, nowMs = Date.now()) {
  const exp = Number(expiresAt);
  if (!Number.isFinite(exp) || exp <= 0) return '';
  const sec = Math.max(0, Math.ceil((exp - nowMs) / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = String(sec % 60).padStart(2, '0');
  return `${m}m${s}s`;
}

export function getApprovalBadgeLabel(mode, cls, isZh = false) {
  if (mode === 'takeover') return isZh ? '人工接管' : 'Human Takeover';
  if (normUpper(cls) === 'AMBER_CONSEQUENTIAL') return isZh ? '高影响确认' : 'Consequential Action';
  return isZh ? '操作确认' : 'Approval Required';
}

export function getApprovalActions(approval, isZh = false) {
  const cls = normUpper(approval?.cls);
  const pick = (zh, en) => (isZh ? zh : en);
  if (RED_STATES.has(cls)) {
    return [
      { id: 'resume', label: pick('继续', 'Resume'), tone: 'primary' },
      { id: 'stop', label: pick('停止', 'Stop'), tone: 'danger' },
    ];
  }
  if (cls === 'AMBER_ROUTINE') {
    return [
      { id: 'allow-once', label: pick('仅允许此次', 'Allow once'), tone: 'primary' },
      { id: 'allow-task', label: pick('本任务均允许', 'Allow for this task'), tone: 'default' },
      { id: 'deny', label: pick('拒绝', 'Deny'), tone: 'default' },
      { id: 'stop', label: pick('停止', 'Stop'), tone: 'danger' },
    ];
  }
  // AMBER_CONSEQUENTIAL and unknown amber classes fail closed (never allowForTask).
  return [
    { id: 'allow-once', label: pick('仅允许此次', 'Allow once'), tone: 'primary' },
    { id: 'deny', label: pick('拒绝', 'Deny'), tone: 'default' },
    { id: 'stop', label: pick('停止', 'Stop'), tone: 'danger' },
  ];
}

export function resolveApprovalViewModel(tasks, pendingApprovals, isZh = false) {
  const active = filterActiveAutomationTasks(tasks);
  const approvals = Array.isArray(pendingApprovals) ? pendingApprovals : [];
  const takeoverTask = active.find(isTakeoverOrRedTask) || null;
  const approval = approvals[0] || null;
  const isRedApproval = Boolean(approval && isRedApprovalClass(approval.cls));
  if (!takeoverTask && !approval) return null;

  const mode = takeoverTask || isRedApproval ? 'takeover' : 'approval';
  const taskId = normText(takeoverTask?.taskId || approval?.taskId);
  const approvalId = normText(approval?.approvalId);
  const cls = mode === 'takeover' ? 'PAUSED_TAKEOVER' : normUpper(approval?.cls);
  const contextText = mode === 'takeover'
    ? [
      normText(takeoverTask?.targetLabel || approval?.targetLabel).trim(),
      normText(takeoverTask?.currentAction || approval?.actionLabel).trim(),
    ].filter(Boolean).join(' · ')
    : formatApprovalContext(approval);

  return {
    mode,
    taskId,
    approvalId,
    cls,
    contextText,
    badgeLabel: getApprovalBadgeLabel(mode, cls, isZh),
    noteText: mode === 'takeover'
      ? (isZh ? '需要人工接管 — 预览已隐藏' : 'Manual takeover required — preview hidden')
      : '',
    actions: getApprovalActions(mode === 'takeover' ? { cls: 'PAUSED_TAKEOVER' } : approval, isZh),
    expiresAt: approval?.expiresAt,
  };
}

export function computeHudPollDelayMs({
  dead = false,
  hidden = false,
  activeCount = 0,
  pendingCount = 0,
} = {}) {
  if (dead || hidden) return 0;
  return activeCount > 0 || pendingCount > 0 ? 1000 : 8000;
}

export function isPreviewRedBlackout(task, previewResp = null) {
  if (previewResp?.blackout === true) return true;
  const state = normUpper(task?.state);
  const tier = normUpper(task?.tier || task?.cls);
  return RED_STATES.has(state) || tier === 'RED';
}

export function buildFrameDataUrl(frame) {
  if (!frame || typeof frame.dataBase64 !== 'string' || !frame.dataBase64) return '';
  const rawMime = normText(frame.mimeType).trim();
  const mime = SAFE_IMAGE_MIME_RE.test(rawMime) ? rawMime.toLowerCase() : 'image/png';
  return `data:${mime};base64,${frame.dataBase64}`;
}

export function formatPreviewFreshness(capturedAt, nowMs = Date.now(), isZh = false) {
  const ts = Number(capturedAt);
  if (!Number.isFinite(ts) || ts <= 0) return isZh ? '等待画面…' : 'Waiting…';
  const delta = Math.max(0, Math.round(nowMs - ts));
  if (delta < 1000) return isZh ? `${delta}ms 前` : `${delta}ms ago`;
  const sec = (delta / 1000).toFixed(delta < 10_000 ? 1 : 0);
  return isZh ? `${sec}s 前` : `${sec}s ago`;
}

export function formatPreviewBlackoutNotice(reason, isZh = false) {
  const text = normText(reason).trim();
  return text || (isZh ? '敏感输入已暂停预览' : 'Preview paused for sensitive input');
}

export function computePreviewPollDelayMs({
  open = false,
  hidden = false,
  hasTask = false,
  blackout = false,
  hadFrame = false,
  errorCount = 0,
} = {}) {
  if (!open || hidden || !hasTask) return 0;
  if (errorCount > 0 || blackout) return 500;
  return hadFrame ? 250 : 400;
}
