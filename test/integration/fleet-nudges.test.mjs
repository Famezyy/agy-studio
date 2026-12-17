import { strictEqual as equal, deepStrictEqual as deepEqual, ok, match, doesNotMatch } from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { evaluateHookEvent, evaluateHookEventAsync } from '../../studio/plugin/maga-opus-gate/hooks/gate-check.mjs';
import {
  COOLDOWN_PLANNER_STEPS,
  MAX_EMITS_PER_EPOCH,
  clusterEditedPaths,
  evaluateFleetNudge,
} from '../../studio/plugin/maga-opus-gate/hooks/roles/fleet-nudges.mjs';
import { isNonDelegatableParentCmd } from '../../studio/plugin/maga-opus-gate/hooks/lib/git-landing.mjs';
import { syncOpusGatePlugin } from '../../core/daemon/services/opus-gate-service.mjs';

const mkConv = (extra = {}) => ({
  activeReviewWorker: '',
  lastVerdict: '',
  fleetNudge: {
    lastTurnKey: '', lastSeenTurnKey: '', lastPhaseKey: '', lastSeenPhaseKey: '',
    lastEmitStep: -1, lastCtxEpoch: '', epochKey: '', lastSeenEpochKey: '',
    turnEmits: 0, epochEmits: 0, totalEmits: 0, codexWriteTurnKey: '',
  },
  ...extra,
});

const planner = (step, tools, extra = {}) => ({
  step_index: step,
  type: 'PLANNER_RESPONSE',
  tool_calls: tools,
  ...extra,
});

const cmdResult = (step, code, body = '', type = 'GENERIC') => ({
  step_index: step,
  type,
  content: `Created At: 2026-12-15T12:00:00+08:00\nCompleted At: 2026-12-15T12:00:02+08:00\nCommand exited with code ${code}.\n\nCommand output:\n${body}`,
});

test('clusterEditedPaths splits >=4 files across >=2 clusters and rejects 3+1 or single-cluster edits', () => {
  const twoByTwo = clusterEditedPaths([
    'studio/plugin/maga-codex/a.mjs', 'studio/plugin/maga-codex/b.mjs',
    'studio/plugin/maga-anchors/c.mjs', 'studio/plugin/maga-anchors/d.mjs',
    'CHANGELOG.md',
  ]);
  equal(twoByTwo.total, 4);
  deepEqual(twoByTwo.clusters.map((c) => c.name), [
    'studio/plugin/maga-anchors',
    'studio/plugin/maga-codex',
  ]);

  // 3+1 split must not qualify as >=2 clusters of >=2 files each.
  const skew = clusterEditedPaths([
    'desktop/a.mjs', 'desktop/b.mjs', 'desktop/c.mjs',
    'studio/styles/one.css',
  ]);
  equal(skew.clusters.length, 1);

  // Single dense UI directory stays 1 cluster.
  const denseUi = clusterEditedPaths([
    'desktop/modules/settings/a.mjs', 'desktop/modules/settings/b.mjs', 'desktop/modules/settings/c.mjs',
    'desktop/modules/settings/d.mjs', 'desktop/modules/settings/e.mjs',
  ]);
  equal(denseUi.clusters.length, 1);
});

