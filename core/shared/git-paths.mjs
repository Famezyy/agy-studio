/**
 * Pure, self-contained Git Worktree Core (Node built-ins only).
 * Shared by `~/.gemini/config/plugins/maga-git-workflow/bin/wt.mjs` and `core/daemon/worktrees.mjs`.
 */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJsonSafe, withFileLock, withFileLockAsync, writeAtomicUtf8, writeJsonAtomic } from './fs-atomic.mjs';

export { withFileLock, withFileLockAsync, writeAtomicUtf8 };

export const WORKTREE_CID_RE = /^[A-Za-z0-9_-]{6,128}$/;
export const ALLOWED_WORKTREE_TYPES = new Set([
  'feat', 'fix', 'perf', 'refactor', 'docs', 'chore', 'release',
]);
export const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,48}$/;
export const ACTIVE_CID_TTL_MS = 10 * 60 * 1000;
export const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';
export const DEFAULT_PROTECTED_BRANCHES = new Set(['main', 'master']);
export const LOCAL_GOVERNANCE_ALLOWLIST = Object.freeze([
  'AGENTS.md', 'GEMINI.md', 'ENV.md', '.agents/skills', '.agents/rules',
]);
const LOCAL_GOVERNANCE_MANIFEST_FILE = 'maga-wt-governance.json';
const MAX_GOVERNANCE_FILE_BYTES = 512 * 1024;

const realpathNative = fs.realpathSync.native || fs.realpathSync;

export function getRealPathPreserveCase(p) {
  const resolved = path.resolve(String(p || ''));
  try { return realpathNative(resolved); } catch { return resolved; }
}

export function resolveExistingPrefixRealpath(targetPath) {
  let cur = path.resolve(targetPath);
  const tail = [];
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  let realBase = cur;
  try { realBase = realpathNative(cur); } catch {}
  return tail.length > 0 ? path.join(realBase, ...tail) : realBase;
}

export function isInsideDir(targetPath, baseDir) {
  if (!targetPath || !baseDir) return false;
  const resolvedTarget = resolveExistingPrefixRealpath(targetPath);
  const resolvedBase = resolveExistingPrefixRealpath(baseDir);
  const a = CASE_INSENSITIVE_FS ? resolvedTarget.toLowerCase() : resolvedTarget;
  const b = CASE_INSENSITIVE_FS ? resolvedBase.toLowerCase() : resolvedBase;
  const rel = path.relative(b, a);
  return rel === '' || (!/^\.\.(?:[\\/]|$)/.test(rel) && !path.isAbsolute(rel));
}

export function normalizeRealPath(p) {
  const real = getRealPathPreserveCase(p);
  return CASE_INSENSITIVE_FS ? real.toLowerCase() : real;
}

export function normalizePolicyKey(p) {
  return gitPathKey(getRealPathPreserveCase(p), process.platform);
}

export function execGitAsyncWithRaw(absDir, args, timeoutMs = 4000) {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-C', absDir, ...args],
      {
        timeout: timeoutMs, maxBuffer: 256 * 1024, encoding: 'utf8', windowsHide: true,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      },
      (err, stdout, stderr) => {
        resolve({
          ok: !err, stdout: String(stdout || ''), stderr: String(stderr || ''),
          timedOut: Boolean(err?.killed && err?.signal === 'SIGTERM'), errorCode: err?.code ?? null,
        });
      }
    );
  });
}

export function execGitWithStatusAsync(absDir, args, timeoutMs = 4000) {
  return execGitAsyncWithRaw(absDir, args, timeoutMs);
}

export function detectDefaultBranchFromFs(commonDir) {
  if (!commonDir) return '';
  try {
    const headRefPath = path.join(commonDir, 'refs', 'remotes', 'origin', 'HEAD');
    const raw = fs.readFileSync(headRefPath, 'utf8').trim();
    const m = raw.match(/^ref:\s*refs\/remotes\/origin\/([^\s\r\n]+)$/);
    return m ? m[1].trim() : '';
  } catch { return ''; }
}

export async function detectOriginHeadBranchAsync(absDir, commonDir = '') {
  const fromFs = detectDefaultBranchFromFs(commonDir);
  if (fromFs) return fromFs;
  if (!absDir) return '';
  const res = await execGitAsyncWithRaw(
    absDir,
    ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'],
    1000
  );
  if (!res.ok) return '';
  const trimmed = res.stdout.trim();
  if (!trimmed) return '';
  return trimmed.startsWith('origin/') ? trimmed.slice('origin/'.length) : trimmed;
}

export function getProtectedBranchesForRepo(commonDir, customProtectedBranches = null, fallbackDetected = '') {
  if (Array.isArray(customProtectedBranches) && customProtectedBranches.length > 0) {
    const custom = new Set();
    for (const item of customProtectedBranches) {
      const name = String(item || '').trim();
      if (name) custom.add(name);
    }
    if (custom.size > 0) return custom;
  }
  const set = new Set(['main', 'master']);
  const detected = detectDefaultBranchFromFs(commonDir) || String(fallbackDetected || '').trim();
  if (detected && detected !== 'HEAD') set.add(detected);
  return set;
}

const COMMON_GIT_DIR_CACHE_TTL_MS = 2500;
const COMMON_GIT_DIR_CACHE_MAX = 64;
const commonGitDirCache = new Map();
const commonGitDirInFlight = new Map();

export function invalidateCommonGitDirCache(dirPath = '') {
  if (!dirPath) {
    commonGitDirCache.clear();
    return;
  }
  const resolved = path.resolve(String(dirPath || ''));
  const targetKey = normalizePolicyKey(resolved);
  for (const k of Array.from(commonGitDirCache.keys())) {
    if (k === targetKey || k.startsWith(`${targetKey}/`)) {
      commonGitDirCache.delete(k);
    }
  }
}

