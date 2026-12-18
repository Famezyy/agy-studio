import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function readJsonFile(filePath, fallback, fsImpl = fs, stripBom = false) {
  try {
    const text = fsImpl.readFileSync(filePath, 'utf8');
    return JSON.parse(stripBom ? text.replace(/^\uFEFF/, '') : text);
  } catch { return fallback; }
}

export function readJsonSafe(filePath, fallback = null, fsImpl = fs) {
  return filePath ? readJsonFile(filePath, fallback, fsImpl) : fallback;
}

// Object records only. A partial or malformed row must not discard the rest of a journal.
export function parseJsonRecord(line) {
  try {
    const row = JSON.parse(line);
    return row && typeof row === 'object' && !Array.isArray(row) ? row : null;
  } catch { return null; }
}

export function* jsonlRecords(text, { trim = false } = {}) {
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const row = parseJsonRecord(trim ? line.trim() : line);
    if (row) yield row;
  }
}

export function readJsonl(filePath, fsImpl = fs) {
  try {
    if (filePath && fsImpl.existsSync(filePath)) return [...jsonlRecords(fsImpl.readFileSync(filePath, 'utf8'))];
  } catch {}
  return [];
}

const RETRY_SLEEP_BUF =
  typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;

export function renameWithWinRetry(
  src,
  dst,
  { platform = process.platform, maxAttempts = 6, backoffMs = 20, backoffFactor = 1.5, renameFn = fs.renameSync, sleepFn = null } = {}
) {
  if (platform !== 'win32') {
    renameFn(src, dst);
    return;
  }
  const attempts = Math.max(1, Number(maxAttempts) || 1);
  for (let i = 0; i < attempts; i += 1) {
    try {
      renameFn(src, dst);
      return;
    } catch (err) {
      const code = err?.code;
      const retryable = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
      if (!retryable || i === attempts - 1) throw err;
      const delayMs = Math.min(200, Math.round(backoffMs * Math.pow(backoffFactor, i)));
      if (typeof sleepFn === 'function') {
        sleepFn(delayMs);
      } else if (RETRY_SLEEP_BUF) {
        try { Atomics.wait(RETRY_SLEEP_BUF, 0, 0, delayMs); } catch {}
      }
    }
  }
}

// The daemon resolves symlinks before calling this primitive. Secret files and
// hook state instead replace the directory entry and require exclusive creation.
export function writeAtomicUtf8(filePath, text, {
  mode, fsImpl = fs, platform = process.platform, dirMode, preserveMode = false, enforceMode = false,
  rename = renameWithWinRetry,
} = {}) {
  const mkdirOpts = dirMode === undefined ? { recursive: true } : { recursive: true, mode: dirMode };
  fsImpl.mkdirSync(path.dirname(filePath), mkdirOpts);
  if (preserveMode) {
    try {
      const st = fsImpl.statSync(filePath, { throwIfNoEntry: false });
      if (st?.isFile()) mode = st.mode & 0o777;
    } catch {}
  }
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const options = Buffer.isBuffer(text) ? {} : { encoding: 'utf8' };
  if (!preserveMode) options.flag = 'wx';
  if (mode !== undefined) options.mode = mode;
  try {
    fsImpl.writeFileSync(tmp, text, options);
    if (mode !== undefined && (preserveMode || (enforceMode && platform !== 'win32'))) {
      try { fsImpl.chmodSync?.(tmp, mode); } catch {}
    }
    rename(tmp, filePath, { platform, renameFn: (src, dst) => fsImpl.renameSync(src, dst) });
  } catch (err) {
    try { fsImpl.rmSync?.(tmp, { force: true }); } catch {}
    throw err;
  }
}

export function writeJsonAtomic(filePath, obj, opts) {
  writeAtomicUtf8(filePath, `${JSON.stringify(obj, null, 2)}\n`, opts);
}

function sleepAsync(ms) {
  const delay = Math.max(0, Number(ms) || 0);
  return new Promise((resolve) => setTimeout(resolve, delay));
}

