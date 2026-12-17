import { deepEqual, equal, ok, match, notEqual } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path, { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { makeTempDir as fixtureDir } from '../helpers/tmp.mjs';
import { git } from '../helpers/git.mjs';

const ensureDir = dir => fs.mkdirSync(dir, { recursive: true });
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
function expectFields(actual, expected) { for (const [key, value] of Object.entries(expected)) deepEqual(actual[key], value, key); }
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(TEST_DIR, '..', '..');
const workerMod = await import('../../core/daemon/services/update-worker.mjs');
const serviceMod = await import('../../core/daemon/services/update-service.mjs');
const updateViewMod = await import('../../desktop/modules/settings/update-view.mjs');
const updateEventsMod = await import('../../desktop/modules/settings/update-events.mjs');
const viewsMod = await import('../../desktop/modules/settings/views.mjs');
const { createTarGzArchive, extractTarGzArchive } = await import('../../studio/tar-gz.mjs');
function execTarCompat(bin, args, opts) {
  if (process.platform === 'win32' && bin === 'tar' && args?.[0] === '-xzf' && args?.[2] === '-C') { extractTarGzArchive(args[1], args[3]); return ''; }
  return execFileSync(bin, args, opts);
}

function makeTempDir(prefix) { return fixtureDir(prefix); }
function createFakeRepoFiles(dir, { version = '1.6.0', prebuilt = false } = {}) {
  ensureDir(join(dir, 'studio')); ensureDir(join(dir, 'user'));
  fs.writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'agy-studio', version }, null, 2) + '\n');
  fs.writeFileSync(join(dir, 'studio', 'cli.mjs'), '// cli\n');
  if (prebuilt) {
    ensureDir(join(dir, 'studio', 'prebuilt')); fs.writeFileSync(join(dir, 'studio', 'prebuilt', 'studio-entry.js'), '// prebuilt\n');
    fs.writeFileSync(join(dir, 'user', 'custom.js'), '// custom\n');
  }
}

function createBareAndClone(tmpBase, { version = '1.6.0', tag = 'v1.6.0' } = {}) {
  const bareDir = join(tmpBase, 'origin.git'), seedDir = join(tmpBase, 'seed'), cloneDir = join(tmpBase, 'clone');
  execFileSync('git', ['init', '--bare', '-b', 'main', bareDir], { stdio: 'ignore' }); execFileSync('git', ['init', '-b', 'main', seedDir], { stdio: 'ignore' });
  git(seedDir, ['config', 'user.name', 'Test']); git(seedDir, ['config', 'user.email', 'test@example.local']); git(seedDir, ['config', 'core.autocrlf', 'false']);
  createFakeRepoFiles(seedDir, { version, prebuilt: false }); fs.writeFileSync(join(seedDir, 'package-lock.json'), '{"lockfileVersion":3}\n');
  git(seedDir, ['add', '.']); git(seedDir, ['commit', '-m', `release ${tag}`]);
  if (tag) git(seedDir, ['tag', '-a', tag, '-m', tag]);
  git(seedDir, ['remote', 'add', 'origin', bareDir]); git(bareDir, ['fetch', seedDir, 'main:refs/heads/main', '--tags']);
  execFileSync('git', ['clone', '-c', 'core.autocrlf=false', bareDir, cloneDir], { stdio: 'ignore' }); git(cloneDir, ['config', 'user.name', 'Test']);
  git(cloneDir, ['config', 'user.email', 'test@example.local']); git(cloneDir, ['config', 'core.autocrlf', 'false']);
  return { bareDir, seedDir, cloneDir };
}

test('pure helpers: compareSemver, parseSha256File, isAllowedDownloadUrl, parseReleaseNotesSummary, resolveNpmInvocation', () => {
  for (const [a, b, order] of [['1.7.0', '1.6.0', 1], ['2.0.0', '1.6.0', 1], ['v1.10.0', 'v1.9.9', 1], ['1.6.0', '1.6.0', 0], ['1.7.0-rc.1', '1.7.0', -1], [
    '1.7.0-beta', '1.7.0-alpha', 1]]) equal(serviceMod.compareSemver(a, b), order);
  deepEqual(serviceMod.pickLatestStableTagFromLsRemote(['1111111111111111111111111111111111111111\trefs/tags/v1.6.0',
    '2222222222222222222222222222222222222222\trefs/tags/v1.10.0', '3333333333333333333333333333333333333333\trefs/tags/v2.0.0-rc.1',
    '4444444444444444444444444444444444444444\trefs/tags/v2.0.0', '5555555555555555555555555555555555555555\trefs/tags/v2.1.0-beta.1',
    '6666666666666666666666666666666666666666\trefs/tags/nested/v9.9.9'].join('\n')), { tag: 'v2.0.0', version: '2.0.0' });
  equal(serviceMod.pickLatestStableTagFromLsRemote('1111111111111111111111111111111111111111\trefs/tags/v2.0.0-rc.1\n' + '2222222222222222222222222222222222222222\trefs/tags/v2.1.0-alpha.1\n'),
    null);
  equal(workerMod.parseSha256File('a'.repeat(64) + '  agy-studio-v1.7.0-macos.tar.gz\n', 'agy-studio-v1.7.0-macos.tar.gz'), 'a'.repeat(64));
  equal(workerMod.parseSha256File('b'.repeat(64) + '  other.zip\n', 'agy-studio-v1.7.0-macos.tar.gz'), null);
  equal(workerMod.parseSha256File('C'.repeat(64) + '\n', 'any.zip'), 'c'.repeat(64));
  equal(workerMod.isAllowedDownloadUrl('https://github.com/LiWithDream/agy-studio/releases/download/v1.7.0/agy-studio-v1.7.0-macos.tar.gz', { initial: true }),
    true);
  equal(workerMod.isAllowedDownloadUrl('https://objects.githubusercontent.com/github-production-release-asset/123', { initial: false }), true);
  equal(workerMod.isAllowedDownloadUrl('https://github.com/evil/repo/releases/download/v1/a.tar.gz', { initial: true }), false);
  equal(workerMod.isAllowedDownloadUrl('http://github.com/LiWithDream/agy-studio/releases/download/v1/a.tar.gz', { initial: true }), false);
  equal(workerMod.isAllowedDownloadUrl('https://evil.example.com/payload.tar.gz', { initial: false }), false);
  const notes = serviceMod.parseReleaseNotesSummary('## Added\n- **Fast** update (`update-service.mjs`)\n- [Docs](https://example.com) link\n---\n1. Third item\n',
    2);
  deepEqual(notes, ['Fast update (update-service.mjs)', 'Docs link']);
  const fakeWinFs = { existsSync: (p) => /npm-cli\.js$/i.test(p) };
  const winNpm = workerMod.resolveNpmInvocation('C:\\Program Files\\nodejs\\node.exe', 'win32', fakeWinFs);
  expectFields(winNpm, { bin: 'C:\\Program Files\\nodejs\\node.exe', prefixArgs: ['C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js'],
    shell: false });
  const fakeWinFallbackFs = { existsSync: () => false };
  const winCmdMissing = workerMod.resolveNpmInvocation('C:\\Program Files\\nodejs\\node.exe', 'win32', fakeWinFallbackFs);
  expectFields(winCmdMissing, { bin: 'cmd.exe', prefixArgs: ['/d', '/c', 'npm.cmd'], shell: false });
  const fakeWinSiblingCmdFs = { existsSync: (p) => p === 'C:\\Program Files (x86)\\nodejs\\npm.cmd' };
  const winCmdSibling = workerMod.resolveNpmInvocation('C:\\Program Files (x86)\\nodejs\\node.exe', 'win32', fakeWinSiblingCmdFs);
  expectFields(winCmdSibling, { bin: 'cmd.exe', prefixArgs: ['/d', '/c', 'C:\\Program Files (x86)\\nodejs\\npm.cmd'], shell: false });
  const winCmdSpec = workerMod.formatNpmExecSpec('C:\\Program Files (x86)\\nodejs\\node.exe', ['ci', '--no-audit'], { platform: 'win32',
    fsImpl: fakeWinSiblingCmdFs });
  expectFields(winCmdSpec, { bin: 'cmd.exe', shell: false, windowsVerbatimArguments: true, args: ['/d', '/s', '/c',
    '""C:\\Program Files (x86)\\nodejs\\npm.cmd" ci --no-audit"'] });
  const fakeWinExeFs = { existsSync: (p) => p === 'C:\\Users\\alice\\AppData\\Local\\Volta\\bin\\npm.exe' };
  const winExeNpm = workerMod.resolveNpmInvocation('C:\\Users\\alice\\AppData\\Local\\Volta\\bin\\node.exe', 'win32', fakeWinExeFs);
  expectFields(winExeNpm, { bin: 'C:\\Users\\alice\\AppData\\Local\\Volta\\bin\\npm.exe', prefixArgs: [], shell: false });
  const posixNpm = workerMod.resolveNpmInvocation('/opt/homebrew/bin/node', 'darwin', fakeWinFs); equal(posixNpm.bin, '/opt/homebrew/bin/node');
  ok(posixNpm.prefixArgs[0].endsWith(join('lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')));
});

