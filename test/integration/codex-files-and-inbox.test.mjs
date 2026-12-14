import { setTimeout as delay } from 'node:timers/promises';
import { makeTmpDir } from '../helpers/index.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import vm from 'node:vm';
import { createCodexAdapter } from '../../remote/gateway/codex-adapter.mjs';
import { discoverCodexCdpPort } from '../../remote/gateway/codex-cdp-client.mjs';
import { createCodexDiskFallback } from '../../remote/gateway/codex-disk-fallback.mjs';
import { createCodexInbox } from '../../remote/gateway/codex-inbox.mjs';
import { CODEX_PINNED_SECTION_ID, inferPermissionMode, normalizeSandboxPolicy, normalizeThreadItem, resolvePermissionSpec } from '../../remote/gateway/codex-normalizer.mjs';
import { CODEX_WRITE_METHODS, createCodexRpcHandler, isCodexMethod } from '../../remote/gateway/codex-rpc-handler.mjs';
import { seedCodexHomeSqlite, pollUntil, createMockCdpServer } from '../helpers/codex-gateway-fixtures.mjs';

async function startDesktop(t, tmpDir, codexHome, mockCdp, dir = 'r') {
  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, dir), codexHome, config: { cdpPort: mockCdp.port, autoReconnect: false } });
  t.after(() => adapter.close());
  const deltas = [];
  adapter.onDelta(d => deltas.push(d));
  await adapter.ensureStarted();
  await pollUntil(() => adapter.getStatus().lastProbeAtMs > 0);
  return { adapter, deltas };
}

test('Permission presets (approval vs full-access) across createThread, updateSettings, sendMessage, getThreadSnapshot, and RPC validation', async (t) => {
  assert.deepEqual([normalizeSandboxPolicy({ type: 'readOnly', extra: 1 }), normalizeSandboxPolicy('invalid-box')], [{ type: 'readOnly', extra: 1 }, null]);
  assert.equal(inferPermissionMode('never', 'danger-full-access'), 'full-access');
  assert.equal(inferPermissionMode('never', { type: 'dangerFullAccess' }), 'full-access');
  assert.deepEqual([inferPermissionMode('on-request', 'workspace-write'), inferPermissionMode('', '')], ['approval', '']);
  const tmpDir = makeTmpDir(t, 'codex-perm-'), codexHome = path.join(tmpDir, 'codex-home'); seedCodexHomeSqlite(codexHome);
  const mockCdp = await createMockCdpServer({ onRpc({ method, params = {} }) {
    const id = method === 'thread/start' ? 'th-' + (params.sandbox || 'default') : params.threadId;
    const thread = { id, cwd: params.cwd || tmpDir, status: { type: 'idle' } };
    if (method === 'thread/start' || method === 'thread/read') return { result: { thread } };
    if (method === 'thread/resume') return { result: { thread, approvalPolicy: 'never', sandbox: { type: 'dangerFullAccess' } } };
    if (method === 'thread/turns/list') return { result: { data: [], nextCursor: null } };
    if (method === 'thread/queue/list') return { result: { data: [] } };
    if (method === 'turn/start') return { result: { turn: { id: 'turn-perm-1', status: 'inProgress' } } };
    return { result: {} };
  } });
  t.after(() => mockCdp.close());
  const { adapter, deltas } = await startDesktop(t, tmpDir, codexHome, mockCdp);
  let appCreated;
  for (const [permissionMode, approvalPolicy, sandbox, type] of [
    ['full-access', 'never', 'danger-full-access', 'dangerFullAccess'], ['approval', 'on-request', 'workspace-write', 'workspaceWrite'],
  ]) {
    assert.deepEqual(normalizeSandboxPolicy(permissionMode === 'approval' ? type : sandbox), { type });
    assert.deepEqual(resolvePermissionSpec({ permissionMode }), { permissionMode, approvalPolicy, sandbox, sandboxPolicy: { type } });
    appCreated = await adapter.createThread({ cwd: tmpDir, permissionMode });
    const { params } = mockCdp.rpcCalls.findLast(c => c.method === 'thread/start');
    assert.deepEqual([params.approvalPolicy, params.sandbox], [approvalPolicy, sandbox]);
    assert.deepEqual([appCreated.thread.permissionMode, appCreated.thread.sandboxPolicy], [permissionMode, { type }]);
    if (permissionMode === 'full-access') assert.equal(appCreated.thread.approvalPolicy, 'never');
  }
  const setRes1 = await adapter.updateSettings({ threadId: appCreated.thread.id, approvalPolicy: 'on-request', sandboxPolicy: 'workspace-write' });
  assert.deepEqual([setRes1.ok, setRes1.sandboxPolicy], [true, { type: 'workspaceWrite' }]);
  const updRpc1 = mockCdp.rpcCalls.filter((c) => c.method === 'thread/settings/update').pop();
  assert.deepEqual([typeof updRpc1.params.sandboxPolicy, { ...updRpc1.params.sandboxPolicy }], ['object', { type: 'workspaceWrite' }]);
  const setRes2 = await adapter.updateSettings({ threadId: appCreated.thread.id, permissionMode: 'full-access' });
  assert.deepEqual([setRes2.permissionMode, setRes2.approvalPolicy, setRes2.sandboxPolicy], ['full-access', 'never', { type: 'dangerFullAccess' }]);
  assert.ok(deltas.some((d) => d.kind === 'codex_summaries' && d.data?.changed?.some((c) => c.id === appCreated.thread.id && c.permissionMode === 'full-access')));
  await adapter.sendMessage({ threadId: appCreated.thread.id, text: 'safe turn', permissionMode: 'approval', forceIgnoreDesktopDraft: true });
  const turnRpc = mockCdp.rpcCalls.filter((c) => c.method === 'turn/start').pop();
  assert.deepEqual([turnRpc.params.approvalPolicy, { ...turnRpc.params.sandboxPolicy }], ['on-request', { type: 'workspaceWrite' }]);
  const snap0 = await adapter.getThreadSnapshot({ threadId: 'th-resume-perm' }); assert.equal(snap0.ok, true);
  await pollUntil(() => adapter.watchThread('th-resume-perm').then((w) => w.thread.permissionMode === 'full-access'));
  const snap = await adapter.getThreadSnapshot({ threadId: 'th-resume-perm' });
  assert.deepEqual([snap.approvalPolicy, snap.sandboxPolicy, snap.permissionMode], ['never', { type: 'dangerFullAccess' }, 'full-access']);
  assert.equal(snap.thread.permissionMode, 'full-access');
  const handler = createCodexRpcHandler({ codexAdapter: adapter }); t.after(() => handler.close());
  const steerCtx = { device: { deviceId: 'dev-1', role: 'steer' } };
  assert.equal((await handler.handle('codex.thread.create', { cwd: tmpDir, permissionMode: 'yolo' }, steerCtx)).error, 'invalid_permission_mode');
  assert.equal((await handler.handle('codex.thread.create', { cwd: tmpDir, approvalPolicy: 'always' }, steerCtx)).error, 'invalid_approval_policy');
  assert.equal((await handler.handle('codex.thread.create', { cwd: tmpDir, sandbox: 'bad-box' }, steerCtx)).error, 'invalid_sandbox');
  assert.equal((await handler.handle('codex.thread.send', { threadId: appCreated.thread.id, text: 'hi', sandboxPolicy: 'bad' }, steerCtx)).error, 'invalid_sandbox_policy');
  assert.equal((await handler.handle('codex.thread.settings', { threadId: appCreated.thread.id, permissionMode: 'bad' }, steerCtx)).error, 'invalid_permission_mode');
  const validSettingsRpc = await handler.handle('codex.thread.settings', { threadId: appCreated.thread.id, permissionMode: 'approval' }, steerCtx);
  assert.deepEqual([validSettingsRpc.ok, validSettingsRpc.result.permissionMode], [true, 'approval']);
});

