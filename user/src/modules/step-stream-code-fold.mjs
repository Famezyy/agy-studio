/**
 * Long Code Block Folding & Sticky Headers for conversation step streams.
 * Pure-DOM with descendant/text-length metric caching
 * so streaming wrapper-div code blocks never freeze below the 40-line fold threshold.
 */
import { isCallable } from '../../../studio/core/env.mjs';
import { appendNode, bindEvent, dropAttr, findAll, findOne, hasAttr, nearest, newElement, pageElements, readAttr, rectOf, stopEvent, writeAttr, ATTR_AG_I18N_IGNORE, ATTR_ARIA_LABEL, SEL_AGENT_RESPONSE } from '../../../studio/core/dom.mjs';
import { svgEl } from '../../../studio/shared/dom-kit.mjs';

const ATTR_AG_CODE_COLLAPSED = 'data-ag-code-collapsed';
const ATTR_AG_CODE_LONG = 'data-ag-code-long';
const ATTR_AG_CODE_WRAP = 'data-ag-code-wrap';
const SEL_AG_CODE_WRAP = '[data-ag-code-wrap]';
const SEL_SCOPE_DIV_P_3_DIV_CODE_BLOCK = ':scope > div.p-3 > div.code-block';
const UI_AG_CODE_FOLD_BAR = 'ag-code-fold-bar';


const CODE_FOLD_MIN_LINES = 40;
const CODE_FOLD_KEYS_MAX = 300;

