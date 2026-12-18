/**
 * Unified Footer Runtime Module:
 * 1. Drives the permanent 2-row composer footer architecture across main & side-panel composers:
 *      Row 1 (above hairline): [ + ] ... [ Turbo ] [ Mic ] [ Send/Stop ]
 *      Row 2 (below hairline): [ Model ] [ Context ] [ Speed ] [ Subagent ]  (left-aligned)
 * 2. Computes deterministic 4-tier progressive compression (`full | compact | tight | icon`)
 *    via ResizeObserver (`data-agy-dock-tier`) with zero wrapping or clipping.
 * 3. Syncs Context Ratio + unified 0/60/75 3-tier warnings across Footer, Quota Popover,
 *    and Overview Context card.
 * 4. Enhances #ag-live-metrics-pill with permanent child slots (0 childList churn),
 *    live working dot, color-coded tok/s tiers, and progressive compression.
 */
import {
  OWN_FOOTER_PILL_IDS, OWN_ROW1_PILL_IDS, markOwn, setAttr, setLeafText, appendNode, dropAttr, elementById, findAll,
  findOne, hasAttr, nearest, newElement, pageElement, pageElements, readAttr, rectOf, writeAttr, ATTR_AGY_CTX_TIER,
  ATTR_AGY_DOCK_TIER, ATTR_AGY_HAS_RATIO, ATTR_AGY_HAS_ROW2, ATTR_AGY_HAS_SPEED_NUM, ATTR_AGY_MODEL_WRAP, ATTR_AGY_MOTION,
  ATTR_AGY_PICKER_HOST, ATTR_AGY_SPEED_TIER, ATTR_AGY_SUB_PILL, ATTR_AGY_WORKING_PLACEHOLDER, ATTR_AG_ROW_MODE,
  ATTR_AG_UX_LANG, ATTR_ARIA_LABEL, ATTR_DECK_MODEL_BUBBLE, ATTR_DOCK_TIER, ATTR_MAGA_FOOTER_SHELL, ATTR_OPEN, ATTR_SIG,
  SEL_AGENT_INPUT_BOX, SEL_AGY_COMPOSER_FOOTER, SEL_AG_LIVE_METRICS_PILL, SEL_AG_LIVE_METRICS_TEXT,
  SEL_AUX_PANE_SPLIT_SPLIT_TRANSITION, SEL_BUTTON_DECK_MODEL_BUBBLE_HIDDEN, SEL_SCOPE_BUTTON_FIRST_OF_TYPE,
  SEL_SIDE_QUESTION_TAB_CONTENT_VOICE_DOCK_COMPOSER, UI_AGY_CAPSULE_PICKER_HOST, UI_AGY_MAIN_SUBAGENT_PILL,
  UI_AG_CLAUDE_CTX_RING, UI_AG_CLAUDE_QUOTA_POPOVER, UI_AG_LIVE_METRICS_PILL, UI_AG_LIVE_METRICS_TOOLTIP,
} from '../core/dom.mjs';
import { getActiveRouteCid, isComposerRunning, isZhUi, hasWindow, isCallable, isFiniteNumber } from '../core/env.mjs';
import { createSplitSettleScheduler, getActiveSplitTransitionEl } from '../core/kernel.mjs';
import { renderSpeedSlots, RING_CIRC, applyQuotaPosition, hideMetricsTooltip } from '../core/metrics-bus.mjs';

const ATTR_AGY_CTX_COMPACTING = 'data-agy-ctx-compacting', ATTR_AGY_GEN_WARN = 'data-agy-gen-warn';
const ATTR_AGY_HAS_GEN = 'data-agy-has-gen', ATTR_AGY_HAS_TIGHT = 'data-agy-has-tight';
const SEL_AG_CLAUDE_OV_SECTIONS_OV_CARD_CONTEXT = '#ag-claude-ov-sections [data-ov-card="context"]';
const SEL_SCOPE_AGY_PICKER_HOST_1 = ':scope > [data-agy-picker-host="1"]';