function normalizeWinRetryOpts(opts = {}) {
  const budget = opts?.retryBudget;
  const budgetObj = budget && typeof budget === 'object' ? budget : null;
  const budgetNum = typeof budget === 'number' && Number.isFinite(budget) && budget > 0 ? Math.floor(budget) : null;
  const rawFactor = Number(opts.backoffFactor ?? budgetObj?.backoffFactor);
  return {
    platform: opts.platform ?? process.platform,
    maxAttempts: Math.max(1, Number(opts.maxAttempts ?? budgetObj?.maxAttempts ?? budgetNum ?? 6) || 1),
    backoffMs: Math.max(0, Number(opts.backoffMs ?? budgetObj?.backoffMs ?? 20) || 0),
    maxDelayMs: Math.max(1, Number(opts.maxDelayMs ?? budgetObj?.maxDelayMs ?? 200) || 200),
    backoffFactor: Number.isFinite(rawFactor) && rawFactor > 0 ? rawFactor : 1.5,
    renameFn: typeof opts.renameFn === 'function' ? opts.renameFn : fs.promises.rename,
    sleepFn: typeof opts.sleepFn === 'function' ? opts.sleepFn : sleepAsync,
  };
}

export async function renameWithWinRetryAsync(src, dest, opts = {}) {
  const { platform, maxAttempts, backoffMs, maxDelayMs, backoffFactor, renameFn, sleepFn } =
    normalizeWinRetryOpts(opts);
  if (platform !== 'win32') {
    await renameFn(src, dest);
    return;
  }
  for (let i = 0; i < maxAttempts; i += 1) {
    try {
      await renameFn(src, dest);
      return;
    } catch (err) {
      const code = err?.code;
      const retryable = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
      if (!retryable || i === maxAttempts - 1) throw err;
      const delayMs = Math.min(maxDelayMs, Math.round(backoffMs * Math.pow(backoffFactor, i)));
      await sleepFn(delayMs);
    }
  }
}

async function resolveAtomicWriteTargetAsync(filePath) {
  try {
    const lst = await fs.promises.lstat(filePath);
    if (lst.isSymbolicLink()) {
      try { return await fs.promises.realpath(filePath); } catch {
        const linkTarget = await fs.promises.readlink(filePath);
        return path.resolve(path.dirname(filePath), linkTarget);
      }
    }
  } catch {}
  return filePath;
}

export async function writeFileAtomicAsync(
  filePath,
  content,
  {
    encoding = 'utf8', followSymlink = false, preserveMode = false, mode, retryBudget,
    platform, renameFn, sleepFn,
  } = {}
) {
  const target = followSymlink ? await resolveAtomicWriteTargetAsync(filePath) : filePath;
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  let effectiveMode = mode;
  let shouldChmod = mode !== undefined;
  if (effectiveMode === undefined && preserveMode) {
    try {
      const st = await fs.promises.stat(target);
      if (st.isFile()) {
        effectiveMode = st.mode & 0o777;
        shouldChmod = true;
      }
    } catch {}
  }
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const writeOpts =
    typeof content === 'string'
      ? { encoding, flag: 'wx', ...(effectiveMode !== undefined ? { mode: effectiveMode } : {}) }
      : { flag: 'wx', ...(effectiveMode !== undefined ? { mode: effectiveMode } : {}) };
  try {
    await fs.promises.writeFile(tmp, content, writeOpts);
    if (shouldChmod && effectiveMode !== undefined) {
      try { await fs.promises.chmod(tmp, effectiveMode); } catch {}
    }
    await renameWithWinRetryAsync(tmp, target, {
      ...(retryBudget !== undefined ? { retryBudget } : {}),
      ...(platform !== undefined ? { platform } : {}), ...(renameFn !== undefined ? { renameFn } : {}),
      ...(sleepFn !== undefined ? { sleepFn } : {}),
    });
  } catch (err) {
    try { await fs.promises.rm(tmp, { force: true }); } catch {}
    throw err;
  }
}

export async function writeJsonAtomicAsync(filePath, obj, opts) {
  return writeFileAtomicAsync(filePath, `${JSON.stringify(obj, null, 2)}\n`, opts);
}

export function withFileLock(targetFile, fn, { maxWaitMs = 400, staleMs = 5000, busyError = 'file_locked' } = {}) {
  const wait = Math.max(0, Number(maxWaitMs) || 0);
  return tryFileLock(targetFile, fn, {
    wait, staleMs, busyError, maxAttempts: Math.max(40, Math.ceil(wait / 10) + 5), interval: 10,
  });
}

