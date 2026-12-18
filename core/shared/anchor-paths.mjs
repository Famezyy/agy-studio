import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getSafeCid, sha1Short as hashShort } from './cid.mjs';
import { readJsonl, readJsonSafe, renameWithWinRetry, writeAtomicUtf8, writeJsonAtomic } from './fs-atomic.mjs';
import { resolveExistingPrefixRealpath, isInsideDir as isInsideDirPath, CASE_INSENSITIVE_FS, findGitRootsNoSpawn } from './git-paths.mjs';
import { findMatchingProjectEntry, resolveProjectGates } from './repo-profile.mjs';
import { redactSensitiveText } from './redact.mjs';

export { resolveExistingPrefixRealpath, isInsideDirPath, CASE_INSENSITIVE_FS, getSafeCid, readJsonSafe, redactSensitiveText, renameWithWinRetry };
export { writeAtomicUtf8 as writeAtomicText, writeJsonAtomic as writeAtomicJson };

export const CONSENT_TTL_MS = 30 * 60 * 1000;
export const ANCHOR_KIND_PRIORITY = Object.freeze(['veto', 'quant', 'dead_end']);
export const COMPLETED_CHECKPOINT_STATUSES = Object.freeze(new Set(['DONE', 'COMPLETED', 'COMPLETE', 'SUCCESS', 3]));

export function isCompletedCheckpointStep(step) {
  if (!step || typeof step !== 'object') return false;
  if (step.type !== 'CHECKPOINT' && Number(step.step_type) !== 23) return false;
  if (step.status === undefined || step.status === null) {
    return typeof step.content === 'string' && step.content.trim().length > 0;
  }
  return COMPLETED_CHECKPOINT_STATUSES.has(step.status);
}

export function selectPrioritizedAnchors(anchors, { maxItems = 12, maxChars = 2200, prefixLen = 0 } = {}) {
  const valid = (Array.isArray(anchors) ? anchors : []).filter(
    (item) => item && typeof item.kind === 'string' && typeof item.text === 'string' && item.text.trim().length > 0
  );
  if (!valid.length || maxItems <= 0) return [];
  const rankOf = (kind) => {
    const idx = ANCHOR_KIND_PRIORITY.indexOf(kind);
    return idx >= 0 ? idx : ANCHOR_KIND_PRIORITY.length;
  };
  const sorted = [...valid].sort((a, b) => rankOf(a.kind) - rankOf(b.kind));
  const selected = [];
  let used = Math.max(0, Number(prefixLen) || 0);
  for (const item of sorted) {
    if (selected.length >= maxItems) break;
    const bulletLen = `\n- [${item.kind}] ${item.text}`.length;
    if (used + bulletLen > maxChars) continue;
    selected.push(item);
    used += bulletLen;
  }
  if (selected.length === 0 && Number.isFinite(maxChars)) {
    const first = sorted[0];
    const headLen = `\n- [${first.kind}] `.length;
    const avail = maxChars - Math.max(0, Number(prefixLen) || 0) - headLen;
    if (avail >= 24) {
      selected.push({ ...first, text: `${first.text.slice(0, avail - 1).trimEnd()}…` });
    }
  }
  return selected;
}

export function sha1Short(text) {
  return hashShort(text || '', 16);
}

export const normalizeMemoryTextKey = text => hashShort(String(text || '').replace(/\s+/g, ' ').trim().toLowerCase());

function memoryRepoKey(root) {
  if (typeof root !== 'string' || !root) return '';
  const resolved = path.resolve(root);
  return CASE_INSENSITIVE_FS ? resolved.toLowerCase() : resolved;
}

export function isDuplicateProjectMemory(paths, mainRoot, topic, text) {
  const root = memoryRepoKey(mainRoot), name = topic.toLowerCase(), key = normalizeMemoryTextKey(text);
  return Boolean(root) && readJsonl(path.join(paths.stateDir, 'memory-journal.jsonl')).some(rec =>
    !rec.undone && rec.status !== 'undone' && String(rec.topic || '').toLowerCase() === name &&
    memoryRepoKey(rec.repoRoot || rec.mainRoot) === root && normalizeMemoryTextKey(rec.text) === key);
}

