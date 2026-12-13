/**
 * Hermetic regression suite for Fleet delegation toggle, subagent review exclusion,
 * and Subagent UX lifecycle / metrics / split-pane auto-follow / kernel routing.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { REPO } from '../helpers/repo.mjs';
import { makeTempDir } from '../helpers/tmp.mjs';
import { parseConversationMetrics } from '../../core/daemon/metrics-db.mjs';
import { createMagaKernel } from '../../studio/core/kernel.mjs';
import { resetBackgroundTaskStatusCache } from '../../studio/daemon/bg-task-status.mjs';
import { buildDecisionInbox } from '../../studio/daemon/inbox-service.mjs';
import { getOpusGateStatus, isSubagentConversationFromDb } from '../../studio/daemon/opus-gate-service.mjs';
import {
  DEFAULT_LLM_SILENT_MS,
  SILENT_CACHE_TTL_MS,
  collectSubagentMetrics,
  resetSubagentMetricsCache,
} from '../../studio/daemon/subagent-metrics.mjs';
import { createSubagentFooterRuntime } from '../../studio/modules/subagent-footer.mjs';
import { buildSubagentMenu, renderSubSpeedPill, renderSubTaskPill } from '../../studio/modules/subagent/pills.mjs';
import {
  collectEnrichedChildren,
  computeLiveTaskState,
  createSubagentLifecycleStore,
  getSubagentDisplayMeta,
  isSubagentChildActive,
} from '../../studio/modules/subagent/state.mjs';
import {
  evaluateActionLoopPostToolUse,
  evaluateLocksPreToolUse,
  evaluateStopBoundary,
} from '../../studio/plugin/maga-anchors/hooks/anchor-guard.mjs';
import {
  evaluateHookEvent,
  evaluatePreflight,
  isChildConversation as isGateChild,
} from '../../studio/plugin/maga-opus-gate/hooks/gate-check.mjs';
import { loadPrefs } from '../../studio/plugin/maga-opus-gate/hooks/lib/quota-probe.mjs';
import { DEFAULT_STUDIO_PREFS, sanitizeStudioPrefs } from '../../studio/shared/prefs-schema.mjs';
import { createStepStreamModule } from '../../user/src/modules/step-stream.mjs';

let DatabaseSync = null;
try {
  const req = createRequire(import.meta.url);
  ({ DatabaseSync } = req('node:sqlite'));
} catch {}

function makeTempDirs(prefix = 'maga-fleet-', t = null) {
  const root = makeTempDir(prefix, t);
  const stateDir = path.join(root, 'state');
  const pluginsDir = path.join(root, 'plugins');
  const proposalsDir = path.join(stateDir, 'opus-gate-proposals');
  const pluginDataDir = path.join(stateDir, 'opus-gate-data');
  const prefsFile = path.join(stateDir, 'studio-prefs.json');
  const quotaStateFile = path.join(stateDir, 'quota-state.json');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(pluginsDir, { recursive: true });
  return {
    root,
    stateDir,
    pluginsDir,
    proposalsDir,
    pluginDataDir,
    prefsFile,
    quotaStateFile,
  };
}

function makeHookOpts(dirs, extra = {}) {
  return {
    stateDir: dirs.stateDir,
    proposalsDir: dirs.proposalsDir,
    pluginDataDir: dirs.pluginDataDir,
    studioPrefsFile: dirs.prefsFile,
    quotaStateFile: dirs.quotaStateFile,
    ...extra,
  };
}

function encodeProtoString(fieldNo, text) {
  const bytes = Buffer.from(String(text || ''), 'utf8');
  const tag = (fieldNo << 3) | 2;
  const lenBytes = [];
  let v = bytes.length;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v > 0) b |= 0x80;
    lenBytes.push(b);
  } while (v > 0);
  return Buffer.concat([Buffer.from([tag]), Buffer.from(lenBytes), bytes]);
}

function createConvDb(conversationsDir, cid, { parentId = '', rootId = '', checkpointCount = 0 } = {}) {
  const dbPath = path.join(conversationsDir, `${cid}.db`);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE trajectory_metadata_blob (data BLOB)');
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER)');
    const parts = [];
    if (parentId) parts.push(encodeProtoString(5, parentId));
    if (rootId) parts.push(encodeProtoString(6, rootId));
    db.prepare('INSERT INTO trajectory_metadata_blob (data) VALUES (?)').run(Buffer.concat(parts));
    for (let i = 0; i < checkpointCount; i += 1) {
      db.prepare('INSERT INTO steps (idx, step_type, status) VALUES (?, 23, 2)').run(i + 1);
    }
  } finally {
    db.close();
  }
}

function encodeVarint(n) {
  const bytes = [];
  let v = BigInt(n);
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v));
  return Buffer.from(bytes);
}

function pbVarint(fieldNum, val) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(val)]);
}

function pbBytes(fieldNum, bufOrStr) {
  const buf = typeof bufOrStr === 'string' ? Buffer.from(bufOrStr, 'utf8') : bufOrStr;
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(buf.length), buf]);
}

function pbTimestamp(sec) {
  return pbVarint(1, Math.floor(sec));
}

function buildRawSummary({ parentId, typeName, role }) {
  const spec = Buffer.concat([
    typeName ? pbBytes(1, typeName) : Buffer.alloc(0),
    role ? pbBytes(2, role) : Buffer.alloc(0),
  ]);
  const meta = Buffer.concat([
    parentId ? pbBytes(5, parentId) : Buffer.alloc(0),
    parentId ? pbBytes(6, parentId) : Buffer.alloc(0),
    pbBytes(8, spec),
  ]);
  return pbBytes(17, meta);
}

function createMinimalConvDb(dbPath, { stepIdx = 1, stepStatus = 3, toolName = '', cmd = '', startedAtSec = 0 } = {}) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
    `);
    const usage = Buffer.concat([pbVarint(2, 1200), pbVarint(3, 400), pbVarint(5, 800)]);
    const chat = Buffer.concat([pbBytes(4, usage), pbBytes(21, 'Gemini 4 Hydrogen (XHigh)')]);
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, pbBytes(1, chat));

    let metaBuf = Buffer.alloc(0);
    if (startedAtSec > 0) {
      metaBuf = Buffer.concat([metaBuf, pbBytes(1, pbTimestamp(startedAtSec))]);
    }
    if (toolName) {
      const tc = Buffer.concat([
        pbBytes(2, toolName),
        pbBytes(3, JSON.stringify(cmd ? { CommandLine: cmd } : {})),
      ]);
      metaBuf = Buffer.concat([metaBuf, pbBytes(4, tc)]);
    }
    db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)').run(
      stepIdx,
      toolName === 'run_command' ? 12 : 15,
      stepStatus,
      metaBuf.length ? metaBuf : null,
      null
    );
  } finally {
    db.close();
  }
}

function withJsdom(html, url, fn) {
  const dom = new JSDOM(html, { url, pretendToBeVisual: true });
  const win = dom.window;
  const keys = [
    'window',
    'document',
    'location',
    'history',
    'localStorage',
    'Node',
    'Element',
    'HTMLElement',
    'Event',
    'CustomEvent',
    'PopStateEvent',
    'MouseEvent',
    'WheelEvent',
    'MutationObserver',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'getComputedStyle',
  ];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const k of keys) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: win[k] });
  }
  globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0);
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
  return Promise.resolve()
    .then(() => fn(win, win.document))
    .finally(() => {
      for (const k of keys) {
        const desc = prev.get(k);
        if (desc) Object.defineProperty(globalThis, k, desc);
        else delete globalThis[k];
      }
      dom.window.close();
    });
}

test('fleetDelegationEnabled defaults ON and suppresses runtime Fleet/Rung-1 delegation nudges immediately when toggled OFF', (t) => {
  assert.equal(DEFAULT_STUDIO_PREFS.fleetDelegationEnabled, true);
  assert.equal(sanitizeStudioPrefs({}).fleetDelegationEnabled, true);
  assert.equal(sanitizeStudioPrefs({ fleetDelegationEnabled: false }).fleetDelegationEnabled, false);

  const dirs = makeTempDirs('fleet-toggle-', t);
  const opts = makeHookOpts(dirs);

  // Default studio-prefs (omitted key) -> fleetDelegationEnabled: true
  fs.writeFileSync(dirs.prefsFile, JSON.stringify({ opusGateMode: 'semi' }), 'utf8');
  assert.equal(loadPrefs(dirs.prefsFile).fleetDelegationEnabled, true);

  const tpExplore = path.join(dirs.root, 'toggle-explore.jsonl');
  const lines = [JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Investigate' })];
  for (let i = 0; i < 8; i += 1) {
    lines.push(
      JSON.stringify({
        step_index: 1 + i * 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        input_tokens: 12000,
        cache_read_tokens: 210000,
        tool_calls: [{ name: 'read_file', args: { Path: `/repo/f${i}.mjs` } }],
      })
    );
    lines.push(JSON.stringify({ step_index: 2 + i * 2, type: 'GENERIC', status: 'DONE', content: 'ok' }));
  }
  fs.writeFileSync(tpExplore, `${lines.join('\n')}\n`, 'utf8');

  // Toggle OFF in studio-prefs.json while maga-fleet/plugin.json still exists on disk
  fs.writeFileSync(
    dirs.prefsFile,
    JSON.stringify({ opusGateMode: 'semi', fleetDelegationEnabled: false }),
    'utf8'
  );
  assert.equal(loadPrefs(dirs.prefsFile).fleetDelegationEnabled, false);

  // 1. PreInvocation exploration & context nudges are suppressed immediately
  const cidOff = 'conv_fleet_toggle_off_1';
  assert.deepEqual(
    evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cidOff, transcriptPath: tpExplore }, opts),
    {}
  );

  // 2. PreToolUse(exit_plan_mode) omits Plan Delegation overwrite when OFF
  const planOff = evaluateHookEvent(
    {
      hookEventName: 'PreToolUse',
      conversationId: cidOff,
      toolCall: {
        name: 'exit_plan_mode',
        args: { Plan: '## Plan\n1. Read codebase\n2. Edit module\n3. Run tests' },
      },
    },
    opts
  );
  assert.deepEqual(planOff, { decision: 'allow' });

  // 3. Repeated command failures suppress Rung-1 invoke_subagent hint when OFF, while Rung-2 Opus debug proposal at 5x still works
  for (let i = 1; i <= 3; i += 1) {
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cidOff,
        toolCall: { name: 'run_command', args: { CommandLine: 'node --test test/demo.test.mjs' } },
        error: `ERR_TOGGLE_OFF: attempt ${i}`,
      },
      opts
    );
  }
  assert.deepEqual(
    evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cidOff }, opts),
    {},
    'Rung-1 subagent offload hint must stay silent when fleetDelegationEnabled is false'
  );
  for (let i = 4; i <= 5; i += 1) {
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cidOff,
        toolCall: { name: 'run_command', args: { CommandLine: 'node --test test/demo.test.mjs' } },
        error: `ERR_TOGGLE_OFF: attempt ${i}`,
      },
      opts
    );
  }
  assert.equal(
    fs.existsSync(path.join(dirs.proposalsDir, `${cidOff}.json`)),
    true,
    'Rung-2 debug proposal still fires when opusGateMode is semi'
  );

  // 4. Flipping back to ON restores runtime Fleet nudges immediately
  fs.writeFileSync(
    dirs.prefsFile,
    JSON.stringify({ opusGateMode: 'semi', fleetDelegationEnabled: true }),
    'utf8'
  );
  const cidOn = 'conv_fleet_toggle_on_1';
  const onNudge = evaluateHookEvent(
    { hookEventName: 'PreInvocation', conversationId: cidOn, transcriptPath: tpExplore },
    opts
  );
  assert.match(
    onNudge?.injectSteps?.[0]?.systemMessage?.systemMessage || '',
    /\[MAGA Fleet · Context 222k\]/
  );
  // Context pressure consumes the exploration nudge for this user turn.
  const repeat = evaluateHookEvent(
    { hookEventName: 'PreInvocation', conversationId: cidOn, transcriptPath: tpExplore },
    opts
  );
  assert.equal(repeat?.injectSteps?.length || 0, 0);
});

test('Hook source exclusion: opus-gate & anchor-guard skip subagents for reviews/handoffs while keeping locks.json protection', { skip: !DatabaseSync }, (t) => {
  const root = makeTempDir('agy-subagent-hook-', t);
  const stateDir = path.join(root, 'state');
  const conversationsDir = path.join(root, 'conversations');
  const brainDir = path.join(root, 'brain');
  const repoDir = path.join(root, 'repo');
  const proposalsDir = path.join(stateDir, 'opus-gate-proposals');
  const gateDataDir = path.join(stateDir, 'opus-gate-data');
  const anchorDataDir = path.join(stateDir, 'anchors-data');
  for (const d of [stateDir, conversationsDir, brainDir, repoDir, proposalsDir, gateDataDir, anchorDataDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const cidRoot = 'aaaaaaaa-1111-4111-8111-111111111111';
  const cidChildByParent = 'bbbbbbbb-2222-4222-8222-222222222222';
  const cidChildByRoot = 'cccccccc-3333-4333-8333-333333333333';

  fs.writeFileSync(
    path.join(stateDir, 'studio-prefs.json'),
    JSON.stringify({ schema: 2, opusGateMode: 'semi', anchorsMode: 'semi' }),
    'utf8'
  );
  createConvDb(conversationsDir, cidRoot, { parentId: '', rootId: cidRoot, checkpointCount: 3 });
  createConvDb(conversationsDir, cidChildByParent, { parentId: cidRoot, rootId: cidRoot, checkpointCount: 4 });
  createConvDb(conversationsDir, cidChildByRoot, { parentId: '', rootId: cidRoot, checkpointCount: 4 });

  assert.equal(isGateChild(cidRoot, null, { conversationsDir }), false);
  assert.equal(isGateChild(cidChildByParent, null, { conversationsDir }), true);
  assert.equal(isGateChild(cidChildByRoot, null, { conversationsDir }), true);
  assert.equal(isGateChild('dddddddd-4444-4444-8444-444444444444', { parentConversationId: cidRoot }, { conversationsDir }), true);

  const gateOpts = {
    stateDir,
    conversationsDir,
    proposalsDir,
    pluginDataDir: gateDataDir,
    gitSummary: {
      gitRoot: repoDir,
      changedFiles: ['src/auth.mjs', 'src/a.mjs', 'src/b.mjs', 'src/c.mjs'],
      changedLines: 220,
      diffHash: 'hash-sub-1',
    },
    now: 1_760_000_500_000,
  };

  // 1. Subagent plan edit + Stop in semi/auto mode -> writes ZERO proposals and never emits decision:'continue'
  evaluateHookEvent(
    {
      hookEventName: 'PostToolUse',
      conversationId: cidChildByParent,
      cwd: repoDir,
      toolCall: {
        name: 'write_file',
        args: { Path: path.join(repoDir, 'implementation_plan.md'), Content: '# Plan\n' },
      },
    },
    gateOpts
  );
  const stopRes = evaluateHookEvent(
    {
      hookEventName: 'Stop',
      conversationId: cidChildByParent,
      cwd: repoDir,
      terminationReason: 'NO_TOOL_CALL',
    },
    gateOpts
  );
  assert.deepEqual(stopRes, {});
  assert.equal(fs.existsSync(path.join(proposalsDir, `${cidChildByParent}.json`)), false);

  const preflightChild = evaluatePreflight({ kind: 'stop', cid: cidChildByRoot, reason: 'check' }, gateOpts);
  assert.equal(preflightChild.action, 'skip');
  assert.equal(preflightChild.reason, 'subagent_conversation');
  assert.equal(fs.existsSync(path.join(proposalsDir, `${cidChildByRoot}.json`)), false);

  // 2. Root conversation still gets normal plan proposal
  evaluateHookEvent(
    {
      hookEventName: 'PostToolUse',
      conversationId: cidRoot,
      cwd: repoDir,
      toolCall: {
        name: 'write_file',
        args: { Path: path.join(repoDir, 'implementation_plan.md'), Content: '# Root Plan\n' },
      },
    },
    gateOpts
  );
  assert.equal(fs.existsSync(path.join(proposalsDir, `${cidRoot}.json`)), true, 'root chat must still publish proposal');

  // 3. anchor-guard: subagent 3x action_loop does NOT write opus-gate-proposals; Stop G>=3 emits {}
  const anchorOpts = {
    stateDir,
    conversationsDir,
    brainDir,
    pluginDataDir: anchorDataDir,
    opusProposalsDir: proposalsDir,
    lang: 'zh',
  };
  for (let i = 0; i < 4; i += 1) {
    evaluateActionLoopPostToolUse(
      {
        hookEventName: 'PostToolUse',
        conversationId: cidChildByParent,
        cwd: repoDir,
        toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } },
        error: 'Command exited with code 1',
      },
      anchorOpts
    );
  }
  assert.equal(
    fs.existsSync(path.join(proposalsDir, `${cidChildByParent}.json`)),
    false,
    'subagent action_loop must not create opus-gate proposal'
  );
  const anchorStopChild = evaluateStopBoundary(
    { hookEventName: 'Stop', conversationId: cidChildByParent, cwd: repoDir },
    anchorOpts
  );
  assert.deepEqual(anchorStopChild, {}, 'subagent must not emit G>=3 handoff notice');

  // 4. anchor-guard PreToolUse STILL protects .agents/locks.json even for subagents!
  fs.mkdirSync(path.join(repoDir, '.agents'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, '.agents', 'locks.json'),
    JSON.stringify({ lockedFiles: [{ path: 'config/prod.env', quote: 'Frozen' }] }),
    'utf8'
  );
  const lockRes = evaluateLocksPreToolUse(
    {
      hookEventName: 'PreToolUse',
      conversationId: cidChildByParent,
      cwd: repoDir,
      toolCall: { name: 'edit_file', args: { Path: path.join(repoDir, 'config', 'prod.env') } },
    },
    anchorOpts
  );
  assert.equal(lockRes.decision, 'force_ask', 'locks.json PreToolUse guard must remain active for subagents');
});

test('Daemon defense-in-depth: inbox & getOpusGateStatus suppress finished/legacy subagent proposals & verdicts while keeping root reviews & blocking subagent questions', { skip: !DatabaseSync }, async (t) => {
  const root = makeTempDir('agy-subagent-inbox-', t);
  const stateDir = path.join(root, 'state');
  const conversationsDir = path.join(root, 'conversations');
  const brainDir = path.join(root, 'brain');
  const nativeProjectsDir = path.join(root, 'native-projects');
  const convWtDir = path.join(stateDir, 'conv-worktrees');
  const proposalsDir = path.join(stateDir, 'opus-gate-proposals');
  const pluginDataDir = path.join(stateDir, 'opus-gate-data');
  for (const d of [stateDir, conversationsDir, brainDir, nativeProjectsDir, convWtDir, proposalsDir, pluginDataDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const now = 1_760_000_600_000;
  const cidRoot = '11111111-aaaa-4111-8111-111111111111';
  const cidOtherRoot = '66666666-ffff-4666-8666-666666666666';
  const cidFinishedSubInList = '22222222-bbbb-4222-8222-222222222222';
  const cidLegacySubOffList = '33333333-cccc-4333-8333-333333333333';
  const cidSubVerdict = '44444444-dddd-4444-8444-444444444444';
  const cidWaitingSub = '55555555-eeee-4555-8555-555555555555';

  createConvDb(conversationsDir, cidRoot, { parentId: '', rootId: cidRoot });
  createConvDb(conversationsDir, cidLegacySubOffList, { parentId: cidRoot, rootId: cidRoot });
  createConvDb(conversationsDir, cidSubVerdict, { parentId: cidRoot, rootId: cidRoot });

  assert.equal(isSubagentConversationFromDb(cidRoot, { conversationsDir }), false);
  assert.equal(isSubagentConversationFromDb(cidLegacySubOffList, { conversationsDir }), true);

  // Pre-existing proposals on disk: 1 root + 2 finished subagents (one in liveConversations, one omitted from liveConversations)
  for (const [cid, reason] of [
    [cidRoot, 'Root chat ready for review'],
    [cidFinishedSubInList, 'Finished subagent proposal in live list'],
    [cidLegacySubOffList, 'Legacy subagent proposal omitted from live list'],
  ]) {
    fs.writeFileSync(
      path.join(proposalsDir, `${cid}.json`),
      JSON.stringify({ kind: 'stop', reason, diffHash: `dh-${cid.slice(0, 8)}`, ts: now - 30_000, dismissed: false }),
      'utf8'
    );
  }

  // Pre-existing HOLD verdict on a finished subagent
  fs.writeFileSync(
    path.join(pluginDataDir, `${cidSubVerdict}.json`),
    JSON.stringify({ lastVerdict: 'HOLD', lastAuditedAt: now - 60_000, lastReviewerModel: 'opus' }),
    'utf8'
  );

  // getOpusGateStatus hides proposal for subagent (both by DB and by payload hint) while keeping root
  const rootStatus = getOpusGateStatus(
    { cascadeId: cidRoot },
    { stateDir, proposalsDir, conversationsDir, now }
  );
  assert.ok(rootStatus.proposal, 'root conversation proposal must stay visible');

  const subStatusByDb = getOpusGateStatus(
    { cascadeId: cidLegacySubOffList },
    { stateDir, proposalsDir, conversationsDir, now }
  );
  assert.equal(subStatusByDb.proposal, null, 'subagent proposal must be suppressed by DB check');

  const subStatusByHint = getOpusGateStatus(
    { cascadeId: cidFinishedSubInList, parentConversationId: cidRoot },
    { stateDir, proposalsDir, conversationsDir, now }
  );
  assert.equal(subStatusByHint.proposal, null, 'subagent proposal must be suppressed by parentConversationId hint');

  // buildDecisionInbox: ONLY cidRoot appears in `review`; finished subagent proposals & HOLD verdict are suppressed;
  // waiting subagent `ask_question` STILL bubbles up in `question`!
  const liveConversations = [
    { id: cidRoot, title: 'Main Coordinator', status: 'IDLE', lastModifiedTime: now - 5000, waitingSteps: [] },
    { id: cidOtherRoot, title: 'Other Active Parent', status: 'RUNNING', lastModifiedTime: now - 2000, waitingSteps: [] },
    {
      id: cidFinishedSubInList,
      title: 'Finished Parallel Worker',
      parentConversationId: cidRoot,
      status: 'IDLE',
      lastModifiedTime: now - 20_000,
      waitingSteps: [],
    },
    {
      id: cidWaitingSub,
      title: 'Blocked Subagent',
      parentConversationId: cidOtherRoot,
      status: 'WAITING',
      lastModifiedTime: now - 1000,
      waitingSteps: [
        {
          stepIndex: 3,
          toolName: 'ask_question',
          interactionCase: 'askQuestion',
          questions: [{ question: 'Confirm schema?' }],
        },
      ],
    },
  ];

  const inbox = await buildDecisionInbox(
    { liveConversations },
    {
      authorizedDirs: [],
      nativeProjectsDir,
      convWtDir,
      brainDir,
      conversationsDir,
      stateDir,
      proposalsDir,
      pluginDataDir,
      skipGitScan: true,
      now,
    }
  );

  assert.equal(inbox.ok, true);
  const reviews = inbox.items.filter((it) => it.kind === 'review');
  assert.equal(reviews.length, 1, 'only top-level root review should appear; all 3 subagent review items suppressed');
  assert.equal(reviews[0].cid, cidRoot);
  assert.equal(inbox.counts.question, 1, 'waiting subagent blocking question must still bubble up');
  assert.equal(inbox.items.find((it) => it.kind === 'question')?.cid, cidWaitingSub);
});

test('metrics-db extracts subagentSpec.role and lastModifiedMs from raw_summary and prioritizes active/newest children', { skip: !DatabaseSync }, () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sub-metrics-'));
  try {
    const convDir = path.join(rootDir, 'conversations');
    fs.mkdirSync(convDir, { recursive: true });
    const parentId = '11111111-1111-4111-8111-111111111111';
    const kidA = '22222222-2222-4222-8222-222222222222';
    const kidB = '33333333-3333-4333-8333-333333333333';
    createMinimalConvDb(path.join(convDir, `${parentId}.db`));
    createMinimalConvDb(path.join(convDir, `${kidA}.db`));
    createMinimalConvDb(path.join(convDir, `${kidB}.db`));

    const sumDb = new DatabaseSync(path.join(rootDir, 'conversation_summaries.db'));
    try {
      sumDb.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT,
          agent_name TEXT,
          status TEXT,
          not_fully_idle INTEGER,
          killed INTEGER,
          parent_conversation_id TEXT,
          last_modified_time TEXT,
          raw_summary BLOB
        );
      `);
      const ins = sumDb.prepare(`
        INSERT INTO conversation_summaries
        (conversation_id, title, agent_name, status, not_fully_idle, killed, parent_conversation_id, last_modified_time, raw_summary)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      ins.run(
        kidA,
        '',
        'worker',
        'CASCADE_RUN_STATUS_IDLE',
        0,
        0,
        parentId,
        '2026-12-07 15:10:00+00:00',
        buildRawSummary({ parentId, typeName: 'worker', role: 'Tunnel Watchdog Worker' })
      );
      ins.run(
        kidB,
        '',
        'runner',
        'CASCADE_RUN_STATUS_RUNNING',
        1,
        0,
        parentId,
        '2026-12-07 15:30:00+00:00',
        buildRawSummary({ parentId, typeName: 'runner', role: 'MAGA Codex E2E Runner' })
      );
    } finally {
      sumDb.close();
    }

    const parsed = parseConversationMetrics(parentId, convDir);
    assert.ok(parsed && parsed.hasData);
    assert.equal(parsed.stats.children.length, 2);
    assert.equal(parsed.stats.children[0].id, kidB, 'running child sorted first');
    assert.equal(parsed.stats.children[0].role, 'MAGA Codex E2E Runner');
    assert.ok(parsed.stats.children[0].lastModifiedMs > parsed.stats.children[1].lastModifiedMs);
    assert.equal(parsed.stats.children[1].role, 'Tunnel Watchdog Worker');
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('subagent-metrics uses per-step startedAtMs and exact task-<stepIdx>.log without bleed from older task logs', { skip: !DatabaseSync }, () => {
  resetSubagentMetricsCache();
  resetBackgroundTaskStatusCache();
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sub-task-ts-'));
  try {
    const convDir = path.join(rootDir, 'conversations');
    const brainDir = path.join(rootDir, 'brain');
    const cid = '44444444-4444-4444-8444-444444444444';
    const tasksDir = path.join(brainDir, cid, '.system_generated', 'tasks');
    fs.mkdirSync(convDir, { recursive: true });
    fs.mkdirSync(tasksDir, { recursive: true });

    const nowMs = 1_796_660_000_000;
    const oldLogSec = Math.floor((nowMs - 20 * 60_000) / 1000);
    const activeStartSec = Math.floor((nowMs - 25_000) / 1000);
    const activeLogMtimeSec = Math.floor((nowMs - 4_000) / 1000);

    // Older finished command log from 20m ago + current running command at step 115
    const oldLog = path.join(tasksDir, 'task-10.log');
    const curLog = path.join(tasksDir, 'task-115.log');
    fs.writeFileSync(oldLog, 'old finished output\n');
    fs.writeFileSync(curLog, 'running test output\n');
    fs.utimesSync(oldLog, oldLogSec, oldLogSec);
    fs.utimesSync(curLog, activeLogMtimeSec, activeLogMtimeSec);

    const dbPath = path.join(convDir, `${cid}.db`);
    createMinimalConvDb(dbPath, {
      stepIdx: 115,
      stepStatus: 1,
      toolName: 'run_command',
      cmd: 'npm test',
      startedAtSec: activeStartSec,
    });
    fs.utimesSync(dbPath, activeStartSec, activeStartSec);

    const res = collectSubagentMetrics(
      { cascadeId: cid },
      { conversationsDir: convDir, brainDir, summariesDbPath: '', now: nowMs }
    );
    assert.equal(res.ok, true);
    assert.equal(res.state, 'bg-running');
    assert.equal(res.activeBgCount, 1);
    assert.equal(res.bgTasks[0].stepIdx, 115);
    assert.equal(res.bgTasks[0].elapsedMs, 25_000, 'elapsed uses step 115 createdAt instead of 20m-old task-10.log');
    assert.equal(res.bgTasks[0].silentMs, 4_000, 'silent uses task-115.log mtime');
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('subagent lifecycle immediately retires completed children and keeps history collapsed in menu', () => {
  const now = 1_800_000_000_000;
  const store = createSubagentLifecycleStore();
  const children = collectEnrichedChildren('parent-1', {
    metricsPayload: {
      cascadeId: 'parent-1',
      stats: {
        children: [
          { id: 'c-run', role: 'E2E Runner', agentName: 'runner', running: true, calls: 5, outTok: 900, lastModifiedMs: now - 5_000 },
          { id: 'c-fresh', role: 'Plugin Worker', agentName: 'worker', running: false, calls: 4, outTok: 600, lastModifiedMs: now - 1_000 },
          { id: 'c-old', role: 'Ancient Scout', agentName: 'scout', running: false, calls: 3, outTok: 200, lastModifiedMs: now - 25 * 60_000 },
          { id: 'c-swarm', role: 'Swarm Worker (review-opus)', agentName: 'review-opus', running: false, killed: true, calls: 2, outTok: 300, lastModifiedMs: now - 10_000 },
        ],
      },
    },
    now,
  });

  assert.deepEqual(getSubagentDisplayMeta(children.find((c) => c.id === 'c-fresh')), {
    primary: 'Plugin Worker',
    tag: 'worker',
    full: 'Plugin Worker (worker)',
  });
  assert.deepEqual(getSubagentDisplayMeta(children.find((c) => c.id === 'c-swarm')), {
    primary: 'review-opus',
    tag: 'swarm',
    full: 'Swarm Worker (review-opus)',
  });

  const c1 = store.classify(children, { auxOpen: false, activeTabId: '' });
  assert.equal(c1.shouldShowMainPill, true);
  assert.deepEqual(c1.active.map((c) => c.id), ['c-run']);
  assert.deepEqual(c1.unreadDone, []);
  assert.deepEqual(c1.relevant.map((c) => c.id), ['c-run']);
  assert.equal(c1.history.length, 3, 'freshly completed, aged-out, and killed children move immediately into collapsed history');

  const menuDom = new JSDOM('<!doctype html><html><body></body></html>');
  const menuDoc = menuDom.window.document;
  try {
    const collapsedHost = menuDoc.createElement('div');
    collapsedHost.appendChild(buildSubagentMenu({ ...c1, showHistory: false, doc: menuDoc }));
    assert.match(collapsedHost.textContent || '', /E2E Runner/);
    assert.equal((collapsedHost.textContent || '').includes('Plugin Worker'), false, 'completed child stays hidden in history until expanded');
    assert.equal(collapsedHost.querySelector('[data-agy-sub-clear-done="1"]'), null);
    assert.ok(collapsedHost.querySelector('[data-agy-toggle-sub-history="1"]'));
    assert.equal((collapsedHost.textContent || '').includes('Ancient Scout'), false, 'history rows stay hidden until expanded');

    const expandedHost = menuDoc.createElement('div');
    expandedHost.appendChild(buildSubagentMenu({ ...c1, showHistory: true, doc: menuDoc }));
    assert.match(expandedHost.textContent || '', /Plugin Worker/);
    assert.match(expandedHost.textContent || '', /Ancient Scout/);
  } finally {
    menuDom.window.close();
  }

  // Once the last active child finishes, main pill exits immediately (even if a completed child is open in split pane)
  const onlyDone = children.map((c) => (c.id === 'c-run' ? { ...c, running: false, state: 'done' } : c));
  const cOpen = store.classify(onlyDone, { auxOpen: true, activeTabId: 'c-fresh' });
  assert.equal(cOpen.shouldShowMainPill, false, 'main pill exits immediately when no subagent is active');
  assert.deepEqual(cOpen.relevant, []);

  const cClosed = store.classify(onlyDone, { auxOpen: false, activeTabId: '' });
  assert.equal(cClosed.shouldShowMainPill, false);
});

test('subagent split-pane auto-follow re-engages .agy-scroll-bottom unless user scrolled up, and Overview div[data-testid="subagent-node"] hands off cleanly', async () => {
  await withJsdom(
    `<!doctype html><html><body>
      <button data-testid="toggle-overview-panel" aria-pressed="true"></button>
      <button data-testid="toggle-aux-sidebar" aria-expanded="false"></button>
      <div data-testid="overview-panel-host">
        <div data-testid="overview-panel">
          <div data-testid="subagent-node" data-cascade-id="sub-live-1">MAGA Codex Runner</div>
        </div>
      </div>
      <div data-testid="aux-pane-split">
        <div></div><div></div>
        <div>
          <div data-testid="subagent-tab-conversation" data-cascade-id="sub-live-1">
            <div data-autoscroll-overlay-host="true">
              <div data-testid="autoscroll-viewport"></div>
              <button class="agy-scroll-bottom opacity-100" aria-hidden="false"></button>
            </div>
          </div>
          <div data-testid="subagent-tab-composer">
            <div class="agy-composer-footer"><div><button></button></div><div></div></div>
          </div>
        </div>
      </div>
    </body></html>`,
    'http://127.0.0.1/c/parent-live?tab=subagent_convo__sub-live-1',
    async (win, doc) => {
      const ovBtn = doc.querySelector('[data-testid="toggle-overview-panel"]');
      const auxBtn = doc.querySelector('[data-testid="toggle-aux-sidebar"]');
      const ovPanel = doc.querySelector('[data-testid="overview-panel"]');
      const ovSubNode = doc.querySelector('div[data-testid="subagent-node"]');
      const scrollBtn = doc.querySelector('.agy-scroll-bottom');
      const vp = doc.querySelector('[data-testid="autoscroll-viewport"]');

      let scrollBottomClicks = 0;
      scrollBtn.addEventListener('click', () => {
        scrollBottomClicks += 1;
        scrollBtn.setAttribute('aria-hidden', 'true');
        scrollBtn.className = 'agy-scroll-bottom opacity-0 pointer-events-none';
      });
      // Clicking overview toggle unmounts overview panel (simulating React unmount on close!)
      ovBtn.addEventListener('click', () => {
        const next = ovBtn.getAttribute('aria-pressed') !== 'true';
        ovBtn.setAttribute('aria-pressed', next ? 'true' : 'false');
        if (!next) ovPanel.remove();
      });
      auxBtn.addEventListener('click', () => {
        const next = auxBtn.getAttribute('aria-expanded') !== 'true';
        auxBtn.setAttribute('aria-expanded', next ? 'true' : 'false');
      });

      win.__agProjectCall = async () => ({
        ok: true,
        hasData: true,
        state: 'bg-running',
        running: true,
        llmRunning: false,
        activeBgCount: 1,
        silentMs: 2000,
        bgTasks: [{ stepIdx: 12, toolName: 'run_command', detail: 'npm test', elapsedMs: 10000, silentMs: 2000, effectiveStaleMs: 180000, isStale: false }],
      });

      const rt = createSubagentFooterRuntime({
        motionThemes: () => ({ dotColorFor: () => '#4F46E5' }),
        shortenModelName: (s) => s,
        shortenEffortBadge: (s) => s,
        studioPrefs: { get: () => ({ subagentFooterEnabled: true, motionLevel: 'off' }), subscribe: () => () => {} },
      });
      try {
        rt.sync();
        await new Promise((r) => setTimeout(r, 20));

        // Verify Overview div[data-testid="subagent-node"] received bg-running highlight & tooltip
        assert.equal(ovSubNode.getAttribute('data-agy-sub-node-state'), 'bg-running');
        assert.match(ovSubNode.getAttribute('title') || '', /npm test/);

        // Click Overview div[data-testid="subagent-node"]: Phase 1 unmounts Overview, Phase 2 still opens aux split-pane!
        ovSubNode.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }));
        assert.equal(ovBtn.getAttribute('aria-pressed'), 'false', 'Overview closes immediately');
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(auxBtn.getAttribute('aria-expanded'), 'true', 'Aux opens via fallback performOpenSubagent even though Overview node unmounted');
        assert.ok(scrollBottomClicks >= 1, 'Auto-follow clicks visible .agy-scroll-bottom when user has not scrolled up');

        // Clicking an inner button inside viewport does NOT detach auto-follow
        const innerBtn = doc.createElement('button');
        vp.appendChild(innerBtn);
        innerBtn.dispatchEvent(new win.Event('pointerdown', { bubbles: true }));
        scrollBtn.setAttribute('aria-hidden', 'false');
        scrollBtn.className = 'agy-scroll-bottom opacity-100';
        await new Promise((r) => setTimeout(r, 190));
        const beforeInner = scrollBottomClicks;
        rt.sync();
        assert.equal(scrollBottomClicks, beforeInner + 1, 'Clicking inner content button must not break auto-follow');

        // Now user scrolls UP -> auto-follow must yield and NOT click .agy-scroll-bottom again
        const beforeDetach = scrollBottomClicks;
        vp.dispatchEvent(new win.WheelEvent('wheel', { deltaY: -120, bubbles: true }));
        scrollBtn.setAttribute('aria-hidden', 'false');
        scrollBtn.className = 'agy-scroll-bottom opacity-100';
        rt.sync();
        assert.equal(scrollBottomClicks, beforeDetach, 'Auto-follow yields after user scrolls up');

        // User clicks .agy-scroll-bottom -> auto-follow resumes
        scrollBtn.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
        assert.equal(scrollBottomClicks, beforeDetach + 1);
        scrollBtn.setAttribute('aria-hidden', 'false');
        scrollBtn.className = 'agy-scroll-bottom opacity-100';
        rt.sync();
        assert.equal(scrollBottomClicks, beforeDetach + 2, 'Auto-follow resumes after user returns to bottom');

        // Verify renderSubTaskPill ticks smoothly with liveDeltaMs and promotes stale
        const taskEl = doc.createElement('span');
        const taskData = {
          activeBgCount: 1,
          state: 'bg-running',
          bgTasks: [{ elapsedMs: 10_000, silentMs: 175_000, effectiveStaleMs: 180_000, isStale: false, detail: 'pytest' }],
        };
        renderSubTaskPill(taskEl, taskData, { liveDeltaMs: 3_000 });
        assert.match(taskEl.innerHTML, /0:13/);
        assert.equal(taskEl.getAttribute('data-agy-task-state'), 'running');
        renderSubTaskPill(taskEl, taskData, { liveDeltaMs: 6_000 });
        assert.match(taskEl.innerHTML, /0:16/);
        assert.equal(taskEl.getAttribute('data-agy-task-state'), 'stale');
      } finally {
        rt.dispose();
      }
    }
  );
});

test('MagaKernel routes subagent-tab-conversation mutations to subagent+stream, and step-stream protects active subagent collapsibles', async () => {
  await withJsdom(
    `<!doctype html><html><body>
      <div data-testid="subagent-tab-conversation" data-agy-sub-active="1">
        <div>
          <button data-testid="worked-for-collapsible" aria-expanded="true"><span>Worked for 12s</span></button>
          <div>
            <button data-testid="tool-group-collapsible" aria-expanded="true"><span>Running command</span></button>
            <div><span>output</span></div>
          </div>
        </div>
      </div>
      <div data-testid="subagent-tab-composer"><div class="agy-composer-footer"></div></div>
    </body></html>`,
    'http://127.0.0.1/c/conv-sub-stream',
    async (win, doc) => {
      const subConv = doc.querySelector('[data-testid="subagent-tab-conversation"]');
      const workedBtn = doc.querySelector('[data-testid="worked-for-collapsible"]');
      const toolBtn = doc.querySelector('[data-testid="tool-group-collapsible"]');

      // Attach React fiber with status=8 (GENERATING) on tool group
      toolBtn.__reactFiber$test = { memoizedProps: { steps: [{ status: 8 }] }, return: null };

      let workedClicks = 0;
      let toolClicks = 0;
      workedBtn.addEventListener('click', () => {
        workedClicks += 1;
        workedBtn.setAttribute('aria-expanded', workedBtn.getAttribute('aria-expanded') === 'true' ? 'false' : 'true');
      });
      toolBtn.addEventListener('click', () => {
        toolClicks += 1;
        toolBtn.setAttribute('aria-expanded', toolBtn.getAttribute('aria-expanded') === 'true' ? 'false' : 'true');
      });

      const rtStub = {
        FEAT: { stepUnfold: true, collapseAnim: false, runningTimer: false, codeFold: false },
        L: (_zh, en) => en,
        frame: (cb) => setTimeout(cb, 0),
        state: { disposed: false },
        setLeafText: (el, txt) => { el.textContent = txt; },
        syncAttrTargetSet: () => {},
        isTrustedClick: () => false,
      };
      const stepStream = createStepStreamModule(rtStub);
      stepStream.sync();
      assert.equal(workedClicks, 0, 'Active subagent worked-for-collapsible must not auto-collapse');
      assert.equal(toolClicks, 0, 'Status=8 (GENERATING) tool-group-collapsible must not auto-collapse');
      stepStream.dispose();

      // Verify MagaKernel routes subagent-tab-conversation childList mutations to subagent + stream (not composer)
      const kernel = createMagaKernel({ minStreamSyncGapMs: 5 });
      const seenTopics = [];
      kernel.register({
        id: 'probe',
        topics: ['stream', 'subagent', 'composer'],
        write: (snap) => seenTopics.push(Array.from(snap.topics).sort().join(',')),
      });
      kernel.start();
      seenTopics.length = 0;

      const msg = doc.createElement('div');
      msg.textContent = 'step update';
      subConv.appendChild(msg);
      const deadline = Date.now() + 300;
      while (seenTopics.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.ok(
        seenTopics.some((t) => t.includes('stream') && t.includes('subagent') && !t.includes('composer')),
        `Expected subagent+stream without composer, got: ${JSON.stringify(seenTopics)}`
      );
      kernel.dispose();
    }
  );
});

test('overview-panel.css aligns native collapsible sections (Artifacts, Subagents, Background tasks) with .ag-ov-card headers without :has()', () => {
  const css = fs.readFileSync(path.join(REPO, 'studio', 'styles', 'overview-panel.css'), 'utf8');
  assert.equal(css.includes(':has('), false, 'overview-panel.css must contain zero :has() selectors');
  assert.match(css, /:is\(\[data-ag-ov-native-artifact="1"\], \[data-ag-ov-native-tail="1"\]:not\(:empty\)\) > button\[aria-expanded\]:first-child \{/);
  assert.match(css, /> button\[aria-expanded\]:first-child > svg \{\s*order: -1 !important;/);
  assert.match(css, /> button\[aria-expanded\]:first-child > span:nth-of-type\(2\) \{\s*order: 1 !important;\s*margin-left: auto !important;/);
  assert.match(css, /> button\[aria-expanded="true"\] \+ div \{\s*border-top: 1px solid var\(--ag-ov-border\) !important;/);
  assert.match(css, /> button\[aria-expanded\]:not\(:first-child\) \{/);
  // Prevent flex-column scroll container from crushing overflow:hidden native cards to 0px/2px height
  assert.match(css, /\[data-ag-ov-native-artifact="1"\] \{\s*order: 1;\s*flex-shrink: 0;/);
  assert.match(css, /\[data-ag-ov-native-tail="1"\]:not\(:empty\) \{\s*order: 3;\s*flex-shrink: 0;/);
  assert.match(css, /> div\.divide-y > :not\(\[data-ag-ov-native-artifact="1"\]\):not\(\[data-ag-ov-native-tail="1"\]\)/);
});

test('collectSubagentMetrics expires llmRunning cache on unchanged DB/WAL stamp, transitions to silent/done at >=15m, and recovers when DB/WAL advances', { skip: !DatabaseSync }, (t) => {
  assert.equal(DEFAULT_LLM_SILENT_MS, 15 * 60 * 1000);
  assert.equal(SILENT_CACHE_TTL_MS, 15_000);
  resetSubagentMetricsCache();
  resetBackgroundTaskStatusCache();

  const root = makeTempDir('agy-sub-llm-silent-', t);
  const convDir = path.join(root, 'conversations');
  const brainDir = path.join(root, 'brain');
  const sumDbPath = path.join(root, 'conversation_summaries.db');
  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });

  const cidSilent = '55555555-5555-4555-8555-555555555555';
  const cidCorroborated = '66666666-6666-4666-8666-666666666666';
  const cidMissing = '77777777-7777-4777-8777-777777777777';

  const baseNow = 1_800_000_000_000;
  const dbSilent = path.join(convDir, `${cidSilent}.db`);
  const dbCorroborated = path.join(convDir, `${cidCorroborated}.db`);
  // Latest step status=2 (LLM running), NO bg tasks (step_type=15, no run_command)
  createMinimalConvDb(dbSilent, { stepIdx: 5, stepStatus: 2 });
  createMinimalConvDb(dbCorroborated, { stepIdx: 5, stepStatus: 2 });
  fs.utimesSync(dbSilent, new Date(baseNow - 10_000), new Date(baseNow - 10_000));
  fs.utimesSync(dbCorroborated, new Date(baseNow - 10_000), new Date(baseNow - 10_000));

  const sumDb = new DatabaseSync(sumDbPath);
  try {
    sumDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        status TEXT,
        not_fully_idle INTEGER,
        killed INTEGER
      );
    `);
    sumDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)').run(cidSilent, 'CASCADE_RUN_STATUS_RUNNING', 1, 0);
    sumDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)').run(cidCorroborated, 'CASCADE_RUN_STATUS_IDLE', 0, 0);
  } finally {
    sumDb.close();
  }

  // Missing DB returns hasData: false
  const missingRes = collectSubagentMetrics(
    { cascadeId: cidMissing },
    { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now: baseNow }
  );
  assert.equal(missingRes.ok, true);
  assert.equal(missingRes.hasData, false);
  assert.equal(missingRes.state, 'done');

  let openCount = 0;
  class CountingDb extends DatabaseSync {
    constructor(loc, opts) {
      openCount += 1;
      super(loc, opts);
    }
  }

  // 1. Initially running (activeBgCount === 0, silent for 10s < 15m)
  const r1 = collectSubagentMetrics(
    { cascadeId: cidSilent },
    { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now: baseNow, DatabaseSyncImpl: CountingDb }
  );
  assert.equal(r1.ok, true);
  assert.equal(r1.hasData, true);
  assert.equal(r1.state, 'running');
  assert.equal(r1.running, true);
  assert.equal(r1.llmRunning, true);
  assert.equal(r1.activeBgCount, 0);
  assert.equal(r1.silentMs, 0);
  assert.equal(r1.lastActivityMs, baseNow - 10_000);
  assert.equal(r1.serverNowMs, baseNow);
  const opensAfterCold = openCount;
  assert.ok(opensAfterCold > 0);

  // 2. Advance fake clock past 15m with UNCHANGED DB/WAL stamp -> cache MUST expire and transition to 'silent' with 0 SQLite re-opens
  const tSilent = baseNow + DEFAULT_LLM_SILENT_MS;
  const r2 = collectSubagentMetrics(
    { cascadeId: cidSilent },
    { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now: tSilent, DatabaseSyncImpl: CountingDb }
  );
  assert.equal(r2.state, 'silent');
  assert.equal(r2.running, false, 'silent must NOT be counted as running');
  assert.equal(r2.llmRunning, false);
  assert.equal(r2.hasData, true);
  assert.equal(r2.silentMs, DEFAULT_LLM_SILENT_MS + 10_000);
  assert.equal(r2.lastActivityMs, baseNow - 10_000);
  assert.equal(r2.serverNowMs, tSilent);
  assert.equal(openCount, opensAfterCold, 'cache expiry on unchanged DB must not re-open SQLite');

  // 3. Within SILENT_CACHE_TTL_MS (15s), returns cached silent value; after >=15s, expires & advances silentMs
  const r2Cached = collectSubagentMetrics(
    { cascadeId: cidSilent },
    { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now: tSilent + 5_000, DatabaseSyncImpl: CountingDb }
  );
  assert.equal(r2Cached.serverNowMs, tSilent, 'silent cache holds within 15s TTL');

  const r2Tick = collectSubagentMetrics(
    { cascadeId: cidSilent },
    { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now: tSilent + SILENT_CACHE_TTL_MS, DatabaseSyncImpl: CountingDb }
  );
  assert.equal(r2Tick.state, 'silent');
  assert.equal(r2Tick.serverNowMs, tSilent + SILENT_CACHE_TTL_MS);
  assert.equal(r2Tick.silentMs, DEFAULT_LLM_SILENT_MS + 10_000 + SILENT_CACHE_TTL_MS);
  assert.equal(openCount, opensAfterCold, 'silent 15s cache refresh on unchanged DB must not re-open SQLite');

  // 4. Recovery: advancing DB mtime immediately recovers to 'running'
  const tRecover = tSilent + 60_000;
  fs.utimesSync(dbSilent, new Date(tRecover - 2_000), new Date(tRecover - 2_000));
  const rRecover = collectSubagentMetrics(
    { cascadeId: cidSilent },
    { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now: tRecover }
  );
  assert.equal(rRecover.state, 'running');
  assert.equal(rRecover.running, true);
  assert.equal(rRecover.llmRunning, true);
  assert.equal(rRecover.silentMs, 0);
  assert.equal(rRecover.lastActivityMs, tRecover - 2_000);

  // 5. Corroborated terminal state: summaries DB says idle + !notFullyIdle -> transitions to 'done' instead of 'silent' at >=15m
  const c1 = collectSubagentMetrics(
    { cascadeId: cidCorroborated },
    { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now: baseNow }
  );
  assert.equal(c1.state, 'running');
  const c2 = collectSubagentMetrics(
    { cascadeId: cidCorroborated },
    { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now: tSilent }
  );
  assert.equal(c2.state, 'done', 'summaries DB idle corroboration retires stuck LLM step to done');
  assert.equal(c2.running, false);
  assert.equal(c2.llmRunning, false);
  assert.equal(c2.silentMs, 0);

  // 6. Custom opts.llmSilentThresholdMs works
  const cCustom = collectSubagentMetrics(
    { cascadeId: cidSilent },
    { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now: tRecover + 40_000, llmSilentThresholdMs: 30_000 }
  );
  assert.equal(cCustom.state, 'silent');
  assert.equal(cCustom.silentMs, 42_000);

  resetSubagentMetricsCache();
  resetBackgroundTaskStatusCache();
});

test('collectEnrichedChildren & lifecycle store enforce daemon authority, wake-after-done guard, unknown hasData fallback, and silent isolation', () => {
  const now = 1_800_000_500_000;
  const parentCid = 'parent-authority-1';

  const reduxSummaries = {
    'c-done-stale-redux': {
      parentConversationId: parentCid,
      status: 'CASCADE_RUN_STATUS_RUNNING',
      notFullyIdle: true,
      lastModifiedTime: now - 30_000,
      trajectoryMetadata: { subagentSpec: { role: 'Stale Redux Worker', typeName: 'worker' } },
    },
    'c-unknown-db': {
      parentConversationId: parentCid,
      status: 'CASCADE_RUN_STATUS_RUNNING',
      notFullyIdle: true,
      lastModifiedTime: now - 5_000,
      trajectoryMetadata: { subagentSpec: { role: 'Fresh Boot Worker', typeName: 'worker' } },
    },
    'c-woken': {
      parentConversationId: parentCid,
      status: 'CASCADE_RUN_STATUS_RUNNING',
      notFullyIdle: true,
      lastModifiedTime: now - 1_000,
      trajectoryMetadata: { subagentSpec: { role: 'Woken Worker', typeName: 'worker' } },
    },
    'c-silent': {
      parentConversationId: parentCid,
      status: 'CASCADE_RUN_STATUS_RUNNING',
      notFullyIdle: true,
      lastModifiedTime: now - 16 * 60_000,
      trajectoryMetadata: { subagentSpec: { role: 'Silent Zombie', typeName: 'worker' } },
    },
    'c-killed': {
      parentConversationId: parentCid,
      status: 'CASCADE_RUN_STATUS_RUNNING',
      killed: true,
      lastModifiedTime: now - 10_000,
      trajectoryMetadata: { subagentSpec: { role: 'Killed Worker', typeName: 'worker' } },
    },
    'c-attn': {
      parentConversationId: parentCid,
      status: 'CASCADE_RUN_STATUS_WAITING',
      waitingSteps: [{ stepIndex: 2 }],
      lastModifiedTime: now - 20 * 60_000,
      trajectoryMetadata: { subagentSpec: { role: 'Waiting Question Worker', typeName: 'worker' } },
    },
    'c-bg': {
      parentConversationId: parentCid,
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: false,
      lastModifiedTime: now - 40_000,
      trajectoryMetadata: { subagentSpec: { role: 'Long BG Runner', typeName: 'runner' } },
    },
  };

  const subCacheByCid = new Map([
    ['c-done-stale-redux', { fetchedAt: now - 2_000, data: { ok: true, hasData: true, state: 'done', running: false, llmRunning: false, activeBgCount: 0, serverNowMs: now - 2_000 } }],
    ['c-unknown-db', { fetchedAt: now - 1_000, data: { ok: true, hasData: false, state: 'done', running: false, llmRunning: false, activeBgCount: 0, serverNowMs: now - 1_000 } }],
    ['c-woken', { fetchedAt: now - 5_000, data: { ok: true, hasData: true, state: 'done', running: false, llmRunning: false, activeBgCount: 0, serverNowMs: now - 5_000 } }],
    ['c-silent', { fetchedAt: now - 3_000, data: { ok: true, hasData: true, state: 'silent', running: false, llmRunning: false, activeBgCount: 0, silentMs: 960_000, serverNowMs: now - 3_000 } }],
    ['c-killed', { fetchedAt: now - 1_000, data: { ok: true, hasData: true, state: 'running', running: true, llmRunning: true, activeBgCount: 0, serverNowMs: now - 1_000 } }],
    ['c-attn', { fetchedAt: now - 1_000, data: { ok: true, hasData: true, state: 'silent', running: false, llmRunning: false, activeBgCount: 0, silentMs: 1_200_000, serverNowMs: now - 1_000 } }],
    ['c-bg', { fetchedAt: now - 2_000, data: { ok: true, hasData: true, state: 'bg-running', running: true, llmRunning: false, activeBgCount: 1, bgTasks: [{ elapsedMs: 60_000, silentMs: 5_000, effectiveStaleMs: 180_000, isStale: false }], serverNowMs: now - 2_000 } }],
  ]);

  const enriched = collectEnrichedChildren(parentCid, { reduxSummaries, subCacheByCid, now });
  const byId = new Map(enriched.map((c) => [c.id, c]));

  // (b) Substantive hasData: true, state: 'done' authoritatively clears stale Redux running: true
  assert.equal(byId.get('c-done-stale-redux').running, false);
  assert.equal(byId.get('c-done-stale-redux').state, 'done');
  assert.equal(isSubagentChildActive(byId.get('c-done-stale-redux')), false);

  // (c) hasData: false preserves Redux running: true (unknown DB)
  assert.equal(byId.get('c-unknown-db').running, true);
  assert.equal(byId.get('c-unknown-db').state, 'running');
  assert.equal(isSubagentChildActive(byId.get('c-unknown-db')), true);

  // (d) Wake-after-done: item.lastModifiedMs (now-1s) > serverNowMs+1s (now-4s) rejects stale cached 'done'
  assert.equal(byId.get('c-woken').running, true);
  assert.equal(byId.get('c-woken').state, 'running');

  // (e) killed, needsAttention, and valid bgTasks are preserved cleanly
  assert.equal(byId.get('c-killed').killed, true);
  assert.equal(byId.get('c-killed').running, false);
  assert.equal(byId.get('c-killed').state, 'killed');
  assert.equal(isSubagentChildActive(byId.get('c-killed')), false);

  assert.equal(byId.get('c-attn').needsAttention, true);
  assert.equal(byId.get('c-attn').state, 'needs-attention');
  assert.equal(byId.get('c-attn').silent, false);
  assert.equal(isSubagentChildActive(byId.get('c-attn')), true);

  assert.equal(byId.get('c-bg').bgRunning, true);
  assert.equal(byId.get('c-bg').running, true);
  assert.equal(byId.get('c-bg').state, 'bg-running');
  assert.equal(byId.get('c-bg').elapsedMs, 62_000);
  assert.equal(isSubagentChildActive(byId.get('c-bg')), true);

  // (f) silent child excluded from active, retains silentMs (+live delta), exposed in classify().silent
  const silentChild = byId.get('c-silent');
  assert.equal(silentChild.running, false);
  assert.equal(silentChild.silent, true);
  assert.equal(silentChild.state, 'silent');
  assert.equal(silentChild.silentMs, 963_000);
  assert.equal(isSubagentChildActive(silentChild), false);

  const liveSilent = computeLiveTaskState({ state: 'silent', silentMs: 900_000, activeBgCount: 0, llmRunning: true }, 4_000);
  assert.equal(liveSilent.isSilent, true);
  assert.equal(liveSilent.isLlm, false);
  assert.equal(liveSilent.stateAttr, 'silent');
  assert.equal(liveSilent.silentMs, 904_000);

  const store = createSubagentLifecycleStore();
  const classified = store.classify(enriched, { auxOpen: false, activeTabId: '' });
  assert.deepEqual(
    classified.active.map((c) => c.id).sort(),
    ['c-attn', 'c-bg', 'c-unknown-db', 'c-woken']
  );
  assert.deepEqual(classified.silent.map((c) => c.id), ['c-silent']);
  assert.equal(classified.history.some((c) => c.id === 'c-silent'), true);

  // Only a silent child -> shouldShowMainPill MUST be false!
  const onlySilent = store.classify([silentChild], { auxOpen: false, activeTabId: '' });
  assert.equal(onlySilent.shouldShowMainPill, false);
  assert.deepEqual(onlySilent.active, []);
  assert.deepEqual(onlySilent.silent.map((c) => c.id), ['c-silent']);

  // UI: menu renders silent row with subtle 'is-ready' dot + 'Silent 16m' (not 'Done' or 'is-alert'); speed pill suppresses fake 'Working…'
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  try {
    const doc = dom.window.document;
    const host = doc.createElement('div');
    host.appendChild(buildSubagentMenu({ ...onlySilent, showHistory: true, doc }));
    const dot = host.querySelector('.agy-sub-menu-dot');
    assert.ok(dot?.classList.contains('is-ready'), 'silent menu dot uses subtle is-ready styling');
    assert.equal(dot?.classList.contains('is-alert'), false);
    assert.match(host.textContent || '', /Silent 16m|静默 16m/);

    const spdEl = doc.createElement('span');
    renderSubSpeedPill(spdEl, { state: 'silent', running: true, llmRunning: false, tps: null, ttft: null });
    assert.equal(spdEl.hidden, true, 'silent state without tps/ttft must stay hidden rather than showing Working…');

    const spdWithTps = doc.createElement('span');
    renderSubSpeedPill(spdWithTps, { state: 'silent', running: true, llmRunning: true, tps: 30, ttft: 1.5 });
    assert.equal(spdWithTps.hidden, false);
    assert.equal(spdWithTps.getAttribute('data-agy-motion'), 'idle', 'silent speed pill stays idle');
  } finally {
    dom.window.close();
  }
});

test('subagent-footer handles silent state cleanly: clears data-agy-sub-active, pauses 1s ticker, and low-frequency refreshes silent children', async () => {
  await withJsdom(
    `<!doctype html><html><body>
      <div id="antigravity.agentSidePanelInputBox">
        <div class="agy-composer-footer"><div><button></button></div><div></div></div>
      </div>
      <button data-testid="toggle-aux-sidebar" aria-expanded="true"></button>
      <div data-testid="aux-pane-split">
        <div></div><div></div>
        <div>
          <div data-testid="subagent-tab-conversation" data-cascade-id="sub-silent-1" data-agy-sub-active="1"></div>
          <div data-testid="subagent-tab-composer">
            <div class="agy-composer-footer"><div><button></button><span class="native-chip">Worker</span></div><div></div></div>
          </div>
        </div>
      </div>
    </body></html>`,
    'http://127.0.0.1/c/parent-silent?tab=subagent_convo__sub-silent-1',
    async (win, doc) => {
      const rpcCalls = [];
      let currentState = 'silent';
      win.__ag_last_metrics = {
        cascadeId: 'parent-silent',
        stats: {
          children: [
            { id: 'sub-silent-1', role: 'Quiet Worker', agentName: 'worker', running: true, lastModifiedMs: Date.now() - 20 * 60_000 },
          ],
        },
      };
      win.__agProjectCall = async (_action, payload) => {
        rpcCalls.push(payload?.cascadeId);
        return {
          ok: true,
          hasData: true,
          modelName: 'Gemini 4',
          state: currentState,
          running: currentState === 'running',
          llmRunning: currentState === 'running',
          activeBgCount: 0,
          silentMs: currentState === 'silent' ? 960_000 : 0,
          serverNowMs: Date.now(),
          bgTasks: [],
        };
      };

      const rt = createSubagentFooterRuntime({
        motionThemes: () => ({ dotColorFor: () => '#4F46E5' }),
        shortenModelName: (s) => s,
        shortenEffortBadge: (s) => s,
        studioPrefs: { get: () => ({ subagentFooterEnabled: true, motionLevel: 'off' }), subscribe: () => () => {} },
      });
      try {
        rt.sync();
        await new Promise((r) => setTimeout(r, 25));

        const subConv = doc.querySelector('[data-testid="subagent-tab-conversation"]');
        assert.equal(subConv.hasAttribute('data-agy-sub-active'), false, 'silent tab clears data-agy-sub-active');
        assert.equal(doc.getElementById('agy-main-subagent-pill'), null, 'main pill hides when only child is silent');

        const callsAfterFirst = rpcCalls.length;
        assert.equal(callsAfterFirst, 1);

        // Rapid re-syncs within 15s TTL must NOT spam RPC for silent child
        rt.sync();
        rt.sync();
        await new Promise((r) => setTimeout(r, 25));
        assert.equal(rpcCalls.length, callsAfterFirst, 'silent child obeys 15s low-frequency refresh TTL');
      } finally {
        rt.dispose();
      }
    }
  );
});
