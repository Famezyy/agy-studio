import assert, { deepEqual, equal, ok } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path, { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeTempDir as fixtureDir } from '../helpers/tmp.mjs';
import { git as fixtureGit, createTmpRepo } from '../helpers/git.mjs';
import { encodeField, encodeVarint } from '../helpers/sqlite-proto.mjs';

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const ensureDir = dir => fs.mkdirSync(dir, { recursive: true });
const writeJson = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
function expectFields(actual, expected) { for (const [key, value] of Object.entries(expected)) deepEqual(actual[key], value, key); }
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(TEST_DIR, '..', '..');
const REPO_ROOT = REPO;
const contractsMod = await import('../../studio/host/contracts.mjs');
const { HOST_CONTRACT_TIERS, buildReadOnlyCdpContractProbeExpression, evaluateHostContractReport } = contractsMod;
const tripwireMod = await import('../../core/daemon/services/host-tripwire.mjs');
const protoMod = await import('../../core/shared/proto-wire.mjs');
const acRunnerMod = await import('../../core/daemon/services/auto-compact-runner.mjs');
const { createRepoWorktreeCore, isAllowedLocalGovernanceFileRel, listRepoWorktreesPorcelainAsync,
  removeRepoWorktreeCore } = await import('../../studio/plugin/maga-git-workflow/lib/worktree-core.mjs');
const { evaluateHookPayloadWithOptions } = await import('../../studio/plugin/maga-git-workflow/hooks/git-guard.mjs');
const { HOST_CONTRACTS, inspectReadOnlyConversationSqlite, runHostContractProbe } = await import('../../studio/probe-host.mjs');
function normalizeProtoMap(map) {
  const out = {};
  for (const [k, v] of [...map.entries()].sort((a, b) => a[0] - b[0])) { out[k] = v instanceof Uint8Array ? Buffer.from(v).toString('hex') : v; }
  return out;
}
const git = (cwd, args, env) => fixtureGit(cwd, args, { env });
const projectRepo = (t, branch = 'main', initialCommit = true) => createTmpRepo(t, { branch, initialCommit, files: initialCommit ? {
  'README.md': '# Demo\n' } : {} });

