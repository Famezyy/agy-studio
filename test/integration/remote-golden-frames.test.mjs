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
const empty = { waiting: 0, approvals: 0, inbox: 0, latest: [] };
const approval = (engine, cid, id) => ({
  waiting: 1, approvals: 1, inbox: 1, latest: [{ engine, cid, id, kind: 'approval', updatedAt: 42 }],
});

async function connect(t, { conversations = [], request, codexAdapter }) {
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
  const { nonce } = await (await fetch(origin + '/api/auth/challenge')).json();
  const upgraded = await rawWsUpgrade(gateway.port, '/ws', { Origin: origin });
  assert.equal(upgraded.status, 101);
  socket = upgraded.socket;
  const reader = createWsFrameReader(socket, upgraded.head);
  const send = msg => socket.write(makeMaskedClientFrame(JSON.stringify(msg)));
  async function next() {
    const frame = await reader.nextFrame();
    assert.equal(frame?.opcode, 1);
    return JSON.parse(frame.payload.toString('utf8'));
  }
  const bytes = Buffer.from([protocol, 'hello', nonce, deviceId, 0, ''].join(':'));
  const signature = sign('sha256', bytes, { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  send({ type: 'hello', protocol, deviceId, nonce, signature, lastSeq: 0, lastEpoch: '' });
  const epoch = gateway.epoch;
  assert.deepEqual(await next(), {
    type: 'welcome', epoch, seq: 0, deviceRole: 'steer', gatewayFingerprint: gateway.gatewayFingerprint,
    health, conversations, notificationSummary: empty,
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
  await rpc('convo.snapshot', { cascadeId }, { ...snapshot, notificationSummary: empty });
  await rpc('convo.send', { cascadeId, text: 'Start', idempotencyKey: 'golden-send' }, { ok: true }, [
    { kind: 'stream', data: stream },
    { kind: 'summaries', seq: 1, data: waiting, notificationSummary: approval('agy', cascadeId, waitingStepHash) },
  ]);
  await rpc('convo.approve', { cascadeId, stepIndex: 1, waitingStepHash, decision: 'allow_once', idempotencyKey: 'golden-approve' },
    { ok: true }, [{ kind: 'summaries', seq: 2, data: cleared, notificationSummary: empty }]);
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
  await rpc('codex.threads.list', {}, list);
  await rpc('codex.thread.snapshot', { threadId }, { ...snapshot, notificationSummary: empty });
  const notificationSummary = approval('codex', threadId, requestId);
  await rpc('codex.thread.send', { threadId, text: 'Start' }, { ok: true, turnId: turn.id }, [
    { seq: 1, kind: 'codex_turn', data: started }, { seq: 2, kind: 'codex_item', data: item },
    { seq: 3, kind: 'codex_inbox', data: inbox, notificationSummary },
  ]);
  await rpc('codex.inbox.list', { threadId }, { ...inbox, notificationSummary });
  await rpc('codex.inbox.respond', { requestId, threadId, itemId, decision: 'accept' }, { ok: true },
    [{ seq: 4, kind: 'codex_inbox', data: closed, notificationSummary: empty }]);
});
