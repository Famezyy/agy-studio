import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getDownloadLimitBytes } from '../shared/protocol.mjs';
import { MAX_TICKETS_PER_DEVICE } from './config.mjs';
import { CODEX_ID_RE, failure, success, forbidden } from './codex-rpc-handler.mjs';
import { trim, UUID_RE } from './ws-rpc-specs.mjs';

export async function issueFileTicket({ deviceId, role, params: p }, { fileTickets, codexAdapter, udsClient, upload }) {
  if (fileTickets.countForDevice?.(deviceId) >= MAX_TICKETS_PER_DEVICE) return failure('too_many_file_tickets');
  const codex = p.provider === 'codex', cid = trim(typeof p.cascadeId === 'string' ? p.cascadeId : p.threadId);
  if (codex && !codexAdapter) return failure('codex_disabled');
  if ((upload || cid) && !(codex ? CODEX_ID_RE : UUID_RE).test(cid))
    return failure(codex ? 'invalid_thread_id' : 'invalid_cascade_id');
  const kind = upload ? 'upload' : 'download', inline = !upload && Boolean(p.inline);
  let entry;
  if (upload) {
    const fields = { fileName: trim(p.fileName).slice(0, 180), mimeType: trim(p.mimeType).slice(0, 128), sizeBytes: Number(p.sizeBytes) };
    entry = codex ? await codexAdapter.prepareUploadPath({ threadId: cid, ...fields })
      : await udsClient.request('file.prepareUpload', { cascadeId: cid, ...fields }, { timeoutMs: 6500, write: true });
  } else {
    const filePath = trim(p.filePath);
    if (!filePath || filePath.length > 1024 || filePath.includes('\0')) return failure('invalid_file_path');
    const resolved = codex ? await codexAdapter.resolveDownloadPath({ threadId: cid, filePath, role, inline })
      : await udsClient.request('file.resolveDownload', { ...(cid ? { cascadeId: cid } : {}), filePath }, { timeoutMs: 6500 });
    if (forbidden(role, 'steer') && !['brain', 'media'].includes(resolved?.scope)) return failure('forbidden_role_observe');
    const provider = codex ? 'codex' : 'agy', maxBytes = getDownloadLimitBytes(provider, inline);
    if (resolved.bytes > maxBytes) return failure('file_too_large');
    entry = { ...resolved, provider, inline, maxBytes };
  }
  const ticket = fileTickets.issue(kind, { ...entry, deviceId }, upload ? 120000 : 60000);
  if (!ticket) return failure('too_many_file_tickets');
  const url = '/api/files/' + kind + '?ticket=' + encodeURIComponent(ticket) + (inline ? '&inline=1' : '');
  return success({ ok: true, ticket, url, fileName: entry.fileName, mimeType: entry.mimeType,
    ...(upload ? { maxBytes: entry.maxBytes } : { bytes: entry.bytes }) });
}

const MAX_FILE_TICKETS = 128, DEFAULT_FILE_TICKET_TTL_MS = 60 * 1000;
export function createFileTicketStore(now = Date.now) {
  const map = new Map();
  const prune = () => {
    const t = now();
    for (const [k, v] of map) {
      if (!v || t >= v.expiresAt) map.delete(k);
    }
  };
  return {
    countForDevice(deviceId) {
      prune();
      if (!deviceId) return 0;
      let count = 0;
      for (const v of map.values()) {
        if (v.deviceId === deviceId) count += 1;
      }
      return count;
    },
    issue(kind, payload, ttlMs = DEFAULT_FILE_TICKET_TTL_MS) {
      prune();
      if (payload?.deviceId && this.countForDevice(payload.deviceId) >= MAX_TICKETS_PER_DEVICE) return '';
      while (map.size >= MAX_FILE_TICKETS) {
        const oldest = map.keys().next().value;
        if (!oldest) break;
        map.delete(oldest);
      }
      const ticket = crypto.randomBytes(24).toString('base64url');
      map.set(ticket, { ...payload, kind, expiresAt: now() + ttlMs });
      return ticket;
    },
    peek(ticket, kind) {
      prune();
      const key = typeof ticket === 'string' ? ticket.trim() : '';
      if (!key) return null;
      const entry = map.get(key) || null;
      if (!entry || entry.kind !== kind || now() >= entry.expiresAt) return null;
      return entry;
    },
    consume(ticket, kind) {
      const entry = this.peek(ticket, kind);
      if (entry) map.delete(String(ticket).trim());
      return entry;
    },
    claim(ticket, kind, { shared = false } = {}) {
      const entry = this.peek(ticket, kind);
      if (!entry || entry.inFlight) return null;
      if (shared) {
        entry.activeShared = (entry.activeShared || 0) + 1;
        return entry;
      }
      if ((entry.activeShared || 0) > 0) return null;
      entry.inFlight = true;
      return entry;
    },
    release(ticket, { shared = false } = {}) {
      const key = typeof ticket === 'string' ? ticket.trim() : '', entry = key ? map.get(key) : null;
      if (!entry) return;
      if (shared) {
        entry.activeShared = Math.max(0, (entry.activeShared || 0) - 1);
      } else {
        entry.inFlight = false;
      }
    },
    clear() { map.clear(); },
  };
}

