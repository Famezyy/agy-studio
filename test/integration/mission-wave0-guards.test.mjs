import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { transcriptPaths } from '../../core/shared/transcript.mjs';

function gitIn(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeWave0Sandbox(prefix = 'apsis-wave0-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const homeDir = path.join(root, 'home');
  const stateDir = path.join(root, 'state');
  const brainDir = path.join(root, 'brain');
  const convWtDir = path.join(root, 'conv-wt');
  const mainRepo = path.join(root, 'repo');
  const prefsFile = path.join(stateDir, 'studio-prefs.json');

  for (const dir of [homeDir, stateDir, brainDir, convWtDir, path.join(mainRepo, 'src'), path.join(mainRepo, 'test')]) {
    fs.mkdirSync(dir, { recursive: true });
  }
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

function writeProposalTranscript(brainDir, cid, callId, args) {
  const tp = transcriptPaths(cid, { brainDir });
  fs.mkdirSync(path.dirname(tp.full), { recursive: true });
  const lines = [
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      step_index: 5,
      created_at: new Date(1_700_000_000_000).toISOString(),
      tool_calls: [{ id: callId, name: 'mcp_maga-anchors_maga-anchors_mission_propose', args }],
    }),
    JSON.stringify({
      type: 'TOOL_RESULT',
      step_index: 6,
      tool_call_id: callId,
      status: 'OK',
      content: JSON.stringify({ ok: true, received: true }),
    }),
  ];
  fs.writeFileSync(tp.full, lines.join('\n') + '\n', 'utf8');
}

test('AC-W0-1: mission.status.get harvests MCP proposal passively without executing verifyCommand on protected branch; Arm probes inside isolated worktree', async (t) => {
  const sb = makeWave0Sandbox('apsis-w0-ac1-');
  t.after(sb.cleanup);

  const missionMod = await import('../../studio/daemon/mission-service.mjs');
  const cid = 'a0000001-aaaa-4bbb-8ccc-111111111111';
  const markerFile = path.join(sb.root, 'verify-ran.marker');
  const probeHelper = path.join(sb.root, 'probe-helper.cjs');
  fs.writeFileSync(
    probeHelper,
    `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(markerFile)}, process.cwd(), 'utf8');\n`,
    'utf8'
  );
  const verifyCmd = `"${process.execPath}" "${probeHelper}" && "${process.execPath}" --test test/feature.test.mjs`;

  writeProposalTranscript(sb.brainDir, cid, 'call_w0_passive_1', {
    goal: 'Fix calc() safely without executing shell on read poll',
    verify_command: verifyCmd,
    worktree_path: sb.mainRepo,
    owned_files: ['src/feature.mjs'],
    read_only_test_paths: ['test/feature.test.mjs'],
    plan_summary: 'Fix calc to return 42',
  });

  const opts = {
    stateDir: sb.stateDir,
    brainDir: sb.brainDir,
    homeDir: sb.homeDir,
    env: sb.env,
    studioPrefsFile: sb.prefsFile,
    convWtDir: sb.convWtDir,
    authorizedDirs: [sb.mainRepo],
    now: 50_000,
    verifyPrimaryParentChat: () => true,
    probeCodexAvailability: async () => ({ available: true, reason: 'ok' }),
    quotaSnapshot: { gemini5hPct: 90, claude5hPct: 90, codexWeeklyPct: 94 },
  };

  // Passive read RPC MUST harvest into PROPOSED without running verifyCommand!
  const polled = await missionMod.handleMissionRpc('mission.status.get', { cid }, opts);
  assert.equal(polled.ok, true);
  assert.equal(polled.mission?.state, 'PROPOSED');
  assert.equal(polled.mission?.proposalSource, 'mcp');
  assert.equal(polled.mission?.baseline, null, 'mission.status.get must defer baseline probe instead of executing shell commands');
  assert.equal(fs.existsSync(markerFile), false, 'verifyCommand MUST NOT execute during mission.status.get');
  assert.equal(polled.mission?.autoProvisionWorktree, true);

  // Arm provisions isolated linked worktree first, THEN probes baseline inside the isolated worktree (not on protected main)
  const armed = await missionMod.armMissionContract({ cid, expectedRevision: polled.mission.revision }, { ...opts, now: 55_000 });
  assert.equal(armed.ok, true, `arm failed: ${armed.code || armed.error}`);
  assert.equal(armed.mission.state, 'ARMED');
  assert.equal(armed.mission.baseline?.tier, 'red');
  assert.equal(fs.existsSync(markerFile), true, 'verifyCommand should run on Arm inside isolated worktree');
  assert.equal(
    fs.realpathSync(fs.readFileSync(markerFile, 'utf8').trim()),
    fs.realpathSync(armed.mission.worktreePath),
    'baseline probe must execute inside the newly provisioned isolated worktree, not protected main'
  );
  assert.notEqual(fs.realpathSync(armed.mission.worktreePath), fs.realpathSync(sb.mainRepo));
});

