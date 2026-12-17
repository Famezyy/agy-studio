import { strictEqual as equal, deepStrictEqual as deepEqual, ok, match } from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { evaluateHookEvent, evaluateHookEventAsync } from '../../studio/plugin/maga-opus-gate/hooks/gate-check.mjs';
import {
  COOLDOWN_PLANNER_STEPS,
  MAX_EMITS_PER_EPOCH,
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

test('multi-cluster edits and repeated command failures stay silent', () => {
  const rows = ['core/a', 'core/b', 'ui/c', 'ui/d'].map((Path, i) => planner(i, [{ name: 'edit_file', args: { Path } }]));
  equal(evaluateFleetNudge(mkConv(), rows), null);
  for (let i = 4; i < 10; i += 2) {
    rows.push(planner(i, [{ name: 'run_command', args: { CommandLine: 'npm test' } }]));
    rows.push({ step_index: i + 1, type: 'GENERIC', content: 'Command exited with code 1.' });
    equal(evaluateFleetNudge(mkConv(), rows), null);
  }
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
  match(fastRes.injectSteps[0].systemMessage.systemMessage, /2–6 parallel `flash` `scout` slices/);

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

const readFile = (Path) => ({ name: 'read_file', args: { Path } });
const dumpRead = (id) => readFile(`/external/.system_generated/steps/${id}/output.txt`);
const userStart = { type: 'USER_INPUT', step_index: 0 };

test('same-phase exploration escalates once at 200k after cooldown and suppresses ordinary repeats', () => {
  const conv = mkConv();
  const rows = [userStart];
  const addRead = (tokens) => rows.push(planner(rows.length, [readFile(`src/${rows.length}.mjs`)], { input_tokens: tokens }));
  for (let i = 0; i < 5; i++) addRead(100_000);
  equal(evaluateFleetNudge(conv, rows)?.kind, 'exploration');
  equal(conv.fleetNudge.lastPhaseKey, 'u:0');
  equal(conv.fleetNudge.lastEscalationPhaseKey, '');
  for (let i = 1; i < COOLDOWN_PLANNER_STEPS; i++) addRead(200_000);
  equal(evaluateFleetNudge(conv, rows), null);
  addRead(199_999);
  equal(evaluateFleetNudge(conv, rows), null);
  addRead(200_000);
  const result = evaluateFleetNudge(conv, rows);
  equal(result?.kind, 'context-offload');
  match(result.injectSteps[0].systemMessage.systemMessage, /2–6 parallel `flash` `scout` slices/);
  equal(conv.fleetNudge.lastEscalationPhaseKey, 'u:0');
  equal(conv.fleetNudge.lastCtxEpoch, 'start');
  for (let i = 0; i < COOLDOWN_PLANNER_STEPS; i++) {
    rows.push(planner(rows.length, [dumpRead(i)], { input_tokens: 210_000 }));
    equal(evaluateFleetNudge(conv, rows), null);
  }
  equal(conv.fleetNudge.totalEmits, 2);
});

test('output-offload counts repeated or distinct generated reads below 200k and blocks further escalation', () => {
  const conv = mkConv();
  const rows = [userStart, planner(1, [dumpRead(1)])];
  equal(evaluateFleetNudge(conv, rows, { cwd: '/repo' }), null);
  rows.push(planner(2, [dumpRead(1)]));
  const result = evaluateFleetNudge(conv, rows, { cwd: '/repo' });
  equal(result?.kind, 'output-offload');
  match(result.injectSteps[0].systemMessage.systemMessage, /Output Dump\] 2 inline reads.*2–6 parallel `flash` `scout` slices/);
  equal(conv.fleetNudge.lastEscalationPhaseKey, 'u:0');
  equal(conv.fleetNudge.lastCtxEpoch, '');
  for (let i = 3; i <= 7; i++) rows.push(planner(i, [dumpRead(i)], { input_tokens: 200_000 }));
  equal(evaluateFleetNudge(conv, rows), null);
  equal(conv.fleetNudge.turnEmits, 1);
  // With no prior nudge all three triggers qualify, and context wins.
  equal(evaluateFleetNudge(mkConv(), rows)?.kind, 'context-offload');

  const pair = [
    { name: 'view_file', args: { TargetFile: JSON.stringify('C:\\temp\\.system_generated\\steps\\a\\OUTPUT.TXT') } },
    { name: 'read_file', args: { AbsolutePath: '.system_generated/steps/b/output.txt' } },
  ];
  equal(evaluateFleetNudge(mkConv(), [userStart, planner(1, pair)])?.kind, 'output-offload');
});

test('output-offload excludes lookalikes, broken streaks and receipt grace reads', () => {
  const first = planner(1, [dumpRead(1)]);
  const unrelated = planner(2, [
    readFile('src/output.txt'), readFile('.system_generated/steps/a/output.txt.bak'),
    { ...dumpRead(2), name: 'grep_search' },
  ]);
  equal(evaluateFleetNudge(mkConv(), [userStart, first, unrelated]), null);
  for (const name of ['edit_file', 'enter_plan_mode', 'exit_plan_mode']) {
    const boundary = planner(2, [{ name, args: { Path: 'src/a.mjs' } }]);
    equal(evaluateFleetNudge(mkConv(), [userStart, first, boundary, planner(3, [dumpRead(2)])]), null);
  }
  const receipt = { type: 'SYSTEM_MESSAGE', step_index: 2, content: '[Message] sender=aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee done' };
  const rows = [userStart, first, receipt, ...[3, 4, 5, 6].map(i => planner(i, [dumpRead(i)]))];
  equal(evaluateFleetNudge(mkConv(), rows), null);
  rows.push(planner(7, [dumpRead(7)]));
  equal(evaluateFleetNudge(mkConv(), rows)?.kind, 'output-offload');
});

test('same-phase output-offload requires two new reads after exploration with or without step indices', () => {
  for (const indexed of [true, false]) {
    const conv = mkConv();
    const rows = [userStart];
    const add = (tool) => {
      rows.push({ type: 'GENERIC' });
      rows.push(planner(indexed ? rows.length : undefined, [tool]));
    };
    for (let i = 0; i < 4; i++) add(readFile(`src/${i}.mjs`));
    add(dumpRead('old'));
    equal(evaluateFleetNudge(conv, rows)?.kind, 'exploration');
    equal(conv.fleetNudge.lastEmitStep, indexed ? 10 : 4);
    for (let i = 1; i < COOLDOWN_PLANNER_STEPS; i++) add(readFile('src/a.mjs'));
    add(dumpRead('new'));
    equal(evaluateFleetNudge(conv, rows), null);
    add({ name: 'view_file', args: { path: '.system_generated/steps/next/output.txt' } });
    const result = evaluateFleetNudge(conv, rows);
    equal(result?.kind, 'output-offload');
    match(result.injectSteps[0].systemMessage.systemMessage, /2 inline reads/);
    equal(conv.fleetNudge.lastEscalationPhaseKey, 'u:0');
    for (let i = 0; i < COOLDOWN_PLANNER_STEPS; i++) add(dumpRead(i));
    equal(evaluateFleetNudge(conv, rows), null);
    equal(conv.fleetNudge.epochEmits, 2);
  }
});

test('scout receipt excludes three full grace turns from exploration but keeps them for context-offload', () => {
  const conv = mkConv();
  const spawn = planner(1, [{ name: 'invoke_subagent', args: { TypeName: 'scout' } }]);
  const receipt = { step_index: 2, type: 'SYSTEM_MESSAGE', content: '[Message] sender=aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee done' };
  const probes = Array.from({ length: 8 }, (_, i) => planner(i + 4,
    [{ name: 'read_file', args: { Path: `src/f${i}.mjs` } }],
    { input_tokens: i === 0 ? 10000 : 51000 }));
  equal(evaluateFleetNudge(conv, [spawn, ...probes]), null);
  const after = n => [spawn, receipt, ...probes.slice(0, n)];
  for (const n of [3, 4, 5, 6, 7]) equal(evaluateFleetNudge(conv, after(n)), null);
  equal(evaluateFleetNudge(conv, after(8))?.kind, 'exploration');
  const heavy = after(7);
  heavy[heavy.length - 1] = { ...heavy.at(-1), input_tokens: 210000 };
  equal(evaluateFleetNudge(mkConv(), heavy)?.kind, 'context-offload');
  for (const type of ['USER_INPUT', 'CHECKPOINT']) {
    const fresh = [receipt, { type, step_index: 3 }, ...probes.slice(0, 3)];
    equal(evaluateFleetNudge(mkConv(), fresh)?.kind, 'exploration');
  }
});

test('Codex single-writer advice persists across CHECKPOINT and truncated tails until new user input', () => {
  const conv = mkConv();
  let changed = false;
  const start = [
    { step_index: 1, type: 'USER_INPUT' },
    planner(2, [{ name: 'mcp_maga-codex_maga-codex_codex_exec' }]),
    { step_index: 3, type: 'CHECKPOINT' },
  ];
  equal(evaluateFleetNudge(conv, start, { onStateChange: () => { changed = true; } }), null);
  equal(changed, true);
  equal(conv.fleetNudge.codexWriteTurnKey, 'u:1');
  const tail = Array.from({ length: 7 }, (_, i) =>
    planner(55 + i, [{ name: 'edit_file', args: { Path: 'src/a.mjs' } }], { input_tokens: 210000 }));
  const result = evaluateFleetNudge(conv, tail);
  equal(result.kind, 'context-offload');
  match(result.injectSteps[0].systemMessage.systemMessage, /Keep Codex as single writer\./);
  equal(conv.fleetNudge.codexWriteTurnKey, 'u:1');
  evaluateFleetNudge(conv, [{ step_index: 90, type: 'USER_INPUT' }, planner(91, [])]);
  equal(conv.fleetNudge.codexWriteTurnKey, '');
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
    const event = { hookEventName: 'PreInvocation', conversationId: 'conv_fleet_nudge_1', cwd: '/repo', transcriptPath };
    const out = await evaluateHookEventAsync(event, opts);
    ok(Array.isArray(out.injectSteps) && out.injectSteps.length === 1);
    match(out.injectSteps[0].systemMessage.systemMessage, /\[MAGA Fleet · Exploration\]/);

    deepEqual(evaluateHookEvent(event, opts), {});

    // Reload after a full cooldown with fresh dumps and unused turn/epoch budget.
    const appendDumps = (start) => {
      for (let i = start; i < start + COOLDOWN_PLANNER_STEPS; i++) rows.push(planner(i, [dumpRead(i)]));
      fs.writeFileSync(transcriptPath, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
    };
    appendDumps(8);
    const escalation = evaluateHookEvent(event, opts);
    match(escalation.injectSteps[0].systemMessage.systemMessage, /\[MAGA Fleet · Output Dump\]/);
    const saved = JSON.parse(fs.readFileSync(path.join(pluginDataDir, `${event.conversationId}.json`), 'utf8'));
    equal(saved.fleetNudge.lastEscalationPhaseKey, 'u:1');
    equal(saved.fleetNudge.turnEmits, 2);
    appendDumps(13);
    deepEqual(await evaluateHookEventAsync(event, opts), {});

    // A fresh phase can emit again after grace and five distinct reads.
    rows.push(planner(20, [{ name: 'invoke_subagent', args: { TypeName: 'scout' } }]));
    rows.push({ step_index: 21, type: 'SYSTEM_MESSAGE', content: '[Message] sender=aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee done' });
    for (let i = 0; i < 8; i++) {
      rows.push(planner(22 + i, [{ name: 'read_file', args: { Path: `/repo/a/${i}.mjs` } }]));
    }
    fs.writeFileSync(transcriptPath, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
    const out3 = evaluateHookEvent(event, opts);
    ok(Array.isArray(out3.injectSteps) && out3.injectSteps.length === 1);
    match(out3.injectSteps[0].systemMessage.systemMessage, /\[MAGA Fleet · Exploration\]/);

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
