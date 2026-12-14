import { setTimeout as delay } from 'node:timers/promises';
import { makeTmpDir, createMockHttpServer } from '../helpers/index.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import vm from 'node:vm';
import { createAuditLogger } from '../../remote/gateway/audit.mjs';
import { createCodexAdapter } from '../../remote/gateway/codex-adapter.mjs';
import { filterCodexWatcherFrame } from '../../remote/gateway/codex-thread-visibility.mjs';
import { discoverCodexCdpPort } from '../../remote/gateway/codex-cdp-client.mjs';
import { createCodexDiskFallback } from '../../remote/gateway/codex-disk-fallback.mjs';
import { normalizePathKey, normalizeTurnItemsToSteps, stripWinExtendedPrefix } from '../../remote/gateway/codex-normalizer.mjs';
import { createCodexRpcHandler, isCodexMethod } from '../../remote/gateway/codex-rpc-handler.mjs';
import { CODEX_TAP_VERSION, buildCodexTapScript } from '../../remote/gateway/codex-tap-script.mjs';
import { createGatewayServer } from '../../remote/gateway/server.mjs';
import { createTargetVm, seedCodexHomeSqlite, createMockCdpServer, pollUntil, REPO_ROOT } from '../helpers/codex-gateway-fixtures.mjs';

async function startAdapter(t, tmpDir, codexHome, cdp, { wait = false, config = {}, audit, dir = 'r' } = {}) {
  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, dir), codexHome, audit,
    config: { cdpPort: cdp.port, autoReconnect: false, ...config } });
  t.after(async () => { await adapter.close(); await cdp.close(); });
  const deltas = [];
  adapter.onDelta(delta => deltas.push(delta));
  await adapter.ensureStarted();
  if (wait) await pollUntil(() => adapter.getStatus().lastProbeAtMs > 0);
  return { adapter, deltas };
}

test('Codex tap awaits appServices, accepts direct and window responses and never retries rejected writes', async (t) => {
  const target = createTargetVm(), calls = [], abandoned = [];
  const appServer = { async request({ hostId, request }) {
      assert.equal(hostId, 'local');
      calls.push(request.method);
      const message = { id: request.id, result: { data: [request.method] } };
      if (request.method === 'thread/list') return { type: 'mcp-response', message };
      if (request.method === 'project/list') target.dispatchWindowMessage({ type: 'mcp-response', message });
      if (request.method === 'turn/start') throw new Error('dispatch rejected');
    }, abandon(hostId, id) { abandoned.push({ hostId, id }); }, async respond(reply) { calls.push(reply.response.id); },
  };
  target.ctx.__webpack_require__ = Object.assign(() => ({}), { c: { services: { exports: { appServices: { appServer } } } } });
  vm.runInContext(buildCodexTapScript(), target.ctx);
  const tap = target.ctx.__agyCodexTap; t.after(() => tap.dispose()); assert.deepEqual((await tap.rpc('thread/list')).data, ['thread/list']);
  assert.deepEqual((await tap.rpc('project/list')).data, ['project/list']);
  await assert.rejects(tap.rpc('turn/start', {}, 500), /dispatch rejected/); await assert.rejects(tap.rpc('thread/read', {}, 20), /codex_request_timeout/);
  assert.deepEqual([abandoned.length, abandoned[0].hostId], [1, 'local']); assert.match(abandoned[0].id, /^agy-cdp-/);
  await tap.respondServerRequest({ id: 42, result: { decision: 'accept' } });
  assert.deepEqual([calls, target.viewMessages.length], [['thread/list', 'project/list', 'turn/start', 'thread/read', 42], 0]);
});

test('Win32 CDP port discovery prefers non-type main process and enforces loopback security', async () => {
  const procRows = [
    { ProcessId: 101, ExecutablePath: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.0\\app\\ChatGPT.exe', CommandLine: '"ChatGPT.exe" --type=renderer --remote-debugging-port=39991' },
    { ProcessId: 88, ExecutablePath: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.0\\app\\ChatGPT.exe', CommandLine: '"ChatGPT.exe" --remote-debugging-port=39252' },
    { ProcessId: 50, ExecutablePath: 'C:\\Other\\ChatGPT.exe', CommandLine: '"ChatGPT.exe" --remote-debugging-port=40001' },
  ];
  const discovered = await discoverCodexCdpPort({ platform: 'win32', env: {}, execFileImpl: (_bin, _args, _opts, cb) => cb(null, JSON.stringify(procRows)) });
  assert.deepEqual([discovered.port, discovered.pid, discovered.source], [39252, 88, 'process']);
  const singleObj = await discoverCodexCdpPort({ platform: 'win32', env: {}, execFileImpl: (_bin, _args, _opts, cb) => cb(null, JSON.stringify(procRows[1])) });
  assert.equal(singleObj.port, 39252); assert.equal((await discoverCodexCdpPort({ cdpPort: 45123, env: {} })).port, 45123);
  assert.equal((await discoverCodexCdpPort({ cdpUrl: 'http://127.0.0.1:46001', env: {} })).port, 46001);
  assert.equal((await discoverCodexCdpPort({ env: { AGY_CODEX_CDP_PORT: '47002' }, platform: 'linux' })).port, 47002);
  await assert.rejects(() => discoverCodexCdpPort({ cdpHost: '203.0.113.50' }), (err) => err.code === 'refusing_non_loopback_cdp');
});

test('Multi-target CDP probe selects main window, installs non-enumerable tap, and supports read/write RPCs', async (t) => {
  const tmpDir = makeTmpDir(t, 'codex-cdp-main-'), codexHome = path.join(tmpDir, 'codex-home'), projRoot = path.join(tmpDir, 'repo-main');
  fs.mkdirSync(path.join(projRoot, '.git', 'info'), { recursive: true }); seedCodexHomeSqlite(codexHome);
  let createdThreadId = 'th-created-1';
  const mockCdp = await createMockCdpServer({ multiTarget: true,
    onRpc: (req) => {
      if (req.method === 'project/list') return { result: { data: [{ id: 'proj-1', name: 'Alpha Repo', roots: [{ path: projRoot }], position: 0 }] } };
      if (req.method === 'model/list') return { result: { data: [{ id: 'gpt-5.3-codex', model: 'gpt-5.3-codex', displayName: 'GPT-5.3 Codex', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }] } };
      if (req.method === 'collaborationMode/list') return { result: { data: [{ mode: 'plan', model: 'gpt-5.3-codex', settings: { model: 'gpt-5.3-codex', reasoningEffort: 'high' } }] } };
      if (req.method === 'account/read') return { result: { account: { email: 'user@example.invalid', planType: 'pro' } } };
      if (req.method === 'thread/list') {
        return { result: { data: [{ id: 'th-1', title: 'Alpha Thread', cwd: projRoot, model: 'gpt-5.3-codex', status: { type: 'idle' }, projectId: 'proj-1' }], nextCursor: null, readStates: { 'th-1': { firstUnread: false } } } };
      }
      if (req.method === 'thread/read') {
        return { result: { thread: { id: req.params.threadId, title: 'Alpha Thread', cwd: projRoot, model: 'gpt-5.3-codex', status: { type: 'idle' }, turns: [] }, readState: { firstUnread: false, revision: 'rev-1' } } };
      }
      if (req.method === 'thread/turns/list') return { result: { data: [{ id: 't-1', status: 'completed', items: [{ id: 'i-1', type: 'agentMessage', text: 'ready' }] }], nextCursor: null } };
      if (req.method === 'thread/queue/list') return { result: { data: [] } };
      if (req.method === 'thread/start') {
        assert.equal(req.params.sandbox, 'workspace-write');
        return { result: { thread: { id: createdThreadId, cwd: projRoot, projectId: 'proj-1', model: 'gpt-5.3-codex', status: { type: 'idle' } } } };
      }
      if (req.method === 'turn/start') return { result: { turn: { id: 'turn-start-1', status: 'inProgress', items: [] } } };
      if (req.method === 'project/create') return { result: { project: { id: 'proj-new', name: req.params.name, roots: req.params.roots, position: 1 } } };
      if (req.method === 'slow/method') return { hang: true };
      return { result: {} };
    } });
  t.after(() => mockCdp.close());
  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'remote'), codexHome,
    config: { mode: 'cdp', cdpPort: mockCdp.port, defaultSandboxPolicy: 'workspace-write', autoReconnect: false },
  });
  t.after(() => adapter.close());
  const status = await adapter.ensureStarted(); assert.deepEqual([status.state, status.hostAttached, status.source], ['ready', true, 'cdp']);
  assert.equal(status.cdpPort, mockCdp.port);
  assert.deepEqual([status.activeDesktopThreadId, vm.runInContext('Object.keys(window).includes("__agyCodexTap")', mockCdp.mainVm.ctx)], ['th-1', false]);
  assert.equal(vm.runInContext('window.__agyCodexTap.version', mockCdp.mainVm.ctx), CODEX_TAP_VERSION);
  const reeval = vm.runInContext(buildCodexTapScript(), mockCdp.mainVm.ctx); assert.equal(reeval.hasBridge, true);
  const threadsRes = await adapter.listThreads({ projectId: 'proj-1' });
  assert.deepEqual([threadsRes.source, threadsRes.threads[0].isDesktopActive, threadsRes.threads[0].pinned], ['cdp', true, true]);
  const created = await adapter.createThread({ projectId: 'proj-1', text: 'hello' }); assert.equal(created.ok, true);
  assert.equal(created.thread.id, createdThreadId);
  assert.ok(mockCdp.mainVm.viewMessages.some((m) => m.type === 'open-in-main-window' && m.threadId === createdThreadId && m.path === `/local/${createdThreadId}`));
  await assert.rejects(() => adapter._cdp.rpc('slow/method', {}, { timeoutMs: 40 }), (e) => e.code === 'codex_request_timeout');
  assert.ok(mockCdp.mainVm.viewMessages.some((m) => m.type === 'mcp-request-abandon' && typeof m.requestId === 'string'));
  const prep = await adapter.prepareUploadPath({ threadId: 'th-1', fileName: 'notes.txt', mimeType: 'text/plain', sizeBytes: 128 });
  assert.ok(prep.destPath.includes('.agy-codex-uploads'));
  assert.match(fs.readFileSync(path.join(projRoot, '.git', 'info', 'exclude'), 'utf8'), /\.agy-codex-uploads\//);
});

