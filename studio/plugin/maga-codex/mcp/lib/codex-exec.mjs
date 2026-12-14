/**
 * AGY Studio Codex Exec / Resume — Opt-In Worktree-Isolated Write Execution,
 * Pre/Post Git Delta & Scope Audit, and Per-Worktree Concurrency Mutex.
 * Pure Node built-ins and sibling modules only (I5).
 * Enforces I12 CoT privacy (never retains or returns reasoning traces).
 */
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  evaluateRepoAccess,
  evaluateWorktreeIsolation,
  isCodexExecEnabled,
  isProtectedPath,
  readCodexConfig,
  redactMaskedOutput,
  validateOwnedFiles,
} from './codex-policy.mjs';
import {
  ACTIVE_JOBS,
  DEFAULT_MODEL,
  DEFAULT_REASONING_EFFORT,
  MAX_CONCURRENT_JOBS,
  PROVIDER_ID_RE,
  VALID_EFFORTS,
  appendTelemetryReceipt,
  collectGitStat,
  consumeJsonlEvent,
  createJsonlAccumulator,
  estimateCodexCostUsd,
  finalizeJsonlAccumulator,
  probeCodexBinary,
  reconcileObservedCommands,
  recordActivePid,
  removeActivePid,
  resolveCodexSpawnSpec,
  resolveEffectiveTimeoutMs,
  sanitizeEffortToken,
  triggerJobKill,
  validateModelId,
} from './codex-runner.mjs';

import {
  MAX_INLINE_REVIEW_CHARS,
  buildCodexExitFailure,
  trimFieldText,
  writeRedactedReport,
} from './codex-review-output.mjs';
import {
  SESSION_ID_RE,
  recordCodexSessionBinding,
  touchCodexSessionBinding,
  verifyCodexSessionBinding,
} from './codex-sessions.mjs';

export { SESSION_ID_RE };

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DEFAULT_EXEC_SCHEMA_PATH = path.join(__dirname, 'exec-schema.json');
export const ACTIVE_EXEC_CWDS = new Set();
export const ACTIVE_EXEC_SESSIONS = new Set();

const EXEC_STATUSES = new Set(['DONE', 'PARTIAL', 'BLOCKED']);
const MAX_INLINE_NOTES = 3;
const PENDING_CHECK_RE = /\b(?:partial|eperm|sandbox|host|pending[ -](?:command|check|verification))\b/i;
const EXEC_ROOT_KEYS = new Set(['status', 'summary', 'files_modified', 'commands_run', 'verification', 'risks_or_notes']);
const EXEC_STRING_LIST_KEYS = ['files_modified', 'commands_run', 'risks_or_notes'];
const TOOL_PARAM_KEYS = new Set(['cwd', 'prompt', 'owned_files', 'model', 'reasoning_effort', 'timeout_sec', 'allow_non_worktree', 'ephemeral', 'session_id']);

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const normRelPath = (p) => String(p || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
const canonicalCwdKey = (p, platform) => (platform === 'win32' ? String(p).toLowerCase() : String(p));

/** Strict server-side JSON Schema validator matching exec-schema.json. */
export function validateExecPayload(payload) {
  const errors = [];
  if (!isPlainObject(payload)) return { valid: false, errors: ['Root payload must be a JSON object'] };
  for (const k of Object.keys(payload)) if (!EXEC_ROOT_KEYS.has(k)) errors.push(`Unexpected root property: ${k}`);
  for (const k of EXEC_ROOT_KEYS) if (!(k in payload)) errors.push(`Missing required root property: ${k}`);
  if (!EXEC_STATUSES.has(payload.status)) errors.push(`Invalid status '${String(payload.status)}'`);
  if (typeof payload.summary !== 'string' || !payload.summary.trim()) errors.push('summary must be a non-empty string');
  if (typeof payload.verification !== 'string') errors.push('verification must be a string');
  for (const listKey of EXEC_STRING_LIST_KEYS) {
    if (!Array.isArray(payload[listKey]) || payload[listKey].some((x) => typeof x !== 'string')) {
      errors.push(`${listKey} must be an array of strings`);
    }
  }
  if (errors.length > 0) return { valid: false, errors };
  return {
    valid: true,
    value: {
      status: payload.status,
      summary: payload.summary.trim(),
      files_modified: payload.files_modified.map((s) => s.trim()).filter(Boolean),
      commands_run: payload.commands_run.map((s) => s.trim()).filter(Boolean),
      verification: payload.verification.trim(),
      risks_or_notes: payload.risks_or_notes.map((s) => s.trim()).filter(Boolean),
    },
  };
}

/** Parse `git status --porcelain=v1 -z --untracked-files=all` safely (including renames/copies). */
export function parsePorcelainZ(stdout) {
  const raw = String(stdout || '');
  if (!raw) return [];
  const tokens = raw.split('\0');
  const entries = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const rec = tokens[i];
    if (!rec || rec.length < 4) continue;
    const status = rec.slice(0, 2);
    const filePath = normRelPath(rec.slice(3));
    if (!filePath) continue;
    const hasRenameOrCopy = status[0] === 'R' || status[0] === 'C' || status[1] === 'R' || status[1] === 'C';
    if (hasRenameOrCopy && i + 1 < tokens.length) {
      i += 1;
      const origPath = normRelPath(tokens[i]);
      entries.push(origPath ? { status, path: filePath, origPath } : { status, path: filePath });
    } else {
      entries.push({ status, path: filePath });
    }
  }
  return entries;
}

