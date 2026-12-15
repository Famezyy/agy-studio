import { setTimeout as delay } from 'node:timers/promises';
import { makeTmpDir } from '../helpers/index.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const wdMod = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'remote', 'tunnel-watchdog.mjs')).href);
const rpcMod = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'remote', 'settings-rpc.mjs')).href);
const remViewMod = await import(pathToFileURL(path.join(REPO, 'desktop', 'modules', 'settings', 'remote-view.mjs')).href);
const gwConfigMod = await import(pathToFileURL(path.join(REPO, 'remote', 'gateway', 'config.mjs')).href);

function makePlist({ label, args = [], extraXml = '' }) {
  const argXml = args.map((a) => `      <string>${a}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key>
  <array>
${argXml}
  </array>
  ${extraXml}
</dict></plist>\n`;
}

function makeFakeRemoteDir(t, prefix = 'maga-wd-') {
  const root = makeTmpDir(t, prefix), remoteDir = path.join(root, 'remote'), launchAgentsDir = path.join(root, 'LaunchAgents');
  const pwaDistDir = path.join(root, 'pwa-dist'); fs.mkdirSync(remoteDir, { recursive: true, mode: 0o700 }); fs.mkdirSync(launchAgentsDir, { recursive: true });
  fs.mkdirSync(pwaDistDir, { recursive: true }); fs.writeFileSync(path.join(pwaDistDir, 'index.html'), '<html></html>');
  fs.writeFileSync(path.join(pwaDistDir, 'app.js'), '// ok');
  return { root, remoteDir, launchAgentsDir, pwaDistDir };
}

test('discoverCloudflaredService parses darwin plists, env overrides, win32 services, and linux probe-only', (t) => {
  const { launchAgentsDir } = makeFakeRemoteDir(t), emptySvc = wdMod.discoverCloudflaredService({ platform: 'darwin', launchAgentsDir, env: {} });
  assert.deepEqual([emptySvc.kind, emptySvc.metricsAddr], ['probe-only', '127.0.0.1:20241']);
  const otherPlist = path.join(launchAgentsDir, 'com.cloudflare.other.plist');
  fs.writeFileSync(otherPlist, makePlist({ label: 'com.cloudflare.other', args: ['/opt/homebrew/bin/cloudflared', 'tunnel', 'run'] }));
  const soleSvc = wdMod.discoverCloudflaredService({ platform: 'darwin', launchAgentsDir, env: {} });
  assert.deepEqual([soleSvc.kind, soleSvc.label, soleSvc.protocol, soleSvc.edgeIpVersion], ['launchd', 'com.cloudflare.other', 'auto', 'auto']);
  assert.equal(soleSvc.metricsAddr, '127.0.0.1:20241');
  fs.writeFileSync(path.join(launchAgentsDir, 'com.cloudflare.second.plist'), makePlist({ label: 'com.cloudflare.second', args: ['/opt/homebrew/bin/cloudflared', 'tunnel', 'run'] }));
  const ambigSvc = wdMod.discoverCloudflaredService({ platform: 'darwin', launchAgentsDir, env: {} }); assert.equal(ambigSvc.kind, 'probe-only');
  const agyPlist = path.join(launchAgentsDir, 'com.agy.tunnel.plist');
  fs.writeFileSync(agyPlist, makePlist({ label: 'com.agy.tunnel',
    args: ['/opt/homebrew/bin/cloudflared', 'tunnel', '--protocol', 'http2', '--edge-ip-version=4', '--metrics', '127.0.0.1:20245',
      'run', '--url', 'http://127.0.0.1:18791',
    ] }));
  const agySvc = wdMod.discoverCloudflaredService({ platform: 'darwin', launchAgentsDir, env: {} });
  assert.deepEqual([agySvc.kind, agySvc.label], ['launchd', 'com.agy.tunnel']); assert.equal(agySvc.plistPath, agyPlist);
  assert.deepEqual([agySvc.protocol, agySvc.edgeIpVersion, agySvc.metricsAddr], ['http2', '4', '127.0.0.1:20245']);
  const overrideSvc = wdMod.discoverCloudflaredService({ platform: 'darwin', launchAgentsDir, env: { AGY_CLOUDFLARED_LABEL: 'com.agy.tunnel' } });
  assert.deepEqual([overrideSvc.kind, overrideSvc.label, overrideSvc.metricsAddr], ['launchd', 'com.agy.tunnel', '127.0.0.1:20245']);
  const badOverride = wdMod.discoverCloudflaredService({ platform: 'darwin', launchAgentsDir, env: { AGY_CLOUDFLARED_LABEL: 'bad;rm -rf /' } });
  assert.equal(badOverride.label, 'com.agy.tunnel');
  const winSvc = wdMod.discoverCloudflaredService({ platform: 'win32', env: { AGY_CLOUDFLARED_SERVICE: 'CloudflaredAgy' } });
  assert.deepEqual(winSvc, { kind: 'win-service', serviceName: 'CloudflaredAgy', protocol: 'auto', edgeIpVersion: 'auto', metricsAddr: '127.0.0.1:20241' });
  assert.equal(wdMod.discoverCloudflaredService({ platform: 'win32', env: {} }).kind, 'probe-only');
  assert.equal(wdMod.discoverCloudflaredService({ platform: 'linux', env: {} }).kind, 'probe-only');
});

test('probeCloudflaredReady validates loopback metricsAddr and parses /ready responses', async () => {
  const ssrf = await wdMod.probeCloudflaredReady({ metricsAddr: 'evil.example.com:20241', fetchFn: async () => { throw new Error('must_not_call'); } });
  assert.deepEqual([ssrf.ok, ssrf.error], [false, 'invalid_metrics_addr']);
  const okRes = await wdMod.probeCloudflaredReady({ metricsAddr: 'localhost:20242',
    fetchFn: async (url) => {
      assert.equal(url, 'http://localhost:20242/ready');
      return { ok: true, status: 200, json: async () => ({ status: 200, readyConnections: 4, connectorId: 'conn-123' }) };
    } });
  assert.deepEqual([okRes.ok, okRes.reachable, okRes.readyConnections, okRes.connectorId], [true, true, 4, 'conn-123']);
  const zeroRes = await wdMod.probeCloudflaredReady({ fetchFn: async () => ({ ok: false, status: 503, json: async () => ({ status: 503, readyConnections: 0 }) }) });
  assert.deepEqual([zeroRes.ok, zeroRes.reachable, zeroRes.readyConnections], [false, true, 0]);
  const downRes = await wdMod.probeCloudflaredReady({ fetchFn: async () => { throw Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }); } });
  assert.deepEqual([downRes.ok, downRes.reachable, downRes.error], [false, false, 'ECONNREFUSED']);
});

