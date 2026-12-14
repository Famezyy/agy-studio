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

test('AC-W0-5: meters Codex sprint budget on effective (uncached + output) tokens, allows 100M/24 sprints, widens arm RPC timeout, and reports arming_in_progress', async (t) => {
  const sb = makeWave0Sandbox('apsis-w0-ac5-');
  t.after(sb.cleanup);

  const [missionMod, mcpMod, rpcMod, supMod] = await Promise.all([
    import('../../studio/daemon/mission-service.mjs'),
    import('../../studio/plugin/maga-anchors/mcp/anchors-mcp-server.mjs'),
    import('../../studio/shared/rpc-contract.mjs'),
    import('../../studio/daemon/mission-app-supervisor.mjs'),
  ]);

  // 1) RPC timeout widened to cover verifyTimeoutMs (120s) + margin
  assert.ok(rpcMod.RPC_CONTRACT['mission.contract.arm'].timeoutMs >= 130_000);
  assert.ok(rpcMod.RPC_CONTRACT['mission.contract.propose'].timeoutMs >= 130_000);

  // 2) MCP & daemon accept up to 100,000,000 effective tokens and 24 sprints
  const mcpOk = mcpMod.handleMissionProposeCall({
    goal: 'Large overnight refactor',
    verify_command: 'npm test',
    owned_files: ['src/feature.mjs'],
    engine: 'codex',
    max_sprints: 24,
    max_sprint_tokens: 100_000_000,
    allow_persistent: true,
  });
  assert.equal(mcpOk.ok, true);
  assert.equal(mcpMod.handleMissionProposeCall({
    goal: 'Too many tokens',
    verify_command: 'npm test',
    owned_files: ['src/feature.mjs'],
    max_sprint_tokens: 100_000_001,
  }).error, 'invalid_max_sprint_tokens');

  const cid = 'a0000005-aaaa-4bbb-8ccc-111111111111';
  const verifyCmd = `"${process.execPath}" --test test/feature.test.mjs`;
  const opts = {
    stateDir: sb.stateDir,
    brainDir: sb.brainDir,
    homeDir: sb.homeDir,
    env: sb.env,
    studioPrefsFile: sb.prefsFile,
    convWtDir: sb.convWtDir,
    authorizedDirs: [sb.mainRepo],
    now: 80_000,
    probeCodexAvailability: async () => ({ available: true, reason: 'ok' }),
    quotaSnapshot: { gemini5hPct: 90, claude5hPct: 90, codexWeeklyPct: 94 },
  };
  const draft = missionMod.draftMissionContract({
    cid,
    goal: 'Overnight 100M budget run',
    verifyCommand: verifyCmd,
    worktreePath: sb.mainRepo,
    ownedFiles: ['src/feature.mjs'],
    engine: 'codex',
    allowPersistent: true,
    maxSprints: 24,
    maxSprintTokens: 100_000_000,
  }, opts);
  assert.equal(draft.ok, true);
  assert.equal(draft.mission.maxSprints, 24);
  assert.equal(draft.mission.maxSprintTokens, 100_000_000);
  assert.equal(draft.mission.maxWallClockMinutes, 480);

  // 3) Concurrent arm returns arming_in_progress instead of misleading mission_changed
  const wtDir = path.join(sb.root, 'wt-ac5');
  execFileSync('git', ['worktree', 'add', '-b', 'feat/ac5-probe', wtDir, 'HEAD'], { cwd: sb.mainRepo, stdio: 'pipe' });
  const slowProp = await missionMod.proposeMissionContract({
    cid,
    goal: 'Slow baseline probe',
    verifyCommand: verifyCmd,
    worktreePath: wtDir,
    ownedFiles: ['src/feature.mjs'],
    engine: 'host',
    proposalSource: 'mcp',
  }, { ...opts, skipBaselineProbe: true });
  assert.equal(slowProp.ok, true);
  let releaseVerify;
  const verifyStarted = new Promise((resolve) => {
    opts.execVerifyCommand = async () => {
      resolve();
      await new Promise((r) => { releaseVerify = r; });
      return { exitCode: 1, passCount: 0, failCount: 1, outputPreview: 'fail 1\n' };
    };
  });
  const firstArm = missionMod.armMissionContract({ cid, expectedRevision: slowProp.mission.revision }, opts);
  await verifyStarted;
  const secondArm = await missionMod.armMissionContract({ cid, expectedRevision: slowProp.mission.revision }, opts);
  assert.equal(secondArm.ok, false);
  assert.equal(secondArm.code, 'arming_in_progress');
  releaseVerify();
  const firstRes = await firstArm;
  assert.equal(firstRes.ok, true);

  // 4) Codex supervisor excludes cachedInputTokens from budget cutoff (10M gross with 9.5M cached = 510k effective < 1M cap)
  const fakeCodex = path.join(sb.root, 'fake-codex-cached.mjs');
  fs.writeFileSync(fakeCodex, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let turnId = 'turn-cache-1';
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex-cli/0.177.0' } });
  if (msg.method === 'thread/start') return send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'th-cache-1' } } });
  if (msg.method === 'turn/start') {
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId } } });
    // High cached input (9.5M cached out of 10M input + 10k output => 510k effective, 51% of 1M cap -> must NOT interrupt!)
    send({
      jsonrpc: '2.0',
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: 'th-cache-1',
        turnId,
        tokenUsage: { total: { inputTokens: 10_000_000, cachedInputTokens: 9_500_000, outputTokens: 10_000 } },
      },
    });
    setTimeout(() => {
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'th-cache-1', turn: { id: turnId } } });
      process.exit(0);
    }, 40);
  }
});
`, { mode: 0o755 });
  const sup = supMod.createMissionAppSupervisor({ codexBin: fakeCodex });
  const updates = [];
  const runRes = await sup.runSupervisedSprint(
    { cid, worktreePath: wtDir, maxSprintTokens: 1_000_000, minQuotaFloorPct: 15, ownedFiles: ['src/feature.mjs'], readOnlyTestPaths: [] },
    'test prompt',
    { onUsageUpdate: (u) => updates.push(u) }
  );
  assert.equal(runRes.ok, true);
  assert.equal(runRes.liveUsage.cachedInputTokens, 9_500_000);
  assert.equal(runRes.liveUsage.uncachedInputTokens, 500_000);
  assert.equal(runRes.liveUsage.effectiveTokens, 510_000);
  assert.equal(runRes.liveUsage.totalTokens, 10_010_000);
  assert.equal(runRes.liveUsage.pct, 51);
  assert.equal(runRes.liveUsage.softInterrupted, false);
  assert.equal(runRes.liveUsage.hardKilled, false);
});

test('AC-W0-6: mission Done-Predicate handles >300KB refactor diffs without maxBuffer failure and honors explicitly owned plugin code while keeping governance/hooks.json locked', async (t) => {
  const sb = makeWave0Sandbox('apsis-w0-ac6-');
  t.after(sb.cleanup);

  const [predMod, acMod] = await Promise.all([
    import('../../studio/daemon/mission-predicate.mjs'),
    import('../../studio/daemon/test-anticheat.mjs'),
  ]);

  const wtDir = path.join(sb.root, 'wt-ac6');
  execFileSync('git', ['worktree', 'add', '-b', 'feat/ac6-large-diff', wtDir, 'HEAD'], { cwd: sb.mainRepo, stdio: 'pipe' });
  const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wtDir, encoding: 'utf8' }).trim();

  // Write >350KB into an owned file (exceeds default 256KB execGitAsyncWithRaw maxBuffer)
  const bigLines = Array.from({ length: 6000 }, (_, i) => `export const v${i} = ${i}; // padding_line_for_large_diff_test_${i}`).join('\n') + '\n';
  fs.writeFileSync(path.join(wtDir, 'src', 'feature.mjs'), 'export function calc() { return 42; }\n' + bigLines, 'utf8');
  // Also touch a generated plugin file explicitly authorized via ownedFiles
  const genFile = path.join(wtDir, 'studio', 'plugin', 'maga-git-workflow', 'hooks', 'lib', 'core.gen.mjs');
  fs.mkdirSync(path.dirname(genFile), { recursive: true });
  fs.writeFileSync(genFile, 'export const ok = true;\n', 'utf8');

  const contract = {
    worktreePath: wtDir,
    repoRoot: sb.mainRepo,
    branch: 'feat/ac6-large-diff',
    baseSha,
    ownedFiles: ['src/feature.mjs', 'studio/plugin/'],
    readOnlyTestPaths: ['test/feature.test.mjs'],
    pinnedTestHashes: predMod.snapshotContractFileHashes(wtDir, ['test/feature.test.mjs']),
    verifyCommand: `"${process.execPath}" --test test/feature.test.mjs`,
  };
  const pred = await predMod.evaluateMissionDonePredicate(contract, {
    scanCollisions: async () => ({ ok: true, collisions: [] }),
  });
  assert.equal(pred.status, 'landable', `Expected landable on >350KB owned diff, got ${JSON.stringify(pred)}`);

  // Governance files & hooks.json MUST stay locked even if ownedFiles includes them
  const hooksDiff = [
    'diff --git a/studio/plugin/maga-git-workflow/hooks.json b/studio/plugin/maga-git-workflow/hooks.json',
    '--- a/studio/plugin/maga-git-workflow/hooks.json',
    '+++ b/studio/plugin/maga-git-workflow/hooks.json',
    '@@ -1 +1 @@',
    '-{}',
    '+{"tampered":true}',
  ].join('\n');
  const hooksAudit = acMod.auditTestDiffAntiCheat(hooksDiff, { ownedFiles: ['studio/plugin/'] });
  assert.equal(hooksAudit.passed, false);
  assert.equal(hooksAudit.violations[0].code, 'protected_governance_modified');

  const agentsDiff = [
    'diff --git a/AGENTS.md b/AGENTS.md',
    '--- a/AGENTS.md',
    '+++ b/AGENTS.md',
    '@@ -1 +1 @@',
    '-# Rules',
    '+# Tampered',
  ].join('\n');
  const agentsAudit = acMod.auditTestDiffAntiCheat(agentsDiff, { ownedFiles: ['AGENTS.md'] });
  assert.equal(agentsAudit.passed, false);
  assert.equal(agentsAudit.violations[0].code, 'protected_governance_modified');
});
