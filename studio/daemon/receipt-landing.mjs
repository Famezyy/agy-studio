import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { NATIVE_PROJECTS_DIR, STATE_DIR } from '../../core/shared/state-paths.mjs';
import { hasIndexLock, hasInProgressGitOp, invalidateOverviewGitCache } from '../../core/daemon/git-exec.mjs';
import { resolveLocalProjectDir } from '../../core/daemon/projects.mjs';
import { readConversationListFromDisk } from '../../core/daemon/remote/disk-fallback.mjs';
import {
  CONV_WORKTREES_DIR,
  SAFE_CID_RE,
  invalidateWorktreeListCache,
  isAuthorizedProjectDir,
  listRepoWorktreesAsync,
  loadConversationWorktreeMap,
  removeRepoWorktreeAsync,
} from '../../core/daemon/worktrees.mjs';
import {
  ACTIVE_CID_TTL_MS,
  ensureNodeModulesExcludedIfNeededAsync,
  getProtectedBranchesForRepo,
  getRealPathPreserveCase,
  normalizePolicyKey,
  normalizeRealPath,
  resolveCommonGitDirAsync,
} from '../../core/shared/git-paths.mjs';

export const SHA40_RE = /^[0-9a-f]{40}$/i;
const READ_GIT_TIMEOUT_MS = 8_000;
const READ_GIT_MAX_BUFFER = 2 * 1024 * 1024;
const LAND_GIT_TIMEOUT_MS = 120_000;
const LAND_GIT_MAX_BUFFER = 4 * 1024 * 1024;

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
        if (!err) {
          resolve({
            ok: true,
            code: 0,
            stdout: String(stdout || ''),
            stderr: String(stderr || ''),
            timedOut: false,
            signal: null,
            bufferOverflow: false,
          });
          return;
        }
        const timedOut = Boolean(err.killed && (err.signal === 'SIGTERM' || err.signal === 'SIGKILL'));
        const bufferOverflow = err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
        const code = typeof err.code === 'number' ? err.code : -1;
        resolve({
          ok: false,
          code,
          stdout: String(stdout || ''),
          stderr: String(stderr || err.message || ''),
          timedOut,
          signal: err.signal || null,
          bufferOverflow,
        });
      }
    );
  });
}

export async function detectProtectedMainPreCommitHookAsync(mainReal, commonDir, gitExec) {
  try {
    const cfg = await gitExec(mainReal, ['config', '--get', 'core.hooksPath'], { timeoutMs: 2000 });
    const hooksDir =
      cfg.ok && cfg.stdout.trim()
        ? path.resolve(mainReal, cfg.stdout.trim())
        : path.join(commonDir || path.join(mainReal, '.git'), 'hooks');
    const preCommitPath = path.join(hooksDir, 'pre-commit');
    if (!fs.existsSync(preCommitPath)) return false;
    const body = fs.readFileSync(preCommitPath, 'utf8').slice(0, 8192);
    return body.includes('MERGE_HEAD') && /\bmain\|master\b|\bmain\b/.test(body);
  } catch {
    return false;
  }
}

export function getRepoLockFilePath(commonDir, stateDir = STATE_DIR) {
  const key = normalizePolicyKey(commonDir || 'repo');
  const hash = crypto.createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 20);
  return path.join(stateDir, 'receipt-locks', `${hash}.lock`);
}