export function tryFileLock(targetFile, fn, { wait, staleMs, busyError, maxAttempts, interval, now }) {
  const lockPath = `${targetFile}.lock`;
  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  let acquired = false;
  let lockError = '';
  const deadline = Date.now() + wait;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeSync(fd, `${process.pid}:${now === undefined ? Date.now() : now}\n`);
      } finally { fs.closeSync(fd); }
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        lockError = `${busyError}_error:${err?.code || 'unknown'}`;
        break;
      }
      try {
        const st = fs.statSync(lockPath, { throwIfNoEntry: false });
        if (st && Date.now() - st.mtimeMs > staleMs) {
          fs.rmSync(lockPath, { force: true });
          continue;
        }
      } catch {}
      if (Date.now() >= deadline) break;
      if (RETRY_SLEEP_BUF) {
        try { Atomics.wait(RETRY_SLEEP_BUF, 0, 0, interval); } catch {}
      }
    }
  }
  if (!acquired) {
    return { ok: false, error: lockError || busyError, retryable: !lockError };
  }
  try { return { ok: true, value: fn() }; } finally {
    try { fs.rmSync(lockPath, { force: true }); } catch {}
  }
}

async function readLockOwnerAsync(resolvedLockPath) {
  try {
    const raw = await fs.promises.readFile(resolvedLockPath, 'utf8');
    const trimmed = raw.trim();
    if (!trimmed) return { raw: '', token: '', createdAt: 0, pid: 0 };
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        return {
          raw: trimmed,
          token: typeof parsed.token === 'string' ? parsed.token : '',
          createdAt: Number(parsed.createdAt) || 0, pid: Number(parsed.pid) || 0,
        };
      }
    } catch {}
    return { raw: trimmed, token: '', createdAt: 0, pid: 0 };
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    return { raw: '', token: '', createdAt: 0, pid: 0, readError: err };
  }
}

async function withEvictGuardAsync(resolvedLockPath, staleMs, fn) {
  const evictPath = `${resolvedLockPath}.evict`;
  const evictToken = crypto.randomBytes(8).toString('hex');
  const evictPayload = `${JSON.stringify({ pid: process.pid, token: evictToken, createdAt: Date.now() })}\n`;
  let acquired = false;
  try {
    const fh = await fs.promises.open(evictPath, 'wx');
    try {
      await fh.writeFile(evictPayload, 'utf8');
    } finally {
      await fh.close();
    }
    acquired = true;
  } catch (err) {
    if (err?.code === 'EEXIST') {
      try {
        const st = await fs.promises.stat(evictPath);
        if (Date.now() - st.mtimeMs > Math.max(staleMs, 5000)) {
          await fs.promises.unlink(evictPath).catch(() => {});
        }
      } catch {}
    }
    return false;
  }
  try { return await fn(); } finally {
    if (acquired) {
      try {
        const cur = await readLockOwnerAsync(evictPath);
        if (cur && cur.token === evictToken) {
          await fs.promises.unlink(evictPath).catch(() => {});
        }
      } catch {}
    }
  }
}

async function tryEvictStaleLockAsync(resolvedLockPath, expectedOwner, staleMs) {
  return withEvictGuardAsync(resolvedLockPath, staleMs, async () => {
    let st;
    try { st = await fs.promises.stat(resolvedLockPath); } catch { return true; }
    const current = await readLockOwnerAsync(resolvedLockPath);
    if (!current) return true;
    if (current.readError) return false;
    if (current.token !== expectedOwner.token || current.raw !== expectedOwner.raw) return false;
    const birthMs = current.createdAt > 0 ? Math.min(st.mtimeMs, current.createdAt) : st.mtimeMs;
    if (Date.now() - birthMs <= staleMs) return false;
    try {
      await fs.promises.unlink(resolvedLockPath);
      return true;
    } catch (err) { return err?.code === 'ENOENT'; }
  });
}

async function releaseOwnedLockAsync(resolvedLockPath, ownerToken, acquiredAtMs, staleMs) {
  const unlinkIfOwned = async () => {
    const current = await readLockOwnerAsync(resolvedLockPath);
    if (!current || current.token !== ownerToken) return false;
    await fs.promises.unlink(resolvedLockPath).catch(() => {});
    return true;
  };
  try {
    // Near or past staleMs, serialize release with stale-lock eviction so an expired
    // holder cannot race between reading ownerToken and unlinking a successor's lock.
    if (Date.now() - acquiredAtMs >= Math.max(0, staleMs - 250)) {
      const guarded = await withEvictGuardAsync(resolvedLockPath, staleMs, unlinkIfOwned);
      if (guarded !== false) return;
      // Another waiter holds .evict; wait briefly and re-verify before attempting unlink
      await sleepAsync(5);
      await withEvictGuardAsync(resolvedLockPath, staleMs, unlinkIfOwned);
      return;
    }
    await unlinkIfOwned();
  } catch {}
}

