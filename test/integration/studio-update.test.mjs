import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(TEST_DIR, '..', '..');
const realpathNative = fs.realpathSync.native || fs.realpathSync;

const workerMod = await import(pathToFileURL(path.join(REPO, 'studio', 'daemon', 'update-worker.mjs')).href);
const serviceMod = await import(pathToFileURL(path.join(REPO, 'studio', 'daemon', 'update-service.mjs')).href);
const updateViewMod = await import(pathToFileURL(path.join(REPO, 'studio', 'modules', 'settings', 'update-view.mjs')).href);
const updateEventsMod = await import(
  pathToFileURL(path.join(REPO, 'studio', 'modules', 'settings', 'update-events.mjs')).href
);
const viewsMod = await import(pathToFileURL(path.join(REPO, 'studio', 'modules', 'settings', 'views.mjs')).href);
const { createTarGzArchive, extractTarGzArchive } = await import(
  pathToFileURL(path.join(REPO, 'studio', 'tar-gz.mjs')).href
);

function execTarCompat(bin, args, opts) {
  if (process.platform === 'win32' && bin === 'tar' && args?.[0] === '-xzf' && args?.[2] === '-C') {
    extractTarGzArchive(args[1], args[3]);
    return '';
  }
  return execFileSync(bin, args, opts);
}

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeTempDir(prefix) {
  return realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function createFakeRepoFiles(dir, { version = '1.6.0', prebuilt = false } = {}) {
  fs.mkdirSync(path.join(dir, 'studio'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'user'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'agy-studio', version }, null, 2) + '\n');
  fs.writeFileSync(path.join(dir, 'studio', 'cli.mjs'), '// cli\n');
  if (prebuilt) {
    fs.mkdirSync(path.join(dir, 'studio', 'prebuilt'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'studio', 'prebuilt', 'studio-entry.js'), '// prebuilt\n');
    fs.writeFileSync(path.join(dir, 'user', 'custom.js'), '// custom\n');
  }
}

function createBareAndClone(tmpBase, { version = '1.6.0', tag = 'v1.6.0' } = {}) {
  const bareDir = path.join(tmpBase, 'origin.git');
  const seedDir = path.join(tmpBase, 'seed');
  const cloneDir = path.join(tmpBase, 'clone');
  execFileSync('git', ['init', '--bare', '-b', 'main', bareDir], { stdio: 'ignore' });
  execFileSync('git', ['init', '-b', 'main', seedDir], { stdio: 'ignore' });
  git(seedDir, ['config', 'user.name', 'Test']);
  git(seedDir, ['config', 'user.email', 'test@example.local']);
  createFakeRepoFiles(seedDir, { version, prebuilt: false });
  fs.writeFileSync(path.join(seedDir, 'package-lock.json'), '{"lockfileVersion":3}\n');
  git(seedDir, ['add', '.']);
  git(seedDir, ['commit', '-m', `release ${tag}`]);
  if (tag) git(seedDir, ['tag', '-a', tag, '-m', tag]);
  git(seedDir, ['remote', 'add', 'origin', bareDir]);
  git(seedDir, ['push', 'origin', 'main', '--tags']);

  execFileSync('git', ['clone', bareDir, cloneDir], { stdio: 'ignore' });
  git(cloneDir, ['config', 'user.name', 'Test']);
  git(cloneDir, ['config', 'user.email', 'test@example.local']);
  return { bareDir, seedDir, cloneDir };
}

test('pure helpers: compareSemver, parseSha256File, isAllowedDownloadUrl, parseReleaseNotesSummary, resolveNpmInvocation', () => {
  assert.equal(serviceMod.compareSemver('1.7.0', '1.6.0'), 1);
  assert.equal(serviceMod.compareSemver('2.0.0', '1.6.0'), 1);
  assert.equal(serviceMod.compareSemver('v1.10.0', 'v1.9.9'), 1);
  assert.equal(serviceMod.compareSemver('1.6.0', '1.6.0'), 0);
  assert.equal(serviceMod.compareSemver('1.7.0-rc.1', '1.7.0'), -1);
  assert.equal(serviceMod.compareSemver('1.7.0-beta', '1.7.0-alpha'), 1);

  assert.deepEqual(
    serviceMod.pickLatestStableTagFromLsRemote(
      [
        '1111111111111111111111111111111111111111\trefs/tags/v1.6.0',
        '2222222222222222222222222222222222222222\trefs/tags/v1.10.0',
        '3333333333333333333333333333333333333333\trefs/tags/v2.0.0-rc.1',
        '4444444444444444444444444444444444444444\trefs/tags/v2.0.0',
        '5555555555555555555555555555555555555555\trefs/tags/v2.1.0-beta.1',
        '6666666666666666666666666666666666666666\trefs/tags/nested/v9.9.9',
      ].join('\n')
    ),
    { tag: 'v2.0.0', version: '2.0.0' }
  );
  assert.equal(
    serviceMod.pickLatestStableTagFromLsRemote(
      '1111111111111111111111111111111111111111\trefs/tags/v2.0.0-rc.1\n' +
        '2222222222222222222222222222222222222222\trefs/tags/v2.1.0-alpha.1\n'
    ),
    null
  );

  assert.equal(
    workerMod.parseSha256File('a'.repeat(64) + '  agy-studio-v1.7.0-macos.tar.gz\n', 'agy-studio-v1.7.0-macos.tar.gz'),
    'a'.repeat(64)
  );
  assert.equal(
    workerMod.parseSha256File('b'.repeat(64) + '  other.zip\n', 'agy-studio-v1.7.0-macos.tar.gz'),
    null
  );
  assert.equal(workerMod.parseSha256File('C'.repeat(64) + '\n', 'any.zip'), 'c'.repeat(64));

  assert.equal(
    workerMod.isAllowedDownloadUrl(
      'https://github.com/LiWithDream/agy-studio/releases/download/v1.7.0/agy-studio-v1.7.0-macos.tar.gz',
      { initial: true }
    ),
    true
  );
  assert.equal(
    workerMod.isAllowedDownloadUrl('https://objects.githubusercontent.com/github-production-release-asset/123', {
      initial: false,
    }),
    true
  );
  assert.equal(
    workerMod.isAllowedDownloadUrl('https://github.com/evil/repo/releases/download/v1/a.tar.gz', { initial: true }),
    false
  );
  assert.equal(
    workerMod.isAllowedDownloadUrl('http://github.com/LiWithDream/agy-studio/releases/download/v1/a.tar.gz', {
      initial: true,
    }),
    false
  );
  assert.equal(workerMod.isAllowedDownloadUrl('https://evil.example.com/payload.tar.gz', { initial: false }), false);

  const notes = serviceMod.parseReleaseNotesSummary(
    '## Added\n- **Fast** update (`update-service.mjs`)\n- [Docs](https://example.com) link\n---\n1. Third item\n',
    2
  );
  assert.deepEqual(notes, ['Fast update (update-service.mjs)', 'Docs link']);

  // resolveNpmInvocation on both darwin & win32 with injected fs
  const fakeWinFs = {
    existsSync: (p) => /npm-cli\.js$/i.test(p),
  };
  const winNpm = workerMod.resolveNpmInvocation('C:\\Program Files\\nodejs\\node.exe', 'win32', fakeWinFs);
  assert.equal(winNpm.bin, 'C:\\Program Files\\nodejs\\node.exe');
  assert.deepEqual(winNpm.prefixArgs, ['C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js']);
  assert.equal(winNpm.shell, false);

  const fakeWinFallbackFs = { existsSync: () => false };
  const winCmdMissing = workerMod.resolveNpmInvocation('C:\\Program Files\\nodejs\\node.exe', 'win32', fakeWinFallbackFs);
  assert.equal(winCmdMissing.bin, 'cmd.exe');
  assert.deepEqual(winCmdMissing.prefixArgs, ['/d', '/c', 'npm.cmd']);
  assert.equal(winCmdMissing.shell, false);

  const fakeWinSiblingCmdFs = {
    existsSync: (p) => p === 'C:\\Program Files (x86)\\nodejs\\npm.cmd',
  };
  const winCmdSibling = workerMod.resolveNpmInvocation('C:\\Program Files (x86)\\nodejs\\node.exe', 'win32', fakeWinSiblingCmdFs);
  assert.equal(winCmdSibling.bin, 'cmd.exe');
  assert.deepEqual(winCmdSibling.prefixArgs, ['/d', '/c', 'C:\\Program Files (x86)\\nodejs\\npm.cmd']);
  assert.equal(winCmdSibling.shell, false);

  const winCmdSpec = workerMod.formatNpmExecSpec('C:\\Program Files (x86)\\nodejs\\node.exe', ['ci', '--no-audit'], {
    platform: 'win32',
    fsImpl: fakeWinSiblingCmdFs,
  });
  assert.equal(winCmdSpec.bin, 'cmd.exe');
  assert.equal(winCmdSpec.shell, false);
  assert.equal(winCmdSpec.windowsVerbatimArguments, true);
  assert.deepEqual(winCmdSpec.args, ['/d', '/s', '/c', '""C:\\Program Files (x86)\\nodejs\\npm.cmd" ci --no-audit"']);

  const fakeWinExeFs = {
    existsSync: (p) => p === 'C:\\Users\\alice\\AppData\\Local\\Volta\\bin\\npm.exe',
  };
  const winExeNpm = workerMod.resolveNpmInvocation('C:\\Users\\alice\\AppData\\Local\\Volta\\bin\\node.exe', 'win32', fakeWinExeFs);
  assert.equal(winExeNpm.bin, 'C:\\Users\\alice\\AppData\\Local\\Volta\\bin\\npm.exe');
  assert.deepEqual(winExeNpm.prefixArgs, []);
  assert.equal(winExeNpm.shell, false);

  const posixNpm = workerMod.resolveNpmInvocation('/opt/homebrew/bin/node', 'darwin', fakeWinFs);
  assert.equal(posixNpm.bin, '/opt/homebrew/bin/node');
  assert.ok(posixNpm.prefixArgs[0].endsWith(path.join('lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')));
});

