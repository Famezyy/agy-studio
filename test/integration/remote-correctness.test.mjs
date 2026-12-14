import { createCodexAdapter } from '../../remote/gateway/codex-adapter.mjs';
import { createMockCdpServer, pollUntil } from '../helpers/codex-gateway-fixtures.mjs';
import { createBackgroundTasks, terminalTitle } from '../../remote/gateway/codex-background-tasks.mjs';
import vm from 'node:vm';
import {
  applyCodexItemEvent, applyCodexStreamDelta, applyCodexTurnEvent, createInitialCodexState, getCodexVisibleSteps,
} from '../../remote/pwa/src/codex-store.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { makeTmpDir, rawWsUpgrade, readServerFrames, sendWsJson } from '../helpers/index.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { waitFor } from '../helpers/wait.mjs';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const GW_DIR = path.join(REPO, 'remote', 'gateway');
const PWA_DIR = path.join(REPO, 'remote', 'pwa');
const configMod = await import(pathToFileURL(path.join(GW_DIR, 'config.mjs')).href);
const serverMod = await import(pathToFileURL(path.join(GW_DIR, 'server.mjs')).href);
const wsClientMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'ws-client.mjs')).href);
const tapSessionMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'tap-session.mjs')).href);
const CID_A = '11111111-1111-4111-8111-111111111111';
const CID_B = '22222222-2222-4222-8222-222222222222';

async function generateTestIdentity(deviceId = 'dev-correctness-1') {
  const kp = await crypto.webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  return { deviceId, privateKey: kp.privateKey, publicKey: kp.publicKey, role: 'steer' };
}

async function signHello(privateKey, { nonce, deviceId, lastSeq = 0, lastEpoch = '' }) {
  const payload = `maga-remote/1:hello:${nonce}:${deviceId}:${lastSeq ?? 0}:${lastEpoch || ''}`;
  const sigBuf = await crypto.webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, new TextEncoder().encode(payload));
  return Buffer.from(sigBuf).toString('base64url');
}

function installBrowserMockEnv({ autoRespond = null } = {}) {
  const keys = ['window', 'document', 'fetch', 'WebSocket', 'localStorage', 'navigator'];
  const saved = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])), winListeners = new Map(), docListeners = new Map();
  const sockets = []; let nonceSeq = 0;
  const addListener = (map, ev, fn) => { if (!map.has(ev)) map.set(ev, new Set()); map.get(ev).add(fn); };
  const removeListener = (map, ev, fn) => { map.get(ev)?.delete(fn); };
  class ControllableMockWs {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url) {
      this.url = url; this.readyState = ControllableMockWs.OPEN; this._handlers = new Map();
      this.sent = []; this.closeEvents = []; sockets.push(this);
      setTimeout(() => { if (this.readyState === ControllableMockWs.OPEN) { this.emit('open', {}); } }, 0);
    }
    addEventListener(ev, fn) { if (!this._handlers.has(ev)) this._handlers.set(ev, new Set()); this._handlers.get(ev).add(fn); }
    emit(ev, payload) { for (const fn of Array.from(this._handlers.get(ev) || [])) { fn(payload); } }
    emitJson(obj) { this.emit('message', { data: JSON.stringify(obj) }); }
    send(raw) { const msg = JSON.parse(raw); this.sent.push(msg); autoRespond?.(this, msg); }
    close(code = 1000, reason = '') {
      if (this.readyState === ControllableMockWs.CLOSED) return;
      this.readyState = ControllableMockWs.CLOSED; this.closeEvents.push({ code, reason }); this.emit('close', { code, reason });
    } }
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true,
    value: { location: { protocol: 'https:', host: 'remote.example.test' }, addEventListener: (ev, fn) => addListener(winListeners, ev, fn),
      removeEventListener: (ev, fn) => removeListener(winListeners, ev, fn) },
  });
  Object.defineProperty(globalThis, 'document', { configurable: true, writable: true,
    value: { visibilityState: 'visible', addEventListener: (ev, fn) => addListener(docListeners, ev, fn),
      removeEventListener: (ev, fn) => removeListener(docListeners, ev, fn) },
  });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, writable: true, value: { onLine: true } });
  const storage = new Map();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true,
    value: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k),
    } });
  Object.defineProperty(globalThis, 'fetch', { configurable: true, writable: true,
    value: async () => { nonceSeq += 1; return { ok: true, status: 200, json: async () => ({ nonce: `n-${nonceSeq}` }) }; },
  });
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, writable: true, value: ControllableMockWs });
  return { sockets, dispatchWindow(ev) { for (const fn of Array.from(winListeners.get(ev) || [])) fn(); },
    dispatchDocument(ev) { for (const fn of Array.from(docListeners.get(ev) || [])) fn(); },
    restore() { for (const [k, desc] of saved.entries()) { if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k]; } },
  };
}

