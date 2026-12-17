/**
 * Lean, high-SNR `PreInvocation` Fleet delegation advisories for `maga-opus-gate`.
 * Phase-scoped budgeting (re-arms on USER_INPUT, CHECKPOINT, or completed delegation receipt).
 * Runs strictly for parent sessions when `ctx.fleetActive && !ctx.escalationHint`.
 * Reuses parsed `ctx.transcriptRows` from escalation (zero extra process or I/O).
 */
import fs from 'node:fs';
import path from 'node:path';
import { FILE_EDIT_TOOLS_SET, PLAN_EDIT_PATH_RE, rowTools, transcriptRows } from '../lib/escalation.mjs';
import { findGitRootSync, isNonDelegatableParentCmd, normalizeRelPath } from '../lib/git-landing.mjs';

export const EXPLORE_MIN_STEPS = 4;
export const EXPLORE_MIN_FILES = 5;
export const EXPLORE_MIN_CALLS = 8;
export const EXPLORE_FAST_STEPS = 3;
export const EXPLORE_FAST_FILES = 8;
export const EXPLORE_FAST_TOKEN_GROWTH = 40_000;
export const CONTEXT_OFFLOAD_TOKENS = 200_000;
export const GENERATED_OUTPUT_PATH_RE = /(?:^|\/)\.system_generated\/steps\/[^/]+\/output\.txt$/i;
export const OUTPUT_DUMP_MIN_READS = 2;
export const COOLDOWN_PLANNER_STEPS = 5;
export const MAX_EMITS_PER_TURN = 3;
export const MAX_EMITS_PER_EPOCH = 4;
const RECEIPT_GRACE_WINDOW = 3;
const ACTIVE_CHILD_STALE_TURNS = 15;

const EXPLORE_TOOLS = new Set(['read_file', 'view_file', 'grep_search', 'find_by_name', 'list_dir', 'search_web', 'run_command']);
const NEUTRAL_TOOLS = new Set([
  'update_focus', 'update_steps', 'list_plugin_accounts', 'list_resources', 'read_resource',
]);
const NEUTRAL_CODEX_RE = /(?:^|[_:/.-])codex_(?:status|quota)$/i;
const CODEX_WRITE_RE = /(?:^|[_:/.-])codex_(?:exec|resume)$/i;
const CHILD_SENDER_RE = /\bsender=[0-9a-f-]{8,}(?=\s|$)/i;
const BG_TASK_SENDER_RE = /\bsender=[0-9a-f-]{8,}\/task-/i;
const SWARM_MSG_RE = /\[swarm\]|\[board\]/i;
const CODEX_DONE_RE = /finished with result[\s\S]{0,600}"job_id"\s*:\s*"cdx-/i;
const unwrapToolName = (tc) => {
  const n = String(tc?.name || '').trim();
  return n === 'call_mcp_tool' ? String(tc?.args?.ToolName ?? tc?.args?.tool_name ?? tc?.args?.name ?? '').trim() : n;
};

function unquoteArg(val) {
  if (typeof val !== 'string') return '';
  const s = val.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try { return String(JSON.parse(s)); } catch { return s.slice(1, -1); }
  }
  return s;
}

const isCodexWriteCall = (tc) => CODEX_WRITE_RE.test(unwrapToolName(tc));

function isDelegationCall(tc) {
  const n = unwrapToolName(tc);
  if (n === 'invoke_subagent' || CODEX_WRITE_RE.test(n)) return true;
  if (n === 'swarm') {
    const act = unquoteArg(tc?.args?.action).toLowerCase();
    return act !== 'status' && act !== 'models';
  }
  return false;
}

function isNeutralCall(tc) {
  const n = unwrapToolName(tc);
  if (!n || NEUTRAL_TOOLS.has(n) || NEUTRAL_CODEX_RE.test(n)) return true;
  const act = unquoteArg(tc?.args?.Action ?? tc?.args?.action).toLowerCase();
  return (n === 'manage_task' && (act === 'status' || act === 'list')) || (n === 'manage_subagents' && act === 'list');
}

function extractRawNormalizedPath(tc) {
  const a = tc?.args;
  return unquoteArg(a?.Path ?? a?.TargetFile ?? a?.path ?? a?.AbsolutePath ?? '').replace(/\\/g, '/');
}

