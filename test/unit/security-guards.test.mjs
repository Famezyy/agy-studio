import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { makeTempDir } from '../helpers/tmp.mjs';
import {
  createHostProject,
  decodeFileUriOrPath,
  isBlockedRemoteDir,
  isBlockedSystemTopDir,
  isUncOrDevicePath,
  listHostDirectories,
  resolveDownloadableFile,
} from '../../core/daemon/remote/files-bridge.mjs';
import { createCodexAdapter } from '../../remote/gateway/codex-adapter.mjs';
import { createCodexCdpClient } from '../../remote/gateway/codex-cdp-client.mjs';
import { createCodexDiskFallback } from '../../remote/gateway/codex-disk-fallback.mjs';
import {
  decodeDownloadFilePath,
  isBlockedHostDownloadPath,
  isBlockedSystemDir,
  isSensitiveDownloadPath,
  isUncOrDevicePath as isCodexUncOrDevicePath,
  resolveCodexDownloadScope,
} from '../../remote/gateway/codex-normalizer.mjs';
import { collectLiveHubDiagnostics } from '../../studio/cli.mjs';
import {
  extractExplicitSanitizeLiterals,
  isPathSanitizeExcluded,
  scanTextForSecrets,
  scanUnifiedDiffAddedLines,
} from '../../studio/plugin/maga-git-workflow/lib/secret-scanner.mjs';
import {
  T0_CONSENT_TTL_MS,
  commitPendingT0Consent,
  computeT0CommandHash,
  evaluateT0CommandGuards,
  hasValidT0Consent,
  isSuccessfulToolResult,
  recordForceAskTelemetry,
  recordPendingT0Consent,
  recordT0Consent,
} from '../../studio/plugin/maga-git-workflow/lib/t0-guards.mjs';
import { evaluateHookEvent } from '../../studio/plugin/maga-opus-gate/hooks/gate-check.mjs';

test('files-bridge blocks $HOME root dotfiles, UNC/device paths, and non-C: Windows system dirs', (t) => {
  const root = makeTempDir('pr12-files-bridge-', t);
  const fakeHome = path.join(root, 'home');
  const projectDir = path.join(fakeHome, 'Developer', 'demo');
  const brainDir = path.join(fakeHome, '.gemini', 'antigravity', 'brain');
  const cid = '11111111-1111-4111-8111-111111111111';
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(path.join(brainDir, cid), { recursive: true });

  const zshHistory = path.join(fakeHome, '.zsh_history');
  const claudeJson = path.join(fakeHome, '.claude.json');
  const gitConfig = path.join(fakeHome, '.gitconfig');
  const safeHomeFile = path.join(fakeHome, 'Downloads', 'notes.txt');
  const projDotfile = path.join(projectDir, '.editorconfig');
  fs.mkdirSync(path.dirname(safeHomeFile), { recursive: true });
  fs.writeFileSync(zshHistory, 'export TOKEN=secret\n', 'utf8');
  fs.writeFileSync(claudeJson, '{"token":"secret"}\n', 'utf8');
  fs.writeFileSync(gitConfig, '[user]\nname = demo\n', 'utf8');
  fs.writeFileSync(safeHomeFile, 'ok\n', 'utf8');
  fs.writeFileSync(projDotfile, 'root = true\n', 'utf8');

  const opts = { homeDir: fakeHome, brainDir, authorizedDirs: [projectDir] };

  for (const secretDot of [zshHistory, claudeJson, gitConfig]) {
    assert.throws(
      () => resolveDownloadableFile({ cascadeId: cid, filePath: secretDot }, opts),
      (err) => err?.code === 'file_path_forbidden',
      `must block $HOME root dotfile ${path.basename(secretDot)}`
    );
  }

  // Legitimate non-dot host file & non-sensitive project dotfile remain downloadable
  const okHost = resolveDownloadableFile({ cascadeId: cid, filePath: safeHomeFile }, opts);
  assert.equal(okHost.scope, 'host');
  const okProj = resolveDownloadableFile({ cascadeId: cid, filePath: projDotfile }, opts);
  assert.equal(okProj.scope, 'project');

  // UNC & device paths are rejected before touching the filesystem
  for (const unc of [
    '\\\\evil-server\\share\\secret.txt',
    '//evil-server/share/secret.txt',
    '\\/evil-server/share/secret.txt',
    '/\\evil-server\\share\\secret.txt',
    '\\\\?\\UNC\\evil-server\\share\\secret.txt',
    '\\\\.\\PhysicalDrive0',
    'file://evil-server/share/secret.txt',
    'file://localhost//evil-server/share/secret.txt',
    'file:///\\\\evil-server\\share\\secret.txt',
  ]) {
    assert.equal(isUncOrDevicePath(unc), true, `expected UNC detection for ${unc}`);
    assert.equal(decodeFileUriOrPath(unc), '');
    assert.throws(
      () => resolveDownloadableFile({ filePath: unc }, opts),
      (err) => err?.code === 'file_path_forbidden'
    );
    assert.throws(
      () => listHostDirectories({ dirPath: unc }, opts),
      (err) => err?.code === 'invalid_dir_path'
    );
    assert.throws(
      () => createHostProject({ name: 'bad', folderPath: unc }, opts),
      (err) => err?.code === 'invalid_folder_path'
    );
  }

  // Win32 4-slash file:////server/share is rejected as UNC on win32
  assert.equal(isUncOrDevicePath('file:////evil-server/share/secret.txt', { platform: 'win32' }), true);
  // Extended local drive prefix is not misclassified as UNC, and non-C: Windows system dirs are blocked cross-platform
  assert.equal(isUncOrDevicePath('\\\\?\\C:\\Users\\demo\\file.txt'), false);
  assert.equal(isBlockedSystemTopDir('D:\\Windows\\System32'), true);
  assert.equal(isBlockedSystemTopDir('\\\\?\\D:\\Windows\\System32'), true);
  assert.equal(isBlockedSystemTopDir('E:\\Program Files\\Vendor'), true);
  assert.equal(isBlockedSystemTopDir('F:\\ProgramData\\Secrets'), true);
  assert.equal(isBlockedSystemTopDir('D:\\Projects\\Demo'), false);
  assert.equal(isBlockedRemoteDir('D:\\Windows\\System32', opts), true);
});

