/**
 * Internalized Daily & Per-Model Token Usage Card for MAGA's Right Overview Panel.
 * Slim stacked bars (14d / 12w / 12m), floating hover tooltip, and incremental SQLite usage stats.
 */
import { elementById, findOne, EVENT_OVERVIEW_RENDERED, UI_AG_CLAUDE_OV_SECTIONS, UI_AG_OV_CARD, UI_AG_OV_SPINNING } from '../core/dom.mjs';
import { isZhUi, L, hasWindow, loadJson } from '../core/env.mjs';
import { anchorOverviewCard, bindWindowEvent, isOverviewPanelOpen, rpcReady } from '../core/ui-helpers.mjs';
import { desktopRpc } from '../../studio/shared/rpc-client.mjs';
import {
  usagePreferences, createUsageSection, fmtTokens, localDay, computeTotals, createModelColorResolver, buildUsageBody,
  buildUsageCardHeader, applyUsageCardAction, createSharedUsageTooltip,
} from './usage-card-core.mjs';

export function createOverviewUsageRuntime({ motionThemes, studioPrefs } = {}) {
  const CARD_ID = 'agy-ov-usage-card', CACHE_TTL_MS = 25000;
  let disposed = false, cardEl = null, lastRenderSig = '';
  let lastDataRef = null, usageData = null, fetchInFlight = false;
  let lastFetchTs = 0, lastRenderCtx = null;
  const lastTurnSigByCid = new Map();
  const colorForModel = createModelColorResolver(motionThemes);
  const tooltip = createSharedUsageTooltip();
  const { state: uiState, save: saveUiState, updatePeriod } = usagePreferences('agy_studio_usage_ui_v1', studioPrefs);
  let lastIsZh = isZhUi();

  function removeCardElement() {
    tooltip.hide();
    if (cardEl) { try { cardEl.remove(); } catch {} cardEl = null; }
    lastRenderSig = '';
    lastDataRef = null;
    lastRenderCtx = null;
  }

  const offStudioPrefs = studioPrefs?.subscribe?.((nextPrefs) => {
    if (disposed) return;
    if (nextPrefs.overviewUsageEnabled === false) { removeCardElement(); return; }
    let needRerender = updatePeriod(nextPrefs);
    const curZh = isZhUi();
    if (curZh !== lastIsZh) { lastIsZh = curZh; needRerender = true; }
    if (needRerender && cardEl) renderCard();
    sync();
  });

  function renderCard() {
    if (!cardEl) return;
    tooltip.hide();
    const doc = cardEl.ownerDocument, today = localDay();
    let todayTotals = usageData ? computeTotals(usageData, today) : null;
    let bodyEl = null;
    if (uiState.open) {
      const res = buildUsageBody({
        data: usageData, today, period: uiState.period, shift: uiState.shift, selectedBarIdx: uiState.selectedBarIdx,
        colorForModel, doc,
      });
      todayTotals = res.totals;
      lastRenderCtx = res.renderCtx;
      bodyEl = res.bodyEl;
    }
    const dataStamp = usageData
      ? `${usageData.generatedAt || ''}:${todayTotals?.today || 0}:${todayTotals?.all || 0}:${(usageData.days || []).length}`
      : 'loading';
    const nextSig = `${today}|${isZhUi() ? 'zh' : 'en'}|${uiState.open ? 1 : 0}|${uiState.period}|${uiState.shift}|${uiState.selectedBarIdx ?? ''}|${fetchInFlight ? 1 : 0}|${dataStamp}`;
    if (nextSig === lastRenderSig && lastDataRef === usageData) return;
    lastRenderSig = nextSig;
    lastDataRef = usageData;
    const hdrEl = buildUsageCardHeader({
      doc, open: uiState.open, title: L('用量统计', 'Token Usage'),
      badgeText: usageData && todayTotals ? `${L('今日', 'Today')} ${fmtTokens(todayTotals.today)}` : L('读取中…', 'Loading…'),
      refreshLabel: L('刷新用量统计', 'Refresh usage stats'), spinning: fetchInFlight,
    });
    cardEl.replaceChildren(...(bodyEl ? [hdrEl, bodyEl] : [hdrEl]));
  }

  function applyInteraction(act) {
    applyUsageCardAction(act, uiState, saveUiState, {
      onRender: renderCard,
      onToggleOpen: () => { renderCard(); if (uiState.open && !usageData) fetchUsage(false); },
      onRefresh: () => fetchUsage(true),
    });
  }

  function ensureCardElement() {
    if (cardEl) return cardEl;
    cardEl = createUsageSection(CARD_ID, UI_AG_OV_CARD, {
      onInteract: applyInteraction, tooltip, getRenderCtx: () => lastRenderCtx,
    }, true);
    cardEl.setAttribute('data-ov-card', 'usage');
    cardEl.setAttribute('draggable', 'true');
    renderCard();
    return cardEl;
  }

  function setRefreshSpin(spinning) {
    const svg = findOne(cardEl, '[data-agy-usage-action="refresh"] svg');
    if (svg) svg.classList.toggle(UI_AG_OV_SPINNING, Boolean(spinning));
  }

  function fetchUsage(force = false) {
    if (disposed || fetchInFlight || !rpcReady()) return;
    if (!force && usageData && Date.now() - lastFetchTs < CACHE_TTL_MS) return;
    fetchInFlight = true;
    const shouldSpin = force || !usageData;
    if (shouldSpin) setRefreshSpin(true);
    let dataUpdated = false;
    desktopRpc.studio.usage .get({ force, activeId: window.__ag_last_metrics?.cascadeId || '' })
      .then((res) => {
        if (disposed || !res?.ok) return;
        usageData = res;
        lastFetchTs = Date.now();
        dataUpdated = true;
      })
      .finally(() => {
        fetchInFlight = false;
        if (disposed) return;
        if (dataUpdated || !usageData) renderCard(); else if (shouldSpin) setRefreshSpin(false);
      });
  }

  function anchorCardInSections(sections) {
    if (!sections) return;
    const el = ensureCardElement();
    const rawOrder = loadJson('ag_claude_ov_order_v1');
    if (Array.isArray(rawOrder) && rawOrder.includes('usage')) {
      const idx = rawOrder.indexOf('usage');
      el.style.order = String(idx + 1);
      let nextSibling = null;
      for (let i = idx + 1; i < rawOrder.length; i++) {
        const candidate = findOne(sections, `:scope > [data-ov-card="${rawOrder[i]}"]`);
        if (candidate && candidate !== el) { nextSibling = candidate; break; }
      }
      if (nextSibling) {
        if (el.parentElement !== sections || el.nextElementSibling !== nextSibling) {
          sections.insertBefore(el, nextSibling);
        }
      } else if (el.parentElement !== sections || sections.lastElementChild !== el) {
        sections.appendChild(el);
      }
      return;
    }
    anchorOverviewCard(sections, el, findOne(sections, ':scope > [data-ov-card="quota"]'));
  }

  const offOverviewRendered = bindWindowEvent(EVENT_OVERVIEW_RENDERED, () => {
    if (disposed || studioPrefs?.get?.()?.overviewUsageEnabled === false) return;
    const sections = elementById(UI_AG_CLAUDE_OV_SECTIONS);
    if (sections?.isConnected) anchorCardInSections(sections);
  });

  function read(snapshot = null) {
    if (disposed) return null;
    if (studioPrefs?.get?.()?.overviewUsageEnabled === false) return { enabled: false };
    if (!isOverviewPanelOpen(snapshot)) return { enabled: true, overviewOpen: false };
    return {
      enabled: true, overviewOpen: true, sections: elementById(UI_AG_CLAUDE_OV_SECTIONS),
      curZh: snapshot ? snapshot.isZh : isZhUi(),
      metrics: snapshot ? snapshot.metrics : (hasWindow() ? window.__ag_last_metrics || null : null),
      now: snapshot ? snapshot.now : Date.now(),
    };
  }

  function write(snapshot = null, planArg = undefined) {
    if (disposed) return;
    const plan = planArg !== undefined ? planArg : read(snapshot);
    if (!plan) return;
    if (!plan.enabled) { removeCardElement(); return; }
    if (!plan.overviewOpen) { tooltip.hide(); return; }
    if (plan.curZh !== lastIsZh) { lastIsZh = plan.curZh; if (cardEl) renderCard(); }
    if (!plan.sections) return;
    anchorCardInSections(plan.sections);
    const m = plan.metrics;
    let turnChanged = false;
    if (m?.hasData && m?.stats) {
      const cid = String(m.cascadeId || '_default');
      const turnSig = `${m.stats.calls || 0}:${m.stats.turns || 0}:${m.stats.childCalls || 0}`;
      const prevSig = lastTurnSigByCid.get(cid);
      if (prevSig === undefined) {
        lastTurnSigByCid.set(cid, turnSig);
        if (m.stats.calls > 0 || m.stats.turns > 0) turnChanged = !usageData;
      } else if (prevSig !== turnSig) { lastTurnSigByCid.set(cid, turnSig); turnChanged = true; }
    }
    if (!usageData || turnChanged || plan.now - lastFetchTs >= CACHE_TTL_MS) fetchUsage(turnChanged);
  }

  function sync() { if (!disposed) write(null, read(null)); }

  function dispose() {
    if (disposed) return;
    disposed = true;
    offStudioPrefs?.();
    offOverviewRendered();
    tooltip.dispose();
    removeCardElement();
  }

  return { topics: ['overview', 'route', 'metrics', 'prefs'], read, write, sync, dispose };
}
