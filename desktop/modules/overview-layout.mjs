/**
 * Overview sidebar card ordering (drag-and-drop), visibility state, and
 * native "Customize Sections" popover integration.
 */
import {
  appendNode, bindEvent, dropAttr, elementById, findOne, nearest, pageElements, readAttr, stopEvent, unbindEvent,
  writeAttr, strokeSvg, ATTR_AG_I18N_IGNORE, ATTR_ARIA_HIDDEN, UI_AG_CLAUDE_OV_SECTIONS,
} from '../core/dom.mjs';
import { isArray, loadJson, saveJson, trimText } from '../core/env.mjs';
import { createDomKit } from '../../studio/shared/dom-kit.mjs';

const ATTR_RENDER_SIG = 'data-render-sig';
const OV_ORDER_STORAGE_KEY = 'ag_claude_ov_order_v1';
const OV_VIS_STORAGE_KEY = 'ag_claude_ov_vis_v1';
const OV_DEFAULT_ORDER = ['environment', 'context', 'quota', 'usage', 'connectors'];

function normalizeCardOrder(raw) {
  const out = [];
  if (isArray(raw)) {
    for (const k of raw) {
      if (OV_DEFAULT_ORDER.includes(k) && !out.includes(k)) out.push(k);
    }
  }
  for (const k of OV_DEFAULT_ORDER) {
    if (!out.includes(k)) out.push(k);
  }
  return out;
}

