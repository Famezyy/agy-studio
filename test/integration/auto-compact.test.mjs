import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HERMETIC_STATE = fs.mkdtempSync(path.join(os.tmpdir(), 'maga-auto-compact-test-'));
process.env.ANTI_CLAUDE_STATE_DIR = HERMETIC_STATE;
process.on('exit', () => {
  try {
    fs.rmSync(HERMETIC_STATE, { recursive: true, force: true });
  } catch {}
});

const { DEFAULT_STUDIO_PREFS, sanitizeStudioPrefs } = await import('../../core/daemon/prefs-bundle.mjs');
const { createStudioPrefsRuntime } = await import('../../studio/modules/studio-prefs.mjs');
const {
  AUTO_COMPACT_REQUEST_TTL_MS,
  AUTO_COMPACT_LEASE_TTL_MS,
  AUTO_COMPACT_SETTLE_GRACE_MS,
  AUTO_COMPACT_VERIFY_TIMEOUT_MS,
  AUTO_COMPACT_UNCONFIRMED_BACKOFF_MS,
  syncAutoCompactPlugin,
  isAutoCompactPluginInstalled,
  extractHookNodeBin,
  getAutoCompactStatus,
  claimAutoCompactRequest,
  commitAutoCompactRequest,
  releaseAutoCompactRequest,
  dismissAutoCompactRequest,
  writeAutoCompactRequest,
  readAutoCompactRequest,
  withRequestLock,
  verifyInstalledHookNodeRuntime,
  verifyLiveScheduleStepDecoder,
  classifyQuietBoundary,
  verifyCommittedCompaction,
  handleAutoCompactRpc,
} = await import('../../studio/daemon/auto-compact-service.mjs');
const {
  AUTO_COMPACT_FG_FALLBACK_MS,
  createAutoCompactRunner,
  sweepAutoCompactRequests,
} = await import('../../studio/daemon/auto-compact-runner.mjs');
const { attachedTargets } = await import('../../core/daemon/env.mjs');
const { inspectCascadeHostPresence } = await import('../../core/daemon/host-tap.mjs');
const { createRemoteTapModule } = await import('../../user/src/modules/remote-tap.mjs');
const {
  estimateCronIntervalSec,
  estimateNextCronRemainingSec,
  parseScheduleStepPayload,
  readConversationContextSnapshot,
  evaluateCompactHookEvent,
  requestAutoCompact,
  clearCompactState,
} = await import('../../studio/plugin/maga-auto-compact/hooks/compact-check.mjs');
const { createAutoCompactRuntime } = await import('../../studio/modules/auto-compact.mjs');
const { createAutonomyPillRuntime } = await import('../../studio/modules/autonomy-pill.mjs');
const { buildStudioBundle, buildUserCustomJs } = await import('../../studio/build.mjs');

let JSDOM = null;
try {
  JSDOM = createRequire(process.env.JSDOM_FROM || import.meta.url)('jsdom').JSDOM;
} catch {}
const skipDom = JSDOM ? false : 'jsdom not installed';

/* ---- Minimal Protobuf Wire Encoder for Hermetic SQLite Fixtures ---- */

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

function pbVarint(fieldNo, val) {
  return Buffer.concat([encodeVarint(fieldNo * 8), encodeVarint(val)]);
}

function pbBytes(fieldNo, payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  return Buffer.concat([encodeVarint(fieldNo * 8 + 2), encodeVarint(buf.length), buf]);
}

function encodeScheduleStepPayload(toolName, argsObj) {
  const f4 = Buffer.concat([
    pbBytes(1, 'call_sched_1'),
    pbBytes(2, toolName),
    pbBytes(3, JSON.stringify(argsObj)),
  ]);
  const f5 = pbBytes(4, f4);
  return pbBytes(5, f5);
}

function encodeGenMetadataRow({ inTok = 0, cacheRead = 0, outTok = 100, maxCtx = 256000 }) {
  const usage = Buffer.concat([pbVarint(2, inTok), pbVarint(3, outTok), pbVarint(5, cacheRead)]);
  const ctxWin = pbVarint(4, maxCtx);
  const chatStart = pbBytes(10, ctxWin);
  const chat = Buffer.concat([pbBytes(4, usage), pbBytes(9, chatStart)]);
  return pbBytes(1, chat);
}

function encodeTrajectoryMeta({ parentId = '', rootId = '' }) {
  const parts = [];
  if (parentId) parts.push(pbBytes(5, parentId));
  if (rootId) parts.push(pbBytes(6, rootId));
  return Buffer.concat(parts);
}

function createFixtureDb(conversationsDir, cid, { steps = [], genRows = [], trajMeta = null } = {}) {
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
  const insGen = db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)');
  for (const g of genRows) {
    insGen.run(g.idx, g.data);
  }
  if (trajMeta) {
    db.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)').run('main', trajMeta);
  }
  db.close();
  return dbPath;
}

function makeTempDirs(prefix = 'ac-unit-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const stateDir = path.join(root, 'state');
  const pluginsDir = path.join(root, 'plugins');
  const pluginDataDir = path.join(root, 'plugin-data');
  const requestsDir = path.join(stateDir, 'auto-compact-requests');
  const conversationsDir = path.join(root, 'conversations');
  const userConfigFile = path.join(stateDir, 'user', 'config.json');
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
    userConfigFile,
    studioPrefsFile: path.join(stateDir, 'studio-prefs.json'),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

async function withMockDom(dom, fn) {
  const keys = ['window', 'document', 'location', 'localStorage'];
  const saved = keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
  const assign = (k, val) => {
    try {
      Object.defineProperty(globalThis, k, { value: val, configurable: true, writable: true });
    } catch {}
  };
  assign('window', dom.window);
  assign('document', dom.window.document);
  assign('location', dom.window.location);
  assign('localStorage', dom.window.localStorage);
  try {
    return await fn();
  } finally {
    for (const [k, desc] of saved) {
      if (desc) {
        try {
          Object.defineProperty(globalThis, k, desc);
        } catch {}
      } else {
        try {
          delete globalThis[k];
        } catch {}
      }
    }
    dom.window.close();
  }
}

function tick(ms = 25) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(pred, timeoutMs = 1500, stepMs = 10) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await tick(stepMs);
  }
  return Boolean(pred());
}

test('prefs defaults and sanitization handle Auto-Compact fields and bounds', () => {
  assert.equal(DEFAULT_STUDIO_PREFS.autoCompactMode, 'semi');
  assert.equal(DEFAULT_STUDIO_PREFS.autoCompactThresholdPct, 50);
  assert.equal(DEFAULT_STUDIO_PREFS.autoCompactMinWaitSec, 300);
  assert.equal(DEFAULT_STUDIO_PREFS.autoCompactHighWaterPct, 0);
  assert.deepEqual(DEFAULT_STUDIO_PREFS.autoCompactTriggers, {
    longTimer: true,
    modelRequest: true,
    highWater: false,
  });

  const clean = sanitizeStudioPrefs({
    autoCompactMode: 'bogus',
    autoCompactThresholdPct: 999,
    autoCompactMinWaitSec: 5,
    autoCompactHighWaterPct: 50,
    autoCompactTriggers: { longTimer: false, modelRequest: 'invalid', highWater: true },
  });
  assert.equal(clean.autoCompactMode, 'semi');
  assert.equal(clean.autoCompactThresholdPct, 85);
  assert.equal(clean.autoCompactMinWaitSec, 60);
  assert.equal(clean.autoCompactHighWaterPct, 65);
  assert.deepEqual(clean.autoCompactTriggers, {
    longTimer: false,
    modelRequest: true,
    highWater: true,
  });

  const hwZero = sanitizeStudioPrefs({ autoCompactHighWaterPct: 0 });
  assert.equal(hwZero.autoCompactHighWaterPct, 0);

  const rt = createStudioPrefsRuntime({
    initialPrefs: { autoCompactMode: 'auto', autoCompactThresholdPct: 45, autoCompactHighWaterPct: 80 },
  });
  assert.equal(rt.get().autoCompactMode, 'auto');
  assert.equal(rt.get().autoCompactThresholdPct, 45);
  assert.equal(rt.get().autoCompactHighWaterPct, 80);
  rt.dispose();
});

test('estimateCronIntervalSec handles standard, wrap-around, and invalid cron expressions', () => {
  assert.equal(estimateCronIntervalSec('* * * * *'), 60);
  assert.equal(estimateCronIntervalSec('*/3 * * * *'), 180);
  assert.equal(estimateCronIntervalSec('*/5 * * * *'), 300);
  assert.equal(estimateCronIntervalSec('*/7 * * * *'), 240); // wrap-around 56 -> 60 (4 min)
  assert.equal(estimateCronIntervalSec('*/10 * * * *'), 600);
  assert.equal(estimateCronIntervalSec('0,30 * * * *'), 1800);
  assert.equal(estimateCronIntervalSec('0 * * * *'), 3600);
  assert.equal(estimateCronIntervalSec('0 */2 * * *'), 7200);
  assert.equal(estimateCronIntervalSec('0 9 * * *'), 86400);
  assert.equal(estimateCronIntervalSec('bad cron'), 0);
  assert.equal(estimateCronIntervalSec('75 * * * *'), 0);
  assert.equal(estimateCronIntervalSec(''), 0);
});

test('estimateNextCronRemainingSec computes local next-occurrence seconds accurately', () => {
  const t1054 = new Date(2026, 11, 6, 10, 54, 0, 0).getTime();
  assert.equal(estimateNextCronRemainingSec('0,30 * * * *', t1054), 360);
  const t1055 = new Date(2026, 11, 6, 10, 55, 0, 0).getTime();
  assert.equal(estimateNextCronRemainingSec('0,30 * * * *', t1055), 300);
  const t1100 = new Date(2026, 11, 6, 11, 0, 0, 0).getTime();
  assert.equal(estimateNextCronRemainingSec('0,30 * * * *', t1100), 1800);
  const t2355 = new Date(2026, 11, 6, 23, 55, 0, 0).getTime();
  assert.equal(estimateNextCronRemainingSec('0,30 * * * *', t2355), 300);
  assert.equal(estimateNextCronRemainingSec('bad cron', t1054), 0);
  assert.equal(estimateNextCronRemainingSec('75 * * * *', t1054), 0);
  assert.equal(estimateNextCronRemainingSec('', t1054), 0);
});

