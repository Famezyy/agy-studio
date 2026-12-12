import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { REPO } from '../helpers/repo.mjs';
import { makeTempDir } from '../helpers/tmp.mjs';

const {
  extractExplicitSanitizeLiterals,
  isPathSanitizeExcluded,
  scanTextForSecrets,
  scanUnifiedDiffAddedLines,
} = await import(pathToFileURL(path.join(REPO, 'studio', 'plugin', 'maga-git-workflow', 'lib', 'secret-scanner.mjs')).href);

const { evaluateT0CommandGuards, recordForceAskTelemetry } = await import(
  pathToFileURL(path.join(REPO, 'studio', 'plugin', 'maga-git-workflow', 'lib', 't0-guards.mjs')).href
);
const { collectLiveHubDiagnostics } = await import(pathToFileURL(path.join(REPO, 'studio', 'cli.mjs')).href);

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
