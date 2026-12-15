/**
 * AGY Studio Remote Control — Cloudflare Tunnel Resilience Watchdog
 * Zero third-party dependencies (Node >= 22 built-ins only).
 */
import { execFileAsync } from '../stores/process.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAuditLogger } from '../../../remote/gateway/audit.mjs';
import { loadRemoteConfig, readJsonSafe, resolveRemoteDir, writeJsonAtomic } from '../../../remote/gateway/config.mjs';

const LABEL_RE = /^[A-Za-z0-9._-]{3,128}$/;
const WIN_SERVICE_RE = /^[A-Za-z0-9._-]{1,128}$/;
const DEFAULT_METRICS_ADDR = '127.0.0.1:20241';
const VIRTUAL_IFACE_RE = /docker|veth|br-|wsl|hyper-v|vethernet|tailscale|utun|tun|tap|loopback/i;
const HOUR_MS = 3_600_000;
const XML_ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decodeXml = (s) => String(s || '').replace(/&(amp|lt|gt|quot|apos);/g, (_, k) => XML_ENT[k]);

export function detectLocalLanIps(ifacesOverride = null) {
  const seen = new Set();
  for (const [name, list] of Object.entries(ifacesOverride || os.networkInterfaces() || {})) {
    if (VIRTUAL_IFACE_RE.test(name)) continue;
    for (const info of Array.isArray(list) ? list : []) {
      if (!info || info.internal || (info.family !== 'IPv4' && info.family !== 4)) continue;
      const addr = String(info.address || '').trim();
      const parts = addr.split('.').map(Number);
      if (parts.length !== 4) continue;
      const [a, b] = parts;
      if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) seen.add(addr);
    }
  }
  return Array.from(seen);
}

function extractPlistKeyString(xml, key) {
  const m = new RegExp(`<key>\\s*${key}\\s*</key>\\s*<string>([\\s\\S]*?)</string>`, 'i').exec(xml);
  return m ? decodeXml(m[1]).trim() : '';
}

function extractPlistTokens(xml) {
  const arrMatch = /<key>\s*ProgramArguments\s*<\/key>\s*<array>([\s\S]*?)<\/array>/i.exec(xml);
  const scope = arrMatch ? arrMatch[1] : xml;
  const tokens = [];
  for (const m of scope.matchAll(/<string>([\s\S]*?)<\/string>/gi)) {
    const val = decodeXml(m[1]).trim();
    if (!val) continue;
    if (/\s/.test(val) && /--(?:protocol|edge-ip-version|metrics)\b/.test(val)) tokens.push(...val.split(/\s+/));
    else tokens.push(val);
  }
  return tokens;
}

export function normalizeMetricsAddr(raw, { allowAnyBindToLoopback = false } = {}) {
  let s = String(raw || '').trim();
  if (!s || /[?#\\@]/.test(s)) return null;
  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      if (u.protocol !== 'http:' || (u.pathname !== '/' && u.pathname !== '') || u.username || u.password || u.search || u.hash) return null;
      s = s.replace(/^http:\/\//i, '');
    } catch { return null; }
  }
  s = s.replace(/\/$/, '');
  if (s.includes('/')) return null;
  if (s.startsWith(':')) s = `127.0.0.1${s}`;
  if (allowAnyBindToLoopback) s = s.replace(/^(?:0\.0\.0\.0|\[::\]):(\d+)$/, '127.0.0.1:$1');
  let u;
  try { u = new URL(`http://${s}`); } catch { return null; }
  const host = u.hostname.toLowerCase();
  if ((u.pathname !== '/' && u.pathname !== '') || u.username || u.password || u.search || u.hash) return null;
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]') return null;
  const portMatch = /:(\d+)$/.exec(s);
  const port = Number(u.port || portMatch?.[1] || 0);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? `${host}:${port}` : null;
}

