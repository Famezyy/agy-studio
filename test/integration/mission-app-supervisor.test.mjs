import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resetCascadeWriteLocksForTest } from '../../core/daemon/cascade-lease.mjs';

const realNative = fs.realpathSync.native || fs.realpathSync;

function gitIn(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    },
  });
}

function makeFakeCodexScript(binDir, scriptBody) {
  fs.mkdirSync(binDir, { recursive: true });
  const jsPath = path.join(binDir, 'fake-codex.mjs');
  fs.writeFileSync(jsPath, scriptBody, 'utf8');
  if (process.platform === 'win32') {
    const cmdPath = path.join(binDir, 'fake-codex.cmd');
    fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, 'utf8');
    return cmdPath;
  }
  const shPath = path.join(binDir, 'fake-codex');
  fs.writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, 'utf8');
  fs.chmodSync(shPath, 0o755);
  return shPath;
}

function makeS2Sandbox(prefix = 'apsis-mission-s2-') {
  const root = realNative(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const stateDir = path.join(root, 'state');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(path.join(stateDir, 'auto-compact-requests'), { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const mainRepo = path.join(root, 'repo-main');
  const wtDir = path.join(root, 'repo-wt');
  fs.mkdirSync(path.join(mainRepo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(mainRepo, 'test'), { recursive: true });
  gitIn(mainRepo, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(mainRepo, 'src', 'feature.mjs'), 'export const calc = () => 1;\n', 'utf8');
  fs.writeFileSync(path.join(mainRepo, 'src', 'forbidden.mjs'), 'export const keep = true;\n', 'utf8');
  fs.writeFileSync(
    path.join(mainRepo, 'test', 'feature.test.mjs'),
    'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { calc } from "../src/feature.mjs";\ntest("calc returns 42", () => { assert.equal(calc(), 42); });\n',
    'utf8'
  );
  gitIn(mainRepo, ['add', '.']);
  gitIn(mainRepo, ['commit', '-m', 'init']);
  gitIn(mainRepo, ['worktree', 'add', '-b', 'feat/s2-target', wtDir]);

  const prefsFile = path.join(stateDir, 'studio-prefs.json');
  fs.writeFileSync(
    prefsFile,
    JSON.stringify({ autonomyProfile: 'fleet', anchorsMode: 'auto', autoCompactMode: 'auto' }),
    'utf8'
  );

  const cleanEnv = {
    ...process.env,
    OPENAI_BASE_URL: '',
    OPENAI_API_BASE: '',
    CODEX_HOME: '',
    AGY_CODEX_ALLOWED_REPOS: '',
  };

  return {
    root,
    homeDir: root,
    env: cleanEnv,
    stateDir,
    binDir,
    prefsFile,
    mainRepo: realNative(mainRepo),
    wtDir: realNative(wtDir),
    cleanup: () => {
      resetCascadeWriteLocksForTest();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

test('AC5-1 & P2-2: capability handshake runs controlled persistent inside signed contract, falls back to bounded exec without persistent on mismatch, and rejects missing readOnlyTestPaths on Arm', async (t) => {
  const sb = makeS2Sandbox('apsis-s2-handshake-');
  t.after(sb.cleanup);

  const supMod = await import('../../studio/daemon/mission-app-supervisor.mjs');
  const missionMod = await import('../../studio/daemon/mission-service.mjs');

  assert.deepEqual(
    supMod.parseUnifiedDiffPaths('diff --git a/src/feature.mjs b/src/feature.mjs\n--- a/src/feature.mjs\n+++ b/src/feature.mjs\n'),
    ['src/feature.mjs']
  );

  // P2-2: Arming with a missing readOnlyTestPaths file fails closed with missing_read_only_test_path
  const cidMissing = '22222222-aaaa-4bbb-8ccc-111111111111';
  await missionMod.draftMissionContract(
    {
      cid: cidMissing,
      goal: 'Reject typo test path',
      verifyCommand: 'node --test test/feature.test.mjs',
      worktreePath: sb.wtDir,
      ownedFiles: ['src/feature.mjs'],
      readOnlyTestPaths: ['test/does-not-exist.test.mjs'],
      engine: 'codex',
    },
    { stateDir: sb.stateDir, homeDir: sb.homeDir, env: sb.env, studioPrefsFile: sb.prefsFile, now: 1_000 }
  );
  const badArm = await missionMod.armMissionContract(
    { cid: cidMissing },
    { stateDir: sb.stateDir, homeDir: sb.homeDir, env: sb.env, studioPrefsFile: sb.prefsFile, now: 1_500 }
  );
  assert.equal(badArm.ok, false);
  assert.equal(badArm.code, 'missing_read_only_test_path');

  // Case A: Incompatible app-server fails initialize -> degrades to bounded `codex exec` with persistent stripped to `high`
  const logFile = path.join(sb.root, 'codex-invocations.jsonl');
  const fallbackBin = makeFakeCodexScript(
    sb.binDir,
    `
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, cwd: process.cwd() }) + '\\n');
if (args[0] === '--version') {
  process.stdout.write('codex-cli 0.177.3\\n');
  process.exit(0);
}
if (args[0] === 'app-server') {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'app-server disabled' } }) + '\\n');
    }
  });
  setTimeout(() => process.exit(1), 80);
} else if (args[0] === 'exec') {
  // Write fix to src/feature.mjs inside owned_files
  fs.writeFileSync(path.join(process.cwd(), 'src', 'feature.mjs'), 'export const calc = () => 42;\\n', 'utf8');
  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'thr-fallback-1' }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1200, output_tokens: 300 } }) + '\\n');
  process.exit(0);
}
`
  );

  const supervisor = supMod.createMissionAppSupervisor({ codexBin: fallbackBin });
  t.after(() => supervisor.shutdownAll());

  const cid = '22222222-bbbb-4bbb-8ccc-222222222222';
  await missionMod.draftMissionContract(
    {
      cid,
      goal: 'Make calc() return 42',
      verifyCommand: `"${process.execPath}" --test test/feature.test.mjs`,
      worktreePath: sb.wtDir,
      ownedFiles: ['src/feature.mjs'],
      readOnlyTestPaths: ['test/feature.test.mjs'],
      engine: 'codex',
      allowPersistent: true,
      maxSprintTokens: 200_000,
    },
    { stateDir: sb.stateDir, homeDir: sb.homeDir, env: sb.env, studioPrefsFile: sb.prefsFile, now: 2_000 }
  );
  const armed = await missionMod.armMissionContract(
    { cid },
    { stateDir: sb.stateDir, homeDir: sb.homeDir, env: sb.env, studioPrefsFile: sb.prefsFile, now: 2_500 }
  );
  assert.equal(armed.ok, true);
  assert.equal(armed.mission.engine, 'codex');
  assert.equal(armed.mission.allowPersistent, true);

  const wave = await missionMod.advanceMissionWave(
    { cid },
    {
      stateDir: sb.stateDir,
      homeDir: sb.homeDir,
      env: sb.env,
      studioPrefsFile: sb.prefsFile,
      now: 3_000,
      quotaSnapshot: { gemini5hPct: 90, claude5hPct: 90, codexWeeklyPct: 90 },
      scanCollisions: async () => ({ ok: true, collisions: [] }),
      appSupervisor: supervisor,
    }
  );
  assert.equal(wave.ok, true);
  assert.equal(wave.mission.degradedToBoundedExec, true);
  assert.equal(wave.mission.state, 'LANDABLE');

  const invocations = fs
    .readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  const execCall = invocations.find((entry) => entry.args[0] === 'exec');
  assert.ok(execCall, 'expected fallback to bounded codex exec');
  assert.equal(
    execCall.args.some((a) => /persistent/i.test(a)),
    false,
    'fallback exec MUST NEVER pass persistent reasoning effort'
  );
});

test('AC5-2: real-time thread/tokenUsage/updated triggers 90% soft turn/interrupt and 100% zero-orphan process-tree kill before turn.completed, plus live out-of-scope diff cutoff', async (t) => {
  const sb = makeS2Sandbox('apsis-s2-cutoff-');
  t.after(sb.cleanup);

  const supMod = await import('../../studio/daemon/mission-app-supervisor.mjs');
  const missionMod = await import('../../studio/daemon/mission-service.mjs');

  const eventsFile = path.join(sb.root, 'server-events.jsonl');
  const grandchildPidFile = path.join(sb.root, 'grandchild.pid');

  const runawayBin = makeFakeCodexScript(
    sb.binDir,
    `
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import readline from 'node:readline';

const sleeper = spawn(${JSON.stringify(process.execPath)}, ['-e', 'setInterval(() => {}, 1000)'], {
  stdio: 'ignore',
});
fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(sleeper.pid), 'utf8');

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(eventsFile)}, JSON.stringify(msg) + '\\n');
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { codexHome: '/tmp/codex', platformFamily: 'unix', platformOs: 'macos', userAgent: 'codex/0.177.3' },
    }) + '\\n');
  } else if (msg.method === 'thread/start') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        approvalPolicy: 'never',
        approvalsReviewer: 'none',
        cwd: msg.params.cwd,
        model: 'gpt-6.3-astra',
        modelProvider: 'openai',
        sandbox: 'workspace-write',
        thread: { id: 'thr-runaway-1' },
      },
    }) + '\\n');
  } else if (msg.method === 'turn/start') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { turn: { id: 'turn-runaway-1', status: 'inProgress' } },
    }) + '\\n');
    // Emit 92% token usage -> should trigger 90% soft turn/interrupt
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        method: 'thread/tokenUsage/updated',
        params: {
          threadId: 'thr-runaway-1',
          turnId: 'turn-runaway-1',
          tokenUsage: { total: { inputTokens: 80000, outputTokens: 12000 } },
        },
      }) + '\\n');
    }, 40);
  } else if (msg.method === 'turn/interrupt') {
    // Acknowledge interrupt RPC, then ignore it and burn past 100% -> must trigger 100% hard killProcessTree!
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        method: 'thread/tokenUsage/updated',
        params: {
          threadId: 'thr-runaway-1',
          turnId: 'turn-runaway-1',
          tokenUsage: { total: { inputTokens: 90000, outputTokens: 15000 } },
        },
      }) + '\\n');
    }, 40);
  }
});
`
  );

  const supervisor = supMod.createMissionAppSupervisor({ codexBin: runawayBin, interruptGraceMs: 2000 });
  t.after(() => supervisor.shutdownAll());

  const cid = '33333333-cccc-4bbb-8ccc-333333333333';
  await missionMod.draftMissionContract(
    {
      cid,
      goal: 'Test 90%/100% live cutoff',
      verifyCommand: `"${process.execPath}" --test test/feature.test.mjs`,
      worktreePath: sb.wtDir,
      ownedFiles: ['src/feature.mjs'],
      readOnlyTestPaths: ['test/feature.test.mjs'],
      engine: 'codex',
      allowPersistent: true,
      maxSprintTokens: 100_000,
    },
    { stateDir: sb.stateDir, homeDir: sb.homeDir, env: sb.env, studioPrefsFile: sb.prefsFile, now: 5_000 }
  );
  await missionMod.armMissionContract({ cid }, { stateDir: sb.stateDir, homeDir: sb.homeDir, env: sb.env, studioPrefsFile: sb.prefsFile, now: 5_500 });

  const wave = await missionMod.advanceMissionWave(
    { cid },
    {
      stateDir: sb.stateDir,
      homeDir: sb.homeDir,
      env: sb.env,
      studioPrefsFile: sb.prefsFile,
      now: 6_000,
      quotaSnapshot: { gemini5hPct: 90, claude5hPct: 90, codexWeeklyPct: 90 },
      scanCollisions: async () => ({ ok: true, collisions: [] }),
      appSupervisor: supervisor,
    }
  );
  assert.equal(wave.ok, true);
  assert.equal(wave.mission.liveUsage.softInterrupted, true);
  assert.equal(wave.mission.liveUsage.hardKilled, true);
  assert.ok(wave.mission.liveUsage.totalTokens >= 100_000);

  const serverMsgs = fs
    .readFileSync(eventsFile, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  const turnStartMsg = serverMsgs.find((m) => m.method === 'turn/start');
  assert.equal(turnStartMsg.params.effort, 'persistent');
  const interruptMsg = serverMsgs.find((m) => m.method === 'turn/interrupt');
  assert.ok(interruptMsg, 'expected 90% turn/interrupt before turn.completed');
  assert.deepEqual(interruptMsg.params, { threadId: 'thr-runaway-1', turnId: 'turn-runaway-1' });

  const grandchildPid = Number(fs.readFileSync(grandchildPidFile, 'utf8').trim());
  assert.ok(grandchildPid > 0);
  await new Promise((r) => setTimeout(r, 120));
  let grandchildAlive = true;
  try {
    process.kill(grandchildPid, 0);
  } catch (err) {
    if (err.code === 'ESRCH') grandchildAlive = false;
  }
  assert.equal(grandchildAlive, false, '100% hard cutoff must terminate entire process tree with zero orphans');

  // Out-of-scope live diff notification (`turn/diff/updated` touching `src/forbidden.mjs`) trips immediately
  const badDiffBin = makeFakeCodexScript(
    path.join(sb.binDir, 'baddiff'),
    `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { codexHome: '/tmp', platformFamily: 'unix', platformOs: 'macos', userAgent: 'codex/0.177.3' } }) + '\\n');
  } else if (msg.method === 'thread/start') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { approvalPolicy: 'never', approvalsReviewer: 'none', cwd: msg.params.cwd, model: 'gpt-6.3-astra', modelProvider: 'openai', sandbox: 'workspace-write', thread: { id: 'thr-diff-1' } } }) + '\\n');
  } else if (msg.method === 'turn/start') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-diff-1', status: 'inProgress' } } }) + '\\n');
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        method: 'turn/diff/updated',
        params: {
          threadId: 'thr-diff-1',
          turnId: 'turn-diff-1',
          diff: 'diff --git a/src/forbidden.mjs b/src/forbidden.mjs\\n--- a/src/forbidden.mjs\\n+++ b/src/forbidden.mjs\\n@@ -1 +1 @@\\n-export const keep = true;\\n+export const keep = false;\\n',
        },
      }) + '\\n');
    }, 30);
  } else if (msg.method === 'turn/interrupt') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
  }
});
`
  );
  const diffSup = supMod.createMissionAppSupervisor({ codexBin: badDiffBin });
  t.after(() => diffSup.shutdownAll());
  const cidDiff = '33333333-dddd-4bbb-8ccc-444444444444';
  await missionMod.draftMissionContract(
    {
      cid: cidDiff,
      goal: 'Catch live forbidden diff',
      verifyCommand: `"${process.execPath}" --test test/feature.test.mjs`,
      worktreePath: sb.wtDir,
      ownedFiles: ['src/feature.mjs'],
      readOnlyTestPaths: ['test/feature.test.mjs'],
      engine: 'codex',
      maxSprintTokens: 100_000,
    },
    { stateDir: sb.stateDir, homeDir: sb.homeDir, env: sb.env, studioPrefsFile: sb.prefsFile, now: 8_000 }
  );
  await missionMod.armMissionContract({ cid: cidDiff }, { stateDir: sb.stateDir, homeDir: sb.homeDir, env: sb.env, studioPrefsFile: sb.prefsFile, now: 8_500 });
  const diffWave = await missionMod.advanceMissionWave(
    { cid: cidDiff },
    {
      stateDir: sb.stateDir,
      homeDir: sb.homeDir,
      env: sb.env,
      studioPrefsFile: sb.prefsFile,
      now: 9_000,
      quotaSnapshot: { gemini5hPct: 90, claude5hPct: 90, codexWeeklyPct: 90 },
      scanCollisions: async () => ({ ok: true, collisions: [] }),
      appSupervisor: diffSup,
    }
  );
  assert.equal(diffWave.mission.state, 'TRIPPED');
  assert.match(diffWave.mission.tripReason, /out_of_scope/i);
});

test('AC5-3: in-flight steerMission delivers live turn/steer(expectedTurnId) into active app-server turn and queues fallback when idle', async (t) => {
  const sb = makeS2Sandbox('apsis-s2-steer-');
  t.after(sb.cleanup);

  const supMod = await import('../../studio/daemon/mission-app-supervisor.mjs');
  const missionMod = await import('../../studio/daemon/mission-service.mjs');

  const steerEventsFile = path.join(sb.root, 'steer-events.jsonl');
  const steerBin = makeFakeCodexScript(
    sb.binDir,
    `
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(steerEventsFile)}, JSON.stringify(msg) + '\\n');
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { codexHome: '/tmp', platformFamily: 'unix', platformOs: 'macos', userAgent: 'codex/0.177.3' } }) + '\\n');
  } else if (msg.method === 'thread/start') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { approvalPolicy: 'never', approvalsReviewer: 'none', cwd: msg.params.cwd, model: 'gpt-6.3-astra', modelProvider: 'openai', sandbox: 'workspace-write', thread: { id: 'thr-steer-1' } } }) + '\\n');
  } else if (msg.method === 'turn/start') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-steer-42', status: 'inProgress' } } }) + '\\n');
  } else if (msg.method === 'turn/steer') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turnId: msg.params.expectedTurnId } }) + '\\n');
    // Once steered, complete the feature & emit turn/completed!
    fs.writeFileSync(path.join(process.cwd(), 'src', 'feature.mjs'), 'export const calc = () => 42;\\n', 'utf8');
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { threadId: 'thr-steer-1', turn: { id: 'turn-steer-42', status: 'completed' } },
      }) + '\\n');
      setTimeout(() => process.exit(0), 20);
    }, 30);
  }
});
`
  );

  const supervisor = supMod.createMissionAppSupervisor({ codexBin: steerBin });
  t.after(() => supervisor.shutdownAll());

  const cid = '44444444-eeee-4bbb-8ccc-555555555555';
  const baseOpts = {
    stateDir: sb.stateDir,
    homeDir: sb.homeDir,
    env: sb.env,
    studioPrefsFile: sb.prefsFile,
    appSupervisor: supervisor,
  };

  await missionMod.draftMissionContract(
    {
      cid,
      goal: 'Wait for live steer then return 42',
      verifyCommand: `"${process.execPath}" --test test/feature.test.mjs`,
      worktreePath: sb.wtDir,
      ownedFiles: ['src/feature.mjs'],
      readOnlyTestPaths: ['test/feature.test.mjs'],
      engine: 'codex',
      allowPersistent: false,
      maxSprintTokens: 300_000,
    },
    { ...baseOpts, now: 10_000 }
  );
  await missionMod.armMissionContract({ cid }, { ...baseOpts, now: 10_500 });

  // While idle (before wave starts), steerMission queues for next wave
  const queuedBefore = await missionMod.steerMission(
    { cid, text: 'Initial boundary note' },
    { ...baseOpts, now: 10_600 }
  );
  assert.equal(queuedBefore.ok, true);
  assert.equal(queuedBefore.deliveredLive, false);
  assert.equal(queuedBefore.mission.queuedSteers.length, 1);

  const wavePromise = missionMod.advanceMissionWave(
    { cid },
    {
      ...baseOpts,
      now: 11_000,
      quotaSnapshot: { gemini5hPct: 90, claude5hPct: 90, codexWeeklyPct: 90 },
      scanCollisions: async () => ({ ok: true, collisions: [] }),
    }
  );

  // Poll until active session has turnId 'turn-steer-42', then send live in-flight steer!
  for (let i = 0; i < 60; i += 1) {
    if (supervisor.getActiveSession(cid)?.turnId === 'turn-steer-42') break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(supervisor.getActiveSession(cid)?.turnId, 'turn-steer-42');
  // P1-3: getMissionStatus overlays live activeTurnId mid-turn (even before first token delta)
  const midTurnStatus = missionMod.getMissionStatus({ cid }, baseOpts);
  assert.equal(midTurnStatus.mission.liveUsage?.activeTurnId, 'turn-steer-42');

  const liveSteer = await missionMod.steerMission(
    { cid, text: 'Return exact constant 42 now', source: 'remote' },
    { ...baseOpts, now: 11_200 }
  );
  assert.equal(liveSteer.ok, true);
  assert.equal(liveSteer.deliveredLive, true);

  const waveDone = await wavePromise;
  assert.equal(waveDone.ok, true);
  assert.equal(waveDone.mission.state, 'LANDABLE');
  assert.equal(waveDone.mission.codexThreadId, 'thr-steer-1');
  assert.equal(waveDone.mission.queuedSteers.length, 0);
  assert.equal(missionMod.getMissionStatus({ cid }, baseOpts).mission.liveUsage?.activeTurnId, '');

  const rpcMsgs = fs
    .readFileSync(steerEventsFile, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  const steerRpc = rpcMsgs.find((m) => m.method === 'turn/steer');
  assert.ok(steerRpc, 'expected live turn/steer JSON-RPC call');
  assert.equal(steerRpc.params.threadId, 'thr-steer-1');
  assert.equal(steerRpc.params.expectedTurnId, 'turn-steer-42');
  assert.equal(steerRpc.params.input[0].text, 'Return exact constant 42 now');
});

test('Review-Carbon P0-1, P1-1, P1-2 & P1-3 regressions: relay/worktree isolation gates, mid-turn pause preservation, hunk-body diff isolation, and live activeTurnId lifecycle', async (t) => {
  const sb = makeS2Sandbox('apsis-s2-review-reg-');
  t.after(sb.cleanup);

  const supMod = await import('../../studio/daemon/mission-app-supervisor.mjs');
  const missionMod = await import('../../studio/daemon/mission-service.mjs');

  // 1. P1-2: parseUnifiedDiffPaths ignores --- / +++ prefixes inside @@ hunk bodies while catching real subsequent file headers
  const hunkDiff = [
    'diff --git a/src/feature.mjs b/src/feature.mjs',
    '--- a/src/feature.mjs',
    '+++ b/src/feature.mjs',
    '@@ -1,3 +1,3 @@',
    ' export const header = 1;',
    '--- --flag a/src/forbidden.mjs',
    '+++ ++note b/src/forbidden.mjs',
    '\\ No newline at end of file',
    ' export const tail = 2;',
  ].join('\n');
  assert.deepEqual(supMod.parseUnifiedDiffPaths(hunkDiff), ['src/feature.mjs']);

  const multiFilePatch = [
    '--- a/src/feature.mjs',
    '+++ b/src/feature.mjs',
    '@@ -1,2 +1,2 @@',
    ' const ok = 1;',
    '--- a/src/not-a-header.mjs',
    '+++ b/src/not-a-header.mjs',
    '--- a/src/forbidden.mjs',
    '+++ b/src/forbidden.mjs',
    '@@ -1 +1 @@',
    '-export const keep = true;',
    '+export const keep = false;',
  ].join('\n');
  assert.deepEqual(supMod.parseUnifiedDiffPaths(multiFilePatch), ['src/feature.mjs', 'src/forbidden.mjs']);

  // 2. P0-1: engine === 'codex' enforces evaluateRepoAccess (relay allowlist) & evaluateWorktreeIsolation (linked worktree required)
  const baseOpts = {
    stateDir: sb.stateDir,
    homeDir: sb.homeDir,
    env: sb.env,
    studioPrefsFile: sb.prefsFile,
  };
  const relayEnv = { ...sb.env, OPENAI_BASE_URL: 'https://relay.example.invalid/v1' };

  const cidRelay = '55555555-aaaa-4bbb-8ccc-111111111111';
  await missionMod.draftMissionContract(
    {
      cid: cidRelay,
      goal: 'Block unallowlisted third-party relay on Arm',
      verifyCommand: `"${process.execPath}" --test test/feature.test.mjs`,
      worktreePath: sb.wtDir,
      ownedFiles: ['src/feature.mjs'],
      readOnlyTestPaths: ['test/feature.test.mjs'],
      engine: 'codex',
    },
    { ...baseOpts, env: relayEnv, now: 1_000 }
  );
  const relayArm = await missionMod.armMissionContract({ cid: cidRelay }, { ...baseOpts, env: relayEnv, now: 1_200 });
  assert.equal(relayArm.ok, false);
  assert.equal(relayArm.code, 'relay_repo_not_allowlisted');

  // Check primary-checkout feature branch (non-worktree) is blocked with worktree_required for engine: 'codex'
  gitIn(sb.mainRepo, ['checkout', '-b', 'feat/primary-non-worktree']);
  const cidNonWt = '55555555-bbbb-4bbb-8ccc-222222222222';
  const nonWtArm = await missionMod.armMissionContract(
    {
      cid: cidNonWt,
      goal: 'Block non-worktree primary checkout for codex mission',
      verifyCommand: `"${process.execPath}" --test test/feature.test.mjs`,
      worktreePath: sb.mainRepo,
      ownedFiles: ['src/feature.mjs'],
      readOnlyTestPaths: ['test/feature.test.mjs'],
      engine: 'codex',
    },
    { ...baseOpts, now: 1_500 }
  );
  assert.equal(nonWtArm.ok, false);
  assert.equal(nonWtArm.code, 'worktree_required');

  // Runtime relay flip after Arm -> trips before spawning Codex
  const armedBeforeFlip = await missionMod.armMissionContract({ cid: cidRelay }, { ...baseOpts, now: 1_800 });
  assert.equal(armedBeforeFlip.ok, true);
  const trippedOnFlip = await missionMod.advanceMissionWave(
    { cid: cidRelay },
    {
      ...baseOpts,
      env: relayEnv,
      now: 2_000,
      quotaSnapshot: { gemini5hPct: 90, claude5hPct: 90, codexWeeklyPct: 90 },
      scanCollisions: async () => ({ ok: true, collisions: [] }),
    }
  );
  assert.equal(trippedOnFlip.ok, true);
  assert.equal(trippedOnFlip.mission.state, 'TRIPPED');
  assert.equal(trippedOnFlip.mission.tripReason, 'relay_repo_not_allowlisted');

  // 3. P1-1 & P1-3 (& live hunk diff): mid-turn pauseMission preserves PAUSED without evaluating/tripping, and live activeTurnId transitions cleanly
  const pauseBin = makeFakeCodexScript(
    path.join(sb.binDir, 'pausebin'),
    `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { codexHome: '/tmp', platformFamily: 'unix', platformOs: 'macos', userAgent: 'codex/0.177.3' } }) + '\\n');
  } else if (msg.method === 'thread/start') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { approvalPolicy: 'never', approvalsReviewer: 'none', cwd: msg.params.cwd, model: 'gpt-6.3-astra', modelProvider: 'openai', sandbox: 'workspace-write', thread: { id: 'thr-pause-1' } } }) + '\\n');
  } else if (msg.method === 'turn/start') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-pause-7', status: 'inProgress' } } }) + '\\n');
    // Emit in-scope diff containing --- / +++ inside hunk body (must NOT false-trip!) and token usage
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        method: 'turn/diff/updated',
        params: {
          threadId: 'thr-pause-1',
          turnId: 'turn-pause-7',
          diff: 'diff --git a/src/feature.mjs b/src/feature.mjs\\n--- a/src/feature.mjs\\n+++ b/src/feature.mjs\\n@@ -1 +1,2 @@\\n--- --comment a/src/forbidden.mjs\\n+++ ++note b/src/forbidden.mjs\\n+export const calc = () => 1;\\n',
        },
      }) + '\\n');
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        method: 'thread/tokenUsage/updated',
        params: {
          threadId: 'thr-pause-1',
          turnId: 'turn-pause-7',
          tokenUsage: { total: { inputTokens: 14000, outputTokens: 6000 } },
        },
      }) + '\\n');
    }, 20);
  } else if (msg.method === 'turn/interrupt') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { threadId: 'thr-pause-1', turn: { id: 'turn-pause-7', status: 'interrupted' } },
      }) + '\\n');
      setTimeout(() => process.exit(1), 15);
    }, 20);
  }
});
`
  );
  const pauseSup = supMod.createMissionAppSupervisor({ codexBin: pauseBin });
  t.after(() => pauseSup.shutdownAll());

  const cidPause = '55555555-cccc-4bbb-8ccc-333333333333';
  const pauseOpts = { ...baseOpts, appSupervisor: pauseSup };
  await missionMod.armMissionContract(
    {
      cid: cidPause,
      goal: 'Pause mid-turn cleanly without evaluating or tripping',
      verifyCommand: `"${process.execPath}" --test test/feature.test.mjs`,
      worktreePath: sb.wtDir,
      ownedFiles: ['src/feature.mjs'],
      readOnlyTestPaths: ['test/feature.test.mjs'],
      engine: 'codex',
      maxSprintTokens: 100_000,
    },
    { ...pauseOpts, now: 3_000 }
  );

  let verifyCalled = 0;
  const pauseWavePromise = missionMod.advanceMissionWave(
    { cid: cidPause },
    {
      ...pauseOpts,
      now: 3_500,
      quotaSnapshot: { gemini5hPct: 90, claude5hPct: 90, codexWeeklyPct: 90 },
      scanCollisions: async () => ({ ok: true, collisions: [] }),
      execVerifyCommand: async () => {
        verifyCalled += 1;
        return { exitCode: 1, timedOut: false, passCount: 0, failCount: 1, failureSignature: 'should_not_run' };
      },
    }
  );

  for (let i = 0; i < 60; i += 1) {
    const st = missionMod.getMissionStatus({ cid: cidPause }, pauseOpts).mission;
    if (st?.liveUsage?.activeTurnId === 'turn-pause-7' && st?.liveUsage?.totalTokens === 20_000) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  const activeStatus = missionMod.getMissionStatus({ cid: cidPause }, pauseOpts).mission;
  assert.equal(activeStatus.liveUsage.activeTurnId, 'turn-pause-7');
  assert.equal(activeStatus.liveUsage.totalTokens, 20_000);

  const paused = missionMod.pauseMission({ cid: cidPause, reason: 'manual_pause' }, { ...pauseOpts, now: 3_800 });
  assert.equal(paused.ok, true);
  assert.equal(paused.mission.state, 'PAUSED');

  const afterPauseWave = await pauseWavePromise;
  assert.equal(afterPauseWave.ok, true);
  assert.equal(afterPauseWave.mission.state, 'PAUSED');
  assert.equal(afterPauseWave.mission.pauseReason, 'manual_pause');
  assert.equal(afterPauseWave.mission.tripReason, '');
  assert.equal(afterPauseWave.mission.zeroProgressStreak, 0);
  assert.equal(afterPauseWave.mission.codexThreadId, 'thr-pause-1');
  assert.equal(afterPauseWave.mission.liveUsage.activeTurnId, '');
  assert.equal(verifyCalled, 0, 'paused sprint must not run Done-Predicate evaluation');
  assert.equal(missionMod.getMissionStatus({ cid: cidPause }, pauseOpts).mission.liveUsage.activeTurnId, '');
});
