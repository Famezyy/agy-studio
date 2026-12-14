/**
 * Daemon-side Opus Gate Service:
 * - Persists sanitized reviewer quota snapshots (`quota-state.json`) synced from UI
 * - Reads/CAS-dismisses per-conversation Opus checkpoint proposals (`opus-gate-proposals/<cid>.json`)
 * - Builds compact, evidence-first Swarm briefs
 * - Idempotently syncs/removes the native `maga-opus-gate` Antigravity plugin
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  HOME,
  OPUS_GATE_PROPOSALS_DIR,
  QUOTA_STATE_FILE,
  STATE_DIR,
  readJsonOrFallback,
  writeAtomicUtf8,
} from '../../core/daemon/env.mjs';
import {
  getDatabaseSync,
  inspectSqliteFiles,
  withReadOnlySqlite,
} from '../../core/shared/sqlite.mjs';
import { checkOpusBudget } from './opus-budget.mjs';
import { resolveCanonicalRpcAction } from '../shared/rpc-contract.mjs';
import { auditTestDiffAntiCheat } from './test-anticheat.mjs';
import { parseProtoFieldsLast as parseProtoFields } from '../../core/shared/proto-wire.mjs';

const subagentDbCache = new Map(); // dbPath -> { stamp, value }
const MAX_SUBAGENT_DB_CACHE = 256;

export function clearSubagentDbCache() {
  subagentDbCache.clear();
}

/**
 * Checks whether a conversation ID belongs to a child/subagent session by inspecting
 * its read-only SQLite `trajectory_metadata_blob` (`parentId` field 5 / `rootId` field 6).
 * Uses UNC-safe read-only SQLite access and an mtime/sidecar-stamped LRU cache (including
 * non-transient negative reads) so repeated maintenance/inbox ticks avoid re-opening unchanged DBs.
 */
export function isSubagentConversationFromDb(cid, opts = {}) {
  const safeCid = typeof cid === 'string' ? cid.trim() : '';
  const dbCtor = opts.DatabaseSyncImpl || getDatabaseSync();
  if (!safeCid || !SAFE_CID_RE.test(safeCid) || !dbCtor) return false;
  const conversationsDir =
    opts.conversationsDir ||
    process.env.ANTI_CLAUDE_CONVERSATIONS_DIR ||
    path.join(HOME, '.gemini', 'antigravity', 'conversations');
  const dbPath = path.join(conversationsDir, `${path.basename(safeCid)}.db`);
  const meta = inspectSqliteFiles(dbPath);
  if (!meta) {
    subagentDbCache.delete(dbPath);
    return false;
  }
  const cached = subagentDbCache.get(dbPath);
  if (cached && cached.stamp === meta.stamp) {
    subagentDbCache.delete(dbPath);
    subagentDbCache.set(dbPath, cached);
    return cached.value;
  }

  let isChild = false;
  let cacheable = true;
  try {
    isChild = withReadOnlySqlite(
      dbPath,
      (db) => {
        const row = db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get();
        if (!row?.data) return false;
        const metaFields = parseProtoFields(row.data);
        const parentVal = metaFields.get(5);
        const rootVal = metaFields.get(6);
        const parentId = parentVal instanceof Uint8Array ? Buffer.from(parentVal).toString('utf8').trim() : '';
        const rootId = rootVal instanceof Uint8Array ? Buffer.from(rootVal).toString('utf8').trim() : '';
        return Boolean(parentId || (rootId && rootId !== safeCid));
      },
      {
        timeoutMs: 30,
        platform: opts.platform,
        forceTempCopy: opts.forceTempCopy,
        DatabaseSyncImpl: dbCtor,
      }
    );
  } catch (err) {
    const msg = String(err?.message || '').toLowerCase();
    const code = String(err?.code || '').toUpperCase();
    if (code === 'ERR_SQLITE_BUSY' || /database is locked|busy/i.test(msg)) {
      cacheable = false;
    }
    isChild = false;
  }

  if (cacheable) {
    subagentDbCache.delete(dbPath);
    subagentDbCache.set(dbPath, { stamp: meta.stamp, value: isChild });
    if (subagentDbCache.size > MAX_SUBAGENT_DB_CACHE) {
      const oldest = subagentDbCache.keys().next().value;
      if (oldest !== undefined) subagentDbCache.delete(oldest);
    }
  }
  return isChild;
}
import {
  buildPinnedHooksJsonForPlugin,
  extractPluginHookNodeBin,
  getPluginTargetDir as resolveManagedPluginTargetDir,
  isPluginInstalled,
  syncManagedPlugin,
  verifyPluginHookNodeRuntime,
} from './plugin-sync.mjs';
import { loadStudioPrefs } from '../../core/daemon/prefs-bundle.mjs';
import { resolveLocalProjectDir } from '../../core/daemon/projects.mjs';

