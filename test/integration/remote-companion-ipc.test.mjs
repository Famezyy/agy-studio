import { waitFor } from '../helpers/wait.mjs';
import { fork } from 'node:child_process';
import { once, EventEmitter } from 'node:events';
import { makeTmpDir, createMockHttpServer, rawWsUpgrade, readServerFrames, sendWsJson } from '../helpers/index.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeTempDir } from '../helpers/tmp.mjs';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const GW_DIR = path.join(REPO, 'remote', 'gateway');
const { ALLOWED_COMPANION_TOOLS, createCompanionRpcBridge } = await import(pathToFileURL(path.join(GW_DIR, 'companion-rpc.mjs')).href);
const { createUdsClient } = await import(pathToFileURL(path.join(GW_DIR, 'uds-client.mjs')).href);
const configMod = await import(pathToFileURL(path.join(GW_DIR, 'config.mjs')).href);
const serverMod = await import(pathToFileURL(path.join(GW_DIR, 'server.mjs')).href);
const { createAutonomyFxController } = await import(pathToFileURL(path.join(REPO, 'desktop', 'modules', 'autonomy', 'fx.mjs')).href);

function makeShortSockPath(dir, name) {
  if (process.platform === 'win32') { return `\\\\.\\pipe\\agy-test-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}-${name}`; }
  const absolute = path.join(dir, name), relative = path.relative(process.cwd(), absolute);
  return relative.length < absolute.length ? relative : absolute;
}

function sendRawCompanionLine(sockPath, rawText, { chunkSize = 0, timeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(sockPath); let buf = '';
    const timer = setTimeout(() => { conn.destroy(); reject(new Error('companion_reply_timeout')); }, timeoutMs);
    conn.once('error', (err) => { clearTimeout(timer); reject(err); });
    conn.once('connect', () => {
      if (chunkSize > 0) {
        let off = 0;
        const pump = () => {
          if (off >= rawText.length) return;
          conn.write(rawText.slice(off, off + chunkSize)); off += chunkSize;
          if (off < rawText.length) setTimeout(pump, 2);
        };
        pump();
      } else { conn.write(rawText); }
    });
    conn.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl !== -1) { clearTimeout(timer); conn.end(); resolve(JSON.parse(buf.slice(0, nl).trim())); }
    });
  });
}
const callCompanionUds = (sockPath, request) => sendRawCompanionLine(sockPath, JSON.stringify(request) + '\n', { timeoutMs: 3000 });

test('companion-rpc Bug #4: start() resets server on async error & sync listen throw so retries succeed, plus Windows pipe support', async (t) => {
  const dir = makeTempDir('agy-comp-bug4-', t); let attempt = 0; const closedServers = [];
  const fakeNet = { createServer(handler) {
      attempt += 1;
      const srv = new EventEmitter(); srv._attempt = attempt; srv._handler = handler;
      srv.listen = () => {
        if (srv._attempt === 1) { queueMicrotask(() => srv.emit('error', Object.assign(new Error('EADDRINUSE'), { code: 'EADDRINUSE' }))); } else if (srv._attempt === 2) { throw new Error('sync_listen_boom'); } else { queueMicrotask(() => srv.emit('listening')); }
      };
      srv.close = (cb) => {
        closedServers.push(srv._attempt);
        if (srv._attempt === 1) srv.emit('error', new Error('late_close_error'));
        cb?.();
      };
      return srv;
    } };
  const pipePath = '\\\\.\\pipe\\agy-unit-retry-pipe';
  const bridge = createCompanionRpcBridge({ sockPath: pipePath, getClients: () => [], platform: 'win32', netImpl: fakeNet }); t.after(() => bridge.close());
  await assert.rejects(() => bridge.start(), /EADDRINUSE/); await assert.rejects(() => bridge.start(), /sync_listen_boom/); await bridge.start();
  assert.equal(attempt, 3, 'third start() must actually retry instead of silent no-op');
  assert.deepEqual(closedServers, [1, 2], 'failed server instances must be closed and cleaned up');
  await bridge.start(); assert.equal(attempt, 3); let releaseListen = null;
  const slowNet = { createServer() {
      const srv = new EventEmitter();
      srv.listen = () => { releaseListen = () => srv.emit('listening'); };
      srv.close = (cb) => cb?.(); return srv;
    } };
  const midCloseBridge = createCompanionRpcBridge({ sockPath: '\\\\.\\pipe\\agy-mid-close', getClients: () => [], platform: 'win32', netImpl: slowNet });
  const startP = midCloseBridge.start(), startP2 = midCloseBridge.start(); await midCloseBridge.close(); releaseListen();
  await assert.rejects(() => startP, /closed during startup/); await assert.rejects(() => startP2, /closed during startup/);
  const noopBridge = createCompanionRpcBridge({ sockPath: '', getClients: () => [] }); await noopBridge.start(); await noopBridge.close();
  if (process.platform !== 'win32') {
    const conflictPath = makeShortSockPath(dir, 'conflict.sock'); fs.mkdirSync(conflictPath);
    const realBridge = createCompanionRpcBridge({ sockPath: conflictPath, getClients: () => [] }); t.after(() => realBridge.close());
    await assert.rejects(() => realBridge.start()); fs.rmdirSync(conflictPath); await realBridge.start();
    const status = await sendRawCompanionLine(conflictPath, `${JSON.stringify({ id: 'ok1', tool: 'bridge.status' })}\n`);
    assert.deepEqual([status.ok, status.result.online_count], [true, 0]);
  } });

