/**
 * Automation Broker — Authenticated Local IPC Server (UDS / Windows Named Pipe).
 * Uses 0600 token auth, envelope validation, duplicate requestId payload-hash
 * rejection, and clean stale-socket management.
 * L2 Daemon module: pure Node built-ins + L1 shared modules only.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {
  AUTOMATION_PROTOCOL_VERSION,
  ERROR_CODES,
  MAX_AUTOMATION_IPC_LINE_BYTES,
  MAX_DATA_ENVELOPE_BYTES,
  RESULT_OUTCOMES,
  computePayloadHash,
  isSafeAutomationId,
  measureUtf8Bytes,
  normalizeCapabilities,
  validateAutomationEnvelope,
} from '../../../shared/automation-protocol.mjs';
import {
  ensureAutomationIpcToken,
  isAutomationWindowsNamedPipe,
  resolveAutomationIpcPaths,
  verifyAutomationIpcToken,
} from '../../../shared/automation-ipc.mjs';
import { parseJsonRecord } from '../../../shared/fs-atomic.mjs';

const MAX_SEEN_REQUESTS = 2048;

function safeUnlinkSocketFile(sockPath, fsImpl) {
  if (isAutomationWindowsNamedPipe(sockPath)) return;
  try {
    const lst = fsImpl.lstatSync(sockPath);
    if (lst.isSocket()) {
      fsImpl.unlinkSync(sockPath);
    } else {
      throw new Error(`refusing_to_unlink_non_socket:${sockPath}`);
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
}

export function createAutomationIpcServer({
  stateDir,
  homeDir,
  env = process.env,
  platform = process.platform,
  fsImpl = fs,
  netImpl = net,
  brokerEpoch = crypto.randomBytes(16).toString('hex'),
  getCapabilities = () => ({}),
  onRequest = null,
  onCancel = null,
  onRevoke = null,
  onBrowserHostHello = null,
  onClientResult = null,
  onClientEvent = null,
  onClientDisconnect = null,
} = {}) {
  const paths = resolveAutomationIpcPaths({ stateDir, homeDir, env, platform });
  const isPipe = isAutomationWindowsNamedPipe(paths.sockPath);
  const clients = new Map();
  const allSockets = new Set();
  const seenRequests = new Map();
  const handlers = {
    onRequest,
    onCancel,
    onRevoke,
    onBrowserHostHello,
    onClientResult,
    onClientEvent,
    onClientDisconnect,
  };
  let server = null;
  let ipcToken = '';
  let started = false;
  let closed = false;

  function pruneSeenRequests() {
    while (seenRequests.size > MAX_SEEN_REQUESTS) {
      const oldestKey = seenRequests.keys().next().value;
      if (oldestKey === undefined) break;
      seenRequests.delete(oldestKey);
    }
  }

  function writeEnvelope(socket, envelope) {
    if (!socket || socket.destroyed || !socket.writable) return false;
    const bytes = measureUtf8Bytes(envelope);
    if (bytes > MAX_DATA_ENVELOPE_BYTES) {
      if (envelope?.type !== 'result') return false;
      const fallback = {
        type: 'result',
        version: AUTOMATION_PROTOCOL_VERSION,
        brokerEpoch,
        requestId: envelope.requestId || '',
        ok: false,
        outcome: RESULT_OUTCOMES.REFUSED,
        errorCode: ERROR_CODES.PAYLOAD_TOO_LARGE,
        code: ERROR_CODES.PAYLOAD_TOO_LARGE,
        message: `Response envelope (${bytes} bytes) exceeds ${MAX_DATA_ENVELOPE_BYTES} byte budget`,
      };
      try {
        socket.write(`${JSON.stringify(fallback)}\n`);
        return true;
      } catch {
        return false;
      }
    }
    try {
      socket.write(`${JSON.stringify(envelope)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  async function handleRequest(socket, clientCtx, msg) {
    if (msg.brokerEpoch && msg.brokerEpoch !== brokerEpoch) {
      writeEnvelope(socket, {
        type: 'result',
        version: AUTOMATION_PROTOCOL_VERSION,
        brokerEpoch,
        requestId: msg.requestId,
        ok: false,
        outcome: RESULT_OUTCOMES.STALE,
        errorCode: 'broker_epoch_mismatch',
        code: 'broker_epoch_mismatch',
        message: 'Request brokerEpoch does not match active broker epoch',
      });
      return;
    }

    const payloadHash = computePayloadHash({
      operation: msg.operation,
      arguments: msg.arguments ?? {},
      taskId: msg.taskId ?? null,
      taskGen: msg.taskGen ?? null,
      leaseId: msg.leaseId ?? null,
      approvalId: msg.approvalId ?? null,
    });

    const existing = seenRequests.get(msg.requestId);
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        writeEnvelope(socket, {
          type: 'result',
          version: AUTOMATION_PROTOCOL_VERSION,
          brokerEpoch,
          requestId: msg.requestId,
          ok: false,
          outcome: RESULT_OUTCOMES.REFUSED,
          errorCode: 'duplicate_request_id_mismatch',
          code: 'duplicate_request_id_mismatch',
          message: 'Duplicate requestId with different payload hash',
        });
        return;
      }
      if (existing.result) {
        writeEnvelope(socket, existing.result);
        return;
      }
      if (existing.promise) {
        const res = await existing.promise;
        writeEnvelope(socket, res);
        return;
      }
    }

    const entry = { payloadHash, result: null, promise: null };
    seenRequests.set(msg.requestId, entry);
    pruneSeenRequests();

    const execPromise = Promise.resolve()
      .then(async () => {
        if (typeof handlers.onRequest !== 'function') {
          return {
            ok: false,
            outcome: RESULT_OUTCOMES.REFUSED,
            errorCode: 'handler_unavailable',
            message: 'Broker request handler not configured',
          };
        }
        return await handlers.onRequest({ ...msg, approvalId: msg.approvalId }, clientCtx);
      })
      .then((res) => ({
        ...(res && typeof res === 'object' ? res : { ok: true, data: res }),
        type: 'result',
        version: AUTOMATION_PROTOCOL_VERSION,
        brokerEpoch,
        requestId: msg.requestId,
      }))
      .catch((err) => ({
        type: 'result',
        version: AUTOMATION_PROTOCOL_VERSION,
        brokerEpoch,
        requestId: msg.requestId,
        ok: false,
        outcome: RESULT_OUTCOMES.OUTCOME_UNKNOWN,
        errorCode: err?.code || ERROR_CODES.OUTCOME_UNKNOWN,
        message: String(err?.message || err),
      }));

    entry.promise = execPromise;
    const envelope = await execPromise;
    entry.result = envelope;
    entry.promise = null;
    writeEnvelope(socket, envelope);
  }

  function handleConnection(socket) {
    if (closed) {
      socket.destroy();
      return;
    }
    allSockets.add(socket);
    let authenticated = false;
    let clientCtx = null;
    let buf = '';

    const handleLine = (line) => {
      const msg = parseJsonRecord(line);
      if (!msg) {
        socket.destroy();
        return;
      }
      const validation = validateAutomationEnvelope(msg);
      if (!validation.ok) {
        if (authenticated && msg.type === 'request' && isSafeAutomationId(msg.requestId)) {
          writeEnvelope(socket, {
            type: 'result',
            version: AUTOMATION_PROTOCOL_VERSION,
            brokerEpoch,
            requestId: msg.requestId,
            ok: false,
            outcome: RESULT_OUTCOMES.REFUSED,
            errorCode: validation.code,
            code: validation.code,
            message: validation.message,
          });
          return;
        }
        socket.destroy();
        return;
      }

      if (!authenticated) {
        if (msg.type !== 'hello') {
          socket.destroy();
          return;
        }
        if (!verifyAutomationIpcToken(msg.token, ipcToken)) {
          socket.destroy();
          return;
        }
        const rawClientId = typeof msg.clientId === 'string' && msg.clientId.trim()
          ? msg.clientId.trim()
          : `client_${crypto.randomBytes(6).toString('hex')}`;
        if (!isSafeAutomationId(rawClientId)) {
          socket.destroy();
          return;
        }
        authenticated = true;
        clientCtx = {
          clientId: rawClientId,
          clientRole: typeof msg.clientRole === 'string' ? msg.clientRole.slice(0, 64) : 'mcp',
          pid: Number.isFinite(msg.pid) ? msg.pid : null,
          metadata: msg.metadata && typeof msg.metadata === 'object' ? { ...msg.metadata } : {},
          installationId: '',
          socket,
          send: (envelope) => writeEnvelope(socket, envelope),
        };
        const prev = clients.get(rawClientId);
        if (prev && prev.socket !== socket && !prev.socket.destroyed) {
          try { prev.socket.destroy(); } catch {}
        }
        clients.set(rawClientId, clientCtx);
        writeEnvelope(socket, {
          type: 'welcome',
          version: AUTOMATION_PROTOCOL_VERSION,
          brokerEpoch,
          capabilities: normalizeCapabilities(getCapabilities?.()),
          clientId: rawClientId,
        });
        return;
      }

      if (msg.type === 'hello') {
        if (clientCtx.clientRole === 'browser_host') {
          if (typeof msg.installationId === 'string' && msg.installationId.trim()) {
            clientCtx.installationId = msg.installationId.trim();
          }
          try { handlers.onBrowserHostHello?.(clientCtx, msg); } catch {}
        }
        return;
      }
      if (msg.type === 'result') {
        if (clientCtx.clientRole === 'browser_host') {
          try { handlers.onClientResult?.(clientCtx, msg); } catch {}
        }
        return;
      }
      if (msg.type === 'request') {
        void handleRequest(socket, clientCtx, msg);
        return;
      }
      if (msg.type === 'cancel') {
        try { handlers.onCancel?.(msg, clientCtx); } catch {}
        return;
      }
      if (msg.type === 'revoke') {
        try { handlers.onRevoke?.(msg, clientCtx); } catch {}
        if (clientCtx.clientRole === 'browser_host') {
          try { handlers.onClientEvent?.(clientCtx, msg); } catch {}
        }
        return;
      }
      if (msg.type === 'event') {
        try { handlers.onClientEvent?.(clientCtx, msg); } catch {}
      }
    };

    socket.on('data', (chunk) => {
      buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (Buffer.byteLength(buf, 'utf8') > MAX_AUTOMATION_IPC_LINE_BYTES) {
        buf = '';
        socket.destroy();
        return;
      }
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed) handleLine(trimmed);
        if (socket.destroyed) return;
      }
    });

    const onDown = () => {
      allSockets.delete(socket);
      if (authenticated && clientCtx && clients.get(clientCtx.clientId)?.socket === socket) {
        clients.delete(clientCtx.clientId);
        try { handlers.onClientDisconnect?.(clientCtx); } catch {}
      }
    };
    socket.on('close', onDown);
    socket.on('error', onDown);
  }

  async function start() {
    if (started && !closed) return { paths, brokerEpoch };
    closed = false;
    ipcToken = ensureAutomationIpcToken(paths.tokenPath, { fsImpl });
    if (!isPipe) {
      fsImpl.mkdirSync(path.dirname(paths.sockPath), { recursive: true, mode: 0o700 });
      safeUnlinkSocketFile(paths.sockPath, fsImpl);
    }
    server = netImpl.createServer(handleConnection);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(paths.sockPath, () => {
        if (!isPipe && platform !== 'win32') {
          try { fsImpl.chmodSync?.(paths.sockPath, 0o600); } catch {}
        }
        server.removeListener('error', reject);
        resolve();
      });
    });
    started = true;
    return { paths, brokerEpoch };
  }

  function sendToClient(clientId, envelope) {
    const ctx = clients.get(clientId);
    if (!ctx) return false;
    return writeEnvelope(ctx.socket, envelope);
  }

  function setHandlers(next = {}) {
    if (!next || typeof next !== 'object') return;
    for (const key of Object.keys(handlers)) {
      if (Object.hasOwn(next, key)) {
        handlers[key] = typeof next[key] === 'function' ? next[key] : null;
      }
    }
  }

  function broadcastEvent(eventObj, { clientRole = null } = {}) {
    let sent = 0;
    const envelope = {
      ...eventObj,
      type: 'event',
      version: AUTOMATION_PROTOCOL_VERSION,
      brokerEpoch,
    };
    for (const ctx of clients.values()) {
      if (clientRole && ctx.clientRole !== clientRole) continue;
      if (writeEnvelope(ctx.socket, envelope)) sent += 1;
    }
    return sent;
  }

  function cleanupSockets() {
    for (const sock of allSockets) {
      try { sock.destroy(); } catch {}
    }
    allSockets.clear();
    clients.clear();
  }

  function closeSync() {
    if (closed) return;
    closed = true;
    started = false;
    cleanupSockets();
    try { server?.close(); } catch {}
    server = null;
    try { safeUnlinkSocketFile(paths.sockPath, fsImpl); } catch {}
  }

  async function close() {
    if (closed) return;
    closed = true;
    started = false;
    cleanupSockets();
    const srv = server;
    server = null;
    if (srv) {
      await new Promise((resolve) => {
        try { srv.close(() => resolve()); } catch { resolve(); }
      });
    }
    try { safeUnlinkSocketFile(paths.sockPath, fsImpl); } catch {}
  }

  return {
    paths,
    brokerEpoch,
    start,
    close,
    closeSync,
    sendToClient,
    setHandlers,
    getHandlers: () => ({ ...handlers }),
    broadcastEvent,
    getClientCount: () => clients.size,
    isStarted: () => started && !closed,
  };
}