const lan = (...o) => o.join('.');

test('tunnel watchdog debounces LAN IP switch (8s), never restarts offline, and persists 0600 status + audit log', async (t) => {
  const { remoteDir, launchAgentsDir } = makeFakeRemoteDir(t);
  fs.writeFileSync(path.join(launchAgentsDir, 'com.agy.tunnel.plist'), makePlist({ label: 'com.agy.tunnel', args: ['cloudflared', 'tunnel', '--protocol', 'http2', 'run', '18791'] }));
  let curNow = 1_000_000, lanIps = [lan(192, 168, 1, 10)], readyState = { ok: true, reachable: true, readyConnections: 4 }; const restarts = [];
  const wd = wdMod.createTunnelWatchdog({
    remoteDir, platform: 'darwin', launchAgentsDir, now: () => curNow, getLanIps: () => lanIps, probeReady: async () => readyState,
    execRestart: async (info) => { restarts.push({ at: curNow, ...info }); return { ok: true }; },
    readConfig: () => ({ enabled: true, transport: 'cloudflare-access' }),
  });
  await wd.tick(); assert.equal(restarts.length, 0); curNow += 2000;
  lanIps = [lan(10, 0, 0, 55)]; await wd.tick(); assert.equal(restarts.length, 0);
  curNow += 5000; await wd.tick(); assert.equal(restarts.length, 0);
  curNow += 3000;
  const afterRestart = await wd.tick();
  assert.deepEqual([restarts.length, restarts[0].reason, restarts[0].service.label], [1, 'network_change', 'com.agy.tunnel']);
  assert.equal(afterRestart.lastRestartReason, 'network_change');
  const statusFile = path.join(remoteDir, 'tunnel-watchdog.json'), persisted = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
  assert.deepEqual([persisted.lastRestartReason, persisted.service.protocol], ['network_change', 'http2']);
  if (gwConfigMod.isPosixPermsEnforced()) { assert.equal(fs.lstatSync(statusFile).mode & 0o777, 0o600); }
  const auditLines = fs.readFileSync(path.join(remoteDir, 'audit.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual([auditLines.at(-1).event, auditLines.at(-1).reason, auditLines.at(-1).restartOk], ['tunnel_watchdog_restart', 'network_change', true]);
  curNow += 350_000; lanIps = []; readyState = { ok: false, reachable: false, readyConnections: 0 };
  for (let i = 0; i < 4; i += 1) { curNow += 35_000; await wd.tick(); }
  assert.equal(restarts.length, 1, 'watchdog must never restart while offline');
});

test('tunnel watchdog handles sleep/wake grace (http2 vs non-http2 15m) and 3 consecutive /ready failures', async (t) => {
  const { remoteDir, launchAgentsDir } = makeFakeRemoteDir(t), plistPath = path.join(launchAgentsDir, 'com.agy.tunnel.plist');
  fs.writeFileSync(plistPath, makePlist({ label: 'com.agy.tunnel', args: ['cloudflared', 'tunnel', '--protocol', 'http2', 'run', '18791'] }));
  let curNow = 2_000_000, readyState = { ok: true, reachable: true, readyConnections: 4 }; const restarts = [];
  const wd = wdMod.createTunnelWatchdog({
    remoteDir, platform: 'darwin', launchAgentsDir, now: () => curNow, getLanIps: () => [lan(192, 168, 1, 20)], probeReady: async () => readyState,
    execRestart: async (info) => { restarts.push({ at: curNow, ...info }); return { ok: true }; },
    readConfig: () => ({ enabled: true, transport: 'cloudflare-access' }),
  });
  await wd.tick(); curNow += 20 * 60_000; await wd.tick();
  curNow += 5_000; await wd.tick(); assert.equal(restarts.length, 0);
  curNow += 6_000; // > 10s grace
  await wd.tick(); assert.equal(restarts.length, 0); curNow += 4 * 60_000;
  readyState = { ok: true, reachable: true, readyConnections: 1 }; await wd.tick(); assert.equal(restarts.length, 0, 'must wait 10s grace after wake');
  curNow += 10_000; await wd.tick(); assert.deepEqual([restarts.length, restarts[0].reason], [1, 'sleep_wake']);
  const advanceAwake = async (ms) => {
    let left = ms;
    while (left > 0) { const step = Math.min(100_000, left); curNow += step; left -= step; await wd.tick(); }
  };
  await advanceAwake(350_000); readyState = { ok: true, reachable: true, readyConnections: 4 };
  fs.writeFileSync(plistPath, makePlist({ label: 'com.agy.tunnel', args: ['cloudflared', 'tunnel', 'run', '18791'] })); await wd.tick(); // refreshes service protocol -> auto
  curNow += 16 * 60_000; await wd.tick(); curNow += 10_000;
  await wd.tick(); assert.deepEqual([restarts.length, restarts[1].reason], [2, 'sleep_wake']); await advanceAwake(350_000);
  readyState = { ok: false, reachable: true, readyConnections: 0 }; curNow += 31_000; await wd.tick(); // fail 1
  curNow += 31_000; await wd.tick(); // fail 2
  assert.equal(restarts.length, 2);
  readyState = { ok: true, reachable: true, readyConnections: 4 }; curNow += 31_000; await wd.tick(); // recovery resets consecutive failures
  readyState = { ok: false, reachable: true, readyConnections: 0 }; curNow += 31_000; await wd.tick(); // fail 1
  assert.equal(restarts.length, 2);
  curNow += 31_000; await wd.tick(); // fail 2
  assert.equal(restarts.length, 2);
  curNow += 31_000; await wd.tick(); // fail 3 -> restart!
  assert.deepEqual([restarts.length, restarts[2].reason], [3, 'ready_failed']);
});

test('tunnel watchdog enforces 5-minute cooldown and max 3 restarts/hour cap', async (t) => {
  const { remoteDir, launchAgentsDir } = makeFakeRemoteDir(t);
  fs.writeFileSync(path.join(launchAgentsDir, 'com.agy.tunnel.plist'), makePlist({ label: 'com.agy.tunnel', args: ['cloudflared', 'tunnel', '--protocol', 'http2', 'run', '18791'] }));
  let curNow = 10_000_000, lanIps = [lan(192, 168, 1, 1)]; const events = [], restarts = [];
  const wd = wdMod.createTunnelWatchdog({ remoteDir, platform: 'darwin', launchAgentsDir, now: () => curNow, getLanIps: () => lanIps,
    probeReady: async () => ({ ok: true, reachable: true, readyConnections: 4 }),
    execRestart: async (info) => { restarts.push(curNow); return { ok: true }; },
    onEvent: (ev) => events.push(ev), readConfig: () => ({ enabled: true, transport: 'cloudflare-access' }),
  });
  await wd.tick();
  const advanceAwake = async (ms) => {
    let left = ms;
    while (left > 0) { const step = Math.min(100_000, left); curNow += step; left -= step; await wd.tick(); }
  };
  curNow += 10_000; lanIps = [lan(192, 168, 2, 1)]; await wd.tick();
  curNow += 8_000; await wd.tick(); assert.equal(restarts.length, 1);
  curNow += 100_000; lanIps = [lan(192, 168, 3, 1)]; await wd.tick();
  curNow += 8_000; await wd.tick(); assert.deepEqual([restarts.length, events.at(-1).type, events.at(-1).code], [1, 'restart_suppressed', 'cooldown']);
  await advanceAwake(250_000); lanIps = [lan(192, 168, 4, 1)]; await wd.tick();
  curNow += 8_000; await wd.tick(); assert.equal(restarts.length, 2);
  await advanceAwake(350_000); lanIps = [lan(192, 168, 5, 1)]; await wd.tick();
  curNow += 8_000; await wd.tick(); assert.equal(restarts.length, 3);
  await advanceAwake(350_000); lanIps = [lan(192, 168, 6, 1)]; await wd.tick();
  curNow += 8_000; await wd.tick();
  assert.deepEqual([restarts.length, events.at(-1).type, events.at(-1).code], [3, 'restart_suppressed', 'max_restarts_per_hour']);
  await advanceAwake(restarts[0] + 3_600_001 - curNow); lanIps = [lan(192, 168, 7, 1)]; await wd.tick();
  curNow += 8_000; await wd.tick(); assert.equal(restarts.length, 4);
});

test('settings-rpc, remote-view XSS escaping, and remote-cli integrate tunnel status hermetically', async (t) => {
  const { remoteDir, launchAgentsDir, pwaDistDir } = makeFakeRemoteDir(t);
  gwConfigMod.saveRemoteConfig({
    enabled: true, port: 18791, transport: 'cloudflare-access', allowedHosts: ['127.0.0.1', 'localhost', 'agy.example.com'],
    allowedOrigins: ['https://agy.example.com'],
    cfAccessTeamDomain: 'team.cloudflareaccess.com', cfAccessAud: 'aud-123',
  }, { remoteDir });
  let probeCalled = false; const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => { if (String(url).includes(':20241')) probeCalled = true; return origFetch(url, init); };
  t.after(() => { globalThis.fetch = origFetch; });
  const isolatedStatus = await rpcMod.getRemoteControlStatus({ remoteDir, pwaDistDir, hostCount: 1, checkBinary: async () => true });
  assert.equal(probeCalled, false, 'getRemoteControlStatus with remoteDir must not probe host metrics'); assert.equal(isolatedStatus.tunnel, null);
  fs.writeFileSync(path.join(launchAgentsDir, 'com.agy.tunnel.plist'), makePlist({ label: 'com.agy.tunnel', args: ['cloudflared', 'tunnel', '--protocol', 'quic', 'run', '18791'] }));
  gwConfigMod.writeJsonAtomic(path.join(remoteDir, 'tunnel-watchdog.json'), {
    active: true, updatedAt: 1_700_000_000_000, ready: false, reachable: true, readyConnections: 0, lastRestartAt: 1_700_000_000_000,
    lastRestartReason: '<img src=x onerror=alert(1)>', lastRestartOk: true, restartsLastHour: 1,
    service: { kind: 'launchd', label: 'com.agy.tunnel', protocol: 'quic', metricsAddr: '127.0.0.1:20241' },
  }, { mode: 0o600, dirMode: 0o700 });
  const probedStatus = await rpcMod.getRemoteControlStatus({ remoteDir, pwaDistDir, platform: 'darwin', launchAgentsDir, hostCount: 1,
    probeReady: async () => ({ ok: false, reachable: true, status: 503, readyConnections: 0, connectorId: null }),
  });
  assert.deepEqual([probedStatus.tunnel.probed, probedStatus.tunnel.ready, probedStatus.tunnel.readyConnections], [true, false, 0]);
  assert.deepEqual([probedStatus.tunnel.service.protocol, probedStatus.tunnel.lastRestartReason], ['quic', '<img src=x onerror=alert(1)>']);
  const diag = await rpcMod.runRemoteDiagnostics({ remoteDir, pwaDistDir, platform: 'darwin', launchAgentsDir, checkBinary: async () => true,
    probeReady: async () => ({ ok: false, reachable: true, status: 503, readyConnections: 0 }),
  });
  assert.equal(diag.ok, true, 'warn items must keep diag.ok true'); assert.ok(diag.items.some((x) => x.code === 'cloudflared_unready'));
  assert.ok(diag.items.some((x) => x.code === 'cloudflared_quic_unstable'));
  const dom = new JSDOM('<!doctype html><html><body></body></html>'), doc = dom.window.document;
  try {
    const host = doc.createElement('div'); host.appendChild(remViewMod.renderL2Remote({ remoteStatus: probedStatus }, { L: (_, en) => en, doc }));
    const statusEl = host.querySelector('[data-ms-remote-tunnel-status]'); assert.ok(statusEl);
    assert.equal(host.querySelector('img'), null, 'tunnel restartReason must never parse as HTML element');
    assert.equal(host.innerHTML.includes('<img src=x'), false, 'tunnel restartReason must be HTML-escaped');
    assert.ok(host.innerHTML.includes('&lt;img src=x onerror=alert(1)&gt;'));
  } finally { dom.window.close(); }
  const cliOut = await new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [path.join(REPO, 'studio', 'cli.mjs'), 'remote', 'status'],
      { encoding: 'utf8', env: { ...process.env, MAGA_REMOTE_STATE_DIR: remoteDir, ANTI_CLAUDE_STATE_DIR: path.dirname(remoteDir) } },
      (err, stdout, stderr) => (err ? reject(Object.assign(err, { stderr })) : resolve(JSON.parse(stdout))));
  });
  assert.deepEqual([cliOut.ok, cliOut.tunnel.ready, cliOut.tunnel.protocol, cliOut.tunnel.label], [true, false, 'quic', 'com.agy.tunnel']);
  assert.equal(cliOut.tunnel.restartsLastHour, 1);
});