const SAFE_CID_RE = /^[A-Za-z0-9_-]{4,128}$/;
const PROPOSAL_TTL_MS = 30 * 60 * 1000;
const MAX_PROPOSAL_FILES = 32;
const MAX_PROPOSAL_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_DIFF_SNIPPET_LINES = 250;
const MAX_DIFF_SNIPPET_CHARS = 12_000;
const PLUGIN_NAME = 'maga-opus-gate';
const REQUIRED_PLUGIN_FILES = [
  'plugin.json',
  'hooks.json',
  'hooks/gate-check.mjs',
  'hooks/lib/git-landing.mjs',
  'hooks/lib/core.gen.mjs',
  'hooks/lib/escalation.mjs',
  'hooks/lib/wait-estimator.mjs',
  'hooks/lib/fleet-nudges.mjs',
  'hooks/lib/child-budget.mjs',
  'hooks/lib/quota-probe.mjs',
  'hooks/lib/proposal-builder.mjs',
  'hooks/lib/conversation-state.mjs',
  'hooks/lib/gate-preflight.mjs',
  'hooks/roles/review-gate.mjs',
  'hooks/roles/fleet-nudges.mjs',
  'hooks/roles/escalation.mjs',
  'hooks/roles/subagent-wait.mjs',
  'hooks/roles/swarm-model-guard.mjs',
  'hooks/roles/plan-license.mjs',
  'hooks/roles/fleet-guards.mjs',
];
const OPUS_GATE_PLUGIN_FILES = [...REQUIRED_PLUGIN_FILES, 'rules/AGENTS.md', 'skills/opus-gate/SKILL.md'];
const EXECUTABLE_PLUGIN_FILES = new Set(['hooks/gate-check.mjs']);

function clampPct(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n * 10) / 10));
}

function cleanSec(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

function sanitizePool(rawPool, includeResets = false) {
  const src = rawPool && typeof rawPool === 'object' ? rawPool : {};
  const base = {
    fiveHourRemainingPct: clampPct(src.fiveHourRemainingPct),
    weeklyRemainingPct: clampPct(src.weeklyRemainingPct),
  };
  if (includeResets) {
    base.fiveHourResetSec = cleanSec(src.fiveHourResetSec);
    base.weeklyResetSec = cleanSec(src.weeklyResetSec);
  }
  return base;
}

function sanitizeInlineText(str, maxLen = 220) {
  return String(str || '')
    .replace(/`/g, "'")
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLen);
}

function sanitizePathSafe(str) {
  return String(str || '')
    .replace(/\\/g, '/')
    .replace(/[`'"\r\n\t\u0000-\u001F\u007F]/g, '')
    .replace(/[^\w./@:+-]/g, '_')
    .slice(0, 220);
}

function sanitizeQuotaState(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    schema: 1,
    updatedAt: Number(src.updatedAt) > 0 ? Math.floor(Number(src.updatedAt)) : Date.now(),
    tierName: typeof src.tierName === 'string' ? src.tierName.trim().slice(0, 64) : '',
    claude: sanitizePool(src.claude, true),
    gemini: sanitizePool(src.gemini, true),
    codex: sanitizePool(src.codex, true),
    codexPlanType: typeof src.codexPlanType === 'string' ? src.codexPlanType.trim().slice(0, 32) : '',
  };
}

export function loadQuotaState(opts = {}) {
  const quotaFile = opts.quotaStateFile || QUOTA_STATE_FILE;
  const raw = readJsonOrFallback(quotaFile, null);
  return raw ? sanitizeQuotaState(raw) : null;
}

export function saveQuotaState(payload, opts = {}) {
  const quotaFile = opts.quotaStateFile || QUOTA_STATE_FILE;
  const next = sanitizeQuotaState(payload);
  fs.mkdirSync(path.dirname(quotaFile), { recursive: true });
  writeAtomicUtf8(quotaFile, `${JSON.stringify(next, null, 2)}\n`);
  return { ok: true, quotaState: next };
}

function getProposalsDir(opts = {}) {
  return opts.proposalsDir || OPUS_GATE_PROPOSALS_DIR;
}

function getProposalFilePath(cid, opts = {}) {
  const safe = typeof cid === 'string' ? cid.trim() : '';
  if (!SAFE_CID_RE.test(safe)) return '';
  return path.join(getProposalsDir(opts), `${path.basename(safe)}.json`);
}

function pruneProposalsDir(dir) {
  try {
    if (!dir || !fs.existsSync(dir)) return;
    const now = Date.now();
    const alive = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      const full = path.join(dir, ent.name);
      try {
        const st = fs.statSync(full);
        if (now - st.mtimeMs > MAX_PROPOSAL_AGE_MS) {
          fs.rmSync(full, { force: true });
        } else {
          alive.push({ full, mtimeMs: st.mtimeMs });
        }
      } catch {}
    }
    if (alive.length > MAX_PROPOSAL_FILES) {
      alive.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const item of alive.slice(0, alive.length - MAX_PROPOSAL_FILES)) {
        try {
          fs.rmSync(item.full, { force: true });
        } catch {}
      }
    }
  } catch {}
}

export function readOpusGateProposal(cid, opts = {}) {
  const filePath = getProposalFilePath(cid, opts);
  if (!filePath) return null;
  const raw = readJsonOrFallback(filePath, null);
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
}

export function writeOpusGateProposal(cid, proposal, opts = {}) {
  const filePath = getProposalFilePath(cid, opts);
  if (!filePath || !proposal || typeof proposal !== 'object') return false;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  writeAtomicUtf8(filePath, `${JSON.stringify(proposal, null, 2)}\n`);
  pruneProposalsDir(path.dirname(filePath));
  return true;
}

