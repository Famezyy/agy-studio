/**
 * Structured Metrics Bus & Zero-innerHTML Speed Capsule Slot Renderer.
 * Eliminates the 3-way HTML overwrite chain across daemon -> custom.js -> runtime.js -> footer-unified.mjs.
 */
import { markOwn, setLeafText } from './dom.mjs';
import { fmtDurationSec, getActiveRouteCid, hasValidMetricsForCurrentChat, isComposerRunning, isZhUi } from './env.mjs';

const SLOT_INIT_ATTR = 'data-agy-speed-slots';

function stripHtmlInlineSegments(rawHtml) {
  if (!rawHtml || typeof rawHtml !== 'string') return [];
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
      if (tm) {
        displayTps = parseFloat(tm[1]);
        continue;
      }
      const dm = seg.match(/^(TTFT|Hold)\s+([\d.]+)\s*s$/i);
      if (dm) {
        useStream = dm[1].toUpperCase() === 'TTFT';
        ttft = parseFloat(dm[2]);
        continue;
      }
      const hm = seg.match(/^(TTFT|Hold)\s+(\d+)m\s*(\d+)s$/i);
      if (hm) {
        useStream = hm[1].toUpperCase() === 'TTFT';
        ttft = Number(hm[2]) * 60 + Number(hm[3]);
      }
    }
  }

  let speedNumText = '';
  let speedShortText = '';
  let tps = NaN;
  if (Number.isFinite(displayTps) && displayTps > 0) {
    if (Math.round(displayTps) > 0) {
      tps = displayTps;
      speedNumText = `${Math.round(displayTps)} tok/s`;
      speedShortText = String(Math.round(displayTps));
    } else if (displayTps < 1) {
      tps = displayTps;
      speedNumText = `${displayTps.toFixed(1)} tok/s`;
      speedShortText = displayTps.toFixed(1);
    }
  }

  let extraText = '';
  if (Number.isFinite(ttft) && ttft >= 0) {
    const durStr = ttft >= 60 ? fmtDurationSec(ttft) : `${ttft.toFixed(1)}s`;
    extraText = `${useStream ? 'TTFT' : 'Hold'} ${durStr}`;
  }

  const sepText = speedNumText && extraText ? '·' : '';
  const fullText = [speedNumText, sepText, extraText].filter(Boolean).join(' ');
  const hasRealContent = Boolean(speedNumText || extraText);

  return {
    tps,
    speedNumText,
    speedShortText,
    sepText,
    extraText,
    fullText,
    hasRealContent,
  };
}

export function ensureSpeedSlots(textEl) {
  if (!textEl) return null;
  if (textEl.getAttribute?.(SLOT_INIT_ATTR) === '1' && textEl._agySlots) {
    return textEl._agySlots;
  }

  const doc = textEl.ownerDocument || (typeof document !== 'undefined' ? document : null);
  if (!doc) return null;

  const mkSlot = (slotName, attrs = {}, cls = '') => {
    const span = doc.createElement('span');
    span.setAttribute('data-agy-speed-slot', slotName);
    for (const [k, v] of Object.entries(attrs)) span.setAttribute(k, v);
    if (cls) span.className = cls;
    if (typeof doc.createTextNode === 'function' && span.appendChild) {
      span.appendChild(doc.createTextNode(''));
    }
    return span;
  };

  let slots = null;
  if (textEl.getAttribute?.(SLOT_INIT_ATTR) === '1') {
    const bySlot = (name) => textEl.querySelector?.(`[data-agy-speed-slot="${name}"]`) || null;
    const short = bySlot('short');
    const num = bySlot('num');
    const sep = bySlot('sep');
    const extra = bySlot('extra');
    const working = bySlot('working');
    if (short && num && sep && extra && working) {
      slots = { short, num, sep, extra, working };
    }
  }

  if (!slots) {
    slots = {
      short: mkSlot('short', { 'data-agy-speed-short': '1' }),
      num: mkSlot('num', { 'data-agy-speed-num': '1' }),
      sep: mkSlot('sep', { 'data-agy-speed-extra': '1' }, 'ag-sep'),
      extra: mkSlot('extra', { 'data-agy-speed-extra': '1' }),
      working: mkSlot('working', { 'data-agy-working-label': '1' }),
    };
    textEl.replaceChildren?.(slots.short, slots.num, slots.sep, slots.extra, slots.working);
    textEl.setAttribute?.(SLOT_INIT_ATTR, '1');
  }

  textEl._agySlots = slots;
  return slots;
}

