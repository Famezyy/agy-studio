import { deepEqual, equal, ok, rejects, throws, match } from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path, { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { makeTempDir } from '../helpers/tmp.mjs';
import { createMockHttpServer } from '../helpers/daemon.mjs';

const ensureDir = dir => fs.mkdirSync(dir, { recursive: true });
function expectFields(actual, expected) { for (const [key, value] of Object.entries(expected)) deepEqual(actual[key], value, key); }
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { VALUE_TAKING_PROXY_FLAGS, canStartCdpBootstrap, decideBootstrapAutoRelaunchAction, execFileResult, filterLaunchExtraArgs, hasRecentConversationWalActivity,
  removeFileQuietly, sleep, startCdpBootstrapLoop, waitForCdpRelaunchReady, waitPortAndSync } = await import('../../core/daemon/cdp-bootstrap-shared.mjs');
const { HOST_IDENTITY_PROBE_EXPR, attachTarget, fetchTargets, getOriginKey, isAllowedOrigin,
  isAntigravityFallbackPort } = await import('../../core/daemon/cdp-attach.mjs');
const { attachedTargets, runtimeState, skippedNonHostTargets, targetThemeModes } = await import('../../core/daemon/env.mjs');
const { rebuildBundleIfNeeded } = await import('../../core/daemon/prefs-bundle.mjs');
const winSvc = await import('../../core/daemon/win-service.mjs');
function waitFor(pred, timeoutMs = 2000, stepMs = 10) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const check = () => {
      try { if (pred()) return resolve(); } catch (err) { return reject(err); }
      if (Date.now() >= deadline) return reject(new Error('waitFor_timeout'));
      setTimeout(check, stepMs);
    };
    check();
  });
}

function buildAsarBuffer(headerObj, payloadBuf = Buffer.alloc(0)) {
  const jsonBuf = Buffer.from(JSON.stringify(headerObj), 'utf8'), paddedJsonLen = Math.ceil(jsonBuf.length / 4) * 4;
  const headerPickleSize = 8 + paddedJsonLen, header = Buffer.alloc(16 + paddedJsonLen); header.writeUInt32LE(4, 0); header.writeUInt32LE(headerPickleSize, 4);
  header.writeUInt32LE(headerPickleSize - 4, 8); header.writeUInt32LE(jsonBuf.length, 12); jsonBuf.copy(header, 16);
  return Buffer.concat([header, payloadBuf]);
}

function createFakeFs(initialFiles = {}) {
  const files = new Map(), dirs = new Set();
  for (const [k, v] of Object.entries(initialFiles)) { files.set(k, v); }
  return { files, dirs, existsSync(p) { return files.has(p) || dirs.has(p); }, mkdirSync(p) { dirs.add(p);
  }, writeFileSync(p, content) { files.set(p, Buffer.isBuffer(content) ? content : String(content)); }, readFileSync(p) {
    if (!files.has(p)) { const err = new Error(`ENOENT: ${p}`); err.code = 'ENOENT'; throw err; }
    const val = files.get(p);
    return Buffer.isBuffer(val) ? val.toString('utf8') : val;
  }, rmSync(p) { files.delete(p); dirs.delete(p); }, readdirSync(p) {
    const prefix = p.endsWith('\\') || p.endsWith('/') ? p : `${p}\\`, names = new Set();
    for (const k of [...files.keys(), ...dirs]) {
      if (k.startsWith(prefix)) { const rest = k.slice(prefix.length).split(/[\\/]/)[0]; if (rest) names.add(rest); }
    }
    return [...names].map((name) => ({ name, isDirectory: () => true }));
  } };
}
class FakeCdpSocket extends EventTarget {
  static OPEN = 1;
  static CLOSED = 3;
  constructor(url, behavior = {}) {
    super(); this.url = url; this.readyState = 0; this.sent = []; this.closedCount = 0; this._behavior = behavior;
    if (behavior.throwOnCtor) { throw new Error('ctor_failed'); }
    if (behavior.emitErrorBeforeOpen) { queueMicrotask(() => this.dispatchEvent(new Event('error')));
    } else if (behavior.emitCloseBeforeOpen) { queueMicrotask(() => this.dispatchEvent(new Event('close'))); } else if (!behavior.hangOpen) {
      queueMicrotask(() => {
        if (this.readyState === FakeCdpSocket.CLOSED) return;
        this.readyState = FakeCdpSocket.OPEN; this.dispatchEvent(new Event('open'));
      });
    }
  }
  emitEvent(method, params) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ method, params }) })); }
  emitRaw(data) { this.dispatchEvent(new MessageEvent('message', { data })); }
  send(raw) {
    if (this._behavior.throwOnSend) throw new Error('send_failed');
    const msg = JSON.parse(raw); this.sent.push(msg);
    const reply = (result = {}, extra = {}) => { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id: msg.id, result, ...extra }) })); };
    if (typeof this._behavior.onSend === 'function') { this._behavior.onSend(msg, reply, this); return; }
    queueMicrotask(() => {
      if (msg.method === 'Page.getFrameTree') { reply({ frameTree: { frame: { id: 'f-main' } } }); } else if (msg.method === 'Runtime.enable') {
        this.emitEvent('Runtime.executionContextCreated', { context: { id: 10, origin: 'https://127.0.0.1:60000', auxData: { frameId: 'f-main',
          isDefault: true } } });
        reply({});
      } else if (msg.method === 'Runtime.evaluate' && String(msg.params?.expression).includes("return 'swarm'")) { reply({ result: { value: 'host' } });
      } else if (msg.method === 'Page.addScriptToEvaluateOnNewDocument') { reply({ identifier: `doc-${msg.id}` }); } else { reply({ result: { value: 'dark' } }); }
    });
  }
  close() {
    if (this.readyState === FakeCdpSocket.CLOSED) return;
    this.readyState = FakeCdpSocket.CLOSED; this.closedCount += 1; this.dispatchEvent(new Event('close'));
  }
}

