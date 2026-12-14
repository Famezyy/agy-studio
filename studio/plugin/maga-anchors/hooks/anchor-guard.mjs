import fs from 'node:fs';
import path from 'node:path';
import {
  CASE_INSENSITIVE_FS, CONSENT_TTL_MS, findFastUpwardLocks, findGitRootsNoSpawn,
  getSafeCid, hasValidLockedFileConsent, isConversationMemoryEnabled, isDeterministicLocksEnabled,
  isInsideDirPath, isReadOnlyShellInspection, isSafeBoundedRegex, loadConvAnchorState,
  matchesShellScope, normalizeLocksSchema, normalizeRelCompare, resolveAnchorPaths,
  resolveProjectShellLocksMode, writeAtomicJson, writeAtomicText,
} from './lib/anchor-paths.mjs';
import {
  evaluateMissionPreInvocationReanchor,
  evaluateMissionPreToolUseWriteFence,
  recordMissionStopObservation,
} from './lib/mission-guard.mjs';
import {
  appendSessionAnchor, evaluatePostCompactionReanchor, messageStep, singleLine, transcriptStats,
} from './lib/reanchor.mjs';
import { CANONICAL_FILE_EDIT_TOOLS, collectMatchingPathRuleOnEdit, editTarget, evaluateRuleWhyPinGuard } from './lib/rule-guard.mjs';
import { isDirectEntryExecution, validateCall } from './../mcp/anchors-mcp-server.mjs';

export { evaluatePostCompactionReanchor, evaluateRuleWhyPinGuard, resolveAnchorPaths };
export {
  CHARTER_ID_PREFIXES, readCompactionGenerationCount, redactSensitiveText, renameWithWinRetry, sha1Short,
} from './lib/anchor-paths.mjs';

const allow = { decision: 'allow' };
const delegated = new Set(['invoke_subagent', 'run_workflow', 'swarm', 'schedule']);
const cwdOf = (payload, args) => args.Cwd || args.cwd || payload.cwd || process.cwd();
const pathsFor = opts => resolveAnchorPaths({ ...opts, studioPrefsFile: opts.studioPrefsFile || opts.prefsFile });
const isChildPayload = (cid, payload) => {
  const parent = String(payload?.parentConversationId || payload?.parent_conversation_id || '').trim();
  return payload?.isSubagent === true || Boolean(parent && parent !== cid);
};
const hasMissionFile = (paths, cid, payload) =>
  Boolean(cid && !isChildPayload(cid, payload) && fs.existsSync(path.join(paths.stateDir, 'missions', `${cid}.json`)));

function discussionGate(payload, paths, cid, state, stateFile, now) {
  const gate = state.pendingDiscussionGate;
  if (!gate?.active) return;
  const { found, turns } = transcriptStats(cid, payload, paths);
  if ((gate.createdAt > 0 && now - gate.createdAt > CONSENT_TTL_MS) || turns >= 2) {
    state.pendingDiscussionGate = { ...gate, active: false, clearedAt: now };
    try { writeAtomicJson(stateFile, state); } catch {}
    return;
  }
  if (!found) return;
  const { name, args = {} } = payload.toolCall || {};
  if (CANONICAL_FILE_EDIT_TOOLS.has(name) || delegated.has(name) || toolIdentity(payload)?.name === 'memory_note' ||
      (name === 'run_command' && !isReadOnlyShellInspection(args.CommandLine || args.command))) {
    return { decision: 'deny', reason: '[AGY Studio Handoff Gate · DISCUSS_PENDING] Present the pending options and wait for explicit user confirmation. Only read-only checks are allowed.' };
  }
}

function ask(entry, detail, fallback, label = 'Lock') {
  const source = entry.source ? ` (${String(entry.source).slice(0, 40)})` : '';
  const quote = String(entry.quote || fallback).slice(0, 220);
  const reopen = entry.reopenIf ? ` [reopen-if: ${String(entry.reopenIf).slice(0, 100)}]` : '';
  return { decision: 'force_ask', reason: `[AGY Studio ${label} Guard] ${detail}${source}: "${quote}"${reopen}` };
}

