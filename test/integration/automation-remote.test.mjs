/**
 * Hermetic unit & boundary tests for Automation Remote integration:
 * - Law 4 additive-optional compatibility on `maga-remote/1`
 * - 3-boundary priority admission for `automation.task.stop` / `automation.task.stopAll`
 *   (WS server, WS router, UDS client + Daemon remote-bridge safeMode bypass)
 * - Strict auth/role/write-token enforcement & `automation.approval.decide` rejection
 * - Zero-persistence transient unicast preview channel, <= 128 KiB budget,
 *   <= 2 fps remote clamp, congestion drop, auto-unsubscribe, and immediate blackout.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { makeTmpDir, rawWsUpgrade, readServerFrames, sendWsJson } from '../helpers/index.mjs';
import * as protocol from '../../remote/shared/protocol.mjs';
import { createUdsClient } from '../../remote/gateway/uds-client.mjs';
import { createWsServer } from '../../remote/gateway/ws-server.mjs';
import { createAuthManager } from '../../remote/gateway/auth.mjs';
import { createAuditLogger } from '../../remote/gateway/audit.mjs';
import { readDevices, writeDevices, writePairing } from '../../remote/gateway/config.mjs';
import { createGatewayServer } from '../../remote/gateway/server.mjs';
import { initRemoteBridge, shutdownRemoteBridge } from '../../core/daemon/remote-bridge.mjs';
import { getActiveConfig } from '../../core/daemon/prefs-bundle.mjs';
import { createAutomationBroker } from '../../core/daemon/services/automation/index.mjs';

const {
  PROTOCOL_VERSION,
  MAX_MEDIA_ITEMS,
  MAX_MEDIA_B64_ITEM,
  MAX_MEDIA_B64_TOTAL,
  REMOTE_WRITE_ACTIONS,
  AUTOMATION_READ_METHODS,
  AUTOMATION_PRIORITY_STOP_METHODS,
  AUTOMATION_PREVIEW_EVENT,
  AUTOMATION_PREVIEW_BLACKOUT_EVENT,
  MAX_AUTOMATION_PREVIEW_BYTES,
  MAX_AUTOMATION_PREVIEW_REMOTE_FPS,
  isAutomationPriorityStopMethod,
} = protocol;

function makeBridgeSockPath(remoteDir, name = 'bridge.sock') {
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\agy-auto-test-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}-${name}`;
  }
  return path.join(remoteDir, name);
}

async function signHello(privateKey, { nonce, deviceId, lastSeq = 0, lastEpoch = '' }) {
  const payload = `${PROTOCOL_VERSION}:hello:${nonce}:${deviceId}:${lastSeq ?? 0}:${lastEpoch || ''}`;
  const sig = await crypto.webcrypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    privateKey,
    new TextEncoder().encode(payload),
  );
  return Buffer.from(sig).toString('base64url');
}

async function pairDevice(gw, remoteDir, { role = 'steer', code = 'AUTO0001' } = {}) {
  writePairing({ code, expiresAt: Date.now() + 60_000, role, gatewayFingerprint: gw.gatewayFingerprint }, { remoteDir });
  const kp = await crypto.webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const res = await fetch(`http://127.0.0.1:${gw.port}/api/pair/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code,
      deviceName: `AutoTest-${role}`,
      publicKeyJwk: await crypto.webcrypto.subtle.exportKey('jwk', kp.publicKey),
      turboAcknowledged: true,
    }),
  });
  const paired = await res.json();
  assert.equal(paired.ok, true);
  return { kp, deviceId: paired.deviceId };
}

async function readJson(reader, timeoutMs = 3000) {
  const frame = await reader.nextFrame(timeoutMs);
  assert.ok(frame, 'expected WS frame before EOF');
  return JSON.parse(frame.payload.toString('utf8'));
}

async function connectAuthedWs(t, gw, remoteDir, { role = 'steer', code } = {}) {
  const { kp, deviceId } = await pairDevice(gw, remoteDir, { role, code });
  const { nonce } = await (await fetch(`http://127.0.0.1:${gw.port}/api/auth/challenge`)).json();
  const ws = await rawWsUpgrade(gw.port, { Origin: `http://127.0.0.1:${gw.port}` });
  t.after(() => ws.socket.destroy());
  const reader = readServerFrames(ws.socket, ws.head);
  const sig = await signHello(kp.privateKey, { nonce, deviceId });
  sendWsJson(ws.socket, {
    type: 'hello', protocol: PROTOCOL_VERSION, deviceId, nonce, signature: sig, lastSeq: 0, lastEpoch: '',
  });
  const welcome = await readJson(reader);
  assert.equal(welcome.type, 'welcome');
  return { ws, reader, deviceId, kp };
}

async function waitForMessage(reader, predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = Math.max(20, deadline - Date.now());
    const msg = await readJson(reader, remaining);
    if (predicate(msg)) return msg;
  }
  throw new Error('waitForMessage_timeout');
}

async function expectNoFrame(reader, waitMs = 120) {
  let got = null;
  try {
    got = await reader.nextFrame(waitMs);
  } catch (err) {
    if (err?.message === 'frame_timeout') return;
    throw err;
  }
  assert.equal(got, null, `expected no WS frame, got ${got?.payload?.toString?.('utf8')}`);
}

test('Law 4: existing maga-remote/1 constants stay intact and automation extensions are strictly additive-optional', () => {
  assert.equal(PROTOCOL_VERSION, 'maga-remote/1');
  assert.equal(MAX_MEDIA_ITEMS, 4);
  assert.equal(MAX_MEDIA_B64_ITEM, 620_000);
  assert.equal(MAX_MEDIA_B64_TOTAL, 1_400_000);

  assert.deepEqual(AUTOMATION_PRIORITY_STOP_METHODS, ['automation.task.stop', 'automation.task.stopAll']);
  assert.equal(Object.isFrozen(AUTOMATION_PRIORITY_STOP_METHODS), true);
  assert.equal(isAutomationPriorityStopMethod('automation.task.stop'), true);
  assert.equal(isAutomationPriorityStopMethod('automation.task.stopAll'), true);
  assert.equal(isAutomationPriorityStopMethod('automation.approval.decide'), false);
  assert.equal(isAutomationPriorityStopMethod('convo.send'), false);

  assert.equal(AUTOMATION_READ_METHODS.has('automation.status.get'), true);
  assert.equal(AUTOMATION_READ_METHODS.has('automation.preview.subscribe'), true);
  assert.equal(AUTOMATION_READ_METHODS.has('automation.preview.unsubscribe'), true);
  assert.equal(AUTOMATION_READ_METHODS.has('automation.approval.decide'), false);
  assert.equal(REMOTE_WRITE_ACTIONS.has('automation.approval.decide'), false);

  assert.equal(AUTOMATION_PREVIEW_EVENT, 'automation.preview.frame');
  assert.equal(AUTOMATION_PREVIEW_BLACKOUT_EVENT, 'automation.preview.blackout');
  assert.equal(MAX_AUTOMATION_PREVIEW_BYTES, 128 * 1024);
  assert.equal(MAX_AUTOMATION_PREVIEW_REMOTE_FPS, 2);
});

test('Boundary 3 (UDS client + daemon remote-bridge): priority stop bypasses safeMode and full ordinary queue while enforcing write token and blocking approval', async (t) => {
  const tmpDir = makeTmpDir(t, 'maga-auto-b3-');
  const remoteDir = path.join(tmpDir, 'remote');
  const sockPath = makeBridgeSockPath(remoteDir, 'bridge.sock');
  const token = 'test-uds-token-auto-stop-01';

  const broker = createAutomationBroker({ enableIpc: false });
  await broker.start();
  t.after(() => broker.stop());

  const task1 = broker.createTask({ initialState: 'ACTIVE' }).task;
  const task2 = broker.createTask({ initialState: 'ACTIVE' }).task;

  const activeCfg = getActiveConfig();
  const prevSafeMode = activeCfg.safeModeActive;
  activeCfg.safeModeActive = true;
  t.after(() => { activeCfg.safeModeActive = prevSafeMode; });

  await initRemoteBridge({
    env: {
      ...process.env,
      ANTI_CLAUDE_STATE_DIR: tmpDir,
      MAGA_REMOTE_DIR: remoteDir,
      MAGA_REMOTE_SOCK_PATH: sockPath,
      MAGA_REMOTE_UDS_TOKEN: token,
    },
    gatewayScript: path.join(tmpDir, 'disabled-gateway.mjs'),
    getAutomationBroker: () => broker,
  });
  t.after(() => shutdownRemoteBridge());

  const badClient = createUdsClient({ sockPath, udsWriteToken: 'wrong-token', autoConnect: false });
  t.after(() => badClient.close());
  await badClient.connect();

  await assert.rejects(
    () => badClient.request('automation.task.stop', { taskId: task1.taskId }),
    (err) => err?.code === 'uds_unauthorized' || err?.message === 'uds_unauthorized',
  );
  await assert.rejects(
    () => badClient.request('automation.task.stopAll', {}),
    (err) => err?.code === 'uds_unauthorized' || err?.message === 'uds_unauthorized',
  );
  assert.equal(broker.getTask(task1.taskId).state, 'ACTIVE', 'unauthorized stop must not revoke task');

  const client = createUdsClient({ sockPath, udsWriteToken: token, autoConnect: false });
  t.after(() => client.close());
  await client.connect();

  // Ordinary write rejected during safeMode
  await assert.rejects(
    () => client.request('convo.cancel', { cascadeId: '11111111-1111-4111-8111-111111111111' }, { write: true }),
    (err) => err?.code === 'safe_mode_active' || err?.message === 'safe_mode_active',
  );

  // Remote approval is disabled in V1
  await assert.rejects(
    () => client.request('automation.approval.decide', { approvalId: 'apr-1', decision: 'approved' }, { write: true }),
    (err) => err?.code === 'method_not_supported' || err?.message === 'method_not_supported',
  );

  // Priority stop succeeds even while safeModeActive === true
  const stopRes = await client.request('automation.task.stop', { taskId: task1.taskId, reason: 'emergency_unit' });
  assert.equal(stopRes.ok, true);
  assert.equal(stopRes.authorityRevoked, true);
  assert.equal(stopRes.executionQuiesced, true);
  assert.equal(broker.getTask(task1.taskId).state, 'REVOKED');
  assert.equal(broker.getTask(task2.taskId).state, 'ACTIVE');

  const stopAllRes = await client.request('automation.task.stopAll', { reason: 'emergency_all' });
  assert.equal(stopAllRes.ok, true);
  assert.equal(stopAllRes.authorityRevoked, true);
  assert.equal(stopAllRes.executionQuiesced, true);
  assert.equal(broker.getTask(task2.taskId).state, 'REVOKED');

  // Verify UDS client bounded priority slot when ordinary pending queue is completely full
  const qSockPath = makeBridgeSockPath(tmpDir, 'queue-test.sock');
  const seenTokens = [];
  const server = net.createServer((sock) => {
    let buf = '';
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === 'automation.task.stop' || msg.method === 'automation.task.stopAll') {
          seenTokens.push({ method: msg.method, token: msg.udsToken || '' });
          sock.write(`${JSON.stringify({ id: msg.id, ok: true, result: { ok: true, authorityRevoked: true, executionQuiesced: true } })}\n`);
        }
        // Ordinary requests stay pending to saturate ordinary pending queue
      }
    });
  });
  await new Promise((resolve) => server.listen(qSockPath, resolve));
  t.after(() => server.close());

  const qClient = createUdsClient({
    sockPath: qSockPath, udsWriteToken: token, maxPending: 2, maxPriorityPending: 2, requestTimeoutMs: 5000, autoConnect: false,
  });
  t.after(() => qClient.close());
  await qClient.connect();

  const p1 = qClient.request('convo.list', {});
  const p2 = qClient.request('convo.list', {});
  p1.catch(() => {});
  p2.catch(() => {});

  // 3rd ordinary request rejected immediately
  await assert.rejects(
    () => qClient.request('convo.list', {}),
    (err) => err?.code === 'uds_queue_full' || err?.message === 'uds_queue_full',
  );

  // Priority stop still admitted through bounded priority slot with write token preserved
  const prioStop = await qClient.request('automation.task.stop', { taskId: 'task-prio' });
  assert.deepEqual(prioStop, { ok: true, authorityRevoked: true, executionQuiesced: true });
  const prioAll = await qClient.request('automation.task.stopAll', {});
  assert.deepEqual(prioAll, { ok: true, authorityRevoked: true, executionQuiesced: true });
  assert.deepEqual(seenTokens, [
    { method: 'automation.task.stop', token },
    { method: 'automation.task.stopAll', token },
  ]);
});

test('Boundaries 1-3 E2E: priority stop succeeds under saturated writes + safeMode, rejects unauth/observe/revoked/approval, and never writes idempotency', async (t) => {
  const tmpDir = makeTmpDir(t, 'maga-auto-e2e-');
  const remoteDir = path.join(tmpDir, 'remote');
  const sockPath = makeBridgeSockPath(remoteDir, 'bridge.sock');
  const token = 'test-uds-token-e2e-02';

  const broker = createAutomationBroker({ enableIpc: false });
  await broker.start();
  t.after(() => broker.stop());

  const taskA = broker.createTask({ initialState: 'ACTIVE' }).task;
  const taskB = broker.createTask({ initialState: 'ACTIVE' }).task;

  const activeCfg = getActiveConfig();
  const prevSafeMode = activeCfg.safeModeActive;
  activeCfg.safeModeActive = true;
  t.after(() => { activeCfg.safeModeActive = prevSafeMode; });

  await initRemoteBridge({
    env: {
      ...process.env,
      ANTI_CLAUDE_STATE_DIR: tmpDir,
      MAGA_REMOTE_DIR: remoteDir,
      MAGA_REMOTE_SOCK_PATH: sockPath,
      MAGA_REMOTE_UDS_TOKEN: token,
    },
    gatewayScript: path.join(tmpDir, 'disabled-gateway.mjs'),
    getAutomationBroker: () => broker,
  });
  t.after(() => shutdownRemoteBridge());

  const realUds = createUdsClient({ sockPath, udsWriteToken: token, maxPending: 4, autoConnect: false });
  t.after(() => realUds.close());
  await realUds.connect();

  // Wrap realUds so ordinary `convo.cancel` writes stay in-flight (saturating Boundary 1 + Boundary 2)
  // while automation RPCs pass straight through to the real UDS bridge.
  const holdResolvers = [];
  const wrappedUds = {
    onTap: (fn) => realUds.onTap(fn),
    onAutomationPreview: (fn) => realUds.onAutomationPreview(fn),
    onConnect: (fn) => realUds.onConnect(fn),
    request(method, params, opts) {
      if (method === 'bridge.health') return Promise.resolve({ ok: true, hostAttached: true, globalPreset: 2, capabilities: {} });
      if (method === 'convo.list') return Promise.resolve({ ok: true, conversations: [] });
      if (method === 'convo.cancel') {
        return new Promise((resolve) => { holdResolvers.push(() => resolve({ ok: true })); });
      }
      return realUds.request(method, params, opts);
    },
  };

  const gw = await createGatewayServer({
    remoteDir, port: 0, writePid: false, enableCompanionSocket: false,
    udsClient: wrappedUds, maxConcurrentWrites: 1, maxWritesPerMinute: 1,
  });
  t.after(() => {
    for (const r of holdResolvers) r();
    return gw.close();
  });

  // 1. Unauthenticated socket sending automation.task.stop before hello is rejected & closed
  const unauthWs = await rawWsUpgrade(gw.port, { Origin: `http://127.0.0.1:${gw.port}` });
  t.after(() => unauthWs.socket.destroy());
  const unauthReader = readServerFrames(unauthWs.socket, unauthWs.head);
  sendWsJson(unauthWs.socket, { type: 'req', reqId: 'unauth-1', method: 'automation.task.stop', params: { taskId: taskA.taskId } });
  const unauthErr = await readJson(unauthReader);
  assert.equal(unauthErr.type, 'error');
  assert.equal(broker.getTask(taskA.taskId).state, 'ACTIVE');

  // 2. Observe-role device cannot call automation.task.stop or automation.task.stopAll
  const obs = await connectAuthedWs(t, gw, remoteDir, { role: 'observe', code: 'AUTOOBS1' });
  sendWsJson(obs.ws.socket, { type: 'req', reqId: 'obs-1', method: 'automation.task.stop', params: { taskId: taskA.taskId } });
  const obsRes1 = await waitForMessage(obs.reader, (m) => m.type === 'res' && m.reqId === 'obs-1');
  assert.equal(obsRes1.ok, false);
  assert.equal(obsRes1.error, 'forbidden_role_observe');

  sendWsJson(obs.ws.socket, { type: 'req', reqId: 'obs-2', method: 'automation.task.stopAll', params: {} });
  const obsRes2 = await waitForMessage(obs.reader, (m) => m.type === 'res' && m.reqId === 'obs-2');
  assert.equal(obsRes2.ok, false);
  assert.equal(obsRes2.error, 'forbidden_role_observe');
  assert.equal(broker.getTask(taskA.taskId).state, 'ACTIVE');

  // 3. Steer-role device: automation.approval.decide is NOT exposed over Remote
  const steer = await connectAuthedWs(t, gw, remoteDir, { role: 'steer', code: 'AUTOSTR1' });
  sendWsJson(steer.ws.socket, { type: 'req', reqId: 'apr-1', method: 'automation.approval.decide', params: { approvalId: 'apr-1', decision: 'approved' } });
  const aprRes = await waitForMessage(steer.reader, (m) => m.type === 'res' && m.reqId === 'apr-1');
  assert.equal(aprRes.ok, false);
  assert.equal(aprRes.error, 'method_not_supported');

  // 4. Exhaust ordinary write concurrency & rate limit (Boundary 1 limit = max(8, 1*2) = 8; Boundary 2 limit = 1)
  const cid = '11111111-1111-4111-8111-111111111111';
  sendWsJson(steer.ws.socket, { type: 'req', reqId: 'hold-1', method: 'convo.cancel', params: { cascadeId: cid } });
  await delay(30);
  sendWsJson(steer.ws.socket, { type: 'req', reqId: 'blocked-w', method: 'convo.cancel', params: { cascadeId: cid } });
  const blockedRes = await waitForMessage(steer.reader, (m) => m.type === 'res' && m.reqId === 'blocked-w');
  assert.equal(blockedRes.ok, false);
  assert.equal(blockedRes.error, 'too_many_concurrent_writes');

  // Now send automation.task.stop & automation.task.stopAll while writes are saturated AND safeModeActive === true
  sendWsJson(steer.ws.socket, { type: 'req', reqId: 'stop-a', method: 'automation.task.stop', params: { taskId: taskA.taskId, reason: 'user_red_button' } });
  const stopARes = await waitForMessage(steer.reader, (m) => m.type === 'res' && m.reqId === 'stop-a');
  assert.equal(stopARes.ok, true);
  assert.equal(stopARes.result.authorityRevoked, true);
  assert.equal(stopARes.result.executionQuiesced, true);
  assert.equal(broker.getTask(taskA.taskId).state, 'REVOKED');
  assert.equal(broker.getTask(taskB.taskId).state, 'ACTIVE');

  sendWsJson(steer.ws.socket, { type: 'req', reqId: 'stop-all', method: 'automation.task.stopAll', params: { reason: 'panic' } });
  const stopAllRes = await waitForMessage(steer.reader, (m) => m.type === 'res' && m.reqId === 'stop-all');
  assert.equal(stopAllRes.ok, true);
  assert.equal(stopAllRes.result.authorityRevoked, true);
  assert.equal(stopAllRes.result.executionQuiesced, true);
  assert.equal(broker.getTask(taskB.taskId).state, 'REVOKED');

  // Priority stop must NOT persist to write-idempotency.json
  const idemPath = path.join(remoteDir, 'write-idempotency.json');
  assert.equal(fs.existsSync(idemPath), false, 'priority stop must not create idempotency persistence file');

  // 5. Revoked device is rejected on automation.task.stop
  const devs = readDevices({ remoteDir });
  for (const d of devs) {
    if (d.deviceId === steer.deviceId) d.revokedAt = Date.now();
  }
  writeDevices(devs, { remoteDir });
  const taskC = broker.createTask({ initialState: 'ACTIVE' }).task;
  sendWsJson(steer.ws.socket, { type: 'req', reqId: 'stop-revoked', method: 'automation.task.stop', params: { taskId: taskC.taskId } });
  const revokedErr = await waitForMessage(steer.reader, (m) => m.type === 'error' && m.error === 'device_revoked');
  assert.equal(revokedErr.error, 'device_revoked');
  assert.equal(broker.getTask(taskC.taskId).state, 'ACTIVE');
});

test('Zero-persistence transient unicast preview: subscribed-only delivery, <=2 fps clamp, <=128 KiB cap, zero ring/audit/idem persistence, immediate blackout, auto-unsubscribe', async (t) => {
  const tmpDir = makeTmpDir(t, 'maga-auto-prev-');
  const remoteDir = path.join(tmpDir, 'remote');
  const sockPath = makeBridgeSockPath(remoteDir, 'bridge.sock');
  const token = 'test-uds-token-prev-03';

  let virtualNow = 1_700_000_000_000;
  const broker = createAutomationBroker({ enableIpc: false, now: () => virtualNow });
  await broker.start();
  t.after(() => broker.stop());

  const taskA = broker.createTask({ initialState: 'ACTIVE' }).task;
  const taskB = broker.createTask({ initialState: 'ACTIVE' }).task;

  await initRemoteBridge({
    env: {
      ...process.env,
      ANTI_CLAUDE_STATE_DIR: tmpDir,
      MAGA_REMOTE_DIR: remoteDir,
      MAGA_REMOTE_SOCK_PATH: sockPath,
      MAGA_REMOTE_UDS_TOKEN: token,
    },
    gatewayScript: path.join(tmpDir, 'disabled-gateway.mjs'),
    getAutomationBroker: () => broker,
  });
  t.after(() => shutdownRemoteBridge());

  const realUds = createUdsClient({ sockPath, udsWriteToken: token, autoConnect: false });
  t.after(() => realUds.close());
  await realUds.connect();

  let previewInject = null;
  const wrappedUds = {
    onTap: (fn) => realUds.onTap(fn),
    onAutomationPreview: (fn) => {
      previewInject = fn;
      return realUds.onAutomationPreview(fn);
    },
    onConnect: (fn) => realUds.onConnect(fn),
    request(method, params, opts) {
      if (method === 'bridge.health') return Promise.resolve({ ok: true, hostAttached: true, globalPreset: 2, capabilities: {} });
      if (method === 'convo.list') return Promise.resolve({ ok: true, conversations: [] });
      return realUds.request(method, params, opts);
    },
  };

  const gw = await createGatewayServer({
    remoteDir, port: 0, writePid: false, enableCompanionSocket: false,
    udsClient: wrappedUds, now: () => virtualNow,
  });
  t.after(() => gw.close());

  const devA = await connectAuthedWs(t, gw, remoteDir, { role: 'observe', code: 'PREV0001' });
  const devB = await connectAuthedWs(t, gw, remoteDir, { role: 'observe', code: 'PREV0002' });
  const devC = await connectAuthedWs(t, gw, remoteDir, { role: 'observe', code: 'PREV0003' });

  // DevA subscribes to taskA requesting 10 fps -> clamped to <= 2 fps
  sendWsJson(devA.ws.socket, { type: 'req', reqId: 'sub-a', method: 'automation.preview.subscribe', params: { taskId: taskA.taskId, maxFps: 10 } });
  const subARes = await waitForMessage(devA.reader, (m) => m.type === 'res' && m.reqId === 'sub-a');
  assert.equal(subARes.ok, true);
  assert.equal(subARes.result.maxFps, 2);

  // DevC subscribes only to taskB; DevB does NOT subscribe
  sendWsJson(devC.ws.socket, { type: 'req', reqId: 'sub-c', method: 'automation.preview.subscribe', params: { taskId: taskB.taskId, maxFps: 1 } });
  const subCRes = await waitForMessage(devC.reader, (m) => m.type === 'res' && m.reqId === 'sub-c');
  assert.equal(subCRes.ok, true);

  // Publish frame for taskA with distinctive synthetic pixel marker
  const sentinelPixels = Buffer.from('SYNTHETIC_PREVIEW_PIXEL_MARKER_NEVER_LOG_OR_PERSIST').toString('base64');
  const pub1 = broker.publishPreviewFrame(taskA.taskId, {
    mimeType: 'image/jpeg', width: 320, height: 180, dataBase64: sentinelPixels,
  });
  assert.equal(pub1.ok, true);

  const frameA = await waitForMessage(devA.reader, (m) => m.type === AUTOMATION_PREVIEW_EVENT);
  assert.equal(frameA.taskId, taskA.taskId);
  assert.equal(frameA.dataBase64, sentinelPixels);
  assert.equal(frameA.byteLength, Buffer.from(sentinelPixels, 'base64').byteLength);

  // Unsubscribed DevB and different-task DevC must NOT receive taskA's frame
  await Promise.all([expectNoFrame(devB.reader, 100), expectNoFrame(devC.reader, 100)]);

  // Verify ZERO persistence: replay ring stays empty, no idempotency file, audit log contains ZERO pixel data
  const stats = gw.wsServer.getStats();
  assert.equal(stats.ringSize, 0, 'preview frames must NEVER enter WS replay ring');
  assert.equal(stats.seq, 0, 'preview frames must NEVER advance replay seq');
  assert.equal(fs.existsSync(path.join(remoteDir, 'write-idempotency.json')), false);
  const auditFile = path.join(remoteDir, 'audit.jsonl');
  if (fs.existsSync(auditFile)) {
    const auditRaw = fs.readFileSync(auditFile, 'utf8');
    assert.equal(auditRaw.includes(sentinelPixels), false, 'pixel payloads must NEVER appear in audit log');
  }

  // Oversized frame (> 128 KiB pre-base64) is dropped both by broker and by WS server defense-in-depth
  virtualNow += 1000;
  const oversizedB64 = Buffer.alloc(MAX_AUTOMATION_PREVIEW_BYTES + 1024, 0x42).toString('base64');
  assert.equal(broker.publishPreviewFrame(taskA.taskId, { mimeType: 'image/jpeg', dataBase64: oversizedB64 }).ok, false);
  previewInject({ type: AUTOMATION_PREVIEW_EVENT, taskId: taskA.taskId, dataBase64: oversizedB64 });
  await expectNoFrame(devA.reader, 80);

  // Remote FPS clamping: send a frame now, then another 100ms later (< 500ms at 2 fps) -> 2nd dropped
  virtualNow += 1000;
  const frame2B64 = Buffer.from('FRAME_2_ALLOWED').toString('base64');
  broker.publishPreviewFrame(taskA.taskId, { mimeType: 'image/jpeg', dataBase64: frame2B64 });
  const gotFrame2 = await waitForMessage(devA.reader, (m) => m.type === AUTOMATION_PREVIEW_EVENT);
  assert.equal(gotFrame2.dataBase64, frame2B64);

  virtualNow += 100;
  broker.publishPreviewFrame(taskA.taskId, { mimeType: 'image/jpeg', dataBase64: Buffer.from('FRAME_3_THROTTLED').toString('base64') });
  await expectNoFrame(devA.reader, 80);

  // Red takeover immediately emits `automation.preview.blackout` even inside the FPS throttle window!
  await broker.pauseTakeover(taskA.taskId, 'red_surface');
  const blackoutA = await waitForMessage(devA.reader, (m) => m.type === AUTOMATION_PREVIEW_BLACKOUT_EVENT);
  assert.equal(blackoutA.taskId, taskA.taskId);
  assert.equal(blackoutA.reason, 'red_surface');
  await expectNoFrame(devB.reader, 80);

  // Revoke also emits immediate blackout to subscribed DevC
  await broker.stopTask(taskB.taskId, 'remote_revoke');
  const blackoutC = await waitForMessage(devC.reader, (m) => m.type === AUTOMATION_PREVIEW_BLACKOUT_EVENT);
  assert.equal(blackoutC.taskId, taskB.taskId);
  assert.equal(blackoutC.reason, 'remote_revoke');

  // Auto-unsubscribe on socket close: close DevA and verify broker has zero delivered frames for taskA
  devA.ws.socket.destroy();
  await delay(80);
  const taskD = broker.createTask({ initialState: 'ACTIVE' }).task;
  broker.preview.clearBlackout(taskA.taskId);
  virtualNow += 2000;
  const afterClosePub = broker.publishPreviewFrame(taskA.taskId, {
    mimeType: 'image/jpeg', dataBase64: Buffer.from('AFTER_CLOSE').toString('base64'),
  });
  assert.equal(afterClosePub.ok, true);
  assert.equal(afterClosePub.delivered, 0, 'closed WS client must auto-unsubscribe upstream');
  assert.ok(taskD.taskId);
});

test('WS server congestion drop: congested preview socket drops preview frames without disconnecting and still admits priority stop', async (t) => {
  const tmpDir = makeTmpDir(t, 'maga-auto-cong-');
  const remoteDir = path.join(tmpDir, 'remote');
  let virtualNow = 1_700_000_010_000;
  let deliverPreview = null;
  let stopCalls = 0;

  const mockUds = {
    onTap: () => () => {},
    onAutomationPreview: (fn) => { deliverPreview = fn; return () => { deliverPreview = null; }; },
    onConnect: () => () => {},
    async request(method, params) {
      if (method === 'bridge.health') return { ok: true, hostAttached: true, globalPreset: 2, capabilities: {} };
      if (method === 'convo.list') return { ok: true, conversations: [] };
      if (method === 'automation.preview.subscribe') return { ok: true, subscribed: true, taskId: params.taskId || null, maxFps: params.maxFps };
      if (method === 'automation.task.stopAll') { stopCalls += 1; return { ok: true, authorityRevoked: true, executionQuiesced: true }; }
      return { ok: true };
    },
  };

  const audit = createAuditLogger({ remoteDir, now: () => virtualNow });
  const auth = createAuthManager({ remoteDir, audit, now: () => virtualNow });
  const transportGuard = { verifyUpgrade: async () => ({ ok: true, edge: 'loopback' }), getClientKey: () => '127.0.0.1' };
  // Set maxPreviewBufferBytes: 0 and keep maxWriteBufferBytes high so any queued bytes drop preview cleanly
  const wsServer = createWsServer({
    remoteDir, transportGuard, auth, udsClient: mockUds, audit,
    maxWriteBufferBytes: 1024 * 1024, maxPreviewBufferBytes: 0, now: () => virtualNow,
  });
  const server = http.createServer((_req, res) => { res.statusCode = 404; res.end(); });
  server.on('upgrade', (req, socket, head) => {
    // Wrap socket writableLength getter so we can deterministically simulate congestion
    let simulatedBacklog = 0;
    const origDesc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(socket), 'writableLength');
    Object.defineProperty(socket, 'writableLength', {
      configurable: true,
      get() { return simulatedBacklog || (origDesc?.get ? origDesc.get.call(this) : 0); },
    });
    server._setSimulatedBacklog = (n) => { simulatedBacklog = n; };
    wsServer.handleUpgrade(req, socket, head);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { wsServer.close(); server.close(); });

  const port = server.address().port;
  const kp = await crypto.webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  writePairing({ code: 'CONG0001', expiresAt: virtualNow + 60_000, role: 'steer', gatewayFingerprint: auth.gatewayFingerprint }, { remoteDir });
  const paired = await auth.completePairing({
    code: 'CONG0001', deviceName: 'CongClient',
    publicKeyJwk: await crypto.webcrypto.subtle.exportKey('jwk', kp.publicKey),
    turboAcknowledged: true,
  });
  assert.equal(paired.ok, true);
  const { nonce } = auth.issueChallenge('127.0.0.1');
  const ws = await rawWsUpgrade(port);
  t.after(() => ws.socket.destroy());
  const reader = readServerFrames(ws.socket, ws.head);
  const sig = await signHello(kp.privateKey, { nonce, deviceId: paired.deviceId });
  sendWsJson(ws.socket, {
    type: 'hello', protocol: PROTOCOL_VERSION, deviceId: paired.deviceId, nonce, signature: sig, lastSeq: 0, lastEpoch: '',
  });
  assert.equal((await readJson(reader)).type, 'welcome');

  sendWsJson(ws.socket, { type: 'req', reqId: 'sub-1', method: 'automation.preview.subscribe', params: { taskId: 'task-cong', maxFps: 2 } });
  const subRes = await waitForMessage(reader, (m) => m.type === 'res' && m.reqId === 'sub-1');
  assert.equal(subRes.ok, true);

  // Simulate congested socket (> maxPreviewBufferBytes: 0)
  server._setSimulatedBacklog(4096);
  deliverPreview({
    type: AUTOMATION_PREVIEW_EVENT, taskId: 'task-cong',
    dataBase64: Buffer.from('CONGESTED_DROP').toString('base64'),
  });
  await expectNoFrame(reader, 80);

  // Socket stays alive & admits priority stop even while writableLength exceeds maxWriteBufferBytes!
  server._setSimulatedBacklog(2 * 1024 * 1024);
  sendWsJson(ws.socket, { type: 'req', reqId: 'stop-cong', method: 'automation.task.stopAll', params: { reason: 'congested_stop' } });
  const stopRes = await waitForMessage(reader, (m) => m.type === 'res' && m.reqId === 'stop-cong');
  assert.equal(stopRes.ok, true);
  assert.equal(stopCalls, 1);
});
