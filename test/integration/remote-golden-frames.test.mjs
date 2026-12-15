import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rawWsUpgrade, makeMaskedClientFrame, readServerFrames as createWsFrameReader } from '../helpers/ws-frames.mjs';
import { createGatewayServer } from '../../remote/gateway/server.mjs';
import { writePairing } from '../../remote/gateway/config.mjs';

const protocol = 'maga-remote/1';
const idle = { runningCount: 0, unreadCount: 0, waitingCount: 0 };
const empty = {
  waiting: 0, approvals: 0, inbox: 0, latest: [], ...idle, codex: idle,
  firstRunningId: '', firstPendingId: '', firstUnreadId: '', firstDefaultId: '',
  keepAliveText: '进行中 0 · 未读 0', pendingItems: [], completedItems: [], cancelIds: [], unreadIds: [],
};
function approval(engine, cid, id, title, base = empty) {
  const action = { engine, cid, id, kind: 'approval', updatedAt: 42 };
  const target = engine === 'codex' ? 'codex:' + cid : cid;
  return {
    ...base, waiting: 1, approvals: 1, inbox: 1, latest: [action], waitingCount: 1,
    firstPendingId: target, firstDefaultId: target,
    pendingItems: [{ ...action, title, detail: '等待桌面端审批', isSubagent: false }],
    codex: { ...base.codex, waitingCount: Number(engine === 'codex') },
  };
}

