import {
  applyCodexSnapshotByteBudget, inferPermissionMode, mergeAnsweredQuestionsIntoSteps, normalizeSandboxPolicy,
  normalizeTurnItemsToSteps,
  extractCodexReferencedFilePaths, isPinnedSection, normalizeThreadItem, normalizeThreadStatus, toMs,
} from './codex-normalizer.mjs';

export function createCodexEvents({
  visibility,
  resolveThreadCounts, seenCompletedItemsByThread, MAX_SEEN_COMPLETED_ITEMS, liveCountsByThread, threadsById,
  toCount, inbox, getThreadContext, referencedFilesByThread, toNormalizedThread, emitDelta,
  STREAM_CHANNEL_MAP, queueStreamDelta, streamsByThread, activeTurnByThread, activeTurnAtByThread, now,
  flushStreamBatch, lastPlanItemByThread, silentHeartbeatTurnByThread, setActiveTurn, turnStartWaiters,
  clearQueueAutoTimer, interruptedThreadIds, saveUnreadFallback, localReadCleared, clearActiveTurn,
  diskFallback, getSingleThreadHistCounts, queuesByThread, startedQueueIds, interruptedTurnIds,
  backgroundTasks, scheduleQueueAutoStart, tokenUsageByThread, getPinnedSectionId, getLivePinnedIds,
  syncQueueAndEmit, quotaClient,
}) {
  function recordCompletedItem(threadId, itemId) {
    let stepCount = resolveThreadCounts(threadId).stepCount;
    if (!threadId) return stepCount;
    let seen = seenCompletedItemsByThread.get(threadId);
    if (!seen) { seen = new Set(); seenCompletedItemsByThread.set(threadId, seen); }
    if (!itemId || !seen.has(itemId)) {
      if (itemId) {
        if (seen.size >= MAX_SEEN_COMPLETED_ITEMS) seen.delete(seen.values().next().value);
        seen.add(itemId);
      }
      const prev = liveCountsByThread.get(threadId), cached = threadsById.get(threadId);
      stepCount = Math.max(toCount(prev?.stepCount), toCount(cached?.stepCount)) + 1;
      liveCountsByThread.set(threadId, { stepCount, turnCount: Math.max(toCount(prev?.turnCount), toCount(cached?.turnCount)) });
      if (cached) cached.stepCount = stepCount;
    }
    return stepCount;
  }
  function registerAsyncQuestionFromStep(threadId, turnId, step) {
    if (!threadId || step?.type !== 'agentMessage' || !step.isAsyncQuestion || !Array.isArray(step.questions) || step.questions.length === 0) {
      return null;
    }
    const tid = String(threadId), trId = String(turnId || step.turnId || ''), idSuffix = String(step.itemId || trId || '');
    if (!idSuffix) return null;
    const reqId = `async:${tid}:${idSuffix}`;
    if (inbox.hasRequest?.(reqId)) return null;
    return inbox.registerRequest(
      reqId, 'item/agentMessage/asyncQuestion',
      {
        threadId: tid, turnId: trId, itemId: step.itemId || reqId, questions: step.questions, isBlocking: false,
      },
      getThreadContext(tid)
    );
  }
  function registerPlanImplementation(threadId, turnId, { itemId = '', planContent = '' } = {}) {
    const tid = String(threadId || ''), trId = String(turnId || ''), text = String(planContent || '').trim();
    const reqId = tid && trId && text ? `implement-plan:${tid}:${trId}` : '';
    if (!reqId || inbox.hasRequest?.(reqId)) return null;
    return inbox.registerRequest(reqId, 'item/plan/requestImplementation', { threadId: tid, turnId: trId, itemId: String(itemId || reqId), planContent: text, isBlocking: false }, getThreadContext(tid));
  }
  function pickLatestTurn(turns, preferFirstOnTie = false) {
    if (!Array.isArray(turns) || turns.length === 0) return null;
    if (turns.length === 1) return turns[0];
    const first = turns[0], last = turns[turns.length - 1], firstMs = toMs(first?.startedAt), lastMs = toMs(last?.startedAt);
    if (firstMs > 0 && lastMs > 0 && firstMs !== lastMs) return firstMs > lastMs ? first : last;
    const fId = String(first?.id || ''), lId = String(last?.id || '');
    if (fId !== lId && /^[0-9a-f]{8}-[0-9a-f]{4}-7/i.test(fId) && /^[0-9a-f]{8}-[0-9a-f]{4}-7/i.test(lId)) return fId > lId ? first : last;
    return preferFirstOnTie ? first : last;
  }
  function hydratePendingPlanFromSteps(threadId, turnId, turnSteps) {
    if (!threadId || !turnId || !Array.isArray(turnSteps) || turnSteps.length === 0) return null;
    if (turnSteps.some((s) => s?.type === 'planImplementation' && (s.raw?.isCompleted === true || s.raw?.is_completed === true))) return null;
    for (let i = turnSteps.length - 1; i >= 0; i -= 1) {
      const s = turnSteps[i];
      if (s?.type === 'userMessage') break;
      if (s?.type === 'plan' && String(s.text || '').trim()) return registerPlanImplementation(threadId, turnId, { itemId: s.itemId, planContent: s.text });
    }
    return null;
  }
  const recordThreadStepPaths = (threadId, stepsOrStep, baseCwd = '') => {
    const tid = String(threadId || '').trim();
    const list = tid ? (Array.isArray(stepsOrStep) ? stepsOrStep : (stepsOrStep ? [stepsOrStep] : [])) : [];
    if (!list.length) return;
    const cwd = baseCwd || threadsById.get(tid)?.cwd || '';
    let map = referencedFilesByThread.get(tid);
    for (const s of list) {
      for (const ref of extractCodexReferencedFilePaths(s, cwd)) {
        if (!map) {
          if (referencedFilesByThread.size >= 120) referencedFilesByThread.delete(referencedFilesByThread.keys().next().value);
          map = new Map();
          referencedFilesByThread.set(tid, map);
        }
        if (map.size >= 600 && !map.has(ref.key)) map.delete(map.keys().next().value);
        map.set(ref.key, ref.path);
      }
    }
  };
  const isListableThread = t => Boolean(t?.id && !visibility.observe(t));
  function handleNotification({ method, params = {} }) {
    const threadId = String(params.threadId || params.thread?.id || '');
    const turnId = String(params.turnId || params.turn?.id || '');
    const itemId = String(params.itemId || params.item?.id || '');
    if (threadId && (params.threadSource || params.thread_source || params.source)) {
      visibility.observe({ id: threadId, threadSource: params.threadSource ?? params.thread_source, source: params.source });
    }
    if (method === 'thread/started') {
      const raw = params.thread;
      if (!isListableThread(raw) || raw.archived) return;
      // A start notification may arrive before the first message or project assignment.
      // Ask clients to reconcile incomplete rows instead of displaying an empty shell.
      const complete = (raw.name || raw.preview || raw.title) && (raw.cwd || raw.projectId);
      const row = complete ? toNormalizedThread(raw) : { id: raw.id };
      return emitDelta('codex_summaries', { changed: [row] });
    }
    if (params.thread) visibility.observe(params.thread);
    if (STREAM_CHANNEL_MAP[method]) return queueStreamDelta({ threadId, turnId, itemId, channel: STREAM_CHANNEL_MAP[method], delta: params.delta, index: params.summaryIndex ?? params.contentIndex });
    if (method === 'item/reasoning/summaryPartAdded') {
      const prevText = streamsByThread.get(threadId)?.itemsById.get(itemId)?.text || '';
      if (prevText && !prevText.endsWith('\n')) return queueStreamDelta({ threadId, turnId, itemId, channel: 'reasoningSummary', delta: '\n', index: params.summaryIndex });
      return;
    }
    if (method === 'item/started' && params.item) {
      if (threadId && activeTurnByThread.has(threadId)) activeTurnAtByThread.set(threadId, now());
      const step = normalizeThreadItem(params.item, { id: turnId }, threadId);
      recordThreadStepPaths(threadId, step);
      return emitDelta('codex_item', { threadId, turnId, phase: 'started', step });
    }
    if (method === 'item/completed' && params.item) {
      flushStreamBatch();
      if (threadId && activeTurnByThread.has(threadId)) activeTurnAtByThread.set(threadId, now());
      streamsByThread.get(threadId)?.itemsById.delete(itemId);
      const stepCount = recordCompletedItem(threadId, itemId);
      const step = normalizeThreadItem(params.item, { id: turnId }, threadId);
      recordThreadStepPaths(threadId, step);
      if (step.type === 'userMessage') {
        lastPlanItemByThread.delete(threadId);
        inbox.closeAsyncByThread?.(threadId, 'user_replied');
        inbox.closePlanByThread?.(threadId, 'user_replied');
      } else if (step.type === 'agentMessage' && step.isAsyncQuestion) {
        registerAsyncQuestionFromStep(threadId, turnId, step);
      } else if (step.type === 'plan' && String(step.text || '').trim() && threadId) {
        lastPlanItemByThread.set(threadId, { turnId, itemId: step.itemId, planContent: step.text });
      }
      if (threadId && step.type === 'agentMessage') {
        if (step.heartbeat?.decision === 'DONT_NOTIFY') silentHeartbeatTurnByThread.set(threadId, turnId || '1');
        else silentHeartbeatTurnByThread.delete(threadId);
      }
      return emitDelta('codex_item', { threadId, turnId, phase: 'completed', step, stepCount });
    }
    if (method === 'turn/started' && params.turn) {
      const activeId = String(params.turn.id || turnId || '');
      if (threadId && activeId) setActiveTurn(threadId, activeId);
      const waiters = threadId ? turnStartWaiters.get(threadId) : null;
      if (waiters) { turnStartWaiters.delete(threadId); for (const fn of waiters) try { fn(params.turn); } catch {} }
      clearQueueAutoTimer(threadId);
      if (threadId) {
        interruptedThreadIds.delete(threadId);
        lastPlanItemByThread.delete(threadId);
        inbox.closePlanByThread?.(threadId, 'turn_started');
        saveUnreadFallback(threadId, false);
        localReadCleared.set(threadId, now());
        const cached = threadsById.get(threadId);
        const patch = { id: threadId, status: 'RUNNING', isRunning: true, isWaiting: false, turnActive: true, activeTurnId: activeId || 'pending', unread: false };
        if (cached) Object.assign(cached, patch);
        emitDelta('codex_summaries', { changed: [{ ...(cached || patch), unread: false, readStateCleared: true }] });
      }
      return emitDelta('codex_turn', { threadId, phase: 'started', turn: params.turn });
    }
    if (method === 'turn/completed' && params.turn) {
      flushStreamBatch();
      const t = params.turn;
      clearActiveTurn(threadId, String(t.id || turnId || ''));
      const tStream = streamsByThread.get(threadId);
      if (tStream) for (const [k, v] of tStream.itemsById) if (v.turnId === t.id) tStream.itemsById.delete(k);
      inbox.closeByTurn(threadId, t.id, t.status === 'interrupted' ? 'turn_interrupted' : 'turn_completed');
      const cachedPlan = threadId ? lastPlanItemByThread.get(threadId) : null;
      if (threadId) lastPlanItemByThread.delete(threadId);
      const planSteps = Array.isArray(t.items) ? t.items.map((it) => normalizeThreadItem(it, t, threadId)) : [];
      if (threadId && t.status === 'completed') {
        const trId = String(t.id || turnId || '');
        const hasCompletedImpl = planSteps.some((s) => s?.type === 'planImplementation' && (s.raw?.isCompleted === true || s.raw?.is_completed === true));
        if (!hasCompletedImpl) {
          const reg = hydratePendingPlanFromSteps(threadId, trId, planSteps);
          const hasPlanInTurn = planSteps.some((s) => s?.type === 'plan' && String(s.text || '').trim());
          if (!reg && !hasPlanInTurn && cachedPlan && (!cachedPlan.turnId || cachedPlan.turnId === trId)) registerPlanImplementation(threadId, trId, cachedPlan);
        }
      }
      diskFallback.invalidateCountsCache?.();
      const cached = threadsById.get(threadId);
      const minTurnCount = Math.max(toCount(cached?.turnCount), toCount(liveCountsByThread.get(threadId)?.turnCount)) + 1;
      const counts = resolveThreadCounts(threadId, getSingleThreadHistCounts(threadId), { minTurnCount });
      const pendingQueue = threadId ? (queuesByThread.get(threadId) || []).filter((q) => q?.id && !startedQueueIds.has(q.id)) : [];
      const willAutoStartQueue = Boolean(threadId && t.status === 'completed' && !interruptedTurnIds.has(t.id) && pendingQueue.length > 0);
      const hasPendingInbox = Boolean(threadId && inbox.listItems({ threadId }).counts.total > 0);
      const silentHbTurn = threadId ? silentHeartbeatTurnByThread.get(threadId) : '';
      if (threadId) silentHeartbeatTurnByThread.delete(threadId);
      const lastTurnAgent = planSteps.findLast(s => s?.type === 'agentMessage');
      const isSilentHeartbeat = Boolean(lastTurnAgent?.heartbeat?.decision === 'DONT_NOTIFY' || (silentHbTurn && (!t.id || silentHbTurn === String(t.id) || silentHbTurn === '1')));
      const markUnreadNow = Boolean(threadId && !willAutoStartQueue && !hasPendingInbox && !isSilentHeartbeat && !visibility.isInternal(threadId));
      if (threadId) {
        liveCountsByThread.set(threadId, counts);
        if (markUnreadNow) {
          localReadCleared.delete(threadId);
          saveUnreadFallback(threadId, true);
        }
      }
      const donePatch = {
        id: threadId, stepCount: counts.stepCount, turnCount: counts.turnCount,
        isRunning: false, isWaiting: false, turnActive: false, activeTurnId: null, status: 'IDLE', unread: markUnreadNow,
      };
      if (cached) Object.assign(cached, donePatch);
      if (cached) void backgroundTasks.refresh(true).catch(() => {});
      if (threadId) {
        emitDelta('codex_summaries', {
          changed: [{ ...(cached || donePatch), ...(markUnreadNow ? { justCompleted: true } : {}), ...(isSilentHeartbeat ? { silentHeartbeat: true } : {}), unread: markUnreadNow }],
        });
      }
      emitDelta('codex_turn', {
        threadId, phase: 'completed', turn: t, stepCount: counts.stepCount, turnCount: counts.turnCount,
        ...(willAutoStartQueue ? { queueContinuing: true } : {}), ...(isSilentHeartbeat ? { silentHeartbeat: true } : {}),
      });
      if (t.status === 'interrupted' || interruptedTurnIds.has(t.id)) {
        if (threadId) interruptedThreadIds.add(threadId);
      } else if (t.status === 'completed') {
        scheduleQueueAutoStart(threadId);
      }
      interruptedTurnIds.delete(t.id);
      return;
    }
    if (method === 'thread/status/changed') {
      const st = normalizeThreadStatus(params.status);
      if (!st.isRunning) clearActiveTurn(threadId);
      else if (threadId) interruptedThreadIds.delete(threadId);
      const cached = threadsById.get(threadId);
      const nextActiveTurnId = st.isRunning ? (activeTurnByThread.get(threadId) ?? cached?.activeTurnId ?? null) : null;
      const clearUnread = Boolean(threadId && (st.isRunning || st.isWaiting));
      if (clearUnread) {
        saveUnreadFallback(threadId, false);
        localReadCleared.set(threadId, now());
      }
      if (cached) {
        Object.assign(cached, {
          status: st.status, rawStatus: params.status, activeFlags: st.activeFlags, isRunning: st.isRunning,
          isWaiting: st.isWaiting, turnActive: st.isRunning, activeTurnId: nextActiveTurnId,
          ...(clearUnread ? { unread: false } : {}),
        });
      }
      if (threadId && !st.isRunning && !st.isWaiting && !interruptedThreadIds.has(threadId) && (queuesByThread.get(threadId)?.length || 0) > 0 && inbox.listItems({ threadId }).counts.total === 0) {
        scheduleQueueAutoStart(threadId);
      }
      return emitDelta('codex_summaries', {
        changed: [{ id: threadId, ...st, turnActive: st.isRunning, activeTurnId: nextActiveTurnId, ...(clearUnread ? { unread: false, readStateCleared: true } : {}) }],
      });
    }
    if (method === 'turn/plan/updated') return emitDelta('codex_plan', { threadId, turnId, explanation: params.explanation ?? null, plan: params.plan || [] });
    if (method === 'turn/diff/updated') return emitDelta('codex_diff', { threadId, turnId, diff: params.diff || '' });
    if (method === 'thread/tokenUsage/updated') {
      if (threadId && params.tokenUsage) tokenUsageByThread.set(threadId, params.tokenUsage);
      return emitDelta('codex_usage', { threadId, turnId, tokenUsage: params.tokenUsage });
    }
    if (method === 'thread/name/updated') {
      const patch = { id: threadId, name: params.threadName ?? null, title: params.threadName || undefined };
      const cached = threadsById.get(threadId);
      if (cached && patch.title) Object.assign(cached, patch);
      return emitDelta('codex_summaries', { changed: [patch] });
    }
    if (method === 'thread/section/changed') {
      if (threadId) {
        const nextPinned = isPinnedSection(params.sectionId !== undefined ? params.sectionId : params.section, getPinnedSectionId());
        const cached = threadsById.get(threadId);
        if (cached) cached.pinned = nextPinned;
        if (getLivePinnedIds() instanceof Set) {
          if (nextPinned) getLivePinnedIds().add(threadId);
          else getLivePinnedIds().delete(threadId);
        }
        return emitDelta('codex_summaries', { changed: [{ id: threadId, pinned: nextPinned }] });
      }
      return;
    }
    if (method === 'thread/readState/changed') {
      const cached = threadsById.get(threadId);
      const isBusy = Boolean(activeTurnByThread.has(threadId) || cached?.isRunning || cached?.isWaiting || (threadId && inbox.listItems({ threadId }).counts.total > 0));
      const unread = isBusy ? false : Boolean(params.readState?.firstUnread);
      if (cached) cached.unread = unread;
      if (threadId) {
        if (unread) localReadCleared.delete(threadId);
        else localReadCleared.set(threadId, now());
        saveUnreadFallback(threadId, unread);
      }
      return emitDelta('codex_summaries', { changed: [{ id: threadId, unread, ...(!unread ? { readStateCleared: true } : {}) }] });
    }
    if (method === 'thread/queue/changed') return void syncQueueAndEmit(threadId);
    if (method === 'serverRequest/resolved') return inbox.closeRequest(params.requestId, 'server_resolved');
    if (method === 'account/rateLimits/updated') { quotaClient.clearCache(); return emitDelta('codex_usage', { rateLimits: params.rateLimits }); }
    if (method === 'error') return emitDelta('codex_error', { threadId, turnId, error: params.error, willRetry: Boolean(params.willRetry) });
  }
  return {
    registerAsyncQuestionFromStep, registerPlanImplementation, pickLatestTurn, hydratePendingPlanFromSteps,
    recordThreadStepPaths, isListableThread, handleNotification,
  };
}