test('Unsent draft guard blocks conflicting thread send unless forceIgnoreDesktopDraft=true; strict steer semantics', async (t) => {
  const tmpDir = makeTmpDir(t, 'codex-draft-'), codexHome = path.join(tmpDir, 'codex-home'); seedCodexHomeSqlite(codexHome); let failSteerAsCompleted = false;
  const mockCdp = await createMockCdpServer({ onRpc: (req) => {
      if (req.method === 'thread/read') return { result: { thread: { id: req.params.threadId, cwd: tmpDir, status: { type: 'idle' } } } };
      if (req.method === 'turn/start') return { result: { turn: { id: 'turn-started-9', status: 'inProgress' } } };
      if (req.method === 'turn/steer') {
        if (failSteerAsCompleted) throw new Error('Turn already completed');
        return { result: { turnId: req.params.expectedTurnId } };
      }
      return { result: {} };
    } });
  const { adapter } = await startAdapter(t, tmpDir, codexHome, mockCdp);
  mockCdp.mainVm.state.visibleResponseThreadId = 'th-1';
  mockCdp.mainVm.state.draftText = 'unsubmitted desktop prompt text';
  const uiInfo = await adapter._cdp.inspectDesktopUi(); assert.deepEqual([uiInfo.composer.hasUnsentDraft, uiInfo.activeRequestCards.length], [true, 0]);
  await assert.rejects(() => adapter.sendMessage({ threadId: 'th-1', text: 'mobile msg' }),
    (err) => err.code === 'desktop_has_unsent_draft' && err.detail === 'unsubmitted desktop prompt text');
  assert.equal(mockCdp.rpcCalls.some((c) => c.method === 'turn/start'), false);
  const diffRes = await adapter.sendMessage({ threadId: 'th-2', text: 'other thread' }); assert.deepEqual([diffRes.ok, diffRes.mode], [true, 'turn_started']);
  const forced = await adapter.sendMessage({ threadId: 'th-1', text: 'override draft', forceIgnoreDesktopDraft: true });
  assert.deepEqual([forced.ok, forced.mode], [true, 'turn_started']);
  mockCdp.mainVm.state.requestCards = [{ summary: 'Approve shell run?', hasOptions: true, hasFreeText: false }];
  assert.equal((await adapter._cdp.inspectDesktopUi()).activeRequestCards[0].hasOptions, true);
  mockCdp.pushNotification('turn/completed', { threadId: 'th-1', turn: { id: 'turn-started-9', status: 'completed' } });
  await pollUntil(() => adapter.watchThread('th-1').then((w) => w.activeTurnId === null).catch(() => false)); mockCdp.mainVm.state.draftText = '';
  const startCountBefore = mockCdp.rpcCalls.filter((c) => c.method === 'turn/start').length;
  await assert.rejects(() => adapter.sendMessage({ threadId: 'th-1', text: 'steer when idle', sendMode: 'steer' }), (e) => e.code === 'turn_already_ended');
  mockCdp.pushNotification('turn/started', { threadId: 'th-1', turn: { id: 'turn-live-1', status: 'inProgress' } });
  await pollUntil(() => adapter.watchThread('th-1').then((w) => w.activeTurnId === 'turn-live-1').catch(() => false)); failSteerAsCompleted = true;
  await assert.rejects(() => adapter.sendMessage({ threadId: 'th-1', text: 'late steer', sendMode: 'steer' }), (e) => e.code === 'turn_already_ended');
  assert.equal(mockCdp.rpcCalls.filter((c) => c.method === 'turn/start').length, startCountBefore);
});

