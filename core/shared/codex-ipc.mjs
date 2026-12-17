/**
 * Narrow authenticated local IPC bridge between standalone `maga-codex` MCP workers
 * and the optional Desktop Daemon (`codex.mcpJobs.*`). Pure Node built-ins only (L1).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { writeAtomicUtf8 } from './fs-atomic.mjs';

export const MAX_CODEX_IPC_LINE_BYTES = 256 * 1024;
export const CODEX_TOOL_CLAIMS_DIR = 'codex-tool-claims';
export const SAFE_CODEX_CID_RE = /^[A-Za-z0-9._-]{2,128}$/;
const VALID_CLAIM_TOOLS = new Set(['codex_review', 'codex_exec', 'codex_resume']);
const DEFAULT_CLAIM_TTL_MS = 30_000;
const MAX_CODEX_TOOL_CLAIMS = 32;
const CLAIM_FILE_RE = /^claim-.*\.json$/;
const STALE_AUX_FILE_RE = /^(?:\.(?:taken|tmp)-|claim-.*\.json\.tmp-)/;

export const isCodexWindowsNamedPipe = (p) => typeof p === 'string' && p.startsWith('\\\\.\\pipe\\');

export function resolveCodexMcpIpcPaths({ stateDir, homeDir, env = process.env, platform = process.platform } = {}) {
  const trimEnv = (val) => (typeof val === 'string' ? val.trim() : '');
  const baseState = stateDir
    || trimEnv(env?.AGY_STUDIO_STATE_DIR)
    || trimEnv(env?.ANTI_CLAUDE_STATE_DIR)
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

export function resolveCodexToolClaimsDir(pathOpts = {}) {
  return path.join(resolveCodexMcpIpcPaths(pathOpts).stateDir, CODEX_TOOL_CLAIMS_DIR);
}

export function hashCodexPrompt(prompt) {
  const trimmed = typeof prompt === 'string' ? prompt.trim() : String(prompt || '').trim();
  if (!trimmed) return '';
  return crypto.createHash('sha256').update(trimmed, 'utf8').digest('hex').slice(0, 16);
}

function normalizeSafeCodexCid(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return SAFE_CODEX_CID_RE.test(s) ? s : '';
}

function resolveNowMs(nowOpt) {
  if (typeof nowOpt === 'function') {
    const v = Number(nowOpt());
    return Number.isFinite(v) ? v : Date.now();
  }
  if (Number.isFinite(nowOpt)) return Number(nowOpt);
  return Date.now();
}

function canonicalizeClaimCwd(rawCwd, { fsImpl = fs, platform = process.platform } = {}) {
  const s = typeof rawCwd === 'string' ? rawCwd.trim() : '';
  if (!s) return '';
  const isWin = platform === 'win32' || /^[a-z]:[\\/]/i.test(s);
  let resolved = '';
  try {
    if (typeof fsImpl?.existsSync === 'function' && fsImpl.existsSync(s)) {
      if (typeof fsImpl.realpathSync?.native === 'function') resolved = fsImpl.realpathSync.native(s);
      else if (typeof fsImpl.realpathSync === 'function') resolved = fsImpl.realpathSync(s);
    }
  } catch {}
  if (!resolved) {
    try { resolved = isWin ? path.win32.resolve(s) : path.resolve(s); } catch { resolved = s; }
  }
  const norm = String(resolved).replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  return isWin ? norm.toLowerCase() : norm;
}

function safeUnlink(filePath, fsImpl) {
  try {
    if (typeof fsImpl?.unlinkSync === 'function') fsImpl.unlinkSync(filePath);
    else if (typeof fsImpl?.rmSync === 'function') fsImpl.rmSync(filePath, { force: true });
  } catch {}
}

function readClaimFile(fullPath, fsImpl) {
  let raw;
  try {
    raw = fsImpl.readFileSync(fullPath, 'utf8');
  } catch (err) {
    return { status: err?.code === 'ENOENT' ? 'missing' : 'io_error' };
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Number.isFinite(parsed.ts)) {
      return { status: 'ok', claim: parsed };
    }
  } catch {}
  return { status: 'malformed' };
}

function pruneClaimsDir(claimsDir, { fsImpl, now, ttlMs, maxKeep }) {
  let entries;
  try {
    entries = fsImpl.readdirSync(claimsDir);
  } catch {
    return;
  }
  const live = [];
  for (const name of entries) {
    const fullPath = path.join(claimsDir, name);
    if (STALE_AUX_FILE_RE.test(name)) {
      try {
        const st = typeof fsImpl?.statSync === 'function' ? fsImpl.statSync(fullPath) : null;
        if (st && Number.isFinite(st.mtimeMs) && now - st.mtimeMs > ttlMs) {
          safeUnlink(fullPath, fsImpl);
        }
      } catch {}
      continue;
    }
    if (!CLAIM_FILE_RE.test(name)) continue;
    const res = readClaimFile(fullPath, fsImpl);
    if (res.status === 'malformed') {
      safeUnlink(fullPath, fsImpl);
      continue;
    }
    if (res.status !== 'ok') continue;
    if (now - res.claim.ts > ttlMs) {
      safeUnlink(fullPath, fsImpl);
      continue;
    }
    live.push({ name, fullPath, ts: res.claim.ts });
  }
  if (live.length > maxKeep) {
    live.sort((a, b) => (a.ts - b.ts) || a.name.localeCompare(b.name));
    const excess = live.length - maxKeep;
    for (let i = 0; i < excess; i += 1) safeUnlink(live[i].fullPath, fsImpl);
  }
}

export function recordCodexToolClaim(
  { conversationId, parentConversationId = '', rootConversationId = '', tool, cwd = '', prompt = '', sessionId = '' } = {},
  opts = {},
) {
  const cid = normalizeSafeCodexCid(conversationId);
  const normTool = typeof tool === 'string' ? tool.trim() : '';
  if (!cid || !VALID_CLAIM_TOOLS.has(normTool)) return null;
  const parentCid = normalizeSafeCodexCid(parentConversationId);
  const rootCid = normalizeSafeCodexCid(rootConversationId);
  const fsImpl = opts.fsImpl || opts.fsMod || fs;
  const platform = opts.platform || process.platform;
  const now = resolveNowMs(opts.now);
  const ttlMs = Number.isFinite(opts.ttlMs) && opts.ttlMs > 0 ? opts.ttlMs : DEFAULT_CLAIM_TTL_MS;
  const claimsDir = resolveCodexToolClaimsDir({ ...opts, platform });
  const claim = {
    claimId: `clm-${crypto.randomBytes(6).toString('hex')}`,
    conversationId: cid,
    parentConversationId: parentCid,
    rootConversationId: rootCid,
    tool: normTool,
    cwd: canonicalizeClaimCwd(cwd, { fsImpl, platform }),
    promptHash: hashCodexPrompt(prompt),
    sessionId: typeof sessionId === 'string' ? sessionId.trim().slice(0, 128) : '',
    ts: now,
  };
  try {
    fsImpl.mkdirSync(claimsDir, { recursive: true, mode: 0o700 });
    try {
      pruneClaimsDir(claimsDir, { fsImpl, now, ttlMs, maxKeep: MAX_CODEX_TOOL_CLAIMS - 1 });
    } catch {}
    const tsPrefix = String(Math.max(0, Math.floor(now))).padStart(15, '0');
    const claimPath = path.join(claimsDir, `claim-${tsPrefix}-${crypto.randomBytes(6).toString('hex')}.json`);
    writeAtomicUtf8(claimPath, `${JSON.stringify(claim)}\n`, {
      fsImpl, platform, mode: 0o600, dirMode: 0o700, enforceMode: true,
    });
    return claim;
  } catch {
    return null;
  }
}

export function consumeCodexToolClaim(
  { tool = '', cwd = '', prompt = '', sessionId = '' } = {},
  opts = {},
) {
  const promptHash = hashCodexPrompt(prompt);
  if (!promptHash) return null;

  const fsImpl = opts.fsImpl || opts.fsMod || fs;
  const platform = opts.platform || process.platform;
  const now = resolveNowMs(opts.now);
  const ttlMs = Number.isFinite(opts.ttlMs) && opts.ttlMs > 0 ? opts.ttlMs : DEFAULT_CLAIM_TTL_MS;
  const claimsDir = resolveCodexToolClaimsDir({ ...opts, platform });

  let entries;
  try {
    entries = fsImpl.readdirSync(claimsDir);
  } catch {
    return null;
  }
  if (!Array.isArray(entries) || entries.length === 0) return null;

  const live = [];
  for (const name of entries) {
    if (!CLAIM_FILE_RE.test(name)) continue;
    const fullPath = path.join(claimsDir, name);
    const res = readClaimFile(fullPath, fsImpl);
    if (res.status === 'malformed') {
      safeUnlink(fullPath, fsImpl);
      continue;
    }
    if (res.status !== 'ok') continue;
    if (now - res.claim.ts > ttlMs) {
      safeUnlink(fullPath, fsImpl);
      continue;
    }
    const cid = normalizeSafeCodexCid(res.claim.conversationId);
    if (!cid) {
      safeUnlink(fullPath, fsImpl);
      continue;
    }
    live.push({ name, fullPath, claim: res.claim, cid });
  }
  if (live.length === 0) return null;

  const normTool = typeof tool === 'string' ? tool.trim() : '';
  const normCwd = canonicalizeClaimCwd(cwd, { fsImpl, platform });
  const normSessionId = typeof sessionId === 'string' ? sessionId.trim().slice(0, 128) : '';

  let candidates = live.filter(({ claim: c }) => {
    if (normTool && c.tool !== normTool) return false;
    if (c.promptHash !== promptHash) return false;
    const claimSessionId = typeof c.sessionId === 'string' ? c.sessionId.trim().slice(0, 128) : '';
    if (claimSessionId !== normSessionId) return false;
    const claimCwd = typeof c.cwd === 'string' ? c.cwd : '';
    if (normCwd && claimCwd && claimCwd !== normCwd) return false;
    return true;
  });

  if (normCwd) {
    const exactCwd = candidates.filter(({ claim: c }) => c.cwd === normCwd);
    if (exactCwd.length > 0) candidates = exactCwd;
  }

  const uniqueCids = new Set(candidates.map((x) => x.cid));
  if (uniqueCids.size !== 1) return null;

  candidates.sort((a, b) => (a.claim.ts - b.claim.ts) || a.name.localeCompare(b.name));
  for (const cand of candidates) {
    const takenPath = path.join(claimsDir, `.taken-${process.pid}-${crypto.randomBytes(4).toString('hex')}.json`);
    try {
      fsImpl.renameSync(cand.fullPath, takenPath);
    } catch {
      continue;
    }
    safeUnlink(takenPath, fsImpl);
    return {
      conversationId: cand.cid,
      parentConversationId: normalizeSafeCodexCid(cand.claim.parentConversationId),
      rootConversationId: normalizeSafeCodexCid(cand.claim.rootConversationId),
    };
  }
  return null;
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
