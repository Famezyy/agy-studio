import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { transcriptPaths } from '../../core/shared/transcript.mjs';
import { REMOTE_WRITE_ACTIONS } from '../../remote/shared/protocol.mjs';
import { RPC_CONTRACT } from '../../studio/shared/rpc-contract.mjs';

function gitIn(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeFakeCodexExecScript(dir, name, mode = 'ok') {
  const file = path.join(dir, name);
  const src = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const capturePath = process.env.TEST_PROMPT_CAPTURE || '';
if (args[0] === 'app-server') {
  if (${JSON.stringify(mode)} === 'fail_handshake') {
    process.exit(1);
  }
  const readline = require('node:readline');
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'fake' } } }) + '\\n');
    } else if (msg.method === 'thread/start') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_v2' } } }) + '\\n');
    } else if (msg.method === 'turn/start') {
      const promptText = msg.params?.input?.[0]?.text || '';
      if (capturePath) fs.writeFileSync(capturePath, promptText, 'utf8');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'trn_v2' } } }) + '\\n');
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr_v2', turn: { id: 'trn_v2' } } }) + '\\n');
      }, 20);
    }
  });
} else if (args[0] === 'exec') {
  const promptText = args[args.length - 1] === '-' ? fs.readFileSync(0, 'utf8') : args[args.length - 1];
  if (capturePath) fs.writeFileSync(capturePath, promptText, 'utf8');
  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'thr_exec_v2' }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 50 } }) + '\\n');
  process.exit(0);
}
`;
  fs.writeFileSync(file, src, { mode: 0o755 });
  return file;
}

function makeSandbox(prefix = 'apsis-mission-v2-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const homeDir = path.join(root, 'home');
  const stateDir = path.join(root, 'state');
  const brainDir = path.join(root, 'brain');
  const convWtDir = path.join(root, 'conv-wt');
  const mainRepo = path.join(root, 'repo');
  const prefsFile = path.join(stateDir, 'studio-prefs.json');

  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  fs.mkdirSync(convWtDir, { recursive: true });
  fs.mkdirSync(path.join(mainRepo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(mainRepo, 'test'), { recursive: true });

  fs.writeFileSync(prefsFile, JSON.stringify({ autonomyProfile: 'guarded' }) + '\n', 'utf8');
  fs.writeFileSync(path.join(mainRepo, 'src', 'feature.mjs'), 'export const calc = () => 1;\n', 'utf8');
  fs.writeFileSync(
    path.join(mainRepo, 'test', 'feature.test.mjs'),
    'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { calc } from "../src/feature.mjs";\ntest("calc returns 42", () => { assert.equal(calc(), 42); });\n',
    'utf8'
  );

  gitIn(mainRepo, ['init', '-b', 'main']);
  gitIn(mainRepo, ['config', 'user.email', 'test@example.com']);
  gitIn(mainRepo, ['config', 'user.name', 'Test User']);
  gitIn(mainRepo, ['add', '.']);
  gitIn(mainRepo, ['commit', '-m', 'init main']);

  return {
    root,
    homeDir,
    stateDir,
    brainDir,
    convWtDir,
    mainRepo,
    prefsFile,
    env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir },
    cleanup() {
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch {}
    },
  };
}

function writeTranscriptWithMissionPropose(brainDir, cid, callId, args, rejected = false) {
  const tp = transcriptPaths(cid, { brainDir });
  fs.mkdirSync(path.dirname(tp.full), { recursive: true });
  const lines = [
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      step_index: 5,
      created_at: new Date(1_700_000_000_000).toISOString(),
      tool_calls: [
        {
          id: callId,
          name: 'mcp_maga-anchors_maga-anchors_mission_propose',
          args,
        },
      ],
    }),
    JSON.stringify({
      type: 'TOOL_RESULT',
      step_index: 6,
      tool_call_id: callId,
      status: rejected ? 'ERROR' : 'OK',
      content: rejected ? JSON.stringify({ ok: false, error: 'invalid_arguments' }) : JSON.stringify({ ok: true, received: true }),
    }),
  ];
  fs.writeFileSync(tp.full, lines.join('\n') + '\n', 'utf8');
}

test('AC-v2-0: L0 RPC contract locks proposal/dismiss actions and keeps them strictly out of REMOTE_WRITE_ACTIONS', () => {
  assert.ok(RPC_CONTRACT['mission.contract.propose']);
  assert.ok(RPC_CONTRACT['mission.proposal.dismiss']);
  assert.ok(RPC_CONTRACT['mission.contract.arm'].timeoutMs >= 20000);
  assert.equal(REMOTE_WRITE_ACTIONS.has('mission.contract.propose'), false);
  assert.equal(REMOTE_WRITE_ACTIONS.has('mission.proposal.dismiss'), false);
  assert.equal(REMOTE_WRITE_ACTIONS.has('mission.contract.arm'), false);
});

test('AC-v2-1: primary-chat mission_propose transcript harvest creates PROPOSED contract with contextPacket, isolates active missions, and supports revision-bound dismiss', async (t) => {
  const sb = makeSandbox('apsis-mission-v2-ac1-');
  t.after(sb.cleanup);

  const missionMod = await import('../../studio/daemon/mission-service.mjs');
  const cid = '11111111-aaaa-4bbb-8ccc-111111111111';
  const verifyCmd = `"${process.execPath}" --test test/feature.test.mjs`;

  writeTranscriptWithMissionPropose(sb.brainDir, cid, 'call_prop_1', {
    goal: 'Fix calc() to return 42',
    verify_command: verifyCmd,
    worktree_path: sb.mainRepo,
    owned_files: ['src/feature.mjs'],
    read_only_test_paths: ['test/feature.test.mjs'],
    plan_summary: 'Update calc() constant in src/feature.mjs',
    decisions: ['Keep calc synchronous'],
    rejected_options: ['Async promise API'],
    constraints: ['No extra deps'],
    acceptance_criteria: ['node --test test/feature.test.mjs passes'],
  });

  const baseOpts = {
    stateDir: sb.stateDir,
    brainDir: sb.brainDir,
    homeDir: sb.homeDir,
    env: sb.env,
    studioPrefsFile: sb.prefsFile,
    convWtDir: sb.convWtDir,
    authorizedDirs: [sb.mainRepo],
    now: 10_000,
    probeCodexAvailability: async () => ({ available: true, reason: 'ok' }),
    quotaSnapshot: { gemini5hPct: 90, claude5hPct: 90, codexWeeklyPct: 90 },
  };

  // Subagent / non-primary chat must be rejected fail-closed
  const blockedSubagent = await missionMod.ingestMissionProposalsForCid(cid, {
    ...baseOpts,
    verifyPrimaryParentChat: () => false,
  });
  assert.equal(blockedSubagent.ingested, false);
  assert.equal(missionMod.getMissionStatus({ cid }, baseOpts).mission, null);

  // Primary parent chat harvests into PROPOSED with contextPacket + red baseline + engine recommendation
  const harvested = await missionMod.ingestMissionProposalsForCid(cid, {
    ...baseOpts,
    verifyPrimaryParentChat: () => true,
  });
  assert.equal(harvested.ok, true);
  assert.equal(harvested.ingested, true);
  const prop = harvested.mission;
  assert.equal(prop.state, 'PROPOSED');
  assert.equal(prop.proposalSource, 'mcp');
  assert.equal(prop.proposalCallId, 'call_prop_1');
  assert.equal(prop.baseline.tier, 'red');
  assert.equal(prop.baseline.failCount, 1);
  assert.equal(prop.baseline.totalTests, 1);
  assert.equal(prop.contextPacket.planSummary, 'Update calc() constant in src/feature.mjs');
  assert.deepEqual(prop.contextPacket.decisions, ['Keep calc synchronous']);
  assert.deepEqual(prop.contextPacket.rejectedOptions, ['Async promise API']);
  assert.equal(prop.engineRecommendation.recommended, 'codex');
  assert.equal(prop.autoProvisionWorktree, true);
  // Context packet must NOT pollute the git repo
  assert.equal(gitIn(sb.mainRepo, ['status', '--porcelain']), '');

  // Stale expectedRevision on Arm or Dismiss fails closed with revision_mismatch
  const staleArm = await missionMod.armMissionContract(
    { cid, expectedRevision: prop.revision + 99 },
    baseOpts
  );
  assert.equal(staleArm.ok, false);
  assert.equal(staleArm.code, 'revision_mismatch');

  // Dismiss proposal and confirm same proposalCallId does NOT re-pop
  const dismissed = missionMod.dismissMissionProposal(
    { cid, expectedRevision: prop.revision },
    baseOpts
  );
  assert.equal(dismissed.ok, true);
  assert.equal(dismissed.mission.state, 'DISMISSED');

  const reharvest = await missionMod.ingestMissionProposalsForCid(cid, {
    ...baseOpts,
    verifyPrimaryParentChat: () => true,
  });
  assert.equal(reharvest.ingested, false);
  assert.equal(missionMod.getMissionStatus({ cid }, baseOpts).mission.state, 'DISMISSED');

  // Active-mission isolation: once ARMED, a new proposeMissionContract or draftMissionContract MUST NOT clobber it
  const prop2 = await missionMod.proposeMissionContract(
    {
      cid,
      goal: 'Second proposal before arming',
      verifyCommand: verifyCmd,
      worktreePath: sb.mainRepo,
      ownedFiles: ['src/feature.mjs'],
      readOnlyTestPaths: ['test/feature.test.mjs'],
    },
    baseOpts
  );
  assert.equal(prop2.ok, true);
  const armed = await missionMod.armMissionContract(
    { cid, expectedRevision: prop2.mission.revision },
    baseOpts
  );
  assert.equal(armed.ok, true);
  assert.equal(armed.mission.state, 'ARMED');

  const clobberPropose = await missionMod.proposeMissionContract(
    {
      cid,
      goal: 'Attempt to overwrite active mission',
      verifyCommand: verifyCmd,
      worktreePath: armed.mission.worktreePath,
      ownedFiles: ['src/feature.mjs'],
    },
    baseOpts
  );
  assert.equal(clobberPropose.ok, false);
  assert.equal(clobberPropose.code, 'mission_already_active');

  const clobberDraft = missionMod.draftMissionContract(
    {
      cid,
      goal: 'Attempt draft clobber',
      verifyCommand: verifyCmd,
      worktreePath: armed.mission.worktreePath,
      ownedFiles: ['src/feature.mjs'],
    },
    baseOpts
  );
  assert.equal(clobberDraft.ok, false);
  assert.equal(clobberDraft.code, 'mission_already_active');
});

test('AC-v2-2: 3-tier red-baseline gate (zero_tests hard block, already_green secondary confirm + sprint cap) & Done-Predicate passCount > 0 / baselineTotal floor', async (t) => {
  const sb = makeSandbox('apsis-mission-v2-ac2-');
  t.after(sb.cleanup);

  const missionMod = await import('../../studio/daemon/mission-service.mjs');
  const predMod = await import('../../studio/daemon/mission-predicate.mjs');
  const baseOpts = {
    stateDir: sb.stateDir,
    brainDir: sb.brainDir,
    homeDir: sb.homeDir,
    env: sb.env,
    studioPrefsFile: sb.prefsFile,
    convWtDir: sb.convWtDir,
    authorizedDirs: [sb.mainRepo],
    now: 20_000,
    probeCodexAvailability: async () => ({ available: false, reason: 'not_installed' }),
  };

  // Tier 1: zero_tests -> hard blocked on Arm (even if confirmAlreadyGreen is passed!)
  const cidZero = '22222222-aaaa-4bbb-8ccc-222222222222';
  const zeroProp = await missionMod.proposeMissionContract(
    {
      cid: cidZero,
      goal: 'Weak verify command with zero tests',
      verifyCommand: `"${process.execPath}" -e "console.log('ok')"`,
      worktreePath: sb.mainRepo,
      ownedFiles: ['src/feature.mjs'],
    },
    baseOpts
  );
  assert.equal(zeroProp.ok, true);
  assert.equal(zeroProp.mission.baseline.tier, 'zero_tests');
  assert.equal(zeroProp.mission.baseline.totalTests, 0);

  const zeroArm = await missionMod.armMissionContract(
    { cid: cidZero, expectedRevision: zeroProp.mission.revision, confirmAlreadyGreen: true },
    baseOpts
  );
  assert.equal(zeroArm.ok, false);
  assert.equal(zeroArm.code, 'baseline_zero_tests');

  // Tier 2: already_green -> blocked on 1-click Arm, allowed with confirmAlreadyGreen: true AND maxSprints capped <= 2
  fs.writeFileSync(path.join(sb.mainRepo, 'src', 'feature.mjs'), 'export const calc = () => 42;\n', 'utf8');
  gitIn(sb.mainRepo, ['add', 'src/feature.mjs']);
  gitIn(sb.mainRepo, ['commit', '-m', 'make baseline green']);

  const cidGreen = '22222222-bbbb-4bbb-8ccc-222222222222';
  const greenProp = await missionMod.proposeMissionContract(
    {
      cid: cidGreen,
      goal: 'Refactor while already green',
      verifyCommand: `"${process.execPath}" --test test/feature.test.mjs`,
      worktreePath: sb.mainRepo,
      ownedFiles: ['src/feature.mjs'],
      readOnlyTestPaths: ['test/feature.test.mjs'],
      maxSprints: 6,
    },
    baseOpts
  );
  assert.equal(greenProp.ok, true);
  assert.equal(greenProp.mission.baseline.tier, 'already_green');
  assert.equal(greenProp.mission.baseline.passCount, 1);

  const greenBlocked = await missionMod.armMissionContract(
    { cid: cidGreen, expectedRevision: greenProp.mission.revision },
    baseOpts
  );
  assert.equal(greenBlocked.ok, false);
  assert.equal(greenBlocked.code, 'baseline_already_green');

  const greenConfirmed = await missionMod.armMissionContract(
    { cid: cidGreen, expectedRevision: greenProp.mission.revision, confirmAlreadyGreen: true },
    baseOpts
  );
  assert.equal(greenConfirmed.ok, true);
  assert.equal(greenConfirmed.mission.state, 'ARMED');
  assert.ok(greenConfirmed.mission.maxSprints <= 2, `Expected maxSprints <= 2 on already_green, got ${greenConfirmed.mission.maxSprints}`);

  // Done-Predicate strengthening: passCount === 0 OR (passCount + failCount) < baselineTotal MUST NOT reach LANDABLE
  const contractWithBaseline = {
    ...greenConfirmed.mission,
    baseline: { tier: 'red', passCount: 1, failCount: 2, totalTests: 3 },
  };
  const weakZero = await predMod.evaluateMissionDonePredicate(contractWithBaseline, {
    ...baseOpts,
    scanCollisions: async () => ({ ok: true, collisions: [] }),
    execVerifyCommand: async () => ({ exitCode: 0, timedOut: false, passCount: 0, failCount: 0, outputPreview: 'ok' }),
  });
  assert.notEqual(weakZero.status, 'landable');
  assert.equal(weakZero.tripReason, 'insufficient_test_count');

  const droppedCount = await predMod.evaluateMissionDonePredicate(contractWithBaseline, {
    ...baseOpts,
    scanCollisions: async () => ({ ok: true, collisions: [] }),
    execVerifyCommand: async () => ({ exitCode: 0, timedOut: false, passCount: 2, failCount: 0, outputPreview: 'pass 2' }),
  });
  assert.notEqual(droppedCount.status, 'landable');
  assert.equal(droppedCount.tripReason, 'insufficient_test_count');

  const fullPass = await predMod.evaluateMissionDonePredicate(contractWithBaseline, {
    ...baseOpts,
    scanCollisions: async () => ({ ok: true, collisions: [] }),
    execVerifyCommand: async () => ({ exitCode: 0, timedOut: false, passCount: 3, failCount: 0, outputPreview: 'pass 3' }),
  });
  assert.equal(fullPass.status, 'landable');
  assert.equal(fullPass.passed, true);
});

test('AC-v2-3: Desktop Arm from main auto-provisions linked worktree, migrates owned/test files without touching unrelated dirty files, binds pinsByCid, and injects contextPacket into Codex, bounded fallback, and compaction re-anchor', async (t) => {
  const sb = makeSandbox('apsis-mission-v2-ac3-');
  t.after(sb.cleanup);

  // Create:
  // 1) an untracked failing read-only test file on main
  // 2) a dirty modification to an owned file on main
  // 3) an unrelated dirty file on main that MUST remain untouched on main and NOT copied to new worktree
  fs.writeFileSync(
    path.join(sb.mainRepo, 'test', 'extra.test.mjs'),
    'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { calc } from "../src/feature.mjs";\ntest("calc extra check", () => { assert.equal(calc(), 42); });\n',
    'utf8'
  );
  fs.writeFileSync(path.join(sb.mainRepo, 'src', 'feature.mjs'), 'export const calc = () => 2; // wip\n', 'utf8');
  fs.writeFileSync(path.join(sb.mainRepo, 'UNRELATED_NOTES.txt'), 'keep me on main\n', 'utf8');

  const missionMod = await import('../../studio/daemon/mission-service.mjs');
  const wtMod = await import('../../core/daemon/worktrees.mjs');
  const supMod = await import('../../studio/daemon/mission-app-supervisor.mjs');

  const cid = '33333333-aaaa-4bbb-8ccc-333333333333';
  const verifyCmd = `"${process.execPath}" --test test/extra.test.mjs`;
  const baseOpts = {
    stateDir: sb.stateDir,
    brainDir: sb.brainDir,
    homeDir: sb.homeDir,
    env: sb.env,
    studioPrefsFile: sb.prefsFile,
    convWtDir: sb.convWtDir,
    authorizedDirs: [sb.mainRepo],
    now: 30_000,
    probeCodexAvailability: async () => ({ available: true, reason: 'ok' }),
    quotaSnapshot: { gemini5hPct: 90, claude5hPct: 90, codexWeeklyPct: 90 },
  };

  const prop = await missionMod.proposeMissionContract(
    {
      cid,
      goal: 'Auto-provision worktree and make extra test pass',
      verifyCommand: verifyCmd,
      worktreePath: sb.mainRepo,
      ownedFiles: ['src/feature.mjs'],
      readOnlyTestPaths: ['test/extra.test.mjs'],
      engine: 'auto',
      contextPacket: {
        planSummary: 'Return 42 from calc() in isolated worktree',
        decisions: ['Use constant return'],
        rejectedOptions: ['Environment variable lookup'],
        constraints: ['Do not edit test/extra.test.mjs'],
        acceptanceCriteria: ['test/extra.test.mjs passes'],
      },
    },
    baseOpts
  );
  assert.equal(prop.ok, true);
  assert.equal(prop.mission.engine, 'codex');
  assert.equal(prop.mission.engineRecommendation.recommended, 'codex');
  assert.equal(prop.mission.autoProvisionWorktree, true);

  // Also verify UI-scope recommendation picks 'host' with explicit reason
  const cidUi = '33333333-bbbb-4bbb-8ccc-333333333333';
  const uiProp = await missionMod.proposeMissionContract(
    {
      cid: cidUi,
      goal: 'Adjust studio popover CSS',
      verifyCommand: verifyCmd,
      worktreePath: sb.mainRepo,
      ownedFiles: ['studio/modules/autonomy/mission-popover.mjs', 'studio/styles/modal.css'],
      readOnlyTestPaths: ['test/extra.test.mjs'],
      engine: 'auto',
    },
    baseOpts
  );
  assert.equal(uiProp.ok, true);
  assert.equal(uiProp.mission.engine, 'host');
  assert.equal(uiProp.mission.engineRecommendation.recommended, 'host');
  assert.equal(uiProp.mission.engineRecommendation.reasonCode, 'ui_scope_host');

  // Arm on main -> provisions linked sibling worktree
  const armed = await missionMod.armMissionContract(
    { cid, expectedRevision: prop.mission.revision },
    baseOpts
  );
  assert.equal(armed.ok, true, `arm failed: ${armed.code || armed.error}`);
  const m = armed.mission;
  assert.equal(m.state, 'ARMED');
  assert.notEqual(path.resolve(m.worktreePath), path.resolve(sb.mainRepo));
  assert.match(m.branch, /^feat\/mission-/);
  assert.equal(m.provisionedFromBranch, 'main');
  assert.ok(m.pinnedTestHashes['test/extra.test.mjs'] && m.pinnedTestHashes['test/extra.test.mjs'] !== 'MISSING');

  // Verify migrated files exist in new worktree and unrelated file stayed only on main
  assert.equal(fs.readFileSync(path.join(m.worktreePath, 'src', 'feature.mjs'), 'utf8'), 'export const calc = () => 2; // wip\n');
  assert.equal(fs.existsSync(path.join(m.worktreePath, 'test', 'extra.test.mjs')), true);
  assert.equal(fs.existsSync(path.join(m.worktreePath, 'UNRELATED_NOTES.txt')), false);
  assert.equal(fs.readFileSync(path.join(sb.mainRepo, 'UNRELATED_NOTES.txt'), 'utf8'), 'keep me on main\n');
  // Migrated contract files cleaned off main so sibling collision scan won't trip!
  assert.equal(fs.existsSync(path.join(sb.mainRepo, 'test', 'extra.test.mjs')), false);
  assert.equal(fs.readFileSync(path.join(sb.mainRepo, 'src', 'feature.mjs'), 'utf8'), 'export const calc = () => 1;\n');

  // Verify conversation worktree pin persisted
  const wtMap = wtMod.loadConversationWorktreeMap({ convWtDir: sb.convWtDir });
  assert.equal(path.resolve(wtMap.pinsByCid[cid]?.worktreePath || ''), path.resolve(m.worktreePath));

  // Verify contextPacket injected into Codex app-server sprint prompt AND bounded exec fallback AND compaction re-anchor!
  const captureApp = path.join(sb.root, 'prompt-app.txt');
  const fakeAppBin = makeFakeCodexExecScript(sb.root, 'fake-codex-app.cjs', 'ok');
  const appSupervisor = supMod.createMissionAppSupervisor({
    codexBin: fakeAppBin,
    env: { ...sb.env, TEST_PROMPT_CAPTURE: captureApp },
  });
  await missionMod.advanceMissionWave(
    { cid },
    {
      ...baseOpts,
      now: 35_000,
      appSupervisor,
      observedCompactionEpoch: 7,
      scanCollisions: async () => ({ ok: true, collisions: [] }),
    }
  );
  const appPrompt = fs.readFileSync(captureApp, 'utf8');
  assert.match(appPrompt, /Return 42 from calc\(\) in isolated worktree/);
  assert.match(appPrompt, /Use constant return/);
  assert.match(appPrompt, /Environment variable lookup/);
  assert.match(appPrompt, new RegExp(m.branch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  // Verify compaction re-anchor packet written by daemon includes worktreePath, branch, and contextPacket
  const reanchorPacketPath = path.join(sb.stateDir, 'missions', 'reanchor-packets', `${cid}.json`);
  const reanchorPacket = JSON.parse(fs.readFileSync(reanchorPacketPath, 'utf8'));
  assert.equal(reanchorPacket.epoch, 7);
  assert.equal(path.resolve(reanchorPacket.worktreePath), path.resolve(m.worktreePath));
  assert.equal(reanchorPacket.branch, m.branch);
  assert.equal(reanchorPacket.contextPacket?.planSummary, 'Return 42 from calc() in isolated worktree');
  assert.deepEqual(reanchorPacket.contextPacket?.decisions, ['Use constant return']);

  // Verify bounded exec fallback also receives the same contextPacket
  const captureExec = path.join(sb.root, 'prompt-exec.txt');
  const fakeFallbackBin = makeFakeCodexExecScript(sb.root, 'fake-codex-fallback.cjs', 'fail_handshake');
  const fallbackSup = supMod.createMissionAppSupervisor({
    codexBin: fakeFallbackBin,
    env: { ...sb.env, TEST_PROMPT_CAPTURE: captureExec },
  });
  await missionMod.advanceMissionWave(
    { cid },
    {
      ...baseOpts,
      now: 40_000,
      appSupervisor: fallbackSup,
      scanCollisions: async () => ({ ok: true, collisions: [] }),
    }
  );
  const execPrompt = fs.readFileSync(captureExec, 'utf8');
  assert.match(execPrompt, /Return 42 from calc\(\) in isolated worktree/);
  assert.match(execPrompt, /Use constant return/);
});

test('Review-Carbon R1 P1 regressions + real SQLite trajectory_metadata_blob primary/subagent verification', async (t) => {
  const sb = makeSandbox('apsis-mission-v2-p1-');
  t.after(sb.cleanup);

  const { DatabaseSync } = await import('node:sqlite');
  const missionMod = await import('../../studio/daemon/mission-service.mjs');
  const convDir = path.join(sb.root, 'conversations');
  fs.mkdirSync(convDir, { recursive: true });

  // Build real protobuf blobs (field 5 = parentCid, field 6 = rootCid) inside real <cid>.db SQLite files
  const encodeLenDelim = (fieldNo, str) => {
    const b = Buffer.from(str, 'utf8');
    return Buffer.concat([Buffer.from([(fieldNo << 3) | 2, b.length]), b]);
  };
  const writeMetaDb = (cid, parentCid, rootCid) => {
    const db = new DatabaseSync(path.join(convDir, `${cid}.db`));
    try {
      db.exec('CREATE TABLE trajectory_metadata_blob (data BLOB)');
      const parts = [];
      if (parentCid) parts.push(encodeLenDelim(5, parentCid));
      if (rootCid) parts.push(encodeLenDelim(6, rootCid));
      db.prepare('INSERT INTO trajectory_metadata_blob (data) VALUES (?)').run(Buffer.concat(parts));
    } finally {
      db.close();
    }
  };

  const parentCid = '66666666-aaaa-4bbb-8ccc-666666666666';
  const childCid = '77777777-aaaa-4bbb-8ccc-777777777777';
  writeMetaDb(parentCid, '', parentCid);
  writeMetaDb(childCid, parentCid, parentCid);

  const verifyRedCmd = `"${process.execPath}" --test test/feature.test.mjs`;
  const verifyZeroCmd = `"${process.execPath}" -e "console.log('ok')"`;
  const opts = {
    stateDir: sb.stateDir,
    brainDir: sb.brainDir,
    conversationsDir: convDir,
    homeDir: sb.homeDir,
    env: sb.env,
    studioPrefsFile: sb.prefsFile,
    convWtDir: sb.convWtDir,
    authorizedDirs: [sb.mainRepo],
    now: 1_700_000_010_000,
    probeCodexAvailability: async () => ({ available: false, reason: 'disabled' }),
  };

  // Real SQLite path (NO verifyPrimaryParentChat mock): subagent rejected, primary parent accepted
  writeTranscriptWithMissionPropose(sb.brainDir, childCid, 'call_sub_1', {
    goal: 'Subagent attempt',
    verify_command: verifyRedCmd,
    worktree_path: sb.mainRepo,
    owned_files: ['src/feature.mjs'],
  });
  const subRes = await missionMod.ingestMissionProposalsForCid(childCid, opts);
  assert.equal(subRes.ingested, false);

  writeTranscriptWithMissionPropose(sb.brainDir, parentCid, 'call_parent_1', {
    goal: 'Initial weak verify command',
    verify_command: verifyZeroCmd,
    worktree_path: sb.mainRepo,
    owned_files: ['src/feature.mjs'],
    read_only_test_paths: ['test/feature.test.mjs'],
  });
  const parentRes = await missionMod.ingestMissionProposalsForCid(parentCid, opts);
  assert.equal(parentRes.ingested, true);
  assert.equal(parentRes.mission.baseline.tier, 'zero_tests');

  // P1-1: Editing verifyCommand in Draft invalidates stale zero_tests baseline so Arm re-probes and succeeds!
  const fixedDraft = missionMod.draftMissionContract(
    {
      cid: parentCid,
      goal: 'Fixed verify command via Edit Details',
      verifyCommand: verifyRedCmd,
      worktreePath: sb.mainRepo,
      ownedFiles: ['src/feature.mjs'],
      readOnlyTestPaths: ['test/feature.test.mjs'],
    },
    { ...opts, now: 1_700_000_020_000 }
  );
  assert.equal(fixedDraft.ok, true);
  assert.equal(fixedDraft.mission.baseline, null);

  // P1-2(a): Polling after manual Draft MUST NOT resurrect old transcript call_parent_1 over DRAFTED!
  const pollAfterDraft = await missionMod.ingestMissionProposalsForCid(parentCid, { ...opts, now: 1_700_000_025_000 });
  assert.equal(pollAfterDraft.ingested, false);
  assert.equal(missionMod.getMissionStatus({ cid: parentCid }, opts).mission.state, 'DRAFTED');

  // Now Arm succeeds after re-probing the fixed verifyCommand in the newly provisioned worktree!
  const armedAfterFix = await missionMod.armMissionContract(
    { cid: parentCid, expectedRevision: fixedDraft.mission.revision },
    { ...opts, now: 1_700_000_030_000 }
  );
  assert.equal(armedAfterFix.ok, true, `Expected Arm to succeed after fixing zero_tests verifyCommand, got ${armedAfterFix.code}`);
  assert.equal(armedAfterFix.mission.state, 'ARMED');
  assert.equal(armedAfterFix.mission.baseline.tier, 'red');

  // P1-2(b): A mission_propose emitted while ARMED/RUNNING is permanently consumed and NEVER resurrects after LANDABLE!
  const tp = transcriptPaths(parentCid, { brainDir: sb.brainDir });
  fs.appendFileSync(
    tp.full,
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      step_index: 12,
      created_at: new Date(1_700_000_035_000).toISOString(),
      tool_calls: [{ id: 'call_rogue_active', name: 'mcp_maga-anchors_maga-anchors_mission_propose', args: { goal: 'Rogue during active', verify_command: verifyRedCmd, worktree_path: sb.mainRepo, owned_files: ['src/feature.mjs'] } }],
    }) + '\n',
    'utf8'
  );
  const pollDuringActive = await missionMod.ingestMissionProposalsForCid(parentCid, { ...opts, now: 1_700_000_040_000 });
  assert.equal(pollDuringActive.ingested, false);

  // Transition mission to LANDABLE with a non-empty ledger
  fs.writeFileSync(path.join(armedAfterFix.mission.worktreePath, 'src', 'feature.mjs'), 'export const calc = () => 42;\n', 'utf8');
  await missionMod.advanceMissionWave(
    { cid: parentCid },
    {
      ...opts,
      now: 1_700_000_045_000,
      checkConversationIdle: async () => ({ idle: true }),
      dispatchWavePrompt: async () => ({ ok: true }),
      quotaSnapshot: { gemini5hPct: 90, claude5hPct: 90, codexWeeklyPct: 90 },
      scanCollisions: async () => ({ ok: true, collisions: [] }),
    }
  );
  const landed = await missionMod.advanceMissionWave(
    { cid: parentCid },
    {
      ...opts,
      now: 1_700_000_050_000,
      checkConversationIdle: async () => ({ idle: true }),
      dispatchWavePrompt: async () => ({ ok: true }),
      quotaSnapshot: { gemini5hPct: 90, claude5hPct: 90, codexWeeklyPct: 90 },
      scanCollisions: async () => ({ ok: true, collisions: [] }),
    }
  );
  assert.equal(landed.mission.state, 'LANDABLE');
  const savedLedgerLen = landed.mission.ledger.length;
  assert.ok(savedLedgerLen > 0);

  // Next poll MUST NOT resurrect call_rogue_active or wipe LANDABLE ledger!
  const pollAfterLandable = await missionMod.ingestMissionProposalsForCid(parentCid, { ...opts, now: 1_700_000_060_000 });
  assert.equal(pollAfterLandable.ingested, false);
  const finalStatus = missionMod.getMissionStatus({ cid: parentCid }, opts).mission;
  assert.equal(finalStatus.state, 'LANDABLE');
  assert.equal(finalStatus.ledger.length, savedLedgerLen);
});
