#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { isDirectEntryExecution } from '../../core/daemon/env.mjs';
import {
  encodeUtf16LeWithBom, getCurrentWinUserId, stableWinNodePath, xmlEscape,
} from '../../core/daemon/win-service.mjs';
import { readJsonFile, writeJsonAtomic } from '../../core/shared/fs-atomic.mjs';
import { parseGitHubRepoSlug, postGitHubCommitStatus } from '../../studio/smoke-live.mjs';

const DEFAULTS = {
  repoUrl: '', remote: 'origin', repoSlug: '', intervalMinutes: 3, deferGpuComputeMiB: 2048,
  allowDevBranch: true, allowReleaseBranches: true, testTimeoutMs: 600000, settleAttempts: 6, settleIntervalMs: 3000,
};
const STALE_MS = 45 * 60 * 1000;
const MAIN = 'refs/heads/main';
const DEV = 'refs/heads/dev';
const RELEASES = 'refs/heads/release/*';

export function resolveBaseDir({
  baseDir, env = process.env, platform = process.platform, homeDir = os.homedir(),
} = {}) {
  if (baseDir || env.AGY_WIN_AUTO_SMOKE_DIR) return baseDir || env.AGY_WIN_AUTO_SMOKE_DIR;
  if (platform === 'win32') {
    return path.join(env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local'), 'agy-studio-auto-smoke');
  }
  return path.join(homeDir, '.agy-studio-auto-smoke');
}

export function buildAutoSmokeTaskXml({
  nodePath, scriptPath, baseDir, userId = '', intervalMinutes = 3,
  conhostPath = '%SystemRoot%\\System32\\conhost.exe',
}) {
  const minutes = Math.trunc(Number(intervalMinutes));
  const interval = Number.isFinite(minutes) ? Math.min(60, Math.max(1, minutes)) : 3;
  const user = userId ? `\n      <UserId>${xmlEscape(userId)}</UserId>` : '';
  const args = `--headless "${nodePath}" "${scriptPath}" tick --base-dir "${baseDir}"`;
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers>
    <LogonTrigger>${user}
      <Enabled>true</Enabled>
    </LogonTrigger>
    <TimeTrigger>
      <Repetition>
        <Interval>PT${interval}M</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
      <StartBoundary>2025-01-01T00:00:00</StartBoundary>
      <Enabled>true</Enabled>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">${user}
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <Enabled>true</Enabled>
    <Hidden>true</Hidden>
    <ExecutionTimeLimit>PT30M</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xmlEscape(conhostPath)}</Command>
      <Arguments>${xmlEscape(args)}</Arguments>
      <WorkingDirectory>${xmlEscape(baseDir)}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;
}

// Task files use UTF-16LE. The CLI leaves encoding to the PowerShell installer.
export function buildAutoSmokeTaskBytes(options) {
  return encodeUtf16LeWithBom(buildAutoSmokeTaskXml(options));
}

export function parseLsRemoteHeads(stdout) {
  const heads = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{40})\s+(refs\/heads\/(main|dev|release\/\S+))$/.exec(line);
    if (!match || /[~^:?*\[\\\x00-\x1f\x7f]|\/\/|\/\.|\.\.|@\{|[/.]$|\.lock(\/|$)/.test(match[3])) continue;
    heads.push({ ref: match[2], branch: match[3], sha: match[1].toLowerCase() });
  }
  return heads;
}

export function selectCandidateTarget({
  heads, state = {}, isAncestorFn, forceSha = '', allowDevBranch = true, allowReleaseBranches = true,
}) {
  const main = heads.find(h => h.branch === 'main');
  const dev = allowDevBranch ? heads.find(h => h.branch === 'dev') : null;
  const releases = allowReleaseBranches ? heads.filter(h => h.branch.startsWith('release/')) : [];
  releases.sort((a, b) => a.branch < b.branch ? -1 : a.branch > b.branch ? 1 : 0);
  const targets = [...releases, ...(dev ? [dev] : []), ...(main ? [main] : [])];
  if (forceSha) return targets.find(h => h.sha === forceSha.toLowerCase()) || null;
  if (state.lastVerifiedSha && targets.every(h => h.sha === state.lastVerifiedSha)) return null;

  for (const head of targets) {
    const { sha } = head;
    if (['verified', 'failed'].includes(state.shas?.[sha]?.phase)) continue;
    if (main && head !== main && (sha === main.sha || isAncestorFn(sha, main.sha))) continue;
    const last = state.lastDeployedSha;
    if (last && sha !== last && isAncestorFn(sha, last)) continue;
    return head;
  }
  return null;
}