test('request_user_input_async (delivery: async) enters inbox, survives turn/completed, steers or falls back to turn/start, and hydrates idempotently', async (t) => {
  const tmpDir = makeTmpDir(t, 'codex-async-q-'), codexHome = path.join(tmpDir, 'codex-home');
  const rolloutAsync = path.join(codexHome, 'sessions', 'rollout-async.jsonl');
  const { statePath, histPath } = seedCodexHomeSqlite(codexHome, { rolloutExtra: [JSON.stringify({ timestamp: 1700000012000, type: 'event_msg',
        payload: { type: 'item_completed', turn_id: 'r-turn-async',
          item: { id: 'r-async-1', type: 'agent_message', text: 'Choose via rollout', delivery_mode: 'async',
            async_questions: [{ title: 'Rollout Choice', options: ['R1', 'R2'] }] } } })],
  });
  const sdb = new DatabaseSync(statePath);
  try {
    const insT = sdb.prepare(`
      INSERT INTO threads (id, rollout_path, created_at, updated_at, created_at_ms, updated_at_ms, recency_at, recency_at_ms, cwd, title, name, preview, first_user_message, archived, is_pinned, project_id, model, reasoning_effort, model_provider, thread_source, source, originator, git_branch, tokens_used)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insT.run('th-disk-async', rolloutAsync, 1700000005, 1700000050, 1700000005000, 1700000050000, 1700000050, 1700000050000, tmpDir, 'Disk Async', 'Disk Async', 'Pick target', 'Pick target', 0, 0, 'proj-1', 'gpt-5.3-codex', 'medium', 'openai', 'desktop', 'desktop', 'Codex Desktop', 'main', 50);
    insT.run('th-disk-replied', '', 1700000004, 1700000040, 1700000004000, 1700000040000, 1700000040, 1700000040000, tmpDir, 'Disk Replied', 'Disk Replied', 'Done', 'Done', 0, 0, 'proj-1', 'gpt-5.3-codex', 'medium', 'openai', 'desktop', 'desktop', 'Codex Desktop', 'main', 50);
  } finally { sdb.close(); }
  const hdb = new DatabaseSync(histPath);
  try {
    const insTurn = hdb.prepare('INSERT INTO thread_turns (thread_id, turn_id, rollout_ordinal, status, error_json, started_at, completed_at, duration_ms, root_turn_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const insItem = hdb.prepare('INSERT INTO thread_items (thread_id, turn_id, item_id, rollout_ordinal, created_at_ms, item_json, item_type, started_at_ms, completed_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    insTurn.run('th-disk-async', 'turn-disk-1', 1, 'completed', null, 1700000050, 1700000051, 300, 'turn-disk-1');
    insItem.run('th-disk-async', 'turn-disk-1', 'u-d1', 1, 1700000050001, JSON.stringify({ id: 'u-d1', type: 'userMessage', content: [{ type: 'text', text: 'Run deploy' }] }), 'userMessage', 1700000050001, 1700000050002);
    insItem.run('th-disk-async', 'turn-disk-1', 'a-d1', 2, 1700000050005, JSON.stringify({ id: 'a-d1', type: 'agentMessage', text: 'Pick target', delivery: 'async', questions: [{ title: 'Pick target', options: ['staging', 'prod'] }] }), 'agentMessage', 1700000050003, 1700000050005);
    insTurn.run('th-disk-replied', 'turn-rep-1', 1, 'completed', null, 1700000040, 1700000041, 300, 'turn-rep-1');
    insItem.run('th-disk-replied', 'turn-rep-1', 'u-r1', 1, 1700000040001, JSON.stringify({ id: 'u-r1', type: 'userMessage', content: [{ type: 'text', text: 'Ask me' }] }), 'userMessage', 1700000040001, 1700000040002);
    insItem.run('th-disk-replied', 'turn-rep-1', 'a-r1', 2, 1700000040003, JSON.stringify({ id: 'a-r1', type: 'agentMessage', text: 'Q', delivery: 'async', questions: [{ title: 'Old Q', options: ['A', 'B'] }] }), 'agentMessage', 1700000040002, 1700000040003);
    insItem.run('th-disk-replied', 'turn-rep-1', 'u-r2', 3, 1700000040009, JSON.stringify({ id: 'u-r2', type: 'userMessage', content: [{ type: 'text', text: 'Already replied' }] }), 'userMessage', 1700000040008, 1700000040009);
  } finally { hdb.close(); }
  const df = createCodexDiskFallback({ codexHome }), diskFound = df.findPendingAsyncQuestions(20);
  assert.deepEqual([diskFound.length, diskFound[0].threadId, diskFound[0].itemId], [1, 'th-disk-async', 'a-d1']);
  assert.equal(createCodexDiskFallback({ codexHome: path.join(tmpDir, 'missing') }).findPendingAsyncQuestions(20).length, 0);
  const rolloutSnap = df.getThreadSnapshot({ threadId: 'th-rollout', limit: 5 });
  const asyncRolloutStep = rolloutSnap.steps.find((s) => s.type === 'agentMessage' && s.isAsyncQuestion); assert.ok(asyncRolloutStep);
  assert.deepEqual([asyncRolloutStep.delivery, asyncRolloutStep.questions[0].title], ['async', 'Rollout Choice']);
  const snakeStep = normalizeThreadItem({ id: 'sn-1', type: 'agent_message', delivery_mode: 'async', async_questions: [{ title: 'Snake Q', options: ['X'] }], content: [{ type: 'text', text: 'Hi' }] }, { id: 't-sn' }, 'th-sn');
  assert.deepEqual([snakeStep.type, snakeStep.isAsyncQuestion, snakeStep.delivery], ['agentMessage', true, 'async']);
  assert.equal(snakeStep.questions[0].title, 'Snake Q');
  let snapshotTurns = [];
  const mockCdp = await createMockCdpServer({ onRpc: (req) => {
      if (req.method === 'thread/read') return { result: { thread: { id: req.params.threadId, cwd: tmpDir, status: { type: 'idle' } } } };
      if (req.method === 'thread/turns/list') return { result: { data: snapshotTurns, nextCursor: null } };
      if (req.method === 'thread/queue/list') return { result: { data: [] } };
      if (req.method === 'turn/steer') return { result: { turnId: req.params.expectedTurnId } };
      if (req.method === 'turn/start') return { result: { turn: { id: 'turn-fallback-start', status: 'inProgress' } } };
      return { result: {} };
    } });
  t.after(() => mockCdp.close());
  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'r'), codexHome, config: { cdpPort: mockCdp.port, autoReconnect: false } });
  t.after(() => adapter.close()); await adapter.ensureStarted();
  mockCdp.pushNotification('turn/started', { threadId: 'th-1', turn: { id: 't-async-1', status: 'inProgress' } });
  mockCdp.pushNotification('item/completed', { threadId: 'th-1', turnId: 't-async-1',
    item: { id: 'itm-async-1', type: 'agentMessage', text: 'Please pick', delivery: 'async', questions: [{ title: '选择策略', options: ['opt1', 'opt2', 'opt3'] }] },
  });
  const liveItem = await pollUntil(() => adapter.listInbox({ threadId: 'th-1' }).items.find((i) => i.itemId === 'itm-async-1'));
  assert.deepEqual([liveItem.method, liveItem.kind, liveItem.isBlocking], ['item/agentMessage/asyncQuestion', 'question', false]);
  assert.deepEqual([liveItem.questions[0].id, liveItem.questions[0].question], ['q_0', '选择策略']);
  assert.deepEqual(liveItem.questions[0].options.map((o) => o.label), ['opt1', 'opt2', 'opt3']);
  mockCdp.pushNotification('turn/completed', { threadId: 'th-1', turn: { id: 't-async-1', status: 'completed' } }); await delay(40);
  assert.equal(adapter.listInbox({ threadId: 'th-1' }).items.find((i) => i.requestId === liveItem.requestId)?.state, 'pending');
  mockCdp.pushNotification('item/completed', { threadId: 'th-1', turnId: 't-async-2', item: { id: 'u-follow', type: 'userMessage', content: [{ type: 'text', text: 'Manual reply' }] } });
  await pollUntil(() => adapter.listInbox({ threadId: 'th-1' }).items.find((i) => i.requestId === liveItem.requestId)?.state === 'closed');
  assert.equal(adapter.listInbox({ threadId: 'th-1' }).items.find((i) => i.requestId === liveItem.requestId)?.closeReason, 'user_replied');
  mockCdp.pushNotification('turn/started', { threadId: 'th-1', turn: { id: 't-sleep-2', status: 'inProgress' } });
  mockCdp.pushNotification('item/completed', { threadId: 'th-1', turnId: 't-sleep-2',
    item: { id: 'itm-async-steer', type: 'agentMessage', text: 'Sleeping', delivery: 'async', questions: [{ title: 'Env?', options: ['dev', 'prod'] }] },
  });
  const steerItem = await pollUntil(() => adapter.listInbox({ threadId: 'th-1' }).items.find((i) => i.itemId === 'itm-async-steer'));
  const emptyRes = await adapter.respondInbox({ requestId: steerItem.requestId, threadId: 'th-1', itemId: 'itm-async-steer', answers: { q_0: { answers: ['   '] } } });
  assert.deepEqual([emptyRes.ok, emptyRes.error], [false, 'empty_answer']);
  assert.equal(adapter.listInbox({ threadId: 'th-1' }).items.find((i) => i.requestId === steerItem.requestId)?.state, 'pending');
  const steerReply = await adapter.respondInbox({ requestId: steerItem.requestId, threadId: 'th-1', itemId: 'itm-async-steer', answers: { q_0: { answers: ['prod'] } } });
  assert.deepEqual([steerReply.ok, steerReply.status], [true, 'answered']);
  const steerRpc = mockCdp.rpcCalls.filter((c) => c.method === 'turn/steer').pop(); assert.equal(steerRpc.params.expectedTurnId, 't-sleep-2');
  assert.match(steerRpc.params.input[0].text, /^<send_user_message_question_reply>\n\[/);
  const steerParsed = JSON.parse(steerRpc.params.input[0].text.replace(/^<send_user_message_question_reply>\n|\n<\/send_user_message_question_reply>$/g, ''));
  assert.deepEqual(steerParsed, [{ questionItemId: JSON.stringify(['request_user_input_async', 'itm-async-steer', 0]), question: 'Env?', answer: 'prod' }]);
  assert.equal(normalizeThreadItem({ id: 'u-fmt-1', type: 'userMessage', content: [{ type: 'text', text: steerRpc.params.input[0].text }] }, { id: 't-sleep-2' }, 'th-1').text, 'prod');
  mockCdp.pushNotification('item/completed', { threadId: 'th-1', turnId: 't-sleep-2',
    item: { id: 'itm-async-idle', type: 'agentMessage', text: 'Multi', delivery: 'async', questions: [{ title: 'Framework', options: ['Vue', 'React'] }, { title: 'Port', options: null }] },
  });
  const idleItem = await pollUntil(() => adapter.listInbox({ threadId: 'th-1' }).items.find((i) => i.itemId === 'itm-async-idle'));
  mockCdp.pushNotification('turn/completed', { threadId: 'th-1', turn: { id: 't-sleep-2', status: 'completed' } });
  await pollUntil(() => adapter.watchThread('th-1').then((w) => w.activeTurnId === null).catch(() => false));
  const idleReply = await adapter.respondInbox({
    requestId: idleItem.requestId, threadId: 'th-1', itemId: 'itm-async-idle', answers: { q_0: { answers: ['React'] }, q_1: { answers: ['3000'] } },
  });
  assert.equal(idleReply.ok, true);
  const fallbackStart = mockCdp.rpcCalls.filter((c) => c.method === 'turn/start').pop();
  const multiParsed = JSON.parse(fallbackStart.params.input[0].text.replace(/^<send_user_message_question_reply>\n|\n<\/send_user_message_question_reply>$/g, ''));
  assert.deepEqual(multiParsed, [
    { questionItemId: JSON.stringify(['request_user_input_async', 'itm-async-idle', 0]), question: 'Framework', answer: 'React' },
    { questionItemId: JSON.stringify(['request_user_input_async', 'itm-async-idle', 1]), question: 'Port', answer: '3000' },
  ]);
  assert.equal(normalizeThreadItem({ id: 'u-fmt-2', type: 'userMessage', content: [{ type: 'text', text: fallbackStart.params.input[0].text }] }, { id: 't-sleep-2' }, 'th-1').text, 'Framework：React\nPort：3000');
  snapshotTurns = [{ id: 'turn-disk-1', status: 'completed',
      items: [
        { id: 'u-d1', type: 'userMessage', content: [{ type: 'text', text: 'Run deploy' }] },
        { id: 'a-d1', type: 'agentMessage', text: 'Pick target', delivery: 'async', questions: [{ title: 'Pick target', options: ['staging', 'prod'] }] },
      ] },
  ];
  const diskInbox1 = adapter.listInbox({ threadId: 'th-disk-async' });
  const diskEntry = diskInbox1.items.find((i) => i.threadId === 'th-disk-async' && i.itemId === 'a-d1'); assert.ok(diskEntry);
  assert.equal(diskEntry.state, 'pending');
  const snapDisk = await adapter.getThreadSnapshot({ threadId: 'th-disk-async', limit: 10 });
  assert.equal(snapDisk.inboxItems.filter((i) => i.requestId === diskEntry.requestId).length, 1);
  const handler = createCodexRpcHandler({ codexAdapter: adapter }); t.after(() => handler.close());
  const rpcReply = await handler.handle('codex.inbox.respond', { requestId: diskEntry.requestId, threadId: 'th-disk-async', itemId: 'a-d1', selectedOptions: ['staging'] }, { device: { deviceId: 'dev-1', role: 'steer' } });
  assert.deepEqual([rpcReply.ok, rpcReply.result.status], [true, 'answered']);
  const diskInbox2 = adapter.listInbox({ threadId: 'th-disk-async' }); assert.equal(diskInbox2.counts.total, 0);
  const snapDiskAfter = await adapter.getThreadSnapshot({ threadId: 'th-disk-async', limit: 10 });
  assert.equal(snapDiskAfter.inboxItems.filter((i) => i.requestId === diskEntry.requestId && i.state === 'pending').length, 0);
  assert.equal(snapDiskAfter.inboxItems.filter((i) => i.requestId === diskEntry.requestId && i.state === 'answered').length, 1);
});

test('Pin sync uses threadSection/list + thread/section/move + notifyPinnedThreadsUpdated, handles -32601 & {} fallback, merges sectionId list, updates on thread/section/changed, and reads SQLite thread_section_id offline', async (t) => {
  const tmpDir = makeTmpDir(t, 'codex-pin-sync-'), codexHome = path.join(tmpDir, 'codex-home'), { statePath } = seedCodexHomeSqlite(codexHome);
  const sdb = new DatabaseSync(statePath);
  try {
    sdb.exec(`
      CREATE TABLE thread_sections (id TEXT PRIMARY KEY, name TEXT, appearance TEXT);
      ALTER TABLE threads ADD COLUMN thread_section_id TEXT;
    `);
    sdb.prepare('INSERT INTO thread_sections (id, name, appearance) VALUES (?, ?, ?)').run(CODEX_PINNED_SECTION_ID, 'Pinned', null);
    sdb.prepare(`
      INSERT INTO threads (id, rollout_path, created_at, updated_at, created_at_ms, updated_at_ms, recency_at, recency_at_ms, cwd, title, name, preview, first_user_message, archived, is_pinned, thread_section_id, project_id, model, reasoning_effort, model_provider, thread_source, source, originator, git_branch, tokens_used)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('th-sec-pinned', '', 1700000002, 1700000025, 1700000002000, 1700000025000, 1700000025, 1700000025000, path.join(codexHome, 'proj-alpha'), 'Section Pinned', 'Section Pinned', 'Section Pinned', 'Section Pinned', 0, 0, CODEX_PINNED_SECTION_ID, 'proj-1', 'gpt-5.3-codex', 'high', 'openai', 'desktop', 'desktop', 'Codex Desktop', 'main', 100);
  } finally { sdb.close(); }
  const df = createCodexDiskFallback({ codexHome }), diskList = df.listThreads();
  assert.equal(diskList.threads.find((x) => x.id === 'th-sec-pinned')?.pinned, true);
  assert.equal(diskList.threads.find((x) => x.id === 'th-1')?.pinned, false, 'stale global-state pinned-thread-ids must not override NULL thread_section_id when thread_sections exists');
  assert.equal(df.getThreadSnapshot({ threadId: 'th-sec-pinned', limit: 5 }).thread.pinned, true);
  assert.equal(df.getThreadSnapshot({ threadId: 'th-1', limit: 5 }).thread.pinned, false);
  const pinnedSectionObj = { id: CODEX_PINNED_SECTION_ID, name: 'Pinned', appearance: null };
  const serverSections = new Map([['th-sec-pinned', pinnedSectionObj]]);
  const mockCdp = await createMockCdpServer({ onRpc: (req) => {
      if (req.method === 'threadSection/list') return { result: { data: [pinnedSectionObj], nextCursor: null } };
      if (req.method === 'thread/section/move') {
        const { threadId, sectionId } = req.params;
        if (sectionId) serverSections.set(threadId, pinnedSectionObj); else serverSections.delete(threadId);
        return { result: {} };
      }
      if (req.method === 'thread/list') {
        if (req.params?.sectionId === CODEX_PINNED_SECTION_ID) {
          const data = Array.from(serverSections.entries()).map(([id, section]) => ({ id, title: id === 'th-old-pinned' ? 'Old Pinned' : id, cwd: tmpDir, status: { type: 'idle' }, section }));
          return { result: { data, nextCursor: null } };
        }
        return { result: { data: [
              { id: 'th-1', title: 'Stale Atom Thread', cwd: tmpDir, status: { type: 'idle' }, section: serverSections.get('th-1') || null },
              { id: 'th-sec-pinned', title: 'Section Pinned', cwd: tmpDir, status: { type: 'idle' }, section: serverSections.get('th-sec-pinned') || null },
            ], nextCursor: null },
        };
      }
      return { result: {} };
    } });
  t.after(() => mockCdp.close());
  const { adapter, deltas } = await startDesktop(t, tmpDir, codexHome, mockCdp, 'r-live');
  serverSections.set('th-old-pinned', pinnedSectionObj);
  const list0 = await adapter.listThreads({ limit: 20 });
  assert.equal(list0.threads.find((x) => x.id === 'th-1')?.pinned, false, 'rawT.section=null must beat stale pinned-thread-ids');
  assert.equal(list0.threads.find((x) => x.id === 'th-sec-pinned')?.pinned, true);
  assert.equal(list0.threads.find((x) => x.id === 'th-old-pinned')?.pinned, true, 'older pinned thread outside top page must merge from sectionId query');
  assert.ok(mockCdp.rpcCalls.some((c) => c.method === 'thread/list' && c.params?.sectionId === CODEX_PINNED_SECTION_ID && c.params?.sortKey === 'section_position'));
  const evBefore = mockCdp.mainVm.dispatchedEvents.length; await adapter.annotateThread({ threadId: 'th-1', pinned: true });
  const movePinRpc = mockCdp.rpcCalls.filter((c) => c.method === 'thread/section/move').pop();
  assert.deepEqual({ ...movePinRpc.params }, { threadId: 'th-1', sectionId: CODEX_PINNED_SECTION_ID, beforeThreadId: null });
  const pinEv = mockCdp.mainVm.dispatchedEvents.slice(evBefore).find((e) => e?.type === 'message' && e?.data?.type === 'pinned-threads-updated');
  assert.ok(pinEv, 'must dispatch pinned-threads-updated MessageEvent');
  assert.equal(pinEv.origin, 'app://-');
  assert.equal(pinEv.source, vm.runInContext('window', mockCdp.mainVm.ctx));
  await adapter.annotateThread({ threadId: 'th-1', pinned: false });
  const moveUnpinRpc = mockCdp.rpcCalls.filter((c) => c.method === 'thread/section/move').pop();
  assert.deepEqual({ ...moveUnpinRpc.params }, { threadId: 'th-1', sectionId: null, beforeThreadId: null });
  mockCdp.pushRawMessage({ type: 'persisted-atom-updated', key: 'pinned-thread-ids', value: [] }); deltas.length = 0;
  mockCdp.pushNotification('thread/section/changed', { threadId: 'th-1', sectionId: CODEX_PINNED_SECTION_ID });
  const pinDelta = await pollUntil(() => deltas.find((d) => d.kind === 'codex_summaries' && d.data?.changed?.some((c) => c.id === 'th-1' && c.pinned === true)));
  assert.equal(pinDelta.data.changed[0].pinned, true);
  mockCdp.pushNotification('thread/section/changed', { threadId: 'th-1', sectionId: null });
  const unpinDelta = await pollUntil(() => deltas.find((d) => d.kind === 'codex_summaries' && d.data?.changed?.some((c) => c.id === 'th-1' && c.pinned === false)));
  assert.equal(unpinDelta.data.changed[0].pinned, false);
  for (const mode of ['method_missing', 'non_array']) {
    const fbCdp = await createMockCdpServer({ onRpc: (req) => {
        if (req.method === 'threadSection/list') { return mode === 'method_missing' ? { error: { code: -32601, message: 'Method not found' } } : { result: {} }; }
        return { result: {} };
      } });
    const fbAdapter = createCodexAdapter({ remoteDir: path.join(tmpDir, `r-${mode}`), codexHome, config: { cdpPort: fbCdp.port, autoReconnect: false } });
    try {
      await fbAdapter.ensureStarted(); await fbAdapter.annotateThread({ threadId: 'th-fb', pinned: true });
      assert.equal(fbCdp.rpcCalls.some((c) => c.method === 'thread/section/move'), false);
      assert.ok(fbCdp.mainVm.viewMessages.some((m) => m.type === 'persisted-atom-update' && m.key === 'pinned-thread-ids' && m.value.includes('th-fb')), `${mode} must fallback to pinned-thread-ids`);
    } finally { await fbAdapter.close(); await fbCdp.close(); }
  } });

test('requestUserInput defaults isBlocking=true; Manager Port bridge captures/resolves requests and routes replies with fallback', async (t) => {
  const unitInbox = createCodexInbox();
  const uReq = unitInbox.registerRequest(77, 'item/tool/requestUserInput', { threadId: 'th-b', turnId: 't-b', itemId: 'i-b', questions: [{ id: 'q1', question: 'Proceed?' }] });
  assert.deepEqual([uReq.isBlocking, unitInbox.listItems().counts.blocking], [true, 1]);
  assert.equal(unitInbox.registerRequest(78, 'item/tool/requestUserInput', { threadId: 'th-b', turnId: 't-b', itemId: 'i-b2', isBlocking: false, questions: [{ id: 'q2', question: 'Optional?' }] }).isBlocking, false);
  const tmpDir = makeTmpDir(t, 'codex-mgr-port-'), codexHome = path.join(tmpDir, 'codex-home'); seedCodexHomeSqlite(codexHome); let failPickerRpc = false;
  const mgr = { recentCb: null, threadCbs: new Map(), calls: [], unsubs: 0, clientDisposed: 0, subDisposed: 0 };
  const mockCdp = await createMockCdpServer({
    onRpc: (req) => req.method === 'thread/read' ? { result: { thread: { id: req.params.threadId, cwd: tmpDir, status: { type: 'idle' } } } } : { result: {} },
  });
  t.after(() => mockCdp.close());
  mockCdp.mainVm.ctx.__webpack_require__ = Object.assign(() => ({}), { c: {
      modTdz: { exports: Object.defineProperty({}, 'bad', { enumerable: true, get() { throw new ReferenceError('tdz'); } }) },
      modRpc: { exports: { K: function mockCapnRpc(port) {
            if (false) { messagePortReadOrigin(); getRemoteMain(); }
            mgr.port1 = port;
            return { [Symbol.dispose]: () => { mgr.clientDisposed += 1; },
              subscribe: ({ type, key, field, listener }) => {
                if (type === 'host' && field === 'recentThreads') {
                  mgr.recentCb = listener;
                  listener([{ summary: { id: 'th-mgr', name: 'Manager Title' }, requests: [{ id: 501, method: 'item/tool/requestUserInput', params: { turnId: 't-1', itemId: 'u-1', questions: [{ id: 'q1', question: 'Confirm?' }] } }] }]);
                } else if (type === 'thread' && field === 'listState') mgr.threadCbs.set(key.threadId, listener);
                return { [Symbol.dispose]: () => { mgr.subDisposed += 1; } };
              }, replyWithUserInputResponse: async (tid, rawId, res) => { mgr.calls.push({ fn: 'userInput', tid, rawId, res }); },
              replyWithCommandExecutionApprovalDecision: async (tid, rawId, dec) => { mgr.calls.push({ fn: 'cmd', tid, rawId, dec }); },
              replyWithOptionPickerResponse: async () => { if (failPickerRpc) throw new Error('rpc_err'); },
            };
          } } },
      modServices: { exports: { appServices: { appServerManagers: { subscribe: (_h, fn) => { fn({ status: 'ready', directPortGeneration: 'gen-1' }); return () => { mgr.unsubs += 1; }; } } } } },
    } });
  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'r'), codexHome, config: { cdpPort: mockCdp.port, autoReconnect: false } });
  await adapter.ensureStarted(); await pollUntil(() => adapter.listInbox().items.some((i) => i.requestId === '501'));
  const item501 = adapter.listInbox().items.find((i) => i.requestId === '501');
  assert.deepEqual([item501.isBlocking, item501.threadTitle, adapter.listInbox().counts.blocking], [true, 'Manager Title', 1]);
  assert.equal(mockCdp.mainVm.postedMessages[0]?.data?.type, 'codex_desktop:connect-app-server-manager');
  assert.equal(mockCdp.mainVm.postedMessages[0]?.data?.generation, 'gen-1');
  assert.equal(vm.runInContext('window.__agyCodexTap.getManagerStatus()', mockCdp.mainVm.ctx).connected, true);
  const r501 = await adapter.respondInbox({ requestId: '501', threadId: 'th-mgr', itemId: 'u-1', answers: { q1: { answers: ['Yes'] } } });
  assert.equal(r501.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(mgr.calls[0])), { fn: 'userInput', tid: 'th-mgr', rawId: 501, res: { answers: { q1: { answers: ['Yes'] } } } });
  assert.equal(mockCdp.mainVm.viewMessages.some((m) => m.type === 'mcp-response' && m.response?.id === 501), false);
  mgr.recentCb([{ summary: { id: 'th-mgr', name: 'Manager Title' }, requests: [{ id: 502, method: 'item/commandExecution/requestApproval', params: { turnId: 't-1', itemId: 'c-1', command: 'ls' } }, { id: 503, method: 'item/fileChange/requestApproval', params: { turnId: 't-1', itemId: 'f-1', grantRoot: tmpDir } }] }]);
  await pollUntil(() => adapter.listInbox().items.some((i) => i.requestId === '502' && i.state === 'pending'));
  await adapter.respondInbox({ requestId: '502', threadId: 'th-mgr', itemId: 'c-1', decision: 'accept' });
  assert.deepEqual(JSON.parse(JSON.stringify(mgr.calls[1])), { fn: 'cmd', tid: 'th-mgr', rawId: 502, dec: 'accept' });
  mgr.recentCb([{ summary: { id: 'th-mgr', name: 'Manager Title' }, requests: [] }]);
  await pollUntil(() => adapter.listInbox().items.find((i) => i.requestId === '503')?.state === 'closed');
  assert.equal(adapter.listInbox().items.find((i) => i.requestId === '503')?.closeReason, 'server_resolved');
  await adapter.watchThread('th-old'); await pollUntil(() => mgr.threadCbs.has('th-old'));
  mgr.threadCbs.get('th-old')({ id: 'th-old', pendingRequest: { id: 504, method: 'item/tool/requestOptionPicker', params: { question: 'Opt?', options: ['A'] } } });
  await pollUntil(() => adapter.listInbox().items.some((i) => i.requestId === '504')); failPickerRpc = true;
  assert.equal((await adapter.respondInbox({ requestId: '504', threadId: 'th-old', itemId: 'picker-504', action: 'submit', selectedOptions: ['A'] })).ok, true);
  assert.ok(mockCdp.mainVm.viewMessages.some((m) => m.type === 'mcp-response' && m.response?.id === 504));
  await adapter.close(); assert.deepEqual([mgr.unsubs, mgr.clientDisposed], [1, 1]); assert.ok(mgr.subDisposed >= 2);
});