test('exploration supports 4/5, 4/8-calls, 3/8-files, 3/+40k-tokens, preserves streaks across read-only metadata tools, and ignores pre-break reads', () => {
  const cwd = '/repo';
  // 6 single-call read steps touching only 4 files (6 calls < 8, no token growth) -> must NOT fire.
  const narrow = [{ step_index: 1, type: 'USER_INPUT', content: 'inspect' }];
  for (let i = 0; i < 6; i += 1) {
    narrow.push(planner(i + 2, [{ name: 'read_file', args: { Path: `/repo/src/f${i % 4}.mjs` } }]));
  }
  equal(evaluateFleetNudge(mkConv(), narrow, { cwd }), null);

  // 3 single-call steps / 3 files -> below all thresholds -> must NOT fire.
  const smallThree = [
    { step_index: 1, type: 'USER_INPUT', content: 'inspect' },
    planner(2, [{ name: 'read_file', args: { Path: '/repo/src/f0.mjs' } }]),
    planner(3, [{ name: 'read_file', args: { Path: '/repo/src/f1.mjs' } }]),
    planner(4, [{ name: 'read_file', args: { Path: '/repo/src/f2.mjs' } }]),
  ];
  equal(evaluateFleetNudge(mkConv(), smallThree, { cwd }), null);

  // 2 batched steps / 10 files -> below 3-step fast-path -> must NOT fire.
  const twoTen = [
    { step_index: 1, type: 'USER_INPUT', content: 'survey' },
    planner(2, Array.from({ length: 5 }, (_, i) => ({ name: 'read_file', args: { Path: `/repo/a/f${i}.mjs` } }))),
    planner(3, Array.from({ length: 5 }, (_, i) => ({ name: 'read_file', args: { Path: `/repo/b/f${i}.mjs` } }))),
  ];
  equal(evaluateFleetNudge(mkConv(), twoTen, { cwd }), null);

  // 3 batched steps / 7 files -> below 8 files -> must NOT fire.
  const threeSeven = [
    { step_index: 1, type: 'USER_INPUT', content: 'survey' },
    planner(2, Array.from({ length: 3 }, (_, i) => ({ name: 'read_file', args: { Path: `/repo/a/f${i}.mjs` } }))),
    planner(3, Array.from({ length: 2 }, (_, i) => ({ name: 'read_file', args: { Path: `/repo/b/f${i}.mjs` } }))),
    planner(4, Array.from({ length: 2 }, (_, i) => ({ name: 'read_file', args: { Path: `/repo/c/f${i}.mjs` } }))),
  ];
  equal(evaluateFleetNudge(mkConv(), threeSeven, { cwd }), null);

  // 3 batched steps / 8 files -> fast-path fires!
  const threeEight = [
    ...threeSeven.slice(0, 3),
    planner(4, Array.from({ length: 3 }, (_, i) => ({ name: 'read_file', args: { Path: `/repo/c/f${i}.mjs` } }))),
  ];
  const fastRes = evaluateFleetNudge(mkConv(), threeEight, { cwd });
  ok(fastRes);
  equal(fastRes.kind, 'exploration');
  match(fastRes.injectSteps[0].systemMessage.systemMessage, /3 consecutive read\/command steps \(8 files, 8 read\/search calls\)/);

  // 3 steps reading chunks of ONE huge log file: +35k stays silent, +40k fires!
  const logBurnSmall = [
    { step_index: 1, type: 'USER_INPUT', content: 'audit big log' },
    planner(2, [{ name: 'read_file', args: { Path: '/repo/notes/big.md' } }], { input_tokens: 28_000 }),
    planner(3, [{ name: 'read_file', args: { Path: '/repo/notes/big.md' } }], { input_tokens: 45_000 }),
    planner(4, [{ name: 'read_file', args: { Path: '/repo/notes/big.md' } }], { input_tokens: 63_000 }),
  ];
  equal(evaluateFleetNudge(mkConv(), logBurnSmall, { cwd }), null);
  const logBurnLarge = [
    ...logBurnSmall.slice(0, 3),
    planner(4, [{ name: 'read_file', args: { Path: '/repo/notes/big.md' } }], { input_tokens: 68_000 }),
  ];
  const logRes = evaluateFleetNudge(mkConv(), logBurnLarge, { cwd });
  ok(logRes);
  equal(logRes.kind, 'exploration');
  match(logRes.injectSteps[0].systemMessage.systemMessage, /3 consecutive read\/command steps \(1 file, \+40k tokens\)/);

  // 4 command-heavy turns (8 delegatable run_command calls, 0 read_file) + list_plugin_accounts neutral tool -> fires!
  const cmdHeavy = [
    { step_index: 1, type: 'USER_INPUT', content: 'locate key and metrics' },
    planner(2, [{ name: 'run_command', args: { CommandLine: 'rg foo notes/' } }, { name: 'run_command', args: { CommandLine: 'ls logs/' } }]),
    planner(3, [{ name: 'run_command', args: { CommandLine: 'rg bar logs/' } }, { name: 'run_command', args: { CommandLine: 'git log -n 5' } }]),
    planner(4, [{ name: 'list_plugin_accounts', args: {} }, { name: 'run_command', args: { CommandLine: 'rg baz scripts/' } }, { name: 'run_command', args: { CommandLine: 'ls data/' } }]),
    planner(5, [{ name: 'run_command', args: { CommandLine: 'rg qux data/' } }, { name: 'run_command', args: { CommandLine: 'head -n 20 data/a.json' } }]),
  ];
  const cmdRes = evaluateFleetNudge(mkConv(), cmdHeavy, { cwd });
  ok(cmdRes);
  equal(cmdRes.kind, 'exploration');
  match(cmdRes.injectSteps[0].systemMessage.systemMessage, /4 consecutive read\/command steps \(8 read\/search calls\)/);

  // 4 steps / 5 files + neutral bookkeeping -> fires once; same phase dedupes.
  const broad = [
    { step_index: 1, type: 'USER_INPUT', content: 'investigate' },
    planner(2, [{ name: 'read_file', args: { Path: '/repo/src/f0.mjs' } }, { name: 'read_file', args: { Path: '/repo/src/f1.mjs' } }]),
    planner(3, [{ name: 'read_file', args: { Path: '/repo/src/f2.mjs' } }]),
    planner(4, [{ name: 'update_focus', args: { focus: 'reading' } }]),
    planner(5, [{ name: 'read_file', args: { Path: '/repo/src/f3.mjs' } }]),
    planner(6, [{ name: 'read_file', args: { Path: '/repo/src/f4.mjs' } }]),
  ];
  const conv = mkConv();
  const res = evaluateFleetNudge(conv, broad, { cwd });
  ok(res);
  equal(res.kind, 'exploration');
  match(res.injectSteps[0].systemMessage.systemMessage, /4 consecutive read\/command steps \(5 files\)/);
  equal(conv.fleetNudge.totalEmits, 1);
  equal(evaluateFleetNudge(conv, [...broad, planner(40, [{ name: 'read_file', args: { Path: '/repo/src/f9.mjs' } }])], { cwd }), null);

  // Reads BEFORE an edit break MUST NOT inflate the post-edit read streak (Astra regression).
  const separatedByEdit = [
    { step_index: 1, type: 'USER_INPUT', content: 'investigate' },
    planner(2, Array.from({ length: 8 }, (_, i) => ({ name: 'read_file', args: { Path: `/repo/old/f${i}.mjs` } })), { input_tokens: 20_000 }),
    planner(3, [{ name: 'edit_file', args: { Path: '/repo/old/f0.mjs' } }, { name: 'read_file', args: { Path: '/repo/old/f9.mjs' } }], { input_tokens: 75_000 }),
    planner(4, [{ name: 'read_file', args: { Path: '/repo/new/a.mjs' } }], { input_tokens: 78_000 }),
    planner(5, [{ name: 'read_file', args: { Path: '/repo/new/b.mjs' } }], { input_tokens: 80_000 }),
    planner(6, [{ name: 'read_file', args: { Path: '/repo/new/c.mjs' } }], { input_tokens: 82_000 }),
  ];
  equal(evaluateFleetNudge(mkConv(), separatedByEdit, { cwd }), null);
});

