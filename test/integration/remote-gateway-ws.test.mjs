import { createCodexAdapter } from '../../remote/gateway/codex-adapter.mjs';
import { createCodexTurns } from '../../remote/gateway/codex-turns.mjs';
import { createMockCdpServer, pollUntil, seedCodexHomeSqlite } from '../helpers/codex-gateway-fixtures.mjs';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { makeTmpDir, rawWsUpgrade, readServerFrames, sendWsJson, makeMaskedClientFrame } from '../helpers/index.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PWA_DIR = path.join(REPO, 'remote', 'pwa');
const authMod = await import(pathToFileURL(path.join(REPO, 'remote', 'gateway', 'auth.mjs')).href);
const configMod = await import(pathToFileURL(path.join(REPO, 'remote', 'gateway', 'config.mjs')).href);
const serverMod = await import(pathToFileURL(path.join(REPO, 'remote', 'gateway', 'server.mjs')).href);

async function signHello(privateKey, { nonce, deviceId, lastSeq = 0, lastEpoch = '' }) {
  const payload = `maga-remote/1:hello:${nonce}:${deviceId}:${lastSeq ?? 0}:${lastEpoch || ''}`;
  const sig = await crypto.webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, new TextEncoder().encode(payload));
  return Buffer.from(sig).toString('base64url');
}

async function pairDevice(gw, remoteDir, { role = 'steer', code = 'HARDEN01' } = {}) {
  configMod.writePairing({ code, expiresAt: Date.now() + 60_000, role, gatewayFingerprint: gw.gatewayFingerprint }, { remoteDir });
  const kp = await crypto.webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const res = await fetch(`http://127.0.0.1:${gw.port}/api/pair/complete`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code, deviceName: 'HardenTest', publicKeyJwk: await crypto.webcrypto.subtle.exportKey('jwk', kp.publicKey), turboAcknowledged: true }),
  });
  const paired = await res.json(); assert.equal(paired.ok, true); return { kp, deviceId: paired.deviceId };
}

async function gatewayRpc(t, gw, remoteDir, options) {
  const { kp, deviceId } = await pairDevice(gw, remoteDir, options);
  const { nonce } = await (await fetch(`http://127.0.0.1:${gw.port}/api/auth/challenge`)).json();
  const ws = await rawWsUpgrade(gw.port, { Origin: `http://127.0.0.1:${gw.port}` });
  t.after(() => ws.socket.destroy());
  const reader = readServerFrames(ws.socket, ws.head), sig = await signHello(kp.privateKey, { nonce, deviceId });
  sendWsJson(ws.socket, { type: 'hello', protocol: 'maga-remote/1', deviceId, nonce, signature: sig, lastSeq: 0, lastEpoch: '' });
  assert.equal((await readJson(reader)).type, 'welcome');
  // Send immediately, then demultiplex replies in a single reader even during bursts.
  const replies = new Map(); let pending = Promise.resolve();
  return (reqId, method, params) => {
    sendWsJson(ws.socket, { type: 'req', reqId, method, params });
    pending = pending.then(async () => {
      while (!replies.has(reqId)) {
        const msg = await readJson(reader);
        if (msg.type === 'res') replies.set(msg.reqId, msg);
      }
      const result = replies.get(reqId); replies.delete(reqId); return result;
    });
    return pending;
  };
}

async function readJson(reader) { return JSON.parse((await reader.nextFrame()).payload); }