test('Codex path guards block UNC paths, thread-referenced $HOME dotpaths, and symlinked browse dirs', (t) => {
  const root = makeTempDir('pr12-codex-guards-', t);
  const codexHome = path.join(root, '.codex');
  fs.mkdirSync(codexHome, { recursive: true });

  for (const unc of [
    '\\\\evil\\share\\a.txt',
    '//evil/share/a.txt',
    '\\/evil/share/a.txt',
    '/\\evil\\share\\a.txt',
    '\\\\?\\UNC\\evil\\share\\a.txt',
    'file://evil/share/a.txt',
    'file://localhost//evil/share/a.txt',
    'file:///\\\\evil\\share\\a.txt',
  ]) {
    assert.equal(isCodexUncOrDevicePath(unc), true);
    assert.equal(decodeDownloadFilePath(unc), '');
    assert.equal(isSensitiveDownloadPath(unc), true);
    assert.equal(isBlockedSystemDir(unc), true);
    assert.equal(isBlockedHostDownloadPath(unc, { codexHome }), true);
  }
  assert.equal(isCodexUncOrDevicePath('file:////evil/share/a.txt', { platform: 'win32' }), true);

  // Thread-referenced hidden dotfile under $HOME MUST NOT bypass isBlockedHostDownloadPath
  const homeDot = path.join(os.homedir(), '.zsh_history');
  const refMap = new Map([[homeDot.replace(/\\/g, '/').toLowerCase(), homeDot]]);
  const scope = resolveCodexDownloadScope({
    realPath: homeDot,
    threadId: 'th-1',
    codexHome,
    memoryRefMap: refMap,
  });
  assert.equal(scope, '');

  // listHostDirs rejects UNC paths cleanly
  const fb = createCodexDiskFallback({ codexHome });
  assert.throws(() => fb.listHostDirs('\\\\evil\\share'), (err) => err?.code === 'invalid_dir_path');
  assert.throws(() => fb.listHostDirs('//evil/share'), (err) => err?.code === 'invalid_dir_path');
});