export function renderSpeedSlots(pill, textEl, payload, { cid = getActiveRouteCid(), running = isComposerRunning(), isZh = isZhUi() } = {}) {
  if (!pill || !textEl) return { parsed: null, validMetrics: false };
  markOwn(pill);

  let dot = pill.querySelector?.(':scope > .agy-speed-dot');
  if (!dot) {
    const doc = pill.ownerDocument || (typeof document !== 'undefined' ? document : null);
    if (doc) {
      dot = doc.createElement('span');
      dot.className = 'agy-speed-dot';
      dot.setAttribute('aria-hidden', 'true');
      pill.insertBefore(dot, pill.firstChild);
    }
  }

  const validMetrics = Boolean(
    payload ? payload.hasData && (!cid || !payload.cascadeId || payload.cascadeId === cid) : hasValidMetricsForCurrentChat(cid)
  );
  const effectivePayload = validMetrics ? payload || (typeof window !== 'undefined' ? window.__ag_last_metrics : null) : null;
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
  if (pill.getAttribute('data-agy-has-speed-num') !== nextHasNum) {
    pill.setAttribute('data-agy-has-speed-num', nextHasNum);
  }

  const nextWp = showWorking ? 'true' : null;
  if (nextWp) {
    if (pill.getAttribute('data-agy-working-placeholder') !== 'true') {
      pill.setAttribute('data-agy-working-placeholder', 'true');
    }
  } else if (pill.hasAttribute('data-agy-working-placeholder')) {
    pill.removeAttribute('data-agy-working-placeholder');
  }

  if (validMetrics && hasRealContent) {
    if (pill.style.display !== 'inline-flex') {
      pill.style.display = 'inline-flex';
    }
  } else if (!showWorking) {
    if (pill.style.display !== 'none') {
      pill.style.display = 'none';
    }
  }

  return { parsed, validMetrics, showWorking };
}