function extractExplicitPath(tc, cwd, rootCache) {
  const a = tc?.args;
  if (!a || typeof a !== 'object') return '';
  const raw = unquoteArg(a.Path ?? a.TargetFile ?? a.path ?? a.AbsolutePath ?? a.SearchPath ?? a.DirectoryPath ?? '');
  if (!raw) return '';
  const rel = normalizeRelPath(raw, cwd || '');
  if (rel && !rel.startsWith('..')) return rel;
  if (path.isAbsolute(raw)) {
    const dir = path.dirname(raw);
    let root = rootCache.get(dir);
    if (root === undefined) { root = findGitRootSync(dir) || ''; rootCache.set(dir, root); }
    if (root) {
      const wtRel = normalizeRelPath(raw, root);
      if (wtRel && !wtRel.startsWith('..')) return wtRel;
    }
    const normRaw = raw.replace(/\\/g, '/'), normCwd = String(cwd || '').replace(/\\/g, '/').replace(/\/+$/, '');
    if (normCwd && normRaw.startsWith(`${normCwd}-wt/`)) {
      const rest = normRaw.slice(normCwd.length + 4);
      const slash = rest.indexOf('/');
      if (slash > 0 && slash < rest.length - 1) return rest.slice(slash + 1);
    }
  }
  return raw.replace(/\\/g, '/').replace(/^\/+/, '');
}

const isChildReceipt = (row) => row?.type === 'SYSTEM_MESSAGE' && CHILD_SENDER_RE.test(String(row.content || ''));
const isSwarmReceipt = (row) => row?.type === 'SYSTEM_MESSAGE' && !BG_TASK_SENDER_RE.test(String(row.content || '')) && SWARM_MSG_RE.test(String(row.content || ''));
const isReceiptMessage = (row) => {
  if (row?.type !== 'SYSTEM_MESSAGE') return false;
  const c = String(row.content || '');
  return CHILD_SENDER_RE.test(c) || (!BG_TASK_SENDER_RE.test(c) && SWARM_MSG_RE.test(c)) || CODEX_DONE_RE.test(c);
};
const promptTokens = (row) => (Number(row?.input_tokens ?? row?.inputTokens) || 0) + (Number(row?.cache_read_tokens ?? row?.cacheReadTokens) || 0);
const rowStep = (row, fallback) => (Number.isInteger(row?.step_index) ? row.step_index : fallback);

function stepNumOfKey(key, prefix) {
  if (typeof key !== 'string' || !key.startsWith(prefix)) return -1;
  const n = Number(key.slice(prefix.length));
  return Number.isInteger(n) && n >= 0 ? n : -1;
}

function phaseStepOfKey(key) {
  if (typeof key !== 'string') return -1;
  const m = /^(?:u|cp|r):(\d+)$/.exec(key);
  return m ? Number(m[1]) : -1;
}

