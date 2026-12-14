import { test } from 'node:test';
import { deepEqual, ok, equal, match } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path, { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { captureAntigravityScreenshot, evaluateOnAntigravityPage, runCdpMethodOnAntigravityPage } from '../../studio/cdp-probe.mjs';
import { FEATURE_PRESETS, buildProbeExpression, evaluateProbeResult, parseProbeArgs, runLiveProbe } from '../../studio/probe-live.mjs';
import { makeTempDir as fixtureDir } from '../helpers/tmp.mjs';

function expectFields(actual, expected) { for (const [key, value] of Object.entries(expected)) deepEqual(actual[key], value, key); }
const __filename = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(__filename), '..', '..');
const SAMPLE_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const SAMPLE_PNG_BYTES = Buffer.from(SAMPLE_PNG_BASE64, 'base64');
function makeTempDir(prefix = 'agy-probe-live-') { return fixtureDir(prefix); }
function makeFakeFetch(pages) { return async () => ({ ok: true, status: 200, json: async () => pages }); }
function makeFakeWebSocket({ onSend, mode = 'reply', replyPayload = null } = {}) {
  const closedSockets = [], sentMessages = [];
  class FakeWebSocket extends EventTarget {
    constructor(url) {
      super(); this.url = url; this.closed = false; queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    send(raw) {
      const msg = JSON.parse(raw); sentMessages.push(msg);
      if (typeof onSend === 'function') onSend(msg, this);
      queueMicrotask(() => {
        if (mode === 'close') { this.dispatchEvent(new Event('close')); } else if (mode === 'error') { this.dispatchEvent(new Event('error'));
        } else if (mode === 'reply') {
          const payload = typeof replyPayload === 'function' ? replyPayload(msg) : replyPayload;
          this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id: msg.id, ...payload }) }));
        }
      });
    }
    close() { this.closed = true; closedSockets.push(this); }
  }
  return { FakeWebSocket, sentMessages, closedSockets };
}

test('parseProbeArgs and FEATURE_PRESETS expand real live DOM selectors cleanly', () => {
  deepEqual(Object.keys(FEATURE_PRESETS).sort(), ['autonomy', 'overview', 'subagents', 'topbar']);
  for (const [name, sels] of Object.entries(FEATURE_PRESETS)) {
    ok(Array.isArray(sels) && sels.length >= 1, `preset ${name} should have selectors`);
    for (const s of sels) ok(typeof s === 'string' && s.trim().length > 0);
  }
  deepEqual([...FEATURE_PRESETS.autonomy], ['#agy-autonomy-pill']); deepEqual([...FEATURE_PRESETS.overview], ['[data-testid="overview-panel"]']);
  deepEqual([...FEATURE_PRESETS.topbar], ['#agy-conv-project-bar, #agy-maga-settings-trigger']);
  const presetDefault = parseProbeArgs(['--feature', 'overview']); expectFields(presetDefault, { failOnTruncation: true, allowTruncation: false });
  const presetAllowed = parseProbeArgs(['--feature', 'overview', '--allow-truncation']);
  expectFields(presetAllowed, { failOnTruncation: false, allowTruncation: true });
  const rawSelDefault = parseProbeArgs(['--selector', '#custom']); equal(rawSelDefault.failOnTruncation, false);
  const parsed = parseProbeArgs(['--feature', 'overview', '--feature=AUTONOMY', '--selector', '.custom-card', '--selector', '[data-testid="overview-panel"]',
    '--out', '/tmp/out.png', '--clip', '--expect-text', 'Overview', '--expect-text=工作区', '--forbid-text', 'undefined', '--fail-on-truncation',
    '--fail-on-duplicate', '--timeout', '4500', '--port', '9229']);
  expectFields(parsed, { features: ['overview', 'autonomy'], unknownFeatures: [], selectors: ['.custom-card', '[data-testid="overview-panel"]',
    '#agy-autonomy-pill'], outPath: '/tmp/out.png', clip: true, expectTexts: ['Overview', '工作区'] });
  expectFields(parsed, { forbidTexts: ['undefined'], failOnTruncation: true, failOnDuplicate: true, timeoutMs: 4500, port: 9229 });
  const bad = parseProbeArgs(['--feature', 'nonexistent']); expectFields(bad, { unknownFeatures: ['nonexistent'], selectors: [] });
});

