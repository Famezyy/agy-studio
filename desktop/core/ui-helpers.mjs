/**
 * Shared Pure-DOM & lifecycle primitives for Studio signal controllers, composer bars,
 * and Overview/Project cards (`desktop/core/ui-helpers.mjs`).
 */
import { loadJson, saveJson, hasDocument, hasWindow, isCallable } from './env.mjs';
import { desktopRpc } from '../../studio/shared/rpc-client.mjs';
import {
  isRowFlexParent, setAttr, appendNode, bindEvent, elementById, pageElement, readAttr, unbindEvent, ATTR_ARIA_HIDDEN,
  SEL_OVERVIEW_PANEL, UI_AG_OV_SPINNING,
} from './dom.mjs';
import { svgEl } from '../../studio/shared/dom-kit.mjs';

export function dispatchWindowCustomEvent(name, detail) {
  if (!hasWindow() || !isCallable(window.dispatchEvent)) return false;
  const EventCtor = isCallable(window.CustomEvent) ? window.CustomEvent : typeof CustomEvent === 'function' ? CustomEvent : null;
  if (!EventCtor) return false;
  try { window.dispatchEvent(new EventCtor(name, { detail })); return true; } catch { return false; }
}

export function bindWindowEvent(name, handler, opts) {
  if (!hasWindow() || !isCallable(window.addEventListener)) return () => {};
  bindEvent(window, name, handler, opts);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    if (hasWindow() && isCallable(window.removeEventListener)) { unbindEvent(window, name, handler, opts); }
  };
}

export function bindVisibilityChange(handler) {
  if (!hasDocument() || !isCallable(document.addEventListener)) return () => {};
  bindEvent(document, 'visibilitychange', handler);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    if (hasDocument() && isCallable(document.removeEventListener)) { unbindEvent(document, 'visibilitychange', handler); }
  };
}

export function createSignalEmitter({ isDisposed, computeSig, onStateChange }) {
  let lastSig = '';
  const emit = (force = false, precomputedSig = null) => {
    if (isDisposed()) return;
    const sig = precomputedSig !== null ? precomputedSig : computeSig();
    if (!force && sig === lastSig) return;
    lastSig = sig;
    try { onStateChange?.(); } catch {}
  };
  const syncSig = (sig, deferToFlush) => { if (deferToFlush) lastSig = sig; else emit(false, sig); };
  return { emit, syncSig };
}

export function setBoundedMapEntry(map, key, val, maxEntries = 120) {
  if (!key) return;
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  if (map.size > maxEntries) { const oldest = map.keys().next().value; if (oldest !== undefined) map.delete(oldest); }
}

export function mountComposerTopBar(bar, mainBox, { stackBeforeId = '' } = {}) {
  const parent = mainBox.parentElement;
  const useParent = Boolean(parent && parent !== document.documentElement && !isRowFlexParent(parent));
  setAttr(bar, 'data-agy-mount', useParent ? 'outside' : 'inside');
  if (useParent) {
    let anchor = mainBox;
    if (stackBeforeId) {
      const sibling = hasDocument() ? elementById(stackBeforeId) : null;
      const sameParent = Boolean(sibling && sibling.parentElement === parent);
      setAttr(bar, 'data-agy-stacked', sameParent && !sibling.hidden ? '1' : '0');
      if (sameParent) anchor = sibling;
    }
    if (bar.parentElement !== parent || bar.nextElementSibling !== anchor) { parent.insertBefore(bar, anchor); }
  } else {
    if (stackBeforeId) setAttr(bar, 'data-agy-stacked', '0');
    if (bar.parentElement !== mainBox || bar !== mainBox.firstElementChild) { mainBox.insertBefore(bar, mainBox.firstChild); }
  }
}

export function isOverviewPanelOpen(snapshot = null) {
  if (snapshot) return Boolean(snapshot.overviewOpen);
  const panel = hasDocument() ? pageElement(SEL_OVERVIEW_PANEL) : null;
  return Boolean(panel && !panel.hidden && readAttr(panel, ATTR_ARIA_HIDDEN) !== 'true');
}

export function anchorOverviewCard(sections, cardEl, afterNode = null) {
  if (!sections || !cardEl) return;
  if (afterNode) {
    if (cardEl.parentElement !== sections || afterNode.nextElementSibling !== cardEl) {
      sections.insertBefore(cardEl, afterNode.nextSibling);
    }
  } else if (cardEl.parentElement !== sections) { appendNode(sections, cardEl); }
}

export function createUsageUiStateStore({ storageKey, studioPrefs, validPeriods }) {
  const getDefaultPeriod = () => {
    const p = studioPrefs?.get?.()?.overviewUsageDefaultPeriod;
    return validPeriods[p] ? p : 'day';
  };
  const parsed = loadJson(storageKey, {});
  const state = {
    open: typeof parsed.open === 'boolean' ? parsed.open : true,
    period: validPeriods[parsed.period] ? parsed.period : getDefaultPeriod(), shift: 0, selectedBarIdx: null,
  };
  const save = () => saveJson(storageKey, { open: state.open, period: state.period });
  return { state, save, getDefaultPeriod };
}

export function buildOverviewChevronSvg(open, doc) {
  return svgEl(
    'svg',
    {
      doc, className: 'ag-ov-chev', 'data-open': open ? 'true' : 'false', width: '12', height: '12',
      viewBox: '0 0 12 12', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5',
      'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
    },
    svgEl('path', { doc, d: 'M4.5 2.5L8 6L4.5 9.5' })
  );
}

export function buildOverviewRefreshSvg(spinning, doc) {
  return svgEl(
    'svg',
    {
      doc, className: spinning ? UI_AG_OV_SPINNING : undefined, width: '12', height: '12', viewBox: '0 0 16 16',
      fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round',
      'stroke-linejoin': 'round', 'aria-hidden': 'true',
    },
    svgEl('path', { doc, d: 'M13.5 8a5.5 5.5 0 1 1-1.35-3.6M13.5 2.5v2.9h-2.9' })
  );
}

export async function copyTextToClipboard(text) {
  if (!text || !navigator?.clipboard?.writeText) return false;
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}

export const rpcReady = () => desktopRpc.isAvailable();

export function callGuidelinesRpc(method, payload = {}, opts = { timeoutMs: 6000 }) {
  const fn = desktopRpc?.studio?.guidelines?.[method];
  if (isCallable(fn)) return fn(payload, opts);
  if (isCallable(desktopRpc?.call) && desktopRpc.isAvailable?.()) {
    return desktopRpc.call(`studio.guidelines.${method}`, payload, opts);
  }
  return Promise.resolve({ ok: false, error: 'rpc_unavailable' });
}
