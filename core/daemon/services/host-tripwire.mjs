/**
 * Host-Drift Tripwire & One-Switch Pause/Safe-Mode Persistence (`core/daemon/services/host-tripwire.mjs`).
 *
 * Persists `paused` and `safeMode` state in `daemon-options.json` (preserving `autoRelaunch`
 * and all existing keys) so AGY Studio can be paused/resumed cleanly without uninstalling,
 * and automatically drops into read-only safe mode if two consecutive contract probes on a
 * newer unverified Antigravity Desktop build fail a critical DOM, React-Fiber, or SQLite check.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DAEMON_OPTIONS_FILE, REPO_ROOT, readJsonOrFallback, writeJsonAtomic } from '../env.mjs';
import { getAntigravityAppFingerprint } from '../../install/app-fingerprint.mjs';
import { VERIFIED_HOST_BASELINES, isHostVersionAboveBaseline } from '../../../studio/host/contracts.mjs';
import { getDefaultAutomationBroker } from './automation/index.mjs';

const DEFAULT_CONFIRM_DELAY_MS = 20_000;
const DEFAULT_POLL_INTERVAL_MS = 60_000;
const defaultFailureTracker = new Map();

let cachedProbeMod = null;

async function loadProbeMod() {
  if (!cachedProbeMod) {
    cachedProbeMod = await import(pathToFileURL(path.join(REPO_ROOT, 'studio', 'probe-host.mjs')).href);
  }
  return cachedProbeMod;
}

export function resetHostDriftTripwireState() {
  defaultFailureTracker.clear();
}

function clearPendingFailuresForOptions(failureTracker, optionsFile) {
  const prefix = `${optionsFile}|`;
  for (const key of failureTracker.keys()) {
    if (key.startsWith(prefix)) failureTracker.delete(key);
  }
}

function readOptionsObj(optionsFile) {
  const raw = readJsonOrFallback(optionsFile, null);
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
}

function writeOptionsObj(optionsFile, next) {
  fs.mkdirSync(path.dirname(optionsFile), { recursive: true });
  writeJsonAtomic(optionsFile, next);
}

export function readDaemonControlState(optionsFile = DAEMON_OPTIONS_FILE) {
  const d = readOptionsObj(optionsFile);
  return {
    paused: d.paused === true,
    safeMode: d.safeMode && typeof d.safeMode === 'object' && d.safeMode.active === true ? d.safeMode : null,
    lastVerifiedHostCheck:
      d.lastVerifiedHostCheck && typeof d.lastVerifiedHostCheck === 'object' ? d.lastVerifiedHostCheck : null,
  };
}

export function setPausedState(
  paused,
  { optionsFile = DAEMON_OPTIONS_FILE, clearSafeMode = !paused, overrideHostVersion = '', now = Date.now() } = {}
) {
  const next = readOptionsObj(optionsFile);
  next.paused = Boolean(paused);
  if (clearSafeMode) {
    next.safeMode = null;
  }
  const ov = String(overrideHostVersion || '').trim();
  if (!next.paused && ov && ov !== 'unknown') {
    next.lastVerifiedHostCheck = {
      hostVersion: ov,
      status: 'user_override',
      checkedAt: now,
    };
  }
  next.updatedAt = now;
  writeOptionsObj(optionsFile, next);
  return {
    ok: true,
    paused: next.paused,
    safeMode: next.safeMode && typeof next.safeMode === 'object' ? next.safeMode : null,
    lastVerifiedHostCheck: next.lastVerifiedHostCheck || null,
    path: optionsFile,
  };
}

export function setSafeModeState(safeMode, { optionsFile = DAEMON_OPTIONS_FILE, now = Date.now() } = {}) {
  const next = readOptionsObj(optionsFile);
  if (safeMode === true || (safeMode && typeof safeMode === 'object')) {
    const sm = typeof safeMode === 'object' ? safeMode : {};
    next.safeMode = {
      active: true,
      reason: String(sm.reason || 'host_contract_drift'),
      hostVersion: String(sm.hostVersion || 'unknown'),
      baselineVersion: String(sm.baselineVersion || VERIFIED_HOST_BASELINES.latestVerifiedVersion),
      failedContracts: Array.isArray(sm.failedContracts) ? sm.failedContracts.map(String) : [],
      triggeredAt: Number(sm.triggeredAt) > 0 ? Number(sm.triggeredAt) : now,
    };
  } else {
    next.safeMode = null;
  }
  next.updatedAt = now;
  writeOptionsObj(optionsFile, next);
  if (next.safeMode?.active) {
    try {
      const broker = getDefaultAutomationBroker();
      if (broker && typeof broker.stopAll === 'function') {
        void Promise.resolve(broker.stopAll('safe_mode')).catch(() => {});
      }
    } catch {}
  }
  return { ok: true, safeMode: next.safeMode, path: optionsFile };
}

async function defaultDetectFingerprint() {
  try {
    return getAntigravityAppFingerprint();
  } catch {
    return { version: 'unknown', sig: 'unknown' };
  }
}

async function defaultDetectHostVersion() {
  const fp = await defaultDetectFingerprint();
  return fp?.version || 'unknown';
}

async function defaultProbeHost() {
  const mod = await loadProbeMod();
  return mod.runHostContractProbe({ timeoutMs: 4000 });
}

/**
 * Checks whether the installed Antigravity version exceeds `latestVerified`.
 * Clears stale drift safe mode once a release catches up to the host version, and
 * requires 2 consecutive authoritative failing probes (`confirmDelayMs` apart)
 * before engaging read-only safe mode so slow cold-starts never false-trigger.
 */