export function createCodexSnapshots({
  diskFallback, ensureOnline, threadsById, hydratePendingPlanFromSteps, inbox, recordThreadStepPaths,
  cdpClient, readThreadMetaSafe, queuesByThread, isMethodMissing, capabilities, activeTurnByThread,
  liveAnsweredQaByThread, registerAsyncQuestionFromStep, streamsByThread, setActiveTurn, clearActiveTurn,
  pickLatestTurn, loadUnreadSet, toNormalizedThread, getSingleThreadHistCounts, triggerBackgroundThreadResume,
  backgroundTasks, tokenUsageByThread, isTerminalTurnSt, now, activeTurnAtByThread,
}) {
  const policyFields = obj => ({
    ...(obj?.approvalPolicy ? { approvalPolicy: obj.approvalPolicy } : {}),
    ...(obj?.sandboxPolicy ? { sandboxPolicy: obj.sandboxPolicy } : {}),
    ...(obj?.permissionMode ? { permissionMode: obj.permissionMode } : {}),
  });
  function resolveThreadPolicyWithDisk(threadId, res, cached) {
    let approvalPolicy = res?.approvalPolicy ?? res?.thread?.approvalPolicy ?? cached?.approvalPolicy ?? '';
    let sandboxPolicy = normalizeSandboxPolicy(res?.sandboxPolicy ?? res?.sandbox ?? res?.thread?.sandboxPolicy ?? res?.thread?.sandbox ?? cached?.sandboxPolicy);
    let diskPolicy = null;
    if (!approvalPolicy || !sandboxPolicy) {
      diskPolicy = diskFallback.getThreadPolicyById?.(threadId) || null;
      if (diskPolicy) {
        if (!approvalPolicy && diskPolicy.approvalPolicy) approvalPolicy = diskPolicy.approvalPolicy;
        if (!sandboxPolicy && diskPolicy.sandboxPolicy) sandboxPolicy = normalizeSandboxPolicy(diskPolicy.sandboxPolicy);
      }
    }
    const permissionMode = String(res?.permissionMode ?? res?.thread?.permissionMode ?? '').trim() || inferPermissionMode(approvalPolicy, sandboxPolicy) || cached?.permissionMode || '';
    return { approvalPolicy, sandboxPolicy, permissionMode, diskPolicy };
  }
  async function getThreadSnapshot({ threadId, cursor = '', limit = 15 } = {}) {
    if (!(await ensureOnline())) {
      const prevCached = threadsById.get(threadId) || null, snap = diskFallback.getThreadSnapshot({ threadId, cursor, limit });
      if (!cursor && Array.isArray(snap?.steps) && snap.steps.length > 0) {
        const lastStep = snap.steps[snap.steps.length - 1];
        if (lastStep?.turnId && lastStep.turnStatus === 'completed') hydratePendingPlanFromSteps(threadId, lastStep.turnId, snap.steps.filter((s) => s.turnId === lastStep.turnId));
      }
      const diskInbox = inbox.listItems({ threadId });
      if (snap?.thread) {
        if (diskInbox.counts.total > 0) { snap.thread.pendingCount = diskInbox.counts.total; snap.thread.blockingCount = diskInbox.counts.blocking; snap.thread.unread = false; }
        for (const k of ['approvalPolicy', 'sandboxPolicy', 'permissionMode']) if (!snap.thread[k] && prevCached?.[k]) snap.thread[k] = prevCached[k];
        threadsById.set(threadId, snap.thread);
      }
      const diskSteps = applyCodexSnapshotByteBudget(Array.isArray(snap?.steps) ? snap.steps : []);
      recordThreadStepPaths(threadId, snap?.steps, snap?.thread?.cwd || '');
      return {
        ...snap, steps: diskSteps, inboxItems: diskInbox.items, source: 'disk', hostAttached: false,
        ...policyFields(snap?.thread),
      };
    }
    Promise.resolve(cdpClient.watchManagerThread?.(threadId)).catch(() => {});
    const pageLimit = Math.min(50, Math.max(1, Number(limit) || 15)), queueTimeoutMs = 1200;
    const [metaSettled, turnsSettled, queueSettled] = await Promise.allSettled([
      readThreadMetaSafe(threadId),
      cdpClient.rpc('thread/turns/list', { threadId, itemsView: 'full', limit: pageLimit, sortDirection: 'desc', ...(cursor ? { cursor } : {}) }, { timeoutMs: 8000 }),
      cursor ? Promise.resolve({ data: queuesByThread.get(threadId) || [] }) : cdpClient.rpc('thread/queue/list', { threadId }, { timeoutMs: queueTimeoutMs }),
    ]);
    if (metaSettled.status === 'rejected') throw metaSettled.reason;
    const res = metaSettled.value, turnsVal = turnsSettled.status === 'fulfilled' ? turnsSettled.value : null;
    if (turnsSettled.status === 'rejected' && isMethodMissing(turnsSettled.reason)) capabilities.timelinePaginationApi = false;
    let turns = Array.isArray(turnsVal?.data) ? turnsVal.data : null, fallbackCursor = null, usedFallbackTurns = false;
    const isSqlCursor = !cursor || cursor.startsWith('ord:') || cursor.startsWith('off:');
    const isNonPaginatedEmpty = Array.isArray(turns) && turns.length === 0 && res?.thread?.historyMode && res.thread.historyMode !== 'paginated';
    if (turnsSettled.status === 'rejected' || (!cursor && isNonPaginatedEmpty) || ((cursor.startsWith('ord:') || cursor.startsWith('off:')) && isNonPaginatedEmpty)) {
      let fallbackTurns = Array.isArray(res?.thread?.turns) && res.thread.turns.length > 0 ? res.thread.turns : null;
      if (!fallbackTurns && isSqlCursor && typeof diskFallback.queryHistoryTurnsPage === 'function') {
        const dbPage = diskFallback.queryHistoryTurnsPage(threadId, { cursor, limit: pageLimit });
        if (dbPage && Array.isArray(dbPage.turns) && dbPage.turns.length > 0) {
          fallbackTurns = dbPage.turns;
          fallbackCursor = dbPage.nextCursor ?? null;
        }
      }
      if (!fallbackTurns && !cursor) {
        try {
          const fullRead = await cdpClient.rpc('thread/read', { threadId, includeTurns: true }, { timeoutMs: 8000 });
          if (Array.isArray(fullRead?.thread?.turns)) fallbackTurns = fullRead.thread.turns;
        } catch {}
      }
      if (fallbackTurns) { turns = fallbackTurns; usedFallbackTurns = true; }
      else if (turnsSettled.status === 'rejected' && !isMethodMissing(turnsSettled.reason) && !activeTurnByThread.has(threadId)) throw turnsSettled.reason;
    }
    const finalTurns = Array.isArray(turns) ? turns : [];
    const queueList = queueSettled.status === 'fulfilled' && Array.isArray(queueSettled.value?.data) ? queueSettled.value.data : [];
    queuesByThread.set(threadId, queueList);
    const rawSteps = mergeAnsweredQuestionsIntoSteps(
      normalizeTurnItemsToSteps(finalTurns, threadId),
      [...(diskFallback.getThreadAnsweredQuestions?.(threadId) || []), ...(liveAnsweredQaByThread.get(threadId) || [])]
    );
    recordThreadStepPaths(threadId, rawSteps, res?.thread?.cwd || res?.cwd || threadsById.get(threadId)?.cwd || '');
    if (!cursor) {
      const lastUserIdx = rawSteps.findLastIndex(step => step?.type === 'userMessage');
      for (let i = lastUserIdx + 1; i < rawSteps.length; i += 1) {
        const s = rawSteps[i];
        if (s?.type === 'agentMessage' && s.isAsyncQuestion) registerAsyncQuestionFromStep(threadId, s.turnId, s);
      }
    }
    const stepItemIds = new Set(rawSteps.map((s) => s.itemId));
    const streamItems = Array.from(streamsByThread.get(threadId)?.itemsById.values() || []).filter((s) => !stepItemIds.has(s.itemId));
    const activeTurn = finalTurns.find((t) => t?.status === 'inProgress');
    if (activeTurn?.id) setActiveTurn(threadId, activeTurn.id);
    else if (res?.thread?.status?.type === 'idle' || res?.thread?.status?.type === 'notLoaded') clearActiveTurn(threadId);
    if (!cursor && !activeTurn && res?.thread?.status?.type !== 'active') {
      const latestTurn = pickLatestTurn(finalTurns, !usedFallbackTurns), latestTurnId = String(latestTurn?.id || '');
      if (latestTurnId && latestTurn?.status === 'completed') {
        if (activeTurnByThread.get(threadId) === latestTurnId) clearActiveTurn(threadId, latestTurnId);
        if (!activeTurnByThread.has(threadId)) hydratePendingPlanFromSteps(threadId, latestTurnId, rawSteps.filter((s) => s.turnId === latestTurnId));
      }
    }
    const cached = threadsById.get(threadId) || null, policy = resolveThreadPolicyWithDisk(threadId, res, cached);
    const { diskPolicy } = policy;
    const needBgResume = !policy.approvalPolicy && !policy.sandboxPolicy;
    const snapUnread = res?.readState && typeof res.readState === 'object' ? Boolean(res.readState.firstUnread)
      : (typeof res?.thread?.unread === 'boolean' ? res.thread.unread : (loadUnreadSet().has(threadId) || Boolean(cached?.unread)));
    const thread = toNormalizedThread(
      {
        ...(res?.thread || {}), model: res?.model || res?.thread?.model || diskPolicy?.model || undefined,
        reasoningEffort: res?.reasoningEffort || res?.thread?.reasoningEffort || diskPolicy?.reasoningEffort || undefined,
      },
      {
        histCounts: getSingleThreadHistCounts(threadId), unreadOverride: snapUnread, minStepCount: rawSteps.length,
        minTurnCount: finalTurns.length, extra: policyFields(policy),
      }
    );
    if (needBgResume) triggerBackgroundThreadResume(threadId);
    if (!cursor) void backgroundTasks.refresh().catch(() => {});
    const steps = applyCodexSnapshotByteBudget(rawSteps);
    const olderCursor = fallbackCursor ?? (turnsSettled.status === 'fulfilled' ? (turnsVal?.nextCursor ?? null) : null);
    return {
      ok: true, source: 'cdp', hostAttached: true, thread, steps, streamItems, queue: queueList,
      inboxItems: inbox.listItems({ threadId }).items, backwardsCursor: olderCursor, nextCursor: olderCursor, hasMore: Boolean(olderCursor),
      stepCount: thread.stepCount, turnCount: thread.turnCount, activeTurnId: activeTurnByThread.get(threadId) ?? null,
      model: thread.model, reasoningEffort: thread.reasoningEffort, collaborationMode: res?.collaborationMode ?? null,
      ...policyFields(thread),
      tokenUsage: tokenUsageByThread.get(threadId) ?? diskFallback.getThreadTokenUsage?.(threadId) ?? null, activeWriterExternal: false,
    };
  }
  async function watchThread(threadId) {
    if (!(await ensureOnline())) {
      const snap = diskFallback.getThreadSnapshot({ threadId, limit: 1 });
      if (snap?.thread) threadsById.set(threadId, snap.thread);
      return { ok: true, source: 'disk', hostAttached: false, thread: snap.thread, activeTurnId: null, activeWriterExternal: false };
    }
    Promise.resolve(cdpClient.watchManagerThread?.(threadId)).catch(() => {});
    const res = await readThreadMetaSafe(threadId), curWatchTurn = activeTurnByThread.get(threadId);
    if (curWatchTurn && (res?.thread?.status?.type === 'idle' || res?.thread?.status?.type === 'notLoaded')) {
      const diskSt = diskFallback.loadTurnStatuses?.([{ threadId, turnId: curWatchTurn }])?.get(`${threadId}:${curWatchTurn}`);
      if (isTerminalTurnSt(diskSt) || now() - (activeTurnAtByThread.get(threadId) || 0) > 15_000) clearActiveTurn(threadId, isTerminalTurnSt(diskSt) ? curWatchTurn : '');
    }
    const cached = threadsById.get(threadId) || null;
    const unread = cached?.unread ?? (res?.readState && typeof res.readState === 'object' ? Boolean(res.readState.firstUnread) : (typeof res?.thread?.unread === 'boolean' ? res.thread.unread : loadUnreadSet().has(threadId)));
    const { approvalPolicy, sandboxPolicy, permissionMode } = resolveThreadPolicyWithDisk(threadId, res, cached);
    const thread = toNormalizedThread(res?.thread || {}, {
      histCounts: getSingleThreadHistCounts(threadId), unreadOverride: unread,
      extra: policyFields({ approvalPolicy, sandboxPolicy, permissionMode }),
    });
    void backgroundTasks.refresh().catch(() => {});
    return { ok: true, source: 'cdp', hostAttached: true, thread, activeTurnId: activeTurnByThread.get(threadId) ?? null, activeWriterExternal: false };
  }
  return { getThreadSnapshot, watchThread };
}
