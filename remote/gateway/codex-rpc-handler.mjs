import { projectSidebarPatch, validQueueImageEdit, validateMediaItems } from '../shared/protocol.mjs';
import { projectFields, trim } from './ws-rpc-specs.mjs';
import { normalizeSandboxMode, normalizeSandboxPolicy } from './codex-normalizer.mjs';

export const CODEX_ID_RE = /^[A-Za-z0-9._:-]{2,160}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,240}$/, IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;
const COMMIT_HASH_RE = /^[0-9a-f]{7,40}$/i;
const VALID_PERMISSION_MODES = new Set(['approval', 'full-access']);
const VALID_APPROVAL_POLICIES = new Set(['untrusted', 'on-request', 'never']);
const MAX_TEXT_CHARS = 16_384, CODEX_MAX_MEDIA_ITEMS = 12, CODEX_MAX_MEDIA_B64_TOTAL = 5_000_000;
export const ROLE_RANK = Object.freeze({ observe: 0, steer: 1, admin: 2 });
const read = (invoke, minRole = 'observe') => ({ invoke, minRole, write: false });
const write = (invoke, minRole = 'steer') => ({ invoke, minRole, write: true });
const methods = {
  'codex.status': read((a, p) => a.getStatus()),
  'codex.ensureStarted': read((a, p) => a.ensureStarted()),
  'codex.reconnect': write((a, p) => a.reconnect ? a.reconnect() : a.restart(), 'admin'),
  'codex.projects.list': read((a, p) => a.listProjects()),
  'codex.project.create': write((a, p) => a.createProject(p)),
  'codex.project.state': write((a, p) => a.setProjectSidebarState(p)),
  'codex.fs.listDirs': read((a, p) => a.listHostDirs(p.dirPath), 'steer'),
  'codex.threads.list': read((a, p) => a.listThreads(p)),
  'codex.thread.create': write((a, p) => a.createThread(p)),
  'codex.thread.snapshot': read((a, p) => a.getThreadSnapshot(p)),
  'codex.thread.watch': read((a, p) => a.watchThread(p.threadId)),
  'codex.thread.send': write((a, p) => a.sendMessage(p)),
  'codex.thread.interrupt': write((a, p) => a.interruptTurn(p)),
  'codex.thread.queue.list': read((a, p) => a.queueList(p)),
  'codex.thread.queue.update': write((a, p) => a.queueUpdate(p)),
  'codex.thread.queue.delete': write((a, p) => a.queueDelete(p)),
  'codex.thread.queue.reorder': write((a, p) => a.queueReorder(p)),
  'codex.thread.queue.start': write((a, p) => a.queueStart(p)),
  'codex.thread.queue.steer': write((a, p) => a.queueSteer(p)),
  'codex.thread.queue.mergeSend': write((a, p) => a.queueMergeSend(p)),
  'codex.thread.settings': write((a, p) => a.updateSettings(p)),
  'codex.thread.annotate': write((a, p) => a.annotateThread(p)),
  'codex.thread.fork': write((a, p) => a.forkThread(p)),
  'codex.thread.delete': write((a, p) => a.deleteThread(p)),
  'codex.thread.compact': write((a, p) => a.compactThread(p)),
  'codex.models.list': read((a, p) => a.listModels()),
  'codex.inbox.list': read((a, p) => a.listInbox(p)),
  'codex.inbox.respond': write((a, p) => a.respondInbox(p)),
  'codex.overview': read((a, p) => a.getOverview(p)),
  'codex.gitStatus': read((a, p) => a.getGitStatus(p)),
  'codex.gitDiff': read((a, p) => a.getGitDiff(p)),
};
methods['codex.restart'] = methods['codex.reconnect'];
export const CODEX_SPECS = new Map(Object.entries(methods));
const names = write => new Set(Object.keys(methods).filter(key => methods[key].write === write));
export const CODEX_READ_METHODS = names(false);
export const CODEX_WRITE_METHODS = names(true);
export const isCodexMethod = method => CODEX_SPECS.has(method);

