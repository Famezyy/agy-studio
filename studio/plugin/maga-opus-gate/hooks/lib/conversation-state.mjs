import fs from 'node:fs';
import path from 'node:path';
import { getSafeCid, jsonRows, readJsonSafe, resolveAbsPath, sha1Short } from './git-landing.mjs';

export { getSafeCid };

export const PLAN_EDIT_PATH_RE =
  /(?:^|[\\/])(?:implementation_plan|plan|design|architecture|rfc|spec)(?:[._-][^\\/]*)?\.md$/i;
export const FILE_EDIT_TOOLS_SET = new Set([
  'edit_file', 'write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content',
]);

const MAX_TRANSCRIPT_TAIL_BYTES = 512 * 1024;
export function readTranscriptTailUtf8(transcriptPath, fsModule = fs, maxBytes = MAX_TRANSCRIPT_TAIL_BYTES, st = fsModule.statSync(transcriptPath)) {
  if (st.size <= maxBytes) return fsModule.readFileSync(transcriptPath, 'utf8');
  const offset = st.size - maxBytes, buf = Buffer.alloc(maxBytes);
  const fd = fsModule.openSync(transcriptPath, 'r');
  try {
    const bytesRead = fsModule.readSync(fd, buf, 0, maxBytes, offset);
    const slice = buf.subarray(0, bytesRead), firstNl = slice.indexOf(0x0a);
    return (firstNl >= 0 ? slice.subarray(firstNl + 1) : slice).toString('utf8');
  } finally {
    fsModule.closeSync(fd);
  }
}

function defaultConvState() {
  return {
    touchedAbsFiles: [], planFiles: [], pendingPlanHash: '',
    pendingPlanReason: '', lastAuditedPlanHash: '', lastSuggestedPlanHash: '',
    lastAuditedRiskHash: '', lastDispatchedRiskHash: '',
    lastSuggestedRiskHash: '', lastAuditedStopFiles: 0, lastAuditedStopLines: 0, lastSuggestedStopFiles: 0,
    lastSuggestedStopLines: 0, blockingLandingHash: '', acknowledgedLandingHash: '',
    lastAuditedLandingHash: '', activeReviewWorker: '', activeReviewSnapshot: null, lastVerdict: '', lastReviewerModel: '',
    lastReviewOutcome: '', consecutiveCodexRevises: 0, lastCodexReviseRoot: '',
    codexEscalationRequired: false, consumedCodexReceiptIds: [], activeSwarmReviewSeq: 0,
    lastDriftedSwarmSeq: 0, consumedReviewRoundIds: [], autoCalls: 0,
    lastPlanFile: '', lastAutoSemanticHash: '', lastSuggestedSemanticHash: '',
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
  for (const key of ['autoCalls', 'consecutiveCodexRevises', 'activeSwarmReviewSeq', 'lastDriftedSwarmSeq']) {
    const n = conv[key];
    conv[key] = Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
  }
  if (typeof conv.lastCodexReviseRoot !== 'string') conv.lastCodexReviseRoot = '';
  conv.codexEscalationRequired = conv.codexEscalationRequired === true;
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
        if (rec.isPlan && rec.abs && !conv.planFiles.includes(rec.abs)) {
          conv.planFiles = conv.planFiles.concat(rec.abs).slice(-10);
        }
        if (rec.isPlan && rec.planHash) {
          conv.pendingPlanHash = rec.planHash;
          if (rec.planReason) conv.pendingPlanReason = rec.planReason;
          if (rec.suggestedPlanHash) conv.lastSuggestedPlanHash = rec.suggestedPlanHash;
          dirty = true;
        }
      } catch {}
    }
  }
  if (conv.touchedAbsFiles.length > 120) conv.touchedAbsFiles = conv.touchedAbsFiles.slice(-120);
  return dirty;
}

export function detectDiscussPendingMarker(_stateDir, _cid, conv) {
  const latestPlan = conv.lastPlanFile || conv.planFiles?.[conv.planFiles.length - 1] || '';
  if (latestPlan && fs.existsSync(latestPlan)) {
    try {
      const txt = fs.readFileSync(latestPlan, 'utf8').slice(0, 8000);
      if (/\bDISCUSS_PENDING\b/.test(txt)) return { hash: sha1Short(`discuss:plan:${txt}`), reason: 'Plan artifact marked DISCUSS_PENDING awaiting confirmation' };
    } catch {}
  }
  return null;
}
