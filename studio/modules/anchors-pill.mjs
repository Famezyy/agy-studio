/**
 * Headless Compaction Generation (`G`), One-Click Continue-in-New-Chat Handoff,
 * and Async Auto-Title Controller (`studio/modules/anchors-pill.mjs`).
 */
import { createGenerationRpcGuard, createTimerBag, detectComposerWorkspaceRoot } from '../core/composer-dom.mjs';
import { getActiveRouteCid, isComposerRunning, isConversationBusy, isHandoffBusy, isZhUi, L } from '../core/env.mjs';
import { bindWindowEvent, copyTextToClipboard, createSignalEmitter } from '../core/ui-helpers.mjs';
import { desktopRpc } from '../shared/rpc-client.mjs';

export function createAnchorsPillRuntime({ studioPrefs, memorySync = null, onStateChange } = {}) {
  let disposed = false;
  let prevCid = '';
  let prevBusy = null;
  const statusGuard = memorySync ? null : createGenerationRpcGuard({ maxSize: 64 });
  const timers = createTimerBag(() => disposed);
  const dismissedHandoffByCid = new Map();
  let handoffInFlight = false;
  let handoffFeedback = { cid: '', tone: '', text: '' };

  const getCachedStatusData = (cid) => (memorySync ? memorySync.getCachedStatus(cid) : statusGuard.get(cid)?.data || null);
  const getBridge = () => (typeof window !== 'undefined' ? window.__agClaudeUxBridge : null);
  const getConvInfoFn = () => {
    const fn = getBridge()?.getConversationInfo;
    return typeof fn === 'function' ? fn : null;
  };
  const isEnabled = () => (studioPrefs?.get?.()?.anchorsMode || 'semi') !== 'off';

  function patchCachedStatusData(cid, updater) {
    if (memorySync) { memorySync.patchCachedStatus(cid, updater); return; }
    statusGuard.patch(cid, (prev) => {
      if (!prev.data) return null;
      const nextData = updater(prev.data);
      return nextData ? { ...prev, data: nextData } : null;
    });
  }

  function resolveHandoffContext(cid) {
    const base = typeof getBridge()?.resolveActiveConversationContext === 'function' ? getBridge().resolveActiveConversationContext(cid) : null;
    return {
      cid: String(base?.cid || cid || ''),
      projectId: String(base?.projectId || ''),
      projectName: String(base?.projectName || ''),
      repoRoot: String(base?.repoRoot || detectComposerWorkspaceRoot(cid) || '').trim(),
      title: String(base?.title || ''),
      activeModelLabel: String(base?.activeModelLabel || ''),
      activeModelId: String(base?.activeModelId || ''),
    };
  }

  function readMetricsGenForCid(cid) {
    if (!cid || typeof window === 'undefined') return 0;
    const m = window.__ag_last_metrics;
    if (!m || (m.cascadeId && m.cascadeId !== cid)) return 0;
    return Math.max(0, Number(m.metrics?.compactionCount || m.stats?.compactions || 0));
  }

  function computeSignalSig(sig) {
    if (!sig) return '';
    const fb = sig.feedback ? `${sig.feedback.tone || ''}:${sig.feedback.text || ''}` : '';
    const tgt = sig.handoffTarget ? `${sig.handoffTarget.cid}:${sig.handoffTarget.title}` : '';
    const schedCnt = Array.isArray(sig.activeParentSchedules) ? sig.activeParentSchedules.length : 0;
    return `${sig.enabled ? 1 : 0}|${sig.statusReady ? 1 : 0}|${sig.cid}|${sig.compactionCount}|${sig.recommended ? 1 : 0}|${sig.handedOff ? 1 : 0}|${tgt}|${schedCnt}|${sig.repoRoot}|${sig.projectName}|${sig.inFlight ? 1 : 0}|${fb}`;
  }

  const { emit: emitChange, syncSig } = createSignalEmitter({
    isDisposed: () => disposed,
    computeSig: () => computeSignalSig(getSignal()),
    onStateChange,
  });

  function setHandoffFeedback(cid, tone, text, ttlMs = 5000) {
    timers.clear('feedback');
    handoffFeedback = { cid: cid || '', tone: tone || 'ok', text: text || '' };
    if (text) {
      getBridge()?.showProjectsFloatingNotice?.(text);
      if (ttlMs > 0) {
        timers.schedule('feedback', () => { handoffFeedback = { cid: '', tone: '', text: '' }; emitChange(); }, ttlMs);
      }
    }
    emitChange();
  }

  function fetchStatus(cid, force = false) {
    if (disposed || !cid) return;
    if (memorySync) { memorySync.fetchStatus(cid, force); return; }
    if (!desktopRpc.isAvailable()) return;
    const myGen = statusGuard.begin(cid, { force, ttlMs: 3500 });
    if (!myGen) return;
    desktopRpc.anchors.status
      .get({ cascadeId: cid, repoRoot: detectComposerWorkspaceRoot(cid) })
      .then((res) => {
        if (disposed || !statusGuard.isCurrent(cid, myGen)) return;
        statusGuard.finish(cid, myGen, { ok: Boolean(res?.ok), data: res });
        emitChange();
      });
  }

  function openHandoffTarget(targetCid) {
    const clean = String(targetCid || '').trim();
    if (!clean) return false;
    getBridge()?.openConversationFromProject?.(clean);
    return true;
  }

  function dismissHandoff(cidArg = getActiveRouteCid()) {
    const cleanCid = String(cidArg || '').trim();
    if (!cleanCid) return false;
    const currentGen = Math.max(Number(getCachedStatusData(cleanCid)?.compactionCount || 0), readMetricsGenForCid(cleanCid));
    dismissedHandoffByCid.set(cleanCid, currentGen);
    emitChange(true);
    return true;
  }

  async function renameConversationWithRetry(targetCid, nextTitle, { expectedPreviousTitle = '' } = {}) {
    const cleanCid = String(targetCid || '').trim();
    const cleanTitle = String(nextTitle || '').trim().slice(0, 120);
    const bridge = getBridge();
    if (disposed || !cleanCid || !cleanTitle || typeof bridge?.renameConversation !== 'function') return false;

    let prevWait = 0;
    for (const totalDelay of [0, 800, 2500]) {
      const delta = totalDelay - prevWait;
      prevWait = totalDelay;
      if (delta > 0) await timers.wait(delta);
      if (disposed) return false;

      const info = typeof bridge.getConversationInfo === 'function' ? bridge.getConversationInfo(cleanCid) : null;
      if (info?.storeReady) {
        if (!info.exists) continue;
        if (info.customTitle === cleanTitle) return true;
        if (info.customTitle && info.customTitle !== expectedPreviousTitle) return false;
      }

      let ok = false;
      try { ok = Boolean(await bridge.renameConversation(cleanCid, cleanTitle)); } catch { ok = false; }
      if (disposed) return false;
      if (ok) {
        const after = typeof bridge.getConversationInfo === 'function' ? bridge.getConversationInfo(cleanCid) : null;
        if (!after || after.customTitle === cleanTitle || !after.storeReady) { emitChange(true); return true; }
      }
    }
    return false;
  }

  function finalizeCreatedHandoff({ fromCid, newCid, daemonRes, currentGen, fromTitle, lang, archiveParent = true, retireParentSchedules = true }) {
    if (disposed || !fromCid || !newCid || !desktopRpc.isAvailable()) return;
    const fallbackTitle = String(daemonRes?.fallbackTitle || '').trim();
    if (daemonRes?.handoffNonce) {
      desktopRpc.anchors.lineage
        .record(
          {
            fromCid, toCid: newCid, nonce: daemonRes.handoffNonce, title: fallbackTitle, fromTitle,
            compactionCountAtHandoff: currentGen, phase: daemonRes.phase || 'EXECUTING',
            retireParentSchedules: retireParentSchedules !== false, archiveParent: archiveParent !== false,
            activeWorktreeRoot: daemonRes.activeWorktreeRoot || '', mainRepoRoot: daemonRes.repoRoot || '',
          },
          { timeoutMs: 4000 }
        )
        .then((res) => {
          if (disposed || !res?.ok || !res.lineage) return;
          patchCachedStatusData(fromCid, (d) => ({ ...d, handoffLineage: res.lineage, handoffReArmed: false, handoffRecommended: false }));
          emitChange(true);
        });
    }
    if (fallbackTitle) void renameConversationWithRetry(newCid, fallbackTitle, { expectedPreviousTitle: '' });
    desktopRpc.anchors.handoffTitle
      .generate({ fromCid, toCid: newCid, oldTitle: fromTitle, nextStep: '', lang }, { timeoutMs: 6500 })
      .then((res) => {
        if (disposed || !res?.ok || res.source !== 'ai' || !res.title) return;
        const lin = getCachedStatusData(fromCid)?.handoffLineage;
        if (lin) {
          const patchList = (arr) => Array.isArray(arr) ? arr.map((item) => (item && (item.toCid === newCid || item.cid === newCid) ? { ...item, title: res.title } : item)) : arr;
          patchCachedStatusData(fromCid, (d) => ({
            ...d,
            handoffLineage: {
              ...lin,
              directChildren: patchList(lin.directChildren),
              chain: patchList(lin.chain),
              chainTip: lin.chainTip?.cid === newCid ? { ...lin.chainTip, title: res.title } : lin.chainTip,
            },
          }));
          emitChange(true);
        }
        if (res.title !== fallbackTitle) void renameConversationWithRetry(newCid, res.title, { expectedPreviousTitle: fallbackTitle });
      })
      .catch(() => {});
  }

  function buildSuccessNotice(baseZh, baseEn, { archived, scheduleCount }) {
    const notes = [];
    if (archived) notes.push(L('已归档原对话', 'parent archived'));
    if (scheduleCount > 0) notes.push(L(`停用 ${scheduleCount} 个旧定时任务`, `${scheduleCount} schedule${scheduleCount > 1 ? 's' : ''} retired`));
    const base = L(baseZh, baseEn);
    return notes.length ? `${base}${L(`（${notes.join('，')}）`, ` (${notes.join(', ')})`)} ✓` : `${base} ✓`;
  }

  async function executeHandoff({ cid: cidArg = getActiveRouteCid(), copyOnly = false, onSuccessClose = null } = {}) {
    const cid = cidArg || getActiveRouteCid();
    if (disposed || handoffInFlight || !cid || !desktopRpc.isAvailable()) return false;
    if (!copyOnly && isComposerRunning()) {
      setHandoffFeedback(cid, 'warn', L('当前对话仍在生成中，请等待完成后再继续。', 'Wait for the active reply to finish before continuing in a new chat.'));
      return false;
    }

    const cached = getCachedStatusData(cid);
    const hCtx = resolveHandoffContext(cid);
    const repoRoot = cached?.repoRoot || hCtx.repoRoot || '';
    const currentGen = Math.max(Number(cached?.compactionCount || 0), readMetricsGenForCid(cid));
    const lang = isZhUi() ? 'zh' : 'en';
    const archiveParent = !copyOnly;
    const retireParentSchedules = !copyOnly;
    const parentModelHint = String(hCtx.activeModelLabel || hCtx.activeModelId || '').trim();
    const bridge = getBridge();

    handoffInFlight = true;
    emitChange();

    const finishSuccess = (newCid, daemonRes, baseZh, baseEn, openNew) => {
      const scheduleCount = Math.max(
        Array.isArray(cached?.activeParentSchedules) ? cached.activeParentSchedules.length : 0,
        Array.isArray(daemonRes?.activeParentSchedules) ? daemonRes.activeParentSchedules.length : 0
      );
      if (newCid) {
        finalizeCreatedHandoff({ fromCid: cid, newCid, daemonRes, currentGen, fromTitle: hCtx.title || '', lang, archiveParent, retireParentSchedules });
      }
      if (openNew && newCid) bridge?.openConversationFromProject?.(newCid);
      if (archiveParent) void bridge?.archiveConversation?.(cid, true);
      onSuccessClose?.();
      bridge?.showProjectsFloatingNotice?.(buildSuccessNotice(baseZh, baseEn, { archived: archiveParent, scheduleCount }));
      return true;
    };

    try {
      const daemonRes = await desktopRpc.anchors.handoff.create(
        {
          cascadeId: cid, repoRoot, projectId: hCtx.projectId || '', fromTitle: hCtx.title || '',
          parentModelHint, lang, userInitiated: true, nextStep: '', archiveParent, retireParentSchedules,
          promptOnly: Boolean(copyOnly),
          preferRendererLaunch: Boolean(!copyOnly && typeof bridge?.launchMilestoneHandoffChat === 'function'),
        },
        { timeoutMs: 6000 }
      );
      if (disposed) return false;
      if (!daemonRes?.ok || !daemonRes.handoffPrompt) {
        setHandoffFeedback(cid, 'error', L(`生成交接摘要失败：${daemonRes?.error || 'unknown'}`, `Failed to build handoff brief: ${daemonRes?.error || 'unknown'}`));
        return false;
      }
      if (copyOnly) {
        const copied = await copyTextToClipboard(daemonRes.handoffPrompt);
        setHandoffFeedback(cid, copied ? 'ok' : 'warn', copied ? L('已复制交接摘要到剪贴板 ✓', 'Copied handoff brief to clipboard ✓') : L('交接摘要已生成，但剪贴板写入受限。', 'Handoff brief built, but clipboard write failed.'));
        return copied;
      }
      if (daemonRes.mode === 'created' && daemonRes.newConversationId) {
        await copyTextToClipboard(daemonRes.handoffPrompt);
        return finishSuccess(daemonRes.newConversationId, daemonRes, '已在新对话继续', 'Continued in new chat', true);
      }
      if (typeof bridge?.launchMilestoneHandoffChat !== 'function') {
        await copyTextToClipboard(daemonRes.handoffPrompt);
        setHandoffFeedback(cid, 'warn', L('桌面建窗不可用，已复制交接摘要到剪贴板 ✓', 'Desktop launcher unavailable; copied handoff brief ✓'));
        return false;
      }
      const launchRes = await bridge.launchMilestoneHandoffChat({
        projectId: hCtx.projectId || '', repoRoot: repoRoot || daemonRes.repoRoot || '',
        prompt: daemonRes.handoffPrompt, expectedFromCid: cid, modelHint: parentModelHint || daemonRes.parentModelHint || '',
      });
      if (disposed) return false;
      if (launchRes?.ok && launchRes?.status === 'created') {
        return finishSuccess(launchRes.newConversationId, daemonRes, '已新建并切换到新对话', 'Switched to new chat', false);
      }
      await copyTextToClipboard(daemonRes.handoffPrompt);
      if (launchRes?.status === 'uncertain') {
        setHandoffFeedback(cid, 'warn', L('已提交新建请求，请先查看侧边栏避免重复创建；交接摘要已复制到剪贴板。', 'New chat requested; check the sidebar before pasting to avoid duplicates (brief copied).'), 8000);
      } else if (launchRes?.phase === 'scope_mismatch') {
        setHandoffFeedback(cid, 'warn', L('当前对话未绑定项目或工作区不匹配，已中止并复制交接摘要到剪贴板 ✓', 'Aborted due to workspace/project mismatch; handoff brief copied ✓'), 8000);
      } else {
        setHandoffFeedback(cid, 'warn', L(`自动新建未完成（${launchRes?.error || 'unknown'}），已复制交接摘要到剪贴板 ✓`, `Auto-launch fell back (${launchRes?.error || 'unknown'}); handoff brief copied ✓`), 6000);
      }
      return false;
    } catch (err) {
      setHandoffFeedback(cid, 'error', L(`新建对话失败：${String(err?.message || err)}`, `Handoff error: ${String(err?.message || err)}`));
      return false;
    } finally {
      handoffInFlight = false;
      if (!disposed) emitChange();
    }
  }

  function resolveLiveHandoffTarget(cid) {
    const cached = getCachedStatusData(cid);
    const lineage = cached?.handoffLineage || null;
    const chain = Array.isArray(lineage?.chain) ? lineage.chain : [];
    if (!chain.length) return { target: null, reArmed: false };

    const getConvInfo = getConvInfoFn();
    let liveNode = null;
    let liveTitle = '';
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      const node = chain[i];
      if (!node?.cid) continue;
      if (getConvInfo) {
        const info = getConvInfo(node.cid);
        if (info?.storeReady && (!info.exists || info.archived)) continue;
        liveTitle = String(info?.title || node.title || '').trim();
      } else {
        liveTitle = String(node.title || '').trim();
      }
      liveNode = node;
      break;
    }
    if (!liveNode) return { target: null, reArmed: false };
    const compactionCount = Math.max(Number(cached?.compactionCount || 0), readMetricsGenForCid(cid));
    return {
      target: { cid: liveNode.cid, title: liveTitle || liveNode.cid.slice(0, 8), ts: Number(liveNode.ts || 0), hops: Number(liveNode.hops || 1) },
      reArmed: Boolean(cached?.handoffReArmed) || compactionCount > Number(lineage?.latestCompactionCountAtHandoff || 0),
    };
  }

  function getSignal(cidArg = getActiveRouteCid()) {
    const enabled = isEnabled();
    const cid = cidArg || '';
    const base = {
      enabled, statusReady: false, cid, compactionCount: 0, recommended: false, handedOff: false,
      handoffTarget: null, activeParentSchedules: [], repoRoot: '', projectName: '', inFlight: false, feedback: null,
    };
    if (!enabled || !cid) return base;
    const cached = getCachedStatusData(cid);
    const hCtx = resolveHandoffContext(cid);
    const repoRoot = cached?.repoRoot || hCtx.repoRoot || '';
    const compactionCount = Math.max(Number(cached?.compactionCount || 0), readMetricsGenForCid(cid));
    const { target, reArmed } = resolveLiveHandoffTarget(cid);
    const dismissedGen = dismissedHandoffByCid.get(cid);
    const isDismissed = dismissedGen !== undefined && compactionCount <= dismissedGen;
    return {
      ...base,
      statusReady: Boolean(cached),
      compactionCount,
      recommended: compactionCount >= 2 && (!target || reArmed) && !isDismissed,
      handedOff: Boolean(target && !reArmed),
      handoffTarget: target,
      activeParentSchedules: Array.isArray(cached?.activeParentSchedules) ? cached.activeParentSchedules : [],
      repoRoot,
      projectName: hCtx.projectName || '',
      inFlight: handoffInFlight,
      feedback: handoffFeedback.cid === cid && handoffFeedback.text ? { ...handoffFeedback } : null,
    };
  }

  const offMemorySync = memorySync?.subscribe?.(() => { if (!disposed) emitChange(); });
  const offStudioPrefs = studioPrefs?.subscribe?.(() => {
    if (disposed) return;
    if (!memorySync && isEnabled()) {
      const curCid = getActiveRouteCid();
      if (curCid && !getCachedStatusData(curCid)) fetchStatus(curCid, true);
    }
    emitChange();
  });
  const offContinueInNewChat = bindWindowEvent('agy:continue-in-new-chat', (ev) => {
    if (disposed) return;
    const targetCid = String(ev?.detail?.cid || getActiveRouteCid() || '').trim();
    if (targetCid) void executeHandoff({ cid: targetCid });
  });

  function read(snapshot) {
    const cid = snapshot ? snapshot.cid : getActiveRouteCid();
    const running = snapshot ? snapshot.isRunning : isComposerRunning();
    return {
      cid, running,
      busy: snapshot ? Boolean(snapshot.isBusy || running) : isConversationBusy(cid, { isRunning: running }),
      handoffBusy: snapshot ? Boolean(snapshot.isHandoffBusy || running) : isHandoffBusy(cid, { isRunning: running }),
    };
  }

  function write(snapshot, planArg) {
    if (disposed) return;
    const plan = planArg !== undefined ? planArg : read(snapshot);
    if (!plan) return;
    const { cid, running } = plan;
    if (!memorySync) {
      const handoffBusy = plan.handoffBusy !== undefined ? Boolean(plan.handoffBusy || running) : isHandoffBusy(cid, { isRunning: running });
      if (cid !== prevCid) {
        prevCid = cid;
        timers.clear('settle');
        if (cid && isEnabled()) fetchStatus(cid, true);
      } else if (prevBusy === true && handoffBusy === false && cid && isEnabled()) {
        timers.schedule('settle', () => { if (isEnabled() && !isHandoffBusy(cid)) fetchStatus(cid, true); }, 450);
      }
      prevBusy = handoffBusy;
    }
    syncSig(computeSignalSig(getSignal(cid)), Boolean(snapshot));
  }

  function sync() { if (!disposed) write(null, read(null)); }

  function dispose() {
    if (disposed) return;
    disposed = true;
    offContinueInNewChat();
    offMemorySync?.();
    offStudioPrefs?.();
    handoffInFlight = false;
    statusGuard?.clear();
    dismissedHandoffByCid.clear();
    handoffFeedback = { cid: '', tone: '', text: '' };
    timers.clearAll();
  }

  return {
    topics: ['composer', 'metrics', 'route', 'prefs', 'subagent'],
    read, write, sync, dispose, getSignal, fetchStatus,
    executeHandoff, finalizeCreatedHandoff, renameConversationWithRetry,
    openHandoffTarget, resolveLiveHandoffTarget, dismissHandoff,
  };
}
