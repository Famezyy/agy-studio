import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  buildPlanDelegationOverwrite,
  checkSubagentRunCommandWaitGuard,
  estimateWaitCommandSeconds,
  evaluateFleetPreInvocationNudge,
  isChildReceiptSystemMessage,
  isParentOnlyLandingCommand,
} from '../../studio/plugin/maga-opus-gate/hooks/lib/fleet-nudges.mjs';
import {
  evaluateHookEvent,
  evaluateHookEventAsync,
} from '../../studio/plugin/maga-opus-gate/hooks/gate-check.mjs';
import { evaluateStopBoundary } from '../../studio/plugin/maga-anchors/hooks/anchor-guard.mjs';
import { evaluateCompactHookEvent } from '../../studio/plugin/maga-auto-compact/hooks/compact-check.mjs';

const __filename = fileURLToPath(import.meta.url);
const REPO = fs.realpathSync.native(path.resolve(path.dirname(__filename), '..', '..'));
const GATE_CHECK_PATH = path.join(REPO, 'studio', 'plugin', 'maga-opus-gate', 'hooks', 'gate-check.mjs');

let DatabaseSync = null;
try {
  ({ DatabaseSync } = createRequire(import.meta.url)('node:sqlite'));
} catch {}

function makeTempEnv(prefix = 'fleet-reform-') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const stateDir = path.join(root, 'state');
  const conversationsDir = path.join(root, 'conversations');
  const brainDir = path.join(root, 'brain');
  const proposalsDir = path.join(stateDir, 'opus-gate-proposals');
  const pluginDataDir = path.join(stateDir, 'opus-gate-data');
  const prefsFile = path.join(stateDir, 'studio-prefs.json');
  const quotaStateFile = path.join(stateDir, 'quota-state.json');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(conversationsDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  return {
    root,
    stateDir,
    conversationsDir,
    brainDir,
    proposalsDir,
    pluginDataDir,
    prefsFile,
    quotaStateFile,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function encodeProtoStringField(fieldNo, value) {
  const bytes = Buffer.from(String(value), 'utf8');
  const tag = (fieldNo << 3) | 2;
  const parts = [tag];
  let len = bytes.length;
  while (len >= 0x80) {
    parts.push((len & 0x7f) | 0x80);
    len >>= 7;
  }
  parts.push(len);
  return Buffer.concat([Buffer.from(parts), bytes]);
}

function createAnchorFixtureDb(conversationsDir, cid, { parentId = '', rootId = '', checkpointCount = 3 } = {}) {
  const dbPath = path.join(conversationsDir, `${cid}.db`);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE trajectory_metadata_blob (data BLOB);');
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER);');
    const chunks = [];
    if (parentId) chunks.push(encodeProtoStringField(5, parentId));
    if (rootId) chunks.push(encodeProtoStringField(6, rootId));
    if (chunks.length) {
      db.prepare('INSERT INTO trajectory_metadata_blob (data) VALUES (?)').run(Buffer.concat(chunks));
    }
    const ins = db.prepare('INSERT INTO steps (idx, step_type, status) VALUES (?, ?, ?)');
    for (let i = 0; i < checkpointCount; i += 1) {
      ins.run(i * 10 + 1, 23, 3);
    }
  } finally {
    db.close();
  }
  return dbPath;
}

