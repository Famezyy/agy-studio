/**
 * Conversation step stream unfold, 190ms collapse ghost, live orbiting running timer,
 * CJK inline-pill boundary hygiene, long code block folding & sticky headers, and custom DOM flags.
 */
import {
  asText, hasDocument, hasWindow, isArray, isCallable, isNumeric, isString, trimText,
} from '../../../studio/core/env.mjs';
import { appendNode, bindEvent, dropAttr, findAll, findOne, hasAttr, nearest, newElement, pageElement, pageElements, reactFiberKey, readAttr, rectOf, unbindEvent, writeAttr, setAttr, ATTR_AGY_MOTION, ATTR_AGY_SUB_ACTIVE, ATTR_AG_INLINE_STREAM, ATTR_ARIA_EXPANDED, ATTR_ARIA_HIDDEN, ATTR_ARIA_LABEL, ATTR_MAGA_EDITOR_WRAP, ATTR_MAGA_HAS_BROWSER_HOLE, ATTR_MAGA_HAS_TOOLS, ATTR_MAGA_NATIVE_ELAPSED, ATTR_MAGA_OWN, ATTR_MAGA_Q_ICON, ATTR_TESTID, SEL_AGENT_RESPONSE, SEL_AG_ORBIT_DOTS_AG_ELAPSED_TIMER, SEL_BUTTON_INPUT_CANCEL_BUTTON, SEL_BUTTON_STEP_PLAN_CHIP, SEL_MAIN_CONTENT_BODY_SIDE_PANEL_BODY, SEL_STEP_ROWS_TRUE, SEL_SUBAGENT_TAB_CONVERSATION, SEL_SYSTEM_MESSAGE_ROW, SEL_THINKING_COLLAPSIBLE_TRIGGER_DIV, SEL_TOOL_GROUP_COLLAPSIBLE_DIV, SEL_TOOL_GROUP_ELAPSED, UI_AG_COLLAPSE_GHOST } from '../../../studio/core/dom.mjs';
import { h } from '../../../studio/shared/dom-kit.mjs';
import { createEosLeakQuarantine } from './eos-leak-quarantine.mjs';
import { createCodeFoldController } from './step-stream-code-fold.mjs';

const ATTR_AG_HAS_PLAN_CHIP = 'data-ag-has-plan-chip';
const ATTR_AG_HAS_SUMMARY = 'data-ag-has-summary';
const ATTR_AG_INLINE_KIND = 'data-ag-inline-kind';
const ATTR_AG_INLINE_WORKED = 'data-ag-inline-worked';
const ATTR_MAGA_RUNNING = 'data-maga-running';
const ATTR_MAGA_USER_COLLAPSED = 'data-maga-user-collapsed';
const SEL_BUTTON_TOOL_GROUP_COLLAPSIBLE = 'button[data-testid="tool-group-collapsible"]';
const SEL_BUTTON_TOOL_GROUP_COLLAPSIBLE_ARIA_EXPANDED_TRUE = 'button[data-testid="tool-group-collapsible"][aria-expanded="true"]';
const SEL_BUTTON_WORKED_FOR_COLLAPSIBLE = 'button[data-testid="worked-for-collapsible"]';
const SEL_EPHEMERAL_TOOL_STATUS_AG_ORBIT_DOTS_MAGA_RUNNING_1 = '[data-testid="ephemeral-tool-status"], .ag-orbit-dots, [data-maga-running="1"]';
const SEL_ROLE_COMBOBOX_ARIA_HASPOPUP = '[role="combobox"], [aria-haspopup]';
const SEL_SCOPE_AG_COLLAPSE_GHOST = ':scope > .ag-collapse-ghost';
const SEL_STEP_ROWS_TRUE_STEP_INDEX = '[data-step-rows="true"] > [data-step-index]';
const UI_AG_WORKED_INLINE_SUMMARY = 'ag-worked-inline-summary';


