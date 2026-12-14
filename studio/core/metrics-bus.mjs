/**
 * Structured Metrics Bus & Zero-innerHTML Speed Capsule Slot Renderer.
 * Eliminates the 3-way HTML overwrite chain across daemon -> custom.js -> runtime.js -> footer-unified.mjs.
 */
import { markOwn, setLeafText, appendNode, bindEvent, dropAttr, elementById, findAll, findOne, hasAttr, newElement, pageElement, readAttr, rectOf, unbindEvent, writeAttr, ATTR_AGY_HAS_ROW2, ATTR_AGY_HAS_SPEED_NUM, ATTR_AGY_WORKING_PLACEHOLDER, ATTR_AG_PINNED, ATTR_AG_ROW_MODE, ATTR_AG_UX_TT, ATTR_ARIA_HIDDEN, ATTR_CASCADE_ID, ATTR_TESTID, ATTR_VISIBLE, SEL_AGY_COMPOSER_FOOTER, SEL_AG_LIVE_METRICS_TEXT, SEL_CONVERSATION_ROW_SIDEBAR_SELECTED_TRUE, UI_AG_LIVE_METRICS_PILL, UI_AG_LIVE_METRICS_TOOLTIP, UI_AG_SEP } from './dom.mjs';
import {
  fmtDurationSec, getActiveRouteCid, hasValidMetricsForCurrentChat, isComposerRunning, isZhUi, asText, hasDocument,
  hasWindow, isCallable, isFiniteNumber, isString,
} from './env.mjs';

export const RING_CIRC = 2 * Math.PI * 7;

export function applyQuotaPosition(pop, pos) {
  if (!pop || !pos) return;
  for (const key of ['left', 'bottom']) {
    const next = pos[key] + 'px';
    if (pop.style[key] !== next) pop.style[key] = next;
  }
}

export function hideMetricsTooltip(tt) {
  if (!tt) return;
  dropAttr(tt, ATTR_VISIBLE);
  dropAttr(tt, ATTR_AG_PINNED);
}

const SLOT_INIT_ATTR = 'data-agy-speed-slots';

