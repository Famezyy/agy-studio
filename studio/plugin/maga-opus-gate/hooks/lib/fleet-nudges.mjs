/**
 * Low-friction `maga-fleet` Runtime Delegation Levers & Subagent Cluster Safety Guard.
 * Standalone hook helper using Node built-ins and plugin-local helpers.
 *
 * - P0 `exit_plan_mode` Execution License overwrite (dual-model Plan-Execute alignment)
 * - Red-team Subagent SSH destructive/job-control command `ask` gate
 * - P1 Single-channel `PreInvocation` context-pressure (200k/300k) & planner read-spin nudges
 */
import fs from 'node:fs';
import path from 'node:path';
import { isCodexProHintEligible } from './quota-probe.mjs';
import {
  extractRemoteSubcommands,
  readTranscriptTailUtf8,
  splitTopStatements,
  tokenizeSimpleShell,
} from './escalation.mjs';
import {
  MAX_SUBAGENT_WAIT_SEC,
  WAIT_ENV_ASSIGN_RE,
  estimateWaitCommandSeconds,
  extractBinBase,
  scanBalancedDollarParen,
} from './wait-estimator.mjs';

export { estimateWaitCommandSeconds };
import {
  findGitRootSync,
  isComplexPlanText,
  loadReviewGateConfig,
  matchesLongRunning,
  normalizeRelPath,
  realpathSafe,
  resolveAbsPath,
  sanitizePromptText,
  sha1Short,
} from './git-landing.mjs';

const PLAN_MENTIONS_DELEGATION_RE =
  /(?:Execution license:|\binvoke_subagent\b|(?:\b|_)codex_(?:exec|resume)\b|\bsubagents?\b|子代理|`(?:runner|scout|worker|verifier)`|\b(?:runner|scout|worker|verifier)\s+subagent\b)/i;
const REMOTE_OR_LOOP_SIGNAL_RE = /\b(?:ssh|scp|docker|smoke|benchmark|container|cluster)\b/i;
const TEST_LOOP_SIGNAL_RE = /\b(?:pytest|npm\s+test|cargo\s+test|go\s+test|vitest|jest)\b/i;

const HAZARD_PROC_BINS = new Set(['pkill', 'killall', 'reboot', 'shutdown']);
const DOCKER_DESTRUCTIVE_VERBS = new Set(['rm', 'stop', 'kill', 'restart']);
const SAFE_REMOTE_TMP_TARGET_RE = /^\/tmp\/(?!\*(?:\/|$))(?!\.\.?(?:\/|$))[^/\s]+(?:\/[^\s]*)?$/;

const PLAN_BOUNDARY_TYPES = new Set(['USER_INPUT']);
const PLAN_BOUNDARY_TOOLS = new Set(['exit_plan_mode', 'enter_plan_mode']);
export const EDIT_TOOLS = new Set([
  'edit_file',
  'write_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
]);
const SAFE_CID_KEY_RE = /^[A-Za-z0-9_-]{4,128}$/;
const MAX_CHILD_WAKEUPS = 32;
const PLAN_EXPLORE_TOOLS = new Set([
  'read_file',
  'view_file',
  'grep_search',
  'find_by_name',
  'list_dir',
  'search_web',
  'run_command',
]);
const NEUTRAL_PLANNER_TOOLS = new Set(['update_focus', 'update_steps']);
const NEUTRAL_MCP_STATUS_RE = /(?:^|[_:/.-])codex_(?:status|quota)$/i;

function plannerToolName(toolName, args) {
  const name = typeof toolName === 'string' ? toolName.trim() : '';
  if (name !== 'call_mcp_tool') return name;
  const wrapped = args?.ToolName || args?.tool_name || args?.name;
  return typeof wrapped === 'string' ? wrapped.trim() : '';
}

export function isCodexWriteDelegationTool(toolName, args) {
  return /(?:^|[_:/.-])codex_(?:exec|resume)$/i.test(plannerToolName(toolName, args));
}

function isDelegationCall(tc) {
  return tc?.name === 'invoke_subagent' || tc?.name === 'swarm' || isCodexWriteDelegationTool(tc?.name, tc?.args);
}

function isPlanBoundary(tc) {
  return PLAN_BOUNDARY_TOOLS.has(tc?.name) || isDelegationCall(tc);
}

function isNeutralPlannerToolCall(tc) {
  const name = plannerToolName(tc?.name, tc?.args);
  if (!name) return false;
  if (NEUTRAL_PLANNER_TOOLS.has(name) || NEUTRAL_MCP_STATUS_RE.test(name)) return true;
  if (name.toLowerCase() === 'manage_task') {
    const action = String(tc?.args?.Action ?? tc?.args?.action ?? '').trim().toLowerCase();
    return action === 'status' || action === 'list';
  }
  return false;
}

function normalizeChildWakeups(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries = [];
  for (const [k, v] of Object.entries(raw)) {
    const key = path.basename(String(k || '').trim());
    if (!SAFE_CID_KEY_RE.test(key)) continue;
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      entries.push([key, { count: Math.floor(v), lastStepIdx: -1, nudged: false, updatedAt: 0 }]);
      continue;
    }
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
    const count = Number(v.count);
    const updatedAt = Number(v.updatedAt);
    entries.push([
      key,
      {
        count: Number.isFinite(count) && count >= 0 ? Math.floor(count) : 0,
        lastStepIdx: Number.isInteger(v.lastStepIdx) && v.lastStepIdx >= 0 ? v.lastStepIdx : -1,
        nudged: Boolean(v.nudged),
        updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? Math.floor(updatedAt) : 0,
      },
    ]);
  }
  if (entries.length > MAX_CHILD_WAKEUPS) {
    entries.sort((a, b) => a[1].updatedAt - b[1].updatedAt);
  }
  return Object.fromEntries(entries.slice(-MAX_CHILD_WAKEUPS));
}