test('phase re-arms after completed scout receipt (with active-child & 3-turn grace) and fires parallel-workers at >=4 files', () => {
  const cwd = '/workspace/project';
  const conv = mkConv();
  // Phase 1 (u:1): fast-path exploration fires at step 4 (3 steps / 10 files).
  const rows = [
    { step_index: 1, type: 'USER_INPUT', content: 'prepare release' },
    planner(2, Array.from({ length: 4 }, (_, i) => ({ name: 'read_file', args: { Path: `${cwd}/a/f${i}.mjs` } }))),
    planner(3, Array.from({ length: 3 }, (_, i) => ({ name: 'read_file', args: { Path: `${cwd}/b/f${i}.mjs` } }))),
    planner(4, Array.from({ length: 3 }, (_, i) => ({ name: 'read_file', args: { Path: `${cwd}/c/f${i}.mjs` } }))),
  ];
  const r1 = evaluateFleetNudge(conv, rows, { cwd });
  ok(r1);
  equal(r1.kind, 'exploration');
  equal(conv.fleetNudge.lastPhaseKey, 'u:1');

  // Spawn scout: while child is active (no receipt yet), even 4 multi-cluster edits stay suppressed.
  rows.push(planner(5, [{ name: 'invoke_subagent', args: { TypeName: 'scout', Role: 'Auditor' } }]));
  const wtPaths = [
    '/workspace/project-wt/feat-a/studio/plugin/maga-codex/a.mjs',
    '/workspace/project-wt/feat-a/studio/plugin/maga-codex/b.mjs',
    '/workspace/project-wt/feat-a/studio/plugin/maga-anchors/c.mjs',
    '/workspace/project-wt/feat-a/studio/plugin/maga-anchors/d.mjs',
  ];
  const whileActive = [
    ...rows,
    ...wtPaths.map((p, i) => planner(6 + i, [{ name: 'edit_file', args: { Path: p } }])),
  ];
  equal(evaluateFleetNudge(conv, whileActive, { cwd }), null);

  // Scout finishes -> new phase r:10 starts. First 3 planner turns stay in receipt grace.
  rows.push({ step_index: 10, type: 'SYSTEM_MESSAGE', content: '[Message] sender=4cabc3e0-233d-466f-8ba3-a6b815e263a8 priority=HIGH content=done' });
  rows.push(planner(11, [{ name: 'read_file', args: { Path: `${cwd}/x1.mjs` } }]));
  rows.push(planner(12, [{ name: 'read_file', args: { Path: `${cwd}/x2.mjs` } }]));
  rows.push(planner(13, [{ name: 'edit_file', args: { Path: wtPaths[0] } }, { name: 'edit_file', args: { Path: wtPaths[1] } }, { name: 'edit_file', args: { Path: wtPaths[2] } }, { name: 'edit_file', args: { Path: wtPaths[3] } }]));
  equal(evaluateFleetNudge(conv, rows, { cwd }), null);

  // 4th planner turn after receipt (and >=5th planner turn since step 4: steps 5,11,12,13,14): re-armed parallel-workers fires!
  rows.push(planner(14, [{ name: 'read_file', args: { Path: `${cwd}/x3.mjs` } }]));
  const r2 = evaluateFleetNudge(conv, rows, { cwd });
  ok(r2);
  equal(r2.kind, 'parallel-workers');
  match(r2.injectSteps[0].systemMessage.systemMessage, /studio\/plugin\/maga-anchors \(2\)/);
  match(r2.injectSteps[0].systemMessage.systemMessage, /studio\/plugin\/maga-codex \(2\)/);
  equal(conv.fleetNudge.lastPhaseKey, 'r:10');
  equal(conv.fleetNudge.turnEmits, 2);
});

