/**
 * Overview sidebar card ordering (drag-and-drop), visibility state, and
 * native "Customize Sections" popover integration.
 */
import {
  appendNode, bindEvent, dropAttr, elementById, findOne, nearest, pageElements, readAttr, stopEvent, unbindEvent,
  writeAttr, ATTR_AG_I18N_IGNORE, ATTR_ARIA_HIDDEN, UI_AG_CLAUDE_OV_SECTIONS,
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
    let ext = findOne(popover, '.ag-ov-customize-ext');
    if (ext && readAttr(ext, ATTR_RENDER_SIG) === sig) return;
    const doc = popover.ownerDocument || document;
    const { h: kh } = createDomKit(doc);
    const makeRow = (key, label, checked) =>
      kh('button', {
        type: 'button',
        role: 'switch',
        className: 'ag-ov-customize-row',
        'aria-checked': checked ? 'true' : 'false',
        'data-ag-ov-vis-toggle': key,
      }, kh('span', null, label), kh('span', { className: 'ag-ov-toggle-pill', 'aria-hidden': 'true' }));
    if (!ext) {
      ext = kh('div', { className: 'ag-ov-customize-ext', 'data-maga-own': '1', [ATTR_AG_I18N_IGNORE]: '1' });
      bindEvent(ext, 'click', (e) => {
        const btn = nearest(e.target, '[data-ag-ov-vis-toggle]');
        if (!btn) return;
        stopEvent(e);
        const key = readAttr(btn, 'data-ag-ov-vis-toggle');
        if (key === 'environment' || key === 'context') setCardVisible(key, !isCardVisible(key));
      });
      ext.append(
        makeRow('environment', L('工作环境', 'Environment'), showEnv),
        makeRow('context', L('上下文', 'Context'), showCtx),
      );
      appendNode(popover, ext);
    } else {
      const updateRow = (key, label, checked) => {
        const btn = findOne(ext, `[data-ag-ov-vis-toggle="${key}"]`);
        if (!btn) return;
        writeAttr(btn, 'aria-checked', checked ? 'true' : 'false');
        const lbl = btn.firstElementChild;
        if (lbl && lbl.textContent !== label) lbl.textContent = label;
      };
      updateRow('environment', L('工作环境', 'Environment'), showEnv);
      updateRow('context', L('上下文', 'Context'), showCtx);
    }
    writeAttr(ext, ATTR_RENDER_SIG, sig);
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
    pageElements('.ag-ov-customize-ext').forEach((el) => el.remove());
  }

  function dispose() {
    unbindEvent(document, 'click', onDocumentClickForCustomize, true);
    teardown();
  }

  return {
    getOrderSig, isCardVisible, applyCardOrder, bindSectionsDrag, syncCustomizePopover, teardown, dispose,
  };
}