test('buildProbeExpression executes in DOM, catches truncation and non-nested duplicates without wrapper false positives', () => {
  const dom = new JSDOM(`<!doctype html><html><body>
      <section id="agy-ov-digest-card" class="ag-ov-card agy-digest-card">
        <div class="agy-digest-row">
          <span id="lbl-trunc" class="agy-digest-lbl">可归档过期对话</span>
          <span id="lbl-titled" title="Full tooltip text">Intentional titled ellipsis</span>
          <span id="lbl-optout" data-agy-truncate-ok="1">Intentional opt-out ellipsis</span>
          <span class="agy-digest-val">3</span>
        </div>
        <div class="nested-wrap">
          <div class="nested-inner">
            <p class="unique-para">This nested wrapper text is longer than twenty four characters and appears once.</p>
          </div>
        </div>
        <div class="turn-dup-a"><p>Double pasted turn one prompt text exceeding twenty four characters!</p></div>
        <div class="turn-dup-b"><p>Double pasted turn one prompt text exceeding twenty four characters!</p></div>
        <div style="display:none">
          <span class="hidden-trunc">Hidden clipped text should never trigger truncation</span>
        </div>
      </section>
    </body></html>`, {
    url: 'http://127.0.0.1:5173/c/conv-test', runScripts: 'outside-only' });
  const { window } = dom; Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: 900, configurable: true });
  Object.defineProperty(window, 'devicePixelRatio', { value: 2, configurable: true });
  const setRect = (el, rect) => {
    el.getBoundingClientRect = () => ({ left: rect.left, top: rect.top, right: rect.left + rect.width, bottom: rect.top + rect.height, width: rect.width,
      height: rect.height });
  };
  for (const el of window.document.querySelectorAll('#agy-ov-digest-card, #agy-ov-digest-card *')) {
    const isHidden = el.style?.display === 'none' || el.closest('[style*="display:none"]');
    setRect(el, isHidden ? { left: 0, top: 0, width: 0, height: 0 } : { left: 1100, top: 120, width: 280, height: 140 });
    Object.defineProperty(el, 'clientWidth', { value: isHidden ? 0 : 240, configurable: true });
    Object.defineProperty(el, 'scrollWidth', { value: isHidden ? 0 : 240, configurable: true });
  }
  const truncLbl = window.document.getElementById('lbl-trunc'); Object.defineProperty(truncLbl, 'clientWidth', { value: 24, configurable: true });
  Object.defineProperty(truncLbl, 'scrollWidth', { value: 96, configurable: true });
  for (const okId of ['lbl-titled', 'lbl-optout']) {
    const el = window.document.getElementById(okId); Object.defineProperty(el, 'clientWidth', { value: 24, configurable: true });
    Object.defineProperty(el, 'scrollWidth', { value: 96, configurable: true });
  }
  const expr = buildProbeExpression(['#agy-ov-digest-card', 'section#agy-ov-digest-card', '#missing-node', '[invalid==selector']);
  const result = JSON.parse(JSON.stringify(window.eval(expr))); equal(result.url, 'http://127.0.0.1:5173/c/conv-test');
  equal(typeof result.visibilityState, 'string'); deepEqual(result.viewport, { innerWidth: 1440, innerHeight: 900, devicePixelRatio: 2 });
  equal(result.selectors.length, 4);
  const card = result.selectors[0]; equal(card.matchCount, 1); equal(card.matches[0].visible, true); equal(card.matches[0].zeroBox, false);
  equal(card.matches[0].truncatedChildren.length, 1); equal(card.matches[0].truncatedChildren[0].id, 'lbl-trunc');
  equal(card.matches[0].truncatedChildren[0].text, '可归档过期对话'); equal(card.matches[0].truncatedChildren[0].scrollWidth, 96);
  equal(card.matches[0].truncatedChildren[0].clientWidth, 24); equal(result.selectors[1].matchCount, 1); equal(result.selectors[1].matches.length, 0);
  equal(card.matches[0].duplicateTextBlocks.length, 1); equal(card.matches[0].duplicateTextBlocks[0].count, 2);
  match(card.matches[0].duplicateTextBlocks[0].text, /Double pasted turn one/); equal(result.selectors[2].matchCount, 0); ok(result.selectors[3].error);
});

