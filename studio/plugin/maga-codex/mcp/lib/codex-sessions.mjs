/**
 * AGY Studio Codex Session Bindings — Server-Owned Atomic Session Store & Verification.
 * Pure Node built-ins + sibling ./codex-policy.mjs only (I5 standalone plugin invariant).
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalizeMaybeMissingPath, resolvePolicyPaths } from './codex-policy.mjs';

export const SESSION_BINDINGS_FILENAME = 'codex-session-bindings.json';
export const REVIEW_RECEIPTS_FILENAME = 'codex-review-receipts.jsonl';
export const MAX_SESSION_BINDINGS = 256;
export const MAX_REVIEW_RESUME_ROUNDS = 2;
export const MAX_REVIEW_RESUME_INPUT_TOKENS = 2_000_000;
export const MAX_EXEC_RESUME_ROUNDS = 6;
export const MAX_EXEC_CUMULATIVE_INPUT_TOKENS = 8_000_000;
export const MAX_EXEC_CUMULATIVE_COST_USD = 25;
export const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{5,127}$/;

const RECEIPT_GIT_TIMEOUT_MS = 3000;
const RECEIPT_GIT_MAX_BUFFER = 2 * 1024 * 1024;
const UNTRACKED_DIGEST_MAX_BYTES = 64 * 1024;
const UNTRACKED_DIGEST_MAX_FILES = 256;

const DEFAULT_LOCK_MAX_WAIT_MS = 1500;
const DEFAULT_LOCK_STALE_MS = 5000;
const LOCK_SLEEP_BUF = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isWinStylePath = (p) => typeof p === 'string' && (/^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('\\\\'));

function expandHomePrefix(rawPath, homeDir, pathMod) {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  if (s === '~') return homeDir;
  if (s.startsWith('~/') || s.startsWith('~\\')) return pathMod.join(homeDir, s.slice(2));
  return s;
}

/** Canonicalize a working directory path consistently across POSIX and Windows. */
export function canonicalizeSessionCwd(rawPath, opts = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
  const fsMod = opts.fsMod || opts.fsImpl || fs;
  const { homeDir, pathMod } = resolvePolicyPaths(opts);
  const expanded = expandHomePrefix(rawPath, homeDir, pathMod);
  if (!expanded) return '';
  const effectivePathMod = isWinStylePath(expanded) ? path.win32 : pathMod;
  const resolved = effectivePathMod.resolve(expanded);
  const canonical = canonicalizeMaybeMissingPath(resolved, fsMod, effectivePathMod);
  return canonical ?? '';
}

/** Normalize a cwd into a case-folded comparison key on win32/darwin. */
export function normalizeSessionCwdKey(rawPath, opts = {}) {
  const canonical = canonicalizeSessionCwd(rawPath, opts);
  if (!canonical) return '';
  const platform = opts.platform || process.platform;
  const useWin = platform === 'win32' || isWinStylePath(canonical);
  let key = canonical.replace(/\\/g, '/');
  if (key.length > 1 && !/^[a-zA-Z]:\/$/.test(key)) key = key.replace(/\/+$/, '');
  return platform === 'win32' || platform === 'darwin' || useWin ? key.toLowerCase() : key;
}

export function normalizeProviderId(providerId) {
  return String(providerId ?? '').trim().toLowerCase();
}

export function normalizeBaseUrl(baseUrl) {
  if (baseUrl === null || baseUrl === undefined) return '';
  return String(baseUrl).trim().toLowerCase();
}

/** Resolve the server-owned session bindings JSON path (`<stateDir>/codex-session-bindings.json`). */
export function resolveSessionBindingsPath(opts = {}) {
  const { stateDir, pathMod } = resolvePolicyPaths(opts);
  const rawOverride = typeof opts.sessionBindingsPath === 'string' ? opts.sessionBindingsPath.trim() : '';
  if (rawOverride) {
    const effectivePathMod = isWinStylePath(rawOverride) ? path.win32 : (rawOverride.startsWith('/') ? path.posix : pathMod);
    return effectivePathMod.resolve(rawOverride);
  }
  return pathMod.join(stateDir, SESSION_BINDINGS_FILENAME);
}

function removeFileQuiet(filePath, fsMod) {
  try {
    if (typeof fsMod.rmSync === 'function') fsMod.rmSync(filePath, { force: true });
    else if (typeof fsMod.unlinkSync === 'function') fsMod.unlinkSync(filePath);
  } catch {}
}