test('Stream 30ms batching, item completion dedupe, busy queue auto-start, and interrupted skip', async (t) => {
  const tmpDir = makeTmpDir(t, 'codex-stream-'), codexHome = path.join(tmpDir, 'codex-home'); seedCodexHomeSqlite(codexHome); const queueItems = [];
  let idleOnServer = false;
  const mockCdp = await createMockCdpServer({ onRpc: (req) => {
      if (req.method === 'thread/read') return { result: { thread: { id: req.params.threadId, cwd: tmpDir, status: { type: idleOnServer ? 'idle' : 'active' } } } };
      if (req.method === 'thread/queue/add') {
        const sub = { id: `q-${queueItems.length + 1}`, previewText: req.params.input?.[0]?.text || '' }; queueItems.push(sub);
        return { result: { queuedSubmission: sub } };
      }
      if (req.method === 'thread/queue/list') return { result: { data: [...queueItems] } };
      if (req.method === 'thread/queue/start') {
        const idx = queueItems.findIndex((q) => q.id === req.params.queuedSubmissionId);
        if (idx >= 0) queueItems.splice(idx, 1);
        return { result: { started: true } };
      }
      if (req.method === 'turn/interrupt') { idleOnServer = true; return { result: {} }; }
      return { result: {} };
    } });
  const { adapter, deltas } = await startAdapter(t, tmpDir, codexHome, mockCdp, {
    wait: true, config: { streamBatchDelayMs: 25, autoStartQueueDelayMs: 40 },
  });
  mockCdp.pushNotification('turn/started', { threadId: 'th-1', turn: { id: 't-1', status: 'inProgress' } });
  mockCdp.pushNotification('item/agentMessage/delta', { threadId: 'th-1', turnId: 't-1', itemId: 'itm-1', delta: 'Hello ' });
  mockCdp.pushNotification('item/agentMessage/delta', { threadId: 'th-1', turnId: 't-1', itemId: 'itm-1', delta: 'CDP!' });
  await pollUntil(() => deltas.some((d) => d.kind === 'codex_stream')); const streamDeltas = deltas.filter((d) => d.kind === 'codex_stream');
  assert.deepEqual([streamDeltas.length, streamDeltas[0].data.delta], [1, 'Hello CDP!']);
  deltas.length = 0; mockCdp.pushNotification('item/reasoning/summaryPartAdded', { threadId: 'th-1', turnId: 't-1', itemId: 'rs-part', summaryIndex: 0 });
  mockCdp.pushNotification('item/reasoning/summaryTextDelta', { threadId: 'th-1', turnId: 't-1', itemId: 'rs-part', summaryIndex: 0, delta: 'Part A' });
  await pollUntil(() => deltas.some((d) => d.kind === 'codex_stream' && d.data?.itemId === 'rs-part'));
  mockCdp.pushNotification('item/reasoning/summaryPartAdded', { threadId: 'th-1', turnId: 't-1', itemId: 'rs-part', summaryIndex: 1 });
  mockCdp.pushNotification('item/reasoning/summaryTextDelta', { threadId: 'th-1', turnId: 't-1', itemId: 'rs-part', summaryIndex: 1, delta: 'Part B' });
  await pollUntil(() => deltas.filter((d) => d.kind === 'codex_stream' && d.data?.itemId === 'rs-part').map((d) => d.data.delta).join('').includes('Part B'));
  const combinedReasoning = deltas.filter((d) => d.kind === 'codex_stream' && d.data?.itemId === 'rs-part').map((d) => d.data.delta).join('');
  assert.equal(combinedReasoning, 'Part A\nPart B');
  mockCdp.pushNotification('item/completed', { threadId: 'th-1', turnId: 't-1', item: { id: 'itm-1', type: 'agentMessage', text: 'Hello CDP!' } });
  mockCdp.pushNotification('item/completed', { threadId: 'th-1', turnId: 't-1', item: { id: 'itm-1', type: 'agentMessage', text: 'Hello CDP!' } });
  await pollUntil(() => deltas.filter((d) => d.kind === 'codex_item').length >= 2); const completedItems = deltas.filter((d) => d.kind === 'codex_item');
  assert.equal(completedItems[0].data.stepCount, completedItems[1].data.stepCount);
  const qRes = await adapter.sendMessage({ threadId: 'th-1', text: 'queued followup', sendMode: 'queue' }); assert.equal(qRes.mode, 'queued');
  idleOnServer = true; mockCdp.pushNotification('turn/completed', { threadId: 'th-1', turn: { id: 't-1', status: 'completed' } });
  await pollUntil(() => mockCdp.rpcCalls.some((c) => c.method === 'thread/queue/start')); idleOnServer = false;
  await adapter.sendMessage({ threadId: 'th-1', text: 'stay queued', sendMode: 'queue' });
  mockCdp.pushNotification('turn/started', { threadId: 'th-1', turn: { id: 't-2', status: 'inProgress' } });
  await pollUntil(() => adapter.watchThread('th-1').then((w) => w.activeTurnId === 't-2').catch(() => false));
  const startsBefore = mockCdp.rpcCalls.filter((c) => c.method === 'thread/queue/start').length; await adapter.interruptTurn({ threadId: 'th-1' });
  mockCdp.pushNotification('turn/completed', { threadId: 'th-1', turn: { id: 't-2', status: 'interrupted' } }); await delay(90);
  assert.equal(mockCdp.rpcCalls.filter((c) => c.method === 'thread/queue/start').length, startsBefore);
});

test('Codex queueSteer targets only the running turn and removes the submission only after acceptance', async (t) => {
  const tmpDir = makeTmpDir(t, 'codex-qsteer-'), codexHome = path.join(tmpDir, 'codex-home'); seedCodexHomeSqlite(codexHome);
  const image = { type: 'localImage', path: 'a.png' }, queue = [{ id: 'qs-1', input: [{ type: 'text', text: '原文' }, image] }]; let rejectSteer = true;
  const mock = await createMockCdpServer({ onRpc: ({ method, params }) => {
      if (method === 'thread/read') return { result: { thread: { id: params.threadId, cwd: tmpDir, status: { type: 'active' } } } };
      if (method === 'thread/queue/list') return { result: { data: [...queue] } };
      if (method === 'turn/steer') return rejectSteer
        ? { error: { code: -32000, message: 'steer rejected' } }
        : { result: { turnId: params.expectedTurnId } };
      if (method === 'thread/queue/delete') {
        if (params.queuedSubmissionId === 'qs-2') return { error: { code: -32000, message: 'delete rejected' } };
        queue.splice(0, 1); return { result: { deleted: true } };
      }
      return { result: {} };
    } });
  const { adapter } = await startAdapter(t, tmpDir, codexHome, mock, { wait: true });
  mock.pushNotification('turn/started', { threadId: 'th-1', turn: { id: 't-live', status: 'inProgress' } });
  await pollUntil(() => adapter.watchThread('th-1').then((w) => w.activeTurnId === 't-live')); const handler = createCodexRpcHandler({ codexAdapter: adapter });
  t.after(() => handler.close());
  const steer = (extra = {}, role = 'steer') => handler.handle('codex.thread.queue.steer',
    { threadId: 'th-1', queuedSubmissionId: 'qs-1', expectedTurnId: 't-live', ...extra }, { device: { role } });
  assert.equal((await steer({}, 'observe')).error, 'forbidden_role_observe');
  assert.equal((await steer({ expectedTurnId: 't-old' })).error, 'turn_already_ended'); assert.equal((await steer()).ok, false); assert.equal(queue.length, 1);
  rejectSteer = false;
  const res = await steer({ text: '新内容' }); assert.deepEqual([res.result?.mode, res.result.items], ['steered', []]);
  assert.equal((await steer()).error, 'queued_message_not_found');
  const ops = mock.rpcCalls.filter((c) => ['turn/start', 'turn/steer', 'thread/queue/delete', 'thread/queue/start'].includes(c.method));
  assert.deepEqual(ops.map((c) => c.method), ['turn/steer', 'turn/steer', 'thread/queue/delete']);
  assert.deepEqual(JSON.parse(JSON.stringify(ops[0].params.input)), [{ type: 'text', text: '原文' }, image]);
  assert.deepEqual([JSON.parse(JSON.stringify(ops[1].params.input)), ops[1].params.expectedTurnId], [[{ type: 'text', text: '新内容' }, image], 't-live']);
  queue.push({ id: 'qs-2', input: [image] });
  const cleanup = await steer({ queuedSubmissionId: 'qs-2' }); assert.deepEqual([cleanup.result?.mode, cleanup.result.cleanupPending], ['steered', true]);
  assert.equal((await steer({ queuedSubmissionId: 'qs-2' })).ok, false); assert.equal(mock.rpcCalls.filter((c) => c.method === 'turn/steer').length, 3);
});

