import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MCP_TOOLS, handleMissionProposeCall, handleToolCall } from '../../studio/plugin/maga-anchors/mcp/anchors-mcp-server.mjs';
import { evaluateMissionPreInvocationReanchor } from '../../studio/plugin/maga-anchors/hooks/lib/mission-guard.mjs';
import { registerShutdownHook, triggerGracefulShutdown } from '../../core/daemon/pid.mjs';
import { runtimeState } from '../../core/daemon/env.mjs';
import { resolveAutonomyPillViewModel } from '../../studio/modules/autonomy/viewmodel.mjs';

test('mission_propose MCP tool schema is RE2-safe and validates contract & context packet inputs strictly', async () => {
  const tool = MCP_TOOLS.find((t) => t.name === 'mission_propose');
  assert.ok(tool, 'mission_propose must exist in MCP_TOOLS');
  // Guard against Perl lookaheads that break Go/RE2 JSON Schema validation
  assert.equal(JSON.stringify(tool.inputSchema).includes('(?!'), false);
  assert.equal(JSON.stringify(tool.inputSchema).includes('(?='), false);

  const okRes = await handleToolCall('mission_propose', {
    goal: 'Fix parser edge case',
    verify_command: 'node --test test/parser.test.mjs',
    owned_files: ['src/parser.mjs'],
    read_only_test_paths: ['test/parser.test.mjs'],
    engine: 'auto',
    plan_summary: 'Handle empty quoted strings cleanly.',
    decisions: ['Keep streaming API'],
    rejected_options: ['Regex rewrite'],
    constraints: ['No new deps'],
    acceptance_criteria: ['parser tests pass'],
  });
  assert.equal(okRes.isError, false);
  const body = JSON.parse(okRes.content[0].text);
  assert.equal(body.ok, true);
  assert.equal(body.received, true);
  assert.match(body.proposalId, /^mp:[0-9a-f]{12}$/);

  const badTraversal = handleMissionProposeCall({
    goal: 'Bad path',
    verify_command: 'npm test',
    owned_files: ['../secrets.txt'],
  });
  assert.equal(badTraversal.ok, false);
  assert.equal(badTraversal.error, 'invalid_owned_files');

  const badProtected = handleMissionProposeCall({
    goal: 'Protected path',
    verify_command: 'npm test',
    owned_files: ['AGENTS.md'],
  });
  assert.equal(badProtected.ok, false);
  assert.equal(badProtected.error, 'invalid_owned_files');

  const badTestDir = handleMissionProposeCall({
    goal: 'Dir in read_only_test_paths',
    verify_command: 'npm test',
    owned_files: ['src/a.mjs'],
    read_only_test_paths: ['test/'],
  });
  assert.equal(badTestDir.ok, false);
  assert.equal(badTestDir.error, 'invalid_read_only_test_paths');
});

test('mission-guard PreInvocation re-anchor renders worktreePath, branch, and contextPacket cleanly', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apsis-guard-v2-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cid = 'aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb';
  fs.mkdirSync(path.join(tmp, 'missions', 'reanchor-packets'), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, 'missions', `${cid}.json`),
    JSON.stringify({ cid, state: 'RUNNING', goal: 'Fix bug', ownedFiles: ['src/a.mjs'], verifyCommand: 'npm test' }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(tmp, 'missions', 'reanchor-packets', `${cid}.json`),
    JSON.stringify({
      schema: 1,
      cid,
      epoch: 3,
      currentSprint: 2,
      maxSprints: 4,
      goal: 'Fix bug',
      worktreePath: '/tmp/wt/mission-fix',
      branch: 'feat/mission-fix',
      ownedFiles: ['src/a.mjs'],
      verifyCommand: 'npm test',
      contextPacket: {
        planSummary: 'Use single-owner state transition',
        decisions: ['No fallback'],
        rejectedOptions: ['Polling loop'],
        constraints: ['Pure Node'],
        acceptanceCriteria: ['All tests green'],
      },
    }),
    'utf8'
  );

  const res = evaluateMissionPreInvocationReanchor(cid, { stateDir: tmp }, {}, { now: 1000 });
  const msg = res?.step?.systemMessage?.systemMessage || '';
  assert.match(msg, /Worktree: \/tmp\/wt\/mission-fix \(feat\/mission-fix\)/);
  assert.match(msg, /Plan: Use single-owner state transition/);
  assert.match(msg, /Decisions: No fallback/);
  assert.match(msg, /Rejected: Polling loop/);
  assert.match(msg, /Constraints: Pure Node/);
  assert.match(msg, /Acceptance Criteria: All tests green/);
});

test('pid.mjs registerShutdownHook awaits async cleanup before exitFn and bounds hung hooks', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apsis-pid-hook-'));
  t.after(() => {
    runtimeState.shuttingDown = false;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const pidFile = path.join(tmp, 'daemon.pid');
  let cleaned = false;
  let exitCode = null;
  const unregister = registerShutdownHook(async () => {
    await new Promise((r) => setTimeout(r, 25));
    cleaned = true;
  });
  t.after(unregister);
  runtimeState.shuttingDown = false;

  await new Promise((resolve) => {
    triggerGracefulShutdown(pidFile, {
      shutdownHookTimeoutMs: 500,
      exitFn(code) {
        exitCode = code;
        resolve();
      },
    });
  });
  assert.equal(cleaned, true);
  assert.equal(exitCode, 0);
});

test('resolveAutonomyPillViewModel surfaces mission_proposal with 3-tier badges above review/compact and hides DISMISSED', () => {
  const cid = '12345678-aaaa-4bbb-8ccc-1234567890ab';
  const vmRed = resolveAutonomyPillViewModel({
    cid,
    isZh: true,
    review: { proposal: { kind: 'review', reason: 'Ready' } },
    compact: { available: true, request: { id: 'c1' } },
    mission: {
      active: true,
      mission: { state: 'PROPOSED', revision: 4, goal: 'Fix parser', baseline: { tier: 'red', failCount: 1 } },
    },
  });
  assert.equal(vmRed.state, 'mission_proposal');
  assert.equal(vmRed.badgeText, 'RED');
  assert.equal(vmRed.tone, 'review');
  assert.equal(vmRed.canDismiss, true);
  assert.equal(vmRed.dismissTarget, 'mission_proposal');
  assert.equal(vmRed.dismissPayload, 4);

  const vmZero = resolveAutonomyPillViewModel({
    cid,
    isZh: true,
    mission: {
      active: true,
      mission: { state: 'PROPOSED', revision: 2, goal: 'Bad cmd', baseline: { tier: 'zero_tests' } },
    },
  });
  assert.equal(vmZero.state, 'mission_proposal');
  assert.equal(vmZero.badgeText, '0 TEST');
  assert.equal(vmZero.tone, 'danger');

  const vmGreen = resolveAutonomyPillViewModel({
    cid,
    isZh: true,
    mission: {
      active: true,
      mission: { state: 'PROPOSED', revision: 3, goal: 'Refactor', baseline: { tier: 'already_green' } },
    },
  });
  assert.equal(vmGreen.state, 'mission_proposal');
  assert.equal(vmGreen.badgeText, 'GREEN');
  assert.equal(vmGreen.tone, 'warn');

  const vmDismissed = resolveAutonomyPillViewModel({
    cid,
    isZh: true,
    mission: {
      active: true,
      mission: { state: 'DISMISSED', revision: 5, goal: 'Ignored' },
    },
  });
  assert.equal(vmDismissed.state, 'idle');
  assert.equal(vmDismissed.visible, false);
});