test('cdp-bootstrap-shared: helpers, filterLaunchExtraArgs, WAL activity & decision table', async (t) => {
  const dir = makeTempDir('agy-cdp-shared-', t), existingFile = join(dir, 'workspace-file.txt'); fs.writeFileSync(existingFile, 'ok'); await sleep(1);
  removeFileQuietly(join(dir, 'nonexistent-file'));
  const rmTarget = join(dir, 'to-remove.tmp'); fs.writeFileSync(rmTarget, 'bye'); removeFileQuietly(rmTarget); equal(fs.existsSync(rmTarget), false);
  const okExec = await execFileResult(process.execPath, ['-e', 'process.stdout.write("pong")'], { timeout: 5000 });
  expectFields(okExec, { err: null, stdout: 'pong' });
  const badExec = await execFileResult(process.execPath, ['-e', 'process.exit(2)'], { timeout: 5000 }); ok(badExec.err);
  equal(canStartCdpBootstrap('darwin', { currentPlatform: 'darwin', runOnce: false, noCdpBootstrap: false }), true);
  equal(canStartCdpBootstrap('win32', { currentPlatform: 'darwin', runOnce: false, noCdpBootstrap: false }), false);
  equal(canStartCdpBootstrap('darwin', { currentPlatform: 'darwin', runOnce: true, noCdpBootstrap: false }), false);
  equal(canStartCdpBootstrap('darwin', { currentPlatform: 'darwin', runOnce: false, noCdpBootstrap: true }), false);
  equal(VALUE_TAKING_PROXY_FLAGS.has('--proxy-server'), true);
  const parsed = filterLaunchExtraArgs(['', '-psn_0_12345', '--remote-debugging-port=9222', '--remote-debugging-port', '9333', '--proxy-server',
    'http://127.0.0.1:7890', '--proxy-bypass-list', '--disable-gpu', existingFile, 'unknown-bare-token'], { skipMacPsn: true });
  expectFields(parsed, { extraArgs: ['--proxy-server', 'http://127.0.0.1:7890', '--proxy-bypass-list', '--disable-gpu', existingFile], hasCustomProfile: false,
    hasAmbiguousArgs: true });
  const winParsed = filterLaunchExtraArgs(['--REMOTE-DEBUGGING-PORT=0', '--USER-DATA-DIR=C:\\Prof', '--PROXY-PAC-URL', 'http://127.0.0.1/pac'], {
    caseInsensitive: true });
  expectFields(winParsed, { hasCustomProfile: true, extraArgs: ['--PROXY-PAC-URL', 'http://127.0.0.1/pac'] });
  const convDir = join(dir, 'conversations'); equal(hasRecentConversationWalActivity(convDir, 5000), false); ensureDir(convDir);
  fs.writeFileSync(join(convDir, 'ignore.txt'), 'abc'); fs.writeFileSync(join(convDir, 'empty.db-wal'), '');
  equal(hasRecentConversationWalActivity(convDir, 5000), false);
  const walFile = join(convDir, 'active.db-wal'); fs.writeFileSync(walFile, 'wal-bytes');
  const oldTime = new Date(Date.now() - 60000); fs.utimesSync(walFile, oldTime, oldTime); equal(hasRecentConversationWalActivity(convDir, 5000), false);
  const freshTime = new Date(); fs.utimesSync(walFile, freshTime, freshTime); equal(hasRecentConversationWalActivity(convDir, 5000), true);
  deepEqual(decideBootstrapAutoRelaunchAction({ enabled: false }), { action: 'skip_poll', delayMs: 15000, reason: 'disabled' });
  deepEqual(decideBootstrapAutoRelaunchAction({ attachedCount: 1 }), { action: 'skip_poll', delayMs: 15000, reason: 'already_attached' });
  deepEqual(decideBootstrapAutoRelaunchAction({ autoRelaunch: false, port: 0 }), { action: 'skip_poll', delayMs: 6000, reason: 'auto_relaunch_disabled_no_port' });
  deepEqual(decideBootstrapAutoRelaunchAction({ autoRelaunch: true, port: 0 }), { action: 'probe', delayMs: null, reason: 'ready' });
  deepEqual(decideBootstrapAutoRelaunchAction({ port: 9222, procs: [{ hasCdp: true }] }), { action: 'attach', delayMs: null, reason: 'cdp_ready' });
  deepEqual(decideBootstrapAutoRelaunchAction({ port: 0, procs: [{ hasCdp: true }] }), { action: 'noop', delayMs: null, reason: 'cdp_present' });
  deepEqual(decideBootstrapAutoRelaunchAction({ autoRelaunch: false, port: 9222, procs: [{ hasCdp: false }] }), { action: 'skip_relaunch', delayMs: 6000,
    reason: 'auto_relaunch_disabled' });
  deepEqual(decideBootstrapAutoRelaunchAction({ autoRelaunch: true, port: 0, procs: [{ hasCdp: false }] }), { action: 'check_relaunch', delayMs: null,
    reason: 'relaunch_eligible' });
});

test('cdp-bootstrap-shared: waitForCdpRelaunchReady & waitPortAndSync cover all branches deterministically', async (t) => {
  const dir = makeTempDir('agy-cdp-wait-', t), prevSyncFn = runtimeState.syncFn; t.after(() => { runtimeState.syncFn = prevSyncFn; });
  let clock = 1000;
  const sleepClock = async (ms) => { clock += ms; };
  const exitTimeoutRes = await waitForCdpRelaunchReady({ targetPid: 999, isProcessAlive: () => true, listMainProcs: async () => [], hasLock: () => false,
    onLockFree: async () => ({ relaunched: true }), onLockTimeout: async () => ({ relaunched: false }), nowFn: () => clock, sleepFn: sleepClock,
    exitTimeoutMs: 250, pollMs: 100 });
  deepEqual(exitTimeoutRes, { relaunched: false, reason: 'exit_timeout' });
  let aliveTicks = 0;
  const replacedRes = await waitForCdpRelaunchReady({ targetPid: 999, isProcessAlive: () => ++aliveTicks < 2, listMainProcs: async () => [{ pid: 1001 }],
    hasLock: () => false, onLockFree: async () => ({ relaunched: true }), onLockTimeout: async () => ({ relaunched: false }), nowFn: () => clock,
    sleepFn: sleepClock, initialSettleMs: 50 });
  deepEqual(replacedRes, { relaunched: false, reason: 'replaced_by_other_instance' });
  let lockTicks = 0;
  const freeRes = await waitForCdpRelaunchReady({ targetPid: 999, isProcessAlive: () => false, listMainProcs: async () => [], hasLock: () => ++lockTicks < 2,
    onLockFree: async () => ({ relaunched: true, via: 'free' }), onLockTimeout: async () => ({ relaunched: false }), nowFn: () => clock, sleepFn: sleepClock,
    initialSettleMs: 0 });
  deepEqual(freeRes, { relaunched: true, via: 'free' });
  const lockTimeoutRes = await waitForCdpRelaunchReady({ targetPid: 999, isProcessAlive: () => false, listMainProcs: async () => [], hasLock: () => true,
    onLockFree: async () => ({ relaunched: true }), onLockTimeout: async () => ({ relaunched: false, reason: 'lock_timeout' }), nowFn: () => clock,
    sleepFn: sleepClock, lockTimeoutMs: 200, pollMs: 100 });
  deepEqual(lockTimeoutRes, { relaunched: false, reason: 'lock_timeout' });
  const portFile = join(dir, 'DevToolsActivePort');
  let syncCalls = 0; runtimeState.syncFn = async () => { syncCalls += 1; }; waitPortAndSync(portFile, 50, 15);
  setTimeout(() => fs.writeFileSync(portFile, '9222\n/devtools/browser/abc\n'), 15); await waitFor(() => syncCalls >= 1, 2000, 10); equal(syncCalls, 1);
  waitPortAndSync(portFile, 2, 10); equal(syncCalls, 2); waitPortAndSync(join(dir, 'missing-port'), 0, 10); equal(syncCalls, 2);
});