test('Codex queue attachments survive edits, failed merges, image-only sends and incomplete cleanup', async (t) => {
  const tmpDir = makeTmpDir(t, 'codex-queue-media-'), codexHome = path.join(tmpDir, 'codex-home'); seedCodexHomeSqlite(codexHome);
  const file = '[已上传附件]\n- a.log: C:\\work\\a.log', image = { type: 'localImage', path: 'a.png' };
  const queue = [
    { id: 'q1', preview: 'truncated', input: [{ type: 'text', text: '原文\n\n' + file }, image] },
    { id: 'q2', input: [{ type: 'localImage', path: 'b.png' }] },
  ];
  const originalIds = ['q1', 'q2']; let rejected = true;
  const mock = await createMockCdpServer({ onRpc: ({ method, params }) => {
      if (method === 'thread/read') return { result: { thread: { id: params.threadId, cwd: tmpDir, status: { type: 'idle' } } } };
      if (method === 'thread/queue/list') return { result: { data: queue } };
      if (method === 'thread/queue/update') queue.find((q) => q.id === params.queuedSubmissionId).input = params.input;
      if (method === 'turn/start') return rejected ? { error: { code: -32000, message: 'disconnected' } }
        : { result: { turn: { id: 't-ok', status: 'inProgress' } } };
      if (method === 'thread/queue/delete') {
        if (params.queuedSubmissionId === 'q2') return { error: { code: -32000, message: 'cannot delete' } };
        queue.splice(0, 1);
      }
      return { result: {} };
    } });
  const { adapter } = await startAdapter(t, tmpDir, codexHome, mock, { wait: true });
  const handler = createCodexRpcHandler({ codexAdapter: adapter }); t.after(() => handler.close());
  const update = (extra) => handler.handle('codex.thread.queue.update',
    { threadId: 'th-1', queuedSubmissionId: 'q1', text: '改后', ...extra }, { device: { role: 'steer', deviceId: 'dev-1' } });
  assert.equal((await update({})).ok, true); assert.equal(queue[0].input[0].text, '改后\n\n' + file); assert.equal(queue[0].input[1].path, 'a.png');
  assert.equal((await update({ imageEdit: { count: 1, remove: [1], add: [] } })).ok, false);
  const add = [{ name: 'new.png', mimeType: 'image/png', dataBase64: 'AQID' }];
  assert.equal((await update({ imageEdit: { count: 1, remove: [0], add } })).ok, true);
  const uploaded = queue[0].input[1].path; assert.match(uploaded, /new\.png$/); assert.deepEqual([...fs.readFileSync(uploaded)], [1, 2, 3]);
  const merge = (ids) => adapter.queueMergeSend({ threadId: 'th-1', queuedSubmissionIds: ids, textOverrides: { q1: '说明' } });
  await assert.rejects(merge(['q1', 'missing'])); await assert.rejects(merge(originalIds)); assert.deepEqual(queue.map((q) => q.id), originalIds);
  assert.equal(mock.rpcCalls.some((c) => c.method === 'thread/queue/delete'), false);
  rejected = false;
  const res = await merge(['q2', 'q1']); assert.equal(res.cleanupPending, true);
  assert.equal(res.text, '【任务 1】\n说明\n\n' + file + '\n关联图片：图片1\n\n【任务 2】\n关联图片：图片2');
  const sent = mock.rpcCalls.filter((c) => c.method === 'turn/start').at(-1).params.input;
  assert.deepEqual(Array.from(sent.slice(1), (p) => p.path), [uploaded, 'b.png']); assert.deepEqual(queue.map((q) => q.id), ['q2']);
  await assert.rejects(adapter.queueStart({ threadId: 'th-1', queuedSubmissionId: 'q2' }));
});

test('Codex queueMergeSend groups selected items, preserves media & unselected items, and recovers auto-start after transient error', async (t) => {
  const tmpDir = makeTmpDir(t, 'codex-qmerge-'), codexHome = path.join(tmpDir, 'codex-home'); seedCodexHomeSqlite(codexHome);
  const queueItems = [
    { id: 'qs-1', input: [{ type: 'text', text: '第一件事' }, { type: 'localImage', path: 'a.png' }] },
    { id: 'qs-2', input: [{ type: 'text', text: '第二件事（保留）' }] },
    { id: 'qs-3', input: [{ type: 'text', text: '第三件事' }] },
  ];
  let idleOnServer = false, failStartOnce = true;
  const mockCdp = await createMockCdpServer({ onRpc: (req) => {
      if (req.method === 'thread/read') return { result: { thread: { id: req.params.threadId, cwd: tmpDir, status: { type: idleOnServer ? 'idle' : 'active' } } } };
      if (req.method === 'thread/queue/list') return { result: { data: [...queueItems] } };
      if (req.method === 'thread/queue/delete') {
        const idx = queueItems.findIndex((q) => q.id === req.params.queuedSubmissionId);
        if (idx >= 0) queueItems.splice(idx, 1);
        return { result: { deleted: true } };
      }
      if (req.method === 'thread/queue/start') {
        if (failStartOnce) { failStartOnce = false; return { error: { code: -32000, message: 'transient_retry' } }; }
        const idx = queueItems.findIndex((q) => q.id === req.params.queuedSubmissionId);
        if (idx >= 0) queueItems.splice(idx, 1);
        return { result: { started: true } };
      }
      if (req.method === 'turn/steer') return { result: { turnId: req.params.expectedTurnId } };
      if (req.method === 'turn/start') return { result: { turn: { id: 't-merged', status: 'inProgress' } } };
      return { result: {} };
    } });
  const { adapter } = await startAdapter(t, tmpDir, codexHome, mockCdp, { wait: true, config: { autoStartQueueDelayMs: 35 } });
  mockCdp.pushNotification('turn/started', { threadId: 'th-1', turn: { id: 't-busy', status: 'inProgress' } });
  await pollUntil(() => adapter.watchThread('th-1').then((w) => w.activeTurnId === 't-busy').catch(() => false));
  const mergeRes = await adapter.queueMergeSend({ threadId: 'th-1', queuedSubmissionIds: ['qs-1', 'qs-3'], textOverrides: { 'qs-3': '第三件事（修改）' } });
  assert.deepEqual([mergeRes.ok, mergeRes.mode, mergeRes.mergedCount, mergeRes.text], [true, 'steered', 2, '【任务 1】\n第一件事\n关联图片：图片1\n\n【任务 2】\n第三件事（修改）']);
  assert.deepEqual(mergeRes.items.map((x) => x.id), ['qs-2']);
  const steerCall = mockCdp.rpcCalls.find((c) => c.method === 'turn/steer');
  assert.deepEqual(JSON.parse(JSON.stringify(steerCall?.params?.input)), [{ type: 'text', text: '【任务 1】\n第一件事\n关联图片：图片1\n\n【任务 2】\n第三件事（修改）' }, { type: 'localImage', path: 'a.png' }]);
  idleOnServer = true; mockCdp.pushNotification('turn/completed', { threadId: 'th-1', turn: { id: 't-busy', status: 'completed' } });
  await pollUntil(() => mockCdp.rpcCalls.filter((c) => c.method === 'thread/queue/start').length === 1);
  assert.equal(queueItems.length, 1, 'qs-2 still in queue after transient start error');
  mockCdp.pushNotification('thread/status/changed', { threadId: 'th-1', status: { type: 'idle' } });
  await pollUntil(() => mockCdp.rpcCalls.filter((c) => c.method === 'thread/queue/start').length === 2);
  assert.equal(queueItems.length, 0, 'qs-2 auto-started on retry without being poisoned');
});

