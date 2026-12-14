/**
 * Regression tests for main-composer subagent capsule stability:
 * - Multi-step & inter-step daemon liveness (`collectSubagentMetrics`)
 * - Redux-vs-metrics precedence, descendant parity, wake/finish cache guards (`collectEnrichedChildren`)
 * - Real-time Redux subscription, polling anti-deadlock & `hasNative` guards (`createSubagentFooterRuntime`)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { makeTempDir } from '../helpers/tmp.mjs';
import { resetBackgroundTaskStatusCache } from '../../core/daemon/services/bg-task-status.mjs';
import {
  INTER_STEP_GRACE_MS,
  collectSubagentMetrics,
  resetSubagentMetricsCache,
} from '../../core/daemon/services/subagent-metrics.mjs';
import { createSubagentFooterRuntime } from '../../studio/modules/subagent-footer.mjs';
import {
  collectEnrichedChildren,
  createSubagentLifecycleStore,
  isSubagentChildActive,
  resetReduxStoreCache,
} from '../../studio/modules/subagent/state.mjs';

let DatabaseSync = null;
try {
  const req = createRequire(import.meta.url);
  ({ DatabaseSync } = req('node:sqlite'));
} catch {}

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

const pbVarint = (fieldNum, val) => Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(val)]);
const pbBytes = (fieldNum, bufOrStr) => {
  const buf = typeof bufOrStr === 'string' ? Buffer.from(bufOrStr, 'utf8') : bufOrStr;
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(buf.length), buf]);
};

function createMultiStepConvDb(dbPath, steps = []) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
    `);
    const usage = Buffer.concat([pbVarint(2, 1200), pbVarint(3, 400), pbVarint(5, 800)]);
    const chat = Buffer.concat([pbBytes(4, usage), pbBytes(21, 'Gemini 4 Neon (High)')]);
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, pbBytes(1, chat));

    const ins = db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)');
    for (const s of steps) {
      let metaBuf = Buffer.alloc(0);
      if (s.startedAtSec > 0) metaBuf = Buffer.concat([metaBuf, pbBytes(1, pbVarint(1, Math.floor(s.startedAtSec)))]);
      if (s.toolName) {
        const tc = Buffer.concat([pbBytes(2, s.toolName), pbBytes(3, JSON.stringify(s.args || {}))]);
        metaBuf = Buffer.concat([metaBuf, pbBytes(4, tc)]);
      }
      ins.run(s.idx, s.stepType ?? 132, s.status, metaBuf.length ? metaBuf : null, null);
    }
  } finally {
    db.close();
  }
}

function createSummariesDb(dbPath, rows = []) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        status TEXT,
        not_fully_idle INTEGER,
        killed INTEGER
      );
    `);
    const ins = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)');
    for (const r of rows) ins.run(r.id, r.status, r.nfi ? 1 : 0, r.killed ? 1 : 0);
  } finally {
    db.close();
  }
}

function withJsdom(html, url, fn) {
  const dom = new JSDOM(html, { url, pretendToBeVisual: true });
  const win = dom.window;
  const keys = ['window', 'document', 'location', 'history', 'Node', 'Element', 'HTMLElement', 'Event', 'MouseEvent', 'getComputedStyle'];
  const saved = new Map();
  for (const k of keys) {
    saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: win[k] });
  }
  return Promise.resolve()
    .then(() => fn(win, win.document))
    .finally(() => {
      for (const k of keys) {
        const d = saved.get(k);
        if (d) Object.defineProperty(globalThis, k, d);
        else delete globalThis[k];
      }
      dom.window.close();
    });
}

test('collectSubagentMetrics detects parallel/non-last active steps, classifies pure run_command as bg-running, and bridges inter-step gaps', { skip: !DatabaseSync }, (t) => {
  resetSubagentMetricsCache();
  resetBackgroundTaskStatusCache();

  const root = makeTempDir('agy-sub-stability-', t);
  const convDir = path.join(root, 'conversations');
  const brainDir = path.join(root, 'brain');
  const sumDbPath = path.join(root, 'conversation_summaries.db');
  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });

  const cidParallel = '11111111-1111-4111-8111-111111111101';
  const cidBgNonLast = '22222222-2222-4222-8222-222222222202';
  const cidGap = '33333333-3333-4333-8333-333333333303';
  const cidTimerOnly = '44444444-4444-4444-8444-444444444404';
  const nowMs = 1_800_000_000_000;

  // 1. Parallel non-bg tools: idx=28 is status=1 (PENDING), idx=26 is status=2 (RUNNING)
  const parallelDb = path.join(convDir, `${cidParallel}.db`);
  createMultiStepConvDb(parallelDb, [
    { idx: 26, stepType: 132, status: 2, toolName: 'read_file' },
    { idx: 27, stepType: 132, status: 1, toolName: 'read_file' },
    { idx: 28, stepType: 132, status: 1, toolName: 'search_web' },
  ]);
  fs.utimesSync(parallelDb, new Date(nowMs - 2_000), new Date(nowMs - 2_000));

  // 2. Non-last active run_command (idx=35 status=2) behind completed LLM step (idx=36 status=3)
  const bgNonLastDb = path.join(convDir, `${cidBgNonLast}.db`);
  createMultiStepConvDb(bgNonLastDb, [
    { idx: 35, stepType: 132, status: 2, toolName: 'run_command', args: { CommandLine: 'npm test' }, startedAtSec: (nowMs - 20_000) / 1000 },
    { idx: 36, stepType: 15, status: 3 },
  ]);
  fs.utimesSync(bgNonLastDb, new Date(nowMs - 2_000), new Date(nowMs - 2_000));

  // 3. Inter-step gap: all steps status=3, DB just written 2s ago, summary still RUNNING
  const gapDb = path.join(convDir, `${cidGap}.db`);
  createMultiStepConvDb(gapDb, [
    { idx: 16, stepType: 132, status: 3, toolName: 'read_file' },
    { idx: 17, stepType: 132, status: 3, toolName: 'read_file' },
  ]);
  fs.utimesSync(gapDb, new Date(nowMs - 2_000), new Date(nowMs - 2_000));

  // 4. Timer-only step (schedule status=2) with IDLE + not_fully_idle=1 must NOT look LLM-running
  const timerDb = path.join(convDir, `${cidTimerOnly}.db`);
  createMultiStepConvDb(timerDb, [
    { idx: 10, stepType: 132, status: 2, toolName: 'schedule', args: { DurationSeconds: 600 } },
  ]);
  fs.utimesSync(timerDb, new Date(nowMs - 2_000), new Date(nowMs - 2_000));

  createSummariesDb(sumDbPath, [
    { id: cidParallel, status: 'CASCADE_RUN_STATUS_RUNNING', nfi: true, killed: false },
    { id: cidBgNonLast, status: 'CASCADE_RUN_STATUS_IDLE', nfi: true, killed: false },
    { id: cidGap, status: 'CASCADE_RUN_STATUS_RUNNING', nfi: true, killed: false },
    { id: cidTimerOnly, status: 'CASCADE_RUN_STATUS_IDLE', nfi: true, killed: false },
  ]);

  const rPar = collectSubagentMetrics({ cascadeId: cidParallel }, { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now: nowMs });
  assert.equal(rPar.state, 'running');
  assert.equal(rPar.running, true);
  assert.equal(rPar.llmRunning, true);

  const rBg = collectSubagentMetrics({ cascadeId: cidBgNonLast }, { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now: nowMs });
  assert.equal(rBg.state, 'bg-running');
  assert.equal(rBg.running, true);
  assert.equal(rBg.llmRunning, false, 'pure run_command status=2 must classify as bg-running, not llmRunning');
  assert.equal(rBg.activeBgCount, 1);

  const rGap = collectSubagentMetrics({ cascadeId: cidGap }, { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now: nowMs });
  assert.equal(rGap.state, 'running', 'fresh inter-step gap with RUNNING summary must stay running');
  assert.equal(rGap.running, true);

  // After INTER_STEP_GRACE_MS quietness with 0 active steps, gap retires cleanly to done
  const rGapExpired = collectSubagentMetrics(
    { cascadeId: cidGap },
    { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now: nowMs + INTER_STEP_GRACE_MS }
  );
  assert.equal(rGapExpired.state, 'done', 'stale summary past inter-step grace retires cleanly to done');
  assert.equal(rGapExpired.running, false);

  const rTimer = collectSubagentMetrics({ cascadeId: cidTimerOnly }, { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now: nowMs });
  assert.equal(rTimer.state, 'done', 'timer-only schedule step must not report running');
  assert.equal(rTimer.running, false);
});

test('collectEnrichedChildren enforces Redux freshness over stale metricsPayload, walks descendants, prevents inter-step/wake clobber, and exposes pollCandidates', () => {
  const now = 1_800_000_500_000;
  const parentCid = 'parent-stab-1';

  const metricsPayload = {
    cascadeId: parentCid,
    stats: {
      children: [
        // Stale 2.5s metricsPayload still claims finished child is running
        { id: 'c-just-finished', role: 'Done Worker', running: true, lastModifiedMs: now - 5_000 },
        { id: 'c-gap-active', role: 'Gap Scout', running: true, lastModifiedMs: now - 3_000 },
      ],
    },
  };

  const reduxSummaries = {
    'c-just-finished': {
      parentConversationId: parentCid,
      status: 1,
      notFullyIdle: false,
      waitingSteps: [],
      lastModifiedTime: now - 500,
      trajectoryMetadata: { subagentSpec: { role: 'Done Worker', typeName: 'worker' } },
    },
    'c-gap-active': {
      parentConversationId: parentCid,
      status: 2,
      notFullyIdle: true,
      waitingSteps: [],
      lastModifiedTime: 0, // mirrors live Antigravity 0001-01-01 lag
      trajectoryMetadata: { subagentSpec: { role: 'Gap Scout', typeName: 'scout' } },
    },
    'c-woken-stale-done': {
      parentConversationId: parentCid,
      status: 2,
      notFullyIdle: true,
      waitingSteps: [],
      lastModifiedTime: 0,
      trajectoryMetadata: { subagentSpec: { role: 'Woken Worker', typeName: 'worker' } },
    },
    'c-grandchild': {
      parentConversationId: 'c-gap-active',
      status: 2,
      notFullyIdle: true,
      waitingSteps: [],
      lastModifiedTime: now - 1_000,
      trajectoryMetadata: { subagentSpec: { role: 'Nested Helper', typeName: 'scout' } },
    },
  };

  const subCacheByCid = new Map([
    // Stale 'running' snapshot fetched 3s ago, BEFORE Redux transitioned to IDLE at now - 500ms
    ['c-just-finished', { fetchedAt: now - 3_000, data: { ok: true, hasData: true, state: 'running', running: true, llmRunning: true, serverNowMs: now - 3_000 } }],
    // Transient 'done' snapshot whose DB was just written 2s ago
    ['c-gap-active', { fetchedAt: now - 1_000, data: { ok: true, hasData: true, state: 'done', running: false, llmRunning: false, lastActivityMs: now - 3_000, serverNowMs: now - 1_000 } }],
    // Old cached 'done' from 2 minutes ago before child was woken up via send_message
    ['c-woken-stale-done', { fetchedAt: now - 120_000, data: { ok: true, hasData: true, state: 'done', running: false, llmRunning: false, lastActivityMs: now - 120_000, serverNowMs: now - 120_000 } }],
  ]);

  const enriched = collectEnrichedChildren(parentCid, { metricsPayload, reduxSummaries, subCacheByCid, now });
  const byId = new Map(enriched.map((c) => [c.id, c]));

  assert.equal(isSubagentChildActive(byId.get('c-just-finished')), false, 'fresh Redux IDLE overrides stale metricsPayload and stale running cache');
  assert.equal(isSubagentChildActive(byId.get('c-gap-active')), true, 'recent DB write prevents transient done cache from clobbering active Redux child');
  assert.equal(isSubagentChildActive(byId.get('c-woken-stale-done')), true, 'old done cache must not suppress woken Redux child');
  assert.equal(isSubagentChildActive(byId.get('c-grandchild')), true, 'Redux descendant traversal includes nested grandchildren');

  const store = createSubagentLifecycleStore();
  const classified = store.classify(enriched);
  assert.deepEqual(classified.active.map((c) => c.id).sort(), ['c-gap-active', 'c-grandchild', 'c-woken-stale-done']);
  assert.equal(classified.pollCandidates.length, 3);
});

test('subagent-footer subscribes to live Redux store transitions, keeps exact count without waiting for metricsPayload, and ignores hidden chips in hasNative', async () => {
  resetReduxStoreCache();
  await withJsdom(
    `<!doctype html><html><body>
      <div id="root"></div>
      <div id="antigravity.agentSidePanelInputBox">
        <div class="agy-composer-footer">
          <div>
            <button data-testid="add-context-button"></button>
            <div data-testid="selected-agent-chip">Hidden Agent</div>
            <div style="display:none">Hidden Native</div>
          </div>
          <div></div>
        </div>
      </div>
    </body></html>`,
    'http://127.0.0.1/c/parent-redux-live',
    async (win, doc) => {
      // Simulate non-zero bounding box on hidden chips to verify hasNative exclusions
      for (const el of doc.querySelectorAll('[data-testid="selected-agent-chip"], [style*="display:none"]')) {
        el.getBoundingClientRect = () => ({ width: 80, height: 24, top: 0, left: 0, right: 80, bottom: 24 });
      }

      const listeners = new Set();
      let summaries = {
        'sub-a': {
          parentConversationId: 'parent-redux-live',
          status: 1,
          notFullyIdle: false,
          killed: false,
          waitingSteps: [],
          stepCount: 5,
          lastModifiedTime: Date.now() - 60_000,
          trajectoryMetadata: { subagentSpec: { role: 'Scout A', typeName: 'scout' } },
        },
      };
      const fakeStore = {
        getState: () => ({ trajectorySummaries: { summaries } }),
        subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
      };
      const notify = () => { for (const fn of listeners) fn(); };
      doc.getElementById('root').__reactContainer$test = { memoizedProps: { store: fakeStore }, child: null, sibling: null };

      const rpcCalls = [];
      const rpcStates = new Map([['sub-a', 'done']]);
      win.__agProjectCall = async (_action, payload) => {
        const cid = payload?.cascadeId;
        rpcCalls.push(cid);
        const st = rpcStates.get(cid) || 'done';
        return {
          ok: true,
          hasData: true,
          state: st,
          running: st === 'running',
          llmRunning: st === 'running',
          activeBgCount: 0,
          lastActivityMs: Date.now() - 1_000,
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
        assert.equal(doc.getElementById('agy-main-subagent-pill'), null, 'idle child does not mount pill');
        assert.equal(listeners.size, 1, 'subagent-footer attaches Redux store subscription');

        // 1. Subagent A wakes up & Subagent B spawns -> pill immediately appears with count 2
        rpcStates.set('sub-a', 'running');
        rpcStates.set('sub-b', 'running');
        summaries = {
          'sub-a': { ...summaries['sub-a'], status: 2, notFullyIdle: true, stepCount: 6, lastModifiedTime: Date.now() },
          'sub-b': {
            parentConversationId: 'parent-redux-live',
            status: 2,
            notFullyIdle: true,
            killed: false,
            waitingSteps: [],
            stepCount: 1,
            lastModifiedTime: Date.now(),
            trajectoryMetadata: { subagentSpec: { role: 'Scout B', typeName: 'scout' } },
          },
        };
        notify();
        await new Promise((r) => setTimeout(r, 80));

        const pill2 = doc.getElementById('agy-main-subagent-pill');
        assert.ok(pill2, 'pill mounts immediately on Redux wake/spawn despite selected-agent-chip & hidden sibling');
        assert.equal(pill2.querySelector('.agy-sub-count')?.textContent, '2');
        assert.equal(pill2.getAttribute('data-agy-sub-state'), 'running');

        // 2. Subagent A finishes -> count drops immediately to 1
        rpcStates.set('sub-a', 'done');
        summaries = {
          ...summaries,
          'sub-a': { ...summaries['sub-a'], status: 1, notFullyIdle: false, stepCount: 8, lastModifiedTime: Date.now() + 2_000 },
        };
        notify();
        await new Promise((r) => setTimeout(r, 80));

        const pill1 = doc.getElementById('agy-main-subagent-pill');
        assert.ok(pill1, 'pill stays mounted for remaining active child');
        assert.equal(pill1.querySelector('.agy-sub-count')?.textContent, '1');

        // 3. Subagent B finishes -> pill exits immediately
        rpcStates.set('sub-b', 'done');
        summaries = {
          ...summaries,
          'sub-b': { ...summaries['sub-b'], status: 1, notFullyIdle: false, stepCount: 4, lastModifiedTime: Date.now() + 2_000 },
        };
        notify();
        await new Promise((r) => setTimeout(r, 80));

        assert.equal(doc.getElementById('agy-main-subagent-pill'), null, 'pill exits immediately once all children finish');
        assert.ok(rpcCalls.includes('sub-a') && rpcCalls.includes('sub-b'), 'forced metrics polls fired on transitions');
      } finally {
        rt.dispose();
        resetReduxStoreCache();
        assert.equal(listeners.size, 0, 'dispose unsubscribes from Redux store cleanly');
      }
    }
  );
});

test('P1 regressions: mixed abandoned steps retire cleanly, unchanged daemon done cache expires past grace window, and >64 polled children never trigger RPC storms', { skip: !DatabaseSync }, async (t) => {
  resetSubagentMetricsCache();
  resetBackgroundTaskStatusCache();
  resetReduxStoreCache();

  const root = makeTempDir('agy-sub-p1-', t);
  const convDir = path.join(root, 'conversations');
  const brainDir = path.join(root, 'brain');
  const sumDbPath = path.join(root, 'conversation_summaries.db');
  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });

  const cidMixed = '55555555-5555-4555-8555-555555555505';
  const cidTimer = '66666666-6666-4666-8666-666666666606';
  const baseNow = 1_800_000_000_000;

  // 1. Interrupted child with mixed run_command (status=2) + abandoned pending step (status=1) + completed final step (status=3)
  const mixedDb = path.join(convDir, `${cidMixed}.db`);
  createMultiStepConvDb(mixedDb, [
    { idx: 10, stepType: 132, status: 2, toolName: 'run_command', args: { CommandLine: 'npm test' }, startedAtSec: (baseNow - 2_000) / 1000 },
    { idx: 11, stepType: 132, status: 1, toolName: 'read_file' },
    { idx: 12, stepType: 15, status: 3 },
  ]);
  fs.utimesSync(mixedDb, new Date(baseNow - 2_000), new Date(baseNow - 2_000));

  // 2. Timer-only child with IDLE + not_fully_idle=1
  const timerDb = path.join(convDir, `${cidTimer}.db`);
  createMultiStepConvDb(timerDb, [
    { idx: 10, stepType: 132, status: 2, toolName: 'schedule', args: { DurationSeconds: 600 } },
  ]);
  fs.utimesSync(timerDb, new Date(baseNow - 2_000), new Date(baseNow - 2_000));

  createSummariesDb(sumDbPath, [
    { id: cidMixed, status: 'CASCADE_RUN_STATUS_IDLE', nfi: false, killed: false },
    { id: cidTimer, status: 'CASCADE_RUN_STATUS_IDLE', nfi: true, killed: false },
  ]);

  // Mixed abandoned steps: orphaned bg task clears after >15s; abandoned pending step clears at >=15m
  const m20s = collectSubagentMetrics({ cascadeId: cidMixed }, { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now: baseNow + 20_000 });
  assert.equal(m20s.activeBgCount, 0, 'corroborated IDLE summary orphans abandoned run_command after 15s even with pending sibling');
  const m16m = collectSubagentMetrics({ cascadeId: cidMixed }, { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now: baseNow + 960_000 });
  assert.equal(m16m.state, 'done', 'abandoned mixed steps retire to done after silence threshold');
  assert.equal(m16m.running, false);
  assert.equal(m16m.activeBgCount, 0);

  // Unchanged cached daemon 'done' response must not keep timer-only or quiet child active across repeated polls
  const store = createSubagentLifecycleStore();
  for (const delta of [0, 4_000, 16_000, 60_000, 300_000]) {
    const now = baseNow + delta;
    const data = collectSubagentMetrics({ cascadeId: cidTimer }, { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now });
    assert.equal(data.state, 'done');
    const enriched = collectEnrichedChildren('parent-timer', {
      reduxSummaries: { [cidTimer]: { parentConversationId: 'parent-timer', status: 1, notFullyIdle: true } },
      subCacheByCid: new Map([[cidTimer, { data, fetchedAt: now }]]),
      now,
    });
    assert.equal(store.classify(enriched).active.length, 0, `timer-only child stays inactive at delta=${delta}ms`);
  }
  // Even without ignoredBgOnly flag, unchanged cached done snapshot with old serverNowMs expires past 12s against current `now`
  const staleSnapData = { ok: true, hasData: true, state: 'done', running: false, llmRunning: false, lastActivityMs: baseNow - 2_000, serverNowMs: baseNow };
  const afterGrace = collectEnrichedChildren('parent-grace', {
    reduxSummaries: { 'c-grace': { parentConversationId: 'parent-grace', status: 1, notFullyIdle: true } },
    subCacheByCid: new Map([['c-grace', { data: staleSnapData, fetchedAt: baseNow + 16_000 }]]),
    now: baseNow + 16_000,
  });
  assert.equal(store.classify(afterGrace).active.length, 0, 'recentDbWrite uses current reconciliation time, not frozen serverNowMs');

  // 3. Cache eviction anti-storm & completion-order count invariance:
  // 24 historical DOM nodes + 47 running descendants + 1 timer-only descendant (72 total)
  // must send 0 duplicate RPCs and converge to exact count 47 regardless of completion order.
  const nodesHtml = Array.from({ length: 24 }, (_, i) => `<div data-testid="subagent-node" data-cascade-id="node-${i}"></div>`).join('');
  for (const reverse of [false, true]) {
    await withJsdom(
      `<!doctype html><html><body>
        <div id="root"></div>
        <div id="antigravity.agentSidePanelInputBox"><div class="agy-composer-footer"><div><button>+</button></div><div></div></div></div>
        ${nodesHtml}
      </body></html>`,
      'http://127.0.0.1/c/parent-storm',
      async (win, doc) => {
        const summaries = {};
        for (let i = 0; i < 24; i += 1) summaries[`node-${i}`] = { parentConversationId: 'parent-storm', status: 1, notFullyIdle: false };
        for (let i = 0; i < 48; i += 1) {
          summaries[`act-${i}`] = { parentConversationId: 'parent-storm', status: i === 0 ? 1 : 2, notFullyIdle: true };
        }
        const fakeStore = { getState: () => ({ trajectorySummaries: { summaries } }), subscribe: () => () => {} };
        doc.getElementById('root').__reactContainer$storm = { memoizedProps: { store: fakeStore }, child: null, sibling: null };

        const pendingJobs = [];
        win.__agProjectCall = (_action, payload) =>
          new Promise((resolve) => pendingJobs.push([payload?.cascadeId, resolve]));

        const rt = createSubagentFooterRuntime({
          motionThemes: () => ({ dotColorFor: () => '#4F46E5' }),
          shortenModelName: (s) => s,
          shortenEffortBadge: (s) => s,
          studioPrefs: { get: () => ({ subagentFooterEnabled: true, motionLevel: 'off' }), subscribe: () => () => {} },
        });
        try {
          rt.sync();
          const initialCount = pendingJobs.length;
          assert.equal(initialCount, 72, 'each unique polled child issues exactly 1 initial RPC');
          const ordered = reverse ? pendingJobs.slice().reverse() : pendingJobs.slice();
          for (const [id, resolve] of ordered) {
            const running = id.startsWith('act-') && id !== 'act-0';
            resolve({
              ok: true,
              hasData: true,
              state: running ? 'running' : 'done',
              running,
              ignoredBgOnly: id === 'act-0',
              serverNowMs: Date.now(),
            });
            await new Promise((r) => setImmediate(r));
          }
          assert.equal(pendingJobs.length, initialCount, `resolving all 72 requests (reverse=${reverse}) sends 0 duplicate RPCs`);
          assert.equal(
            doc.querySelector('#agy-main-subagent-pill .agy-sub-count')?.textContent,
            '47',
            `exact count 47 is invariant to completion order (reverse=${reverse})`
          );
        } finally {
          rt.dispose();
          resetReduxStoreCache();
        }
      }
    );
  }
});
