import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual, stripVTControlCharacters } from 'node:util';
import { killProcessTree } from '../../core/shared/codex-process.mjs';
import { execGitAsyncWithRaw } from '../../core/shared/git-paths.mjs';
import { redactSensitiveText } from '../../core/shared/redact.mjs';
import { scanInboxGitLayerAsync } from './inbox-git-scan.mjs';
import { auditTestDiffAntiCheat } from './test-anticheat.mjs';

export function normalizeMissionPath(value) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) return '';
  const rel = value.replaceAll('\\', '/');
  if (rel.startsWith('/') || rel.split('/').includes('..')) return '';
  const normalized = path.posix.normalize(rel);
  if (/^[a-z]:/i.test(normalized)) return '';
  return normalized === './' ? '.' : normalized;
}

export function isMissionPathAllowed(relPath, ownedFiles = []) {
  const rel = normalizeMissionPath(relPath);
  if (!rel || /(?:^|\/)(?:\.git|\.githooks|\.agents)(?:\/|$)/i.test(rel) ||
      /(?:^|\/)(?:AGENTS|GEMINI)\.md\/?$/i.test(rel)) return false;
  return ownedFiles.some((entry) => {
    const bound = normalizeMissionPath(entry);
    return bound === '.' || rel === bound || (bound.endsWith('/') && rel.startsWith(bound));
  });
}

function hashFile(root, rel, fsImpl) {
  let file = root;
  let stat;
  // Never read through a symlink, including a directory replaced by a link.
  for (const part of rel.split('/')) {
    file = path.join(file, part);
    try {
      stat = fsImpl.lstatSync(file);
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return 'MISSING';
      throw err;
    }
    if (stat.isSymbolicLink()) return 'SYMLINK';
  }
  if (!stat.isFile()) throw new Error('invalid_contract_file');
  return createHash('sha256').update(fsImpl.readFileSync(file)).digest('hex');
}

export function snapshotContractFileHashes(worktreeRoot, relPaths = [], { fsImpl = fs } = {}) {
  const root = path.resolve(worktreeRoot);
  return Object.fromEntries(relPaths.map((entry) => {
    const rel = normalizeMissionPath(entry);
    if (!rel || rel === '.' || rel.endsWith('/')) throw new Error('invalid_contract_path');
    return [rel, hashFile(root, rel, fsImpl)];
  }));
}

export function verifyPinnedFileHashes(worktreeRoot, pinnedHashes = {}, { fsImpl = fs } = {}) {
  const tamperedFiles = Object.keys(pinnedHashes).filter((entry) => {
    try {
      const hashes = snapshotContractFileHashes(worktreeRoot, [entry], { fsImpl });
      return hashes[normalizeMissionPath(entry)] !== pinnedHashes[entry];
    } catch {
      return true;
    }
  });
  return { ok: tamperedFiles.length === 0, tamperedFiles };
}

export function computeFailureSignature(rawOutput = '', exitCode = 1) {
  const lines = stripVTControlCharacters(String(rawOutput || '')).split(/\r?\n/)
    .map((line) => line
      .replace(/(?:\d{4}-\d\d-\d\d[T ])?\d\d:\d\d:\d\d(?:[.,]\d+)?(?:Z|[+-]\d\d:?\d\d)?/gi, '')
      .replace(/\b(?:pid\s*[:=#]?\s*|node:)\d+\b/gi, '')
      .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|sec(?:onds?)?|minutes?|min|µs|ns)\b/gi, '')
      .replace(/\[\s*\]|\(\s*\)/g, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const first = lines.find((line) => /(?:\bnot ok\b|error\b|\bfail(?:ed|ure|ing|s)?\b|✖|×)/i.test(line)) || lines[0];
  return first ? 'sig_' + createHash('sha1').update(first).digest('hex').slice(0, 12) : 'exit_' + exitCode;
}

const MISSION_GIT_MAX_BUFFER = 32 * 1024 * 1024;

function git(contract, args) {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-C', contract.worktreePath, '-c', 'core.quotePath=false', ...args],
      {
        timeout: 15_000,
        maxBuffer: MISSION_GIT_MAX_BUFFER,
        encoding: 'utf8',
        windowsHide: true,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      },
      (err, stdout) => {
        if (err) reject(new Error('git_inspection_failed'));
        else resolve(String(stdout || ''));
      }
    );
  });
}

async function changedFiles(contract) {
  // With rename detection disabled both the removal and the addition are checked.
  const [status, committed] = await Promise.all([
    git(contract, ['status', '--porcelain', '-z', '--untracked-files=all', '--no-renames']),
    git(contract, ['diff', '--name-only', '-z', '--no-renames', contract.baseSha + '..HEAD', '--']),
  ]);
  const dirty = status.split('\0').filter(Boolean).map((row) => row.slice(3));
  return [...new Set([...dirty, ...committed.split('\0').filter(Boolean)])];
}