function parseCloudflaredPlist(plistPath, xml) {
  const stem = path.basename(plistPath, '.plist');
  const rawLabel = extractPlistKeyString(xml, 'Label');
  const label = LABEL_RE.test(rawLabel) ? rawLabel : (LABEL_RE.test(stem) ? stem : '');
  const tokens = extractPlistTokens(xml);
  const flags = { protocol: 'auto', edgeIpVersion: 'auto', metricsAddr: DEFAULT_METRICS_ADDR };
  const flagMap = { '--protocol': 'protocol', '--edge-ip-version': 'edgeIpVersion', '--metrics': 'metricsAddr' };
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    const eq = tok.indexOf('=');
    const key = flagMap[eq > 0 ? tok.slice(0, eq) : tok];
    if (!key) continue;
    const rawVal = eq > 0 ? tok.slice(eq + 1) : (i + 1 < tokens.length ? tokens[++i] : '');
    if (!rawVal) continue;
    flags[key] = key === 'metricsAddr'
      ? (normalizeMetricsAddr(rawVal, { allowAnyBindToLoopback: true }) || DEFAULT_METRICS_ADDR)
      : rawVal.toLowerCase();
  }
  return { label, plistPath, ...flags };
}

export function discoverCloudflaredService({ platform = process.platform, launchAgentsDir, env = process.env, fsMod = fs } = {}) {
  const base = { protocol: 'auto', edgeIpVersion: 'auto', metricsAddr: DEFAULT_METRICS_ADDR };
  if (platform === 'win32') {
    const svc = typeof env?.AGY_CLOUDFLARED_SERVICE === 'string' ? env.AGY_CLOUDFLARED_SERVICE.trim() : '';
    return WIN_SERVICE_RE.test(svc) ? { kind: 'win-service', serviceName: svc, ...base } : { kind: 'probe-only', ...base };
  }
  if (platform !== 'darwin') return { kind: 'probe-only', ...base };

  const dir = launchAgentsDir ? path.resolve(launchAgentsDir) : path.join(env?.HOME || os.homedir(), 'Library', 'LaunchAgents');
  let entries = [];
  try { entries = fsMod.readdirSync(dir).filter((f) => f.endsWith('.plist')).sort(); } catch {}
  const readEntry = (file) => {
    const full = path.join(dir, file);
    try { return { file, plistPath: full, xml: fsMod.readFileSync(full, 'utf8') }; } catch { return null; }
  };

  const envLabel = typeof env?.AGY_CLOUDFLARED_LABEL === 'string' ? env.AGY_CLOUDFLARED_LABEL.trim() : '';
  if (LABEL_RE.test(envLabel)) {
    const matched = readEntry(`${envLabel}.plist`) || entries.map(readEntry).find((it) => it && extractPlistKeyString(it.xml, 'Label') === envLabel);
    return matched
      ? { kind: 'launchd', ...parseCloudflaredPlist(matched.plistPath, matched.xml), label: envLabel }
      : { kind: 'launchd', label: envLabel, plistPath: null, ...base };
  }

  const cfEntries = entries.map(readEntry).filter((it) => it && /cloudflared/i.test(it.xml));
  const preferred = cfEntries.filter((it) => /agy-tunnel|agy|18791/i.test(`${it.file}\n${it.xml}`));
  const chosen = preferred[0] || (cfEntries.length === 1 ? cfEntries[0] : null);
  const parsed = chosen ? parseCloudflaredPlist(chosen.plistPath, chosen.xml) : null;
  return parsed?.label ? { kind: 'launchd', ...parsed } : { kind: 'probe-only', label: null, plistPath: null, ...base };
}