test('companion-rpc: full request routing, RBAC/L2 block, chunked framing, limits, disconnect, timeout & audit', async (t) => {
  const dir = makeTempDir('agy-comp-full-', t), sockPath = makeShortSockPath(dir, 'comp.sock'); let now = 10_000; const auditEvents = [];
  let throwAudit = false; const sent1 = [], sent2 = [];
  const client1 = {
    closed: false, companionCapable: true, watcherOnly: true, device: { deviceId: 'dev-1', deviceName: 'Phone One', role: 'observe' },
    sendJson(msg) { sent1.push(msg); },
  };
  const client2 = { closed: false, companionCapable: true, watcherOnly: false, device: { deviceId: 'dev-2', label: 'Phone Two', role: 'steer' },
    sendJson(msg) { sent2.push(msg); },
  };
  const nonCompanion = { closed: false, companionCapable: false, device: { deviceId: 'dev-3' }, sendJson() {} };
  const closedClient = { closed: true, companionCapable: true, device: { deviceId: 'dev-4' }, sendJson() {} };
  let clients = [nonCompanion, closedClient, client1, client2];
  const bridge = createCompanionRpcBridge({ sockPath, getClients: () => clients, requestTimeoutMs: 10000, now: () => now,
    audit: { append(kind, data) { if (throwAudit) throw new Error('audit_disk_full'); auditEvents.push({ kind, ...data }); } },
  });
  await bridge.start(); t.after(() => bridge.close()); assert.equal(ALLOWED_COMPANION_TOOLS.has('health.ping'), true);
  const st = await sendRawCompanionLine(sockPath, `${JSON.stringify({ id: 7, tool: 'bridge.status' })}\n`, { chunkSize: 5 });
  assert.deepEqual([st.ok, st.id, st.result.online_count], [true, '7', 2]);
  assert.deepEqual(st.result.devices.map((d) => [d.deviceId, d.label, d.watcherOnly]), [['dev-1', 'Phone One', true], ['dev-2', 'Phone Two', false]]);
  for (const input of ['not-json', '[1,2]', '   ', 'x'.repeat(260 * 1024)]) {
    assert.equal((await sendRawCompanionLine(sockPath, input + '\n')).error_code, 'E_BAD_REQUEST');
  }
  for (const [request, code] of [
    [{ id: 'u1', tool: 'shell.exec' }, 'E_UNKNOWN_TOOL'],
    [{ id: 'l2', tool: 'decision.create', args: { level: ' l2 ' } }, 'E_L2_FORBIDDEN_ON_SIDEKEYS'],
    [{ id: 'miss', tool: 'health.ping', deviceId: 'dev-missing' }, 'E_NO_COMPANION_ONLINE'],
  ]) assert.equal((await callCompanionUds(sockPath, request)).error_code, code);
  const req1P = sendRawCompanionLine(sockPath, `${JSON.stringify({ id: 'r1', tool: 'decision.create', deviceId: 'dev-1', args: { level: 'L1' } })}\n`);
  await waitFor(() => sent1.length === 1); const reqId1 = sent1[0].reqId; bridge.handleClientResponse(client1, null);
  bridge.handleClientResponse(client1, { reqId: '' }); bridge.handleClientResponse(client2, { reqId: reqId1, ok: true, result: { spoof: true } }); now += 42;
  bridge.handleClientResponse(client1, { reqId: reqId1, ok: true, result: { accepted: true } });
  const resp1 = await req1P; assert.deepEqual([resp1, auditEvents.at(-1).latencyMs], [{ id: 'r1', ok: true, result: { accepted: true } }, 42]);
  const req2P = sendRawCompanionLine(sockPath, `${JSON.stringify({ id: 'r2', tool: 'health.ping' })}\n`); await waitFor(() => sent2.length === 1);
  bridge.handleClientResponse(client2, { reqId: sent2[0].reqId, ok: true, result: 'non-obj' });
  assert.deepEqual(await req2P, { id: 'r2', ok: true, result: {} });
  const req3P = sendRawCompanionLine(sockPath, `${JSON.stringify({ id: 'r3', tool: 'net.status' })}\n`); await waitFor(() => sent2.length === 2);
  bridge.handleClientResponse(client2, { reqId: sent2[1].reqId, ok: false });
  assert.deepEqual(await req3P, { id: 'r3', ok: false, error_code: 'E_ROOTD', error: 'E_ROOTD' });
  throwAudit = true;
  const throwingClient = { closed: false, companionCapable: true, device: { deviceId: 'dev-throw' }, sendJson() { throw new Error('ws_broken'); } };
  clients = [throwingClient];
  const throwResp = await sendRawCompanionLine(sockPath, `${JSON.stringify({ id: 'rt', tool: 'health.ping' })}\n`);
  assert.equal(throwResp.error_code, 'E_COMPANION_DISCONNECTED');
  throwAudit = false; clients = [client1, client2];
  const discP = sendRawCompanionLine(sockPath, `${JSON.stringify({ id: 'rd', tool: 'sensor.status', deviceId: 'dev-1' })}\n`);
  await waitFor(() => sent1.length === 2); bridge.handleClientDisconnect(null); bridge.handleClientDisconnect(client1);
  assert.equal((await discP).error_code, 'E_COMPANION_DISCONNECTED');
  const timeoutSockPath = makeShortSockPath(dir, 'comp-timeout.sock');
  const timeoutBridge = createCompanionRpcBridge({ sockPath: timeoutSockPath, getClients: () => [client2], requestTimeoutMs: 500, now: () => now });
  await timeoutBridge.start(); t.after(() => timeoutBridge.close());
  const timeoutP = sendRawCompanionLine(timeoutSockPath, `${JSON.stringify({ id: 'to', tool: 'otp.latest' })}\n`);
  assert.equal((await timeoutP).error_code, 'E_TIMEOUT');
  await timeoutBridge.close(); const sentBeforeCap = sent2.length, pendingPromises = [];
  for (let batchStart = 0; batchStart < 64; batchStart += 4) {
    const batchEnd = Math.min(64, batchStart + 4);
    for (let i = batchStart; i < batchEnd; i += 1) {
      pendingPromises.push(sendRawCompanionLine(sockPath, `${JSON.stringify({ id: `p-${i}`, tool: 'health.ping' })}\n`, { timeoutMs: 10000 }));
    }
    await waitFor(() => sent2.length >= sentBeforeCap + batchEnd, { timeout: 5000, interval: 5 });
  }
  const overflowResp = await sendRawCompanionLine(sockPath, `${JSON.stringify({ id: 'p-65', tool: 'health.ping' })}\n`, { timeoutMs: 10000 });
  assert.equal(overflowResp.error_code, 'E_TOO_MANY_PENDING');
  await bridge.close(); await bridge.close(); const settled = await Promise.all(pendingPromises);
  assert.ok(settled.every((r) => r.ok === false && r.error_code === 'E_BRIDGE_UNAVAILABLE'));
});