function fingerprintWorktreeFile(worktreeRoot, relPath, fsMod) {
  if (!worktreeRoot || !relPath || typeof fsMod?.lstatSync !== 'function') return null;
  try {
    const abs = path.join(worktreeRoot, relPath);
    const st = fsMod.lstatSync(abs);
    if (st.isSymbolicLink()) return `SYM:${typeof fsMod.readlinkSync === 'function' ? fsMod.readlinkSync(abs) : ''}`;
    if (st.isDirectory()) return 'DIR';
    if (st.isFile() && st.size <= 2 * 1024 * 1024 && typeof fsMod.readFileSync === 'function') {
      return `SHA:${crypto.createHash('sha256').update(fsMod.readFileSync(abs)).digest('hex')}`;
    }
    return `STAT:${st.size}:${st.mtimeMs}`;
  } catch (err) {
    return err?.code === 'ENOENT' ? 'MISSING' : null;
  }
}

function resolveGitCommonDir(root, execFn, fsMod) {
  try {
    const dir = String(execFn('git', ['-C', root, 'rev-parse', '--git-common-dir'], {
      encoding: 'utf8', timeout: 1500, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    }) || '').trim();
    const realpath = fsMod.realpathSync.native || fsMod.realpathSync;
    return dir ? realpath(path.resolve(root, dir)) : '';
  } catch {
    return '';
  }
}

function buildSnapshotMap(worktreeRoot, entries, fsMod) {
  const map = new Map();
  for (const ent of entries) {
    const add = (p, statusLabel) => {
      if (!p) return;
      const prev = map.get(p);
      const fp = fingerprintWorktreeFile(worktreeRoot, p, fsMod);
      if (prev) {
        prev.statuses.push(statusLabel);
        if (fp) prev.fingerprint = fp;
      } else {
        map.set(p, { statuses: [statusLabel], fingerprint: fp });
      }
    };
    add(ent.path, ent.status);
    if (ent.origPath) add(ent.origPath, `${ent.status}:orig`);
  }
  return map;
}

function hashProtectedEntry(absPath, fsMod) {
  if (!fsMod || typeof fsMod.lstatSync !== 'function') return null;
  try {
    const st = fsMod.lstatSync(absPath);
    if (st.isSymbolicLink()) return `SYM:${typeof fsMod.readlinkSync === 'function' ? fsMod.readlinkSync(absPath) : ''}`;
    if (st.isDirectory()) return 'DIR';
    if (st.size <= 4 * 1024 * 1024 && typeof fsMod.readFileSync === 'function') {
      return `FILE:${st.size}:${crypto.createHash('sha256').update(fsMod.readFileSync(absPath)).digest('hex')}`;
    }
    return `STAT:${st.size}:${st.mtimeMs}`;
  } catch {
    return null;
  }
}