function createHarnessState(identity) {
  return { identity, wsStatus: 'disconnected', wsDetail: '', wsRttMs: null, hostAttached: true, source: 'cdp', capabilities: {}, conversations: [],
    tapProjects: [], tapProjectSortMode: 'recent', selectedId: '', mobileView: 'list', mobileTab: 'chats', inboxOpen: false, inboxData: null,
    includeSubagents: false, snapshots: new Map(), streams: new Map(), draftText: '', draftMedia: [], draftMediaByCid: new Map(), draftIdempotencyKey: '',
    loadingOlderCid: '', turboConfirmedCids: new Set(), newChatTurboDefault: false, turboWriteConfirmed: false, resumeState: null, studioOverview: null,
    modelCatalog: null, modelPopoverOpen: false, contextPopoverOpen: false, streamStartedAt: 0, actionError: '', actionNotice: '', snapshotLoading: false,
    snapshotError: '', pendingFocusTarget: '', slashCommands: [], sendBusy: false,
  };
}

function createControllerForTest(state) {
  const noop = () => {};
  return tapSessionMod.createTapSessionController({
    state,
    alertManager: {
      observeConversations: noop, markRead: noop, isEnabled: () => false, isIncludeProjectEnabled: () => false, getUnreadIds: () => new Set(),
    }, mobileHistory: { bind: noop, enterDetail: noop }, getWorkspaceRefs: () => null, getResolvedLayoutMode: () => 'desktop',
    ensureGlobalUiListeners: noop, updateGlobalPreset: noop, setActionNotice: noop, resetCancelConfirm: noop, refreshModels: noop,
    refreshDecisionInbox: noop, renderWorkspace: noop, renderTopStatus: noop, renderStudioPanels: noop, renderFilterChips: noop,
    renderSidebarProjectsBar: noop, renderSidebarList: noop, renderDetailTimeline: noop, renderDecisionInbox: noop, renderMoreMenu: noop,
    syncComposerControls: noop,
  });
}

function respondToSnapshot({ sock, reqId }, cascadeId, texts, idx = 0, extra = {}) {
  const steps = texts.map((text, i) => ({ text, idx: idx + i, type: i ? 'PLANNER_RESPONSE' : 'USER_INPUT', status: 'DONE' }));
  sock.emitJson({ type: 'res', reqId, ok: true, result: { cascadeId, status: 'IDLE', steps, waitingSteps: [], streamingText: '', resumeState: null, ...extra } });
}
function deferSnapshots(snapReqs, epoch, health) {
  return installBrowserMockEnv({ autoRespond(sock, msg) {
    if (msg.type === 'hello') sock.emitJson({ type: 'welcome', epoch, seq: 1, health, conversations: [] });
    else if (msg.type === 'req' && msg.method === 'convo.snapshot') snapReqs.push({ sock, reqId: msg.reqId, params: msg.params });
    else if (msg.type === 'req') sock.emitJson({ type: 'res', reqId: msg.reqId, ok: true, result: { ok: true } });
  } });
}
async function snapshotSession(epoch) {
  const identity = await generateTestIdentity(), snapReqs = [], env = deferSnapshots(snapReqs, epoch, { hostAttached: true, globalPreset: 2 });
  const state = createHarnessState(identity);
  return { env, state, controller: createControllerForTest(state), snapReqs };
}

async function readJson(reader) { return JSON.parse((await reader.nextFrame()).payload); }

test('P0: delayed reconnect snapshot for A arriving after selecting B leaves B completely uncontaminated', async () => {
  const { env, state, controller, snapReqs: pendingSnapReqs } = await snapshotSession('ep-1');
  try {
    controller.startWorkspaceSession(); await waitFor(() => env.sockets.length === 1 && state.wsStatus === 'connected', { timeout: 2000 });
    const selA = controller.selectConversation(CID_A); await waitFor(() => pendingSnapReqs.length >= 1, { timeout: 2000 }); const initA = pendingSnapReqs.shift();
    respondToSnapshot(initA, CID_A, ['Initial A']);
    await selA; env.sockets[0].close(4000, 'network_switch');
    await waitFor(() => env.sockets.length >= 2 && pendingSnapReqs.some((r) => r.sock === env.sockets[1] && r.params.cascadeId === CID_A),
      { timeout: 3000 });
    const reconnectSnapA = pendingSnapReqs.find((r) => r.sock === env.sockets[1] && r.params.cascadeId === CID_A), selB = controller.selectConversation(CID_B);
    await waitFor(() => pendingSnapReqs.some((r) => r.sock === env.sockets[1] && r.params.cascadeId === CID_B), { timeout: 2000 });
    const snapBReq = pendingSnapReqs.find((r) => r.sock === env.sockets[1] && r.params.cascadeId === CID_B);
    respondToSnapshot(snapBReq, CID_B, ['Only B message']);
    await selB;
    reconnectSnapA.sock.emitJson({ type: 'res', reqId: reconnectSnapA.reqId, ok: true,
      result: { cascadeId: CID_A, status: 'RUNNING',
        steps: [
          { idx: 0, type: 'USER_INPUT', status: 'DONE', text: 'A secret prompt' },
          { idx: 1, type: 'PLANNER_RESPONSE', status: 'RUNNING', text: 'A partial reply' },
        ], waitingSteps: [{ stepIndex: 1, title: 'A approval card', waitingStepHash: 'sha-a' }], streamingText: 'A live stream text',
        resumeState: { ok: true, interrupted: true, lastIdx: 1, reason: 'aborted' } },
    });
    await delay(25); assert.equal(state.selectedId, CID_B); const bSnap = state.snapshots.get(CID_B);
    assert.deepEqual([bSnap.steps.length, bSnap.steps[0].text, bSnap.waitingSteps, state.streams.has(CID_B)], [1, 'Only B message', [], false]);
    assert.equal(state.resumeState, null);
    const rejected = controller.applySnapshot(CID_B, { cascadeId: CID_A, status: 'RUNNING', steps: [{ idx: 0, text: 'spoofed' }] });
    assert.deepEqual([rejected, state.snapshots.get(CID_B).steps[0].text], [false, 'Only B message']);
  } finally { controller.dispose(); env.restore(); }
});

