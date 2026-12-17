import { test } from 'node:test';
import assert, { deepEqual, doesNotMatch, equal, match } from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path, { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { makeTempDir as fixtureDir } from '../helpers/tmp.mjs';
import { createIsolatedHome } from '../helpers/daemon.mjs';
import { withDomGlobals } from '../helpers/dom.mjs';
import { encodeField, encodeLenField as pbBytes, createTrajectoryDb } from '../helpers/sqlite-proto.mjs';

const ensureDir = dir => fs.mkdirSync(dir, { recursive: true });
const writeJson = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
function expectFields(actual, expected) { for (const [key, value] of Object.entries(expected)) deepEqual(actual[key], value, key); }
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HERMETIC_STATE = fixtureDir('maga-auto-compact-test-');
process.env.ANTI_CLAUDE_STATE_DIR = HERMETIC_STATE;
process.on('exit', () => { try { fs.rmSync(HERMETIC_STATE, { recursive: true, force: true }); } catch {} });
const { DEFAULT_STUDIO_PREFS, sanitizeStudioPrefs } = await import('../../core/daemon/prefs-bundle.mjs');
const { createStudioPrefsRuntime } = await import('../../desktop/modules/studio-prefs.mjs');
const { AUTO_COMPACT_REQUEST_TTL_MS, AUTO_COMPACT_LEASE_TTL_MS, AUTO_COMPACT_SETTLE_GRACE_MS, AUTO_COMPACT_VERIFY_TIMEOUT_MS, AUTO_COMPACT_UNCONFIRMED_BACKOFF_MS,
  syncAutoCompactPlugin, isAutoCompactPluginInstalled, extractHookNodeBin, getAutoCompactStatus, claimAutoCompactRequest, commitAutoCompactRequest,
  releaseAutoCompactRequest, dismissAutoCompactRequest, writeAutoCompactRequest, readAutoCompactRequest, withRequestLock, verifyInstalledHookNodeRuntime,
  verifyLiveScheduleStepDecoder, classifyQuietBoundary, verifyCommittedCompaction,
  handleAutoCompactRpc } = await import('../../core/daemon/services/auto-compact-service.mjs');
const { AUTO_COMPACT_FG_FALLBACK_MS, createAutoCompactRunner, sweepAutoCompactRequests } = await import('../../core/daemon/services/auto-compact-runner.mjs');
const { attachedTargets } = await import('../../core/daemon/env.mjs');
const { inspectCascadeHostPresence } = await import('../../core/daemon/host-tap.mjs');
const { createRemoteTapModule } = await import('../../desktop/modules/remote-tap.mjs');
const { estimateCronIntervalSec, estimateNextCronRemainingSec, parseScheduleStepPayload, readConversationContextSnapshot, evaluateCompactHookEvent,
  requestAutoCompact, clearCompactState } = await import('../../studio/plugin/maga-auto-compact/hooks/compact-check.mjs');
const { createAutoCompactRuntime } = await import('../../desktop/modules/auto-compact.mjs');
const { createAutonomyPillRuntime } = await import('../../desktop/modules/autonomy-pill.mjs');
const { buildStudioBundle, buildUserCustomJs } = await import('../../studio/build.mjs');
const pbVarint = (field, value) => encodeField(field, 0, value);
function encodeScheduleStepPayload(toolName, argsObj) {
  const f4 = Buffer.concat([pbBytes(1, 'call_sched_1'), pbBytes(2, toolName), pbBytes(3, JSON.stringify(argsObj))]);
  const f5 = pbBytes(4, f4);
  return pbBytes(5, f5);
}

function encodeGenMetadataRow({ inTok = 0, cacheRead = 0, outTok = 100, maxCtx = 256000 }) {
  const usage = Buffer.concat([pbVarint(2, inTok), pbVarint(3, outTok), pbVarint(5, cacheRead)]), ctxWin = pbVarint(4, maxCtx);
  const chatStart = pbBytes(10, ctxWin), chat = Buffer.concat([pbBytes(4, usage), pbBytes(9, chatStart)]);
  return pbBytes(1, chat);
}

function encodeTrajectoryMeta({ parentId = '', rootId = '' }) {
  const parts = [];
  if (parentId) parts.push(pbBytes(5, parentId));
  if (rootId) parts.push(pbBytes(6, rootId));
  return Buffer.concat(parts);
}

function createFixtureDb(dir, cid, { steps = [], genRows, trajMeta } = {}) { return createTrajectoryDb(join(dir, cid + '.db'), { steps, genMetadata: genRows,
  trajectoryMetadata: trajMeta }); }
function makeTempDirs(prefix = 'compact-') {
  let cleanup;
  const { root, stateDir, prefsFile: studioPrefsFile } = createIsolatedHome({ after: fn => { cleanup = fn; } }, prefix);
  fs.unlinkSync(studioPrefsFile);
  const paths = { pluginsDir: join(root, 'plugins'), pluginDataDir: join(root, 'plugin-data'), requestsDir: join(stateDir, 'auto-compact-requests'),
    conversationsDir: join(root, 'conversations') };
  for (const dir of Object.values(paths)) ensureDir(dir);
  return { root, stateDir, studioPrefsFile, ...paths, cleanup };
}

async function withMockDom(dom, fn) {
  let restore; withDomGlobals({ after: cleanup => { restore = cleanup; } }, { window: dom.window });
  try { return await fn(); } finally { restore(); dom.window.close(); }
}

function tick(ms = 25) { return new Promise((r) => setTimeout(r, ms)); }
async function waitUntil(pred, timeoutMs = 1500, stepMs = 10) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (pred()) return true; await tick(stepMs); }
  return Boolean(pred());
}

