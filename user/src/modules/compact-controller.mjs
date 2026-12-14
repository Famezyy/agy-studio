/**
 * Conversation /compact state detection, visual sync, draft-safe submission & poll lifecycle.
 * Extracted from metrics-quota.mjs to keep user/src modules well under the 2,000-line invariant.
 */
import { messageChunk, scopeItem } from '../core/runtime-ctx.mjs';
import {
  asText, isArray, isCallable, isFiniteNumber, isNumeric, isString, trimText,
} from '../../../studio/core/env.mjs';
import { findOne, nearest, pageElement, pageElements, reactFiberKey, readAttr, ATTR_CASCADE_ID, ATTR_TESTID, SEL_BUTTON_INPUT_CANCEL_BUTTON, SEL_CONVERSATION_ROW_SIDEBAR_SELECTED_TRUE, SEL_CONVERSATION_VIEW, SEL_ID_ANTIGRAVITY_AGENT_SIDE_PANEL_INPUT_BOX, SEL_LEXICAL_EDITOR_TRUE, SEL_USER_MESSAGE_CONTENT } from '../../../studio/core/dom.mjs';
export function createCompactController(rt, deps = {}) {
  const { FEAT, state: rtState } = rt;
  const composerHasExistingDraft = (...args) => rt.inlineUndo?.composerHasExistingDraft?.(...args) ?? false;
  const setComposerText = (...args) => rt.inlineUndo?.setComposerText?.(...args);
  const renderOverviewPanel = (...args) => rt.overviewPanel?.renderOverviewPanel?.(...args);
  const fmtCompactTokens = deps.fmtCompactTokens || ((n) => asText(n));
  const onRingVisuals = deps.onRingVisuals || (() => {});
  const onPopoverBody = deps.onPopoverBody || (() => {});

  let compactedStaleSigByCid = new Map();
  let compactedMetaByCid = new Map();
  let lastObservedCompactKey = '';
  let compactPollTimerId = null;

  function getActiveCascadeId() {
    const m = (window.location.pathname || '').match(/\/c\/([0-9a-f-]+)/i);
    if (m) return m[1];
    if (window.__ag_watched_cascade_id) return String(window.__ag_watched_cascade_id);
    const sel = pageElement(SEL_CONVERSATION_ROW_SIDEBAR_SELECTED_TRUE);
    return (sel && readAttr(sel, ATTR_CASCADE_ID)) || '';
  }

  function getActiveInputBox(anchorEl) {
    if (anchorEl && anchorEl.closest) {
      const own = nearest(anchorEl, SEL_ID_ANTIGRAVITY_AGENT_SIDE_PANEL_INPUT_BOX);
      if (own) return own;
      const view = nearest(anchorEl, SEL_CONVERSATION_VIEW);
      if (view) {
        const inView = findOne(view, SEL_ID_ANTIGRAVITY_AGENT_SIDE_PANEL_INPUT_BOX);
        if (inView) return inView;
      }
    }
    const boxes = pageElements(SEL_ID_ANTIGRAVITY_AGENT_SIDE_PANEL_INPUT_BOX);
    if (boxes.length <= 1) return boxes[0] || null;
    const ae = document.activeElement;
    if (ae && ae.closest) {
      const aeView = nearest(ae, SEL_CONVERSATION_VIEW);
      if (aeView) {
        const aeBox = findOne(aeView, SEL_ID_ANTIGRAVITY_AGENT_SIDE_PANEL_INPUT_BOX);
        if (aeBox) return aeBox;
      }
    }
    const cid = getActiveCascadeId();
    if (cid) {
      for (const b of boxes) {
        const v = b.closest && nearest(b, SEL_CONVERSATION_VIEW);
        if (v && readAttr(v, ATTR_CASCADE_ID) === cid) return b;
      }
    }
    return boxes[0] || null;
  }

  function discoverAgentInputProps(anchorEl) {
    const inputBox = getActiveInputBox(anchorEl);
    if (!inputBox) return null;
    const fk = reactFiberKey(inputBox);
    let f = fk ? inputBox[fk] : null;
    for (let i = 0; i < 45 && f; i++, f = f.return) {
      const pr = f.memoizedProps;
      if (isCallable(pr?.handleSubmit)) return pr;
    }
    return null;
  }

  function discoverComposerContextFromInputBox(anchorEl) {
    const inputBox = getActiveInputBox(anchorEl);
    if (!inputBox) return null;
    const fk = reactFiberKey(inputBox);
    let f = fk ? inputBox[fk] : null;
    for (let i = 0; i < 45 && f; i++, f = f.return) {
      const pr = f.memoizedProps;
      if (pr?.value?.inputBoxRef) return pr.value;
      let dep = f.dependencies ? f.dependencies.firstContext : null;
      while (dep) {
        const v = dep.memoizedValue;
        if (v && typeof v === 'object' && v.inputBoxRef) return v;
        dep = dep.next;
      }
    }
    return null;
  }

  function isPaneCurrentlyRunning(agentPropsArg) {
    const pr = agentPropsArg !== undefined ? agentPropsArg : discoverAgentInputProps();
    if (pr && typeof pr.isRunning === 'boolean') return pr.isRunning;
    return Boolean(pageElement(SEL_BUTTON_INPUT_CANCEL_BUTTON));
  }

  function isCompactUserStepObj(s) {
    if (!s || (s.type !== 14 && (!s.step || s.step.case !== 'userInput'))) return false;
    const val = s.step && s.step.value;
    if (!val) return false;
    if (/^\s*\/compact\b/i.test(asText(val.userResponse))) return true;
    if (isArray(val.items)) {
      return val.items.some(
        (it) =>
          it && it.chunk && it.chunk.case === 'item' && it.chunk.value && it.chunk.value.scopeItem &&
          it.chunk.value.scopeItem.case === 'slashCommand' &&
          it.chunk.value.scopeItem.value &&
          it.chunk.value.scopeItem.value.info &&
          it.chunk.value.scopeItem.value.info.name === 'compact'
      );
    }
    return false;
  }

  function isDomCompactUserStep(stepEl) {
    if (!stepEl) return false;
    if (findOne(stepEl, '[data-uri="slashCommand:compact"]')) return true;
    const contentEl = findOne(stepEl, SEL_USER_MESSAGE_CONTENT);
    const raw = ((contentEl || stepEl).textContent || '').trim();
    return /^\/?compact$/i.test(raw);
  }

  function domTurnHasAssistantContent(turnEl) {
    if (!turnEl) return false;
    return Boolean(
      findOne(turnEl,
        'button[data-testid="worked-for-collapsible"], [data-testid="thinking-collapsible-trigger"], button[data-testid="tool-group-collapsible"], [data-testid="ephemeral-tool-status"], .prose, p, pre, ul, ol'
      )
    );
  }

  function currentCtxStaleSig(curCid) {
    if (!rtState.latestCtxState.hasData) return '';
    if (curCid && rtState.latestCtxState.cascadeId && rtState.latestCtxState.cascadeId !== curCid) { return ''; }
    return `${rtState.latestCtxState.ratioText}|${rtState.latestCtxState.outText}|${rtState.latestCtxState.pct}`;
  }

  function parseTokenLabelToCount(label) {
    const m = trimText(label).match(/^([\d.]+)\s*([kKmM])?$/);
    if (!m) return 0;
    const num = Number(m[1]);
    if (!isFiniteNumber(num) || num <= 0) return 0;
    const unit = (m[2] || '').toLowerCase();
    if (unit === 'm') return Math.round(num * 1000000);
    if (unit === 'k') return Math.round(num * 1000);
    return Math.round(num);
  }

  function extractCheckpointUsage(stepObj) {
    const meta = stepObj && stepObj.metadata;
    const usage =
      (meta && meta.modelUsage) || (isArray(meta?.retryInfos) && meta.retryInfos[0] && meta.retryInfos[0].usage) || null;
    if (!usage) return { preTokens: 0, summaryTokens: 0 };
    const toTok = (v) => {
      const n = typeof v === 'bigint' ? Number(v) : Number(v || 0);
      return isFiniteNumber(n) && n > 0 ? n : 0;
    };
    const preTokens = toTok(usage.inputTokens) + toTok(usage.cacheReadTokens);
    const respTok = toTok(usage.responseOutputTokens);
    const outTok = toTok(usage.outputTokens);
    return { preTokens, summaryTokens: respTok > 0 ? respTok : outTok };
  }

  /* Real-time /compact detector:
   * `daemon.mjs` reads `gen_metadata` (whose last row right after `/compact` is the summarization call itself, e.g. 483k/94%),
   * and `CHECKPOINT` (`step_type = 23`) writes no post-compact `gen_metadata` row until the user sends a new message.
   * Inspecting live `trajectorySlice` (with DOM fallback) lets the ring, popover & tooltip reflect `compacting` / `compacted` immediately. */
  function detectCompactStatus(curCidArg) {
    const curCid = curCidArg !== undefined ? curCidArg : getActiveCascadeId();
    const agentProps = discoverAgentInputProps();
    const running = isPaneCurrentlyRunning(agentProps);
    const cidKey = curCid || '__active__';
    const curSig = currentCtxStaleSig(curCid);

    const viewports = pageElements('[data-testid="autoscroll-viewport"], .overflow-y-auto');
    for (const vp of viewports) {
      const fk = reactFiberKey(vp);
      let f = fk ? vp[fk] : null;
      for (let i = 0; i < 35 && f; i++, f = f.return) {
        const p = f.memoizedProps;
        const slice = p && p.trajectorySlice;
        if (!slice || !isArray(slice.stepsInSlice)) continue;
        if (curCid && slice.conversationId && slice.conversationId !== curCid) continue;

        const arr = slice.stepsInSlice;
        let lastCompactUserIdx = -1;
        let lastCheckpointIdx = -1;
        let lastCheckpointStep = null;
        let lastRegularUserIdx = -1;
        let lastPlannerIdx = -1;

        for (let idx = 0; idx < arr.length; idx++) {
          const s = arr[idx];
          if (!s) continue;
          const sc = s.step?.case || '';
          if (sc === 'checkpoint' || s.type === 23) {
            lastCheckpointIdx = idx;
            lastCheckpointStep = s;
          } else if (sc === 'userInput' || s.type === 14) {
            if (isCompactUserStepObj(s)) lastCompactUserIdx = idx; else lastRegularUserIdx = idx;
          } else if (sc === 'plannerResponse' || s.type === 15) { lastPlannerIdx = idx; }
        }

        const anchorIdx = Math.max(lastCompactUserIdx, lastCheckpointIdx);
        if (anchorIdx >= 0 && lastRegularUserIdx < anchorIdx && lastPlannerIdx < anchorIdx) {
          if (!rtState.manualCompactPending.cascadeId || rtState.manualCompactPending.cascadeId === curCid) {
            rtState.manualCompactPending = { cascadeId: '', startedAt: 0 };
          }
          const cpStatus = lastCheckpointStep?.status;
          const cpFailed = Boolean(
            (lastCheckpointStep?.step?.value?.modelSummarizationFailed) || (isNumeric(cpStatus) && cpStatus > 3)
          );
          if (cpFailed) {
            compactedStaleSigByCid.delete(cidKey);
            compactedMetaByCid.delete(cidKey);
            return 'idle';
          }
          if (running || (isNumeric(cpStatus) && cpStatus > 0 && cpStatus < 3)) {
            if (lastCheckpointStep) {
              const cpUsage = extractCheckpointUsage(lastCheckpointStep);
              if (cpUsage.preTokens > 0 || cpUsage.summaryTokens > 0) { compactedMetaByCid.set(cidKey, cpUsage); }
            }
            return 'compacting';
          }
          if (curSig) compactedStaleSigByCid.set(cidKey, curSig);
          compactedMetaByCid.set(cidKey, extractCheckpointUsage(lastCheckpointStep));
          return 'compacted';
        }

        if (anchorIdx >= 0 && lastRegularUserIdx > anchorIdx) {
          const staleSig = compactedStaleSigByCid.get(cidKey);
          if (staleSig && curSig && staleSig === curSig && running) { return 'compacted'; }
          if (staleSig && curSig && staleSig !== curSig) { compactedStaleSigByCid.delete(cidKey); }
          compactedMetaByCid.delete(cidKey);
        }

        if (
          rtState.manualCompactPending.cascadeId === cidKey &&
          Date.now() - rtState.manualCompactPending.startedAt < 15000
        ) { return 'compacting'; }
        return 'idle';
      }
    }

    /* DOM fallback (covers jsdom unit tests & early mounts before trajectorySlice attaches) */
    const flowNodes = Array.from(pageElements('[data-testid="user-input-step"], [data-testid="agent-response"]'));
    let lastUserFlowIdx = -1;
    for (let i = flowNodes.length - 1; i >= 0; i--) {
      if (readAttr(flowNodes[i], ATTR_TESTID) === 'user-input-step') { lastUserFlowIdx = i; break; }
    }
    if (lastUserFlowIdx >= 0 && isDomCompactUserStep(flowNodes[lastUserFlowIdx])) {
      const hasReplyAfter = flowNodes
        .slice(lastUserFlowIdx + 1)
        .some((el) => readAttr(el, ATTR_TESTID) === 'agent-response' && domTurnHasAssistantContent(el));
      if (!hasReplyAfter) {
        if (!rtState.manualCompactPending.cascadeId || rtState.manualCompactPending.cascadeId === curCid) {
          rtState.manualCompactPending = { cascadeId: '', startedAt: 0 };
        }
        if (running) return 'compacting';
        if (curSig) compactedStaleSigByCid.set(cidKey, curSig);
        return 'compacted';
      }
    }

    const staleSig = compactedStaleSigByCid.get(cidKey);
    if (staleSig && curSig) {
      if (staleSig === curSig && running) return 'compacted';
      if (staleSig !== curSig) { compactedStaleSigByCid.delete(cidKey); compactedMetaByCid.delete(cidKey); }
    }

    if (
      rtState.manualCompactPending.cascadeId === cidKey && Date.now() - rtState.manualCompactPending.startedAt < 15000
    ) { return 'compacting'; }
    return 'idle';
  }

  function extractCompactLabels(ctxState, curCidArg) {
    const curCid = curCidArg !== undefined ? curCidArg : getActiveCascadeId();
    const cidKey = curCid || '__active__';
    const rawRatio = asText(ctxState && ctxState.ratioText);
    const parts = rawRatio.split('/');
    const preUsedFromRatio = (parts[0] || '').trim();
    const limitLabel = (parts[1] || '').trim();
    const limitTokens = parseTokenLabelToCount(limitLabel);
    const cpMeta = compactedMetaByCid.get(cidKey) || null;
    const preUsed = (cpMeta && cpMeta.preTokens > 0 ? fmtCompactTokens(cpMeta.preTokens) : '') || preUsedFromRatio;
    const summaryLabel = cpMeta && cpMeta.summaryTokens > 0 ? fmtCompactTokens(cpMeta.summaryTokens) : '';
    const summaryPct =
      cpMeta && cpMeta.summaryTokens > 0 && limitTokens > 0
        ? Math.max(1, Math.min(100, Math.round((cpMeta.summaryTokens / limitTokens) * 100)))
        : 0;
    return { preUsed, limitLabel, summaryLabel, summaryPct };
  }

  function ensureCompactPollTimer() {
    if (compactPollTimerId || rtState.disposed) return;
    compactPollTimerId = setInterval(() => {
      if (rtState.disposed) {
        clearInterval(compactPollTimerId);
        compactPollTimerId = null;
        return;
      }
      const st = detectCompactStatus();
      syncCompactVisualState(false);
      if (st !== 'compacting' && !rtState.quotaPopoverOpen) {
        clearInterval(compactPollTimerId);
        compactPollTimerId = null;
      }
    }, 500);
    if (isCallable(compactPollTimerId?.unref)) { compactPollTimerId.unref(); }
  }

  function syncCompactVisualState(forceRender) {
    if (rtState.disposed || (!FEAT.contextRing && !FEAT.overviewPanel)) return;
    const curCid = getActiveCascadeId();
    const st = detectCompactStatus(curCid);
    const running = isPaneCurrentlyRunning();
    const { summaryLabel } = extractCompactLabels(rtState.latestCtxState, curCid);
    const key = `${curCid}|${st}|${running ? '1' : '0'}|${summaryLabel}`;
    if (!forceRender && key === lastObservedCompactKey) return;
    lastObservedCompactKey = key;

    if (st === 'compacting') ensureCompactPollTimer();

    if (rt.metrics?.refresh()) return;
    if (FEAT.contextRing) { onRingVisuals(); if (rtState.quotaPopoverOpen) onPopoverBody(); }
    if (FEAT.overviewPanel) renderOverviewPanel(false);
  }

  function hasLiveComposerDraft(boxArg) {
    const compCtx = discoverComposerContextFromInputBox(boxArg);
    if (compCtx && composerHasExistingDraft(compCtx)) return true;
    const box = boxArg || getActiveInputBox();
    const ed = box && findOne(box, SEL_LEXICAL_EDITOR_TRUE);
    if (ed) {
      const txt = (ed.textContent || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
      if (txt.length > 0) return true;
    }
    return false;
  }

  async function triggerConversationCompact(opts = {}) {
    if (rtState.disposed) return false;
    const expectedCid = opts && isString(opts.expectedCid) ? opts.expectedCid.trim() : '';
    const requireEmptyDraft = Boolean(opts && opts.requireEmptyDraft);
    const curCid = getActiveCascadeId();
    if (expectedCid && curCid !== expectedCid) return false;

    const cidKey = curCid || '__active__';
    const curStatus = detectCompactStatus(curCid);
    if (curStatus === 'compacting' || curStatus === 'compacted') return false;

    const box = getActiveInputBox();
    const agentProps = discoverAgentInputProps(box);
    if (expectedCid && agentProps && agentProps.cascadeId && agentProps.cascadeId !== expectedCid) { return false; }
    if (isPaneCurrentlyRunning(agentProps)) return false;
    if (requireEmptyDraft && hasLiveComposerDraft(box)) return false;

    try {
      if (isCallable(agentProps?.handleSubmit)) {
        const hasSlashList = isArray(agentProps.slashCommandItems);
        const slashItems = hasSlashList ? agentProps.slashCommandItems : [];
        const compactDef = slashItems.find((x) => x && (x.title === 'compact' || (x.info && x.info.name === 'compact')));
        if (!compactDef || !compactDef.info) {
          /* Never fabricate a hard-coded SlashCommandInfo proto if official /compact definition is absent */
          return false;
        }
        /* Synchronous final guard right before handleSubmit so a draft typed concurrently is never wiped */
        if (expectedCid && getActiveCascadeId() !== expectedCid) return false;
        if (isPaneCurrentlyRunning(agentProps)) return false;
        if (requireEmptyDraft && hasLiveComposerDraft(box)) return false;

        rtState.manualCompactPending = { cascadeId: cidKey, startedAt: Date.now() };
        syncCompactVisualState(true);
        ensureCompactPollTimer();

        const slashInfo = compactDef.info;
        const submitItems = [
          messageChunk('item', scopeItem('slashCommand', {
            $typeName: 'exa.codeium_common_pb.SlashCommandScopeItem',
            argumentValues: {},
            info: slashInfo
          })),
          messageChunk('text', ' ')
        ];
        await agentProps.handleSubmit(submitItems, [], () => {});
        syncCompactVisualState(true);
        return true;
      }

      const compCtx = discoverComposerContextFromInputBox(box);
      const ref = compCtx?.inputBoxRef?.current;
      if (compCtx && isCallable(ref?.submit) && !hasLiveComposerDraft(box)) {
        if (expectedCid && getActiveCascadeId() !== expectedCid) return false;
        rtState.manualCompactPending = { cascadeId: cidKey, startedAt: Date.now() };
        syncCompactVisualState(true);
        ensureCompactPollTimer();
        setComposerText(compCtx, '/compact ');
        ref.submit();
        syncCompactVisualState(true);
        return true;
      }
    } catch {}

    rtState.manualCompactPending = { cascadeId: '', startedAt: 0 };
    syncCompactVisualState(true);
    return false;
  }

  function dispose() {
    if (compactPollTimerId) { clearInterval(compactPollTimerId); compactPollTimerId = null; }
    compactedMetaByCid.clear();
    compactedStaleSigByCid.clear();
  }

  return {
    getActiveCascadeId, hasLiveComposerDraft, getActiveInputBox, discoverAgentInputProps, isPaneCurrentlyRunning,
    detectCompactStatus, extractCompactLabels, syncCompactVisualState, triggerConversationCompact, dispose,
  };
}
