import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import test from 'node:test';
import { parsePbMap } from '../../core/shared/proto-wire.mjs';
import { btn, createSvgIcon } from '../../remote/pwa/src/ui-helpers.mjs';
import { buildChevronSvg } from '../../desktop/modules/usage-card-core.mjs';
import { createDomKit, domSignature, SVG_NS } from '../../studio/shared/dom-kit.mjs';
import { withEnv } from '../helpers/env.mjs';
import * as helpers from '../helpers/index.mjs';

test('barrel exports all six modules without starting Git or network services', () => {
  const names = [
    'makeTmpDir', 'git', 'createTmpRepo', 'createLinkedWorktreeRepo',
    'encodeVarint', 'encodeField', 'encodeLenField', 'createTrajectoryDb', 'createStateDb',
    'makeMaskedClientFrame', 'rawWsUpgrade', 'readServerFrames', 'sendWsJson',
    'createMockElement', 'createMockDocument', 'withDomGlobals',
    'createIsolatedHome', 'createMockHttpServer', 'writeFakeCodexBin', 'makeAppServerResponder',
  ];
  for (const name of names) assert.equal(typeof helpers[name], 'function', name);
});

test('temporary roots and worktree slugs reject path escapes before any I/O', t => {
  assert.throws(() => helpers.makeTmpDir(t, '../outside'), /prefix/);
  assert.throws(() => helpers.createLinkedWorktreeRepo(t, { slug: '..\\outside' }), /slug/);
  const gitHelperSrc = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'helpers', 'git.mjs'), 'utf8');
  assert.equal(/\bdevNull\b/.test(gitHelperSrc), false, 'GIT_CONFIG_GLOBAL must use empty string, not os.devNull (\\\\.\\nul fails on Windows)');
});

test('varints cover zero, continuation boundaries and the full unsigned 64-bit range', () => {
  for (const [n, hex] of [[0, '00'], [127, '7f'], [128, '8001'], [300, 'ac02'], [2n ** 64n - 1n, 'ffffffffffffffffff01']]) {
    assert.equal(helpers.encodeVarint(n).toString('hex'), hex);
  }
  for (const n of [-1, 1.5, 2 ** 53, 2n ** 64n]) assert.throws(() => helpers.encodeVarint(n), RangeError);
});

test('protobuf fields round-trip through the production decoder in wire order', () => {
  const { encodeField, encodeLenField } = helpers;
  const fields = parsePbMap(Buffer.concat([
    encodeField(1, 0, 300), encodeLenField(128, '测试'), encodeLenField(128, Uint8Array.of(0, 255)),
    encodeField(2, 1, Buffer.alloc(8, 1)), encodeField(3, 5, Buffer.alloc(4, 2)),
  ]));
  assert.deepEqual(fields.get(1), [300]);
  assert.deepEqual(fields.get(128), [Buffer.from('测试'), Buffer.from([0, 255])]);
  assert.deepEqual(fields.get(2), [Buffer.alloc(8, 1)]);
  assert.deepEqual(fields.get(3), [Buffer.alloc(4, 2)]);
  assert.throws(() => encodeField(0, 0, 1), RangeError);
  assert.throws(() => encodeField(2, 5, Buffer.alloc(3)), RangeError);
});

test('SQLite fixtures persist steps, metadata and keyed state and close on errors', t => {
  const close = DatabaseSync.prototype.close;
  const checks = [
    db => {
      const step = db.prepare('SELECT * FROM steps WHERE idx = 7').get();
      assert.equal(step.step_type, 15);
      assert.equal(step.status, 8);
      assert.deepEqual([...step.step_payload], [8, 1]);
      assert.equal(db.prepare('SELECT idx FROM gen_metadata').get().idx, 2);
      assert.equal(db.prepare('SELECT hex(data) AS value FROM trajectory_metadata_blob').get().value, '0801');
    },
    db => {
      assert.equal(db.prepare("SELECT value FROM ItemTable WHERE key = 'title'").get().value, '测试');
      assert.equal(db.prepare("SELECT hex(data) AS value FROM trajectory_metadata_blob WHERE cid = 'abc'").get().value, '0801');
    },
  ];
  const closed = t.mock.method(DatabaseSync.prototype, 'close', function () {
    try { checks.shift()?.(this); } finally { close.call(this); }
  });
  const data = helpers.encodeField(1, 0, 1);
  helpers.createTrajectoryDb(':memory:', {
    steps: [{ idx: 7, stepType: 15, status: 8, stepPayload: data }],
    genMetadata: [{ idx: 2, data }], trajectoryMetadata: data,
  });
  helpers.createStateDb(':memory:', { title: '测试', abc: data });
  assert.throws(() => helpers.createTrajectoryDb(':memory:', [{ idx: 1 }, { idx: 1 }]), /UNIQUE/);
  assert.throws(() => helpers.createStateDb(':memory:', [['x', 1], ['x', 2]]), /UNIQUE/);
  assert.equal(closed.mock.callCount(), 4);
});

