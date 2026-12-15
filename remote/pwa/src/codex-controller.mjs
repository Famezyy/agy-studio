import { historyForInbox } from './inbox-history.mjs';
import {
  applyCodexItemEvent, applyCodexSnapshot, applyCodexStreamDelta, applyCodexTurnEvent,
  computeCodexInboxBadgeCount, createInitialCodexState, getCodexPermissionSpec, getCodexVisibleSteps,
  isCodexItemCompleted, isCodexTurnCompleted, loadCodexSidebarCache, loadCodexUnreadIds, loadStoredEngine,
  mergeCodexInboxDelta, reconcileCodexUncertainSend, saveCodexBusySendMode, saveCodexDefaultPermMode,
  saveCodexPlanModeMap, saveCodexProjectFilter, saveCodexShowThinking, saveCodexSidebarCache,
  saveCodexUnreadIds, saveStoredEngine,
} from './codex-store.mjs';
import { buildCodexAttachItems, buildCodexFooterStatusPills, openCodexQueueModal } from './codex-composer.mjs';
import { renderCodexInboxListView } from './codex-inbox-card.mjs';
import { codexInboxFilter } from './inbox-filters.mjs';
import { pinnedProjectsFirst, toggleProjectPin } from './project-pins.mjs';
import { renderCodexOverviewPanel } from './codex-overview.mjs';
import { autoResizeTextarea } from './composer-bar.mjs';
import { syncUnifiedComposer } from './composer-sync.mjs';
import { collectEngineDraftIds, createAlertManager, renderSlashCommandBar, saveConversationDraft } from './mobile-enhancements.mjs';
import { openNewProjectModal } from './project-modal.mjs';
import {
  attachDraftFiles, createBusyRunner, createCancelArmer, createReadSyncer, flushEngineDraft,
  formatTranscriptMarkdown, renderEngineNewChatModal, renderInboxOverlayHost, switchDraftStore,
  syncInboxBadgesDom, syncTopStatusDom, wrapInboxOverlayPanel,
} from './session-engine.mjs';
import {
  CODEX_INITIAL_GROUP_LIMIT, applyLocalCodexShowMoreStep, applyLocalProjectSidebarToggle,
  createProjectSidebarSyncer, findProjectMetaForKey, reconcileDesktopSidebarState, renderFilterChipsView,
  renderSidebarListView, resolveConversationProjectInfo,
} from './sidebar-view.mjs';
import { syncDetailProject } from './timeline-view.mjs';
import {
  attrs, btnSm, clearNode, copyPlainText, div, normalizeMaxAttachments, setHidden, span, stopEv, syncEngineBadgeEl, uniqKeys,
} from './ui-helpers.mjs';
import { renderSidebarProjectsBar as renderSidebarProjectsBarView } from './workspace-shell.mjs';
import {
  OFFLINE_MSG, isArr, S, CODEX_SLASH_COMMANDS, THREAD_OBJ_KEYS, formatCodexErr, isHiddenSystemStep,
  isCodexQuestionItem, isBusyFlag, isTimeoutErr, isDisconnectErr, sortProjsByOrder, mapProjs, ensureUi,
  adaptStep, normalizeTurnPlan, normalizeCodexModelsCatalog, buildCodexContextMetrics,
} from './codex-presentation.mjs';
import { createCodexThreadView } from './codex-thread-view.mjs';

export { normalizeCodexModelsCatalog, buildCodexContextMetrics, createInitialCodexState, loadStoredEngine, saveStoredEngine };

const reqIdOf = (it) => String(it?.id || it?.requestId || '');
const stripPrefix = (raw = '') => String(raw || '').trim().replace(/^(?:codex|agy):/i, '');
const normPerm = (m) => (m === 'full-access' ? 'full-access' : 'approval');
const addUniqueThreads = (map, list) => { for (const t of list) if (t?.id && !map.has(t.id)) map.set(t.id, t); };
const canInsertThread = (t) => t?.id && !t.archived && !t.ephemeral && t.threadSource !== 'ambient_suggestions' && t.title && (t.cwd || t.projectId || t.projectName || t.provider === 'codex');

