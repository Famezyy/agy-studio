import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { JSDOM } from 'jsdom';

import { readConversationSnapshotFromDisk } from '../../core/daemon/remote/disk-fallback.mjs';
import { createAuthManager } from '../../remote/gateway/auth.mjs';
import { writePairing } from '../../remote/gateway/config.mjs';
import {
  filterSummariesDeltaForWatcher,
  inflateWsPayload,
  seedWatcherConvoSigs,
} from '../../remote/gateway/ws-codec.mjs';
import { createWsServer } from '../../remote/gateway/ws-server.mjs';
import { renderSidebarListView } from '../../remote/pwa/src/sidebar-view.mjs';
import { createTapSessionController } from '../../remote/pwa/src/tap-session.mjs';
import { renderDetailTimeline } from '../../remote/pwa/src/timeline-view.mjs';
import {
  buildTimelineLoadingSkeleton,
  hasBackgroundTasks,
  mergeSummariesDelta,
  reconcilePreservedOlderSteps,
} from '../../remote/pwa/src/ui-helpers.mjs';
import { computeSummarySig } from '../../user/src/modules/remote-tap-helpers.mjs';

const req = createRequire(import.meta.url);
const { DatabaseSync } = req('node:sqlite');

function encodeVarint(value) {
  const out = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return Buffer.from(out);
}

function encodeLenDelimited(fieldNum, payloadBuf) {
  const tag = encodeVarint((fieldNum << 3) | 2);
  const len = encodeVarint(payloadBuf.length);
  return Buffer.concat([tag, len, payloadBuf]);
}

function withTimelineDom(html, fn) {
  const dom = new JSDOM(html);
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  try {
    return fn(dom);
  } finally {
    dom.window.close();
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
}

function makeTapController(state, overrides = {}) {
  const noop = () => {};
  return createTapSessionController({
    state,
    alertManager: { observeConversations: noop, markRead: noop, isEnabled: () => false, isIncludeProjectEnabled: () => false },
    mobileHistory: { bind: noop, enterDetail: noop },
    getWorkspaceRefs: () => null,
    getResolvedLayoutMode: () => 'mobile',
    ensureGlobalUiListeners: noop,
    updateGlobalPreset: noop,
    setActionNotice: noop,
    resetCancelConfirm: noop,
    refreshModels: noop,
    refreshDecisionInbox: noop,
    renderWorkspace: noop,
    renderTopStatus: noop,
    renderStudioPanels: noop,
    renderFilterChips: noop,
    renderSidebarProjectsBar: noop,
    renderSidebarList: noop,
    renderDetailTimeline: noop,
    renderDecisionInbox: noop,
    renderMoreMenu: noop,
    syncComposerControls: noop,
    ...overrides,
  });
}

function makeMaskedClientFrame(payloadBuf, rsv1 = false) {
  const mask = crypto.randomBytes(4);
  const masked = Buffer.allocUnsafe(payloadBuf.length);
  for (let i = 0; i < payloadBuf.length; i += 1) masked[i] = payloadBuf[i] ^ mask[i & 3];
  const b0 = 0x80 | (rsv1 ? 0x40 : 0) | 0x01;
  let hdr;
  if (payloadBuf.length < 126) {
    hdr = Buffer.from([b0, 0x80 | payloadBuf.length]);
  } else {
    hdr = Buffer.allocUnsafe(4);
    hdr[0] = b0;
    hdr[1] = 0x80 | 126;
    hdr.writeUInt16BE(payloadBuf.length, 2);
  }
  return Buffer.concat([hdr, mask, masked]);
}

function compressClientMsg(obj) {
  const raw = Buffer.from(JSON.stringify(obj), 'utf8');
  const def = zlib.deflateRawSync(raw, { finishFlush: zlib.constants.Z_SYNC_FLUSH });
  return def.subarray(0, def.length - 4);
}

async function createMemoryWsSession(wsServer, { deflate = false } = {}) {
  let rxBuf = Buffer.alloc(0);
  let upgradeHeaders = '';
  const parsedFrames = [];
  let notifyFrame = null;

  const drainFrames = () => {
    if (!upgradeHeaders) {
      const sep = rxBuf.indexOf('\r\n\r\n');
      if (sep === -1) return;
      upgradeHeaders = rxBuf.subarray(0, sep).toString('utf8');
      rxBuf = rxBuf.subarray(sep + 4);
    }
    while (rxBuf.length >= 2) {
      const b0 = rxBuf[0];
      const b1 = rxBuf[1];
      const rsv1 = (b0 & 0x40) !== 0;
      const opcode = b0 & 0x0f;
      let off = 2;
      let len = b1 & 0x7f;
      if (len === 126) {
        if (rxBuf.length < 4) return;
        len = rxBuf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (rxBuf.length < 10) return;
        len = Number(rxBuf.readBigUInt64BE(2));
        off = 10;
      }
      if (rxBuf.length < off + len) return;
      const payload = rxBuf.subarray(off, off + len);
      rxBuf = rxBuf.subarray(off + len);
      if (opcode === 1) {
        const text = (rsv1 ? inflateWsPayload(payload, 2 * 1024 * 1024) : payload).toString('utf8');
        parsedFrames.push({ rsv1, msg: JSON.parse(text) });
        if (notifyFrame) {
          const fn = notifyFrame;
          notifyFrame = null;
          fn();
        }
      }
    }
  };

  class MemorySocket extends EventEmitter {
    constructor() {
      super();
      this.destroyed = false;
      this.writable = true;
      this.writableLength = 0;
      this.remoteAddress = '127.0.0.1';
    }
    setNoDelay() {}
    setKeepAlive() {}
    write(chunk, cb) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      rxBuf = rxBuf.length > 0 ? Buffer.concat([rxBuf, buf]) : buf;
      drainFrames();
      if (typeof cb === 'function') cb();
      return true;
    }
    end(cb) {
      this.writable = false;
      if (typeof cb === 'function') cb();
      if (!this.destroyed) {
        this.destroyed = true;
        this.emit('close');
      }
    }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.writable = false;
      this.emit('close');
    }
  }

  const socket = new MemorySocket();
  const wsKey = crypto.randomBytes(16).toString('base64');
  await wsServer.handleUpgrade(
    {
      method: 'GET',
      url: '/ws',
      headers: {
        host: '127.0.0.1',
        upgrade: 'websocket',
        connection: 'Upgrade',
        'sec-websocket-version': '13',
        'sec-websocket-key': wsKey,
        ...(deflate ? { 'sec-websocket-extensions': 'permessage-deflate; client_max_window_bits' } : {}),
      },
      socket,
    },
    socket,
    Buffer.alloc(0)
  );

  return {
    getUpgradeHeaders: () => upgradeHeaders,
    sendJson(obj, { compressed = false } = {}) {
      const payload = compressed ? compressClientMsg(obj) : Buffer.from(JSON.stringify(obj), 'utf8');
      socket.emit('data', makeMaskedClientFrame(payload, compressed));
    },
    async waitForMsg(pred, timeoutMs = 1500) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const found = parsedFrames.find(pred);
        if (found) return found;
        await new Promise((res) => {
          notifyFrame = res;
          setTimeout(res, 20);
        });
      }
      throw new Error('timeout waiting for WS frame');
    },
    close() {
      socket.destroy();
    },
  };
}

