/**
 * Host resilience, tripwire/safe-mode, proto-wire drift guard, worktree local governance,
 * host contract probes, and domain neutrality regressions.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(TEST_DIR, '..', '..');
const REPO_ROOT = REPO;
const realpathNative = fs.realpathSync.native || fs.realpathSync;

const contractsMod = await import(pathToFileURL(path.join(REPO, 'studio', 'host', 'contracts.mjs')).href);
const {
  HOST_CONTRACT_TIERS,
  buildReadOnlyCdpContractProbeExpression,
  evaluateHostContractReport,
} = contractsMod;
const tripwireMod = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'services', 'host-tripwire.mjs')).href);
const protoMod = await import(pathToFileURL(path.join(REPO, 'core', 'shared', 'proto-wire.mjs')).href);
const acRunnerMod = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'services', 'auto-compact-runner.mjs')).href);

const {
  createRepoWorktreeCore,
  isAllowedLocalGovernanceFileRel,
  listRepoWorktreesPorcelainAsync,
  removeRepoWorktreeCore,
} = await import(
  pathToFileURL(path.join(REPO_ROOT, 'studio', 'plugin', 'maga-git-workflow', 'lib', 'worktree-core.mjs')).href
);

const { evaluateHookPayloadWithOptions } = await import(
  pathToFileURL(path.join(REPO_ROOT, 'studio', 'plugin', 'maga-git-workflow', 'hooks', 'git-guard.mjs')).href
);

const { HOST_CONTRACTS, inspectReadOnlyConversationSqlite, runHostContractProbe } = await import(
  pathToFileURL(path.join(REPO_ROOT, 'studio', 'probe-host.mjs')).href
);

function encodeVarint(n) {
  const bytes = [];
  let v = BigInt(n);
  while (v >= 0x80n) {
    bytes.push(Number(v & 0x7fn) | 0x80);
    v >>= 7n;
  }
  bytes.push(Number(v));
  return Buffer.from(bytes);
}

function encodeField(fieldNo, wireType, payload) {
  const tag = encodeVarint((BigInt(fieldNo) << 3n) | BigInt(wireType));
  if (wireType === 0) return Buffer.concat([tag, encodeVarint(payload)]);
  if (wireType === 2) {
    const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
    return Buffer.concat([tag, encodeVarint(body.length), body]);
  }
  return Buffer.concat([tag, Buffer.from(payload)]);
}

function normalizeProtoMap(map) {
  const out = {};
  for (const [k, v] of [...map.entries()].sort((a, b) => a[0] - b[0])) {
    out[k] = v instanceof Uint8Array ? Buffer.from(v).toString('hex') : v;
  }
  return out;
}

function extractStandaloneProtoDecoder(relPath) {
  const src = fs.readFileSync(path.join(REPO, relPath), 'utf8');
  const m = src.match(/function parseProtoFields\(buf\) \{[\s\S]*?\n\}/);
  assert.ok(m, `${relPath} must contain standalone parseProtoFields(buf)`);
  return new Function(`"use strict"; ${m[0]}; return parseProtoFields;`)();
}

function git(cwd, args, extraEnv = {}) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function createTempRepo() {
  const dir = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-gov-wt-')));
  execFileSync('git', ['init', '-b', 'main', dir], { stdio: 'ignore' });
  git(dir, ['config', 'user.name', 'MAGA Test']);
  git(dir, ['config', 'user.email', 'test@maga.local']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# Demo\n', 'utf8');
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

// ============================================================================
// 1. Host-drift tripwire, pause/safe-mode & canonical proto-wire drift guard
// ============================================================================

test('Track A: host version helpers, 2-probe tripwire confirmation, baseline auto-clear & user_override', async () => {
  assert.equal(contractsMod.VERIFIED_HOST_BASELINES.latestVerifiedVersion, '2.39.0');
  assert.equal(contractsMod.compareHostVersions('2.36.0', '2.36.0'), 0);
  assert.equal(contractsMod.compareHostVersions('2.37.0', '2.36.0'), 1);
  assert.equal(contractsMod.compareHostVersions('2.36.1', '2.36.0'), 1);
  assert.equal(contractsMod.compareHostVersions('2.35.9', '2.36.0'), -1);
  assert.equal(contractsMod.compareHostVersions('unknown', '2.36.0'), null);

  assert.equal(contractsMod.isHostVersionAboveBaseline('2.36.0', '2.36.0'), false);
  assert.equal(contractsMod.isHostVersionAboveBaseline('2.36.1', '2.36.0'), true);
  assert.equal(contractsMod.isHostVersionAboveBaseline('2.37.0', '2.36.0'), true);
  assert.equal(contractsMod.isHostVersionAboveBaseline('unknown', '2.36.0'), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maga-lts-tripwire-'));
  const optsFile = path.join(tmpDir, 'daemon-options.json');
  tripwireMod.resetHostDriftTripwireState();
  try {
    // Preserve unrelated options across pause/resume/safe-mode transitions
    fs.writeFileSync(optsFile, JSON.stringify({ autoRelaunch: false }, null, 2));

    const offRes = tripwireMod.setPausedState(true, { optionsFile: optsFile, now: 1000 });
    assert.equal(offRes.paused, true);
    assert.equal(JSON.parse(fs.readFileSync(optsFile, 'utf8')).autoRelaunch, false);

    // Within baseline -> no-op without calling probeFn
    let probeCalls = 0;
    const within = await tripwireMod.runHostDriftTripwire({
      optionsFile: optsFile,
      baselineVersion: '2.36.0',
      detectHostVersionFn: async () => '2.36.0',
      probeFn: async () => {
        probeCalls += 1;
        return { ok: true };
      },
    });
    assert.equal(within.action, 'within_baseline');
    assert.equal(probeCalls, 0);

    // Above baseline while offline -> defers without engaging safeMode
    const offline = await tripwireMod.runHostDriftTripwire({
      optionsFile: optsFile,
      baselineVersion: '2.36.0',
      detectHostVersionFn: async () => '2.37.0',
      probeFn: async () => ({
        ok: false,
        cdpStatus: 'unreachable',
        summary: { sqliteStatus: 'pass' },
        results: [{ id: 'dom.composer_input_box', status: 'fail' }],
      }),
    });
    assert.equal(offline.action, 'deferred_host_offline');
    assert.equal(tripwireMod.readDaemonControlState(optsFile).safeMode, null);

    // Above baseline and passes probe -> caches lastVerifiedHostCheck and skips repeat probe
    const verified = await tripwireMod.runHostDriftTripwire({
      optionsFile: optsFile,
      baselineVersion: '2.36.0',
      detectHostVersionFn: async () => '2.37.0',
      probeFn: async () => ({
        ok: true,
        status: 'verified',
        hostVersion: '2.37.0',
        cdpStatus: 'connected',
        summary: { sqliteStatus: 'pass' },
      }),
      now: 2000,
    });
    assert.equal(verified.action, 'verified_newer_host');
    const cached = await tripwireMod.runHostDriftTripwire({
      optionsFile: optsFile,
      baselineVersion: '2.36.0',
      detectHostVersionFn: async () => '2.37.0',
      probeFn: async () => {
        throw new Error('should not re-probe verified version');
      },
    });
    assert.equal(cached.action, 'already_verified');

    // P1-b: Newer host (2.38.0) 1st failing probe -> failure_pending_confirm (does NOT trigger safeMode yet)
    const failingProbe = async () => ({
      ok: false,
      status: 'broken',
      hostVersion: '2.38.0',
      cdpStatus: 'connected',
      summary: { sqliteStatus: 'pass' },
      results: [
        { id: 'dom.composer_input_box', status: 'fail' },
        { id: 'fiber.react_root_attachment', status: 'pass' },
      ],
    });
    const fail1 = await tripwireMod.runHostDriftTripwire({
      optionsFile: optsFile,
      baselineVersion: '2.36.0',
      confirmDelayMs: 20_000,
      detectHostVersionFn: async () => '2.38.0',
      probeFn: failingProbe,
      now: 3000,
    });
    assert.equal(fail1.ok, true);
    assert.equal(fail1.action, 'failure_pending_confirm');
    assert.equal(tripwireMod.readDaemonControlState(optsFile).safeMode, null);

    // Earlier than confirmDelayMs still holds pending instead of tripping immediately
    const failEarly = await tripwireMod.runHostDriftTripwire({
      optionsFile: optsFile,
      baselineVersion: '2.36.0',
      confirmDelayMs: 20_000,
      detectHostVersionFn: async () => '2.38.0',
      probeFn: failingProbe,
      now: 10_000,
    });
    assert.equal(failEarly.action, 'failure_pending_confirm');
    assert.equal(failEarly.attempts, 2);
    assert.equal(tripwireMod.readDaemonControlState(optsFile).safeMode, null);

    // 2nd confirmed failure after confirmDelayMs engages safeMode
    const fail2 = await tripwireMod.runHostDriftTripwire({
      optionsFile: optsFile,
      baselineVersion: '2.36.0',
      confirmDelayMs: 20_000,
      detectHostVersionFn: async () => '2.38.0',
      probeFn: failingProbe,
      now: 25_000,
    });
    assert.equal(fail2.ok, false);
    assert.equal(fail2.action, 'safe_mode_engaged');
    assert.deepEqual(fail2.failedContracts, ['dom.composer_input_box']);
    const ctrl = tripwireMod.readDaemonControlState(optsFile);
    assert.equal(ctrl.safeMode?.active, true);
    assert.equal(ctrl.safeMode?.hostVersion, '2.38.0');

    // P2-1: Stale `host_contract_drift` safeMode auto-clears once baseline catches up to hostVersion
    const cleared = await tripwireMod.runHostDriftTripwire({
      optionsFile: optsFile,
      baselineVersion: '2.38.0',
      detectHostVersionFn: async () => '2.38.0',
      now: 26_000,
    });
    assert.equal(cleared.action, 'cleared_within_baseline');
    assert.equal(tripwireMod.readDaemonControlState(optsFile).safeMode, null);

    // Manual safeMode is NOT auto-cleared by baseline check
    tripwireMod.setSafeModeState(
      { active: true, reason: 'manual_safe_mode', hostVersion: 'manual', failedContracts: [] },
      { optionsFile: optsFile, now: 27_000 }
    );
    const manualKept = await tripwireMod.runHostDriftTripwire({
      optionsFile: optsFile,
      baselineVersion: '2.38.0',
      detectHostVersionFn: async () => '2.38.0',
      now: 28_000,
    });
    assert.equal(manualKept.action, 'within_baseline');
    assert.equal(tripwireMod.readDaemonControlState(optsFile).safeMode?.reason, 'manual_safe_mode');

    // P2-2: `on` clears paused + safeMode and records user_override so same host is not re-probed
    const onRes = tripwireMod.setPausedState(false, {
      optionsFile: optsFile,
      overrideHostVersion: '2.39.0',
      now: 30_000,
    });
    assert.equal(onRes.paused, false);
    assert.equal(onRes.safeMode, null);
    assert.equal(onRes.lastVerifiedHostCheck?.status, 'user_override');

    const skipOverride = await tripwireMod.runHostDriftTripwire({
      optionsFile: optsFile,
      baselineVersion: '2.36.0',
      detectHostVersionFn: async () => '2.39.0',
      probeFn: async () => {
        throw new Error('user_override must suppress re-probing');
      },
      now: 31_000,
    });
    assert.equal(skipOverride.action, 'already_verified');
    assert.equal(skipOverride.status, 'user_override');

    const saved = JSON.parse(fs.readFileSync(optsFile, 'utf8'));
    assert.equal(saved.autoRelaunch, false);
    assert.equal(saved.paused, false);
    assert.equal(saved.safeMode, null);
  } finally {
    tripwireMod.resetHostDriftTripwireState();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Track A (P1-a): sync-loop hostDriftMonitor detects in-place upgrade, retries offline on CDP attach & confirms', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maga-lts-monitor-'));
  const optsFile = path.join(tmpDir, 'daemon-options.json');
  const tracker = new Map();
  let now = 1000;
  let hostVer = '2.36.0';
  let hostSig = '2.36.0|aaa';
  let cdpUp = false;
  let probeCalls = 0;

  try {
    const monitor = tripwireMod.createHostDriftMonitor({
      pollIntervalMs: 60_000,
      confirmDelayMs: 20_000,
      optionsFile: optsFile,
      nowFn: () => now,
      detectFingerprintFn: async () => ({ version: hostVer, sig: hostSig }),
      runTripwireFn: (args) =>
        tripwireMod.runHostDriftTripwire({
          ...args,
          baselineVersion: '2.36.0',
          failureTracker: tracker,
          detectHostVersionFn: async () => hostVer,
          probeFn: async () => {
            probeCalls += 1;
            if (!cdpUp) return { ok: false, cdpStatus: 'unreachable', summary: { sqliteStatus: 'pass' } };
            return {
              ok: false,
              status: 'broken',
              hostVersion: hostVer,
              cdpStatus: 'connected',
              summary: { sqliteStatus: 'pass' },
              results: [{ id: 'dom.composer_input_box', status: 'fail' }],
            };
          },
        }),
    });

    // Initial tick at baseline 2.36.0 -> within_baseline, 0 probes
    const t1 = await monitor.tick({ cdpReachable: false });
    assert.equal(t1.action, 'within_baseline');
    assert.equal(probeCalls, 0);

    // 10s later, same sig -> skipped (idle) without re-statting
    now += 10_000;
    const t2 = await monitor.tick({ cdpReachable: false });
    assert.equal(t2.skipped, true);

    // 60s later, AGY auto-updated in-place to 2.38.0 while CDP is still down -> defers
    now += 55_000;
    hostVer = '2.38.0';
    hostSig = '2.38.0|bbb';
    const t3 = await monitor.tick({ cdpReachable: false });
    assert.equal(t3.action, 'deferred_host_offline');
    assert.equal(probeCalls, 1);

    // 2s later, CDP attaches -> retries immediately without waiting another 60s, gets 1st failure pending confirm
    now += 2000;
    cdpUp = true;
    const t4 = await monitor.tick({ cdpReachable: true });
    assert.equal(t4.action, 'failure_pending_confirm');
    assert.equal(probeCalls, 2);
    assert.equal(tripwireMod.readDaemonControlState(optsFile).safeMode, null);

    // Before confirmDelayMs -> idle (respects backoff)
    now += 10_000;
    const t5 = await monitor.tick({ cdpReachable: true });
    assert.equal(t5.skipped, true);

    // After confirmDelayMs -> 2nd failing probe engages safeMode
    now += 12_000;
    const t6 = await monitor.tick({ cdpReachable: true });
    assert.equal(t6.action, 'safe_mode_engaged');
    assert.equal(probeCalls, 3);
    assert.equal(tripwireMod.readDaemonControlState(optsFile).safeMode?.active, true);

    // Subsequent ticks stay idle once resolved
    now += 70_000;
    const t7 = await monitor.tick({ cdpReachable: true });
    assert.equal(t7.skipped, true);
    assert.equal(probeCalls, 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Track A: auto-compact-runner and prefs-bundle respect paused & safeMode hermetically', async () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'maga-lts-state-'));
  try {
    const reqDir = path.join(tmpState, 'auto-compact-requests');
    fs.mkdirSync(reqDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmpState, 'studio-prefs.json'),
      JSON.stringify({ schema: 2, autoCompactMode: 'auto' })
    );
    fs.writeFileSync(
      path.join(tmpState, 'daemon-options.json'),
      JSON.stringify({ safeMode: { active: true, reason: 'host_contract_drift' } })
    );

    let dispatched = 0;
    const runner = acRunnerMod.createAutoCompactRunner({
      stateDir: tmpState,
      requestsDir: reqDir,
      dispatchCompact: async () => {
        dispatched += 1;
        return { ok: true };
      },
    });
    const sweepSafe = await runner.sweep();
    assert.equal(sweepSafe.skipped, true);
    assert.equal(sweepSafe.reason, 'safe_mode');
    assert.equal(dispatched, 0);

    fs.writeFileSync(path.join(tmpState, 'daemon-options.json'), JSON.stringify({ paused: true }));
    const sweepPaused = await runner.sweep();
    assert.equal(sweepPaused.skipped, true);
    assert.equal(sweepPaused.reason, 'paused');

    // Verify prefs-bundle sets activeConfig.enabled=false and safeModeActive=true in an isolated ANTI_CLAUDE_STATE_DIR
    const userDir = path.join(tmpState, 'user');
    fs.mkdirSync(userDir, { recursive: true });
    fs.writeFileSync(path.join(userDir, 'config.json'), JSON.stringify({ enabled: true }));
    fs.writeFileSync(path.join(userDir, 'custom.css'), '');
    fs.writeFileSync(path.join(userDir, 'custom.js'), '');
    fs.writeFileSync(path.join(userDir, 'i18n.override.json'), '{}');
    fs.writeFileSync(
      path.join(tmpState, 'daemon-options.json'),
      JSON.stringify({ paused: false, safeMode: { active: true, reason: 'test' } })
    );

    const prefsProbeOut = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { rebuildBundleIfNeeded, getActiveConfig } from ${JSON.stringify(
          pathToFileURL(path.join(REPO, 'core', 'daemon', 'prefs-bundle.mjs')).href
        )};
         rebuildBundleIfNeeded();
         console.log(JSON.stringify(getActiveConfig()));`,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, ANTI_CLAUDE_STATE_DIR: tmpState },
      }
    );
    const activeCfg = JSON.parse(prefsProbeOut.trim().split('\n').pop());
    assert.equal(activeCfg.enabled, false);
    assert.equal(activeCfg.safeModeActive, true);
    assert.equal(activeCfg.paused, false);
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('Track B: canonical proto-wire decoder matches standalone plugin hooks (drift guard)', async () => {
  const nestedSub = encodeField(2, 2, 'read_file');
  const goldenBuf = Buffer.concat([
    encodeField(1, 0, 42),
    encodeField(2, 0, 123456),
    encodeField(3, 0, (1n << 55n) + 7n),
    encodeField(4, 1, Buffer.alloc(8, 0xaa)),
    encodeField(5, 2, 'parent-cid-1234'),
    encodeField(6, 2, nestedSub),
    encodeField(7, 5, Buffer.alloc(4, 0x55)),
    encodeField(8, 0, 10),
    encodeField(8, 0, 20),
  ]);

  const multi = protoMod.parseProtoFields(goldenBuf);
  assert.deepEqual(multi.get(8), [10, 20]);
  assert.equal(protoMod.readUtf8(multi.get(5)?.[0]), 'parent-cid-1234');
  assert.equal(protoMod.getSafeCid('  conv-123_abc.def '), 'conv-123_abc.def');
  assert.equal(protoMod.getSafeCid('../bad'), '');

  // Truncated wireType 1 / 2 / 5 buffers must never throw or overshoot
  const truncatedCases = [
    Buffer.alloc(0),
    Buffer.concat([encodeVarint((1 << 3) | 1), Buffer.from([1, 2, 3])]),
    Buffer.concat([encodeVarint((2 << 3) | 5), Buffer.from([1, 2])]),
    Buffer.concat([encodeVarint((3 << 3) | 2), encodeVarint(999), Buffer.from('short')]),
    Buffer.concat([goldenBuf, encodeVarint((9 << 3) | 1), Buffer.from([0x11, 0x22])]),
  ];

  const { parseProtoFieldsLast: compactParse } = await import(
    pathToFileURL(path.join(REPO, 'studio', 'plugin', 'maga-auto-compact', 'hooks', 'core.gen.mjs')).href
  );
  const { parseProtoFieldsLast: gateParse } = await import(
    pathToFileURL(path.join(REPO, 'studio', 'plugin', 'maga-opus-gate', 'hooks', 'lib', 'core.gen.mjs')).href
  );

  for (const buf of [goldenBuf, ...truncatedCases]) {
    const canonical = normalizeProtoMap(protoMod.parseProtoFieldsLast(buf));
    assert.deepEqual(normalizeProtoMap(compactParse(buf)), canonical, 'compact-check core.gen parseProtoFieldsLast drifted');
    assert.deepEqual(normalizeProtoMap(gateParse(buf)), canonical, 'gate-check core.gen parseProtoFieldsLast drifted');
  }
});

// ============================================================================
// 2. Local governance materialization, host contracts & domain neutrality
// ============================================================================

test('worktree-core materializes untracked local governance as isolated copies, skips tracked/hooks, verifies SHA on clean, and blocks forged manifests', async () => {
  const repo = createTempRepo();
  const extDir = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-gov-ext-')));
  try {
    // Untracked local governance in primary checkout: AGENTS.md, ENV.md, symlinked GEMINI.md, .agents/skills, plus .agents/hooks (must NOT copy!)
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Local Governance\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'ENV.md'), 'CLUSTER_HOST=192.0.2.1\n', 'utf8');
    const sharedGemini = path.join(extDir, 'GEMINI.md');
    fs.writeFileSync(sharedGemini, '# Shared Research Constitution\n', 'utf8');
    if (process.platform !== 'win32') {
      fs.symlinkSync(sharedGemini, path.join(repo, 'GEMINI.md'));
    } else {
      fs.writeFileSync(path.join(repo, 'GEMINI.md'), '# Shared Research Constitution\n', 'utf8');
    }
    fs.mkdirSync(path.join(repo, '.agents', 'skills', 'demo-skill'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.agents', 'skills', 'demo-skill', 'SKILL.md'), '# Skill\n', 'utf8');
    fs.mkdirSync(path.join(repo, '.agents', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.agents', 'hooks.json'), '{"maga-git-guardrail":{}}\n', 'utf8');
    fs.writeFileSync(path.join(repo, '.agents', 'hooks', 'guard.mjs'), '// hook\n', 'utf8');
    fs.writeFileSync(path.join(repo, '.git', 'info', 'exclude'), '/AGENTS.md\n/ENV.md\n/GEMINI.md\n/.agents\n', 'utf8');

    const listed0 = await listRepoWorktreesPorcelainAsync(repo);
    const mainEntry = listed0.worktrees.find((w) => w.isMain);

    const created = await createRepoWorktreeCore(mainEntry, { branch: 'feat/gov-copy', commonDir: listed0.commonDir });
    assert.equal(created.ok, true);
    const wtPath = created.worktreePath;

    // 1. Governance files materialized as regular isolated files (zero symlinks -> zero write-through to main!)
    for (const rel of ['AGENTS.md', 'ENV.md', 'GEMINI.md', '.agents/skills/demo-skill/SKILL.md']) {
      const p = path.join(wtPath, ...rel.split('/'));
      const lst = fs.lstatSync(p);
      assert.equal(lst.isFile(), true, `${rel} must exist as regular file`);
      assert.equal(lst.isSymbolicLink(), false, `${rel} must NOT be a symlink`);
    }
    assert.equal(fs.existsSync(path.join(wtPath, '.agents', 'hooks.json')), false, '.agents/hooks.json must NOT be copied');
    assert.equal(fs.existsSync(path.join(wtPath, '.agents', 'hooks')), false, '.agents/hooks must NOT be copied');

    // Writing to <wt>/AGENTS.md does NOT mutate <main>/AGENTS.md
    fs.writeFileSync(path.join(wtPath, 'AGENTS.md'), '# Edited inside worktree\n', 'utf8');
    assert.equal(fs.readFileSync(path.join(repo, 'AGENTS.md'), 'utf8'), '# Local Governance\n');

    // git status inside worktree stays clean because exclude covers governance paths
    assert.equal(git(wtPath, ['status', '--porcelain']), '');

    // 2. Removing worktree while <wt>/AGENTS.md has unsaved modifications preserves it and refuses removal
    const listed1 = await listRepoWorktreesPorcelainAsync(repo);
    const failRm = await removeRepoWorktreeCore(mainEntry, listed1.worktrees, { worktreePath: wtPath });
    assert.equal(failRm.ok, false);
    assert.deepEqual(failRm.modifiedGovernanceFiles, ['AGENTS.md']);
    assert.equal(fs.existsSync(path.join(wtPath, '.agents', 'skills', 'demo-skill', 'SKILL.md')), true, 'unmodified files restored on failed remove');

    // 3. Forged manifest entries (`../README.md` or `.agents/hooks.json`) are rejected by allowlist
    assert.equal(isAllowedLocalGovernanceFileRel('../README.md'), false);
    assert.equal(isAllowedLocalGovernanceFileRel('README.md'), false);
    assert.equal(isAllowedLocalGovernanceFileRel('.agents/hooks.json'), false);
    assert.equal(isAllowedLocalGovernanceFileRel('.agents/rules/anchors.local.md'), true);

    // Restore original AGENTS.md content -> clean remove succeeds and deletes branch cleanly
    fs.writeFileSync(path.join(wtPath, 'AGENTS.md'), '# Local Governance\n', 'utf8');
    git(repo, ['merge', '--ff-only', 'feat/gov-copy']);
    const okRm = await removeRepoWorktreeCore(mainEntry, listed1.worktrees, {
      worktreePath: wtPath,
      deleteBranch: true,
    });
    assert.equal(okRm.ok, true);
    assert.equal(fs.existsSync(wtPath), false);

    // 4. Tracked AGENTS.md in Git is NEVER overwritten by local governance materializer
    git(repo, ['add', '-f', 'AGENTS.md']);
    git(repo, ['commit', '-m', 'track AGENTS.md']);
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Uncommitted local tweak\n', 'utf8');
    const createdTracked = await createRepoWorktreeCore(mainEntry, { branch: 'feat/tracked-agents', commonDir: listed0.commonDir });
    assert.equal(createdTracked.ok, true);
    assert.equal(
      fs.readFileSync(path.join(createdTracked.worktreePath, 'AGENTS.md'), 'utf8').replace(/\r\n/g, '\n'),
      '# Local Governance\n',
      'tracked AGENTS.md comes from Git commit, not overwritten by dirty main file'
    );
    git(repo, ['checkout', '--', 'AGENTS.md']);
    const listed2 = await listRepoWorktreesPorcelainAsync(repo);
    const cleanTracked = await removeRepoWorktreeCore(mainEntry, listed2.worktrees, {
      worktreePath: createdTracked.worktreePath,
      deleteBranch: true,
    });
    assert.equal(cleanTracked.ok, true);
  } finally {
    fs.rmSync(`${repo}-wt`, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(extDir, { recursive: true, force: true });
  }
});

test('git-guard enforces force_ask for structured .agents/locks.json edits and denies shell redirects/self-bypass', () => {
  const repo = createTempRepo();
  const stateDir = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-locks-state-')));
  const pluginsDir = path.join(stateDir, 'plugins');
  try {
    fs.mkdirSync(path.join(repo, '.agents'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.agents', 'locks.json'), '{"schema":1}\n', 'utf8');

    const editAsk = evaluateHookPayloadWithOptions(
      {
        hookEventName: 'PreToolUse',
        cwd: repo,
        toolCall: { name: 'edit_file', args: { Path: path.join(repo, '.agents', 'locks.json') } },
      },
      { stateDir, pluginsDir }
    );
    assert.equal(editAsk.decision, 'force_ask');
    assert.match(editAsk.reason, /locks\.json/);

    // Untracked local-only .agents/locks.json on primary checkout triggers force_ask (cannot dirty tracked main)
    const wtPolicyAsk = evaluateHookPayloadWithOptions(
      {
        hookEventName: 'PreToolUse',
        cwd: repo,
        toolCall: { name: 'write_file', args: { Path: path.join(repo, '.agents', 'locks.json') } },
      },
      { stateDir, pluginsDir, isLocalRepoHook: true, forcedPolicy: { mode: 'worktree-only' } }
    );
    assert.equal(wtPolicyAsk.decision, 'force_ask');
    assert.match(wtPolicyAsk.reason, /locks\.json/);

    // Git-tracked .agents/locks.json on protected main under protect-main / worktree-only MUST route off main first,
    // and only prompt force_ask once on a feature branch / worktree!
    git(repo, ['add', '.agents/locks.json']);
    git(repo, ['commit', '-m', 'track locks.json']);
    const trackedOnMainDeny = evaluateHookPayloadWithOptions(
      {
        hookEventName: 'PreToolUse',
        cwd: repo,
        toolCall: { name: 'edit_file', args: { Path: path.join(repo, '.agents', 'locks.json') } },
      },
      { stateDir, pluginsDir, isLocalRepoHook: true, forcedPolicy: { mode: 'protect-main' } }
    );
    assert.equal(trackedOnMainDeny.decision, 'deny');
    assert.match(trackedOnMainDeny.reason, /protect-main/i);

    git(repo, ['checkout', '-b', 'feat/unlock-param']);
    const trackedOnFeatureAsk = evaluateHookPayloadWithOptions(
      {
        hookEventName: 'PreToolUse',
        cwd: repo,
        toolCall: { name: 'edit_file', args: { Path: path.join(repo, '.agents', 'locks.json') } },
      },
      { stateDir, pluginsDir, isLocalRepoHook: true, forcedPolicy: { mode: 'protect-main' } }
    );
    assert.equal(trackedOnFeatureAsk.decision, 'force_ask');
    assert.match(trackedOnFeatureAsk.reason, /locks\.json/);
    git(repo, ['checkout', 'main']);

    const shellDeny = evaluateHookPayloadWithOptions(
      {
        hookEventName: 'PreToolUse',
        cwd: repo,
        toolCall: { name: 'run_command', args: { CommandLine: 'echo "{}" > .agents/locks.json' } },
      },
      { stateDir, pluginsDir }
    );
    assert.equal(shellDeny.decision, 'deny');
    assert.match(shellDeny.reason, /locks\.json/);
    assert.match(shellDeny.reason, /force_ask/);

    // Inline and exported MAGA_ALLOW_LOCKS_EDIT=1 inside agent's own command MUST NOT self-authorize!
    for (const selfBypassCmd of [
      'MAGA_ALLOW_LOCKS_EDIT=1 echo "{}" > .agents/locks.json',
      'export MAGA_ALLOW_LOCKS_EDIT=1; echo "{}" > .agents/locks.json',
    ]) {
      const bypassAttempt = evaluateHookPayloadWithOptions(
        {
          hookEventName: 'PreToolUse',
          cwd: repo,
          toolCall: { name: 'run_command', args: { CommandLine: selfBypassCmd } },
        },
        { stateDir, pluginsDir }
      );
      assert.equal(bypassAttempt.decision, 'deny', `inline agent bypass must be denied: ${selfBypassCmd}`);
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('studio/host/contracts.mjs & probe-host.mjs stay out of custom.js bundle and evaluate offline/mock-CDP/SQLite states cleanly', async () => {
  // 1. Registry schema & module path provenance
  assert.ok(HOST_CONTRACTS.length >= 10);
  for (const c of HOST_CONTRACTS) {
    assert.ok(HOST_CONTRACT_TIERS.includes(c.tier), `invalid tier on ${c.id}`);
    assert.ok(Array.isArray(c.modulePaths) && c.modulePaths.length >= 1, `missing modulePaths on ${c.id}`);
    for (const rel of c.modulePaths) {
      assert.equal(fs.existsSync(path.join(REPO_ROOT, rel)), true, `contract ${c.id} references missing file ${rel}`);
    }
    if (c.tier === 'host_dispatch' || c.tier === 'hand_encoded_wire') {
      assert.equal(c.writePolicy, 'never_probed_live', `${c.id} must never execute live writes during probe`);
      assert.ok(c.precondition && c.postcondition);
    }
  }

  // 2. Must NOT be bundled into user/custom.js hot path
  const customJs = fs.readFileSync(path.join(REPO_ROOT, 'user', 'custom.js'), 'utf8');
  assert.equal(customJs.includes('HOST_CONTRACTS'), false, 'contracts registry must stay out of user/custom.js');

  // 3. Probe expression is strictly read-only
  const expr = buildReadOnlyCdpContractProbeExpression();
  assert.equal(/\bdispatch\s*\(|\bclick\s*\(|\bfetch\s*\(/.test(expr), false);

  // 4. SQLite read-only schema check + mock CDP evaluation
  let DatabaseSync = null;
  try {
    ({ DatabaseSync } = createRequire(import.meta.url)('node:sqlite'));
  } catch {}

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maga-probe-db-'));
  try {
    if (DatabaseSync) {
      const dbPath = path.join(tmpDir, '11111111-2222-3333-4444-555555555555.db');
      const db = new DatabaseSync(dbPath);
      db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)');
      db.close();
      const sqOk = inspectReadOnlyConversationSqlite({ conversationsDir: tmpDir });
      assert.equal(sqOk.status, 'pass');
    }

    const fullPass = await runHostContractProbe({
      conversationsDir: tmpDir,
      detectAppFingerprintFn: () => ({ version: '2.35.2' }),
      evaluateFn: async () => ({
        ok: true,
        value: {
          hostVersion: '2.35.2',
          dom: {
            'dom.composer_input_box': true,
            'dom.conversation_list_sidebar': true,
            'dom.overview_panel_controls': true,
            'dom.aux_sidebar_toggle': true,
            'dom.sidebar_project_anchors': true,
          },
          fiber: { hasReactFiber: true, hasReduxStore: true, hasNewConvoResourceSelector: true },
        },
      }),
    });
    assert.equal(fullPass.ok, true);
    assert.equal(fullPass.status, 'verified');
    assert.equal(fullPass.hostVersion, '2.35.2');

    const degraded = evaluateHostContractReport({
      hostVersion: '2.36.0',
      cdpSnapshot: {
        dom: { 'dom.composer_input_box': true, 'dom.conversation_list_sidebar': false },
        fiber: { hasReactFiber: true, hasReduxStore: false, hasNewConvoResourceSelector: false },
      },
      sqliteReport: { status: 'pass' },
    });
    assert.equal(degraded.ok, true);
    assert.equal(degraded.status, 'degraded');

    const broken = evaluateHostContractReport({
      hostVersion: '2.36.0',
      cdpSnapshot: {
        dom: { 'dom.composer_input_box': false },
        fiber: { hasReactFiber: false, hasReduxStore: false, hasNewConvoResourceSelector: false },
      },
      sqliteReport: { status: 'pass' },
    });
    assert.equal(broken.ok, false);
    assert.equal(broken.status, 'broken');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('core/studio/user/remote/vendor/install tracked sources stay free of domain-specific ML research jargon', () => {
  const trackedFiles = git(REPO_ROOT, [
    'ls-files',
    '--',
    'core',
    'studio',
    'user/src',
    'remote',
    'install.mjs',
    'vendor',
  ])
    .split(/\r?\n/)
    .filter((rel) => Boolean(rel) && fs.existsSync(path.join(REPO_ROOT, rel)));
  assert.ok(trackedFiles.length > 0, 'expected tracked source files');

  const bannedTermRe = /\b(?:cuda|torch_npu|ascend|slurm|sscl|tpami|neurips|icml|iclr|cvpr|imagenet|max_epochs)\b|论文|消融/i;
  const violations = [];
  for (const rel of trackedFiles) {
    const absPath = path.join(REPO_ROOT, rel);
    const buf = fs.readFileSync(absPath);
    if (buf.includes(0)) continue;
    const match = buf.toString('utf8').match(bannedTermRe);
    if (match) {
      violations.push(`${rel}: ${match[0]}`);
    }
  }
  assert.deepEqual(violations, [], `Unexpected domain-specific ML research jargon in core files: ${violations.join(', ')}`);
});

test('package.json and package-lock.json root versions stay aligned', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package-lock.json'), 'utf8'));
  assert.ok(pkg.version, 'package.json version must be non-empty');
  assert.equal(lock.version, pkg.version, 'package-lock.json top-level version must match package.json');
  assert.equal(
    lock.packages?.['']?.version,
    pkg.version,
    'package-lock.json packages[""].version must match package.json'
  );
});