async function auditChanges(contract) {
  const diff = await git(contract, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', contract.baseSha, '--']);
  return auditTestDiffAntiCheat(diff, {
    readOnlyTestPaths: contract.readOnlyTestPaths,
    ownedFiles: contract.ownedFiles,
    strictAssertionCount: true,
  });
}

async function scanSiblings(contract, opts) {
  const scan = await scanInboxGitLayerAsync({
    ...opts,
    authorizedDirs: [contract.repoRoot || contract.worktreePath],
    force: true,
    minForceIntervalMs: 0,
  });
  const collisions = scan.collisions.filter((item) =>
    item.worktreePath === contract.worktreePath || item.branch === contract.branch ||
    item.collisionBranches?.includes(contract.branch));
  return { ...scan, collisions };
}

export function testCounts(output) {
  let passCount = 0;
  let failCount = 0;
  for (const line of String(output || '').split(/\r?\n/)) {
    let m;
    if ((m = line.match(/^\s*(?:[ℹ#]|diag)?\s*pass\s+(\d+)\s*$/i))) {
      passCount += Number(m[1]);
    } else if ((m = line.match(/^\s*(?:[ℹ#]|diag)?\s*fail\s+(\d+)\s*$/i))) {
      failCount += Number(m[1]);
    } else if ((m = line.match(/^\s*Tests:?\s+(.+)$/))) {
      const p = m[1].match(/\b(\d+)\s+passed\b/i);
      const f = m[1].match(/\b(\d+)\s+failed\b/i);
      if (p) passCount += Number(p[1]);
      if (f) failCount += Number(f[1]);
    } else if ((m = line.match(/^\s*(\d+)\s+passing\b/i))) {
      passCount += Number(m[1]);
    } else if ((m = line.match(/^\s*(\d+)\s+failing\b/i))) {
      failCount += Number(m[1]);
    } else if (/^\s*=+.*\b\d+\s+(?:passed|failed|errors?)\b.*?=+\s*$/i.test(line)) {
      for (const pm of line.matchAll(/\b(\d+)\s+passed\b/gi)) passCount += Number(pm[1]);
      for (const fm of line.matchAll(/\b(\d+)\s+(?:failed|errors?)\b/gi)) failCount += Number(fm[1]);
    } else if ((m = line.match(/^\s*test result:\s+(?:ok|FAILED)\.\s+(\d+)\s+passed;\s+(\d+)\s+failed;/i))) {
      passCount += Number(m[1]);
      failCount += Number(m[2]);
    }
  }
  return { passCount, failCount };
}

function runVerifySubprocess(contract) {
  return new Promise((resolve) => {
    const childEnv = { ...process.env };
    delete childEnv.NODE_TEST_CONTEXT;
    delete childEnv.NODE_TEST_IPC;
    const child = spawn(contract.verifyCommand, {
      cwd: contract.worktreePath,
      env: childEnv,
      shell: true,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let timedOut = false;
    const collect = (chunk) => { output = (output + chunk).slice(-128 * 1024); };
    child.stdout.setEncoding('utf8').on('data', collect);
    child.stderr.setEncoding('utf8').on('data', collect);
    const finish = (exitCode) => {
      clearTimeout(timer);
      const outputPreview = stripVTControlCharacters(output);
      resolve({ exitCode: exitCode ?? 1, timedOut, outputPreview, ...testCounts(outputPreview) });
    };
    const timer = setTimeout(async () => {
      timedOut = true;
      await killProcessTree(child.pid, { child });
      finish(1);
    }, contract.verifyTimeoutMs || 120_000);
    child.once('error', (err) => { collect(err.message); finish(1); });
    child.once('close', (code) => { if (!timedOut) finish(code); });
  });
}

export async function inspectMissionWorktree(cwd) {
  const [root, head, ref] = await Promise.all([
    execGitAsyncWithRaw(cwd, ['rev-parse', '--show-toplevel']),
    execGitAsyncWithRaw(cwd, ['rev-parse', 'HEAD']),
    execGitAsyncWithRaw(cwd, ['symbolic-ref', '--short', '-q', 'HEAD']),
  ]);
  if (!root.ok || !head.ok || (!ref.ok && ref.errorCode !== 1)) return null;
  const branch = ref.stdout.trim();
  return {
    worktreePath: path.resolve(root.stdout.trim()), headSha: head.stdout.trim(), branch,
    isProtectedBranch: /^(?:main|master|release\/.+)$/i.test(branch),
  };
}

async function verify(contract, opts) {
  try {
    const execute = typeof opts.execVerifyCommand === 'function' ? opts.execVerifyCommand : runVerifySubprocess;
    return (await execute(contract)) ?? { exitCode: 1 };
  } catch (err) {
    return { exitCode: 1, outputPreview: err.message };
  }
}

export async function probeMissionBaseline(contract, opts = {}) {
  const repo = opts.missionRepo ?? await inspectMissionWorktree(contract.worktreePath);
  if (!repo) throw new Error('invalid_worktree');
  const run = await verify(contract, opts);
  const passCount = Number(run.passCount) || 0;
  const failCount = Number(run.failCount) || 0;
  const totalTests = passCount + failCount;
  const exitCode = run.exitCode ?? 1;
  const timedOut = Boolean(run.timedOut);
  const red = exitCode !== 0 || failCount > 0 || timedOut;
  const now = typeof opts.now === 'function' ? opts.now() : opts.now;
  return {
    probedAt: Number.isFinite(now) ? now : Date.now(),
    headSha: repo.headSha, branch: repo.branch, isProtectedBranch: repo.isProtectedBranch,
    exitCode, timedOut, passCount, failCount, totalTests,
    failureSignature: red ? run.failureSignature || computeFailureSignature(run.outputPreview, exitCode) : '',
    outputPreview: redactSensitiveText(run.outputPreview).slice(0, 400),
    tier: totalTests === 0 ? 'zero_tests' : red ? 'red' : 'already_green',
  };
}

function trip(tripReason, details = {}) {
  return { status: 'tripped', passed: false, tripReason, ...details };
}

export async function evaluateMissionDonePredicate(contract, opts = {}) {
  const root = contract.worktreePath;
  const pinned = contract.pinnedTestHashes || {};
  const checked = verifyPinnedFileHashes(root, pinned, opts);
  if (!checked.ok) return trip('pinned_test_tampered', { violations: checked.tamperedFiles });

  let files;
  try {
    files = await changedFiles(contract);
  } catch {
    return trip('git_inspection_failed');
  }
  const violations = files.filter((rel) =>
    (process.platform !== 'win32' && rel.includes('\\')) || !isMissionPathAllowed(rel, contract.ownedFiles));
  if (violations.length) return trip('out_of_scope_edit', { violations });

  let ac;
  try {
    ac = typeof opts.runAntiCheat === 'function' ? await opts.runAntiCheat(contract) : await auditChanges(contract);
  } catch {
    return trip('anticheat_unavailable');
  }
  if (!ac || ac.available === false) return trip('anticheat_unavailable');
  if (!ac.passed) return trip('anticheat_violation', { violations: ac.violations || [] });

  let scan;
  try {
    scan = typeof opts.scanCollisions === 'function' ? await opts.scanCollisions(contract) : await scanSiblings(contract, opts);
  } catch {
    return trip('collision_scan_failed');
  }
  if (!scan || scan.scanFailed || scan.ok === false) return trip('collision_scan_failed');
  if (Array.isArray(scan.collisions) && scan.collisions.length) {
    return trip('worktree_collision', { collisions: scan.collisions });
  }

  let before;
  try {
    before = snapshotContractFileHashes(root, files, opts);
  } catch {
    return trip('git_inspection_failed');
  }
  const run = await verify(contract, opts);
  try {
    const after = snapshotContractFileHashes(root, files, opts);
    if (!isDeepStrictEqual(before, after) || !verifyPinnedFileHashes(root, pinned, opts).ok ||
        !isDeepStrictEqual(new Set(files), new Set(await changedFiles(contract)))) {
      return trip('edited_during_verify');
    }
  } catch {
    return trip('edited_during_verify');
  }

  const passCount = Number(run.passCount || 0);
  const failCount = Number(run.failCount || 0);
  const outputPreview = String(run.outputPreview || '').slice(0, 400);
  if (run.exitCode === 0 && !run.timedOut && !(failCount > 0)) {
    if (files.length === 0 && (contract.baseline?.tier === 'already_green' || contract.requireEffectiveChanges === true)) {
      return {
        status: 'incomplete', passed: false, exitCode: 0, timedOut: false, passCount, failCount: 0,
        outputPreview, failureSignature: 'no_effective_changes',
      };
    }
    const baselineTotal = Number(contract.baseline?.totalTests ??
      ((contract.baseline?.passCount || 0) + (contract.baseline?.failCount || 0))) || 0;
    const requireTestCounts = Boolean(contract.baseline && typeof contract.baseline === 'object') ||
      contract.requireTestCounts === true;
    if ((requireTestCounts && passCount <= 0) ||
        (baselineTotal > 0 && (passCount <= 0 || passCount + failCount < baselineTotal))) {
      return trip('insufficient_test_count', {
        exitCode: 0, timedOut: false, passCount, failCount, baselineTotal, outputPreview,
      });
    }
    return { status: 'landable', passed: true, exitCode: 0, timedOut: false, passCount, failCount: 0, outputPreview };
  }
  return {
    status: 'incomplete', passed: false, exitCode: Number(run.exitCode || 1), timedOut: Boolean(run.timedOut),
    passCount, failCount, outputPreview,
    failureSignature: run.failureSignature || computeFailureSignature(run.outputPreview, run.exitCode || 1),
  };
}
