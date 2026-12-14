/**
 * MagaKernel — Unified Single-Observer Scheduler & Two-Phase Frame Coordinator.
 *
 * Replaces ad-hoc observers and timers across Studio modules with:
 * 1. One root MutationObserver on document.body with O(1) data-maga-own filtering.
 * 2. Dirty-topic classification (`composer`, `stream`, `sidebar`, `overview`, `subagent`, `settings`, `route`, `metrics`, `prefs`, `all`).
 * 3. Single shared FrameSnapshot read-once per frame.
 * 4. Strict Two-Phase Read -> Write execution per frame + finally docObs.takeRecords().
 */
import { OWN_ATTR, OWN_HOST_IDS, disposeRowFlexCache, isOwnNode } from './dom.mjs';
import { captureFrameSnapshot } from './snapshot.mjs';

const CLASS_WATCH_SEL =
  '[id="antigravity.agentSidePanelInputBox"], [data-testid="tool-group-collapsible"], [data-testid="worked-for-collapsible"], [data-testid="progress-updates-collapsible"], [data-testid="ephemeral-tool-status"]';
const EDITOR_SEL = '[contenteditable="true"], [data-lexical-editor="true"], textarea, input';
const COMPOSER_CHROME_SEL = '.agy-composer-footer, [data-testid="input-cancel-button"]';
const PORTAL_NOISE_SEL = '[role="tooltip"], [data-radix-popper-content-wrapper], [data-floating-ui-portal]';
const SPLIT_TRANSITION_SEL = '[data-testid="aux-pane-split"][data-split-transition]';
const TOPIC_SCAN_RULES = [
  ['.agy-composer-footer, [data-testid="agent-input-box"], [id="antigravity.agentSidePanelInputBox"], [data-testid="input-cancel-button"]', null, ['composer', 'stream', 'subagent']],
  ['[data-testid="overview-panel"], [data-testid="toggle-overview-panel"]', '[data-testid="overview-panel"]', ['overview', 'settings', 'subagent']],
  ['[data-testid="aux-pane-split"], [data-testid="subagent-tab-composer"], [data-testid="subagent-tab-conversation"], [data-testid="toggle-aux-sidebar"]', '[data-testid="aux-pane-split"], [data-testid="subagent-tab-composer"], [data-testid="subagent-tab-conversation"]', ['subagent', 'composer', 'stream']],
  ['[data-testid="settings-sidebar"], [role="dialog"], #ag-claude-ux-settings-nav, #ag-claude-ux-settings-panel', '[data-testid="settings-sidebar"], [role="dialog"], #ag-claude-ux-settings-panel', ['settings']],
  ['[data-testid="autoscroll-viewport"], [data-testid="conversation-view"], [data-testid="agent-response"], [data-testid="step-plan"]', '[data-testid="autoscroll-viewport"], [data-testid="conversation-view"], [data-testid="step-plan"]', ['stream']],
  ['aside, [data-testid="sidebar"], .bg-sidebar, [data-testid="conversation-list-sidebar"]', '[data-testid="conversation-list-sidebar"], [data-testid="sidebar"]', ['sidebar']],
  ['[data-testid="customizations-search"]', null, ['route']],
];

export const getActiveSplitTransitionEl = () =>
  typeof document !== 'undefined' ? document.querySelector?.(SPLIT_TRANSITION_SEL) || null : null;

export function createSplitSettleScheduler(onSettle, isDisposed) {
  let timer = 0, el = null, handler = null, retries = 0;
  const clear = () => {
    if (timer) { clearTimeout(timer); timer = 0; }
    if (el && handler) el.removeEventListener?.('transitionend', handler);
    el = null; handler = null; retries = 0;
  };
  const schedule = (target = getActiveSplitTransitionEl(), delay = 180, reset = false) => {
    if (isDisposed()) return;
    if (reset) retries = 0;
    if (target && el !== target) {
      if (el && handler) el.removeEventListener?.('transitionend', handler);
      el = target;
      handler = (ev) => {
        const t = ev?.target;
        if ((t && t !== target && t.parentElement !== target) || (ev?.propertyName && ev.propertyName !== 'width' && ev.propertyName !== 'flex-basis')) return;
        schedule(target, 32);
      };
      target.addEventListener?.('transitionend', handler);
    }
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = 0;
      if (isDisposed()) return;
      const cur = getActiveSplitTransitionEl();
      if (cur && retries < 4) { retries += 1; schedule(cur, 160); return; }
      clear();
      onSettle();
    }, delay);
  };
  return { schedule, clear };
}

