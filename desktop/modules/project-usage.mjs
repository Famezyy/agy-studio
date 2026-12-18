import {
  elementById, h, setAttr, EVENT_PROJECTS_RENDERED, EVENT_PROJECTS_USAGE_UPDATED, UI_AG_CLAUDE_PROJECTS_VIEW,
} from '../core/dom.mjs';
import { isZhUi, L } from '../core/env.mjs';
import { bindWindowEvent, dispatchWindowCustomEvent, rpcReady, setBoundedMapEntry } from '../core/ui-helpers.mjs';
import { desktopRpc } from '../../studio/shared/rpc-client.mjs';
import {
  applyUsageCardAction, buildUsageBody, buildUsageCardHeader, computeTotals, createModelColorResolver,
  createSharedUsageTooltip, createUsageSection, exact, fmtTokens, formatShareLabel, localDay, usagePreferences,
} from './usage-card-core.mjs';

const STORAGE = 'agy_studio_project_usage_ui_v2';
const TTL = 25000;
const ids = raw => [...new Set((raw || '').split(',').map(s => s.trim()).filter(Boolean))];
const activeId = () => window.__ag_last_metrics?.cascadeId || '';

function tier(n) {
  if (!(n > 0)) return 'none';
  if (n < 1e6) return 'light';
  if (n < 5e7) return 'mid';
  return n < 5e8 ? 'heavy' : 'flagship';
}

function syncBadge(badge, value, prefix = '') {
  if (!badge) return;
  const label = value > 0 ? prefix + fmtTokens(value) : '';
  if (badge.textContent !== label) badge.textContent = label;
  if (badge.hidden !== !label) badge.hidden = !label;
  setAttr(badge, 'title', label ? exact(value) + ' Token' : null);
}

function syncHeroBadge(view, total) {
  syncBadge(view.querySelector('#agy-pd-hero-usage'), total, L('累计 ', 'All '));
}

function syncChatUsageBadges(view, byChat) {
  for (const badge of view.querySelectorAll('[data-ag-pd-chat-usage]')) {
    syncBadge(badge, byChat?.[badge.dataset.agPdChatUsage]?.totalTokens);
  }
}