const sidebarDom = `
    const mkNode = (attrs = {}, txt = '', h = 24, visible = true) => {
      const n = { attrs: { ...attrs }, textContent: txt, innerText: txt, style: {}, parentElement: null, children: [],
        _vis: visible,
        hasAttribute: (k) => k in n.attrs, getAttribute: (k) => (k in n.attrs ? String(n.attrs[k]) : null),
        getClientRects: () => (n._vis ? [{ width: 100, height: h }] : []), getBoundingClientRect: () => ({ height: n._vis ? h : 0 }),
        contains: (c) => c === n || n.children.some((ch) => ch.contains(c)),
        closest: (sel) => { let cur = n; while (cur) { if ((sel.includes('project-row') && cur.hasAttribute('data-app-action-sidebar-project-row')) || (sel.includes('thread-id') && cur.hasAttribute('data-app-action-sidebar-thread-id'))) return cur; cur = cur.parentElement; } return null; },
        querySelectorAll: (sel) => { const out = []; const walk = (cur) => { for (const ch of cur.children) { if ((sel.includes('project-row') && ch.hasAttribute('data-app-action-sidebar-project-row')) || (sel.includes('thread-id') && ch.hasAttribute('data-app-action-sidebar-thread-id')) || (sel.includes('button') && ch.tagName === 'BUTTON')) out.push(ch); walk(ch); } }; walk(n); return out; } };
      return n;
    };
    const append = (p, c) => { c.parentElement = p; p.children.push(c); return c; };
    const sidebar = mkNode({ 'data-app-action-sidebar-scroll': '' });
`;
test('Sidebar project collapsed, visibleLimit, expandedMore, showMoreLabel & MutationObserver delta sync + global-state fallback', async (t) => {
  const tmpDir = makeTmpDir(t, 'codex-sidebar-proj-'), codexHome = path.join(tmpDir, 'codex-home'), { statePath } = seedCodexHomeSqlite(codexHome);
  const sdb = new DatabaseSync(statePath);
  try {
    sdb.prepare('INSERT INTO projects (id, name, metadata, position, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?)').run('proj-2', 'Beta Repo', '{}', 1, 1700000001000, 1700000011000);
    sdb.prepare('INSERT INTO projects (id, name, metadata, position, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?)').run('proj-3', 'Gamma', '{}', 2, 1700000002000, 1700000012000);
  } finally { sdb.close(); }
  const activeRoot = path.join(tmpDir, 'active-ws');
  fs.writeFileSync(path.join(codexHome, '.codex-global-state.json'), JSON.stringify({
    'active-workspace-roots': [activeRoot], 'electron-owner-value:active-workspace-roots:acct-1': [activeRoot],
    'electron-owner-value:active-workspace-roots:acct-2': [path.join(tmpDir, 'other-ws')],
    'app-server-project-id-by-legacy-project-id-by-host': { local: { 'leg-1': 'proj-1', 'leg-3': 'proj-3' } },
    'electron-owner-atoms:acct-1': { 'sidebar-project-expanded-v1-codex:leg-1': false, 'sidebar-project-expanded-v1-codex:leg-3': true },
    'electron-owner-atoms:acct-2': { 'sidebar-project-expanded-v1-codex:leg-1': true, 'sidebar-project-expanded-v1-codex:leg-3': false, 'sidebar-project-expanded-v1-codex:extra': true },
    'electron-owner-atoms:signed-out': { 'sidebar-project-expanded-v1-codex:leg-1': true, 'sidebar-project-expanded-v1-codex:a': true, 'sidebar-project-expanded-v1-codex:b': true, 'sidebar-project-expanded-v1-codex:c': true },
  }), 'utf8');
  const df = createCodexDiskFallback({ codexHome }), gs = df.readGlobalState();
  assert.deepEqual([gs.expandedByProjectId.get('proj-1'), gs.expandedByProjectId.get('leg-1')], [false, false]);
  const diskProjs = df.listProjects().projects; assert.equal(diskProjs.find((p) => p.id === 'proj-1')?.collapsed, true);
  assert.equal(diskProjs.find((p) => p.id === 'proj-3')?.collapsed, false);
  const liveRows = [{ id: 'proj-1', name: 'Alpha Repo', position: 0 }, { id: 'proj-2', name: 'Beta Repo', position: 1 }, { id: 'proj-3', name: 'Gamma', position: 2 }];
  let projectReads = 0;
  const mockCdp = await createMockCdpServer({
    onRpc: (req) => { if (req.method !== 'project/list') return { result: {} }; projectReads++; return { result: { data: liveRows } }; },
  });
  t.after(() => mockCdp.close());
  vm.runInContext(`(() => {
    ${sidebarDom}
    const g1 = append(sidebar, mkNode()), r1 = append(g1, mkNode({ 'data-app-action-sidebar-project-row': '', 'data-app-action-sidebar-project-id': 'leg-1', 'data-app-action-sidebar-project-label': 'Alpha Repo', 'data-app-action-sidebar-project-collapsed': 'false' }));
    for (let i = 0; i < 3; i += 1) append(g1, mkNode({ 'data-app-action-sidebar-thread-id': 'local:t1-' + i }));
    append(g1, mkNode({ 'data-app-action-sidebar-thread-id': 'local:t1-hid' }, '', 0, false));
    const b1 = append(g1, mkNode({}, '展开显示')); b1.tagName = 'BUTTON';
    const g2 = append(sidebar, mkNode()), r2 = append(g2, mkNode({ 'data-app-action-sidebar-project-row': '', 'data-app-action-sidebar-project-id': 'dom-unmapped', 'data-app-action-sidebar-project-label': 'beta repo', 'data-app-action-sidebar-project-collapsed': 'false' }));
    for (let i = 0; i < 10; i += 1) append(g2, mkNode({ 'data-app-action-sidebar-thread-id': 'local:t2-' + i }));
    const b2 = append(g2, mkNode({}, '收起')); b2.tagName = 'BUTTON';
    const g3 = append(sidebar, mkNode()); append(g3, mkNode({ 'data-app-action-sidebar-project-row': '', 'data-app-action-sidebar-project-id': 'proj-3', 'data-app-action-sidebar-project-label': 'Gamma', 'aria-expanded': 'false' }));
    window.__testSidebar = { sidebar, r1, b1, append, mkNode };
    const origQsa = document.querySelectorAll, origQs = document.querySelector;
    document.querySelector = (s) => (s.includes('sidebar-scroll') ? sidebar : origQs(s));
    document.querySelectorAll = (s) => (s.includes('project-row') ? sidebar.querySelectorAll(s) : origQsa(s));
    window.__obsState = { disconnected: false, cb: null };
    window.MutationObserver = class { constructor(cb) { window.__obsState.cb = cb; } observe() {} disconnect() { window.__obsState.disconnected = true; } };
  })()`, mockCdp.mainVm.ctx);
  const { adapter, deltas } = await startDesktop(t, tmpDir, codexHome, mockCdp);
  const liveProjs = (await adapter.listProjects()).projects, lp1 = liveProjs.find((p) => p.id === 'proj-1');
  assert.deepEqual({ collapsed: lp1.collapsed, visibleLimit: lp1.visibleLimit, expandedMore: lp1.expandedMore, showMoreLabel: lp1.showMoreLabel, sidebarOrder: lp1.sidebarOrder },
    { collapsed: false, visibleLimit: 3, expandedMore: false, showMoreLabel: '展开显示', sidebarOrder: 0 });
  const lp2 = liveProjs.find((p) => p.id === 'proj-2');
  assert.deepEqual({ collapsed: lp2.collapsed, expandedMore: lp2.expandedMore, visibleLimit: lp2.visibleLimit, sidebarOrder: lp2.sidebarOrder },
    { collapsed: false, expandedMore: true, visibleLimit: undefined, sidebarOrder: 1 });
  assert.equal(liveProjs.find((p) => p.id === 'proj-3')?.collapsed, true); assert.equal(lp1.firstThreadId, 't1-0');
  deltas.length = 0;
  vm.runInContext(`window.__testSidebar.r1.parentElement.children[1].attrs['data-app-action-sidebar-thread-id'] = 'local:new-chat'; window.__obsState.cb([]);`, mockCdp.mainVm.ctx);
  await pollUntil(() => deltas.some(d => d.kind === 'codex_projects' && d.data.projects.some(p => p.firstThreadId === 'new-chat')));
  const thrProjs = (await adapter.listThreads()).projects; assert.equal(thrProjs.find((p) => p.id === 'proj-1')?.visibleLimit, 3);
  assert.equal(thrProjs.find((p) => p.id === 'proj-2')?.expandedMore, true);
  deltas.length = 0;
  vm.runInContext(`window.__testSidebar.r1.attrs['data-app-action-sidebar-project-collapsed'] = 'true'; window.__obsState.cb([]);`, mockCdp.mainVm.ctx);
  const projDelta = await pollUntil(() => deltas.find((d) => d.kind === 'codex_projects'), { timeoutMs: 2000 });
  const dp1 = projDelta.data.projects.find((p) => p.id === 'proj-1'); assert.deepEqual([dp1.collapsed, dp1.visibleLimit], [true, undefined]);
  assert.equal(projectReads, 1, 'collapse should not refetch the project catalog');
  liveRows.push({ id: 'app-4', name: 'New Empty Project', roots: ['C:/repo/new'] });
  vm.runInContext(`(() => {
    const { sidebar, append, mkNode } = window.__testSidebar;
    append(append(sidebar, mkNode()), mkNode({
      'data-app-action-sidebar-project-row': '', 'data-app-action-sidebar-project-id': 'leg-4',
      'data-app-action-sidebar-project-label': 'New Empty Project'
    }));
    window.__obsState.cb([]);
  })()`, mockCdp.mainVm.ctx);
  const added = await pollUntil(() => deltas.find(d => d.kind === 'codex_projects' && d.data.projects.some(p => p.id === 'app-4')));
  assert.equal(added.data.projects.find(p => p.id === 'app-4').sidebarOrder, 3); assert.ok((await adapter.listThreads()).projects.some(p => p.id === 'app-4'));
  deltas.length = 0; liveRows.pop(); vm.runInContext('window.__testSidebar.sidebar.children.pop(); window.__obsState.cb([]);', mockCdp.mainVm.ctx);
  await pollUntil(() => deltas.some(d => d.kind === 'codex_projects' && d.data.projects.length === 3)); assert.equal(projectReads, 3);
  assert.ok(!(await adapter.listThreads()).projects.some(p => p.id === 'app-4'));
  await adapter.close(); assert.equal(vm.runInContext('window.__obsState.disconnected', mockCdp.mainVm.ctx), true);
});