function parseMergeTreeConflicts(stdout, stderr) {
  const files = new Set();
  const combined = `${stdout || ''}\n${stderr || ''}`;
  for (const line of combined.split(/\r?\n/)) {
    const m = line.match(
      /^CONFLICT\s*\([^)]*\):\s*(?:Merge conflict in|Rename\/delete|Modify\/delete|Add\/add|.*?\bin)\s+(.+?)(?:\s+deleted in|\s+left in|$)/i
    );
    if (m && m[1]) {
      files.add(m[1].trim().replace(/^["']|["']$/g, ''));
      continue;
    }
    const modeLine = line.match(/^\d{6}\s+[0-9a-f]{40}\s+[123]\t(.+)$/i);
    if (modeLine && modeLine[1]) files.add(modeLine[1].trim());
  }
  return Array.from(files).slice(0, 20);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export async function withAsyncFileLock(lockFile, fn, opts = {}) {
  const lockPath = lockFile.endsWith('.lock') ? lockFile : `${lockFile}.lock`;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const staleMs = Number(opts.staleMs) > 0 ? Number(opts.staleMs) : Math.max(2 * LAND_GIT_TIMEOUT_MS + 60_000, 300_000);
  const token = crypto.randomBytes(12).toString('hex');
  const payload = `${process.pid}:${Date.now()}:${token}\n`;
  let acquired = false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeSync(fd, payload);
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') return { ok: false, error: `lock_error:${err?.code || 'unknown'}` };
      try {
        const st = fs.statSync(lockPath, { throwIfNoEntry: false });
        if (st) {
          let raw = '';
          let holderPid = 0;
          try {
            raw = fs.readFileSync(lockPath, 'utf8').trim();
            holderPid = Number.parseInt(raw.split(':')[0] || '', 10);
          } catch {}
          const deadPid = Number.isInteger(holderPid) && holderPid > 0 && !isPidAlive(holderPid);
          const expired = Date.now() - st.mtimeMs > staleMs && holderPid !== process.pid;
          if (deadPid || expired) {
            const staleTmp = `${lockPath}.stale.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
            try {
              fs.renameSync(lockPath, staleTmp);
              try {
                const movedRaw = fs.readFileSync(staleTmp, 'utf8').trim();
                if (movedRaw && movedRaw !== raw) {
                  // Another claimant replaced the lock concurrently; restore if still absent
                  if (!fs.existsSync(lockPath)) {
                    try {
                      fs.renameSync(staleTmp, lockPath);
                    } catch {}
                  }
                }
              } finally {
                fs.rmSync(staleTmp, { force: true });
              }
            } catch {}
            continue;
          }
        }
      } catch {}
      return { ok: false, error: 'repo_landing_busy' };
    }
  }
  if (!acquired) return { ok: false, error: 'repo_landing_busy' };
  try {
    return await fn();
  } finally {
    try {
      const cur = fs.readFileSync(lockPath, 'utf8');
      if (cur === payload) {
        fs.rmSync(lockPath, { force: true });
      }
    } catch {}
  }
}

/**
 * Headless, deterministic, fail-closed worktree landing (Desktop-only — NEVER exposed to Remote).
 */
export async function landWorktreeFromReceipt(
  {
    repoRoot = '',
    dirPath = '',
    worktreePath = '',
    branch = '',
    mode = 'merge',
    commitMessage = '',
    deleteBranch = true,
    removeWorktree = true,
    pushOrigin = false,
    cid = '',
    expectedHeadSha = '',
    activeConversationCids = undefined,
    force = false,
  } = {},
  opts = {}
) {
  const cleanMode = String(mode || 'merge').trim().toLowerCase();
  if (cleanMode !== 'squash' && cleanMode !== 'merge') {
    return { ok: false, error: 'invalid_land_mode' };
  }

  const rawRepo = resolveLocalProjectDir(repoRoot || dirPath);
  const rawWt = resolveLocalProjectDir(worktreePath);
  if (!rawRepo || !rawWt) return { ok: false, error: 'missing_repo_or_worktree_path' };

  const authOpts = {
    authorizedDirs: opts.authorizedDirs,
    nativeProjectsDir: opts.nativeProjectsDir || NATIVE_PROJECTS_DIR,
    convWtDir: opts.convWtDir || CONV_WORKTREES_DIR,
  };
  if (opts.allowUnregistered !== true && !isAuthorizedProjectDir(rawRepo, authOpts)) {
    return { ok: false, error: 'unregistered_project_dir' };
  }

  const gitExec = opts.execGit || execGitStrict;
  const landTimeoutMs = Number(opts.landTimeoutMs) > 0 ? Number(opts.landTimeoutMs) : LAND_GIT_TIMEOUT_MS;
  const stateDir = opts.stateDir || STATE_DIR;

  const gitCtx = await resolveCommonGitDirAsync(rawRepo);
  if (!gitCtx) return { ok: false, error: 'not_git_repo' };
  const lockFile = getRepoLockFilePath(gitCtx.commonDir, stateDir);

  const lockStaleMs = Math.max(2 * landTimeoutMs + 60_000, 300_000);
  return withAsyncFileLock(lockFile, async () => {
    const listRes = await listRepoWorktreesAsync(rawRepo, { force: true, includeStats: false, convWtDir: authOpts.convWtDir });
    if (listRes?.gitListFailed) return { ok: false, error: 'worktree_list_failed' };
    if (!listRes.ok || !Array.isArray(listRes.worktrees)) return { ok: false, error: 'not_git_repo' };
    const mainEntry = listRes.worktrees.find((w) => w.isMain) || null;
    if (!mainEntry) return { ok: false, error: 'not_git_repo' };

    const targetNorm = normalizeRealPath(rawWt);
    const targetEntry = listRes.worktrees.find(
      (w) => !w.prunable && (normalizeRealPath(w.realPath) === targetNorm || normalizeRealPath(w.path) === targetNorm)
    );
    if (!targetEntry) return { ok: false, error: 'worktree_not_found' };
    if (targetEntry.isMain) return { ok: false, error: 'cannot_land_main_worktree' };
    if (targetEntry.locked) return { ok: false, error: 'worktree_locked' };
    if (targetEntry.detached || !targetEntry.branch) return { ok: false, error: 'detached_head' };
    if (mainEntry.detached || !mainEntry.branch) return { ok: false, error: 'main_detached_head' };

    const mainReal = getRealPathPreserveCase(mainEntry.realPath);
    const targetReal = getRealPathPreserveCase(targetEntry.realPath);
    const baseBranch = mainEntry.branch;
    const targetBranch = targetEntry.branch;

    if (branch && String(branch).trim() !== targetBranch) {
      return { ok: false, error: 'branch_mismatch', actualBranch: targetBranch };
    }
    if (targetBranch.startsWith('-') || baseBranch.startsWith('-')) return { ok: false, error: 'invalid_branch_name' };

    const [refChkTarget, refChkBase] = await Promise.all([
      gitExec(mainReal, ['check-ref-format', '--branch', targetBranch]),
      gitExec(mainReal, ['check-ref-format', '--branch', baseBranch]),
    ]);
    if (!refChkTarget.ok || !refChkBase.ok) return { ok: false, error: 'invalid_branch_name' };

    const prot = getProtectedBranchesForRepo(gitCtx.commonDir);
    if (targetEntry.isProtected || prot.has(targetBranch)) return { ok: false, error: 'protected_branch_forbidden' };
    if (targetBranch === baseBranch) return { ok: false, error: 'same_branch' };

    // Active-conversation server-side guard: refuse landing/removing a worktree while ANY bound chat or subagent is RUNNING/WAITING
    const boundCidSet = new Set();
    if (Array.isArray(targetEntry.boundCids)) {
      for (const b of targetEntry.boundCids) {
        const bc = typeof b?.cid === 'string' ? b.cid.trim() : '';
        if (bc && SAFE_CID_RE.test(bc)) boundCidSet.add(bc);
      }
    }
    const convWtMap = loadConversationWorktreeMap({ convWtDir: authOpts.convWtDir });
    if (convWtMap?.entries && typeof convWtMap.entries === 'object') {
      for (const [entryCid, rec] of Object.entries(convWtMap.entries)) {
        if (!SAFE_CID_RE.test(entryCid) || !rec || typeof rec !== 'object') continue;
        if (normalizeRealPath(rec.worktreePath || '') === targetNorm) boundCidSet.add(entryCid);
      }
    }
    const cleanCallerCid = SAFE_CID_RE.test(String(cid || '').trim()) ? String(cid).trim() : '';
    if (cleanCallerCid) {
      const callerRec = convWtMap?.entries?.[cleanCallerCid];
      const callerBoundElsewhere = Boolean(
        callerRec?.worktreePath && normalizeRealPath(callerRec.worktreePath) !== targetNorm
      );
      if (!callerBoundElsewhere) boundCidSet.add(cleanCallerCid);
    }

    if (boundCidSet.size > 0 && opts.checkActiveConversations !== false) {
      const activeSet = new Set();
      for (const rawId of Array.isArray(activeConversationCids) ? activeConversationCids : []) {
        const cleanId = typeof rawId === 'string' ? rawId.trim() : '';
        if (cleanId && SAFE_CID_RE.test(cleanId)) activeSet.add(cleanId);
      }
      let diskReadFailed = false;
      let diskDegraded = false;
      try {
        const diskFn = opts.readConversationListFromDisk || readConversationListFromDisk;
        const diskRes = diskFn({
          includeSubagents: true,
          ...(opts.antigravityDir ? { antigravityDir: opts.antigravityDir } : {}),
          ...(opts.conversationsDir ? { conversationsDir: opts.conversationsDir } : {}),
        });
        if (diskRes?.degraded) diskDegraded = true;
        const convList = Array.isArray(diskRes?.conversations) ? diskRes.conversations : [];
        const parentByCid = new Map();
        for (const c of convList) {
          if (c?.id && c?.parentConversationId) parentByCid.set(c.id, c.parentConversationId);
        }
        for (const c of convList) {
          if (!c?.id || !SAFE_CID_RE.test(c.id)) continue;
          const st = String(c.status || '').trim().toUpperCase();
          const isRunning =
            st === 'RUNNING' ||
            st === 'WAITING' ||
            Boolean(c.notFullyIdle) ||
            Number(c.backgroundTaskCount || 0) > 0 ||
            Boolean(c.hasRunningSubagents) ||
            Boolean(c.hasActiveChildren) ||
            (Array.isArray(c.waitingSteps) && c.waitingSteps.length > 0) ||
            (Array.isArray(c.waitingSubagents) && c.waitingSubagents.length > 0);
          if (!isRunning) continue;
          let cur = c.id;
          const visited = new Set();
          while (cur && !visited.has(cur)) {
            visited.add(cur);
            activeSet.add(cur);
            cur = parentByCid.get(cur) || '';
          }
        }
      } catch {
        diskReadFailed = true;
      }

      const activeBoundCids = Array.from(boundCidSet).filter((bc) => activeSet.has(bc));
      if (activeBoundCids.length > 0) {
        return {
          ok: false,
          error: 'worktree_conversation_active',
          activeCids: activeBoundCids,
          detail: 'Bound conversation or subagent is still running in this worktree; wait for completion before landing.',
        };
      }
      if ((diskReadFailed || diskDegraded) && !Array.isArray(activeConversationCids) && !force) {
        return {
          ok: false,
          error: 'active_state_check_failed',
          detail: 'Unable to verify whether bound conversations are idle before landing.',
        };
      }
    }

    const targetGitCtx = await resolveCommonGitDirAsync(targetReal);
    if (hasIndexLock(gitCtx.commonDir) || hasIndexLock(targetGitCtx?.gitDir)) {
      return { ok: false, error: 'git_index_locked' };
    }
    const activeOp = hasInProgressGitOp(gitCtx.commonDir);
    if (activeOp) return { ok: false, error: 'main_repo_in_progress_op', marker: activeOp };

    await ensureNodeModulesExcludedIfNeededAsync(mainReal, targetReal);

    const [targetStatus, mainStatus] = await Promise.all([
      gitExec(targetReal, ['status', '--porcelain=v1', '-z'], { optionalLocks: false }),
      gitExec(mainReal, ['status', '--porcelain=v1', '-z'], { optionalLocks: false }),
    ]);
    if (!targetStatus.ok) return { ok: false, error: 'git_status_failed', detail: targetStatus.stderr.trim() };
    const targetDirtyCount = targetStatus.stdout.split('\0').filter(Boolean).length;
    if (targetDirtyCount > 0) return { ok: false, error: 'worktree_dirty', dirtyCount: targetDirtyCount };
    if (!mainStatus.ok) return { ok: false, error: 'main_git_status_failed', detail: mainStatus.stderr.trim() };
    const mainDirtyCount = mainStatus.stdout.split('\0').filter(Boolean).length;
    if (mainDirtyCount > 0) return { ok: false, error: 'main_worktree_dirty', dirtyCount: mainDirtyCount };

    // Pre-flight check: refuse squash BEFORE touching primary checkout if a protected-main pre-commit hook will block it
    if (cleanMode === 'squash') {
      const hasMainGuard = await detectProtectedMainPreCommitHookAsync(mainReal, gitCtx.commonDir, gitExec);
      if (hasMainGuard) {
        return {
          ok: false,
          error: 'git_commit_blocked_by_hook',
          recommendedMode: 'merge',
          detail: 'Protected-main pre-commit hook detected; refusing to mutate primary checkout for squash commit. Use merge (--no-ff) instead.',
        };
      }
    }

    const [mainHeadRes, targetHeadRes] = await Promise.all([
      gitExec(mainReal, ['rev-parse', '--verify', `refs/heads/${baseBranch}`], { optionalLocks: false }),
      gitExec(targetReal, ['rev-parse', '--verify', `refs/heads/${targetBranch}`], { optionalLocks: false }),
    ]);
    const mainHeadSha = mainHeadRes.ok ? mainHeadRes.stdout.trim() : '';
    const targetHeadSha = targetHeadRes.ok ? targetHeadRes.stdout.trim() : '';
    if (!SHA40_RE.test(mainHeadSha) || !SHA40_RE.test(targetHeadSha)) return { ok: false, error: 'invalid_head_sha' };

    const expSha = String(expectedHeadSha || '').trim();
    if (expSha && expSha.toLowerCase() !== targetHeadSha.toLowerCase()) {
      return { ok: false, error: 'head_sha_mismatch', expectedHeadSha: expSha, actualHeadSha: targetHeadSha };
    }

    const aheadRes = await gitExec(mainReal, ['rev-list', '--count', `${mainHeadSha}..${targetHeadSha}`], {
      optionalLocks: false,
    });
    const aheadCount = aheadRes.ok ? Number.parseInt(aheadRes.stdout.trim(), 10) : -1;
    if (!aheadRes.ok || !Number.isFinite(aheadCount)) {
      return { ok: false, error: 'git_rev_list_failed', detail: aheadRes.stderr.trim() };
    }
    if (aheadCount <= 0) return { ok: false, error: 'nothing_to_land' };

    const mtRes = await gitExec(mainReal, ['merge-tree', '--write-tree', mainHeadSha, targetHeadSha], {
      timeoutMs: 30_000,
      optionalLocks: false,
    });
    if (!mtRes.ok) {
      if (mtRes.code === 1) {
        return {
          ok: false,
          error: 'merge_conflict',
          conflictFiles: parseMergeTreeConflicts(mtRes.stdout, mtRes.stderr),
          detail: mtRes.stderr.trim() || mtRes.stdout.trim().slice(0, 400),
        };
      }
      if (mtRes.code === 129 || /unknown option.*write-tree|usage: git merge-tree/i.test(mtRes.stderr)) {
        return {
          ok: false,
          error: 'git_too_old',
          detail: 'Git >= 2.38 is required for non-mutating conflict verification (git merge-tree --write-tree).',
        };
      }
      return { ok: false, error: 'merge_check_failed', detail: mtRes.stderr.trim() || `git merge-tree exited ${mtRes.code}` };
    }

    const predictedTreeSha = mtRes.stdout.trim().split(/\r?\n/)[0]?.trim() || '';

    let finalMsg = String(commitMessage || '').replace(/\u0000/g, '').trim();
    if (!finalMsg) {
      if (cleanMode === 'squash') {
        const subjRes = await gitExec(targetReal, ['log', '-1', '--format=%s', targetHeadSha], { optionalLocks: false });
        const lastSubj = subjRes.ok ? subjRes.stdout.trim() : '';
        finalMsg = lastSubj
          ? `${lastSubj} (squashed from ${targetBranch})`
          : `Merge branch '${targetBranch}' into ${baseBranch} (squashed)`;
      } else {
        finalMsg = `Merge branch '${targetBranch}' into ${baseBranch}`;
      }
    }

    const rollbackMain = async () => {
      const abortRes = await gitExec(mainReal, ['merge', '--abort'], { timeoutMs: 15_000, optionalLocks: false });
      if (!abortRes.ok) {
        await gitExec(mainReal, ['reset', '--merge', mainHeadSha], { timeoutMs: 15_000, optionalLocks: false });
      }
      try {
        fs.rmSync(path.join(gitCtx.commonDir, 'SQUASH_MSG'), { force: true });
      } catch {}
    };

    if (cleanMode === 'squash') {
      const sqRes = await gitExec(mainReal, ['merge', '--squash', targetHeadSha], {
        timeoutMs: landTimeoutMs,
        maxBuffer: LAND_GIT_MAX_BUFFER,
        optionalLocks: false,
      });
      if (!sqRes.ok) {
        if (!sqRes.timedOut) await rollbackMain();
        return {
          ok: false,
          error: sqRes.timedOut ? 'git_timeout_check_index_lock' : 'merge_conflict',
          detail: sqRes.stderr.trim() || sqRes.stdout.trim().slice(0, 400),
          indexLocked: hasIndexLock(gitCtx.commonDir),
        };
      }

      const commitRes = await gitExec(mainReal, ['commit', '-m', finalMsg], {
        timeoutMs: landTimeoutMs,
        maxBuffer: LAND_GIT_MAX_BUFFER,
        optionalLocks: false,
      });
      if (!commitRes.ok) {
        if (!commitRes.timedOut) await rollbackMain();
        const combinedErr = `${commitRes.stderr}\n${commitRes.stdout}`;
        const blockedByMainGuard = /Direct commits on protected branch|pre-commit|MAGA pre-commit/i.test(combinedErr);
        return {
          ok: false,
          error: commitRes.timedOut
            ? 'git_timeout_check_index_lock'
            : blockedByMainGuard
              ? 'git_commit_blocked_by_hook'
              : 'git_commit_failed',
          ...(blockedByMainGuard ? { recommendedMode: 'merge' } : {}),
          detail: commitRes.stderr.trim() || commitRes.stdout.trim().slice(0, 400),
          indexLocked: hasIndexLock(gitCtx.commonDir),
        };
      }
    } else {
      const mergeRes = await gitExec(mainReal, ['merge', '--no-ff', '-m', finalMsg, targetHeadSha], {
        timeoutMs: landTimeoutMs,
        maxBuffer: LAND_GIT_MAX_BUFFER,
        optionalLocks: false,
      });
      if (!mergeRes.ok) {
        if (!mergeRes.timedOut) await rollbackMain();
        return {
          ok: false,
          error: mergeRes.timedOut ? 'git_timeout_check_index_lock' : 'merge_failed',
          detail: mergeRes.stderr.trim() || mergeRes.stdout.trim().slice(0, 400),
          indexLocked: hasIndexLock(gitCtx.commonDir),
        };
      }
    }

    const [landedHeadRes, firstParentRes, landedTreeRes] = await Promise.all([
      gitExec(mainReal, ['rev-parse', '--verify', 'HEAD'], { optionalLocks: false }),
      gitExec(mainReal, ['rev-parse', '--verify', 'HEAD^1'], { optionalLocks: false }),
      gitExec(mainReal, ['rev-parse', '--verify', 'HEAD^{tree}'], { optionalLocks: false }),
    ]);
    const landedSha = landedHeadRes.ok ? landedHeadRes.stdout.trim() : '';
    const firstParentSha = firstParentRes.ok ? firstParentRes.stdout.trim() : '';
    const landedTreeSha = landedTreeRes.ok ? landedTreeRes.stdout.trim() : '';
    if (!SHA40_RE.test(landedSha) || landedSha === mainHeadSha || firstParentSha !== mainHeadSha) {
      const didLand = Boolean(SHA40_RE.test(landedSha) && landedSha !== mainHeadSha);
      return {
        ok: false,
        error: 'land_postcondition_failed',
        landed: didLand,
        landedSha,
        ...(didLand ? { landedShortSha: landedSha.slice(0, 7) } : {}),
        expectedParentSha: mainHeadSha,
        actualParentSha: firstParentSha,
      };
    }

    let worktreeRemoved = false;
    let branchDeleted = false;
    const hookModifiedTree = Boolean(
      SHA40_RE.test(predictedTreeSha) && SHA40_RE.test(landedTreeSha) && predictedTreeSha !== landedTreeSha
    );
    let cleanupWarning = hookModifiedTree ? 'hook_modified_tree' : '';
    const cleanCid = SAFE_CID_RE.test(String(cid || '').trim()) ? String(cid).trim() : '';

    if (removeWorktree !== false) {
      const freshList = await listRepoWorktreesAsync(mainReal, { force: true, includeStats: false, convWtDir: authOpts.convWtDir });
      if (!freshList?.ok || freshList.gitListFailed || !Array.isArray(freshList.worktrees)) {
        cleanupWarning = cleanupWarning || 'worktree_check_failed';
      } else {
        const freshTarget = freshList.worktrees.find((w) => normalizeRealPath(w.realPath) === targetNorm) || null;
        const nowMs = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
        const foreignActiveBounds = Array.isArray(freshTarget?.boundCids)
          ? freshTarget.boundCids.filter(
              (b) =>
                b &&
                b.updatedAt > 0 &&
                nowMs - b.updatedAt <= ACTIVE_CID_TTL_MS &&
                (!cleanCid || String(b.cid || '').trim() !== cleanCid)
            )
          : [];

        if (foreignActiveBounds.length > 0) {
          cleanupWarning = 'worktree_active_in_other_conversation';
        } else {
          const rmRes = await removeRepoWorktreeAsync(mainReal, {
            worktreePath: targetReal,
            deleteBranch: false,
            forceActive: true,
            callerCid: cleanCid,
            allowUnregistered: opts.allowUnregistered === true,
            authorizedDirs: authOpts.authorizedDirs,
            nativeProjectsDir: authOpts.nativeProjectsDir,
            convWtDir: authOpts.convWtDir,
          });
          if (rmRes.ok) {
            worktreeRemoved = true;
          } else {
            cleanupWarning = rmRes.error || 'worktree_remove_failed';
            await gitExec(mainReal, ['worktree', 'prune'], { timeoutMs: 8000, optionalLocks: false });
          }
        }
      }

      if (worktreeRemoved && deleteBranch === true && !prot.has(targetBranch)) {
        let canDeleteRef = !(cleanMode === 'squash' && hookModifiedTree);
        if (canDeleteRef && cleanMode === 'merge') {
          const ancRes = await gitExec(mainReal, ['merge-base', '--is-ancestor', targetHeadSha, landedSha], {
            optionalLocks: false,
          });
          canDeleteRef = ancRes.ok;
        }
        if (canDeleteRef) {
          const refDelRes = await gitExec(mainReal, ['update-ref', '-d', `refs/heads/${targetBranch}`, targetHeadSha], {
            optionalLocks: false,
          });
          if (refDelRes.ok) branchDeleted = true;
          else cleanupWarning = cleanupWarning || 'branch_ref_moved_during_land';
        }
      }
    }

    let pushed = false;
    let pushError = '';
    if (pushOrigin === true) {
      const pushRes = await gitExec(mainReal, ['push', 'origin', baseBranch], {
        timeoutMs: landTimeoutMs,
        optionalLocks: false,
      });
      if (pushRes.ok) {
        pushed = true;
      } else {
        pushError = (pushRes.stderr || pushRes.stdout || '').trim().slice(0, 400) || 'git_push_failed';
      }
    }

    invalidateWorktreeListCache(mainReal);
    invalidateOverviewGitCache(mainReal);
    invalidateOverviewGitCache(targetReal);

    return {
      ok: true,
      mode: cleanMode,
      repoRoot: mainReal,
      worktreePath: targetReal,
      branch: targetBranch,
      baseBranch,
      previousMainSha: mainHeadSha,
      mergedSha: targetHeadSha,
      landedSha,
      landedShortSha: landedSha.slice(0, 7),
      worktreeRemoved,
      branchDeleted,
      pushed,
      ...(pushError ? { pushError } : {}),
      ...(cleanupWarning ? { cleanupWarning } : {}),
      indexLocked: hasIndexLock(gitCtx.commonDir),
    };
  }, { staleMs: lockStaleMs });
}