test('Gateway HTTP 413 closes keep-alive sockets cleanly (JSON + upload) and download ticket supports Range without breaking single-use', async (t) => {
  const tmpDir = makeTmpDir(t, 'maga-rem-413-'), remoteDir = path.join(tmpDir, 'remote'), brainDir = path.join(tmpDir, 'brain');
  const uploadDir = path.join(tmpDir, 'uploads'); fs.mkdirSync(brainDir, { recursive: true }); fs.mkdirSync(uploadDir, { recursive: true });
  const sampleFile = path.join(brainDir, 'sample.txt'), sampleBody = '0123456789abcdefghij'; fs.writeFileSync(sampleFile, sampleBody, 'utf8');
  const uploadDest = path.join(uploadDir, 'small.bin');
  const mockUds = { onTap: () => () => {},
    onConnect: () => () => {},
    async request(method) {
      if (method === 'bridge.health') return { ok: true, hostAttached: true, globalPreset: 2, capabilities: {} };
      if (method === 'convo.list') return { ok: true, conversations: [] };
      if (method === 'file.resolveDownload') {
        return { ok: true, absPath: sampleFile, fileName: 'sample.txt', mimeType: 'text/plain', bytes: sampleBody.length, maxBytes: 1024 * 1024 };
      }
      if (method === 'file.prepareUpload') {
        return { ok: true, destPath: uploadDest, fileName: 'small.bin', mimeType: 'application/octet-stream', maxBytes: 64 };
      }
      return { ok: true };
    } };
  const gw = await serverMod.createGatewayServer({ remoteDir, port: 0, writePid: false, enableCompanionSocket: false, udsClient: mockUds });
  t.after(() => gw.close());
  const agent = new http.Agent({ keepAlive: true, maxSockets: 2 }); t.after(() => agent.destroy());
  const json413 = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: gw.port, path: '/api/pair/complete', method: 'POST', agent,
        headers: { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked', Connection: 'keep-alive' } },
      (res) => {
        let body = '', closed = false;
        res.socket.once('close', () => { closed = true; });
        res.on('data', (c) => { body += c.toString('utf8'); });
        res.on('end', () => { setTimeout(() => resolve({ status: res.statusCode, conn: res.headers.connection, body, closed }), 150); });
      });
    req.on('error', () => {});
    req.write('{"pad":"' + 'x'.repeat(24 * 1024) + '"}'); req.end();
  });
  assert.equal(json413.status, 413); assert.equal(String(json413.conn || '').toLowerCase(), 'close', '413 JSON response must send Connection: close');
  assert.equal(json413.closed, true, '413 keep-alive socket must close instead of stalling');
  const healthRes = await fetch(`http://127.0.0.1:${gw.port}/api/health`);
  assert.equal(healthRes.status, 200);
  const rpc = await gatewayRpc(t, gw, remoteDir);
  const upTicket = await rpc('u1', 'file.uploadTicket', { cascadeId: '11111111-1111-4111-8111-111111111111', fileName: 'small.bin', sizeBytes: 32 });
  assert.equal(upTicket.ok, true);
  const up413 = await new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: gw.port, path: upTicket.result.url, method: 'POST', agent,
        headers: { 'Transfer-Encoding': 'chunked', Connection: 'keep-alive' } },
      (res) => {
        let closed = false;
        res.socket.once('close', () => { closed = true; });
        let body = '';
        res.on('data', (c) => { body += c.toString('utf8'); });
        res.on('end', () => { setTimeout(() => resolve({ status: res.statusCode, conn: res.headers.connection, body, closed }), 150); });
      });
    req.on('error', () => {});
    req.write(Buffer.alloc(4096, 0x41)); req.end();
  });
  assert.deepEqual([up413.status, String(up413.conn || '').toLowerCase(), up413.closed], [413, 'close', true]);
  assert.deepEqual(fs.readdirSync(uploadDir), [], 'oversized upload must leave zero temp files');
  const dlTicket = await rpc('d1', 'file.downloadTicket', { cascadeId: '11111111-1111-4111-8111-111111111111', filePath: sampleFile });
  assert.equal(dlTicket.ok, true);
  const dlUrl = `http://127.0.0.1:${gw.port}${dlTicket.result.url}`, badRange = await fetch(dlUrl, { headers: { Range: 'bytes=999-1000' } });
  assert.equal(badRange.status, 416, 'unsatisfiable range must return 416 without burning ticket');
  const part1 = await fetch(dlUrl, { headers: { Range: 'bytes=0-9' } });
  assert.deepEqual([part1.status, part1.headers.get('accept-ranges'), part1.headers.get('content-range')], [206, 'bytes', `bytes 0-9/${sampleBody.length}`]);
  assert.equal(await part1.text(), '0123456789');
  const part2 = await fetch(dlUrl, { headers: { Range: 'bytes=10-19' } }); assert.equal(part2.status, 206); assert.equal(await part2.text(), 'abcdefghij');
  const replay = await fetch(dlUrl); assert.equal(replay.status, 403, 'download ticket must be consumed once final range finishes');
});
async function pendingSync(t, code) {
  const remoteDir = makeTmpDir(t, 'maga-sync-'), state = { sendCalls: 0 };
  const mockUds = { onTap: fn => { state.tapHandler = fn; return () => { state.tapHandler = null; }; },
    onConnect: () => () => {},
    async request(method) {
      if (method === 'bridge.health') return { ok: true, hostAttached: true, globalPreset: 2, capabilities: {} };
      if (method === 'convo.list') { await new Promise(resolve => { state.releaseList = resolve; }); return { ok: true, conversations: [] }; }
      if (method === 'convo.send') state.sendCalls++;
      if (method === 'models.list') return { ok: true, families: [] };
      return { ok: true };
    } };
  const gw = await serverMod.createGatewayServer({ remoteDir, port: 0, writePid: false, enableCompanionSocket: false, udsClient: mockUds });
  t.after(() => gw.close());
  const { kp, deviceId } = await pairDevice(gw, remoteDir, { code }), { nonce } = await (await fetch(`http://127.0.0.1:${gw.port}/api/auth/challenge`)).json();
  const ws = await rawWsUpgrade(gw.port, { Origin: `http://127.0.0.1:${gw.port}` });
  t.after(() => ws.socket.destroy());
  const reader = readServerFrames(ws.socket, ws.head), sig = await signHello(kp.privateKey, { nonce, deviceId });
  const helloFrame = makeMaskedClientFrame(Buffer.from(JSON.stringify({ type: 'hello', protocol: 'maga-remote/1', deviceId, nonce, signature: sig, lastSeq: 0, lastEpoch: '' })));
  return { gw, deviceId, reader, ws, state, helloFrame };
}

