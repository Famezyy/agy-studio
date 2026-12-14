/**
 * AGY Studio Remote PWA — Shared Session Engine Primitives (AGY + Codex)
 * Pure-DOM, strict CSSOM, zero import cycles.
 */
import { compressImageFile } from './composer-bar.mjs';
import {
  getCachedInlineImageUrl,
  isInlineImageFile,
  resolveCachedInlineImageUrl,
  uploadNonImageAttachment,
} from './file-transfer.mjs';
import {
  loadConversationDraft,
  renderConnectionNoticeBar,
  renderNewChatModal,
  saveConversationDraft,
} from './mobile-enhancements.mjs';
import { syncDetailConnection } from './timeline-view.mjs';
import {
  attrs,
  btn,
  clearNode,
  div,
  el,
  normalizeMaxAttachments,
  normalizeWsStatus,
  setHidden,
  span,
  syncEngineBadgeEl,
} from './ui-helpers.mjs';

export function syncTopStatusDom({
  refs,
  engine = 'agy',
  cdpReady = false,
  wsStatus,
  wsDetail,
  wsRttMs = 0,
  hostAttached = false,
  hostConnected = false,
  hostText = '',
  hostTitle = '',
  presetTone = 'info',
  presetSafe = true,
  presetText = '',
  presetTitle = '',
  identity = null,
  noticeState = null,
  alertManager = null,
  onRepair = null,
  onReconnect = null,
  onRelogin = null,
  customNotice = null,
}) {
  if (!refs) return;
  if (refs.brandTitle) refs.brandTitle.textContent = 'AGY Studio';
  for (const b of [refs.engineBadge, refs.detailEngineBadge]) syncEngineBadgeEl(b, engine, cdpReady);
  const wsInfo = normalizeWsStatus(wsStatus, wsDetail);
  attrs(refs.brandDot, { 'data-state': wsStatus });
  syncDetailConnection(refs, wsStatus, hostAttached);
  attrs(refs.wsPill, { 'data-tone': wsInfo.tone, 'data-state': wsStatus });
  if (refs.wsPill) {
    refs.wsPill.textContent = wsStatus === 'connected' && wsRttMs > 0 ? `${wsInfo.label} · ${wsRttMs}ms` : wsInfo.label;
  }
  attrs(refs.hostPill, { 'data-tone': hostConnected ? 'ok' : 'warn', 'data-connected': hostConnected ? 'true' : 'false' });
  if (refs.hostPill) {
    refs.hostPill.textContent = hostText;
    refs.hostPill.title = hostTitle;
  }
  attrs(refs.presetPill, { 'data-tone': presetTone, 'data-safe': presetSafe ? 'true' : 'false' });
  if (refs.presetPill) {
    refs.presetPill.textContent = presetText;
    refs.presetPill.title = presetTitle;
  }
  if (refs.devicePill) {
    refs.devicePill.textContent = `${identity?.deviceName || '已配对设备'} (${identity?.role || 'observe'})`;
  }
  if (refs.noticeBar) {
    renderConnectionNoticeBar(refs.noticeBar, {
      state: noticeState,
      alertManager,
      ...(onRepair ? { onRepair } : {}),
      ...(onReconnect ? { onReconnect } : {}),
      ...(onRelogin ? { onRelogin } : {}),
    });
    if (customNotice?.text) {
      clearNode(refs.noticeBar);
      setHidden(refs.noticeBar, false);
      attrs(refs.noticeBar, { 'data-tone': customNotice.tone || 'warn' });
      refs.noticeBar.appendChild(span('', customNotice.text));
    }
  }
}

export function syncInboxBadgesDom(refs, count, inboxOpen = false) {
  if (!refs) return;
  for (const b of [refs.inboxToggleBadge, refs.navApprovalsBadge]) {
    if (!b) continue;
    b.textContent = String(count);
    setHidden(b, count <= 0);
  }
  attrs(refs.inboxToggleBtn, { 'aria-pressed': inboxOpen ? 'true' : 'false' });
}

export function renderInboxOverlayHost(hostEl, { show = false, renderFn = null } = {}) {
  if (!hostEl) return;
  setHidden(hostEl, !show);
  if (show) renderFn?.(hostEl);
  else clearNode(hostEl);
}

export function wrapInboxOverlayPanel(container, renderListFn, { onClose } = {}) {
  if (!container) return;
  clearNode(container);
  const wrap = div('');
  renderListFn(wrap);
  const panel = wrap.firstElementChild;
  if (!panel) return;
  panel.className = 'rc-inbox-modal';
  attrs(panel, { role: 'dialog', 'aria-modal': 'true' });
  panel.addEventListener('click', (ev) => ev?.stopPropagation?.());
  panel.querySelector('.rc-inbox-head-r')?.appendChild(
    btn('rc-icon-btn', '✕', onClose, { 'aria-label': '关闭收件箱', title: '关闭 (Esc)' })
  );
  container.appendChild(el('div', { className: 'rc-inbox-backdrop', onClick: onClose }, panel));
}

