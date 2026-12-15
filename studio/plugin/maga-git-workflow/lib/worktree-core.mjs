import fs from 'node:fs';
import { writeAtomicUtf8 } from './core.gen.mjs';

function readEvents(file) {
  try {
    const events = JSON.parse(fs.readFileSync(file, 'utf8'))?.events;
    if (Array.isArray(events)) return events;
  } catch {}
  return [];
}

export function writeJson(file, value) { writeAtomicUtf8(file, `${JSON.stringify(value, null, 2)}\n`); }

export function appendEvent(file, entry, limit, metadata = {}) {
  const events = [...readEvents(file), entry].slice(-limit);
  writeJson(file, { schema: 1, ...metadata, events });
  return events;
}

export function printJson(value, indent) { process.stdout.write(`${JSON.stringify(value, null, indent)}\n`); }

export {
  SAFE_CID_RE, ALLOWED_WORKTREE_TYPES, SAFE_SLUG_RE, ACTIVE_CID_TTL_MS, CASE_INSENSITIVE_FS,
  DEFAULT_PROTECTED_BRANCHES, LOCAL_GOVERNANCE_ALLOWLIST, getRealPathPreserveCase, normalizeRealPath,
  normalizePolicyKey, withFileLock, execGitAsyncWithRaw, execGitWithStatusAsync, detectDefaultBranchFromFs,
  detectOriginHeadBranchAsync, getProtectedBranchesForRepo, invalidateCommonGitDirCache,
  resolveCommonGitDirAsync, parseWorktreeListPorcelainZ, listRepoWorktreesPorcelainAsync,
  ensureNodeModulesExcludedIfNeededAsync, isAllowedLocalGovernanceFileRel, materializeLocalGovernanceAsync,
  createRepoWorktreeCore, removeRepoWorktreeCore, writeAtomicUtf8,
} from './core.gen.mjs';