function readActiveProposal(cid, opts = {}, now = Date.now()) {
  const entry = readOpusGateProposal(cid, opts);
  if (!entry || entry.dismissed === true) return null;
  if (now - Number(entry.ts || 0) >= PROPOSAL_TTL_MS) return null;
  return entry;
}

function getPluginTargetDir(opts = {}) {
  return resolveManagedPluginTargetDir(PLUGIN_NAME, opts);
}

export function isOpusGatePluginInstalled(opts = {}) {
  return isPluginInstalled(PLUGIN_NAME, REQUIRED_PLUGIN_FILES, opts);
}

export function buildPinnedOpusGateHooksJson(rawText, nodeBin = process.execPath) {
  return buildPinnedHooksJsonForPlugin(PLUGIN_NAME, rawText, nodeBin);
}

export function extractOpusGateHookNodeBin(hooksObj) {
  return extractPluginHookNodeBin(PLUGIN_NAME, hooksObj);
}

export function verifyOpusGateHookNodeRuntime(opts = {}) {
  return verifyPluginHookNodeRuntime(PLUGIN_NAME, {}, opts);
}

export function syncOpusGatePlugin({ remove = false } = {}, opts = {}) {
  return syncManagedPlugin(
    {
      pluginName: PLUGIN_NAME,
      pluginFiles: OPUS_GATE_PLUGIN_FILES,
      requiredFiles: REQUIRED_PLUGIN_FILES,
      executableFiles: EXECUTABLE_PLUGIN_FILES,
      remove,
    },
    opts
  );
}

export function getOpusGateStatus(payload = {}, opts = {}) {
  const cid = typeof payload?.cascadeId === 'string' ? payload.cascadeId.trim() : '';
  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const prefs = opts.studioPrefs || loadStudioPrefs(opts);
  const pluginDir = getPluginTargetDir(opts);
  const pluginInstalled = isOpusGatePluginInstalled(opts);
  const quotaState = loadQuotaState(opts);
  const isSubagent =
    Boolean(payload?.isSubagent) ||
    Boolean(typeof payload?.parentConversationId === 'string' && payload.parentConversationId.trim()) ||
    Boolean(cid && SAFE_CID_RE.test(cid) && isSubagentConversationFromDb(cid, opts));
  const rawProp = !isSubagent && cid && SAFE_CID_RE.test(cid) ? readActiveProposal(cid, opts, now) : null;
  const claudeBudget = checkOpusBudget(quotaState, {
    minWeeklyFloorPct: prefs?.opusGateMinQuotaWeeklyPct ?? 15,
  });
  const configuredModel = normalizeReviewerModel(prefs?.opusGateModel, 'opus');
  const primaryConcrete = resolveCheckpointReviewer(configuredModel, 'review');
  const primaryLive = evaluateLivePoolQuota(prefs, quotaState, primaryConcrete);
  let proposal = rawProp;
  if (rawProp) {
    const proposalReviewer =
      configuredModel === 'split'
        ? resolveCheckpointReviewer('split', rawProp.kind || 'review', rawProp)
        : configuredModel;
    const live = evaluateLivePoolQuota(prefs, quotaState, proposalReviewer, rawProp);
    proposal = {
      ...rawProp,
      escalationRung: Number(rawProp.escalationRung || 0),
      recommendBoost: Boolean(rawProp.recommendBoost),
      errorSig: rawProp.errorSig || rawProp.lastErrorSig || '',
      errorSigCount: Number(rawProp.errorSigCount || rawProp.consecutiveErrors || 0),
      configuredModel,
      reviewerModel: live.reviewerModel,
      effectiveModel: live.reviewerModel,
      recommendedModelId: live.recommendedModelId,
      recommendedTier: 'high',
      workerName: live.workerName,
      dispatchTool: live.dispatchTool,
      quotaPool: live.quotaPool,
      pool5hPct: live.fiveHourPct,
      poolWeeklyPct: live.weeklyPct,
      claude5hPct: quotaState?.claude?.fiveHourRemainingPct ?? rawProp.claude5hPct ?? null,
      claudeWeeklyPct: quotaState?.claude?.weeklyRemainingPct ?? rawProp.claudeWeeklyPct ?? null,
      gemini5hPct: quotaState?.gemini?.fiveHourRemainingPct ?? rawProp.gemini5hPct ?? null,
      geminiWeeklyPct: quotaState?.gemini?.weeklyRemainingPct ?? rawProp.geminiWeeklyPct ?? null,
      codex5hPct: quotaState?.codex?.fiveHourRemainingPct ?? rawProp.codex5hPct ?? null,
      codexWeeklyPct: quotaState?.codex?.weeklyRemainingPct ?? rawProp.codexWeeklyPct ?? null,
      quotaBlocked: live.quotaBlocked,
      useFallback: false,
      fallbackAvailable: false,
      fallbackModel: null,
      fallbackModelId: '',
      fallbackWorkerName: '',
      fallbackFrom: '',
    };
  }
  return {
    ok: true,
    pluginInstalled,
    pluginDir,
    quotaState,
    configuredModel,
    budgetAdvice: {
      claudeBudget,
      carbonAvailable: false,
      useFallback: false,
      fallbackModel: null,
      configuredModel,
      effectiveModel: primaryLive.reviewerModel,
      quotaBlocked: primaryLive.quotaBlocked,
      recommendedModelId: primaryLive.recommendedModelId,
    },
    proposal,
  };
}