export function parseByteRange(rangeHeader, totalSize) {
  if (!rangeHeader || typeof rangeHeader !== 'string') return null;
  const trimmed = rangeHeader.trim();
  if (!trimmed) return null;
  const m = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
  if (!m) return { unsatisfiable: true };
  if (totalSize <= 0) return { unsatisfiable: true };
  const [, rawStart, rawEnd] = m;
  if (!rawStart && !rawEnd) return { unsatisfiable: true };
  let start;
  let end;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isInteger(suffix) || suffix <= 0) return { unsatisfiable: true };
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : totalSize - 1;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= totalSize || start > end) return { unsatisfiable: true };
    end = Math.min(end, totalSize - 1);
  }
  return { start, end, unsatisfiable: false };
}

export function formatContentDisposition(fileName, disposition = 'attachment') {
  const raw = String(fileName || 'download.bin').replace(/[\r\n"]/g, '_');
  const ascii = raw.replace(/[^\x20-\x7e]/g, '_') || 'download.bin';
  const encoded = encodeURIComponent(raw).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const disp = disposition === 'inline' ? 'inline' : 'attachment';
  return `${disp}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function publishUniqueUploadFile(tmpPath, destPath) {
  const dir = path.dirname(destPath), ext = path.extname(destPath), stem = path.basename(destPath, ext);
  for (let i = 0; i < 8; i += 1) {
    const candidateName = i === 0 ? path.basename(destPath) : `${stem.slice(0, Math.max(1, 108 - ext.length))}_${crypto.randomBytes(3).toString('hex')}${ext}`;
    const candidatePath = path.join(dir, candidateName);
    try {
      fs.linkSync(tmpPath, candidatePath);
      try { fs.unlinkSync(tmpPath); } catch {}
      return { destPath: candidatePath, fileName: candidateName };
    } catch (err) {
      if (err?.code === 'EEXIST') continue;
      if (err?.code === 'EXDEV' || err?.code === 'EPERM' || err?.code === 'ENOSYS') {
        if (!fs.existsSync(candidatePath)) {
          fs.renameSync(tmpPath, candidatePath);
          return { destPath: candidatePath, fileName: candidateName };
        }
        continue;
      }
      throw err;
    }
  }
  throw Object.assign(new Error('upload_name_conflict'), { status: 409 });
}

export function streamRequestToFile(req, destPath, maxBytes) {
  return new Promise((resolve, reject) => {
    const declaredLen = Number(req.headers?.['content-length']);
    if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
      req.pause();
      reject(Object.assign(new Error('file_too_large'), { status: 413 }));
      return;
    }
    const tmpPath = `${destPath}.tmp.${crypto.randomBytes(6).toString('hex')}`;
    const ws = fs.createWriteStream(tmpPath, { flags: 'wx', mode: 0o600 });
    let bytes = 0, settled = false, publishedOk = false;
    const cleanupTmp = () => {
      if (publishedOk) return;
      try { fs.rmSync(tmpPath, { force: true }); } catch {}
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      try { ws.destroy(); } catch {}
      cleanupTmp();
      reject(err);
    };
    ws.once('open', () => {
      if (settled) {
        try { ws.destroy(); } catch {}
        cleanupTmp();
      }
    });
    ws.once('close', () => { if (settled) cleanupTmp(); });
    ws.on('error', fail);
    req.on('error', fail);
    req.on('aborted', () => fail(Object.assign(new Error('upload_aborted'), { status: 400 })));
    req.on('data', (chunk) => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > maxBytes) {
        req.pause();
        fail(Object.assign(new Error('file_too_large'), { status: 413 }));
        return;
      }
      if (!ws.write(chunk)) {
        req.pause();
        ws.once('drain', () => { if (!settled) req.resume(); });
      }
    });
    req.once('end', () => {
      if (settled) return;
      if (bytes <= 0) {
        fail(Object.assign(new Error('empty_upload'), { status: 400 }));
        return;
      }
      ws.end();
    });
    ws.once('finish', () => {
      if (settled) return;
      try {
        const published = publishUniqueUploadFile(tmpPath, destPath);
        publishedOk = true;
        settled = true;
        resolve({ bytes, destPath: published.destPath, fileName: published.fileName });
      } catch (err) { fail(err); }
    });
  });
}