test('cdp-bootstrap-shared: startCdpBootstrapLoop recovers busy=false after async rejection & sync throw and covers relaunch flows', async (t) => {
  const dir = makeTempDir('agy-cdp-loop-', t), convDir = join(dir, 'conversations'); ensureDir(convDir);
  const intentFile = join(dir, 'relaunch-intent.json'), portFile = join(dir, 'DevToolsActivePort');
  const prevSyncFn = runtimeState.syncFn, prevShuttingDown = runtimeState.shuttingDown;
  const prevActiveRelaunch = runtimeState.activeRelaunchPromise, loops = [];
  t.after(() => {
    for (const l of loops) l?.stop?.();
    runtimeState.syncFn = prevSyncFn; runtimeState.shuttingDown = prevShuttingDown; runtimeState.activeRelaunchPromise = prevActiveRelaunch;
    runtimeState.wakeTestBootstrap = null; attachedTargets.clear();
  });
  runtimeState.shuttingDown = false; attachedTargets.clear();
  equal(startCdpBootstrapLoop({ platform: 'win32', currentPlatform: 'darwin', portFile, queryMainProcs: async () => [], emptyDelays: [10, 20, 30],
    activePollDelayMs: 10, getYoungCandidateDelay: () => null, prepareCandidate: async () => ({}), stopProcess: async () => true, waitAndRelaunch: async () => ({
    relaunched: true }) }), null);
  let pollCount = 0;
  let syncCalls = 0; runtimeState.syncFn = async () => { syncCalls += 1; };
  let clock = 100_000;
  const loop1 = startCdpBootstrapLoop({ platform: 'darwin', currentPlatform: 'darwin', portFile, intentFile, conversationsDir: convDir, nowFn: () => clock,
    activeConfigFn: () => ({ enabled: true, autoRelaunch: true }), rebuildBundleFn: () => {}, readPortFn: () => 9222, emptyDelays: [10, 15, 20],
    activePollDelayMs: 10, wakeRuntimeKey: 'wakeTestBootstrap', queryMainProcs: () => {
    pollCount += 1;
    if (pollCount === 1) return Promise.reject(new Error('transient_ps_failure'));
    if (pollCount === 2) throw new Error('sync_ps_failure');
    if (pollCount <= 7) return Promise.resolve([]);
    return Promise.resolve([{ pid: 500, hasCdp: true, age: 5 }]);
  }, getYoungCandidateDelay: () => null, prepareCandidate: async () => ({}), stopProcess: async () => true, waitAndRelaunch: async () => ({ relaunched: true }) });
  loops.push(loop1); await waitFor(() => pollCount >= 8 && syncCalls >= 1, 2000, 10);
  ok(pollCount >= 8, `loop must recover from both async reject & sync throw (polls=${pollCount})`); ok(syncCalls >= 1);
  equal(typeof runtimeState.wakeTestBootstrap, 'function'); runtimeState.wakeTestBootstrap(); loop1.stop(); equal(runtimeState.wakeTestBootstrap, null);
  fs.writeFileSync(intentFile, JSON.stringify({ platform: 'win32', startedAt: clock - 1000, extraArgs: ['--flag'] }));
  const recovered = [], stopFailedPids = [], relaunchedPids = [];
  let step = 0;
  let cfgState = { enabled: true, autoRelaunch: true };
  const walPath = join(convDir, 'recent.db-wal'); fs.writeFileSync(walPath, 'active-wal');
  const loop2 = startCdpBootstrapLoop({ platform: 'win32', currentPlatform: 'win32', portFile, intentFile, conversationsDir: convDir, nowFn: () => clock,
    activeConfigFn: () => cfgState, rebuildBundleFn: () => {}, readPortFn: () => 0, matchIntent: (intent) => intent.platform === 'win32',
    recoverIntent: async (intent, extraArgs) => { recovered.push({ intent, extraArgs });
  }, emptyDelays: [5, 5, 5], activePollDelayMs: 5, wakeRuntimeKey: 'wakeTestBootstrap', queryMainProcs: async () => {
    if (recovered.length === 0) return [];
    step += 1; clock += 3000;
    if (step === 1) return [{ pid: 101, hasCdp: false, age: 40 }];
    if (step === 2) return [{ pid: 102, hasCdp: false, age: 5, hasCustomProfile: true }];
    if (step === 3) return [{ pid: 103, hasCdp: false, age: 1 }];
    if (step === 4) return [{ pid: 104, hasCdp: false, age: 20 }];
    if (step === 5) {
      fs.rmSync(walPath, { force: true });
      return [{ pid: 105, hasCdp: false, age: 5, extraArgs: ['--a'] }];
    }
    if (step === 6) return [{ pid: 106, hasCdp: false, age: 5 }];
    if (step === 7) return [{ pid: 107, hasCdp: false, age: 5 }];
    cfgState = { enabled: false, autoRelaunch: false };
    return [];
  }, getYoungCandidateDelay: (age) => (age < 2 ? 10 : null), prepareCandidate: async (cand, extraArgs) => ({ logDetail: `age=${cand.age}s`, intentPayload: {
    platform: 'win32', targetPid: cand.pid, extraArgs } }), stopProcess: async (pid) => { clock += 3000; return pid !== 105;
  }, onStopFailed: (pid) => stopFailedPids.push(pid), waitAndRelaunch: async ({ targetPid, isProcessAlive }) => {
    clock += targetPid === 107 ? 50000 : 3000; equal(isProcessAlive(process.pid), true); equal(isProcessAlive(99999999), false); relaunchedPids.push(targetPid);
    return targetPid === 106 ? { relaunched: false, reason: 'lock_timeout' } : { relaunched: true };
  } });
  loops.push(loop2);
  await waitFor(() => { if (step >= 8 && relaunchedPids.includes(107)) return true; runtimeState.wakeTestBootstrap?.(); return false; }, 5000, 15);
  loop2.stop(); equal(recovered.length, 1); deepEqual(recovered[0].extraArgs, ['--flag']); deepEqual(stopFailedPids, [105]); deepEqual(relaunchedPids, [106, 107]);
  equal(fs.existsSync(intentFile), false);
});

test('cdp-attach: origin guards, HOST_IDENTITY_PROBE_EXPR, fetchTargets & isAntigravityFallbackPort', async (t) => {
  for (const [input, expected] of [['', false], ['about:blank', false], ['plugin://swarm--123', true], ['vscode-file://vscode-app/index.html', true], [
    'file:///Applications/Antigravity.app/Contents/index.html', true], ['file:///C:/antigravity/resources/workbench.html', true]]) equal(isAllowedOrigin(input),
    expected);
  for (const [input, expected] of [['file:///tmp/jetski', true], ['file:///etc/passwd', false], ['http://127.0.0.1:9222/index.html', true], [
    'https://localhost:3000/c/abc', true], ['https://example.com/', false], ['not a url', false]]) equal(isAllowedOrigin(input), expected);
  equal(getOriginKey('https://127.0.0.1:9222/path?x=1'), 'https://127.0.0.1:9222'); equal(getOriginKey('not-a-url'), 'not-a-url');
  const runProbe = (ctx) => vm.runInNewContext(HOST_IDENTITY_PROBE_EXPR, ctx);
  for (const [input, expected] of [[{ window: { location: { protocol: 'plugin:', hostname: 'swarm--abc' } } }, 'swarm'], [{ window: { location: {
    protocol: 'vscode-file:' } } }, 'host'], [{ window: { location: { protocol: 'file:', href: 'file:///Applications/Antigravity.app/index.html' } } }, 'host'], [{
    window: { location: { protocol: 'http:' } }, navigator: { userAgent: 'Mozilla/5.0 Chrome/120' }, document: { readyState: 'complete' } }, 'non_host']]) equal(
    runProbe(input), expected);
  const winHost = { location: { protocol: 'http:' } };
  const en = Object.freeze({ getZoomLevel: Object.keys, setTitleBarOverlay: Math.max, openExternal: Date.now });
  Object.defineProperty(winHost, 'electronNative', { value: en, writable: false, configurable: false });
  equal(runProbe({ window: winHost, navigator: { userAgent: 'Electron/33.0' }, document: { readyState: 'complete' } }), 'host');
  equal(runProbe({ window: { location: { protocol: 'http:' } }, navigator: { userAgent: 'Electron/33.0' }, document: { readyState: 'loading' } }), 'loading');
  let mode = 'antigravity';
  const { port } = await createMockHttpServer(t, (req, res) => {
    if (req.url === '/json/list') {
      if (mode === 'err') { res.writeHead(500); return res.end('err'); }
      if (mode === 'non-array') { res.writeHead(200); return res.end('{"not":"array"}'); }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify([{ id: 'p1', type: 'page', url: 'https://127.0.0.1:1/' }]));
    }
    if (req.url === '/json/version') {
      if (mode === 'err') { res.writeHead(500); return res.end('err'); }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (mode === 'chrome') return res.end(JSON.stringify({ Browser: 'Chrome/120', 'User-Agent': 'Chrome/120' }));
      return res.end(JSON.stringify({ Browser: 'Electron/33.2', 'User-Agent': 'Antigravity/2.0' }));
    }
    res.writeHead(404); res.end();
  });
  const okList = await fetchTargets(port); equal(okList.ok, true); equal(okList.targets.length, 1); equal(await isAntigravityFallbackPort(port), true);
  mode = 'non-array'; deepEqual(await fetchTargets(port), { ok: true, targets: [] }); mode = 'chrome'; equal(await isAntigravityFallbackPort(port), false);
  mode = 'err'; deepEqual(await fetchTargets(port), { ok: false, targets: [] }); equal(await isAntigravityFallbackPort(port), false);
});

