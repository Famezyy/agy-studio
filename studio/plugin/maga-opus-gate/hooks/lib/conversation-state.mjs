import fs from 'node:fs';
import path from 'node:path';
import { ensureEscalationState, FILE_EDIT_TOOLS_SET, PLAN_EDIT_PATH_RE, recordFileEditForEscalation } from './escalation.mjs';
import { normalizeChildWakeups } from './fleet-p0.mjs';
import { getSafeCid, jsonRows, readJsonSafe, resolveAbsPath, sha1Short } from './git-landing.mjs';

export { getSafeCid };

function defaultConvState() {
  return {
    consecutiveErrors: 0, lastErrorSig: '', touchedAbsFiles: [], planFiles: [], pendingPlanHash: '',
    pendingPlanReason: '', lastAuditedPlanHash: '', lastDispatchedPlanHash: '', lastSuggestedPlanHash: '',
    blockingPlanHash: '', acknowledgedPlanHash: '', lastAuditedRiskHash: '', lastDispatchedRiskHash: '',
    lastSuggestedRiskHash: '', lastAuditedStopFiles: 0, lastAuditedStopLines: 0, lastSuggestedStopFiles: 0,
    lastSuggestedStopLines: 0, blockingLandingHash: '', acknowledgedLandingHash: '',
    lastAuditedLandingHash: '', activeReviewWorker: '', lastVerdict: '', lastReviewerModel: '',
    lastReviewOutcome: '', consecutiveCodexRevises: 0, lastCodexReviseRoot: '',
    codexEscalationRequired: false, consumedCodexReceiptIds: [], activeSwarmReviewSeq: 0,
    consumedReviewRoundIds: [], autoCalls: 0, execEpoch: 0, planGateDeniedEpoch: -1, exitPlanCalls: 0,
    lastPlanFile: '', lastAutoSemanticHash: '', lastSuggestedSemanticHash: '',
    escalation: {
      errorCounts: {}, familyEpisodes: {},
      editRunFail: { pendingFile: '', activeFile: '', count: 0, firstAt: 0, lastAt: 0, rung1Injected: false },
      pendingHintSig: '', pendingHintKind: '',
      pendingHintMeta: { count: 0, label: '', cmdFamily: '', file: '' }, lastClearedAt: 0,
      lastTranscriptStepIdx: -1,
    },
    childWakeups: {},
    fleetNudge: {
      lastTurnKey: '', lastSeenTurnKey: '', lastPhaseKey: '', lastSeenPhaseKey: '',
      lastEmitStep: -1, lastCtxEpoch: '', epochKey: '', lastSeenEpochKey: '',
      turnEmits: 0, epochEmits: 0, totalEmits: 0, codexWriteTurnKey: '',
    },
  };
}

