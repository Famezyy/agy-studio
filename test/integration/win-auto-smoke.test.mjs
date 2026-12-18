import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildAutoSmokeTaskXml, runTick } from '../../scripts/ci/win-auto-smoke.mjs';
import { makeTempDir } from '../helpers/tmp.mjs';

const script = fileURLToPath(new URL('../../scripts/ci/win-auto-smoke.mjs', import.meta.url));
const sha = 'a'.repeat(40);
const ahead = 'b'.repeat(40);
const merged = 'c'.repeat(40);
const repoUrl = 'https://github.com/Acme/agy-studio.git';
const head = (branch, id) => ({ branch, ref: `refs/heads/${branch}`, sha: id });
const main = head('main', sha);
const release = head('release/next', ahead);
const old = head('release/old', merged);
const lsRemote = (...heads) => heads.map(h => `${h.sha}\t${h.ref}`).join('\r\n');

function fixture(t, settings = {}) {
  const baseDir = makeTempDir('agy-win-auto-', t);
  const repoDir = path.join(baseDir, 'repo');
  const file = name => path.join(baseDir, name);
  const write = (name, data) => fs.writeFileSync(file(name), JSON.stringify(data));
  const read = name => JSON.parse(fs.readFileSync(file(name), 'utf8'));
  write('config.json', { repoUrl, settleAttempts: 2, ...settings });
  const calls = [], sleeps = [];
  const sim = {
    baseDir, repoDir, calls, sleeps, file, read, write, now: 1700000000000,
    refs: lsRemote(main), cdp: 'ready', vram: '', fail: '', aligned: true, deployedSha: sha,
    state: () => read('state.json'),
    steps: () => calls.map(call => call.step),
    statuses: () => calls.filter(c => c.command === 'gh').map(c => c.args.find(s => s.startsWith('state='))),
    clone() {
      fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'package-lock.json'), '{}');
    },
    tick: (opts = {}) => runTick({
      baseDir, platform: 'win32', env: { GIT_TERMINAL_PROMPT: '1' }, now: () => sim.now++,
      execFileSync: execute, sleepFn: ms => sleeps.push(ms), ...opts,
    }),
  };

  function execute(command, args, options) {
    const step = command === 'git' ? args[0] : command === process.execPath ? args.join(' ') : command;
    calls.push({ command, args, options, step });
    if (step === sim.fail || (command === 'gh' && sim.ghError)) throw new Error('simulated failure');
    if (command === 'git') {
      switch (args[0]) {
        case 'ls-remote': return sim.refs;
        case 'remote': return sim.remote ?? repoUrl;
        case 'clone': sim.clone(); break;
        case 'rev-parse': return sim.head ?? sha;
        case 'status': return sim.dirty ?? '';
        case 'merge-base':
          if (args[2] !== merged) throw Object.assign(new Error('unmerged'), { status: 1 });
          break;
      }
    }
    if (command === 'nvidia-smi') return sim.vram;
    if (command === 'gh') return '{}';
    if (args.includes('ci')) fs.mkdirSync(path.join(repoDir, 'node_modules'), { recursive: true });
    if (args[1] === 'doctor') return jsonResult({ ok: sim.cdp === 'ready', cdpStatus: sim.cdp });
    if (args[0] === 'studio/smoke-live.mjs') {
      const final = args.includes('--require-report');
      if (final && sim.final) return jsonResult(sim.final);
      const cdpStatus = sim.settling?.shift() ?? sim.cdp;
      const ok = cdpStatus === 'ready' && sim.aligned && sim.deployedSha === sha;
      return jsonResult({
        ok, reported: final, failures: ok ? [] : ['probe_failed'],
        doctorSummary: { cdpStatus, daemonAlignedWithDeploy: sim.aligned, deployedSha: sim.deployedSha },
      });
    }
    return '';
  }
  function jsonResult(data) {
    const stdout = JSON.stringify(data);
    if (!data.ok) throw Object.assign(new Error('exit 1'), { status: 1, stdout: Buffer.from(stdout) });
    return stdout;
  }
  return sim;
}

const invariants = 'scripts/ci/test-runner.mjs --tier invariants';
const all = '--import ./test/hermetic-preload.mjs scripts/ci/test-runner.mjs --tier all --skip-build';
const smoke = 'scripts/ci/smoke-prebuilt.mjs';
const install = 'studio/cli.mjs install --no-shortcut';
const doctor = 'studio/cli.mjs doctor';
const probe = `studio/smoke-live.mjs --sha ${sha} --no-report`;
const final = `studio/smoke-live.mjs --sha ${sha} --report-failure --require-report`;

const winOnly = { skip: process.platform !== 'win32' };

