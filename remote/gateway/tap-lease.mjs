export const DEFAULT_TAP_HEALTHY_LEASE_MS = 60_000;
export const TAP_RETRY_BACKOFF_STEPS_MS = Object.freeze([2000, 4000, 8000, 10000]);
const TAP_RETRY_JITTER_RATIO = 0.2, TAP_RETRY_MAX_JITTER_MS = 1000;

export function createTapLeaseController({
  state = {},
  bridgeId = 0,
  isBridgeCurrent = () => true,
  getConfirmedHosts, resolvePrimaryHost, evalOnHost: evalOnHostFn,
  onBroadcastHostStatus = () => {},
  now = () => Date.now(),
  random = () => Math.random(),
  tapHealthyLeaseMs = DEFAULT_TAP_HEALTHY_LEASE_MS,
  backoffStepsMs = TAP_RETRY_BACKOFF_STEPS_MS,
  jitterRatio = TAP_RETRY_JITTER_RATIO,
  maxJitterMs = TAP_RETRY_MAX_JITTER_MS,
} = {}) {
  const leaseMs = Number(tapHealthyLeaseMs) > 0 ? Number(tapHealthyLeaseMs) : DEFAULT_TAP_HEALTHY_LEASE_MS;
  const stepsMs = Array.isArray(backoffStepsMs) && backoffStepsMs.length > 0
    ? backoffStepsMs.map((n) => Math.max(1, Number(n) || 2000))
    : TAP_RETRY_BACKOFF_STEPS_MS;
  if (!state.watchedStreams) state.watchedStreams = new Map();
  state.tapDesiredActive = Boolean(state.tapDesiredActive);
  state.tapActive = Boolean(state.tapActive);
  state.tapState = state.tapDesiredActive ? 'waitingForHost' : 'off';
  state.tapLeaseUntil = 0;
  state.tapRetryNextAt = 0;
  state.tapRetryBackoffMs = stepsMs[0];
  state.activeTapTargetId = null;
  if (typeof state.lastHostAttached !== 'boolean') state.lastHostAttached = getConfirmedHosts().length > 0;
  state.shuttingDown = Boolean(state.shuttingDown);
  let desiredGeneration = 0, targetGeneration = 0, activeTargetRef = null, activeTargetFingerprint = '';
  let backoffIdx = 0, inFlightPromise = null, loopQueued = false, needsDisableSweep = false;
  let needsForceReenable = false, pendingStatusBroadcast = false, isDisposed = false;
  const injectEpochs = new WeakMap(), skipWatchCounts = new Map(), touchedEnableTargets = new Set();
  const isCurrentBridge = () => !isDisposed && Boolean(isBridgeCurrent(bridgeId));
  const isAlive = () => isCurrentBridge() && !state.shuttingDown;
  const getTargetFingerprint = (entry) =>
    entry && typeof entry === 'object'
      ? `${entry.id ?? ''}|${entry.navGen ?? 0}|${entry.trustedContextId ?? ''}|${entry.rpcToken ?? ''}|${entry.rpcSessionId ?? ''}|${injectEpochs.get(entry) || 0}`
      : '';
  const isTargetCurrent = (ref, fp, hosts = getConfirmedHosts()) =>
    Boolean(ref && fp && hosts.some((h) => h === ref && h.hostConfirmed && h.type === 'page' && getTargetFingerprint(h) === fp));
  const matchesActiveTarget = (entry) =>
    Boolean(entry && ((activeTargetRef && entry === activeTargetRef) || (entry.id && state.activeTapTargetId === entry.id)));
  const resetBackoff = () => {
    backoffIdx = 0;
    state.tapRetryBackoffMs = stepsMs[0];
    state.tapRetryNextAt = 0;
  };
  const clearActiveTarget = () => {
    state.tapActive = false;
    state.tapLeaseUntil = 0;
    state.activeTapTargetId = null;
    activeTargetRef = null;
    activeTargetFingerprint = '';
  };
  const setOffState = () => {
    clearActiveTarget();
    resetBackoff();
    needsForceReenable = false;
    pendingStatusBroadcast = false;
    state.tapState = 'off';
  };
  const transitionWaitingForHost = () => {
    clearActiveTarget();
    resetBackoff();
    needsForceReenable = false;
    state.tapState = 'waitingForHost';
  };
  const scheduleRetryBackoff = () => {
    clearActiveTarget();
    needsForceReenable = false;
    const baseMs = stepsMs[Math.min(backoffIdx, stepsMs.length - 1)];
    const jitterCap = Math.min(maxJitterMs, Math.round(baseMs * Math.max(0, Number(jitterRatio) || 0)));
    const rawRand = Number(random()), r = Number.isFinite(rawRand) ? Math.min(1, Math.max(0, rawRand)) : 0;
    backoffIdx = Math.min(backoffIdx + 1, stepsMs.length - 1);
    state.tapRetryBackoffMs = baseMs;
    state.tapRetryNextAt = now() + baseMs + Math.round(jitterCap * r);
    state.tapState = 'retryWait';
  };
  const handleEnableFailure = () => (getConfirmedHosts().length === 0 ? transitionWaitingForHost() : scheduleRetryBackoff());
  const syncHostAttachment = (count, tapActiveVal) => {
    const attached = count > 0;
    if (attached !== state.lastHostAttached) {
      state.lastHostAttached = attached;
      onBroadcastHostStatus({ hostAttached: attached, hostCount: count, tapActive: attached ? tapActiveVal : false });
    }
    return attached;
  };
  async function evalTapToggle(entry, enable) {
    if (!entry?.hostConfirmed || entry.type !== 'page' || !entry.rpcToken) return false;
    entry._remoteCapAt = 0;
    try {
      const expr = enable
        ? `window.__agRemoteTap ? window.__agRemoteTap.enable(${JSON.stringify({ token: entry.rpcToken, throttleMs: 150 })}) : { ok: false }`
        : 'window.__agRemoteTap ? window.__agRemoteTap.disable() : { ok: true }';
      const r = await evalOnHostFn(entry, expr, enable ? 3000 : 2500);
      return enable ? Boolean(r?.ok && r.value?.ok) : true;
    } catch {
      return false;
    } finally {
      entry._remoteCapAt = 0;
    }
  }
  async function doDisableSweep() {
    const capDesiredGen = desiredGeneration;
    const targets = Array.from(new Set([...getConfirmedHosts(), ...touchedEnableTargets].filter(Boolean)));
    touchedEnableTargets.clear();
    if (targets.length > 0) await Promise.allSettled(targets.map((entry) => evalTapToggle(entry, false)));
    if (isCurrentBridge() && desiredGeneration === capDesiredGen && !state.tapDesiredActive) setOffState();
  }
  async function doProbe(targetRef) {
    const capDesiredGen = desiredGeneration, capTargetGen = targetGeneration, capTargetFp = activeTargetFingerprint;
    const stillValid = () =>
      isAlive() && state.tapDesiredActive && desiredGeneration === capDesiredGen &&
      targetGeneration === capTargetGen && isTargetCurrent(targetRef, capTargetFp);
    if (!stillValid()) return;
    const capRes = await evalOnHostFn(
      targetRef, 'window.__agRemoteTap ? window.__agRemoteTap.getCapabilities() : null',
      2500
    ).catch(() => ({ ok: false, value: null }));
    if (!stillValid()) return;
    const cap = capRes?.ok && capRes.value && typeof capRes.value === 'object' ? capRes.value : null;
    if (cap?.tapActive) {
      state.tapActive = true;
      state.tapState = 'active';
      state.activeTapTargetId = targetRef.id;
      state.tapLeaseUntil = Math.max(state.tapLeaseUntil, now() + leaseMs);
      resetBackoff();
      return;
    }
    clearActiveTarget();
    needsForceReenable = true;
    pendingStatusBroadcast = true;
    loopQueued = true;
  }
  async function doEnable(initialHosts) {
    const capDesiredGen = desiredGeneration, capTargetGen = targetGeneration;
    const genUnchanged = () =>
      isAlive() && state.tapDesiredActive && desiredGeneration === capDesiredGen && targetGeneration === capTargetGen;
    needsForceReenable = false;
    clearActiveTarget();
    state.tapState = 'enabling';
    let primary = initialHosts.length === 1 ? initialHosts[0] : null;
    if (!primary && initialHosts.length > 1) {
      primary = await Promise.resolve(resolvePrimaryHost()).catch(() => null);
      if (!genUnchanged()) return;
    }
    const hostsAfterPick = getConfirmedHosts();
    if (!primary) return handleEnableFailure();
    const capTargetFp = getTargetFingerprint(primary);
    const stillValid = () => genUnchanged() && isTargetCurrent(primary, capTargetFp);
    if (!stillValid()) {
      if (genUnchanged()) handleEnableFailure();
      return;
    }
    touchedEnableTargets.add(primary);
    const otherHosts = hostsAfterPick.filter((h) => h !== primary && h.id !== primary.id);
    if (otherHosts.length > 0) {
      await Promise.allSettled(otherHosts.map((h) => evalTapToggle(h, false)));
      if (!stillValid()) return;
    }
    const enableOk = await evalTapToggle(primary, true);
    if (!stillValid()) return;
    if (!enableOk) return handleEnableFailure();
    for (const [cid, streamEntry] of Array.from(state.watchedStreams.entries())) {
      if (skipWatchCounts.has(cid) || streamEntry?.pending === true || !state.watchedStreams.has(cid)) continue;
      if (!stillValid()) return;
      const wRes = await evalOnHostFn(
        primary,
        `window.__agRemoteTap ? window.__agRemoteTap.watch(${JSON.stringify(cid)}) : { ok: false, error: "tap_not_mounted" }`,
        3000
      ).catch(() => ({ ok: false, value: null }));
      if (!stillValid()) return;
      const wErr = wRes?.value?.error || '';
      if (!wRes?.ok || wErr === 'tap_not_active' || wErr === 'tap_not_mounted' || wErr === 'disposed') return handleEnableFailure();
    }
    if (!stillValid()) return;
    state.tapActive = true;
    state.tapState = 'active';
    state.activeTapTargetId = primary.id;
    activeTargetRef = primary;
    activeTargetFingerprint = capTargetFp;
    state.tapLeaseUntil = now() + leaseMs;
    resetBackoff();
    if (pendingStatusBroadcast) {
      pendingStatusBroadcast = false;
      onBroadcastHostStatus({ hostAttached: true, hostCount: getConfirmedHosts().length, tapActive: true });
    }
  }
  async function runStep() {
    if (!isCurrentBridge()) return;
    if (!state.tapDesiredActive) {
      if (needsDisableSweep) {
        needsDisableSweep = false;
        await doDisableSweep();
      } else {
        setOffState();
      }
      return;
    }
    if (state.shuttingDown) return;
    const hosts = getConfirmedHosts();
    if (hosts.length === 0) return transitionWaitingForHost();
    if (state.tapState === 'active' && state.tapActive && !needsForceReenable) {
      if (isTargetCurrent(activeTargetRef, activeTargetFingerprint, hosts)) {
        if (now() < state.tapLeaseUntil) return;
        await doProbe(activeTargetRef);
        return;
      }
      clearActiveTarget();
      needsForceReenable = true;
      pendingStatusBroadcast = true;
    }
    if (state.tapState === 'retryWait' && !needsForceReenable && now() < state.tapRetryNextAt) return;
    await doEnable(hosts);
  }
  function kickLoop() {
    if (inFlightPromise) {
      loopQueued = true;
      return inFlightPromise;
    }
    inFlightPromise = (async () => {
      try {
        do {
          loopQueued = false;
          await runStep();
        } while (loopQueued && isCurrentBridge());
      } finally {
        inFlightPromise = null;
        loopQueued = false;
      }
    })();
    return inFlightPromise;
  }
  async function setDesiredActive(active, { skipWatchCid = null, allowDuringShutdown = false } = {}) {
    if (!isCurrentBridge()) return { ok: false, active: false };
    const next = Boolean(active);
    if ((next && state.shuttingDown) || (!next && state.shuttingDown && !allowDuringShutdown)) return { ok: false, active: false };
    if (!next) {
      state.tapDesiredActive = false;
      desiredGeneration += 1;
      needsDisableSweep = true;
      setOffState();
      state.watchedStreams.clear();
      skipWatchCounts.clear();
      await kickLoop();
      return { ok: true, active: false };
    }
    if (skipWatchCid) skipWatchCounts.set(skipWatchCid, (skipWatchCounts.get(skipWatchCid) || 0) + 1);
    try {
      const wasDesired = state.tapDesiredActive;
      if (!wasDesired) {
        state.tapDesiredActive = true;
        desiredGeneration += 1;
        needsDisableSweep = false;
        resetBackoff();
      }
      if (
        wasDesired && !inFlightPromise && !needsForceReenable && state.tapState === 'active' && state.tapActive &&
        isTargetCurrent(activeTargetRef, activeTargetFingerprint)
      ) { return { ok: true, active: true, tapEnabledOnHost: true }; }
      if (wasDesired && inFlightPromise) {
        await inFlightPromise;
      } else {
        resetBackoff();
        await kickLoop();
      }
      return { ok: true, active: Boolean(state.tapDesiredActive), tapEnabledOnHost: Boolean(state.tapActive) };
    } finally {
      if (skipWatchCid) {
        const left = (skipWatchCounts.get(skipWatchCid) || 0) - 1;
        if (left <= 0) skipWatchCounts.delete(skipWatchCid);
        else skipWatchCounts.set(skipWatchCid, left);
      }
    }
  }
  function tick() {
    if (!isAlive() || !state.tapDesiredActive || inFlightPromise) return Promise.resolve(false);
    const hosts = getConfirmedHosts();
    if (hosts.length === 0) {
      if (state.tapState !== 'waitingForHost' || state.tapActive || state.activeTapTargetId) transitionWaitingForHost();
      return Promise.resolve(false);
    }
    if (state.tapState === 'active' && state.tapActive && !needsForceReenable) {
      const valid = isTargetCurrent(activeTargetRef, activeTargetFingerprint, hosts);
      if (valid && now() < state.tapLeaseUntil) return Promise.resolve(false);
      if (!valid) {
        clearActiveTarget();
        needsForceReenable = true;
        pendingStatusBroadcast = true;
      }
      return kickLoop().then(() => true);
    }
    if (state.tapState === 'retryWait' && !needsForceReenable && now() < state.tapRetryNextAt) return Promise.resolve(false);
    pendingStatusBroadcast = true;
    return kickLoop().then(() => true);
  }
  function noteTapActivity(entry) {
    if (!isAlive() || !state.tapDesiredActive || state.tapState !== 'active' || !state.tapActive) return false;
    if (!entry || entry !== activeTargetRef || entry.id !== state.activeTapTargetId) return false;
    if (!entry.hostConfirmed || getTargetFingerprint(entry) !== activeTargetFingerprint) return false;
    state.tapLeaseUntil = Math.max(state.tapLeaseUntil, now() + leaseMs);
    return true;
  }
  function onHostTargetInjected(entry) {
    if (!isCurrentBridge()) return null;
    if (entry && typeof entry === 'object') injectEpochs.set(entry, (injectEpochs.get(entry) || 0) + 1);
    syncHostAttachment(getConfirmedHosts().length, state.tapActive);
    if (state.shuttingDown || !state.tapDesiredActive || !entry?.hostConfirmed || entry.type !== 'page') return null;
    const isActiveTarget = matchesActiveTarget(entry);
    const needsTarget = !state.activeTapTargetId || !state.tapActive || state.tapState === 'waitingForHost' || state.tapState === 'retryWait';
    if (!isActiveTarget && !needsTarget) return null;
    targetGeneration += 1;
    if (isActiveTarget) clearActiveTarget();
    resetBackoff();
    needsForceReenable = true;
    pendingStatusBroadcast = true;
    return kickLoop().then(() => true);
  }
  function onHostTargetClosed(closedEntry) {
    if (!isCurrentBridge()) return null;
    if (closedEntry) touchedEnableTargets.delete(closedEntry);
    const closedIsActive = matchesActiveTarget(closedEntry);
    if (closedIsActive) {
      targetGeneration += 1;
      clearActiveTarget();
    }
    const attached = syncHostAttachment(getConfirmedHosts().filter((h) => h !== closedEntry).length, state.tapActive);
    if (state.shuttingDown || !state.tapDesiredActive || (!closedIsActive && state.activeTapTargetId)) return null;
    resetBackoff();
    if (!attached) {
      if (!inFlightPromise) state.tapState = 'waitingForHost';
      else loopQueued = true;
      return null;
    }
    needsForceReenable = true;
    pendingStatusBroadcast = true;
    return kickLoop().then(() => true);
  }
  function notifyWatchFailure(target, errorCode = '') {
    if (!isAlive() || !state.tapDesiredActive) return null;
    const code = String(errorCode || '');
    if (code === 'invalid_cascade_id' || code === 'max_streams_reached') return null;
    if (!target || !state.activeTapTargetId || matchesActiveTarget(target)) {
      targetGeneration += 1;
      clearActiveTarget();
    }
    resetBackoff();
    needsForceReenable = true;
    pendingStatusBroadcast = true;
    return kickLoop().then(() => true);
  }
  const getStatus = () => ({
    state: state.tapState, tapDesiredActive: state.tapDesiredActive, tapActive: state.tapActive,
    activeTapTargetId: state.activeTapTargetId, tapLeaseUntil: state.tapLeaseUntil, tapRetryNextAt: state.tapRetryNextAt,
    tapRetryBackoffMs: state.tapRetryBackoffMs, desiredGeneration, targetGeneration, inFlight: Boolean(inFlightPromise),
  });
  const dispose = () => {
    isDisposed = true;
    loopQueued = false;
    needsDisableSweep = false;
    needsForceReenable = false;
    pendingStatusBroadcast = false;
    skipWatchCounts.clear();
    touchedEnableTargets.clear();
  };
  return { setDesiredActive, tick, noteTapActivity, onHostTargetInjected, onHostTargetClosed, notifyWatchFailure, getStatus, dispose };
}