test('P0: rapid A -> B -> A switch rejects stale A reply from earlier selectionGeneration', async () => {
  const { env, state, controller, snapReqs } = await snapshotSession('ep-aba');
  try {
    controller.startWorkspaceSession(); await waitFor(() => state.wsStatus === 'connected', { timeout: 2000 });
    const pA1 = controller.selectConversation(CID_A), pB = controller.selectConversation(CID_B), pA2 = controller.selectConversation(CID_A);
    await waitFor(() => snapReqs.length === 3, { timeout: 2000 }); const [reqA1, reqB, reqA2] = snapReqs; assert.equal(reqA1.params.cascadeId, CID_A);
    assert.equal(reqB.params.cascadeId, CID_B); assert.equal(reqA2.params.cascadeId, CID_A);
    respondToSnapshot(reqA1, CID_A, ['STALE A GEN 1'], 0, { resumeState: { ok: true, interrupted: true, lastIdx: 0 } });
    await pA1; assert.deepEqual([state.snapshots.has(CID_A), state.resumeState, state.snapshotLoading], [false, null, true]);
    reqB.sock.emitJson({
      type: 'res', reqId: reqB.reqId, ok: true, result: { cascadeId: CID_B, status: 'IDLE', steps: [{ idx: 0, text: 'OLD B' }], waitingSteps: [] },
    });
    await pB; assert.equal(state.snapshots.has(CID_B), false);
    respondToSnapshot(reqA2, CID_A, ['FRESH A GEN 3']);
    await pA2; assert.equal(state.selectedId, CID_A);
    assert.deepEqual([state.snapshotLoading, state.snapshots.get(CID_A)?.steps?.[0]?.text], [false, 'FRESH A GEN 3']);
  } finally { controller.dispose(); env.restore(); }
});

test('P0: out-of-order same-CID head snapshots ignore stale serial 1 while keeping older-page pagination intact', async () => {
  const { env, state, controller, snapReqs } = await snapshotSession('ep-ooo');
  try {
    controller.startWorkspaceSession(); await waitFor(() => state.wsStatus === 'connected', { timeout: 2000 });
    const head1 = controller.selectConversation(CID_A), head2 = controller.fetchAndRenderSnapshot(CID_A);
    await waitFor(() => snapReqs.length === 2, { timeout: 2000 }); const [req1, req2] = snapReqs;
    const more = { hasMore: true, nextBeforeIdx: 10 };
    respondToSnapshot(req2, CID_A, ['HEAD-2-10', 'HEAD-2-11'], 10, more);
    await head2; assert.deepEqual(state.snapshots.get(CID_A).steps.map((s) => s.text), ['HEAD-2-10', 'HEAD-2-11']);
    respondToSnapshot(req1, CID_A, ['STALE-HEAD-1'], 10, more);
    await head1; assert.deepEqual(state.snapshots.get(CID_A).steps.map((s) => s.text), ['HEAD-2-10', 'HEAD-2-11']);
    const pagePromise = controller.handleLoadOlderMessages(CID_A, 10), head3Promise = controller.fetchAndRenderSnapshot(CID_A);
    await waitFor(() => snapReqs.length === 4, { timeout: 2000 }); const pageReq = snapReqs[2], head3Req = snapReqs[3];
    assert.deepEqual([pageReq.params.beforeIdx, head3Req.params.beforeIdx], [10, undefined]);
    respondToSnapshot(head3Req, CID_A, ['HEAD-3-10', 'HEAD-3-11', 'HEAD-3-12'], 10, more);
    await head3Promise;
    respondToSnapshot(pageReq, CID_A, ['OLDER-8', 'OLDER-9'], 8, { hasMore: false, nextBeforeIdx: null });
    await pagePromise; assert.deepEqual(state.snapshots.get(CID_A).steps.map((s) => s.idx), [8, 9, 10, 11, 12]);
    assert.equal(state.snapshots.get(CID_A).hasMore, false);
  } finally { controller.dispose(); env.restore(); }
});

