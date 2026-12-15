import test from 'node:test';
import { deepEqual, equal } from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createCodexMcpIpcClient } from '../../core/shared/codex-ipc.mjs';
import { initCodexMcpJobsBroker } from '../../core/daemon/services/codex-mcp-jobs.mjs';
import { handleCodexRpc } from '../../core/daemon/services/codex-service.mjs';
import { makeTempDir } from '../helpers/tmp.mjs';
import { createLinkedWorktreeRepo } from '../helpers/git.mjs';

async function waitFor(fn, timeoutMs = 4000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error('waitFor timed out');
}

test('codex.mcpJobs.list matches linked sibling worktrees via Git commonDir, returns activeCount, and IPC client reconnects across broker restart', async (t) => {
  const root = makeTempDir('cdx-wt-match-');
  const stateDir = path.join(root, 'state');
  const homeDir = path.join(root, 'home');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const { mainDir, wtDir } = createLinkedWorktreeRepo(t, { branch: 'feat/wt-vis', slug: 'wt-vis' });
  const otherWtDir = createLinkedWorktreeRepo(t, { branch: 'feat/other', slug: 'wt-other' }).wtDir;
  let broker = await initCodexMcpJobsBroker({ stateDir, homeDir, env: {} });
  t.after(async () => { await broker?.close(); });

  const liveJobs = [
    { jobId: 'cdx-wt-1', kind: 'exec', mode: 'exec', status: 'running', engine: 'warm_app_server', cwd: wtDir, startedAt: 1000, updatedAt: 1000, scopeClean: true },
    { jobId: 'cdx-other-1', kind: 'exec', mode: 'exec', status: 'running', engine: 'warm_app_server', cwd: otherWtDir, startedAt: 1000, updatedAt: 1000, scopeClean: true },
  ];
  const client = createCodexMcpIpcClient({ stateDir, homeDir, env: {}, reconnectBaseMs: 25 });
  t.after(() => client.close());
  client.setSnapshotProvider(() => liveJobs);
  for (const job of liveJobs) client.publishJobUpdate(job);

  const fromMain = await waitFor(async () => {
    const res = await handleCodexRpc('codex.mcpJobs.list', { cwd: mainDir }, { broker });
    return res.jobs.some((j) => j.jobId === 'cdx-wt-1') ? res : null;
  });
  equal(fromMain.activeCount, 1);
  deepEqual(fromMain.jobs.map((j) => j.jobId), ['cdx-wt-1']);

  // Restart broker (rotates IPC token & socket): client must reconnect automatically and replay active snapshot.
  await broker.close();
  broker = await initCodexMcpJobsBroker({ stateDir, homeDir, env: {} });
  const afterRestart = await waitFor(async () => {
    const res = await handleCodexRpc('codex.mcpJobs.list', { cwd: mainDir }, { broker });
    return res.jobs.some((j) => j.jobId === 'cdx-wt-1') ? res : null;
  });
  equal(afterRestart.activeCount, 1);
  equal(afterRestart.jobs[0].jobId, 'cdx-wt-1');
});

test('codex.mcpJobs.list isolates independent sibling Git submodules without commondir', async (t) => {
  const root = makeTempDir('cdx-submod-iso-');
  const stateDir = path.join(root, 'state');
  const homeDir = path.join(root, 'home');
  const superRepo = path.join(root, 'super');
  const modA = path.join(superRepo, 'sub-a');
  const modB = path.join(superRepo, 'sub-b');
  const gitModA = path.join(superRepo, '.git', 'modules', 'sub-a');
  const gitModB = path.join(superRepo, '.git', 'modules', 'sub-b');
  for (const d of [stateDir, homeDir, modA, modB, gitModA, gitModB]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(modA, '.git'), 'gitdir: ../.git/modules/sub-a\n');
  fs.writeFileSync(path.join(modB, '.git'), 'gitdir: ../.git/modules/sub-b\n');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const broker = await initCodexMcpJobsBroker({ stateDir, homeDir, env: {} });
  t.after(async () => { await broker.close(); });

  const client = createCodexMcpIpcClient({ stateDir, homeDir, env: {}, reconnectBaseMs: 25 });
  t.after(() => client.close());
  client.publishJobUpdate({
    jobId: 'cdx-sub-b', kind: 'exec', mode: 'exec', status: 'running', engine: 'warm_app_server',
    cwd: modB, startedAt: 1000, updatedAt: 1000, scopeClean: true,
  });

  const fromB = await waitFor(async () => {
    const res = await handleCodexRpc('codex.mcpJobs.list', { cwd: modB }, { broker });
    return res.jobs.length === 1 ? res : null;
  });
  equal(fromB.activeCount, 1);
  equal(fromB.jobs[0].jobId, 'cdx-sub-b');

  const fromA = await handleCodexRpc('codex.mcpJobs.list', { cwd: modA }, { broker });
  equal(fromA.activeCount, 0);
  deepEqual(fromA.jobs, []);
});
