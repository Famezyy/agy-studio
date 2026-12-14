/**
 * Composer-Top Pinned Step Plan Bar (`#agy-step-plan-bar`):
 * Single-observer MagaKernel citizen rendering a deduplicated `update_steps` drawer.
 */
import { getMainComposerBox, makeOwnEl } from '../core/composer-dom.mjs';
import { markOwn, setAttr, setLeafText, appendNode, dropAttr, elementById, findAll, findOne, hasAttr, nearest, newElement, readAttr, writeAttr, ATTR_AG_I18N_IGNORE, ATTR_ARIA_EXPANDED, ATTR_ARIA_LABEL, ATTR_NO_DRAG, ATTR_SIG, ATTR_TONE, SEL_BUTTON_STEP_PLAN_CHIP, SEL_CONVERSATION_VIEW, UI_AGY_STEP_PLAN_BAR } from '../core/dom.mjs';
import {
  getActiveRouteCid, isZhUi, asText, hasDocument, hasWindow, isArray, isCallable, isRecord, trimText,
} from '../core/env.mjs';
import { mountComposerTopBar, setBoundedMapEntry } from '../core/ui-helpers.mjs';
import { svgEl } from '../shared/dom-kit.mjs';

export const STEP_PLAN_BAR_ID = UI_AGY_STEP_PLAN_BAR;
const DOCKED_ATTR = 'data-agy-step-plan-docked';
const REFRESH_THROTTLE_MS = 350;

const RING = ['circle', { cx: '8', cy: '8', r: '5.75' }];
const DOT = (cx, cy, n) => ['circle', { cx, cy, r: '1.35', fill: 'currentColor', stroke: 'none', class: `agy-spb-dot-${n}` }];
const STEP_SVG_SPECS = {
  done: { sw: '1.5', s: [RING, ['path', { d: 'M5.6 8.15l1.6 1.6 3.25-3.4' }]] },
  in_progress: { sw: '1.5', s: [DOT('5.5', '5.5', 1), DOT('10.5', '5.5', 2), DOT('10.5', '10.5', 3), DOT('5.5', '10.5', 4)] },
  pending: { sw: '1.5', s: [RING] },
  failed: { sw: '1.5', s: [RING, ['path', { d: 'M6 6l4 4M10 6l-4 4' }]] },
  skipped: { sw: '1.5', s: [RING, ['path', { d: 'M5.5 8h5' }]] },
  chevron: { sw: '1.6', s: [['path', { d: 'M4.5 6.25L8 9.75l3.5-3.5' }]] },
};

function fnv1aHash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) h = Math.imul(h ^ str.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36);
}

function createStepSvg(kind, { size = 14, className = 'agy-spb-svg', doc = hasDocument() ? document : null } = {}) {
  if (!doc || !isCallable(doc.createElementNS)) return null;
  const norm = Object.hasOwn(STEP_SVG_SPECS, kind) ? kind : 'pending';
  const spec = STEP_SVG_SPECS[norm];
  return markOwn(
    svgEl(
      'svg',
      {
        doc, className, width: String(size), height: String(size), viewBox: '0 0 16 16',
        fill: 'none', stroke: 'currentColor', 'stroke-width': spec.sw, 'stroke-linecap': 'round',
        'stroke-linejoin': 'round', 'aria-hidden': 'true', 'data-agy-spb-icon': norm,
      },
      spec.s.map(([tag, attrs]) => svgEl(tag, { doc, ...attrs }))
    )
  );
}

function renderStepSvgInto(container, kind, opts = {}) {
  if (!container) return false;
  const norm = Object.hasOwn(STEP_SVG_SPECS, kind) ? kind : 'pending';
  const size = opts.size ?? 14;
  const key = `${norm}:${size}`;
  if (readAttr(container, 'data-icon-key') === key && container.firstElementChild?.tagName?.toLowerCase() === 'svg') return false;
  const doc = opts.doc || container.ownerDocument || (hasDocument() ? document : null);
  const svg = createStepSvg(norm, { ...opts, size, doc });
  if (!svg) return false;
  writeAttr(container, 'data-icon-key', key);
  container.replaceChildren(svg);
  return true;
}

