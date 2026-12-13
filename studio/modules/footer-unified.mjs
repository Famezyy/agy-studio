/**
 * Unified Footer Runtime Module:
 * 1. Drives the permanent 2-row composer footer architecture across main & side-panel composers:
 *      Row 1 (above hairline): [ + ] ... [ Turbo ] [ Mic ] [ Send/Stop ]
 *      Row 2 (below hairline): [ Model ] [ Context ] [ Speed ] [ Subagent ]  (left-aligned)
 * 2. Computes deterministic 4-tier progressive compression (`full | compact | tight | icon`)
 *    via ResizeObserver (`data-agy-dock-tier`) with zero wrapping or clipping.
 * 3. Syncs Context Ratio + unified 0/60/75 3-tier warnings across Footer, Quota Popover,
 *    and Overview Context card.
 * 4. Enhances #ag-live-metrics-pill with permanent child slots (0 innerHTML / 0 childList churn),
 *    live working dot, color-coded tok/s tiers, and progressive compression.
 */
import { OWN_FOOTER_PILL_IDS, OWN_ROW1_PILL_IDS, markOwn, setAttr, setLeafText } from '../core/dom.mjs';
import { getActiveRouteCid, isComposerRunning, isZhUi } from '../core/env.mjs';
import { createSplitSettleScheduler, getActiveSplitTransitionEl } from '../core/kernel.mjs';
import { installMetricsBus, renderSpeedSlots } from '../core/metrics-bus.mjs';