test('AC-W0-2: zero-diff no-op on already_green or requireEffectiveChanges blocks LANDABLE and trips zero_progress_2_sprints', async (t) => {
  const sb = makeWave0Sandbox('apsis-w0-ac2-');
  t.after(sb.cleanup);

  // Make baseline green on main
  fs.writeFileSync(path.join(sb.mainRepo, 'src', 'feature.mjs'), 'export const calc = () => 42;\n', 'utf8');
  gitIn(sb.mainRepo, ['add', 'src/feature.mjs']);
  gitIn(sb.mainRepo, ['commit', '-m', 'make calc green']);

  const missionMod = await import('../../studio/daemon/mission-service.mjs');
  const predMod = await import('../../studio/daemon/mission-predicate.mjs');
  const cid = 'a0000002-aaaa-4bbb-8ccc-111111111111';
  const verifyCmd = `"${process.execPath}" --test test/feature.test.mjs`;

  const opts = {
    stateDir: sb.stateDir,
    brainDir: sb.brainDir,
    homeDir: sb.homeDir,
    env: sb.env,
    studioPrefsFile: sb.prefsFile,
    convWtDir: sb.convWtDir,
    authorizedDirs: [sb.mainRepo],
    now: 60_000,
    probeCodexAvailability: async () => ({ available: false, reason: 'disabled' }),
    quotaSnapshot: { gemini5hPct: 90, claude5hPct: 90, codexWeeklyPct: 94 },
    scanCollisions: async () => ({ ok: true, collisions: [] }),
    checkConversationIdle: async () => ({ idle: true }),
    dispatchWavePrompt: async () => ({ ok: true }),
  };

  const prop = await missionMod.proposeMissionContract(
    {
      cid,
      goal: 'Refactor calc() implementation cleanly',
      verifyCommand: verifyCmd,
      worktreePath: sb.mainRepo,
      ownedFiles: ['src/feature.mjs'],
      readOnlyTestPaths: ['test/feature.test.mjs'],
    },
    opts
  );
  assert.equal(prop.ok, true);
  assert.equal(prop.mission.baseline.tier, 'already_green');

  const armed = await missionMod.armMissionContract(
    { cid, expectedRevision: prop.mission.revision, confirmAlreadyGreen: true },
    { ...opts, now: 61_000 }
  );
  assert.equal(armed.ok, true);

  // With zero file edits, Done-Predicate MUST NOT mark LANDABLE!
  const noOpPred = await predMod.evaluateMissionDonePredicate(armed.mission, opts);
  assert.equal(noOpPred.status, 'incomplete');
  assert.equal(noOpPred.passed, false);
  assert.equal(noOpPred.failureSignature, 'no_effective_changes');

  // Two consecutive no-op sprints must STALL with zero_progress_2_sprints (never count as progress!)
  await missionMod.advanceMissionWave({ cid }, { ...opts, now: 62_000 }); // Sprint 1 dispatched
  const s1Eval = await missionMod.advanceMissionWave({ cid }, { ...opts, now: 63_000 }); // Sprint 1 eval -> Sprint 2 dispatched
  assert.equal(s1Eval.mission.state, 'RUNNING');
  assert.equal(s1Eval.mission.zeroProgressStreak, 1);

  const s2Eval = await missionMod.advanceMissionWave({ cid }, { ...opts, now: 64_000 }); // Sprint 2 eval -> STALLED!
  assert.equal(s2Eval.mission.state, 'STALLED');
  assert.equal(s2Eval.mission.tripReason, 'zero_progress_2_sprints');

  // Once an actual edit is made in ownedFiles, Done-Predicate succeeds as LANDABLE
  fs.writeFileSync(path.join(armed.mission.worktreePath, 'src', 'feature.mjs'), 'export function calc() {\n  return 42;\n}\n', 'utf8');
  const realPred = await predMod.evaluateMissionDonePredicate(armed.mission, opts);
  assert.equal(realPred.status, 'landable');
  assert.equal(realPred.passed, true);
});