export function parseNvidiaComputeVramMiB(stdout) {
  let total = 0;
  for (const row of String(stdout || '').split(/\r?\n/)) {
    const match = /^\s*\d+\s*,.*,\s*(\d+(?:\.\d+)?)\s*$/.exec(row);
    if (match) total += Number(match[1]);
  }
  return total;
}

function lockStatus(file, fsImpl, now) {
  const stat = fsImpl.statSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  const owner = readJsonFile(file, {}, fsImpl);
  const started = typeof owner?.startedAt === 'string' ? Date.parse(owner.startedAt) : owner?.startedAt;
  let stale = now - (Number.isFinite(started) ? started : stat.mtimeMs) > STALE_MS;
  if (!stale && Number.isInteger(owner?.pid) && owner.pid > 0) {
    try { process.kill(owner.pid, 0); } catch (err) { stale = err.code === 'ESRCH'; }
  }
  return { ...owner, stale };
}

function acquireLock(file, fsImpl, startedAt, sha) {
  const owner = { pid: process.pid, startedAt, sha };
  const create = () => fsImpl.writeFileSync(file, JSON.stringify(owner), { flag: 'wx' });
  try {
    create();
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    if (!lockStatus(file, fsImpl, startedAt)?.stale) return null;
    // Serialize eviction so two contenders cannot both replace the same stale owner.
    const guard = `${file}.evict`;
    try {
      fsImpl.writeFileSync(guard, JSON.stringify(owner), { flag: 'wx' });
    } catch (busy) {
      if (busy.code !== 'EEXIST') throw busy;
      if (lockStatus(guard, fsImpl, startedAt)?.stale) fsImpl.rmSync(guard, { force: true });
      return null;
    }
    try {
      if (!lockStatus(file, fsImpl, startedAt)?.stale) return null;
      fsImpl.rmSync(file, { force: true });
      create();
    } catch (retry) {
      if (retry.code === 'EEXIST') return null;
      throw retry;
    } finally {
      fsImpl.rmSync(guard, { force: true });
    }
  }
  return {
    setTarget(target) {
      owner.sha = target;
      writeJsonAtomic(file, owner, { fsImpl });
    },
    release() {
      const current = readJsonFile(file, null, fsImpl);
      if (current?.pid === owner.pid && current.startedAt === startedAt) fsImpl.rmSync(file, { force: true });
    },
  };
}

function loadSettings(baseDir, fsImpl) {
  const read = (name) => {
    const file = path.join(baseDir, name);
    if (!fsImpl.existsSync(file)) return {};
    const data = readJsonFile(file, null, fsImpl, true);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`Invalid ${name}`);
    return data;
  };
  const config = { ...DEFAULTS, ...read('config.json') };
  config.repoSlug ||= parseGitHubRepoSlug(config.repoUrl)?.slug || '';
  const state = {
    schema: 1, lastDeployedSha: '', lastVerifiedSha: '', npmLockSha256: '', shas: {}, ...read('state.json'),
  };
  return { config, state };
}

function createLogger(baseDir, fsImpl, now) {
  const file = path.join(baseDir, 'auto-smoke.log');
  return message => {
    if (fsImpl.statSync(file, { throwIfNoEntry: false })?.size > 2 * 1024 * 1024) {
      fsImpl.renameSync(file, `${file}.1`);
    }
    fsImpl.appendFileSync(file, `${new Date(now()).toISOString()} ${String(message).slice(0, 2048)}\n`);
  };
}