test('Companion RPC bridge binds 0600 socket, routes P256 watcher RPCs, blocks L2/unknown tools, and avoids plaintext audit logs', async (t) => {
  const tmpRoot = makeTempDir('maga-comp-rpc-', t), remoteDir = path.join(tmpRoot, 'remote');
  const primary = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }), watcher = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const primaryPub = primary.publicKey.export({ format: 'jwk' }), watcherPub = watcher.publicKey.export({ format: 'jwk' });
  const deviceId = '17pm-companion-dev-1'; configMod.ensureRemoteDir(remoteDir);
  configMod.writeDevices([{
        deviceId, deviceName: 'Xiaomi 17PM', role: 'steer', publicKeyJwk: { kty: primaryPub.kty, crv: primaryPub.crv, x: primaryPub.x, y: primaryPub.y },
        watcherPublicKeyJwk: { kty: watcherPub.kty, crv: watcherPub.crv, x: watcherPub.x, y: watcherPub.y }, pairedAt: Date.now() }],
    { remoteDir });
  const fakeUdsClient = { async request(method) {
      if (method === 'bridge.health') { return { ok: true, hostAttached: true, capabilities: { reduxSummaries: true }, globalPreset: 2 }; }
      if (method === 'convo.list') { return { epoch: 'e1', projects: [], conversations: [] }; }
      return {};
    }, onTap: () => () => {},
    onConnect: () => () => {},
    close() {},
  };
  let gw = null, wsSock = null;
  try {
    gw = await serverMod.createGatewayServer({
      remoteDir, sockPath: path.join(tmpRoot, 'unused-bridge.sock'), udsClient: fakeUdsClient, config: { codex: { enabled: false } }, port: 0,
      writePid: false, helloTimeoutMs: 2500,
    });
    assert.ok(gw.companionSockPath, 'gateway should expose companionSockPath');
    if (process.platform !== 'win32') {
      const mode = fs.statSync(gw.companionSockPath).mode & 0o777; assert.equal(mode, 0o600, 'companion-rpc.sock must have 0600 permissions');
    }
    const offlineResp = await callCompanionUds(gw.companionSockPath, { id: 'c1', tool: 'health.ping', args: {} });
    assert.deepEqual([offlineResp.ok, offlineResp.error_code], [false, 'E_NO_COMPANION_ONLINE']);
    const chalRes = await fetch(`http://127.0.0.1:${gw.port}/api/auth/challenge`), chalJson = await chalRes.json();
    assert.equal(chalJson.ok, true);
    const sig = crypto.sign('sha256', Buffer.from(`maga-remote/1:hello:${chalJson.nonce}:${deviceId}:0:`, 'utf8'), { key: watcher.privateKey, dsaEncoding: 'ieee-p1363' })
      .toString('base64url');
    const up = await rawWsUpgrade(gw.port); assert.equal(up.status, 101); wsSock = up.socket;
    const reader = readServerFrames(wsSock, up.head);
    const nextJson = async () => {
      for (;;) { const frame = await reader.nextFrame(); assert.ok(frame); if (frame.opcode === 1) return JSON.parse(frame.payload); }
    };
    sendWsJson(wsSock, {
            type: 'hello', protocol: 'maga-remote/1', deviceId, nonce: chalJson.nonce, signature: sig, lastSeq: 0, lastEpoch: '', watcher: true,
            capabilities: ['companion_rpc'],
          });
    const welcome = await nextJson(); assert.equal(welcome.type, 'welcome');
    const statusResp = await callCompanionUds(gw.companionSockPath, { id: 'c2', tool: 'bridge.status', args: {} });
    assert.deepEqual([statusResp.ok, statusResp.result.online_count], [true, 1]); assert.equal(statusResp.result.devices[0].deviceId, deviceId);
    const unknownResp = await callCompanionUds(gw.companionSockPath, { id: 'c3', tool: 'raw.su', args: {} });
    assert.deepEqual([unknownResp.ok, unknownResp.error_code], [false, 'E_UNKNOWN_TOOL']);
    const l2Resp = await callCompanionUds(gw.companionSockPath, { id: 'c4', tool: 'decision.create', args: { level: 'L2', title: 'git ' + 'push' } });
    assert.deepEqual([l2Resp.ok, l2Resp.error_code], [false, 'E_L2_FORBIDDEN_ON_SIDEKEYS']);
    const forwarded = [];
    const reqPromise = callCompanionUds(gw.companionSockPath, { id: 'c5', tool: 'otp.latest', args: { secretSentinelArg: 'SECRET_ARG_NEVER_AUDIT' } });
    const incomingReq = await nextJson(); forwarded.push(incomingReq);
    assert.deepEqual([incomingReq.type, incomingReq.tool, incomingReq.args.secretSentinelArg], ['companion.req', 'otp.latest', 'SECRET_ARG_NEVER_AUDIT']);
    sendWsJson(wsSock, { type: 'companion.res', reqId: incomingReq.reqId, ok: true, result: { found: true, code: 'SECRET_OTP_839201', sender: 'AutoDL' } });
    const rpcResp = await reqPromise; assert.deepEqual([rpcResp.ok, rpcResp.result.code, forwarded.length], [true, 'SECRET_OTP_839201', 1]);
    const inFlightPromise = callCompanionUds(gw.companionSockPath, { id: 'c6', tool: 'health.ping', args: {} }), req2 = await nextJson();
    assert.equal(req2.tool, 'health.ping');
    wsSock.destroy(); wsSock = null;
    const disconnectResp = await inFlightPromise; assert.deepEqual([disconnectResp.ok, disconnectResp.error_code], [false, 'E_COMPANION_DISCONNECTED']);
    const auditRaw = fs.readFileSync(gw.paths.auditFile, 'utf8'); assert.ok(auditRaw.includes('companion_rpc'));
    assert.deepEqual([auditRaw.includes('SECRET_ARG_NEVER_AUDIT'), auditRaw.includes('SECRET_OTP_839201')], [false, false]);
  } finally { try { wsSock?.destroy(); } catch {} await gw?.close(); }
});