export async function resolveCommonGitDirAsync(dirPath) {
  const resolved = path.resolve(String(dirPath || ''));
  const cacheKey = normalizePolicyKey(resolved);
  const now = Date.now();
  const cached = commonGitDirCache.get(cacheKey);
  if (
    cached &&
    now - cached.ts >= 0 &&
    now - cached.ts < COMMON_GIT_DIR_CACHE_TTL_MS &&
    fs.existsSync(resolved) &&
    fs.existsSync(cached.value.gitDir)
  ) {
    return cached.value;
  }
  if (commonGitDirInFlight.has(cacheKey)) return commonGitDirInFlight.get(cacheKey);

  const task = (async () => {
    const res = await execGitAsyncWithRaw(
      resolved,
      ['rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir'],
      1500
    );
    if (!res.ok) return null;
    const lines = res.stdout.trim().split(/\r?\n/);
    if (lines.length < 3) return null;
    const topLevel = getRealPathPreserveCase(lines[0].trim());
    const gitDir = getRealPathPreserveCase(path.resolve(resolved, lines[1].trim()));
    const commonDir = getRealPathPreserveCase(path.resolve(resolved, lines[2].trim()));
    const isLinkedWorktree = normalizePolicyKey(gitDir) !== normalizePolicyKey(commonDir);
    const mainRoot = path.basename(commonDir) === '.git' ? path.dirname(commonDir) : topLevel;
    const value = {
      topLevel, gitDir, commonDir, commonDirKey: normalizePolicyKey(commonDir),
      mainRoot, isLinkedWorktree,
    };
    if (commonGitDirCache.size >= COMMON_GIT_DIR_CACHE_MAX) {
      const oldestKey = commonGitDirCache.keys().next().value;
      if (oldestKey !== undefined) commonGitDirCache.delete(oldestKey);
    }
    commonGitDirCache.set(cacheKey, { ts: Date.now(), value });
    return value;
  })().finally(() => {
    commonGitDirInFlight.delete(cacheKey);
  });

  commonGitDirInFlight.set(cacheKey, task);
  return task;
}