test('cdp-attach: bounded reverifyAfterNavigation retries, timer cleanup, and idempotent onHostTargetClosed', async (t) => {
  rebuildBundleIfNeeded();
  const prevClosed = runtimeState.onHostTargetClosed, prevInjected = runtimeState.onHostTargetInjected;
  const prevWake = runtimeState.wakeMacBootstrap;
  t.after(() => {
    runtimeState.onHostTargetClosed = prevClosed; runtimeState.onHostTargetInjected = prevInjected; runtimeState.wakeMacBootstrap = prevWake;
    for (const [, e] of attachedTargets.entries()) { try { e.ws.close(); } catch {} }
    attachedTargets.clear(); skippedNonHostTargets.clear(); targetThemeModes.clear();
  });
  attachedTargets.clear(); skippedNonHostTargets.clear(); targetThemeModes.clear();
  let loadingProbes = 0;
  let navStarted = false;
  let closedEvents = [];
  let wakeCalls = 0; runtimeState.onHostTargetClosed = (entry) => closedEvents.push(entry.id); runtimeState.wakeMacBootstrap = () => { wakeCalls += 1; };
  const socketsA = [];
  class StuckLoadingSocket extends FakeCdpSocket {
    constructor(url) {
      super(url, { onSend(msg, reply, sock) {
        queueMicrotask(() => {
          if (msg.method === 'Page.getFrameTree') reply({ frameTree: { frame: { id: 'f-1' } } }); else if (msg.method === 'Runtime.enable') {
            sock.emitEvent('Runtime.executionContextCreated', { context: { id: 1, origin: 'https://127.0.0.1:60000', auxData: { frameId: 'f-1',
              isDefault: true } } });
            reply({});
          } else if (msg.method === 'Runtime.evaluate' && String(msg.params?.expression).includes("return 'swarm'")) {
            if (navStarted) { loadingProbes += 1; reply({ result: { value: 'loading' } }); } else { reply({ result: { value: 'host' } }); }
          } else { reply({ result: { value: 'dark' } }); }
        });
      } });
      socketsA.push(this);
    }
  }
  const pageA = { id: 'page-stuck-loading', type: 'page', url: 'https://127.0.0.1:60000/c/11111111-1111-1111-1111-111111111111',
    webSocketDebuggerUrl: 'ws://localhost:60000/devtools/page/stuck' };
  await attachTarget(pageA, { conversationsDir: os.tmpdir() }, { WebSocket: StuckLoadingSocket, maxReverifyRetries: 2, reverifyNavDelayMs: 5,
    reverifyRetryDelayMs: 5, probeLoadingDelayMs: 1 });
  equal(attachedTargets.has(pageA.id), true); navStarted = true;
  socketsA[0].emitEvent('Page.frameNavigated', { frame: { id: 'f-1', url: 'https://127.0.0.1:60000/c/22222222-2222-2222-2222-222222222222' } });
  socketsA[0].emitEvent('Runtime.executionContextsCleared', {}); await waitFor(() => socketsA[0].closedCount === 1 && !attachedTargets.has(pageA.id), 1500, 10);
  equal(loadingProbes, 9, `expected bounded 9 loading probes, got ${loadingProbes}`); deepEqual(closedEvents, [pageA.id]); equal(wakeCalls, 1); await sleep(30);
  equal(loadingProbes, 9); closedEvents = [];
  const socketsB = [];
  let allowReconfirm = true;
  class ReconfirmSocket extends FakeCdpSocket {
    constructor(url) {
      super(url, { onSend(msg, reply, sock) {
        queueMicrotask(() => {
          if (msg.method === 'Page.getFrameTree') reply({ frameTree: { frame: { id: 'f-2' } } }); else if (msg.method === 'Runtime.enable') {
            sock.emitEvent('Runtime.executionContextCreated', { context: { id: 20, origin: 'https://127.0.0.1:60000', auxData: { frameId: 'f-2',
              isDefault: true } } });
            reply({});
          } else if (msg.method === 'Runtime.evaluate' && String(msg.params?.expression).includes("return 'swarm'")) { reply({ result: {
            value: allowReconfirm ? 'host' : 'non_host' } }); } else { reply({ result: { value: 'light' } }); }
        });
      } });
      socketsB.push(this);
    }
  }
  const pageB = { id: 'page-reconfirm', type: 'page', url: 'https://127.0.0.1:60000/home', webSocketDebuggerUrl: 'ws://127.0.0.1:60000/devtools/page/reconfirm' };
  await attachTarget(pageB, { conversationsDir: os.tmpdir() }, { WebSocket: ReconfirmSocket, reverifyNavDelayMs: 5, reverifyRetryDelayMs: 5,
    probeLoadingDelayMs: 1 });
  const entryB = attachedTargets.get(pageB.id); equal(entryB.hostConfirmed, true);
  socketsB[0].emitEvent('Page.frameNavigated', { frame: { id: 'f-2', url: 'https://127.0.0.1:60000/next' } }); equal(closedEvents.length, 1);
  socketsB[0].emitEvent('Runtime.executionContextCreated', { context: { id: 21, origin: 'https://127.0.0.1:60000', auxData: { frameId: 'f-2',
    isDefault: true } } });
  await waitFor(() => entryB.hostConfirmed === true && entryB.trustedContextId === 21, 1000, 5); entryB.revokeHostAuth(); socketsB[0].close();
  equal(closedEvents.length, 2);
});