test('remote-bridge initializes and tears down tunnelWatchdog cleanly', async (t) => {
  const { root, remoteDir } = makeFakeRemoteDir(t, 'maga-wd-br-'), sockPath = gwConfigMod.resolveSockPath(root);
  const bridgeMod = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'remote-bridge.mjs')).href);
  const st = await bridgeMod.initRemoteBridge({
    env: { ...process.env, MAGA_REMOTE_STATE_DIR: remoteDir, MAGA_REMOTE_SOCK_PATH: sockPath }, gatewayScript: path.join(root, 'missing-gw.mjs'),
  });
  t.after(async () => { await bridgeMod.shutdownRemoteBridge().catch(() => {}); });
  assert.ok(st.tunnelWatchdog);
  const res = await st.tunnelWatchdog.tick(); assert.deepEqual(res, { active: false, state: 'inactive' }); await bridgeMod.shutdownRemoteBridge();
  assert.equal(st.tunnelWatchdog, null);
});

test('normalizeMetricsAddr preserves explicit port 80 while rejecting portless and SSRF inputs', async (t) => {
  const { launchAgentsDir } = makeFakeRemoteDir(t);
  assert.deepEqual([wdMod.normalizeMetricsAddr('127.0.0.1:80'), wdMod.normalizeMetricsAddr(':80')], ['127.0.0.1:80', '127.0.0.1:80']);
  assert.deepEqual([wdMod.normalizeMetricsAddr('localhost:80'), wdMod.normalizeMetricsAddr('[::1]:80')], ['localhost:80', '[::1]:80']);
  assert.equal(wdMod.normalizeMetricsAddr('http://127.0.0.1:80'), '127.0.0.1:80');
  assert.deepEqual([wdMod.normalizeMetricsAddr('http://127.0.0.1:80/'), wdMod.normalizeMetricsAddr('http://[::1]:80')], ['127.0.0.1:80', '[::1]:80']);
  assert.equal(wdMod.normalizeMetricsAddr('0.0.0.0:80'), null);
  assert.equal(wdMod.normalizeMetricsAddr('0.0.0.0:80', { allowAnyBindToLoopback: true }), '127.0.0.1:80');
  assert.equal(wdMod.normalizeMetricsAddr('[::]:80', { allowAnyBindToLoopback: true }), '127.0.0.1:80');
  assert.equal(wdMod.normalizeMetricsAddr('http://0.0.0.0:80', { allowAnyBindToLoopback: true }), '127.0.0.1:80');
  for (const bad of [
    '127.0.0.1', 'localhost', '[::1]', 'http://127.0.0.1',
    'http://127.0.0.1/',
    'http://[::1]',
    'https://127.0.0.1:80',
    'evil.example.com:80', 'http://127.0.0.1:80/ready',
    'http://user:pass@127.0.0.1:80',
    '127.0.0.1:80@evil.com', 'http://127.0.0.1:80?',
  ]) { assert.equal(wdMod.normalizeMetricsAddr(bad), null, `expected null for ${bad}`); }
  let requestedUrl = null;
  const probe80 = await wdMod.probeCloudflaredReady({
    metricsAddr: 'http://127.0.0.1:80',
    fetchFn: async (url) => { requestedUrl = url; return { ok: true, status: 200, json: async () => ({ status: 200, readyConnections: 2 }) }; },
  });
  assert.deepEqual([probe80.ok, requestedUrl], [true, 'http://127.0.0.1:80/ready']);
  fs.writeFileSync(path.join(launchAgentsDir, 'com.agy.tunnel.plist'), makePlist({ label: 'com.agy.tunnel', args: ['cloudflared', 'tunnel', '--metrics', ':80', 'run', '18791'] }));
  const svc = wdMod.discoverCloudflaredService({ platform: 'darwin', launchAgentsDir, env: {} }); assert.equal(svc.metricsAddr, '127.0.0.1:80');
});

