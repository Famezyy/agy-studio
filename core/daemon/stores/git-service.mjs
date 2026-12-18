/**
 * Shared daemon Git reads. Only background worktree listings reuse snapshots.
 * Authorization and mutations stay with the caller.
 */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { NATIVE_PROJECTS_DIR, readJsonOrFallback, setBounded } from '../env.mjs';
import { getRegisteredProjectDirs, resolveLocalProjectDir } from '../projects.mjs';
import {
  WORKTREE_CID_RE as SAFE_CID_RE,
  getProtectedBranchesForRepo,
  getRealPathPreserveCase,
  normalizeRealPath,
  parseWorktreeListPorcelainZ,
  resolveCommonGitDir,
} from '../../shared/git-paths.mjs';

export { resolveCommonGitDir };
export const SHA40_RE = /^[0-9a-f]{40}$/i;
const READ_GIT_TIMEOUT_MS = 8_000;
const READ_GIT_MAX_BUFFER = 2 * 1024 * 1024;

export function createConcurrencyLimiter(maxConcurrent = 4) {
  const limit = Math.max(1, Math.floor(Number(maxConcurrent) || 4));
  let active = 0;
  const queue = [];

  const pump = () => {
    while (active < limit && queue.length > 0) {
      const next = queue.shift();
      active += 1;
      Promise.resolve()
        .then(next.fn)
        .then(next.resolve, next.reject)
        .finally(() => {
          active -= 1;
          pump();
        });
    }
  };

  return function runLimited(fn) {
    return new Promise((resolve, reject) => {
      queue.push({ fn, resolve, reject });
      pump();
    });
  };
}

// All overview callers share a budget, including concurrent requests from different desktop windows.
const limitOverviewGit = createConcurrencyLimiter(4);

/**
 * Strict fail-closed Git execution returning exit code, stdout, stderr, and timeout flag.
 * Never silently swallows non-zero exit codes or buffer overflows.
 */
export function execGitStrict(
  absDir,
  args,
  {
    timeoutMs = READ_GIT_TIMEOUT_MS,
    maxBuffer = READ_GIT_MAX_BUFFER,
    optionalLocks = true,
    disableFsMonitor = true,
  } = {}
) {
  return new Promise((resolve) => {
    const gitArgs = ['-C', absDir];
    if (disableFsMonitor) gitArgs.push('-c', 'core.fsmonitor=false');
    gitArgs.push(...args);
    const env = optionalLocks ? { ...process.env, GIT_OPTIONAL_LOCKS: '0' } : { ...process.env };
    execFile(
      'git',
      gitArgs,
      {
        timeout: timeoutMs,
        maxBuffer,
        encoding: 'utf8',
        windowsHide: true,
        env,
      },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          code: !err ? 0 : typeof err.code === 'number' ? err.code : -1,
          stdout: String(stdout || ''),
          stderr: String(stderr || err?.message || ''),
          timedOut: Boolean(err?.killed && (err.signal === 'SIGTERM' || err.signal === 'SIGKILL')),
          signal: err?.signal || null,
          bufferOverflow: err?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
        });
      }
    );
  });
}

export async function execSafeGitAsync(absDir, args, { timeoutMs = 2500, maxBuffer = 512 * 1024 } = {}) {
  const result = await execGitStrict(absDir, args, { timeoutMs, maxBuffer });
  return result.ok ? result.stdout : null;
}

export function execGitAsync(absDir, args, timeoutMs = 1200) {
  return limitOverviewGit(() => execSafeGitAsync(absDir, args, { timeoutMs, maxBuffer: 256 * 1024 }));
}

export function parseAheadBehind(output) {
  const [behind, ahead] = String(output || '').trim().split(/\s+/);
  return { ahead: Number.parseInt(ahead, 10) || 0, behind: Number.parseInt(behind, 10) || 0 };
}

export async function readGitRef(dir, ref, gitExec = execGitStrict) {
  const result = await gitExec(dir, ['rev-parse', '--verify', ref]);
  const sha = result?.ok ? result.stdout.trim() : '';
  return SHA40_RE.test(sha) ? sha : '';
}

