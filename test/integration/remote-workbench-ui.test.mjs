/**
 * AGY Studio Remote Control — Composer Footer & Desktop Workbench UI Integration Tests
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

test('Phase 2 Composer Footer V2: models.list/select, convo.send image attachments, overview metrics & composer-bar DOM', async () => {
  lockMod.resetCascadeWriteLocksForTest();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'maga-rem-footerv2-'));
  const remoteDir = path.join(tmpRoot, 'remote');
  const stateDir = path.join(tmpRoot, 'state');
  const convDir = path.join(tmpRoot, 'conversations');
  const sockPath = configMod.resolveSockPath(tmpRoot);
  const bootToken = 'footer-v2-boot-token-0123456789abc';
  const bridgeMod = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'remote-bridge.mjs')).href);
  const { attachedTargets } = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'env.mjs')).href);
  const { createRemoteTapModule } = await import(pathToFileURL(path.join(REPO, 'user', 'src', 'modules', 'remote-tap.mjs')).href);
  const prevTargets = Array.from(attachedTargets.entries());
  const openSockets = [];
  let gw = null;

  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://127.0.0.1:60000/c/11111111-1111-4111-8111-111111111111',
  });
  const keys = ['window', 'document'];
  const prevGlobals = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  let tap = null;

  try {
    const cid = '11111111-1111-4111-8111-111111111111';
    writeInterruptedConvDb(convDir, cid, { lastIdx: 2, stepType: 15, status: 3 });

    // 1. studio-bridge attaches sanitized metrics on activeCascade
    const ovWithMetrics = await studioBridgeMod.collectStudioOverview(
      { cascadeId: cid },
      {
        authorizedDirs: [],
        nativeProjectsDir: path.join(tmpRoot, 'no-projects'),
        convWtDir: path.join(tmpRoot, 'no-wt'),
        quotaOpts: { quotaStateFile: path.join(stateDir, 'quota-state.json') },
        opusOpts: { proposalsDir: path.join(stateDir, 'opus'), quotaStateFile: path.join(stateDir, 'quota-state.json') },
        compactOpts: { requestsDir: path.join(stateDir, 'compact') },
        listRepoWorktreesAsync: async () => ({ ok: true, worktrees: [] }),
        collectUsageStatsAsync: async () => ({ ok: true, days: [] }),
        parseConversationMetrics: (targetCid) => ({
          cascadeId: targetCid,
          hasData: true,
          metrics: {
            ctxPct: 64,
            ctxRatioStr: '164k / 256k',
            ctx: 164000,
            ctxLimit: 256000,
            ctxLimitStr: '256k',
            ctxClass: 'ag-ctx-ok',
            displayTps: 92.4,
            useStream: true,
            ttft: 1.3,
            totDur: 2.9,
            outTok: 268,
            lastCacheRate: 91.2,
            sessionCacheRate: 87.5,
          },
          stats: { turns: 4, calls: 9 },
        }),
      }
    );
    assert.equal(ovWithMetrics.activeCascade.metrics.ctxPct, 64);
    assert.equal(ovWithMetrics.activeCascade.metrics.ctxRatioStr, '164k / 256k');
    assert.equal(ovWithMetrics.activeCascade.metrics.turns, 4);

    // 2. End-to-End models.list, models.select & convo.send with image attachments
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;

    let modelSelectionState = {
      default: { model: 101 },
      byConversation: {},
      orchestratorByConversation: {},
    };
    const dispatched = [];
    const sentMessages = [];
    const mockStore = {
      subscribe: () => () => {},
      dispatch: (act) => {
        dispatched.push(act);
        if (act?.type === 'modelSelection/modelPicked') {
          const targetCid = act.payload?.cascadeId || act.payload?.conversationId || '';
          const entry = {
            model: act.payload.model,
            ...(act.payload.customLabel ? { customLabel: act.payload.customLabel } : {}),
          };
          if (targetCid) {
            modelSelectionState = {
              ...modelSelectionState,
              byConversation: { ...modelSelectionState.byConversation, [targetCid]: entry },
            };
          } else {
            modelSelectionState = { ...modelSelectionState, default: entry };
          }
        }
      },
      getState: () => ({
        userStatus: {
          permissionSettings: { globalPreset: 2 }, // REVIEW (no TURBO ack needed)
          cascadeModelConfigData: {
            clientModelConfigs: [
              { label: 'Gemini 4 Carbon (High)', modelId: 'gemini-4-carbon', modelOrAlias: { choice: { value: 101 } } },
              { label: 'Gemini 4 Carbon (Medium)', modelId: 'gemini-4-carbon', modelOrAlias: { choice: { value: 102 } } },
              { label: 'Claude Opus 5.5 (High)', modelId: 'claude-opus-5-5', modelOrAlias: { choice: { value: 201 } } },
              { label: 'Disabled Model (High)', modelId: 'disabled-m', disabled: true, modelOrAlias: { choice: { value: 999 } } },
            ],
          },
        },
        modelSelection: modelSelectionState,
        trajectorySummaries: {
          summaries: { [cid]: { summary: 'Footer V2 Chat', status: 1, waitingSteps: [] } },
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
    dom.window.document.getElementById('root').__reactContainer$fv2 = {
      memoizedProps: { store: mockStore, lsClient: mockLsClient },
      child: null,
      sibling: null,
    };

    tap = createRemoteTapModule({ state: { disposed: false } });
    const caps = dom.window.__agRemoteTap.getCapabilities().capabilities;
    assert.equal(caps.modelSelect, true);
    assert.equal(caps.imageAttachments, true);

    attachedTargets.clear();
    attachedTargets.set('fv2-host', {
      id: 'fv2-host',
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
        { code: `FV2_${name}`, expiresAt: Date.now() + 60_000, role, gatewayFingerprint: gw.gatewayFingerprint },
        { remoteDir }
      );
      const kp = await crypto.webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
      const publicKeyJwk = await crypto.webcrypto.subtle.exportKey('jwk', kp.publicKey);
      const pr = await (
        await fetch(`http://127.0.0.1:${gw.port}/api/pair/complete`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: `FV2_${name}`, deviceName: name, publicKeyJwk, turboAcknowledged: true }),
        })
      ).json();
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

    const cObs = await enrollAndConnect('observe', 'ObsFV2');
    const cSteer = await enrollAndConnect('steer', 'SteerFV2');

    // Pre-auth frame cap (32KB) closes oversized unauthenticated frames
    const rawUnauth = await rawWsUpgrade(gw.port);
    rawUnauth.socket.on('error', () => {});
    openSockets.push(rawUnauth.socket);
    const unauthReader = readServerFrames(rawUnauth.socket, rawUnauth.head);
    rawUnauth.socket.write(makeMaskedClientFrame(0x1, Buffer.alloc(40 * 1024, 0x41)));
    const closeFrame = await unauthReader.nextFrame();
    assert.equal(closeFrame.opcode, 0x8);

    // Observe can read models.list, disabled models excluded, blocked from models.select
    const mObs = await callRpc(cObs, 'm-1', 'models.list', { cascadeId: cid });
    assert.equal(mObs.ok, true);
    assert.equal(mObs.result.selected.value, 101);
    assert.equal(mObs.result.families.some((f) => /Disabled Model/.test(f.baseName)), false);
    const mSelObs = await callRpc(cObs, 'm-2', 'models.select', {
      cascadeId: cid, model: 102, idempotencyKey: 'k-obs-mod-1',
    });
    assert.equal(mSelObs.ok, false);
    assert.equal(mSelObs.error, 'forbidden_role_observe');

    // Steer can select model & persist into Redux modelSelection
    const mSelOk = await callRpc(cSteer, 'm-3', 'models.select', {
      cascadeId: cid, model: 102, idempotencyKey: 'k-st-mod-1',
    });
    assert.equal(mSelOk.ok, true);
    assert.equal(mSelOk.result.selected.value, 102);
    assert.equal(dispatched.some((a) => a.type === 'modelSelection/modelPicked' && a.payload?.model === 102), true);
    const mListAfter = await callRpc(cSteer, 'm-4', 'models.list', { cascadeId: cid });
    assert.equal(mListAfter.result.selected.value, 102);

    const mSelMissing = await callRpc(cSteer, 'm-5', 'models.select', {
      cascadeId: cid, model: 999999, idempotencyKey: 'k-st-mod-bad',
    });
    assert.equal(mSelMissing.ok, false);
    assert.equal(mSelMissing.error, 'model_not_found');

    // convo.send with image-only attachment (1x1 PNG)
    const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const imgSendRes = await callRpc(cSteer, 'img-1', 'convo.send', {
      cascadeId: cid,
      text: '',
      media: [{ name: 'shot.png', mimeType: 'image/png', dataBase64: pngB64 }],
      idempotencyKey: 'k-st-img-1',
    });
    assert.equal(imgSendRes.ok, true);
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].items.length, 0);
    assert.equal(sentMessages[0].media.length, 1);
    assert.equal(sentMessages[0].media[0].$typeName, 'exa.codeium_common_pb.Media');
    assert.equal(sentMessages[0].media[0].payload.case, 'inlineData');
    assert.ok(sentMessages[0].media[0].payload.value instanceof Uint8Array);
    assert.ok(sentMessages[0].media[0].payload.value.length > 0);

    // Reject disallowed MIME & oversized base64
    const badMimeRes = await callRpc(cSteer, 'img-2', 'convo.send', {
      cascadeId: cid,
      text: 'bad svg',
      media: [{ name: 'bad.svg', mimeType: 'image/svg+xml', dataBase64: pngB64 }],
      idempotencyKey: 'k-st-img-badmime',
    });
    assert.equal(badMimeRes.ok, false);
    assert.equal(badMimeRes.error, 'unsupported_media_mime');

    const bigImgRes = await callRpc(cSteer, 'img-3', 'convo.send', {
      cascadeId: cid,
      text: 'too big',
      media: [{ name: 'big.png', mimeType: 'image/png', dataBase64: 'A'.repeat(625_000) }],
      idempotencyKey: 'k-st-img-big',
    });
    assert.equal(bigImgRes.ok, false);
    assert.equal(bigImgRes.error, 'invalid_media_data');

    // 2b. convo.send encodes /compact & /plan as official SlashCommandScopeItem chunks, keeps paths as plain text, and retains cache if composer unmounts
    const slashInputBox = dom.window.document.createElement('div');
    slashInputBox.id = 'antigravity.agentSidePanelInputBox';
    const compactInfo = { $typeName: 'exa.codeium_common_pb.SlashCommandInfo', name: 'compact', type: 1 };
    const planInfo = { $typeName: 'exa.codeium_common_pb.SlashCommandInfo', name: 'plan', type: 2 };
    slashInputBox.__reactFiber$slash = {
      memoizedProps: {
        handleSubmit: () => {},
        slashCommandItems: [
          { title: 'compact', info: compactInfo },
          { title: 'plan', info: planInfo },
        ],
      },
      return: null,
    };
    dom.window.document.body.appendChild(slashInputBox);

    const slashCompactRes = await callRpc(cSteer, 'sl-1', 'convo.send', {
      cascadeId: cid,
      text: '/compact',
      idempotencyKey: 'k-sl-compact-1',
    });
    assert.equal(slashCompactRes.ok, true);
    assert.equal(slashCompactRes.result.slashCommand, 'compact');
    const compactSent = sentMessages.at(-1);
    assert.equal(compactSent.items.length, 2);
    assert.equal(compactSent.items[0].chunk.case, 'item');
    assert.equal(compactSent.items[0].chunk.value.scopeItem.case, 'slashCommand');
    assert.deepEqual(compactSent.items[0].chunk.value.scopeItem.value.info, compactInfo);
    assert.equal(compactSent.items[1].chunk.case, 'text');
    assert.equal(compactSent.items[1].chunk.value, ' ');

    // Remove input box to verify cachedSlashCommands still encodes /plan with trailing prompt
    slashInputBox.remove();
    const slashPlanRes = await callRpc(cSteer, 'sl-2', 'convo.send', {
      cascadeId: cid,
      text: '/plan 设计方案',
      idempotencyKey: 'k-sl-plan-1',
    });
    assert.equal(slashPlanRes.ok, true);
    assert.equal(slashPlanRes.result.slashCommand, 'plan');
    const planSent = sentMessages.at(-1);
    assert.equal(planSent.items[0].chunk.value.scopeItem.value.info.name, 'plan');
    assert.equal(planSent.items[1].chunk.value, ' 设计方案');

    // Unix paths like /Users/demo/app.mjs must remain plain text
    const pathSendRes = await callRpc(cSteer, 'sl-3', 'convo.send', {
      cascadeId: cid,
      text: '/Users/demo/app.mjs',
      idempotencyKey: 'k-sl-path-1',
    });
    assert.equal(pathSendRes.ok, true);
    assert.equal(pathSendRes.result.slashCommand, undefined);
    assert.deepEqual(sentMessages.at(-1).items, [{ chunk: { case: 'text', value: '/Users/demo/app.mjs' } }]);

    // 3. composer-bar.mjs pure-DOM & Media Preview Strip XSS-safe tests
    const composerBarMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'composer-bar.mjs')).href);
    const doc = dom.window.document;
    const stripEl = doc.createElement('div');
    composerBarMod.renderMediaPreviewStrip(stripEl, [
      { id: '1', name: 'ok.png', sizeBytes: 4096, previewUrl: `data:image/png;base64,${pngB64}` },
      { id: '2', name: 'evil.png', sizeBytes: 100, previewUrl: 'javascript:alert(1)' },
    ]);
    assert.equal(stripEl.querySelectorAll('.rc-media-chip').length, 1, 'unsafe previewUrl must be filtered');

    const refs = {
      modelPopover: doc.createElement('div'),
      contextPopover: doc.createElement('div'),
      composerFooter: doc.createElement('div'),
    };
    let selectedPayload = null;
    let ctxToggleCount = 0;
    let compactTriggered = 0;
    composerBarMod.renderComposerFooterBar(refs, {
      catalog: {
        selected: { baseName: 'Gemini 4 Carbon', effort: 'High', displayEffort: 'High', value: 101 },
        families: [
          {
            baseName: 'Gemini 4 Carbon',
            group: 'primary',
            isOrchestrator: false,
            variants: [
              { effort: 'High', displayEffort: 'High', label: 'Gemini 4 Carbon (High)', value: 101 },
              { effort: 'Medium', displayEffort: 'Medium', label: 'Gemini 4 Carbon (Medium)', value: 102 },
            ],
          },
        ],
      },
      modelPopoverOpen: true,
      contextPopoverOpen: false,
      metrics: { ctxPct: 78, ctxRatioStr: '200k / 256k', ctxLimit: 256000, displayTps: 88.2, useStream: true, ttft: 1.2, lastCacheRate: 90, sessionCacheRate: 88, turns: 2, calls: 4 },
      isStreaming: false,
      canWrite: true,
      online: true,
      hasSelection: true,
      mediaCount: 1,
      onSelectModelOption: (p) => { selectedPayload = p; },
      onToggleContextPopover: () => { ctxToggleCount += 1; },
      onCompact: () => { compactTriggered += 1; },
    });
    assert.equal(refs.composerFooter.textContent.includes('null'), false);
    assert.equal(refs.modelPopover.textContent.includes('null'), false);
    assert.equal(refs.composerFooter.textContent.includes('/compact'), false, '/compact must be tucked inside context popover to prevent mobile misclicks');
    assert.match(refs.composerFooter.textContent, /\+\s*1\/6/);
    assert.match(refs.composerFooter.textContent, /Gemini 4 Carbon/);
    assert.match(refs.composerFooter.textContent, /78%/);
    assert.match(refs.composerFooter.textContent, /88 tok\/s · TTFT 1\.2s/);
    assert.equal(refs.composerFooter.querySelector('.rc-ctx-ring')?.getAttribute('data-tone'), 'warn');
    assert.equal(refs.contextPopover.classList.contains('rc-hidden'), true);
    const ctxPillBtn = refs.composerFooter.querySelector('button.rc-ctx-pill');
    assert.ok(ctxPillBtn, 'context ring pill must be an interactive button');
    ctxPillBtn.click();
    assert.equal(ctxToggleCount, 1);

    // Open secondary context popover -> shows usage details & /compact button
    composerBarMod.renderComposerFooterBar(refs, {
      catalog: null,
      modelPopoverOpen: false,
      contextPopoverOpen: true,
      metrics: { ctxPct: 78, ctxRatioStr: '200k / 256k', ctxLimit: 256000, lastCacheRate: 90, sessionCacheRate: 88, turns: 2, calls: 4 },
      canWrite: true,
      online: true,
      hasSelection: true,
      onCompact: () => { compactTriggered += 1; },
    });
    assert.equal(refs.contextPopover.classList.contains('rc-hidden'), false);
    assert.match(refs.contextPopover.textContent, /200k \/ 256k/);
    assert.match(refs.contextPopover.textContent, /90\.0%/);
    const compactBtn = refs.contextPopover.querySelector('.rc-ctx-compact-btn');
    assert.ok(compactBtn, '/compact button must live inside context popover');
    compactBtn.click();
    assert.equal(compactTriggered, 1);

    // Read-only mode can still view context popover stats without /compact write button
    composerBarMod.renderComposerFooterBar(refs, {
      catalog: null,
      contextPopoverOpen: true,
      metrics: { ctxPct: 42, ctxRatioStr: '108k / 256k', ctxLimit: 256000, lastCacheRate: 85, sessionCacheRate: 80, turns: 1, calls: 2 },
      canWrite: false,
      online: true,
      hasSelection: true,
    });
    assert.equal(refs.contextPopover.classList.contains('rc-hidden'), false);
    assert.equal(refs.contextPopover.querySelector('.rc-ctx-compact-btn'), null, 'observe role must not see /compact write button');

    // Re-render model popover open to verify effort click still works
    composerBarMod.renderComposerFooterBar(refs, {
      catalog: {
        selected: { baseName: 'Gemini 4 Carbon', effort: 'High', displayEffort: 'High', value: 101 },
        families: [
          {
            baseName: 'Gemini 4 Carbon',
            group: 'primary',
            isOrchestrator: false,
            variants: [
              { effort: 'High', displayEffort: 'High', label: 'Gemini 4 Carbon (High)', value: 101 },
              { effort: 'Medium', displayEffort: 'Medium', label: 'Gemini 4 Carbon (Medium)', value: 102 },
            ],
          },
        ],
      },
      modelPopoverOpen: true,
      contextPopoverOpen: false,
      canWrite: true,
      online: true,
      hasSelection: true,
      onSelectModelOption: (p) => { selectedPayload = p; },
    });
    const medBtn = Array.from(refs.modelPopover.querySelectorAll('.rc-effort-btn')).find((b) => b.textContent === 'Medium');
    assert.ok(medBtn);
    medBtn.click();
    assert.equal(selectedPayload?.model, 102);

    // Quota micro-pill replaces streaming timer in footer and shows pool remaining % + weekly details
    composerBarMod.renderComposerFooterBar(refs, {
      catalog: { selected: { baseName: 'Gemini 4 Carbon', effort: 'High', displayEffort: 'High', value: 101 }, families: [] },
      modelPopoverOpen: false,
      quota: {
        gemini: { fiveHourRemainingPct: 92, weeklyRemainingPct: 84 },
        claude: { fiveHourRemainingPct: 68, weeklyRemainingPct: 55 },
      },
      canWrite: true,
      online: true,
      hasSelection: true,
    });
    assert.match(refs.composerFooter.textContent, /G 5h 92%/);
    assert.match(refs.composerFooter.textContent, /周 84%/);
    assert.doesNotMatch(refs.composerFooter.textContent, /生成中/);

    // Clicking .rc-model-capsule detaches target via clearNode(footer) but must NOT auto-close during document bubble
    const cardHost = doc.createElement('div');
    cardHost.appendChild(refs.modelPopover);
    cardHost.appendChild(refs.composerFooter);
    doc.body.appendChild(cardHost);

    let popOpen = false;
    const renderPopTest = () => {
      composerBarMod.renderComposerFooterBar(refs, {
        catalog: {
          selected: { baseName: 'Gemini 4 Carbon', effort: 'High', displayEffort: 'High', value: 101 },
          families: [
            {
              baseName: 'Gemini 4 Carbon',
              group: 'primary',
              isOrchestrator: false,
              variants: [{ effort: 'High', displayEffort: 'High', label: 'Gemini 4 Carbon (High)', value: 101 }],
            },
          ],
        },
        modelPopoverOpen: popOpen,
        canWrite: false, // Read-only preview must also open popover
        online: true,
        hasSelection: true,
        onToggleModelPopover: () => {
          popOpen = !popOpen;
          renderPopTest();
        },
      });
    };
    const onOutsideClick = (ev) => {
      if (!popOpen) return;
      const p = typeof ev.composedPath === 'function' ? ev.composedPath() : [];
      if (p.includes(cardHost) || cardHost.contains(ev.target)) return;
      popOpen = false;
      renderPopTest();
    };
    doc.addEventListener('click', onOutsideClick);
    try {
      renderPopTest();
      const capsuleBtn = refs.composerFooter.querySelector('.rc-model-capsule');
      assert.ok(capsuleBtn);
      assert.equal(capsuleBtn.disabled, false, 'read-only user should still inspect available models');
      capsuleBtn.click();
      assert.equal(popOpen, true, 'popover must stay open after click despite footer DOM re-render');
      assert.equal(refs.modelPopover.classList.contains('rc-hidden'), false);
      doc.body.click();
      assert.equal(popOpen, false, 'outside click must dismiss popover');
    } finally {
      doc.removeEventListener('click', onOutsideClick);
      cardHost.remove();
    }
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

test('Remote Desktop Workbench UI: CSS bundle/invariants, pane clamp, theme switch, overview dots, git scope & error collapse', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'maga-rem-workbench-'));
  const distOut = path.join(tmpRoot, 'dist');
  const { buildRemotePwa } = await import(pathToFileURL(path.join(REPO, 'studio', 'build.mjs')).href);
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', { url: 'http://127.0.0.1/' });
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true, writable: true });

  try {
    // 1. buildRemotePwa bundles @import "./styles/desktop-workbench.css" with theme & viewport layout tokens
    await buildRemotePwa({ outDir: distOut });
    const bundledCss = fs.readFileSync(path.join(distOut, 'styles.css'), 'utf8');
    assert.ok(bundledCss.includes('--rc-sidebar-w') && bundledCss.includes('.rc-pane-resizer'));
    assert.ok(bundledCss.includes(':root[data-theme=light]') && bundledCss.includes(':root[data-theme=dark]'));
    assert.match(bundledCss, /height:\s*var\(--rc-app-h,\s*100%\)/);
    assert.match(bundledCss, /color-scheme:\s*light dark/);

    // 2. Joint pane width clamp respects viewportWidth - otherPaneWidth - 480
    const uiHelpersMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'ui-helpers.mjs')).href);
    assert.equal(uiHelpersMod.getDefaultPaneWidth('sidebar', 1080), 236);
    assert.equal(uiHelpersMod.getDefaultPaneWidth('overview', 1600), 316);
    const clamped1080 = uiHelpersMod.clampPaneWidth('sidebar', 420, {
      viewportWidth: 1080,
      otherPaneWidth: 264,
      otherCollapsed: false,
    });
    assert.equal(clamped1080.max, 336);
    assert.equal(clamped1080.value, 336);
    const collapsedOther = uiHelpersMod.clampPaneWidth('sidebar', 420, {
      viewportWidth: 1080,
      otherPaneWidth: 264,
      otherCollapsed: true,
    });
    assert.equal(collapsedOther.value, 420);

    // 3. Theme switch updates data-theme & live theme-color meta
    const mobileEnhMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'mobile-enhancements.mjs')).href);
    const doc = dom.window.document;
    mobileEnhMod.applyThemePref('dark');
    assert.equal(doc.documentElement.getAttribute('data-theme'), 'dark');
    assert.equal(doc.getElementById('rc-theme-color-live')?.getAttribute('content'), '#0f0e13');
    mobileEnhMod.applyThemePref('light');
    assert.equal(doc.documentElement.getAttribute('data-theme'), 'light');
    assert.equal(doc.getElementById('rc-theme-color-live')?.getAttribute('content'), '#ffffff');
    mobileEnhMod.applyThemePref('auto');
    assert.equal(doc.documentElement.hasAttribute('data-theme'), false);

    // 4. Overview panel renders legend dots & usage col track cleanly
    const overviewMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'overview-panel.mjs')).href);
    const ovHost = doc.createElement('div');
    overviewMod.renderOverviewPanel(ovHost, {
      usageRange: '7d',
      onChangeUsageRange: () => {},
      selectedConvo: { id: 'c-ov-1', title: 'Steps Sync', status: 'RUNNING', stepCount: 657 },
      snapshot: { cascadeId: 'c-ov-1', status: 'RUNNING', steps: Array.from({ length: 200 }, (_, i) => ({ idx: i })) },
      overview: {
        todayUsage: { totalTokens: 1000, requests: 2, cacheRead: 700, uncached: 200, output: 100 },
        usageDays: [
          { date: '2026-11-26', totalTokens: 0, requests: 0, cacheRead: 0, uncached: 0, output: 0 },
          { date: '2026-11-27', totalTokens: 400, requests: 1, cacheRead: 250, uncached: 100, output: 50 },
          { date: '2026-11-28', totalTokens: 1000, requests: 2, cacheRead: 700, uncached: 200, output: 100 },
        ],
        projects: [
          { id: 'p-1', name: 'MAGA', shortPath: '~/Developer/MAGA', isGitRepo: true, worktrees: [{ branch: 'main', isMain: true }] },
        ],
        worktreeByCid: {},
      },
    });
    assert.equal(ovHost.querySelectorAll('.rc-ov-legend-dot').length, 3);
    assert.equal(ovHost.querySelectorAll('.rc-usage-col-track .rc-usage-col-bar').length, 2);
    assert.equal(ovHost.querySelectorAll('.rc-usage-col-zero').length, 1);
    assert.ok(ovHost.querySelector('.rc-usage-grid .rc-usage-max-tick'));
    assert.ok(ovHost.textContent.includes('657 步'), 'Overview active session must reflect real total stepCount');
    assert.equal(ovHost.textContent.includes('main (main)'), false, 'main branch must deduplicate main (main)');
    const dayCols = ovHost.querySelectorAll('.rc-usage-col');
    dayCols[1].dispatchEvent(new dom.window.Event('focus'));
    assert.match(ovHost.querySelector('.rc-ov-kpi')?.textContent || '', /^400 tok$/);
    ovHost.querySelector('.rc-usage-chart').dispatchEvent(new dom.window.Event('pointerleave'));
    assert.match(ovHost.querySelector('.rc-ov-kpi')?.textContent || '', /^1\.4k tok$/);

    // 5. Composer bar omits duplicate desktop 回到底部 button
    const composerSrc = fs.readFileSync(path.join(PWA_DIR, 'src', 'composer-bar.mjs'), 'utf8');
    assert.equal(composerSrc.includes('回到底部'), false);

    // 5b. UI helper el() binds onKeydown cleanly without inline on* attributes
    let kCount = 0;
    const keyNode = uiHelpersMod.el('div', {
      onKeydown: () => { kCount += 1; },
      onclick: 'alert(1)',
    });
    assert.equal(keyNode.getAttribute('onkeydown'), null);
    assert.equal(keyNode.getAttribute('onclick'), null);
    keyNode.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter' }));
    assert.equal(kCount, 1);

    // 6. Viewer drawer: unique repoName fallback, ambiguous repoName safety, cleaned worktree projectId, explicit repo switch, & gitError safety
    const viewerMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'viewer-drawer.mjs')).href);
    const scopeBaseState = {
      selectedId: 'cid-cleaned',
      selectedProjectId: '',
      viewer: viewerMod.createInitialViewerState(),
      studioOverview: {
        projects: [
          { id: 'proj-unique', name: 'UniqueRepo' },
          { id: 'proj-dup-1', name: 'SharedName' },
          { id: 'proj-dup-2', name: 'SharedName' },
        ],
        worktreeByCid: {
          'cid-cleaned': { branch: '', repoName: 'UniqueRepo', projectId: 'proj-unique' },
          'cid-ambig': { branch: '', repoName: 'SharedName', projectId: '' },
        },
      },
    };
    const cleanedScope = viewerMod.resolveGitScopeFromState(scopeBaseState, { cascadeId: 'cid-cleaned' });
    assert.equal(cleanedScope.projectId, 'proj-unique');
    assert.equal(cleanedScope.cascadeId, '');

    const ambigScope = viewerMod.resolveGitScopeFromState(
      { ...scopeBaseState, selectedId: 'cid-ambig' },
      { cascadeId: 'cid-ambig' }
    );
    assert.equal(ambigScope.projectId, '');

    const explicitSwitchScope = viewerMod.resolveGitScopeFromState(
      { ...scopeBaseState, viewer: { ...scopeBaseState.viewer, open: true, cascadeId: 'cid-cleaned' } },
      { projectId: 'proj-dup-2', cascadeId: '' }
    );
    assert.equal(explicitSwitchScope.projectId, 'proj-dup-2');
    assert.equal(explicitSwitchScope.cascadeId, '');

    const commitDrillScope = viewerMod.resolveGitScopeFromState({
      ...scopeBaseState,
      viewer: { ...scopeBaseState.viewer, open: true, projectId: 'proj-dup-2', cascadeId: '' },
    });
    assert.equal(commitDrillScope.projectId, 'proj-dup-2');
    assert.equal(commitDrillScope.cascadeId, '');

    const drawerHost = doc.createElement('div');
    viewerMod.renderViewerDrawer(drawerHost, {
      viewer: {
        ...viewerMod.createInitialViewerState(),
        open: true,
        tab: 'git',
        gitError: '该项目目录未在桌面端授权列表中',
        gitStatus: { branch: 'stale-branch', dirtyCount: 1, dirtyFiles: [{ path: 'stale.txt', status: 'M' }] },
      },
      projects: [{ id: 'proj-unique', name: 'UniqueRepo', shortPath: '~/UniqueRepo' }],
    });
    assert.ok(drawerHost.querySelector('.rc-error-banner'));
    assert.equal(drawerHost.textContent.includes('stale.txt'), false, 'gitError must not render stale gitStatus');

    const switcherHost = doc.createElement('div');
    let diffWrapToggles = 0;
    viewerMod.renderViewerDrawer(switcherHost, {
      viewer: {
        ...viewerMod.createInitialViewerState(),
        open: true,
        tab: 'git',
        projectId: 'proj-unique',
        diffTarget: { filePath: 'a.mjs', commitHash: '' },
        diffWrap: true,
        diffResult: { diff: '@@ -10,2 +10,3 @@\n-const a = 1;\n+const a = 2;\n+const b = 3;' },
        gitStatus: { branch: 'main', dirtyCount: 0, dirtyFiles: [], recentCommits: [], repoName: 'UniqueRepo', shortPath: '~/UniqueRepo' },
      },
      projects: [
        { id: 'proj-unique', name: 'UniqueRepo', shortPath: '~/UniqueRepo' },
        { id: 'proj-dup-1', name: 'SharedName', shortPath: '~/SharedName' },
      ],
      onSelectProjectGit: () => {},
      onToggleDiffWrap: () => { diffWrapToggles += 1; },
    });
    assert.equal(switcherHost.querySelectorAll('select.rc-viewer-proj-select option').length, 2);
    assert.equal(switcherHost.querySelector('.rc-viewer-repo-head > strong'), null, 'dedup repo strong when switcher select is visible');
    assert.ok(switcherHost.querySelectorAll('.rc-diff-ln').length >= 4);
    assert.equal(switcherHost.querySelector('.rc-diff-code')?.getAttribute('data-wrap'), 'true');
    switcherHost.querySelector('.rc-diff-wrap-btn')?.click();
    assert.equal(diffWrapToggles, 1);

    // 7. Timeline view: invisible failed step error bridging, concise single-line error group, live running row, Chinese labels & empty !cid shortcut card
    const timelineMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'timeline-view.mjs')).href);
    const tlHost = doc.createElement('div');
    const tlTitle = doc.createElement('h2');
    const tlSub = doc.createElement('div');
    timelineMod.renderDetailTimeline({
      state: { selectedId: null, conversations: [], snapshots: new Map(), streams: new Map() },
      refs: { timeline: tlHost, detailTitle: tlTitle, detailSub: tlSub },
    });
    assert.ok(tlHost.querySelector('.rc-empty-card'));
    assert.equal(tlHost.querySelectorAll('.rc-empty-shortcuts .rc-kbd').length, 3);

    const groupedCid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeee9';
    timelineMod.renderDetailTimeline({
      state: {
        selectedId: groupedCid,
        identity: { role: 'observe' },
        conversations: [{ id: groupedCid, title: 'Error Group Test', status: 'RUNNING' }],
        snapshots: new Map([
          [
            groupedCid,
            {
              status: 'RUNNING',
              steps: [
                { idx: 1, type: 'ERROR_MESSAGE', status: 'DONE', text: 'API error (attempt 1): Post "https://example.com": EOF' },
                { idx: 2, type: 'PLANNER_RESPONSE', status: 'ERROR', text: '', toolCalls: [] },
                { idx: 3, type: 'ERROR_MESSAGE', status: 'DONE', text: 'API error (attempt 2): stream reading error: unexpected EOF' },
                { idx: 4, type: 'GENERIC', status: 'DONE', toolCalls: [{ name: 'mcpTool', args: '{}' }] },
                { idx: 5, type: 'GENERIC', status: 'DONE', toolCalls: [{ name: 'exit_plan_mode', args: '{}' }] },
                { idx: 6, type: 'USER_INPUT', status: 'DONE', text: 'retry' },
                { idx: 7, type: 'ERROR_MESSAGE', status: 'ERROR', text: '' },
              ],
            },
          ],
        ]),
        streams: new Map(),
      },
      refs: { timeline: tlHost, detailTitle: tlTitle, detailSub: tlSub },
    });
    const errGroups = tlHost.querySelectorAll('details.rc-error-group');
    assert.equal(errGroups.length, 2);
    assert.match(errGroups[0].querySelector('.rc-error-group-sum')?.textContent || '', /×2.*unexpected EOF/);
    const emptyErrSum = errGroups[1].querySelector('.rc-error-group-sum')?.textContent || '';
    assert.equal(emptyErrSum.includes('错误 #7'), false);
    assert.match(emptyErrSum, /详情不可用（#7）/);
    assert.equal(emptyErrSum.includes('瞬时'), false);
    assert.ok(tlHost.querySelector('.rc-live-status-row'));
    const actText = tlHost.querySelector('.rc-activity-summary')?.textContent || '';
    assert.match(actText, /外部工具/);
    assert.match(actText, /规划/);

    // 8. Sidebar view: top project dropdown + sticky collapsible project groups + 5-item cap + 步 unit
    const sidebarMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'sidebar-view.mjs')).href);
    const sbRefs = {
      filterRow: doc.createElement('div'),
      groupRow: doc.createElement('div'),
      projFilterRow: doc.createElement('div'),
      sidebarList: doc.createElement('div'),
      navApprovalsBadge: doc.createElement('span'),
    };
    const manyConvos = Array.from({ length: 7 }, (_, i) => ({
      id: `bbbbbbbb-bbbb-4bbb-8bbb-00000000000${i}`,
      title: `Chat ${i}`,
      status: i === 0 ? 'RUNNING' : 'IDLE',
      stepCount: 10 + i,
      projectId: 'p-1',
    }));
    const sbState = {
      filter: 'all',
      sidebarGroupBy: 'recent',
      includeSubagents: false,
      searchQuery: '',
      selectedProjectId: '',
      selectedId: manyConvos[0].id,
      conversations: manyConvos,
      collapsedProjects: new Set(),
      expandedProjectGroups: new Set(),
      studioOverview: {
        projects: [{ id: 'p-1', name: 'MAGA', isGitRepo: true }],
        worktreeByCid: {},
      },
    };
    let toggledProjKey = '';
    sidebarMod.renderFilterChipsView({ state: sbState, refs: sbRefs });
    assert.equal(sbRefs.projFilterRow.querySelectorAll('select.rc-sidebar-proj-select option').length, 2);
    sbState.sidebarGroupBy = 'project';
    sidebarMod.renderFilterChipsView({ state: sbState, refs: sbRefs });
    assert.equal(sbRefs.projFilterRow.classList.contains('rc-hidden'), true);
    sidebarMod.renderSidebarListView({
      state: sbState,
      refs: sbRefs,
      resolvedLayoutMode: 'desktop',
      onToggleCollapseProject: (k) => { toggledProjKey = k; },
    });
    assert.equal(sbRefs.sidebarList.querySelectorAll('.rc-convo-item').length, 5);
    assert.match(sbRefs.sidebarList.querySelector('.rc-proj-more-btn')?.textContent || '', /展开其余 2 条会话/);
    assert.match(sbRefs.sidebarList.textContent, /10 步/);
    sbRefs.sidebarList.querySelector('.rc-proj-group-head')?.click();
    assert.equal(toggledProjKey, 'p-1');
  } finally {
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
    else delete globalThis.document;
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
    else delete globalThis.window;
    dom.window.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