export function setChildWakeupEntry(state, cid, entry) {
  if (!state || typeof state !== 'object' || !cid) return;
  if (!state.childWakeups || typeof state.childWakeups !== 'object' || Array.isArray(state.childWakeups)) {
    state.childWakeups = {};
  }
  state.childWakeups[cid] = entry;
  const keys = Object.keys(state.childWakeups);
  if (keys.length > MAX_CHILD_WAKEUPS) {
    state.childWakeups = normalizeChildWakeups(state.childWakeups);
  }
}

export function ensureFleetNudgeState(conv) {
  const src = conv?.fleetNudges && typeof conv.fleetNudges === 'object' ? conv.fleetNudges : {};
  const epoch = src.plannerScoutEpoch;
  const plannerScoutEpoch =
    Number.isInteger(epoch) || (typeof epoch === 'string' && epoch.length > 0) ? epoch : -1;
  const lastCheckpointEpoch =
    typeof src.lastCheckpointEpoch === 'string' && src.lastCheckpointEpoch.length > 0
      ? src.lastCheckpointEpoch
      : Number.isInteger(src.lastCheckpointEpoch)
        ? String(src.lastCheckpointEpoch)
        : '';
  const editFanoutEpoch =
    typeof src.editFanoutEpoch === 'string' && src.editFanoutEpoch.length > 0
      ? src.editFanoutEpoch
      : Number.isInteger(src.editFanoutEpoch)
        ? String(src.editFanoutEpoch)
        : '';
  const rawPollStreak = Number(src.parentPollStreak);
  const ctx200kSent = Boolean(src.ctx200kSent);
  const ctx300kSent = Boolean(src.ctx300kSent);
  const rawCtxCount = Number(src.ctxNudgeCount);
  const ctxNudgeCount =
    Number.isFinite(rawCtxCount) && rawCtxCount >= 0
      ? Math.floor(rawCtxCount)
      : (ctx200kSent ? 1 : 0) + (ctx300kSent ? 1 : 0);
  const ctxBandsSent = Array.isArray(src.ctxBandsSent)
    ? [...new Set(src.ctxBandsSent.map((b) => String(b || '').trim()).filter(Boolean))].slice(-16)
    : [];
  const rawCompactionGen = Number(src.lastCompactionGen);
  const lastCompactionGen = Number.isFinite(rawCompactionGen) && rawCompactionGen >= 0 ? Math.floor(rawCompactionGen) : 0;
  const rawExploreIgnored = Number(src.exploreIgnoredCount);
  const exploreIgnoredCount = Number.isFinite(rawExploreIgnored) && rawExploreIgnored >= 0 ? Math.floor(rawExploreIgnored) : 0;
  const exploreDelegationEpoch = typeof src.exploreDelegationEpoch === 'string' ? src.exploreDelegationEpoch : '';
  const state = {
    ctx200kSent,
    ctx300kSent,
    ctxNudgeCount,
    ctxBandsSent,
    lastCompactionGen,
    plannerScoutEpoch,
    exploreIgnoredCount,
    exploreMuted: Boolean(src.exploreMuted) || exploreIgnoredCount >= 2,
    exploreDelegationEpoch,
    lastCheckpointEpoch,
    editFanoutEpoch,
    pendingNudge: typeof src.pendingNudge === 'string' ? src.pendingNudge : '',
    childWakeups: normalizeChildWakeups(src.childWakeups),
    parentPollStreak: Number.isFinite(rawPollStreak) && rawPollStreak >= 0 ? Math.floor(rawPollStreak) : 0,
    parentPollNudgeSent: Boolean(src.parentPollNudgeSent),
  };
  if (conv && typeof conv === 'object') conv.fleetNudges = state;
  return state;
}

function codexDelegationHint(prefs, quota, now) {
  return isCodexProHintEligible(prefs, quota, { now })
    ? ' For one bounded logic/backend/math module with tests, use `codex_exec` (single writer per worktree, never parallel with `worker`).'
    : '';
}

/**
 * Append a concise `Execution license` footer via `PreToolUse(exit_plan_mode)` `overwrite`
 * so execution models treat delegating loops/research to `runner`/`scout` as executing the plan.
 */
export function buildPlanDelegationOverwrite(rawPlan, exitPlanCalls = 0, repoPolicy, { prefs, quota, now } = {}) {
  const text = typeof rawPlan === 'string' ? rawPlan : '';
  const trimmed = text.trim();
  if (!trimmed || PLAN_MENTIONS_DELEGATION_RE.test(trimmed)) return null;

  const isMultiStep = (trimmed.match(/(?:^|\n)\s*(?:\d+[.)]|[-*])\s+\S/g) || []).length >= 2;
  const hasRemoteSignal = REMOTE_OR_LOOP_SIGNAL_RE.test(trimmed) || matchesLongRunning(trimmed, repoPolicy);
  const hasTestLoopSignal = TEST_LOOP_SIGNAL_RE.test(trimmed) && (trimmed.length >= 220 || isMultiStep);
  const hasOffloadSignal = hasRemoteSignal || hasTestLoopSignal;

  const hint = codexDelegationHint(prefs, quota, now);
  const paths = hint ? trimmed.replace(/\\/g, '/').match(/(?:[\w.-]+\/)+[\w.-]*[\w-]|\b[\w-]+(?:\.[\w-]+)*\.[a-zA-Z]\w*\b/g) : [];
  const showLane = new Set(paths).size >= 3;
  if (!showLane && !isComplexPlanText(trimmed, exitPlanCalls) && !hasOffloadSignal) return null;

  let suffix =
    '\n\n---\nExecution license: `invoke_subagent` for remote tests or >=3-step run-fix loops (`runner`) and file/log lookups (`scout`) counts as execution.';
  if (hasOffloadSignal) {
    suffix += '\nOffload hint: prefer `runner`/`scout`.';
  }
  suffix += hint;
  if (showLane) {
    suffix += '\nLane: Single | Dual(--base) (default Single; assign Codex Lane only for bounded heavy logic/tests, keep <3-file glue & AGENTS.md on Gemini).';
  }
  return { plan: `${text.trimEnd()}${suffix}` };
}