test('renderDetailTimeline renders animated shimmer skeleton during snapshotLoading and spinner on load-older', () => {
  withTimelineDom('<!doctype html><html><body><h1 id="t"></h1><div id="s"></div><div id="tl"></div></body></html>', (dom) => {
    const cid = '22222222-3333-4444-8555-666666666666';
    const refs = {
      detailTitle: dom.window.document.getElementById('t'),
      detailSub: dom.window.document.getElementById('s'),
      timeline: dom.window.document.getElementById('tl'),
    };
    const state = {
      selectedId: cid,
      snapshotLoading: true,
      snapshots: new Map(),
      streams: new Map(),
      conversations: [{ id: cid, title: 'Cold Session', status: 'IDLE', waitingSteps: [] }],
      identity: { role: 'steer' },
      hostAttached: true,
      wsStatus: 'connected',
    };

    renderDetailTimeline({ state, refs, onSelectConversation: () => {} });
    const shell = refs.timeline.querySelector('.rc-loading-shell');
    assert.ok(shell, 'should render .rc-loading-shell');
    assert.equal(shell.getAttribute('aria-busy'), 'true');
    assert.ok(shell.querySelector('.rc-loading-orbit'), 'should render animated orbit spinner');
    assert.equal(shell.querySelectorAll('.rc-loading-dot').length, 3);
    assert.equal(shell.querySelectorAll('.rc-skel-row').length, 4);

    // Direct helper check with custom label
    const custom = buildTimelineLoadingSkeleton('自定义加载');
    assert.equal(custom.querySelector('.rc-loading-label')?.textContent, '自定义加载');

    // Load-older button spinner check
    state.snapshotLoading = false;
    state.snapshots.set(cid, {
      cascadeId: cid,
      source: 'disk',
      status: 'IDLE',
      steps: [{ idx: 200, type: 'PLANNER_RESPONSE', status: 'DONE', text: 'hi', toolCalls: [] }],
      hasMore: true,
      nextBeforeIdx: 200,
      waitingSteps: [],
    });
    renderDetailTimeline({
      state,
      refs,
      onSelectConversation: () => {},
      onLoadOlder: () => {},
      loadingOlder: true,
    });
    const olderBtn = refs.timeline.querySelector('.rc-load-older-btn');
    assert.ok(olderBtn);
    assert.equal(olderBtn.getAttribute('data-loading'), 'true');
    assert.ok(olderBtn.querySelector('.rc-mini-spinner'), 'should render inline spinner while loading older steps');
  });
});