test('defaultExecRestart polls sc.exe query until STOPPED and fails closed on stop errors or timeouts', async (t) => {
  const winService = { kind: 'win-service', serviceName: 'CloudflaredAgy', protocol: 'auto', edgeIpVersion: 'auto', metricsAddr: '127.0.0.1:20241' };
  const calls1 = [], sleeps1 = []; let queryStep = 0;
  const res1 = await wdMod.defaultExecRestart({
    service: winService, platform: 'win32', winStopTimeoutMs: 2000, winStopPollMs: 100, sleepFn: async (ms) => { sleeps1.push(ms); },
    execFileFn: async (bin, args) => {
      calls1.push([bin, ...args]);
      if (args[0] === 'stop') return { ok: true, stdout: 'STATE : 3  STOP_PENDING', stderr: '', error: null };
      if (args[0] === 'query') {
        queryStep += 1;
        return queryStep < 3
          ? { ok: true, stdout: 'STATE : 3  STOP_PENDING', stderr: '', error: null }
          : { ok: true, stdout: 'STATE : 1  STOPPED', stderr: '', error: null };
      }
      return { ok: true, stdout: 'STATE : 2  START_PENDING', stderr: '', error: null };
    } });
  assert.equal(res1.ok, true);
  assert.deepEqual(calls1, [['sc.exe', 'stop', 'CloudflaredAgy'],
    ['sc.exe', 'query', 'CloudflaredAgy'],
    ['sc.exe', 'query', 'CloudflaredAgy'],
    ['sc.exe', 'query', 'CloudflaredAgy'],
    ['sc.exe', 'start', 'CloudflaredAgy'],
  ]);
  assert.deepEqual(sleeps1, [100, 100]);
  const calls2 = [];
  const res2 = await wdMod.defaultExecRestart({
    service: winService, platform: 'win32', sleepFn: async () => { throw new Error('must_not_sleep'); },
    execFileFn: async (bin, args) => {
      calls2.push([bin, ...args]);
      if (args[0] === 'stop') {
        return { ok: false, stdout: '', stderr: '[SC] ControlService FAILED 1062:\n\nThe service has not been started.', code: 1062, error: 'Command failed' };
      }
      return { ok: true, stdout: 'STATE : 2  START_PENDING', stderr: '', error: null };
    } });
  assert.deepEqual([res2.ok, calls2], [true, [['sc.exe', 'stop', 'CloudflaredAgy'], ['sc.exe', 'start', 'CloudflaredAgy']]]);
  const calls3 = [];
  const res3 = await wdMod.defaultExecRestart({ service: winService, platform: 'win32',
    execFileFn: async (bin, args) => {
      calls3.push([bin, ...args]); return { ok: false, stdout: '', stderr: 'Access is denied.', error: 'Command failed: access denied' };
    } });
  assert.deepEqual([res3.ok, calls3], [false, [['sc.exe', 'stop', 'CloudflaredAgy']]]);
  const { remoteDir } = makeFakeRemoteDir(t); let curNow = 5_000_000; const calls4 = [];
  const wd = wdMod.createTunnelWatchdog({
    remoteDir, platform: 'win32', env: { AGY_CLOUDFLARED_SERVICE: 'CloudflaredAgy' }, now: () => curNow, getLanIps: () => ['192.0.2.10'],
    readyFailThreshold: 1, winStopTimeoutMs: 500, winStopPollMs: 250, sleepFn: async (ms) => { curNow += ms; },
    execFileFn: async (bin, args) => {
      calls4.push([bin, ...args]);
      if (args[0] === 'stop' || args[0] === 'query') return { ok: true, stdout: 'STATE : 3  STOP_PENDING', stderr: '', error: null };
      return { ok: true, stdout: 'START_PENDING', stderr: '', error: null };
    }, probeReady: async () => ({ ok: false, reachable: true, readyConnections: 0 }),
    readConfig: () => ({ enabled: true, transport: 'cloudflare-access' }),
  });
  const snap4 = await wd.tick(); assert.equal(snap4.lastRestartOk, false); assert.match(String(snap4.lastRestartError), /stop_timeout/);
  assert.equal(calls4.some((c) => c[1] === 'start'), false, 'must never call sc.exe start when STOP_PENDING times out');
});