test('Codex CDP client does not enter infinite reconnect storm on cold miss when autoStart is false', async (t) => {
  const root = makeTempDir('pr12-codex-cold-', t);

  let discoverCalls = 0;
  const states = [];
  const client = createCodexCdpClient({
    config: { autoStart: false, autoReconnect: true, reconnectBackoffsMs: [20, 20] },
    remoteDir: root,
    cdpDiscoverer: async () => {
      discoverCalls += 1;
      return null;
    },
    onStateChange: (st) => states.push(st.state),
  });
  t.after(() => client.close());

  const status = await client.ensureConnected();
  assert.equal(status.state, 'offline');
  assert.equal(status.lastError, 'codex_desktop_not_found');
  assert.equal(discoverCalls, 1);

  // Wait >3x backoff interval: must NOT loop discovery when never connected & autoStart: false
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(discoverCalls, 1);
  assert.deepEqual(states, ['connecting', 'offline']);

  // Passive listThreads (used by watcherOnly seed) must not trigger discovery at all
  let adapterDiscovers = 0;
  const adapter = createCodexAdapter({
    remoteDir: path.join(root, 'adapter'),
    codexHome: path.join(root, '.codex'),
    config: { autoStart: false, autoReconnect: true, reconnectBackoffsMs: [20, 20] },
    cdpDiscoverer: async () => {
      adapterDiscovers += 1;
      return null;
    },
  });
  t.after(() => adapter.close());

  const passiveRes = await adapter.listThreads({ limit: 20, passive: true });
  assert.equal(passiveRes.source, 'disk');
  assert.equal(adapterDiscovers, 0);
});

test('Disabling fleetDelegationEnabled clears stale Rung-1 pendingHintSig so re-enabling does not fire old hint', (t) => {
  const root = makeTempDir('pr12-fleet-hint-', t);
  const stateDir = path.join(root, 'state');
  const proposalsDir = path.join(stateDir, 'opus-gate-proposals');
  const pluginDataDir = path.join(stateDir, 'opus-gate-data');
  const prefsFile = path.join(stateDir, 'studio-prefs.json');
  fs.mkdirSync(stateDir, { recursive: true });

  const opts = { stateDir, proposalsDir, pluginDataDir, studioPrefsFile: prefsFile };
  const cid = 'conv_pr12_stale_hint_1';
  fs.writeFileSync(prefsFile, JSON.stringify({ opusGateMode: 'semi', fleetDelegationEnabled: false }), 'utf8');
  for (let i = 1; i <= 3; i += 1) {
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cid,
        toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } },
        error: `FAIL_SIG: attempt ${i}`,
      },
      opts
    );
  }
  // PreInvocation while disabled suppresses AND clears the pending Rung-1 hint
  assert.deepEqual(evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid }, opts), {});

  // Re-enabling Fleet later in the same session must NOT emit the cleared stale hint
  fs.writeFileSync(prefsFile, JSON.stringify({ opusGateMode: 'semi', fleetDelegationEnabled: true }), 'utf8');
  assert.deepEqual(evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid }, opts), {});
});

test('secret-scanner catches typed secrets & explicit literals while keeping stopwords/benign strings false-positive free', (t) => {
  const dir = makeTempDir('agy-sec-scan-', t);
  const envMd = [
    '<!-- SANITIZE_LITERALS: internal-cluster-host, example, 127.0.0.1, abcd -->',
    'SANITIZE_LITERALS:',
    '- prod-db-secret-01',
    '- custom-gpu-node',
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'ENV.md'), envMd, 'utf8');

  const literals = extractExplicitSanitizeLiterals([dir]);
  assert.deepEqual(literals, ['internal-cluster-host', 'prod-db-secret-01', 'custom-gpu-node']);

  const awsKey = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
  const ghTok = ['ghp', 'A'.repeat(28)].join('_');
  const pemHdr = ['-----BEGIN ', 'EC PRIVATE KEY-----'].join('');
  const privIp = ['10', '24', '8', '9'].join('.');
  const clusterPath = ['/VM', 'team1', 'exp', 'ckpt'].join('/');

  const cases = [
    { input: `KEY=${awsKey}`, expectedRule: 'api_token' },
    { input: `GH=${ghTok}`, expectedRule: 'api_token' },
    { input: pemHdr, expectedRule: 'private_key_block' },
    { input: `ssh ${privIp}`, expectedRule: 'private_ipv4' },
    { input: `path=${clusterPath}`, expectedRule: 'private_cluster_path' },
    { input: 'host=internal-cluster-host', expectedRule: 'env_sanitize_literal' },
    { input: 'const b64 = "QWxhZGRpbjpvcGVuIHNlc2FtZQ=="', expectedRule: null },
    { input: 'const ip = "10.999.1.1"; const local = "127.0.0.1";', expectedRule: null },
    { input: 'const ok = "regular_variable_name";', expectedRule: null },
  ];
  for (const c of cases) {
    const hits = scanTextForSecrets(c.input, { literals });
    if (c.expectedRule) {
      assert.ok(hits.some((h) => h.ruleId === c.expectedRule), `Expected ${c.expectedRule} for '${c.input}'`);
    } else {
      assert.deepEqual(hits, [], `Unexpected false positive for '${c.input}': ${JSON.stringify(hits)}`);
    }
  }

  assert.equal(isPathSanitizeExcluded('.agents/locks.json', []), true);
  assert.equal(isPathSanitizeExcluded('docs/patch.diff', ['docs/patch.diff']), true);
  assert.equal(isPathSanitizeExcluded('src/app.mjs', ['docs/patch.diff']), false);

  const diff = [
    'diff --git a/src/cfg.mjs b/src/cfg.mjs',
    '+++ b/src/cfg.mjs',
    `-const old = "${awsKey}";`,
    '+const clean = process.env.AWS_ACCESS_KEY_ID;',
    'diff --git a/docs/patch.diff b/docs/patch.diff',
    '+++ b/docs/patch.diff',
    `+ignored=${awsKey}`,
    'diff --git a/src/leak.mjs b/src/leak.mjs',
    '+++ b/src/leak.mjs',
    `+const token = "${ghTok}";`,
  ].join('\n');
  const findings = scanUnifiedDiffAddedLines(diff, { literals, sanitizeExclude: ['docs/patch.diff'] });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].file, 'src/leak.mjs');
  assert.equal(findings[0].ruleId, 'api_token');
});