test('P0/P1: socket replacement (connectionGeneration bump) invalidates old pending snapshot & old probe timer', async () => {
  const identity = await generateTestIdentity(), snapshotsDelivered = [], snapReqs = [];
  let client = null;
  const env = deferSnapshots(snapReqs, 'ep-gen', { hostAttached: true });
  try {
    client = wsClientMod.createRemoteWsClient(identity, { resumeProbeMs: 45, onSnapshot: (cid, snap, meta) => snapshotsDelivered.push({ cid, snap, meta }) });
    await waitFor(() => env.sockets.length === 1 && client.getStats().connected, { timeout: 2000 });
    const sock1 = env.sockets[0], gen1 = client.getStats().connectionGeneration, watch1 = client.watchConversation(CID_A).catch(() => null);
    await waitFor(() => snapReqs.length === 1, { timeout: 2000 }); const sock1SnapReq = snapReqs[0]; env.dispatchWindow('focus');
    assert.equal(client.getStats().probeInFlight, true);
    sock1.close(4000, 'network_switch'); await watch1; await waitFor(() => env.sockets.length === 2 && client.getStats().connected, { timeout: 3000 });
    const sock2 = env.sockets[1], gen2 = client.getStats().connectionGeneration;
    assert.ok(gen2 > gen1, 'replacement socket must have strictly higher connectionGeneration');
    sock1.emitJson({
      type: 'res', reqId: sock1SnapReq.reqId, ok: true, result: { cascadeId: CID_A, status: 'IDLE', steps: [{ idx: 0, text: 'STALE SOCK1' }] },
    });
    await delay(90); assert.equal(sock2.readyState, 1, 'stale probe timer from socket 1 must NOT close socket 2'); assert.equal(client.getStats().connected, true);
    const sock2SnapReq = snapReqs.find((r) => r.sock === sock2 && r.params.cascadeId === CID_A);
    assert.ok(sock2SnapReq, 'socket 2 should dispatch syncWatchOnServer snapshot for CID_A');
    sock2.emitJson({
      type: 'res', reqId: sock2SnapReq.reqId, ok: true, result: { cascadeId: CID_A, status: 'IDLE', steps: [{ idx: 0, text: 'FRESH SOCK2' }] },
    });
    await waitFor(() => snapshotsDelivered.length === 1, { timeout: 2000 }); assert.equal(snapshotsDelivered[0].cid, CID_A);
    assert.equal(snapshotsDelivered[0].meta.connectionGeneration, gen2); assert.equal(snapshotsDelivered[0].meta.requestedCid, CID_A);
    assert.equal(snapshotsDelivered[0].snap.steps[0].text, 'FRESH SOCK2');
  } finally { client?.dispose(); env.restore(); }
});