test('detectInstallState & evaluateSelfUpdateEligibility enforce prebuilt, stable, edge & safety guardrails', async () => {
  const tmp = makeTempDir('maga-upd-elig-'), stateDir = join(tmp, 'state'); ensureDir(stateDir);
  try {
    const prebuiltDir = join(tmp, 'prebuilt'); createFakeRepoFiles(prebuiltDir, { version: '1.6.0', prebuilt: true });
    const prebuiltLocal = await serviceMod.detectInstallState({ repoRoot: prebuiltDir, stateDir, platform: 'darwin', readDeployMetaFn: () => ({ present: false,
      meta: null }) });
    expectFields(prebuiltLocal, { channel: 'prebuilt', installMode: 'prebuilt' });
    deepEqual(serviceMod.evaluateSelfUpdateEligibility(prebuiltLocal), { canSelfUpdate: true, blockReason: null });
    deepEqual(serviceMod.evaluateSelfUpdateEligibility(prebuiltLocal, { assetMissing: true }), { canSelfUpdate: false, blockReason: 'missing_release_asset' });
    const gitBase = join(tmp, 'git');
    const { cloneDir } = createBareAndClone(gitBase, { version: '1.6.0', tag: 'v1.6.0' });
    const edgeLocal = await serviceMod.detectInstallState({ repoRoot: cloneDir, stateDir, platform: 'win32', readDeployMetaFn: () => ({ present: false,
      meta: null }) });
    expectFields(edgeLocal, { channel: 'edge', installMode: 'git-edge' }); equal(serviceMod.evaluateSelfUpdateEligibility(edgeLocal).canSelfUpdate, true);
    match(serviceMod.buildManualUpdateCommand(edgeLocal), /install\.ps1 -Channel edge/); fs.writeFileSync(join(cloneDir, 'local.txt'), 'unpushed\n');
    git(cloneDir, ['add', 'local.txt']); git(cloneDir, ['commit', '-m', 'local ahead']);
    const aheadLocal = await serviceMod.detectInstallState({ repoRoot: cloneDir, stateDir, platform: 'darwin', readDeployMetaFn: () => ({ present: false,
      meta: null }) });
    equal(aheadLocal.aheadCount, 1); equal(serviceMod.evaluateSelfUpdateEligibility(aheadLocal).blockReason, 'local_ahead_commits');
    git(cloneDir, ['checkout', '--detach', 'refs/tags/v1.6.0']);
    const stableLocal = await serviceMod.detectInstallState({ repoRoot: cloneDir, stateDir, platform: 'darwin', readDeployMetaFn: () => ({ present: false,
      meta: null }) });
    expectFields(stableLocal, { channel: 'stable', installMode: 'git-stable', releaseTag: 'v1.6.0' });
    equal(serviceMod.evaluateSelfUpdateEligibility(stableLocal).canSelfUpdate, true); fs.writeFileSync(join(cloneDir, 'dirty.txt'), 'dirty\n');
    const dirtyLocal = await serviceMod.detectInstallState({ repoRoot: cloneDir, stateDir, platform: 'darwin', readDeployMetaFn: () => ({ present: false,
      meta: null }) });
    equal(serviceMod.evaluateSelfUpdateEligibility(dirtyLocal).blockReason, 'dirty_worktree'); fs.rmSync(join(cloneDir, 'dirty.txt'));
    git(cloneDir, ['checkout', '-b', 'feat/custom']);
    const customLocal = await serviceMod.detectInstallState({ repoRoot: cloneDir, stateDir, platform: 'darwin', readDeployMetaFn: () => ({ present: false,
      meta: null }) });
    equal(serviceMod.evaluateSelfUpdateEligibility(customLocal).blockReason, 'non_release_branch');
    const wtDir = join(gitBase, 'linked-wt'); git(cloneDir, ['checkout', '--detach', 'refs/tags/v1.6.0']);
    git(cloneDir, ['worktree', 'add', '-b', 'feat/wt-test', wtDir]);
    const wtLocal = await serviceMod.detectInstallState({ repoRoot: wtDir, stateDir, platform: 'darwin', readDeployMetaFn: () => ({ present: false,
      meta: null }) });
    equal(wtLocal.isLinkedWorktree, true); equal(serviceMod.evaluateSelfUpdateEligibility(wtLocal).blockReason, 'linked_worktree');
    const splitLocal = await serviceMod.detectInstallState({ repoRoot: cloneDir, stateDir, platform: 'darwin', readDeployMetaFn: () => ({ present: true, meta: {
      branch: 'main', worktreePath: join(tmp, 'other-checkout'), preview: false } }) });
    equal(splitLocal.splitBrain, true); equal(serviceMod.evaluateSelfUpdateEligibility(splitLocal).blockReason, 'deploy_mismatch');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('checkStudioUpdate handles stable/prebuilt, caching, rate-limit git ls-remote fallback, and edge commit checks', async () => {
  serviceMod.clearUpdateCheckCache();
  const tmp = makeTempDir('maga-upd-check-'), stateDir = join(tmp, 'state'); ensureDir(stateDir);
  try {
    const prebuiltWin = join(tmp, 'prebuilt-win'); createFakeRepoFiles(prebuiltWin, { version: '1.6.0', prebuilt: true });
    let fetchCalls = 0;
    const okFetch = async () => {
      fetchCalls += 1;
      return { ok: true, status: 200, json: async () => ({ tag_name: 'v1.7.0', draft: false, prerelease: false,
        html_url: 'https://github.com/LiWithDream/agy-studio/releases/tag/v1.7.0', published_at: '2026-11-28T12:00:00Z',
        body: '## Added\n- Self-update support\n- Windows parity', assets: [{ name: 'agy-studio-v1.7.0-windows.zip',
        browser_download_url: 'https://github.com/LiWithDream/agy-studio/releases/download/v1.7.0/agy-studio-v1.7.0-windows.zip' }, {
        name: 'agy-studio-v1.7.0-windows.zip.sha256', browser_download_url: 'https://github.com/LiWithDream/agy-studio/releases/download/v1.7.0/agy-studio-v1.7.0-windows.zip.sha256' }] }) };
    };
    let clock = 10000;
    const first = await serviceMod.checkStudioUpdate({}, { repoRoot: prebuiltWin, stateDir, platform: 'win32', fetchImpl: okFetch, now: () => clock,
      readDeployMetaFn: () => ({ present: false, meta: null }) });
    expectFields(first, { ok: true, cached: false });
    expectFields(first.check, { updateAvailable: true, latestVersion: '1.7.0', archiveName: 'agy-studio-v1.7.0-windows.zip' });
    equal(first.eligibility.canSelfUpdate, true); equal(fetchCalls, 1); clock += 30000;
    const second = await serviceMod.checkStudioUpdate({}, { repoRoot: prebuiltWin, stateDir, platform: 'win32', fetchImpl: okFetch, now: () => clock,
      readDeployMetaFn: () => ({ present: false, meta: null }) });
    equal(second.cached, true); equal(fetchCalls, 1);
    const rateLimitFetch = async () => ({ ok: false, status: 403, headers: { get: (k) => (k === 'x-ratelimit-reset' ? '1800000000' : null) } });
    const rlPrebuilt = await serviceMod.checkStudioUpdate({ force: true }, { repoRoot: prebuiltWin, stateDir, platform: 'darwin', fetchImpl: rateLimitFetch,
      readDeployMetaFn: () => ({ present: false, meta: null }) });
    expectFields(rlPrebuilt, { ok: false, error: 'rate_limited' }); equal(rlPrebuilt.rateLimitResetAt, 1800000000 * 1000);
    const gitBase = join(tmp, 'git');
    const { bareDir, seedDir, cloneDir } = createBareAndClone(gitBase, { version: '1.6.0', tag: 'v1.6.0' });
    fs.writeFileSync(join(seedDir, 'package.json'), JSON.stringify({ name: 'agy-studio', version: '1.7.0' }) + '\n');
    git(seedDir, ['add', 'package.json']); git(seedDir, ['commit', '-m', 'bump 1.7.0']); git(seedDir, ['tag', '-a', 'v1.7.0', '-m', 'v1.7.0']);
    git(bareDir, ['fetch', seedDir, 'main:refs/heads/main', '--tags']);
    const remoteHeadSha = git(seedDir, ['rev-parse', 'HEAD']);
    const edgeCheck = await serviceMod.checkStudioUpdate({ force: true }, { repoRoot: cloneDir, stateDir, platform: 'darwin', fetchImpl: okFetch,
      readDeployMetaFn: () => ({ present: false, meta: null }) });
    equal(edgeCheck.ok, true); expectFields(edgeCheck.check, { channel: 'edge', updateAvailable: true }); equal(edgeCheck.check.targetSha, remoteHeadSha);
    equal(edgeCheck.check.latestTag, 'v1.7.0'); git(cloneDir, ['checkout', '--detach', 'refs/tags/v1.6.0']);
    const stableFallback = await serviceMod.checkStudioUpdate({ force: true }, { repoRoot: cloneDir, stateDir, platform: 'darwin', fetchImpl: rateLimitFetch,
      readDeployMetaFn: () => ({ present: false, meta: null }) });
    equal(stableFallback.ok, true); expectFields(stableFallback.check, { source: 'git-ls-remote', latestTag: 'v1.7.0', updateAvailable: true });
    for (const [ver, tag] of [['2.0.0-rc.1', 'v2.0.0-rc.1'], ['2.0.0', 'v2.0.0'], ['2.1.0-beta.1', 'v2.1.0-beta.1']]) {
      fs.writeFileSync(join(seedDir, 'package.json'), JSON.stringify({ name: 'agy-studio', version: ver }) + '\n'); git(seedDir, ['add', 'package.json']);
      git(seedDir, ['commit', '-m', `bump ${ver}`]); git(seedDir, ['tag', '-a', tag, '-m', tag]);
    }
    git(bareDir, ['fetch', seedDir, 'main:refs/heads/main', '--tags']);
    const crossMajorFallback = await serviceMod.checkStudioUpdate({ force: true }, { repoRoot: cloneDir, stateDir, platform: 'darwin', fetchImpl: rateLimitFetch,
      readDeployMetaFn: () => ({ present: false, meta: null }) });
    equal(crossMajorFallback.ok, true);
    expectFields(crossMajorFallback.check, { source: 'git-ls-remote', latestTag: 'v2.0.0', latestVersion: '2.0.0', updateAvailable: true });
  } finally { serviceMod.clearUpdateCheckCache(); fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('update-worker prebuilt flow: verifies SHA-256 over redirect, swaps atomically, blocks tampering, and rolls back on install failure', async () => {
  const tmp = makeTempDir('maga-upd-prebuilt-'), stateDir = join(tmp, 'state'), dlTmp = join(tmp, 'dl-tmp');
  const stageSrc = join(tmp, 'src-archive'), repoRoot = join(tmp, 'install-root'); ensureDir(stateDir); ensureDir(dlTmp);
  try {
    createFakeRepoFiles(repoRoot, { version: '1.6.0', prebuilt: true });
    const newTree = join(stageSrc, 'agy-studio-v1.7.0-macos'); createFakeRepoFiles(newTree, { version: '1.7.0', prebuilt: true });
    const archivePath = join(stageSrc, 'agy-studio-v1.7.0-macos.tar.gz'); createTarGzArchive(stageSrc, 'agy-studio-v1.7.0-macos', archivePath);
    const archiveBuf = fs.readFileSync(archivePath), validSha = crypto.createHash('sha256').update(archiveBuf).digest('hex');
    const archiveUrl = 'https://github.com/LiWithDream/agy-studio/releases/download/v1.7.0/agy-studio-v1.7.0-macos.tar.gz';
    const shaUrl = `${archiveUrl}.sha256`;
    const mockFetch = async (url) => {
      if (url === archiveUrl) {
        return { status: 302, ok: false, headers: { get: (k) => (k === 'location' ? 'https://objects.githubusercontent.com/asset/1.7.0.tar.gz' : null) } };
      }
      if (url === 'https://objects.githubusercontent.com/asset/1.7.0.tar.gz') { return { status: 200, ok: true, arrayBuffer: async () => archiveBuf }; }
      if (url === shaUrl) {
        return { status: 200, ok: true, arrayBuffer: async () => Buffer.from(`${validSha}  agy-studio-v1.7.0-macos.tar.gz\n`, 'utf8') };
      }
      return { status: 404, ok: false };
    };
    const recordedCalls = [];
    const execOk = (bin, args, opts) => {
      if (bin === 'tar') return execTarCompat(bin, args, opts);
      recordedCalls.push({ bin, args, env: opts?.env });
      return '{"ok":true}';
    };
    const statusFile = join(stateDir, 'update-status.json');
    const baseJob = { jobId: 'job-ok', repoRoot, stateDir, platform: 'darwin', nodeBin: process.execPath, installMode: 'prebuilt', fromVersion: '1.6.0',
      toVersion: '1.7.0', targetTag: 'v1.7.0', archiveName: 'agy-studio-v1.7.0-macos.tar.gz', archiveUrl, sha256Url: shaUrl, plistPath: join(tmp,
      'nonexistent.plist'), pidFile: join(stateDir, 'daemon.pid'), statusFile };
    const badFetch = async (url) => {
      if (url === shaUrl) {
        return { status: 200, ok: true, arrayBuffer: async () => Buffer.from(`${'0'.repeat(64)}  agy-studio-v1.7.0-macos.tar.gz\n`, 'utf8') };
      }
      return mockFetch(url);
    };
    const tamperedRes = await workerMod.runUpdateJob({ ...baseJob, jobId: 'job-badsha' }, { fetchImpl: badFetch, execFileSyncFn: execOk, tmpDir: dlTmp });
    equal(tamperedRes.phase, 'failed'); match(tamperedRes.error, /sha256_mismatch/); equal(readJson(join(repoRoot, 'package.json')).version, '1.6.0');
    equal(recordedCalls.length, 0);
    let installAttempt = 0;
    const execFailThenRollback = (bin, args, opts) => {
      if (bin === 'tar') return execTarCompat(bin, args, opts);
      if (args[1] === 'install') { installAttempt += 1; if (installAttempt === 1) throw new Error('install_boom'); }
      return '{"ok":true}';
    };
    const rollbackRes = await workerMod.runUpdateJob({ ...baseJob, jobId: 'job-rb' }, { fetchImpl: mockFetch, execFileSyncFn: execFailThenRollback,
      tmpDir: dlTmp });
    expectFields(rollbackRes, { phase: 'failed', rolledBack: true }); equal(installAttempt, 2); equal(readJson(join(repoRoot, 'package.json')).version, '1.6.0');
    const okRes = await workerMod.runUpdateJob(baseJob, { fetchImpl: mockFetch, execFileSyncFn: execOk, tmpDir: dlTmp });
    expectFields(okRes, { phase: 'succeeded', inProgress: false }); equal(readJson(join(repoRoot, 'package.json')).version, '1.7.0');
    const installCall = recordedCalls.find((c) => c.bin === process.execPath && c.args[1] === 'install'); ok(installCall);
    equal(installCall.env.MAGA_USE_PREBUILT, '1'); equal(installCall.args.some((arg) => ['--no-rules', '--with-rules'].includes(arg)), false);
    equal(fs.existsSync(join(tmp, `.agy-studio-bak-job-ok`)), false);
    const winRepo = join(tmp, 'win-install-root'); createFakeRepoFiles(winRepo, { version: '1.6.0', prebuilt: true });
    const winArchiveUrl = 'https://github.com/LiWithDream/agy-studio/releases/download/v1.7.0/agy-studio-v1.7.0-windows.zip';
    const winShaUrl = `${winArchiveUrl}.sha256`, winZipBytes = Buffer.from('PK-FAKE-ZIP-BYTES');
    const winZipSha = crypto.createHash('sha256').update(winZipBytes).digest('hex'), winCalls = [];
    const winFetch = async (url) => {
      if (url === winArchiveUrl) return { status: 200, ok: true, arrayBuffer: async () => winZipBytes };
      if (url === winShaUrl) {
        return { status: 200, ok: true, arrayBuffer: async () => Buffer.from(`${winZipSha}  agy-studio-v1.7.0-windows.zip\n`, 'utf8') };
      }
      return { status: 404, ok: false };
    };
    const winExec = (bin, args) => {
      winCalls.push({ bin, args });
      if (bin === 'tar.exe') throw new Error('bsdtar_unavailable');
      if (bin === 'powershell') {
        const m = String(args[2] || '').match(/ExtractToDirectory\('(?:''|[^'])*',\s*'((?:''|[^'])*)'\)/);
        if (m) createFakeRepoFiles(join(m[1].replace(/''/g, "'"), 'agy-studio-v1.7.0-windows'), { version: '1.7.0', prebuilt: true });
      }
      return '{"ok":true}';
    };
    const stopSig = join(stateDir, 'daemon-stop.signal');
    const winRes = await workerMod.runUpdateJob({ jobId: 'win-ok', repoRoot: winRepo, stateDir, platform: 'win32', nodeBin: process.execPath,
      installMode: 'prebuilt', fromVersion: '1.6.0', toVersion: '1.7.0', targetTag: 'v1.7.0', archiveName: 'agy-studio-v1.7.0-windows.zip',
      archiveUrl: winArchiveUrl, sha256Url: winShaUrl, taskName: 'AGYStudioDaemon', pidFile: join(stateDir, 'daemon.pid'), stopSignalFile: stopSig, statusFile }, {
      fetchImpl: winFetch, execFileSyncFn: winExec, tmpDir: dlTmp });
    equal(winRes.phase, 'succeeded'); equal(readJson(join(winRepo, 'package.json')).version, '1.7.0'); equal(fs.existsSync(stopSig), true);
    equal(winCalls.some((c) => c.bin === 'powershell'), true); equal(winCalls.some((c) => c.bin === 'schtasks' && c.args.includes('/End')), true);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('update-worker git-stable & git-edge flows: conditional npm ci, fast-forward sync, and rollback on install error', async () => {
  const tmp = makeTempDir('maga-upd-git-'), stateDir = join(tmp, 'state'); ensureDir(stateDir);
  try {
    const { bareDir, seedDir, cloneDir } = createBareAndClone(tmp, { version: '1.6.0', tag: 'v1.6.0' }); ensureDir(join(cloneDir, 'node_modules', 'esbuild'));
    fs.writeFileSync(join(seedDir, 'package.json'), JSON.stringify({ name: 'agy-studio', version: '1.7.0' }) + '\n');
    git(seedDir, ['add', 'package.json']); git(seedDir, ['commit', '-m', 'v1.7.0']); git(seedDir, ['tag', '-a', 'v1.7.0', '-m', 'v1.7.0']);
    git(bareDir, ['fetch', seedDir, 'main:refs/heads/main', '--tags']); git(cloneDir, ['checkout', '--detach', 'refs/tags/v1.6.0']);
    const prevSha = git(cloneDir, ['rev-parse', 'HEAD']), calls = [];
    const execWrapper = (bin, args, opts) => {
      if (bin === 'git') return execFileSync(bin, args, opts);
      calls.push({ bin, args });
      if (args.includes('install') && opts?.failOnInstall) throw new Error('cli_fail');
      return '{"ok":true}';
    };
    const statusFile = join(stateDir, 'update-status.json');
    const stableRes = await workerMod.runUpdateJob({ jobId: 'git-st-ok', repoRoot: cloneDir, stateDir, platform: 'darwin', nodeBin: process.execPath,
      installMode: 'git-stable', fromVersion: '1.6.0', toVersion: '1.7.0', targetTag: 'v1.7.0', statusFile }, { execFileSyncFn: execWrapper });
    equal(stableRes.phase, 'succeeded'); equal(readJson(join(cloneDir, 'package.json')).version, '1.7.0'); equal(calls.some((c) => c.args.includes('ci')), false);
    fs.writeFileSync(join(seedDir, 'package.json'), JSON.stringify({ name: 'agy-studio', version: '1.8.0' }) + '\n');
    fs.writeFileSync(join(seedDir, 'package-lock.json'), '{"lockfileVersion":3,"changed":true}\n'); git(seedDir, ['add', 'package.json', 'package-lock.json']);
    git(seedDir, ['commit', '-m', 'v1.8.0']); git(seedDir, ['tag', '-a', 'v1.8.0', '-m', 'v1.8.0']);
    git(bareDir, ['fetch', seedDir, 'main:refs/heads/main', '--tags']);
    const sha170 = git(cloneDir, ['rev-parse', 'HEAD']), failCalls = [];
    let installTries = 0;
    const execWithFail = (bin, args, opts) => {
      if (bin === 'git') return execFileSync(bin, args, opts);
      failCalls.push({ bin, args });
      if (args[1] === 'install') { installTries += 1; if (installTries === 1) throw new Error('boom_install'); }
      return '{"ok":true}';
    };
    const failRes = await workerMod.runUpdateJob({ jobId: 'git-st-fail', repoRoot: cloneDir, stateDir, platform: 'darwin', nodeBin: process.execPath,
      installMode: 'git-stable', fromVersion: '1.7.0', toVersion: '1.8.0', targetTag: 'v1.8.0', statusFile }, { execFileSyncFn: execWithFail });
    expectFields(failRes, { phase: 'failed', rolledBack: true }); equal(git(cloneDir, ['rev-parse', 'HEAD']), sha170);
    equal(failCalls.some((c) => c.args.includes('ci')), true); git(cloneDir, ['checkout', '-B', 'main', prevSha]);
    const edgeRes = await workerMod.runUpdateJob({ jobId: 'git-edge-ok', repoRoot: cloneDir, stateDir, platform: 'darwin', nodeBin: process.execPath,
      installMode: 'git-edge', fromVersion: '1.6.0', toVersion: '1.8.0', statusFile }, { execFileSyncFn: execWrapper });
    equal(edgeRes.phase, 'succeeded'); equal(readJson(join(cloneDir, 'package.json')).version, '1.8.0'); git(cloneDir, ['checkout', '--detach', prevSha]);
    const winEvents = [], winStopSig = join(stateDir, 'win-git-stop.signal');
    let winCheckoutSeen = false;
    const winGitExec = (bin, args, opts) => {
      if (bin === 'git') {
        if (args.includes('checkout') && !winCheckoutSeen) { winCheckoutSeen = true; winEvents.push(`git:${args.slice(2).join(' ')}`); }
        return execFileSync(bin, args, opts);
      }
      if (bin === 'schtasks') {
        winEvents.push(`schtasks:${args.join(' ')}`); equal(fs.existsSync(winStopSig), true); equal(winCheckoutSeen, false);
        return '';
      }
      winEvents.push(`cmd:${path.basename(bin)}:${args.join(' ')}`);
      const isCliInstall = args.some((a) => String(a).includes('cli.mjs'));
      const isNpmCmd = !isCliInstall && (args.includes('ci') || args.includes('install') || args.some((a) => /\bnpm\.cmd\b.*\b(?:ci|install)\b/i.test(String(a))));
      if (bin === 'cmd.exe') { equal(opts?.windowsVerbatimArguments, true); }
      if (isNpmCmd) { throw new Error('simulated_win_npm_ci_failure'); }
      return '{"ok":true}';
    };
    const winStableFail = await workerMod.runUpdateJob({ jobId: 'win-git-st-fail', repoRoot: cloneDir, stateDir, platform: 'win32', nodeBin: process.execPath,
      installMode: 'git-stable', fromVersion: '1.6.0', toVersion: '1.8.0', targetTag: 'v1.8.0', taskName: 'AGYStudioDaemon', pidFile: join(stateDir,
      'missing.pid'), stopSignalFile: winStopSig, statusFile }, { execFileSyncFn: winGitExec });
    expectFields(winStableFail, { phase: 'failed', rolledBack: true }); equal(git(cloneDir, ['rev-parse', 'HEAD']), prevSha);
    equal(winEvents.some((e) => e.startsWith('schtasks:/End /TN AGYStudioDaemon')), true); equal(winEvents.some((e) => e.includes('cli.mjs install')), true);
    fs.rmSync(winStopSig, { force: true }); git(cloneDir, ['checkout', '-B', 'main', prevSha]);
    let winMergeSeen = false;
    const winEdgeEvents = [];
    const winEdgeExec = (bin, args, opts) => {
      if (bin === 'git') {
        if (args.includes('merge')) { winMergeSeen = true; winEdgeEvents.push('git:merge'); }
        return execFileSync(bin, args, opts);
      }
      if (bin === 'schtasks') { winEdgeEvents.push('schtasks:/End'); equal(winMergeSeen, false); return ''; }
      winEdgeEvents.push(`cmd:${args.join(' ')}`);
      return '{"ok":true}';
    };
    const winEdgeOk = await workerMod.runUpdateJob({ jobId: 'win-git-edge-ok', repoRoot: cloneDir, stateDir, platform: 'win32', nodeBin: process.execPath,
      installMode: 'git-edge', fromVersion: '1.6.0', toVersion: '1.8.0', taskName: 'AGYStudioDaemon', pidFile: join(stateDir, 'missing.pid'),
      stopSignalFile: winStopSig, statusFile }, { execFileSyncFn: winEdgeExec });
    equal(winEdgeOk.phase, 'succeeded'); equal(fs.existsSync(winStopSig), true); equal(winEdgeEvents.includes('schtasks:/End'), true);
    equal(winEdgeEvents.indexOf('schtasks:/End') < winEdgeEvents.indexOf('git:merge'), true);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('startStudioUpdate enforces single-flight lock, defers fastIoRulesEnabled to install time, and getStudioUpdateStatus reconciles dead workers', async () => {
  serviceMod.clearUpdateCheckCache();
  const tmp = makeTempDir('maga-upd-start-'), homeDir = join(tmp, 'home'), stateDir = join(tmp, 'state');
  const tmpWorkerDir = join(tmp, 'wtmp'), repoRoot = join(tmp, 'prebuilt'); ensureDir(join(homeDir, '.gemini')); ensureDir(stateDir);
  createFakeRepoFiles(repoRoot, { version: '1.6.0', prebuilt: true }); writeJson(join(stateDir, 'studio-prefs.json'), { fastIoRulesEnabled: false });
  const fetchNew = async () => ({ ok: true, status: 200, json: async () => ({ tag_name: 'v1.7.0', draft: false, prerelease: false,
    html_url: 'https://github.com/LiWithDream/agy-studio/releases/tag/v1.7.0', body: '- Improved update flow', assets: [{ name: 'agy-studio-v1.7.0-macos.tar.gz',
    browser_download_url: 'https://github.com/LiWithDream/agy-studio/releases/download/v1.7.0/agy-studio-v1.7.0-macos.tar.gz' }, {
    name: 'agy-studio-v1.7.0-macos.tar.gz.sha256', browser_download_url: 'https://github.com/LiWithDream/agy-studio/releases/download/v1.7.0/agy-studio-v1.7.0-macos.tar.gz.sha256' }] }) });
  const spawned = [];
  const spawnMock = (bin, args, opts) => { spawned.push({ bin, args, opts }); return { pid: 999991, unref: () => {} }; };
  let alive = true;
  let clock = 100000;
  const commonOpts = { repoRoot, stateDir, home: homeDir, tmpDir: tmpWorkerDir, platform: 'darwin', nodeBin: process.execPath, fetchImpl: fetchNew,
    spawnImpl: spawnMock, isPidAliveFn: () => alive, now: () => clock, readDeployMetaFn: () => ({ present: false, meta: null }) };
  try {
    const startRes = await serviceMod.startStudioUpdate({}, commonOpts); expectFields(startRes, { ok: true, started: true }); equal(spawned.length, 1);
    equal(spawned[0].opts.detached, true); equal(fs.existsSync(spawned[0].args[0]), true);
    const jobJson = readJson(spawned[0].args[1]); equal('preserveNoRules' in jobJson, false); equal('preserveWithRules' in jobJson, false);
    equal(jobJson.toVersion, '1.7.0');
    const secondRes = await serviceMod.startStudioUpdate({}, commonOpts); expectFields(secondRes, { ok: false, error: 'update_in_progress' }); clock += 5000;
    alive = false;
    const statusRes = await serviceMod.getStudioUpdateStatus(commonOpts);
    expectFields(statusRes.status, { inProgress: false, phase: 'failed', error: 'worker_exited_unexpectedly' });
  } finally { serviceMod.clearUpdateCheckCache(); fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('Settings UI update-view & update-events: XSS escape, inline confirm flow, and cross-restart polling reconnect tolerance', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost' });
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document'); Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true });
  Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true });
  try {
    const L = (zh, en) => en;
    const state = { resetArmed: false, updateArmed: false, updateVersionInfo: { ok: true, local: { version: '1.6.0', channel: 'prebuilt', platform: 'darwin' },
      eligibility: { canSelfUpdate: true, blockReason: null }, manualCommand: 'curl -fsSL https://raw.githubusercontent.com/LiWithDream/agy-studio/main/install.sh | bash' },
      updateCheck: { ok: true, local: { version: '1.6.0', channel: 'prebuilt', platform: 'darwin' }, eligibility: { canSelfUpdate: true, blockReason: null },
      manualCommand: 'curl -fsSL https://raw.githubusercontent.com/LiWithDream/agy-studio/main/install.sh | bash', check: { channel: 'prebuilt',
      updateAvailable: true, latestVersion: '1.7.0', latestTag: 'v1.7.0', notes: ['<img src=x onerror=alert(1)> safe note'],
      releasePageUrl: 'https://github.com/LiWithDream/agy-studio/releases/tag/v1.7.0' } }, updateJob: null, updateChecking: false, updatePollTimer: 0,
      updateDisconnectCount: 0 };
    const l1Host = dom.window.document.createElement('div');
    l1Host.appendChild(viewsMod.renderL1({ customizeModelList: false, hiddenModels: [], hideThinkingProse: false, overviewUsageEnabled: true,
      motionLevel: 'full' }, { modules: { i18n: false, claudeUxHideSidebarProjects: false }, cjkFontScale: '95' }, { executors: [] }, { studioPrefs: {
      getHostPref: () => 0, getStepStreamMode: () => 'compact' }, state, L, doc: dom.window.document }));
    ok(l1Host.querySelector('[data-ms-nav="system"]'));
    const root = dom.window.document.getElementById('root');
    const rerender = () => {
      root.replaceChildren(viewsMod.renderL2System({ customizeModelList: false, hiddenModels: [], hideThinkingProse: false, overviewUsageEnabled: true,
        motionLevel: 'full' }, { state, L, doc: dom.window.document }));
    };
    rerender(); equal(root.querySelector('img'), null); equal(root.innerHTML.includes('<img src=x'), false);
    ok(root.innerHTML.includes('&lt;img src=x onerror=alert(1)&gt;')); ok(root.textContent.includes('Update to v1.7.0'));
    let pollTick = 0;
    const toasts = [];
    const mockRpc = async (action) => {
      if (action === 'studio.update.start') {
        return { ok: true, started: true, jobId: 'j1', status: { inProgress: true, phase: 'restarting', installMode: 'prebuilt', fromVersion: '1.6.0',
          toVersion: '1.7.0' } };
      }
      if (action === 'studio.update.get') {
        pollTick += 1;
        if (pollTick <= 2) return null;
        return { ok: true, local: { version: '1.7.0', channel: 'prebuilt', platform: 'darwin' }, status: { inProgress: false, phase: 'succeeded',
          installMode: 'prebuilt', fromVersion: '1.6.0', toVersion: '1.7.0' } };
      }
      return { ok: false };
    };
    const armBtn = root.querySelector('[data-ms-action="update-arm"]');
    await updateEventsMod.handleUpdateSettingsClick(armBtn, { state, renderActiveHost: rerender, flashToast: (zh, en) => toasts.push(en), callRpc: mockRpc });
    equal(state.updateArmed, true); ok(root.querySelector('[data-ms-action="update-confirm"]'));
    const confirmBtn = root.querySelector('[data-ms-action="update-confirm"]');
    await updateEventsMod.handleUpdateSettingsClick(confirmBtn, { state, renderActiveHost: rerender, flashToast: (zh, en) => toasts.push(en), callRpc: mockRpc });
    updateEventsMod.stopUpdateStatusPolling(state);
    await new Promise((resolve) => {
      updateEventsMod.startUpdateStatusPolling(state, { renderActiveHost: () => { rerender(); if (state.updateJob?.phase === 'succeeded') resolve();
      }, flashToast: (zh, en) => toasts.push(en), callRpc: mockRpc, pollIntervalMs: 15, maxDisconnectTicks: 5 });
    });
    equal(pollTick, 3); equal(state.updateVersionInfo.local.version, '1.7.0'); equal(state.updateJob.phase, 'succeeded');
    ok(root.textContent.includes('Updated to v1.7.0'));
    const updHost = dom.window.document.createElement('div'); updHost.appendChild(updateViewMod.renderUpdateCard(state, L, dom.window.document));
    ok((updHost.textContent || '').includes('AGY Studio v1.7.0'));
  } finally {
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin); else delete globalThis.window;
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc); else delete globalThis.document;
    dom.window.close();
  }
});

test('Update actions are desktop only and excluded from the user bundle', async () => {
  const { READ_METHODS } = await import('../../remote/gateway/ws-rpc-specs.mjs');
  const { isWsWriteMethod } = await import('../../remote/gateway/ws-router.mjs');
  for (const action of serviceMod.STUDIO_UPDATE_RPC_ACTIONS) { equal(READ_METHODS.has(action), false, action); equal(isWsWriteMethod(action), false, action); }
  const customJs = fs.readFileSync(join(REPO, 'user', 'custom.js'), 'utf8'); equal(customJs.includes('update-worker.mjs'), false);
  equal(customJs.includes('STUDIO_UPDATE_RPC_ACTIONS'), false);
});

test('update-worker prebuilt rename failure recovery: restarts daemon on first-rename fail and restores backup + daemon on second-rename fail', async () => {
  const tmp = makeTempDir('maga-upd-rename-fail-'), stateDir = join(tmp, 'state'), dlTmp = join(tmp, 'dl-tmp');
  const stageSrc = join(tmp, 'src-archive'); ensureDir(stateDir); ensureDir(dlTmp);
  try {
    const newTree = join(stageSrc, 'agy-studio-v1.7.1-macos'); createFakeRepoFiles(newTree, { version: '1.7.1', prebuilt: true });
    const archivePath = join(stageSrc, 'agy-studio-v1.7.1-macos.tar.gz'); createTarGzArchive(stageSrc, 'agy-studio-v1.7.1-macos', archivePath);
    const archiveBuf = fs.readFileSync(archivePath), validSha = crypto.createHash('sha256').update(archiveBuf).digest('hex');
    const archiveUrl = 'https://github.com/LiWithDream/agy-studio/releases/download/v1.7.1/agy-studio-v1.7.1-macos.tar.gz';
    const shaUrl = `${archiveUrl}.sha256`;
    const okFetch = async (url) => {
      if (url === archiveUrl) return { status: 200, ok: true, arrayBuffer: async () => archiveBuf };
      if (url === shaUrl) {
        return { status: 200, ok: true, arrayBuffer: async () => Buffer.from(`${validSha}  agy-studio-v1.7.1-macos.tar.gz\n`, 'utf8') };
      }
      return { status: 404, ok: false };
    };
    const repoA = join(tmp, 'install-a'); createFakeRepoFiles(repoA, { version: '1.7.0', prebuilt: true });
    const callsA = [];
    const execA = (bin, args, opts) => {
      if (bin === 'tar') return execTarCompat(bin, args, opts);
      callsA.push({ bin, args });
      return '{"ok":true}';
    };
    const fsFailFirst = { ...fs, renameSync(src, dst) {
      if (src === repoA) {
        const e = new Error('EBUSY: directory locked by open shell'); e.code = 'EBUSY';
        throw e;
      }
      return fs.renameSync(src, dst);
    } };
    const resA = await workerMod.runUpdateJob({ jobId: 'rename-fail-a', repoRoot: repoA, stateDir, platform: 'darwin', nodeBin: process.execPath,
      installMode: 'prebuilt', fromVersion: '1.7.0', toVersion: '1.7.1', targetTag: 'v1.7.1', archiveName: 'agy-studio-v1.7.1-macos.tar.gz', archiveUrl,
      sha256Url: shaUrl, plistPath: join(stateDir, 'fake.plist'), pidFile: join(stateDir, 'daemon.pid'), statusFile: join(stateDir, 'status-a.json') }, {
      fetchImpl: okFetch, execFileSyncFn: execA, fsImpl: fsFailFirst, tmpDir: dlTmp, sleepFn: () => {} });
    expectFields(resA, { phase: 'failed', rolledBack: true }); equal(readJson(join(repoA, 'package.json')).version, '1.7.0');
    equal(callsA.some((c) => c.args.includes('install')), true);
    const repoB = join(tmp, 'install-b'); createFakeRepoFiles(repoB, { version: '1.7.0', prebuilt: true });
    const callsB = [];
    const execB = (bin, args, opts) => {
      if (bin === 'tar') return execTarCompat(bin, args, opts);
      callsB.push({ bin, args });
      return '{"ok":true}';
    };
    const fsFailSecond = { ...fs, renameSync(src, dst) {
      if (dst === repoB && String(src).includes('.agy-studio-stage-')) {
        const e = new Error('EPERM: failed moving extracted tree into place'); e.code = 'EPERM';
        throw e;
      }
      return fs.renameSync(src, dst);
    } };
    const resB = await workerMod.runUpdateJob({ jobId: 'rename-fail-b', repoRoot: repoB, stateDir, platform: 'darwin', nodeBin: process.execPath,
      installMode: 'prebuilt', fromVersion: '1.7.0', toVersion: '1.7.1', targetTag: 'v1.7.1', archiveName: 'agy-studio-v1.7.1-macos.tar.gz', archiveUrl,
      sha256Url: shaUrl, plistPath: join(stateDir, 'fake.plist'), pidFile: join(stateDir, 'daemon.pid'), statusFile: join(stateDir, 'status-b.json') }, {
      fetchImpl: okFetch, execFileSyncFn: execB, fsImpl: fsFailSecond, tmpDir: dlTmp, sleepFn: () => {} });
    expectFields(resB, { phase: 'failed', rolledBack: true }); equal(fs.existsSync(repoB), true); equal(readJson(join(repoB, 'package.json')).version, '1.7.0');
    equal(callsB.some((c) => c.args.includes('install')), true);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('hashLockfileDeps ignores root package version bumps while detecting real dependency changes', () => {
  const tmp = makeTempDir('maga-lock-hash-');
  try {
    const lockA = join(tmp, 'lock-a.json'), lockB = join(tmp, 'lock-b.json'), lockC = join(tmp, 'lock-c.json');
    writeJson(lockA, { name: 'agy-studio', version: '1.7.0', lockfileVersion: 3, packages: { '': { name: 'agy-studio', version: '1.7.0', devDependencies: {
      esbuild: '^0.28.2' } }, 'node_modules/esbuild': { version: '0.28.2' } } });
    writeJson(lockB, { name: 'agy-studio', version: '1.7.1', lockfileVersion: 3, packages: { '': { name: 'agy-studio', version: '1.7.1', devDependencies: {
      esbuild: '^0.28.2' } }, 'node_modules/esbuild': { version: '0.28.2' } } });
    writeJson(lockC, { name: 'agy-studio', version: '1.7.1', lockfileVersion: 3, packages: { '': { name: 'agy-studio', version: '1.7.1', devDependencies: {
      esbuild: '^0.29.0' } }, 'node_modules/esbuild': { version: '0.29.0' } } });
    equal(workerMod.hashLockfileDeps(lockA), workerMod.hashLockfileDeps(lockB)); notEqual(workerMod.hashLockfileDeps(lockB), workerMod.hashLockfileDeps(lockC));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('startStudioUpdate omits rule overrides so live studio-prefs.json wins at install time', async () => {
  serviceMod.clearUpdateCheckCache();
  const tmp = makeTempDir('maga-upd-fastio-'), homeDir = join(tmp, 'home'), stateDir = join(tmp, 'state');
  const tmpWorkerDir = join(tmp, 'wtmp'), repoRoot = join(tmp, 'prebuilt'); ensureDir(join(homeDir, '.gemini')); ensureDir(stateDir);
  fs.writeFileSync(join(homeDir, '.gemini', 'AGENTS.md'), '# Personal rules only\n'); createFakeRepoFiles(repoRoot, { version: '1.6.0', prebuilt: true });
  const dlBase = 'https://github.com/LiWithDream/agy-studio/releases/download/v1.7.0';
  const fetchNew = async () => ({ ok: true, status: 200, json: async () => ({ tag_name: 'v1.7.0', draft: false, prerelease: false,
    html_url: 'https://github.com/LiWithDream/agy-studio/releases/tag/v1.7.0', body: '- Fast IO plugin preservation', assets: [{
    name: 'agy-studio-v1.7.0-macos.tar.gz', browser_download_url: `${dlBase}/agy-studio-v1.7.0-macos.tar.gz` }, { name: 'agy-studio-v1.7.0-macos.tar.gz.sha256',
    browser_download_url: `${dlBase}/agy-studio-v1.7.0-macos.tar.gz.sha256` }] }) });
  const runStart = async (nowVal, subDir, prefsObj) => {
    serviceMod.clearUpdateCheckCache(); ensureDir(subDir);
    if (prefsObj) writeJson(join(subDir, 'studio-prefs.json'), prefsObj);
    const spawned = [];
    const res = await serviceMod.startStudioUpdate({}, { repoRoot, stateDir: subDir, home: homeDir, tmpDir: tmpWorkerDir, platform: 'darwin',
      nodeBin: process.execPath, fetchImpl: fetchNew, isPidAliveFn: () => true, now: () => nowVal, readDeployMetaFn: () => ({ present: false, meta: null }),
      spawnImpl: (bin, args, opts) => (spawned.push({ bin, args, opts }), { pid: 999992, unref: () => {} }) });
    equal(res.ok, true);
    return readJson(spawned[0].args[1]);
  };
  try {
    const absentJob = await runStart(200000, join(stateDir, 'absent')); equal('preserveWithRules' in absentJob, false);
    equal('preserveNoRules' in absentJob, false);
    const enabledJob = await runStart(210000, join(stateDir, 'enabled'), { fastIoRulesEnabled: true }); equal('preserveWithRules' in enabledJob, false);
    equal('preserveNoRules' in enabledJob, false);
    const disabledJob = await runStart(220000, join(stateDir, 'disabled'), { fastIoRulesEnabled: false }); equal('preserveNoRules' in disabledJob, false);
    equal('preserveWithRules' in disabledJob, false);
  } finally { serviceMod.clearUpdateCheckCache(); fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('update-worker win32 prebuilt bypasses ANSI tar.exe on non-ASCII paths and uses .NET ZipFile::ExtractToDirectory directly', async () => {
  const baseTmp = makeTempDir('maga-upd-nonascii-'), unicodeRoot = join(baseTmp, '测试 用户 (x64)');
  const stateDir = join(unicodeRoot, 'state'), dlTmp = join(unicodeRoot, 'dl-tmp');
  const winRepo = join(unicodeRoot, 'install-root'); ensureDir(stateDir); ensureDir(dlTmp);
  try {
    createFakeRepoFiles(winRepo, { version: '1.6.0', prebuilt: true });
    const winArchiveUrl = 'https://github.com/LiWithDream/agy-studio/releases/download/v1.7.0/agy-studio-v1.7.0-windows.zip';
    const winShaUrl = `${winArchiveUrl}.sha256`, winZipBytes = Buffer.from('PK-UNICODE-ZIP');
    const winZipSha = crypto.createHash('sha256').update(winZipBytes).digest('hex'), calls = [];
    const mockFetch = async (url) => {
      if (url === winArchiveUrl) return { status: 200, ok: true, arrayBuffer: async () => winZipBytes };
      if (url === winShaUrl) {
        return { status: 200, ok: true, arrayBuffer: async () => Buffer.from(`${winZipSha}  agy-studio-v1.7.0-windows.zip\n`, 'utf8') };
      }
      return { status: 404, ok: false };
    };
    const mockExec = (bin, args) => {
      calls.push({ bin, args });
      if (bin === 'tar.exe' || bin === 'tar') { throw new Error('tar.exe must NOT be called for non-ASCII Windows paths'); }
      if (bin === 'powershell') {
        const m = String(args[2] || '').match(/ExtractToDirectory\('(?:''|[^'])*',\s*'((?:''|[^'])*)'\)/);
        if (m) createFakeRepoFiles(join(m[1].replace(/''/g, "'"), 'agy-studio-v1.7.0-windows'), { version: '1.7.0', prebuilt: true });
      }
      return '{"ok":true}';
    };
    const res = await workerMod.runUpdateJob({ jobId: 'win-nonascii', repoRoot: winRepo, stateDir, platform: 'win32', nodeBin: process.execPath,
      installMode: 'prebuilt', fromVersion: '1.6.0', toVersion: '1.7.0', targetTag: 'v1.7.0', archiveName: 'agy-studio-v1.7.0-windows.zip',
      archiveUrl: winArchiveUrl, sha256Url: winShaUrl, taskName: 'AGYStudioDaemon', pidFile: join(stateDir, 'daemon.pid'), stopSignalFile: join(stateDir,
      'daemon-stop.signal'), statusFile: join(stateDir, 'update-status.json') }, { fetchImpl: mockFetch, execFileSyncFn: mockExec, tmpDir: dlTmp,
      sleepFn: () => {} });
    equal(res.phase, 'succeeded'); equal(calls.some((c) => c.bin === 'tar.exe' || c.bin === 'tar'), false);
    const psCall = calls.find((c) => c.bin === 'powershell'); ok(psCall); match(String(psCall.args[2] || ''), /\$ErrorActionPreference = 'Stop'/);
    match(String(psCall.args[2] || ''), /\[System\.IO\.Compression\.ZipFile\]::ExtractToDirectory\('/);
    equal(readJson(join(winRepo, 'package.json')).version, '1.7.0');
  } finally { fs.rmSync(baseTmp, { recursive: true, force: true }); }
});