test('AC-W0-3: Wave 0 freeze ratchets exist in size-baseline.json and user bundle stays minified below 890 KB', async () => {
  const repoRoot = path.resolve(import.meta.dirname, '..', '..');
  const baseline = JSON.parse(fs.readFileSync(path.join(repoRoot, 'test', 'size-baseline.json'), 'utf8'));

  assert.ok(Number.isInteger(baseline.daemonCrossImportEdgeMax) && baseline.daemonCrossImportEdgeMax <= 87,
    `Expected daemonCrossImportEdgeMax <= 87, got ${baseline.daemonCrossImportEdgeMax}`);
  assert.ok(Number.isInteger(baseline.legacyUserSrcLinesMax) && baseline.legacyUserSrcLinesMax <= 28241,
    `Expected legacyUserSrcLinesMax <= 28241, got ${baseline.legacyUserSrcLinesMax}`);
  assert.ok(Number.isInteger(baseline.legacyUserSrcFilesMax) && baseline.legacyUserSrcFilesMax <= 38,
    `Expected legacyUserSrcFilesMax <= 38, got ${baseline.legacyUserSrcFilesMax}`);
  assert.ok(baseline.bundleBytesMax['user/custom.js'] <= 890000,
    `Expected user/custom.js budget <= 890000 after esbuild minify alignment, got ${baseline.bundleBytesMax['user/custom.js']}`);

  const buildMod = await import('../../studio/build.mjs');
  const built = await buildMod.buildUserCustomJs({ writeToRepo: false, allowPrebuilt: false });
  assert.ok(built.bytes > 100000 && built.bytes <= 890000,
    `Expected compiled user/custom.js <= 890000 bytes, got ${built.bytes}`);
});

test('AC-W0-4: harvests real Antigravity 2.40 transcript_full.jsonl tool_calls without call.id and skips INVALID rejected calls', async (t) => {
  const sb = makeWave0Sandbox('apsis-w0-ac4-');
  t.after(sb.cleanup);

  const missionMod = await import('../../studio/daemon/mission-service.mjs');
  const cid = 'a0000004-aaaa-4bbb-8ccc-111111111111';
  const tp = transcriptPaths(cid, { brainDir: sb.brainDir });
  fs.mkdirSync(path.dirname(tp.full), { recursive: true });
  const verifyCmd = `"${process.execPath}" --test test/feature.test.mjs`;

  // Exact Antigravity 2.40.0 transcript_full.jsonl shape: tool_calls have ONLY { name, args } (no id)
  // Step 10 calls update_focus + rejected mission_propose (GENERIC status=INVALID)
  // Step 13 calls valid mission_propose (GENERIC status=DONE with Created At prefix)
  const lines = [
    JSON.stringify({
      step_index: 10,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(1_700_000_000_000).toISOString(),
      tool_calls: [
        { name: 'update_focus', args: { focus: 'test' } },
        {
          name: 'mcp_maga-anchors_maga-anchors_mission_propose',
          args: { goal: 'Invalid oversized proposal', verify_command: verifyCmd, worktree_path: sb.mainRepo, owned_files: ['src/feature.mjs'] },
        },
      ],
    }),
    JSON.stringify({ step_index: 11, type: 'GENERIC', status: 'DONE', content: 'OK' }),
    JSON.stringify({
      step_index: 12,
      type: 'GENERIC',
      status: 'INVALID',
      error: 'invalid arguments: maxLength',
      content: 'Created At: 2026-12-15T02:36:08+08:00\nError invalid tool call: invalid arguments',
    }),
    JSON.stringify({
      step_index: 13,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(1_700_000_005_000).toISOString(),
      tool_calls: [
        {
          name: 'mcp_maga-anchors_maga-anchors_mission_propose',
          args: { goal: 'Valid live Antigravity proposal', verify_command: verifyCmd, worktree_path: sb.mainRepo, owned_files: ['src/feature.mjs'], engine: 'codex' },
        },
      ],
    }),
    JSON.stringify({
      step_index: 14,
      type: 'GENERIC',
      status: 'DONE',
      content: 'Created At: 2026-12-15T02:36:20+08:00\n{"ok":true,"received":true,"proposalId":"mp:test1234"}',
    }),
  ];
  fs.writeFileSync(tp.full, lines.join('\n') + '\n', 'utf8');

  const opts = {
    stateDir: sb.stateDir,
    brainDir: sb.brainDir,
    homeDir: sb.homeDir,
    env: sb.env,
    studioPrefsFile: sb.prefsFile,
    convWtDir: sb.convWtDir,
    authorizedDirs: [sb.mainRepo],
    now: 70_000,
    verifyPrimaryParentChat: () => true,
    probeCodexAvailability: async () => ({ available: true, reason: 'ok' }),
    quotaSnapshot: { gemini5hPct: 90, claude5hPct: 90, codexWeeklyPct: 94 },
  };

  const res = await missionMod.handleMissionRpc('mission.status.get', { cid }, opts);
  assert.equal(res.ok, true);
  assert.equal(res.mission?.state, 'PROPOSED');
  assert.equal(res.mission?.goal, 'Valid live Antigravity proposal');
  assert.equal(res.mission?.proposalCallId, 'step:13:0');
  assert.equal(res.mission?.engine, 'codex');
  assert.equal(res.mission?.baseline, null);
});