test('Port cache hits skip discoverer PowerShell scan, cold ensureStarted unblocks probeCapabilities, warm ensureStarted returns <1ms without re-probing, and autoStart prewarms caches', async (t) => {
  const tmpDir = makeTmpDir(t, 'codex-switch-opt-'), codexHome = path.join(tmpDir, 'codex-home'), remoteDir = path.join(tmpDir, 'remote');
  seedCodexHomeSqlite(codexHome);
  let rpcCounts = { accountRead: 0, modelList: 0, collabList: 0, projectList: 0, threadList: 0 }, delayProbe = true;
  const alpha = path.join(tmpDir, 'alpha');
  const responses = { 'account/read': ['accountRead', { account: { planType: 'pro' } }],
    'model/list': ['modelList', { data: [{ id: 'gpt-5.4', model: 'gpt-5.4', displayName: 'GPT-5.4', isDefault: true }] }],
    'collaborationMode/list': ['collabList', { data: [] }],
    'project/list': ['projectList', { data: [{ id: 'proj-1', name: 'Alpha Repo', roots: [{ path: alpha }], position: 0 }] }],
    'thread/list': ['threadList', { data: [{ id: 'th-1', title: 'Fast Thread', cwd: alpha, projectId: 'proj-1', status: { type: 'idle' } }], nextCursor: null }],
  };
  const mockCdp = await createMockCdpServer({ async onRpc({ method }) {
    const [counter, result = {}] = responses[method] || [];
    if (counter) rpcCounts[counter]++;
    if (delayProbe && ['accountRead', 'modelList'].includes(counter)) await delay(120);
    return { result };
  } });
  t.after(() => mockCdp.close());
  let execCalls = 0;
  const fakeExec = (_bin, _args, _opts, cb) => {
    execCalls += 1;
    cb(null, JSON.stringify([{
      ProcessId: 4242, ExecutablePath: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.0\\app\\ChatGPT.exe',
      CommandLine: `"ChatGPT.exe" --remote-debugging-port=${mockCdp.port}`,
    }]));
  };
  const d1 = await discoverCodexCdpPort({ platform: 'win32', remoteDir, env: {}, execFileImpl: fakeExec }); assert.equal(d1.port, mockCdp.port);
  assert.deepEqual([d1.source, execCalls], ['process', 1]);
  const cacheFile = path.join(remoteDir, 'codex-cdp-port.json'); assert.equal(fs.existsSync(cacheFile), true);
  assert.equal(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).port, mockCdp.port);
  const d2 = await discoverCodexCdpPort({ platform: 'win32', remoteDir, env: {}, execFileImpl: fakeExec }); assert.equal(d2.port, mockCdp.port);
  assert.equal(d2.source, 'cache'); assert.equal(execCalls, 1, 'cached port must skip PowerShell discoverer');
  const adapter = createCodexAdapter({ remoteDir, codexHome, execFileImpl: fakeExec, config: { mode: 'cdp', autoReconnect: false } });
  t.after(() => adapter.close());
  const tCold = performance.now(), st1 = await adapter.ensureStarted(), coldElapsedMs = performance.now() - tCold;
  assert.deepEqual([st1.state, st1.hostAttached], ['ready', true]); assert.equal(st1.cdpPort, mockCdp.port);
  assert.equal(execCalls, 1, 'adapter cold attach must use cached port and skip execFileImpl');
  assert.ok(coldElapsedMs < 110, `ensureStarted must not block on 120ms probeCapabilities (took ${Math.round(coldElapsedMs)}ms)`);
  const listRes = await adapter.listThreads({ limit: 50 });
  assert.deepEqual([listRes.ok, listRes.hostAttached, listRes.status.state, listRes.projects.length], [true, true, 'ready', 1]);
  assert.equal(listRes.threads.length, 1);
  await pollUntil(() => adapter.getStatus().lastProbeAtMs > 0); delayProbe = false;
  const beforeWarm = { ...rpcCounts }, tWarm = performance.now(), st2 = await adapter.ensureStarted(), warmElapsedMs = performance.now() - tWarm;
  assert.equal(st2.state, 'ready'); assert.ok(st2.lastProbeAtMs > 0);
  assert.ok(warmElapsedMs < 20, `warm ensureStarted must return immediately (took ${Math.round(warmElapsedMs)}ms)`);
  assert.equal(rpcCounts.accountRead, beforeWarm.accountRead); assert.equal(rpcCounts.modelList, beforeWarm.modelList);
  assert.equal(rpcCounts.collabList, beforeWarm.collabList);
  const prewarmRpcBefore = { ...rpcCounts };
  const autoAdapter = createCodexAdapter({
    remoteDir: path.join(tmpDir, 'remote-auto'), codexHome, config: { mode: 'cdp', cdpPort: mockCdp.port, autoStart: true, autoReconnect: false },
  });
  t.after(() => autoAdapter.close()); await autoAdapter.ensureStarted();
  await pollUntil(() => rpcCounts.projectList > prewarmRpcBefore.projectList && rpcCounts.threadList > prewarmRpcBefore.threadList);
  await pollUntil(() => autoAdapter.getStatus().lastProbeAtMs > 0);
});

