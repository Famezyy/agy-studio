// Shared plan license, child reuse limits and subagent command guards.
import path from 'node:path';
import { isCodexProHintEligible } from './quota-probe.mjs';
import { extractRemoteSubcommands } from './escalation.mjs';
import { MAX_SUBAGENT_WAIT_SEC, estimateWaitCommandSeconds } from './wait-estimator.mjs';
import { isComplexPlanText, matchesLongRunning } from './git-landing.mjs';

const PLAN_MENTIONS_FLEET_OFFLOAD_RE =
  /(?:\binvoke_subagent\b|\bsub-?agents?\b|子代理|`(?:runner|scout|worker)`|\bswarm\b)/i;
const PLAN_MENTIONS_CODEX_WRITE_RE = /(?:\b|_)codex_(?:exec|resume)\b/i;
const PLAN_MENTIONS_WORKER_WRITE_RE = /`worker`/i;
const NO_DELEGATION_RE =
  /(?:do not|don't|never|without|no)\s+(?:use\s+|spawn\s+|invoke\s+)?(?:sub-?agents?|invoke_subagent|delegat\w*|workers?|runners?|scouts?)|不(?:要|用|得|需)(?:使用|派发|调用)?子代理|无需子代理/i;
const REMOTE_OR_LOOP_SIGNAL_RE = /\b(?:ssh|scp|docker|smoke|benchmark|container|cluster)\b/i;
const TEST_LOOP_SIGNAL_RE = /\b(?:pytest|npm\s+test|cargo\s+test|go\s+test|vitest|jest)\b/i;

const HAZARD_PROC_BINS = new Set(['pkill', 'killall', 'reboot', 'shutdown']);
const DOCKER_DESTRUCTIVE_VERBS = new Set(['rm', 'stop', 'kill', 'restart']);
const SAFE_REMOTE_TMP_TARGET_RE = /^\/tmp\/(?!\*(?:\/|$))(?!\.\.?(?:\/|$))[^/\s]+(?:\/[^\s]*)?$/;

const SAFE_CID_KEY_RE = /^[A-Za-z0-9_-]{4,128}$/;
const MAX_CHILD_WAKEUPS = 32;

export function normalizeChildWakeups(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries = [];
  for (const [k, v] of Object.entries(raw)) {
    const key = path.basename(String(k || '').trim());
    if (!SAFE_CID_KEY_RE.test(key)) continue;
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
    const count = Number(v.count), updatedAt = Number(v.updatedAt);
    entries.push([
      key,
      {
        count: Number.isFinite(count) && count >= 0 ? Math.floor(count) : 0,
        lastStepIdx: Number.isInteger(v.lastStepIdx) && v.lastStepIdx >= 0 ? v.lastStepIdx : -1,
        updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? Math.floor(updatedAt) : 0,
      },
    ]);
  }
  if (entries.length > MAX_CHILD_WAKEUPS) entries.sort((a, b) => a[1].updatedAt - b[1].updatedAt);
  return Object.fromEntries(entries.slice(-MAX_CHILD_WAKEUPS));
}

export function setChildWakeupEntry(state, cid, entry) {
  if (!state || typeof state !== 'object' || !cid) return;
  if (!state.childWakeups || typeof state.childWakeups !== 'object' || Array.isArray(state.childWakeups)) {
    state.childWakeups = {};
  }
  state.childWakeups[cid] = entry;
  const keys = Object.keys(state.childWakeups);
  if (keys.length > MAX_CHILD_WAKEUPS) state.childWakeups = normalizeChildWakeups(state.childWakeups);
}

function codexDelegationHint(prefs, quota, now) {
  return isCodexProHintEligible(prefs, quota, { now })
    ? '\nCapability split: route bounded, test-backed non-UI implementation/refactor/debug work to `codex_exec` (single writer per worktree, never parallel with `worker`); keep UI, glue, and host checks on Gemini.'
    : '';
}

/** Local recovery applies independently of Fleet and its optional delegation hints. */
export function buildPlanDelegationOverwrite(rawPlan, exitPlanCalls = 0, repoPolicy, { prefs, quota, now, fleetActive = true } = {}) {
  const text = typeof rawPlan === 'string' ? rawPlan : '', trimmed = text.trim();
  if (!trimmed || /^Execution license:/im.test(trimmed)) return null;

  const isMultiStep = (trimmed.match(/^[ \t]*(?:\d+[.)]|[-*])[ \t]+\S/gm) || []).length >= 2;
  const hasRemoteSignal = REMOTE_OR_LOOP_SIGNAL_RE.test(trimmed) || matchesLongRunning(trimmed, repoPolicy);
  const hasTestLoopSignal = TEST_LOOP_SIGNAL_RE.test(trimmed) && (trimmed.length >= 220 || isMultiStep);
  const hasOffloadSignal = hasRemoteSignal || hasTestLoopSignal;

  const hint = codexDelegationHint(prefs, quota, now);
  const paths = trimmed.replace(/\\/g, '/').match(/(?:[\w.-]+\/)+[\w.-]*[\w-]|\b[\w-]+(?:\.[\w-]+)*\.[a-zA-Z]\w*\b/g) || [];
  const hasMultiPath = new Set(paths).size >= 3;
  const needsDelegation = hasMultiPath || isComplexPlanText(trimmed, exitPlanCalls) || hasOffloadSignal;
  if (!isMultiStep && !needsDelegation) return null;

  const hasExplicitOwnerField = /^\s*(?:[-*+]\s+)?(?:\*\*)?Execution owner(?:\*\*)?\s*:/im.test(trimmed);
  const hasExplicitLaneField = /^\s*(?:[-*+]\s+)?(?:\*\*)?Lane(?:\*\*)?\s*:/im.test(trimmed);
  const hasCodexWrite = PLAN_MENTIONS_CODEX_WRITE_RE.test(trimmed);
  const hasWorkerWrite = PLAN_MENTIONS_WORKER_WRITE_RE.test(trimmed);
  const hasFleetOffload = PLAN_MENTIONS_FLEET_OFFLOAD_RE.test(trimmed) || hasCodexWrite;
  const hasWriteOwner = hasExplicitOwnerField || hasCodexWrite || hasWorkerWrite;
  const codexEnabled = prefs?.codexPluginEnabled !== false && prefs?.codexExecEnabled === true;
  const ownerOptions = codexEnabled ? 'High | Codex' : 'High';
  const showLane = Boolean(hint) && hasMultiPath && !hasExplicitLaneField;
  const laneLine = '\nLane: Single (High | Codex) | Dual(--base) — single Codex writer is a valid Single lane; use Dual(--base) when disjoint UI/glue runs on Gemini in parallel (keep AGENTS.md on parent).';

  let suffix = '\n\n---\nExecution license: Resolve routine path, directory, command, and harness errors locally within approved scope (<=2 attempts). ' +
    'Call `enter_plan_mode` only when scope, acceptance criteria, safety, or a material assumption changes, or after 2 failed approaches.';
  if (fleetActive && needsDelegation && !NO_DELEGATION_RE.test(trimmed)) {
    if (!hasFleetOffload) {
      const fields = [
        ['Execution owner', ownerOptions],
        ['Parallel', 'none | invoke_subagent (2-6 parallel slices, soft cap 8) | swarm (>=3 shared-board)'],
        ['Verify', 'exact host/test command or live observation'],
      ];
      for (const [label, value] of fields) {
        if (!new RegExp(`^\\s*(?:[-*+]\\s+)?(?:\\*\\*)?${label}(?:\\*\\*)?\\s*:`, 'im').test(trimmed)) {
          suffix += `\n${label}: ${value}`;
        }
      }
      suffix += '\n`invoke_subagent` for parallel `scout` recon (`2-6` orthogonal slices), disjoint `worker` slices, or `runner` loops counts as execution.';
      if (hasOffloadSignal) suffix += '\nOffload hint: prefer `runner`/`scout`.';
      if (!hasWriteOwner && hint) {
        suffix += hint;
        if (showLane) suffix += laneLine;
      }
    } else if (!hasWriteOwner && hint) {
      suffix += `\nExecution owner: ${ownerOptions}`;
      suffix += hint;
      if (showLane) suffix += laneLine;
    }
  }
  return { plan: `${text.trimEnd()}${suffix}` };
}

