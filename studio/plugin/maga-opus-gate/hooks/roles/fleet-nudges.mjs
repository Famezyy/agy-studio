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
export const EDIT_MIN_FILES = 4;
export const EDIT_MIN_CLUSTERS = 2;
export const EDIT_MIN_CLUSTER_FILES = 2;
export const FIX_LOOP_MIN_FAILS = 2;
export const FIX_LOOP_MIN_MIXED_TURNS = 3;
export const CONTEXT_OFFLOAD_TOKENS = 200_000;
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
const CMD_NONZERO_RE = /(?:^|\r?\n)Command exited with code [1-9]\d*(?:\.|\s|$)/i;
const CMD_ZERO_RE = /(?:^|\r?\n)Command exited with code 0(?:\.|\s|$)/i;
const READ_FILE_OUTPUT_RE = /(?:^|\r?\n)Showing lines \d+-\d+ of \d+/;
const ROOT_META_FILES = new Set(['changelog.md', 'package.json', 'package-lock.json', 'readme.md']);

function extractCmdStatusHead(content) {
  const s = String(content || '');
  if (!s || READ_FILE_OUTPUT_RE.test(s.slice(0, 200))) return '';
  return s.split(/\r?\nCommand output:/i, 1)[0].slice(0, 800);
}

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

function commonPrefix(segLists) {
  if (!segLists.length) return [];
  let len = segLists[0].length;
  for (let i = 1; i < segLists.length && len > 0; i += 1) {
    let j = 0;
    while (j < len && j < segLists[i].length && segLists[i][j] === segLists[0][j]) j += 1;
    len = j;
  }
  return segLists[0].slice(0, len);
}