test('Context Nudge Reform: 50k band + cid-hash dedupe, <=2 cap per epoch, worker copy & compaction reset', (t) => {
  const env = makeTempEnv('fleet-ctx-reform-');
  t.after(env.cleanup);

  const tp = path.join(env.root, 'ctx.jsonl');
  const append = (row) => fs.appendFileSync(tp, `${JSON.stringify(row)}\n`, 'utf8');
  append({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Refactor backend' });
  for (let i = 1; i <= 6; i += 1) {
    append({
      step_index: i,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      input_tokens: 10_000,
      cache_read_tokens: 200_000, // 210k -> band 4
      tool_calls: [{ name: i % 2 === 0 ? 'edit_file' : 'read_file', args: { Path: `/repo/f${i}.mjs` } }],
    });
  }

  const conv = {};
  // 1. First fire in band 4 (210k) mentions worker, scout, and runner
  const n1 = evaluateFleetPreInvocationNudge(conv, tp, { cid: 'conv_alpha_1' });
  const msg1 = n1?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.match(msg1, /\[MAGA Fleet · Context 210k\]/);
  assert.match(msg1, /`worker`/);
  assert.match(msg1, /`scout`/);
  assert.match(msg1, /`runner`/);
  assert.equal(conv.fleetNudges.ctxNudgeCount, 1);
  assert.equal(conv.fleetNudges.ctxBandsSent.length, 1);
  assert.match(conv.fleetNudges.ctxBandsSent[0], /:4$/);

  // 2. Staying in the same 50k band (248k -> band 4) is deduped for same cid
  append({
    step_index: 7,
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    input_tokens: 8_000,
    cache_read_tokens: 240_000, // 248k -> still band 4
    tool_calls: [{ name: 'read_file', args: { Path: '/repo/f7.mjs' } }],
  });
  assert.equal(evaluateFleetPreInvocationNudge(conv, tp, { cid: 'conv_alpha_1' }), null, 'same 50k band must dedupe');

  // 2b. Different cid gets distinct cid-hash key in band 4
  const convOtherCid = { fleetNudges: { ...conv.fleetNudges, ctxBandsSent: [...conv.fleetNudges.ctxBandsSent], ctxNudgeCount: 1 } };
  const nOther = evaluateFleetPreInvocationNudge(convOtherCid, tp, { cid: 'conv_beta_2' });
  assert.match(nOther?.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Fleet · Context 248k\]/);
  assert.notEqual(convOtherCid.fleetNudges.ctxBandsSent[0], convOtherCid.fleetNudges.ctxBandsSent[1]);

  // 3. Advancing to next 50k band (260k -> band 5) fires 2nd time
  append({
    step_index: 8,
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    input_tokens: 10_000,
    cache_read_tokens: 250_000, // 260k -> band 5
    tool_calls: [{ name: 'run_command', args: { CommandLine: 'node check.mjs' } }],
  });
  const n2 = evaluateFleetPreInvocationNudge(conv, tp, { cid: 'conv_alpha_1' });
  const msg2 = n2?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.match(msg2, /\[MAGA Fleet · Context 260k\]/);
  assert.match(msg2, /`worker`/);
  assert.equal(conv.fleetNudges.ctxNudgeCount, 2);

  // 4. Crossing into band 6 (320k) is capped at <=2 fires in the same compaction epoch
  append({
    step_index: 9,
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    input_tokens: 20_000,
    cache_read_tokens: 300_000, // 320k -> band 6
    tool_calls: [{ name: 'read_file', args: { Path: '/repo/f9.mjs' } }],
  });
  assert.equal(
    evaluateFleetPreInvocationNudge(conv, tp, { cid: 'conv_alpha_1' }),
    null,
    'must cap Context nudges at <=2 per compaction epoch'
  );

  // 5. Compaction checkpoint resets cap and band dedupe cleanly
  append({ step_index: 10, type: 'CHECKPOINT', status: 'DONE', content: 'Compacted' });
  assert.equal(evaluateFleetPreInvocationNudge(conv, tp, { cid: 'conv_alpha_1' }), null);
  assert.equal(conv.fleetNudges.ctxNudgeCount, 0);
  assert.deepEqual(conv.fleetNudges.ctxBandsSent, []);

  for (let i = 1; i <= 6; i += 1) {
    append({
      step_index: 10 + i,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      input_tokens: 15_000,
      cache_read_tokens: 200_000, // 215k -> band 4 again post-compact
      tool_calls: [{ name: 'edit_file', args: { Path: `/repo/post${i}.mjs` } }],
    });
  }
  const postCp = evaluateFleetPreInvocationNudge(conv, tp, { cid: 'conv_alpha_1' });
  assert.match(postCp?.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Fleet · Context 215k\]/);
  assert.equal(conv.fleetNudges.ctxNudgeCount, 1);

  // 6. Advancing explicit compactionGen also resets epoch cleanly
  const nGen = evaluateFleetPreInvocationNudge(conv, tp, { cid: 'conv_alpha_1', compactionGen: 2 });
  assert.match(nGen?.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Fleet · Context 215k\]/);
  assert.equal(conv.fleetNudges.lastCompactionGen, 2);
  assert.equal(conv.fleetNudges.ctxNudgeCount, 1);
});