export function createFooterUnifiedRuntime({ onTierChange, kernel } = {}) {
  let disposed = false;
  let footerResizeObs = null;
  let resizeRafId = 0;
  const observedFooters = new Set();
  const observedWidths = new WeakMap();
  const layoutSigCache = new WeakMap();
  let gapPxCache = new WeakMap();
  let wrappedEnsureMetricsPill = null;
  let metricsBusCleanup = null;

  const speedActivity = {
    running: false,
    coolUntil: 0,
    lastMetricsText: '',
    lastCid: '',
  };

  function wrapEnsureMetricsPillOnce() {
    if (typeof window === 'undefined') return;
    const cur = window.__ag_ensure_metrics_pill_fn;
    if (typeof cur !== 'function' || cur === wrappedEnsureMetricsPill) return;
    const orig = cur.__agyOrigEnsure || cur;
    const wrapped = function (...args) {
      const pill = orig.apply(this, args);
      if (!disposed && pill) {
        markOwn(pill);
        const footer = document.querySelector('#antigravity\\.agentSidePanelInputBox .agy-composer-footer')
          || document.querySelector('.agy-composer-footer');
        const leftGroup = footer?.children?.[0];
        if (leftGroup && pill.parentElement !== leftGroup) {
          leftGroup.appendChild(pill);
        }
        setAttr(pill, 'data-ag-row-mode', 'middle');
        if (footer) setAttr(footer, 'data-ag-row-mode', 'middle');
      }
      return pill;
    };
    wrapped.__agyOrigEnsure = orig;
    wrappedEnsureMetricsPill = wrapped;
    window.__ag_ensure_metrics_pill_fn = wrapped;
  }

  const splitSettle = createSplitSettleScheduler(() => { sync(); repositionOpenQuotaPopover(); }, () => disposed);

  function repositionOpenQuotaPopover() {
    const pop = document.getElementById('ag-claude-quota-popover');
    const ring = document.getElementById('ag-claude-ctx-ring');
    if (!pop || !ring || pop.getAttribute('data-open') !== 'true') return;
    const r = ring.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return;
    const popW = pop.offsetWidth || 296;
    const leftPx = `${Math.round(Math.max(12, Math.min(r.left, window.innerWidth - popW - 14)))}px`;
    const bottomPx = `${Math.round(Math.max(10, window.innerHeight - r.top + 8))}px`;
    if (pop.style.left !== leftPx) pop.style.left = leftPx;
    if (pop.style.bottom !== bottomPx) pop.style.bottom = bottomPx;
  }

  function watchFooters(footers) {
    if (typeof ResizeObserver !== 'function') return;
    if (!footerResizeObs) {
      footerResizeObs = new ResizeObserver((entries) => {
        if (disposed) return;
        for (const entry of entries || []) {
          const w = Math.round(entry?.contentRect?.width || 0);
          if (w > 0 && entry.target) observedWidths.set(entry.target, w);
          const lg = entry?.target?.children?.[0];
          if (lg) gapPxCache.delete(lg);
          if (entry?.target) gapPxCache.delete(entry.target);
        }
        const activeSplit = getActiveSplitTransitionEl();
        if (activeSplit) { splitSettle.schedule(activeSplit, 180, true); return; }
        if (resizeRafId) return;
        resizeRafId = requestAnimationFrame(() => {
          resizeRafId = 0;
          if (disposed) return;
          const lateSplit = getActiveSplitTransitionEl();
          if (lateSplit) { splitSettle.schedule(lateSplit, 180, true); return; }
          sync();
          repositionOpenQuotaPopover();
        });
      });
    }
    for (const f of footers) {
      if (!observedFooters.has(f)) {
        observedFooters.add(f);
        footerResizeObs.observe(f);
      }
    }
    for (const f of Array.from(observedFooters)) {
      if (!f.isConnected) {
        try { footerResizeObs.unobserve(f); } catch {}
        observedFooters.delete(f);
      }
    }
  }

  function simplifyPopoverReset(pop, ratioText) {
    if (!pop || !ratioText) return;
    const firstReset = pop.querySelector(':scope > .ag-qp-item .ag-qp-reset');
    if (firstReset) setLeafText(firstReset, ratioText);
  }

  let lastRatioText = '';
  let lastCtxCid = '';
  const onQuotaPopRendered = () => {
    if (disposed || !lastRatioText) return;
    const pop = document.getElementById('ag-claude-quota-popover');
    if (pop) simplifyPopoverReset(pop, lastRatioText);
  };
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('agy:quota-popover-rendered', onQuotaPopRendered);
  }

  const ga = (el, a) => el?.getAttribute?.(a) || '';
  const isExtraChip = (ch, addCtxBtn, includeMainSub) =>
    ch.id !== 'agy-capsule-picker-host' && !ch.hasAttribute('data-agy-picker-host') &&
    ga(ch, 'data-agy-model-wrap') !== '1' && !ch.hasAttribute('data-agy-sub-pill') &&
    (includeMainSub ? ch.id === 'agy-main-subagent-pill' || !OWN_FOOTER_PILL_IDS.has(ch.id) : !OWN_FOOTER_PILL_IDS.has(ch.id)) &&
    ch.tagName !== 'INPUT' && ch !== addCtxBtn &&
    ga(ch, 'data-deck-model-bubble') !== 'hidden' && !ch.querySelector?.('button[data-deck-model-bubble="hidden"]');

  function hasExtraVisibleChip(leftGroup, addCtxBtnArg, skipRect = false) {
    if (!leftGroup) return false;
    const addCtxBtn = addCtxBtnArg !== undefined ? addCtxBtnArg : leftGroup.querySelector(':scope > button:first-of-type');
    for (const ch of leftGroup.children) {
      if (!isExtraChip(ch, addCtxBtn, true) || ch.hidden || ch.style.display === 'none') continue;
      if (skipRect) return true;
      const r = ch.getBoundingClientRect();
      if (r.width > 1 && r.height > 1) return true;
    }
    return false;
  }

  const DOCK_TIERS = ['full', 'compact', 'tight', 'icon'];

  function computeDockTier(footerW, hasSubChip) {
    if (hasSubChip) {
      if (footerW >= 575) return 'full';
      if (footerW >= 445) return 'compact';
      if (footerW >= 305) return 'tight';
      return 'icon';
    }
    if (footerW >= 465) return 'full';
    if (footerW >= 355) return 'compact';
    if (footerW >= 255) return 'tight';
    return 'icon';
  }

  function applyDockTier(footer, leftGroup, dockTier) {
    setAttr(footer, 'data-agy-has-row2', 'true');
    setAttr(footer, 'data-agy-dock-tier', dockTier);
    const pickerHost = leftGroup?.querySelector(':scope > [data-agy-picker-host="1"]');
    if (pickerHost) {
      setAttr(pickerHost, 'data-agy-dock-tier', dockTier);
      const strip = pickerHost.shadowRoot?.getElementById('deck-metrics-strip');
      if (strip) setAttr(strip, 'data-dock-tier', dockTier);
    }
  }

  function readComputedGapPx(el, fallback = 6) {
    if (!el || typeof getComputedStyle !== 'function') return fallback;
    if (gapPxCache.has(el)) return gapPxCache.get(el);
    try {
      const cs = getComputedStyle(el);
      const raw = parseFloat(cs?.columnGap || cs?.gap || '');
      const val = Number.isFinite(raw) && raw >= 0 ? raw : fallback;
      gapPxCache.set(el, val);
      return val;
    } catch {
      return fallback;
    }
  }

  function isRow1Overflowing(footer, leftGroup, footerW, addCtxBtnArg, { gapPx = 6, slackPx = 0 } = {}) {
    if (!footer || !leftGroup || footerW <= 0) return false;
    const rightGroup = footer.children?.[1];
    if (!rightGroup) return false;
    const rightRect = rightGroup.getBoundingClientRect?.();
    if (!rightRect || rightRect.width <= 1) return false;
    const addCtxBtn = addCtxBtnArg !== undefined ? addCtxBtnArg : leftGroup.querySelector(':scope > button:first-of-type');
    let leftRow1W = 0;
    let count = 0;
    if (addCtxBtn) {
      const ar = addCtxBtn.getBoundingClientRect?.();
      if (ar && ar.width > 1) {
        leftRow1W += ar.width;
        count += 1;
      }
    }
    for (const ch of leftGroup.children) {
      if (!OWN_ROW1_PILL_IDS.has(ch.id) || ch.hidden || ch.style?.display === 'none') continue;
      if (typeof getComputedStyle === 'function') {
        try {
          if (getComputedStyle(ch)?.display === 'none') continue;
        } catch {}
      }
      const r = ch.getBoundingClientRect?.();
      if (r && r.width > 1 && r.height > 1) {
        leftRow1W += r.width;
        count += 1;
      }
    }
    if (count === 0) return false;
    const totalW = leftRow1W + Math.max(0, count - 1) * gapPx + rightRect.width + 8 + slackPx;
    return totalW > footerW - 2;
  }

  function isRow2Overflowing(footer, leftGroup, footerW, addCtxBtnArg) {
    if (!leftGroup) return false;
    const addCtxBtn = addCtxBtnArg !== undefined ? addCtxBtnArg : leftGroup.querySelector(':scope > button:first-of-type');
    const rects = [];

    const pickerHost = leftGroup.querySelector(':scope > [data-agy-picker-host="1"]');
    const modelBtn = pickerHost?.shadowRoot?.querySelector('button.dk-pill[data-el="modelPicker"]');
    if (modelBtn) {
      const mr = modelBtn.getBoundingClientRect();
      if (mr.width > 1 && mr.height > 1) rects.push(mr);
    }

    for (const ch of leftGroup.children) {
      if (ch === addCtxBtn || OWN_ROW1_PILL_IDS.has(ch.id)) continue;
      if (ch.tagName === 'INPUT' || ch.hasAttribute('data-agy-picker-host') || ch.getAttribute?.('data-agy-model-wrap') === '1') continue;
      if (ch.getAttribute?.('data-deck-model-bubble') === 'hidden' || ch.querySelector?.('button[data-deck-model-bubble="hidden"]')) continue;
      const r = ch.getBoundingClientRect();
      if (r.width > 1 && r.height > 1) rects.push(r);
    }

    if (rects.length <= 1) return false;
    const minTop = Math.min(...rects.map((r) => r.top));
    if (rects.some((r) => r.top - minTop > 10)) return true;
    const totalW = rects.reduce((sum, r) => sum + r.width, 0) + (rects.length - 1) * 5;
    return totalW > footerW - 2;
  }

  const ensureSpan = (parent, cls, hidden = false) => {
    let el = parent.querySelector(`.${cls}`);
    if (!el) { el = document.createElement('span'); el.className = cls; if (hidden) el.hidden = true; parent.appendChild(el); }
    return el;
  };

  function buildFooterLayoutSig(footer, leftGroup, footerW, addCtxBtn, speedPill) {
    const strip = leftGroup?.querySelector(':scope > [data-agy-picker-host="1"]')?.shadowRoot?.getElementById('deck-metrics-strip');
    const mb = strip?.querySelector('button.dk-pill[data-el="modelPicker"]');
    const ring = footer.querySelector('#ag-claude-ctx-ring');
    const spd = speedPill || footer.querySelector('#ag-live-metrics-pill');
    const pillSigs = [];
    if (leftGroup) {
      for (const ch of leftGroup.children) {
        const vis = `${ch.hidden ? '1' : '0'}:${ch.style?.display === 'none' ? '0' : '1'}`;
        if (ch.hasAttribute('data-agy-sub-pill') || ch.id === 'agy-main-subagent-pill' || OWN_ROW1_PILL_IDS.has(ch.id)) {
          pillSigs.push(`${ga(ch, 'data-agy-sub-pill') || ch.id}:${vis}:${ga(ch, 'data-sig')}`);
        } else if (isExtraChip(ch, addCtxBtn, false)) {
          pillSigs.push(`extra:${vis}:${ga(ch, 'data-sig') || ch.textContent?.trim() || ''}`);
        }
      }
    }
    return [
      footerW, mb?.dataset?.label || '', ga(mb, 'data-is-orch'), mb?.querySelector('.dk-mp-effort')?.textContent || '',
      ga(ring, 'data-agy-has-ratio'), ga(ring, 'data-agy-has-tight'), ga(ring, 'data-agy-has-gen'),
      ring?.querySelector('.agy-ctx-gen-badge')?.textContent || '', ga(ring, 'data-agy-ctx-compacting'),
      ring?.querySelector('.agy-ctx-full')?.textContent || '',
      spd ? (spd.hidden ? '1' : '0') : '', ga(spd, 'data-agy-working-placeholder'),
      spd ? (spd.querySelector('#ag-live-metrics-text')?.textContent?.length || 0) : 0,
      pillSigs.join(';'), ga(document.documentElement, 'data-ag-ux-lang'), ga(addCtxBtn, 'aria-label'),
      ga(footer, 'data-agy-dock-tier'), ga(strip, 'data-dock-tier'), ga(footer, 'data-agy-has-row2'),
    ].join('|');
  }

  function readContextData(snapshot) {
    const ring = document.getElementById('ag-claude-ctx-ring');
    const pop = document.getElementById('ag-claude-quota-popover');
    const ovCtxCard = document.querySelector('#ag-claude-ov-sections [data-ov-card="context"]');
    if (!ring) return null;

    const cState = ring.getAttribute('data-compact-state');
    const title = ring.getAttribute('title') || '';
    let ratioText = '';
    const rm = title.match(/(\d+(?:\.\d+)?[kKmM]?\s*\/\s*\d+(?:\.\d+)?[kKmM]?)/);
    if (rm) ratioText = rm[1].replace(/\s*\/\s*/, ' / ');

    let pct = NaN;
    const m = title.match(/\((\d+(?:\.\d+)?)%/);
    if (m) pct = parseFloat(m[1]);
    let pm = null;
    if (!Number.isFinite(pct) && ratioText && pop && pop.getAttribute('data-open') === 'true') {
      const pctEl = pop.querySelector('.ag-qp-item .ag-qp-pct');
      pm = (pctEl?.textContent || '').match(/(\d+(?:\.\d+)?)%/);
      if (pm) pct = parseFloat(pm[1]);
    }
    const arc = ring.querySelector('.ag-ctx-ring-arc');
    let hasArcPct = false;
    if (!Number.isFinite(pct) && cState !== 'compacted') {
      const offset = parseFloat(arc?.style?.strokeDashoffset || '');
      if (Number.isFinite(offset)) {
        const circ = 2 * Math.PI * 7;
        const arcPct = Math.max(0, Math.min(100, Math.round((1 - offset / circ) * 100)));
        if (arc?.style?.strokeOpacity !== '0' && arcPct > 0) {
          pct = arcPct;
          hasArcPct = true;
        }
      }
    }

    const isZh = snapshot ? snapshot.isZh : isZhUi();
    const isCompacting = cState === 'compacting';
    let fullText = '';
    let tightText = '';
    if (isCompacting) {
      fullText = isZh ? '压缩中…' : 'Compacting…';
      tightText = '';
    } else {
      const hasPctSource = Boolean(ratioText || m || pm || hasArcPct);
      tightText = hasPctSource && Number.isFinite(pct)
        ? `${Math.round(pct)}%`
        : (ratioText ? ratioText.split('/')[0].trim() : '');
      fullText = ratioText || tightText;
    }
    const hasRatio = Boolean(fullText || tightText);
    const hasTight = Boolean(tightText);
    const tier = isCompacting || cState === 'compacted'
      ? null
      : (!Number.isFinite(pct) || pct < 60 ? 'cool' : pct >= 75 ? 'crit' : 'warn');
    const metricsPayload = snapshot ? snapshot.metrics : (typeof window !== 'undefined' ? window.__ag_last_metrics || null : null);
    const activeCid = snapshot ? snapshot.cid : getActiveRouteCid();
    const validGenPayload =
      activeCid && metricsPayload && metricsPayload.hasData && (!metricsPayload.cascadeId || metricsPayload.cascadeId === activeCid)
        ? metricsPayload
        : null;
    const compactionCount = Math.max(0, Number(validGenPayload?.metrics?.compactionCount || validGenPayload?.stats?.compactions || 0));

    return {
      ring,
      pop,
      ovCtxCard,
      activeCid,
      ratioText,
      isCompacting,
      compactingAttr: isCompacting ? '1' : '0',
      fullText,
      tightText,
      hasRatio,
      hasTight,
      tier,
      compactionCount,
    };
  }

  function writeContextData(ctx) {
    if (!ctx || !ctx.ring) return;
    const { ring, pop, ovCtxCard, activeCid, ratioText, isCompacting, compactingAttr, fullText, tightText, hasRatio, hasTight, tier, compactionCount } = ctx;
    markOwn(ring);
    if (activeCid !== lastCtxCid) {
      lastCtxCid = activeCid;
      lastRatioText = '';
    }
    lastRatioText = ratioText;

    const ratioSpan = ensureSpan(ring, 'agy-ctx-ratio');
    const fullSpan = ensureSpan(ratioSpan, 'agy-ctx-full');
    const tightSpan = ensureSpan(ratioSpan, 'agy-ctx-tight');
    const genSpan = ensureSpan(ring, 'agy-ctx-gen-badge', true);

    setAttr(ring, 'data-agy-ctx-compacting', compactingAttr);
    setLeafText(fullSpan, fullText);
    setLeafText(tightSpan, tightText);

    const showGen = !isCompacting && compactionCount >= 1;
    if (showGen) {
      setLeafText(genSpan, `G${compactionCount}`);
      if (genSpan.hidden) genSpan.hidden = false;
      setAttr(ring, 'data-agy-has-gen', 'true');
      setAttr(ring, 'data-agy-gen-warn', compactionCount >= 2 ? '1' : null);
    } else {
      if (!genSpan.hidden) genSpan.hidden = true;
      setAttr(ring, 'data-agy-has-gen', null);
      setAttr(ring, 'data-agy-gen-warn', null);
    }

    if (ratioSpan.hidden !== !hasRatio) ratioSpan.hidden = !hasRatio;
    setAttr(ring, 'data-agy-has-ratio', hasRatio ? 'true' : null);
    setAttr(ring, 'data-agy-has-tight', hasTight ? '1' : '0');

    if (!isCompacting && pop && ratioText && pop.getAttribute('data-open') === 'true') simplifyPopoverReset(pop, ratioText);
    setAttr(ring, 'data-agy-ctx-tier', tier);
    if (pop) setAttr(pop, 'data-agy-ctx-tier', tier);
    if (ovCtxCard) setAttr(ovCtxCard, 'data-agy-ctx-tier', tier);
  }

  function readFootersLayout(snapshot) {
    const excluded = '[data-testid="side-question-tab-content"], [data-testid="voice-dock-composer"]';
    const footers = snapshot
      ? snapshot.footers
      : Array.from(document.querySelectorAll('.agy-composer-footer')).filter((f) => !f.closest(excluded));
    const splitAnimating = snapshot
      ? snapshot.splitAnimating
      : Boolean(document.querySelector('[data-testid="aux-pane-split"][data-split-transition]'));

    const items = [];
    for (const footer of footers) {
      const cachedW = observedWidths.get(footer);
      const footerW = cachedW > 0 ? cachedW : Math.round(footer.getBoundingClientRect().width);
      if (footerW <= 0) continue;
      const leftGroup = footer.children[0];
      const addCtxBtn = leftGroup?.querySelector(':scope > button:first-of-type') || null;
      const speedPill = footer.querySelector('#ag-live-metrics-pill')
        || (footer.nextElementSibling?.id === 'ag-live-metrics-pill' ? footer.nextElementSibling : null)
        || footer.parentElement?.querySelector?.(':scope > #ag-live-metrics-pill')
        || null;
      const sigW = splitAnimating ? `${Math.floor(footerW / 24) * 24}:anim` : footerW;
      items.push({ footer, leftGroup, addCtxBtn, speedPill, footerW, sigW });
    }
    return { footers, items, splitAnimating };
  }

  function writeFootersLayout(layoutData) {
    if (!layoutData) return;
    watchFooters(layoutData.footers);
    const splitAnimating = Boolean(layoutData.splitAnimating);
    if (splitAnimating) {
      const activeSplit = getActiveSplitTransitionEl();
      if (activeSplit) splitSettle.schedule(activeSplit);
    }

    for (const item of layoutData.items) {
      const { footer, leftGroup, addCtxBtn, speedPill, footerW, sigW } = item;
      const shell = footer.parentElement;
      if (shell && shell.tagName === 'DIV' && footer.closest?.('[data-testid="agent-input-box"]')) {
        setAttr(shell, 'data-maga-footer-shell', '1');
      }
      if (addCtxBtn) {
        const tipId = addCtxBtn.getAttribute('data-tooltip-id');
        if (tipId) {
          addCtxBtn.setAttribute('data-agy-suppressed-tip', tipId);
          addCtxBtn.removeAttribute('data-tooltip-id');
        }
        if (addCtxBtn.hasAttribute('title')) addCtxBtn.removeAttribute('title');
        const suppressed = addCtxBtn.getAttribute('data-agy-suppressed-tip');
        if (suppressed) {
          const tipNode = document.getElementById(suppressed);
          if (tipNode && tipNode.style.display !== 'none') tipNode.style.display = 'none';
        }
      }

      if (leftGroup && speedPill && speedPill.parentElement !== leftGroup) {
        leftGroup.appendChild(speedPill);
        setAttr(speedPill, 'data-ag-row-mode', 'middle');
        setAttr(footer, 'data-ag-row-mode', 'middle');
        layoutSigCache.delete(footer);
      }

      // Short-circuit BEFORE any getBoundingClientRect / getComputedStyle / applyDockTier work
      const prevSig = buildFooterLayoutSig(footer, leftGroup, sigW, addCtxBtn, speedPill);
      if (layoutSigCache.get(footer) === prevSig) continue;

      const hasSubChip = hasExtraVisibleChip(leftGroup, addCtxBtn, splitAnimating);
      const targetTier = computeDockTier(footerW, hasSubChip);
      const prevTier = footer.getAttribute('data-agy-dock-tier') || '';
      const prevTierIdx = DOCK_TIERS.indexOf(prevTier);
      let tierIdx = DOCK_TIERS.indexOf(targetTier);
      if (tierIdx < 0) tierIdx = 0;

      applyDockTier(footer, leftGroup, DOCK_TIERS[tierIdx]);
      if (!splitAnimating) {
        const row1GapPx = readComputedGapPx(leftGroup, 6);
        while (
          tierIdx < DOCK_TIERS.length - 1 &&
          (isRow2Overflowing(footer, leftGroup, footerW, addCtxBtn) ||
            isRow1Overflowing(footer, leftGroup, footerW, addCtxBtn, {
              gapPx: row1GapPx,
              slackPx: prevTierIdx > tierIdx ? 4 : 0,
            }))
        ) {
          tierIdx += 1;
          applyDockTier(footer, leftGroup, DOCK_TIERS[tierIdx]);
        }
      }

      layoutSigCache.set(
        footer,
        buildFooterLayoutSig(footer, leftGroup, sigW, addCtxBtn, speedPill)
      );

      if (DOCK_TIERS[tierIdx] !== prevTier && typeof onTierChange === 'function') {
        onTierChange();
      }
    }
  }

  function writeSpeedCapsule(speedData) {
    if (!speedData || !speedData.pill || !speedData.textEl) return;
    const { pill, textEl, cid, running, isZh, now, payload } = speedData;
    const { parsed } = renderSpeedSlots(pill, textEl, payload, { cid, running, isZh });

    if (cid !== speedActivity.lastCid) {
      speedActivity.lastCid = cid;
      speedActivity.coolUntil = 0;
      speedActivity.lastMetricsText = '';
      speedActivity.running = running;
      const tt = document.getElementById('ag-live-metrics-tooltip');
      if (tt) {
        tt.removeAttribute('data-visible');
        tt.removeAttribute('data-ag-pinned');
      }
    } else if (!parsed) {
      const tt = document.getElementById('ag-live-metrics-tooltip');
      if (tt) {
        tt.removeAttribute('data-visible');
        tt.removeAttribute('data-ag-pinned');
      }
    }

    const currentText = parsed?.fullText || '';
    if (currentText && pill.title !== currentText) {
      pill.title = currentText;
    }

    if (running) {
      speedActivity.coolUntil = 0;
    } else if (speedActivity.running) {
      speedActivity.coolUntil = now + 15000;
    } else if (currentText && speedActivity.lastMetricsText && currentText !== speedActivity.lastMetricsText) {
      speedActivity.coolUntil = Math.max(speedActivity.coolUntil, now + 15000);
    }
    speedActivity.running = running;
    if (currentText) speedActivity.lastMetricsText = currentText;

    const motion = running ? 'active' : speedActivity.coolUntil > now ? 'recent' : 'idle';
    const tps = parsed ? parsed.tps : NaN;
    const tier = !Number.isFinite(tps) || tps <= 0
      ? 'unknown'
      : tps >= 25
        ? 'fast'
        : tps >= 10
          ? 'mid'
          : 'slow';

    setAttr(pill, 'data-agy-motion', motion);
    setAttr(pill, 'data-agy-speed-tier', tier);
  }

  function read(snapshot = null) {
    if (disposed) return null;
    const pill = document.getElementById('ag-live-metrics-pill');
    const textEl = pill?.querySelector('#ag-live-metrics-text') || null;
    const cid = snapshot ? snapshot.cid : getActiveRouteCid();
    const running = snapshot ? snapshot.isRunning : isComposerRunning();
    const isZh = snapshot ? snapshot.isZh : isZhUi();
    const now = snapshot ? snapshot.now : Date.now();
    const payload = snapshot ? snapshot.metrics : (typeof window !== 'undefined' ? window.__ag_last_metrics || null : null);

    return {
      speedData: pill && textEl ? { pill, textEl, cid, running, isZh, now, payload } : null,
      contextData: readContextData(snapshot),
      layoutData: readFootersLayout(snapshot),
    };
  }

  function write(snapshot = null, planArg = undefined) {
    if (disposed) return;
    wrapEnsureMetricsPillOnce();
    const plan = planArg !== undefined ? planArg : read(snapshot);
    if (!plan) return;
    writeSpeedCapsule(plan.speedData);
    writeContextData(plan.contextData);
    writeFootersLayout(plan.layoutData);
  }

  function mount() {
    if (disposed || metricsBusCleanup) return;
    if (typeof window !== 'undefined' && window.__ag_metrics_ro) {
      try { window.__ag_metrics_ro.disconnect(); } catch {}
      window.__ag_metrics_ro = null;
      window.__ag_metrics_ro_target = null;
      window.__ag_metrics_ro_observed = null;
    }
    metricsBusCleanup = installMetricsBus({
      onMetrics: () => {
        if (!disposed) kernel?.markDirty('metrics', true);
      },
    });
  }

  function sync() {
    if (disposed) return;
    write(null, read(null));
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    metricsBusCleanup?.();
    metricsBusCleanup = null;
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('agy:quota-popover-rendered', onQuotaPopRendered);
    }
    if (wrappedEnsureMetricsPill && window.__ag_ensure_metrics_pill_fn === wrappedEnsureMetricsPill) {
      window.__ag_ensure_metrics_pill_fn = wrappedEnsureMetricsPill.__agyOrigEnsure;
    }
    wrappedEnsureMetricsPill = null;
    if (resizeRafId) {
      cancelAnimationFrame(resizeRafId);
      resizeRafId = 0;
    }
    splitSettle.clear();
    if (footerResizeObs) {
      footerResizeObs.disconnect();
      footerResizeObs = null;
    }
    observedFooters.clear();
    gapPxCache = new WeakMap();
    document.querySelectorAll('.agy-composer-footer[data-agy-dock-tier]').forEach((el) => {
      el.removeAttribute('data-agy-dock-tier');
      el.removeAttribute('data-agy-has-row2');
    });
    document.querySelectorAll('[data-maga-footer-shell]').forEach((el) => el.removeAttribute('data-maga-footer-shell'));
    const rmAttrs = (el, list) => { for (const a of list) el.removeAttribute(a); };
    const ring = document.getElementById('ag-claude-ctx-ring');
    if (ring) {
      rmAttrs(ring, ['data-agy-ctx-tier', 'data-agy-ctx-compacting', 'data-agy-has-ratio', 'data-agy-has-tight', 'data-agy-has-gen', 'data-agy-gen-warn']);
      ring.querySelector('.agy-ctx-ratio')?.remove();
      ring.querySelector('.agy-ctx-gen-badge')?.remove();
    }
    document.getElementById('ag-claude-quota-popover')?.removeAttribute('data-agy-ctx-tier');
    document.querySelector('#ag-claude-ov-sections [data-ov-card="context"]')?.removeAttribute('data-agy-ctx-tier');
    const pill = document.getElementById('ag-live-metrics-pill');
    if (pill) {
      rmAttrs(pill, ['data-agy-motion', 'data-agy-speed-tier', 'data-agy-has-speed-num', 'data-agy-working-placeholder']);
      for (const sel of [':scope > .agy-speed-dot', '[data-agy-working-label="1"]', '[data-agy-speed-short="1"]']) pill.querySelector(sel)?.remove();
      const textEl = pill.querySelector('#ag-live-metrics-text');
      if (textEl) { textEl.removeAttribute('data-agy-speed-slots'); delete textEl._agySlots; }
      for (const a of ['data-agy-speed-num', 'data-agy-speed-extra']) pill.querySelectorAll(`[${a}="1"]`).forEach((el) => el.removeAttribute(a));
    }
  }

  return {
    topics: ['composer', 'metrics', 'route', 'prefs', 'subagent'],
    mount,
    read,
    write,
    sync,
    dispose,
  };
}
