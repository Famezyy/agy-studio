import zlib from 'node:zlib';

const WS_DEFLATE_TAIL = Buffer.from([0x00, 0x00, 0xff, 0xff]);
export const WS_DEFLATE_MIN_BYTES = 1024;

export function encodeWsFrame(opcode, payloadBuf = Buffer.alloc(0), rsv1 = false) {
  const len = payloadBuf.length, firstByte = 0x80 | (rsv1 ? 0x40 : 0) | (opcode & 0x0f);
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = firstByte;
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = firstByte;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = firstByte;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return len > 0 ? Buffer.concat([header, payloadBuf]) : header;
}

export function deflateWsPayload(rawBuf) {
  try {
    let compressed = zlib.deflateRawSync(rawBuf, {
      level: 1, finishFlush: zlib.constants.Z_SYNC_FLUSH,
    });
    if (
      compressed.length >= 4 && compressed[compressed.length - 4] === 0x00 &&
      compressed[compressed.length - 3] === 0x00 && compressed[compressed.length - 2] === 0xff &&
      compressed[compressed.length - 1] === 0xff
    ) {
      compressed = compressed.subarray(0, compressed.length - 4);
    }
    if (compressed.length > 0 && compressed.length < rawBuf.length) return compressed;
  } catch {}
  return null;
}

export function inflateWsPayload(payloadBuf, maxOutputLength) {
  const withTail = Buffer.concat([payloadBuf, WS_DEFLATE_TAIL]);
  return zlib.inflateRawSync(withTail, {
    finishFlush: zlib.constants.Z_SYNC_FLUSH, maxOutputLength,
  });
}

export function clientOffersPerMessageDeflate(req) {
  const raw = String(req?.headers?.['sec-websocket-extensions'] || '');
  if (!raw) return false;
  return raw
    .split(',')
    .some((ext) => ext.trim().toLowerCase().startsWith('permessage-deflate'));
}

export function encodeClosePayload(code = 1000, reason = '') {
  const reasonBuf = Buffer.from(String(reason).slice(0, 120), 'utf8'), buf = Buffer.allocUnsafe(2 + reasonBuf.length);
  buf.writeUInt16BE(code, 0);
  if (reasonBuf.length > 0) reasonBuf.copy(buf, 2);
  return buf;
}

export function writeHttpRejection(socket, status, error) {
  const body = JSON.stringify({ ok: false, error });
  const text = status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : 'Bad Request';
  try {
    socket.write(
      `HTTP/1.1 ${status} ${text}\r\n` +
        'Content-Type: application/json; charset=utf-8\r\n' +
        `Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n` +
        'Connection: close\r\n\r\n' +
        body
    );
  } catch {}
  try { socket.destroy(); } catch {}
}

/**
 * Computes an alert-relevant signature for a conversation summary, intentionally
 * omitting `stepCount` and `lastModifiedTime` so locked-screen Android watchers
 * do not wake cellular radios on every step tick of a long-running task.
 */
export function computeWatcherConvoSig(c) {
  if (!c || typeof c !== 'object') return '';
  const status = String(c.status || 'IDLE').trim().toUpperCase();
  const turnActive = typeof c.turnActive === 'boolean' ? (c.turnActive ? '1' : '0') : '';
  const bgRunning = typeof c.backgroundRunning === 'boolean' ? (c.backgroundRunning ? '1' : '0') : '';
  const title = String(c.title || '');
  const summary = String(c.summary || ''), projectId = String(c.projectId || '');
  const projectName = String(c.projectName || ''), parentId = String(c.parentConversationId || '');
  const lastReply = String(c.lastReplyPreview || '');
  const waitOwn = Array.isArray(c.waitingSteps)
    ? c.waitingSteps.map((w) => `${w?.stepIndex ?? ''}:${w?.interactionCase || ''}:${w?.toolName || ''}:${w?.commandLine || ''}`).join(',')
    : '';
  const waitSub = Array.isArray(c.waitingSubagents)
    ? c.waitingSubagents
        .map((sub) => {
          const sw = Array.isArray(sub?.waitingSteps)
            ? sub.waitingSteps.map((w) => `${w?.stepIndex ?? ''}:${w?.interactionCase || ''}:${w?.commandLine || ''}`).join(',')
            : '';
          return `${sub?.id || ''}[${sw}]`;
        })
        .join(';')
    : '';
  return `${status}|${turnActive}|${bgRunning}|${waitOwn}|${waitSub}|${title}|${summary}|${projectId}|${projectName}|${parentId}|${lastReply}`;
}

export function seedWatcherConvoSigs(sigMap, conversations) {
  if (!(sigMap instanceof Map)) return;
  sigMap.clear();
  if (!Array.isArray(conversations)) return;
  for (const c of conversations) {
    const id = String(c?.id || '').trim();
    if (id) sigMap.set(id, computeWatcherConvoSig(c));
  }
}

export function filterSummariesDeltaForWatcher(data, sigMap) {
  if (!data || typeof data !== 'object' || !(sigMap instanceof Map)) return data;
  let keptAny = false;
  const out = { ...data };
  if (Array.isArray(data.removed) && data.removed.length > 0) {
    for (const rawId of data.removed) {
      const id = String(rawId || '').trim();
      if (id) sigMap.delete(id);
    }
    keptAny = true;
  }
  if (Array.isArray(data.changed)) {
    const keptChanged = [];
    for (const c of data.changed) {
      const id = String(c?.id || '').trim();
      if (!id) continue;
      const nextSig = computeWatcherConvoSig(c);
      if (sigMap.get(id) !== nextSig) {
        sigMap.set(id, nextSig);
        keptChanged.push(c);
      }
    }
    out.changed = keptChanged;
    if (keptChanged.length > 0) keptAny = true;
  }
  if (data.summaries && typeof data.summaries === 'object' && !Array.isArray(data.summaries)) {
    const keptSummaries = {};
    let keptObjCount = 0;
    for (const [rawId, c] of Object.entries(data.summaries)) {
      const id = String(c?.id || rawId || '').trim();
      if (!id || !c || typeof c !== 'object') continue;
      const nextSig = computeWatcherConvoSig(c);
      if (sigMap.get(id) !== nextSig) {
        sigMap.set(id, nextSig);
        keptSummaries[rawId] = c;
        keptObjCount += 1;
      }
    }
    out.summaries = keptSummaries;
    if (keptObjCount > 0) keptAny = true;
  }
  // If neither changed/summaries/removed was present (e.g. metadata-only update), pass through safely
  if (!Array.isArray(data.changed) && !(data.summaries && typeof data.summaries === 'object') && !Array.isArray(data.removed)) return data;
  return keptAny ? out : null;
}