test('P1: ws-server welcome-buffer overflow (>512 frames) surfaces overflow/resyncRequired & ws-client triggers bounded resync', async (t) => {
  const tmpRoot = makeTmpDir(t, 'maga-rem-ovf-'), remoteDir = path.join(tmpRoot, 'remote'), distDir = path.join(tmpRoot, 'dist');
  fs.mkdirSync(remoteDir, { recursive: true }); fs.mkdirSync(distDir, { recursive: true });
  fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><html><body>ok</body></html>');
  let gw = null; const openSockets = [];
  try {
    let tapListener = null, releaseList = null, releaseHealth = null, holdHealth = false;
    const mockUds = { onTap: (fn) => { tapListener = fn; return () => { tapListener = null; }; },
      onConnect: () => () => {},
      request: async (method) => {
        if (method === 'convo.list') {
          await new Promise((r) => { releaseList = r; });
          return { source: 'cdp', globalPreset: 2, conversations: [{ id: CID_A, title: 'A', status: 'IDLE' }] };
        }
        if (method === 'bridge.health') {
          if (holdHealth) { await new Promise((r) => { releaseHealth = r; }); }
          return { ok: true, hostAttached: true, globalPreset: 2, capabilities: {} };
        }
        return { ok: true };
      }, close: () => {},
    };
    gw = await serverMod.createGatewayServer({ remoteDir, pwaDistDir: distDir, udsClient: mockUds, port: 0, writePid: false, pingIntervalMs: 60_000 });
    const id = await generateTestIdentity('dev-overflow'), publicKeyJwk = await crypto.webcrypto.subtle.exportKey('jwk', id.publicKey);
    configMod.writePairing({ code: 'OVF123', expiresAt: Date.now() + 60_000, role: 'steer', gatewayFingerprint: gw.gatewayFingerprint }, { remoteDir });
    const pairRes = await (
      await fetch(`http://127.0.0.1:${gw.port}/api/pair/complete`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'OVF123', deviceName: 'OverflowTest', publicKeyJwk, turboAcknowledged: true }) })
    ).json();
    assert.equal(pairRes.ok, true);
    const ch1 = await (await fetch(`http://127.0.0.1:${gw.port}/api/auth/challenge`)).json();
    const sig1 = await signHello(id.privateKey, { nonce: ch1.nonce, deviceId: pairRes.deviceId, lastSeq: 0, lastEpoch: '' });
    const ws1 = await rawWsUpgrade(gw.port); openSockets.push(ws1.socket); const reader1 = readServerFrames(ws1.socket, ws1.head);
    sendWsJson(ws1.socket, {
            type: 'hello', protocol: 'maga-remote/1', deviceId: pairRes.deviceId, nonce: ch1.nonce, signature: sig1, lastSeq: 0, lastEpoch: '',
          });
    await waitFor(() => typeof releaseList === 'function', { timeout: 2000 });
    for (let i = 0; i < 530; i += 1) { tapListener({ kind: 'stream', ts: Date.now(), data: { cascadeId: CID_A, chunk: `c${i}`, offset: i } }); }
    releaseList();
    const welcomeMsg = await readJson(reader1); assert.equal(welcomeMsg.type, 'welcome');
    assert.equal(welcomeMsg.overflow, true, 'welcome must surface overflow: true when >512 frames buffered');
    assert.equal(welcomeMsg.resyncRequired, true, 'welcome must surface resyncRequired: true');
    assert.equal(welcomeMsg.droppedFrames, 18, '530 - 512 = 18 dropped frames');
    tapListener({ kind: 'summaries', ts: Date.now(), data: { changed: [{ id: CID_A, title: 'Live After Overflow' }] } });
    const nextAfterWelcome = await readJson(reader1);
    assert.deepEqual([nextAfterWelcome.type, nextAfterWelcome.kind, nextAfterWelcome.data.changed[0].title], ['delta', 'summaries', 'Live After Overflow']);
    const replaySeq = nextAfterWelcome.seq, replayEpoch = welcomeMsg.epoch; ws1.socket.destroy(); holdHealth = true;
    const ch2 = await (await fetch(`http://127.0.0.1:${gw.port}/api/auth/challenge`)).json();
    const sig2 = await signHello(id.privateKey, { nonce: ch2.nonce, deviceId: pairRes.deviceId, lastSeq: replaySeq, lastEpoch: replayEpoch });
    const ws2 = await rawWsUpgrade(gw.port); openSockets.push(ws2.socket); const reader2 = readServerFrames(ws2.socket, ws2.head);
    sendWsJson(ws2.socket, {
            type: 'hello', protocol: 'maga-remote/1', deviceId: pairRes.deviceId, nonce: ch2.nonce, signature: sig2, lastSeq: replaySeq,
            lastEpoch: replayEpoch,
          });
    await waitFor(() => typeof releaseHealth === 'function', { timeout: 2000 });
    for (let i = 0; i < 520; i += 1) { tapListener({ kind: 'stream', ts: Date.now(), data: { cascadeId: CID_A, chunk: `d${i}`, offset: i } }); }
    releaseHealth();
    const deltasMsg = await readJson(reader2);
    assert.deepEqual([deltasMsg.type, deltasMsg.overflow, deltasMsg.resyncRequired, deltasMsg.droppedFrames], ['deltas', true, true, 8]);
    ws2.socket.destroy();
    const resyncEvents = [];
    const env = installBrowserMockEnv({ autoRespond(sock, msg) {
        if (msg.type === 'hello') {
          sock.emitJson({
            type: 'welcome', epoch: 'ep-ovf-client', seq: 1, overflow: true, resyncRequired: true, droppedFrames: 18, health: { hostAttached: true },
            conversations: [],
          });
        } },
    });
    let client = null;
    try {
      client = wsClientMod.createRemoteWsClient(id, { onResyncRequired: (info) => resyncEvents.push(info) });
      await waitFor(() => resyncEvents.length === 1, { timeout: 2000 });
      env.sockets[0].emitJson({ type: 'deltas', epoch: 'ep-ovf-client', seq: 2, items: [], overflow: true, resyncRequired: true, droppedFrames: 5 });
      assert.equal(resyncEvents.length, 1, 'resync per socket generation must be bounded');
      assert.deepEqual([resyncEvents[0].reason, resyncEvents[0].droppedFrames], ['welcome_buffer_overflow', 18]);
    } finally { client?.dispose(); env.restore(); }
  } finally { for (const s of openSockets) { try { s.destroy(); } catch {} } await gw?.close().catch(() => {}); }
});

test('P1: 4 lifecycle events coalesce into a single liveness probe, clear on inbound activity, and respect server heartbeat freshness', async () => {
  const identity = await generateTestIdentity();
  const env = installBrowserMockEnv({ autoRespond(sock, msg) {
      if (msg.type === 'hello') { sock.emitJson({ type: 'welcome', epoch: 'ep-probe', seq: 1, health: { hostAttached: true }, conversations: [] }); }
    } });
  let client = null;
  try {
    client = wsClientMod.createRemoteWsClient(identity, { resumeProbeMs: 60, pingIntervalMs: 35, inboundGraceMs: 250 });
    await waitFor(() => env.sockets.length === 1 && client.getStats().connected, { timeout: 2000 }); const sock = env.sockets[0]; sock.sent.length = 0;
    env.dispatchWindow('online'); env.dispatchWindow('pageshow'); env.dispatchWindow('focus');
    env.dispatchDocument('visibilitychange');
    const pingsSent = sock.sent.filter((m) => m.type === 'ping');
    assert.equal(pingsSent.length, 1, '4 simultaneous lifecycle events must coalesce into exactly 1 probe ping');
    assert.equal(client.getStats().probeInFlight, true);
    sock.emitJson({ type: 'ping', ts: Date.now() }); assert.equal(client.getStats().probeInFlight, false);
    assert.equal(sock.sent.filter((m) => m.type === 'pong').length, 1);
    await delay(95); assert.equal(sock.readyState, 1, 'socket must remain open after probe cleared by inbound activity');
    assert.equal(sock.sent.filter((m) => m.type === 'ping').length, 1, 'recent inbound server heartbeat must suppress redundant periodic client pings');
    env.dispatchWindow('focus'); assert.equal(client.getStats().probeInFlight, true); assert.equal(sock.sent.filter((m) => m.type === 'ping').length, 2);
    await waitFor(() => sock.readyState === 3, { timeout: 1000, label: 'unanswered probe closes socket' });
    assert.deepEqual([sock.closeEvents[0]?.code, sock.closeEvents[0]?.reason], [4000, 'resume_probe_timeout']);
  } finally { client?.dispose(); env.restore(); }
});