function createCodeFoldChevronSvg() {
  return svgEl(
    'svg',
    { width: '14', height: '14', viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
    svgEl('path', {
      d: 'M4 6L8 10L12 6', stroke: 'currentColor', 'stroke-width': '1.6', 'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    })
  );
}

function hashTextFnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

function findNativeCodeBlocks() {
  const blocks = [];
  const codeEls = pageElements('div.code-block');
  for (const codeEl of codeEls) {
    if (codeEl.classList.contains('overflow-y-auto')) continue;
    const body = codeEl.parentElement;
    if (!body || !body.classList || !body.classList.contains('p-3')) continue;
    const wrap = body.parentElement;
    if (!wrap) continue;
    const header = wrap.firstElementChild;
    if (!header || header === body || !header.classList) continue;
    if (!header.classList.contains('min-h-7') || !header.classList.contains('border-b')) continue;
    blocks.push({ wrap, header, body, codeEl });
  }
  return blocks;
}

function findCodeBlockScrollContainer(el) {
  let cur = el ? el.parentElement : null;
  for (let i = 0; i < 25 && cur && cur !== document.documentElement; i += 1, cur = cur.parentElement) {
    if (typeof getComputedStyle === 'function') {
      const ov = getComputedStyle(cur).overflowY;
      if (ov === 'auto' || ov === 'scroll') return cur;
    }
  }
  return null;
}

export function createCodeFoldController({ FEAT, L, hasDomInvalidator }) {
  const hasDomInvalidatorFn = isCallable(hasDomInvalidator) ? hasDomInvalidator : () => false;
  const codeFoldUserState = new Map();
  let codeBlockMetricCache = new WeakMap();

  function getCodeBlockMetrics(header, codeEl, { isActive = false } = {}) {
    if (!codeEl) return { lines: 0, key: '' };
    const langEl = header && header.firstElementChild;
    const lang = langEl && langEl.textContent ? langEl.textContent.trim() : '';
    const childCount = codeEl.childNodes ? codeEl.childNodes.length : 0;
    const firstNode = codeEl.firstChild;
    const lastNode = codeEl.lastChild;
    const cached = codeBlockMetricCache.get(codeEl);
    const trustInvalidator = Boolean(hasDomInvalidatorFn() && !isActive);
    const baseMatch = Boolean(
      cached && cached.lang === lang && cached.childCount === childCount && cached.firstNode === firstNode &&
        cached.lastNode === lastNode
    );
    if (
      trustInvalidator && baseMatch &&
      (cached.descCount > 0 || (firstNode && firstNode.nodeType === 3 && firstNode.nodeValue === cached.singleText) || (childCount === 0 && cached.textLen === 0))
    ) { return cached; }
    const descCount = codeEl.getElementsByTagName ? codeEl.getElementsByTagName('*').length : 0;
    const textLen = (codeEl.textContent || '').length;
    if (
      !trustInvalidator && baseMatch && cached.descCount === descCount && cached.textLen === textLen &&
      (descCount > 0 || (firstNode && firstNode.nodeType === 3 && firstNode.nodeValue === cached.singleText))
    ) { return cached; }
    const lineNodes = findAll(codeEl, '.code-line');
    const txt = codeEl.textContent || '';
    const lines = lineNodes.length > 0 ? lineNodes.length : txt ? txt.split('\n').length : 0;
    const key = `${lang}|${txt.length}|${hashTextFnv1a(txt)}`;
    const next = {
      lang,
      childCount,
      firstNode,
      lastNode,
      descCount,
      textLen,
      singleText: descCount === 0 && firstNode && firstNode.nodeType === 3 ? firstNode.nodeValue : undefined,
      lines,
      key,
    };
    codeBlockMetricCache.set(codeEl, next);
    return next;
  }

  function rememberCodeFoldState(key, stateVal) {
    if (codeFoldUserState.has(key)) codeFoldUserState.delete(key);
    codeFoldUserState.set(key, stateVal);
    if (codeFoldUserState.size > CODE_FOLD_KEYS_MAX) {
      codeFoldUserState.delete(codeFoldUserState.keys().next().value);
    }
  }

  function onCodeFoldClick(e) {
    stopEvent(e);
    const trigger = e.currentTarget;
    const wrap = trigger && trigger.closest ? nearest(trigger, SEL_AG_CODE_WRAP) : null;
    if (wrap) toggleCodeFold(wrap);
  }

  function syncSingleCodeBlock(wrap, header, codeEl, opts = undefined) {
    if (!wrap || !header || !codeEl) return;
    if (readAttr(wrap, ATTR_AG_CODE_WRAP) !== 'true') { writeAttr(wrap, ATTR_AG_CODE_WRAP, 'true'); }
    const { lines, key } = getCodeBlockMetrics(header, codeEl, opts);
    if (lines >= CODE_FOLD_MIN_LINES) {
      if (readAttr(wrap, ATTR_AG_CODE_LONG) !== 'true') { writeAttr(wrap, ATTR_AG_CODE_LONG, 'true'); }
      const collapsed = codeFoldUserState.get(key) !== 'expanded';
      const nextAttr = collapsed ? 'true' : 'false';
      if (readAttr(wrap, ATTR_AG_CODE_COLLAPSED) !== nextAttr) {
        writeAttr(wrap, ATTR_AG_CODE_COLLAPSED, nextAttr);
      }

      let toggleBtn = findOne(header, '.ag-code-fold-toggle');
      if (!toggleBtn) {
        toggleBtn = newElement('button');
        toggleBtn.type = 'button';
        toggleBtn.className =
          'ag-code-fold-toggle appearance-none bg-transparent border-0 p-0 cursor-pointer text-secondary-foreground hover:text-foreground transition-colors';
        writeAttr(toggleBtn, ATTR_AG_I18N_IGNORE, '1');
        appendNode(toggleBtn, createCodeFoldChevronSvg());
        bindEvent(toggleBtn, 'click', onCodeFoldClick);
        const btnGroup =
          header.lastElementChild && header.lastElementChild !== header.firstElementChild
            ? header.lastElementChild
            : header;
        btnGroup.insertBefore(toggleBtn, btnGroup.firstChild);
      }
      const toggleLabel = collapsed ? L('展开代码', 'Expand code') : L('收起代码', 'Collapse code');
      if (readAttr(toggleBtn, ATTR_ARIA_LABEL) !== toggleLabel) { writeAttr(toggleBtn, ATTR_ARIA_LABEL, toggleLabel); }
      if (readAttr(toggleBtn, 'title') !== toggleLabel) { writeAttr(toggleBtn, 'title', toggleLabel); }

      let bar = null;
      for (const ch of wrap.children) {
        if (ch.classList && ch.classList.contains(UI_AG_CODE_FOLD_BAR)) { bar = ch; break; }
      }
      if (!bar) {
        bar = newElement('button');
        bar.type = 'button';
        bar.className = UI_AG_CODE_FOLD_BAR;
        writeAttr(bar, ATTR_AG_I18N_IGNORE, '1');
        bindEvent(bar, 'click', onCodeFoldClick);
        appendNode(wrap, bar);
      }
      const barText = collapsed
        ? L(`展开全部 · 共 ${lines} 行`, `Show all ${lines} lines`)
        : L('收起代码', 'Collapse code');
      if (bar.textContent !== barText) { bar.textContent = barText; }
    } else {
      if (hasAttr(wrap, ATTR_AG_CODE_LONG)) dropAttr(wrap, ATTR_AG_CODE_LONG);
      if (hasAttr(wrap, ATTR_AG_CODE_COLLAPSED)) dropAttr(wrap, ATTR_AG_CODE_COLLAPSED);
      findAll(header, '.ag-code-fold-toggle').forEach((n) => n.remove());
      for (const ch of Array.from(wrap.children)) {
        if (ch.classList && ch.classList.contains(UI_AG_CODE_FOLD_BAR)) ch.remove();
      }
    }
  }

  function toggleCodeFold(wrap) {
    const header = wrap.firstElementChild;
    const codeEl = findOne(wrap, SEL_SCOPE_DIV_P_3_DIV_CODE_BLOCK);
    if (!header || !codeEl) return;
    const { key } = getCodeBlockMetrics(header, codeEl);
    const nextCollapsed = readAttr(wrap, ATTR_AG_CODE_COLLAPSED) !== 'true';
    rememberCodeFoldState(key, nextCollapsed ? 'collapsed' : 'expanded');
    syncSingleCodeBlock(wrap, header, codeEl);
    if (nextCollapsed) {
      try {
        const scroller = findCodeBlockScrollContainer(wrap);
        const minTop = scroller ? rectOf(scroller).top : 0;
        if (rectOf(wrap).top < minTop) { wrap.scrollIntoView({ block: 'start', behavior: 'auto' }); }
      } catch {}
    }
  }

  function syncCodeBlocks(activeLastTurns = null) {
    if (!FEAT.codeFold) return;
    const hasActiveTurns = Boolean(activeLastTurns && activeLastTurns.size);
    for (const { wrap, header, codeEl } of findNativeCodeBlocks()) {
      const isActive = Boolean(hasActiveTurns && activeLastTurns.has(nearest(wrap, SEL_AGENT_RESPONSE)));
      syncSingleCodeBlock(wrap, header, codeEl, { isActive });
    }
  }

  function invalidateCodeBlock(node) {
    const el = node && node.nodeType === 1 ? node : node && node.parentElement;
    if (!el || !el.closest) return;
    const codeEl = nearest(el, 'div.code-block');
    if (codeEl) { codeBlockMetricCache.delete(codeEl); return; }
    const wrap = nearest(el, SEL_AG_CODE_WRAP);
    if (wrap) {
      const inner = findOne(wrap, SEL_SCOPE_DIV_P_3_DIV_CODE_BLOCK);
      if (inner) codeBlockMetricCache.delete(inner);
    }
  }

  function teardownCodeBlocks() {
    codeBlockMetricCache = new WeakMap();
    pageElements(SEL_AG_CODE_WRAP).forEach((wrap) => {
      dropAttr(wrap, ATTR_AG_CODE_WRAP);
      dropAttr(wrap, ATTR_AG_CODE_LONG);
      dropAttr(wrap, ATTR_AG_CODE_COLLAPSED);
    });
    pageElements('.ag-code-fold-toggle, .ag-code-fold-bar').forEach((el) => el.remove());
  }

  return { getCodeBlockMetrics, syncCodeBlocks, invalidateCodeBlock, teardownCodeBlocks };
}
