export const PROTOCOL_VERSION = 'maga-remote/1';

export const LOCAL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const REMOTE_HOST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
export const REMOTE_CONVO_REF_RE = /^rc~([A-Za-z0-9][A-Za-z0-9._:-]{0,63})~([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export function parseRemoteConversationRef(raw) {
  const match = typeof raw === 'string' && REMOTE_CONVO_REF_RE.exec(raw.trim());
  if (!match || match[1].includes('..')) return null;
  // The host character class excludes all controls and path separators.
  const [, hostId, remoteUuid] = match;
  return { ref: `rc~${hostId}~${remoteUuid}`, hostId, remoteUuid };
}

export const isRemoteConversationRef = raw => Boolean(parseRemoteConversationRef(raw));
export const isLocalConversationId = raw => typeof raw === 'string' && LOCAL_UUID_RE.test(raw.trim());

export const REMOTE_READONLY_CAPABILITIES = Object.freeze({
  readOnly: true, canSend: false, canApprove: false, canCancel: false, canCompact: false,
  canAnnotate: false, canWatch: false, canJump: false, canReceipt: false,
});

export function isReadOnlyRemoteEntry(entry) {
  return Boolean(entry && typeof entry === 'object' && (
    entry.readOnly === true || entry.isRemote === true || entry.capabilities?.readOnly === true ||
    isRemoteConversationRef(entry.cid || entry.id || entry.cascadeId || entry.remoteRef)
  ));
}

// A denied capability on either a summary or a cached snapshot takes precedence.
export function allowsConversationAction(capability, ...entries) {
  return entries.every(entry => !isReadOnlyRemoteEntry(entry) && entry?.capabilities?.[capability] !== false);
}

export const MAX_MEDIA_ITEMS = 4;
export const MAX_MEDIA_B64_ITEM = 620_000;
export const MAX_MEDIA_B64_TOTAL = 1_400_000;
const AGY_DOWNLOAD_BYTES = 500 * 1024 * 1024;
const CODEX_DOWNLOAD_BYTES = 30 * 1024 * 1024;
const INLINE_PREVIEW_BYTES = 30 * 1024 * 1024;

// Downloads stream to disk. Inline previews may be decoded in WebView memory.
export function getDownloadLimitBytes(provider = 'agy', inline = false) {
  if (inline) return INLINE_PREVIEW_BYTES;
  return provider === 'codex' ? CODEX_DOWNLOAD_BYTES : AGY_DOWNLOAD_BYTES;
}

export const SILENT_RESUME_SENTINEL = '\u2063\u200B\u2063';
export const SILENT_RESUME_PROMPT =
  `${SILENT_RESUME_SENTINEL}Please resume from where the task was interrupted — ` +
  'quickly verify the current state and continue the remaining steps.';

function frozenSet(values) {
  const set = new Set(values);
  const reject = () => { throw new TypeError('Protocol sets are read-only'); };
  Object.defineProperties(set, {
    add: { value: reject },
    delete: { value: reject },
    clear: { value: reject },
  });
  return Object.freeze(set);
}

export const ALLOWED_MEDIA_MIMES = frozenSet(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
export const REMOTE_WRITE_ACTIONS = frozenSet([
  'convo.create',
  'convo.send',
  'convo.queue.update',
  'convo.queue.delete',
  'convo.queue.reorder',
  'convo.queue.sendNow',
  'convo.queue.mergeSend',
  'convo.approve',
  'convo.cancel',
  'convo.resume',
  'convo.compact',
  'convo.annotate',
  'convo.project.state',
  'opus.dismiss',
  'models.select',
  'project.create',
  'file.prepareUpload',
]);

export function isSafeNonTurboPreset(preset) {
  if (typeof preset !== 'number' && (typeof preset !== 'string' || !/^\d+$/.test(preset.trim()))) return false;
  const value = Number(preset);
  return value === 1 || value === 2;
}

export function isTurboPreset(preset) {
  return !isSafeNonTurboPreset(preset);
}

const BASE64_RE = /^[A-Za-z0-9+/=]+$/;

export function validateMediaItems(rawMedia, maxItems = MAX_MEDIA_ITEMS, maxTotal = MAX_MEDIA_B64_TOTAL) {
  if (rawMedia === undefined || rawMedia === null) return { ok: true, items: [] };
  if (!Array.isArray(rawMedia)) return { ok: false, error: 'invalid_media' };
  if (rawMedia.length > maxItems) return { ok: false, error: 'too_many_media_items' };
  let totalLength = 0;
  const items = [];
  for (const item of rawMedia) {
    if (!item || typeof item !== 'object') return { ok: false, error: 'invalid_media_item' };
    const mimeType = typeof item.mimeType === 'string' ? item.mimeType.trim().toLowerCase() : '';
    if (!ALLOWED_MEDIA_MIMES.has(mimeType)) return { ok: false, error: 'unsupported_media_mime' };
    const dataBase64 = typeof item.dataBase64 === 'string' ? item.dataBase64.trim() : '';
    if (!dataBase64 || dataBase64.length > MAX_MEDIA_B64_ITEM || !BASE64_RE.test(dataBase64)) {
      return { ok: false, error: 'invalid_media_data' };
    }
    totalLength += dataBase64.length;
    if (totalLength > maxTotal) return { ok: false, error: 'media_payload_too_large' };
    const name = typeof item.name === 'string' ? item.name.trim().slice(0, 128) : '';
    items.push({ name: name || 'remote-image.png', mimeType, dataBase64 });
  }
  return { ok: true, items };
}

// Both desktop engines embed ordinary uploads in a trailing text block.
// Keep that block out of the editable prose. Leave unrecognised text intact.
export function splitQueueText(value) {
  const raw = String(value ?? '').trim();
  const marker = '[已上传附件]\n';
  const at = raw.lastIndexOf(marker);
  const plain = { text: raw, files: [] };
  if (at < 0 || (at && raw[at - 1] !== '\n')) return plain;
  const files = [];
  for (const line of raw.slice(at + marker.length).split('\n')) {
    const match = /^- (.+?): (.+)$/.exec(line);
    if (!match) return plain;
    files.push({ name: match[1], hostPath: match[2], line });
  }
  const prefix = raw.slice(0, at).trimEnd();
  return { text: prefix === '请查看并处理以下上传的文件：' ? '' : prefix, files };
}

export function joinQueueText(text, files) {
  const body = String(text || '').trim();
  if (!files?.length) return body;
  return [body, '[已上传附件]\n' + files.map((f) => f.line).join('\n')].filter(Boolean).join('\n\n');
}

export function editQueueText(original, text, replaceFiles = false) {
  if (typeof text !== 'string') return original;
  if (replaceFiles || splitQueueText(text).files.length) return text.trim();
  return joinQueueText(text, splitQueueText(original).files);
}

// Image parts travel separately from prose on both engines. Explicit ordinals
// preserve the mapping even if the receiving client displays all images together.
export function groupQueueText(rows) {
  if (!rows.some((r) => r.count || splitQueueText(r.text).files.length)) return rows.map((r) => r.text).join('\n');
  let next = 1;
  return rows.map(({ text, count }, i) => {
    const images = Array.from({ length: count }, () => '图片' + next++);
    return ['【任务 ' + (i + 1) + '】', text, images.length ? '关联图片：' + images.join('、') : ''].filter(Boolean).join('\n');
  }).join('\n\n');
}

export function validQueueImageEdit(edit, max = 12) {
  return edit && Number.isInteger(edit.count) && edit.count >= 0 && edit.count <= max &&
    Array.isArray(edit.remove) && edit.remove.length <= edit.count &&
    new Set(edit.remove).size === edit.remove.length &&
    edit.remove.every((i) => Number.isInteger(i) && i >= 0 && i < edit.count);
}

export const MCP_JOB_WRITES = frozenSet(['codex.mcpJobs.steer', 'codex.mcpJobs.interrupt']);

export function projectSidebarPatch({ collapsed, expandedMore }) {
  if ((collapsed !== undefined && typeof collapsed !== 'boolean') ||
      (expandedMore !== undefined && typeof expandedMore !== 'boolean') ||
      (collapsed === undefined && expandedMore === undefined)) return null;
  return {
    ...(collapsed !== undefined ? { collapsed } : {}),
    ...(expandedMore !== undefined ? { expandedMore } : {}),
  };
}

// Strictly additive-optional automation extensions on maga-remote/1.
// Remote approval and direct remote input remain disabled in V1.
export const AUTOMATION_READ_METHODS = frozenSet([
  'automation.status.get',
  'automation.preview.subscribe',
  'automation.preview.unsubscribe',
]);
export const AUTOMATION_PRIORITY_STOP_METHODS = Object.freeze([
  'automation.task.stop',
  'automation.task.stopAll',
]);
const AUTOMATION_PRIORITY_STOP_SET = frozenSet(AUTOMATION_PRIORITY_STOP_METHODS);
export function isAutomationPriorityStopMethod(method) {
  return typeof method === 'string' && AUTOMATION_PRIORITY_STOP_SET.has(method);
}
export const AUTOMATION_PREVIEW_EVENT = 'automation.preview.frame';
export const AUTOMATION_PREVIEW_BLACKOUT_EVENT = 'automation.preview.blackout';
export const MAX_AUTOMATION_PREVIEW_BYTES = 128 * 1024;
export const MAX_AUTOMATION_PREVIEW_REMOTE_FPS = 2;

export function estimateBase64Bytes(b64) {
  if (typeof b64 !== 'string') return 0;
  const clean = b64.replace(/\s+/g, '');
  if (!clean) return 0;
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

export const AUTOMATION_TASK_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

export function formatAutomationPreviewPayload(frame, fallbackTs = Date.now()) {
  if (!frame || typeof frame !== 'object') return null;
  const isBlackout = frame.type === AUTOMATION_PREVIEW_BLACKOUT_EVENT || frame.blackout === true;
  const taskId = typeof frame.taskId === 'string' && frame.taskId ? frame.taskId : null;
  const ts = frame.ts ?? frame.timestamp ?? fallbackTs;
  if (isBlackout) {
    return {
      isBlackout: true,
      payload: {
        type: AUTOMATION_PREVIEW_BLACKOUT_EVENT, taskId,
        ...(frame.seq != null ? { seq: frame.seq } : {}),
        reason: String(frame.reason || 'blackout'), ts,
      },
    };
  }
  const b64 = typeof frame.dataBase64 === 'string' ? frame.dataBase64 : '';
  const decodedBytes = estimateBase64Bytes(b64);
  const declaredBytes = Number.isFinite(frame.byteLength) ? frame.byteLength : decodedBytes;
  if (!b64 || decodedBytes > MAX_AUTOMATION_PREVIEW_BYTES || declaredBytes > MAX_AUTOMATION_PREVIEW_BYTES) return null;
  return {
    isBlackout: false,
    payload: {
      type: AUTOMATION_PREVIEW_EVENT, taskId, seq: frame.seq ?? null,
      mimeType: typeof frame.mimeType === 'string' ? frame.mimeType : 'image/jpeg',
      width: Number.isFinite(frame.width) ? frame.width : null,
      height: Number.isFinite(frame.height) ? frame.height : null,
      byteLength: decodedBytes, dataBase64: b64, ts,
    },
  };
}
