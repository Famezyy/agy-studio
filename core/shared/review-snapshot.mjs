/**
 * Shared Commit-Surviving Review Snapshot Helpers (`core/shared/review-snapshot.mjs`).
 * Pure Node built-ins only (L1) — bundled into standalone plugins via `studio/hook-core/manifest.mjs`.
 * Computes deterministic Git common-dir, working-tree SHA, exact raw diff SHA-256, and pure
 * in-memory 3-way tree replay (`commit-tree` + `merge-tree --write-tree`) so cross-model review
 * approvals survive committing, splitting commits, and clean forward rebases while failing closed
 * on any post-review byte, whitespace, or block-position edit.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HEX_SHA_RE = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i;
const GIT_TIMEOUT_MS = 5000;
const GIT_DIFF_MAX_BUFFER = 16 * 1024 * 1024;
const GIT_SMALL_MAX_BUFFER = 2 * 1024 * 1024;
const REPLAY_IDENTITY_ENV = Object.freeze({
  GIT_AUTHOR_NAME: 'review-replay',
  GIT_AUTHOR_EMAIL: 'replay@local',
  GIT_AUTHOR_DATE: '1700000000 +0000',
  GIT_COMMITTER_NAME: 'review-replay',
  GIT_COMMITTER_EMAIL: 'replay@local',
  GIT_COMMITTER_DATE: '1700000000 +0000',
});

function safeRealpath(rawPath, fsMod = fs) {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  try {
    const fn = fsMod.realpathSync?.native || fsMod.realpathSync;
    if (typeof fn === 'function') return fn(s);
  } catch {}
  return path.resolve(s);
}

/** Canonical path key for cross-platform repository identity comparisons. */
export function normalizeRepoKey(rawPath, { fsMod = fs, platform = process.platform } = {}) {
  const resolved = safeRealpath(rawPath, fsMod);
  if (!resolved) return '';
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function runGit(execFn, gitRoot, args, { env = null, input = undefined, maxBuffer = GIT_SMALL_MAX_BUFFER } = {}) {
  try {
    const opts = {
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      maxBuffer,
      windowsHide: true,
      stdio: [input !== undefined ? 'pipe' : 'ignore', 'pipe', 'ignore'],
      env: env || { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    };
    if (input !== undefined) opts.input = input;
    const cmdArgs = gitRoot ? ['-C', gitRoot, ...args] : args;
    const out = execFn('git', cmdArgs, opts);
    return typeof out === 'string' ? out : String(out || '');
  } catch {
    return null;
  }
}

/** Resolve the canonical Git common directory for a repo or linked worktree. */
export function resolveGitCommonDir(gitRoot, opts = {}) {
  const execFn = opts.execFileSyncFn || execFileSync;
  const fsMod = opts.fsMod || opts.fsImpl || fs;
  const platform = opts.platform || process.platform;
  const root = safeRealpath(gitRoot, fsMod);
  if (!root) return '';
  const rawCommon = runGit(execFn, root, ['rev-parse', '--git-common-dir']);
  if (!rawCommon || !rawCommon.trim()) return '';
  const absCommon = path.resolve(root, rawCommon.trim());
  return normalizeRepoKey(absCommon, { fsMod, platform });
}

/**
 * Compute an exact byte-for-byte SHA-256 digest over raw `git diff-tree -p -r --binary --no-renames`.
 * Returns `''` when trees are identical, diff is empty, or Git fails.
 */
export function computeDiffPatchId(gitRoot, baseRef, targetRef, opts = {}) {
  const execFn = opts.execFileSyncFn || execFileSync;
  const base = String(baseRef || '').trim();
  const target = String(targetRef || '').trim();
  if (!gitRoot || !base || !target) return '';

  const baseTree = (runGit(execFn, gitRoot, ['rev-parse', '--verify', '--quiet', `${base}^{tree}`]) || '').trim();
  const targetTree = (runGit(execFn, gitRoot, ['rev-parse', '--verify', '--quiet', `${target}^{tree}`]) || '').trim();
  if (!HEX_SHA_RE.test(baseTree) || !HEX_SHA_RE.test(targetTree) || baseTree === targetTree) return '';

  const diffOut = runGit(
    execFn,
    gitRoot,
    ['diff-tree', '-p', '-r', '--binary', '--no-renames', '--no-color', '--no-ext-diff', '--no-textconv', baseTree, targetTree],
    { maxBuffer: GIT_DIFF_MAX_BUFFER }
  );
  if (!diffOut) return '';
  return crypto.createHash('sha256').update(diffOut, 'utf8').digest('hex');
}

/**
 * Replay a reviewed tree snapshot (`reviewedTreeSha`, originally relative to `reviewedBaseSha`)
 * onto `candidateBaseSha` using pure in-memory Git 3-way merge (`commit-tree` + `merge-tree --write-tree`,
 * zero working-tree or ref mutations). Constructing three synthetic commits guarantees `baseTree`
 * is always the exact 3-way merge base on Git 2.38+ (including Apple Git 2.39.5 and multi-batch rebased chains).
 * Returns the exact replayed 40-hex tree SHA on a clean merge, or `''` on conflict/invalid input.
 */
export function replayReviewedTreeOntoBase(
  gitRoot,
  { reviewedBaseSha = '', reviewedTreeSha = '', candidateBaseSha = '', execFileSyncFn = execFileSync } = {}
) {
  const baseSha = String(reviewedBaseSha || '').trim().toLowerCase();
  const treeSha = String(reviewedTreeSha || '').trim().toLowerCase();
  const candSha = String(candidateBaseSha || '').trim().toLowerCase();
  if (!gitRoot || !HEX_SHA_RE.test(baseSha) || !HEX_SHA_RE.test(treeSha) || !HEX_SHA_RE.test(candSha)) return '';
  if (baseSha === candSha) return '';

  const baseTree = (runGit(execFileSyncFn, gitRoot, ['rev-parse', '--verify', '--quiet', `${baseSha}^{tree}`]) || '').trim().toLowerCase();
  const theirsTree = (runGit(execFileSyncFn, gitRoot, ['rev-parse', '--verify', '--quiet', `${treeSha}^{tree}`]) || '').trim().toLowerCase();
  const oursTree = (runGit(execFileSyncFn, gitRoot, ['rev-parse', '--verify', '--quiet', `${candSha}^{tree}`]) || '').trim().toLowerCase();
  if (
    !HEX_SHA_RE.test(baseTree) ||
    !HEX_SHA_RE.test(theirsTree) ||
    !HEX_SHA_RE.test(oursTree) ||
    baseTree === theirsTree ||
    baseTree === oursTree
  ) {
    return '';
  }

  const commitEnv = { ...process.env, ...REPLAY_IDENTITY_ENV };
  const cBase = (runGit(execFileSyncFn, gitRoot, ['commit-tree', baseTree], { env: commitEnv, input: 'base\n' }) || '').trim().toLowerCase();
  if (!HEX_SHA_RE.test(cBase)) return '';
  const cOurs = (runGit(execFileSyncFn, gitRoot, ['commit-tree', oursTree, '-p', cBase], { env: commitEnv, input: 'ours\n' }) || '').trim().toLowerCase();
  const cTheirs = (runGit(execFileSyncFn, gitRoot, ['commit-tree', theirsTree, '-p', cBase], { env: commitEnv, input: 'theirs\n' }) || '').trim().toLowerCase();
  if (!HEX_SHA_RE.test(cOurs) || !HEX_SHA_RE.test(cTheirs)) return '';

  const mergedOut = runGit(execFileSyncFn, gitRoot, ['merge-tree', '--write-tree', cOurs, cTheirs]);
  if (!mergedOut) return '';
  const replayedTree = mergedOut.split(/\r?\n/, 1)[0].trim().toLowerCase();
  return HEX_SHA_RE.test(replayedTree) ? replayedTree : '';
}

/**
 * Compute the exact Git tree SHA representing the current working tree (tracked + non-ignored
 * untracked files), without mutating the repository's real `.git/index`.
 */
export function computeWorktreeTreeSha(gitRoot, opts = {}) {
  const execFn = opts.execFileSyncFn || execFileSync;
  const fsMod = opts.fsMod || opts.fsImpl || fs;
  const osMod = opts.osMod || os;
  if (!gitRoot) return '';

  const statusOut = runGit(execFn, gitRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (statusOut === null) return '';

  if (statusOut === '') {
    const cleanTree = (runGit(execFn, gitRoot, ['rev-parse', '--verify', '--quiet', 'HEAD^{tree}']) || '').trim();
    return HEX_SHA_RE.test(cleanTree) ? cleanTree.toLowerCase() : '';
  }

  // Allocate a unique non-existent path inside tmpdir so git creates a fresh index cleanly.
  const tmpIdx = path.join(
    osMod.tmpdir(),
    `agy-review-idx-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
  );
  const idxEnv = { ...process.env, GIT_INDEX_FILE: tmpIdx };
  try {
    const headSha = (runGit(execFn, gitRoot, ['rev-parse', '--verify', '--quiet', 'HEAD']) || '').trim();
    if (HEX_SHA_RE.test(headSha)) {
      if (runGit(execFn, gitRoot, ['read-tree', headSha], { env: idxEnv }) === null) return '';
    }
    if (runGit(execFn, gitRoot, ['add', '-A'], { env: idxEnv }) === null) return '';
    const treeOut = (runGit(execFn, gitRoot, ['write-tree'], { env: idxEnv }) || '').trim();
    return HEX_SHA_RE.test(treeOut) ? treeOut.toLowerCase() : '';
  } finally {
    try { fsMod.rmSync(tmpIdx, { force: true }); } catch {}
  }
}

function normalizeScopedFiles(files, gitRoot = '', scopeBaseDir = '') {
  if (!Array.isArray(files) || files.length === 0) return [];
  const baseDir = scopeBaseDir || gitRoot;
  const seen = new Set();
  for (const raw of files) {
    const rawStr = String(raw || '').trim();
    if (!rawStr) continue;
    let cleaned = '';
    if (gitRoot && baseDir) {
      const absTarget = path.isAbsolute(rawStr) ? path.resolve(rawStr) : path.resolve(baseDir, rawStr);
      const rel = path.relative(gitRoot, absTarget).replace(/\\/g, '/').replace(/^\.\//, '');
      if (rel && rel !== '.' && !rel.startsWith('../') && rel !== '..' && !path.isAbsolute(rel)) {
        cleaned = rel;
      }
    } else {
      cleaned = rawStr.replace(/\\/g, '/').replace(/^\.\//, '');
    }
    if (cleaned) seen.add(cleaned);
  }
  return Array.from(seen).sort();
}

/**
 * Compute commit-surviving snapshot fields for a cross-model code review receipt.
 * Fail-soft: returns empty strings on non-Git paths or unavailable refs.
 */
export function computeReviewCommitSnapshot(cwd, opts = {}) {
  const execFn = opts.execFileSyncFn || execFileSync;
  const fsMod = opts.fsMod || opts.fsImpl || fs;
  const platform = opts.platform || process.platform;
  const diffBase = String(opts.diffBase || 'HEAD').trim();
  const fallbackScoped = normalizeScopedFiles(opts.files);

  const empty = {
    repo_common_dir: '',
    reviewed_base_sha: '',
    tree_sha: '',
    reviewed_patch_id: '',
    ...(fallbackScoped.length ? { scoped_files: fallbackScoped } : {}),
  };

  const rawCwd = safeRealpath(cwd, fsMod);
  if (!rawCwd || !diffBase || diffBase === 'none') return empty;

  const topOut = (runGit(execFn, rawCwd, ['rev-parse', '--show-toplevel']) || '').trim();
  const gitRoot = topOut ? safeRealpath(topOut, fsMod) : '';
  if (!gitRoot) return empty;

  const scopeBaseDir = safeRealpath(opts.scopeBaseDir || rawCwd, fsMod) || gitRoot;
  const scopedFiles = normalizeScopedFiles(opts.files, gitRoot, scopeBaseDir);
  const repoCommonDir = resolveGitCommonDir(gitRoot, { execFileSyncFn: execFn, fsMod, platform });
  const baseSha = (runGit(execFn, gitRoot, ['rev-parse', '--verify', '--quiet', `${diffBase}^{commit}`]) || '').trim();
  const reviewedBaseSha = HEX_SHA_RE.test(baseSha) ? baseSha.toLowerCase() : '';
  const treeSha = computeWorktreeTreeSha(gitRoot, { execFileSyncFn: execFn, fsMod, osMod: opts.osMod });
  const reviewedPatchId =
    reviewedBaseSha && treeSha
      ? computeDiffPatchId(gitRoot, reviewedBaseSha, treeSha, { execFileSyncFn: execFn })
      : '';

  return {
    repo_common_dir: repoCommonDir,
    reviewed_base_sha: reviewedBaseSha,
    tree_sha: treeSha,
    reviewed_patch_id: reviewedPatchId,
    ...(scopedFiles.length ? { scoped_files: scopedFiles } : {}),
  };
}
