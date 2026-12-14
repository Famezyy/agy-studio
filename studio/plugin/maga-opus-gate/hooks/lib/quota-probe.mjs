/**
 * Preferences, Reviewer Quota Policy, Path Resolution, Atomic JSON Writes
 * and Immutable-Aware Read-Only SQLite Helpers for `maga-opus-gate`.
 * Standalone hook helper (Node built-ins + `./git-landing.mjs` only; zero external imports).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { clampInt, readJsonSafe } from './git-landing.mjs';

let DatabaseSync = null;
try {
  const req = createRequire(import.meta.url);
  ({ DatabaseSync } = req('node:sqlite'));
} catch {}

export const GATE_DEFAULT_PREFS = Object.freeze({
  opusGateMode: 'semi',
  opusGateModel: 'opus',
  opusGateCarbonFallback: false,
  opusGateMinQuota5hPct: 20,
  opusGateMinQuotaWeeklyPct: 15,
  opusGateMaxAutoPerSession: 2,
  opusGateCheckpoints: Object.freeze({ plan: true, risk: true, debug: true, stop: true }),
  fleetDelegationEnabled: true,
  codexPluginEnabled: true,
  codexExecEnabled: false,
});
const DEFAULT_PREFS = GATE_DEFAULT_PREFS;

const REVIEWER_MODELS = Object.freeze({
  opus: Object.freeze({
    key: 'opus',
    modelId: 'claude-opus-5-5-high',
    workerName: 'review-opus',
    label: 'Claude Opus 5.5 (High)',
    pool: 'claude',
  }),
  carbon: Object.freeze({
    key: 'carbon',
    modelId: 'gemini-4-carbon-high',
    workerName: 'review-carbon',
    label: 'Gemini 4 Carbon (High)',
    pool: 'gemini',
  }),
  codex: Object.freeze({
    key: 'codex',
    modelId: 'codex-cli',
    workerName: 'codex_review',
    label: 'Codex CLI (Read-Only)',
    pool: 'codex',
  }),
});

const UI_ONLY_EXT_RE = /\.(?:css|scss|sass|less|styl|tsx|jsx|vue|svelte|html)$/i;
const OPUS_SPLIT_KINDS = new Set(['plan', 'brainstorm', 'architect', 'ui-review']);
const CODEX_SPLIT_KINDS = new Set(['risk', 'debug', 'diff', 'release', 'code_audit']);
const CODEX_AUDIT_SUBTYPES = new Set(['diff', 'release', 'code_audit', 'risk']);

export function normalizeReviewerModel(raw) {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === 'codex') return 'codex';
  if (s === 'split') return 'split';
  return 'opus';
}

export function normalizeConcreteReviewerModel(raw) {
  const key = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return Object.hasOwn(REVIEWER_MODELS, key) ? key : '';
}

export function isCodexDeadlock(state) {
  return state?.codexEscalationRequired === true || state?.consecutiveCodexRevises >= 2;
}

export function isUiOnlyRelPaths(relPaths = []) {
  if (!Array.isArray(relPaths) || relPaths.length === 0) return false;
  const cleaned = relPaths.map((p) => String(p || '').trim()).filter(Boolean);
  if (cleaned.length === 0) return false;
  return cleaned.every((p) => UI_ONLY_EXT_RE.test(p));
}

export function resolveEffectiveCheckpointKind(configuredModel, kind = 'review', opts = {}) {
  const normModel = normalizeReviewerModel(configuredModel);
  const normKind = String(kind || 'review').trim().toLowerCase() || 'review';
  if (normModel === 'split' && normKind === 'risk' && isUiOnlyRelPaths(opts?.changedRelPaths)) {
    return 'ui-review';
  }
  return normKind;
}

export function resolveCheckpointReviewer(configuredModel, kind = 'review', opts = {}) {
  const normModel = normalizeReviewerModel(configuredModel);
  if (normModel !== 'split') return normModel;
  const override = normalizeConcreteReviewerModel(opts?.overrideModel);
  if (isCodexDeadlock(opts) || override === 'opus') return 'opus';
  const effectiveKind = resolveEffectiveCheckpointKind(normModel, kind, opts);
  if (OPUS_SPLIT_KINDS.has(effectiveKind)) return 'opus';
  if (override) return override;
  const subtype = String(opts?.auditSubtype || '').trim().toLowerCase();
  const codeAudit = (effectiveKind === 'review' || effectiveKind === 'stop') && CODEX_AUDIT_SUBTYPES.has(subtype);
  if (CODEX_SPLIT_KINDS.has(effectiveKind) || codeAudit) {
    return opts?.codexAuthored === true ? 'carbon' : 'codex';
  }
  return 'opus';
}

export function resolveReviewerSpec(rawModel) {
  const norm = normalizeConcreteReviewerModel(rawModel);
  return REVIEWER_MODELS[norm] || REVIEWER_MODELS.opus;
}

export function isSelfOrHigherModel(reviewerKey, currentModelName) {
  // Gemini coordinators may dispatch an independent read-only Carbon worker.
  const norm = normalizeConcreteReviewerModel(reviewerKey) || normalizeReviewerModel(reviewerKey);
  if (norm === 'codex' || norm === 'split') return false;
  const m = String(currentModelName || '').trim();
  if (!m) return false;
  return /opus/i.test(m);
}

const GATE_RETRY_SLEEP_BUF =
  typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;

export function writeAtomicJson(filePath, obj) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
    if (process.platform === 'win32') {
      for (let attempt = 0; attempt < 6; attempt += 1) {
        try {
          fs.renameSync(tmp, filePath);
          break;
        } catch (err) {
          const code = err?.code;
          if ((code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') || attempt === 5) throw err;
          if (GATE_RETRY_SLEEP_BUF) {
            try {
              Atomics.wait(GATE_RETRY_SLEEP_BUF, 0, 0, 20);
            } catch {}
          }
        }
      }
    } else {
      fs.renameSync(tmp, filePath);
    }
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    throw err;
  }
}

export function loadPrefs(prefsPath) {
  const raw = readJsonSafe(prefsPath, {}) || {};
  const cpRaw = raw.opusGateCheckpoints && typeof raw.opusGateCheckpoints === 'object' ? raw.opusGateCheckpoints : {};
  let opusGateMode = ['off', 'semi', 'auto'].includes(raw.opusGateMode) ? raw.opusGateMode : DEFAULT_PREFS.opusGateMode;
  if (Number(raw.schema || 1) < 2 && raw.autonomyProfile === 'fleet' && opusGateMode === 'auto') {
    opusGateMode = 'semi';
  }
  return {
    opusGateMode,
    opusGateModel: normalizeReviewerModel(raw.opusGateModel),
    opusGateMinQuota5hPct: clampInt(raw.opusGateMinQuota5hPct, 5, 80, DEFAULT_PREFS.opusGateMinQuota5hPct),
    opusGateMinQuotaWeeklyPct: clampInt(raw.opusGateMinQuotaWeeklyPct, 5, 60, DEFAULT_PREFS.opusGateMinQuotaWeeklyPct),
    opusGateMaxAutoPerSession: clampInt(raw.opusGateMaxAutoPerSession, 1, 5, DEFAULT_PREFS.opusGateMaxAutoPerSession),
    opusGateCheckpoints: {
      plan: typeof cpRaw.plan === 'boolean' ? cpRaw.plan : true,
      risk: typeof cpRaw.risk === 'boolean' ? cpRaw.risk : true,
      debug: typeof cpRaw.debug === 'boolean' ? cpRaw.debug : true,
      stop: typeof cpRaw.stop === 'boolean' ? cpRaw.stop : true,
    },
    fleetDelegationEnabled:
      typeof raw.fleetDelegationEnabled === 'boolean'
        ? raw.fleetDelegationEnabled
        : DEFAULT_PREFS.fleetDelegationEnabled !== false,
    codexPluginEnabled: raw.codexPluginEnabled !== false,
    codexExecEnabled: raw.codexExecEnabled === true,
  };
}

export function resolveQuotaSnapshot(quotaPath) {
  const raw = readJsonSafe(quotaPath, null);
  const claude = raw?.claude ?? {};
  const gemini = raw?.gemini ?? {};
  const codex = raw?.codex ?? {};
  const toPct = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : null;
  };
  const codexFiveHourPct = toPct(codex.fiveHourRemainingPct);
  const codexWeeklyPct = toPct(codex.weeklyRemainingPct);
  return {
    codexPlanType: typeof raw?.codexPlanType === 'string' ? raw.codexPlanType.trim() || null : null,
    updatedAt: Number.isFinite(raw?.updatedAt) && raw.updatedAt > 0 ? raw.updatedAt : null,
    claude5hPct: toPct(claude.fiveHourRemainingPct),
    claudeWeeklyPct: toPct(claude.weeklyRemainingPct),
    gemini5hPct: toPct(gemini.fiveHourRemainingPct),
    geminiWeeklyPct: toPct(gemini.weeklyRemainingPct),
    codex5hPct: codexFiveHourPct,
    codexFiveHourPct,
    codexWeeklyPct,
  };
}

export function isCodexProHintEligible(
  prefs,
  quota,
  { now = Date.now(), maxAgeMs = 30 * 60 * 1000, minRemainingPct = 20 } = {}
) {
  if (prefs?.codexPluginEnabled === false || prefs?.codexExecEnabled !== true) return false;
  if (typeof quota?.codexPlanType !== 'string' || !/^pro/i.test(quota.codexPlanType)) return false;
  const { updatedAt, codexFiveHourPct, codexWeeklyPct } = quota;
  if (!Number.isFinite(updatedAt) || updatedAt <= 0 || !Number.isFinite(now) || now <= 0) return false;
  if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0 || !Number.isFinite(minRemainingPct)) return false;
  // Allow at most one minute of clock skew between the quota writer and hook.
  if (updatedAt > now + 60_000 || now - updatedAt > maxAgeMs) return false;
  const windows = [codexFiveHourPct, codexWeeklyPct].filter((pct) => pct != null);
  return windows.length > 0 && windows.every((pct) => Number.isFinite(pct) && pct >= minRemainingPct);
}

export function evaluateQuotaPolicy(prefs, quota, opts = {}) {
  const configuredModel = normalizeReviewerModel(prefs?.opusGateModel);
  const effectiveKind = resolveEffectiveCheckpointKind(configuredModel, opts?.kind, opts);
  const rawOverride = normalizeConcreteReviewerModel(opts?.overrideModel);
  const targetModel = configuredModel === 'split'
    ? resolveCheckpointReviewer(configuredModel, effectiveKind, opts)
    : rawOverride || configuredModel;
  const codexAuthored = opts?.codexAuthored === true;
  const baseSplitTarget =
    configuredModel === 'split' && targetModel === 'carbon'
      ? resolveCheckpointReviewer(configuredModel, effectiveKind, { auditSubtype: opts?.auditSubtype })
      : '';
  const authorOverride =
    baseSplitTarget === 'codex' && targetModel === 'carbon' && codexAuthored
      ? 'codex_authored'
      : '';
  const codexAuthoredFiles =
    codexAuthored && Array.isArray(opts?.codexAuthoredFiles)
      ? opts.codexAuthoredFiles.slice(0, 10)
      : [];
  const spec = resolveReviewerSpec(targetModel);
  const dispatchTool = spec.key === 'codex' ? 'codex_review' : 'swarm';

  if (spec.key === 'codex') {
    const pool5hPct = quota?.codexFiveHourPct ?? quota?.codex5hPct ?? null;
    const poolWeeklyPct = quota?.codexWeeklyPct ?? null;
    const codexExhausted =
      (pool5hPct !== null && pool5hPct <= 0) ||
      (poolWeeklyPct !== null && poolWeeklyPct <= 0);
    const healthy = !codexExhausted;
    const quotaBlocked = codexExhausted;
    const reason = codexExhausted ? 'codex_quota_exhausted' : '';
    return {
      healthy,
      quotaBlocked,
      useFallback: false,
      ...(reason ? { reason } : {}),
      configuredModel,
      effectiveKind,
      ...(codexAuthored ? { codexAuthored: true, codexAuthoredFiles } : {}),
      recommendedTier: 'high',
      reviewerModel: spec.key,
      effectiveModel: spec.key,
      recommendedModelId: spec.modelId,
      workerName: spec.workerName,
      dispatchTool,
      label: spec.label,
      quotaPool: 'codex',
      pool5hPct,
      poolWeeklyPct,
    };
  }
  const pool5hPct = (spec.pool === 'gemini' ? quota?.gemini5hPct : quota?.claude5hPct) ?? null;
  const poolWeeklyPct = (spec.pool === 'gemini' ? quota?.geminiWeeklyPct : quota?.claudeWeeklyPct) ?? null;
  const min5h = Number.isFinite(Number(prefs?.opusGateMinQuota5hPct))
    ? Number(prefs.opusGateMinQuota5hPct)
    : DEFAULT_PREFS.opusGateMinQuota5hPct;
  const minWeekly = Number.isFinite(Number(prefs?.opusGateMinQuotaWeeklyPct))
    ? Number(prefs.opusGateMinQuotaWeeklyPct)
    : DEFAULT_PREFS.opusGateMinQuotaWeeklyPct;
  const blocked5h = pool5hPct !== null && pool5hPct < min5h;
  const blockedWeekly = poolWeeklyPct !== null && poolWeeklyPct < minWeekly;
  const primaryHealthy = !blocked5h && !blockedWeekly;
  const quotaBlocked = !primaryHealthy;

  return {
    healthy: primaryHealthy,
    quotaBlocked,
    useFallback: false,
    ...(quotaBlocked ? { reason: 'quota_blocked' } : {}),
    configuredModel,
    effectiveKind,
    ...(authorOverride ? { authorOverride } : {}),
    ...(codexAuthored ? { codexAuthored: true, codexAuthoredFiles } : {}),
    recommendedTier: 'high',
    reviewerModel: spec.key,
    effectiveModel: spec.key,
    recommendedModelId: spec.modelId,
    workerName: spec.workerName,
    dispatchTool,
    label: spec.label,
    quotaPool: spec.pool,
    pool5hPct,
    poolWeeklyPct,
  };
}

export function resolvePaths(opts = {}) {
  const stateDir =
    opts.stateDir ||
    process.env.ANTI_CLAUDE_STATE_DIR ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'anti-claude');
  const conversationsDir =
    opts.conversationsDir ||
    process.env.ANTI_CLAUDE_CONVERSATIONS_DIR ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'conversations');
  return {
    stateDir,
    conversationsDir,
    prefsFile: opts.studioPrefsFile || path.join(stateDir, 'studio-prefs.json'),
    quotaFile: opts.quotaStateFile || path.join(stateDir, 'quota-state.json'),
    proposalsDir: opts.proposalsDir || path.join(stateDir, 'opus-gate-proposals'),
    pluginDataDir: opts.pluginDataDir || process.env.PLUGIN_DATA || path.join(stateDir, 'opus-gate-data'),
  };
}

/**
 * Execute a read-only callback against a SQLite database without leaving `-wal`/`-shm`
 * sidecar files on idle DBs (uses `?immutable=1` when neither sidecar exists).
 */
export function withReadOnlySqliteImmutable(dbPath, fn, { timeout = 30 } = {}) {
  if (!DatabaseSync || !dbPath || !fs.existsSync(dbPath)) return undefined;
  const hasSidecar =
    fs.existsSync(`${dbPath}-wal`) ||
    fs.existsSync(`${dbPath}-shm`) ||
    fs.existsSync(`${dbPath}-journal`);
  const runOnce = (location) => {
    let db = null;
    try {
      db = new DatabaseSync(location, { readOnly: true, timeout });
      return fn(db);
    } finally {
      try {
        db?.close();
      } catch {}
    }
  };
  if (!hasSidecar) {
    const immLoc = pathToFileURL(dbPath);
    immLoc.searchParams.set('immutable', '1');
    try {
      return runOnce(immLoc);
    } catch {
      return runOnce(dbPath);
    }
  }
  return runOnce(dbPath);
}