function unmask(frame) {
  assert.ok(frame[1] & 128);
  const code = frame[1] & 127;
  const offset = code === 127 ? 10 : code === 126 ? 4 : 2;
  const size = code === 127 ? Number(frame.readBigUInt64BE(2)) : code === 126 ? frame.readUInt16BE(2) : code;
  const payload = Buffer.from(frame.subarray(offset + 4));
  assert.equal(payload.length, size);
  for (let i = 0; i < size; i++) payload[i] ^= frame[offset + i % 4];
  return payload;
}

test('masked frames preserve client bytes at both extended length boundaries and send UTF-8 JSON', () => {
  for (const size of [0, 125, 126, 65535, 65536]) {
    const bytes = Buffer.alloc(size, 42);
    const frame = helpers.makeMaskedClientFrame(bytes, 2);
    assert.equal(frame[0], 0x82);
    assert.deepEqual(unmask(frame), Buffer.alloc(size, 42));
    assert.deepEqual(bytes, Buffer.alloc(size, 42));
  }
  const message = { text: '你好' };
  const frames = [];
  helpers.sendWsJson({ write: frame => frames.push(frame) }, message);
  assert.equal(frames[0][0], 0x81);
  assert.deepEqual(JSON.parse(unmask(frames[0]).toString()), message);
});

test('frame reader joins upgrade bytes and split headers, drains coalesced frames and reports EOF', async () => {
  const socket = new EventEmitter();
  const reader = helpers.readServerFrames(socket, { head: Buffer.from([0x81, 1, 65, 0x82, 126, 0]) });
  assert.deepEqual(await reader.nextFrame(), { opcode: 1, payload: Buffer.from('A') });
  const next = reader.nextFrame();
  socket.emit('data', Buffer.concat([Buffer.from([126]), Buffer.alloc(126, 7), Buffer.from([0x82, 127])]));
  assert.deepEqual(await next, { opcode: 2, payload: Buffer.alloc(126, 7) });
  const length = Buffer.alloc(8);
  length.writeBigUInt64BE(65536n);
  socket.emit('data', Buffer.concat([length, Buffer.alloc(65536), Buffer.from([0x88, 0])]));
  socket.emit('end');
  assert.equal((await reader.nextFrame()).payload.length, 65536);
  assert.equal((await reader.nextFrame()).opcode, 8);
  assert.equal(await reader.nextFrame(), null);
  assert.equal(socket.listenerCount('data'), 0);
});

test('frame timeouts release their queue slots and socket errors reject outstanding reads', async () => {
  const socket = new EventEmitter();
  const reader = helpers.readServerFrames(socket);
  await assert.rejects(reader.nextFrame(1), /frame_timeout/);
  const next = reader.nextFrame();
  socket.emit('data', Buffer.from([0x89, 0]));
  assert.equal((await next).opcode, 9);
  const waiting = reader.nextFrame();
  socket.emit('error', new Error('disconnected'));
  await assert.rejects(waiting, /disconnected/);
  await assert.rejects(reader.nextFrame(), /disconnected/);
});

