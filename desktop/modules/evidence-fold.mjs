/**
 * Reversible Pure-DOM Auto-Fold for trailing `### Evidence` / `### 凭据` sections
 * in completed assistant replies.
 * Zero React Fiber childList breakage & zero text-node mutation:
 * - Inserts a single `[data-maga-own="1"]` toggle button immediately BEFORE the trailing evidence section
 *   so clicking expands details strictly downward beneath the button.
 * - Hides redundant leading `<hr>` / heading chrome via `data-ag-evidence-chrome="true"` while folded,
 *   and toggles evidence body blocks via `data-ag-evidence-tail="true"` + CSS hiding.
 * - Never folds while the enclosing assistant turn is actively streaming (`activeLastTurns`).
 */
import { asText, hasDocument, hasWindow, isCallable, trimText } from '../core/env.mjs';
import {
  bindEvent, dropAttr, findAll, findOne, hasAttr, nearest, newElement, pageElements, readAttr, stopEvent,
  unbindEvent, writeAttr, ATTR_AG_I18N_IGNORE, ATTR_ARIA_EXPANDED, ATTR_MAGA_OWN, SEL_AGENT_RESPONSE,
  SEL_LEXICAL_EDITOR_TRUE, SEL_SYSTEM_MESSAGE_ROW, SEL_THINKING_COLLAPSIBLE_TRIGGER_DIV,
  SEL_TOOL_GROUP_COLLAPSIBLE_DIV, SEL_USER_MESSAGE_CONTENT,
} from '../core/dom.mjs';

const ATTR_AG_EVIDENCE_FOLDED = 'data-ag-evidence-folded';
const ATTR_AG_EVIDENCE_COLLAPSED = 'data-ag-evidence-collapsed';
const ATTR_AG_EVIDENCE_CHROME = 'data-ag-evidence-chrome';
const ATTR_AG_EVIDENCE_TAIL = 'data-ag-evidence-tail';
const ATTR_AG_INTERIM_PROSE = 'data-ag-interim-prose';
const ATTR_AG_FINAL_BRIEF = 'data-ag-final-brief';
const ATTR_AG_LEAK_TAIL = 'data-ag-leak-tail';
const UI_AG_EVIDENCE_FOLD_BAR = 'ag-evidence-fold-bar';

const ROOT_SEL = '[data-testid="planner-response-text"], [data-markdown-root]';
const EXCLUDE_ROOT_ANCESTOR_SEL = [
  SEL_USER_MESSAGE_CONTENT, '.agy-user-bubble', SEL_SYSTEM_MESSAGE_ROW, SEL_THINKING_COLLAPSIBLE_TRIGGER_DIV,
  SEL_TOOL_GROUP_COLLAPSIBLE_DIV, '[contenteditable="true"]', SEL_LEXICAL_EDITOR_TRUE, '[data-maga-own]',
].join(', ');

const HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
const BOLD_TAGS = new Set(['STRONG', 'B']);
const VISUAL_MEDIA_SEL = 'code, pre, kbd, samp, img, svg, table, video, canvas, iframe';
const EVIDENCE_HEADING_RE = /^(?:凭据(?:与记忆存档)?|验证详情|Evidence|Proof|Provenance)\s*[:：]?$/i;

function isVisibleBlock(el) {
  if (!el || el.nodeType !== 1 || el.tagName === 'HR') return false;
  if (trimText(el.textContent || '').length > 0) return true;
  return Boolean(el.querySelector && findOne(el, VISUAL_MEDIA_SEL));
}

