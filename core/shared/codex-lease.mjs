import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultIsPidAlive } from './codex-process.mjs';

function normalizeRoot(root, platform = process.platform) {
  if (typeof root !== 'string' || !root) throw new TypeError('Missing worktree root');
  const windows = platform === 'win32' || /^[a-z]:[\\/]/i.test(root);
  const key = windows ? root.replaceAll('\\', '/').toLowerCase() : root;
  if (windows && /^[a-z]:\/+$/i.test(key)) return key.slice(0, 3);
  return key.replace(/\/+$/, '') || '/';
}

export function resolveWorktreeLeasePath(worktreeRoot, opts = {}) {
  const key = normalizeRoot(worktreeRoot, opts.platform);
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 24);
  const state = opts.stateDir || path.join(opts.homeDir || os.homedir(), '.gemini', 'antigravity', 'anti-claude');
  return path.join(opts.locksDir || path.join(state, 'codex-leases'), `${hash}.lease.json`);
}

// Keep the exact bytes used for the decision, including incomplete JSON.
function snapshot(leasePath, fsImpl) {
  let raw;
  try {
    raw = fsImpl.readFileSync(leasePath);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  let holder = null;
  try {
    const parsed = JSON.parse(raw.toString('utf8'));
    if (parsed?.leaseId && Number.isInteger(parsed.pid)) holder = parsed;
  } catch { /* A writer may still be filling the exclusive file. */ }
  return { raw, holder };
}

function pastWriteGrace(leasePath, fsImpl) {
  try {
    return Date.now() - fsImpl.statSync(leasePath).mtimeMs > 250;
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    throw error;
  }
}

function isStale(leasePath, holder, pid, opts) {
  if (!holder) return pastWriteGrace(leasePath, opts.fsImpl || fs);
  const acquired = typeof holder.acquiredAt === 'number' ? holder.acquiredAt : Date.parse(holder.acquiredAt);
  if (Date.now() - acquired > (opts.staleMaxAgeMs ?? 6 * 3600_000)) return true;
  const isPidAlive = opts.isPidAlive || defaultIsPidAlive;
  return holder.pid !== pid && !isPidAlive(holder.pid);
}

// Serialize the comparison and unlink across both owners and stale cleaners.
// Creation still competes solely through wx, including after a successful reap.
function removeObserved(leasePath, observed, fsImpl) {
  const generation = createHash('sha256').update(observed.raw).digest('hex').slice(0, 24);
  const guard = `${leasePath}.${generation}.removing`;
  try {
    fsImpl.mkdirSync(guard, { mode: 0o700 });
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  }
  try {
    const current = snapshot(leasePath, fsImpl);
    if (!current || !current.raw.equals(observed.raw)) return false;
    // Two newly created, partially written files can have identical bytes.
    if (!current.holder && !pastWriteGrace(leasePath, fsImpl)) return false;
    fsImpl.unlinkSync(leasePath);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  } finally {
    fsImpl.rmdirSync(guard);
  }
}

export function inspectWorktreeLease(worktreeRoot, opts = {}) {
  const leasePath = resolveWorktreeLeasePath(worktreeRoot, opts);
  const observed = snapshot(leasePath, opts.fsImpl || fs);
  const holder = observed?.holder ?? null;
  const stale = !!observed && isStale(leasePath, holder, opts.pid ?? process.pid, opts);
  return { active: !!observed && !stale, stale, holder, leasePath };
}

export function acquireWorktreeLease(worktreeRoot, meta = {}, opts = {}) {
  const fsImpl = opts.fsImpl || fs;
  const leasePath = resolveWorktreeLeasePath(worktreeRoot, opts);
  const { jobId = null, instanceId = null, pid = process.pid, mode = 'exec' } = meta;
  const leaseId = randomUUID();
  const record = {
    schema: 1, leaseId, worktreeRoot, normalizedKey: normalizeRoot(worktreeRoot, opts.platform),
    jobId, instanceId, pid, mode, acquiredAt: Date.now(),
  };
  fsImpl.mkdirSync(path.dirname(leasePath), { recursive: true, mode: 0o700 });
  for (let attempt = 0; ; attempt++) {
    try {
      fsImpl.writeFileSync(leasePath, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
      const release = () => releaseWorktreeLease(worktreeRoot, { leaseId }, opts);
      return { ok: true, leaseId, leasePath, record, release };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const observed = snapshot(leasePath, fsImpl);
    const holder = observed?.holder ?? null;
    if (attempt || (observed && !isStale(leasePath, holder, pid, opts))) {
      return { ok: false, code: 'worktree_busy', holder, leasePath };
    }
    if (observed) removeObserved(leasePath, observed, fsImpl);
  }
}

export function releaseWorktreeLease(worktreeRoot, match = {}, opts = {}) {
  const fsImpl = opts.fsImpl || fs;
  const leasePath = resolveWorktreeLeasePath(worktreeRoot, opts);
  const observed = snapshot(leasePath, fsImpl);
  const holder = observed?.holder;
  const matches = holder && (match.leaseId !== undefined
    ? holder.leaseId === match.leaseId
    : match.jobId != null && holder.jobId === match.jobId && holder.pid === match.pid);
  return { released: !!matches && removeObserved(leasePath, observed, fsImpl), leasePath };
}
