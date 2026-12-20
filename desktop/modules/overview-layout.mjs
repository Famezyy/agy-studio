/**
 * Overview sidebar card ordering (unified drag-and-drop across Studio and native cards),
 * visibility state, and native "Customize Sections" popover integration.
 */
import {
  appendNode, bindEvent, dropAttr, elementById, findOne, nearest, pageElements, readAttr, stopEvent, unbindEvent,
  writeAttr, strokeSvg, ATTR_AG_I18N_IGNORE, ATTR_ARIA_HIDDEN, UI_AG_CLAUDE_OV_SECTIONS, UI_AG_OV_QUICK_BAR,
} from '../core/dom.mjs';
import { isArray, loadJson, saveJson, trimText } from '../core/env.mjs';
import { createDomKit } from '../../studio/shared/dom-kit.mjs';

const ATTR_RENDER_SIG = 'data-render-sig';
const OV_ORDER_STORAGE_KEY = 'ag_claude_ov_order_v1';
const OV_VIS_STORAGE_KEY = 'ag_claude_ov_vis_v1';
const OV_DEFAULT_ORDER = [
  'native:artifact',
  'environment',
  'context',
  'quota',
  'usage',
  'connectors',
  'native:subagents',
  'native:bg-tasks',
  'native:uploads',
];

function normalizeCardOrder(raw) {
  const out = [];
  if (isArray(raw)) {
    for (const k of raw) {
      if (typeof k === 'string' && k && !out.includes(k)) out.push(k);
    }
  }
  for (const k of OV_DEFAULT_ORDER) {
    if (!out.includes(k)) out.push(k);
  }
  return out;
}

export function resolveNativeCardKey(el, isArtifact = false) {
  if (!el) return '';
  if (isArtifact) return 'native:artifact';
  if (el.querySelector && findOne(el, '[data-testid="subagent-node"]')) return 'native:subagents';
  const hdrSpan = el.querySelector
    ? findOne(el, 'button[aria-expanded]:first-child > span:first-of-type, span.agy-hover-label')
    : null;
  const fallbackBtn = !hdrSpan && el.querySelector ? findOne(el, 'button:first-child') : null;
  const raw = trimText((hdrSpan || fallbackBtn)?.textContent || '');
  if (!raw) return '';
  if (/^(?:subagents?|子\s*agents?|子智能体)$/i.test(raw)) return 'native:subagents';
  if (/^(?:background tasks?|后台任务)$/i.test(raw)) return 'native:bg-tasks';
  if (/^(?:uploaded files?|uploads?|attachments?|上传文件|上传|附件)$/i.test(raw)) return 'native:uploads';
  if (/^(?:files?|changed files?|文件|变更文件)$/i.test(raw)) return 'native:files';
  const slug = raw.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
  return slug ? `native:${slug}` : '';
}

