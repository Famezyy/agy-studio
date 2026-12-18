import '../hermetic-preload.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createRpcClient } from '../../studio/shared/rpc-client.mjs';

// Daemon paths are captured at module initialization, including defaults used by the registered RPC.
const root = mkdtempSync(join(tmpdir(), 'project-hub-inbox-'));
const paths = {
  HOME: root, USERPROFILE: root,
  ANTI_CLAUDE_STATE_DIR: join(root, 'state'),
  ANTI_CLAUDE_NATIVE_PROJECTS_DIR: join(root, 'projects'),
  ANTI_CLAUDE_BRAIN_DIR: join(root, 'brain'),
  ANTI_CLAUDE_CONVERSATIONS_DIR: join(root, 'conversations'),
};
const previous = new Map(Object.keys(paths).map(key => [key, process.env[key]]));
Object.assign(process.env, paths);
after(() => {
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

await import('../../core/daemon/rpc/domains/studio.mjs');
const { resolveRpc } = await import('../../core/daemon/rpc/registry.mjs');
const { buildDecisionInbox, sanitizeInboxForRemote } = await import('../../core/daemon/services/inbox-service.mjs');
const now = 1_800_000_000_000;
const parent = 'coordinator';
const child = 'worker-01';
const approval = { stepIndex: 3, toolName: 'run_command', commandLine: 'echo hello' };
const local = { id: parent, title: 'Local', waitingSteps: [approval] };
const remote = {
  id: 'rc~laptop~11111111-1111-4111-8111-111111111111', title: 'Remote',
  waitingSteps: [{ stepIndex: 1, toolName: 'ask_question', questions: [{ question: 'Continue?' }] }],
  projectId: 'untrusted', worktreePath: root, branch: 'private', readOnly: false,
};
const client = createRpcClient({
  call(name, payload, timeout) {
    assert.equal(name, 'studio.inbox.get');
    assert.equal(timeout, 6000);
    return resolveRpc(name).handler(payload);
  },
});

test('Desktop RPC allowlists decision fields, client timeout and coverage', async () => {
  const record = { ...local, projectId: 'untrusted', worktreePath: root, branch: 'private' };
  for (const key of ['thinking', 'rawThinking']) {
    Object.defineProperty(record, key, { enumerable: true, get: () => assert.fail(key) });
  }
  const result = await client.studio.inbox.get({
    liveConversations: [record], skipGitScan: true, force: true, now: 1, authorizedDirs: [root],
  });
  assert.deepEqual(Object.keys(result).sort(), ['counts', 'coverage', 'generatedAt', 'items', 'ok', 'schemaVersion']);
  assert.equal(result.ok, true);
  assert.equal(result.schemaVersion, 1);
  assert.ok(result.generatedAt > 1);
  assert.deepEqual(result.coverage, {
    complete: true, liveSupplied: true, gitScanned: true, gitDegraded: false, gitError: '',
    localCount: 1, remoteCount: 0, truncated: false, observedAt: result.generatedAt,
  });
  const [item] = result.items;
  assert.match(item.waitingStepSha, /^[a-f0-9]{16}$/);
  assert.deepEqual(result.items, [{
    id: `approval:${parent}:${item.waitingStepSha}`, kind: 'approval', cid: parent, rootCid: parent,
    projectId: '', remoteHostId: '', isRemote: false, readOnly: false, title: 'Local', summary: 'echo hello',
    waitingStepSha: item.waitingStepSha, worktreePath: '', branch: '',
    actionEligibility: { jump: true, receipt: false, review: false, land: false, dismiss: false },
  }]);
});

test('Child-only approval preserves worker CID and coordinator root across snapshots', async () => {
  const worker = { id: child, title: 'Worker', waitingSteps: [approval] };
  const nested = await client.studio.inbox.get({ liveConversations: [{ id: parent, waitingSubagents: [worker] }] });
  const standalone = await client.studio.inbox.get({ liveConversations: [{ ...worker, parentConversationId: parent }] });
  assert.equal(nested.counts.approval, 1);
  assert.equal(nested.items[0].cid, child);
  assert.equal(nested.items[0].rootCid, parent);
  assert.deepEqual(standalone.items, nested.items);
});

test('Remote decisions are counted separately, read-only and path-free', async () => {
  const running = { id: remote.id.replace('laptop', 'other'), status: 'RUNNING' };
  const result = await client.studio.inbox.get({ liveConversations: [local, remote, running] });
  assert.equal(result.items.length, 2);
  assert.equal(result.counts.total, 1);
  assert.equal(result.counts.question, 0);
  assert.equal(result.coverage.localCount, 1);
  assert.equal(result.coverage.remoteCount, 1);
  const item = result.items.find(row => row.isRemote);
  assert.equal(item.kind, 'question');
  assert.equal(item.cid, remote.id);
  assert.equal(item.remoteHostId, 'laptop');
  assert.equal(item.readOnly, true);
  assert.equal(item.projectId, '');
  assert.ok(!('branch' in item) && !('worktreePath' in item));
  assert.ok(Object.values(item.actionEligibility).every(value => value === false));
});

test('Remote card limits report truncated coverage', async () => {
  const liveConversations = Array.from({ length: 61 }, (_, i) => ({
    ...remote, id: remote.id.replace('laptop', 'host-' + i),
  }));
  const result = await client.studio.inbox.get({ liveConversations });
  assert.equal(result.coverage.remoteCount, 60);
  assert.equal(result.coverage.truncated, true);
  assert.equal(result.coverage.complete, false);
});

test('Git partial failures, exceptions and skipped scans never claim complete coverage', async () => {
  const secret = 'private repository ' + root;
  const empty = { collisions: [], landables: [] };
  for (const options of [
    { scanGitLayer: async () => ({ ...empty, scanFailed: true, failedRepos: [{ error: secret }] }) },
    { scanGitLayer: async () => ({ ...empty, degraded: true, error: secret }) },
    { scanGitLayer: async () => { throw new Error(secret); } },
    { skipGitScan: true },
  ]) {
    const inbox = await buildDecisionInbox({ liveConversations: [local] }, options);
    assert.equal(inbox.counts.approval, 1);
    assert.equal(inbox.coverage.complete, false);
    assert.equal(inbox.coverage.gitDegraded, true);
    assert.match(inbox.coverage.gitError, /^git_scan_(failed|skipped)$/);
  }
});

test('Absent live snapshots fall back to disk while an explicit empty list is authoritative', async () => {
  let reads = 0;
  const options = {
    now,
    readConversationListFromDisk({ includeSubagents }) {
      assert.equal(includeSubagents, true);
      reads++;
      return { conversations: [local] };
    },
  };
  for (const params of [{}, { liveConversations: null }, { liveConversations: undefined }]) {
    const inbox = await buildDecisionInbox(params, options);
    assert.equal(inbox.items[0].cid, parent);
    assert.equal(inbox.coverage.liveSupplied, false);
    assert.equal(inbox.coverage.complete, true);
    assert.equal(inbox.coverage.observedAt, now);
  }
  const empty = await buildDecisionInbox({ liveConversations: [] }, options);
  assert.equal(empty.coverage.liveSupplied, true);
  assert.equal(empty.coverage.complete, true);
  assert.deepEqual(empty.items, []);
  assert.equal(reads, 3);
});

test('Disk degradation, local inspection failures and truncation invalidate coverage', async () => {
  for (const readConversationListFromDisk of [
    () => ({ conversations: [], degraded: true }),
    () => { throw new Error('unreadable'); },
  ]) {
    const inbox = await buildDecisionInbox({}, { readConversationListFromDisk });
    assert.equal(inbox.coverage.complete, false);
  }
  const active = await buildDecisionInbox({ liveConversations: [{ id: parent, status: 'RUNNING' }] }, {
    inspectBgState: () => ({ degraded: true }),
  });
  assert.equal(active.coverage.complete, false);
  const many = Array.from({ length: 200 }, (_, i) => ({ id: 'conversation-' + i }));
  const capped = await buildDecisionInbox({ liveConversations: [...many, local] });
  assert.equal(capped.coverage.truncated, true);
  assert.equal(capped.coverage.complete, false);
  assert.equal(capped.items[0].cid, parent);
});

test('UDS shape, stable IDs and sanitizer output remain compatible', async () => {
  const convWtDir = join(root, 'bindings');
  mkdirSync(convWtDir);
  writeFileSync(join(convWtDir, parent + '.json'), JSON.stringify({ repoRoot: root, worktreePath: root, branch: 'topic' }));
  const inbox = await buildDecisionInbox({}, {
    now, convWtDir, authorizedDirs: [root], liveConversations: [local, remote],
    scanGitLayer: async () => ({ collisions: [], landables: [], scannedAt: now - 10, fromCache: true }),
  });
  const { coverage, ...legacy } = inbox;
  assert.equal(coverage.liveSupplied, true);
  assert.equal(legacy.schema, 1);
  assert.equal(legacy.gitScannedAt, now - 10);
  assert.equal(legacy.gitFromCache, true);
  assert.equal(legacy.counts.total, 1);
  assert.equal(legacy.remoteCounts.total, 1);
  assert.equal(legacy.remoteHosts[0].hostId, 'laptop');
  assert.equal(legacy.items[0].branch, 'topic');
  assert.equal(legacy.items[0].worktreePath, root);
  assert.match(legacy.items[0].meta.projectId, /^proj-/);
  assert.equal(legacy.items[0].actions[0].id, 'jump');
  const desktop = await client.studio.inbox.get({ liveConversations: [local, remote] });
  assert.deepEqual(desktop.items.map(item => item.id), [legacy.items[0].id, legacy.remoteItems[0].id]);
  assert.deepEqual(sanitizeInboxForRemote(inbox), sanitizeInboxForRemote(legacy));
});