test('host version helpers, 2-probe tripwire confirmation, baseline auto-clear & user_override', async () => {
  equal(contractsMod.VERIFIED_HOST_BASELINES.latestVerifiedVersion, '2.40.0'); equal(contractsMod.compareHostVersions('2.36.0', '2.36.0'), 0);
  equal(contractsMod.compareHostVersions('2.37.0', '2.36.0'), 1); equal(contractsMod.compareHostVersions('2.36.1', '2.36.0'), 1);
  equal(contractsMod.compareHostVersions('2.35.9', '2.36.0'), -1); equal(contractsMod.compareHostVersions('unknown', '2.36.0'), null);
  equal(contractsMod.isHostVersionAboveBaseline('2.36.0', '2.36.0'), false); equal(contractsMod.isHostVersionAboveBaseline('2.36.1', '2.36.0'), true);
  equal(contractsMod.isHostVersionAboveBaseline('2.37.0', '2.36.0'), true); equal(contractsMod.isHostVersionAboveBaseline('unknown', '2.36.0'), false);
  const tmpDir = fixtureDir('maga-lts-tripwire-'), optsFile = join(tmpDir, 'daemon-options.json'); tripwireMod.resetHostDriftTripwireState();
  try {
    fs.writeFileSync(optsFile, JSON.stringify({ autoRelaunch: false }, null, 2));
    const offRes = tripwireMod.setPausedState(true, { optionsFile: optsFile, now: 1000 }); equal(offRes.paused, true);
    equal(readJson(optsFile).autoRelaunch, false);
    let probeCalls = 0;
    const within = await tripwireMod.runHostDriftTripwire({ optionsFile: optsFile, baselineVersion: '2.36.0', detectHostVersionFn: async () => '2.36.0',
      probeFn: async () => { probeCalls += 1; return { ok: true }; } });
    equal(within.action, 'within_baseline'); equal(probeCalls, 0);
    const offline = await tripwireMod.runHostDriftTripwire({ optionsFile: optsFile, baselineVersion: '2.36.0', detectHostVersionFn: async () => '2.37.0',
      probeFn: async () => ({ ok: false, cdpStatus: 'unreachable', summary: { sqliteStatus: 'pass' }, results: [{ id: 'dom.composer_input_box',
      status: 'fail' }] }) });
    equal(offline.action, 'deferred_host_offline'); equal(tripwireMod.readDaemonControlState(optsFile).safeMode, null);
    const verified = await tripwireMod.runHostDriftTripwire({ optionsFile: optsFile, baselineVersion: '2.36.0', detectHostVersionFn: async () => '2.37.0',
      probeFn: async () => ({ ok: true, status: 'verified', hostVersion: '2.37.0', cdpStatus: 'connected', summary: { sqliteStatus: 'pass' } }), now: 2000 });
    equal(verified.action, 'verified_newer_host');
    const cached = await tripwireMod.runHostDriftTripwire({ optionsFile: optsFile, baselineVersion: '2.36.0', detectHostVersionFn: async () => '2.37.0',
      probeFn: async () => { throw new Error('should not re-probe verified version'); } });
    equal(cached.action, 'already_verified');
    const failingProbe = async () => ({ ok: false, status: 'broken', hostVersion: '2.38.0', cdpStatus: 'connected', summary: { sqliteStatus: 'pass' }, results: [{
      id: 'dom.composer_input_box', status: 'fail' }, { id: 'fiber.react_root_attachment', status: 'pass' }] });
    const fail1 = await tripwireMod.runHostDriftTripwire({ optionsFile: optsFile, baselineVersion: '2.36.0', confirmDelayMs: 20_000,
      detectHostVersionFn: async () => '2.38.0', probeFn: failingProbe, now: 3000 });
    expectFields(fail1, { ok: true, action: 'failure_pending_confirm' }); equal(tripwireMod.readDaemonControlState(optsFile).safeMode, null);
    const failEarly = await tripwireMod.runHostDriftTripwire({ optionsFile: optsFile, baselineVersion: '2.36.0', confirmDelayMs: 20_000,
      detectHostVersionFn: async () => '2.38.0', probeFn: failingProbe, now: 10_000 });
    expectFields(failEarly, { action: 'failure_pending_confirm', attempts: 2 }); equal(tripwireMod.readDaemonControlState(optsFile).safeMode, null);
    const fail2 = await tripwireMod.runHostDriftTripwire({ optionsFile: optsFile, baselineVersion: '2.36.0', confirmDelayMs: 20_000,
      detectHostVersionFn: async () => '2.38.0', probeFn: failingProbe, now: 25_000 });
    expectFields(fail2, { ok: false, action: 'safe_mode_engaged', failedContracts: ['dom.composer_input_box'] });
    const ctrl = tripwireMod.readDaemonControlState(optsFile); expectFields(ctrl.safeMode, { active: true, hostVersion: '2.38.0' });
    const cleared = await tripwireMod.runHostDriftTripwire({ optionsFile: optsFile, baselineVersion: '2.38.0', detectHostVersionFn: async () => '2.38.0',
      now: 26_000 });
    equal(cleared.action, 'cleared_within_baseline'); equal(tripwireMod.readDaemonControlState(optsFile).safeMode, null);
    tripwireMod.setSafeModeState({ active: true, reason: 'manual_safe_mode', hostVersion: 'manual', failedContracts: [] }, { optionsFile: optsFile, now: 27_000 });
    const manualKept = await tripwireMod.runHostDriftTripwire({ optionsFile: optsFile, baselineVersion: '2.38.0', detectHostVersionFn: async () => '2.38.0',
      now: 28_000 });
    equal(manualKept.action, 'within_baseline'); equal(tripwireMod.readDaemonControlState(optsFile).safeMode?.reason, 'manual_safe_mode');
    const onRes = tripwireMod.setPausedState(false, { optionsFile: optsFile, overrideHostVersion: '2.39.0', now: 30_000 });
    expectFields(onRes, { paused: false, safeMode: null }); equal(onRes.lastVerifiedHostCheck?.status, 'user_override');
    const skipOverride = await tripwireMod.runHostDriftTripwire({ optionsFile: optsFile, baselineVersion: '2.36.0', detectHostVersionFn: async () => '2.39.0',
      probeFn: async () => { throw new Error('user_override must suppress re-probing'); }, now: 31_000 });
    expectFields(skipOverride, { action: 'already_verified', status: 'user_override' });
    const saved = readJson(optsFile); expectFields(saved, { autoRelaunch: false, paused: false, safeMode: null });
  } finally { tripwireMod.resetHostDriftTripwireState(); fs.rmSync(tmpDir, { recursive: true, force: true }); }
});

