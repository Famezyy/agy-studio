import { editQueueText, groupQueueText } from '../shared/protocol.mjs';

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { prepareThreadUploadDir } from './codex-disk-fallback.mjs';
import {
  buildUploadedFilesSummary, decodeDownloadFilePath, inferUploadMimeType, isPathInsideDir,
  isSensitiveDownloadPath, isUncOrDevicePath, normalizePathKey, resolveCodexDownloadScope, sanitizeUploadFileName,
  stripWinExtendedPrefix,
} from './codex-normalizer.mjs';

export function createCodexTurns({
  threadsById, isHostAttached, diskFallback, readThreadMetaSafe, toNormalizedThread, projectsById,
  uploadSubdir, now, fail, cdpClient, makeId, activeTurnByThread, turnStartWaiters, isInvalidParamsErr,
  withThreadLoaded, setActiveTurn, requireDesktop, MAX_UPLOAD_BYTES, MAX_DOWNLOAD_BYTES, listProjects,
  syncProjectIndex, referencedFilesByThread,
}) {
  async function resolveThreadCwd(threadId) {
    let t = threadsById.get(threadId);
    if (!t?.cwd) {
      if (!isHostAttached()) {
        const snap = diskFallback.getThreadSnapshot({ threadId, limit: 1 });
        if (snap?.thread) { threadsById.set(threadId, snap.thread); t = snap.thread; }
      } else {
        const res = await readThreadMetaSafe(threadId);
        if (res?.thread) t = toNormalizedThread(res.thread);
      }
    }
    return t?.cwd || projectsById.get(t?.projectId)?.rootPath || '';
  }
  async function buildUserInput(threadId, { text = '', media = [], uploadedFiles = [] } = {}) {
    const imageInputs = [];
    if (Array.isArray(media) && media.length > 0) {
      const dir = prepareThreadUploadDir(threadId, await resolveThreadCwd(threadId), uploadSubdir);
      for (const item of media) {
        if (!item || typeof item.dataBase64 !== 'string') continue;
        const destPath = path.join(dir, `${now()}-${crypto.randomBytes(3).toString('hex')}-${sanitizeUploadFileName(item.name || 'image.png')}`);
        if (!isPathInsideDir(dir, destPath)) throw fail('upload_dir_forbidden');
        fs.writeFileSync(destPath, Buffer.from(item.dataBase64, 'base64'), { mode: 0o600 });
        imageInputs.push({ type: 'localImage', path: destPath });
      }
    }
    const { finalText, attachments } = buildUploadedFilesSummary(text, uploadedFiles);
    if (attachments.length > 0) {
      const uploadDir = prepareThreadUploadDir(threadId, await resolveThreadCwd(threadId), uploadSubdir);
      const realUploadDir = fs.realpathSync(uploadDir);
      for (const att of attachments) {
        const rawPath = String(att?.path || '');
        if (!rawPath || isUncOrDevicePath(rawPath) || isSensitiveDownloadPath(rawPath)) {
          throw fail('file_path_forbidden');
        }
        let realAtt = '';
        try {
          const st = fs.lstatSync(rawPath);
          if (st.isSymbolicLink() || !st.isFile()) throw fail('file_path_forbidden');
          realAtt = fs.realpathSync(rawPath);
        } catch (err) {
          throw err?.code === 'file_path_forbidden' ? err : fail('file_path_forbidden');
        }
        if (isUncOrDevicePath(realAtt) || isSensitiveDownloadPath(realAtt) || !isPathInsideDir(realUploadDir, realAtt)) {
          throw fail('file_path_forbidden');
        }
        cdpClient.rpc('thread/attachment/add', { threadId, attachmentType: 'file', identityKey: realAtt, payload: { ...att, path: realAtt } }, { timeoutMs: 3000 }).catch(() => {});
      }
    }
    const input = [];
    if (finalText.trim() || imageInputs.length === 0) input.push({ type: 'text', text: finalText });
    input.push(...imageInputs);
    return input;
  }
  async function startTurn(threadId, input, { model = '', effort = '', collab = null, approvalPolicy = '', sandboxPolicy = null, clientUserMessageId = '', turnTrigger = '' } = {}) {
    const params = {
      threadId, clientUserMessageId: clientUserMessageId || makeId('rcm'), input,
      ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(collab ? { collaborationMode: collab } : {}),
      ...(approvalPolicy ? { approvalPolicy } : {}), ...(sandboxPolicy ? { sandboxPolicy } : {}), ...(turnTrigger ? { turnTrigger } : {}),
    };
    const prevTurnId = activeTurnByThread.get(threadId) || '';
    let resolveEarly;
    const earlyP = new Promise((r) => { resolveEarly = r; });
    const wSet = turnStartWaiters.get(threadId) || new Set();
    wSet.add(resolveEarly); turnStartWaiters.set(threadId, wSet);
    const callStart = async () => {
      try { return (await cdpClient.rpc('turn/start', params, { timeoutMs: 28_000 }))?.turn || null; }
      catch (err) {
        if (!turnTrigger || !isInvalidParamsErr(err)) throw err;
        const { turnTrigger: _ignored, ...fb } = params;
        return (await cdpClient.rpc('turn/start', fb, { timeoutMs: 28_000 }))?.turn || null;
      }
    };
    const rpcP = withThreadLoaded(threadId, callStart);
    rpcP.catch(() => {});
    try {
      const turn = await Promise.race([rpcP, earlyP]);
      if (turn?.id) setActiveTurn(threadId, turn.id);
      return turn || null;
    } catch (err) {
      const curId = activeTurnByThread.get(threadId) || '';
      if (curId && curId !== prevTurnId && /timeout/i.test(`${err?.code || ''} ${err?.message || ''}`)) return { id: curId, status: 'inProgress' };
      throw err;
    } finally { wSet.delete(resolveEarly); if (!wSet.size) turnStartWaiters.delete(threadId); }
  }
  async function prepareUploadPath({ threadId, fileName = 'attachment.bin', mimeType = '', sizeBytes = 0 } = {}) {
    await requireDesktop();
    const size = Number(sizeBytes);
    if (!Number.isFinite(size) || size <= 0 || size > MAX_UPLOAD_BYTES) throw fail('invalid_upload_size');
    const dir = prepareThreadUploadDir(threadId, await resolveThreadCwd(threadId), uploadSubdir);
    const safeName = sanitizeUploadFileName(fileName);
    const uniqueName = `${now()}-${crypto.randomBytes(3).toString('hex')}-${safeName}`, destPath = path.join(dir, uniqueName);
    if (!isPathInsideDir(dir, destPath)) throw fail('upload_dir_forbidden');
    return { ok: true, destPath, fileName: uniqueName, maxBytes: Math.min(MAX_UPLOAD_BYTES, Math.ceil(size) + 64 * 1024), mimeType: inferUploadMimeType(safeName, mimeType) };
  }
  async function resolveDownloadPath({ threadId = '', filePath = '', role = 'observe', inline = false } = {}) {
    void role;
    const decoded = decodeDownloadFilePath(filePath);
    if (!decoded) throw fail('invalid_file_path');
    const baseCwd = !path.isAbsolute(decoded) && threadId ? await resolveThreadCwd(threadId).catch(() => '') : '';
    if (!path.isAbsolute(decoded) && !baseCwd) throw fail('invalid_file_path');
    const candidateAbs = path.isAbsolute(decoded) ? path.resolve(decoded) : path.resolve(baseCwd, decoded);
    let lst;
    try { lst = fs.lstatSync(candidateAbs); } catch (err) { throw fail(err?.code === 'ENOENT' ? 'file_not_found' : 'file_access_denied'); }
    if (lst.isSymbolicLink() || !lst.isFile()) throw fail('file_path_forbidden');
    if (lst.size > MAX_DOWNLOAD_BYTES) throw fail('file_too_large');
    let realPath;
    try { realPath = fs.realpathSync(candidateAbs); } catch (err) { throw fail(err?.code === 'ENOENT' ? 'file_not_found' : 'file_access_denied'); }
    try { fs.accessSync(realPath, fs.constants.R_OK); } catch { throw fail('file_access_denied'); }
    if (isSensitiveDownloadPath(realPath)) throw fail('file_path_forbidden');
    if (projectsById.size === 0) {
      if (isHostAttached()) await listProjects().catch(() => {});
      else syncProjectIndex(diskFallback.listProjects().projects || []);
    }
    const threadCwd = threadId ? await resolveThreadCwd(threadId).catch(() => '') : '', projectRoots = [];
    if (threadCwd) projectRoots.push(threadCwd);
    for (const proj of projectsById.values()) {
      const roots = Array.isArray(proj?.roots) && proj.roots.length > 0 ? proj.roots : (proj?.rootPath ? [proj.rootPath] : []);
      for (const r of roots) if (r) projectRoots.push(r);
    }
    const toRealDir = (dir) => {
      try {
        const clean = stripWinExtendedPrefix(dir);
        if (!clean) return '';
        const stDir = fs.lstatSync(clean);
        return !stDir.isSymbolicLink() && stDir.isDirectory() ? fs.realpathSync(clean) : '';
      } catch { return ''; }
    };
    const scope = resolveCodexDownloadScope({
      realPath, threadId, threadCwd, projectRoots,
      globalStateRaw: diskFallback.readGlobalState?.(projectsById)?.raw || null,
      codexHome: diskFallback.codexHome, uploadSubdir,
      memoryRefMap: threadId ? referencedFilesByThread.get(threadId) || null : null,
      diskRefResolver: (tid, rp, cwd) => {
        const hit = diskFallback.findThreadReferencedFile?.(tid, rp, cwd) || '';
        if (hit && tid) {
          let map = referencedFilesByThread.get(tid);
          if (!map) { map = new Map(); referencedFilesByThread.set(tid, map); }
          map.set(normalizePathKey(rp), rp);
        }
        return hit;
      },
      toRealDir, realpathFn: fs.realpathSync,
    });
    if (!scope) throw fail('file_path_forbidden');
    const fileName = path.basename(realPath);
    return { ok: true, targetPath: realPath, absPath: realPath, fileName, mimeType: inferUploadMimeType(fileName), sizeBytes: lst.size, bytes: lst.size, scope, inline: Boolean(inline) };
  }
  return { resolveThreadCwd, buildUserInput, startTurn, prepareUploadPath, resolveDownloadPath };
}