test('SQLite decoder reads active schedule timers, child exclusion, checkpoints & malformed blobs fail-safely', () => {
  const dirs = makeTempDirs('ac-sqlite-');
  try {
    // 1. Corrupt step_payload fails safely without throwing
    assert.equal(parseScheduleStepPayload(Buffer.from([0xff, 0xff, 0x00])), null);
    assert.equal(parseScheduleStepPayload(encodeScheduleStepPayload('run_command', { CommandLine: 'ls' })), null);

    // 2. Normal conversation with active 10m timer (case-insensitive keys) + 55% ctx
    const cidMain = '11111111-1111-4111-8111-111111111111';
    createFixtureDb(dirs.conversationsDir, cidMain, {
      steps: [
        { idx: 0, step_type: 14, status: 3 },
        { idx: 1, step_type: 15, status: 3 },
        {
          idx: 2,
          step_type: 132,
          status: 2,
          step_payload: encodeScheduleStepPayload('schedule', {
            durationSeconds: 600,
            timerCondition: 'NEVER',
            prompt: 'Wake up check',
          }),
        },
        { idx: 3, step_type: 15, status: 3 },
      ],
      genRows: [{ idx: 0, data: encodeGenMetadataRow({ inTok: 10_000, cacheRead: 130_800, maxCtx: 256_000 }) }],
      trajMeta: encodeTrajectoryMeta({ rootId: cidMain }),
    });
    const snapMain = readConversationContextSnapshot(cidMain, dirs);
    assert.equal(snapMain?.isChild, false);
    assert.equal(snapMain?.alreadyCompacted, false);
    assert.equal(snapMain?.ctx, 140_800);
    assert.equal(snapMain?.ctxPct, 55);
    assert.equal(snapMain?.activeTimer?.waitSec, 600);
    assert.equal(snapMain?.activeTimer?.kind, 'timer');

    // Verify doctor decoder sees verified schedule rows
    const docCheck = verifyLiveScheduleStepDecoder(dirs.conversationsDir);
    assert.equal(docCheck.status, 'verified');
    assert.ok(docCheck.scheduleRows >= 1);

    // 3. Child conversation excluded by parentId / mismatched rootId
    const cidChild = '22222222-2222-4222-8222-222222222222';
    createFixtureDb(dirs.conversationsDir, cidChild, {
      steps: [
        { idx: 0, step_type: 14, status: 3 },
        {
          idx: 1,
          step_type: 132,
          status: 2,
          step_payload: encodeScheduleStepPayload('schedule', { DurationSeconds: 600 }),
        },
      ],
      genRows: [{ idx: 0, data: encodeGenMetadataRow({ inTok: 150_000, cacheRead: 0, maxCtx: 256_000 }) }],
      trajMeta: encodeTrajectoryMeta({ parentId: cidMain, rootId: cidMain }),
    });
    assert.equal(readConversationContextSnapshot(cidChild, dirs)?.isChild, true);

    // 4. Active CHECKPOINT after lastPlannerIdx -> alreadyCompacted; failed CHECKPOINT (status=4) does NOT block
    const cidCp = '33333333-3333-4333-8333-333333333333';
    createFixtureDb(dirs.conversationsDir, cidCp, {
      steps: [
        { idx: 0, step_type: 14, status: 3 },
        { idx: 1, step_type: 15, status: 3 },
        { idx: 2, step_type: 23, status: 3 },
      ],
      genRows: [{ idx: 0, data: encodeGenMetadataRow({ inTok: 200_000, cacheRead: 0, maxCtx: 256_000 }) }],
    });
    assert.equal(readConversationContextSnapshot(cidCp, dirs)?.alreadyCompacted, true);

    const cidFailedCp = '44444444-4444-4444-8444-444444444444';
    createFixtureDb(dirs.conversationsDir, cidFailedCp, {
      steps: [
        { idx: 0, step_type: 14, status: 3 },
        {
          idx: 1,
          step_type: 132,
          status: 2,
          step_payload: encodeScheduleStepPayload('schedule', { CronExpression: '*/10 * * * *' }),
        },
        { idx: 2, step_type: 15, status: 3 },
        { idx: 3, step_type: 23, status: 4 }, // summarization failed
      ],
      genRows: [{ idx: 0, data: encodeGenMetadataRow({ inTok: 160_000, cacheRead: 0, maxCtx: 256_000 }) }],
    });
    const failedSnap = readConversationContextSnapshot(cidFailedCp, dirs);
    assert.equal(failedSnap?.alreadyCompacted, false);
    assert.equal(failedSnap?.activeTimer?.waitSec, 600);

    // 5. Older recurring cron (idx=1) created BEFORE an earlier CHECKPOINT (idx=3) still applies once new planner work grows context
    const cidRecurring = '55555555-5555-4555-8555-555555555555';
    createFixtureDb(dirs.conversationsDir, cidRecurring, {
      steps: [
        { idx: 0, step_type: 14, status: 3 },
        {
          idx: 1,
          step_type: 132,
          status: 2,
          step_payload: encodeScheduleStepPayload('schedule', { CronExpression: '*/10 * * * *' }),
        },
        { idx: 2, step_type: 15, status: 3 },
        { idx: 3, step_type: 23, status: 3 },
        { idx: 4, step_type: 15, status: 3 },
      ],
      genRows: [{ idx: 0, data: encodeGenMetadataRow({ inTok: 150_000, cacheRead: 0, maxCtx: 256_000 }) }],
    });
    const recSnap = readConversationContextSnapshot(cidRecurring, dirs);
    assert.equal(recSnap?.alreadyCompacted, false);
    assert.equal(recSnap?.activeTimer?.waitSec, 600);
  } finally {
    dirs.cleanup();
  }
});

