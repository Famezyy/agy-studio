/**
 * AGY Studio Remote PWA — Conversation Write & Model Action Handlers
 * Pure logic controller; avoids any HTML injection or DOM globals beyond callbacks.
 */
import { allowsConversationAction } from '../../shared/protocol.mjs';
import { composeTextWithUploadedFiles, rememberQueueImages } from './file-transfer.mjs';
import { formatWriteError, resolveAgyBusySendMode, saveConversationDraft } from './mobile-enhancements.mjs';
import { attachDraftFiles, createCancelArmer, formatTranscriptMarkdown } from './session-engine.mjs';
import { renderConvoActionSheet } from './studio-panel.mjs';
import { copyPlainText, isConversationTurnActive, requiresTurboAck } from './ui-helpers.mjs';

const TURBO_ACK_ERR = '请先勾选 TURBO / 未知权限高危确认框';
const DISCONNECT_OR_RO_ERR = '连接已断开或没有写入权限';

export function canActOnConversation(state, cid, capability, entry = null) {
  return allowsConversationAction(capability, { cid }, entry,
    state.conversations?.find?.(c => c?.id === cid), state.snapshots?.get?.(cid));
}

export function createConvoActionHandlers({
  state, getWsClient, canSteer, createIdempotencyKey, setActionNotice, syncComposerControls,
  renderDetailTimeline, fetchAndRenderSnapshot, refreshAllData, renderSidebar = null,
  onArchivedSelected = null, getActiveEngine = null, getCodexCtrl = null,
}) {
  const canWrite = (cid, capability = 'canSend', entry) => canSteer() && canActOnConversation(state, cid, capability, entry);
  const codexTarget = () => (getActiveEngine?.() === 'codex' ? getCodexCtrl?.() || null : null);
  const cancelArmer = createCancelArmer({
    getArmedId: () => state.cancelConfirmArmedCid,
    setArmedId: (v) => { state.cancelConfirmArmedCid = v; },
    onChange: syncComposerControls,
  });
  const resetCancelConfirm = () => cancelArmer.reset();
  const ensureQueueMap = () => (state.queuedMessagesByCid instanceof Map ? state.queuedMessagesByCid : (state.queuedMessagesByCid = new Map()));

  function checkTurboConfirmed({ throwOnFail = false } = {}) {
    const need = requiresTurboAck(state.globalPreset);
    const confirmed = Boolean(need && state.turboWriteConfirmed);
    if (need && !confirmed) {
      if (throwOnFail) throw new Error(TURBO_ACK_ERR);
      state.actionError = TURBO_ACK_ERR;
      state.actionNotice = '';
      syncComposerControls();
      return null;
    }
    return confirmed;
  }

  async function attachImageFiles(files) {
    const codex = codexTarget();
    if (codex) return codex.attachFiles(files);
    const targetCid = state.selectedId || '';
    return attachDraftFiles({
      files,
      canWrite: canWrite(targetCid),
      getText: () => state.draftText,
      getMedia: () => state.draftMedia,
      setMedia: (next) => { state.draftMedia = next; },
      maxAttachments: state.maxAttachments,
      wsClient: getWsClient(),
      cascadeId: targetCid,
      isTargetActive: () => getActiveEngine?.() !== 'codex' && state.selectedId === targetCid,
      onMutated: () => { state.draftIdempotencyKey = createIdempotencyKey(); },
      formatError: formatWriteError,
      setActionError: (m) => { state.actionError = m; },
      setActionNotice,
      syncComposer: syncComposerControls,
      mediaMap: state.draftMediaByCid,
      onDraftPresenceChanged: () => renderSidebar?.(),
    });
  }

  async function handleSelectModelOption(opt) {
    const codex = codexTarget();
    if (codex) return codex.selectModelOption(opt);
    const ws = getWsClient();
    if (!ws || !canWrite(state.selectedId) || state.modelSelectBusy || !opt) return;
    state.modelSelectBusy = true;
    state.modelPopoverOpen = false;
    state.actionError = state.actionNotice = '';
    syncComposerControls();
    try {
      const res = await ws.selectModel({ cascadeId: state.selectedId || '', model: opt.model, plannerModel: opt.plannerModel ?? null, customLabel: opt.customLabel || '' });
      if (res?.catalog) state.modelCatalog = res.catalog;
      else if (res?.selected && state.modelCatalog) state.modelCatalog = { ...state.modelCatalog, selected: res.selected };
      state.actionNotice = '';
      setActionNotice(res?.selected?.label ? `已切换为 ${res.selected.label}` : '模型已切换');
    } catch (err) {
      state.actionError = formatWriteError(err);
    } finally {
      state.modelSelectBusy = false;
      syncComposerControls();
    }
  }

  async function handleSendDraft() {
    const codex = codexTarget();
    if (codex) return codex.sendDraft();
    const ws = getWsClient();
    if (!ws || !state.selectedId || !canWrite(state.selectedId) || state.sendBusy) return;
    if (!state.draftText.trim() && state.draftMedia.length === 0) return;
    const confirmed = checkTurboConfirmed();
    if (confirmed === null) return;
    if (state.draftMedia.some((m) => m?.uploading)) {
      state.actionError = '附件仍在上传中，请稍候再发送';
      return syncComposerControls();
    }
    const targetCid = state.selectedId, textSnap = state.draftText, mediaSnap = state.draftMedia.slice();
    const inlineImages = mediaSnap.filter((m) => m && m.kind !== 'file' && m.dataBase64);
    const uploadedFiles = mediaSnap.filter((m) => m && m.kind === 'file' && m.hostPath);
    const finalText = composeTextWithUploadedFiles(textSnap, uploadedFiles);
    const keySnap = state.draftIdempotencyKey;
    const activeConvo = state.conversations?.find?.((c) => c?.id === targetCid) || null;
    const isBusy = isConversationTurnActive(activeConvo, state.snapshots?.get?.(targetCid) || null, state.streams?.get?.(targetCid) || null);
    const sendMode = resolveAgyBusySendMode(state, targetCid).mode;
    state.sendBusy = true;
    state.actionError = state.actionNotice = '';
    syncComposerControls();
    try {
      const sendRes = await ws.sendMessage(targetCid, finalText, { idempotencyKey: keySnap, turboWriteConfirmed: confirmed, media: inlineImages, sendMode });
      if (sendRes?.queuedMessage?.id) rememberQueueImages(targetCid, sendRes.queuedMessage.id, inlineImages);
      if (state.selectedId === targetCid) {
        if (state.draftText === textSnap) { state.draftText = ''; saveConversationDraft(targetCid, ''); }
        else saveConversationDraft(targetCid, state.draftText);
        if (state.draftMedia.length === mediaSnap.length) { state.draftMedia = []; state.draftMediaByCid?.delete?.(targetCid); }
        state.draftIdempotencyKey = createIdempotencyKey();
        state.resumeState = null;
        if (Array.isArray(sendRes?.queuedMessages)) ensureQueueMap().set(targetCid, sendRes.queuedMessages);
        const queued = sendRes?.queued === true || Number(sendRes?.deliveryStrategy) === 2;
        setActionNotice(queued ? '已加入待发队列' : isBusy && sendMode === 'steer' ? (mediaSnap.length > 0 ? '指令与图片已立即发送' : '已立即发送至桌面端') : (mediaSnap.length > 0 ? '指令与图片已发送至桌面端' : '指令已发送至桌面端'));
      } else {
        saveConversationDraft(targetCid, '');
        state.draftMediaByCid?.delete?.(targetCid);
      }
      const sentSnap = state.snapshots?.get?.(targetCid);
      if (sentSnap) sentSnap.resumeState = null;
      renderSidebar?.();
      fetchAndRenderSnapshot(targetCid);
    } catch (err) {
      if (err?.code === 'idempotency_key_conflict' || err?.code === 'outcome_unknown') {
        state.draftIdempotencyKey = createIdempotencyKey();
        if (err?.code === 'outcome_unknown') fetchAndRenderSnapshot(targetCid);
      }
      if (err?.code === 'turbo_write_confirmation_required') {
        state.turboWriteConfirmed = false;
        state.turboConfirmedCids?.delete?.(targetCid);
      }
      if (state.selectedId === targetCid) state.actionError = formatWriteError(err);
    } finally {
      state.sendBusy = false;
      syncComposerControls();
    }
  }

  async function handleApproveStep(w, decision, extra = null) {
    const ws = getWsClient();
    if (!ws || !state.selectedId || !canWrite(state.selectedId, 'canApprove', w)) return;
    if (!(state.approvingByCid instanceof Map)) state.approvingByCid = new Map();
    const targetCid = state.selectedId;
    if (state.approvingByCid.has(targetCid)) return;
    const waitingHash = String(w?.waitingStepHash || '');
    const mapKey = `${targetCid}:${w?.stepIndex ?? ''}:${waitingHash}:${decision}:${extra?.answers ? JSON.stringify(extra.answers) : ''}`;
    let approveKey = state.pendingApproveKeys.get(mapKey);
    if (!approveKey) { approveKey = createIdempotencyKey(); state.pendingApproveKeys.set(mapKey, approveKey); }
    state.approvingByCid.set(targetCid, waitingHash);
    state.approvingHash = waitingHash;
    state.actionError = state.actionNotice = '';
    renderDetailTimeline();
    syncComposerControls();
    try {
      await ws.approveWaitingStep(targetCid, { stepIndex: w.stepIndex, waitingStepHash: waitingHash, decision, answers: extra?.answers || null, idempotencyKey: approveKey });
      state.pendingApproveKeys.delete(mapKey);
      if (state.selectedId === targetCid) {
        const notices = { allow_once: '已允许本次执行 (Allow Once)', answer_question: '已提交你的选择', cancel_question: '已取消提问' };
        setActionNotice(notices[decision] || '已拒绝该操作 (Deny)');
      }
      refreshAllData();
    } catch (err) {
      if (['waiting_step_mismatch', 'idempotency_key_conflict', 'outcome_unknown'].includes(err?.code)) {
        state.pendingApproveKeys.delete(mapKey);
        if (err.code !== 'idempotency_key_conflict') refreshAllData();
      }
      if (state.selectedId === targetCid) state.actionError = formatWriteError(err);
    } finally {
      state.approvingByCid.delete(targetCid);
      state.approvingHash = state.selectedId === targetCid ? '' : (state.approvingByCid.get(state.selectedId) || '');
      renderDetailTimeline();
      syncComposerControls();
    }
  }

  async function runSimpleCidOp(busyKey, targetCid, fn, notice, { onError } = {}) {
    state[busyKey] = true;
    state.actionError = state.actionNotice = '';
    syncComposerControls();
    try {
      await fn();
      if (state.selectedId === targetCid) setActionNotice(notice);
      refreshAllData();
    } catch (err) {
      if (err?.code === 'outcome_unknown') refreshAllData();
      onError?.(err);
      if (state.selectedId === targetCid) state.actionError = formatWriteError(err);
    } finally {
      state[busyKey] = false;
      syncComposerControls();
    }
  }

  async function handleCancelConvo() {
    const codex = codexTarget();
    if (codex) return codex.interruptTurn();
    const ws = getWsClient(), targetCid = state.selectedId;
    if (!ws || !targetCid || !canWrite(targetCid, 'canCancel') || state.cancelBusy) return;
    if (!cancelArmer.armOrConsume(targetCid)) return;
    return runSimpleCidOp('cancelBusy', targetCid, () => ws.cancelConversation(targetCid, { killBackgroundTasks: false }), '已发送停止指令');
  }

  async function handleResumeConvo(rs) {
    const ws = getWsClient(), targetCid = state.selectedId, expectedLastIdx = rs?.lastIdx;
    if (!ws || !targetCid || !canWrite(targetCid, 'canSend', rs) || state.resumeBusy || !Number.isInteger(expectedLastIdx) || expectedLastIdx < 0) return;
    const confirmed = checkTurboConfirmed();
    if (confirmed === null) return;
    const mapKey = `${targetCid}:${expectedLastIdx}`;
    let idempotencyKey = state.pendingResumeKeys.get(mapKey);
    if (!idempotencyKey) { idempotencyKey = createIdempotencyKey(); state.pendingResumeKeys.set(mapKey, idempotencyKey); }
    return runSimpleCidOp('resumeBusy', targetCid, async () => {
      await ws.resumeConversation(targetCid, { expectedLastIdx, turboWriteConfirmed: confirmed, idempotencyKey });
      state.pendingResumeKeys.delete(mapKey);
      const snap = state.snapshots?.get?.(targetCid);
      if (snap) snap.resumeState = null;
      if (state.selectedId === targetCid) state.resumeState = null;
    }, '已静默触发继续任务 (Resume)', {
      onError: (err) => {
        if (['resume_state_changed', 'idempotency_key_conflict', 'outcome_unknown'].includes(err?.code)) {
          state.pendingResumeKeys.delete(mapKey);
          if (err.code !== 'idempotency_key_conflict') {
            if (err.code === 'resume_state_changed') refreshAllData();
            ws.fetchResumeState(targetCid).then((fresh) => { if (state.selectedId === targetCid) { state.resumeState = fresh; syncComposerControls(); } }).catch(() => {});
          }
        }
      },
    });
  }

  async function handleCompactConvo() {
    const codex = codexTarget();
    if (codex) return codex.compactThread();
    const ws = getWsClient(), targetCid = state.selectedId;
    if (!ws || !targetCid || !canWrite(targetCid, 'canCompact') || state.compactBusy) return;
    state.contextPopoverOpen = false;
    return runSimpleCidOp('compactBusy', targetCid, () => ws.compactConversation(targetCid), '已触发上下文压缩 (/compact)');
  }

  async function handleCopyConvoId(convo) {
    if (!convo?.id) return false;
    const isCx = getActiveEngine?.() === 'codex';
    const ok = await copyPlainText(isCx ? `codex://threads/${convo.id}` : convo.id);
    setActionNotice(ok ? (isCx ? '已复制深度链接' : '已复制对话 ID') : '复制失败，请检查剪贴板权限');
    syncComposerControls();
    return ok;
  }

  async function handleCopyConvoTranscript(convo) {
    const codex = codexTarget();
    if (codex) return codex.copyTranscript(convo);
    if (!convo?.id || !canActOnConversation(state, convo.id, 'canWatch', convo)) return false;
    const ws = getWsClient();
    let snap = state.snapshots?.get?.(convo.id) || null;
    if ((!snap || !Array.isArray(snap.steps) || snap.steps.length === 0) && ws) {
      try { snap = await ws.fetchSnapshot(convo.id); if (snap) state.snapshots?.set?.(convo.id, snap); } catch {}
    }
    const md = formatTranscriptMarkdown(convo.title || convo.summary || convo.id, snap?.steps);
    if (!md) { setActionNotice('该会话暂无可复制的文本内容'); return false; }
    const ok = await copyPlainText(md);
    setActionNotice(ok ? '已复制对话内容 (Markdown)' : '复制失败，请检查剪贴板权限');
    return ok;
  }

  async function handleAnnotateConvo(targetCid, patch) {
    const codex = codexTarget();
    if (codex) return codex.annotateThread(targetCid, patch);
    const ws = getWsClient();
    if (!ws || !targetCid || !canWrite(targetCid, 'canAnnotate') || !patch || typeof patch !== 'object') return false;
    state.actionError = '';
    try {
      await ws.annotateConversation(targetCid, patch, { idempotencyKey: createIdempotencyKey() });
      if (Array.isArray(state.conversations)) {
        if (patch.archived === true) {
          saveConversationDraft(targetCid, '');
          state.draftMediaByCid?.delete?.(targetCid);
          if (state.selectedId === targetCid) { state.draftText = ''; state.draftMedia = []; }
          state.conversations = state.conversations.filter((c) => c && c.id !== targetCid);
        } else {
          state.conversations = state.conversations.map((c) => (!c || c.id !== targetCid ? c : {
            ...c,
            ...(typeof patch.pinned === 'boolean' ? { pinned: patch.pinned } : {}),
            ...(typeof patch.title === 'string' ? { title: patch.title } : {}),
          }));
        }
      }
      if (patch.archived === true && state.selectedId === targetCid) onArchivedSelected?.(targetCid);
      setActionNotice(typeof patch.pinned === 'boolean' ? (patch.pinned ? '已置顶对话' : '已取消置顶') : typeof patch.title === 'string' ? '已重命名对话' : patch.archived === true ? '已归档对话' : '');
      renderSidebar?.();
      renderDetailTimeline?.();
      syncComposerControls?.();
      refreshAllData?.();
      return true;
    } catch (err) {
      state.actionError = formatWriteError(err);
      syncComposerControls?.();
      return false;
    }
  }

  async function runQueueMutation({ cascadeId, needTurbo = false, requireId = true, silentGuard = false, item, ids, exec, fallbackList, noticeFn, refreshSnap = false }) {
    const ws = getWsClient();
    const cid = String(cascadeId || state.selectedId || '').trim();
    const messageId = requireId ? String(item?.id || '').trim() : '';
    if (!ws || !cid || !canWrite(cid) || (requireId && !messageId) || (ids && !ids.length)) {
      if (silentGuard) return;
      throw new Error(DISCONNECT_OR_RO_ERR);
    }
    const confirmed = needTurbo ? checkTurboConfirmed({ throwOnFail: true }) : false;
    const res = await exec(ws, cid, messageId, confirmed);
    const qMap = ensureQueueMap();
    if (Array.isArray(res?.queuedMessages)) qMap.set(cid, res.queuedMessages);
    else if (typeof fallbackList === 'function') {
      const next = fallbackList(qMap.get(cid) || [], res);
      if (next) qMap.set(cid, next);
    }
    setActionNotice(typeof noticeFn === 'function' ? noticeFn(res) : noticeFn);
    syncComposerControls();
    if (refreshSnap || res?.refreshQueue) fetchAndRenderSnapshot(cid);
    return res;
  }

  const handleUpdateQueuedMessage = (cascadeId, item, nextText, edit) =>
    runQueueMutation({
      cascadeId, item, needTurbo: true,
      exec: (ws, cid, mid, turboWriteConfirmed) => ws.updateQueuedMessage(cid, mid, nextText, { ...edit, turboWriteConfirmed }),
      fallbackList: (cur) => cur.map((q) => (q?.id === item.id ? { ...q, text: nextText } : q)),
      noticeFn: (r) => (r?.cleanupPending ? '已更新，但旧消息未移除，请检查队列' : r?.orderChanged ? '已更新，请核对队列顺序' : '队列消息已更新'),
    });

  const handleDeleteQueuedMessage = (cascadeId, item) =>
    runQueueMutation({
      cascadeId, item,
      exec: (ws, cid, mid) => ws.deleteQueuedMessage(cid, mid),
      fallbackList: (cur) => cur.filter((q) => q && q.id !== item.id),
      noticeFn: '已移除队列消息',
    }).then(() => {});

  const handleReorderQueuedMessages = (cascadeId, messageIds, orderedList = null) => {
    const ids = Array.isArray(messageIds) ? messageIds.map((x) => String(x || '').trim()).filter(Boolean) : [];
    return runQueueMutation({
      cascadeId, requireId: false, silentGuard: true, ids,
      exec: (ws, cid) => ws.reorderQueuedMessages(cid, ids),
      fallbackList: () => (Array.isArray(orderedList) ? orderedList : null),
      noticeFn: '队列顺序已更新',
    }).then(() => {});
  };

  const handleSendQueuedMessageNow = (cascadeId, item, editedText) =>
    runQueueMutation({
      cascadeId, item, needTurbo: true, refreshSnap: true,
      exec: (ws, cid, mid, turboWriteConfirmed) => ws.sendQueuedMessageNow(cid, mid, { text: editedText, turboWriteConfirmed }),
      fallbackList: (cur, r) => (r?.cleanupPending ? null : cur.filter((q) => q && q.id !== item.id)),
      noticeFn: (r) => (r?.cleanupPending ? '已发送，请检查队列并移除残留消息' : '已立即发送队列消息'),
    });

  const handleMergeSendQueuedMessages = (cascadeId, pickedItems, _mergedText = '', textOverrides = null) => {
    const ids = Array.isArray(pickedItems) ? pickedItems.map((it) => String(it?.id || '').trim()).filter(Boolean) : [];
    const idSet = new Set(ids);
    return runQueueMutation({
      cascadeId, requireId: false, ids, needTurbo: true, refreshSnap: true,
      exec: (ws, cid, _m, turboWriteConfirmed) => ws.mergeSendQueuedMessages(cid, ids, { textOverrides, turboWriteConfirmed }),
      fallbackList: (cur, r) => (r?.cleanupPending ? null : cur.filter((q) => q && !idSet.has(q.id))),
      noticeFn: (r) => (r?.cleanupPending ? '已发送，请检查队列并移除残留消息' : `已合并发送 ${ids.length} 条队列消息`),
    });
  };

  async function handleProceedArtifact(cascadeId, artifact) {
    const ws = getWsClient(), targetCid = String(cascadeId || state.selectedId || '').trim(), uri = String(artifact?.uri || '').trim();
    if (!ws || !targetCid || !uri || !canWrite(targetCid) || state.proceedingArtifactUri) return;
    const confirmed = checkTurboConfirmed();
    if (confirmed === null) return;
    state.proceedingArtifactUri = uri;
    state.actionError = state.actionNotice = '';
    renderDetailTimeline();
    try {
      await ws.sendMessage(targetCid, '', { idempotencyKey: createIdempotencyKey('proc'), turboWriteConfirmed: confirmed, approvedArtifactUri: uri });
      const snap = state.snapshots?.get?.(targetCid);
      if (snap && Array.isArray(snap.pendingArtifacts)) {
        state.snapshots.set(targetCid, { ...snap, pendingArtifacts: snap.pendingArtifacts.filter((a) => a && a.uri !== uri) });
      }
      setActionNotice(`已确认执行「${artifact?.title || artifact?.fileName || '文档'}」`);
      fetchAndRenderSnapshot(targetCid);
    } catch (err) {
      state.actionError = formatWriteError(err);
    } finally {
      state.proceedingArtifactUri = '';
      renderDetailTimeline();
      syncComposerControls();
    }
  }

  return {
    resetCancelConfirm, attachImageFiles, handleSelectModelOption, handleSendDraft, handleProceedArtifact,
    handleUpdateQueuedMessage, handleDeleteQueuedMessage, handleReorderQueuedMessages,
    handleSendQueuedMessageNow, handleMergeSendQueuedMessages, handleApproveStep,
    handleCancelConvo, handleResumeConvo, handleCompactConvo, handleAnnotateConvo,
    handleCopyConvoId, handleCopyConvoTranscript,
  };
}