function createSummariesFixtureDb(rootDir, rows = []) {
  const sumPath = join(rootDir, 'conversation_summaries.db'), db = new DatabaseSync(sumPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      parent_conversation_id TEXT DEFAULT '',
      status TEXT DEFAULT 'CASCADE_RUN_STATUS_IDLE',
      not_fully_idle INTEGER DEFAULT 0,
      killed INTEGER DEFAULT 0
    );
  `);
  const ins = db.prepare('INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, status, not_fully_idle, killed) VALUES (?, ?, ?, ?, ?)');
  for (const r of rows) { ins.run(r.cid, r.parentCid || '', r.status || 'CASCADE_RUN_STATUS_IDLE', r.notFullyIdle ? 1 : 0, r.killed ? 1 : 0); }
  db.close();
  return sumPath;
}

function hookSandbox(prefix = 'fleet-reform-') {
  const root = fixtureDir(prefix), stateDir = join(root, 'state'), conversationsDir = join(root, 'conversations');
  const brainDir = join(root, 'brain'), proposalsDir = join(stateDir, 'opus-gate-proposals');
  const pluginDataDir = join(stateDir, 'opus-gate-data'), prefsFile = join(stateDir, 'studio-prefs.json');
  const quotaStateFile = join(stateDir, 'quota-state.json'); ensureDir(stateDir); ensureDir(conversationsDir); ensureDir(brainDir);
  return { root, stateDir, conversationsDir, brainDir, proposalsDir, pluginDataDir, prefsFile, quotaStateFile, cleanup: () => fs.rmSync(root, { recursive: true,
    force: true }) };
}

test('prefs defaults and sanitization handle Auto-Compact fields and bounds', () => {
  expectFields(DEFAULT_STUDIO_PREFS, { autoCompactMode: 'semi', autoCompactThresholdPct: 50, autoCompactMinWaitSec: 300, autoCompactHighWaterPct: 0,
    autoCompactTriggers: { longTimer: true, modelRequest: true, highWater: false } });
  const clean = sanitizeStudioPrefs({ autoCompactMode: 'bogus', autoCompactThresholdPct: 999, autoCompactMinWaitSec: 5, autoCompactHighWaterPct: 50,
    autoCompactTriggers: { longTimer: false, modelRequest: 'invalid', highWater: true } });
  expectFields(clean, { autoCompactMode: 'semi', autoCompactThresholdPct: 85, autoCompactMinWaitSec: 60, autoCompactHighWaterPct: 65, autoCompactTriggers: {
    longTimer: false, modelRequest: true, highWater: true } });
  const hwZero = sanitizeStudioPrefs({ autoCompactHighWaterPct: 0 }); equal(hwZero.autoCompactHighWaterPct, 0);
  const rt = createStudioPrefsRuntime({ initialPrefs: { autoCompactMode: 'auto', autoCompactThresholdPct: 45, autoCompactHighWaterPct: 80 } });
  equal(rt.get().autoCompactMode, 'auto'); equal(rt.get().autoCompactThresholdPct, 45); equal(rt.get().autoCompactHighWaterPct, 80); rt.dispose();
});

test('estimateCronIntervalSec handles standard, wrap-around, and invalid cron expressions', () => {
  for (const [input, expected] of [['* * * * *', 60], ['*/3 * * * *', 180], ['*/5 * * * *', 300], ['*/7 * * * *', 240], ['*/10 * * * *', 600], ['0,30 * * * *',
    1800]]) equal(estimateCronIntervalSec(input), expected);
  for (const [input, expected] of [['0 * * * *', 3600], ['0 */2 * * *', 7200], ['0 9 * * *', 86400], ['bad cron', 0], ['75 * * * *', 0], ['', 0]]) equal(
    estimateCronIntervalSec(input), expected);
});

test('estimateNextCronRemainingSec computes local next-occurrence seconds accurately', () => {
  const at = (hour, minute) => new Date(2026, 11, 6, hour, minute).getTime();
  for (const [hour, minute, seconds] of [[10, 54, 360], [10, 55, 300], [11, 0, 1800], [23, 55, 300]]) {
    equal(estimateNextCronRemainingSec('0,30 * * * *', at(hour, minute)), seconds);
  }
  for (const cron of ['bad cron', '75 * * * *', '']) equal(estimateNextCronRemainingSec(cron, at(10, 54)), 0);
});

test('SQLite decoder reads active schedule timers, child exclusion, checkpoints & malformed blobs fail-safely', () => {
  const dirs = makeTempDirs('ac-sqlite-');
  try {
    equal(parseScheduleStepPayload(Buffer.from([0xff, 0xff, 0x00])), null);
    equal(parseScheduleStepPayload(encodeScheduleStepPayload('run_command', { CommandLine: 'ls' })), null);
    const cidMain = '11111111-1111-4111-8111-111111111111';
    createFixtureDb(dirs.conversationsDir, cidMain, { steps: [{ idx: 0, step_type: 14, status: 3 }, { idx: 1, step_type: 15, status: 3 }, { idx: 2, step_type: 132,
      status: 2, step_payload: encodeScheduleStepPayload('schedule', { durationSeconds: 600, timerCondition: 'NEVER', prompt: 'Wake up check' }) }, { idx: 3,
      step_type: 15, status: 3 }], genRows: [{ idx: 0, data: encodeGenMetadataRow({ inTok: 10_000, cacheRead: 130_800, maxCtx: 256_000 }) }],
      trajMeta: encodeTrajectoryMeta({ rootId: cidMain }) });
    const snapMain = readConversationContextSnapshot(cidMain, dirs); expectFields(snapMain, { isChild: false, alreadyCompacted: false, ctx: 140_800, ctxPct: 55 });
    expectFields(snapMain?.activeTimer, { waitSec: 600, kind: 'timer' });
    const docCheck = verifyLiveScheduleStepDecoder(dirs.conversationsDir); equal(docCheck.status, 'verified'); assert.ok(docCheck.scheduleRows >= 1);
    const cidChild = '22222222-2222-4222-8222-222222222222';
    createFixtureDb(dirs.conversationsDir, cidChild, { steps: [{ idx: 0, step_type: 14, status: 3 }, { idx: 1, step_type: 132, status: 2,
      step_payload: encodeScheduleStepPayload('schedule', { DurationSeconds: 600 }) }], genRows: [{ idx: 0, data: encodeGenMetadataRow({ inTok: 150_000,
      cacheRead: 0, maxCtx: 256_000 }) }], trajMeta: encodeTrajectoryMeta({ parentId: cidMain, rootId: cidMain }) });
    equal(readConversationContextSnapshot(cidChild, dirs)?.isChild, true);
    const cidCp = '33333333-3333-4333-8333-333333333333';
    createFixtureDb(dirs.conversationsDir, cidCp, { steps: [{ idx: 0, step_type: 14, status: 3 }, { idx: 1, step_type: 15, status: 3 }, { idx: 2, step_type: 23,
      status: 3 }], genRows: [{ idx: 0, data: encodeGenMetadataRow({ inTok: 200_000, cacheRead: 0, maxCtx: 256_000 }) }] });
    equal(readConversationContextSnapshot(cidCp, dirs)?.alreadyCompacted, true);
    const cidFailedCp = '44444444-4444-4444-8444-444444444444';
    createFixtureDb(dirs.conversationsDir, cidFailedCp, { steps: [{ idx: 0, step_type: 14, status: 3 }, { idx: 1, step_type: 132, status: 2,
      step_payload: encodeScheduleStepPayload('schedule', { CronExpression: '*/10 * * * *' }) }, { idx: 2, step_type: 15, status: 3 }, { idx: 3, step_type: 23,
      status: 4 }], genRows: [{ idx: 0, data: encodeGenMetadataRow({ inTok: 160_000, cacheRead: 0, maxCtx: 256_000 }) }] });
    const failedSnap = readConversationContextSnapshot(cidFailedCp, dirs); equal(failedSnap?.alreadyCompacted, false);
    equal(failedSnap?.activeTimer?.waitSec, 600);
    const cidRecurring = '55555555-5555-4555-8555-555555555555';
    createFixtureDb(dirs.conversationsDir, cidRecurring, { steps: [{ idx: 0, step_type: 14, status: 3 }, { idx: 1, step_type: 132, status: 2,
      step_payload: encodeScheduleStepPayload('schedule', { CronExpression: '*/10 * * * *' }) }, { idx: 2, step_type: 15, status: 3 }, { idx: 3, step_type: 23,
      status: 3 }, { idx: 4, step_type: 15, status: 3 }], genRows: [{ idx: 0, data: encodeGenMetadataRow({ inTok: 150_000, cacheRead: 0, maxCtx: 256_000 }) }] });
    const recSnap = readConversationContextSnapshot(cidRecurring, dirs); equal(recSnap?.alreadyCompacted, false); equal(recSnap?.activeTimer?.waitSec, 600);
  } finally { dirs.cleanup(); }
});

test('evaluateCompactHookEvent enforces triggers, opus-gate continuation refresh, lease guard, anti-loop & CLI', () => {
  const dirs = makeTempDirs('ac-hook-'), cid = 'conv_hook_test_1234';
  const hookOpts = (extra = {}) => ({ stateDir: dirs.stateDir, studioPrefsFile: dirs.studioPrefsFile, requestsDir: dirs.requestsDir,
    pluginDataDir: dirs.pluginDataDir, conversationsDir: dirs.conversationsDir, now: 1_000_000, ...extra });
  try {
    writeJson(dirs.studioPrefsFile, { ...DEFAULT_STUDIO_PREFS, autoCompactMode: 'off' });
    evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL' }, hookOpts({ ctxSnapshot: { isChild: false,
      alreadyCompacted: false, ctxPct: 75, ctx: 192000, limit: 256000, lastGenIdx: 5, activeTimer: { waitSec: 600, kind: 'timer' } } }));
    equal(fs.existsSync(join(dirs.requestsDir, `${cid}.json`)), false); writeJson(dirs.studioPrefsFile, { ...DEFAULT_STUDIO_PREFS, autoCompactMode: 'auto' });
    evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL' }, hookOpts({ ctxSnapshot: { isChild: false,
      alreadyCompacted: false, ctxPct: 70, ctx: 180000, limit: 256000, lastGenIdx: 5, activeTimer: { waitSec: 120, kind: 'timer' } } }));
    equal(fs.existsSync(join(dirs.requestsDir, `${cid}.json`)), false);
    evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL' }, hookOpts({ ctxSnapshot: { isChild: false,
      alreadyCompacted: false, ctxPct: 35, ctx: 90000, limit: 256000, lastGenIdx: 5, activeTimer: { waitSec: 600, kind: 'timer' } } }));
    equal(fs.existsSync(join(dirs.requestsDir, `${cid}.json`)), false);
    evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL' }, hookOpts({ ctxSnapshot: { isChild: true,
      alreadyCompacted: false, ctxPct: 85, ctx: 220000, limit: 256000, lastGenIdx: 5, activeTimer: { waitSec: 600, kind: 'timer' } } }));
    equal(fs.existsSync(join(dirs.requestsDir, `${cid}.json`)), false);
    evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL', continuationActive: false }, hookOpts({
      now: 1_000_000, ctxSnapshot: { isChild: false, alreadyCompacted: false, ctxPct: 54, ctx: 138000, limit: 256000, lastGenIdx: 10, activeTimer: { waitSec: 600,
      kind: 'timer' } } }));
    const req1 = readAutoCompactRequest(cid, dirs); expectFields(req1, { kind: 'long_timer', genIdx: 10, ctxPct: 54 });
    evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL', continuationActive: true }, hookOpts({
      now: 1_015_000, ctxSnapshot: { isChild: false, alreadyCompacted: false, ctxPct: 58, ctx: 148000, limit: 256000, lastGenIdx: 14, activeTimer: { waitSec: 600,
      kind: 'timer' } } }));
    const req2 = readAutoCompactRequest(cid, dirs); expectFields(req2, { genIdx: 14, ctxPct: 58 });
    const claim = claimAutoCompactRequest({ cascadeId: cid, requestId: req2.id }, { ...dirs, now: 1_016_000 }); equal(claim.matched, true);
    evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL', continuationActive: true }, hookOpts({
      now: 1_017_000, ctxSnapshot: { isChild: false, alreadyCompacted: false, ctxPct: 62, ctx: 158000, limit: 256000, lastGenIdx: 16, activeTimer: { waitSec: 600,
      kind: 'timer' } } }));
    equal(readAutoCompactRequest(cid, dirs)?.genIdx, 14);
    commitAutoCompactRequest({ cascadeId: cid, requestId: req2.id, claimToken: claim.claimToken }, { ...dirs, now: 1_018_000 });
    equal(readAutoCompactRequest(cid, dirs)?.consumed, true);
    writeJson(dirs.studioPrefsFile, { ...DEFAULT_STUDIO_PREFS, autoCompactMode: 'auto', autoCompactHighWaterPct: 80, autoCompactTriggers: { longTimer: true,
      modelRequest: true, highWater: true } });
    evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL' }, hookOpts({ now: 1_050_000, ctxSnapshot: {
      isChild: false, alreadyCompacted: false, ctxPct: 85, ctx: 217000, limit: 256000, lastGenIdx: 20, activeTimer: null } }));
    equal(readAutoCompactRequest(cid, dirs)?.consumed, true);
    evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL' }, hookOpts({ now: 1_200_000, ctxSnapshot: {
      isChild: false, alreadyCompacted: false, ctxPct: 85, ctx: 217000, limit: 256000, lastGenIdx: 20, activeTimer: null } }));
    const hwReq = readAutoCompactRequest(cid, dirs); expectFields(hwReq, { kind: 'high_water', consumed: false });
    const cidCli = 'conv_cli_req_5678';
    const cliOut = spawnSync(process.execPath, [join(REPO, 'studio', 'plugin', 'maga-auto-compact', 'hooks', 'compact-check.mjs'), '--request', '--cid', cidCli,
      '--reason', 'Phase 1 research finished'], { env: { ...process.env, ANTI_CLAUDE_STATE_DIR: dirs.stateDir, PLUGIN_DATA: dirs.pluginDataDir }, encoding: 'utf8',
      timeout: 3000 });
    equal(cliOut.status, 0, cliOut.stderr); equal(JSON.parse(cliOut.stdout.trim()).action, 'queued');
    evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: cidCli, terminationReason: 'NO_TOOL_CALL' }, hookOpts({ now: Date.now(), ctxSnapshot: {
      isChild: false, alreadyCompacted: false, ctxPct: 42, ctx: 108000, limit: 256000, lastGenIdx: 7, activeTimer: null } }));
    equal(readAutoCompactRequest(cidCli, dirs)?.kind, 'model_request'); clearCompactState({ cid: cidCli }, dirs);
    equal(readAutoCompactRequest(cidCli, dirs), null); equal(requestAutoCompact({ cid: 'bad' }, dirs).ok, false);
  } finally { dirs.cleanup(); }
});

test('auto-compact daemon service handles plugin sync, TTL expiry, and two-phase CAS lease', async () => {
  const dirs = makeTempDirs('ac-svc-'), cid = 'conv_svc_lease_999';
  try {
    equal(isAutoCompactPluginInstalled(dirs), false);
    const syncRes = syncAutoCompactPlugin({}, dirs); expectFields(syncRes, { ok: true, installed: true });
    const now = 2_000_000;
    writeAutoCompactRequest(cid, { schema: 1, id: 'req_abc', cid, kind: 'long_timer', mode: 'auto', ctxPct: 60, ts: now, consumed: false, dismissed: false }, {
      ...dirs, now });
    const st1 = getAutoCompactStatus({ cascadeId: cid }, { ...dirs, now: now + 1000 }); equal(st1.request?.id, 'req_abc');
    const c1 = claimAutoCompactRequest({ cascadeId: cid, requestId: 'req_abc' }, { ...dirs, now: now + 2000 }); equal(c1.matched, true); assert.ok(c1.claimToken);
    equal(claimAutoCompactRequest({ cascadeId: cid, requestId: 'req_abc' }, { ...dirs, now: now + 3000 }).matched, false);
    equal(getAutoCompactStatus({ cascadeId: cid }, { ...dirs, now: now + 3000 }).request, null);
    equal(releaseAutoCompactRequest({ cascadeId: cid, requestId: 'req_abc', claimToken: c1.claimToken }, { ...dirs, now: now + 4000 }).matched, true);
    equal(getAutoCompactStatus({ cascadeId: cid }, { ...dirs, now: now + 4500 }).request?.id, 'req_abc');
    const c2 = claimAutoCompactRequest({ cascadeId: cid, requestId: 'req_abc' }, { ...dirs, now: now + 5000 }); equal(c2.matched, true);
    const afterLease = now + 5000 + AUTO_COMPACT_LEASE_TTL_MS + 100;
    equal(getAutoCompactStatus({ cascadeId: cid }, { ...dirs, now: afterLease }).request?.id, 'req_abc');
    equal(commitAutoCompactRequest({ cascadeId: cid, requestId: 'req_abc', claimToken: 'wrong-token' }, { ...dirs, now: afterLease }).matched, false);
    equal(commitAutoCompactRequest({ cascadeId: cid, requestId: 'req_abc', claimToken: c2.claimToken }, { ...dirs, now: afterLease }).matched, true);
    equal(getAutoCompactStatus({ cascadeId: cid }, { ...dirs, now: afterLease + 10 }).request, null);
    writeAutoCompactRequest(cid, { schema: 1, id: 'req_old', cid, kind: 'long_timer', ctxPct: 60, ts: now, consumed: false, dismissed: false }, { ...dirs, now });
    equal(getAutoCompactStatus({ cascadeId: cid }, { ...dirs, now: now + AUTO_COMPACT_REQUEST_TTL_MS + 1 }).request, null);
    writeAutoCompactRequest(cid, { schema: 1, id: 'req_dis', cid, kind: 'long_timer', ctxPct: 60, ts: now, consumed: false, dismissed: false }, { ...dirs, now });
    const disRes = await handleAutoCompactRpc('compact.request.dismiss', { cascadeId: cid, requestId: 'req_dis' }, dirs);
    equal(disRes.matched, true); equal(readAutoCompactRequest(cid, dirs)?.dismissed, true);
    const rmRes = syncAutoCompactPlugin({ remove: true }, dirs); equal(rmRes.installed, false);
  } finally { dirs.cleanup(); }
});

test('createAutoCompactRuntime handles auto lease/commit, concurrent draft fallback pill, semi pill & live prefs', async () => {
  const dom = new JSDOM(`<!doctype html><html><body>
      <div data-testid="conversation-view" data-cascade-id="conv-ac-1">
        <div id="antigravity.agentSidePanelInputBox">
          <div data-lexical-editor="true"></div>
          <div class="agy-composer-footer">
            <div><button type="button">+</button></div>
            <div><button data-testid="input-send-button"></button></div>
          </div>
        </div>
      </div>
    </body></html>`, {
    url: 'http://127.0.0.1/c/conv-ac-1' });
  await withMockDom(dom, async () => {
    const rpcLog = [];
    let currentRequest = { schema: 1, id: 'req_auto_1', cid: 'conv-ac-1', kind: 'long_timer', mode: 'auto', ctxPct: 62, ts: Date.now() };
    let submitShouldSucceed = true;
    let compactStatus = 'idle';
    let triggerCalls = 0;
    window.__agyStudio = { detectCompactStatus: () => compactStatus, triggerConversationCompact: async (opts) => {
      triggerCalls += 1;
      const ed = document.querySelector('[data-lexical-editor="true"]');
      if (opts?.requireEmptyDraft && (ed?.textContent || '').trim().length > 0) { return false; }
      return submitShouldSucceed;
    } };
    window.__agProjectCall = async (action, payload) => {
      rpcLog.push({ action, payload });
      if (action === 'compact.status.get') return { ok: true, request: currentRequest };
      if (action === 'compact.request.claim') return { ok: true, matched: true, claimToken: 'lease_tok_1' };
      if (action === 'compact.request.commit') { currentRequest = null; return { ok: true, matched: true }; }
      if (action === 'compact.request.release' || action === 'compact.request.dismiss') { if (action === 'compact.request.dismiss') currentRequest = null;
      return { ok: true, matched: true }; }
      return { ok: true };
    };
    const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { autoCompactMode: 'auto' } });
    let autonomy = null;
    const runtime = createAutoCompactRuntime({ studioPrefs, settleDelayMs: 15, retryDelayMs: 0, onStateChange: () => autonomy?.sync?.() });
    autonomy = createAutonomyPillRuntime({ studioPrefs, compactController: runtime });
    try {
      const box = document.getElementById('antigravity.agentSidePanelInputBox'), footer = box.querySelector('.agy-composer-footer');
      const leftGroup = footer.children[0];
      runtime.write(null, { enabled: true, mode: 'auto', cid: 'conv-ac-1', box, footer, leftGroup, running: true, editorEmpty: true, langTag: 'zh' });
      runtime.write(null, { enabled: true, mode: 'auto', cid: 'conv-ac-1', box, footer, leftGroup, running: false, editorEmpty: true, langTag: 'zh' });
      await tick(50); equal(triggerCalls, 1); assert.ok(rpcLog.some((c) => c.action === 'compact.request.claim'));
      assert.ok(rpcLog.some((c) => c.action === 'compact.request.commit' && c.payload.claimToken === 'lease_tok_1'));
      equal(document.getElementById('agy-auto-compact-pill'), null);
      assert.ok(!document.getElementById('agy-autonomy-pill') || document.getElementById('agy-autonomy-pill').hidden === true);
      rpcLog.length = 0;
      currentRequest = { schema: 1, id: 'req_auto_draft', cid: 'conv-ac-1', kind: 'long_timer', mode: 'auto', ctxPct: 68, ts: Date.now() };
      const ed = box.querySelector('[data-lexical-editor="true"]');
      window.__agProjectCall = async (action, payload) => {
        rpcLog.push({ action, payload });
        if (action === 'compact.status.get') return { ok: true, request: currentRequest };
        if (action === 'compact.request.claim') {
          ed.textContent = 'user started typing mid-rpc';
          return { ok: true, matched: true, claimToken: 'lease_tok_2' };
        }
        return { ok: true, matched: true };
      };
      ed.textContent = '';
      runtime.write(null, { enabled: true, mode: 'auto', cid: 'conv-ac-1', box, footer, leftGroup, running: true, editorEmpty: true, langTag: 'zh' });
      runtime.write(null, { enabled: true, mode: 'auto', cid: 'conv-ac-1', box, footer, leftGroup, running: false, editorEmpty: true, langTag: 'zh' });
      await tick(50);
      assert.ok(rpcLog.some((c) => c.action === 'compact.request.release' && c.payload.claimToken === 'lease_tok_2'));
      equal(rpcLog.some((c) => c.action === 'compact.request.commit'), false); equal(ed.textContent, 'user started typing mid-rpc'); ed.textContent = '';
      runtime.sync(); autonomy.sync();
      const fallbackPill = document.getElementById('agy-autonomy-pill'); assert.ok(fallbackPill); equal(fallbackPill.getAttribute('data-maga-own'), '1');
      equal(fallbackPill.getAttribute('data-state'), 'compact'); studioPrefs.patch({ autoCompactMode: 'off' }); await tick(25);
      equal(document.getElementById('agy-autonomy-pill')?.hidden, true); assert.ok(rpcLog.some((c) => c.action === 'compact.request.dismiss')); rpcLog.length = 0;
      studioPrefs.patch({ autoCompactMode: 'semi' });
      currentRequest = { schema: 1, id: 'req_semi_1', cid: 'conv-ac-1', kind: 'long_timer', mode: 'auto', ctxPct: 55, ts: Date.now() };
      window.__agProjectCall = async (action, payload) => {
        rpcLog.push({ action, payload });
        if (action === 'compact.status.get') return { ok: true, request: currentRequest };
        if (action === 'compact.request.claim') return { ok: true, matched: true, claimToken: 'lease_tok_3' };
        if (action === 'compact.request.commit') { currentRequest = null; return { ok: true, matched: true }; }
        return { ok: true, matched: true };
      };
      runtime.write(null, { enabled: true, mode: 'semi', cid: 'conv-ac-1', box, footer, leftGroup, running: true, editorEmpty: true, langTag: 'zh' });
      runtime.write(null, { enabled: true, mode: 'semi', cid: 'conv-ac-1', box, footer, leftGroup, running: false, editorEmpty: true, langTag: 'zh' });
      await tick(50);
      const semiPill = document.getElementById('agy-autonomy-pill'); assert.ok(semiPill); equal(semiPill.getAttribute('data-state'), 'compact');
      match(semiPill.textContent, /55%/); semiPill.querySelector('.agy-auto-main').click(); equal(document.getElementById('agy-autonomy-menu'), null);
      await tick(30);
      assert.ok(rpcLog.some((c) => c.action === 'compact.request.commit' && c.payload.claimToken === 'lease_tok_3'));
      equal(document.getElementById('agy-autonomy-pill')?.getAttribute('data-state'), 'idle'); rpcLog.length = 0; compactStatus = 'compacted';
      currentRequest = { schema: 1, id: 'req_stale_cp', cid: 'conv-ac-1', kind: 'long_timer', ctxPct: 60, ts: Date.now() };
      runtime.write(null, { enabled: true, mode: 'semi', cid: 'conv-ac-1', box, footer, leftGroup, running: true, editorEmpty: true, langTag: 'zh' });
      runtime.write(null, { enabled: true, mode: 'semi', cid: 'conv-ac-1', box, footer, leftGroup, running: false, editorEmpty: true, langTag: 'zh' });
      await tick(50); equal(document.getElementById('agy-autonomy-pill')?.getAttribute('data-state'), 'idle');
      assert.ok(rpcLog.some((c) => c.action === 'compact.request.dismiss'));
    } finally { autonomy.dispose(); runtime.dispose(); studioPrefs.dispose(); }
  });
});

test('user/custom.js bridge triggerConversationCompact protects live drafts and submits plain /compact', async () => {
  const { code } = await buildUserCustomJs({ writeToRepo: false });
  const testCid = 'a1b2c3d4-1111-4222-8333-444455556666';
  const dom = new JSDOM(`<!doctype html><body>
      <div data-testid="conversation-view" data-cascade-id="${testCid}">
        <div id="antigravity.agentSidePanelInputBox">
          <div data-lexical-editor="true"></div>
        </div>
      </div>
    </body>`, {
    runScripts: 'outside-only', url: `http://127.0.0.1/c/${testCid}`, pretendToBeVisual: true });
  const { window } = dom;
  try {
    window.ctx = { modules: {}, onCleanup: () => {} }; window.eval(code);
    const box = window.document.getElementById('antigravity.agentSidePanelInputBox'), submitted = [];
    const slashDef = { title: 'compact', info: { name: 'compact', type: 1 } };
    box.__reactFiber$test = { memoizedProps: { cascadeId: testCid, isRunning: false, slashCommandItems: [slashDef],
      handleSubmit: async (items) => { submitted.push(items); } }, return: null };
    equal(typeof window.__agyStudio?.triggerConversationCompact, 'function'); equal(typeof window.__agyStudio?.detectCompactStatus, 'function');
    equal(await window.__agyStudio.triggerConversationCompact({ expectedCid: '00000000-0000-4000-8000-000000000000', requireEmptyDraft: true }), false);
    const ed = box.querySelector('[data-lexical-editor="true"]'); ed.textContent = 'keep my draft!';
    equal(await window.__agyStudio.triggerConversationCompact({ expectedCid: testCid, requireEmptyDraft: true }), false);
    equal(submitted.length, 0); ed.textContent = '';
    equal(await window.__agyStudio.triggerConversationCompact({ expectedCid: testCid, requireEmptyDraft: true }), true);
    equal(submitted.length, 1); equal(submitted[0][0].chunk.value.scopeItem.value.info.name, 'compact'); equal(submitted[0][1].chunk.value, ' ');
  } finally { window.close(); }
});