test('t0-guards allow/deny matrix blocks irreversible blasts and allows safe disposable & heredoc workflows', (t) => {
  const tmpState = makeTempDir('agy-t0-state-', t);
  const tmpRepo = makeTempDir('agy-t0-repo-', t);
  const sharedMount = '/mnt/' + 'shared';
  const opts = { stateDir: tmpState, cid: 'conv-t0-matrix' };

  const blocked = [
    'rm -rf ~/.ssh',
    'rm -rf checkpoints',
    'scancel 123456',
    'kubectl delete pod trainer-0',
    'curl -s http://localhost:9000/ConversationService/DeleteConversation',
    'ssh gpu-node "git reset --hard HEAD~3"',
    'ssh gpu-node "git clean -fd"',
  ];
  for (const cmd of blocked) {
    const hit = evaluateT0CommandGuards(cmd, tmpRepo, {}, opts);
    assert.ok(hit && hit.decision === 'force_ask', `Expected force_ask for '${cmd}', got ${JSON.stringify(hit)}`);
  }

  const allowed = [
    'rm -rf /tmp/agy-scratch-dir',
    'rm -rf __pycache__',
    'rm -rf checkpoints/run1',
    `rm -rf ${sharedMount}/_tmp_verify_anyres_8bvit`,
    'rm -rf datasets/prepared/s0_5/train',
    'cat <<\'EOF\' > script.sh\nrm -rf /should/not/trigger\nEOF',
    'ssh gpu-node "git reset --hard origin/main"',
    'kill -TERM 4242',
    'ssh gpu-node "kill -0 $PID"',
    'ssh gpu-node "kill -s 0 $PID"',
    'ssh gpu-node "pkill -f \'torchrun.*native_caption_alignment\'"',
    'ssh gpu-node "pkill -f \'[b]aseline_tmerge_midtrain\'"',
  ];
  for (const cmd of allowed) {
    const hit = evaluateT0CommandGuards(cmd, tmpRepo, {}, opts);
    assert.equal(hit, null, `Expected zero-friction allow for '${cmd}', got ${JSON.stringify(hit)}`);
  }

  for (const cmd of ['ssh gpu-node "pkill -f \'^(python|torchrun)$\'"', 'ssh gpu-node "pkill -f \'python\'"', 'ssh gpu-node "pkill -f \'[a-z]+\'"']) {
    const hit = evaluateT0CommandGuards(cmd, tmpRepo, {}, opts);
    assert.ok(hit && hit.decision === 'force_ask', `Expected guarded force_ask for '${cmd}'`);
  }

  const dedOpts = { ...opts, remoteKillMode: 'dedicated' };
  assert.equal(evaluateT0CommandGuards('ssh gpu-node "pkill -f \'[s]wift/cli/sft.py\'"', tmpRepo, {}, dedOpts), null);
  assert.equal(evaluateT0CommandGuards('ssh gpu-node "fuser -k /dev/nvidia0"', tmpRepo, {}, dedOpts), null);
  assert.equal(evaluateT0CommandGuards('ssh gpu-node "fuser -k 29500/tcp"', tmpRepo, {}, dedOpts), null);
  assert.equal(evaluateT0CommandGuards('ssh gpu-node "fuser -k -n tcp 29500"', tmpRepo, {}, dedOpts), null);
  assert.equal(evaluateT0CommandGuards(`ssh gpu-node "rsync -a --delete ./src/ ${sharedMount}/proj/src/"`, tmpRepo, {}, dedOpts), null);
  assert.equal(evaluateT0CommandGuards(`ssh gpu-node "rsync -a --delete ./src/ ${sharedMount}/proj"`, tmpRepo, {}, dedOpts)?.decision, 'force_ask');
  assert.equal(evaluateT0CommandGuards('ssh gpu-node "pkill -f \'sshd\'"', tmpRepo, {}, dedOpts)?.decision, 'force_ask');
  assert.equal(evaluateT0CommandGuards('ssh gpu-node "kill -9 -1"', tmpRepo, {}, dedOpts)?.decision, 'force_ask');
  assert.equal(evaluateT0CommandGuards('ssh gpu-node "fuser -k /"', tmpRepo, {}, dedOpts)?.decision, 'force_ask');

  const r1 = recordForceAskTelemetry({ cid: 'conv-t0-matrix', ruleId: 't0_rm_rf', tool: 'run_command', ts: 1_000_000 }, { stateDir: tmpState });
  const r2 = recordForceAskTelemetry({ cid: 'conv-t0-matrix', ruleId: 't0_rm_rf', tool: 'run_command', ts: 1_000_500 }, { stateDir: tmpState });
  assert.equal(r1.ok, true);
  assert.equal(r1.fatigueAlert, false);
  assert.equal(r2.count1h, 2);
  assert.equal(r2.fatigueAlert, true);
});