test('Exploration Nudge Reform: counts inline edit/write tools, auto-mutes after 2 ignores, un-mutes on delegation/compaction & consolidates Plan Exploration', (t) => {
  const env = makeTempEnv('fleet-explore-reform-');
  t.after(env.cleanup);

  const tp = path.join(env.root, 'explore-edits.jsonl');
  const append = (row) => fs.appendFileSync(tp, `${JSON.stringify(row)}\n`, 'utf8');
  let step = 0;

  // 1. Consecutive pure inline edits across all 5 edit/write tools (single dir, so Parallel Workers does not fire)
  const editTools = [
    'edit_file',
    'write_file',
    'write_to_file',
    'replace_file_content',
    'multi_replace_file_content',
    'edit_file',
    'write_file',
    'replace_file_content',
  ];
  append({ step_index: step++, type: 'USER_INPUT', status: 'DONE', content: 'Edit single module serially' });
  for (let i = 0; i < editTools.length; i += 1) {
    append({
      step_index: step++,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      tool_calls: [{ name: editTools[i], args: { Path: `/repo/mod/f${i % 3}.mjs` } }],
    });
  }

  const conv = {};
  const nudge1 = evaluateFleetPreInvocationNudge(conv, tp, { cid: 'conv_edit_blindspot' });
  const msg1 = nudge1?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.match(msg1, /\[MAGA Fleet · Exploration\] 8 consecutive inline read\/search\/command\/edit steps/);
  assert.match(msg1, /`worker`/);
  assert.equal(conv.fleetNudges.exploreIgnoredCount, 1);
  assert.equal(conv.fleetNudges.exploreMuted, false);

  // 2. Post-exit_plan_mode mixed read + edit streak (6 steps) triggers Exploration #2 -> auto-mutes after 2 ignores
  append({ step_index: step++, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'exit_plan_mode', args: { plan: 'p' } }] });
  for (let i = 0; i < 3; i += 1) {
    append({ step_index: step++, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file', args: { Path: `/repo/mod/r${i}.mjs` } }] });
    append({ step_index: step++, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'edit_file', args: { Path: `/repo/mod/e${i}.mjs` } }] });
  }
  const nudge2 = evaluateFleetPreInvocationNudge(conv, tp, { cid: 'conv_edit_blindspot' });
  assert.match(
    nudge2?.injectSteps?.[0]?.systemMessage?.systemMessage || '',
    /\[MAGA Fleet · Exploration\] 6 consecutive inline read\/search\/command\/edit steps/
  );
  assert.equal(conv.fleetNudges.exploreIgnoredCount, 2);
  assert.equal(conv.fleetNudges.exploreMuted, true);

  // 3. Third inline streak without delegation stays auto-muted
  append({ step_index: step++, type: 'USER_INPUT', status: 'DONE', content: 'Keep editing inline' });
  for (let i = 0; i < 10; i += 1) {
    append({ step_index: step++, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'edit_file', args: { Path: '/repo/mod/main.mjs' } }] });
  }
  assert.equal(
    evaluateFleetPreInvocationNudge(conv, tp, { cid: 'conv_edit_blindspot' }),
    null,
    'Exploration nudge must stay muted after 2 ignored nudges'
  );

  // 4. Intervening invoke_subagent un-mutes cleanly so subsequent inline streak can nudge again
  append({ step_index: step++, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'worker' } }] });
  for (let i = 0; i < 6; i += 1) {
    append({ step_index: step++, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file', args: { Path: `/repo/mod/after${i}.mjs` } }] });
  }
  const afterDelegate = evaluateFleetPreInvocationNudge(conv, tp, { cid: 'conv_edit_blindspot' });
  assert.match(afterDelegate?.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Fleet · Exploration\] 6 consecutive/);
  assert.equal(conv.fleetNudges.exploreIgnoredCount, 1);
  assert.equal(conv.fleetNudges.exploreMuted, false);

  // 5. Auto-mute again, then verify PreToolUse(invoke_subagent) in fleet-guards un-mutes persisted state
  fs.writeFileSync(env.prefsFile, JSON.stringify({ opusGateMode: 'semi', opusGateModel: 'opus' }), 'utf8');
  const hookOpts = {
    stateDir: env.stateDir,
    proposalsDir: env.proposalsDir,
    pluginDataDir: env.pluginDataDir,
    studioPrefsFile: env.prefsFile,
    quotaStateFile: env.quotaStateFile,
    fleetEnabled: true,
  };
  const cidGuard = 'conv_unmute_via_guard';
  fs.mkdirSync(env.pluginDataDir, { recursive: true });
  fs.writeFileSync(
    path.join(env.pluginDataDir, `${cidGuard}.json`),
    JSON.stringify({ fleetNudges: { exploreIgnoredCount: 2, exploreMuted: true } }),
    'utf8'
  );
  const preRes = evaluateHookEvent(
    { hookEventName: 'PreToolUse', conversationId: cidGuard, modelName: 'gemini-4-neon-xhigh', toolCall: { name: 'invoke_subagent', args: { TypeName: 'worker' } } },
    hookOpts
  );
  assert.deepEqual(preRes, { decision: 'allow' });
  const savedGuard = JSON.parse(fs.readFileSync(path.join(env.pluginDataDir, `${cidGuard}.json`), 'utf8'));
  assert.equal(savedGuard.fleetNudges.exploreIgnoredCount, 0);
  assert.equal(savedGuard.fleetNudges.exploreMuted, false);

  // 6. Plan-Exploration consolidation preserves exit_plan_mode Execution License
  const plan = '1. Edit module A\n2. Run pytest tests/test_mod.py\n3. Verify logs across 4 files.';
  const overwrite = buildPlanDelegationOverwrite(plan);
  assert.match(overwrite?.plan || '', /Execution license:/);

  // 7. Review-revision suppression: [MAGA Fleet · Exploration] is suppressed when lastReviewOutcome is needs_revision or escalate_opus
  const tpReviewFix = path.join(env.root, 'explore-review-fix.jsonl');
  fs.writeFileSync(
    tpReviewFix,
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Fix P1 review finding' }),
      ...Array.from({ length: 6 }, (_, i) =>
        JSON.stringify({
          step_index: i + 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ name: 'read_file', args: { Path: `/repo/mod/rev${i}.mjs` } }],
        })
      ),
    ].join('\n') + '\n',
    'utf8'
  );
  const convReviewFix = { lastReviewOutcome: 'needs_revision' };
  assert.equal(
    evaluateFleetPreInvocationNudge(convReviewFix, tpReviewFix, { cid: 'conv_review_fix_1' }),
    null,
    'Exploration nudge must be suppressed during needs_revision review-fix loop'
  );
  convReviewFix.lastReviewOutcome = 'escalate_opus';
  assert.equal(
    evaluateFleetPreInvocationNudge(convReviewFix, tpReviewFix, { cid: 'conv_review_fix_1' }),
    null,
    'Exploration nudge must be suppressed when escalate_opus is active'
  );
  convReviewFix.lastReviewOutcome = 'approved';
  const afterApprove = evaluateFleetPreInvocationNudge(convReviewFix, tpReviewFix, { cid: 'conv_review_fix_1' });
  assert.match(afterApprove?.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Fleet · Exploration\] 6 consecutive/);
});

