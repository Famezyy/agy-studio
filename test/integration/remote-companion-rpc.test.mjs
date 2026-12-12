import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const GW_DIR = path.join(REPO, 'remote', 'gateway');

const configMod = await import(pathToFileURL(path.join(GW_DIR, 'config.mjs')).href);
const serverMod = await import(pathToFileURL(path.join(GW_DIR, 'server.mjs')).href);

function rawWsUpgrade(port, headers = {}) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/ws',
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': key,
        ...headers,
      },
    });
    req.on('upgrade', (res, socket, head) => resolve({ status: res.statusCode, socket, head }));
    req.on('response', (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

function makeMaskedClientFrame(opcode, payloadBuf = Buffer.alloc(0)) {
  const mask = crypto.randomBytes(4);
  const len = payloadBuf.length;
  let hdr;
  if (len < 126) {
    hdr = Buffer.allocUnsafe(2);
    hdr[0] = 0x80 | opcode;
    hdr[1] = 0x80 | len;
  } else if (len <= 0xffff) {
    hdr = Buffer.allocUnsafe(4);
    hdr[0] = 0x80 | opcode;
    hdr[1] = 0x80 | 126;
    hdr.writeUInt16BE(len, 2);
  } else {
    hdr = Buffer.allocUnsafe(10);
    hdr[0] = 0x80 | opcode;
    hdr[1] = 0x80 | 127;
    hdr.writeBigUInt64BE(BigInt(len), 2);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) masked[i] = payloadBuf[i] ^ mask[i & 3];
  return Buffer.concat([hdr, mask, masked]);
}

function readServerFrames(socket, head = Buffer.alloc(0)) {
  let buf = Buffer.from(head);
  const frames = [];
  const waiters = [];
  const pump = () => {
    while (buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const opcode = b0 & 0x0f;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < off + 2) break;
        len = buf.readUInt16BE(off);
        off += 2;
      } else if (len === 127) {
        if (buf.length < off + 8) break;
        len = Number(buf.readBigUInt64BE(off));
        off += 8;
      }
      if (buf.length < off + len) break;
      const payload = buf.subarray(off, off + len);
      buf = buf.subarray(off + len);
      frames.push({ opcode, payload });
      while (waiters.length > 0 && frames.length > 0) {
        waiters.shift()(frames.shift());
      }
    }
  };
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    pump();
  });
  pump();
  return {
    nextJson(timeoutMs = 3000) {
      const pull = () => {
        if (frames.length > 0) {
          const f = frames.shift();
          if (f.opcode === 0x1) {
            return Promise.resolve(JSON.parse(f.payload.toString('utf8')));
          }
          return pull();
        }
        return new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('ws_frame_timeout')), timeoutMs);
          waiters.push((f) => {
            clearTimeout(t);
            if (f.opcode === 0x1) resolve(JSON.parse(f.payload.toString('utf8')));
            else pull().then(resolve, reject);
          });
        });
      };
      return pull();
    },
  };
}

function callCompanionUds(sockPath, reqObj) {
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(sockPath);
    let buf = '';
    const timer = setTimeout(() => {
      conn.destroy();
      reject(new Error('companion_uds_timeout'));
    }, 3000);
    conn.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    conn.once('connect', () => {
      conn.write(`${JSON.stringify(reqObj)}\n`);
    });
    conn.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        clearTimeout(timer);
        const line = buf.slice(0, nl).trim();
        conn.end();
        resolve(JSON.parse(line));
      }
    });
  });
}

