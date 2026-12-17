/** Shared readers for the host locale, active route, Redux summaries and conversation activity. */
import {
  reactFiberKey, isVisibleFast, elementById, findAll, findOne, nearest, readAttr, ATTR_AG_UX_LANG,
  SEL_AGY_COMPOSER_FOOTER_BUTTON_INPUT_CANCEL_BUTTON, SEL_BG_SIDEBAR, SEL_CONVERSATION_LIST_SIDEBAR,
  SEL_SIDEBAR_NAVIGATION_ITEMS, SEL_SIDE_PANEL_COMPOSER_SUBAGENT_TAB_COMPOSER,
} from './dom.mjs';

export function isZhUi() {
  if (!hasDocument()) return false;
  return /^zh\b/i.test(readAttr(document.documentElement, ATTR_AG_UX_LANG) || '');
}

export function L(zh, en) { return isZhUi() ? zh : en; }

export function getActiveRouteCid() {
  if (typeof location === 'undefined') return '';
  const m = asText(location.pathname).match(/\/c\/([^/?#]+)/);
  return m ? m[1] : '';
}

export function isComposerRunning(scopeEl = null) {
  if (!hasDocument()) return false;
  const root = scopeEl || document;
  const cancelBtns = findAll(root, SEL_AGY_COMPOSER_FOOTER_BUTTON_INPUT_CANCEL_BUTTON) || [];
  for (const btn of cancelBtns) {
    if (!scopeEl && nearest(btn, SEL_SIDE_PANEL_COMPOSER_SUBAGENT_TAB_COMPOSER)) continue;
    if (isVisibleFast(btn)) return true;
  }
  return false;
}

export function hasVisibleIdleStatusText(doc = hasDocument() ? document : null) {
  if (!doc || !isCallable(doc.querySelectorAll)) return false;
  const nodes = findAll(doc, '[data-testid="conversation-view"] [data-testid="idle-status-text"]') || [];
  for (const el of nodes) { if (isVisibleFast(el)) return true; }
  return false;
}

export function hasRunningSubagentFromMetrics(cid = getActiveRouteCid()) {
  if (!hasWindow() || !cid) return false;
  const m = window.__ag_last_metrics;
  if (!m || (m.cascadeId && m.cascadeId !== cid)) return false;
  const children = m?.stats?.children;
  if (!isArray(children) || !children.length) return false;
  return children.some((c) => c && c.running && !c.killed);
}

let cachedTrajectoryStore = null, cachedTrajectoryDoc = null;

export function findLiveTrajectoryStore() {
  if (!hasDocument()) return null;
  if (cachedTrajectoryDoc === document && isCallable(cachedTrajectoryStore?.getState)) {
    try {
      const st = cachedTrajectoryStore.getState();
      if (isRecord(summariesOf(st))) { return cachedTrajectoryStore; }
    } catch {}
  }
  const rootEl = elementById('root');
  const anchors = [
    findOne(document, SEL_CONVERSATION_LIST_SIDEBAR), findOne(document, SEL_SIDEBAR_NAVIGATION_ITEMS),
    findOne(document, SEL_BG_SIDEBAR), rootEl?.firstElementChild || rootEl?.children?.[0], document.body,
  ].filter(Boolean);
  for (const anchor of anchors) {
    const fk = Object.keys(anchor).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactContainer$'));
    let f = fk ? anchor[fk] : null;
    for (let i = 0; i < 40 && f; i++, f = f.return) {
      const mp = f.memoizedProps;
      const candStore = mp?.sidebarStore || mp?.store || mp?.value?.store;
      if (isCallable(candStore?.getState)) {
        try {
          const st = candStore.getState();
          if (isRecord(summariesOf(st))) {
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
    const st = store.getState?.(), sum = summaryGet(st, cid);
    if (!isRecord(sum)) return null;
    const status = Number(sum.status ?? 0), notFullyIdle = Boolean(sum.notFullyIdle);
    const killed = Boolean(sum.killed);
    const hasRunningSubagents = Boolean(sum.hasRunningSubagents);
    const hasActiveChildren = Boolean(sum.hasActiveChildren);
    const backgroundTaskCount = Number(sum.backgroundTaskCount || 0);
    const waitingCount = isArray(sum.waitingSteps) ? sum.waitingSteps.length : 0;
    const interrupted = Boolean(sum.interrupted);
    const termReason = Number(sum.latestExecutorTerminationReason ?? 0);
    const stepCount = Number(sum.stepCount ?? 0);
    const isGenerating = Boolean(!killed && (status === 2 || status === 3 || status === 4));
    const isBusy = Boolean(
      !killed && (isGenerating || notFullyIdle || hasRunningSubagents || hasActiveChildren || waitingCount > 0)
    );
    const isFullyIdle = Boolean(
      !killed && status === 1 && !notFullyIdle && !hasRunningSubagents && !hasActiveChildren && backgroundTaskCount === 0 &&
        waitingCount === 0
    );
    const sig = `${status}|${notFullyIdle ? 1 : 0}|${killed ? 1 : 0}|${hasRunningSubagents ? 1 : 0}|${hasActiveChildren ? 1 : 0}|${backgroundTaskCount}|${waitingCount}|${interrupted ? 1 : 0}|${termReason}|${stepCount}`;
    return {
      status, notFullyIdle, killed, hasRunningSubagents, hasActiveChildren, backgroundTaskCount, waitingCount,
      interrupted, termReason, stepCount, isGenerating, isBusy, isFullyIdle, sig,
    };
  } catch { return null; }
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
  return Boolean( !sum.killed && (sum.isGenerating || sum.hasRunningSubagents || sum.hasActiveChildren || sum.waitingCount > 0) );
}

export function hasValidMetricsForCurrentChat(cid = getActiveRouteCid()) {
  if (!hasWindow()) return false;
  const m = window.__ag_last_metrics;
  if (!m || !m.hasData) return false;
  if (!cid) return false;
  return !m.cascadeId || m.cascadeId === cid;
}

export function fmtDurationSec(sec) {
  if (!isFiniteNumber(sec) || sec < 0) return '';
  if (sec >= 60) {
    const total = Math.round(sec), mins = Math.floor(total / 60), rem = total % 60;
    return `${mins}m ${rem}s`;
  }
  return `${sec.toFixed(1)}s`;
}

// Keep a bounded cache for repeated sidebar and project scans. Only the
// remote project list needs native Windows separators.
const filePaths = new Map();
export function decodeFileUri(raw, { nativeWindows = false } = {}) {
  const uri = trimText(raw);
  if (!/^file:\/\//i.test(uri)) return uri;
  if (!filePaths.has(uri)) {
    let path = '';
    try { path = decodeURIComponent(new URL(uri).pathname); } catch {}
    if (filePaths.size >= 512) filePaths.delete(filePaths.keys().next().value);
    filePaths.set(uri, path);
  }
  const path = filePaths.get(uri);
  if (!/^\/[A-Za-z]:/.test(path)) return path;
  return nativeWindows ? path.slice(1).replaceAll('/', '\\') : path.slice(1);
}

export const COLLAPSED_PROJS_KEY = 'agy_sbp_collapsed_v1';
export function loadJson(key, fallback = null) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
}
export function saveJson(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch {} }
export const loadJsonSet = key => new Set(asList(loadJson(key)).filter(isString));
export const saveJsonSet = (key, set) => saveJson(key, [...set]);

export function extractWorkspaceRootFromSummary(summary) {
  if (!isRecord(summary)) return '';
  const wsList = (summary.workspaces || []).concat(summary.trajectoryMetadata?.workspaces || []);
  for (const ws of wsList) {
    const rawUri = ws?.workspaceFolderAbsoluteUri || ws?.uri || ws;
    if (isString(rawUri) && rawUri.trim()) { const decoded = decodeFileUri(rawUri); if (decoded) return decoded; }
  }
  return '';
}

export function resolveActiveWorkspacePath(cid = getActiveRouteCid()) {
  if (/^rc~/i.test(trimText(cid))) return '';
  if (typeof window === 'object' && window) {
    try {
      const ctx = window.__agyStudio?.resolveActiveConversationContext?.(cid || '');
      if (isString(ctx?.repoRoot) && ctx.repoRoot.trim()) { return ctx.repoRoot.trim(); }
    } catch {}
  }
  if (!cid) return '';
  try {
    const st = findLiveTrajectoryStore()?.getState?.(), sum = summaryGet(st, cid);
    return extractWorkspaceRootFromSummary(sum);
  } catch {}
  return '';
}

// Host providers are discovered in breadth-first order. Keep bounds per caller
// and stop before inspecting another fiber once the requested handles are found.
export function visitHostFibers(limit, visit, root, { ancestors = false } = {}) {
  if (ancestors) {
    const key = root && reactFiberKey(root);
    let fiber = key && root[key];
    for (let depth = 0; fiber && depth < limit; depth++, fiber = fiber.return) {
      const result = visit(fiber);
      if (result) return result;
    }
    return null;
  }
  if (!root && !hasDocument()) return;
  const rootEl = root || elementById('root');
  const candidates = root
    ? [root, root.firstElementChild]
    : [rootEl, rootEl?.firstElementChild, document.body?.firstElementChild, document.body];
  let start = null;
  for (const el of candidates) {
    if (!el) continue;
    const key = Object.keys(el).find(k => k.startsWith('__reactContainer') || k.startsWith('__reactFiber'));
    if (key && el[key]) { start = el[key]; break; }
  }
  if (!start) return;
  const queue = [start], seen = new Set();
  for (let i = 0; i < queue.length && seen.size < limit; i++) {
    const fiber = queue[i];
    if (!fiber || seen.has(fiber)) continue;
    seen.add(fiber);
    if (visit(fiber)) return;
    if (fiber.child) queue.push(fiber.child);
    if (fiber.sibling) queue.push(fiber.sibling);
  }
}

export function* providerValues(fiber, includeHooks = false) {
  const props = fiber.memoizedProps;
  if (includeHooks && props) yield props;
  if (props?.value) yield props.value;
  for (let dep = fiber.dependencies?.firstContext; dep; dep = dep.next) yield dep.memoizedValue;
  if (includeHooks) {
    let hook = fiber.memoizedState;
    for (let i = 0; hook && i < 15; i++, hook = hook.next) yield hook.memoizedState;
  }
}

export function isPrefStore(candidate) {
  if (!isCallable(candidate?.getState)) return false;
  try { const state = candidate.getState(); return isCallable(state?.getPrefValue) && isCallable(state.setPrefValue); } catch { return false; }
}

export function findHostProvider(limit, select, includeHooks = false) {
  let result = null;
  visitHostFibers(limit, fiber => {
    for (const value of providerValues(fiber, includeHooks)) { result = select(value); if (result) return true; }
  });
  return result || null;
}

export const hasDocument = () => typeof document !== 'undefined';
export const hasWindow = () => typeof window !== 'undefined';
export const isCallable = value => typeof value === 'function';
export const isString = value => typeof value === 'string';
export const isNumeric = value => typeof value === 'number';
export const isArray = Array.isArray;
export const isFiniteNumber = Number.isFinite;
export const asList = value => isArray(value) ? value : [];
export const asText = value => String(value || '');
export const trimText = value => asText(value).trim();
export const lowerText = value => trimText(value).toLowerCase();
export const readText = value => isString(value) ? value.trim() : '';
export const isRecord = value => value != null && typeof value === 'object';

export const summariesOf = state => state?.trajectorySummaries?.summaries;
export const indexesOf = state => state?.trajectorySummaries?.indexes;

// Redux may expose a native Map from a different renderer realm.
function summaryContainer(source) {
  return isRecord(source) && 'trajectorySummaries' in source ? summariesOf(source) : source;
}

export function summaryGet(source, cid) {
  if (!cid) return undefined;
  const container = summaryContainer(source);
  const tag = Object.prototype.toString.call(container);
  if (tag === '[object Map]') return container.get(cid);
  return tag === '[object Object]' && Object.prototype.hasOwnProperty.call(container, cid) ? container[cid] : undefined;
}

export function summaryEntries(source) {
  const container = summaryContainer(source);
  const tag = Object.prototype.toString.call(container);
  if (tag === '[object Map]') return Array.from(container.entries());
  return tag === '[object Object]' ? Object.entries(container) : [];
}

export function formatSmallTokenCount(n, empty = '0') {
  const v = Number(n || 0);
  if (!isFiniteNumber(v) || v <= 0) return empty;
  if (v >= 1e6) return `${(v / 1e6).toFixed(v >= 10e6 ? 0 : 1).replace(/\.0$/, '')}M`;
  return v >= 1e3 ? `${(v / 1e3).toFixed(1)}k` : String(Math.round(v));
}

export function activeReactFiber(el) {
  if (!el) return null;
  const fk = reactFiberKey(el);
  let fiber = fk ? el[fk] : null, top = fiber;
  while (top && top.return) top = top.return;
  if (top?.stateNode?.current && top.stateNode.current !== top) { fiber = (fiber && fiber.alternate) || fiber; }
  return fiber;
}

export function findAncestorProvider(anchors, fiberOf, choose, depth = 42) {
  for (const el of anchors) {
    let fiber = el && fiberOf(el);
    for (let i = 0; fiber && i < depth; i++, fiber = fiber.return) {
      for (const value of providerValues(fiber)) {
        const found = choose(value);
        if (found) return found;
      }
    }
  }
  return null;
}