function setNativePlanDocked(active) {
  const root = hasDocument() ? document.documentElement : null;
  if (!root) return;
  if (active) setAttr(root, DOCKED_ATTR, '1'); else if (hasAttr(root, DOCKED_ATTR)) dropAttr(root, DOCKED_ATTR);
}

function readStepPlanDomSig(mainBox) {
  if (!hasDocument() || document.hidden || !mainBox) return '';
  const scope = nearest(mainBox, SEL_CONVERSATION_VIEW) || nearest(mainBox, '[data-main-content-body]') || document;
  const plans = findAll(scope, '[data-testid="step-plan"]');
  const chips = findAll(scope, SEL_BUTTON_STEP_PLAN_CHIP);
  const planCount = plans?.length || 0;
  const chipCount = chips?.length || 0;
  if (planCount === 0 && chipCount === 0) return '';
  let planSig = '';
  if (planCount > 0) {
    const lastPlan = plans[planCount - 1];
    const pTxt = asText(lastPlan?.textContent).replace(/\s+/g, ' ').trim();
    planSig = `P${planCount}:${lastPlan?.querySelectorAll?.('[data-testid="step-plan-item"], li')?.length || 0}:${pTxt.length}:${fnv1aHash(pTxt)}`;
  }
  const chipSig = chipCount > 0 ? `C${chipCount}:${asText(chips[chipCount - 1]?.textContent).replace(/\s+/g, ' ').trim().slice(0, 80)}` : '';
  return `${planSig}|${chipSig}`;
}

export function buildStepPlanSummary(rawPlan) {
  if (!isRecord(rawPlan) || !isArray(rawPlan.items) || rawPlan.items.length === 0) return null;
  const items = [];
  for (const s of rawPlan.items.slice(0, 24)) {
    if (!isRecord(s)) continue;
    const title = trimText(s.title || s.Title || s.description || s.text).slice(0, 160);
    if (!title) continue;
    items.push({ title, status: String(s.status || s.Status || 'pending').trim().toLowerCase().slice(0, 24) || 'pending' });
  }
  if (!items.length) return null;

  const done = items.filter((x) => x.status === 'done').length;
  const inProgress = items.filter((x) => x.status === 'in_progress').length;
  const failed = items.filter((x) => x.status === 'failed').length;
  const skipped = items.filter((x) => x.status === 'skipped').length;
  const activeItem = items.find((x) => x.status === 'in_progress') || items.find((x) => x.status === 'pending') || items.find((x) => x.status === 'failed') || null;
  const allDone = done + skipped === items.length && failed === 0;
  if (allDone && rawPlan.hasLaterUserTurn) return null;
  return {
    items, done, inProgress, failed, skipped, total: items.length,
    activeTitle: activeItem ? activeItem.title : '', allDone,
    signature: items.map((x) => `${x.status}:${x.title}`).join('|'),
  };
}