test('gate-check.mjs lazy role dispatch loads ONLY active event roles', async (t) => {
  const env = makeTempEnv('fleet-lazy-gate-');
  t.after(env.cleanup);

  const gateSrc = fs.readFileSync(GATE_CHECK_PATH, 'utf8');
  assert.equal(
    /^\s*import\s+[\s\S]*?from\s+['"]\.\/roles\//m.test(gateSrc),
    false,
    'gate-check.mjs must NOT eagerly static-import ./roles/*'
  );

  fs.writeFileSync(env.prefsFile, JSON.stringify({ opusGateMode: 'semi', opusGateModel: 'opus' }), 'utf8');
  const hookSrc = [
    'let port;',
    'export function initialize(data) { port = data.port; }',
    'export async function resolve(specifier, context, nextResolve) {',
    '  const res = await nextResolve(specifier, context);',
    '  const idx = res.url.indexOf("/hooks/roles/");',
    '  if (idx !== -1) {',
    '    const tail = res.url.slice(idx + "/hooks/roles/".length).split(/[?#]/, 1)[0];',
    '    if (tail) port.postMessage(tail);',
    '  }',
    '  return res;',
    '}',
  ].join('\n');
  const traceRolesLoaded = (payload, extraOpts = {}) => {
    const driver = [
      "import module from 'node:module';",
      'const loaded = [];',
      'const { port1, port2 } = new MessageChannel();',
      'port1.on("message", (name) => loaded.push(name));',
      'port1.unref();',
      `module.register('data:text/javascript,' + encodeURIComponent(${JSON.stringify(hookSrc)}), { data: { port: port2 }, transferList: [port2] });`,
      `const { evaluateHookEventAsync } = await import(${JSON.stringify(pathToFileURL(GATE_CHECK_PATH).href)});`,
      `const out = await evaluateHookEventAsync(${JSON.stringify(payload)}, ${JSON.stringify({
        stateDir: env.stateDir,
        proposalsDir: env.proposalsDir,
        pluginDataDir: env.pluginDataDir,
        studioPrefsFile: env.prefsFile,
        quotaStateFile: env.quotaStateFile,
        fleetEnabled: true,
        ...extraOpts,
      })});`,
      'await new Promise((r) => setTimeout(r, 15));',
      'process.stdout.write(JSON.stringify({ out, loaded: [...new Set(loaded)].sort() }) + "\\n");',
    ].join('\n');
    const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', driver], { encoding: 'utf8' });
    return JSON.parse(stdout.trim().split('\n').pop());
  };

  // 1. Fast-skip paths load ZERO roles
  assert.deepEqual(traceRolesLoaded({ hookEventName: 'UnknownEvent', conversationId: 'conv_skip_1' }).loaded, []);
  assert.deepEqual(traceRolesLoaded({ hookEventName: 'PreInvocation', conversationId: 'bad' }).loaded, []);
  assert.deepEqual(
    traceRolesLoaded({ hookEventName: 'PreToolUse', conversationId: 'conv_skip_2', toolCall: { name: 'manage_task', args: {} } }).loaded,
    []
  );

  // 2. PreToolUse(swarm) loads ONLY swarm-model-guard.mjs
  const swarmRes = traceRolesLoaded({
    hookEventName: 'PreToolUse',
    conversationId: 'conv_lazy_swarm',
    toolCall: { name: 'swarm', args: { action: 'add', name: 'review-opus' } },
  });
  assert.deepEqual(swarmRes.loaded, ['swarm-model-guard.mjs']);
  assert.equal(swarmRes.out.decision, 'deny');

  // 3. PreInvocation loads ONLY escalation.mjs + fleet-nudges.mjs
  const preInvRes = traceRolesLoaded({ hookEventName: 'PreInvocation', conversationId: 'conv_lazy_preinv' });
  assert.deepEqual(preInvRes.loaded, ['escalation.mjs', 'fleet-nudges.mjs']);

  // 4. Stop (opusReviewEnabled) loads ONLY review-gate.mjs (note: review-gate imports roles/escalation.mjs)
  const stopRes = traceRolesLoaded({ hookEventName: 'Stop', conversationId: 'conv_lazy_stop', terminationReason: 'NO_TOOL_CALL' });
  assert.equal(stopRes.loaded.includes('review-gate.mjs'), true);
  assert.equal(stopRes.loaded.includes('fleet-nudges.mjs'), false);
  assert.equal(stopRes.loaded.includes('fleet-guards.mjs'), false);
  assert.equal(stopRes.loaded.includes('plan-license.mjs'), false);
  assert.equal(stopRes.loaded.includes('swarm-model-guard.mjs'), false);

  // 5. Async API + CLI stdin execution produce identical results
  const asyncRes = await evaluateHookEventAsync(
    { hookEventName: 'PreToolUse', conversationId: 'conv_cli_check', toolCall: { name: 'swarm', args: { action: 'add', name: 'review-opus' } } },
    { stateDir: env.stateDir, studioPrefsFile: env.prefsFile, fleetEnabled: true }
  );
  assert.equal(asyncRes.decision, 'deny');

  const cliOut = JSON.parse(
    execFileSync(process.execPath, [GATE_CHECK_PATH], {
      input: JSON.stringify({ hookEventName: 'PreToolUse', toolCall: { name: 'swarm', args: { action: 'add', name: 'review-opus' } } }),
      encoding: 'utf8',
    }).trim()
  );
  assert.equal(cliOut.decision, 'deny');
});

test('anchor-guard.mjs Stop hot path opens <cid>.db at most ONCE', { skip: !DatabaseSync }, (t) => {
  const env = makeTempEnv('anchor-single-db-');
  t.after(env.cleanup);

  let opens = 0;
  let closes = 0;
  class CountingDatabaseSync extends DatabaseSync {
    constructor(...args) {
      opens += 1;
      super(...args);
    }
    close() {
      closes += 1;
      return super.close();
    }
  }

  // 1. Parent conversation with 3 completed checkpoints: single DB open & G=3 notice queued
  const parentCid = 'conv_anchor_parent_1';
  createAnchorFixtureDb(env.conversationsDir, parentCid, { rootId: parentCid, checkpointCount: 3 });
  const baseOpts = {
    stateDir: env.stateDir,
    conversationsDir: env.conversationsDir,
    brainDir: env.brainDir,
    pluginDataDir: env.pluginDataDir,
    DatabaseSyncImpl: CountingDatabaseSync,
  };
  const stopRes = evaluateStopBoundary({ hookEventName: 'Stop', conversationId: parentCid }, baseOpts);
  assert.deepEqual(stopRes, {});
  assert.equal(opens, 1, 'Stop hot path must coalesce child-lineage + compactionGen into 1 SQLite open');
  assert.equal(closes, 1, 'opened SQLite handle must be closed cleanly');

  const savedState = JSON.parse(fs.readFileSync(path.join(env.pluginDataDir, `${parentCid}.json`), 'utf8'));
  assert.equal(savedState.lastNudgedCompactionGen, 3);
  assert.equal(savedState.pendingUserNotices.length, 1);

  // 2. Child detected via trajectory_metadata_blob: 1 DB open, skips compaction query & writes no state
  opens = 0;
  closes = 0;
  const childCid = 'conv_anchor_child_2';
  createAnchorFixtureDb(env.conversationsDir, childCid, { parentId: parentCid, rootId: parentCid, checkpointCount: 4 });
  assert.deepEqual(evaluateStopBoundary({ hookEventName: 'Stop', conversationId: childCid }, baseOpts), {});
  assert.equal(opens, 1);
  assert.equal(closes, 1);
  assert.equal(fs.existsSync(path.join(env.pluginDataDir, `${childCid}.json`)), false);

  // 3. Child flagged in payload skips SQLite completely (0 DB opens)
  opens = 0;
  closes = 0;
  assert.deepEqual(
    evaluateStopBoundary({ hookEventName: 'Stop', conversationId: childCid, isSubagent: true }, baseOpts),
    {}
  );
  assert.equal(opens, 0);
  assert.equal(closes, 0);
});

test('compact-check.mjs fast-exits before prefs/SQLite on non-NO_TOOL_CALL, invalid cid, subagent, or off mode', (t) => {
  const env = makeTempEnv('compact-fast-exit-');
  t.after(env.cleanup);

  const requestsDir = path.join(env.stateDir, 'auto-compact-requests');
  const opts = {
    stateDir: env.stateDir,
    conversationsDir: env.conversationsDir,
    requestsDir,
    pluginDataDir: env.pluginDataDir,
    studioPrefsFile: env.prefsFile,
  };

  // Write invalid prefs JSON to verify fast-exit paths never even fail or touch DB/requests
  fs.writeFileSync(env.prefsFile, JSON.stringify({ autoCompactMode: 'off' }), 'utf8');
  assert.deepEqual(
    evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: 'conv_fast_1', terminationReason: 'TOOL_CALL' }, opts),
    {}
  );
  assert.deepEqual(
    evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: '../bad', terminationReason: 'NO_TOOL_CALL' }, opts),
    {}
  );
  assert.deepEqual(
    evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: 'conv_fast_sub', isSubagent: true, terminationReason: 'NO_TOOL_CALL' }, opts),
    {}
  );
  assert.deepEqual(
    evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: 'conv_fast_off', terminationReason: 'NO_TOOL_CALL' }, opts),
    {}
  );
  assert.equal(fs.existsSync(requestsDir), false, 'fast-exit paths must not create auto-compact requests dir');
});