export function loadConvState(pluginDataDir, cid) {
  if (!cid) return { convFile: '', touchLogFile: '', conv: defaultConvState(), hadLog: false };
  const convFile = path.join(pluginDataDir, `${cid}.json`);
  const touchLogFile = path.join(pluginDataDir, `${cid}.touched.log`);
  const conv = { ...defaultConvState(), ...(readJsonSafe(convFile, null) || {}) };
  for (const key of ['touchedAbsFiles', 'planFiles', 'consumedCodexReceiptIds', 'consumedReviewRoundIds']) {
    if (!Array.isArray(conv[key])) conv[key] = [];
  }
  for (const key of ['consumedCodexReceiptIds', 'consumedReviewRoundIds']) conv[key] = conv[key].slice(-32);
  for (const key of ['execEpoch', 'planGateDeniedEpoch', 'exitPlanCalls']) {
    if (!Number.isFinite(conv[key])) conv[key] = key === 'planGateDeniedEpoch' ? -1 : 0;
  }
  for (const key of ['consecutiveCodexRevises', 'activeSwarmReviewSeq']) {
    const n = conv[key];
    conv[key] = Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
  }
  if (typeof conv.lastCodexReviseRoot !== 'string') conv.lastCodexReviseRoot = '';
  conv.codexEscalationRequired = conv.codexEscalationRequired === true;
  ensureEscalationState(conv);
  conv.childWakeups = normalizeChildWakeups(conv.childWakeups);
  const fn = conv.fleetNudge && typeof conv.fleetNudge === 'object' ? conv.fleetNudge : {};
  conv.fleetNudge = {
    lastTurnKey: typeof fn.lastTurnKey === 'string' ? fn.lastTurnKey : '',
    lastSeenTurnKey: typeof fn.lastSeenTurnKey === 'string' ? fn.lastSeenTurnKey : '',
    lastPhaseKey: typeof fn.lastPhaseKey === 'string' ? fn.lastPhaseKey : '',
    lastSeenPhaseKey: typeof fn.lastSeenPhaseKey === 'string' ? fn.lastSeenPhaseKey : '',
    lastEmitStep: Number.isInteger(fn.lastEmitStep) && fn.lastEmitStep >= 0 ? fn.lastEmitStep : -1,
    lastCtxEpoch: typeof fn.lastCtxEpoch === 'string' ? fn.lastCtxEpoch : '',
    epochKey: typeof fn.epochKey === 'string' ? fn.epochKey : '',
    lastSeenEpochKey: typeof fn.lastSeenEpochKey === 'string' ? fn.lastSeenEpochKey : '',
    turnEmits: Number.isFinite(fn.turnEmits) && fn.turnEmits >= 0 ? Math.floor(fn.turnEmits) : 0,
    epochEmits: Number.isFinite(fn.epochEmits) && fn.epochEmits >= 0 ? Math.floor(fn.epochEmits) : 0,
    totalEmits: Number.isFinite(fn.totalEmits) && fn.totalEmits >= 0 ? Math.floor(fn.totalEmits) : 0,
    codexWriteTurnKey: typeof fn.codexWriteTurnKey === 'string' ? fn.codexWriteTurnKey : '',
  };
  const hadLog = foldTouchLog(conv, touchLogFile);
  return { convFile, touchLogFile, conv, hadLog };
}

export function resolveEditTarget(args, payload) {
  const rawFile = args.Path || args.path || args.TargetFile || args.AbsolutePath || '';
  const absPath = typeof rawFile === 'string' ? resolveAbsPath(rawFile, payload.cwd || '') : '';
  const isPlan = Boolean(args.ArtifactMetadata?.RequestFeedback) || PLAN_EDIT_PATH_RE.test(absPath);
  return { absPath, isPlan };
}

const hasErrorValue = (v) => (typeof v === 'string' ? v.trim().length > 0 : Boolean(v));

export function editFailed(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (hasErrorValue(payload.error) || payload.isError === true || payload.status === 'ERROR') return true;
  for (const res of [payload.toolResult, payload.toolResponse]) {
    if (!res || typeof res !== 'object') continue;
    if (res.isError === true || res.ok === false || res.success === false || hasErrorValue(res.error)) return true;
  }
  return false;
}

// Children append evidence only. The parent owns its JSON state and folds the log on load.
export function forwardDelegatedEdit(ctx, paths, parentId, cid, delegatedRole) {
  const { toolName, payload, args, opts } = ctx;
  if (!FILE_EDIT_TOOLS_SET.has(toolName) || editFailed(payload)) return;
  const { absPath, isPlan } = resolveEditTarget(args, payload);
  if (!absPath || isPlan || /(?:^|[\\/])\.system_generated(?:[\\/]|$)/i.test(absPath)) return;
  const brainDir = opts.brainDir || process.env.ANTI_CLAUDE_BRAIN_DIR || path.join(paths.conversationsDir, '..', 'brain');
  const rel = path.relative(resolveAbsPath(brainDir), absPath);
  if (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)) return;
  const record = {
    abs: absPath, isPlan: false, hasCodeEdit: true, planHash: '', planReason: '', suggestedPlanHash: '',
    delegatedFromChild: cid, delegatedRole,
  };
  fs.mkdirSync(paths.pluginDataDir, { recursive: true });
  fs.appendFileSync(path.join(paths.pluginDataDir, `${parentId}.touched.log`), JSON.stringify(record) + '\n', 'utf8');
}