async function connect(t, { conversations = [], request, codexAdapter, watcher = false }) {
  const remoteDir = mkdtempSync(join(tmpdir(), 'golden-'));
  let socket, gateway, tap;
  t.after(async () => {
    socket?.destroy();
    await gateway?.close();
    rmSync(remoteDir, { recursive: true, force: true });
  });
  const health = { ok: true, hostAttached: true, globalPreset: 2, capabilities: { agentStream: true } };
  const udsClient = {
    onTap(fn) { tap = fn; return () => { tap = null; }; },
    async request(method, params, options) {
      if (method === 'bridge.health') return health;
      if (method === 'tap.setActive') return { ok: true };
      if (method === 'convo.list') return { source: 'cdp', conversations };
      return request(method, params, options, (kind, data) => tap({ kind, ts: 42, data }));
    },
  };
  gateway = await createGatewayServer({
    remoteDir, udsClient, codexAdapter, port: 0, enableCompanionSocket: false, pingIntervalMs: 0,
    config: { transport: 'loopback', host: '127.0.0.1', codex: { enabled: Boolean(codexAdapter), autoStart: false } },
  });
  const origin = 'http://127.0.0.1:' + gateway.port;
  const code = 'GOLDEN01';
  writePairing({ code, expiresAt: Date.now() + 60000, role: 'steer', gatewayFingerprint: '' }, { remoteDir });
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const body = { code, deviceName: 'Golden', turboAcknowledged: true, publicKeyJwk: publicKey.export({ format: 'jwk' }) };
  const paired = await (await fetch(origin + '/api/pair/complete', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })).json();
  assert.equal(paired.ok, true, JSON.stringify(paired));
  const { deviceId } = paired;
  const epoch = gateway.epoch;
  const keys = watcher ? generateKeyPairSync('ec', { namedCurve: 'prime256v1' }) : { privateKey };
  if (watcher) assert.equal((await gateway.auth.bindWatcherKey(deviceId, keys.publicKey.export({ format: 'jwk' }))).ok, true);
  let reader;
  const send = msg => socket.write(makeMaskedClientFrame(JSON.stringify(msg)));
  async function next() {
    const frame = await reader.nextFrame();
    assert.equal(frame?.opcode, 1);
    return JSON.parse(frame.payload.toString('utf8'));
  }
  async function hello(lastSeq = 0) {
    socket?.destroy();
    const lastEpoch = lastSeq ? epoch : '';
    const { nonce } = await (await fetch(origin + '/api/auth/challenge')).json();
    const upgraded = await rawWsUpgrade(gateway.port, '/ws', { Origin: origin });
    assert.equal(upgraded.status, 101);
    socket = upgraded.socket;
    reader = createWsFrameReader(socket, upgraded.head);
    const bytes = Buffer.from([protocol, 'hello', nonce, deviceId, lastSeq, lastEpoch].join(':'));
    const signature = sign('sha256', bytes, { key: keys.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
    send({ type: 'hello', protocol, deviceId, nonce, signature, lastSeq, lastEpoch, ...(watcher && { watcher }) });
    return next();
  }
  const welcome = await hello();
  if (watcher) return { welcome, next, hello, emit: (kind, data) => tap({ kind, data, ts: 42 }) };
  assert.deepEqual(welcome, {
    type: 'welcome', epoch, seq: 0, deviceRole: 'steer', gatewayFingerprint: gateway.gatewayFingerprint,
    health, conversations, notificationSummary: { ...empty, firstDefaultId: conversations[0]?.id || '' },
  });
  let reqId = 0;
  return async (method, params, result, deltas = []) => {
    send({ type: 'req', reqId: ++reqId, method, params });
    for (const delta of deltas) assert.deepEqual(await next(), { type: 'delta', epoch, ts: 42, ...delta });
    assert.deepEqual(await next(), { type: 'res', reqId, ok: true, result });
  };
}

test('Golden 1 AGY /1 signed hello, snapshot, streamed turn, approval and notification', async t => {
  const cascadeId = '11111111-1111-4111-8111-111111111111';
  const waitingStepHash = '0123456789abcdef', step = { stepIndex: 1, waitingStepHash, updatedAt: 42 };
  const conversation = { id: cascadeId, title: 'AGY', status: 'IDLE', waitingSteps: [] };
  const agyIdle = { ...empty, firstDefaultId: cascadeId };
  const snapshot = { source: 'cdp', cascadeId, status: 'IDLE', steps: [], waitingSteps: [], hasMore: false };
  const stream = { cascadeId, stepIdx: 0, offset: 0, chunk: 'Ready', reset: true, status: 'RUNNING', stepCount: 1 };
  const waiting = { changed: [{ ...conversation, status: 'WAITING', waitingSteps: [step] }] };
  const cleared = { changed: [conversation] };
  const rpc = await connect(t, { conversations: [conversation], request(method, p, options, emit) {
    assert.equal(p.cascadeId, cascadeId);
    if (method === 'convo.snapshot') return snapshot;
    assert.equal(options.write, true);
    if (method === 'convo.send') {
      assert.equal(p.text, 'Start');
      emit('stream', stream);
      emit('summaries', waiting);
    } else {
      assert.equal(method, 'convo.approve');
      assert.deepEqual(p, { cascadeId, stepIndex: 1, waitingStepHash, decision: 'allow_once' });
      emit('summaries', cleared);
    }
    return { ok: true };
  } });
  await rpc('convo.snapshot', { cascadeId }, { ...snapshot, notificationSummary: agyIdle });
  await rpc('convo.send', { cascadeId, text: 'Start', idempotencyKey: 'golden-send' }, { ok: true }, [
    { kind: 'stream', data: stream },
    { kind: 'summaries', seq: 1, data: waiting, notificationSummary: approval('agy', cascadeId, waitingStepHash, 'AGY') },
  ]);
  await rpc('convo.approve', { cascadeId, stepIndex: 1, waitingStepHash, decision: 'allow_once', idempotencyKey: 'golden-approve' },
    { ok: true }, [{ kind: 'summaries', seq: 2, data: cleared, notificationSummary: agyIdle }]);
});

test('Golden 2 Codex /1 signed hello, threads, snapshot, turn/started, item, approval and notification', async t => {
  const threadId = 'thread-1', itemId = 'item-1', requestId = 'req-1';
  const thread = { id: threadId, title: 'Codex', status: 'IDLE' };
  const list = { ok: true, source: 'cdp', threads: [thread], nextCursor: null };
  const snapshot = { ok: true, source: 'cdp', thread, steps: [], inboxItems: [], queue: [], activeTurnId: null };
  const turn = { id: 'turn-1', status: 'inProgress' };
  const started = { threadId, phase: 'started', turn };
  const item = { threadId, turnId: turn.id, phase: 'started', step: { itemId, type: 'commandExecution' } };
  const pending = { requestId, threadId, itemId, state: 'pending', kind: 'approval', updatedAtMs: 42 };
  const inbox = { ok: true, provider: 'codex', items: [pending] };
  const closed = { ...inbox, items: [{ ...pending, state: 'answered' }] };
  let emit;
  const rpc = await connect(t, { codexAdapter: {
    onDelta(fn) { emit = (kind, data) => fn({ kind, ts: 42, data }); return () => { emit = null; }; },
    listThreads: () => list,
    getThreadSnapshot: p => p.threadId === threadId && snapshot,
    sendMessage(p) {
      assert.deepEqual([p.threadId, p.text], [threadId, 'Start']);
      emit('codex_turn', started);
      emit('codex_item', item);
      emit('codex_inbox', inbox);
      return { ok: true, turnId: turn.id };
    },
    listInbox: () => inbox,
    respondInbox(p) {
      assert.deepEqual([p.requestId, p.threadId, p.itemId, p.decision], [requestId, threadId, itemId, 'accept']);
      emit('codex_inbox', closed);
      return { ok: true };
    },
  } });
  const cxIdle = { ...empty, firstDefaultId: 'codex:thread-1' };
  const running = { ...cxIdle, runningCount: 1, firstRunningId: 'codex:thread-1',
    keepAliveText: '进行中 1 · 未读 0', codex: { ...idle, runningCount: 1 } };
  await rpc('codex.threads.list', {}, { ...list, notificationSummary: cxIdle });
  await rpc('codex.thread.snapshot', { threadId }, { ...snapshot, notificationSummary: cxIdle });
  const notificationSummary = approval('codex', threadId, requestId, threadId, running);
  await rpc('codex.thread.send', { threadId, text: 'Start' }, { ok: true, turnId: turn.id }, [
    { seq: 1, kind: 'codex_turn', data: started, notificationSummary: running }, { seq: 2, kind: 'codex_item', data: item },
    { seq: 3, kind: 'codex_inbox', data: inbox, notificationSummary },
  ]);
  await rpc('codex.inbox.list', { threadId }, { ...inbox, notificationSummary: approval('codex', threadId, requestId, threadId) });
  await rpc('codex.inbox.respond', { requestId, threadId, itemId, decision: 'accept' }, { ok: true },
    [{ seq: 4, kind: 'codex_inbox', data: closed, notificationSummary: running }]);
});

test('Golden 3 watcher /1 aggregates both engines, filters private content and replays standalone completions', async t => {
  const step = { waitingStepHash: 'hash', interactionCase: 'askQuestion', questions: [{ question: 'PRIVATE_PROMPT' }] };
  const child = { id: 'child', parentConversationId: 'parent', status: 'RUNNING', waitingSteps: [step] };
  const parent = { id: 'parent', title: 'Parent', waitingSubagents: [child] };
  const pending = { id: 'codex:req', threadId: 'chat', kind: 'approval', command: 'PRIVATE_COMMAND',
    summary: 'PRIVATE_SUMMARY', title: 'PRIVATE_INBOX_TITLE', updatedAtMs: 42 };
  const hidden = { ...pending, id: 'hidden-request', threadId: 'hidden' };
  let emitCodex;
  const { welcome, next, emit, hello } = await connect(t, {
    watcher: true, conversations: [parent, child],
    codexAdapter: {
      isInternalThread: id => id === 'hidden',
      listThreads: () => ({ threads: [{ id: 'chat', status: 'RUNNING', title: 'PRIVATE_PREVIEW', preview: 'PRIVATE_PREVIEW' }] }),
      listInbox: () => ({ items: [pending, hidden] }),
      onDelta(fn) { emitCodex = (kind, data) => fn({ kind, ts: 42, data }); return () => {}; },
    },
  });
  assert.equal(welcome.type, 'welcome');
  const summary = welcome.notificationSummary;
  assert.deepEqual(summary.codex, { ...idle, runningCount: 1, waitingCount: 1 });
  assert.deepEqual([summary.runningCount, summary.waitingCount, summary.unreadCount], [2, 2, 0]);
  assert.deepEqual(summary.pendingItems.map(a => [a.engine, a.cid, a.kind, a.id]), [
    ['codex', 'chat', 'approval', 'req'], ['agy', 'parent', 'question', 'child:hash'],
  ]);
  assert.doesNotMatch(JSON.stringify(summary), /PRIVATE_|hidden/);
  emit('summaries', { changed: [{ ...child, stepCount: 20 }] });
  emitCodex('codex_stream', { threadId: 'chat', delta: 'PRIVATE_STREAM' });
  emitCodex('codex_inbox', { items: [hidden] });
  const cleared = await next();
  assert.equal(cleared.kind, 'codex_inbox');
  assert.deepEqual(cleared.data.items, []);
  assert.equal(cleared.notificationSummary.waitingCount, 1);
  assert.equal(cleared.notificationSummary.firstPendingId, 'parent');
  emitCodex('codex_turn', { threadId: 'chat', phase: 'completed', turn: { id: 'done', items: [{ text: 'PRIVATE_REPLY' }] } });
  const finished = await next();
  const done = finished.notificationSummary;
  assert.equal(done.firstRunningId, 'parent');
  assert.equal(done.firstUnreadId, 'codex:chat');
  assert.equal(done.keepAliveText, '进行中 1 · 未读 1');
  assert.deepEqual(done.completedItems.map(a => [a.engine, a.cid, a.kind]), [['codex', 'chat', 'completed']]);
  assert.doesNotMatch(JSON.stringify(done), /PRIVATE_|hidden/);
  const replay = await hello(cleared.seq);
  assert.equal(replay.type, 'deltas');
  assert.deepEqual(replay.items.map(it => it.notificationSummary), [done]);
  emitCodex('codex_turn', { threadId: 'hidden', phase: 'completed' });
  emitCodex('codex_turn', { threadId: 'chat', phase: 'completed', queueContinuing: true });
  const nextTurn = await next();
  assert.equal(nextTurn.data.threadId, 'chat');
  const queued = nextTurn.notificationSummary;
  assert.deepEqual(queued.completedItems, []);
  assert.deepEqual(queued.cancelIds, ['codex:chat']);
  emit('summaries', { changed: [{ ...parent, waitingSubagents: [] }, { ...child, status: 'IDLE', waitingSteps: [] }] });
  const settled = (await next()).notificationSummary;
  assert.equal(settled.waitingCount, 0);
  assert.deepEqual(settled.completedItems.map(a => a.cid), ['parent']);

  emitCodex('codex_summaries', { changed: [
    { id: 'chat', status: { type: 'active' } },
    { id: 'worker', source: { subAgent: {} }, status: 'RUNNING' },
  ] });
  const active = (await next()).notificationSummary;
  assert.deepEqual(active.codex, { ...idle, runningCount: 1 });
  assert.equal(active.firstRunningId, 'codex:chat');
  emitCodex('codex_summaries', { changed: [
    { id: 'chat', status: 'IDLE', silentHeartbeat: true }, { id: 'worker', status: 'IDLE', justCompleted: true },
  ] });
  const silent = (await next()).notificationSummary;
  assert.deepEqual(silent.codex, idle);
  assert.deepEqual(silent.completedItems, []);
  assert.doesNotMatch(JSON.stringify(silent), /worker/);
});
