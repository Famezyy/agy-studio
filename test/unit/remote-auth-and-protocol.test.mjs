/**
 * Hermetic tests for Remote device crypto, gateway audit logging, Cloudflare Access / Tunnel
 * auth & reconnect resilience, and Android NativeWsWatcher wire-protocol alignment:
 * - `crypto-store.mjs`: P-256 challenge signing, UA device naming, and IndexedDB persistence
 * - `audit.mjs`: field stripping, URL masking, denial rate-limiting, and log rotation
 * - Service Worker (`remote/pwa/sw.js`): reauth bypass, manual redirect handling, offline fallback,
 *   and `/api/*` + `/ws` network-only invariant
 * - `triggerGuardedAuthReload` & `navigateToReauth`, `ws-client.mjs` 5xx proxy handling, and
 *   `app.mjs` / Android Kotlin wire & reliability contracts (`maga-remote/1`)
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { REPO, readSrc } from '../helpers/repo.mjs';
import { makeTempDir } from '../helpers/tmp.mjs';
import {
  clearDeviceIdentity,
  defaultDeviceName,
  encodeBase64Url,
  generateDeviceKeyPair,
  loadDeviceIdentity,
  saveDeviceIdentity,
  signChallengePayload,
} from '../../remote/pwa/src/crypto-store.mjs';
import { triggerGuardedAuthReload } from '../../remote/pwa/src/mobile-enhancements.mjs';
import { createRemoteWsClient, isCloudflareAuthRedirectResponse } from '../../remote/pwa/src/ws-client.mjs';
import { createAuditLogger } from '../../remote/gateway/audit.mjs';

const PWA_DIR = path.join(REPO, 'remote', 'pwa');
const SW_PATH = path.join(PWA_DIR, 'sw.js');
const WATCHER_KT_PATH = 'remote/android/app/src/main/java/com/agystudio/remote/NativeWsWatcher.kt';
const WS_SERVER_PATH = 'remote/gateway/ws-server.mjs';

function extractBraceBlock(source, markerPattern) {
  const match = markerPattern.exec(source);
  assert.ok(match, `Expected block marker ${markerPattern} in source`);
  const openIdx = source.indexOf('{', match.index);
  assert.notEqual(openIdx, -1, `Expected opening brace after ${markerPattern}`);
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = openIdx; i < source.length; i += 1) {
    const ch = source[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === "'" && source[i + 1] && (source[i + 2] === "'" || (source[i + 1] === '\\' && source[i + 3] === "'"))) {
      i += source[i + 1] === '\\' ? 3 : 2;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(openIdx, i + 1);
      }
    }
  }
  assert.fail(`Unclosed brace block for ${markerPattern}`);
}

function installMemoryIndexedDb() {
  const stores = new Map();
  const prevIndexedDb = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  const fakeIndexedDb = {
    open(name) {
      const req = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
      queueMicrotask(() => {
        const existed = stores.has(name);
        if (!existed) stores.set(name, new Map());
        const map = stores.get(name);
        const db = {
          objectStoreNames: { contains: (s) => existed && s === 'identities' },
          createObjectStore: () => ({}),
          transaction: () => ({
            objectStore: () => ({
              get(k) {
                const r = { result: undefined, error: null, onsuccess: null, onerror: null };
                queueMicrotask(() => {
                  r.result = map.get(k);
                  r.onsuccess?.();
                });
                return r;
              },
              put(rec) {
                const r = { result: undefined, error: null, onsuccess: null, onerror: null };
                queueMicrotask(() => {
                  map.set(rec.id, rec);
                  r.onsuccess?.();
                });
                return r;
              },
              delete(k) {
                const r = { result: undefined, error: null, onsuccess: null, onerror: null };
                queueMicrotask(() => {
                  map.delete(k);
                  r.onsuccess?.();
                });
                return r;
              },
            }),
          }),
          close() {},
        };
        req.result = db;
        if (!existed) req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, writable: true, value: fakeIndexedDb });
  return () => {
    if (prevIndexedDb) Object.defineProperty(globalThis, 'indexedDB', prevIndexedDb);
    else delete globalThis.indexedDB;
  };
}

function createSwHarness({ origin = 'https://remote.example.test', initialCache = {}, fetchImpl }) {
  const swSource = fs.readFileSync(SW_PATH, 'utf8');
  const listeners = new Map();
  const cacheStores = new Map();
  const putCalls = [];
  const matchCalls = [];
  const fetchCalls = [];

  const getStore = (name) => {
    if (!cacheStores.has(name)) cacheStores.set(name, new Map());
    return cacheStores.get(name);
  };

  // Seed default shell cache store when initialCache entries are provided
  const defaultStore = new Map(Object.entries(initialCache));
  const cacheNameMatch = swSource.match(/const CACHE_NAME = ['"]([^'"]+)['"]/);
  const cacheName = cacheNameMatch ? cacheNameMatch[1] : 'maga-remote-shell-v26';
  cacheStores.set(cacheName, defaultStore);

  const cachesMock = {
    async open(name) {
      const store = getStore(name);
      return {
        async put(key, value) {
          putCalls.push({ cache: name, key, value });
          store.set(key, value);
        },
        async match(key) {
          matchCalls.push({ cache: name, key });
          return store.get(key) || null;
        },
      };
    },
    async keys() {
      return Array.from(cacheStores.keys());
    },
    async delete(name) {
      return cacheStores.delete(name);
    },
  };

  const selfMock = {
    location: { origin },
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
  };

  const wrappedFetch = async (input, init) => {
    fetchCalls.push({ input, init });
    return fetchImpl(input, init);
  };

  const context = vm.createContext({
    self: selfMock,
    caches: cachesMock,
    fetch: wrappedFetch,
    URL,
    Request,
    Response,
    AbortSignal,
    Set,
    Promise,
  });
  vm.runInContext(swSource, context, { filename: 'sw.js' });

  const dispatchFetch = async (request) => {
    const handler = listeners.get('fetch');
    assert.equal(typeof handler, 'function', 'sw.js must register a fetch listener');
    let respondedPromise = null;
    let respondWithCalled = false;
    const event = {
      request,
      respondWith(p) {
        respondWithCalled = true;
        respondedPromise = Promise.resolve(p);
      },
    };
    handler(event);
    const response = respondWithCalled ? await respondedPromise : undefined;
    return { respondWithCalled, response };
  };

  return { dispatchFetch, putCalls, matchCalls, fetchCalls, getStore, cacheName };
}

test('crypto-store encodes base64url, detects UA device names, signs & verifies P-256 hello challenges, and persists via IndexedDB', async () => {
  assert.equal(encodeBase64Url(new Uint8Array([0xfb, 0xff, 0x3e])), '-_8-');
  assert.equal(encodeBase64Url(new Uint8Array([1, 2, 3, 4]).buffer), 'AQIDBA');

  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const setUa = (ua) =>
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: ua } });
  try {
    setUa('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)');
    assert.equal(defaultDeviceName(), 'iPhone Safari');
    setUa('Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)');
    assert.equal(defaultDeviceName(), 'iPad Safari');
    setUa('Mozilla/5.0 (Linux; Android 15; Pixel 9)');
    assert.equal(defaultDeviceName(), 'Android Mobile');
    setUa('Mozilla/5.0 (Windows NT 10.0; Win64; x64)');
    assert.equal(defaultDeviceName(), 'Windows Browser');
    setUa('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5)');
    assert.equal(defaultDeviceName(), 'Mac Browser');
    setUa('CustomClient/1.0');
    assert.equal(defaultDeviceName(), 'MAGA Remote Device');
  } finally {
    if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav);
    else delete globalThis.navigator;
  }

  const pairA = await generateDeviceKeyPair();
  const pairB = await generateDeviceKeyPair();
  assert.equal(pairA.publicKeyJwk.kty, 'EC');
  assert.equal(pairA.publicKeyJwk.crv, 'P-256');
  assert.equal(pairA.publicKeyJwk.d, undefined);

  await assert.rejects(() => signChallengePayload({ privateKey: null, nonce: 'n', deviceId: 'd' }), /缺少签名/);

  const sig = await signChallengePayload({
    privateKey: pairA.privateKey,
    nonce: 'nonce-abc',
    deviceId: 'dev-1',
    lastSeq: 42,
    lastEpoch: 'ep-7',
  });
  const sigBytes = Buffer.from(sig.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  const expectedMsg = Buffer.from('maga-remote/1:hello:nonce-abc:dev-1:42:ep-7', 'utf8');
  const pubA = crypto.createPublicKey({ key: pairA.publicKeyJwk, format: 'jwk' });
  const pubB = crypto.createPublicKey({ key: pairB.publicKeyJwk, format: 'jwk' });

  assert.equal(crypto.verify('sha256', expectedMsg, { key: pubA, dsaEncoding: 'ieee-p1363' }, sigBytes), true);
  assert.equal(crypto.verify('sha256', expectedMsg, { key: pubB, dsaEncoding: 'ieee-p1363' }, sigBytes), false);
  assert.equal(
    crypto.verify('sha256', Buffer.from('maga-remote/1:hello:tampered:dev-1:42:ep-7'), { key: pubA, dsaEncoding: 'ieee-p1363' }, sigBytes),
    false
  );

  const restoreIdb = installMemoryIndexedDb();
  try {
    assert.equal(await loadDeviceIdentity(), null);
    await saveDeviceIdentity({
      deviceId: 'dev-1',
      deviceName: 'Test Browser',
      role: 'steer',
      gatewayFingerprint: 'fp-1',
      privateKey: 'opaque-key-handle',
      publicKeyJwk: pairA.publicKeyJwk,
    });
    const loaded = await loadDeviceIdentity();
    assert.equal(loaded.deviceId, 'dev-1');
    assert.equal(loaded.role, 'steer');
    await clearDeviceIdentity();
    assert.equal(await loadDeviceIdentity(), null);
  } finally {
    restoreIdb();
  }
});

test('gateway audit logger strips sensitive fields, masks URL query strings, rate-limits denials, and rotates logs', (t) => {
  const dir = makeTempDir('agy-audit-unit-', t);
  let clock = 100_000;
  const logger = createAuditLogger({
    remoteDir: dir,
    now: () => clock,
    maxBytes: 380,
    rateWindowMs: 1000,
    rateLimit: 2,
  });

  const first = logger.append('pair_failed', {
    clientKey: 'ip-1',
    code: 'secret-code',
    jwt: 'secret-jwt',
    token: 'secret-tok',
    privateKeyJwk: { d: 'secret' },
    url: '/api/pair?token=leaky-param',
    reason: 'bad_code',
  });
  assert.equal(first.url, '/api/pair');
  assert.equal(first.code, undefined);
  assert.equal(first.jwt, undefined);
  assert.equal(first.token, undefined);
  assert.equal(first.privateKeyJwk, undefined);

  assert.ok(logger.append('pair_failed', { clientKey: 'ip-1', reason: 'retry_2' }));
  assert.equal(logger.append('pair_failed', { clientKey: 'ip-1', reason: 'suppressed_3' }), null);
  assert.equal(logger.append('pair_failed', { clientKey: 'ip-1', reason: 'suppressed_4' }), null);

  clock += 1500;
  const afterWindow = logger.append('pair_failed', { clientKey: 'ip-1', reason: 'next_window' });
  assert.equal(afterWindow.suppressedPrev, 2);

  for (let i = 0; i < 6; i += 1) {
    logger.append('device_connected', { deviceId: `dev-${i}`, padding: 'x'.repeat(80) });
  }
  assert.equal(fs.existsSync(logger.rotatedFile), true, 'exceeding maxBytes rotates audit log to .1');
  const tail = logger.readTail(2);
  assert.equal(tail.length, 2);
  assert.equal(tail[1].deviceId, 'dev-5');
});

test('sw.js: reauth bypasses SW, manual redirects skip cache/fallback, genuine offline falls back, and /api + /ws stay unintercepted', async () => {
  const cachedIndex = { ok: true, status: 200, body: 'cached-index-shell', clone() { return this; } };

  // 1. Explicit /?reauth=123 navigation must NOT call respondWith
  {
    const h = createSwHarness({
      initialCache: { '/index.html': cachedIndex, '/': cachedIndex },
      fetchImpl: async () => {
        throw new Error('fetch_must_not_run_for_reauth');
      },
    });
    const res = await h.dispatchFetch({
      method: 'GET',
      mode: 'navigate',
      url: 'https://remote.example.test/?reauth=123',
    });
    assert.equal(res.respondWithCalled, false);
    assert.equal(h.fetchCalls.length, 0);
  }

  // 2. /api/* and /ws must never be intercepted
  {
    const h = createSwHarness({
      initialCache: { '/index.html': cachedIndex },
      fetchImpl: async () => {
        throw new Error('fetch_must_not_run_for_api_or_ws');
      },
    });
    for (const p of ['/api/auth/challenge', '/api/health', '/ws']) {
      const res = await h.dispatchFetch({
        method: 'GET',
        mode: 'cors',
        url: `https://remote.example.test${p}`,
      });
      assert.equal(res.respondWithCalled, false, `${p} must bypass respondWith`);
    }
    assert.equal(h.fetchCalls.length, 0);
  }

  // 3. Regular navigate uses redirect: 'manual' & credentials: 'include' and returns opaqueredirect without caching or offline fallback
  {
    const opaqueRes = {
      type: 'opaqueredirect',
      ok: false,
      status: 0,
      clone() {
        throw new Error('must_not_clone_opaqueredirect');
      },
    };
    const h = createSwHarness({
      initialCache: { '/index.html': cachedIndex, '/': cachedIndex },
      fetchImpl: async () => opaqueRes,
    });
    const res = await h.dispatchFetch({
      method: 'GET',
      mode: 'navigate',
      url: 'https://remote.example.test/',
    });
    assert.equal(res.respondWithCalled, true);
    assert.equal(res.response, opaqueRes);
    assert.equal(h.fetchCalls.length, 1);
    assert.ok(h.fetchCalls[0].input instanceof Request);
    assert.equal(h.fetchCalls[0].input.redirect, 'manual');
    assert.equal(h.fetchCalls[0].input.credentials, 'include');
    assert.ok(h.fetchCalls[0].init?.signal, 'navigation fetch must include timeout AbortSignal');
    assert.equal(h.putCalls.length, 0, 'opaqueredirect must never be cached');
    assert.equal(h.matchCalls.length, 0, 'opaqueredirect must never fall back to cached /index.html');
  }

  // 4. Regular navigate receiving 302 returns 302 directly without caching or offline fallback
  {
    const redirectRes = {
      type: 'basic',
      ok: false,
      status: 302,
      clone() {
        throw new Error('must_not_clone_302');
      },
    };
    const h = createSwHarness({
      initialCache: { '/index.html': cachedIndex, '/': cachedIndex },
      fetchImpl: async () => redirectRes,
    });
    const res = await h.dispatchFetch({
      method: 'GET',
      mode: 'navigate',
      url: 'https://remote.example.test/?view=mobile',
    });
    assert.equal(res.respondWithCalled, true);
    assert.equal(res.response, redirectRes);
    assert.equal(h.putCalls.length, 0);
    assert.equal(h.matchCalls.length, 0);
  }

  // 5. Genuine network failure on navigate falls back to cached /index.html (or /)
  {
    const h = createSwHarness({
      initialCache: { '/index.html': cachedIndex },
      fetchImpl: async () => {
        throw new TypeError('NetworkError when attempting to fetch resource');
      },
    });
    const res = await h.dispatchFetch({
      method: 'GET',
      mode: 'navigate',
      url: 'https://remote.example.test/',
    });
    assert.equal(res.respondWithCalled, true);
    assert.equal(res.response, cachedIndex);
    assert.equal(h.putCalls.length, 0);
    assert.ok(h.matchCalls.some((m) => m.key === '/index.html'));
  }

  // 6. Successful shell asset (200 ok) caches under normalized cachePath; 502 error does not cache
  {
    const cloned = { ok: true, status: 200, body: 'app-js-v2' };
    const okAssetRes = { ok: true, status: 200, clone: () => cloned };
    const badGatewayRes = { ok: false, status: 502, clone: () => ({ ok: false }) };
    let nextRes = okAssetRes;
    const h = createSwHarness({
      initialCache: {},
      fetchImpl: async () => nextRes,
    });

    const r1 = await h.dispatchFetch({
      method: 'GET',
      mode: 'no-cors',
      url: 'https://remote.example.test/app.js?v=abcd1234',
    });
    assert.equal(r1.response, okAssetRes);
    assert.equal(h.putCalls.length, 1);
    assert.equal(h.putCalls[0].key, '/app.js');

    nextRes = badGatewayRes;
    const r2 = await h.dispatchFetch({
      method: 'GET',
      mode: 'no-cors',
      url: 'https://remote.example.test/styles.css?v=abcd1234',
    });
    assert.equal(r2.response, badGatewayRes);
    assert.equal(h.putCalls.length, 1, '502 must not be written to cache');
  }

  // 7. Transient 502 Bad Gateway on navigate falls back to cached shell when warm,
  //    or serves friendly Liquid Glass auto-retry recovery page when cache is empty
  {
    const badGatewayRes = { ok: false, status: 502, body: '<h1>502 Bad Gateway</h1>Lucky/web', clone() { return this; } };
    const hCached = createSwHarness({
      initialCache: { '/index.html': cachedIndex, '/': cachedIndex },
      fetchImpl: async () => badGatewayRes,
    });
    const resCached = await hCached.dispatchFetch({
      method: 'GET',
      mode: 'navigate',
      url: 'https://remote.example.test/',
    });
    assert.equal(resCached.respondWithCalled, true);
    assert.equal(resCached.response, cachedIndex, '502 with warm cache must serve cached app shell');

    const hCold = createSwHarness({
      initialCache: {},
      fetchImpl: async () => badGatewayRes,
    });
    const resCold = await hCold.dispatchFetch({
      method: 'GET',
      mode: 'navigate',
      url: 'https://remote.example.test/',
    });
    assert.equal(resCold.respondWithCalled, true);
    assert.equal(resCold.response.status, 503);
    const html = await resCold.response.text();
    assert.match(html, /服务正在部署或重启中/);
    assert.match(html, /HTTP 502/);
    assert.match(html, /\/api\/health/);
    assert.match(html, /立即重试/);
  }
});

test('triggerGuardedAuthReload: navigates to /?reauth=<ts>, respects 60s cooldown, skips unsent draft, and falls back if assign throws', () => {
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevDateNow = Date.now;

  try {
    const makeMockWindow = ({ assignImpl, reloadImpl } = {}) => {
      const storage = new Map();
      return {
        sessionStorage: {
          getItem: (k) => (storage.has(k) ? storage.get(k) : null),
          setItem: (k, v) => storage.set(k, String(v)),
        },
        location: {
          ...(assignImpl === null ? {} : { assign: assignImpl }),
          ...(reloadImpl === null ? {} : { reload: reloadImpl }),
        },
      };
    };

    // 1. Skips when hasUnsentDraft === true
    let assignTargets = [];
    let reloadCount = 0;
    let fakeNow = 1_700_000_000_000;
    Date.now = () => fakeNow;
    Object.defineProperty(globalThis, 'window', {
      value: makeMockWindow({
        assignImpl: (u) => assignTargets.push(u),
        reloadImpl: () => { reloadCount += 1; },
      }),
      configurable: true,
      writable: true,
    });

    assert.equal(triggerGuardedAuthReload({ hasUnsentDraft: true }), false);
    assert.equal(assignTargets.length, 0);
    assert.equal(reloadCount, 0);

    // 2. Navigates to /?reauth=<ts> when no unsent draft and respects 60s cooldown
    assert.equal(triggerGuardedAuthReload({ hasUnsentDraft: false }), true);
    assert.deepEqual(assignTargets, [`/?reauth=${fakeNow}`]);
    assert.equal(reloadCount, 0);

    fakeNow += 15_000; // within 60s cooldown
    assert.equal(triggerGuardedAuthReload({ hasUnsentDraft: false }), false);
    assert.equal(assignTargets.length, 1);

    fakeNow += 50_000; // past 60s cooldown (65s total)
    assert.equal(triggerGuardedAuthReload({ hasUnsentDraft: false }), true);
    assert.deepEqual(assignTargets, ['/?reauth=1700000000000', `/?reauth=${fakeNow}`]);

    // 3. Falls back gracefully to reload() when location.assign throws
    let fallbackReloads = 0;
    Object.defineProperty(globalThis, 'window', {
      value: makeMockWindow({
        assignImpl: () => {
          throw new Error('Not implemented: navigation');
        },
        reloadImpl: () => {
          fallbackReloads += 1;
        },
      }),
      configurable: true,
      writable: true,
    });
    assert.equal(triggerGuardedAuthReload({ hasUnsentDraft: false }), true);
    assert.equal(fallbackReloads, 1);

    // 4. Returns false cleanly without throwing when both assign and reload throw
    Object.defineProperty(globalThis, 'window', {
      value: makeMockWindow({
        assignImpl: () => {
          throw new Error('assign_blocked');
        },
        reloadImpl: () => {
          throw new Error('reload_blocked');
        },
      }),
      configurable: true,
      writable: true,
    });
    assert.equal(triggerGuardedAuthReload({ hasUnsentDraft: false }), false);

    // 5. Missing assign falls back to reload()
    let missingAssignReloads = 0;
    Object.defineProperty(globalThis, 'window', {
      value: makeMockWindow({
        assignImpl: null,
        reloadImpl: () => {
          missingAssignReloads += 1;
        },
      }),
      configurable: true,
      writable: true,
    });
    assert.equal(triggerGuardedAuthReload({ hasUnsentDraft: false }), true);
    assert.equal(missingAssignReloads, 1);
  } finally {
    Date.now = prevDateNow;
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
    else delete globalThis.window;
  }
});

test('app.mjs and Android auth/tunnel resilience source contracts stay aligned', () => {
  const appSrc = fs.readFileSync(path.join(PWA_DIR, 'src', 'app.mjs'), 'utf8');
  assert.match(appSrc, /onRelogin:\s*\(\)\s*=>\s*navigateToReauth\(\)/);
  assert.match(appSrc, /searchParams\.has\('reauth'\)/);
  assert.match(appSrc, /searchParams\.delete\('reauth'\)/);
  assert.match(appSrc, /window\.history\.replaceState/);

  const watcherKt = readSrc(WATCHER_KT_PATH);
  assert.match(watcherKt, /sealed class ChallengeResult/);
  assert.match(watcherKt, /fun notifyNetworkAvailable\(\)/);
  assert.match(watcherKt, /registerDefaultNetworkCallback/);
  assert.match(watcherKt, /"agy_auth_expired"/);
  assert.match(watcherKt, /authHaltReason/);

  const mainKt = readSrc('remote/android/app/src/main/java/com/agystudio/remote/MainActivity.kt');
  assert.match(mainKt, /override fun onReceivedHttpError\(/);
  assert.match(mainKt, /NativeWsWatcher\.notifyNetworkAvailable\(\)/);
});

test('ws-client: reverse-proxy 502/503/504 text/html error pages stay in reconnecting state and never trigger auth_expired reauth navigation', async () => {
  const mkHeaders = (ct) => ({ get: (k) => (String(k).toLowerCase() === 'content-type' ? ct : '') });

  // 1. 5xx & 429 HTML pages (e.g. Lucky/web 502 Bad Gateway) must NEVER be misclassified as auth redirects
  for (const status of [500, 502, 503, 504, 520, 429]) {
    assert.equal(
      isCloudflareAuthRedirectResponse({ status, headers: mkHeaders('text/html; charset=utf-8') }),
      false,
      `HTTP ${status} text/html must not be treated as Cloudflare auth redirect`
    );
  }
  // 2. Genuine Cloudflare Access redirects & 200/401/403 HTML login pages are still detected
  assert.equal(isCloudflareAuthRedirectResponse({ type: 'opaqueredirect', status: 0 }), true);
  assert.equal(isCloudflareAuthRedirectResponse({ status: 302, headers: mkHeaders('text/html') }), true);
  assert.equal(isCloudflareAuthRedirectResponse({ status: 200, headers: mkHeaders('text/html; charset=utf-8') }), true);
  assert.equal(isCloudflareAuthRedirectResponse({ status: 403, headers: mkHeaders('text/html') }), true);
  assert.equal(isCloudflareAuthRedirectResponse({ status: 200, headers: mkHeaders('application/json') }), false);

  // 3. Live ws-client connect() against Lucky/web 502 HTML emits reconnecting (never auth_expired)
  const prevFetch = globalThis.fetch;
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const statuses = [];
  let client = null;
  try {
    Object.defineProperty(globalThis, 'navigator', {
      value: { onLine: true },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'window', {
      value: {
        location: { protocol: 'https:', host: 'agy.example.test' },
        addEventListener: () => {},
        removeEventListener: () => {},
      },
      configurable: true,
      writable: true,
    });
    globalThis.fetch = async () => ({
      ok: false,
      status: 502,
      type: 'basic',
      url: 'https://agy.example.test/api/auth/challenge',
      headers: mkHeaders('text/html; charset=utf-8'),
      json: async () => {
        throw new SyntaxError('Unexpected token <');
      },
    });
    client = createRemoteWsClient(
      { deviceId: 'dev-1', privateKey: {} },
      {
        onStatus: (st, detail) => statuses.push({ st, detail }),
      }
    );
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(
      statuses.some((s) => s.st === 'reconnecting' && /502/.test(s.detail)),
      `expected reconnecting status mentioning 502, got ${JSON.stringify(statuses)}`
    );
    assert.equal(
      statuses.some((s) => s.st === 'auth_expired'),
      false,
      '502 HTML from reverse proxy must never emit auth_expired'
    );
  } finally {
    client?.dispose?.();
    globalThis.fetch = prevFetch;
    if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav);
    else delete globalThis.navigator;
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
    else delete globalThis.window;
  }
});

test('Android NativeWsWatcher "deltas" replay envelope matches ws-server.mjs items key', () => {
  const wsServer = readSrc(WS_SERVER_PATH);
  const watcherKt = readSrc(WATCHER_KT_PATH);

  // Gateway emits { type: 'deltas', epoch, seq: seq0, items, ... }
  assert.match(
    wsServer,
    /sendJson\(\{\s*type:\s*['"]deltas['"][^}]*\bitems\b/,
    'ws-server.mjs must emit replay batches under the `items` key'
  );

  // Android must never read the drifted `optJSONArray("deltas")` key
  assert.doesNotMatch(
    watcherKt,
    /optJSONArray\(\s*"deltas"\s*\)/,
    'NativeWsWatcher.kt must not read stale optJSONArray("deltas")'
  );

  const deltasBlock = extractBraceBlock(watcherKt, /"deltas"\s*->\s*\{/);
  assert.match(deltasBlock, /msg\.optJSONArray\(\s*"items"\s*\)/, '"deltas" branch must read msg.optJSONArray("items")');
  assert.match(deltasBlock, /handleSingleDelta\(\s*ctx\s*,\s*d\s*\)/, '"deltas" branch must delegate each item to handleSingleDelta');
  assert.match(deltasBlock, /\blastSeq\b/, '"deltas" branch must advance lastSeq');
  assert.match(deltasBlock, /optBoolean\(\s*"overflow"\s*,\s*false\s*\)/, '"deltas" branch must respect overflow flag');
  assert.match(deltasBlock, /optBoolean\(\s*"resyncRequired"\s*,\s*false\s*\)/, '"deltas" branch must respect resyncRequired flag');
});

test('Android NativeWsWatcher "deltas" replay branch returns true on handled batch and drops dead fallbacks', () => {
  const watcherKt = readSrc(WATCHER_KT_PATH);
  const deltasBlock = extractBraceBlock(watcherKt, /"deltas"\s*->\s*\{/);

  // Trailing return statement of the handled replay path must return true (session established)
  assert.match(
    deltasBlock,
    /return\s+true\s*\}$/,
    '"deltas" replay handler must return true after consuming items instead of unconditionally returning false'
  );

  const singleDeltaBlock = extractBraceBlock(watcherKt, /private\s+fun\s+handleSingleDelta\([^)]*\)\s*\{/);
  assert.match(singleDeltaBlock, /frame\.optString\(\s*"kind"\s*,\s*""\s*\)/);
  assert.match(singleDeltaBlock, /frame\.optJSONObject\(\s*"data"\s*\)/);
  assert.doesNotMatch(singleDeltaBlock, /optJSONObject\(\s*"payload"\s*\)/, 'dead payload wrapper fallback should be removed');
  assert.doesNotMatch(singleDeltaBlock, /optJSONObject\(\s*"summaries"\s*\)/, 'dead data.summaries map fallback should be removed');
});

test('Android NativeWsWatcher sends tracked lastSeq/lastEpoch for incremental replay and preserves ping cadence', () => {
  const wsServer = readSrc(WS_SERVER_PATH);
  const watcherKt = readSrc(WATCHER_KT_PATH);

  // Handshake binds tracked helloSeq/helloEpoch into both signedText and hello JSON
  assert.match(
    watcherKt,
    /val\s+helloSeq\s*=\s*if\s*\(\s*lastEpoch\.isNotEmpty\(\)\s*&&\s*lastSeq\s*>\s*0L\s*\)\s*lastSeq\s*else\s*0L/,
    'connectAndReadSession must compute helloSeq from tracked lastSeq/lastEpoch'
  );
  assert.match(
    watcherKt,
    /val\s+helloEpoch\s*=\s*if\s*\(\s*helloSeq\s*>\s*0L\s*\)\s*lastEpoch\s*else\s*""/,
    'connectAndReadSession must compute helloEpoch from tracked lastEpoch'
  );
  assert.match(
    watcherKt,
    /val\s+signedText\s*=\s*"maga-remote\/1:hello:\$nonce:\$deviceId:\$helloSeq:\$helloEpoch"/,
    'signedText must sign tracked helloSeq/helloEpoch'
  );
  const helloBlock = extractBraceBlock(watcherKt, /val\s+hello\s*=\s*JSONObject\(\)\.apply\s*\{/);
  assert.match(helloBlock, /put\(\s*"protocol"\s*,\s*"maga-remote\/1"\s*\)/);
  assert.match(helloBlock, /put\(\s*"lastSeq"\s*,\s*helloSeq\s*\)/);
  assert.match(helloBlock, /put\(\s*"lastEpoch"\s*,\s*helloEpoch\s*\)/);
  assert.match(helloBlock, /put\(\s*"watcher"\s*,\s*true\s*\)/);

  // Overflow / replayOverflow / epoch mismatch must reset lastSeq=0L and lastEpoch="" (and resync on welcome overflow)
  const welcomeBlock = extractBraceBlock(watcherKt, /"welcome"\s*->\s*\{/);
  assert.match(welcomeBlock, /if\s*\(\s*overflowed\s*\)\s*\{[\s\S]*lastEpoch\s*=\s*""[\s\S]*lastSeq\s*=\s*0L[\s\S]*closeActiveSocket\(\)[\s\S]*return\s+false/);
  const deltasBlock = extractBraceBlock(watcherKt, /"deltas"\s*->\s*\{/);
  assert.match(deltasBlock, /optBoolean\(\s*"replayOverflow"\s*,\s*false\s*\)/);
  assert.match(deltasBlock, /epoch\s*!=\s*lastEpoch/);
  assert.match(deltasBlock, /lastSeq\s*=\s*0L[\s\S]*?lastEpoch\s*=\s*""/);

  // Verify server ping cadence (20s base, 60s = 3x tick for watcherOnly) matches Kotlin opcode 0x9 comment
  assert.match(wsServer, /DEFAULT_PING_INTERVAL_MS\s*=\s*20_000/);
  assert.match(wsServer, /watcherPingTicks\s*%\s*3\s*!==\s*0/);
  assert.match(watcherKt, /0x9\s*->\s*sendFrame\(output,\s*0xA,\s*payload\).*20s normal \/ 60s watcher/);
});

test('Android Kotlin reliability invariants: Throwable finally reset, WAIT exclusion, KeepAlive lock, 302 reauth & API<29 dedupe', () => {
  const watcherKt = readSrc(WATCHER_KT_PATH);
  const keepAliveKt = readSrc('remote/android/app/src/main/java/com/agystudio/remote/KeepAliveService.kt');
  const mainKt = readSrc('remote/android/app/src/main/java/com/agystudio/remote/MainActivity.kt');

  // 1. NativeWsWatcher.runLoop catches Throwable and resets runningFlag in finally
  const runLoopBlock = extractBraceBlock(watcherKt, /private\s+fun\s+runLoop\(\)\s*\{/);
  assert.match(runLoopBlock, /catch\s*\([^)]*:\s*Throwable\)/, 'runLoop must catch Throwable');
  assert.match(runLoopBlock, /finally\s*\{[\s\S]*runningFlag\.set\(false\)/, 'runLoop finally must clear runningFlag');

  // 2. NativeWsWatcher.isRunningStatus excludes "WAIT"
  const runningBlock = extractBraceBlock(watcherKt, /private\s+fun\s+isRunningStatus\([^)]*\):\s*Boolean\s*\{/);
  assert.doesNotMatch(runningBlock, /"WAIT"/, 'isRunningStatus must exclude WAIT so approvals do not inflate running count');
  assert.match(runningBlock, /"RUN"/);

  // 3. KeepAliveService synchronizes @Volatile lastRenderedKey (including start() catch failure)
  assert.match(keepAliveKt, /@Volatile\s+private\s+var\s+lastRenderedKey:\s*String/);
  assert.match(keepAliveKt, /private\s+val\s+renderLock\s*=\s*Any\(\)/);
  assert.match(keepAliveKt, /synchronized\(renderLock\)[\s\S]*lastRenderedKey/);
  const kaStartBlock = extractBraceBlock(keepAliveKt, /fun\s+start\([^)]*\):\s*Boolean\s*\{/);
  assert.match(kaStartBlock, /synchronized\(renderLock\)\s*\{\s*isRunning\s*=\s*false\s+lastRenderedKey\s*=\s*""\s*\}/);

  // 4. MainActivity onDownloadFile handles 302 Cloudflare Access expiry & API<29 filename dedupe
  const dlBlock = extractBraceBlock(mainKt, /override\s+fun\s+onDownloadFile\([^)]*\):\s*Boolean\s*\{/);
  const downloads = readSrc('remote/android/app/src/main/java/com/agystudio/remote/AppDownloads.kt');
  assert.match(dlBlock, /AppDownloads\.enqueue/);
  assert.match(downloads, /main\.post.*onAuthExpired/);
  assert.match(downloads, /\b302\b/, 'onDownloadFile must detect HTTP 302 redirects');
  assert.match(dlBlock, /\?reauth=/, 'onDownloadFile must trigger reauth navigation on Cloudflare Access expiry');
  assert.match(downloads, /val target = MainActivity\.resolveUniqueDownloadFile\(/, 'API < 29 download branch must deduplicate filenames');
  const dedupeBlock = extractBraceBlock(mainKt, /fun\s+resolveUniqueDownloadFile\([^)]*\):\s*File\s*\{/);
  assert.match(dedupeBlock, /"\$base \(\$idx\)\$ext"/, 'dedupe must format file (1).ext');

  // 5. MainActivity Back gesture differentiates SPA root vs non-SPA pages
  const backBlock = extractBraceBlock(mainKt, /private\s+fun\s+bindBackGesture\(\)\s*\{/);
  assert.match(backBlock, /window\.__agyNativeBack/);
  assert.match(backBlock, /"2"\s*->\s*handleExitConfirmation\(\)/);
});

test('Remote refs retain the host and fail closed at RPC, disk and receipt boundaries', async () => {
  const protocol = await import('../../remote/shared/protocol.mjs');
  const { READ_PASSTHROUGH_SPECS, validateAndBuildWriteSpec } = await import('../../remote/gateway/ws-rpc-specs.mjs');
  const { createConversationHandlers } = await import('../../core/daemon/remote/conversation-handlers.mjs');
  const { getRemoteResumeState, getRemoteConversationReceipt } = await import('../../core/daemon/remote/studio-bridge.mjs');
  const { readConversationSnapshotFromDisk } = await import('../../core/daemon/remote/disk-fallback.mjs');
  const uuid = '11111111-1111-4111-8111-111111111111', cascadeId = 'rc~Desk:2~' + uuid;
  assert.deepEqual(protocol.parseRemoteConversationRef(' RC~Desk:2~' + uuid + ' '), {
    ref: cascadeId, hostId: 'Desk:2', remoteUuid: uuid,
  });
  for (const host of ['', 'a..b', '../bad', 'a\nb', 'x'.repeat(65)]) {
    assert.equal(protocol.isRemoteConversationRef('rc~' + host + '~' + uuid), false);
  }
  assert.equal(protocol.isLocalConversationId(uuid), true);
  assert.equal(protocol.isLocalConversationId(cascadeId), false);
  assert.ok(protocol.isReadOnlyRemoteEntry({ cascadeId }));
  assert.ok(Object.isFrozen(protocol.REMOTE_READONLY_CAPABILITIES));
  const touched = [], record = id => touched.push(id);
  const handlers = createConversationHandlers({ getBridgeState: record, invokeTapOnHost: record, resolveHostForCascade: record });
  const params = { cascadeId }, code = 'invalid_cascade_id';
  for (const method of ['send', 'approve', 'cancel', 'compact', 'annotate', 'resume', 'queue.delete']) {
    assert.equal(validateAndBuildWriteSpec('convo.' + method, params).error, code);
  }
  for (const [name, handler] of Object.entries(handlers)) {
    if (name.startsWith('handleConvo') && name !== 'handleConvoCreate') await assert.rejects(handler(params), { code });
  }
  assert.equal(READ_PASSTHROUGH_SPECS['convo.receipt'].build(params).error, code);
  await assert.rejects(getRemoteConversationReceipt(params, { buildEvidenceReceipt: record }), { code });
  assert.equal(getRemoteResumeState(cascadeId).error, code);
  assert.equal(readConversationSnapshotFromDisk(cascadeId).error, code);
  assert.deepEqual(touched, []);
});