test('WS handshake serializes post-auth requests behind sendInitialSync and flushes custom close codes cleanly', async (t) => {
  const { gw, deviceId, reader, ws, state, helloFrame } = await pendingSync(t, 'HARDEN01');
  const readReqFrame = makeMaskedClientFrame(Buffer.from(JSON.stringify({ type: 'req', reqId: 'early-1', method: 'models.list', params: {} })));
  ws.socket.write(Buffer.concat([helloFrame, readReqFrame])); await delay(40); assert.equal(typeof state.releaseList, 'function', 'convo.list should be in flight');
  state.releaseList();
  const first = await readJson(reader), second = await readJson(reader);
  assert.equal(first.type, 'welcome', 'welcome must ALWAYS arrive before any post-auth RPC response');
  assert.deepEqual([second.type, second.reqId, second.ok], ['res', 'early-1', true]);
  const watcherKp = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }), wPub = watcherKp.publicKey.export({ format: 'jwk' });
  await gw.auth.bindWatcherKey(deviceId, { kty: wPub.kty, crv: wPub.crv, x: wPub.x, y: wPub.y }); const cid = '22222222-2222-4222-8222-222222222222';
  for (const stepCount of [1, 2]) state.tapHandler({ kind: 'summaries', ts: Date.now(), data: { changed: [{ id: cid, title: 'T', status: 'RUNNING', stepCount }] } });
  const { nonce: wn } = await (await fetch(`http://127.0.0.1:${gw.port}/api/auth/challenge`)).json();
  const wSig = crypto.sign('sha256', Buffer.from(`maga-remote/1:hello:${wn}:${deviceId}:1:${gw.epoch}`, 'utf8'), { key: watcherKp.privateKey, dsaEncoding: 'ieee-p1363' })
    .toString('base64url');
  const wWs = await rawWsUpgrade(gw.port, { Origin: `http://127.0.0.1:${gw.port}` });
  t.after(() => wWs.socket.destroy());
  const wReader = readServerFrames(wWs.socket, wWs.head);
  sendWsJson(wWs.socket, {
    type: 'hello', protocol: 'maga-remote/1', deviceId, nonce: wn, signature: wSig, lastSeq: 1, lastEpoch: gw.epoch, watcher: true,
  });
  const replayMsg = await readJson(wReader); assert.equal(replayMsg.type, 'deltas'); assert.equal(replayMsg.epoch, gw.epoch);
  assert.equal(replayMsg.items.length, 1, 'watcher replay must include seq>1 summaries and seed sigs');
  const badWs = await rawWsUpgrade(gw.port, { Origin: `http://127.0.0.1:${gw.port}` });
  t.after(() => badWs.socket.destroy());
  const badReader = readServerFrames(badWs.socket, badWs.head);
  sendWsJson(badWs.socket, { type: 'hello', protocol: 'maga-remote/1', deviceId, nonce: 'bogus-nonce', signature: 'AA', lastSeq: 0, lastEpoch: '' });
  const errFrame = await badReader.nextFrame();
  assert.deepEqual([errFrame.opcode, JSON.parse(errFrame.payload.toString('utf8')).error], [0x1, 'invalid_or_expired_nonce']);
  const closeFrame = await badReader.nextFrame(); assert.equal(closeFrame.opcode, 0x8, 'server must flush close frame before closing TCP socket');
  assert.deepEqual([closeFrame.payload.readUInt16BE(0), closeFrame.payload.subarray(2).toString('utf8')], [1008, 'invalid_or_expired_nonce']);
  const eofFrame = await badReader.nextFrame(); assert.equal(eofFrame, null, 'socket must end cleanly with EOF after close frame');
});

test('WS pipelined convo.send never executes after a mid-sync disconnect', async (t) => {
  const { ws, state, helloFrame } = await pendingSync(t, 'MIDSYNC1');
  const sendFrame = makeMaskedClientFrame(Buffer.from(JSON.stringify({ type: 'req', reqId: 'send-after-close', method: 'convo.send',
    params: { cascadeId: '44444444-4444-4444-8444-444444444444', text: 'should not dispatch after disconnect', idempotencyKey: 'idem-mid-sync-1' },
  })));
  ws.socket.write(Buffer.concat([helloFrame, sendFrame])); await delay(40); assert.equal(typeof state.releaseList, 'function', 'convo.list should be in flight');
  ws.socket.destroy(); await delay(30); state.releaseList();
  await delay(60); assert.equal(state.sendCalls, 0, 'pipelined convo.send must NEVER execute after a mid-sync disconnect');
});

test('Mobile handoff auth resilience: challenge_client_mismatch avoids lockout while ws-client retries 1008 with fresh challenge', async (t) => {
  const tmpDir = makeTmpDir(t, 'maga-rem-handoff-'), auth = authMod.createAuthManager({ remoteDir: tmpDir });
  for (let i = 0; i < 6; i += 1) {
    const ch = auth.issueChallenge('wifi-ip'); assert.equal(ch.ok, true);
    const res = auth.verifyHello(
      { type: 'hello', protocol: 'maga-remote/1', deviceId: 'dev-1', nonce: ch.nonce, signature: 'sig', lastSeq: 0, lastEpoch: '' },
      { clientKey: 'cell-ip' });
    assert.deepEqual([res.ok, res.error], [false, 'invalid_or_expired_nonce']);
  }
  const freshCh = auth.issueChallenge('cell-ip'); assert.equal(freshCh.ok, true, 'valid-nonce clientKey mismatch must not lock out mobile handoff client');
  for (let i = 0; i < 5; i += 1) {
    const r = auth.verifyHello(
      { type: 'hello', protocol: 'maga-remote/1', deviceId: 'dev-1', nonce: 'bogus-replay', signature: 'sig', lastSeq: 0, lastEpoch: '' },
      { clientKey: 'attacker-ip' });
    assert.equal(r.ok, false);
  }
  const locked = auth.issueChallenge('attacker-ip'); assert.deepEqual([locked.ok, locked.status], [false, 429]);
  const wsClientMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'ws-client.mjs')).href);
  const kp = await crypto.webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']), prevFetch = globalThis.fetch;
  const prevWs = globalThis.WebSocket, prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator'); let challengeFetches = 0; const sentHellos = [], statuses = [];
  let client = null;
  try {
    Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'window', {
      value: { location: { protocol: 'https:', host: 'agy.example.test' }, addEventListener: () => {}, removeEventListener: () => {} },
      configurable: true, writable: true,
    });
    globalThis.fetch = async () => {
      challengeFetches += 1;
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ ok: true, nonce: `nonce-${challengeFetches}` }) };
    };
    class FakeWs {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      constructor() {
        this.readyState = FakeWs.CONNECTING; this.listeners = new Map();
        setTimeout(() => { this.readyState = FakeWs.OPEN; this.emit('open', {}); }, 5);
      }
      addEventListener(ev, fn) { if (!this.listeners.has(ev)) this.listeners.set(ev, []); this.listeners.get(ev).push(fn); }
      emit(ev, data) { for (const fn of this.listeners.get(ev) || []) fn(data); }
      send(raw) {
        const msg = JSON.parse(raw);
        if (msg.type === 'hello') {
          sentHellos.push(msg.nonce);
          if (sentHellos.length === 1) {
            setTimeout(() => {
              this.emit('message', { data: JSON.stringify({ type: 'error', error: 'invalid_or_expired_nonce' }) }); this.readyState = FakeWs.CLOSED;
              this.emit('close', { code: 1008, reason: 'invalid_or_expired_nonce' });
            }, 5);
          } else {
            setTimeout(() => {
              this.emit('message', { data: JSON.stringify({ type: 'welcome', epoch: 'ep-1', seq: 3, conversations: [], health: { hostAttached: true } }) });
            }, 5);
          } }
      }
      close() { this.readyState = FakeWs.CLOSED; }
    }
    globalThis.WebSocket = FakeWs;
    client = wsClientMod.createRemoteWsClient(
      { deviceId: 'dev-handoff-1', privateKey: kp.privateKey },
      { onStatus: (st, detail) => statuses.push({ st, detail }) });
    await delay(420); assert.equal(challengeFetches, 2, 'must fetch a fresh challenge on 1008 invalid_or_expired_nonce');
    assert.deepEqual(sentHellos, ['nonce-1', 'nonce-2'], 'retry must sign and send the brand-new nonce');
    assert.equal(client.getStats().connected, true, 'bounded retry must establish connection cleanly');
  } finally {
    client?.dispose(); globalThis.fetch = prevFetch; globalThis.WebSocket = prevWs;
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin); else delete globalThis.window;
    if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav); else delete globalThis.navigator;
  } });

