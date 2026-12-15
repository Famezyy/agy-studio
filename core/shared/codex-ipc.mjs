/**
 * Narrow authenticated local IPC bridge between standalone `maga-codex` MCP workers
 * and the optional Desktop Daemon (`codex.mcpJobs.*`). Pure Node built-ins only (L1).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const MAX_CODEX_IPC_LINE_BYTES = 256 * 1024;
export const isCodexWindowsNamedPipe = (p) => typeof p === 'string' && p.startsWith('\\\\.\\pipe\\');

export function resolveCodexMcpIpcPaths({ stateDir, homeDir, env = process.env, platform = process.platform } = {}) {
  const baseState = stateDir || (typeof env?.AGY_STUDIO_STATE_DIR === 'string' && env.AGY_STUDIO_STATE_DIR.trim())
    || path.join(homeDir || os.homedir(), '.gemini', 'antigravity', 'anti-claude');
  const resolvedDir = path.resolve(baseState);
  const tokenPath = path.join(resolvedDir, 'codex-mcp-ipc.token');
  const rawOverride = typeof env?.AGY_CODEX_MCP_SOCK === 'string' ? env.AGY_CODEX_MCP_SOCK.trim() : '';
  if (isCodexWindowsNamedPipe(rawOverride)) return { stateDir: resolvedDir, sockPath: rawOverride, tokenPath };
  const override = rawOverride && path.resolve(rawOverride);
  if (platform === 'win32') {
    const hash16 = crypto.createHash('sha256').update(override || resolvedDir).digest('hex').slice(0, 16);
    return { stateDir: resolvedDir, sockPath: `\\\\.\\pipe\\agy-cdx-mcp-${hash16}`, tokenPath };
  }
  if (override) return { stateDir: resolvedDir, sockPath: override, tokenPath };
  const candidate = path.join(resolvedDir, 'codex-mcp.sock');
  if (Buffer.byteLength(candidate, 'utf8') > 95) {
    const hash12 = crypto.createHash('sha256').update(resolvedDir).digest('hex').slice(0, 12);
    return { stateDir: resolvedDir, sockPath: path.join(os.tmpdir(), `agy-cdx-${hash12}`, 'm.sock'), tokenPath };
  }
  return { stateDir: resolvedDir, sockPath: candidate, tokenPath };
}

export function verifyCodexIpcToken(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !provided || !expected) return false;
  const a = Buffer.from(provided, 'utf8'), b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function createCodexMcpIpcClient({
  instanceId = `mcp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`,
  onControlCommand = null, fsImpl = fs, netImpl = net, reconnectBaseMs = 500, ...pathOpts
} = {}) {
  const { sockPath, tokenPath } = resolveCodexMcpIpcPaths(pathOpts);
  let socket = null, connecting = false, closed = false, lastSnapshotGetter = null;
  let reconnectTimer = null, reconnectAttempt = 0;
  const pendingFrames = [];
  const clearReconnect = () => { if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; } };
  const hasActiveWork = () => pendingFrames.length > 0
    || (typeof lastSnapshotGetter === 'function' && (lastSnapshotGetter()?.length || 0) > 0);
  const scheduleReconnect = () => {
    if (closed || reconnectTimer || connecting || (socket && !socket.destroyed) || !hasActiveWork()) return;
    const base = Math.max(20, Number(reconnectBaseMs) || 500);
    const delayMs = Math.min(5000, base * (2 ** Math.min(reconnectAttempt, 4)));
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => { reconnectTimer = null; ensureConnected(); }, delayMs);
    reconnectTimer.unref?.();
  };
  const readToken = () => {
    try { return fsImpl.existsSync(tokenPath) ? String(fsImpl.readFileSync(tokenPath, 'utf8') || '').trim() : ''; }
    catch { return ''; }
  };
  const sendRaw = (obj) => {
    if (!socket || socket.destroyed || !socket.writable) return false;
    try { socket.write(`${JSON.stringify(obj)}\n`); return true; } catch { return false; }
  };
  const handleLine = (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg?.type !== 'control' || typeof onControlCommand !== 'function') return;
    const reqId = msg.reqId;
    Promise.resolve().then(() => onControlCommand(msg)).then(
      (res) => { if (reqId) sendRaw({ type: 'control_reply', reqId, instanceId, ...(res && typeof res === 'object' ? res : { ok: Boolean(res) }) }); },
      (err) => { if (reqId) sendRaw({ type: 'control_reply', reqId, instanceId, ok: false, code: 'control_error', message: String(err?.message || err) }); },
    );
  };
  function ensureConnected() {
    if (closed || connecting || (socket && !socket.destroyed)) return;
    const token = readToken();
    if (!token) { scheduleReconnect(); return; }
    if (!isCodexWindowsNamedPipe(sockPath)) {
      try { if (!fsImpl.existsSync(sockPath)) { scheduleReconnect(); return; } } catch { scheduleReconnect(); return; }
    }
    connecting = true;
    let client;
    try { client = netImpl.createConnection(sockPath); } catch { connecting = false; scheduleReconnect(); return; }
    client.unref?.();
    let buf = '';
    client.once('connect', () => {
      connecting = false; reconnectAttempt = 0; clearReconnect(); socket = client;
      sendRaw({ type: 'hello', token, instanceId, pid: process.pid });
      const snap = typeof lastSnapshotGetter === 'function' ? lastSnapshotGetter() : null;
      if (Array.isArray(snap)) for (const j of snap) sendRaw({ type: 'job_update', instanceId, job: j });
      while (pendingFrames.length > 0) sendRaw(pendingFrames.shift());
    });
    client.on('data', (chunk) => {
      buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (buf.length > MAX_CODEX_IPC_LINE_BYTES) { buf = ''; client.destroy(); return; }
      const parts = buf.split('\n'); buf = parts.pop() || '';
      for (const p of parts) if (p.trim()) handleLine(p.trim());
    });
    const reset = () => { connecting = false; if (socket === client) socket = null; scheduleReconnect(); };
    client.on('error', reset); client.on('close', reset);
  }
  return {
    instanceId,
    setSnapshotProvider: (fn) => { lastSnapshotGetter = fn; },
    ensureConnected,
    publishJobUpdate(jobSnapshot) {
      if (closed || !jobSnapshot) return;
      const frame = { type: 'job_update', instanceId, job: jobSnapshot };
      if (sendRaw(frame)) return;
      if (pendingFrames.length >= 32) pendingFrames.shift();
      pendingFrames.push(frame);
      ensureConnected();
    },
    close() {
      closed = true; clearReconnect(); pendingFrames.length = 0;
      if (socket && !socket.destroyed) { try { socket.destroy(); } catch {} }
      socket = null;
    },
  };
}