export function dismissOpusGateProposal(payload = {}, opts = {}) {
  const cid = typeof payload?.cascadeId === 'string' ? payload.cascadeId.trim() : '';
  if (!cid || !SAFE_CID_RE.test(cid)) {
    return { ok: false, error: 'invalid_cascade_id' };
  }
  const cur = readOpusGateProposal(cid, opts);
  if (!cur) {
    return { ok: true, cascadeId: cid, matched: false, currentPresent: false };
  }
  const curHash = String(cur.diffHash || '').trim();
  const curTs = Number(cur.ts || 0);
  const expectedHash = typeof payload?.diffHash === 'string' ? payload.diffHash.trim() : '';
  const expectedTs = Number(payload?.ts || 0);
  const currentActive = cur.dismissed !== true;
  if (expectedHash) {
    if (curHash !== expectedHash) {
      return { ok: true, cascadeId: cid, matched: false, currentPresent: currentActive };
    }
    if (expectedTs > 0 && curTs > 0 && curTs !== expectedTs) {
      return { ok: true, cascadeId: cid, matched: false, currentPresent: currentActive };
    }
  } else if (expectedTs > 0) {
    if (curTs !== expectedTs) {
      return { ok: true, cascadeId: cid, matched: false, currentPresent: currentActive };
    }
  } else if (payload?.strictCas) {
    if (curHash || curTs > 0) {
      return { ok: true, cascadeId: cid, matched: false, currentPresent: currentActive };
    }
  }
  writeOpusGateProposal(
    cid,
    {
      ...cur,
      dismissed: true,
      dismissedDiffHash: curHash || expectedHash || '',
    },
    opts
  );
  return { ok: true, cascadeId: cid, matched: true };
}

function execGitBriefAsync(absDir, args) {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-C', absDir, ...args],
      {
        timeout: 1500,
        maxBuffer: 192 * 1024,
        windowsHide: true,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
        encoding: 'utf8',
      },
      (err, stdout) => resolve(err ? '' : String(stdout || '').trim())
    );
  });
}

const REVIEWER_MODELS = Object.freeze({
  opus: Object.freeze({
    key: 'opus',
    modelId: 'claude-opus-5-5-high',
    workerName: 'review-opus',
    label: 'Claude Opus 5.5 (High)',
    shortLabel: 'Opus High',
    pool: 'claude',
    poolLabel: 'Claude',
  }),
  carbon: Object.freeze({
    key: 'carbon',
    modelId: 'gemini-4-carbon-high',
    workerName: 'review-carbon',
    label: 'Gemini 4 Carbon (High)',
    shortLabel: 'Carbon High',
    pool: 'gemini',
    poolLabel: 'Gemini',
  }),
  codex: Object.freeze({
    key: 'codex',
    modelId: 'codex-cli',
    workerName: 'codex_review',
    label: 'Codex CLI (Read-Only)',
    shortLabel: 'Codex',
    pool: 'codex',
    poolLabel: 'Codex',
  }),
});

const SPLIT_CODEX_KINDS = new Set(['risk', 'debug', 'diff', 'release', 'code_audit']);
const SPLIT_OPUS_KINDS = new Set(['plan', 'brainstorm', 'architect', 'ui-review']);
const SPLIT_CODEX_SUBTYPES = new Set(['diff', 'release', 'code_audit', 'risk']);
const UI_ONLY_EXT_RE = /\.(?:css|scss|sass|less|styl|tsx|jsx|vue|svelte|html)$/i;

export function normalizeReviewerModel(raw, fallback = 'opus') {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === 'codex') return 'codex';
  if (s === 'split') return 'split';
  if (s === 'opus' || s === 'carbon') return 'opus';
  return fallback === 'codex' || fallback === 'split' ? fallback : 'opus';
}

export function normalizeConcreteReviewerModel(raw) {
  const key = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return Object.hasOwn(REVIEWER_MODELS, key) ? key : '';
}

function isCodexDeadlock(state) {
  return state?.codexEscalationRequired === true || state?.consecutiveCodexRevises >= 2;
}

export function resolveCheckpointReviewer(configuredModel, kind = 'review', opts = {}) {
  const mode = normalizeReviewerModel(configuredModel, 'opus');
  if (mode !== 'split') return mode;
  const override = normalizeConcreteReviewerModel(opts?.overrideModel);
  if (override === 'opus' || isCodexDeadlock(opts)) return 'opus';
  const k = typeof kind === 'string' ? kind.trim().toLowerCase() : 'review';
  if (SPLIT_OPUS_KINDS.has(k)) return 'opus';
  if (k === 'risk' && Array.isArray(opts?.changedRelPaths)) {
    const paths = opts.changedRelPaths.map((p) => String(p || '').trim()).filter(Boolean);
    if (paths.length && paths.every((p) => UI_ONLY_EXT_RE.test(p))) return 'opus';
  }
  if (override) return override;
  // Older split proposals recorded Opus alongside the authorship marker.
  if (opts?.authorOverride === 'codex_authored') return 'carbon';
  const concrete =
    normalizeConcreteReviewerModel(opts?.reviewerModel) || normalizeConcreteReviewerModel(opts?.effectiveModel);
  if (concrete) return concrete;
  const rawSubtype = typeof opts === 'string' ? opts : opts?.auditSubtype;
  const subtype = typeof rawSubtype === 'string' ? rawSubtype.trim().toLowerCase() : '';
  const codeAudit = (k === 'review' || k === 'stop' || !k) && SPLIT_CODEX_SUBTYPES.has(subtype);
  if (SPLIT_CODEX_KINDS.has(k) || codeAudit) {
    return opts?.codexAuthored === true ? 'carbon' : 'codex';
  }
  return 'opus';
}