export async function runHostDriftTripwire({
  detectHostVersionFn = defaultDetectHostVersion,
  probeFn = defaultProbeHost,
  optionsFile = DAEMON_OPTIONS_FILE,
  baselineVersion = VERIFIED_HOST_BASELINES.latestVerifiedVersion,
  confirmDelayMs = DEFAULT_CONFIRM_DELAY_MS,
  failureTracker = defaultFailureTracker,
  now = Date.now(),
} = {}) {
  const hostVersion = String((await detectHostVersionFn()) || 'unknown');
  const ctrl = readDaemonControlState(optionsFile);

  if (!isHostVersionAboveBaseline(hostVersion, baselineVersion)) {
    clearPendingFailuresForOptions(failureTracker, optionsFile);
    if (ctrl.safeMode?.active && ctrl.safeMode?.reason === 'host_contract_drift') {
      setSafeModeState(null, { optionsFile, now });
      return { ok: true, action: 'cleared_within_baseline', hostVersion, baselineVersion };
    }
    return { ok: true, action: 'within_baseline', hostVersion, baselineVersion };
  }

  if (ctrl.safeMode?.active && ctrl.safeMode.hostVersion === hostVersion) {
    return { ok: true, action: 'safe_mode_already_active', hostVersion, safeMode: ctrl.safeMode };
  }
  if (
    ctrl.lastVerifiedHostCheck?.hostVersion === hostVersion &&
    ctrl.lastVerifiedHostCheck?.status &&
    ctrl.lastVerifiedHostCheck.status !== 'broken'
  ) {
    clearPendingFailuresForOptions(failureTracker, optionsFile);
    return { ok: true, action: 'already_verified', hostVersion, status: ctrl.lastVerifiedHostCheck.status };
  }

  let probe = null;
  try {
    probe = await probeFn();
  } catch (err) {
    return { ok: true, action: 'probe_error_deferred', hostVersion, error: String(err?.message || err) };
  }

  const effectiveVersion =
    probe?.hostVersion && probe.hostVersion !== 'unknown' ? String(probe.hostVersion) : hostVersion;
  const authoritativeFailure =
    probe?.ok === false && (probe.cdpStatus === 'connected' || probe.summary?.sqliteStatus === 'fail');

  if (authoritativeFailure) {
    const failedContracts = (Array.isArray(probe.results) ? probe.results : [])
      .filter((r) => r.status === 'fail' || r.status === 'invalid_spec')
      .map((r) => r.id);
    const trackKey = `${optionsFile}|${effectiveVersion}`;
    const prev = failureTracker.get(trackKey);
    if (!prev || now - prev.firstSeenAt < confirmDelayMs) {
      const nextRec = prev
        ? { hostVersion: effectiveVersion, firstSeenAt: prev.firstSeenAt, attempts: prev.attempts + 1 }
        : { hostVersion: effectiveVersion, firstSeenAt: now, attempts: 1 };
      failureTracker.set(trackKey, nextRec);
      return {
        ok: true,
        action: 'failure_pending_confirm',
        hostVersion: effectiveVersion,
        baselineVersion,
        failedContracts,
        attempts: nextRec.attempts,
      };
    }
    failureTracker.delete(trackKey);
    const safeMode = {
      active: true,
      reason: 'host_contract_drift',
      hostVersion: effectiveVersion,
      baselineVersion,
      failedContracts,
      triggeredAt: now,
    };
    setSafeModeState(safeMode, { optionsFile, now });
    return { ok: false, action: 'safe_mode_engaged', hostVersion: effectiveVersion, baselineVersion, failedContracts };
  }

  if (probe?.ok === true && (probe.cdpStatus === 'connected' || probe.summary?.sqliteStatus === 'pass')) {
    clearPendingFailuresForOptions(failureTracker, optionsFile);
    const next = readOptionsObj(optionsFile);
    next.lastVerifiedHostCheck = {
      hostVersion: effectiveVersion,
      status: probe.status || 'verified',
      checkedAt: now,
    };
    next.updatedAt = now;
    writeOptionsObj(optionsFile, next);
    return {
      ok: true,
      action: 'verified_newer_host',
      hostVersion: effectiveVersion,
      status: next.lastVerifiedHostCheck.status,
    };
  }

  return { ok: true, action: 'deferred_host_offline', hostVersion: effectiveVersion };
}