export function createMagaKernel({ onMutations, syncTheme, ownFallbackSel = '', minStreamSyncGapMs = 120, fallbackPollMs = 15000 } = {}) {
  const features = [];
  const immediateMutationHandlers = [];
  const dirtyTopics = new Set();
  let disposed = false;
  let started = false;
  let rafId = 0;
  let throttleTimer = 0;
  let fallbackTimer = 0;
  let lastSyncTs = 0;
  let pendingUrgent = false;
  let bodyReadyCleanup = null;
  let docObs = null;

  const stats = {
    flushCount: 0,
    lastFlushMs: 0,
    maxFlushMs: 0,
    totalFlushMs: 0,
    lastTopics: [],
    observerCount: 0,
  };

  function isOwnMutation(m) {
    if (isOwnNode(m.target, ownFallbackSel)) return true;
    const added = m.addedNodes || [];
    const removed = m.removedNodes || [];
    if (!added.length && !removed.length) {
      // Attribute mutations on host elements (e.g., aria-expanded, aria-pressed, hidden) are relevant
      return m.type !== 'attributes';
    }
    for (let i = 0; i < added.length; i++) {
      if (!isOwnNode(added[i], ownFallbackSel)) return false;
    }
    for (let i = 0; i < removed.length; i++) {
      if (!isOwnNode(removed[i], ownFallbackSel)) return false;
    }
    return true;
  }

  function hasUrgentTopic(topics, subagentStreamOnly = false) {
    return (
      topics.has('composer') ||
      topics.has('overview') ||
      topics.has('settings') ||
      topics.has('route') ||
      (topics.has('subagent') && !subagentStreamOnly)
    );
  }

  function hasChromeMut(added, removed) {
    for (const list of [added, removed]) {
      for (let i = 0, n = Math.min(list.length, 6); i < n; i++) {
        const el = list[i];
        if (el?.nodeType === 1 && (el.matches?.(COMPOSER_CHROME_SEL) || el.querySelector?.(COMPOSER_CHROME_SEL))) return true;
      }
    }
    return false;
  }

  function scanNodeForTopics(el, topics) {
    if (!el || el.nodeType !== 1) return false;
    let matched = false;
    for (let i = 0; i < TOPIC_SCAN_RULES.length; i++) {
      const [mSel, qSel, list] = TOPIC_SCAN_RULES[i];
      if (el.matches?.(mSel) || el.querySelector?.(qSel || mSel)) {
        for (let j = 0; j < list.length; j++) topics.add(list[j]);
        matched = true;
      }
    }
    return matched;
  }

  function scanNodesForTopics(added, removed, topics) {
    let matched = false;
    for (const list of [added, removed]) {
      for (let i = 0, n = Math.min(list.length, 6); i < n; i++) {
        if (scanNodeForTopics(list[i], topics)) matched = true;
      }
    }
    return matched;
  }

  function isPurePortalNoise(added, removed) {
    let sawElem = false;
    for (const list of [added, removed]) {
      for (let i = 0; i < list.length; i++) {
        if (list[i]?.nodeType === 1) {
          sawElem = true;
          if (!list[i].matches?.(PORTAL_NOISE_SEL)) return false;
        }
      }
    }
    return sawElem;
  }

  function classifyMutation(m, topics) {
    if (m.type === 'attributes') {
      const t = m.target;
      if (m.attributeName === 'class') {
        if (!t?.closest?.(CLASS_WATCH_SEL) || (t.closest?.(EDITOR_SEL) && !t.matches?.(CLASS_WATCH_SEL))) return null;
        if (t.closest?.('[id="antigravity.agentSidePanelInputBox"]')) {
          topics.add('composer');
          if (t.closest?.('[data-testid="input-cancel-button"]')) topics.add('stream');
          return false;
        }
        topics.add('stream');
        return false;
      }
      const tid = t?.getAttribute?.('data-testid') || '';
      if (m.attributeName === 'data-split-transition') {
        if (tid !== 'aux-pane-split') return null;
        topics.add('subagent');
        topics.add('overview');
        topics.add('composer');
        topics.add('stream');
        return true;
      }
      if (tid === 'toggle-overview-panel' || tid === 'overview-panel') {
        topics.add('overview');
        topics.add('subagent');
        topics.add('settings');
        return true;
      }
      if (tid === 'toggle-aux-sidebar' || tid === 'aux-pane-split') {
        topics.add('subagent');
        topics.add('overview');
        topics.add('composer');
        return true;
      }
      if (t?.closest?.('.agy-composer-footer, [data-testid="agent-input-box"], [id="antigravity.agentSidePanelInputBox"]')) {
        if (t.closest?.(EDITOR_SEL)) return null;
        topics.add('composer');
        if (tid === 'input-cancel-button' || t.closest?.('[data-testid="input-cancel-button"]')) topics.add('stream');
        return true;
      }
      if (t?.closest?.('[data-testid="settings-sidebar"]')) {
        topics.add('settings');
        return true;
      }
      if (t?.closest?.(PORTAL_NOISE_SEL)) return null;
      topics.add('stream');
      return false;
    }

    const t = m.target && (m.target.nodeType === 1 ? m.target : m.target.parentElement);
    const added = m.addedNodes || [];
    const removed = m.removedNodes || [];
    let urgent = false;
    let subagentStreamOnly = false;

    if (t && t.closest) {
      if (t.closest('[data-testid="subagent-tab-composer"]')) {
        if (t.closest(EDITOR_SEL) && !hasChromeMut(added, removed)) return null;
        topics.add('subagent');
        topics.add('composer');
        urgent = true;
      } else if (t.closest('[data-testid="subagent-tab-conversation"]')) {
        topics.add('subagent');
        topics.add('stream');
        subagentStreamOnly = true;
      } else if (t.closest('.agy-composer-footer, [data-testid="agent-input-box"], [id="antigravity.agentSidePanelInputBox"]')) {
        if (t.closest(EDITOR_SEL) && !hasChromeMut(added, removed)) return null;
        topics.add('composer');
        if (t.closest('[data-testid="input-cancel-button"]')) topics.add('stream');
        urgent = true;
      } else if (t.closest('[data-testid="overview-panel"], [data-testid="overview-panel-host"], [data-testid="toggle-overview-panel"]')) {
        topics.add('overview');
        topics.add('settings');
        topics.add('subagent');
        urgent = true;
      } else if (t.closest('[data-testid="aux-pane-split"], [data-testid="toggle-aux-sidebar"]')) {
        topics.add('subagent');
        topics.add('composer');
        urgent = true;
      } else if (t.closest('[data-testid="settings-sidebar"], [role="dialog"]')) {
        topics.add('settings');
        urgent = true;
      } else if (t.closest('[data-testid="autoscroll-viewport"], [data-testid="conversation-view"], [data-testid="agent-response"], [data-testid="planner-response-text"]')) {
        topics.add('stream');
      } else if (t.closest('aside, [data-testid="sidebar"], .bg-sidebar')) {
        topics.add('sidebar');
      } else if (t.closest(PORTAL_NOISE_SEL)) {
        return scanNodesForTopics(added, removed, topics) ? hasUrgentTopic(topics) : null;
      } else {
        if (scanNodesForTopics(added, removed, topics)) return hasUrgentTopic(topics);
        const isRoot = (typeof document !== 'undefined' && m.target === document.body) || m.target?.id === 'root';
        if (!isRoot || isPurePortalNoise(added, removed)) return null;
        topics.add('all');
        return false;
      }
    } else {
      if (scanNodesForTopics(added, removed, topics)) return hasUrgentTopic(topics);
      topics.add('all');
      return false;
    }

    scanNodesForTopics(added, removed, topics);
    return urgent || hasUrgentTopic(topics, subagentStreamOnly);
  }

  function scheduleFlush(urgent = false, forceEdge = false) {
    if (disposed || !started || (typeof document !== 'undefined' && document.hidden)) return;
    const splitCoalesce = !forceEdge && Boolean(getActiveSplitTransitionEl()) && !dirtyTopics.has('route') && !dirtyTopics.has('settings') && !dirtyTopics.has('all');
    if (urgent && !splitCoalesce) {
      pendingUrgent = true;
      if (throttleTimer) { clearTimeout(throttleTimer); throttleTimer = 0; }
      if (!rafId) rafId = requestAnimationFrame(() => { rafId = 0; flush(); });
      return;
    }
    if (rafId || throttleTimer) return;
    const gap = splitCoalesce ? Math.max(minStreamSyncGapMs, 240) : minStreamSyncGapMs;
    const wait = gap - (Date.now() - lastSyncTs);
    if (wait > 0 || splitCoalesce) {
      throttleTimer = setTimeout(() => {
        throttleTimer = 0;
        if (!disposed && !rafId) rafId = requestAnimationFrame(() => { rafId = 0; flush(); });
      }, wait > 0 ? wait : gap);
      return;
    }
    rafId = requestAnimationFrame(() => { rafId = 0; flush(); });
  }

  function markDirty(topicOrList = 'all', urgent = false) {
    if (disposed) return;
    if (Array.isArray(topicOrList)) {
      for (const t of topicOrList) dirtyTopics.add(t);
    } else {
      dirtyTopics.add(topicOrList);
    }
    if (started) scheduleFlush(urgent);
  }

  function flush(forceAll = false) {
    if (disposed) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    const pending = docObs?.takeRecords?.();
    if (pending?.length) {
      deliverRecords(pending);
      for (const handler of immediateMutationHandlers) handler(pending);
      forceAll = true;
    }
    const topicsToRun = forceAll ? new Set(['all']) : new Set(dirtyTopics);
    dirtyTopics.clear();
    pendingUrgent = false;
    if (topicsToRun.size === 0) return;

    const t0 = typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
    lastSyncTs = Date.now();

    const activeFeatures = [];
    const runAll = topicsToRun.has('all');
    for (const f of features) {
      if (runAll || f.topicSet.has('all')) {
        activeFeatures.push(f);
        continue;
      }
      for (const t of topicsToRun) {
        if (f.topicSet.has(t)) {
          activeFeatures.push(f);
          break;
        }
      }
    }

    try {
      const snapshot = captureFrameSnapshot(topicsToRun);
      // Phase 1: Read-only measurements & plan preparation
      const plans = new Array(activeFeatures.length);
      for (let i = 0; i < activeFeatures.length; i++) {
        const f = activeFeatures[i];
        try {
          plans[i] = typeof f.read === 'function' ? f.read(snapshot) : undefined;
        } catch (err) {
          console.warn(`[agy-studio/${f.id}] read failed:`, err);
        }
      }
      // Phase 2: Idempotent DOM writes
      for (let i = 0; i < activeFeatures.length; i++) {
        const f = activeFeatures[i];
        try {
          if (typeof f.write === 'function') {
            f.write(snapshot, plans[i]);
          } else if (typeof f.sync === 'function') {
            f.sync(snapshot);
          }
        } catch (err) {
          console.warn(`[agy-studio/${f.id}] write failed:`, err);
        }
      }
    } finally {
      docObs?.takeRecords?.();
    }

    const dt = (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()) - t0;
    stats.flushCount += 1;
    stats.lastFlushMs = Math.round(dt * 100) / 100;
    if (stats.lastFlushMs > stats.maxFlushMs) stats.maxFlushMs = stats.lastFlushMs;
    stats.totalFlushMs += dt;
    stats.lastTopics = Array.from(topicsToRun);
  }

  function register(feature) {
    if (!feature || typeof feature !== 'object') return;
    const entry = {
      id: feature.id || `feature_${features.length}`,
      topicSet: new Set(Array.isArray(feature.topics) && feature.topics.length ? feature.topics : ['all']),
      mount: feature.mount,
      read: feature.read,
      write: feature.write,
      sync: feature.sync,
      dispose: feature.dispose,
    };
    features.push(entry);
    if (started && typeof entry.mount === 'function') {
      try {
        entry.mount({ markDirty, kernel: api });
      } catch (err) {
        console.warn(`[agy-studio/${entry.id}] mount failed:`, err);
      }
    }
  }

  const onVisibleSync = () => {
    if (typeof document !== 'undefined' && !document.hidden) {
      markDirty(['all'], true);
    }
  };
  const onNavSync = () => markDirty(['route', 'composer', 'subagent', 'overview', 'settings'], true);
  const winListeners = [
    ['storage', onNavSync],
    ['popstate', onNavSync],
    ['agy:route-change', onNavSync],
    ['agy:overview-rendered', () => markDirty(['overview'], true)],
  ];

  // Share the body observer with narrow attribute subscriptions. Observing style
  // on the entire host tree would turn every animation into a layout update.
  const targets = new Map();
  function observeTarget(node, options, notify) {
    if (disposed || !node) return () => {};
    const subscription = { options, notify };
    targets.set(node, subscription);
    docObs?.observe(node, options);
    return () => {
      if (targets.get(node) !== subscription) return;
      targets.delete(node);
      if (!docObs || disposed) return;
      // MutationObserver has no unobserve(target). Re-arm the remaining roots.
      const pending = docObs.takeRecords();
      docObs.disconnect();
      bindBodyObserver();
      if (pending.length) {
        onMutations?.(pending);
        markDirty('all');
      }
    };
  }

  function deliverRecords(records) {
    if (syncTheme && records.some(({ target, type }) =>
      type === 'attributes' && (target === document.body || target === document.documentElement))) syncTheme();
    for (const [node, { options, notify }] of targets) {
      const relevant = records.filter((m) =>
        (m.type === 'attributes' ? options.attributeFilter.includes(m.attributeName) : options[m.type]) &&
        (node === m.target || node.contains(m.target)));
      if (relevant.length) notify(relevant);
    }
    onMutations?.(records);
  }

  function bindBodyObserver() {
    if (disposed || !docObs || typeof document === 'undefined' || !document.body) return false;
    docObs.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: Boolean(onMutations),
      attributeFilter: ['data-agy-theme', 'data-newux-theme', 'title', 'placeholder', 'aria-label', 'aria-expanded', 'aria-pressed', 'hidden', 'aria-hidden', 'class', 'data-split-transition'],
    });
    if (syncTheme) docObs.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme'] });
    for (const [node, { options }] of targets) docObs.observe(node, options);
    stats.observerCount = 1;
    return true;
  }

  function registerImmediateMutationHandler(fn) {
    if (typeof fn !== 'function') return () => {};
    immediateMutationHandlers.push(fn);
    return () => {
      const idx = immediateMutationHandlers.indexOf(fn);
      if (idx !== -1) immediateMutationHandlers.splice(idx, 1);
    };
  }

  function start() {
    if (disposed || started) return api;
    started = true;

    for (const f of features) {
      if (typeof f.mount === 'function') {
        try {
          f.mount({ markDirty, kernel: api });
        } catch (err) {
          console.warn(`[agy-studio/${f.id}] mount failed:`, err);
        }
      }
    }

    if (typeof MutationObserver === 'function') {
      let onReady;
      docObs = new MutationObserver((mutations) => {
        if (disposed) return;
        if (bodyReadyCleanup) {
          if (document.body) onReady();
          return;
        }
        // Translation needs text and form labels even when layout classification skips them.
        deliverRecords(mutations);
        const mutTopics = new Set();
        const externalMuts = [];
        let urgent = pendingUrgent;
        let hasExternal = false;
        let splitEdge = false;
        for (let i = 0; i < mutations.length; i++) {
          const m = mutations[i];
          if (m.type === 'characterData' || ['title', 'placeholder', 'aria-label', 'style', 'data-subtext',
            'data-index', 'disabled', 'aria-disabled', 'data-theme', 'data-agy-theme', 'data-newux-theme'].includes(m.attributeName)) continue;
          if (isOwnMutation(m)) continue;
          if (
            m.type === 'attributes' &&
            m.attributeName === 'data-split-transition' &&
            m.target?.getAttribute?.('data-testid') === 'aux-pane-split'
          ) {
            splitEdge = true;
          }
          const res = classifyMutation(m, mutTopics);
          if (res === null) continue;
          hasExternal = true;
          externalMuts.push(m);
          if (res) urgent = true;
        }
        docObs?.takeRecords?.();
        if (!hasExternal) return;
        if (immediateMutationHandlers.length && externalMuts.length) {
          for (let i = 0; i < immediateMutationHandlers.length; i++) {
            try {
              immediateMutationHandlers[i](externalMuts);
            } catch {}
          }
          docObs?.takeRecords?.();
        }
        for (const t of mutTopics) dirtyTopics.add(t);
        scheduleFlush(urgent, splitEdge);
      });

      if (!bindBodyObserver() && typeof window !== 'undefined' && typeof document !== 'undefined') {
        onReady = () => {
          if (!document.body || disposed || !bodyReadyCleanup) return;
          docObs.disconnect();
          bodyReadyCleanup();
          bodyReadyCleanup = null;
          bindBodyObserver();
          markDirty('all', true);
        };
        window.addEventListener('DOMContentLoaded', onReady, { once: true });
        bodyReadyCleanup = () => window.removeEventListener('DOMContentLoaded', onReady);
        if (document.documentElement) docObs.observe(document.documentElement, { childList: true });
      }
    }

    fallbackTimer = setInterval(() => {
      if (disposed || (typeof document !== 'undefined' && document.hidden)) return;
      if (Date.now() - lastSyncTs >= 10000) {
        markDirty(['composer', 'route'], false);
      }
    }, fallbackPollMs);
    if (fallbackTimer && typeof fallbackTimer.unref === 'function') fallbackTimer.unref();

    if (typeof window !== 'undefined') {
      for (const [ev, fn] of winListeners) window.addEventListener(ev, fn);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibleSync);
    }

    flush(true);
    return api;
  }

  function getStats() {
    return {
      started,
      disposed,
      features: features.map((f) => f.id),
      featureCount: features.length,
      flushCount: stats.flushCount,
      lastFlushMs: stats.lastFlushMs,
      maxFlushMs: stats.maxFlushMs,
      avgFlushMs: stats.flushCount > 0 ? Math.round((stats.totalFlushMs / stats.flushCount) * 100) / 100 : 0,
      lastTopics: stats.lastTopics.slice(),
      observerCount: docObs ? stats.observerCount : 0,
      ownAttr: OWN_ATTR,
      ownHostIdCount: OWN_HOST_IDS.size,
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (throttleTimer) {
      clearTimeout(throttleTimer);
      throttleTimer = 0;
    }
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (fallbackTimer) {
      clearInterval(fallbackTimer);
      fallbackTimer = 0;
    }
    bodyReadyCleanup?.();
    bodyReadyCleanup = null;
    if (typeof window !== 'undefined') {
      for (const [ev, fn] of winListeners) window.removeEventListener(ev, fn);
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibleSync);
    }
    docObs?.disconnect?.();
    targets.clear();
    stats.observerCount = 0;
    for (let i = features.length - 1; i >= 0; i--) {
      try {
        features[i].dispose?.();
      } catch {}
    }
    features.length = 0;
    immediateMutationHandlers.length = 0;
    dirtyTopics.clear();
    disposeRowFlexCache();
  }

  const api = {
    register,
    observeTarget,
    registerImmediateMutationHandler,
    start,
    markDirty,
    flush,
    getStats,
    dispose,
  };
  return api;
}