test('O_EXCL stale lock, commit interleave, resync/retry, pinned node, cooldown, fallback draft', async () => {
  const dirs = makeTempDirs('ac-p2-'), cid = 'conv_p2_lock_1234';
  try {
    const reqFile = join(dirs.requestsDir, `${cid}.json`), lockFile = `${reqFile}.lock`; fs.writeFileSync(lockFile, '99999:stale\n');
    const oldTime = new Date(Date.now() - 10_000); fs.utimesSync(lockFile, oldTime, oldTime);
    let ran = false; withRequestLock(reqFile, () => { ran = true; }); equal(ran, true); equal(fs.existsSync(lockFile), false);
    const now = 3_000_000;
    writeAutoCompactRequest(cid, { schema: 1, id: 'req_old', cid, ts: now, consumed: false, dismissed: false }, { ...dirs, now });
    const claimOld = claimAutoCompactRequest({ cascadeId: cid, requestId: 'req_old' }, { ...dirs, now: now + 100 });
    equal(claimOld.matched, true);
    writeAutoCompactRequest(cid, { schema: 1, id: 'req_new', cid, ts: now + 200, consumed: false, dismissed: false }, { ...dirs, now: now + 200 });
    const commitOld = commitAutoCompactRequest({ cascadeId: cid, requestId: 'req_old', claimToken: claimOld.claimToken }, { ...dirs, now: now + 300 });
    equal(commitOld.matched, false); equal(readAutoCompactRequest(cid, dirs)?.id, 'req_new'); equal(readAutoCompactRequest(cid, dirs)?.consumed, false);
    const customNode = process.execPath, syncRes = syncAutoCompactPlugin({}, { ...dirs, nodeExecPath: customNode });
    equal(syncRes.ok, true);
    const syncedHooks = JSON.parse(fs.readFileSync(join(dirs.pluginsDir, 'maga-auto-compact', 'hooks.json'), 'utf8'));
    const repoHooks = JSON.parse(fs.readFileSync(join(REPO, 'studio', 'plugin', 'maga-auto-compact', 'hooks.json'), 'utf8'));
    equal(repoHooks['maga-auto-compact'].Stop[0].command, 'node ./hooks/compact-check.mjs');
    const normNode = (p) => {
      const rp = (fs.realpathSync.native || fs.realpathSync)(p);
      return process.platform === 'win32' ? rp.toLowerCase() : rp;
    };
    equal(normNode(extractHookNodeBin(syncedHooks)), normNode(customNode));
    assert.ok(syncedHooks['maga-auto-compact'].Stop[0].command.endsWith('./hooks/compact-check.mjs'));
    const nodeCheck = verifyInstalledHookNodeRuntime(dirs); expectFields(nodeCheck, { ok: true, sqliteSupported: true });
    writeJson(dirs.studioPrefsFile, { ...DEFAULT_STUDIO_PREFS, autoCompactMode: 'auto' });
    evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL' }, { ...dirs, now: 4_000_000, ctxSnapshot: {
      isChild: false, alreadyCompacted: false, ctxPct: 60, ctx: 150000, limit: 256000, lastGenIdx: 12, activeTimer: { waitSec: 600, kind: 'timer' } } });
    const qPre = requestAutoCompact({ cid, reason: 'Check pre-commit cooldown' }, { ...dirs, now: 4_010_000 });
    expectFields(qPre, { action: 'queued', cooldownRemainingSec: undefined });
    const writtenReq = readAutoCompactRequest(cid, dirs);
    const qClaim = claimAutoCompactRequest({ cascadeId: cid, requestId: writtenReq.id }, { ...dirs, now: 4_000_000 });
    commitAutoCompactRequest({ cascadeId: cid, requestId: writtenReq.id, claimToken: qClaim.claimToken }, { ...dirs, now: 4_000_000 });
    const qRes = requestAutoCompact({ cid, reason: 'Check cooldown' }, { ...dirs, now: 4_030_000 });
    expectFields(qRes, { action: 'queued', cooldownRemainingSec: 90 });
  } finally { dirs.cleanup(); }
  {
    const dom = new JSDOM(`<!doctype html><html><body>
        <div data-testid="conversation-view" data-cascade-id="conv-p2-ui">
          <div id="antigravity.agentSidePanelInputBox">
            <div data-lexical-editor="true"></div>
            <div class="agy-composer-footer"><div></div><div></div></div>
          </div>
        </div>
      </body></html>`, {
      url: 'http://127.0.0.1/c/conv-p2-ui' });
    await withMockDom(dom, async () => {
      let statusGets = 0;
      let commitCalls = 0;
      let activeReq = { schema: 1, id: 'req_stale_id', cid: 'conv-p2-ui', kind: 'long_timer', ctxPct: 60, ts: Date.now() };
      let triggerCount = 0;
      window.__agyStudio = { detectCompactStatus: () => 'idle', triggerConversationCompact: async () => { triggerCount += 1; return true; } };
      window.__agProjectCall = async (action, payload) => {
        if (action === 'compact.status.get') { statusGets += 1; return { ok: true, request: activeReq }; }
        if (action === 'compact.request.claim') {
          if (payload.requestId === 'req_stale_id') {
            activeReq = { schema: 1, id: 'req_fresh_id', cid: 'conv-p2-ui', kind: 'long_timer', ctxPct: 65, ts: Date.now() };
            return { ok: true, matched: false };
          }
          return { ok: true, matched: true, claimToken: 'tok_fresh' };
        }
        if (action === 'compact.request.commit') {
          commitCalls += 1;
          if (commitCalls === 1) return { ok: true, matched: false };
          activeReq = null;
          return { ok: true, matched: true };
        }
        return { ok: true, matched: true };
      };
      const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { autoCompactMode: 'auto' } });
      const runtime = createAutoCompactRuntime({ studioPrefs, settleDelayMs: 10, retryDelayMs: 0, commitRetryDelayMs: 10 });
      try {
        const box = document.getElementById('antigravity.agentSidePanelInputBox'), footer = box.querySelector('.agy-composer-footer');
        runtime.write(null, { enabled: true, mode: 'auto', cid: 'conv-p2-ui', box, footer, leftGroup: footer.children[0], running: true, editorEmpty: true,
          langTag: 'zh' });
        runtime.write(null, { enabled: true, mode: 'auto', cid: 'conv-p2-ui', box, footer, leftGroup: footer.children[0], running: false, editorEmpty: true,
          langTag: 'zh' });
        await waitUntil(() => statusGets >= 2 && triggerCount === 1 && commitCalls === 2);
        assert.ok(statusGets >= 2, `expected resync fetchStatus after claim mismatch, got ${statusGets}`); equal(triggerCount, 1); equal(commitCalls, 2);
      } finally { runtime.dispose(); studioPrefs.dispose(); }
    });
    const { code } = await buildUserCustomJs({ writeToRepo: false });
    const testCid = 'b2c3d4e5-2222-4333-8444-555566667777';
    const fbDom = new JSDOM(`<!doctype html><body>
        <div data-testid="conversation-view" data-cascade-id="${testCid}">
          <div id="antigravity.agentSidePanelInputBox">
            <div data-lexical-editor="true"></div>
          </div>
        </div>
      </body>`, {
      runScripts: 'outside-only', url: `http://127.0.0.1/c/${testCid}`, pretendToBeVisual: true });
    try {
      const w = fbDom.window; w.ctx = { modules: {}, onCleanup: () => {} }; w.eval(code);
      const box = w.document.getElementById('antigravity.agentSidePanelInputBox');
      const ed = box.querySelector('[data-lexical-editor="true"]');
      box.__reactFiber$fb = { memoizedProps: { value: { inputBoxRef: { current: { lexicalRef: { current: { getRootElement: () => ed } } } } } }, return: null };
      const ok = await w.__agyStudio.triggerConversationCompact({ expectedCid: testCid, requireEmptyDraft: true }); equal(ok, false); equal(ed.textContent, '');
    } finally { fbDom.window.close(); }
  }
});