test('evaluateProbeResult checks healthy matches, missing selectors, text assertions, truncation, zeroBox, and duplicates', () => {
  const healthyCdp = { ok: true, port: 9222, value: { url: 'http://127.0.0.1:5173/c/1', viewport: { innerWidth: 1280, innerHeight: 800, devicePixelRatio: 2 },
    selectors: [{ selector: '#agy-ov-digest-card', matchCount: 1, matches: [{ index: 0, tag: 'section', id: 'agy-ov-digest-card', classes: ['ag-ov-card'],
    visible: true, zeroBox: false, rect: { left: 960, top: 200, right: 1240, bottom: 360, width: 280, height: 160 }, textPreview: '工作区整理 可归档过期对话 2 可清理工作树 1',
    truncatedChildren: [], duplicateTextBlocks: [] }] }] } };
  const okRes = evaluateProbeResult({ selectors: ['#agy-ov-digest-card'], cdpResult: healthyCdp, expectTexts: ['可归档过期对话', '可清理工作树'], forbidTexts: ['NaN',
    'undefined'], failOnTruncation: true, failOnDuplicate: true });
  expectFields(okRes, { ok: true, found: true, failures: [] });
  const missingRes = evaluateProbeResult({ selectors: ['#agy-ov-digest-card'], cdpResult: { ok: true, port: 9222, value: { url: 'http://127.0.0.1:5173/',
    viewport: { innerWidth: 1280, innerHeight: 800, devicePixelRatio: 1 }, selectors: [{ selector: '#agy-ov-digest-card', matchCount: 0, matches: [] }] } } });
  expectFields(missingRes, { ok: false, found: false }); ok(missingRes.failures.includes('selector_not_found(#agy-ov-digest-card)'));
  const textFail = evaluateProbeResult({ selectors: ['#agy-ov-digest-card'], cdpResult: healthyCdp, expectTexts: ['不存在的文案'], forbidTexts: ['可清理工作树'] });
  expectFields(textFail, { ok: false, found: true }); ok(textFail.failures.some((f) => f.includes('expect_text_missing(不存在的文案)')));
  ok(textFail.failures.some((f) => f.includes('forbid_text_present(可清理工作树)')));
  const truncCdp = { ok: true, port: 9222, value: { url: 'http://127.0.0.1:5173/', viewport: { innerWidth: 1280, innerHeight: 800, devicePixelRatio: 2 },
    selectors: [{ selector: '#agy-ov-digest-card', matchCount: 2, matches: [{ index: 0, visible: true, zeroBox: false, rect: { left: 960, top: 200, right: 1240,
    bottom: 320, width: 280, height: 120 }, textPreview: '可归档过期对话', truncatedChildren: [{ tag: 'span', id: '', classes: ['agy-digest-lbl'], text: '可归档过期对话',
    scrollWidth: 98, clientWidth: 18 }], duplicateTextBlocks: [] }, { index: 1, visible: false, zeroBox: true, rect: { left: 0, top: 0, right: 0, bottom: 0,
    width: 0, height: 0 }, textPreview: '', truncatedChildren: [], duplicateTextBlocks: [] }] }] } };
  const truncFail = evaluateProbeResult({ selectors: ['#agy-ov-digest-card'], cdpResult: truncCdp, failOnTruncation: true });
  equal(truncFail.ok, false); ok(truncFail.failures.some((f) => f.startsWith('truncated_text(#agy-ov-digest-card[0]')));
  ok(truncFail.failures.includes('zero_box(#agy-ov-digest-card[1])'));
  const dupCdp = { ok: true, port: 9222, value: { url: 'http://127.0.0.1:5173/c/2', viewport: { innerWidth: 1280, innerHeight: 800, devicePixelRatio: 2 },
    selectors: [{ selector: '#agy-handoff-lineage-bar', matchCount: 1, matches: [{ index: 0, visible: true, zeroBox: false, rect: { left: 260, top: 640,
    right: 1020, bottom: 720, width: 760, height: 80 }, textPreview: '交接上下文', truncatedChildren: [], duplicateTextBlocks: [{
    text: 'Turn 1 user prompt was accidentally double pasted into DOM', count: 2, tags: ['p', 'p'] }] }] }] } };
  const dupFail = evaluateProbeResult({ selectors: ['#agy-handoff-lineage-bar'], cdpResult: dupCdp, failOnDuplicate: true });
  equal(dupFail.ok, false); ok(dupFail.failures.some((f) => f.startsWith('duplicate_text(#agy-handoff-lineage-bar[0]')));
  const cdpFail = evaluateProbeResult({ selectors: ['#agy-ov-digest-card'], cdpResult: { ok: false, port: 0, error: 'DevToolsActivePort missing' } });
  expectFields(cdpFail, { ok: false, found: false }); ok(cdpFail.failures[0].startsWith('cdp_probe_failed('));
});