test('tunnel watchdog single-flight tick() coalesces concurrent calls and prevents double restarts', async (t) => {
  const { remoteDir, launchAgentsDir } = makeFakeRemoteDir(t);
  fs.writeFileSync(path.join(launchAgentsDir, 'com.agy.tunnel.plist'), makePlist({ label: 'com.agy.tunnel', args: ['cloudflared', 'tunnel', '--protocol', 'http2', 'run', '18791'] }));
  let curNow = 10_000_000, probeCalls = 0, restartCalls = 0, releaseProbe;
  const probeGate = new Promise((r) => { releaseProbe = r; });
  const wd = wdMod.createTunnelWatchdog({
    remoteDir, platform: 'darwin', launchAgentsDir, now: () => curNow, getLanIps: () => ['192.0.2.50'], readyFailThreshold: 1,
    probeReady: async () => { probeCalls += 1; await probeGate; return { ok: false, reachable: true, readyConnections: 0 }; },
    execRestart: async () => { restartCalls += 1; await delay(15); return { ok: true }; },
    readConfig: () => ({ enabled: true, transport: 'cloudflare-access' }),
  });
  const p1 = wd.tick(), p2 = wd.tick(), p3 = wd.tick(); assert.equal(p2, p1); assert.equal(p3, p1);
  releaseProbe();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]); assert.deepEqual([probeCalls, restartCalls, r1.restartsLastHour, r2], [1, 1, 1, r1]);
  assert.deepEqual(r3, r1);
  curNow += 31_000;
  const r4 = await wd.tick(); assert.equal(probeCalls, 2); assert.equal(restartCalls, 1, 'cooldown still suppresses second restart');
  assert.equal(r4.active, true);
});