export async function probeCloudflaredReady({ metricsAddr = DEFAULT_METRICS_ADDR, fetchFn = globalThis.fetch, timeoutMs = 2000 } = {}) {
  const norm = normalizeMetricsAddr(metricsAddr);
  if (!norm) return { ok: false, reachable: false, status: null, readyConnections: 0, connectorId: null, error: 'invalid_metrics_addr' };
  if (typeof fetchFn !== 'function') return { ok: false, reachable: false, status: null, readyConnections: 0, connectorId: null, error: 'fetch_unavailable' };
  try {
    const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined;
    const res = await fetchFn(`http://${norm}/ready`, { method: 'GET', ...(signal ? { signal } : {}) });
    const status = Number(res?.status ?? 0) || 0;
    const resOk = Boolean(res?.ok ?? (status >= 200 && status < 300));
    let data = null;
    try { data = typeof res?.json === 'function' ? await res.json() : (typeof res?.text === 'function' ? JSON.parse(await res.text()) : null); } catch {}
    const hasCount = typeof data?.readyConnections === 'number' && Number.isFinite(data.readyConnections);
    const readyConnections = hasCount ? data.readyConnections : (resOk ? null : 0);
    const ok = hasCount ? (resOk && readyConnections > 0) : resOk;
    const rawId = data?.connectorId ?? data?.connector_id;
    return {
      ok, reachable: true, status, readyConnections,
      connectorId: typeof rawId === 'string' && rawId.trim() ? rawId.trim() : null,
      error: ok ? null : (resOk ? 'no_ready_connections' : `http_${status || 'error'}`),
    };
  } catch (err) {
    return { ok: false, reachable: false, status: null, readyConnections: 0, connectorId: null, error: String(err?.code || err?.message || 'fetch_failed') };
  }
}

export function readTunnelWatchdogStatus(remoteDir = null) {
  const data = readJsonSafe(path.join(resolveRemoteDir(remoteDir), 'tunnel-watchdog.json'), null);
  return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
}

function isWinServiceStopped(res) {
  const out = String(res?.stdout || '');
  return /\bSTOPPED\b/i.test(out) && !/\bSTOP_PENDING\b/i.test(out);
}

function isWinServiceNotStarted(res) {
  if (res?.code === 1062) return true;
  const text = `${res?.stdout || ''}\n${res?.stderr || ''}\n${res?.error || ''}`;
  return /has not been started|\b1062\b|ERROR_SERVICE_NOT_ACTIVE|already stopped/i.test(text);
}

/**
 * Default OS-specific cloudflared restart handler (launchctl on macOS, sc.exe stop-wait-start on Windows).
 */
export async function defaultExecRestart({
  service, platform = process.platform, execFileFn = execFileAsync,
  sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)), winStopTimeoutMs = 10_000,
  winStopPollMs = 250, now = Date.now,
} = {}) {
  const runCmd = async (bin, args) => {
    try {
      const res = await execFileFn(bin, args);
      return res && typeof res === 'object' ? res : { ok: false, stdout: '', stderr: '', error: 'exec_failed' };
    } catch (err) {
      return { ok: false, stdout: '', stderr: '', code: err?.code, error: String(err?.message || err || 'exec_failed') };
    }
  };
  if (platform === 'darwin' && service?.kind === 'launchd' && LABEL_RE.test(service.label || '')) {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
    return runCmd('launchctl', ['kickstart', '-k', `gui/${uid}/${service.label}`]);
  }
  if (platform === 'win32' && service?.kind === 'win-service' && WIN_SERVICE_RE.test(service.serviceName || '')) {
    const stopRes = await runCmd('sc.exe', ['stop', service.serviceName]);
    const alreadyStopped = stopRes.ok ? isWinServiceStopped(stopRes) : isWinServiceNotStarted(stopRes);
    if (!stopRes.ok && !alreadyStopped) {
      return { ok: false, error: stopRes.error || stopRes.stderr || stopRes.stdout || 'sc_stop_failed' };
    }
    if (!alreadyStopped) {
      const timeoutMs = Number.isFinite(Number(winStopTimeoutMs)) ? Math.max(0, Number(winStopTimeoutMs)) : 10_000;
      const pollMs = Number.isFinite(Number(winStopPollMs)) && Number(winStopPollMs) > 0 ? Number(winStopPollMs) : 250;
      const deadline = Number(now()) + timeoutMs;
      let virtualElapsed = 0;
      while (true) {
        const queryRes = await runCmd('sc.exe', ['query', service.serviceName]);
        if (!queryRes.ok) {
          return { ok: false, error: queryRes.error || queryRes.stderr || queryRes.stdout || 'sc_query_failed' };
        }
        if (isWinServiceStopped(queryRes)) break;
        if (Number(now()) >= deadline || virtualElapsed >= timeoutMs) {
          return { ok: false, error: `win_service_stop_timeout:${service.serviceName}` };
        }
        const stepMs = Math.min(pollMs, Math.max(1, timeoutMs - virtualElapsed));
        await sleepFn(stepMs);
        virtualElapsed += stepMs;
      }
    }
    return runCmd('sc.exe', ['start', service.serviceName]);
  }
  return { ok: false, error: 'no_restart_target' };
}