test('detectInstallState & evaluateSelfUpdateEligibility enforce prebuilt, stable, edge & safety guardrails', async () => {
  const tmp = makeTempDir('maga-upd-elig-');
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  try {
    // 1. Prebuilt install
    const prebuiltDir = path.join(tmp, 'prebuilt');
    createFakeRepoFiles(prebuiltDir, { version: '1.6.0', prebuilt: true });
    const prebuiltLocal = await serviceMod.detectInstallState({
      repoRoot: prebuiltDir,
      stateDir,
      platform: 'darwin',
      readDeployMetaFn: () => ({ present: false, meta: null }),
    });
    assert.equal(prebuiltLocal.channel, 'prebuilt');
    assert.equal(prebuiltLocal.installMode, 'prebuilt');
    assert.deepEqual(serviceMod.evaluateSelfUpdateEligibility(prebuiltLocal), {
      canSelfUpdate: true,
      blockReason: null,
    });

    // Missing release asset blocks prebuilt self-update cleanly
    assert.deepEqual(serviceMod.evaluateSelfUpdateEligibility(prebuiltLocal, { assetMissing: true }), {
      canSelfUpdate: false,
      blockReason: 'missing_release_asset',
    });

    // 2. Git detached tag (stable), edge (main), dirty, ahead, custom branch, linked worktree, split-brain
    const gitBase = path.join(tmp, 'git');
    const { cloneDir } = createBareAndClone(gitBase, { version: '1.6.0', tag: 'v1.6.0' });

    // Edge on main (clean, 0 ahead)
    const edgeLocal = await serviceMod.detectInstallState({
      repoRoot: cloneDir,
      stateDir,
      platform: 'win32',
      readDeployMetaFn: () => ({ present: false, meta: null }),
    });
    assert.equal(edgeLocal.channel, 'edge');
    assert.equal(edgeLocal.installMode, 'git-edge');
    assert.equal(serviceMod.evaluateSelfUpdateEligibility(edgeLocal).canSelfUpdate, true);
    assert.match(serviceMod.buildManualUpdateCommand(edgeLocal), /install\.ps1 -Channel edge/);

    // Local ahead commit on main -> blocked
    fs.writeFileSync(path.join(cloneDir, 'local.txt'), 'unpushed\n');
    git(cloneDir, ['add', 'local.txt']);
    git(cloneDir, ['commit', '-m', 'local ahead']);
    const aheadLocal = await serviceMod.detectInstallState({
      repoRoot: cloneDir,
      stateDir,
      platform: 'darwin',
      readDeployMetaFn: () => ({ present: false, meta: null }),
    });
    assert.equal(aheadLocal.aheadCount, 1);
    assert.equal(serviceMod.evaluateSelfUpdateEligibility(aheadLocal).blockReason, 'local_ahead_commits');

    // Detached tag -> stable
    git(cloneDir, ['checkout', '--detach', 'refs/tags/v1.6.0']);
    const stableLocal = await serviceMod.detectInstallState({
      repoRoot: cloneDir,
      stateDir,
      platform: 'darwin',
      readDeployMetaFn: () => ({ present: false, meta: null }),
    });
    assert.equal(stableLocal.channel, 'stable');
    assert.equal(stableLocal.installMode, 'git-stable');
    assert.equal(stableLocal.releaseTag, 'v1.6.0');
    assert.equal(serviceMod.evaluateSelfUpdateEligibility(stableLocal).canSelfUpdate, true);

    // Dirty worktree -> blocked
    fs.writeFileSync(path.join(cloneDir, 'dirty.txt'), 'dirty\n');
    const dirtyLocal = await serviceMod.detectInstallState({
      repoRoot: cloneDir,
      stateDir,
      platform: 'darwin',
      readDeployMetaFn: () => ({ present: false, meta: null }),
    });
    assert.equal(serviceMod.evaluateSelfUpdateEligibility(dirtyLocal).blockReason, 'dirty_worktree');
    fs.rmSync(path.join(cloneDir, 'dirty.txt'));

    // Custom branch -> blocked
    git(cloneDir, ['checkout', '-b', 'feat/custom']);
    const customLocal = await serviceMod.detectInstallState({
      repoRoot: cloneDir,
      stateDir,
      platform: 'darwin',
      readDeployMetaFn: () => ({ present: false, meta: null }),
    });
    assert.equal(serviceMod.evaluateSelfUpdateEligibility(customLocal).blockReason, 'non_release_branch');

    // Linked worktree -> blocked
    const wtDir = path.join(gitBase, 'linked-wt');
    git(cloneDir, ['checkout', '--detach', 'refs/tags/v1.6.0']);
    git(cloneDir, ['worktree', 'add', '-b', 'feat/wt-test', wtDir]);
    const wtLocal = await serviceMod.detectInstallState({
      repoRoot: wtDir,
      stateDir,
      platform: 'darwin',
      readDeployMetaFn: () => ({ present: false, meta: null }),
    });
    assert.equal(wtLocal.isLinkedWorktree, true);
    assert.equal(serviceMod.evaluateSelfUpdateEligibility(wtLocal).blockReason, 'linked_worktree');

    // Split-brain / preview deploy-meta -> blocked
    const splitLocal = await serviceMod.detectInstallState({
      repoRoot: cloneDir,
      stateDir,
      platform: 'darwin',
      readDeployMetaFn: () => ({
        present: true,
        meta: { branch: 'main', worktreePath: path.join(tmp, 'other-checkout'), preview: false },
      }),
    });
    assert.equal(splitLocal.splitBrain, true);
    assert.equal(serviceMod.evaluateSelfUpdateEligibility(splitLocal).blockReason, 'deploy_mismatch');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('checkStudioUpdate handles stable/prebuilt, caching, rate-limit git ls-remote fallback, and edge commit checks', async () => {
  serviceMod.clearUpdateCheckCache();
  const tmp = makeTempDir('maga-upd-check-');
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  try {
    const prebuiltWin = path.join(tmp, 'prebuilt-win');
    createFakeRepoFiles(prebuiltWin, { version: '1.6.0', prebuilt: true });

    let fetchCalls = 0;
    const okFetch = async () => {
      fetchCalls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          tag_name: 'v1.7.0',
          draft: false,
          prerelease: false,
          html_url: 'https://github.com/LiWithDream/agy-studio/releases/tag/v1.7.0',
          published_at: '2026-11-28T12:00:00Z',
          body: '## Added\n- Self-update support\n- Windows parity',
          assets: [
            {
              name: 'agy-studio-v1.7.0-windows.zip',
              browser_download_url:
                'https://github.com/LiWithDream/agy-studio/releases/download/v1.7.0/agy-studio-v1.7.0-windows.zip',
            },
            {
              name: 'agy-studio-v1.7.0-windows.zip.sha256',
              browser_download_url:
                'https://github.com/LiWithDream/agy-studio/releases/download/v1.7.0/agy-studio-v1.7.0-windows.zip.sha256',
            },
          ],
        }),
      };
    };

    let clock = 10000;
    const first = await serviceMod.checkStudioUpdate(
      {},
      {
        repoRoot: prebuiltWin,
        stateDir,
        platform: 'win32',
        fetchImpl: okFetch,
        now: () => clock,
        readDeployMetaFn: () => ({ present: false, meta: null }),
      }
    );
    assert.equal(first.ok, true);
    assert.equal(first.cached, false);
    assert.equal(first.check.updateAvailable, true);
    assert.equal(first.check.latestVersion, '1.7.0');
    assert.equal(first.check.archiveName, 'agy-studio-v1.7.0-windows.zip');
    assert.equal(first.eligibility.canSelfUpdate, true);
    assert.equal(fetchCalls, 1);

    // Within 2m TTL -> returns cached without hitting fetch
    clock += 30000;
    const second = await serviceMod.checkStudioUpdate(
      {},
      {
        repoRoot: prebuiltWin,
        stateDir,
        platform: 'win32',
        fetchImpl: okFetch,
        now: () => clock,
        readDeployMetaFn: () => ({ present: false, meta: null }),
      }
    );
    assert.equal(second.cached, true);
    assert.equal(fetchCalls, 1);

    // Rate-limited prebuilt -> structured rate_limited error
    const rateLimitFetch = async () => ({
      ok: false,
      status: 403,
      headers: { get: (k) => (k === 'x-ratelimit-reset' ? '1800000000' : null) },
    });
    const rlPrebuilt = await serviceMod.checkStudioUpdate(
      { force: true },
      {
        repoRoot: prebuiltWin,
        stateDir,
        platform: 'darwin',
        fetchImpl: rateLimitFetch,
        readDeployMetaFn: () => ({ present: false, meta: null }),
      }
    );
    assert.equal(rlPrebuilt.ok, false);
    assert.equal(rlPrebuilt.error, 'rate_limited');
    assert.equal(rlPrebuilt.rateLimitResetAt, 1800000000 * 1000);

    // Git repo: push v1.7.0 to local bare origin, verify rate-limit falls back to git ls-remote!
    const gitBase = path.join(tmp, 'git');
    const { seedDir, cloneDir } = createBareAndClone(gitBase, { version: '1.6.0', tag: 'v1.6.0' });
    fs.writeFileSync(path.join(seedDir, 'package.json'), JSON.stringify({ name: 'agy-studio', version: '1.7.0' }) + '\n');
    git(seedDir, ['add', 'package.json']);
    git(seedDir, ['commit', '-m', 'bump 1.7.0']);
    git(seedDir, ['tag', '-a', 'v1.7.0', '-m', 'v1.7.0']);
    git(seedDir, ['push', 'origin', 'main', '--tags']);
    const remoteHeadSha = git(seedDir, ['rev-parse', 'HEAD']);

    // Edge check on main detects new remote SHA
    const edgeCheck = await serviceMod.checkStudioUpdate(
      { force: true },
      {
        repoRoot: cloneDir,
        stateDir,
        platform: 'darwin',
        fetchImpl: okFetch,
        readDeployMetaFn: () => ({ present: false, meta: null }),
      }
    );
    assert.equal(edgeCheck.ok, true);
    assert.equal(edgeCheck.check.channel, 'edge');
    assert.equal(edgeCheck.check.updateAvailable, true);
    assert.equal(edgeCheck.check.targetSha, remoteHeadSha);
    assert.equal(edgeCheck.check.latestTag, 'v1.7.0');

    // Detached v1.6.0 stable check under GitHub 403 rate limit falls back to git ls-remote
    git(cloneDir, ['checkout', '--detach', 'refs/tags/v1.6.0']);
    const stableFallback = await serviceMod.checkStudioUpdate(
      { force: true },
      {
        repoRoot: cloneDir,
        stateDir,
        platform: 'darwin',
        fetchImpl: rateLimitFetch,
        readDeployMetaFn: () => ({ present: false, meta: null }),
      }
    );
    assert.equal(stableFallback.ok, true);
    assert.equal(stableFallback.check.source, 'git-ls-remote');
    assert.equal(stableFallback.check.latestTag, 'v1.7.0');
    assert.equal(stableFallback.check.updateAvailable, true);

    // Cross-major fallback (1.6.0 -> 2.0.0) while ignoring prerelease tags (v2.0.0-rc.1 / v2.1.0-beta.1)
    for (const [ver, tag] of [
      ['2.0.0-rc.1', 'v2.0.0-rc.1'],
      ['2.0.0', 'v2.0.0'],
      ['2.1.0-beta.1', 'v2.1.0-beta.1'],
    ]) {
      fs.writeFileSync(path.join(seedDir, 'package.json'), JSON.stringify({ name: 'agy-studio', version: ver }) + '\n');
      git(seedDir, ['add', 'package.json']);
      git(seedDir, ['commit', '-m', `bump ${ver}`]);
      git(seedDir, ['tag', '-a', tag, '-m', tag]);
    }
    git(seedDir, ['push', 'origin', 'main', '--tags']);

    const crossMajorFallback = await serviceMod.checkStudioUpdate(
      { force: true },
      {
        repoRoot: cloneDir,
        stateDir,
        platform: 'darwin',
        fetchImpl: rateLimitFetch,
        readDeployMetaFn: () => ({ present: false, meta: null }),
      }
    );
    assert.equal(crossMajorFallback.ok, true);
    assert.equal(crossMajorFallback.check.source, 'git-ls-remote');
    assert.equal(crossMajorFallback.check.latestTag, 'v2.0.0');
    assert.equal(crossMajorFallback.check.latestVersion, '2.0.0');
    assert.equal(crossMajorFallback.check.updateAvailable, true);
  } finally {
    serviceMod.clearUpdateCheckCache();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('update-worker prebuilt flow: verifies SHA-256 over redirect, swaps atomically, blocks tampering, and rolls back on install failure', async () => {
  const tmp = makeTempDir('maga-upd-prebuilt-');
  const stateDir = path.join(tmp, 'state');
  const dlTmp = path.join(tmp, 'dl-tmp');
  const stageSrc = path.join(tmp, 'src-archive');
  const repoRoot = path.join(tmp, 'install-root');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(dlTmp, { recursive: true });
  try {
    createFakeRepoFiles(repoRoot, { version: '1.6.0', prebuilt: true });
    const newTree = path.join(stageSrc, 'agy-studio-v1.7.0-macos');
    createFakeRepoFiles(newTree, { version: '1.7.0', prebuilt: true });
    const archivePath = path.join(stageSrc, 'agy-studio-v1.7.0-macos.tar.gz');
    createTarGzArchive(stageSrc, 'agy-studio-v1.7.0-macos', archivePath);
    const archiveBuf = fs.readFileSync(archivePath);
    const validSha = crypto.createHash('sha256').update(archiveBuf).digest('hex');

    const archiveUrl =
      'https://github.com/LiWithDream/agy-studio/releases/download/v1.7.0/agy-studio-v1.7.0-macos.tar.gz';
    const shaUrl = `${archiveUrl}.sha256`;

    const mockFetch = async (url) => {
      if (url === archiveUrl) {
        return {
          status: 302,
          ok: false,
          headers: { get: (k) => (k === 'location' ? 'https://objects.githubusercontent.com/asset/1.7.0.tar.gz' : null) },
        };
      }
      if (url === 'https://objects.githubusercontent.com/asset/1.7.0.tar.gz') {
        return { status: 200, ok: true, arrayBuffer: async () => archiveBuf };
      }
      if (url === shaUrl) {
        return {
          status: 200,
          ok: true,
          arrayBuffer: async () => Buffer.from(`${validSha}  agy-studio-v1.7.0-macos.tar.gz\n`, 'utf8'),
        };
      }
      return { status: 404, ok: false };
    };

    const recordedCalls = [];
    const execOk = (bin, args, opts) => {
      if (bin === 'tar') return execTarCompat(bin, args, opts);
      recordedCalls.push({ bin, args, env: opts?.env });
      return '{"ok":true}';
    };

    const statusFile = path.join(stateDir, 'update-status.json');
    const baseJob = {
      jobId: 'job-ok',
      repoRoot,
      stateDir,
      platform: 'darwin',
      nodeBin: process.execPath,
      installMode: 'prebuilt',
      fromVersion: '1.6.0',
      toVersion: '1.7.0',
      targetTag: 'v1.7.0',
      archiveName: 'agy-studio-v1.7.0-macos.tar.gz',
      archiveUrl,
      sha256Url: shaUrl,
      preserveNoRules: true,
      plistPath: path.join(tmp, 'nonexistent.plist'),
      pidFile: path.join(stateDir, 'daemon.pid'),
      statusFile,
    };

    // 1. Tampered SHA -> fails in verifying, keeps repoRoot untouched at 1.6.0
    const badFetch = async (url) => {
      if (url === shaUrl) {
        return {
          status: 200,
          ok: true,
          arrayBuffer: async () => Buffer.from(`${'0'.repeat(64)}  agy-studio-v1.7.0-macos.tar.gz\n`, 'utf8'),
        };
      }
      return mockFetch(url);
    };
    const tamperedRes = await workerMod.runUpdateJob(
      { ...baseJob, jobId: 'job-badsha' },
      { fetchImpl: badFetch, execFileSyncFn: execOk, tmpDir: dlTmp }
    );
    assert.equal(tamperedRes.phase, 'failed');
    assert.match(tamperedRes.error, /sha256_mismatch/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version, '1.6.0');
    assert.equal(recordedCalls.length, 0, 'daemon/install must NOT run when SHA mismatches');

    // 2. Failing cli.mjs install after swap -> rolls back cleanly to 1.6.0!
    let installAttempt = 0;
    const execFailThenRollback = (bin, args, opts) => {
      if (bin === 'tar') return execTarCompat(bin, args, opts);
      if (args[1] === 'install') {
        installAttempt += 1;
        if (installAttempt === 1) throw new Error('install_boom');
      }
      return '{"ok":true}';
    };
    const rollbackRes = await workerMod.runUpdateJob(
      { ...baseJob, jobId: 'job-rb' },
      { fetchImpl: mockFetch, execFileSyncFn: execFailThenRollback, tmpDir: dlTmp }
    );
    assert.equal(rollbackRes.phase, 'failed');
    assert.equal(rollbackRes.rolledBack, true);
    assert.equal(installAttempt, 2, 'rollback should re-run install on restored 1.6.0 tree');
    assert.equal(JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version, '1.6.0');

    // 3. Happy path -> upgrades to 1.7.0, passes MAGA_USE_PREBUILT=1 & --no-rules
    const okRes = await workerMod.runUpdateJob(baseJob, {
      fetchImpl: mockFetch,
      execFileSyncFn: execOk,
      tmpDir: dlTmp,
    });
    assert.equal(okRes.phase, 'succeeded');
    assert.equal(okRes.inProgress, false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version, '1.7.0');
    const installCall = recordedCalls.find((c) => c.bin === process.execPath && c.args[1] === 'install');
    assert.ok(installCall);
    assert.equal(installCall.env.MAGA_USE_PREBUILT, '1');
    assert.ok(installCall.args.includes('--no-rules'));
    assert.equal(fs.existsSync(path.join(tmp, `.agy-studio-bak-job-ok`)), false);

    // 4. Windows prebuilt flow (tar.exe -> .NET ZipFile::ExtractToDirectory fallback, stopSignalFile + schtasks /End)
    const winRepo = path.join(tmp, 'win-install-root');
    createFakeRepoFiles(winRepo, { version: '1.6.0', prebuilt: true });
    const winArchiveUrl =
      'https://github.com/LiWithDream/agy-studio/releases/download/v1.7.0/agy-studio-v1.7.0-windows.zip';
    const winShaUrl = `${winArchiveUrl}.sha256`;
    const winZipBytes = Buffer.from('PK-FAKE-ZIP-BYTES');
    const winZipSha = crypto.createHash('sha256').update(winZipBytes).digest('hex');
    const winCalls = [];
    const winFetch = async (url) => {
      if (url === winArchiveUrl) return { status: 200, ok: true, arrayBuffer: async () => winZipBytes };
      if (url === winShaUrl) {
        return {
          status: 200,
          ok: true,
          arrayBuffer: async () => Buffer.from(`${winZipSha}  agy-studio-v1.7.0-windows.zip\n`, 'utf8'),
        };
      }
      return { status: 404, ok: false };
    };
    const winExec = (bin, args) => {
      winCalls.push({ bin, args });
      if (bin === 'tar.exe') throw new Error('bsdtar_unavailable');
      if (bin === 'powershell') {
        const m = String(args[2] || '').match(/ExtractToDirectory\('(?:''|[^'])*',\s*'((?:''|[^'])*)'\)/);
        if (m) createFakeRepoFiles(path.join(m[1].replace(/''/g, "'"), 'agy-studio-v1.7.0-windows'), { version: '1.7.0', prebuilt: true });
      }
      return '{"ok":true}';
    };
    const stopSig = path.join(stateDir, 'daemon-stop.signal');
    const winRes = await workerMod.runUpdateJob(
      {
        jobId: 'win-ok',
        repoRoot: winRepo,
        stateDir,
        platform: 'win32',
        nodeBin: process.execPath,
        installMode: 'prebuilt',
        fromVersion: '1.6.0',
        toVersion: '1.7.0',
        targetTag: 'v1.7.0',
        archiveName: 'agy-studio-v1.7.0-windows.zip',
        archiveUrl: winArchiveUrl,
        sha256Url: winShaUrl,
        taskName: 'AGYStudioDaemon',
        pidFile: path.join(stateDir, 'daemon.pid'),
        stopSignalFile: stopSig,
        statusFile,
      },
      { fetchImpl: winFetch, execFileSyncFn: winExec, tmpDir: dlTmp }
    );
    assert.equal(winRes.phase, 'succeeded');
    assert.equal(JSON.parse(fs.readFileSync(path.join(winRepo, 'package.json'), 'utf8')).version, '1.7.0');
    assert.equal(fs.existsSync(stopSig), true, 'Windows prebuilt flow must emit cooperative stop signal');
    assert.equal(winCalls.some((c) => c.bin === 'powershell'), true);
    assert.equal(winCalls.some((c) => c.bin === 'schtasks' && c.args.includes('/End')), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('update-worker git-stable & git-edge flows: conditional npm ci, fast-forward sync, and rollback on install error', async () => {
  const tmp = makeTempDir('maga-upd-git-');
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  try {
    const { seedDir, cloneDir } = createBareAndClone(tmp, { version: '1.6.0', tag: 'v1.6.0' });
    // Put dummy node_modules/esbuild in clone so npm ci is skipped when lockfile unchanged
    fs.mkdirSync(path.join(cloneDir, 'node_modules', 'esbuild'), { recursive: true });

    // Create v1.7.0 with SAME package-lock.json
    fs.writeFileSync(path.join(seedDir, 'package.json'), JSON.stringify({ name: 'agy-studio', version: '1.7.0' }) + '\n');
    git(seedDir, ['add', 'package.json']);
    git(seedDir, ['commit', '-m', 'v1.7.0']);
    git(seedDir, ['tag', '-a', 'v1.7.0', '-m', 'v1.7.0']);
    git(seedDir, ['push', 'origin', 'main', '--tags']);

    // Detach clone at v1.6.0
    git(cloneDir, ['checkout', '--detach', 'refs/tags/v1.6.0']);
    const prevSha = git(cloneDir, ['rev-parse', 'HEAD']);

    const calls = [];
    const execWrapper = (bin, args, opts) => {
      if (bin === 'git') return execFileSync(bin, args, opts);
      calls.push({ bin, args });
      if (args.includes('install') && opts?.failOnInstall) throw new Error('cli_fail');
      return '{"ok":true}';
    };

    const statusFile = path.join(stateDir, 'update-status.json');
    const stableRes = await workerMod.runUpdateJob(
      {
        jobId: 'git-st-ok',
        repoRoot: cloneDir,
        stateDir,
        platform: 'darwin',
        nodeBin: process.execPath,
        installMode: 'git-stable',
        fromVersion: '1.6.0',
        toVersion: '1.7.0',
        targetTag: 'v1.7.0',
        preserveNoRules: false,
        statusFile,
      },
      { execFileSyncFn: execWrapper }
    );
    assert.equal(stableRes.phase, 'succeeded');
    assert.equal(JSON.parse(fs.readFileSync(path.join(cloneDir, 'package.json'), 'utf8')).version, '1.7.0');
    assert.equal(
      calls.some((c) => c.args.includes('ci')),
      false,
      'npm ci should be skipped when lockfile hash is unchanged and esbuild exists'
    );

    // Push v1.8.0 with CHANGED package-lock.json and simulate cli.mjs install failure -> triggers npm ci & git rollback
    fs.writeFileSync(path.join(seedDir, 'package.json'), JSON.stringify({ name: 'agy-studio', version: '1.8.0' }) + '\n');
    fs.writeFileSync(path.join(seedDir, 'package-lock.json'), '{"lockfileVersion":3,"changed":true}\n');
    git(seedDir, ['add', 'package.json', 'package-lock.json']);
    git(seedDir, ['commit', '-m', 'v1.8.0']);
    git(seedDir, ['tag', '-a', 'v1.8.0', '-m', 'v1.8.0']);
    git(seedDir, ['push', 'origin', 'main', '--tags']);

    const sha170 = git(cloneDir, ['rev-parse', 'HEAD']);
    const failCalls = [];
    let installTries = 0;
    const execWithFail = (bin, args, opts) => {
      if (bin === 'git') return execFileSync(bin, args, opts);
      failCalls.push({ bin, args });
      if (args[1] === 'install') {
        installTries += 1;
        if (installTries === 1) throw new Error('boom_install');
      }
      return '{"ok":true}';
    };
    const failRes = await workerMod.runUpdateJob(
      {
        jobId: 'git-st-fail',
        repoRoot: cloneDir,
        stateDir,
        platform: 'darwin',
        nodeBin: process.execPath,
        installMode: 'git-stable',
        fromVersion: '1.7.0',
        toVersion: '1.8.0',
        targetTag: 'v1.8.0',
        statusFile,
      },
      { execFileSyncFn: execWithFail }
    );
    assert.equal(failRes.phase, 'failed');
    assert.equal(failRes.rolledBack, true);
    assert.equal(git(cloneDir, ['rev-parse', 'HEAD']), sha170, 'git HEAD must roll back to v1.7.0');
    assert.equal(
      failCalls.some((c) => c.args.includes('ci')),
      true,
      'npm ci must run when package-lock.json changes'
    );

    // Edge flow on main from v1.6.0 commit -> fast-forwards to v1.8.0 commit
    git(cloneDir, ['checkout', '-B', 'main', prevSha]);
    const edgeRes = await workerMod.runUpdateJob(
      {
        jobId: 'git-edge-ok',
        repoRoot: cloneDir,
        stateDir,
        platform: 'darwin',
        nodeBin: process.execPath,
        installMode: 'git-edge',
        fromVersion: '1.6.0',
        toVersion: '1.8.0',
        statusFile,
      },
      { execFileSyncFn: execWrapper }
    );
    assert.equal(edgeRes.phase, 'succeeded');
    assert.equal(JSON.parse(fs.readFileSync(path.join(cloneDir, 'package.json'), 'utf8')).version, '1.8.0');

    // Windows git-stable & git-edge: must stop daemon BEFORE git checkout/npm ci, and restart daemon on npm ci failure rollback
    git(cloneDir, ['checkout', '--detach', prevSha]);
    const winEvents = [];
    const winStopSig = path.join(stateDir, 'win-git-stop.signal');
    let winCheckoutSeen = false;
    const winGitExec = (bin, args, opts) => {
      if (bin === 'git') {
        if (args.includes('checkout') && !winCheckoutSeen) {
          winCheckoutSeen = true;
          winEvents.push(`git:${args.slice(2).join(' ')}`);
        }
        return execFileSync(bin, args, opts);
      }
      if (bin === 'schtasks') {
        winEvents.push(`schtasks:${args.join(' ')}`);
        assert.equal(fs.existsSync(winStopSig), true, 'stopSignalFile must exist before schtasks /End');
        assert.equal(winCheckoutSeen, false, 'Windows daemon must be stopped BEFORE git checkout');
        return '';
      }
      winEvents.push(`cmd:${path.basename(bin)}:${args.join(' ')}`);
      const isCliInstall = args.some((a) => String(a).includes('cli.mjs'));
      const isNpmCmd =
        !isCliInstall &&
        (args.includes('ci') ||
          args.includes('install') ||
          args.some((a) => /\bnpm\.cmd\b.*\b(?:ci|install)\b/i.test(String(a))));
      if (bin === 'cmd.exe') {
        assert.equal(opts?.windowsVerbatimArguments, true, 'cmd.exe npm.cmd invocation must set windowsVerbatimArguments');
      }
      if (isNpmCmd) {
        throw new Error('simulated_win_npm_ci_failure');
      }
      return '{"ok":true}';
    };
    const winStableFail = await workerMod.runUpdateJob(
      {
        jobId: 'win-git-st-fail',
        repoRoot: cloneDir,
        stateDir,
        platform: 'win32',
        nodeBin: process.execPath,
        installMode: 'git-stable',
        fromVersion: '1.6.0',
        toVersion: '1.8.0',
        targetTag: 'v1.8.0',
        taskName: 'AGYStudioDaemon',
        pidFile: path.join(stateDir, 'missing.pid'),
        stopSignalFile: winStopSig,
        statusFile,
      },
      { execFileSyncFn: winGitExec }
    );
    assert.equal(winStableFail.phase, 'failed');
    assert.equal(winStableFail.rolledBack, true);
    assert.equal(git(cloneDir, ['rev-parse', 'HEAD']), prevSha, 'Windows git-stable failure must roll back HEAD');
    assert.equal(winEvents.some((e) => e.startsWith('schtasks:/End /TN AGYStudioDaemon')), true);
    assert.equal(
      winEvents.some((e) => e.includes('cli.mjs install')),
      true,
      'Windows rollback after stopping daemon must invoke cli.mjs install to restart daemon'
    );

    // Windows git-edge stops daemon before merge & succeeds
    fs.rmSync(winStopSig, { force: true });
    git(cloneDir, ['checkout', '-B', 'main', prevSha]);
    let winMergeSeen = false;
    const winEdgeEvents = [];
    const winEdgeExec = (bin, args, opts) => {
      if (bin === 'git') {
        if (args.includes('merge')) {
          winMergeSeen = true;
          winEdgeEvents.push('git:merge');
        }
        return execFileSync(bin, args, opts);
      }
      if (bin === 'schtasks') {
        winEdgeEvents.push('schtasks:/End');
        assert.equal(winMergeSeen, false, 'Windows git-edge must stop daemon BEFORE git merge');
        return '';
      }
      winEdgeEvents.push(`cmd:${args.join(' ')}`);
      return '{"ok":true}';
    };
    const winEdgeOk = await workerMod.runUpdateJob(
      {
        jobId: 'win-git-edge-ok',
        repoRoot: cloneDir,
        stateDir,
        platform: 'win32',
        nodeBin: process.execPath,
        installMode: 'git-edge',
        fromVersion: '1.6.0',
        toVersion: '1.8.0',
        taskName: 'AGYStudioDaemon',
        pidFile: path.join(stateDir, 'missing.pid'),
        stopSignalFile: winStopSig,
        statusFile,
      },
      { execFileSyncFn: winEdgeExec }
    );
    assert.equal(winEdgeOk.phase, 'succeeded');
    assert.equal(fs.existsSync(winStopSig), true, 'Windows git-edge must emit cooperative stop signal');
    assert.equal(winEdgeEvents.includes('schtasks:/End'), true);
    assert.equal(winEdgeEvents.indexOf('schtasks:/End') < winEdgeEvents.indexOf('git:merge'), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('startStudioUpdate enforces single-flight lock, defers fastIoRulesEnabled to install time, and getStudioUpdateStatus reconciles dead workers', async () => {
  serviceMod.clearUpdateCheckCache();
  const tmp = makeTempDir('maga-upd-start-');
  const homeDir = path.join(tmp, 'home');
  const stateDir = path.join(tmp, 'state');
  const tmpWorkerDir = path.join(tmp, 'wtmp');
  const repoRoot = path.join(tmp, 'prebuilt');
  fs.mkdirSync(path.join(homeDir, '.gemini'), { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  createFakeRepoFiles(repoRoot, { version: '1.6.0', prebuilt: true });

  // Do not snapshot fastIoRulesEnabled into CLI override flags; studio/cli.mjs install
  // resolves the latest studio-prefs.json at install time so mid-download changes survive.
  fs.writeFileSync(path.join(stateDir, 'studio-prefs.json'), JSON.stringify({ fastIoRulesEnabled: false }), 'utf8');

  const fetchNew = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      tag_name: 'v1.7.0',
      draft: false,
      prerelease: false,
      html_url: 'https://github.com/LiWithDream/agy-studio/releases/tag/v1.7.0',
      body: '- Improved update flow',
      assets: [
        {
          name: 'agy-studio-v1.7.0-macos.tar.gz',
          browser_download_url:
            'https://github.com/LiWithDream/agy-studio/releases/download/v1.7.0/agy-studio-v1.7.0-macos.tar.gz',
        },
        {
          name: 'agy-studio-v1.7.0-macos.tar.gz.sha256',
          browser_download_url:
            'https://github.com/LiWithDream/agy-studio/releases/download/v1.7.0/agy-studio-v1.7.0-macos.tar.gz.sha256',
        },
      ],
    }),
  });

  const spawned = [];
  const spawnMock = (bin, args, opts) => {
    spawned.push({ bin, args, opts });
    return { pid: 999991, unref: () => {} };
  };

  let alive = true;
  let clock = 100000;
  const commonOpts = {
    repoRoot,
    stateDir,
    home: homeDir,
    tmpDir: tmpWorkerDir,
    platform: 'darwin',
    nodeBin: process.execPath,
    fetchImpl: fetchNew,
    spawnImpl: spawnMock,
    isPidAliveFn: () => alive,
    now: () => clock,
    readDeployMetaFn: () => ({ present: false, meta: null }),
  };

  try {
    const startRes = await serviceMod.startStudioUpdate({}, commonOpts);
    assert.equal(startRes.ok, true);
    assert.equal(startRes.started, true);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].opts.detached, true);
    assert.equal(fs.existsSync(spawned[0].args[0]), true, 'worker copied to tmpDir');
    const jobJson = JSON.parse(fs.readFileSync(spawned[0].args[1], 'utf8'));
    assert.equal(jobJson.preserveNoRules, false);
    assert.equal(jobJson.preserveWithRules, false);
    assert.equal(jobJson.toVersion, '1.7.0');

    // Second concurrent call -> single-flight lock rejects
    const secondRes = await serviceMod.startStudioUpdate({}, commonOpts);
    assert.equal(secondRes.ok, false);
    assert.equal(secondRes.error, 'update_in_progress');

    // Advance past 3s grace & mark worker dead -> status reconciles to failed
    clock += 5000;
    alive = false;
    const statusRes = await serviceMod.getStudioUpdateStatus(commonOpts);
    assert.equal(statusRes.status.inProgress, false);
    assert.equal(statusRes.status.phase, 'failed');
    assert.equal(statusRes.status.error, 'worker_exited_unexpectedly');
  } finally {
    serviceMod.clearUpdateCheckCache();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Settings UI update-view & update-events: XSS escape, inline confirm flow, and cross-restart polling reconnect tolerance', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost',
  });
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true });
  Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true });

  try {
    const L = (zh, en) => en;
    const state = {
      resetArmed: false,
      updateArmed: false,
      updateVersionInfo: {
        ok: true,
        local: { version: '1.6.0', channel: 'prebuilt', platform: 'darwin' },
        eligibility: { canSelfUpdate: true, blockReason: null },
        manualCommand: 'curl -fsSL https://raw.githubusercontent.com/LiWithDream/agy-studio/main/install.sh | bash',
      },
      updateCheck: {
        ok: true,
        local: { version: '1.6.0', channel: 'prebuilt', platform: 'darwin' },
        eligibility: { canSelfUpdate: true, blockReason: null },
        manualCommand: 'curl -fsSL https://raw.githubusercontent.com/LiWithDream/agy-studio/main/install.sh | bash',
        check: {
          channel: 'prebuilt',
          updateAvailable: true,
          latestVersion: '1.7.0',
          latestTag: 'v1.7.0',
          notes: ['<img src=x onerror=alert(1)> safe note'],
          releasePageUrl: 'https://github.com/LiWithDream/agy-studio/releases/tag/v1.7.0',
        },
      },
      updateJob: null,
      updateChecking: false,
      updatePollTimer: 0,
      updateDisconnectCount: 0,
    };

    const root = dom.window.document.getElementById('root');
    const rerender = () => {
      root.replaceChildren(
        viewsMod.renderL1(
          { customizeModelList: false, hiddenModels: [], hideThinkingProse: false, overviewUsageEnabled: true, motionLevel: 'full' },
          { modules: { i18n: false, claudeUxHideSidebarProjects: false }, cjkFontScale: '95' },
          { executors: [] },
          { studioPrefs: { getHostPref: () => 0, getStepStreamMode: () => 'compact' }, state, L }
        )
      );
    };
    rerender();

    assert.equal(root.querySelector('img'), null, 'release notes HTML must not parse as element');
    assert.equal(root.innerHTML.includes('<img src=x'), false, 'release notes HTML must be escaped');
    assert.ok(root.innerHTML.includes('&lt;img src=x onerror=alert(1)&gt;'));
    assert.ok(root.textContent.includes('Update to v1.7.0'));

    let pollTick = 0;
    const toasts = [];
    const mockRpc = async (action) => {
      if (action === 'studio.update.start' || action === 'startStudioUpdate') {
        return {
          ok: true,
          started: true,
          jobId: 'j1',
          status: { inProgress: true, phase: 'restarting', installMode: 'prebuilt', fromVersion: '1.6.0', toVersion: '1.7.0' },
        };
      }
      if (action === 'studio.update.get' || action === 'getStudioUpdateStatus') {
        pollTick += 1;
        if (pollTick <= 2) return null; // Simulate 2 transient daemon restart disconnects
        return {
          ok: true,
          local: { version: '1.7.0', channel: 'prebuilt', platform: 'darwin' },
          status: { inProgress: false, phase: 'succeeded', installMode: 'prebuilt', fromVersion: '1.6.0', toVersion: '1.7.0' },
        };
      }
      return { ok: false };
    };

    // Click Update -> opens inline confirm
    const armBtn = root.querySelector('[data-ms-action="update-arm"]');
    await updateEventsMod.handleUpdateSettingsClick(armBtn, {
      state,
      renderActiveHost: rerender,
      flashToast: (zh, en) => toasts.push(en),
      callRpc: mockRpc,
    });
    assert.equal(state.updateArmed, true);
    assert.ok(root.querySelector('[data-ms-action="update-confirm"]'));

    // Click Confirm -> starts detached update and polls across 2 disconnects
    const confirmBtn = root.querySelector('[data-ms-action="update-confirm"]');
    await updateEventsMod.handleUpdateSettingsClick(confirmBtn, {
      state,
      renderActiveHost: rerender,
      flashToast: (zh, en) => toasts.push(en),
      callRpc: mockRpc,
    });
    updateEventsMod.stopUpdateStatusPolling(state);

    // Exercise cross-restart polling directly with fast interval
    await new Promise((resolve) => {
      updateEventsMod.startUpdateStatusPolling(state, {
        renderActiveHost: () => {
          rerender();
          if (state.updateJob?.phase === 'succeeded') resolve();
        },
        flashToast: (zh, en) => toasts.push(en),
        callRpc: mockRpc,
        pollIntervalMs: 15,
        maxDisconnectTicks: 5,
      });
    });

    assert.equal(pollTick, 3);
    assert.equal(state.updateVersionInfo.local.version, '1.7.0');
    assert.equal(state.updateJob.phase, 'succeeded');
    assert.ok(root.textContent.includes('Updated to v1.7.0'));
    const updHost = dom.window.document.createElement('div');
    updHost.appendChild(updateViewMod.renderUpdateCard(state, L, dom.window.document));
    assert.ok((updHost.textContent || '').includes('AGY Studio v1.7.0'));
  } finally {
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
    else delete globalThis.window;
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
    else delete globalThis.document;
    dom.window.close();
  }
});

test('security & packaging invariants: zero relative imports in update-worker, desktop-only RPC, and out of custom.js', () => {
  const workerSrc = fs.readFileSync(path.join(REPO, 'studio', 'daemon', 'update-worker.mjs'), 'utf8');
  const importMatches = workerSrc.match(/^\s*import\s+[^;]+;/gm) || [];
  for (const imp of importMatches) {
    assert.match(imp, /from\s+['"]node:[^'"]+['"]/, `update-worker.mjs must only import node: built-ins: ${imp}`);
  }

  // Must NOT be exposed to Remote Gateway / Remote RPC
  const remoteFiles = [
    path.join(REPO, 'remote', 'gateway', 'ws-server.mjs'),
    path.join(REPO, 'core', 'daemon', 'remote-bridge.mjs'),
    path.join(REPO, 'core', 'daemon', 'remote', 'settings-rpc.mjs'),
  ];
  for (const f of remoteFiles) {
    const src = fs.readFileSync(f, 'utf8');
    for (const act of serviceMod.STUDIO_UPDATE_RPC_ACTIONS) {
      assert.equal(src.includes(act), false, `${path.relative(REPO, f)} must never expose ${act}`);
    }
  }

  // Must NOT be bundled into user/custom.js
  const customJs = fs.readFileSync(path.join(REPO, 'user', 'custom.js'), 'utf8');
  assert.equal(customJs.includes('update-worker.mjs'), false);
  assert.equal(customJs.includes('STUDIO_UPDATE_RPC_ACTIONS'), false);
});

test('update-worker prebuilt rename failure recovery: restarts daemon on first-rename fail and restores backup + daemon on second-rename fail', async () => {
  const tmp = makeTempDir('maga-upd-rename-fail-');
  const stateDir = path.join(tmp, 'state');
  const dlTmp = path.join(tmp, 'dl-tmp');
  const stageSrc = path.join(tmp, 'src-archive');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(dlTmp, { recursive: true });
  try {
    const newTree = path.join(stageSrc, 'agy-studio-v1.7.1-macos');
    createFakeRepoFiles(newTree, { version: '1.7.1', prebuilt: true });
    const archivePath = path.join(stageSrc, 'agy-studio-v1.7.1-macos.tar.gz');
    createTarGzArchive(stageSrc, 'agy-studio-v1.7.1-macos', archivePath);
    const archiveBuf = fs.readFileSync(archivePath);
    const validSha = crypto.createHash('sha256').update(archiveBuf).digest('hex');
    const archiveUrl =
      'https://github.com/LiWithDream/agy-studio/releases/download/v1.7.1/agy-studio-v1.7.1-macos.tar.gz';
    const shaUrl = `${archiveUrl}.sha256`;
    const okFetch = async (url) => {
      if (url === archiveUrl) return { status: 200, ok: true, arrayBuffer: async () => archiveBuf };
      if (url === shaUrl) {
        return {
          status: 200,
          ok: true,
          arrayBuffer: async () => Buffer.from(`${validSha}  agy-studio-v1.7.1-macos.tar.gz\n`, 'utf8'),
        };
      }
      return { status: 404, ok: false };
    };

    // Case (a): first rename (repoRoot -> backupDir) throws EBUSY after daemon stop -> must restart daemon on intact repoRoot
    const repoA = path.join(tmp, 'install-a');
    createFakeRepoFiles(repoA, { version: '1.7.0', prebuilt: true });
    const callsA = [];
    const execA = (bin, args, opts) => {
      if (bin === 'tar') return execTarCompat(bin, args, opts);
      callsA.push({ bin, args });
      return '{"ok":true}';
    };
    const fsFailFirst = {
      ...fs,
      renameSync(src, dst) {
        if (src === repoA) {
          const e = new Error('EBUSY: directory locked by open shell');
          e.code = 'EBUSY';
          throw e;
        }
        return fs.renameSync(src, dst);
      },
    };
    const resA = await workerMod.runUpdateJob(
      {
        jobId: 'rename-fail-a',
        repoRoot: repoA,
        stateDir,
        platform: 'darwin',
        nodeBin: process.execPath,
        installMode: 'prebuilt',
        fromVersion: '1.7.0',
        toVersion: '1.7.1',
        targetTag: 'v1.7.1',
        archiveName: 'agy-studio-v1.7.1-macos.tar.gz',
        archiveUrl,
        sha256Url: shaUrl,
        plistPath: path.join(stateDir, 'fake.plist'),
        pidFile: path.join(stateDir, 'daemon.pid'),
        statusFile: path.join(stateDir, 'status-a.json'),
      },
      { fetchImpl: okFetch, execFileSyncFn: execA, fsImpl: fsFailFirst, tmpDir: dlTmp, sleepFn: () => {} }
    );
    assert.equal(resA.phase, 'failed');
    assert.equal(resA.rolledBack, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(repoA, 'package.json'), 'utf8')).version, '1.7.0');
    assert.equal(
      callsA.some((c) => c.args.includes('install')),
      true,
      'must re-run cli.mjs install to restart daemon after first-rename failure'
    );

    // Case (b): first rename succeeds (repoB -> backup), second rename (stage -> repoB) throws EPERM -> must restore backup AND restart daemon
    const repoB = path.join(tmp, 'install-b');
    createFakeRepoFiles(repoB, { version: '1.7.0', prebuilt: true });
    const callsB = [];
    const execB = (bin, args, opts) => {
      if (bin === 'tar') return execTarCompat(bin, args, opts);
      callsB.push({ bin, args });
      return '{"ok":true}';
    };
    const fsFailSecond = {
      ...fs,
      renameSync(src, dst) {
        if (dst === repoB && String(src).includes('.agy-studio-stage-')) {
          const e = new Error('EPERM: failed moving extracted tree into place');
          e.code = 'EPERM';
          throw e;
        }
        return fs.renameSync(src, dst);
      },
    };
    const resB = await workerMod.runUpdateJob(
      {
        jobId: 'rename-fail-b',
        repoRoot: repoB,
        stateDir,
        platform: 'darwin',
        nodeBin: process.execPath,
        installMode: 'prebuilt',
        fromVersion: '1.7.0',
        toVersion: '1.7.1',
        targetTag: 'v1.7.1',
        archiveName: 'agy-studio-v1.7.1-macos.tar.gz',
        archiveUrl,
        sha256Url: shaUrl,
        plistPath: path.join(stateDir, 'fake.plist'),
        pidFile: path.join(stateDir, 'daemon.pid'),
        statusFile: path.join(stateDir, 'status-b.json'),
      },
      { fetchImpl: okFetch, execFileSyncFn: execB, fsImpl: fsFailSecond, tmpDir: dlTmp, sleepFn: () => {} }
    );
    assert.equal(resB.phase, 'failed');
    assert.equal(resB.rolledBack, true);
    assert.equal(fs.existsSync(repoB), true, 'backupDir must be restored to repoRoot after second-rename failure');
    assert.equal(JSON.parse(fs.readFileSync(path.join(repoB, 'package.json'), 'utf8')).version, '1.7.0');
    assert.equal(
      callsB.some((c) => c.args.includes('install')),
      true,
      'must re-run cli.mjs install to restart daemon after backup restore'
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('hashLockfileDeps ignores root package version bumps while detecting real dependency changes', () => {
  const tmp = makeTempDir('maga-lock-hash-');
  try {
    const lockA = path.join(tmp, 'lock-a.json');
    const lockB = path.join(tmp, 'lock-b.json');
    const lockC = path.join(tmp, 'lock-c.json');
    fs.writeFileSync(
      lockA,
      JSON.stringify({
        name: 'agy-studio',
        version: '1.7.0',
        lockfileVersion: 3,
        packages: {
          '': { name: 'agy-studio', version: '1.7.0', devDependencies: { esbuild: '^0.28.2' } },
          'node_modules/esbuild': { version: '0.28.2' },
        },
      }),
      'utf8'
    );
    fs.writeFileSync(
      lockB,
      JSON.stringify({
        name: 'agy-studio',
        version: '1.7.1',
        lockfileVersion: 3,
        packages: {
          '': { name: 'agy-studio', version: '1.7.1', devDependencies: { esbuild: '^0.28.2' } },
          'node_modules/esbuild': { version: '0.28.2' },
        },
      }),
      'utf8'
    );
    fs.writeFileSync(
      lockC,
      JSON.stringify({
        name: 'agy-studio',
        version: '1.7.1',
        lockfileVersion: 3,
        packages: {
          '': { name: 'agy-studio', version: '1.7.1', devDependencies: { esbuild: '^0.29.0' } },
          'node_modules/esbuild': { version: '0.29.0' },
        },
      }),
      'utf8'
    );
    assert.equal(
      workerMod.hashLockfileDeps(lockA),
      workerMod.hashLockfileDeps(lockB),
      'root version-only bump must not trigger npm ci'
    );
    assert.notEqual(
      workerMod.hashLockfileDeps(lockB),
      workerMod.hashLockfileDeps(lockC),
      'dependency version change must trigger npm ci'
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('startStudioUpdate emits preserveWithRules/preserveNoRules=false so live studio-prefs.json wins at install time', async () => {
  serviceMod.clearUpdateCheckCache();
  const tmp = makeTempDir('maga-upd-fastio-');
  const homeDir = path.join(tmp, 'home');
  const stateDir = path.join(tmp, 'state');
  const tmpWorkerDir = path.join(tmp, 'wtmp');
  const repoRoot = path.join(tmp, 'prebuilt');
  fs.mkdirSync(path.join(homeDir, '.gemini'), { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(homeDir, '.gemini', 'AGENTS.md'), '# Personal rules only\n', 'utf8');
  createFakeRepoFiles(repoRoot, { version: '1.6.0', prebuilt: true });

  const dlBase = 'https://github.com/LiWithDream/agy-studio/releases/download/v1.7.0';
  const fetchNew = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      tag_name: 'v1.7.0',
      draft: false,
      prerelease: false,
      html_url: 'https://github.com/LiWithDream/agy-studio/releases/tag/v1.7.0',
      body: '- Fast IO plugin preservation',
      assets: [
        { name: 'agy-studio-v1.7.0-macos.tar.gz', browser_download_url: `${dlBase}/agy-studio-v1.7.0-macos.tar.gz` },
        { name: 'agy-studio-v1.7.0-macos.tar.gz.sha256', browser_download_url: `${dlBase}/agy-studio-v1.7.0-macos.tar.gz.sha256` },
      ],
    }),
  });

  const runStart = async (nowVal, subDir, prefsObj) => {
    serviceMod.clearUpdateCheckCache();
    fs.mkdirSync(subDir, { recursive: true });
    if (prefsObj) fs.writeFileSync(path.join(subDir, 'studio-prefs.json'), JSON.stringify(prefsObj), 'utf8');
    const spawned = [];
    const res = await serviceMod.startStudioUpdate({}, {
      repoRoot, stateDir: subDir, home: homeDir, tmpDir: tmpWorkerDir, platform: 'darwin', nodeBin: process.execPath,
      fetchImpl: fetchNew, isPidAliveFn: () => true, now: () => nowVal, readDeployMetaFn: () => ({ present: false, meta: null }),
      spawnImpl: (bin, args, opts) => (spawned.push({ bin, args, opts }), { pid: 999992, unref: () => {} }),
    });
    assert.equal(res.ok, true);
    return JSON.parse(fs.readFileSync(spawned[0].args[1], 'utf8'));
  };

  try {
    // Never snapshot fastIoRulesEnabled into CLI override flags across absent, explicit true, or explicit false;
    // update-worker invokes plain `studio/cli.mjs install` so mid-download Settings edits survive.
    const absentJob = await runStart(200000, path.join(stateDir, 'absent'));
    assert.equal(absentJob.preserveWithRules, false);
    assert.equal(absentJob.preserveNoRules, false);

    const enabledJob = await runStart(210000, path.join(stateDir, 'enabled'), { fastIoRulesEnabled: true });
    assert.equal(enabledJob.preserveWithRules, false);
    assert.equal(enabledJob.preserveNoRules, false);

    const fastIoDir = path.join(homeDir, '.gemini', 'config', 'plugins', 'maga-fast-io');
    fs.mkdirSync(path.join(fastIoDir, 'rules'), { recursive: true });
    fs.writeFileSync(path.join(fastIoDir, 'plugin.json'), '{"name":"maga-fast-io"}\n', 'utf8');
    fs.writeFileSync(path.join(fastIoDir, 'rules', 'AGENTS.md'), '# fast-io\n', 'utf8');
    fs.writeFileSync(path.join(homeDir, '.gemini', 'AGENTS.md'), '# P\n<!-- BEGIN agy-fast-io-pruned -->\nold\n<!-- END agy-fast-io-pruned -->\n', 'utf8');
    const disabledJob = await runStart(220000, path.join(stateDir, 'disabled'), { fastIoRulesEnabled: false });
    assert.equal(disabledJob.preserveNoRules, false);
    assert.equal(disabledJob.preserveWithRules, false);

    // Verify update-worker still keeps legacy --with-rules / --no-rules flag support for old job files
    const workerSrc = fs.readFileSync(path.join(REPO, 'studio', 'daemon', 'update-worker.mjs'), 'utf8');
    assert.match(workerSrc, /if\s*\(job\.preserveWithRules\)\s*args\.push\('--with-rules'\)/);
    assert.match(workerSrc, /else\s+if\s*\(job\.preserveNoRules\)\s*args\.push\('--no-rules'\)/);
  } finally {
    serviceMod.clearUpdateCheckCache();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('update-worker win32 prebuilt bypasses ANSI tar.exe on non-ASCII paths and uses .NET ZipFile::ExtractToDirectory directly', async () => {
  const baseTmp = makeTempDir('maga-upd-nonascii-');
  const unicodeRoot = path.join(baseTmp, '测试 用户 (x64)');
  const stateDir = path.join(unicodeRoot, 'state');
  const dlTmp = path.join(unicodeRoot, 'dl-tmp');
  const winRepo = path.join(unicodeRoot, 'install-root');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(dlTmp, { recursive: true });
  try {
    createFakeRepoFiles(winRepo, { version: '1.6.0', prebuilt: true });
    const winArchiveUrl =
      'https://github.com/LiWithDream/agy-studio/releases/download/v1.7.0/agy-studio-v1.7.0-windows.zip';
    const winShaUrl = `${winArchiveUrl}.sha256`;
    const winZipBytes = Buffer.from('PK-UNICODE-ZIP');
    const winZipSha = crypto.createHash('sha256').update(winZipBytes).digest('hex');
    const calls = [];
    const mockFetch = async (url) => {
      if (url === winArchiveUrl) return { status: 200, ok: true, arrayBuffer: async () => winZipBytes };
      if (url === winShaUrl) {
        return {
          status: 200,
          ok: true,
          arrayBuffer: async () => Buffer.from(`${winZipSha}  agy-studio-v1.7.0-windows.zip\n`, 'utf8'),
        };
      }
      return { status: 404, ok: false };
    };
    const mockExec = (bin, args) => {
      calls.push({ bin, args });
      if (bin === 'tar.exe' || bin === 'tar') {
        throw new Error('tar.exe must NOT be called for non-ASCII Windows paths');
      }
      if (bin === 'powershell') {
        const m = String(args[2] || '').match(/ExtractToDirectory\('(?:''|[^'])*',\s*'((?:''|[^'])*)'\)/);
        if (m) createFakeRepoFiles(path.join(m[1].replace(/''/g, "'"), 'agy-studio-v1.7.0-windows'), { version: '1.7.0', prebuilt: true });
      }
      return '{"ok":true}';
    };
    const res = await workerMod.runUpdateJob(
      {
        jobId: 'win-nonascii',
        repoRoot: winRepo,
        stateDir,
        platform: 'win32',
        nodeBin: process.execPath,
        installMode: 'prebuilt',
        fromVersion: '1.6.0',
        toVersion: '1.7.0',
        targetTag: 'v1.7.0',
        archiveName: 'agy-studio-v1.7.0-windows.zip',
        archiveUrl: winArchiveUrl,
        sha256Url: winShaUrl,
        taskName: 'AGYStudioDaemon',
        pidFile: path.join(stateDir, 'daemon.pid'),
        stopSignalFile: path.join(stateDir, 'daemon-stop.signal'),
        statusFile: path.join(stateDir, 'update-status.json'),
      },
      { fetchImpl: mockFetch, execFileSyncFn: mockExec, tmpDir: dlTmp, sleepFn: () => {} }
    );
    assert.equal(res.phase, 'succeeded');
    assert.equal(
      calls.some((c) => c.bin === 'tar.exe' || c.bin === 'tar'),
      false,
      'must bypass tar.exe on non-ASCII Windows paths'
    );
    const psCall = calls.find((c) => c.bin === 'powershell');
    assert.ok(psCall, 'must invoke PowerShell .NET ZipFile::ExtractToDirectory');
    assert.match(String(psCall.args[2] || ''), /\$ErrorActionPreference = 'Stop'/);
    assert.match(String(psCall.args[2] || ''), /\[System\.IO\.Compression\.ZipFile\]::ExtractToDirectory\('/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(winRepo, 'package.json'), 'utf8')).version, '1.7.0');
  } finally {
    fs.rmSync(baseTmp, { recursive: true, force: true });
  }
});