test('collectLiveHubDiagnostics flags dual live hubs sharing app_data_dir while ignoring stale hub files', (t) => {
  const daemonDir = makeTempDir('agy-hub-diag-', t);
  fs.writeFileSync(path.join(daemonDir, 'hub_51259.json'), JSON.stringify({ pid: 51259, httpPort: 51259, lsVersion: '2.31.0' }), 'utf8');
  fs.writeFileSync(path.join(daemonDir, 'hub_65236.json'), JSON.stringify({ pid: 65236, httpPort: 65236, lsVersion: '2.38.0' }), 'utf8');
  fs.writeFileSync(path.join(daemonDir, 'hub_99999.json'), JSON.stringify({ pid: 99999, httpPort: 55976, lsVersion: '2.35.1' }), 'utf8');

  const twoLive = collectLiveHubDiagnostics(daemonDir, { isPidAliveFn: (pid) => pid === 51259 || pid === 65236 });
  assert.equal(twoLive.dualHubConflict, true);
  assert.equal(twoLive.liveHubs.length, 2);
  assert.equal(twoLive.staleHubs.length, 1);
  assert.match(twoLive.warning, /Multiple live language server hubs/);

  const oneLive = collectLiveHubDiagnostics(daemonDir, { isPidAliveFn: (pid) => pid === 65236 });
  assert.equal(oneLive.dualHubConflict, false);
  assert.equal(oneLive.liveHubs.length, 1);
  assert.equal(oneLive.staleHubs.length, 2);
  assert.equal(oneLive.warning, null);
});