test('Desktop draft guard ignores only unaccepted Codex suggestions and preserves real input', async (t) => {
  const { JSDOM } = await import('jsdom'), dom = new JSDOM('<div class="ProseMirror" data-codex-composer contenteditable="true"></div>');
  t.after(() => dom.window.close());
  const editor = dom.window.document.querySelector('.ProseMirror'); editor.getClientRects = () => [{ width: 400, height: 40 }];
  const tmp = makeTmpDir(t, 'codex-suggestion-');
  const mock = await createMockCdpServer({ onRpc: req => {
    if (req.method === 'thread/read') return { result: { thread: { id: 'th-1', cwd: tmp, status: { type: 'idle' } } } };
    if (req.method === 'turn/start') return { result: { turn: { id: 'turn-1', status: 'inProgress' } } };
    return { result: {} };
  } });
  t.after(() => mock.close());
  const doc = mock.mainVm.ctx.document, query = doc.querySelectorAll;
  doc.querySelectorAll = sel => sel.includes('[data-codex-composer][contenteditable="true"]') ? [editor] : query(sel);
  const adapter = createCodexAdapter({ remoteDir: tmp, codexHome: tmp, config: { cdpPort: mock.port, autoReconnect: false } }); t.after(() => adapter.close());
  const suggestion = '<span class="ProseMirror-widget" data-cumberbatch inert aria-hidden="true" contenteditable="false">'
    + '<span class="cumberbatch-content"><p>自动建议</p></span><span contenteditable="false">按 Tab 键接受</span></span>';
  const paragraph = editor.ownerDocument.createElement('p'); paragraph.setAttribute('data-empty-paragraph', 'true');
  paragraph.innerHTML = '\u200b' + suggestion + '<br class="ProseMirror-trailingBreak">'; editor.append(paragraph);
  const original = editor.innerHTML; await adapter.ensureStarted(); const inspect = async () => (await adapter._cdp.inspectDesktopUi()).composer;
  assert.equal((await inspect()).hasUnsentDraft, false); assert.equal((await inspect()).draftText, ''); assert.equal(editor.innerHTML, original);
  paragraph.prepend('用户草稿');
  await assert.rejects(() => adapter.sendMessage({ threadId: 'th-1', text: 'mobile' }),
    err => err.code === 'desktop_has_unsent_draft' && err.detail === '用户草稿');
  assert.equal(mock.rpcCalls.some(c => c.method === 'turn/start'), false);
  assert.ok(editor.querySelector('[data-cumberbatch]'), 'inspecting the preview must not mutate the editor');
  editor.textContent = '自动建议 按 Tab 键接受'; assert.equal((await inspect()).hasUnsentDraft, true, 'typed or accepted text is real input');
  editor.innerHTML = '<span contenteditable="false">@file</span>' + suggestion; assert.equal((await inspect()).draftText, '@file');
  paragraph.firstChild.remove(); editor.replaceChildren(paragraph);
  assert.equal((await adapter.sendMessage({ threadId: 'th-1', text: 'mobile' })).mode, 'turn_started');
  assert.equal(mock.rpcCalls.filter(c => c.method === 'turn/start').length, 1); assert.equal(editor.innerHTML, original);
});

test('Manager timeline keeps mobile messages visible after turn completion without reloading the thread', async (t) => {
  const tmpDir = makeTmpDir(t, 'codex-live-'), mock = await createMockCdpServer(), subscriptions = []; let connect;
  function managerFactory() {
    if (false) { messagePortReadOrigin(); getRemoteMain(); }
    return { subscribe({ type, methods, listener }) {
        if (type !== 'notification') return () => {};
        const sub = { methods, listener, onRpcBroken(fn) { this.breakConnection = fn; }, dispose() { this.closed = true; } }; subscriptions.push(sub);
        return Promise.resolve(sub);
      } };
  }
  const appServices = { appServer: { request: async ({ request }) => ({ type: 'mcp-response', message: { id: request.id, result: {} } }) },
    appServerManagers: { subscribe(host, fn) { connect = (generation) => fn({ status: 'ready', directPortGeneration: generation }); connect(1); } },
  };
  mock.mainVm.ctx.__webpack_require__ = Object.assign(() => ({}), { c: { services: { exports: { appServices, managerFactory } } } });
  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'r'), codexHome: tmpDir, config: { cdpPort: mock.port, autoReconnect: false } });
  t.after(async () => { await adapter.close(); await mock.close(); });
  const state = createInitialCodexState();
  const handlers = { codex_turn: applyCodexTurnEvent, codex_item: applyCodexItemEvent, codex_stream: applyCodexStreamDelta }, turns = [];
  adapter.onDelta(({ kind, data }) => { handlers[kind]?.(state, data); if (kind === 'codex_turn') turns.push(data.phase); });
  await adapter.ensureStarted(); const ready = () => mock.mainVm.ctx.__agyCodexTap.getManagerStatus().timelineConnected; await pollUntil(ready);
  const threadId = 'th-mobile', turnId = 'turn-mobile', visible = () => getCodexVisibleSteps(state, threadId).map((step) => step.text);
  function push(method, payload, mirror = false) {
    const params = { threadId, turnId, ...payload }, sub = subscriptions.at(-1); assert.ok(sub.methods.includes(method));
    if (mirror) mock.pushNotification(method, params);
    sub.listener({ method, params });
  }
  push('turn/started', { turn: { id: turnId, status: 'inProgress' } }, true);
  const user = { id: 'user', type: 'userMessage', content: [{ type: 'text', text: 'Hello' }] }; push('item/started', { item: user }, true);
  push('item/completed', { item: user }); push('item/started', { item: { id: 'agent', type: 'agentMessage', text: '' } }, true);
  push('item/agentMessage/delta', { itemId: 'agent', delta: 'Hi' }, true); await pollUntil(() => visible()[1]); assert.deepEqual(visible(), ['Hello', 'Hi']);
  push('item/completed', { item: { id: 'agent', type: 'agentMessage', text: 'Hi there' } });
  push('turn/completed', { turn: { id: turnId, status: 'completed', items: [] } }, true); await pollUntil(() => turns.includes('completed'));
  assert.deepEqual([turns, visible()], [['started', 'completed'], ['Hello', 'Hi there']]);
  connect(2); await pollUntil(ready); assert.equal(subscriptions[0].closed, true);
  subscriptions[0].listener({ method: 'turn/started', params: { threadId, turn: { id: 'stale' } } }); subscriptions[1].breakConnection();
  assert.equal(ready(), false);
  mock.pushNotification('turn/started', { threadId, turn: { id: 'fallback' } }); await pollUntil(() => state.streams[threadId].activeTurnId === 'fallback');
  assert.deepEqual(turns, ['started', 'completed', 'started']);
});