test('cdp-attach: full lifecycle (inject backoff, iframe theme sync, RPC/metrics bindings, docScript coalescing, errors)', async (t) => {
  rebuildBundleIfNeeded();
  const prevInjected = runtimeState.onHostTargetInjected, prevClosed = runtimeState.onHostTargetClosed;
  t.after(() => {
    runtimeState.onHostTargetInjected = prevInjected; runtimeState.onHostTargetClosed = prevClosed;
    for (const [, e] of attachedTargets.entries()) { try { e.ws.close(); } catch {} }
    attachedTargets.clear(); skippedNonHostTargets.clear(); targetThemeModes.clear();
  });
  attachedTargets.clear(); skippedNonHostTargets.clear(); targetThemeModes.clear();
  await attachTarget({ id: 'no-ws', type: 'page', url: 'https://127.0.0.1:1/' }, {});
  await attachTarget({ id: 'ctor-err', type: 'page', url: 'https://127.0.0.1:1/', webSocketDebuggerUrl: 'ws://127.0.0.1:1/x' }, {}, {
    WebSocket: class extends FakeCdpSocket { constructor(u) { super(u, { throwOnCtor: true }); } } });
  await attachTarget({ id: 'open-timeout', type: 'page', url: 'https://127.0.0.1:1/', webSocketDebuggerUrl: 'ws://127.0.0.1:1/x' }, {}, {
    WebSocket: class extends FakeCdpSocket { constructor(u) { super(u, { hangOpen: true }); } }, openTimeoutMs: 15 });
  await attachTarget({ id: 'open-err', type: 'page', url: 'https://127.0.0.1:1/', webSocketDebuggerUrl: 'ws://127.0.0.1:1/x' }, {}, {
    WebSocket: class extends FakeCdpSocket { constructor(u) { super(u, { emitErrorBeforeOpen: true }); } } });
  await attachTarget({ id: 'non-host', type: 'page', url: 'https://127.0.0.1:1/nh', webSocketDebuggerUrl: 'ws://127.0.0.1:1/nh' }, {}, {
    WebSocket: class extends FakeCdpSocket {
    constructor(u) {
      super(u, { onSend(msg, reply) {
        queueMicrotask(() => {
          if (msg.method === 'Runtime.evaluate') reply({ result: { value: 'non_host' } }); else reply({});
        });
      } });
    }
  } });
  equal(skippedNonHostTargets.has('non-host'), true);
  await attachTarget({ id: 'init-loading', type: 'page', url: 'https://127.0.0.1:1/ld', webSocketDebuggerUrl: 'ws://127.0.0.1:1/ld' }, {}, {
    probeLoadingDelayMs: 1, WebSocket: class extends FakeCdpSocket {
    constructor(u) {
      super(u, { onSend(msg, reply) {
        queueMicrotask(() => {
          if (msg.method === 'Runtime.evaluate') reply({ result: { value: 'loading' } }); else reply({});
        });
      } });
    }
  } });
  equal(skippedNonHostTargets.has('init-loading'), false);
  let now = 50_000;
  let bundleHash = 'hash-v1';
  let failInject = false;
  let probeMounted = true;
  let injectedCount = 0; runtimeState.onHostTargetInjected = () => { injectedCount += 1; };
  const pageSockets = [];
  class RichPageSocket extends FakeCdpSocket {
    constructor(url) {
      super(url, { onSend(msg, reply, sock) {
        queueMicrotask(() => {
          if (msg.method === 'Page.getFrameTree') reply({ frameTree: { frame: { id: 'f-root' } } }); else if (msg.method === 'Runtime.enable') {
            sock.emitEvent('Runtime.executionContextCreated', { context: { id: 100, origin: 'https://127.0.0.1:60000', auxData: { frameId: 'f-root',
              isDefault: true } } });
            reply({});
          } else if (msg.method === 'Runtime.addBinding' && msg.params?.executionContextId) {
            reply({}, { error: { message: 'unsupported' } });
          } else if (msg.method === 'Page.addScriptToEvaluateOnNewDocument') { reply({ identifier: `script-${msg.id}` });
          } else if (msg.method === 'Runtime.evaluate') {
            const expr = String(msg.params?.expression || '');
            if (expr.includes("return 'swarm'")) reply({ result: { value: 'host' } });
            else if (expr === 'window.__ag_watched_cascade_id || ""') { reply({ result: { value: '33333333-3333-3333-3333-333333333333' } });
            } else if (expr.startsWith('Boolean(document.getElementById("ag-custom-fonts"))')) { reply({ result: { value: probeMounted } });
            } else if (failInject) { reply({ exceptionDetails: { text: 'syntax_boom' } }); } else { reply({ result: { value: 'dark' } }); }
          } else { reply({}); }
        });
      } });
      pageSockets.push(this);
    }
  }
  const page = { id: 'rich-page', type: 'page', url: 'https://127.0.0.1:60000/', webSocketDebuggerUrl: 'ws://127.0.0.1:60000/devtools/page/rich' };
  await attachTarget(page, { conversationsDir: os.tmpdir() }, { WebSocket: RichPageSocket, now: () => now, getBundleHash: () => bundleHash, reverifyNavDelayMs: 5,
    probeLoadingDelayMs: 1, sendTimeoutMs: 50 });
  const entry = attachedTargets.get(page.id); equal(entry.hostConfirmed, true); equal(targetThemeModes.get(page.id), 'dark'); equal(injectedCount, 1);
  const iframeSockets = [];
  class IframeSocket extends FakeCdpSocket { constructor(url) { super(url); iframeSockets.push(this); } }
  const iframe = { id: 'child-iframe', type: 'iframe', parentId: page.id, url: 'plugin://swarm--panel',
    webSocketDebuggerUrl: 'ws://127.0.0.1:60000/devtools/page/iframe' };
  await attachTarget(iframe, { conversationsDir: os.tmpdir() }, { WebSocket: IframeSocket }); equal(attachedTargets.has(iframe.id), true);
  await Promise.all([entry.updateNewDocScript(), entry.updateNewDocScript()]); ok(entry.newDocScriptId); failInject = true; equal(await entry.injectNow(), false);
  equal(entry.injectFailCount, 1); equal(entry.nextInjectRetryAt, now + 1000); await entry.checkAndInject(false); equal(entry.injectFailCount, 1);
  bundleHash = 'hash-v2'; failInject = false; await entry.checkAndInject(false); expectFields(entry, { injectFailCount: 0, injectedBundleHash: 'hash-v2' });
  probeMounted = false; await entry.checkAndInject(false); ok(injectedCount >= 3); pageSockets[0].emitRaw('{bad-json');
  pageSockets[0].emitEvent('Runtime.bindingCalled', { name: '__agSyncHostThemeMode', executionContextId: 100, payload: 'light' });
  equal(targetThemeModes.get(page.id), 'light');
  ok(iframeSockets[0].sent.some((m) => String(m.params?.expression || '').includes('__ag_set_host_theme_mode("light")')));
  pageSockets[0].emitEvent('Runtime.bindingCalled', { name: '__agProjectRpc', executionContextId: 100, payload: JSON.stringify({ reqId: 'r-unauth',
    token: 'wrong-token', action: 'daemon.status' }) });
  ok(pageSockets[0].sent.some((m) => String(m.params?.expression || '').includes('unauthorized_context')));
  pageSockets[0].emitEvent('Runtime.bindingCalled', { name: '__agProjectRpc', executionContextId: 100, payload: JSON.stringify({ reqId: 'r-ok',
    token: entry.rpcToken, action: 'unknown.noop.action' }) });
  await waitFor(() => pageSockets[0].sent.some((m) => String(m.params?.expression || '').includes('"r-ok"')), 1000, 5);
  const tapReceived = [], prevTap = runtimeState.onRemoteTapEvent; runtimeState.onRemoteTapEvent = (parsed) => tapReceived.push(parsed);
  try {
    pageSockets[0].emitEvent('Runtime.bindingCalled', { name: '__agRemoteTapEvent', executionContextId: 100, payload: '{bad-json' });
    pageSockets[0].emitEvent('Runtime.bindingCalled', { name: '__agRemoteTapEvent', executionContextId: 100, payload: JSON.stringify({ token: 'x'.repeat(
      entry.rpcToken.length), kind: 'bad' }) });
    pageSockets[0].emitEvent('Runtime.bindingCalled', { name: '__agRemoteTapEvent', executionContextId: 100, payload: JSON.stringify({ token: entry.rpcToken,
      kind: 'ok' }) });
    equal(tapReceived.length, 1); equal(tapReceived[0].kind, 'ok');
  } finally { runtimeState.onRemoteTapEvent = prevTap; }
  pageSockets[0].emitEvent('Runtime.bindingCalled', { name: '__agRequestMetrics', executionContextId: 100, payload: '44444444-4444-4444-4444-444444444444' });
  equal(entry.watchedCascadeId, '44444444-4444-4444-4444-444444444444');
  entry.lastMetricsSig = 'sig-old';
  pageSockets[0].emitEvent('Runtime.bindingCalled', { name: '__agRequestMetrics', executionContextId: 100, payload: '' });
  equal(entry.watchedCascadeId, '');
  equal(entry.lastMetricsSig, '');
  entry.updateTargetUrl('https://127.0.0.1:60000/?cascadeId=55555555-5555-5555-5555-555555555555');
  equal(entry.watchedCascadeId, '55555555-5555-5555-5555-555555555555');
  entry.lastMetricsSig = 'sig-q';
  entry.updateTargetUrl('https://127.0.0.1:60000/c/66666666-6666-6666-6666-666666666666');
  equal(entry.watchedCascadeId, '66666666-6666-6666-6666-666666666666');
  equal(entry.lastMetricsSig, '');
  entry.lastMetricsSig = 'sig-c';
  entry.updateTargetUrl('https://127.0.0.1:60000/');
  equal(entry.watchedCascadeId, '');
  equal(entry.lastMetricsSig, '');
  const iframeEntry = attachedTargets.get(iframe.id);
  const iframeSentBefore = iframeSockets[0].sent.length;
  iframeEntry.notifyCodexJobsChanged();
  equal(iframeSockets[0].sent.slice(iframeSentBefore).some((m) => m.params?.expression === 'window.__agyStudio?.onCodexJobsChanged?.()'), false);
  const pageSentBefore = pageSockets[0].sent.length;
  entry.notifyCodexJobsChanged();
  ok(pageSockets[0].sent.slice(pageSentBefore).some((m) => m.params?.expression === 'window.__agyStudio?.onCodexJobsChanged?.()'));
  entry.trustedContextId = null; equal(entry.isAuthorizedBindingCaller(100), true);
  equal(entry.isAuthorizedBindingCaller(999), false); entry.trustedContextId = 100;
  pageSockets[0].emitEvent('Runtime.executionContextDestroyed', { executionContextId: 100 }); equal(entry.hostConfirmed, false);
  pageSockets[0].emitEvent('Page.frameNavigated', { frame: { id: 'f-root', url: 'https://evil.example.com/' } });
  await waitFor(() => pageSockets[0].closedCount === 1 && skippedNonHostTargets.has(page.id), 1000, 5);
  await rejects(() => entry.send('Runtime.evaluate', {}), /ws_not_open/);
  let roProbe = 'host';
  let hangNext = false;
  let throwSend = false;
  const roSockets = [];
  class ReadOnlySocket extends FakeCdpSocket {
    constructor(url) {
      super(url, { onSend(msg, reply, sock) {
        if (hangNext) return;
        queueMicrotask(() => {
          if (msg.method === 'Page.getFrameTree') reply({ frameTree: { frame: { id: 'f-ro' } } }); else if (msg.method === 'Runtime.enable') {
            sock.emitEvent('Runtime.executionContextCreated', { context: { id: 55, origin: 'https://127.0.0.1:60000', auxData: { frameId: 'f-ro',
              isDefault: true } } });
            reply({});
          } else if (msg.method === 'Runtime.evaluate' && String(msg.params?.expression).includes("return 'swarm'")) { reply({ result: { value: roProbe } });
          } else { reply({}); }
        });
      } });
      const origSend = this.send.bind(this);
      this.send = (raw) => { if (throwSend) throw new Error('ws_write_boom'); return origSend(raw); };
      roSockets.push(this);
    }
  }
  const roPage = { id: 'ro-page', type: 'page', url: 'https://127.0.0.1:60000/ro', webSocketDebuggerUrl: 'ws://127.0.0.1:60000/devtools/page/ro' };
  await attachTarget(roPage, { conversationsDir: os.tmpdir() }, { WebSocket: ReadOnlySocket, readOnly: true, reverifyNavDelayMs: 5, probeLoadingDelayMs: 1,
    sendTimeoutMs: 25 });
  const roEntry = attachedTargets.get(roPage.id); expectFields(roEntry, { hostConfirmed: true, rpcToken: '' }); hangNext = true;
  await rejects(() => roEntry.send('Page.noop', {}, 20), /cdp_timeout:Page\.noop/); hangNext = false; throwSend = true;
  await rejects(() => roEntry.send('Page.noop', {}), /ws_write_boom/); throwSend = false; roProbe = 'non_host';
  roSockets[0].emitEvent('Page.frameNavigated', { frame: { id: 'f-ro', url: 'https://127.0.0.1:60000/other' } });
  await waitFor(() => roSockets[0].closedCount === 1 && skippedNonHostTargets.has(roPage.id), 1000, 5);
});