test('evaluateCompactHookEvent enforces triggers, opus-gate continuation refresh, lease guard, anti-loop & CLI', () => {
  const dirs = makeTempDirs('ac-hook-');
  const cid = 'conv_hook_test_1234';
  const hookOpts = (extra = {}) => ({
    stateDir: dirs.stateDir,
    studioPrefsFile: dirs.studioPrefsFile,
    requestsDir: dirs.requestsDir,
    pluginDataDir: dirs.pluginDataDir,
    conversationsDir: dirs.conversationsDir,
    userConfigFile: dirs.userConfigFile,
    now: 1_000_000,
    ...extra,
  });

  try {
    // 1. Off mode -> no-op
    fs.writeFileSync(dirs.studioPrefsFile, JSON.stringify({ ...DEFAULT_STUDIO_PREFS, autoCompactMode: 'off' }));
    evaluateCompactHookEvent(
      { hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL' },
      hookOpts({
        ctxSnapshot: { isChild: false, alreadyCompacted: false, ctxPct: 75, ctx: 192000, limit: 256000, lastGenIdx: 5, activeTimer: { waitSec: 600, kind: 'timer' } },
      })
    );
    assert.equal(fs.existsSync(path.join(dirs.requestsDir, `${cid}.json`)), false);

    // 2. Short timer or low context -> no-op; child -> no-op
    fs.writeFileSync(dirs.studioPrefsFile, JSON.stringify({ ...DEFAULT_STUDIO_PREFS, autoCompactMode: 'auto' }));
    evaluateCompactHookEvent(
      { hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL' },
      hookOpts({
        ctxSnapshot: { isChild: false, alreadyCompacted: false, ctxPct: 70, ctx: 180000, limit: 256000, lastGenIdx: 5, activeTimer: { waitSec: 120, kind: 'timer' } },
      })
    );
    assert.equal(fs.existsSync(path.join(dirs.requestsDir, `${cid}.json`)), false);

    evaluateCompactHookEvent(
      { hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL' },
      hookOpts({
        ctxSnapshot: { isChild: false, alreadyCompacted: false, ctxPct: 35, ctx: 90000, limit: 256000, lastGenIdx: 5, activeTimer: { waitSec: 600, kind: 'timer' } },
      })
    );
    assert.equal(fs.existsSync(path.join(dirs.requestsDir, `${cid}.json`)), false);

    evaluateCompactHookEvent(
      { hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL' },
      hookOpts({
        ctxSnapshot: { isChild: true, alreadyCompacted: false, ctxPct: 85, ctx: 220000, limit: 256000, lastGenIdx: 5, activeTimer: { waitSec: 600, kind: 'timer' } },
      })
    );
    assert.equal(fs.existsSync(path.join(dirs.requestsDir, `${cid}.json`)), false);

    // 3. Opus Gate Stop #1 followed by continuationActive=true Stop #2 overwrites with fresher genIdx/ctxPct
    evaluateCompactHookEvent(
      { hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL', continuationActive: false },
      hookOpts({
        now: 1_000_000,
        ctxSnapshot: { isChild: false, alreadyCompacted: false, ctxPct: 54, ctx: 138000, limit: 256000, lastGenIdx: 10, activeTimer: { waitSec: 600, kind: 'timer' } },
      })
    );
    const req1 = readAutoCompactRequest(cid, dirs);
    assert.equal(req1?.kind, 'long_timer');
    assert.equal(req1?.genIdx, 10);
    assert.equal(req1?.ctxPct, 54);

    evaluateCompactHookEvent(
      { hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL', continuationActive: true },
      hookOpts({
        now: 1_015_000, // 15s later (< 120s cooldown) during Opus continuation
        ctxSnapshot: { isChild: false, alreadyCompacted: false, ctxPct: 58, ctx: 148000, limit: 256000, lastGenIdx: 14, activeTimer: { waitSec: 600, kind: 'timer' } },
      })
    );
    const req2 = readAutoCompactRequest(cid, dirs);
    assert.equal(req2?.genIdx, 14);
    assert.equal(req2?.ctxPct, 58);

    // 4. Refresh skips when an active claim lease exists (prevents commit CAS mismatch)
    const claim = claimAutoCompactRequest({ cascadeId: cid, requestId: req2.id }, { ...dirs, now: 1_016_000 });
    assert.equal(claim.matched, true);
    evaluateCompactHookEvent(
      { hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL', continuationActive: true },
      hookOpts({
        now: 1_017_000,
        ctxSnapshot: { isChild: false, alreadyCompacted: false, ctxPct: 62, ctx: 158000, limit: 256000, lastGenIdx: 16, activeTimer: { waitSec: 600, kind: 'timer' } },
      })
    );
    assert.equal(readAutoCompactRequest(cid, dirs)?.genIdx, 14);

    // 5. Commit + cooldown blocks duplicate trigger within 120s, then highWater works after cooldown
    commitAutoCompactRequest(
      { cascadeId: cid, requestId: req2.id, claimToken: claim.claimToken },
      { ...dirs, now: 1_018_000 }
    );
    assert.equal(readAutoCompactRequest(cid, dirs)?.consumed, true);

    fs.writeFileSync(
      dirs.studioPrefsFile,
      JSON.stringify({
        ...DEFAULT_STUDIO_PREFS,
        autoCompactMode: 'auto',
        autoCompactHighWaterPct: 80,
        autoCompactTriggers: { longTimer: true, modelRequest: true, highWater: true },
      })
    );
    evaluateCompactHookEvent(
      { hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL' },
      hookOpts({
        now: 1_050_000, // inside 120s cooldown
        ctxSnapshot: { isChild: false, alreadyCompacted: false, ctxPct: 85, ctx: 217000, limit: 256000, lastGenIdx: 20, activeTimer: null },
      })
    );
    assert.equal(readAutoCompactRequest(cid, dirs)?.consumed, true);

    evaluateCompactHookEvent(
      { hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL' },
      hookOpts({
        now: 1_200_000, // past 120s cooldown
        ctxSnapshot: { isChild: false, alreadyCompacted: false, ctxPct: 85, ctx: 217000, limit: 256000, lastGenIdx: 20, activeTimer: null },
      })
    );
    const hwReq = readAutoCompactRequest(cid, dirs);
    assert.equal(hwReq?.kind, 'high_water');
    assert.equal(hwReq?.consumed, false);

    // 6. CLI --request and Stop trigger
    const cidCli = 'conv_cli_req_5678';
    const cliOut = spawnSync(
      process.execPath,
      [
        path.join(REPO, 'studio', 'plugin', 'maga-auto-compact', 'hooks', 'compact-check.mjs'),
        '--request',
        '--cid',
        cidCli,
        '--reason',
        'Phase 1 research finished',
      ],
      {
        env: { ...process.env, ANTI_CLAUDE_STATE_DIR: dirs.stateDir, PLUGIN_DATA: dirs.pluginDataDir },
        encoding: 'utf8',
        timeout: 3000,
      }
    );
    assert.equal(cliOut.status, 0, cliOut.stderr);
    assert.equal(JSON.parse(cliOut.stdout.trim()).action, 'queued');
    evaluateCompactHookEvent(
      { hookEventName: 'Stop', conversationId: cidCli, terminationReason: 'NO_TOOL_CALL' },
      hookOpts({
        now: Date.now(),
        ctxSnapshot: { isChild: false, alreadyCompacted: false, ctxPct: 42, ctx: 108000, limit: 256000, lastGenIdx: 7, activeTimer: null },
      })
    );
    assert.equal(readAutoCompactRequest(cidCli, dirs)?.kind, 'model_request');

    clearCompactState({ cid: cidCli }, dirs);
    assert.equal(readAutoCompactRequest(cidCli, dirs), null);
    assert.equal(requestAutoCompact({ cid: 'bad' }, dirs).ok, false);
  } finally {
    dirs.cleanup();
  }
});

test('auto-compact daemon service handles plugin sync, TTL expiry, and two-phase CAS lease', async () => {
  const dirs = makeTempDirs('ac-svc-');
  const cid = 'conv_svc_lease_999';
  try {
    assert.equal(isAutoCompactPluginInstalled(dirs), false);
    const syncRes = syncAutoCompactPlugin({}, dirs);
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.installed, true);

    const now = 2_000_000;
    writeAutoCompactRequest(
      cid,
      {
        schema: 1,
        id: 'req_abc',
        cid,
        kind: 'long_timer',
        mode: 'auto',
        ctxPct: 60,
        ts: now,
        consumed: false,
        dismissed: false,
      },
      { ...dirs, now }
    );

    const st1 = getAutoCompactStatus({ cascadeId: cid }, { ...dirs, now: now + 1000 });
    assert.equal(st1.request?.id, 'req_abc');

    // Claim blocks concurrent claim & hides from status
    const c1 = claimAutoCompactRequest({ cascadeId: cid, requestId: 'req_abc' }, { ...dirs, now: now + 2000 });
    assert.equal(c1.matched, true);
    assert.ok(c1.claimToken);
    assert.equal(
      claimAutoCompactRequest({ cascadeId: cid, requestId: 'req_abc' }, { ...dirs, now: now + 3000 }).matched,
      false
    );
    assert.equal(getAutoCompactStatus({ cascadeId: cid }, { ...dirs, now: now + 3000 }).request, null);

    // Release unlocks immediately
    assert.equal(
      releaseAutoCompactRequest(
        { cascadeId: cid, requestId: 'req_abc', claimToken: c1.claimToken },
        { ...dirs, now: now + 4000 }
      ).matched,
      true
    );
    assert.equal(getAutoCompactStatus({ cascadeId: cid }, { ...dirs, now: now + 4500 }).request?.id, 'req_abc');

    // Expired 30s lease counts as released
    const c2 = claimAutoCompactRequest({ cascadeId: cid, requestId: 'req_abc' }, { ...dirs, now: now + 5000 });
    assert.equal(c2.matched, true);
    const afterLease = now + 5000 + AUTO_COMPACT_LEASE_TTL_MS + 100;
    assert.equal(getAutoCompactStatus({ cascadeId: cid }, { ...dirs, now: afterLease }).request?.id, 'req_abc');

    // Mismatched claimToken cannot commit
    assert.equal(
      commitAutoCompactRequest(
        { cascadeId: cid, requestId: 'req_abc', claimToken: 'wrong-token' },
        { ...dirs, now: afterLease }
      ).matched,
      false
    );
    assert.equal(
      commitAutoCompactRequest(
        { cascadeId: cid, requestId: 'req_abc', claimToken: c2.claimToken },
        { ...dirs, now: afterLease }
      ).matched,
      true
    );
    assert.equal(getAutoCompactStatus({ cascadeId: cid }, { ...dirs, now: afterLease + 10 }).request, null);

    // TTL > 5min hides request
    writeAutoCompactRequest(
      cid,
      { schema: 1, id: 'req_old', cid, kind: 'long_timer', ctxPct: 60, ts: now, consumed: false, dismissed: false },
      { ...dirs, now }
    );
    assert.equal(
      getAutoCompactStatus({ cascadeId: cid }, { ...dirs, now: now + AUTO_COMPACT_REQUEST_TTL_MS + 1 }).request,
      null
    );

    // Dismiss via RPC
    writeAutoCompactRequest(
      cid,
      { schema: 1, id: 'req_dis', cid, kind: 'long_timer', ctxPct: 60, ts: now, consumed: false, dismissed: false },
      { ...dirs, now }
    );
    const disRes = await handleAutoCompactRpc('dismissAutoCompactRequest', { cascadeId: cid, requestId: 'req_dis' }, dirs);
    assert.equal(disRes.matched, true);
    assert.equal(readAutoCompactRequest(cid, dirs)?.dismissed, true);

    const rmRes = syncAutoCompactPlugin({ remove: true }, dirs);
    assert.equal(rmRes.installed, false);
  } finally {
    dirs.cleanup();
  }
});

test('createAutoCompactRuntime handles auto lease/commit, concurrent draft fallback pill, semi pill & live prefs', { skip: skipDom }, async () => {
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <div data-testid="conversation-view" data-cascade-id="conv-ac-1">
        <div id="antigravity.agentSidePanelInputBox">
          <div data-lexical-editor="true"></div>
          <div class="agy-composer-footer">
            <div><button type="button">+</button></div>
            <div><button data-testid="input-send-button"></button></div>
          </div>
        </div>
      </div>
    </body></html>`,
    { url: 'http://127.0.0.1/c/conv-ac-1' }
  );

  await withMockDom(dom, async () => {
    const rpcLog = [];
    let currentRequest = {
      schema: 1,
      id: 'req_auto_1',
      cid: 'conv-ac-1',
      kind: 'long_timer',
      mode: 'auto',
      ctxPct: 62,
      ts: Date.now(),
    };
    let submitShouldSucceed = true;
    let compactStatus = 'idle';
    let triggerCalls = 0;

    window.__agClaudeUxBridge = {
      detectCompactStatus: () => compactStatus,
      triggerConversationCompact: async (opts) => {
        triggerCalls += 1;
        const ed = document.querySelector('[data-lexical-editor="true"]');
        if (opts?.requireEmptyDraft && (ed?.textContent || '').trim().length > 0) {
          return false;
        }
        return submitShouldSucceed;
      },
    };
    window.__agProjectCall = async (action, payload) => {
      rpcLog.push({ action, payload });
      if (action === 'compact.status.get' || action === 'getAutoCompactStatus') return { ok: true, request: currentRequest };
      if (action === 'compact.request.claim' || action === 'claimAutoCompactRequest') return { ok: true, matched: true, claimToken: 'lease_tok_1' };
      if (action === 'compact.request.commit' || action === 'commitAutoCompactRequest') {
        currentRequest = null;
        return { ok: true, matched: true };
      }
      if (
        action === 'compact.request.release' ||
        action === 'releaseAutoCompactRequest' ||
        action === 'compact.request.dismiss' ||
        action === 'dismissAutoCompactRequest'
      ) {
        if (action === 'compact.request.dismiss' || action === 'dismissAutoCompactRequest') currentRequest = null;
        return { ok: true, matched: true };
      }
      return { ok: true };
    };

    const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { autoCompactMode: 'auto' } });
    let autonomy = null;
    const runtime = createAutoCompactRuntime({
      studioPrefs,
      settleDelayMs: 15,
      retryDelayMs: 0,
      onStateChange: () => autonomy?.sync?.(),
    });
    autonomy = createAutonomyPillRuntime({ studioPrefs, compactController: runtime });
    try {
      // 1. Auto mode executes on turn settle (prevRunning true -> false)
      const box = document.getElementById('antigravity.agentSidePanelInputBox');
      const footer = box.querySelector('.agy-composer-footer');
      const leftGroup = footer.children[0];
      runtime.write(null, { enabled: true, mode: 'auto', cid: 'conv-ac-1', box, footer, leftGroup, running: true, editorEmpty: true, langTag: 'zh' });
      runtime.write(null, { enabled: true, mode: 'auto', cid: 'conv-ac-1', box, footer, leftGroup, running: false, editorEmpty: true, langTag: 'zh' });
      await tick(50);

      assert.equal(triggerCalls, 1);
      assert.ok(rpcLog.some((c) => c.action === 'compact.request.claim' || c.action === 'claimAutoCompactRequest'));
      assert.ok(rpcLog.some((c) => (c.action === 'compact.request.commit' || c.action === 'commitAutoCompactRequest') && c.payload.claimToken === 'lease_tok_1'));
      assert.equal(document.getElementById('agy-auto-compact-pill'), null);
      assert.equal(document.getElementById('agy-autonomy-pill')?.getAttribute('data-state'), 'idle');

      // 2. Concurrent draft typed during claim -> submit returns false -> releases lease & surfaces compact state in unified pill once draft clears
      rpcLog.length = 0;
      currentRequest = {
        schema: 1,
        id: 'req_auto_draft',
        cid: 'conv-ac-1',
        kind: 'long_timer',
        mode: 'auto',
        ctxPct: 68,
        ts: Date.now(),
      };
      const ed = box.querySelector('[data-lexical-editor="true"]');
      window.__agProjectCall = async (action, payload) => {
        rpcLog.push({ action, payload });
        if (action === 'compact.status.get' || action === 'getAutoCompactStatus') return { ok: true, request: currentRequest };
        if (action === 'compact.request.claim' || action === 'claimAutoCompactRequest') {
          ed.textContent = 'user started typing mid-rpc';
          return { ok: true, matched: true, claimToken: 'lease_tok_2' };
        }
        return { ok: true, matched: true };
      };
      ed.textContent = '';
      runtime.write(null, { enabled: true, mode: 'auto', cid: 'conv-ac-1', box, footer, leftGroup, running: true, editorEmpty: true, langTag: 'zh' });
      runtime.write(null, { enabled: true, mode: 'auto', cid: 'conv-ac-1', box, footer, leftGroup, running: false, editorEmpty: true, langTag: 'zh' });
      await tick(50);

      assert.ok(rpcLog.some((c) => (c.action === 'compact.request.release' || c.action === 'releaseAutoCompactRequest') && c.payload.claimToken === 'lease_tok_2'));
      assert.equal(rpcLog.some((c) => c.action === 'compact.request.commit' || c.action === 'commitAutoCompactRequest'), false);
      assert.equal(ed.textContent, 'user started typing mid-rpc');

      ed.textContent = '';
      runtime.sync();
      autonomy.sync();
      const fallbackPill = document.getElementById('agy-autonomy-pill');
      assert.ok(fallbackPill, 'unified autonomy pill should render when auto submit declined');
      assert.equal(fallbackPill.getAttribute('data-maga-own'), '1');
      assert.equal(fallbackPill.getAttribute('data-state'), 'compact');

      // 3. Switching live prefs from auto -> off dismisses request immediately (even though req.mode === 'auto')
      studioPrefs.patch({ autoCompactMode: 'off' });
      await tick(25);
      assert.equal(document.getElementById('agy-autonomy-pill')?.getAttribute('data-state'), 'idle');
      assert.ok(rpcLog.some((c) => c.action === 'compact.request.dismiss' || c.action === 'dismissAutoCompactRequest'));

      // 4. Semi mode surfaces compact cue in unified pill, popover action commits, non-idle detectCompactStatus auto-dismisses
      rpcLog.length = 0;
      studioPrefs.patch({ autoCompactMode: 'semi' });
      currentRequest = {
        schema: 1,
        id: 'req_semi_1',
        cid: 'conv-ac-1',
        kind: 'long_timer',
        mode: 'auto', // stale request snapshot should defer to live 'semi' pref
        ctxPct: 55,
        ts: Date.now(),
      };
      window.__agProjectCall = async (action, payload) => {
        rpcLog.push({ action, payload });
        if (action === 'compact.status.get' || action === 'getAutoCompactStatus') return { ok: true, request: currentRequest };
        if (action === 'compact.request.claim' || action === 'claimAutoCompactRequest') return { ok: true, matched: true, claimToken: 'lease_tok_3' };
        if (action === 'compact.request.commit' || action === 'commitAutoCompactRequest') {
          currentRequest = null;
          return { ok: true, matched: true };
        }
        return { ok: true, matched: true };
      };
      runtime.write(null, { enabled: true, mode: 'semi', cid: 'conv-ac-1', box, footer, leftGroup, running: true, editorEmpty: true, langTag: 'zh' });
      runtime.write(null, { enabled: true, mode: 'semi', cid: 'conv-ac-1', box, footer, leftGroup, running: false, editorEmpty: true, langTag: 'zh' });
      await tick(50);

      const semiPill = document.getElementById('agy-autonomy-pill');
      assert.ok(semiPill);
      assert.equal(semiPill.getAttribute('data-state'), 'compact');
      assert.match(semiPill.textContent, /55%/);
      semiPill.querySelector('.agy-auto-main').click();
      document.querySelector('#agy-autonomy-menu [data-agy-auto-action="compact"]')?.click();
      await tick(30);
      assert.ok(rpcLog.some((c) => (c.action === 'compact.request.commit' || c.action === 'commitAutoCompactRequest') && c.payload.claimToken === 'lease_tok_3'));
      assert.equal(document.getElementById('agy-autonomy-pill')?.getAttribute('data-state'), 'idle');

      // 5. Non-idle detectCompactStatus auto-dismisses stale request without flashing compact state
      rpcLog.length = 0;
      compactStatus = 'compacted';
      currentRequest = { schema: 1, id: 'req_stale_cp', cid: 'conv-ac-1', kind: 'long_timer', ctxPct: 60, ts: Date.now() };
      runtime.write(null, { enabled: true, mode: 'semi', cid: 'conv-ac-1', box, footer, leftGroup, running: true, editorEmpty: true, langTag: 'zh' });
      runtime.write(null, { enabled: true, mode: 'semi', cid: 'conv-ac-1', box, footer, leftGroup, running: false, editorEmpty: true, langTag: 'zh' });
      await tick(50);
      assert.equal(document.getElementById('agy-autonomy-pill')?.getAttribute('data-state'), 'idle');
      assert.ok(rpcLog.some((c) => c.action === 'compact.request.dismiss' || c.action === 'dismissAutoCompactRequest'));
    } finally {
      autonomy.dispose();
      runtime.dispose();
      studioPrefs.dispose();
    }
  });
});

test('user/custom.js bridge triggerConversationCompact protects live drafts and submits plain /compact', { skip: skipDom }, async () => {
  const { code } = await buildUserCustomJs({ writeToRepo: false });
  const testCid = 'a1b2c3d4-1111-4222-8333-444455556666';
  const dom = new JSDOM(
    `<!doctype html><body>
      <div data-testid="conversation-view" data-cascade-id="${testCid}">
        <div id="antigravity.agentSidePanelInputBox">
          <div data-lexical-editor="true"></div>
        </div>
      </div>
    </body>`,
    { runScripts: 'outside-only', url: `http://127.0.0.1/c/${testCid}`, pretendToBeVisual: true }
  );
  const { window } = dom;
  try {
    window.ctx = { modules: {}, onCleanup: () => {} };
    window.eval(code);

    const box = window.document.getElementById('antigravity.agentSidePanelInputBox');
    const submitted = [];
    const slashDef = { title: 'compact', info: { name: 'compact', type: 1 } };
    box.__reactFiber$test = {
      memoizedProps: {
        cascadeId: testCid,
        isRunning: false,
        slashCommandItems: [slashDef],
        handleSubmit: async (items) => {
          submitted.push(items);
        },
      },
      return: null,
    };

    assert.equal(typeof window.__agClaudeUxBridge?.triggerConversationCompact, 'function');
    assert.equal(typeof window.__agClaudeUxBridge?.detectCompactStatus, 'function');

    // Wrong expectedCid rejected
    assert.equal(
      await window.__agClaudeUxBridge.triggerConversationCompact({
        expectedCid: '00000000-0000-4000-8000-000000000000',
        requireEmptyDraft: true,
      }),
      false
    );

    // Non-empty draft rejected synchronously before handleSubmit
    const ed = box.querySelector('[data-lexical-editor="true"]');
    ed.textContent = 'keep my draft!';
    assert.equal(
      await window.__agClaudeUxBridge.triggerConversationCompact({ expectedCid: testCid, requireEmptyDraft: true }),
      false
    );
    assert.equal(submitted.length, 0);

    // Empty draft submits plain '/compact ' (trailing ' ')
    ed.textContent = '';
    assert.equal(
      await window.__agClaudeUxBridge.triggerConversationCompact({ expectedCid: testCid, requireEmptyDraft: true }),
      true
    );
    assert.equal(submitted.length, 1);
    assert.equal(submitted[0][0].chunk.value.scopeItem.value.info.name, 'compact');
    assert.equal(submitted[0][1].chunk.value, ' ');
  } finally {
    window.close();
  }
});

test('buildStudioBundle compiles Auto-Compact runtime & settings L3 without :has() CSS', async () => {
  const bundle = await buildStudioBundle();
  assert.match(bundle.jsBlock, /createAutoCompactRuntime/);
  assert.match(bundle.jsBlock, /stream-auto-compact/);
});

test('Opus P2 regressions: O_EXCL stale lock, commit interleave, resync/retry, pinned node, cooldown, fallback draft & module size', async () => {
  const dirs = makeTempDirs('ac-p2-');
  const cid = 'conv_p2_lock_1234';
  try {
    // 2. Stale O_EXCL lock eviction & hook-vs-commit interleave protection
    const reqFile = path.join(dirs.requestsDir, `${cid}.json`);
    const lockFile = `${reqFile}.lock`;
    fs.writeFileSync(lockFile, '99999:stale\n', 'utf8');
    const oldTime = new Date(Date.now() - 10_000);
    fs.utimesSync(lockFile, oldTime, oldTime);
    let ran = false;
    withRequestLock(reqFile, () => {
      ran = true;
    });
    assert.equal(ran, true);
    assert.equal(fs.existsSync(lockFile), false);

    // Claim req_old, then overwrite with req_new (simulating hook refresh) -> commit for req_old must NOT overwrite req_new
    const now = 3_000_000;
    writeAutoCompactRequest(cid, { schema: 1, id: 'req_old', cid, ts: now, consumed: false, dismissed: false }, { ...dirs, now });
    const claimOld = claimAutoCompactRequest({ cascadeId: cid, requestId: 'req_old' }, { ...dirs, now: now + 100 });
    assert.equal(claimOld.matched, true);
    writeAutoCompactRequest(cid, { schema: 1, id: 'req_new', cid, ts: now + 200, consumed: false, dismissed: false }, { ...dirs, now: now + 200 });
    const commitOld = commitAutoCompactRequest(
      { cascadeId: cid, requestId: 'req_old', claimToken: claimOld.claimToken },
      { ...dirs, now: now + 300 }
    );
    assert.equal(commitOld.matched, false);
    assert.equal(readAutoCompactRequest(cid, dirs)?.id, 'req_new');
    assert.equal(readAutoCompactRequest(cid, dirs)?.consumed, false);

    // 3. syncAutoCompactPlugin pins nodeExecPath in synced hooks.json while keeping source portable
    const customNode = process.execPath;
    const syncRes = syncAutoCompactPlugin({}, { ...dirs, nodeExecPath: customNode });
    assert.equal(syncRes.ok, true);
    const syncedHooks = JSON.parse(fs.readFileSync(path.join(dirs.pluginsDir, 'maga-auto-compact', 'hooks.json'), 'utf8'));
    const repoHooks = JSON.parse(
      fs.readFileSync(path.join(REPO, 'studio', 'plugin', 'maga-auto-compact', 'hooks.json'), 'utf8')
    );
    assert.equal(repoHooks['maga-auto-compact'].Stop[0].command, 'node ./hooks/compact-check.mjs');
    const normNode = (p) => {
      const rp = (fs.realpathSync.native || fs.realpathSync)(p);
      return process.platform === 'win32' ? rp.toLowerCase() : rp;
    };
    assert.equal(normNode(extractHookNodeBin(syncedHooks)), normNode(customNode));
    assert.ok(syncedHooks['maga-auto-compact'].Stop[0].command.endsWith('./hooks/compact-check.mjs'));
    const nodeCheck = verifyInstalledHookNodeRuntime(dirs);
    assert.equal(nodeCheck.ok, true);
    assert.equal(nodeCheck.sqliteSupported, true);

    // 4. requestAutoCompact reports cooldownRemainingSec only after commit (not on intent write)
    fs.writeFileSync(dirs.studioPrefsFile, JSON.stringify({ ...DEFAULT_STUDIO_PREFS, autoCompactMode: 'auto' }));
    evaluateCompactHookEvent(
      { hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL' },
      {
        ...dirs,
        now: 4_000_000,
        ctxSnapshot: { isChild: false, alreadyCompacted: false, ctxPct: 60, ctx: 150000, limit: 256000, lastGenIdx: 12, activeTimer: { waitSec: 600, kind: 'timer' } },
      }
    );
    const qPre = requestAutoCompact({ cid, reason: 'Check pre-commit cooldown' }, { ...dirs, now: 4_010_000 });
    assert.equal(qPre.action, 'queued');
    assert.equal(qPre.cooldownRemainingSec, undefined);
    const writtenReq = readAutoCompactRequest(cid, dirs);
    const qClaim = claimAutoCompactRequest({ cascadeId: cid, requestId: writtenReq.id }, { ...dirs, now: 4_000_000 });
    commitAutoCompactRequest({ cascadeId: cid, requestId: writtenReq.id, claimToken: qClaim.claimToken }, { ...dirs, now: 4_000_000 });
    const qRes = requestAutoCompact({ cid, reason: 'Check cooldown' }, { ...dirs, now: 4_030_000 });
    assert.equal(qRes.action, 'queued');
    assert.equal(qRes.cooldownRemainingSec, 90);
  } finally {
    dirs.cleanup();
  }

  // 5. Frontend resync on refreshed-id claim mismatch & commit retry after submit
  if (!skipDom) {
    const dom = new JSDOM(
      `<!doctype html><html><body>
        <div data-testid="conversation-view" data-cascade-id="conv-p2-ui">
          <div id="antigravity.agentSidePanelInputBox">
            <div data-lexical-editor="true"></div>
            <div class="agy-composer-footer"><div></div><div></div></div>
          </div>
        </div>
      </body></html>`,
      { url: 'http://127.0.0.1/c/conv-p2-ui' }
    );
    await withMockDom(dom, async () => {
      let statusGets = 0;
      let commitCalls = 0;
      let activeReq = { schema: 1, id: 'req_stale_id', cid: 'conv-p2-ui', kind: 'long_timer', ctxPct: 60, ts: Date.now() };
      let triggerCount = 0;

      window.__agClaudeUxBridge = {
        detectCompactStatus: () => 'idle',
        triggerConversationCompact: async () => {
          triggerCount += 1;
          return true;
        },
      };
      window.__agProjectCall = async (action, payload) => {
        if (action === 'compact.status.get' || action === 'getAutoCompactStatus') {
          statusGets += 1;
          return { ok: true, request: activeReq };
        }
        if (action === 'compact.request.claim' || action === 'claimAutoCompactRequest') {
          if (payload.requestId === 'req_stale_id') {
            activeReq = { schema: 1, id: 'req_fresh_id', cid: 'conv-p2-ui', kind: 'long_timer', ctxPct: 65, ts: Date.now() };
            return { ok: true, matched: false };
          }
          return { ok: true, matched: true, claimToken: 'tok_fresh' };
        }
        if (action === 'compact.request.commit' || action === 'commitAutoCompactRequest') {
          commitCalls += 1;
          if (commitCalls === 1) return { ok: true, matched: false }; // fail first, succeed on retry
          activeReq = null;
          return { ok: true, matched: true };
        }
        return { ok: true, matched: true };
      };

      const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { autoCompactMode: 'auto' } });
      const runtime = createAutoCompactRuntime({ studioPrefs, settleDelayMs: 10, retryDelayMs: 0, commitRetryDelayMs: 10 });
      try {
        const box = document.getElementById('antigravity.agentSidePanelInputBox');
        const footer = box.querySelector('.agy-composer-footer');
        runtime.write(null, { enabled: true, mode: 'auto', cid: 'conv-p2-ui', box, footer, leftGroup: footer.children[0], running: true, editorEmpty: true, langTag: 'zh' });
        runtime.write(null, { enabled: true, mode: 'auto', cid: 'conv-p2-ui', box, footer, leftGroup: footer.children[0], running: false, editorEmpty: true, langTag: 'zh' });
        await waitUntil(() => statusGets >= 2 && triggerCount === 1 && commitCalls === 2);

        assert.ok(statusGets >= 2, `expected resync fetchStatus after claim mismatch, got ${statusGets}`);
        assert.equal(triggerCount, 1);
        assert.equal(commitCalls, 2, 'expected commit retry once after initial mismatch');
      } finally {
        runtime.dispose();
        studioPrefs.dispose();
      }
    });

    // 6. Fallback path without inputBoxRef.current.submit leaves composer text clean (no '/compact ' pollution)
    const { code } = await buildUserCustomJs({ writeToRepo: false });
    const testCid = 'b2c3d4e5-2222-4333-8444-555566667777';
    const fbDom = new JSDOM(
      `<!doctype html><body>
        <div data-testid="conversation-view" data-cascade-id="${testCid}">
          <div id="antigravity.agentSidePanelInputBox">
            <div data-lexical-editor="true"></div>
          </div>
        </div>
      </body>`,
      { runScripts: 'outside-only', url: `http://127.0.0.1/c/${testCid}`, pretendToBeVisual: true }
    );
    try {
      const w = fbDom.window;
      w.ctx = { modules: {}, onCleanup: () => {} };
      w.eval(code);
      const box = w.document.getElementById('antigravity.agentSidePanelInputBox');
      const ed = box.querySelector('[data-lexical-editor="true"]');
      box.__reactFiber$fb = {
        memoizedProps: {
          value: {
            inputBoxRef: {
              current: {
                lexicalRef: { current: { getRootElement: () => ed } },
                // submit intentionally missing
              },
            },
          },
        },
        return: null,
      };
      const ok = await w.__agClaudeUxBridge.triggerConversationCompact({ expectedCid: testCid, requireEmptyDraft: true });
      assert.equal(ok, false);
      assert.equal(ed.textContent, '', 'missing ref.submit must not pollute composer text');
    } finally {
      fbDom.window.close();
    }
  }
});

function createSummariesFixtureDb(rootDir, rows = []) {
  const sumPath = path.join(rootDir, 'conversation_summaries.db');
  const db = new DatabaseSync(sumPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      parent_conversation_id TEXT DEFAULT '',
      status TEXT DEFAULT 'CASCADE_RUN_STATUS_IDLE',
      not_fully_idle INTEGER DEFAULT 0,
      killed INTEGER DEFAULT 0
    );
  `);
  const ins = db.prepare(
    'INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, status, not_fully_idle, killed) VALUES (?, ?, ?, ?, ?)'
  );
  for (const r of rows) {
    ins.run(r.cid, r.parentCid || '', r.status || 'CASCADE_RUN_STATUS_IDLE', r.notFullyIdle ? 1 : 0, r.killed ? 1 : 0);
  }
  db.close();
  return sumPath;
}

test('classifyQuietBoundary enforces strict fail-closed quiet boundaries across steps and summaries', () => {
  const dirs = makeTempDirs('ac-qb-');
  try {
    const cid = 'aaaaaaaa-1111-4111-8111-111111111111';
    const prefs = { ...DEFAULT_STUDIO_PREFS, autoCompactMinWaitSec: 300 };

    // 1. Truly idle conversation -> quiet: true
    createFixtureDb(dirs.conversationsDir, cid, {
      steps: [
        { idx: 0, step_type: 14, status: 3 },
        { idx: 1, step_type: 15, status: 3 },
      ],
    });
    assert.equal(classifyQuietBoundary(cid, prefs, { ...dirs, requireDb: true }).quiet, true);

    // 2. Active daemon run_command (IsDaemon: true) -> quiet: true
    const cidDaemon = 'aaaaaaaa-1111-4111-8111-111111111112';
    createFixtureDb(dirs.conversationsDir, cidDaemon, {
      steps: [
        { idx: 0, step_type: 14, status: 3 },
        { idx: 1, step_type: 132, status: 2, step_payload: encodeScheduleStepPayload('run_command', { CommandLine: 'npm run dev', IsDaemon: true }) },
        { idx: 2, step_type: 15, status: 3 },
      ],
    });
    assert.equal(classifyQuietBoundary(cidDaemon, prefs, { ...dirs, requireDb: true }).quiet, true);

    // 3. Active non-daemon run_command -> blocks ('running_command')
    const cidCmd = 'aaaaaaaa-1111-4111-8111-111111111113';
    createFixtureDb(dirs.conversationsDir, cidCmd, {
      steps: [
        { idx: 0, step_type: 14, status: 3 },
        { idx: 1, step_type: 132, status: 2, step_payload: encodeScheduleStepPayload('run_command', { CommandLine: 'sleep 10', IsDaemon: false }) },
        { idx: 2, step_type: 15, status: 3 },
      ],
    });
    const rCmd = classifyQuietBoundary(cidCmd, prefs, { ...dirs, requireDb: true });
    assert.equal(rCmd.quiet, false);
    assert.equal(rCmd.reason, 'running_command');

    // 4. Short timer -> blocks ('short_timer'); conditioned timer/cron -> blocks ('conditioned_timer'); unconditional long cron -> quiet: true
    const cidShort = 'aaaaaaaa-1111-4111-8111-111111111114';
    createFixtureDb(dirs.conversationsDir, cidShort, {
      steps: [{ idx: 1, step_type: 132, status: 2, step_payload: encodeScheduleStepPayload('schedule', { durationSeconds: 120 }) }],
    });
    assert.equal(classifyQuietBoundary(cidShort, prefs, { ...dirs, requireDb: true }).reason, 'short_timer');

    const cidCondTimer = 'aaaaaaaa-1111-4111-8111-111111111115';
    createFixtureDb(dirs.conversationsDir, cidCondTimer, {
      steps: [{ idx: 1, step_type: 132, status: 2, step_payload: encodeScheduleStepPayload('schedule', { DurationSeconds: 600, TimerCondition: `${cidCondTimer}/task-242` }) }],
    });
    assert.equal(classifyQuietBoundary(cidCondTimer, prefs, { ...dirs, requireDb: true }).reason, 'conditioned_timer');

    const cidCondCron = 'aaaaaaaa-1111-4111-8111-111111111116';
    createFixtureDb(dirs.conversationsDir, cidCondCron, {
      steps: [{ idx: 1, step_type: 132, status: 2, step_payload: encodeScheduleStepPayload('schedule', { CronExpression: '*/15 * * * *', TimerCondition: 'any' }) }],
    });
    assert.equal(classifyQuietBoundary(cidCondCron, prefs, { ...dirs, requireDb: true }).reason, 'conditioned_timer');

    const cidLongCron = 'aaaaaaaa-1111-4111-8111-111111111117';
    createFixtureDb(dirs.conversationsDir, cidLongCron, {
      steps: [{ idx: 1, step_type: 132, status: 2, step_payload: encodeScheduleStepPayload('schedule', { CronExpression: '*/15 * * * *', TimerCondition: 'NEVER' }) }],
    });
    assert.equal(classifyQuietBoundary(cidLongCron, prefs, { ...dirs, requireDb: true }).quiet, true);

    // 5. Subagents, ask_question, exit_plan_mode, unknown tools, status 8 approval & running planner step
    const blockCases = [
      ['aaaaaaaa-1111-4111-8111-111111111118', { idx: 1, step_type: 127, status: 2 }, 'active_subagent'],
      ['aaaaaaaa-1111-4111-8111-111111111119', { idx: 1, step_type: 132, status: 2, step_payload: encodeScheduleStepPayload('swarm_wait', {}) }, 'active_subagent'],
      ['aaaaaaaa-1111-4111-8111-111111111120', { idx: 1, step_type: 132, status: 2, step_payload: encodeScheduleStepPayload('ask_question', {}) }, 'waiting_question'],
      ['aaaaaaaa-1111-4111-8111-111111111121', { idx: 1, step_type: 132, status: 2, step_payload: encodeScheduleStepPayload('exit_plan_mode', {}) }, 'waiting_plan_approval'],
      ['aaaaaaaa-1111-4111-8111-111111111122', { idx: 1, step_type: 132, status: 2, step_payload: encodeScheduleStepPayload('unknown_future_tool', {}) }, 'active_unknown_step'],
      ['aaaaaaaa-1111-4111-8111-111111111123', { idx: 1, step_type: 132, status: 8, step_payload: encodeScheduleStepPayload('run_command', { IsDaemon: true }) }, 'waiting_approval'],
      ['aaaaaaaa-1111-4111-8111-111111111124', { idx: 1, step_type: 15, status: 2 }, 'planner_running'],
    ];
    for (const [bCid, step, expectedReason] of blockCases) {
      createFixtureDb(dirs.conversationsDir, bCid, { steps: [step] });
      const res = classifyQuietBoundary(bCid, prefs, { ...dirs, requireDb: true });
      assert.equal(res.quiet, false, `expected ${bCid} (${expectedReason}) to block`);
      assert.equal(res.reason, expectedReason);
    }

    // 6. Parked swarm worker child (CASCADE_RUN_STATUS_IDLE) does NOT block; running child DOES block
    const cidCoordParked = 'aaaaaaaa-1111-4111-8111-111111111125';
    const cidCoordBusy = 'aaaaaaaa-1111-4111-8111-111111111126';
    createFixtureDb(dirs.conversationsDir, cidCoordParked, { steps: [{ idx: 1, step_type: 15, status: 3 }] });
    createFixtureDb(dirs.conversationsDir, cidCoordBusy, { steps: [{ idx: 1, step_type: 15, status: 3 }] });
    const summariesDbPath = createSummariesFixtureDb(dirs.root, [
      { cid: cidCoordParked, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: true },
      { cid: 'bbbbbbbb-1111-4111-8111-111111111101', parentCid: cidCoordParked, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: false },
      { cid: cidCoordBusy, status: 'CASCADE_RUN_STATUS_IDLE' },
      { cid: 'bbbbbbbb-1111-4111-8111-111111111102', parentCid: cidCoordBusy, status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: true },
    ]);
    assert.equal(classifyQuietBoundary(cidCoordParked, prefs, { ...dirs, summariesDbPath, requireDb: true }).quiet, true);
    const busyRes = classifyQuietBoundary(cidCoordBusy, prefs, { ...dirs, summariesDbPath, requireDb: true });
    assert.equal(busyRes.quiet, false);
    assert.equal(busyRes.reason, 'active_child_conversation');

    // 7. getAutoCompactStatus blocks active non-daemon command, then surfaces request once step finishes
    fs.writeFileSync(dirs.studioPrefsFile, JSON.stringify({ ...DEFAULT_STUDIO_PREFS, autoCompactMode: 'auto' }));
    writeAutoCompactRequest(cidCmd, { schema: 2, id: 'req_cmd', cid: cidCmd, kind: 'high_water', ctxPct: 85, ts: 5_000_000, consumed: false, dismissed: false }, { ...dirs, now: 5_000_000 });
    const blockedStatus = getAutoCompactStatus({ cascadeId: cidCmd }, { ...dirs, summariesDbPath, now: 5_005_000 });
    assert.equal(blockedStatus.request, null);
    assert.equal(blockedStatus.blocked, true);
    assert.equal(blockedStatus.blockedReason, 'running_command');
    const cmdDb = new DatabaseSync(path.join(dirs.conversationsDir, `${cidCmd}.db`));
    cmdDb.prepare('UPDATE steps SET status = 3 WHERE idx = 1').run();
    cmdDb.close();
    const unblockedStatus = getAutoCompactStatus({ cascadeId: cidCmd }, { ...dirs, summariesDbPath, now: 5_006_000 });
    assert.equal(unblockedStatus.request?.id, 'req_cmd');
  } finally {
    dirs.cleanup();
  }
});

test('intent-only Stop hook preserves autoCount across expiry and verifyCommittedCompaction rolls back unconfirmed commits', () => {
  const dirs = makeTempDirs('ac-ledger-');
  try {
    const cid = 'cccccccc-1111-4111-8111-111111111111';
    fs.writeFileSync(
      dirs.studioPrefsFile,
      JSON.stringify({
        ...DEFAULT_STUDIO_PREFS,
        autoCompactMode: 'auto',
        autoCompactHighWaterPct: 80,
        autoCompactTriggers: { longTimer: true, modelRequest: true, highWater: true },
      })
    );
    createFixtureDb(dirs.conversationsDir, cid, {
      steps: [
        { idx: 0, step_type: 14, status: 3 },
        { idx: 1, step_type: 15, status: 3 },
      ],
      genRows: [{ idx: 20, data: encodeGenMetadataRow({ inTok: 10_000, cacheRead: 210_000, maxCtx: 256_000 }) }],
    });

    // 1. Repeated expired unconsumed requests do NOT leak autoCount or trigger cooldown
    for (let i = 0; i < 14; i++) {
      const ts = 10_000_000 + i * (AUTO_COMPACT_REQUEST_TTL_MS + 5000);
      evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL' }, { ...dirs, now: ts });
      const req = readAutoCompactRequest(cid, dirs);
      assert.equal(req?.kind, 'high_water');
      assert.equal(req?.autoCount, 0, 'unconsumed expired request must not increment autoCount');
    }

    // 2. Claim & commit increments autoCount to 1 and sets verified=false pending checkpoint check
    const req1 = readAutoCompactRequest(cid, dirs);
    const tCommit = req1.ts + 4000;
    const cl1 = claimAutoCompactRequest({ cascadeId: cid, requestId: req1.id }, { ...dirs, now: tCommit });
    const cm1 = commitAutoCompactRequest({ cascadeId: cid, requestId: req1.id, claimToken: cl1.claimToken }, { ...dirs, now: tCommit });
    assert.equal(cm1.matched, true);
    assert.equal(cm1.autoCount, 1);
    assert.equal(readAutoCompactRequest(cid, dirs)?.verified, false);

    // Before 60s deadline -> pending
    assert.equal(verifyCommittedCompaction(cid, { ...dirs, now: tCommit + 10_000 }).status, 'pending');

    // Past 60s deadline with NO checkpoint added -> unconfirmed rollback + backoffUntil
    const tExpire = tCommit + AUTO_COMPACT_VERIFY_TIMEOUT_MS + 1000;
    const vUnconf = verifyCommittedCompaction(cid, { ...dirs, now: tExpire });
    assert.equal(vUnconf.status, 'unconfirmed');
    assert.equal(vUnconf.autoCount, 0);
    const afterRollback = readAutoCompactRequest(cid, dirs);
    assert.equal(afterRollback?.backoffUntil, tExpire + AUTO_COMPACT_UNCONFIRMED_BACKOFF_MS);

    // During backoffUntil -> Stop hook skips
    evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL' }, { ...dirs, now: tExpire + 10_000 });
    assert.equal(readAutoCompactRequest(cid, dirs)?.verified, 'unconfirmed');

    // Past backoffUntil -> Stop hook re-emits, then checkpoint confirms verification
    const tRetry = tExpire + AUTO_COMPACT_UNCONFIRMED_BACKOFF_MS + 1000;
    evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL' }, { ...dirs, now: tRetry });
    const req2 = readAutoCompactRequest(cid, dirs);
    assert.equal(req2?.consumed, false);
    const cl2 = claimAutoCompactRequest({ cascadeId: cid, requestId: req2.id }, { ...dirs, now: tRetry + 4000 });
    commitAutoCompactRequest({ cascadeId: cid, requestId: req2.id, claimToken: cl2.claimToken }, { ...dirs, now: tRetry + 4000 });

    const db = new DatabaseSync(path.join(dirs.conversationsDir, `${cid}.db`));
    db.prepare('INSERT INTO steps (idx, step_type, status) VALUES (?, 23, 3)').run(2);
    db.close();
    const vOk = verifyCommittedCompaction(cid, { ...dirs, now: tRetry + 15_000 });
    assert.equal(vOk.status, 'verified');
    assert.equal(readAutoCompactRequest(cid, dirs)?.autoCount, 1);

    // 3. model_request skips ctxPct threshold (40%) on Stop hook, but quiet boundary still blocks during active run_command
    const cidMr = 'cccccccc-1111-4111-8111-111111111112';
    createFixtureDb(dirs.conversationsDir, cidMr, {
      steps: [
        { idx: 0, step_type: 14, status: 3 },
        { idx: 1, step_type: 132, status: 2, step_payload: encodeScheduleStepPayload('run_command', { CommandLine: 'npm test' }) },
        { idx: 2, step_type: 15, status: 3 },
      ],
      genRows: [{ idx: 5, data: encodeGenMetadataRow({ inTok: 10_000, cacheRead: 92_400, maxCtx: 256_000 }) }], // 40%
    });
    const tMr = tRetry + 20_000;
    assert.equal(requestAutoCompact({ cid: cidMr, reason: 'Finish stage 1' }, { ...dirs, now: tMr }).action, 'queued');
    evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: cidMr, terminationReason: 'NO_TOOL_CALL' }, { ...dirs, now: tMr + 1000 });
    const mrReq = readAutoCompactRequest(cidMr, dirs);
    assert.equal(mrReq?.kind, 'model_request');
    assert.equal(mrReq?.ctxPct, 40);
    const mrBlocked = getAutoCompactStatus({ cascadeId: cidMr }, { ...dirs, now: tMr + 5000 });
    assert.equal(mrBlocked.request, null);
    assert.equal(mrBlocked.blocked, true);
    assert.equal(mrBlocked.blockedReason, 'running_command');
    const dbMr = new DatabaseSync(path.join(dirs.conversationsDir, `${cidMr}.db`));
    dbMr.prepare('UPDATE steps SET status = 3 WHERE idx = 1').run();
    dbMr.close();
    const mrReady = getAutoCompactStatus({ cascadeId: cidMr }, { ...dirs, now: tMr + 6000 });
    assert.equal(mrReady.request?.id, mrReq.id);
    assert.equal(mrReady.request?.kind, 'model_request');
  } finally {
    dirs.cleanup();
  }
});

test('auto-compact-runner dispatches background & hidden chats only after settle grace and quiet boundary', async () => {
  const dirs = makeTempDirs('ac-runner-');
  try {
    const cidBg = 'dddddddd-1111-4111-8111-111111111111';
    const cidFg = 'dddddddd-1111-4111-8111-111111111112';
    const cidHidden = 'dddddddd-1111-4111-8111-111111111113';
    fs.writeFileSync(
      dirs.studioPrefsFile,
      JSON.stringify({
        ...DEFAULT_STUDIO_PREFS,
        autoCompactMode: 'auto',
        autoCompactHighWaterPct: 80,
        autoCompactTriggers: { longTimer: true, modelRequest: true, highWater: true },
      })
    );

    createFixtureDb(dirs.conversationsDir, cidBg, {
      steps: [
        { idx: 0, step_type: 14, status: 3 },
        { idx: 1, step_type: 132, status: 2, step_payload: encodeScheduleStepPayload('run_command', { CommandLine: 'pytest' }) },
      ],
    });
    createFixtureDb(dirs.conversationsDir, cidFg, { steps: [{ idx: 0, step_type: 15, status: 3 }] });
    createFixtureDb(dirs.conversationsDir, cidHidden, { steps: [{ idx: 0, step_type: 15, status: 3 }] });

    const t0 = 20_000_000;
    writeAutoCompactRequest(cidBg, { schema: 2, id: 'r_bg', cid: cidBg, kind: 'high_water', ctxPct: 85, genIdx: 10, ts: t0, consumed: false, dismissed: false }, { ...dirs, now: t0 });
    writeAutoCompactRequest(cidFg, { schema: 2, id: 'r_fg', cid: cidFg, kind: 'high_water', ctxPct: 88, genIdx: 11, ts: t0, consumed: false, dismissed: false }, { ...dirs, now: t0 });
    writeAutoCompactRequest(cidHidden, { schema: 2, id: 'r_hid', cid: cidHidden, kind: 'high_water', ctxPct: 86, genIdx: 12, ts: t0, consumed: false, dismissed: false }, { ...dirs, now: t0 });

    const dispatchedCids = [];
    const presenceMap = {
      [cidBg]: { host: { id: 'h1' }, owned: true, active: false, visible: true, hasVisibleActiveHost: false, probeOk: true },
      [cidFg]: { host: { id: 'h1' }, owned: true, active: true, visible: true, hasVisibleActiveHost: true, probeOk: true },
      [cidHidden]: { host: { id: 'h1' }, owned: true, active: true, visible: false, hasVisibleActiveHost: false, probeOk: true },
    };

    // 1. Before settleGraceMs (t0 + 1000) -> nothing dispatched
    const sEarly = await sweepAutoCompactRequests({
      ...dirs,
      now: t0 + 1000,
      inspectHostPresence: async (cid) => presenceMap[cid],
      dispatchCompact: async (_host, cid) => {
        dispatchedCids.push(cid);
        return { ok: true, value: { ok: true } };
      },
    });
    assert.equal(sEarly.dispatched, 0);

    // 2. After settleGraceMs -> cidHidden dispatches; cidFg skipped (visible foreground); cidBg deferred ('running_command')
    const sQuiet = await sweepAutoCompactRequests({
      ...dirs,
      now: t0 + AUTO_COMPACT_SETTLE_GRACE_MS + 500,
      inspectHostPresence: async (cid) => presenceMap[cid],
      dispatchCompact: async (_host, cid) => {
        dispatchedCids.push(cid);
        return { ok: true, value: { ok: true } };
      },
    });
    assert.equal(sQuiet.dispatched, 1);
    assert.deepEqual(dispatchedCids, [cidHidden]);
    assert.equal(readAutoCompactRequest(cidHidden, dirs)?.consumed, true);
    assert.equal(readAutoCompactRequest(cidFg, dirs)?.consumed, false);
    assert.equal(readAutoCompactRequest(cidBg, dirs)?.blockedReason, 'running_command');

    // 3. Once cidBg command finishes (status -> 3), runner dispatches cidBg on next sweep
    const dbBg = new DatabaseSync(path.join(dirs.conversationsDir, `${cidBg}.db`));
    dbBg.prepare('UPDATE steps SET status = 3 WHERE idx = 1').run();
    dbBg.close();
    const sBg = await sweepAutoCompactRequests({
      ...dirs,
      now: t0 + AUTO_COMPACT_SETTLE_GRACE_MS + 4000,
      inspectHostPresence: async (cid) => presenceMap[cid],
      dispatchCompact: async (_host, cid) => {
        dispatchedCids.push(cid);
        return { ok: true, value: { ok: true } };
      },
    });
    assert.equal(sBg.dispatched, 1);
    assert.deepEqual(dispatchedCids, [cidHidden, cidBg]);
    assert.equal(readAutoCompactRequest(cidBg, dirs)?.consumed, true);

    // 4. Semi mode does not auto-dispatch
    const cidSemi = 'dddddddd-1111-4111-8111-111111111114';
    createFixtureDb(dirs.conversationsDir, cidSemi, { steps: [{ idx: 0, step_type: 15, status: 3 }] });
    writeAutoCompactRequest(cidSemi, { schema: 2, id: 'r_semi', cid: cidSemi, kind: 'high_water', ctxPct: 90, genIdx: 13, ts: t0, consumed: false, dismissed: false }, { ...dirs, now: t0 });
    fs.writeFileSync(dirs.studioPrefsFile, JSON.stringify({ ...DEFAULT_STUDIO_PREFS, autoCompactMode: 'semi' }));
    const sSemi = await sweepAutoCompactRequests({
      ...dirs,
      now: t0 + 10_000,
      inspectHostPresence: async () => presenceMap[cidBg],
      dispatchCompact: async () => ({ ok: true, value: { ok: true } }),
    });
    assert.equal(sSemi.dispatched, 0);
    assert.equal(readAutoCompactRequest(cidSemi, dirs)?.consumed, false);

    // 5. Rejected RPC releases lease cleanly without committing
    fs.writeFileSync(dirs.studioPrefsFile, JSON.stringify({ ...DEFAULT_STUDIO_PREFS, autoCompactMode: 'auto' }));
    const sRej = await sweepAutoCompactRequests({
      ...dirs,
      now: t0 + 12_000,
      inspectHostPresence: async () => presenceMap[cidBg],
      dispatchCompact: async () => ({ ok: true, value: { ok: false, error: 'compact_rejected_or_busy' } }),
    });
    assert.equal(sRej.dispatched, 0);
    const semiReq = readAutoCompactRequest(cidSemi, dirs);
    assert.equal(semiReq?.consumed, false);
    assert.equal(semiReq?.claimToken, undefined);
    assert.equal(semiReq?.blockedReason, 'compact_rejected_or_busy');

    // 6. inspectCascadeHostPresence handles visible active vs background hosts via attachedTargets
    const prevEntries = Array.from(attachedTargets.entries());
    attachedTargets.clear();
    try {
      attachedTargets.set('host-bg', {
        id: 'host-bg',
        hostConfirmed: true,
        type: 'page',
        trustedContextId: null,
        ws: { readyState: 1 },
        send: async (_method, params) => {
          if (params.expression.includes('getCapabilities')) {
            return { result: { result: { value: { capabilities: { reduxSummaries: true } } } } };
          }
          return { result: { result: { value: { ok: true, owned: true, active: false, visible: true } } } };
        },
      });
      const pBg = await inspectCascadeHostPresence(cidBg);
      assert.equal(pBg.probeOk, true);
      assert.equal(pBg.owned, true);
      assert.equal(pBg.hasVisibleActiveHost, false);

      attachedTargets.set('host-fg', {
        id: 'host-fg',
        hostConfirmed: true,
        type: 'page',
        trustedContextId: null,
        ws: { readyState: 1 },
        send: async (_method, params) => {
          if (params.expression.includes('getCapabilities')) {
            return { result: { result: { value: { capabilities: { reduxSummaries: true } } } } };
          }
          return { result: { result: { value: { ok: true, owned: true, active: true, visible: true } } } };
        },
      });
      const pFg = await inspectCascadeHostPresence(cidBg);
      assert.equal(pFg.hasVisibleActiveHost, true);
    } finally {
      attachedTargets.clear();
      for (const [k, v] of prevEntries) attachedTargets.set(k, v);
    }
  } finally {
    dirs.cleanup();
  }
});

test('createAutoCompactRuntime refreshes on visibilitychange and retries across multi-step settle schedule', { skip: skipDom }, async () => {
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <div data-testid="conversation-view" data-cascade-id="conv-vis-1">
        <div id="antigravity.agentSidePanelInputBox">
          <div data-lexical-editor="true"></div>
          <div class="agy-composer-footer"><div></div><div></div></div>
        </div>
      </div>
    </body></html>`,
    { url: 'http://127.0.0.1/c/conv-vis-1' }
  );

  await withMockDom(dom, async () => {
    let statusCalls = 0;
    let triggerCalls = 0;
    let currentRequest = null;

    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    window.__agClaudeUxBridge = {
      detectCompactStatus: () => 'idle',
      triggerConversationCompact: async () => {
        triggerCalls += 1;
        return true;
      },
    };
    window.__agProjectCall = async (action) => {
      if (action === 'compact.status.get' || action === 'getAutoCompactStatus') {
        statusCalls += 1;
        // Return request on 3rd status poll during multi-step settle retry
        if (statusCalls === 3) {
          currentRequest = { schema: 2, id: 'req_retry_3', cid: 'conv-vis-1', kind: 'high_water', ctxPct: 85, ts: Date.now() };
        }
        return { ok: true, request: currentRequest };
      }
      if (action === 'compact.request.claim' || action === 'claimAutoCompactRequest') return { ok: true, matched: true, claimToken: 'tok_vis' };
      if (action === 'compact.request.commit' || action === 'commitAutoCompactRequest') {
        currentRequest = null;
        return { ok: true, matched: true };
      }
      return { ok: true, matched: true };
    };

    const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { autoCompactMode: 'auto' } });
    const runtime = createAutoCompactRuntime({
      studioPrefs,
      settleDelayMs: 10,
      retryDelaysMs: [15, 20],
    });
    try {
      const box = document.getElementById('antigravity.agentSidePanelInputBox');
      const footer = box.querySelector('.agy-composer-footer');
      // 1. Multi-step settle retries catch request appearing on 3rd probe
      runtime.write(null, { enabled: true, mode: 'auto', cid: 'conv-vis-1', box, footer, leftGroup: footer.children[0], running: true, editorEmpty: true, langTag: 'zh' });
      runtime.write(null, { enabled: true, mode: 'auto', cid: 'conv-vis-1', box, footer, leftGroup: footer.children[0], running: false, editorEmpty: true, langTag: 'zh' });
      await waitUntil(() => statusCalls >= 3 && triggerCalls === 1);
      assert.ok(statusCalls >= 3, `expected >= 3 status polls across multi-step retry, got ${statusCalls}`);
      assert.equal(triggerCalls, 1);

      // 2. visibilitychange from hidden -> visible triggers fetchStatus on already-idle active chat
      currentRequest = { schema: 2, id: 'req_vis_wake', cid: 'conv-vis-1', kind: 'long_timer', ctxPct: 64, ts: Date.now() };
      const callsBefore = statusCalls;
      Object.defineProperty(document, 'hidden', { value: false, configurable: true });
      document.dispatchEvent(new window.Event('visibilitychange'));
      await waitUntil(() => statusCalls > callsBefore && triggerCalls === 2);
      assert.ok(statusCalls > callsBefore, 'visibilitychange to visible must re-fetch status on idle chat');
      assert.equal(triggerCalls, 2);
    } finally {
      runtime.dispose();
      studioPrefs.dispose();
    }
  });
});

test('foreground auto-compact unblocks during timer waits, re-polls after 8s blocked cache & blocks on handoff busy', { skip: skipDom }, async () => {
  const cid = 'conv-timer-gate-1';
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <div data-testid="conversation-list-sidebar"></div>
      <div data-testid="conversation-view" data-cascade-id="${cid}">
        <span data-testid="idle-status-text">Waiting for timer...</span>
        <div id="antigravity.agentSidePanelInputBox">
          <div data-lexical-editor="true"></div>
          <div class="agy-composer-footer"><div></div><div></div></div>
        </div>
      </div>
    </body></html>`,
    { url: `http://127.0.0.1/c/${cid}` }
  );

  await withMockDom(dom, async () => {
    const summaryMap = {
      [cid]: {
        status: 1,
        notFullyIdle: true,
        killed: false,
        hasRunningSubagents: false,
        hasActiveChildren: false,
        backgroundTaskCount: 1,
        waitingSteps: [],
        stepCount: 40,
      },
    };
    const sbHost = document.querySelector('[data-testid="conversation-list-sidebar"]');
    sbHost.__reactFiber$mock = {
      memoizedProps: { store: { getState: () => ({ trajectorySummaries: { summaries: summaryMap } }) } },
      return: null,
    };

    let statusCalls = 0;
    let triggerCalls = 0;
    let statusResp = {
      ok: true,
      request: { schema: 2, id: 'req_timer_1', cid, kind: 'long_timer', ctxPct: 63, ts: Date.now() },
    };

    window.__agClaudeUxBridge = {
      detectCompactStatus: () => 'idle',
      triggerConversationCompact: async () => {
        triggerCalls += 1;
        return true;
      },
    };
    window.__agProjectCall = async (action) => {
      if (action === 'compact.status.get' || action === 'getAutoCompactStatus') {
        statusCalls += 1;
        return statusResp;
      }
      if (action === 'compact.request.claim' || action === 'claimAutoCompactRequest') return { ok: true, matched: true, claimToken: 'tok_timer_1' };
      if (action === 'compact.request.commit' || action === 'commitAutoCompactRequest') return { ok: true, matched: true };
      return { ok: true, matched: true };
    };

    const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { autoCompactMode: 'auto' } });
    const runtime = createAutoCompactRuntime({
      studioPrefs,
      settleDelayMs: 5,
      retryDelaysMs: [10],
    });
    const origDateNow = Date.now;
    try {
      // 1. Timer wait (notFullyIdle + visible idle-status-text): auto mode fires without waiting for window switch
      runtime.sync();
      await waitUntil(() => triggerCalls === 1);
      assert.equal(triggerCalls, 1);

      // 2. Semi mode exposes signal during timer wait, and suppresses only when isHandoffBusy (status=2)
      studioPrefs.patch({ autoCompactMode: 'semi' });
      statusResp = {
        ok: true,
        request: { schema: 2, id: 'req_timer_semi', cid, kind: 'long_timer', ctxPct: 66, ts: Date.now() },
      };
      runtime.write(null, { enabled: true, mode: 'semi', cid, running: false, busy: false, editorEmpty: true });
      // Force fresh status fetch via visibilitychange
      Object.defineProperty(document, 'hidden', { value: false, configurable: true });
      document.dispatchEvent(new window.Event('visibilitychange'));
      await waitUntil(() => runtime.getSignal(cid).available === true);
      assert.equal(runtime.getSignal(cid).available, true);

      summaryMap[cid].status = 2; // Active generation -> isHandoffBusy = true
      assert.equal(runtime.getSignal(cid).available, false);
      summaryMap[cid].status = 1;

      // 3. Blocked response after retry exhaustion re-polls once 8s TTL elapses
      studioPrefs.patch({ autoCompactMode: 'auto' });
      let fakeNow = origDateNow();
      Date.now = () => fakeNow;
      statusResp = { ok: true, request: null, blocked: true, blockedReason: 'cascade_running' };
      runtime.write(null, { enabled: true, mode: 'auto', cid, running: true, editorEmpty: true });
      runtime.write(null, { enabled: true, mode: 'auto', cid, running: false, editorEmpty: true });
      await waitUntil(() => statusCalls >= 4);
      const callsAfterRetries = statusCalls;

      // Before 8s elapsed -> no extra poll
      fakeNow += 4000;
      runtime.write(null, { enabled: true, mode: 'auto', cid, running: false, editorEmpty: true });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(statusCalls, callsAfterRetries);

      // After >= 8s elapsed -> write() triggers fresh poll and consumes unblocked request
      fakeNow += 5000;
      statusResp = {
        ok: true,
        request: { schema: 2, id: 'req_timer_unblocked', cid, kind: 'long_timer', ctxPct: 67, ts: fakeNow },
      };
      runtime.write(null, { enabled: true, mode: 'auto', cid, running: false, editorEmpty: true });
      await waitUntil(() => triggerCalls === 2);
      assert.equal(triggerCalls, 2);
    } finally {
      Date.now = origDateNow;
      runtime.dispose();
      studioPrefs.dispose();
    }
  });
});