export function resolveReviewerSpec(rawModel, kind = 'review', opts = {}) {
  const key = normalizeConcreteReviewerModel(rawModel) || resolveCheckpointReviewer(rawModel, kind, opts);
  return REVIEWER_MODELS[key] || REVIEWER_MODELS.opus;
}

function evaluateLivePoolQuota(prefs, quotaState, reviewerKey, proposal = null) {
  const spec = resolveReviewerSpec(reviewerKey);
  const pool = quotaState?.[spec.pool];
  const samePool = proposal?.quotaPool === spec.pool;
  const fiveHourPct =
    pool?.fiveHourRemainingPct ?? (samePool ? proposal.pool5hPct : null) ?? proposal?.[`${spec.pool}5hPct`] ?? null;
  const weeklyPct =
    pool?.weeklyRemainingPct ?? (samePool ? proposal.poolWeeklyPct : null) ?? proposal?.[`${spec.pool}WeeklyPct`] ?? null;
  const min5h = Number(prefs?.opusGateMinQuota5hPct ?? 20);
  const minWeekly = Number(prefs?.opusGateMinQuotaWeeklyPct ?? 15);
  const quotaBlocked = fiveHourPct === null && weeklyPct === null
    ? samePool && Boolean(proposal.quotaBlocked)
    : spec.key === 'codex'
      ? (fiveHourPct !== null && fiveHourPct <= 0) || (weeklyPct !== null && weeklyPct <= 0)
      : (fiveHourPct !== null && fiveHourPct < min5h) || (weeklyPct !== null && weeklyPct < minWeekly);
  return {
    reviewerModel: spec.key,
    recommendedModelId: spec.modelId,
    recommendedTier: 'high',
    workerName: spec.workerName,
    dispatchTool: spec.key === 'codex' ? 'codex_review' : 'swarm',
    quotaPool: spec.pool,
    fiveHourPct,
    weeklyPct,
    quotaBlocked,
  };
}

function resolveVerifiedWorkspaceDir(candidate, allowAnyDir = false) {
  const s = typeof candidate === 'string' ? candidate.trim() : '';
  if (!s) return '';
  return resolveLocalProjectDir(s) || (allowAnyDir && fs.existsSync(s) ? path.resolve(s) : '');
}