export function parseWorktreeListPorcelainZ(raw, protectedBranches = DEFAULT_PROTECTED_BRANCHES) {
  if (!raw || typeof raw !== 'string') return [];
  const prot = protectedBranches instanceof Set ? protectedBranches : DEFAULT_PROTECTED_BRANCHES;
  const tokens = raw.split('\0');
  const entries = [];
  let cur = null;

  const pushCur = () => {
    if (!cur || !cur.path) return;
    const realPath = getRealPathPreserveCase(cur.path);
    const branch = cur.branchRef ? cur.branchRef.replace(/^refs\/heads\//, '') : '';
    const isMain = entries.length === 0;
    const isProtected = Boolean(branch && prot.has(branch));
    entries.push({
      path: cur.path, realPath, head: cur.head || '', branch, isMain, isProtected,
      detached: Boolean(cur.detached), bare: Boolean(cur.bare), locked: Boolean(cur.locked),
      lockReason: cur.lockReason || '', prunable: Boolean(cur.prunable),
      prunableReason: cur.prunableReason || '',
    });
    cur = null;
  };

  for (const tok of tokens) {
    if (tok === '') {
      pushCur();
      continue;
    }
    if (tok.startsWith('worktree ')) {
      pushCur();
      cur = {
        path: tok.slice('worktree '.length), head: '', branchRef: '', detached: false,
        bare: false, locked: false, lockReason: '', prunable: false, prunableReason: '',
      };
      continue;
    }
    if (!cur) continue;
    if (tok.startsWith('HEAD ')) {
      cur.head = tok.slice('HEAD '.length).trim();
    } else if (tok.startsWith('branch ')) {
      cur.branchRef = tok.slice('branch '.length).trim();
    } else if (tok === 'detached') {
      cur.detached = true;
    } else if (tok === 'bare') {
      cur.bare = true;
    } else if (tok === 'locked') {
      cur.locked = true;
    } else if (tok.startsWith('locked ')) {
      cur.locked = true;
      cur.lockReason = tok.slice('locked '.length).trim();
    } else if (tok === 'prunable') {
      cur.prunable = true;
    } else if (tok.startsWith('prunable ')) {
      cur.prunable = true;
      cur.prunableReason = tok.slice('prunable '.length).trim();
    }
  }
  pushCur();
  return entries;
}

export async function listRepoWorktreesPorcelainAsync(dirPath, { protectedBranches = null } = {}) {
  const absDir = path.resolve(String(dirPath || ''));
  const wtRes = await execGitAsyncWithRaw(absDir, ['worktree', 'list', '--porcelain', '-z'], 1500);
  if (!wtRes.ok) return { ok: false, error: 'not_git_repo', worktrees: [] };
  const gitCtx = await resolveCommonGitDirAsync(absDir);
  const commonDir = gitCtx?.commonDir || path.join(absDir, '.git');
  const prot = getProtectedBranchesForRepo(commonDir, protectedBranches);
  const worktrees = parseWorktreeListPorcelainZ(wtRes.stdout, prot);
  const mainEntry = worktrees.find((w) => w.isMain) || worktrees[0] || null;
  const mainDirPath = mainEntry ? mainEntry.realPath : getRealPathPreserveCase(absDir);
  return {
    ok: true, mainDirPath, commonDir, commonDirKey: normalizePolicyKey(commonDir),
    protectedBranches: Array.from(prot), worktrees,
  };
}

export async function ensureNodeModulesExcludedIfNeededAsync(mainReal, targetWorktreeDir = '') {
  const srcNodeModules = path.join(mainReal, 'node_modules');
  const hasMainNodeModules = fs.existsSync(srcNodeModules);
  const hasWorktreeNodeModulesSymlink = Boolean(
    targetWorktreeDir &&
    fs.lstatSync(path.join(targetWorktreeDir, 'node_modules'), { throwIfNoEntry: false })?.isSymbolicLink()
  );
  if (!hasMainNodeModules && !hasWorktreeNodeModulesSymlink) return { needed: false };

  const commonRes = await execGitAsyncWithRaw(mainReal, ['rev-parse', '--git-common-dir'], 1000);
  if (commonRes.ok && commonRes.stdout.trim()) {
    const commonDir = path.resolve(mainReal, commonRes.stdout.trim());
    ensureExcludeEntries(commonDir, ['/node_modules'], { exact: true });
  }

  if (targetWorktreeDir && hasMainNodeModules) {
    const destNodeModules = path.join(targetWorktreeDir, 'node_modules');
    if (!fs.lstatSync(destNodeModules, { throwIfNoEntry: false })) {
      try {
        fs.symlinkSync(srcNodeModules, destNodeModules, process.platform === 'win32' ? 'junction' : 'dir');
      } catch {}
    }
  }

  return { needed: true };
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function isAllowedLocalGovernanceFileRel(relPath) {
  if (typeof relPath !== 'string') return false;
  const norm = relPath.trim().replace(/\\/g, '/');
  if (!norm || norm.startsWith('/') || norm.endsWith('/')) return false;
  const segs = norm.split('/');
  if (segs.some((s) => !s || s === '.' || s === '..' || s === '*' || s === '**')) return false;
  if (norm === 'AGENTS.md' || norm === 'GEMINI.md' || norm === 'ENV.md') return true;
  if (norm.startsWith('.agents/skills/') && segs.length >= 3) return true;
  if (norm.startsWith('.agents/rules/') && segs.length >= 3) return true;
  return false;
}

export function normTrackedKey(rel) {
  return CASE_INSENSITIVE_FS ? rel.toLowerCase() : rel;
}

async function trackedGovernancePaths(repoDir) {
  const paths = ['AGENTS.md', 'GEMINI.md', 'ENV.md', '.agents'];
  const res = await execGitAsyncWithRaw(repoDir, ['ls-files', '-z', '--', ...paths], 1500);
  if (!res.ok) throw new Error('governance_index_unavailable');
  // Git emits slash-separated paths even on Windows.
  return new Set(res.stdout.split('\0').filter(Boolean).map(normTrackedKey));
}

function hasSafeParents(root, rel) {
  let dir = root;
  for (const segment of rel.split('/').slice(0, -1)) {
    dir = path.join(dir, segment);
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) break;
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  }
  return true;
}

function ensureExcludeEntries(commonDir, entriesToAdd, { exact = false } = {}) {
  if (!commonDir) return false;
  if (!Array.isArray(entriesToAdd) || entriesToAdd.length === 0) return true;
  const excludeFile = path.join(commonDir, 'info', 'exclude');
  try {
    const existing = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : '';
    const lines = existing.split(/\r?\n/).map((l) => l.trim());
    const lineSet = new Set(lines);
    const hasDotAgentsUmbrella = lineSet.has('/.agents') || lineSet.has('/.agents/') || lineSet.has('.agents') || lineSet.has('.agents/');
    const missing = [];
    for (const rawEntry of entriesToAdd) {
      const entry = rawEntry.startsWith('/') ? rawEntry : `/${rawEntry}`;
      const bare = entry.slice(1);
      if (!exact && bare.startsWith('.agents/') && hasDotAgentsUmbrella) continue;
      if (lineSet.has(entry)) continue;
      if (!exact && (lineSet.has(bare) || lineSet.has(`${entry}/`) || lineSet.has(`${bare}/`))) continue;
      lineSet.add(entry);
      missing.push(entry);
    }
    if (missing.length > 0) {
      const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
      writeAtomicUtf8(excludeFile, `${existing}${prefix}${missing.join('\n')}\n`);
    }
    return true;
  } catch { return false; }
}

function collectSafeGovernanceDirFiles(baseDir, relPrefix, outFiles) {
  let entries = [];
  try { entries = fs.readdirSync(baseDir, { withFileTypes: true }); } catch { return; }
  for (const ent of entries) {
    if (ent.name === '.DS_Store' || ent.name.endsWith('.tmp') || ent.name.endsWith('.lock')) continue;
    const abs = path.join(baseDir, ent.name);
    const rel = `${relPrefix}/${ent.name}`;
    let lst = null;
    try { lst = fs.lstatSync(abs, { throwIfNoEntry: false }); } catch {}
    if (!lst || lst.isSymbolicLink()) continue;
    if (lst.isDirectory()) {
      collectSafeGovernanceDirFiles(abs, rel, outFiles);
    } else if (lst.isFile() && lst.size <= MAX_GOVERNANCE_FILE_BYTES && isAllowedLocalGovernanceFileRel(rel)) {
      outFiles.push({ abs, rel, mode: lst.mode });
    }
  }
}

const SHARED_DOT_AGENTS_LINK_DIRS = Object.freeze(['.agents/rules', '.agents/memory']);

export async function materializeLocalGovernanceAsync(mainReal, targetWorktreeDir, commonDir = '') {
  if (!mainReal || !targetWorktreeDir) return { materialized: [] };
  const gitDirRes = await execGitAsyncWithRaw(targetWorktreeDir, ['rev-parse', '--git-dir'], 1000);
  if (!gitDirRes.ok || !gitDirRes.stdout.trim()) return { materialized: [] };
  const wtGitDir = path.resolve(targetWorktreeDir, gitDirRes.stdout.trim());
  const resolvedCommon =
    commonDir || (await resolveCommonGitDirAsync(mainReal))?.commonDir || path.join(mainReal, '.git');

  let tracked;
  try {
    const [mainIndex, worktreeIndex] = await Promise.all([
      trackedGovernancePaths(mainReal), trackedGovernancePaths(targetWorktreeDir),
    ]);
    tracked = new Set([...mainIndex, ...worktreeIndex]);
  } catch {
    return { materialized: [] };
  }
  const trackedInEither = rel => {
    const key = normTrackedKey(rel);
    if (tracked.has(key)) return true;
    for (const file of tracked) if (file.startsWith(key + '/')) return true;
    return false;
  };
  const linkedDirs = [];
  const mainDotAgents = path.join(mainReal, '.agents');
  const mainDotAgentsStat = fs.lstatSync(mainDotAgents, { throwIfNoEntry: false });
  if (!mainDotAgentsStat || (mainDotAgentsStat.isDirectory() && !mainDotAgentsStat.isSymbolicLink())) {
    const linkableRelDirs = [];
    for (const relDir of SHARED_DOT_AGENTS_LINK_DIRS) {
      if (!trackedInEither(relDir)) linkableRelDirs.push(relDir);
    }
    if (linkableRelDirs.length > 0) {
      const excludeToEnsure = trackedInEither('.agents') ? linkableRelDirs : ['.agents/'];
      if (ensureExcludeEntries(resolvedCommon, excludeToEnsure)) {
        try {
          fs.mkdirSync(mainDotAgents, { recursive: true });
          const wtDotAgents = path.join(targetWorktreeDir, '.agents');
          const wtDotAgentsStat = fs.lstatSync(wtDotAgents, { throwIfNoEntry: false });
          if (!wtDotAgentsStat || (wtDotAgentsStat.isDirectory() && !wtDotAgentsStat.isSymbolicLink())) {
            fs.mkdirSync(wtDotAgents, { recursive: true });
            for (const relDir of linkableRelDirs) {
              const srcDir = path.join(mainReal, ...relDir.split('/'));
              const dstDir = path.join(targetWorktreeDir, ...relDir.split('/'));
              const srcStat = fs.lstatSync(srcDir, { throwIfNoEntry: false });
              if (srcStat && (srcStat.isSymbolicLink() || !srcStat.isDirectory())) continue;
              if (!srcStat) fs.mkdirSync(srcDir, { recursive: true });
              if (fs.lstatSync(dstDir, { throwIfNoEntry: false })) continue;
              fs.symlinkSync(srcDir, dstDir, process.platform === 'win32' ? 'junction' : 'dir');
              linkedDirs.push(relDir);
            }
          }
        } catch {}
      }
    }
  }

  const filesToCopy = [];
  const excludeCandidates = [];
  const ruleExcludes = [];
  const rules = '.agents/rules';
  if (mainDotAgentsStat?.isDirectory() && trackedInEither(rules)) {
    const src = path.join(mainReal, rules);
    const localRules = [];
    if (fs.lstatSync(src, { throwIfNoEntry: false })?.isDirectory()) {
      collectSafeGovernanceDirFiles(src, rules, localRules);
    }
    for (const file of localRules) {
      const { rel } = file;
      if (tracked.has(normTrackedKey(rel)) || /[\r\n]/.test(rel) || !hasSafeParents(targetWorktreeDir, rel)) continue;
      if (fs.lstatSync(path.join(targetWorktreeDir, rel), { throwIfNoEntry: false })) continue;
      const ignored = await execGitAsyncWithRaw(targetWorktreeDir, ['check-ignore', '-q', '--', rel], 1000);
      if (!ignored.ok) ruleExcludes.push(rel.replace(/[\\*?\[\]]/g, '\\$&'));
      filesToCopy.push(file);
    }
  }

  for (const item of LOCAL_GOVERNANCE_ALLOWLIST) {
    if (SHARED_DOT_AGENTS_LINK_DIRS.includes(item)) continue;
    const srcAbs = path.join(mainReal, item);
    const lstat = fs.lstatSync(srcAbs, { throwIfNoEntry: false });
    if (!lstat) continue;

    // Never touch paths tracked in either primary checkout or worktree branch HEAD
    if (trackedInEither(item)) continue;
    const destCheck = path.join(targetWorktreeDir, item);
    if (fs.lstatSync(destCheck, { throwIfNoEntry: false })) continue;

    if (item === 'AGENTS.md' || item === 'GEMINI.md' || item === 'ENV.md') {
      if (lstat.isSymbolicLink()) {
        // Dereference symlink ONLY for AGENTS.md / GEMINI.md pointing to a regular .md file (e.g. ~/Research/GEMINI.md); never ENV.md
        if (item === 'ENV.md') continue;
        try {
          const targetReal = realpathNative(srcAbs);
          const targetStat = fs.statSync(targetReal);
          if (!targetStat.isFile() || targetStat.size > MAX_GOVERNANCE_FILE_BYTES || !targetReal.toLowerCase().endsWith('.md')) {
            continue;
          }
          filesToCopy.push({ abs: targetReal, rel: item, mode: targetStat.mode });
          excludeCandidates.push(item);
        } catch {}
      } else if (lstat.isFile() && lstat.size <= MAX_GOVERNANCE_FILE_BYTES) {
        filesToCopy.push({ abs: srcAbs, rel: item, mode: lstat.mode });
        excludeCandidates.push(item);
      }
    } else if (lstat.isDirectory() && !lstat.isSymbolicLink()) {
      const beforeLen = filesToCopy.length;
      collectSafeGovernanceDirFiles(srcAbs, item, filesToCopy);
      if (filesToCopy.length > beforeLen) {
        excludeCandidates.push(item);
      }
    }
  }

  const links = linkedDirs.length ? { linkedDirs } : {};
  // Fail closed if untracked files cannot be excluded.
  if (!filesToCopy.length || !ensureExcludeEntries(resolvedCommon, excludeCandidates) ||
      !ensureExcludeEntries(resolvedCommon, ruleExcludes, { exact: true })) {
    return { materialized: [], ...links };
  }

  const recordedFiles = [];
  for (const f of filesToCopy) {
    if (!isAllowedLocalGovernanceFileRel(f.rel)) continue;
    const dstAbs = path.join(targetWorktreeDir, ...f.rel.split('/'));
    if (fs.lstatSync(dstAbs, { throwIfNoEntry: false })) continue;
    try {
      const buf = fs.readFileSync(f.abs);
      fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
      fs.writeFileSync(dstAbs, buf, { flag: 'wx', mode: f.mode });
      recordedFiles.push({ rel: f.rel, sha256: sha256Buffer(buf) });
    } catch {}
  }

  if (recordedFiles.length > 0) {
    try {
      writeJsonAtomic(path.join(wtGitDir, LOCAL_GOVERNANCE_MANIFEST_FILE), {
        schema: 1, mainDirPath: mainReal, files: recordedFiles,
      });
    } catch {}
  }

  return { materialized: recordedFiles.map((r) => r.rel), ...links };
}

async function cleanupLocalGovernanceBeforeRemoveAsync(worktreeRealPath, mainReal = '') {
  const removedBackups = [];
  const removedSymlinks = [];
  const skippedModified = [];
  const gitDirRes = await execGitAsyncWithRaw(worktreeRealPath, ['rev-parse', '--git-dir'], 1000);
  if (!gitDirRes.ok || !gitDirRes.stdout.trim()) return { restore: () => {}, skippedModified };
  const wtGitDir = path.resolve(worktreeRealPath, gitDirRes.stdout.trim());
  const tracked = await trackedGovernancePaths(worktreeRealPath);
  const manifestPath = path.join(wtGitDir, LOCAL_GOVERNANCE_MANIFEST_FILE);
  const manifest = fs.existsSync(manifestPath) ? readJsonSafe(manifestPath) : null;
  const canonicalMain = mainReal || manifest?.mainDirPath || '';

  // Unlink cross-worktree `.agents/{rules,memory}` directory symlinks/junctions without touching `mainReal` files
  for (const linkRel of SHARED_DOT_AGENTS_LINK_DIRS) {
    if (tracked.has(normTrackedKey(linkRel)) || !hasSafeParents(worktreeRealPath, linkRel)) continue;
    const linkAbs = path.join(worktreeRealPath, ...linkRel.split('/'));
    const lst = fs.lstatSync(linkAbs, { throwIfNoEntry: false });
    if (!lst || !lst.isSymbolicLink()) continue;
    let linkTarget = '';
    try {
      const rawTarget = fs.readlinkSync(linkAbs);
      if (rawTarget) linkTarget = path.resolve(path.dirname(linkAbs), rawTarget);
    } catch {}
    if (!linkTarget && canonicalMain) {
      linkTarget = path.join(canonicalMain, ...linkRel.split('/'));
    }
    try {
      try { fs.unlinkSync(linkAbs); } catch { fs.rmdirSync(linkAbs); }
      if (linkTarget) removedSymlinks.push({ linkAbs, linkTarget });
    } catch {}
  }

  const files = Array.isArray(manifest?.files) ? manifest.files : [];
  const recordedRelSet = new Set();
  for (const item of files) {
    const rel = typeof item?.rel === 'string' ? item.rel.trim() : '';
    const expectedSha = typeof item?.sha256 === 'string' ? item.sha256.trim().toLowerCase() : '';
    if (!isAllowedLocalGovernanceFileRel(rel) || !/^[0-9a-f]{64}$/.test(expectedSha)) continue;
    const key = normTrackedKey(rel);
    recordedRelSet.add(key);
    if (tracked.has(key) || !hasSafeParents(worktreeRealPath, rel)) continue;
    const targetAbs = path.join(worktreeRealPath, ...rel.split('/'));
    const lst = fs.lstatSync(targetAbs, { throwIfNoEntry: false });
    if (!lst || lst.isSymbolicLink() || !lst.isFile()) continue;
    try {
      const buf = fs.readFileSync(targetAbs);
      const curSha = sha256Buffer(buf);
      let safeToClean = curSha === expectedSha;
      if (!safeToClean && canonicalMain) {
        const mainCopy = path.join(canonicalMain, ...rel.split('/'));
        if (fs.lstatSync(mainCopy, { throwIfNoEntry: false })?.isFile()) {
          safeToClean = sha256Buffer(fs.readFileSync(mainCopy)) === curSha;
        }
      }
      if (!safeToClean) {
        skippedModified.push(rel);
        continue;
      }
      fs.rmSync(targetAbs, { force: true });
      removedBackups.push({ targetAbs, buf, mode: lst.mode });
    } catch {}
  }

  // Detect any newly authored unmanifested files inside excluded `.agents/skills` or `.agents/rules`:
  // if `canonicalMain` already holds a byte-identical copy, clean safely; otherwise refuse!
  for (const govDir of ['.agents/skills', '.agents/rules']) {
    if (!hasSafeParents(worktreeRealPath, govDir)) continue;
    const govDirAbs = path.join(worktreeRealPath, ...govDir.split('/'));
    const govDirStat = fs.lstatSync(govDirAbs, { throwIfNoEntry: false });
    if (!govDirStat || govDirStat.isSymbolicLink() || !govDirStat.isDirectory()) continue;
    const leftover = [];
    collectSafeGovernanceDirFiles(govDirAbs, govDir, leftover);
    for (const f of leftover) {
      const key = normTrackedKey(f.rel);
      if (tracked.has(key) || recordedRelSet.has(key)) continue;
      let syncedInMain = false;
      if (canonicalMain) {
        const mainCopy = path.join(canonicalMain, ...f.rel.split('/'));
        try {
          if (fs.lstatSync(mainCopy, { throwIfNoEntry: false })?.isFile()) {
            const wtBuf = fs.readFileSync(f.abs);
            if (sha256Buffer(fs.readFileSync(mainCopy)) === sha256Buffer(wtBuf)) {
              fs.rmSync(f.abs, { force: true });
              removedBackups.push({ targetAbs: f.abs, buf: wtBuf, mode: f.mode });
              syncedInMain = true;
            }
          }
        } catch {}
      }
      if (!syncedInMain && !skippedModified.includes(f.rel)) {
        skippedModified.push(f.rel);
      }
    }
  }

  // Prune empty governance directories bottom-up so `git worktree remove` succeeds cleanly
  const pruneEmptyUpTo = (relDir) => {
    if (!hasSafeParents(worktreeRealPath, relDir)) return;
    const absDir = path.join(worktreeRealPath, ...relDir.split('/'));
    const lst = fs.lstatSync(absDir, { throwIfNoEntry: false });
    if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) return;
    const walkEmpty = (dir) => {
      let ents = [];
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        if (e.isDirectory() && !e.isSymbolicLink()) walkEmpty(path.join(dir, e.name));
      }
      try { if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir); } catch {}
    };
    walkEmpty(absDir);
  };
  pruneEmptyUpTo('.agents/skills');
  pruneEmptyUpTo('.agents/rules');
  pruneEmptyUpTo('.agents/memory');
  try {
    const dotAgents = path.join(worktreeRealPath, '.agents');
    const daStat = fs.lstatSync(dotAgents, { throwIfNoEntry: false });
    if (daStat && !daStat.isSymbolicLink() && daStat.isDirectory() && fs.readdirSync(dotAgents).length === 0) {
      fs.rmdirSync(dotAgents);
    }
  } catch {}

  const restore = () => {
    for (const sym of removedSymlinks) {
      try {
        if (fs.existsSync(sym.linkTarget) && !fs.lstatSync(sym.linkAbs, { throwIfNoEntry: false })) {
          fs.mkdirSync(path.dirname(sym.linkAbs), { recursive: true });
          fs.symlinkSync(sym.linkTarget, sym.linkAbs, process.platform === 'win32' ? 'junction' : 'dir');
        }
      } catch {}
    }
    for (const bak of removedBackups) {
      try {
        if (!fs.lstatSync(bak.targetAbs, { throwIfNoEntry: false })) {
          fs.mkdirSync(path.dirname(bak.targetAbs), { recursive: true });
          fs.writeFileSync(bak.targetAbs, bak.buf, bak.mode ? { mode: bak.mode } : undefined);
        }
      } catch {}
    }
  };

  return { restore, skippedModified };
}