function sleepSyncMs(ms) {
  if (!LOCK_SLEEP_BUF || ms <= 0) return;
  try {
    Atomics.wait(LOCK_SLEEP_BUF, 0, 0, ms);
  } catch {}
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function tryAcquireLock(lockPath, fsMod, platform) {
  const payload = `${process.pid}:${Date.now()}\n`;
  if (typeof fsMod.openSync === 'function') {
    const fd = platform === 'win32' ? fsMod.openSync(lockPath, 'wx') : fsMod.openSync(lockPath, 'wx', 0o600);
    try {
      if (typeof fsMod.writeSync === 'function') fsMod.writeSync(fd, payload);
    } finally {
      if (typeof fsMod.closeSync === 'function') fsMod.closeSync(fd);
    }
    return;
  }
  if (typeof fsMod.existsSync === 'function' && fsMod.existsSync(lockPath)) {
    throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
  }
  fsMod.writeFileSync(lockPath, payload, { encoding: 'utf8', flag: 'wx' });
}

function tryRecoverStaleLock(lockPath, fsMod, staleMs) {
  try {
    const st = typeof fsMod.statSync === 'function' ? fsMod.statSync(lockPath, { throwIfNoEntry: false }) : null;
    let holderPid = 0;
    try {
      const raw = String(fsMod.readFileSync(lockPath, 'utf8') || '').trim();
      holderPid = Number.parseInt(raw.split(':')[0] || '', 10);
    } catch {}
    const deadPid = Number.isInteger(holderPid) && holderPid > 0 && holderPid !== process.pid && !isPidAlive(holderPid);
    const expired = Boolean(st && Number.isFinite(st.mtimeMs) && Date.now() - st.mtimeMs > staleMs);
    if (!deadPid && !expired) return false;
    if (typeof fsMod.renameSync === 'function') {
      // Rename atomically before unlinking so two waiters never unlink a freshly acquired lock.
      const staleTmp = `${lockPath}.stale.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
      try {
        fsMod.renameSync(lockPath, staleTmp);
        removeFileQuiet(staleTmp, fsMod);
        return true;
      } catch {
        return false;
      }
    }
    removeFileQuiet(lockPath, fsMod);
    return true;
  } catch {
    return false;
  }
}

function withBindingsFileLock(bindingsPath, fn, opts = {}) {
  const fsMod = opts.fsMod || opts.fsImpl || fs;
  const platform = opts.platform || process.platform;
  const pathMod = isWinStylePath(bindingsPath) || (platform === 'win32' && !bindingsPath.startsWith('/')) ? path.win32 : path.posix;
  const lockPath = `${bindingsPath}.lock`;
  fsMod.mkdirSync(pathMod.dirname(bindingsPath), { recursive: true });

  const maxWaitMs = Number.isFinite(opts.lockMaxWaitMs) ? Math.max(0, opts.lockMaxWaitMs) : DEFAULT_LOCK_MAX_WAIT_MS;
  const staleMs = Number.isFinite(opts.lockStaleMs) ? Math.max(0, opts.lockStaleMs) : DEFAULT_LOCK_STALE_MS;
  const deadline = Date.now() + maxWaitMs;
  const maxAttempts = Math.max(20, Math.ceil(maxWaitMs / 10) + 5);

  let acquired = false;
  let lockError = '';
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      tryAcquireLock(lockPath, fsMod, platform);
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        lockError = `session_lock_error:${err?.code || 'unknown'}`;
        break;
      }
      if (tryRecoverStaleLock(lockPath, fsMod, staleMs)) continue;
      if (Date.now() >= deadline) break;
      sleepSyncMs(10);
    }
  }
  if (!acquired) return { ok: false, error: lockError || 'session_lock_timeout' };

  try {
    return { ok: true, value: fn() };
  } finally {
    removeFileQuiet(lockPath, fsMod);
  }
}

function renameAtomicWithRetry(src, dst, fsMod, platform) {
  if (typeof fsMod.renameSync !== 'function') return false;
  if (platform !== 'win32') {
    fsMod.renameSync(src, dst);
    return true;
  }
  for (let i = 0; i < 6; i += 1) {
    try {
      fsMod.renameSync(src, dst);
      return true;
    } catch (err) {
      const code = err?.code;
      if ((code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') || i === 5) throw err;
      sleepSyncMs(Math.min(200, Math.round(20 * Math.pow(1.5, i))));
    }
  }
  return true;
}

function writeBindingsAtomic(bindingsPath, payload, opts = {}) {
  const fsMod = opts.fsMod || opts.fsImpl || fs;
  const platform = opts.platform || process.platform;
  const pathMod = isWinStylePath(bindingsPath) || (platform === 'win32' && !bindingsPath.startsWith('/')) ? path.win32 : path.posix;
  fsMod.mkdirSync(pathMod.dirname(bindingsPath), { recursive: true });
  const body = `${JSON.stringify(payload, null, 2)}\n`;
  const tmpPath = `${bindingsPath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  try {
    fsMod.writeFileSync(tmpPath, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    if (platform !== 'win32' && typeof fsMod.chmodSync === 'function') {
      try { fsMod.chmodSync(tmpPath, 0o600); } catch {}
    }
    if (!renameAtomicWithRetry(tmpPath, bindingsPath, fsMod, platform)) {
      fsMod.writeFileSync(bindingsPath, body, { encoding: 'utf8', mode: 0o600 });
      removeFileQuiet(tmpPath, fsMod);
    }
  } catch (err) {
    removeFileQuiet(tmpPath, fsMod);
    throw err;
  }
}

function readBindingsStore(bindingsPath, fsMod) {
  try {
    if (typeof fsMod.existsSync === 'function' && !fsMod.existsSync(bindingsPath)) {
      return { ok: true, sessions: {} };
    }
    const parsed = JSON.parse(fsMod.readFileSync(bindingsPath, 'utf8'));
    if (!isPlainObject(parsed) || !isPlainObject(parsed.sessions)) {
      return { ok: false, error: 'corrupt_session_store', sessions: {} };
    }
    return { ok: true, sessions: parsed.sessions };
  } catch (err) {
    if (err?.code === 'ENOENT') return { ok: true, sessions: {} };
    if (err instanceof SyntaxError) return { ok: false, error: 'corrupt_session_store', sessions: {} };
    return { ok: false, error: `session_store_read_error:${err?.code || 'unknown'}`, sessions: {} };
  }
}

function toTimestampMs(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim()) {
    const ms = Date.parse(val);
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

function pruneBindingsMap(sessionsMap, keepSessionId = null) {
  const entries = Object.entries(sessionsMap).filter(([id, rec]) => SESSION_ID_RE.test(id) && isPlainObject(rec));
  if (entries.length <= MAX_SESSION_BINDINGS) return Object.fromEntries(entries);
  entries.sort(([idA, a], [idB, b]) => {
    if (keepSessionId) {
      if (idA === keepSessionId && idB !== keepSessionId) return -1;
      if (idB === keepSessionId && idA !== keepSessionId) return 1;
    }
    const lastDiff = toTimestampMs(b.last_used_at || b.created_at) - toTimestampMs(a.last_used_at || a.created_at);
    if (lastDiff !== 0) return lastDiff;
    return toTimestampMs(b.created_at) - toTimestampMs(a.created_at);
  });
  return Object.fromEntries(entries.slice(0, MAX_SESSION_BINDINGS));
}

function toIsoNow(nowFn) {
  const ms = typeof nowFn === 'function' ? Number(nowFn()) : Date.now();
  return new Date(Number.isFinite(ms) ? ms : Date.now()).toISOString();
}

function normalizeNonNegInt(val, fallback = 0) {
  if (val === undefined || val === null || val === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : fallback;
}

function normalizeOwnedFiles(files) {
  return Array.isArray(files)
    ? files.filter(file => typeof file === 'string').map(file => file.trim()).filter(Boolean)
    : [];
}

/** Compare normalized worktree-relative grants. Only trailing slashes grant descendants. */
export function isOwnedFilesSubset(candidateList, boundList) {
  if (!Array.isArray(candidateList) || !Array.isArray(boundList) || !boundList.length) return false;
  return candidateList.every(cand => typeof cand === 'string' && cand.length > 0 &&
    boundList.some(bound => typeof bound === 'string' &&
      (bound === '.' || cand === bound || (bound.endsWith('/') && cand.startsWith(bound)))));
}

function nonNegativeNumber(value, fallback = 0) {
  if (typeof value === 'string' && value.trim()) value = Number(value);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function normalizeCostUsd(value) {
  return Number(nonNegativeNumber(value).toFixed(6));
}

/** Record or update a session binding in the server-owned atomic store (bounded to 256 sessions). */
export function recordCodexSessionBinding(binding = {}, opts = {}) {
  const merged = { ...binding, ...opts };
  const fsMod = merged.fsMod || merged.fsImpl || fs;
  const rawSid = binding.session_id ?? binding.sessionId;
  const sessionId = typeof rawSid === 'string' ? rawSid.trim() : '';
  if (!SESSION_ID_RE.test(sessionId)) {
    return { ok: false, error: 'invalid_session_id', code: 'invalid_session_id' };
  }

  const canonicalCwd = canonicalizeSessionCwd(binding.canonical_cwd ?? binding.cwd, merged);
  if (!canonicalCwd) {
    return { ok: false, error: 'invalid_cwd', code: 'invalid_cwd' };
  }

  const mode = String(binding.mode || '').trim().toLowerCase();
  if (!mode) {
    return { ok: false, error: 'invalid_session_mode', code: 'invalid_session_mode' };
  }

  const providerId = normalizeProviderId(binding.provider_id ?? binding.providerId ?? binding.transport?.providerId);
  const baseUrl = normalizeBaseUrl(binding.base_url ?? binding.baseUrl ?? binding.transport?.baseUrl);
  const bindingsPath = resolveSessionBindingsPath(merged);

  const lockRes = withBindingsFileLock(bindingsPath, () => {
    const store = readBindingsStore(bindingsPath, fsMod);
    if (!store.ok && store.error !== 'corrupt_session_store') {
      return { ok: false, error: store.error, code: store.error };
    }
    const nowIso = toIsoNow(merged.now);
    const existing = isPlainObject(store.sessions[sessionId]) ? store.sessions[sessionId] : null;
    const createdAt = typeof binding.created_at === 'string' && binding.created_at.trim()
      ? binding.created_at.trim()
      : (typeof existing?.created_at === 'string' && existing.created_at.trim() ? existing.created_at : nowIso);
    const lastUsedAt = typeof binding.last_used_at === 'string' && binding.last_used_at.trim()
      ? binding.last_used_at.trim()
      : nowIso;
    const rawResumeCount = binding.resume_count ?? binding.resumeCount;
    const resumeCount = rawResumeCount !== undefined && rawResumeCount !== null
      ? normalizeNonNegInt(rawResumeCount, 0)
      : normalizeNonNegInt(existing?.resume_count, 0);
    const rawCumInput = binding.cumulative_input_tokens ?? binding.cumulativeInputTokens ?? binding.input_tokens ?? binding.inputTokens;
    const cumulativeInputTokens = rawCumInput !== undefined && rawCumInput !== null
      ? normalizeNonNegInt(rawCumInput, 0)
      : normalizeNonNegInt(existing?.cumulative_input_tokens, 0);
    const rawOutput = binding.cumulative_output_tokens ?? binding.cumulativeOutputTokens
      ?? binding.output_tokens ?? binding.outputTokens ?? existing?.cumulative_output_tokens;
    const rawCost = binding.cumulative_cost_usd ?? binding.cumulativeCostUsd
      ?? binding.estimated_cost_usd ?? binding.estimatedCostUsd ?? existing?.cumulative_cost_usd;
    const record = {
      session_id: sessionId,
      canonical_cwd: canonicalCwd,
      mode,
      provider_id: providerId,
      base_url: baseUrl,
      created_at: createdAt,
      last_used_at: lastUsedAt,
      resume_count: resumeCount,
      cumulative_input_tokens: cumulativeInputTokens,
      owned_files: normalizeOwnedFiles(binding.owned_files ?? binding.ownedFiles ?? existing?.owned_files),
      cumulative_output_tokens: normalizeNonNegInt(rawOutput, 0),
      cumulative_cost_usd: normalizeCostUsd(rawCost),
    };
    const nextSessions = pruneBindingsMap({ ...store.sessions, [sessionId]: record }, sessionId);
    writeBindingsAtomic(bindingsPath, { schema: 1, sessions: nextSessions }, merged);
    return { ok: true, binding: record, path: bindingsPath };
  }, merged);

  return lockRes.ok ? lockRes.value : { ok: false, error: lockRes.error, code: lockRes.error };
}

/** Update `last_used_at` for an already-bound session under the file lock. */
export function touchCodexSessionBinding(sessionId, opts = {}) {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!SESSION_ID_RE.test(sid)) return { ok: false, error: 'invalid_session_id', code: 'invalid_session_id' };
  const fsMod = opts.fsMod || opts.fsImpl || fs;
  const bindingsPath = resolveSessionBindingsPath(opts);

  const lockRes = withBindingsFileLock(bindingsPath, () => {
    const store = readBindingsStore(bindingsPath, fsMod);
    if (!store.ok) return { ok: false, error: store.error, code: store.error };
    const existing = isPlainObject(store.sessions[sid]) ? store.sessions[sid] : null;
    if (!existing) return { ok: false, error: 'session_not_bound', code: 'session_not_bound' };
    const prevResumeCount = normalizeNonNegInt(existing.resume_count, 0);
    const prevCumInput = normalizeNonNegInt(existing.cumulative_input_tokens, 0);
    const deltaInput = normalizeNonNegInt(opts.addInputTokens ?? opts.inputTokens, 0);
    const updated = {
      ...existing,
      session_id: sid,
      last_used_at: toIsoNow(opts.now),
      resume_count: opts.incrementResume === true ? prevResumeCount + 1 : prevResumeCount,
      cumulative_input_tokens: prevCumInput + deltaInput,
      owned_files: normalizeOwnedFiles(existing.owned_files ?? opts.owned_files ?? opts.ownedFiles),
      cumulative_output_tokens: normalizeNonNegInt(existing.cumulative_output_tokens, 0)
        + normalizeNonNegInt(opts.addOutputTokens ?? opts.outputTokens, 0),
      cumulative_cost_usd: normalizeCostUsd(nonNegativeNumber(existing.cumulative_cost_usd)
        + nonNegativeNumber(opts.addCostUsd ?? opts.estimatedCostUsd)),
    };
    const nextSessions = pruneBindingsMap({ ...store.sessions, [sid]: updated }, sid);
    writeBindingsAtomic(bindingsPath, { schema: 1, sessions: nextSessions }, opts);
    return { ok: true, binding: updated, path: bindingsPath };
  }, opts);

  return lockRes.ok ? lockRes.value : { ok: false, error: lockRes.error, code: lockRes.error };
}

/** Fetch a bound session record from the server-owned store (returns null if missing or corrupt). */
export function getCodexSessionBinding(sessionId, opts = {}) {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!SESSION_ID_RE.test(sid)) return null;
  const fsMod = opts.fsMod || opts.fsImpl || fs;
  const bindingsPath = resolveSessionBindingsPath(opts);
  const store = readBindingsStore(bindingsPath, fsMod);
  if (!store.ok) return null;
  const rec = store.sessions[sid];
  if (!isPlainObject(rec) || rec.session_id !== sid) return null;
  if (typeof rec.canonical_cwd !== 'string' || !rec.canonical_cwd.trim()) return null;
  if (typeof rec.mode !== 'string' || !rec.mode.trim()) return null;
  return {
    session_id: rec.session_id,
    canonical_cwd: rec.canonical_cwd,
    mode: rec.mode,
    provider_id: normalizeProviderId(rec.provider_id),
    base_url: normalizeBaseUrl(rec.base_url),
    created_at: typeof rec.created_at === 'string' ? rec.created_at : null,
    last_used_at: typeof rec.last_used_at === 'string' ? rec.last_used_at : null,
    resume_count: normalizeNonNegInt(rec.resume_count, 0),
    cumulative_input_tokens: normalizeNonNegInt(rec.cumulative_input_tokens, 0),
    owned_files: normalizeOwnedFiles(rec.owned_files),
    cumulative_output_tokens: normalizeNonNegInt(rec.cumulative_output_tokens, 0),
    cumulative_cost_usd: normalizeCostUsd(rec.cumulative_cost_usd),
  };
}

/** Fail-closed verification that a session binding matches mode, canonical cwd, provider_id, and base_url. */
export function verifyCodexSessionBinding(params = {}, opts = {}) {
  const merged = { ...params, ...opts };
  const rawSid = params.session_id ?? params.sessionId;
  const sessionId = typeof rawSid === 'string' ? rawSid.trim() : '';
  if (!SESSION_ID_RE.test(sessionId)) {
    return {
      ok: false,
      error: 'invalid_session_id',
      code: 'invalid_session_id',
      message: `Invalid Codex session_id '${String(rawSid || '')}'.`,
    };
  }

  const binding = getCodexSessionBinding(sessionId, merged);
  if (!binding) {
    return {
      ok: false,
      error: 'session_not_bound',
      code: 'session_not_bound',
      message: `Codex session '${sessionId}' is not bound in the server session store.`,
    };
  }

  const expectedMode = String(params.expectedMode ?? params.mode ?? '').trim().toLowerCase();
  const boundMode = String(binding.mode || '').trim().toLowerCase();
  if (!expectedMode || !boundMode || boundMode !== expectedMode) {
    return {
      ok: false,
      error: 'session_mode_mismatch',
      code: 'session_mode_mismatch',
      message: `Codex session '${sessionId}' is bound to mode '${binding.mode}', expected '${expectedMode || ''}'.`,
      binding,
    };
  }

  const targetCwd = params.canonical_cwd ?? params.cwd;
  const expectedCwdKey = normalizeSessionCwdKey(targetCwd, merged);
  const boundCwdKey = normalizeSessionCwdKey(binding.canonical_cwd, merged);
  if (!expectedCwdKey || !boundCwdKey || boundCwdKey !== expectedCwdKey) {
    return {
      ok: false,
      error: 'session_cwd_mismatch',
      code: 'session_cwd_mismatch',
      message: `Codex session '${sessionId}' is bound to a different working directory.`,
      binding,
    };
  }

  const expectedProvider = normalizeProviderId(params.provider_id ?? params.providerId ?? params.transport?.providerId);
  const expectedBaseUrl = normalizeBaseUrl(params.base_url ?? params.baseUrl ?? params.transport?.baseUrl);
  if (binding.provider_id !== expectedProvider || binding.base_url !== expectedBaseUrl) {
    return {
      ok: false,
      error: 'session_provider_mismatch',
      code: 'session_provider_mismatch',
      message: `Codex session '${sessionId}' is bound to a different provider or base_url.`,
      binding,
    };
  }

  if (boundMode === 'exec' && Array.isArray(merged.candidateOwnedFiles) && binding.owned_files.length) {
    const widened = merged.candidateOwnedFiles.filter(entry => !isOwnedFilesSubset([entry], binding.owned_files));
    if (widened.length) {
      return {
        ok: false,
        error: 'codex_owned_files_widened',
        code: 'codex_owned_files_widened',
        session_id: sessionId,
        widened_files: widened,
        bound_owned_files: binding.owned_files,
        message: `Resume requests paths outside the original owned_files grant: ${widened.join(', ')}.`,
        binding,
      };
    }
  }

  if (boundMode === 'exec' && merged.enforceExecBudget === true) {
    const env = merged.env ?? process.env;
    const limit = (option, envValue, fallback) => nonNegativeNumber(option, nonNegativeNumber(envValue, fallback));
    const maxRounds = Math.floor(limit(merged.maxExecResumeRounds, env.AGY_CODEX_MAX_EXEC_RESUMES, MAX_EXEC_RESUME_ROUNDS));
    const maxInputTokens = Math.floor(limit(merged.maxExecInputTokens, env.AGY_CODEX_MAX_EXEC_INPUT_TOKENS, MAX_EXEC_CUMULATIVE_INPUT_TOKENS));
    const maxCostUsd = limit(merged.maxExecCostUsd, env.AGY_CODEX_MAX_EXEC_COST_USD, MAX_EXEC_CUMULATIVE_COST_USD);
    if (binding.resume_count >= maxRounds || binding.cumulative_input_tokens >= maxInputTokens ||
        binding.cumulative_cost_usd >= maxCostUsd) {
      return {
        ok: false,
        error: 'codex_exec_budget_exceeded',
        code: 'codex_exec_budget_exceeded',
        session_id: sessionId,
        resume_count: binding.resume_count,
        cumulative_input_tokens: binding.cumulative_input_tokens,
        cumulative_output_tokens: binding.cumulative_output_tokens,
        cumulative_cost_usd: binding.cumulative_cost_usd,
        message: `Codex exec budget reached for session '${sessionId}' (${binding.resume_count}/${maxRounds} resumes, ${binding.cumulative_input_tokens}/${maxInputTokens} input tokens, USD ${binding.cumulative_cost_usd}/${maxCostUsd}).`,
        binding,
      };
    }
  }

  if (merged.enforceReviewBudget === true && (boundMode === 'code_review' || boundMode === 'analysis')) {
    const maxRounds = Number.isFinite(merged.maxResumeRounds) && merged.maxResumeRounds >= 0
      ? Math.floor(merged.maxResumeRounds)
      : MAX_REVIEW_RESUME_ROUNDS;
    const maxTokens = Number.isFinite(merged.maxResumeInputTokens) && merged.maxResumeInputTokens >= 0
      ? Math.floor(merged.maxResumeInputTokens)
      : MAX_REVIEW_RESUME_INPUT_TOKENS;
    const resumeCount = binding.resume_count || 0;
    const cumulativeInputTokens = binding.cumulative_input_tokens || 0;
    if (resumeCount >= maxRounds || cumulativeInputTokens >= maxTokens) {
      const hint = 'Resume budget reached (max 2 resume rounds or 2M cumulative input tokens). Escalate the concise file:line delta to review-opus to judge architecture redesign vs. downgrade/approve — do NOT restart an unbounded fresh ephemeral review loop.';
      return {
        ok: false,
        error: 'codex_resume_budget_exceeded',
        code: 'codex_resume_budget_exceeded',
        session_id: sessionId,
        resume_count: resumeCount,
        cumulative_input_tokens: cumulativeInputTokens,
        escalate: 'review-opus',
        hint,
        message: hint,
        binding,
      };
    }
  }

  return { ok: true, binding };
}

/** Record a completed read-only review resume round & cumulative input tokens (fail-soft). */
export function recordReviewSessionUsage(sessionId, opts = {}) {
  try {
    const res = touchCodexSessionBinding(sessionId, {
      ...opts,
      incrementResume: true,
      addInputTokens: opts.addInputTokens ?? opts.inputTokens ?? opts.input_tokens ?? 0,
    });
    if (res && res.ok === false) {
      const code = res.code || res.error || 'session_usage_write_failed';
      return { ok: false, error: code, code };
    }
    return res;
  } catch (err) {
    const code = err?.code || err?.message || 'session_usage_write_failed';
    return { ok: false, error: code, code };
  }
}

function safeRealpath(targetPath, fsMod) {
  if (!targetPath) return '';
  try {
    if (typeof fsMod?.realpathSync?.native === 'function') return fsMod.realpathSync.native(targetPath);
    if (typeof fsMod?.realpathSync === 'function') return fsMod.realpathSync(targetPath);
  } catch {}
  return targetPath;
}

function digestUntrackedFile(absPath, fsMod) {
  try {
    if (typeof fsMod?.lstatSync !== 'function') return 'U';
    const st = fsMod.lstatSync(absPath);
    if (st.isSymbolicLink()) return `L:${typeof fsMod.readlinkSync === 'function' ? fsMod.readlinkSync(absPath) : ''}`;
    if (st.isDirectory()) return 'D';
    const size = Number.isFinite(st.size) ? st.size : 0;
    const toRead = Math.min(size, UNTRACKED_DIGEST_MAX_BYTES);
    let chunk = Buffer.alloc(0);
    if (toRead > 0) {
      if (typeof fsMod.openSync === 'function' && typeof fsMod.readSync === 'function' && typeof fsMod.closeSync === 'function') {
        const fd = fsMod.openSync(absPath, 'r');
        try {
          const buf = Buffer.alloc(toRead);
          chunk = buf.subarray(0, fsMod.readSync(fd, buf, 0, toRead, 0));
        } finally {
          try { fsMod.closeSync(fd); } catch {}
        }
      } else if (typeof fsMod.readFileSync === 'function') {
        const raw = fsMod.readFileSync(absPath);
        chunk = (Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw))).subarray(0, UNTRACKED_DIGEST_MAX_BYTES);
      }
    }
    return `F:${size}:${crypto.createHash('sha1').update(chunk).digest('hex')}`;
  } catch {
    return 'U';
  }
}

/** Fast, bounded, fail-soft repository HEAD & content fingerprint for server-owned review receipts. */
export function computeReviewRepoFingerprint(cwd, opts = {}) {
  const fsMod = opts.fsMod || opts.fsImpl || fs;
  const execFn = opts.execFileSyncFn || execFileSync;
  const platform = opts.platform || process.platform;
  const rawCwd = String(cwd || '').trim();
  const pathMod = isWinStylePath(rawCwd) || (platform === 'win32' && !rawCwd.startsWith('/')) ? path.win32 : path.posix;
  const fallbackCwd = safeRealpath(rawCwd, fsMod);
  if (!fallbackCwd) return { canonical_cwd: '', head_sha: '', content_fingerprint: '' };

  const gitOpts = {
    encoding: 'utf8',
    timeout: RECEIPT_GIT_TIMEOUT_MS,
    maxBuffer: RECEIPT_GIT_MAX_BUFFER,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  };

  let gitRoot = '';
  try {
    const top = String(execFn('git', ['-C', fallbackCwd, 'rev-parse', '--show-toplevel'], gitOpts) || '').trim();
    if (top) gitRoot = safeRealpath(top, fsMod);
  } catch {
    return { canonical_cwd: fallbackCwd, head_sha: '', content_fingerprint: '' };
  }
  if (!gitRoot) return { canonical_cwd: fallbackCwd, head_sha: '', content_fingerprint: '' };

  let headSha = '';
  try { headSha = String(execFn('git', ['-C', gitRoot, 'rev-parse', 'HEAD'], gitOpts) || '').trim(); } catch {}

  let statusOut = '';
  try {
    statusOut = String(execFn('git', ['-C', gitRoot, 'status', '--porcelain=v1', '-z', '--untracked-files=all'], gitOpts) || '');
  } catch {
    return { canonical_cwd: gitRoot, head_sha: headSha, content_fingerprint: '' };
  }

  let diffOut = '';
  try {
    diffOut = String(execFn('git', ['-C', gitRoot, 'diff', ...(headSha ? ['HEAD'] : []), '--no-color'], gitOpts) || '');
  } catch {
    try {
      diffOut = String(execFn('git', ['-C', gitRoot, 'diff', ...(headSha ? ['HEAD'] : []), '--raw', '--no-color'], gitOpts) || '');
    } catch {}
  }

  const hash = crypto.createHash('sha1');
  hash.update('status\0');
  hash.update(statusOut);
  hash.update('\0diff\0');
  hash.update(diffOut);
  hash.update('\0untracked\0');

  const isNul = statusOut.includes('\0');
  const records = isNul ? statusOut.split('\0') : statusOut.split(/\r?\n/);
  const untracked = [];
  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i];
    if (!rec || rec.length < 4) continue;
    if (isNul && (rec[0] === 'R' || rec[0] === 'C' || rec[1] === 'R' || rec[1] === 'C')) {
      i += 1;
      continue;
    }
    if (rec.startsWith('?? ')) {
      const rel = rec.slice(3);
      if (rel) untracked.push(rel);
    }
  }
  untracked.sort();
  for (const rel of untracked.slice(0, UNTRACKED_DIGEST_MAX_FILES)) {
    hash.update(`${rel}=${digestUntrackedFile(pathMod.join(gitRoot, rel), fsMod)}\0`);
  }
  if (untracked.length > UNTRACKED_DIGEST_MAX_FILES) hash.update(`overflow=${untracked.length}\0`);

  return { canonical_cwd: gitRoot, head_sha: headSha, content_fingerprint: hash.digest('hex').slice(0, 16) };
}

/** Append one server-owned JSONL review receipt line (0o600 on POSIX, fail-soft). */
export function appendReviewReceipt(entry, opts = {}) {
  const fsMod = opts.fsMod || opts.fsImpl || fs;
  const platform = opts.platform || process.platform;
  const { stateDir, pathMod } = resolvePolicyPaths(opts);
  const receiptPath = pathMod.join(stateDir, REVIEW_RECEIPTS_FILENAME);
  try {
    fsMod.mkdirSync(stateDir, { recursive: true });
    const existed = typeof fsMod.existsSync === 'function' ? fsMod.existsSync(receiptPath) : false;
    fsMod.appendFileSync(receiptPath, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 });
    if (!existed && platform !== 'win32' && typeof fsMod.chmodSync === 'function') {
      try { fsMod.chmodSync(receiptPath, 0o600); } catch {}
    }
    return { ok: true, path: receiptPath };
  } catch (err) {
    return { ok: false, error: err?.code || err?.message || 'receipt_write_failed', path: receiptPath };
  }
}
