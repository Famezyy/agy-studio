import { strictEqual as equal, deepStrictEqual as deepEqual, ok, match, doesNotMatch } from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { evaluateHookEvent, evaluateHookEventAsync } from '../../studio/plugin/maga-opus-gate/hooks/gate-check.mjs';
import {
  COOLDOWN_PLANNER_STEPS,
  clusterEditedPaths,
  evaluateFleetNudge,
} from '../../studio/plugin/maga-opus-gate/hooks/roles/fleet-nudges.mjs';
import { syncOpusGatePlugin } from '../../core/daemon/services/opus-gate-service.mjs';

const mkConv = (extra = {}) => ({
  activeReviewWorker: '',
  lastVerdict: '',
  fleetNudge: {
    lastTurnKey: '', lastSeenTurnKey: '', lastEmitStep: -1, lastCtxEpoch: '',
    epochKey: '', lastSeenEpochKey: '', epochEmits: 0, totalEmits: 0, codexWriteTurnKey: '',
  },
  ...extra,
});

const planner = (step, tools, extra = {}) => ({
  step_index: step,
  type: 'PLANNER_RESPONSE',
  tool_calls: tools,
  ...extra,
});

test('clusterEditedPaths splits sibling plugins cleanly and stays silent on single-cluster or 5+1 edits', () => {
  const plugins = clusterEditedPaths([
    'studio/plugin/maga-codex/a.mjs', 'studio/plugin/maga-codex/b.mjs', 'studio/plugin/maga-codex/c.mjs',
    'studio/plugin/maga-anchors/d.mjs', 'studio/plugin/maga-anchors/e.mjs',
    'studio/plugin/maga-auto-compact/f.mjs', 'studio/plugin/maga-auto-compact/g.mjs',
    'CHANGELOG.md',
  ]);
  equal(plugins.total, 7);
  deepEqual(plugins.clusters.map((c) => c.name), [
    'studio/plugin/maga-codex',
    'studio/plugin/maga-anchors',
    'studio/plugin/maga-auto-compact',
  ]);

  // 5+1 split must not qualify as >=2 clusters of >=2 files each.
  const skew = clusterEditedPaths([
    'desktop/a.mjs', 'desktop/b.mjs', 'desktop/c.mjs', 'desktop/d.mjs', 'desktop/e.mjs',
    'studio/styles/one.css',
  ]);
  equal(skew.clusters.length, 1);

  // Single dense UI directory stays 1 cluster.
  const denseUi = clusterEditedPaths([
    'desktop/modules/settings/a.mjs', 'desktop/modules/settings/b.mjs', 'desktop/modules/settings/c.mjs',
    'desktop/modules/settings/d.mjs', 'desktop/modules/settings/e.mjs', 'desktop/modules/settings/f.mjs',
  ]);
  equal(denseUi.clusters.length, 1);
});

test('exploration lever requires >=10 non-edit steps and >=5 distinct files, ignores neutral tools, and breaks on edits/other tools', () => {
  const cwd = '/repo';
  // 10 read steps touching only 2 files -> must NOT fire (prevents old single-file spam).
  const narrow = [{ step_index: 1, type: 'USER_INPUT', content: 'inspect' }];
  for (let i = 0; i < 12; i += 1) {
    narrow.push(planner(i + 2, [{ name: 'read_file', args: { Path: `/repo/src/file${i % 2}.mjs` } }]));
  }
  equal(evaluateFleetNudge(mkConv(), narrow, { cwd }), null);

  // 10 read/cmd steps across 5 distinct files + neutral bookkeeping -> fires once.
  const broad = [{ step_index: 1, type: 'USER_INPUT', content: 'investigate' }];
  for (let i = 0; i < 10; i += 1) {
    broad.push(planner(i * 2 + 2, [{ name: 'read_file', args: { Path: `/repo/src/f${i % 6}.mjs` } }]));
    if (i === 4) broad.push(planner(i * 2 + 3, [{ name: 'update_focus', args: { focus: 'reading' } }]));
  }
  const conv = mkConv();
  const res = evaluateFleetNudge(conv, broad, { cwd });
  ok(res);
  equal(res.kind, 'exploration');
  match(res.injectSteps[0].systemMessage.systemMessage, /10 consecutive read\/command steps across 6 files/);
  equal(conv.fleetNudge.totalEmits, 1);
  // Same user turn must NOT fire again.
  equal(evaluateFleetNudge(conv, [...broad, planner(40, [{ name: 'read_file', args: { Path: '/repo/src/f7.mjs' } }])], { cwd }), null);

  // An unrelated substantive tool (e.g. ask_question) or edit breaks the exploration streak (regression for old hasOther bug).
  const broken = [...broad.slice(0, 7), planner(50, [{ name: 'ask_question', args: {} }]), ...broad.slice(7)];
  equal(evaluateFleetNudge(mkConv(), broken, { cwd }), null);
});