function validateSafeDirSlug(slug) {
  const s = String(slug || '').trim().toLowerCase();
  if (!SAFE_SLUG_RE.test(s) || s.includes('..') || s.endsWith('.lock') || s.endsWith('.') || s.startsWith('.')) {
    return '';
  }
  return s;
}

export async function createRepoWorktreeCore(
  mainEntry,
  {
    type = 'feat', slug = '', branch = '', baseBranch = '', allowGenericBranch = false,
    commonDir = '', protectedBranches = null,
  } = {}
) {
  if (!mainEntry || !mainEntry.realPath) return { ok: false, error: 'not_git_repo' };
  const mainReal = getRealPathPreserveCase(mainEntry.realPath);
  const resolvedCommon = commonDir || (await resolveCommonGitDirAsync(mainReal))?.commonDir || path.join(mainReal, '.git');
  const detectedOriginHead = await detectOriginHeadBranchAsync(mainReal, resolvedCommon);
  const prot = getProtectedBranchesForRepo(resolvedCommon, protectedBranches, detectedOriginHead);

  let fullBranch = '';
  let dirSlug = '';
  const rawBranch = String(branch || '').trim();

  if (rawBranch) {
    if (rawBranch.startsWith('-')) {
      return { ok: false, error: allowGenericBranch ? 'invalid_branch_name' : 'invalid_branch_format' };
    }
    const typedMatch = rawBranch.match(/^([a-z]+)\/(.+)$/i);
    if (typedMatch && !allowGenericBranch) {
      const wtType = typedMatch[1].toLowerCase();
      const wtSlug = validateSafeDirSlug(typedMatch[2]);
      if (!ALLOWED_WORKTREE_TYPES.has(wtType)) return { ok: false, error: 'invalid_worktree_type' };
      if (!wtSlug) return { ok: false, error: 'invalid_worktree_slug' };
      fullBranch = `${wtType}/${wtSlug}`;
      dirSlug = wtSlug;
    } else if (allowGenericBranch) {
      if (rawBranch.includes('..') || rawBranch.endsWith('.lock') || rawBranch.endsWith('.') || rawBranch.startsWith('.')) {
        return { ok: false, error: 'invalid_branch_name' };
      }
      fullBranch = rawBranch;
      const tail = rawBranch.includes('/') ? rawBranch.split('/').pop() : rawBranch;
      const normalized = String(tail || '')
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48);
      dirSlug = validateSafeDirSlug(normalized);
      if (!dirSlug) return { ok: false, error: 'invalid_worktree_slug' };
    } else {
      return { ok: false, error: 'invalid_branch_format' };
    }
  } else {
    const wtType = String(type || 'feat').trim().toLowerCase();
    const wtSlug = validateSafeDirSlug(slug);
    if (!ALLOWED_WORKTREE_TYPES.has(wtType)) return { ok: false, error: 'invalid_worktree_type' };
    if (!wtSlug) return { ok: false, error: 'invalid_worktree_slug' };
    fullBranch = `${wtType}/${wtSlug}`;
    dirSlug = wtSlug;
  }

  if (prot.has(fullBranch)) return { ok: false, error: 'protected_branch_forbidden' };

  const branchCheck = await execGitAsyncWithRaw(mainReal, ['check-ref-format', '--branch', fullBranch], 1000);
  if (!branchCheck.ok || !branchCheck.stdout.trim()) return { ok: false, error: 'invalid_branch_name' };

  const targetBase = String(baseBranch || mainEntry.branch || 'main').trim();
  if (!targetBase || targetBase.startsWith('-')) return { ok: false, error: 'invalid_base_branch' };
  const baseCheck = await execGitAsyncWithRaw(mainReal, ['check-ref-format', '--branch', targetBase], 1000);
  if (!baseCheck.ok || !baseCheck.stdout.trim()) return { ok: false, error: 'invalid_base_branch' };

  const wtParent = path.join(path.dirname(mainReal), `${path.basename(mainReal)}-wt`);
  const wtParentLstat = fs.lstatSync(wtParent, { throwIfNoEntry: false });
  if (wtParentLstat && wtParentLstat.isSymbolicLink()) {
    return { ok: false, error: 'unsafe_worktree_parent' };
  }
  fs.mkdirSync(wtParent, { recursive: true });
  const wtParentReal = getRealPathPreserveCase(wtParent);
  if (
    CASE_INSENSITIVE_FS ? wtParentReal.toLowerCase() !== wtParent.toLowerCase() : wtParentReal !== wtParent
  ) {
    return { ok: false, error: 'unsafe_worktree_parent' };
  }

  const dest = path.join(wtParentReal, dirSlug);
  const existingLstat = fs.lstatSync(dest, { throwIfNoEntry: false });
  if (existingLstat) return { ok: false, error: 'worktree_path_exists' };

  const addRes = await execGitWithStatusAsync(
    mainReal,
    ['worktree', 'add', '-b', fullBranch, '--', dest, targetBase],
    8000
  );
  if (!addRes.ok) {
    return {
      ok: false, error: 'git_worktree_add_failed',
      detail: addRes.stderr.trim() || 'git worktree add failed',
    };
  }

  const destReal = getRealPathPreserveCase(dest);
  await ensureNodeModulesExcludedIfNeededAsync(mainReal, destReal);
  const govRes = await materializeLocalGovernanceAsync(mainReal, destReal, resolvedCommon);

  return {
    ok: true, worktreePath: destReal, branch: fullBranch, baseBranch: targetBase,
    mainDirPath: mainReal,
    ...(govRes.materialized.length > 0 ? { governanceMaterialized: govRes.materialized } : {}),
  };
}