let drainSeq = 0;

function detachTouchLogs(touchLogFile) {
  if (!touchLogFile) return [];
  const dir = path.dirname(touchLogFile), base = path.basename(touchLogFile), prefix = `${base}.drain-`;
  if (fs.existsSync(touchLogFile)) {
    const detached = path.join(dir, `${prefix}${process.pid}-${Date.now()}-${++drainSeq}`);
    try { fs.renameSync(touchLogFile, detached); } catch {}
  }
  let entries = [];
  try { entries = fs.readdirSync(dir); } catch { return []; }
  return entries.filter((name) => name.startsWith(prefix)).sort().map((name) => path.join(dir, name));
}

function foldTouchLog(conv, touchLogFile) {
  const drained = detachTouchLogs(touchLogFile);
  Object.defineProperty(conv, '_drainedTouchLogs', { value: drained, enumerable: false, configurable: true, writable: true });
  if (!drained.length) return false;
  let dirty = false;
  const seen = new Set(conv.touchedAbsFiles);
  for (const file of drained) {
    let raw = '';
    try { raw = fs.readFileSync(file, 'utf8'); } catch { continue; }
    if (!raw) continue;
    for (const rec of jsonRows(raw.split(/\r?\n/))) {
      try {
        if (typeof rec.abs === 'string' && rec.abs) {
          if (!seen.has(rec.abs)) {
            seen.add(rec.abs);
            conv.touchedAbsFiles.push(rec.abs);
          }
          dirty = true;
        }
        if (rec.isPlan && rec.planHash) {
          if (rec.abs && !conv.planFiles.includes(rec.abs)) conv.planFiles = conv.planFiles.concat(rec.abs).slice(-10);
          conv.pendingPlanHash = rec.planHash;
          if (rec.planReason) conv.pendingPlanReason = rec.planReason;
          if (rec.suggestedPlanHash) conv.lastSuggestedPlanHash = rec.suggestedPlanHash;
          dirty = true;
        }
        if (rec.hasCodeEdit === true && !rec.isPlan && typeof rec.abs === 'string' && rec.abs) {
          recordFileEditForEscalation(conv, rec.abs, { isPlan: false });
          if (conv.execEpoch <= conv.planGateDeniedEpoch) conv.execEpoch = conv.planGateDeniedEpoch + 1;
          dirty = true;
        }
      } catch {}
    }
  }
  if (conv.touchedAbsFiles.length > 120) conv.touchedAbsFiles = conv.touchedAbsFiles.slice(-120);
  return dirty;
}

function resolveLineageRootFromStore(lineage, cid) {
  const safeCid = getSafeCid(cid);
  if (!safeCid || !lineage || typeof lineage !== 'object') return { rootCid: safeCid || cid, edgeMeta: null };
  const byTo = lineage.byTo && typeof lineage.byTo === 'object' ? lineage.byTo : null;
  const byFrom = lineage.byFrom && typeof lineage.byFrom === 'object' ? lineage.byFrom : null;
  let rootCid = safeCid, edgeMeta = null;
  if (byTo || byFrom) {
    const visited = new Set([safeCid]);
    let cur = safeCid;
    for (let hop = 0; hop < 32; hop += 1) {
      const parentEdge = byTo?.[cur], parentCid = getSafeCid(parentEdge?.fromCid);
      if (!parentCid || visited.has(parentCid)) break;
      if (!edgeMeta) edgeMeta = parentEdge;
      visited.add(parentCid);
      cur = parentCid;
    }
    rootCid = cur;
    if (!edgeMeta && Array.isArray(byFrom?.[safeCid]) && byFrom[safeCid].length > 0) {
      edgeMeta = byFrom[safeCid][byFrom[safeCid].length - 1];
    }
  }
  if (rootCid === safeCid && !edgeMeta && Array.isArray(lineage.edges)) {
    const match = lineage.edges.find((e) => e && (e.toCid === safeCid || e.fromCid === safeCid));
    if (match) {
      edgeMeta = match;
      rootCid = getSafeCid(match.rootCid || match.fromCid || '') || safeCid;
    }
  }
  return { rootCid, edgeMeta };
}