test('PWA SW update banner renders persistent reload control & Android Back coordinates overlays, modals, and history cleanly', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://127.0.0.1/' });
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window'), prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  globalThis.window = dom.window; globalThis.document = dom.window.document;
  try {
    const alertsMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'mobile-alerts.mjs')).href);
    const nativeMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'native-bridge.mjs')).href);
    const sheetsMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'mobile-sheets.mjs')).href);
    const convoMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'convo-actions.mjs')).href);
    const projMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'project-modal.mjs')).href), noticeBar = dom.window.document.createElement('div');
    alertsMod.renderConnectionNoticeBar(noticeBar, { state: { wsStatus: 'connected', hostAttached: true, swUpdateAvailable: true } });
    assert.equal(noticeBar.classList.contains('rc-hidden'), false, 'SW update notice bar must be visible');
    assert.equal(noticeBar.getAttribute('data-tone'), 'info');
    const reloadBtn = noticeBar.querySelector('button');
    assert.ok(reloadBtn && /刷新/.test(reloadBtn.textContent), 'SW update notice bar must render a reload button');
    const waitForHistoryView = async (expected, timeoutMs = 1500) => {
      const deadline = Date.now() + timeoutMs;
      while (dom.window.history.state?.rcView !== expected && Date.now() < deadline) { await delay(10); }
      return dom.window.history.state?.rcView;
    };
    let backCalls = 0; const origBack = dom.window.history.back.bind(dom.window.history);
    dom.window.history.back = () => { backCalls += 1; origBack(); };
    const convoModalHost = dom.window.document.createElement('div');
    const state = { wsStatus: 'connected', hostAttached: true, selectedId: '33333333-3333-4333-8333-333333333333',
      conversations: [{ id: '33333333-3333-4333-8333-333333333333', title: 'Demo' }], mobileView: 'detail', modelPopoverOpen: false,
      contextPopoverOpen: false, moreMenuOpen: false, inboxOpen: true, viewer: { open: false }, newChatOpen: false, newChatBusy: false,
    };
    let activeProj = null;
    const sheet = convoMod.createConvoActionSheetController({
      state, getRefs: () => ({ convoActionModal: convoModalHost }), canSteer: () => true, handleAnnotateConvo: async () => true,
      handleCopyConvoId: () => {},
      handleCopyConvoTranscript: () => {},
      onEnterModal: () => hist.enterModal(), onLeaveModal: () => hist.leaveModal({ alreadyClosed: true }),
    });
    const hist = sheetsMod.createMobileHistoryController({
      state, getLayoutMode: () => 'mobile', hasOpenModal: () => Boolean(activeProj || sheet.isOpen() || state.viewer.open || state.newChatOpen),
      onNavigateToList: () => { state.mobileView = 'list'; },
      onNavigateToDetail: () => { state.mobileView = 'detail'; },
      onCloseOverlays: () => { state.modelPopoverOpen = state.contextPopoverOpen = state.moreMenuOpen = state.inboxOpen = false; },
      onCloseModal: () => {
        if (activeProj) { const m = activeProj; activeProj = null; m.close({ fromHistory: true }); return; }
        if (sheet.isOpen()) { sheet.close({ fromHistory: true }); return; }
      } });
    hist.bind(); hist.enterDetail(state.selectedId);
    const unbind = nativeMod.bindNativeAndroidBridge({
      state, isConvoActionOpen: () => sheet.isOpen(), onCloseOverlays: hist.closeOverlays, onCloseModal: hist.leaveModal,
      onNavigateToList: hist.leaveDetail,
    });
    assert.deepEqual([dom.window.__agyNativeBack(), state.inboxOpen], [true, false]);
    activeProj = projMod.openNewProjectModal({
      wsClient: { listHostDirs: async () => ({ currentPath: '/tmp', parentPath: '/', canCreateHere: true, roots: [], entries: [] }) }, canWrite: true,
      onEnterModal: () => hist.enterModal(), onLeaveModal: () => { activeProj = null; hist.leaveModal({ alreadyClosed: true }); },
    });
    assert.ok(dom.window.document.getElementById('project-modal'), '#project-modal must mount');
    assert.deepEqual([dom.window.history.state?.rcView, dom.window.__agyNativeBack()], ['modal', true]);
    assert.equal(dom.window.document.getElementById('project-modal'), null, 'Back must dismiss #project-modal');
    assert.equal(backCalls, 1, 'dismissing project modal must pop pushState entry');
    await waitForHistoryView('detail'); assert.equal(dom.window.history.state?.rcView, 'detail', 'history must return cleanly to detail');
    sheet.open(state.selectedId); assert.deepEqual([sheet.isOpen(), dom.window.history.state?.rcView, dom.window.__agyNativeBack()], [true, 'modal', true]);
    assert.equal(sheet.isOpen(), false, 'Back must dismiss convoActionSheet'); assert.equal(backCalls, 2);
    await waitForHistoryView('detail');
    assert.deepEqual([dom.window.history.state?.rcView, dom.window.__agyNativeBack(), state.mobileView, backCalls], ['detail', true, 'list', 3]);
    await waitForHistoryView('list'); assert.deepEqual([dom.window.history.state?.rcView, dom.window.__agyNativeBack()], ['list', false]);
    const newCid = '55555555-5555-4555-8555-555555555555', newChatHost = dom.window.document.createElement('div'); let createResult = { cascadeId: newCid };
    const newChat = sheetsMod.createNewChatController({
      state, getRefs: () => ({ newChatModal: newChatHost }), getWsClient: () => ({ createConversation: async () => createResult }), canSteer: () => true,
      isTurboPreset: () => false, createIdempotencyKey: () => 'idem-newchat-1', uuidRe: /^[0-9a-f-]{36}$/i, setActionNotice: () => {},
      selectConversation: (cid) => { state.selectedId = cid; state.mobileView = 'detail'; hist.enterDetail(cid); },
      refreshAllData: () => {},
      onRequestClose: (opts) => hist.leaveModal(opts),
    });
    state.mobileView = 'list'; state.newChatOpen = true; state.newChatPrompt = 'hello from list';
    hist.enterModal(); assert.equal(dom.window.history.state?.rcView, 'modal'); await newChat.submit();
    assert.deepEqual([state.newChatOpen, dom.window.history.state?.rcView], [false, 'detail']); assert.equal(dom.window.history.state?.cid, newCid);
    assert.equal(dom.window.__agyNativeBack(), true);
    await waitForHistoryView('list'); assert.equal(dom.window.history.state?.rcView, 'list', 'Back after newChat submit must land on list, never stale modal');
    createResult = {}; state.newChatOpen = true; state.newChatPrompt = 'hello without cid';
    hist.enterModal(); assert.equal(dom.window.history.state?.rcView, 'modal'); await newChat.submit();
    await waitForHistoryView('list'); assert.equal(dom.window.history.state?.rcView, 'list', 'newChat submit without cid must pop modal history entry'); unbind();
  } finally {
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin); else delete globalThis.window;
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc); else delete globalThis.document;
  } });