test('classifyQuietBoundary enforces strict fail-closed quiet boundaries across steps and summaries', () => {
  const dirs = makeTempDirs('ac-qb-');
  try {
    const cid = 'aaaaaaaa-1111-4111-8111-111111111111', prefs = { ...DEFAULT_STUDIO_PREFS, autoCompactMinWaitSec: 300 };
    createFixtureDb(dirs.conversationsDir, cid, { steps: [{ idx: 0, step_type: 14, status: 3 }, { idx: 1, step_type: 15, status: 3 }] });
    equal(classifyQuietBoundary(cid, prefs, { ...dirs, requireDb: true }).quiet, true);
    const cidDaemon = 'aaaaaaaa-1111-4111-8111-111111111112';
    createFixtureDb(dirs.conversationsDir, cidDaemon, { steps: [{ idx: 0, step_type: 14, status: 3 }, { idx: 1, step_type: 132, status: 2,
      step_payload: encodeScheduleStepPayload('run_command', { CommandLine: 'npm run dev', IsDaemon: true }) }, { idx: 2, step_type: 15, status: 3 }] });
    equal(classifyQuietBoundary(cidDaemon, prefs, { ...dirs, requireDb: true }).quiet, true);
    const cidCmd = 'aaaaaaaa-1111-4111-8111-111111111113';
    createFixtureDb(dirs.conversationsDir, cidCmd, { steps: [{ idx: 0, step_type: 14, status: 3 }, { idx: 1, step_type: 132, status: 2,
      step_payload: encodeScheduleStepPayload('run_command', { CommandLine: 'sleep 10', IsDaemon: false }) }, { idx: 2, step_type: 15, status: 3 }] });
    const rCmd = classifyQuietBoundary(cidCmd, prefs, { ...dirs, requireDb: true }); expectFields(rCmd, { quiet: false, reason: 'running_command' });
    const cidShort = 'aaaaaaaa-1111-4111-8111-111111111114';
    createFixtureDb(dirs.conversationsDir, cidShort, { steps: [{ idx: 1, step_type: 132, status: 2, step_payload: encodeScheduleStepPayload('schedule', {
      durationSeconds: 120 }) }] });
    equal(classifyQuietBoundary(cidShort, prefs, { ...dirs, requireDb: true }).reason, 'short_timer');
    const cidCondTimer = 'aaaaaaaa-1111-4111-8111-111111111115';
    createFixtureDb(dirs.conversationsDir, cidCondTimer, { steps: [{ idx: 1, step_type: 132, status: 2, step_payload: encodeScheduleStepPayload('schedule', {
      DurationSeconds: 600, TimerCondition: `${cidCondTimer}/task-242` }) }] });
    equal(classifyQuietBoundary(cidCondTimer, prefs, { ...dirs, requireDb: true }).reason, 'conditioned_timer');
    const cidCondCron = 'aaaaaaaa-1111-4111-8111-111111111116';
    createFixtureDb(dirs.conversationsDir, cidCondCron, { steps: [{ idx: 1, step_type: 132, status: 2, step_payload: encodeScheduleStepPayload('schedule', {
      CronExpression: '*/15 * * * *', TimerCondition: 'any' }) }] });
    equal(classifyQuietBoundary(cidCondCron, prefs, { ...dirs, requireDb: true }).reason, 'conditioned_timer');
    const cidLongCron = 'aaaaaaaa-1111-4111-8111-111111111117';
    createFixtureDb(dirs.conversationsDir, cidLongCron, { steps: [{ idx: 1, step_type: 132, status: 2, step_payload: encodeScheduleStepPayload('schedule', {
      CronExpression: '*/15 * * * *', TimerCondition: 'NEVER' }) }] });
    equal(classifyQuietBoundary(cidLongCron, prefs, { ...dirs, requireDb: true }).quiet, true);
    const blockCases = [['aaaaaaaa-1111-4111-8111-111111111118', { idx: 1, step_type: 127, status: 2 }, 'active_subagent'], [
      'aaaaaaaa-1111-4111-8111-111111111119', { idx: 1, step_type: 132, status: 2, step_payload: encodeScheduleStepPayload('swarm_wait', {}) }, 'active_subagent'],
      ['aaaaaaaa-1111-4111-8111-111111111120', { idx: 1, step_type: 132, status: 2, step_payload: encodeScheduleStepPayload('ask_question', {}) },
      'waiting_question'], ['aaaaaaaa-1111-4111-8111-111111111121', { idx: 1, step_type: 132, status: 2, step_payload: encodeScheduleStepPayload('exit_plan_mode',
      {}) }, 'waiting_plan_approval'], ['aaaaaaaa-1111-4111-8111-111111111122', { idx: 1, step_type: 132, status: 2, step_payload: encodeScheduleStepPayload(
      'unknown_future_tool', {}) }, 'active_unknown_step'], ['aaaaaaaa-1111-4111-8111-111111111123', { idx: 1, step_type: 132, status: 8,
      step_payload: encodeScheduleStepPayload('run_command', { IsDaemon: true }) }, 'waiting_approval'], ['aaaaaaaa-1111-4111-8111-111111111124', { idx: 1,
      step_type: 15, status: 2 }, 'planner_running']];
    for (const [bCid, step, expectedReason] of blockCases) {
      createFixtureDb(dirs.conversationsDir, bCid, { steps: [step] });
      const res = classifyQuietBoundary(bCid, prefs, { ...dirs, requireDb: true }); equal(res.quiet, false, `expected ${bCid} (${expectedReason}) to block`);
      equal(res.reason, expectedReason);
    }
    const cidCoordParked = 'aaaaaaaa-1111-4111-8111-111111111125', cidCoordBusy = 'aaaaaaaa-1111-4111-8111-111111111126';
    createFixtureDb(dirs.conversationsDir, cidCoordParked, { steps: [{ idx: 1, step_type: 15, status: 3 }] });
    createFixtureDb(dirs.conversationsDir, cidCoordBusy, { steps: [{ idx: 1, step_type: 15, status: 3 }] });
    const summariesDbPath = createSummariesFixtureDb(dirs.root, [{ cid: cidCoordParked, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: true }, {
      cid: 'bbbbbbbb-1111-4111-8111-111111111101', parentCid: cidCoordParked, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: false }, { cid: cidCoordBusy,
      status: 'CASCADE_RUN_STATUS_IDLE' }, { cid: 'bbbbbbbb-1111-4111-8111-111111111102', parentCid: cidCoordBusy, status: 'CASCADE_RUN_STATUS_RUNNING',
      notFullyIdle: true }]);
    equal(classifyQuietBoundary(cidCoordParked, prefs, { ...dirs, summariesDbPath, requireDb: true }).quiet, true);
    const busyRes = classifyQuietBoundary(cidCoordBusy, prefs, { ...dirs, summariesDbPath, requireDb: true });
    expectFields(busyRes, { quiet: false, reason: 'active_child_conversation' });
    writeJson(dirs.studioPrefsFile, { ...DEFAULT_STUDIO_PREFS, autoCompactMode: 'auto' });
    writeAutoCompactRequest(cidCmd, { schema: 2, id: 'req_cmd', cid: cidCmd, kind: 'high_water', ctxPct: 85, ts: 5_000_000, consumed: false, dismissed: false }, {
      ...dirs, now: 5_000_000 });
    const blockedStatus = getAutoCompactStatus({ cascadeId: cidCmd }, { ...dirs, summariesDbPath, now: 5_005_000 });
    expectFields(blockedStatus, { request: null, blocked: true, blockedReason: 'running_command' });
    const cmdDb = new DatabaseSync(join(dirs.conversationsDir, `${cidCmd}.db`)); cmdDb.prepare('UPDATE steps SET status = 3 WHERE idx = 1').run(); cmdDb.close();
    const unblockedStatus = getAutoCompactStatus({ cascadeId: cidCmd }, { ...dirs, summariesDbPath, now: 5_006_000 });
    equal(unblockedStatus.request?.id, 'req_cmd');
  } finally { dirs.cleanup(); }
});