// With -z, the branch header and each path (including rename sources) are
// separate NUL-delimited fields. Never split a filename on whitespace.
export async function readBranchStatus(dir, gitExec) {
  const output = await gitExec(dir, ['status', '--porcelain=v1', '--branch', '-z']);
  if (!output?.startsWith('## ')) return null;
  const end = output.indexOf('\0');
  if (end < 0) return null;
  const head = output.slice(3, end).split('...')[0];
  const branch = head.startsWith('HEAD ') ? 'HEAD' : head.replace(/^(?:No commits yet on |Initial commit on )/, '');
  return { branch, files: parsePorcelainZ(output.slice(end + 1)) };
}

export function parsePorcelainZ(output) {
  const records = String(output || '').split('\0');
  const files = [];
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (!rec) continue;
    if (rec.length < 4 || rec[2] !== ' ') throw new Error('Invalid Git porcelain record');
    const xy = rec.slice(0, 2);
    let oldPath = '';
    if (/[RC]/.test(xy)) {
      oldPath = records[++i];
      if (!oldPath) throw new Error('Missing Git rename source');
    }
    const status = xy === '??' ? '?' : xy.includes('D') ? 'D' : xy.includes('A') ? 'A' : xy.includes('R') ? 'R' : 'M';
    files.push({ path: rec.slice(3), oldPath, status });
  }
  return files;
}

export async function readGitStatus(dir, gitExec = execGitStrict) {
  const result = await gitExec(dir, ['status', '--porcelain=v1', '-z']);
  if (!result?.ok) return { ...result, ok: false, files: [] };
  try {
    return { ...result, files: parsePorcelainZ(result.stdout) };
  } catch (err) {
    return { ...result, ok: false, stderr: err.message, files: [] };
  }
}

export function parsePorcelainDirtyFiles(output, numstatMap, limit = 30) {
  const files = Array.isArray(output) ? output : parsePorcelainZ(output);
  return files.slice(0, limit).map(({ path, status }) => {
    const { added = 0, deleted = 0 } = numstatMap.get(path) || {};
    return { path, status, added, deleted };
  });
}

export function extractNativeProjectFolderUris(record) {
  const uris = [];
  if (!record || typeof record !== 'object') return uris;
  if (Array.isArray(record.folderUris)) uris.push(...record.folderUris);
  const resources = Array.isArray(record.projectResources?.resources) ? record.projectResources.resources : [];
  for (const res of resources) {
    if (!res || typeof res !== 'object') continue;
    for (const candidate of [res, res.gitFolder, res.folder, res.workspace]) {
      if (!candidate || typeof candidate !== 'object') continue;
      for (const key of ['folderUri', 'workspaceFolderAbsoluteUri', 'uri', 'dirPath', 'path']) {
        if (typeof candidate[key] === 'string' && candidate[key].trim()) {
          uris.push(candidate[key].trim());
        }
      }
    }
  }
  return uris;
}

// Read each native project once, whether the caller needs names, IDs or roots.
export function readAuthorizedProjectCatalog({ authorizedDirs, nativeProjectsDir = NATIVE_PROJECTS_DIR } = {}) {
  const explicit = Array.isArray(authorizedDirs);
  const dirs = new Map();
  const nativeMeta = new Map();
  const add = (dir) => {
    if (!dir || typeof dir !== 'string') return;
    const norm = normalizeRealPath(dir);
    if (!dirs.has(norm)) dirs.set(norm, dir);
  };
  if (explicit) authorizedDirs.forEach(add);
  else getRegisteredProjectDirs().forEach(add);

  try {
    for (const ent of fs.readdirSync(nativeProjectsDir, { withFileTypes: true })) {
      if ((!ent.isFile() && !ent.isSymbolicLink()) || !ent.name.endsWith('.json')) continue;
      const rec = readJsonOrFallback(path.join(nativeProjectsDir, ent.name), null);
      for (const uri of extractNativeProjectFolderUris(rec)) {
        const dir = resolveLocalProjectDir(uri);
        if (!dir) continue;
        if (!explicit) add(dir);
        const norm = normalizeRealPath(dir);
        if (!nativeMeta.has(norm)) {
          const id = String(rec.id || ent.name.slice(0, -5)).trim();
          const name = String(rec.name || rec.title || '').trim() || path.basename(dir) || id;
          nativeMeta.set(norm, { id, name });
        }
      }
    }
  } catch {}

  const byNorm = new Map();
  const byProjectId = new Map();
  for (const [norm, dir] of dirs) {
    const meta = nativeMeta.get(norm);
    const id = meta?.id || 'proj-' + crypto.createHash('sha256').update(norm).digest('hex').slice(0, 12);
    const dirPath = explicit ? dir : getRealPathPreserveCase(dir);
    const name = (meta?.name || path.basename(dirPath) || 'Project')
      .replace(/[\r\n\t]+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80);
    const entry = { id, name, dirPath, norm };
    byNorm.set(norm, entry);
    if (!byProjectId.has(id)) byProjectId.set(id, entry);
  }
  return { list: [...byNorm.values()], byNorm, byProjectId };
}