test('Concurrent partial Range requests succeed on same ticket without rejected requests burning rangeCount', async (t) => {
  const tmpDir = makeTmpDir(t, 'maga-rem-range-conc-'), remoteDir = path.join(tmpDir, 'remote'), brainDir = path.join(tmpDir, 'brain');
  fs.mkdirSync(brainDir, { recursive: true });
  const bigFile = path.join(brainDir, 'stream.bin'), totalBytes = 2 * 1024 * 1024, bigBuf = Buffer.allocUnsafe(totalBytes);
  for (let i = 0; i < totalBytes; i += 1) bigBuf[i] = i & 0xff;
  fs.writeFileSync(bigFile, bigBuf);
  const mockUds = { onTap: () => () => {},
    onConnect: () => () => {},
    async request(method) {
      if (method === 'bridge.health') return { ok: true, hostAttached: true, globalPreset: 2, capabilities: {} };
      if (method === 'convo.list') return { ok: true, conversations: [] };
      if (method === 'file.resolveDownload') {
        return { ok: true, absPath: bigFile, fileName: 'stream.bin', mimeType: 'application/octet-stream', bytes: totalBytes, maxBytes: 4 * 1024 * 1024 };
      }
      return { ok: true };
    } };
  const gw = await serverMod.createGatewayServer({ remoteDir, port: 0, writePid: false, enableCompanionSocket: false, udsClient: mockUds });
  t.after(() => gw.close());
  const rpc = await gatewayRpc(t, gw, remoteDir, { role: 'steer', code: 'RANGE001' });
  const openPausedGet = (reqPath, headers = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: gw.port, path: reqPath, method: 'GET', headers }, (res) => {
        res.pause();
        const chunks = [];
        const done = new Promise((resEnd, rejEnd) => {
          res.on('data', (c) => chunks.push(c)); res.on('end', () => resEnd(Buffer.concat(chunks))); res.on('error', rejEnd);
        });
        resolve({ status: res.statusCode, headers: res.headers, resume: () => res.resume(), done });
      });
      req.on('error', reject); req.end();
    });
  const dl1 = await rpc('dl-conc-1', 'file.downloadTicket', { cascadeId: '11111111-1111-4111-8111-111111111111', filePath: bigFile });
  assert.equal(dl1.ok, true);
  const dl1Path = dl1.result.url, dl1Url = `http://127.0.0.1:${gw.port}${dl1Path}`;
  const firstPartial = await openPausedGet(dl1Path, { Range: 'bytes=0-1500000' }); assert.equal(firstPartial.status, 206);
  const secondPartial = await fetch(dl1Url, { headers: { Range: 'bytes=16-79' } });
  assert.equal(secondPartial.status, 206, 'simultaneous partial Range GET must succeed while another partial Range is in flight');
  assert.deepEqual(Buffer.from(await secondPartial.arrayBuffer()), bigBuf.subarray(16, 80));
  const rejectedStatuses = await Promise.all(
    Array.from({ length: 70 }, () => fetch(dl1Url, { headers: { Range: `bytes=${totalBytes - 64}-${totalBytes - 1}` } }).then((r) => r.status)));
  assert.ok(rejectedStatuses.every((s) => s === 403), 'exclusive final-range GETs must be rejected while partial Range is in flight');
  firstPartial.resume();
  const firstBuf = await firstPartial.done; assert.equal(firstBuf.length, 1500001); assert.deepEqual(firstBuf.subarray(0, 64), bigBuf.subarray(0, 64));
  const thirdPartial = await fetch(dl1Url, { headers: { Range: 'bytes=80-143' } });
  assert.equal(thirdPartial.status, 206, 'rejected Range requests must NOT burn the 64-request rangeCount budget');
  assert.deepEqual(Buffer.from(await thirdPartial.arrayBuffer()), bigBuf.subarray(80, 144));
  const finalRange = await fetch(dl1Url, { headers: { Range: `bytes=${totalBytes - 32}-${totalBytes - 1}` } }); assert.equal(finalRange.status, 206);
  assert.deepEqual(Buffer.from(await finalRange.arrayBuffer()), bigBuf.subarray(totalBytes - 32));
  assert.equal((await fetch(dl1Url)).status, 403, 'ticket must be consumed after final range completes');
  const dl2 = await rpc('dl-conc-2', 'file.downloadTicket', { cascadeId: '11111111-1111-4111-8111-111111111111', filePath: bigFile });
  assert.equal(dl2.ok, true);
  const fullPaused = await openPausedGet(dl2.result.url); assert.equal(fullPaused.status, 200);
  const concurrentWhileFull = await fetch(`http://127.0.0.1:${gw.port}${dl2.result.url}`, { headers: { Range: 'bytes=0-31' } });
  assert.equal(concurrentWhileFull.status, 403, 'full non-range download must hold exclusive inFlight claim');
  fullPaused.resume();
  const fullBuf = await fullPaused.done; assert.equal(fullBuf.length, totalBytes);
  assert.equal((await fetch(`http://127.0.0.1:${gw.port}${dl2.result.url}`)).status, 403);
});