test('intent-only Stop hook preserves autoCount across expiry and verifyCommittedCompaction rolls back unconfirmed commits', () => {
  const dirs = makeTempDirs('ac-ledger-');
  try {
    const cid = 'cccccccc-1111-4111-8111-111111111111';
    writeJson(dirs.studioPrefsFile, { ...DEFAULT_STUDIO_PREFS, autoCompactMode: 'auto', autoCompactHighWaterPct: 80, autoCompactTriggers: { longTimer: true,
      modelRequest: true, highWater: true } });
    createFixtureDb(dirs.conversationsDir, cid, { steps: [{ idx: 0, step_type: 14, status: 3 }, { idx: 1, step_type: 15, status: 3 }], genRows: [{ idx: 20,
      data: encodeGenMetadataRow({ inTok: 10_000, cacheRead: 210_000, maxCtx: 256_000 }) }] });
    for (let i = 0; i < 14; i++) {
      const ts = 10_000_000 + i * (AUTO_COMPACT_REQUEST_TTL_MS + 5000);
      evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL' }, { ...dirs, now: ts });
      const req = readAutoCompactRequest(cid, dirs); expectFields(req, { kind: 'high_water', autoCount: 0 });
    }
    const req1 = readAutoCompactRequest(cid, dirs), tCommit = req1.ts + 4000;
    const cl1 = claimAutoCompactRequest({ cascadeId: cid, requestId: req1.id }, { ...dirs, now: tCommit });
    const cm1 = commitAutoCompactRequest({ cascadeId: cid, requestId: req1.id, claimToken: cl1.claimToken }, { ...dirs, now: tCommit });
    expectFields(cm1, { matched: true, autoCount: 1 }); equal(readAutoCompactRequest(cid, dirs)?.verified, false);
    equal(verifyCommittedCompaction(cid, { ...dirs, now: tCommit + 10_000 }).status, 'pending');
    const tExpire = tCommit + AUTO_COMPACT_VERIFY_TIMEOUT_MS + 1000;
    const vUnconf = verifyCommittedCompaction(cid, { ...dirs, now: tExpire }); expectFields(vUnconf, { status: 'unconfirmed', autoCount: 0 });
    const afterRollback = readAutoCompactRequest(cid, dirs); equal(afterRollback?.backoffUntil, tExpire + AUTO_COMPACT_UNCONFIRMED_BACKOFF_MS);
    evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL' }, { ...dirs, now: tExpire + 10_000 });
    equal(readAutoCompactRequest(cid, dirs)?.verified, 'unconfirmed');
    const tRetry = tExpire + AUTO_COMPACT_UNCONFIRMED_BACKOFF_MS + 1000;
    evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL' }, { ...dirs, now: tRetry });
    const req2 = readAutoCompactRequest(cid, dirs); equal(req2?.consumed, false);
    const cl2 = claimAutoCompactRequest({ cascadeId: cid, requestId: req2.id }, { ...dirs, now: tRetry + 4000 });
    commitAutoCompactRequest({ cascadeId: cid, requestId: req2.id, claimToken: cl2.claimToken }, { ...dirs, now: tRetry + 4000 });
    const db = new DatabaseSync(join(dirs.conversationsDir, `${cid}.db`)); db.prepare('INSERT INTO steps (idx, step_type, status) VALUES (?, 23, 3)').run(2);
    db.close();
    const vOk = verifyCommittedCompaction(cid, { ...dirs, now: tRetry + 15_000 }); equal(vOk.status, 'verified');
    equal(readAutoCompactRequest(cid, dirs)?.autoCount, 1);
    const cidMr = 'cccccccc-1111-4111-8111-111111111112';
    createFixtureDb(dirs.conversationsDir, cidMr, { steps: [{ idx: 0, step_type: 14, status: 3 }, { idx: 1, step_type: 132, status: 2,
      step_payload: encodeScheduleStepPayload('run_command', { CommandLine: 'npm test' }) }, { idx: 2, step_type: 15, status: 3 }], genRows: [{ idx: 5,
      data: encodeGenMetadataRow({ inTok: 10_000, cacheRead: 92_400, maxCtx: 256_000 }) }] });
    const tMr = tRetry + 20_000; equal(requestAutoCompact({ cid: cidMr, reason: 'Finish stage 1' }, { ...dirs, now: tMr }).action, 'queued');
    evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: cidMr, terminationReason: 'NO_TOOL_CALL' }, { ...dirs, now: tMr + 1000 });
    const mrReq = readAutoCompactRequest(cidMr, dirs); expectFields(mrReq, { kind: 'model_request', ctxPct: 40 });
    const mrBlocked = getAutoCompactStatus({ cascadeId: cidMr }, { ...dirs, now: tMr + 5000 });
    expectFields(mrBlocked, { request: null, blocked: true, blockedReason: 'running_command' });
    const dbMr = new DatabaseSync(join(dirs.conversationsDir, `${cidMr}.db`)); dbMr.prepare('UPDATE steps SET status = 3 WHERE idx = 1').run(); dbMr.close();
    const mrReady = getAutoCompactStatus({ cascadeId: cidMr }, { ...dirs, now: tMr + 6000 }); equal(mrReady.request?.id, mrReq.id);
    equal(mrReady.request?.kind, 'model_request');
  } finally { dirs.cleanup(); }
});