test('Downlink option picker, secret requestUserInput redaction, and autoResolution countdown updates', async (t) => {
  const tmpDir = makeTmpDir(t, 'codex-inbox-'), codexHome = path.join(tmpDir, 'codex-home'); seedCodexHomeSqlite(codexHome);
  const audit = createAuditLogger({ auditFile: path.join(tmpDir, 'audit.jsonl') }), mockCdp = await createMockCdpServer();
  const { adapter } = await startAdapter(t, tmpDir, codexHome, mockCdp, { audit });
  mockCdp.pushServerRequest({ id: 101, method: 'item/tool/requestUserInput',
    params: { threadId: 'th-1', turnId: 't-1', itemId: 'call-secret', autoResolutionMs: 15000,
      questions: [{ id: 'api_key', header: 'API Key', question: 'Enter token', isSecret: true }] },
  });
  await pollUntil(() => adapter.listInbox().items.length === 1); const qItem = adapter.listInbox().items[0];
  assert.deepEqual([qItem.isBlocking, adapter.listInbox().counts.blocking, qItem.questions[0].isSecret], [true, 1, true]);
  assert.ok(qItem.autoResolveAtMs > Date.now());
  const ansSecret = await adapter.respondInbox({ requestId: '101', threadId: 'th-1', itemId: 'call-secret', answers: { api_key: { answers: ['super-secret-value'] } } });
  assert.equal(ansSecret.ok, true);
  assert.ok(mockCdp.mainVm.viewMessages.some((m) => m.type === 'mcp-response' && m.response?.id === 101 && m.response?.result?.answers?.api_key?.answers?.[0] === 'super-secret-value'));
  assert.equal(fs.readFileSync(path.join(tmpDir, 'audit.jsonl'), 'utf8').includes('super-secret-value'), false);
  mockCdp.pushServerRequest({ id: 'req-pick-1', method: 'item/tool/requestOptionPicker',
    params: { threadId: 'th-1', turnId: 't-1', question: 'Pick mode', options: [{ id: 'optA', label: 'Fast' }, { id: 'optB', label: 'Safe' }],
      allowMultiple: false },
  });
  await pollUntil(() => adapter.listInbox().items.some((i) => i.requestId === 'req-pick-1'));
  const pickItem = adapter.listInbox().items.find((i) => i.requestId === 'req-pick-1');
  assert.deepEqual([pickItem.itemId, pickItem.kind, pickItem.method], ['picker-req-pick-1', 'question', 'item/tool/requestOptionPicker']);
  mockCdp.pushAutoResolution({
    change: { kind: 'updated', conversationId: 'th-1', requestId: 'req-pick-1', timeoutMs: 25000, resolutionState: { status: 'countdown', deadlineMs: Date.now() + 25000 } },
  });
  await pollUntil(() => adapter.listInbox().items.find((i) => i.requestId === 'req-pick-1')?.autoResolutionMs === 25000);
  const pickReply = await adapter.respondInbox({ requestId: 'req-pick-1', threadId: 'th-1', itemId: 'picker-req-pick-1', action: 'submit', selectedOptions: ['optB'] });
  assert.equal(pickReply.ok, true);
  assert.ok(mockCdp.mainVm.viewMessages.some((m) => m.type === 'mcp-response' && m.response?.result?.action === 'submit' && m.response?.result?.selectedOptions?.[0] === 'optB'));
  mockCdp.pushServerRequest({ id: 202, method: 'item/commandExecution/requestApproval', params: { threadId: 'th-1', turnId: 't-1', itemId: 'cmd-1', command: 'npm test' } });
  await pollUntil(() => adapter.listInbox().items.some((i) => i.requestId === '202' && i.state === 'pending'));
  mockCdp.pushNotification('serverRequest/resolved', { threadId: 'th-1', requestId: 202 }); await pollUntil(() => adapter.listInbox().counts.total === 0);
  const closed202 = adapter.listInbox().items.find((i) => i.requestId === '202');
  assert.deepEqual([closed202?.state, closed202?.closeReason], ['closed', 'server_resolved']);
});

test('CDP drop closes inbox, degrades cleanly to read-only SQLite + rollout fallback, blocks writes, and reconnects', async (t) => {
  const tmpDir = makeTmpDir(t, 'codex-offline-'), codexHome = path.join(tmpDir, 'codex-home');
  const { statePath } = seedCodexHomeSqlite(codexHome, { rolloutExtra: [
      JSON.stringify({ timestamp: 1700000010000, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'From rollout jsonl' }] } }),
      JSON.stringify({ timestamp: 1700000012000, type: 'event_msg', payload: { type: 'item_completed', turn_id: 'r-turn-1', item: { id: 'r-item-1', type: 'agentMessage', text: 'Rollout assistant answer' }, started_at_ms: 1700000011000, completed_at_ms: 1700000012000 } }),
    ] });
  const quotaSrv = await createMockHttpServer(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (String(req.url || '').includes('/api/codeplan/dashboard')) {
      res.end(JSON.stringify({ accounts: [{ id: 'acct-1', providerCode: 'codex-team', displayName: 'Demo', planName: 'pro', open: true, windows: [{ key: 'FIVE_HOUR', usedPercent: 18 }] }] }));
      return;
    }
    res.end(JSON.stringify({ ok: false }));
  });
  const mockCdp = await createMockCdpServer(); let cdpOnline = true; t.after(() => mockCdp.close());
  const adapter = createCodexAdapter({
    remoteDir: path.join(tmpDir, 'remote'), codexHome, cdpDiscoverer: async () => (cdpOnline ? { host: '127.0.0.1', port: mockCdp.port } : null),
    config: { mode: 'cdp', autoReconnect: false, loveappUrl: quotaSrv.url },
  });
  t.after(() => adapter.close()); await adapter.ensureStarted(); assert.equal(adapter.getStatus().hostAttached, true);
  mockCdp.pushServerRequest({ id: 303, method: 'item/commandExecution/requestApproval', params: { threadId: 'th-1', turnId: 't-1', itemId: 'cmd-3', command: 'echo hi' } });
  await pollUntil(() => adapter.listInbox().items.some((i) => i.requestId === '303')); cdpOnline = false; mockCdp.dropConnections();
  await pollUntil(() => adapter.getStatus().hostAttached === false && adapter.listInbox().counts.total === 0);
  const closed303 = adapter.listInbox().items.find((i) => i.requestId === '303');
  assert.deepEqual([closed303?.state, closed303?.closeReason, adapter.getStatus().source], ['closed', 'desktop_offline', 'disk']);
  assert.equal(adapter.getStatus().state, 'offline');
  const projectsRes = await adapter.listProjects(); assert.deepEqual([projectsRes.source, projectsRes.projects[0].name], ['disk', 'Alpha Repo']);
  const threadsRes = await adapter.listThreads(); assert.deepEqual([threadsRes.source, threadsRes.threads.length], ['disk', 2]);
  const t1 = threadsRes.threads.find((x) => x.id === 'th-1'); assert.deepEqual([t1.pinned, t1.unread, t1.stepCount, t1.turnCount], [true, true, 6, 3]);
  assert.equal(threadsRes.threads.find((x) => x.id === 'th-rollout').projectId, 'proj-1');
  const page1 = await adapter.getThreadSnapshot({ threadId: 'th-1', limit: 2 }); assert.deepEqual([page1.source, page1.hasMore], ['disk', true]);
  assert.ok(page1.steps.some((s) => s.text === 'Assistant reply 3'));
  const page2 = await adapter.getThreadSnapshot({ threadId: 'th-1', cursor: page1.nextCursor, limit: 2 }); assert.equal(page2.hasMore, false);
  assert.ok(page2.steps.some((s) => s.text === 'User turn 1'));
  const rolloutSnap = await adapter.getThreadSnapshot({ threadId: 'th-rollout', limit: 10 });
  assert.ok(rolloutSnap.steps.some((s) => s.text === 'Rollout assistant answer'));
  const overview = await adapter.getOverview({ force: true }); assert.deepEqual([overview.source, overview.quota.accounts.length], ['disk', 1]);
  await assert.rejects(() => adapter.sendMessage({ threadId: 'th-1', text: 'offline write' }), (e) => e.code === 'codex_desktop_offline');
  await assert.rejects(() => adapter.createThread({ projectId: 'proj-1', text: 'new' }), (e) => e.code === 'codex_desktop_offline');
  await assert.rejects(() => adapter.annotateThread({ threadId: 'th-1', pinned: false }), (e) => e.code === 'codex_desktop_offline');
  assert.equal(fs.existsSync(statePath), true);
  cdpOnline = true;
  const reStatus = await adapter.reconnect(); assert.deepEqual([reStatus.hostAttached, reStatus.source], [true, 'cdp']);
});