test('codex.project.state RBAC, param validation, appServerId->legacyProjectId mapping, codex_projects delta & tap setSidebarProjectState', async (t) => {
  const tmpDir = makeTmpDir(t, 'codex-proj-state-'), codexHome = path.join(tmpDir, 'codex-home'); seedCodexHomeSqlite(codexHome);
  const activeRoot = path.join(codexHome, 'proj-alpha');
  fs.writeFileSync(path.join(codexHome, '.codex-global-state.json'), JSON.stringify({
    'active-workspace-roots': [activeRoot], 'electron-owner-value:active-workspace-roots:acct-1': [activeRoot],
    'app-server-project-id-by-legacy-project-id-by-host': { local: { 'leg-1': 'proj-1' } },
    'electron-owner-atoms:acct-1': { 'sidebar-project-expanded-v1-codex:leg-1': true },
  }), 'utf8');
  const mockCdp = await createMockCdpServer({ onRpc: (req) => (req.method === 'project/list'
      ? { result: { data: [{ id: 'proj-1', name: 'Alpha Repo', position: 0 }, { id: 'proj-2', name: 'Beta Repo', position: 1 }] } }
      : { result: {} }),
  });
  t.after(() => mockCdp.close());
  const { adapter, deltas } = await startDesktop(t, tmpDir, codexHome, mockCdp);
  vm.runInContext(`(() => {
    const clicks = { row1: 0, more1: 0, less1: 0 };
    ${sidebarDom}
    const g1 = append(sidebar, mkNode());
    const r1 = append(g1, mkNode({ 'data-app-action-sidebar-project-row': '', 'data-app-action-sidebar-project-id': 'leg-1', 'data-app-action-sidebar-project-label': 'Alpha Repo', 'data-app-action-sidebar-project-collapsed': 'false' }));
    const t1 = append(g1, mkNode({ 'data-app-action-sidebar-thread-id': 'local:t1' }));
    const bMore = append(g1, mkNode({}, '展开显示', 24, true)); bMore.tagName = 'BUTTON';
    const bLess = append(g1, mkNode({}, '收起', 24, false)); bLess.tagName = 'BUTTON';
    const syncVis = () => {
      const col = r1.attrs['data-app-action-sidebar-project-collapsed'] === 'true';
      t1._vis = !col;
      bMore._vis = !col && !window.__expandedMore1;
      bLess._vis = !col && Boolean(window.__expandedMore1);
    };
    window.__expandedMore1 = false;
    r1.click = () => { clicks.row1 += 1; r1.attrs['data-app-action-sidebar-project-collapsed'] = r1.attrs['data-app-action-sidebar-project-collapsed'] === 'true' ? 'false' : 'true'; syncVis(); };
    bMore.click = () => { clicks.more1 += 1; window.__expandedMore1 = true; syncVis(); };
    bLess.click = () => { clicks.less1 += 1; window.__expandedMore1 = false; syncVis(); };
    window.__projStateTest = { clicks, r1 };
    const origQsa = document.querySelectorAll, origQs = document.querySelector;
    document.querySelector = (s) => (s.includes('sidebar-scroll') ? sidebar : origQs(s));
    document.querySelectorAll = (s) => (s.includes('project-row') ? sidebar.querySelectorAll(s) : origQsa(s));
  })()`, mockCdp.mainVm.ctx);
  const tapCollapse = vm.runInContext(`window.__agyCodexTap.setSidebarProjectState({ projectId: 'proj-1', legacyProjectId: 'leg-1', collapsed: true })`, mockCdp.mainVm.ctx);
  assert.deepEqual([tapCollapse.ok, tapCollapse.matched, tapCollapse.domProjectId, tapCollapse.clickedCollapse], [true, true, 'leg-1', true]);
  assert.deepEqual([tapCollapse.usedAtomFallback, tapCollapse.sidebarProjects[0].collapsed], [false, true]);
  assert.equal(mockCdp.mainVm.viewMessages.some((m) => m.type === 'persisted-atom-update' && m.key.startsWith('sidebar-project-expanded-v1-codex:')), false);
  const tapCollapseAgain = vm.runInContext(`window.__agyCodexTap.setSidebarProjectState({ projectId: 'proj-1', legacyProjectId: 'leg-1', collapsed: true })`, mockCdp.mainVm.ctx);
  assert.deepEqual([tapCollapseAgain.clickedCollapse, vm.runInContext('window.__projStateTest.clicks.row1', mockCdp.mainVm.ctx)], [false, 1]);
  const tapExpandMore = vm.runInContext(`window.__agyCodexTap.setSidebarProjectState({ label: 'alpha repo', collapsed: false, expandedMore: true })`, mockCdp.mainVm.ctx);
  assert.deepEqual([tapExpandMore.matched, tapExpandMore.clickedCollapse, tapExpandMore.clickedMore], [true, true, true]);
  assert.equal(tapExpandMore.sidebarProjects[0].hasShowLess, true);
  const tapShowLess = vm.runInContext(`window.__agyCodexTap.setSidebarProjectState({ projectId: 'proj-1', legacyProjectId: 'leg-1', expandedMore: false })`, mockCdp.mainVm.ctx);
  assert.deepEqual([tapShowLess.clickedMore, tapShowLess.sidebarProjects[0].hasShowMore], [true, true]);
  const tapAbsent = vm.runInContext(`window.__agyCodexTap.setSidebarProjectState({ projectId: 'proj-2', legacyProjectId: 'leg-missing', collapsed: true })`, mockCdp.mainVm.ctx);
  assert.deepEqual([tapAbsent.matched, tapAbsent.usedAtomFallback], [false, true]);
  assert.ok(mockCdp.mainVm.viewMessages.some((m) => m.type === 'persisted-atom-update' && m.key === 'sidebar-project-expanded-v1-codex:leg-missing' && m.value === false));
  const handler = createCodexRpcHandler({ codexAdapter: adapter }); t.after(() => handler.close());
  assert.deepEqual([isCodexMethod('codex.project.state'), CODEX_WRITE_METHODS.has('codex.project.state')], [true, true]);
  const obsRes = await handler.handle('codex.project.state', { projectId: 'proj-1', collapsed: true }, { device: { deviceId: 'd1', role: 'observe' } });
  assert.deepEqual([obsRes.ok, obsRes.error], [false, 'forbidden_role_observe']);
  assert.equal((await handler.handle('codex.project.state', { collapsed: true }, { device: { deviceId: 'd2', role: 'steer' } })).error, 'project_id_or_label_required');
  assert.equal((await handler.handle('codex.project.state', { projectId: 'proj-1' }, { device: { deviceId: 'd2', role: 'steer' } })).error, 'invalid_project_state_patch');
  assert.equal((await handler.handle('codex.project.state', { projectId: 'proj-1', collapsed: 'yes' }, { device: { deviceId: 'd2', role: 'steer' } })).error, 'invalid_collapsed');
  assert.equal((await handler.handle('codex.project.state', { projectId: 'proj-1', expandedMore: 1 }, { device: { deviceId: 'd2', role: 'steer' } })).error, 'invalid_expanded_more');
  assert.equal((await handler.handle('codex.project.state', { projectId: 'bad id!', collapsed: true }, { device: { deviceId: 'd2', role: 'steer' } })).error, 'invalid_project_id');
  const origSetSidebar = adapter._cdp.setSidebarProjectState, spyCalls = [];
  adapter._cdp.setSidebarProjectState = async (payload) => { spyCalls.push(payload); return origSetSidebar(payload); };
  deltas.length = 0;
  const steerRes = await handler.handle('codex.project.state', { projectId: 'proj-1', collapsed: true }, { device: { deviceId: 'd2', role: 'steer' } });
  assert.deepEqual([steerRes.ok, steerRes.result.matched, steerRes.result.collapsed, spyCalls.length], [true, true, true, 1]);
  assert.deepEqual([spyCalls[0].projectId, spyCalls[0].legacyProjectId, spyCalls[0].label, spyCalls[0].collapsed], ['proj-1', 'leg-1', 'Alpha Repo', true]);
  const projDelta = deltas.find((d) => d.kind === 'codex_projects'); assert.ok(projDelta, 'expected codex_projects delta');
  assert.equal(projDelta.data.projects.find((p) => p.id === 'proj-1')?.collapsed, true);
  assert.equal(steerRes.result.projects.find((p) => p.id === 'proj-1')?.collapsed, true);
});