test('t0-guards scopes local disposable ancestor check below HOME/TMPDIR even when HOME or TMPDIR contains _temp/temp', (t) => {
  const outer = makeTempDir('agy-t0-win-env-', t);
  const base = path.join(outer, '_temp', '测试 用户 (x64)');
  const homeDir = path.join(base, 'home');
  const tmpDir = path.join(base, 'temp');
  const repoInTemp = path.join(tmpDir, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(repoInTemp, { recursive: true });

  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevTmp = process.env.TMP;
  const prevTemp = process.env.TEMP;
  const prevTmpdir = process.env.TMPDIR;

  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
  process.env.TMP = tmpDir;
  process.env.TEMP = tmpDir;
  process.env.TMPDIR = tmpDir;

  try {
    const stateDir = path.join(base, 'state');
    const opts = { stateDir, cid: 'conv-t0-win-temp-root' };

    for (const cmd of ['rm -rf ~', 'rm -rf ~/.ssh', 'rm -rf ~/Research/notes/experiments', 'rm -rf checkpoints']) {
      const hit = evaluateT0CommandGuards(cmd, repoInTemp, {}, opts);
      assert.ok(hit && hit.decision === 'force_ask', `Expected force_ask for '${cmd}', got ${JSON.stringify(hit)}`);
    }

    for (const cmd of ['rm -rf ~/proj/_tmp_verify/datasets/train', 'rm -rf __pycache__', 'rm -rf /tmp/agy-scratch-dir']) {
      const hit = evaluateT0CommandGuards(cmd, repoInTemp, {}, opts);
      assert.equal(hit, null, `Expected allow for '${cmd}', got ${JSON.stringify(hit)}`);
    }
  } finally {
    const restore = (k, v) => {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    };
    restore('HOME', prevHome);
    restore('USERPROFILE', prevUserProfile);
    restore('TMP', prevTmp);
    restore('TEMP', prevTemp);
    restore('TMPDIR', prevTmpdir);
  }
});

test('t0-guards splits catastrophic kill targets from explicit numeric PGIDs across dedicated vs guarded hosts', (t) => {
  const tmpState = makeTempDir('agy-t0-pgid-state-', t);
  const tmpRepo = makeTempDir('agy-t0-pgid-repo-', t);
  const guardedOpts = { stateDir: tmpState, cid: 'conv-t0-pgid', remoteKillMode: 'guarded' };
  const dedicatedOpts = { stateDir: tmpState, cid: 'conv-t0-pgid', remoteKillMode: 'dedicated' };

  // Dedicated host allows explicit numeric PGIDs >= 2 (e.g. -268219)
  for (const cmd of [
    'ssh gpu1 "kill -TERM -- -268219"',
    'ssh gpu1 "kill -9 -268219"',
    'ssh gpu1 "kill -- -2"',
    'ssh gpu1 "kill -- -10"',
  ]) {
    assert.equal(evaluateT0CommandGuards(cmd, tmpRepo, {}, dedicatedOpts), null, `Expected dedicated allow for '${cmd}'`);
    const guardedHit = evaluateT0CommandGuards(cmd, tmpRepo, {}, guardedOpts);
    assert.equal(guardedHit?.decision, 'force_ask', `Expected guarded force_ask for '${cmd}'`);
    assert.equal(guardedHit?.consentScope, undefined, `Numeric PGID kill must not set consentScope for '${cmd}'`);
  }

  // Broadcast / system / dynamic-PGID targets MUST STILL block on BOTH dedicated and guarded hosts (never consentable)
  for (const cmd of [
    'ssh gpu1 "kill -9 -1"',
    'ssh gpu1 "kill 0"',
    'ssh gpu1 "kill 1"',
    'ssh gpu1 "kill -TERM -- -0"',
    'ssh gpu1 "kill -$PGID"',
    'ssh gpu1 "kill -TERM -- -${PGID}"',
    'ssh gpu1 "kill -TERM -- -268219 -1"',
  ]) {
    for (const [label, opts] of [['dedicated', dedicatedOpts], ['guarded', guardedOpts]]) {
      const hit = evaluateT0CommandGuards(cmd, tmpRepo, {}, opts);
      assert.equal(hit?.decision, 'force_ask', `Expected ${label} force_ask for '${cmd}'`);
      assert.equal(hit?.ruleId, 't0_cluster_kill');
      assert.equal(hit?.consentScope, undefined, `Catastrophic kill must never set consentScope (${label}: '${cmd}')`);
    }
  }
});

test('t0-guards emits tight consentScope only on repeatable cluster kills and enforces TTL/bounded atomic storage', (t) => {
  const tmpState = makeTempDir('agy-t0-consent-state-', t);
  const tmpRepo = makeTempDir('agy-t0-consent-repo-', t);
  const opts = { stateDir: tmpState, cid: 'conv-t0-consent-1' };

  // 1. Repeatable scopes
  assert.equal(
    evaluateT0CommandGuards('kubectl delete pod trainer-0', tmpRepo, {}, opts)?.consentScope,
    'kubectl:delete:local:default:pod:named'
  );
  assert.equal(
    evaluateT0CommandGuards('kubectl delete pods/trainer-1 -n train-ns', tmpRepo, {}, opts)?.consentScope,
    'kubectl:delete:local:train-ns:pod:named'
  );
  assert.equal(
    evaluateT0CommandGuards('kubectl delete pod p -nprod', tmpRepo, {}, opts)?.consentScope,
    'kubectl:delete:local:prod:pod:named'
  );
  assert.equal(
    evaluateT0CommandGuards('ssh k8s-ctrl "kubectl delete job eval-1 --namespace=train-ns"', tmpRepo, {}, opts)?.consentScope,
    'kubectl:delete:k8s-ctrl:train-ns:job:named'
  );
  assert.equal(
    evaluateT0CommandGuards('ssh -p 2222 ops@k8s-ctrl "kubectl delete pod p1 -n ml"', tmpRepo, {}, opts)?.consentScope,
    'kubectl:delete:ops@k8s-ctrl:2222:ml:pod:named'
  );
  assert.equal(evaluateT0CommandGuards('scancel 123456', tmpRepo, {}, opts)?.consentScope, 'scancel:local:123456');
  assert.equal(evaluateT0CommandGuards('scancel 123457 123456', tmpRepo, {}, opts)?.consentScope, 'scancel:local:123456,123457');
  assert.equal(evaluateT0CommandGuards('ssh gpu1 scancel 42', tmpRepo, {}, opts)?.consentScope, 'scancel:gpu1:42');
  assert.equal(evaluateT0CommandGuards('ssh slurm1 "qdel 98765.pbs"', tmpRepo, {}, opts)?.consentScope, 'qdel:slurm1:98765.pbs');
  assert.equal(
    evaluateT0CommandGuards('ssh gpu1 "pkill -f \'python\'"', tmpRepo, {}, opts)?.consentScope,
    'remote_pkill:gpu1:pkill:python'
  );
  assert.equal(
    evaluateT0CommandGuards('ssh gpu1 "killall python3"', tmpRepo, {}, opts)?.consentScope,
    'remote_pkill:gpu1:killall:python3'
  );

  // 2. Non-consentable / high-blast / dynamic / smuggling / substitution / SSH-override commands MUST NEVER receive consentScope
  for (const cmd of [
    'curl -s http://localhost:9000/ConversationService/DeleteConversation',
    'rm -rf ~/.ssh',
    'ssh gpu1 "rm -rf /data1"',
    'ssh gpu1 "rsync -a --delete ./src/ /data1/proj"',
    'ssh gpu1 "kill -9 -1"',
    'ssh gpu1 "pkill -u alice python"',
    'ssh gpu1 "pkill -f \'sshd\'"',
    'ssh gpu1 "killall sshd"',
    'ssh gpu1 "git reset --hard HEAD~2"',
    'ssh gpu1 "git clean -fd"',
    'scancel -u alice',
    'scancel --me',
    'scancel $JOB_ID',
    'qdel all',
    'kubectl delete pod -A',
    'kubectl delete pods --all',
    'kubectl delete pods -l app=train',
    'kubectl delete pod p --dry-run=client',
    'kubectl delete all --all -A',
    'kubectl delete pod,job p',
    'kubectl delete pod trainer-0 -n $NS',
    'kubectl delete ns prod',
    'kubectl delete pod trainer-0 && rm -rf ~/.ssh',
    'kubectl delete pod trainer-0 && ssh gpu1 "kill -9 -1"',
    'kubectl delete pod p; echo $(ssh gpu1 "kill -9 -1")',
    'kubectl delete pod p; echo `rm -rf ~/.ssh`',
    'kubectl delete pod p; echo $(date)',
    'echo $(ssh gpu1 "kill -9 -1")',
    'echo `rm -rf ~/.ssh`',
    'ssh -o HostName=gpu2 gpu1 scancel 42',
    'ssh -oHostName=gpu2 gpu1 scancel 42',
    'ssh -F /tmp/cfg gpu1 scancel 42',
    'ssh -ttF/tmp/cfg gpu1 scancel 42',
    'ssh -S /tmp/sock gpu1 scancel 42',
  ]) {
    const hit = evaluateT0CommandGuards(cmd, tmpRepo, {}, opts);
    assert.equal(hit?.decision, 'force_ask', `Expected force_ask for '${cmd}'`);
    assert.equal(hit?.consentScope, undefined, `Must NOT set consentScope for '${cmd}', got ${hit?.consentScope}`);
    assert.equal(hit?.consentScopes, undefined, `Must NOT set consentScopes for '${cmd}', got ${JSON.stringify(hit?.consentScopes)}`);
  }

  // Single-quoted literal substitution text remains inert and allowed
  assert.equal(evaluateT0CommandGuards("echo '$(rm -rf ~/.ssh)'", tmpRepo, {}, opts), null);

  // 2b. Single-owner consent result validator + pending->commit state machine (strict fail-closed)
  assert.equal(isSuccessfulToolResult({ toolResult: { output: 'Command exited with code 0' } }), true);
  assert.equal(isSuccessfulToolResult({ toolResult: { exitCode: 0 } }), true);
  for (const badPayload of [
    {},
    { toolResult: {} },
    { toolResult: { isError: true, output: 'Command exited with code 0' } },
    { toolResult: { output: 'Exit code: 1\nError: forbidden' } },
    { denied: true, toolResult: { output: 'Command exited with code 0' } },
    { toolResult: { denied: true, output: 'Command exited with code 0' } },
    { toolResult: { output: 'Tool is running as a background task with task id: task-1' } },
    { toolResult: { taskId: 'task-1', output: 'Command exited with code 0' } },
  ]) {
    assert.equal(isSuccessfulToolResult(badPayload), false, `Must reject non-success payload: ${JSON.stringify(badPayload)}`);
  }

  const smCid = 'conv_consent_sm_1';
  const smScope = 'kubectl:delete:local:default:pod:named';
  const smHash = computeT0CommandHash('kubectl delete pod p', tmpRepo);
  const tStart = 1_710_000_000_000;
  // Committing without a preceding pending entry fails closed
  assert.equal(commitPendingT0Consent(tmpState, smCid, smHash, [smScope], tStart).ok, false);
  assert.equal(hasValidT0Consent(tmpState, smCid, smScope, tStart), false);
  // Recording pending + committing grants consent anchored to tStart (never extended at minute 9)
  assert.equal(recordPendingT0Consent(tmpState, smCid, smHash, [smScope], tStart).ok, true);
  assert.equal(commitPendingT0Consent(tmpState, smCid, smHash, [smScope], tStart).ok, true);
  assert.equal(hasValidT0Consent(tmpState, smCid, smScope, tStart + 9 * 60 * 1000), true);
  assert.equal(commitPendingT0Consent(tmpState, smCid, smHash, [smScope], tStart + 9 * 60 * 1000).ok, false);
  assert.equal(hasValidT0Consent(tmpState, smCid, smScope, tStart + T0_CONSENT_TTL_MS + 1), false);

  // 3. Atomic, TTL-enforced, bounded (max 32) per-conversation consent storage
  assert.equal(T0_CONSENT_TTL_MS, 10 * 60 * 1000);
  const t0 = 1_700_000_000_000;
  const cid = 'conv_consent_store_1';
  const scope = 'kubectl:delete:local:train-ns:pod:named';
  assert.equal(hasValidT0Consent(tmpState, cid, scope, t0), false);
  assert.equal(recordT0Consent(tmpState, '../escape', scope, t0).ok, false);

  const rec = recordT0Consent(tmpState, cid, scope, t0);
  assert.equal(rec.ok, true);
  assert.equal(fs.existsSync(path.join(tmpState, 't0-guard-consent', `${cid}.json`)), true);
  assert.equal(hasValidT0Consent(tmpState, cid, scope, t0), true);
  assert.equal(hasValidT0Consent(tmpState, cid, scope, t0 + T0_CONSENT_TTL_MS), true);
  assert.equal(hasValidT0Consent(tmpState, cid, scope, t0 + T0_CONSENT_TTL_MS + 1), false);
  assert.equal(hasValidT0Consent(tmpState, 'conv_other_session', scope, t0), false);

  // Bounded to max 32 entries + prunes expired entries on write
  for (let i = 0; i < 40; i += 1) {
    recordT0Consent(tmpState, cid, `scancel:local:${100000 + i}`, t0 + i * 1000);
  }
  const stored = JSON.parse(fs.readFileSync(path.join(tmpState, 't0-guard-consent', `${cid}.json`), 'utf8'));
  assert.equal(Object.keys(stored.entries).length, 32);
  assert.equal(hasValidT0Consent(tmpState, cid, 'scancel:local:100039', t0 + 40_000), true);
  assert.equal(hasValidT0Consent(tmpState, cid, 'scancel:local:100000', t0 + 40_000), false);
});
