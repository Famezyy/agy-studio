/**
 * Hermetic regression suite ensuring subagent / child conversations NEVER generate
 * or surface standalone "Pending Review" (`opus-gate-proposals`, `REVISE`/`HOLD` verdicts)
 * or `G>=3` handoff notices, while preserving `.agents/locks.json` guards and active
 * blocking approval/question bubble-up.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const realpathNative = fs.realpathSync.native || fs.realpathSync;

let DatabaseSync = null;
try {
  const req = createRequire(import.meta.url);
  ({ DatabaseSync } = req('node:sqlite'));
} catch {}

const {
  evaluateHookEvent,
  evaluatePreflight,
  isChildConversation: isGateChild,
} = await import(pathToFileURL(path.join(REPO, 'studio', 'plugin', 'maga-opus-gate', 'hooks', 'gate-check.mjs')).href);

const {
  evaluateActionLoopPostToolUse,
  evaluateLocksPreToolUse,
  evaluateStopBoundary,
} = await import(pathToFileURL(path.join(REPO, 'studio', 'plugin', 'maga-anchors', 'hooks', 'anchor-guard.mjs')).href);

const {
  getOpusGateStatus,
  isSubagentConversationFromDb,
} = await import(pathToFileURL(path.join(REPO, 'studio', 'daemon', 'opus-gate-service.mjs')).href);

const { buildDecisionInbox } = await import(
  pathToFileURL(path.join(REPO, 'studio', 'daemon', 'inbox-service.mjs')).href
);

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

test('Hook source exclusion: opus-gate & anchor-guard skip subagents for reviews/handoffs while keeping locks.json protection', { skip: !DatabaseSync }, () => {
  const root = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-subagent-hook-')));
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

  try {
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
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Daemon defense-in-depth: inbox & getOpusGateStatus suppress finished/legacy subagent proposals & verdicts while keeping root reviews & blocking subagent questions', { skip: !DatabaseSync }, async () => {
  const root = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-subagent-inbox-')));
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

  try {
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
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