export function createCodexQueue({
  isHostAttached, fail, cdpClient, queuesByThread, emitDelta, activeTurnByThread, interruptedThreadIds,
  queueStartLocks, inbox, startedQueueIds, withThreadLoaded, clearQueueAutoTimer, queueAutoTimers,
  autoStartQueueDelayMs, requireDesktop, buildUserInput, clearActiveTurn, completedTurnIds, startTurn,
}) {
  async function syncQueueAndEmit(threadId, { strict = false } = {}) {
    if (!isHostAttached()) {
      if (strict) throw fail('codex_not_connected');
      return [];
    }
    const qRes = await cdpClient.rpc('thread/queue/list', { threadId }, { timeoutMs: 4000 }).catch((err) => {
      if (strict) throw err;
      return null;
    });
    if (!Array.isArray(qRes?.data)) {
      if (strict) throw fail('queue_list_failed');
      return queuesByThread.get(threadId) || [];
    }
    const items = qRes.data;
    queuesByThread.set(threadId, items);
    emitDelta('codex_queue', { threadId, items });
    return items;
  }
  async function isThreadIdleOnServer(threadId) {
    try {
      const r = await cdpClient.rpc('thread/read', { threadId, includeTurns: false }, { timeoutMs: 4000 });
      return r?.thread?.status?.type !== 'active';
    } catch { return !activeTurnByThread.has(threadId); }
  }
  async function tryAutoStartNextQueued(threadId) {
    if (!isHostAttached() || activeTurnByThread.has(threadId) || interruptedThreadIds.has(threadId)) return;
    // A turn can complete while a queued steer is still being acknowledged.
    if (queueStartLocks.has(threadId)) return scheduleQueueAutoStart(threadId);
    if (inbox.listItems({ threadId }).counts.total > 0) return;
    queueStartLocks.add(threadId);
    let headId = '';
    try {
      if (!(await isThreadIdleOnServer(threadId)) || activeTurnByThread.has(threadId) || interruptedThreadIds.has(threadId)) return;
      const head = (await syncQueueAndEmit(threadId, { strict: true }))[0];
      if (!head?.id || startedQueueIds.has(head.id)) return;
      headId = head.id;
      startedQueueIds.add(headId);
      await withThreadLoaded(threadId, () => cdpClient.rpc('thread/queue/start', { threadId, queuedSubmissionId: headId }, { timeoutMs: 8000 }));
      await syncQueueAndEmit(threadId);
    } catch {
      if (headId) startedQueueIds.delete(headId);
    } finally { queueStartLocks.delete(threadId); }
  }
  function scheduleQueueAutoStart(threadId) {
    clearQueueAutoTimer(threadId);
    const timer = setTimeout(() => { queueAutoTimers.delete(threadId); tryAutoStartNextQueued(threadId).catch(() => {}); }, autoStartQueueDelayMs);
    timer.unref?.();
    queueAutoTimers.set(threadId, timer);
  }
  async function queueRpc(rpcMethod, body) {
    await requireDesktop();
    if (rpcMethod !== 'thread/queue/update' && queueStartLocks.has(body.threadId)) throw fail('queue_start_in_flight');
    const res = await withThreadLoaded(body.threadId, () => cdpClient.rpc(rpcMethod, body, { timeoutMs: 6000 }));
    return { ok: true, ...(res || {}), items: await syncQueueAndEmit(body.threadId) };
  }
  function queueParts(item) {
    const raw = Array.isArray(item.input) ? item.input : [], parts = raw.filter((p) => p?.type && p.type !== 'text');
    const text = raw.filter((p) => p?.type === 'text').map((p) => p.text).join('\n') ||
      item.text || (parts.length ? '' : item.previewText || item.preview || '');
    if (Number(item.mediaCount || 0) > parts.filter(isQueueImage).length) throw fail('queue_attachments_changed');
    return { text, parts };
  }
  function isQueueImage(p) { return p.type === 'localImage' || p.type === 'image'; }
  async function queueUpdate({ threadId, queuedSubmissionId, text, imageEdit, replaceFiles }) {
    await requireDesktop();
    if (queueStartLocks.has(threadId)) throw fail('queue_start_in_flight');
    queueStartLocks.add(threadId);
    try {
      const list = await syncQueueAndEmit(threadId, { strict: true }), item = list.find((q) => q.id === queuedSubmissionId);
      if (!item || startedQueueIds.has(item.id)) throw fail('queued_message_not_found');
      const original = queueParts(item), content = editQueueText(original.text, text, replaceFiles);
      let parts = original.parts;
      if (imageEdit) {
        if (imageEdit.count !== parts.filter(isQueueImage).length) throw fail('queue_attachments_changed');
        let index = 0;
        parts = parts.filter((p) => !isQueueImage(p) || !imageEdit.remove.includes(index++));
        if (imageEdit.add.length) parts.push(...await buildUserInput(threadId, { media: imageEdit.add }));
      }
      if ((!content && !parts.length) || content.length > 16_384) throw fail('invalid_text_length');
      const input = content ? [{ type: 'text', text: content }, ...parts] : parts;
      return await queueRpc('thread/queue/update', { threadId, queuedSubmissionId, input });
    } finally { queueStartLocks.delete(threadId); }
  }
  async function queueStart({ threadId, queuedSubmissionId = '' }) {
    await requireDesktop();
    if (queueStartLocks.has(threadId)) throw fail('queue_start_in_flight');
    let reserved = false;
    queueStartLocks.add(threadId);
    try {
      if (!queuedSubmissionId) queuedSubmissionId = (await syncQueueAndEmit(threadId, { strict: true }))[0]?.id;
      if (!queuedSubmissionId || startedQueueIds.has(queuedSubmissionId)) throw fail('queued_message_not_found');
      interruptedThreadIds.delete(threadId);
      startedQueueIds.add(queuedSubmissionId);
      reserved = true;
      const res = await withThreadLoaded(threadId, () => cdpClient.rpc('thread/queue/start', { threadId, ...(queuedSubmissionId ? { queuedSubmissionId } : {}) }, { timeoutMs: 8000 }));
      return { ok: true, ...(res || {}), items: await syncQueueAndEmit(threadId) };
    } catch (err) {
      if (reserved) startedQueueIds.delete(queuedSubmissionId);
      throw err;
    } finally { queueStartLocks.delete(threadId); }
  }
  async function steerTurn(threadId, expectedTurnId, input, clientUserMessageId, fromInbox = false) {
    if (!expectedTurnId) throw fail('turn_already_ended');
    try {
      const res = await cdpClient.rpc('turn/steer', { threadId, expectedTurnId, input, ...(clientUserMessageId ? { clientUserMessageId } : {}) }, { timeoutMs: 8000 });
      if (!fromInbox) {
        inbox.closeAsyncByThread?.(threadId, 'user_replied');
        inbox.closePlanByThread?.(threadId, 'user_replied');
      }
      return { ok: true, mode: 'steered', turnId: res?.turnId || expectedTurnId };
    } catch (err) {
      if (await isThreadIdleOnServer(threadId) || /completed|ended|not active|no active turn|invalid expected/i.test(String(err?.message || ''))) {
        if (activeTurnByThread.get(threadId) === expectedTurnId) clearActiveTurn(threadId, expectedTurnId);
        throw fail('turn_already_ended');
      }
      throw err;
    }
  }
  async function queueSteer({ threadId, queuedSubmissionId, expectedTurnId, text }) {
    await requireDesktop();
    const target = expectedTurnId || activeTurnByThread.get(threadId);
    if (!target) throw fail('turn_already_ended');
    if (queueStartLocks.has(threadId)) throw fail('queue_start_in_flight');
    if (startedQueueIds.has(queuedSubmissionId)) throw fail('queued_message_not_found');
    queueStartLocks.add(threadId);
    try {
      const list = await syncQueueAndEmit(threadId, { strict: true }), item = list.find((q) => q.id === queuedSubmissionId);
      if (!item) throw fail('queued_message_not_found');
      const active = activeTurnByThread.get(threadId);
      if ((active && active !== target) || completedTurnIds.has(target)) throw fail('turn_already_ended');
      const original = queueParts(item), content = editQueueText(original.text, text);
      if (content.length > 16_384 || (!content && !original.parts.length)) throw fail('invalid_text_length');
      const input = text === undefined && item.input?.length ? item.input
        : [...(content ? [{ type: 'text', text: content }] : []), ...original.parts];
      // Keep the native submission queued until the running turn accepts it.
      const result = await steerTurn(threadId, target, input, item.clientUserMessageId);
      return { ...result, ...await cleanupAccepted(threadId, list, [item]) };
    } finally { queueStartLocks.delete(threadId); }
  }
  async function cleanupAccepted(threadId, list, selected) {
    const deleted = new Set();
    for (const item of selected) startedQueueIds.add(item.id);
    for (const { id: queuedSubmissionId } of selected) {
      try {
        const res = await withThreadLoaded(threadId, () => cdpClient.rpc('thread/queue/delete', { threadId, queuedSubmissionId }, { timeoutMs: 6000 }));
        if (res?.deleted !== false) deleted.add(queuedSubmissionId);
      } catch { /* Never retry an accepted send because cleanup failed. */ }
    }
    const items = await syncQueueAndEmit(threadId, { strict: true }).catch(() => {
      const remaining = (queuesByThread.get(threadId) || list).filter((q) => !deleted.has(q.id));
      queuesByThread.set(threadId, remaining);
      emitDelta('codex_queue', { threadId, items: remaining });
      return remaining;
    });
    return { items, cleanupPending: items.some((q) => selected.some((x) => x.id === q.id)) };
  }
  async function queueMergeSend({ threadId, queuedSubmissionIds = [], textOverrides = null } = {}) {
    await requireDesktop();
    const ids = new Set(queuedSubmissionIds);
    if (ids.size < 2) throw fail('invalid_queued_submission_ids');
    if (queueStartLocks.has(threadId)) throw fail('queue_start_in_flight');
    queueStartLocks.add(threadId);
    try {
      const list = await syncQueueAndEmit(threadId, { strict: true }), selected = list.filter((q) => ids.has(q.id));
      if (selected.length !== ids.size || selected.some((q) => startedQueueIds.has(q.id))) throw fail('queued_message_not_found');
      const parts = [];
      const rows = selected.map((item) => {
        const original = queueParts(item), text = editQueueText(original.text, textOverrides?.[item.id]);
        if (!text && !original.parts.length) throw fail('invalid_text_length');
        parts.push(...original.parts);
        return { text, count: original.parts.filter(isQueueImage).length };
      });
      if (parts.filter(isQueueImage).length > 12) throw fail('too_many_media_items');
      const text = groupQueueText(rows);
      if (text.length > 16_384) throw fail('invalid_text_length');
      const input = [{ type: 'text', text }, ...parts], active = activeTurnByThread.get(threadId);
      let result;
      if (active) {
        try {
          const reply = await cdpClient.rpc('turn/steer', { threadId, expectedTurnId: active, input }, { timeoutMs: 8000 });
          result = { mode: 'steered', turnId: reply?.turnId || active };
        } catch (err) {
          // A transport error does not prove rejection. Never replay an ambiguous send.
          if (!/turn.*(?:completed|ended|not active)|no active turn|invalid expected/i.test(String(err?.message || ''))) throw err;
          if (activeTurnByThread.get(threadId) === active) clearActiveTurn(threadId, active);
          if (activeTurnByThread.has(threadId)) throw err;
        }
      }
      if (!result) {
        const turn = await startTurn(threadId, input);
        if (!turn?.id) throw fail('queue_send_unconfirmed');
        result = { mode: 'turn_started', turn };
      }
      interruptedThreadIds.delete(threadId);
      clearQueueAutoTimer(threadId);
      inbox.closeAsyncByThread?.(threadId, 'user_replied');
      inbox.closePlanByThread?.(threadId, 'user_replied');
      const cleanup = await cleanupAccepted(threadId, list, selected);
      if (!activeTurnByThread.has(threadId) && cleanup.items.length) scheduleQueueAutoStart(threadId);
      return { ok: true, ...result, mergedCount: rows.length, text, ...cleanup };
    } finally { queueStartLocks.delete(threadId); }
  }
  return { syncQueueAndEmit, scheduleQueueAutoStart, queueRpc, queueUpdate, queueStart, steerTurn, queueSteer, queueMergeSend };
}