test('auto-compact-runner dispatches background & hidden chats only after settle grace and quiet boundary', async () => {
  const dirs = makeTempDirs('ac-runner-');
  try {
    const cidBg = 'dddddddd-1111-4111-8111-111111111111', cidFg = 'dddddddd-1111-4111-8111-111111111112';
    const cidHidden = 'dddddddd-1111-4111-8111-111111111113';
    writeJson(dirs.studioPrefsFile, { ...DEFAULT_STUDIO_PREFS, autoCompactMode: 'auto', autoCompactHighWaterPct: 80, autoCompactTriggers: { longTimer: true,
      modelRequest: true, highWater: true } });
    createFixtureDb(dirs.conversationsDir, cidBg, { steps: [{ idx: 0, step_type: 14, status: 3 }, { idx: 1, step_type: 132, status: 2,
      step_payload: encodeScheduleStepPayload('run_command', { CommandLine: 'pytest' }) }] });
    createFixtureDb(dirs.conversationsDir, cidFg, { steps: [{ idx: 0, step_type: 15, status: 3 }] });
    createFixtureDb(dirs.conversationsDir, cidHidden, { steps: [{ idx: 0, step_type: 15, status: 3 }] });
    const t0 = 20_000_000;
    writeAutoCompactRequest(cidBg, { schema: 2, id: 'r_bg', cid: cidBg, kind: 'high_water', ctxPct: 85, genIdx: 10, ts: t0, consumed: false, dismissed: false }, {
      ...dirs, now: t0 });
    writeAutoCompactRequest(cidFg, { schema: 2, id: 'r_fg', cid: cidFg, kind: 'high_water', ctxPct: 88, genIdx: 11, ts: t0, consumed: false, dismissed: false }, {
      ...dirs, now: t0 });
    writeAutoCompactRequest(cidHidden, { schema: 2, id: 'r_hid', cid: cidHidden, kind: 'high_water', ctxPct: 86, genIdx: 12, ts: t0, consumed: false,
      dismissed: false }, { ...dirs, now: t0 });
    const dispatchedCids = [];
    const presenceMap = { [cidBg]: { host: { id: 'h1' }, owned: true, active: false, visible: true, hasVisibleActiveHost: false, probeOk: true }, [cidFg]: {
      host: { id: 'h1' }, owned: true, active: true, visible: true, hasVisibleActiveHost: true, probeOk: true }, [cidHidden]: { host: { id: 'h1' }, owned: true,
      active: true, visible: false, hasVisibleActiveHost: false, probeOk: true } };
    const sEarly = await sweepAutoCompactRequests({ ...dirs, now: t0 + 1000, inspectHostPresence: async (cid) => presenceMap[cid],
      dispatchCompact: async (_host, cid) => { dispatchedCids.push(cid); return { ok: true, value: { ok: true } }; } });
    equal(sEarly.dispatched, 0);
    const sQuiet = await sweepAutoCompactRequests({ ...dirs, now: t0 + AUTO_COMPACT_SETTLE_GRACE_MS + 500, inspectHostPresence: async (cid) => presenceMap[cid],
      dispatchCompact: async (_host, cid) => { dispatchedCids.push(cid); return { ok: true, value: { ok: true } }; } });
    equal(sQuiet.dispatched, 1); deepEqual(dispatchedCids, [cidHidden]); equal(readAutoCompactRequest(cidHidden, dirs)?.consumed, true);
    equal(readAutoCompactRequest(cidFg, dirs)?.consumed, false); equal(readAutoCompactRequest(cidBg, dirs)?.blockedReason, 'running_command');
    const dbBg = new DatabaseSync(join(dirs.conversationsDir, `${cidBg}.db`)); dbBg.prepare('UPDATE steps SET status = 3 WHERE idx = 1').run(); dbBg.close();
    const sBg = await sweepAutoCompactRequests({ ...dirs, now: t0 + AUTO_COMPACT_SETTLE_GRACE_MS + 4000, inspectHostPresence: async (cid) => presenceMap[cid],
      dispatchCompact: async (_host, cid) => { dispatchedCids.push(cid); return { ok: true, value: { ok: true } }; } });
    equal(sBg.dispatched, 1); deepEqual(dispatchedCids, [cidHidden, cidBg]); equal(readAutoCompactRequest(cidBg, dirs)?.consumed, true);
    const cidSemi = 'dddddddd-1111-4111-8111-111111111114'; createFixtureDb(dirs.conversationsDir, cidSemi, { steps: [{ idx: 0, step_type: 15, status: 3 }] });
    writeAutoCompactRequest(cidSemi, { schema: 2, id: 'r_semi', cid: cidSemi, kind: 'high_water', ctxPct: 90, genIdx: 13, ts: t0, consumed: false,
      dismissed: false }, { ...dirs, now: t0 });
    writeJson(dirs.studioPrefsFile, { ...DEFAULT_STUDIO_PREFS, autoCompactMode: 'semi' });
    const sSemi = await sweepAutoCompactRequests({ ...dirs, now: t0 + 10_000, inspectHostPresence: async () => presenceMap[cidBg], dispatchCompact: async () => ({
      ok: true, value: { ok: true } }) });
    equal(sSemi.dispatched, 0); equal(readAutoCompactRequest(cidSemi, dirs)?.consumed, false);
    writeJson(dirs.studioPrefsFile, { ...DEFAULT_STUDIO_PREFS, autoCompactMode: 'auto' });
    const sRej = await sweepAutoCompactRequests({ ...dirs, now: t0 + 12_000, inspectHostPresence: async () => presenceMap[cidBg], dispatchCompact: async () => ({
      ok: true, value: { ok: false, error: 'compact_rejected_or_busy' } }) });
    equal(sRej.dispatched, 0);
    const semiReq = readAutoCompactRequest(cidSemi, dirs);
    expectFields(semiReq, { consumed: false, claimToken: undefined, blockedReason: 'compact_rejected_or_busy' });
    const prevEntries = Array.from(attachedTargets.entries()); attachedTargets.clear();
    try {
      attachedTargets.set('host-bg', { id: 'host-bg', hostConfirmed: true, type: 'page', trustedContextId: null, ws: { readyState: 1 },
        send: async (_method, params) => {
        if (params.expression.includes('getCapabilities')) { return { result: { result: { value: { capabilities: { reduxSummaries: true } } } } }; }
        return { result: { result: { value: { ok: true, owned: true, active: false, visible: true } } } };
      } });
      const pBg = await inspectCascadeHostPresence(cidBg); expectFields(pBg, { probeOk: true, owned: true, hasVisibleActiveHost: false });
      attachedTargets.set('host-fg', { id: 'host-fg', hostConfirmed: true, type: 'page', trustedContextId: null, ws: { readyState: 1 },
        send: async (_method, params) => {
        if (params.expression.includes('getCapabilities')) { return { result: { result: { value: { capabilities: { reduxSummaries: true } } } } }; }
        return { result: { result: { value: { ok: true, owned: true, active: true, visible: true } } } };
      } });
      const pFg = await inspectCascadeHostPresence(cidBg); equal(pFg.hasVisibleActiveHost, true);
    } finally { attachedTargets.clear(); for (const [k, v] of prevEntries) attachedTargets.set(k, v); }
  } finally { dirs.cleanup(); }
});

test('createAutoCompactRuntime refreshes on visibilitychange and retries across multi-step settle schedule', async () => {
  const dom = new JSDOM(`<!doctype html><html><body>
      <div data-testid="conversation-view" data-cascade-id="conv-vis-1">
        <div id="antigravity.agentSidePanelInputBox">
          <div data-lexical-editor="true"></div>
          <div class="agy-composer-footer"><div></div><div></div></div>
        </div>
      </div>
    </body></html>`, {
    url: 'http://127.0.0.1/c/conv-vis-1' });
  await withMockDom(dom, async () => {
    let statusCalls = 0;
    let triggerCalls = 0;
    let currentRequest = null; Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    window.__agyStudio = { detectCompactStatus: () => 'idle', triggerConversationCompact: async () => { triggerCalls += 1; return true; } };
    window.__agProjectCall = async (action) => {
      if (action === 'compact.status.get') {
        statusCalls += 1;
        if (statusCalls === 3) {
          currentRequest = { schema: 2, id: 'req_retry_3', cid: 'conv-vis-1', kind: 'high_water', ctxPct: 85, ts: Date.now() };
        }
        return { ok: true, request: currentRequest };
      }
      if (action === 'compact.request.claim') return { ok: true, matched: true, claimToken: 'tok_vis' };
      if (action === 'compact.request.commit') { currentRequest = null; return { ok: true, matched: true }; }
      return { ok: true, matched: true };
    };
    const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { autoCompactMode: 'auto' } });
    const runtime = createAutoCompactRuntime({ studioPrefs, settleDelayMs: 10, retryDelaysMs: [15, 20] });
    try {
      const box = document.getElementById('antigravity.agentSidePanelInputBox'), footer = box.querySelector('.agy-composer-footer');
      runtime.write(null, { enabled: true, mode: 'auto', cid: 'conv-vis-1', box, footer, leftGroup: footer.children[0], running: true, editorEmpty: true,
        langTag: 'zh' });
      runtime.write(null, { enabled: true, mode: 'auto', cid: 'conv-vis-1', box, footer, leftGroup: footer.children[0], running: false, editorEmpty: true,
        langTag: 'zh' });
      await waitUntil(() => statusCalls >= 3 && triggerCalls === 1);
      assert.ok(statusCalls >= 3, `expected >= 3 status polls across multi-step retry, got ${statusCalls}`); equal(triggerCalls, 1);
      currentRequest = { schema: 2, id: 'req_vis_wake', cid: 'conv-vis-1', kind: 'long_timer', ctxPct: 64, ts: Date.now() };
      const callsBefore = statusCalls; Object.defineProperty(document, 'hidden', { value: false, configurable: true });
      document.dispatchEvent(new window.Event('visibilitychange')); await waitUntil(() => statusCalls > callsBefore && triggerCalls === 2);
      assert.ok(statusCalls > callsBefore); equal(triggerCalls, 2);
    } finally { runtime.dispose(); studioPrefs.dispose(); }
  });
});

