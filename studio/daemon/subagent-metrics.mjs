/**
 * Lean, fileStamp-cached SQLite metrics reader for side-panel subagent conversations.
 * Extracts model/effort, context ratio, generation tok/s, TTFT/Hold, and liveness-verified 4-state telemetry.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspectSqliteFiles, withReadOnlyDb } from '../../core/shared/sqlite.mjs';
import { inspectConversationBgState } from './bg-task-status.mjs';
import { parsePbMap } from '../../core/shared/proto-wire.mjs';

const HOME = os.homedir();
const ANTIGRAVITY_DIR = path.join(HOME, '.gemini', 'antigravity');
const CONVERSATIONS_DIR = path.join(ANTIGRAVITY_DIR, 'conversations');
const BRAIN_DIR = path.join(ANTIGRAVITY_DIR, 'brain');
const SUMMARIES_DB_PATH = path.join(ANTIGRAVITY_DIR, 'conversation_summaries.db');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAREN_TIER_RE = /^(.*?)\s*\((?:thinking[\s,/-]+)?(off|minimal|low|medium|high|xhigh|extra|max)(?:\s+thinking)?\)$/i;
const TIER_LABEL = {
  off: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium',
  high: 'High', xhigh: 'XHigh', extra: 'Extra', max: 'Max',
};
const DEFAULT_STALL_THRESHOLD_MS = 180_000;
const MAX_EFFECTIVE_STALL_MS = 300_000;
export const DEFAULT_LLM_SILENT_MS = 15 * 60 * 1000;
export const INTER_STEP_GRACE_MS = 15_000;
const ORPHAN_QUIET_MS = 15_000;
const ACTIVE_CACHE_TTL_MS = 1000;
export const SILENT_CACHE_TTL_MS = 15_000;
const MAX_METRICS_CACHE = 24;
const MAX_SNAPSHOT_CACHE = 32;
const MAX_SUMMARY_CACHE = 64;

const cache = new Map();
const dbSnapshotCache = new Map();
const summaryLivenessCache = new Map();

function setBoundedCache(map, key, value, maxSize) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

export function resetSubagentMetricsCache() {
  cache.clear();
  dbSnapshotCache.clear();
  summaryLivenessCache.clear();
}

export function readConversationSummaryLiveness(
  cascadeId,
  summariesDbPath = SUMMARIES_DB_PATH,
  { meta, DatabaseSyncImpl } = {}
) {
  if (!cascadeId || !summariesDbPath || !UUID_RE.test(cascadeId)) return null;
  const sumMeta = meta !== undefined ? meta : inspectSqliteFiles(summariesDbPath);
  const sumCacheKey = `${summariesDbPath}|${cascadeId}`;
  if (!sumMeta || sumMeta.size === 0) {
    summaryLivenessCache.delete(sumCacheKey);
    return null;
  }
  const hit = summaryLivenessCache.get(sumCacheKey);
  if (hit && hit.stamp === sumMeta.stamp) {
    return hit.value;
  }
  try {
    const value = withReadOnlyDb(summariesDbPath, (db) => {
      const hasTable = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_summaries'").get()
      );
      if (!hasTable) return null;
      const cols = new Set(db.prepare('PRAGMA table_info(conversation_summaries)').all().map((c) => c.name));
      if (!cols.has('conversation_id')) return null;

      const selectCols = [
        cols.has('status') ? 'status' : "'' AS status",
        cols.has('not_fully_idle') ? 'not_fully_idle' : '0 AS not_fully_idle',
        cols.has('killed') ? 'killed' : '0 AS killed',
      ].join(', ');

      const row = db
        .prepare(`SELECT ${selectCols} FROM conversation_summaries WHERE conversation_id = ?`)
        .get(cascadeId);
      if (!row) return null;

      const killed = Boolean(Number(row.killed || 0));
      const notFullyIdle = Boolean(Number(row.not_fully_idle || 0));
      const statusStr = String(row.status || '');
      const isRunningStatus = !killed && /RUNNING|BUSY|CANCELING/i.test(statusStr);
      return { killed, notFullyIdle, isRunningStatus };
    }, {
      meta: sumMeta,
      tempCopyFallback: 'unc',
      ...(DatabaseSyncImpl !== undefined ? { DatabaseSyncImpl } : {}),
    });
    setBoundedCache(summaryLivenessCache, sumCacheKey, { stamp: sumMeta.stamp, value }, MAX_SUMMARY_CACHE);
    return value;
  } catch {
    return null;
  }
}

export function inspectTaskLogActivity(cascadeId, brainDir = BRAIN_DIR, targetStepIndices = null) {
  const empty = { latestMtimeMs: 0, earliestBirthMs: 0, logCount: 0, byStep: new Map(), stampSig: '0:0:0' };
  if (!cascadeId || !brainDir || !UUID_RE.test(cascadeId)) return empty;
  const tasksDir = path.join(brainDir, cascadeId, '.system_generated', 'tasks');
  try {
    if (!existsSync(tasksDir)) return empty;
    const byStep = new Map();
    const targets = Array.isArray(targetStepIndices)
      ? targetStepIndices.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0)
      : [];
    const names = readdirSync(tasksDir);
    let latestMtimeMs = 0;
    let earliestBirthMs = 0;
    let logCount = 0;
    for (const name of names) {
      if (!name.startsWith('task-') || !name.endsWith('.log')) continue;
      const st = statSync(path.join(tasksDir, name), { throwIfNoEntry: false });
      if (!st || !st.isFile()) continue;
      logCount += 1;
      const mtime = Math.floor(st.mtimeMs || 0);
      const birth = Math.floor(st.birthtimeMs || st.ctimeMs || st.mtimeMs || 0);
      if (mtime > latestMtimeMs) latestMtimeMs = mtime;
      if (birth > 0 && (earliestBirthMs === 0 || birth < earliestBirthMs)) {
        earliestBirthMs = birth;
      }
      const m = /^task-(\d+)\.log$/.exec(name);
      if (m) {
        const idx = Number(m[1]);
        if (!byStep.has(idx) || name === `task-${idx}.log`) {
          byStep.set(idx, { birthMs: birth, mtimeMs: mtime });
        }
      }
    }
    const targetSig = targets
      .map((idx) => {
        const entry = byStep.get(idx);
        return entry ? `${idx}:${entry.birthMs}:${entry.mtimeMs}` : `${idx}:none`;
      })
      .join(',');
    const stampSig = `${logCount}:${latestMtimeMs}:${earliestBirthMs}|${targetSig}`;
    return { latestMtimeMs, earliestBirthMs, logCount, byStep, stampSig };
  } catch {
    return empty;
  }
}

function asBytes(v) {
  return v instanceof Uint8Array
    ? Buffer.from(v.buffer, v.byteOffset, v.byteLength)
    : Buffer.alloc(0);
}

function parseDurationSec(chat, field) {
  if (!chat.has(field)) return null;
  const f = parsePbMap(asBytes(chat.get(field)[0]));
  return (f.get(1)?.[0] || 0) + (f.get(2)?.[0] || 0) / 1e9;
}

function splitModelDisplay(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return { modelName: '', effort: '' };
  const m = PAREN_TIER_RE.exec(trimmed);
  if (m && m[1].trim()) {
    return {
      modelName: m[1].trim(),
      effort: TIER_LABEL[m[2].toLowerCase()] || m[2],
    };
  }
  return { modelName: trimmed, effort: '' };
}

function inferDefaultLimit(modelName) {
  const lower = String(modelName || '').toLowerCase();
  if (lower.includes('claude') || lower.includes('opus') || lower.includes('sonnet') || lower.includes('haiku')) return 200_000;
  if (lower.includes('flash')) return 1_000_000;
  if (lower.includes('gpt')) return 128_000;
  return 512_000;
}

function readDbSnapshot(dbPath, { meta, DatabaseSyncImpl } = {}) {
  const dbMeta = meta !== undefined ? meta : inspectSqliteFiles(dbPath);
  if (!dbMeta || dbMeta.size === 0) {
    dbSnapshotCache.delete(dbPath);
    return { hasData: false, running: false };
  }
  const hit = dbSnapshotCache.get(dbPath);
  if (hit && hit.stamp === dbMeta.stamp) {
    return hit.snap;
  }
  const snap = withReadOnlyDb(dbPath, (db) => {
    const hasGen = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='gen_metadata'").get());
    const hasSteps = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='steps'").get());

    let activeStepIndices = [];
    let running = false;
    if (hasSteps) {
      const activeRows = db
        .prepare('SELECT idx FROM steps WHERE status IN (1, 2, 8) ORDER BY idx DESC LIMIT 24')
        .all();
      activeStepIndices = activeRows
        .map((r) => Number(r.idx))
        .filter((n) => Number.isInteger(n) && n >= 0);
      running = activeStepIndices.length > 0;
    }

    if (!hasGen) return { hasData: false, running, activeStepIndices };
    const rows = db.prepare('SELECT data FROM gen_metadata ORDER BY idx ASC').all();
    if (!rows.length) return { hasData: false, running, activeStepIndices };

    let latest = null;
    let maxCtxLimit = 0;
    let calls = 0;

    for (const row of rows) {
      const top = parsePbMap(asBytes(row.data));
      if (!top.has(1)) continue;
      const chat = parsePbMap(asBytes(top.get(1)[0]));
      const usage = parsePbMap(asBytes(chat.get(4)?.[0]));

      const uncached = usage.get(2)?.[0] || 0;
      const cached = usage.get(5)?.[0] || 0;
      const totalOut = usage.get(3)?.[0] || 0;
      const contextTokens = uncached + cached;

      if (chat.has(9)) {
        const m9 = parsePbMap(asBytes(chat.get(9)[0]));
        if (m9.has(10)) {
          const m10 = parsePbMap(asBytes(m9.get(10)[0]));
          const lim = m10.get(4)?.[0] || 0;
          if (lim > maxCtxLimit) maxCtxLimit = lim;
        }
      }

      const rawModel = asBytes(chat.get(21)?.[0]).toString('utf8').trim()
        || asBytes(chat.get(19)?.[0]).toString('utf8').trim();
      const ttft = parseDurationSec(chat, 11);
      const streaming = parseDurationSec(chat, 12);

      if (contextTokens > 0 || totalOut > 0 || rawModel) {
        calls++;
        latest = {
          rawModel,
          contextTokens,
          totalOut,
          ttft,
          streaming,
        };
      }
    }

    if (!latest) return { hasData: false, running, activeStepIndices };

    const { modelName, effort } = splitModelDisplay(latest.rawModel);
    const maxContextTokens = maxCtxLimit > 0 ? maxCtxLimit : inferDefaultLimit(modelName);
    const pct = maxContextTokens > 0
      ? Math.max(0, Math.min(100, Math.round((latest.contextTokens / maxContextTokens) * 100)))
      : 0;

    const useStream = latest.streaming !== null && latest.streaming >= 0.15 && latest.totalOut > 0;
    const totDur = (latest.ttft || 0) + (latest.streaming || 0);
    let tps = null;
    if (useStream) {
      tps = latest.totalOut / latest.streaming;
    } else if (totDur > 0 && latest.totalOut > 0) {
      tps = latest.totalOut / totDur;
    }

    return {
      hasData: true,
      model: latest.rawModel,
      modelName,
      effort,
      contextTokens: latest.contextTokens,
      maxContextTokens,
      pct,
      tps: Number.isFinite(tps) && tps > 0 ? Math.round(tps * 10) / 10 : null,
      ttft: latest.ttft !== null ? Math.round(latest.ttft * 10) / 10 : null,
      isHold: !useStream && latest.ttft !== null,
      calls,
      running,
      activeStepIndices,
    };
  }, {
    meta: dbMeta,
    tempCopyFallback: 'unc',
    ...(DatabaseSyncImpl !== undefined ? { DatabaseSyncImpl } : {}),
  });
  setBoundedCache(dbSnapshotCache, dbPath, { stamp: dbMeta.stamp, snap }, MAX_SNAPSHOT_CACHE);
  return snap;
}

export function collectSubagentMetrics(payload = {}, opts = {}) {
  const cascadeId = typeof payload?.cascadeId === 'string' ? payload.cascadeId.trim() : '';
  if (!UUID_RE.test(cascadeId)) {
    return { ok: false, error: 'invalid_cascade_id' };
  }
  const conversationsDir = opts.conversationsDir || CONVERSATIONS_DIR;
  const brainDir = 'brainDir' in opts ? opts.brainDir : BRAIN_DIR;
  const summariesDbPath = 'summariesDbPath' in opts ? opts.summariesDbPath : SUMMARIES_DB_PATH;
  const nowMs = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const stallThresholdMs =
    Number(opts.stallThresholdMs) > 0 ? Number(opts.stallThresholdMs) : DEFAULT_STALL_THRESHOLD_MS;
  const llmSilentThresholdMs =
    Number(opts.llmSilentThresholdMs) > 0 ? Number(opts.llmSilentThresholdMs) : DEFAULT_LLM_SILENT_MS;
  const { DatabaseSyncImpl } = opts;

  const dbPath = path.join(conversationsDir, `${cascadeId}.db`);
  const cacheKey = `${conversationsDir}|${brainDir || ''}|${summariesDbPath || ''}|${cascadeId}`;
  const dbMeta = inspectSqliteFiles(dbPath);
  if (!dbMeta || dbMeta.size === 0) {
    dbSnapshotCache.delete(dbPath);
    cache.delete(cacheKey);
    return {
      ok: true,
      cascadeId,
      hasData: false,
      running: false,
      llmRunning: false,
      state: 'done',
      activeBgCount: 0,
      silentMs: 0,
      lastActivityMs: 0,
      serverNowMs: nowMs,
      bgTasks: [],
    };
  }
  const sumMeta = summariesDbPath ? inspectSqliteFiles(summariesDbPath) : null;
  const bgState = inspectConversationBgState(cascadeId, {
    conversationsDir,
    ...(DatabaseSyncImpl !== undefined ? { DatabaseSyncImpl } : {}),
  });
  const allBgTasks = !bgState?.degraded && Array.isArray(bgState?.tasks) ? bgState.tasks : [];
  const rawBgTasks = allBgTasks.filter((t) => t && t.isDaemon !== true && t.kind !== 'timer');
  const targetStepIndices = rawBgTasks.map((t) => t.stepIdx);
  const logActivity = inspectTaskLogActivity(cascadeId, brainDir, targetStepIndices);

  const stampKey = [
    dbMeta.stamp,
    sumMeta ? sumMeta.stamp : 'no-sum',
    logActivity.stampSig,
    stallThresholdMs,
    llmSilentThresholdMs,
  ].join('|');

  const cached = cache.get(cacheKey);
  const cachedVal = cached?.value;
  const elapsedSinceCache = cached ? Math.abs(nowMs - cached.cachedAtNow) : 0;
  const activeExpired = Boolean(
    cachedVal && (
      ((cachedVal.activeBgCount > 0 || cachedVal.llmRunning || cachedVal.state === 'running') &&
        elapsedSinceCache >= ACTIVE_CACHE_TTL_MS) ||
      (cachedVal.state === 'silent' && elapsedSinceCache >= SILENT_CACHE_TTL_MS)
    )
  );
  if (cached && cached.key === stampKey && !activeExpired) {
    return cached.value;
  }

  try {
    const snap = readDbSnapshot(dbPath, { meta: dbMeta, DatabaseSyncImpl });
    const summary = readConversationSummaryLiveness(cascadeId, summariesDbPath, {
      meta: sumMeta,
      DatabaseSyncImpl,
    });

    const allBgStepIndices = new Set(allBgTasks.map((t) => Number(t.stepIdx)));
    const hasNonBgActiveStep = Array.isArray(snap.activeStepIndices)
      ? snap.activeStepIndices.some((idx) => !allBgStepIndices.has(idx))
      : Boolean(snap.running && allBgStepIndices.size === 0);
    const hasIgnoredOnlyBg = Boolean(allBgTasks.length > 0 && rawBgTasks.length === 0);

    const dbMtimeMs = Math.floor(dbMeta.mtimeMs || 0);
    const walMtimeMs = dbMeta.walSize > 0 ? Math.floor(dbMeta.walMtimeMs || 0) : 0;
    const lastDbOrWalMtimeMs = Math.max(dbMtimeMs, walMtimeMs);
    const dbQuietMs = lastDbOrWalMtimeMs > 0 ? Math.max(0, nowMs - lastDbOrWalMtimeMs) : Infinity;
    const corroboratedTerminal = Boolean(
      summary && (summary.killed || (!summary.notFullyIdle && !summary.isRunningStatus))
    );
    const interStepActive = Boolean(
      !summary?.killed &&
      !hasNonBgActiveStep &&
      rawBgTasks.length === 0 &&
      !hasIgnoredOnlyBg &&
      dbQuietMs < INTER_STEP_GRACE_MS &&
      (summary?.isRunningStatus || summary?.notFullyIdle)
    );
    const rawLlmRunning = Boolean((hasNonBgActiveStep || interStepActive) && !summary?.killed);
    const llmSilentMs =
      rawLlmRunning && lastDbOrWalMtimeMs > 0
        ? Math.max(0, nowMs - lastDbOrWalMtimeMs)
        : 0;
    let llmRunning = rawLlmRunning;
    let isLlmSilent = false;
    if (rawLlmRunning && llmSilentMs >= llmSilentThresholdMs) {
      llmRunning = false;
      isLlmSilent = !corroboratedTerminal;
    }

    const isOrphaned = Boolean(
      rawBgTasks.length > 0 &&
      summary &&
      (summary.killed || (corroboratedTerminal && dbQuietMs > ORPHAN_QUIET_MS))
    );

    let liveBgTasks = [];
    if (!summary?.killed && !isOrphaned && rawBgTasks.length > 0) {
      liveBgTasks = rawBgTasks.map((task) => {
        const stepLog = logActivity.byStep.get(task.stepIdx) || null;
        const singleFallbackBirth = !stepLog && rawBgTasks.length === 1 && logActivity.logCount === 1
          ? logActivity.earliestBirthMs
          : 0;
        const startedAtMs = Number(task.startedAtMs || 0)
          || stepLog?.birthMs
          || singleFallbackBirth
          || dbMtimeMs
          || nowMs;
        const taskLogMtimeMs = stepLog
          ? stepLog.mtimeMs
          : (logActivity.byStep.size === 0 ? logActivity.latestMtimeMs : (rawBgTasks.length === 1 && logActivity.logCount === 1 ? logActivity.latestMtimeMs : 0));
        const lastActivityMs = Math.max(
          lastDbOrWalMtimeMs,
          Number(task.updatedAtMs || 0),
          taskLogMtimeMs || 0,
        );
        const silentMs = Math.max(0, nowMs - lastActivityMs);
        const elapsedMs = Math.max(0, nowMs - startedAtMs);
        const timeoutMs = Number(task.notificationTimeoutSec || 0) * 1000;
        const effectiveStaleMs = Math.min(Math.max(stallThresholdMs, timeoutMs), MAX_EFFECTIVE_STALL_MS);
        const isStale = silentMs >= effectiveStaleMs;
        return {
          stepIdx: task.stepIdx,
          kind: task.kind,
          toolName: task.toolName,
          detail: task.detail,
          notificationTimeoutSec: task.notificationTimeoutSec || 0,
          startedAtMs,
          lastActivityMs,
          elapsedMs,
          silentMs,
          effectiveStaleMs,
          isStale,
        };
      });
    }

    const state = llmRunning
      ? 'running'
      : liveBgTasks.some((t) => t.isStale)
        ? 'stale'
        : liveBgTasks.length > 0
          ? 'bg-running'
          : isLlmSilent
            ? 'silent'
            : 'done';
    const running = state === 'running' || state === 'bg-running';
    const maxSilentMs = liveBgTasks.length > 0
      ? Math.max(...liveBgTasks.map((t) => t.silentMs))
      : (isLlmSilent ? llmSilentMs : 0);
    const hasData = Boolean(snap.hasData || state !== 'done');

    const { activeStepIndices: _activeStepIndices, ...publicSnap } = snap;
    const value = {
      ok: true,
      cascadeId,
      ...publicSnap,
      hasData,
      running,
      llmRunning,
      state,
      activeBgCount: liveBgTasks.length,
      silentMs: maxSilentMs,
      lastActivityMs: lastDbOrWalMtimeMs,
      serverNowMs: nowMs,
      ...(hasIgnoredOnlyBg && state === 'done' ? { ignoredBgOnly: true } : {}),
      bgTasks: liveBgTasks,
    };
    setBoundedCache(cache, cacheKey, { key: stampKey, cachedAtNow: nowMs, value }, MAX_METRICS_CACHE);
    return value;
  } catch (err) {
    return cached?.value || { ok: false, error: String(err?.message || err) };
  }
}