test('Codex single-writer fence persists across mid-turn CHECKPOINT and 512 KiB tail truncation', () => {
  const cwd = '/workspace/project';
  const paths = [
    '/workspace/project-wt/feat-a/studio/plugin/maga-codex/a.mjs',
    '/workspace/project-wt/feat-a/studio/plugin/maga-codex/b.mjs',
    '/workspace/project-wt/feat-a/studio/plugin/maga-anchors/c.mjs',
    '/workspace/project-wt/feat-a/studio/plugin/maga-anchors/d.mjs',
  ];
  const convCp = mkConv();
  const afterCodexCheckpoint = [
    { step_index: 1, type: 'USER_INPUT', content: 'implement wave' },
    planner(2, [{ name: 'mcp_maga-codex_maga-codex_codex_exec', args: { cwd } }]),
    { step_index: 3, type: 'CHECKPOINT', content: '# Resuming from a compaction' },
    ...paths.map((p, idx) => planner(idx + 10, [{ name: 'edit_file', args: { Path: p } }])),
  ];
  equal(evaluateFleetNudge(convCp, afterCodexCheckpoint, { cwd }), null);
  equal(convCp.fleetNudge.codexWriteTurnKey, 'u:1');

  // Truncated tail drops USER_INPUT and codex_exec; persisted fence still blocks worker nudges until newer USER_INPUT.
  const convTrunc = mkConv();
  let changed = false;
  evaluateFleetNudge(
    convTrunc,
    [{ step_index: 10, type: 'USER_INPUT', content: 'work' }, planner(11, [{ name: 'mcp_maga-codex_maga-codex_codex_exec', args: { cwd } }])],
    { cwd, onStateChange: () => { changed = true; } }
  );
  equal(changed, true);
  equal(convTrunc.fleetNudge.codexWriteTurnKey, 'u:10');
  const truncatedTail = paths.map((p, idx) => planner(idx + 55, [{ name: 'edit_file', args: { Path: p } }]));
  equal(evaluateFleetNudge(convTrunc, truncatedTail, { cwd }), null);

  const nextTurn = [
    { step_index: 90, type: 'USER_INPUT', content: 'new unrelated task' },
    ...paths.map((p, idx) => planner(idx + 91, [{ name: 'edit_file', args: { Path: p } }])),
  ];
  const afterNewUser = evaluateFleetNudge(convTrunc, nextTurn, { cwd });
  ok(afterNewUser);
  equal(afterNewUser.kind, 'parallel-workers');
  equal(convTrunc.fleetNudge.codexWriteTurnKey, '');
});