export function evaluateFleetNudge(conv, rows, { cwd = '', repoPolicy = null, onStateChange } = {}) {
  if (!Array.isArray(rows) || !rows.length || !conv) return null;

  let lastCpRow = -1, lastUserRow = -1, lastReceiptRow = -1;
  let swarmBusy = false, codexSeenAfterUser = false, runningAsync = false;
  let pendingChildren = 0, lastSubagentPlannerPos = -1;
  const plannerIndices = [];
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i];
    if (r.type === 'CHECKPOINT') {
      lastCpRow = i; swarmBusy = false; runningAsync = false; pendingChildren = 0;
    } else if (r.type === 'USER_INPUT') {
      lastUserRow = i; swarmBusy = false; codexSeenAfterUser = false; runningAsync = false; pendingChildren = 0;
    } else if (r.type === 'SYSTEM_MESSAGE') {
      const c = String(r.content || '');
      if (isSwarmReceipt(r)) swarmBusy = false;
      if (/finished with result/i.test(c)) runningAsync = false;
      if (isChildReceipt(r)) pendingChildren = Math.max(0, pendingChildren - 1);
      if (isReceiptMessage(r)) lastReceiptRow = i;
    } else if (r.type === 'PLANNER_RESPONSE') {
      const pos = plannerIndices.length;
      plannerIndices.push(i);
      for (const tc of rowTools(r)) {
        const n = unwrapToolName(tc);
        if (n === 'invoke_subagent') {
          pendingChildren += 1;
          lastSubagentPlannerPos = pos;
        } else if (n === 'manage_subagents') {
          const act = unquoteArg(tc?.args?.Action ?? tc?.args?.action).toLowerCase();
          if (act === 'kill_all') pendingChildren = 0;
          else if (act === 'kill') {
            let count = 1;
            const rawIds = tc?.args?.ConversationIds;
            if (Array.isArray(rawIds) && rawIds.length) count = rawIds.length;
            else if (typeof rawIds === 'string') {
              try { const p = JSON.parse(rawIds); if (Array.isArray(p) && p.length) count = p.length; } catch {}
            }
            pendingChildren = Math.max(0, pendingChildren - count);
          }
        } else if (n === 'swarm') {
          const act = unquoteArg(tc?.args?.action).toLowerCase();
          if (act === 'add') swarmBusy = true;
          else if (act === 'kill') swarmBusy = false;
        } else if (n === 'post_message') {
          swarmBusy = true;
        }
        if (isCodexWriteCall(tc)) codexSeenAfterUser = true;
      }
    } else if (r.type === 'GENERIC' && i > Math.max(lastCpRow, lastUserRow)) {
      if (String(r.status || '').toUpperCase() === 'RUNNING' && /(?:invoke_subagent|codex_exec|codex_resume)/i.test(String(r.content || ''))) {
        runningAsync = true;
      }
    }
  }
  if (!plannerIndices.length) return null;

  const lastPlannerIdx = plannerIndices[plannerIndices.length - 1];
  const lastRow = rows[lastPlannerIdx];
  const curStep = rowStep(lastRow, plannerIndices.length - 1);
  const cpStep = lastCpRow >= 0 ? rowStep(rows[lastCpRow], lastCpRow) : -1;
  const userStep = lastUserRow >= 0 ? rowStep(rows[lastUserRow], lastUserRow) : -1;
  const receiptStep = lastReceiptRow >= 0 ? rowStep(rows[lastReceiptRow], lastReceiptRow) : -1;

  const prev = conv.fleetNudge && typeof conv.fleetNudge === 'object' ? conv.fleetNudge : {};
  const prevEpochKey = prev.lastSeenEpochKey || prev.epochKey || 'start';
  const prevCpStep = stepNumOfKey(prevEpochKey, 'cp:');
  const newerCheckpoint = cpStep >= 0 && cpStep > prevCpStep;
  const epochKey = newerCheckpoint ? `cp:${cpStep}` : prevEpochKey;

  const prevTurnKey = prev.lastSeenTurnKey || prev.lastTurnKey || '';
  const prevUserStep = stepNumOfKey(prevTurnKey, 'u:');
  const newerUser = userStep >= 0 && userStep > prevUserStep;
  const turnKey = newerUser ? `u:${userStep}` : (prevTurnKey || (userStep >= 0 ? `u:${userStep}` : epochKey));

  const visiblePhaseStep = Math.max(cpStep, userStep, receiptStep);
  const visiblePhaseKey = visiblePhaseStep < 0
    ? ''
    : (cpStep === visiblePhaseStep ? `cp:${cpStep}` : (userStep === visiblePhaseStep ? `u:${userStep}` : `r:${receiptStep}`));
  const prevLastPhaseKey = prev.lastPhaseKey || prev.lastTurnKey || '';
  const prevSeenPhaseKey = prev.lastSeenPhaseKey || prevLastPhaseKey || prevTurnKey || 'start';
  const prevSeenPhaseStep = phaseStepOfKey(prevSeenPhaseKey);
  const phaseKey = visiblePhaseStep > prevSeenPhaseStep ? visiblePhaseKey : (prevSeenPhaseKey || turnKey);

  const epochEmits = newerCheckpoint ? 0 : (Number(prev.epochEmits) || 0);
  const prevTurnEmits = Number.isFinite(prev.turnEmits) && prev.turnEmits > 0
    ? Math.floor(prev.turnEmits)
    : (prev.lastTurnKey && prev.lastTurnKey === turnKey && !prev.lastPhaseKey ? 1 : 0);
  const turnEmits = newerUser ? 0 : prevTurnEmits;
  const prevCodexTurnKey = typeof prev.codexWriteTurnKey === 'string' ? prev.codexWriteTurnKey : '';
  const nextCodexTurnKey = codexSeenAfterUser
    ? turnKey
    : (newerUser ? '' : (prevCodexTurnKey === turnKey ? prevCodexTurnKey : ''));
  const codexUsedThisTurn = codexSeenAfterUser || (nextCodexTurnKey !== '' && nextCodexTurnKey === turnKey);

  // Persist monotonically observed boundaries and Codex single-writer state even when no nudge emits,
  // so 512 KiB rolling transcript tails or mid-turn checkpoints cannot erase budgets or the writer fence.
  const trackedState = {
    lastTurnKey: prev.lastTurnKey || '',
    lastSeenTurnKey: turnKey,
    lastPhaseKey: prevLastPhaseKey,
    lastEscalationPhaseKey: prev.lastEscalationPhaseKey || '',
    lastSeenPhaseKey: phaseKey,
    lastEmitStep: Number.isInteger(prev.lastEmitStep) ? prev.lastEmitStep : -1,
    lastCtxEpoch: prev.lastCtxEpoch || '',
    epochKey,
    lastSeenEpochKey: epochKey,
    turnEmits,
    epochEmits,
    totalEmits: Number(prev.totalEmits) || 0,
    codexWriteTurnKey: nextCodexTurnKey,
  };
  const trackingChanged =
    trackedState.lastSeenTurnKey !== (prev.lastSeenTurnKey || '') ||
    trackedState.lastPhaseKey !== (prev.lastPhaseKey || '') ||
    trackedState.lastEscalationPhaseKey !== (prev.lastEscalationPhaseKey || '') ||
    trackedState.lastSeenPhaseKey !== (prev.lastSeenPhaseKey || '') ||
    trackedState.lastSeenEpochKey !== (prev.lastSeenEpochKey || '') ||
    trackedState.epochKey !== (prev.epochKey || '') ||
    trackedState.turnEmits !== (Number(prev.turnEmits) || 0) ||
    trackedState.epochEmits !== (Number(prev.epochEmits) || 0) ||
    trackedState.codexWriteTurnKey !== prevCodexTurnKey;
  if (trackingChanged) {
    conv.fleetNudge = trackedState;
    onStateChange?.();
  }
  const st = conv.fleetNudge || trackedState;

  const activeChild = pendingChildren > 0 && (plannerIndices.length - 1 - lastSubagentPlannerPos) < ACTIVE_CHILD_STALE_TURNS;
  if (swarmBusy || runningAsync || activeChild) return null;
  if (turnEmits >= MAX_EMITS_PER_TURN || epochEmits >= MAX_EMITS_PER_EPOCH) return null;
  const ordinaryBlocked = st.lastPhaseKey === phaseKey;
  const escalationBlocked = st.lastEscalationPhaseKey === phaseKey;
  if (ordinaryBlocked && escalationBlocked) return null;
  if (Number.isInteger(st.lastEmitStep) && st.lastEmitStep >= 0) {
    const subsequentPlanners = plannerIndices.filter((idx, pos) => rowStep(rows[idx], pos) > st.lastEmitStep).length;
    if (subsequentPlanners < COOLDOWN_PLANNER_STEPS) return null;
  }

  const phaseBoundaryRow = Math.max(lastCpRow, lastUserRow, lastReceiptRow);
  let exploreFloorRow = phaseBoundaryRow;
  if (lastReceiptRow >= 0 && lastReceiptRow === phaseBoundaryRow) {
    const postReceiptPlanners = plannerIndices.filter((idx) => idx > lastReceiptRow);
    if (postReceiptPlanners.length <= RECEIPT_GRACE_WINDOW) return null;
    // Grace probes count toward context pressure only.
    exploreFloorRow = postReceiptPlanners[RECEIPT_GRACE_WINDOW - 1];
  }
  if (conv.lastVerdict === 'REVISE' && lastUserRow > lastCpRow && /revise|审查|review/i.test(String(rows[lastUserRow]?.content || ''))) return null;

  const rootCache = new Map();
  const isParentOpCmd = (tc) => {
    const cmd = unquoteArg(tc?.args?.CommandLine ?? tc?.args?.command ?? '');
    return Boolean(cmd && isNonDelegatableParentCmd(cmd, cwd, process.platform, repoPolicy));
  };

  let exploreSteps = 0, exploreCalls = 0, exploreBroken = false;
  let outputReadCallsSinceEmit = 0;
  const lastEmitStepForDump = ordinaryBlocked && Number.isInteger(st.lastEmitStep) ? st.lastEmitStep : -1;
  let streakLatestTok = 0, streakEarliestTok = 0;
  let hasPhaseEdit = false;
  const exploreFiles = new Set();
  const phasePlannerRows = [];

  for (let plannerPos = plannerIndices.length - 1; plannerPos >= 0; plannerPos -= 1) {
    const i = plannerIndices[plannerPos];
    if (i <= phaseBoundaryRow) break;
    const r = rows[i];
    const tcs = rowTools(r);
    if (tcs.some((tc) => isDelegationCall(tc) || ['enter_plan_mode', 'exit_plan_mode'].includes(unwrapToolName(tc)))) break;
    phasePlannerRows.push(r);
    if (!tcs.length || tcs.every(isNeutralCall)) continue;

    let hasEdit = false, hasExplore = false, hasOther = false, hasParentOp = false;
    let rowExploreCalls = 0, rowOutputDumpCalls = 0;
    const rowExplorePaths = [];
    for (const tc of tcs) {
      if (isNeutralCall(tc)) continue;
      const n = unwrapToolName(tc);
      if (FILE_EDIT_TOOLS_SET.has(n)) {
        const p = extractExplicitPath(tc, cwd, rootCache);
        if (tc.args?.ArtifactMetadata?.RequestFeedback || PLAN_EDIT_PATH_RE.test(p)) continue;
        hasEdit = true;
        hasPhaseEdit = true;
      } else if (EXPLORE_TOOLS.has(n)) {
        if (n === 'run_command') {
          if (isParentOpCmd(tc)) { hasParentOp = true; continue; }
          hasExplore = true;
          rowExploreCalls += 1;
        } else {
          hasExplore = true;
          rowExploreCalls += 1;
          if ((n === 'read_file' || n === 'view_file') && GENERATED_OUTPUT_PATH_RE.test(extractRawNormalizedPath(tc))) {
            rowOutputDumpCalls += 1;
          }
          const p = extractExplicitPath(tc, cwd, rootCache);
          if (p) rowExplorePaths.push(p);
        }
      } else {
        hasOther = true;
      }
    }
    if (i <= exploreFloorRow) continue;
    if (hasEdit || hasOther || (hasParentOp && !hasExplore)) {
      exploreBroken = true;
    } else if (!exploreBroken && hasExplore) {
      exploreSteps += 1;
      exploreCalls += rowExploreCalls;
      if (rowStep(r, plannerPos) > lastEmitStepForDump) outputReadCallsSinceEmit += rowOutputDumpCalls;
      for (const p of rowExplorePaths) exploreFiles.add(p);
      const tok = promptTokens(r);
      if (tok > 0) {
        if (!streakLatestTok) streakLatestTok = tok;
        streakEarliestTok = tok;
      }
    }
  }

  let kind = '', message = '';
  if (!escalationBlocked && st.lastCtxEpoch !== epochKey && phasePlannerRows.length >= 7) {
    const latestTok = promptTokens(lastRow);
    const recentPhase10 = phasePlannerRows.slice(0, 10);
    const isDelegatableInlineRow = (row) => rowTools(row).some((tc) => {
      const n = unwrapToolName(tc);
      return FILE_EDIT_TOOLS_SET.has(n) || (EXPLORE_TOOLS.has(n) && (n !== 'run_command' || !isParentOpCmd(tc)));
    });
    const inlineCount = recentPhase10.filter(isDelegatableInlineRow).length;
    const recentActive = recentPhase10.slice(0, 2).some(isDelegatableInlineRow);
    if (latestTok >= CONTEXT_OFFLOAD_TOKENS && inlineCount >= 7 && recentActive) {
      kind = 'context-offload';
      const ctxK = Math.round(latestTok / 1000);
      const advice = codexUsedThisTurn || !hasPhaseEdit
        ? 'Split remaining independent lookups across 2–6 parallel `flash` `scout` slices via `invoke_subagent`.' + (codexUsedThisTurn ? ' Keep Codex as single writer.' : '')
        : 'Split remaining independent lookups across 2–6 parallel `flash` `scout` slices, repetitive loops to `runner`, or disjoint edits to `worker` slices via `invoke_subagent`.';
      message = `[MAGA Fleet · Context ${ctxK}k] Main context is heavy (${inlineCount}/${recentPhase10.length} recent turns inline). ${advice}`;
    }
  }
  if (!message && !escalationBlocked && outputReadCallsSinceEmit >= OUTPUT_DUMP_MIN_READS) {
    kind = 'output-offload';
    message = `[MAGA Fleet · Output Dump] ${outputReadCallsSinceEmit} inline reads of generated step output. Split remaining independent questions into 2–6 parallel \`flash\` \`scout\` slices via \`invoke_subagent\` (or 1 if inseparable). Return file:line findings only and keep live probes in the parent.`;
  }
  const streakTokenGrowth = streakLatestTok > streakEarliestTok && streakEarliestTok > 0
    ? streakLatestTok - streakEarliestTok
    : 0;
  const exploreHit =
    (exploreSteps >= EXPLORE_MIN_STEPS && (exploreFiles.size >= EXPLORE_MIN_FILES || exploreCalls >= EXPLORE_MIN_CALLS)) ||
    (exploreSteps >= EXPLORE_FAST_STEPS && (exploreFiles.size >= EXPLORE_FAST_FILES || streakTokenGrowth >= EXPLORE_FAST_TOKEN_GROWTH));
  if (!message && !ordinaryBlocked && exploreHit) {
    kind = 'exploration';
    const scopeParts = [];
    if (exploreFiles.size > 0) scopeParts.push(`${exploreFiles.size} ${exploreFiles.size === 1 ? 'file' : 'files'}`);
    if (exploreCalls >= EXPLORE_MIN_CALLS) scopeParts.push(`${exploreCalls} read/search calls`);
    if (streakTokenGrowth >= EXPLORE_FAST_TOKEN_GROWTH) scopeParts.push(`+${Math.round(streakTokenGrowth / 1000)}k tokens`);
    const scopeDetail = scopeParts.length ? ` (${scopeParts.join(', ')})` : '';
    message = `[MAGA Fleet · Exploration] ${exploreSteps} consecutive read/command steps${scopeDetail} without delegation. Split remaining independent questions into 2–6 parallel \`flash\` \`scout\` slices via \`invoke_subagent\` (or 1 if inseparable); return file:line findings only and keep live probes in the parent.`;
  }
  if (!message) return null;
  conv.fleetNudge = {
    ...trackedState,
    lastTurnKey: turnKey,
    lastPhaseKey: phaseKey,
    lastEscalationPhaseKey: (kind === 'context-offload' || kind === 'output-offload') ? phaseKey : (st.lastEscalationPhaseKey || ''),
    lastEmitStep: curStep,
    lastCtxEpoch: kind === 'context-offload' ? epochKey : (st.lastCtxEpoch || ''),
    turnEmits: turnEmits + 1,
    epochEmits: epochEmits + 1,
    totalEmits: (Number(st.totalEmits) || 0) + 1,
  };
  return { kind, injectSteps: [{ systemMessage: { systemMessage: message } }] };
}

export function evaluate(event, ctx) {
  if (event !== 'PreInvocation' || !ctx.fleetActive || ctx.escalationHint) return null;
  const rows = Array.isArray(ctx.transcriptRows)
    ? ctx.transcriptRows
    : transcriptRows(ctx.payload?.transcriptPath, ctx.opts?.fsModule || fs);
  let stateChanged = false;
  const res = evaluateFleetNudge(ctx.conv, rows, {
    cwd: ctx.payload?.cwd || '',
    repoPolicy: ctx.repoPolicy,
    onStateChange: () => { stateChanged = true; },
  });
  if (res || stateChanged) ctx.persistAfterInvocation = true;
  return res ? { injectSteps: res.injectSteps } : null;
}
