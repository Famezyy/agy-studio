/**
 * Shared environment & host-state readers for MAGA browser modules.
 * Single source of truth for locale, active route cid, running state & metrics validity.
 */
import { isVisibleFast } from './dom.mjs';

export function isZhUi() {
  if (typeof document === 'undefined') return false;
  return /^zh\b/i.test(document.documentElement?.getAttribute?.('data-ag-ux-lang') || '');
}

export function L(zh, en) {
  return isZhUi() ? zh : en;
}

export function getActiveRouteCid() {
  if (typeof location === 'undefined') return '';
  const m = String(location.pathname || '').match(/\/c\/([^/?#]+)/);
  return m ? m[1] : '';
}

export function isComposerRunning(scopeEl = null) {
  if (typeof document === 'undefined') return false;
  const root = scopeEl || document;
  const cancelBtns = root.querySelectorAll?.('.agy-composer-footer button[data-testid="input-cancel-button"]') || [];
  for (const btn of cancelBtns) {
    if (!scopeEl && btn.closest?.('[data-side-panel-composer], [data-testid="subagent-tab-composer"]')) continue;
    if (isVisibleFast(btn)) return true;
  }
  return false;
}

export function hasVisibleIdleStatusText(doc = typeof document !== 'undefined' ? document : null) {
  if (!doc || typeof doc.querySelectorAll !== 'function') return false;
  const nodes = doc.querySelectorAll('[data-testid="conversation-view"] [data-testid="idle-status-text"]') || [];
  for (const el of nodes) {
    if (isVisibleFast(el)) return true;
  }
  return false;
}

export function hasRunningSubagentFromMetrics(cid = getActiveRouteCid()) {
  if (typeof window === 'undefined' || !cid) return false;
  const m = window.__ag_last_metrics;
  if (!m || (m.cascadeId && m.cascadeId !== cid)) return false;
  const children = m?.stats?.children;
  if (!Array.isArray(children) || !children.length) return false;
  return children.some((c) => c && c.running && !c.killed);
}

let cachedTrajectoryStore = null;
let cachedTrajectoryDoc = null;

export function findLiveTrajectoryStore() {
  if (typeof document === 'undefined') return null;
  if (cachedTrajectoryDoc === document && cachedTrajectoryStore && typeof cachedTrajectoryStore.getState === 'function') {
    try {
      const st = cachedTrajectoryStore.getState();
      if (st && st.trajectorySummaries && typeof st.trajectorySummaries.summaries === 'object') {
        return cachedTrajectoryStore;
      }
    } catch {}
  }
  const rootEl = document.getElementById('root');
  const anchors = [
    document.querySelector?.('[data-testid="conversation-list-sidebar"]'),
    document.querySelector?.('[data-testid="sidebar-navigation-items"]'),
    document.querySelector?.('.bg-sidebar'),
    rootEl?.firstElementChild || rootEl?.children?.[0],
    document.body,
  ].filter(Boolean);
  for (const anchor of anchors) {
    const fk = Object.keys(anchor).find(
      (k) => k.startsWith('__reactFiber$') || k.startsWith('__reactContainer$')
    );
    let f = fk ? anchor[fk] : null;
    for (let i = 0; i < 40 && f; i++, f = f.return) {
      const mp = f.memoizedProps;
      const candStore = mp?.sidebarStore || mp?.store || mp?.value?.store;
      if (candStore && typeof candStore.getState === 'function') {
        try {
          const st = candStore.getState();
          if (st && st.trajectorySummaries && typeof st.trajectorySummaries.summaries === 'object') {
            cachedTrajectoryDoc = document;
            cachedTrajectoryStore = candStore;
            return candStore;
          }
        } catch {}
      }
    }
  }
  return null;
}

export function readLiveSummaryFromStore(store, cid) {
  if (!store || !cid) return null;
  try {
    const st = store.getState?.();
    const sum = st?.trajectorySummaries?.summaries?.[cid];
    if (!sum || typeof sum !== 'object') return null;
    const status = Number(sum.status ?? 0);
    const notFullyIdle = Boolean(sum.notFullyIdle);
    const killed = Boolean(sum.killed);
    const hasRunningSubagents = Boolean(sum.hasRunningSubagents);
    const hasActiveChildren = Boolean(sum.hasActiveChildren);
    const backgroundTaskCount = Number(sum.backgroundTaskCount || 0);
    const waitingCount = Array.isArray(sum.waitingSteps) ? sum.waitingSteps.length : 0;
    const interrupted = Boolean(sum.interrupted);
    const termReason = Number(sum.latestExecutorTerminationReason ?? 0);
    const stepCount = Number(sum.stepCount ?? 0);
    const isGenerating = Boolean(!killed && (status === 2 || status === 3 || status === 4));
    const isBusy = Boolean(
      !killed &&
        (isGenerating ||
          notFullyIdle ||
          hasRunningSubagents ||
          hasActiveChildren ||
          waitingCount > 0)
    );
    const isFullyIdle = Boolean(
      !killed &&
        status === 1 &&
        !notFullyIdle &&
        !hasRunningSubagents &&
        !hasActiveChildren &&
        backgroundTaskCount === 0 &&
        waitingCount === 0
    );
    const sig = `${status}|${notFullyIdle ? 1 : 0}|${killed ? 1 : 0}|${hasRunningSubagents ? 1 : 0}|${hasActiveChildren ? 1 : 0}|${backgroundTaskCount}|${waitingCount}|${interrupted ? 1 : 0}|${termReason}|${stepCount}`;
    return {
      status,
      notFullyIdle,
      killed,
      hasRunningSubagents,
      hasActiveChildren,
      backgroundTaskCount,
      waitingCount,
      interrupted,
      termReason,
      stepCount,
      isGenerating,
      isBusy,
      isFullyIdle,
      sig,
    };
  } catch {
    return null;
  }
}

export function readLiveConversationSummary(cid = getActiveRouteCid()) {
  if (!cid) return null;
  return readLiveSummaryFromStore(findLiveTrajectoryStore(), cid);
}

/**
 * True whenever the active conversation is generating, running subagents/background
 * tasks, showing idle-status wait text, or blocked on waiting approval steps.
 */
export function isConversationBusy(cid = getActiveRouteCid(), { isRunning } = {}) {
  const running = typeof isRunning === 'boolean' ? isRunning : isComposerRunning();
  if (running) return true;
  if (hasVisibleIdleStatusText()) return true;
  if (cid && hasRunningSubagentFromMetrics(cid)) return true;
  return Boolean(cid && readLiveConversationSummary(cid)?.isBusy);
}

/**
 * True only while the conversation is actively generating, running subagents/child
 * cascades, or waiting on an approval step. Standing daemon crons and one-shot
 * timer waits do not block Milestone Handoff or Lineage Charter visibility.
 */
export function isHandoffBusy(cid = getActiveRouteCid(), { isRunning } = {}) {
  const running = typeof isRunning === 'boolean' ? isRunning : isComposerRunning();
  if (running) return true;
  if (cid && hasRunningSubagentFromMetrics(cid)) return true;
  if (!cid) return false;
  const sum = readLiveConversationSummary(cid);
  if (!sum) return false;
  return Boolean(
    !sum.killed &&
      (sum.isGenerating || sum.hasRunningSubagents || sum.hasActiveChildren || sum.waitingCount > 0)
  );
}

export function hasValidMetricsForCurrentChat(cid = getActiveRouteCid()) {
  if (typeof window === 'undefined') return false;
  const m = window.__ag_last_metrics;
  if (!m || !m.hasData) return false;
  if (!cid) return false;
  return !m.cascadeId || m.cascadeId === cid;
}

export function fmtDurationSec(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '';
  if (sec >= 60) {
    const total = Math.round(sec);
    const mins = Math.floor(total / 60);
    const rem = total % 60;
    return `${mins}m ${rem}s`;
  }
  return `${sec.toFixed(1)}s`;
}

function decodeWorkspaceUri(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (!/^file:\/\//i.test(s)) return s;
  try {
    let p = decodeURIComponent(new URL(s).pathname);
    if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
    return p;
  } catch {
    return '';
  }
}

export function resolveActiveWorkspacePath(cid = getActiveRouteCid()) {
  if (typeof window === 'object' && window) {
    try {
      const ctx = window.__agyStudio?.resolveActiveConversationContext?.(cid || '');
      if (typeof ctx?.repoRoot === 'string' && ctx.repoRoot.trim()) {
        return ctx.repoRoot.trim();
      }
    } catch {}
  }
  if (!cid) return '';
  try {
    const st = findLiveTrajectoryStore()?.getState?.();
    const sum = st?.trajectorySummaries?.summaries?.[cid];
    const wsList = (sum?.workspaces || []).concat(sum?.trajectoryMetadata?.workspaces || []);
    for (const ws of wsList) {
      const rawUri = ws?.workspaceFolderAbsoluteUri || ws?.uri || ws;
      if (typeof rawUri === 'string' && rawUri.trim()) {
        const decoded = decodeWorkspaceUri(rawUri);
        if (decoded) return decoded;
      }
    }
  } catch {}
  return '';
}
