/**
 * Reversible DOM Quarantine for hallucinated `<SYSTEM_MESSAGE>` EOS role-crossover tails.
 * zero React Fiber childList breakage:
 * - Mutates `Text.nodeValue` reversibly (tracked in WeakMap, restored on expand/teardown/dispose).
 * - Hides trailing leaked elements via `data-ag-leak-tail="true"` + CSS.
 * - Appends at most one `[data-maga-own="1"]` toggle button at the end of the markdown root.
 */
import { asText, hasDocument, isCallable } from '../../../studio/core/env.mjs';
import { appendNode, bindEvent, dropAttr, findAll, findOne, hasAttr, nearest, newElement, pageElements, readAttr, stopEvent, writeAttr, ATTR_AG_I18N_IGNORE, ATTR_ARIA_EXPANDED, ATTR_MAGA_OWN, SEL_AGENT_RESPONSE, SEL_LEXICAL_EDITOR_TRUE, SEL_SYSTEM_MESSAGE_ROW, SEL_THINKING_COLLAPSIBLE_TRIGGER_DIV, SEL_TOOL_GROUP_COLLAPSIBLE_DIV, SEL_USER_MESSAGE_CONTENT } from '../../../studio/core/dom.mjs';
import { findDomHallucinatedSystemTextIndex, isBareRoleOnlyText } from '../../../studio/shared/eos-leak-guard.mjs';

const ATTR_AG_LEAK_COLLAPSED = 'data-ag-leak-collapsed';
const ATTR_AG_LEAK_QUARANTINED = 'data-ag-leak-quarantined';
const ATTR_AG_LEAK_TAIL = 'data-ag-leak-tail';
const UI_AG_LEAK_FOLD_BAR = 'ag-leak-fold-bar';


const ROOT_SEL = '[data-testid="planner-response-text"], [data-markdown-root]';
const EXCLUDE_ROOT_ANCESTOR_SEL = [
  SEL_USER_MESSAGE_CONTENT,
  '.agy-user-bubble',
  SEL_SYSTEM_MESSAGE_ROW,
  SEL_THINKING_COLLAPSIBLE_TRIGGER_DIV,
  SEL_TOOL_GROUP_COLLAPSIBLE_DIV,
  '[contenteditable="true"]',
  SEL_LEXICAL_EDITOR_TRUE,
  '[data-maga-own]',
].join(', ');
const SKIP_WALK_TAGS = new Set([
  'CODE', 'PRE', 'KBD', 'SAMP', 'BLOCKQUOTE', 'TD', 'TH', 'SCRIPT', 'STYLE', 'SVG', 'TEXTAREA', 'INPUT',
]);
const BR_SPLIT_OPEN_TAG_RE = /<SYSTEM_MESSAGE>[ \t]*$/i;
const BR_SPLIT_NEXT_ENVELOPE_RE =
  /^[ \t]*\[(?:Message\]\s+timestamp=\d{4}-\d{2}-\d{2}T|board\]\s+the latest message is\b)/i;
const BARE_ROLE_SUFFIX_RE = /(?:^|[\r\n])[ \t]*(?:user|system|model|assistant)[ \t]*[\r\n]*$/i;
const SOFT_ROLE_SUFFIX_RE = /(?:[。！？.!?）】\]])\s+(?:user|system|model|assistant)[ \t]*$/i;
const VISIBLE_LEAF_TAGS = new Set([
  'CODE', 'PRE', 'KBD', 'SAMP', 'IMG', 'SVG', 'HR', 'TABLE', 'VIDEO', 'CANVAS', 'IFRAME',
]);
const BARE_ROLE_BLOCK_TAGS = new Set(['P', 'DIV']);

