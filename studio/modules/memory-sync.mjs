/**
 * Headless Conversation Memory & Anchors Status Sync Runtime (`studio/modules/memory-sync.mjs`).
 * Single-observer MagaKernel citizen (zero DOM, zero CSS) that keeps per-conversation
 * anchors/memory status synchronized on route change, busy->idle settle, and prefs enable.
 */
import {
  createGenerationRpcGuard,
  createTimerBag,
  detectComposerWorkspaceRoot,
} from '../core/composer-dom.mjs';
import { getActiveRouteCid, isComposerRunning, isHandoffBusy } from '../core/env.mjs';
import { desktopRpc } from '../shared/rpc-client.mjs';

export function createMemorySyncRuntime({ studioPrefs, onStatusUpdate } = {}) {
  let disposed = false;
  let prevCid = '';
  let prevBusy = null;
  const isEnabled = () => studioPrefs?.get?.()?.conversationMemoryEnabled !== false;
  let prevEnabled = isEnabled();
  const statusGuard = createGenerationRpcGuard({ maxSize: 64 });
  const timers = createTimerBag(() => disposed);
  const listeners = new Set();

  const getCachedStatus = (cid) => statusGuard.get(cid)?.data || null;

  function notify(cid, data) {
    if (disposed) return;
    if (typeof onStatusUpdate === 'function') {
      try { onStatusUpdate(cid, data); } catch {}
    }
    for (const fn of Array.from(listeners)) {
      if (disposed) break;
      try { fn(cid, data); } catch {}
    }
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  function patchCachedStatus(cid, updater) {
    if (!cid || typeof updater !== 'function') return null;
    let updatedData = null;
    statusGuard.patch(cid, (prev) => {
      if (!prev.data) return null;
      const nextData = updater(prev.data);
      if (!nextData) return null;
      updatedData = nextData;
      return { ...prev, data: nextData };
    });
    if (updatedData) notify(cid, updatedData);
    return updatedData;
  }

  function fetchStatus(cid, force = false) {
    if (disposed || !cid || !desktopRpc.isAvailable()) return null;
    const myGen = statusGuard.begin(cid, { force, ttlMs: 3500 });
    if (!myGen) return null;
    return desktopRpc.anchors.status
      .get({ cascadeId: cid, repoRoot: detectComposerWorkspaceRoot(cid) })
      .then((res) => {
        if (disposed || !statusGuard.isCurrent(cid, myGen)) return null;
        statusGuard.finish(cid, myGen, { ok: Boolean(res?.ok), data: res });
        const nextData = getCachedStatus(cid);
        notify(cid, nextData);
        return nextData;
      });
  }

  const offStudioPrefs = studioPrefs?.subscribe?.(() => {
    if (disposed) return;
    const enabledNow = isEnabled();
    const flippedOn = !prevEnabled && enabledNow;
    prevEnabled = enabledNow;
    if (!enabledNow) {
      timers.clear('settle');
      return;
    }
    if (flippedOn) {
      const curCid = getActiveRouteCid();
      if (curCid && !getCachedStatus(curCid)) fetchStatus(curCid, true);
    }
  });

  function read(snapshot) {
    const cid = snapshot ? snapshot.cid : getActiveRouteCid();
    const running = snapshot ? snapshot.isRunning : isComposerRunning();
    return {
      cid,
      running,
      handoffBusy: snapshot ? Boolean(snapshot.isHandoffBusy || running) : isHandoffBusy(cid, { isRunning: running }),
    };
  }

  function write(snapshot, planArg) {
    if (disposed) return;
    const plan = planArg !== undefined ? planArg : read(snapshot);
    if (!plan) return;
    const { cid, running } = plan;
    const handoffBusy = plan.handoffBusy !== undefined ? Boolean(plan.handoffBusy || running) : isHandoffBusy(cid, { isRunning: running });
    const enabled = isEnabled();
    if (!enabled) {
      timers.clear('settle');
    }
    if (cid !== prevCid) {
      prevCid = cid;
      timers.clear('settle');
      if (cid && enabled) fetchStatus(cid, true);
    } else if (prevBusy === true && handoffBusy === false && cid && enabled) {
      timers.schedule('settle', () => {
        if (isEnabled() && !isHandoffBusy(cid)) fetchStatus(cid, true);
      }, 450);
    } else if (!prevEnabled && enabled && cid && !getCachedStatus(cid)) {
      fetchStatus(cid, true);
    }
    prevBusy = handoffBusy;
    prevEnabled = enabled;
  }

  function sync() { if (!disposed) write(null, read(null)); }

  function dispose() {
    if (disposed) return;
    disposed = true;
    offStudioPrefs?.();
    listeners.clear();
    statusGuard.clear();
    timers.clearAll();
  }

  return {
    topics: ['composer', 'route', 'prefs', 'subagent'],
    read,
    write,
    sync,
    dispose,
    fetchStatus,
    getCachedStatus,
    patchCachedStatus,
    subscribe,
  };
}
