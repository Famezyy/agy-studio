/**
 * Lean, high-SNR `PreInvocation` Fleet delegation advisories for `maga-opus-gate`.
 * Runs strictly for parent sessions when `ctx.fleetActive && !ctx.escalationHint`.
 * Reuses parsed `ctx.transcriptRows` from escalation (zero extra process or I/O).
 */
import fs from 'node:fs';
import path from 'node:path';
import { FILE_EDIT_TOOLS_SET, PLAN_EDIT_PATH_RE, rowTools, transcriptRows } from '../lib/escalation.mjs';
import { detectLandingAction, findGitRootSync, normalizeRelPath } from '../lib/git-landing.mjs';

export const EXPLORE_MIN_STEPS = 10;
export const EXPLORE_MIN_FILES = 5;
export const EDIT_MIN_FILES = 6;
export const EDIT_MIN_CLUSTERS = 2;
export const EDIT_MIN_CLUSTER_FILES = 2;
export const CONTEXT_OFFLOAD_TOKENS = 200_000;
export const COOLDOWN_PLANNER_STEPS = 25;
export const MAX_EMITS_PER_EPOCH = 2;
const RECENT_DELEGATION_WINDOW = 10;
const RECEIPT_GRACE_WINDOW = 3;

const EXPLORE_TOOLS = new Set(['read_file', 'view_file', 'grep_search', 'find_by_name', 'list_dir', 'search_web', 'run_command']);
const NEUTRAL_TOOLS = new Set(['update_focus', 'update_steps']);
const NEUTRAL_CODEX_RE = /(?:^|[_:/.-])codex_(?:status|quota)$/i;
const CODEX_WRITE_RE = /(?:^|[_:/.-])codex_(?:exec|resume)$/i;
const CHILD_SENDER_RE = /\bsender=[0-9a-f-]{8,}(?!\/task-)\b/i;
const SWARM_MSG_RE = /\[swarm\]|\[board\]/i;
const ROOT_META_FILES = new Set(['changelog.md', 'package.json', 'package-lock.json', 'readme.md']);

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

const isReceiptMessage = (row) => row?.type === 'SYSTEM_MESSAGE' && (CHILD_SENDER_RE.test(String(row.content || '')) || SWARM_MSG_RE.test(String(row.content || '')));
const promptTokens = (row) => (Number(row?.input_tokens ?? row?.inputTokens) || 0) + (Number(row?.cache_read_tokens ?? row?.cacheReadTokens) || 0);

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