export function createStepStreamModule(rt) {
  const { FEAT, L, frame, state: rtState, setLeafText, syncAttrTargetSet } = rt;

  const userToggled = new WeakSet();
  const autoExpandBurst = new WeakMap();
  const workedKind = new WeakMap();
  const workedSummary = new WeakMap();
  const pendingProbes = new WeakSet();
  const openSnapshots = new WeakMap();
  const runningTimers = new WeakMap();
  const activeTimerEntries = new Map();
  const userToolGroupPref = new WeakMap();
  const autoCollapseToolBurst = new WeakMap();
  const programmaticToolCollapse = new WeakSet();
  const autoCollapsedToolGroups = new WeakSet();
  const autoCollapsedToolGroupRefs = new Set();
  const seenRunningToolGroups = new WeakSet();
  let stepRowCache = new WeakMap();
  let hasToolsRowCache = new WeakMap();
  let settledTurnActionCache = new WeakMap();
  let settledWorkedCache = new WeakMap();
  let lastStepTriggers = new Set();
  let timerIntervalId = null;

  const codeFold = createCodeFoldController({ FEAT, L, hasDomInvalidator: () => Boolean(rtState.hasDomInvalidator) });

  function invalidateCachesForNode(node) {
    const el = node && node.nodeType === 1 ? node : node && node.parentElement;
    if (!el || !el.closest) return;
    const stepEl = nearest(el, SEL_STEP_ROWS_TRUE_STEP_INDEX);
    if (stepEl) stepRowCache.delete(stepEl);
    const stepRows = nearest(el, SEL_STEP_ROWS_TRUE);
    if (stepRows) hasToolsRowCache.delete(stepRows);
    const turn = nearest(el, SEL_AGENT_RESPONSE);
    if (turn) settledTurnActionCache.delete(turn);
    const workedWrap = nearest(el, '[data-ag-inline-stream="true"]');
    const workedBtn =
      (workedWrap && findOne(workedWrap, SEL_BUTTON_WORKED_FOR_COLLAPSIBLE)) ||
      nearest(el, SEL_BUTTON_WORKED_FOR_COLLAPSIBLE);
    if (workedBtn) settledWorkedCache.delete(workedBtn);
    codeFold.invalidateCodeBlock(el);
    eosLeakQuarantine?.invalidateNode?.(el);
  }

  function resolveScopeBucket(el, panes) {
    const vp = el && el.closest
      ? nearest(el, '[data-testid="autoscroll-viewport"], [data-testid="conversation-view"], [data-testid="subagent-tab-conversation"]')
      : null;
    if (vp) return vp;
    if (panes) {
      for (let i = 0; i < panes.length; i += 1) {
        if (panes[i].root && panes[i].root.contains(el)) return panes[i].root;
      }
    }
    return document;
  }

  function buildPerPaneTailSet(nodes, panes, tailCount = 2) {
    const tail = new Set();
    const byScope = new Map();
    for (let i = 0; i < nodes.length; i += 1) {
      const n = nodes[i];
      const scope = resolveScopeBucket(n, panes);
      let list = byScope.get(scope);
      if (!list) { list = []; byScope.set(scope, list); }
      list.push(n);
    }
    for (const list of byScope.values()) {
      for (let i = Math.max(0, list.length - tailCount); i < list.length; i += 1) { tail.add(list[i]); }
    }
    return tail;
  }

  function turnHasActiveFiberStep(turn) {
    if (!turn || !turn.querySelectorAll) return false;
    for (const tg of findAll(turn, SEL_BUTTON_TOOL_GROUP_COLLAPSIBLE)) {
      if (toolGroupHasActiveRunningStep(tg)) return true;
    }
    for (const wb of findAll(turn, SEL_BUTTON_WORKED_FOR_COLLAPSIBLE)) {
      if (findWorkedCollapsibleFiberActive(wb)) return true;
    }
    return false;
  }

  function featureEnabled(attr, pref) {
    if (hasDocument() && readAttr(document.documentElement, attr) === '0') return false;
    try { return !hasWindow() || window.__agyStudioPrefs?.get?.()?.[pref] !== false; }
    catch { return true; }
  }
  const isCollapseToolDetailsEnabled = () => featureEnabled('data-agy-collapse-tool-details', 'collapseToolDetails');
  const isQuarantineEosLeaksEnabled = () => featureEnabled('data-agy-quarantine-eos-leaks', 'quarantineEosLeaks');

  const eosLeakQuarantine = createEosLeakQuarantine({
    isEnabled: isQuarantineEosLeaksEnabled,
    L,
    hasDomInvalidator: () => Boolean(rtState.hasDomInvalidator),
  });

  function findToolGroupFiberSteps(btn) {
    if (!btn) return null;
    try {
      const fk = reactFiberKey(btn);
      let f = fk ? btn[fk] : null;
      for (let i = 0; i < 8 && f; i += 1, f = f.return) {
        const steps = f.memoizedProps?.steps;
        if (isArray(steps)) return steps;
      }
    } catch {}
    return null;
  }

  const ACTIVE_STEP_STATUS_STR = new Set([
    'PENDING', 'RUNNING', 'GENERATING', 'QUEUED', 'CORTEX_STEP_STATUS_PENDING', 'CORTEX_STEP_STATUS_RUNNING',
    'CORTEX_STEP_STATUS_GENERATING', 'CORTEX_STEP_STATUS_QUEUED',
  ]);

  function toolGroupHasActiveRunningStep(btn) {
    const steps = findToolGroupFiberSteps(btn);
    if (steps) {
      for (const s of steps) {
        if (!s) continue;
        const st = s.status;
        if (st === 1 || st === 2 || st === 8 || ACTIVE_STEP_STATUS_STR.has(st)) { return true; }
      }
    }
    const panel = btn?.nextElementSibling;
    if (panel && (!panel.classList || !panel.classList.contains(UI_AG_COLLAPSE_GHOST)) && panel.querySelector) {
      if (findOne(panel, SEL_EPHEMERAL_TOOL_STATUS_AG_ORBIT_DOTS_MAGA_RUNNING_1)) {
        return true;
      }
    }
    return false;
  }

  function toolGroupHasWaitingStep(btn) {
    if (!btn) return false;
    const steps = findToolGroupFiberSteps(btn);
    const foundFiberSteps = Boolean(steps);
    if (steps) {
      for (const s of steps) {
        if (!s) continue;
        const st = s.status;
        if (
          st === 9 || st === 'WAITING' || st === 'CORTEX_STEP_STATUS_WAITING' ||
          (Boolean(s.requestedInteraction) && (st == null || st === 1 || st === 2 || st === 8))
        ) { return true; }
      }
    }
    const panel = btn.nextElementSibling;
    if (panel && (!panel.classList || !panel.classList.contains(UI_AG_COLLAPSE_GHOST)) && panel.querySelector) {
      if (
        findOne(panel,
          'button[data-testid*="accept"], button[data-testid*="allow"], button[data-testid*="approve"], button[data-testid*="reject"], button[data-testid*="deny"], button[data-testid*="confirm"], button[data-testid*="submit"], [role="radiogroup"]'
        )
      ) { return true; }
      if (!foundFiberSteps && findOne(panel, 'textarea, input:not([type="hidden"]):not([type="checkbox"])')) {
        return true;
      }
    }
    return false;
  }

  function isToolGroupManuallyCollapsed(btn) {
    return userToolGroupPref.get(btn) === 'closed' || readAttr(btn, ATTR_MAGA_USER_COLLAPSED) === '1';
  }

  function tryAutoCollapseToolGroup(btn) {
    if (rtState.disposed || !isCollapseToolDetailsEnabled() || !btn || !btn.isConnected) return false;
    if (readAttr(btn, ATTR_ARIA_EXPANDED) !== 'true') return false;
    if (userToolGroupPref.get(btn) === 'open') return false;
    if (toolGroupHasWaitingStep(btn)) return false;
    if (toolGroupHasActiveRunningStep(btn)) { seenRunningToolGroups.add(btn); return false; }
    if (seenRunningToolGroups.has(btn)) { seenRunningToolGroups.delete(btn); }
    const now = Date.now();
    const prev = autoCollapseToolBurst.get(btn);
    const count = prev && now - prev.lastTs < 1500 ? prev.count : 0;
    if (count >= 6) return false;
    autoCollapseToolBurst.set(btn, { count: count + 1, lastTs: now });
    openSnapshots.delete(btn);
    programmaticToolCollapse.add(btn);
    autoCollapsedToolGroups.add(btn);
    autoCollapsedToolGroupRefs.add(btn);
    btn.click();
    return true;
  }

  function reconcileToolGroupButtons(root = document) {
    if (rtState.disposed || !isCollapseToolDetailsEnabled() || !root) return;
    if (root.matches && root.matches(SEL_BUTTON_TOOL_GROUP_COLLAPSIBLE)) {
      const exp = readAttr(root, ATTR_ARIA_EXPANDED);
      if (exp === 'true') { tryAutoCollapseToolGroup(root); } else if (
        exp === 'false' && autoCollapsedToolGroups.has(root) && !isToolGroupManuallyCollapsed(root) &&
        toolGroupHasWaitingStep(root)
      ) {
        autoCollapsedToolGroups.delete(root);
        autoCollapsedToolGroupRefs.delete(root);
        root.click();
      }
    }
    if (!root.querySelectorAll) return;
    const openBtns = findAll(root, SEL_BUTTON_TOOL_GROUP_COLLAPSIBLE_ARIA_EXPANDED_TRUE);
    for (const btn of openBtns) { tryAutoCollapseToolGroup(btn); }
    for (const btn of Array.from(autoCollapsedToolGroupRefs)) {
      if (!btn || !btn.isConnected) { autoCollapsedToolGroupRefs.delete(btn); continue; }
      if (root !== document && isCallable(root.contains) && !root.contains(btn)) continue;
      if (readAttr(btn, ATTR_ARIA_EXPANDED) !== 'false') { autoCollapsedToolGroupRefs.delete(btn); continue; }
      if (autoCollapsedToolGroups.has(btn) && !isToolGroupManuallyCollapsed(btn) && toolGroupHasWaitingStep(btn)) {
        autoCollapsedToolGroups.delete(btn);
        autoCollapsedToolGroupRefs.delete(btn);
        btn.click();
      }
    }
  }

  function resolveWorkedStreamHost(btn) {
    if (!btn || !btn.parentElement) return null;
    const p = btn.parentElement;
    if (p.nextElementSibling && !p.classList.contains('flex')) return p;
    if (p.parentElement && p.parentElement.tagName === 'DIV' && p.nextElementSibling) { return p.parentElement; }
    return p;
  }

  function resolveWorkedPanel(btn) {
    if (!btn || !btn.parentElement) return null;
    const p = btn.parentElement;
    return p.classList.contains('flex') ? p.nextElementSibling : btn.nextElementSibling;
  }

  const STANDALONE_STEP_TRIGGER_SEL =
    '[data-step-rows="true"] > [data-step-index] > div > div > div[role="button"][aria-expanded], [data-maga-step-trigger="1"]';

  function readStepRowText(el) {
    if (!el) return '';
    if (el.getAttribute && readAttr(el, 'role') === 'button') {
      const titleRoot = findOne(el, ':scope > div:first-of-type') || el;
      const chunks = [];
      const walk = (node) => {
        if (!node) return;
        if (node.nodeType === 3) {
          const t = (node.nodeValue || '').replace(/\s+/g, ' ').trim();
          if (t) chunks.push(t);
          return;
        }
        if (node.nodeType === 1 && asText(node.tagName).toLowerCase() !== 'svg') {
          for (let ch = node.firstChild; ch; ch = ch.nextSibling) walk(ch);
        }
      };
      walk(titleRoot);
      const joined = chunks.join(' ').replace(/\s+/g, ' ').trim();
      if (joined) return joined;
    }
    return (el.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function panelHasIntermediateProse(panel) {
    if (!panel || !panel.querySelectorAll) return false;
    const nodes = findAll(panel,
      '[data-testid="planner-response-text"], [data-markdown-root], .select-text, .prose, .markdown'
    );
    for (const el of nodes) {
      if (!(el.textContent || '').trim()) continue;
      const btnAncestor = nearest(el, 'button, [role="button"]');
      if (btnAncestor && panel.contains(btnAncestor)) continue;
      const sys = nearest(el, SEL_SYSTEM_MESSAGE_ROW);
      if (sys && panel.contains(sys)) continue;
      const thinkPanel = nearest(el, SEL_THINKING_COLLAPSIBLE_TRIGGER_DIV);
      if (thinkPanel && panel.contains(thinkPanel)) continue;
      const toolPanel = nearest(el, SEL_TOOL_GROUP_COLLAPSIBLE_DIV);
      if (toolPanel && panel.contains(toolPanel)) continue;
      const stepPanel = nearest(el,
        '[data-maga-step-trigger="1"] + div, [data-step-rows="true"] > [data-step-index] > div > div > div[role="button"][aria-expanded] + div'
      );
      if (stepPanel && panel.contains(stepPanel)) continue;
      return true;
    }
    return false;
  }

  function extractWorkedToolsSummary(panel) {
    if (!panel || !panel.querySelectorAll) return '';
    let els = Array.from(
      findAll(panel, `[data-testid="tool-group-collapsible"], ${STANDALONE_STEP_TRIGGER_SEL}`)
    ).filter((el) => {
      const toolPanel = nearest(el, SEL_TOOL_GROUP_COLLAPSIBLE_DIV);
      return !(toolPanel && panel.contains(toolPanel));
    });
    if (!els.length) { els = Array.from(findAll(panel, '[data-testid="system-message-row"] button')); }
    const seen = new Set();
    const parts = [];
    for (const el of els) {
      let txt = readStepRowText(el);
      txt = txt.replace(/\s*\d+[ms](?:\s+\d+s)?$/, '').trim();
      if (!txt || seen.has(txt)) continue;
      seen.add(txt);
      parts.push(txt);
    }
    if (!parts.length) return '';
    const joined = parts.join(' · ');
    return joined.length > 46 ? `${joined.slice(0, 45).trimEnd()}…` : joined;
  }

  function applyWorkedInlineSummary(btn, summaryText) {
    if (!btn) return;
    let span = findOne(btn, ':scope > .ag-worked-inline-summary');
    const clean = trimText(summaryText);
    if (!clean) {
      if (hasAttr(btn, ATTR_AG_HAS_SUMMARY)) dropAttr(btn, ATTR_AG_HAS_SUMMARY);
      if (span) span.remove();
      return;
    }
    const nativeSpan = Array.from(btn.children || []).find(
      (ch) => ch.tagName === 'SPAN' && !ch.classList.contains(UI_AG_WORKED_INLINE_SUMMARY)
    );
    const nativeText = nativeSpan
      ? nativeSpan.textContent || ''
      : Array.from(btn.childNodes || [])
          .filter((n) => n !== span && !(n.classList && n.classList.contains(UI_AG_WORKED_INLINE_SUMMARY)))
          .map((n) => n.textContent || '')
          .join(' ');
    const durMatch = nativeText.match(/\b(\d+[hms](?:\s+\d+s)?)\b/);
    const duration = durMatch ? durMatch[1] : '';
    const finalSummary = duration ? `${clean} · ${duration}` : clean;
    if (readAttr(btn, ATTR_AG_HAS_SUMMARY) !== '1') { writeAttr(btn, ATTR_AG_HAS_SUMMARY, '1'); }
    if (!span) {
      span = newElement('span');
      span.className = UI_AG_WORKED_INLINE_SUMMARY;
      if (isCallable(rt.markOwn)) rt.markOwn(span); else writeAttr(span, ATTR_MAGA_OWN, '1');
      const chevron = findOne(btn, ':scope > svg:last-of-type');
      if (chevron) btn.insertBefore(span, chevron); else appendNode(btn, span);
    }
    setLeafText(span, finalSummary);
  }

  function findWorkedCollapsibleFiberActive(btn) {
    if (!btn) return false;
    try {
      const fk = reactFiberKey(btn);
      let f = fk ? btn[fk] : null;
      for (let i = 0; i < 6 && f; i += 1, f = f.return) {
        const p = f.memoizedProps;
        if (p && (p.isActive === true || p.triggerVisible === false)) return true;
      }
    } catch {}
    return false;
  }

  function isWorkedTurnActive(btn, panel, panesArg) {
    if (btn && (btn.classList?.contains?.('hidden') || findWorkedCollapsibleFiberActive(btn))) { return true; }
    if (panel && panel.querySelector && findOne(panel, SEL_EPHEMERAL_TOOL_STATUS_AG_ORBIT_DOTS_MAGA_RUNNING_1)) {
      return true;
    }
    const subConv = btn && btn.closest ? nearest(btn, SEL_SUBAGENT_TAB_CONVERSATION) : null;
    if (subConv && readAttr(subConv, ATTR_AGY_SUB_ACTIVE) === '1') {
      const subWorked = findAll(subConv, SEL_BUTTON_WORKED_FOR_COLLAPSIBLE);
      if (subWorked.length > 0 && subWorked[subWorked.length - 1] === btn) { return true; }
    }
    const resp = btn && btn.closest ? nearest(btn, SEL_AGENT_RESPONSE) : null;
    if (!resp) return false;
    const panes = panesArg || collectPanes();
    for (const p of panes) {
      if (!p.root.contains(resp)) continue;
      if (p.lastTurn !== resp) return false;
      return Boolean(p.isGenerating);
    }
    return false;
  }

  function tryToggleWorkedBtn(btn) {
    if (rtState.disposed || !FEAT.stepUnfold || !btn || !btn.isConnected) return false;
    const now = Date.now();
    const prev = autoExpandBurst.get(btn);
    const count = prev && now - prev.lastTs < 1500 ? prev.count : 0;
    if (count >= 6) return false;
    autoExpandBurst.set(btn, { count: count + 1, lastTs: now });
    btn.click();
    return true;
  }

  function classifyAndReconcileWorkedBtn(btn, panesArg) {
    if (rtState.disposed || !FEAT.stepUnfold || !btn || !btn.isConnected) return;
    if (readAttr(btn, ATTR_ARIA_EXPANDED) !== 'true') return;
    const wrap = resolveWorkedStreamHost(btn);
    const panel = resolveWorkedPanel(btn);
    if (panelHasIntermediateProse(panel)) {
      workedKind.set(btn, 'prose');
      if (wrap && readAttr(wrap, ATTR_AG_INLINE_KIND) !== 'prose') {
        writeAttr(wrap, ATTR_AG_INLINE_KIND, 'prose');
      }
      applyWorkedInlineSummary(btn, '');
      return;
    }
    if (isWorkedTurnActive(btn, panel, panesArg)) {
      workedKind.delete(btn);
      applyWorkedInlineSummary(btn, '');
      if (wrap && hasAttr(wrap, ATTR_AG_INLINE_KIND)) dropAttr(wrap, ATTR_AG_INLINE_KIND);
      return;
    }
    const summary = extractWorkedToolsSummary(panel);
    if (summary) workedSummary.set(btn, summary);
    const finalSummary = workedSummary.get(btn) || '';
    applyWorkedInlineSummary(btn, finalSummary);
    workedKind.set(btn, 'tools');
    if (wrap && readAttr(wrap, ATTR_AG_INLINE_KIND) !== 'tools') { writeAttr(wrap, ATTR_AG_INLINE_KIND, 'tools'); }
    if (!userToggled.has(btn)) { tryToggleWorkedBtn(btn); }
  }

  const PAST_LABEL_RE =
    /^(?:Explored|Ran\b|Edited\b|Done\b|Read\b|Searched|Listed|Viewed|Checked|Found\b|Created|Updated|Deleted|Wrote\b|Written|Built\b|Tested|Installed|Fetched|Analyzed|Reviewed|Thought\b|Worked\b|Completed|Finished|Failed|Stopped|Cancelled|Canceled|Rejected|Interrupted|Skipped|已探索|已运行|已编辑|已完成|已读取|已搜索|已查看|已检查|已创建|已更新|已删除|已写入|已构建|已测试|已失败|已取消|已拒绝|已中断|完成了|思考了)/i;

  const isTrustedClick = isCallable(rt.isTrustedClick) ? rt.isTrustedClick : (e) => Boolean(e && e.isTrusted);
  const onDocClick = (e) => {
    if (!isTrustedClick(e)) return;
    const btn = nearest(e.target, SEL_BUTTON_WORKED_FOR_COLLAPSIBLE);
    if (btn) {
      userToggled.add(btn);
      settledWorkedCache.delete(btn);
      invalidateCachesForNode(btn);
    }
    const toolBtn = nearest(e.target, SEL_BUTTON_TOOL_GROUP_COLLAPSIBLE);
    if (toolBtn) {
      programmaticToolCollapse.delete(toolBtn);
      autoCollapsedToolGroups.delete(toolBtn);
      autoCollapsedToolGroupRefs.delete(toolBtn);
      const nextPref = readAttr(toolBtn, ATTR_ARIA_EXPANDED) === 'true' ? 'closed' : 'open';
      userToolGroupPref.set(toolBtn, nextPref);
      if (nextPref === 'closed') {
        const openPanel = toolBtn.nextElementSibling;
        if (openPanel && !openPanel.classList.contains(UI_AG_COLLAPSE_GHOST)) {
          const rectH = openPanel.getBoundingClientRect ? rectOf(openPanel).height : 0;
          openSnapshots.set(toolBtn, { panel: openPanel, height: Math.ceil(rectH || openPanel.scrollHeight || 0) });
        }
        writeAttr(toolBtn, ATTR_MAGA_USER_COLLAPSED, '1');
      } else { dropAttr(toolBtn, ATTR_MAGA_USER_COLLAPSED); }
      invalidateCachesForNode(toolBtn);
    } else if (e.target && e.target.closest) { invalidateCachesForNode(e.target); }
  };
  bindEvent(document, 'click', onDocClick, true);

  function captureOpenToolPanels() {
    /* Keep a reference to the live panel node (no markup serialization per frame).
       It is cloned only at the moment React collapses it. */
    const openBtns = pageElements(SEL_BUTTON_TOOL_GROUP_COLLAPSIBLE_ARIA_EXPANDED_TRUE);
    for (const btn of openBtns) {
      const panel = btn.nextElementSibling;
      if (!panel || panel.classList.contains(UI_AG_COLLAPSE_GHOST)) continue;
      const snap = openSnapshots.get(btn);
      if (!snap || snap.panel !== panel) openSnapshots.set(btn, { panel });
    }
  }

  function isCollapseMotionOff() {
    if (hasDocument() && readAttr(document.documentElement, ATTR_AGY_MOTION) === 'off') { return true; }
    try { return Boolean(hasWindow() && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches); } catch { return false; }
  }

  function animateCollapseIfNeeded(btn) {
    const snap = openSnapshots.get(btn);
    if (!snap) return;
    openSnapshots.delete(btn);
    if (isCollapseMotionOff()) return;
    if (readAttr(btn, ATTR_ARIA_EXPANDED) !== 'false') return;
    const parent = btn.parentElement;
    if (!parent || findOne(parent, SEL_SCOPE_AG_COLLAPSE_GHOST)) return;
    const src = snap.panel;
    if (!src || !src.firstChild) return;
    if (isNumeric(snap.height) && snap.height <= 8) return;

    const ghost = newElement('div');
    ghost.className = `${src.className} ag-collapse-ghost`;
    writeAttr(ghost, ATTR_ARIA_HIDDEN, 'true');
    for (const n of Array.from(src.childNodes)) appendNode(ghost, n.cloneNode(true));
    findAll(ghost, '[id]').forEach((el) => dropAttr(el, 'id'));
    ghost.style.maxHeight = `${Math.min(snap.height > 8 ? snap.height : 360, 360)}px`;
    btn.insertAdjacentElement('afterend', ghost);

    let cleaned = false;
    let startRaf = 0;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (startRaf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(startRaf);
      startRaf = 0;
      unbindEvent(ghost, 'transitionend', onEnd);
      if (ghost.parentNode) ghost.remove();
    };
    const onEnd = (ev) => {
      if (ev && ev.target === ghost && (ev.propertyName === 'transform' || ev.propertyName === 'opacity')) cleanup();
    };
    bindEvent(ghost, 'transitionend', onEnd);
    if (typeof requestAnimationFrame === 'function') {
      startRaf = requestAnimationFrame(() => {
        startRaf = 0;
        if (!cleaned && ghost.isConnected) ghost.classList.add('is-collapsing');
      });
    } else { ghost.classList.add('is-collapsing'); }
    setTimeout(cleanup, 220); /* intentionally untracked: must also run after dispose */
  }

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
      (origMap && h6.firstChild && origMap.get(h6.firstChild) && origMap.get(h6.firstChild).origRaw) || h6.textContent ||
      '';
    return AGENT_WORKING_H6_RE.test(raw.trim());
  }

  function paneHasWorkingHeading(root) {
    if (!root || !root.querySelectorAll) return false;
    const turns = findAll(root, SEL_AGENT_RESPONSE);
    if (!turns.length) return false;
    return turnHasWorkingHeading(turns[turns.length - 1]);
  }

  function isActivelyRunningRow(el, isLastCandidate, turnGenerating) {
    if (!turnGenerating || !isLastCandidate) return false;
    if (readAttr(el, ATTR_TESTID) === 'ephemeral-tool-status') return true;
    const span = findOne(el, ':scope > span[title], :scope > span[data-ag-orig-title]');
    const raw =
      (span && (readAttr(span, 'data-ag-orig-title') || readAttr(span, 'title'))) ||
      readAttr(el, 'data-ag-orig-aria-label') ||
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
      panes.some((p) => p.isGenerating) ||
      (panes.length === 0 && Boolean(pageElement(SEL_BUTTON_INPUT_CANCEL_BUTTON)));

    /* "last row" and "generating" are evaluated per pane, so a busy pane never lights up another one */
    const lastInPane = new Map();
    const paneOfEl = new Map();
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
      if (hasNativeElapsed) { setAttr(el, ATTR_MAGA_NATIVE_ELAPSED, '1'); } else if (hasAttr(el, ATTR_MAGA_NATIVE_ELAPSED)) { dropAttr(el, ATTR_MAGA_NATIVE_ELAPSED); }
      let orbit = findOne(el, ':scope > .ag-orbit-dots');
      let timerEl = findOne(el, ':scope > .ag-elapsed-timer');

      if (isRunning) {
        if (readAttr(el, ATTR_MAGA_RUNNING) !== '1') {
          writeAttr(el, ATTR_MAGA_RUNNING, '1');
          invalidateCachesForNode(el);
        }
        activeCount += 1;
        let startTs = runningTimers.get(el);
        if (!startTs) { startTs = now; runningTimers.set(el, startTs); }
        if (!orbit) {
          orbit = h('span', { className: 'ag-orbit-dots', 'aria-hidden': 'true' }, h('i'), h('i'));
          el.insertBefore(orbit, el.firstChild);
        }
        if (hasNativeElapsed) {
          if (timerEl) timerEl.remove();
        } else {
          const secs = Math.max(1, Math.floor((now - startTs) / 1000));
          if (!timerEl) {
            timerEl = newElement('span');
            timerEl.className = 'ag-elapsed-timer';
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
          if (!trackedEl.isConnected || !tEl.isConnected || !startTs) {
            activeTimerEntries.delete(trackedEl);
            continue;
          }
          const secs = Math.max(1, Math.floor((tickNow - startTs) / 1000));
          setLeafText(tEl, `${secs}s`);
        }
        if (activeTimerEntries.size === 0 && timerIntervalId) {
          clearInterval(timerIntervalId);
          timerIntervalId = null;
        }
      }, 500);
    } else if (!keepPolling && timerIntervalId) { clearInterval(timerIntervalId); timerIntervalId = null; }
  }

  /* Inline code & file-mention pill CJK boundary hygiene:
   * 1. Strips redundant ASCII spaces (`" "`) between boxed pills (`:not(pre) > code`, `bdi.context-scope-mention`)
   *    and adjacent CJK characters / fullwidth punctuation so pills don't push `，。；：（）` away with double gaps.
   * 2. Attaches U+2060 WORD JOINER between atomic inline pills (`inline-flex` file mentions) and adjacent CJK
   *    closing/middle punctuation (`、，。！？；：）》」』】`) or opening brackets (`（《「『【`) so punctuation never wraps to line start.
   * Mutates `Text.nodeValue` only (zero childList mutations, zero React Fiber interference) and restores on `dispose()`. */
  const pillSiblingEdits = new WeakMap();
  const pillBoundaryState = new WeakMap();
  const WORD_JOINER = '\u2060';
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
      const prev = pill.previousSibling;
      const fol = pill.nextSibling;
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
        if (CJK_OPEN_PUNCT_END_RE.test(next) && !next.endsWith(WORD_JOINER)) {
          next += WORD_JOINER;
          addedTrailWj = true;
        }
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
        const cur = folCur || '';
        const hadWj = cur.startsWith(WORD_JOINER);
        const withoutWj = hadWj ? cur.slice(1) : cur;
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

  /* ==========================================================================
   * 4b. Long Code Block Folding & Sticky Header (delegated to step-stream-code-fold.mjs)
   * ========================================================================== */
  const { syncCodeBlocks, teardownCodeBlocks } = codeFold;

  function syncActionCardFlags(panesArg, stepTriggersArg) {
    const panes = panesArg || collectPanes();
    const stepTriggers = stepTriggersArg || lastStepTriggers;
    const activeLastTurns = new Set(panes.filter((p) => p.isGenerating && p.lastTurn).map((p) => p.lastTurn));
    const actionCards = new Set();
    const actionCardWraps = new Set();
    const CHROME_RE = /\b(?:border|rounded-(?:md|lg|xl)|bg-(?:muted|secondary|card|accent|background|zinc|neutral|stone|slate))\b/;
    const ACTION_CARD_RE = /(?:^|\b)(?:Ran|Running)\b|已运行|正在运行|Exited with code/i;
    const turns = pageElements(SEL_AGENT_RESPONSE);
    const tailTurns = buildPerPaneTailSet(turns, panes, 2);
    const trustDomInvalidator = Boolean(rtState.hasDomInvalidator);
    for (let ti = 0; ti < turns.length; ti += 1) {
      const turn = turns[ti];
      const isTail = tailTurns.has(turn) || activeLastTurns.has(turn);
      const subConv = turn.closest ? nearest(turn, SEL_SUBAGENT_TAB_CONVERSATION) : null;
      const subActive = Boolean(subConv && readAttr(subConv, ATTR_AGY_SUB_ACTIVE) === '1');
      const childCount = turn.childElementCount;
      const firstChild = turn.firstElementChild;
      const lastChild = turn.lastElementChild;
      const cached = !isTail && !subActive ? settledTurnActionCache.get(turn) : null;
      let descCount = 0;
      let textLen = 0;
      let cacheHit = Boolean(
        cached && cached.childCount === childCount && cached.firstChild === firstChild && cached.lastChild === lastChild &&
          cached.cards.every((c) => c.isConnected && !hasAttr(c, ATTR_MAGA_OWN) && !stepTriggers.has(c))
      );
      if (!trustDomInvalidator) {
        descCount = turn.getElementsByTagName ? turn.getElementsByTagName('*').length : 0;
        textLen = (turn.textContent || '').length;
        cacheHit = cacheHit && cached.descCount === descCount && cached.textLen === textLen;
      }
      if (cacheHit) {
        for (const btn of cached.cards) {
          actionCards.add(btn);
          if (cached.wrapCandidates.has(btn) && readAttr(btn, ATTR_ARIA_EXPANDED) !== 'true' && btn.parentElement) {
            actionCardWraps.add(btn.parentElement);
          }
        }
        continue;
      }

      const turnCards = [];
      const turnWrapCandidates = new Set();
      findAll(turn, ':is(button, [role="button"])').forEach((btn) => {
        if (hasAttr(btn, ATTR_MAGA_OWN) || stepTriggers.has(btn)) return;
        const tid = readAttr(btn, ATTR_TESTID);
        if (
          tid === 'worked-for-collapsible' || tid === 'tool-group-collapsible' || tid === 'progress-updates-collapsible' ||
          tid === 'step-plan-chip' ||
          tid === 'changed-files-card-review' ||
          tid === 'markdown-table-menu' ||
          tid === 'thinking-collapsible-trigger'
        ) { return; }
        if (btn.matches(SEL_ROLE_COMBOBOX_ARIA_HASPOPUP)) return;
        if (
          nearest(btn,
            '[data-markdown-root], [data-testid="planner-response-text"], .context-scope-mention, [data-maga-own], [data-testid="changed-files-card"], [data-testid="tool-group-collapsible"] + div'
          )
        ) { return; }
        if (findOne(btn, 'pre, table')) return;
        const cls = isString(btn.className) ? btn.className : '';
        const p = btn.parentElement;
        const pCls = p && isString(p.className) ? p.className : '';
        const hasCardChrome = CHROME_RE.test(cls) || CHROME_RE.test(pCls);
        if (!hasCardChrome) return;
        const txt = readStepRowText(btn);
        if (!txt || txt.length > 240 || !ACTION_CARD_RE.test(txt)) return;
        actionCards.add(btn);
        turnCards.push(btn);
        if (
          p && p.tagName === 'DIV' && !hasAttr(p, ATTR_MAGA_OWN) && p.children && p.children.length === 1 &&
          CHROME_RE.test(pCls) &&
          !findOne(p,
            'p, pre, [data-markdown-root], [data-testid="planner-response-text"], [data-testid="changed-files-card"]'
          )
        ) {
          turnWrapCandidates.add(btn);
          if (readAttr(btn, ATTR_ARIA_EXPANDED) !== 'true') { actionCardWraps.add(p); }
        }
      });
      if (
        !isTail && !subActive && !turnHasWorkingHeading(turn) &&
        !findOne(turn, '[data-maga-running="1"], [data-testid="ephemeral-tool-status"], .ag-orbit-dots') &&
        !turnHasActiveFiberStep(turn)
      ) {
        settledTurnActionCache.set(turn, {
          childCount, firstChild, lastChild, descCount, textLen, cards: turnCards, wrapCandidates: turnWrapCandidates,
        });
      } else { settledTurnActionCache.delete(turn); }
    }
    syncAttrTargetSet('data-maga-action-card', actionCards);
    syncAttrTargetSet('data-maga-action-card-wrap', actionCardWraps);
  }

  function syncCustomDomFlags({ composerOnly = false, panes: panesArg = null, deferActionCards = false } = {}) {
    const editorWraps = new Set();
    pageElements('#antigravity\\.agentSidePanelInputBox [data-lexical-editor="true"]').forEach((ed) => {
      if (ed.parentElement && ed.parentElement.tagName === 'DIV') editorWraps.add(ed.parentElement);
    });
    syncAttrTargetSet(ATTR_MAGA_EDITOR_WRAP, editorWraps);
    if (composerOnly) return;

    const panes = panesArg || collectPanes();
    const activeLastTurns = new Set(panes.filter((p) => p.isGenerating && p.lastTurn).map((p) => p.lastTurn));

    const qIcons = new Set();
    pageElements('.rounded-xl.border > div.border-b > svg > path[d^="M477.92-295.77"]').forEach((p) => {
      if (p.parentElement) qIcons.add(p.parentElement);
    });
    syncAttrTargetSet(ATTR_MAGA_Q_ICON, qIcons);

    const stepTriggers = new Set();
    const stepStatics = new Set();
    const STEP_EXCLUDE_ANCESTOR_SEL =
      '[data-markdown-root], [data-testid="planner-response-text"], [data-testid="changed-files-card"], [data-testid="system-message-row"], [data-testid="tool-group-collapsible"] + div, .context-scope-mention, [data-maga-own]';
    const stepNodes = pageElements(SEL_STEP_ROWS_TRUE_STEP_INDEX);
    const tailSteps = buildPerPaneTailSet(stepNodes, panes, 4);
    const trustDomInvalidator = Boolean(rtState.hasDomInvalidator);
    for (let i = 0; i < stepNodes.length; i += 1) {
      const stepEl = stepNodes[i];
      const childCount = stepEl.childElementCount;
      const firstChild = stepEl.firstElementChild;
      const descCount = trustDomInvalidator ? 0 : (stepEl.getElementsByTagName ? stepEl.getElementsByTagName('*').length : 0);
      const isTail = tailSteps.has(stepEl);
      const cached = !isTail ? stepRowCache.get(stepEl) : null;
      if (
        cached && cached.childCount === childCount && cached.firstChild === firstChild &&
        (trustDomInvalidator || cached.descCount === descCount)
      ) {
        if (cached.kind === 'prose' && cached.node?.isConnected && stepEl.contains(cached.node)) { continue; }
        if (
          cached.kind === 'trigger' && cached.node?.isConnected && stepEl.contains(cached.node) &&
          !hasAttr(cached.node, ATTR_MAGA_OWN)
        ) {
          stepTriggers.add(cached.node);
          continue;
        }
        if (cached.kind === 'button' && cached.node?.isConnected && stepEl.contains(cached.node)) { continue; }
        if (cached.kind === 'none') { continue; }
      }

      const proseMarker = findOne(stepEl,
        '[data-testid="planner-response-text"], [data-markdown-root], [data-testid="changed-files-card"], [data-testid="system-message-row"]'
      );
      if (proseMarker) {
        stepRowCache.set(stepEl, { kind: 'prose', node: proseMarker, childCount, firstChild, descCount });
        continue;
      }
      let matchedTrigger = null;
      const roleBtns = findAll(stepEl, 'div[role="button"][aria-expanded]');
      for (const el of roleBtns) {
        if (hasAttr(el, ATTR_MAGA_OWN)) continue;
        if (el.matches(SEL_ROLE_COMBOBOX_ARIA_HASPOPUP)) continue;
        if (nearest(el, STEP_EXCLUDE_ANCESTOR_SEL)) continue;
        if (findOne(el, 'pre, table')) continue;
        const p = el.parentElement;
        if (!p || p.tagName !== 'DIV' || p.firstElementChild !== el) continue;
        const nestedExpandedPanel = nearest(el, '[role="button"][aria-expanded] + div');
        if (nestedExpandedPanel && stepEl.contains(nestedExpandedPanel)) continue;
        stepTriggers.add(el);
        matchedTrigger = el;
        break;
      }
      if (matchedTrigger) {
        stepRowCache.set(stepEl, { kind: 'trigger', node: matchedTrigger, childCount, firstChild, descCount });
        continue;
      }
      const anyBtn = findOne(stepEl, 'button, [role="button"]');
      if (anyBtn) {
        stepRowCache.set(stepEl, { kind: 'button', node: anyBtn, childCount, firstChild, descCount });
        continue;
      }
      let matchedStatic = null;
      const staticRows = findAll(stepEl, 'div.flex-col > div.group.select-none');
      for (const el of staticRows) {
        if (hasAttr(el, ATTR_MAGA_OWN)) continue;
        if (nearest(el, STEP_EXCLUDE_ANCESTOR_SEL)) continue;
        if (findOne(el, 'pre, table')) continue;
        const p = el.parentElement;
        if (!p || p.firstElementChild !== el) continue;
        if (!findOne(el, '.shimmer-text-mask')) continue;
        stepStatics.add(el);
        matchedStatic = el;
        break;
      }
      if (matchedStatic) { stepRowCache.delete(stepEl); } else { stepRowCache.set(stepEl, { kind: 'none', node: null, childCount, firstChild, descCount }); }
    }
    lastStepTriggers = stepTriggers;
    syncAttrTargetSet('data-maga-step-trigger', stepTriggers);
    syncAttrTargetSet('data-maga-step-static', stepStatics);

    const rowsWithStepTrigger = new Set();
    for (const tr of stepTriggers) {
      const sr = tr.closest && nearest(tr, SEL_STEP_ROWS_TRUE);
      if (sr) rowsWithStepTrigger.add(sr);
    }
    const hasToolsRows = new Set();
    const stepRowContainers = pageElements(SEL_STEP_ROWS_TRUE);
    const tailRows = buildPerPaneTailSet(stepRowContainers, panes, 2);
    for (let i = 0; i < stepRowContainers.length; i += 1) {
      const row = stepRowContainers[i];
      if (rowsWithStepTrigger.has(row)) { hasToolsRows.add(row); continue; }
      const childCount = row.childElementCount;
      const firstChild = row.firstElementChild;
      const lastChild = row.lastElementChild;
      const descCount = trustDomInvalidator ? 0 : (row.getElementsByTagName ? row.getElementsByTagName('*').length : 0);
      const turn = row.closest ? nearest(row, SEL_AGENT_RESPONSE) : null;
      const isTail = tailRows.has(row) || Boolean(turn && activeLastTurns.has(turn));
      const cached = !isTail ? hasToolsRowCache.get(row) : null;
      if (
        cached && cached.childCount === childCount && cached.firstChild === firstChild && cached.lastChild === lastChild &&
        (trustDomInvalidator || cached.descCount === descCount)
      ) {
        if (cached.hasTools) hasToolsRows.add(row);
        continue;
      }
      const hasTools = Boolean(
        findOne(row,
          '[data-testid="tool-group-collapsible"], :scope > [data-step-index] > div > div > div[role="button"][aria-expanded], [data-maga-step-trigger="1"]'
        )
      );
      if (hasTools) hasToolsRows.add(row);
      if (!isTail) { hasToolsRowCache.set(row, { childCount, firstChild, lastChild, descCount, hasTools }); } else { hasToolsRowCache.delete(row); }
    }
    syncAttrTargetSet(ATTR_MAGA_HAS_TOOLS, hasToolsRows);

    const browserHoles = new Set();
    pageElements('[data-browser-hole="true"]').forEach((hole) => {
      const host = nearest(hole, SEL_MAIN_CONTENT_BODY_SIDE_PANEL_BODY);
      if (host) browserHoles.add(host);
    });
    syncAttrTargetSet(ATTR_MAGA_HAS_BROWSER_HOLE, browserHoles);

    if (!deferActionCards) { syncActionCardFlags(panes, stepTriggers); }
  }

  function handleAriaExpandedMutation(t) {
    if (!t || !t.getAttribute) return;
    invalidateCachesForNode(t);
    const testid = readAttr(t, ATTR_TESTID);
    if (testid === 'worked-for-collapsible') {
      settledWorkedCache.delete(t);
      if (FEAT.stepUnfold && readAttr(t, ATTR_ARIA_EXPANDED) === 'false' && !userToggled.has(t)) {
        if (workedKind.get(t) === 'tools') { applyWorkedInlineSummary(t, workedSummary.get(t) || ''); return; }
        frame(() => {
          if (rtState.disposed || !FEAT.stepUnfold || !t.isConnected) return;
          if (readAttr(t, ATTR_ARIA_EXPANDED) !== 'false' || userToggled.has(t)) return;
          const kind = workedKind.get(t);
          if (kind === 'tools') { applyWorkedInlineSummary(t, workedSummary.get(t) || ''); return; }
          if (kind === 'prose') { tryToggleWorkedBtn(t); return; }
          if (!pendingProbes.has(t)) {
            pendingProbes.add(t);
            if (tryToggleWorkedBtn(t)) {
              frame(() => {
                pendingProbes.delete(t);
                if (!rtState.disposed && FEAT.stepUnfold && t.isConnected) classifyAndReconcileWorkedBtn(t);
              });
            } else { pendingProbes.delete(t); }
          }
        });
      }
      return;
    }
    if (testid === 'tool-group-collapsible') {
      const exp = readAttr(t, ATTR_ARIA_EXPANDED);
      if (exp === 'true') {
        if (t.parentElement) { findAll(t.parentElement, SEL_SCOPE_AG_COLLAPSE_GHOST).forEach((g) => g.remove()); }
        tryAutoCollapseToolGroup(t);
      } else if (exp === 'false') {
        if (programmaticToolCollapse.has(t)) {
          programmaticToolCollapse.delete(t);
          openSnapshots.delete(t);
          return;
        }
        if (autoCollapsedToolGroups.has(t) && !isToolGroupManuallyCollapsed(t) && toolGroupHasWaitingStep(t)) {
          autoCollapsedToolGroups.delete(t);
          autoCollapsedToolGroupRefs.delete(t);
          t.click();
          return;
        }
        if (FEAT.collapseAnim) animateCollapseIfNeeded(t);
      }
      return;
    }
  }

  function teardownWorkedInlineState() {
    settledWorkedCache = new WeakMap();
    pageElements('.ag-worked-inline-summary').forEach((el) => el.remove());
    pageElements('[data-ag-inline-stream]').forEach((el) => {
      dropAttr(el, ATTR_AG_INLINE_STREAM);
      dropAttr(el, ATTR_AG_INLINE_KIND);
      dropAttr(el, ATTR_AG_HAS_PLAN_CHIP);
    });
    pageElements('[data-ag-inline-worked]').forEach((el) => dropAttr(el, ATTR_AG_INLINE_WORKED));
    pageElements('[data-ag-has-summary]').forEach((el) => dropAttr(el, ATTR_AG_HAS_SUMMARY));
  }

  function sync() {
    if (rtState.disposed) return;
    const panes = collectPanes();
    const activeLastTurns = new Set(panes.filter((p) => p.isGenerating && p.lastTurn).map((p) => p.lastTurn));
    const trustDomInvalidator = Boolean(rtState.hasDomInvalidator);
    if (FEAT.stepUnfold) {
      const workedBtns = pageElements(SEL_BUTTON_WORKED_FOR_COLLAPSIBLE);
      const tailWorked = buildPerPaneTailSet(workedBtns, panes, 2);
      for (let bi = 0; bi < workedBtns.length; bi += 1) {
        const btn = workedBtns[bi];
        const isTail = tailWorked.has(btn);
        const wrap = resolveWorkedStreamHost(btn);
        const panel = resolveWorkedPanel(btn);
        const exp = readAttr(btn, ATTR_ARIA_EXPANDED);
        const cached = !isTail && !pendingProbes.has(btn) ? settledWorkedCache.get(btn) : null;
        const basicHit = Boolean(
          cached && cached.expanded === exp && cached.wrap === wrap && cached.panel === panel &&
            cached.kind === workedKind.get(btn) &&
            hasAttr(btn, ATTR_AG_INLINE_WORKED) &&
            (!wrap || (hasAttr(wrap, ATTR_AG_INLINE_STREAM) && wrap.childElementCount === cached.wrapChildCount)) &&
            (!panel || panel.childElementCount === cached.panelChildCount) &&
            !btn.classList?.contains?.('hidden') &&
            !(cached.turn && activeLastTurns.has(cached.turn)) &&
            !(cached.subConv && readAttr(cached.subConv, ATTR_AGY_SUB_ACTIVE) === '1') &&
            ((exp === 'false' && cached.kind === 'tools') || (exp === 'true' && cached.kind === 'prose'))
        );
        if (basicHit) {
          if (trustDomInvalidator) { continue; }
          const wrapDescCount = wrap && wrap.getElementsByTagName ? wrap.getElementsByTagName('*').length : 0;
          const panelDescCount = panel && panel.getElementsByTagName ? panel.getElementsByTagName('*').length : 0;
          const panelTextLen = panel ? (panel.textContent || '').length : 0;
          if (
            (!wrap || wrapDescCount === cached.wrapDescCount) &&
            (!panel ||
              (panelDescCount === cached.panelDescCount && panelTextLen === cached.panelTextLen &&
                !findOne(panel, SEL_EPHEMERAL_TOOL_STATUS_AG_ORBIT_DOTS_MAGA_RUNNING_1))) &&
            !findWorkedCollapsibleFiberActive(btn)
          ) { continue; }
        }

        if (wrap) {
          if (!hasAttr(wrap, ATTR_AG_INLINE_STREAM)) { writeAttr(wrap, ATTR_AG_INLINE_STREAM, 'true'); }
          const hasPlanChip = Boolean(findOne(wrap, SEL_BUTTON_STEP_PLAN_CHIP));
          if (hasPlanChip) {
            if (!hasAttr(wrap, ATTR_AG_HAS_PLAN_CHIP)) writeAttr(wrap, ATTR_AG_HAS_PLAN_CHIP, 'true');
          } else if (hasAttr(wrap, ATTR_AG_HAS_PLAN_CHIP)) { dropAttr(wrap, ATTR_AG_HAS_PLAN_CHIP); }
        }
        if (!hasAttr(btn, ATTR_AG_INLINE_WORKED)) { writeAttr(btn, ATTR_AG_INLINE_WORKED, 'true'); }
        if (exp === 'true') { classifyAndReconcileWorkedBtn(btn, panes); } else {
          const kind = workedKind.get(btn);
          if (kind === 'tools' && !userToggled.has(btn) && isWorkedTurnActive(btn, panel, panes)) {
            workedKind.delete(btn);
            settledWorkedCache.delete(btn);
            applyWorkedInlineSummary(btn, '');
            if (wrap && hasAttr(wrap, ATTR_AG_INLINE_KIND)) dropAttr(wrap, ATTR_AG_INLINE_KIND);
            tryToggleWorkedBtn(btn);
          } else if (userToggled.has(btn) || kind === 'tools') {
            if (kind === 'tools') {
              if (wrap && readAttr(wrap, ATTR_AG_INLINE_KIND) !== 'tools') {
                writeAttr(wrap, ATTR_AG_INLINE_KIND, 'tools');
              }
              applyWorkedInlineSummary(btn, workedSummary.get(btn) || '');
            }
          } else if (kind === 'prose') { tryToggleWorkedBtn(btn); } else if (!pendingProbes.has(btn)) {
            pendingProbes.add(btn);
            if (tryToggleWorkedBtn(btn)) {
              frame(() => {
                pendingProbes.delete(btn);
                if (!rtState.disposed && FEAT.stepUnfold && btn.isConnected) {
                  classifyAndReconcileWorkedBtn(btn, panes);
                }
              });
            } else { pendingProbes.delete(btn); }
          }
        }

        if (!isTail && !pendingProbes.has(btn)) {
          const postExp = readAttr(btn, ATTR_ARIA_EXPANDED);
          const postKind = workedKind.get(btn);
          const postPanel = resolveWorkedPanel(btn);
          if (
            ((postExp === 'false' && postKind === 'tools') || (postExp === 'true' && postKind === 'prose')) &&
            !isWorkedTurnActive(btn, postPanel, panes)
          ) {
            settledWorkedCache.set(btn, {
              wrap,
              panel: postPanel,
              turn: btn.closest ? nearest(btn, SEL_AGENT_RESPONSE) : null,
              subConv: btn.closest ? nearest(btn, SEL_SUBAGENT_TAB_CONVERSATION) : null,
              expanded: postExp,
              kind: postKind,
              wrapChildCount: wrap ? wrap.childElementCount : 0,
              wrapDescCount: trustDomInvalidator ? 0 : (wrap && wrap.getElementsByTagName ? wrap.getElementsByTagName('*').length : 0),
              panelChildCount: postPanel ? postPanel.childElementCount : 0,
              panelDescCount: trustDomInvalidator ? 0 : (postPanel && postPanel.getElementsByTagName ? postPanel.getElementsByTagName('*').length : 0),
              panelTextLen: trustDomInvalidator ? 0 : (postPanel ? (postPanel.textContent || '').length : 0),
            });
          } else { settledWorkedCache.delete(btn); }
        }
      }
    } else { teardownWorkedInlineState(); }
    reconcileToolGroupButtons(document);
    if (FEAT.collapseAnim) captureOpenToolPanels();
    syncCustomDomFlags({ panes, deferActionCards: true });
    syncRunningToolIndicators(panes);
    syncActionCardFlags(panes, lastStepTriggers);
    syncInlinePillBoundaries();
    syncCodeBlocks(activeLastTurns);
    eosLeakQuarantine.sync({ activeLastTurns });
  }

  function dispose() {
    try { eosLeakQuarantine.dispose(); } catch {}
    try { teardownCodeBlocks(); } catch {}
    if (timerIntervalId) { clearInterval(timerIntervalId); timerIntervalId = null; }
    activeTimerEntries.clear();
    autoCollapsedToolGroupRefs.clear();
    hasToolsRowCache = new WeakMap();
    settledTurnActionCache = new WeakMap();
    settledWorkedCache = new WeakMap();
    lastStepTriggers = new Set();
    unbindEvent(document, 'click', onDocClick, true);
    restoreInlinePillBoundaries();
    pageElements('.ag-collapse-ghost, .ag-orbit-dots, .ag-elapsed-timer').forEach((el) => el.remove());
    for (const attr of ['data-maga-action-card', 'data-maga-action-card-wrap', 'data-maga-step-trigger', 'data-maga-step-static', ATTR_MAGA_RUNNING, ATTR_MAGA_USER_COLLAPSED]) {
      pageElements(`[${attr}]`).forEach((el) => dropAttr(el, attr));
    }
    stepRowCache = new WeakMap();
    teardownWorkedInlineState();
  }

  return {
    sync, syncCustomDomFlags, collectPanes, syncRunningToolIndicators, handleAriaExpandedMutation,
    invalidateCachesForNode, reconcileToolGroupButtons, teardownCodeBlocks, restoreInlinePillBoundaries, dispose,
  };
}