function fileLocks(target, state, now) {
  const loaded = findFastUpwardLocks(path.dirname(target));
  if (!loaded) return allow;
  const relatives = [loaded.topLevel, loaded.mainRoot, loaded.locksRoot]
    .filter(root => root && isInsideDirPath(target, root)).map(root => normalizeRelCompare(target, root));
  for (const entry of normalizeLocksSchema(loaded.locks).lockedFiles) {
    if (typeof entry?.path !== 'string') continue;
    const raw = entry.path.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const key = CASE_INSENSITIVE_FS ? raw.toLowerCase() : raw;
    if (!key || !relatives.some(rel => rel === key || rel.startsWith(key + '/'))) continue;
    if (hasValidLockedFileConsent(state, 'lockedFile:' + key, now)) continue;
    return ask(entry, `File '${raw}' is locked`, 'Locked by repository .agents/locks.json');
  }
  return allow;
}

function recordLockedFileConsent(target, state, paths, now) {
  if (!isDeterministicLocksEnabled(paths.prefsFile)) return false;
  const loaded = findFastUpwardLocks(path.dirname(target));
  if (!loaded) return false;
  const relatives = [loaded.topLevel, loaded.mainRoot, loaded.locksRoot]
    .filter(root => root && isInsideDirPath(target, root)).map(root => normalizeRelCompare(target, root));
  let recorded = false;
  for (const entry of normalizeLocksSchema(loaded.locks).lockedFiles) {
    if (typeof entry?.path !== 'string') continue;
    const raw = entry.path.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const key = CASE_INSENSITIVE_FS ? raw.toLowerCase() : raw;
    if (!key || !relatives.some(rel => rel === key || rel.startsWith(key + '/'))) continue;
    (state.approvedLocks ??= {})['lockedFile:' + key] = now;
    recorded = true;
  }
  return recorded;
}

function shellLocks(cwd, cmd, paths) {
  const loaded = findFastUpwardLocks(cwd);
  if (!loaded || !cmd || resolveProjectShellLocksMode(cwd, paths.stateDir) === 'launcher') return allow;
  const locks = normalizeLocksSchema(loaded.locks);
  for (const entry of locks.paramLocks) {
    if (!entry || !matchesShellScope(entry.scope, cmd)) continue;
    const key = String(entry.key ?? '').trim();
    const expected = String(entry.expected ?? '').trim();
    if (!expected || !/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(key)) continue;
    const flag = key.toLowerCase().replace(/_/g, '-');
    const assignments = [
      new RegExp(`(?:^|[\\s;"'&|])${key}=["']?([^\\s;"'&|]+)`, 'g'),
      new RegExp(`(?:^|[\\s;"'&|])--${flag}(?:=|\\s+)["']?([^\\s;"'&|]+)`, 'gi'),
    ];
    for (const assignment of assignments) {
      for (const [, actual] of cmd.matchAll(assignment)) {
        if (actual !== expected) return ask(entry, `'${key}=${actual}' overrides locked value '${expected}'`, `${key} is locked to ${expected}`);
      }
    }
  }
  for (const entry of locks.bannedPatterns) {
    if (!entry.appliesTo.includes('shell') || !matchesShellScope(entry.scope, cmd) || !isSafeBoundedRegex(entry.pattern)) continue;
    try {
      const flags = /^[im]{0,2}$/.test(entry.flags) ? entry.flags : '';
      if (new RegExp(entry.pattern, flags).test(cmd)) {
        return ask(entry, `Command hits locked dead-end '${entry.id || entry.pattern}'`, 'Matches falsified tombstone pattern', 'Tombstone');
      }
    } catch { /* Ignore malformed repository patterns. */ }
  }
  return allow;
}