test('foreground auto-compact unblocks during timer waits, re-polls after 8s blocked cache & blocks on handoff busy', async () => {
  const cid = 'conv-timer-gate-1';
  const dom = new JSDOM(`<!doctype html><html><body>
      <div data-testid="conversation-list-sidebar"></div>
      <div data-testid="conversation-view" data-cascade-id="${cid}">
        <span data-testid="idle-status-text">Waiting for timer...</span>
        <div id="antigravity.agentSidePanelInputBox">
          <div data-lexical-editor="true"></div>
          <div class="agy-composer-footer"><div></div><div></div></div>
        </div>
      </div>
    </body></html>`, {
    url: `http://127.0.0.1/c/${cid}` });
  await withMockDom(dom, async () => {
    const summaryMap = { [cid]: { status: 1, notFullyIdle: true, killed: false, hasRunningSubagents: false, hasActiveChildren: false, backgroundTaskCount: 1,
      waitingSteps: [], stepCount: 40 } };
    const sbHost = document.querySelector('[data-testid="conversation-list-sidebar"]');
    sbHost.__reactFiber$mock = { memoizedProps: { store: { getState: () => ({ trajectorySummaries: { summaries: summaryMap } }) } }, return: null };
    let statusCalls = 0;
    let triggerCalls = 0;
    let statusResp = { ok: true, request: { schema: 2, id: 'req_timer_1', cid, kind: 'long_timer', ctxPct: 63, ts: Date.now() } };
    window.__agyStudio = { detectCompactStatus: () => 'idle', triggerConversationCompact: async () => { triggerCalls += 1; return true; } };
    window.__agProjectCall = async (action) => {
      if (action === 'compact.status.get') { statusCalls += 1; return statusResp; }
      if (action === 'compact.request.claim') return { ok: true, matched: true, claimToken: 'tok_timer_1' };
      if (action === 'compact.request.commit') return { ok: true, matched: true };
      return { ok: true, matched: true };
    };
    const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { autoCompactMode: 'auto' } });
    const runtime = createAutoCompactRuntime({ studioPrefs, settleDelayMs: 5, retryDelaysMs: [10] });
    const origDateNow = Date.now;
    try {
      runtime.sync(); await waitUntil(() => triggerCalls === 1); equal(triggerCalls, 1); studioPrefs.patch({ autoCompactMode: 'semi' });
      statusResp = { ok: true, request: { schema: 2, id: 'req_timer_semi', cid, kind: 'long_timer', ctxPct: 66, ts: Date.now() } };
      runtime.write(null, { enabled: true, mode: 'semi', cid, running: false, busy: false, editorEmpty: true });
      Object.defineProperty(document, 'hidden', { value: false, configurable: true }); document.dispatchEvent(new window.Event('visibilitychange'));
      await waitUntil(() => runtime.getSignal(cid).available === true); equal(runtime.getSignal(cid).available, true); summaryMap[cid].status = 2;
      equal(runtime.getSignal(cid).available, false); summaryMap[cid].status = 1; studioPrefs.patch({ autoCompactMode: 'auto' });
      let fakeNow = origDateNow(); Date.now = () => fakeNow; statusResp = { ok: true, request: null, blocked: true, blockedReason: 'cascade_running' };
      runtime.write(null, { enabled: true, mode: 'auto', cid, running: true, editorEmpty: true });
      runtime.write(null, { enabled: true, mode: 'auto', cid, running: false, editorEmpty: true }); await waitUntil(() => statusCalls >= 4);
      const callsAfterRetries = statusCalls; fakeNow += 4000; runtime.write(null, { enabled: true, mode: 'auto', cid, running: false, editorEmpty: true });
      await new Promise((r) => setTimeout(r, 15)); equal(statusCalls, callsAfterRetries); fakeNow += 5000;
      statusResp = { ok: true, request: { schema: 2, id: 'req_timer_unblocked', cid, kind: 'long_timer', ctxPct: 67, ts: fakeNow } };
      runtime.write(null, { enabled: true, mode: 'auto', cid, running: false, editorEmpty: true }); await waitUntil(() => triggerCalls === 2);
      equal(triggerCalls, 2);
    } finally { Date.now = origDateNow; runtime.dispose(); studioPrefs.dispose(); }
  });
});

test('runner foreground 45s fallback respects requireEmptyDraft, claimAutoCompactRequest re-checks quiet boundary & cron guard blocks imminent firings',
  async () => {
  const dirs = makeTempDirs('ac-p0-p2-');
  try {
    const cidFg = 'eeeeeeee-1111-4111-8111-111111111111', cidClaim = 'eeeeeeee-2222-4222-8222-222222222222';
    const cidExactCron = 'eeeeeeee-3333-4333-8333-333333333333', cidJitterCron = 'eeeeeeee-4444-4444-8444-444444444444';
    writeJson(dirs.studioPrefsFile, { ...DEFAULT_STUDIO_PREFS, autoCompactMode: 'auto', autoCompactThresholdPct: 60, autoCompactMinWaitSec: 300,
      autoCompactTriggers: { longTimer: true, modelRequest: true, highWater: true } });
    createFixtureDb(dirs.conversationsDir, cidFg, { steps: [{ idx: 0, step_type: 15, status: 3 }] });
    const t0 = 30_000_000;
    writeAutoCompactRequest(cidFg, { schema: 2, id: 'r_fg_fb', cid: cidFg, kind: 'long_timer', ctxPct: 63, genIdx: 10, ts: t0, consumed: false, dismissed: false },
      { ...dirs, now: t0 });
    const dispatchCalls = [];
    const fgPresence = { host: { id: 'h1' }, owned: true, active: true, visible: true, hasVisibleActiveHost: true, probeOk: true };
    const sBeforeFallback = await sweepAutoCompactRequests({ ...dirs, now: t0 + AUTO_COMPACT_FG_FALLBACK_MS - 1, inspectHostPresence: async () => fgPresence,
      dispatchCompact: async (host, cid, dOpts) => { dispatchCalls.push({ host, cid, dOpts }); return { ok: true, value: { ok: true } }; } });
    equal(sBeforeFallback.dispatched, 0); equal(dispatchCalls.length, 0);
    const sAfterFallback = await sweepAutoCompactRequests({ ...dirs, now: t0 + AUTO_COMPACT_FG_FALLBACK_MS, inspectHostPresence: async () => fgPresence,
      dispatchCompact: async (host, cid, dOpts) => { dispatchCalls.push({ host, cid, dOpts }); return { ok: true, value: { ok: true } }; } });
    equal(sAfterFallback.dispatched, 1); deepEqual(dispatchCalls[0].dOpts, { requireEmptyDraft: true });
    createFixtureDb(dirs.conversationsDir, cidClaim, { steps: [{ idx: 0, step_type: 15, status: 3 }] });
    writeAutoCompactRequest(cidClaim, { schema: 2, id: 'r_toctou', cid: cidClaim, kind: 'high_water', ctxPct: 82, genIdx: 11, ts: t0, consumed: false,
      dismissed: false }, { ...dirs, now: t0 });
    const dbClaim = new DatabaseSync(join(dirs.conversationsDir, `${cidClaim}.db`));
    dbClaim.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)').run(1, 132, 2, encodeScheduleStepPayload('run_command', {
      CommandLine: 'pytest' }));
    dbClaim.close();
    const claimBlocked = claimAutoCompactRequest({ cascadeId: cidClaim, requestId: 'r_toctou' }, { ...dirs, requireDb: true, now: t0 + 1000 });
    expectFields(claimBlocked, { matched: false, blocked: true, blockedReason: 'running_command' });
    equal(readAutoCompactRequest(cidClaim, dirs)?.blockedReason, 'running_command');
    createFixtureDb(dirs.conversationsDir, cidExactCron, { steps: [{ idx: 0, step_type: 14, status: 3 }, { idx: 1, step_type: 132, status: 2,
      step_payload: encodeScheduleStepPayload('schedule', { CronExpression: '0,30 * * * *', ExactTiming: true }) }, { idx: 2, step_type: 15, status: 3 }],
      genRows: [{ idx: 9, data: encodeGenMetadataRow({ inTok: 10_000, cacheRead: 160_000, maxCtx: 256_000 }) }] });
    const tExactFar = new Date(2026, 11, 6, 10, 50, 0, 0).getTime(), tExactNear = new Date(2026, 11, 6, 10, 56, 0, 0).getTime();
    const prefs = JSON.parse(fs.readFileSync(dirs.studioPrefsFile, 'utf8'));
    equal(classifyQuietBoundary(cidExactCron, prefs, { ...dirs, requireDb: true, now: tExactFar }).quiet, true);
    const qbExactNear = classifyQuietBoundary(cidExactCron, prefs, { ...dirs, requireDb: true, now: tExactNear });
    expectFields(qbExactNear, { quiet: false, reason: 'cron_imminent' });
    evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: cidExactCron, terminationReason: 'NO_TOOL_CALL' }, { ...dirs, now: tExactNear });
    equal(readAutoCompactRequest(cidExactCron, dirs), null);
    evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: cidExactCron, terminationReason: 'NO_TOOL_CALL' }, { ...dirs, now: tExactFar });
    equal(readAutoCompactRequest(cidExactCron, dirs)?.kind, 'long_timer');
    const encodeMetaWithEpoch = (epochSec) => pbBytes(1, pbVarint(1, epochSec));
    createFixtureDb(dirs.conversationsDir, cidJitterCron, { steps: [{ idx: 0, step_type: 14, status: 3 }, { idx: 20, step_type: 132, status: 2,
      step_payload: encodeScheduleStepPayload('schedule', { CronExpression: '*/30 * * * *', IsDaemon: true }) }, { idx: 25, step_type: 15, status: 3 }], genRows: [
      { idx: 12, data: encodeGenMetadataRow({ inTok: 10_000, cacheRead: 160_000, maxCtx: 256_000 }) }] });
    const dbJ = new DatabaseSync(join(dirs.conversationsDir, `${cidJitterCron}.db`)), fireEpochSec = 1_796_525_600;
    dbJ.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)').run(100, 101, 3, encodeMetaWithEpoch(fireEpochSec),
      Buffer.from(`[Message] sender=${cidJitterCron}/task-20`, 'utf8'));
    dbJ.close();
    const tJitSafe = (fireEpochSec + 300) * 1000, tJitNear = (fireEpochSec + 1500) * 1000;
    equal(classifyQuietBoundary(cidJitterCron, prefs, { ...dirs, requireDb: true, now: tJitSafe }).quiet, true);
    equal(classifyQuietBoundary(cidJitterCron, prefs, { ...dirs, requireDb: true, now: tJitNear }).reason, 'cron_imminent');
    evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: cidJitterCron, terminationReason: 'NO_TOOL_CALL' }, { ...dirs, now: tJitNear });
    equal(readAutoCompactRequest(cidJitterCron, dirs), null);
    evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: cidJitterCron, terminationReason: 'NO_TOOL_CALL' }, { ...dirs, now: tJitSafe });
    equal(readAutoCompactRequest(cidJitterCron, dirs)?.kind, 'long_timer');
  } finally { dirs.cleanup(); }
});