function isKillSignalZeroProbe(tokens) {
  let hasZero = false;
  let hasNonZeroSig = false;
  for (let i = 1; i < tokens.length; i += 1) {
    const t = String(tokens[i] || '');
    if (t === '--') break;
    if (t === '-0' || /^-(?:SIGNULL|NULL)$/i.test(t)) {
      hasZero = true;
      continue;
    }
    if ((t === '-s' || t === '--signal') && i + 1 < tokens.length) {
      const sig = String(tokens[i + 1] || '');
      if (/^(?:0|SIGNULL|NULL)$/i.test(sig)) hasZero = true;
      else hasNonZeroSig = true;
      i += 1;
      continue;
    }
    if (t.startsWith('-')) hasNonZeroSig = true;
  }
  return hasZero && !hasNonZeroSig;
}

function isDestructiveRemoteRm(tokens) {
  let recursive = false;
  let force = false;
  let afterDoubleDash = false;
  const targets = [];
  for (let i = 1; i < tokens.length; i += 1) {
    const t = String(tokens[i] || '');
    if (!afterDoubleDash && t === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && t.startsWith('-')) {
      if (t === '--recursive') recursive = true;
      else if (t === '--force') force = true;
      else if (!t.startsWith('--')) {
        if (/r/i.test(t)) recursive = true;
        if (/f/.test(t)) force = true;
      }
      continue;
    }
    targets.push(t);
  }
  if (!recursive) return false;
  if (!targets.length) return true;
  return !targets.every((p) => SAFE_REMOTE_TMP_TARGET_RE.test(p) && !p.includes('..') && !/(?:^|\/)\.\.?$/.test(p));
}

function isRemoteSubcommandHazardous({ bin, tokens }, repoPolicy) {
  if (!bin) return false;
  if (HAZARD_PROC_BINS.has(bin) || repoPolicy?.hazardBins.has(bin)) return true;
  if (bin === 'kill') return !isKillSignalZeroProbe(tokens);
  if (bin === 'rm') return isDestructiveRemoteRm(tokens);
  if (bin === 'find') return tokens.slice(1).includes('-delete');
  if (bin === 'docker-compose') return (tokens[1] || '').toLowerCase() === 'down';
  if (bin === 'docker') {
    const t1 = (tokens[1] || '').toLowerCase();
    const t2 = (tokens[2] || '').toLowerCase();
    if (DOCKER_DESTRUCTIVE_VERBS.has(t1)) return true;
    if (t1 === 'container' && DOCKER_DESTRUCTIVE_VERBS.has(t2)) return true;
    if (t1 === 'compose' && t2 === 'down') return true;
    return false;
  }
  if (bin === 'kubectl') return tokens.slice(1).some((t) => String(t).toLowerCase() === 'delete');
  return false;
}

/**
 * Guard subagent conversations against destructive or cluster job-control SSH commands.
 */
export function checkSubagentClusterGuard(toolName, args, repoPolicy) {
  if (toolName !== 'run_command') return null;
  const cmdLine = String(args?.CommandLine || args?.command || '').trim();
  if (!cmdLine) return null;
  const subcmds = extractRemoteSubcommands(cmdLine);
  if (subcmds.some((sub) => isRemoteSubcommandHazardous(sub, repoPolicy))) {
    return {
      decision: 'ask',
      reason:
        '[MAGA Fleet · Cluster Guard] Subagent attempted destructive or job-control remote command over SSH; user confirmation required on shared cluster.',
    };
  }
  return null;
}



/**
 * Guard subagent `run_command` calls against long sleep/polling loops (>120s).
 * Leaves bare NotificationTimeoutSeconds unblocked so build/test commands are never rejected.
 */
export function checkSubagentRunCommandWaitGuard(toolName, args) {
  if (toolName !== 'run_command') return null;
  if (args?.IsDaemon === true || String(args?.IsDaemon || '').toLowerCase() === 'true') {
    return null;
  }
  const cmdLine = String(args?.CommandLine || args?.command || '').trim();
  if (!cmdLine) return null;
  if (estimateWaitCommandSeconds(cmdLine) > MAX_SUBAGENT_WAIT_SEC) {
    return {
      decision: 'deny',
      reason:
        '[MAGA Fleet · Bounded Wait Guard] Subagent run_command contains a long sleep/polling loop (>120s). ' +
        'Use <=90s bounded checks, inspect tail logs first to confirm format, print 1 progress line per poll, and return >5m waits to the parent.',
    };
  }
  return null;
}