function evidenceKind(el) {
  if (HEADING_TAGS.has(el.tagName)) {
    return EVIDENCE_HEADING_RE.test(trimText(el.textContent)) ? 'standalone' : '';
  }
  if (el.tagName !== 'P') return '';
  let bold = el.firstChild;
  while (bold?.nodeType === 3 && !trimText(bold.nodeValue)) bold = bold.nextSibling;
  if (!BOLD_TAGS.has(bold?.tagName)) return '';
  const label = trimText(bold.textContent);
  if (!EVIDENCE_HEADING_RE.test(label)) return '';

  let next = bold.nextSibling;
  while (next?.nodeType === 3 && !trimText(next.nodeValue)) next = next.nextSibling;
  if (!next) return 'standalone';
  if (!/[:：]$/.test(label)) {
    if (next !== bold.nextSibling || next.nodeType !== 3 || !/^[:：]/.test(next.nodeValue)) return '';
    if (trimText(next.nodeValue.slice(1))) return 'inline';
    next = next.nextSibling;
  }
  for (; next; next = next.nextSibling) {
    if (next.nodeType === 3 && trimText(next.nodeValue)) return 'inline';
    if (next.nodeType === 1 && (isVisibleBlock(next) || next.matches(VISUAL_MEDIA_SEL + ', a'))) return 'inline';
  }
  return '';
}

function countEvidenceLines(contentEls) {
  let total = 0;
  for (let i = 0; i < contentEls.length; i += 1) {
    const el = contentEls[i];
    if (!el || el.nodeType !== 1) continue;
    const tag = el.tagName;
    if (tag === 'UL' || tag === 'OL') {
      const items = el.querySelectorAll ? findAll(el, 'li') : [];
      let liCount = 0;
      for (let j = 0; j < items.length; j += 1) {
        if (trimText(items[j].textContent || '').length > 0) liCount += 1;
      }
      total += liCount > 0 ? liCount : (isVisibleBlock(el) ? 1 : 0);
      continue;
    }
    if (tag === 'TABLE') {
      const rows = el.querySelectorAll ? findAll(el, 'tr') : [];
      total += Math.max(1, rows.length);
      continue;
    }
    const raw = asText(el.textContent || '').replace(/^(?:\r?\n)+|(?:\r?\n)+$/g, '');
    if (!raw) {
      if (isVisibleBlock(el)) total += 1;
      continue;
    }
    const lines = raw.split(/\r?\n/).filter((line) => trimText(line).length > 0);
    total += Math.max(1, lines.length);
  }
  return Math.max(1, total);
}

function collectEligibleChildren(container) {
  const out = [];
  for (let ch = container.firstElementChild; ch; ch = ch.nextElementSibling) {
    if (hasAttr(ch, ATTR_MAGA_OWN)) continue;
    if (readAttr(ch, ATTR_AG_LEAK_TAIL) === 'true') continue;
    out.push(ch);
  }
  return out;
}

function hasDirectNonWhitespaceText(el) {
  for (let ch = el.firstChild; ch; ch = ch.nextSibling) {
    if (ch.nodeType === 3 && trimText(ch.nodeValue || '').length > 0) return true;
  }
  return false;
}

function resolveContentContainer(root) {
  let container = root;
  for (let depth = 0; depth < 4; depth += 1) {
    if (hasDirectNonWhitespaceText(container)) break;
    const kids = collectEligibleChildren(container);
    if (kids.length !== 1 || kids[0].tagName !== 'DIV') break;
    container = kids[0];
  }
  return container;
}

function findTrailingEvidenceSection(root, preResolved = null) {
  const container = preResolved || resolveContentContainer(root);
  const children = collectEligibleChildren(container);
  if (children.length < 2) return null;

  let matchIdx = -1, inline = false, hasTail = false, listsOnly = true;
  for (let i = children.length - 1; i >= 0; i -= 1) {
    const el = children[i], kind = evidenceKind(el);
    // Keep looking above an inline label for an enclosing standalone section.
    if (kind === 'standalone' && hasTail) {
      matchIdx = i;
      inline = false;
      break;
    }
    if (HEADING_TAGS.has(el.tagName)) break;
    if (kind === 'inline' && listsOnly) {
      matchIdx = i;
      inline = true;
    }
    if (isVisibleBlock(el)) {
      hasTail = true;
      if (el.tagName !== 'UL' && el.tagName !== 'OL') listsOnly = false;
    }
  }
  if (matchIdx < 0) return null;

  const contentEls = children.slice(inline ? matchIdx : matchIdx + 1);
  const hasLeadingHr = matchIdx > 0 && children[matchIdx - 1].tagName === 'HR';
  const startIdx = hasLeadingHr ? matchIdx - 1 : matchIdx;
  let hasPrecedingVisible = false;
  for (let i = 0; i < startIdx; i += 1) {
    if (isVisibleBlock(children[i])) {
      hasPrecedingVisible = true;
      break;
    }
  }
  if (!hasPrecedingVisible) return null;

  const chromeEls = new Set();
  if (hasLeadingHr) chromeEls.add(children[matchIdx - 1]);
  if (!inline) chromeEls.add(children[matchIdx]);
  const tailEls = new Set(contentEls);
  return { container, firstTailEl: children[startIdx], chromeEls, tailEls, lineCount: countEvidenceLines(contentEls) };
}