test('readConversationSnapshotFromDisk preserves full SQLite protobuf text over truncated transcript.jsonl and exposes totalSteps', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-disk-cold-'));
  try {
    const convDir = path.join(tmpDir, 'conversations');
    const cid = '33333333-4444-4555-8666-777777777777';
    const logsDir = path.join(tmpDir, 'brain', cid, '.system_generated', 'logs');
    fs.mkdirSync(convDir, { recursive: true });
    fs.mkdirSync(logsDir, { recursive: true });

    const userCleanText = '帮我提一个 PR';
    const userInner19 = encodeLenDelimited(2, Buffer.from(userCleanText, 'utf8'));
    const userPayload = encodeLenDelimited(19, userInner19);
    const fullText = 'A'.repeat(4200);
    const truncatedTxText = 'A'.repeat(1200) + '...';
    const inner20 = encodeLenDelimited(8, Buffer.from(fullText, 'utf8'));
    const payload = encodeLenDelimited(20, inner20);

    const db = new DatabaseSync(path.join(convDir, `${cid}.db`));
    try {
      db.exec(`
        CREATE TABLE steps (
          idx INTEGER PRIMARY KEY,
          step_type INTEGER,
          status INTEGER,
          metadata BLOB,
          error_details BLOB,
          step_payload BLOB
        );
      `);
      const ins = db.prepare('INSERT INTO steps (idx, step_type, status, metadata, error_details, step_payload) VALUES (?, ?, ?, NULL, NULL, ?)');
      ins.run(0, 14, 3, userPayload);
      ins.run(1, 15, 3, payload);
      ins.run(2, 14, 3, null);
    } finally {
      db.close();
    }

    fs.writeFileSync(
      path.join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          status: 'DONE',
          content: `<USER_REQUEST>\n${userCleanText}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-07.\n</ADDITIONAL_METADATA>`,
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: truncatedTxText,
          truncated_fields: ['content'],
        }),
        JSON.stringify({
          step_index: 2,
          type: 'USER_INPUT',
          status: 'DONE',
          content: '<USER_REQUEST>\n仅从日志兜底的用户消息\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nmeta\n</ADDITIONAL_METADATA>',
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    const snap = readConversationSnapshotFromDisk(cid, { antigravityDir: tmpDir });
    assert.equal(snap.totalSteps, 3);
    assert.equal(snap.steps.length, 3);
    assert.equal(snap.steps[0].text, userCleanText, 'USER_INPUT should prefer clean SQLite text over XML-wrapped transcript.jsonl');
    assert.equal(snap.steps[1].text.length, fullText.length, 'should keep full SQLite protobuf text instead of truncated transcript');
    assert.equal(snap.steps[2].text, '仅从日志兜底的用户消息', 'USER_INPUT transcript fallback should unwrap <USER_REQUEST> and strip <ADDITIONAL_METADATA>');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('readConversationSnapshotFromDisk respects adaptive limit and avoids duplicating TOOL_CALL text from transcript', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-disk-limit-'));
  try {
    const convDir = path.join(tmpDir, 'conversations');
    const cid = '44444444-5555-4666-8777-888888888888';
    const logsDir = path.join(tmpDir, 'brain', cid, '.system_generated', 'logs');
    fs.mkdirSync(convDir, { recursive: true });
    fs.mkdirSync(logsDir, { recursive: true });

    const db = new DatabaseSync(path.join(convDir, `${cid}.db`));
    const txLines = [];
    try {
      db.exec(`
        CREATE TABLE steps (
          idx INTEGER PRIMARY KEY,
          step_type INTEGER,
          status INTEGER,
          metadata BLOB,
          error_details BLOB,
          step_payload BLOB
        );
      `);
      const ins = db.prepare('INSERT INTO steps (idx, step_type, status, metadata, error_details, step_payload) VALUES (?, ?, ?, ?, NULL, ?)');

      const makeUserPayload = (txt) => encodeLenDelimited(19, encodeLenDelimited(2, Buffer.from(txt, 'utf8')));
      const makeToolMeta = (id, name, args) =>
        encodeLenDelimited(
          4,
          Buffer.concat([
            encodeLenDelimited(1, Buffer.from(id, 'utf8')),
            encodeLenDelimited(2, Buffer.from(name, 'utf8')),
            encodeLenDelimited(3, Buffer.from(args, 'utf8')),
          ])
        );
      const makeToolPayload = (out) =>
        encodeLenDelimited(140, encodeLenDelimited(2, encodeLenDelimited(1, Buffer.from(out, 'utf8'))));

      for (let i = 0; i < 120; i++) {
        if (i % 15 === 0) {
          ins.run(i, 14, 3, null, makeUserPayload(`msg ${i}`));
          txLines.push(JSON.stringify({ step_index: i, type: 'USER_INPUT', status: 'DONE', content: `msg ${i}` }));
        } else {
          const out = `tool-output-${i}-` + 'X'.repeat(400);
          ins.run(i, 132, 3, makeToolMeta(`tc-${i}`, 'run_command', '{"CommandLine":"echo hi"}'), makeToolPayload(out));
          txLines.push(JSON.stringify({ step_index: i, type: 'TOOL_CALL', status: 'DONE', content: out }));
        }
      }
    } finally {
      db.close();
    }
    fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), txLines.join('\n') + '\n', 'utf8');

    const limited = readConversationSnapshotFromDisk(cid, { antigravityDir: tmpDir, limit: 40 });
    assert.equal(limited.totalSteps, 120);
    assert.ok(limited.steps.length >= 40 && limited.steps.length <= 60, `expected adaptive window 40..60, got ${limited.steps.length}`);
    assert.equal(limited.hasMore, true);
    assert.equal(limited.nextBeforeIdx, limited.steps[0].idx);
    const toolStep = limited.steps.find((s) => s.type === 'TOOL_CALL');
    assert.ok(toolStep && toolStep.toolCalls.length === 1);
    assert.equal(toolStep.text, '', 'TOOL_CALL step must not duplicate output into step.text when toolCalls already carry it');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('readConversationSnapshotFromDisk recovers deep in-progress update_steps plan >400 steps behind tail even with limit=40', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-disk-deep-plan-'));
  try {
    const convDir = path.join(tmpDir, 'conversations');
    const cid = '66666666-7777-4888-8999-aaaaaaaaaaaa';
    fs.mkdirSync(convDir, { recursive: true });
    const db = new DatabaseSync(path.join(convDir, `${cid}.db`));
    try {
      db.exec(`
        CREATE TABLE steps (
          idx INTEGER PRIMARY KEY,
          step_type INTEGER,
          status INTEGER,
          metadata BLOB,
          error_details BLOB,
          step_payload BLOB
        );
      `);
      const ins = db.prepare('INSERT INTO steps (idx, step_type, status, metadata, error_details, step_payload) VALUES (?, ?, ?, ?, NULL, ?)');
      const makeToolMeta = (id, name, args) =>
        encodeLenDelimited(
          4,
          Buffer.concat([
            encodeLenDelimited(1, Buffer.from(id, 'utf8')),
            encodeLenDelimited(2, Buffer.from(name, 'utf8')),
            encodeLenDelimited(3, Buffer.from(args, 'utf8')),
          ])
        );
      const planArgs = JSON.stringify({
        steps: [
          { title: '步骤 1', status: 'done' },
          { title: '步骤 2（长耗时执行中）', status: 'in_progress' },
          { title: '步骤 3', status: 'pending' },
        ],
      });
      // Place update_steps at idx 50, followed by 800 tool steps (total 851 steps, gap = 800 > 400!)
      ins.run(50, 132, 3, makeToolMeta('tc-plan', 'update_steps', planArgs), null);
      const dummyMeta = makeToolMeta('tc-run', 'run_command', '{"CommandLine":"echo ok"}');
      db.exec('BEGIN');
      for (let i = 51; i <= 850; i++) {
        ins.run(i, 132, 3, dummyMeta, null);
      }
      db.exec('COMMIT');
    } finally {
      db.close();
    }

    const snap = readConversationSnapshotFromDisk(cid, { antigravityDir: tmpDir, limit: 40 });
    assert.ok(snap.latestStepPlan, 'must recover deep update_steps plan 800 steps behind tail');
    assert.equal(snap.latestStepPlan.stepIdx, 50);
    assert.equal(snap.latestStepPlan.items.length, 3);
    assert.equal(snap.latestStepPlan.items[1].status, 'in_progress');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('renderDetailTimeline lazily hydrates collapsed tool row details on toggle open', () => {
  withTimelineDom('<!doctype html><html><body><h1 id="t"></h1><div id="s"></div><div id="tl"></div></body></html>', (dom) => {
    const cid = '55555555-6666-4777-8888-999999999999';
    const refs = {
      detailTitle: dom.window.document.getElementById('t'),
      detailSub: dom.window.document.getElementById('s'),
      timeline: dom.window.document.getElementById('tl'),
    };
    const state = {
      selectedId: cid,
      snapshotLoading: false,
      snapshots: new Map([
        [
          cid,
          {
            cascadeId: cid,
            source: 'disk',
            status: 'IDLE',
            steps: [
              {
                idx: 1,
                type: 'TOOL_CALL',
                status: 'DONE',
                text: '',
                toolCalls: [{ id: 't1', name: 'run_command', args: '{"CommandLine":"echo lazy-check"}', output: 'lazy-output-ok' }],
              },
            ],
            hasMore: false,
            waitingSteps: [],
          },
        ],
      ]),
      streams: new Map(),
      conversations: [{ id: cid, title: 'Lazy Details', status: 'IDLE', waitingSteps: [] }],
      identity: { role: 'steer' },
      hostAttached: true,
      wsStatus: 'connected',
    };

    renderDetailTimeline({ state, refs, onSelectConversation: () => {} });
    const row = refs.timeline.querySelector('.rc-tool-row');
    assert.ok(row, 'tool row shell should render');
    assert.equal(row.querySelector('.rc-details-body'), null, 'closed tool row must defer heavy body DOM until opened');

    row.open = true;
    row.dispatchEvent(new dom.window.Event('toggle'));
    const body = row.querySelector('.rc-details-body');
    assert.ok(body, 'opening tool row must hydrate .rc-details-body');
    assert.match(body.textContent, /echo lazy-check/);
    assert.match(body.textContent, /lazy-output-ok/);
  });
});

test('ws-server dispatches READ_METHODS concurrently and supports RFC 7692 permessage-deflate', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ws-perf-'));
  let wsServer = null;
  let plainConn = null;
  let deflateConn = null;
  try {
    let releaseInbox = null;
    const inboxGate = new Promise((res) => {
      releaseInbox = res;
    });
    const fakeUds = {
      isConnected: () => true,
      subscribeTap: () => () => {},
      subscribeConnect: () => () => {},
      request: async (method, params) => {
        if (method === 'bridge.health') {
          return { ok: true, hostAttached: true, source: 'cdp', globalPreset: 1, capabilities: {} };
        }
        if (method === 'tap.setActive') {
          return { ok: true, active: Boolean(params?.active) };
        }
        if (method === 'studio.inbox') {
          await inboxGate;
          return { ok: true, items: [] };
        }
        if (method === 'convo.snapshot') {
          return {
            ok: true,
            cascadeId: params.cascadeId,
            limitSeen: params.limit ?? null,
            steps: [{ idx: 1, type: 'PLANNER_RESPONSE', status: 'DONE', text: 'A'.repeat(2400), toolCalls: [] }],
          };
        }
        return { ok: true };
      },
    };
    wsServer = createWsServer({
      remoteDir: tmpDir,
      transportGuard: {
        verifyUpgrade: async () => ({ ok: true, edge: 'loopback' }),
        getClientKey: () => '127.0.0.1',
      },
      auth: {
        verifyHello: () => ({
          ok: true,
          device: { deviceId: 'dev-1', role: 'steer' },
          lastSeq: 0,
          lastEpoch: '',
        }),
        getActiveDevice: () => ({ deviceId: 'dev-1', role: 'steer' }),
      },
      udsClient: fakeUds,
    });

    // 1. Concurrent READ_METHODS dispatch over in-memory RFC 6455 upgrade
    plainConn = await createMemoryWsSession(wsServer, { deflate: false });
    plainConn.sendJson({ type: 'hello', protocol: 'maga-remote/1', deviceId: 'dev-1', nonce: 'n', signature: 's' });
    await plainConn.waitForMsg((f) => f.msg.type === 'welcome');

    // Fire slow studio.inbox FIRST, then convo.snapshot immediately after
    plainConn.sendJson({ type: 'req', reqId: 'req-inbox', method: 'studio.inbox', params: {} });
    plainConn.sendJson({
      type: 'req',
      reqId: 'req-snap',
      method: 'convo.snapshot',
      params: { cascadeId: '11111111-2222-4333-8444-555555555555', limit: 40 },
    });

    // convo.snapshot MUST complete WITHOUT waiting for releaseInbox()!
    const snapFrame = await plainConn.waitForMsg((f) => f.msg.type === 'res' && f.msg.reqId === 'req-snap', 1500);
    assert.equal(snapFrame.msg.ok, true);
    assert.equal(snapFrame.msg.result.limitSeen, 40);
    assert.equal(snapFrame.msg.result.steps[0].text.length, 2400);

    releaseInbox();
    const inboxFrame = await plainConn.waitForMsg((f) => f.msg.type === 'res' && f.msg.reqId === 'req-inbox', 1500);
    assert.equal(inboxFrame.msg.ok, true);

    // 2. Verify RFC 7692 permessage-deflate handshake & RSV1=1 compressed client->server + server->client frames
    deflateConn = await createMemoryWsSession(wsServer, { deflate: true });
    assert.match(deflateConn.getUpgradeHeaders(), /Sec-WebSocket-Extensions: permessage-deflate/i);

    deflateConn.sendJson(
      { type: 'hello', protocol: 'maga-remote/1', deviceId: 'dev-1', nonce: 'n2', signature: 's2' },
      { compressed: true }
    );
    const welcomeFrame = await deflateConn.waitForMsg((f) => f.msg.type === 'welcome');
    assert.equal(welcomeFrame.msg.type, 'welcome');

    deflateConn.sendJson(
      {
        type: 'req',
        reqId: 'req-z1',
        method: 'convo.snapshot',
        params: { cascadeId: '11111111-2222-4333-8444-555555555555', limit: 40 },
      },
      { compressed: true }
    );
    const compressedSnapFrame = await deflateConn.waitForMsg((f) => f.msg.type === 'res' && f.msg.reqId === 'req-z1');
    assert.equal(compressedSnapFrame.rsv1, true, 'server must compress >1KB response with RSV1=1');
    assert.equal(compressedSnapFrame.msg.ok, true);
    assert.equal(compressedSnapFrame.msg.result.steps[0].text.length, 2400);
  } finally {
    try { plainConn?.close(); } catch {}
    try { deflateConn?.close(); } catch {}
    try { wsServer?.close(); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('watcher power filter drops stream chunks and pure stepCount ticks while forwarding status/approval transitions', () => {
  const sigMap = new Map();
  const cid = '77777777-8888-4999-8aaa-bbbbbbbbbbbb';
  seedWatcherConvoSigs(sigMap, [
    {
      id: cid,
      title: 'Long Task',
      status: 'RUNNING',
      turnActive: true,
      backgroundRunning: false,
      stepCount: 100,
      lastModifiedTime: '2026-12-07T12:00:00Z',
      waitingSteps: [],
    },
  ]);

  // 1. Pure stepCount / timestamp tick -> dropped (null)
  const tickFiltered = filterSummariesDeltaForWatcher(
    {
      changed: [
        {
          id: cid,
          title: 'Long Task',
          status: 'RUNNING',
          turnActive: true,
          backgroundRunning: false,
          stepCount: 101,
          lastModifiedTime: '2026-12-07T12:00:02Z',
          waitingSteps: [],
        },
      ],
    },
    sigMap
  );
  assert.equal(tickFiltered, null, 'pure stepCount tick must be suppressed for locked-screen watcher');

  // 2. Waiting approval arrives -> MUST forward immediately
  const waitFiltered = filterSummariesDeltaForWatcher(
    {
      changed: [
        {
          id: cid,
          title: 'Long Task',
          status: 'WAITING',
          turnActive: true,
          backgroundRunning: false,
          stepCount: 102,
          waitingSteps: [{ stepIndex: 102, interactionCase: 'permission', toolName: 'run_command', commandLine: 'rm -rf' }],
        },
      ],
    },
    sigMap
  );
  assert.ok(waitFiltered && waitFiltered.changed.length === 1, 'approval waiting step must pass through');

  // 3. Task finishes (RUNNING/WAITING -> IDLE) -> MUST forward immediately
  const doneFiltered = filterSummariesDeltaForWatcher(
    {
      changed: [
        {
          id: cid,
          title: 'Long Task',
          status: 'IDLE',
          turnActive: false,
          backgroundRunning: false,
          stepCount: 103,
          waitingSteps: [],
        },
      ],
    },
    sigMap
  );
  assert.ok(doneFiltered && doneFiltered.changed.length === 1, 'completion transition must pass through');

  // 4. Subsequent identical IDLE tick -> dropped
  const idleTick = filterSummariesDeltaForWatcher(
    {
      changed: [
        {
          id: cid,
          title: 'Long Task',
          status: 'IDLE',
          turnActive: false,
          backgroundRunning: false,
          stepCount: 104,
          waitingSteps: [],
        },
      ],
    },
    sigMap
  );
  assert.equal(idleTick, null);
});

test('reconcilePreservedOlderSteps clears stale RUNNING/QUEUED steps while keeping authoritative active older steps', () => {
  const prevSteps = [
    { idx: 4500, type: 'TOOL_CALL', status: 'RUNNING', toolCalls: [{ id: 'daemon-1', name: 'run_command' }] },
    { idx: 4810, type: 'TOOL_CALL', status: 'RUNNING', toolCalls: [{ id: 'old-1', name: 'run_command' }] },
    { idx: 4820, type: 'TOOL_CALL', status: 'QUEUED', toolCalls: [{ id: 'old-2', name: 'run_command' }] },
    { idx: 4830, type: 'TOOL_CALL', status: 'ERROR', toolCalls: [{ id: 'old-err', name: 'viewFile' }] },
    { idx: 5050, type: 'TOOL_CALL', status: 'RUNNING', toolCalls: [{ id: 'in-window', name: 'run_command' }] },
  ];

  // With authoritative activeStepIndices: #4500 stays RUNNING, #4810 & #4820 become DONE, #4830 stays ERROR, #5050 filtered (>= nextMin)
  const reconciled = reconcilePreservedOlderSteps(prevSteps, {
    nextMin: 5036,
    activeStepIndices: [4500, 5223, 5234],
  });
  assert.deepEqual(
    reconciled.map((s) => ({ idx: s.idx, status: s.status })),
    [
      { idx: 4500, status: 'RUNNING' },
      { idx: 4810, status: 'DONE' },
      { idx: 4820, status: 'DONE' },
      { idx: 4830, status: 'ERROR' },
    ]
  );

  // Legacy fallback (activeStepIndices omitted): all older active-like steps outside window reconcile to DONE
  const legacy = reconcilePreservedOlderSteps(prevSteps, { nextMin: 5036 });
  assert.deepEqual(
    legacy.map((s) => ({ idx: s.idx, status: s.status })),
    [
      { idx: 4500, status: 'DONE' },
      { idx: 4810, status: 'DONE' },
      { idx: 4820, status: 'DONE' },
      { idx: 4830, status: 'ERROR' },
    ]
  );
});

test('sliding-window snapshot reconciliation prevents zombie running task inflation and surfaces genuine activeOlderTasks', () => {
  withTimelineDom('<!doctype html><html><body><h1 id="t"></h1><div id="s"></div><div id="tl"></div></body></html>', (dom) => {
    const cid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const state = {
      selectedId: cid,
      snapshots: new Map(),
      streams: new Map(),
      conversations: [
        { id: cid, title: 'Long Session', status: 'IDLE', turnActive: false, backgroundRunning: true, waitingSteps: [] },
      ],
      identity: { role: 'steer' },
      hostAttached: true,
      wsStatus: 'connected',
    };

    const noop = () => {};
    const ctl = makeTapController(state);

    // Initial snapshot has 7 background commands that were RUNNING when cached
    const oldSteps = Array.from({ length: 7 }, (_, i) => ({
      idx: 4800 + i * 10,
      type: 'TOOL_CALL',
      status: 'RUNNING',
      toolCalls: [{ id: `old_${i}`, name: 'run_command', args: '{"CommandLine":"echo old"}' }],
    }));
    ctl.applySnapshot(cid, {
      cascadeId: cid,
      source: 'cdp',
      status: 'IDLE',
      turnActive: false,
      backgroundRunning: true,
      steps: oldSteps,
      activeStepIndices: oldSteps.map((s) => s.idx),
      hasMore: true,
      nextBeforeIdx: 4800,
      waitingSteps: [],
      streamingText: '',
    });

    // Next sliding-window snapshot starts at #5036 with only 2 active tasks (#5223, #5234)
    ctl.applySnapshot(cid, {
      cascadeId: cid,
      source: 'cdp',
      status: 'IDLE',
      turnActive: false,
      backgroundRunning: true,
      steps: [
        { idx: 5036, type: 'PLANNER_RESPONSE', status: 'DONE', text: 'working', toolCalls: [] },
        { idx: 5223, type: 'TOOL_CALL', status: 'RUNNING', toolCalls: [{ id: 'live_1', name: 'run_command', args: '{"CommandLine":"watch"}' }] },
        { idx: 5234, type: 'TOOL_CALL', status: 'RUNNING', toolCalls: [{ id: 'live_2', name: 'run_command', args: '{"CommandLine":"verify"}' }] },
      ],
      activeStepIndices: [5223, 5234],
      hasMore: true,
      nextBeforeIdx: 5036,
      waitingSteps: [],
      streamingText: '',
    });

    const merged = state.snapshots.get(cid);
    const oldMerged = merged.steps.filter((s) => s.idx < 5036);
    assert.equal(oldMerged.length, 7);
    assert.ok(oldMerged.every((s) => s.status === 'DONE'));

    const refs = {
      detailTitle: dom.window.document.getElementById('t'),
      detailSub: dom.window.document.getElementById('s'),
      timeline: dom.window.document.getElementById('tl'),
    };
    renderDetailTimeline({ state, refs, onApprove: noop, onSelectConversation: noop });
    const headline = refs.timeline.querySelector('.rc-live-tasks-headline')?.textContent || '';
    assert.equal(headline, '后台运行中 · 2 个任务');

    // Now simulate a fresh snapshot where an older daemon (#4500) IS still genuinely active via activeOlderTasks
    state.snapshots.delete(cid);
    ctl.applySnapshot(cid, {
      cascadeId: cid,
      source: 'cdp',
      status: 'IDLE',
      turnActive: false,
      backgroundRunning: true,
      steps: [
        { idx: 5036, type: 'PLANNER_RESPONSE', status: 'DONE', text: 'working', toolCalls: [] },
        { idx: 5223, type: 'TOOL_CALL', status: 'RUNNING', toolCalls: [{ id: 'live_1', name: 'run_command', args: '{"CommandLine":"watch"}' }] },
        { idx: 5234, type: 'TOOL_CALL', status: 'RUNNING', toolCalls: [{ id: 'live_2', name: 'run_command', args: '{"CommandLine":"verify"}' }] },
      ],
      activeStepIndices: [4500, 5223, 5234],
      activeOlderTasks: [
        { idx: 4500, type: 'TOOL_CALL', status: 'RUNNING', toolCalls: [{ id: 'daemon_4500', name: 'run_command', args: '{"CommandLine":"server"}' }] },
      ],
      hasMore: true,
      nextBeforeIdx: 5036,
      waitingSteps: [],
      streamingText: '',
    });
    renderDetailTimeline({ state, refs, onApprove: noop, onSelectConversation: noop });
    const headlineWithOlder = refs.timeline.querySelector('.rc-live-tasks-headline')?.textContent || '';
    assert.equal(headlineWithOlder, '后台运行中 · 3 个任务');
  });
});

test('readConversationSnapshotFromDisk returns activeStepIndices and activeOlderTasks for >200-step conversations', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-disk-active-'));
  try {
    const convDir = path.join(tmpDir, 'conversations');
    fs.mkdirSync(convDir, { recursive: true });
    const cid = '11111111-2222-3333-4444-555555555555';
    const dbPath = path.join(convDir, `${cid}.db`);
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE steps (
          idx INTEGER PRIMARY KEY,
          step_type INTEGER,
          status INTEGER,
          metadata BLOB,
          error_details BLOB,
          step_payload BLOB
        );
      `);
      const ins = db.prepare('INSERT INTO steps (idx, step_type, status, metadata, error_details, step_payload) VALUES (?, ?, ?, NULL, NULL, NULL)');
      for (let i = 0; i < 220; i++) {
        // Step 5 (outside latest 200 window [20..219]) and step 218 (inside window) are RUNNING (status = 2); rest DONE (3)
        const st = i === 5 || i === 218 ? 2 : 3;
        const typ = i === 5 || i === 218 ? 132 : 15;
        ins.run(i, typ, st);
      }
    } finally {
      db.close();
    }

    const snap = readConversationSnapshotFromDisk(cid, { antigravityDir: tmpDir });
    assert.equal(snap.steps.length, 200);
    assert.equal(snap.steps[0].idx, 20);
    assert.deepEqual(snap.activeStepIndices, [5, 218]);
    assert.equal(snap.backgroundRunning, true);
    assert.equal(snap.activeOlderTasks.length, 1);
    assert.equal(snap.activeOlderTasks[0].idx, 5);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('mergeSummariesDelta clears runningSubagents when child becomes IDLE and clears timeline/sidebar background badges', () => {
  withTimelineDom('<!doctype html><html><body><h1 id="t"></h1><div id="s"></div><div id="tl"></div><div id="list"></div></body></html>', (dom) => {
    const pid = 'aaaaaaaa-1111-4111-8111-111111111111';
    const subId = 'bbbbbbbb-2222-4222-8222-222222222222';
    const prevList = [
      {
        id: pid,
        title: 'Parent Session',
        status: 'IDLE',
        turnActive: false,
        backgroundRunning: true,
        waitingSteps: [],
        runningSubagents: [{ id: subId, title: 'Worker Subagent', status: 'RUNNING', stepCount: 5 }],
      },
      {
        id: subId,
        parentConversationId: pid,
        title: 'Worker Subagent',
        status: 'RUNNING',
        backgroundRunning: false,
        stepCount: 5,
        waitingSteps: [],
      },
    ];

    // Child becomes IDLE and parent stops backgroundRunning (byParent still retains historical child link)
    const nextList = mergeSummariesDelta(prevList, {
      changed: [
        { id: subId, parentConversationId: pid, title: 'Worker Subagent', status: 'IDLE', backgroundRunning: false, stepCount: 9 },
        { id: pid, status: 'IDLE', turnActive: false, backgroundRunning: false },
      ],
      byParent: { [pid]: [subId] },
    });

    const parent = nextList.find((c) => c.id === pid);
    assert.ok(parent);
    assert.deepEqual(parent.runningSubagents, []);
    assert.equal(hasBackgroundTasks(parent, null, nextList), false);

    // Even if a stale snapshot still had backgroundRunning: false, renderDetailTimeline must not show '后台任务' or '后台运行中 · 1 个任务'
    const state = {
      selectedId: pid,
      filter: 'all',
      searchQuery: '',
      includeSubagents: false,
      selectedProjectId: '',
      sidebarGroupBy: 'recent',
      pinnedCollapsed: false,
      mobileTab: 'chats',
      conversations: nextList,
      snapshots: new Map([
        [
          pid,
          {
            cascadeId: pid,
            source: 'cdp',
            status: 'IDLE',
            turnActive: false,
            backgroundRunning: false,
            steps: [{ idx: 1, type: 'PLANNER_RESPONSE', status: 'DONE', text: 'Done.', toolCalls: [] }],
            waitingSteps: [],
            streamingText: '',
          },
        ],
      ]),
      streams: new Map(),
      identity: { role: 'steer' },
      hostAttached: true,
      wsStatus: 'connected',
    };
    const refs = {
      detailTitle: dom.window.document.getElementById('t'),
      detailSub: dom.window.document.getElementById('s'),
      timeline: dom.window.document.getElementById('tl'),
    };
    renderDetailTimeline({ state, refs, onSelectConversation: () => {} });
    assert.equal(refs.detailSub.textContent.includes('后台任务'), false);
    assert.equal(refs.timeline.querySelector('.rc-live-tasks-panel'), null);
    assert.equal(refs.timeline.textContent.includes('后台运行中'), false);

    // Also verify sidebar + hasBackgroundTasks reject stale runningSubagents if child in conversations is already IDLE
    const staleParent = {
      id: pid,
      title: 'Parent Session',
      status: 'IDLE',
      turnActive: false,
      backgroundRunning: false,
      waitingSteps: [],
      runningSubagents: [{ id: subId, title: 'Worker Subagent', status: 'RUNNING', stepCount: 5 }],
    };
    const listWithIdleChild = [staleParent, nextList.find((c) => c.id === subId)];
    assert.equal(hasBackgroundTasks(staleParent, null, listWithIdleChild), false);
    const listEl = dom.window.document.getElementById('list');
    renderSidebarListView({
      state: { ...state, conversations: listWithIdleChild },
      refs: { sidebarList: listEl },
      resolvedLayoutMode: 'mobile',
      onSelectConversation: () => {},
    });
    assert.equal(listEl.textContent.includes('1 后台'), false);
  });
});

test('mergeSummariesDelta cleans stale runningSubagents when parent backgroundRunning flips true -> false or explicit [] arrives', () => {
  const pid = 'cccccccc-1111-4111-8111-111111111111';
  const subId = 'dddddddd-2222-4222-8222-222222222222';
  const prevHiddenSubList = [
    {
      id: pid,
      title: 'Hidden Child Parent',
      status: 'IDLE',
      turnActive: false,
      backgroundRunning: true,
      waitingSteps: [],
      runningSubagents: [{ id: subId, title: 'Hidden Worker', status: 'RUNNING', stepCount: 3 }],
    },
  ];

  // Case A: includeSubagents=false (child not in top-level list), legacy delta omits runningSubagents, parent flips backgroundRunning true -> false
  const afterFlip = mergeSummariesDelta(prevHiddenSubList, {
    changed: [{ id: pid, status: 'IDLE', turnActive: false, backgroundRunning: false }],
    byParent: { [pid]: [subId] },
  });
  const parentAfterFlip = afterFlip.find((c) => c.id === pid);
  assert.deepEqual(parentAfterFlip.runningSubagents, []);
  assert.equal(hasBackgroundTasks(parentAfterFlip, null, afterFlip), false);

  // Case B: explicit runningSubagents: [] from host tap clears immediately even if child is absent or stale
  const afterExplicitEmpty = mergeSummariesDelta(prevHiddenSubList, {
    changed: [{ id: pid, status: 'IDLE', turnActive: false, backgroundRunning: false, runningSubagents: [] }],
    byParent: { [pid]: [subId] },
  });
  const parentAfterExplicit = afterExplicitEmpty.find((c) => c.id === pid);
  assert.deepEqual(parentAfterExplicit.runningSubagents, []);
  assert.equal(hasBackgroundTasks(parentAfterExplicit, null, afterExplicitEmpty), false);

  // Case C: delta without byParent still prunes subagents whose status became IDLE
  const prevWithChild = [
    ...prevHiddenSubList,
    { id: subId, parentConversationId: pid, title: 'Hidden Worker', status: 'RUNNING', stepCount: 3, waitingSteps: [] },
  ];
  const afterNoByParent = mergeSummariesDelta(prevWithChild, {
    changed: [{ id: subId, parentConversationId: pid, status: 'IDLE', backgroundRunning: false, stepCount: 6 }],
  });
  assert.deepEqual(afterNoByParent.find((c) => c.id === pid).runningSubagents, []);
});

test('renderLiveExecutionPanel shows running subagent title instead of stale completed parent update_focus when parent is idle', () => {
  withTimelineDom('<!doctype html><html><body><h1 id="t"></h1><div id="s"></div><div id="tl"></div></body></html>', (dom) => {
    const cid = 'eeeeeeee-1111-4111-8111-111111111111';
    const subId = 'ffffffff-2222-4222-8222-222222222222';
    const state = {
      selectedId: cid,
      conversations: [
        {
          id: cid,
          title: 'Deploy Main Chat',
          status: 'IDLE',
          turnActive: false,
          backgroundRunning: true,
          waitingSteps: [],
          runningSubagents: [{ id: subId, title: 'Verify Android OTA Rollout', status: 'RUNNING', stepCount: 4 }],
        },
      ],
      snapshots: new Map([
        [
          cid,
          {
            cascadeId: cid,
            source: 'cdp',
            status: 'IDLE',
            turnActive: false,
            backgroundRunning: true,
            waitingSteps: [],
            streamingText: '',
            steps: [
              {
                idx: 10,
                type: 'TOOL_CALL',
                status: 'DONE',
                toolCalls: [{ id: 'tc-foc', name: 'update_focus', args: JSON.stringify({ focus: 'Deploying previous step' }) }],
              },
              { idx: 11, type: 'PLANNER_RESPONSE', status: 'DONE', text: 'Parent turn finished.', toolCalls: [] },
            ],
          },
        ],
      ]),
      streams: new Map(),
      identity: { role: 'steer' },
      hostAttached: true,
      wsStatus: 'connected',
    };
    const refs = {
      detailTitle: dom.window.document.getElementById('t'),
      detailSub: dom.window.document.getElementById('s'),
      timeline: dom.window.document.getElementById('tl'),
    };
    renderDetailTimeline({ state, refs, onSelectConversation: () => {} });
    const panel = refs.timeline.querySelector('.rc-live-tasks-panel');
    assert.ok(panel, 'expected live tasks panel for background subagent');
    assert.equal(panel.querySelector('.rc-live-tasks-headline')?.textContent, '后台运行中 · 1 个任务');
    assert.equal(panel.querySelector('.rc-live-tasks-sub')?.textContent, 'Verify Android OTA Rollout');
    assert.equal(panel.querySelector('.rc-live-focus-row'), null, 'stale parent focus row should not render when parent is idle');
  });
});

test('computeSummarySig changes when runningSubagents transitions from [sub] to []', () => {
  const base = {
    id: '11111111-1111-4111-8111-111111111111',
    status: 'IDLE',
    turnActive: false,
    backgroundRunning: false,
    stepCount: 10,
    lastModifiedTime: '2026-12-08T00:00:00Z',
    title: 'Parent',
    parentConversationId: '',
    projectId: 'proj-1',
    projectName: 'agy-studio',
    pinned: false,
    archived: false,
    waitingSteps: [],
  };
  const withSub = {
    ...base,
    runningSubagents: [{ id: '22222222-2222-4222-8222-222222222222', title: 'Sub', status: 'RUNNING', stepCount: 3 }],
  };
  const emptySub = { ...base, runningSubagents: [] };
  assert.notEqual(computeSummarySig(withSub), computeSummarySig(emptySub));
});

test('summaries delta and scheduleSelectedSnapshotRefresh skip renderDetailTimeline/fetchSnapshot in codex mode', () => {
  const cid = '99999999-1111-4111-8111-111111111111';
  const state = {
    selectedId: cid,
    snapshots: new Map(),
    streams: new Map(),
    conversations: [{ id: cid, title: 'AGY Chat', status: 'RUNNING', backgroundRunning: true, waitingSteps: [] }],
    identity: { role: 'steer' },
    hostAttached: true,
    wsStatus: 'connected',
  };
  let engine = 'codex';
  let renderDetailCalls = 0;
  let scheduledTimers = 0;
  const origSetTimeout = globalThis.setTimeout;
  const ctl = makeTapController(state, {
    getActiveEngine: () => engine,
    renderDetailTimeline: () => {
      renderDetailCalls += 1;
    },
  });

  globalThis.setTimeout = (...args) => {
    if (args[1] === 450) scheduledTimers += 1;
    return origSetTimeout(...args);
  };
  try {
    ctl.handleTapDelta({
      kind: 'summaries',
      data: { changed: [{ id: cid, status: 'IDLE', backgroundRunning: false }], byParent: {} },
    });
    ctl.scheduleSelectedSnapshotRefresh();
    assert.equal(renderDetailCalls, 0);
    assert.equal(scheduledTimers, 0);

    engine = 'agy';
    ctl.handleTapDelta({
      kind: 'summaries',
      data: { changed: [{ id: cid, status: 'IDLE', backgroundRunning: false }], byParent: {} },
    });
    assert.equal(renderDetailCalls, 1);
    assert.equal(scheduledTimers, 1);
  } finally {
    globalThis.setTimeout = origSetTimeout;
    ctl.dispose();
  }
});

test('stream stepCount compares against snap.totalSteps (no snapshot storm on >40-step chats) and trusted-proxy allows dual-IP ECDSA hello', () => {
  const cid = '33333333-3333-4333-8333-333333333333';
  let scheduledTimers = 0;
  let renderDetailCalls = 0;
  const origSetTimeout = globalThis.setTimeout;
  const state = {
    selectedId: cid,
    mobileView: 'detail',
    conversations: [{ id: cid, status: 'RUNNING', turnActive: true, stepCount: 794, waitingSteps: [] }],
    snapshots: new Map([
      [cid, { cascadeId: cid, status: 'RUNNING', turnActive: true, totalSteps: 794, steps: Array.from({ length: 40 }, (_, i) => ({ idx: 754 + i, type: 'TOOL_CALL', status: 'DONE' })) }],
    ]),
    streams: new Map(),
    queuedMessagesByCid: new Map(),
    projects: [],
    collapsedProjects: new Set(),
  };
  const ctl = makeTapController(state, {
    getActiveEngine: () => 'agy',
    renderDetailTimeline: () => {
      renderDetailCalls += 1;
    },
  });

  globalThis.setTimeout = (...args) => {
    if (args[1] === 450) scheduledTimers += 1;
    return origSetTimeout(...args);
  };
  try {
    // Same stepCount (794) as totalSteps must NOT trigger snapshot refresh even though steps.length is only 40
    ctl.handleTapDelta({
      kind: 'stream',
      data: { cascadeId: cid, stepIdx: 793, offset: 0, chunk: 'hello', status: 'RUNNING', stepCount: 794 },
    });
    assert.equal(scheduledTimers, 0, 'must not trigger snapshot storm when stepCount === totalSteps');
    assert.equal(renderDetailCalls, 1);

    // Same summaries heartbeat with no status/stepCount change must NOT re-render or refetch
    ctl.handleTapDelta({
      kind: 'summaries',
      data: { changed: [{ id: cid, status: 'RUNNING', turnActive: true, stepCount: 794, waitingSteps: [] }], byParent: {} },
    });
    assert.equal(scheduledTimers, 0);
    assert.equal(renderDetailCalls, 1);

    // Genuine stepCount advance (795 > 794) MUST trigger snapshot refresh
    ctl.handleTapDelta({
      kind: 'stream',
      data: { cascadeId: cid, stepIdx: 794, offset: 0, chunk: 'next', status: 'RUNNING', stepCount: 795 },
    });
    assert.equal(scheduledTimers, 1);
  } finally {
    globalThis.setTimeout = origSetTimeout;
    ctl.dispose();
  }
});

test('Mobile handoff behind a trusted proxy requires a fresh challenge on the new network', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-auth-dual-ip-'));
  try {
    const auth = createAuthManager({ remoteDir: tmpDir });
    writePairing({ code: 'DUALIP01', expiresAt: Date.now() + 60_000, role: 'steer', gatewayFingerprint: '' }, { remoteDir: tmpDir });
    const kp = await crypto.webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const pair = await auth.completePairing(
      { code: 'DUALIP01', deviceName: 'Phone', turboAcknowledged: true, publicKeyJwk: await crypto.webcrypto.subtle.exportKey('jwk', kp.publicKey) },
      { clientKey: 'trusted-proxy:192.0.2.1' }
    );
    assert.equal(pair.ok, true);

    const signHello = async (nonce) => {
      const payload = `maga-remote/1:hello:${nonce}:${pair.deviceId}:0:`;
      const sig = await crypto.webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, new TextEncoder().encode(payload));
      return { type: 'hello', protocol: 'maga-remote/1', deviceId: pair.deviceId, nonce, signature: Buffer.from(sig).toString('base64url'), lastSeq: 0, lastEpoch: '' };
    };

    const chProxy = auth.issueChallenge('trusted-proxy:192.0.2.1');
    const okDual = auth.verifyHello(await signHello(chProxy.nonce), { clientKey: 'trusted-proxy:198.51.100.2' });
    assert.equal(okDual.ok, false);
    assert.equal(okDual.error, 'invalid_or_expired_nonce');
    const retryKey = 'trusted-proxy:198.51.100.2';
    const retry = auth.issueChallenge(retryKey);
    assert.equal(auth.verifyHello(await signHello(retry.nonce), { clientKey: retryKey }).ok, true);

    const chDirect = auth.issueChallenge('direct:127.0.0.1');
    const badDirect = auth.verifyHello(await signHello(chDirect.nonce), { clientKey: 'direct:203.0.113.2' });
    assert.equal(badDirect.ok, false);
    assert.equal(badDirect.error, 'invalid_or_expired_nonce');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