function parseRowsTail(transcriptPath, fsModule = fs) {
  if (!transcriptPath || typeof transcriptPath !== 'string' || !fsModule.existsSync(transcriptPath)) {
    return [];
  }
  let text = '';
  try {
    text = readTranscriptTailUtf8(transcriptPath, fsModule);
  } catch {
    return [];
  }
  const rows = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const t = rawLine.trim();
    if (!t) continue;
    try {
      const obj = JSON.parse(t);
      if (obj && typeof obj === 'object') rows.push(obj);
    } catch {}
  }
  return rows;
}

function getRowToolCalls(row) {
  return Array.isArray(row?.tool_calls) ? row.tool_calls : Array.isArray(row?.toolCalls) ? row.toolCalls : [];
}

export function getPromptContextTokens(row) {
  if (!row || typeof row !== 'object') return 0;
  const rawInput = Number(row.input_tokens ?? row.inputTokens);
  const rawCache = Number(row.cache_read_tokens ?? row.cacheReadTokens);
  const inTok = Number.isFinite(rawInput) ? rawInput : 0;
  const cacheTok = Number.isFinite(rawCache) ? rawCache : 0;
  return inTok + cacheTok;
}

function buildCheckpointEpochKey(row) {
  if (Number.isInteger(row?.step_index)) return String(row.step_index);
  const ts = String(row?.created_at ?? row?.createdAt ?? row?.timestamp ?? '').trim();
  const content = typeof row?.content === 'string' ? row.content : '';
  return `cp:${sha1Short(`${ts}|${content}`)}`;
}

function buildBoundaryEpochKey(row, boundaryKind, boundaryTc = null) {
  if (Number.isInteger(row?.step_index)) return row.step_index;
  const ts = String(row?.created_at ?? row?.createdAt ?? row?.timestamp ?? '').trim();
  const contentHead = typeof row?.content === 'string' ? row.content.slice(0, 80) : '';
  const tcAnchor = boundaryTc
    ? `${String(boundaryTc.id || '')}:${String(boundaryTc.name || '')}:${JSON.stringify(boundaryTc.args || '').slice(0, 80)}`
    : '';
  return `${boundaryKind}:${sha1Short(ts || contentHead || tcAnchor)}`;
}

function normalizeEditFilePath(raw, cwd = '') {
  const s = String(raw || '').trim();
  if (!s) return '';
  const isAbs = s.startsWith('/') || s.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(s);
  if (cwd || isAbs) return resolveAbsPath(s, cwd).replace(/\\/g, '/');
  return path.posix.normalize(s.replace(/\\/g, '/')).replace(/^\.\//, '');
}

function computeEditFanoutStats(rawPaths, cwd = '', fsModule = fs) {
  const distinctFiles = new Map();
  for (const raw of rawPaths) {
    const norm = normalizeEditFilePath(raw, cwd);
    if (!norm) continue;
    const key = process.platform === 'win32' || process.platform === 'darwin' ? norm.toLowerCase() : norm;
    if (!distinctFiles.has(key)) distinctFiles.set(key, norm);
  }
  const paths = [...distinctFiles.values()];
  if (paths.length === 0) return { fileCount: 0, dirCount: 0 };

  let anchor = '';
  if (cwd) {
    anchor = findGitRootSync(cwd) || realpathSafe(cwd);
  } else {
    for (const p of paths) {
      if ((p.startsWith('/') || /^[A-Za-z]:\//.test(p)) && fsModule.existsSync(p)) {
        anchor = findGitRootSync(p);
        if (anchor) break;
      }
    }
  }

  const topLevelDirs = new Set();
  if (anchor) {
    let allInsideAnchor = true;
    const rootReal = realpathSafe(anchor);
    for (const p of paths) {
      const rel = normalizeRelPath(p, anchor);
      if (!rel) {
        if (realpathSafe(p) === rootReal) topLevelDirs.add('.');
        else {
          allInsideAnchor = false;
          break;
        }
      } else {
        const slash = rel.indexOf('/');
        topLevelDirs.add(slash === -1 ? '.' : rel.slice(0, slash));
      }
    }
    if (allInsideAnchor) {
      return { fileCount: distinctFiles.size, dirCount: topLevelDirs.size };
    }
    topLevelDirs.clear();
  }

  const dirSegLists = paths.map((p) => {
    const dir = path.posix.dirname(p);
    if (dir === '.' || dir === '/') return [];
    return dir.split('/').filter(Boolean);
  });
  let commonLen = dirSegLists[0].length;
  for (let i = 1; i < dirSegLists.length; i += 1) {
    const segs = dirSegLists[i];
    let j = 0;
    while (j < commonLen && j < segs.length) {
      const a = process.platform === 'win32' || process.platform === 'darwin' ? dirSegLists[0][j].toLowerCase() : dirSegLists[0][j];
      const b = process.platform === 'win32' || process.platform === 'darwin' ? segs[j].toLowerCase() : segs[j];
      if (a !== b) break;
      j += 1;
    }
    commonLen = j;
  }
  for (const segs of dirSegLists) {
    topLevelDirs.add(segs[commonLen] || '.');
  }
  return { fileCount: distinctFiles.size, dirCount: topLevelDirs.size };
}

const CTX_NUDGE_BAND_TOKENS = 50_000;
const CTX_NUDGE_MAX_PER_EPOCH = 2;
const EXPLORE_AUTO_MUTE_LIMIT = 2;
const POST_RECEIPT_GRACE_TURNS = 3;
const ALLOWED_EXPLORE_BOUNDARIES = new Set([
  'user',
  'enter_plan_mode',
  'start',
  'exit_plan_mode',
  'delegation',
  'child_receipt',
]);

const CHILD_RECEIPT_SENDER_RE = /\bsender=(?!system\b)[A-Za-z0-9_-]{8,}(?=\s|$)/;
const SYSTEM_SENDER_RE = /\bsender=system(?=\s|$)/i;
const SYSTEM_SUBAGENT_IDLE_RE = /\b(?:subagent|gone idle|most recent response|conversationId)\b/i;
const SYSTEM_NON_RECEIPT_RE =
  /\[MAGA Fleet\b|\b(?:scheduled\s+timer|timer\s+(?:fired|expired|elapsed|wakeup|prompt)|cron\s+(?:job|trigger|fired|schedule|prompt))\b|\b(?:timer|cron)\s*[:\-(]/i;

const TRIVIAL_LANDING_BINS = new Set(['cd', 'pushd', 'sleep', 'echo', 'true']);
const PARENT_LANDING_GIT_SUBS = new Set([
  'merge',
  'push',
  'tag',
  'worktree',
  'commit',
  'status',
  'diff',
  'branch',
  'checkout',
  'reset',
  'fetch',
  'pull',
]);
const LANDING_PKG_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const LANDING_GIT_GLOBAL_VALUE_FLAGS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--exec-path',
  '--config-env',
]);

export function isChildReceiptSystemMessage(row) {
  if (!row || typeof row !== 'object' || row.type !== 'SYSTEM_MESSAGE') return false;
  const content = typeof row.content === 'string' ? row.content : '';
  if (!content.includes('[Message]')) return false;
  if (CHILD_RECEIPT_SENDER_RE.test(content)) return true;
  if (!SYSTEM_SENDER_RE.test(content)) return false;
  const head = content.slice(0, 512);
  if (SYSTEM_NON_RECEIPT_RE.test(head)) return false;
  return SYSTEM_SUBAGENT_IDLE_RE.test(head);
}

function stripAllHeredocBodiesForLanding(cmd) {
  const src = String(cmd || '');
  if (!src.includes('<<')) return src;
  const lines = src.split(/\r?\n/);
  const out = [];
  const pending = [];
  for (const line of lines) {
    if (pending.length > 0) {
      const cur = pending[0];
      const check = cur.stripTabs ? line.replace(/^\t+/, '') : line;
      if (check === cur.delim) pending.shift();
      continue;
    }
    out.push(line);
    let quote = '';
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (quote === "'") {
        if (ch === "'") quote = '';
        continue;
      }
      if (quote === '"') {
        if (ch === '\\' && i + 1 < line.length) i += 1;
        else if (ch === '"') quote = '';
        continue;
      }
      if (ch === '\\' && i + 1 < line.length) {
        i += 1;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        continue;
      }
      if (ch === '<' && line[i + 1] === '<' && line[i + 2] !== '<' && line[i - 1] !== '<') {
        const m = /^<<(-?)\s*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z_][A-Za-z0-9_-]*))/.exec(line.slice(i));
        if (m) {
          const delim = m[2] || m[3] || m[4] || '';
          if (delim) pending.push({ delim, stripTabs: m[1] === '-' });
          i += m[0].length - 1;
        }
      }
    }
  }
  return out.join('\n');
}