export function getAuthorizedProjectDirs(opts) {
  return readAuthorizedProjectCatalog({ nativeProjectsDir: opts?.nativeProjectsDir }).list.map((entry) => entry.dirPath);
}

export function findWorktree(entries, target) {
  if (!target) return null;
  const norm = normalizeRealPath(target);
  return entries.find((w) => !w.prunable && [w.realPath, w.path].some((p) => p && normalizeRealPath(p) === norm)) || null;
}

export function collectBoundCidsForWorktree(wtEntry, convWtMap) {
  const wtNorm = normalizeRealPath(wtEntry.realPath || wtEntry.path || '');
  const tsByCid = new Map();

  if (Array.isArray(wtEntry.boundCids)) {
    for (const b of wtEntry.boundCids) {
      const cid = typeof b?.cid === 'string' ? b.cid.trim() : '';
      if (!cid || !SAFE_CID_RE.test(cid)) continue;
      const ts = Number(b?.updatedAt || 0);
      if (!tsByCid.has(cid) || ts > tsByCid.get(cid)) tsByCid.set(cid, ts);
    }
  }

  if (wtNorm && convWtMap?.entries) {
    for (const [cid, rec] of Object.entries(convWtMap.entries)) {
      if (!SAFE_CID_RE.test(cid) || !rec || typeof rec !== 'object') continue;
      const recNorm = normalizeRealPath(rec.worktreePath || '');
      if (recNorm && recNorm === wtNorm) {
        const ts = Number(rec.updatedAt || 0);
        if (!tsByCid.has(cid) || ts > tsByCid.get(cid)) tsByCid.set(cid, ts);
      }
    }
  }

  return Array.from(tsByCid.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([cid]) => cid);
}

const WORKTREE_CACHE_TTL_MS = 5000;
const worktreeListCache = new Map();
const worktreeListInFlight = new Map();
const worktreeAheadCache = new Map();

export async function readAheadBehindAsync(wtDir, baseBranch, { force = false } = {}) {
  if (!wtDir || !baseBranch) return { ahead: 0, behind: 0 };
  const key = `${normalizeRealPath(wtDir)}::${baseBranch}`;
  const now = Date.now();
  const cached = worktreeAheadCache.get(key);
  if (!force && cached && now - cached.ts < WORKTREE_CACHE_TTL_MS) {
    return cached.val;
  }
  const prevGood = cached?.val || { ahead: 0, behind: 0 };
  const out = await execGitAsync(wtDir, ['rev-list', '--left-right', '--count', `${baseBranch}...HEAD`], 1000);
  if (out !== null) {
    const val = parseAheadBehind(out);
    setBounded(worktreeAheadCache, key, { ts: Date.now(), val }, 64);
    return val;
  }
  return prevGood;
}