test('runner foreground 45s fallback respects requireEmptyDraft, claimAutoCompactRequest re-checks quiet boundary & cron guard blocks imminent firings', async () => {
  const dirs = makeTempDirs('ac-p0-p2-');
  try {
    const cidFg = 'eeeeeeee-1111-4111-8111-111111111111';
    const cidClaim = 'eeeeeeee-2222-4222-8222-222222222222';
    const cidExactCron = 'eeeeeeee-3333-4333-8333-333333333333';
    const cidJitterCron = 'eeeeeeee-4444-4444-8444-444444444444';

    fs.writeFileSync(
      dirs.studioPrefsFile,
      JSON.stringify({
        ...DEFAULT_STUDIO_PREFS,
        autoCompactMode: 'auto',
        autoCompactThresholdPct: 60,
        autoCompactMinWaitSec: 300,
        autoCompactTriggers: { longTimer: true, modelRequest: true, highWater: true },
      })
    );

    // 1. Runner dispatches visible foreground chat only once reqAge >= AUTO_COMPACT_FG_FALLBACK_MS (45s), with requireEmptyDraft: true
    createFixtureDb(dirs.conversationsDir, cidFg, { steps: [{ idx: 0, step_type: 15, status: 3 }] });
    const t0 = 30_000_000;
    writeAutoCompactRequest(
      cidFg,
      { schema: 2, id: 'r_fg_fb', cid: cidFg, kind: 'long_timer', ctxPct: 63, genIdx: 10, ts: t0, consumed: false, dismissed: false },
      { ...dirs, now: t0 }
    );
    const dispatchCalls = [];
    const fgPresence = { host: { id: 'h1' }, owned: true, active: true, visible: true, hasVisibleActiveHost: true, probeOk: true };

    const sBeforeFallback = await sweepAutoCompactRequests({
      ...dirs,
      now: t0 + AUTO_COMPACT_FG_FALLBACK_MS - 1,
      inspectHostPresence: async () => fgPresence,
      dispatchCompact: async (host, cid, dOpts) => {
        dispatchCalls.push({ host, cid, dOpts });
        return { ok: true, value: { ok: true } };
      },
    });
    assert.equal(sBeforeFallback.dispatched, 0);
    assert.equal(dispatchCalls.length, 0);

    const sAfterFallback = await sweepAutoCompactRequests({
      ...dirs,
      now: t0 + AUTO_COMPACT_FG_FALLBACK_MS,
      inspectHostPresence: async () => fgPresence,
      dispatchCompact: async (host, cid, dOpts) => {
        dispatchCalls.push({ host, cid, dOpts });
        return { ok: true, value: { ok: true } };
      },
    });
    assert.equal(sAfterFallback.dispatched, 1);
    assert.deepEqual(dispatchCalls[0].dOpts, { requireEmptyDraft: true });

    // 2. claimAutoCompactRequest re-checks quiet boundary inside lock against TOCTOU transitions
    createFixtureDb(dirs.conversationsDir, cidClaim, { steps: [{ idx: 0, step_type: 15, status: 3 }] });
    writeAutoCompactRequest(
      cidClaim,
      { schema: 2, id: 'r_toctou', cid: cidClaim, kind: 'high_water', ctxPct: 82, genIdx: 11, ts: t0, consumed: false, dismissed: false },
      { ...dirs, now: t0 }
    );
    const dbClaim = new DatabaseSync(path.join(dirs.conversationsDir, `${cidClaim}.db`));
    dbClaim
      .prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)')
      .run(1, 132, 2, encodeScheduleStepPayload('run_command', { CommandLine: 'pytest' }));
    dbClaim.close();
    const claimBlocked = claimAutoCompactRequest(
      { cascadeId: cidClaim, requestId: 'r_toctou' },
      { ...dirs, requireDb: true, now: t0 + 1000 }
    );
    assert.equal(claimBlocked.matched, false);
    assert.equal(claimBlocked.blocked, true);
    assert.equal(claimBlocked.blockedReason, 'running_command');
    assert.equal(readAutoCompactRequest(cidClaim, dirs)?.blockedReason, 'running_command');

    // 3. ExactTiming cron blocks when < 360s to next occurrence, allows when >= 360s
    createFixtureDb(dirs.conversationsDir, cidExactCron, {
      steps: [
        { idx: 0, step_type: 14, status: 3 },
        {
          idx: 1,
          step_type: 132,
          status: 2,
          step_payload: encodeScheduleStepPayload('schedule', { CronExpression: '0,30 * * * *', ExactTiming: true }),
        },
        { idx: 2, step_type: 15, status: 3 },
      ],
      genRows: [{ idx: 9, data: encodeGenMetadataRow({ inTok: 10_000, cacheRead: 160_000, maxCtx: 256_000 }) }],
    });
    const tExactFar = new Date(2026, 11, 6, 10, 50, 0, 0).getTime(); // 10m left
    const tExactNear = new Date(2026, 11, 6, 10, 56, 0, 0).getTime(); // 4m left (< 360s)
    const prefs = JSON.parse(fs.readFileSync(dirs.studioPrefsFile, 'utf8'));
    assert.equal(classifyQuietBoundary(cidExactCron, prefs, { ...dirs, requireDb: true, now: tExactFar }).quiet, true);
    const qbExactNear = classifyQuietBoundary(cidExactCron, prefs, { ...dirs, requireDb: true, now: tExactNear });
    assert.equal(qbExactNear.quiet, false);
    assert.equal(qbExactNear.reason, 'cron_imminent');

    evaluateCompactHookEvent(
      { hookEventName: 'Stop', conversationId: cidExactCron, terminationReason: 'NO_TOOL_CALL' },
      { ...dirs, now: tExactNear }
    );
    assert.equal(readAutoCompactRequest(cidExactCron, dirs), null);
    evaluateCompactHookEvent(
      { hookEventName: 'Stop', conversationId: cidExactCron, terminationReason: 'NO_TOOL_CALL' },
      { ...dirs, now: tExactFar }
    );
    assert.equal(readAutoCompactRequest(cidExactCron, dirs)?.kind, 'long_timer');

    // 4. Jittered cron with step_type=101 firing history enforces remainingSec >= 360s
    const encodeMetaWithEpoch = (epochSec) => pbBytes(1, pbVarint(1, epochSec));
    createFixtureDb(dirs.conversationsDir, cidJitterCron, {
      steps: [
        { idx: 0, step_type: 14, status: 3 },
        {
          idx: 20,
          step_type: 132,
          status: 2,
          step_payload: encodeScheduleStepPayload('schedule', { CronExpression: '*/30 * * * *', IsDaemon: true }),
        },
        { idx: 25, step_type: 15, status: 3 },
      ],
      genRows: [{ idx: 12, data: encodeGenMetadataRow({ inTok: 10_000, cacheRead: 160_000, maxCtx: 256_000 }) }],
    });
    const dbJ = new DatabaseSync(path.join(dirs.conversationsDir, `${cidJitterCron}.db`));
    dbJ.exec('ALTER TABLE steps ADD COLUMN metadata BLOB');
    const fireEpochSec = 1_796_525_600;
    dbJ
      .prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)')
      .run(
        100,
        101,
        3,
        encodeMetaWithEpoch(fireEpochSec),
        Buffer.from(`[Message] sender=${cidJitterCron}/task-20`, 'utf8')
      );
    dbJ.close();

    const tJitSafe = (fireEpochSec + 300) * 1000; // 1500s remaining
    const tJitNear = (fireEpochSec + 1500) * 1000; // 300s remaining (< 360s)
    assert.equal(classifyQuietBoundary(cidJitterCron, prefs, { ...dirs, requireDb: true, now: tJitSafe }).quiet, true);
    assert.equal(classifyQuietBoundary(cidJitterCron, prefs, { ...dirs, requireDb: true, now: tJitNear }).reason, 'cron_imminent');
    evaluateCompactHookEvent(
      { hookEventName: 'Stop', conversationId: cidJitterCron, terminationReason: 'NO_TOOL_CALL' },
      { ...dirs, now: tJitNear }
    );
    assert.equal(readAutoCompactRequest(cidJitterCron, dirs), null);
    evaluateCompactHookEvent(
      { hookEventName: 'Stop', conversationId: cidJitterCron, terminationReason: 'NO_TOOL_CALL' },
      { ...dirs, now: tJitSafe }
    );
    assert.equal(readAutoCompactRequest(cidJitterCron, dirs)?.kind, 'long_timer');
  } finally {
    dirs.cleanup();
  }
});