async function codexClients(t, remoteDir, codexAdapter) {
  const config = { transport: 'loopback', host: '127.0.0.1', port: 0, codex: { enabled: true, mode: 'cdp', autoStart: false } };
  const gw = await serverMod.createGatewayServer({ remoteDir, config, codexAdapter }); t.after(() => gw.close());
  const obs = await gatewayRpc(t, gw, remoteDir, { role: 'observe', code: 'CDXOBS01' });
  const steer = await gatewayRpc(t, gw, remoteDir, { role: 'steer', code: 'CDXSTR01' }); return { gw, obs, steer };
}

test('resolveDownloadPath whitelists media/project, blocks secrets, and /api/files/download?inline=1 serves inline PNG vs attachment SVG/HTML', async (t) => {
  const tmpDir = makeTmpDir(t, 'codex-dl-'), codexHome = path.join(tmpDir, 'codex-home'), projRoot = path.join(tmpDir, 'proj-dl');
  const uploadDir = path.join(projRoot, '.agy-codex-uploads', 'th-1'), genImgDir = path.join(codexHome, 'generated_images');
  const outsideDir = path.join(tmpDir, 'outside'), gwDir = path.join(tmpDir, 'gw');
  for (const d of [projRoot, path.join(projRoot, 'src'), path.join(projRoot, '.codex'), path.join(projRoot, '.gemini'), uploadDir, genImgDir, outsideDir, gwDir]) { fs.mkdirSync(d, { recursive: true }); }
  seedCodexHomeSqlite(codexHome);
  const sdb = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
  try {
    sdb.prepare('UPDATE project_roots SET path = ? WHERE project_id = ?').run(projRoot, 'proj-1');
    sdb.prepare('UPDATE threads SET cwd = ? WHERE id = ?').run(projRoot, 'th-1');
  } finally { sdb.close(); }
  const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), srcTs = path.join(projRoot, 'src', 'index.ts');
  const projPng = path.join(projRoot, 'preview.png'), projSvg = path.join(projRoot, 'diagram.svg'), projHtml = path.join(projRoot, 'report.html');
  const uploadPng = path.join(uploadDir, 'shot.png'), genWebp = path.join(genImgDir, 'gen-art.webp'), outsideFile = path.join(outsideDir, 'leak.txt');
  const clipTag = `codex-clipboard-${crypto.randomBytes(4).toString('hex')}`, clipPng = path.resolve(os.tmpdir(), `${clipTag}.png`);
  const clipSvg = path.resolve(os.tmpdir(), `${clipTag}.svg`);
  for (const [file, data] of [
    [srcTs, 'export const x: number = 1;\n'], [projPng, pngBytes], [projSvg, '<svg onload="alert(1)"></svg>'],
    [projHtml, '<html><script>alert(1)</script></html>'], [uploadPng, pngBytes], [genWebp, pngBytes], [outsideFile, 'outside'],
    [clipPng, pngBytes], [clipSvg, '<svg></svg>'],
  ]) fs.writeFileSync(file, data);
  const sensitivePaths = ['.env', '.env.local', 'tls.key', 'cert.pem', 'id_rsa', 'id_ed25519', 'auth.json',
    'credentials.json', '.npmrc', '.netrc', path.join('.codex', 'config.json'), path.join('.gemini', 'config.json'),
  ].map((rel) => path.join(projRoot, rel));
  for (const sp of sensitivePaths) fs.writeFileSync(sp, 'SECRET=1', 'utf8');
  const symlinkFile = path.join(projRoot, 'escape-link.txt'); let symlinkCreated = false;
  try { fs.symlinkSync(outsideFile, symlinkFile); symlinkCreated = true; } catch (err) { if (process.platform !== 'win32' || err.code !== 'EPERM') throw err; }
  t.after(() => { try { fs.unlinkSync(clipPng); } catch {} try { fs.unlinkSync(clipSvg); } catch {} });
  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'remote'), codexHome, config: { mode: 'cdp', autoReconnect: false } });
  t.after(() => adapter.close());
  const rTs = await adapter.resolveDownloadPath({ threadId: 'th-1', filePath: pathToFileURL(srcTs).href });
  assert.deepEqual([rTs.ok, rTs.scope, rTs.mimeType], [true, 'project', 'text/typescript; charset=utf-8']);
  const rUpload = await adapter.resolveDownloadPath({ threadId: 'th-1', filePath: uploadPng, inline: true });
  assert.deepEqual([rUpload.scope, rUpload.mimeType, rUpload.inline], ['media', 'image/png', true]);
  const rGen = await adapter.resolveDownloadPath({ filePath: genWebp, inline: true }); assert.deepEqual([rGen.scope, rGen.mimeType], ['media', 'image/webp']);
  const rClip = await adapter.resolveDownloadPath({ filePath: clipPng, inline: true }); assert.deepEqual([rClip.scope, rClip.mimeType], ['media', 'image/png']);
  for (const sp of sensitivePaths) {
    await assert.rejects(() => adapter.resolveDownloadPath({ threadId: 'th-1', filePath: sp }), (e) => e.code === 'file_path_forbidden', `must block ${sp}`);
  }
  const rOutside = await adapter.resolveDownloadPath({ threadId: 'th-1', filePath: outsideFile });
  assert.deepEqual([rOutside.ok, rOutside.scope], [true, 'host']);
  const rClipSvg = await adapter.resolveDownloadPath({ filePath: clipSvg }); assert.deepEqual([rClipSvg.ok, rClipSvg.scope], [true, 'host']);
  const sysSample = process.platform === 'win32' ? 'C:\\Windows\\win.ini' : '/etc/hosts';
  if (fs.existsSync(sysSample)) {
    await assert.rejects(() => adapter.resolveDownloadPath({ threadId: 'th-1', filePath: sysSample }), (e) => e.code === 'file_path_forbidden');
  }
  await assert.rejects(() => adapter.resolveDownloadPath({ threadId: 'th-1', filePath: path.join(projRoot, 'missing.png') }), (e) => e.code === 'file_not_found');
  if (symlinkCreated) {
    await assert.rejects(() => adapter.resolveDownloadPath({ threadId: 'th-1', filePath: symlinkFile }), (e) => e.code === 'file_path_forbidden');
  }
  const { gw, obs, steer } = await codexClients(t, gwDir, adapter);
  for (const [reqId, params] of [
    ['d1', { cascadeId: 'th-1', filePath: srcTs }], ['d1b', { cascadeId: 'th-1', filePath: outsideFile }],
    ['d1c', { filePath: clipSvg, inline: true }],
  ]) {
    const reply = await obs(reqId, 'file.downloadTicket', { provider: 'codex', ...params });
    assert.deepEqual([reply.ok, reply.error], [false, 'forbidden_role_observe']);
  }
  const steerHost = await steer('d1d', 'file.downloadTicket', { provider: 'codex', cascadeId: 'th-1', filePath: outsideFile }); assert.equal(steerHost.ok, true);
  const hostRes = await fetch(`http://127.0.0.1:${gw.port}${steerHost.result.url}`);
  assert.equal(hostRes.status, 200); assert.equal(await hostRes.text(), 'outside');
  const obsMedia = await obs('d2', 'file.downloadTicket', { provider: 'codex', filePath: genWebp, inline: true }); assert.equal(obsMedia.ok, true);
  assert.match(obsMedia.result.url, /&inline=1$/);
  const pngTicket = await steer('d3', 'file.downloadTicket', { provider: 'codex', cascadeId: 'th-1', filePath: projPng, inline: true });
  assert.equal(pngTicket.ok, true);
  const pngRes = await fetch(`http://127.0.0.1:${gw.port}${pngTicket.result.url}`);
  assert.deepEqual([pngRes.status, pngRes.headers.get('content-type')], [200, 'image/png']);
  assert.match(pngRes.headers.get('content-disposition'), /^inline;\s*filename="preview\.png"/i);
  assert.equal(pngRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(pngRes.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  for (const [reqId, fPath] of [['d4', projSvg], ['d5', projHtml]]) {
    const tk = await steer(reqId, 'file.downloadTicket', { provider: 'codex', cascadeId: 'th-1', filePath: fPath, inline: true }); assert.equal(tk.ok, true);
    const dlRes = await fetch(`http://127.0.0.1:${gw.port}${tk.result.url}`);
    assert.deepEqual([dlRes.status, dlRes.headers.get('content-type')], [200, 'application/octet-stream']);
    assert.match(dlRes.headers.get('content-disposition'), /^attachment;/i);
    assert.deepEqual([dlRes.headers.get('x-content-type-options'), dlRes.headers.get('content-security-policy')], ['nosniff', "default-src 'none'; sandbox"]);
  }
  const turns = createCodexTurns({
    cdpClient: { rpc: async () => ({}) }, threadsById: new Map([['th-1', { id: 'th-1', cwd: projRoot }]]),
    projectsById: new Map(), activeTurnByThread: new Map(), activeTurnObjByThread: new Map(), pendingTurnStartByThread: new Map(),
    uploadSubdir: '.agy-codex-uploads', now: Date.now, makeId: () => 'id-1', fail: (code) => Object.assign(new Error(code), { code }),
    emitDelta: () => {}, withThreadLoaded: async (_id, fn) => fn(), refreshThreadSnapshot: async () => {},
  });
  await assert.rejects(
    () => turns.buildUserInput('th-1', { text: 'attach', uploadedFiles: [{ hostPath: outsideFile, fileName: 'outside.txt', mimeType: 'text/plain' }] }),
    (e) => e.code === 'file_path_forbidden'
  );
  const demotedTicket = await steer('d6', 'file.downloadTicket', { provider: 'codex', cascadeId: 'th-1', filePath: outsideFile });
  assert.equal(demotedTicket.ok, true);
  configMod.writeDevices(configMod.readDevices({ remoteDir: gwDir }).map((d) => ({ ...d, role: 'observe' })), { remoteDir: gwDir });
  const demotedRes = await fetch(`http://127.0.0.1:${gw.port}${demotedTicket.result.url}`);
  assert.equal(demotedRes.status, 403);
});