test('estimateWaitCommandSeconds: replays 10+ historical negative FP shapes (<=120) and blocks positive sleep/loop controls', () => {
  const negativeFps = [
    ["cat > \"$SCRIPT\" <<'EOF'\nimport time\nwhile True:\n    time.sleep(5)\nEOF", 0],
    ["cat > /tmp/monitor.sh <<'EOF'\nwhile true; do sleep 5; done\nEOF", 0],
    ["cat <<'EOF' > /tmp/poller.sh\nfor i in $(seq 1 30); do sleep 10; done\nEOF", 0],
    ["tee /tmp/run.sh >/dev/null <<'EOF'\nwhile true; do sleep 5; done\nEOF", 0],
    ["cat >> /tmp/run.sh <<-'EOF'\n\twhile true; do sleep 10; done\n\tEOF\nsleep 30", 30],
    ['sleep 60; for i in {0..7}; do grep x log; done', 60],
    ['sleep 85\nssh 192.0.2.10 "for ip in a b; do grep ok /tmp/log; done"', 85],
    ['(while true; do echo tick; sleep 5; done) &', 0],
    ['{ while true; do date; sleep 5; done; } >/tmp/mon.log 2>&1 &', 0],
    ['for i in {0..7}; do echo $i; done && sleep 90', 90],
    ['while true; do grep -q done log && break; done; sleep 45', 45],
    ["ssh 192.0.2.10 'bash -s' <<'OUTER'\ncat > /tmp/bg.sh <<'INNER'\nwhile true; do sleep 5; done\nINNER\nsleep 15\nOUTER", 15],
    ['while true; sleep 5', 0],
  ];
  for (const [cmd, expected] of negativeFps) {
    const est = estimateWaitCommandSeconds(cmd);
    assert.equal(est, expected, `unexpected wait estimate for negative FP:\n${cmd}`);
    assert.ok(est <= 120, `negative FP must be <=120s: ${cmd}`);
    assert.equal(checkSubagentRunCommandWaitGuard('run_command', { CommandLine: cmd }), null, `must allow negative FP: ${cmd}`);
  }

  const positiveControls = [
    ['for i in $(seq 1 18); do tail -n 5 app.log; sleep 10; done', 180],
    ["ssh 192.0.2.10 'bash -s' <<'EOF'\nsleep 180\nEOF", 180],
    ["bash <<'EOF'\nsleep 180\nEOF", 180],
    ["sh <<'EOF'\nfor i in {1..15}; do sleep 10; done\nEOF", 150],
    ["python - <<'EOF'\nsleep 180\nEOF", 180],
    ['while true; do sleep 5; done', Infinity],
    ['while :; do grep -q ok log && break; sleep 5; done', Infinity],
    ['while [ 1 ]; do sleep 5; done', Infinity],
    ['until false; do sleep 5; done', Infinity],
    ['(while true; do sleep 5; done) & wait', Infinity],
    ['for i in 1 2; do for j in 1 2 3 4; do sleep 20; done; done', 160],
  ];
  for (const [cmd, expected] of positiveControls) {
    const est = estimateWaitCommandSeconds(cmd);
    assert.equal(est, expected, `unexpected wait estimate for positive control:\n${cmd}`);
    const guard = checkSubagentRunCommandWaitGuard('run_command', { CommandLine: cmd });
    assert.equal(guard?.decision, 'deny', `must block positive control: ${cmd}`);
  }
});