export function evaluateFleetNudge(conv, rows, { cwd = '', repoPolicy = null, onStateChange } = {}) {
  if (!Array.isArray(rows) || !rows.length || !conv) return null;

  let lastCpRow = -1, lastUserRow = -1;
  let swarmBusy = false, codexSeenAfterUser = false, runningAsync = false;
  const plannerIndices = [];
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i];
    if (r.type === 'CHECKPOINT') { lastCpRow = i; swarmBusy = false; runningAsync = false; }
    else if (r.type === 'USER_INPUT') { lastUserRow = i; swarmBusy = false; codexSeenAfterUser = false; runningAsync = false; }
    else if (r.type === 'SYSTEM_MESSAGE') {
      const c = String(r.content || '');
      if (SWARM_MSG_RE.test(c)) swarmBusy = false;
      if (/finished with result/i.test(c)) runningAsync = false;
    } else if (r.type === 'PLANNER_RESPONSE') {
      plannerIndices.push(i);
      for (const tc of rowTools(r)) {
        const n = unwrapToolName(tc);
        if (n === 'swarm') {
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

  const lastRow = rows[plannerIndices[plannerIndices.length - 1]];
  const curStep = Number.isInteger(lastRow?.step_index) ? lastRow.step_index : plannerIndices.length - 1;
  const cpStep = lastCpRow >= 0 ? (rows[lastCpRow]?.step_index ?? lastCpRow) : -1;
  const userStep = lastUserRow >= 0 ? (rows[lastUserRow]?.step_index ?? lastUserRow) : -1;

  const prev = conv.fleetNudge && typeof conv.fleetNudge === 'object' ? conv.fleetNudge : {};
  const prevEpochKey = prev.lastSeenEpochKey || prev.epochKey || 'start';
  const prevCpStep = stepNumOfKey(prevEpochKey, 'cp:');
  const newerCheckpoint = cpStep >= 0 && cpStep > prevCpStep;
  const epochKey = newerCheckpoint ? `cp:${cpStep}` : prevEpochKey;

  const prevTurnKey = prev.lastSeenTurnKey || prev.lastTurnKey || '';
  const prevUserStep = stepNumOfKey(prevTurnKey, 'u:');
  const newerUser = userStep >= 0 && userStep > prevUserStep;
  const turnKey = newerUser ? `u:${userStep}` : (prevTurnKey || (userStep >= 0 ? `u:${userStep}` : epochKey));

  const epochEmits = newerCheckpoint ? 0 : (Number(prev.epochEmits) || 0);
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
    lastEmitStep: Number.isInteger(prev.lastEmitStep) ? prev.lastEmitStep : -1,
    lastCtxEpoch: prev.lastCtxEpoch || '',
    epochKey,
    lastSeenEpochKey: epochKey,
    epochEmits,
    totalEmits: Number(prev.totalEmits) || 0,
    codexWriteTurnKey: nextCodexTurnKey,
  };
  const trackingChanged =
    trackedState.lastSeenTurnKey !== (prev.lastSeenTurnKey || '') ||
    trackedState.lastSeenEpochKey !== (prev.lastSeenEpochKey || '') ||
    trackedState.epochKey !== (prev.epochKey || '') ||
    trackedState.epochEmits !== (Number(prev.epochEmits) || 0) ||
    trackedState.codexWriteTurnKey !== prevCodexTurnKey;
  if (trackingChanged) {
    conv.fleetNudge = trackedState;
    onStateChange?.();
  }
  const st = conv.fleetNudge || trackedState;

  if (swarmBusy || runningAsync) return null;
  if (st.lastTurnKey === turnKey || epochEmits >= MAX_EMITS_PER_EPOCH) return null;
  if (Number.isInteger(st.lastEmitStep) && st.lastEmitStep >= 0 && curStep >= st.lastEmitStep && (curStep - st.lastEmitStep) < COOLDOWN_PLANNER_STEPS) return null;

  // Uniform cooldown after recent delegation (<=10 planner responses) or child/swarm receipt (<=3).
  const recent10 = plannerIndices.slice(-RECENT_DELEGATION_WINDOW);
  if (recent10.some((idx) => rowTools(rows[idx]).some(isDelegationCall))) return null;
  const graceStart = plannerIndices[Math.max(0, plannerIndices.length - RECEIPT_GRACE_WINDOW)];
  for (let i = graceStart; i < rows.length; i += 1) if (isReceiptMessage(rows[i])) return null;
  if (conv.lastVerdict === 'REVISE' && lastUserRow > lastCpRow && /revise|审查|review/i.test(String(rows[lastUserRow]?.content || ''))) return null;

  const rootCache = new Map();
  const isLandingCmd = (tc) => {
    const cmd = unquoteArg(tc?.args?.CommandLine ?? tc?.args?.command ?? '');
    return Boolean(cmd && detectLandingAction(cmd, cwd, process.platform, repoPolicy));
  };

  let exploreSteps = 0, exploreBroken = false;
  const exploreFiles = new Set(), editedFiles = new Set();
  for (let i = rows.length - 1; i > Math.max(lastCpRow, -1); i -= 1) {
    const r = rows[i];
    if (r.type === 'USER_INPUT' || r.type === 'CHECKPOINT' || isReceiptMessage(r)) break;
    if (r.type !== 'PLANNER_RESPONSE') continue;
    const tcs = rowTools(r);
    if (!tcs.length) continue;
    if (tcs.some((tc) => isDelegationCall(tc) || unwrapToolName(tc) === 'exit_plan_mode')) break;
    if (tcs.every(isNeutralCall)) continue;
    let hasEdit = false, hasExplore = false, hasOther = false;
    for (const tc of tcs) {
      if (isNeutralCall(tc)) continue;
      const n = unwrapToolName(tc);
      if (FILE_EDIT_TOOLS_SET.has(n)) {
        hasEdit = true;
        const p = extractExplicitPath(tc, cwd, rootCache);
        if (p) editedFiles.add(p);
      } else if (EXPLORE_TOOLS.has(n)) {
        if (n === 'run_command' && isLandingCmd(tc)) continue;
        hasExplore = true;
        if (n !== 'run_command') {
          const p = extractExplicitPath(tc, cwd, rootCache);
          if (p) exploreFiles.add(p);
        }
      } else {
        hasOther = true;
      }
    }
    if (hasEdit || hasOther) exploreBroken = true;
    else if (!exploreBroken && hasExplore) exploreSteps += 1;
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
  if (!message && st.lastCtxEpoch !== epochKey && recent10.length >= 7) {
    const latestTok = promptTokens(lastRow);
    const inlineCount = recent10.filter((idx) => rowTools(rows[idx]).some((tc) => {
      const n = unwrapToolName(tc);
      return FILE_EDIT_TOOLS_SET.has(n) || n === 'read_file' || (n === 'run_command' && !isLandingCmd(tc));
    })).length;
    if (latestTok >= CONTEXT_OFFLOAD_TOKENS && inlineCount >= 7) {
      kind = 'context-offload';
      const ctxK = Math.round(latestTok / 1000);
      message = codexUsedThisTurn
        ? `[MAGA Fleet · Context ${ctxK}k] Main context is heavy (${inlineCount}/10 recent turns inline). Offload read-only lookups to \`scout\` via \`invoke_subagent\` (keep Codex as single writer).`
        : `[MAGA Fleet · Context ${ctxK}k] Main context is heavy (${inlineCount}/10 recent turns inline). Offload further lookups to \`scout\`, repetitive build/test loops to \`runner\`, or disjoint edits to \`worker\` via \`invoke_subagent\`.`;
    }
  }
  if (!message && exploreSteps >= EXPLORE_MIN_STEPS && exploreFiles.size >= EXPLORE_MIN_FILES) {
    kind = 'exploration';
    message = `[MAGA Fleet · Exploration] ${exploreSteps} consecutive read/command steps across ${exploreFiles.size} files without delegation. Offload multi-file or parallel codebase tracing to 1–2 targeted \`flash\` \`scout\` subagents via \`invoke_subagent\`.`;
  }
  if (!message) return null;
  conv.fleetNudge = {
    ...trackedState,
    lastTurnKey: turnKey,
    lastEmitStep: curStep,
    lastCtxEpoch: kind === 'context-offload' ? epochKey : (st.lastCtxEpoch || ''),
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
