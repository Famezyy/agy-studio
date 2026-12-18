import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const HERMETIC_STATE = fs.mkdtempSync(path.join(os.tmpdir(), 'maga-auto-compact-wm-test-'));
process.env.ANTI_CLAUDE_STATE_DIR = HERMETIC_STATE;
process.on('exit', () => {
  try {
    fs.rmSync(HERMETIC_STATE, { recursive: true, force: true });
  } catch {}
});

const { DEFAULT_STUDIO_PREFS } = await import('../../core/daemon/prefs-bundle.mjs');
const {
  AUTO_COMPACT_LEASE_TTL_MS,
  AUTO_COMPACT_SETTLE_GRACE_MS,
  AUTO_COMPACT_VERIFY_TIMEOUT_MS,
  AUTO_COMPACT_UNCONFIRMED_BACKOFF_MS,
  claimAutoCompactRequest,
  commitAutoCompactRequest,
  writeAutoCompactRequest,
  readAutoCompactRequest,
  readCompletedCheckpointWatermark,
  readValidCheckpointCount,
  verifyCommittedCompaction,
} = await import('../../core/daemon/services/auto-compact-service.mjs');
const { sweepAutoCompactRequests } = await import('../../core/daemon/services/auto-compact-runner.mjs');
const { extractPlannerResponseTextFromStepPayload, shouldDismissInvalidatedAutoCompactRequest } = await import('../../core/shared/auto-compact-core.mjs');
const {
  evaluateCompactHookEvent,
  findHallucinatedSystemTailIndex,
  readConversationContextSnapshot,
} = await import('../../studio/plugin/maga-auto-compact/hooks/compact-check.mjs');

function encodeVarint(n) {
  const bytes = [];
  let v = Number(n) || 0;
  if (v < 0) v = 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  bytes.push(v & 0x7f);
  return Buffer.from(bytes);
}
const pbVarint = (fieldNo, val) => Buffer.concat([encodeVarint(fieldNo * 8), encodeVarint(val)]);
const pbBytes = (fieldNo, payload) => {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  return Buffer.concat([encodeVarint(fieldNo * 8 + 2), encodeVarint(buf.length), buf]);
};
const encodeGenMeta = ({ inTok = 0, cacheRead = 0, maxCtx = 1_000_000 }) => {
  const usage = Buffer.concat([pbVarint(2, inTok), pbVarint(5, cacheRead)]);
  const chatStart = pbBytes(10, pbVarint(4, maxCtx));
  return pbBytes(1, Buffer.concat([pbBytes(4, usage), pbBytes(9, chatStart)]));
};
const encodePlannerPayload = ({ response = '', modifiedResponse = '', thinking = '' }) => {
  const parts = [];
  if (response) parts.push(pbBytes(1, response));
  if (thinking) parts.push(pbBytes(3, thinking));
  if (modifiedResponse) parts.push(pbBytes(8, modifiedResponse));
  return pbBytes(20, Buffer.concat(parts));
};