test('Live Codex terminals ignore transient commands and stale replies across reconnects', async () => {
  const thread = { id: 'one', isRunning: true }, threads = new Map([[thread.id, thread]]); let time = 0, loaded = true, missing = false, reply, reads = 0;
  const client = { async rpc(method, params) {
      reads++;
      if (missing) throw Object.assign(new Error('unsupported'), { rpcCode: -32601 });
      if (method === 'thread/loaded/list') return { data: loaded ? ['one'] : [] };
      if (reply) return reply;
      if (params.cursor) return { data: [{ itemId: 'dup', command: 'npm run dev -- private' }] };
      return { data: [{ itemId: 'dup', command: 'npm run dev -- private' }], nextCursor: 'next' };
    } };
  const bg = createBackgroundTasks({ client, threads, isOnline: () => true, emit: () => {}, now: () => time });
  await Promise.all([bg.refresh(), bg.refresh(true)]); assert.deepEqual([reads, thread.backgroundTasks], [3, undefined]); time += 20000;
  await bg.refresh(); assert.deepEqual(thread.backgroundTasks, [{ id: 'dup', title: 'npm run dev' }]); loaded = false;
  await bg.refresh(true); assert.equal(thread.backgroundRunning, false); loaded = true;
  thread.isRunning = false;
  let resolve;
  reply = new Promise((r) => { resolve = r; });
  const pending = bg.refresh(true); await new Promise((r) => setImmediate(r)); bg.reset();
  resolve({ data: [{ itemId: 'stale', command: 'python secret.py' }] }); await pending; assert.equal(thread.backgroundRunning, false);
  missing = true; await bg.refresh(true);
  const attempts = reads; await bg.refresh(true); assert.equal(reads, attempts);
  assert.equal(terminalTitle('# task: 神魔中控监听\npython -X utf8 tools/agent/watch.py --loop'), '神魔中控监听');
  assert.equal(terminalTitle('python -X utf8 tools/agent/dispatch.py start --task T-0334 --foreground'), 'dispatch.py T-0334');
  assert.equal(terminalTitle('TOKEN=secret npm run dev'), '后台终端');
});

test('Codex background terminals are scoped to loaded conversations, stripped of arguments and cleared on exit', async (t) => {
  const tmpDir = makeTmpDir(t, 'codex-terminals-'), queries = [];
  let terminals = [{ itemId: 'exec-1', command: 'python -X utf8 tools/agent/watch.py --loop --password secret', cwd: 'C:/private', osPid: 8123 }];
  const mockCdp = await createMockCdpServer({ onRpc(req) {
      if (req.method === 'thread/list') return { result: { data: [{ id: 'th-test', cwd: tmpDir, status: { type: 'idle' } }] } };
      if (req.method === 'thread/loaded/list') return { result: { data: ['th-test', 'not-on-phone'] } };
      if (req.method === 'thread/backgroundTerminals/list') { queries.push(req.params.threadId); return { result: { data: terminals } }; }
      if (req.method === 'thread/read') return { result: { thread: { id: 'th-test', cwd: tmpDir, status: { type: 'idle' } } } };
      return { result: { data: [] } };
    } });
  const adapter = createCodexAdapter({
    remoteDir: path.join(tmpDir, 'remote'), codexHome: path.join(tmpDir, 'codex'), config: { cdpPort: mockCdp.port, autoReconnect: false },
  });
  t.after(async () => { await adapter.close(); await mockCdp.close(); });
  const changes = [];
  adapter.onDelta(({ kind, data }) => { if (kind === 'codex_summaries') changes.push(...data.changed.filter((x) => x.backgroundTasks)); });
  await adapter.ensureStarted(); await adapter.listThreads(); await adapter.refreshBackgroundTasks();
  const tasks = [{ id: 'exec-1', title: 'watch.py --loop' }];
  assert.deepEqual([changes, queries], [[{ id: 'th-test', backgroundRunning: true, backgroundTasks: tasks }], ['th-test']]);
  assert.deepEqual((await adapter.listThreads()).threads[0].backgroundTasks, tasks);
  assert.deepEqual((await adapter.watchThread('th-test')).thread.backgroundTasks, tasks);
  await adapter.refreshBackgroundTasks(true); assert.equal(changes.length, 1); terminals = [];
  await adapter.refreshBackgroundTasks(true); assert.deepEqual(changes[1], { id: 'th-test', backgroundRunning: false, backgroundTasks: [] });
  assert.equal((await adapter.listThreads()).threads[0].isRunning, false);
});

