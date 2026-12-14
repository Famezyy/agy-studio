/**
 * Compaction Generation (`G`), One-Click Continue-in-New-Chat Handoff,
 * and Pure-DOM Inline Rule-Proposal & Memory-Undo Chip (`studio/modules/anchors-pill.mjs`).
 */
import {
  createGenerationRpcGuard, createTimerBag, detectComposerWorkspaceRoot, getMainComposerBox, makeOwnEl,
} from '../core/composer-dom.mjs';
import { markOwn, setAttr, appendNode, elementById, newElement, readAttr, ATTR_AG_I18N_IGNORE, ATTR_NO_DRAG, ATTR_SIG, EVENT_GUIDELINES_UPDATED, SEL_AGENTS_MEMORY_MEMORY_MD, UI_AGY_RULE_PROPOSAL_BAR, UI_AGY_STEP_PLAN_BAR } from '../core/dom.mjs';
import {
  getActiveRouteCid, isComposerRunning, isConversationBusy, isHandoffBusy, isZhUi, L, asList, asText, hasDocument,
  hasWindow, isArray, isCallable, trimText,
} from '../core/env.mjs';
import {
  bindWindowEvent, copyTextToClipboard, createSignalEmitter, dispatchWindowCustomEvent, mountComposerTopBar,
  setBoundedMapEntry, rpcReady,
} from '../core/ui-helpers.mjs';
import { desktopRpc } from '../shared/rpc-client.mjs';

export const RULE_PROPOSAL_BAR_ID = UI_AGY_RULE_PROPOSAL_BAR;

function callGuidelinesRpc(method, payload = {}) {
  const fn = desktopRpc?.studio?.guidelines?.[method];
  if (isCallable(fn)) return fn(payload, { timeoutMs: 6000 });
  return isCallable(desktopRpc?.call) && rpcReady()
    ? desktopRpc.call(`studio.guidelines.${method}`, payload, { timeoutMs: 6000 })
    : Promise.resolve({ ok: false, error: 'rpc_unavailable' });
}