export function switchDraftStore({
  prevId = '',
  nextId = '',
  storagePrefix = '',
  target,
  textKey = 'draftText',
  mediaKey = 'draftMedia',
  mediaMap = null,
  maxAttachments = 6,
}) {
  const maxAtt = normalizeMaxAttachments(maxAttachments);
  const keyOf = (id) => `${storagePrefix}${id}`;
  if (prevId !== nextId) {
    if (prevId) {
      saveConversationDraft(keyOf(prevId), target[textKey]);
      const curMedia = Array.isArray(target[mediaKey]) ? target[mediaKey] : [];
      if (curMedia.length > 0) mediaMap?.set?.(prevId, curMedia.slice(0, maxAtt));
      else mediaMap?.delete?.(prevId);
    }
    target[textKey] = nextId ? loadConversationDraft(keyOf(nextId)) : '';
    const restored = nextId ? mediaMap?.get?.(nextId) : null;
    target[mediaKey] = Array.isArray(restored) ? restored.slice(0, maxAtt) : [];
    return true;
  }
  if (nextId && !target[textKey]) {
    const saved = loadConversationDraft(keyOf(nextId));
    if (saved) target[textKey] = saved;
  }
  return false;
}

export function flushEngineDraft(state, workspaceRefs = null) {
  if (!state) return false;
  const inputEl = workspaceRefs?.draftInput || null;
  const liveVal = inputEl && typeof inputEl.value === 'string' ? inputEl.value : null;
  const isCx = state.activeEngine === 'codex';
  const target = isCx ? state.codex : state;
  const id = String(isCx ? state.codex?.selectedThreadId || '' : state.selectedId || '').trim();
  if (!id || !target) return false;
  if (liveVal !== null && target.draftText !== liveVal) target.draftText = liveVal;
  saveConversationDraft(isCx ? `codex:${id}` : id, target.draftText || '');
  return true;
}