function splitLandingCommandSegments(cmdLine) {
  const src = stripAllHeredocBodiesForLanding(cmdLine);
  const segs = [];
  for (const stmt of splitTopStatements(src)) {
    let cur = '';
    let quote = '';
    for (let i = 0; i < stmt.length; i += 1) {
      const ch = stmt[i];
      if (quote === "'") {
        cur += ch;
        if (ch === "'") quote = '';
        continue;
      }
      if (quote === '"') {
        cur += ch;
        if (ch === '\\' && i + 1 < stmt.length) cur += stmt[++i];
        else if (ch === '"') quote = '';
        continue;
      }
      if (ch === '\\' && i + 1 < stmt.length) {
        cur += ch + stmt[++i];
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        cur += ch;
        continue;
      }
      if (ch === '$' && stmt[i + 1] === '(') {
        const end = scanBalancedDollarParen(stmt, i);
        cur += stmt.slice(i, end);
        i = end - 1;
        continue;
      }
      if (ch === '&') {
        const prev = i > 0 ? stmt[i - 1] : '';
        const next = stmt[i + 1] || '';
        if (prev !== '>' && prev !== '<' && next !== '>') {
          if (cur.trim()) segs.push(cur.trim());
          cur = '';
          continue;
        }
      }
      if (ch === '|' || ch === '(' || ch === ')' || ch === '{' || ch === '}') {
        if (cur.trim()) segs.push(cur.trim());
        cur = '';
        continue;
      }
      cur += ch;
    }
    if (cur.trim()) segs.push(cur.trim());
  }
  return segs;
}

function isLandingPkgScript(script) {
  return script === 'deploy' || script === 'doctor' || script === 'smoke:live' || script.startsWith('wt:');
}