test('Parent PreInvocation Nudge Precision: child-receipt 3-turn grace, receipt streak boundary & parent-only landing exemption', (t) => {
  const env = makeTempEnv('fleet-parent-precision-');
  t.after(env.cleanup);

  // 1. isChildReceiptSystemMessage unit checks
  assert.equal(
    isChildReceiptSystemMessage({
      type: 'SYSTEM_MESSAGE',
      content: '[Message] timestamp=2026-12-13T00:00:00Z sender=399f86cc-00c6-48a8-badf-0299dd6c9e22 content=done',
    }),
    true
  );
  assert.equal(
    isChildReceiptSystemMessage({
      type: 'SYSTEM_MESSAGE',
      content: '[Message] sender=system content=Subagent "scout" (conversationId: 399f86cc-00c6-48a8-badf-0299dd6c9e22) has gone idle. Most recent response: Fixed timer bug.',
    }),
    true
  );
  assert.equal(
    isChildReceiptSystemMessage({
      type: 'SYSTEM_MESSAGE',
      content: '[Message] sender=system content=[MAGA Fleet · Exploration] Delegate to scout subagent.',
    }),
    false
  );
  assert.equal(
    isChildReceiptSystemMessage({
      type: 'SYSTEM_MESSAGE',
      content: '[Message] sender=system content=Timer fired: check subagent status',
    }),
    false
  );
  assert.equal(
    isChildReceiptSystemMessage({
      type: 'SYSTEM_MESSAGE',
      content: '[Message] sender=system content=Cron prompt: inspect subagent',
    }),
    false
  );
  assert.equal(isChildReceiptSystemMessage({ type: 'USER_INPUT', content: '[Message] sender=399f86cc-00c6-48a8-badf-0299dd6c9e22' }), false);

  // 2. isParentOnlyLandingCommand unit checks
  const customPolicy = { deployCommands: ['scripts/custom-deploy.sh'] };
  for (const okCmd of [
    'git status && git diff --stat',
    'cd /repo && git merge --no-ff feat/x && npm run deploy && launchctl kickstart -k "gui/$(id -u)/com.demo.daemon" && sleep 2 && npm run doctor && npm run smoke:live -- --dry-run && git push origin main && npm run wt:clean -- feat/x --delete-branch',
    'git tag -a v1.2.3 -m "Release" && git push origin v1.2.3',
    'git worktree list && git branch -d feat/x && git checkout main && git reset --hard HEAD && git fetch && git pull',
    'pnpm run deploy && yarn smoke:live && bun run wt:list',
    'cd /repo && scripts/custom-deploy.sh --prod',
  ]) {
    assert.equal(isParentOnlyLandingCommand(okCmd, '', customPolicy), true, `expected landing=true for: ${okCmd}`);
  }
  for (const nonLandingCmd of [
    '',
    'cd /repo && echo ok && sleep 2 && true',
    'git status && rg foo src/',
    'git diff | grep secret',
    'git status; cat README.md',
    'git status && python3 check.py',
    'git status && ssh 192.0.2.10 ls',
    'npm run doctor && node -e "console.log(1)"',
    'npm test',
    'git log -n 5',
  ]) {
    assert.equal(isParentOnlyLandingCommand(nonLandingCmd, '', customPolicy), false, `expected landing=false for: ${nonLandingCmd}`);
  }

  // 3. 3-turn post-receipt grace suppresses Context & Exploration, leaves editFanout active, and resets Exploration streak cleanly
  const tpGrace = path.join(env.root, 'post-receipt-grace.jsonl');
  const appendGrace = (row) => fs.appendFileSync(tpGrace, `${JSON.stringify(row)}\n`, 'utf8');
  let step = 0;
  appendGrace({ step_index: step++, type: 'USER_INPUT', content: 'Review child work' });
  for (let i = 0; i < 6; i += 1) {
    appendGrace({
      step_index: step++,
      type: 'PLANNER_RESPONSE',
      input_tokens: 20_000,
      cache_read_tokens: 230_000, // 250k
      tool_calls: [{ name: 'read_file', args: { Path: `/repo/pre${i}.mjs` } }],
    });
  }
  // Child receipt arrives -> 0 turns after receipt: suppresses BOTH Context & Exploration
  appendGrace({
    step_index: step++,
    type: 'SYSTEM_MESSAGE',
    content: '[Message] sender=399f86cc-00c6-48a8-badf-0299dd6c9e22 content=Worker done',
  });
  const convGrace = {};
  assert.equal(evaluateFleetPreInvocationNudge(convGrace, tpGrace, { cid: 'conv_grace_1' }), null, 'receipt at tail must suppress Context & Exploration');

  // Turns 1..3 post-receipt stay suppressed
  for (let tTurn = 1; tTurn <= 3; tTurn += 1) {
    appendGrace({
      step_index: step++,
      type: 'PLANNER_RESPONSE',
      input_tokens: 20_000,
      cache_read_tokens: 230_000,
      tool_calls: [{ name: 'read_file', args: { Path: `/repo/post${tTurn}.mjs` } }],
    });
    assert.equal(
      evaluateFleetPreInvocationNudge(convGrace, tpGrace, { cid: 'conv_grace_1' }),
      null,
      `turn ${tTurn} after child receipt must stay within 3-turn grace`
    );
  }
  // Turn 4 post-receipt exits grace -> Context 250k now fires
  appendGrace({
    step_index: step++,
    type: 'PLANNER_RESPONSE',
    input_tokens: 20_000,
    cache_read_tokens: 230_000,
    tool_calls: [{ name: 'read_file', args: { Path: '/repo/post4.mjs' } }],
  });
  const afterGraceCtx = evaluateFleetPreInvocationNudge(convGrace, tpGrace, { cid: 'conv_grace_1' });
  assert.match(afterGraceCtx?.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Fleet · Context 250k\]/);

  // Exploration boundary: 4 pre-receipt reads + receipt + 5 post-receipt reads stays <6; 6th post-receipt read resumes Exploration!
  const tpBoundary = path.join(env.root, 'receipt-boundary.jsonl');
  const appendB = (row) => fs.appendFileSync(tpBoundary, `${JSON.stringify(row)}\n`, 'utf8');
  let bStep = 0;
  appendB({ step_index: bStep++, type: 'USER_INPUT', content: 'Inspect' });
  for (let i = 0; i < 4; i += 1) {
    appendB({ step_index: bStep++, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { Path: `/repo/p${i}.mjs` } }] });
  }
  appendB({
    step_index: bStep++,
    type: 'SYSTEM_MESSAGE',
    content: '[Message] sender=399f86cc-00c6-48a8-badf-0299dd6c9e22 content=Scout receipt',
  });
  const convB = {};
  for (let i = 0; i < 5; i += 1) {
    appendB({ step_index: bStep++, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { Path: `/repo/a${i}.mjs` } }] });
  }
  assert.equal(evaluateFleetPreInvocationNudge(convB, tpBoundary, { cid: 'conv_b_1' }), null, 'receipt resets pre-receipt streak (5 new < 6)');
  appendB({ step_index: bStep++, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { Path: '/repo/a5.mjs' } }] });
  const resumedExp = evaluateFleetPreInvocationNudge(convB, tpBoundary, { cid: 'conv_b_1' });
  assert.match(resumedExp?.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Fleet · Exploration\] 6 consecutive/);

  // editFanout is NOT suppressed during 3-turn post-receipt grace
  const fanRepo = path.join(env.root, 'fan-grace-repo');
  ['areaA', 'areaB'].forEach((d) => fs.mkdirSync(path.join(fanRepo, d), { recursive: true }));
  const tpFanGrace = path.join(env.root, 'fanout-during-grace.jsonl');
  const fanRows = [
    { step_index: 0, type: 'USER_INPUT', content: 'Integrate edits' },
    { step_index: 1, type: 'SYSTEM_MESSAGE', content: '[Message] sender=399f86cc-00c6-48a8-badf-0299dd6c9e22 content=Scout done' },
    {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      tool_calls: ['areaA/a1.mjs', 'areaA/a2.mjs', 'areaA/a3.mjs', 'areaB/b1.mjs', 'areaB/b2.mjs', 'areaB/b3.mjs'].map((f) => ({
        name: 'edit_file',
        args: { Path: path.join(fanRepo, f) },
      })),
    },
  ];
  fs.writeFileSync(tpFanGrace, `${fanRows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
  const fanRes = evaluateFleetPreInvocationNudge({}, tpFanGrace, { cwd: fanRepo, cid: 'conv_fan_grace' });
  assert.match(fanRes?.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Fleet · Parallel Workers\] Edited 6 distinct files across 2 areas/);

  // 4. Parent-only landing commands are exempted from Exploration & Context noisyCount via full hook path + repoPolicy.deployCommands
  const landingRepo = path.join(env.root, 'landing-repo');
  fs.mkdirSync(path.join(landingRepo, '.git'), { recursive: true });
  fs.mkdirSync(path.join(landingRepo, '.agents'), { recursive: true });
  fs.writeFileSync(
    path.join(landingRepo, '.agents', 'review-gate.json'),
    JSON.stringify({ deployCommands: ['scripts/release-deploy.sh'] }),
    'utf8'
  );
  fs.writeFileSync(env.prefsFile, JSON.stringify({ opusGateMode: 'semi', opusGateModel: 'opus' }), 'utf8');

  const tpLand = path.join(env.root, 'landing-seq.jsonl');
  const landingCmds = [
    'git status',
    'git diff --stat',
    'git merge --no-ff feat/x',
    'npm run deploy',
    'launchctl kickstart -k "gui/$(id -u)/com.demo.daemon" && sleep 2',
    'npm run doctor',
    'npm run smoke:live -- --dry-run',
    'cd /repo && scripts/release-deploy.sh && git push origin main',
  ];
  fs.writeFileSync(
    tpLand,
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Land and deploy' }),
      ...landingCmds.map((cmd, idx) =>
        JSON.stringify({
          step_index: idx + 1,
          type: 'PLANNER_RESPONSE',
          input_tokens: 20_000,
          cache_read_tokens: 240_000, // 260k
          tool_calls: [{ name: 'run_command', args: { CommandLine: cmd } }],
        })
      ),
    ].join('\n') + '\n',
    'utf8'
  );
  const hookOpts = {
    stateDir: env.stateDir,
    proposalsDir: env.proposalsDir,
    pluginDataDir: env.pluginDataDir,
    studioPrefsFile: env.prefsFile,
    quotaStateFile: env.quotaStateFile,
    fleetEnabled: true,
  };
  assert.deepEqual(
    evaluateHookEvent(
      { hookEventName: 'PreInvocation', conversationId: 'conv_landing_exempt', cwd: landingRepo, transcriptPath: tpLand },
      hookOpts
    ),
    {},
    'pure parent-only landing/deploy sequence must not trigger Context or Exploration nudges'
  );

  // Mixed investigative command (git status && rg ...) MUST still trigger
  const tpMixed = path.join(env.root, 'mixed-landing.jsonl');
  fs.writeFileSync(
    tpMixed,
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Check' }),
      ...Array.from({ length: 6 }, (_, idx) =>
        JSON.stringify({
          step_index: idx + 1,
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'run_command', args: { CommandLine: `git status && rg needle_${idx} src/` } }],
        })
      ),
    ].join('\n') + '\n',
    'utf8'
  );
  const mixedRes = evaluateHookEvent(
    { hookEventName: 'PreInvocation', conversationId: 'conv_mixed_landing', cwd: landingRepo, transcriptPath: tpMixed },
    hookOpts
  );
  assert.match(mixedRes.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Fleet · Exploration\] 6 consecutive/);

  // Codex P1-1 regression: unquoted $(...) command substitution in parent transcript must NOT throw ReferenceError
  const tpSubst = path.join(env.root, 'subst-parent.jsonl');
  fs.writeFileSync(
    tpSubst,
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Inspect repo' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        input_tokens: 250_000,
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'root=$(git rev-parse --show-toplevel); for f in $(git ls-files); do echo $f; done' } }],
      }),
      ...Array.from({ length: 5 }, (_, idx) =>
        JSON.stringify({
          step_index: idx + 2,
          type: 'PLANNER_RESPONSE',
          input_tokens: 250_000,
          tool_calls: [{ name: 'read_file', args: { Path: `src/f${idx}.mjs` } }],
        })
      ),
    ].join('\n') + '\n',
    'utf8'
  );
  assert.equal(isParentOnlyLandingCommand('root=$(git rev-parse --show-toplevel)'), false);
  const substRes = evaluateHookEvent(
    { hookEventName: 'PreInvocation', conversationId: 'conv_subst_parent', cwd: landingRepo, transcriptPath: tpSubst },
    hookOpts
  );
  assert.match(substRes.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Fleet · Context 250k\]/);

  // Codex P1-2 + P2-1/2/3 + real-corpus kill/wait regressions in wait-estimator
  assert.equal(estimateWaitCommandSeconds('until grep -q done run.log; do sleep 10; done'), Infinity);
  assert.equal(estimateWaitCommandSeconds('until (test -f ready); do sleep 5; done'), Infinity);
  assert.equal(estimateWaitCommandSeconds('while true; do echo done; sleep 5; done'), Infinity);
  assert.equal(estimateWaitCommandSeconds('for x in done a; do sleep 70; done'), 140);
  assert.equal(estimateWaitCommandSeconds('result=$(sleep 180; tail -n 1 run.log)'), 180);
  assert.equal(estimateWaitCommandSeconds("echo '$(sleep 180)'"), 0);
  assert.equal(estimateWaitCommandSeconds("cat <<'EOF'\n$(sleep 180)\nEOF"), 0);
  assert.equal(
    estimateWaitCommandSeconds('ssh host bash -s <<EOF >monitor.log 2>&1 &\nwhile true; do sleep 5; done\nEOF'),
    0
  );
  assert.equal(
    estimateWaitCommandSeconds('bash -s <<EOF &\nsleep 180\nEOF\nwait'),
    180
  );
  assert.equal(estimateWaitCommandSeconds('sleep 90 & sleep 90 & wait'), 90);
  assert.equal(
    estimateWaitCommandSeconds('(while true; do sleep 5; done) & job=$!; sleep 2 & wait $!; kill $job'),
    2
  );
  assert.equal(
    estimateWaitCommandSeconds(
      '( while true; do echo tick; sleep 5; done ) &\nMON_PID=$!\nbash launch.sh\nkill $MON_PID 2>/dev/null || true\nwait $MON_PID 2>/dev/null || true'
    ),
    0
  );
  // Codex R2 P1 regression: foreground loop/brace background jobs propagate to outer wait, while subshell ( ... ) stays isolated
  assert.equal(
    estimateWaitCommandSeconds('for log in a.log b.log; do (until grep -q READY "$log"; do sleep 5; done) & done; wait'),
    Infinity
  );
  assert.equal(
    estimateWaitCommandSeconds('for log in a.log b.log; do until grep -q done "$log"; do sleep 10; done & done; wait'),
    Infinity
  );
  assert.equal(estimateWaitCommandSeconds('{ sleep 180 & }; wait'), 180);
  assert.equal(estimateWaitCommandSeconds('( sleep 180 & ); wait'), 0);
  assert.equal(
    estimateWaitCommandSeconds('(while true; do sleep 5; done) & MON_PID=$!; kill -0 $MON_PID; wait $MON_PID'),
    Infinity
  );
  // Codex R3 P1 regressions: outer-job/inner-wait in foreground brace group, PID rebinding after kill, and multi-iter loop PID overwrite
  assert.equal(
    estimateWaitCommandSeconds('for log in a.log b.log; do (until grep -q READY "$log"; do sleep 5; done) & done; { wait; echo complete; }'),
    Infinity
  );
  assert.equal(estimateWaitCommandSeconds('sleep 180 & pid=$!; { wait "$pid"; }'), 180);
  assert.equal(estimateWaitCommandSeconds('sleep 180 & pid=$!; { kill "$pid"; }; wait'), 0);
  assert.equal(
    estimateWaitCommandSeconds('{ sleep 1 & pid=$!; kill "$pid"; wait "$pid" || true; }; sleep 180 & pid=$!; wait "$pid"'),
    180
  );
  assert.equal(
    estimateWaitCommandSeconds('for x in a b; do sleep 180 & pid=$!; done; kill "$pid"; wait'),
    180
  );
  // Codex R4 P1/P2 regressions: loop PID carryover, non-assignment echo args, until condition scope & isolated bg brace wait
  assert.equal(
    estimateWaitCommandSeconds('sleep 1 & pid=$!; for x in a b; do wait "$pid"; sleep 180 & pid=$!; done; kill "$pid"; wait'),
    181
  );
  assert.equal(
    estimateWaitCommandSeconds('sleep 180 & pid=$!; sleep 1 & echo "pid=$!"; wait "$pid"'),
    180
  );
  assert.equal(
    estimateWaitCommandSeconds('sleep 180 & pid=$!; until wait "$pid"; do echo retry; done'),
    Infinity
  );
  assert.equal(
    estimateWaitCommandSeconds('sleep 180 & pid=$!; { sleep 1 & wait; } & wait $!; kill "$pid"; wait'),
    1
  );
  // Background for-loop bounded simulation & background while-loop isolated unbounded check
  assert.equal(
    estimateWaitCommandSeconds('sleep 180 & pid=$!; for x in a b; do wait; sleep 150 & done & wait $!; kill "$pid"; wait'),
    150
  );
  assert.equal(
    estimateWaitCommandSeconds('sleep 180 & pid=$!; while wait "$pid"; do sleep 1; done & wait $!; kill "$pid"; wait'),
    1
  );
});