test('fix-loop fires on 2nd failed command/CI run after edits, ignores background task sender false-receipts and read_file text', () => {
  const cwd = '/repo';
  // Background shell task `sender=<uuid>/task-176` must NOT be treated as a child receipt!
  const bgTaskMsg = (step, code) => ({
    step_index: step,
    type: 'SYSTEM_MESSAGE',
    content: `[Message] sender=fcd3746b-4e09-4de3-94d2-9aafd131123a/task-${step} priority=HIGH content=Task finished with result:\nDuration: 2m\nCommand exited with code ${code}.\n\nCommand output:\nnot ok 1`,
  });

  // Round 1 CI failure + 1 edit + local green pass -> NOT a fix loop yet.
  const round1 = [
    { step_index: 1, type: 'USER_INPUT', content: 'push and tag' },
    planner(2, [{ name: 'run_command', args: { CommandLine: 'cd /repo && \\\ngit push origin main && \\\nnpm run smoke:live' } }]),
    planner(3, [{ name: 'run_command', args: { CommandLine: 'gh run watch 100 -R o/r --exit-status' } }]),
    bgTaskMsg(4, 1),
    planner(5, [{ name: 'run_command', args: { CommandLine: 'gh run view 100 --log-failed' } }]),
    cmdResult(6, 0, 'not ok 1 - devNull'),
    planner(7, [{ name: 'edit_file', args: { Path: '/repo/test/helpers/git.mjs' } }]),
    planner(8, [{ name: 'run_command', args: { CommandLine: 'npm test' } }]),
    cmdResult(9, 0, 'ok 1092'),
  ];
  equal(evaluateFleetNudge(mkConv(), round1, { cwd }), null);

  // Round 2 CI failure arrives (2nd failed run in same phase after edits!) -> fix-loop fires immediately!
  const round2 = [
    ...round1,
    planner(10, [{ name: 'run_command', args: { CommandLine: 'gh run watch 101 -R o/r --exit-status' } }]),
    bgTaskMsg(11, 1),
    planner(12, [{ name: 'run_command', args: { CommandLine: 'gh run view 101 --log-failed' } }]),
  ];
  const res = evaluateFleetNudge(mkConv(), round2, { cwd });
  ok(res);
  equal(res.kind, 'fix-loop');
  match(res.injectSteps[0].systemMessage.systemMessage, /2 failed command\/CI runs after inline edits/);
  match(res.injectSteps[0].systemMessage.systemMessage, /`runner`/);

  // Reading a test file that literally mentions "Command exited with code 1" must NOT trigger fix-loop.
  const readTestFile = [
    { step_index: 1, type: 'USER_INPUT', content: 'check' },
    planner(2, [{ name: 'edit_file', args: { Path: '/repo/a.mjs' } }]),
    { step_index: 3, type: 'GENERIC', content: 'Showing lines 1-50 of 50\n1: Command exited with code 1\n2: Command exited with code 1' },
    planner(4, [{ name: 'read_file', args: { Path: '/repo/b.mjs' } }]),
    { step_index: 5, type: 'GENERIC', content: 'Showing lines 1-20 of 20\nCommand exited with code 1' },
    planner(6, [{ name: 'read_file', args: { Path: '/repo/c.mjs' } }]),
  ];
  equal(evaluateFleetNudge(mkConv(), readTestFile, { cwd }), null);

  // Two non-zero searches BEFORE the first edit (no failed run after edit) must NOT trigger fix-loop or consume the phase nudge.
  const twoFailsBeforeFirstEdit = [
    { step_index: 1, type: 'USER_INPUT', content: 'search and fix' },
    planner(2, [{ name: 'run_command', args: { CommandLine: 'rg nonexistent src/' } }]),
    cmdResult(3, 1, ''),
    planner(4, [{ name: 'run_command', args: { CommandLine: 'rg also_missing src/' } }]),
    cmdResult(5, 1, ''),
    planner(6, [{ name: 'edit_file', args: { Path: '/repo/src/a.mjs' } }]),
  ];
  const preEditConv = mkConv();
  equal(evaluateFleetNudge(preEditConv, twoFailsBeforeFirstEdit, { cwd }), null);
  equal(preEditConv.fleetNudge.totalEmits, 0);
});