export function createAnchorsPillRuntime({ desktop, studioPrefs, onStateChange } = {}) {
  let disposed = false, prevCid = '', prevBusy = null, barEl = null, chipBusy = false, handoffInFlight = false;
  let handoffFeedback = { cid: '', tone: '', text: '' };
  const statusGuard = createGenerationRpcGuard({ maxSize: 64 });
  const timers = createTimerBag(() => disposed);
  const dismissedHandoffByCid = new Map(), dismissedChipKeys = new Set(), diffOpenByProposal = new Map();

  const getCachedStatusData = (cid) => statusGuard.get(cid)?.data || null;
  const getBridge = () => desktop ?? globalThis.window?.__agyStudio;
  const isEnabled = () => (studioPrefs?.get?.()?.anchorsMode || 'semi') !== 'off';
  const isMemoryEnabled = () => studioPrefs?.get?.()?.conversationMemoryEnabled !== false;
  const shouldSyncStatus = () => isEnabled() || isMemoryEnabled();
  let prevShouldSync = shouldSyncStatus();

  const patchCachedStatusData = (cid, updater) => statusGuard.patch(cid, (prev) => {
    const nextData = prev?.data ? updater(prev.data) : null;
    return nextData ? { ...prev, data: nextData } : null;
  });

  function resolveHandoffContext(cid) {
    const b = isCallable(getBridge()?.resolveActiveConversationContext) ? getBridge().resolveActiveConversationContext(cid) : null;
    return { cid: asText(b?.cid || cid), projectId: asText(b?.projectId), projectName: asText(b?.projectName), repoRoot: trimText(b?.repoRoot || detectComposerWorkspaceRoot(cid)), title: asText(b?.title), activeModelLabel: asText(b?.activeModelLabel), activeModelId: asText(b?.activeModelId) };
  }

  function readMetricsGenForCid(cid) {
    const m = cid && hasWindow() ? window.__ag_last_metrics : null;
    return !m || (m.cascadeId && m.cascadeId !== cid) ? 0 : Math.max(0, Number(m.metrics?.compactionCount || m.stats?.compactions || 0));
  }

  const computeSignalSig = (s) => !s ? '' : `${s.enabled ? 1 : 0}|${s.statusReady ? 1 : 0}|${s.cid}|${s.compactionCount}|${s.recommended ? 1 : 0}|${s.handedOff ? 1 : 0}|${s.handoffTarget ? `${s.handoffTarget.cid}:${s.handoffTarget.title}` : ''}|${isArray(s.activeParentSchedules) ? s.activeParentSchedules.length : 0}|${s.repoRoot}|${s.projectName}|${s.inFlight ? 1 : 0}|${s.feedback ? `${s.feedback.tone || ''}:${s.feedback.text || ''}` : ''}`;
  const { emit: emitChange, syncSig } = createSignalEmitter({ isDisposed: () => disposed, computeSig: () => computeSignalSig(getSignal()), onStateChange });

  const removeBar = () => { (barEl || (hasDocument() ? elementById(RULE_PROPOSAL_BAR_ID) : null))?.remove(); barEl = null; };
  const toast = (msg) => { if (msg) getBridge()?.showProjectsFloatingNotice?.(msg); };

  function setHandoffFeedback(cid, tone, text, ttlMs = 5000) {
    timers.clear('feedback');
    handoffFeedback = { cid: cid || '', tone: tone || 'ok', text: text || '' };
    if (text) { toast(text); if (ttlMs > 0) timers.schedule('feedback', () => { handoffFeedback = { cid: '', tone: '', text: '' }; emitChange(); }, ttlMs); }
    emitChange();
  }

  function fetchStatus(cid, force = false) {
    if (disposed || !cid || !rpcReady()) return null;
    const myGen = statusGuard.begin(cid, { force, ttlMs: 3500 });
    if (!myGen) return null;
    return desktopRpc.anchors.status.get({ cascadeId: cid, repoRoot: detectComposerWorkspaceRoot(cid) }).then((res) => {
      if (disposed || !statusGuard.isCurrent(cid, myGen)) return null;
      statusGuard.finish(cid, myGen, { ok: Boolean(res?.ok), data: res });
      syncChipBar(getActiveRouteCid(), getMainComposerBox(), isZhUi());
      emitChange();
      return res;
    });
  }

  async function runChipAction(cid, repoRoot, fn) {
    if (disposed || chipBusy) return;
    chipBusy = true;
    syncChipBar(getActiveRouteCid(), getMainComposerBox(), isZhUi());
    try { await fn(); } finally {
      chipBusy = false;
      if (!disposed) { syncChipBar(getActiveRouteCid(), getMainComposerBox(), isZhUi()); dispatchWindowCustomEvent(EVENT_GUIDELINES_UPDATED, { cid, repoRoot }); }
    }
  }

  function syncChipBar(cid, mainBox, isZh) {
    if (disposed || !hasDocument() || !cid || !mainBox || !isMemoryEnabled()) { removeBar(); return false; }
    const cached = getCachedStatusData(cid), repoRoot = cached?.repoRoot || resolveHandoffContext(cid).repoRoot || '';
    const topProp = asList(cached?.pendingProposals).find((p) => {
      const id = trimText(p?.proposalId || p?.id);
      return Boolean(id && !dismissedChipKeys.has(`p:${cid}:${id}`));
    }) || null;
    const rawNote = !topProp && cached?.recentMemoryNote && typeof cached.recentMemoryNote === 'object' ? cached.recentMemoryNote : null;
    const noteId = trimText(rawNote?.noteId || rawNote?.id);
    const noteRel = String(rawNote?.relPath || (rawNote?.topic ? `.agents/memory/${rawNote.topic}.md` : '')).trim();
    const noteKey = noteId || noteRel;
    const activeNote = rawNote && noteKey && !dismissedChipKeys.has(`m:${cid}:${noteKey}`)
      ? { noteId, relPath: noteRel || SEL_AGENTS_MEMORY_MEMORY_MD, text: trimText(rawNote.text), key: noteKey } : null;
    if (!topProp && !activeNote) { removeBar(); return false; }

    const bar = (barEl?.isConnected ? barEl : elementById(RULE_PROPOSAL_BAR_ID)) || newElement('div');
    bar.id = RULE_PROPOSAL_BAR_ID; bar.className = UI_AGY_RULE_PROPOSAL_BAR;
    markOwn(bar); setAttr(bar, 'role', 'region'); setAttr(bar, ATTR_AG_I18N_IGNORE, '1'); setAttr(bar, ATTR_NO_DRAG, '');
    barEl = bar;
    mountComposerTopBar(bar, mainBox, { stackBeforeId: UI_AGY_STEP_PLAN_BAR });

    if (topProp) {
      const proposalId = String(topProp.proposalId || topProp.id).trim();
      const target = String(topProp.target || topProp.relPath || 'AGENTS.md').trim();
      const why = trimText(topProp.why || topProp.reason);
      const diffPreview = trimText(topProp.diff || topProp.patch).split('\n').slice(0, 3).join('\n');
      const expanded = Boolean(diffPreview && diffOpenByProposal.get(proposalId));
      const sig = `prop|${cid}|${isZh ? 'zh' : 'en'}|${chipBusy ? 1 : 0}|${expanded ? 1 : 0}|${proposalId}|${target}|${why}|${diffPreview}`;
      if (readAttr(bar, ATTR_SIG) === sig) return false;
      setAttr(bar, ATTR_SIG, sig); setAttr(bar, 'data-kind', 'proposal');
      const label = isZh ? (why ? `建议更新 ${target}: ${why}` : `建议更新 ${target}`) : (why ? `Proposed -> ${target}: ${why}` : `Proposed -> ${target}`);
      const row = makeOwnEl('div', 'agy-rpb-row'), actions = makeOwnEl('span', 'agy-rpb-actions');
      appendNode(row, makeOwnEl('span', 'agy-rpb-text', label, { title: label }));
      if (diffPreview) appendNode(actions, makeOwnEl('button', 'agy-rpb-btn is-ghost', isZh ? (expanded ? '收起差异' : '查看差异') : (expanded ? 'Hide diff' : 'Diff'), { 'aria-expanded': expanded ? 'true' : 'false', 'data-rpb-act': 'diff', onClick: () => { setBoundedMapEntry(diffOpenByProposal, proposalId, !expanded); syncChipBar(cid, getMainComposerBox(), isZhUi()); } }));
      const dropProposal = () => patchCachedStatusData(cid, (d) => ({ ...d, pendingProposals: (d.pendingProposals || []).filter((it) => (it?.proposalId || it?.id) !== proposalId) }));
      appendNode(actions, makeOwnEl('button', 'agy-rpb-btn is-primary', isZh ? '采纳' : 'Apply', {
        disabled: chipBusy, 'data-rpb-act': 'apply',
        onClick: () => void runChipAction(cid, repoRoot, async () => {
          const res = await callGuidelinesRpc('save', { proposalId, cascadeId: cid, repoRoot });
          if (res?.ok) { dropProposal(); toast(L('已采纳规则更新 ✓', 'Rule update applied ✓')); fetchStatus(cid, true); }
          else toast(L('采纳规则失败，请稍后重试', 'Failed to apply rule update'));
        }),
      }));
      appendNode(actions, makeOwnEl('button', 'agy-rpb-btn', isZh ? '忽略' : 'Dismiss', {
        disabled: chipBusy, 'data-rpb-act': 'dismiss',
        onClick: () => void runChipAction(cid, repoRoot, async () => { dismissedChipKeys.add(`p:${cid}:${proposalId}`); dropProposal(); await callGuidelinesRpc('dismiss', { proposalId, cascadeId: cid, repoRoot }); fetchStatus(cid, true); }),
      }));
      appendNode(row, actions);
      expanded && diffPreview ? bar.replaceChildren(row, makeOwnEl('pre', 'agy-rpb-diff', diffPreview)) : bar.replaceChildren(row);
      return true;
    }

    const sig = `mem|${cid}|${isZh ? 'zh' : 'en'}|${chipBusy ? 1 : 0}|${activeNote.key}|${activeNote.relPath}`;
    if (readAttr(bar, ATTR_SIG) === sig) return false;
    setAttr(bar, ATTR_SIG, sig); setAttr(bar, 'data-kind', 'memory');
    const label = isZh ? `已记入项目备忘：${activeNote.relPath}` : `Noted in ${activeNote.relPath}`;
    const row = makeOwnEl('div', 'agy-rpb-row'), actions = makeOwnEl('span', 'agy-rpb-actions');
    appendNode(row, makeOwnEl('span', 'agy-rpb-text', label, { title: activeNote.text || label }));
    if (activeNote.noteId) appendNode(actions, makeOwnEl('button', 'agy-rpb-btn', isZh ? '撤销' : 'Undo', {
      disabled: chipBusy, 'data-rpb-act': 'undo',
      onClick: () => void runChipAction(cid, repoRoot, async () => {
        const res = await callGuidelinesRpc('undo', { noteId: activeNote.noteId, cascadeId: cid, repoRoot });
        if (res?.ok) { dismissedChipKeys.add(`m:${cid}:${activeNote.key}`); patchCachedStatusData(cid, (d) => ({ ...d, recentMemoryNote: null })); toast(L('已撤销项目备忘 ✓', 'Memory note undone ✓')); fetchStatus(cid, true); }
        else toast(L('撤销失败，请重试', 'Undo failed'));
      }),
    }));
    appendNode(actions, makeOwnEl('button', 'agy-rpb-close', '×', { 'aria-label': isZh ? '关闭提示' : 'Dismiss', 'data-rpb-act': 'close', onClick: () => { dismissedChipKeys.add(`m:${cid}:${activeNote.key}`); removeBar(); } }));
    appendNode(row, actions);
    bar.replaceChildren(row);
    return true;
  }

  const openHandoffTarget = (targetCid) => { const c = trimText(targetCid); if (!c) return false; getBridge()?.openConversationFromProject?.(c); return true; };
  const dismissHandoff = (cidArg = getActiveRouteCid()) => {
    const c = trimText(cidArg);
    if (!c) return false;
    dismissedHandoffByCid.set(c, Math.max(Number(getCachedStatusData(c)?.compactionCount || 0), readMetricsGenForCid(c)));
    emitChange(true); return true;
  };

  async function renameConversationWithRetry(targetCid, nextTitle) {
    const cleanCid = trimText(targetCid), cleanTitle = trimText(nextTitle).slice(0, 120), bridge = getBridge();
    if (disposed || !cleanCid || !cleanTitle || !isCallable(bridge?.renameConversation)) return false;
    for (const delay of [0, 800, 1700]) {
      if (delay > 0) await timers.wait(delay);
      if (disposed) return false;
      try { if (await bridge.renameConversation(cleanCid, cleanTitle)) { emitChange(true); return true; } } catch {}
    }
    return false;
  }

  async function executeHandoff({ cid: cidArg = getActiveRouteCid(), copyOnly = false, onSuccessClose = null } = {}) {
    const cid = cidArg || getActiveRouteCid();
    if (disposed || handoffInFlight || !cid || !rpcReady()) return false;
    if (!copyOnly && isComposerRunning()) { setHandoffFeedback(cid, 'warn', L('当前对话仍在生成中，请等待完成后再继续。', 'Wait for the active reply to finish before continuing in a new chat.')); return false; }
    const cached = getCachedStatusData(cid), hCtx = resolveHandoffContext(cid), repoRoot = cached?.repoRoot || hCtx.repoRoot || '';
    const archiveParent = !copyOnly, retireParentSchedules = !copyOnly, parentModelHint = trimText(hCtx.activeModelLabel || hCtx.activeModelId), bridge = getBridge();
    handoffInFlight = true; emitChange();

    const finishSuccess = (newCid, daemonRes, baseZh, baseEn, openNew) => {
      if (daemonRes?.lineage) patchCachedStatusData(cid, (d) => ({ ...d, handoffLineage: daemonRes.lineage, handoffReArmed: false, handoffRecommended: false }));
      const nextTitle = trimText(daemonRes?.title || daemonRes?.fallbackTitle);
      if (newCid && nextTitle) void renameConversationWithRetry(newCid, nextTitle);
      if (openNew && newCid) bridge?.openConversationFromProject?.(newCid);
      if (archiveParent) void bridge?.archiveConversation?.(cid, true);
      onSuccessClose?.();
      toast(`${L(baseZh, baseEn)}${archiveParent ? L('（已归档原对话）', ' (parent archived)') : ''} ✓`);
      fetchStatus(cid, true);
      return true;
    };

    try {
      const daemonRes = await desktopRpc.anchors.handoff.create({
        cascadeId: cid, repoRoot, projectId: hCtx.projectId || '', fromTitle: hCtx.title || '', parentModelHint,
        lang: isZhUi() ? 'zh' : 'en', userInitiated: true, nextStep: '', archiveParent, retireParentSchedules,
        promptOnly: Boolean(copyOnly), preferRendererLaunch: Boolean(!copyOnly && isCallable(bridge?.launchMilestoneHandoffChat)),
      }, { timeoutMs: 6000 });
      if (disposed) return false;
      const promptText = daemonRes?.handoffPrompt || daemonRes?.handoffMarkdown || '';
      if (!daemonRes?.ok || !promptText) { setHandoffFeedback(cid, 'error', L(`生成交接摘要失败：${daemonRes?.error || 'unknown'}`, `Failed to build handoff brief: ${daemonRes?.error || 'unknown'}`)); return false; }
      if (copyOnly) {
        const copied = await copyTextToClipboard(promptText);
        setHandoffFeedback(cid, copied ? 'ok' : 'warn', copied ? L('已复制交接摘要到剪贴板 ✓', 'Copied handoff brief to clipboard ✓') : L('交接摘要已生成，但剪贴板写入受限。', 'Handoff brief built, but clipboard write failed.'));
        return copied;
      }
      const createdCid = daemonRes.newConversationId || daemonRes.newCid || '';
      if (createdCid) { await copyTextToClipboard(promptText); return finishSuccess(createdCid, daemonRes, '已在新对话继续', 'Continued in new chat', true); }
      if (!isCallable(bridge?.launchMilestoneHandoffChat)) { await copyTextToClipboard(promptText); setHandoffFeedback(cid, 'warn', L('桌面建窗不可用，已复制交接摘要到剪贴板 ✓', 'Desktop launcher unavailable; copied handoff brief ✓')); return false; }
      const launchRes = await bridge.launchMilestoneHandoffChat({ projectId: hCtx.projectId || '', repoRoot: repoRoot || daemonRes.repoRoot || '', prompt: promptText, expectedFromCid: cid, modelHint: parentModelHint || daemonRes.parentModelHint || '' });
      if (disposed) return false;
      if (launchRes?.ok && launchRes?.status === 'created') return finishSuccess(launchRes.newConversationId, daemonRes, '已新建并切换到新对话', 'Switched to new chat', false);
      await copyTextToClipboard(promptText);
      setHandoffFeedback(cid, 'warn', L(`自动新建未完成（${launchRes?.error || 'unknown'}），已复制交接摘要到剪贴板 ✓`, `Auto-launch fell back (${launchRes?.error || 'unknown'}); handoff brief copied ✓`), 6000);
      return false;
    } catch (err) {
      setHandoffFeedback(cid, 'error', L(`新建对话失败：${String(err?.message || err)}`, `Handoff error: ${String(err?.message || err)}`));
      return false;
    } finally { handoffInFlight = false; if (!disposed) emitChange(); }
  }

  function resolveLiveHandoffTarget(cid) {
    const cached = getCachedStatusData(cid), lineage = cached?.handoffLineage || null, chain = asList(lineage?.chain);
    const getConvInfo = isCallable(getBridge()?.getConversationInfo) ? getBridge().getConversationInfo : null;
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      const node = chain[i];
      if (!node?.cid) continue;
      const info = getConvInfo ? getConvInfo(node.cid) : null;
      if (info?.storeReady && (!info.exists || info.archived)) continue;
      const liveTitle = trimText(info?.title || node.title);
      const compactionCount = Math.max(Number(cached?.compactionCount || 0), readMetricsGenForCid(cid));
      return {
        target: { cid: node.cid, title: liveTitle || node.cid.slice(0, 8), ts: Number(node.ts || 0), hops: Number(node.hops || 1) },
        reArmed: Boolean(cached?.handoffReArmed) || compactionCount > Number(lineage?.latestCompactionCountAtHandoff || 0),
      };
    }
    return { target: null, reArmed: false };
  }

  function getSignal(cidArg = getActiveRouteCid()) {
    const enabled = isEnabled(), cid = cidArg || '';
    const base = { enabled, statusReady: false, cid, compactionCount: 0, recommended: false, handedOff: false, handoffTarget: null, activeParentSchedules: [], repoRoot: '', projectName: '', inFlight: false, feedback: null };
    if (!enabled || !cid) return base;
    const cached = getCachedStatusData(cid), hCtx = resolveHandoffContext(cid), compactionCount = Math.max(Number(cached?.compactionCount || 0), readMetricsGenForCid(cid));
    const { target, reArmed } = resolveLiveHandoffTarget(cid), dismissedGen = dismissedHandoffByCid.get(cid);
    return {
      ...base, statusReady: Boolean(cached), compactionCount,
      recommended: compactionCount >= 2 && (!target || reArmed) && !(dismissedGen !== undefined && compactionCount <= dismissedGen),
      handedOff: Boolean(target && !reArmed), handoffTarget: target,
      activeParentSchedules: asList(cached?.activeParentSchedules),
      repoRoot: cached?.repoRoot || hCtx.repoRoot || '', projectName: hCtx.projectName || '',
      inFlight: handoffInFlight, feedback: handoffFeedback.cid === cid && handoffFeedback.text ? { ...handoffFeedback } : null,
    };
  }

  const offStudioPrefs = studioPrefs?.subscribe?.(() => {
    if (disposed) return;
    const want = shouldSyncStatus();
    if (!prevShouldSync && want && getActiveRouteCid()) fetchStatus(getActiveRouteCid(), true);
    prevShouldSync = want; syncChipBar(getActiveRouteCid(), getMainComposerBox(), isZhUi()); emitChange();
  });
  const offGuidelinesUpdated = bindWindowEvent(EVENT_GUIDELINES_UPDATED, () => { const c = getActiveRouteCid(); if (!disposed && c && shouldSyncStatus()) fetchStatus(c, true); });

  function read(snapshot) {
    const cid = snapshot ? snapshot.cid : getActiveRouteCid(), running = snapshot ? snapshot.isRunning : isComposerRunning();
    return { cid, running, isZh: snapshot ? snapshot.isZh : isZhUi(), mainBox: snapshot ? snapshot.mainBox : getMainComposerBox(), busy: snapshot ? Boolean(snapshot.isBusy || running) : isConversationBusy(cid, { isRunning: running }), handoffBusy: snapshot ? Boolean(snapshot.isHandoffBusy || running) : isHandoffBusy(cid, { isRunning: running }) };
  }

  function write(snapshot, planArg) {
    if (disposed) return;
    const plan = planArg !== undefined ? planArg : read(snapshot);
    if (!plan) return;
    const { cid, running, isZh, mainBox } = plan, handoffBusy = plan.handoffBusy !== undefined ? Boolean(plan.handoffBusy || running) : isHandoffBusy(cid, { isRunning: running });
    if (cid !== prevCid) { prevCid = cid; timers.clear('settle'); if (cid && shouldSyncStatus()) fetchStatus(cid, true); }
    else if (prevBusy === true && handoffBusy === false && cid && shouldSyncStatus()) timers.schedule('settle', () => { if (shouldSyncStatus() && !isHandoffBusy(cid)) fetchStatus(cid, true); }, 450);
    prevBusy = handoffBusy;
    syncChipBar(cid, mainBox, isZh);
    syncSig(computeSignalSig(getSignal(cid)), Boolean(snapshot));
  }

  const sync = () => { if (!disposed) write(null, read(null)); };
  function dispose() {
    if (disposed) return;
    disposed = true;
    offGuidelinesUpdated(); offStudioPrefs?.();
    handoffInFlight = chipBusy = false; statusGuard.clear(); dismissedHandoffByCid.clear(); dismissedChipKeys.clear(); diffOpenByProposal.clear();
    handoffFeedback = { cid: '', tone: '', text: '' }; timers.clearAll(); removeBar();
  }

  return { topics: ['composer', 'metrics', 'route', 'prefs', 'subagent'], read, write, sync, dispose, getSignal, fetchStatus, getCachedStatusData, executeHandoff, triggerHandoff: executeHandoff, renameConversationWithRetry, openHandoffTarget, resolveLiveHandoffTarget, dismissHandoff };
}