test('sync-loop hostDriftMonitor detects in-place upgrade, retries offline on CDP attach & confirms', async () => {
  const tmpDir = fixtureDir('maga-lts-monitor-'), optsFile = join(tmpDir, 'daemon-options.json'), tracker = new Map();
  let now = 1000;
  let hostVer = '2.36.0';
  let hostSig = '2.36.0|aaa';
  let cdpUp = false;
  let probeCalls = 0;
  try {
    const monitor = tripwireMod.createHostDriftMonitor({ pollIntervalMs: 60_000, confirmDelayMs: 20_000, optionsFile: optsFile, nowFn: () => now,
      detectFingerprintFn: async () => ({ version: hostVer, sig: hostSig }), runTripwireFn: (args) => tripwireMod.runHostDriftTripwire({ ...args,
      baselineVersion: '2.36.0', failureTracker: tracker, detectHostVersionFn: async () => hostVer, probeFn: async () => {
      probeCalls += 1;
      if (!cdpUp) return { ok: false, cdpStatus: 'unreachable', summary: { sqliteStatus: 'pass' } };
      return { ok: false, status: 'broken', hostVersion: hostVer, cdpStatus: 'connected', summary: { sqliteStatus: 'pass' }, results: [{
        id: 'dom.composer_input_box', status: 'fail' }] };
    } }) });
    const t1 = await monitor.tick({ cdpReachable: false }); equal(t1.action, 'within_baseline'); equal(probeCalls, 0); now += 10_000;
    const t2 = await monitor.tick({ cdpReachable: false }); equal(t2.skipped, true); now += 55_000; hostVer = '2.38.0'; hostSig = '2.38.0|bbb';
    const t3 = await monitor.tick({ cdpReachable: false }); equal(t3.action, 'deferred_host_offline'); equal(probeCalls, 1); now += 2000; cdpUp = true;
    const t4 = await monitor.tick({ cdpReachable: true }); equal(t4.action, 'failure_pending_confirm'); equal(probeCalls, 2);
    equal(tripwireMod.readDaemonControlState(optsFile).safeMode, null); now += 10_000;
    const t5 = await monitor.tick({ cdpReachable: true }); equal(t5.skipped, true); now += 12_000;
    const t6 = await monitor.tick({ cdpReachable: true }); equal(t6.action, 'safe_mode_engaged'); equal(probeCalls, 3);
    equal(tripwireMod.readDaemonControlState(optsFile).safeMode?.active, true); now += 70_000;
    const t7 = await monitor.tick({ cdpReachable: true }); equal(t7.skipped, true); equal(probeCalls, 3);
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
});

test('auto-compact-runner and prefs-bundle respect paused & safeMode hermetically', async () => {
  const tmpState = fixtureDir('maga-lts-state-');
  try {
    const reqDir = join(tmpState, 'auto-compact-requests'); ensureDir(reqDir);
    writeJson(join(tmpState, 'studio-prefs.json'), { schema: 2, autoCompactMode: 'auto' });
    writeJson(join(tmpState, 'daemon-options.json'), { safeMode: { active: true, reason: 'host_contract_drift' } });
    let dispatched = 0;
    const runner = acRunnerMod.createAutoCompactRunner({ stateDir: tmpState, requestsDir: reqDir, dispatchCompact: async () => { dispatched += 1;
    return { ok: true }; } });
    const sweepSafe = await runner.sweep(); expectFields(sweepSafe, { skipped: true, reason: 'safe_mode' }); equal(dispatched, 0);
    writeJson(join(tmpState, 'daemon-options.json'), { paused: true });
    const sweepPaused = await runner.sweep(); expectFields(sweepPaused, { skipped: true, reason: 'paused' });
    const userDir = join(tmpState, 'user'); ensureDir(userDir); writeJson(join(userDir, 'config.json'), { enabled: true });
    fs.writeFileSync(join(userDir, 'custom.css'), ''); fs.writeFileSync(join(userDir, 'custom.js'), '');
    fs.writeFileSync(join(userDir, 'i18n.override.json'), '{}');
    writeJson(join(tmpState, 'daemon-options.json'), { paused: false, safeMode: { active: true, reason: 'test' } });
    const prefsProbeOut = execFileSync(process.execPath, ['--input-type=module', '-e', `import { rebuildBundleIfNeeded, getActiveConfig } from ${JSON.stringify(
      pathToFileURL(join(REPO, 'core', 'daemon', 'prefs-bundle.mjs')).href)};
         rebuildBundleIfNeeded();
         console.log(JSON.stringify(getActiveConfig()));`],
      { encoding: 'utf8', env: { ...process.env, ANTI_CLAUDE_STATE_DIR: tmpState } });
    const activeCfg = JSON.parse(prefsProbeOut.trim().split('\n').pop()); expectFields(activeCfg, { enabled: false, safeModeActive: true, paused: false });
  } finally { fs.rmSync(tmpState, { recursive: true, force: true }); }
});

test('canonical proto-wire decoder matches standalone plugin hooks (drift guard)', async () => {
  const nestedSub = encodeField(2, 2, 'read_file');
  const goldenBuf = Buffer.concat([encodeField(1, 0, 42), encodeField(2, 0, 123456), encodeField(3, 0, (1n << 55n) + 7n), encodeField(4, 1, Buffer.alloc(8, 0xaa)),
    encodeField(5, 2, 'parent-cid-1234'), encodeField(6, 2, nestedSub), encodeField(7, 5, Buffer.alloc(4, 0x55)), encodeField(8, 0, 10), encodeField(8, 0, 20)]);
  const multi = protoMod.parseProtoFields(goldenBuf); deepEqual(multi.get(8), [10, 20]); equal(protoMod.readUtf8(multi.get(5)?.[0]), 'parent-cid-1234');
  equal(protoMod.getSafeCid('  conv-123_abc.def '), 'conv-123_abc.def'); equal(protoMod.getSafeCid('../bad'), '');
  const truncatedCases = [Buffer.alloc(0), Buffer.concat([encodeVarint((1 << 3) | 1), Buffer.from([1, 2, 3])]), Buffer.concat([encodeVarint((2 << 3) | 5),
    Buffer.from([1, 2])]), Buffer.concat([encodeVarint((3 << 3) | 2), encodeVarint(999), Buffer.from('short')]), Buffer.concat([goldenBuf, encodeVarint(
    (9 << 3) | 1), Buffer.from([0x11, 0x22])])];
  const { parseProtoFieldsLast: compactParse } = await import('../../studio/plugin/maga-auto-compact/hooks/core.gen.mjs');
  const { parseProtoFieldsLast: gateParse } = await import('../../studio/plugin/maga-opus-gate/hooks/lib/core.gen.mjs');
  for (const buf of [goldenBuf, ...truncatedCases]) {
    const canonical = normalizeProtoMap(protoMod.parseProtoFieldsLast(buf)); deepEqual(normalizeProtoMap(compactParse(buf)), canonical);
    deepEqual(normalizeProtoMap(gateParse(buf)), canonical);
  }
});

test('worktree-core materializes untracked local governance as isolated copies, skips tracked/hooks, verifies SHA on clean, and blocks forged manifests',
  async (t) => {
  const repo = projectRepo(t), extDir = fixtureDir('maga-gov-ext-');
  try {
    fs.writeFileSync(join(repo, 'AGENTS.md'), '# Local Governance\n'); fs.writeFileSync(join(repo, 'ENV.md'), 'CLUSTER_HOST=192.0.2.1\n');
    const sharedGemini = join(extDir, 'GEMINI.md'); fs.writeFileSync(sharedGemini, '# Shared Research Constitution\n');
    if (process.platform !== 'win32') { fs.symlinkSync(sharedGemini, join(repo, 'GEMINI.md'));
    } else { fs.writeFileSync(join(repo, 'GEMINI.md'), '# Shared Research Constitution\n'); }
    ensureDir(join(repo, '.agents', 'skills', 'demo-skill')); fs.writeFileSync(join(repo, '.agents', 'skills', 'demo-skill', 'SKILL.md'), '# Skill\n');
    ensureDir(join(repo, '.agents', 'hooks')); fs.writeFileSync(join(repo, '.agents', 'hooks.json'), '{"maga-git-guardrail":{}}\n');
    fs.writeFileSync(join(repo, '.agents', 'hooks', 'guard.mjs'), '// hook\n');
    fs.writeFileSync(join(repo, '.git', 'info', 'exclude'), '/AGENTS.md\n/ENV.md\n/GEMINI.md\n/.agents\n');
    const listed0 = await listRepoWorktreesPorcelainAsync(repo);
    const mainEntry = listed0.worktrees.find((w) => w.isMain);
    const created = await createRepoWorktreeCore(mainEntry, { branch: 'feat/gov-copy', commonDir: listed0.commonDir });
    equal(created.ok, true);
    const wtPath = created.worktreePath;
    for (const rel of ['AGENTS.md', 'ENV.md', 'GEMINI.md', '.agents/skills/demo-skill/SKILL.md']) {
      const p = join(wtPath, ...rel.split('/')), lst = fs.lstatSync(p); equal(lst.isFile(), true, `${rel} must exist as regular file`);
      equal(lst.isSymbolicLink(), false, `${rel} must NOT be a symlink`);
    }
    equal(fs.existsSync(join(wtPath, '.agents', 'hooks.json')), false); equal(fs.existsSync(join(wtPath, '.agents', 'hooks')), false);
    fs.writeFileSync(join(wtPath, 'AGENTS.md'), '# Edited inside worktree\n'); equal(fs.readFileSync(join(repo, 'AGENTS.md'), 'utf8'), '# Local Governance\n');
    equal(git(wtPath, ['status', '--porcelain']), '');
    const listed1 = await listRepoWorktreesPorcelainAsync(repo);
    const failRm = await removeRepoWorktreeCore(mainEntry, listed1.worktrees, { worktreePath: wtPath });
    expectFields(failRm, { ok: false, modifiedGovernanceFiles: ['AGENTS.md'] });
    equal(fs.existsSync(join(wtPath, '.agents', 'skills', 'demo-skill', 'SKILL.md')), true);
    for (const [input, expected] of [['../README.md', false], ['README.md', false], ['.agents/hooks.json', false], ['.agents/rules/anchors.local.md',
      true]]) equal(isAllowedLocalGovernanceFileRel(input), expected);
    fs.writeFileSync(join(wtPath, 'AGENTS.md'), '# Local Governance\n'); git(repo, ['merge', '--ff-only', 'feat/gov-copy']);
    const okRm = await removeRepoWorktreeCore(mainEntry, listed1.worktrees, { worktreePath: wtPath, deleteBranch: true });
    equal(okRm.ok, true); equal(fs.existsSync(wtPath), false); git(repo, ['add', '-f', 'AGENTS.md']); git(repo, ['commit', '-m', 'track AGENTS.md']);
    fs.writeFileSync(join(repo, 'AGENTS.md'), '# Uncommitted local tweak\n');
    const createdTracked = await createRepoWorktreeCore(mainEntry, { branch: 'feat/tracked-agents', commonDir: listed0.commonDir });
    equal(createdTracked.ok, true);
    equal(fs.readFileSync(join(createdTracked.worktreePath, 'AGENTS.md'), 'utf8').replace(/\r\n/g, '\n'), '# Local Governance\n');
    git(repo, ['restore', '--', 'AGENTS.md']);
    const listed2 = await listRepoWorktreesPorcelainAsync(repo);
    const cleanTracked = await removeRepoWorktreeCore(mainEntry, listed2.worktrees, { worktreePath: createdTracked.worktreePath, deleteBranch: true });
    equal(cleanTracked.ok, true);
  } finally {
    fs.rmSync(`${repo}-wt`, { recursive: true, force: true }); fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(extDir, { recursive: true, force: true });
  }
});

test('git-guard enforces force_ask for structured .agents/locks.json edits and denies shell redirects/self-bypass', (t) => {
  const repo = projectRepo(t), stateDir = fixtureDir('maga-locks-state-'), pluginsDir = join(stateDir, 'plugins');
  try {
    ensureDir(join(repo, '.agents')); fs.writeFileSync(join(repo, '.agents', 'locks.json'), '{"schema":1}\n');
    const editAsk = evaluateHookPayloadWithOptions({ hookEventName: 'PreToolUse', cwd: repo, toolCall: { name: 'edit_file', args: { Path: join(repo, '.agents',
      'locks.json') } } }, { stateDir, pluginsDir });
    equal(editAsk.decision, 'force_ask'); assert.match(editAsk.reason, /locks\.json/);
    const wtPolicyAsk = evaluateHookPayloadWithOptions({ hookEventName: 'PreToolUse', cwd: repo, toolCall: { name: 'write_file', args: { Path: join(repo,
      '.agents', 'locks.json') } } }, { stateDir, pluginsDir, isLocalRepoHook: true, forcedPolicy: { mode: 'worktree-only' } });
    equal(wtPolicyAsk.decision, 'force_ask'); assert.match(wtPolicyAsk.reason, /locks\.json/); git(repo, ['add', '.agents/locks.json']);
    git(repo, ['commit', '-m', 'track locks.json']);
    const trackedOnMainDeny = evaluateHookPayloadWithOptions({ hookEventName: 'PreToolUse', cwd: repo, toolCall: { name: 'edit_file', args: { Path: join(repo,
      '.agents', 'locks.json') } } }, { stateDir, pluginsDir, isLocalRepoHook: true, forcedPolicy: { mode: 'protect-main' } });
    equal(trackedOnMainDeny.decision, 'deny'); assert.match(trackedOnMainDeny.reason, /protect-main/i); git(repo, ['checkout', '-b', 'feat/unlock-param']);
    const trackedOnFeatureAsk = evaluateHookPayloadWithOptions({ hookEventName: 'PreToolUse', cwd: repo, toolCall: { name: 'edit_file', args: { Path: join(repo,
      '.agents', 'locks.json') } } }, { stateDir, pluginsDir, isLocalRepoHook: true, forcedPolicy: { mode: 'protect-main' } });
    equal(trackedOnFeatureAsk.decision, 'force_ask'); assert.match(trackedOnFeatureAsk.reason, /locks\.json/); git(repo, ['checkout', 'main']);
    const shellDeny = evaluateHookPayloadWithOptions({ hookEventName: 'PreToolUse', cwd: repo, toolCall: { name: 'run_command', args: {
      CommandLine: 'echo "{}" > .agents/locks.json' } } }, { stateDir, pluginsDir });
    equal(shellDeny.decision, 'deny');
    for (const pattern of [/locks\.json/, /force_ask/]) assert.match(shellDeny.reason, pattern);
    for (const selfBypassCmd of ['MAGA_ALLOW_LOCKS_EDIT=1 echo "{}" > .agents/locks.json', 'export MAGA_ALLOW_LOCKS_EDIT=1; echo "{}" > .agents/locks.json']) {
      const bypassAttempt = evaluateHookPayloadWithOptions({ hookEventName: 'PreToolUse', cwd: repo, toolCall: { name: 'run_command', args: {
        CommandLine: selfBypassCmd } } }, { stateDir, pluginsDir });
      equal(bypassAttempt.decision, 'deny', `inline agent bypass must be denied: ${selfBypassCmd}`);
    }
  } finally { fs.rmSync(repo, { recursive: true, force: true }); fs.rmSync(stateDir, { recursive: true, force: true }); }
});

test('studio/host/contracts.mjs & probe-host.mjs stay out of custom.js bundle and evaluate offline/mock-CDP/SQLite states cleanly', async () => {
  ok(HOST_CONTRACTS.length >= 10);
  for (const c of HOST_CONTRACTS) {
    ok(HOST_CONTRACT_TIERS.includes(c.tier), `invalid tier on ${c.id}`);
    ok(Array.isArray(c.modulePaths) && c.modulePaths.length >= 1, `missing modulePaths on ${c.id}`);
    for (const rel of c.modulePaths) { equal(fs.existsSync(join(REPO_ROOT, rel)), true, `contract ${c.id} references missing file ${rel}`); }
    if (c.tier === 'host_dispatch' || c.tier === 'hand_encoded_wire') {
      equal(c.writePolicy, 'never_probed_live', `${c.id} must never execute live writes during probe`); ok(c.precondition && c.postcondition);
    }
  }
  const customJs = fs.readFileSync(join(REPO_ROOT, 'user', 'custom.js'), 'utf8'); equal(customJs.includes('HOST_CONTRACTS'), false);
  const expr = buildReadOnlyCdpContractProbeExpression(); equal(/\bdispatch\s*\(|\bclick\s*\(|\bfetch\s*\(/.test(expr), false);
  let DatabaseSync = null;
  try { ({ DatabaseSync } = createRequire(import.meta.url)('node:sqlite')); } catch {}
  const tmpDir = fixtureDir('maga-probe-db-');
  try {
    if (DatabaseSync) {
      const dbPath = join(tmpDir, '11111111-2222-3333-4444-555555555555.db'), db = new DatabaseSync(dbPath);
      db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)'); db.close();
      const sqOk = inspectReadOnlyConversationSqlite({ conversationsDir: tmpDir }); equal(sqOk.status, 'pass');
    }
    const fullPass = await runHostContractProbe({ conversationsDir: tmpDir, detectAppFingerprintFn: () => ({ version: '2.35.2' }), evaluateFn: async () => ({
      ok: true, value: { hostVersion: '2.35.2', dom: { 'dom.composer_input_box': true, 'dom.conversation_list_sidebar': true, 'dom.overview_panel_controls': true,
      'dom.aux_sidebar_toggle': true, 'dom.sidebar_project_anchors': true }, fiber: { hasReactFiber: true, hasReduxStore: true,
      hasNewConvoResourceSelector: true } } }) });
    expectFields(fullPass, { ok: true, status: 'verified', hostVersion: '2.35.2' });
    const degraded = evaluateHostContractReport({ hostVersion: '2.36.0', cdpSnapshot: { dom: { 'dom.composer_input_box': true,
      'dom.conversation_list_sidebar': false }, fiber: { hasReactFiber: true, hasReduxStore: false, hasNewConvoResourceSelector: false } }, sqliteReport: {
      status: 'pass' } });
    expectFields(degraded, { ok: true, status: 'degraded' });
    const broken = evaluateHostContractReport({ hostVersion: '2.36.0', cdpSnapshot: { dom: { 'dom.composer_input_box': false }, fiber: { hasReactFiber: false,
      hasReduxStore: false, hasNewConvoResourceSelector: false } }, sqliteReport: { status: 'pass' } });
    expectFields(broken, { ok: false, status: 'broken' });
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
});

test('core/studio/desktop/remote/vendor/install tracked sources stay free of domain-specific ML research jargon', () => {
  const trackedFiles = git(REPO_ROOT, ['ls-files', '--cached', '--others', '--exclude-standard', '--', 'core', 'studio', 'desktop', 'remote', 'install.mjs', 'vendor']).split(/\r?\n/).filter((rel) => Boolean(
    rel) && fs.existsSync(join(REPO_ROOT, rel)));
  ok(trackedFiles.length > 0);
  const bannedTermRe = /\b(?:cuda|torch_npu|ascend|slurm|sscl|tpami|neurips|icml|iclr|cvpr|imagenet|max_epochs)\b|论文|消融/i;
  const violations = [];
  for (const rel of trackedFiles) {
    const absPath = join(REPO_ROOT, rel), buf = fs.readFileSync(absPath);
    if (buf.includes(0)) continue;
    const match = buf.toString('utf8').match(bannedTermRe);
    if (match) { violations.push(`${rel}: ${match[0]}`); }
  }
  deepEqual(violations, [], `Unexpected domain-specific ML research jargon in core files: ${violations.join(', ')}`);
});

test('package.json and package-lock.json root & docs-site versions stay aligned', () => {
  const pkg = readJson(join(REPO_ROOT, 'package.json')), lock = readJson(join(REPO_ROOT, 'package-lock.json'));
  const docsPkg = readJson(join(REPO_ROOT, 'docs-site', 'package.json')), docsLock = readJson(join(REPO_ROOT, 'docs-site', 'package-lock.json'));
  ok(pkg.version); equal(lock.version, pkg.version); equal(lock.packages?.['']?.version, pkg.version);
  equal(docsPkg.version, pkg.version); equal(docsLock.version, pkg.version); equal(docsLock.packages?.['']?.version, pkg.version);
});

test('mixed tracked + untracked .agents/rules/ worktree materialization, tracked cleanup skip, and local-rule guard', async (t) => {
  const repo = projectRepo(t);
  try {
    fs.writeFileSync(
      join(repo, '.gitignore'),
      '/.agents/*\n!/.agents/rules/\n/.agents/rules/*\n!/.agents/rules/ui-pure-dom.md\n',
      'utf8'
    );
    ensureDir(join(repo, '.agents', 'rules'));
    ensureDir(join(repo, '.agents', 'memory'));
    fs.writeFileSync(join(repo, '.agents', 'rules', 'ui-pure-dom.md'), '# Tracked UI Rule\n', 'utf8');
    git(repo, ['add', '.gitignore', '.agents/rules/ui-pure-dom.md']);
    git(repo, ['commit', '-m', 'track universal ui rule']);

    fs.writeFileSync(join(repo, '.agents', 'rules', 'local-maintainer.md'), '# Private Maintainer\n', 'utf8');
    fs.writeFileSync(join(repo, '.agents', 'memory', 'MEMORY.md'), '- [quirks](.agents/memory/quirks.md)\n', 'utf8');
    equal(git(repo, ['status', '--porcelain']), '');

    const listed0 = await listRepoWorktreesPorcelainAsync(repo);
    const mainEntry = listed0.worktrees.find((w) => w.isMain);

    // 1. Create worktree: .agents/memory stays shared symlink/junction, .agents/rules is real dir with tracked + copied untracked rules
    const c1 = await createRepoWorktreeCore(mainEntry, { branch: 'feat/mixed-rules-same', commonDir: listed0.commonDir });
    equal(c1.ok, true, `createRepoWorktreeCore failed: ${JSON.stringify(c1)}`);
    const wt1 = c1.worktreePath;
    equal(fs.lstatSync(join(wt1, '.agents', 'memory')).isSymbolicLink(), true, '.agents/memory must stay linked');
    const wtRulesStat = fs.lstatSync(join(wt1, '.agents', 'rules'));
    equal(wtRulesStat.isDirectory() && !wtRulesStat.isSymbolicLink(), true, 'mixed .agents/rules must be a real directory');
    equal(fs.readFileSync(join(wt1, '.agents', 'rules', 'ui-pure-dom.md'), 'utf8'), '# Tracked UI Rule\n');
    const wtLocalStat = fs.lstatSync(join(wt1, '.agents', 'rules', 'local-maintainer.md'));
    equal(wtLocalStat.isFile() && !wtLocalStat.isSymbolicLink(), true, 'untracked local rule must be materialized as regular file');
    equal(fs.readFileSync(join(wt1, '.agents', 'rules', 'local-maintainer.md'), 'utf8'), '# Private Maintainer\n');
    equal(git(repo, ['status', '--porcelain']), '');
    equal(git(wt1, ['status', '--porcelain']), '');
    const excludeText = fs.existsSync(join(repo, '.git', 'info', 'exclude'))
      ? fs.readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8')
      : '';
    equal(/^\/?\.agents\/?$/m.test(excludeText), false, 'must not add blanket /.agents/ exclude when rules are tracked');
    equal(/^\/?\.agents\/rules\/?$/m.test(excludeText), false, 'must not add blanket /.agents/rules/ exclude when rules are tracked');

    // Byte-identical tracked rule must survive cleanup and worktree removal succeeds cleanly
    const listed1 = await listRepoWorktreesPorcelainAsync(repo);
    const rm1 = await removeRepoWorktreeCore(mainEntry, listed1.worktrees, { worktreePath: wt1, deleteBranch: true });
    equal(rm1.ok, true, `identical tracked rule cleanup failed: ${JSON.stringify(rm1)}`);
    equal(rm1.branchDeleted, true);
    equal(fs.existsSync(wt1), false);
    equal(fs.readFileSync(join(repo, '.agents', 'rules', 'local-maintainer.md'), 'utf8'), '# Private Maintainer\n');
    equal(fs.readFileSync(join(repo, '.agents', 'memory', 'MEMORY.md'), 'utf8'), '- [quirks](.agents/memory/quirks.md)\n');

    // 2. Branch-modified tracked rule (divergent from main) must NOT be treated as modified local governance
    const c2 = await createRepoWorktreeCore(mainEntry, { branch: 'feat/mixed-rules-diverged', commonDir: listed0.commonDir });
    equal(c2.ok, true);
    const wt2 = c2.worktreePath;
    fs.writeFileSync(join(wt2, '.agents', 'rules', 'ui-pure-dom.md'), '# Tracked UI Rule v2\n', 'utf8');
    git(wt2, ['add', '.agents/rules/ui-pure-dom.md']);
    git(wt2, ['commit', '-m', 'update tracked ui rule on branch']);
    const listed2 = await listRepoWorktreesPorcelainAsync(repo);
    const rm2 = await removeRepoWorktreeCore(mainEntry, listed2.worktrees, { worktreePath: wt2, deleteBranch: false });
    equal(rm2.ok, true, `branch-modified tracked rule cleanup failed: ${JSON.stringify(rm2)}`);
    equal(fs.existsSync(wt2), false);
    git(repo, ['branch', '-D', 'feat/mixed-rules-diverged']);

    // 3. Modified untracked local rule still blocks cleanup without touching tracked rules
    const c3 = await createRepoWorktreeCore(mainEntry, { branch: 'feat/mixed-rules-local-edit', commonDir: listed0.commonDir });
    equal(c3.ok, true);
    const wt3 = c3.worktreePath;
    fs.writeFileSync(join(wt3, '.agents', 'rules', 'local-maintainer.md'), '# Edited Private Maintainer\n', 'utf8');
    const listed3 = await listRepoWorktreesPorcelainAsync(repo);
    const rm3Blocked = await removeRepoWorktreeCore(mainEntry, listed3.worktrees, { worktreePath: wt3 });
    expectFields(rm3Blocked, { ok: false, error: 'modified_governance_files', modifiedGovernanceFiles: ['.agents/rules/local-maintainer.md'] });
    equal(fs.readFileSync(join(wt3, '.agents', 'rules', 'ui-pure-dom.md'), 'utf8'), '# Tracked UI Rule\n');
    equal(git(wt3, ['status', '--porcelain']), '');
    fs.writeFileSync(join(wt3, '.agents', 'rules', 'local-maintainer.md'), '# Private Maintainer\n', 'utf8');
    const rm3Ok = await removeRepoWorktreeCore(mainEntry, listed3.worktrees, { worktreePath: wt3, deleteBranch: true });
    equal(rm3Ok.ok, true, `restored mixed worktree cleanup failed: ${JSON.stringify(rm3Ok)}`);
    equal(fs.existsSync(wt3), false);
  } finally {
    fs.rmSync(`${repo}-wt`, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