function boundDiffSnippet(rawDiff) {
  if (!rawDiff) return '';
  const lines = String(rawDiff).split(/\r?\n/).slice(0, MAX_DIFF_SNIPPET_LINES);
  let joined = lines.join('\n');
  if (joined.length > MAX_DIFF_SNIPPET_CHARS) {
    joined = `${joined.slice(0, MAX_DIFF_SNIPPET_CHARS)}\n... [truncated]`;
  }
  return joined.replace(/```/g, "'''");
}

export async function buildOpusHandoffBrief(payload = {}, opts = {}) {
  const cid = typeof payload?.cascadeId === 'string' ? payload.cascadeId.trim() : '';
  const rawKind = typeof payload?.kind === 'string' ? payload.kind.trim().toLowerCase() : '';
  const note = sanitizeInlineText(payload?.note || '', 500);
  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const prefs = opts.studioPrefs || loadStudioPrefs(opts);
  const quotaState = loadQuotaState(opts);
  const prop = cid && SAFE_CID_RE.test(cid) ? readActiveProposal(cid, opts, now) : null;

  const kind = rawKind || prop?.kind || 'review';
  const auditSubtype =
    typeof payload?.auditSubtype === 'string' && payload.auditSubtype.trim()
      ? payload.auditSubtype.trim().toLowerCase()
      : typeof prop?.auditSubtype === 'string'
        ? prop.auditSubtype.trim().toLowerCase()
        : '';
  const configuredModel = normalizeReviewerModel(prefs?.opusGateModel, 'opus');
  const claudeBudget = checkOpusBudget(quotaState, {
    minWeeklyFloorPct: prefs?.opusGateMinQuotaWeeklyPct ?? 15,
  });
  const matchingProp = !rawKind || rawKind === String(prop?.kind || '').trim().toLowerCase() ? prop : null;
  // Carbon is a concrete split reviewer. Legacy standalone Carbon requests still migrate to Opus.
  const requested = normalizeConcreteReviewerModel(payload?.model);
  const mode = configuredModel === 'split' ? 'split' : normalizeReviewerModel(payload?.model, configuredModel);
  const proposalOpts = { ...matchingProp };
  if (!payload?.overrideModel && (payload?.codexAuthored === true ||
      (typeof payload?.auditSubtype === 'string' && payload.auditSubtype.trim()))) {
    delete proposalOpts.reviewerModel;
    delete proposalOpts.effectiveModel;
  }
  const selectedModel = resolveCheckpointReviewer(mode, kind, {
    ...proposalOpts,
    auditSubtype,
    codexEscalationRequired: isCodexDeadlock(matchingProp) || isCodexDeadlock(payload),
    overrideModel: payload?.overrideModel || matchingProp?.overrideModel || requested,
    authorOverride: matchingProp?.authorOverride || payload?.authorOverride,
    codexAuthored: matchingProp?.codexAuthored === true || payload?.codexAuthored === true,
    changedRelPaths: matchingProp?.changedRelPaths || payload?.changedRelPaths,
  });
  const spec = resolveReviewerSpec(selectedModel);
  const liveSelected = evaluateLivePoolQuota(prefs, quotaState, selectedModel, matchingProp);
  const recommendedTier = 'high';
  const recommendedModelId = spec.modelId;

  const absDir =
    resolveVerifiedWorkspaceDir(prop?.worktreeRoot, opts.allowAnyDir) ||
    resolveVerifiedWorkspaceDir(payload?.dirPath, opts.allowAnyDir) ||
    '';

  const safeHighRisk = Array.isArray(prop?.highRiskFiles)
    ? prop.highRiskFiles.map((f) => sanitizePathSafe(f)).filter(Boolean).slice(0, 8)
    : [];
  const safePlanFiles = Array.isArray(prop?.planFiles)
    ? prop.planFiles.map((f) => sanitizePathSafe(f)).filter(Boolean).slice(0, 5)
    : [];

  let statusText = '';
  let diffStat = '';
  let diffSnippet = '';
  let baseRef = '';
  if (absDir) {
    const safeRelPaths = safeHighRisk.filter((p) => !path.isAbsolute(p) && !p.startsWith('..'));
    const diffArgs = safeRelPaths.length
      ? ['diff', 'HEAD', '-U3', '--', ...safeRelPaths]
      : ['diff', 'HEAD', '-U3'];
    const [curBranch, headSha, st, ds, dSnip] = await Promise.all([
      execGitBriefAsync(absDir, ['rev-parse', '--abbrev-ref', 'HEAD']),
      execGitBriefAsync(absDir, ['rev-parse', '--verify', '--quiet', 'HEAD']),
      execGitBriefAsync(absDir, ['status', '--short']),
      execGitBriefAsync(absDir, ['diff', 'HEAD', '--stat']),
      execGitBriefAsync(absDir, diffArgs),
    ]);
    statusText = st;
    diffStat = ds;
    diffSnippet = dSnip;
    const candidates =
      curBranch && curBranch !== 'main' && curBranch !== 'master'
        ? ['main', 'master', '@{upstream}']
        : ['@{upstream}'];
    for (const cand of candidates) {
      const sha = await execGitBriefAsync(absDir, ['rev-parse', '--verify', '--quiet', cand]);
      if (sha && (!headSha || sha !== headSha)) {
        baseRef = cand;
        break;
      }
    }
    if (!diffSnippet && baseRef) {
      const branchRange = `${baseRef}...HEAD`;
      const branchDiffArgs = safeRelPaths.length
        ? ['diff', '-U3', branchRange, '--', ...safeRelPaths]
        : ['diff', '-U3', branchRange, '--'];
      const [branchStat, branchSnippet] = await Promise.all([
        execGitBriefAsync(absDir, ['diff', '--stat', branchRange, '--']),
        execGitBriefAsync(absDir, branchDiffArgs),
      ]);
      if (!diffStat && branchStat) diffStat = branchStat;
      if (branchSnippet) diffSnippet = branchSnippet;
    }
  }

  let antiCheatDiff = '';
  if (absDir) {
    let antiCheatBase = 'HEAD';
    if (baseRef) {
      const mb = await execGitBriefAsync(absDir, ['merge-base', baseRef, 'HEAD']);
      if (mb) antiCheatBase = mb;
    }
    antiCheatDiff = await execGitBriefAsync(absDir, [
      '-c',
      'core.quotePath=false',
      'diff',
      antiCheatBase,
      '-U1',
      '--no-color',
      '-M',
      '--',
      ':(glob)**/*.test.*',
      ':(glob)**/*.spec.*',
      '.githooks',
      '.agents',
      'studio/plugin/maga-git-workflow',
      'AGENTS.md',
      'GEMINI.md',
    ]);
  }
  if (!antiCheatDiff) antiCheatDiff = diffSnippet;

  const antiCheat = antiCheatDiff
    ? auditTestDiffAntiCheat(antiCheatDiff)
    : { ok: true, passed: true, stats: { assertionsAdded: 0, assertionsRemoved: 0, testFilesTouched: 0 }, violations: [] };

  const scopeLines = [];
  if (absDir) scopeLines.push(`- Active Worktree: \`${sanitizePathSafe(absDir)}\``);
  scopeLines.push(
    `- Gate Kind: \`${sanitizeInlineText(kind, 32)}\` (target model: \`${spec.modelId}\`)`
  );
  if (prop?.reason) scopeLines.push(`- Trigger Reason: ${sanitizeInlineText(prop.reason, 220)}`);
  if (safeHighRisk.length > 0) {
    scopeLines.push(`- High-Risk Files: ${safeHighRisk.map((f) => `\`${f}\``).join(', ')}`);
  }
  if (safePlanFiles.length > 0) {
    scopeLines.push(`- Plan / Design Artifacts: ${safePlanFiles.map((f) => `\`${f}\``).join(', ')}`);
  }
  if (antiCheat && !antiCheat.passed) {
    const summaryAlerts = antiCheat.violations
      .slice(0, 6)
      .map((v) => `[${v.code}] ${sanitizeInlineText(v.detail, 120)}`)
      .join(' | ');
    scopeLines.push(`- Test Anti-Cheat Alerts (${antiCheat.violations.length}): ${summaryAlerts}`);
  }
  if (Number(prop?.consecutiveErrors) > 0) {
    const safeSig = prop?.lastErrorSig ? ` (${sanitizeInlineText(prop.lastErrorSig, 160)})` : '';
    scopeLines.push(`- Consecutive Tool Errors: ${prop.consecutiveErrors}${safeSig}`);
  }
  if (note) scopeLines.push(`- User Note: ${note}`);
  if (statusText) {
    scopeLines.push(`- Git Status:\n\`\`\`text\n${statusText.split(/\r?\n/).slice(0, 20).join('\n')}\n\`\`\``);
  }
  if (diffStat) {
    scopeLines.push(`- Diff Summary:\n\`\`\`text\n${diffStat.split(/\r?\n/).slice(0, 20).join('\n')}\n\`\`\``);
  }
  const boundedDiff = boundDiffSnippet(diffSnippet);
  if (boundedDiff) {
    scopeLines.push(`- Diff Snippet (<= ${MAX_DIFF_SNIPPET_LINES} lines):\n\`\`\`diff\n${boundedDiff}\n\`\`\``);
  }
  const scopeBlock = scopeLines.join('\n');

  let relatedClaimsBlock = '';
  if (cid && SAFE_CID_RE.test(cid)) {
    const vetoLines = readSessionVetoGuardrails(cid, opts, 3);
    if (vetoLines.length > 0) {
      relatedClaimsBlock = [
        '',
        '## Active Session Veto Anchors (Verify Against Diff)',
        ...vetoLines.map((v) => `- ${v}`),
      ].join('\n');
    }
  }

  const falsificationBullet =
    `- Prioritize: (a) what real-environment observation would falsify the riskiest boundary assumption, (b) silent outside-diff host/data omissions, and (c) inspecting live probe/screenshot/pulse evidence when present rather than relying only on diff and unit-test counts.`;
  const swarmPrompt =
    spec.key === 'codex'
      ? [
          `[MAGA Review Gate · ${sanitizeInlineText(kind, 32)}] Please invoke the read-only \`codex_review\` MCP tool from \`maga-codex\` (NOT \`swarm\`) to perform a ${spec.label} checkpoint review.`,
          `- Pass concise goal/diff context, keep the review strictly read-only, and verify findings directly against raw diff & test output.`,
          falsificationBullet,
          `- Summarize the returned Verdict (\`APPROVE\` / \`REVISE\` / \`HOLD\`) and P0/P1/P2 findings (\`file:line\`).`,
          '',
          '### Gate Context',
          scopeBlock,
          relatedClaimsBlock,
        ]
          .filter(Boolean)
          .join('\n')
      : [
          `[MAGA Review Gate · ${sanitizeInlineText(kind, 32)}] Please load the \`opus-gate\` skill and delegate a compact, read-only ${spec.label} checkpoint review via \`swarm\` using worker \`${spec.workerName}\` with \`model: "${spec.modelId}"\`.`,
          `- Only use \`fork: "coordinator"\` if \`${sanitizeInlineText(kind, 32)}\` is \`debug\` escalation; otherwise omit \`fork\` to keep context compact.`,
          `- Instruct \`${spec.workerName}\` to inspect strictly read-only using batched parallel reads/checks within **<= 3 batched read/verify turns + 1 \`post_message\` turn**, never run \`npm test\` / \`node --test\` / \`/tmp\` probe scripts or write/edit files, keep output under **500 words**, verify directly against raw diff & test output (Escape Valve: read at most <= 2 extra files ONLY if claims contradict raw diff), and post \`@coordinator [done]\` with Verdict (\`APPROVE\` / \`REVISE\` / \`HOLD\`) and P0/P1/P2 findings (\`file:line\`).`,
          `- Keep \`${spec.workerName}\` warm in \`waiting\` state across revisions and send follow-up deltas via \`swarm\` \`send\` — never \`kill\` on intermediate \`REVISE\`/\`HOLD\`; only \`kill\` after final \`APPROVE\` or when abandoning.`,
          falsificationBullet,
          '',
          '### Gate Context',
          scopeBlock,
          relatedClaimsBlock,
        ]
          .filter(Boolean)
          .join('\n');

  return {
    ok: true,
    kind,
    configuredModel,
    reviewerModel: spec.key,
    effectiveModel: spec.key,
    workerName: spec.workerName,
    dispatchTool: liveSelected.dispatchTool,
    quotaPool: spec.pool,
    recommendedTier,
    recommendedModelId,
    quotaBlocked: liveSelected.quotaBlocked,
    useFallback: false,
    fallbackModel: null,
    fallbackFrom: '',
    antiCheat: { available: Boolean(antiCheatDiff), ...antiCheat },
    budgetDecision: claudeBudget,
    quotaState,
    swarmPrompt,
  };
}