async function checkSelfBoundMergedCleanAsync(
  mainReal,
  mainEntry,
  entry,
  { callerCid = '', baseBranch = '', activeBounds = [] } = {}
) {
  const cleanCaller = WORKTREE_CID_RE.test(String(callerCid || '').trim()) ? String(callerCid).trim() : '';
  if (!cleanCaller) return false;
  if (!activeBounds.every((b) => String(b?.cid || '').trim() === cleanCaller)) return false;

  await ensureNodeModulesExcludedIfNeededAsync(mainReal, entry.realPath);
  const stRes = await execGitWithStatusAsync(entry.realPath, ['status', '--porcelain=v1'], 4000);
  if (!stRes.ok || stRes.stdout.trim() !== '') return false;

  let wtHead = String(entry.head || '').trim();
  if (!wtHead) {
    const headRes = await execGitWithStatusAsync(entry.realPath, ['rev-parse', 'HEAD'], 4000);
    if (!headRes.ok) return false;
    wtHead = headRes.stdout.trim();
  }
  if (!wtHead) return false;

  const baseRef = String(baseBranch || mainEntry.branch || 'HEAD').trim() || 'HEAD';
  const mergedRes = await execGitWithStatusAsync(mainReal, ['merge-base', '--is-ancestor', wtHead, baseRef], 4000);
  return Boolean(mergedRes.ok);
}