export function createEosLeakQuarantine({ isEnabled, L, hasDomInvalidator } = {}) {
  const enabledFn = isCallable(isEnabled) ? isEnabled : () => true;
  const loc = typeof L === 'function' ? L : (zh, en) => en ?? zh;
  const hasDomInvalidatorFn = isCallable(hasDomInvalidator) ? hasDomInvalidator : () => false;

  let disposed = false;
  const textEdits = new WeakMap();
  const userExpanded = new WeakMap();
  const rootRecords = new WeakMap();
  let cleanRoots = new WeakMap();
  const activeRoots = new Set();

  function invalidateNode(node) {
    const el = node && node.nodeType === 1 ? node : node && node.parentElement;
    if (!el || !el.closest) return;
    const root = nearest(el, ROOT_SEL);
    if (root) cleanRoots.delete(root);
  }

  function readLogicalText(node) {
    const cur = node.nodeValue ?? '';
    const rec = textEdits.get(node);
    if (!rec) return cur;
    if (cur === rec.written) return rec.orig;
    // React overwrote nodeValue during streaming or re-render; adopt the live value.
    textEdits.delete(node);
    return cur;
  }

  function applyTrimmedText(node, orig, trimmed) {
    textEdits.set(node, { orig, written: trimmed });
    if (node.nodeValue !== trimmed) { node.nodeValue = trimmed; }
  }

  function restoreTextNode(node) {
    const rec = textEdits.get(node);
    if (!rec) return;
    if (node.nodeValue === rec.written && rec.written !== rec.orig) { node.nodeValue = rec.orig; }
    textEdits.delete(node);
  }

  function collectEligibleTextNodes(root) {
    const out = [];
    const walk = (node) => {
      for (let ch = node.firstChild; ch; ch = ch.nextSibling) {
        if (ch.nodeType === 3) { out.push(ch); } else if (ch.nodeType === 1) {
          if (hasAttr(ch, ATTR_MAGA_OWN) || SKIP_WALK_TAGS.has(ch.tagName)) continue;
          walk(ch);
        }
      }
    };
    walk(root);
    return out;
  }

  function findBrSplitSystemEnvelopeIndex(tNode, orig) {
    if (!orig || !orig.includes('<SYSTEM_MESSAGE>')) { return { matched: false, index: -1 }; }
    const openMatch = BR_SPLIT_OPEN_TAG_RE.exec(orig);
    if (!openMatch) { return { matched: false, index: -1 }; }
    let seenBr = false;
    let sib = tNode.nextSibling;
    while (sib) {
      if (sib.nodeType === 1 && sib.tagName === 'BR') {
        seenBr = true;
        sib = sib.nextSibling;
        continue;
      }
      if (sib.nodeType === 3 && readLogicalText(sib).trim() === '') { sib = sib.nextSibling; continue; }
      break;
    }
    if (!seenBr || !sib) { return { matched: false, index: -1 }; }
    let nextText = '';
    if (sib.nodeType === 3) { nextText = readLogicalText(sib); } else if (
      sib.nodeType === 1 && !SKIP_WALK_TAGS.has(sib.tagName) && !hasAttr(sib, ATTR_MAGA_OWN) &&
      !findOne(sib, 'code, pre, kbd, samp, blockquote, td, th, [data-maga-own]')
    ) { nextText = sib.textContent || ''; }
    if (!BR_SPLIT_NEXT_ENVELOPE_RE.test(nextText)) { return { matched: false, index: -1 }; }
    let idx = openMatch.index;
    const before = orig.slice(0, idx);
    const roleTail = before.match(BARE_ROLE_SUFFIX_RE);
    if (roleTail && roleTail.index !== undefined) { idx = roleTail.index; } else {
      const softRole = before.match(SOFT_ROLE_SUFFIX_RE);
      if (softRole && softRole.index !== undefined) { idx = softRole.index + 1; }
    }
    return { matched: true, index: idx };
  }

  function findFoldBar(root) {
    for (let ch = root.firstElementChild; ch; ch = ch.nextElementSibling) {
      if (ch.classList?.contains(UI_AG_LEAK_FOLD_BAR)) return ch;
    }
    return null;
  }

  function hasRemainingVisibleContent(container, hiddenTailEls, desiredTextMap) {
    for (let ch = container.firstChild; ch; ch = ch.nextSibling) {
      if (ch.nodeType === 3) {
        const eff = desiredTextMap.has(ch) ? desiredTextMap.get(ch).trimmed : readLogicalText(ch);
        if (eff.trim().length > 0) return true;
      } else if (ch.nodeType === 1) {
        if (hiddenTailEls.has(ch) || hasAttr(ch, ATTR_MAGA_OWN)) continue;
        if (ch.tagName === 'BR') continue;
        if (VISIBLE_LEAF_TAGS.has(ch.tagName)) return true;
        if (hasRemainingVisibleContent(ch, hiddenTailEls, desiredTextMap)) return true;
      }
    }
    return false;
  }

  function countHiddenLines(chunks) {
    let total = 0;
    for (const chunk of chunks) {
      const cleaned = asText(chunk).replace(/^(?:\r?\n)+|(?:\r?\n)+$/g, '');
      if (!cleaned) continue;
      total += cleaned.split(/\r?\n/).length;
    }
    return Math.max(1, total);
  }

  function restoreRoot(root) {
    if (!root) return;
    const rec = rootRecords.get(root);
    if (rec) {
      for (const tNode of rec.textNodes) restoreTextNode(tNode);
      for (const el of rec.tailEls) {
        if (hasAttr(el, ATTR_AG_LEAK_TAIL)) { dropAttr(el, ATTR_AG_LEAK_TAIL); }
      }
      rootRecords.delete(root);
    }
    if (root.querySelectorAll) {
      findAll(root, '[data-ag-leak-tail]').forEach((el) => dropAttr(el, ATTR_AG_LEAK_TAIL));
      findAll(root, '.ag-leak-fold-bar').forEach((el) => el.remove());
    }
    if (hasAttr(root, ATTR_AG_LEAK_QUARANTINED)) { dropAttr(root, ATTR_AG_LEAK_QUARANTINED); }
    if (hasAttr(root, ATTR_AG_LEAK_COLLAPSED)) { dropAttr(root, ATTR_AG_LEAK_COLLAPSED); }
    cleanRoots.delete(root);
    activeRoots.delete(root);
  }

  function syncRoot(root, isTail = false) {
    if (disposed || !root || !root.isConnected) return;
    const wasQuarantined = readAttr(root, ATTR_AG_LEAK_QUARANTINED) === 'true';
    const trustInvalidator = Boolean(hasDomInvalidatorFn());
    const markClean = () => {
      if (!isTail && trustInvalidator) cleanRoots.set(root, { n: root.childNodes.length, f: root.firstChild, l: root.lastChild });
    };

    if (!wasQuarantined) {
      if (!isTail && trustInvalidator) {
        const snap = cleanRoots.get(root);
        if (snap && snap.n === root.childNodes.length && snap.f === root.firstChild && snap.l === root.lastChild) return;
      }
      const rawAll = root.textContent || '';
      if (!rawAll.includes('<SYSTEM_MESSAGE>') && !rawAll.includes('not actually sent by the user')) {
        markClean();
        return;
      }
    }

    const textNodes = collectEligibleTextNodes(root);
    let matchNode = null;
    let matchOrig = '';
    let matchIndex = -1;

    for (const tNode of textNodes) {
      const orig = readLogicalText(tNode);
      const hit = findDomHallucinatedSystemTextIndex(orig);
      if (hit.matched) {
        matchNode = tNode;
        matchOrig = orig;
        matchIndex = hit.index;
        break;
      }
      const brHit = findBrSplitSystemEnvelopeIndex(tNode, orig);
      if (brHit.matched) {
        matchNode = tNode;
        matchOrig = orig;
        matchIndex = brHit.index;
        break;
      }
    }

    if (!matchNode) {
      if (wasQuarantined || rootRecords.has(root)) { restoreRoot(root); userExpanded.delete(root); }
      markClean();
      return;
    }
    cleanRoots.delete(root);

    const desiredTextMap = new Map();
    const tailEls = new Set();
    const hiddenChunks = [];

    const prefixBeforeMatch = matchOrig.slice(0, matchIndex);
    const trimmedMatch = prefixBeforeMatch.trimEnd();
    desiredTextMap.set(matchNode, { orig: matchOrig, trimmed: trimmedMatch });
    hiddenChunks.push(matchOrig.slice(matchIndex));

    // Handle `<br>`-split bare role lines immediately preceding the matched text node.
    if (prefixBeforeMatch.trim().length === 0) {
      const leadingBrs = [];
      let cursor = matchNode.previousSibling;
      while (cursor) {
        if (cursor.nodeType === 1 && cursor.tagName === 'BR') {
          leadingBrs.push(cursor);
          cursor = cursor.previousSibling;
          continue;
        }
        if (cursor.nodeType === 3 && readLogicalText(cursor).trim() === '') {
          cursor = cursor.previousSibling;
          continue;
        }
        break;
      }
      for (const br of leadingBrs) { tailEls.add(br); }
      if (cursor && cursor.nodeType === 3) {
        const prevOrig = readLogicalText(cursor);
        if (isBareRoleOnlyText(prevOrig)) {
          desiredTextMap.set(cursor, { orig: prevOrig, trimmed: '' });
          hiddenChunks.unshift(prevOrig);
          let beforeRole = cursor.previousSibling;
          while (beforeRole) {
            if (beforeRole.nodeType === 1 && beforeRole.tagName === 'BR') {
              tailEls.add(beforeRole);
              beforeRole = beforeRole.previousSibling;
              continue;
            }
            if (beforeRole.nodeType === 3 && readLogicalText(beforeRole).trim() === '') {
              beforeRole = beforeRole.previousSibling;
              continue;
            }
            break;
          }
        }
      }
    }

    // Walk up from matchNode to root, marking every following sibling in document order as leaked tail.
    let cur = matchNode;
    while (cur && cur !== root) {
      for (let sib = cur.nextSibling; sib; sib = sib.nextSibling) {
        if (sib.nodeType === 1) {
          if (hasAttr(sib, ATTR_MAGA_OWN) || sib.classList?.contains(UI_AG_LEAK_FOLD_BAR)) { continue; }
          tailEls.add(sib);
          const sibTxt = sib.textContent || '';
          if (sibTxt) hiddenChunks.push(sibTxt);
        } else if (sib.nodeType === 3) {
          const sibOrig = readLogicalText(sib);
          if (sibOrig) { desiredTextMap.set(sib, { orig: sibOrig, trimmed: '' }); hiddenChunks.push(sibOrig); }
        }
      }
      cur = cur.parentNode;
    }

    // Hide container blocks that have zero remaining visible content before the leak.
    let topEmptyBlock = null;
    let anc = matchNode.parentElement;
    while (anc && anc !== root) {
      if (!hasRemainingVisibleContent(anc, tailEls, desiredTextMap)) {
        tailEls.add(anc);
        topEmptyBlock = anc;
        anc = anc.parentElement;
      } else { break; }
    }

    // Handle blank-line separated `<p>user</p>` immediately before an all-leaked block.
    if (topEmptyBlock) {
      const prevEl = topEmptyBlock.previousElementSibling;
      if (
        prevEl && BARE_ROLE_BLOCK_TAGS.has(prevEl.tagName) && !hasAttr(prevEl, ATTR_MAGA_OWN) &&
        !findOne(prevEl, 'code, pre, kbd, samp, blockquote, img, svg, table, [data-maga-own]') &&
        isBareRoleOnlyText(prevEl.textContent || '')
      ) {
        tailEls.add(prevEl);
        hiddenChunks.unshift(prevEl.textContent || '');
      }
    }

    const hiddenLines = countHiddenLines(hiddenChunks);
    const collapsed = userExpanded.get(root) !== true;
    const prevRec = rootRecords.get(root);

    const nextTrackedTextNodes = new Set();
    if (prevRec) {
      for (const oldNode of prevRec.textNodes) {
        if (!collapsed || !desiredTextMap.has(oldNode)) { restoreTextNode(oldNode); }
      }
    }
    for (const [tNode, entry] of desiredTextMap.entries()) {
      if (collapsed) {
        applyTrimmedText(tNode, entry.orig, entry.trimmed);
        nextTrackedTextNodes.add(tNode);
      } else { restoreTextNode(tNode); }
    }

    if (prevRec) {
      for (const oldEl of prevRec.tailEls) {
        if (!tailEls.has(oldEl) && hasAttr(oldEl, ATTR_AG_LEAK_TAIL)) { dropAttr(oldEl, ATTR_AG_LEAK_TAIL); }
      }
    }
    for (const el of tailEls) {
      if (readAttr(el, ATTR_AG_LEAK_TAIL) !== 'true') { writeAttr(el, ATTR_AG_LEAK_TAIL, 'true'); }
    }

    rootRecords.set(root, { textNodes: nextTrackedTextNodes, tailEls });
    activeRoots.add(root);

    if (readAttr(root, ATTR_AG_LEAK_QUARANTINED) !== 'true') { writeAttr(root, ATTR_AG_LEAK_QUARANTINED, 'true'); }
    const nextCollapsedAttr = collapsed ? 'true' : 'false';
    if (readAttr(root, ATTR_AG_LEAK_COLLAPSED) !== nextCollapsedAttr) {
      writeAttr(root, ATTR_AG_LEAK_COLLAPSED, nextCollapsedAttr);
    }

    let bar = findFoldBar(root);
    if (!bar) {
      bar = newElement('button');
      bar.type = 'button';
      bar.className = UI_AG_LEAK_FOLD_BAR;
      writeAttr(bar, ATTR_MAGA_OWN, '1');
      writeAttr(bar, ATTR_AG_I18N_IGNORE, '1');
      bindEvent(bar, 'click', (e) => {
        if (disposed) return;
        stopEvent(e);
        const isCurrentlyCollapsed = readAttr(root, ATTR_AG_LEAK_COLLAPSED) !== 'false';
        userExpanded.set(root, isCurrentlyCollapsed);
        syncRoot(root);
      });
      appendNode(root, bar);
    } else if (root.lastElementChild !== bar) { appendNode(root, bar); }

    const ariaExp = collapsed ? 'false' : 'true';
    if (readAttr(bar, ATTR_ARIA_EXPANDED) !== ariaExp) { writeAttr(bar, ATTR_ARIA_EXPANDED, ariaExp); }
    const label = collapsed
      ? loc(
          `已自动折叠越界系统消息幻觉（约 ${hiddenLines} 行）· 点击展开`,
          `Quarantined hallucinated system tail (~${hiddenLines} ${hiddenLines === 1 ? 'line' : 'lines'}) · Show`
        )
      : loc('收起越界系统消息幻觉', 'Hide hallucinated system tail');
    if (bar.textContent !== label) { bar.textContent = label; }
  }

  function teardown() {
    for (const root of Array.from(activeRoots)) { restoreRoot(root); }
    if (hasDocument() && document.querySelectorAll) {
      pageElements('[data-ag-leak-quarantined]').forEach((root) => restoreRoot(root));
      pageElements('[data-ag-leak-tail]').forEach((el) => dropAttr(el, ATTR_AG_LEAK_TAIL));
      pageElements('.ag-leak-fold-bar').forEach((el) => el.remove());
    }
    activeRoots.clear();
    cleanRoots = new WeakMap();
  }

  function sync({ activeLastTurns = null } = {}) {
    if (disposed) return;
    if (!enabledFn()) { teardown(); return; }
    if (!hasDocument() || !document.querySelectorAll) return;
    for (const prevRoot of Array.from(activeRoots)) {
      if (!prevRoot || !prevRoot.isConnected) { activeRoots.delete(prevRoot); }
    }
    const candidates = pageElements(ROOT_SEL);
    const eligible = [];
    const lastByScope = new Map();
    for (const root of candidates) {
      if (nearest(root, EXCLUDE_ROOT_ANCESTOR_SEL)) continue;
      if (nearest(root.parentElement, ROOT_SEL)) continue;
      eligible.push(root);
      const scope =
        nearest(root,
          '[data-testid="autoscroll-viewport"], [data-testid="conversation-view"], [data-testid="subagent-tab-conversation"]'
        ) || document;
      lastByScope.set(scope, root);
    }
    const tailRoots = new Set(lastByScope.values());
    const hasActiveTurns = Boolean(activeLastTurns && activeLastTurns.size);
    for (let i = 0; i < eligible.length; i += 1) {
      const root = eligible[i];
      const isTail =
        tailRoots.has(root) ||
        Boolean(hasActiveTurns && activeLastTurns.has(nearest(root, SEL_AGENT_RESPONSE)));
      syncRoot(root, isTail);
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    teardown();
  }

  return { sync, invalidateNode, teardown, dispose };
}