export function createOverviewLayoutController(rt, { onLayoutChange }) {
  const { FEAT, L, state: rtState, later, cancelLater } = rt;
  let cardOrder = normalizeCardOrder(loadJson(OV_ORDER_STORAGE_KEY));
  const persistedVis = loadJson(OV_VIS_STORAGE_KEY);
  const visFallback = {
    environment: persistedVis?.environment !== false,
    context: persistedVis?.context !== false,
  };
  let dragCardKey = '', customizeTimer = 0;

  function getOrderSig() { return cardOrder.join(','); }

  function isCardVisible(cardKey) {
    const prefs = rt.studioPrefs?.get?.();
    if (cardKey === 'environment') {
      return typeof prefs?.overviewShowEnvironment === 'boolean' ? prefs.overviewShowEnvironment : visFallback.environment;
    }
    if (cardKey === 'context') {
      return typeof prefs?.overviewShowContext === 'boolean' ? prefs.overviewShowContext : visFallback.context;
    }
    return true;
  }

  function setCardVisible(cardKey, visible) {
    if (cardKey !== 'environment' && cardKey !== 'context') return;
    const next = Boolean(visible);
    visFallback[cardKey] = next;
    saveJson(OV_VIS_STORAGE_KEY, visFallback);
    const prefKey = cardKey === 'environment' ? 'overviewShowEnvironment' : 'overviewShowContext';
    rt.studioPrefs?.patch?.({ [prefKey]: next });
    onLayoutChange?.();
    syncCustomizePopover();
  }

  function clearDropMarkers(sectionsEl) {
    if (!sectionsEl) return;
    sectionsEl.querySelectorAll('.ag-ov-card[data-ov-drop]').forEach((el) => dropAttr(el, 'data-ov-drop'));
  }

  function applyCardOrder(sectionsEl) {
    if (!sectionsEl) return;
    const byKey = new Map();
    for (let ch = sectionsEl.firstElementChild; ch; ch = ch.nextElementSibling) {
      const k = ch.getAttribute && readAttr(ch, 'data-ov-card');
      if (k) byKey.set(k, ch);
    }
    const ordered = [];
    for (const k of cardOrder) {
      const el = byKey.get(k);
      if (el) { ordered.push(el); byKey.delete(k); }
    }
    for (const el of byKey.values()) ordered.push(el);
    let cursor = sectionsEl.firstElementChild;
    for (const el of ordered) {
      if (el === cursor) cursor = cursor.nextElementSibling;
      else sectionsEl.insertBefore(el, cursor);
    }
  }

  function reorderCard(sourceKey, targetKey, position = 'before') {
    if (!sourceKey || !targetKey || sourceKey === targetKey) return false;
    const next = cardOrder.filter((k) => k !== sourceKey);
    const targetIdx = next.indexOf(targetKey);
    if (targetIdx < 0) return false;
    next.splice(position === 'after' ? targetIdx + 1 : targetIdx, 0, sourceKey);
    if (next.join(',') === cardOrder.join(',')) return false;
    cardOrder = next;
    saveJson(OV_ORDER_STORAGE_KEY, cardOrder);
    return true;
  }

  function onDragStart(e) {
    if (rtState.disposed || !FEAT.overviewPanel) return;
    const card = nearest(e.target, '.ag-ov-card[data-ov-card]');
    if (!card || nearest(e.target, '.ag-ov-card-body button, .ag-ov-card-body input, .ag-ov-card-body a, .ag-ov-card-body select')) {
      return;
    }
    const key = readAttr(card, 'data-ov-card') || '';
    if (!key) return;
    dragCardKey = key;
    card.classList.add('is-dragging');
    if (e.dataTransfer) {
      try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', key); } catch {}
    }
  }

  function onDragOver(e) {
    if (rtState.disposed || !FEAT.overviewPanel || !dragCardKey) return;
    const sectionsEl = elementById(UI_AG_CLAUDE_OV_SECTIONS);
    const card = nearest(e.target, '.ag-ov-card[data-ov-card]');
    if (!card || !sectionsEl || !sectionsEl.contains(card) || readAttr(card, 'data-ov-card') === dragCardKey) {
      clearDropMarkers(sectionsEl);
      return;
    }
    e.preventDefault();
    if (e.dataTransfer) { try { e.dataTransfer.dropEffect = 'move'; } catch {} }
    const rect = card.getBoundingClientRect ? card.getBoundingClientRect() : { top: 0, height: 0 };
    const pos = rect.height > 0 && Number(e.clientY) > rect.top + rect.height / 2 ? 'after' : 'before';
    sectionsEl.querySelectorAll('.ag-ov-card[data-ov-drop]').forEach((el) => {
      if (el !== card) dropAttr(el, 'data-ov-drop');
    });
    if (readAttr(card, 'data-ov-drop') !== pos) writeAttr(card, 'data-ov-drop', pos);
  }

  function onDragLeave(e) {
    const card = nearest(e.target, '.ag-ov-card[data-ov-card]');
    if (card && (!e.relatedTarget || !card.contains(e.relatedTarget))) dropAttr(card, 'data-ov-drop');
  }

  function onDrop(e) {
    if (rtState.disposed || !FEAT.overviewPanel || !dragCardKey) return;
    const sectionsEl = elementById(UI_AG_CLAUDE_OV_SECTIONS);
    const card = nearest(e.target, '.ag-ov-card[data-ov-card]');
    const sourceKey = dragCardKey;
    dragCardKey = '';
    if (sectionsEl) sectionsEl.querySelectorAll('.ag-ov-card.is-dragging').forEach((el) => el.classList.remove('is-dragging'));
    if (!card || !sectionsEl || !sectionsEl.contains(card)) {
      clearDropMarkers(sectionsEl);
      return;
    }
    e.preventDefault();
    const targetKey = readAttr(card, 'data-ov-card') || '';
    const pos = readAttr(card, 'data-ov-drop') || 'before';
    clearDropMarkers(sectionsEl);
    if (reorderCard(sourceKey, targetKey, pos)) {
      applyCardOrder(sectionsEl);
      onLayoutChange?.();
    }
  }

  function onDragEnd() {
    dragCardKey = '';
    const sectionsEl = elementById(UI_AG_CLAUDE_OV_SECTIONS);
    if (!sectionsEl) return;
    sectionsEl.querySelectorAll('.ag-ov-card.is-dragging').forEach((el) => el.classList.remove('is-dragging'));
    clearDropMarkers(sectionsEl);
  }

  function bindSectionsDrag(sectionsEl) {
    if (!sectionsEl) return;
    bindEvent(sectionsEl, 'dragstart', onDragStart);
    bindEvent(sectionsEl, 'dragover', onDragOver);
    bindEvent(sectionsEl, 'dragleave', onDragLeave);
    bindEvent(sectionsEl, 'drop', onDrop);
    bindEvent(sectionsEl, 'dragend', onDragEnd);
  }

  function findCustomizeSectionsPopover() {
    const candidates = pageElements('[data-radix-popper-content-wrapper], [role="dialog"], [role="menu"], [data-slot="popover-content"]');
    for (const root of candidates) {
      if (!root || root.hidden || readAttr(root, ATTR_ARIA_HIDDEN) === 'true') continue;
      const nodes = root.querySelectorAll('h1, h2, h3, h4, p, span, div');
      for (let i = 0; i < nodes.length && i < 40; i++) {
        const el = nodes[i];
        if (el.children.length > 0) continue;
        if (/^(?:customize sections|自定义显示模块)$/i.test(trimText(el.textContent))) {
          return findOne(root, '[role="dialog"], [role="menu"], [data-slot="popover-content"]')
            || (root.matches?.('[data-radix-popper-content-wrapper]') && root.firstElementChild)
            || root;
        }
      }
    }
    return null;
  }

  function syncCustomizePopover() {
    if (rtState.disposed || !FEAT.overviewPanel) return;
    const popover = findCustomizeSectionsPopover();
    if (!popover) return;
    const showEnv = isCardVisible('environment');
    const showCtx = isCardVisible('context');
    const sig = `${FEAT.i18n ? 'zh' : 'en'}|${showEnv ? 1 : 0}|${showCtx ? 1 : 0}`;
    const existingEnv = findOne(popover, '[data-ag-ov-vis-toggle="environment"]');
    const existingCtx = findOne(popover, '[data-ag-ov-vis-toggle="context"]');
    if (existingEnv && existingCtx && readAttr(existingEnv, ATTR_RENDER_SIG) === sig) return;

    const nativeItems = Array.from(popover.querySelectorAll('button, [role="menuitemcheckbox"], [role="option"], [role="checkbox"]'))
      .filter((el) => !el.hasAttribute('data-ag-ov-vis-toggle'));
    const checkedSample = nativeItems.find((el) => Boolean(el.querySelector?.('svg'))) || null;
    const sampleNative = checkedSample || nativeItems[0] || null;
    const hostList = sampleNative?.parentElement || popover;
    const isFontSizeCls = (c) => /^text-(?:xs|sm|base|lg|xl|\[\d)/.test(c);
    const cleanedNativeCls = String(sampleNative?.className || '')
      .split(/\s+/)
      .filter((c) => {
        if (!c) return false;
        if (/^(?:flex-row-reverse|justify-(?:end|center)|opacity-\d+)$/.test(c)) return false;
        if (/^(?:(?:hover|focus|focus-visible|active|data-\[[^\]]+\]):)?(?:bg-|text-)/.test(c)) {
          return isFontSizeCls(c);
        }
        return true;
      })
      .join(' ');
    const baseCls = cleanedNativeCls ? `${cleanedNativeCls} ag-ov-customize-item` : 'ag-ov-customize-item is-fallback';
    const doc = popover.ownerDocument || document;
    const { h: kh } = createDomKit(doc);

    const nativeCheckSvg = checkedSample?.querySelector?.('svg') || null;
    const makeCheckIcon = () => {
      if (nativeCheckSvg && typeof nativeCheckSvg.cloneNode === 'function') {
        const cloned = nativeCheckSvg.cloneNode(true);
        cloned.classList?.add?.('ag-ov-customize-check');
        return cloned;
      }
      return strokeSvg(14, ['M3 8.2l3.2 3.2L13 4.6'], { class: 'ag-ov-customize-check', 'stroke-width': '1.5' }, '0 0 16 16', doc);
    };

    const upsertRow = (existingBtn, key, label, checked) => {
      if (existingBtn) {
        if (existingBtn.className !== baseCls) existingBtn.className = baseCls;
        writeAttr(existingBtn, 'aria-checked', checked ? 'true' : 'false');
        writeAttr(existingBtn, 'data-state', checked ? 'checked' : 'unchecked');
        writeAttr(existingBtn, ATTR_RENDER_SIG, sig);
        const lbl = findOne(existingBtn, '.ag-ov-customize-lbl');
        if (lbl && lbl.textContent !== label) lbl.textContent = label;
        const cw = findOne(existingBtn, '.ag-ov-customize-check-wrap');
        if (cw) cw.style.visibility = checked ? 'visible' : 'hidden';
        return existingBtn;
      }
      const lblEl = kh('span', { className: 'ag-ov-customize-lbl' }, label);
      const checkWrap = kh('span', {
        className: 'ag-ov-customize-check-wrap',
        'aria-hidden': 'true',
        style: { visibility: checked ? 'visible' : 'hidden' },
      }, makeCheckIcon());
      const btn = kh('button', {
        type: 'button',
        role: 'menuitemcheckbox',
        className: baseCls,
        'aria-checked': checked ? 'true' : 'false',
        'data-state': checked ? 'checked' : 'unchecked',
        'data-ag-ov-vis-toggle': key,
        'data-maga-own': '1',
        [ATTR_AG_I18N_IGNORE]: '1',
        [ATTR_RENDER_SIG]: sig,
      }, lblEl, checkWrap);
      bindEvent(btn, 'click', (e) => {
        stopEvent(e);
        setCardVisible(key, !isCardVisible(key));
      });
      appendNode(hostList, btn);
      return btn;
    };

    upsertRow(existingEnv, 'environment', L('工作环境', 'Environment'), showEnv);
    upsertRow(existingCtx, 'context', L('上下文', 'Context'), showCtx);
  }

  function onDocumentClickForCustomize(e) {
    if (rtState.disposed || !FEAT.overviewPanel) return;
    if (!nearest(e.target, 'button[data-testid="overview-panel-customize-trigger"]')) return;
    cancelLater(customizeTimer);
    customizeTimer = later(() => {
      customizeTimer = 0;
      syncCustomizePopover();
    }, 40);
  }
  bindEvent(document, 'click', onDocumentClickForCustomize, true);

  function teardown() {
    if (customizeTimer) { cancelLater(customizeTimer); customizeTimer = 0; }
    dragCardKey = '';
    pageElements('[data-ag-ov-vis-toggle]').forEach((el) => el.remove());
  }

  function dispose() {
    unbindEvent(document, 'click', onDocumentClickForCustomize, true);
    teardown();
  }

  return {
    getOrderSig, isCardVisible, applyCardOrder, bindSectionsDrag, syncCustomizePopover, teardown, dispose,
  };
}