test('annotateThread syncs persisted-atoms without touching global-state.json; fork/delete & RBAC WS handler', async (t) => {
  const tmpDir = makeTmpDir(t, 'codex-rbac-'), codexHome = path.join(tmpDir, 'codex-home'); seedCodexHomeSqlite(codexHome);
  const globalStateFile = path.join(codexHome, '.codex-global-state.json'), initialGlobalRaw = fs.readFileSync(globalStateFile, 'utf8');
  const mockCdp = await createMockCdpServer({ onRpc: (req) => {
      if (req.method === 'threadSection/list') return { result: { data: [{ id: 'pinned', name: 'Pinned' }] } };
      if (req.method === 'thread/fork') return { result: { thread: { id: 'th-fork-1', cwd: tmpDir, projectId: 'proj-1' } } };
      if (req.method === 'thread/read') return { result: { thread: { id: req.params.threadId, cwd: tmpDir }, readState: { revision: 'rev-1', firstUnread: false } } };
      return { result: {} };
    } });
  const { adapter } = await startAdapter(t, tmpDir, codexHome, mockCdp);
  await adapter.annotateThread({ threadId: 'th-1', pinned: false, projectId: 'proj-2', unread: true });
  assert.equal(fs.readFileSync(globalStateFile, 'utf8'), initialGlobalRaw);
  assert.ok(mockCdp.mainVm.viewMessages.some((m) => m.type === 'persisted-atom-update' && m.key === 'pinned-thread-ids'));
  assert.ok(mockCdp.mainVm.viewMessages.some((m) => m.type === 'persisted-atom-update' && m.key === 'thread-project-assignments'));
  const forked = await adapter.forkThread({ threadId: 'th-1' }); assert.equal(forked.thread.id, 'th-fork-1');
  await adapter.deleteThread({ threadId: 'th-fork-1' });
  assert.ok(mockCdp.rpcCalls.some((c) => c.method === 'thread/delete' && c.params.threadId === 'th-fork-1'));
  const handler = createCodexRpcHandler({ codexAdapter: adapter }); t.after(() => handler.close()); assert.equal(isCodexMethod('codex.reconnect'), true);
  mockCdp.mainVm.state.visibleResponseThreadId = 'th-1'; mockCdp.mainVm.state.draftText = 'desktop draft preview';
  const obsSend = await handler.handle('codex.thread.send', { threadId: 'th-1', text: 'hi' }, { device: { deviceId: 'd1', role: 'observe' } });
  assert.equal(obsSend.error, 'forbidden_role_observe');
  const steerReconn = await handler.handle('codex.reconnect', {}, { device: { deviceId: 'd2', role: 'steer' } });
  assert.equal(steerReconn.error, 'forbidden_role_admin');
  const draftErr = await handler.handle('codex.thread.send', { threadId: 'th-1', text: 'hi' }, { device: { deviceId: 'd2', role: 'steer' } });
  assert.equal(draftErr.ok, false); assert.match(draftErr.error, /^desktop_has_unsent_draft/); assert.equal(draftErr.detail, 'desktop draft preview');
  const forcedRpc = await handler.handle('codex.thread.send', { threadId: 'th-1', text: 'hi', forceIgnoreDesktopDraft: true }, { device: { deviceId: 'd2', role: 'steer' } });
  assert.equal(forcedRpc.ok, true);
  const adminReconn = await handler.handle('codex.reconnect', {}, { device: { deviceId: 'd3', role: 'admin' } });
  assert.deepEqual([adminReconn.ok, adminReconn.result.hostAttached], [true, true]);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'remote', 'gateway', 'codex-process.mjs')), false);
  const gwRawDir = path.join(tmpDir, 'gw'); fs.mkdirSync(gwRawDir, { recursive: true }); const gwDir = fs.realpathSync.native(gwRawDir);
  const gw = await createGatewayServer({
    remoteDir: gwDir, config: { transport: 'loopback', host: '127.0.0.1', port: 0, codex: { enabled: true, mode: 'cdp', autoStart: false } },
    codexAdapter: adapter,
  });
  t.after(() => gw.close());
  const healthRes = await fetch(`http://127.0.0.1:${gw.port}/api/health`).then((r) => r.json());
  assert.deepEqual([healthRes.ok, healthRes.codex.mode, healthRes.codex.hostAttached, healthRes.codex.source], [true, 'cdp', true, 'cdp']);
});

test('SQLite disk fallback matches Windows verbatim \\\\?\\ cwd paths against project_roots', async (t) => {
  const tmpDir = makeTmpDir(t, 'codex-win-prefix-'), codexHome = path.join(tmpDir, 'codex-home'); fs.mkdirSync(codexHome, { recursive: true });
  const stateDb = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
  try {
    stateDb.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, metadata TEXT, position INTEGER, created_at_ms INTEGER, updated_at_ms INTEGER);
      CREATE TABLE project_roots (project_id TEXT, position INTEGER, path TEXT);
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER,
        created_at_ms INTEGER, updated_at_ms INTEGER, recency_at INTEGER, recency_at_ms INTEGER,
        cwd TEXT, title TEXT, name TEXT, preview TEXT, first_user_message TEXT, archived INTEGER,
        is_pinned INTEGER, project_id TEXT, model TEXT, reasoning_effort TEXT,
        model_provider TEXT, thread_source TEXT, source TEXT, originator TEXT, git_branch TEXT, tokens_used INTEGER
      );
      CREATE TABLE thread_read_receipts (thread_id TEXT PRIMARY KEY, first_unread_turn TEXT, revision TEXT);
    `);
    stateDb.prepare('INSERT INTO projects (id, name, metadata, position, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?)').run('proj-win', 'gemini', '{}', 0, 1700000000000, 1700000010000);
    stateDb.prepare('INSERT INTO project_roots (project_id, position, path) VALUES (?, ?, ?)').run('proj-win', 0, 'C:\\soft\\gemini');
    stateDb.prepare(`
      INSERT INTO threads (id, rollout_path, created_at, updated_at, created_at_ms, updated_at_ms, recency_at, recency_at_ms, cwd, title, name, preview, first_user_message, archived, is_pinned, project_id, model, reasoning_effort, model_provider, thread_source, source, originator, git_branch, tokens_used)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('th-win-1', '', 1700000000, 1700000020, 1700000000000, 1700000020000, 1700000020, 1700000020000, '\\\\?\\C:\\soft\\gemini', 'Win Verbatim CWD', null, 'Win Verbatim CWD', 'Win Verbatim CWD', 0, 0, null, 'gpt-5.3-codex', 'high', 'openai', 'desktop', 'desktop', 'Codex Desktop', 'main', 10);
  } finally { stateDb.close(); }
  assert.equal(stripWinExtendedPrefix('\\\\?\\C:\\soft\\gemini'), 'C:\\soft\\gemini');
  assert.equal(stripWinExtendedPrefix('\\\\?\\UNC\\server\\share\\repo'), '\\\\server\\share\\repo');
  assert.equal(normalizePathKey('\\\\?\\C:\\soft\\gemini'), normalizePathKey('C:\\soft\\gemini'));
  const df = createCodexDiskFallback({ codexHome }), listRes = df.listThreads();
  assert.deepEqual([listRes.threads.length, listRes.threads[0].projectId, listRes.threads[0].projectName], [1, 'proj-win', 'gemini']);
  assert.equal(listRes.threads[0].cwd, 'C:\\soft\\gemini');
  const snap = df.getThreadSnapshot({ threadId: 'th-win-1', limit: 5 });
  assert.deepEqual([snap.thread.projectId, snap.thread.cwd], ['proj-win', 'C:\\soft\\gemini']);
});

