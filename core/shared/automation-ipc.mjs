/**
 * Authenticated local IPC client & path resolver for the Automation Broker
 * (`maga-browser`, `maga-computer-use`, and persistent `browser-host`).
 * Pure Node built-ins + L1 shared modules only.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { writeAtomicUtf8 } from './fs-atomic.mjs';
import {
  AUTOMATION_PROTOCOL_VERSION,
  ERROR_CODES,
  MAX_AUTOMATION_IPC_LINE_BYTES,
  MAX_CONTROL_BYTES,
  MAX_DATA_ENVELOPE_BYTES,
  measureUtf8Bytes,
} from './automation-protocol.mjs';

export const isAutomationWindowsNamedPipe = (p) => typeof p === 'string' && p.startsWith('\\\\.\\pipe\\');

export function resolveAutomationIpcPaths({ stateDir, homeDir, env = process.env, platform = process.platform } = {}) {
  const trimEnv = (val) => (typeof val === 'string' ? val.trim() : '');
  const baseState = stateDir
    || trimEnv(env?.AGY_STUDIO_STATE_DIR)
    || trimEnv(env?.ANTI_CLAUDE_STATE_DIR)
    || path.join(homeDir || os.homedir(), '.gemini', 'antigravity', 'anti-claude');
  const resolvedDir = path.resolve(baseState);
  const tokenPath = path.join(resolvedDir, 'automation-broker.token');
  const rawOverride = trimEnv(env?.AGY_AUTOMATION_SOCK);
  if (isAutomationWindowsNamedPipe(rawOverride)) {
    return { stateDir: resolvedDir, sockPath: rawOverride, tokenPath };
  }
  const override = rawOverride ? path.resolve(rawOverride) : '';
  if (platform === 'win32') {
    const hash16 = crypto.createHash('sha256').update(override || resolvedDir).digest('hex').slice(0, 16);
    return { stateDir: resolvedDir, sockPath: `\\\\.\\pipe\\agy-auto-${hash16}`, tokenPath };
  }
  if (override) return { stateDir: resolvedDir, sockPath: override, tokenPath };
  const candidate = path.join(resolvedDir, 'automation-broker.sock');
  if (Buffer.byteLength(candidate, 'utf8') > 95) {
    const hash12 = crypto.createHash('sha256').update(resolvedDir).digest('hex').slice(0, 12);
    return { stateDir: resolvedDir, sockPath: path.join(os.tmpdir(), `agy-auto-${hash12}`, 'b.sock'), tokenPath };
  }
  return { stateDir: resolvedDir, sockPath: candidate, tokenPath };
}

export function verifyAutomationIpcToken(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !provided || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function ensureAutomationIpcToken(tokenPath, { fsImpl = fs } = {}) {
  try {
    if (fsImpl.existsSync(tokenPath)) {
      const existing = String(fsImpl.readFileSync(tokenPath, 'utf8') || '').trim();
      if (existing.length >= 32) return existing;
    }
  } catch {}
  const token = crypto.randomBytes(32).toString('hex');
  try {
    if (fsImpl === fs) {
      writeAtomicUtf8(tokenPath, `${token}\n`, { mode: 0o600, dirMode: 0o700 });
    } else {
      fsImpl.mkdirSync(path.dirname(tokenPath), { recursive: true, mode: 0o700 });
      fsImpl.writeFileSync(tokenPath, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
    }
  } catch {}
  return token;
}

export function createAutomationIpcClient({
  clientRole = 'mcp',
  clientId = `${clientRole}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`,
  metadata = {},
  onEvent = null,
  onWelcome = null,
  onDisconnect = null,
  reconnect = true,
  reconnectBaseMs = 300,
  maxReconnectMs = 5000,
  requestTimeoutMs = 30_000,
  fsImpl = fs,
  netImpl = net,
  ...pathOpts
} = {}) {
  const { sockPath, tokenPath } = resolveAutomationIpcPaths(pathOpts);
  let socket = null;
  let connecting = false;
  let closed = false;
  let authenticated = false;
  let brokerEpoch = '';
  let reconnectTimer = null;
  let reconnectAttempt = 0;
  const pending = new Map();
  const connectWaiters = [];

  const clearReconnect = () => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const failPending = (code, message) => {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(Object.assign(new Error(message), { code }));
      pending.delete(id);
    }
    while (connectWaiters.length > 0) {
      const w = connectWaiters.shift();
      clearTimeout(w.timer);
      w.reject(Object.assign(new Error(message), { code }));
    }
  };

  const readToken = () => {
    try {
      return fsImpl.existsSync(tokenPath) ? String(fsImpl.readFileSync(tokenPath, 'utf8') || '').trim() : '';
    } catch {
      return '';
    }
  };

  const writeEnvelope = (obj, maxBytes = MAX_DATA_ENVELOPE_BYTES) => {
    if (!socket || socket.destroyed || !socket.writable) return false;
    const raw = JSON.stringify(obj);
    if (Buffer.byteLength(raw, 'utf8') > maxBytes) {
      throw Object.assign(new Error(`IPC payload exceeds ${maxBytes} bytes`), { code: ERROR_CODES.PAYLOAD_TOO_LARGE });
    }
    try {
      socket.write(`${raw}\n`);
      return true;
    } catch {
      return false;
    }
  };

  const scheduleReconnect = () => {
    if (closed || !reconnect || reconnectTimer || connecting || (socket && !socket.destroyed)) return;
    const base = Math.max(20, Number(reconnectBaseMs) || 300);
    const delayMs = Math.min(maxReconnectMs, base * (2 ** Math.min(reconnectAttempt, 5)));
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      ensureConnected();
    }, delayMs);
    reconnectTimer.unref?.();
  };

  const handleLine = (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg?.type === 'welcome') {
      authenticated = true;
      brokerEpoch = String(msg.brokerEpoch || '');
      while (connectWaiters.length > 0) {
        const w = connectWaiters.shift();
        clearTimeout(w.timer);
        w.resolve({ brokerEpoch, welcome: msg });
      }
      try { onWelcome?.(msg); } catch {}
      return;
    }
    if (msg?.type === 'result' && typeof msg.requestId === 'string' && pending.has(msg.requestId)) {
      const entry = pending.get(msg.requestId);
      pending.delete(msg.requestId);
      clearTimeout(entry.timer);
      entry.resolve(msg);
      return;
    }
    try { onEvent?.(msg); } catch {}
  };

  function ensureConnected() {
    if (closed || connecting || (socket && !socket.destroyed)) return;
    const token = readToken();
    if (!token) {
      scheduleReconnect();
      return;
    }
    if (!isAutomationWindowsNamedPipe(sockPath)) {
      try {
        if (!fsImpl.existsSync(sockPath)) {
          scheduleReconnect();
          return;
        }
      } catch {
        scheduleReconnect();
        return;
      }
    }
    connecting = true;
    let client;
    try {
      client = netImpl.createConnection(sockPath);
    } catch {
      connecting = false;
      scheduleReconnect();
      return;
    }
    client.unref?.();
    let buf = '';
    client.once('connect', () => {
      connecting = false;
      reconnectAttempt = 0;
      clearReconnect();
      socket = client;
      try {
        writeEnvelope({
          type: 'hello',
          version: AUTOMATION_PROTOCOL_VERSION,
          token,
          clientRole,
          clientId,
          pid: process.pid,
          metadata,
        }, MAX_CONTROL_BYTES);
      } catch {
        client.destroy();
      }
    });
    client.on('data', (chunk) => {
      buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (Buffer.byteLength(buf, 'utf8') > MAX_AUTOMATION_IPC_LINE_BYTES) {
        buf = '';
        client.destroy();
        return;
      }
      const parts = buf.split('\n');
      buf = parts.pop() || '';
      for (const p of parts) {
        if (p.trim()) handleLine(p.trim());
      }
    });
    const onDown = () => {
      const wasAuth = authenticated;
      connecting = false;
      authenticated = false;
      if (socket === client) socket = null;
      failPending('broker_disconnected', 'Automation broker connection closed');
      if (wasAuth) {
        try { onDisconnect?.({ brokerEpoch }); } catch {}
      }
      scheduleReconnect();
    };
    client.on('error', onDown);
    client.on('close', onDown);
  }

  function waitReady(timeoutMs = 5000) {
    if (authenticated && socket && !socket.destroyed) {
      return Promise.resolve({ brokerEpoch });
    }
    ensureConnected();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = connectWaiters.findIndex((w) => w.resolve === resolve);
        if (idx >= 0) connectWaiters.splice(idx, 1);
        reject(Object.assign(new Error('Automation broker unavailable'), { code: 'broker_unavailable' }));
      }, timeoutMs);
      connectWaiters.push({ resolve, reject, timer });
    });
  }

  async function request(operation, args = {}, {
    taskId,
    taskGen,
    leaseId,
    approvalId,
    requestId = `req-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`,
    timeoutMs = requestTimeoutMs,
  } = {}) {
    await waitReady(Math.min(timeoutMs, 5000));
    const envelope = {
      type: 'request',
      version: AUTOMATION_PROTOCOL_VERSION,
      requestId,
      brokerEpoch,
      operation,
      arguments: args,
      timeoutMs,
      ...(taskId !== undefined ? { taskId } : {}),
      ...(taskGen !== undefined ? { taskGen } : {}),
      ...(leaseId !== undefined ? { leaseId } : {}),
      ...(approvalId !== undefined ? { approvalId } : {}),
    };
    if (measureUtf8Bytes(envelope) > MAX_CONTROL_BYTES) {
      throw Object.assign(new Error('Control request exceeds 16 KiB budget'), { code: ERROR_CODES.PAYLOAD_TOO_LARGE });
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(requestId);
        reject(Object.assign(new Error(`Automation request timed out: ${operation}`), { code: 'request_timeout' }));
      }, timeoutMs);
      pending.set(requestId, { resolve, reject, timer });
      if (!writeEnvelope(envelope, MAX_CONTROL_BYTES)) {
        clearTimeout(timer);
        pending.delete(requestId);
        reject(Object.assign(new Error('Automation broker socket not writable'), { code: 'broker_unavailable' }));
      }
    });
  }

  return {
    clientId,
    sockPath,
    tokenPath,
    ensureConnected,
    waitReady,
    request,
    send(envelope, maxBytes = MAX_DATA_ENVELOPE_BYTES) {
      return writeEnvelope(envelope, maxBytes);
    },
    isConnected: () => Boolean(authenticated && socket && !socket.destroyed),
    getBrokerEpoch: () => brokerEpoch,
    close() {
      closed = true;
      authenticated = false;
      clearReconnect();
      failPending('client_closed', 'Automation IPC client closed');
      if (socket && !socket.destroyed) {
        try { socket.destroy(); } catch {}
      }
      socket = null;
    },
  };
}
