/**
 * Shared composer DOM queries, Pure-DOM element builder, workspace URI decoding,
 * bounded LRU/generation-guarded RPC caches, persisted dismiss stores, and timer bags
 * for Desktop Autonomy Dock & composer modules.
 */
import {
  nearest, pageElement, pageElements, ATTR_CASCADE_ID, SEL_BUTTON_INPUT_CANCEL_BUTTON,
  SEL_CONVERSATION_ROW_SIDEBAR_SELECTED_TRUE, SEL_CONVERSATION_VIEW, SEL_ID_ANTIGRAVITY_AGENT_SIDE_PANEL_INPUT_BOX,
  markOwn, findAll, findOne, reactFiberKey, readAttr, ATTR_ARIA_LABEL, ATTR_TESTID, SEL_CONVERSATION_VIEW_AGENT_INPUT_BOX,
  SEL_LEXICAL_EDITOR_TRUE,
} from './dom.mjs';
import { getActiveRouteCid, visitHostFibers, providerValues, extractWorkspaceRootFromSummary, loadJsonSet, saveJson, hasDocument, hasWindow, isCallable } from './env.mjs';
import { h } from '../../studio/shared/dom-kit.mjs';
import { isValidCascadeId } from '../../studio/shared/context-limit.mjs';

const SEND_BUTTON_SELECTOR =
  '.agy-composer-footer button[data-testid="input-send-button"]:not(:disabled), ' +
  '.agy-composer-footer button[data-testid="send-button"]:not(:disabled), ' +
  '.agy-composer-footer button[aria-label="Send"]:not(:disabled), ' +
  '.agy-composer-footer button[aria-label="Send message"]:not(:disabled), ' +
  '.agy-composer-footer button[aria-label*="发送"]:not(:disabled), ' +
  '.agy-composer-footer button[data-tooltip-id*="send"]:not([data-tooltip-id*="record"]):not([data-tooltip-id*="cancel"]):not(:disabled)';

export function getMainComposerBox(doc = hasDocument() ? document : null) {
  if (!doc) return null;
  return (
    doc.getElementById?.('antigravity.agentSidePanelInputBox') || findOne(doc, SEL_CONVERSATION_VIEW_AGENT_INPUT_BOX) || null
  );
}