test('uds-client: real UDS NDJSON RPC, write tokens, tap events, chunked/malformed framing, maxLineBytes, timeout & reconnect', async (t) => {
  const dir = makeTempDir('agy-uds-real-', t), sockPath = makeShortSockPath(dir, 'bridge.sock'), receivedFrames = [], serverConns = new Set();
  const startServer = () =>
    new Promise((resolve) => {
      const srv = net.createServer((conn) => {
        serverConns.add(conn); conn.on('close', () => serverConns.delete(conn));
        let buf = '';
        conn.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          let nl;
          while ((nl = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
            if (!line) continue;
            const frame = JSON.parse(line); receivedFrames.push(frame);
            if (frame.method === 'echo') {
              conn.write('\nnot-json\n{"event":"tap","payload":{"k":1}}\n');
              const reply = `${JSON.stringify({ id: frame.id, ok: true, result: { got: frame.params, token: frame.udsToken || '' } })}\n`; conn.write(reply.slice(0, 12));
              setTimeout(() => conn.write(reply.slice(12)), 5);
            } else if (frame.method === 'convo.send') { conn.write(`${JSON.stringify({ id: frame.id, ok: true, result: { token: frame.udsToken || '' } })}\n`); } else if (frame.method === 'fail.str') { conn.write(`${JSON.stringify({ id: frame.id, ok: false, error: 'boom_code' })}\n`); } else if (frame.method === 'fail.obj') { conn.write(`${JSON.stringify({ id: frame.id, ok: false, error: { message: 'obj_err' } })}\n`); } else if (frame.method === 'oversize') { conn.write(`${'a'.repeat(600)}\n`); } else if (frame.method === 'hang') {
            } }
        });
      });
      srv.listen(sockPath, () => resolve(srv));
    });
  let srv = await startServer();
  t.after(() => { for (const c of serverConns) c.destroy(); if (srv) srv.close(); });
  const client = createUdsClient({
    sockPath, autoConnect: false, udsWriteToken: 'fake-test-uds-token-1', maxLineBytes: 512, initialReconnectMs: 25, maxReconnectMs: 100,
    requestTimeoutMs: 500,
  });
  t.after(() => client.close());
  const taps = [], connects = [], disconnects = [], offTap = client.onTap((p) => taps.push(p));
  const offThrowTap = client.onTap(() => { throw new Error('listener_err'); });
  const offConn = client.onConnect(() => connects.push(1)), offDisc = client.onDisconnect((r) => disconnects.push(r)); client.onTap(null)();
  client.onConnect(null)(); client.onDisconnect(null)(); await client.connect();
  assert.deepEqual([client.isConnected(), connects.length], [true, 1]);
  const echoRes = await client.request('echo', { hi: true }); assert.deepEqual([echoRes, taps], [{ got: { hi: true }, token: '' }, [{ k: 1 }]]); offThrowTap();
  offTap();
  const writeRes = await client.request('convo.send', { text: 'hello' }); assert.equal(writeRes.token, 'fake-test-uds-token-1');
  const overrideRes = await client.request('echo', {}, { write: true, udsToken: 'fake-override-tok' }); assert.equal(overrideRes.token, 'fake-override-tok');
  await assert.rejects(() => client.request('fail.str'), (err) => err.code === 'boom_code');
  await assert.rejects(() => client.request('fail.obj'), (err) => err.code === 'obj_err');
  await assert.rejects(() => client.request('hang', {}, { timeoutMs: 30 }), /uds_timeout:hang/);
  await assert.rejects(() => client.request('oversize'), /uds_line_too_large|uds_disconnected/); await waitFor(() => disconnects.length >= 1);
  await waitFor(() => client.isConnected() && connects.length >= 2, { timeout: 1500, interval: 10 });
  for (const c of serverConns) c.destroy();
  await new Promise((resolve) => srv.close(resolve)); srv = null; await waitFor(() => !client.isConnected());
  await assert.rejects(() => client.request('echo'), /uds_unavailable/); offConn(); offDisc();
  client.close(); client.close(); // idempotent
  await assert.rejects(() => client.connect(), /uds_closed/); await assert.rejects(() => client.request('echo'), /uds_closed/);
});