function validateMedia(rawMedia) {
  const checked = validateMediaItems(rawMedia, CODEX_MAX_MEDIA_ITEMS, CODEX_MAX_MEDIA_B64_TOTAL);
  return checked.ok ? { ok: true, media: checked.items } : checked;
}

function validateUploadedFiles(rawFiles) {
  if (rawFiles === undefined || rawFiles === null) return { ok: true, uploadedFiles: [] };
  if (!Array.isArray(rawFiles) || rawFiles.length > 12) return failure('invalid_uploaded_files');
  const uploadedFiles = [];
  for (const f of rawFiles) {
    if (!f || typeof f !== 'object') return failure('invalid_uploaded_files');
    const hostPath = typeof f.hostPath === 'string' ? f.hostPath.trim() : (trim(f.path));
    if (!hostPath || hostPath.length > 1024 || hostPath.includes('\0')) return failure('invalid_file_path');
    uploadedFiles.push({
      hostPath,
      fileName: typeof f.fileName === 'string' ? f.fileName.trim().slice(0, 180) : (typeof f.name === 'string' ? f.name.trim().slice(0, 180) : ''),
      mimeType: typeof f.mimeType === 'string' ? f.mimeType.trim().slice(0, 128) : '',
    });
  }
  return { ok: true, uploadedFiles };
}

function isValidId(val, allowEmpty = false) {
  const s = trim(val);
  if (!s) return allowEmpty;
  return CODEX_ID_RE.test(s);
}

function validatePermissionArgs(params = {}, { allowSandbox = false } = {}) {
  const out = {};
  if (params.permissionMode !== undefined && params.permissionMode !== null && params.permissionMode !== '') {
    if (typeof params.permissionMode !== 'string' || !VALID_PERMISSION_MODES.has(params.permissionMode.trim())) {
      return failure('invalid_permission_mode');
    }
    out.permissionMode = params.permissionMode.trim();
  }
  if (params.approvalPolicy !== undefined && params.approvalPolicy !== null && params.approvalPolicy !== '') {
    if (typeof params.approvalPolicy === 'string') {
      const ap = params.approvalPolicy.trim();
      if (!VALID_APPROVAL_POLICIES.has(ap)) return failure('invalid_approval_policy');
      out.approvalPolicy = ap;
    } else if (typeof params.approvalPolicy === 'object' && !Array.isArray(params.approvalPolicy) && Object.keys(params.approvalPolicy).length > 0) {
      out.approvalPolicy = { ...params.approvalPolicy };
    } else { return failure('invalid_approval_policy'); }
  }
  if (allowSandbox && params.sandbox !== undefined && params.sandbox !== null && params.sandbox !== '') {
    if (typeof params.sandbox !== 'string') return failure('invalid_sandbox');
    const sb = normalizeSandboxMode(params.sandbox);
    if (!sb) return failure('invalid_sandbox');
    out.sandbox = sb;
  }
  if (params.sandboxPolicy !== undefined && params.sandboxPolicy !== null && params.sandboxPolicy !== '') {
    const sp = normalizeSandboxPolicy(params.sandboxPolicy);
    if (!sp) return failure('invalid_sandbox_policy');
    out.sandboxPolicy = sp;
  }
  return { ok: true, params: out };
}