export async function fetchBaseWorktreeListAsync(absDir, { force = false } = {}) {
  const key = normalizeRealPath(absDir);
  const cached = worktreeListCache.get(key);
  if (!force) {
    if (cached && Date.now() - cached.ts < WORKTREE_CACHE_TTL_MS) {
      return { entries: cached.entries, gitListFailed: false };
    }
    if (worktreeListInFlight.has(key)) return worktreeListInFlight.get(key);
  }

  // Forced reads supersede older requests. Neither a stale completion nor a
  // failed refresh may publish a previous branch or HEAD as current.
  const task = (async () => {
    const roots = resolveCommonGitDir(absDir);
    const out = await execGitAsync(absDir, ['worktree', 'list', '--porcelain', '-z'], 2500);
    const current = worktreeListInFlight.get(key) === task;
    if (out === null) {
      if (current) worktreeListCache.delete(key);
      return { entries: force ? [] : cached?.entries || [], gitListFailed: Boolean(roots || cached?.entries.length) };
    }
    const entries = parseWorktreeListPorcelainZ(out, getProtectedBranchesForRepo(roots?.commonDir || ''));
    if (current) setBounded(worktreeListCache, key, { ts: Date.now(), entries }, 32);
    return { entries, gitListFailed: false };
  })().finally(() => {
    if (worktreeListInFlight.get(key) === task) worktreeListInFlight.delete(key);
  });
  worktreeListInFlight.set(key, task);
  return task;
}

export function invalidateWorktreeListCache(dirPath = '') {
  for (const cache of [worktreeListCache, worktreeListInFlight]) {
    if (dirPath) cache.delete(normalizeRealPath(dirPath));
    else cache.clear();
  }
  worktreeAheadCache.clear();
}

function statStamp(filePath) {
  try {
    const st = fs.statSync(filePath, { throwIfNoEntry: false });
    if (!st) return '0';
    return `${st.size}:${Math.trunc(st.mtimeMs)}`;
  } catch {
    return '0';
  }
}

function readHeadSymbolicRefPath(headFile) {
  try {
    const txt = fs.readFileSync(headFile, 'utf8').trim();
    const m = txt.match(/^ref:\s*(refs\/[^\s]+)$/);
    if (!m) return '';
    const refRel = m[1];
    if (refRel.includes('..') || refRel.includes('\\')) return '';
    return refRel;
  } catch {
    return '';
  }
}

export function computeRepoFastSignature(repoDir) {
  const parts = [normalizeRealPath(repoDir)];
  const gitDir = resolveCommonGitDir(repoDir)?.commonDir;
  if (!gitDir) return parts.join('|');

  const mainHeadFile = path.join(gitDir, 'HEAD');
  const mainRefRel = readHeadSymbolicRefPath(mainHeadFile);
  parts.push(statStamp(mainHeadFile));
  parts.push(statStamp(path.join(gitDir, 'logs', 'HEAD')));
  if (mainRefRel) parts.push(`mref:${mainRefRel}:${statStamp(path.join(gitDir, mainRefRel))}`);
  // Rewriting a loose ref can leave the heads directory timestamp unchanged.
  for (const ref of ['refs/heads/main', 'refs/heads/dev', 'refs/heads/master']) {
    if (ref !== mainRefRel) parts.push(statStamp(path.join(gitDir, ref)));
  }
  parts.push(statStamp(path.join(gitDir, 'index')));
  parts.push(statStamp(path.join(gitDir, 'packed-refs')));
  parts.push(statStamp(path.join(gitDir, 'refs', 'heads')));

  const wtAdminRoot = path.join(gitDir, 'worktrees');
  try {
    if (fs.existsSync(wtAdminRoot)) {
      const names = fs.readdirSync(wtAdminRoot).sort().slice(0, 64);
      for (const name of names) {
        const wtAdmin = path.join(wtAdminRoot, name);
        const wtHeadFile = path.join(wtAdmin, 'HEAD');
        const wtRefRel = readHeadSymbolicRefPath(wtHeadFile);
        parts.push(
          `${name}:${statStamp(wtHeadFile)}:${statStamp(path.join(wtAdmin, 'logs', 'HEAD'))}:${statStamp(path.join(wtAdmin, 'index'))}:${statStamp(path.join(wtAdmin, 'gitdir'))}${
            wtRefRel ? `:${wtRefRel}:${statStamp(path.join(gitDir, wtRefRel))}` : ''
          }`
        );
      }
    }
  } catch {}
  return parts.join('|');
}