export function createFooterUnifiedRuntime({ onTierChange } = {}) {
  let disposed = false, footerResizeObs = null, resizeRafId = 0;
  const observedFooters = new Set(), observedWidths = new WeakMap(), layoutSigCache = new WeakMap();
  let gapPxCache = new WeakMap();
  const speedActivity = { running: false, coolUntil: 0, lastMetricsText: '', lastCid: '' };
  const splitSettle = createSplitSettleScheduler(() => { sync(); repositionOpenQuotaPopover(); }, () => disposed);

  function repositionOpenQuotaPopover() {
    const pop = elementById(UI_AG_CLAUDE_QUOTA_POPOVER), ring = elementById(UI_AG_CLAUDE_CTX_RING);
    if (!pop || !ring || readAttr(pop, ATTR_OPEN) !== 'true') return;
    const r = rectOf(ring);
    if (r.width <= 0 || r.height <= 0) return;
    const popW = pop.offsetWidth || 296;
    applyQuotaPosition(pop, {
      left: Math.round(Math.max(12, Math.min(r.left, window.innerWidth - popW - 14))),
      bottom: Math.round(Math.max(10, window.innerHeight - r.top + 8)),
    });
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
    for (const f of footers) { if (!observedFooters.has(f)) { observedFooters.add(f); footerResizeObs.observe(f); } }
    for (const f of Array.from(observedFooters)) {
      if (!f.isConnected) { try { footerResizeObs.unobserve(f); } catch {} observedFooters.delete(f); }
    }
  }

  function simplifyPopoverReset(pop, ratioText) {
    if (!pop || !ratioText) return;
    const firstReset = findOne(pop, ':scope > .ag-qp-item .ag-qp-reset');
    // The popover also reports output tokens. Only repair a stale ratio.
    if (firstReset && !firstReset.textContent.startsWith(ratioText)) setLeafText(firstReset, ratioText);
  }

  const ga = (el, a) => readAttr(el, a) || '';
  const isPortalSentinel = (ch) => {
    if (!ch) return false;
    if (hasAttr(ch, 'data-base-ui-focus-guard') || hasAttr(ch, 'data-floating-ui-focus-guard') || hasAttr(ch, 'data-radix-focus-guard')) return true;
    if (ch.tagName === 'SPAN' && (hasAttr(ch, 'aria-owns') || (readAttr(ch, 'aria-hidden') === 'true' && !ch.textContent?.trim() && ch.childElementCount === 0))) return true;
    const pos = ch.style?.position;
    return pos === 'fixed' || pos === 'absolute';
  };
  const isExtraChip = (ch, addCtxBtn, includeMainSub) =>
    !isPortalSentinel(ch) &&
    ch.id !== UI_AGY_CAPSULE_PICKER_HOST && !hasAttr(ch, ATTR_AGY_PICKER_HOST) && ga(ch, ATTR_AGY_MODEL_WRAP) !== '1' && !hasAttr(ch, ATTR_AGY_SUB_PILL) &&
    (includeMainSub ? ch.id === UI_AGY_MAIN_SUBAGENT_PILL || !OWN_FOOTER_PILL_IDS.has(ch.id) : !OWN_FOOTER_PILL_IDS.has(ch.id)) &&
    ch.tagName !== 'INPUT' && ch !== addCtxBtn &&
    ga(ch, ATTR_DECK_MODEL_BUBBLE) !== 'hidden' && !findOne(ch, SEL_BUTTON_DECK_MODEL_BUBBLE_HIDDEN);

  function hasExtraVisibleChip(leftGroup, addCtxBtnArg, skipRect = false) {
    if (!leftGroup) return false;
    const addCtxBtn = addCtxBtnArg !== undefined ? addCtxBtnArg : findOne(leftGroup, SEL_SCOPE_BUTTON_FIRST_OF_TYPE);
    for (const ch of leftGroup.children) {
      if (!isExtraChip(ch, addCtxBtn, true) || ch.hidden || ch.style.display === 'none') continue;
      if (skipRect) return true;
      const r = rectOf(ch);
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
    setAttr(footer, ATTR_AGY_HAS_ROW2, 'true');
    setAttr(footer, ATTR_AGY_DOCK_TIER, dockTier);
    const pickerHost = findOne(leftGroup, SEL_SCOPE_AGY_PICKER_HOST_1);
    if (pickerHost) {
      setAttr(pickerHost, ATTR_AGY_DOCK_TIER, dockTier);
      const strip = pickerHost.shadowRoot?.getElementById('deck-metrics-strip');
      if (strip) setAttr(strip, ATTR_DOCK_TIER, dockTier);
    }
  }

  function readComputedGapPx(el, fallback = 6) {
    if (!el || typeof getComputedStyle !== 'function') return fallback;
    if (gapPxCache.has(el)) return gapPxCache.get(el);
    try {
      const cs = getComputedStyle(el), raw = parseFloat(cs?.columnGap || cs?.gap || '');
      const val = isFiniteNumber(raw) && raw >= 0 ? raw : fallback;
      gapPxCache.set(el, val);
      return val;
    } catch { return fallback; }
  }

  function isRow1Overflowing(footer, leftGroup, footerW, addCtxBtnArg, { gapPx = 6, slackPx = 0 } = {}) {
    if (!footer || !leftGroup || footerW <= 0) return false;
    const rightGroup = footer.children?.[1];
    if (!rightGroup) return false;
    const rightRect = rectOf(rightGroup);
    if (!rightRect || rightRect.width <= 1) return false;
    const addCtxBtn = addCtxBtnArg !== undefined ? addCtxBtnArg : findOne(leftGroup, SEL_SCOPE_BUTTON_FIRST_OF_TYPE);
    let leftRow1W = 0, count = 0;
    if (addCtxBtn) { const ar = rectOf(addCtxBtn); if (ar && ar.width > 1) { leftRow1W += ar.width; count += 1; } }
    for (const ch of leftGroup.children) {
      if (!OWN_ROW1_PILL_IDS.has(ch.id) || ch.hidden || ch.style?.display === 'none') continue;
      if (typeof getComputedStyle === 'function') { try { if (getComputedStyle(ch)?.display === 'none') continue; } catch {} }
      const r = rectOf(ch);
      if (r && r.width > 1 && r.height > 1) { leftRow1W += r.width; count += 1; }
    }
    if (count === 0) return false;
    const totalW = leftRow1W + Math.max(0, count - 1) * gapPx + rightRect.width + 8 + slackPx;
    return totalW > footerW - 2;
  }

  function isRow2Overflowing(footer, leftGroup, footerW, addCtxBtnArg) {
    if (!leftGroup) return false;
    const addCtxBtn = addCtxBtnArg !== undefined ? addCtxBtnArg : findOne(leftGroup, SEL_SCOPE_BUTTON_FIRST_OF_TYPE);
    const rects = [];
    const pickerHost = findOne(leftGroup, SEL_SCOPE_AGY_PICKER_HOST_1);
    const modelBtn = findOne(pickerHost?.shadowRoot, 'button.dk-pill[data-el="modelPicker"]');
    if (modelBtn) { const mr = rectOf(modelBtn); if (mr.width > 1 && mr.height > 1) rects.push(mr); }
    for (const ch of leftGroup.children) {
      if (ch === addCtxBtn || OWN_ROW1_PILL_IDS.has(ch.id) || isPortalSentinel(ch)) continue;
      if (ch.tagName === 'INPUT' || hasAttr(ch, ATTR_AGY_PICKER_HOST) || readAttr(ch, ATTR_AGY_MODEL_WRAP) === '1') continue;
      if (readAttr(ch, ATTR_DECK_MODEL_BUBBLE) === 'hidden' || findOne(ch, SEL_BUTTON_DECK_MODEL_BUBBLE_HIDDEN)) continue;
      const r = rectOf(ch);
      if (r.width > 1 && r.height > 1) rects.push(r);
    }
    if (rects.length <= 1) return false;
    const minTop = Math.min(...rects.map((r) => r.top));
    if (rects.some((r) => r.top - minTop > 10)) return true;
    const totalW = rects.reduce((sum, r) => sum + r.width, 0) + (rects.length - 1) * 5;
    return totalW > footerW - 2;
  }

  const ensureSpan = (parent, cls, hidden = false) => {
    let el = findOne(parent, `.${cls}`);
    if (!el) { el = newElement('span'); el.className = cls; if (hidden) el.hidden = true; appendNode(parent, el); }
    return el;
  };

  function buildFooterLayoutSig(footer, leftGroup, footerW, addCtxBtn, speedPill) {
    const strip = leftGroup?.querySelector(SEL_SCOPE_AGY_PICKER_HOST_1)?.shadowRoot?.getElementById('deck-metrics-strip');
    const mb = findOne(strip, 'button.dk-pill[data-el="modelPicker"]');
    const ring = findOne(footer, '#ag-claude-ctx-ring');
    const spd = speedPill || findOne(footer, SEL_AG_LIVE_METRICS_PILL);
    const pillSigs = [];
    if (leftGroup) {
      for (const ch of leftGroup.children) {
        if (isPortalSentinel(ch)) continue;
        const vis = `${ch.hidden ? '1' : '0'}:${ch.style?.display === 'none' ? '0' : '1'}`;
        if (hasAttr(ch, ATTR_AGY_SUB_PILL) || ch.id === UI_AGY_MAIN_SUBAGENT_PILL || OWN_ROW1_PILL_IDS.has(ch.id)) {
          pillSigs.push(`${ga(ch, ATTR_AGY_SUB_PILL) || ch.id}:${vis}:${ga(ch, ATTR_SIG)}`);
        } else if (isExtraChip(ch, addCtxBtn, false)) {
          pillSigs.push(`extra:${vis}:${ga(ch, ATTR_SIG) || ch.textContent?.trim() || ''}`);
        }
      }
    }
    return [
      footerW, mb?.dataset?.label || '', ga(mb, 'data-is-orch'), mb?.querySelector('.dk-mp-effort')?.textContent || '',
      ga(ring, ATTR_AGY_HAS_RATIO), ga(ring, ATTR_AGY_HAS_TIGHT), ga(ring, ATTR_AGY_HAS_GEN),
      ring?.querySelector('.agy-ctx-gen-badge')?.textContent || '', ga(ring, ATTR_AGY_CTX_COMPACTING),
      ring?.querySelector('.agy-ctx-full')?.textContent || '', spd ? (spd.hidden ? '1' : '0') : '', ga(spd, ATTR_AGY_WORKING_PLACEHOLDER),
      spd ? (findOne(spd, SEL_AG_LIVE_METRICS_TEXT)?.textContent?.length || 0) : 0,
      pillSigs.join(';'), ga(document.documentElement, ATTR_AG_UX_LANG), ga(addCtxBtn, ATTR_ARIA_LABEL),
      ga(footer, ATTR_AGY_DOCK_TIER), ga(strip, ATTR_DOCK_TIER), ga(footer, ATTR_AGY_HAS_ROW2),
    ].join('|');
  }

  function readContextData(snapshot) {
    const ring = elementById(UI_AG_CLAUDE_CTX_RING), pop = elementById(UI_AG_CLAUDE_QUOTA_POPOVER);
    const ovCtxCard = pageElement(SEL_AG_CLAUDE_OV_SECTIONS_OV_CARD_CONTEXT);
    if (!ring) return null;
    const cState = readAttr(ring, 'data-compact-state'), state = readAttr(ring, 'data-ctx-state');
    const isCompacting = cState === 'compacting';
    let ratioText = '', pct = NaN, fullText = '', tightText = '';
    if (isCompacting) {
      fullText = (snapshot ? snapshot.isZh : isZhUi()) ? '压缩中…' : 'Compacting…';
    } else if (state !== null && state !== 'known') {
      fullText = tightText = state === 'unknown-limit' ? readAttr(ring, 'data-ctx-used') : '—';
    } else {
      if (state === 'known') {
        ratioText = readAttr(ring, 'data-ctx-ratio');
        pct = parseFloat(readAttr(ring, 'data-ctx-pct'));
      } else {
        // Rings mounted by an earlier desktop bundle only carry a title.
        const title = ring.title;
        ratioText = title.match(/\d+(?:\.\d+)?[km]?\s*\/\s*\d+(?:\.\d+)?[km]?/i)?.[0].replace(/\s*\/\s*/, ' / ') || '';
        pct = parseFloat(title.match(/\(([\d.]+)%/)?.[1]);
        if (!isFiniteNumber(pct) && ratioText && readAttr(pop, ATTR_OPEN) === 'true') {
          pct = parseFloat(findOne(pop, '.ag-qp-item .ag-qp-pct')?.textContent);
        }
        if (!isFiniteNumber(pct) && cState !== 'compacted') {
          const arc = findOne(ring, '.ag-ctx-ring-arc');
          const value = Math.round((1 - parseFloat(arc?.style.strokeDashoffset) / RING_CIRC) * 100);
          if (arc?.style.strokeOpacity !== '0' && value > 0) pct = Math.min(100, value);
        }
      }
      tightText = isFiniteNumber(pct) ? Math.round(pct) + '%' : ratioText?.split('/')[0].trim() || '';
      fullText = ratioText || tightText;
    }
    const hasRatio = Boolean(fullText || tightText), hasTight = Boolean(tightText);
    const tier = isCompacting || cState === 'compacted'
      ? null
      : (!isFiniteNumber(pct) || pct < 60 ? 'cool' : pct >= 75 ? 'crit' : 'warn');
    const metricsPayload = snapshot ? snapshot.metrics : (hasWindow() ? window.__ag_last_metrics || null : null);
    const activeCid = snapshot ? snapshot.cid : getActiveRouteCid();
    const validGenPayload =
      activeCid && metricsPayload && metricsPayload.hasData && (!metricsPayload.cascadeId || metricsPayload.cascadeId === activeCid)
        ? metricsPayload
        : null;
    const compactionCount = Math.max(0, Number(validGenPayload?.metrics?.compactionCount || validGenPayload?.stats?.compactions || 0));
    return {
      ring, pop, ovCtxCard, ratioText, isCompacting, compactingAttr: isCompacting ? '1' : '0', fullText,
      tightText, hasRatio, hasTight, tier, compactionCount,
    };
  }

  function writeContextData(ctx) {
    if (!ctx || !ctx.ring) return;
    const { ring, pop, ovCtxCard, ratioText, isCompacting, compactingAttr, fullText, tightText, hasRatio, hasTight, tier, compactionCount } = ctx;
    markOwn(ring);
    const ratioSpan = ensureSpan(ring, 'agy-ctx-ratio'), fullSpan = ensureSpan(ratioSpan, 'agy-ctx-full');
    const tightSpan = ensureSpan(ratioSpan, 'agy-ctx-tight');
    const genSpan = ensureSpan(ring, 'agy-ctx-gen-badge', true);
    setAttr(ring, ATTR_AGY_CTX_COMPACTING, compactingAttr);
    setLeafText(fullSpan, fullText);
    setLeafText(tightSpan, tightText);
    const showGen = !isCompacting && compactionCount >= 1;
    if (showGen) {
      setLeafText(genSpan, `G${compactionCount}`);
      if (genSpan.hidden) genSpan.hidden = false;
      setAttr(ring, ATTR_AGY_HAS_GEN, 'true');
      setAttr(ring, ATTR_AGY_GEN_WARN, compactionCount >= 2 ? '1' : null);
    } else {
      if (!genSpan.hidden) genSpan.hidden = true;
      setAttr(ring, ATTR_AGY_HAS_GEN, null);
      setAttr(ring, ATTR_AGY_GEN_WARN, null);
    }
    if (ratioSpan.hidden !== !hasRatio) ratioSpan.hidden = !hasRatio;
    setAttr(ring, ATTR_AGY_HAS_RATIO, hasRatio ? 'true' : null);
    setAttr(ring, ATTR_AGY_HAS_TIGHT, hasTight ? '1' : '0');
    if (!isCompacting && pop && ratioText && readAttr(pop, ATTR_OPEN) === 'true') simplifyPopoverReset(pop, ratioText);
    setAttr(ring, ATTR_AGY_CTX_TIER, tier);
    if (pop) setAttr(pop, ATTR_AGY_CTX_TIER, tier);
    if (ovCtxCard) setAttr(ovCtxCard, ATTR_AGY_CTX_TIER, tier);
  }

  function readFootersLayout(snapshot) {
    const excluded = SEL_SIDE_QUESTION_TAB_CONTENT_VOICE_DOCK_COMPOSER;
    const footers = snapshot
      ? snapshot.footers
      : Array.from(pageElements(SEL_AGY_COMPOSER_FOOTER)).filter((f) => !nearest(f, excluded));
    const splitAnimating = snapshot ? snapshot.splitAnimating : Boolean(pageElement(SEL_AUX_PANE_SPLIT_SPLIT_TRANSITION));
    const items = [];
    for (const footer of footers) {
      const cachedW = observedWidths.get(footer);
      const footerW = cachedW > 0 ? cachedW : Math.round(rectOf(footer).width);
      if (footerW <= 0) continue;
      const leftGroup = footer.children[0];
      const addCtxBtn = findOne(leftGroup, SEL_SCOPE_BUTTON_FIRST_OF_TYPE) || null;
      const speedPill = findOne(footer, SEL_AG_LIVE_METRICS_PILL)
        || (footer.nextElementSibling?.id === UI_AG_LIVE_METRICS_PILL ? footer.nextElementSibling : null)
        || findOne(footer.parentElement, ':scope > #ag-live-metrics-pill')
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
    if (splitAnimating) { const activeSplit = getActiveSplitTransitionEl(); if (activeSplit) splitSettle.schedule(activeSplit); }
    for (const item of layoutData.items) {
      const { footer, leftGroup, addCtxBtn, speedPill, footerW, sigW } = item;
      const shell = footer.parentElement;
      if (shell && shell.tagName === 'DIV' && nearest(footer, SEL_AGENT_INPUT_BOX)) {
        setAttr(shell, ATTR_MAGA_FOOTER_SHELL, '1');
      }
      if (addCtxBtn) {
        const tipId = readAttr(addCtxBtn, 'data-tooltip-id');
        if (tipId) { writeAttr(addCtxBtn, 'data-agy-suppressed-tip', tipId); dropAttr(addCtxBtn, 'data-tooltip-id'); }
        if (hasAttr(addCtxBtn, 'title')) dropAttr(addCtxBtn, 'title');
        const suppressed = readAttr(addCtxBtn, 'data-agy-suppressed-tip');
        if (suppressed) {
          const tipNode = elementById(suppressed);
          if (tipNode && tipNode.style.display !== 'none') tipNode.style.display = 'none';
        }
      }

      if (leftGroup && speedPill && speedPill.parentElement !== leftGroup) {
        appendNode(leftGroup, speedPill);
        setAttr(speedPill, ATTR_AG_ROW_MODE, 'middle');
        setAttr(footer, ATTR_AG_ROW_MODE, 'middle');
        layoutSigCache.delete(footer);
      }

      // Short-circuit BEFORE any getBoundingClientRect / getComputedStyle / applyDockTier work
      const prevSig = buildFooterLayoutSig(footer, leftGroup, sigW, addCtxBtn, speedPill);
      if (layoutSigCache.get(footer) === prevSig) continue;
      const hasSubChip = hasExtraVisibleChip(leftGroup, addCtxBtn, splitAnimating);
      const targetTier = computeDockTier(footerW, hasSubChip);
      const prevTier = readAttr(footer, ATTR_AGY_DOCK_TIER) || '', prevTierIdx = DOCK_TIERS.indexOf(prevTier);
      let tierIdx = DOCK_TIERS.indexOf(targetTier);
      if (tierIdx < 0) tierIdx = 0;
      applyDockTier(footer, leftGroup, DOCK_TIERS[tierIdx]);
      if (!splitAnimating) {
        const row1GapPx = readComputedGapPx(leftGroup, 6);
        while (
          tierIdx < DOCK_TIERS.length - 1 &&
          (isRow2Overflowing(footer, leftGroup, footerW, addCtxBtn) ||
            isRow1Overflowing(footer, leftGroup, footerW, addCtxBtn, { gapPx: row1GapPx, slackPx: prevTierIdx > tierIdx ? 4 : 0 }))
        ) {
          tierIdx += 1;
          applyDockTier(footer, leftGroup, DOCK_TIERS[tierIdx]);
        }
      }
      layoutSigCache.set(footer, buildFooterLayoutSig(footer, leftGroup, sigW, addCtxBtn, speedPill));
      if (DOCK_TIERS[tierIdx] !== prevTier && isCallable(onTierChange)) { onTierChange(); }
    }
  }

  function writeSpeedCapsule(speedData) {
    if (!speedData || !speedData.pill || !speedData.textEl) return;
    const { pill, textEl, cid, running, isZh, now, payload } = speedData;
    const { parsed } = renderSpeedSlots(pill, textEl, payload, { cid, running, isZh });
    const changedChat = cid !== speedActivity.lastCid;
    if (changedChat) {
      speedActivity.lastCid = cid;
      speedActivity.coolUntil = 0;
      speedActivity.lastMetricsText = '';
      speedActivity.running = running;
    }
    if (changedChat || !parsed) hideMetricsTooltip(elementById(UI_AG_LIVE_METRICS_TOOLTIP));
    const currentText = parsed?.fullText || '';
    if (currentText && pill.title !== currentText) { pill.title = currentText; }
    if (running) { speedActivity.coolUntil = 0; } else if (speedActivity.running) { speedActivity.coolUntil = now + 15000; } else if (currentText && speedActivity.lastMetricsText && currentText !== speedActivity.lastMetricsText) {
      speedActivity.coolUntil = Math.max(speedActivity.coolUntil, now + 15000);
    }
    speedActivity.running = running;
    if (currentText) speedActivity.lastMetricsText = currentText;
    const motion = running ? 'active' : speedActivity.coolUntil > now ? 'recent' : 'idle';
    const tps = parsed ? parsed.tps : NaN;
    const tier = !isFiniteNumber(tps) || tps <= 0 ? 'unknown' : tps >= 25 ? 'fast' : tps >= 10 ? 'mid' : 'slow';
    setAttr(pill, ATTR_AGY_MOTION, motion);
    setAttr(pill, ATTR_AGY_SPEED_TIER, tier);
  }

  function read(snapshot = null) {
    if (disposed) return null;
    const pill = elementById(UI_AG_LIVE_METRICS_PILL);
    const textEl = findOne(pill, SEL_AG_LIVE_METRICS_TEXT) || null;
    const cid = snapshot ? snapshot.cid : getActiveRouteCid();
    const running = snapshot ? snapshot.isRunning : isComposerRunning();
    const isZh = snapshot ? snapshot.isZh : isZhUi(), now = snapshot ? snapshot.now : Date.now();
    const payload = snapshot ? snapshot.metrics : (hasWindow() ? window.__ag_last_metrics || null : null);
    return {
      speedData: pill && textEl ? { pill, textEl, cid, running, isZh, now, payload } : null,
      layoutData: readFootersLayout(snapshot),
    };
  }

  function write(snapshot = null, planArg = undefined) {
    if (disposed) return;
    const plan = planArg !== undefined ? planArg : read(snapshot);
    if (!plan) return;
    writeSpeedCapsule(plan.speedData);
    // The composer updates the ring during this same kernel write phase.
    writeContextData(readContextData(snapshot));
    writeFootersLayout(plan.layoutData);
  }

  function sync() { if (disposed) return; write(null, read(null)); }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (resizeRafId) { cancelAnimationFrame(resizeRafId); resizeRafId = 0; }
    splitSettle.clear();
    if (footerResizeObs) { footerResizeObs.disconnect(); footerResizeObs = null; }
    observedFooters.clear();
    gapPxCache = new WeakMap();
    pageElements('.agy-composer-footer[data-agy-dock-tier]').forEach((el) => {
      dropAttr(el, ATTR_AGY_DOCK_TIER);
      dropAttr(el, ATTR_AGY_HAS_ROW2);
    });
    pageElements('[data-maga-footer-shell]').forEach((el) => dropAttr(el, ATTR_MAGA_FOOTER_SHELL));
    const rmAttrs = (el, list) => { for (const a of list) dropAttr(el, a); };
    const ring = elementById(UI_AG_CLAUDE_CTX_RING);
    if (ring) {
      rmAttrs(ring, [ATTR_AGY_CTX_TIER, ATTR_AGY_CTX_COMPACTING, ATTR_AGY_HAS_RATIO, ATTR_AGY_HAS_TIGHT, ATTR_AGY_HAS_GEN, ATTR_AGY_GEN_WARN]);
      findOne(ring, '.agy-ctx-ratio')?.remove();
      findOne(ring, '.agy-ctx-gen-badge')?.remove();
    }
    dropAttr(elementById(UI_AG_CLAUDE_QUOTA_POPOVER), ATTR_AGY_CTX_TIER);
    dropAttr(pageElement(SEL_AG_CLAUDE_OV_SECTIONS_OV_CARD_CONTEXT), ATTR_AGY_CTX_TIER);
    const pill = elementById(UI_AG_LIVE_METRICS_PILL);
    if (pill) {
      rmAttrs(pill, [ATTR_AGY_MOTION, ATTR_AGY_SPEED_TIER, ATTR_AGY_HAS_SPEED_NUM, ATTR_AGY_WORKING_PLACEHOLDER]);
      for (const sel of [':scope > .agy-speed-dot', '[data-agy-working-label="1"]', '[data-agy-speed-short="1"]']) findOne(pill, sel)?.remove();
      const textEl = findOne(pill, SEL_AG_LIVE_METRICS_TEXT);
      if (textEl) { dropAttr(textEl, 'data-agy-speed-slots'); delete textEl._agySlots; }
      for (const a of ['data-agy-speed-num', 'data-agy-speed-extra']) findAll(pill, `[${a}="1"]`).forEach((el) => dropAttr(el, a));
    }
  }

  return { topics: ['composer', 'metrics', 'route', 'prefs', 'subagent', 'stream'], read, write, sync, dispose };
}