export function createCodexController({
  state, getRefs, getWsClient, canSteer, getLayoutMode, applyLayoutAttrs, getMobileHistory,
  getViewerCtrl, getConvoActionSheet, setActionNotice, renderWorkspace, renderMoreMenu,
  onOpenNotification = null, onSwitchToAgy = null, onAvailabilityChange = null,
}) {
  const cx = () => ensureUi(state.codex), sel = () => cx().selectedThreadId || '', isCodex = () => state.activeEngine === 'codex', isWsOnline = () => state.wsStatus === 'connected';
  const getMaxAttachments = () => normalizeMaxAttachments(state.maxAttachments);
  const isHostAttached = () => { const c = cx(); return 'hostAttached' in c ? Boolean(c.hostAttached) : ['ready', 'running', 'connected'].includes(c.status); };
  const isOnline = () => Boolean(isWsOnline() && isHostAttached()), canEdit = () => Boolean(canSteer() && isOnline());
  const wsCall = (m, ...a) => getWsClient()?.[m]?.(...a).catch(() => null);
  const getThread = (tid) => (tid ? (cx().threads || []).find((t) => t?.id === tid) || null : null);
  const findProj = (pid) => (pid ? (cx().projects || []).find((p) => p?.id === pid) || null : null);
  const activeTurnIdOf = (t, tid) => String(t?.activeTurnId || cx().snapshots?.[tid]?.activeTurnId || cx().streams?.[tid]?.activeTurnId || '');
  const hasDraftNow = (c = cx()) => Boolean(S(c.draftText) || c.draftMedia.length > 0);
  const hasRecentStream = (tid, nowMs = Date.now()) => {
    const st = tid ? cx().streams?.[tid] : null;
    if (!st || st.status !== 'RUNNING') return false;
    const ts = Number(st.updatedAt || 0);
    return ts > 0 ? nowMs - ts <= 15_000 : Object.values(st.itemsById || {}).some((it) => Number(it?.updatedAt || 0) > 0 && nowMs - Number(it.updatedAt) <= 15_000);
  };
  const shouldKeepRunning = (_t, tid, nowMs = Date.now()) => Boolean(tid && hasRecentStream(tid, nowMs));
  const isThreadBusy = (t, tid) => Boolean(isBusyFlag(t) || cx().snapshots?.[tid]?.activeTurnId || cx().snapshots?.[tid]?.turnActive || cx().streams?.[tid]?.status === 'RUNNING');
  const isDetailOpen = () => getLayoutMode() === 'desktop' || state.mobileView === 'detail';
  const isViewingThread = (tid) => Boolean(tid && isCodex() && !(typeof document !== 'undefined' && document.visibilityState === 'hidden') && sel() === tid && isDetailOpen());
  const localCompletedUnread = loadCodexUnreadIds(), persistUnread = () => saveCodexUnreadIds(localCompletedUnread);

  const codexAlerts = createAlertManager({
    baseTitle: 'Codex Remote', engine: 'codex',
    onOpenNotification: (ev) => (typeof onOpenNotification === 'function' ? onOpenNotification(ev) : openFromNotification(ev?.id || '')),
    resolveProjectName: (t) => t?.projectName || '',
    getSnapshot: (tid) => cx().snapshots?.[tid] || null,
    getActiveViewedCid: () => (isCodex() && isDetailOpen() ? sel() : ''),
  });
  const addPersistedUnread = (tid, notify = false) => {
    const id = S(tid);
    if (!id) return false;
    rememberLiveState(id, { unread: true });
    const added = !localCompletedUnread.has(id);
    localCompletedUnread.add(id); persistUnread();
    codexAlerts.markUnread?.(id, { convo: getThread(id), notify: Boolean(notify) });
    return added;
  };
  const syncEngineBadges = (refs, engine = state.activeEngine || 'agy') => {
    for (const b of [refs?.engineBadge, refs?.detailEngineBadge]) syncEngineBadgeEl(b, engine, cx().cdpAvailability === 'ready');
  };
  const saveDraft = (tid, txt = '') => saveConversationDraft(`codex:${tid}`, txt);
  const clearThreadDraft = (tid, clearActive = false) => {
    const c = cx();
    saveDraft(tid, ''); c.draftMediaByThread?.delete?.(tid);
    if (clearActive && sel() === tid) { c.draftText = ''; c.draftMedia = []; }
  };
  const makeDoc = (name, kind, content) => ({ name, kind, content, sizeBytes: content.length, downloadable: false });
  const getClientMsgId = (tid) => (cx().clientMsgIdByThread[tid || '__draft__'] ||= `cmsg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  const clearSendState = (tid, { clearGuard = true, clearUncertain = false, rotateId = false } = {}) => {
    const c = cx(), k = tid || '__draft__';
    if (clearGuard) delete c.pendingGuardByThread[k];
    if (clearUncertain) delete c.uncertainSendByThread[k];
    if (rotateId) delete c.clientMsgIdByThread[k];
  };
  const patchThread = (tid, patch, prepend = false) => {
    const c = cx(), list = c.threads || [], idx = list.findIndex((t) => t?.id === tid);
    c.threads = idx >= 0 ? list.map((t, i) => (i === idx ? { ...t, ...patch } : t)) : (prepend ? [patch, ...list] : list);
  };
  const clearSnapAndStream = (tid, status = 'IDLE') => {
    const c = cx(), snap = c.snapshots?.[tid], st = c.streams?.[tid];
    if (snap) { snap.turnActive = false; snap.activeTurnId = ''; if (status && snap.status === 'RUNNING') snap.status = status; }
    if (st) { st.status = 'idle'; st.activeTurnId = ''; st.updatedAt = 0; }
  };
  const clearLiveTurn = (tid, status = 'IDLE') => { patchThread(tid, { turnActive: false, isRunning: false, activeTurnId: '' }); clearSnapAndStream(tid, status); };
  const setErr = (err) => { state.actionError = formatCodexErr(err); syncComposerControls(); };
  const jumpToThread = (tid) => { if (getLayoutMode() === 'mobile') state.mobileTab = 'chats'; selectThread(tid); };

  let activeQueueModal = null, threadRefreshSeq = 0, snapshotReqSeq = 0, projectRevision = 0, authoritativeProjectSeq = -1;
  let pendingSnapshot = null, recentTimer = null, recentPending = false, recentAgain = false, probeSeq = 0, pendingNotification = '';
  const liveInsertions = new Set(), liveListChanges = new Map();
  const syncQueueModal = (tid, items = cx().queuesByThread[tid] || [], isBusy = isThreadBusy(getThread(tid), tid)) => {
    if (activeQueueModal && activeQueueModal.tid === tid) activeQueueModal.modal.updateItems(items, { isBusy });
  };
  const closeAllOverlays = (renderViewer = false) => {
    state.moreMenuOpen = state.modelPopoverOpen = state.contextPopoverOpen = state.inboxOpen = state.newChatOpen = false;
    if (state.viewer.open) { state.viewer.open = false; if (renderViewer) getViewerCtrl()?.render?.(); }
    getConvoActionSheet()?.close?.(); activeQueueModal?.close?.();
  };
  const readSyncer = createReadSyncer({ sendFn: (id) => wsCall('codexAnnotateThread', id, { unread: false }) });
  const cancelArmer = createCancelArmer({ getArmedId: () => cx().cancelConfirmArmedId, setArmedId: (v) => { cx().cancelConfirmArmedId = v; }, onChange: syncComposerControls });
  const withBusy = createBusyRunner({ setBusy: (k, v) => { cx()[k] = v; }, setError: (m) => { state.actionError = m; }, setNotice: setActionNotice, sync: syncComposerControls, formatError: formatCodexErr });
  const reconcileUi = (c) => reconcileDesktopSidebarState({
    projects: c.projects, collapsedSet: c.collapsedProjects, expandedSet: c.expandedProjectGroups,
    lastDesktopCollapsed: c.lastDesktopCollapsed, lastDesktopExpanded: c.lastDesktopExpanded,
    pendingCollapsed: c.pendingDesktopCollapsed, pendingExpanded: c.pendingDesktopExpanded,
    visibleLimitMap: c.visibleLimitByProject, pendingLimitMap: c.pendingVisibleLimit,
  });

  function rememberLiveState(id, patch) {
    if (cx().loadingThreads) liveListChanges.set(id, { ...liveListChanges.get(id), ...patch });
    if (pendingSnapshot?.id === id) Object.assign(pendingSnapshot.changes, patch);
  }
  function rememberTurnState(id) {
    if (!cx().loadingThreads && pendingSnapshot?.id !== id) return;
    const t = getThread(id);
    if (t) rememberLiveState(id, { status: t.status, turnActive: t.turnActive, isRunning: t.isRunning, activeTurnId: t.activeTurnId });
  }
  function requestMissingThreads() {
    if (!isCodex() || !isWsOnline() || recentTimer) return;
    if (recentPending) { recentAgain = true; return; }
    recentTimer = setTimeout(async () => {
      recentTimer = null;
      if (!isCodex() || !isWsOnline()) return;
      recentPending = true;
      const seq = threadRefreshSeq;
      try {
        const res = await wsCall('codexListThreads', { limit: 50, cursor: '' });
        if (seq !== threadRefreshSeq || !isCodex() || !isArr(res?.threads)) return;
        const c = cx(), known = new Set(c.threads.map((t) => t.id)), added = [];
        for (const t of res.threads) {
          if (!canInsertThread(t) || known.has(t.id)) continue;
          known.add(t.id); added.push(t);
          if (c.loadingThreads) liveInsertions.add(t.id);
        }
        if (!added.length) return;
        c.threads = [...added, ...c.threads];
        saveCodexSidebarCache(c.projects, c.threads);
        observeThreads(); syncList();
      } finally {
        recentPending = false;
        if (recentAgain) { recentAgain = false; requestMissingThreads(); }
      }
    }, 150);
  }
  function syncCodexDesktopProjects(projects) {
    if (!isArr(projects)) return;
    const c = cx();
    c.projects = projects; projectRevision++; authoritativeProjectSeq = threadRefreshSeq;
    reconcileUi(c); saveCodexSidebarCache(projects, c.threads);
  }

  const VIEW_FNS = { r: renderTopStatus, i: renderDecisionInbox, h: renderFilterChips, s: renderSidebarList, o: renderOverview, t: () => renderTimeline(), c: syncComposerControls };
  const syncViews = (k = '') => { if (isCodex()) for (const ch of k) VIEW_FNS[ch]?.(); };
  const syncList = (ex = '') => syncViews(`hso${ex}`);
  const syncAll = (ex = '') => syncViews(`hsotc${ex}`);

  function selectProject(pid, closeMobileOverview = false) {
    cx().selectedProjectId = saveCodexProjectFilter(pid || '');
    if (closeMobileOverview && getLayoutMode() === 'mobile') { state.mobileTab = 'chats'; state.mobileView = 'list'; applyLayoutAttrs(); }
    syncList();
  }
  function buildSidebarProxy(skipQueueTid = '') {
    const c = cx(), pendingByThread = new Map(), pendingInbox = [], activeDesktopId = String(c.activeDesktopThreadId || '');
    for (const it of c.inbox?.items || []) {
      if (it?.state !== 'pending') continue;
      const reqId = reqIdOf(it), kind = isCodexQuestionItem(it) ? 'question' : 'approval';
      pendingInbox.push({ id: reqId, kind });
      if (!it.threadId) continue;
      const list = pendingByThread.get(it.threadId) || [];
      list.push({ stepIndex: list.length, waitingStepHash: reqId, toolName: kind === 'question' ? '提问' : '审批', interactionCase: kind === 'question' ? 'askQuestion' : 'permission', commandLine: it.summary || '' });
      pendingByThread.set(it.threadId, list);
    }
    const conversations = (c.threads || []).filter((t) => t && !t.archived).map((t) => {
      const waitList = pendingByThread.get(t.id) || [];
      const waitingSteps = waitList.length ? waitList : Array.from({ length: Number(t.waitingCount ?? t.pendingCount ?? 0) }, (_, i) => ({ stepIndex: i, waitingStepHash: `${t.id}:w:${i}`, toolName: '待办' }));
      const busy = isThreadBusy(t, t.id);
      return {
        id: t.id, title: t.title || t.preview || t.id, summary: t.preview || '', desktopOpen: Boolean(activeDesktopId && t.id === activeDesktopId),
        pinned: Boolean(t.pinned), parentConversationId: '', waitingSteps, status: waitingSteps.length ? 'WAITING' : busy ? 'RUNNING' : (t.status || 'IDLE'),
        turnActive: busy, backgroundRunning: Boolean(t.backgroundRunning), queueContinuing: Boolean(hasPendingQueue(t.id) || (skipQueueTid && t.id === skipQueueTid)),
        stepCount: Math.max(Number(t.stepCount) || 0, c.snapshots?.[t.id]?.steps?.length ?? 0),
        lastModifiedTime: t.lastModifiedTime || t.recencyAtMs || t.updatedAtMs || t.createdAtMs || 0, projectId: t.projectId || '', projectName: t.projectName || '',
      };
    });
    reconcileUi(c);
    const orderedProjs = mapProjs(sortProjsByOrder(c.projects), { isGitRepo: true });
    return {
      activeEngine: 'codex', hostMode: 'codex', pinnedProjectIds: c.pinnedProjectIds, selectedId: sel() || null,
      selectedProjectId: c.selectedProjectId || '', filter: c.filter || 'all', searchQuery: c.searchQuery || '',
      includeSubagents: false, sidebarGroupBy: state.sidebarGroupBy === 'recent' ? 'recent' : 'project',
      pinnedCollapsed: Boolean(c.pinnedCollapsed), collapsedProjects: c.collapsedProjects, expandedProjectGroups: c.expandedProjectGroups,
      lastDesktopCollapsed: c.lastDesktopCollapsed, lastDesktopExpanded: c.lastDesktopExpanded,
      pendingDesktopCollapsed: c.pendingDesktopCollapsed, pendingDesktopExpanded: c.pendingDesktopExpanded,
      visibleLimitByProject: c.visibleLimitByProject, pendingVisibleLimit: c.pendingVisibleLimit,
      mobileTab: state.mobileTab, conversations, inboxData: { ok: true, items: pendingInbox }, tapProjects: orderedProjs,
      studioOverview: { projects: orderedProjs, worktreeByCid: {} },
    };
  }
  const syncInboxBadges = () => syncInboxBadgesDom(getRefs(), computeCodexInboxBadgeCount(cx()), state.inboxOpen);
  function renderInboxInto(container, { isOverlay = false } = {}) {
    if (!container) return;
    const c = cx(), closeInbox = () => { state.inboxOpen = false; renderDecisionInbox(); };
    const rerender = () => (isOverlay ? renderDecisionInbox() : renderSidebarList());
    const opts = {
      history: historyForInbox(state, getWsClient(), 'codex', rerender), inbox: c.inbox, canWrite: canEdit(),
      busyIds: c.inboxBusyIds, activeFilter: c.inboxFilter,
      onSelectFilter: (f) => { c.inboxFilter = codexInboxFilter.save(f); rerender(); },
      onRefresh: () => refreshInbox(), onJumpToThread: (tid) => { closeInbox(); if (tid) selectThread(tid); },
      onSubmitAnswer: (it, ans) => respondInbox(it, { answers: ans }, { jumpBack: true }),
      onSubmitApproval: (it, ch) => respondInboxApproval(it, ch, { jumpBack: true }),
    };
    if (!isOverlay) return renderCodexInboxListView(container, opts);
    wrapInboxOverlayPanel(container, (wrap) => renderCodexInboxListView(wrap, opts), { onClose: closeInbox });
  }
  function renderTopStatus() {
    const refs = getRefs();
    if (!refs || !state.identity) return;
    applyLayoutAttrs();
    const c = cx(), cdpOk = isOnline(), hostAtt = isHostAttached();
    syncTopStatusDom({
      refs, engine: 'codex', cdpReady: c.cdpAvailability === 'ready',
      wsStatus: state.wsStatus, wsDetail: state.wsDetail, wsRttMs: state.wsRttMs,
      hostAttached: hostAtt, hostConnected: cdpOk, hostText: cdpOk ? 'CDP' : '只读离线',
      hostTitle: c.statusError || (cdpOk ? `Codex 桌面 CDP (${c.cdpPort || 'cdp'})` : OFFLINE_MSG),
      presetTone: 'info', presetSafe: true, presetText: c.account?.planType ? String(c.account.planType).toUpperCase() : 'CODEX',
      presetTitle: 'Codex 独立引擎', identity: state.identity, noticeState: { ...state, hostAttached: hostAtt },
      alertManager: codexAlerts, onReconnect: () => getWsClient()?.reconnectNow?.(),
      customNotice: isWsOnline() && (!hostAtt || c.status === 'error')
        ? { tone: c.status === 'error' ? 'danger' : 'warn', text: c.status === 'error' && c.statusError ? `Codex 桌面 CDP 异常：${c.statusError}` : OFFLINE_MSG }
        : null,
    });
    syncComposerControls();
  }
  const syncProjectsBar = (refs = getRefs(), c = cx()) => {
    if (refs) renderSidebarProjectsBarView(refs, { studioOverview: { projects: sortProjsByOrder(c.projects || []) }, pinnedProjectIds: c.pinnedProjectIds, selectedProjectId: c.selectedProjectId || '' }, { onSelectProject: (pid) => selectProject(pid) });
  };
  function renderOverview() {
    const refs = getRefs(), c = cx();
    if (!refs) return;
    renderCodexOverviewPanel(refs.overviewPane, {
      codexState: { ...c, projects: pinnedProjectsFirst(c.projects, c.pinnedProjectIds) }, role: state.identity?.role || 'observe',
      onRefresh: () => refreshOverview({ force: true, manual: true }), onReconnect: () => reconnectCodex(),
      onSelectProject: (pid) => selectProject(pid, true), onSelectThread: jumpToThread,
    });
    syncProjectsBar(refs, c);
  }
  const hasPendingInbox = (tid) => Boolean(tid && (cx().inbox?.items || []).some((it) => it?.state === 'pending' && it.threadId === tid));
  const hasPendingQueue = (tid) => Boolean(tid && cx().queuesByThread?.[tid]?.length > 0);
  const isThreadActiveOrWaiting = (t, tid) => Boolean(t && (isThreadBusy(t, tid) || hasPendingInbox(tid) || Number(t.waitingCount ?? t.pendingCount ?? 0) > 0));
  const observeThreads = (skipQueueTid = '') => codexAlerts.observeConversations(buildSidebarProxy(skipQueueTid).conversations);
  const getUnreadIdsSet = () => {
    const byId = new Map((cx().threads || []).filter((t) => t?.id).map((t) => [t.id, t])), out = new Set();
    for (const id of [...codexAlerts.getUnreadIds(), ...localCompletedUnread, ...(cx().threads || []).filter((t) => Boolean(t?.unread)).map((t) => t.id)]) {
      const t = byId.get(id);
      if (!t || !isThreadActiveOrWaiting(t, id)) out.add(id);
    }
    return out;
  };
  const isThreadUnread = (threadOrId) => { const id = typeof threadOrId === 'string' ? threadOrId : String(threadOrId?.id || ''); return Boolean(id && getUnreadIdsSet().has(id)); };
  function markThreadRead(threadId, { syncServer = true } = {}) {
    const id = S(threadId);
    if (!id) return false;
    rememberLiveState(id, { unread: false });
    let chg = codexAlerts.markRead(id);
    if (localCompletedUnread.delete(id)) { persistUnread(); chg = true; }
    const t = getThread(id);
    if (t?.unread) { t.unread = false; chg = true; }
    if (syncServer && canSteer() && isWsOnline()) readSyncer.sync(id, chg);
    return chg;
  }
  const getDraftIdsSet = () => { const c = cx(); return collectEngineDraftIds({ engine: 'codex', activeId: sel(), activeText: c.draftText, activeMedia: c.draftMedia, mediaById: c.draftMediaByThread }); };
  const listArgs = () => ({ state: buildSidebarProxy(), refs: getRefs(), resolvedLayoutMode: getLayoutMode(), unreadIds: getUnreadIdsSet(), draftIds: getDraftIdsSet(), onSelectProject: (pid) => selectProject(pid) });
  function renderFilterChips() {
    const refs = getRefs(), c = cx();
    if (!refs) return;
    renderFilterChipsView({ ...listArgs(), onSelectFilter: (id) => { c.filter = id; syncViews('hs'); }, onSelectGroupBy: (id) => { state.sidebarGroupBy = id; syncViews('hs'); }, onToggleSubagents: () => {} });
    syncProjectsBar(refs, c); syncInboxBadges();
  }

  const c0 = cx();
  const projectSidebarSyncer = createProjectSidebarSyncer({
    sendFn: (payload) => { const ws = getWsClient(); return ws && isWsOnline() && canEdit() ? ws.codexSetProjectSidebarState(payload) : Promise.reject(new Error('ws_not_connected')); },
    pendingCollapsed: c0.pendingDesktopCollapsed, pendingExpanded: c0.pendingDesktopExpanded, pendingLimit: c0.pendingVisibleLimit,
    onSettledProjects: (rpcRes) => { if (isArr(rpcRes?.projects)) { syncCodexDesktopProjects(rpcRes.projects); if (isCodex()) renderSidebarList(); } },
    onError: () => setTimeout(() => { reconcileUi(cx()); if (isCodex()) renderSidebarList(); }, 220),
  });
  const enqueueProjectSync = (meta, key, keys, extra) => {
    if (getWsClient() && isWsOnline() && canEdit()) projectSidebarSyncer.enqueue({ key: meta?.id || key, keys, ...extra, payload: { projectId: meta?.id || key, projectLabel: meta?.name || key, ...extra.payload } });
  };
  const setLimitPending = (keys, val, ttlMs, collapse = false) => {
    const c = cx(), until = Date.now() + ttlMs;
    for (const k of keys) { c.visibleLimitByProject.set(k, val); c.pendingVisibleLimit.set(k, { value: val, until, ...(collapse ? { collapse: true } : {}) }); }
  };
  const toggleCollapseProject = (key) => {
    const c = cx(), res = applyLocalProjectSidebarToggle({ projects: c.projects, groupKey: key, targetSet: c.collapsedProjects, trackerMap: c.lastDesktopCollapsed, pendingMap: c.pendingDesktopCollapsed });
    if (!res) return;
    if (res.nextVal) { for (const k of res.keys) { c.visibleLimitByProject.delete(k); c.pendingVisibleLimit.delete(k); } }
    else {
      requestMissingThreads();
      const rawProj = (c.projects || []).find((p) => p && (p.id === key || p.key === key || p.name === key || (res.meta?.id && p.id === res.meta.id)));
      if (!(rawProj && rawProj.collapsed === false && rawProj.hasShowMore === false)) setLimitPending(res.keys, CODEX_INITIAL_GROUP_LIMIT, 2000);
    }
    enqueueProjectSync(res.meta, key, res.keys, { field: 'collapsed', targetVal: res.nextVal, payload: { collapsed: res.nextVal } });
    renderSidebarList();
  };
  const toggleExpandGroup = (key, opts = null) => {
    const c = cx();
    if (opts?.collapse) {
      const meta = findProjectMetaForKey(c.projects, key), keys = uniqKeys(key, meta?.id, meta?.key, meta?.name);
      setLimitPending(keys, CODEX_INITIAL_GROUP_LIMIT, 2500, true);
      enqueueProjectSync(meta, key, keys, { field: 'visibleLimit', targetVal: CODEX_INITIAL_GROUP_LIMIT, collapse: true, payload: { expandedMore: false } });
      return renderSidebarList();
    }
    const totalItems = Number.isFinite(Number(opts?.totalItems)) ? Number(opts.totalItems)
      : (c.threads || []).filter((t) => t && !t.archived && !t.pinned && resolveConversationProjectInfo(buildSidebarProxy(), t).key === key).length;
    const res = applyLocalCodexShowMoreStep({ projects: c.projects, groupKey: key, totalItems, visibleLimitMap: c.visibleLimitByProject, pendingLimitMap: c.pendingVisibleLimit });
    if (!res) return;
    enqueueProjectSync(res.meta, key, res.keys, { field: 'visibleLimit', targetVal: res.nextLimit, isStep: true, payload: { expandedMore: true } });
    renderSidebarList();
  };
  function renderSidebarList() {
    const refs = getRefs(), c = cx();
    if (!refs) return;
    syncDetailProject(refs, { selectedId: sel(), tapProjects: c.projects }, getThread(sel()));
    if (getLayoutMode() === 'mobile' && state.mobileTab === 'approvals') return renderInboxInto(refs.sidebarList);
    renderSidebarListView({
      ...listArgs(), onSelectConversation: (tid) => selectThread(tid), mobileHistory: getMobileHistory?.(),
      onToggleProjectPin: (pid) => { toggleProjectPin('codex', c.pinnedProjectIds, pid); syncList(); },
      onToggleCollapsePinned: () => { c.pinnedCollapsed = !c.pinnedCollapsed; renderSidebarList(); },
      onToggleCollapseProject: toggleCollapseProject, onToggleExpandGroup: toggleExpandGroup,
      onOpenProjectGit: ({ projectId }) => getViewerCtrl()?.openGit({ projectId }),
      onOpenNewProject: null, onOpenNewChatInProject: canEdit() ? (pid) => openNewChat(pid) : null,
      onOpenConvoActions: (convo) => getConvoActionSheet()?.open(convo),
    });
  }
  function renderDecisionInbox() {
    const refs = getRefs();
    if (!refs || !state.identity) return;
    syncInboxBadges();
    renderInboxOverlayHost(refs.inboxHost, { show: Boolean(state.inboxOpen && getLayoutMode() === 'desktop'), renderFn: (host) => renderInboxInto(host, { isOverlay: true }) });
  }
  function renderNewChat() {
    renderEngineNewChatModal(getRefs()?.newChatModal, {
      state, open: Boolean(state.newChatOpen && canEdit()), projects: mapProjs(cx().projects), online: isOnline(),
      onSubmit: () => submitNewChat(),
      onClose: () => { if (!state.newChatBusy) { const mh = getMobileHistory?.(); if (mh) mh.leaveModal(); else { state.newChatOpen = false; state.newChatError = ''; renderNewChat(); } } },
    });
  }
  function confirmUncertainSendFromLive(tid, { turnStarted = false, step = null } = {}) {
    const c = cx(), rec = tid ? c.uncertainSendByThread?.[tid] : null;
    if (!rec) return false;
    const wantId = S(rec.clientUserMessageId), wantTxt = S(rec.textFull || rec.textPreview);
    const isUser = Boolean(step && (step.type === 'USER_INPUT' || step.codexKind === 'userMessage' || step.type === 'userMessage'));
    const cid = isUser ? S(step.clientId || step.clientUserMessageId) : '';
    if (!(turnStarted || (isUser && ((wantId && cid === wantId) || (wantTxt && S(step.text) === wantTxt))))) return false;
    clearSendState(tid, { clearGuard: true, clearUncertain: true, rotateId: true });
    if (sel() === tid && (!wantTxt || S(c.draftText) === wantTxt)) { c.draftText = ''; saveDraft(tid); }
    setActionNotice('上一条消息已送达 Codex，无需重发'); syncComposerControls();
    return true;
  }
  function applyDraftText(tid, text, focus = false, fastTyping = false) {
    const c = cx(), refs = getRefs(), di = refs?.draftInput, prevHas = hasDraftNow(c);
    const hadGuard = Boolean(tid && c.draftText !== text && c.pendingGuardByThread?.[tid]);
    if (tid && c.draftText !== text) clearSendState(tid, { clearGuard: true, rotateId: true });
    c.draftText = text;
    if (tid) saveDraft(tid, text);
    const changedHas = prevHas !== hasDraftNow(c);
    if (di && di.value !== text) di.value = text;
    if (di) autoResizeTextarea(di);
    if (fastTyping && refs) {
      if (refs.sendBtn) refs.sendBtn.disabled = !canEdit() || !sel() || c.sendBusy || !hasDraftNow(c);
      if (refs.slashBar && (text.startsWith('/') || !refs.slashBar.classList.contains('rc-hidden'))) {
        renderSlashCommandBar(refs.slashBar, { draftText: text, slashCommands: CODEX_SLASH_COMMANDS, writable: canSteer(), online: Boolean(isOnline() && sel() && !c.sendBusy), onPick: (cmd) => applyDraftText(tid, cmd, true) });
      }
      if (hadGuard) syncActionBanner(refs.actionBanner, c, tid);
      if (changedHas && isCodex()) renderSidebarList();
      return;
    }
    syncComposerControls();
    if (changedHas && isCodex()) renderSidebarList();
    if (focus) di?.focus();
  }
  function syncActionBanner(banner, c, tid) {
    if (!banner) return false;
    clearNode(banner);
    const g = tid ? c.pendingGuardByThread?.[tid] : null, u = tid ? c.uncertainSendByThread?.[tid] : null, gk = g?.kind;
    if (gk !== 'desktop_draft' && gk !== 'turn_ended' && !u) return false;
    setHidden(banner, false); attrs(banner, { 'data-tone': 'warn' });
    const acts = div('rc-codex-guard-actions'), addAct = (cls, lbl, fn) => acts.appendChild(btnSm(cls, lbl, stopEv(fn)));
    let msgText = '连接中断，发送结果待核对（请刷新确认，不会自动重发）';
    if (gk === 'desktop_draft') { msgText = `电脑当前会话有未发送草稿${g.preview ? `（${g.preview}…）` : ''}，确认仍要发送吗？（不会清空电脑草稿）`; addAct('is-primary', '确认继续发送', () => sendDraft({ forceIgnoreDesktopDraft: true })); }
    else if (gk === 'turn_ended') { msgText = '当前轮次已结束，已取消立即引导。请确认是否作为新消息发送'; addAct('is-primary', '作为新消息发送', () => sendDraft({ sendModeOverride: 'auto' })); }
    else if (isWsOnline()) addAct('', '刷新核对', () => refreshSnapshot(tid));
    if (g) addAct('', '取消', () => { clearSendState(tid); syncComposerControls(); });
    banner.appendChild(div('rc-codex-guard-bar', span('', msgText), acts.childNodes.length ? acts : null));
    return true;
  }
  function syncComposerControls() {
    const refs = getRefs();
    if (!refs) return;
    const c = cx(), writable = canSteer(), online = isOnline(), wOk = writable && online, tid = sel(), hasSel = Boolean(tid);
    const activeThread = getThread(tid), isBusy = Boolean(hasSel && isThreadBusy(activeThread, tid));
    const setPop = (m, cxp) => { state.modelPopoverOpen = m; state.contextPopoverOpen = cxp; if (m && !c.models?.length) refreshModels(); syncComposerControls(); };
    syncUnifiedComposer({
      refs, state, writable, online, hasSelection: hasSel, selectedId: tid, isBusy, sendBusy: c.sendBusy, cancelBusy: c.cancelBusy,
      cancelArmed: Boolean(c.cancelConfirmArmedId && c.cancelConfirmArmedId === tid), newChatBusy: state.newChatBusy,
      busySendLabel: c.busySendMode === 'steer' ? '引导' : '排队',
      roleBannerText: !writable ? '只读观察模式 · 如需在 Codex 模式发送或审批，请在电脑端升为协作 (steer)' : !online ? OFFLINE_MSG : 'Codex 桌面 CDP 模式：支持远程发送、Plan 模式、忙时排队/引导与收件箱审批。',
      roleBannerTone: !writable ? 'info' : online ? 'ok' : 'warn',
      roleBannerPillText: !writable ? 'READ-ONLY' : online ? String(state.identity?.role || 'steer').toUpperCase() : '离线只读',
      renderNewChat, rawStepPlan: hasSel ? normalizeTurnPlan(c.planByThread?.[tid]) : null,
      stepPlanToggleMap: c.stepPlanToggleByThread, stepPlanDismissedMap: c.stepPlanDismissedByThread,
      draftText: c.draftText, draftMedia: c.draftMedia, maxAttachments: getMaxAttachments(),
      viewerCtrl: getViewerCtrl?.(), provider: 'codex',
      draftPlaceholder: !online ? OFFLINE_MSG : getLayoutMode() === 'mobile' ? '输入指令…' : '输入指令继续当前会话（⌘/Ctrl+Enter 发送）…',
      onRemoveMedia: (id) => { const p = hasDraftNow(c); c.draftMedia = c.draftMedia.filter((m) => m.id !== id); syncComposerControls(); if (p !== hasDraftNow(c)) renderSidebarList(); },
      slashCommands: CODEX_SLASH_COMMANDS, onPickSlash: (cmd) => applyDraftText(tid, cmd, true),
      queueBarProps: {
        state: c, canWrite: wOk, isBusy, activeThread, allowStartWhileBusy: c.queuesByThread?.[tid]?.length === 1,
        startLabel: isBusy ? '立即引导' : '立即执行',
        onOpenQueueSheet: () => openQueueManager(tid, activeThread?.title || tid, isBusy),
        onOpenMergeSheet: () => openQueueManager(tid, activeThread?.title || tid, isBusy, { initialSelectAll: true }),
        onStartQueued: (it) => (isBusy ? steerQueuedItem(tid, it).catch(setErr) : runQueueOp(() => getWsClient()?.codexQueueStart(tid, it?.id), tid, '已启动队列消息')),
        onDeleteQueued: (it) => runQueueOp(() => getWsClient()?.codexQueueDelete(tid, it?.id), tid, '已移除队列消息'),
      },
      footerProps: {
        catalog: normalizeCodexModelsCatalog(c), studioPrefs: { showModelDots: true, showEffortBar: true }, showHiddenModels: false,
        modelBusy: c.modelSelectBusy, metrics: hasSel ? buildCodexContextMetrics(c.tokenUsageByThread?.[tid]) : null, quota: null,
        compactBusy: c.compactBusy, compactSupported: true,
        extraPills: buildCodexFooterStatusPills({ state: c, tid, canWrite: wOk, onTogglePlanMode: togglePlanMode, onToggleBusySendMode: setBusySendMode }),
        attachPlanActive: Boolean(c.planModeByThread?.[tid || '__draft__']),
        extraAttachItems: buildCodexAttachItems({ state: c, tid, canWrite: wOk, permissionMode: getThreadPermissionMode(tid), onTogglePlanMode: togglePlanMode, onTogglePermissionMode: (p) => setThreadPermissionMode(tid, p), onToggleBusySendMode: setBusySendMode }),
        onSelectModelOption: selectModelOption, onCompact: compactThread,
      },
      onToggleModelPopover: () => setPop(!state.modelPopoverOpen, false), onToggleContextPopover: () => setPop(false, !state.contextPopoverOpen),
      onCloseModelPopover: () => setPop(false, state.contextPopoverOpen), onCloseContextPopover: () => setPop(state.modelPopoverOpen, false),
      syncSelf: syncComposerControls, renderCustomActionBanner: (banner) => syncActionBanner(banner, c, tid),
    });
  }

  const getDefaultPermissionMode = () => normPerm(cx().defaultPermissionMode);
  const getBusySendMode = () => (cx().busySendMode === 'steer' ? 'steer' : 'queue');
  const getThreadPermissionMode = (tid) => normPerm((tid && cx().permissionModeByThread?.[tid]) || getThread(tid)?.permissionMode || cx().defaultPermissionMode || 'approval');
  const setModePref = (key, saveFn, noticeFn, postFn = syncComposerControls) => (v) => { const c = cx(); c[key] = saveFn(v); setActionNotice(noticeFn(c[key])); renderMoreMenu(); postFn(); };
  const setDefaultPermissionMode = setModePref('defaultPermissionMode', saveCodexDefaultPermMode, (v) => `新会话默认权限已切为：${v === 'full-access' ? '完全权限' : '请求批准'}`);
  const setBusySendMode = setModePref('busySendMode', saveCodexBusySendMode, (v) => `忙时发送已切为：${v === 'steer' ? '立即引导' : '排队'}`);
  const getShowThinking = () => Boolean(cx().showThinking);
  const setShowThinking = setModePref('showThinking', (v) => saveCodexShowThinking(Boolean(v)), (v) => (v ? '已开启显示 Codex 思考过程' : '已隐藏 Codex 思考过程'), () => { if (isCodex()) renderTimeline(); });

  function setThreadPermissionMode(tid, nextMode) {
    if (!tid) return;
    const mode = normPerm(nextMode);
    cx().permissionModeByThread[tid] = mode; patchThread(tid, { permissionMode: mode });
    if (canEdit()) wsCall('codexUpdateSettings', { threadId: tid, ...getCodexPermissionSpec(mode) });
    setActionNotice(mode === 'full-access' ? '已切为完全权限' : '已切为请求批准'); syncComposerControls();
  }
  function buildCollabPayload(isPlan, modelOv = '', effOv = '') {
    const c = cx(), active = getThread(sel());
    return {
      mode: isPlan ? 'plan' : 'default',
      settings: { model: modelOv || active?.model || c.preferredModel || c.defaultModel || c.models?.[0]?.model || '', reasoning_effort: effOv || active?.reasoningEffort || c.preferredEffort || (isPlan ? 'medium' : null) || null, developer_instructions: null },
    };
  }
  function togglePlanMode(nextPlan) {
    if (!canEdit()) return;
    const c = cx(), tid = sel();
    c.planModeByThread[tid || '__draft__'] = Boolean(nextPlan); saveCodexPlanModeMap(c.planModeByThread);
    if (tid) wsCall('codexUpdateSettings', { threadId: tid, collaborationMode: buildCollabPayload(Boolean(nextPlan)) });
    setActionNotice(nextPlan ? '已切为计划模式 (Plan)' : '已切回普通模式'); syncComposerControls();
  }
  async function selectModelOption(opt) {
    const ws = getWsClient(), c = cx();
    if (!ws || !canEdit() || !opt?.model) return;
    const rawVal = String(opt.model), exact = (c.models || []).some((m) => m && (m.model === rawVal || m.id === rawVal)), sep = exact ? -1 : rawVal.lastIndexOf('::');
    const model = sep >= 0 ? rawVal.slice(0, sep) : rawVal, effort = sep >= 0 ? rawVal.slice(sep + 2) : '';
    state.modelPopoverOpen = false;
    await withBusy('modelSelectBusy', async () => {
      c.preferredModel = model; c.preferredEffort = effort; const tid = sel();
      if (tid) {
        await ws.codexUpdateSettings({ threadId: tid, model, ...(effort ? { effort } : {}), ...(c.planModeByThread?.[tid] ? { collaborationMode: buildCollabPayload(true, model, effort) } : {}) });
        patchThread(tid, effort ? { model, reasoningEffort: effort } : { model });
      }
    }, `已切换 Codex 模型：${opt.customLabel || model}`);
  }
  const attachFiles = (files) => {
    const c = cx(), tid = sel();
    return attachDraftFiles({
      files, canWrite: canEdit(), getText: () => c.draftText, getMedia: () => c.draftMedia, setMedia: (next) => { c.draftMedia = next; },
      maxAttachments: getMaxAttachments(), wsClient: getWsClient(), cascadeId: tid, provider: 'codex', isTargetActive: () => isCodex() && sel() === tid,
      formatError: formatCodexErr, setActionError: (m) => { state.actionError = m; }, setActionNotice, syncComposer: syncComposerControls,
      mediaMap: c.draftMediaByThread, onDraftPresenceChanged: () => { if (isCodex()) renderSidebarList(); }, uploadPrefix: 'cup', uploadNoticePrefix: '已上传 Codex 附件',
    });
  };
  async function sendDraft({ forceIgnoreDesktopDraft = false, sendModeOverride = '' } = {}) {
    const ws = getWsClient(), c = cx(), tid = sel();
    if (!ws || !tid || !canEdit() || c.sendBusy || !hasDraftNow(c)) return;
    if (c.draftMedia.some((m) => m?.uploading)) { state.actionError = '附件仍在上传中，请稍候再发送'; return syncComposerControls(); }
    const textSnap = c.draftText, mediaSnap = c.draftMedia.slice(), active = getThread(tid), busy = isThreadBusy(active, tid);
    const sendMode = sendModeOverride || (busy || hasPendingQueue(tid) ? getBusySendMode() : 'auto');
    const expectedTurnId = sendMode === 'steer' && busy ? activeTurnIdOf(active, tid) : '';
    const model = active?.model || c.preferredModel || c.defaultModel || '', effort = active?.reasoningEffort || c.preferredEffort || '';
    const media = mediaSnap.filter((m) => m && m.kind !== 'file' && m.dataBase64).map(({ name, mimeType, dataBase64 }) => ({ name, mimeType, dataBase64 }));
    const uploadedFiles = mediaSnap.filter((m) => m && m.kind === 'file' && m.hostPath).map((m) => ({ hostPath: m.hostPath, fileName: m.name, mimeType: m.mimeType }));
    const permSpec = c.permissionModeByThread?.[tid] ? getCodexPermissionSpec(normPerm(c.permissionModeByThread[tid])) : null;
    const clientUserMessageId = getClientMsgId(tid);
    clearSendState(tid, { clearGuard: true });
    c.sendBusy = true; state.actionError = ''; syncComposerControls();
    try {
      const res = await ws.codexSendMessage({
        threadId: tid, text: textSnap, media, uploadedFiles, sendMode, clientUserMessageId,
        ...(forceIgnoreDesktopDraft ? { forceIgnoreDesktopDraft: true } : {}),
        ...(c.planModeByThread?.[tid] ? { collaborationMode: buildCollabPayload(true, model, effort) } : {}),
        ...(permSpec ? { permissionMode: permSpec.permissionMode, approvalPolicy: permSpec.approvalPolicy, sandboxPolicy: permSpec.sandboxPolicy } : {}),
        ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(expectedTurnId ? { expectedTurnId } : {}),
      });
      clearSendState(tid, { clearGuard: true, clearUncertain: true, rotateId: true });
      if (sel() === tid) {
        if (c.draftText === textSnap) { c.draftText = ''; saveDraft(tid); }
        if (c.draftMedia.length === mediaSnap.length) { c.draftMedia = []; c.draftMediaByThread.delete(tid); }
      } else clearThreadDraft(tid);
      if (res?.mode === 'queued') {
        const curQ = isArr(c.queuesByThread[tid]) ? c.queuesByThread[tid] : [];
        if (res.queuedSubmission && !curQ.some((q) => q?.id === res.queuedSubmission.id)) c.queuesByThread[tid] = [...curQ, res.queuedSubmission];
        setActionNotice('已加入待发队列');
      } else if (res?.mode === 'steered') setActionNotice('已立即引导当前执行轮次');
      else { applyCodexTurnEvent(c, { threadId: tid, phase: 'started', turn: res?.turn || { id: '', status: 'inProgress' } }); setActionNotice(res?.fallbackToNewTurn ? '上一轮已结束，已自动开启新轮次' : '指令已发送至 Codex'); }
      observeThreads(); syncViews('st');
    } catch (err) {
      const code = String(err?.code || ''), msg = String(err?.message || ''), hasErr = (k) => code.includes(k) || msg.includes(k);
      if (hasErr('desktop_has_unsent_draft')) {
        const rawPrev = err?.detail || err?.data?.detail || err?.data?.desktopDraftPreview || err?.data?.draftPreview || err?.desktopDraftPreview || (msg.includes(':') ? msg.slice(msg.indexOf(':') + 1).trim() : '');
        c.pendingGuardByThread[tid] = { kind: 'desktop_draft', preview: String(rawPrev || '').slice(0, 48), clientUserMessageId };
      } else if (sendMode === 'steer' && hasErr('turn_already_ended')) {
        if (active) clearLiveTurn(tid, '');
        c.pendingGuardByThread[tid] = { kind: 'turn_ended', clientUserMessageId };
      } else if (isDisconnectErr(err, isWsOnline())) {
        const trimTxt = textSnap.trim();
        c.uncertainSendByThread[tid] = { clientUserMessageId, textPreview: trimTxt.slice(0, 48), textFull: trimTxt, sentAt: Date.now() };
        if (isWsOnline() && isTimeoutErr(err)) setTimeout(() => { if (isWsOnline() && c.uncertainSendByThread?.[tid]?.clientUserMessageId === clientUserMessageId) refreshSnapshot(tid); }, 1500)?.unref?.();
      } else if (sel() === tid) state.actionError = formatCodexErr(err);
    } finally { c.sendBusy = false; syncComposerControls(); }
  }
  async function interruptTurn() {
    const ws = getWsClient(), tid = sel();
    if (!ws || !tid || !canEdit() || cx().cancelBusy || !cancelArmer.armOrConsume(tid)) return;
    await withBusy('cancelBusy', () => ws.codexInterruptTurn(tid, activeTurnIdOf(getThread(tid), tid)), '已发送中断指令');
  }
  async function compactThread() {
    const ws = getWsClient(), tid = sel();
    if (!ws || !tid || !canEdit() || cx().compactBusy) return;
    state.contextPopoverOpen = false;
    await withBusy('compactBusy', async () => { await ws.codexCompactThread(tid); refreshSnapshot(tid); }, '已触发 Codex 上下文压缩 (/compact)');
  }
  const threadWrite = (tid, ok, fn) => {
    const ws = getWsClient();
    if (!ws || !tid || !canEdit() || !ok) return Promise.resolve(false);
    state.actionError = '';
    return fn(ws, cx()).then(() => { refreshThreads(); return true; }, (err) => { setErr(err); return false; });
  };
  const removeThreadLocally = (threadId, notice) => {
    const c = cx();
    markThreadRead(threadId, { syncServer: false });
    c.threads = (c.threads || []).filter((t) => t && t.id !== threadId);
    if (c.selectedThreadId === threadId) { c.selectedThreadId = ''; c.draftText = ''; c.draftMedia = []; if (getLayoutMode() === 'mobile') { state.mobileView = 'list'; applyLayoutAttrs(); } }
    setActionNotice(notice);
  };
  const annotateThread = (threadId, patch) => threadWrite(threadId, patch && typeof patch === 'object', async (ws) => {
    const res = await ws.codexAnnotateThread(threadId, patch);
    if (patch.archived === true) { clearThreadDraft(threadId); removeThreadLocally(threadId, '已归档 Codex 会话'); }
    else {
      const pid = patch.projectId !== undefined ? S(patch.projectId) : undefined, proj = findProj(pid);
      patchThread(threadId, { ...patch, ...(res?.thread && typeof res.thread === 'object' ? res.thread : {}), ...(pid !== undefined ? { projectId: pid, projectName: pid ? (proj?.name || pid) : '' } : {}) });
      setActionNotice(pid !== undefined ? (pid ? `已移动到项目「${proj?.name || pid}」` : '已移出当前项目') : typeof patch.unread === 'boolean' ? (patch.unread ? '已标记为未读' : '已标记为已读') : typeof patch.pinned === 'boolean' ? (patch.pinned ? '已置顶 Codex 会话' : '已取消置顶') : '已重命名 Codex 会话');
    }
    syncAll();
  });
  const toggleUnread = (threadId, nextUnread) => {
    const target = typeof nextUnread === 'boolean' ? nextUnread : !isThreadUnread(threadId);
    if (!target) markThreadRead(threadId, { syncServer: false }); else addPersistedUnread(threadId, false);
    return annotateThread(threadId, { unread: target });
  };
  const moveProject = (threadId, nextProjectId) => annotateThread(threadId, { projectId: S(nextProjectId) });
  const forkThread = (threadId) => threadWrite(threadId, true, async (ws, c) => {
    const forked = (await ws.codexForkThread(threadId))?.thread || null;
    if (forked?.id) c.threads = [forked, ...(c.threads || []).filter((t) => t && t.id !== forked.id)];
    setActionNotice('已创建分支对话');
    if (forked?.id) selectThread(forked.id); else syncList();
  });
  const deleteThread = (threadId) => threadWrite(threadId, true, async (ws, c) => {
    await ws.codexDeleteThread(threadId);
    clearThreadDraft(threadId);
    for (const k of ['snapshots', 'streams', 'queuesByThread', ...THREAD_OBJ_KEYS]) delete c[k]?.[threadId];
    removeThreadLocally(threadId, '已永久删除 Codex 会话'); syncAll();
  });
  async function copyWithNotice(text, emptyMsg, okMsg, failMsg = '') {
    if (!text) { setActionNotice(emptyMsg); return false; }
    const ok = await copyPlainText(text);
    if (ok || failMsg) setActionNotice(ok ? okMsg : failMsg);
    return ok;
  }
  const copyTranscript = (convo) => convo?.id ? copyWithNotice(formatTranscriptMarkdown(convo.title || convo.id, getCodexVisibleSteps(cx(), convo.id), { assistantLabel: 'Codex' }), '该会话暂无可复制文本', '已复制会话 Markdown') : Promise.resolve(false);
  const copyCwd = (convo) => copyWithNotice(S(convo?.cwd), '该会话未设置工作目录', '已复制工作目录', '复制失败，请检查剪贴板权限');

  async function syncQueueCall(tid, promiseFn, notice = '') {
    const r = await promiseFn();
    if (Array.isArray(r?.items)) cx().queuesByThread[tid] = r.items;
    setActionNotice(r?.cleanupPending ? '已发送，但有原消息未移除，请检查队列，避免重复发送' : notice);
    syncComposerControls();
    return r;
  }
  async function steerQueuedItem(tid, item, text) {
    const ws = getWsClient();
    if (!ws || !canEdit()) throw new Error('当前无法发送，请检查连接和写入权限');
    return syncQueueCall(tid, () => ws.codexQueueSteer(tid, item.id, { expectedTurnId: activeTurnIdOf(getThread(tid), tid), text }), '已立即引导当前执行轮次');
  }
  async function runQueueOp(promiseFn, tid, notice = '') {
    if (!canEdit() || !tid) return;
    try { await syncQueueCall(tid, promiseFn, notice); } catch (err) { setErr(err); }
  }
  function openQueueManager(tid, threadTitle, isBusy, { initialSelectAll = false } = {}) {
    const ws = getWsClient(), c = cx();
    if (!ws || !tid) return;
    activeQueueModal?.close?.();
    const qCall = (fn, notice = '') => syncQueueCall(tid, fn, notice);
    const modal = openCodexQueueModal({
      threadTitle, items: c.queuesByThread?.[tid] || [], isBusy, canWrite: canEdit(), initialSelectAll,
      attachments: { wsClient: ws, cascadeId: tid, provider: 'codex', max: getMaxAttachments(), viewer: getViewerCtrl?.() },
      onUpdateItem: (it, txt, edit) => qCall(() => ws.codexQueueUpdate(tid, it.id, txt, edit)),
      onDeleteItem: (it) => qCall(() => ws.codexQueueDelete(tid, it.id)),
      onReorderItems: (ids) => qCall(() => ws.codexQueueReorder(tid, ids)),
      onStartItem: (it) => qCall(() => ws.codexQueueStart(tid, it?.id), '已启动队列消息'),
      onSteerItem: async (it, text) => { try { return await steerQueuedItem(tid, it, text); } catch (err) { throw new Error(formatCodexErr(err)); } },
      onMergeSendItems: (picked, _txt, textOverrides) => qCall(() => ws.codexQueueMergeSend(tid, picked.map((x) => x?.id).filter(Boolean), { textOverrides }), `已合并发送 ${picked.length} 条队列消息`),
      onClose: () => { if (activeQueueModal?.modal === modal) activeQueueModal = null; },
    });
    if (modal) activeQueueModal = { tid, modal, close: () => modal.close() };
  }
  async function submitNewChat() {
    const ws = getWsClient(), c = cx(), text = S(state.newChatPrompt);
    if (!ws || !canEdit() || state.newChatBusy || !text) return;
    const pid = S(state.newChatProjectId), proj = findProj(pid), permMode = getDefaultPermissionMode();
    state.newChatBusy = true; state.newChatError = ''; renderNewChat();
    try {
      const res = await ws.codexCreateThread({
        projectId: pid, cwd: proj?.rootPath || '', text, ...getCodexPermissionSpec(permMode),
        ...(c.preferredModel || c.defaultModel ? { model: c.preferredModel || c.defaultModel } : {}),
        ...(c.preferredEffort ? { effort: c.preferredEffort } : {}),
      });
      const created = res?.thread || null, tid = created?.id || '', turnId = String(res?.turn?.id || created?.activeTurnId || '');
      state.newChatOpen = false; state.newChatPrompt = ''; state.newChatBusy = false; setActionNotice('新 Codex 会话已启动'); renderNewChat();
      if (tid) {
        c.permissionModeByThread[tid] = normPerm(created?.permissionMode || permMode);
        const rPid = created.projectId || pid || '', rProjName = created.projectName || (rPid ? findProj(rPid)?.name || proj?.name || rPid : '');
        const entry = { ...created, permissionMode: c.permissionModeByThread[tid], title: created.title || text.slice(0, 96), preview: created.preview || text, turnActive: true, isRunning: true, activeTurnId: turnId, status: 'RUNNING', lastModifiedTime: created.lastModifiedTime || Date.now(), ...(rPid ? { projectId: rPid, projectName: rProjName } : {}) };
        c.threads = [entry, ...(c.threads || []).filter((t) => t && t.id !== tid)];
        c.snapshots[tid] = { threadId: tid, hydrated: true, steps: [{ itemId: `opt-u-${turnId || Date.now()}`, turnId, idx: 0, type: 'USER_INPUT', codexKind: 'userMessage', text, status: 'DONE', optimistic: true, createdAt: Date.now() }], activeTurnId: turnId, turnActive: true, status: 'RUNNING', hasMore: false, backwardsCursor: null, source: 'codex' };
        applyCodexTurnEvent(c, { threadId: tid, phase: 'started', turn: res?.turn || { id: turnId, status: 'inProgress' } });
        selectThread(tid);
      }
      refreshThreads();
    } catch (err) { state.newChatError = formatCodexErr(err); } finally { if (state.newChatBusy) { state.newChatBusy = false; renderNewChat(); } }
  }
  async function respondInbox(item, payload, { jumpBack = false } = {}) {
    const ws = getWsClient(), c = cx(), reqKey = reqIdOf(item);
    if (!ws || !reqKey || !canEdit() || c.inboxBusyIds[reqKey]) return;
    const ae = getRefs()?.timeline?.ownerDocument?.activeElement;
    if (ae && getRefs()?.timeline?.querySelector?.('.rc-codex-inline-host')?.contains(ae)) ae.blur?.();
    c.inboxBusyIds[reqKey] = true; state.actionError = ''; syncViews('ist');
    try {
      const res = await ws.codexRespondInbox({ requestId: item.requestId ?? item.id, threadId: item.threadId, itemId: item.itemId, ...payload });
      if (!res?.ok) throw new Error(res?.error || 'respond_failed');
      mergeCodexInboxDelta(c, { upsert: [{ ...item, state: 'answered', updatedAt: Date.now() }] });
      if (item?.method === 'item/plan/requestImplementation') {
        if (res.exitPlanMode === true || res.action === 'implement') {
          const planTid = item.threadId || sel();
          if (planTid) { (c.planModeByThread ??= Object.create(null))[planTid] = false; saveCodexPlanModeMap(c.planModeByThread); }
          setActionNotice('已确认并开始实施计划');
        } else setActionNotice('已发送调整意见，继续完善计划');
      } else setActionNotice('已提交回答并写回 Codex');
      if (jumpBack && item.threadId) { state.inboxOpen = false; jumpToThread(item.threadId); }
    } catch (err) { state.actionError = formatCodexErr(err); } finally { delete c.inboxBusyIds[reqKey]; syncViews('ihstc'); }
  }
  const respondInboxApproval = (item, ch, opts) => respondInbox(item, ch && typeof ch === 'object' && 'decision' in ch ? { decision: ch.decision, scope: ch.scope, permissions: ch.permissions } : { decision: ch }, opts);
  async function selectThread(threadId, { skipHistoryPush = false } = {}) {
    if (!threadId) return;
    const c = cx(), prev = sel();
    if (prev === threadId && state.mobileView === 'detail' && skipHistoryPush && c.snapshots?.[threadId]?.hydrated) { markThreadRead(threadId); return; }
    if (prev !== threadId && activeQueueModal && activeQueueModal.tid !== threadId) { activeQueueModal.close(); activeQueueModal = null; }
    if (switchDraftStore({ prevId: prev, nextId: threadId, storagePrefix: 'codex:', target: c, mediaMap: c.draftMediaByThread, maxAttachments: getMaxAttachments() })) {
      cancelArmer.reset(); c.snapshotError = state.actionError = ''; state.modelPopoverOpen = state.contextPopoverOpen = false;
    }
    c.selectedThreadId = threadId; state.mobileView = 'detail';
    markThreadRead(threadId);
    if (!skipHistoryPush) getMobileHistory?.()?.enterDetail(threadId);
    c.loadingSnapshot = !c.snapshots?.[threadId]?.hydrated;
    if (isCodex()) renderWorkspace();
    const ws = getWsClient();
    if (!ws || !isWsOnline()) return;
    const snapPromise = refreshSnapshot(threadId);
    ws.codexWatchThread(threadId).catch(() => {});
    await snapPromise;
  }
  async function refreshSnapshot(threadId) {
    const ws = getWsClient(), c = cx();
    if (!ws || !threadId) return false;
    const reqSeq = ++snapshotReqSeq, hadSnap = Boolean(c.snapshots?.[threadId]?.hydrated), changes = {};
    pendingSnapshot = { id: threadId, changes };
    const prevBadgeCount = computeCodexInboxBadgeCount(c);
    const pendingSig = () => (c.inbox?.items || []).filter((it) => it?.state === 'pending' && (!it.threadId || it.threadId === threadId)).map(reqIdOf).join('|');
    const prevPendingSig = pendingSig();
    let inboxMerged = false;
    c.loadingSnapshot = !hadSnap; c.snapshotError = '';
    if (!hadSnap && sel() === threadId) syncViews('t');
    try {
      const res = await ws.codexFetchSnapshot(threadId, { limit: hadSnap ? 15 : 6 });
      if (reqSeq !== snapshotReqSeq) return false;
      const thread = res?.thread && { ...res.thread, ...changes }, hasLiveTurn = 'turnActive' in changes;
      const activeTurnId = String((hasLiveTurn ? changes.activeTurnId : res?.activeTurnId || thread?.activeTurnId) || '');
      const turnActive = Boolean(activeTurnId || thread?.isRunning || changes.turnActive);
      applyCodexSnapshot(c, threadId, { ...res, activeTurnId, turnActive, status: turnActive ? 'RUNNING' : 'IDLE' });
      for (const s of isArr(res?.streamItems) ? res.streamItems : []) {
        if ((!hasLiveTurn || (turnActive && s?.turnId === activeTurnId)) && s?.itemId && s.text && !c.streams?.[threadId]?.itemsById?.[s.itemId]) {
          applyCodexStreamDelta(c, { threadId, turnId: s.turnId, itemId: s.itemId, channel: s.channel, delta: s.text });
        }
      }
      if (isArr(res?.queue)) { c.queuesByThread[threadId] = res.queue; syncQueueModal(threadId, res.queue, turnActive); }
      if (res?.tokenUsage) c.tokenUsageByThread[threadId] = res.tokenUsage;
      if (thread) {
        if (thread.permissionMode && !c.permissionModeByThread[threadId]) c.permissionModeByThread[threadId] = normPerm(thread.permissionMode);
        const sc = Math.max(Number(getThread(threadId)?.stepCount || 0), Number(thread.stepCount || 0), Number(res.stepCount || 0), c.snapshots?.[threadId]?.steps?.length ?? 0);
        const patch = { ...thread, turnActive, activeTurnId, stepCount: sc, ...(c.permissionModeByThread[threadId] ? { permissionMode: c.permissionModeByThread[threadId] } : {}) };
        if (isViewingThread(threadId)) { if (thread.unread) markThreadRead(threadId); patch.unread = false; }
        patchThread(threadId, patch, true);
      }
      if (isArr(res?.inboxItems)) {
        const upserts = res.inboxItems.filter(Boolean).map((it) => (it.threadId ? it : { ...it, threadId }));
        const keepIds = new Set(upserts.map(reqIdOf).filter(Boolean));
        const removeIds = res?.source === 'cdp' ? (c.inbox?.items || []).filter((it) => it?.state === 'pending' && it.threadId === threadId && !keepIds.has(reqIdOf(it))).map(reqIdOf).filter(Boolean) : [];
        if (upserts.length || removeIds.length) { mergeCodexInboxDelta(c, { ...(upserts.length ? { upsert: upserts } : {}), ...(removeIds.length ? { removeIds } : {}) }); inboxMerged = true; }
      }
      const recRes = reconcileCodexUncertainSend(c, threadId);
      if (recRes) {
        if (recRes.matched) { clearSendState(threadId, { clearGuard: true, clearUncertain: true, rotateId: true }); clearThreadDraft(threadId, true); setActionNotice('上一条消息已送达'); }
        else setActionNotice('未在历史中确认到上一条消息，已保留草稿，请核对后手动重发');
      }
      observeThreads();
      return true;
    } catch (err) {
      if (reqSeq !== snapshotReqSeq) return false;
      if (sel() === threadId) c.snapshotError = formatCodexErr(err);
      return false;
    } finally {
      if (reqSeq === snapshotReqSeq) {
        pendingSnapshot = null; c.loadingSnapshot = false;
        if (sel() === threadId) {
          if (getLayoutMode() === 'mobile' && state.mobileView === 'detail') {
            syncViews(inboxMerged || prevBadgeCount !== computeCodexInboxBadgeCount(c) || prevPendingSig !== pendingSig() ? 'itc' : 'tc');
          } else syncViews('ihstc');
        } else if (inboxMerged) syncViews('ihs');
      }
    }
  }
  async function loadOlderTurns(threadId) {
    const ws = getWsClient(), c = cx(), cursor = c.snapshots?.[threadId]?.backwardsCursor;
    if (!ws || !threadId || !cursor || c.loadingOlder) return;
    const tl = getRefs()?.timeline, prevH = tl?.scrollHeight || 0, prevTop = tl?.scrollTop || 0;
    c.loadingOlder = true; renderTimeline();
    try { applyCodexSnapshot(c, threadId, await ws.codexFetchSnapshot(threadId, { cursor, limit: 15 }), { prependOlder: true }); c.loadingOlder = false; renderTimeline(); if (tl) tl.scrollTop = prevTop + Math.max(0, tl.scrollHeight - prevH); }
    catch (err) { c.loadingOlder = false; setErr(err); renderTimeline(); }
  }
  async function refreshProjects() {
    const seq = threadRefreshSeq, rev = projectRevision, r = await wsCall('codexListProjects');
    if (seq === threadRefreshSeq && rev === projectRevision && isArr(r?.projects)) { syncCodexDesktopProjects(r.projects); syncList(); }
  }
  function applyThreadPageMeta(res) {
    const c = cx();
    if (res.status) applyStatusPayload(res.status);
    if (authoritativeProjectSeq !== threadRefreshSeq && isArr(res.projects) && res.projects.length) { c.projects = res.projects; reconcileUi(c); }
    if (res.activeDesktopThreadId !== undefined) c.activeDesktopThreadId = String(res.activeDesktopThreadId || '');
    if ('hostAttached' in res) { c.hostAttached = Boolean(res.hostAttached); c.status = c.hostAttached ? 'ready' : (c.status === 'starting' ? 'stopped' : c.status); }
    else if (!res.status && res.ok && res.source !== 'disk' && c.status === 'starting') { c.hostAttached = true; c.status = 'ready'; }
  }
  function reconcileAndStoreThreads(threadsMap, serverAuthoritative) {
    const c = cx(), prevById = new Map((c.threads || []).filter((t) => t?.id).map((t) => [t.id, t])), nowMs = Date.now(), sid = sel(), selT = sid ? getThread(sid) : null;
    let unreadDirty = false;
    const inserted = c.threads.filter((t) => liveInsertions.has(t.id));
    const mergedList = [...threadsMap.values()].filter((t) => !liveInsertions.has(t.id)).map((inc) => {
      const prev = prevById.get(inc.id) || null, changes = liveListChanges.get(inc.id), merged = { ...inc, ...changes };
      if (changes && prev) {
        if (prev.stepCount > (merged.stepCount ?? 0)) merged.stepCount = prev.stepCount;
        if (prev.turnCount > (merged.turnCount ?? 0)) merged.turnCount = prev.turnCount;
      }
      if (!isBusyFlag(merged)) {
        if (shouldKeepRunning(prev, inc.id, nowMs)) {
          const keepTurnId = activeTurnIdOf(prev, inc.id);
          merged.turnActive = merged.isRunning = true; merged.status = 'RUNNING';
          if (keepTurnId) merged.activeTurnId = keepTurnId;
        } else {
          if (c.snapshots?.[inc.id]?.turnActive || c.snapshots?.[inc.id]?.activeTurnId || c.streams?.[inc.id]?.status === 'RUNNING') clearSnapAndStream(inc.id, merged.status || 'IDLE');
          merged.turnActive = merged.isRunning = false; merged.activeTurnId = '';
        }
      }
      const mergedWaiting = hasPendingInbox(merged.id) || Number(merged.waitingCount ?? merged.pendingCount ?? 0) > 0;
      if (isBusyFlag(merged) || mergedWaiting || (serverAuthoritative && merged.unread === false)) {
        if (isBusyFlag(merged) || mergedWaiting) merged.unread = false;
        codexAlerts.markRead(merged.id);
        if (localCompletedUnread.delete(merged.id)) unreadDirty = true;
      }
      return merged;
    });
    if (unreadDirty) persistUnread();
    if (selT && !threadsMap.has(selT.id) && !liveInsertions.has(selT.id) && isThreadBusy(selT, selT.id)) mergedList.unshift(selT);
    c.threads = [...inserted, ...mergedList];
    saveCodexSidebarCache(c.projects, c.threads); observeThreads();
    if (c.pendingFocusTarget && c.threads.length) {
      const resolved = resolveCodexFocusId(c.pendingFocusTarget); c.pendingFocusTarget = '';
      if (resolved) setTimeout(() => { if (isCodex()) selectThread(resolved); }, 0);
    }
  }
  async function continueThreadPages(seq, startCursor, threadsMap, serverAuthoritative) {
    const ws = getWsClient(), c = cx(), seenCursors = new Set(startCursor ? [startCursor] : []);
    let cursor = startCursor;
    try {
      while (cursor) {
        const res = await ws.codexListThreads({ limit: 100, cursor });
        if (seq !== threadRefreshSeq || !isArr(res?.threads)) return;
        applyThreadPageMeta(res);
        if (res.hostAttached === true) serverAuthoritative = true;
        for (const t of c.threads) { const row = threadsMap.get(t.id); if (row && isArr(t.backgroundTasks)) { row.backgroundTasks = t.backgroundTasks; row.backgroundRunning = t.backgroundRunning; } }
        addUniqueThreads(threadsMap, res.threads);
        cursor = res.nextCursor || '';
        if (cursor && seenCursors.has(cursor)) throw new Error('会话分页未能继续，请刷新重试');
        if (cursor) seenCursors.add(cursor);
        reconcileAndStoreThreads(threadsMap, serverAuthoritative); syncViews('hs');
      }
    } catch (err) { if (seq === threadRefreshSeq) setActionNotice(formatCodexErr(err)); }
    finally { if (seq === threadRefreshSeq) c.loadingThreads = false; }
  }
  async function applyFirstThreadPage(seq, res, { awaitPages = true, syncFn = () => syncList() } = {}) {
    if (seq !== threadRefreshSeq) return false;
    if (!isArr(res?.threads)) { cx().loadingThreads = false; return true; }
    applyThreadPageMeta(res);
    const threadsMap = new Map(), serverAuth = res.hostAttached === true;
    addUniqueThreads(threadsMap, res.threads);
    reconcileAndStoreThreads(threadsMap, serverAuth); syncFn();
    if (!res.nextCursor) { cx().loadingThreads = false; return true; }
    const rest = continueThreadPages(seq, res.nextCursor, threadsMap, serverAuth);
    if (awaitPages) await rest;
    return true;
  }
  const beginThreadRefresh = () => { const seq = ++threadRefreshSeq; liveInsertions.clear(); liveListChanges.clear(); cx().loadingThreads = true; return seq; };
  async function refreshThreads({ reloadProjects = false } = {}) {
    const ws = getWsClient(), seq = beginThreadRefresh();
    if (!ws) return;
    if (reloadProjects) void refreshProjects();
    try { await applyFirstThreadPage(seq, await ws.codexListThreads({ limit: 100, cursor: '' })); }
    catch (err) { if (seq === threadRefreshSeq) { cx().loadingThreads = false; setActionNotice(formatCodexErr(err)); } }
  }
  async function refreshModels() { const r = await wsCall('codexFetchModels'), c = cx(); if (!r?.ok) return; if (isArr(r.models)) c.models = r.models; if (r.defaultModel) c.defaultModel = r.defaultModel; if (isArr(r.collaborationModes)) c.collaborationModes = r.collaborationModes; syncViews('c'); }
  async function refreshInbox({ authoritative = true } = {}) { const c = cx(), ref0 = c.inbox, r = await wsCall('codexFetchInbox'); if (!r?.ok || (!authoritative && c.inbox !== ref0)) return; mergeCodexInboxDelta(c, r); syncViews('ihst'); }
  async function refreshOverview({ force = false, manual = false } = {}) {
    const c = cx(), startedAt = Date.now();
    if (manual) { c.overviewRefreshing = true; syncViews('o'); void refreshProjects(); }
    try {
      const r = await wsCall('codexFetchOverview', { force });
      if (manual) { const rem = 550 - (Date.now() - startedAt); if (rem > 0) await new Promise((res) => setTimeout(res, rem)); }
      if (!r?.ok) return;
      c.overview = r;
      if (r.status) applyStatusPayload(r.status);
      if (authoritativeProjectSeq !== threadRefreshSeq && !c.projects.length && isArr(r.projects) && r.projects.length) { c.projects = r.projects; reconcileUi(c); }
      c.overviewRefreshing = false; syncViews('ro'); renderMoreMenu();
    } finally { if (c.overviewRefreshing) { c.overviewRefreshing = false; syncViews('o'); } }
  }
  async function reconnectCodex() {
    const ws = getWsClient();
    if (!ws || !canSteer()) return;
    try {
      applyStatusPayload(await (ws.codexReconnect ? ws.codexReconnect() : ws.codexRestart?.()));
      setActionNotice(isHostAttached() ? '已重新挂载 Codex 桌面 CDP' : '已尝试重新挂载，桌面 CDP 仍未就绪');
      await refreshAll();
    } catch (err) { setErr(err); }
  }
  function setAvailability(next) {
    const c = cx(), wasReady = c.cdpAvailability === 'ready', ready = next === 'ready';
    c.cdpAvailability = next;
    if (ready || next === 'disabled' || next === 'offline') {
      const restore = state.restoreCodex; state.restoreCodex = false;
      if (!ready && isCodex()) {
        const keepSettings = state.moreMenuOpen;
        ++threadRefreshSeq; ++snapshotReqSeq; c.loadingThreads = false;
        switchEngine('agy'); state.moreMenuOpen = keepSettings;
        setActionNotice('Codex 桌面未连接，已切回 AGY。可在设置中查看开启方法。');
      }
      if (ready && pendingNotification) { const target = pendingNotification; pendingNotification = ''; openFromNotification(target); }
      else if (ready && restore && !isCodex() && !state.moreMenuOpen && !state.newChatOpen && state.mobileView !== 'detail') switchEngine('codex');
      if (!ready && pendingNotification) { pendingNotification = ''; setActionNotice('Codex 桌面未连接，请在设置中查看开启方法'); }
    }
    syncEngineBadges(getRefs());
    if (wasReady !== ready) onAvailabilityChange?.();
    renderMoreMenu();
  }
  function receiveStatus(data) {
    if (!data || typeof data !== 'object' || !('hostAttached' in data || 'connected' in data || data.state)) return false;
    applyStatusPayload(data);
    if (isHostAttached()) setAvailability('ready');
    else if (data.state === 'disabled') setAvailability('disabled');
    else if (!['connecting', 'starting'].includes(data.state)) setAvailability('offline');
    else if (cx().cdpAvailability === 'checking') setAvailability('unknown');
    return true;
  }
  async function checkAvailability() {
    const ws = getWsClient(), c = cx();
    if (!isWsOnline() || !ws?.codexStatus) return false;
    const seq = ++probeSeq, current = () => probeSeq === seq && c === state.codex && ws === getWsClient() && isWsOnline();
    if (c.cdpAvailability !== 'ready') setAvailability('checking');
    try { const data = await ws.codexStatus(); if (current() && !receiveStatus(data)) setAvailability('unknown'); }
    catch (err) { if (!current()) return false; setAvailability([err?.code, err?.message].includes('codex_disabled') ? 'disabled' : c.cdpAvailability !== 'ready' ? 'error' : c.cdpAvailability); }
    return c.cdpAvailability === 'ready';
  }
  function applyStatusPayload(data) {
    if (!data || typeof data !== 'object') return;
    const c = cx();
    c.hostAttached = 'hostAttached' in data ? Boolean(data.hostAttached) : Boolean(data.connected || data.state === 'ready' || data.state === 'running');
    c.status = c.hostAttached ? 'ready' : (data.state ? String(data.state) : 'stopped');
    if (data.cdpPort !== undefined) c.cdpPort = Number(data.cdpPort || 0);
    if (data.windowTitle !== undefined || data.desktopWindowTitle !== undefined) c.desktopWindowTitle = String(data.desktopWindowTitle ?? data.windowTitle ?? '');
    if (data.activeDesktopThreadId !== undefined) c.activeDesktopThreadId = String(data.activeDesktopThreadId || '');
    if (data.lastError !== undefined) c.statusError = String(data.lastError || '');
    if (data.initResult?.userAgent) c.version = data.initResult.userAgent;
    for (const k of ['capabilities', 'account', 'defaultModel']) if (data[k] !== undefined && (k !== 'defaultModel' || data[k])) c[k] = data[k];
  }
  async function refreshAll() {
    const ws = getWsClient(), c = cx();
    if (!ws || !isWsOnline()) return false;
    const seq = beginThreadRefresh(), snapBefore = snapshotReqSeq;
    void refreshProjects();
    if (c.status === 'stopped') c.status = 'starting';
    syncViews('r');
    const tab = getLayoutMode() === 'mobile' ? state.mobileTab : '';
    if (tab === 'approvals') refreshInbox({ authoritative: false }); else if (tab === 'overview') refreshOverview();
    try {
      if (!(await applyFirstThreadPage(seq, await ws.codexListThreads({ limit: 50, cursor: '' }), { awaitPages: false, syncFn: () => { syncViews('rhs'); renderMoreMenu(); } }))) return false;
    } catch (err) {
      if (seq === threadRefreshSeq) { c.loadingThreads = false; c.hostAttached = false; c.status = 'error'; c.statusError = formatCodexErr(err); syncViews('r'); }
    }
    if (tab !== 'approvals') refreshInbox({ authoritative: false });
    refreshModels();
    if (tab !== 'overview') refreshOverview();
    if (sel() && snapshotReqSeq === snapBefore) refreshSnapshot(sel());
    return true;
  }

  const handleStatusOrDesktopDelta = (kind, data, c) => {
    const prevDeskId = String(c.activeDesktopThreadId || '');
    if (kind === 'codex_desktop_ui') {
      c.desktopUi = data;
      if (data.activeDesktopThreadId !== undefined || data.selectedThreadId !== undefined || data.threadId !== undefined) {
        c.activeDesktopThreadId = String(data.activeDesktopThreadId ?? data.selectedThreadId ?? data.threadId ?? '');
      }
    }
    if (kind === 'codex_status' && ('hostAttached' in data || 'connected' in data || data.state)) { ++probeSeq; receiveStatus(data); }
    if (isCodex()) { renderTopStatus(); renderOverview(); if (kind === 'codex_desktop_ui' || String(c.activeDesktopThreadId || '') !== prevDeskId) syncList(); }
    renderMoreMenu();
  };
  const DELTA_HANDLERS = {
    codex_status: (data, c) => handleStatusOrDesktopDelta('codex_status', data, c),
    codex_desktop_ui: (data, c) => handleStatusOrDesktopDelta('codex_desktop_ui', data, c),
    codex_summaries: (data, c) => {
      const chList = isArr(data.changed) ? data.changed : [], nowMs = Date.now();
      let cacheChanged = false;
      for (const ch of chList) {
        if (!ch?.id || ch.ephemeral || ch.threadSource === 'ambient_suggestions') continue;
        if (!getThread(ch.id)) {
          if (ch.archived) continue;
          if (!canInsertThread(ch)) { requestMissingThreads(); continue; }
          patchThread(ch.id, ch, true);
          if (c.loadingThreads) liveInsertions.add(ch.id);
          cacheChanged = true;
        } else if (ch.title) cacheChanged = true;
        const curT = getThread(ch.id), wasBusy = isThreadBusy(curT, ch.id);
        const isIdle = ch.turnActive === false || ch.isRunning === false || /^(idle|completed|error|canceled|interrupted|notloaded)$/i.test(String(ch.status || ''));
        const isBusyNow = !isIdle && Boolean(ch.turnActive === true || ch.isRunning === true || /^(running|active)$/i.test(String(ch.status || '')));
        const serverDone = ch.justCompleted === true, keptRunning = Boolean(isIdle && !serverDone && shouldKeepRunning(curT, ch.id, nowMs));
        if (keptRunning) { const p = { ...ch, status: 'RUNNING', turnActive: true, isRunning: true, unread: false }; delete p.activeTurnId; patchThread(ch.id, p); }
        else if (isBusyNow) patchThread(ch.id, { ...ch, unread: false });
        else { if (isIdle) clearLiveTurn(ch.id, ch.status || 'IDLE'); patchThread(ch.id, isIdle ? { ...ch, turnActive: false, isRunning: false, activeTurnId: '' } : ch); }
        if (isIdle || isBusyNow) rememberTurnState(ch.id);
        if (isBusyNow || keptRunning || ch.readStateCleared === true) markThreadRead(ch.id, { syncServer: false });
        else if (isViewingThread(ch.id) && (serverDone || ch.unread === true)) markThreadRead(ch.id);
        else if (!ch.silentHeartbeat && (serverDone || ch.unread === true || (isIdle && wasBusy && !hasPendingQueue(ch.id))) && !isViewingThread(ch.id) && !hasPendingInbox(ch.id)) addPersistedUnread(ch.id, serverDone || ch.unread === true);
      }
      if (cacheChanged) saveCodexSidebarCache(c.projects, c.threads);
      observeThreads(); syncList(sel() && chList.some((ch) => ch?.id === sel()) ? 'tc' : '');
    },
    codex_stream: (data, c, tid, onSel) => { applyCodexStreamDelta(c, data); if (onSel && !patchStreamCardInPlace(tid, data)) syncViews('t'); },
    codex_item: (data, c, tid, onSel) => {
      applyCodexItemEvent(c, data);
      if (tid) confirmUncertainSendFromLive(tid, { step: data.step || data.item });
      const done = isCodexItemCompleted(data);
      if (done) observeThreads();
      if (onSel || done) syncViews(`${done ? 's' : ''}${onSel ? 't' : ''}`);
    },
    codex_turn: (data, c, tid, onSel) => {
      const prevThread = tid ? getThread(tid) : null, wasRun = Boolean(prevThread && isThreadBusy(prevThread, tid));
      if (tid && !prevThread) requestMissingThreads();
      applyCodexTurnEvent(c, data);
      if (tid) rememberTurnState(tid);
      const st = String(data.status || data.turn?.status || '').toLowerCase(), completed = isCodexTurnCompleted(data);
      const qCont = Boolean(completed && tid && (data.queueContinuing === true || (hasPendingQueue(tid) && (st === 'completed' || !st))));
      if (tid && String(data.phase || '').toLowerCase() === 'started') { markThreadRead(tid, { syncServer: false }); confirmUncertainSendFromLive(tid, { turnStarted: true }); }
      else if (completed && tid && !qCont && !hasPendingInbox(tid)) {
        if (isViewingThread(tid)) markThreadRead(tid);
        else if (!data.silentHeartbeat) addPersistedUnread(tid, !wasRun || st === 'completed' || !st);
      }
      observeThreads(qCont ? tid : ''); syncList(onSel ? 'tc' : ''); syncQueueModal(tid);
    },
    codex_plan: (data, c, tid, onSel) => { if (tid) c.planByThread[tid] = data; if (onSel) syncViews('c'); },
    codex_diff: (data, c, tid) => { if (tid) c.diffByThread[tid] = String(data.diff || ''); },
    codex_usage: (data, c, tid, onSel) => { if (tid && data.tokenUsage) { c.tokenUsageByThread[tid] = data.tokenUsage; if (onSel) syncViews('c'); } if (data.rateLimits && isCodex()) refreshOverview({ force: true }); },
    codex_queue: (data, c, tid, onSel) => { if (!tid) return; c.queuesByThread[tid] = isArr(data.items) ? data.items : []; syncQueueModal(tid); if (onSel) syncViews('c'); },
    codex_inbox: (data, c) => { mergeCodexInboxDelta(c, data); observeThreads(); syncViews('ihst'); },
    codex_projects: (data, c) => {
      const projects = isArr(data.projects) ? data.projects : isArr(data) ? data : null;
      if (!projects) return;
      const prev = new Map(c.projects.map((p) => [p.id, p]));
      if (projects.some((p) => !p.collapsed && (p.firstThreadId ? !getThread(p.firstThreadId) : p.expandedMore && !prev.get(p.id)?.expandedMore))) requestMissingThreads();
      syncCodexDesktopProjects(projects); syncList();
    },
    codex_error: (data, _c, tid, onSel) => { if (isCodex() && !data.willRetry && (!tid || onSel)) { state.actionError = String(data.error?.message || data.error || 'Codex 执行出错'); syncComposerControls(); } },
  };
  function handleDelta(delta) {
    const { kind, data } = delta || {};
    if (!data || typeof data !== 'object') return;
    DELTA_HANDLERS[kind]?.(data, cx(), data.threadId, Boolean(data.threadId && data.threadId === sel()));
  }

  const openNewChat = (pid = '') => { if (!canEdit()) return; state.newChatOpen = true; state.newChatProjectId = pid || cx().selectedProjectId || ''; state.newChatError = ''; state.newChatTurboConfirmed = false; getMobileHistory?.()?.enterModal(); renderNewChat(); };
  const openNewProject = () => {
    if (!canEdit()) return;
    openNewProjectModal({
      wsClient: getWsClient(), canWrite: true, engine: 'codex',
      onCreated: (p, res) => {
        const c = cx();
        if (c.selectedProjectId) c.selectedProjectId = saveCodexProjectFilter('');
        if (isArr(res?.projects) && res.projects.length) { syncCodexDesktopProjects(res.projects); syncList(); }
        setActionNotice(p?.name ? `已创建 Codex 项目「${p.name}」` : 'Codex 项目已创建');
        void refreshThreads({ reloadProjects: true });
      },
    });
  };
  function switchEngine(nextEngine) {
    const target = nextEngine === 'codex' ? 'codex' : 'agy', refs = getRefs();
    state.restoreCodex = false;
    if (target === 'codex' && cx().cdpAvailability !== 'ready') { state.moreMenuOpen = true; renderMoreMenu(); return false; }
    refs?.projectActions?.close();
    flushEngineDraft(state, refs);
    closeAllOverlays(false);
    if (refs?.codexQueueBar) { clearNode(refs.codexQueueBar); setHidden(refs.codexQueueBar, true); }
    if (state.activeEngine === target) return renderMoreMenu();
    state.activeEngine = saveStoredEngine(target); state.mobileView = 'list'; state.actionError = '';
    if (target === 'codex') {
      const c = cx();
      if (!c.threads?.length) {
        const cached = loadCodexSidebarCache();
        if (!c.projects?.length && cached.projects.length) c.projects = cached.projects;
        if (cached.threads.length) c.threads = cached.threads;
      }
    }
    syncEngineBadges(refs, target);
    if (refs?.searchInput) refs.searchInput.value = target === 'codex' ? cx().searchQuery : state.searchQuery;
    setActionNotice(target === 'codex' ? '已切换至 Codex 独立工作模式' : '已切换至 AGY Studio 工作模式');
    renderWorkspace(); renderMoreMenu();
    if (target === 'codex' && isWsOnline()) refreshAll();
    else if (target === 'agy' && isWsOnline()) onSwitchToAgy?.();
  }
  function resolveCodexFocusId(rawId = '') {
    const clean = stripPrefix(rawId), list = (cx().threads || []).filter((t) => t && !t.archived);
    if (!clean || clean === '__first__') return list[0]?.id || '';
    if (clean === '__first_running__') return (list.find((t) => isThreadBusy(t, t.id) || t.backgroundRunning) || list[0])?.id || '';
    if (clean === '__first_unread__') { const u = getUnreadIdsSet(); return (list.find((t) => u.has(t.id) && !isThreadBusy(t, t.id)) || list.find((t) => u.has(t.id)) || list[0])?.id || ''; }
    return clean;
  }
  function openFromNotification(rawId = '') {
    const clean = stripPrefix(rawId), c = cx();
    if (c.cdpAvailability !== 'ready') { if (['unknown', 'checking'].includes(c.cdpAvailability)) pendingNotification = clean || '__first__'; else switchEngine('codex'); return false; }
    if (!isCodex()) switchEngine('codex');
    closeAllOverlays(true);
    if (getLayoutMode() === 'mobile') state.mobileTab = 'chats';
    const tid = resolveCodexFocusId(clean);
    if (tid) { c.pendingFocusTarget = ''; return selectThread(tid); }
    if (['__first__', '__first_running__', '__first_unread__'].includes(clean)) c.pendingFocusTarget = clean;
    state.mobileView = 'list'; renderWorkspace(); renderMoreMenu();
    return false;
  }
  function handleResume() {
    if (!isCodex()) return false;
    const tid = sel(), jobs = [];
    if (isViewingThread(tid)) { if (markThreadRead(tid) && state.identity) syncViews('hs'); if (isWsOnline()) jobs.push(refreshSnapshot(tid)); }
    if (isWsOnline()) {
      jobs.push(refreshInbox(), refreshThreads({ reloadProjects: true }));
      if (getLayoutMode() === 'desktop' || (state.mobileView === 'list' && state.mobileTab === 'overview')) jobs.push(refreshOverview());
    }
    return jobs.length ? Promise.allSettled(jobs).then(() => true) : false;
  }
  function onReconnected() {
    void checkAvailability();
    if (!isCodex() || !isWsOnline()) return false;
    const tid = sel();
    return Promise.allSettled([refreshInbox(), refreshThreads({ reloadProjects: true }), tid ? refreshSnapshot(tid) : Promise.resolve()]).then(() => true);
  }
  const { getViewerDocs, renderTimeline, patchStreamCardInPlace } = createCodexThreadView({
    cx, sel, S, makeDoc, isArr, getWsClient, setActionNotice, state, syncComposerControls, getThread,
    isThreadBusy, adaptStep, isHiddenSystemStep, isHostAttached, getRefs, getViewerCtrl, selectThread,
    loadOlderTurns, renderMoreMenu, canEdit, applyDraftText, respondInbox, respondInboxApproval, isCodex,
  });

  return {
    isCodex, isOnline, isWsOnline, isHostAttached, isThreadUnread, handleResume, switchEngine, openFromNotification, reconnectCodex, restartCodex: reconnectCodex,
    hasPendingGuard: () => { const c = cx(), tid = sel(); return Boolean(tid && (c.pendingGuardByThread?.[tid] || c.uncertainSendByThread?.[tid])); },
    hasOpenQueueModal: () => Boolean(activeQueueModal),
    closeQueueModal: () => { if (!activeQueueModal) return false; activeQueueModal.close(); activeQueueModal = null; return true; },
    checkAvailability, onConnected: () => { if (!isCodex()) return checkAvailability(); void checkAvailability(); return refreshAll(); },
    onReconnected, refreshAll, refreshSnapshot, refreshOverview, refreshInbox, handleDelta,
    selectThread, openNewChat, openNewProject, renderTopStatus, renderOverview, renderFilterChips, renderSidebarList, renderDecisionInbox, renderTimeline,
    renderNewChat, syncComposerControls, attachFiles, selectModelOption, sendDraft, interruptTurn, compactThread, annotateThread, forkThread, deleteThread, toggleUnread, moveProject, copyTranscript, copyCwd, getViewerDocs,
    getDefaultPermissionMode, setDefaultPermissionMode, getBusySendMode, setBusySendMode, getShowThinking, setShowThinking, getThreadPermissionMode, setThreadPermissionMode,
    setSearchQuery: (q) => { cx().searchQuery = q; renderSidebarList(); },
    handleDraftInput: (val) => applyDraftText(sel(), val, false, true),
    insertQuickReply: (txt) => { const tid = sel(); if (tid && txt) applyDraftText(tid, txt, true); },
    resetOnUnpair: () => { ++probeSeq; pendingNotification = ''; activeQueueModal?.close?.(); cancelArmer.reset(); readSyncer.clear(); codexAlerts.reset(); localCompletedUnread.clear(); persistUnread(); saveCodexSidebarCache([], []); state.codex = createInitialCodexState(); },
  };
}