/**
 * Sync-loop monitor for long-lived daemons: polls host app fingerprint at most once
 * per `pollIntervalMs`, immediately re-checks on fingerprint change (in-place app update),
 * retries deferred offline checks on next CDP attach, and confirms failures after `confirmDelayMs`.
 */
export function createHostDriftMonitor({
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  confirmDelayMs = DEFAULT_CONFIRM_DELAY_MS,
  detectFingerprintFn = defaultDetectFingerprint,
  runTripwireFn = runHostDriftTripwire,
  optionsFile = DAEMON_OPTIONS_FILE,
  nowFn = () => Date.now(),
} = {}) {
  let inFlight = false;
  let lastPollAt = 0;
  let lastSig = '';
  let needsRetry = true;
  let retryAfterAt = 0;

  async function tick({ cdpReachable = false } = {}) {
    if (inFlight) return { ok: true, skipped: true, reason: 'in_flight' };
    const now = Number(nowFn()) || Date.now();
    let sigChanged = false;

    if (lastPollAt === 0 || now - lastPollAt >= pollIntervalMs) {
      lastPollAt = now;
      try {
        const fp = await detectFingerprintFn();
        const sig = String(fp?.sig || fp?.version || '');
        if (sig && sig !== lastSig) {
          sigChanged = true;
          lastSig = sig;
        }
      } catch {}
    }

    const dueRetry = needsRetry && cdpReachable && now >= retryAfterAt;
    if (!sigChanged && !dueRetry) {
      return { ok: true, skipped: true, reason: 'idle' };
    }

    inFlight = true;
    try {
      const res = await runTripwireFn({ optionsFile, confirmDelayMs, now });
      const action = res?.action || '';
      if (action === 'failure_pending_confirm') {
        needsRetry = true;
        retryAfterAt = now + confirmDelayMs;
      } else if (action === 'deferred_host_offline' || action === 'probe_error_deferred') {
        needsRetry = true;
        retryAfterAt = cdpReachable ? now + pollIntervalMs : now;
      } else {
        needsRetry = false;
        retryAfterAt = 0;
      }
      return res;
    } finally {
      inFlight = false;
    }
  }

  return { tick };
}