test('win-service: decodeVbsExpr & parseWinStartupVbs preserve literal & in Windows paths, quotes & Chr/ChrW', { skip: process.platform !== 'win32' }, () => {
  for (const [input, expected] of [['"C:\\Users\\R&D\\node.exe" & " " & Chr(34) & "A""&""B" & ChrW( 20013 ) & Chr(38)', 'C:\\Users\\R&D\\node.exe "A"&"B中&'], [
    '""', ''], ['""""', '"'], ['"a"&"b"', 'ab']]) equal(winSvc.decodeVbsExpr(input), expected);
  const nodePath = 'C:\\Users\\R&D\\Program Files\\nodejs\\node.exe';
  const daemonScript = "C:\\Users\\Tom & Jerry's\\测试🚀\\agy-studio\\core\\daemon.mjs";
  const userDir = 'C:\\Users\\A & B\\anti-claude\\user', vbs = winSvc.buildWinStartupVbs(nodePath, daemonScript, userDir);
  const parsed = winSvc.parseWinStartupVbs(vbs); deepEqual(parsed, { nodePath, scriptPath: daemonScript, userDir });
  const conhostVbs = 'sh.Run """C:\\Windows\\System32\\conhost.exe"" --headless ""C:\\R&D\\node.exe"" ""C:\\R&D\\daemon.mjs"" --user-dir ""C:\\R&D\\u""", 0, False';
  deepEqual(winSvc.parseWinStartupVbs(conhostVbs), { nodePath: 'C:\\R&D\\node.exe', scriptPath: 'C:\\R&D\\daemon.mjs', userDir: 'C:\\R&D\\u' });
  deepEqual(winSvc.parseWinStartupVbs('not a vbs file'), { nodePath: null, scriptPath: null, userDir: null });
});