test('setProjectSidebarState polls inspectDesktopUi for async visibleCount updates (5 -> 15 -> end hasShowMore:false) and collapse resets to 5', async (t) => {
  const tmpDir = makeTmpDir(t, 'codex-staged-exp-'), codexHome = path.join(tmpDir, 'codex-home'); seedCodexHomeSqlite(codexHome);
  const activeRoot = path.join(codexHome, 'proj-alpha');
  fs.writeFileSync(path.join(codexHome, '.codex-global-state.json'), JSON.stringify({
    'active-workspace-roots': [activeRoot], 'electron-owner-value:active-workspace-roots:acct-1': [activeRoot],
    'app-server-project-id-by-legacy-project-id-by-host': { local: { 'leg-1': 'proj-1' } },
  }), 'utf8');
  const mockCdp = await createMockCdpServer({
    onRpc: (req) => (req.method === 'project/list' ? { result: { data: [{ id: 'proj-1', name: 'Alpha Repo', position: 0 }] } } : { result: {} }),
  });
  t.after(() => mockCdp.close());
  vm.runInContext(`(() => {
    ${sidebarDom}
    const g1 = append(sidebar, mkNode());
    const r1 = append(g1, mkNode({ 'data-app-action-sidebar-project-row': '', 'data-app-action-sidebar-project-id': 'leg-1', 'data-app-action-sidebar-project-label': 'Alpha Repo', 'data-app-action-sidebar-project-collapsed': 'false' }));
    const threads = [];
    for (let i = 0; i < 20; i += 1) threads.push(append(g1, mkNode({ 'data-app-action-sidebar-thread-id': 'local:t-' + i }, '', 24, i < 5)));
    const bMore = append(g1, mkNode({}, '展开显示', 24, true)); bMore.tagName = 'BUTTON';
    let shown = 5;
    const syncDom = () => {
      const col = r1.attrs['data-app-action-sidebar-project-collapsed'] === 'true';
      for (let i = 0; i < threads.length; i += 1) threads[i]._vis = !col && i < shown;
      bMore._vis = !col && shown < threads.length;
    };
    r1.click = () => {
      const nextCol = r1.attrs['data-app-action-sidebar-project-collapsed'] !== 'true';
      r1.attrs['data-app-action-sidebar-project-collapsed'] = nextCol ? 'true' : 'false';
      if (nextCol) shown = 5;
      syncDom();
    };
    bMore.click = () => {
      setTimeout(() => { shown = Math.min(threads.length, shown + 10); syncDom(); }, 110);
    };
    const origQsa = document.querySelectorAll, origQs = document.querySelector;
    document.querySelector = (s) => (s.includes('sidebar-scroll') ? sidebar : origQs(s));
    document.querySelectorAll = (s) => (s.includes('project-row') ? sidebar.querySelectorAll(s) : origQsa(s));
  })()`, mockCdp.mainVm.ctx);
  const { adapter, deltas } = await startDesktop(t, tmpDir, codexHome, mockCdp);
  const initProjs = (await adapter.listProjects()).projects, pInit = initProjs.find((p) => p.id === 'proj-1');
  assert.deepEqual([pInit.visibleLimit, pInit.hasShowMore, pInit.hasShowLess, pInit.expandedMore], [5, true, false, false]);
  const handler = createCodexRpcHandler({ codexAdapter: adapter }); t.after(() => handler.close()); deltas.length = 0;
  const r1 = await handler.handle('codex.project.state', { projectId: 'proj-1', expandedMore: true }, { device: { deviceId: 'd2', role: 'steer' } });
  assert.equal(r1.ok, true);
  const pStep1 = r1.result.projects.find((p) => p.id === 'proj-1');
  assert.deepEqual([pStep1.visibleLimit, pStep1.hasShowMore, pStep1.expandedMore], [15, true, false]);
  assert.equal(deltas.find((d) => d.kind === 'codex_projects')?.data?.projects?.find((p) => p.id === 'proj-1')?.visibleLimit, 15);
  deltas.length = 0;
  const r2 = await handler.handle('codex.project.state', { projectId: 'proj-1', expandedMore: true }, { device: { deviceId: 'd2', role: 'steer' } });
  assert.equal(r2.ok, true);
  const pStep2 = r2.result.projects.find((p) => p.id === 'proj-1');
  assert.deepEqual([pStep2.visibleLimit, pStep2.hasShowMore, pStep2.hasShowLess, pStep2.expandedMore], [undefined, false, false, true]);
  const d2 = deltas.find((d) => d.kind === 'codex_projects')?.data?.projects?.find((p) => p.id === 'proj-1');
  assert.deepEqual([d2.hasShowMore, d2.visibleLimit], [false, undefined]);
  const rCol = await handler.handle('codex.project.state', { projectId: 'proj-1', collapsed: true }, { device: { deviceId: 'd2', role: 'steer' } });
  const pCol = rCol.result.projects.find((p) => p.id === 'proj-1');
  assert.deepEqual([pCol.collapsed, pCol.hasShowMore, pCol.visibleLimit], [true, false, undefined]);
  const rExp = await handler.handle('codex.project.state', { projectId: 'proj-1', collapsed: false }, { device: { deviceId: 'd2', role: 'steer' } });
  const pExp = rExp.result.projects.find((p) => p.id === 'proj-1'); assert.deepEqual([pExp.collapsed, pExp.visibleLimit, pExp.hasShowMore], [false, 5, true]);
});
