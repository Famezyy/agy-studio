/**
 * Daemon overview cache, operation markers and diff statistics.
 * Uses `GIT_OPTIONAL_LOCKS=0` on every background read so status polling never
 * contends with user or agent `git add` / `git commit` index.lock operations.
 */
import fs from 'node:fs';
import path from 'node:path';
import { setBounded } from './env.mjs';

import { execGitAsync, readBranchStatus } from './stores/git-service.mjs';
export { createConcurrencyLimiter, execGitAsync, parsePorcelainDirtyFiles } from './stores/git-service.mjs';

const overviewGitCache = new Map();
const overviewGitInFlight = new Map();

export function hasIndexLock(gitDir) {
  if (!gitDir) return false;
  try {
    return fs.existsSync(path.join(gitDir, 'index.lock'));
  } catch {
    return false;
  }
}

export function hasInProgressGitOp(gitDir) {
  if (!gitDir) return '';
  for (const marker of ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'BISECT_LOG', 'SQUASH_MSG']) {
    try {
      if (fs.existsSync(path.join(gitDir, marker))) return marker;
    } catch {}
  }
  return '';
}

export function normalizeNumstatPath(rawPath) {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  const braceM = s.match(/^(.*?)\{([^{}]*?)\s*=>\s*([^{}]*?)\}(.*)$/);
  if (braceM) {
    return `${braceM[1]}${braceM[3].trim()}${braceM[4]}`.replace(/\/{2,}/g, '/');
  }
  const arrowIdx = s.indexOf(' => ');
  if (arrowIdx !== -1) {
    return s.slice(arrowIdx + 4).trim();
  }
  return s;
}

export function parseNumstatZ(numstatZ) {
  const entries = [];
  if (!numstatZ) return entries;
  const parts = String(numstatZ).split('\0');
  for (let i = 0; i < parts.length; i += 1) {
    const raw = parts[i].replace(/^(?:\r?\n)+/, '');
    if (!raw) continue;
    const cols = raw.split('\t');
    if (cols.length < 3) continue;
    const a = parseInt(cols[0], 10);
    const d = parseInt(cols[1], 10);
    const added = Number.isFinite(a) ? a : 0;
    const deleted = Number.isFinite(d) ? d : 0;
    let filePath = cols.slice(2).join('\t');
    if (filePath === '' && i + 2 < parts.length) {
      // git --numstat -z encodes renames/copies as "<added>\t<deleted>\t\0<old>\0<new>\0"
      filePath = parts[i + 2];
      i += 2;
    }
    if (!filePath) continue;
    entries.push({ path: filePath, added, deleted });
  }
  return entries;
}

export function parseNumstatPerFile(numstatZ) {
  const map = new Map();
  for (const entry of parseNumstatZ(numstatZ)) {
    const prev = map.get(entry.path) || { added: 0, deleted: 0 };
    prev.added += entry.added;
    prev.deleted += entry.deleted;
    map.set(entry.path, prev);
  }
  return map;
}

export function parseNumstatOutput(numstatZ) {
  let added = 0;
  let deleted = 0;
  for (const entry of parseNumstatZ(numstatZ)) {
    added += entry.added;
    deleted += entry.deleted;
  }
  return { added, deleted };
}

export function invalidateOverviewGitCache(absDir = '') {
  if (absDir) {
    overviewGitCache.delete(absDir);
  } else {
    overviewGitCache.clear();
  }
}

export async function readOverviewGitStatusAsync(absDir, { force = false } = {}) {
  if (!absDir) return null;
  const now = Date.now();
  const cached = overviewGitCache.get(absDir);
  if (!force && cached && now - cached.ts < 5000) return cached.git;
  if (overviewGitInFlight.has(absDir)) return overviewGitInFlight.get(absDir);
  const prevGood = cached && cached.git ? cached.git : null;

  const task = (async () => {
    let git = null;
    try {
      const [statusOut, headNumstat] = await Promise.all([
        readBranchStatus(absDir, execGitAsync),
        execGitAsync(absDir, ['diff', 'HEAD', '--numstat', '-z'], 1200),
      ]);
      if (statusOut !== null) {
        const { branch, files } = statusOut;
        const changedFiles = files.length;
        if (branch) {
          let numstatZ = headNumstat;
          if (numstatZ === null && changedFiles > 0) {
            const [unstaged, staged] = await Promise.all([
              execGitAsync(absDir, ['diff', '--numstat', '-z'], 1000),
              execGitAsync(absDir, ['diff', '--cached', '--numstat', '-z'], 1000),
            ]);
            numstatZ = `${unstaged || ''}\0${staged || ''}`;
          }
          const { added, deleted } = parseNumstatOutput(numstatZ);
          git = { branch, added, deleted, changedFiles };
        }
      } else if (prevGood && fs.existsSync(path.join(absDir, '.git'))) {
        git = prevGood;
      }
    } catch {
      git = prevGood && fs.existsSync(path.join(absDir, '.git')) ? prevGood : null;
    }
    setBounded(overviewGitCache, absDir, { ts: Date.now(), git }, 32);
    return git;
  })().finally(() => {
    overviewGitInFlight.delete(absDir);
  });

  overviewGitInFlight.set(absDir, task);
  return task;
}