test('context-offload bounds to current phase, excludes landing/watch/launchctl/smoke:live ops, and respects 5-planner cooldown', () => {
  const cwd = '/repo';
  // Verify non-delegatable parent command classifier directly.
  equal(isNonDelegatableParentCmd('cd /repo && \\\ngit push origin main && \\\nnpm run smoke:live', cwd, 'darwin'), true);
  equal(isNonDelegatableParentCmd('gh run watch 49467 -R o/r --exit-status && \\\ngh run watch 49468', cwd, 'darwin'), true);
  equal(isNonDelegatableParentCmd('launchctl kickstart -k gui/501/com.example.daemon', cwd, 'darwin'), true);
  equal(isNonDelegatableParentCmd('gh run view 49467 -R o/r --log-failed | grep err', cwd, 'darwin'), false);

  // Turn 2 with 3 non-delegatable ops + 4 real diag turns at 281k must NOT misfire (4/7 < 7).
  const turn2NoMisfire = [
    { step_index: 1, type: 'USER_INPUT', content: 'turn 1' },
    ...Array.from({ length: 8 }, (_, i) => planner(2 + i, [{ name: 'read_file', args: { Path: `/repo/t1_${i % 2}.mjs` } }], { input_tokens: 220_000 })),
    { step_index: 20, type: 'USER_INPUT', content: 'push and tag' },
    planner(21, [{ name: 'run_command', args: { CommandLine: 'cd /repo && \\\ngit merge --no-ff feat/a && \\\nnpm run deploy' } }], { input_tokens: 260_000 }),
    planner(22, [{ name: 'run_command', args: { CommandLine: 'cd /repo && \\\ngit push origin main && \\\nnpm run smoke:live' } }], { input_tokens: 265_000 }),
    planner(23, [{ name: 'run_command', args: { CommandLine: 'gh run watch 100 -R o/r --exit-status' } }], { input_tokens: 270_000 }),
    planner(24, [{ name: 'run_command', args: { CommandLine: 'gh run view 100 --log-failed' } }], { input_tokens: 275_000 }),
    planner(25, [{ name: 'read_file', args: { Path: '/repo/a.mjs' } }], { input_tokens: 278_000 }),
    planner(26, [{ name: 'run_command', args: { CommandLine: 'gh run view 100 --log-failed | grep x' } }], { input_tokens: 280_000 }),
    planner(27, [{ name: 'read_file', args: { Path: '/repo/b.mjs' } }], { input_tokens: 281_000 }),
  ];
  equal(evaluateFleetNudge(mkConv(), turn2NoMisfire, { cwd }), null);

  // 7 delegatable inline turns in the current phase at 210k -> context-offload fires, then 5 actual planner responses enforce cooldown!
  const mkHeavyRows = (startStep, count = 7) =>
    Array.from({ length: count }, (_, i) =>
      planner(startStep + i * 5, [{ name: 'read_file', args: { Path: `/repo/a${i % 3}.mjs` } }], {
        input_tokens: 15_000,
        cache_read_tokens: 195_000,
      })
    );
  const conv = mkConv();
  const r1 = evaluateFleetNudge(conv, [{ step_index: 1, type: 'USER_INPUT', content: 'go' }, ...mkHeavyRows(10, 7)], { cwd });
  ok(r1);
  equal(r1.kind, 'context-offload');
  equal(conv.fleetNudge.lastEmitStep, 40);

  // Even if raw step_index jumps by +50 (steps 91..94), only 4 actual planner turns (<5) -> MUST stay suppressed!
  const fourPlannersBigStepGap = [
    { step_index: 90, type: 'USER_INPUT', content: 'next' },
    planner(91, Array.from({ length: 4 }, (_, i) => ({ name: 'read_file', args: { Path: `/repo/p/f${i}.mjs` } }))),
    planner(92, Array.from({ length: 4 }, (_, i) => ({ name: 'read_file', args: { Path: `/repo/q/f${i}.mjs` } }))),
    planner(93, Array.from({ length: 4 }, (_, i) => ({ name: 'read_file', args: { Path: `/repo/r/f${i}.mjs` } }))),
    planner(94, [{ name: 'read_file', args: { Path: '/repo/s/f0.mjs' } }]),
  ];
  equal(evaluateFleetNudge(conv, fourPlannersBigStepGap, { cwd }), null);

  // 5th actual planner turn after lastEmitStep -> cooldown cleared -> exploration fires!
  const fivePlanners = [
    ...fourPlannersBigStepGap,
    planner(95, [{ name: 'read_file', args: { Path: '/repo/s/f1.mjs' } }]),
  ];
  const r2 = evaluateFleetNudge(conv, fivePlanners, { cwd });
  ok(r2);
  equal(r2.kind, 'exploration');
  equal(COOLDOWN_PLANNER_STEPS, 5);
});