function stripHtmlInlineSegments(rawHtml) {
  if (!rawHtml || !isString(rawHtml)) return [];
  return rawHtml
    .replace(/<\/(?:span|div|b|strong|i)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function parseSpeedFromPayload(payload, cid = getActiveRouteCid()) {
  if (!payload || !payload.hasData) return null;
  if (cid && payload.cascadeId && payload.cascadeId !== cid) return null;

  let displayTps = NaN;
  let useStream = true;
  let ttft = NaN;

  const m = payload.metrics;
  if (m && typeof m === 'object') {
    displayTps = Number(m.displayTps);
    useStream = Boolean(m.useStream);
    ttft = Number(m.ttft);
  } else {
    const segs = stripHtmlInlineSegments(payload.inlineHtml || '');
    for (const seg of segs) {
      const tm = seg.match(/^([\d.]+)\s*tok\/s$/i);
      if (tm) { displayTps = parseFloat(tm[1]); continue; }
      const dm = seg.match(/^(TTFT|Hold)\s+([\d.]+)\s*s$/i);
      if (dm) {
        useStream = dm[1].toUpperCase() === 'TTFT';
        ttft = parseFloat(dm[2]);
        continue;
      }
      const hm = seg.match(/^(TTFT|Hold)\s+(\d+)m\s*(\d+)s$/i);
      if (hm) { useStream = hm[1].toUpperCase() === 'TTFT'; ttft = Number(hm[2]) * 60 + Number(hm[3]); }
    }
  }

  const tps = isFiniteNumber(displayTps) && displayTps > 0 ? displayTps : NaN;
  const speedShortText = tps ? String(Math.round(tps) || tps.toFixed(1)) : '';
  const speedNumText = speedShortText ? speedShortText + ' tok/s' : '';

  let extraText = '';
  if (isFiniteNumber(ttft) && ttft >= 0) {
    const durStr = fmtDurationSec(ttft);
    extraText = `${useStream ? 'TTFT' : 'Hold'} ${durStr}`;
  }

  const sepText = speedNumText && extraText ? '·' : '';
  const fullText = [speedNumText, sepText, extraText].filter(Boolean).join(' ');
  const hasRealContent = Boolean(speedNumText || extraText);

  return { tps, speedNumText, speedShortText, sepText, extraText, fullText, hasRealContent };
}

export function ensureSpeedSlots(textEl) {
  if (!textEl) return null;
  if (readAttr(textEl, SLOT_INIT_ATTR) === '1' && textEl._agySlots) { return textEl._agySlots; }

  const doc = textEl.ownerDocument || (hasDocument() ? document : null);
  if (!doc) return null;

  const mkSlot = (slotName, attrs = {}, cls = '') => {
    const span = doc.createElement('span');
    writeAttr(span, 'data-agy-speed-slot', slotName);
    for (const [k, v] of Object.entries(attrs)) writeAttr(span, k, v);
    if (cls) span.className = cls;
    if (isCallable(doc.createTextNode) && span.appendChild) { appendNode(span, doc.createTextNode('')); }
    return span;
  };

  const names = ['short', 'num', 'sep', 'extra', 'working'];
  const slots = {};
  if (readAttr(textEl, SLOT_INIT_ATTR) === '1') {
    for (const name of names) slots[name] = textEl.querySelector?.(`[data-agy-speed-slot="${name}"]`);
  }
  if (!names.every(name => slots[name])) {
    for (const name of names) {
      const attr = name === 'working' ? 'working-label' : 'speed-' + (name === 'sep' ? 'extra' : name);
      slots[name] = mkSlot(name, { ['data-agy-' + attr]: '1' }, name === 'sep' ? UI_AG_SEP : '');
    }
    textEl.replaceChildren?.(...names.map(name => slots[name]));
    writeAttr(textEl, SLOT_INIT_ATTR, '1');
  }
  textEl._agySlots = slots;
  return slots;
}

export function renderSpeedSlots(pill, textEl, payload, { cid = getActiveRouteCid(), running = isComposerRunning(), isZh = isZhUi() } = {}) {
  if (!pill || !textEl) return { parsed: null, validMetrics: false };
  markOwn(pill);

  let dot = findOne(pill, ':scope > .agy-speed-dot');
  if (!dot) {
    const doc = pill.ownerDocument || (hasDocument() ? document : null);
    if (doc) {
      dot = doc.createElement('span');
      dot.className = 'agy-speed-dot';
      writeAttr(dot, ATTR_ARIA_HIDDEN, 'true');
      pill.insertBefore(dot, pill.firstChild);
    }
  }

  const validMetrics = Boolean(
    payload ? payload.hasData && (!cid || !payload.cascadeId || payload.cascadeId === cid) : hasValidMetricsForCurrentChat(cid)
  );
  const effectivePayload = validMetrics ? payload || (hasWindow() ? window.__ag_last_metrics : null) : null;
  const parsed = effectivePayload ? parseSpeedFromPayload(effectivePayload, cid) : null;
  const hasRealContent = Boolean(parsed && parsed.hasRealContent);
  const showWorking = Boolean(running && !hasRealContent);

  const slots = ensureSpeedSlots(textEl);
  const hasSpeedNum = Boolean(hasRealContent && parsed.speedNumText);
  if (slots) {
    const hideShort = !hasRealContent || !parsed.speedShortText;
    setLeafText(slots.short, hideShort ? '' : parsed.speedShortText);
    if (slots.short.hidden !== hideShort) slots.short.hidden = hideShort;

    setLeafText(slots.num, hasRealContent ? parsed.speedNumText : '');
    const hideNum = !hasRealContent || !parsed.speedNumText;
    if (slots.num.hidden !== hideNum) slots.num.hidden = hideNum;

    setLeafText(slots.sep, hasRealContent ? parsed.sepText : '');
    const hideSep = !hasRealContent || !parsed.sepText;
    if (slots.sep.hidden !== hideSep) slots.sep.hidden = hideSep;

    setLeafText(slots.extra, hasRealContent ? parsed.extraText : '');
    const hideExtra = !hasRealContent || !parsed.extraText;
    if (slots.extra.hidden !== hideExtra) slots.extra.hidden = hideExtra;

    const workingLabel = showWorking ? (isZh ? '生成中…' : 'Working…') : '';
    setLeafText(slots.working, workingLabel);
    if (slots.working.hidden !== !showWorking) slots.working.hidden = !showWorking;
  }

  const nextHasNum = hasSpeedNum ? '1' : '0';
  if (readAttr(pill, ATTR_AGY_HAS_SPEED_NUM) !== nextHasNum) {
    writeAttr(pill, ATTR_AGY_HAS_SPEED_NUM, nextHasNum);
  }

  const nextWp = showWorking ? 'true' : null;
  if (nextWp) {
    if (readAttr(pill, ATTR_AGY_WORKING_PLACEHOLDER) !== 'true') {
      writeAttr(pill, ATTR_AGY_WORKING_PLACEHOLDER, 'true');
    }
  } else if (hasAttr(pill, ATTR_AGY_WORKING_PLACEHOLDER)) { dropAttr(pill, ATTR_AGY_WORKING_PLACEHOLDER); }

  if (validMetrics && hasRealContent) {
    if (pill.style.display !== 'inline-flex') { pill.style.display = 'inline-flex'; }
  } else if (!showWorking) { if (pill.style.display !== 'none') { pill.style.display = 'none'; } }

  return { parsed, validMetrics, showWorking };
}

// Only accept text, layout tags and cache tiers from the daemon's tooltip format.
function renderTooltip(target, source) {
  if (target.__agLastTooltipHtml === source) return;
  target.__agLastTooltipHtml = source;
  const root = document.createDocumentFragment();
  let parent = root;
  for (const token of asText(source).match(/<[^>]*>|[^<]+/g) || []) {
    const tag = token.match(/^<(div|span)\b/i);
    if (tag) {
      const el = newElement(tag[1]);
      el.className = token.match(/\bclass="([\w -]+)"/)?.[1] || '';
      const tier = token.match(/data-cache-tier="([\w-]+)"/)?.[1];
      if (tier) writeAttr(el, 'data-cache-tier', tier);
      appendNode(parent, el);
      parent = el;
    } else if (/^<\/(div|span)>$/i.test(token)) { parent = parent.parentNode || root; } else if (!token.startsWith('<')) {
      parent.append(token.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&'));
    }
  }
  target.replaceChildren(root);
  if (target.firstElementChild?.classList.contains('ag-ux-tt')) writeAttr(target, ATTR_AG_UX_TT, '1');
  else dropAttr(target, ATTR_AG_UX_TT);
}

export function createDesktopMetrics(rt) {
  const { state, kernel, metricsQuota, FEAT } = rt;
  const SELECTORS = rt.ctx.selectors || { inputBoxId: 'antigravity.agentSidePanelInputBox' };
  const enabled = rt.MODS.metrics !== false;
  const MIDDLE_ENTER_BOTTOM_PX = 165;
  const MIDDLE_EXIT_BOTTOM_PX = 180;
  const cache = new Map();
  let rawMetrics = null;
  let lastRoute = '';
  let layoutSignature = '';
  let resizeFrame = 0;
  let resizeObserver = null;
  let resizeTarget = null;
  let observed = null;

  function extractCascadeId() {
    try {
      const route = getActiveRouteCid();
      if (route) return route;
      const q = new URLSearchParams(window.location.search).get('cascadeId');
      if (q && /^[0-9a-f-]{36}$/i.test(q)) return q;
      if (window.location.pathname === '/' || window.location.pathname === '') return '';
      const selected = pageElement(SEL_CONVERSATION_ROW_SIDEBAR_SELECTED_TRUE);
      if (selected) {
        const cid = readAttr(selected, ATTR_CASCADE_ID);
        if (cid && /^[0-9a-f-]{36}$/i.test(cid)) return cid;
      }
    } catch {}
    return '';
  }

  function ensureMetricsTooltip() {
    let tt = elementById(UI_AG_LIVE_METRICS_TOOLTIP);
    if (!tt && document.body) {
      tt = newElement('div');
      tt.id = UI_AG_LIVE_METRICS_TOOLTIP;
      appendNode(document.body, tt);
    } else if (tt && tt.parentElement !== document.body && document.body) { appendNode(document.body, tt); }
    return tt;
  }

  function findFooterRow(box) {
    if (!box) return null;
    const directFooter = findOne(box, SEL_AGY_COMPOSER_FOOTER);
    if (directFooter && directFooter.children.length >= 2) return directFooter;
    const rows = findAll(box, 'div.flex.w-full.items-center.justify-between');
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i];
      if (readAttr(r, ATTR_TESTID) === 'input-box-bottom-toolbar') continue;
      if (findOne(r, '[data-testid="model-selector-trigger"], [data-testid="send-button"]')) return r;
    }
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i];
      if (readAttr(r, ATTR_TESTID) !== 'input-box-bottom-toolbar') return r;
    }
    return directFooter || null;
  }

  function measureNaturalLeftWidth(leftGroup) {
    let w = 0;
    for (let i = 0; i < leftGroup.children.length; i++) {
      const ch = leftGroup.children[i];
      if (ch.id === UI_AG_LIVE_METRICS_PILL) continue;
      const cw = Math.max(ch.offsetWidth || 0, ch.scrollWidth || 0);
      if (cw > 0) w += cw;
    }
    return w;
  }

  function syncMetricsResizeObserver(bottomRow, leftGroup, rightGroup) {
    if (typeof ResizeObserver === 'undefined' || !bottomRow) return;
    if (resizeTarget !== bottomRow) {
      if (resizeObserver) { try { resizeObserver.disconnect(); } catch {} }
      resizeTarget = bottomRow;
      observed = new WeakSet();
      layoutSignature = '';
      resizeObserver = new ResizeObserver(() => {
        if (state.disposed || resizeFrame) return;
        resizeFrame = requestAnimationFrame(() => { resizeFrame = 0; if (state.disposed) return; ensureMetricsPill(); });
      });
    }
    const ro = resizeObserver;
    const seen = observed;
    if (!ro || !seen) return;
    const observeOnce = (el) => {
      if (el && el.nodeType === 1 && !seen.has(el)) { seen.add(el); try { ro.observe(el); } catch {} }
    };
    observeOnce(bottomRow);
    if (rightGroup) observeOnce(rightGroup);
    if (leftGroup) {
      for (let i = 0; i < leftGroup.children.length; i++) {
        const ch = leftGroup.children[i];
        if (ch.id !== UI_AG_LIVE_METRICS_PILL) observeOnce(ch);
      }
    }
  }

  function isStudioManagedFooter(bottomRow) {
    return ( rt.studioCssReady || readAttr(bottomRow, ATTR_AGY_HAS_ROW2) === 'true' );
  }

  function disconnectMetricsResizeObserver() {
    if (resizeFrame) { try { cancelAnimationFrame(resizeFrame); } catch {} resizeFrame = 0; }
    if (resizeObserver) { try { resizeObserver.disconnect(); } catch {} }
    resizeObserver = null;
    resizeTarget = null;
    observed = null;
  }

  function ensureMetricsPill(forceLayout = false, resetHysteresis = false) {
    if (state.disposed) return null;
    if (!enabled) {
      const existing = elementById(UI_AG_LIVE_METRICS_PILL);
      if (existing) existing.style.display = 'none';
      return null;
    }
    const box = elementById(SELECTORS.inputBoxId);
    if (!box) return null;
    const bottomRow = findFooterRow(box);
    if (!bottomRow || !bottomRow.children[0]) return null;
    const leftGroup = bottomRow.children[0];
    const rightGroup = bottomRow.children[1] || null;

    let pill = elementById(UI_AG_LIVE_METRICS_PILL);
    let isNewPill = false;
    if (!pill) {
      isNewPill = true;
      pill = newElement('div');
      pill.id = UI_AG_LIVE_METRICS_PILL;
      const text = newElement('span');
      text.id = 'ag-live-metrics-text';
      appendNode(pill, text);
      bindEvent(pill, 'mouseenter', () => {
        const tt = ensureMetricsTooltip();
        if (!tt || !tt.hasChildNodes()) return;
        const r = rectOf(pill);
        const ttWidth = Math.min(440, Math.max(370, tt.offsetWidth || 400));
        const left = Math.max(12, Math.min(r.left, window.innerWidth - ttWidth - 16));
        const bottomPx = Math.min(window.innerHeight - r.top + 8, window.innerHeight - (tt.offsetHeight || 220) - 12);
        tt.style.left = left + 'px';
        tt.style.bottom = Math.max(8, bottomPx) + 'px';
        writeAttr(tt, ATTR_VISIBLE, '1');
      });
      bindEvent(pill, 'mouseleave', () => {
        const tt = elementById(UI_AG_LIVE_METRICS_TOOLTIP);
        if (tt) dropAttr(tt, ATTR_VISIBLE);
      });
    }

    if (isStudioManagedFooter(bottomRow)) {
      disconnectMetricsResizeObserver();
      if (readAttr(bottomRow, ATTR_AG_ROW_MODE) !== 'middle') { writeAttr(bottomRow, ATTR_AG_ROW_MODE, 'middle'); }
      if (readAttr(pill, ATTR_AG_ROW_MODE) !== 'middle') { writeAttr(pill, ATTR_AG_ROW_MODE, 'middle'); }
      if (pill.parentElement !== leftGroup) { appendNode(leftGroup, pill); }
      return pill;
    }

    syncMetricsResizeObserver(bottomRow, leftGroup, rightGroup);

    const rowW = bottomRow.clientWidth || 0;
    if (rowW <= 0) { if (!pill.parentElement) appendNode(leftGroup, pill); return pill; }
    const leftW = measureNaturalLeftWidth(leftGroup);
    const rightW = rightGroup ? rightGroup.offsetWidth || 0 : 0;
    const curLayoutSig = rowW + ':' + leftW + ':' + rightW;
    const isMountedHere =
      pill.parentElement === leftGroup || (bottomRow.parentElement && pill.parentElement === bottomRow.parentElement);
    if (!forceLayout && !isNewPill && isMountedHere && layoutSignature === curLayoutSig) { return pill; }

    layoutSignature = curLayoutSig;
    const availMiddleW = rowW - leftW - rightW - 8;
    const prevMode = resetHysteresis ? 'middle' : readAttr(pill, ATTR_AG_ROW_MODE) || 'middle';
    const useBottomRow =
      prevMode === 'bottom' ? availMiddleW < MIDDLE_EXIT_BOTTOM_PX : availMiddleW < MIDDLE_ENTER_BOTTOM_PX;
    const rowMode = useBottomRow ? 'bottom' : 'middle';

    if (readAttr(bottomRow, ATTR_AG_ROW_MODE) !== rowMode) { writeAttr(bottomRow, ATTR_AG_ROW_MODE, rowMode); }
    if (readAttr(pill, ATTR_AG_ROW_MODE) !== rowMode) { writeAttr(pill, ATTR_AG_ROW_MODE, rowMode); }

    if (useBottomRow) {
      const cardParent = bottomRow.parentElement;
      if (cardParent && (pill.parentElement !== cardParent || pill.previousElementSibling !== bottomRow)) {
        bottomRow.after(pill);
      }
    } else if (pill.parentElement !== leftGroup) { appendNode(leftGroup, pill); }

    return pill;
  }

  function clearTooltip(tt) {
    if (!tt) return;
    hideMetricsTooltip(tt);
    dropAttr(tt, ATTR_AG_UX_TT);
    tt.replaceChildren();
    tt.__agLastTooltipHtml = '';
  }

  function render(payload) {
    if (state.disposed || !enabled) return;
    const cid = payload?.cascadeId;
    if (cid && (payload.hasData || payload.latestStepPlan)) {
      cache.delete(cid);
      cache.set(cid, payload);
      if (cache.size > 64) cache.delete(cache.keys().next().value);
    }
    const current = extractCascadeId();
    if (cid && current && cid !== current) return;
    rawMetrics = payload;
    const data = FEAT.contextRing ? metricsQuota.parseAndSlimMetricsPayload(payload) : payload;
    window.__ag_last_metrics = data;
    const pill = ensureMetricsPill();
    if (pill) {
      const tooltip = ensureMetricsTooltip();
      if (tooltip && data?.hasData) renderTooltip(tooltip, data.tooltipHtml || ''); else clearTooltip(tooltip);
      renderSpeedSlots(pill, findOne(pill, SEL_AG_LIVE_METRICS_TEXT), data, { cid: current });
    }
    metricsQuota.onMetrics(data);
    kernel.markDirty('metrics', true);
  }

  function refresh() {
    if (!rawMetrics || state.disposed || !enabled) return false;
    render(rawMetrics);
    return true;
  }

  function checkRoute() {
    try {
      if (state.disposed) return;
      if (document.hidden) return;
      const pathname = window.location.pathname;
      const isChatRoute = pathname.startsWith('/c/');
      const cid = extractCascadeId();
      const isHome = pathname === '/' || (!isChatRoute && !cid) || (!isChatRoute && Boolean(SELECTORS.homeGreeting && pageElement(SELECTORS.homeGreeting)));
      const pageType = isHome ? 'home' : 'chat';
      if (readAttr(document.documentElement, 'data-ag-page-type') !== pageType) {
        writeAttr(document.documentElement, 'data-ag-page-type', pageType);
      }
      const route = pageType + '|' + cid;
      if (lastRoute !== route) {
        lastRoute = route;
        rt.inlineUndo.onInlineRouteChange();
        kernel.markDirty(['route', 'composer', 'subagent', 'overview', 'settings'], true);
      }

      if (!enabled) {
        const existing = elementById(UI_AG_LIVE_METRICS_PILL);
        if (existing) existing.style.display = 'none';
        return;
      }

      if (!cid) {
        rawMetrics = null;
        window.__ag_watched_cascade_id = '';
        const pill = elementById(UI_AG_LIVE_METRICS_PILL);
        if (pill && pill.style.display !== 'none') pill.style.display = 'none';
        clearTooltip(elementById(UI_AG_LIVE_METRICS_TOOLTIP));
        return;
      }

      if (cid !== window.__ag_watched_cascade_id) {
        window.__ag_watched_cascade_id = cid;
        layoutSignature = '';
        const ttEl = elementById(UI_AG_LIVE_METRICS_TOOLTIP);
        const pill = ensureMetricsPill(true, true);
        rawMetrics = cache.get(cid) || null;
        if (rawMetrics) {
          if (ttEl) { dropAttr(ttEl, ATTR_VISIBLE); dropAttr(ttEl, ATTR_AG_PINNED); }
          render(rawMetrics);
        } else {
          clearTooltip(ttEl);
          if (pill) pill.style.display = 'none';
        }
        if (isCallable(window.__agRequestMetrics)) { try { window.__agRequestMetrics(cid); } catch {} }
      } else if (rawMetrics?.cascadeId === cid) {
        const pill = ensureMetricsPill();
        if (pill && rawMetrics.hasData && pill.style.display === 'none') refresh();
      }
    } catch {}
  }

  const restoreHistory = [];
  function start() {
    const trigger = () => { queueMicrotask(checkRoute); rt.frame(checkRoute); rt.later(checkRoute, 120); };
    for (const type of ['pushState', 'replaceState']) {
      const original = history[type];
      const wrapped = function (...args) {
        const result = original.apply(this, args);
        if (!state.disposed) trigger();
        return result;
      };
      history[type] = wrapped;
      restoreHistory.push(() => { if (history[type] === wrapped) history[type] = original; });
    }
    bindEvent(window, 'popstate', checkRoute);
    bindEvent(document, 'visibilitychange', checkRoute);
    kernel.register({ id: 'metrics-route', topics: ['route'], sync: checkRoute });
    const initial = window.__ag_last_metrics;
    if (initial?.cascadeId === extractCascadeId()) render(initial);
    checkRoute();
  }

  function dispose() {
    for (const restore of restoreHistory) restore();
    unbindEvent(document, 'visibilitychange', checkRoute);
    unbindEvent(window, 'popstate', checkRoute);
    disconnectMetricsResizeObserver();
    window.__ag_watched_cascade_id = '';
    cache.clear();
  }

  return { start, render, refresh, ensurePill: ensureMetricsPill, checkRoute, dispose };
}