test('createThread skips redundant desktop probes, non-blocks openThreadInDesktop, and marks turnActive=true RUNNING immediately', async (t) => {
  const tmpDir = makeTmpDir(t, 'codex-create-fast-'), codexHome = path.join(tmpDir, 'codex-home'), projRoot = path.join(tmpDir, 'proj-fast');
  fs.mkdirSync(projRoot, { recursive: true }); seedCodexHomeSqlite(codexHome);
  let returnEmptyTurn = false;
  const mockCdp = await createMockCdpServer({ onRpc: (req) => {
      if (req.method === 'project/list') return { result: { data: [] } };
      if (req.method === 'model/list') return { result: { data: [] } };
      if (req.method === 'collaborationMode/list') return { result: { data: [] } };
      if (req.method === 'account/read') return { result: { account: null } };
      if (req.method === 'thread/start') {
        const id = returnEmptyTurn ? 'th-fast-pending' : 'th-fast-1';
        return { result: { thread: { id, cwd: req.params.cwd || projRoot, projectId: req.params.projectId || '', status: { type: 'idle' } } } };
      }
      if (req.method === 'turn/start') { return returnEmptyTurn ? { result: {} } : { result: { turn: { id: 'turn-fast-1', status: 'inProgress' } } }; }
      return { result: {} };
    } });
  const { adapter, deltas } = await startAdapter(t, tmpDir, codexHome, mockCdp, { wait: true });
  vm.runInContext(`(() => {
    window.__testInspectCalls = 0;
    const origInspect = window.__agyCodexTap.inspectDesktopUi;
    window.__agyCodexTap.inspectDesktopUi = function () { window.__testInspectCalls += 1; return origInspect.apply(this, arguments); };
    window.__agyCodexTap.openThreadInDesktop = function () { return new Promise((r) => setTimeout(() => r({ ok: true }), 1800)); };
  })()`, mockCdp.mainVm.ctx);
  const rpcCountBefore = mockCdp.rpcCalls.length, t0 = Date.now();
  const res = await adapter.createThread({ projectId: 'proj-unlisted', cwd: projRoot, text: 'Fast launch!' }), elapsedMs = Date.now() - t0;
  assert.ok(elapsedMs < 900, `createThread should not block on 1800ms openThreadInDesktop (took ${elapsedMs}ms)`);
  assert.deepEqual([res.ok, res.thread.status, res.thread.isRunning, res.thread.turnActive], [true, 'RUNNING', true, true]);
  assert.equal(res.thread.activeTurnId, 'turn-fast-1');
  const newRpcs = mockCdp.rpcCalls.slice(rpcCountBefore).map((c) => c.method);
  assert.deepEqual(newRpcs, ['thread/start', 'turn/start'], 'must skip project/list when cwd provided and skip thread/read + thread/resume');
  assert.equal(vm.runInContext('window.__testInspectCalls', mockCdp.mainVm.ctx), 0, 'must skip inspectDesktopUi on createThread with initial prompt');
  const sumDelta = deltas.find((d) => d.kind === 'codex_summaries' && d.data?.changed?.some((c) => c.id === 'th-fast-1')); assert.ok(sumDelta);
  assert.deepEqual([sumDelta.data.changed[0].turnActive, sumDelta.data.changed[0].status], [true, 'RUNNING']);
  returnEmptyTurn = true;
  const resPending = await adapter.createThread({ cwd: projRoot, text: 'Pending turn id' });
  assert.deepEqual([resPending.thread.activeTurnId, resPending.thread.status, resPending.thread.turnActive], ['pending', 'RUNNING', true]);
});

test('Running green dot survives stale listThreads, turn/completed marks unread, and state_5.sqlite receipts merge with localReadCleared', async (t) => {
  const tmpDir = makeTmpDir(t, 'codex-green-unread-'), codexHome = path.join(tmpDir, 'codex-home'); seedCodexHomeSqlite(codexHome);
  const db = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
  try {
    db.prepare('INSERT INTO thread_read_receipts (thread_id, first_unread_turn, revision) VALUES (?, ?, ?)').run('th-sqlite-unread', 'turn-8', 'rev-8');
    db.prepare('INSERT INTO thread_read_receipts (thread_id, first_unread_turn, revision) VALUES (?, ?, ?)').run('th-read', '', 'rev-2');
  } finally { db.close(); }
  let sqliteUnreadUpdatedMs = 1700000010000;
  const mockCdp = await createMockCdpServer({ onRpc: (req) => {
      if (req.method === 'project/list') return { result: { data: [] } };
      if (req.method === 'thread/list') {
        return { result: { data: [
              { id: 'th-run', title: 'Running Thread', cwd: tmpDir, status: { type: 'notLoaded' }, updatedAtMs: 1700000020000 },
              { id: 'th-sqlite-unread', title: 'SQLite Unread', cwd: tmpDir, status: { type: 'idle' }, updatedAtMs: sqliteUnreadUpdatedMs },
              { id: 'th-read', title: 'Read Thread', cwd: tmpDir, status: { type: 'idle' }, updatedAtMs: 1700000005000 },
            ], nextCursor: null,
            readStates: { 'th-run': { firstUnread: false }, 'th-sqlite-unread': { firstUnread: false }, 'th-read': { firstUnread: false } },
          } };
      }
      if (req.method === 'thread/read') {
        return { result: { thread: { id: req.params.threadId, cwd: tmpDir, status: { type: 'idle' } }, readState: { firstUnread: false, revision: 'rev-1' } } };
      }
      if (req.method === 'thread/readState/update') return { result: { ok: true } };
      return { result: {} };
    } });
  const df = createCodexDiskFallback({ codexHome }), diskUnread = df.readUnreadThreadIds();
  assert.deepEqual([diskUnread.has('th-1'), diskUnread.has('th-sqlite-unread'), diskUnread.has('th-read')], [true, true, false]);
  assert.equal(createCodexDiskFallback({ codexHome: path.join(tmpDir, 'missing') }).readUnreadThreadIds().size, 0);
  const { adapter, deltas } = await startAdapter(t, tmpDir, codexHome, mockCdp, { wait: true, dir: 'remote' });
  const list0 = await adapter.listThreads();
  assert.equal(list0.threads.find((x) => x.id === 'th-sqlite-unread').unread, true, 'must merge SQLite thread_read_receipts unread');
  assert.equal(list0.threads.find((x) => x.id === 'th-read').unread, false);
  mockCdp.pushNotification('turn/started', { threadId: 'th-run', turn: { id: 'turn-live-9', status: 'inProgress' } });
  await pollUntil(() => deltas.some((d) => d.kind === 'codex_summaries' && d.data?.changed?.some((c) => c.id === 'th-run' && c.turnActive === true)));
  const listWhileRunning = await adapter.listThreads(), runningT = listWhileRunning.threads.find((x) => x.id === 'th-run');
  assert.deepEqual([runningT.status, runningT.isRunning, runningT.turnActive, runningT.activeTurnId], ['RUNNING', true, true, 'turn-live-9']);
  await adapter.annotateThread({ threadId: 'th-read', unread: true }); const listAfterMarkUnread = await adapter.listThreads();
  assert.equal(listAfterMarkUnread.threads.find((x) => x.id === 'th-read').unread, true);
  await adapter.annotateThread({ threadId: 'th-sqlite-unread', unread: false }); const listAfterClear = await adapter.listThreads();
  assert.equal(listAfterClear.threads.find((x) => x.id === 'th-sqlite-unread').unread, false);
  sqliteUnreadUpdatedMs = Date.now() + 60_000;
  const listAfterNewMsg = await adapter.listThreads();
  assert.equal(listAfterNewMsg.threads.find((x) => x.id === 'th-sqlite-unread').unread, true, 'newer updatedAtMs must invalidate localReadCleared');
  mockCdp.pushNotification('turn/completed', { threadId: 'th-run', turn: { id: 'turn-live-9', status: 'completed' } });
  const doneDelta = await pollUntil(() => deltas.find((d) => d.kind === 'codex_summaries' && d.data?.changed?.some((c) => c.id === 'th-run' && c.justCompleted === true)));
  const doneEntry = doneDelta.data.changed.find((c) => c.id === 'th-run');
  assert.deepEqual([doneEntry.status, doneEntry.isRunning, doneEntry.turnActive, doneEntry.unread], ['IDLE', false, false, true]);
  assert.equal(doneEntry.justCompleted, true);
  const listAfterDone = await adapter.listThreads(), finishedT = listAfterDone.threads.find((x) => x.id === 'th-run');
  assert.deepEqual([finishedT.isRunning, finishedT.turnActive, finishedT.unread], [false, false, true]);
  const deltasBeforeRestart = deltas.length;
  mockCdp.pushNotification('turn/started', { threadId: 'th-run', turn: { id: 'turn-live-10', status: 'inProgress' } });
  const startDelta = await pollUntil(() =>
    deltas.slice(deltasBeforeRestart).find((d) => d.kind === 'codex_summaries' && d.data?.changed?.some((c) => c.id === 'th-run' && c.turnActive === true))
  );
  const startEntry = startDelta.data.changed.find((c) => c.id === 'th-run'); assert.equal(startEntry.unread, false, 'turn/started must clear stale unread');
  assert.equal(startEntry.readStateCleared, true, 'turn/started must emit readStateCleared:true');
  const listWhileRunning2 = await adapter.listThreads();
  assert.equal(listWhileRunning2.threads.find((x) => x.id === 'th-run').unread, false, 'running thread must never report unread:true');
  mockCdp.pushNotification('turn/completed', { threadId: 'th-run', turn: { id: 'turn-live-10', status: 'completed' } });
  await pollUntil(() => deltas.some((d) => d.kind === 'codex_turn' && d.data?.turn?.id === 'turn-live-10' && d.data?.phase === 'completed'));
  const deltasBeforeRead = deltas.length;
  mockCdp.pushNotification('thread/readState/changed', { threadId: 'th-run', readState: { firstUnread: null, revision: 'rev-11' } });
  const readDelta = await pollUntil(() =>
    deltas.slice(deltasBeforeRead).find((d) => d.kind === 'codex_summaries' && d.data?.changed?.some((c) => c.id === 'th-run' && c.unread === false))
  );
  assert.equal(readDelta.data.changed.find((c) => c.id === 'th-run').readStateCleared, true, 'desktop readState clear must emit readStateCleared:true');
});