function readSessionVetoGuardrails(cid, opts = {}, maxItems = 3) {
  const safeCid = typeof cid === 'string' && SAFE_CID_RE.test(cid.trim()) ? path.basename(cid.trim()) : '';
  if (!safeCid) return [];
  const stateDir = opts.stateDir || STATE_DIR;
  const defaultAg = path.join(HOME, '.gemini', 'antigravity');
  const antigravityDir = path.resolve(
    opts.antigravityDir ||
      process.env.ANTI_CLAUDE_ANTIGRAVITY_DIR ||
      (opts.stateDir ? path.dirname(path.resolve(stateDir)) : defaultAg)
  );
  const candidates = [
    ...(opts.pluginDataDir
      ? [
          path.join(opts.pluginDataDir, 'sessions', `${safeCid}.md`),
          path.join(opts.pluginDataDir, 'maga-anchors', 'sessions', `${safeCid}.md`),
        ]
      : []),
    path.join(antigravityDir, 'plugin_data', 'maga-anchors', 'sessions', `${safeCid}.md`),
  ];
  const sessionFile = candidates.find((fp) => fs.existsSync(fp));
  if (!sessionFile) return [];
  try {
    const out = [];
    for (const line of fs.readFileSync(sessionFile, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*[-*]\s*\*{0,2}\[(?:veto|user_veto)\]\*{0,2}\s*:?\s*(.+)$/i);
      if (!m) continue;
      const clean = sanitizeInlineText(m[1], 120);
      if (clean) out.push(clean);
      if (out.length >= maxItems) break;
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Distills a clean, zero-CoT `/boost` handoff brief from active failure signature,
 * session veto guardrails, and bounded workspace diff stat.
 */
export async function buildBoostHandoffBrief(payload = {}, opts = {}) {
  const cid = typeof payload?.cascadeId === 'string' ? payload.cascadeId.trim() : '';
  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const prop = cid && SAFE_CID_RE.test(cid) ? readActiveProposal(cid, opts, now) : null;

  const absDir =
    resolveVerifiedWorkspaceDir(prop?.worktreeRoot, opts.allowAnyDir) ||
    resolveVerifiedWorkspaceDir(payload?.dirPath, opts.allowAnyDir) ||
    '';
  const errorSig = sanitizeInlineText(
    payload?.errorSig || prop?.errorSig || prop?.lastErrorSig || prop?.reason || '',
    180
  );
  const errorSigCount = Math.max(
    0,
    Number(payload?.errorSigCount ?? prop?.errorSigCount ?? prop?.consecutiveErrors ?? 0) || 0
  );
  const note = sanitizeInlineText(payload?.note || '', 320);

  const rootGoal = '';
  const guardrails = cid && SAFE_CID_RE.test(cid) ? readSessionVetoGuardrails(cid, opts, 3) : [];

  let diffStat = '';
  if (absDir) {
    diffStat = await execGitBriefAsync(absDir, ['diff', 'HEAD', '--stat']);
  }

  const lines = ['Investigate and fix this persistent failure cleanly with verification tests:'];
  if (rootGoal) lines.push(`- Goal: ${rootGoal}`);
  if (errorSig) {
    lines.push(`- Failure (${errorSigCount > 0 ? `${errorSigCount}x` : 'repeated'}): ${errorSig}`);
  } else {
    lines.push('- Failure: persistent command/test loop');
  }
  if (absDir) lines.push(`- Worktree: ${sanitizePathSafe(absDir)}`);
  const touched = Array.isArray(prop?.highRiskFiles)
    ? prop.highRiskFiles.map((f) => sanitizePathSafe(f)).filter(Boolean).slice(0, 6)
    : [];
  if (touched.length > 0) lines.push(`- Key Files: ${touched.join(', ')}`);
  if (diffStat) {
    const compactStat = diffStat
      .split(/\r?\n/)
      .slice(0, 6)
      .map((l) => sanitizeInlineText(l, 100))
      .filter(Boolean)
      .join(' | ');
    if (compactStat) lines.push(`- Diff Stat: ${compactStat}`);
  }
  if (guardrails.length > 0) lines.push(`- Guardrails: ${guardrails.join(' ; ')}`);
  if (note) lines.push(`- Focus Note: ${note}`);

  let brief = lines.join('\n');
  if (brief.length > 1600) brief = `${brief.slice(0, 1597)}...`;

  return {
    ok: true,
    cascadeId: cid,
    brief,
    errorSig,
    errorSigCount,
    worktreeRoot: absDir ? sanitizePathSafe(absDir) : '',
  };
}

export async function handleOpusGateRpc(action, payload = {}, opts = {}) {
  switch (resolveCanonicalRpcAction(action)) {
    case 'opus.quota.save':
      return saveQuotaState(payload, opts);
    case 'opus.status.get':
      return getOpusGateStatus(payload, opts);
    case 'opus.proposal.dismiss':
      return dismissOpusGateProposal(payload, opts);
    case 'opus.handoff.build':
      return buildOpusHandoffBrief(payload, opts);
    case 'opus.boostHandoff.build':
      return buildBoostHandoffBrief(payload, opts);
    case 'opus.plugin.sync':
      return syncOpusGatePlugin(payload, opts);
    default:
      return { ok: false, error: 'unknown_opus_gate_action' };
  }
}