export function resolveAnchorPaths(opts = {}) {
  const hasExplicitAntigravityDir =
    typeof opts.antigravityDir === 'string' && opts.antigravityDir.trim().length > 0;
  const defaultRoot = hasExplicitAntigravityDir
    ? opts.antigravityDir
    : process.env.ANTI_CLAUDE_ANTIGRAVITY_DIR || path.join(os.homedir(), '.gemini', 'antigravity');
  const stateDir =
    opts.stateDir ||
    (hasExplicitAntigravityDir ? '' : process.env.ANTI_CLAUDE_STATE_DIR) ||
    path.join(defaultRoot, 'anti-claude');
  const conversationsDir =
    opts.conversationsDir ||
    (hasExplicitAntigravityDir ? '' : process.env.ANTI_CLAUDE_CONVERSATIONS_DIR) ||
    path.join(defaultRoot, 'conversations');
  const brainDir =
    opts.brainDir ||
    (hasExplicitAntigravityDir ? '' : process.env.ANTI_CLAUDE_BRAIN_DIR) ||
    path.join(defaultRoot, 'brain');
  const inferredRoot = hasExplicitAntigravityDir
    ? opts.antigravityDir
    : process.env.ANTI_CLAUDE_ANTIGRAVITY_DIR ||
      (opts.brainDir
        ? path.dirname(opts.brainDir)
        : opts.conversationsDir
          ? path.dirname(opts.conversationsDir)
          : opts.stateDir
            ? path.dirname(opts.stateDir)
            : process.env.ANTI_CLAUDE_STATE_DIR
              ? path.dirname(process.env.ANTI_CLAUDE_STATE_DIR)
              : defaultRoot);
  const annotationsDir =
    opts.annotationsDir ||
    (hasExplicitAntigravityDir ? '' : process.env.ANTI_CLAUDE_ANNOTATIONS_DIR) ||
    path.join(inferredRoot, 'annotations');
  return {
    antigravityDir: inferredRoot,
    stateDir,
    conversationsDir,
    brainDir,
    annotationsDir,
    prefsFile: opts.studioPrefsFile || path.join(stateDir, 'studio-prefs.json'),
    userConfigFile: opts.userConfigFile || path.join(stateDir, 'user', 'config.json'),
    anchorsDataDir:
      opts.anchorsDataDir ||
      (opts.pluginDataDir && !opts.stateDir ? opts.pluginDataDir : path.join(stateDir, 'anchors-data')),
    pluginDataDir:
      opts.pluginDataDir ||
      (hasExplicitAntigravityDir ? '' : process.env.PLUGIN_DATA) ||
      path.join(stateDir, 'anchors-data'),
  };
}

export function isDeterministicLocksEnabled(prefsFile) {
  const raw = readJsonSafe(prefsFile, null);
  return raw?.deterministicLocksEnabled !== false;
}

export function isConversationMemoryEnabled(prefsFile) {
  const raw = readJsonSafe(prefsFile, null);
  return raw?.conversationMemoryEnabled !== false;
}

export function isSafeBoundedRegex(pattern) {
  if (typeof pattern !== 'string' || !pattern || pattern.length > 384) return false;
  // Reject nested repeating groups that risk catastrophic backtracking
  if (/\([^)]*[+*][^)]*\)[+*?]/.test(pattern)) return false;
  return true;
}