export function clusterEditedPaths(relPaths) {
  const cleaned = [...new Set(relPaths.map((p) => String(p || '').replace(/\\/g, '/').replace(/^\/+/, '')).filter(Boolean))]
    .filter((p) => p.includes('/') && !PLAN_EDIT_PATH_RE.test(p) && !ROOT_META_FILES.has(path.posix.basename(p).toLowerCase()));
  if (cleaned.length < EDIT_MIN_FILES) return { total: cleaned.length, clusters: [] };
  const groupByDivergent = (list) => {
    const dirs = list.map((p) => p.split('/').slice(0, -1));
    const pfx = commonPrefix(dirs);
    const map = new Map();
    for (let i = 0; i < list.length; i += 1) {
      const seg = dirs[i][pfx.length] || pfx[pfx.length - 1] || dirs[i][0];
      const key = pfx.length ? `${pfx.join('/')}/${seg}` : seg;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(list[i]);
    }
    return map;
  };
  const finalMap = new Map();
  for (const [k, files] of groupByDivergent(cleaned).entries()) {
    if (files.length >= 4) {
      const sub = groupByDivergent(files);
      if ([...sub.values()].filter((v) => v.length >= EDIT_MIN_CLUSTER_FILES).length >= 2) {
        for (const [sk, sf] of sub.entries()) finalMap.set(sk, sf);
        continue;
      }
    }
    finalMap.set(k, files);
  }
  const clusters = [...finalMap.entries()]
    .map(([name, files]) => ({ name, count: files.length }))
    .filter((c) => c.count >= EDIT_MIN_CLUSTER_FILES)
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  return { total: cleaned.length, clusters };
}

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
  if (st.lastPhaseKey === phaseKey || turnEmits >= MAX_EMITS_PER_TURN || epochEmits >= MAX_EMITS_PER_EPOCH) return null;
  if (Number.isInteger(st.lastEmitStep) && st.lastEmitStep >= 0) {
    const subsequentPlanners = plannerIndices.filter((idx, pos) => rowStep(rows[idx], pos) > st.lastEmitStep).length;
    if (subsequentPlanners < COOLDOWN_PLANNER_STEPS) return null;
  }

  // Receipt grace window (<=3 planner responses after any child/swarm/codex receipt).
  const graceStart = plannerIndices[Math.max(0, plannerIndices.length - RECEIPT_GRACE_WINDOW)];
  for (let i = graceStart; i < rows.length; i += 1) if (isReceiptMessage(rows[i])) return null;
  if (conv.lastVerdict === 'REVISE' && lastUserRow > lastCpRow && /revise|审查|review/i.test(String(rows[lastUserRow]?.content || ''))) return null;

  const rootCache = new Map();
  const isParentOpCmd = (tc) => {
    const cmd = unquoteArg(tc?.args?.CommandLine ?? tc?.args?.command ?? '');
    return Boolean(cmd && isNonDelegatableParentCmd(cmd, cwd, process.platform, repoPolicy));
  };

  const phaseBoundaryRow = Math.max(lastCpRow, lastUserRow, lastReceiptRow);
  let exploreSteps = 0, exploreCalls = 0, exploreBroken = false;
  let streakLatestTok = 0, streakEarliestTok = 0;
  let mixedEditCmdTurns = 0, earliestEditRow = -1;
  let failedCmds = 0, latestFailRow = -1, latestCmdExitKnown = false, lastCmdSucceeded = false;
  const exploreFiles = new Set(), editedFiles = new Set();
  const phasePlannerRows = [];

  for (let i = rows.length - 1; i > phaseBoundaryRow; i -= 1) {
    const r = rows[i];
    if (r.type === 'USER_INPUT' || r.type === 'CHECKPOINT' || isReceiptMessage(r)) break;
    if (r.type === 'GENERIC' || r.type === 'SYSTEM_MESSAGE') {
      const head = extractCmdStatusHead(r.content);
      if (head && CMD_NONZERO_RE.test(head)) {
        failedCmds += 1;
        if (latestFailRow < 0) latestFailRow = i;
        if (!latestCmdExitKnown) { latestCmdExitKnown = true; lastCmdSucceeded = false; }
      } else if (head && CMD_ZERO_RE.test(head)) {
        if (!latestCmdExitKnown) { latestCmdExitKnown = true; lastCmdSucceeded = true; }
      }
      continue;
    }
    if (r.type !== 'PLANNER_RESPONSE') continue;
    const tcs = rowTools(r);
    if (tcs.some((tc) => isDelegationCall(tc) || ['enter_plan_mode', 'exit_plan_mode'].includes(unwrapToolName(tc)))) break;
    phasePlannerRows.push(r);
    if (!tcs.length || tcs.every(isNeutralCall)) continue;

    let hasEdit = false, hasExplore = false, hasDiagCmd = false, hasOther = false, hasParentOp = false;
    let rowExploreCalls = 0;
    const rowExplorePaths = [];
    for (const tc of tcs) {
      if (isNeutralCall(tc)) continue;
      const n = unwrapToolName(tc);
      if (FILE_EDIT_TOOLS_SET.has(n)) {
        const p = extractExplicitPath(tc, cwd, rootCache);
        if (tc.args?.ArtifactMetadata?.RequestFeedback || PLAN_EDIT_PATH_RE.test(p)) continue;
        hasEdit = true;
        if (p) editedFiles.add(p);
      } else if (EXPLORE_TOOLS.has(n)) {
        if (n === 'run_command') {
          if (isParentOpCmd(tc)) { hasParentOp = true; continue; }
          hasExplore = true;
          hasDiagCmd = true;
          rowExploreCalls += 1;
        } else {
          hasExplore = true;
          rowExploreCalls += 1;
          const p = extractExplicitPath(tc, cwd, rootCache);
          if (p) rowExplorePaths.push(p);
        }
      } else {
        hasOther = true;
      }
    }
    if (hasEdit) earliestEditRow = i;
    if (hasEdit && hasDiagCmd) mixedEditCmdTurns += 1;
    if (hasEdit || hasOther || (hasParentOp && !hasExplore)) {
      exploreBroken = true;
    } else if (!exploreBroken && hasExplore) {
      exploreSteps += 1;
      exploreCalls += rowExploreCalls;
      for (const p of rowExplorePaths) exploreFiles.add(p);
      const tok = promptTokens(r);
      if (tok > 0) {
        if (!streakLatestTok) streakLatestTok = tok;
        streakEarliestTok = tok;
      }
    }
  }

  let kind = '', message = '';
  if (!codexUsedThisTurn && editedFiles.size >= EDIT_MIN_FILES) {
    const { total, clusters } = clusterEditedPaths([...editedFiles]);
    if (total >= EDIT_MIN_FILES && clusters.length >= EDIT_MIN_CLUSTERS) {
      const summary = clusters.slice(0, 4).map((c) => `${c.name} (${c.count})`).join(', ');
      kind = 'parallel-workers';
      message = `[MAGA Fleet · Parallel Workers] Edited ${total} files serially across ${clusters.length} independent areas (${summary}). After scope approval, fan out remaining disjoint slices to 2–3 parallel \`worker\` subagents via \`invoke_subagent\` (non-overlapping owned files).`;
    }
  }
  const hasFailAfterEdit = earliestEditRow >= 0 && latestFailRow > earliestEditRow;
  if (!message && ((failedCmds >= FIX_LOOP_MIN_FAILS && hasFailAfterEdit && !lastCmdSucceeded) || mixedEditCmdTurns >= FIX_LOOP_MIN_MIXED_TURNS)) {
    kind = 'fix-loop';
    const detail = failedCmds >= FIX_LOOP_MIN_FAILS
      ? `${failedCmds} failed command/CI runs after inline edits in this phase`
      : `${mixedEditCmdTurns} inline edit+run cycles in this phase`;
    message = codexUsedThisTurn
      ? `[MAGA Fleet · Fix Loop] ${detail}. Offload read-only failure/log triage to \`scout\` via \`invoke_subagent\` (keep Codex as single writer).`
      : `[MAGA Fleet · Fix Loop] ${detail}. Offload the remaining run→fix loop to a \`runner\` subagent (or CI log triage to \`scout\`) via \`invoke_subagent\`.`;
  }
  if (!message && st.lastCtxEpoch !== epochKey && phasePlannerRows.length >= 7) {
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
      const advice = codexUsedThisTurn || earliestEditRow < 0
        ? 'Offload read-only lookups to `scout` via `invoke_subagent`.' + (codexUsedThisTurn ? ' Keep Codex as single writer.' : '')
        : 'Offload further lookups to `scout`, repetitive build/test loops to `runner`, or disjoint edits to `worker` via `invoke_subagent`.';
      message = `[MAGA Fleet · Context ${ctxK}k] Main context is heavy (${inlineCount}/${recentPhase10.length} recent turns inline). ${advice}`;
    }
  }
  const streakTokenGrowth = streakLatestTok > streakEarliestTok && streakEarliestTok > 0
    ? streakLatestTok - streakEarliestTok
    : 0;
  const exploreHit =
    (exploreSteps >= EXPLORE_MIN_STEPS && (exploreFiles.size >= EXPLORE_MIN_FILES || exploreCalls >= EXPLORE_MIN_CALLS)) ||
    (exploreSteps >= EXPLORE_FAST_STEPS && (exploreFiles.size >= EXPLORE_FAST_FILES || streakTokenGrowth >= EXPLORE_FAST_TOKEN_GROWTH));
  if (!message && exploreHit) {
    kind = 'exploration';
    const scopeParts = [];
    if (exploreFiles.size > 0) scopeParts.push(`${exploreFiles.size} ${exploreFiles.size === 1 ? 'file' : 'files'}`);
    if (exploreCalls >= EXPLORE_MIN_CALLS) scopeParts.push(`${exploreCalls} read/search calls`);
    if (streakTokenGrowth >= EXPLORE_FAST_TOKEN_GROWTH) scopeParts.push(`+${Math.round(streakTokenGrowth / 1000)}k tokens`);
    const scopeDetail = scopeParts.length ? ` (${scopeParts.join(', ')})` : '';
    message = `[MAGA Fleet · Exploration] ${exploreSteps} consecutive read/command steps${scopeDetail} without delegation. Offload multi-file, log/transcript, or command-heavy tracing to 1–2 targeted \`flash\` \`scout\` subagents via \`invoke_subagent\`.`;
  }
  if (!message) return null;
  conv.fleetNudge = {
    ...trackedState,
    lastTurnKey: turnKey,
    lastPhaseKey: phaseKey,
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
