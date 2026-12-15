import {
  ATTR_MAGA_RUNNING, appendNode, dropAttr, findAll, findOne, hasAttr, nearest, newElement, pageElement, pageElements,
  readAttr, writeAttr, setAttr, ATTR_ARIA_LABEL, ATTR_MAGA_NATIVE_ELAPSED, ATTR_TESTID, SEL_AGENT_RESPONSE,
  SEL_AG_ORBIT_DOTS_AG_ELAPSED_TIMER, SEL_BUTTON_INPUT_CANCEL_BUTTON, SEL_TOOL_GROUP_COLLAPSIBLE_DIV,
  SEL_TOOL_GROUP_ELAPSED,
} from '../core/dom.mjs';
import { h } from '../../studio/shared/dom-kit.mjs';

export function createStreamIndicators({ FEAT, state: rtState, setLeafText }, invalidateCachesForNode, STANDALONE_STEP_TRIGGER_SEL, readStepRowText) {
  let timerIntervalId = null;
  const runningTimers = new WeakMap(), activeTimerEntries = new Map();
  const PAST_LABEL_RE =
    /^(?:Explored|Ran\b|Edited\b|Done\b|Read\b|Searched|Listed|Viewed|Checked|Found\b|Created|Updated|Deleted|Wrote\b|Written|Built\b|Tested|Installed|Fetched|Analyzed|Reviewed|Thought\b|Worked\b|Completed|Finished|Failed|Stopped|Cancelled|Canceled|Rejected|Interrupted|Skipped|已探索|已运行|已编辑|已完成|已读取|已搜索|已查看|已检查|已创建|已更新|已删除|已写入|已构建|已测试|已失败|已取消|已拒绝|已中断|完成了|思考了)/i;
  /* One pane = one composer input box + its conversation. Computed once per sync (panes are few). */
  const INPUT_BOX_SEL = '[id="antigravity.agentSidePanelInputBox"], [data-testid="subagent-tab-composer"]';
  function collectPanes() {
    const panes = [];
    for (const inputBox of pageElements(INPUT_BOX_SEL)) {
      let cur = inputBox.parentElement;
      for (let i = 0; i < 16 && cur; i++, cur = cur.parentElement) {
        if (findOne(cur, '[data-testid="agent-response"], [data-testid="subagent-tab-conversation"]')) {
          if (findAll(cur, INPUT_BOX_SEL).length === 1) {
            const turns = findAll(cur, SEL_AGENT_RESPONSE);
            const lastTurn = turns.length ? turns[turns.length - 1] : null;
            const hasCancel = Boolean(findOne(cur, SEL_BUTTON_INPUT_CANCEL_BUTTON));
            const isGenerating = hasCancel || (lastTurn ? turnHasWorkingHeading(lastTurn) : false);
            panes.push({ root: cur, inputBox, lastTurn, isGenerating });
          }
          break;
        }
      }
    }
    return panes;
  }

  function paneFor(el, panes) { for (const p of panes) if (p.root.contains(el)) return p; return null; }

  const AGENT_WORKING_H6_RE = /^(?:Agent\s+working|Agent\s*正在执行|Agent\s*正在工作|正在工作)$/i;
  function turnHasWorkingHeading(lastTurn) {
    if (!lastTurn) return false;
    const h6 = findOne(lastTurn, ':scope > h6.sr-only, :scope > h6');
    if (!h6) return false;
    const origMap = window.__ag_orig_text_map;
    const raw =
      (origMap && h6.firstChild && origMap.get(h6.firstChild) && origMap.get(h6.firstChild).origRaw) || h6.textContent || '';
    return AGENT_WORKING_H6_RE.test(raw.trim());
  }

  function isActivelyRunningRow(el, isLastCandidate, turnGenerating) {
    if (!turnGenerating || !isLastCandidate) return false;
    if (readAttr(el, ATTR_TESTID) === 'ephemeral-tool-status') return true;
    const span = findOne(el, ':scope > span[title], :scope > span[data-ag-orig-title]');
    const raw =
      (span && (readAttr(span, 'data-ag-orig-title') || readAttr(span, 'title'))) || readAttr(el, 'data-ag-orig-aria-label') ||
      readAttr(el, ATTR_ARIA_LABEL) ||
      readStepRowText(el);
    return !PAST_LABEL_RE.test(raw.trim());
  }

  function syncRunningToolIndicators(panesArg) {
    if (rtState.disposed) return;
    const candidates = FEAT.runningTimer
      ? Array.from(
          pageElements(
            `button[data-testid="tool-group-collapsible"], [data-testid="ephemeral-tool-status"], ${STANDALONE_STEP_TRIGGER_SEL}`
          )
        ).filter((el) => !nearest(el, SEL_TOOL_GROUP_COLLAPSIBLE_DIV))
      : [];
    const panes = panesArg || collectPanes();
    const globalGenerating =
      panes.some((p) => p.isGenerating) || (panes.length === 0 && Boolean(pageElement(SEL_BUTTON_INPUT_CANCEL_BUTTON)));

    /* "last row" and "generating" are evaluated per pane, so a busy pane never lights up another one */
    const lastInPane = new Map(), paneOfEl = new Map();
    for (const el of candidates) {
      const pane = paneFor(el, panes);
      paneOfEl.set(el, pane);
      lastInPane.set(pane, el);
    }
    const paneGenerating = (pane) => (pane ? Boolean(pane.isGenerating) : panes.length === 0 && globalGenerating);
    let activeCount = 0;
    const now = Date.now();
    for (const el of candidates) {
      const pane = paneOfEl.get(el);
      const isRunning = isActivelyRunningRow(el, lastInPane.get(pane) === el, paneGenerating(pane));
      const hasNativeElapsed = Boolean(findOne(el, SEL_TOOL_GROUP_ELAPSED));
      setAttr(el, ATTR_MAGA_NATIVE_ELAPSED, hasNativeElapsed ? '1' : null);
      let orbit = findOne(el, ':scope > .ag-orbit-dots'), timerEl = findOne(el, ':scope > .ag-elapsed-timer');
      if (isRunning) {
        if (readAttr(el, ATTR_MAGA_RUNNING) !== '1') { writeAttr(el, ATTR_MAGA_RUNNING, '1'); invalidateCachesForNode(el); }
        activeCount += 1;
        let startTs = runningTimers.get(el);
        if (!startTs) { startTs = now; runningTimers.set(el, startTs); }
        if (!orbit) {
          orbit = h('span', { className: 'ag-orbit-dots', 'aria-hidden': 'true' }, h('i'), h('i'));
          el.insertBefore(orbit, el.firstChild);
        }
        if (hasNativeElapsed) { if (timerEl) timerEl.remove(); } else {
          const secs = Math.max(1, Math.floor((now - startTs) / 1000));
          if (!timerEl) {
            timerEl = newElement('span', { className: 'ag-elapsed-timer' });
            const chevron = findOne(el, ':scope > svg');
            const trailingWrap =
              !chevron && el.tagName !== 'BUTTON' && el.lastElementChild && el.lastElementChild.tagName === 'DIV'
                ? el.lastElementChild
                : null;
            if (chevron) { el.insertBefore(timerEl, chevron); } else if (trailingWrap && findOne(trailingWrap, 'svg')) { el.insertBefore(timerEl, trailingWrap); } else { appendNode(el, timerEl); }
          }
          const txt = `${secs}s`;
          setLeafText(timerEl, txt);
          activeTimerEntries.set(el, timerEl);
        }
      } else {
        if (hasAttr(el, ATTR_MAGA_RUNNING)) { dropAttr(el, ATTR_MAGA_RUNNING); invalidateCachesForNode(el); }
        if (orbit) orbit.remove();
        if (timerEl) timerEl.remove();
        runningTimers.delete(el);
        activeTimerEntries.delete(el);
      }
    }
    /* stale indicators on rows that are no longer candidates */
    if (!FEAT.runningTimer) {
      pageElements(SEL_AG_ORBIT_DOTS_AG_ELAPSED_TIMER).forEach((n) => n.remove());
      pageElements('[data-maga-running]').forEach((el) => dropAttr(el, ATTR_MAGA_RUNNING));
      activeTimerEntries.clear();
    } else {
      for (const trackedEl of activeTimerEntries.keys()) {
        if (!trackedEl.isConnected || !runningTimers.has(trackedEl)) { activeTimerEntries.delete(trackedEl); }
      }
    }
    const keepPolling = activeTimerEntries.size > 0;
    if (keepPolling && !timerIntervalId) {
      timerIntervalId = setInterval(() => {
        if (rtState.disposed || document.hidden) return;
        const tickNow = Date.now();
        for (const [trackedEl, tEl] of activeTimerEntries.entries()) {
          const startTs = runningTimers.get(trackedEl);
          if (!trackedEl.isConnected || !tEl.isConnected || !startTs) { activeTimerEntries.delete(trackedEl); continue; }
          const secs = Math.max(1, Math.floor((tickNow - startTs) / 1000));
          setLeafText(tEl, `${secs}s`);
        }
        if (activeTimerEntries.size === 0 && timerIntervalId) { clearInterval(timerIntervalId); timerIntervalId = null; }
      }, 500);
    } else if (!keepPolling && timerIntervalId) { clearInterval(timerIntervalId); timerIntervalId = null; }
  }

  /* Inline code & file-mention pill CJK boundary hygiene:
   * 1. Strips redundant ASCII spaces (`" "`) between boxed pills (`:not(pre) > code`, `bdi.context-scope-mention`)
   *    and adjacent CJK characters / fullwidth punctuation so pills don't push `，。；：（）` away with double gaps.
   * 2. Attaches U+2060 WORD JOINER between atomic inline pills (`inline-flex` file mentions) and adjacent CJK
   *    closing/middle punctuation (`、，。！？；：）》」』】`) or opening brackets (`（《「『【`) so punctuation never wraps to line start.
   * Mutates `Text.nodeValue` only (zero childList mutations, zero React Fiber interference) and restores on `dispose()`. */
  const pillSiblingEdits = new WeakMap(), pillBoundaryState = new WeakMap(), WORD_JOINER = '\u2060';
  const CJK_OR_FULL_PUNCT_END_SPACE_RE = /([\u4e00-\u9fff\u3000-\u303f\uff01-\uff60“‘])([ \t]+)$/;
  const CJK_OR_FULL_PUNCT_LEAD_SPACE_RE = /^([ \t]+)([\u4e00-\u9fff\u3000-\u303f\uff01-\uff60”’])/;
  const CJK_OPEN_PUNCT_END_RE = /[（《「『【〈“‘]$/;
  const CJK_CLOSE_OR_MID_PUNCT_START_RE = /^[、，。！？；：）》」』】〉”’—…]/;

  function syncInlinePillBoundaries() {
    if (rtState.disposed) return;
    const pills = pageElements(
      ':is([data-testid="planner-response-text"], [data-markdown-root], .select-text, .prose) :is(:not(pre) > code, bdi.context-scope-mention)'
    );
    for (const pill of pills) {
      const prev = pill.previousSibling, fol = pill.nextSibling;
      const prevCur = prev && prev.nodeType === 3 ? prev.nodeValue || '' : null;
      const folCur = fol && fol.nodeType === 3 ? fol.nodeValue || '' : null;
      const cached = pillBoundaryState.get(pill);
      if (cached && cached.prev === prev && cached.prevTxt === prevCur && cached.fol === fol && cached.folTxt === folCur) {
        continue;
      }
      if (nearest(pill, '[contenteditable="true"], [data-lexical-editor="true"], pre, ul.contains-task-list')) {
        pillBoundaryState.set(pill, { prev, prevTxt: prevCur, fol, folTxt: folCur });
        continue;
      }
      let nextPrevTxt = prevCur;
      if (prev && prev.nodeType === 3) {
        const cur = prevCur || '';
        const spaceMatch = cur.match(CJK_OR_FULL_PUNCT_END_SPACE_RE);
        let next = spaceMatch ? cur.slice(0, cur.length - spaceMatch[2].length) : cur;
        let addedTrailWj = false;
        if (CJK_OPEN_PUNCT_END_RE.test(next) && !next.endsWith(WORD_JOINER)) { next += WORD_JOINER; addedTrailWj = true; }
        if (next !== cur) {
          const rec = pillSiblingEdits.get(prev) || {};
          if (spaceMatch && !rec.strippedTrailSpace) rec.strippedTrailSpace = spaceMatch[2];
          if (addedTrailWj) rec.addedTrailWj = true;
          pillSiblingEdits.set(prev, rec);
          prev.nodeValue = next;
        }
        nextPrevTxt = next;
      }
      let nextFolTxt = folCur;
      if (fol && fol.nodeType === 3) {
        const cur = folCur || '', hadWj = cur.startsWith(WORD_JOINER), withoutWj = hadWj ? cur.slice(1) : cur;
        const spaceMatch = withoutWj.match(CJK_OR_FULL_PUNCT_LEAD_SPACE_RE);
        let next = spaceMatch ? withoutWj.slice(spaceMatch[1].length) : withoutWj;
        let addedLeadWj = false;
        if (CJK_CLOSE_OR_MID_PUNCT_START_RE.test(next)) { next = WORD_JOINER + next; addedLeadWj = true; }
        if (next !== cur) {
          const rec = pillSiblingEdits.get(fol) || {};
          if (spaceMatch && !rec.strippedLeadSpace) rec.strippedLeadSpace = spaceMatch[1];
          if (addedLeadWj) rec.addedLeadWj = true;
          pillSiblingEdits.set(fol, rec);
          fol.nodeValue = next;
        }
        nextFolTxt = next;
      }
      pillBoundaryState.set(pill, { prev, prevTxt: nextPrevTxt, fol, folTxt: nextFolTxt });
    }
  }

  function restoreInlinePillBoundaries() {
    const pills = pageElements(':not(pre) > code, bdi.context-scope-mention');
    for (const pill of pills) {
      pillBoundaryState.delete(pill);
      for (const node of [pill.previousSibling, pill.nextSibling]) {
        if (!node || node.nodeType !== 3 || !pillSiblingEdits.has(node)) continue;
        const rec = pillSiblingEdits.get(node);
        let val = node.nodeValue || '';
        if (rec.addedLeadWj && val.startsWith(WORD_JOINER)) val = val.slice(1);
        if (rec.strippedLeadSpace && !val.startsWith(rec.strippedLeadSpace)) val = rec.strippedLeadSpace + val;
        if (rec.addedTrailWj && val.endsWith(WORD_JOINER)) val = val.slice(0, -1);
        if (rec.strippedTrailSpace && !val.endsWith(rec.strippedTrailSpace)) val = val + rec.strippedTrailSpace;
        node.nodeValue = val;
        pillSiblingEdits.delete(node);
      }
    }
  }

  function stopTimers() {
    if (timerIntervalId) { clearInterval(timerIntervalId); timerIntervalId = null; }
    activeTimerEntries.clear();
  }
  return { collectPanes, turnHasWorkingHeading, syncRunningToolIndicators, syncInlinePillBoundaries,
    restoreInlinePillBoundaries, stopTimers };
}
