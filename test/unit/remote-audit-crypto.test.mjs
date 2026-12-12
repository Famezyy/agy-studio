import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { REPO } from '../helpers/repo.mjs';
import { makeTempDir } from '../helpers/tmp.mjs';

const {
  clearDeviceIdentity,
  defaultDeviceName,
  encodeBase64Url,
  generateDeviceKeyPair,
  loadDeviceIdentity,
  saveDeviceIdentity,
  signChallengePayload,
} = await import(pathToFileURL(path.join(REPO, 'remote', 'pwa', 'src', 'crypto-store.mjs')).href);

const { createAuditLogger } = await import(pathToFileURL(path.join(REPO, 'remote', 'gateway', 'audit.mjs')).href);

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
