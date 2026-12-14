/** Workspace status, commit detail and their process-local caches. */
import fs from 'node:fs';
import path from 'node:path';
import {
  execGitAsync,
  invalidateOverviewGitCache,
  parseNumstatPerFile,
  parseNumstatZ,
  parsePorcelainDirtyFiles,
  readOverviewGitStatusAsync,
} from './git-exec.mjs';
import { listRepoWorktreesAsync, normalizeRealPath } from './worktrees.mjs';
import { getProjectWorkflowPolicyBadgeAsync } from '../../studio/daemon/git-workflow-service.mjs';
import { readJsonOrFallback, setBounded } from './env.mjs';
import { normalizeGitRemoteUrl, resolveLocalProjectDir } from './projects.mjs';

const projectWorkspaceCache = new Map();
const projectWorkspaceInFlight = new Map();
const recentCommitsCache = new Map();
const commitDetailCache = new Map();

export function invalidateProjectWorkspaceCache(dirPath = '') {
  const dir = dirPath ? normalizeRealPath(String(dirPath).trim()) : '';
  for (const cache of [projectWorkspaceCache, projectWorkspaceInFlight]) {
    for (const key of cache.keys()) {
      if (!dir || key.split('::').some((part) => normalizeRealPath(part) === dir)) cache.delete(key);
    }
  }
}

export async function readGitCommitDetailAsync(rawDir, rawHash) {
  const absDir = resolveLocalProjectDir(rawDir);
  if (!absDir) return { ok: false, error: 'invalid_project_dir' };
  const hash = String(rawHash || '').trim();
  if (!/^[0-9a-f]{4,40}$/i.test(hash)) return { ok: false, error: 'invalid_commit_hash' };
  const cacheKey = `${absDir}:${hash.toLowerCase()}`;
  const cached = commitDetailCache.get(cacheKey);
  if (cached) return cached;

  const commitRev = `${hash}^{commit}`;
  const [metaOut, statOut] = await Promise.all([
    execGitAsync(absDir, ['show', '--no-patch', '--format=%H%x1f%h%x1f%an%x1f%ad%x1f%s%x1f%b', '--date=short', commitRev], 1200),
    execGitAsync(absDir, ['show', '--numstat', '-z', '--format=', commitRev], 1200)
  ]);
  if (!metaOut) return { ok: false, error: 'commit_not_found' };
  const [fullHash = '', shortHash = hash, author = '', date = '', subject = '', body = ''] = metaOut.split('\x1f');
  if (!fullHash.trim()) return { ok: false, error: 'commit_not_found' };

  const allFiles = parseNumstatZ(statOut);
  const res = {
    ok: true,
    fullHash: fullHash.trim(),
    hash: shortHash.trim(),
    author: author.trim(),
    date: date.trim(),
    subject: subject.trim(),
    body: body.trim().slice(0, 600),
    files: allFiles.slice(0, 30),
    totalFiles: allFiles.length
  };
  setBounded(commitDetailCache, cacheKey, res, 64);
  return res;
}