export function createProjectUsageRuntime({ motionThemes, studioPrefs } = {}) {
  const { state, save, updatePeriod } = usagePreferences(STORAGE, studioPrefs);
  const tooltip = createSharedUsageTooltip();
  const colorForModel = createModelColorResolver(motionThemes);
  const details = new Map(), pending = new Set();
  let card, renderCtx, current, disposed = false;
  let grid = {}, gridRequest, lang = isZhUi();

  function render() {
    if (disposed || !current?.slot.isConnected) return;
    const { slot, key, empty } = current;
    tooltip.hide();
    card ??= createUsageSection('agy-pd-usage-card', 'ag-pd-usage-card', {
      tooltip, getRenderCtx: () => renderCtx,
      onInteract(action) {
        applyUsageCardAction(action, state, save, {
          onRender: render, onToggleOpen: render, onRefresh: () => fetchDetail(current, true),
        });
      },
    });
    if (card.parentElement !== slot) slot.replaceChildren(card);
    const data = empty ? { ok: true, days: [] } : details.get(key)?.data || (!rpcReady() ? { ok: false } : null);
    const doc = card.ownerDocument, today = localDay();
    const totals = computeTotals(data, today);
    current.total = totals.all;
    syncHeroBadge(current.view, totals.all);
    syncChatUsageBadges(current.view, data?.byChat);
    const shareOfGlobalPct = totals.all && data?.globalTotalTokens > 0 ? totals.all / data.globalTotalTokens * 100 : null;
    const shareLabel = formatShareLabel(shareOfGlobalPct);
    const badgeText = !data ? L('读取中…', 'Loading…')
      : !data.ok ? L('暂时无法读取用量', 'Usage unavailable')
      : totals.today ? L('今日 ', 'Today ') + fmtTokens(totals.today)
      : totals.all ? L('累计 ', 'All ') + fmtTokens(totals.all) : L('暂无', 'Empty');
    const header = buildUsageCardHeader({
      doc, open: state.open, title: L('项目用量', 'Project Usage'), badgeText,
      extraRightEl: shareLabel ? h('span', { className: 'agy-usage-share-pill', doc }, shareLabel) : null,
      refreshLabel: L('刷新项目用量', 'Refresh project usage'), spinning: pending.has(key), showRefresh: !empty,
    });
    setAttr(header.querySelector('.ag-ov-hdr-toggle'), 'aria-expanded', state.open);
    setAttr(card, 'data-empty', !!data && !totals.all);
    const body = state.open && buildUsageBody({
      ...state, data, today, colorForModel, shareOfGlobalPct, doc,
      loadingText: L('正在汇总项目用量…', 'Loading project usage…'),
      emptyText: data?.ok ? L('暂无项目用量', 'No project usage yet') : badgeText,
    });
    renderCtx = body?.renderCtx;
    card.replaceChildren(header, ...(body ? [body.bodyEl] : []));
  }

  async function fetchDetail(target, force = false) {
    if (!target || target.empty || pending.has(target.key) || !rpcReady()) return;
    const { key, chatIds, projectDir } = target;
    if (!force && Date.now() - details.get(key)?.ts < TTL) return;
    pending.add(key);
    if (force) render();
    const data = await desktopRpc.studio.usage.get({
      conversationIds: chatIds, ...(projectDir ? { projectDir } : {}), force, activeId: activeId(),
    });
    pending.delete(key);
    if (disposed) return;
    setBoundedMapEntry(details, key, { data: data || { ok: false }, ts: Date.now() }, 24);
    if (current?.key === key) render();
  }

  function badges(cards) {
    for (const card of cards) {
      const badge = card.querySelector('[data-ag-proj-usage-badge]');
      const value = grid.byProject?.[card.dataset.agProjId]?.totalTokens || 0;
      setAttr(card, 'data-usage-tier', tier(value));
      setAttr(badge, 'data-usage-tier', tier(value));
      syncBadge(badge, value);
    }
  }

  function localCards(view) {
    return [...view.querySelectorAll('.ag-proj-card[data-ag-proj-id]')]
      .filter(el => el.querySelector('[data-ag-proj-usage-badge]') && !el.dataset.agProjId.startsWith('rc~'));
  }

  async function syncGrid(view) {
    const cards = localCards(view);
    if (!cards.length) return;
    badges(cards);
    const projectGroups = Object.create(null), projectDirs = Object.create(null);
    for (const card of cards) {
      const { agProjId: pid, agProjChatIds, agProjDir } = card.dataset;
      projectGroups[pid] = ids(agProjChatIds);
      if (agProjDir) projectDirs[pid] = agProjDir;
    }
    const key = JSON.stringify(Object.keys(projectGroups).sort().map(id => [id, projectGroups[id], projectDirs[id]]));
    if (gridRequest?.key !== key) gridRequest = null;
    if (!rpcReady() || gridRequest || (grid.key === key && Date.now() - grid.ts < TTL)) return;
    const request = gridRequest = { key };
    const result = await desktopRpc.studio.usage.get({ projectGroups, projectDirs, activeId: activeId() });
    if (disposed || gridRequest !== request) return;
    gridRequest = null;
    grid = { key, ts: Date.now(), byProject: grid.byProject };
    if (!result?.ok || !result.byProject) return;
    grid.byProject = { ...grid.byProject, ...result.byProject };
    if (view.isConnected) badges(localCards(view));
    dispatchWindowCustomEvent(EVENT_PROJECTS_USAGE_UPDATED, {
      byProject: grid.byProject, globalTotalTokens: result.globalTotalTokens || 0,
    });
  }

  function sync(roomRendered = false) {
    if (disposed) return;
    const view = elementById(UI_AG_CLAUDE_PROJECTS_VIEW);
    const open = view?.dataset.open === 'true';
    const slot = open && view.querySelector('#agy-pd-usage-slot');
    if (!slot) {
      if (current) tooltip.hide();
      current = null;
      if (open) syncGrid(view);
      else gridRequest = null;
      return;
    }
    const { agPdProjId: id, agPdChatIds, agPdDir: projectDir } = slot.dataset;
    const chatIds = ids(agPdChatIds);
    const key = JSON.stringify([id, chatIds, projectDir]);
    if (current?.id !== id) {
      state.shift = 0;
      state.selectedBarIdx = null;
    }
    const changed = current?.key !== key || card?.parentElement !== slot || lang !== isZhUi();
    lang = isZhUi();
    if (changed) {
      current = { id, key, chatIds, projectDir, slot, view, empty: !chatIds.length && !projectDir };
      render();
    } else if (roomRendered) {
      // Search, filters and header changes can replace badges without changing the usage key.
      syncHeroBadge(view, current.total);
      syncChatUsageBadges(view, details.get(key)?.data.byChat);
    }
    fetchDetail(current);
  }

  const offRender = bindWindowEvent(EVENT_PROJECTS_RENDERED, () => sync(true));
  const offPrefs = studioPrefs?.subscribe?.(prefs => { if (updatePeriod(prefs)) render(); });
  function dispose() {
    disposed = true;
    offRender();
    offPrefs?.();
    tooltip.dispose();
    card?.remove();
    current = null;
  }
  return { topics: ['route', 'prefs', 'composer'], sync, dispose };
}