function isKillSignalZeroProbe(tokens) {
  let hasZero = false, hasNonZeroSig = false;
  for (let i = 1; i < tokens.length; i += 1) {
    const t = String(tokens[i] || '');
    if (t === '--') break;
    if (t === '-0' || /^-(?:SIGNULL|NULL)$/i.test(t)) { hasZero = true; continue; }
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
  let recursive = false, force = false, afterDoubleDash = false;
  const targets = [];
  for (let i = 1; i < tokens.length; i += 1) {
    const t = String(tokens[i] || '');
    if (!afterDoubleDash && t === '--') { afterDoubleDash = true; continue; }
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

function isKubectlDryRun(tokens) {
  let dryRun = false;
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = String(tokens[i] || '');
    if (tok === '--') break;
    if (tok === '--dry-run') {
      const next = String(tokens[i + 1] || '');
      if (i + 1 < tokens.length && /^(?:none|server|client|true|false|1|0)$/i.test(next)) {
        dryRun = /^(?:server|client|true|1)$/i.test(next);
        i += 1;
      } else if (i + 1 < tokens.length && /[$`]/.test(next)) {
        dryRun = false;
      } else {
        dryRun = true;
      }
    } else if (/^--dry-run=/i.test(tok)) {
      const val = tok.slice('--dry-run='.length).trim();
      dryRun = /^(?:server|client|true|1)$/i.test(val);
    }
  }
  return dryRun;
}

function isRemoteSubcommandHazardous({ bin, tokens }, repoPolicy) {
  if (!bin) return false;
  if (HAZARD_PROC_BINS.has(bin) || repoPolicy?.hazardBins.has(bin)) return true;
  if (bin === 'kill') return !isKillSignalZeroProbe(tokens);
  if (bin === 'rm') return isDestructiveRemoteRm(tokens);
  if (bin === 'find') return tokens.slice(1).includes('-delete');
  if (bin === 'docker-compose') return (tokens[1] || '').toLowerCase() === 'down';
  if (bin === 'docker') {
    const t1 = (tokens[1] || '').toLowerCase(), t2 = (tokens[2] || '').toLowerCase();
    if (DOCKER_DESTRUCTIVE_VERBS.has(t1)) return true;
    if (t1 === 'container' && DOCKER_DESTRUCTIVE_VERBS.has(t2)) return true;
    if (t1 === 'compose' && t2 === 'down') return true;
    return false;
  }
  if (bin === 'kubectl') {
    return tokens.slice(1).some((t) => String(t).toLowerCase() === 'delete') && !isKubectlDryRun(tokens);
  }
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
  if (args?.IsDaemon === true || String(args?.IsDaemon || '').toLowerCase() === 'true') return null;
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