export async function readProjectWorkspaceStatusAsync(rawDir, { force = false, worktreePath = '', convWtDir } = {}) {
  const absDir = resolveLocalProjectDir(rawDir);
  if (!absDir) return { ok: false, error: 'invalid_project_dir' };

  const wtListRes = await listRepoWorktreesAsync(absDir, { force, includeStats: true, convWtDir });
  let targetDir = absDir;
  if (worktreePath && wtListRes.ok && Array.isArray(wtListRes.worktrees)) {
    const wantedNorm = normalizeRealPath(worktreePath);
    const matched = wtListRes.worktrees.find(
      (w) => !w.prunable && (normalizeRealPath(w.realPath) === wantedNorm || normalizeRealPath(w.path) === wantedNorm)
    );
    if (matched) targetDir = matched.realPath;
  }

  const cacheKey = `${absDir}::${targetDir}`;
  if (force) {
    for (const k of Array.from(projectWorkspaceCache.keys())) {
      if (k === absDir || k.startsWith(`${absDir}::`)) projectWorkspaceCache.delete(k);
    }
    invalidateOverviewGitCache(targetDir);
  }
  const now = Date.now();
  const cached = projectWorkspaceCache.get(cacheKey);
  if (!force && cached && now - cached.ts < 8000) return cached.data;
  if (projectWorkspaceInFlight.has(cacheKey)) return projectWorkspaceInFlight.get(cacheKey);

  const task = (async () => {
    let git = null;
    const recentCommits = [];
    let latestTag = null;
    let remoteUrl = '';
    let remoteLabel = '';
    let dirtyFiles = [];
    try {
      const [gitRes, logOut, semverTagOut, anyTagOut, remoteOut, porcelainZ] = await Promise.all([
        readOverviewGitStatusAsync(targetDir, { force }),
        execGitAsync(targetDir, ['log', '-n', '3', '--format=%h%x1f%H%x1f%s%x1f%cr'], 2000),
        execGitAsync(targetDir, ['describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*'], 800),
        execGitAsync(targetDir, ['describe', '--tags', '--abbrev=0'], 800),
        execGitAsync(targetDir, ['config', '--get', 'remote.origin.url'], 800),
        execGitAsync(targetDir, ['status', '--porcelain=v1', '-z'], 1200)
      ]);
      const tagOut = (semverTagOut && semverTagOut.trim()) ? semverTagOut : anyTagOut;
      git = gitRes || null;
      if (logOut !== null) {
        for (const line of logOut.split(/\r?\n/)) {
          if (!line.trim()) continue;
          const [hash = '', fullHash = '', subject = '', relTime = ''] = line.split('\x1f');
          if (hash) {
            recentCommits.push({
              hash: hash.trim(),
              fullHash: fullHash.trim() || hash.trim(),
              subject: subject.trim(),
              relTime: relTime.trim()
            });
          }
        }
        setBounded(recentCommitsCache, targetDir, recentCommits.slice(), 32);
      } else if (fs.existsSync(path.join(targetDir, '.git'))) {
        const prevCommits = recentCommitsCache.get(targetDir);
        if (Array.isArray(prevCommits) && prevCommits.length > 0) {
          recentCommits.push(...prevCommits);
        }
      }
      if (tagOut && tagOut.trim()) latestTag = tagOut.trim();
      const parsedRemote = normalizeGitRemoteUrl(remoteOut);
      if (parsedRemote) {
        remoteUrl = parsedRemote.url;
        remoteLabel = parsedRemote.label;
      }
      if (porcelainZ) {
        let numstatZ = await execGitAsync(targetDir, ['diff', 'HEAD', '--numstat', '-z'], 1200);
        if (numstatZ === null) {
          const [unstaged, staged] = await Promise.all([
            execGitAsync(targetDir, ['diff', '--numstat', '-z'], 1000),
            execGitAsync(targetDir, ['diff', '--cached', '--numstat', '-z'], 1000)
          ]);
          numstatZ = `${unstaged || ''}\0${staged || ''}`;
        }
        dirtyFiles = parsePorcelainDirtyFiles(porcelainZ, parseNumstatPerFile(numstatZ));
      }
    } catch {}

    let pkgVersion = null;
    let scripts = [];
    try {
      const pkgPath = path.join(targetDir, 'package.json');
      const st = fs.statSync(pkgPath, { throwIfNoEntry: false });
      if (st && st.isFile() && st.size > 0 && st.size < 65536) {
        const pkg = readJsonOrFallback(pkgPath, null);
        if (pkg && typeof pkg === 'object') {
          if (typeof pkg.version === 'string' && pkg.version.trim()) pkgVersion = pkg.version.trim();
          if (pkg.scripts && typeof pkg.scripts === 'object' && !Array.isArray(pkg.scripts)) {
            scripts = Object.keys(pkg.scripts).slice(0, 16);
          }
        }
      }
    } catch {}

    let workflowPolicy = null;
    try {
      workflowPolicy = await getProjectWorkflowPolicyBadgeAsync(
        wtListRes.mainDirPath || absDir,
        force ? { forceProbe: true } : {}
      );
    } catch {}

    const data = {
      ok: true,
      dirPath: absDir,
      activeWorktreePath: targetDir,
      mainDirPath: wtListRes.mainDirPath || absDir,
      worktrees: wtListRes.worktrees || [],
      git,
      recentCommits,
      latestTag,
      pkgVersion,
      scripts,
      remoteUrl,
      remoteLabel,
      dirtyFiles,
      workflowPolicy,
      fetchedAt: Date.now()
    };
    if (projectWorkspaceInFlight.get(cacheKey) === task) {
      setBounded(projectWorkspaceCache, cacheKey, { ts: Date.now(), data }, 32);
    }
    return data;
  })().finally(() => {
    if (projectWorkspaceInFlight.get(cacheKey) === task) projectWorkspaceInFlight.delete(cacheKey);
  });

  projectWorkspaceInFlight.set(cacheKey, task);
  return task;
}
