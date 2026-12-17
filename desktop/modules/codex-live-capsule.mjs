import { appendNode, bindEvent, unbindEvent, writeAttr, ATTR_ARIA_LABEL, SEL_AGY_COMPOSER_FOOTER, UI_AGY_CODEX_LIVE_PILL } from '../core/dom.mjs';
import { detectComposerWorkspaceRoot as det, getMainComposerBox as box, makeOwnEl as E } from '../core/composer-dom.mjs';
import { getActiveRouteCid as cid, isConversationBusy as busy, resolveActiveWorkspacePath as wsPath, isZhUi, asText, isArray } from '../core/env.mjs';
import { desktopRpc } from '../../studio/shared/rpc-client.mjs';

const PILL_ID = UI_AGY_CODEX_LIVE_PILL;
const act = (j) => !!(j && !j.finishedAt && !/done|succ|comp|fail|err|cancel|inter|abort|time/i.test(j.status || ''));
const nrm = (p) => asText(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
const ts = (j) => +(j?.updatedAt || j?.startedAt || 0);
const jobCids = (j) => [j?.conversationId, j?.parentConversationId, j?.rootConversationId].filter(Boolean);
const matchesCid = (j, activeCid) => Boolean(activeCid && jobCids(j).includes(activeCid));

export function selectRelevantCodexJob(jobs, { activeCid = '', activeCwd = '', strictConversation = Boolean(activeCid) } = {}) {
  if (!isArray(jobs) || (strictConversation && !activeCid)) return null;
  const a = nrm(activeCwd);
  const rank = (j, c = nrm(j.cwd)) => (a && c ? (c === a) + (c === a || c.startsWith(a + '/') || a.startsWith(c + '/')) : 0);
  const matchesScope = (j) => {
    if (!act(j)) return false;
    if (strictConversation) return matchesCid(j, activeCid);
    return !activeCid || !jobCids(j).length || matchesCid(j, activeCid);
  };
  return jobs
    .filter(matchesScope)
    .sort((x, y) =>
      Number(matchesCid(y, activeCid)) - Number(matchesCid(x, activeCid)) ||
      rank(y) - rank(x) ||
      (y.scopeClean === false) - (x.scopeClean === false) ||
      ts(y) - ts(x))
    [0] || null;
}

export function formatCodexJobViewModel(j, { isZh = isZhUi(), now = Date.now(), stopping = false } = {}) {
  if (!j) return null;
  const active = act(j), scopeClean = j.scopeClean !== false;
  const sec = Math.max(0, ((now - +(j.startedAt || now)) / 1e3) | 0);
  const el = sec < 60 ? `${sec}s` : `${(sec / 60) | 0}m${String(sec % 60).padStart(2, '0')}s`;
  const warm = /warm|app/i.test(j.engine || '');
  const pillText = stopping
    ? (isZh ? 'Codex 急停中…' : 'Stopping…')
    : !scopeClean ? (isZh ? 'Codex 越界' : 'Codex Scope') : `Codex ${el}`;
  const engine = warm ? (isZh ? '热引擎' : 'Warm') : 'Fallback';
  const tooltip = [j.model || 'Codex', j.effort || '', engine].filter(Boolean).join(' · ');
  return {
    active, scopeClean, warm, pillText, tooltip, canInterrupt: j.canInterrupt !== false,
    stopLabel: isZh ? '急停 Codex' : 'Interrupt Codex',
  };
}

export function createCodexLiveCapsuleRuntime({ rpcClient = desktopRpc, getActiveCid, getActiveCwd, onLayoutChange, now = Date.now } = {}) {
  const activeCid = getActiveCid || cid;
  const cwd = getActiveCwd || (() => { const id = activeCid(); return wsPath(id) || det(id) || ''; });
  const M = rpcClient.codex.mcpJobs;
  const D = () => globalThis.document;
  let dead = 0, inf = 0, bsy = 0, tid = 0, nextAt = 0, polledOnce = 0, wasRunning = 0, repoll = 0, routeGen = 0;
  let lastCid = '', jobs = [], actN = 0, cur = null, p = null, lb = null, st = null;
  const resetJobs = () => { jobs = []; actN = 0; cur = null; };
  const removePill = () => { p?.remove(); p = lb = st = null; };
  const isRunning = (id) => (id && busy(id) ? 1 : 0);
  const delay = () => {
    const curCid = activeCid();
    if (dead || !curCid || D()?.hidden) return 0;
    return actN > 0 || act(cur) ? 1200 : busy(curCid) ? 2500 : 12e3;
  };
  const clearTid = () => { if (tid) { clearTimeout(tid); tid = 0; } nextAt = 0; };
  const sch = () => {
    const m = delay();
    if (!m) return clearTid();
    const target = now() + m;
    // Never push back an already-scheduled earlier poll while composer mutations stream.
    if (tid && nextAt > 0 && nextAt <= target) return;
    clearTid();
    nextAt = target;
    tid = setTimeout(() => { tid = 0; nextAt = 0; void poll(); }, m);
  };

  async function stop() {
    if (bsy || !cur || cur.canInterrupt === false) return;
    bsy = 1;
    syn();
    try { await M.interrupt({ instanceId: cur.instanceId, jobId: cur.jobId, reason: 'user_interrupt' }); } catch { /* re-poll reconciles state */ }
    finally { bsy = 0; if (!dead) void poll(1); }
  }

  function syn(bx) {
    const d = D();
    if (dead || !d?.body) return;
    if (!(cur = selectRelevantCodexJob(jobs, { activeCid: activeCid(), activeCwd: cwd(), strictConversation: true }))) {
      const inFooter = !!(p?.parentElement && !p.className);
      removePill();
      if (inFooter) onLayoutChange?.();
      return;
    }
    const v = formatCodexJobViewModel(cur, { isZh: isZhUi(), now: now(), stopping: !!bsy });
    const slot = (bx || box(d))?.querySelector?.(SEL_AGY_COMPOSER_FOOTER)?.children?.[0];
    if (!p?.isConnected) {
      lb = E('span', 'cxl-lb');
      st = E('button', 'cxl-stop', null, { type: 'button' });
      appendNode(st, E('span', 'cxl-sq'));
      st.onclick = (e) => { e.stopPropagation(); void stop(); };
      p = E('div', '', null, { id: PILL_ID, role: 'status' });
      p.append(lb, st);
    }
    p.className = slot ? '' : 'cxl-flt';
    p.dataset.scope = v.scopeClean ? 'ok' : 'violation';
    p.title = v.tooltip;
    lb.textContent = v.pillText;
    st.disabled = !v.canInterrupt || !!bsy;
    st.title = v.stopLabel;
    writeAttr(st, ATTR_ARIA_LABEL, v.stopLabel);
    const host = slot || d.body;
    if (p.parentElement !== host) { appendNode(host, p); if (slot) onLayoutChange?.(); }
  }

  async function poll(force) {
    if (dead || (!force && D()?.hidden)) return clearTid();
    if (inf) {
      if (force) repoll = 1;
      return sch();
    }
    const reqCid = activeCid();
    if (!reqCid) {
      resetJobs();
      syn();
      return clearTid();
    }
    lastCid = reqCid;
    const reqGen = routeGen;
    clearTid();
    inf = polledOnce = 1;
    try {
      const q = await M.list({ conversationId: reqCid, cwd: cwd(), includeRecent: false, strictConversation: true });
      if (!dead && reqGen === routeGen && reqCid === activeCid() && q?.ok) {
        jobs = q.jobs || [];
        actN = Number.isFinite(q.activeCount) ? (q.activeCount | 0) : jobs.filter(act).length;
        syn();
      }
    } catch { /* re-poll reconciles state */ } finally {
      inf = 0;
      if (!dead) {
        if (repoll) { repoll = 0; void poll(1); } else sch();
      }
    }
  }

  const notifyChanged = () => {
    if (!dead && !D()?.hidden && activeCid()) void poll(1);
  };

  const onVis = () => (D()?.hidden ? clearTid() : void poll());
  bindEvent(D(), 'visibilitychange', onVis, true);
  const write = (s) => {
    if (dead) return;
    const curCid = activeCid();
    if (curCid !== lastCid) {
      lastCid = curCid;
      routeGen += 1;
      resetJobs();
      syn(s?.mainBox);
      wasRunning = isRunning(curCid);
      if (curCid) void poll(1);
      else { repoll = 0; clearTid(); }
      return;
    }
    if (jobs.length > 0 || cur || p?.isConnected) syn(s?.mainBox);
    const running = isRunning(curCid);
    const startedRun = running && !wasRunning;
    wasRunning = running;
    if (curCid && (!polledOnce || startedRun) && !inf) void poll();
    else sch();
  };
  const dispose = () => {
    if (dead) return;
    dead = 1;
    clearTid();
    unbindEvent(D(), 'visibilitychange', onVis, true);
    polledOnce = wasRunning = repoll = 0;
    routeGen += 1;
    lastCid = '';
    resetJobs();
    removePill();
  };
  return { topics: ['composer', 'route'], write, poll, notifyChanged, computePollDelayMs: delay, dispose };
}