test('uds-client Bug #6: stale socket races, sync createConnection throw, connect timeout & write errors', async () => {
  class FakeNetSocket extends EventEmitter {
    constructor() { super(); this.destroyed = false; this.writes = []; this.writeMode = 'ok'; }
    write(payload, _enc, cb) {
      this.writes.push(payload);
      if (this.writeMode === 'sync-throw') throw new Error('sync_write_err');
      if (this.writeMode === 'async-err') { queueMicrotask(() => cb?.(new Error('async_write_err'))); return false; }
      queueMicrotask(() => cb?.(null)); return true;
    }
    destroy(err) { this.destroyed = true; this.destroyErr = err || null; }
  }
  let createCount = 0; const sockets = [];
  const fakeNet = { createConnection() {
      createCount += 1;
      if (createCount === 1) throw new Error('sync_connect_boom');
      const s = new FakeNetSocket(); sockets.push(s); return s;
    } };
  const client = createUdsClient({ sockPath: '/fake/uds.sock', autoConnect: false, connectTimeoutMs: 25, initialReconnectMs: 5000, netImpl: fakeNet });
  const disconnects = []; client.onDisconnect((r) => disconnects.push(r)); await assert.rejects(() => client.connect(), /sync_connect_boom/);
  const keepAlive = setTimeout(() => {}, 200);
  try { await assert.rejects(() => client.connect(), /uds_connect_timeout/); } finally { clearTimeout(keepAlive); }
  const staleSock = sockets[0]; assert.equal(staleSock.destroyed, true); const conn2P = client.connect(), activeSock = sockets[1];
  activeSock.emit('connect'); await conn2P; assert.equal(client.isConnected(), true);
  const pendingReqP = client.request('ping', {}); staleSock.emit('data', Buffer.from('{"id":"1","ok":false,"error":"stale"}\n'));
  staleSock.emit('error', new Error('late_stale_err')); staleSock.emit('close'); staleSock.emit('connect');
  assert.equal(client.isConnected(), true, 'stale socket events must not disconnect active socket');
  assert.equal(disconnects.length, 0, 'stale socket must not trigger disconnectListeners');
  activeSock.emit('data', Buffer.from('{"id":"1","ok":true,"result":{"ok":true}}\n')); assert.deepEqual(await pendingReqP, { ok: true });
  activeSock.writeMode = 'sync-throw'; await assert.rejects(() => client.request('m1'), /sync_write_err/); activeSock.writeMode = 'async-err';
  await assert.rejects(() => client.request('m2'), /async_write_err/); activeSock.writeMode = 'ok';
  activeSock.emit('error', Object.assign(new Error('reset'), { code: 'ECONNRESET' })); activeSock.emit('close'); assert.deepEqual(disconnects, ['ECONNRESET']);
  const conn3P = client.connect(), inFlightSock = sockets[2]; client.close(); inFlightSock.emit('connect');
  await assert.rejects(() => conn3P, /uds_closed/);
});