function evaluateDeterministicLocks(payload, paths, cid, opts) {
  if (!isDeterministicLocksEnabled(paths.prefsFile)) return allow;
  const { name, args = {} } = payload?.toolCall || {};
  if (name === 'run_command') return shellLocks(cwdOf(payload, args), String(args.CommandLine || args.command || ''), paths);
  const target = editTarget(payload);
  if (!target || isInsideDirPath(target, payload?.artifactDirectoryPath)) return allow;
  const { state } = loadConvAnchorState(paths.pluginDataDir, cid, paths.anchorsDataDir);
  return fileLocks(target, state, opts.now ?? Date.now());
}

export function evaluateLocksPreToolUse(payload, opts = {}) {
  const paths = pathsFor(opts);
  const cid = getSafeCid(payload?.conversationId);
  if (hasMissionFile(paths, cid, payload)) {
    const mFence = evaluateMissionPreToolUseWriteFence(cid, payload, paths);
    if (mFence) return mFence;
  }
  return evaluateDeterministicLocks(payload, paths, cid, opts);
}

function parsed(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return null; }
}

function toolIdentity(payload) {
  const { name, args = {} } = payload.toolCall || {};
  const wrapped = name === 'call_mcp_tool';
  const raw = wrapped ? args.ToolName : name;
  const match = /^(?:default_api:)?(?:mcp_maga-anchors_(?:maga-anchors_)?)?(anchor|memory_note|rule_propose)$/.exec(raw);
  if (!match) return null;
  return { name: match[1], args: wrapped ? parsed(args.Arguments ?? args.ToolArguments ?? args.ToolArgs ?? args.args) : args };
}

function appendJournal(paths, file, entry) {
  fs.mkdirSync(paths.stateDir, { recursive: true });
  fs.appendFileSync(path.join(paths.stateDir, file), JSON.stringify(entry) + '\n', { mode: 0o600 });
}

function saveNote(paths, state, entry) {
  if (Number(state.memoryNoteCount || 0) >= 3) return;
  const { repoRoot, topic, cid, createdAt, noteId, relPath } = entry;
  const card = path.join(repoRoot, relPath);
  const index = path.join(path.dirname(card), 'MEMORY.md');
  // Never follow a repository link into an unrelated directory or a protected document.
  for (const file of [path.join(repoRoot, '.agents'), path.dirname(card), card, index]) {
    if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) return;
  }
  const read = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const lines = read(index).split(/\r?\n/).filter(Boolean);
  const link = `- [${topic}](${relPath})`;
  const entries = lines.filter(line => line !== link);
  entries.push(link);
  const date = new Date(createdAt).toISOString().slice(0, 10);
  const text = singleLine(entry.text);
  const bullet = `- [${date}] ${text} <!-- note:${noteId} cid:${cid.slice(0, 8)} -->\n`;
  // On case-insensitive volumes the "memory" card and the index share one file.
  if (topic === 'memory' && !fs.existsSync(index)) writeAtomicText(index, '');
  if (topic === 'memory' && fs.existsSync(card) && fs.statSync(card).ino === fs.statSync(index).ino) {
    entries.push(bullet.trimEnd());
  } else {
    const previous = read(card).trimEnd();
    writeAtomicText(card, (previous ? previous + '\n' : '') + bullet);
  }
  writeAtomicText(index, entries.slice(-60).join('\n') + '\n');
  appendJournal(paths, 'memory-journal.jsonl', { ...entry, text, undone: false });
  state.memoryNoteCount = Number(state.memoryNoteCount || 0) + 1;
  return true;
}