function createFixtureDb(conversationsDir, cid, { steps = [] } = {}) {
  fs.mkdirSync(conversationsDir, { recursive: true });
  const dbPath = path.join(conversationsDir, `${cid}.db`);
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE steps (
      idx INTEGER PRIMARY KEY,
      step_type INTEGER NOT NULL DEFAULT 0,
      status INTEGER NOT NULL DEFAULT 0,
      step_payload BLOB
    );
    CREATE TABLE gen_metadata (
      idx INTEGER PRIMARY KEY,
      data BLOB
    );
    CREATE TABLE trajectory_metadata_blob (
      id TEXT PRIMARY KEY DEFAULT 'main',
      data BLOB
    );
  `);
  const insStep = db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)');
  for (const s of steps) {
    insStep.run(s.idx, s.step_type, s.status, s.step_payload || null);
  }
  db.close();
  return dbPath;
}

function makeTempDirs(prefix = 'ac-wm-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const stateDir = path.join(root, 'state');
  const pluginsDir = path.join(root, 'plugins');
  const pluginDataDir = path.join(root, 'plugin-data');
  const requestsDir = path.join(stateDir, 'auto-compact-requests');
  const conversationsDir = path.join(root, 'conversations');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.mkdirSync(pluginDataDir, { recursive: true });
  fs.mkdirSync(requestsDir, { recursive: true });
  fs.mkdirSync(conversationsDir, { recursive: true });
  return {
    root,
    stateDir,
    pluginsDir,
    pluginDataDir,
    requestsDir,
    conversationsDir,
    studioPrefsFile: path.join(stateDir, 'studio-prefs.json'),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

test('high_water invalidation distinguishes active boundaries, transient failures and unknown cursors', () => {
  const dismiss = shouldDismissInvalidatedAutoCompactRequest;
  const high = { kind: 'high_water', lastStepIdx: 0, genIdx: 1 };
  const timer = { ...high, kind: 'long_timer' };
  const advanced = { lastStepIdx: 1, lastGenIdx: 2 };
  for (const reason of ['cascade_running', 'active_child_conversation', 'active_command', 'active_subagent',
    'active_unknown_step', 'planner_running', 'waiting_approval', 'waiting_question', 'waiting_plan_approval',
    'short_timer', 'conditioned_timer', 'cron_imminent', 'running_command']) {
    assert.equal(dismiss(high, { quiet: false, reason }), true, reason);
    assert.equal(dismiss(timer, { quiet: false, reason }, advanced), false, reason);
  }
  for (const reason of ['host_unavailable', 'db_missing', 'db_unreadable', 'summaries_db_unreadable', 'sqlite_unavailable']) {
    assert.equal(dismiss(high, { quiet: false, reason }, advanced), false, reason);
  }
  assert.equal(dismiss(timer, { reason: 'already_compacted' }), true);
  assert.equal(dismiss({ ...high, lastStepIdx: -1, genIdx: 0 }, { quiet: true }, advanced), false);
  assert.equal(dismiss(high, { quiet: true }, { lastStepIdx: 0, lastGenIdx: 1 }), false);
});

test('readConversationContextSnapshot distinguishes valid and completed checkpoints while PreInvocation stays silent', t => {
  const dirs = makeTempDirs();
  t.after(dirs.cleanup);
  const cid = 'conv_checkpoint_status';
  fs.writeFileSync(dirs.studioPrefsFile, JSON.stringify({
    autoCompactMode: 'auto', autoCompactHighWaterPct: 80, autoCompactTriggers: { highWater: true },
  }));
  const file = createFixtureDb(dirs.conversationsDir, cid, { steps: [
    { idx: 1, step_type: 23, status: 0 }, { idx: 2, step_type: 15, status: 3 },
  ] });
  const event = { hookEventName: 'PreInvocation', conversationId: cid };
  for (const status of [0, 1, 2, 4, 3]) {
    const db = new DatabaseSync(file);
    try {
      if (!status) db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(1, encodeGenMeta({ inTok: 900000 }));
      db.prepare('UPDATE steps SET status = ? WHERE idx = 1').run(status);
    } finally { db.close(); }
    const snap = readConversationContextSnapshot(cid, dirs);
    assert.equal(snap.checkpointCount, [1, 2, 3].includes(status) ? 1 : 0);
    assert.equal(snap.completedCheckpointCount, status === 3 ? 1 : 0);
    assert.deepEqual(evaluateCompactHookEvent(event, dirs), {}, `status ${status}`);
  }
});

test('readCompletedCheckpointWatermark handles absent, malformed, active, failed & idx=0 completed checkpoints', () => {
  const dirs = makeTempDirs('ac-wm-read-');
  try {
    const cidMissing = 'ffffffff-1111-4111-8111-111111111101';
    const cidNoSteps = 'ffffffff-1111-4111-8111-111111111102';
    const cidMissingCols = 'ffffffff-1111-4111-8111-111111111103';
    const cidCorrupt = 'ffffffff-1111-4111-8111-111111111104';
    const cidMixed = 'ffffffff-1111-4111-8111-111111111105';
    const cidIdxZero = 'ffffffff-1111-4111-8111-111111111106';

    assert.equal(readCompletedCheckpointWatermark(cidMissing, dirs), null);
    assert.equal(readCompletedCheckpointWatermark('../bad', dirs), null);

    // DB without steps table -> null
    const dbNoSteps = new DatabaseSync(path.join(dirs.conversationsDir, `${cidNoSteps}.db`));
    dbNoSteps.exec('CREATE TABLE other (id INTEGER PRIMARY KEY)');
    dbNoSteps.close();
    assert.equal(readCompletedCheckpointWatermark(cidNoSteps, dirs), null);

    // DB with steps table missing required cols -> null
    const dbMissingCols = new DatabaseSync(path.join(dirs.conversationsDir, `${cidMissingCols}.db`));
    dbMissingCols.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER)');
    dbMissingCols.close();
    assert.equal(readCompletedCheckpointWatermark(cidMissingCols, dirs), null);

    // Corrupt SQLite file -> -1
    fs.writeFileSync(path.join(dirs.conversationsDir, `${cidCorrupt}.db`), 'not a sqlite db');
    assert.equal(readCompletedCheckpointWatermark(cidCorrupt, dirs), -1);

    // Mixed checkpoint statuses: only step_type=23 AND status=3 count toward completed watermark
    createFixtureDb(dirs.conversationsDir, cidMixed, {
      steps: [
        { idx: 2, step_type: 23, status: 3 },
        { idx: 5, step_type: 23, status: 3 },
        { idx: 7, step_type: 23, status: 1 }, // pending
        { idx: 8, step_type: 23, status: 2 }, // running
        { idx: 9, step_type: 23, status: 4 }, // error
        { idx: 10, step_type: 15, status: 3 }, // planner (not checkpoint)
      ],
    });
    assert.deepEqual(readCompletedCheckpointWatermark(cidMixed, dirs), { count: 2, maxIdx: 5 });
    assert.equal(readValidCheckpointCount(cidMixed, dirs), 4); // backward compat: status 1..3

    // idx=0 completed checkpoint preserves maxIdx: 0 (not coerced to -1)
    createFixtureDb(dirs.conversationsDir, cidIdxZero, {
      steps: [{ idx: 0, step_type: 23, status: 3 }],
    });
    assert.deepEqual(readCompletedCheckpointWatermark(cidIdxZero, dirs), { count: 1, maxIdx: 0 });
  } finally {
    dirs.cleanup();
  }
});

test('claim-time checkpoint watermark fixes early-completion race, rejects active/failed checkpoints & verifies normal completion', async () => {
  const dirs = makeTempDirs('ac-wm-verify-');
  try {
    fs.writeFileSync(
      dirs.studioPrefsFile,
      JSON.stringify({
        ...DEFAULT_STUDIO_PREFS,
        autoCompactMode: 'auto',
        autoCompactHighWaterPct: 80,
      })
    );

    // 1. Race fix: claim captures watermark (idx=5) -> compaction completes EARLY (idx=8, status=3) BEFORE commit runs
    const cidRace = 'ffffffff-2222-4222-8222-222222222201';
    createFixtureDb(dirs.conversationsDir, cidRace, {
      steps: [
        { idx: 5, step_type: 23, status: 3 },
        { idx: 6, step_type: 15, status: 3 },
      ],
    });
    const tRace = 40_000_000;
    writeAutoCompactRequest(
      cidRace,
      {
        schema: 2,
        id: 'req_race_early',
        cid: cidRace,
        kind: 'high_water',
        ctxPct: 84,
        genIdx: 12,
        preCommitCpCount: 1,
        autoCount: 0,
        ts: tRace,
        consumed: false,
        dismissed: false,
      },
      { ...dirs, now: tRace }
    );
    const raceClaim = claimAutoCompactRequest({ cascadeId: cidRace, requestId: 'req_race_early' }, { ...dirs, now: tRace + 4000 });
    assert.equal(raceClaim.matched, true);
    const claimedRace = readAutoCompactRequest(cidRace, dirs);
    assert.equal(claimedRace?.preClaimCpWatermark, 5);
    assert.equal(claimedRace?.preClaimCpCount, 1);
    assert.equal(claimedRace?.hasClaimCpBaseline, true);

    // Compaction completes BEFORE commit runs
    const dbRace = new DatabaseSync(path.join(dirs.conversationsDir, `${cidRace}.db`));
    dbRace.prepare('INSERT INTO steps (idx, step_type, status) VALUES (?, 23, 3)').run(8);
    dbRace.close();

    const raceCommit = commitAutoCompactRequest(
      { cascadeId: cidRace, requestId: 'req_race_early', claimToken: raceClaim.claimToken },
      { ...dirs, now: tRace + 5000 }
    );
    assert.equal(raceCommit.matched, true);
    assert.equal(raceCommit.autoCount, 1);
    const committedRace = readAutoCompactRequest(cidRace, dirs);
    assert.equal(committedRace?.verified, true);
    assert.equal(committedRace?.verifiedAt, tRace + 5000);
    assert.equal(committedRace?.preCommitCpCount, 1);
    assert.equal(
      verifyCommittedCompaction(cidRace, { ...dirs, now: tRace + 5000 + AUTO_COMPACT_VERIFY_TIMEOUT_MS + 5000 }).status,
      'skipped'
    );
    assert.equal(readAutoCompactRequest(cidRace, dirs)?.verified, true);
    assert.equal(readAutoCompactRequest(cidRace, dirs)?.autoCount, 1);

    // Also verify runner end-to-end when dispatchCompact finishes compaction before commit runs
    const cidRunnerRace = 'ffffffff-2222-4222-8222-222222222202';
    createFixtureDb(dirs.conversationsDir, cidRunnerRace, {
      steps: [
        { idx: 5, step_type: 23, status: 3 },
        { idx: 6, step_type: 15, status: 3 },
      ],
    });
    writeAutoCompactRequest(
      cidRunnerRace,
      {
        schema: 2,
        id: 'req_runner_race',
        cid: cidRunnerRace,
        kind: 'high_water',
        ctxPct: 86,
        genIdx: 14,
        preCommitCpCount: 1,
        autoCount: 0,
        ts: tRace,
        consumed: false,
        dismissed: false,
      },
      { ...dirs, now: tRace }
    );
    const sweepRace = await sweepAutoCompactRequests({
      ...dirs,
      now: tRace + AUTO_COMPACT_SETTLE_GRACE_MS + 500,
      inspectHostPresence: async () => ({ host: { id: 'h1' }, owned: true, active: true, visible: false, hasVisibleActiveHost: false, probeOk: true }),
      dispatchCompact: async () => {
        const db = new DatabaseSync(path.join(dirs.conversationsDir, `${cidRunnerRace}.db`));
        db.prepare('INSERT INTO steps (idx, step_type, status) VALUES (?, 23, 3)').run(8);
        db.close();
        return { ok: true, value: { ok: true } };
      },
    });
    assert.equal(sweepRace.dispatched, 1);
    assert.equal(readAutoCompactRequest(cidRunnerRace, dirs)?.verified, true);
    assert.equal(readAutoCompactRequest(cidRunnerRace, dirs)?.autoCount, 1);

    // 2. Active-then-failed rejection: status=1 then status=2 stays pending -> status=4 fails into unconfirmed & rolls back autoCount
    const cidFail = 'ffffffff-2222-4222-8222-222222222203';
    createFixtureDb(dirs.conversationsDir, cidFail, {
      steps: [
        { idx: 5, step_type: 23, status: 3 },
        { idx: 6, step_type: 15, status: 3 },
      ],
    });
    const tFail = 50_000_000;
    writeAutoCompactRequest(
      cidFail,
      {
        schema: 2,
        id: 'req_active_fail',
        cid: cidFail,
        kind: 'high_water',
        ctxPct: 85,
        genIdx: 20,
        prevCommittedGenIdx: 10,
        lastCommittedGenIdx: 10,
        preCommitCpCount: 1,
        autoCount: 2,
        ts: tFail,
        consumed: false,
        dismissed: false,
      },
      { ...dirs, now: tFail }
    );
    const failClaim = claimAutoCompactRequest({ cascadeId: cidFail, requestId: 'req_active_fail' }, { ...dirs, now: tFail + 4000 });
    assert.equal(failClaim.matched, true);
    const failCommit = commitAutoCompactRequest(
      { cascadeId: cidFail, requestId: 'req_active_fail', claimToken: failClaim.claimToken },
      { ...dirs, now: tFail + 4000 }
    );
    assert.equal(failCommit.matched, true);
    assert.equal(failCommit.autoCount, 3);
    assert.equal(readAutoCompactRequest(cidFail, dirs)?.verified, false);

    // Checkpoint starts (idx=8, status=1 pending) -> must remain pending
    const dbFail = new DatabaseSync(path.join(dirs.conversationsDir, `${cidFail}.db`));
    dbFail.prepare('INSERT INTO steps (idx, step_type, status) VALUES (?, 23, 1)').run(8);
    assert.equal(verifyCommittedCompaction(cidFail, { ...dirs, now: tFail + 10_000 }).status, 'pending');
    assert.equal(readAutoCompactRequest(cidFail, dirs)?.verified, false);

    // Checkpoint transitions to running (status=2) -> must STILL remain pending
    dbFail.prepare('UPDATE steps SET status = 2 WHERE idx = 8').run();
    assert.equal(verifyCommittedCompaction(cidFail, { ...dirs, now: tFail + 20_000 }).status, 'pending');
    assert.equal(readAutoCompactRequest(cidFail, dirs)?.verified, false);

    // Checkpoint fails (status=4) -> stays pending before deadline, then transitions to unconfirmed & rolls back autoCount
    dbFail.prepare('UPDATE steps SET status = 4 WHERE idx = 8').run();
    dbFail.close();
    assert.equal(verifyCommittedCompaction(cidFail, { ...dirs, now: tFail + 30_000 }).status, 'pending');
    const expireAt = tFail + 4000 + AUTO_COMPACT_VERIFY_TIMEOUT_MS + 1000;
    const unconfRes = verifyCommittedCompaction(cidFail, { ...dirs, now: expireAt });
    assert.equal(unconfRes.status, 'unconfirmed');
    assert.equal(unconfRes.autoCount, 2);
    const afterFail = readAutoCompactRequest(cidFail, dirs);
    assert.equal(afterFail?.verified, 'unconfirmed');
    assert.equal(afterFail?.autoCount, 2);
    assert.equal(afterFail?.lastCommittedGenIdx, 10);
    assert.equal(afterFail?.backoffUntil, expireAt + AUTO_COMPACT_UNCONFIRMED_BACKOFF_MS);

    // 3. Normal completed flow: claim -> commit -> checkpoint completes (idx=8, status=3) -> verify marks verified: true
    const cidOk = 'ffffffff-2222-4222-8222-222222222204';
    createFixtureDb(dirs.conversationsDir, cidOk, {
      steps: [
        { idx: 5, step_type: 23, status: 3 },
        { idx: 6, step_type: 15, status: 3 },
      ],
    });
    const tOk = 60_000_000;
    writeAutoCompactRequest(
      cidOk,
      {
        schema: 2,
        id: 'req_normal_ok',
        cid: cidOk,
        kind: 'high_water',
        ctxPct: 88,
        genIdx: 25,
        preCommitCpCount: 1,
        autoCount: 0,
        ts: tOk,
        consumed: false,
        dismissed: false,
      },
      { ...dirs, now: tOk }
    );
    const okClaim = claimAutoCompactRequest({ cascadeId: cidOk, requestId: 'req_normal_ok' }, { ...dirs, now: tOk + 4000 });
    assert.equal(okClaim.matched, true);
    const okCommit = commitAutoCompactRequest(
      { cascadeId: cidOk, requestId: 'req_normal_ok', claimToken: okClaim.claimToken },
      { ...dirs, now: tOk + 4000 }
    );
    assert.equal(okCommit.matched, true);
    assert.equal(okCommit.verified, false);
    assert.equal(verifyCommittedCompaction(cidOk, { ...dirs, now: tOk + 8000 }).status, 'pending');

    const dbOk = new DatabaseSync(path.join(dirs.conversationsDir, `${cidOk}.db`));
    dbOk.prepare('INSERT INTO steps (idx, step_type, status) VALUES (?, 23, 3)').run(8);
    dbOk.close();

    const okVerify = verifyCommittedCompaction(cidOk, { ...dirs, now: tOk + 12_000 });
    assert.equal(okVerify.status, 'verified');
    assert.equal(okVerify.checkpointCount, 2);
    assert.equal(okVerify.checkpointWatermark, 8);
    const afterOk = readAutoCompactRequest(cidOk, dirs);
    assert.equal(afterOk?.verified, true);
    assert.equal(afterOk?.verifiedAt, tOk + 12_000);
    assert.equal(afterOk?.autoCount, 1);

    // 4. Legacy fallback: pre-upgrade claimed request without preClaimCpWatermark samples at commit & enforces status=3
    const cidLegacy = 'ffffffff-2222-4222-8222-222222222205';
    createFixtureDb(dirs.conversationsDir, cidLegacy, {
      steps: [
        { idx: 5, step_type: 23, status: 3 },
        { idx: 6, step_type: 15, status: 3 },
      ],
    });
    const tLeg = 70_000_000;
    writeAutoCompactRequest(
      cidLegacy,
      {
        schema: 2,
        id: 'req_legacy',
        cid: cidLegacy,
        kind: 'high_water',
        ctxPct: 83,
        genIdx: 30,
        claimToken: 'legacy_tok',
        claimedAt: tLeg,
        claimExpiresAt: tLeg + AUTO_COMPACT_LEASE_TTL_MS,
        ts: tLeg - 4000,
        consumed: false,
        dismissed: false,
      },
      { ...dirs, now: tLeg }
    );
    const legCommit = commitAutoCompactRequest(
      { cascadeId: cidLegacy, requestId: 'req_legacy', claimToken: 'legacy_tok' },
      { ...dirs, now: tLeg + 1000 }
    );
    assert.equal(legCommit.matched, true);
    assert.equal(legCommit.verified, false);
    const dbLeg = new DatabaseSync(path.join(dirs.conversationsDir, `${cidLegacy}.db`));
    dbLeg.prepare('INSERT INTO steps (idx, step_type, status) VALUES (?, 23, 2)').run(8);
    assert.equal(verifyCommittedCompaction(cidLegacy, { ...dirs, now: tLeg + 5000 }).status, 'pending');
    dbLeg.prepare('UPDATE steps SET status = 3 WHERE idx = 8').run();
    dbLeg.close();
    assert.equal(verifyCommittedCompaction(cidLegacy, { ...dirs, now: tLeg + 9000 }).status, 'verified');
  } finally {
    dirs.cleanup();
  }
});

test('extractPlannerResponseTextFromStepPayload respects I12 & readConversationContextSnapshot detects EOS leaks fail-soft', () => {
  const dirs = makeTempDirs('ac-eos-snap-');
  const leakTail =
    'Done with step 1.\n\nuser\nThe following is a <SYSTEM_MESSAGE> not actually sent by the user.\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-10T10:00:00Z';
  const fencedQuote = 'Example envelope:\n```text\nuser\nThe following is a <SYSTEM_MESSAGE> not actually sent by the user.\n```';

  try {
    assert.equal(findHallucinatedSystemTailIndex(leakTail).matched, true);
    assert.equal(findHallucinatedSystemTailIndex(fencedQuote).matched, false);
    // Protobuf extractor: prefers field 8 over 1, falls back to 1, never reads field 3 (CoT — I12)
    assert.equal(extractPlannerResponseTextFromStepPayload(null), '');
    assert.equal(extractPlannerResponseTextFromStepPayload(Buffer.from([0xff, 0xff])), '');
    assert.equal(
      extractPlannerResponseTextFromStepPayload(encodePlannerPayload({ response: 'orig', modifiedResponse: 'mod', thinking: leakTail })),
      'mod'
    );
    assert.equal(extractPlannerResponseTextFromStepPayload(encodePlannerPayload({ response: 'orig', thinking: leakTail })), 'orig');
    assert.equal(extractPlannerResponseTextFromStepPayload(encodePlannerPayload({ thinking: leakTail })), '');

    const writeDbWithGen = (cid, steps) => {
      const dbPath = createFixtureDb(dirs.conversationsDir, cid, { steps });
      const db = new DatabaseSync(dbPath);
      db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(4, encodeGenMeta({ inTok: 120_000, cacheRead: 200_000, maxCtx: 1_000_000 }));
      db.close();
    };

    // 1. Real EOS leak in modifiedResponse
    const cidLeak = 'eeeeeeee-1111-4111-8111-111111111101';
    writeDbWithGen(cidLeak, [{ idx: 1, step_type: 15, status: 3, step_payload: encodePlannerPayload({ modifiedResponse: leakTail }) }]);
    const snapLeak = readConversationContextSnapshot(cidLeak, dirs);
    assert.equal(snapLeak?.eosLeakDetected, true);
    assert.ok((snapLeak?.eosLeakLines || 0) >= 4);
    assert.equal(snapLeak?.ctx, 320_000);
    assert.equal(snapLeak?.ctxPct, 32);

    // 2. Quoted <SYSTEM_MESSAGE> in fenced code block + CoT-only leak -> no false positive
    const cidClean = 'eeeeeeee-1111-4111-8111-111111111102';
    writeDbWithGen(cidClean, [{ idx: 1, step_type: 15, status: 3, step_payload: encodePlannerPayload({ response: fencedQuote, thinking: leakTail }) }]);
    const snapClean = readConversationContextSnapshot(cidClean, dirs);
    assert.equal(snapClean?.eosLeakDetected, false);
    assert.equal(snapClean?.eosLeakLines, 0);

    // 3. Synthetic DB missing step_payload column -> fail-soft without throwing
    const cidNoCol = 'eeeeeeee-1111-4111-8111-111111111103';
    const dbNoCol = new DatabaseSync(path.join(dirs.conversationsDir, `${cidNoCol}.db`));
    dbNoCol.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER); CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);');
    dbNoCol.prepare('INSERT INTO steps (idx, step_type, status) VALUES (0, 15, 3)').run();
    dbNoCol.prepare('INSERT INTO gen_metadata (idx, data) VALUES (1, ?)').run(encodeGenMeta({ inTok: 100_000, cacheRead: 0, maxCtx: 256_000 }));
    dbNoCol.close();
    const snapNoCol = readConversationContextSnapshot(cidNoCol, dirs);
    assert.equal(snapNoCol?.eosLeakDetected, false);
    assert.equal(snapNoCol?.eosLeakLines, 0);
  } finally {
    dirs.cleanup();
  }
});

test('long_timer and high_water share default, legacy, custom and token-only thresholds', t => {
  const dirs = makeTempDirs();
  t.after(dirs.cleanup);
  let counter = 0;
  const run = (prefs, ctxPct, ctx, extra) => {
    const cid = 'threshold_' + ++counter;
    fs.writeFileSync(dirs.studioPrefsFile, JSON.stringify(prefs));
    const ctxSnapshot = { ctxPct, ctx, lastGenIdx: 10, ...extra };
    evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL' },
      { ...dirs, ctxSnapshot });
    return readAutoCompactRequest(cid, dirs)?.kind;
  };
  const wait = { activeTimer: { waitSec: 600, remainingSec: 600, kind: 'timer' }, hasActiveWaitOrWork: true };
  for (const [kind, snapshot] of [['high_water', { hasActiveWaitOrWork: false }], ['long_timer', wait]]) {
    for (const [prefs, threshold] of [
      [{}, 80],
      [{ autoCompactThresholdPct: 50, autoCompactHighWaterPct: 0, autoCompactMinWaitSec: 120 }, 80],
      [{ autoCompactThresholdPct: 50, autoCompactHighWaterPct: 70 }, 70],
    ]) {
      assert.equal(run(prefs, threshold - 1, (threshold - 1) * 2560, snapshot), undefined, kind);
      assert.equal(run(prefs, threshold, threshold * 2560, snapshot), kind);
    }
    const tokenOnly = { autoCompactHighWaterPct: 0, autoCompactHighWaterTokens: 300_000 };
    assert.equal(run(tokenOnly, 90, 299_999, snapshot), undefined);
    assert.equal(run(tokenOnly, 30, 300_000, snapshot), kind);
    assert.equal(run({ ...tokenOnly, autoCompactHighWaterPct: 80 }, 80, 204_800, snapshot), kind);
  }
  assert.equal(run({}, 90, 230400, { ...wait, minScheduleRemainingSec: 359 }), undefined);
  assert.equal(run({}, 90, 230400, { ...wait, minScheduleRemainingSec: 360 }), 'long_timer');
  assert.equal(run({ autoCompactTriggers: { longTimer: false } }, 90, 230400, wait), undefined);
  assert.equal(run({ autoCompactTriggers: { highWater: false } }, 90, 230400, {}), undefined);
});

test('EOS leaks and legacy model requests cannot queue, upgrade or revive compaction', t => {
  const dirs = makeTempDirs();
  t.after(dirs.cleanup);
  const cid = 'conv_eos_cap_test_1';
  const stop = { hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL' };
  const stateFile = path.join(dirs.pluginDataDir, cid + '.json');
  const legacy = { pendingModelRequest: { ts: 10_000_000 }, eosLeakPoisonedCpCount: 2 };
  fs.writeFileSync(stateFile, JSON.stringify(legacy));
  fs.writeFileSync(dirs.studioPrefsFile, JSON.stringify({
    autoCompactMode: 'auto', autoCompactHighWaterPct: 80, autoCompactHighWaterTokens: 300_000,
    autoCompactEosLeakGuard: true, autoCompactTriggers: { longTimer: true, modelRequest: true, highWater: true },
  }));
  const run = (now, extra) => {
    const ctxSnapshot = { ctx: 320_000, limit: 1_000_000, ctxPct: 32, lastGenIdx: 10, checkpointCount: 2, ...extra };
    evaluateCompactHookEvent(stop, { ...dirs, now, ctxSnapshot });
    return readAutoCompactRequest(cid, dirs);
  };
  const leak = { eosLeakDetected: true, eosLeakLines: 6 };
  assert.equal(run(10_001_000, { ...leak, ctx: 90_000, ctxPct: 9 }), null);
  assert.equal(run(10_002_000, { ctx: 100_000, ctxPct: 10 }), null);
  const req = run(10_003_000, {});
  assert.equal(req.kind, 'high_water');
  assert.equal(req.reason, 'Context reached 320k tokens (>= 300k cap, 32%)');
  assert.deepEqual(run(10_004_000, leak), req);
  writeAutoCompactRequest(cid, { ...req, dismissed: true, dismissedAt: 10_005_000 }, { ...dirs, now: 10_005_000 });
  assert.equal(run(10_006_000, leak).dismissed, true);
  assert.equal(run(10_007_000, { ...leak, lastGenIdx: 11, activeTimer: { waitSec: 900 } }).kind, 'long_timer');
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')), legacy);
});