export function isParentOnlyLandingCommand(cmdLine, cwd = '', repoPolicy = null) {
  const raw = String(cmdLine || '').trim();
  if (!raw) return false;
  const segs = splitLandingCommandSegments(raw);
  if (!segs.length) return false;

  const policy = repoPolicy || (cwd ? loadReviewGateConfig(cwd) : null);
  const deployPrefixes = Array.isArray(policy?.deployCommands)
    ? policy.deployCommands.map((c) => tokenizeSimpleShell(c)).filter((p) => p.length > 0)
    : [];

  let substantiveCount = 0;
  for (const seg of segs) {
    let tokens = tokenizeSimpleShell(seg);
    let idx = 0;
    while (idx < tokens.length && WAIT_ENV_ASSIGN_RE.test(tokens[idx])) idx += 1;
    while (idx < tokens.length && (tokens[idx] === 'env' || tokens[idx] === 'command' || tokens[idx] === 'exec')) {
      idx += 1;
      while (idx < tokens.length && (WAIT_ENV_ASSIGN_RE.test(tokens[idx]) || tokens[idx] === '-u')) {
        if (tokens[idx] === '-u') idx += 1;
        idx += 1;
      }
    }
    tokens = tokens.slice(idx);
    if (!tokens.length) continue;

    const cmdBase = extractBinBase(tokens[0]);
    if (!cmdBase) continue;
    if (TRIVIAL_LANDING_BINS.has(cmdBase)) continue;

    if (deployPrefixes.some((prefix) => prefix.every((tok, index) => tok === tokens[index]))) {
      substantiveCount += 1;
      continue;
    }

    if (cmdBase === 'launchctl') {
      substantiveCount += 1;
      continue;
    }

    if (cmdBase === 'git') {
      let sub = '';
      for (let i = 1; i < tokens.length; i += 1) {
        const tok = tokens[i];
        if (tok === '--') break;
        if (LANDING_GIT_GLOBAL_VALUE_FLAGS.has(tok) && i + 1 < tokens.length) {
          i += 1;
          continue;
        }
        if (tok.startsWith('-')) continue;
        sub = tok.toLowerCase();
        break;
      }
      if (sub && PARENT_LANDING_GIT_SUBS.has(sub)) {
        substantiveCount += 1;
        continue;
      }
      return false;
    }

    if (LANDING_PKG_MANAGERS.has(cmdBase)) {
      const pos = [];
      for (let i = 1; i < tokens.length; i += 1) {
        const tok = tokens[i];
        if ((tok === '--prefix' || tok === '-C' || tok === '--cwd') && i + 1 < tokens.length) {
          i += 1;
          continue;
        }
        if (tok.startsWith('--prefix=')) continue;
        if (tok === '--') break;
        if (tok.startsWith('-')) continue;
        pos.push(tok.toLowerCase());
      }
      const p0 = pos[0] || '';
      const p1 = pos[1] || '';
      if ((p0 === 'run' && isLandingPkgScript(p1)) || isLandingPkgScript(p0)) {
        substantiveCount += 1;
        continue;
      }
      return false;
    }

    return false;
  }

  return substantiveCount > 0;
}

/**
 * Single-channel `PreInvocation` delegation nudge:
 * 0) One-shot `pendingNudge` queued by PreToolUse fleet guards (anti-polling / reuse cap).
 * 1) Context >= 200k: deduped per 50k band + cid-hash, capped at <=2 fires per compaction epoch.
 * 2) Multi-file inline edit fan-out check: >=6 distinct files across >=2 top-level areas without delegation.
 * 3) Consolidated inline-work Exploration check: counts read/search/command AND inline edit/write steps,
 *    auto-mutes after 2 ignored nudges without delegation, and resets on delegation or compaction.
 */
