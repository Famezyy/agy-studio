/**
 * Hermetic tests for Cloudflare Access / Tunnel auth & reconnect resilience:
 * - Service Worker (`remote/pwa/sw.js`): reauth bypass, manual redirect handling
 *   without cache poisoning or offline shell fallback, genuine offline fallback,
 *   and `/api/*` + `/ws` network-only invariant.
 * - `triggerGuardedAuthReload` & `navigateToReauth`: `/?reauth=<ts>` navigation,
 *   60s cooldown, unsent draft guard, and reload fallback when `assign` throws/missing.
 * - `app.mjs` & Android Kotlin source contracts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PWA_DIR = path.join(REPO, 'remote', 'pwa');
const SW_PATH = path.join(PWA_DIR, 'sw.js');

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

test('triggerGuardedAuthReload: navigates to /?reauth=<ts>, respects 60s cooldown, skips unsent draft, and falls back if assign throws', async () => {
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevDateNow = Date.now;

  try {
    const mobileEnhMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'mobile-enhancements.mjs')).href);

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

    assert.equal(mobileEnhMod.triggerGuardedAuthReload({ hasUnsentDraft: true }), false);
    assert.equal(assignTargets.length, 0);
    assert.equal(reloadCount, 0);

    // 2. Navigates to /?reauth=<ts> when no unsent draft and respects 60s cooldown
    assert.equal(mobileEnhMod.triggerGuardedAuthReload({ hasUnsentDraft: false }), true);
    assert.deepEqual(assignTargets, [`/?reauth=${fakeNow}`]);
    assert.equal(reloadCount, 0);

    fakeNow += 15_000; // within 60s cooldown
    assert.equal(mobileEnhMod.triggerGuardedAuthReload({ hasUnsentDraft: false }), false);
    assert.equal(assignTargets.length, 1);

    fakeNow += 50_000; // past 60s cooldown (65s total)
    assert.equal(mobileEnhMod.triggerGuardedAuthReload({ hasUnsentDraft: false }), true);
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
    assert.equal(mobileEnhMod.triggerGuardedAuthReload({ hasUnsentDraft: false }), true);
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
    assert.equal(mobileEnhMod.triggerGuardedAuthReload({ hasUnsentDraft: false }), false);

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
    assert.equal(mobileEnhMod.triggerGuardedAuthReload({ hasUnsentDraft: false }), true);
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

  const watcherKt = fs.readFileSync(
    path.join(REPO, 'remote/android/app/src/main/java/com/agystudio/remote/NativeWsWatcher.kt'),
    'utf8'
  );
  assert.match(watcherKt, /sealed class ChallengeResult/);
  assert.match(watcherKt, /fun notifyNetworkAvailable\(\)/);
  assert.match(watcherKt, /registerDefaultNetworkCallback/);
  assert.match(watcherKt, /"agy_auth_expired"/);
  assert.match(watcherKt, /authHaltReason/);

  const mainKt = fs.readFileSync(
    path.join(REPO, 'remote/android/app/src/main/java/com/agystudio/remote/MainActivity.kt'),
    'utf8'
  );
  assert.match(mainKt, /override fun onReceivedHttpError\(/);
  assert.match(mainKt, /NativeWsWatcher\.notifyNetworkAvailable\(\)/);
});

test('ws-client: reverse-proxy 502/503/504 text/html error pages stay in reconnecting state and never trigger auth_expired reauth navigation', async () => {
  const wsMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'ws-client.mjs')).href);
  const mkHeaders = (ct) => ({ get: (k) => (String(k).toLowerCase() === 'content-type' ? ct : '') });

  // 1. 5xx & 429 HTML pages (e.g. Lucky/web 502 Bad Gateway) must NEVER be misclassified as auth redirects
  for (const status of [500, 502, 503, 504, 520, 429]) {
    assert.equal(
      wsMod.isCloudflareAuthRedirectResponse({ status, headers: mkHeaders('text/html; charset=utf-8') }),
      false,
      `HTTP ${status} text/html must not be treated as Cloudflare auth redirect`
    );
  }
  // 2. Genuine Cloudflare Access redirects & 200/401/403 HTML login pages are still detected
  assert.equal(wsMod.isCloudflareAuthRedirectResponse({ type: 'opaqueredirect', status: 0 }), true);
  assert.equal(wsMod.isCloudflareAuthRedirectResponse({ status: 302, headers: mkHeaders('text/html') }), true);
  assert.equal(wsMod.isCloudflareAuthRedirectResponse({ status: 200, headers: mkHeaders('text/html; charset=utf-8') }), true);
  assert.equal(wsMod.isCloudflareAuthRedirectResponse({ status: 403, headers: mkHeaders('text/html') }), true);
  assert.equal(wsMod.isCloudflareAuthRedirectResponse({ status: 200, headers: mkHeaders('application/json') }), false);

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
    client = wsMod.createRemoteWsClient(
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