export async function removeRepoWorktreeCore(
  mainEntry,
  worktrees,
  {
    worktreePath = '', deleteBranch = false, forceActive = false, forceDirty = false,
    callerCid = '', baseBranch = '', commonDir = '', protectedBranches = null,
    now = Date.now(),
  } = {}
) {
  if (!mainEntry || !mainEntry.realPath) return { ok: false, error: 'not_git_repo' };
  const mainReal = getRealPathPreserveCase(mainEntry.realPath);
  const rawTarget = String(worktreePath || '').trim();
  if (!rawTarget) return { ok: false, error: 'missing_worktree_path' };

  const list = Array.isArray(worktrees) ? worktrees : [];
  const targetNorm = normalizeRealPath(rawTarget);
  const entry = list.find(
    (w) => normalizeRealPath(w.realPath) === targetNorm || normalizeRealPath(w.path) === targetNorm
  );
  if (!entry) return { ok: false, error: 'worktree_not_found' };
  if (entry.isMain) return { ok: false, error: 'cannot_remove_main_worktree' };
  if (entry.locked) return { ok: false, error: 'worktree_locked' };
  if (entry.prunable) return { ok: false, error: 'worktree_prunable' };

  let selfActiveBypass = false;
  let ensuredNodeModules = false;
  const activeBounds = Array.isArray(entry.boundCids)
    ? entry.boundCids.filter((b) => b && b.updatedAt > 0 && now - b.updatedAt <= ACTIVE_CID_TTL_MS)
    : [];
  if (!forceActive && activeBounds.length > 0) {
    const canBypass = await checkSelfBoundMergedCleanAsync(mainReal, mainEntry, entry, {
      callerCid, baseBranch, activeBounds,
    });
    ensuredNodeModules = true;
    if (!canBypass) return { ok: false, error: 'worktree_active_in_conversation' };
    selfActiveBypass = true;
  }

  if (!ensuredNodeModules) {
    await ensureNodeModulesExcludedIfNeededAsync(mainReal, entry.realPath);
  }
  let govCleanup;
  try {
    govCleanup = await cleanupLocalGovernanceBeforeRemoveAsync(entry.realPath, mainReal);
  } catch (err) {
    return {
      ok: false, error: 'governance_index_unavailable',
      detail: err?.message || 'Unable to inspect worktree Git index',
    };
  }
  if (govCleanup.skippedModified.length > 0) {
    govCleanup.restore();
    return {
      ok: false, error: 'modified_governance_files',
      detail: `Refusing to remove worktree with modified local governance files: ${govCleanup.skippedModified.join(', ')}`,
      modifiedGovernanceFiles: govCleanup.skippedModified,
    };
  }

  const wtNodeModules = path.join(entry.realPath, 'node_modules');
  const mainNodeModules = path.join(mainReal, 'node_modules');
  let unlinkedNodeModules = false;
  try {
    const nmStat = fs.lstatSync(wtNodeModules, { throwIfNoEntry: false });
    if (nmStat && nmStat.isSymbolicLink()) {
      try { fs.unlinkSync(wtNodeModules); } catch { fs.rmdirSync(wtNodeModules); }
      unlinkedNodeModules = true;
    }
  } catch {}

  const rmArgs = forceDirty
    ? ['worktree', 'remove', '--force', '--', entry.realPath]
    : ['worktree', 'remove', '--', entry.realPath];
  const rmRes = await execGitWithStatusAsync(mainReal, rmArgs, 8000);
  if (!rmRes.ok) {
    govCleanup.restore();
    if (unlinkedNodeModules && fs.existsSync(mainNodeModules) && !fs.lstatSync(wtNodeModules, { throwIfNoEntry: false })) {
      try {
        fs.symlinkSync(mainNodeModules, wtNodeModules, process.platform === 'win32' ? 'junction' : 'dir');
      } catch {}
    }
    return {
      ok: false, error: 'git_worktree_remove_failed',
      detail: rmRes.stderr.trim() || 'worktree may be dirty',
      ...(govCleanup.skippedModified.length > 0 ? { modifiedGovernanceFiles: govCleanup.skippedModified } : {}),
    };
  }

  const resolvedCommon = commonDir || (await resolveCommonGitDirAsync(mainReal))?.commonDir || path.join(mainReal, '.git');
  invalidateCommonGitDirCache(entry.realPath);
  const prot = getProtectedBranchesForRepo(resolvedCommon, protectedBranches);

  let branchDeleted = false;
  let branchWarning = '';
  if (deleteBranch && entry.branch && !prot.has(entry.branch)) {
    const brRes = await execGitWithStatusAsync(mainReal, ['branch', '-d', '--', entry.branch], 4000);
    if (brRes.ok) {
      branchDeleted = true;
    } else {
      branchWarning = brRes.stderr.trim() || 'branch not fully merged';
    }
  }

  return {
    ok: true, removedPath: entry.realPath, branch: entry.branch, branchDeleted,
    ...(selfActiveBypass ? { selfActiveBypass: true } : {}), ...(branchWarning ? { branchWarning } : {}),
  };
}

