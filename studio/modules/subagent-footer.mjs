/**
 * Subagent Footer, Side-Panel Metrics/Live-Ticker & Split-Pane Coordinator.
 */
import { markOwn } from '../core/dom.mjs';
import { getActiveRouteCid, L } from '../core/env.mjs';
import { desktopRpc } from '../shared/rpc-client.mjs';
import { createMainSubagentPillController } from './subagent/main-pill.mjs';
import { SUBAGENT_NODE_SEL, createPanelHandoffController, extractSubagentNodeCascadeId, getActiveSubagentTabId, isAuxPanelOpen } from './subagent/panel-handoff.mjs';
import { fmtElapsed, renderSubCtxPill, renderSubModelPill, renderSubSpeedPill, renderSubTaskPill } from './subagent/pills.mjs';
import { computeLiveTaskState } from './subagent/state.mjs';

const qs = (s, r = document) => r?.querySelector?.(s) || null;
const setIf = (el, a, v) => { if (el.getAttribute(a) !== v) el.setAttribute(a, v); };

export function createSubagentFooterRuntime({ motionThemes, shortenModelName, shortenEffortBadge, studioPrefs, onLayoutChange } = {}) {
  const SUB_A = 'data-agy-sub-pill';
  const NODE_A = 'data-agy-sub-node-state';
  const ORIG_A = 'data-agy-orig-title';
  let disposed = false;
  let lastTabCid = '';
  let tickTimer = 0;
  let reqSeq = 0;
  const cache = new Map();
  const enabled = () => studioPrefs?.get?.()?.subagentFooterEnabled !== false;

  function setCache(cid, entry) {
    if (!cid) return;
    if (cache.has(cid)) cache.delete(cid);
    cache.set(cid, entry);
    if (cache.size > 32) { const old = cache.keys().next().value; if (old !== undefined) cache.delete(old); }
  }

  const hidePills = (root) => root?.querySelectorAll?.(`:scope > [${SUB_A}]`)?.forEach((el) => { if (!el.hidden) el.hidden = true; });
  const resetChips = (left) => {
    if (!left) return;
    for (const ch of left.children) if (ch.getAttribute?.('data-agy-native-sub-chip') === '1') ch.removeAttribute('data-agy-sub-state');
  };

  function restoreNode(n) {
    if (!n) return;
    n.removeAttribute(NODE_A);
    if (!n.hasAttribute(ORIG_A)) return;
    const orig = n.getAttribute(ORIG_A) || '';
    if (orig) n.setAttribute('title', orig); else n.removeAttribute('title');
    n.removeAttribute(ORIG_A);
  }

  const clearNodes = () => document.querySelectorAll(`${SUBAGENT_NODE_SEL}[${NODE_A}], ${SUBAGENT_NODE_SEL}[${ORIG_A}]`).forEach(restoreNode);
  const clearSideDom = () => {
    document.querySelectorAll(`[${SUB_A}]`).forEach((el) => el.remove());
    document.querySelectorAll('[data-agy-sub-active]').forEach((el) => el.removeAttribute('data-agy-sub-active'));
    clearNodes();
  };

  let mainPill = null;
  const handoff = createPanelHandoffController({
    studioPrefs,
    isDisposed: () => disposed,
    closeMenu: () => mainPill?.closeMenu?.(),
    onAfterPanelSync: () => { mainPill?.syncMainEntry?.(); syncSideFooter(); updateTicker(); },
  });

  mainPill = createMainSubagentPillController({
    subCacheByCid: cache,
    isEnabled: enabled,
    isDisposed: () => disposed,
    onOpenSubagent: (id, label) => handoff.openOrToggleSubagentSidePanel(id, { label, allowToggleClose: true }),
    onPollActiveChild: (id, pollOpts = null) => fetchMetrics(id, { parentPoll: true, ...(pollOpts?.silent ? { silent: true } : {}) }),
    onLayoutChange,
  });

  const offPrefs = studioPrefs?.subscribe?.(() => {
    if (disposed) return;
    if (!enabled()) { stopTicker(); mainPill.removeDom(); clearSideDom(); } else sync();
  });

  const onDocClick = (e) => { if (!handoff.handleToggleClick(e)) mainPill.handleDocClickOutside(e); };
  const onDocKey = (e) => mainPill.handleDocKey(e);
  const onVis = () => {
    if (disposed) return;
    if (document.hidden) stopTicker();
    else { updateTicker(); syncSideFooter(); syncNodes(); }
  };
  document.addEventListener('click', onDocClick, true);
  document.addEventListener('keydown', onDocKey, true);
  document.addEventListener('visibilitychange', onVis);

  function fetchMetrics(cid, opts = {}) {
    if (!cid || disposed || !desktopRpc.isAvailable()) return;
    const now = Date.now();
    const prev = cache.get(cid) || null;
    const isSilent = Boolean(opts.silent || prev?.data?.state === 'silent');
    const bg = prev?.data?.state === 'bg-running' || prev?.data?.state === 'stale';
    const ttl = isSilent
      ? 15_000
      : opts.parentPoll
        ? (bg ? 2000 : 4000)
        : (prev?.data?.state && prev.data.state !== 'done') || prev?.data?.running ? 1400 : 3500;
    if (prev && (prev.inFlight || now - prev.ts < ttl)) return;
    const gen = ++reqSeq;
    let ok = false;
    setCache(cid, { ts: prev?.ts || 0, fetchedAt: prev?.fetchedAt || 0, reqGen: gen, inFlight: true, data: prev?.data || null });
    desktopRpc.conversation.subagentMetrics
      .get({ cascadeId: cid })
      .then((res) => {
        const cur = cache.get(cid);
        if (disposed || !cur || cur.reqGen !== gen) return;
        if (res?.ok) { ok = true; const t = Date.now(); setCache(cid, { ...cur, data: res, ts: t, fetchedAt: t }); }
      })
      .finally(() => {
        const cur = cache.get(cid);
        if (cur && cur.reqGen === gen) setCache(cid, { ...cur, inFlight: false, ...(ok ? {} : { ts: Date.now() }) });
        if (!disposed) { syncSideFooter(); syncNodes(); mainPill.syncMainEntry(); updateTicker(); }
      });
  }

  function prioritizedNodes() {
    const raw = Array.from(document.querySelectorAll(SUBAGENT_NODE_SEL));
    if (raw.length <= 24) return raw;
    const inOv = [], rest = [];
    for (const n of raw) (n.closest?.('[data-testid="overview-panel"]') ? inOv : rest).push(n);
    const rem = Math.max(0, 24 - inOv.length);
    return inOv.slice(0, 24).concat(rem ? rest.slice(-rem) : []);
  }

  const liveOf = (entry, now) => computeLiveTaskState(entry?.data || null, entry?.fetchedAt > 0 ? Math.max(0, now - entry.fetchedAt) : 0);

  function syncNodes() {
    if (disposed || !enabled()) return clearNodes();
    const now = Date.now();
    for (const n of prioritizedNodes()) {
      const cid = extractSubagentNodeCascadeId(n);
      if (!cid) { restoreNode(n); continue; }
      fetchMetrics(cid, { parentPoll: true });
      const { data, primary, elapsedMs, silentMs, stateAttr } = liveOf(cache.get(cid), now);
      if (data && (stateAttr === 'bg-running' || stateAttr === 'stale')) {
        if (!n.hasAttribute(ORIG_A)) n.setAttribute(ORIG_A, n.getAttribute('title') ?? '');
        setIf(n, NODE_A, stateAttr);
        const pv = String(primary?.detail || primary?.toolName || '').trim();
        const suf = pv ? ` · ${pv}` : '';
        const ttl = stateAttr === 'stale'
          ? L(`子代理后台静默 ${Math.max(1, Math.round(silentMs / 60_000))} 分钟${suf}`, `Subagent background silent ${Math.max(1, Math.round(silentMs / 60_000))}m${suf}`)
          : L(`子代理后台任务运行中 (${fmtElapsed(elapsedMs)})${suf}`, `Subagent background task running (${fmtElapsed(elapsedMs)})${suf}`);
        setIf(n, 'title', ttl);
      } else restoreNode(n);
    }
  }

  function syncSideFooter() {
    const conv = qs('[data-testid="subagent-tab-conversation"]');
    if (!enabled()) return clearSideDom();
    const left = qs('.agy-composer-footer', qs('[data-testid="subagent-tab-composer"]'))?.children?.[0];
    if (!left) return conv?.removeAttribute?.('data-agy-sub-active');
    const cid = getActiveSubagentTabId();
    if (!cid) { lastTabCid = ''; hidePills(left); resetChips(left); return conv?.removeAttribute?.('data-agy-sub-active'); }
    if (cid !== lastTabCid) { lastTabCid = cid; resetChips(left); }
    fetchMetrics(cid);
    const { data, liveDeltaMs, stateAttr } = liveOf(cache.get(cid), Date.now());
    if (!data?.hasData) { hidePills(left); return conv?.removeAttribute?.('data-agy-sub-active'); }
    if (conv) {
      if (stateAttr === 'running' || stateAttr === 'bg-running' || stateAttr === 'stale') setIf(conv, 'data-agy-sub-active', '1');
      else conv.removeAttribute('data-agy-sub-active');
    }
    const firstBtn = qs(':scope > button:first-of-type', left);
    for (const ch of left.children) {
      if (ch.hasAttribute(SUB_A) || ch.tagName === 'INPUT' || ch === firstBtn || qs('button[data-deck-model-bubble="hidden"]', ch)) continue;
      setIf(ch, 'data-agy-sub-state', stateAttr);
      setIf(ch, 'data-agy-native-sub-chip', '1');
    }
    const ensure = (kind) => {
      let el = qs(`:scope > [${SUB_A}="${kind}"]`, left);
      if (!el) {
        el = document.createElement('span');
        el.setAttribute(SUB_A, kind);
        el.setAttribute('data-ag-i18n-ignore', '1');
        el.className = `agy-sub-pill agy-sub-${kind}`;
        left.appendChild(el);
      } else el.hidden = false;
      markOwn(el);
      return el;
    };
    renderSubModelPill(ensure('model'), data, { motionThemes, shortenModelName, shortenEffortBadge });
    renderSubCtxPill(ensure('ctx'), data);
    renderSubSpeedPill(ensure('speed'), data);
    renderSubTaskPill(ensure('task'), data, { liveDeltaMs });
  }

  function hasLiveWork() {
    if (disposed || !enabled() || (typeof document !== 'undefined' && document.hidden)) return false;
    const tabCid = isAuxPanelOpen() ? getActiveSubagentTabId() : '';
    if (tabCid) {
      const d = cache.get(tabCid)?.data;
      if (!d) return true;
      if (d.state !== 'silent' && (d.running || d.activeBgCount > 0 || d.state === 'bg-running' || d.state === 'stale' || d.state === 'running')) return true;
    }
    const now = Date.now();
    for (const [, e] of cache) {
      const d = e?.data;
      if (d && d.state !== 'silent' && now - (e.ts || 0) < 15_000 && (d.activeBgCount > 0 || d.state === 'bg-running' || d.state === 'stale')) return true;
    }
    return false;
  }

  const stopTicker = () => { if (tickTimer) { clearInterval(tickTimer); tickTimer = 0; } };

  function updateTicker() {
    if (!hasLiveWork()) return stopTicker();
    if (tickTimer) return;
    tickTimer = setInterval(() => {
      if (disposed || (typeof document !== 'undefined' && document.hidden) || !hasLiveWork()) return stopTicker();
      syncSideFooter();
      syncNodes();
      mainPill.syncMainEntry();
      handoff.syncSubagentAutoFollow();
    }, 1000);
    tickTimer?.unref?.();
  }

  const read = (snap = null) => disposed ? null : {
    cid: snap ? snap.cid : getActiveRouteCid(),
    mainBox: snap ? snap.mainBox : null,
    subComp: qs('[data-testid="subagent-tab-composer"]'),
  };

  function write(snap = null, planArg = undefined) {
    if (disposed) return;
    const plan = planArg !== undefined ? planArg : read(snap);
    if (!plan) return;
    handoff.enforcePanelMutualExclusion();
    handoff.ensureDefaultOverviewOpen();
    mainPill.syncMainEntry(plan.mainBox, plan.cid);
    syncSideFooter();
    syncNodes();
    handoff.syncSubagentAutoFollow();
    updateTicker();
  }

  const sync = () => { if (!disposed) write(null, read(null)); };

  function dispose() {
    if (disposed) return;
    disposed = true;
    reqSeq++;
    stopTicker();
    cache.clear();
    offPrefs?.();
    handoff.dispose();
    mainPill.dispose();
    document.removeEventListener('click', onDocClick, true);
    document.removeEventListener('keydown', onDocKey, true);
    document.removeEventListener('visibilitychange', onVis);
    clearSideDom();
  }

  return {
    topics: ['composer', 'subagent', 'metrics', 'route', 'overview', 'prefs'],
    read,
    write,
    sync,
    openSubagent(id, label = '') {
      if (!id || disposed) return;
      mainPill.closeMenu();
      handoff.openOrToggleSubagentSidePanel(id, { label, allowToggleClose: true });
    },
    isSubagentOpen: (id) => Boolean(id && !disposed && isAuxPanelOpen() && getActiveSubagentTabId() === id),
    dispose,
  };
}