test('parallel-workers lever names clusters, normalizes sibling worktrees, and suppresses worker when Codex wrote this turn', () => {
  const cwd = '/workspace/project';
  const rows = [{ step_index: 1, type: 'USER_INPUT', content: 'implement wave' }];
  const paths = [
    '/workspace/project-wt/feat-a/studio/plugin/maga-codex/a.mjs',
    '/workspace/project-wt/feat-a/studio/plugin/maga-codex/b.mjs',
    '/workspace/project-wt/feat-a/studio/plugin/maga-codex/c.mjs',
    '/workspace/project-wt/feat-a/studio/plugin/maga-anchors/d.mjs',
    '/workspace/project-wt/feat-a/studio/plugin/maga-anchors/e.mjs',
    '/workspace/project-wt/feat-a/studio/plugin/maga-anchors/f.mjs',
  ];
  paths.forEach((p, idx) => rows.push(planner(idx + 2, [{ name: 'edit_file', args: { Path: p } }])));

  const res = evaluateFleetNudge(mkConv(), rows, { cwd });
  ok(res);
  equal(res.kind, 'parallel-workers');
  const msg = res.injectSteps[0].systemMessage.systemMessage;
  match(msg, /studio\/plugin\/maga-codex \(3\)/);
  match(msg, /studio\/plugin\/maga-anchors \(3\)/);
  doesNotMatch(msg, /workspace \(/);

  // If codex_exec ran earlier in this same user turn (even >10 steps ago), worker nudge MUST stay suppressed.
  const withCodex = [
    { step_index: 1, type: 'USER_INPUT', content: 'implement wave' },
    planner(2, [{ name: 'mcp_maga-codex_maga-codex_codex_exec', args: { cwd } }]),
    ...Array.from({ length: 11 }, (_, i) => planner(i + 3, [{ name: 'read_file', args: { Path: `/workspace/project/r${i % 2}.mjs` } }])),
    ...paths.map((p, idx) => planner(idx + 20, [{ name: 'edit_file', args: { Path: p } }])),
  ];
  equal(evaluateFleetNudge(mkConv(), withCodex, { cwd }), null);

  // P1-1a: A mid-turn CHECKPOINT without a new USER_INPUT must NOT clear the Codex single-writer fence.
  const convCp = mkConv();
  const afterCodexCheckpoint = [
    { step_index: 1, type: 'USER_INPUT', content: 'implement wave' },
    planner(2, [{ name: 'mcp_maga-codex_maga-codex_codex_exec', args: { cwd } }]),
    { step_index: 3, type: 'CHECKPOINT', content: '# Resuming from a compaction' },
    ...Array.from({ length: 11 }, (_, i) => planner(i + 4, [{ name: 'read_file', args: { Path: `/workspace/project/r${i % 2}.mjs` } }])),
    ...paths.map((p, idx) => planner(idx + 20, [{ name: 'edit_file', args: { Path: p } }])),
  ];
  equal(evaluateFleetNudge(convCp, afterCodexCheckpoint, { cwd }), null);
  equal(convCp.fleetNudge.codexWriteTurnKey, 'u:1');

  // P1-1b: When a rolling 512 KiB transcript tail drops both USER_INPUT and codex_exec, persisted codexWriteTurnKey still blocks worker nudges.
  const convTrunc = mkConv();
  let changed = false;
  evaluateFleetNudge(
    convTrunc,
    [{ step_index: 10, type: 'USER_INPUT', content: 'work' }, planner(11, [{ name: 'mcp_maga-codex_maga-codex_codex_exec', args: { cwd } }])],
    { cwd, onStateChange: () => { changed = true; } }
  );
  equal(changed, true);
  equal(convTrunc.fleetNudge.codexWriteTurnKey, 'u:10');
  const truncatedTail = [
    ...Array.from({ length: 11 }, (_, i) => planner(i + 40, [{ name: 'read_file', args: { Path: `/workspace/project/r${i % 2}.mjs` } }])),
    ...paths.map((p, idx) => planner(idx + 55, [{ name: 'edit_file', args: { Path: p } }])),
  ];
  equal(evaluateFleetNudge(convTrunc, truncatedTail, { cwd }), null);

  // Confirmed new USER_INPUT clears the prior turn's Codex fence so future turns can fan out workers again.
  const nextTurn = [
    { step_index: 90, type: 'USER_INPUT', content: 'new unrelated task' },
    ...paths.map((p, idx) => planner(idx + 91, [{ name: 'edit_file', args: { Path: p } }])),
  ];
  const afterNewUser = evaluateFleetNudge(convTrunc, nextTurn, { cwd });
  ok(afterNewUser);
  equal(afterNewUser.kind, 'parallel-workers');
  equal(convTrunc.fleetNudge.codexWriteTurnKey, '');
});

test('rolling 512 KiB transcript tails preserve turn dedupe and exhausted epoch budgets until a newer checkpoint arrives', () => {
  const cwd = '/repo';
  const conv = mkConv({
    fleetNudge: {
      lastTurnKey: 'u:10',
      lastSeenTurnKey: 'u:10',
      lastEmitStep: 15,
      lastCtxEpoch: 'cp:5',
      epochKey: 'cp:5',
      lastSeenEpochKey: 'cp:5',
      epochEmits: 2,
      totalEmits: 2,
      codexWriteTurnKey: '',
    },
  });

  // Tail truncated past both cp:5 and u:10, and well past cooldown (step 60): must NOT fall back to 'start' or re-emit.
  const truncatedSameTurn = Array.from({ length: 12 }, (_, i) =>
    planner(50 + i, [{ name: 'read_file', args: { Path: `/repo/src/f${i % 6}.mjs` } }])
  );
  equal(evaluateFleetNudge(conv, truncatedSameTurn, { cwd }), null);
  equal(conv.fleetNudge.epochKey, 'cp:5');
  equal(conv.fleetNudge.lastSeenTurnKey, 'u:10');
  equal(conv.fleetNudge.epochEmits, 2);

  // Even a new USER_INPUT (u:70) inside the same exhausted epoch (cp:5 truncated off tail) must stay blocked.
  const newTurnExhaustedEpoch = [
    { step_index: 70, type: 'USER_INPUT', content: 'more reads' },
    ...Array.from({ length: 12 }, (_, i) => planner(71 + i, [{ name: 'read_file', args: { Path: `/repo/src/g${i % 6}.mjs` } }])),
  ];
  equal(evaluateFleetNudge(conv, newTurnExhaustedEpoch, { cwd }), null);
  equal(conv.fleetNudge.epochKey, 'cp:5');
  equal(conv.fleetNudge.epochEmits, 2);

  // Only a genuinely newer CHECKPOINT (cp:90 > cp:5) resets epochEmits and allows firing again.
  const newerCheckpointRows = [
    { step_index: 90, type: 'CHECKPOINT', content: '# Resuming from a compaction' },
    { step_index: 91, type: 'USER_INPUT', content: 'fresh epoch' },
    ...Array.from({ length: 12 }, (_, i) => planner(92 + i, [{ name: 'read_file', args: { Path: `/repo/src/h${i % 6}.mjs` } }])),
  ];
  const res = evaluateFleetNudge(conv, newerCheckpointRows, { cwd });
  ok(res);
  equal(res.kind, 'exploration');
  equal(conv.fleetNudge.epochKey, 'cp:90');
  equal(conv.fleetNudge.epochEmits, 1);
  equal(conv.fleetNudge.totalEmits, 3);
});

test('context-offload fires once per compaction epoch, switches to scout-only after Codex write, and respects swarm/receipt/cooldown guards', () => {
  const cwd = '/repo';
  const mkHeavyRows = (startStep, extraPrefix = []) => [
    ...extraPrefix,
    ...Array.from({ length: 10 }, (_, i) =>
      planner(startStep + i, [{ name: 'read_file', args: { Path: `/repo/a${i % 3}.mjs` } }], {
        input_tokens: 15_000,
        cache_read_tokens: 195_000,
      })
    ),
  ];

  // Active swarm (add without board reply/kill) suppresses nudge; once [swarm] board reply arrives (waiting), nudge works.
  const swarmBusyRows = mkHeavyRows(10, [
    { step_index: 1, type: 'USER_INPUT', content: 'go' },
    planner(2, [{ name: 'swarm', args: { action: 'add', name: 'review-opus' } }]),
  ]);
  equal(evaluateFleetNudge(mkConv(), swarmBusyRows, { cwd }), null);

  const swarmWaitingRows = [
    { step_index: 1, type: 'USER_INPUT', content: 'go' },
    planner(2, [{ name: 'swarm', args: { action: 'add', name: 'review-opus' } }]),
    { step_index: 3, type: 'SYSTEM_MESSAGE', content: '[swarm] new board message #2' },
    ...mkHeavyRows(10),
  ];
  const conv = mkConv();
  const r1 = evaluateFleetNudge(conv, swarmWaitingRows, { cwd });
  ok(r1);
  equal(r1.kind, 'context-offload');
  match(r1.injectSteps[0].systemMessage.systemMessage, /Context 210k/);

  // Cooldown (<25 steps) blocks even on a new user turn.
  const tooSoon = [
    ...swarmWaitingRows,
    { step_index: 22, type: 'USER_INPUT', content: 'next' },
    ...Array.from({ length: 10 }, (_, i) => planner(23 + i, [{ name: 'read_file', args: { Path: `/repo/b${i % 6}.mjs` } }])),
  ];
  equal(evaluateFleetNudge(conv, tooSoon, { cwd }), null);

  // After cooldown + new compaction checkpoint, context-offload can fire again; with Codex write, recommends scout-only.
  const afterCp = [
    ...swarmWaitingRows,
    { step_index: 50, type: 'CHECKPOINT', content: '# Resuming from a compaction' },
    { step_index: 51, type: 'USER_INPUT', content: 'continue' },
    planner(52, [{ name: 'call_mcp_tool', args: { ToolName: 'codex_resume' } }]),
    ...mkHeavyRows(53 + COOLDOWN_PLANNER_STEPS),
  ];
  const r2 = evaluateFleetNudge(conv, afterCp, { cwd });
  ok(r2);
  equal(r2.kind, 'context-offload');
  match(r2.injectSteps[0].systemMessage.systemMessage, /keep Codex as single writer/);
  doesNotMatch(r2.injectSteps[0].systemMessage.systemMessage, /`worker`/);

  // Recent child receipt (<=3 planner responses) suppresses nudge.
  const receiptGrace = [
    ...swarmWaitingRows,
    { step_index: 80, type: 'SYSTEM_MESSAGE', content: '[Message] sender=c3de3473-9e16-486f-9cbc-62d9d507b748 finished' },
    planner(81, [{ name: 'read_file', args: { Path: '/repo/x.mjs' } }], { input_tokens: 220_000 }),
  ];
  equal(evaluateFleetNudge(mkConv(), receiptGrace, { cwd }), null);
});

test('gate-check PreInvocation dispatches fleet-nudges with shared rows, skips when escalation wins, and deploys via opus-gate-service', async () => {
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
    for (let i = 0; i < 10; i += 1) {
      rows.push(planner(i + 2, [{ name: 'read_file', args: { Path: `/repo/pkg/f${i % 6}.mjs` } }]));
    }
    fs.writeFileSync(transcriptPath, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');

    const opts = { stateDir, pluginDataDir, proposalsDir, prefsFile, quotaStateFile: quotaFile, fleetEnabled: true };
    const out = await evaluateHookEventAsync(
      { hookEventName: 'PreInvocation', conversationId: 'conv_fleet_nudge_1', cwd: '/repo', transcriptPath },
      opts
    );
    ok(Array.isArray(out.injectSteps) && out.injectSteps.length === 1);
    match(out.injectSteps[0].systemMessage.systemMessage, /\[MAGA Fleet · Exploration\]/);

    // Second PreInvocation in same turn must be persisted-deduped.
    const out2 = evaluateHookEvent(
      { hookEventName: 'PreInvocation', conversationId: 'conv_fleet_nudge_1', cwd: '/repo', transcriptPath },
      opts
    );
    deepEqual(out2, {});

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