// Only accept text, layout tags and cache tiers from the daemon's tooltip format.
function renderTooltip(target, source) {
  if (target.__agLastTooltipHtml === source) return;
  target.__agLastTooltipHtml = source;
  const root = document.createDocumentFragment();
  let parent = root;
  for (const token of String(source || '').match(/<[^>]*>|[^<]+/g) || []) {
    const tag = token.match(/^<(div|span)\b/i);
    if (tag) {
      const el = document.createElement(tag[1]);
      el.className = token.match(/\bclass="([\w -]+)"/)?.[1] || '';
      const tier = token.match(/data-cache-tier="([\w-]+)"/)?.[1];
      if (tier) el.setAttribute('data-cache-tier', tier);
      parent.appendChild(el);
      parent = el;
    } else if (/^<\/(div|span)>$/i.test(token)) {
      parent = parent.parentNode || root;
    } else if (!token.startsWith('<')) {
      parent.append(token.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&'));
    }
  }
  target.replaceChildren(root);
  if (target.firstElementChild?.classList.contains('ag-ux-tt')) target.setAttribute('data-ag-ux-tt', '1');
  else target.removeAttribute('data-ag-ux-tt');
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
      const selected = document.querySelector('[data-testid="conversation-row-sidebar"][data-selected="true"]');
      if (selected) {
        const cid = selected.getAttribute('data-cascade-id');
        if (cid && /^[0-9a-f-]{36}$/i.test(cid)) return cid;
      }
    } catch {}
    return '';
  }

  function ensureMetricsTooltip() {
    let tt = document.getElementById('ag-live-metrics-tooltip');
    if (!tt && document.body) {
      tt = document.createElement('div');
      tt.id = 'ag-live-metrics-tooltip';
      document.body.appendChild(tt);
    } else if (tt && tt.parentElement !== document.body && document.body) {
      document.body.appendChild(tt);
    }
    return tt;
  }

  function findFooterRow(box) {
    if (!box) return null;
    const directFooter = box.querySelector('.agy-composer-footer');
    if (directFooter && directFooter.children.length >= 2) return directFooter;
    const rows = box.querySelectorAll('div.flex.w-full.items-center.justify-between');
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i];
      if (r.getAttribute('data-testid') === 'input-box-bottom-toolbar') continue;
      if (r.querySelector('[data-testid="model-selector-trigger"], [data-testid="send-button"]')) return r;
    }
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i];
      if (r.getAttribute('data-testid') !== 'input-box-bottom-toolbar') return r;
    }
    return directFooter || null;
  }

  function measureNaturalLeftWidth(leftGroup) {
    let w = 0;
    for (let i = 0; i < leftGroup.children.length; i++) {
      const ch = leftGroup.children[i];
      if (ch.id === 'ag-live-metrics-pill') continue;
      const cw = Math.max(ch.offsetWidth || 0, ch.scrollWidth || 0);
      if (cw > 0) w += cw;
    }
    return w;
  }

  function syncMetricsResizeObserver(bottomRow, leftGroup, rightGroup) {
    if (typeof ResizeObserver === 'undefined' || !bottomRow) return;
    if (resizeTarget !== bottomRow) {
      if (resizeObserver) {
        try {
          resizeObserver.disconnect();
        } catch {}
      }
      resizeTarget = bottomRow;
      observed = new WeakSet();
      layoutSignature = '';
      resizeObserver = new ResizeObserver(() => {
        if (state.disposed || resizeFrame) return;
        resizeFrame = requestAnimationFrame(() => {
          resizeFrame = 0;
          if (state.disposed) return;
          ensureMetricsPill();
        });
      });
    }
    const ro = resizeObserver;
    const seen = observed;
    if (!ro || !seen) return;
    const observeOnce = (el) => {
      if (el && el.nodeType === 1 && !seen.has(el)) {
        seen.add(el);
        try {
          ro.observe(el);
        } catch {}
      }
    };
    observeOnce(bottomRow);
    if (rightGroup) observeOnce(rightGroup);
    if (leftGroup) {
      for (let i = 0; i < leftGroup.children.length; i++) {
        const ch = leftGroup.children[i];
        if (ch.id !== 'ag-live-metrics-pill') observeOnce(ch);
      }
    }
  }

  function isStudioManagedFooter(bottomRow) {
    return (
      rt.studioCssReady ||
      bottomRow?.getAttribute?.('data-agy-has-row2') === 'true'
    );
  }

  function disconnectMetricsResizeObserver() {
    if (resizeFrame) {
      try {
        cancelAnimationFrame(resizeFrame);
      } catch {}
      resizeFrame = 0;
    }
    if (resizeObserver) {
      try {
        resizeObserver.disconnect();
      } catch {}
    }
    resizeObserver = null;
    resizeTarget = null;
    observed = null;
  }

  function ensureMetricsPill(forceLayout = false, resetHysteresis = false) {
    if (state.disposed) return null;
    if (!enabled) {
      const existing = document.getElementById('ag-live-metrics-pill');
      if (existing) existing.style.display = 'none';
      return null;
    }
    const box = document.getElementById(SELECTORS.inputBoxId);
    if (!box) return null;
    const bottomRow = findFooterRow(box);
    if (!bottomRow || !bottomRow.children[0]) return null;
    const leftGroup = bottomRow.children[0];
    const rightGroup = bottomRow.children[1] || null;

    let pill = document.getElementById('ag-live-metrics-pill');
    let isNewPill = false;
    if (!pill) {
      isNewPill = true;
      pill = document.createElement('div');
      pill.id = 'ag-live-metrics-pill';
      const text = document.createElement('span');
      text.id = 'ag-live-metrics-text';
      pill.appendChild(text);
      pill.addEventListener('mouseenter', () => {
        const tt = ensureMetricsTooltip();
        if (!tt || !tt.hasChildNodes()) return;
        const r = pill.getBoundingClientRect();
        const ttWidth = Math.min(440, Math.max(370, tt.offsetWidth || 400));
        const left = Math.max(12, Math.min(r.left, window.innerWidth - ttWidth - 16));
        const bottomPx = Math.min(window.innerHeight - r.top + 8, window.innerHeight - (tt.offsetHeight || 220) - 12);
        tt.style.left = left + 'px';
        tt.style.bottom = Math.max(8, bottomPx) + 'px';
        tt.setAttribute('data-visible', '1');
      });
      pill.addEventListener('mouseleave', () => {
        const tt = document.getElementById('ag-live-metrics-tooltip');
        if (tt) tt.removeAttribute('data-visible');
      });
    }

    if (isStudioManagedFooter(bottomRow)) {
      disconnectMetricsResizeObserver();
      if (bottomRow.getAttribute('data-ag-row-mode') !== 'middle') {
        bottomRow.setAttribute('data-ag-row-mode', 'middle');
      }
      if (pill.getAttribute('data-ag-row-mode') !== 'middle') {
        pill.setAttribute('data-ag-row-mode', 'middle');
      }
      if (pill.parentElement !== leftGroup) {
        leftGroup.appendChild(pill);
      }
      return pill;
    }

    syncMetricsResizeObserver(bottomRow, leftGroup, rightGroup);

    const rowW = bottomRow.clientWidth || 0;
    if (rowW <= 0) {
      if (!pill.parentElement) leftGroup.appendChild(pill);
      return pill;
    }
    const leftW = measureNaturalLeftWidth(leftGroup);
    const rightW = rightGroup ? rightGroup.offsetWidth || 0 : 0;
    const curLayoutSig = rowW + ':' + leftW + ':' + rightW;
    const isMountedHere =
      pill.parentElement === leftGroup || (bottomRow.parentElement && pill.parentElement === bottomRow.parentElement);
    if (!forceLayout && !isNewPill && isMountedHere && layoutSignature === curLayoutSig) {
      return pill;
    }

    layoutSignature = curLayoutSig;
    const availMiddleW = rowW - leftW - rightW - 8;
    const prevMode = resetHysteresis ? 'middle' : pill.getAttribute('data-ag-row-mode') || 'middle';
    const useBottomRow =
      prevMode === 'bottom' ? availMiddleW < MIDDLE_EXIT_BOTTOM_PX : availMiddleW < MIDDLE_ENTER_BOTTOM_PX;
    const rowMode = useBottomRow ? 'bottom' : 'middle';

    if (bottomRow.getAttribute('data-ag-row-mode') !== rowMode) {
      bottomRow.setAttribute('data-ag-row-mode', rowMode);
    }
    if (pill.getAttribute('data-ag-row-mode') !== rowMode) {
      pill.setAttribute('data-ag-row-mode', rowMode);
    }

    if (useBottomRow) {
      const cardParent = bottomRow.parentElement;
      if (cardParent && (pill.parentElement !== cardParent || pill.previousElementSibling !== bottomRow)) {
        bottomRow.after(pill);
      }
    } else if (pill.parentElement !== leftGroup) {
      leftGroup.appendChild(pill);
    }

    return pill;
  }

  function clearTooltip(tt) {
    if (!tt) return;
    tt.removeAttribute('data-visible');
    tt.removeAttribute('data-ag-pinned');
    tt.removeAttribute('data-ag-ux-tt');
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
      if (tooltip && data?.hasData) renderTooltip(tooltip, data.tooltipHtml || '');
      else clearTooltip(tooltip);
      renderSpeedSlots(pill, pill.querySelector('#ag-live-metrics-text'), data, { cid: current });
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
      const isHome = pathname === '/' || (!isChatRoute && !cid) || (!isChatRoute && Boolean(SELECTORS.homeGreeting && document.querySelector(SELECTORS.homeGreeting)));
      const pageType = isHome ? 'home' : 'chat';
      if (document.documentElement.getAttribute('data-ag-page-type') !== pageType) {
        document.documentElement.setAttribute('data-ag-page-type', pageType);
      }
      const route = pageType + '|' + cid;
      if (lastRoute !== route) {
        lastRoute = route;
        rt.inlineUndo.onInlineRouteChange();
        kernel.markDirty(['route', 'composer', 'subagent', 'overview', 'settings'], true);
      }

      if (!enabled) {
        const existing = document.getElementById('ag-live-metrics-pill');
        if (existing) existing.style.display = 'none';
        return;
      }

      if (!cid) {
        rawMetrics = null;
        window.__ag_watched_cascade_id = '';
        const pill = document.getElementById('ag-live-metrics-pill');
        if (pill && pill.style.display !== 'none') pill.style.display = 'none';
        clearTooltip(document.getElementById('ag-live-metrics-tooltip'));
        return;
      }

      if (cid !== window.__ag_watched_cascade_id) {
        window.__ag_watched_cascade_id = cid;
        layoutSignature = '';
        const ttEl = document.getElementById('ag-live-metrics-tooltip');
        const pill = ensureMetricsPill(true, true);
        rawMetrics = cache.get(cid) || null;
        if (rawMetrics) {
          if (ttEl) {
            ttEl.removeAttribute('data-visible');
            ttEl.removeAttribute('data-ag-pinned');
          }
          render(rawMetrics);
        } else {
          clearTooltip(ttEl);
          if (pill) pill.style.display = 'none';
        }
        if (typeof window.__agRequestMetrics === 'function') {
          try {
            window.__agRequestMetrics(cid);
          } catch {}
        }
      } else if (rawMetrics?.cascadeId === cid) {
        const pill = ensureMetricsPill();
        if (pill && rawMetrics.hasData && pill.style.display === 'none') refresh();
      }
    } catch {}
  }

  const restoreHistory = [];
  function start() {
    const trigger = () => {
      queueMicrotask(checkRoute);
      rt.frame(checkRoute);
      rt.later(checkRoute, 120);
    };
    for (const type of ['pushState', 'replaceState']) {
      const original = history[type];
      const wrapped = function (...args) {
        const result = original.apply(this, args);
        if (!state.disposed) trigger();
        return result;
      };
      history[type] = wrapped;
      restoreHistory.push(() => {
        if (history[type] === wrapped) history[type] = original;
      });
    }
    window.addEventListener('popstate', checkRoute);
    document.addEventListener('visibilitychange', checkRoute);
    kernel.register({ id: 'metrics-route', topics: ['route'], sync: checkRoute });
    const initial = window.__ag_last_metrics;
    if (initial?.cascadeId === extractCascadeId()) render(initial);
    checkRoute();
  }

  function dispose() {
    for (const restore of restoreHistory) restore();
    document.removeEventListener('visibilitychange', checkRoute);
    window.removeEventListener('popstate', checkRoute);
    disconnectMetricsResizeObserver();
    window.__ag_watched_cascade_id = '';
    cache.clear();
  }

  return { start, render, refresh, ensurePill: ensureMetricsPill, checkRoute, dispose };
}