export function isComposerEditorEmpty(box = getMainComposerBox()) {
  const editor = findOne(box, SEL_LEXICAL_EDITOR_TRUE);
  if (!editor) return true;
  return (editor.textContent || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim().length === 0;
}

export function getActiveCascadeId(useWatched = true) {
  if (hasWindow()) {
    const routeCid = getActiveRouteCid();
    if (routeCid) return routeCid;
    const pathname = window.location?.pathname;
    if (typeof pathname === 'string') {
      try {
        const q = new URLSearchParams(window.location?.search || '').get('cascadeId');
        if (isValidCascadeId(q)) return q;
      } catch {}
      if (pathname === '/' || pathname === '') return '';
    }
  }
  const sel = hasDocument() ? pageElement(SEL_CONVERSATION_ROW_SIDEBAR_SELECTED_TRUE) : null;
  const cid = readAttr(sel, ATTR_CASCADE_ID);
  if (isValidCascadeId(cid)) return cid;
  return useWatched && hasWindow() ? window.__ag_watched_cascade_id || '' : '';
}

export function getActiveInputBox(anchor) {
  if (!hasDocument()) return null;
  const selector = SEL_ID_ANTIGRAVITY_AGENT_SIDE_PANEL_INPUT_BOX;
  const viewBox = el => findOne(nearest(el, SEL_CONVERSATION_VIEW), selector);
  const anchored = nearest(anchor, selector) || viewBox(anchor);
  if (anchored) return anchored;
  const boxes = pageElements(selector);
  if (boxes.length <= 1) return boxes[0] || null;
  const focused = viewBox(document.activeElement);
  if (focused) return focused;
  const cid = getActiveCascadeId();
  if (cid) { for (const box of boxes) if (readAttr(nearest(box, SEL_CONVERSATION_VIEW), ATTR_CASCADE_ID) === cid) return box; }
  return boxes[0];
}

function agentProps(box, depth) {
  return visitHostFibers(depth, ({ memoizedProps: props }) => isCallable(props?.handleSubmit) && props, box, { ancestors: true });
}
export const discoverAgentInputProps = anchor => agentProps(getActiveInputBox(anchor), 45);
export const findAgentHandleSubmit = (box, maxDepth = 12) => agentProps(box, maxDepth)?.handleSubmit || null;

export function discoverComposerContextFromInputBox(anchor) {
  return visitHostFibers(45, fiber => { for (const value of providerValues(fiber)) if (value?.inputBoxRef) return value; }, getActiveInputBox(anchor), { ancestors: true });
}

export function isPaneCurrentlyRunning(props = discoverAgentInputProps()) {
  if (typeof props?.isRunning === 'boolean') return props.isRunning;
  return hasDocument() ? Boolean(pageElement(SEL_BUTTON_INPUT_CANCEL_BUTTON)) : false;
}

export function findComposerSendButton(box, { allowFallback = false } = {}) {
  if (!box) return null;
  const direct = findOne(box, SEND_BUTTON_SELECTOR) || null;
  if (direct || !allowFallback) return direct;
  const rightBtns = Array.from(findAll(box, '.agy-composer-footer > div:last-child button') || []);
  const last = rightBtns[rightBtns.length - 1];
  if (!last || last.disabled) return null;
  const tid = readAttr(last, ATTR_TESTID) || '';
  const aria = (readAttr(last, ATTR_ARIA_LABEL) || '').toLowerCase();
  if (tid === 'input-cancel-button' || tid === 'voice-start-button' || tid === 'permissions-selector-trigger') { return null; }
  if (aria.includes('record') || aria.includes('voice') || aria.includes('cancel')) return null;
  return last;
}

export function insertComposerText(box, text) {
  const editor = findOne(box, SEL_LEXICAL_EDITOR_TRUE);
  if (!box || !editor) return null;
  try {
    editor.focus();
    const sel = hasWindow() ? window.getSelection?.() : null;
    if (sel && hasDocument()) {
      const range = document.createRange();
      range.selectNodeContents(editor);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    if (hasDocument()) { document.execCommand('insertText', false, text); }
  } catch {}
  return editor;
}

export { decodeFileUri, extractWorkspaceRootFromSummary } from './env.mjs';

export function detectComposerWorkspaceRoot(cid, box = getMainComposerBox()) {
  if (!cid || !box) return '';
  const fk = reactFiberKey(box);
  let cur = fk ? box[fk] : null;
  for (let d = 0; d < 32 && cur; d += 1, cur = cur.return) {
    for (let dep = cur.dependencies?.firstContext; dep; dep = dep.next) {
      const sum = dep.memoizedValue?.store?.getState?.()?.trajectorySummaries?.summaries?.[cid];
      const decoded = extractWorkspaceRootFromSummary(sum);
      if (decoded) return decoded;
    }
  }
  return '';
}

export function createBoundedMapCache(maxSize = 48) {
  const map = new Map();
  return {
    get: (key) => (key ? map.get(key) : undefined), has: (key) => Boolean(key && map.has(key)),
    set(key, val) {
      if (!key) return;
      if (map.has(key)) map.delete(key);
      map.set(key, val);
      if (map.size > maxSize) { const oldest = map.keys().next().value; if (oldest !== undefined) map.delete(oldest); }
    },
    delete: (key) => (key ? map.delete(key) : false), clear: () => map.clear(), get size() { return map.size; },
  };
}

export function createGenerationRpcGuard({ maxSize = 48 } = {}) {
  const cache = createBoundedMapCache(maxSize);
  let seq = 0;
  return {
    get: (key) => (key ? cache.get(key) || null : null), set: (key, entry) => cache.set(key, entry),
    patch(key, updater) {
      const cur = key ? cache.get(key) : null;
      if (!cur) return null;
      const next = isCallable(updater) ? updater(cur) : { ...cur, ...updater };
      if (next) cache.set(key, next);
      return next;
    },
    delete: (key) => cache.delete(key),
    begin(key, { force = false, ttlMs = 0, extra = null } = {}) {
      if (!key) return null;
      const prev = cache.get(key) || null;
      if (!force && prev && (prev.inFlight || (ttlMs > 0 && Date.now() - prev.ts < ttlMs))) { return null; }
      const gen = ++seq;
      cache.set(key, { ts: prev?.ts || 0, reqGen: gen, inFlight: true, data: prev?.data || null, ...(extra || {}), });
      return gen;
    },
    isCurrent(key, gen) {
      const cur = key ? cache.get(key) : null;
      return Boolean(cur && cur.reqGen === gen);
    },
    finish(key, gen, { ok = false, data, keepDataOnFail = true, patch = null } = {}) {
      const cur = key ? cache.get(key) : null;
      if (!cur || cur.reqGen !== gen) return false;
      cache.set(key, {
        ...cur,
        inFlight: false,
        ...(ok ? { data, ts: Date.now() } : keepDataOnFail ? {} : { data: null }),
        ...(patch || {}),
      });
      return true;
    },
    invalidate(key, extra = null) {
      const cur = key ? cache.get(key) : null;
      if (!cur) return;
      seq += 1;
      cache.set(key, { ...cur, reqGen: 0, inFlight: false, data: null, ...(extra || {}) });
    },
    bump: () => ++seq,
    clear() {
      seq += 1;
      cache.clear();
    },
  };
}

export function createDismissedStore(storageKey, maxItems = 120) {
  const set = loadJsonSet(storageKey);
  set.delete('');
  const persist = () => saveJson(storageKey, [...set].slice(-maxItems));
  return {
    has: (key) => Boolean(key && set.has(key)),
    add: (key) => { if (key) set.add(key); },
    delete: (key) => { if (key) set.delete(key); },
    mark(key) { if (key) { set.add(key); persist(); } },
    persist,
  };
}

export function createTimerBag(isDisposed = () => false) {
  const named = new Map(), bag = new Set();
  const clear = (name) => { const id = named.get(name); if (id) { clearTimeout(id); named.delete(name); } };
  return {
    has: (name) => named.has(name), clear,
    schedule(name, fn, ms) {
      clear(name);
      if (isDisposed()) return 0;
      const id = setTimeout(() => { if (named.get(name) === id) named.delete(name); if (!isDisposed()) fn(); }, ms);
      named.set(name, id);
      return id;
    },
    after(fn, ms) {
      if (isDisposed()) return 0;
      const id = setTimeout(() => { bag.delete(id); if (!isDisposed()) fn(); }, ms);
      bag.add(id);
      return id;
    },
    wait(ms) {
      if (ms <= 0 || isDisposed()) return Promise.resolve();
      return new Promise((resolve) => { const id = setTimeout(() => { bag.delete(id); resolve(); }, ms); bag.add(id); });
    },
    clearAll() {
      for (const id of named.values()) clearTimeout(id);
      named.clear();
      for (const id of bag) clearTimeout(id);
      bag.clear();
    },
  };
}

export function makeOwnEl(tag, className, text, attrs = null) {
  const props = attrs ? { ...attrs } : {};
  if (className) props.className = className;
  if (tag === 'button' && props.type === undefined) props.type = 'button';
  const el = text !== undefined && text !== null ? h(tag, props, String(text)) : h(tag, props);
  return markOwn(el);
}