export function evaluateFleetPreInvocationNudge(
  conv,
  transcriptPath,
  { fsModule = fs, onStateChange, cwd = '', cid = '', compactionGen, checkpointCount, repoPolicy = null, prefs, quota, now } = {}
) {
  const st = ensureFleetNudgeState(conv);
  const markChanged = () => {
    if (typeof onStateChange === 'function') onStateChange();
  };

  if (st.pendingNudge) {
    const msg = st.pendingNudge;
    st.pendingNudge = '';
    markChanged();
    return {
      injectSteps: [{ systemMessage: { systemMessage: msg } }],
    };
  }

  const rows = parseRowsTail(transcriptPath, fsModule);
  if (!rows.length) return null;

  // Detect latest completed compaction checkpoint / compaction generation advance and reset epoch caps.
  let lastCpIdx = -1;
  let cpEpoch = '';
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const r = rows[i];
    if (r.type === 'CHECKPOINT' && (!r.status || String(r.status).toUpperCase() === 'DONE')) {
      lastCpIdx = i;
      cpEpoch = buildCheckpointEpochKey(r);
      break;
    }
  }
  let compactionAdvanced = false;
  if (cpEpoch && cpEpoch !== st.lastCheckpointEpoch) {
    st.lastCheckpointEpoch = cpEpoch;
    compactionAdvanced = true;
  }
  const rawGen = compactionGen ?? checkpointCount;
  if (Number.isInteger(rawGen) && rawGen > st.lastCompactionGen) {
    st.lastCompactionGen = rawGen;
    compactionAdvanced = true;
  }
  if (compactionAdvanced) {
    st.ctx200kSent = false;
    st.ctx300kSent = false;
    st.ctxNudgeCount = 0;
    st.ctxBandsSent = [];
    st.exploreIgnoredCount = 0;
    st.exploreMuted = false;
    st.exploreDelegationEpoch = '';
    markChanged();
  }

  const rowsAfterCp = lastCpIdx >= 0 ? rows.slice(lastCpIdx + 1) : rows;
  const plannerRows = rowsAfterCp.filter((r) => r.type === 'PLANNER_RESPONSE');
  if (!plannerRows.length) return null;

  // Reset exploration auto-mute on new Fleet or Codex delegation in the current epoch.
  let latestDelegationKey = '';
  for (let i = rowsAfterCp.length - 1; i >= 0; i -= 1) {
    const r = rowsAfterCp[i];
    if (r.type !== 'PLANNER_RESPONSE') continue;
    const delTc = getRowToolCalls(r).find(isDelegationCall);
    if (delTc) {
      latestDelegationKey = String(buildBoundaryEpochKey(r, String(delTc.name), delTc));
      break;
    }
  }
  if (latestDelegationKey && latestDelegationKey !== st.exploreDelegationEpoch) {
    st.exploreDelegationEpoch = latestDelegationKey;
    if (st.exploreIgnoredCount > 0 || st.exploreMuted) {
      st.exploreIgnoredCount = 0;
      st.exploreMuted = false;
    }
    markChanged();
  }

  // Compute post-receipt integration grace window (<=3 planner turns since latest child receipt).
  let lastReceiptIdx = -1;
  for (let i = rowsAfterCp.length - 1; i >= 0; i -= 1) {
    if (isChildReceiptSystemMessage(rowsAfterCp[i])) {
      lastReceiptIdx = i;
      break;
    }
  }
  let inPostReceiptGrace = false;
  if (lastReceiptIdx >= 0) {
    let turnsSinceLastReceipt = 0;
    for (let i = lastReceiptIdx + 1; i < rowsAfterCp.length; i += 1) {
      if (rowsAfterCp[i].type === 'PLANNER_RESPONSE') turnsSinceLastReceipt += 1;
    }
    inPostReceiptGrace = turnsSinceLastReceipt <= POST_RECEIPT_GRACE_TURNS;
  }

  let resolvedRepoPolicy = repoPolicy;
  let loadedRepoPolicy = Boolean(repoPolicy);
  const getRepoPolicy = () => {
    if (!loadedRepoPolicy) {
      loadedRepoPolicy = true;
      resolvedRepoPolicy = cwd ? loadReviewGateConfig(cwd) : null;
    }
    return resolvedRepoPolicy;
  };

  // Compute current inline-work streak (reads/search/commands AND inline edits/writes).
  let boundaryIdx = cpEpoch ? `cp:${cpEpoch}` : 0;
  let boundaryKind = 'start';
  let exploreStreak = 0;
  let editStepsInStreak = 0;
  let exploreOnlyStepsInStreak = 0;
  for (let i = rowsAfterCp.length - 1; i >= 0; i -= 1) {
    const r = rowsAfterCp[i];
    if (PLAN_BOUNDARY_TYPES.has(r.type)) {
      boundaryIdx = buildBoundaryEpochKey(r, 'user');
      boundaryKind = 'user';
      break;
    }
    if (isChildReceiptSystemMessage(r)) {
      boundaryIdx = buildBoundaryEpochKey(r, 'child_receipt');
      boundaryKind = 'child_receipt';
      break;
    }
    if (r.type !== 'PLANNER_RESPONSE') continue;
    const tcs = getRowToolCalls(r);
    if (!tcs.length) continue;

    let hitBoundaryTool = false;
    let neutralCount = 0;
    let hasExplore = false;
    let hasEdit = false;
    let hasOther = false;
    for (const tc of tcs) {
      const name = String(tc?.name || '');
      if (isPlanBoundary(tc)) {
        boundaryIdx = buildBoundaryEpochKey(r, name, tc);
        boundaryKind = PLAN_BOUNDARY_TOOLS.has(name) ? name : 'delegation';
        hitBoundaryTool = true;
        break;
      }
      if (isNeutralPlannerToolCall(tc)) {
        neutralCount += 1;
        continue;
      }
      if (EDIT_TOOLS.has(name)) {
        hasEdit = true;
        continue;
      }
      if (!PLAN_EXPLORE_TOOLS.has(name)) {
        hasOther = true;
        continue;
      }
      if (name === 'run_command') {
        const cmd = String(tc?.args?.CommandLine ?? tc?.args?.command ?? '');
        if (!cmd) hasOther = true;
        else if (isParentOnlyLandingCommand(cmd, cwd, getRepoPolicy())) neutralCount += 1;
        else hasExplore = true;
      } else {
        hasExplore = true;
      }
    }
    if (hitBoundaryTool) break;
    if (hasOther) {
      boundaryIdx = buildBoundaryEpochKey(r, 'other', tcs[0]);
      break;
    }
    if (neutralCount === tcs.length) continue;
    if (hasExplore || hasEdit) {
      exploreStreak += 1;
      if (hasEdit) editStepsInStreak += 1;
      if (hasExplore) exploreOnlyStepsInStreak += 1;
    } else {
      break;
    }
  }

  const delegationNudge = (message) => ({
    injectSteps: [{ systemMessage: { systemMessage: message + codexDelegationHint(prefs, quota, now) } }],
  });

  // 1. Context-pressure check: 50k token band + cid-hash dedupe, capped at <=2 fires per compaction epoch.
  let latestTokens = 0;
  for (let i = plannerRows.length - 1; i >= 0; i -= 1) {
    const tok = getPromptContextTokens(plannerRows[i]);
    if (tok > 0) {
      latestTokens = tok;
      break;
    }
  }

  const recent10 = plannerRows.slice(-10);
  const recentHasDelegation = recent10.some((r) => getRowToolCalls(r).some(isDelegationCall));
  const noisyCount = recent10.filter((r) =>
    getRowToolCalls(r).some((tc) => {
      if (tc?.name === 'read_file' || EDIT_TOOLS.has(tc?.name)) return true;
      if (tc?.name === 'run_command') {
        const cmd = String(tc?.args?.CommandLine ?? tc?.args?.command ?? '');
        return !isParentOnlyLandingCommand(cmd, cwd, getRepoPolicy());
      }
      return false;
    })
  ).length;
  const noisyRatio = recent10.length > 0 ? noisyCount / recent10.length : 0;

  if (
    !inPostReceiptGrace &&
    latestTokens >= 200_000 &&
    st.ctxNudgeCount < CTX_NUDGE_MAX_PER_EPOCH &&
    recent10.length >= 6 &&
    noisyRatio >= 0.7 &&
    !recentHasDelegation
  ) {
    const effectiveCid = String(cid || conv?.__cid || conv?.cid || '').trim();
    const cidHash = sha1Short(effectiveCid || transcriptPath || 'session', 8);
    const band = Math.floor(latestTokens / CTX_NUDGE_BAND_TOKENS);
    const bandKey = `${cidHash}:${band}`;
    if (!st.ctxBandsSent.includes(bandKey)) {
      st.ctxNudgeCount += 1;
      st.ctxBandsSent = [...st.ctxBandsSent, bandKey].slice(-16);
      st.ctx200kSent = true;
      if (latestTokens >= 300_000) st.ctx300kSent = true;
      st.plannerScoutEpoch = boundaryIdx;
      markChanged();
      const ctxK = Math.round(latestTokens / 1000);
      const msg =
        latestTokens >= 300_000
          ? `[MAGA Fleet · Context ${ctxK}k] Main context is heavily loaded while recent steps are mostly inline reads/commands/edits. ` +
            'Offload parallel disjoint edits to `worker`, log mining/research to `scout`, and iterative run->fix checks to `runner` via `invoke_subagent` (delegating steps IS executing the plan).'
          : `[MAGA Fleet · Context ${ctxK}k] Main context passed ${band * 50}k during heavy inline exploration/command/edit runs. ` +
            'Delegate parallel disjoint edits to `worker`, further exploration to `scout`, or test/smoke loops to `runner` via `invoke_subagent` so the parent stays clean.';
      return delegationNudge(msg);
    }
  }

  // 2. Multi-file inline edit fan-out check (>=6 distinct files across >=2 top-level areas without delegation).
  let editBoundaryIdx = cpEpoch ? `cp:${cpEpoch}` : 'start';
  const rawEditedPaths = [];
  for (let i = rowsAfterCp.length - 1; i >= 0; i -= 1) {
    const r = rowsAfterCp[i];
    if (PLAN_BOUNDARY_TYPES.has(r.type)) {
      editBoundaryIdx = String(buildBoundaryEpochKey(r, 'user'));
      break;
    }
    if (r.type !== 'PLANNER_RESPONSE') continue;
    const tcs = getRowToolCalls(r);
    if (!tcs.length) continue;
    const boundaryTc = tcs.find(isPlanBoundary);
    if (boundaryTc) {
      editBoundaryIdx = String(buildBoundaryEpochKey(r, String(boundaryTc.name), boundaryTc));
      break;
    }
    for (const tc of tcs) {
      const name = String(tc?.name || '');
      if (!EDIT_TOOLS.has(name)) continue;
      const rawFile = String(tc?.args?.Path || tc?.args?.TargetFile || tc?.args?.path || tc?.args?.AbsolutePath || '').trim();
      if (rawFile) rawEditedPaths.push(rawFile);
    }
  }

  if (rawEditedPaths.length >= 6 && st.editFanoutEpoch !== editBoundaryIdx) {
    const { fileCount, dirCount } = computeEditFanoutStats(rawEditedPaths, cwd, fsModule);
    if (fileCount >= 6 && dirCount >= 2) {
      st.editFanoutEpoch = editBoundaryIdx;
      st.plannerScoutEpoch = boundaryIdx;
      markChanged();
      return delegationNudge(
        `[MAGA Fleet · Parallel Workers] Edited ${fileCount} distinct files across ${dirCount} areas inline without delegation. ` +
        'For independent clusters (>=3 files each), fan out 2-4 parallel `worker` subagents with disjoint `Owned files` instead of editing serially in the parent.'
      );
    }
  }

  // 3. Consolidated Exploration check (read/search/command + inline edits/writes; auto-mutes after 2 ignored nudges).
  const hasOnlyEdits = editStepsInStreak > 0 && exploreOnlyStepsInStreak === 0;
  const minExploreStreak = boundaryKind === 'enter_plan_mode' ? 5 : hasOnlyEdits ? 8 : 6;
  const inReviewRevision = conv?.lastReviewOutcome === 'needs_revision' || conv?.lastReviewOutcome === 'escalate_opus';
  if (
    !inPostReceiptGrace &&
    !inReviewRevision &&
    !st.exploreMuted &&
    st.exploreIgnoredCount < EXPLORE_AUTO_MUTE_LIMIT &&
    ALLOWED_EXPLORE_BOUNDARIES.has(boundaryKind) &&
    exploreStreak >= minExploreStreak &&
    st.plannerScoutEpoch !== boundaryIdx
  ) {
    st.plannerScoutEpoch = boundaryIdx;
    st.exploreIgnoredCount += 1;
    st.exploreMuted = st.exploreIgnoredCount >= EXPLORE_AUTO_MUTE_LIMIT;
    markChanged();
    const stepKinds = editStepsInStreak > 0 ? 'read/search/command/edit' : 'read/search/command';
    const msg =
      `[MAGA Fleet · Exploration] ${exploreStreak} consecutive inline ${stepKinds} steps without delegation. ` +
      'Fan out 2-3 parallel `scout` subagents (`model: "flash"`) for independent multi-file/log/doc lookup targets, `worker` for disjoint edits, or `runner` for iterative checks.';
    return delegationNudge(msg);
  }

  return null;
}

export function sanitizeFleetDisplay(str, maxLen = 120) {
  return sanitizePromptText(str, maxLen);
}