export function validateCodexParams(method, params = {}) {
  if (method === 'codex.status' || method === 'codex.ensureStarted' || method === 'codex.restart' || method === 'codex.reconnect' || method === 'codex.projects.list' || method === 'codex.models.list') {
    return { ok: true, params: {} };
  }
  if (method === 'codex.overview') return { ok: true, params: { force: Boolean(params.force) } };
  if (method === 'codex.fs.listDirs') {
    const dirPath = trim(params.dirPath);
    if (dirPath.length > 512 || dirPath.includes('\0')) return failure('invalid_dir_path');
    return { ok: true, params: { dirPath } };
  }
  if (method === 'codex.project.create') {
    const fields = projectFields(params);
    if (fields.error) return fields;
    const { name, folderPath, createSubdir } = fields;
    const idempotencyKey = trim(params.idempotencyKey);
    if (idempotencyKey && !IDEMPOTENCY_KEY_RE.test(idempotencyKey)) return failure('invalid_idempotency_key');
    return { ok: true, params: { name, folderPath, createSubdir, idempotencyKey }, auditMeta: { name, folderPath, createSubdir } };
  }
  if (method === 'codex.project.state') {
    if (params.projectId !== undefined && params.projectId !== null && typeof params.projectId !== 'string') {
      return failure('invalid_project_id');
    }
    const projectId = trim(params.projectId);
    if (projectId && !isValidId(projectId)) return failure('invalid_project_id');
    if (params.projectLabel !== undefined && params.projectLabel !== null && typeof params.projectLabel !== 'string') {
      return failure('invalid_project_label');
    }
    const projectLabel = typeof params.projectLabel === 'string' ? params.projectLabel.replace(/[\r\n\0]+/g, ' ').trim() : '';
    if (projectLabel.length > 160) return failure('invalid_project_label');
    if (!projectId && !projectLabel) return failure('project_id_or_label_required');
    const patch = projectSidebarPatch(params);
    if (!patch) {
      if (params.collapsed !== undefined && typeof params.collapsed !== 'boolean') return failure('invalid_collapsed');
      if (params.expandedMore !== undefined && typeof params.expandedMore !== 'boolean') return failure('invalid_expanded_more');
      return failure('invalid_project_state_patch');
    }
    return { ok: true, params: { projectId, projectLabel, ...patch },
      auditMeta: { ...(projectId ? { projectId } : {}), ...(projectLabel ? { projectLabel } : {}), ...patch } };
  }
  if (method === 'codex.threads.list') {
    if (!isValidId(params.projectId, true)) return failure('invalid_project_id');
    const searchTerm = trim(params.searchTerm).slice(0, 128), cursor = trim(params.cursor).slice(0, 256);
    const limit = Number.isInteger(params.limit) ? Math.min(100, Math.max(1, params.limit)) : 50;
    return { ok: true, params: { projectId: String(params.projectId || '').trim(), ...(typeof params.archived === 'boolean' ? { archived: params.archived } : {}), searchTerm, cursor, limit } };
  }
  if (method.startsWith('codex.thread.') && method !== 'codex.thread.create' && !isValidId(params.threadId))
    return failure('invalid_thread_id');
  if (method === 'codex.thread.create') {
    if (!isValidId(params.projectId, true)) return failure('invalid_project_id');
    const cwd = trim(params.cwd);
    if (cwd && (cwd.length > 512 || cwd.includes('\0'))) return failure('invalid_cwd');
    const text = typeof params.text === 'string' ? params.text : '';
    if (text.length > MAX_TEXT_CHARS) return failure('invalid_text_length');
    const mediaRes = validateMedia(params.media);
    if (!mediaRes.ok) return mediaRes;
    const filesRes = validateUploadedFiles(params.uploadedFiles);
    if (!filesRes.ok) return filesRes;
    const permRes = validatePermissionArgs(params, { allowSandbox: true });
    if (!permRes.ok) return permRes;
    return {
      ok: true,
      params: {
        projectId: String(params.projectId || '').trim(), cwd, text, media: mediaRes.media,
        uploadedFiles: filesRes.uploadedFiles, model: trim(params.model), effort: trim(params.effort),
        collaborationMode: params.collaborationMode ?? null, ...permRes.params,
      },
      auditMeta: {
        projectId: params.projectId || '', textLen: text.length,
        ...(permRes.params.permissionMode ? { permissionMode: permRes.params.permissionMode } : {}),
      },
    };
  }
  if (method === 'codex.thread.snapshot') {
    const cursor = trim(params.cursor).slice(0, 256);
    const limit = Number.isInteger(params.limit) ? Math.min(50, Math.max(1, params.limit)) : 15;
    return { ok: true, params: { threadId: params.threadId.trim(), cursor, limit } };
  }
  if (method === 'codex.thread.watch' || method === 'codex.thread.queue.list' || method === 'codex.thread.compact' || method === 'codex.thread.fork' || method === 'codex.thread.delete') {
    return { ok: true, params: { threadId: params.threadId.trim() }, auditMeta: { threadId: params.threadId.trim() } };
  }
  if (method === 'codex.thread.send') {
    if (typeof params.text !== 'string') return failure('invalid_text');
    const mediaRes = validateMedia(params.media);
    if (!mediaRes.ok) return mediaRes;
    const filesRes = validateUploadedFiles(params.uploadedFiles);
    if (!filesRes.ok) return filesRes;
    if ((!params.text.trim() && mediaRes.media.length === 0 && filesRes.uploadedFiles.length === 0) || params.text.length > MAX_TEXT_CHARS) {
      return failure('invalid_text_length');
    }
    if (!isValidId(params.expectedTurnId, true)) return failure('invalid_turn_id');
    const permRes = validatePermissionArgs(params, { allowSandbox: false });
    if (!permRes.ok) return permRes;
    const sendMode = params.sendMode === 'queue' || params.sendMode === 'steer' ? params.sendMode : '';
    return {
      ok: true,
      params: {
        threadId: params.threadId.trim(), text: params.text, media: mediaRes.media, uploadedFiles: filesRes.uploadedFiles,
        sendMode, collaborationMode: params.collaborationMode ?? null, model: trim(params.model), effort: trim(params.effort),
        expectedTurnId: trim(params.expectedTurnId), clientUserMessageId: trim(params.clientUserMessageId).slice(0, 128),
        forceIgnoreDesktopDraft: Boolean(params.forceIgnoreDesktopDraft), ...permRes.params,
      },
      auditMeta: {
        threadId: params.threadId.trim(), sendMode: sendMode || 'start', textLen: params.text.length,
        mediaCount: mediaRes.media.length, ...(params.forceIgnoreDesktopDraft ? { forceIgnoreDesktopDraft: true } : {}),
        ...(permRes.params.permissionMode ? { permissionMode: permRes.params.permissionMode } : {}),
      },
    };
  }
  if (method === 'codex.thread.interrupt') {
    if (!isValidId(params.turnId, true)) return failure('invalid_turn_id');
    return { ok: true, params: { threadId: params.threadId.trim(), turnId: String(params.turnId || '').trim() }, auditMeta: { threadId: params.threadId.trim() } };
  }
  if (method === 'codex.thread.queue.update' || method === 'codex.thread.queue.steer') {
    if (!isValidId(params.queuedSubmissionId)) return failure('invalid_queued_submission_id');
    const steer = method === 'codex.thread.queue.steer';
    const p = { threadId: params.threadId.trim(), queuedSubmissionId: params.queuedSubmissionId.trim() };
    if (!steer && params.imageEdit !== undefined) {
      if (!validQueueImageEdit(params.imageEdit)) return failure('invalid_queue_image_edit');
      const { count, remove } = params.imageEdit;
      const checked = validateMedia(params.imageEdit.add);
      if (!checked.ok) return checked;
      if (count - remove.length + checked.media.length > CODEX_MAX_MEDIA_ITEMS) return failure('too_many_media_items');
      p.imageEdit = { count, remove, add: checked.media };
    }
    if (!steer && params.replaceFiles === true) p.replaceFiles = true;
    if (!steer || params.text !== undefined) {
      if (typeof params.text !== 'string' || (!params.text.trim() && !p.imageEdit) || params.text.length > MAX_TEXT_CHARS) return failure('invalid_text_length');
      p.text = params.text;
    }
    if (steer && params.expectedTurnId !== undefined) {
      if (!isValidId(params.expectedTurnId)) return failure('invalid_turn_id');
      p.expectedTurnId = params.expectedTurnId.trim();
    }
    return { ok: true, params: p, auditMeta: { threadId: p.threadId } };
  }
  if (method === 'codex.thread.queue.delete' || method === 'codex.thread.queue.start') {
    const allowEmpty = method === 'codex.thread.queue.start';
    if (!isValidId(params.queuedSubmissionId, allowEmpty)) return failure('invalid_queued_submission_id');
    return { ok: true, params: { threadId: params.threadId.trim(), queuedSubmissionId: String(params.queuedSubmissionId || '').trim() }, auditMeta: { threadId: params.threadId.trim() } };
  }
  if (method === 'codex.thread.queue.reorder') {
    if (!Array.isArray(params.queuedSubmissionIds) || params.queuedSubmissionIds.some((id) => !isValidId(id))) return failure('invalid_queued_submission_ids');
    return { ok: true, params: { threadId: params.threadId.trim(), queuedSubmissionIds: params.queuedSubmissionIds.map((s) => s.trim()) }, auditMeta: { threadId: params.threadId.trim() } };
  }
  if (method === 'codex.thread.queue.mergeSend') {
    if (!Array.isArray(params.queuedSubmissionIds) || params.queuedSubmissionIds.length === 0 || params.queuedSubmissionIds.length > 50 || params.queuedSubmissionIds.some((id) => !isValidId(id))) {
      return failure('invalid_queued_submission_ids');
    }
    const cleanOverrides = {};
    if (params.textOverrides && typeof params.textOverrides === 'object' && !Array.isArray(params.textOverrides)) {
      for (const [k, v] of Object.entries(params.textOverrides)) {
        if (!isValidId(k) || typeof v !== 'string' || v.length > MAX_TEXT_CHARS) return failure('invalid_text_length');
        cleanOverrides[k.trim()] = v;
      }
    }
    const ids = params.queuedSubmissionIds.map((s) => s.trim());
    return { ok: true, params: { threadId: params.threadId.trim(), queuedSubmissionIds: ids, textOverrides: cleanOverrides }, auditMeta: { threadId: params.threadId.trim(), count: ids.length } };
  }
  if (method === 'codex.thread.settings') {
    const permRes = validatePermissionArgs(params, { allowSandbox: false });
    if (!permRes.ok) return permRes;
    return {
      ok: true,
      params: {
        threadId: params.threadId.trim(), ...(params.model ? { model: String(params.model).trim() } : {}),
        ...(params.effort ? { effort: String(params.effort).trim() } : {}),
        ...(params.collaborationMode ? { collaborationMode: params.collaborationMode } : {}), ...permRes.params,
      },
      auditMeta: {
        threadId: params.threadId.trim(),
        ...(permRes.params.permissionMode ? { permissionMode: permRes.params.permissionMode } : {}),
      },
    };
  }
  if (method === 'codex.thread.annotate') {
    const title = typeof params.title === 'string' ? params.title.replace(/[\r\n]+/g, ' ').trim().slice(0, 160) : undefined;
    const archived = typeof params.archived === 'boolean' ? params.archived : undefined;
    const pinned = typeof params.pinned === 'boolean' ? params.pinned : undefined;
    let projectId;
    if (params.projectId !== undefined) {
      if (params.projectId !== null && typeof params.projectId !== 'string') return failure('invalid_project_id');
      const cleanPid = params.projectId === null ? '' : params.projectId.trim();
      if (cleanPid && !isValidId(cleanPid)) return failure('invalid_project_id');
      projectId = cleanPid;
    }
    let unread;
    if (params.unread !== undefined) {
      if (typeof params.unread !== 'boolean') return failure('invalid_unread');
      unread = params.unread;
    }
    if (title === undefined && archived === undefined && pinned === undefined && projectId === undefined && unread === undefined) {
      return failure('invalid_annotation_patch');
    }
    return {
      ok: true, params: { threadId: params.threadId.trim(), title, archived, pinned, projectId, unread },
      auditMeta: { threadId: params.threadId.trim(), ...(projectId !== undefined ? { projectId } : {}), ...(unread !== undefined ? { unread } : {}) },
    };
  }
  if (method === 'codex.inbox.list') {
    if (!isValidId(params.threadId, true)) return failure('invalid_thread_id');
    return { ok: true, params: { threadId: String(params.threadId || '').trim() } };
  }
  if (method === 'codex.inbox.respond') {
    const reqId = params.requestId;
    const reqStr = typeof reqId === 'number' && Number.isInteger(reqId) && reqId >= 0 ? String(reqId) : (typeof reqId === 'string' ? reqId.trim() : '');
    if (!reqStr || !REQUEST_ID_RE.test(reqStr)) return failure('invalid_request_id');
    if (!isValidId(params.threadId)) return failure('invalid_thread_id');
    if (!isValidId(params.itemId)) return failure('invalid_item_id');
    return {
      ok: true,
      params: {
        requestId: reqStr, threadId: params.threadId.trim(), itemId: params.itemId.trim(),
        answers: params.answers, decision: params.decision, permissions: params.permissions, scope: params.scope,
        action: params.action, selectedOptions: params.selectedOptions, freeformAnswer: params.freeformAnswer,
      },
      auditMeta: { requestId: reqStr, threadId: params.threadId.trim(), itemId: params.itemId.trim(), ...(params.decision ? { decision: params.decision } : {}), ...(params.action ? { action: params.action } : {}) },
    };
  }
  if (method === 'codex.gitStatus' || method === 'codex.gitDiff') {
    if (!isValidId(params.projectId, true)) return failure('invalid_project_id');
    if (!isValidId(params.threadId, true)) return failure('invalid_thread_id');
    if (!params.projectId && !params.threadId) return failure('project_or_thread_required');
    if (method === 'codex.gitDiff') {
      const filePath = trim(params.filePath), commitHash = trim(params.commitHash);
      if (commitHash && !COMMIT_HASH_RE.test(commitHash)) return failure('invalid_commit_hash');
      if (!filePath || filePath.length > 512 || filePath.startsWith('-') || filePath.includes('\0')) return failure('invalid_file_path');
      return { ok: true, params: { projectId: String(params.projectId || '').trim(), threadId: String(params.threadId || '').trim(), filePath, commitHash } };
    }
    return { ok: true, params: { projectId: String(params.projectId || '').trim(), threadId: String(params.threadId || '').trim() } };
  }
  return failure('method_not_supported');
}


