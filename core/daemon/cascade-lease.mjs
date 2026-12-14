/**
 * Persisted Per-Cascade Single-Writer Lease, Monotonic Fence Token & Post-Write Cooldown Registry.
 *
 * Serializes desktop/remote conversation writes, background Auto-Compact runner dispatches,
 * and mission waves across daemon restarts while recovering dead-PID leases fail-closed.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { STATE_DIR, readJsonOrFallback, writeAtomicUtf8 } from './env.mjs';
import { getSafeCid } from '../shared/cid.mjs';

export const DEFAULT_RECENT_WRITE_COOLDOWN_MS = 3000;
export const DEFAULT_LOCK_STALE_MS = 30_000;

const MAX_RECENT_ENTRIES = 128;
const LEASE_DIR_NAME = 'cascade-leases';
const SYNTHETIC_CLOCK_MAX_MS = 1_000_000_000_000;

const activeWriters = new Map();
const recentWrites = new Map();
const inMemFenceMap = new Map();

let hermeticTestStateDir = '';
let hermeticExitHookRegistered = false;

function getHermeticTestStateDir() {
  if (!hermeticTestStateDir) {
    hermeticTestStateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cascade-leases-'));
    if (!hermeticExitHookRegistered) {
      hermeticExitHookRegistered = true;
      process.once('exit', () => {
        if (hermeticTestStateDir) {
          try {
            fs.rmSync(hermeticTestStateDir, { recursive: true, force: true });
          } catch {}
        }
      });
    }
  }
  return hermeticTestStateDir;
}

function resolveStateDir(opts = {}) {
  if (typeof opts?.stateDir === 'string' && opts.stateDir.trim()) {
    return path.resolve(opts.stateDir.trim());
  }
  if (typeof process.env.ANTI_CLAUDE_STATE_DIR === 'string' && process.env.ANTI_CLAUDE_STATE_DIR.trim()) {
    return path.resolve(process.env.ANTI_CLAUDE_STATE_DIR.trim());
  }
  if (process.env.NODE_TEST_CONTEXT) {
    return getHermeticTestStateDir();
  }
  return STATE_DIR;
}

function resolveNow(nowOpt) {
  if (typeof nowOpt === 'function') {
    const val = Number(nowOpt());
    return Number.isFinite(val) && val > 0 ? val : Date.now();
  }
  const n = Number(nowOpt);
  return Number.isFinite(n) && n > 0 ? n : Date.now();
}

function makeScopeKey(cid, opts = {}) {
  return `${resolveStateDir(opts)}::${cid}`;
}

function getLeaseFilePath(cid, opts = {}) {
  const safe = getSafeCid(cid);
  if (!safe) return '';
  return path.join(resolveStateDir(opts), LEASE_DIR_NAME, `${path.basename(safe)}.json`);
}

function readPersistedLease(cid, opts = {}) {
  if (opts?.persist === false) return null;
  const filePath = getLeaseFilePath(cid, opts);
  if (!filePath) return null;
  const parsed = readJsonOrFallback(filePath, null);
  if (!parsed || typeof parsed !== 'object' || parsed.schema !== 1) return null;
  return parsed;
}

function writePersistedLease(cid, record, opts = {}) {
  if (opts?.persist === false) return;
  const filePath = getLeaseFilePath(cid, opts);
  if (!filePath) return;
  writeAtomicUtf8(filePath, `${JSON.stringify(record, null, 2)}\n`);
}

export function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function isLeaseTimeLive(active, queryNow, inMemWallExpiresAt = 0) {
  const acquiredAt = Number(active?.acquiredAt || 0);
  const expiresAt = Number(active?.expiresAt || 0);
  if (!(expiresAt > 0)) return false;
  if (acquiredAt > 0 && acquiredAt < SYNTHETIC_CLOCK_MAX_MS && queryNow >= SYNTHETIC_CLOCK_MAX_MS) {
    if (inMemWallExpiresAt > 0) return queryNow < inMemWallExpiresAt;
  }
  return queryNow < expiresAt;
}

function isActiveRecordLive(active, queryNow, isPidAliveFn, inMemWallExpiresAt = 0) {
  if (!active || typeof active !== 'object') return false;
  if (!isLeaseTimeLive(active, queryNow, inMemWallExpiresAt)) return false;
  return Boolean(isPidAliveFn(active.pid));
}

export function isCascadeWriteActive(cascadeId, nowOrOpts = Date.now(), maybeOpts = {}) {
  const cid = getSafeCid(cascadeId);
  if (!cid) return false;
  const opts =
    nowOrOpts && typeof nowOrOpts === 'object'
      ? nowOrOpts
      : maybeOpts && typeof maybeOpts === 'object'
        ? maybeOpts
        : {};
  const now =
    typeof nowOrOpts === 'number' && Number.isFinite(nowOrOpts)
      ? nowOrOpts
      : resolveNow(opts.now);
  const isPidAlive = typeof opts.isPidAlive === 'function' ? opts.isPidAlive : defaultIsPidAlive;
  const key = makeScopeKey(cid, opts);

  const entry = activeWriters.get(key);
  if (entry) {
    if (isActiveRecordLive(entry, now, isPidAlive, entry.wallExpiresAt)) {
      return true;
    }
    activeWriters.delete(key);
  }

  const persisted = readPersistedLease(cid, opts);
  if (persisted?.active && isActiveRecordLive(persisted.active, now, isPidAlive, 0)) {
    return true;
  }
  return false;
}

export function isCascadeWriteRecent(
  cascadeId,
  { cooldownMs = DEFAULT_RECENT_WRITE_COOLDOWN_MS, now = Date.now(), stateDir } = {}
) {
  const cid = getSafeCid(cascadeId);
  if (!cid) return false;
  const key = makeScopeKey(cid, stateDir ? { stateDir } : {});
  const entry = recentWrites.get(key);
  if (!entry) return false;
  const queryNow = resolveNow(now);
  const baseTs =
    entry.ts > 0 && entry.ts < SYNTHETIC_CLOCK_MAX_MS && queryNow >= SYNTHETIC_CLOCK_MAX_MS
      ? entry.wallTs
      : entry.ts;
  if (queryNow - baseTs < cooldownMs) return true;
  recentWrites.delete(key);
  return false;
}

export function isCascadeWriteActiveOrRecent(
  cascadeId,
  { cooldownMs = DEFAULT_RECENT_WRITE_COOLDOWN_MS, now = Date.now(), ...rest } = {}
) {
  const cid = getSafeCid(cascadeId);
  if (!cid) return false;
  const queryNow = resolveNow(now);
  return (
    isCascadeWriteActive(cid, queryNow, rest) ||
    isCascadeWriteRecent(cid, { cooldownMs, now: queryNow, ...rest })
  );
}

export function markCascadeWritten(cascadeId, nowOrOpts = Date.now(), maybeOpts = {}) {
  const cid = getSafeCid(cascadeId);
  if (!cid) return;
  const opts =
    nowOrOpts && typeof nowOrOpts === 'object'
      ? nowOrOpts
      : maybeOpts && typeof maybeOpts === 'object'
        ? maybeOpts
        : {};
  const ts =
    typeof nowOrOpts === 'number' && Number.isFinite(nowOrOpts)
      ? nowOrOpts
      : resolveNow(opts.now);
  const key = makeScopeKey(cid, opts);
  recentWrites.delete(key);
  recentWrites.set(key, { ts, wallTs: Date.now() });
  while (recentWrites.size > MAX_RECENT_ENTRIES) {
    const oldest = recentWrites.keys().next().value;
    if (oldest === undefined) break;
    recentWrites.delete(oldest);
  }
}

export function acquireCascadeLease(cascadeId, owner, opts = {}) {
  const cid = getSafeCid(cascadeId);
  if (!cid) {
    throw Object.assign(new Error('invalid_lock_args'), { code: 'invalid_lock_args' });
  }
  const now = resolveNow(opts?.now);
  const staleMs = Number(opts?.staleMs) > 0 ? Number(opts.staleMs) : DEFAULT_LOCK_STALE_MS;
  const isPidAlive = typeof opts?.isPidAlive === 'function' ? opts.isPidAlive : defaultIsPidAlive;
  const key = makeScopeKey(cid, opts);

  let hadInMemStale = false;
  const inMem = activeWriters.get(key);
  if (inMem) {
    if (isActiveRecordLive(inMem, now, isPidAlive, inMem.wallExpiresAt)) {
      throw Object.assign(new Error('cascade_write_busy'), {
        code: 'cascade_write_busy',
        holder: inMem.owner || '',
        fenceToken: inMem.fenceToken || 0,
      });
    }
    activeWriters.delete(key);
    hadInMemStale = true;
  }

  const persisted = readPersistedLease(cid, opts);
  if (persisted?.active) {
    if (isActiveRecordLive(persisted.active, now, isPidAlive, 0)) {
      throw Object.assign(new Error('cascade_write_busy'), {
        code: 'cascade_write_busy',
        holder: persisted.active.owner || '',
        fenceToken: persisted.active.fenceToken || 0,
      });
    }
  }

  const hadStaleActive = Boolean(persisted?.active) || hadInMemStale;
  const inMemLastFence = Number(inMemFenceMap.get(key) || 0);
  const persistedLastFence = Number(persisted?.lastFenceToken || 0);
  const fenceToken = Math.max(0, persistedLastFence, inMemLastFence) + 1;
  const acquiredAt = now;
  const expiresAt = now + staleMs;
  const pid = Number.isInteger(opts?.pid) && opts.pid > 0 ? opts.pid : process.pid;
  const activeObj = {
    owner: String(owner || 'write'),
    pid,
    acquiredAt,
    expiresAt,
    fenceToken,
  };
  const record = {
    schema: 1,
    cid,
    lastFenceToken: fenceToken,
    active: activeObj,
    lastReleasedAt: Number(persisted?.lastReleasedAt || 0),
  };

  writePersistedLease(cid, record, opts);
  inMemFenceMap.set(key, fenceToken);
  activeWriters.set(key, {
    ...activeObj,
    wallExpiresAt: Date.now() + staleMs,
  });

  return {
    ok: true,
    cid,
    fenceToken,
    recoveredStale: hadStaleActive,
    lease: activeObj,
  };
}

export function releaseCascadeLease(cascadeId, fenceToken, opts = {}) {
  const cid = getSafeCid(cascadeId);
  if (!cid || !Number.isInteger(fenceToken) || fenceToken <= 0) return false;
  const now = resolveNow(opts?.now);
  const key = makeScopeKey(cid, opts);
  let released = false;

  const inMem = activeWriters.get(key);
  if (inMem && inMem.fenceToken === fenceToken) {
    activeWriters.delete(key);
    released = true;
  }

  const persisted = readPersistedLease(cid, opts);
  if (persisted && persisted.active?.fenceToken === fenceToken) {
    writePersistedLease(
      cid,
      {
        ...persisted,
        schema: 1,
        cid,
        lastFenceToken: Math.max(fenceToken, Number(persisted.lastFenceToken || 0)),
        active: null,
        lastReleasedAt: now,
      },
      opts
    );
    released = true;
  }

  return released;
}

export function validateCascadeFence(cascadeId, fenceToken, opts = {}) {
  const cid = getSafeCid(cascadeId);
  if (!cid || !Number.isInteger(fenceToken) || fenceToken <= 0) return false;
  if (opts?.persist === false) {
    const key = makeScopeKey(cid, opts);
    if (Number(inMemFenceMap.get(key) || 0) !== fenceToken) return false;
    const inMem = activeWriters.get(key);
    return !inMem || inMem.fenceToken === fenceToken;
  }
  const persisted = readPersistedLease(cid, opts);
  if (!persisted || typeof persisted !== 'object') return false;
  if (Number(persisted.lastFenceToken) !== fenceToken) return false;
  return persisted.active === null || persisted.active?.fenceToken === fenceToken;
}

export async function withCascadeWriteLock(cascadeId, owner, fn, opts = {}) {
  const cid = getSafeCid(cascadeId);
  if (!cid || typeof fn !== 'function') {
    throw Object.assign(new Error('invalid_lock_args'), { code: 'invalid_lock_args' });
  }
  const { fenceToken, recoveredStale, lease } = acquireCascadeLease(cid, owner, opts);
  try {
    const res = await fn({ fenceToken, recoveredStale, lease });
    if (opts?.markCooldownOnSuccess) {
      markCascadeWritten(cid, resolveNow(opts?.now), opts);
    }
    return res;
  } finally {
    releaseCascadeLease(cid, fenceToken, opts);
  }
}

export function resetCascadeWriteLocksForTest({ memoryOnly = false } = {}) {
  activeWriters.clear();
  recentWrites.clear();
  if (!memoryOnly) {
    inMemFenceMap.clear();
    if (hermeticTestStateDir) {
      try {
        fs.rmSync(path.join(hermeticTestStateDir, LEASE_DIR_NAME), { recursive: true, force: true });
      } catch {}
    }
  }
}