test('mock tree supports Studio fragments, SVG, safe leaf updates, attributes and reparenting', () => {
  const doc = helpers.createMockDocument();
  const { h, fragment, setLeafText, clear } = createDomKit(doc);
  const root = h('section', { id: 'card', className: 'panel', dataset: { itemId: 12 }, style: { '--x': 3 } });
  const label = h('span', null, '<text>');
  const nodes = fragment(label, buildChevronSvg(true, doc));
  root.appendChild(nodes);
  doc.body.append(root);
  assert.equal(nodes.firstChild, null);
  assert.equal(doc.getElementById('card'), root);
  assert.equal(doc.querySelector('[data-item-id="12"]'), root);
  assert.equal(root.style.getPropertyValue('--x'), '3');
  assert.equal(root.querySelector('svg.ag-ov-chev').namespaceURI, SVG_NS);
  assert.equal(root.querySelector('path').closest('.panel'), root);
  assert.match(domSignature(root), /#T:<text>/);
  const text = label.firstChild;
  assert.equal(setLeafText(label, 'new'), true);
  assert.equal(setLeafText(label, 'new'), false);
  assert.equal(label.firstChild, text);
  assert.equal(root.textContent, 'new');
  doc.body.append(label);
  assert.equal(root.contains(label), false);
  clear(doc.body);
  assert.equal(root.isConnected, false);
  assert.equal(helpers.createMockElement('input').tagName, 'INPUT');
});

test('DOM globals support PWA controls and restore original descriptors after the test', async t => {
  const keys = ['window', 'document', 'navigator', 'HTMLElement', 'Event'];
  const descriptors = () => keys.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
  const before = descriptors();
  await t.test('render and click a PWA button', child => {
    const { document } = helpers.withDomGlobals(child, { navigator: { language: 'zh' } });
    assert.equal(window.document, document);
    assert.equal(navigator.language, 'zh');
    let clicks = 0;
    const button = btn('refresh', 'Go', () => clicks++, {}, createSvgIcon('refresh'));
    document.body.append(button);
    assert.ok(button instanceof HTMLElement);
    button.classList.toggle('active');
    assert.equal(document.querySelector('.refresh.active'), button);
    button.click();
    assert.equal(clicks, 1);
    assert.equal(button.querySelector('svg').children.length, 2);
  });
  assert.deepEqual(descriptors(), before);
});

test('isolated home strips host credentials, redirects state and registers cleanup entirely in memory', async t => {
  const root = path.resolve('虚拟 home');
  const dirs = [];
  const files = new Map();
  const removed = [];
  t.mock.method(fs, 'mkdtempSync', () => root);
  t.mock.method(fs.realpathSync, 'native', value => value);
  t.mock.method(fs, 'mkdirSync', dir => dirs.push(dir));
  t.mock.method(fs, 'writeFileSync', (file, data) => files.set(file, data));
  t.mock.method(fs, 'rmSync', dir => removed.push(dir));
  const secrets = { ANTIGRAVITY_LS_ADDRESS: 'fake', ANTIGRAVITY_CSRF_TOKEN: 'fake', OPENAI_API_KEY: 'fake' };
  let cleanup;
  await withEnv(secrets, () => {
    const home = helpers.createIsolatedHome({ after: fn => { cleanup = fn; } });
    assert.equal(home.root, root);
    assert.equal(home.env.HOME, home.homeDir);
    assert.equal(home.env.USERPROFILE, home.homeDir);
    assert.equal(home.env.ANTI_CLAUDE_STATE_DIR, home.stateDir);
    assert.equal(home.env.ANTI_CLAUDE_BRAIN_DIR, home.brainDir);
    assert.ok(dirs.includes(home.brainDir) && dirs.includes(home.stateDir));
    assert.deepEqual(JSON.parse(files.get(home.prefsFile)), {});
    for (const key of Object.keys(secrets)) {
      assert.equal(key in home.env, false);
      assert.equal(process.env[key], 'fake');
    }
  });
  cleanup();
  assert.deepEqual(removed, [root]);
});

test('fake Codex launcher preserves ESM source and forwards arguments without disk writes', t => {
  const files = new Map();
  t.mock.method(fs, 'mkdirSync', () => {});
  t.mock.method(fs, 'writeFileSync', (file, data) => files.set(file, data));
  const chmod = t.mock.method(fs, 'chmodSync', () => {});
  const dir = path.resolve("测试 user's bin");
  const bin = helpers.writeFakeCodexBin(dir, 'export {};');
  assert.equal(files.get(path.join(dir, 'codex.mjs')), 'export {};');
  if (process.platform === 'win32') {
    assert.equal(path.basename(bin), 'codex.cmd');
    assert.match(files.get(bin), /"%~dp0codex\.mjs" %\*/);
  } else {
    assert.deepEqual(chmod.mock.calls[0].arguments, [bin, 0o755]);
    assert.match(files.get(bin), /^#!\/bin\/sh\nexec .* "\$@"\n$/);
  }
});

test('app-server transcripts preserve IDs, handle notifications and emit one JSON line per reply', async () => {
  let initialized = false;
  const respond = helpers.makeAppServerResponder({
    initialize: { version: 'test' },
    initialized: () => { initialized = true; },
    'thread/start': async params => ({ cwd: params.cwd }),
    fail: { error: { code: 42, message: 'fixture error' } },
  });
  const input = Readable.from([
    '{"method":"initialize","id":0}\r\n{"method":"initialized"}\n',
    '{"method":"thread/start","params":{"cwd":"测试"},', '"id":"a"}\n\n',
  ]);
  const replies = [];
  await respond.serve(input, { write: line => replies.push(JSON.parse(line)) });
  assert.ok(initialized);
  assert.deepEqual(replies, [
    { jsonrpc: '2.0', id: 0, result: { version: 'test' } },
    { jsonrpc: '2.0', id: 'a', result: { cwd: '测试' } },
  ]);
  assert.equal((await respond({ id: 1, method: 'fail' })).error.code, 42);
  assert.equal((await respond({ id: 2, method: 'unknown' })).error.code, -32601);
  assert.equal(await respond({ method: 'unknown' }), undefined);
});
