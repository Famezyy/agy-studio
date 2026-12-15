import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const {
  withCascadeWriteLock,
  isCascadeWriteActive,
  resetCascadeWriteLocksForTest,
} = await import('../../core/daemon/remote/cascade-lock.mjs');

const {
  claimAutoCompactRequest,
  commitAutoCompactRequest,
  isCompactionCheckpointObserved,
  readAutoCompactRequest,
  writeAutoCompactRequest,
} = await import('../../core/daemon/services/auto-compact-service.mjs');

const { sweepAutoCompactRequests } = await import('../../core/daemon/services/auto-compact-runner.mjs');

async function loadCascadeLeaseMod() {
  return import('../../core/daemon/cascade-lease.mjs');
}

function makeTempDirs(prefix = 'cascade-lease-safety-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const stateDir = path.join(root, 'state');
  const requestsDir = path.join(stateDir, 'auto-compact-requests');
  const conversationsDir = path.join(root, 'conversations');
  fs.mkdirSync(requestsDir, { recursive: true });
  fs.mkdirSync(conversationsDir, { recursive: true });
  return {
    root,
    stateDir,
    requestsDir,
    conversationsDir,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

test('persisted cascade lease issues monotonic fenceTokens, recovers dead-PID leases across daemon restart, and blocks live holders', async (t) => {
  const dirs = makeTempDirs();
  t.after(() => {
    resetCascadeWriteLocksForTest();
    dirs.cleanup();
  });

  const leaseMod = await loadCascadeLeaseMod();
  const cid = '11111111-2222-4333-8444-555555555555';

  // 1. Acquire & release increments monotonic fenceToken persisted on disk
  let seenFence1 = 0;
  await withCascadeWriteLock(
    cid,
    'compact.wave1',
    async (ctx) => {
      seenFence1 = ctx?.fenceToken || 0;
      assert.equal(seenFence1, 1);
      assert.equal(isCascadeWriteActive(cid, Date.now(), { stateDir: dirs.stateDir }), true);
      assert.equal(leaseMod.validateCascadeFence(cid, 1, { stateDir: dirs.stateDir }), true);
    },
    { stateDir: dirs.stateDir, now: 1_000_000 }
  );
  assert.equal(isCascadeWriteActive(cid, 1_000_100, { stateDir: dirs.stateDir }), false);
  // Post-release: fence 1 remains the latest fence until superseded
  assert.equal(leaseMod.validateCascadeFence(cid, 1, { stateDir: dirs.stateDir }), true);

  // 2. Simulate crashed/kickstarted daemon leaving an on-disk lease from a DEAD PID
  const deadAcquire = leaseMod.acquireCascadeLease(cid, 'crashed.daemon', {
    stateDir: dirs.stateDir,
    pid: 999_999_991,
    now: 2_000_000,
    staleMs: 30_000,
  });
  assert.equal(deadAcquire.fenceToken, 2);
  resetCascadeWriteLocksForTest({ memoryOnly: true });

  // Live PID check says 999_999_991 is STILL alive -> blocks new writer fail-closed!
  await assert.rejects(
    () =>
      withCascadeWriteLock(cid, 'compact.after_restart_blocked', async () => {}, {
        stateDir: dirs.stateDir,
        now: 2_001_000,
        isPidAlive: (pid) => pid === 999_999_991,
      }),
    (err) => err?.code === 'cascade_write_busy'
  );

  // Once dead PID is confirmed gone, restarted daemon steals lease cleanly with fenceToken=3 and invalidates fenceToken=2
  let recoveredCtx = null;
  await withCascadeWriteLock(
    cid,
    'compact.after_kickstart',
    async (ctx) => {
      recoveredCtx = ctx;
      assert.equal(leaseMod.validateCascadeFence(cid, 2, { stateDir: dirs.stateDir }), false);
      assert.equal(leaseMod.validateCascadeFence(cid, 3, { stateDir: dirs.stateDir }), true);
    },
    {
      stateDir: dirs.stateDir,
      now: 2_002_000,
      isPidAlive: () => false,
    }
  );
  assert.equal(recoveredCtx?.fenceToken, 3);
  assert.equal(recoveredCtx?.recoveredStale, true);
});

test('auto-compact-runner serializes through cascade lease and defers when cascade_write_busy', async (t) => {
  const dirs = makeTempDirs('compact-cascade-arbiter-');
  t.after(() => {
    resetCascadeWriteLocksForTest();
    dirs.cleanup();
  });

  const cid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const now = 5_000_000;
  writeAutoCompactRequest(
    cid,
    {
      schema: 1,
      id: 'req_busy_check',
      cid,
      kind: 'high_water',
      ctxPct: 82,
      ts: now - 10_000,
      consumed: false,
      dismissed: false,
    },
    { requestsDir: dirs.requestsDir, now: now - 10_000 }
  );

  let compactTapCount = 0;
  await withCascadeWriteLock(
    cid,
    'compact.dispatch',
    async () => {
      const sweepWhileBusy = await sweepAutoCompactRequests({
        stateDir: dirs.stateDir,
        requestsDir: dirs.requestsDir,
        conversationsDir: dirs.conversationsDir,
        requireDb: false,
        prefs: { autoCompactMode: 'auto' },
        now,
        inspectHostPresence: async () => ({ probeOk: true, host: { wsUrl: 'ws://mock' }, hasVisibleActiveHost: false }),
        dispatchCompact: async () => {
          compactTapCount += 1;
          return { ok: true, value: { ok: true } };
        },
      });
      assert.equal(sweepWhileBusy.dispatched, 0);
      assert.equal(sweepWhileBusy.deferred, 1);
      assert.equal(compactTapCount, 0);
      assert.equal(readAutoCompactRequest(cid, { requestsDir: dirs.requestsDir })?.blockedReason, 'cascade_write_busy');
    },
    { stateDir: dirs.stateDir, now }
  );

  // Once lock releases, next sweep dispatches cleanly under the shared cascade lease
  const sweepAfterRelease = await sweepAutoCompactRequests({
    stateDir: dirs.stateDir,
    requestsDir: dirs.requestsDir,
    conversationsDir: dirs.conversationsDir,
    requireDb: false,
    prefs: { autoCompactMode: 'auto' },
    now: now + 1000,
    inspectHostPresence: async () => ({ probeOk: true, host: { wsUrl: 'ws://mock' }, hasVisibleActiveHost: false }),
    dispatchCompact: async () => {
      compactTapCount += 1;
      return { ok: true, value: { ok: true } };
    },
  });
  assert.equal(sweepAfterRelease.dispatched, 1);
  assert.equal(compactTapCount, 1);
});

test('commitAutoCompactRequest distinguishes missing DB snapshots from observed checkpoint watermarks', (t) => {
  const dirs = makeTempDirs('compact-no-snap-');
  t.after(dirs.cleanup);

  const cid = '99999999-8888-4777-8666-555555555555';
  const now = 9_000_000;
  writeAutoCompactRequest(
    cid,
    {
      schema: 1,
      id: 'req_nosnap',
      cid,
      kind: 'high_water',
      ctxPct: 80,
      ts: now,
      consumed: false,
      dismissed: false,
    },
    { requestsDir: dirs.requestsDir, now }
  );

  const claim = claimAutoCompactRequest(
    { cascadeId: cid, requestId: 'req_nosnap' },
    { requestsDir: dirs.requestsDir, conversationsDir: dirs.conversationsDir, skipQuietCheck: true, now: now + 100 }
  );
  assert.equal(claim.matched, true);

  // Strict commit requires an observed DB checkpoint snapshot and marks missing snapshots 'unknown'
  const strictCommit = commitAutoCompactRequest(
    { cascadeId: cid, requestId: 'req_nosnap', claimToken: claim.claimToken },
    {
      requestsDir: dirs.requestsDir,
      conversationsDir: dirs.conversationsDir,
      requireObservedCheckpoint: true,
      now: now + 200,
    }
  );
  assert.equal(strictCommit.matched, true);
  assert.equal(strictCommit.verified, 'unknown');
  assert.equal(strictCommit.verificationEvidence, 'no_db_snapshot');

  const stored = readAutoCompactRequest(cid, { requestsDir: dirs.requestsDir });
  assert.equal(stored.verified, 'unknown');
  assert.equal(stored.verificationEvidence, 'no_db_snapshot');
  assert.equal(isCompactionCheckpointObserved(stored), false);
});