function createRunner({ execFile, env, repoDir, platform, config }) {
  const childEnv = { ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GH_PROMPT_DISABLED: '1' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete childEnv[key];
  function run(command, args, { cwd = repoDir, timeout = config.testTimeoutMs } = {}) {
    return String(execFile(command, args, {
      cwd, timeout, env: childEnv, encoding: 'utf8', windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024,
    }) ?? '').trim();
  }
  function npm(args) {
    return platform === 'win32' ? run('cmd.exe', ['/d', '/s', '/c', 'npm', ...args]) : run('npm', args);
  }
  function nodeJson(args) {
    let output;
    try {
      output = run(process.execPath, args, { timeout: 60000 });
    } catch (err) {
      // Both doctor and smoke-live emit diagnostic JSON and exit 1 on a failed check.
      if (!err.stdout || err.signal || err.code === 'ETIMEDOUT') throw err;
      output = String(err.stdout);
    }
    const report = JSON.parse(output);
    if (!report || typeof report !== 'object' || Array.isArray(report)) throw new Error('Invalid JSON report');
    return report;
  }
  return { run, npm, nodeJson };
}

function createCheckout({ baseDir, repoDir, config, heads, fsImpl, run }) {
  const { remote, repoUrl } = config;
  let fetched = false;
  function inspect() {
    const dir = fsImpl.lstatSync(repoDir, { throwIfNoEntry: false });
    const git = fsImpl.lstatSync(path.join(repoDir, '.git'), { throwIfNoEntry: false });
    if ((dir && !dir.isDirectory()) || (git && !git.isDirectory())) {
      throw new Error('Expected a standalone clone in repo/');
    }
    return Boolean(git);
  }
  function fetchHeads() {
    if (fetched) return;
    if (!inspect()) {
      const origin = remote === 'origin' ? [] : ['--origin', remote];
      run('git', ['clone', '--no-checkout', ...origin, repoUrl, repoDir], { cwd: baseDir });
      if (!inspect()) throw new Error('Missing standalone clone after git clone');
    } else if (run('git', ['remote', 'get-url', remote]) !== repoUrl) {
      throw new Error('Smoke clone remote does not match config.repoUrl');
    }
    const main = heads.some(h => h.ref === MAIN) ? [`${MAIN}:refs/remotes/${remote}/main`] : [];
    const dev = heads.some(h => h.ref === DEV) ? [`${DEV}:refs/remotes/${remote}/dev`] : [];
    run('git', ['fetch', '--prune', remote, ...main, ...dev, `+${RELEASES}:refs/remotes/${remote}/release/*`]);
    fetched = true;
  }
  function isAncestorFn(sha, tip) {
    // ls-remote advertises IDs only. Fetch lazily so idle ticks never touch the clone.
    fetchHeads();
    try {
      run('git', ['merge-base', '--is-ancestor', sha, tip]);
      return true;
    } catch (err) {
      if (err.status === 1) return false;
      throw err;
    }
  }
  function checkout(sha) {
    fetchHeads();
    run('git', ['checkout', '--detach', '--force', sha]);
    run('git', ['clean', '-fd']);
    if (run('git', ['rev-parse', 'HEAD']) !== sha || run('git', ['status', '--porcelain'])) {
      throw new Error('Wrong HEAD or dirty smoke checkout');
    }
  }
  return { isAncestorFn, checkout, inspect };
}

function gpuMemory(run, baseDir) {
  try {
    return parseNvidiaComputeVramMiB(run('nvidia-smi', [
      '--query-compute-apps=pid,process_name,used_memory', '--format=csv,noheader,nounits',
    ], { cwd: baseDir, timeout: 10000 }));
  } catch {
    return 0;
  }
}

function runTestGate({ fsImpl, repoDir, state, save, run, npm, log }) {
  const runner = 'scripts/ci/test-runner.mjs';
  const stages = [
    ['npm_ci', () => {
      const lock = fsImpl.readFileSync(path.join(repoDir, 'package-lock.json'));
      const digest = createHash('sha256').update(lock).digest('hex');
      if (state.npmLockSha256 === digest && fsImpl.existsSync(path.join(repoDir, 'node_modules'))) return;
      npm(['ci', '--no-audit', '--no-fund']);
      state.npmLockSha256 = digest;
      save();
    }],
    ['build', () => npm(['run', 'build'])],
    ['invariants', () => run(process.execPath, [runner, '--tier', 'invariants'])],
    ['all', () => run(process.execPath, [
      '--import', './test/hermetic-preload.mjs', runner, '--tier', 'all', '--skip-build',
    ])],
    ['smoke', () => run(process.execPath, ['scripts/ci/smoke-prebuilt.mjs'])],
  ];
  for (const [stage, execute] of stages) {
    try { execute(); } catch (err) {
      log(`${stage} failed: ${String(err.stderr || err.stdout || err.message).slice(-1800)}`);
      return stage;
    }
  }
  return null;
}

async function settleAndReport({ sha, config, nodeJson, sleepFn, record, state, post, log }) {
  function probe(final) {
    const flags = final ? ['--report-failure', '--require-report'] : ['--no-report'];
    if (config.remote !== 'origin') flags.push('--remote', config.remote);
    try {
      return nodeJson(['studio/smoke-live.mjs', '--sha', sha, ...flags]);
    } catch (err) {
      log(`smoke-live failed: ${err.message}`);
      return { ok: false, failures: ['smoke_live_command_failed'] };
    }
  }
  let report;
  for (let attempt = 0; attempt < config.settleAttempts; attempt++) {
    if (attempt) await sleepFn(config.settleIntervalMs);
    report = probe(false);
    if (report.ok === true) break;
  }
  const doctor = report.doctorSummary;
  if (report.ok !== true && ['offline', 'needs_restart'].includes(doctor?.cdpStatus) &&
      doctor.daemonAlignedWithDeploy === true && String(doctor.deployedSha || '').toLowerCase() === sha) {
    post('pending', 'Win32 tests & live deploy ok; waiting for Antigravity Desktop CDP');
    record('deployed_awaiting_cdp');
    return { ok: true, action: 'deployed_awaiting_cdp', sha };
  }

  const final = probe(true);
  if (report.ok === true && final.ok === true && final.reported === true) {
    state.lastVerifiedSha = sha;
    record('verified');
    return { ok: true, action: 'verified', sha };
  }
  const failed = report.ok === true ? final : report;
  const failures = failed.failures?.length ? failed.failures : ['github_status_not_reported'];
  if (final.reported !== true) post('failure', `Win32 live smoke failed: ${failures.join(', ')}`);
  record('failed', { failures });
  return { ok: false, action: 'smoke_failed', sha, failures };
}

async function executeTick(context) {
  const { baseDir, repoDir, fsImpl, now, log, forceSha, dryRun } = context;
  const { config, state } = loadSettings(baseDir, fsImpl);
  const { repoUrl, remote } = config;
  if (typeof repoUrl !== 'string' || !repoUrl.trim() || /^[-\s]|[\r\n\0]|^[\w-]+::/.test(repoUrl)) {
    throw new Error('Invalid config.repoUrl');
  }
  if (!/^[\w][\w.-]*$/.test(remote)) throw new Error('Invalid config.remote');
  for (const field of ['testTimeoutMs', 'settleAttempts', 'settleIntervalMs', 'deferGpuComputeMiB']) {
    const min = field === 'testTimeoutMs' || field === 'settleAttempts' ? 1 : 0;
    if (!Number.isSafeInteger(config[field]) || config[field] < min) throw new Error(`Invalid config.${field}`);
  }
  const { run, nodeJson, npm } = createRunner({ ...context, config });
  const refs = run('git', ['ls-remote', repoUrl, MAIN, DEV, RELEASES], { cwd: baseDir, timeout: 60000 });
  const heads = parseLsRemoteHeads(refs);
  const repo = createCheckout({ baseDir, repoDir, config, heads, fsImpl, run });
  const target = selectCandidateTarget({
    heads, state, forceSha,
    allowDevBranch: config.allowDevBranch !== false,
    allowReleaseBranches: config.allowReleaseBranches,
    isAncestorFn: repo.isAncestorFn,
  });
  if (!target) return { ok: true, action: 'idle' };
  const { sha } = target;
  if (dryRun) return { ok: true, action: 'dry_run', sha };
  context.lock.setTarget(sha);

  function save() {
    writeJsonAtomic(path.join(baseDir, 'state.json'), state, { fsImpl, platform: context.platform });
  }
  function record(phase, details = {}) {
    const entry = { phase, branch: target.branch, updatedAt: now(), ...details };
    delete state.shas[sha];
    const recent = [[sha, entry], ...Object.entries(state.shas)];
    recent.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
    state.shas = Object.fromEntries(recent.slice(0, 40));
    save();
  }
  function post(status, description) {
    try {
      postGitHubCommitStatus({
        slug: config.repoSlug, sha, context: 'smoke/win32', state: status, description,
        execFile: (cmd, args, opts) => run(cmd, args, { ...opts, cwd: baseDir }),
      });
    } catch (err) {
      log(`GitHub status ${status} for ${sha} failed: ${err.stderr || err.message}`);
    }
  }
  const phase = state.shas[sha]?.phase;
  const settle = () => settleAndReport({ ...context, config, state, sha, nodeJson, post, record });
  if (phase === 'deployed_awaiting_cdp' && repo.inspect()) {
    if (nodeJson(['studio/cli.mjs', 'doctor']).cdpStatus !== 'ready') {
      return { ok: true, action: 'awaiting_cdp', sha };
    }
    return settle();
  }

  if (config.deferGpuComputeMiB > 0) {
    const vramMiB = gpuMemory(run, baseDir);
    if (vramMiB >= config.deferGpuComputeMiB) {
      if (phase !== 'deferred_gpu') post('pending', `Win32 auto-smoke deferred: ${vramMiB} MiB GPU compute active`);
      record('deferred_gpu', { vramMiB });
      return { ok: true, action: 'deferred_gpu', sha, vramMiB };
    }
  }

  repo.checkout(sha);
  post('pending', 'Win32 auto-smoke running tests & deploy');
  const stage = runTestGate({ fsImpl, repoDir, state, save, run, npm, log });
  if (stage) {
    post('failure', `Win32 auto-smoke failed at ${stage}`);
    record('failed', { stage });
    return { ok: false, action: 'test_failed', sha, stage };
  }
  try {
    run(process.execPath, ['studio/cli.mjs', 'install', '--no-shortcut']);
  } catch (err) {
    log(`install failed: ${err.stderr || err.message}`);
    post('failure', 'Win32 live deploy failed at install');
    record('failed', { stage: 'install' });
    return { ok: false, action: 'deploy_failed', sha, stage: 'install' };
  }
  state.lastDeployedSha = sha;
  record('deployed');
  return settle();
}

export async function runTick(opts = {}) {
  const {
    platform = process.platform, env = process.env, fsImpl = fs, sleepFn = sleep,
    execFile = opts.execFileSync ?? execFileSync, forceSha = '', dryRun = false,
  } = opts;
  const baseDir = path.resolve(resolveBaseDir(opts));
  const repoDir = path.join(baseDir, 'repo');
  const now = typeof opts.now === 'function' ? opts.now : () => opts.now ?? Date.now();
  fsImpl.mkdirSync(baseDir, { recursive: true });
  const lock = acquireLock(path.join(baseDir, 'run.lock'), fsImpl, now(), forceSha);
  if (!lock) return { ok: true, action: 'lock_busy' };
  const log = createLogger(baseDir, fsImpl, now);
  try {
    const result = await executeTick({
      baseDir, repoDir, platform, env, fsImpl, now, sleepFn, execFile, forceSha, dryRun, log, lock,
    });
    log(JSON.stringify(result));
    return result;
  } catch (err) {
    log(`tick failed: ${err.message}`);
    throw err;
  } finally {
    lock.release();
  }
}

async function main([command, ...args]) {
  const str = { type: 'string' };
  const { values } = parseArgs({
    args, options: {
      'base-dir': str, sha: str, 'dry-run': { type: 'boolean' },
      'node-path': str, 'script-path': str, interval: str, 'user-id': str, 'out-xml': str,
    },
  });
  const baseDir = resolveBaseDir({ baseDir: values['base-dir'] });
  if (command === 'print-task-xml') {
    const taskOpts = {
      baseDir, nodePath: values['node-path'] || stableWinNodePath(),
      scriptPath: values['script-path'] || fileURLToPath(import.meta.url),
      intervalMinutes: values.interval, userId: values['user-id'] ?? getCurrentWinUserId(),
    };
    if (values['out-xml']) {
      fs.mkdirSync(path.dirname(path.resolve(values['out-xml'])), { recursive: true });
      fs.writeFileSync(values['out-xml'], buildAutoSmokeTaskBytes(taskOpts));
    } else {
      process.stdout.write(buildAutoSmokeTaskXml(taskOpts));
    }
    return;
  }
  if (command === 'status') {
    const lock = lockStatus(path.join(baseDir, 'run.lock'), fs, Date.now());
    console.log(JSON.stringify({ baseDir, ...loadSettings(baseDir, fs), lock }, null, 2));
    return;
  }
  if (command !== 'tick') throw new Error('Expected tick, status or print-task-xml');
  const result = await runTick({ baseDir, forceSha: values.sha, dryRun: values['dry-run'] });
  console.log(JSON.stringify(result));
  if (!result.ok) process.exitCode = 1;
}

if (isDirectEntryExecution(import.meta.url)) {
  try { await main(process.argv.slice(2)); } catch (err) {
    console.error('[win-auto-smoke]', err.message);
    process.exitCode = 1;
  }
}
