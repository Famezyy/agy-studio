/**
 * AGY Studio Remote PWA — Notifications, Keep-Alive & Connection Notice Bar
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import { appendNodes, btnSm, clearNode, countConvoWaiting, hasBackgroundTasks, isConversationTurnActive, isRunningStatus, setHidden, span } from './ui-helpers.mjs';
import {
  isNativeAndroidApp, markNativeConversationRead, requestNativeNotificationPermission,
  sendNativeNotification, syncNativeWatcherConfig, updateNativeKeepAliveState, vibrateNative,
} from './native-bridge.mjs';

const ALERTS_STORAGE_KEY = 'rc:alertsEnabled', ALERTS_PROJECT_STORAGE_KEY = 'rc:alertsIncludeProject', AUTH_RELOAD_TS_KEY = 'agy_remote_auth_reload_ts';
const readBoolPref = (k) => { try { return window.localStorage.getItem(k) !== 'false'; } catch { return true; } };
const writeBoolPref = (k, v) => { try { window.localStorage.setItem(k, v ? 'true' : 'false'); } catch {} };

function truncateAlertChars(raw, maxChars, suffix) {
  const clean = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const chars = Array.from(clean);
  return chars.length <= maxChars ? clean : `${chars.slice(0, maxChars).join('')}${suffix}`;
}

function cleanNotificationSnippet(raw, maxChars = 88) {
  return truncateAlertChars(
    String(raw || '').replace(/```[\s\S]*?```/g, ' [代码] ').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[#*_>`~]+/g, ' '),
    maxChars, '…'
  );
}

function extractResultFromSnapshot(snapshot, statusUpper = '') {
  const steps = Array.isArray(snapshot?.steps) ? snapshot.steps : [];
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const s = steps[i], t = String(s?.type || '');
    if (statusUpper.includes('ERROR') && (t === 'ERROR_MESSAGE' || t === '17')) {
      const msg = String(s.text || s.error?.message || '').trim();
      if (msg) return cleanNotificationSnippet(msg, 88);
    }
    if ((t === 'PLANNER_RESPONSE' || t === '15') && String(s.text || '').trim()) return cleanNotificationSnippet(s.text, 88);
  }
  return '';
}

export function formatAlertNotificationContent({ kind = 'completed', conversation = null, projectName = '', includeProject = true, snapshot = null } = {}) {
  const c = conversation || {};
  const shortSession = truncateAlertChars(String(c.title || c.summary || (c.id ? c.id.slice(0, 8) : '') || '会话').trim(), 5, '..');
  const cleanProj = String(projectName || '').trim();
  const targetLabel = includeProject && cleanProj && cleanProj !== '独立会话' ? `${shortSession}(${truncateAlertChars(cleanProj, 5, '.')})` : shortSession;

  if (kind === 'approval') {
    const allWaiting = (Array.isArray(c.waitingSteps) ? c.waitingSteps : [])
      .concat(Array.isArray(c.waitingSubagents) ? c.waitingSubagents.flatMap((s) => (Array.isArray(s?.waitingSteps) ? s.waitingSteps : [])) : []);
    const first = allWaiting[0] || null;
    const detail = !first ? '需要确认桌面端操作'
      : first.interactionCase === 'askQuestion' && first.questions?.[0]?.question ? `等待回答：${cleanNotificationSnippet(first.questions[0].question, 72)}`
      : first.commandLine ? `等待执行：${cleanNotificationSnippet(first.commandLine, 72)}`
      : first.toolName || first.action ? `等待确认：${[first.toolName, first.action].filter(Boolean).join(' · ')}`
      : '需要确认桌面端操作';
    return {
      title: first?.interactionCase === 'askQuestion' ? '❓ 等待你的回复' : '⏳ 等待桌面端审批',
      body: `${targetLabel} · ${detail}${allWaiting.length > 1 ? `（共 ${allWaiting.length} 项）` : ''}`,
      targetLabel,
    };
  }

  const stUpper = String(c.status || '').toUpperCase();
  const isErr = stUpper.includes('ERROR'), isCancel = stUpper.includes('CANCEL');
  const title = isErr ? '⚠ 执行出错' : isCancel ? '⏹ 任务已取消' : '✓ 任务已完成';
  let resultText = extractResultFromSnapshot(snapshot, stUpper) || (c.lastReplyPreview ? cleanNotificationSnippet(c.lastReplyPreview, 88) : '');
  if (!resultText) {
    const n = Number(c.stepCount || 0);
    resultText = isErr ? (n > 0 ? `执行遇到错误（共 ${n} 步）` : '执行遇到错误，点击查看详情')
      : isCancel ? (n > 0 ? `任务已取消（共 ${n} 步）` : '任务已取消')
      : n > 0 ? `本轮处理已完成（共 ${n} 步）` : '本轮处理已完成';
  }
  return { title, body: `${targetLabel} · ${resultText}`, targetLabel };
}

export function createAlertManager({
  baseTitle = 'AGY Studio Remote', engine = 'agy', onOpenNotification = null, resolveProjectName = null,
  getSnapshot = null, getActiveViewedCid = null, completionSettleMs = 4500, completionCooldownMs = 20_000,
} = {}) {
  const eng = engine === 'codex' ? 'codex' : 'agy';
  let enabled = readBoolPref(ALERTS_STORAGE_KEY), includeProject = readBoolPref(ALERTS_PROJECT_STORAGE_KEY), seeded = false;
  const prevStateById = new Map(), pendingCompletions = new Map(), lastCompletedNotifAt = new Map(), latestConvoById = new Map(), unreadIds = new Set();

  const cancelPendingCompletion = (cid) => { const t = pendingCompletions.get(cid); if (t) { clearTimeout(t); pendingCompletions.delete(cid); } };
  const buildWaitingSig = (c) => [
    ...(Array.isArray(c?.waitingSteps) ? c.waitingSteps : []).map((w) => `${w?.stepIndex ?? ''}:${w?.interactionCase || ''}:${w?.toolName || ''}:${w?.commandLine || ''}`),
    ...(Array.isArray(c?.waitingSubagents) ? c.waitingSubagents.flatMap((sub) => (Array.isArray(sub?.waitingSteps) ? sub.waitingSteps : []).map((w) => `s:${sub?.id || ''}:${w?.stepIndex ?? ''}:${w?.interactionCase || ''}:${w?.commandLine || ''}`)) : []),
  ].join('|');
  const isDocHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';
  const vibratePattern = (p) => { if (!vibrateNative(p)) try { navigator?.vibrate?.(p); } catch {} };
  const setDocTitle = (t) => { try { if (typeof document !== 'undefined') document.title = t; } catch {} };
  const clearTitleBadge = () => setDocTitle(baseTitle);

  const fireWebNotification = (title, body, tag, { category = 'completed', cascadeId = '' } = {}) => {
    if (sendNativeNotification({ title, body, tag, category, cascadeId, engine: eng })) return;
    try {
      if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
      const n = new Notification(title, { body, tag, silent: false, data: { cid: cascadeId, engine: eng } });
      if (n && typeof n === 'object') {
        n.onclick = () => { try { window?.focus?.(); } catch {} try { n.close?.(); } catch {} onOpenNotification?.({ id: cascadeId, engine: eng }); };
      }
    } catch {}
  };

  const formatForConvo = (kind, convo) => formatAlertNotificationContent({
    kind, conversation: convo, includeProject,
    projectName: typeof resolveProjectName === 'function' ? resolveProjectName(convo) : convo?.projectName || '',
    snapshot: typeof getSnapshot === 'function' ? getSnapshot(convo.id) : null,
  });

  const emitCompletionAlert = (convo) => {
    if (!enabled || !convo?.id) return;
    const nowTs = Date.now();
    if (completionCooldownMs > 0 && nowTs - (lastCompletedNotifAt.get(convo.id) || 0) < completionCooldownMs) return;
    lastCompletedNotifAt.set(convo.id, nowTs);
    const fmt = formatForConvo('completed', convo);
    if (isDocHidden() || isNativeAndroidApp()) {
      setDocTitle(`${fmt.title} · ${baseTitle}`);
      fireWebNotification(fmt.title, fmt.body, `${eng}-done-${convo.id}`, { category: 'completed', cascadeId: convo.id });
    }
    vibratePattern([35, 50, 35]);
  };

  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => { if (!isDocHidden()) clearTitleBadge(); });
  if (typeof window !== 'undefined') window.addEventListener('focus', () => clearTitleBadge());

  function observeConversations(conversations = []) {
    if (!Array.isArray(conversations)) return { completed: [], approvals: [] };
    const completed = [], approvals = [], seenIds = new Set();
    const activeCid = !isDocHidden() && typeof getActiveViewedCid === 'function' ? String(getActiveViewedCid() || '') : '';
    if (activeCid) unreadIds.delete(activeCid);

    for (const c of conversations) {
      if (!c?.id) continue;
      seenIds.add(c.id); latestConvoById.set(c.id, c);
      const fgRunning = typeof c.turnActive === 'boolean' ? c.turnActive : isRunningStatus(c.status);
      const busy = fgRunning || (eng !== 'codex' && !fgRunning && hasBackgroundTasks(c, null, conversations));
      const stepCount = Number(c.stepCount || 0), isSubagent = Boolean(c.parentConversationId), waitingCount = countConvoWaiting(c);
      const waitingSig = waitingCount > 0 ? buildWaitingSig(c) : '';
      if (busy || waitingCount > 0) { cancelPendingCompletion(c.id); unreadIds.delete(c.id); }
      const prev = prevStateById.get(c.id);
      if (seeded && prev?.unread && c.unread === false) unreadIds.delete(c.id);
      if (seeded && prev) {
        if (waitingCount > 0 && (waitingCount > prev.waitingCount || waitingSig !== prev.waitingSig)) {
          approvals.push({ id: c.id, title: c.title || c.summary || c.id.slice(0, 8), count: waitingCount, convo: c });
        } else if (!isSubagent && !c.queueContinuing && prev.busy && !busy && waitingCount === 0) {
          completed.push({ id: c.id, title: c.title || c.summary || c.id.slice(0, 8), convo: c });
          if (c.id !== activeCid) unreadIds.add(c.id);
        } else if (!isSubagent && !c.queueContinuing && !busy && waitingCount === 0 && stepCount > prev.stepCount && c.id !== activeCid) {
          unreadIds.add(c.id);
        }
      }
      prevStateById.set(c.id, { running: fgRunning, busy, waitingCount, waitingSig, stepCount, unread: Boolean(c.unread) });
    }
    for (const id of Array.from(prevStateById.keys())) {
      if (!seenIds.has(id)) { cancelPendingCompletion(id); prevStateById.delete(id); latestConvoById.delete(id); unreadIds.delete(id); }
    }
    if (!seeded) { seeded = true; return { completed: [], approvals: [] }; }
    if (!enabled) return { completed, approvals };

    if (approvals.length > 0) {
      const total = approvals.reduce((acc, a) => acc + a.count, 0), first = approvals[0], fmt = formatForConvo('approval', first.convo);
      setDocTitle(`${fmt.title} (${total}) · ${baseTitle}`);
      vibratePattern([80, 60, 80]);
      if (isDocHidden() || isNativeAndroidApp()) fireWebNotification(fmt.title, fmt.body, `${eng}-wait-${first.id}`, { category: 'approval', cascadeId: first.id });
    } else if (completed.length > 0) {
      const first = completed[0], stUpper = String(first.convo?.status || '').toUpperCase();
      if (completionSettleMs <= 0 || stUpper.includes('ERROR') || stUpper.includes('CANCEL')) {
        cancelPendingCompletion(first.id); emitCompletionAlert(first.convo);
      } else if (!pendingCompletions.has(first.id)) {
        const cid = first.id;
        pendingCompletions.set(cid, setTimeout(() => {
          pendingCompletions.delete(cid);
          const cur = prevStateById.get(cid);
          if (!cur || cur.busy || cur.running || cur.waitingCount > 0) return;
          emitCompletionAlert(latestConvoById.get(cid) || first.convo);
        }, completionSettleMs));
      }
    }
    return { completed, approvals };
  }

  return {
    isEnabled: () => enabled,
    isIncludeProjectEnabled: () => includeProject,
    getAlertLabel: () => (enabled ? '完成与审批提醒：已开启' : '完成与审批提醒：已关闭'),
    getAlertProjectLabel: () => (includeProject ? '通知显示项目名：已开启' : '通知显示项目名：已关闭'),
    toggleAlerts() {
      enabled = !enabled; writeBoolPref(ALERTS_STORAGE_KEY, enabled);
      syncNativeWatcherConfig({ alertsEnabled: enabled, alertIncludeProject: includeProject });
      if (!enabled) clearTitleBadge();
      else {
        requestNativeNotificationPermission();
        try { if (typeof Notification !== 'undefined' && Notification.permission === 'default') Promise.resolve(Notification.requestPermission()).catch(() => {}); } catch {}
      }
      return enabled;
    },
    toggleIncludeProject() {
      includeProject = !includeProject; writeBoolPref(ALERTS_PROJECT_STORAGE_KEY, includeProject);
      syncNativeWatcherConfig({ alertsEnabled: enabled, alertIncludeProject: includeProject });
      return includeProject;
    },
    markRead(cid) {
      const id = String(cid || '').trim();
      if (!id) return false;
      cancelPendingCompletion(id);
      markNativeConversationRead(eng === 'codex' ? `codex:${id}` : id);
      return unreadIds.delete(id);
    },
    markUnread(cid, { convo = null, notify = false } = {}) {
      const id = String(cid || '').trim();
      if (!id) return false;
      const added = !unreadIds.has(id);
      unreadIds.add(id);
      if (notify && convo) emitCompletionAlert(convo);
      return added;
    },
    getUnreadIds: () => Array.from(unreadIds),
    getUnreadCount: () => unreadIds.size,
    observeConversations,
    clearTitleBadge,
    reset() {
      seeded = false;
      for (const cid of Array.from(pendingCompletions.keys())) cancelPendingCompletion(cid);
      prevStateById.clear(); latestConvoById.clear(); lastCompletedNotifAt.clear(); unreadIds.clear();
      clearTitleBadge();
    },
  };
}

export function navigateToReauth(ts = Date.now()) {
  if (typeof window === 'undefined' || !window.location) return false;
  if (typeof window.location.assign === 'function') { try { window.location.assign(`/?reauth=${ts}`); return true; } catch {} }
  if (typeof window.location.reload === 'function') { try { window.location.reload(); return true; } catch {} }
  return false;
}

export function triggerGuardedAuthReload({ hasUnsentDraft = false } = {}) {
  if (hasUnsentDraft || typeof window === 'undefined') return false;
  try {
    const now = Date.now(), last = Number(window.sessionStorage?.getItem(AUTH_RELOAD_TS_KEY) || 0);
    if (Number.isFinite(last) && now - last < 60_000) return false;
    window.sessionStorage?.setItem(AUTH_RELOAD_TS_KEY, String(now));
    return navigateToReauth(now);
  } catch { return false; }
}

const WS_CONN_HINTS = { offline: '离线', reconnecting: '重连中', auth_expired: '需重登', revoked: '需配对' };

export function buildKeepAliveState(state, { unreadIds = [], codexUnreadIds = null } = {}) {
  const agyList = Array.isArray(state?.conversations) ? state.conversations.filter((c) => c?.id && !c.parentConversationId) : [];
  const codexList = Array.isArray(state?.codex?.threads) ? state.codex.threads.filter((t) => t?.id && !t.archived) : [];
  const unreadSet = new Set(Array.isArray(unreadIds) ? unreadIds : []);
  const agyUnreadSet = state?.activeEngine === 'codex' && codexUnreadIds == null ? new Set() : unreadSet;
  const codexUnreadSet = new Set(Array.isArray(codexUnreadIds) ? codexUnreadIds : state?.activeEngine === 'codex' ? unreadSet : []);
  const toMs = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : v !== '' && v != null && Number.isFinite(Number(v)) ? Number(v) : Number.isFinite(Date.parse(String(v || ''))) ? Date.parse(String(v || '')) : 0);
  const sortNewest = (a, b) => (b.wait > 0 ? 1 : 0) - (a.wait > 0 ? 1 : 0) || (b.ms - a.ms) || String(b.ts || '').localeCompare(String(a.ts || ''));

  const entries = agyList.map((c) => {
    const busy = isConversationTurnActive(c) || isRunningStatus(c.status) || hasBackgroundTasks(c, null, state?.conversations);
    const wait = countConvoWaiting(c);
    return { id: c.id, busy, wait, unread: wait === 0 && !busy && agyUnreadSet.has(c.id), ts: c.lastModifiedTime, ms: toMs(c.lastModifiedTime) };
  });
  const pendingCodexByTid = new Map();
  for (const it of Array.isArray(state?.codex?.inbox?.items) ? state.codex.inbox.items : []) {
    if (it?.state === 'pending' && it.threadId) pendingCodexByTid.set(it.threadId, (pendingCodexByTid.get(it.threadId) || 0) + 1);
  }
  for (const t of codexList) {
    const busy = Boolean(t.turnActive || t.isRunning || t.activeTurnId || isRunningStatus(t.status));
    const wait = Math.max(Number(t.waitingCount ?? t.pendingCount ?? 0), pendingCodexByTid.get(t.id) || 0);
    const ts = t.lastModifiedTime || t.updatedAtMs || t.createdAtMs || 0;
    entries.push({ id: `codex:${t.id}`, busy, wait, unread: wait === 0 && !busy && (Boolean(t.unread) || codexUnreadSet.has(t.id) || unreadSet.has(`codex:${t.id}`)), ts, ms: toMs(ts) });
  }

  const runningList = entries.filter((e) => e.busy).sort(sortNewest), unreadList = entries.filter((e) => e.unread).sort(sortNewest);
  const defaultList = entries.slice().sort(sortNewest);
  const runningCount = runningList.length, unreadCount = unreadList.length, waitingCount = entries.reduce((s, e) => s + e.wait, 0);
  const firstDefaultId = unreadList[0]?.id || runningList[0]?.id || defaultList[0]?.id || '';
  const ws = state?.wsStatus || '', connHint = WS_CONN_HINTS[ws] || (ws && ws !== 'connected' ? '连接中' : '');
  const summary = `进行中 ${runningCount} · 未读 ${unreadCount}`;
  return {
    statusText: connHint ? `${summary} · ${connHint}` : summary, connHint, runningCount, unreadCount, waitingCount,
    firstRunningId: runningList[0]?.id || firstDefaultId, firstUnreadId: unreadList[0]?.id || firstDefaultId, firstDefaultId,
  };
}

export function resolveKeepAliveFocusTarget(state, target, unreadIds = []) {
  if (!state?.conversations?.length && !state?.codex?.threads?.length) return '';
  const ka = buildKeepAliveState(state, { unreadIds });
  return target === '__first_running__' ? ka.firstRunningId : target === '__first_unread__' ? ka.firstUnreadId : ka.firstDefaultId;
}

export function renderConnectionNoticeBar(noticeBar, { state, alertManager = null, onRepair, onReconnect, onRelogin } = {}) {
  if (state && isNativeAndroidApp()) updateNativeKeepAliveState(buildKeepAliveState(state, { unreadIds: alertManager?.getUnreadIds?.() || [] }));
  if (!noticeBar || !state) return;
  clearNode(noticeBar);
  const s = state.wsStatus;
  const spec = s === 'revoked' ? ['danger', `当前设备密钥已吊销或网关身份已变更（${state.wsDetail || '请重新配对'}）。`, '重新配对', 'is-primary', () => onRepair?.()]
    : s === 'auth_expired' ? ['danger', 'Cloudflare Access 登录会话已过期，需要重新验证后恢复连接。', '重新登录', 'is-primary', () => onRelogin?.()]
    : s === 'offline' ? ['warn', '当前网络已断开，网络恢复后将自动重连。', '立即重试', '', () => onReconnect?.()]
    : s === 'reconnecting' || s === 'error' ? [s === 'error' ? 'danger' : 'warn', `远程连接中断（${state.wsDetail || '正在自动重连…'}）。`, '立即重连', '', () => onReconnect?.()]
    : !state.hostAttached && s === 'connected' ? ['warn', 'Antigravity 桌面窗口当前未挂载 CDP，已自动降级为 SQLite / Transcript 只读历史模式（无实时流与审批态）。']
    : state.swUpdateAvailable ? ['info', '应用已更新到最新版，刷新即可生效。', '立即刷新', 'is-primary', () => { try { window.location.reload(); } catch {} }]
    : null;
  setHidden(noticeBar, !spec);
  if (!spec) return;
  noticeBar.setAttribute('data-tone', spec[0]);
  appendNodes(noticeBar, span('', spec[1]), spec[2] ? btnSm(spec[3], spec[2], spec[4]) : null);
}