function snapshotProtectedFiles(worktreeRoot, fsMod) {
  const map = new Map();
  if (!worktreeRoot || !fsMod || typeof fsMod.lstatSync !== 'function') return map;
  const recordFile = (rel) => {
    const fp = hashProtectedEntry(path.join(worktreeRoot, rel), fsMod);
    if (fp) map.set(normRelPath(rel), fp);
  };
  const walkDir = (dirRel, depth = 0, budget = { count: 0 }) => {
    if (depth > 12 || budget.count >= 2048 || typeof fsMod.readdirSync !== 'function') return;
    let ents;
    try { ents = fsMod.readdirSync(path.join(worktreeRoot, dirRel), { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      if (budget.count >= 2048) break;
      budget.count += 1;
      const rel = `${dirRel}/${ent.name}`;
      if (ent.isDirectory() && !ent.isSymbolicLink()) walkDir(rel, depth + 1, budget);
      else recordFile(rel);
    }
  };
  recordFile('AGENTS.md');
  recordFile('GEMINI.md');
  walkDir('.agents');
  walkDir('.githooks');
  try {
    const gitSt = fsMod.lstatSync(path.join(worktreeRoot, '.git'));
    if (gitSt.isDirectory() && !gitSt.isSymbolicLink()) {
      recordFile('.git/HEAD');
      recordFile('.git/config');
      recordFile('.git/info/exclude');
    } else {
      recordFile('.git');
    }
  } catch {}
  return map;
}

function parseIndexStageZ(stdout) {
  const map = new Map();
  const raw = String(stdout || '');
  if (!raw) return map;
  for (const rec of raw.split('\0')) {
    if (!rec) continue;
    const tabIdx = rec.indexOf('\t');
    if (tabIdx <= 0) continue;
    const meta = rec.slice(0, tabIdx).trim().replace(/\s+/g, ':');
    const rel = normRelPath(rec.slice(tabIdx + 1));
    if (!rel) continue;
    const list = map.get(rel);
    if (list) list.push(meta);
    else map.set(rel, [meta]);
  }
  for (const [k, list] of map.entries()) map.set(k, list.sort().join('|'));
  return map;
}

export function snapshotWorktreeState(worktreeRoot, { execFileSyncFn = execFileSync, fsImpl = fs, fsMod } = {}) {
  const fsUse = fsImpl || fsMod || fs;
  const gitOpts = { encoding: 'utf8', timeout: 4000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] };
  let porcelain = '';
  try {
    porcelain = String(execFileSyncFn('git', ['-C', worktreeRoot, 'status', '--porcelain=v1', '-z', '--untracked-files=all'], gitOpts) || '');
  } catch {}
  let head = null;
  try {
    const h = String(execFileSyncFn('git', ['-C', worktreeRoot, 'rev-parse', '--verify', '-q', 'HEAD'], gitOpts) || '').trim();
    if (h) head = h;
  } catch {}
  let stageOut = '';
  try {
    stageOut = String(execFileSyncFn('git', ['-C', worktreeRoot, 'ls-files', '--stage', '-z'], gitOpts) || '');
  } catch {}
  const entries = parsePorcelainZ(porcelain);
  return {
    head,
    entries,
    byPath: buildSnapshotMap(worktreeRoot, entries, fsUse),
    indexMap: parseIndexStageZ(stageOut),
    protectedFiles: snapshotProtectedFiles(worktreeRoot, fsUse),
  };
}

function parseNulPathList(stdout) {
  return String(stdout || '').split('\0').map((s) => normRelPath(s)).filter(Boolean);
}

function diffStringMaps(preMap, postMap, changedSet) {
  if (!(preMap instanceof Map) || !(postMap instanceof Map)) return;
  for (const [k, v] of postMap.entries()) if (preMap.get(k) !== v) changedSet.add(k);
  for (const k of preMap.keys()) if (!postMap.has(k)) changedSet.add(k);
}

export function computeWorktreeDelta(preSnap, postSnap, worktreeRoot, { execFileSyncFn = execFileSync } = {}) {
  const preMap = preSnap?.byPath instanceof Map ? preSnap.byPath : buildSnapshotMap(null, preSnap?.entries || [], null);
  const postMap = postSnap?.byPath instanceof Map ? postSnap.byPath : buildSnapshotMap(null, postSnap?.entries || [], null);
  const changedSet = new Set();

  for (const [p, postInfo] of postMap.entries()) {
    const preInfo = preMap.get(p);
    if (!preInfo) { changedSet.add(p); continue; }
    if (preInfo.statuses.join('|') !== postInfo.statuses.join('|')) { changedSet.add(p); continue; }
    if (preInfo.fingerprint && postInfo.fingerprint && preInfo.fingerprint !== postInfo.fingerprint) changedSet.add(p);
  }
  for (const p of preMap.keys()) {
    if (!postMap.has(p)) changedSet.add(p);
  }
  diffStringMaps(preSnap?.indexMap, postSnap?.indexMap, changedSet);
  diffStringMaps(preSnap?.protectedFiles, postSnap?.protectedFiles, changedSet);

  let commitsAdded = 0;
  const preHead = preSnap?.head || null;
  const postHead = postSnap?.head || null;
  const gitOpts = { encoding: 'utf8', timeout: 4000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] };

  if (postHead && preHead !== postHead) {
    if (preHead) {
      try {
        const cnt = Number(String(execFileSyncFn('git', ['-C', worktreeRoot, 'rev-list', '--count', `${preHead}..${postHead}`], gitOpts) || '').trim());
        commitsAdded = Number.isFinite(cnt) && cnt > 0 ? cnt : 1;
      } catch { commitsAdded = 1; }
      try {
        const diffOut = execFileSyncFn('git', ['-C', worktreeRoot, 'diff', '--no-renames', '--name-only', '-z', preHead, postHead], gitOpts);
        for (const p of parseNulPathList(diffOut)) changedSet.add(p);
      } catch {}
    } else {
      try {
        const cnt = Number(String(execFileSyncFn('git', ['-C', worktreeRoot, 'rev-list', '--count', postHead], gitOpts) || '').trim());
        commitsAdded = Number.isFinite(cnt) && cnt > 0 ? cnt : 1;
      } catch { commitsAdded = 1; }
      try {
        const treeOut = execFileSyncFn('git', ['-C', worktreeRoot, 'ls-tree', '-r', '--name-only', '-z', postHead], gitOpts);
        for (const p of parseNulPathList(treeOut)) changedSet.add(p);
      } catch {}
    }
  }

  return {
    changedFiles: [...changedSet].sort(),
    commitsAdded,
    gitStat: collectGitStat(worktreeRoot, { execFileSyncFn }),
  };
}

export function auditChangedFiles(changedFiles = [], ownedFiles = [], { platform = process.platform } = {}) {
  const normOwned = (Array.isArray(ownedFiles) ? ownedFiles : []).map(normRelPath).filter(Boolean);
  const fold = (s) => (platform === 'win32' ? s.toLowerCase() : s);
  const foldedOwned = normOwned.map(fold);

  const isOwned = (fileRel) => {
    const f = fold(fileRel);
    return foldedOwned.some((entry) => {
      if (entry === '.') return true;
      if (entry.endsWith('/')) return f.startsWith(entry);
      return f === entry || f.startsWith(`${entry}/`);
    });
  };

  const outSet = new Set();
  const protSet = new Set();
  for (const raw of Array.isArray(changedFiles) ? changedFiles : []) {
    const fileRel = normRelPath(raw);
    if (!fileRel) continue;
    if (isProtectedPath(fileRel)) protSet.add(fileRel);
    if (!isOwned(fileRel)) outSet.add(fileRel);
  }
  const outOfScopeFiles = [...outSet].sort();
  const protectedPathViolations = [...protSet].sort();
  return {
    outOfScopeFiles,
    protectedPathViolations,
    scopeClean: outOfScopeFiles.length === 0 && protectedPathViolations.length === 0,
  };
}

