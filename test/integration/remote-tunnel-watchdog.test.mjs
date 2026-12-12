/**
 * Hermetic tests for Cloudflare Tunnel Resilience Watchdog, Settings RPC & View integration.
 * Compliant with Invariant I8 (temp dirs + DI only; never touches live ~/.gemini or host launchd/metrics).
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const wdMod = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'remote', 'tunnel-watchdog.mjs')).href);
const rpcMod = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'remote', 'settings-rpc.mjs')).href);
const remViewMod = await import(pathToFileURL(path.join(REPO, 'studio', 'modules', 'settings', 'remote-view.mjs')).href);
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const remoteDir = path.join(root, 'remote');
  const launchAgentsDir = path.join(root, 'LaunchAgents');
  const pwaDistDir = path.join(root, 'pwa-dist');
  fs.mkdirSync(remoteDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(launchAgentsDir, { recursive: true });
  fs.mkdirSync(pwaDistDir, { recursive: true });
  fs.writeFileSync(path.join(pwaDistDir, 'index.html'), '<html></html>');
  fs.writeFileSync(path.join(pwaDistDir, 'app.js'), '// ok');
  return { root, remoteDir, launchAgentsDir, pwaDistDir };
}

test('discoverCloudflaredService parses darwin plists, env overrides, win32 services, and linux probe-only', (t) => {
  const { launchAgentsDir } = makeFakeRemoteDir(t);

  // Empty LaunchAgents dir -> probe-only
  const emptySvc = wdMod.discoverCloudflaredService({ platform: 'darwin', launchAgentsDir, env: {} });
  assert.equal(emptySvc.kind, 'probe-only');
  assert.equal(emptySvc.metricsAddr, '127.0.0.1:20241');

  // Sole unrelated cloudflared plist -> picked when it is the only one
  const otherPlist = path.join(launchAgentsDir, 'com.cloudflare.other.plist');
  fs.writeFileSync(otherPlist, makePlist({
    label: 'com.cloudflare.other',
    args: ['/opt/homebrew/bin/cloudflared', 'tunnel', 'run'],
  }));
  const soleSvc = wdMod.discoverCloudflaredService({ platform: 'darwin', launchAgentsDir, env: {} });
  assert.equal(soleSvc.kind, 'launchd');
  assert.equal(soleSvc.label, 'com.cloudflare.other');
  assert.equal(soleSvc.protocol, 'auto');
  assert.equal(soleSvc.edgeIpVersion, 'auto');
  assert.equal(soleSvc.metricsAddr, '127.0.0.1:20241');

  // Add second unrelated plist -> ambiguous => probe-only
  fs.writeFileSync(path.join(launchAgentsDir, 'com.cloudflare.second.plist'), makePlist({
    label: 'com.cloudflare.second',
    args: ['/opt/homebrew/bin/cloudflared', 'tunnel', 'run'],
  }));
  const ambigSvc = wdMod.discoverCloudflaredService({ platform: 'darwin', launchAgentsDir, env: {} });
  assert.equal(ambigSvc.kind, 'probe-only');

  // Add agy-tunnel plist with http2 + custom metrics + edge-ip-version
  const agyPlist = path.join(launchAgentsDir, 'com.agy.tunnel.plist');
  fs.writeFileSync(agyPlist, makePlist({
    label: 'com.agy.tunnel',
    args: [
      '/opt/homebrew/bin/cloudflared', 'tunnel', '--protocol', 'http2',
      '--edge-ip-version=4', '--metrics', '127.0.0.1:20245',
      'run', '--url', 'http://127.0.0.1:18791',
    ],
  }));
  const agySvc = wdMod.discoverCloudflaredService({ platform: 'darwin', launchAgentsDir, env: {} });
  assert.equal(agySvc.kind, 'launchd');
  assert.equal(agySvc.label, 'com.agy.tunnel');
  assert.equal(agySvc.plistPath, agyPlist);
  assert.equal(agySvc.protocol, 'http2');
  assert.equal(agySvc.edgeIpVersion, '4');
  assert.equal(agySvc.metricsAddr, '127.0.0.1:20245');

  // AGY_CLOUDFLARED_LABEL override extracts flags from matching plist
  const overrideSvc = wdMod.discoverCloudflaredService({
    platform: 'darwin',
    launchAgentsDir,
    env: { AGY_CLOUDFLARED_LABEL: 'com.agy.tunnel' },
  });
  assert.equal(overrideSvc.kind, 'launchd');
  assert.equal(overrideSvc.label, 'com.agy.tunnel');
  assert.equal(overrideSvc.metricsAddr, '127.0.0.1:20245');

  // Invalid AGY_CLOUDFLARED_LABEL injection attempt is ignored
  const badOverride = wdMod.discoverCloudflaredService({
    platform: 'darwin',
    launchAgentsDir,
    env: { AGY_CLOUDFLARED_LABEL: 'bad;rm -rf /' },
  });
  assert.equal(badOverride.label, 'com.agy.tunnel');

  // win32 & linux modes
  const winSvc = wdMod.discoverCloudflaredService({
    platform: 'win32',
    env: { AGY_CLOUDFLARED_SERVICE: 'CloudflaredAgy' },
  });
  assert.deepEqual(winSvc, {
    kind: 'win-service',
    serviceName: 'CloudflaredAgy',
    protocol: 'auto',
    edgeIpVersion: 'auto',
    metricsAddr: '127.0.0.1:20241',
  });
  assert.equal(wdMod.discoverCloudflaredService({ platform: 'win32', env: {} }).kind, 'probe-only');
  assert.equal(wdMod.discoverCloudflaredService({ platform: 'linux', env: {} }).kind, 'probe-only');
});

test('probeCloudflaredReady validates loopback metricsAddr and parses /ready responses', async () => {
  const ssrf = await wdMod.probeCloudflaredReady({
    metricsAddr: 'evil.example.com:20241',
    fetchFn: async () => { throw new Error('must_not_call'); },
  });
  assert.equal(ssrf.ok, false);
  assert.equal(ssrf.error, 'invalid_metrics_addr');

  const okRes = await wdMod.probeCloudflaredReady({
    metricsAddr: 'localhost:20242',
    fetchFn: async (url) => {
      assert.equal(url, 'http://localhost:20242/ready');
      return { ok: true, status: 200, json: async () => ({ status: 200, readyConnections: 4, connectorId: 'conn-123' }) };
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.reachable, true);
  assert.equal(okRes.readyConnections, 4);
  assert.equal(okRes.connectorId, 'conn-123');

  const zeroRes = await wdMod.probeCloudflaredReady({
    fetchFn: async () => ({ ok: false, status: 503, json: async () => ({ status: 503, readyConnections: 0 }) }),
  });
  assert.equal(zeroRes.ok, false);
  assert.equal(zeroRes.reachable, true);
  assert.equal(zeroRes.readyConnections, 0);

  const downRes = await wdMod.probeCloudflaredReady({
    fetchFn: async () => { throw Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }); },
  });
  assert.equal(downRes.ok, false);
  assert.equal(downRes.reachable, false);
  assert.equal(downRes.error, 'ECONNREFUSED');
});

test('tunnel watchdog debounces LAN IP switch (8s), never restarts offline, and persists 0600 status + audit log', async (t) => {
  const { remoteDir, launchAgentsDir } = makeFakeRemoteDir(t);
  fs.writeFileSync(path.join(launchAgentsDir, 'com.agy.tunnel.plist'), makePlist({
    label: 'com.agy.tunnel',
    args: ['cloudflared', 'tunnel', '--protocol', 'http2', 'run', '18791'],
  }));

  let curNow = 1_000_000;
  let lanIps = ['192.168.1.10'];
  let readyState = { ok: true, reachable: true, readyConnections: 4 };
  const restarts = [];

  const wd = wdMod.createTunnelWatchdog({
    remoteDir,
    platform: 'darwin',
    launchAgentsDir,
    now: () => curNow,
    getLanIps: () => lanIps,
    probeReady: async () => readyState,
    execRestart: async (info) => {
      restarts.push({ at: curNow, ...info });
      return { ok: true };
    },
    readConfig: () => ({ enabled: true, transport: 'cloudflare-access' }),
  });

  // Initial online tick -> healthy, no restart
  await wd.tick();
  assert.equal(restarts.length, 0);

  // Switch Wi-Fi IP -> debounce starts at t+2s
  curNow += 2000;
  lanIps = ['10.0.0.55'];
  await wd.tick();
  assert.equal(restarts.length, 0);

  // 5s later (< 8s) -> still debouncing
  curNow += 5000;
  await wd.tick();
  assert.equal(restarts.length, 0);

  // 3s later (>= 8s debounce) -> triggers network_change restart
  curNow += 3000;
  const afterRestart = await wd.tick();
  assert.equal(restarts.length, 1);
  assert.equal(restarts[0].reason, 'network_change');
  assert.equal(restarts[0].service.label, 'com.agy.tunnel');
  assert.equal(afterRestart.lastRestartReason, 'network_change');

  // Verify 0600 tunnel-watchdog.json & audit event
  const statusFile = path.join(remoteDir, 'tunnel-watchdog.json');
  const persisted = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
  assert.equal(persisted.lastRestartReason, 'network_change');
  assert.equal(persisted.service.protocol, 'http2');
  if (gwConfigMod.isPosixPermsEnforced()) {
    assert.equal(fs.lstatSync(statusFile).mode & 0o777, 0o600);
  }
  const auditLines = fs.readFileSync(path.join(remoteDir, 'audit.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(auditLines.at(-1).event, 'tunnel_watchdog_restart');
  assert.equal(auditLines.at(-1).reason, 'network_change');
  assert.equal(auditLines.at(-1).restartOk, true);

  // Offline scenario: advance past cooldown, drop offline with failing probes -> NEVER restart while offline
  curNow += 350_000;
  lanIps = [];
  readyState = { ok: false, reachable: false, readyConnections: 0 };
  for (let i = 0; i < 4; i += 1) {
    curNow += 35_000;
    await wd.tick();
  }
  assert.equal(restarts.length, 1, 'watchdog must never restart while offline');
});

test('tunnel watchdog handles sleep/wake grace (http2 vs non-http2 15m) and 3 consecutive /ready failures', async (t) => {
  const { remoteDir, launchAgentsDir } = makeFakeRemoteDir(t);
  const plistPath = path.join(launchAgentsDir, 'com.agy.tunnel.plist');
  fs.writeFileSync(plistPath, makePlist({
    label: 'com.agy.tunnel',
    args: ['cloudflared', 'tunnel', '--protocol', 'http2', 'run', '18791'],
  }));

  let curNow = 2_000_000;
  let readyState = { ok: true, reachable: true, readyConnections: 4 };
  const restarts = [];

  const wd = wdMod.createTunnelWatchdog({
    remoteDir,
    platform: 'darwin',
    launchAgentsDir,
    now: () => curNow,
    getLanIps: () => ['192.168.1.20'],
    probeReady: async () => readyState,
    execRestart: async (info) => {
      restarts.push({ at: curNow, ...info });
      return { ok: true };
    },
    readConfig: () => ({ enabled: true, transport: 'cloudflare-access' }),
  });

  await wd.tick();

  // 20-minute sleep with http2 & 4 ready connections -> NO restart after 10s grace
  curNow += 20 * 60_000;
  await wd.tick();
  curNow += 5_000;
  await wd.tick();
  assert.equal(restarts.length, 0);
  curNow += 6_000; // > 10s grace
  await wd.tick();
  assert.equal(restarts.length, 0);

  // Short wake (4 min) with readyConnections=1 (< 2) -> restarts after 10s grace
  curNow += 4 * 60_000;
  readyState = { ok: true, reachable: true, readyConnections: 1 };
  await wd.tick();
  assert.equal(restarts.length, 0, 'must wait 10s grace after wake');
  curNow += 10_000;
  await wd.tick();
  assert.equal(restarts.length, 1);
  assert.equal(restarts[0].reason, 'sleep_wake');

  // Switch plist to quic/auto and test 16m sleep even when readyConnections=4 -> restarts after cooldown
  const advanceAwake = async (ms) => {
    let left = ms;
    while (left > 0) {
      const step = Math.min(100_000, left);
      curNow += step;
      left -= step;
      await wd.tick();
    }
  };

  await advanceAwake(350_000);
  readyState = { ok: true, reachable: true, readyConnections: 4 };
  fs.writeFileSync(plistPath, makePlist({
    label: 'com.agy.tunnel',
    args: ['cloudflared', 'tunnel', 'run', '18791'],
  }));
  await wd.tick(); // refreshes service protocol -> auto
  curNow += 16 * 60_000;
  await wd.tick();
  curNow += 10_000;
  await wd.tick();
  assert.equal(restarts.length, 2);
  assert.equal(restarts[1].reason, 'sleep_wake');

  // 2 failures -> 1 recovery resets counter -> 3 consecutive failures trigger ready_failed
  await advanceAwake(350_000);
  readyState = { ok: false, reachable: true, readyConnections: 0 };
  curNow += 31_000;
  await wd.tick(); // fail 1
  curNow += 31_000;
  await wd.tick(); // fail 2
  assert.equal(restarts.length, 2);

  readyState = { ok: true, reachable: true, readyConnections: 4 };
  curNow += 31_000;
  await wd.tick(); // recovery resets consecutive failures

  readyState = { ok: false, reachable: true, readyConnections: 0 };
  curNow += 31_000;
  await wd.tick(); // fail 1
  assert.equal(restarts.length, 2);
  curNow += 31_000;
  await wd.tick(); // fail 2
  assert.equal(restarts.length, 2);
  curNow += 31_000;
  await wd.tick(); // fail 3 -> restart!
  assert.equal(restarts.length, 3);
  assert.equal(restarts[2].reason, 'ready_failed');
});

test('tunnel watchdog enforces 5-minute cooldown and max 3 restarts/hour cap', async (t) => {
  const { remoteDir, launchAgentsDir } = makeFakeRemoteDir(t);
  fs.writeFileSync(path.join(launchAgentsDir, 'com.agy.tunnel.plist'), makePlist({
    label: 'com.agy.tunnel',
    args: ['cloudflared', 'tunnel', '--protocol', 'http2', 'run', '18791'],
  }));

  let curNow = 10_000_000;
  let lanIps = ['192.168.1.1'];
  const events = [];
  const restarts = [];

  const wd = wdMod.createTunnelWatchdog({
    remoteDir,
    platform: 'darwin',
    launchAgentsDir,
    now: () => curNow,
    getLanIps: () => lanIps,
    probeReady: async () => ({ ok: true, reachable: true, readyConnections: 4 }),
    execRestart: async (info) => {
      restarts.push(curNow);
      return { ok: true };
    },
    onEvent: (ev) => events.push(ev),
    readConfig: () => ({ enabled: true, transport: 'cloudflare-access' }),
  });

  await wd.tick();
  const advanceAwake = async (ms) => {
    let left = ms;
    while (left > 0) {
      const step = Math.min(100_000, left);
      curNow += step;
      left -= step;
      await wd.tick();
    }
  };

  // Restart #1
  curNow += 10_000;
  lanIps = ['192.168.2.1'];
  await wd.tick();
  curNow += 8_000;
  await wd.tick();
  assert.equal(restarts.length, 1);

  // Trigger within 5-minute cooldown -> suppressed
  curNow += 100_000;
  lanIps = ['192.168.3.1'];
  await wd.tick();
  curNow += 8_000;
  await wd.tick();
  assert.equal(restarts.length, 1);
  assert.equal(events.at(-1).type, 'restart_suppressed');
  assert.equal(events.at(-1).code, 'cooldown');

  // Restart #2 (after 300s cooldown)
  await advanceAwake(250_000);
  lanIps = ['192.168.4.1'];
  await wd.tick();
  curNow += 8_000;
  await wd.tick();
  assert.equal(restarts.length, 2);

  // Restart #3 (after 300s cooldown)
  await advanceAwake(350_000);
  lanIps = ['192.168.5.1'];
  await wd.tick();
  curNow += 8_000;
  await wd.tick();
  assert.equal(restarts.length, 3);

  // 4th attempt within 1 hour -> suppressed by max_restarts_per_hour
  await advanceAwake(350_000);
  lanIps = ['192.168.6.1'];
  await wd.tick();
  curNow += 8_000;
  await wd.tick();
  assert.equal(restarts.length, 3);
  assert.equal(events.at(-1).type, 'restart_suppressed');
  assert.equal(events.at(-1).code, 'max_restarts_per_hour');

  // Advance past 1 hour from Restart #1 (awake) -> 4th restart allowed
  await advanceAwake(restarts[0] + 3_600_001 - curNow);
  lanIps = ['192.168.7.1'];
  await wd.tick();
  curNow += 8_000;
  await wd.tick();
  assert.equal(restarts.length, 4);
});

test('settings-rpc, remote-view XSS escaping, and remote-cli integrate tunnel status hermetically', async (t) => {
  const { remoteDir, launchAgentsDir, pwaDistDir } = makeFakeRemoteDir(t);
  gwConfigMod.saveRemoteConfig({
    enabled: true,
    port: 18791,
    transport: 'cloudflare-access',
    allowedHosts: ['127.0.0.1', 'localhost', 'agy.example.com'],
    allowedOrigins: ['https://agy.example.com'],
    cfAccessTeamDomain: 'team.cloudflareaccess.com',
    cfAccessAud: 'aud-123',
  }, { remoteDir });

  // I8 safety: passing remoteDir alone must NOT probe 127.0.0.1:20241 or scan ~/Library/LaunchAgents
  let probeCalled = false;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes(':20241')) probeCalled = true;
    return origFetch(url, init);
  };
  t.after(() => { globalThis.fetch = origFetch; });

  const isolatedStatus = await rpcMod.getRemoteControlStatus({
    remoteDir,
    pwaDistDir,
    hostCount: 1,
    checkBinary: async () => true,
  });
  assert.equal(probeCalled, false, 'getRemoteControlStatus with remoteDir must not probe host metrics');
  assert.equal(isolatedStatus.tunnel, null);

  // Explicit hermetic launchAgentsDir + probeReady + persisted watchdog snapshot
  fs.writeFileSync(path.join(launchAgentsDir, 'com.agy.tunnel.plist'), makePlist({
    label: 'com.agy.tunnel',
    args: ['cloudflared', 'tunnel', '--protocol', 'quic', 'run', '18791'],
  }));
  gwConfigMod.writeJsonAtomic(path.join(remoteDir, 'tunnel-watchdog.json'), {
    active: true,
    updatedAt: 1_700_000_000_000,
    ready: false,
    reachable: true,
    readyConnections: 0,
    lastRestartAt: 1_700_000_000_000,
    lastRestartReason: '<img src=x onerror=alert(1)>',
    lastRestartOk: true,
    restartsLastHour: 1,
    service: { kind: 'launchd', label: 'com.agy.tunnel', protocol: 'quic', metricsAddr: '127.0.0.1:20241' },
  }, { mode: 0o600, dirMode: 0o700 });

  const probedStatus = await rpcMod.getRemoteControlStatus({
    remoteDir,
    pwaDistDir,
    platform: 'darwin',
    launchAgentsDir,
    hostCount: 1,
    probeReady: async () => ({ ok: false, reachable: true, status: 503, readyConnections: 0, connectorId: null }),
  });
  assert.equal(probedStatus.tunnel.probed, true);
  assert.equal(probedStatus.tunnel.ready, false);
  assert.equal(probedStatus.tunnel.readyConnections, 0);
  assert.equal(probedStatus.tunnel.service.protocol, 'quic');
  assert.equal(probedStatus.tunnel.lastRestartReason, '<img src=x onerror=alert(1)>');

  const diag = await rpcMod.runRemoteDiagnostics({
    remoteDir,
    pwaDistDir,
    platform: 'darwin',
    launchAgentsDir,
    checkBinary: async () => true,
    probeReady: async () => ({ ok: false, reachable: true, status: 503, readyConnections: 0 }),
  });
  assert.equal(diag.ok, true, 'warn items must keep diag.ok true');
  assert.ok(diag.items.some((x) => x.code === 'cloudflared_unready'));
  assert.ok(diag.items.some((x) => x.code === 'cloudflared_quic_unstable'));

  // remote-view.mjs renders tunnel status line safely as textContent without raw HTML injection
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  const doc = dom.window.document;
  try {
    const host = doc.createElement('div');
    host.appendChild(remViewMod.renderL2Remote({ remoteStatus: probedStatus }, { L: (_, en) => en, doc }));
    const statusEl = host.querySelector('[data-ms-remote-tunnel-status]');
    assert.ok(statusEl);
    assert.equal(host.querySelector('img'), null, 'tunnel restartReason must never parse as HTML element');
    assert.equal(host.innerHTML.includes('<img src=x'), false, 'tunnel restartReason must be HTML-escaped');
    assert.ok(host.innerHTML.includes('&lt;img src=x onerror=alert(1)&gt;'));
  } finally {
    dom.window.close();
  }

  // studio/cli.mjs remote status includes tunnel summary from tunnel-watchdog.json hermetically
  const cliOut = await new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [path.join(REPO, 'studio', 'cli.mjs'), 'remote', 'status'],
      {
        encoding: 'utf8',
        env: { ...process.env, MAGA_REMOTE_STATE_DIR: remoteDir, ANTI_CLAUDE_STATE_DIR: path.dirname(remoteDir) },
      },
      (err, stdout, stderr) => (err ? reject(Object.assign(err, { stderr })) : resolve(JSON.parse(stdout)))
    );
  });
  assert.equal(cliOut.ok, true);
  assert.equal(cliOut.tunnel.ready, false);
  assert.equal(cliOut.tunnel.protocol, 'quic');
  assert.equal(cliOut.tunnel.label, 'com.agy.tunnel');
  assert.equal(cliOut.tunnel.restartsLastHour, 1);
});

test('remote-bridge initializes and tears down tunnelWatchdog cleanly', async (t) => {
  const { root, remoteDir } = makeFakeRemoteDir(t, 'maga-wd-br-');
  const sockPath = gwConfigMod.resolveSockPath(root);
  const bridgeMod = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'remote-bridge.mjs')).href);

  const st = await bridgeMod.initRemoteBridge({
    env: { ...process.env, MAGA_REMOTE_STATE_DIR: remoteDir, MAGA_REMOTE_SOCK_PATH: sockPath },
    gatewayScript: path.join(root, 'missing-gw.mjs'),
  });
  t.after(async () => { await bridgeMod.shutdownRemoteBridge().catch(() => {}); });

  assert.ok(st.tunnelWatchdog);
  const res = await st.tunnelWatchdog.tick();
  assert.deepEqual(res, { active: false, state: 'inactive' });

  await bridgeMod.shutdownRemoteBridge();
  assert.equal(st.tunnelWatchdog, null);
});

test('normalizeMetricsAddr preserves explicit port 80 while rejecting portless and SSRF inputs', async (t) => {
  const { launchAgentsDir } = makeFakeRemoteDir(t);

  assert.equal(wdMod.normalizeMetricsAddr('127.0.0.1:80'), '127.0.0.1:80');
  assert.equal(wdMod.normalizeMetricsAddr(':80'), '127.0.0.1:80');
  assert.equal(wdMod.normalizeMetricsAddr('localhost:80'), 'localhost:80');
  assert.equal(wdMod.normalizeMetricsAddr('[::1]:80'), '[::1]:80');
  assert.equal(wdMod.normalizeMetricsAddr('http://127.0.0.1:80'), '127.0.0.1:80');
  assert.equal(wdMod.normalizeMetricsAddr('http://127.0.0.1:80/'), '127.0.0.1:80');
  assert.equal(wdMod.normalizeMetricsAddr('http://[::1]:80'), '[::1]:80');
  assert.equal(wdMod.normalizeMetricsAddr('0.0.0.0:80'), null);
  assert.equal(wdMod.normalizeMetricsAddr('0.0.0.0:80', { allowAnyBindToLoopback: true }), '127.0.0.1:80');
  assert.equal(wdMod.normalizeMetricsAddr('[::]:80', { allowAnyBindToLoopback: true }), '127.0.0.1:80');
  assert.equal(wdMod.normalizeMetricsAddr('http://0.0.0.0:80', { allowAnyBindToLoopback: true }), '127.0.0.1:80');

  for (const bad of [
    '127.0.0.1',
    'localhost',
    '[::1]',
    'http://127.0.0.1',
    'http://127.0.0.1/',
    'http://[::1]',
    'https://127.0.0.1:80',
    'evil.example.com:80',
    'http://127.0.0.1:80/ready',
    'http://user:pass@127.0.0.1:80',
    '127.0.0.1:80@evil.com',
    'http://127.0.0.1:80?',
  ]) {
    assert.equal(wdMod.normalizeMetricsAddr(bad), null, `expected null for ${bad}`);
  }

  let requestedUrl = null;
  const probe80 = await wdMod.probeCloudflaredReady({
    metricsAddr: 'http://127.0.0.1:80',
    fetchFn: async (url) => {
      requestedUrl = url;
      return { ok: true, status: 200, json: async () => ({ status: 200, readyConnections: 2 }) };
    },
  });
  assert.equal(probe80.ok, true);
  assert.equal(requestedUrl, 'http://127.0.0.1:80/ready');

  fs.writeFileSync(path.join(launchAgentsDir, 'com.agy.tunnel.plist'), makePlist({
    label: 'com.agy.tunnel',
    args: ['cloudflared', 'tunnel', '--metrics', ':80', 'run', '18791'],
  }));
  const svc = wdMod.discoverCloudflaredService({ platform: 'darwin', launchAgentsDir, env: {} });
  assert.equal(svc.metricsAddr, '127.0.0.1:80');
});

test('defaultExecRestart polls sc.exe query until STOPPED and fails closed on stop errors or timeouts', async (t) => {
  const winService = { kind: 'win-service', serviceName: 'CloudflaredAgy', protocol: 'auto', edgeIpVersion: 'auto', metricsAddr: '127.0.0.1:20241' };

  // 1. Polls STOP_PENDING -> STOPPED, then starts
  const calls1 = [];
  const sleeps1 = [];
  let queryStep = 0;
  const res1 = await wdMod.defaultExecRestart({
    service: winService,
    platform: 'win32',
    winStopTimeoutMs: 2000,
    winStopPollMs: 100,
    sleepFn: async (ms) => { sleeps1.push(ms); },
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
    },
  });
  assert.equal(res1.ok, true);
  assert.deepEqual(calls1, [
    ['sc.exe', 'stop', 'CloudflaredAgy'],
    ['sc.exe', 'query', 'CloudflaredAgy'],
    ['sc.exe', 'query', 'CloudflaredAgy'],
    ['sc.exe', 'query', 'CloudflaredAgy'],
    ['sc.exe', 'start', 'CloudflaredAgy'],
  ]);
  assert.deepEqual(sleeps1, [100, 100]);

  // 2. Service already stopped (1062 / not started) proceeds straight to start without polling
  const calls2 = [];
  const res2 = await wdMod.defaultExecRestart({
    service: winService,
    platform: 'win32',
    sleepFn: async () => { throw new Error('must_not_sleep'); },
    execFileFn: async (bin, args) => {
      calls2.push([bin, ...args]);
      if (args[0] === 'stop') {
        return { ok: false, stdout: '', stderr: '[SC] ControlService FAILED 1062:\n\nThe service has not been started.', code: 1062, error: 'Command failed' };
      }
      return { ok: true, stdout: 'STATE : 2  START_PENDING', stderr: '', error: null };
    },
  });
  assert.equal(res2.ok, true);
  assert.deepEqual(calls2, [
    ['sc.exe', 'stop', 'CloudflaredAgy'],
    ['sc.exe', 'start', 'CloudflaredAgy'],
  ]);

  // 3. Real sc.exe stop error aborts without calling start
  const calls3 = [];
  const res3 = await wdMod.defaultExecRestart({
    service: winService,
    platform: 'win32',
    execFileFn: async (bin, args) => {
      calls3.push([bin, ...args]);
      return { ok: false, stdout: '', stderr: 'Access is denied.', error: 'Command failed: access denied' };
    },
  });
  assert.equal(res3.ok, false);
  assert.deepEqual(calls3, [['sc.exe', 'stop', 'CloudflaredAgy']]);

  // 4. Timeout while stuck in STOP_PENDING never calls start, propagates error via watchdog
  const { remoteDir } = makeFakeRemoteDir(t);
  let curNow = 5_000_000;
  const calls4 = [];
  const wd = wdMod.createTunnelWatchdog({
    remoteDir,
    platform: 'win32',
    env: { AGY_CLOUDFLARED_SERVICE: 'CloudflaredAgy' },
    now: () => curNow,
    getLanIps: () => ['192.0.2.10'],
    readyFailThreshold: 1,
    winStopTimeoutMs: 500,
    winStopPollMs: 250,
    sleepFn: async (ms) => { curNow += ms; },
    execFileFn: async (bin, args) => {
      calls4.push([bin, ...args]);
      if (args[0] === 'stop' || args[0] === 'query') return { ok: true, stdout: 'STATE : 3  STOP_PENDING', stderr: '', error: null };
      return { ok: true, stdout: 'START_PENDING', stderr: '', error: null };
    },
    probeReady: async () => ({ ok: false, reachable: true, readyConnections: 0 }),
    readConfig: () => ({ enabled: true, transport: 'cloudflare-access' }),
  });
  const snap4 = await wd.tick();
  assert.equal(snap4.lastRestartOk, false);
  assert.match(String(snap4.lastRestartError), /stop_timeout/);
  assert.equal(calls4.some((c) => c[1] === 'start'), false, 'must never call sc.exe start when STOP_PENDING times out');
});

test('tunnel watchdog single-flight tick() coalesces concurrent calls and prevents double restarts', async (t) => {
  const { remoteDir, launchAgentsDir } = makeFakeRemoteDir(t);
  fs.writeFileSync(path.join(launchAgentsDir, 'com.agy.tunnel.plist'), makePlist({
    label: 'com.agy.tunnel',
    args: ['cloudflared', 'tunnel', '--protocol', 'http2', 'run', '18791'],
  }));

  let curNow = 10_000_000;
  let probeCalls = 0;
  let restartCalls = 0;
  let releaseProbe;
  const probeGate = new Promise((r) => { releaseProbe = r; });

  const wd = wdMod.createTunnelWatchdog({
    remoteDir,
    platform: 'darwin',
    launchAgentsDir,
    now: () => curNow,
    getLanIps: () => ['192.0.2.50'],
    readyFailThreshold: 1,
    probeReady: async () => {
      probeCalls += 1;
      await probeGate;
      return { ok: false, reachable: true, readyConnections: 0 };
    },
    execRestart: async () => {
      restartCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return { ok: true };
    },
    readConfig: () => ({ enabled: true, transport: 'cloudflare-access' }),
  });

  const p1 = wd.tick();
  const p2 = wd.tick();
  const p3 = wd.tick();
  assert.equal(p2, p1);
  assert.equal(p3, p1);
  releaseProbe();

  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(probeCalls, 1);
  assert.equal(restartCalls, 1);
  assert.equal(r1.restartsLastHour, 1);
  assert.deepEqual(r2, r1);
  assert.deepEqual(r3, r1);

  // Subsequent sequential tick runs normally once in-flight promise clears
  curNow += 31_000;
  const r4 = await wd.tick();
  assert.equal(probeCalls, 2);
  assert.equal(restartCalls, 1, 'cooldown still suppresses second restart');
  assert.equal(r4.active, true);
});

test('tunnel watchdog rechecks stopped after async probeReady and runRestart without publishing active snapshot', async (t) => {
  const { remoteDir, launchAgentsDir } = makeFakeRemoteDir(t);
  fs.writeFileSync(path.join(launchAgentsDir, 'com.agy.tunnel.plist'), makePlist({
    label: 'com.agy.tunnel',
    args: ['cloudflared', 'tunnel', '--protocol', 'http2', 'run', '18791'],
  }));

  // Case A: stop() called while probeReady is awaiting
  let releaseProbeA;
  let restartCalledA = false;
  const wdA = wdMod.createTunnelWatchdog({
    remoteDir,
    platform: 'darwin',
    launchAgentsDir,
    getLanIps: () => ['192.0.2.50'],
    readyFailThreshold: 1,
    probeReady: async () => {
      await new Promise((r) => { releaseProbeA = r; });
      return { ok: false, reachable: true, readyConnections: 0 };
    },
    execRestart: async () => {
      restartCalledA = true;
      return { ok: true };
    },
    readConfig: () => ({ enabled: true, transport: 'cloudflare-access' }),
  });
  const tickA = wdA.tick();
  await new Promise((r) => setTimeout(r, 5));
  wdA.stop();
  releaseProbeA();
  const resA = await tickA;
  assert.deepEqual(resA, { active: false, state: 'stopped' });
  assert.equal(restartCalledA, false);
  assert.equal(wdA.getStatus().active, false);
  assert.equal(wdA.getStatus().ready, false);
  assert.equal(wdMod.readTunnelWatchdogStatus(remoteDir), null);

  // Case B: stop() called while runRestart is awaiting after an earlier active tick persisted active:true
  let curNow = 20_000_000;
  let readyB = { ok: true, reachable: true, readyConnections: 4 };
  let releaseRestartB;
  const wdB = wdMod.createTunnelWatchdog({
    remoteDir,
    platform: 'darwin',
    launchAgentsDir,
    now: () => curNow,
    getLanIps: () => ['192.0.2.50'],
    readyFailThreshold: 1,
    probeReady: async () => readyB,
    execRestart: async () => {
      await new Promise((r) => { releaseRestartB = r; });
      return { ok: true };
    },
    readConfig: () => ({ enabled: true, transport: 'cloudflare-access' }),
  });
  const firstB = await wdB.tick();
  assert.equal(firstB.active, true);
  assert.equal(firstB.ready, true);
  assert.equal(wdMod.readTunnelWatchdogStatus(remoteDir).active, true);

  curNow += 31_000;
  readyB = { ok: false, reachable: true, readyConnections: 0 };
  const tickB = wdB.tick();
  await new Promise((r) => setTimeout(r, 5));
  wdB.stop();
  releaseRestartB();
  const resB = await tickB;
  assert.deepEqual(resB, { active: false, state: 'stopped' });
  assert.equal(wdB.getStatus().active, false);
  assert.equal(wdB.getStatus().ready, false);
  const diskAfterStop = wdMod.readTunnelWatchdogStatus(remoteDir);
  assert.equal(diskAfterStop.active, false);
  assert.equal(diskAfterStop.ready, false);
});

test('tunnel watchdog tracks st.active in getStatus(), clears stale disk active:true on inactive transition, and avoids redundant writes', async (t) => {
  const { remoteDir, launchAgentsDir } = makeFakeRemoteDir(t);
  fs.writeFileSync(path.join(launchAgentsDir, 'com.agy.tunnel.plist'), makePlist({
    label: 'com.agy.tunnel',
    args: ['cloudflared', 'tunnel', '--protocol', 'http2', 'run', '18791'],
  }));

  let curNow = 30_000_000;
  let enabled = true;
  const wd = wdMod.createTunnelWatchdog({
    remoteDir,
    platform: 'darwin',
    launchAgentsDir,
    now: () => curNow,
    getLanIps: () => ['192.0.2.60'],
    probeReady: async () => ({ ok: true, reachable: true, readyConnections: 4 }),
    readConfig: () => ({ enabled, transport: 'cloudflare-access' }),
  });

  // Before first tick -> inactive
  assert.equal(wd.getStatus().active, false);
  assert.equal(wd.getStatus().ready, false);

  // Active tick -> active: true, ready: true on memory and disk
  const activeSnap = await wd.tick();
  assert.equal(activeSnap.active, true);
  assert.equal(activeSnap.ready, true);
  assert.equal(wd.getStatus().active, true);
  assert.equal(wdMod.readTunnelWatchdogStatus(remoteDir).active, true);

  // Transition to disabled -> getStatus() & disk both become active: false, ready: false
  enabled = false;
  curNow += 1000;
  const inactiveRes = await wd.tick();
  assert.deepEqual(inactiveRes, { active: false, state: 'inactive' });
  assert.equal(wd.getStatus().active, false);
  assert.equal(wd.getStatus().ready, false);
  const diskInactive = wdMod.readTunnelWatchdogStatus(remoteDir);
  assert.equal(diskInactive.active, false);
  assert.equal(diskInactive.ready, false);

  // Subsequent idle ticks do NOT rewrite tunnel-watchdog.json
  const statusFile = path.join(remoteDir, 'tunnel-watchdog.json');
  const pastTime = new Date(1_700_000_000_000);
  fs.utimesSync(statusFile, pastTime, pastTime);
  await wd.tick();
  await wd.tick();
  assert.equal(Math.trunc(fs.statSync(statusFile).mtimeMs), pastTime.getTime(), 'idle ticks must not rewrite already-inactive snapshot');

  // Fresh watchdog instance seeing stale active:true on disk clears it once on first inactive tick
  gwConfigMod.writeJsonAtomic(statusFile, { active: true, ready: true, updatedAt: 123 }, { mode: 0o600, dirMode: 0o700 });
  const wdFresh = wdMod.createTunnelWatchdog({
    remoteDir,
    platform: 'darwin',
    launchAgentsDir,
    now: () => curNow + 5000,
    readConfig: () => ({ enabled: false, transport: 'cloudflare-access' }),
  });
  await wdFresh.tick();
  assert.equal(wdMod.readTunnelWatchdogStatus(remoteDir).active, false);
  assert.equal(wdMod.readTunnelWatchdogStatus(remoteDir).ready, false);
  fs.utimesSync(statusFile, pastTime, pastTime);
  await wdFresh.tick();
  assert.equal(Math.trunc(fs.statSync(statusFile).mtimeMs), pastTime.getTime(), 'fresh watchdog must not rewrite disk on subsequent idle ticks');
});
