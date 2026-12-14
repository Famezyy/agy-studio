/**
 * AGY Studio Remote PWA — WebSocket Tap Delta & Workspace Session Controller
 * Pure logic controller; delegates draft/read sync primitives to session-engine.mjs.
 */
import { invalidateHistory } from './inbox-history.mjs';
import { saveDeviceIdentity } from './crypto-store.mjs';
import {
  loadNewChatTurboDefault, loadTurboConfirmedCids, mergeStepsByIdx,
  resolveKeepAliveFocusTarget, syncNativeWatcherBinding, triggerGuardedAuthReload,
} from './mobile-enhancements.mjs';
import { createReadSyncer, switchDraftStore } from './session-engine.mjs';
import { reconcileDesktopSidebarState } from './sidebar-view.mjs';
import { UUID_RE, isRunningStatus, mergeSummariesDelta, reconcilePreservedOlderSteps } from './ui-helpers.mjs';
import { createIdempotencyKey, createRemoteWsClient } from './ws-client.mjs';

const toFiniteNonNegInt = (val) => {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
};
const maxStepIdx = (steps) => {
  let max = -1;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const idx = steps[i]?.idx;
    if (Number.isInteger(idx) && idx > max) max = idx;
  }
  return max;
};

export function getSnapshotTotalSteps(snap) {
  if (!snap || typeof snap !== 'object') return 0;
  if (Number.isInteger(snap.totalSteps) && snap.totalSteps >= 0) return snap.totalSteps;
  if (Number.isInteger(snap.lastStepIdx) && snap.lastStepIdx >= 0) return snap.lastStepIdx + 1;
  const steps = Array.isArray(snap.steps) ? snap.steps : [];
  if (!steps.length) return 0;
  const max = maxStepIdx(steps);
  return max >= 0 ? Math.max(steps.length, max + 1) : steps.length;
}

export function getSnapshotLastStepIdx(snap) {
  if (!snap || typeof snap !== 'object') return -1;
  if (Number.isInteger(snap.lastStepIdx) && snap.lastStepIdx >= 0) return snap.lastStepIdx;
  if (Number.isInteger(snap.totalSteps) && snap.totalSteps > 0) return snap.totalSteps - 1;
  return maxStepIdx(Array.isArray(snap.steps) ? snap.steps : []);
}