test('win-service: TOCTOU ENOENT/EBUSY on pidFile does not crash inspectWinCoreDaemon or stopWinDaemonGracefully', { skip: process.platform !== 'win32' }, () => {
  const pidFile = 'C:\\Users\\R&D\\state\\daemon.pid', stopFile = 'C:\\Users\\R&D\\state\\daemon-stop.signal';
  const vbsPath = 'C:\\Users\\R&D\\Startup\\Anti-Claude-Daemon.vbs', metaFile = 'C:\\Users\\R&D\\state\\win-daemon-meta.json';
  const makeToctouFs = (code) => ({ existsSync: (p) => p === pidFile, readFileSync: () => { const err = new Error(`${code}: vanished`); err.code = code; throw err;
  }, rmSync: () => {} });
  for (const code of ['ENOENT', 'EBUSY']) {
    const info = winSvc.inspectWinCoreDaemon({ pidFile, metaFile, vbsPath, fsImpl: makeToctouFs(code), execFileSyncFn: () => { throw new Error('no task'); } });
    expectFields(info, { pid: null, running: false, installed: false });
  }
  const stopRes = winSvc.stopWinDaemonGracefully({ pidFile, stopFile, fsImpl: makeToctouFs('ENOENT'), isMatchingPidFn: () => true, sleepFn: () => {} });
  deepEqual(stopRes, { stopped: false });
});

test('win-service: ASAR parsing, Squirrel discovery, stableWinNodePath, XML, proxy reg & CIM', { skip: process.platform !== 'win32' }, (t) => {
  const dir = makeTempDir('agy-win-svc-', t); equal(winSvc.xmlEscape(`a&b<c>d"e'f`), 'a&amp;b&lt;c&gt;d&quot;e&apos;f');
  equal(winSvc.encodeUtf16LeWithBom('hi').subarray(0, 2).toString('hex'), 'fffe'); equal(winSvc.psSingleQuote("O'Reilly"), "'O''Reilly'");
  equal(winSvc.getCurrentWinUserId({ USERDOMAIN: 'CORP', USERNAME: 'alice' }), 'CORP\\alice'); equal(winSvc.getCurrentWinUserId({ USERNAME: 'bob' }), 'bob');
  ok(winSvc.getWinStartupVbsPath('C:\\Users\\u', { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }).includes('Anti-Claude-Daemon.vbs'));
  ok(winSvc.getWinShortcutPath('C:\\Users\\u', { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }).includes('.lnk'));
  const taskXml = winSvc.buildWinScheduledTaskXml({ nodePath: 'C:\\R&D\\node.exe', daemonScript: 'C:\\R&D\\core\\daemon.mjs', userDir: "C:\\R&D\\Tom's\\user",
    userId: 'CORP\\R&D' });
  deepEqual(winSvc.parseWinScheduledTaskXml(taskXml), { nodePath: 'C:\\R&D\\node.exe', scriptPath: 'C:\\R&D\\core\\daemon.mjs', userDir: "C:\\R&D\\Tom's\\user" });
  deepEqual(winSvc.parseWinScheduledTaskXml('<Task/>'), { nodePath: null, scriptPath: null, userDir: null });
  const packedPkg = Buffer.from(JSON.stringify({ name: 'antigravity', version: '2.40.1' }), 'utf8');
  const packedAsar = join(dir, 'packed.asar');
  fs.writeFileSync(packedAsar, buildAsarBuffer({ files: { 'package.json': { offset: '0', size: packedPkg.length } } }, packedPkg));
  equal(winSvc.readVersionFromAsar(packedAsar), '2.40.1');
  const unpackedAsar = join(dir, 'unpacked.asar'); fs.writeFileSync(unpackedAsar, buildAsarBuffer({ files: { 'package.json': { unpacked: true } } }));
  ensureDir(`${unpackedAsar}.unpacked`); fs.writeFileSync(join(`${unpackedAsar}.unpacked`, 'package.json'), JSON.stringify({ version: '2.41.0' }));
  equal(winSvc.readVersionFromAsar(unpackedAsar), '2.41.0');
  const badMagic = join(dir, 'bad.asar'); fs.writeFileSync(badMagic, Buffer.alloc(32, 0xff)); equal(winSvc.readVersionFromAsar(badMagic), null);
  equal(winSvc.readVersionFromAsar(join(dir, 'missing.asar')), null);
  const localDir = join(dir, 'R&D Local'), sqRoot = join(localDir, 'Antigravity');
  for (const ver of ['app-2.2.0', 'app-2.10.1']) {
    const resDir = join(sqRoot, ver, 'resources'); ensureDir(resDir); fs.writeFileSync(join(sqRoot, ver, 'Antigravity.exe'), 'mz');
    fs.writeFileSync(join(resDir, 'app.asar'), 'asar-content');
  }
  const foundExe = winSvc.findWinAntigravityDesktopExe({ home: dir, env: { LOCALAPPDATA: localDir } });
  ok(foundExe.includes('app-2.10.1'), `expected newest squirrel app-2.10.1, got ${foundExe}`);
  const fp = winSvc.getWinAntigravityFingerprint({ home: dir, env: { LOCALAPPDATA: localDir } }); equal(fp.version, '2.10.1');
  equal(winSvc.getWinAntigravityFingerprint({ home: join(dir, 'empty'), env: { LOCALAPPDATA: join(dir, 'empty') } }).asarSig, 'missing');
  equal(winSvc.stableWinNodePath('C:\\Users\\u\\AppData\\Local\\Volta\\tools\\image\\node\\22.0.0\\node.exe', { env: {
    LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }, existsSync: (p) => p.endsWith('Volta\\bin\\node.exe') }),
    'C:\\Users\\u\\AppData\\Local\\Volta\\bin\\node.exe');
  equal(winSvc.stableWinNodePath('C:\\Users\\u\\AppData\\Local\\fnm_multishells\\123\\node.exe', { env: {},
    realpathSync: () => 'C:\\Users\\u\\fnm\\node-versions\\v22\\node.exe' }), 'C:\\Users\\u\\fnm\\node-versions\\v22\\node.exe');
  equal(winSvc.stableWinNodePath('C:\\nvm\\v22\\node.exe', { env: { NVM_SYMLINK: 'C:\\Program Files\\nodejs' },
    existsSync: (p) => p === 'C:\\Program Files\\nodejs\\node.exe', realpathSync: () => 'C:\\nvm\\v22\\node.exe' }), 'C:\\Program Files\\nodejs\\node.exe');
  const multiProxy = winSvc.parseWinInternetSettingsReg(['    ProxyEnable    REG_DWORD    0x1',
    '    ProxyServer    REG_SZ    http=127.0.0.1:7890;https=127.0.0.1:7890;socks=127.0.0.1:7891',
    '    AutoConfigURL    REG_SZ    http://127.0.0.1:7890/pac.js'].join('\r\n'));
  deepEqual(multiProxy, { httpEnabled: true, httpsEnabled: true, socksEnabled: true, pacEnabled: true,
    proxyServer: 'http=127.0.0.1:7890;https=127.0.0.1:7890;socks=127.0.0.1:7891', pacUrl: 'http://127.0.0.1:7890/pac.js' });
  const globalProxy = winSvc.collectWinProxyDiagnostics({ execFileSyncFn: () => 'ProxyEnable REG_DWORD 1\nProxyServer REG_SZ 127.0.0.1:8080\n' });
  expectFields(globalProxy, { httpEnabled: true, httpsEnabled: true });
  equal(winSvc.collectWinProxyDiagnostics({ execFileSyncFn: () => { throw new Error('reg_fail'); } }), null);
  equal(winSvc.runWindowsCimCreate('cmd', 'C:\\', { spawnSyncFn: () => ({ status: 0 }) }), true);
  equal(winSvc.runWindowsCimCreate('cmd', 'C:\\', { spawnSyncFn: () => ({ status: 1 }) }), false);
});