export function buildCodexExecPrompt(userPrompt, ownedFiles = [], { isResume = false, sessionId = null, scratchDir = null } = {}) {
  const cleanPrompt = String(userPrompt || '').trim();
  const scopeList = Array.isArray(ownedFiles) && ownedFiles.length > 0 ? ownedFiles.map((f) => `- ${f}`) : ['- (none specified — keep changes strictly minimal)'];
  return [
    isResume
      ? `You are resuming bounded coding session '${sessionId}' inside an isolated Git worktree.`
      : 'You are executing a bounded coding task inside an isolated Git worktree.',
    '',
    'Mandatory Boundaries:',
    '- Edit/create ONLY files inside the Owned Files Scope below.',
    '- NEVER modify `.git/`, `.githooks/`, `.agents/`, `AGENTS.md`, or `GEMINI.md` (root or nested).',
    '- NEVER run `git push` or `git reset --hard`.',
    scratchDir
      ? `- Temporary files are allowed only in ${scratchDir} ($TMPDIR). No other writes outside the worktree.`
      : '- Never write outside the worktree.',
    '- Batch initial file reads into one shell command. Skip pre-edit test reruns when the parent already confirmed RED.',
    ...(ownedFiles?.some((file) => /^core\/shared(?:\/|$)/.test(file))
      ? ['- For core/shared/ changes, run npm run build:hooks before verification.']
      : []),
    '- After edits, run one targeted verification command once. Stop once green and return exact JSON matching the output schema.',
    '- If sandbox restrictions (e.g. loopback bind EPERM or blocked host services) prevent a required check, keep `status: "PARTIAL"`. Never report `"DONE"` for unrun required checks.',
    '- Keep `summary` to 1-2 plain factual sentences. In `verification`, list exact commands and pass/fail counts, and map each AC to its passing test.',
    `- Limit \`risks_or_notes\` to at most ${MAX_INLINE_NOTES} concrete blockers or pending host-run commands. Label each pending check "Pending host command" and include the exact command for the parent to run.`,
    '- Omit defensive disclaimers, hedging prose and hypothetical caveats.',
    '',
    'Owned Files Scope:',
    ...scopeList,
    '',
    'Task Instructions:',
    cleanPrompt,
  ].join('\n');
}

/** Keep the audit and command ledger intact even when they exceed the inline budget. */
export function compactExecResult(result, opts = {}) {
  if (result?.ok !== true) return result;
  const notes = Array.isArray(result.risks_or_notes) ? result.risks_or_notes : [];
  if (notes.length <= MAX_INLINE_NOTES && JSON.stringify(result).length <= MAX_INLINE_REVIEW_CHARS) return result;

  const reportPath = writeRedactedReport(result, opts, 'exec-');
  if (!reportPath) return result;

  const pending = [];
  const other = [];
  for (const note of notes) {
    if (PENDING_CHECK_RE.test(note)) pending.push(redactMaskedOutput(note));
    else other.push(note);
  }
  // Group overflow checks in the last slot so no command is clipped or lost.
  if (pending.length > MAX_INLINE_NOTES) {
    const overflow = pending.splice(MAX_INLINE_NOTES - 1);
    pending.push(overflow.join('\n'));
  }
  const keptOther = other.slice(0, MAX_INLINE_NOTES - pending.length);
  return {
    ...result,
    summary: trimFieldText(result.summary, 500),
    verification: trimFieldText(result.verification, 900),
    risks_or_notes: [...pending, ...keptOther.map((note) => trimFieldText(note))],
    omitted_notes_count: other.length - keptOther.length,
    truncated: true,
    report_path: reportPath,
  };
}

function splitParamsAndOpts(params = {}, opts = {}) {
  const paramDeps = {};
  for (const [k, v] of Object.entries(params || {})) {
    if (!TOOL_PARAM_KEYS.has(k) && v !== undefined) paramDeps[k] = v;
  }
  return { ...paramDeps, ...opts };
}

function readExecOutputFile(outPath, fsMod) {
  if (!fsMod.existsSync(outPath)) return { ok: false, details: ['Codex exited 0 without writing -o result.json'] };
  try {
    const v = validateExecPayload(JSON.parse(fsMod.readFileSync(outPath, 'utf8')));
    return v.valid ? { ok: true, value: v.value } : { ok: false, details: v.errors };
  } catch (err) {
    return { ok: false, details: [`Malformed JSON in result file: ${err?.message || err}`] };
  }
}

