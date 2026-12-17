import net from 'node:net';
import { REMOTE_WRITE_ACTIONS, isAutomationPriorityStopMethod } from '../shared/protocol.mjs';
import { resolveSockPath } from './config.mjs';

const DEFAULT_MAX_LINE_BYTES = 8 * 1024 * 1024; // 8MB line guard
const DEFAULT_MAX_PENDING = 64;
const DEFAULT_MAX_PRIORITY_PENDING = 8;

export function createUdsClient({
  sockPath = resolveSockPath(),
  connectTimeoutMs = 1500,
  requestTimeoutMs = 5000,
  initialReconnectMs = 250,
  maxReconnectMs = 5000,
  maxLineBytes = DEFAULT_MAX_LINE_BYTES,
  maxPending = DEFAULT_MAX_PENDING,
  maxPriorityPending = DEFAULT_MAX_PRIORITY_PENDING,
  udsWriteToken = process.env.MAGA_REMOTE_UDS_TOKEN || '',
  autoConnect = true,
  netImpl = net,
} = {}) {
  let socket = null, connected = false, closed = false, nextId = 1;
  let rxBuf = Buffer.alloc(0), reconnectAttempts = 0, reconnectTimer = null, connectPromise = null;
  let backoffUntil = 0, ordinaryPending = 0, priorityPending = 0;
  const pending = new Map(), tapListeners = new Set(), previewListeners = new Set();
  const connectListeners = new Set(), disconnectListeners = new Set();
  function clearReconnectTimer() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }
  function removePending(key) {
    const req = pending.get(key);
    if (!req) return null;
    pending.delete(key);
    if (req.priority) priorityPending = Math.max(0, priorityPending - 1);
    else ordinaryPending = Math.max(0, ordinaryPending - 1);
    return req;
  }
  function rejectPending(err) {
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
    ordinaryPending = 0;
    priorityPending = 0;
  }
  function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.id !== undefined && msg.id !== null) {
      const key = String(msg.id), req = removePending(key);
      if (!req) return;
      clearTimeout(req.timer);
      if (msg.ok) {
        req.resolve(msg.result);
      } else {
        const errCode = typeof msg.error === 'string' ? msg.error : msg.error?.message || 'uds_rpc_error';
        const err = new Error(errCode);
        err.code = errCode;
        err.detail = msg.error;
        req.reject(err);
      }
      return;
    }
    if (msg.event === 'tap') {
      for (const fn of tapListeners) {
        try { fn(msg.payload); } catch {}
      }
    } else if (msg.event === 'automation_preview') {
      for (const fn of previewListeners) {
        try { fn(msg.payload); } catch {}
      }
    }
  }
  function processChunk(chunk) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    rxBuf = rxBuf.length > 0 ? Buffer.concat([rxBuf, buf]) : buf;
    let idx;
    while ((idx = rxBuf.indexOf(0x0a)) !== -1) {
      if (idx > maxLineBytes) {
        rxBuf = Buffer.alloc(0);
        try { socket?.destroy(new Error('uds_line_too_large')); } catch {}
        return;
      }
      const line = rxBuf.subarray(0, idx).toString('utf8').trim();
      rxBuf = idx + 1 < rxBuf.length ? rxBuf.subarray(idx + 1) : Buffer.alloc(0);
      if (!line) continue;
      let parsed = null;
      try { parsed = JSON.parse(line); } catch { continue; }
      handleMessage(parsed);
    }
    if (rxBuf.length > maxLineBytes) {
      rxBuf = Buffer.alloc(0);
      try { socket?.destroy(new Error('uds_line_too_large')); } catch {}
    }
  }
  function scheduleReconnect() {
    if (closed || reconnectTimer) return;
    const delay = Math.min(maxReconnectMs, initialReconnectMs * Math.pow(2, Math.min(reconnectAttempts, 6)));
    reconnectAttempts += 1;
    backoffUntil = Date.now() + delay;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!closed) connect().catch(() => {});
    }, delay);
    reconnectTimer.unref?.();
  }
  function connect() {
    if (closed) return Promise.reject(new Error('uds_closed'));
    if (connected && socket && !socket.destroyed) return Promise.resolve();
    if (connectPromise) return connectPromise;
    clearReconnectTimer();
    let conn;
    try { conn = netImpl.createConnection({ path: sockPath }); } catch (err) {
      if (!closed) scheduleReconnect();
      return Promise.reject(err);
    }
    connectPromise = new Promise((resolve, reject) => {
      let settled = false, downHandled = false;
      socket = conn;
      rxBuf = Buffer.alloc(0);
      const connTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          connectPromise = null;
          if (socket === conn) socket = null;
          try { conn.destroy(new Error('uds_connect_timeout')); } catch {}
          if (!closed) scheduleReconnect();
          reject(new Error('uds_connect_timeout'));
        }
      }, connectTimeoutMs);
      connTimer.unref?.();
      conn.once('connect', () => {
        clearTimeout(connTimer);
        if (closed || socket !== conn) {
          try { conn.destroy(); } catch {}
          if (!settled) {
            settled = true;
            connectPromise = null;
            reject(new Error('uds_closed'));
          }
          return;
        }
        connected = true;
        reconnectAttempts = 0;
        backoffUntil = 0;
        if (!settled) {
          settled = true;
          connectPromise = null;
          resolve();
        }
        for (const fn of connectListeners) {
          try { fn(); } catch {}
        }
      });
      conn.on('data', (chunk) => {
        if (socket !== conn || closed) return;
        processChunk(chunk);
      });
      const handleDown = (reason) => {
        clearTimeout(connTimer);
        if (downHandled) return;
        downHandled = true;
        const isCurrent = socket === conn, wasConnected = isCurrent && connected;
        if (isCurrent) {
          connected = false;
          socket = null;
          rxBuf = Buffer.alloc(0);
          rejectPending(new Error(reason));
        }
        if (!settled) {
          settled = true;
          connectPromise = null;
          if (!closed) scheduleReconnect();
          reject(new Error(reason));
          return;
        }
        if (wasConnected) {
          for (const fn of disconnectListeners) {
            try { fn(reason); } catch {}
          }
        }
        if (isCurrent && !closed) scheduleReconnect();
      };
      conn.once('error', (err) => { handleDown(err?.code || err?.message || 'uds_error'); });
      conn.once('close', () => { handleDown('uds_disconnected'); });
    });
    return connectPromise;
  }
  async function request(method, params = {}, opts = {}) {
    if (closed) throw new Error('uds_closed');
    const isPriority = opts.priority === true || isAutomationPriorityStopMethod(method);
    if (!connected || !socket || socket.destroyed) {
      if (Date.now() < backoffUntil && !opts.forceReconnect && !isPriority) throw new Error('uds_unavailable');
      await connect().catch(() => { throw new Error('uds_unavailable'); });
    }
    if (!connected || !socket || socket.destroyed) throw new Error('uds_unavailable');
    if (isPriority) {
      if (priorityPending >= maxPriorityPending) throw Object.assign(new Error('uds_priority_queue_full'), { code: 'uds_priority_queue_full' });
    } else if (ordinaryPending >= maxPending) {
      throw Object.assign(new Error('uds_queue_full'), { code: 'uds_queue_full' });
    }
    const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : requestTimeoutMs;
    const id = String(nextId++);
    const isWrite = opts.write === true || REMOTE_WRITE_ACTIONS.has(method) || isAutomationPriorityStopMethod(method);
    const token = isWrite ? (opts.udsToken !== undefined ? opts.udsToken : udsWriteToken) : '';
    const frame = { id, method, params };
    if (isWrite && token) frame.udsToken = token;
    const payload = `${JSON.stringify(frame)}\n`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        removePending(id);
        reject(new Error(`uds_timeout:${method}`));
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer, priority: isPriority });
      if (isPriority) priorityPending += 1;
      else ordinaryPending += 1;
      try {
        socket.write(payload, 'utf8', (err) => {
          if (err && removePending(id)) {
            clearTimeout(timer);
            reject(err);
          }
        });
      } catch (err) {
        removePending(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }
  function onTap(listener) {
    if (typeof listener !== 'function') return () => {};
    tapListeners.add(listener);
    return () => tapListeners.delete(listener);
  }
  function onAutomationPreview(listener) {
    if (typeof listener !== 'function') return () => {};
    previewListeners.add(listener);
    return () => previewListeners.delete(listener);
  }
  function onConnect(listener) {
    if (typeof listener !== 'function') return () => {};
    connectListeners.add(listener);
    return () => connectListeners.delete(listener);
  }
  function onDisconnect(listener) {
    if (typeof listener !== 'function') return () => {};
    disconnectListeners.add(listener);
    return () => disconnectListeners.delete(listener);
  }
  function close() {
    if (closed) return;
    closed = true;
    connected = false;
    clearReconnectTimer();
    rejectPending(new Error('uds_closed'));
    if (socket) {
      try { socket.destroy(); } catch {}
      socket = null;
    }
    rxBuf = Buffer.alloc(0);
    tapListeners.clear();
    previewListeners.clear();
    connectListeners.clear();
    disconnectListeners.clear();
  }
  if (autoConnect) connect().catch(() => {});
  return {
    sockPath, connect, request, onTap, onAutomationPreview, onConnect, onDisconnect,
    isConnected: () => connected, close,
  };
}