export async function attachDraftFiles({
  files,
  canWrite,
  getText,
  getMedia,
  setMedia,
  maxAttachments,
  wsClient,
  cascadeId,
  provider = '',
  isTargetActive,
  onMutated = null,
  formatError,
  setActionError,
  setActionNotice,
  syncComposer,
  mediaMap = null,
  onDraftPresenceChanged = null,
  uploadPrefix = 'up',
  uploadNoticePrefix = '已上传附件',
}) {
  if (!canWrite) return;
  const list = Array.isArray(files) ? files : [];
  const maxAtt = normalizeMaxAttachments(maxAttachments);
  const hasDraft = () => Boolean(String(getText() || '').trim()) || getMedia().length > 0;
  const prevHas = hasDraft();
  const patchStashedMedia = (tempId, transform) => {
    if (mediaMap && cascadeId) {
      const stashed = Array.isArray(mediaMap.get(cascadeId)) ? mediaMap.get(cascadeId) : null;
      if (stashed && stashed.some((m) => m?.id === tempId)) {
        const next = transform(stashed);
        if (next.length) mediaMap.set(cascadeId, next);
        else mediaMap.delete(cascadeId);
        return;
      }
    }
    const live = getMedia();
    if (live.some((m) => m?.id === tempId)) setMedia(transform(live));
  };
  for (const file of list) {
    if (!isTargetActive()) break;
    if (getMedia().length >= maxAtt) {
      setActionError(`单次最多附带 ${maxAtt} 个附件`);
      break;
    }
    if (isInlineImageFile(file)) {
      try {
        const compressed = await compressImageFile(file);
        if (!isTargetActive()) break;
        const curMedia = getMedia();
        if (curMedia.length >= maxAtt) {
          setActionError(`单次最多附带 ${maxAtt} 个附件`);
          break;
        }
        setMedia(curMedia.concat(compressed));
        onMutated?.();
        setActionError('');
      } catch (err) {
        if (!isTargetActive()) break;
        setActionError(formatError(err));
      }
      syncComposer();
      continue;
    }
    const tempId = `${uploadPrefix}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    setMedia(
      getMedia().concat({
        id: tempId,
        kind: 'file',
        name: String(file?.name || '文件'),
        mimeType: String(file?.type || 'application/octet-stream'),
        sizeBytes: Number(file?.size || 0),
        uploading: true,
      })
    );
    setActionError('');
    syncComposer();
    try {
      const up = await uploadNonImageAttachment({
        wsClient,
        cascadeId,
        file,
        ...(provider ? { provider } : {}),
      });
      if (!isTargetActive()) {
        patchStashedMedia(tempId, (arr) => arr.map((m) => (m.id === tempId ? up : m)));
        break;
      }
      setMedia(getMedia().map((m) => (m.id === tempId ? up : m)));
      onMutated?.();
      setActionNotice(`${uploadNoticePrefix} ${up.name}`);
    } catch (err) {
      if (!isTargetActive()) {
        patchStashedMedia(tempId, (arr) => arr.filter((m) => m.id !== tempId));
        break;
      }
      setMedia(getMedia().filter((m) => m.id !== tempId));
      const code = String(err?.message || err?.code || 'upload_failed');
      setActionError(
        !provider && (code === 'file_too_large_25mb' || code === 'invalid_upload_size' || code === 'file_too_large')
          ? '单个文件不能超过 25 MB'
          : formatError(err)
      );
    }
    syncComposer();
  }
  if (!isTargetActive()) {
    onDraftPresenceChanged?.();
    return;
  }
  syncComposer();
  if (prevHas !== hasDraft()) onDraftPresenceChanged?.();
}

export function createCancelArmer({ getArmedId, setArmedId, onChange, timeoutMs = 4000 }) {
  let timer = null;
  const reset = () => {
    setArmedId('');
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const armOrConsume = (id) => {
    if (getArmedId() !== id) {
      reset();
      setArmedId(id);
      timer = setTimeout(() => {
        if (getArmedId() === id) {
          setArmedId('');
          timer = null;
          onChange?.();
        }
      }, timeoutMs);
      onChange?.();
      return false;
    }
    reset();
    return true;
  };
  return { reset, armOrConsume };
}

export function createReadSyncer({ minIntervalMs = 1500, sendFn }) {
  const lastAtById = new Map();
  return {
    clear: () => lastAtById.clear(),
    sync(id, force = false) {
      const nowMs = Date.now();
      if (force || nowMs - (lastAtById.get(id) || 0) >= minIntervalMs) {
        lastAtById.set(id, nowMs);
        sendFn(id);
      }
    },
  };
}

export function createBusyRunner({ setBusy, setError, setNotice, sync, formatError }) {
  return async (key, fn, notice = '') => {
    setBusy(key, true);
    setError('');
    sync();
    try {
      const res = await fn();
      if (notice) setNotice(notice);
      return res;
    } catch (err) {
      setError(formatError(err));
      return null;
    } finally {
      setBusy(key, false);
      sync();
    }
  };
}

export function formatTranscriptMarkdown(title, steps, { assistantLabel = '助手' } = {}) {
  const lines = [`# ${title || '对话记录'}`, ''];
  for (const s of Array.isArray(steps) ? steps : []) {
    if (!s) continue;
    const t = String(s.type || '');
    const txt = String(s.text || '').trim();
    if (!txt) continue;
    if (t === 'USER_INPUT' || t === '14') lines.push('### 用户', '', txt, '');
    else if (t === 'PLANNER_RESPONSE' || t === '15') lines.push(`### ${assistantLabel}`, '', txt, '');
  }
  return lines.join('\n').trim();
}

export function buildMarkdownPreviewOpts({ wsClient, cascadeId = '', provider = '', viewerCtrl = null, onDownloadFile = null } = {}) {
  const base = { cascadeId, ...(provider ? { provider } : {}) };
  return {
    onDownloadFile: onDownloadFile || null,
    onPreviewFile: (href, label) => viewerCtrl?.openFilePreview?.({ ...base, filePath: href, title: label || '' }),
    getCachedImageUrl: (href) => getCachedInlineImageUrl({ ...base, filePath: href }),
    resolveImageUrl: wsClient
      ? (href) => resolveCachedInlineImageUrl({ ...base, wsClient, filePath: href })
      : null,
  };
}

export function renderEngineNewChatModal(
  modalEl,
  {
    state,
    open = false,
    projects = [],
    online = false,
    needTurboConfirm = false,
    turboConfirmed = false,
    onTurboChange = () => {},
    onSubmit,
    onClose,
  }
) {
  if (!modalEl) return;
  renderNewChatModal(modalEl, {
    open: Boolean(open),
    projects,
    selectedProjectId: state.newChatProjectId || '',
    promptText: state.newChatPrompt || '',
    busy: Boolean(state.newChatBusy),
    errorText: state.newChatError || '',
    needTurboConfirm: Boolean(needTurboConfirm),
    turboConfirmed: Boolean(turboConfirmed),
    online: Boolean(online),
    onProjectChange: (pid) => {
      state.newChatProjectId = pid;
    },
    onPromptChange: (txt) => {
      state.newChatPrompt = txt;
      state.newChatError = '';
      const submitBtn = modalEl.querySelector('.rc-new-chat-submit');
      if (submitBtn) {
        submitBtn.disabled =
          !online ||
          state.newChatBusy ||
          !String(txt || '').trim() ||
          Boolean(needTurboConfirm && !turboConfirmed);
      }
    },
    onTurboChange,
    onSubmit,
    onClose,
  });
}