export function findFastUpwardLocks(startDir) {
  if (!startDir || typeof startDir !== 'string') return null;
  let cur = path.resolve(startDir);
  for (let depth = 0; depth < 16; depth += 1) {
    const locksCandidate = path.join(cur, '.agents', 'locks.json');
    if (fs.existsSync(locksCandidate)) {
      const parsed = readJsonSafe(locksCandidate, null);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { locks: parsed, locksRoot: cur };
      }
    }
    const gitEntry = path.join(cur, '.git');
    if (fs.existsSync(gitEntry)) {
      // Linked worktree `.git` is a file pointing to `<commonDir>/worktrees/<slug>`; check mainRoot too!
      try {
        const st = fs.statSync(gitEntry);
        if (st.isFile()) {
          const gitPtr = fs.readFileSync(gitEntry, 'utf8').trim();
          const m = gitPtr.match(/^gitdir:\s*(.+)$/i);
          if (m) {
            const wtGitDir = path.resolve(cur, m[1].trim());
            const commonCandidate = path.resolve(wtGitDir, '..', '..');
            if (path.basename(commonCandidate) === '.git') {
              const mainRoot = path.dirname(commonCandidate);
              const mainLocks = path.join(mainRoot, '.agents', 'locks.json');
              if (fs.existsSync(mainLocks)) {
                const parsed = readJsonSafe(mainLocks, null);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                  return { locks: parsed, locksRoot: mainRoot, topLevel: cur, mainRoot };
                }
              }
            }
          }
        }
      } catch {}
      break;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

export function normalizeLocksSchema(locks) {
  if (!locks || typeof locks !== 'object') {
    return { lockedFiles: [], paramLocks: [], bannedPatterns: [] };
  }
  const lockedFiles = [
    ...(Array.isArray(locks.lockedFiles) ? locks.lockedFiles : []),
    ...(Array.isArray(locks.locked_files) ? locks.locked_files : []),
  ];
  const paramLocks = [
    ...(Array.isArray(locks.paramLocks) ? locks.paramLocks : []),
    ...(Array.isArray(locks.param_locks) ? locks.param_locks : []),
  ];
  const rawBanned = [
    ...(Array.isArray(locks.bannedPatterns) ? locks.bannedPatterns : []),
    ...(Array.isArray(locks.tombstone_rules) ? locks.tombstone_rules : []),
  ];
  const bannedPatterns = rawBanned.map((b) => {
    const scope = typeof b?.scope === 'string' ? b.scope.trim() : '';
    const defaultApplies = scope && /sanitization/i.test(scope) ? ['file'] : ['shell'];
    const appliesTo = Array.isArray(b?.appliesTo)
      ? b.appliesTo.map((x) => String(x || '').toLowerCase())
      : Array.isArray(b?.applies_to)
        ? b.applies_to.map((x) => String(x || '').toLowerCase())
        : defaultApplies;
    const rawExclude = Array.isArray(b?.excludeFiles)
      ? b.excludeFiles
      : Array.isArray(b?.exclude_files)
        ? b.exclude_files
        : [];
    const excludeFiles = rawExclude
      .map((x) => {
        const norm = String(x || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
        return CASE_INSENSITIVE_FS ? norm.toLowerCase() : norm;
      })
      .filter(Boolean);
    return {
      id: b?.id || '',
      scope,
      appliesTo,
      excludeFiles,
      pattern: b?.pattern || '',
      flags: b?.flags || '',
      quote: b?.quote || b?.message || '',
      source: b?.source || b?.provenance || '',
      reopenIf: b?.reopenIf || b?.reopen_if || '',
    };
  });
  return { lockedFiles, paramLocks, bannedPatterns };
}

export function normalizeRelCompare(absTarget, rootDir) {
  const realT = resolveExistingPrefixRealpath(absTarget);
  const realR = resolveExistingPrefixRealpath(rootDir);
  const rel = path.relative(realR, realT).replace(/\\/g, '/');
  return CASE_INSENSITIVE_FS ? rel.toLowerCase() : rel;
}

export function resolveProjectShellLocksMode(startDir, stateDir) {
  if (!startDir || !stateDir) return 'hook';
  const policy = readJsonSafe(path.join(stateDir, 'git-workflow-policy.json'));
  if (!policy?.projects || typeof policy.projects !== 'object') return 'hook';
  const roots = findGitRootsNoSpawn(startDir);
  if (!roots) return 'hook';
  const { entry } = findMatchingProjectEntry(policy.projects, roots);
  if (!entry && isInsideDirPath(roots.mainRoot, path.join(os.homedir(), 'Research'))) return 'launcher';
  return resolveProjectGates(entry).shellLocks;
}

export function matchesShellScope(scope, cmd) {
  const s = String(scope || '').trim().toLowerCase();
  if (!s || s === 'global' || s === 'all' || s === 'cluster' || s === 'shell' || s === 'any') return true;
  const cmdLower = String(cmd || '').toLowerCase();
  const tokens = s.split(/[^a-z0-9]+/).filter((t) => t.length >= 3);
  if (tokens.length === 0) return true;
  return tokens.some((tok) => cmdLower.includes(tok));
}

export function hasValidLockedFileConsent(state, lockKey, now) {
  const map = state?.approvedLocks && typeof state.approvedLocks === 'object' ? state.approvedLocks : null;
  if (!map) return false;
  const ts = Number(map[lockKey] || 0);
  return ts > 0 && now - ts < CONSENT_TTL_MS;
}

export function loadConvAnchorState(pluginDataDir, cid) {
  if (!cid) return { stateFile: '', state: {} };
  const stateFile = path.join(pluginDataDir, `${cid}.json`);
  const existing = readJsonSafe(stateFile, null);
  return { stateFile, state: existing && typeof existing === 'object' ? { ...existing } : {} };
}
