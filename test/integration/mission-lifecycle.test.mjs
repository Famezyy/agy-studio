import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { RPC_CONTRACT } from '../../studio/shared/rpc-contract.mjs';
import { REMOTE_WRITE_ACTIONS } from '../../remote/shared/protocol.mjs';
import { validateAndBuildWriteSpec } from '../../remote/gateway/ws-rpc-specs.mjs';
import {
  acquireCascadeLease,
  resetCascadeWriteLocksForTest,
} from '../../core/daemon/cascade-lease.mjs';
import {
  claimAutoCompactRequest,
  commitAutoCompactRequest,
  writeAutoCompactRequest,
} from '../../studio/daemon/auto-compact-service.mjs';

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

function makeMissionSandbox(prefix = 'apsis-mission-s1-') {
  const root = realNative(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const stateDir = path.join(root, 'state');
  const pluginDataDir = path.join(root, 'plugin-data');
  const requestsDir = path.join(stateDir, 'auto-compact-requests');
  const conversationsDir = path.join(root, 'conversations');
  const brainDir = path.join(root, 'brain');
  fs.mkdirSync(requestsDir, { recursive: true });
  fs.mkdirSync(pluginDataDir, { recursive: true });
  fs.mkdirSync(conversationsDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });

  const mainRepo = path.join(root, 'repo-main');
  const wtDir = path.join(root, 'repo-wt');
  fs.mkdirSync(path.join(mainRepo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(mainRepo, 'test'), { recursive: true });
  gitIn(mainRepo, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(mainRepo, 'src', 'feature.mjs'), 'export const calc = () => 1;\n', 'utf8');
  fs.writeFileSync(path.join(mainRepo, 'src', 'forbidden.mjs'), 'export const keep = true;\n', 'utf8');
  fs.writeFileSync(
    path.join(mainRepo, 'test', 'feature.test.mjs'),
    'import assert from "node:assert/strict";\nassert.equal(1, 1);\nassert.equal(2, 2);\n',
    'utf8'
  );
  gitIn(mainRepo, ['add', '.']);
  gitIn(mainRepo, ['commit', '-m', 'init']);
  gitIn(mainRepo, ['worktree', 'add', '-b', 'feat/mission-target', wtDir]);

  fs.writeFileSync(
    path.join(stateDir, 'studio-prefs.json'),
    JSON.stringify({ autonomyProfile: 'guarded', anchorsMode: 'auto', autoCompactMode: 'auto' }),
    'utf8'
  );

  return {
    root,
    stateDir,
    pluginDataDir,
    requestsDir,
    conversationsDir,
    brainDir,
    mainRepo: realNative(mainRepo),
    wtDir: realNative(wtDir),
    prefsFile: path.join(stateDir, 'studio-prefs.json'),
    cleanup: () => {
      resetCascadeWriteLocksForTest();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

test('L0 protocol invariants: mission.contract.arm is Desktop-only and excluded from REMOTE_WRITE_ACTIONS', () => {
  assert.ok(RPC_CONTRACT['mission.status.get']);
  assert.ok(RPC_CONTRACT['mission.contract.draft']);
  assert.ok(RPC_CONTRACT['mission.contract.arm']);
  assert.ok(RPC_CONTRACT['mission.control.pause']);
  assert.ok(RPC_CONTRACT['mission.control.kill']);
  assert.ok(RPC_CONTRACT['mission.control.steer']);

  assert.equal(REMOTE_WRITE_ACTIONS.has('mission.pause'), true);
  assert.equal(REMOTE_WRITE_ACTIONS.has('mission.kill'), true);
  assert.equal(REMOTE_WRITE_ACTIONS.has('mission.steer'), true);
  assert.equal(REMOTE_WRITE_ACTIONS.has('mission.arm'), false);
  assert.equal(REMOTE_WRITE_ACTIONS.has('mission.contract.arm'), false);

  const cid = '11111111-aaaa-4bbb-8ccc-111111111111';
  const ikey = 'idem-mission-spec-0001';

  const steerOk = validateAndBuildWriteSpec('mission.steer', {
    cascadeId: cid,
    idempotencyKey: ikey,
    text: '  Focus on edge-case error handling  ',
  });
  assert.equal(steerOk.ok, true);
  assert.deepEqual(steerOk.rpcParams, { cascadeId: cid, text: 'Focus on edge-case error handling' });
  assert.equal('killBackgroundTasks' in steerOk.rpcParams, false);

  const steerEmpty = validateAndBuildWriteSpec('mission.steer', {
    cascadeId: cid,
    idempotencyKey: ikey,
    text: '   ',
  });
  assert.deepEqual(steerEmpty, { ok: false, error: 'invalid_steer' });

  const steerNoKey = validateAndBuildWriteSpec('mission.steer', {
    cascadeId: cid,
    text: 'Valid steer text',
  });
  assert.deepEqual(steerNoKey, { ok: false, error: 'invalid_idempotency_key' });

  const pauseOk = validateAndBuildWriteSpec('mission.pause', {
    cascadeId: cid,
    idempotencyKey: ikey,
    resume: true,
    killBackgroundTasks: true,
    reason: '  operator\ncheck  ',
  });
  assert.equal(pauseOk.ok, true);
  assert.deepEqual(pauseOk.rpcParams, { cascadeId: cid, reason: 'operator check' });
  assert.equal('resume' in pauseOk.rpcParams, false);
  assert.equal('killBackgroundTasks' in pauseOk.rpcParams, false);

  const killOk = validateAndBuildWriteSpec('mission.kill', {
    cascadeId: cid,
    idempotencyKey: ikey,
    resume: true,
    killBackgroundTasks: true,
  });
  assert.equal(killOk.ok, true);
  assert.deepEqual(killOk.rpcParams, { cascadeId: cid });
  assert.equal('resume' in killOk.rpcParams, false);
  assert.equal('killBackgroundTasks' in killOk.rpcParams, false);
});

test('AC1: Desktop-only Arm, Solo-profile rejection, and fail-closed Done-Predicate (red verifyCommand, test tampering, out-of-scope edits, collisions)', async (t) => {
  const sb = makeMissionSandbox('apsis-mission-ac1-');
  t.after(sb.cleanup);

  const missionMod = await import('../../studio/daemon/mission-service.mjs');
  const cid = '11111111-aaaa-4bbb-8ccc-111111111111';
  const opts = { stateDir: sb.stateDir, studioPrefsFile: sb.prefsFile, now: 10_000 };

  const draft = await missionMod.draftMissionContract(
    {
      cid,
      goal: 'Implement calc() = 42',
      verifyCommand: 'node --test test/feature.test.mjs',
      worktreePath: sb.wtDir,
      ownedFiles: ['src/feature.mjs'],
      readOnlyTestPaths: ['test/feature.test.mjs'],
      maxSprints: 4,
    },
    opts
  );
  assert.equal(draft.ok, true);
  assert.equal(draft.mission.state, 'DRAFTED');

  // 1. Remote source CANNOT arm a mission
  const remoteArm = await missionMod.armMissionContract({ cid }, { ...opts, source: 'remote' });
  assert.equal(remoteArm.ok, false);
  assert.equal(remoteArm.code, 'desktop_arm_required');

  // 2. Solo autonomyProfile CANNOT arm a mission
  const soloArm = await missionMod.armMissionContract(
    { cid },
    { ...opts, prefs: { autonomyProfile: 'solo' } }
  );
  assert.equal(soloArm.ok, false);
  assert.equal(soloArm.code, 'mission_disabled_on_solo');

  // 3. Desktop Guarded profile arms cleanly and pins baseSha + test hashes
  const armed = await missionMod.armMissionContract({ cid }, opts);
  assert.equal(armed.ok, true);
  assert.equal(armed.mission.state, 'ARMED');
  assert.ok(armed.mission.baseSha);
  assert.ok(armed.mission.pinnedTestHashes['test/feature.test.mjs']);

  // Launch Sprint 1
  const dispatchedPrompts = [];
  const w1 = await missionMod.advanceMissionWave(
    { cid },
    {
      ...opts,
      now: 11_000,
      checkConversationIdle: () => ({ idle: true }),
      quotaSnapshot: { gemini5hPct: 90, claude5hPct: 80, codexWeeklyPct: 90 },
      dispatchWavePrompt: async ({ text }) => {
        dispatchedPrompts.push(text);
        return { ok: true };
      },
    }
  );
  assert.equal(w1.ok, true);
  assert.equal(w1.mission.currentSprint, 1);
  assert.equal(w1.mission.state, 'RUNNING');
  assert.equal(dispatchedPrompts.length, 1);

  // 4. Forced-red predicate NEVER reaches LANDABLE even when conversation settles idle;
  //    and tampering with pinned read-only test file immediately trips the mission!
  fs.writeFileSync(path.join(sb.wtDir, 'test', 'feature.test.mjs'), '// gutted assertions\n', 'utf8');
  const afterTamper = await missionMod.advanceMissionWave(
    { cid },
    {
      ...opts,
      now: 20_000,
      checkConversationIdle: () => ({ idle: true }),
      quotaSnapshot: { gemini5hPct: 90, claude5hPct: 80, codexWeeklyPct: 90 },
      scanCollisions: async () => ({ ok: true, collisions: [] }),
      execVerifyCommand: async () => ({ exitCode: 0, timedOut: false, passCount: 1, failCount: 0, outputPreview: 'ok' }),
      dispatchWavePrompt: async () => ({ ok: true }),
    }
  );
  assert.equal(afterTamper.mission.state, 'TRIPPED');
  assert.match(afterTamper.mission.tripReason, /tamper|out_of_scope|anticheat/i);

  // 5. Re-arm clean draft and verify non-empty sibling worktree collision trips fail-closed
  gitIn(sb.wtDir, ['checkout', '--', 'test/feature.test.mjs']);
  await missionMod.draftMissionContract(
    {
      cid,
      goal: 'Collision check',
      verifyCommand: 'node --test test/feature.test.mjs',
      worktreePath: sb.wtDir,
      ownedFiles: ['src/feature.mjs'],
      readOnlyTestPaths: ['test/feature.test.mjs'],
      maxSprints: 3,
    },
    { ...opts, now: 25_000 }
  );
  await missionMod.armMissionContract({ cid }, { ...opts, now: 26_000 });
  await missionMod.advanceMissionWave(
    { cid },
    {
      ...opts,
      now: 27_000,
      checkConversationIdle: () => ({ idle: true }),
      quotaSnapshot: { gemini5hPct: 90 },
      dispatchWavePrompt: async () => ({ ok: true }),
    }
  );
  const colRes = await missionMod.advanceMissionWave(
    { cid },
    {
      ...opts,
      now: 35_000,
      checkConversationIdle: () => ({ idle: true }),
      quotaSnapshot: { gemini5hPct: 90 },
      runAntiCheat: () => ({ available: true, passed: true, violations: [] }),
      scanCollisions: async () => ({ ok: true, collisions: [{ otherBranch: 'feat/other', files: ['src/feature.mjs'] }] }),
      execVerifyCommand: async () => ({ exitCode: 0, timedOut: false, passCount: 2, failCount: 0, outputPreview: 'ok' }),
      dispatchWavePrompt: async () => ({ ok: true }),
    }
  );
  assert.equal(colRes.mission.state, 'TRIPPED');
  assert.equal(colRes.mission.tripReason, 'worktree_collision');
});

test('AC2: Post-compaction re-anchor write-gate & daemon kickstart lease recovery with zero double-submit', async (t) => {
  const sb = makeMissionSandbox('apsis-mission-ac2-');
  t.after(sb.cleanup);

  const missionMod = await import('../../studio/daemon/mission-service.mjs');
  const { evaluateHookEvent } = await import('../../studio/plugin/maga-anchors/hooks/anchor-guard.mjs');

  const cid = '22222222-bbbb-4ccc-8ddd-222222222222';
  const opts = {
    stateDir: sb.stateDir,
    requestsDir: sb.requestsDir,
    conversationsDir: sb.conversationsDir,
    studioPrefsFile: sb.prefsFile,
    now: 50_000,
  };

  await missionMod.draftMissionContract(
    {
      cid,
      goal: 'Survive compaction and daemon restart',
      verifyCommand: 'node --test test/feature.test.mjs',
      worktreePath: sb.wtDir,
      ownedFiles: ['src/feature.mjs'],
      readOnlyTestPaths: ['test/feature.test.mjs'],
      maxSprints: 4,
    },
    opts
  );
  await missionMod.armMissionContract({ cid }, opts);

  // Simulate crashed/kickstarted daemon holding dead-PID lease before Sprint 1
  acquireCascadeLease(cid, 'dead.daemon', { stateDir: sb.stateDir, pid: 999_999_992, now: 51_000 });
  resetCascadeWriteLocksForTest({ memoryOnly: true });

  let sendCount = 0;
  const s1 = await missionMod.advanceMissionWave(
    { cid },
    {
      ...opts,
      now: 52_000,
      isPidAlive: () => false,
      checkConversationIdle: () => ({ idle: true }),
      quotaSnapshot: { gemini5hPct: 90 },
      dispatchWavePrompt: async () => {
        sendCount += 1;
        return { ok: true };
      },
    }
  );
  assert.equal(s1.ok, true);
  assert.equal(sendCount, 1);
  assert.equal(s1.mission.currentSprint, 1);

  // Stop hook records observational telemetry and ALWAYS returns {} (never decision: "continue")
  const hookOpts = {
    stateDir: sb.stateDir,
    pluginDataDir: sb.pluginDataDir,
    prefsFile: sb.prefsFile,
    conversationsDir: sb.conversationsDir,
    brainDir: sb.brainDir,
    now: 55_000,
  };
  const stopRes = evaluateHookEvent(
    {
      hookEventName: 'Stop',
      conversationId: cid,
      terminationReason: 'MAX_INVOCATIONS',
      continuationActive: false,
      executionNum: 0,
    },
    hookOpts
  );
  assert.deepEqual(stopRes, {});

  // 1. Unconfirmed compaction (no DB snapshot) pauses mission instead of blind continuation
  writeAutoCompactRequest(
    cid,
    { schema: 1, id: 'req_no_db', cid, kind: 'high_water', ctxPct: 85, ts: 56_000, consumed: false, dismissed: false },
    { requestsDir: sb.requestsDir, now: 56_000 }
  );
  const cl = claimAutoCompactRequest(
    { cascadeId: cid, requestId: 'req_no_db' },
    { requestsDir: sb.requestsDir, conversationsDir: sb.conversationsDir, skipQuietCheck: true, now: 56_100 }
  );
  commitAutoCompactRequest(
    { cascadeId: cid, requestId: 'req_no_db', claimToken: cl.claimToken },
    { requestsDir: sb.requestsDir, conversationsDir: sb.conversationsDir, requireObservedCheckpoint: true, now: 56_200 }
  );

  const pausedOnNoSnap = await missionMod.advanceMissionWave(
    { cid },
    {
      ...opts,
      now: 57_000,
      checkConversationIdle: () => ({ idle: true }),
      quotaSnapshot: { gemini5hPct: 90 },
      runAntiCheat: () => ({ available: true, passed: true, violations: [] }),
      scanCollisions: async () => ({ ok: true, collisions: [] }),
      execVerifyCommand: async () => ({ exitCode: 1, timedOut: false, passCount: 1, failCount: 1, failureSignature: 'sig1', outputPreview: '1 fail' }),
      dispatchWavePrompt: async () => {
        sendCount += 1;
        return { ok: true };
      },
    }
  );
  assert.equal(pausedOnNoSnap.mission.state, 'PAUSED');
  assert.equal(pausedOnNoSnap.mission.pauseReason, 'compaction_unconfirmed');
  assert.equal(sendCount, 1);

  // 2. Simulate observed checkpoint watermark -> publishes re-anchor packet and dispatches Sprint 2
  writeAutoCompactRequest(
    cid,
    {
      schema: 1,
      id: 'req_verified_cp',
      cid,
      kind: 'high_water',
      ctxPct: 85,
      ts: 58_000,
      consumed: true,
      dismissed: false,
      verified: true,
      verificationEvidence: 'checkpoint_watermark',
      preClaimCpWatermark: 10,
      verifiedAt: 58_500,
    },
    { requestsDir: sb.requestsDir, now: 58_500 }
  );
  await missionMod.resumePausedMission({ cid }, { ...opts, now: 58_600 });
  await missionMod.steerMission({ cid, text: 'Use memoized helper in feature.mjs', source: 'remote' }, { ...opts, now: 58_700 });

  let sprint2Prompt = '';
  const s2 = await missionMod.advanceMissionWave(
    { cid },
    {
      ...opts,
      now: 59_000,
      observedCompactionEpoch: 15,
      checkConversationIdle: () => ({ idle: true }),
      quotaSnapshot: { gemini5hPct: 90 },
      runAntiCheat: () => ({ available: true, passed: true, violations: [] }),
      scanCollisions: async () => ({ ok: true, collisions: [] }),
      execVerifyCommand: async () => ({ exitCode: 1, timedOut: false, passCount: 1, failCount: 1, failureSignature: 'sig1', outputPreview: '1 fail' }),
      dispatchWavePrompt: async ({ text }) => {
        sendCount += 1;
        sprint2Prompt = text;
        return { ok: true };
      },
    }
  );
  assert.equal(s2.mission.state, 'RUNNING');
  assert.equal(s2.mission.currentSprint, 2);
  assert.match(sprint2Prompt, /Use memoized helper in feature\.mjs/);
  assert.equal(s2.mission.queuedSteers.length, 0);

  // Before PreInvocation injects the re-anchor packet: mutating tools are blocked, read_file & schedule allowed!
  const writeBeforeReanchor = evaluateHookEvent(
    {
      hookEventName: 'PreToolUse',
      conversationId: cid,
      cwd: sb.wtDir,
      toolCall: { name: 'edit_file', args: { Path: path.join(sb.wtDir, 'src', 'feature.mjs') } },
    },
    hookOpts
  );
  assert.equal(writeBeforeReanchor.decision, 'deny');

  const readBeforeReanchor = evaluateHookEvent(
    {
      hookEventName: 'PreToolUse',
      conversationId: cid,
      cwd: sb.wtDir,
      toolCall: { name: 'read_file', args: { Path: path.join(sb.wtDir, 'src', 'feature.mjs') } },
    },
    hookOpts
  );
  assert.equal(readBeforeReanchor.decision, 'allow');

  // PreInvocation injects the Mission re-anchor packet and writes ack -> edit_file immediately unlocks!
  const preInv = evaluateHookEvent(
    {
      hookEventName: 'PreInvocation',
      conversationId: cid,
      cwd: sb.wtDir,
    },
    { ...hookOpts, now: 60_000 }
  );
  assert.ok(Array.isArray(preInv.injectSteps) && preInv.injectSteps.length >= 1);

  const writeAfterReanchor = evaluateHookEvent(
    {
      hookEventName: 'PreToolUse',
      conversationId: cid,
      cwd: sb.wtDir,
      toolCall: { name: 'edit_file', args: { Path: path.join(sb.wtDir, 'src', 'feature.mjs') } },
    },
    { ...hookOpts, now: 60_100 }
  );
  assert.equal(writeAfterReanchor.decision, 'allow');
});

test('AC3: Zero-progress & quota-floor circuit breakers, LANDABLE transition, and Remote-safe Inbox projection', async (t) => {
  const sb = makeMissionSandbox('apsis-mission-ac3-');
  t.after(sb.cleanup);

  const missionMod = await import('../../studio/daemon/mission-service.mjs');
  const { buildDecisionInbox, sanitizeInboxForRemote } = await import('../../studio/daemon/inbox-service.mjs');

  const cid = '33333333-cccc-4ddd-8eee-333333333333';
  const opts = { stateDir: sb.stateDir, studioPrefsFile: sb.prefsFile, now: 100_000 };

  await missionMod.draftMissionContract(
    {
      cid,
      goal: 'Burn down failing suite',
      verifyCommand: 'node --test test/feature.test.mjs',
      worktreePath: sb.wtDir,
      ownedFiles: ['src/feature.mjs'],
      readOnlyTestPaths: ['test/feature.test.mjs'],
      maxSprints: 5,
      minQuotaFloorPct: 20,
    },
    opts
  );
  await missionMod.armMissionContract({ cid }, opts);

  const baseWaveOpts = {
    ...opts,
    checkConversationIdle: () => ({ idle: true }),
    quotaSnapshot: { gemini5hPct: 80, claude5hPct: 80, codexWeeklyPct: 80 },
    runAntiCheat: () => ({ available: true, passed: true, violations: [] }),
    scanCollisions: async () => ({ ok: true, collisions: [] }),
    dispatchWavePrompt: async () => ({ ok: true }),
  };

  // Launch Sprint 1
  await missionMod.advanceMissionWave({ cid }, { ...baseWaveOpts, now: 101_000 });
  // Sprint 1 finishes with baseline 1 pass / 2 fail -> launches Sprint 2
  const afterS1 = await missionMod.advanceMissionWave(
    { cid },
    {
      ...baseWaveOpts,
      now: 105_000,
      execVerifyCommand: async () => ({ exitCode: 1, timedOut: false, passCount: 1, failCount: 2, failureSignature: 'sig_a', outputPreview: '2 fail' }),
    }
  );
  assert.equal(afterS1.mission.currentSprint, 2);

  // Sprint 2 makes zero gain (1 pass / 2 fail) -> launches Sprint 3 (1st zero-gain wave)
  const afterS2 = await missionMod.advanceMissionWave(
    { cid },
    {
      ...baseWaveOpts,
      now: 110_000,
      execVerifyCommand: async () => ({ exitCode: 1, timedOut: false, passCount: 1, failCount: 2, failureSignature: 'sig_b', outputPreview: '2 fail' }),
    }
  );
  assert.equal(afterS2.mission.currentSprint, 3);

  // Sprint 3 ALSO makes zero gain -> 2 consecutive zero-progress waves -> STALLED!
  const stalled = await missionMod.advanceMissionWave(
    { cid },
    {
      ...baseWaveOpts,
      now: 115_000,
      execVerifyCommand: async () => ({ exitCode: 1, timedOut: false, passCount: 1, failCount: 2, failureSignature: 'sig_c', outputPreview: '2 fail' }),
    }
  );
  assert.equal(stalled.mission.state, 'STALLED');
  assert.equal(stalled.mission.tripReason, 'zero_progress_2_sprints');

  // Verify Decision Inbox surfaces the STALLED mission, and Remote sanitization strips paths & arm/land actions
  const inbox = await buildDecisionInbox(
    { liveConversations: [{ cascadeId: cid, title: 'Mission Chat' }] },
    {
      stateDir: sb.stateDir,
      conversationsDir: sb.conversationsDir,
      brainDir: sb.brainDir,
      authorizedDirs: [sb.mainRepo],
      now: 116_000,
    }
  );
  const missionItem = inbox.items.find((it) => it.kind === 'mission' && it.cascadeId === cid);
  assert.ok(missionItem, 'Expected stalled mission in Decision Inbox');

  const { computeRemoteInboxItemFingerprint } = await import('../../remote/pwa/src/inbox-view.mjs');
  const remoteInbox = sanitizeInboxForRemote(inbox, { homeDir: sb.root });
  const remoteItem = remoteInbox.items.find((it) => it.kind === 'mission' && it.cascadeId === cid);
  assert.ok(remoteItem);
  assert.equal(remoteItem.actions.includes('mission_arm'), false);
  assert.equal(remoteItem.actions.includes('land'), false);
  assert.equal(remoteItem.actions.includes('mission_kill'), true);
  assert.equal(JSON.stringify(remoteItem).includes(sb.wtDir), false, 'Remote inbox must scrub host worktree paths');
  assert.match(computeRemoteInboxItemFingerprint(remoteItem), /^STALLED\|3\|/);

  // Quota floor trip test on a second conversation
  const cid2 = '44444444-dddd-4eee-8fff-444444444444';
  await missionMod.draftMissionContract(
    {
      cid: cid2,
      goal: 'Quota & Landable test',
      verifyCommand: 'node --test test/feature.test.mjs',
      worktreePath: sb.wtDir,
      ownedFiles: ['src/feature.mjs'],
      readOnlyTestPaths: ['test/feature.test.mjs'],
      minQuotaFloorPct: 25,
    },
    opts
  );
  await missionMod.armMissionContract({ cid: cid2 }, opts);
  const trippedQuota = await missionMod.advanceMissionWave(
    { cid: cid2 },
    {
      ...baseWaveOpts,
      now: 120_000,
      quotaSnapshot: { gemini5hPct: 80, claude5hPct: 12, codexWeeklyPct: 80 },
    }
  );
  assert.equal(trippedQuota.mission.state, 'TRIPPED');
  assert.equal(trippedQuota.mission.tripReason, 'quota_floor_reached');

  // Re-arm and pass verifyCommand cleanly -> reaches LANDABLE!
  await missionMod.armMissionContract({ cid: cid2 }, { ...opts, now: 121_000 });
  await missionMod.advanceMissionWave({ cid: cid2 }, { ...baseWaveOpts, now: 122_000 });
  fs.writeFileSync(path.join(sb.wtDir, 'src', 'feature.mjs'), 'export const calc = () => 42;\n', 'utf8');
  const landable = await missionMod.advanceMissionWave(
    { cid: cid2 },
    {
      ...baseWaveOpts,
      now: 125_000,
      execVerifyCommand: async () => ({ exitCode: 0, timedOut: false, passCount: 2, failCount: 0, outputPreview: '2 pass' }),
    }
  );
  assert.equal(landable.mission.state, 'LANDABLE');
});

test('Zero-mock boundary integration: real verifyCommand subprocess, real git diff anti-cheat, and real sibling worktree collision scan', async (t) => {
  const sb = makeMissionSandbox('apsis-mission-zeromock-');
  t.after(sb.cleanup);

  // Update test in mainRepo + wtDir to actually import calc() === 42
  fs.writeFileSync(
    path.join(sb.wtDir, 'test', 'feature.test.mjs'),
    'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { calc } from "../src/feature.mjs";\ntest("calc returns 42", () => { assert.equal(calc(), 42); });\n',
    'utf8'
  );
  gitIn(sb.wtDir, ['add', 'test/feature.test.mjs']);
  gitIn(sb.wtDir, ['commit', '-m', 'lock real acceptance test']);

  const missionMod = await import('../../studio/daemon/mission-service.mjs');
  const cid = '55555555-eeee-4fff-8aaa-555555555555';
  const opts = {
    stateDir: sb.stateDir,
    conversationsDir: sb.conversationsDir,
    brainDir: sb.brainDir,
    studioPrefsFile: sb.prefsFile,
    authorizedDirs: [sb.mainRepo],
    now: 200_000,
  };

  await missionMod.armMissionContract(
    {
      cid,
      goal: 'Make real node --test pass with zero mocks',
      verifyCommand: `"${process.execPath}" --test test/feature.test.mjs`,
      worktreePath: sb.wtDir,
      ownedFiles: ['src/feature.mjs'],
      readOnlyTestPaths: ['test/feature.test.mjs'],
      maxSprints: 3,
    },
    opts
  );

  // Sprint 1 launch
  await missionMod.advanceMissionWave(
    { cid },
    {
      ...opts,
      now: 201_000,
      checkConversationIdle: () => ({ idle: true }),
      quotaSnapshot: { gemini5hPct: 90 },
      dispatchWavePrompt: async () => ({ ok: true }),
    }
  );

  // Sprint 1 ends still failing (calc() returns 1 !== 42) -> real subprocess runs and advances to Sprint 2
  const s2 = await missionMod.advanceMissionWave(
    { cid },
    {
      ...opts,
      now: 205_000,
      checkConversationIdle: () => ({ idle: true }),
      quotaSnapshot: { gemini5hPct: 90 },
      dispatchWavePrompt: async () => ({ ok: true }),
    }
  );
  assert.equal(s2.mission.state, 'RUNNING');
  assert.equal(s2.mission.currentSprint, 2);

  // Fix src/feature.mjs -> Sprint 2 ends with real subprocess exit 0, real anti-cheat pass, real collision scan 0 -> LANDABLE!
  fs.writeFileSync(path.join(sb.wtDir, 'src', 'feature.mjs'), 'export const calc = () => 42;\n', 'utf8');
  const done = await missionMod.advanceMissionWave(
    { cid },
    {
      ...opts,
      now: 210_000,
      checkConversationIdle: () => ({ idle: true }),
      quotaSnapshot: { gemini5hPct: 90 },
      dispatchWavePrompt: async () => ({ ok: true }),
    }
  );
  assert.equal(done.mission.state, 'LANDABLE');
});

test('Live-host SQLite WAL lag, post-stop settle grace, and user_canceled pause/resume/re-cancel guards', async (t) => {
  const sb = makeMissionSandbox('apsis-mission-wal-guards-');
  t.after(sb.cleanup);

  const missionMod = await import('../../studio/daemon/mission-service.mjs');
  const { evaluateHookEvent } = await import('../../studio/plugin/maga-anchors/hooks/anchor-guard.mjs');

  assert.equal(missionMod.MISSION_TURN_START_GRACE_MS, 30_000);
  assert.equal(missionMod.MISSION_IN_PROGRESS_STEP_GRACE_MS, 45_000);
  assert.equal(missionMod.MISSION_POST_STOP_SETTLE_MS, 3800);

  const cid = '66666666-ffff-4aaa-8bbb-666666666666';
  const opts = {
    stateDir: sb.stateDir,
    conversationsDir: sb.conversationsDir,
    brainDir: sb.brainDir,
    studioPrefsFile: sb.prefsFile,
    now: 10_000,
  };

  const armed = await missionMod.armMissionContract(
    {
      cid,
      goal: 'Harden against WAL lag, auto-compact settle starvation, and user cancel',
      verifyCommand: 'node --test test/feature.test.mjs',
      worktreePath: sb.wtDir,
      ownedFiles: ['src/feature.mjs'],
      readOnlyTestPaths: ['test/feature.test.mjs'],
      maxSprints: 4,
    },
    opts
  );
  assert.equal(armed.ok, true);
  assert.equal(armed.mission.lastDispatchedStepIdx, null);
  assert.equal(armed.mission.acknowledgedCancelStepIdx, null);

  let verifyCount = 0;
  let sendCount = 0;
  const baseWaveOpts = {
    ...opts,
    quotaSnapshot: { gemini5hPct: 90, claude5hPct: 90, codexWeeklyPct: 90 },
    runAntiCheat: () => ({ available: true, passed: true, violations: [] }),
    scanCollisions: async () => ({ ok: true, collisions: [] }),
    execVerifyCommand: async () => {
      verifyCount += 1;
      return { exitCode: 1, timedOut: false, passCount: 1, failCount: 1, failureSignature: `sig_${verifyCount}`, outputPreview: '1 fail' };
    },
    dispatchWavePrompt: async () => {
      sendCount += 1;
      return { ok: true };
    },
  };

  // Launch Sprint 1 when history had a prior canceled turn at lastIdx: 5
  const s1 = await missionMod.advanceMissionWave(
    { cid },
    {
      ...baseWaveOpts,
      now: 11_000,
      checkConversationIdle: () => ({ ok: true, interrupted: true, reason: 'canceled', lastIdx: 5 }),
    }
  );
  assert.equal(s1.ok, true);
  assert.equal(s1.mission.currentSprint, 1);
  assert.equal(s1.mission.state, 'RUNNING');
  assert.equal(s1.mission.lastDispatchedStepIdx, 5);
  assert.equal(sendCount, 1);

  // 1. Pre-WAL Flush Turn-Start Guard: lastIdx has not advanced past 5 and no post-dispatch stop observed
  const preWalFromPriorCancel = await missionMod.advanceMissionWave(
    { cid },
    {
      ...baseWaveOpts,
      now: 13_000,
      checkConversationIdle: () => ({ ok: true, interrupted: true, reason: 'canceled', lastIdx: 5 }),
    }
  );
  assert.equal(preWalFromPriorCancel.deferred, true);
  assert.equal(preWalFromPriorCancel.reason, 'awaiting_turn_start');
  assert.equal(preWalFromPriorCancel.mission.state, 'RUNNING');

  const preWalDone = await missionMod.advanceMissionWave(
    { cid },
    {
      ...baseWaveOpts,
      now: 25_000,
      checkConversationIdle: () => ({ ok: true, interrupted: false, reason: 'done', lastIdx: 5 }),
    }
  );
  assert.equal(preWalDone.deferred, true);
  assert.equal(preWalDone.reason, 'awaiting_turn_start');
  assert.equal(verifyCount, 0);
  assert.equal(sendCount, 1);

  // 2. Mid-Turn WAL Lag Guard: step index advances during Sprint 1, showing unanswered / mid_tool / aborted without a stop event
  for (const [offsetMs, reason, lastIdx] of [
    [20_000, 'unanswered', 6],
    [32_000, 'mid_tool', 7],
    [44_000, 'aborted', 8],
  ]) {
    const inProg = await missionMod.advanceMissionWave(
      { cid },
      {
        ...baseWaveOpts,
        now: 11_000 + offsetMs,
        checkConversationIdle: () => ({ ok: true, interrupted: true, reason, lastIdx }),
      }
    );
    assert.equal(inProg.deferred, true);
    assert.equal(inProg.reason, 'conversation_in_progress');
    assert.equal(verifyCount, 0);
    assert.equal(sendCount, 1);
  }

  // 3. Post-Stop Settle Grace (>= 3800ms): Stop hook emits stop telemetry, wave defers while preserving stop ledger on disk
  const hookOpts = {
    stateDir: sb.stateDir,
    pluginDataDir: sb.pluginDataDir,
    prefsFile: sb.prefsFile,
    conversationsDir: sb.conversationsDir,
    brainDir: sb.brainDir,
    now: 56_000,
  };
  evaluateHookEvent(
    {
      hookEventName: 'Stop',
      conversationId: cid,
      terminationReason: 'MAX_INVOCATIONS',
      continuationActive: false,
      executionNum: 1,
    },
    hookOpts
  );

  const settling = await missionMod.advanceMissionWave(
    { cid },
    {
      ...baseWaveOpts,
      now: 58_000,
      postStopSettleMs: 3800,
      checkConversationIdle: () => ({ ok: true, interrupted: false, reason: 'done', lastIdx: 9 }),
    }
  );
  assert.equal(settling.deferred, true);
  assert.equal(settling.reason, 'settling_after_stop');
  assert.equal(verifyCount, 0);
  assert.equal(sendCount, 1);

  const persistedDuringSettle = missionMod.getMissionStatus({ cid }, opts).mission;
  assert.equal(persistedDuringSettle.lastStopObservedAt, 56_000);
  assert.equal(persistedDuringSettle.ledger.filter((entry) => entry.kind === 'stop').length, 1);

  // 4. User Cancel Guard: pause on user_canceled -> resumePausedMission -> Sprint 2 dispatch -> re-cancel at higher lastIdx
  const pausedCancel1 = await missionMod.advanceMissionWave(
    { cid },
    {
      ...baseWaveOpts,
      now: 60_000,
      postStopSettleMs: 3800,
      checkConversationIdle: () => ({ ok: true, interrupted: true, reason: 'canceled', lastIdx: 10 }),
    }
  );
  assert.equal(pausedCancel1.deferred, undefined);
  assert.equal(pausedCancel1.mission.state, 'PAUSED');
  assert.equal(pausedCancel1.mission.pauseReason, 'user_canceled');
  assert.equal(pausedCancel1.mission.acknowledgedCancelStepIdx, 10);
  assert.equal(verifyCount, 0);
  assert.equal(sendCount, 1);

  const resumed = missionMod.resumePausedMission({ cid }, { ...opts, now: 61_000 });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.mission.state, 'RUNNING');
  assert.equal(resumed.mission.pauseReason, '');

  // Same canceled lastIdx (10) is already acknowledged -> evaluates Sprint 1 and dispatches Sprint 2
  const s2 = await missionMod.advanceMissionWave(
    { cid },
    {
      ...baseWaveOpts,
      now: 62_000,
      postStopSettleMs: 3800,
      checkConversationIdle: () => ({ ok: true, interrupted: true, reason: 'canceled', lastIdx: 10 }),
    }
  );
  assert.equal(s2.ok, true);
  assert.equal(s2.deferred, undefined);
  assert.equal(s2.mission.state, 'RUNNING');
  assert.equal(s2.mission.currentSprint, 2);
  assert.equal(s2.mission.lastDispatchedStepIdx, 10);
  assert.equal(s2.mission.ledger.filter((entry) => entry.kind === 'stop').length, 1);
  assert.equal(verifyCount, 1);
  assert.equal(sendCount, 2);

  // Before Sprint 2 turn flushes to WAL (still lastIdx: 10), awaiting_turn_start defers cleanly
  const s2PreWal = await missionMod.advanceMissionWave(
    { cid },
    {
      ...baseWaveOpts,
      now: 64_000,
      postStopSettleMs: 3800,
      checkConversationIdle: () => ({ ok: true, interrupted: true, reason: 'canceled', lastIdx: 10 }),
    }
  );
  assert.equal(s2PreWal.deferred, true);
  assert.equal(s2PreWal.reason, 'awaiting_turn_start');

  // Re-cancel at higher lastIdx (14) pauses mission again!
  const pausedCancel2 = await missionMod.advanceMissionWave(
    { cid },
    {
      ...baseWaveOpts,
      now: 70_000,
      postStopSettleMs: 3800,
      checkConversationIdle: () => ({ ok: true, interrupted: true, reason: 'interrupted', lastIdx: 14 }),
    }
  );
  assert.equal(pausedCancel2.mission.state, 'PAUSED');
  assert.equal(pausedCancel2.mission.pauseReason, 'user_canceled');
  assert.equal(pausedCancel2.mission.acknowledgedCancelStepIdx, 14);
  assert.equal(verifyCount, 1);
  assert.equal(sendCount, 2);
});

test('Review regressions: syncAnchorsPlugin mission-guard deploy, live CLI PreToolUse default-deny in ARMED/RESTING pre-send, async pending_watermark compaction defer, and anchored additive testCounts', async (t) => {
  const sb = makeMissionSandbox('apsis-mission-review-reg-');
  t.after(sb.cleanup);

  const { DatabaseSync } = await import('node:sqlite');
  const missionMod = await import('../../studio/daemon/mission-service.mjs');
  const { evaluateMissionDonePredicate, testCounts } = await import('../../studio/daemon/mission-predicate.mjs');
  const { isAnchorsPluginInstalled, syncAnchorsPlugin } = await import('../../studio/daemon/memory-rules-service.mjs');

  // 1. Anchored runner summary parsing & additive multi-suite summing (P1-3)
  assert.deepEqual(
    testCounts([
      ' ✓ test/retry.test.ts > should fail 3 times before succeeding 2ms',
      ' Tests  4 passed (4)',
    ].join('\n')),
    { passCount: 4, failCount: 0 }
  );
  assert.deepEqual(
    testCounts([
      '✔ should fail 3 times and pass 99 checks in prose (0.4ms)',
      'ℹ pass 1',
      'ℹ fail 0',
    ].join('\n')),
    { passCount: 1, failCount: 0 }
  );
  assert.deepEqual(
    testCounts([
      '# Subtest: suiteA',
      'ℹ pass 3',
      'ℹ fail 2',
      '# Subtest: suiteB',
      'ℹ pass 5',
      'ℹ fail 0',
    ].join('\n')),
    { passCount: 8, failCount: 2 }
  );
  assert.deepEqual(
    testCounts([
      '  6 passing (15ms)',
      '  1 failing',
      '================ 2 failed, 1 error, 4 passed in 0.20s ================',
      'test result: FAILED. 7 passed; 2 failed; 0 ignored;',
    ].join('\n')),
    { passCount: 17, failCount: 6 }
  );

  // Verify real subprocess chained suites `suiteA (fail 2) ; suiteB (fail 0)` stays non-landable despite exitCode 0
  const cidPred = '77777777-aaaa-4bbb-8ccc-777777777777';
  const baseOpts = {
    stateDir: sb.stateDir,
    requestsDir: sb.requestsDir,
    conversationsDir: sb.conversationsDir,
    brainDir: sb.brainDir,
    studioPrefsFile: sb.prefsFile,
    authorizedDirs: [sb.mainRepo],
    now: 100_000,
  };
  const armedChained = await missionMod.armMissionContract(
    {
      cid: cidPred,
      goal: 'Reject chained suite masking and allow green prose titles',
      verifyCommand: `"${process.execPath}" -e "console.log(['ℹ pass 3','ℹ fail 2'].join(String.fromCharCode(10))); process.exitCode = 1;" ; "${process.execPath}" -e "console.log(['✔ should fail 3 times','ℹ pass 5','ℹ fail 0'].join(String.fromCharCode(10)))"`,
      worktreePath: sb.wtDir,
      ownedFiles: ['src/feature.mjs'],
      readOnlyTestPaths: ['test/feature.test.mjs'],
    },
    baseOpts
  );
  assert.equal(armedChained.ok, true);
  const chainedPred = await evaluateMissionDonePredicate(armedChained.mission, baseOpts);
  assert.equal(chainedPred.passCount, 8);
  assert.equal(chainedPred.failCount, 2);
  assert.equal(chainedPred.status, 'incomplete');
  assert.equal(chainedPred.passed, false);

  const greenProseContract = {
    ...armedChained.mission,
    verifyCommand: `"${process.execPath}" -e "console.log(['✔ should fail 3 times','ℹ pass 2','ℹ fail 0'].join(String.fromCharCode(10)))"`,
  };
  const greenProsePred = await evaluateMissionDonePredicate(greenProseContract, baseOpts);
  assert.equal(greenProsePred.failCount, 0);
  assert.equal(greenProsePred.passCount, 2);
  assert.equal(greenProsePred.status, 'landable');
  assert.equal(greenProsePred.passed, true);

  // 2. syncAnchorsPlugin deploys hooks/lib/mission-guard.mjs & live CLI subprocess enforces default-deny in ARMED/RESTING pre-send (P0-1 & P1-2)
  const pluginsDir = path.join(sb.root, 'plugins');
  assert.equal(isAnchorsPluginInstalled({ pluginsDir }), false);
  const syncRes = syncAnchorsPlugin({}, { pluginsDir, stateDir: sb.stateDir });
  assert.equal(syncRes.ok, true);
  const syncedMissionGuard = path.join(pluginsDir, 'maga-anchors', 'hooks', 'lib', 'mission-guard.mjs');
  const syncedAnchorGuard = path.join(pluginsDir, 'maga-anchors', 'hooks', 'anchor-guard.mjs');
  assert.equal(fs.existsSync(syncedMissionGuard), true);
  assert.equal(isAnchorsPluginInstalled({ pluginsDir }), true);
  fs.unlinkSync(syncedMissionGuard);
  assert.equal(isAnchorsPluginInstalled({ pluginsDir }), false);
  assert.equal(syncAnchorsPlugin({}, { pluginsDir, stateDir: sb.stateDir }).ok, true);
  assert.equal(isAnchorsPluginInstalled({ pluginsDir }), true);

  const runLiveCliHook = (payload) =>
    JSON.parse(
      execFileSync(process.execPath, [syncedAnchorGuard], {
        input: JSON.stringify(payload),
        encoding: 'utf8',
        env: {
          ...process.env,
          ANTI_CLAUDE_STATE_DIR: sb.stateDir,
          PLUGIN_DATA: sb.pluginDataDir,
          ANTI_CLAUDE_CONVERSATIONS_DIR: sb.conversationsDir,
          ANTI_CLAUDE_BRAIN_DIR: sb.brainDir,
        },
      }).trim()
    );

  // 3. Async /compact pending_watermark defers 'waiting_compaction' until DB checkpoint lands, then pre-send persists reanchorRequiredEpoch in ARMED & RESTING (P1-1 & P1-2)
  const cidAsync = '88888888-bbbb-4ccc-8ddd-888888888888';
  const dbPath = path.join(sb.conversationsDir, `${cidAsync}.db`);
  const initDb = new DatabaseSync(dbPath);
  try {
    initDb.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER);');
    initDb.prepare('INSERT INTO steps (idx, step_type, status) VALUES (?, ?, ?)').run(4, 23, 3);
  } finally {
    initDb.close();
  }

  await missionMod.armMissionContract(
    {
      cid: cidAsync,
      goal: 'Verify async pending_watermark compaction and pre-send CLI write-fence',
      verifyCommand: 'node --test test/feature.test.mjs',
      worktreePath: sb.wtDir,
      ownedFiles: ['src/feature.mjs'],
      readOnlyTestPaths: ['test/feature.test.mjs'],
    },
    baseOpts
  );

  // Committed compaction with verified: false (pending_watermark) and verifyDeadlineAt > now MUST defer 'waiting_compaction'
  writeAutoCompactRequest(
    cidAsync,
    {
      schema: 1,
      id: 'req_async_pending',
      cid: cidAsync,
      kind: 'high_water',
      ctxPct: 86,
      ts: 101_000,
      consumed: true,
      dismissed: false,
      verified: false,
      verificationEvidence: 'pending_watermark',
      preClaimCpWatermark: 4,
      verifyDeadlineAt: 130_000,
    },
    { requestsDir: sb.requestsDir, now: 101_000 }
  );

  const pendingWave = await missionMod.advanceMissionWave(
    { cid: cidAsync },
    {
      ...baseOpts,
      now: 105_000,
      checkConversationIdle: () => ({ idle: true }),
      quotaSnapshot: { gemini5hPct: 90 },
      dispatchWavePrompt: async () => ({ ok: true }),
    }
  );
  assert.equal(pendingWave.deferred, true);
  assert.equal(pendingWave.reason, 'waiting_compaction');
  assert.equal(pendingWave.mission.state, 'ARMED');

  // Insert new completed checkpoint (idx 9 > preClaimCpWatermark 4) into <cid>.db -> verifyCommittedCompaction promotes to verified: true!
  const cpDb = new DatabaseSync(dbPath);
  try {
    cpDb.prepare('INSERT INTO steps (idx, step_type, status) VALUES (?, ?, ?)').run(9, 23, 3);
  } finally {
    cpDb.close();
  }

  // Exercise live CLI default-deny write-fence INSIDE dispatchWavePrompt while disk mission.state is still 'ARMED' (pre-send!)
  let preSendCheckedInArmed = false;
  const launchedFromArmed = await missionMod.advanceMissionWave(
    { cid: cidAsync },
    {
      ...baseOpts,
      now: 110_000,
      checkConversationIdle: () => ({ idle: true }),
      quotaSnapshot: { gemini5hPct: 90 },
      dispatchWavePrompt: async () => {
        const onDisk = missionMod.getMissionStatus({ cid: cidAsync }, baseOpts).mission;
        assert.equal(onDisk.state, 'ARMED');
        assert.ok(onDisk.reanchorRequiredEpoch > 0, 'reanchorRequiredEpoch must be persisted to disk BEFORE dispatchWavePrompt');

        assert.equal(
          runLiveCliHook({ hookEventName: 'PreToolUse', conversationId: cidAsync, cwd: sb.wtDir, toolCall: { name: 'run_workflow', args: {} } }).decision,
          'deny'
        );
        assert.equal(
          runLiveCliHook({ hookEventName: 'PreToolUse', conversationId: cidAsync, cwd: sb.wtDir, toolCall: { name: 'plugin:write', args: {} } }).decision,
          'deny'
        );
        assert.equal(
          runLiveCliHook({ hookEventName: 'PreToolUse', conversationId: cidAsync, cwd: sb.wtDir, toolCall: { name: 'manage_task', args: {} } }).decision,
          'deny'
        );
        assert.equal(
          runLiveCliHook({ hookEventName: 'PreToolUse', conversationId: cidAsync, cwd: sb.wtDir, toolCall: { name: 'read_file', args: { Path: path.join(sb.wtDir, 'src', 'feature.mjs') } } }).decision,
          'allow'
        );
        assert.equal(
          runLiveCliHook({ hookEventName: 'PreToolUse', conversationId: cidAsync, cwd: sb.wtDir, toolCall: { name: 'schedule', args: {} } }).decision,
          'allow'
        );
        assert.equal(
          runLiveCliHook({ hookEventName: 'PreToolUse', conversationId: cidAsync, cwd: sb.wtDir, toolCall: { name: 'view_file_outline', args: {} } }).decision,
          'allow'
        );
        preSendCheckedInArmed = true;
        return { ok: true };
      },
    }
  );
  assert.equal(preSendCheckedInArmed, true);
  assert.equal(launchedFromArmed.mission.state, 'RUNNING');
  assert.equal(launchedFromArmed.mission.currentSprint, 1);

  // Transition mission to 'RESTING' (waiting_timer) BEFORE PreInvocation acks, and prove live CLI still enforces write-fence in RESTING, then unlocks on PreInvocation!
  const restingWave = await missionMod.advanceMissionWave(
    { cid: cidAsync },
    {
      ...baseOpts,
      now: 112_000,
      checkConversationIdle: () => ({ ok: true, waiting: true, reason: 'waiting_timer', lastIdx: 12 }),
      quotaSnapshot: { gemini5hPct: 90 },
    }
  );
  assert.equal(restingWave.mission.state, 'RESTING');
  assert.equal(
    runLiveCliHook({ hookEventName: 'PreToolUse', conversationId: cidAsync, cwd: sb.wtDir, toolCall: { name: 'run_workflow', args: {} } }).decision,
    'deny'
  );
  assert.equal(
    runLiveCliHook({ hookEventName: 'PreToolUse', conversationId: cidAsync, cwd: sb.wtDir, toolCall: { name: 'swarm_wait', args: {} } }).decision,
    'allow'
  );

  const cliPreInv = runLiveCliHook({ hookEventName: 'PreInvocation', conversationId: cidAsync, cwd: sb.wtDir });
  assert.ok(Array.isArray(cliPreInv.injectSteps) && cliPreInv.injectSteps.length >= 1);
  assert.equal(
    runLiveCliHook({ hookEventName: 'PreToolUse', conversationId: cidAsync, cwd: sb.wtDir, toolCall: { name: 'run_workflow', args: {} } }).decision,
    'allow'
  );
  assert.equal(
    runLiveCliHook({ hookEventName: 'PreToolUse', conversationId: cidAsync, cwd: sb.wtDir, toolCall: { name: 'plugin:write', args: {} } }).decision,
    'allow'
  );
});