test('remote-tap convo.compact honors requireEmptyDraft: true on active desktop composer', async () => {
  const cid = '11111111-3333-4333-8333-555555555555';
  const dom = new JSDOM(`<!doctype html><html><body>
      <div id="root">
        <div data-testid="conversation-view" data-cascade-id="${cid}">
          <div id="antigravity.agentSidePanelInputBox">
            <div data-lexical-editor="true">unsent draft</div>
          </div>
        </div>
      </div>
    </body></html>`, {
    url: `http://127.0.0.1/c/${cid}` });
  await withMockDom(dom, async () => {
    const sent = [];
    const mockStore = { getState: () => ({ trajectorySummaries: { summaries: { [cid]: { status: 1, waitingSteps: [] } } } }), subscribe: () => () => {} };
    const mockLsClient = { sendUserCascadeMessage: async (arg) => { sent.push(arg);
    }, handleCascadeUserInteraction: async () => {}, createAgentStateProviderForConvo: () => ({}), getCascadeTrajectory: async () => ({}) };
    const root = document.getElementById('root'); root.__reactFiber$mock = { memoizedProps: { store: mockStore, lsClient: mockLsClient }, return: null };
    const box = document.getElementById('antigravity.agentSidePanelInputBox');
    const tap = createRemoteTapModule({ state: { disposed: false }, hooks: {} });
    try {
      const rej = await window.__agRemoteTap.invoke('convo.compact', { cascadeId: cid, requireEmptyDraft: true });
      expectFields(rej, { ok: false, error: 'composer_has_draft' }); equal(sent.length, 0);
      const okRemote = await window.__agRemoteTap.invoke('convo.compact', { cascadeId: cid }); expectFields(okRemote, { ok: true, mode: 'rpc' });
      equal(sent.length, 1); box.querySelector('[data-lexical-editor="true"]').textContent = '\u200B\uFEFF ';
      const okEmpty = await window.__agRemoteTap.invoke('convo.compact', { cascadeId: cid, requireEmptyDraft: true });
      expectFields(okEmpty, { ok: true, mode: 'rpc' }); equal(sent.length, 2);
    } finally { tap.dispose(); }
  });
});

test('compact-check.mjs fast-exits before prefs/SQLite on non-NO_TOOL_CALL, invalid cid, subagent, or off mode', (t) => {
  const env = hookSandbox('compact-fast-exit-'); t.after(env.cleanup);
  const requestsDir = join(env.stateDir, 'auto-compact-requests');
  const opts = { stateDir: env.stateDir, conversationsDir: env.conversationsDir, requestsDir, pluginDataDir: env.pluginDataDir, studioPrefsFile: env.prefsFile };
  writeJson(env.prefsFile, { autoCompactMode: 'off' });
  deepEqual(evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: 'conv_fast_1', terminationReason: 'TOOL_CALL' }, opts), {});
  deepEqual(evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: '../bad', terminationReason: 'NO_TOOL_CALL' }, opts), {});
  deepEqual(evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: 'conv_fast_sub', isSubagent: true, terminationReason: 'NO_TOOL_CALL' }, opts), {});
  deepEqual(evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: 'conv_fast_off', terminationReason: 'NO_TOOL_CALL' }, opts), {});
  equal(fs.existsSync(requestsDir), false);
});

function brakeFixture(t) {
  const env = hookSandbox('brake-');
  t.after(env.cleanup);
  const cid = 'conv_brake_2', requestsDir = join(env.stateDir, 'auto-compact-requests');
  ensureDir(requestsDir);
  ensureDir(env.pluginDataDir);
  writeJson(env.prefsFile, { autoCompactMode: 'auto', autoCompactHighWaterPct: 80, autoCompactTriggers: { highWater: true } });
  const ctxSnapshot = { ctxPct: 90, checkpointCount: 2, completedCheckpointCount: 1 };
  const opts = { ...env, requestsDir, ctxSnapshot };
  const brake = transcriptPath => evaluateCompactHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, transcriptPath }, opts);
  const stop = (snapshot = ctxSnapshot) => evaluateCompactHookEvent({
    hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL',
  }, { ...opts, ctxSnapshot: snapshot });
  return { cid, env, brake, stop, ctxSnapshot, convFile: join(env.pluginDataDir, cid + '.json'), reqFile: join(requestsDir, cid + '.json') };
}

test('Busy CID lock skips Soft Brake and Stop including cleanup without changing state', t => {
  const { brake, stop, convFile, reqFile } = brakeFixture(t);
  const initial = { pendingModelRequest: { ts: Date.now() }, highWaterAdvisedCpCount: 0 };
  writeJson(convFile, initial);
  fs.writeFileSync(reqFile + '.lock', `99999:${Date.now()}\n`);
  deepEqual(brake(), {});
  deepEqual(stop(), {});
  deepEqual(stop({ alreadyCompacted: true }), {});
  deepEqual(JSON.parse(fs.readFileSync(convFile, 'utf8')), initial);
  equal(fs.existsSync(reqFile), false);
  equal(fs.existsSync(reqFile + '.lock'), true);
});

test('Stop preserves a Soft Brake written just before lock acquisition', t => {
  const { brake, stop, convFile, reqFile } = brakeFixture(t);
  const open = fs.openSync;
  let interleave = true, advice;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (file === reqFile + '.lock' && interleave) {
      interleave = false;
      advice = brake();
    }
    return open(file, ...args);
  });
  stop();
  equal(advice?.injectSteps?.length, 1);
  equal(JSON.parse(fs.readFileSync(reqFile, 'utf8')).preCommitCpCount, 2);
  equal(JSON.parse(fs.readFileSync(convFile, 'utf8')).highWaterAdvisedCpCount, 1);
  deepEqual(brake(), {});
});

test('Only the latest explicit standalone /compact silences Soft Brake without consuming the epoch', t => {
  const { cid, env, brake, convFile, ctxSnapshot } = brakeFixture(t);
  const dir = join(env.brainDir, cid, '.system_generated', 'logs');
  ensureDir(dir);
  const log = join(dir, 'transcript.jsonl'), full = join(dir, 'transcript_full.jsonl');
  const input = (content, source) => ({ type: 'USER_INPUT', content, source });
  const write = (file, rows) => fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  write(log, [input('/compact')]);
  deepEqual(brake(), {});
  write(log, [input('ordinary prompt')]);
  write(full, [
    input('<USER_REQUEST>\n/compact \n</USER_REQUEST>', 'USER_EXPLICIT'),
    input('automated', 'SYSTEM'), input('<SYSTEM_MESSAGE>internal</SYSTEM_MESSAGE>', 'USER'),
    input('The following is a <SYSTEM_MESSAGE> not actually sent by the user.'),
  ]);
  deepEqual(brake(), {});
  write(log, [input('/COMPACT\n<ADDITIONAL_METADATA>opaque</ADDITIONAL_METADATA>', 'USER')]);
  deepEqual(brake(log), {});
  equal(fs.existsSync(convFile), false);
  for (const prompt of ['please fix /compact', '/compact is broken', 'first\n/compact\nlast', 'resume work']) {
    write(log, [input('/compact'), input(prompt, 'USER_EXPLICIT')]);
    equal(brake(log).injectSteps?.length, 1, prompt);
    ctxSnapshot.completedCheckpointCount++;
  }
});

test('PreInvocation high-water soft brake fires once per checkpoint epoch, stays silent in subagents, and resets after compaction', (t) => {
  const env = hookSandbox('compact-preinv-brake-'); t.after(env.cleanup);
  const requestsDir = join(env.stateDir, 'auto-compact-requests');
  const opts = { ...env, requestsDir, studioPrefsFile: env.prefsFile };
  writeJson(env.prefsFile, { autoCompactMode: 'auto', autoCompactHighWaterPct: 80, autoCompactHighWaterTokens: 400000, autoCompactTriggers: { highWater: true } });

  // Below threshold -> silent.
  deepEqual(evaluateCompactHookEvent({ hookEventName: 'PreInvocation', conversationId: 'conv_brake_1' }, {
    ...opts, ctxSnapshot: { isChild: false, alreadyCompacted: false, ctx: 320000, limit: 500000, ctxPct: 64, checkpointCount: 0 },
  }), {});
  // Subagent -> silent.
  deepEqual(evaluateCompactHookEvent({ hookEventName: 'PreInvocation', conversationId: 'conv_brake_sub', isSubagent: true }, {
    ...opts, ctxSnapshot: { isChild: true, alreadyCompacted: false, ctx: 450000, limit: 500000, ctxPct: 90, checkpointCount: 0 },
  }), {});

  // Crosses high-water -> emits once, does not write request directly.
  const first = evaluateCompactHookEvent({ hookEventName: 'PreInvocation', conversationId: 'conv_brake_1' }, {
    ...opts, ctxSnapshot: { isChild: false, alreadyCompacted: false, ctx: 420000, limit: 500000, ctxPct: 84, checkpointCount: 1 },
  });
  equal(first.injectSteps?.length, 1);
  const brakeMsg = first.injectSteps[0].systemMessage.systemMessage;
  match(brakeMsg, /Auto-Compact Soft Brake/);
  match(brakeMsg, /^\[AGY Studio · Auto-Compact Soft Brake\] [^.!?\n]+420k tokens \(84%\)[^.!?\n]+\.$/);
  match(brakeMsg, /Do not write a handoff summary/i);
  doesNotMatch(brakeMsg, /persist progress\/handoff summary/i);
  equal(fs.existsSync(join(requestsDir, 'conv_brake_1.json')), false);

  // Same checkpoint epoch -> deduped (silent).
  deepEqual(evaluateCompactHookEvent({ hookEventName: 'PreInvocation', conversationId: 'conv_brake_1' }, {
    ...opts, ctxSnapshot: { isChild: false, alreadyCompacted: false, ctx: 440000, limit: 500000, ctxPct: 88, checkpointCount: 1 },
  }), {});

  // Next checkpoint epoch -> fires once again.
  const nextEpoch = evaluateCompactHookEvent({ hookEventName: 'PreInvocation', conversationId: 'conv_brake_1' }, {
    ...opts, ctxSnapshot: { isChild: false, alreadyCompacted: false, ctx: 410000, limit: 500000, ctxPct: 82, checkpointCount: 2 },
  });
  equal(nextEpoch.injectSteps?.length, 1);
});