test('tunnel watchdog rechecks stopped after async probeReady and runRestart without publishing active snapshot', async (t) => {
  const { remoteDir, launchAgentsDir } = makeFakeRemoteDir(t);
  fs.writeFileSync(path.join(launchAgentsDir, 'com.agy.tunnel.plist'), makePlist({ label: 'com.agy.tunnel', args: ['cloudflared', 'tunnel', '--protocol', 'http2', 'run', '18791'] }));
  let releaseProbeA, restartCalledA = false;
  const wdA = wdMod.createTunnelWatchdog({ remoteDir, platform: 'darwin', launchAgentsDir, getLanIps: () => ['192.0.2.50'], readyFailThreshold: 1,
    probeReady: async () => { await new Promise((r) => { releaseProbeA = r; }); return { ok: false, reachable: true, readyConnections: 0 }; },
    execRestart: async () => { restartCalledA = true; return { ok: true }; },
    readConfig: () => ({ enabled: true, transport: 'cloudflare-access' }),
  });
  const tickA = wdA.tick(); await delay(5); wdA.stop();
  releaseProbeA();
  const resA = await tickA;
  assert.deepEqual([resA, restartCalledA, wdA.getStatus().active, wdA.getStatus().ready], [{ active: false, state: 'stopped' }, false, false, false]);
  assert.equal(wdMod.readTunnelWatchdogStatus(remoteDir), null);
  let curNow = 20_000_000, readyB = { ok: true, reachable: true, readyConnections: 4 }, releaseRestartB;
  const wdB = wdMod.createTunnelWatchdog({
    remoteDir, platform: 'darwin', launchAgentsDir, now: () => curNow, getLanIps: () => ['192.0.2.50'], readyFailThreshold: 1,
    probeReady: async () => readyB, execRestart: async () => { await new Promise((r) => { releaseRestartB = r; }); return { ok: true }; },
    readConfig: () => ({ enabled: true, transport: 'cloudflare-access' }),
  });
  const firstB = await wdB.tick(); assert.deepEqual([firstB.active, firstB.ready, wdMod.readTunnelWatchdogStatus(remoteDir).active], [true, true, true]);
  curNow += 31_000; readyB = { ok: false, reachable: true, readyConnections: 0 };
  const tickB = wdB.tick(); await delay(5); wdB.stop();
  releaseRestartB();
  const resB = await tickB; assert.deepEqual([resB, wdB.getStatus().active, wdB.getStatus().ready], [{ active: false, state: 'stopped' }, false, false]);
  const diskAfterStop = wdMod.readTunnelWatchdogStatus(remoteDir); assert.deepEqual([diskAfterStop.active, diskAfterStop.ready], [false, false]);
});