test('normalizeTurnItemsToSteps extracts standard images[] for userMessage, imageGeneration, and imageView', () => {
  const bigB64 = 'A'.repeat(460 * 1024);
  const steps = normalizeTurnItemsToSteps([{ id: 'turn-img-1', status: 'completed', startedAt: 1700000001000,
    items: [
      { id: 'u-img', type: 'userMessage', content: [{ type: 'text', text: 'Inspect these images' }, { type: 'localImage', path: '\\\\?\\C:\\tmp\\clip.png' }, { type: 'image', url: 'https://example.invalid/ref.webp', name: 'ref.webp' }] },
      { id: 'g-saved', type: 'imageGeneration', status: 'completed', revisedPrompt: 'A crisp blueprint', savedPath: '\\\\?\\C:\\Users\\demo\\.codex\\generated_images\\gen-1.png', result: bigB64 },
      { id: 'g-inline-small', type: 'imageGeneration', status: 'completed', generationId: 'gen-small', revisedPrompt: 'Small preview', result: 'iVBORw0KGgo=' },
      { id: 'g-inline-big', type: 'imageGeneration', status: 'completed', generationId: 'gen-big', revisedPrompt: 'Large output', result: bigB64 },
      { id: 'v-img', type: 'imageView', path: '\\\\?\\C:\\repo\\assets\\arch.jpg' }],
  }], 'th-img');
  assert.deepEqual([steps.length, steps[0].text, steps[0].images.length], [5, 'Inspect these images', 2]);
  assert.deepEqual(steps[0].images[0], { type: 'localImage', kind: 'localImage', path: 'C:\\tmp\\clip.png', url: '', name: 'clip.png' });
  assert.deepEqual([steps[0].images[1].kind, steps[0].images[1].url, steps[0].images[1].name], ['image', 'https://example.invalid/ref.webp', 'ref.webp']);
  assert.deepEqual([steps[1].savedPath, steps[1].revisedPrompt], ['C:\\Users\\demo\\.codex\\generated_images\\gen-1.png', 'A crisp blueprint']);
  assert.deepEqual([steps[1].hasInlineData, steps[1].dataUrl], [false, undefined]);
  assert.deepEqual(steps[1].images, [{ path: 'C:\\Users\\demo\\.codex\\generated_images\\gen-1.png', url: '', name: 'gen-1.png', kind: 'imageGeneration', revisedPrompt: 'A crisp blueprint' }]);
  assert.deepEqual([steps[2].hasInlineData, steps[2].dataUrl, steps[2].revisedPrompt], [true, 'data:image/png;base64,iVBORw0KGgo=', 'Small preview']);
  assert.deepEqual([steps[2].images[0].dataUrl, steps[2].images[0].kind], ['data:image/png;base64,iVBORw0KGgo=', 'imageGeneration']);
  assert.equal(steps[3].hasInlineData, true); assert.equal(steps[3].dataUrl, undefined, 'oversized base64 (>=450KB) must not inline dataUrl');
  assert.deepEqual([steps[3].images[0].hasInlineData, steps[3].images[0].url], [true, '']);
  assert.deepEqual(steps[4].images, [{ path: 'C:\\repo\\assets\\arch.jpg', url: '', name: 'arch.jpg', kind: 'imageView' }]);
});

test('Codex subagents stay silent across starts, ID-only turns, disk fallback and watcher replay', async (t) => {
  const tmp = makeTmpDir(t, 'codex-alerts-'), { statePath } = seedCodexHomeSqlite(tmp), db = new DatabaseSync(statePath);
  try {
    const add = db.prepare('INSERT INTO threads (id,thread_source,source,archived) VALUES (?,?,?,0)'); add.run('existing-child', 'subagent', 'desktop');
    add.run('json-child', null, JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: 'parent' } } }));
    add.run('parent', 'agent_created_thread', 'vscode');
  } finally { db.close(); }
  const mock = await createMockCdpServer(); t.after(() => mock.close());
  const adapter = createCodexAdapter({ remoteDir: tmp, codexHome: tmp, config: { cdpPort: mock.port, autoReconnect: false } }); t.after(() => adapter.close());
  const diskIds = adapter._diskFallback.listThreads().threads.map((row) => row.id); assert.ok(diskIds.includes('parent'));
  assert.ok(!diskIds.includes('existing-child') && !diskIds.includes('json-child'));
  const alerts = [];
  adapter.onDelta(({ kind, data }) => {
    if (kind === 'codex_turn') alerts.push([data.threadId, data.phase]);
    if (kind === 'codex_summaries') for (const row of data.changed) alerts.push([row.id, 'summary']);
  });
  await adapter.ensureStarted();
  for (const thread of [
    { id: 'live-child', threadSource: 'subagent' },
    { id: 'object-child', source: { subAgent: { thread_spawn: {} } } },
    { id: 'ephemeral', ephemeral: true },
    { id: 'suggestion', threadSource: 'ambient_suggestions' },
  ]) mock.pushNotification('thread/started', { thread });
  const hidden = ['existing-child', 'json-child', 'live-child', 'object-child', 'ephemeral', 'suggestion'];
  for (const threadId of [...hidden, 'parent', 'standalone']) {
    const id = 'turn-' + threadId; mock.pushNotification('turn/started', { threadId, turn: { id, status: 'inProgress' } });
    mock.pushNotification('thread/status/changed', { threadId, status: { type: 'idle' } });
    mock.pushNotification('turn/completed', { threadId, turn: { id, status: 'completed' } });
  }
  await pollUntil(() => alerts.some(([id, phase]) => id === 'standalone' && phase === 'completed'));
  assert.deepEqual(alerts.filter(([id]) => hidden.includes(id)), []); assert.ok(alerts.some(([id, phase]) => id === 'parent' && phase === 'completed'));
  const prefs = JSON.parse(fs.readFileSync(path.join(tmp, 'codex-prefs.json'), 'utf8'));
  assert.deepEqual(prefs.unreadThreadIds.sort(), ['parent', 'standalone']);
  const frame = { kind: 'codex_inbox', data: { items: [{ threadId: 'existing-child' }, { threadId: 'parent' }] } };
  assert.deepEqual(filterCodexWatcherFrame(frame, adapter.isInternalThread).data.items, [{ threadId: 'parent' }]);
  assert.equal(frame.data.items.length, 2, 'manual inbox is unchanged');
});