function findScrollParent(el) {
  const getCS = hasWindow() && isCallable(window.getComputedStyle) ? window.getComputedStyle : null;
  let cur = el && el.parentElement;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    if (cur.scrollHeight > cur.clientHeight + 2) {
      if (!getCS) return cur;
      try {
        const oy = getCS(cur).overflowY || '';
        if (/(?:auto|scroll|overlay)/.test(oy)) return cur;
      } catch {
        return cur;
      }
    }
    cur = cur.parentElement;
  }
  return null;
}

export function createEvidenceFold({ isEnabled, L, hasDomInvalidator } = {}) {
  const enabledFn = isCallable(isEnabled) ? isEnabled : () => true;
  const loc = typeof L === 'function' ? L : (zh, en) => en ?? zh;
  const hasDomInvalidatorFn = isCallable(hasDomInvalidator) ? hasDomInvalidator : () => false;

  let disposed = false;
  const userExpanded = new WeakMap(), rootRecords = new WeakMap();
  let cleanRoots = new WeakMap();
  const activeRoots = new Set();
  const hierarchyRoots = new Set();
  const pendingRafs = new Set();
  const pendingCleanups = new Set();

  function cancelPendingScrollAnchors() {
    const cancelRaf = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : null;
    if (cancelRaf) {
      for (const id of pendingRafs) cancelRaf(id);
    }
    pendingRafs.clear();
    for (const fn of Array.from(pendingCleanups)) {
      try { fn(); } catch {}
    }
    pendingCleanups.clear();
  }

  function preserveScrollAnchorOnExpand(root, bar) {
    if (typeof requestAnimationFrame !== 'function') return;
    const scroller = findScrollParent(root);
    if (!scroller) return;
    const beforeScrollTop = scroller.scrollTop;
    let userScrolled = false;
    const markUserScrolled = () => { userScrolled = true; };
    const cleanup = () => {
      unbindEvent(scroller, 'wheel', markUserScrolled, true);
      unbindEvent(scroller, 'pointerdown', markUserScrolled, true);
      pendingCleanups.delete(cleanup);
    };
    bindEvent(scroller, 'wheel', markUserScrolled, { capture: true, passive: true });
    bindEvent(scroller, 'pointerdown', markUserScrolled, { capture: true, passive: true });
    pendingCleanups.add(cleanup);

    const checkAndRestore = () => {
      if (disposed || userScrolled || !bar.isConnected) return false;
      if (scroller.scrollTop > beforeScrollTop + 8) {
        scroller.scrollTop = beforeScrollTop;
      }
      return true;
    };

    const raf1 = requestAnimationFrame(() => {
      pendingRafs.delete(raf1);
      if (!checkAndRestore()) { cleanup(); return; }
      const raf2 = requestAnimationFrame(() => {
        pendingRafs.delete(raf2);
        checkAndRestore();
        cleanup();
      });
      pendingRafs.add(raf2);
    });
    pendingRafs.add(raf1);
  }

  function invalidateNode(node) {
    const el = node && node.nodeType === 1 ? node : node && node.parentElement;
    if (!el || !el.closest) return;
    const root = nearest(el, ROOT_SEL);
    if (root) cleanRoots.delete(root);
  }

  function findDirectBar(root) {
    for (let ch = root.firstElementChild; ch; ch = ch.nextElementSibling) {
      if (ch.classList && ch.classList.contains(UI_AG_EVIDENCE_FOLD_BAR)) return ch;
    }
    return null;
  }

  function restoreRoot(root) {
    if (!root) return;
    const rec = rootRecords.get(root);
    if (rec) {
      for (const el of rec.chromeEls) {
        if (hasAttr(el, ATTR_AG_EVIDENCE_CHROME)) dropAttr(el, ATTR_AG_EVIDENCE_CHROME);
      }
      for (const el of rec.tailEls) {
        if (hasAttr(el, ATTR_AG_EVIDENCE_TAIL)) dropAttr(el, ATTR_AG_EVIDENCE_TAIL);
      }
      rootRecords.delete(root);
    }
    if (root.querySelectorAll) {
      findAll(root, `[${ATTR_AG_EVIDENCE_CHROME}]`).forEach((el) => dropAttr(el, ATTR_AG_EVIDENCE_CHROME));
      findAll(root, `[${ATTR_AG_EVIDENCE_TAIL}]`).forEach((el) => dropAttr(el, ATTR_AG_EVIDENCE_TAIL));
      findAll(root, `.${UI_AG_EVIDENCE_FOLD_BAR}`).forEach((el) => el.remove());
    }
    if (hasAttr(root, ATTR_AG_EVIDENCE_FOLDED)) dropAttr(root, ATTR_AG_EVIDENCE_FOLDED);
    if (hasAttr(root, ATTR_AG_EVIDENCE_COLLAPSED)) dropAttr(root, ATTR_AG_EVIDENCE_COLLAPSED);
    cleanRoots.delete(root);
    activeRoots.delete(root);
  }

  function syncRoot(root, isStreaming = false, bypassCache = false) {
    if (disposed || !root || !root.isConnected) return;
    if (isStreaming) {
      restoreRoot(root);
      return;
    }
    const wasFolded = readAttr(root, ATTR_AG_EVIDENCE_FOLDED) === 'true';
    const trustInvalidator = Boolean(hasDomInvalidatorFn());
    const resolvedContainer = resolveContentContainer(root);
    const markClean = () => {
      if (trustInvalidator) {
        cleanRoots.set(root, {
          c: resolvedContainer, n: resolvedContainer.childNodes.length,
          f: resolvedContainer.firstChild, l: resolvedContainer.lastChild,
        });
      }
    };
    if (!wasFolded && !bypassCache && trustInvalidator) {
      const snap = cleanRoots.get(root);
      if (
        snap && snap.c === resolvedContainer &&
        snap.n === resolvedContainer.childNodes.length &&
        snap.f === resolvedContainer.firstChild && snap.l === resolvedContainer.lastChild
      ) return;
    }

    const match = findTrailingEvidenceSection(root, resolvedContainer);
    if (!match) {
      if (wasFolded || rootRecords.has(root)) {
        restoreRoot(root);
        userExpanded.delete(root);
      }
      markClean();
      return;
    }

    cleanRoots.delete(root);
    const { container, firstTailEl, chromeEls, tailEls, lineCount } = match;
    const collapsed = userExpanded.get(root) !== true;
    const prevRec = rootRecords.get(root);
    if (prevRec) {
      for (const oldEl of prevRec.chromeEls) {
        if (!chromeEls.has(oldEl) && hasAttr(oldEl, ATTR_AG_EVIDENCE_CHROME)) dropAttr(oldEl, ATTR_AG_EVIDENCE_CHROME);
      }
      for (const oldEl of prevRec.tailEls) {
        if (!tailEls.has(oldEl) && hasAttr(oldEl, ATTR_AG_EVIDENCE_TAIL)) dropAttr(oldEl, ATTR_AG_EVIDENCE_TAIL);
      }
    }
    for (const el of chromeEls) {
      if (readAttr(el, ATTR_AG_EVIDENCE_CHROME) !== 'true') writeAttr(el, ATTR_AG_EVIDENCE_CHROME, 'true');
      if (hasAttr(el, ATTR_AG_EVIDENCE_TAIL)) dropAttr(el, ATTR_AG_EVIDENCE_TAIL);
    }
    for (const el of tailEls) {
      if (readAttr(el, ATTR_AG_EVIDENCE_TAIL) !== 'true') writeAttr(el, ATTR_AG_EVIDENCE_TAIL, 'true');
      if (hasAttr(el, ATTR_AG_EVIDENCE_CHROME)) dropAttr(el, ATTR_AG_EVIDENCE_CHROME);
    }
    rootRecords.set(root, { chromeEls, tailEls });
    activeRoots.add(root);

    if (readAttr(root, ATTR_AG_EVIDENCE_FOLDED) !== 'true') writeAttr(root, ATTR_AG_EVIDENCE_FOLDED, 'true');
    const nextCollapsedAttr = collapsed ? 'true' : 'false';
    if (readAttr(root, ATTR_AG_EVIDENCE_COLLAPSED) !== nextCollapsedAttr) {
      writeAttr(root, ATTR_AG_EVIDENCE_COLLAPSED, nextCollapsedAttr);
    }

    let bar = findDirectBar(container);
    if (root.querySelectorAll) {
      findAll(root, `.${UI_AG_EVIDENCE_FOLD_BAR}`).forEach((el) => { if (el !== bar) el.remove(); });
    }
    if (!bar) {
      bar = newElement('button', {
        type: 'button',
        className: UI_AG_EVIDENCE_FOLD_BAR,
        [ATTR_MAGA_OWN]: '1',
        [ATTR_AG_I18N_IGNORE]: '1',
      });
      bindEvent(bar, 'click', (e) => {
        if (disposed) return;
        stopEvent(e);
        const isCurrentlyCollapsed = readAttr(root, ATTR_AG_EVIDENCE_COLLAPSED) !== 'false';
        userExpanded.set(root, isCurrentlyCollapsed);
        if (isCurrentlyCollapsed) preserveScrollAnchorOnExpand(root, bar);
        syncRoot(root, false, true);
      });
    }
    if (bar.parentNode !== container || bar.nextElementSibling !== firstTailEl) {
      container.insertBefore(bar, firstTailEl);
    }

    const ariaExp = collapsed ? 'false' : 'true';
    if (readAttr(bar, ATTR_ARIA_EXPANDED) !== ariaExp) writeAttr(bar, ATTR_ARIA_EXPANDED, ariaExp);
    const label = collapsed
      ? loc(
          `▸ 凭据 · ${lineCount} 行`,
          `▸ Evidence · ${lineCount} ${lineCount === 1 ? 'line' : 'lines'}`
        )
      : loc('▾ 收起凭据', '▾ Hide evidence');
    if (bar.textContent !== label) bar.textContent = label;
  }

  function clearHierarchyFlags() {
    for (const root of Array.from(hierarchyRoots)) {
      if (root && root.isConnected) {
        if (hasAttr(root, ATTR_AG_INTERIM_PROSE)) dropAttr(root, ATTR_AG_INTERIM_PROSE);
        if (hasAttr(root, ATTR_AG_FINAL_BRIEF)) dropAttr(root, ATTR_AG_FINAL_BRIEF);
      }
    }
    hierarchyRoots.clear();
    if (hasDocument() && document.querySelectorAll) {
      pageElements(`[${ATTR_AG_INTERIM_PROSE}]`).forEach((el) => dropAttr(el, ATTR_AG_INTERIM_PROSE));
      pageElements(`[${ATTR_AG_FINAL_BRIEF}]`).forEach((el) => dropAttr(el, ATTR_AG_FINAL_BRIEF));
    }
  }

  function syncInterimHierarchy(eligible, activeLastTurns, compactMode) {
    if (!compactMode) {
      if (hierarchyRoots.size) clearHierarchyFlags();
      return;
    }
    const byTurn = new Map();
    for (let i = 0; i < eligible.length; i += 1) {
      const root = eligible[i];
      const turn = nearest(root, SEL_AGENT_RESPONSE);
      if (!turn) continue;
      let list = byTurn.get(turn);
      if (!list) { list = []; byTurn.set(turn, list); }
      list.push(root);
    }
    const desiredInterim = new Set(), desiredFinal = new Set();
    const hasActiveTurns = Boolean(activeLastTurns && activeLastTurns.size);
    for (const [turn, list] of byTurn.entries()) {
      if (list.length < 2) continue;
      for (let i = 0; i < list.length - 1; i += 1) desiredInterim.add(list[i]);
      if (!(hasActiveTurns && activeLastTurns.has(turn))) desiredFinal.add(list[list.length - 1]);
    }
    for (const prev of Array.from(hierarchyRoots)) {
      if (!prev || !prev.isConnected) { hierarchyRoots.delete(prev); continue; }
      if (!desiredInterim.has(prev) && hasAttr(prev, ATTR_AG_INTERIM_PROSE)) dropAttr(prev, ATTR_AG_INTERIM_PROSE);
      if (!desiredFinal.has(prev) && hasAttr(prev, ATTR_AG_FINAL_BRIEF)) dropAttr(prev, ATTR_AG_FINAL_BRIEF);
      if (!desiredInterim.has(prev) && !desiredFinal.has(prev)) hierarchyRoots.delete(prev);
    }
    for (const el of desiredInterim) {
      if (readAttr(el, ATTR_AG_INTERIM_PROSE) !== 'true') writeAttr(el, ATTR_AG_INTERIM_PROSE, 'true');
      if (hasAttr(el, ATTR_AG_FINAL_BRIEF)) dropAttr(el, ATTR_AG_FINAL_BRIEF);
      hierarchyRoots.add(el);
    }
    for (const el of desiredFinal) {
      if (readAttr(el, ATTR_AG_FINAL_BRIEF) !== 'true') writeAttr(el, ATTR_AG_FINAL_BRIEF, 'true');
      if (hasAttr(el, ATTR_AG_INTERIM_PROSE)) dropAttr(el, ATTR_AG_INTERIM_PROSE);
      hierarchyRoots.add(el);
    }
  }

  function teardownEvidence() {
    cancelPendingScrollAnchors();
    for (const root of Array.from(activeRoots)) restoreRoot(root);
    if (hasDocument() && document.querySelectorAll) {
      pageElements(`[${ATTR_AG_EVIDENCE_FOLDED}]`).forEach((root) => restoreRoot(root));
      pageElements(`[${ATTR_AG_EVIDENCE_CHROME}]`).forEach((el) => dropAttr(el, ATTR_AG_EVIDENCE_CHROME));
      pageElements(`[${ATTR_AG_EVIDENCE_TAIL}]`).forEach((el) => dropAttr(el, ATTR_AG_EVIDENCE_TAIL));
      pageElements(`.${UI_AG_EVIDENCE_FOLD_BAR}`).forEach((el) => el.remove());
    }
    activeRoots.clear();
    cleanRoots = new WeakMap();
  }

  function teardown() {
    teardownEvidence();
    clearHierarchyFlags();
  }

  function sync({ activeLastTurns = null, compactMode = false } = {}) {
    if (disposed) return;
    if (!hasDocument() || !document.querySelectorAll) return;
    const candidates = pageElements(ROOT_SEL), eligible = [];
    for (let i = 0; i < candidates.length; i += 1) {
      const root = candidates[i];
      if (nearest(root, EXCLUDE_ROOT_ANCESTOR_SEL)) continue;
      if (nearest(root.parentElement, ROOT_SEL)) continue;
      eligible.push(root);
    }
    syncInterimHierarchy(eligible, activeLastTurns, Boolean(compactMode));
    if (!enabledFn()) {
      teardownEvidence();
      return;
    }
    for (const prevRoot of Array.from(activeRoots)) {
      if (!prevRoot || !prevRoot.isConnected) activeRoots.delete(prevRoot);
    }
    const hasActiveTurns = Boolean(activeLastTurns && activeLastTurns.size);
    for (let i = 0; i < eligible.length; i += 1) {
      const root = eligible[i];
      const isStreaming = Boolean(hasActiveTurns && activeLastTurns.has(nearest(root, SEL_AGENT_RESPONSE)));
      syncRoot(root, isStreaming, false);
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    teardown();
  }

  return { sync, invalidateNode, teardown, dispose };
}