function readLatestLineageV4Doc(stateDir, cid, rootCid) {
  const safeCid = getSafeCid(cid), safeRoot = getSafeCid(rootCid);
  const targets =
    safeCid && safeRoot && safeRoot !== safeCid
      ? [safeCid, safeRoot]
      : safeCid ? [safeCid] : safeRoot ? [safeRoot] : [];
  if (!stateDir || targets.length === 0) return null;
  const v4Dir = path.join(stateDir, 'lineage-v4');
  let entries;
  try { entries = fs.readdirSync(v4Dir, { withFileTypes: true }); } catch { return null; }
  for (const targetId of targets) {
    const exact = `${targetId}.json`, prefix = `${targetId}--`;
    const names = entries
      .filter((ent) => ent.isFile() && (ent.name === exact || (ent.name.startsWith(prefix) && ent.name.endsWith('.json'))))
      .map((ent) => ent.name)
      .slice(0, 32);
    if (names.length === 0) continue;
    const files =
      names.length === 1
        ? [{ fp: path.join(v4Dir, names[0]), mtimeMs: 0 }]
        : names
            .map((name) => {
              const fp = path.join(v4Dir, name);
              return { fp, mtimeMs: fs.statSync(fp, { throwIfNoEntry: false })?.mtimeMs || 0 };
            })
            .sort((a, b) => b.mtimeMs - a.mtimeMs || b.fp.localeCompare(a.fp));
    let best = null;
    for (const { fp, mtimeMs } of files) {
      if (best && mtimeMs < best.mtimeMs) break;
      const doc = readJsonSafe(fp, null);
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) continue;
      if (doc.schema !== undefined && doc.schema !== 4) continue;
      const docCid = getSafeCid(doc.cid);
      if (docCid && docCid !== targetId) continue;
      const stamp = Number(doc.updatedAtMs) || 0, rev = Number(doc.revision) || 0;
      const ver = Number(doc.version) || 0;
      if (
        !best || mtimeMs > best.mtimeMs ||
        (mtimeMs === best.mtimeMs && (stamp > best.stamp || (stamp === best.stamp && (rev > best.rev || ver > best.ver))))
      ) {
        best = { doc, mtimeMs, stamp, rev, ver };
      }
    }
    if (best) return best.doc;
  }
  return null;
}

export function detectDiscussPendingMarker(stateDir, cid, conv) {
  const lineage = stateDir ? readJsonSafe(path.join(stateDir, 'handoff-lineage.json'), null) : null;
  const { rootCid, edgeMeta } = resolveLineageRootFromStore(lineage, cid);
  const v4Doc = stateDir ? readLatestLineageV4Doc(stateDir, cid, rootCid) : null;
  const isDiscussPending =
    edgeMeta?.phase === 'DISCUSS_PENDING' || v4Doc?.phaseOverride === 'DISCUSS_PENDING' ||
    v4Doc?.phase === 'DISCUSS_PENDING' ||
    v4Doc?.cachedStatusPreview?.summary?.phase === 'DISCUSS_PENDING';
  if (isDiscussPending) {
    const rev = v4Doc?.revision ?? v4Doc?.version ?? edgeMeta?.ts ?? 1;
    return { hash: sha1Short(`discuss:charter:${rootCid}:${rev}`), reason: 'DISCUSS_PENDING marker in Lineage Charter awaiting confirmation' };
  }
  const latestPlan = conv.lastPlanFile || conv.planFiles?.[conv.planFiles.length - 1] || '';
  if (latestPlan && fs.existsSync(latestPlan)) {
    try {
      const txt = fs.readFileSync(latestPlan, 'utf8').slice(0, 8000);
      if (/\bDISCUSS_PENDING\b/.test(txt)) return { hash: sha1Short(`discuss:plan:${txt}`), reason: 'Plan artifact marked DISCUSS_PENDING awaiting confirmation' };
    } catch {}
  }
  return null;
}