export async function withFileLockAsync(
  lockPath,
  asyncFn,
  {
    maxWaitMs = 400, staleMs = 5000, busyError = 'file_locked', backoffMs = 10,
    maxBackoffMs = 50, sleepFn = null,
  } = {}
) {
  const rawPath = String(lockPath || '');
  const resolvedLockPath = rawPath.endsWith('.lock') ? rawPath : `${rawPath}.lock`;
  await fs.promises.mkdir(path.dirname(resolvedLockPath), { recursive: true });
  const waitAsync = typeof sleepFn === 'function' ? sleepFn : sleepAsync;
  const waitBudgetMs = Math.max(0, Number(maxWaitMs) || 0);
  const effectiveStaleMs = Math.max(1, Number(staleMs) || 5000);
  const baseBackoff = Math.max(1, Number(backoffMs) || 10);
  const capBackoff = Math.max(baseBackoff, Number(maxBackoffMs) || 50);
  const deadline = Date.now() + waitBudgetMs;

  const ownerToken = crypto.randomBytes(12).toString('hex');
  let acquired = false;
  let acquiredAtMs = 0;
  let lockError = '';
  let attempt = 0;

  while (true) {
    const nowAttempt = Date.now();
    const ownerPayload = `${JSON.stringify({ pid: process.pid, token: ownerToken, createdAt: nowAttempt })}\n`;
    try {
      const fh = await fs.promises.open(resolvedLockPath, 'wx');
      try {
        await fh.writeFile(ownerPayload, 'utf8');
      } catch (writeErr) {
        await fh.close().catch(() => {});
        await fs.promises.unlink(resolvedLockPath).catch(() => {});
        throw writeErr;
      }
      await fh.close();
      acquired = true;
      acquiredAtMs = nowAttempt;
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        lockError = `${busyError}_error:${err?.code || 'unknown'}`;
        break;
      }
      let evicted = false;
      try {
        const st = await fs.promises.stat(resolvedLockPath);
        const owner = await readLockOwnerAsync(resolvedLockPath);
        if (owner === null) continue;
        if (!owner.readError) {
          const birthMs = owner.createdAt > 0 ? Math.min(st.mtimeMs, owner.createdAt) : st.mtimeMs;
          if (Date.now() - birthMs > effectiveStaleMs) {
            evicted = await tryEvictStaleLockAsync(resolvedLockPath, owner, effectiveStaleMs);
          }
        }
      } catch (statErr) { if (statErr?.code === 'ENOENT') continue; }
      if (evicted) continue;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const delay = Math.min(remaining, Math.min(capBackoff, Math.round(baseBackoff * Math.pow(1.25, Math.min(attempt, 8)))));
      attempt += 1;
      await waitAsync(delay);
    }
  }

  if (!acquired) {
    return { ok: false, error: lockError || busyError, retryable: !lockError };
  }
  try { return { ok: true, value: await asyncFn() }; } finally {
    await releaseOwnedLockAsync(resolvedLockPath, ownerToken, acquiredAtMs, effectiveStaleMs);
  }
}

export function touchPluginPulse(pluginDataDir, hooksJsonPath = '', { windowMs = 60 * 60 * 1000, fsImpl = fs } = {}) {
  if (!pluginDataDir) return;
  const pulseFile = path.join(pluginDataDir, '_heartbeat.json');
  try {
    const pulseSt = fsImpl.statSync(pulseFile, { throwIfNoEntry: false });
    if (!pulseSt) {
      fsImpl.mkdirSync(pluginDataDir, { recursive: true });
      fsImpl.writeFileSync(pulseFile, '{}\n', { encoding: 'utf8', flag: 'wx' });
      return;
    }
    const hooksSt = hooksJsonPath ? fsImpl.statSync(hooksJsonPath, { throwIfNoEntry: false }) : null;
    if ((hooksSt && pulseSt.mtimeMs < hooksSt.mtimeMs) || Date.now() - pulseSt.mtimeMs >= windowMs) {
      const dt = new Date();
      fsImpl.utimesSync(pulseFile, dt, dt);
    }
  } catch {}
}