function gitPathKey(value, platform) {
  const key = value.replace(/\\/g, '/');
  return platform === 'win32' || platform === 'darwin'
    ? key.toLowerCase()
    : key.replace(/^[A-Z]:(?=\/)/, (letter) => letter.toLowerCase());
}

/**
 * Pure-FS upward walk inspecting `.git` markers with zero subprocesses.
 * Returns `{ state: 'ready', roots }`, `{ state: 'corrupt', markerPath, roots: null }`,
 * or `{ state: 'none', roots: null }`.
 */
export function inspectGitMarkerNoSpawn(startDir, { stopAtHome = false, homeDir = '', fsImpl = fs, platform = process.platform, maxDepth = 20 } = {}) {
  if (!startDir || typeof startDir !== 'string') return { state: 'none', roots: null };
  const pathMod = platform === 'win32' ? path.win32 : path;
  const realpath = (value) => {
    try { return (fsImpl.realpathSync.native || fsImpl.realpathSync)(value); } catch { return value; }
  };
  const normalize = (value) => gitPathKey(realpath(value), platform);
  let cur = realpath(pathMod.resolve(startDir));
  while (!fsImpl.existsSync(cur)) {
    const parent = pathMod.dirname(cur);
    if (parent === cur) return { state: 'none', roots: null };
    cur = parent;
  }
  try { if (fsImpl.statSync(cur).isFile()) cur = pathMod.dirname(cur); } catch { return { state: 'none', roots: null }; }

  const effectiveHome = stopAtHome ? homeDir || os.homedir() : '';
  const homeNorm = effectiveHome ? normalize(effectiveHome) : '';
  const homePrefix = homeNorm ? (homeNorm.endsWith('/') ? homeNorm : `${homeNorm}/`) : '';
  const startNorm = normalize(cur);
  const enforceHomeBoundary = Boolean(
    stopAtHome && homeNorm && startNorm !== homeNorm && startNorm.startsWith(homePrefix)
  );

  for (let depth = 0; depth < maxDepth; depth += 1) {
    if (enforceHomeBoundary && normalize(cur) === homeNorm) break;
    const dotGit = pathMod.join(cur, '.git');
    try {
      const st = fsImpl.lstatSync(dotGit, { throwIfNoEntry: false });
      if (st) {
        const topLevel = realpath(cur);
        let gitDir, commonDir;
        let mainRoot = topLevel;
        if (st.isDirectory()) {
          gitDir = commonDir = realpath(dotGit);
        } else {
          if (!st.isFile()) return { state: 'corrupt', markerPath: dotGit, roots: null };
          const match = fsImpl.readFileSync(dotGit, 'utf8').trim().match(/^gitdir:\s*(.+)$/im);
          if (!match) return { state: 'corrupt', markerPath: dotGit, roots: null };
          gitDir = realpath(pathMod.resolve(topLevel, match[1].trim()));
          if (!fsImpl.existsSync(gitDir)) return { state: 'corrupt', markerPath: dotGit, roots: null };
          let relative = '';
          try { relative = fsImpl.readFileSync(pathMod.join(gitDir, 'commondir'), 'utf8').trim(); } catch {}
          const isWorktreeGitDir = !relative
            && gitPathKey(pathMod.basename(pathMod.dirname(gitDir)), platform) === 'worktrees'
            && gitPathKey(pathMod.basename(pathMod.dirname(pathMod.dirname(gitDir))), platform) === '.git';
          commonDir = relative
            ? realpath(pathMod.resolve(gitDir, relative))
            : isWorktreeGitDir
              ? realpath(pathMod.resolve(gitDir, '../..'))
              : gitDir;
          if (gitPathKey(pathMod.basename(commonDir), platform) === '.git') mainRoot = pathMod.dirname(commonDir);
        }
        const commonDirKey = normalize(commonDir);
        const isLinkedWorktree = gitDir !== commonDir && normalize(gitDir) !== commonDirKey;
        return { state: 'ready', roots: { topLevel, gitDir, mainRoot, commonDir, commonDirKey, isLinkedWorktree } };
      }
    } catch { return { state: 'corrupt', markerPath: dotGit, roots: null }; }
    const parent = pathMod.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return { state: 'none', roots: null };
}

/**
 * Pure-FS upward walk finding `{ topLevel, gitDir, mainRoot, commonDir, commonDirKey, isLinkedWorktree }`
 * with zero subprocesses. Safe for PreToolUse hot paths across macOS & Windows.
 */
export function findGitRootsNoSpawn(startDir, opts = {}) {
  const res = inspectGitMarkerNoSpawn(startDir, opts);
  return res.state === 'ready' ? res.roots : null;
}


export function resolveCommonGitDir(dirPath, opts = {}) {
  return findGitRootsNoSpawn(dirPath, { maxDepth: Infinity, ...opts });
}

/**
 * Resolves `{ topLevel, mainRoot, isLinkedWorktree }` from an absolute file or directory path
 * (tolerating a not-yet-created leaf file whose parent directory exists).
 */
export function resolveGitWorktreeRootFromPath(candidatePath) {
  if (!candidatePath || typeof candidatePath !== 'string' || !path.isAbsolute(candidatePath)) return null;
  let cur = candidatePath;
  const realpath = fs.realpathSync.native || fs.realpathSync;
  try {
    const st = fs.statSync(cur, { throwIfNoEntry: false });
    if (!st) {
      cur = path.dirname(cur);
      if (!fs.existsSync(cur)) return null;
    } else if (!st.isDirectory()) {
      cur = path.dirname(cur);
    }
    cur = realpath(cur);
  } catch { return null; }
  const roots = findGitRootsNoSpawn(cur, { maxDepth: 24 });
  if (!roots) return null;
  return {
    topLevel: roots.topLevel, mainRoot: roots.mainRoot,
    isLinkedWorktree: Boolean(roots.topLevel !== roots.mainRoot),
  };
}

/** Verify both worktree links against the actual files on disk. */
export function verifyLinkedWorktree(roots, { fsImpl = fs, platform = process.platform } = {}) {
  if (!roots?.isLinkedWorktree) return false;
  const pathMod = platform === 'win32' ? path.win32 : path;
  const realpath = fsImpl.realpathSync?.native || fsImpl.realpathSync;
  const key = (value) => platform === 'win32'
    ? pathMod.normalize(value).toLowerCase()
    : pathMod.normalize(value);
  try {
    const commonDir = realpath(roots.commonDir);
    const gitDir = realpath(roots.gitDir);
    const registeredDir = pathMod.join(commonDir, 'worktrees');
    if (key(pathMod.dirname(gitDir)) !== key(registeredDir)) return false;
    const forwardMarker = pathMod.join(roots.topLevel, '.git');
    const reverseMarker = pathMod.join(gitDir, 'gitdir');
    const backLink = fsImpl.readFileSync(reverseMarker, 'utf8').trim();
    if (!backLink) return false;
    return key(realpath(pathMod.resolve(gitDir, backLink))) === key(realpath(forwardMarker));
  } catch { return false; }
}