test('win-service: ensureWinCoreDaemon, disableWinCoreDaemon, inspectWinCoreDaemon, stopWinDaemonGracefully & shortcuts', { skip: process.platform !== 'win32' }, () => {
  const base = 'C:\\Users\\R&D', pidFile = `${base}\\state\\daemon.pid`, stopFile = `${base}\\state\\daemon-stop.signal`;
  const metaFile = `${base}\\state\\win-daemon-meta.json`, vbsPath = `${base}\\Startup\\Anti-Claude-Daemon.vbs`;
  const shortcutPath = `${base}\\Programs\\Antigravity (AGY Studio).lnk`, nodePath = `${base}\\node.exe`;
  const daemonScript = `${base}\\repo\\core\\daemon.mjs`, userDir = `${base}\\user`, stateDir = `${base}\\state`;
  deepEqual(winSvc.ensureWinCoreDaemon({ noLaunchd: true }), { ok: true, skipped: 'launchd_disabled' });
  if (process.platform !== 'win32') {
    throws(() => winSvc.ensureWinStudioShortcut({ exePath: 'C:\\App\\Antigravity.exe', shortcutPath }), /Refusing to write Windows path/);
  }
  const fsMem = createFakeFs({ [nodePath]: 'bin', [daemonScript]: 'js' });
  equal(winSvc.ensureWinStudioShortcut({ exePath: '', enabled: true, fsImpl: fsMem }).ok, false);
  const scOk = winSvc.ensureWinStudioShortcut({ exePath: 'C:\\App\\Antigravity.exe', shortcutPath, fsImpl: fsMem, execFileSyncFn: () => { fsMem.writeFileSync(
    shortcutPath, 'lnk'); return ''; } });
  equal(scOk.ok, true); equal(winSvc.removeWinStudioShortcut({ shortcutPath, fsImpl: fsMem }).removed, true);
  equal(winSvc.removeWinStudioShortcut({ shortcutPath, fsImpl: fsMem }).removed, false);
  const scFail = winSvc.ensureWinStudioShortcut({ exePath: 'C:\\App\\Antigravity.exe', shortcutPath, fsImpl: fsMem,
    execFileSyncFn: () => { throw new Error('ps_blocked'); } });
  equal(scFail.ok, false); match(scFail.reason, /ps_blocked/); fsMem.writeFileSync(vbsPath, 'old-vbs');
  const schCalls = [];
  const resSch = winSvc.ensureWinCoreDaemon({ nodePath, daemonScript, userDir, stateDir, pidFile, stopFile, metaFile, vbsPath, shortcutPath, createShortcut: false,
    waitPidTimeoutMs: 50, fsImpl: fsMem, sleepFn: () => {}, isMatchingPidFn: (p) => p === 7777, execFileSyncFn: (cmd, args) => {
    schCalls.push([cmd, args[0]]);
    if (args[0] === '/Run') fsMem.writeFileSync(pidFile, '7777\n');
    return '';
  } });
  expectFields(resSch, { ok: true, mode: 'schtasks', pid: 7777 }); equal(fsMem.existsSync(vbsPath), false); ok(schCalls.some(([, op]) => op === '/Create'));
  ok(schCalls.some(([, op]) => op === '/Run'));
  const mojibakeXml = winSvc.buildWinScheduledTaskXml({ nodePath: 'C:\\Users\\\uFFFD\\node.exe', daemonScript: 'C:\\Users\\\uFFFD\\repo\\core\\daemon.mjs',
    userDir: 'C:\\Users\\\uFFFD\\user' });
  const inspectedSch = winSvc.inspectWinCoreDaemon({ pidFile, metaFile, vbsPath, fsImpl: fsMem, isMatchingPidFn: (p) => p === 7777,
    execFileSyncFn: () => mojibakeXml });
  expectFields(inspectedSch, { installed: true, mode: 'schtasks', running: true, pid: 7777 }); equal(inspectedSch.nodePath, nodePath);
  equal(inspectedSch.scriptPath, daemonScript);
  let spawnedCount = 0;
  const resVbs = winSvc.ensureWinCoreDaemon({ nodePath, daemonScript, userDir, stateDir, pidFile, stopFile, metaFile, vbsPath, shortcutPath, createShortcut: false,
    fsImpl: fsMem, sleepFn: () => {}, isMatchingPidFn: () => false, spawnDetachedFn: () => { spawnedCount += 1; return 8888; },
    execFileSyncFn: () => { throw new Error('Access denied'); } });
  expectFields(resVbs, { ok: true, mode: 'vbs', pid: 8888 }); equal(spawnedCount, 1);
  const inspectedVbs = winSvc.inspectWinCoreDaemon({ pidFile, metaFile, vbsPath, fsImpl: fsMem, isMatchingPidFn: () => false,
    execFileSyncFn: () => { throw new Error('no task'); } });
  expectFields(inspectedVbs, { installed: true, mode: 'vbs' }); equal(inspectedVbs.nodePath, nodePath); equal(inspectedVbs.scriptPath, daemonScript);
  fsMem.writeFileSync(pidFile, '9090\n');
  let killed = null;
  let stopClock = 1000;
  let sleepCalls = 0;
  const stopFallback = winSvc.stopWinDaemonGracefully({ pidFile, stopFile, timeoutMs: 200, fsImpl: fsMem, isMatchingPidFn: (p) => p === 9090,
    killFn: (p, sig) => { killed = [p, sig]; }, nowFn: () => stopClock, sleepFn: (ms) => { sleepCalls += 1; stopClock += ms; } });
  deepEqual(stopFallback, { stopped: true }); deepEqual(killed, [9090, 'SIGTERM']);
  ok(sleepCalls >= 1 && sleepCalls <= 3, `expected bounded deterministic iterations, got ${sleepCalls}`);
  const disRes = winSvc.disableWinCoreDaemon({ pidFile, stopFile, metaFile, vbsPath, shortcutPath, fsImpl: fsMem, isMatchingPidFn: () => false,
    execFileSyncFn: () => '' });
  equal(disRes.stopped, true); equal(fsMem.existsSync(vbsPath), false); equal(fsMem.existsSync(metaFile), false);
});