test('runLiveProbe writes real PNG bytes with clamped --clip rect on happy path and full-window fallback when selector is missing', async () => {
  const tmpDir = makeTempDir();
  try {
    const clipOut = join(tmpDir, 'nested', 'dir', 'overview-clip.png'), capturedCalls = [];
    const reportHappy = await runLiveProbe({ features: ['overview'], outPath: clipOut, clip: true, expectTexts: ['今日用量'], failOnTruncation: true,
      evaluateCdpFn: async () => ({ ok: true, port: 9225, value: { url: 'http://127.0.0.1:5173/c/live', viewport: { innerWidth: 1000, innerHeight: 700,
      devicePixelRatio: 2 }, selectors: [{ selector: '[data-testid="overview-panel"]', matchCount: 1, matches: [{ index: 0, visible: true, zeroBox: false, rect: {
      left: 6, top: 10, right: 995, bottom: 210, width: 989, height: 200 }, textPreview: '今日用量 2', truncatedChildren: [], duplicateTextBlocks: [] }] }] } }),
      captureScreenshotFn: async (opts) => {
      capturedCalls.push(opts);
      return { ok: true, port: opts.port, dataBase64: SAMPLE_PNG_BASE64, bytes: SAMPLE_PNG_BYTES.byteLength };
    } });
    expectFields(reportHappy, { ok: true, found: true }); equal(capturedCalls.length, 1);
    deepEqual(capturedCalls[0].clip, { x: 0, y: 0, width: 1000, height: 226, scale: 1 }); expectFields(reportHappy.screenshot, { ok: true, clipped: true });
    equal(reportHappy.screenshot?.bytes, SAMPLE_PNG_BYTES.byteLength); ok(fs.existsSync(clipOut));
    const diskBytes = fs.readFileSync(clipOut); deepEqual(diskBytes, SAMPLE_PNG_BYTES); equal(diskBytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    const missOut = join(tmpDir, 'missing-fallback.png'), missCalls = [];
    const reportMissing = await runLiveProbe({ features: ['autonomy'], outPath: missOut, clip: true, evaluateCdpFn: async () => ({ ok: true, port: 9225, value: {
      url: 'http://127.0.0.1:5173/c/live', viewport: { innerWidth: 1000, innerHeight: 700, devicePixelRatio: 2 }, selectors: [{ selector: '#agy-autonomy-pill',
      matchCount: 0, matches: [] }] } }), captureScreenshotFn: async (opts) => {
      missCalls.push(opts);
      return { ok: true, port: opts.port, dataBase64: SAMPLE_PNG_BASE64, bytes: SAMPLE_PNG_BYTES.byteLength };
    } });
    expectFields(reportMissing, { ok: false, found: false }); ok(reportMissing.failures.includes('selector_not_found(#agy-autonomy-pill)'));
    equal(missCalls.length, 1); equal(missCalls[0].clip, null); expectFields(reportMissing.screenshot, { ok: true, clipped: false });
    deepEqual(fs.readFileSync(missOut), SAMPLE_PNG_BYTES);
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
});

test('runCdpMethodOnAntigravityPage and captureAntigravityScreenshot work with stubbed fetch and fake WebSocket', async () => {
  const pages = [{ type: 'page', url: 'devtools://devtools/bundled/inspector.html', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/dt' }, { type: 'page',
    url: 'http://127.0.0.1:5173/c/test', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/app' }];
  const { FakeWebSocket: ShotWS, sentMessages: shotSent, closedSockets: shotClosed } = makeFakeWebSocket({ replyPayload: { result: {
    data: SAMPLE_PNG_BASE64 } } });
  const shot = await captureAntigravityScreenshot({ port: 9222, timeoutMs: 1000, format: 'png', clip: { x: 10, y: 20, width: 300, height: 150, scale: 1 },
    fetchImpl: makeFakeFetch(pages), WebSocketImpl: ShotWS });
  expectFields(shot, { ok: true, port: 9222 }); equal(shot.dataBase64, SAMPLE_PNG_BASE64); equal(shot.bytes, SAMPLE_PNG_BYTES.byteLength);
  equal(shotSent.length, 1); equal(shotSent[0].method, 'Page.captureScreenshot');
  deepEqual(shotSent[0].params, { format: 'png', clip: { x: 10, y: 20, width: 300, height: 150, scale: 1 } });
  equal(shotClosed.length, 1);
  const { FakeWebSocket: EmptyWS } = makeFakeWebSocket({ replyPayload: { result: { data: '' } } });
  const emptyShot = await captureAntigravityScreenshot({ port: 9222, fetchImpl: makeFakeFetch(pages), WebSocketImpl: EmptyWS });
  equal(emptyShot.ok, false); match(emptyShot.error, /empty image data/i);
  const { FakeWebSocket: GenericWS, sentMessages: genericSent } = makeFakeWebSocket({ replyPayload: (msg) => msg.method === 'Runtime.evaluate' ? { result: {
    result: { value: { ping: 42 } } } } : { result: { layoutViewport: { clientWidth: 1280 } } } });
  const metrics = await runCdpMethodOnAntigravityPage('Page.getLayoutMetrics', {}, { port: 9222, fetchImpl: makeFakeFetch(pages), WebSocketImpl: GenericWS });
  equal(metrics.ok, true); equal(metrics.result?.layoutViewport?.clientWidth, 1280); equal(genericSent[0].method, 'Page.getLayoutMetrics');
  const evalRes = await evaluateOnAntigravityPage('({ ping: 42 })', { port: 9222, fetchImpl: makeFakeFetch(pages), WebSocketImpl: GenericWS });
  expectFields(evalRes, { ok: true, value: { ping: 42 } });
  const { FakeWebSocket: CloseWS } = makeFakeWebSocket({ mode: 'close' });
  const closeRes = await captureAntigravityScreenshot({ port: 9222, fetchImpl: makeFakeFetch(pages), WebSocketImpl: CloseWS });
  equal(closeRes.ok, false); match(closeRes.error, /closed before Page\.captureScreenshot completed/);
  const { FakeWebSocket: ExcWS } = makeFakeWebSocket({ replyPayload: { result: { exceptionDetails: { text: 'Uncaught ReferenceError' } } } });
  const excRes = await evaluateOnAntigravityPage('missingVar', { port: 9222, fetchImpl: makeFakeFetch(pages), WebSocketImpl: ExcWS });
  expectFields(excRes, { ok: false, error: 'Uncaught ReferenceError' });
  const { FakeWebSocket: SilentWS, closedSockets: silentClosed } = makeFakeWebSocket({ mode: 'silent' });
  const toRes = await evaluateOnAntigravityPage('new Promise(() => {})', { port: 9222, timeoutMs: 40, fetchImpl: makeFakeFetch(pages), WebSocketImpl: SilentWS });
  equal(toRes.ok, false); match(toRes.error, /Runtime\.evaluate timed out after 40ms/); equal(silentClosed.length, 1);
});

test('probe-live CLI exits 1 with clean JSON stdout when invoked with unknown feature or no selectors', () => {
  const cliPath = join(REPO, 'studio', 'probe-live.mjs');
  for (const [args, expectedFailure] of [[['--feature', 'bogus'], 'unknown_feature(bogus)'], [[], 'no_selectors_specified']]) {
    let failed = false;
    try { execFileSync(process.execPath, [cliPath, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); } catch (err) {
      failed = true; equal(err.status, 1);
      const parsed = JSON.parse(String(err.stdout || '')); expectFields(parsed, { ok: false, failures: [expectedFailure] });
    }
    equal(failed, true);
  }
});
