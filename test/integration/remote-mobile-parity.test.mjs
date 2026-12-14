/**
 * AGY Studio Remote Control — Stability, Cache Busting, Desktop Parity & Mobile Polish Integration Tests
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { waitFor } from '../helpers/wait.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const GW_DIR = path.join(REPO, 'remote', 'gateway');
const PWA_DIR = path.join(REPO, 'remote', 'pwa');

const configMod = await import(pathToFileURL(path.join(GW_DIR, 'config.mjs')).href);
const serverMod = await import(pathToFileURL(path.join(GW_DIR, 'server.mjs')).href);
const studioBridgeMod = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'remote', 'studio-bridge.mjs')).href);

function collectCssFilesRecursive(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...collectCssFilesRecursive(abs));
    else if (ent.isFile() && ent.name.endsWith('.css')) out.push(abs);
  }
  return out;
}

function readAllPwaCss() {
  return collectCssFilesRecursive(path.join(PWA_DIR, 'src'))
    .sort()
    .map((p) => fs.readFileSync(p, 'utf8'))
    .join('\n');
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

test('Remote stability & cache busting: versioned PWA assets, no-store headers, app-level ping alive, deltas.health & fresh page-load cursor', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'maga-rem-stab-'));
  const remoteDir = path.join(tmpRoot, 'remote');
  const distOut = path.join(tmpRoot, 'dist');
  const openSockets = [];
  let gw = null;

  try {
    // 1. buildRemotePwa injects shared 8-hex buildHash into index.html & sw.js
    const buildMod = await import(pathToFileURL(path.join(REPO, 'studio', 'build.mjs')).href);
    const built = await buildMod.buildRemotePwa({ outDir: distOut, allowPrebuilt: false });
    assert.equal(built.ok, true);
    assert.match(built.buildHash, /^[0-9a-f]{8}$/);
    const builtHtml = fs.readFileSync(path.join(distOut, 'index.html'), 'utf8');
    const builtSw = fs.readFileSync(path.join(distOut, 'sw.js'), 'utf8');
    assert.ok(builtHtml.includes(`/styles.css?v=${built.buildHash}`), 'index.html must version styles.css');
    assert.ok(builtHtml.includes(`/app.js?v=${built.buildHash}`), 'index.html must version app.js');
    assert.ok(builtSw.includes(`maga-remote-shell-${built.buildHash}`), 'sw.js CACHE_NAME must match buildHash');
    assert.ok(
      builtSw.includes("const PRECACHE_PATHS = ['/', '/index.html', '/app.js', '/styles.css', '/manifest.webmanifest'];"),
      'sw.js must precache offline shell CSS/JS'
    );

    const appSrc = fs.readFileSync(path.join(PWA_DIR, 'src', 'app.mjs'), 'utf8');
    const ccMatch = appSrc.match(/addEventListener\('controllerchange',[\s\S]{0,400}/);
    assert.ok(ccMatch, 'app.mjs must register controllerchange listener');
    for (const guardKey of ['state.pairingCode', 'state.pairingBusy', 'state.sendBusy', 'state.draftText', 'state.draftMedia']) {
      assert.ok(ccMatch[0].includes(guardKey), `controllerchange must guard ${guardKey}`);
    }

    // 2. Gateway sets anti-cache headers on all static assets, resets ping timeout on app-level ping, uses fresh probe on pairing, and includes health in deltas replay
    const tapListeners = new Set();
    const bridgeHealthParams = [];
    const mockUds = {
      onTap(fn) {
        tapListeners.add(fn);
        return () => tapListeners.delete(fn);
      },
      onConnect() {
        return () => {};
      },
      async request(method, params) {
        if (method === 'bridge.health') {
          bridgeHealthParams.push(params || {});
          return { ok: true, hostAttached: true, globalPreset: 2, capabilities: { reduxSummaries: true, sendMessage: true } };
        }
        if (method === 'convo.list') {
          return { source: 'cdp', globalPreset: 2, conversations: [{ id: '11111111-1111-4111-8111-111111111111', title: 'Live' }] };
        }
        return { ok: true };
      },
      close() {},
    };

    gw = await serverMod.createGatewayServer({
      remoteDir,
      pwaDistDir: distOut,
      udsClient: mockUds,
      port: 0,
      writePid: false,
      pingIntervalMs: 100,
    });

    for (const assetPath of ['/', '/app.js?v=' + built.buildHash, '/styles.css?v=' + built.buildHash, '/sw.js']) {
      const res = await fetch(`http://127.0.0.1:${gw.port}${assetPath}`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'no-store, no-cache, must-revalidate', `${assetPath} must prevent CDN/browser cache`);
      assert.equal(res.headers.get('pragma'), 'no-cache');
    }

    const kp = await crypto.webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const publicKeyJwk = await crypto.webcrypto.subtle.exportKey('jwk', kp.publicKey);
    configMod.writePairing(
      { code: 'STAB01', expiresAt: Date.now() + 60_000, role: 'steer', gatewayFingerprint: gw.gatewayFingerprint },
      { remoteDir }
    );
    const pairRes = await (
      await fetch(`http://127.0.0.1:${gw.port}/api/pair/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'STAB01', deviceName: 'StabTest', publicKeyJwk, turboAcknowledged: true }),
      })
    ).json();
    assert.equal(pairRes.ok, true);
    assert.ok(
      bridgeHealthParams.some((p) => p?.fresh === true),
      'pairing must bypass bridge capability cache with fresh: true'
    );

    const readAppMsg = async (reader, expectType) => {
      for (let i = 0; i < 16; i += 1) {
        const frm = await reader.nextFrame();
        if (frm.opcode !== 0x1) continue;
        const parsed = JSON.parse(frm.payload.toString('utf8'));
        if (expectType === 'pong') {
          if (parsed?.type === 'pong') return parsed;
          continue;
        }
        if (parsed?.type === 'ping' || parsed?.type === 'pong') continue;
        if (!expectType || parsed?.type === expectType) return parsed;
      }
      throw new Error(`expected_frame_${expectType || 'app'}`);
    };

    const ch1 = await (await fetch(`http://127.0.0.1:${gw.port}/api/auth/challenge`)).json();
    const sig1 = await signHello(kp.privateKey, { nonce: ch1.nonce, deviceId: pairRes.deviceId, lastSeq: 0, lastEpoch: '' });
    const ws1 = await rawWsUpgrade(gw.port);
    openSockets.push(ws1.socket);
    const r1 = readServerFrames(ws1.socket, ws1.head);
    ws1.socket.write(
      makeMaskedClientFrame(
        0x1,
        Buffer.from(
          JSON.stringify({
            type: 'hello',
            protocol: 'maga-remote/1',
            deviceId: pairRes.deviceId,
            nonce: ch1.nonce,
            signature: sig1,
            lastSeq: 0,
            lastEpoch: '',
          })
        )
      )
    );
    const welcomeMsg = await readAppMsg(r1, 'welcome');
    assert.equal(welcomeMsg.type, 'welcome');
    assert.equal(welcomeMsg.conversations.length, 1);

    // Respond only with application-level JSON pong/ping over 5 server ping cycles (> 3x pingIntervalMs): must NOT close!
    let closedEarly = false;
    ws1.socket.once('close', () => { closedEarly = true; });
    for (let i = 0; i < 5; i += 1) {
      await new Promise((r) => setTimeout(r, 70));
      ws1.socket.write(makeMaskedClientFrame(0x1, Buffer.from(JSON.stringify({ type: 'ping', ts: Date.now() }))));
    }
    assert.equal(closedEarly, false, 'app-level ping activity must reset server heartbeat watchdog');

    // Non-numeric ping.ts coerces to finite numeric pong.ts
    ws1.socket.write(makeMaskedClientFrame(0x1, Buffer.from(JSON.stringify({ type: 'ping', ts: 'bad-ts' }))));
    const coercedPong = await readAppMsg(r1, 'pong');
    assert.equal(typeof coercedPong.ts, 'number');
    assert.equal(Number.isFinite(coercedPong.ts), true);

    for (const fn of tapListeners) {
      fn({ kind: 'summaries', ts: Date.now(), data: { source: 'cdp', upserts: [] } });
      fn({ kind: 'summaries', ts: Date.now(), data: { source: 'cdp', upserts: [] } });
    }
    ws1.socket.destroy();

    // Replay reconnect receives deltas.health
    const ch2 = await (await fetch(`http://127.0.0.1:${gw.port}/api/auth/challenge`)).json();
    const sig2 = await signHello(kp.privateKey, { nonce: ch2.nonce, deviceId: pairRes.deviceId, lastSeq: 1, lastEpoch: gw.epoch });
    const ws2 = await rawWsUpgrade(gw.port);
    openSockets.push(ws2.socket);
    const r2 = readServerFrames(ws2.socket, ws2.head);
    ws2.socket.write(
      makeMaskedClientFrame(
        0x1,
        Buffer.from(
          JSON.stringify({
            type: 'hello',
            protocol: 'maga-remote/1',
            deviceId: pairRes.deviceId,
            nonce: ch2.nonce,
            signature: sig2,
            lastSeq: 1,
            lastEpoch: gw.epoch,
          })
        )
      )
    );
    const deltasMsg = await readAppMsg(r2, 'deltas');
    assert.equal(deltasMsg.type, 'deltas');
    assert.equal(deltasMsg.items.map((x) => x.seq).at(-1), 2);
    assert.equal(deltasMsg.health?.hostAttached, true);
    ws2.socket.destroy();

    // 3. ws-client.mjs: fresh page-load cursor, single in-flight connect() on wake burst, and connected=true before deltas.onHealth
    const sentHellos = [];
    const sentRequests = [];
    let challengeFetchCount = 0;
    let onHealthError = null;
    const origWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const origDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
    const origFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
    const origWs = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
    const origLs = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const listeners = new Map();
    const docListeners = new Map();
    let activeClient = null;
    try {
      globalThis.localStorage = {
        getItem: () => JSON.stringify({ lastSeq: 999, lastEpoch: 'stale-epoch-123' }),
        setItem: () => {},
      };
      globalThis.window = {
        location: { protocol: 'https:', host: 'remote.example.com' },
        addEventListener: (ev, fn) => listeners.set(ev, fn),
        removeEventListener: (ev) => listeners.delete(ev),
      };
      globalThis.document = {
        visibilityState: 'visible',
        addEventListener: (ev, fn) => docListeners.set(ev, fn),
        removeEventListener: (ev) => docListeners.delete(ev),
      };
      globalThis.fetch = async () => {
        challengeFetchCount += 1;
        await new Promise((r) => setTimeout(r, 25));
        return { ok: true, json: async () => ({ nonce: `nonce-fresh-${challengeFetchCount}` }) };
      };
      class MockWs {
        static OPEN = 1;
        static CONNECTING = 0;
        static CLOSING = 2;
        static CLOSED = 3;
        constructor() {
          this.readyState = 1;
          this._handlers = new Map();
          setTimeout(() => this._handlers.get('open')?.(), 0);
        }
        addEventListener(ev, fn) {
          this._handlers.set(ev, fn);
        }
        send(raw) {
          const parsed = JSON.parse(raw);
          if (parsed.type === 'hello') {
            sentHellos.push(parsed);
            setTimeout(() => {
              this._handlers.get('message')?.({
                data: JSON.stringify({
                  type: 'deltas',
                  seq: 1,
                  epoch: 'ep-mock-1',
                  health: { hostAttached: true, globalPreset: 2 },
                  items: [],
                }),
              });
            }, 0);
          } else if (parsed.type === 'req') {
            sentRequests.push(parsed);
          }
        }
        close() {
          this.readyState = 3;
        }
      }
      globalThis.WebSocket = MockWs;
      const wsClientMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'ws-client.mjs')).href);
      activeClient = wsClientMod.createRemoteWsClient(
        { deviceId: pairRes.deviceId, privateKey: kp.privateKey },
        {
          onHealth: () => {
            activeClient?.refreshList(false).catch((err) => {
              onHealthError = err;
            });
          },
        }
      );
      // Simultaneous wake events while /api/auth/challenge fetch is in flight must coalesce into 1 connect attempt
      listeners.get('focus')?.();
      listeners.get('online')?.();
      listeners.get('pageshow')?.();
      docListeners.get('visibilitychange')?.();
      await waitFor(() => sentRequests.some((r) => r.method === 'convo.list'), {
        timeout: 3000,
        label: 'deltas.onHealth convo.list RPC',
      });
      assert.equal(challengeFetchCount, 1, 'concurrent wake events must share single in-flight connect()');
      assert.equal(sentHellos.length, 1);
      assert.equal(sentHellos[0].lastSeq, 0, 'fresh page load must always send lastSeq=0 to get full welcome');
      assert.equal(sentHellos[0].lastEpoch, '', 'fresh page load must always send empty lastEpoch');
      assert.equal(onHealthError, null, 'deltas.onHealth must see connected=true without ws_not_connected');
      assert.ok(
        sentRequests.some((r) => r.method === 'convo.list'),
        'deltas.onHealth refreshList call must dispatch convo.list RPC'
      );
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
    }
  } finally {
    for (const s of openSockets) {
      try { s.destroy(); } catch {}
    }
    await gw?.close().catch(() => {});
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Remote Desktop Parity: synced studioPrefs, elemental model capsule/picker filtering & streamlined timeline', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'maga-rem-parity-'));
  const studioPrefsFile = path.join(tmpRoot, 'studio-prefs.json');
  fs.writeFileSync(
    studioPrefsFile,
    JSON.stringify({
      customizeModelList: true,
      hiddenModels: ['Gemini 4 Argon', 'GPT-OSS 120B (Medium)'],
      defaultTierByFamily: {
        'Gemini 4 Carbon': 'high',
        'Gemini 4 Neon': 'high',
        'Gemini 4 Hydrogen': 'xhigh',
      },
      showModelDots: true,
      hideDefaultEffort: true,
      showEffortBar: true,
      hideThinkingProse: true,
    }),
    'utf8'
  );

  const studioBridgeMod = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'remote', 'studio-bridge.mjs')).href);
  const composerBarMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'composer-bar.mjs')).href);
  const timelineMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'timeline-view.mjs')).href);
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');

  try {
    // 1. Daemon readRemoteStudioPrefs exposes sanitized desktop prefs
    const prefs = studioBridgeMod.readRemoteStudioPrefs({ studioPrefsFile });
    assert.equal(prefs.customizeModelList, true);
    assert.deepEqual(prefs.hiddenModels, ['Gemini 4 Argon', 'GPT-OSS 120B (Medium)']);
    assert.equal(prefs.defaultTierByFamily['Gemini 4 Hydrogen'], 'xhigh');
    assert.equal(prefs.hideDefaultEffort, true);
    assert.equal(prefs.hideThinkingProse, true);

    Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true, writable: true });
    const doc = dom.window.document;

    // 2. Desktop-parity model capsule & popover
    const refs = {
      modelPopover: doc.createElement('div'),
      composerFooter: doc.createElement('div'),
    };
    const catalog = {
      selected: {
        baseName: 'Orchestrator · Gemini 4 Neon',
        effort: 'High',
        displayEffort: 'High',
        value: 201,
        isOrchestrator: true,
        plannerValue: 10,
        plannerLabel: 'Gemini 4 Neon (High)',
      },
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
        {
          baseName: 'Gemini 4 Argon',
          group: 'primary',
          isOrchestrator: false,
          variants: [{ effort: 'High', displayEffort: 'High', label: 'Gemini 4 Argon (High)', value: 103 }],
        },
        {
          baseName: 'Gemini 4 Hydrogen',
          group: 'primary',
          isOrchestrator: false,
          variants: [
            { effort: 'High', displayEffort: 'High', label: 'Gemini 4 Hydrogen (High)', value: 104 },
            { effort: 'Extra High', displayEffort: 'Extra High', label: 'Gemini 4 Hydrogen (Extra High)', value: 105 },
          ],
        },
        {
          baseName: 'GPT-OSS 120B',
          group: 'other',
          isOrchestrator: false,
          variants: [{ effort: 'Medium', displayEffort: 'Medium', label: 'GPT-OSS 120B (Medium)', value: 106 }],
        },
        {
          baseName: 'Orchestrator · Gemini 4 Neon',
          group: 'orch',
          isOrchestrator: true,
          variants: [
            { effort: 'Low', displayEffort: 'Low', label: 'Gemini 4 Neon (Low)', value: 201, plannerValue: 9 },
            { effort: 'High', displayEffort: 'High', label: 'Gemini 4 Neon (High)', value: 201, plannerValue: 10 },
          ],
        },
      ],
    };

    let picked = null;
    let toggledHidden = false;
    composerBarMod.renderComposerFooterBar(refs, {
      catalog,
      studioPrefs: prefs,
      modelPopoverOpen: true,
      showHiddenModels: false,
      canWrite: true,
      online: true,
      hasSelection: true,
      onSelectModelOption: (p) => { picked = p; },
      onToggleShowHiddenModels: () => { toggledHidden = true; },
    });

    const capsule = refs.composerFooter.querySelector('.rc-model-capsule');
    assert.ok(capsule);
    assert.equal(capsule.getAttribute('data-is-orch'), '1');
    assert.equal(capsule.style.getPropertyValue('--rc-model-accent'), '#e14d67', 'Orchestrator Neon must resolve Neon accent');
    assert.ok(capsule.querySelector('.rc-model-orch-icon'), 'Orchestrator capsule must render prism SVG');
    assert.equal(capsule.querySelector('.rc-model-name-short')?.textContent, '路由');
    // hideDefaultEffort=true hides default High on Neon while keeping planner short name
    assert.equal(capsule.querySelector('.rc-effort-short')?.textContent, 'Neon');

    // Hidden models (Argon + GPT-OSS 120B) must be filtered out by default, with reveal toggle present
    const famButtons = Array.from(refs.modelPopover.querySelectorAll('.rc-model-fam-btn'));
    const famTexts = famButtons.map((b) => b.querySelector('.rc-model-fam-name')?.textContent);
    assert.equal(famTexts.includes('Gemini 4 Argon'), false, 'hidden Argon must be omitted');
    assert.equal(famTexts.includes('GPT-OSS 120B'), false, 'hidden GPT-OSS 120B (Medium) must match baseName');
    assert.ok(famTexts.includes('Gemini 4 Hydrogen'));
    const revealBtn = refs.modelPopover.querySelector('.rc-model-hidden-toggle');
    assert.ok(revealBtn && revealBtn.textContent.includes('(2)'));
    revealBtn.click();
    assert.equal(toggledHidden, true);

    // Clicking Hydrogen must pick defaultTierByFamily xhigh (value 105) instead of High (104)
    const hydroBtn = famButtons.find((b) => b.querySelector('.rc-model-fam-name')?.textContent === 'Gemini 4 Hydrogen');
    assert.ok(hydroBtn);
    hydroBtn.click();
    assert.equal(picked?.model, 105, 'clicking family must honor desktop defaultTierByFamily (xhigh)');

    // Regular model at default tier with hideDefaultEffort=true omits effort tag and shows colored dot
    composerBarMod.renderComposerFooterBar(refs, {
      catalog: { ...catalog, selected: { baseName: 'Gemini 4 Carbon', effort: 'High', displayEffort: 'High', value: 101 } },
      studioPrefs: prefs,
      modelPopoverOpen: false,
      canWrite: true,
      online: true,
      hasSelection: true,
    });
    const carbonCap = refs.composerFooter.querySelector('.rc-model-capsule');
    assert.equal(carbonCap.style.getPropertyValue('--rc-model-accent'), '#c78c3c');
    assert.ok(carbonCap.querySelector('.rc-model-dot'));
    assert.equal(carbonCap.querySelector('.rc-model-effort-tag'), null, 'default effort tag must hide when hideDefaultEffort=true');

    // 3. Streamlined output timeline: TOOL_CALL role, SYSTEM_MESSAGE suppression, activity grouping, hideThinkingProse & checkpoint
    const toolCallCard = timelineMod.renderStepCard({ idx: 5, type: 'TOOL_CALL', status: 'DONE', text: 'ls -la', toolCalls: [] });
    assert.equal(toolCallCard.getAttribute('data-role'), 'tool');

    const cid = '22222222-2222-4222-8222-222222222222';
    const tlRefs = {
      detailTitle: doc.createElement('div'),
      detailSub: doc.createElement('div'),
      timeline: doc.createElement('div'),
    };
    const tlState = {
      selectedId: cid,
      identity: { role: 'steer' },
      hostAttached: true,
      wsStatus: 'connected',
      conversations: [{ id: cid, title: 'Parity Chat', status: 'IDLE', waitingSteps: [] }],
      snapshots: new Map([
        [
          cid,
          {
            cascadeId: cid,
            status: 'IDLE',
            steps: [
              { idx: 1, type: 'USER_INPUT', status: 'DONE', text: '优化一下远程页面' },
              { idx: 2, type: 'PLANNER_RESPONSE', status: 'DONE', text: '', thinking: 'Hidden reasoning', toolCalls: [] },
              { idx: 3, type: 'GENERIC', status: 'DONE', toolCalls: [{ name: 'viewFile', args: '{"Path":"/a/b.mjs"}' }] },
              { idx: 4, type: 'SYSTEM_MESSAGE', status: 'DONE', text: 'Reminder: work efficiently. In this turn...' },
              { idx: 5, type: 'TOOL_CALL', status: 'DONE', text: 'npm test', toolCalls: [{ name: 'runCommand', args: '{"CommandLine":"npm test"}' }] },
              { idx: 6, type: 'CHECKPOINT', status: 'DONE', text: '' },
              { idx: 7, type: 'PLANNER_RESPONSE', status: 'DONE', text: '已经全部优化完成。', thinking: 'Final internal thought' },
            ],
            waitingSteps: [],
          },
        ],
      ]),
      streams: new Map(),
      studioOverview: { studioPrefs: prefs },
      modelCatalog: null,
      snapshotLoading: false,
      snapshotError: '',
      approvingHash: '',
    };

    timelineMod.renderDetailTimeline({ state: tlState, refs: tlRefs, onSelectConversation: () => {}, onApprove: () => {} });
    assert.equal(tlRefs.timeline.textContent.includes('Reminder: work efficiently'), false, 'internal SYSTEM_MESSAGE must be suppressed');
    assert.equal(tlRefs.timeline.textContent.includes('Final internal thought'), false, 'hideThinkingProse=true must hide thinking prose');
    const groups = tlRefs.timeline.querySelectorAll('.rc-activity-group');
    assert.equal(groups.length, 1, 'consecutive tools bridged by skipped SYSTEM_MESSAGE must collapse into 1 group');
    assert.match(groups[0].querySelector('.rc-activity-summary')?.textContent || '', /已执行 2 项操作 · 读取、命令/);
    assert.ok(tlRefs.timeline.querySelector('.rc-checkpoint-divider'), 'CHECKPOINT must render compact divider');
    assert.ok(tlRefs.timeline.textContent.includes('已经全部优化完成。'));

    // Chat bubble separation: compact user/assistant cards omit empty .rc-step-head and place timestamps in .rc-step-foot
    const compactUserWithTime = timelineMod.renderStepCard(
      { idx: 10, type: 'USER_INPUT', status: 'DONE', text: '直接部署', createdAt: '2026-11-27T03:08:52+08:00' },
      { compact: true }
    );
    assert.equal(compactUserWithTime.querySelector('.rc-step-head'), null, 'compact user bubble must not render empty top header');
    assert.ok(compactUserWithTime.querySelector('.rc-step-foot .rc-step-time'), 'compact user bubble must place timestamp in bottom footer');
    const compactBotWithTime = timelineMod.renderStepCard(
      { idx: 11, type: 'PLANNER_RESPONSE', status: 'DONE', text: '已完成。', createdAt: '2026-11-27T03:09:10+08:00' },
      { compact: true }
    );
    assert.equal(compactBotWithTime.querySelector('.rc-step-head'), null, 'compact assistant bubble must not render empty top header');
    assert.ok(compactBotWithTime.querySelector('.rc-step-foot .rc-step-time'), 'compact assistant bubble must place timestamp in bottom footer');
    const compactUserNoTime = timelineMod.renderStepCard(
      { idx: 12, type: 'USER_INPUT', status: 'DONE', text: '无时间戳' },
      { compact: true }
    );
    assert.equal(compactUserNoTime.querySelector('.rc-step-foot .rc-step-time'), null, 'compact DONE bubble without timestamp should omit timestamp');
    assert.ok(compactUserNoTime.querySelector('.rc-step-foot .rc-step-copy'), 'compact user bubble with text renders copy button in footer');

    const chatCss = readAllPwaCss();
    assert.ok(chatCss.includes('--rc-chat-bg:') && chatCss.includes('--rc-assistant-bubble:') && chatCss.includes('--rc-user-bubble:'));
    assert.ok(chatCss.includes('align-self: flex-end;') && chatCss.includes('align-self: flex-start;'));

    // With hideThinkingProse=false, thinking disclosure appears
    tlState.studioOverview = { studioPrefs: { ...prefs, hideThinkingProse: false } };
    timelineMod.renderDetailTimeline({ state: tlState, refs: tlRefs, onSelectConversation: () => {}, onApprove: () => {} });
    assert.equal(tlRefs.timeline.textContent.includes('Final internal thought'), true, 'hideThinkingProse=false must expose thinking prose');
  } finally {
    dom.window.close();
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
    else delete globalThis.document;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Remote Mobile Polish V2: stale worktree branch cleanup, Markdown tables, assistant copy, mobile tok/s pill, PWA icons, alerts & convo.create', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'maga-rem-polish2-'));
  const projDir = path.join(tmpRoot, 'repo');
  const nativeProjectsDir = path.join(tmpRoot, 'projects');
  const convWtDir = path.join(tmpRoot, 'conv-wt');
  const distOut = path.join(tmpRoot, 'dist');
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(nativeProjectsDir, { recursive: true });
  fs.mkdirSync(convWtDir, { recursive: true });

  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/' });
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true, writable: true });

  try {
    // 1. Deleted worktree clears stale branch badge while preserving repo/project metadata
    const liveCid = '33333333-3333-4333-8333-333333333331';
    const staleCid = '33333333-3333-4333-8333-333333333332';
    fs.writeFileSync(
      path.join(nativeProjectsDir, 'proj-maga.json'),
      JSON.stringify({ id: 'proj-maga', name: 'MAGA', folderUris: [pathToFileURL(projDir).href] })
    );
    fs.writeFileSync(
      path.join(convWtDir, `${liveCid}.json`),
      JSON.stringify({ worktreePath: path.join(tmpRoot, 'MAGA-wt', 'active-wt'), branch: 'feat/old-name', repoRoot: projDir, updatedAt: Date.now() })
    );
    fs.writeFileSync(
      path.join(convWtDir, `${staleCid}.json`),
      JSON.stringify({ worktreePath: path.join(tmpRoot, 'MAGA-wt', 'deleted-wt'), branch: 'feat/deleted-branch', repoRoot: projDir, updatedAt: Date.now() })
    );
    const ov = await studioBridgeMod.collectStudioOverview(
      {},
      {
        authorizedDirs: [projDir],
        nativeProjectsDir,
        convWtDir,
        listRepoWorktreesAsync: async () => ({
          ok: true,
          worktrees: [
            { realPath: projDir, branch: 'main', isMain: true },
            { realPath: path.join(tmpRoot, 'MAGA-wt', 'active-wt'), branch: 'feat/live-branch', isMain: false },
          ],
        }),
        collectUsageStatsAsync: async () => ({ ok: true, days: [] }),
      }
    );
    assert.equal(ov.worktreeByCid[liveCid].branch, 'feat/live-branch', 'active worktree must reflect live branch');
    assert.equal(ov.worktreeByCid[staleCid].branch, '', 'deleted worktree must clear stale branch badge');
    assert.equal(ov.worktreeByCid[staleCid].projectId, 'proj-maga', 'deleted worktree must keep project association');

    // 2. Markdown tables, italic/strikethrough, and one-tap assistant reply copy button
    const timelineMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'timeline-view.mjs')).href);
    const mdEl = timelineMod.renderSafeMarkdown(
      '结果如下：*斜体* 与 ~~废弃~~\n\n| 指标 | 状态 | 耗时 |\n| :--- | :---: | ---: |\n| 构建 | **通过** | `1.2s` |\n| 测试 | 208/208 | 14.5s |'
    );
    assert.ok(mdEl.querySelector('em')?.textContent === '斜体');
    assert.ok(mdEl.querySelector('del.rc-md-del')?.textContent === '废弃');
    const tbl = mdEl.querySelector('.rc-md-table-wrap table.rc-md-table');
    assert.ok(tbl, 'Markdown table must render inside scrollable wrapper');
    assert.equal(tbl.querySelectorAll('thead th').length, 3);
    assert.equal(tbl.querySelectorAll('tbody tr').length, 2);
    assert.equal(tbl.querySelectorAll('thead th')[1].getAttribute('data-align'), 'center');
    assert.equal(tbl.querySelectorAll('thead th')[2].getAttribute('data-align'), 'right');

    const botBubble = timelineMod.renderStepCard(
      { idx: 9, type: 'PLANNER_RESPONSE', status: 'DONE', text: '整条回复内容', createdAt: '2026-11-27T09:00:00+08:00' },
      { compact: true }
    );
    assert.ok(botBubble.querySelector('.rc-step-foot button.rc-step-copy'), 'compact assistant bubble must include one-tap copy button');

    // 3. Mobile tok/s-only metrics pill + TTFT inside context popover
    const composerBarMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'composer-bar.mjs')).href);
    const doc = dom.window.document;
    const refs = {
      modelPopover: doc.createElement('div'),
      contextPopover: doc.createElement('div'),
      composerFooter: doc.createElement('div'),
    };
    composerBarMod.renderComposerFooterBar(refs, {
      catalog: null,
      contextPopoverOpen: true,
      metrics: { ctxPct: 33, ctxRatioStr: '85k / 256k', ctxLimit: 256000, displayTps: 144.4, useStream: true, ttft: 4.0, lastCacheRate: 92, sessionCacheRate: 89, turns: 3, calls: 6 },
      canWrite: true,
      online: true,
      hasSelection: true,
    });
    assert.equal(refs.composerFooter.querySelector('.rc-metrics-tps')?.textContent, '144 tok/s');
    assert.equal(refs.composerFooter.querySelector('.rc-metrics-ttft')?.textContent, ' · TTFT 4.0s');
    assert.match(refs.contextPopover.textContent, /首字延迟 \(TTFT\)/);
    assert.match(refs.contextPopover.textContent, /4\.0s/);
    const cssSrc = readAllPwaCss();
    assert.ok(cssSrc.includes('.rc-app[data-layout-mode="mobile"] .rc-metrics-ttft'));

    // 4. Mobile enhancements: TURBO collapsible bar, New Chat modal, Alert Manager
    const mobileEnhMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'mobile-enhancements.mjs')).href);
    const turboLabel = doc.createElement('label');
    const turboCb = doc.createElement('input');
    const turboSpan = doc.createElement('span');
    mobileEnhMod.syncTurboConfirmBar(turboLabel, turboCb, turboSpan, {
      writable: true,
      needTurboConfirm: true,
      confirmed: true,
      busy: false,
    });
    assert.equal(turboLabel.getAttribute('data-confirmed'), 'true');
    assert.match(turboSpan.textContent, /已确认/);

    const modalHost = doc.createElement('div');
    doc.body.appendChild(modalHost);
    let newChatSubmitted = 0;
    let promptDraft = '排查登录问题';
    mobileEnhMod.renderNewChatModal(modalHost, {
      open: true,
      projects: [{ id: 'proj-maga', name: 'MAGA' }],
      selectedProjectId: 'proj-maga',
      promptText: promptDraft,
      needTurboConfirm: true,
      turboConfirmed: true,
      online: true,
      onPromptChange: (val) => { promptDraft = val; },
      onSubmit: () => { newChatSubmitted += 1; },
    });
    assert.equal(modalHost.classList.contains('rc-hidden'), false);
    const firstTextarea = modalHost.querySelector('.rc-modal-textarea');
    const firstSelect = modalHost.querySelector('.rc-select');
    assert.ok(firstTextarea && firstSelect);
    firstTextarea.focus();
    assert.equal(doc.activeElement, firstTextarea);
    // Repeated background re-renders (e.g. 1s stream tick / WS delta calling syncComposerControls)
    // must patch in-place without recreating textarea or stealing focus/dismissing mobile keyboard
    mobileEnhMod.renderNewChatModal(modalHost, {
      open: true,
      projects: [{ id: 'proj-maga', name: 'MAGA' }],
      selectedProjectId: 'proj-maga',
      promptText: promptDraft,
      needTurboConfirm: true,
      turboConfirmed: true,
      online: true,
      onPromptChange: (val) => { promptDraft = val; },
      onSubmit: () => { newChatSubmitted += 1; },
    });
    assert.equal(modalHost.querySelector('.rc-modal-textarea'), firstTextarea, 'textarea node must stay mounted across re-renders');
    assert.equal(modalHost.querySelector('.rc-select'), firstSelect, 'select node must stay mounted across re-renders');
    assert.equal(doc.activeElement, firstTextarea, 'textarea focus must survive background re-renders');
    const submitBtn = modalHost.querySelector('.rc-new-chat-submit');
    assert.ok(submitBtn && submitBtn.disabled === false);
    submitBtn.click();
    assert.equal(newChatSubmitted, 1);
    mobileEnhMod.renderNewChatModal(modalHost, { open: false });
    assert.equal(modalHost.classList.contains('rc-hidden'), true);
    assert.equal(modalHost.childNodes.length, 0);

    const alerts = mobileEnhMod.createAlertManager({ baseTitle: 'AGY Test' });
    // First call seeds baseline
    const seedRes = alerts.observeConversations([{ id: liveCid, title: 'Build Task', status: 'RUNNING', waitingSteps: [] }]);
    assert.equal(seedRes.completed.length, 0);
    // Transition RUNNING -> IDLE emits completion
    const doneRes = alerts.observeConversations([{ id: liveCid, title: 'Build Task', status: 'IDLE', waitingSteps: [] }]);
    assert.equal(doneRes.completed.length, 1);
    // New waiting step emits approval alert
    const waitRes = alerts.observeConversations([{ id: liveCid, title: 'Build Task', status: 'WAITING_FOR_USER', waitingSteps: [{ stepIndex: 1 }] }]);
    assert.equal(waitRes.approvals.length, 1);

    // 5. PWA build copies real PNG icons & manifest points to /icon-192.png & /icon-512.png
    const buildMod = await import(pathToFileURL(path.join(REPO, 'studio', 'build.mjs')).href);
    const built = await buildMod.buildRemotePwa({ outDir: distOut, allowPrebuilt: false });
    assert.equal(built.ok, true);
    for (const icon of ['icon-192.png', 'icon-512.png', 'apple-touch-icon.png']) {
      assert.ok(fs.existsSync(path.join(distOut, icon)), `${icon} must exist in built dist`);
      assert.ok(built.files[icon] > 500, `${icon} must be non-empty PNG`);
    }
    const manifestJson = JSON.parse(fs.readFileSync(path.join(distOut, 'manifest.webmanifest'), 'utf8'));
    assert.deepEqual(
      manifestJson.icons.map((i) => i.src),
      ['/icon-192.png', '/icon-512.png']
    );

    // 6. Real boot smoke test: evaluate compiled dist/app.js in JSDOM to catch any boot-time ReferenceError / blank screen
    const bootHtml = fs.readFileSync(path.join(distOut, 'index.html'), 'utf8');
    const bootJs = fs.readFileSync(path.join(distOut, 'app.js'), 'utf8');
    const bootDom = new JSDOM(bootHtml, { url: 'http://127.0.0.1/', runScripts: 'outside-only' });
    const bootErrors = [];
    bootDom.window.addEventListener('error', (ev) => bootErrors.push(String(ev.error || ev.message)));
    bootDom.window.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, hostAttached: false, globalPreset: 2 }),
    });
    try {
      bootDom.window.eval(bootJs);
      await new Promise((r) => setTimeout(r, 30));
      assert.deepEqual(bootErrors, [], 'compiled dist/app.js must boot cleanly with zero uncaught errors');
      assert.ok(
        (bootDom.window.document.getElementById('app')?.children?.length || 0) > 0,
        'compiled dist/app.js must mount UI into #app (no blank page)'
      );
    } finally {
      bootDom.window.close();
    }

    // 7. Android back-gesture History API controller: detail -> popstate returns to list; open popover closes first without leaving detail
    const navState = {
      mobileView: 'list',
      selectedId: liveCid,
      modelPopoverOpen: false,
      contextPopoverOpen: false,
      moreMenuOpen: false,
      newChatOpen: false,
      newChatBusy: false,
    };
    let navListCount = 0;
    let overlayCloseCount = 0;
    const histCtrl = mobileEnhMod.createMobileHistoryController({
      state: navState,
      getLayoutMode: () => 'mobile',
      onNavigateToList: () => {
        navState.mobileView = 'list';
        navListCount += 1;
      },
      onNavigateToDetail: () => {
        navState.mobileView = 'detail';
      },
      onCloseOverlays: () => {
        navState.modelPopoverOpen = false;
        overlayCloseCount += 1;
      },
      onCloseModal: () => {
        navState.newChatOpen = false;
      },
    });
    histCtrl.bind();
    navState.mobileView = 'detail';
    histCtrl.enterDetail(liveCid);
    assert.equal(dom.window.history.state?.rcView, 'detail');
    assert.equal(dom.window.history.state?.cid, liveCid);
    // Back gesture while popover is open closes popover and keeps detail active
    navState.modelPopoverOpen = true;
    histCtrl.handlePopState({ state: { rcView: 'list' } });
    assert.equal(overlayCloseCount, 1);
    assert.equal(navState.modelPopoverOpen, false);
    assert.equal(navState.mobileView, 'detail');
    // Second back gesture returns to conversation list instead of exiting PWA
    histCtrl.handlePopState({ state: { rcView: 'list' } });
    assert.equal(navListCount, 1);
    assert.equal(navState.mobileView, 'list');

    // 8. Standalone PWA viewport height sync & edge-to-edge gesture bar theme alignment
    assert.equal(cssSrc.includes('height: 100dvh'), false, 'styles.css must avoid 100dvh which clips bottom dock in Android standalone WebAPK');
    assert.ok(cssSrc.includes('height: var(--rc-app-h, 100%)'), 'styles.css must bind .rc-app height to --rc-app-h');
    assert.ok(cssSrc.includes('color-scheme: light dark'), 'styles.css must declare color-scheme: light dark for Android edge-to-edge gesture bar');
    assert.ok(bootHtml.includes('interactive-widget=resizes-content'), 'index.html must enable interactive-widget=resizes-content');
    assert.ok(bootHtml.includes('name="color-scheme" content="dark light"'), 'index.html must declare color-scheme meta');
    assert.equal(manifestJson.background_color, '#0c0c0e', 'manifest background_color should match dark OLED default');
    assert.equal(manifestJson.theme_color, '#0c0c0e', 'manifest theme_color should match dark OLED default');
    const unbindVp = mobileEnhMod.bindViewportHeightSync();
    assert.match(doc.documentElement.style.getPropertyValue('--rc-app-h'), /^\d+px$/);
    const liveThemeMeta = doc.getElementById('rc-theme-color-live');
    assert.ok(liveThemeMeta && /^#(ffffff|0f0e13)$/i.test(liveThemeMeta.getAttribute('content') || ''), 'bindViewportHeightSync must sync live theme-color meta');
    unbindVp();

    // 9. Footer quota pill adapts to Claude model & Opus Gate banner includes both Review + Dismiss buttons
    const composerMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'composer-bar.mjs')).href);
    const studioPanelMod2 = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'studio-panel.mjs')).href);
    const quotaFooter = doc.createElement('div');
    const quotaPop = doc.createElement('div');
    const quotaCtxPop = doc.createElement('div');
    composerMod.renderComposerFooterBar(
      { composerFooter: quotaFooter, modelPopover: quotaPop, contextPopover: quotaCtxPop },
      {
        catalog: { families: [], selected: { baseName: 'Claude Opus 5.5', effort: 'High', displayEffort: 'High', value: 201 } },
        contextPopoverOpen: true,
        quota: {
          claude: { fiveHourRemainingPct: 22, weeklyRemainingPct: 48 },
          gemini: { fiveHourRemainingPct: 96, weeklyRemainingPct: 90 },
        },
        canWrite: true,
        online: true,
        hasSelection: true,
      }
    );
    assert.match(quotaFooter.textContent, /C 5h 22%/);
    assert.equal(quotaFooter.querySelector('.rc-quota-pill')?.getAttribute('data-tone'), 'warn');
    assert.match(quotaCtxPop.textContent, /Claude 剩余限额/);
    assert.match(quotaCtxPop.textContent, /Gemini 剩余限额/);

    const opusHost = doc.createElement('div');
    let reviewTriggered = null;
    let dismissTriggered = null;
    studioPanelMod2.renderOpusGateBanner(opusHost, {
      opusGate: { proposal: { id: 'p-risk-1', kind: 'risk', recommendedTier: 'high', summary: 'Pre-merge high-risk changes' } },
      canWrite: true, online: true, reviewerModel: 'carbon',
      onReview: (p, m) => { reviewTriggered = { id: p.id, model: m }; }, onDismiss: (p) => { dismissTriggered = p.id; },
    });
    const revBtn = opusHost.querySelector('.rc-opus-review-btn'), disBtn = opusHost.querySelector('.rc-opus-dismiss-btn');
    assert.ok(revBtn && disBtn, 'Opus Gate banner must expose both Review and Dismiss buttons');
    assert.match(revBtn.textContent, /发起 Opus High 审查/);
    revBtn.click(); disBtn.click();
    assert.deepEqual(reviewTriggered, { id: 'p-risk-1', model: 'opus' });
    assert.equal(dismissTriggered, 'p-risk-1');
    studioPanelMod2.renderOpusGateBanner(opusHost, {
      opusGate: { proposal: { id: 'p-risk-2', kind: 'risk', recommendedTier: 'high', summary: 'Codex check' } },
      canWrite: true, online: true, reviewerModel: 'codex', onReview: (p, m) => { reviewTriggered = { id: p.id, model: m }; }, onDismiss: () => {},
    });
    assert.match(opusHost.querySelector('.rc-opus-review-btn').textContent, /发起 Codex 审查/);
    opusHost.querySelector('.rc-opus-review-btn').click();
    assert.deepEqual(reviewTriggered, { id: 'p-risk-2', model: 'codex' });

    // 10. Interactive askQuestion waiting card: renders single/multi options, recommended badge, write-in & submits structured answers
    const diskFallbackMod = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'remote', 'disk-fallback.mjs')).href);
    const askQuestions = [
      {
        question: '选择实现路线？',
        isMultiSelect: false,
        options: [
          { id: '1', text: '(Recommended) 轻量 Kotlin APK' },
          { id: '2', text: '全原生 Compose' },
        ],
      },
      {
        question: '附加能力？',
        isMultiSelect: true,
        options: [
          { id: '1', text: '原生通知' },
          { id: '2', text: '分享传图' },
        ],
      },
    ];
    const normalizedAsk = diskFallbackMod.normalizeWaitingStepsWithSha(liveCid, [
      {
        stepIndex: 9,
        toolName: 'ask_question',
        action: 'askQuestion',
        commandLine: '',
        trajectoryId: 'traj-ask-1',
        interactionCase: 'askQuestion',
        questions: askQuestions,
      },
    ]);
    assert.equal(normalizedAsk.length, 1);
    assert.match(normalizedAsk[0].waitingStepHash, /^[0-9a-f]{16}$/);
    assert.equal(normalizedAsk[0].questions.length, 2);

    let capturedAskDecision = null;
    let capturedAskExtra = null;
    const askCards = timelineMod.renderWaitingCards(normalizedAsk, {
      canWrite: true,
      hostAttached: true,
      onApprove: (w, dec, extra) => {
        capturedAskDecision = dec;
        capturedAskExtra = extra;
      },
    });
    assert.equal(askCards.length, 1);
    const askCard = askCards[0];
    assert.ok(askCard.classList.contains('rc-ask-card'));
    assert.match(askCard.textContent, /推荐/);
    const askSubmit = askCard.querySelector('.rc-ask-submit');
    assert.equal(askSubmit.disabled, true, 'submit starts disabled before any selection');
    const qBlocks = askCard.querySelectorAll('.rc-ask-q');
    assert.equal(qBlocks.length, 2);
    qBlocks[0].querySelector('[data-option-id="1"]').click();
    qBlocks[1].querySelector('[data-option-id="1"]').click();
    qBlocks[1].querySelector('[data-option-id="2"]').click();
    assert.equal(askSubmit.disabled, false);
    askSubmit.click();
    assert.equal(capturedAskDecision, 'answer_question');
    assert.deepEqual(capturedAskExtra, {
      answers: [
        { selectedOptionIds: ['1'], writeInResponse: '', skipped: false },
        { selectedOptionIds: ['1', '2'], writeInResponse: '', skipped: false },
      ],
    });

    // 11. Native Android shell bridge: insets, back gesture, shared images, focus conversation & native alerts
    const nativeBridgeMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'native-bridge.mjs')).href);
    const nativeNotifs = [];
    const nativeVibs = [];
    let nativeSettingsOpened = 0;
    let nativeWebReadyCalls = 0;
    let nativeResumed = 0;
    let nativeNetworkEvents = [];
    dom.window.__agyNative = {
      isNative: () => true,
      notify: (title, body, tag, category, cascadeId) => nativeNotifs.push({ title, body, tag, category, cascadeId }),
      vibrate: (patternJson) => nativeVibs.push(patternJson),
      requestNotificationPermission: () => {},
      openNativeSettings: () => { nativeSettingsOpened += 1; },
      onWebReady: () => { nativeWebReadyCalls += 1; },
    };
    const bridgeState = {
      mobileView: 'detail',
      modelPopoverOpen: true,
      contextPopoverOpen: false,
      moreMenuOpen: false,
      newChatOpen: false,
      newChatBusy: false,
      draftMedia: [],
      draftIdempotencyKey: '',
      actionError: '',
    };
    let bridgeFocusedCid = '';
    let bridgeListNavs = 0;
    const unbindNative = nativeBridgeMod.bindNativeAndroidBridge({
      state: bridgeState,
      canSteer: () => true,
      createIdempotencyKey: () => 'key-share-1',
      uuidRe: /^[0-9a-f-]{36}$/i,
      selectConversation: (id) => { bridgeFocusedCid = id; },
      syncComposerControls: () => {},
      setActionNotice: () => {},
      onCloseOverlays: () => { bridgeState.modelPopoverOpen = false; },
      onCloseModal: () => { bridgeState.newChatOpen = false; },
      onNavigateToList: () => { bridgeState.mobileView = 'list'; bridgeListNavs += 1; },
      onNativeResume: () => { nativeResumed += 1; },
      onNativeNetworkChange: (info) => nativeNetworkEvents.push(info),
    });
    assert.equal(nativeWebReadyCalls, 1, 'bindNativeAndroidBridge signals onWebReady to Android host');
    assert.equal(dom.window.__agyNativeResume(), true);
    assert.equal(nativeResumed, 1);
    assert.equal(dom.window.__agyNativeNetworkChange({ online: true, transport: 'cellular+vpn' }), true);
    assert.deepEqual(nativeNetworkEvents[0], { online: true, transport: 'cellular+vpn' });
    dom.window.__agyApplyNativeInsets({ top: 34, bottom: 24, left: 0, right: 0 });
    assert.equal(doc.documentElement.style.getPropertyValue('--rc-inset-top'), '34px');
    assert.equal(doc.documentElement.style.getPropertyValue('--rc-inset-bottom'), '24px');
    assert.equal(dom.window.__agyNativeBack(), true, 'first back closes open popover');
    assert.equal(bridgeState.modelPopoverOpen, false);
    assert.equal(dom.window.__agyNativeBack(), true, 'second back returns to list');
    assert.equal(bridgeListNavs, 1);
    assert.equal(dom.window.__agyNativeBack(), false, 'third back on list delegates exit to Android');
    assert.equal(dom.window.__agyFocusConversation(liveCid), true);
    assert.equal(bridgeFocusedCid, liveCid);
    const receivedCount = dom.window.__agyReceiveSharedMedia([
      { name: 'shot.jpg', dataUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==' },
    ]);
    assert.equal(receivedCount, 1);
    assert.equal(bridgeState.draftMedia.length, 1);
    assert.equal(bridgeState.draftMedia[0].previewUrl, 'data:image/jpeg;base64,/9j/4AAQSkZJRg==');
    assert.equal(bridgeState.draftMedia[0].dataBase64, '/9j/4AAQSkZJRg==');
    const nativeAlerts = mobileEnhMod.createAlertManager({ baseTitle: 'AGY Native' });
    nativeAlerts.observeConversations([{ id: liveCid, title: 'Build APK', status: 'RUNNING', waitingSteps: [] }]);
    nativeAlerts.observeConversations([{ id: liveCid, title: 'Build APK', status: 'WAITING_FOR_USER', waitingSteps: [{ stepIndex: 1 }] }]);
    assert.equal(nativeNotifs.length, 1);
    assert.equal(nativeNotifs[0].category, 'approval');
    assert.equal(nativeNotifs[0].cascadeId, liveCid);
    assert.ok(nativeVibs.length >= 1);
    nativeBridgeMod.openNativeSettingsDialog();
    assert.equal(nativeSettingsOpened, 1);
    unbindNative();
    delete dom.window.__agyNative;

    // 12. Stability & Daily UX: bare URL auto-linkify, draft persistence, slash bar, connection notice & CF auth_expired
    const mdNode = timelineMod.renderSafeMarkdown(
      '下载链接：https://drive.google.com/file/d/1OOctBJrkguxO_nEepLNG/view?usp=drivesdk，详见 (https://example.com/a_(b))，代码 `https://code.ignored.test` 不转链接。'
    );
    const links = Array.from(mdNode.querySelectorAll('a.rc-md-link'));
    assert.equal(links.length, 2, 'auto-linkifies bare URLs while skipping inline code');
    assert.equal(links[0].getAttribute('href'), 'https://drive.google.com/file/d/1OOctBJrkguxO_nEepLNG/view?usp=drivesdk');
    assert.equal(links[1].getAttribute('href'), 'https://example.com/a_(b)');
    assert.equal(links[0].getAttribute('target'), '_blank');

    mobileEnhMod.saveConversationDraft(liveCid, '继续排查重连问题');
    assert.equal(mobileEnhMod.loadConversationDraft(liveCid), '继续排查重连问题');
    mobileEnhMod.saveConversationDraft(liveCid, '');
    assert.equal(mobileEnhMod.loadConversationDraft(liveCid), '');

    const slashHost = doc.createElement('div');
    let pickedSlash = '';
    mobileEnhMod.renderSlashCommandBar(slashHost, {
      draftText: '/co',
      writable: true,
      online: true,
      onPick: (cmd) => { pickedSlash = cmd; },
    });
    assert.equal(slashHost.classList.contains('rc-hidden'), false);
    const slashBtn = slashHost.querySelector('.rc-slash-chip');
    assert.ok(slashBtn);
    slashBtn.click();
    assert.equal(pickedSlash, '/compact');

    const noticeHost = doc.createElement('div');
    let reloginTriggered = 0;
    let reconnectTriggered = 0;
    mobileEnhMod.renderConnectionNoticeBar(noticeHost, {
      state: { wsStatus: 'auth_expired', wsDetail: 'CF expired', hostAttached: false },
      onRelogin: () => { reloginTriggered += 1; },
      onReconnect: () => { reconnectTriggered += 1; },
    });
    assert.equal(noticeHost.classList.contains('rc-hidden'), false);
    assert.equal(noticeHost.getAttribute('data-tone'), 'danger');
    noticeHost.querySelector('button').click();
    assert.equal(reloginTriggered, 1);

    mobileEnhMod.renderConnectionNoticeBar(noticeHost, {
      state: { wsStatus: 'offline', wsDetail: '网络断开', hostAttached: false },
      onReconnect: () => { reconnectTriggered += 1; },
    });
    assert.equal(noticeHost.getAttribute('data-tone'), 'warn');
    noticeHost.querySelector('button').click();
    assert.equal(reconnectTriggered, 1);

    // WS client detects Cloudflare Access redirect (opaqueredirect) -> auth_expired
    const wsClientMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'ws-client.mjs')).href);
    const origFetch = globalThis.fetch;
    const statuses = [];
    let clientUnderTest = null;
    try {
      globalThis.fetch = async () => ({
        ok: false,
        status: 0,
        type: 'opaqueredirect',
        redirected: true,
        url: 'https://team.cloudflareaccess.com/cdn-cgi/access/login',
        headers: { get: () => 'text/html' },
        json: async () => null,
      });
      clientUnderTest = wsClientMod.createRemoteWsClient(
        { deviceId: 'dev-cf-test', privateKey: {} },
        { onStatus: (st, det) => statuses.push({ st, det }) }
      );
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(statuses.some((s) => s.st === 'auth_expired'), 'opaqueredirect triggers auth_expired status');
      clientUnderTest.handleNetworkChange({ online: false, transport: 'none' });
      assert.ok(statuses.some((s) => s.st === 'offline'), 'handleNetworkChange(online=false) emits offline');
    } finally {
      clientUnderTest?.dispose();
      globalThis.fetch = origFetch;
    }

    // createOpusGateActions.triggerReview sends prompt string as 2nd positional arg to sendMessage
    const studioPanelMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'studio-panel.mjs')).href);
    const opusSendCalls = [];
    const opusDismissCalls = [];
    const opusState = {
      selectedId: liveCid,
      globalPreset: 2,
      turboWriteConfirmed: false,
      opusDismissBusy: false,
      actionError: '',
      actionNotice: '',
    };
    const opusActions = mobileEnhMod.createOpusGateActions({
      state: opusState,
      getWsClient: () => ({ sendMessage: async (cid, text, opts) => opusSendCalls.push({ cid, text, opts }), dismissOpusProposal: async (cid, id, opts) => opusDismissCalls.push({ cid, id, opts }) }),
      canSteer: () => true, requiresTurboAck: () => false, createIdempotencyKey: () => 'opus-rev-key-1',
      buildPrompt: studioPanelMod.buildOpusReviewPrompt, setActionNotice: (msg) => { opusState.actionNotice = msg; },
      syncComposerControls: () => {}, refreshStudioOverview: () => {}, refreshAllData: () => {},
    });
    await opusActions.triggerReview({ id: 'prop-merge-1', kind: 'stop', reason: 'Pre-merge review', ts: 12345 }, 'codex');
    assert.equal(opusSendCalls.length, 1);
    assert.equal(opusSendCalls[0].cid, liveCid);
    assert.match(opusSendCalls[0].text, /codex_review/);
    await opusActions.triggerReview({ id: 'prop-merge-2', kind: 'stop', reason: 'Carbon check', ts: 12346 }, 'carbon');
    assert.match(opusSendCalls[1].text, /review-carbon/);
    assert.match(opusSendCalls[1].text, /gemini-4-carbon-high/);
    assert.equal(opusSendCalls[0].opts.idempotencyKey, 'opus-rev-key-1');
    assert.equal(opusDismissCalls.length, 2);
  } finally {
    dom.window.close();
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
    else delete globalThis.document;
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
    else delete globalThis.window;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