export function createTunnelWatchdog({
  env = process.env, remoteDir: rawDir = null, platform = process.platform, now = Date.now,
  getLanIps = detectLocalLanIps, probeIntervalMs = 30_000, networkDebounceMs = 8_000,
  wakeGapMs = 150_000, wakeGraceMs = 10_000, readyFailThreshold = 3,
  restartCooldownMs = 300_000, maxRestartsPerHour = 3, ...opts
} = {}) {
  const remoteDir = resolveRemoteDir(rawDir, env);
  const statusFile = path.join(remoteDir, 'tunnel-watchdog.json');

  const st = {
    stopped: false, active: false, persistedActive: null, inFlightPromise: null,
    lastTickAt: 0, lastProbeAt: 0, lastNonEmptyLanKey: null, lastLanIps: [],
    pendingNetworkChangeAt: 0, wakeDetectedAt: 0, wakeSleepGapMs: 0, consecutiveReadyFailures: 0,
    lastProbe: null, lastRestartAt: 0, lastRestartReason: null, lastRestartOk: null,
    lastRestartError: null, restartHistory: [], cachedService: null, logger: opts.auditLogger || null,
  };

  const readConfig = () => { try { return opts.readConfig ? opts.readConfig() : loadRemoteConfig({ remoteDir }); } catch { return null; } };
  const buildSnapshot = (ts) => ({
    active: st.active, updatedAt: ts, service: st.cachedService,
    ready: st.active && Boolean(st.lastProbe?.ok) && st.lastProbe?.readyConnections !== 0,
    reachable: st.active && Boolean(st.lastProbe?.reachable),
    readyConnections: st.active ? (st.lastProbe?.readyConnections ?? null) : null,
    connectorId: st.active ? (st.lastProbe?.connectorId ?? null) : null,
    probeError: st.active ? (st.lastProbe?.error ?? null) : null,
    lastProbeAt: st.active ? (st.lastProbeAt || null) : null,
    consecutiveReadyFailures: st.active ? st.consecutiveReadyFailures : 0, lanIps: st.lastLanIps,
    pendingNetworkChangeAt: st.active ? (st.pendingNetworkChangeAt || null) : null,
    wakeDetectedAt: st.active ? (st.wakeDetectedAt || null) : null,
    lastRestartAt: st.lastRestartAt || null, lastRestartReason: st.lastRestartReason,
    lastRestartOk: st.lastRestartOk, lastRestartError: st.lastRestartError,
    restartsLastHour: st.restartHistory.filter((t) => ts - t < HOUR_MS).length,
  });

  function persistSnapshot(snap) {
    try {
      writeJsonAtomic(statusFile, snap, { mode: 0o600, dirMode: 0o700, platform });
      st.persistedActive = Boolean(snap.active);
      return true;
    } catch { return false; }
  }

  async function runRestart(service, reason, currentNow) {
    let res;
    try {
      res = opts.execRestart
        ? await opts.execRestart({ service, reason, platform })
        : await defaultExecRestart({
            service, platform, now,
            ...(opts.execFileFn ? { execFileFn: opts.execFileFn } : {}),
            ...(opts.sleepFn ? { sleepFn: opts.sleepFn } : {}),
            ...(opts.winStopTimeoutMs !== undefined ? { winStopTimeoutMs: opts.winStopTimeoutMs } : {}),
            ...(opts.winStopPollMs !== undefined ? { winStopPollMs: opts.winStopPollMs } : {}),
          });
    } catch (err) { res = { ok: false, error: String(err?.message || err || 'restart_failed') }; }
    const ok = res === undefined ? true : Boolean(res?.ok ?? true);
    Object.assign(st, {
      lastRestartAt: currentNow, lastRestartReason: reason, lastRestartOk: ok,
      lastRestartError: ok ? null : String(res?.error || 'restart_failed'),
      consecutiveReadyFailures: 0, pendingNetworkChangeAt: 0, wakeDetectedAt: 0, wakeSleepGapMs: 0,
    });
    st.restartHistory.push(currentNow);
    try {
      if (!st.logger) st.logger = createAuditLogger({ remoteDir, now });
      st.logger.append('tunnel_watchdog_restart', {
        reason, serviceKind: service.kind, label: service.label || service.serviceName || null,
        protocol: service.protocol, readyOk: Boolean(st.lastProbe?.ok),
        readyConnections: st.lastProbe?.readyConnections ?? null, restartOk: ok,
        ...(st.lastRestartError ? { error: st.lastRestartError } : {}),
      });
    } catch {}
    opts.onEvent?.({ type: 'restart', reason, ok, at: currentNow, service });
  }

  async function runTick() {
    if (st.stopped) return { active: false, state: 'stopped' };
    const cfg = readConfig();
    if (!cfg?.enabled || cfg.transport !== 'cloudflare-access') {
      const wasActive = st.active;
      Object.assign(st, {
        active: false, lastTickAt: 0, lastProbeAt: 0, lastNonEmptyLanKey: null, lastLanIps: [],
        pendingNetworkChangeAt: 0, wakeDetectedAt: 0, wakeSleepGapMs: 0, consecutiveReadyFailures: 0, lastProbe: null,
      });
      let shouldPersist = wasActive || st.persistedActive === true;
      if (!shouldPersist && st.persistedActive === null) {
        const existing = readTunnelWatchdogStatus(remoteDir);
        if (existing && existing.active !== false) shouldPersist = true;
        else st.persistedActive = false;
      }
      if (shouldPersist) persistSnapshot(buildSnapshot(Number(now())));
      return { active: false, state: 'inactive' };
    }
    const wasInactive = !st.active;
    st.active = true;
    const currentNow = Number(now());
    let dirty = wasInactive || st.lastProbeAt === 0;
    if (st.lastTickAt > 0 && currentNow - st.lastTickAt > wakeGapMs) {
      st.wakeDetectedAt = currentNow;
      st.wakeSleepGapMs = currentNow - st.lastTickAt;
      dirty = true;
    }
    st.lastTickAt = currentNow;

    let lanIps = [];
    try { const r = getLanIps(); lanIps = Array.isArray(r) ? [...r].map(String).filter(Boolean).sort() : []; } catch {}
    st.lastLanIps = lanIps;
    if (lanIps.length === 0) {
      if (st.pendingNetworkChangeAt) dirty = true;
      st.pendingNetworkChangeAt = 0;
    } else {
      const lanKey = lanIps.join(',');
      if (st.lastNonEmptyLanKey !== null && st.lastNonEmptyLanKey !== lanKey) { st.pendingNetworkChangeAt = currentNow; dirty = true; }
      st.lastNonEmptyLanKey = lanKey;
    }

    const networkDebounceDue = st.pendingNetworkChangeAt > 0 && currentNow - st.pendingNetworkChangeAt >= networkDebounceMs;
    const wakeGraceDue = st.wakeDetectedAt > 0 && currentNow - st.wakeDetectedAt >= wakeGraceMs;
    const intervalDue = st.lastProbeAt === 0 || currentNow - st.lastProbeAt >= probeIntervalMs;
    if (!st.cachedService || intervalDue) {
      st.cachedService = discoverCloudflaredService({ platform, launchAgentsDir: opts.launchAgentsDir, env, fsMod: opts.fsMod || fs });
    }
    const service = st.cachedService;

    if (intervalDue || networkDebounceDue || wakeGraceDue) {
      const raw = opts.probeReady ? await opts.probeReady({ metricsAddr: service.metricsAddr, service }) : await probeCloudflaredReady({ metricsAddr: service.metricsAddr });
      if (st.stopped) return { active: false, state: 'stopped' };
      st.lastProbe = {
        ok: Boolean(raw?.ok) && raw?.readyConnections !== 0,
        reachable: raw?.reachable !== undefined ? Boolean(raw.reachable) : Boolean(raw?.ok),
        readyConnections: raw?.readyConnections ?? null, connectorId: raw?.connectorId ?? null, error: raw?.error ?? null,
      };
      st.lastProbeAt = currentNow;
      st.consecutiveReadyFailures = st.lastProbe.ok ? 0 : (lanIps.length > 0 ? st.consecutiveReadyFailures + 1 : 0);
      dirty = true;
    }

    let triggerReason = null;
    if (lanIps.length > 0) {
      if (networkDebounceDue) { triggerReason = 'network_change'; st.pendingNetworkChangeAt = 0; }
      else if (wakeGraceDue) {
        const lowConn = st.lastProbe?.readyConnections !== null && st.lastProbe?.readyConnections < 2;
        if (!st.lastProbe?.ok || lowConn || (service.protocol !== 'http2' && st.wakeSleepGapMs >= 15 * 60_000)) triggerReason = 'sleep_wake';
      } else if (st.consecutiveReadyFailures >= readyFailThreshold) triggerReason = 'ready_failed';
      if (wakeGraceDue) { st.wakeDetectedAt = 0; st.wakeSleepGapMs = 0; dirty = true; }
    }

    const hasTarget = Boolean((service.kind === 'launchd' && service.label) || (service.kind === 'win-service' && service.serviceName) || typeof opts.execRestart === 'function');
    if (triggerReason && lanIps.length > 0 && hasTarget) {
      st.restartHistory = st.restartHistory.filter((ts) => currentNow - ts < HOUR_MS);
      const inCooldown = st.lastRestartAt > 0 && currentNow - st.lastRestartAt < restartCooldownMs;
      if (inCooldown || st.restartHistory.length >= maxRestartsPerHour) {
        opts.onEvent?.({ type: 'restart_suppressed', reason: triggerReason, code: inCooldown ? 'cooldown' : 'max_restarts_per_hour', at: currentNow });
      } else {
        await runRestart(service, triggerReason, currentNow);
        if (st.stopped) return { active: false, state: 'stopped' };
        dirty = true;
      }
    }

    if (st.stopped) return { active: false, state: 'stopped' };
    const snap = buildSnapshot(currentNow);
    if (dirty) persistSnapshot(snap);
    return snap;
  }

  function tick() {
    if (st.stopped) return Promise.resolve({ active: false, state: 'stopped' });
    if (st.inFlightPromise) return st.inFlightPromise;
    const p = runTick().finally(() => {
      if (st.inFlightPromise === p) st.inFlightPromise = null;
    });
    st.inFlightPromise = p;
    return p;
  }

  return {
    tick,
    getStatus: () => buildSnapshot(Number(now())),
    stop: () => {
      st.stopped = true;
      const wasPersistedActive = st.persistedActive === true;
      Object.assign(st, { active: false, lastProbe: null, lastLanIps: [] });
      if (wasPersistedActive) persistSnapshot(buildSnapshot(Number(now())));
    },
  };
}