async function executeCodexWriteJob(mode, params = {}, opts = {}) {
  const isResume = mode === 'resume';
  const merged = splitParamsAndOpts(params, opts);
  const fsMod = merged.fsImpl || merged.fsMod || fs;
  const spawnFn = merged.spawnFn || spawn;
  const killFn = merged.killFn || process.kill;
  const execFn = merged.execFileSyncFn || execFileSync;
  const nowFn = merged.now || Date.now;
  const env = merged.env || process.env;
  const platform = merged.platform || process.platform;
  // An injected Windows child can run against a POSIX host filesystem.
  // Keep policy, prefs and PID paths native to that filesystem.
  if (platform === 'win32' && process.platform !== 'win32' && /^\/(?!\/)/.test(params.cwd)) {
    merged.platform = process.platform;
  }
  const registry = merged.jobRegistry || ACTIVE_JOBS;
  const execCwds = merged.activeExecCwds || ACTIVE_EXEC_CWDS;
  const activeSessions = merged.activeSessions || ACTIVE_EXEC_SESSIONS;
  const codexBin = merged.codexBin || 'codex';
  const maxConcurrent = Number.isFinite(merged.maxConcurrentJobs) && merged.maxConcurrentJobs >= 1 ? Math.floor(merged.maxConcurrentJobs) : MAX_CONCURRENT_JOBS;

  const failGate = (code, message, extra = {}) => ({ ok: false, error: code, code, message, ...extra });

  let sessionId = null;
  if (isResume) {
    sessionId = typeof params.session_id === 'string' ? params.session_id.trim() : '';
    if (!SESSION_ID_RE.test(sessionId)) {
      return failGate('invalid_session_id', `Invalid Codex session_id '${String(params.session_id || '')}'.`);
    }
  }
  if (typeof params.prompt !== 'string' || !params.prompt.trim()) {
    return failGate('invalid_prompt', 'prompt must be a non-empty string');
  }

  // Gate 1: Explicit opt-in
  const execGate = isCodexExecEnabled({ ...merged, fsImpl: fsMod });
  if (!execGate.enabled) {
    return failGate('exec_disabled', 'Codex write execution is disabled by default. Enable codexExecEnabled in AGY Studio Settings or set AGY_CODEX_EXEC_ENABLED=1.', { exec_gate: execGate });
  }

  // Gate 2: Linked-worktree & branch isolation
  const wt = evaluateWorktreeIsolation({ ...merged, cwd: params.cwd, allowNonWorktree: params.allow_non_worktree === true, execFileSyncFn: execFn, fsImpl: fsMod });
  if (!wt.allowed) {
    return failGate(wt.code, wt.reason, { worktree_isolation: wt });
  }

  // Gate 3: Relay repository allowlist on worktreeRoot AND cwd if distinct
  const accessRoot = evaluateRepoAccess(wt.worktreeRoot, { ...merged, fsMod, execFileSyncFn: execFn });
  if (!accessRoot.allowed) return failGate(accessRoot.code, accessRoot.reason, { repo_access: accessRoot, worktree_isolation: wt });
  const accessCwd = evaluateRepoAccess(params.cwd, { ...merged, fsMod, execFileSyncFn: execFn });
  if (!accessCwd.allowed) return failGate(accessCwd.code, accessCwd.reason, { repo_access: accessCwd, worktree_isolation: wt });

  const providerId = String(accessRoot.transport?.providerId || '').trim();
  if (providerId && !PROVIDER_ID_RE.test(providerId)) {
    return failGate('invalid_provider_id', `Invalid model_provider '${providerId}'.`, { repo_access: accessRoot });
  }

  // Gate 4: Model ID + owned_files containment
  const { config } = readCodexConfig({ ...merged, fsMod });
  const modelCheck = validateModelId(params.model, config.model || DEFAULT_MODEL);
  if (!modelCheck.ok) {
    return failGate('invalid_model', `Invalid Codex model identifier: ${modelCheck.model}`, { model: modelCheck.model });
  }
  const model = modelCheck.model;

  const ownedCheck = validateOwnedFiles(wt.worktreeRoot, params.owned_files, { fsImpl: fsMod, platform: merged.platform });
  if (!ownedCheck.ok) {
    return failGate('file_outside_cwd', `Owned file(s) invalid or outside worktree: ${ownedCheck.rejected.map((r) => r.path).join(', ')}`, { rejected: ownedCheck.rejected });
  }

  // Gate 4.5: Fail-closed server-owned session binding check + same-session serialization
  if (isResume) {
    const bindingCheck = verifyCodexSessionBinding({
      session_id: sessionId,
      canonical_cwd: wt.worktreeRoot,
      mode: 'exec',
      provider_id: accessRoot.transport?.providerId || '',
      base_url: accessRoot.transport?.baseUrl || '',
    }, { ...merged, fsMod, candidateOwnedFiles: ownedCheck.normalized, enforceExecBudget: true });
    if (!bindingCheck.ok) {
      return failGate(bindingCheck.code, bindingCheck.message, { session_id: sessionId });
    }
    if (activeSessions.has(sessionId)) {
      return failGate('session_busy', `Codex session '${sessionId}' is already active.`, { session_id: sessionId });
    }
  }
  if (ownedCheck.normalized.length === 0) {
    return failGate(
      'codex_owned_files_required',
      `codex_${mode} requires a non-empty owned_files list of worktree-relative paths or directory prefixes.`,
      isResume ? { session_id: sessionId } : {},
    );
  }

  // Gate 5: Global concurrency cap + per-worktree mutex (atomic sync check+add before any await)
  if (registry.size >= maxConcurrent) {
    return failGate('too_many_concurrent_jobs', `Maximum concurrent Codex jobs reached (${registry.size}/${maxConcurrent}).`, { active_jobs: registry.size, max_concurrent_jobs: maxConcurrent });
  }
  const cwdKey = canonicalCwdKey(wt.worktreeRoot, platform);
  if (execCwds.has(cwdKey)) {
    return failGate('worktree_busy', `Another Codex write job is already active in worktree: ${wt.worktreeRoot}`, { worktree_root: wt.worktreeRoot });
  }
  if (!probeCodexBinary({ ...merged, fsMod, codexBin }).available) {
    return failGate('codex_binary_missing', `Codex CLI binary '${codexBin}' is not available.`, { repo_access: accessRoot });
  }

  const rawEffort = sanitizeEffortToken(params.reasoning_effort || config.model_reasoning_effort || DEFAULT_REASONING_EFFORT, DEFAULT_REASONING_EFFORT);
  const effort = VALID_EFFORTS.has(rawEffort) ? rawEffort : DEFAULT_REASONING_EFFORT;
  const timeoutMs = resolveEffectiveTimeoutMs(params.timeout_sec, merged);
  const jobId = merged.jobId || `cdx-${isResume ? 'res' : 'exec'}-${crypto.randomBytes(5).toString('hex')}`;
  const startedAt = nowFn();
  let tmpDir;
  if (isResume) activeSessions.add(sessionId);
  execCwds.add(cwdKey);
  const job = { jobId, pid: null, cwd: wt.worktreeRoot, model, startedAt, status: 'running', cancelReason: null, killPromise: null, child: null, platform, killFn, spawnFn, killGraceMs: merged.killGraceMs, onAfterKill: null };
  registry.set(jobId, job);

  const jsonlAcc = createJsonlAccumulator();
  let stdoutLineBuf = '', stderrBuf = '', spawnError = null, timedOut = false, childClosed = false, cleanupUnresolved = false, activeChild = null;

  try {
    tmpDir = fsMod.mkdtempSync(path.join(merged.tmpBaseDir || os.tmpdir(), `maga-codex-${jobId}-`));
    const rawScratch = path.join(tmpDir, 'scratch');
    fsMod.mkdirSync(rawScratch);
    const scratchDir = fsMod.realpathSync.native ? fsMod.realpathSync.native(rawScratch) : fsMod.realpathSync(rawScratch);
    const paths = merged.platform === 'win32' ? path.win32 : path;
    const rel = paths.relative(wt.worktreeRoot, scratchDir);
    if (!paths.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${paths.sep}`)) {
      return failGate('invalid_scratch_dir', 'Scratch directory must be outside the worktree.');
    }
    const outPath = path.join(tmpDir, 'result.json');
    const schemaPath = merged.schemaPath || DEFAULT_EXEC_SCHEMA_PATH;
    const fullPrompt = buildCodexExecPrompt(params.prompt, ownedCheck.normalized, { isResume, sessionId, scratchDir });

    const rawArgs = isResume
      ? ['exec', '-C', wt.worktreeRoot, '--add-dir', scratchDir, 'resume',
         '-c', 'sandbox_mode="workspace-write"', '-c', `sandbox_workspace_write.writable_roots=[${JSON.stringify(scratchDir)}]`,
         '-c', 'approval_policy="never"']
      : ['exec', '--sandbox', 'workspace-write', '--add-dir', scratchDir, '-c', 'approval_policy="never"'];
    if (providerId) rawArgs.push('-c', `model_provider="${providerId}"`);
    if (isResume) {
      rawArgs.push('-m', model, '-c', `model_reasoning_effort="${effort}"`, '--json', '--output-schema', schemaPath, '-o', outPath, sessionId, '-');
    } else {
      rawArgs.push('-m', model, '-c', `model_reasoning_effort="${effort}"`, '-C', wt.worktreeRoot, '--json', '--output-schema', schemaPath, '-o', outPath);
      if (params.ephemeral === true) rawArgs.push('--ephemeral');
      rawArgs.push('--', '-');
    }

    const spawnSpec = !merged.spawnFn || merged.resolveSpawnSpec ? resolveCodexSpawnSpec(codexBin, rawArgs, { ...merged, fsMod }) : { command: codexBin, args: rawArgs, spawnOptsPatch: {} };
    const childEnv = merged.codexHome ? { ...env, CODEX_HOME: merged.codexHome } : { ...env };
    childEnv.TMPDIR = scratchDir;
    childEnv.NODE_DISABLE_COMPILE_CACHE = '1';
    if (platform === 'win32') childEnv.TEMP = childEnv.TMP = scratchDir;
    const cltBin = '/Library/Developer/CommandLineTools/usr/bin';
    if (platform === 'darwin' && fsMod.existsSync(`${cltBin}/git`) && childEnv.PATH?.split(':')[0] !== cltBin) {
      childEnv.PATH = childEnv.PATH ? `${cltBin}:${childEnv.PATH}` : cltBin;
    }

    const preSnap = snapshotWorktreeState(wt.worktreeRoot, { execFileSyncFn: execFn, fsImpl: fsMod });
    const exitInfo = await new Promise((resolve) => {
      let settled = false, timeoutHandle = null, postKillTimer = null;
      const done = (info) => {
        if (settled) return;
        settled = true;
        if (timeoutHandle) clearTimeout(timeoutHandle);
        if (postKillTimer) clearTimeout(postKillTimer);
        resolve(info);
      };
      let child;
      try {
        child = spawnFn(spawnSpec.command, spawnSpec.args, { cwd: wt.worktreeRoot, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'], detached: platform !== 'win32', windowsHide: true, ...spawnSpec.spawnOptsPatch });
      } catch (err) { spawnError = err; return done({ code: null, signal: null }); }
      activeChild = child;
      job.child = child;
      job.pid = Number.isInteger(child?.pid) ? child.pid : null;
      if (job.pid) recordActivePid(jobId, { pid: job.pid, pgid: job.pid, serverPid: merged.serverPid ?? process.pid, startedAt, platform }, { ...merged, fsMod });
      job.onAfterKill = (killRes) => {
        if (killRes?.killed === false && !childClosed) cleanupUnresolved = true;
        if (settled || postKillTimer) return;
        postKillTimer = setTimeout(() => { try { child?.stdout?.destroy?.(); } catch {} try { child?.stderr?.destroy?.(); } catch {} done({ code: null, signal: 'SIGKILL' }); }, 15);
      };
      if (child.stdin) { child.stdin.on?.('error', () => {}); try { child.stdin.end?.(fullPrompt, 'utf8'); } catch {} }
      child.stdout?.on?.('data', (chunk) => {
        stdoutLineBuf += String(chunk);
        const parts = stdoutLineBuf.split(/\r?\n/);
        stdoutLineBuf = parts.pop() || '';
        for (const p of parts) consumeJsonlEvent(p, jsonlAcc);
      });
      child.stderr?.on?.('data', (chunk) => { if (stderrBuf.length < 4096) stderrBuf += String(chunk).slice(0, 4096 - stderrBuf.length); });
      child.once?.('error', (err) => { spawnError = err; done({ code: null, signal: null }); });
      child.once?.('close', (code, signal) => { childClosed = true; if (stdoutLineBuf) { consumeJsonlEvent(stdoutLineBuf, jsonlAcc); stdoutLineBuf = ''; } done({ code, signal }); });
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        job.cancelReason = job.cancelReason || 'timeout';
        job.status = 'timed_out';
        void triggerJobKill(job, { ...merged, fsMod });
      }, timeoutMs);
    });

    const postSnap = snapshotWorktreeState(wt.worktreeRoot, { execFileSyncFn: execFn, fsImpl: fsMod });
    const delta = computeWorktreeDelta(preSnap, postSnap, wt.worktreeRoot, { execFileSyncFn: execFn });
    const audit = auditChangedFiles(delta.changedFiles, ownedCheck.normalized, { platform });
    const parsedEvents = finalizeJsonlAccumulator(jsonlAcc);
    const estimatedCostUsd = estimateCodexCostUsd(model, parsedEvents.usage);
    const resolvedSessionId = parsedEvents.thread_id || sessionId || null;
    let sessionBindingWarning = null;
    if (!isResume && params.ephemeral !== true && parsedEvents.thread_id && SESSION_ID_RE.test(parsedEvents.thread_id)) {
      try {
        const bindRes = recordCodexSessionBinding({
          session_id: parsedEvents.thread_id,
          canonical_cwd: wt.worktreeRoot,
          mode: 'exec',
          provider_id: accessRoot.transport.providerId || '',
          base_url: accessRoot.transport.baseUrl || '',
          owned_files: ownedCheck.normalized,
          cumulative_input_tokens: parsedEvents.usage?.input_tokens || 0,
          cumulative_output_tokens: parsedEvents.usage?.output_tokens || 0,
          cumulative_cost_usd: estimatedCostUsd,
        }, { ...merged, fsMod, now: nowFn });
        if (bindRes && bindRes.ok === false) {
          sessionBindingWarning = `Session binding could not be persisted (${bindRes.error || 'write_failed'}); codex_resume will fail closed for this session_id.`;
        }
      } catch (err) {
        sessionBindingWarning = `Session binding could not be persisted (${err?.code || err?.message || 'write_failed'}); codex_resume will fail closed for this session_id.`;
      }
    } else if (isResume && !spawnError) {
      try {
        touchCodexSessionBinding(sessionId, {
          ...merged, fsMod, now: nowFn,
          incrementResume: true,
          addInputTokens: parsedEvents.usage?.input_tokens || 0,
          addOutputTokens: parsedEvents.usage?.output_tokens || 0,
          addCostUsd: estimatedCostUsd,
        });
      } catch {}
    }
    const wallMs = Math.max(0, nowFn() - startedAt);
    const needsAudit = audit.protectedPathViolations.length > 0 || audit.outOfScopeFiles.length > 0;
    const unresolvedNow = Boolean(cleanupUnresolved && !childClosed);

    const basePost = {
      kind: isResume ? 'resume' : 'exec',
      job_id: jobId,
      session_id: resolvedSessionId,
      ...(sessionBindingWarning ? { session_resumable: false, session_binding_warning: sessionBindingWarning } : {}),
      worktree_root: wt.worktreeRoot,
      branch: wt.branch,
      isolation_mode: wt.mode,
      owned_files: ownedCheck.normalized,
      changed_files: delta.changedFiles,
      commits_added: delta.commitsAdded,
      out_of_scope_files: audit.outOfScopeFiles,
      protected_path_violations: audit.protectedPathViolations,
      scope_clean: audit.scopeClean,
      needs_audit: needsAudit,
      git_stat: delta.gitStat,
      usage: parsedEvents.usage,
      estimated_cost_usd: estimatedCostUsd,
      wall_ms: wallMs,
    };

    const failRun = (error, extra = {}) => ({
      ok: false,
      error,
      code: error,
      ...basePost,
      commands_run: parsedEvents.commands_run,
      ...(unresolvedNow ? { cleanup_unresolved: true } : {}),
      ...extra,
    });

    let result;
    if (spawnError) result = failRun(spawnError.code === 'ENOENT' ? 'codex_binary_missing' : 'codex_spawn_failed', { message: redactMaskedOutput(spawnError.message || String(spawnError)) });
    else if (timedOut) result = failRun('codex_timeout', { message: `Codex ${mode} timed out after ${timeoutMs}ms and process tree was terminated.` });
    else if (job.cancelReason) result = failRun(job.cancelReason === 'mcp_disconnect' ? 'codex_aborted' : 'codex_cancelled', { reason: job.cancelReason });
    else if (exitInfo.code !== 0) {
      const failure = buildCodexExitFailure(stderrBuf, parsedEvents.error_messages, exitInfo);
      result = failRun(failure.error, failure.extra);
    }
    else {
      const checked = readExecOutputFile(outPath, fsMod);
      if (!checked.ok) {
        result = failRun('invalid_exec_schema', { details: checked.details });
      } else {
        const cmdLedger = reconcileObservedCommands(checked.value.commands_run, parsedEvents.commands_run);
        result = {
          ok: true,
          ...basePost,
          model,
          reasoning_effort: effort,
          status: checked.value.status,
          summary: checked.value.summary,
          files_modified: checked.value.files_modified,
          commands_run: cmdLedger.commands_run,
          ...(cmdLedger.commands_reported_unobserved.length > 0
            ? { commands_reported_unobserved: cmdLedger.commands_reported_unobserved }
            : {}),
          verification: checked.value.verification,
          risks_or_notes: sessionBindingWarning
            ? [...checked.value.risks_or_notes, sessionBindingWarning]
            : checked.value.risks_or_notes,
          transport: accessRoot.transport,
        };
      }
    }

    const gitCommonDir = resolveGitCommonDir(wt.worktreeRoot, execFn, fsMod);
    const changedFiles = delta.changedFiles.slice(0, 64);
    const changedFileHashes = Object.create(null);
    for (const relPath of changedFiles) {
      // Committed files may already be clean and absent from the porcelain snapshot.
      let fp = postSnap.byPath.get(relPath)?.fingerprint;
      if (!fp?.startsWith('SHA:')) fp = fingerprintWorktreeFile(wt.worktreeRoot, relPath, fsMod);
      if (fp?.startsWith('SHA:')) changedFileHashes[relPath] = fp.slice(4);
    }
    appendTelemetryReceipt({
      ts: new Date(nowFn()).toISOString(),
      kind: isResume ? 'resume' : 'exec',
      job_id: jobId,
      session_id: resolvedSessionId,
      ok: result.ok,
      error: result.ok ? null : result.error,
      status: result.ok ? result.status : null,
      cwd: wt.worktreeRoot,
      branch: wt.branch,
      model,
      reasoning_effort: effort,
      provider_id: accessRoot.transport.providerId,
      is_third_party_relay: accessRoot.transport.isThirdPartyRelay,
      changed_files_count: delta.changedFiles.length,
      owned_files: ownedCheck.normalized.slice(0, 64),
      changed_files: changedFiles,
      ...(gitCommonDir ? { git_common_dir: gitCommonDir } : {}),
      ...(Object.keys(changedFileHashes).length ? { changed_file_hashes: changedFileHashes } : {}),
      out_of_scope_count: audit.outOfScopeFiles.length,
      protected_path_violations_count: audit.protectedPathViolations.length,
      needs_audit: needsAudit,
      wall_ms: wallMs,
      usage: parsedEvents.usage,
      estimated_cost_usd: estimatedCostUsd,
    }, { ...merged, fsMod });

    return compactExecResult(result, { ...merged, fsMod });
  } finally {
    const lateClean = () => {
      if (isResume) activeSessions.delete(sessionId);
      execCwds.delete(cwdKey);
      registry.delete(jobId);
      removeActivePid(jobId, { ...merged, fsMod });
      if (tmpDir) {
        try { fsMod.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
      }
    };
    if (cleanupUnresolved && !childClosed && activeChild) {
      job.status = 'cleanup_unresolved';
      activeChild.once('close', lateClean);
    } else {
      lateClean();
    }
  }
}

export function runCodexExec(params = {}, opts = {}) {
  return executeCodexWriteJob('exec', params, opts);
}

export function runCodexResume(params = {}, opts = {}) {
  return executeCodexWriteJob('resume', params, opts);
}