test('rolling 512 KiB tails & real disk reload preserve phase/turn/epoch state and legacy lastTurnKey compat', async () => {
  const cwd = '/repo';
  // Legacy state (lastTurnKey without lastPhaseKey/turnEmits) must conservatively stay suppressed on truncated tail.
  const legacyConv = mkConv({
    fleetNudge: {
      lastTurnKey: 'u:10',
      lastSeenTurnKey: 'u:10',
      lastPhaseKey: '',
      lastSeenPhaseKey: '',
      lastEmitStep: 15,
      lastCtxEpoch: 'cp:5',
      epochKey: 'cp:5',
      lastSeenEpochKey: 'cp:5',
      turnEmits: 0,
      epochEmits: MAX_EMITS_PER_EPOCH,
      totalEmits: MAX_EMITS_PER_EPOCH,
      codexWriteTurnKey: '',
    },
  });
  const truncatedTail = Array.from({ length: 8 }, (_, i) =>
    planner(50 + i, [{ name: 'read_file', args: { Path: `/repo/src/f${i % 6}.mjs` } }])
  );
  equal(evaluateFleetNudge(legacyConv, truncatedTail, { cwd }), null);
  equal(legacyConv.fleetNudge.epochKey, 'cp:5');
  equal(legacyConv.fleetNudge.lastPhaseKey, 'u:10');
  equal(legacyConv.fleetNudge.turnEmits, 1);

  // Newer CHECKPOINT resets epochEmits and re-arms.
  const newerCp = [
    { step_index: 90, type: 'CHECKPOINT', content: '# Resuming from a compaction' },
    { step_index: 91, type: 'USER_INPUT', content: 'fresh epoch' },
    ...Array.from({ length: 6 }, (_, i) => planner(92 + i, [{ name: 'read_file', args: { Path: `/repo/src/h${i}.mjs` } }])),
  ];
  const res = evaluateFleetNudge(legacyConv, newerCp, { cwd });
  ok(res);
  equal(res.kind, 'exploration');
  equal(legacyConv.fleetNudge.epochKey, 'cp:90');
  equal(legacyConv.fleetNudge.epochEmits, 1);
  equal(legacyConv.fleetNudge.turnEmits, 1);

  // Full hook disk-reload persistence check via evaluateHookEventAsync / evaluateHookEvent.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-nudges-'));
  try {
    const stateDir = path.join(tmp, 'state');
    const pluginDataDir = path.join(tmp, 'plugin-data');
    const proposalsDir = path.join(tmp, 'proposals');
    const pluginsDir = path.join(tmp, 'plugins');
    const prefsFile = path.join(tmp, 'studio-prefs.json');
    const quotaFile = path.join(tmp, 'quota.json');
    const transcriptPath = path.join(tmp, 'transcript.jsonl');
    fs.writeFileSync(prefsFile, JSON.stringify({ opusGateMode: 'semi', fleetDelegationEnabled: true }), 'utf8');

    const rows = [{ step_index: 1, type: 'USER_INPUT', content: 'explore repo' }];
    for (let i = 0; i < 6; i += 1) {
      rows.push(planner(i + 2, [{ name: 'read_file', args: { Path: `/repo/pkg/f${i}.mjs` } }]));
    }
    fs.writeFileSync(transcriptPath, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');

    const opts = { stateDir, pluginDataDir, proposalsDir, prefsFile, quotaStateFile: quotaFile, fleetEnabled: true };
    const out = await evaluateHookEventAsync(
      { hookEventName: 'PreInvocation', conversationId: 'conv_fleet_nudge_1', cwd: '/repo', transcriptPath },
      opts
    );
    ok(Array.isArray(out.injectSteps) && out.injectSteps.length === 1);
    match(out.injectSteps[0].systemMessage.systemMessage, /\[MAGA Fleet · Exploration\]/);

    // Reload from disk in same phase -> persisted lastPhaseKey dedupes.
    const out2 = evaluateHookEvent(
      { hookEventName: 'PreInvocation', conversationId: 'conv_fleet_nudge_1', cwd: '/repo', transcriptPath },
      opts
    );
    deepEqual(out2, {});

    // Append scout spawn + receipt + 5 planner turns with 4 multi-cluster edits -> reloads state from disk and fires parallel-workers!
    rows.push(planner(10, [{ name: 'invoke_subagent', args: { TypeName: 'scout', Role: 'Scout' } }]));
    rows.push({ step_index: 11, type: 'SYSTEM_MESSAGE', content: '[Message] sender=aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee priority=HIGH content=ok' });
    rows.push(planner(12, [{ name: 'read_file', args: { Path: '/repo/a/x.mjs' } }]));
    rows.push(planner(13, [{ name: 'read_file', args: { Path: '/repo/a/y.mjs' } }]));
    rows.push(planner(14, [
      { name: 'edit_file', args: { Path: '/repo/core/a.mjs' } },
      { name: 'edit_file', args: { Path: '/repo/core/b.mjs' } },
      { name: 'edit_file', args: { Path: '/repo/desktop/c.mjs' } },
      { name: 'edit_file', args: { Path: '/repo/desktop/d.mjs' } },
    ]));
    rows.push(planner(15, [{ name: 'read_file', args: { Path: '/repo/a/z.mjs' } }]));
    fs.writeFileSync(transcriptPath, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
    const out3 = evaluateHookEvent(
      { hookEventName: 'PreInvocation', conversationId: 'conv_fleet_nudge_1', cwd: '/repo', transcriptPath },
      opts
    );
    ok(Array.isArray(out3.injectSteps) && out3.injectSteps.length === 1);
    match(out3.injectSteps[0].systemMessage.systemMessage, /\[MAGA Fleet · Parallel Workers\]/);

    // Disabled fleet preference suppresses completely.
    fs.writeFileSync(prefsFile, JSON.stringify({ opusGateMode: 'semi', fleetDelegationEnabled: false }), 'utf8');
    const outDisabled = evaluateHookEvent(
      { hookEventName: 'PreInvocation', conversationId: 'conv_fleet_nudge_2', cwd: '/repo', transcriptPath },
      { ...opts, fleetEnabled: undefined, pluginsDir }
    );
    deepEqual(outDisabled, {});

    // Installer syncs hooks/roles/fleet-nudges.mjs into managed plugin directory.
    const synced = syncOpusGatePlugin({}, { pluginsDir });
    ok(synced.files.includes('hooks/roles/fleet-nudges.mjs'));
    ok(fs.existsSync(path.join(pluginsDir, 'maga-opus-gate', 'hooks', 'roles', 'fleet-nudges.mjs')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