test('status and print-task-xml CLI emit JSON defaults and UTF-8 task XML', winOnly, t => {
  const sim = fixture(t);
  const cli = (...args) => execFileSync(process.execPath, [script, ...args, '--base-dir', sim.baseDir], {
    encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const status = JSON.parse(cli('status'));
  assert.equal(status.config.repoSlug, 'Acme/agy-studio');
  assert.equal(status.config.intervalMinutes, 3);
  assert.equal(status.lock, null);
  assert.deepEqual(status.state, { schema: 1, lastDeployedSha: '', lastVerifiedSha: '', npmLockSha256: '', shas: {} });
  const xml = cli('print-task-xml', '--node-path', 'N', '--script-path', 'S', '--user-id', '用户', '--interval', '5');
  const expectedXml = buildAutoSmokeTaskXml({
    baseDir: sim.baseDir, nodePath: 'N', scriptPath: 'S', userId: '用户', intervalMinutes: 5,
  });
  assert.equal(xml, expectedXml);
  const outXmlPath = path.join(sim.baseDir, 'sub', 'task.xml');
  assert.equal(cli('print-task-xml', '--node-path', 'N', '--script-path', 'S', '--user-id', '用户', '--interval', '5', '--out-xml', outXmlPath), '');
  assert.equal(fs.readFileSync(outXmlPath).toString('utf16le'), `\uFEFF${expectedXml}`);
});

test('idle and dry-run stop after listing refs, before clone, fetch, GPU or status posts', winOnly, async t => {
  const sim = fixture(t);
  sim.refs = lsRemote(main, release);
  sim.write('state.json', { shas: { [sha]: { phase: 'verified' }, [ahead]: { phase: 'failed' } } });
  assert.deepEqual(await sim.tick(), { ok: true, action: 'idle' });
  sim.refs = lsRemote(main, head('release/same', sha));
  sim.write('state.json', { lastVerifiedSha: sha });
  assert.equal((await sim.tick()).action, 'idle');
  assert.deepEqual(await sim.tick({ forceSha: sha, dryRun: true }), { ok: true, action: 'dry_run', sha });
  assert.deepEqual(sim.steps(), ['ls-remote', 'ls-remote', 'ls-remote']);
  assert.deepEqual(sim.calls[0].args, ['ls-remote', repoUrl, 'refs/heads/main', 'refs/heads/dev', 'refs/heads/release/*']);
  assert.equal(fs.existsSync(sim.repoDir), false);
});

test('run.lock skips live owners, recovers expired and dead owners and releases on errors', winOnly, async t => {
  const sim = fixture(t);
  const lock = { pid: process.pid, startedAt: sim.now, sha };
  sim.write('run.lock', lock);
  assert.deepEqual(await sim.tick(), { ok: true, action: 'lock_busy' });
  assert.deepEqual(sim.read('run.lock'), lock);
  const kill = t.mock.method(process, 'kill', (pid, signal) => {
    assert.equal(signal, 0);
    const code = pid === 123 ? 'EPERM' : 'ESRCH';
    throw Object.assign(new Error(code), { code });
  });
  sim.write('run.lock', { ...lock, pid: 123 });
  assert.deepEqual(await sim.tick(), { ok: true, action: 'lock_busy' });
  assert.deepEqual(sim.calls, []);
  sim.refs = '';
  for (const stale of [{ pid: 123, startedAt: sim.now - 46 * 60000 }, { pid: 456 }]) {
    sim.write('run.lock', { ...lock, ...stale });
    assert.equal((await sim.tick()).action, 'idle');
    assert.equal(fs.existsSync(sim.file('run.lock')), false);
  }
  kill.mock.restore();
  sim.write('config.json', { repoUrl: '--invalid' });
  await assert.rejects(sim.tick(), /repoUrl/);
  assert.equal(fs.existsSync(sim.file('run.lock')), false);
});

test('GPU deferral posts pending once, prunes history and rotates logs without a checkout', winOnly, async t => {
  const sim = fixture(t);
  sim.vram = '42, job, 2048';
  const shas = Object.fromEntries(Array.from({ length: 41 }, (_, i) => [i, { updatedAt: i }]));
  sim.write('state.json', { shas });
  fs.writeFileSync(sim.file('auto-smoke.log'), Buffer.alloc(2 * 1024 * 1024 + 1));
  const expected = { ok: true, action: 'deferred_gpu', sha, vramMiB: 2048 };
  assert.deepEqual(await sim.tick(), expected);
  assert.deepEqual(await sim.tick(), expected);
  assert.deepEqual(sim.steps(), ['ls-remote', 'nvidia-smi', 'gh', 'ls-remote', 'nvidia-smi']);
  assert.deepEqual(sim.statuses(), ['state=pending']);
  assert.equal(sim.state().shas[sha].phase, 'deferred_gpu');
  assert.equal(Object.keys(sim.state().shas).length, 40);
  assert.equal(sim.state().shas[1], undefined);
  assert.equal(fs.existsSync(sim.file('auto-smoke.log.1')), true);
  assert.equal(fs.existsSync(sim.repoDir), false);
});

test('existing clones fetch before ancestry and never check out an older deployment', winOnly, async t => {
  const sim = fixture(t);
  sim.clone();
  sim.refs = lsRemote(main, old);
  sim.write('state.json', { shas: { [sha]: { phase: 'failed' } } });
  assert.equal((await sim.tick()).action, 'idle');
  assert.deepEqual(sim.steps(), ['ls-remote', 'remote', 'fetch', 'merge-base']);
  assert.deepEqual(sim.calls[2].args, [
    'fetch', '--prune', 'origin', 'refs/heads/main:refs/remotes/origin/main',
    '+refs/heads/release/*:refs/remotes/origin/release/*',
  ]);
  sim.refs = lsRemote(head('main', merged));
  sim.write('state.json', { lastDeployedSha: sha });
  assert.equal((await sim.tick()).action, 'idle');
  assert.deepEqual(sim.steps().slice(4), ['ls-remote', 'remote', 'fetch', 'merge-base']);
});

test('linked worktrees, wrong HEAD and dirty clones cannot reach the build or deploy', winOnly, async t => {
  const sim = fixture(t, { deferGpuComputeMiB: 0 });
  fs.mkdirSync(sim.repoDir);
  fs.writeFileSync(sim.file('repo/.git'), 'gitdir: ../elsewhere');
  await assert.rejects(sim.tick(), /standalone clone/);
  assert.deepEqual(sim.steps(), ['ls-remote']);
  const foreign = fixture(t);
  foreign.clone();
  foreign.remote = 'https://github.com/Acme/other.git';
  await assert.rejects(foreign.tick(), /remote does not match/);
  assert.ok(!foreign.steps().includes('checkout'));
  for (const mismatch of [{ dirty: 'M README.md' }, { head: merged }]) {
    const invalid = fixture(t);
    Object.assign(invalid, mismatch);
    await assert.rejects(invalid.tick(), /Wrong HEAD or dirty/);
    assert.ok(!invalid.steps().includes('cmd.exe'));
    assert.ok(!invalid.steps().includes(install));
  }
});

for (const [step, stage] of [['cmd.exe', 'npm_ci'], ['npm', 'build'], [invariants, 'invariants'], [all, 'all'], [smoke, 'smoke']]) {
  test(`${stage} failure posts failure and skips install`, async t => {
    const sim = fixture(t);
    sim.fail = step;
    if (stage === 'build') {
      sim.clone();
      fs.mkdirSync(sim.file('repo/node_modules'));
      sim.write('state.json', {
        npmLockSha256: '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
      });
    }
    const result = await sim.tick({ platform: stage === 'build' ? 'darwin' : 'win32' });
    assert.deepEqual(result, { ok: false, action: 'test_failed', sha, stage });
    assert.deepEqual(sim.statuses(), ['state=pending', 'state=failure']);
    const desc = sim.calls.at(-1).args.find(arg => arg.startsWith('description='));
    assert.ok(desc.includes(stage) && desc.slice(12).length <= 140);
    assert.equal(sim.state().shas[sha].phase, 'failed');
    assert.equal(sim.state().lastDeployedSha, '');
    assert.equal(sim.steps().includes(install), false);
    assert.equal((await sim.tick()).action, 'idle');
  });
}

test('green gate installs silently, settles and requires reported success before verification', winOnly, async t => {
  const sim = fixture(t, { testTimeoutMs: 123456 });
  sim.fail = 'nvidia-smi';
  sim.settling = ['offline', 'ready'];
  assert.deepEqual(await sim.tick(), { ok: true, action: 'verified', sha });
  assert.deepEqual(sim.steps(), [
    'ls-remote', 'nvidia-smi', 'clone', 'fetch', 'checkout', 'clean', 'rev-parse', 'status', 'gh',
    'cmd.exe', 'cmd.exe', invariants, all, smoke, install, probe, probe, final,
  ]);
  assert.deepEqual(sim.sleeps, [3000]);
  assert.deepEqual(sim.calls[2].args, ['clone', '--no-checkout', repoUrl, sim.repoDir]);
  assert.deepEqual(sim.calls[4].args, ['checkout', '--detach', '--force', sha]);
  assert.deepEqual(sim.calls[5].args, ['clean', '-fd']);
  assert.deepEqual(sim.calls[6].args, ['rev-parse', 'HEAD']);
  assert.deepEqual(sim.calls[7].args, ['status', '--porcelain']);
  assert.ok(sim.calls[8].args.includes('context=smoke/win32'));
  assert.ok(sim.calls[8].args.includes(`repos/Acme/agy-studio/statuses/${sha}`));
  assert.deepEqual(sim.calls[9].args, ['/d', '/s', '/c', 'npm', 'ci', '--no-audit', '--no-fund']);
  assert.deepEqual(sim.calls[10].args, ['/d', '/s', '/c', 'npm', 'run', 'build']);
  assert.equal(sim.calls[11].options.timeout, 123456);
  for (const { options } of sim.calls) {
    assert.equal(options.windowsHide, true);
    assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe']);
    assert.equal(options.env.GIT_TERMINAL_PROMPT, '0');
  }
  for (const call of sim.calls.slice(9)) assert.equal(call.options.cwd, sim.repoDir);
  const state = sim.state();
  assert.equal(state.lastDeployedSha, sha);
  assert.equal(state.lastVerifiedSha, sha);
  assert.equal(state.shas[sha].phase, 'verified');
  assert.match(state.npmLockSha256, /^[0-9a-f]{64}$/);
  assert.equal(fs.existsSync(sim.file('run.lock')), false);
});

test('npm ci is reused only with node_modules and unchanged lock contents', winOnly, async t => {
  const sim = fixture(t, { deferGpuComputeMiB: 0 });
  const count = () => sim.calls.filter(c => c.command === 'npm' && c.args[0] === 'ci').length;
  const run = () => sim.tick({ forceSha: sha, platform: 'linux' });
  await run();
  await run();
  assert.equal(count(), 1);
  fs.writeFileSync(sim.file('repo/package-lock.json'), '{"changed": true}');
  await run();
  assert.equal(count(), 2);
  fs.rmdirSync(sim.file('repo/node_modules'));
  await run();
  assert.equal(count(), 3);
});

test('offline deployment waits silently and resumes only doctor and live smoke when ready', winOnly, async t => {
  const sim = fixture(t);
  sim.cdp = 'offline';
  sim.deployedSha = sha.toUpperCase();
  assert.deepEqual(await sim.tick(), { ok: true, action: 'deployed_awaiting_cdp', sha });
  assert.equal(sim.state().lastDeployedSha, sha);
  assert.equal(sim.state().lastVerifiedSha, '');
  assert.equal(sim.state().shas[sha].phase, 'deployed_awaiting_cdp');
  assert.deepEqual(sim.steps().slice(-4), [install, probe, probe, 'gh']);
  assert.deepEqual(sim.statuses(), ['state=pending', 'state=pending']);
  assert.ok(sim.calls.at(-1).args.includes('description=Win32 tests & live deploy ok; waiting for Antigravity Desktop CDP'));
  sim.calls.length = 0;
  sim.cdp = 'needs_restart';
  assert.deepEqual(await sim.tick(), { ok: true, action: 'awaiting_cdp', sha });
  assert.deepEqual(sim.steps(), ['ls-remote', doctor]);
  sim.calls.length = 0;
  sim.cdp = 'ready';
  sim.deployedSha = sha;
  assert.deepEqual(await sim.tick(), { ok: true, action: 'verified', sha });
  assert.deepEqual(sim.steps(), ['ls-remote', doctor, probe, final]);
  assert.equal(sim.state().lastVerifiedSha, sha);
});

test('misaligned or mismatched offline deployments report failure instead of waiting', winOnly, async t => {
  for (const mismatch of [{ aligned: false }, { deployedSha: merged }]) {
    const sim = fixture(t);
    Object.assign(sim, { cdp: 'needs_restart' }, mismatch);
    assert.deepEqual(await sim.tick(), { ok: false, action: 'smoke_failed', sha, failures: ['probe_failed'] });
    assert.equal(sim.steps().at(-1), final);
    assert.equal(sim.state().shas[sha].phase, 'failed');
    assert.equal(sim.state().lastVerifiedSha, '');
  }
});

test('status errors preserve the gate and missing final confirmation cannot verify', winOnly, async t => {
  const sim = fixture(t);
  sim.ghError = true;
  sim.final = { ok: true, reported: false };
  assert.deepEqual(await sim.tick(), {
    ok: false, action: 'smoke_failed', sha, failures: ['github_status_not_reported'],
  });
  assert.ok(sim.steps().includes(install));
  assert.equal(sim.state().shas[sha].phase, 'failed');
  assert.equal(sim.state().lastVerifiedSha, '');
  assert.match(fs.readFileSync(sim.file('auto-smoke.log'), 'utf8'), /GitHub status pending/);
});

test('failed install records failure before any live smoke', winOnly, async t => {
  const sim = fixture(t);
  sim.fail = install;
  assert.equal((await sim.tick()).action, 'deploy_failed');
  assert.deepEqual(sim.statuses(), ['state=pending', 'state=failure']);
  assert.equal(sim.state().lastDeployedSha, '');
  assert.equal(sim.state().shas[sha].phase, 'failed');
  assert.ok(!sim.steps().includes(probe));
});
