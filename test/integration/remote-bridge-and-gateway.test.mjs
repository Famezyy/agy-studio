/**
 * AGY Studio Remote Control — Bridge, Gateway, Android OTA & Role-Sync Integration Tests
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const GW_DIR = path.join(REPO, 'remote', 'gateway');
const PWA_DIR = path.join(REPO, 'remote', 'pwa');

const configMod = await import(pathToFileURL(path.join(GW_DIR, 'config.mjs')).href);
const serverMod = await import(pathToFileURL(path.join(GW_DIR, 'server.mjs')).href);
const lockMod = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'remote', 'cascade-lock.mjs')).href);
const studioBridgeMod = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'remote', 'studio-bridge.mjs')).href);
const opusService = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'services', 'opus-gate-service.mjs')).href);
const acService = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'services', 'auto-compact-service.mjs')).href);

function writeInterruptedConvDb(convDir, cid, { lastIdx = 4, stepType = 15, status = 8 } = {}) {
  fs.mkdirSync(convDir, { recursive: true });
  const dbPath = path.join(convDir, `${cid}.db`);
  const db = new DatabaseSync(dbPath);
  db.exec(
    'CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, error_details BLOB, metadata BLOB, step_payload BLOB);'
  );
  const stmt = db.prepare(
    'INSERT INTO steps (idx, step_type, status, error_details, metadata, step_payload) VALUES (?, ?, ?, ?, ?, ?);'
  );
  stmt.run(0, 14, 3, Buffer.alloc(0), Buffer.alloc(0), Buffer.alloc(0));
  stmt.run(lastIdx, stepType, status, Buffer.alloc(0), Buffer.alloc(0), Buffer.alloc(0));
  db.close();
}

async function signHello(privateKey, { nonce, deviceId, lastSeq = 0, lastEpoch = '' }) {
  const payload = `maga-remote/1:hello:${nonce}:${deviceId}:${lastSeq ?? 0}:${lastEpoch || ''}`;
  const sigBuf = await crypto.webcrypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    privateKey,
    new TextEncoder().encode(payload)
  );
  return Buffer.from(sigBuf).toString('base64url');
}

function makeMaskedClientFrame(opcode, payloadBuf = Buffer.alloc(0)) {
  const mask = crypto.randomBytes(4);
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | len]);
  } else if (len <= 0xffff) {
    header = Buffer.from([0x80 | opcode, 0x80 | 126, (len >>> 8) & 0xff, len & 0xff]);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) masked[i] = payloadBuf[i] ^ mask[i % 4];
  return Buffer.concat([header, mask, masked]);
}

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
    req.on('error', reject);
    req.end();
  });
}

function readServerFrames(socket, initialBuf = Buffer.alloc(0)) {
  let buf = Buffer.from(initialBuf);
  const queue = [];
  let waiter = null;

  const pump = () => {
    while (buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const len7 = b1 & 0x7f;
      let off = 2;
      let len = len7;
      if (len7 === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len7 === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      if (buf.length < off + len) return;
      const payload = buf.subarray(off, off + len);
      buf = buf.subarray(off + len);
      const frame = { opcode: b0 & 0x0f, payload };
      if (waiter) {
        const w = waiter;
        waiter = null;
        w(frame);
      } else {
        queue.push(frame);
      }
    }
  };

  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    pump();
  });
  pump();

  return {
    nextFrame(timeoutMs = 5000) {
      if (queue.length > 0) return Promise.resolve(queue.shift());
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => {
          waiter = null;
          reject(new Error('ws_read_timeout'));
        }, timeoutMs);
        waiter = (f) => {
          clearTimeout(t);
          resolve(f);
        };
      });
    },
  };
}

test('Phase 2 cascade-lock enforces single writer per cascade and suppresses desktop getResumeState during cooldown', async () => {
  lockMod.resetCascadeWriteLocksForTest();
  const cid1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
  const cid2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
  const { handleProjectRpcRequest } = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'overview-skills.mjs')).href);

  try {
    let releaseFirst;
    const gate = new Promise((r) => { releaseFirst = r; });

    const p1 = lockMod.withCascadeWriteLock(cid1, 'writer-1', async () => {
      await gate;
      return 'done-1';
    }, { markCooldownOnSuccess: true });

    await assert.rejects(
      () => lockMod.withCascadeWriteLock(cid1, 'writer-2', async () => 'should-fail'),
      (err) => err?.code === 'cascade_write_busy'
    );

    const p2 = await lockMod.withCascadeWriteLock(cid2, 'other-cascade', async () => 'ok-2');
    assert.equal(p2, 'ok-2');

    // Active lock suppresses desktop getResumeState
    const duringActive = await handleProjectRpcRequest(
      JSON.stringify({ reqId: 'rpc-1', token: 'tok-1', action: 'conversation.resumeState.get', payload: { cascadeId: cid1 } }),
      { rpcToken: 'tok-1', hostConfirmed: true }
    );
    assert.equal(duringActive.result.ok, true);
    assert.equal(duringActive.result.interrupted, false);
    assert.equal(duringActive.result.active, true);
    assert.equal(duringActive.result.reason, 'remote_write_active');

    releaseFirst();
    assert.equal(await p1, 'done-1');
    assert.equal(lockMod.isCascadeWriteActive(cid1), false);
    assert.equal(lockMod.isCascadeWriteActiveOrRecent(cid1), true, '3s cooldown should hold after write');

    // Cooldown window still suppresses desktop getResumeState
    const duringCooldown = await handleProjectRpcRequest(
      JSON.stringify({ reqId: 'rpc-2', token: 'tok-1', action: 'conversation.resumeState.get', payload: { cascadeId: cid1 } }),
      { rpcToken: 'tok-1', hostConfirmed: true }
    );
    assert.equal(duringCooldown.result.reason, 'remote_write_active');
    assert.equal(duringCooldown.result.interrupted, false);
  } finally {
    lockMod.resetCascadeWriteLocksForTest();
  }
});

test('Phase 2 studio-bridge aggregates resumeState, sanitized overview & Opus Gate proposal dismissal', async () => {
  lockMod.resetCascadeWriteLocksForTest();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'maga-rem-p2br-'));
  try {
    const convDir = path.join(tmpRoot, 'conversations');
    const stateDir = path.join(tmpRoot, 'state');
    const nativeProjectsDir = path.join(tmpRoot, 'projects');
    const convWtDir = path.join(tmpRoot, 'conv-worktrees');
    const projDir = path.join(tmpRoot, 'demo-repo');
    const proposalsDir = path.join(stateDir, 'opus-gate-proposals');
    const requestsDir = path.join(stateDir, 'auto-compact-requests');
    const quotaStateFile = path.join(stateDir, 'quota-state.json');

    fs.mkdirSync(nativeProjectsDir, { recursive: true });
    fs.mkdirSync(convWtDir, { recursive: true });
    fs.mkdirSync(projDir, { recursive: true });

    const cid = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3';
    writeInterruptedConvDb(convDir, cid, { lastIdx: 6, stepType: 15, status: 8 });

    // Interrupted DB state & suppression flags
    assert.equal(studioBridgeMod.getRemoteResumeState('bad-id').error, 'invalid_cascade_id');
    assert.equal(studioBridgeMod.getRemoteResumeState(cid, { liveBusy: true }).interrupted, false);
    assert.equal(studioBridgeMod.getRemoteResumeState(cid, { liveWaiting: true }).reason, 'waiting_user');
    const rs = studioBridgeMod.getRemoteResumeState(cid, { conversationsDir: convDir });
    assert.equal(rs.ok, true);
    assert.equal(rs.interrupted, true);
    assert.equal(rs.lastIdx, 6);
    assert.equal(rs.reason, 'aborted');

    // Fixtures for Studio Overview
    fs.writeFileSync(
      path.join(nativeProjectsDir, 'proj-demo.json'),
      JSON.stringify({ id: 'proj-demo', name: 'Demo Repo', folderUris: [pathToFileURL(projDir).href] })
    );
    fs.writeFileSync(
      path.join(convWtDir, `${cid}.json`),
      JSON.stringify({ worktreePath: path.join(tmpRoot, 'MAGA-wt', 'remote'), branch: 'feat/remote-control', repoRoot: projDir, updatedAt: Date.now() })
    );
    opusService.saveQuotaState(
      {
        tierName: 'Pro',
        claude: { fiveHourRemainingPct: 82, weeklyRemainingPct: 91, fiveHourResetSec: 1795784590, weeklyResetSec: 1796266576 },
        gemini: { fiveHourRemainingPct: 100, weeklyRemainingPct: 100, fiveHourResetSec: 1795784511, weeklyResetSec: 1796281311 },
      },
      { quotaStateFile }
    );
    const nowTs = Date.now();
    opusService.writeOpusGateProposal(
      cid,
      { kind: 'risk', reason: 'High-risk auth change', diffHash: 'abc123def456', recommendedTier: 'high', ts: nowTs },
      { proposalsDir }
    );
    acService.writeAutoCompactRequest(
      cid,
      { requestId: 'ac-1', reason: 'context_high', ctxPct: 92, ts: nowTs },
      { requestsDir }
    );

    const d = new Date(nowTs);
    const todayStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const overview = await studioBridgeMod.collectStudioOverview(
      { cascadeId: cid },
      {
        authorizedDirs: [projDir],
        nativeProjectsDir,
        convWtDir,
        now: nowTs,
        quotaOpts: { quotaStateFile },
        opusOpts: { proposalsDir, quotaStateFile },
        compactOpts: { requestsDir },
        listRepoWorktreesAsync: async () => ({
          ok: true,
          worktrees: [
            { realPath: projDir, branch: 'main', isMain: true },
            { realPath: path.join(tmpRoot, 'MAGA-wt', 'remote'), branch: 'feat/remote-control', isMain: false },
          ],
        }),
        collectUsageStatsAsync: async () => ({
          ok: true,
          days: [{ date: todayStr, requests: 5, uncached: 1200, cacheRead: 8000, cacheWrite: 500, output: 300 }],
        }),
      }
    );

    assert.equal(overview.ok, true);
    assert.equal(overview.projects.length, 1);
    assert.equal(overview.projects[0].name, 'Demo Repo');
    assert.equal(overview.projects[0].worktreeCount, 2);
    assert.equal(overview.worktreeByCid[cid].branch, 'feat/remote-control');
    assert.equal(overview.worktreeByCid[cid].projectId, 'proj-demo');
    assert.equal(overview.quota.claude.fiveHourRemainingPct, 82);
    assert.equal(overview.quota.gemini.fiveHourResetSec, 1795784511);
    assert.equal(overview.quota.gemini.weeklyResetSec, 1796281311);
    assert.equal(overview.todayUsage.totalTokens, 10_000);
    assert.equal(overview.activeCascade.opusGate.proposal.id, 'abc123def456');
    assert.equal(overview.activeCascade.autoCompact.pending.ctxPct, 92);

    const dismissed = studioBridgeMod.handleRemoteOpusDismiss(
      { cascadeId: cid, proposalId: 'abc123def456' },
      { opusOpts: { proposalsDir } }
    );
    assert.equal(dismissed.ok, true);
    assert.equal(dismissed.matched, true);
    assert.equal(opusService.getOpusGateStatus({ cascadeId: cid }, { proposalsDir, quotaStateFile }).proposal, null);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    lockMod.resetCascadeWriteLocksForTest();
  }
});

test('Phase 2 End-to-End (Gateway + Bridge + Tap): studio.overview, convo.resume, convo.compact & opus.dismiss', async () => {
  lockMod.resetCascadeWriteLocksForTest();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'maga-rem-p2e2e-'));
  const remoteDir = path.join(tmpRoot, 'remote');
  const stateDir = path.join(tmpRoot, 'state');
  const convDir = path.join(tmpRoot, 'conversations');
  const sockPath = configMod.resolveSockPath(tmpRoot);
  const bootToken = 'phase2-boot-token-0123456789abcd';
  const bridgeMod = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'remote-bridge.mjs')).href);
  const { attachedTargets } = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'env.mjs')).href);
  const { createRemoteTapModule } = await import(pathToFileURL(path.join(REPO, 'user', 'src', 'modules', 'remote-tap.mjs')).href);
  const prevTargets = Array.from(attachedTargets.entries());
  const openSockets = [];
  let gw = null;

  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://127.0.0.1:60000/c/dddddddd-dddd-4ddd-8ddd-ddddddddddd4',
  });
  const keys = ['window', 'document'];
  const prevGlobals = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  let tap = null;

  try {
    const cid = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd4';
    const otherCid = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee5';
    writeInterruptedConvDb(convDir, cid, { lastIdx: 4, stepType: 15, status: 8 });
    opusService.writeOpusGateProposal(
      cid,
      { kind: 'plan', reason: 'Plan ready', diffHash: 'planhash0001', ts: Date.now() },
      { proposalsDir: path.join(stateDir, 'opus-gate-proposals') }
    );

    globalThis.window = dom.window;
    globalThis.document = dom.window.document;

    let currentPreset = 3; // TURBO
    let hasDraft = false;
    let cidStatus = 1;
    let cidWaitingSteps = [];
    const sentMessages = [];
    const compactCalls = [];
    dom.window.__agClaudeUxBridge = {
      async triggerConversationCompact(opts) {
        compactCalls.push(opts);
        if (hasDraft) return false;
        return true;
      },
    };
    const mockStore = {
      subscribe: () => () => {},
      getState: () => ({
        userStatus: { permissionSettings: { globalPreset: currentPreset } },
        trajectorySummaries: {
          summaries: {
            [cid]: { summary: 'Interrupted Task', status: cidStatus, waitingSteps: cidWaitingSteps },
            [otherCid]: { summary: 'Background Chat', status: 1, waitingSteps: [] },
          },
        },
      }),
    };
    const mockLsClient = {
      sendUserCascadeMessage: async (arg) => sentMessages.push(arg),
      handleCascadeUserInteraction: async () => {},
      cancelCascadeInvocation: async () => {},
      createAgentStateProviderForConvo: () => ({ getState: () => null, onDidChange: () => ({ dispose: () => {} }), dispose: () => {} }),
      getCascadeTrajectory: async () => ({ trajectory: { steps: [] } }),
    };
    dom.window.document.getElementById('root').__reactContainer$p2 = {
      memoizedProps: { store: mockStore, lsClient: mockLsClient },
      child: null,
      sibling: null,
    };

    tap = createRemoteTapModule({ state: { disposed: false } });
    const tapApi = dom.window.__agRemoteTap;
    assert.equal(tapApi.getCapabilities().capabilities.compact, true);

    attachedTargets.clear();
    attachedTargets.set('p2-host', {
      id: 'p2-host',
      type: 'page',
      hostConfirmed: true,
      trustedContextId: 1,
      ws: { readyState: 1 },
      async send(method, params) {
        if (method === 'Runtime.evaluate') {
          const val = await dom.window.eval(String(params.expression || 'null'));
          return { result: { result: { value: val } } };
        }
        return {};
      },
    });

    await bridgeMod.initRemoteBridge({
      env: {
        ANTI_CLAUDE_STATE_DIR: stateDir,
        ANTI_CLAUDE_BRAIN_DIR: path.join(tmpRoot, 'brain'),
        ANTI_CLAUDE_NATIVE_PROJECTS_DIR: path.join(tmpRoot, 'projects'),
        MAGA_REMOTE_STATE_DIR: remoteDir,
        MAGA_REMOTE_SOCK_PATH: sockPath,
        MAGA_REMOTE_UDS_TOKEN: bootToken,
        MAGA_REMOTE_CONV_DIR: convDir,
      },
      gatewayScript: path.join(tmpRoot, 'missing-gw.mjs'),
    });

    gw = await serverMod.createGatewayServer({
      remoteDir,
      sockPath,
      port: 0,
      writePid: false,
      udsWriteToken: bootToken,
    });

    const enrollAndConnect = async (role, name) => {
      configMod.writePairing(
        { code: `P2_${name}`, expiresAt: Date.now() + 60_000, role, gatewayFingerprint: gw.gatewayFingerprint },
        { remoteDir }
      );
      const kp = await crypto.webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
      const publicKeyJwk = await crypto.webcrypto.subtle.exportKey('jwk', kp.publicKey);
      const pr = await (
        await fetch(`http://127.0.0.1:${gw.port}/api/pair/complete`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: `P2_${name}`, deviceName: name, publicKeyJwk, turboAcknowledged: true }),
        })
      ).json();
      assert.equal(pr.ok, true);
      const ch = await (await fetch(`http://127.0.0.1:${gw.port}/api/auth/challenge`)).json();
      const sig = await signHello(kp.privateKey, { nonce: ch.nonce, deviceId: pr.deviceId, lastSeq: 0, lastEpoch: '' });
      const ws = await rawWsUpgrade(gw.port);
      openSockets.push(ws.socket);
      const reader = readServerFrames(ws.socket, ws.head);
      ws.socket.write(
        makeMaskedClientFrame(0x1, Buffer.from(JSON.stringify({
          type: 'hello', protocol: 'maga-remote/1', deviceId: pr.deviceId, nonce: ch.nonce, signature: sig, lastSeq: 0, lastEpoch: '',
        })))
      );
      const welcome = JSON.parse((await reader.nextFrame()).payload.toString('utf8'));
      assert.equal(welcome.type, 'welcome');
      return { ws, reader };
    };

    const callRpc = async (c, reqId, method, params) => {
      c.ws.socket.write(makeMaskedClientFrame(0x1, Buffer.from(JSON.stringify({ type: 'req', reqId, method, params }))));
      return JSON.parse((await c.reader.nextFrame()).payload.toString('utf8'));
    };

    const cObs = await enrollAndConnect('observe', 'ObsP2');
    const cSteer = await enrollAndConnect('steer', 'SteerP2');

    // Observe can read studio.overview & convo.resumeState, blocked from writes
    const ovObs = await callRpc(cObs, 'o-1', 'studio.overview', { cascadeId: cid });
    assert.equal(ovObs.ok, true);
    assert.equal(ovObs.result.activeCascade.opusGate.proposal.id, 'planhash0001');

    const rsObs = await callRpc(cObs, 'o-2', 'convo.resumeState', { cascadeId: cid });
    assert.equal(rsObs.ok, true);
    assert.equal(rsObs.result.interrupted, true);
    assert.equal(rsObs.result.lastIdx, 4);

    assert.equal(
      (await callRpc(cObs, 'o-3', 'convo.resume', { cascadeId: cid, expectedLastIdx: 4, idempotencyKey: 'k-obs-res-1', turboWriteConfirmed: true })).error,
      'forbidden_role_observe'
    );
    assert.equal(
      (await callRpc(cObs, 'o-4', 'convo.compact', { cascadeId: cid, idempotencyKey: 'k-obs-cmp-1' })).error,
      'forbidden_role_observe'
    );
    assert.equal(
      (await callRpc(cObs, 'o-5', 'opus.dismiss', { cascadeId: cid, proposalId: 'planhash0001', idempotencyKey: 'k-obs-dis-1' })).error,
      'forbidden_role_observe'
    );

    // Steer: TURBO fails closed without ack
    assert.equal(
      (await callRpc(cSteer, 's-1', 'convo.resume', { cascadeId: cid, expectedLastIdx: 4, idempotencyKey: 'k-st-res-noack', turboWriteConfirmed: false })).error,
      'turbo_write_confirmation_required'
    );

    // Stale expectedLastIdx fails with resume_state_changed
    assert.equal(
      (await callRpc(cSteer, 's-2', 'convo.resume', { cascadeId: cid, expectedLastIdx: 99, idempotencyKey: 'k-st-res-stale', turboWriteConfirmed: true })).error,
      'resume_state_changed'
    );

    // Per-cascade lock contention returns cascade_write_busy (not cached), and retry after release succeeds
    let relLock;
    const holdPromise = lockMod.withCascadeWriteLock(cid, 'desktop-writer', () => new Promise((r) => { relLock = r; }));
    const busyRes = await callRpc(cSteer, 's-3', 'convo.resume', {
      cascadeId: cid, expectedLastIdx: 4, idempotencyKey: 'k-st-res-busy', turboWriteConfirmed: true,
    });
    assert.equal(busyRes.ok, false);
    assert.equal(busyRes.error, 'cascade_write_busy');
    relLock();
    await holdPromise;

    const okRes = await callRpc(cSteer, 's-4', 'convo.resume', {
      cascadeId: cid, expectedLastIdx: 4, idempotencyKey: 'k-st-res-busy', turboWriteConfirmed: true,
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.result.resumedFromIdx, 4);
    assert.equal(sentMessages.length, 1);
    assert.ok(sentMessages[0].items[0].chunk.value.startsWith(studioBridgeMod.SILENT_RESUME_SENTINEL));

    // Cooldown immediately after convo.resume suppresses convo.resumeState
    const afterCooldownRs = await callRpc(cSteer, 's-5', 'convo.resumeState', { cascadeId: cid });
    assert.equal(afterCooldownRs.result.interrupted, false);
    assert.equal(afterCooldownRs.result.reason, 'remote_write_active');

    // convo.compact now submits native SlashCommandScopeItem directly via lsClient RPC:
    // works for background conversations & ignores desktop draft, while still rejecting running/waiting cascades.
    const sentBeforeCompact = sentMessages.length;
    const cmpBgOk = await callRpc(cSteer, 's-6', 'convo.compact', {
      cascadeId: otherCid,
      idempotencyKey: 'k-cmp-bg-rpc',
    });
    assert.equal(cmpBgOk.ok, true);
    assert.equal(cmpBgOk.result.mode, 'rpc');
    assert.equal(sentMessages.length, sentBeforeCompact + 1);
    assert.equal(sentMessages.at(-1).cascadeId, otherCid);
    assert.equal(sentMessages.at(-1).items[0].chunk.value.scopeItem.case, 'slashCommand');
    assert.equal(sentMessages.at(-1).items[0].chunk.value.scopeItem.value.info.name, 'compact');

    // Rejects compact when cascade is currently RUNNING
    cidStatus = 2;
    assert.equal(
      (await callRpc(cSteer, 's-7', 'convo.compact', { cascadeId: cid, idempotencyKey: 'k-cmp-running' })).error,
      'compact_rejected_or_busy'
    );
    cidStatus = 1;

    // Succeeds on active cascade via native RPC even while desktop composer holds a draft
    hasDraft = true;
    const cmpOk = await callRpc(cSteer, 's-8', 'convo.compact', { cascadeId: cid, idempotencyKey: 'k-cmp-ok-1' });
    assert.equal(cmpOk.ok, true);
    assert.equal(cmpOk.result.mode, 'rpc');
    assert.equal(compactCalls.length, 0, 'native RPC compact should not touch desktop DOM composer');
    hasDraft = false;

    // opus.dismiss via Gateway -> Bridge -> opus-gate-service.mjs
    // First test idempotency payloadHash binds `ts` too
    const disMismatch = await callRpc(cSteer, 's-9a', 'opus.dismiss', {
      cascadeId: cid, proposalId: 'planhash0001', ts: 123456, idempotencyKey: 'k-opus-dis-ts',
    });
    assert.equal(disMismatch.ok, true);
    assert.equal(disMismatch.result.matched, false);
    const disConflict = await callRpc(cSteer, 's-9b', 'opus.dismiss', {
      cascadeId: cid, proposalId: 'planhash0001', ts: 999999, idempotencyKey: 'k-opus-dis-ts',
    });
    assert.equal(disConflict.ok, false);
    assert.equal(disConflict.error, 'idempotency_key_conflict');

    const disOk = await callRpc(cSteer, 's-9', 'opus.dismiss', {
      cascadeId: cid, proposalId: 'planhash0001', idempotencyKey: 'k-opus-dis-1',
    });
    assert.equal(disOk.ok, true);
    assert.equal(disOk.result.matched, true);
    const ovAfterDis = await callRpc(cSteer, 's-10', 'studio.overview', { cascadeId: cid });
    assert.equal(ovAfterDis.result.activeCascade.opusGate.proposal, null);

    // P1-1 regression: convo.resume rejects during 3s cooldown and when live host is RUNNING or has waitingSteps
    assert.equal(
      (await callRpc(cSteer, 's-11', 'convo.resume', {
        cascadeId: cid, expectedLastIdx: 4, idempotencyKey: 'k-st-res-cool', turboWriteConfirmed: true,
      })).error,
      'resume_state_changed'
    );
    lockMod.resetCascadeWriteLocksForTest();
    cidStatus = 2; // RUNNING
    assert.equal(
      (await callRpc(cSteer, 's-12', 'convo.resume', {
        cascadeId: cid, expectedLastIdx: 4, idempotencyKey: 'k-st-res-live-run', turboWriteConfirmed: true,
      })).error,
      'resume_state_changed'
    );
    cidStatus = 1;
    cidWaitingSteps = [{ stepIndex: 4, case: 'permission' }];
    assert.equal(
      (await callRpc(cSteer, 's-13', 'convo.resume', {
        cascadeId: cid, expectedLastIdx: 4, idempotencyKey: 'k-st-res-live-wait', turboWriteConfirmed: true,
      })).error,
      'resume_state_changed'
    );
    cidWaitingSteps = [];
  } finally {
    for (const s of openSockets) {
      try { s.destroy(); } catch {}
    }
    await gw?.close().catch(() => {});
    tap?.dispose();
    dom.window.close();
    for (const [k, desc] of prevGlobals.entries()) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
    attachedTargets.clear();
    for (const [k, v] of prevTargets) attachedTargets.set(k, v);
    await bridgeMod.shutdownRemoteBridge().catch(() => {});
    lockMod.resetCascadeWriteLocksForTest();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Phase 2 Carbon P1 regressions: strict opus CAS, projectResources/hashed projId & parallel studio overview + explicit UDS timeouts', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'maga-rem-p2reg-'));
  try {
    const cid = 'ffffffff-ffff-4fff-8fff-fffffffffff6';
    const proposalsDir = path.join(tmpRoot, 'opus-gate-proposals');
    const nativeProjectsDir = path.join(tmpRoot, 'projects');
    const projKnown = path.join(tmpRoot, 'secret-user-path', 'known-repo');
    const projUnmatched = path.join(tmpRoot, 'secret-user-path', 'unmatched-repo');
    fs.mkdirSync(nativeProjectsDir, { recursive: true });
    fs.mkdirSync(projKnown, { recursive: true });
    fs.mkdirSync(projUnmatched, { recursive: true });

    // Strict CAS checks in studio-bridge + opus-gate-service
    opusService.writeOpusGateProposal(
      cid,
      { kind: 'risk', reason: 'A'.repeat(400), diffHash: 'hashA111', ts: 10001 },
      { proposalsDir }
    );
    assert.equal(
      studioBridgeMod.handleRemoteOpusDismiss({ cascadeId: cid, proposalId: 'active' }, { opusOpts: { proposalsDir } }).matched,
      false,
      '"active" must not bypass CAS on hashed/timestamped proposal'
    );
    assert.equal(
      studioBridgeMod.handleRemoteOpusDismiss({ cascadeId: cid, proposalId: 'ts-99999' }, { opusOpts: { proposalsDir } }).matched,
      false,
      'mismatched ts-<n> must not dismiss'
    );
    // Empty-hash debug proposal must not be dismissed by stale hash
    opusService.writeOpusGateProposal(
      cid,
      { kind: 'debug', reason: 'Error burst', diffHash: '', ts: 20002 },
      { proposalsDir }
    );
    assert.equal(
      studioBridgeMod.handleRemoteOpusDismiss({ cascadeId: cid, proposalId: 'hashA111' }, { opusOpts: { proposalsDir } }).matched,
      false,
      'stale hash must not dismiss empty-hash debug proposal'
    );
    assert.equal(
      studioBridgeMod.handleRemoteOpusDismiss({ cascadeId: cid, proposalId: 'ts-20002' }, { opusOpts: { proposalsDir } }).matched,
      true
    );

    // projectResources extraction & hashed fallback projId + parallel usage stats
    fs.writeFileSync(
      path.join(nativeProjectsDir, 'p-res.json'),
      JSON.stringify({
        id: 'proj-from-resources',
        name: 'Resources Repo',
        projectResources: { resources: [{ workspaceFolderAbsoluteUri: pathToFileURL(projKnown).href }] },
      })
    );
    let wtStarted = false;
    let usageStarted = false;
    let bothConcurrent = false;
    let relWt;
    let relUsage;
    const overviewPromise = studioBridgeMod.collectStudioOverview(
      {},
      {
        authorizedDirs: [projKnown, projUnmatched],
        nativeProjectsDir,
        listRepoWorktreesAsync: () =>
          new Promise((resolve) => {
            wtStarted = true;
            if (usageStarted) bothConcurrent = true;
            const done = () => resolve({ ok: true, worktrees: [] });
            if (relWt) done();
            else relWt = done;
          }),
        collectUsageStatsAsync: () =>
          new Promise((resolve) => {
            usageStarted = true;
            if (wtStarted) bothConcurrent = true;
            const done = () => resolve({ ok: true, days: [] });
            if (relUsage) done();
            else relUsage = done;
          }),
      }
    );
    await new Promise((r) => setTimeout(r, 20));
    relWt?.();
    relUsage?.();
    const overview = await overviewPromise;
    assert.equal(bothConcurrent, true, 'collectUsageStatsAsync must run concurrently with listRepoWorktreesAsync');
    assert.equal(overview.projects[0].id, 'proj-from-resources');
    assert.match(overview.projects[1].id, /^proj-[0-9a-f]{12}$/);
    assert.equal(overview.projects[1].id.includes('secret-user-path'), false);

    // ws-router.mjs passes explicit UDS timeouts >= studio-bridge budgets
    const wsRouterSrc = fs.readFileSync(path.join(GW_DIR, 'ws-router.mjs'), 'utf8');
    assert.match(wsRouterSrc, /request\(\s*'convo\.resumeState'[\s\S]*?timeoutMs:\s*6500/);
    assert.match(wsRouterSrc, /request\(\s*'studio\.overview'[\s\S]*?timeoutMs:\s*8500/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Android OTA Gateway Endpoints & Native Keep-Alive / Update Bridge', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'maga-rem-ota-'));
  const remoteDir = path.join(tmpRoot, 'remote');
  const distDir = path.join(tmpRoot, 'dist');
  fs.mkdirSync(remoteDir, { recursive: true });
  fs.mkdirSync(distDir, { recursive: true });
  fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><html><body>ok</body></html>');

  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/' });
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true, writable: true });

  let gw = null;
  try {
    const mockUds = {
      onTap: () => () => {},
      onConnect: () => () => {},
      request: async (method) => (method === 'bridge.health' ? { ok: true, hostAttached: true, globalPreset: 2 } : { ok: true }),
      close: () => {},
    };
    gw = await serverMod.createGatewayServer({
      remoteDir,
      pwaDistDir: distDir,
      udsClient: mockUds,
      port: 0,
      writePid: false,
    });
    const baseUrl = `http://127.0.0.1:${gw.port}`;

    // 1. Absent metadata/APK -> available: false and 404
    const missMeta = await (await fetch(`${baseUrl}/api/android/latest`)).json();
    assert.deepEqual(missMeta, { ok: true, available: false });
    const missApk = await fetch(`${baseUrl}/api/android/apk`);
    assert.equal(missApk.status, 404);
    const badMethod = await fetch(`${baseUrl}/api/android/latest`, { method: 'POST' });
    assert.equal(badMethod.status, 405);

    // 2. Valid APK + android-latest.json -> serves metadata, HEAD headers, and exact APK bytes
    const fakeApkBytes = Buffer.from('PK\x03\x04-fake-signed-android-apk-payload-1.4.0');
    const apkSha = crypto.createHash('sha256').update(fakeApkBytes).digest('hex');
    const apkPath = path.join(remoteDir, 'AGY-Studio-Remote.apk');
    const metaPath = path.join(remoteDir, 'android-latest.json');
    fs.writeFileSync(apkPath, fakeApkBytes);
    fs.writeFileSync(
      metaPath,
      JSON.stringify({
        schema: 1,
        versionCode: 10400,
        versionName: '1.4.0',
        filename: 'AGY-Studio-Remote.apk',
        bytes: fakeApkBytes.length,
        sha256: apkSha,
        builtAt: '2026-11-27T14:40:00.000Z',
      })
    );

    const latestRes = await (await fetch(`${baseUrl}/api/android/latest`)).json();
    assert.equal(latestRes.ok, true);
    assert.equal(latestRes.available, true);
    assert.equal(latestRes.versionCode, 10400);
    assert.equal(latestRes.versionName, '1.4.0');
    assert.equal(latestRes.bytes, fakeApkBytes.length);
    assert.equal(latestRes.sha256, apkSha);
    assert.equal(latestRes.downloadPath, '/api/android/apk');

    const headRes = await fetch(`${baseUrl}/api/android/apk`, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('content-type'), 'application/vnd.android.package-archive');
    assert.equal(headRes.headers.get('x-apk-sha256'), apkSha);

    const dlRes = await fetch(`${baseUrl}/api/android/apk`);
    assert.equal(dlRes.status, 200);
    const dlBuf = Buffer.from(await dlRes.arrayBuffer());
    assert.equal(Buffer.compare(dlBuf, fakeApkBytes), 0);

    // 3. Size mismatch or symlink must fail closed
    fs.writeFileSync(
      metaPath,
      JSON.stringify({ versionCode: 10400, versionName: '1.4.0', bytes: fakeApkBytes.length + 10, sha256: apkSha })
    );
    const mismatchRes = await (await fetch(`${baseUrl}/api/android/latest`)).json();
    assert.deepEqual(mismatchRes, { ok: true, available: false });
    assert.equal((await fetch(`${baseUrl}/api/android/apk`)).status, 404);

    // 4. PWA Native Bridge keep-alive & update helpers + deduplicated notice status + More menu
    let keepAliveFlag = false;
    const statusUpdates = [];
    const updateChecks = [];
    dom.window.__agyNative = {
      isNative: () => true,
      getAppVersion: () => '1.4.0',
      isKeepAliveEnabled: () => keepAliveFlag,
      setKeepAliveEnabled: (v) => { keepAliveFlag = Boolean(v); return keepAliveFlag; },
      updateKeepAliveStatus: (txt) => statusUpdates.push(txt),
      checkForUpdate: (silent) => updateChecks.push(Boolean(silent)),
      openNativeSettings: () => {},
    };

    const nativeBridgeMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'native-bridge.mjs')).href);
    const mobileEnhMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'mobile-enhancements.mjs')).href);
    const moreMenuMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'more-menu.mjs')).href);
    const studioPanelMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'studio-panel.mjs')).href);

    assert.equal(nativeBridgeMod.getNativeAppVersion(), '1.4.0');
    assert.equal(nativeBridgeMod.isNativeKeepAliveEnabled(), false);

    // Status emitted while keep-alive is OFF must not poison dedup once toggled ON
    const noticeHost = dom.window.document.createElement('div');
    const connState = { wsStatus: 'connected', wsRttMs: 28, hostAttached: true, conversations: [] };
    mobileEnhMod.renderConnectionNoticeBar(noticeHost, { state: connState });
    assert.equal(statusUpdates.length, 0, 'does not emit keep-alive status while service disabled');

    assert.equal(nativeBridgeMod.setNativeKeepAliveEnabled(true), true);
    assert.equal(nativeBridgeMod.isNativeKeepAliveEnabled(), true);
    nativeBridgeMod.checkNativeAppUpdate(false);
    assert.deepEqual(updateChecks, [false]);

    mobileEnhMod.renderConnectionNoticeBar(noticeHost, { state: connState });
    mobileEnhMod.renderConnectionNoticeBar(noticeHost, { state: connState });
    assert.equal(statusUpdates.length, 1, 'identical keep-alive status must be deduplicated while enabled');
    assert.match(statusUpdates[0], /进行中 0 · 未读 0/);

    mobileEnhMod.renderConnectionNoticeBar(noticeHost, {
      state: {
        wsStatus: 'connected',
        wsRttMs: 28,
        hostAttached: true,
        conversations: [
          { id: 'c1', status: 'IDLE' },
          { id: 'c2', waitingSteps: [{ stepIndex: 1 }, { stepIndex: 2 }] },
        ],
      },
      alertManager: { getUnreadIds: () => ['c1', 'c2'] },
    });
    assert.equal(statusUpdates.length, 2);
    assert.match(statusUpdates[1], /进行中 0 · 未读 1/);

    const menuEl = dom.window.document.createElement('div');
    const notices = [];
    const menuCtrl = moreMenuMod.createMoreMenuController({
      state: {
        moreMenuOpen: true,
        wsStatus: 'connected',
        wsRttMs: 28,
        hostAttached: true,
        source: 'cdp',
        identity: { role: 'steer' },
        globalPreset: 2,
        layoutPref: 'auto',
      },
      getMenuEl: () => menuEl,
      getWsClient: () => null,
      renderMenu: studioPanelMod.renderMobileMoreMenu,
      formatPresetBadge: () => ({ label: 'REVIEW (2)' }),
      layoutButtonLabel: () => '视图: 自动',
      alertManager: { getAlertLabel: () => '提醒：开', toggleAlerts: () => true },
      setActionNotice: (msg) => notices.push(msg),
      writeLayoutPref: () => {},
      applyLayoutAttrs: () => {},
      renderSidebarList: () => {},
      renderStudioPanels: () => {},
      refreshAllData: () => {},
      handleUnpairDevice: () => {},
    });
    menuCtrl.render();
    menuEl.querySelector('[data-more-section="native"]')?.click();
    let btns = Array.from(menuEl.querySelectorAll('button.rc-more-item'));
    const kaBtn = btns.find((b) => /后台常驻监听/.test(b.textContent || '') && b.getAttribute('aria-checked') === 'true');
    const updBtn = btns.find((b) => /检查 App 更新/.test(b.textContent || '') && /v1\.4\.0/.test(b.textContent || ''));
    assert.ok(kaBtn, 'more menu must show keep-alive toggle inside native APK');
    assert.ok(updBtn, 'more menu must show check-update button with current version');
    kaBtn.click();
    assert.equal(keepAliveFlag, false);

    // If Android FGS start is blocked (setKeepAliveEnabled returns false), show block notice and stay disabled
    dom.window.__agyNative.setKeepAliveEnabled = () => {
      keepAliveFlag = false;
      return false;
    };
    btns = Array.from(menuEl.querySelectorAll('button.rc-more-item'));
    const kaOffBtn = btns.find((b) => /后台常驻监听/.test(b.textContent || '') && b.getAttribute('aria-checked') === 'false');
    assert.ok(kaOffBtn);
    kaOffBtn.click();
    assert.match(notices[notices.length - 1], /系统当前限制开启后台常驻监听/);

    // Turning back on pushes current status immediately
    dom.window.__agyNative.setKeepAliveEnabled = (v) => {
      keepAliveFlag = Boolean(v);
      return keepAliveFlag;
    };
    Array.from(menuEl.querySelectorAll('button.rc-more-item')).find((b) => /后台常驻监听/.test(b.textContent || '')).click();
    assert.equal(statusUpdates.length, 3);
    assert.match(statusUpdates[2], /进行中 0 · 未读 0/);

    updBtn.click();
    assert.deepEqual(updateChecks, [false, false]);
    delete dom.window.__agyNative;
  } finally {
    await gw?.close().catch(() => {});
    dom.window.close();
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
    else delete globalThis.document;
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
    else delete globalThis.window;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Phase 2 v1.4.1 state-sync: resume/draft cleanup, per-cid approval locks, native keep-alive sync & streaming banners', async () => {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/' });
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true, writable: true });

  try {
    const actionsMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'convo-actions.mjs')).href);
    const nativeBridgeMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'native-bridge.mjs')).href);
    const mobileEnhMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'mobile-enhancements.mjs')).href);

    const cidA = '11111111-1111-4111-8111-111111111111';
    const cidB = '22222222-2222-4222-8222-222222222222';
    const state = {
      selectedId: cidA,
      globalPreset: 2,
      draftText: 'first message',
      draftMedia: [],
      draftIdempotencyKey: 'k-init',
      turboWriteConfirmed: false,
      resumeState: { cascadeId: cidA, interrupted: true, active: false, lastIdx: 4, reason: 'interrupted' },
      snapshots: new Map([[cidA, { status: 'IDLE', resumeState: { cascadeId: cidA, interrupted: true, active: false, lastIdx: 4 } }]]),
      pendingApproveKeys: new Map(),
      pendingResumeKeys: new Map(),
      approvingByCid: new Map(),
      approvingHash: '',
      cancelConfirmArmedCid: '',
      sendBusy: false,
      resumeBusy: false,
      actionError: '',
      actionNotice: '',
    };

    let releaseFirstSend;
    let releaseFirstApprove;
    const approveStarted = [];
    const mockWs = {
      async sendMessage() {
        await new Promise((r) => {
          releaseFirstSend = r;
        });
        return { ok: true };
      },
      async resumeConversation() {
        return { ok: true };
      },
      async approveWaitingStep(cid) {
        approveStarted.push(cid);
        if (cid === cidA) {
          await new Promise((r) => {
            releaseFirstApprove = r;
          });
        }
        return { ok: true };
      },
    };

    let keySeq = 0;
    const actions = actionsMod.createConvoActionHandlers({
      state,
      getWsClient: () => mockWs,
      canSteer: () => true,
      createIdempotencyKey: () => `k-sync-${++keySeq}`,
      setActionNotice: (msg) => {
        state.actionNotice = msg;
      },
      syncComposerControls: () => {},
      renderDetailTimeline: () => {},
      fetchAndRenderSnapshot: () => {},
      refreshAllData: () => {},
    });

    // 1. handleResumeConvo clears BOTH state.resumeState AND cached snapshot.resumeState
    await actions.handleResumeConvo(state.resumeState);
    assert.equal(state.resumeState, null);
    assert.equal(state.snapshots.get(cidA)?.resumeState, null);

    // 2. handleSendDraft preserves newly typed in-flight text in localStorage instead of overwriting with ''
    const sendPromise = actions.handleSendDraft();
    state.draftText = 'typed while sending';
    releaseFirstSend();
    await sendPromise;
    assert.equal(state.draftText, 'typed while sending');
    assert.equal(mobileEnhMod.loadConversationDraft(cidA), 'typed while sending');

    // 3. Per-conversation approvingByCid lock: in-flight approval on cidA must NOT block cidB
    const pAppA = actions.handleApproveStep({ stepIndex: 1, waitingStepHash: 'h-a' }, 'allow_once');
    assert.equal(state.approvingByCid.get(cidA), 'h-a');
    state.selectedId = cidB;
    await actions.handleApproveStep({ stepIndex: 2, waitingStepHash: 'h-b' }, 'allow_once');
    assert.deepEqual(approveStarted, [cidA, cidB]);
    assert.equal(state.approvingByCid.has(cidB), false);
    assert.equal(state.approvingByCid.has(cidA), true);
    releaseFirstApprove();
    await pAppA;
    assert.equal(state.approvingByCid.has(cidA), false);

    // 4. Native keep-alive stop callback resets PWA dedup cache & fires onNativeKeepAliveChanged
    let keepAliveEnabled = true;
    const sentStatus = [];
    const kaChangedEvents = [];
    dom.window.__agyNative = {
      isNative: () => true,
      isKeepAliveEnabled: () => keepAliveEnabled,
      updateKeepAliveStatus: (txt) => sentStatus.push(txt),
    };
    const cleanupNative = nativeBridgeMod.bindNativeAndroidBridge({
      onNativeKeepAliveChanged: (val) => kaChangedEvents.push(val),
    });
    assert.equal(nativeBridgeMod.updateNativeKeepAliveStatus('已连接 · 20ms'), true);
    assert.equal(nativeBridgeMod.updateNativeKeepAliveStatus('已连接 · 20ms'), false, 'dedup skips identical text');
    keepAliveEnabled = false;
    assert.equal(dom.window.__agyNativeKeepAliveChanged(false), true);
    assert.deepEqual(kaChangedEvents, [false]);
    keepAliveEnabled = true;
    assert.equal(
      nativeBridgeMod.updateNativeKeepAliveStatus('已连接 · 20ms'),
      true,
      'after __agyNativeKeepAliveChanged cleared cache, status re-emits when re-enabled'
    );
    cleanupNative();
    delete dom.window.__agyNative;

    // 5. app.mjs + tap-session.mjs streaming banner suppression, finish overview force, applySnapshot clearing, role/epoch hooks
    const appSrc =
      fs.readFileSync(path.join(PWA_DIR, 'src', 'app.mjs'), 'utf8') +
      '\n' +
      fs.readFileSync(path.join(PWA_DIR, 'src', 'tap-session.mjs'), 'utf8');
    assert.match(appSrc, /const isStreaming =[\s\S]*?renderResumeBanner\([\s\S]*?isStreaming \? null : getEffectiveResumeState/);
    assert.match(appSrc, /const activeOpusGate =\s*!isStreaming\s*&&/);
    assert.match(appSrc, /scheduleSelectedSnapshotRefresh\(\{\s*forceOverview:\s*isFinished\s*\}\)/);
    assert.match(appSrc, /state\.resumeState\s*=\s*(?:nextSnap|snap)\.resumeState\s*\?\?\s*null;/);
    assert.match(appSrc, /onWelcome:\s*\(msg\)\s*=>\s*\{\s*state\.streams\.clear\(\);/);
    assert.match(appSrc, /onRoleChanged:\s*\(nextRole\)\s*=>/);
    assert.match(appSrc, /onEpochReset:\s*\(\)\s*=>\s*refreshAllData\(\)/);
  } finally {
    dom.window.close();
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
    else delete globalThis.document;
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
    else delete globalThis.window;
  }
});

test('Phase 2 v1.4.1 live role promotion push (ws-server -> ws-client) and epoch reset callback', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'maga-rem-rolepush-'));
  const remoteDir = path.join(tmpRoot, 'remote');
  const distDir = path.join(tmpRoot, 'dist');
  fs.mkdirSync(remoteDir, { recursive: true });
  fs.mkdirSync(distDir, { recursive: true });
  fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><html><body></body></html>');

  let gw = null;
  const openSockets = [];
  const origWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const origDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const origFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  const origWs = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  const origLs = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  let activeClient = null;

  try {
    const mockUds = {
      onTap: () => () => {},
      onConnect: () => () => {},
      request: async (method) => {
        if (method === 'bridge.health') {
          return { ok: true, hostAttached: true, globalPreset: 2, capabilities: { sendMessage: true } };
        }
        if (method === 'convo.list') return { source: 'cdp', globalPreset: 2, conversations: [] };
        return { ok: true };
      },
      close: () => {},
    };
    gw = await serverMod.createGatewayServer({
      remoteDir,
      pwaDistDir: distDir,
      udsClient: mockUds,
      port: 0,
      writePid: false,
      revocationCheckMs: 30,
    });

    const kp = await crypto.webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const publicKeyJwk = await crypto.webcrypto.subtle.exportKey('jwk', kp.publicKey);
    configMod.writePairing(
      { code: 'PROMO1', expiresAt: Date.now() + 60_000, role: 'observe', gatewayFingerprint: gw.gatewayFingerprint },
      { remoteDir }
    );
    const pairRes = await (
      await fetch(`http://127.0.0.1:${gw.port}/api/pair/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'PROMO1', deviceName: 'ObsPhone', publicKeyJwk, turboAcknowledged: true }),
      })
    ).json();
    assert.equal(pairRes.ok, true);
    assert.equal(pairRes.role, 'observe');

    const ch = await (await fetch(`http://127.0.0.1:${gw.port}/api/auth/challenge`)).json();
    const sig = await signHello(kp.privateKey, { nonce: ch.nonce, deviceId: pairRes.deviceId, lastSeq: 0, lastEpoch: '' });
    const ws = await rawWsUpgrade(gw.port);
    openSockets.push(ws.socket);
    const reader = readServerFrames(ws.socket, ws.head);
    ws.socket.write(
      makeMaskedClientFrame(
        0x1,
        Buffer.from(
          JSON.stringify({
            type: 'hello',
            protocol: 'maga-remote/1',
            deviceId: pairRes.deviceId,
            nonce: ch.nonce,
            signature: sig,
            lastSeq: 0,
            lastEpoch: '',
          })
        )
      )
    );
    const welcome = JSON.parse((await reader.nextFrame()).payload.toString('utf8'));
    assert.equal(welcome.type, 'welcome');
    assert.equal(welcome.deviceRole, 'observe');

    // Promote device from observe -> steer on disk while socket stays connected
    let closedByServer = false;
    ws.socket.once('close', () => {
      closedByServer = true;
    });
    const devs = configMod.readDevices({ remoteDir });
    configMod.writeDevices(
      devs.map((d) => (d.deviceId === pairRes.deviceId ? { ...d, role: 'steer' } : d)),
      { remoteDir }
    );

    const roleMsg = JSON.parse((await reader.nextFrame()).payload.toString('utf8'));
    assert.equal(roleMsg.type, 'role_changed');
    assert.equal(roleMsg.role, 'steer');
    assert.equal(closedByServer, false, 'role promotion must keep existing WebSocket connected');
    ws.socket.destroy();

    // Verify ws-client.mjs dispatches onRoleChanged & onEpochReset
    const rolesSeen = [];
    const epochsSeen = [];
    globalThis.localStorage = { getItem: () => null, setItem: () => {} };
    globalThis.window = { location: { protocol: 'https:', host: 'remote.example.com' }, addEventListener: () => {}, removeEventListener: () => {} };
    globalThis.document = { visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {} };
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ nonce: 'mock-n1' }) });
    let sockRef = null;
    globalThis.WebSocket = class {
      static OPEN = 1;
      static CONNECTING = 0;
      constructor() {
        this.readyState = 1;
        this._h = new Map();
        sockRef = this;
        setTimeout(() => this._h.get('open')?.(), 0);
      }
      addEventListener(ev, fn) {
        this._h.set(ev, fn);
      }
      send() {}
      close() {
        this.readyState = 3;
      }
      emitJson(obj) {
        this._h.get('message')?.({ data: JSON.stringify(obj) });
      }
    };
    const wsClientMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'ws-client.mjs')).href);
    activeClient = wsClientMod.createRemoteWsClient(
      { deviceId: pairRes.deviceId, privateKey: kp.privateKey },
      {
        onRoleChanged: (r) => rolesSeen.push(r),
        onEpochReset: (ep) => epochsSeen.push(ep),
      }
    );
    await new Promise((r) => setTimeout(r, 30));
    sockRef.emitJson({ type: 'welcome', epoch: 'ep-1', seq: 1, health: { hostAttached: true }, conversations: [] });
    sockRef.emitJson({ type: 'role_changed', role: 'steer' });
    sockRef.emitJson({ type: 'delta', epoch: 'ep-2', seq: 1, kind: 'summaries', data: { upserts: [] } });
    sockRef.emitJson({ type: 'deltas', epoch: 'ep-3', seq: 1, items: [] });
    assert.deepEqual(rolesSeen, ['steer']);
    assert.deepEqual(epochsSeen, ['ep-2', 'ep-3']);
  } finally {
    activeClient?.dispose();
    const restore = (k, desc) => {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    };
    restore('window', origWindow);
    restore('document', origDoc);
    restore('fetch', origFetch);
    restore('WebSocket', origWs);
    restore('localStorage', origLs);
    for (const s of openSockets) s.destroy();
    await gw?.close().catch(() => {});
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