export function createTapSessionController({
  state, alertManager, mobileHistory, getWorkspaceRefs, getResolvedLayoutMode, ensureGlobalUiListeners,
  updateGlobalPreset, setActionNotice, resetCancelConfirm, refreshModels, refreshDecisionInbox,
  renderWorkspace, renderTopStatus, renderStudioPanels, renderFilterChips, renderSidebarProjectsBar,
  renderSidebarList, renderDetailTimeline, renderDecisionInbox, renderMoreMenu, syncComposerControls,
  getActiveEngine = null, onCodexDelta = null, onCodexConnected = null, onCodexReconnected = null,
  onRefreshCodex = null, onDesktopCollapsedSync = null, onQueuedMessagesChanged = null,
}) {
  let wsClient = null, studioOverviewSeq = 0, lastOverviewRefreshAt = 0, lastBgInboxRefreshAt = 0;
  let studioOverviewRetryTimer = null, overviewSpinTimer = null, selectionGeneration = 0, maxObservedConnGen = 0;
  let activeDesiredCid = '', streamRenderRafId = 0, streamRenderScheduled = false;
  const acceptedHeadSerialByCid = new Map(), headRefreshByCid = new Map();
  const readSyncer = createReadSyncer({
    sendFn: (cid) => wsClient?.annotateConversation?.(cid, { unread: false }).catch(() => {}),
  });

  const getConnGen = () => { const g = wsClient?.getStats?.()?.connectionGeneration; return Number.isInteger(g) ? g : null; };
  const connMatches = (connGen) => connGen === null || connGen === getConnGen();
  const isCurrentTarget = (cid, selGen, connGen = null) => state.selectedId === cid && selGen === selectionGeneration && connMatches(connGen);

  function cancelScheduledStreamRender() {
    if (streamRenderRafId && typeof cancelAnimationFrame === 'function') { try { cancelAnimationFrame(streamRenderRafId); } catch {} }
    streamRenderRafId = 0; streamRenderScheduled = false;
  }
  function scheduleStreamTimelineRender() {
    if (typeof requestAnimationFrame !== 'function') return renderDetailTimeline();
    if (streamRenderScheduled) return;
    streamRenderScheduled = true;
    streamRenderRafId = requestAnimationFrame(() => { streamRenderRafId = 0; streamRenderScheduled = false; renderDetailTimeline(); });
  }
  const setQueuedMessages = (cid, list) => {
    if (!(state.queuedMessagesByCid instanceof Map)) state.queuedMessagesByCid = new Map();
    state.queuedMessagesByCid.set(cid, list);
    onQueuedMessagesChanged?.(cid, list);
  };

  function getHeadRefreshEntry(cid) {
    let entry = headRefreshByCid.get(cid);
    if (!entry) {
      entry = {
        inFlight: null, inFlightConnGen: null, inFlightSelGen: 0, externalInFlightConnGen: null, externalInFlightSelGen: 0,
        dirty: false, dirtyMinTotalSteps: 0, dirtyUncovered: false, dirtyForceOverview: false, dirtyLimit: 60,
        timer: null, hasPendingHint: false, pendingMinTotalSteps: 0, pendingUncovered: false, pendingForceOverview: false,
      };
      headRefreshByCid.set(cid, entry);
    }
    return entry;
  }
  const clearHeadTimer = (e) => { if (e?.timer) { clearTimeout(e.timer); e.timer = null; } };
  const clearHeadDirty = (e) => { if (e) Object.assign(e, { dirty: false, dirtyMinTotalSteps: 0, dirtyUncovered: false, dirtyForceOverview: false, dirtyLimit: 60 }); };
  const clearHeadPending = (e) => { if (e) Object.assign(e, { hasPendingHint: false, pendingMinTotalSteps: 0, pendingUncovered: false, pendingForceOverview: false }); };
  const clearAllHeadRefreshes = () => { for (const e of headRefreshByCid.values()) clearHeadTimer(e); headRefreshByCid.clear(); };
  const markExternalWatch = (cid, connGen = getConnGen()) => {
    const entry = getHeadRefreshEntry(cid);
    clearHeadTimer(entry);
    entry.externalInFlightConnGen = connGen;
    entry.externalInFlightSelGen = selectionGeneration;
  };
  function clearExternalInFlight(cid, { connGen = getConnGen(), selGen = selectionGeneration } = {}) {
    const entry = cid ? headRefreshByCid.get(cid) : null;
    if (!entry || entry.externalInFlightConnGen === null) return false;
    if ((connGen !== null && entry.externalInFlightConnGen > connGen) || (Number.isInteger(selGen) && entry.externalInFlightSelGen > selGen)) return false;
    entry.externalInFlightConnGen = null; entry.externalInFlightSelGen = 0;
    return true;
  }
  const isHeadRefreshActive = (e, connGen, selGen) => Boolean(e && (
    (e.inFlight && e.inFlightSelGen === selGen && (connGen === null || e.inFlightConnGen === null || e.inFlightConnGen === connGen)) ||
    (e.externalInFlightConnGen !== null && e.externalInFlightSelGen === selGen && (connGen === null || e.externalInFlightConnGen === connGen))
  ));
  function markHeadDirty(e, { minTotalSteps = 0, uncovered = false, forceOverview = false, limit = 60 } = {}) {
    e.dirty = true;
    if (minTotalSteps > e.dirtyMinTotalSteps) e.dirtyMinTotalSteps = minTotalSteps;
    if (uncovered) e.dirtyUncovered = true;
    if (forceOverview) e.dirtyForceOverview = true;
    if (limit > e.dirtyLimit) e.dirtyLimit = limit;
  }
  const doesSnapCoverDirty = (e, snap) => !e.dirty || (!e.dirtyUncovered && Boolean(snap && typeof snap === 'object') && (e.dirtyMinTotalSteps <= 0 || getSnapshotTotalSteps(snap) >= e.dirtyMinTotalSteps));
  function noteSelectedSnapshotInvalidation(cid, { minTotalSteps = 0, uncovered = false } = {}) {
    if (!cid) return;
    const e = getHeadRefreshEntry(cid);
    e.hasPendingHint = true;
    if (minTotalSteps > e.pendingMinTotalSteps) e.pendingMinTotalSteps = minTotalSteps;
    if (uncovered) e.pendingUncovered = true;
  }
  function maybeRunTrailingHeadRefresh(cid, entry, completedSnap, { connGen, selGen }) {
    if (!entry?.dirty) return;
    const covered = doesSnapCoverDirty(entry, completedSnap), forceOv = entry.dirtyForceOverview, limit = entry.dirtyLimit || 60;
    clearHeadDirty(entry);
    if (covered || !wsClient || !isCurrentTarget(cid, selGen, connGen)) return;
    runCoalescedHeadRefresh(cid, { limit, forceOverview: forceOv, refreshOverview: forceOv, showLoading: false, coalesce: true });
  }
  function settleExternalWatch(cid, meta, snap, { requireCleared = false } = {}) {
    const entry = headRefreshByCid.get(cid);
    const connGen = Number.isInteger(meta?.connectionGeneration) ? meta.connectionGeneration : getConnGen();
    const selGen = Number.isInteger(meta?.selectionGeneration) ? meta.selectionGeneration : selectionGeneration;
    const cleared = clearExternalInFlight(cid, { connGen, selGen });
    if ((!requireCleared || cleared) && entry?.dirty && !isHeadRefreshActive(entry, connGen, selGen)) {
      maybeRunTrailingHeadRefresh(cid, entry, snap, { connGen, selGen });
    }
  }

  function isViewingConversation(cid) {
    if (!cid || getActiveEngine?.() === 'codex') return false;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false;
    return Boolean((getResolvedLayoutMode() === 'desktop' || state.mobileView === 'detail') && state.selectedId === cid);
  }
  function isOverviewVisible() {
    if (getActiveEngine?.() === 'codex') return false;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false;
    return getResolvedLayoutMode() === 'desktop' ? !state.overviewCollapsed : state.mobileView === 'list' && state.mobileTab === 'overview';
  }
  function markConversationRead(cascadeId, { syncServer = true } = {}) {
    const cid = String(cascadeId || '').trim();
    if (!cid) return false;
    let chg = Boolean(alertManager.markRead(cid));
    const cur = Array.isArray(state.conversations) ? state.conversations.find((c) => c && c.id === cid) : null;
    if (cur?.unread) { cur.unread = false; chg = true; }
    if (syncServer && wsClient && state.wsStatus === 'connected' && state.hostAttached && state.identity?.role !== 'observe' && UUID_RE.test(cid) && typeof wsClient.annotateConversation === 'function') {
      readSyncer.sync(cid, chg);
    }
    return chg;
  }

  const clearStudioOverviewRetry = () => { if (studioOverviewRetryTimer) { clearTimeout(studioOverviewRetryTimer); studioOverviewRetryTimer = null; } };
  function dispose() {
    clearStudioOverviewRetry(); cancelScheduledStreamRender(); clearAllHeadRefreshes(); readSyncer.clear();
    if (overviewSpinTimer) { clearTimeout(overviewSpinTimer); overviewSpinTimer = null; }
    state.overviewRefreshing = false; studioOverviewSeq += 1; selectionGeneration += 1;
    maxObservedConnGen = 0; activeDesiredCid = ''; acceptedHeadSerialByCid.clear();
    if (wsClient) { wsClient.dispose(); wsClient = null; }
  }

  function syncDesktopSidebarMeta(payload) {
    if (!payload || typeof payload !== 'object') return;
    if (payload.sidebarCap && typeof payload.sidebarCap === 'object') state.tapSidebarCap = state.sidebarCap = payload.sidebarCap;
    if (Array.isArray(payload.projects) && payload.projects.length > 0) {
      state.tapProjects = payload.projects;
      state.lastDesktopCollapsed ??= new Map(); state.lastDesktopExpanded ??= new Map();
      state.collapsedProjects ??= new Set(); state.expandedProjectGroups ??= new Set();
      const res = reconcileDesktopSidebarState({
        projects: payload.projects, collapsedSet: state.collapsedProjects, expandedSet: state.expandedProjectGroups,
        lastDesktopCollapsed: state.lastDesktopCollapsed, lastDesktopExpanded: state.lastDesktopExpanded,
      });
      if (res.collapsedChanged) onDesktopCollapsedSync?.(state.collapsedProjects);
    }
  }

  function applyConvoListResult(result) {
    if (!result || typeof result !== 'object') return;
    if (result.source) state.source = result.source;
    if (result.globalPreset !== undefined) updateGlobalPreset(result.globalPreset);
    syncDesktopSidebarMeta(result);
    if (typeof result.projectSortMode === 'string' && result.projectSortMode) state.tapProjectSortMode = result.projectSortMode;
    if (Array.isArray(result.conversations)) {
      state.conversations = result.conversations;
      if (state.selectedId && isViewingConversation(state.selectedId) && state.conversations.find((c) => c && c.id === state.selectedId)?.unread) {
        markConversationRead(state.selectedId);
      }
      alertManager.observeConversations(state.conversations);
      if (state.pendingFocusTarget && result.conversations.length > 0) {
        const target = state.pendingFocusTarget; state.pendingFocusTarget = '';
        if (focusConversationTarget(target)) return;
      }
      if (getActiveEngine?.() !== 'codex' && !state.selectedId && result.conversations.length > 0 && getResolvedLayoutMode() === 'desktop') {
        const firstTop = result.conversations.find((c) => !c.parentConversationId) || result.conversations[0];
        if (firstTop && UUID_RE.test(firstTop.id)) { selectConversation(firstTop.id); return; }
      }
    }
    renderWorkspace();
  }

  function refreshStudioOverview(cascadeId = state.selectedId, { force = false, manual = false } = {}) {
    if (!wsClient) return;
    const startedAt = Date.now(), reqSeq = ++studioOverviewSeq, reqCid = cascadeId || '';
    lastOverviewRefreshAt = startedAt;
    if (manual) {
      if (overviewSpinTimer) { clearTimeout(overviewSpinTimer); overviewSpinTimer = null; }
      state.overviewRefreshing = true;
      if (state.identity) renderStudioPanels();
    }
    const finishSpin = (cb) => {
      const done = () => { if (reqSeq === studioOverviewSeq && state.overviewRefreshing) state.overviewRefreshing = false; cb(); };
      const remain = manual ? Math.max(0, 550 - (Date.now() - startedAt)) : 0;
      if (remain <= 0) return done();
      if (overviewSpinTimer) clearTimeout(overviewSpinTimer);
      overviewSpinTimer = setTimeout(() => { overviewSpinTimer = null; done(); }, remain);
    };
    wsClient.fetchStudioOverview(reqCid, { force: Boolean(force) }).then((ov) => {
      if (!ov || !wsClient || reqSeq !== studioOverviewSeq || (reqCid && state.selectedId !== reqCid)) return;
      clearStudioOverviewRetry();
      const prevOv = state.studioOverview, selCid = state.selectedId;
      const timelineImpactChanged = (selCid ? prevOv?.worktreeByCid?.[selCid]?.branch || '' : '') !== (selCid ? ov?.worktreeByCid?.[selCid]?.branch || '' : '') ||
        ((prevOv?.studioPrefs?.hideThinkingProse ?? state.modelCatalog?.studioPrefs?.hideThinkingProse) !== false) !== ((ov?.studioPrefs?.hideThinkingProse ?? state.modelCatalog?.studioPrefs?.hideThinkingProse) !== false);
      finishSpin(() => {
        if (!wsClient || reqSeq !== studioOverviewSeq) return;
        state.studioOverview = ov;
        if (state.identity) {
          renderStudioPanels(); renderFilterChips(); renderSidebarList();
          if (timelineImpactChanged) renderDetailTimeline();
          renderMoreMenu(); syncComposerControls();
        }
      });
    }).catch(() => {
      finishSpin(() => { if (state.identity && manual) renderStudioPanels(); });
      if (!wsClient || !state.identity || state.studioOverview || state.wsStatus !== 'connected' || studioOverviewRetryTimer) return;
      studioOverviewRetryTimer = setTimeout(() => {
        studioOverviewRetryTimer = null;
        if (wsClient && state.identity && state.wsStatus === 'connected') refreshStudioOverview(state.selectedId);
      }, 2000);
    });
  }

  function applySnapshot(cascadeId, snap, meta = null) {
    if (!cascadeId || !snap || typeof snap !== 'object') return false;
    const requestedCid = typeof meta?.requestedCid === 'string' && meta.requestedCid ? meta.requestedCid : cascadeId;
    if (requestedCid !== cascadeId || (typeof snap.cascadeId === 'string' && snap.cascadeId.trim() && snap.cascadeId.trim() !== requestedCid)) return false;
    if (meta && typeof meta === 'object') {
      if (Number.isInteger(meta.connectionGeneration)) {
        const liveConnGen = getConnGen();
        if (liveConnGen !== null) { if (meta.connectionGeneration !== liveConnGen) return false; }
        else if (meta.connectionGeneration < maxObservedConnGen) return false;
        else maxObservedConnGen = meta.connectionGeneration;
      }
      if (Number.isInteger(meta.selectionGeneration) && meta.selectionGeneration !== selectionGeneration) return false;
      if (!meta.isPagination && Number.isInteger(meta.requestSerial)) {
        if (meta.requestSerial <= (acceptedHeadSerialByCid.get(cascadeId) || 0)) return false;
        acceptedHeadSerialByCid.set(cascadeId, meta.requestSerial);
      }
    }
    const prev = state.snapshots.get(cascadeId);
    let nextSnap = snap;
    if (prev?.steps?.length && snap.steps?.length) {
      const prevMin = prev.steps[0]?.idx, nextMin = snap.steps[0]?.idx;
      if (Number.isInteger(prevMin) && Number.isInteger(nextMin) && prevMin < nextMin) {
        nextSnap = {
          ...snap,
          steps: mergeStepsByIdx(reconcilePreservedOlderSteps(prev.steps, { nextMin, activeStepIndices: snap.activeStepIndices }), snap.steps),
          hasMore: Boolean(prev.hasMore),
          nextBeforeIdx: prev.hasMore ? prev.nextBeforeIdx : null,
        };
      }
    }
    state.snapshots.set(cascadeId, nextSnap);
    if (Array.isArray(nextSnap.queuedMessages)) setQueuedMessages(cascadeId, nextSnap.queuedMessages);
    if (!meta?.isPagination) {
      clearExternalInFlight(cascadeId, {
        connGen: Number.isInteger(meta?.connectionGeneration) ? meta.connectionGeneration : getConnGen(),
        selGen: Number.isInteger(meta?.selectionGeneration) ? meta.selectionGeneration : selectionGeneration,
      });
    }
    if (state.selectedId === cascadeId) {
      state.resumeState = nextSnap.resumeState ?? null;
    }
    if (isRunningStatus(nextSnap.status) && typeof nextSnap.streamingText === 'string' && nextSnap.streamingText) {
      const lastIdx = getSnapshotLastStepIdx(nextSnap);
      state.streams.set(cascadeId, { stepIdx: lastIdx >= 0 ? lastIdx : 0, text: nextSnap.streamingText, thinkingText: '', status: nextSnap.status || '', stepCount: getSnapshotTotalSteps(nextSnap), updatedAt: Date.now() });
    } else state.streams.delete(cascadeId);
    return true;
  }

  async function handleLoadOlderMessages(cascadeId, beforeIdx) {
    if (!wsClient || !cascadeId || !Number.isInteger(beforeIdx) || beforeIdx <= 0 || state.loadingOlderCid === cascadeId) return;
    const selGen = selectionGeneration;
    let pageMeta = null;
    state.loadingOlderCid = cascadeId;
    if (state.selectedId === cascadeId) renderDetailTimeline();
    try {
      const older = await wsClient.fetchSnapshot(cascadeId, { beforeIdx, limit: 80, onMeta: (m) => { pageMeta = m; } });
      if (!older || typeof older !== 'object' || (typeof older.cascadeId === 'string' && older.cascadeId.trim() && older.cascadeId.trim() !== cascadeId)) return;
      if (pageMeta && Number.isInteger(pageMeta.connectionGeneration) && !connMatches(pageMeta.connectionGeneration)) return;
      if (state.selectedId !== cascadeId || selGen !== selectionGeneration) return;
      const cur = state.snapshots.get(cascadeId), refs = getWorkspaceRefs?.();
      const prevH = refs?.timeline?.scrollHeight || 0, prevTop = refs?.timeline?.scrollTop || 0;
      const olderSteps = Array.isArray(cur?.activeStepIndices) ? reconcilePreservedOlderSteps(older?.steps, { activeStepIndices: cur.activeStepIndices }) : older?.steps;
      const totalSteps = Number.isInteger(cur?.totalSteps) ? cur.totalSteps : Number.isInteger(older?.totalSteps) ? older.totalSteps : undefined;
      const lastStepIdx = Number.isInteger(cur?.lastStepIdx) ? cur.lastStepIdx : Number.isInteger(older?.lastStepIdx) ? older.lastStepIdx : undefined;
      state.snapshots.set(cascadeId, {
        ...(cur || older), cascadeId, steps: mergeStepsByIdx(olderSteps, cur?.steps),
        ...(totalSteps !== undefined ? { totalSteps } : {}), ...(lastStepIdx !== undefined ? { lastStepIdx } : {}),
        hasMore: Boolean(older?.hasMore), nextBeforeIdx: older?.hasMore && Number.isInteger(older?.nextBeforeIdx) ? older.nextBeforeIdx : null,
      });
      state.loadingOlderCid = ''; cancelScheduledStreamRender(); renderDetailTimeline();
      if (refs?.timeline) refs.timeline.scrollTop = prevTop + Math.max(0, refs.timeline.scrollHeight - prevH);
    } catch (err) {
      if (state.selectedId === cascadeId && selGen === selectionGeneration) {
        state.loadingOlderCid = ''; state.actionError = `加载更早消息失败：${err?.message || '请稍后重试'}`;
        renderDetailTimeline(); syncComposerControls();
      }
    } finally {
      if (state.loadingOlderCid === cascadeId) { state.loadingOlderCid = ''; if (state.selectedId === cascadeId) renderDetailTimeline(); }
    }
  }

  function runCoalescedHeadRefresh(cascadeId, { limit = 60, forceOverview = false, refreshOverview = false, showLoading = false, coalesce = true, minTotalSteps = 0, uncovered = true, forceUncovered = false } = {}) {
    if (!wsClient || !cascadeId) return Promise.resolve(false);
    const entry = getHeadRefreshEntry(cascadeId), selGen = selectionGeneration, connGen = getConnGen();
    clearHeadTimer(entry);
    const effMinTotalSteps = Math.max(minTotalSteps, entry.pendingMinTotalSteps);
    const effUncovered = Boolean(uncovered || entry.pendingUncovered);
    const effForceOverview = Boolean(forceOverview || entry.pendingForceOverview);
    clearHeadPending(entry);

    if (coalesce && isHeadRefreshActive(entry, connGen, selGen)) {
      const sameReconnect = !forceUncovered && entry.externalInFlightConnGen !== null && entry.externalInFlightConnGen === connGen && entry.externalInFlightSelGen === selGen;
      if (!sameReconnect && (effUncovered || effMinTotalSteps > 0)) markHeadDirty(entry, { minTotalSteps: effMinTotalSteps, uncovered: effUncovered, forceOverview: effForceOverview, limit });
      return entry.inFlight || Promise.resolve(false);
    }
    if (refreshOverview && (effForceOverview || Date.now() - lastOverviewRefreshAt > 1200)) refreshStudioOverview(cascadeId);
    let snapMeta = null;
    if (showLoading) {
      state.snapshotLoading = true; state.snapshotError = '';
      if (state.selectedId === cascadeId) { cancelScheduledStreamRender(); renderDetailTimeline(); }
    }
    const jobPromise = (async () => {
      let completedSnap = null, applied = false;
      try {
        completedSnap = await wsClient.fetchSnapshot(cascadeId, { limit, trackHead: true, onMeta: (m) => { snapMeta = m; } });
        const meta = snapMeta || { ...(connGen !== null ? { connectionGeneration: connGen } : {}), selectionGeneration: selGen, requestedCid: cascadeId };
        applied = applySnapshot(cascadeId, completedSnap, meta);
        if (!showLoading && applied && state.selectedId === cascadeId && selGen === selectionGeneration) {
          state.snapshotLoading = false; cancelScheduledStreamRender(); renderDetailTimeline(); syncComposerControls();
        }
        return applied;
      } catch (err) {
        if (showLoading && isCurrentTarget(cascadeId, selGen, connGen)) state.snapshotError = String(err?.message || '获取会话快照失败');
        return false;
      } finally {
        if (showLoading && isCurrentTarget(cascadeId, selGen, connGen)) {
          state.snapshotLoading = false; cancelScheduledStreamRender(); renderDetailTimeline(); renderStudioPanels(); syncComposerControls();
        }
        if (entry.inFlight === jobPromise) {
          entry.inFlight = entry.inFlightConnGen = null; entry.inFlightSelGen = 0;
          maybeRunTrailingHeadRefresh(cascadeId, entry, applied ? completedSnap : null, { connGen, selGen });
        }
      }
    })();
    entry.inFlight = jobPromise; entry.inFlightConnGen = connGen; entry.inFlightSelGen = selGen;
    return jobPromise;
  }

  async function fetchAndRenderSnapshot(cascadeId, opts = {}) {
    if (!wsClient || !cascadeId) return;
    await runCoalescedHeadRefresh(cascadeId, {
      limit: Number.isInteger(opts?.limit) ? opts.limit : 40, forceOverview: Boolean(opts?.forceOverview),
      refreshOverview: false, showLoading: opts?.showLoading !== undefined ? Boolean(opts.showLoading) : true,
      coalesce: Boolean(opts?.coalesce), uncovered: opts?.uncovered !== undefined ? Boolean(opts.uncovered) : true,
      forceUncovered: Boolean(opts?.forceUncovered),
    });
  }

  function scheduleSelectedSnapshotRefresh({ forceOverview = false } = {}) {
    const targetId = state.selectedId;
    if (!targetId || getActiveEngine?.() === 'codex') return;
    const entry = getHeadRefreshEntry(targetId), selGen = selectionGeneration, connGen = getConnGen();
    const minTotalSteps = entry.pendingMinTotalSteps;
    const uncovered = Boolean(entry.pendingUncovered || forceOverview || !entry.hasPendingHint || minTotalSteps <= 0);
    const effForceOverview = Boolean(forceOverview || entry.pendingForceOverview);
    clearHeadPending(entry);
    if (isHeadRefreshActive(entry, connGen, selGen)) return markHeadDirty(entry, { minTotalSteps, uncovered, forceOverview: effForceOverview, limit: 60 });
    if (effForceOverview) entry.pendingForceOverview = true;
    if (minTotalSteps > entry.pendingMinTotalSteps) entry.pendingMinTotalSteps = minTotalSteps;
    if (uncovered) entry.pendingUncovered = true;
    if (entry.timer) return;
    entry.timer = setTimeout(() => {
      entry.timer = null;
      const forceOv = entry.pendingForceOverview, reqMinSteps = entry.pendingMinTotalSteps, reqUncovered = entry.pendingUncovered;
      clearHeadPending(entry);
      if (!wsClient || state.selectedId !== targetId || selGen !== selectionGeneration) return;
      if (isHeadRefreshActive(entry, getConnGen(), selGen)) return markHeadDirty(entry, { minTotalSteps: reqMinSteps, uncovered: reqUncovered, forceOverview: forceOv, limit: 60 });
      if (!reqUncovered && reqMinSteps > 0 && getSnapshotTotalSteps(state.snapshots.get(targetId)) >= reqMinSteps) return;
      runCoalescedHeadRefresh(targetId, { limit: 60, forceOverview: forceOv, refreshOverview: true, showLoading: false, coalesce: true, minTotalSteps: reqMinSteps, uncovered: reqUncovered });
    }, 450);
  }

  async function selectConversation(cascadeId, { skipHistoryPush = false } = {}) {
    if (!cascadeId || !UUID_RE.test(cascadeId)) return;
    const prevId = state.selectedId;
    if (switchDraftStore({ prevId, nextId: cascadeId, target: state, mediaMap: state.draftMediaByCid, maxAttachments: state.maxAttachments })) {
      Object.assign(state, {
        draftIdempotencyKey: createIdempotencyKey(), loadingOlderCid: '', turboWriteConfirmed: state.turboConfirmedCids.has(cascadeId),
        resumeState: null, modelPopoverOpen: false, contextPopoverOpen: false, streamStartedAt: 0, actionError: '', actionNotice: '',
      });
      resetCancelConfirm();
      const prevEntry = prevId ? headRefreshByCid.get(prevId) : null;
      if (prevEntry) { clearHeadTimer(prevEntry); clearHeadPending(prevEntry); clearHeadDirty(prevEntry); }
    }
    const selGen = ++selectionGeneration;
    state.selectedId = activeDesiredCid = cascadeId;
    state.mobileView = 'detail';
    markConversationRead(cascadeId);
    if (!skipHistoryPush) mobileHistory.enterDetail(cascadeId);
    state.snapshotError = '';
    state.snapshotLoading = !state.snapshots.has(cascadeId);
    cancelScheduledStreamRender(); renderWorkspace();
    if (!wsClient) return;

    const connGen = getConnGen(), entry = getHeadRefreshEntry(cascadeId);
    clearHeadTimer(entry); clearHeadPending(entry); clearHeadDirty(entry);
    let watchMeta = null, resolvedSnap = null, appliedSnap = false;
    const watchPromise = wsClient.watchConversation(cascadeId, { selectionGeneration: selGen, onMeta: (m) => { watchMeta = m; } });
    if (wsClient.getStats?.()?.connected !== false) { entry.inFlight = watchPromise; entry.inFlightConnGen = connGen; entry.inFlightSelGen = selGen; }
    refreshStudioOverview(cascadeId); refreshModels(cascadeId);
    try {
      const snap = await watchPromise;
      resolvedSnap = snap;
      const meta = watchMeta || { ...(connGen !== null ? { connectionGeneration: connGen } : {}), selectionGeneration: selGen, requestedCid: cascadeId };
      if (snap && isCurrentTarget(cascadeId, selGen, connGen)) {
        appliedSnap = applySnapshot(cascadeId, snap, meta);
        if (appliedSnap) {
          state.snapshotLoading = false; cancelScheduledStreamRender(); renderDetailTimeline(); syncComposerControls();
          if (snap.resumeState === undefined) {
            wsClient.fetchResumeState(cascadeId).then((rs) => { if (rs && isCurrentTarget(cascadeId, selGen, connGen)) { state.resumeState = rs; syncComposerControls(); } }).catch(() => {});
          }
        }
      } else if (!snap && state.selectedId === cascadeId && selGen === selectionGeneration && state.snapshots.has(cascadeId) && state.snapshotLoading) {
        state.snapshotLoading = false; cancelScheduledStreamRender(); renderDetailTimeline(); syncComposerControls();
      }
    } catch (err) {
      if (isCurrentTarget(cascadeId, selGen, connGen)) {
        state.snapshotLoading = false; state.snapshotError = String(err?.message || '加载会话失败');
        cancelScheduledStreamRender(); renderDetailTimeline();
      }
    } finally {
      if (entry.inFlight === watchPromise) {
        entry.inFlight = entry.inFlightConnGen = null; entry.inFlightSelGen = 0;
        maybeRunTrailingHeadRefresh(cascadeId, entry, appliedSnap ? resolvedSnap : null, { connGen, selGen });
      }
    }
  }

  function refreshAllData({ manual = false } = {}) {
    if (!wsClient) return Promise.resolve(false);
    if (manual && state.wsStatus !== 'connected') { wsClient.reconnectNow(); return Promise.resolve(true); }
    if (getActiveEngine?.() === 'codex' && typeof onRefreshCodex === 'function') return Promise.resolve(onRefreshCodex({ manual })).then(() => true);
    const jobs = [wsClient.refreshList(state.includeSubagents).then(applyConvoListResult).catch(() => {})];
    refreshStudioOverview(state.selectedId, { force: Boolean(manual) });
    refreshDecisionInbox({ force: Boolean(manual) });
    refreshModels(state.selectedId);
    if (state.selectedId) {
      jobs.push(fetchAndRenderSnapshot(state.selectedId, { coalesce: true, showLoading: !state.snapshots.has(state.selectedId), uncovered: true, forceUncovered: Boolean(manual) }).catch(() => {}));
    }
    return Promise.allSettled(jobs).then(() => true);
  }

  function handleTapDelta(delta) {
    const { kind, data } = delta || {};
    if (kind === 'inbox_history') {
      invalidateHistory(state, data?.engine);
      if (data?.engine === getActiveEngine?.()) {
        if (state.inboxOpen) renderDecisionInbox();
        if (getResolvedLayoutMode() === 'mobile' && state.mobileTab === 'approvals') renderSidebarList();
      }
      return;
    }
    if (typeof kind === 'string' && kind.startsWith('codex_')) return void onCodexDelta?.(delta);
    if (!data || typeof data !== 'object') return;

    if (kind === 'host_status') {
      const wasAttached = state.hostAttached;
      if ('hostAttached' in data) state.hostAttached = Boolean(data.hostAttached);
      if ('globalPreset' in data) updateGlobalPreset(data.globalPreset);
      if ('capabilities' in data) state.capabilities = data.capabilities;
      if ('source' in data) state.source = data.source;
      renderTopStatus(); renderStudioPanels();
      if (!wasAttached && state.hostAttached) { refreshAllData(); }
      return;
    }
    if (kind === 'summaries') {
      if (data.globalPreset !== undefined) updateGlobalPreset(data.globalPreset);
      if (data.source) state.source = data.source;
      syncDesktopSidebarMeta(data);
      if (typeof data.projectSortMode === 'string' && data.projectSortMode) state.tapProjectSortMode = data.projectSortMode;
      state.conversations = mergeSummariesDelta(state.conversations, data);
      if (state.selectedId && isViewingConversation(state.selectedId) && state.conversations.find((c) => c && c.id === state.selectedId)?.unread) markConversationRead(state.selectedId);
      alertManager.observeConversations(state.conversations);
      renderTopStatus(); renderFilterChips(); renderSidebarProjectsBar(); renderSidebarList();
      const nowMs = Date.now();
      if (state.inboxOpen || (getResolvedLayoutMode() === 'mobile' && state.mobileTab === 'approvals') || !state.inboxData || nowMs - lastBgInboxRefreshAt >= 45000) {
        lastBgInboxRefreshAt = nowMs; refreshDecisionInbox();
      } else renderDecisionInbox();
      const changedArr = Array.isArray(data.changed) ? data.changed : [], removedArr = Array.isArray(data.removed) ? data.removed : [];
      const summariesObj = data.summaries && typeof data.summaries === 'object' ? data.summaries : null;
      const hasChange = changedArr.length > 0 || removedArr.length > 0 || Boolean(summariesObj && Object.keys(summariesObj).length);
      if (isOverviewVisible() && ((hasChange && nowMs - lastOverviewRefreshAt >= 6000) || nowMs - lastOverviewRefreshAt >= 20000)) refreshStudioOverview(state.selectedId);
      if (state.selectedId && getActiveEngine?.() !== 'codex') {
        const sel = state.selectedId;
        const selItem = changedArr.find((c) => c && c.id === sel) || summariesObj?.[sel] || null;
        const subChanged = changedArr.some((c) => c && c.parentConversationId === sel) || Boolean(summariesObj && Object.values(summariesObj).some((p) => p?.parentConversationId === sel));
        if (selItem || removedArr.includes(sel) || subChanged) {
          const stepCount = toFiniteNonNegInt(selItem?.stepCount), curSnap = state.snapshots.get(sel);
          const statusChanged = curSnap && selItem && ['turnActive', 'backgroundRunning', 'status'].some((k) => selItem[k] !== undefined && selItem[k] !== curSnap[k]);
          if (statusChanged) {
            const next = { ...curSnap };
            for (const k of ['turnActive', 'backgroundRunning', 'status']) if (selItem[k] !== undefined) next[k] = selItem[k];
            state.snapshots.set(sel, next);
          }
          if (!curSnap || statusChanged || !selItem || subChanged) renderDetailTimeline();
          const uncovered = !curSnap || statusChanged || removedArr.includes(sel) || subChanged || stepCount === null || stepCount <= 0 || Boolean(selItem?.waitingSteps?.length) || Boolean(selItem?.status && curSnap?.status && selItem.status !== curSnap.status);
          if (!uncovered && stepCount <= getSnapshotTotalSteps(curSnap)) return;
          noteSelectedSnapshotInvalidation(sel, { minTotalSteps: stepCount !== null && stepCount > 0 ? stepCount : 0, uncovered });
          scheduleSelectedSnapshotRefresh();
        }
      }
      return;
    }
    if (kind === 'agy_queue') {
      const cid = data.cascadeId;
      if (!cid || !Array.isArray(data.queuedMessages)) return;
      setQueuedMessages(cid, data.queuedMessages);
      if (cid === state.selectedId) syncComposerControls();
      return;
    }
    if (kind === 'stream') {
      const cid = data.cascadeId;
      if (!cid) return;
      const prev = state.streams.get(cid);
      const prevText = typeof prev === 'string' ? prev : prev?.text ?? prev?.streamingText ?? '';
      const prevStepIdx = typeof prev === 'object' && prev ? prev.stepIdx : null;
      const incomingStepIdx = Number.isInteger(data.stepIdx) ? data.stepIdx : prevStepIdx;
      let nextText = prevText, gapDetected = false;
      if (typeof data.chunk === 'string' && Number.isInteger(data.offset)) {
        const sameStep = prevStepIdx !== null && prevStepIdx === incomingStepIdx;
        if (data.reset || !sameStep) { nextText = data.chunk; if (data.offset !== 0) gapDetected = true; }
        else if (data.offset === prevText.length) nextText = prevText + data.chunk;
        else if (data.offset >= 0 && data.offset < prevText.length) nextText = prevText.slice(0, data.offset) + data.chunk;
        else { gapDetected = true; nextText = prevText + data.chunk; }
      } else if (typeof data.streamingText === 'string') nextText = data.streamingText;
      else if (typeof data.text === 'string') nextText = data.text;

      const isFinished = Boolean(data.completed || data.stepDone) || ['DONE', 'IDLE', 'ERROR', 'CANCELED'].includes(String(data.status || '').toUpperCase());
      const incomingStepCount = toFiniteNonNegInt(data.stepCount);
      if (isFinished) state.streams.delete(cid);
      else state.streams.set(cid, { stepIdx: incomingStepIdx, text: nextText, thinkingText: typeof data.thinkingText === 'string' ? data.thinkingText : '', status: data.status || '', stepCount: incomingStepCount, updatedAt: Date.now() });
      if (Array.isArray(data.queuedMessages)) setQueuedMessages(cid, data.queuedMessages);
      if (cid === state.selectedId) {
        const snap = state.snapshots.get(cid), snapLast = getSnapshotLastStepIdx(snap);
        const stepAdv = Boolean((incomingStepCount !== null && snap && incomingStepCount > getSnapshotTotalSteps(snap)) || (Number.isInteger(incomingStepIdx) && snap && snapLast >= 0 && incomingStepIdx > snapLast));
        if (isFinished || Array.isArray(data.queuedMessages)) syncComposerControls();
        if (gapDetected || isFinished || stepAdv) {
          noteSelectedSnapshotInvalidation(cid, { minTotalSteps: Math.max(incomingStepCount ?? 0, Number.isInteger(incomingStepIdx) ? incomingStepIdx + 1 : 0), uncovered: Boolean(gapDetected || isFinished) });
          scheduleSelectedSnapshotRefresh({ forceOverview: isFinished });
          if (!isFinished) scheduleStreamTimelineRender();
        } else scheduleStreamTimelineRender();
      }
    }
  }

  function startWorkspaceSession() {
    ensureGlobalUiListeners(); mobileHistory.bind(); clearStudioOverviewRetry();
    state.turboConfirmedCids = loadTurboConfirmedCids(state.identity);
    state.newChatTurboDefault = loadNewChatTurboDefault(state.identity);
    state.turboWriteConfirmed = Boolean(state.selectedId && state.turboConfirmedCids.has(state.selectedId));
    if (wsClient) { wsClient.dispose(); wsClient = null; }
    acceptedHeadSerialByCid.clear(); clearAllHeadRefreshes(); cancelScheduledStreamRender();
    maxObservedConnGen = 0; activeDesiredCid = '';
    renderWorkspace();
    wsClient = createRemoteWsClient(state.identity, {
      initialSelectionGeneration: selectionGeneration,
      onStatus: (status, detail) => {
        state.wsStatus = status; state.wsDetail = detail || '';
        if (status !== 'connected') {
          state.wsRttMs = null;
          for (const e of headRefreshByCid.values()) { e.externalInFlightConnGen = null; e.externalInFlightSelGen = 0; clearHeadTimer(e); }
        } else if (activeDesiredCid && activeDesiredCid === state.selectedId) markExternalWatch(activeDesiredCid);
        if (state.identity) { renderTopStatus(); renderStudioPanels(); }
        if (status === 'auth_expired') {
          const hasQueueModal = Boolean(typeof document !== 'undefined' && document.querySelector?.('.rc-codex-queue-modal'));
          const hasDraft = Boolean(state.sendBusy || state.draftText?.trim() || state.draftMedia.length > 0 || state.codex?.draftText?.trim() || (Array.isArray(state.codex?.draftMedia) && state.codex.draftMedia.length > 0) || hasQueueModal);
          triggerGuardedAuthReload({ hasUnsentDraft: hasDraft });
        }
      },
      onRtt: (rttMs) => { state.wsRttMs = rttMs; if (state.identity) renderTopStatus(); },
      onHealth: (health) => {
        if (!health || typeof health !== 'object') return;
        const wasAttached = state.hostAttached;
        if ('hostAttached' in health) state.hostAttached = Boolean(health.hostAttached);
        if (health.globalPreset !== undefined) updateGlobalPreset(health.globalPreset);
        if (health.capabilities) state.capabilities = health.capabilities;
        state.source = state.hostAttached ? 'cdp' : 'disk';
        if (state.identity) {
          renderTopStatus(); renderStudioPanels();
          if (!wasAttached && state.hostAttached) { refreshAllData(); }
        }
      },
      onWelcome: (msg) => { state.streams.clear();
        invalidateHistory(state);
        let roleUpdated = false;
        if (msg.deviceRole && state.identity && state.identity.role !== msg.deviceRole) {
          state.identity.role = msg.deviceRole; roleUpdated = true;
          saveDeviceIdentity(state.identity).catch(() => {});
        }
        if (msg.health) {
          state.hostAttached = Boolean(msg.health.hostAttached);
          if (msg.health.globalPreset !== undefined) updateGlobalPreset(msg.health.globalPreset);
          state.capabilities = msg.health.capabilities ?? state.capabilities;
          if (Array.isArray(msg.health.slashCommands) && msg.health.slashCommands.length) state.slashCommands = msg.health.slashCommands;
        }
        if (Array.isArray(msg.conversations)) {
          applyConvoListResult({ conversations: msg.conversations, projects: msg.projects, sidebarCap: msg.sidebarCap, projectSortMode: msg.projectSortMode, source: msg.health?.hostAttached ? 'cdp' : 'disk', globalPreset: msg.health?.globalPreset });
        } else wsClient.refreshList(state.includeSubagents).then(applyConvoListResult).catch(() => {});
        refreshStudioOverview(state.selectedId); refreshDecisionInbox(); refreshModels(state.selectedId);
        syncNativeWatcherBinding({ wsClient, identity: state.identity, alertsEnabled: alertManager.isEnabled(), alertIncludeProject: alertManager.isIncludeProjectEnabled() });
        renderTopStatus();
        if (roleUpdated) renderDetailTimeline();
        onCodexConnected?.(msg, wsClient);
      },
      onDeltasReconnect: (msg) => {
        invalidateHistory(state);
        if (state.inboxOpen) renderDecisionInbox();
        if (getResolvedLayoutMode() === 'mobile' && state.mobileTab === 'approvals') renderSidebarList();
        onCodexReconnected?.(msg, wsClient);
      },
      onRoleChanged: (nextRole) => {
        if (!state.identity || !nextRole || state.identity.role === nextRole) return;
        state.identity.role = nextRole;
        saveDeviceIdentity(state.identity).catch(() => {});
        setActionNotice(`设备权限已更新为 ${nextRole.toUpperCase()}`);
        renderTopStatus(); renderStudioPanels(); renderDetailTimeline();
      },
      onEpochReset: () => refreshAllData(),
      onResyncRequired: (info) => {
        if (activeDesiredCid && activeDesiredCid === state.selectedId && (info?.source === 'welcome' || info?.source === 'deltas')) {
          markExternalWatch(activeDesiredCid, Number.isInteger(info?.connectionGeneration) ? info.connectionGeneration : getConnGen());
        }
        refreshAllData();
      },
      onDelta: handleTapDelta,
      onSnapshot: (cid, snap, meta) => {
        const applied = applySnapshot(cid, snap, meta);
        if (applied && state.selectedId === cid) {
          state.snapshotLoading = false; cancelScheduledStreamRender(); renderDetailTimeline(); renderStudioPanels(); syncComposerControls();
        }
        settleExternalWatch(cid, meta, applied ? snap : null);
      },
      onWatchSyncSettled: (cid, meta, info) => settleExternalWatch(cid, meta, info?.applied ? state.snapshots.get(cid) || null : null, { requireCleared: true }),
      onError: () => { if (state.selectedId) settleExternalWatch(state.selectedId, null, null, { requireCleared: true }); },
    });
  }

  function focusConversationTarget(target) {
    const cid = resolveKeepAliveFocusTarget(state, target, alertManager.getUnreadIds());
    if (!cid) { state.pendingFocusTarget = target; return false; }
    if (UUID_RE.test(cid)) { selectConversation(cid); return true; }
    return false;
  }

  function handleNativeResume() {
    wsClient?.handleNativeResume?.();
    if (state.selectedId && (getResolvedLayoutMode() === 'desktop' || state.mobileView === 'detail')) {
      if (markConversationRead(state.selectedId) && state.identity) { renderTopStatus(); renderFilterChips(); renderSidebarList(); }
    }
    if (state.wsStatus === 'connected') {
      if (state.selectedId) scheduleSelectedSnapshotRefresh();
      if (isOverviewVisible() || Date.now() - lastOverviewRefreshAt >= 15000) refreshStudioOverview(state.selectedId, { force: isOverviewVisible() });
    }
  }

  return {
    getWsClient: () => wsClient, clearStudioOverviewRetry, dispose, applyConvoListResult,
    refreshStudioOverview, handleNativeResume, applySnapshot, handleLoadOlderMessages,
    fetchAndRenderSnapshot, scheduleSelectedSnapshotRefresh, selectConversation, markConversationRead,
    refreshAllData, handleTapDelta, startWorkspaceSession, focusConversationTarget,
  };
}
