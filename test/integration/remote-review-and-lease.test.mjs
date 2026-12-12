/**
 * AGY Studio Remote Control — Review Security (Artifacts, Git Diff, UX, Error Steps) & Bridge Tap Lease Tests
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const req = createRequire(import.meta.url);
const { DatabaseSync } = req('node:sqlite');

const bridgeMod = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'remote-bridge.mjs')).href);
const configMod = await import(pathToFileURL(path.join(REPO, 'remote', 'gateway', 'config.mjs')).href);
const { attachedTargets, runtimeState } = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'env.mjs')).href);

function runGit(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'AGY Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'AGY Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    },
  }).trim();
}

function makeHost(id, { token = 'test-tap-rpc-token-0001', navGen = 0, ctxId = 10, sessionId = 'sess-1' } = {}) {
  return {
    id,
    type: 'page',
    hostConfirmed: true,
    navGen,
    trustedContextId: ctxId,
    rpcToken: token,
    rpcSessionId: sessionId,
    ws: { readyState: 1 },
    _remoteCapAt: 0,
  };
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function udsRpcCall(sockPath, method, params = {}, udsToken = '') {
  return new Promise((resolve, reject) => {
    const client = net.createConnection(sockPath);
    let buf = '';
    const timer = setTimeout(() => {
      client.destroy();
      reject(new Error(`uds_timeout:${method}`));
    }, 5000);
    client.on('connect', () => {
      const payload = { id: 1, method, params, ...(udsToken ? { udsToken } : {}) };
      client.write(`${JSON.stringify(payload)}\n`);
    });
    client.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const idx = buf.indexOf('\n');
      if (idx !== -1) {
        const line = buf.slice(0, idx).trim();
        clearTimeout(timer);
        client.end();
        resolve(JSON.parse(line));
      }
    });
    client.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

test('artifacts-bridge: lists/reads Markdown artifacts safely, blocks traversal/symlinks/non-md, truncates at cap', async () => {
  const mod = await import(pathToFileURL(path.join(REPO, 'core/daemon/remote/artifacts-bridge.mjs')).href);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'maga-art-'));
  try {
    const brainDir = path.join(tmpRoot, 'brain');
    const cid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const convoDir = path.join(brainDir, cid);
    const outsideDir = path.join(tmpRoot, 'outside');
    fs.mkdirSync(convoDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    fs.writeFileSync(path.join(convoDir, 'implementation_plan.md'), '# Next Phase Plan\n\nBody text.\n', 'utf8');
    fs.writeFileSync(path.join(convoDir, 'walkthrough.md'), '# Walkthrough\n\nAll green.\n', 'utf8');
    fs.writeFileSync(path.join(convoDir, 'notes.txt'), 'not markdown', 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'secret.md'), '# SECRET\nleaked\n', 'utf8');
    try {
      fs.symlinkSync(path.join(outsideDir, 'secret.md'), path.join(convoDir, 'escape.md'));
    } catch {}

    const listRes = mod.listConversationArtifacts(cid, { brainDir });
    assert.equal(listRes.ok, true);
    assert.deepEqual(
      listRes.artifacts.map((a) => a.name),
      ['implementation_plan.md', 'walkthrough.md']
    );
    assert.equal(listRes.artifacts[0].kind, 'plan');
    assert.equal(listRes.artifacts[0].title, 'Next Phase Plan');
    assert.equal(listRes.artifacts[1].kind, 'walkthrough');

    const readOk = mod.readConversationArtifact(cid, 'implementation_plan.md', { brainDir });
    assert.equal(readOk.ok, true);
    assert.equal(readOk.truncated, false);
    assert.match(readOk.content, /Next Phase Plan/);

    // Truncation enforcement
    fs.writeFileSync(path.join(convoDir, 'big.md'), `# Big\n${'x'.repeat(2048)}`, 'utf8');
    const readTrunc = mod.readConversationArtifact(cid, 'big.md', { brainDir, maxBytes: 256 });
    assert.equal(readTrunc.truncated, true);
    assert.equal(Buffer.byteLength(readTrunc.content, 'utf8'), 256);

    // Traversal, non-md, symlink, invalid cid
    assert.throws(() => mod.readConversationArtifact(cid, '../outside/secret.md', { brainDir }), /invalid_artifact_name/);
    assert.throws(() => mod.readConversationArtifact(cid, 'notes.txt', { brainDir }), /invalid_artifact_name/);
    assert.throws(() => mod.readConversationArtifact('not-a-uuid', 'implementation_plan.md', { brainDir }), /invalid_cascade_id/);
    if (fs.existsSync(path.join(convoDir, 'escape.md'))) {
      assert.throws(() => mod.readConversationArtifact(cid, 'escape.md', { brainDir }), /artifact_path_forbidden/);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('git-bridge: enforces repo secret denylist, git flag injection defense, deleted-file ENOENT ancestor check & commit rename filtering', async () => {
  const mod = await import(pathToFileURL(path.join(REPO, 'core/daemon/remote/git-bridge.mjs')).href);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'maga-gitb-'));
  try {
    // 1. Sensitive path classifier unit checks
    for (const bad of [
      '.env',
      '.env.local',
      'config/.env.production',
      'certs/server.pem',
      'tls/private.key',
      'android/release.keystore',
      'foo/my_secret_config.json',
      'credentials.yaml',
      '.npmrc',
      '.netrc',
      '.pypirc',
      '.git-credentials',
      'id_rsa',
      'id_ed25519.pub',
      'notify.json',
      'local.properties',
      '.aws/config',
    ]) {
      assert.equal(mod.isSensitiveRepoPath(bad), true, `expected sensitive: ${bad}`);
    }
    for (const ok of ['src/app.mjs', 'src/token-counter.mjs', 'README.md', 'package.json']) {
      assert.equal(mod.isSensitiveRepoPath(ok), false, `expected non-sensitive: ${ok}`);
    }

    // 2. Real local git repo tests
    const repoDir = path.join(tmpRoot, 'demo-repo');
    const nativeProjectsDir = path.join(tmpRoot, 'native-projects');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(nativeProjectsDir, { recursive: true });
    fs.writeFileSync(
      path.join(nativeProjectsDir, 'proj-demo.json'),
      JSON.stringify({ id: 'proj-demo', name: 'Demo Repo', folderUris: [pathToFileURL(repoDir).href] }),
      'utf8'
    );

    runGit(repoDir, ['init', '-b', 'main']);
    fs.writeFileSync(path.join(repoDir, 'app.mjs'), 'export const v = 1;\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'gone.mjs'), 'export const old = true;\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, '.env'), 'API_KEY=super-secret-value\n', 'utf8');
    runGit(repoDir, ['add', 'app.mjs', 'gone.mjs', '.env']);
    runGit(repoDir, ['commit', '-m', 'init']);

    // Commit 2: rename .env -> harmless.txt + edit app.mjs
    runGit(repoDir, ['mv', '.env', 'harmless.txt']);
    fs.writeFileSync(path.join(repoDir, 'app.mjs'), 'export const v = 2;\n', 'utf8');
    runGit(repoDir, ['add', 'app.mjs']);
    runGit(repoDir, ['commit', '-m', 'rename env and bump app']);
    const renameCommit = runGit(repoDir, ['rev-parse', 'HEAD']);

    // Working tree: modify app.mjs, delete gone.mjs, add untracked new.mjs & .env.local
    fs.writeFileSync(path.join(repoDir, 'app.mjs'), 'export const v = 3;\n', 'utf8');
    fs.rmSync(path.join(repoDir, 'gone.mjs'));
    fs.writeFileSync(path.join(repoDir, 'new.mjs'), 'export const added = 42;\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, '.env.local'), 'TOKEN=dont-leak\n', 'utf8');

    const opts = { nativeProjectsDir, authorizedDirs: [repoDir] };
    const status = await mod.getRemoteProjectGitStatus({ projectId: 'proj-demo' }, opts);
    assert.equal(status.ok, true);
    assert.equal(status.branch, 'main');
    const envEntry = status.dirtyFiles.find((f) => f.path === '.env.local');
    assert.equal(envEntry?.sensitive, true);
    assert.ok(status.dirtyFiles.find((f) => f.path === 'app.mjs'));
    assert.ok(status.dirtyFiles.find((f) => f.path === 'gone.mjs' && f.status === 'D'));

    // Working tree diff for normal, deleted (ENOENT), and untracked files
    const diffApp = await mod.getRemoteGitDiff({ projectId: 'proj-demo', filePath: 'app.mjs' }, opts);
    assert.equal(diffApp.ok, true);
    assert.match(diffApp.diff, /-export const v = 2;/);
    assert.match(diffApp.diff, /\+export const v = 3;/);

    const diffDeleted = await mod.getRemoteGitDiff({ projectId: 'proj-demo', filePath: 'gone.mjs' }, opts);
    assert.equal(diffDeleted.ok, true);
    assert.match(diffDeleted.diff, /-export const old = true;/);

    const diffNew = await mod.getRemoteGitDiff({ projectId: 'proj-demo', filePath: 'new.mjs' }, opts);
    assert.equal(diffNew.ok, true);
    assert.match(diffNew.diff, /\+export const added = 42;/);

    // Block sensitive file, flag injection, traversal, bad commit hash
    await assert.rejects(
      () => mod.getRemoteGitDiff({ projectId: 'proj-demo', filePath: '.env.local' }, opts),
      /sensitive_file_blocked/
    );
    await assert.rejects(
      () => mod.getRemoteGitDiff({ projectId: 'proj-demo', filePath: '--output=/tmp/pwn' }, opts),
      /invalid_file_path/
    );
    await assert.rejects(
      () => mod.getRemoteGitDiff({ projectId: 'proj-demo', filePath: '../outside.txt' }, opts),
      /invalid_file_path/
    );
    await assert.rejects(
      () => mod.getRemoteGitDiff({ projectId: 'proj-demo', commitHash: '--output=/tmp/pwn' }, opts),
      /invalid_commit_hash/
    );

    // Commit file list strips sensitive rename (.env -> harmless.txt) and blocks diffing it!
    const commitList = await mod.getRemoteGitDiff({ projectId: 'proj-demo', commitHash: renameCommit }, opts);
    assert.equal(commitList.mode, 'commit_files');
    const renamedEntry = commitList.files.find((f) => f.path === 'harmless.txt');
    assert.equal(renamedEntry?.sensitive, true, 'rename from .env must be marked sensitive');
    await assert.rejects(
      () => mod.getRemoteGitDiff({ projectId: 'proj-demo', commitHash: renameCommit, filePath: 'harmless.txt' }, opts),
      /sensitive_file_blocked/
    );

    // Normal file inside the same commit IS readable
    const commitAppDiff = await mod.getRemoteGitDiff(
      { projectId: 'proj-demo', commitHash: renameCommit, filePath: 'app.mjs' },
      opts
    );
    assert.equal(commitAppDiff.ok, true);
    assert.match(commitAppDiff.diff, /\+export const v = 2;/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Phase 0 helpers & PWA search/slashCommands: cold-start compact fallback, dynamic skills & branch/project search', async () => {
  const helpers = await import(pathToFileURL(path.join(REPO, 'user/src/modules/remote-tap-helpers.mjs')).href);
  const uiHelpers = await import(pathToFileURL(path.join(REPO, 'remote/pwa/src/ui-helpers.mjs')).href);

  // Cold-start /compact without mounted composer slashCommandItems still encodes canonical SlashCommandScopeItem
  const builtCompact = helpers.buildMessageItemsWithSlashCommands('/compact', []);
  assert.equal(builtCompact.matchedSlash, 'compact');
  assert.equal(builtCompact.items[0].chunk.value.scopeItem.case, 'slashCommand');
  assert.equal(builtCompact.items[0].chunk.value.scopeItem.value.info.name, 'compact');

  // Dynamic skills sanitization
  const cmds = helpers.sanitizeSlashCommands([
    { info: { name: 'compact', type: 1 } },
    { info: { name: 'release-review', type: 2, description: 'Run pre-release review & audit' } },
    { info: { name: '../bad', type: 2 } },
  ]);
  assert.equal(cmds.length, 2);
  assert.equal(cmds[0].trailingSpace, false);
  assert.equal(cmds[1].cmd, '/release-review');
  assert.equal(cmds[1].kind, 'skill');
  assert.equal(cmds[1].trailingSpace, true);

  // Branch & project name search in filterConversations
  const filteredByBranch = uiHelpers.filterConversations({
    conversations: [
      { id: 'c-1', title: 'Alpha Chat', summary: '', status: 'IDLE', lastModifiedTime: 200 },
      { id: 'c-2', title: 'Beta Chat', summary: '', status: 'IDLE', lastModifiedTime: 100 },
    ],
    searchQuery: 'feat/remote-phase0',
    filter: 'all',
    includeSubagents: false,
    selectedProjectId: '',
    studioOverview: {
      projects: [{ id: 'p-1', name: 'AGY Studio' }],
      worktreeByCid: { 'c-2': { branch: 'feat/remote-phase0', repoName: 'MAGA', projectId: 'p-1' } },
    },
  });
  assert.deepEqual(
    filteredByBranch.map((c) => c.id),
    ['c-2']
  );

  // Legacy DOM fallback when lsClient lacks sendUserCascadeMessage still preserves requireEmptyDraft: true
  const tapMod = await import(pathToFileURL(path.join(REPO, 'user/src/modules/remote-tap.mjs')).href);
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const domCalls = [];
  const cid = '11111111-2222-4333-8444-555555555555';
  const otherCid = '22222222-2222-4333-8444-555555555555';
  try {
    globalThis.window = {
      location: { pathname: `/c/${cid}` },
      __agClaudeUxBridge: {
        triggerConversationCompact: async (arg) => {
          domCalls.push(arg);
          return true;
        },
      },
    };
    globalThis.document = {
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    const tap = tapMod.createRemoteTapModule({ state: { disposed: false }, hooks: {} });
    const bgRes = await globalThis.window.__agRemoteTap.invoke('convo.compact', { cascadeId: otherCid });
    assert.equal(bgRes.error, 'compact_requires_active_pane');
    const actRes = await globalThis.window.__agRemoteTap.invoke('convo.compact', { cascadeId: cid });
    assert.equal(actRes.ok, true);
    assert.equal(actRes.mode, 'dom');
    assert.deepEqual(domCalls, [{ expectedCid: cid, requireEmptyDraft: true }]);
    tap.dispose();
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  }
});

test('git-bridge: preserves mixed-case shortPath/repoName, authorizes live linked worktrees, and falls back deleted worktreePath to authorized repoRoot', async () => {
  const mod = await import(pathToFileURL(path.join(REPO, 'core/daemon/remote/git-bridge.mjs')).href);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'maga-gitb-wt-'));
  try {
    const repoDir = path.join(tmpRoot, 'MixedCaseRepo');
    const wtBase = path.join(tmpRoot, 'MixedCaseRepo-wt');
    const activeWtDir = path.join(wtBase, 'feat-live');
    const deletedWtDir = path.join(wtBase, 'feat-cleaned');
    const outsideRepoDir = path.join(tmpRoot, 'UnauthorizedOutsideRepo');
    const nativeProjectsDir = path.join(tmpRoot, 'native-projects');
    const convWtDir = path.join(tmpRoot, 'conv-wt');

    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(wtBase, { recursive: true });
    fs.mkdirSync(outsideRepoDir, { recursive: true });
    fs.mkdirSync(nativeProjectsDir, { recursive: true });
    fs.mkdirSync(convWtDir, { recursive: true });

    runGit(repoDir, ['init', '-b', 'main']);
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# MixedCaseRepo\n', 'utf8');
    runGit(repoDir, ['add', 'README.md']);
    runGit(repoDir, ['commit', '-m', 'init']);
    runGit(repoDir, ['worktree', 'add', '-b', 'feat/live', activeWtDir]);

    runGit(outsideRepoDir, ['init', '-b', 'main']);
    fs.writeFileSync(path.join(outsideRepoDir, 'secret.txt'), 'nope\n', 'utf8');
    runGit(outsideRepoDir, ['add', 'secret.txt']);
    runGit(outsideRepoDir, ['commit', '-m', 'outside init']);

    fs.writeFileSync(
      path.join(nativeProjectsDir, 'proj-mixed.json'),
      JSON.stringify({ id: 'proj-mixed', name: 'MixedCaseRepo', folderUris: [pathToFileURL(repoDir).href] }),
      'utf8'
    );

    const activeWtCid = 'aaaaaaaa-1111-4111-8111-111111111111';
    const deletedWtCid = 'bbbbbbbb-2222-4222-8222-222222222222';
    const unauthCid = 'cccccccc-3333-4333-8333-333333333333';

    fs.writeFileSync(
      path.join(convWtDir, `${activeWtCid}.json`),
      JSON.stringify({ worktreePath: activeWtDir, repoRoot: repoDir, branch: 'feat/live' }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(convWtDir, `${deletedWtCid}.json`),
      JSON.stringify({ worktreePath: deletedWtDir, repoRoot: repoDir, branch: 'feat/cleaned' }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(convWtDir, `${unauthCid}.json`),
      JSON.stringify({ worktreePath: path.join(wtBase, 'gone-unauth'), repoRoot: outsideRepoDir, branch: 'feat/unauth' }),
      'utf8'
    );

    const opts = { nativeProjectsDir, authorizedDirs: [repoDir], convWtDir };

    // 1. Live linked worktree resolves without needing explicit authorizedWorktreeRoots override
    const liveStatus = await mod.getRemoteProjectGitStatus({ cascadeId: activeWtCid }, opts);
    assert.equal(liveStatus.ok, true);
    assert.equal(liveStatus.branch, 'feat/live');
    assert.equal(liveStatus.repoName, 'MixedCaseRepo');
    assert.ok(
      liveStatus.shortPath.includes('MixedCaseRepo'),
      `expected mixed-case shortPath, got: ${liveStatus.shortPath}`
    );

    // 2. Deleted worktree falls back to authorized repoRoot and preserves mixed case
    const cleanedStatus = await mod.getRemoteProjectGitStatus({ cascadeId: deletedWtCid }, opts);
    assert.equal(cleanedStatus.ok, true);
    assert.equal(cleanedStatus.branch, 'main');
    assert.equal(cleanedStatus.repoName, 'MixedCaseRepo');
    assert.ok(cleanedStatus.shortPath.endsWith('MixedCaseRepo'));

    // 3. Deleted worktree pointing to unauthorized repoRoot still enforces auth root boundary
    await assert.rejects(
      () => mod.getRemoteProjectGitStatus({ cascadeId: unauthCid }, opts),
      /project_not_authorized/
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('error step extraction: remote-tap-helpers reads val.error.* and disk-fallback decodes protobuf 24.3.2 message', async () => {
  const helpers = await import(pathToFileURL(path.join(REPO, 'user/src/modules/remote-tap-helpers.mjs')).href);
  const diskMod = await import(pathToFileURL(path.join(REPO, 'core/daemon/remote/disk-fallback.mjs')).href);

  // 1. Live tap helper extraction from val.error.*
  const rec = helpers.extractStepRecord(
    {
      type: 'CORTEX_STEP_TYPE_ERROR_MESSAGE',
      status: 'CORTEX_STEP_STATUS_DONE',
      step: {
        case: 'errorMessage',
        value: {
          error: {
            shortError: 'API error (attempt 1): stream reading error: unexpected EOF',
            userErrorMessage: 'API error (attempt 2): stream reading error: unexpected EOF',
          },
        },
      },
    },
    66
  );
  assert.equal(rec.type, 'ERROR_MESSAGE');
  assert.match(rec.text, /API error \(attempt 2\): stream reading error: unexpected EOF/);
  assert.ok(rec.error?.userErrorMessage);

  // 2. Disk fallback protobuf decode of step_type=17 -> field 24.3.2
  const encodeVarint = (n) => {
    const bytes = [];
    let v = n >>> 0;
    while (v >= 0x80) {
      bytes.push((v & 0x7f) | 0x80);
      v >>>= 7;
    }
    bytes.push(v);
    return Buffer.from(bytes);
  };
  const encodeLen = (fieldNum, payload) => {
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
    return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(buf.length), buf]);
  };
  const msg24 = encodeLen(3, encodeLen(2, 'API error (attempt 1): Post "https://example.invalid": unexpected EOF'));
  const stepPayload = encodeLen(24, msg24);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'maga-errpb-'));
  try {
    const convDir = path.join(tmpRoot, 'conversations');
    fs.mkdirSync(convDir, { recursive: true });
    const cid = 'dddddddd-1111-4111-8111-111111111111';
    const db = new DatabaseSync(path.join(convDir, `${cid}.db`));
    db.exec(
      'CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, error_details BLOB, metadata BLOB, step_payload BLOB);'
    );
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?, ?)').run(66, 17, 3, Buffer.alloc(0), Buffer.alloc(0), stepPayload);
    db.close();

    const snap = diskMod.readConversationSnapshotFromDisk(cid, { antigravityDir: tmpRoot });
    assert.equal(snap?.source, 'disk');
    assert.equal(snap.steps.length, 1);
    assert.equal(snap.steps[0].type, 'ERROR_MESSAGE');
    assert.match(snap.steps[0].text, /unexpected EOF/);
    assert.match(snap.steps[0].error?.message || '', /unexpected EOF/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('active tap with periodic valid events performs 0 getCapabilities() probes across 5 minutes', async () => {
  let nowMs = 1_000_000;
  const hostA = makeHost('host-a', { token: 'test-tap-token-a' });
  const hostB = makeHost('host-b', { token: 'test-tap-token-b' });
  const hosts = [hostA];
  const calls = [];

  const state = { watchedStreams: new Map() };
  const ctrl = bridgeMod.createTapLeaseController({
    state,
    bridgeId: 1,
    getConfirmedHosts: () => hosts,
    evalOnHost: async (entry, expr) => {
      calls.push({ id: entry.id, expr, ts: nowMs });
      if (expr.includes('.enable(')) return { ok: true, value: { ok: true, active: true } };
      if (expr.includes('.getCapabilities()')) return { ok: true, value: { ok: true, tapActive: true } };
      return { ok: true, value: { ok: true } };
    },
    now: () => nowMs,
    random: () => 0,
    tapHealthyLeaseMs: 60_000,
  });

  const res = await ctrl.setDesiredActive(true);
  assert.equal(res.ok, true);
  assert.equal(res.tapEnabledOnHost, true);
  assert.equal(state.tapState, 'active');
  assert.equal(state.tapActive, true);
  assert.equal(state.tapLeaseUntil, nowMs + 60_000);

  // Activity from non-active host must NOT renew lease
  nowMs += 10_000;
  assert.equal(ctrl.noteTapActivity(hostB), false);
  assert.equal(state.tapLeaseUntil, 1_060_000);

  // Advance 5 full minutes in 2s ticks (150 ticks), receiving valid activity every 30s
  const startMs = nowMs;
  for (let step = 1; step <= 150; step += 1) {
    nowMs = startMs + step * 2_000;
    if (step % 15 === 0) {
      assert.equal(ctrl.noteTapActivity(hostA), true);
    }
    const didWork = await ctrl.tick();
    assert.equal(didWork, false);
  }

  const capProbes = calls.filter((c) => c.expr.includes('getCapabilities'));
  const enables = calls.filter((c) => c.expr.includes('.enable('));
  assert.equal(capProbes.length, 0, 'zero getCapabilities probes while events keep renewing 60s lease');
  assert.equal(enables.length, 1);
  assert.equal(state.tapState, 'active');
});

test('idle active tap performs at most 1 getCapabilities() probe per 60s lease window and recovers if probe sees tap inactive', async () => {
  let nowMs = 2_000_000;
  const hostA = makeHost('host-idle', { token: 'test-tap-token-idle' });
  const hosts = [hostA];
  let hostTapActive = true;
  const calls = [];
  const broadcasts = [];
  const cid = '11111111-1111-4111-8111-111111111111';

  const state = { watchedStreams: new Map([[cid, { owners: new Set(['c1']), pending: false }]]) };
  const ctrl = bridgeMod.createTapLeaseController({
    state,
    bridgeId: 2,
    getConfirmedHosts: () => hosts,
    evalOnHost: async (entry, expr) => {
      calls.push({ id: entry.id, expr, ts: nowMs });
      if (expr.includes('.enable(')) {
        hostTapActive = true;
        return { ok: true, value: { ok: true, active: true } };
      }
      if (expr.includes('.getCapabilities()')) {
        return { ok: true, value: { ok: true, tapActive: hostTapActive } };
      }
      if (expr.includes('.watch(')) return { ok: true, value: { ok: true, watching: true } };
      return { ok: true, value: { ok: true } };
    },
    onBroadcastHostStatus: (p) => broadcasts.push(p),
    now: () => nowMs,
    random: () => 0,
    tapHealthyLeaseMs: 60_000,
  });

  await ctrl.setDesiredActive(true);
  assert.equal(state.tapState, 'active');
  assert.equal(calls.filter((c) => c.expr.includes('.watch(')).length, 1);

  // 5 minutes (150 x 2s ticks) completely idle
  for (let step = 1; step <= 150; step += 1) {
    nowMs += 2_000;
    await ctrl.tick();
  }

  const capProbes = calls.filter((c) => c.expr.includes('getCapabilities'));
  assert.equal(capProbes.length, 5, 'at most 1 probe per 60s across 5 idle minutes (down from 150)');
  assert.deepEqual(
    capProbes.map((c) => c.ts - 2_000_000),
    [60_000, 120_000, 180_000, 240_000, 300_000]
  );

  // Simulate silent tap loss on host -> next lease expiry probe triggers immediate re-enable + watch replay
  hostTapActive = false;
  nowMs += 60_000;
  await ctrl.tick();

  assert.equal(state.tapState, 'active');
  assert.equal(state.tapActive, true);
  assert.equal(calls.filter((c) => c.expr.includes('.enable(')).length, 2);
  assert.equal(calls.filter((c) => c.expr.includes('.watch(')).length, 2);
  assert.equal(broadcasts.at(-1)?.tapActive, true);
});

test('only 1 enable runs in flight under concurrent triggers and watch replay honors pending/skipped watches', async () => {
  let nowMs = 3_000_000;
  const hostA = makeHost('host-conc', { token: 'test-tap-token-conc' });
  const hosts = [hostA];
  const enableGate = createDeferred();
  let activeEnables = 0;
  let maxConcurrentEnables = 0;
  let enableCount = 0;
  const watchedCids = [];

  const cidOwned = '22222222-2222-4222-8222-222222222221';
  const cidPending = '22222222-2222-4222-8222-222222222222';
  const cidSkip = '22222222-2222-4222-8222-222222222223';

  const state = {
    watchedStreams: new Map([
      [cidOwned, { owners: new Set(['c1']), pending: false }],
      [cidPending, { owners: new Set(['c2']), pending: true }],
      [cidSkip, { owners: new Set(['c3']), pending: false }],
    ]),
  };

  const ctrl = bridgeMod.createTapLeaseController({
    state,
    bridgeId: 3,
    getConfirmedHosts: () => hosts,
    evalOnHost: async (_entry, expr) => {
      if (expr.includes('.enable(')) {
        enableCount += 1;
        activeEnables += 1;
        maxConcurrentEnables = Math.max(maxConcurrentEnables, activeEnables);
        await enableGate.promise;
        activeEnables -= 1;
        return { ok: true, value: { ok: true, active: true } };
      }
      if (expr.includes('.watch(')) {
        const m = expr.match(/watch\("([^"]+)"\)/);
        if (m) watchedCids.push(m[1]);
        return { ok: true, value: { ok: true, watching: true } };
      }
      return { ok: true, value: { ok: true } };
    },
    now: () => nowMs,
    random: () => 0,
  });

  // Fire 3 concurrent enable triggers + 2 concurrent ticks while enable is mid-flight
  const p1 = ctrl.setDesiredActive(true, { skipWatchCid: cidSkip });
  const p2 = ctrl.setDesiredActive(true);
  const p3 = ctrl.setDesiredActive(true);
  const t1 = ctrl.tick();
  const t2 = ctrl.tick();

  assert.equal(state.tapState, 'enabling');
  assert.equal(enableCount, 1);

  enableGate.resolve();
  const [r1, r2, r3, tw1, tw2] = await Promise.all([p1, p2, p3, t1, t2]);

  assert.equal(maxConcurrentEnables, 1);
  assert.equal(enableCount, 1);
  assert.equal(tw1, false);
  assert.equal(tw2, false);
  assert.equal(r1.tapEnabledOnHost, true);
  assert.equal(r2.tapEnabledOnHost, true);
  assert.equal(r3.tapEnabledOnHost, true);
  assert.deepEqual(watchedCids, [cidOwned], 'only non-pending, non-skipped owned watch replayed once');
});

test('disable arriving mid-enable serializes cleanup disable and never publishes stale tapActive: true', async () => {
  let nowMs = 4_000_000;
  const hostA = makeHost('host-race', { token: 'test-tap-token-race' });
  const hosts = [hostA];
  const enableGate = createDeferred();
  const trace = [];
  const broadcasts = [];
  const observedTapActiveValues = [];

  const rawState = {
    watchedStreams: new Map([['33333333-3333-4333-8333-333333333333', { owners: new Set(['c1']), pending: false }]]),
  };
  let tapActiveBacking = false;
  Object.defineProperty(rawState, 'tapActive', {
    enumerable: true,
    configurable: true,
    get: () => tapActiveBacking,
    set: (v) => {
      tapActiveBacking = Boolean(v);
      observedTapActiveValues.push(tapActiveBacking);
    },
  });

  const ctrl = bridgeMod.createTapLeaseController({
    state: rawState,
    bridgeId: 4,
    getConfirmedHosts: () => hosts,
    evalOnHost: async (_entry, expr) => {
      if (expr.includes('.enable(')) {
        trace.push('enable:start');
        await enableGate.promise;
        trace.push('enable:end');
        return { ok: true, value: { ok: true, active: true } };
      }
      if (expr.includes('.disable()')) {
        trace.push('disable:start');
        await Promise.resolve();
        trace.push('disable:end');
        return { ok: true, value: { ok: true, active: false } };
      }
      if (expr.includes('.watch(')) {
        trace.push('watch');
        return { ok: true, value: { ok: true } };
      }
      return { ok: true, value: { ok: true } };
    },
    onBroadcastHostStatus: (p) => broadcasts.push(p),
    now: () => nowMs,
    random: () => 0,
  });

  const enablePromise = ctrl.setDesiredActive(true);
  assert.equal(rawState.tapState, 'enabling');
  assert.deepEqual(trace, ['enable:start']);

  // Disable arrives while enable is still suspended on host
  const disablePromise = ctrl.setDesiredActive(false);
  assert.equal(rawState.tapState, 'off');
  assert.equal(rawState.tapActive, false);
  assert.equal(rawState.tapDesiredActive, false);
  // Disable must NOT overlap enable
  assert.deepEqual(trace, ['enable:start']);

  enableGate.resolve();
  const [enRes, disRes] = await Promise.all([enablePromise, disablePromise]);

  assert.equal(disRes.ok, true);
  assert.equal(disRes.active, false);
  assert.equal(enRes.tapEnabledOnHost, false);
  assert.equal(rawState.tapState, 'off');
  assert.equal(rawState.tapActive, false);
  assert.equal(observedTapActiveValues.includes(true), false, 'must NEVER publish stale tapActive: true');
  assert.equal(broadcasts.some((b) => b.tapActive === true), false, 'must NEVER broadcast stale tapActive: true');
  assert.deepEqual(trace, ['enable:start', 'enable:end', 'disable:start', 'disable:end']);
});

test('disable arriving mid-probe aborts lease renewal and serializes cleanup disable', async () => {
  let nowMs = 4_500_000;
  const hostA = makeHost('host-probe-race', { token: 'test-tap-token-pr' });
  const hosts = [hostA];
  const probeGate = createDeferred();
  const trace = [];
  const state = { watchedStreams: new Map() };

  const ctrl = bridgeMod.createTapLeaseController({
    state,
    bridgeId: 45,
    getConfirmedHosts: () => hosts,
    evalOnHost: async (_entry, expr) => {
      if (expr.includes('.enable(')) {
        trace.push('enable');
        return { ok: true, value: { ok: true, active: true } };
      }
      if (expr.includes('.getCapabilities()')) {
        trace.push('probe:start');
        await probeGate.promise;
        trace.push('probe:end');
        return { ok: true, value: { ok: true, tapActive: true } };
      }
      if (expr.includes('.disable()')) {
        trace.push('disable');
        return { ok: true, value: { ok: true, active: false } };
      }
      return { ok: true, value: { ok: true } };
    },
    now: () => nowMs,
    random: () => 0,
    tapHealthyLeaseMs: 60_000,
  });

  await ctrl.setDesiredActive(true);
  assert.equal(state.tapState, 'active');

  nowMs += 60_000;
  const tickP = ctrl.tick();
  assert.deepEqual(trace, ['enable', 'probe:start']);

  const disP = ctrl.setDesiredActive(false);
  probeGate.resolve();
  await Promise.all([tickP, disP]);

  assert.equal(state.tapState, 'off');
  assert.equal(state.tapActive, false);
  assert.equal(state.tapLeaseUntil, 0);
  assert.deepEqual(trace, ['enable', 'probe:start', 'probe:end', 'disable']);
});

test('reload, reinjection, failover, watch failure wake controller immediately and backoff follows 2s->4s->8s->10s with bounded jitter', async () => {
  let nowMs = 5_000_000;
  const cid = '44444444-4444-4444-8444-444444444444';
  const hostA = makeHost('host-a', { token: 'test-tok-a-1', navGen: 0, ctxId: 10 });
  const hostB = makeHost('host-b', { token: 'test-tok-b-1', navGen: 0, ctxId: 20 });
  let hosts = [hostA];
  let failEnable = false;
  let randVal = 1.0; // max bounded jitter
  const calls = [];
  const broadcasts = [];
  const state = { watchedStreams: new Map([[cid, { owners: new Set(['c1']), pending: false }]]) };

  const ctrl = bridgeMod.createTapLeaseController({
    state,
    bridgeId: 5,
    getConfirmedHosts: () => hosts,
    resolvePrimaryHost: async () => hosts[0] || null,
    evalOnHost: async (entry, expr) => {
      calls.push({ id: entry.id, token: entry.rpcToken, expr, ts: nowMs });
      if (expr.includes('.enable(')) {
        if (failEnable) return { ok: false, error: 'store_unavailable' };
        return { ok: true, value: { ok: true, active: true } };
      }
      if (expr.includes('.watch(')) return { ok: true, value: { ok: true, watching: true } };
      return { ok: true, value: { ok: true } };
    },
    onBroadcastHostStatus: (p) => broadcasts.push(p),
    now: () => nowMs,
    random: () => randVal,
    tapHealthyLeaseMs: 60_000,
  });

  // 1. Enable on hostA
  await ctrl.setDesiredActive(true);
  assert.equal(state.tapState, 'active');
  assert.equal(state.activeTapTargetId, 'host-a');

  // 2. Host reload: close -> waitingForHost -> re-inject with new navGen/token/ctx -> auto re-enable without new client!
  hostA.hostConfirmed = false;
  hosts = [];
  ctrl.onHostTargetClosed(hostA);
  assert.equal(state.tapState, 'waitingForHost');
  assert.equal(state.tapActive, false);
  assert.equal(broadcasts.at(-1)?.hostAttached, false);

  hostA.hostConfirmed = true;
  hostA.navGen = 1;
  hostA.trustedContextId = 11;
  hostA.rpcToken = 'test-tok-a-2';
  hosts = [hostA];
  await ctrl.onHostTargetInjected(hostA);

  assert.equal(state.tapState, 'active');
  assert.equal(state.tapActive, true);
  assert.equal(calls.filter((c) => c.expr.includes('.enable(') && c.token === 'test-tok-a-2').length, 1);
  assert.equal(calls.filter((c) => c.expr.includes('.watch(')).length, 2, 'replayed watch on reload');
  assert.equal(broadcasts.at(-1)?.tapActive, true);

  // 3. Same-context bundle reinjection (no close) -> immediately re-enables!
  await ctrl.onHostTargetInjected(hostA);
  assert.equal(state.tapState, 'active');
  assert.equal(calls.filter((c) => c.expr.includes('.enable(')).length, 3);
  assert.equal(calls.filter((c) => c.expr.includes('.watch(')).length, 3);

  // 4. Multi-window failover: close hostA while hostB attached -> auto switches to hostB!
  hosts = [hostB];
  hostA.hostConfirmed = false;
  await ctrl.onHostTargetClosed(hostA);
  assert.equal(state.tapState, 'active');
  assert.equal(state.activeTapTargetId, 'host-b');
  assert.equal(calls.filter((c) => c.id === 'host-b' && c.expr.includes('.enable(')).length, 1);
  assert.equal(calls.filter((c) => c.id === 'host-b' && c.expr.includes('.watch(')).length, 1);

  // 5. Explicit watch failure + exponential backoff (2s -> 4s -> 8s -> 10s with bounded jitter)
  failEnable = true;
  await ctrl.notifyWatchFailure(hostB, 'tap_not_active');
  assert.equal(state.tapState, 'retryWait');
  assert.equal(state.tapRetryBackoffMs, 2000);
  // Bounded jitter with random=1.0: 2000 + min(1000, 2000*0.2=400) = 2400
  assert.equal(state.tapRetryNextAt - nowMs, 2400);

  // Tick before backoff expires -> 0 CDP calls
  const beforeCount = calls.length;
  nowMs += 2000;
  assert.equal(await ctrl.tick(), false);
  assert.equal(calls.length, beforeCount);

  // Advance past 2400 -> 2nd failure -> base 4000 + jitter 800 = 4800
  nowMs += 400;
  assert.equal(await ctrl.tick(), true);
  assert.equal(state.tapRetryBackoffMs, 4000);
  assert.equal(state.tapRetryNextAt - nowMs, 4800);

  // Advance past 4800 -> 3rd failure -> base 8000 + jitter 1000 (capped) = 9000
  nowMs += 4800;
  assert.equal(await ctrl.tick(), true);
  assert.equal(state.tapRetryBackoffMs, 8000);
  assert.equal(state.tapRetryNextAt - nowMs, 9000);

  // Advance past 9000 -> 4th failure -> base 10000 + jitter 1000 = 11000
  nowMs += 9000;
  assert.equal(await ctrl.tick(), true);
  assert.equal(state.tapRetryBackoffMs, 10000);
  assert.equal(state.tapRetryNextAt - nowMs, 11000);

  // Zero-jitter check on 5th failure stays capped at 10000
  randVal = 0;
  nowMs += 11000;
  assert.equal(await ctrl.tick(), true);
  assert.equal(state.tapRetryBackoffMs, 10000);
  assert.equal(state.tapRetryNextAt - nowMs, 10000);

  // Reinjection while in retryWait immediately resets backoff and recovers without waiting!
  failEnable = false;
  await ctrl.onHostTargetInjected(hostB);
  assert.equal(state.tapState, 'active');
  assert.equal(state.tapActive, true);
  assert.equal(state.tapRetryBackoffMs, 2000);
  assert.equal(state.tapRetryNextAt, 0);
});

test('stale bridge identity prevents post-teardown enable from mutating state or broadcasting', async () => {
  let bridgeAlive = true;
  const hostA = makeHost('host-stale', { token: 'test-tok-stale' });
  const gate = createDeferred();
  const broadcasts = [];
  const state = { watchedStreams: new Map() };

  const ctrl = bridgeMod.createTapLeaseController({
    state,
    bridgeId: 99,
    isBridgeCurrent: () => bridgeAlive,
    getConfirmedHosts: () => [hostA],
    evalOnHost: async (_entry, expr) => {
      if (expr.includes('.enable(')) {
        await gate.promise;
        return { ok: true, value: { ok: true, active: true } };
      }
      return { ok: true, value: { ok: true } };
    },
    onBroadcastHostStatus: (p) => broadcasts.push(p),
  });

  const p = ctrl.setDesiredActive(true);
  bridgeAlive = false;
  gate.resolve();
  await p;

  assert.equal(state.tapActive, false);
  assert.equal(broadcasts.length, 0);
});

test('convo.snapshot preserves & forwards totalSteps and lastStepIdx across live tap, byte-budget trim, and disk fallback + active binding events renew bridge lease', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'maga-rem-lease-snap-'));
  const remoteDir = path.join(tmpRoot, 'remote');
  const sockPath = configMod.resolveSockPath(tmpRoot);
  const prevTargets = Array.from(attachedTargets.entries());
  const prevOnTap = runtimeState.onRemoteTapEvent;
  const prevOnInj = runtimeState.onHostTargetInjected;
  const prevOnClose = runtimeState.onHostTargetClosed;
  let nowMs = 9_000_000;

  try {
    attachedTargets.clear();
    const cidLive = '55555555-5555-4555-8555-555555555551';
    const cidLegacy = '55555555-5555-4555-8555-555555555552';
    const cidHuge = '55555555-5555-4555-8555-555555555553';
    const cidEmpty = '55555555-5555-4555-8555-555555555555';

    const mockHost = {
      id: 'snap-host-1',
      type: 'page',
      hostConfirmed: true,
      navGen: 0,
      trustedContextId: 1,
      rpcToken: 'test-snap-rpc-token-001',
      rpcSessionId: 'snap-sess-1',
      ws: { readyState: 1 },
      _remoteCap: { ok: true, tapActive: true, capabilities: { reduxSummaries: true, agentStream: true } },
      _remoteCapAt: Date.now() + 60_000,
      _remoteCapScore: 12,
      async send(method, params) {
        if (method !== 'Runtime.evaluate') return {};
        const expr = String(params?.expression || '');
        if (expr.includes('.enable(')) {
          return { result: { result: { value: { ok: true, active: true } } } };
        }
        if (expr.includes('.disable()')) {
          return { result: { result: { value: { ok: true, active: false } } } };
        }
        if (expr.includes('.getCapabilities()')) {
          return { result: { result: { value: { ok: true, tapActive: true, capabilities: { reduxSummaries: true } } } } };
        }
        if (expr.includes('getSummaryMeta')) {
          if (expr.includes(`getSnapshot(${JSON.stringify(cidEmpty)}`)) {
            return {
              result: {
                result: {
                  value: {
                    ok: true,
                    status: 'IDLE',
                    steps: [],
                    hasMore: false,
                    nextBeforeIdx: null,
                    waitingSteps: [],
                    streamingText: '',
                  },
                },
              },
            };
          }
          return { result: { result: { value: null } } };
        }
        if (expr.includes(`getSnapshot(${JSON.stringify(cidLive)}`)) {
          return {
            result: {
              result: {
                value: {
                  ok: true,
                  status: 'IDLE',
                  steps: [
                    { idx: 248, type: 'USER_INPUT', status: 'DONE', text: 'q', toolCalls: [] },
                    { idx: 249, type: 'PLANNER_RESPONSE', status: 'DONE', text: 'a', toolCalls: [] },
                  ],
                  totalSteps: 250,
                  lastStepIdx: 249,
                  hasMore: true,
                  nextBeforeIdx: 248,
                  waitingSteps: [],
                  streamingText: '',
                },
              },
            },
          };
        }
        if (expr.includes(`getSnapshot(${JSON.stringify(cidLegacy)}`)) {
          return {
            result: {
              result: {
                value: {
                  ok: true,
                  status: 'IDLE',
                  steps: [
                    { idx: 40, type: 'USER_INPUT', status: 'DONE', text: 'legacy q', toolCalls: [] },
                    { idx: 41, type: 'PLANNER_RESPONSE', status: 'DONE', text: 'legacy a', toolCalls: [] },
                  ],
                  hasMore: true,
                  nextBeforeIdx: 40,
                  waitingSteps: [],
                  streamingText: '',
                },
              },
            },
          };
        }
        if (expr.includes(`getSnapshot(${JSON.stringify(cidHuge)}`)) {
          // Force >1.5MB byte-budget step-dropping (even after older-step text truncation) while preserving totalSteps & lastStepIdx
          const recentPad = 'X'.repeat(180_000);
          const steps = [];
          for (let i = 100; i < 300; i += 1) {
            const pad = i >= 290 ? recentPad : 'Y'.repeat(2_000);
            steps.push({ idx: i, type: 'PLANNER_RESPONSE', status: 'DONE', text: `step-${i}-${pad}`, toolCalls: [] });
          }
          return {
            result: {
              result: {
                value: {
                  ok: true,
                  status: 'IDLE',
                  steps,
                  totalSteps: 300,
                  lastStepIdx: 299,
                  hasMore: true,
                  nextBeforeIdx: 100,
                  waitingSteps: [],
                  streamingText: '',
                },
              },
            },
          };
        }
        if (expr.includes(`getSnapshot(${JSON.stringify(cidEmpty)}`)) {
          return {
            result: {
              result: {
                value: {
                  ok: true,
                  status: 'IDLE',
                  steps: [],
                  hasMore: false,
                  nextBeforeIdx: null,
                  waitingSteps: [],
                  streamingText: '',
                },
              },
            },
          };
        }
        return { result: { result: { value: null } } };
      },
    };
    attachedTargets.set(mockHost.id, mockHost);

    const st = await bridgeMod.initRemoteBridge({
      env: { MAGA_REMOTE_STATE_DIR: remoteDir, MAGA_REMOTE_SOCK_PATH: sockPath },
      gatewayScript: path.join(tmpRoot, 'missing-gw.mjs'),
      tapHealthyLeaseMs: 60_000,
      now: () => nowMs,
      random: () => 0,
    });

    // Enable tap via UDS RPC & verify binding event from active host renews lease
    const setRes = await udsRpcCall(sockPath, 'tap.setActive', { active: true });
    assert.equal(setRes.ok, true);
    assert.equal(setRes.result.tapEnabledOnHost, true);
    assert.equal(st.tapLeaseUntil, nowMs + 60_000);

    nowMs += 25_000;
    runtimeState.onRemoteTapEvent?.({ kind: 'summaries', data: { changed: [], removed: [] } }, mockHost);
    assert.equal(st.tapLeaseUntil, nowMs + 60_000, 'validated event from active target renews lease');

    // 1. Live tap snapshot with explicit totalSteps & lastStepIdx
    const liveRes = await udsRpcCall(sockPath, 'convo.snapshot', { cascadeId: cidLive });
    assert.equal(liveRes.ok, true);
    assert.equal(liveRes.result.totalSteps, 250);
    assert.equal(liveRes.result.lastStepIdx, 249);
    assert.equal(liveRes.result.hasMore, true);
    assert.equal(liveRes.result.nextBeforeIdx, 248);

    // 2. Live tap snapshot without explicit totalSteps/lastStepIdx -> computes lastStepIdx from steps (empty preserves undefined)
    const legacyRes = await udsRpcCall(sockPath, 'convo.snapshot', { cascadeId: cidLegacy });
    assert.equal(legacyRes.ok, true);
    assert.equal(legacyRes.result.lastStepIdx, 41);
    assert.equal(legacyRes.result.totalSteps, 42);
    assert.equal(legacyRes.result.nextBeforeIdx, 40);

    const emptyRes = await udsRpcCall(sockPath, 'convo.snapshot', { cascadeId: cidEmpty });
    assert.equal(emptyRes.ok, true);
    assert.equal(emptyRes.result.totalSteps, undefined);
    assert.equal(emptyRes.result.lastStepIdx, undefined);

    // 3. Live tap snapshot exceeding 1.5MB byte budget -> trims older steps while preserving totalSteps, lastStepIdx & pagination
    const hugeRes = await udsRpcCall(sockPath, 'convo.snapshot', { cascadeId: cidHuge });
    assert.equal(hugeRes.ok, true);
    assert.equal(hugeRes.result.totalSteps, 300);
    assert.equal(hugeRes.result.lastStepIdx, 299);
    assert.equal(hugeRes.result.hasMore, true);
    assert.equal(hugeRes.result.steps.at(-1)?.idx, 299);
    assert.equal(hugeRes.result.nextBeforeIdx, hugeRes.result.steps[0].idx);
    assert.ok(hugeRes.result.steps.length < 200, 'byte budget should trim oldest steps');

    // 4. Disk fallback snapshot (tail + historical pagination) preserves authoritative totalSteps & lastStepIdx
    const agDir = path.join(tmpRoot, 'ag');
    const convDir = path.join(agDir, 'conversations');
    fs.mkdirSync(convDir, { recursive: true });
    const cidDisk = '55555555-5555-4555-8555-555555555554';
    const db = new DatabaseSync(path.join(convDir, `${cidDisk}.db`));
    db.exec(`CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, error_details BLOB, step_payload BLOB);`);
    const ins = db.prepare('INSERT INTO steps VALUES (?, ?, ?, NULL, NULL, NULL)');
    for (let i = 0; i < 60; i += 1) ins.run(i, i % 2 === 0 ? 14 : 15, 3);
    db.close();

    const diskTail = bridgeMod.readConversationSnapshotFromDisk(cidDisk, { antigravityDir: agDir, limit: 20 });
    assert.equal(diskTail.totalSteps, 60);
    assert.equal(diskTail.lastStepIdx, 59);
    assert.equal(diskTail.steps.at(-1)?.idx, 59);
    const diskHist = bridgeMod.readConversationSnapshotFromDisk(cidDisk, { antigravityDir: agDir, beforeIdx: 40, limit: 20 });
    assert.equal(diskHist.totalSteps, 60);
    assert.equal(diskHist.lastStepIdx, 59);
    assert.equal(diskHist.steps.at(-1)?.idx, 39);
  } finally {
    await bridgeMod.shutdownRemoteBridge().catch(() => {});
    attachedTargets.clear();
    for (const [k, v] of prevTargets) attachedTargets.set(k, v);
    runtimeState.onRemoteTapEvent = prevOnTap;
    runtimeState.onHostTargetInjected = prevOnInj;
    runtimeState.onHostTargetClosed = prevOnClose;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
