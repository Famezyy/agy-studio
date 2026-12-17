/**
 * Automation Broker — Latest-Frame-Only Transient Preview Hub.
 * Strictly in-memory (zero disk/log persistence), <= 128 KiB pre-base64 cap,
 * adaptive FPS capping (local 2-5 fps, remote 1-2 fps), immediate RED/revoke blackout.
 * L2 Daemon module: pure Node built-ins + L1 protocol constants only.
 */
import {
  ERROR_CODES,
  MAX_PREVIEW_IMAGE_BYTES,
} from '../../../shared/automation-protocol.mjs';

function computeBase64DecodedBytes(b64) {
  const clean = String(b64 || '').replace(/\s+/g, '');
  if (!clean) return 0;
  let padding = 0;
  if (clean.endsWith('==')) padding = 2;
  else if (clean.endsWith('=')) padding = 1;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

function clampFps(scope, requested) {
  if (scope === 'remote') {
    const val = Number.isFinite(requested) ? requested : 1;
    return Math.min(2, Math.max(1, val));
  }
  const val = Number.isFinite(requested) ? requested : 4;
  return Math.min(5, Math.max(2, val));
}

export function createPreviewHub({ now = () => Date.now() } = {}) {
  const latestFrames = new Map();
  const blackedOutTasks = new Map();
  const subscribers = new Map();
  let frameSeq = 0;

  function resolveByteLength(frame) {
    if (!frame || typeof frame !== 'object') return 0;
    if (Buffer.isBuffer(frame.bytes) || frame.bytes instanceof Uint8Array) {
      return frame.bytes.byteLength;
    }
    if (typeof frame.dataBase64 === 'string') {
      return computeBase64DecodedBytes(frame.dataBase64);
    }
    if (Number.isFinite(frame.byteLength) && frame.byteLength >= 0) {
      return Math.floor(frame.byteLength);
    }
    return 0;
  }

  function deliverFrame(taskId, frame, { bypassRateLimit = false } = {}) {
    const ts = now();
    let delivered = 0;
    for (const sub of subscribers.values()) {
      if (sub.taskId !== null && sub.taskId !== taskId) continue;
      if (!bypassRateLimit && sub.lastSentAt !== null && ts - sub.lastSentAt < sub.minIntervalMs) {
        continue;
      }
      sub.lastSentAt = ts;
      try {
        sub.onFrame(frame);
        delivered += 1;
      } catch {}
    }
    return delivered;
  }

  function publishFrame(taskId, frame) {
    if (!taskId || !frame || typeof frame !== 'object') {
      return { ok: false, dropped: true, reason: 'invalid_frame' };
    }
    if (blackedOutTasks.has(taskId)) {
      return { ok: false, dropped: true, reason: 'blackout_active' };
    }
    const byteLength = resolveByteLength(frame);
    if (byteLength > MAX_PREVIEW_IMAGE_BYTES) {
      return {
        ok: false,
        dropped: true,
        reason: 'payload_too_large',
        errorCode: ERROR_CODES.PAYLOAD_TOO_LARGE,
        byteLength,
        maxBytes: MAX_PREVIEW_IMAGE_BYTES,
      };
    }
    const dataBase64 = typeof frame.dataBase64 === 'string'
      ? frame.dataBase64
      : (Buffer.isBuffer(frame.bytes) || frame.bytes instanceof Uint8Array
        ? Buffer.from(frame.bytes).toString('base64')
        : '');

    const stored = {
      taskId,
      seq: ++frameSeq,
      blackout: false,
      reason: null,
      mimeType: typeof frame.mimeType === 'string' ? frame.mimeType : 'image/jpeg',
      width: Number.isFinite(frame.width) ? frame.width : null,
      height: Number.isFinite(frame.height) ? frame.height : null,
      byteLength,
      dataBase64,
      timestamp: now(),
    };
    // Latest-frame-only: immediately overwrite previous frame in memory
    latestFrames.set(taskId, stored);
    const delivered = deliverFrame(taskId, stored, { bypassRateLimit: false });
    return { ok: true, dropped: false, seq: stored.seq, byteLength, delivered };
  }

  function blackout(taskId, reason = 'red_surface') {
    if (!taskId) return { ok: false, reason: 'invalid_task_id' };
    const ts = now();
    blackedOutTasks.set(taskId, { reason: String(reason || 'red_surface'), at: ts });
    latestFrames.delete(taskId);
    const blackoutFrame = {
      taskId,
      seq: ++frameSeq,
      blackout: true,
      reason: String(reason || 'red_surface'),
      mimeType: null,
      width: null,
      height: null,
      byteLength: 0,
      dataBase64: null,
      timestamp: ts,
    };
    latestFrames.set(taskId, blackoutFrame);
    const delivered = deliverFrame(taskId, blackoutFrame, { bypassRateLimit: true });
    return { ok: true, taskId, blackout: true, reason: blackoutFrame.reason, delivered };
  }

  function blackoutAll(reason = 'stop_all') {
    const taskIds = new Set([...latestFrames.keys(), ...blackedOutTasks.keys()]);
    for (const sub of subscribers.values()) {
      if (sub.taskId) taskIds.add(sub.taskId);
    }
    latestFrames.clear();
    let totalDelivered = 0;
    if (taskIds.size === 0) {
      const ts = now();
      const globalFrame = {
        taskId: null,
        seq: ++frameSeq,
        blackout: true,
        reason: String(reason || 'stop_all'),
        mimeType: null,
        width: null,
        height: null,
        byteLength: 0,
        dataBase64: null,
        timestamp: ts,
      };
      for (const sub of subscribers.values()) {
        sub.lastSentAt = ts;
        try {
          sub.onFrame(globalFrame);
          totalDelivered += 1;
        } catch {}
      }
      return { ok: true, taskIds: [], delivered: totalDelivered };
    }
    for (const id of taskIds) {
      const res = blackout(id, reason);
      totalDelivered += res.delivered || 0;
    }
    return { ok: true, taskIds: Array.from(taskIds), delivered: totalDelivered };
  }

  function clearBlackout(taskId) {
    if (!taskId) return;
    blackedOutTasks.delete(taskId);
    const cur = latestFrames.get(taskId);
    if (cur?.blackout) {
      latestFrames.delete(taskId);
    }
  }

  function subscribe(subscriberId, { taskId = null, scope = 'local', maxFps, onFrame } = {}) {
    if (!subscriberId || typeof onFrame !== 'function') {
      return { ok: false, error: 'invalid_subscriber' };
    }
    const normalizedScope = scope === 'remote' ? 'remote' : 'local';
    const effectiveMaxFps = clampFps(normalizedScope, maxFps);
    const minIntervalMs = Math.ceil(1000 / effectiveMaxFps);
    subscribers.set(String(subscriberId), {
      subscriberId: String(subscriberId),
      taskId: taskId || null,
      scope: normalizedScope,
      maxFps: effectiveMaxFps,
      minIntervalMs,
      lastSentAt: null,
      onFrame,
    });
    return {
      ok: true,
      subscriberId: String(subscriberId),
      taskId: taskId || null,
      scope: normalizedScope,
      maxFps: effectiveMaxFps,
    };
  }

  function unsubscribe(subscriberId) {
    return subscribers.delete(String(subscriberId));
  }

  function getLatestFrame(taskId) {
    const frame = latestFrames.get(taskId);
    return frame ? { ...frame } : null;
  }

  function isBlackedOut(taskId) {
    return blackedOutTasks.has(taskId);
  }

  function clearTask(taskId) {
    latestFrames.delete(taskId);
    blackedOutTasks.delete(taskId);
  }

  return {
    publishFrame,
    blackout,
    blackoutAll,
    clearBlackout,
    subscribe,
    unsubscribe,
    getLatestFrame,
    isBlackedOut,
    clearTask,
  };
}