export const failure = error => ({ ok: false, error });
export const success = result => ({ ok: true, result });
export function forbidden(role, minRole, ranks = ROLE_RANK) {
  return (ranks[role] ?? 0) < (ranks[minRole] ?? 0)
    ? failure(minRole === 'admin' ? 'forbidden_role_admin' : 'forbidden_role_observe') : null;
}

export async function invokeCodex(adapter, spec, params) {
  try {
    const result = await spec.invoke(adapter, params);
    if (result?.ok !== false || !result.error) return success(result);
    const detail = typeof result.detail === 'string' && result.detail.slice(0, 240);
    return { ...failure(result.error), ...(detail ? { detail } : {}) };
  } catch (err) {
    const code = String(err?.code || err?.message || 'codex_error');
    const detail = (typeof err?.detail === 'string' && err.detail ||
      (err?.message && String(err.message) !== code ? String(err.message) : '')).slice(0, 240);
    return detail ? { ...failure(code + ': ' + detail), detail } : failure(code);
  }
}

export function subscribeCodex(adapter, broadcast) {
  return typeof broadcast === 'function' && typeof adapter?.onDelta === 'function'
    ? adapter.onDelta(payload => broadcast(payload)) : () => {};
}

export function createCodexRpcHandler({ codexAdapter, roleRank, checkWriteGuard, recordAudit, broadcastDelta } = {}) {
  async function handle(method, params = {}, { client, device } = {}) {
    const spec = CODEX_SPECS.get(method);
    if (!spec) return failure('method_not_supported');
    const role = String(device?.role || client?.device?.role || 'observe');
    const meta = { deviceId: device?.deviceId || client?.device?.deviceId, role, method };
    const denied = forbidden(role, spec.minRole, roleRank);
    if (denied) {
      recordAudit?.('codex_rpc_forbidden', meta);
      return denied;
    }
    if (spec.write && typeof checkWriteGuard === 'function') {
      const guard = await checkWriteGuard(client, method, params, device);
      if (guard?.ok === false) return failure(guard.error || 'write_rate_limited');
    }
    const built = validateCodexParams(method, params && typeof params === 'object' ? params : {});
    if (!built.ok) return failure(built.error);
    const out = await invokeCodex(codexAdapter, spec, built.params);
    if (spec.write) recordAudit?.('codex_write', { ...meta, ...built.auditMeta, ...(out.ok ? { ok: true } : out) });
    return out;
  }
  return { isCodexMethod, handle, close: subscribeCodex(codexAdapter, broadcastDelta) };
}