export function createOverviewLayoutController(rt, { onLayoutChange }) {
  const { FEAT, L, state: rtState, later, cancelLater } = rt;
  let cardOrder = normalizeCardOrder(loadJson(OV_ORDER_STORAGE_KEY));
  const persistedVis = loadJson(OV_VIS_STORAGE_KEY);
  const visFallback = {
    environment: persistedVis?.environment !== false,
    context: persistedVis?.context !== false,
  };
  let dragCardKey = '', customizeTimer = 0, boundScrollBody = null;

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

  function getDragRoot(sectionsEl) {
    return boundScrollBody || sectionsEl?.parentElement || sectionsEl || null;
  }

  function clearDropMarkers(root) {
    if (!root) return;
    root.querySelectorAll('[data-ov-card][data-ov-drop]').forEach((el) => dropAttr(el, 'data-ov-drop'));
  }

  function clearDraggingMarkers(root) {
    if (!root) return;
    root.querySelectorAll('[data-ov-card].is-dragging').forEach((el) => el.classList.remove('is-dragging'));
  }

  function applyCardOrder(sectionsEl, scrollBody = null) {
    const body = scrollBody || sectionsEl?.parentElement || null;
    if (sectionsEl) {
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

    const unifiedByKey = new Map();
    const extraEls = [];
    const register = (el) => {
      const k = el && el.getAttribute && readAttr(el, 'data-ov-card');
      if (!k) return;
      if (cardOrder.includes(k)) unifiedByKey.set(k, el);
      else extraEls.push({ key: k, el });
    };
    if (sectionsEl) {
      for (let ch = sectionsEl.firstElementChild; ch; ch = ch.nextElementSibling) register(ch);
    }
    if (body) {
      for (let ch = body.firstElementChild; ch; ch = ch.nextElementSibling) {
        if (ch.id === UI_AG_CLAUDE_OV_SECTIONS || ch.id === UI_AG_OV_QUICK_BAR) continue;
        register(ch);
      }
    }
    let orderIdx = 1;
    for (const k of cardOrder) {
      const el = unifiedByKey.get(k);
      if (el && el.style) {
        const nextOrder = String(orderIdx++);
        if (el.style.order !== nextOrder) el.style.order = nextOrder;
      }
    }
    for (const { el } of extraEls) {
      if (el && el.style) {
        const nextOrder = String(orderIdx++);
        if (el.style.order !== nextOrder) el.style.order = nextOrder;
      }
    }
  }

  function reorderCard(sourceKey, targetKey, position = 'before') {
    if (!sourceKey || !targetKey || sourceKey === targetKey) return false;
    const next = cardOrder.slice();
    if (!next.includes(sourceKey)) next.push(sourceKey);
    if (!next.includes(targetKey)) next.push(targetKey);
    const filtered = next.filter((k) => k !== sourceKey);
    const targetIdx = filtered.indexOf(targetKey);
    if (targetIdx < 0) return false;
    filtered.splice(position === 'after' ? targetIdx + 1 : targetIdx, 0, sourceKey);
    if (filtered.join(',') === cardOrder.join(',')) return false;
    cardOrder = filtered;
    saveJson(OV_ORDER_STORAGE_KEY, cardOrder);
    return true;
  }

  function isInteractiveBodyTarget(target, card) {
    if (!target || !card) return false;
    if (nearest(target, '.ag-ov-card-body button, .ag-ov-card-body input, .ag-ov-card-body a, .ag-ov-card-body select')) {
      return true;
    }
    const isNative = card.hasAttribute('data-ag-ov-native-artifact') || card.hasAttribute('data-ag-ov-native-tail');
    if (isNative) {
      const ctrl = nearest(target, 'button, a, input, select, textarea');
      if (ctrl && ctrl !== card) {
        const isFirstHeaderBtn = ctrl.parentElement === card
          && ctrl.matches?.('button[aria-expanded]:first-child');
        if (!isFirstHeaderBtn) return true;
      }
    }
    return false;
  }

  function onDragStart(e) {
    if (rtState.disposed || !FEAT.overviewPanel) return;
    const card = nearest(e.target, '[data-ov-card]');
    if (!card || isInteractiveBodyTarget(e.target, card)) return;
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
    const root = getDragRoot(sectionsEl);
    const card = nearest(e.target, '[data-ov-card]');
    if (!card || !root || !root.contains(card) || readAttr(card, 'data-ov-card') === dragCardKey) {
      clearDropMarkers(root);
      return;
    }
    e.preventDefault();
    if (e.dataTransfer) { try { e.dataTransfer.dropEffect = 'move'; } catch {} }
    const rect = card.getBoundingClientRect ? card.getBoundingClientRect() : { top: 0, height: 0 };
    const pos = rect.height > 0 && Number(e.clientY) > rect.top + rect.height / 2 ? 'after' : 'before';
    root.querySelectorAll('[data-ov-card][data-ov-drop]').forEach((el) => {
      if (el !== card) dropAttr(el, 'data-ov-drop');
    });
    if (readAttr(card, 'data-ov-drop') !== pos) writeAttr(card, 'data-ov-drop', pos);
  }

  function onDragLeave(e) {
    const card = nearest(e.target, '[data-ov-card]');
    if (card && (!e.relatedTarget || !card.contains(e.relatedTarget))) dropAttr(card, 'data-ov-drop');
  }

  function onDrop(e) {
    if (rtState.disposed || !FEAT.overviewPanel || !dragCardKey) return;
    const sectionsEl = elementById(UI_AG_CLAUDE_OV_SECTIONS);
    const root = getDragRoot(sectionsEl);
    const card = nearest(e.target, '[data-ov-card]');
    const sourceKey = dragCardKey;
    dragCardKey = '';
    clearDraggingMarkers(root);
    if (!card || !root || !root.contains(card)) {
      clearDropMarkers(root);
      return;
    }
    e.preventDefault();
    const targetKey = readAttr(card, 'data-ov-card') || '';
    const pos = readAttr(card, 'data-ov-drop') || 'before';
    clearDropMarkers(root);
    if (reorderCard(sourceKey, targetKey, pos)) {
      applyCardOrder(sectionsEl, boundScrollBody);
      onLayoutChange?.();
    }
  }

  function onDragEnd() {
    dragCardKey = '';
    const sectionsEl = elementById(UI_AG_CLAUDE_OV_SECTIONS);
    const root = getDragRoot(sectionsEl);
    if (!root) return;
    clearDraggingMarkers(root);
    clearDropMarkers(root);
  }

  function unbindScrollBodyDrag() {
    if (!boundScrollBody) return;
    unbindEvent(boundScrollBody, 'dragstart', onDragStart);
    unbindEvent(boundScrollBody, 'dragover', onDragOver);
    unbindEvent(boundScrollBody, 'dragleave', onDragLeave);
    unbindEvent(boundScrollBody, 'drop', onDrop);
    unbindEvent(boundScrollBody, 'dragend', onDragEnd);
    boundScrollBody = null;
  }

  function bindSectionsDrag(containerEl) {
    if (!containerEl || boundScrollBody === containerEl) return;
    unbindScrollBodyDrag();
    boundScrollBody = containerEl;
    bindEvent(containerEl, 'dragstart', onDragStart);
    bindEvent(containerEl, 'dragover', onDragOver);
    bindEvent(containerEl, 'dragleave', onDragLeave);
    bindEvent(containerEl, 'drop', onDrop);
    bindEvent(containerEl, 'dragend', onDragEnd);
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
    const doc = popover.ownerDocument || document;
    const win = doc.defaultView || (typeof window !== 'undefined' ? window : null);

    const nativeItems = Array.from(popover.querySelectorAll('button, [role="menuitemcheckbox"], [role="option"], [role="checkbox"]'))
      .filter((el) => !el.hasAttribute('data-ag-ov-vis-toggle'));
    const isResting = (el) => {
      if (!el || doc.activeElement === el) return false;
      try { return !el.matches?.(':hover'); } catch { return true; }
    };
    const isCheckedNative = (el) => readAttr(el, 'aria-checked') === 'true'
      || readAttr(el, 'data-state') === 'checked'
      || Boolean(el.querySelector?.('svg'));
    const checkedCandidates = nativeItems.filter(isCheckedNative);
    const uncheckedCandidates = nativeItems.filter((el) => !isCheckedNative(el));
    const checkedSample = checkedCandidates.find(isResting) || checkedCandidates[0] || null;
    const uncheckedSample = uncheckedCandidates.find(isResting) || uncheckedCandidates[0] || null;
    const sampleNative = checkedSample || uncheckedSample || nativeItems[0] || null;

    const sampleNativeTone = (el) => {
      if (!el || typeof win?.getComputedStyle !== 'function') return null;
      try {
        const btnCs = win.getComputedStyle(el);
        const lblNode = findOne(el, 'span') || el;
        const lblCs = lblNode === el ? btnCs : win.getComputedStyle(lblNode);
        const color = trimText(lblCs?.color || btnCs?.color || '');
        const opBtn = Number(btnCs?.opacity);
        const opLbl = Number(lblCs?.opacity);
        const op = (Number.isFinite(opBtn) ? opBtn : 1) * (lblNode === el ? 1 : (Number.isFinite(opLbl) ? opLbl : 1));
        if (!color) return null;
        return { color, opacity: op > 0 && op < 1 ? String(Number(op.toFixed(3))) : '1' };
      } catch { return null; }
    };
    const checkedTone = sampleNativeTone(checkedSample);
    const uncheckedTone = sampleNativeTone(uncheckedSample);
    const toneSig = `${checkedTone ? `${checkedTone.color}@${checkedTone.opacity}` : ''}|${uncheckedTone ? `${uncheckedTone.color}@${uncheckedTone.opacity}` : ''}`;
    const sig = `${FEAT.i18n ? 'zh' : 'en'}|${showEnv ? 1 : 0}|${showCtx ? 1 : 0}|${toneSig}`;
    const existingEnv = findOne(popover, '[data-ag-ov-vis-toggle="environment"]');
    const existingCtx = findOne(popover, '[data-ag-ov-vis-toggle="context"]');
    if (existingEnv && existingCtx && readAttr(existingEnv, ATTR_RENDER_SIG) === sig) return;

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
    const { h: kh } = createDomKit(doc);

    const applyToneVars = (btn) => {
      if (!btn?.style) return;
      if (checkedTone) {
        btn.style.setProperty('--ag-ov-cust-checked', checkedTone.color);
        btn.style.setProperty('--ag-ov-cust-checked-opacity', checkedTone.opacity);
      } else {
        btn.style.removeProperty('--ag-ov-cust-checked');
        btn.style.removeProperty('--ag-ov-cust-checked-opacity');
      }
      if (uncheckedTone) {
        btn.style.setProperty('--ag-ov-cust-unchecked', uncheckedTone.color);
        btn.style.setProperty('--ag-ov-cust-unchecked-opacity', uncheckedTone.opacity);
      } else {
        btn.style.removeProperty('--ag-ov-cust-unchecked');
        btn.style.removeProperty('--ag-ov-cust-unchecked-opacity');
      }
    };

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
        applyToneVars(existingBtn);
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
      applyToneVars(btn);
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
    unbindScrollBodyDrag();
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
