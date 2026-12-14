import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  resolveWorktreeLeasePath,
  acquireWorktreeLease,
  releaseWorktreeLease,
  inspectWorktreeLease,
} from '../../core/shared/codex-lease.mjs';

function makeTmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-lease-'));
  return {
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

test('acquireWorktreeLease blocks concurrent writer across processes and releases strictly by leaseId', () => {
  const { dir, cleanup } = makeTmpDir();
  try {
    const locksDir = path.join(dir, 'leases');
    const wtRoot = '/Users/example/repo-wt/feat-a';
    const leasePath = resolveWorktreeLeasePath(wtRoot, { locksDir, platform: 'darwin' });
    assert.ok(leasePath.startsWith(locksDir));

    const first = acquireWorktreeLease(
      wtRoot,
      { jobId: 'cdx-exec-1', instanceId: 'mcp-1', pid: 10001, mode: 'exec' },
      { locksDir, platform: 'darwin', isPidAlive: (pid) => pid === 10001 || pid === 10002 },
    );
    assert.equal(first.ok, true);
    assert.ok(first.leaseId);

    const statusDuring = inspectWorktreeLease(wtRoot, {
      locksDir,
      platform: 'darwin',
      isPidAlive: (pid) => pid === 10001,
    });
    assert.equal(statusDuring.active, true);
    assert.equal(statusDuring.holder?.jobId, 'cdx-exec-1');

    // Second MCP process targeting the same worktree gets worktree_busy
    const second = acquireWorktreeLease(
      wtRoot,
      { jobId: 'cdx-exec-2', instanceId: 'mcp-2', pid: 10002, mode: 'exec' },
      { locksDir, platform: 'darwin', isPidAlive: (pid) => pid === 10001 || pid === 10002 },
    );
    assert.equal(second.ok, false);
    assert.equal(second.code, 'worktree_busy');
    assert.equal(second.holder?.jobId, 'cdx-exec-1');

    // Wrong leaseId cannot release first holder's lock
    const badRelease = releaseWorktreeLease(
      wtRoot,
      { leaseId: 'wrong-lease-id', pid: 10002 },
      { locksDir, platform: 'darwin' },
    );
    assert.equal(badRelease.released, false);
    assert.equal(fs.existsSync(leasePath), true);

    // Owner release removes lock cleanly
    const goodRelease = first.release();
    assert.equal(goodRelease.released, true);
    assert.equal(fs.existsSync(leasePath), false);

    // Now second process can acquire
    const retrySecond = acquireWorktreeLease(
      wtRoot,
      { jobId: 'cdx-exec-2', instanceId: 'mcp-2', pid: 10002, mode: 'exec' },
      { locksDir, platform: 'darwin', isPidAlive: (pid) => pid === 10002 },
    );
    assert.equal(retrySecond.ok, true);
    retrySecond.release();
  } finally {
    cleanup();
  }
});

test('acquireWorktreeLease reaps dead-PID stale lease safely and normalizes win32 case/slashes', () => {
  const { dir, cleanup } = makeTmpDir();
  try {
    const locksDir = path.join(dir, 'leases');
    const winPathA = 'C:\\Users\\Dev\\Repo-WT\\Feat\\';
    const winPathB = 'c:/users/dev/repo-wt/feat';
    assert.equal(
      resolveWorktreeLeasePath(winPathA, { locksDir, platform: 'win32' }),
      resolveWorktreeLeasePath(winPathB, { locksDir, platform: 'win32' }),
    );

    // Dead PID 99991 holds stale lease
    const dead = acquireWorktreeLease(
      winPathA,
      { jobId: 'cdx-dead', instanceId: 'mcp-dead', pid: 99991, mode: 'exec' },
      { locksDir, platform: 'win32', isPidAlive: () => true },
    );
    assert.equal(dead.ok, true);

    // Inspect sees stale=true, active=false when PID 99991 is no longer alive
    const inspected = inspectWorktreeLease(winPathB, {
      locksDir,
      platform: 'win32',
      isPidAlive: (pid) => pid !== 99991,
    });
    assert.equal(inspected.active, false);
    assert.equal(inspected.stale, true);

    // Live PID 20002 reaps dead lease and acquires cleanly
    const live = acquireWorktreeLease(
      winPathB,
      { jobId: 'cdx-live', instanceId: 'mcp-live', pid: 20002, mode: 'exec' },
      { locksDir, platform: 'win32', isPidAlive: (pid) => pid === 20002 },
    );
    assert.equal(live.ok, true);
    assert.equal(live.record.jobId, 'cdx-live');

    // Late cleanup from dead job cannot delete live job's lease
    const staleRelease = dead.release();
    assert.equal(staleRelease.released, false);
    assert.equal(
      inspectWorktreeLease(winPathA, { locksDir, platform: 'win32', isPidAlive: (pid) => pid === 20002 }).active,
      true,
    );
    live.release();
  } finally {
    cleanup();
  }
});