export function createConvoActionSheetController({
  state, getRefs, canSteer, handleAnnotateConvo, handleCopyConvoId, handleCopyConvoTranscript,
  onEnterModal = null, onLeaveModal = null, getActiveEngine = null, getCodexThreads = null,
  getCodexProjects = null, isCodexOnline = null, handleForkConvo = null, handleDeleteConvo = null,
  handleCopyCwd = null, isConvoUnread = null, handleToggleUnread = null, handleMoveProject = null,
}) {
  const sheet = { open: false, cid: '', renameMode: false, renameValue: '', moveProjectMode: false, confirmArchive: false, confirmDelete: false, busy: false };
  const resetModes = () => Object.assign(sheet, { renameMode: false, renameValue: '', moveProjectMode: false, confirmArchive: false, confirmDelete: false, busy: false });
  const getConvo = () => {
    if (!sheet.cid) return null;
    const list = getActiveEngine?.() === 'codex'
      ? (typeof getCodexThreads === 'function' ? getCodexThreads() : state.codex?.threads) || []
      : Array.isArray(state.conversations) ? state.conversations : [];
    return list.find((c) => c?.id === sheet.cid) || null;
  };
  function close({ fromHistory = false } = {}) {
    if (!sheet.open) return;
    sheet.open = false; sheet.cid = ''; resetModes(); render();
    if (!fromHistory) onLeaveModal?.();
  }
  function open(convoOrCid) {
    const cid = typeof convoOrCid === 'string' ? convoOrCid : convoOrCid?.id || '';
    if (!cid || (getActiveEngine?.() !== 'codex' && !canActOnConversation(state, cid, 'canJump', convoOrCid))) return;
    sheet.open = true; sheet.cid = cid; resetModes(); onEnterModal?.(); render();
  }
  async function runSheetAction(fn) {
    if (sheet.busy || !sheet.cid || typeof fn !== 'function') return;
    sheet.busy = true; render();
    try { if (await fn(sheet.cid)) close(); }
    finally { sheet.busy = false; if (sheet.open) render(); }
  }
  const runMutate = (patch) => runSheetAction((cid) => handleAnnotateConvo(cid, patch));
  function render() {
    const refs = getRefs();
    if (!refs?.convoActionModal) return;
    const convo = getConvo();
    if (sheet.open && !convo) { sheet.open = false; sheet.cid = ''; resetModes(); }
    const engine = getActiveEngine?.() === 'codex' ? 'codex' : 'agy', isCx = engine === 'codex';
    const copyAndClose = (fn) => () => { const cur = getConvo(); close(); if (cur) fn?.(cur); };
    const armOrRun = (k, other, fn) => () => { if (!sheet[k]) { sheet[k] = true; sheet[other] = false; render(); return; } fn(); };
    renderConvoActionSheet(refs.convoActionModal, {
      open: sheet.open, convo, engine,
      projects: isCx ? (typeof getCodexProjects === 'function' ? getCodexProjects() : state.codex?.projects) || [] : [],
      canWrite: canSteer() && (isCx || canActOnConversation(state, sheet.cid, 'canAnnotate', convo)),
      online: isCx ? Boolean(typeof isCodexOnline === 'function' ? isCodexOnline() : state.wsStatus === 'connected') : Boolean(state.hostAttached && state.wsStatus === 'connected'),
      busy: sheet.busy, confirmArchive: sheet.confirmArchive, confirmDelete: sheet.confirmDelete,
      isUnread: isCx && convo ? Boolean(typeof isConvoUnread === 'function' ? isConvoUnread(convo) : convo.unread) : false,
      renameMode: sheet.renameMode, renameValue: sheet.renameValue, moveProjectMode: isCx && sheet.moveProjectMode,
      onTogglePin: () => { const cur = getConvo(); if (cur) runMutate({ pinned: !cur.pinned }); },
      onToggleUnread: (next) => { const cur = getConvo(); if (!cur) return; const t = typeof next === 'boolean' ? next : !cur.unread; return typeof handleToggleUnread === 'function' ? runSheetAction((cid) => handleToggleUnread(cid, t)) : runMutate({ unread: t }); },
      onStartRename: () => { const cur = getConvo(); if (!cur) return; resetModes(); sheet.renameMode = true; sheet.renameValue = cur.title || cur.summary || ''; render(); },
      onRenameInput: (val) => { sheet.renameValue = val; const b = refs.convoActionModal.querySelector('.rc-rename-save'); if (b) b.disabled = sheet.busy || !String(val || '').trim(); },
      onCommitRename: (ov) => { const clean = String(typeof ov === 'string' ? ov : sheet.renameValue || '').replace(/[\r\n]+/g, ' ').trim(); if (!clean) return; sheet.renameValue = clean; runMutate({ title: clean }); },
      onCancelRename: () => { sheet.renameMode = false; render(); },
      onStartMoveProject: () => { if (!getConvo()) return; resetModes(); sheet.moveProjectMode = true; render(); },
      onCommitMoveProject: (pid) => { const clean = String(pid || '').trim(); return typeof handleMoveProject === 'function' ? runSheetAction((cid) => handleMoveProject(cid, clean)) : runMutate({ projectId: clean }); },
      onCancelMoveProject: () => { sheet.moveProjectMode = false; render(); },
      onFork: () => (typeof handleForkConvo === 'function' ? runSheetAction((cid) => handleForkConvo(cid)) : undefined),
      onCopyId: copyAndClose(handleCopyConvoId),
      onCopyCwd: copyAndClose(handleCopyCwd),
      onCopyTranscript: copyAndClose(handleCopyConvoTranscript),
      onArchive: armOrRun('confirmArchive', 'confirmDelete', () => runMutate({ archived: true })),
      onDelete: armOrRun('confirmDelete', 'confirmArchive', () => (typeof handleDeleteConvo === 'function' ? runSheetAction((cid) => handleDeleteConvo(cid)) : undefined)),
      onClose: () => close(),
    });
  }
  return { isOpen: () => sheet.open, open, close, render };
}