function postTool(payload, paths, cid, state, now) {
  const result = payload.toolResult;
  const output = parsed(result?.output ?? result);
  if (result?.isError || result?.error || result?.success === false || output?.isError || output?.ok === false) return;
  const target = editTarget(payload);
  if (target) {
    const consented = recordLockedFileConsent(target, state, paths, now);
    const matchedRule = collectMatchingPathRuleOnEdit(target, state, paths);
    return consented || matchedRule;
  }
  const tool = toolIdentity(payload);
  if (!tool) return;
  const returned = parsed(output?.content?.[0]?.text ?? output);
  if (returned?.ok === false) return;
  let record;
  try { record = validateCall(tool.name, tool.args && Object.keys(tool.args).length ? tool.args : returned); } catch { return; }
  const cwd = cwdOf(payload, payload.toolCall.args || {});
  if (tool.name === 'anchor') {
    appendSessionAnchor(paths, cid, cwd, { ...record, now });
    return;
  }
  const repoRoot = findGitRootsNoSpawn(cwd)?.mainRoot || cwd;
  const { ok, ...fields } = record;
  const entry = { ...fields, cid, repoRoot, createdAt: now };
  if (tool.name === 'memory_note') {
    if (isConversationMemoryEnabled(paths.prefsFile)) return saveNote(paths, state, entry);
  } else {
    appendJournal(paths, 'rule-proposals.jsonl', entry);
  }
}

export function evaluateHookEvent(payload, opts = {}) {
  const event = payload?.hookEventName;
  const paths = pathsFor(opts);
  const cid = getSafeCid(payload?.conversationId);
  const now = opts.now ?? Date.now();
  const { stateFile, state } = loadConvAnchorState(paths.pluginDataDir, cid, paths.anchorsDataDir);
  const missionActive = hasMissionFile(paths, cid, payload);
  if (event === 'PreToolUse' || (!event && payload?.toolCall)) {
    if (missionActive) {
      const mFence = evaluateMissionPreToolUseWriteFence(cid, payload, paths);
      if (mFence) return mFence;
    }
    const denied = discussionGate(payload, paths, cid, state, stateFile, now);
    if (denied) return denied;
    const rule = evaluateRuleWhyPinGuard(payload, paths, opts);
    if (rule.decision !== 'allow') return rule;
    const locks = evaluateDeterministicLocks(payload, paths, cid, opts);
    if (locks.decision !== 'allow') return locks;
    return allow;
  }
  if (!cid) return {};
  if (event === 'PostToolUse') {
    if (postTool(payload, paths, cid, state, now)) writeAtomicJson(stateFile, state);
  } else if (event === 'PreInvocation') {
    const mReanchor = missionActive ? evaluateMissionPreInvocationReanchor(cid, paths, state, opts) : {};
    const { step, nudge } = evaluatePostCompactionReanchor(cid, payload, paths, state, opts);
    const injectSteps = [mReanchor.step, step, nudge].filter(Boolean);
    for (const text of state.pendingPathRuleInjections || []) injectSteps.push(messageStep(text));
    delete state.pendingPathRuleInjections;
    writeAtomicJson(stateFile, state);
    if (injectSteps.length) return { injectSteps };
  } else if (event === 'Stop') {
    if (missionActive) recordMissionStopObservation(cid, payload, paths, opts);
    const { checkpoints } = transcriptStats(cid, payload, paths);
    if (checkpoints > state.transcriptCheckpoints) {
      state.transcriptCheckpoints = checkpoints;
      writeAtomicJson(stateFile, state);
    }
  }
  return {};
}

export function runAnchorGuardCli(opts = {}) {
  let raw = '';
  let result;
  try {
    raw = fs.readFileSync(0, 'utf8');
    result = evaluateHookEvent(JSON.parse(raw), opts);
  } catch {
    result = raw.includes('PreToolUse') || raw.includes('"toolCall"') ? allow : {};
  }
  process.stdout.write(JSON.stringify(result) + '\n');
}

export async function runAnchorGuardCliAsync(opts = {}) {
  return runAnchorGuardCli(opts);
}

if (isDirectEntryExecution(import.meta.url)) await runAnchorGuardCliAsync();