export function createStepPlanBarRuntime({ studioPrefs } = {}) {
  let disposed = false, barEl = null, headEl = null, statusEl = null, headlineEl = null;
  let countEl = null, chevEl = null, progressFillEl = null, bodyEl = null, currentCid = '';
  const expandedByCid = new Map();
  const lastDomSigByCid = new Map();
  const lastRefreshAtByCid = new Map();
  const planByCid = new Map();

  function ensureBarEl() {
    if (barEl?.isConnected && headEl && statusEl && bodyEl) return barEl;
    const existing = hasDocument() ? elementById(STEP_PLAN_BAR_ID) : null;
    if (existing) {
      markOwn(existing);
      barEl = existing;
      headEl = findOne(existing, '.agy-spb-head');
      statusEl = findOne(existing, '.agy-spb-status');
      headlineEl = findOne(existing, '.agy-spb-headline');
      countEl = findOne(existing, '.agy-spb-count');
      chevEl = findOne(existing, '.agy-spb-chev');
      progressFillEl = findOne(existing, '.agy-spb-progress-fill');
      bodyEl = findOne(existing, '.agy-spb-body');
      if (headEl && statusEl && headlineEl && countEl && chevEl?.firstElementChild?.tagName?.toLowerCase() === 'svg' && !findOne(existing, '.agy-spb-dismiss') && progressFillEl && bodyEl) {
        return barEl;
      }
    }

    barEl = existing || newElement('div');
    barEl.id = STEP_PLAN_BAR_ID;
    barEl.className = UI_AGY_STEP_PLAN_BAR;
    markOwn(barEl);
    writeAttr(barEl, 'role', 'region');
    writeAttr(barEl, ATTR_AG_I18N_IGNORE, '1');
    writeAttr(barEl, ATTR_NO_DRAG, '');
    barEl.replaceChildren();

    const toggleExpanded = () => {
      if (disposed || !currentCid) return;
      setBoundedMapEntry(expandedByCid, currentCid, readAttr(headEl, ATTR_ARIA_EXPANDED) !== 'true');
      write(null, read(null));
    };

    headEl = makeOwnEl('div', 'agy-spb-head', null, {
      role: 'button', tabindex: '0', 'aria-expanded': 'false',
      onClick: toggleExpanded,
      onKeydown: (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); toggleExpanded(); } },
    });

    const leftEl = makeOwnEl('span', 'agy-spb-left');
    statusEl = makeOwnEl('span', 'agy-spb-status', null, { 'aria-hidden': 'true' });
    headlineEl = makeOwnEl('span', 'agy-spb-headline');
    leftEl.append(statusEl, headlineEl);

    const rightEl = makeOwnEl('span', 'agy-spb-right');
    countEl = makeOwnEl('span', 'agy-spb-count');
    chevEl = makeOwnEl('span', 'agy-spb-chev', null, { 'aria-hidden': 'true' });
    const chevSvg = createStepSvg('chevron', { size: 12, className: 'agy-spb-chev-svg', doc: barEl.ownerDocument });
    if (chevSvg) appendNode(chevEl, chevSvg);
    rightEl.append(countEl, chevEl);

    const progressEl = makeOwnEl('span', 'agy-spb-progress', null, { 'aria-hidden': 'true' });
    progressFillEl = makeOwnEl('span', 'agy-spb-progress-fill');
    appendNode(progressEl, progressFillEl);

    headEl.append(leftEl, rightEl, progressEl);
    bodyEl = makeOwnEl('div', 'agy-spb-body', null, { hidden: true });
    barEl.append(headEl, bodyEl);
    return barEl;
  }

  function read(snapshot = null) {
    if (disposed) return null;
    const cid = snapshot ? snapshot.cid : getActiveRouteCid();
    const mainBox = snapshot ? snapshot.mainBox : getMainComposerBox();
    const enabled = studioPrefs?.get?.()?.stepPlanDockEnabled !== false;
    return {
      cid,
      isZh: snapshot ? snapshot.isZh : isZhUi(),
      mainBox,
      metrics: snapshot ? snapshot.metrics : (hasWindow() ? window.__ag_last_metrics || null : null),
      now: snapshot ? snapshot.now : Date.now(),
      enabled,
      domSig: enabled && cid && mainBox ? readStepPlanDomSig(mainBox) : '',
    };
  }

  function write(snapshot = null, planArg = undefined) {
    if (disposed || !hasDocument()) return false;
    const plan = planArg !== undefined ? planArg : read(snapshot);
    if (!plan) return false;

    const { cid, isZh, mainBox, metrics, now, enabled, domSig } = plan;
    if (enabled && cid && (domSig || (cid !== currentCid && (!metrics || metrics.cascadeId !== cid)))) {
      if ((lastDomSigByCid.get(cid) || '') !== domSig || (cid !== currentCid && (!metrics || metrics.cascadeId !== cid))) {
        if (domSig) setBoundedMapEntry(lastDomSigByCid, cid, domSig);
        if (now - (lastRefreshAtByCid.get(cid) || 0) >= REFRESH_THROTTLE_MS && hasWindow() && isCallable(window.__agRequestMetrics)) {
          setBoundedMapEntry(lastRefreshAtByCid, cid, now);
          try { window.__agRequestMetrics(cid); } catch {}
        }
      }
    }

    const hasAuthoritativeMetrics = Boolean(cid && metrics && metrics.cascadeId === cid);
    if (hasAuthoritativeMetrics) setBoundedMapEntry(planByCid, cid, metrics.latestStepPlan || null);
    const rawPlan = hasAuthoritativeMetrics ? metrics.latestStepPlan : cid && planByCid.has(cid) ? planByCid.get(cid) : null;
    const summary = enabled && mainBox ? buildStepPlanSummary(rawPlan) : null;
    setNativePlanDocked(Boolean(enabled && mainBox && summary));
    if (cid && hasAuthoritativeMetrics && (!summary || summary.allDone)) expandedByCid.delete(cid);

    if (!summary || summary.allDone) {
      const existing = barEl || elementById(STEP_PLAN_BAR_ID);
      if (existing && !existing.hidden) existing.hidden = true;
      currentCid = cid || '';
      return false;
    }

    currentCid = cid;
    const expanded = Boolean(expandedByCid.get(cid));
    const nextSig = `${cid}|${isZh ? 'zh' : 'en'}|${expanded ? 1 : 0}|${summary.signature}`;
    const bar = ensureBarEl();
    mountComposerTopBar(bar, mainBox);
    if (bar.hidden) bar.hidden = false;
    if (readAttr(bar, ATTR_SIG) === nextSig) return false;

    const pct = Math.max(0, Math.min(100, Math.round(((summary.done + summary.skipped) / Math.max(1, summary.total)) * 100)));
    const tone = summary.failed > 0 ? 'danger' : summary.inProgress > 0 ? 'info' : 'neutral';
    const fallbackHeadline = summary.failed > 0 ? (isZh ? '步骤执行异常' : 'Step failed') : (isZh ? '步骤进度' : 'Steps');
    const headline = expanded ? fallbackHeadline : (summary.activeTitle || fallbackHeadline);

    setAttr(bar, ATTR_SIG, nextSig);
    setAttr(bar, 'data-expanded', expanded ? '1' : '0');
    setAttr(bar, ATTR_ARIA_LABEL, isZh ? '步骤进度' : 'Steps');
    setAttr(headEl, ATTR_ARIA_EXPANDED, expanded ? 'true' : 'false');
    setAttr(bar, ATTR_TONE, tone);
    setAttr(statusEl, ATTR_TONE, tone);
    renderStepSvgInto(statusEl, summary.inProgress > 0 ? 'in_progress' : summary.failed > 0 ? 'failed' : 'pending', { size: 14, className: 'agy-spb-svg', doc: bar.ownerDocument });
    setLeafText(headlineEl, headline);
    if (headlineEl.title !== headline) headlineEl.title = headline;
    setAttr(countEl, ATTR_TONE, tone);
    setLeafText(countEl, `${summary.done}/${summary.total}`);
    setAttr(progressFillEl, ATTR_TONE, tone);
    progressFillEl.style.width = `${pct}%`;

    bodyEl.hidden = !expanded;
    if (expanded) {
      bodyEl.replaceChildren(...summary.items.map((item) => {
        const row = makeOwnEl('div', 'agy-spb-item', null, { 'data-status': item.status });
        const iconEl = makeOwnEl('span', 'agy-spb-icon', null, { 'aria-hidden': 'true' });
        const rowSvg = createStepSvg(item.status, { size: 14, className: 'agy-spb-svg', doc: bar.ownerDocument });
        if (rowSvg) appendNode(iconEl, rowSvg);
        row.append(iconEl, makeOwnEl('span', 'agy-spb-text', item.title));
        return row;
      }));
    } else if (bodyEl.childNodes.length > 0) { bodyEl.replaceChildren(); }
    return true;
  }

  function sync() { return disposed ? false : write(null, read(null)); }

  function dispose() {
    if (disposed) return;
    disposed = true;
    setNativePlanDocked(false);
    expandedByCid.clear(); lastDomSigByCid.clear(); lastRefreshAtByCid.clear(); planByCid.clear();
    if (hasDocument()) (barEl || elementById(STEP_PLAN_BAR_ID))?.remove();
    barEl = headEl = statusEl = headlineEl = countEl = chevEl = progressFillEl = bodyEl = null;
    currentCid = '';
  }

  return { topics: ['metrics', 'composer', 'route', 'prefs', 'stream'], read, write, sync, dispose };
}