test('autonomy/fx Bug #5: !canvas.isConnected clears fxTickFn so reconnecting canvas resumes animation cleanly', async (t) => {
  const prevDoc = globalThis.document, prevWin = globalThis.window, prevRaf = globalThis.requestAnimationFrame, prevCaf = globalThis.cancelAnimationFrame;
  const prevRO = globalThis.ResizeObserver, visListeners = new Set(), rootAttrs = new Map(), rootClasses = new Set(); const bodyClasses = new Set();
  let hidden = false, reducedMedia = false, dpr = 2.5, nextRafId = 1; const rafQueue = new Map(), roInstances = []; let roThrow = false;
  globalThis.document = {
    get hidden() { return hidden; },
    documentElement: { getAttribute: (k) => rootAttrs.get(k) ?? null, classList: { contains: (c) => rootClasses.has(c) } },
    body: { classList: { contains: (c) => bodyClasses.has(c) } }, addEventListener(ev, fn) { if (ev === 'visibilitychange') visListeners.add(fn); },
    removeEventListener(ev, fn) { if (ev === 'visibilitychange') visListeners.delete(fn); },
  };
  globalThis.window = { get devicePixelRatio() { return dpr; }, matchMedia: () => ({ matches: reducedMedia }) };
  globalThis.requestAnimationFrame = (fn) => { const id = nextRafId++; rafQueue.set(id, fn); return id; };
  globalThis.cancelAnimationFrame = (id) => { rafQueue.delete(id); };
  globalThis.ResizeObserver = class FakeRO { constructor(cb) {
      if (roThrow) throw new Error('ro_unsupported');
      this.cb = cb; this.disconnected = false; this.observed = [];
      roInstances.push(this);
    }
    observe(el) { this.observed.push(el); }
    disconnect() { this.disconnected = true; }
  };
  t.after(() => {
    globalThis.document = prevDoc; globalThis.window = prevWin; globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCaf; globalThis.ResizeObserver = prevRO;
  });
  const flushRaf = (ts) => { const entries = [...rafQueue.entries()]; rafQueue.clear(); for (const [, fn] of entries) fn(ts); };
  const emitVisibility = (nextHidden) => { hidden = nextHidden; for (const fn of [...visListeners]) fn(); };
  let prefs = { motionLevel: 'full', claudeTheme: 'matrix' }, disposed = false; const paints = [];
  const motionThemesObj = { CLAUDE_PALETTES: { opus: { speedMul: 1.5 } },
    paintClaudeSlider(ctx, pal, theme, w, h, flow, clock, alpha, opts) { paints.push({ kind: 'claude', theme, w, h, flow, clock, isLight: opts.isLight }); },
    paintCodexSlider(ctx, w, h, flow, clock) { paints.push({ kind: 'codex', w, h, flow, clock }); },
  };
  const makeCanvas = ({ parentW = 140, parentH = 30, connected = true } = {}) => {
    const transforms = [];
    return { isConnected: connected, width: 0, height: 0, clientWidth: 0, clientHeight: 0,
      parentElement: { clientWidth: parentW, clientHeight: parentH, getBoundingClientRect: () => ({ width: 120, height: 26 }) },
      getBoundingClientRect: () => ({ width: 0, height: 0 }),
      getContext: (kind) => (kind === '2d' ? { setTransform: (...a) => transforms.push(a) } : null), _transforms: transforms,
    };
  };
  const ctl = createAutonomyFxController({ studioPrefs: { get: () => prefs }, motionThemes: () => motionThemesObj, isDisposed: () => disposed });
  t.after(() => ctl.dispose());
  const canvas = makeCanvas(); ctl.startFxLoop(canvas, 'opus'); assert.deepEqual([paints.length, canvas.width], [1, 280]); // 140 * clamped dpr 2
  assert.deepEqual([paints[0].isLight, rafQueue.size], [true, 1]);
  flushRaf(100); assert.deepEqual([paints.length, rafQueue.size], [2, 0]); canvas.isConnected = false;
  await waitFor(() => roInstances[0].disconnected === true, { timeout: 1000, interval: 10 });
  assert.equal(rafQueue.size, 0, 'disconnected canvas must not queue rAF');
  canvas.isConnected = true; ctl.startFxLoop(canvas, 'opus'); assert.equal(paints.length, 3, 'reconnected canvas must paint immediately on restart');
  assert.equal(rafQueue.size, 1, 'reconnected canvas must resume rAF instead of stalling');
  roInstances.at(-1).cb([{ contentRect: { width: 160.4, height: 32.2 } }]); flushRaf(200); assert.deepEqual([paints.at(-1).w, paints.at(-1).h], [160, 32]);
  rootAttrs.set('data-ag-theme-mode', 'dark'); rootAttrs.set('data-agy-platform', 'win32'); prefs = { motionLevel: 'reduced', claudeTheme: 'pulse' };
  ctl.startFxLoop(canvas, 'codex'); assert.equal(paints.at(-1).kind, 'codex'); flushRaf(500);
  const countBeforeEarly = paints.length; await waitFor(() => rafQueue.size === 1, { timeout: 1000, interval: 10 }); flushRaf(510);
  assert.equal(paints.length, countBeforeEarly, 'early rAF before minInterval must defer without repaint');
  emitVisibility(true); assert.equal(rafQueue.size, 0);
  const paintsWhileHidden = paints.length; ctl.startFxLoop(canvas, 'codex'); assert.equal(paints.length, paintsWhileHidden);
  emitVisibility(false); assert.equal(rafQueue.size, 1, 'visibilitychange to visible must resume rAF'); emitVisibility(true);
  canvas.isConnected = false; emitVisibility(false); assert.equal(rafQueue.size, 0);
  canvas.isConnected = true; ctl.startFxLoop(canvas, 'codex'); assert.equal(rafQueue.size, 1);
  emitVisibility(true); prefs = { motionLevel: 'off', claudeTheme: 'matrix' }; emitVisibility(false); // paints static and stops loop
  assert.equal(rafQueue.size, 0);
  prefs = { motionLevel: 'full', claudeTheme: 'matrix' }; rootAttrs.clear(); rootClasses.add('dark');
  ctl.startFxLoop(canvas, 'opus'); assert.equal(paints.at(-1).isLight, false); reducedMedia = true;
  ctl.startFxLoop(canvas, 'opus'); assert.equal(rafQueue.size, 0); reducedMedia = false;
  roThrow = true; rootClasses.clear(); bodyClasses.add('dark');
  const bareCanvas = makeCanvas({ parentW: 0, parentH: 0 }); bareCanvas.parentElement = null; ctl.startFxLoop(bareCanvas, 'opus');
  assert.deepEqual([paints.at(-1).w, paints.at(-1).h, paints.at(-1).isLight], [116, 28, false]);
  bareCanvas.isConnected = false; flushRaf(0); // exercises fallback to performance.now() or early exit
  assert.equal(rafQueue.size, 0);
  const badCtl = createAutonomyFxController({ motionThemes: () => { throw new Error('mt_err'); } });
  badCtl.startFxLoop(canvas, 'opus'); badCtl.dispose();
  const noCtxCanvas = { ...makeCanvas(), getContext: () => { throw new Error('no_ctx'); } };
  ctl.startFxLoop(noCtxCanvas, 'opus'); disposed = true; ctl.dispose();
  assert.equal(visListeners.size, 0);
  const finalPaints = paints.length; ctl.startFxLoop(canvas, 'opus'); assert.equal(paints.length, finalPaints);
});