test('tunnel watchdog tracks st.active in getStatus(), clears stale disk active:true on inactive transition, and avoids redundant writes', async (t) => {
  const { remoteDir, launchAgentsDir } = makeFakeRemoteDir(t);
  fs.writeFileSync(path.join(launchAgentsDir, 'com.agy.tunnel.plist'), makePlist({ label: 'com.agy.tunnel', args: ['cloudflared', 'tunnel', '--protocol', 'http2', 'run', '18791'] }));
  let curNow = 30_000_000, enabled = true;
  const wd = wdMod.createTunnelWatchdog({ remoteDir, platform: 'darwin', launchAgentsDir, now: () => curNow, getLanIps: () => ['192.0.2.60'],
    probeReady: async () => ({ ok: true, reachable: true, readyConnections: 4 }), readConfig: () => ({ enabled, transport: 'cloudflare-access' }),
  });
  assert.deepEqual([wd.getStatus().active, wd.getStatus().ready], [false, false]);
  const activeSnap = await wd.tick();
  assert.deepEqual([activeSnap.active, activeSnap.ready, wd.getStatus().active, wdMod.readTunnelWatchdogStatus(remoteDir).active], [true, true, true, true]);
  enabled = false; curNow += 1000;
  const inactiveRes = await wd.tick();
  assert.deepEqual([inactiveRes, wd.getStatus().active, wd.getStatus().ready], [{ active: false, state: 'inactive' }, false, false]);
  const diskInactive = wdMod.readTunnelWatchdogStatus(remoteDir); assert.deepEqual([diskInactive.active, diskInactive.ready], [false, false]);
  const statusFile = path.join(remoteDir, 'tunnel-watchdog.json'), pastTime = new Date(1_700_000_000_000); fs.utimesSync(statusFile, pastTime, pastTime);
  await wd.tick(); await wd.tick();
  assert.equal(Math.trunc(fs.statSync(statusFile).mtimeMs), pastTime.getTime(), 'idle ticks must not rewrite already-inactive snapshot');
  gwConfigMod.writeJsonAtomic(statusFile, { active: true, ready: true, updatedAt: 123 }, { mode: 0o600, dirMode: 0o700 });
  const wdFresh = wdMod.createTunnelWatchdog({
    remoteDir, platform: 'darwin', launchAgentsDir, now: () => curNow + 5000, readConfig: () => ({ enabled: false, transport: 'cloudflare-access' }),
  });
  await wdFresh.tick(); assert.deepEqual([wdMod.readTunnelWatchdogStatus(remoteDir).active, wdMod.readTunnelWatchdogStatus(remoteDir).ready], [false, false]);
  fs.utimesSync(statusFile, pastTime, pastTime); await wdFresh.tick();
  assert.equal(Math.trunc(fs.statSync(statusFile).mtimeMs), pastTime.getTime(), 'fresh watchdog must not rewrite disk on subsequent idle ticks');
});