test('remote-tap convo.compact honors requireEmptyDraft: true on active desktop composer', { skip: skipDom }, async () => {
  const cid = '11111111-3333-4333-8333-555555555555';
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <div id="root">
        <div data-testid="conversation-view" data-cascade-id="${cid}">
          <div id="antigravity.agentSidePanelInputBox">
            <div data-lexical-editor="true">unsent draft</div>
          </div>
        </div>
      </div>
    </body></html>`,
    { url: `http://127.0.0.1/c/${cid}` }
  );

  await withMockDom(dom, async () => {
    const sent = [];
    const mockStore = {
      getState: () => ({ trajectorySummaries: { summaries: { [cid]: { status: 1, waitingSteps: [] } } } }),
      subscribe: () => () => {},
    };
    const mockLsClient = {
      sendUserCascadeMessage: async (arg) => {
        sent.push(arg);
      },
      handleCascadeUserInteraction: async () => {},
      createAgentStateProviderForConvo: () => ({}),
      getCascadeTrajectory: async () => ({}),
    };
    const root = document.getElementById('root');
    root.__reactFiber$mock = { memoizedProps: { store: mockStore, lsClient: mockLsClient }, return: null };
    const box = document.getElementById('antigravity.agentSidePanelInputBox');

    const tap = createRemoteTapModule({ state: { disposed: false }, hooks: {} });
    try {
      // 1. requireEmptyDraft: true rejects non-empty editor
      const rej = await window.__agRemoteTap.invoke('convo.compact', { cascadeId: cid, requireEmptyDraft: true });
      assert.equal(rej.ok, false);
      assert.equal(rej.error, 'composer_has_draft');
      assert.equal(sent.length, 0);

      // 2. Omitting requireEmptyDraft allows explicit Remote RPC compact even with desktop draft
      const okRemote = await window.__agRemoteTap.invoke('convo.compact', { cascadeId: cid });
      assert.equal(okRemote.ok, true);
      assert.equal(okRemote.mode, 'rpc');
      assert.equal(sent.length, 1);

      // 3. Zero-width invisible characters count as empty when requireEmptyDraft: true
      box.querySelector('[data-lexical-editor="true"]').textContent = '\u200B\uFEFF ';
      const okEmpty = await window.__agRemoteTap.invoke('convo.compact', { cascadeId: cid, requireEmptyDraft: true });
      assert.equal(okEmpty.ok, true);
      assert.equal(okEmpty.mode, 'rpc');
      assert.equal(sent.length, 2);
    } finally {
      tap.dispose();
    }
  });
});