test('codex.project.state rapid burst (30 simultaneous calls) is exempt from write rate limit and adapter serializes setProjectSidebarState', async (t) => {
  const tmpDir = makeTmpDir(t, 'codex-proj-burst-'), codexHome = path.join(tmpDir, 'codex-home'), gwDir = path.join(tmpDir, 'gw');
  seedCodexHomeSqlite(codexHome);
  const mockCdp = await createMockCdpServer({
    onRpc: (req) => (req.method === 'project/list' ? { result: { data: [{ id: 'proj-1', name: 'Alpha Repo', position: 0 }] } } : { result: {} }),
  });
  t.after(() => mockCdp.close());
  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'r'), codexHome, config: { cdpPort: mockCdp.port, autoReconnect: false } });
  t.after(() => adapter.close()); await adapter.ensureStarted(); await pollUntil(() => adapter.getStatus().lastProbeAtMs > 0);
  await delay(40); let activeOps = 0, maxConcurrentOps = 0, insideSetState = false;
  const timeline = [], origSetSidebar = adapter._cdp.setSidebarProjectState, origInspect = adapter._cdp.inspectDesktopUi;
  adapter._cdp.setSidebarProjectState = async (payload) => {
    insideSetState = true; activeOps += 1; maxConcurrentOps = Math.max(maxConcurrentOps, activeOps);
    timeline.push(`enter:${payload.collapsed}`); await delay(15);
    try { const r = await origSetSidebar(payload); return { ...r, matched: false }; } finally { timeline.push(`clickDone:${payload.collapsed}`); }
  };
  adapter._cdp.inspectDesktopUi = async () => {
    await delay(10); const ui = await origInspect();
    if (insideSetState) { insideSetState = false; activeOps -= 1; timeline.push('exit'); }
    return ui;
  };
  const serResults = await Promise.all([true, false, true, false].map(collapsed => adapter.setProjectSidebarState({ projectId: 'proj-1', collapsed })));
  assert.equal(serResults.every((r) => r.ok), true);
  assert.equal(maxConcurrentOps, 1, `setProjectSidebarState calls must never overlap (timeline: ${timeline.join(',')})`);
  assert.deepEqual(timeline, [true, false, true, false].flatMap(x => ['enter:' + x, 'clickDone:' + x, 'exit']));
  let stubCollapsed = false;
  adapter._cdp.setSidebarProjectState = async (payload) => {
    stubCollapsed = Boolean(payload.collapsed);
    return { ok: true, matched: true, sidebarProjects: [{ id: 'proj-1', label: 'Alpha Repo', collapsed: stubCollapsed, visibleCount: 5 }] };
  };
  adapter._cdp.inspectDesktopUi = async () => ({ sidebarProjects: [{ id: 'proj-1', label: 'Alpha Repo', collapsed: stubCollapsed, visibleCount: 5 }] });
  const { obs, steer } = await codexClients(t, gwDir, adapter);
  assert.equal((await obs('cobs-1', 'codex.project.state', { projectId: 'proj-1', collapsed: true })).error, 'forbidden_role_observe');
  const results = await Promise.all(
    Array.from({ length: 30 }, (_, i) => steer(`cp-${i}`, 'codex.project.state', { projectId: 'proj-1', collapsed: i % 2 === 0 })));
  assert.equal(results.filter((r) => r.ok).length, 30, `all 30 codex.project.state RPCs must succeed: ${JSON.stringify(results.filter((r) => !r.ok))}`);
  for (let i = 0; i < 20; i += 1) {
    const ann = await steer(`ann-${i}`, 'codex.thread.annotate', { threadId: 'th-1', title: `t-${i}` });
    assert.equal(ann.ok, true, `annotate-${i} should not be exhausted by codex.project.state burst: ${JSON.stringify(ann)}`);
  }
  const annLimited = await steer('ann-over', 'codex.thread.annotate', { threadId: 'th-1', title: 'over' }); assert.equal(annLimited.error, 'write_rate_limited');
  assert.equal((await steer('cp-after-limit', 'codex.project.state', { projectId: 'proj-1', collapsed: false })).ok, true);
});