async function getFreePort(t) { const { port, close } = await createMockHttpServer(t); await close(); return port; }
for (const action of ['disconnect', 'shutdown']) test(`IPC ${action} stops the gateway and removes gateway.pid`, async (t) => {
  const tmpRoot = makeTmpDir(t, 'maga-rem-ipc-'), remoteDir = path.join(tmpRoot, 'remote'); configMod.ensureRemoteDir(remoteDir);
  const freePort = await getFreePort(t); configMod.saveRemoteConfig({ enabled: true, port: freePort }, { remoteDir });
  const child = fork(path.join(GW_DIR, 'server.mjs'), [], {
    env: { ...process.env, MAGA_REMOTE_STATE_DIR: remoteDir, MAGA_REMOTE_SOCK_PATH: path.join(tmpRoot, 'missing.sock') },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  try {
    await new Promise((resolve, reject) => {
      let buf = ''; const t = setTimeout(() => reject(new Error('fork_start_timeout')), 4000);
      child.stdout.on('data', (d) => { buf += d.toString('utf8'); if (buf.includes('maga_remote_gateway_listening')) { clearTimeout(t); resolve(); } });
      child.once('exit', (code) => { clearTimeout(t); reject(new Error(`gateway_exited_early_${code}`)); });
    });
    const pidPath = path.join(remoteDir, 'gateway.pid'); assert.equal(fs.existsSync(pidPath), true);
    const exited = once(child, 'exit', { signal: AbortSignal.timeout(4000) });
    if (action === 'disconnect') child.disconnect();
    else child.send({ type: 'shutdown' });
    assert.equal((await exited)[0], 0); assert.equal(fs.existsSync(pidPath), false);
    if (action === 'shutdown') assert.match(fs.readFileSync(path.join(remoteDir, 'audit.jsonl'), 'utf8'), /"event":"gateway_stop"/);
  } finally { if (child.exitCode === null) { try { child.kill('SIGKILL'); } catch {} } }
});

test('remote/shared/fs-paths.mjs handles Windows Named Pipes, permission gating, EPERM rename retries', async () => {
  const sharedMod = await import(pathToFileURL(path.join(REPO, 'remote', 'shared', 'fs-paths.mjs')).href);
  const winPipe = sharedMod.resolveSockPath('C:\\Users\\dev\\.gemini\\antigravity\\anti-claude\\remote', null, { platform: 'win32', env: {} });
  assert.equal(sharedMod.isWindowsNamedPipe(winPipe), true); assert.match(winPipe, /^\\\\\.\\pipe\\maga-rem-[0-9a-f]{16}$/);
  const explicitPipe = '\\\\.\\pipe\\custom-test-pipe';
  assert.equal(sharedMod.resolveSockPath('C:\\tmp', explicitPipe, { platform: 'win32', env: {} }), explicitPipe);
  assert.deepEqual([sharedMod.isPosixPermsEnforced('win32'), sharedMod.isPosixPermsEnforced('darwin')], [false, true]);
  let renameAttempts = 0;
  sharedMod.renameWithWinRetry('a.tmp', 'a.json', { platform: 'win32', backoffMs: 1,
    renameFn: () => {
      renameAttempts += 1;
      if (renameAttempts < 3) { const err = new Error('transient lock'); err.code = renameAttempts === 1 ? 'EPERM' : 'EBUSY'; throw err; }
    } });
  assert.equal(renameAttempts, 3);
});