test('Companion RPC bridge binds 0600 socket, routes P256 watcher RPCs, blocks L2/unknown tools, and avoids plaintext audit logs', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'maga-comp-rpc-'));
  const remoteDir = path.join(tmpRoot, 'remote');
  const primary = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const watcher = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const primaryPub = primary.publicKey.export({ format: 'jwk' });
  const watcherPub = watcher.publicKey.export({ format: 'jwk' });
  const deviceId = '17pm-companion-dev-1';

  configMod.ensureRemoteDir(remoteDir);
  configMod.writeDevices(
    [
      {
        deviceId,
        deviceName: 'Xiaomi 17PM',
        role: 'steer',
        publicKeyJwk: { kty: primaryPub.kty, crv: primaryPub.crv, x: primaryPub.x, y: primaryPub.y },
        watcherPublicKeyJwk: { kty: watcherPub.kty, crv: watcherPub.crv, x: watcherPub.x, y: watcherPub.y },
        pairedAt: Date.now(),
      },
    ],
    { remoteDir }
  );

  const fakeUdsClient = {
    async request(method) {
      if (method === 'bridge.health') {
        return {
          ok: true,
          hostAttached: true,
          capabilities: { reduxSummaries: true },
          globalPreset: 2,
        };
      }
      if (method === 'convo.list') {
        return { epoch: 'e1', projects: [], conversations: [] };
      }
      return {};
    },
    onTap: () => () => {},
    onConnect: () => () => {},
    close() {},
  };

  let gw = null;
  let wsSock = null;

  try {
    gw = await serverMod.createGatewayServer({
      remoteDir,
      sockPath: path.join(tmpRoot, 'unused-bridge.sock'),
      udsClient: fakeUdsClient,
      port: 0,
      writePid: false,
      helloTimeoutMs: 2500,
    });

    assert.ok(gw.companionSockPath, 'gateway should expose companionSockPath');
    if (process.platform !== 'win32') {
      const mode = fs.statSync(gw.companionSockPath).mode & 0o777;
      assert.equal(mode, 0o600, 'companion-rpc.sock must have 0600 permissions');
    }

    // Before watcher connects -> E_NO_COMPANION_ONLINE
    const offlineResp = await callCompanionUds(gw.companionSockPath, {
      id: 'c1',
      tool: 'health.ping',
      args: {},
    });
    assert.equal(offlineResp.ok, false);
    assert.equal(offlineResp.error_code, 'E_NO_COMPANION_ONLINE');

    // Connect P256 watcher client with capability companion_rpc
    const chalRes = await fetch(`http://127.0.0.1:${gw.port}/api/auth/challenge`);
    const chalJson = await chalRes.json();
    assert.equal(chalJson.ok, true);

    const sig = crypto
      .sign('sha256', Buffer.from(`maga-remote/1:hello:${chalJson.nonce}:${deviceId}:0:`, 'utf8'), {
        key: watcher.privateKey,
        dsaEncoding: 'ieee-p1363',
      })
      .toString('base64url');

    const up = await rawWsUpgrade(gw.port);
    assert.equal(up.status, 101);
    wsSock = up.socket;
    const reader = readServerFrames(wsSock, up.head);

    wsSock.write(
      makeMaskedClientFrame(
        0x1,
        Buffer.from(
          JSON.stringify({
            type: 'hello',
            protocol: 'maga-remote/1',
            deviceId,
            nonce: chalJson.nonce,
            signature: sig,
            lastSeq: 0,
            lastEpoch: '',
            watcher: true,
            capabilities: ['companion_rpc'],
          }),
          'utf8'
        )
      )
    );

    const welcome = await reader.nextJson();
    assert.equal(welcome.type, 'welcome');

    // 1. bridge.status reports online device
    const statusResp = await callCompanionUds(gw.companionSockPath, {
      id: 'c2',
      tool: 'bridge.status',
      args: {},
    });
    assert.equal(statusResp.ok, true);
    assert.equal(statusResp.result.online_count, 1);
    assert.equal(statusResp.result.devices[0].deviceId, deviceId);

    // 2. Hard-block unknown tool & L2 side-key decision before touching WS
    const unknownResp = await callCompanionUds(gw.companionSockPath, {
      id: 'c3',
      tool: 'raw.su',
      args: {},
    });
    assert.equal(unknownResp.ok, false);
    assert.equal(unknownResp.error_code, 'E_UNKNOWN_TOOL');

    const l2Resp = await callCompanionUds(gw.companionSockPath, {
      id: 'c4',
      tool: 'decision.create',
      args: { level: 'L2', title: 'git push' },
    });
    assert.equal(l2Resp.ok, false);
    assert.equal(l2Resp.error_code, 'E_L2_FORBIDDEN_ON_SIDEKEYS');

    // 3. Successful round-trip RPC over watcher WS
    const forwarded = [];
    const reqPromise = callCompanionUds(gw.companionSockPath, {
      id: 'c5',
      tool: 'otp.latest',
      args: { secretSentinelArg: 'SECRET_ARG_NEVER_AUDIT' },
    });

    const incomingReq = await reader.nextJson();
    forwarded.push(incomingReq);
    assert.equal(incomingReq.type, 'companion.req');
    assert.equal(incomingReq.tool, 'otp.latest');
    assert.equal(incomingReq.args.secretSentinelArg, 'SECRET_ARG_NEVER_AUDIT');

    wsSock.write(
      makeMaskedClientFrame(
        0x1,
        Buffer.from(
          JSON.stringify({
            type: 'companion.res',
            reqId: incomingReq.reqId,
            ok: true,
            result: { found: true, code: 'SECRET_OTP_839201', sender: 'AutoDL' },
          }),
          'utf8'
        )
      )
    );

    const rpcResp = await reqPromise;
    assert.equal(rpcResp.ok, true);
    assert.equal(rpcResp.result.code, 'SECRET_OTP_839201');
    assert.equal(forwarded.length, 1);

    // 4. Client disconnect rejects in-flight RPC cleanly
    const inFlightPromise = callCompanionUds(gw.companionSockPath, {
      id: 'c6',
      tool: 'health.ping',
      args: {},
    });
    const req2 = await reader.nextJson();
    assert.equal(req2.tool, 'health.ping');
    wsSock.destroy();
    wsSock = null;

    const disconnectResp = await inFlightPromise;
    assert.equal(disconnectResp.ok, false);
    assert.equal(disconnectResp.error_code, 'E_COMPANION_DISCONNECTED');

    // 5. Audit log is strictly metadata-only (zero plaintext args/OTP)
    const auditRaw = fs.readFileSync(gw.paths.auditFile, 'utf8');
    assert.ok(auditRaw.includes('companion_rpc'));
    assert.equal(auditRaw.includes('SECRET_ARG_NEVER_AUDIT'), false);
    assert.equal(auditRaw.includes('SECRET_OTP_839201'), false);
  } finally {
    try {
      wsSock?.destroy();
    } catch {}
    await gw?.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