test('Desktop manual thread switch pushes activeDesktopThreadId via sidebar selection without leaking hidden response nodes', async (t) => {
  const tmpDir = makeTmpDir(t, 'agy-codex-active-'), codexHome = path.join(tmpDir, 'codex-home'); fs.mkdirSync(codexHome, { recursive: true });
  const mockCdp = await createMockCdpServer({ onRpc: (req) => {
      if (req.method === 'thread/list') {
        return { result: { data: [{ id: 'th-1', title: 'One', cwd: tmpDir, status: { type: 'idle' } }, { id: 'th-2', title: 'Two', cwd: tmpDir, status: { type: 'idle' } }], nextCursor: null } };
      }
      return { result: { data: [] } };
    } });
  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'remote'), codexHome, config: { cdpPort: mockCdp.port, autoReconnect: false } });
  const deltas = []; adapter.onDelta((d) => deltas.push(d));
  t.after(async () => { await adapter.close(); await mockCdp.close();  });
  await adapter.ensureStarted(); assert.equal(adapter.getStatus().activeDesktopThreadId, 'th-1'); deltas.length = 0;
  mockCdp.mainVm.state.selectedSidebar = { rawThreadId: 'local:th-2', hostId: 'local', title: 'Two', projectId: '' };
  mockCdp.mainVm.state.visibleResponseThreadId = ''; mockCdp.mainVm.state.hiddenResponseThreadId = 'th-1';
  vm.runInContext('document.dispatchDocEvent("click")', mockCdp.mainVm.ctx);
  const swDelta = await pollUntil(() => deltas.find((d) => d.kind === 'codex_status' && d.data?.activeDesktopThreadId === 'th-2'), 1500);
  assert.deepEqual([swDelta.data.activeDesktopThreadId, adapter.getStatus().activeDesktopThreadId], ['th-2', 'th-2']);
  const uiNow = vm.runInContext('window.__agyCodexTap.inspectDesktopUi()', mockCdp.mainVm.ctx);
  assert.deepEqual([uiNow.activeThreadId, uiNow.visibleResponseThreadId], ['th-2', '']);
  deltas.length = 0; mockCdp.mainVm.state.selectedSidebar = { rawThreadId: 'local:client-new-thread:draft-1', hostId: 'local', title: 'New', projectId: '' };
  vm.runInContext('document.dispatchDocEvent("click")', mockCdp.mainVm.ctx);
  const clrDelta = await pollUntil(() => deltas.find((d) => d.kind === 'codex_status' && d.data?.activeDesktopThreadId === ''), 1500);
  assert.deepEqual([clrDelta.data.activeDesktopThreadId, adapter.getStatus().activeDesktopThreadId], ['', '']);
});

test('Codex desktop thread/started publishes normalized local rows and skips hidden threads', async (t) => {
  const tmp = makeTmpDir(t, 'codex-live-start-'), repo = path.join(tmp, 'local-project');
  const mock = await createMockCdpServer({
    onRpc: req => ({ result: { data: req.method === 'project/list' ? [{ id: 'app-p', name: 'Local', roots: [repo] }] : [] } }),
  });
  t.after(() => mock.close());
  const adapter = createCodexAdapter({ remoteDir: tmp, codexHome: tmp, config: { cdpPort: mock.port, autoReconnect: false } }); t.after(() => adapter.close());
  const rows = [];
  adapter.onDelta(d => { if (d.kind === 'codex_summaries') rows.push(...d.data.changed); });
  await adapter.ensureStarted(); await adapter.listProjects(); const started = thread => mock.pushNotification('thread/started', { thread });
  started({ id: 'temp', ephemeral: true }); started({ id: 'hidden', threadSource: 'ambient_suggestions' }); started({ id: 'archived', archived: true });
  started({ id: 'draft' }); started({ id: 'fresh', projectId: null, cwd: repo, name: 'New chat', status: { type: 'idle' } });
  const row = await pollUntil(() => rows.find(r => r.id === 'fresh')); assert.deepEqual(rows.map(r => r.id), ['draft', 'fresh']);
  assert.deepEqual([rows[0].title, row.title, row.projectId, row.projectName], [undefined, 'New chat', 'app-p', 'Local']);
});
