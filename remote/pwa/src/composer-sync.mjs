/**
 * AGY Studio Remote PWA — Unified Composer Sync Engine (AGY + Codex)
 * Pure-DOM, strict CSSOM, zero import cycles.
 */
import { canActOnConversation } from './convo-actions.mjs';
import { renderCodexComposerExtras } from './codex-composer.mjs';
import {
  autoResizeTextarea,
  renderComposerFooterBar,
  renderMediaPreviewStrip,
  renderStepPlanBar,
} from './composer-bar.mjs';
import { renderSlashCommandBar, syncTurboConfirmBar } from './mobile-enhancements.mjs';
import { renderOpusGateBanner, renderResumeBanner } from './studio-panel.mjs';
import { attrs, normalizeMaxAttachments, setHidden } from './ui-helpers.mjs';

export function syncUnifiedComposer({
  refs,
  state,
  writable = false,
  online = false,
  hasSelection = false,
  selectedId = '',
  isBusy = false,
  sendBusy = false,
  cancelBusy = false,
  cancelArmed = false,
  newChatBusy = false,
  busySendLabel = '排队',
  needTurboConfirm = false,
  turboConfirmed = false,
  turboBusy = false,
  roleBannerText = '',
  roleBannerTone = 'info',
  roleBannerPillText = 'READ-ONLY',
  renderNewChat = null,
  rawStepPlan = null,
  stepPlanToggleMap = null,
  stepPlanDismissedMap = null,
  ensureStepPlanMaps = null,
  skipBanners = false,
  skipMediaStrip = false,
  resumeProps = null,
  opusProps = null,
  draftText = '',
  draftMedia = [],
  onRemoveMedia = null,
  maxAttachments = 6,
  viewerCtrl = null,
  provider = '',
  draftPlaceholder = null,
  slashCommands = [],
  onPickSlash = null,
  queueBarProps = null,
  footerProps = null,
  onToggleModelPopover = null,
  onToggleContextPopover = null,
  onCloseModelPopover = null,
  onCloseContextPopover = null,
  onToggleShowHiddenModels = null,
  onScrollBottom = null,
  syncSelf = null,
  renderCustomActionBanner = null,
}) {
  if (!refs) return;
  const allows = capability => provider === 'codex' || canActOnConversation(state, selectedId || state.selectedId, capability);
  const canSend = allows('canSend');
  writable = writable && canSend;
  const wStr = writable ? 'true' : 'false';
  const showCancel = Boolean(isBusy || cancelBusy || cancelArmed);
  attrs(refs.composerCard, {
    'data-writable': wStr,
    'data-has-selection': hasSelection ? 'true' : 'false',
    'data-streaming': showCancel ? 'true' : 'false',
  });
  attrs(refs.roleBanner, { 'data-writable': wStr });
  if (refs.roleBannerText) refs.roleBannerText.textContent = roleBannerText;
  attrs(refs.roleBannerPill, { 'data-tone': roleBannerTone });
  if (refs.roleBannerPill) refs.roleBannerPill.textContent = roleBannerPillText;
  setHidden(refs.composerRow, !writable);

  syncTurboConfirmBar(refs.turboWriteLabel, refs.turboWriteCheckbox, refs.turboWriteText, {
    writable,
    needTurboConfirm,
    confirmed: turboConfirmed,
    busy: turboBusy,
  });

  if (refs.newChatBtn) {
    setHidden(refs.newChatBtn, !writable);
    refs.newChatBtn.disabled = !online || Boolean(newChatBusy);
  }
  renderNewChat?.();

  const dismissedSig = selectedId && stepPlanDismissedMap ? stepPlanDismissedMap.get(selectedId) : '';
  const stepPlan = rawStepPlan && !(rawStepPlan.allDone && dismissedSig === rawStepPlan.signature) ? rawStepPlan : null;
  const userPlanPref = selectedId && stepPlanToggleMap ? stepPlanToggleMap.get(selectedId) : undefined;
  renderStepPlanBar(refs.stepPlanBar, {
    plan: stepPlan,
    expanded: userPlanPref !== undefined ? Boolean(userPlanPref) : Boolean(stepPlan && !stepPlan.allDone),
    onToggle: (nextOpen) => {
      if (!selectedId) return;
      const maps = ensureStepPlanMaps?.() || { toggle: stepPlanToggleMap };
      maps.toggle?.set(selectedId, Boolean(nextOpen));
      syncSelf?.();
    },
    onDismiss: (planObj) => {
      if (!selectedId || !planObj?.signature) return;
      const maps = ensureStepPlanMaps?.() || { dismissed: stepPlanDismissedMap };
      maps.dismissed?.set(selectedId, planObj.signature);
      syncSelf?.();
    },
  });

  if (!skipBanners) {
    renderResumeBanner(refs.resumeBanner, (canSend && resumeProps) || { resumeState: null });
    renderOpusGateBanner(refs.opusBanner, (canSend && opusProps) || { opusGate: null });
  }

  if (!skipMediaStrip) {
    renderMediaPreviewStrip(refs.mediaStrip, draftMedia, {
      disabled: sendBusy,
      onPreview: (item) => {
        if (!item || item.uploading || !viewerCtrl?.openFilePreview) return;
        const base = { cascadeId: selectedId || '', ...(provider ? { provider } : {}) };
        if (item.kind === 'file') {
          if (item.hostPath) viewerCtrl.openFilePreview({ ...base, filePath: item.hostPath, title: item.name || '文件' });
          return;
        }
        if (item.previewUrl) {
          viewerCtrl.openFilePreview({
            ...base,
            filePath: item.previewUrl,
            url: item.previewUrl,
            title: item.name || '图片',
            bytes: Number(item.sizeBytes || 0),
          });
        }
      },
      onRemove: onRemoveMedia,
    });
  }

  if (refs.draftInput) {
    if (refs.draftInput.value !== draftText) refs.draftInput.value = draftText;
    autoResizeTextarea(refs.draftInput);
    refs.draftInput.disabled = !writable || !online || !hasSelection || sendBusy;
    if (draftPlaceholder !== null) refs.draftInput.placeholder = draftPlaceholder;
  }

  renderSlashCommandBar(refs.slashBar, {
    draftText,
    slashCommands,
    writable,
    online: Boolean(online && hasSelection && !sendBusy),
    onPick: onPickSlash,
  });

  if (queueBarProps) renderCodexComposerExtras({
    queueBarEl: refs.codexQueueBar, ...queueBarProps, ...(!canSend ? { canWrite: false } : {}),
  });

  if (refs.sendBtn) {
    refs.sendBtn.textContent = sendBusy ? '发送中…' : isBusy ? busySendLabel : '发送';
    const hasDraftPayload = Boolean(String(draftText || '').trim()) || draftMedia.length > 0;
    refs.sendBtn.disabled =
      !writable ||
      !online ||
      !hasSelection ||
      sendBusy ||
      !hasDraftPayload ||
      Boolean(needTurboConfirm && !turboConfirmed);
  }
  if (refs.cancelBtn) {
    refs.cancelBtn.textContent = cancelBusy ? '停止中…' : cancelArmed ? '确认停止？' : '停止';
    refs.cancelBtn.disabled = !writable || !allows('canCancel') || !online || !hasSelection || cancelBusy;
  }

  renderComposerFooterBar(refs, {
    modelPopoverOpen: state.modelPopoverOpen,
    contextPopoverOpen: state.contextPopoverOpen,
    footerVis: state.composerFooterVis,
    canWrite: writable,
    online,
    hasSelection,
    sendBusy,
    mediaCount: draftMedia.length,
    maxMediaCount: normalizeMaxAttachments(maxAttachments),
    onToggleModelPopover:
      onToggleModelPopover ||
      (() => {
        state.modelPopoverOpen = !state.modelPopoverOpen;
        if (state.modelPopoverOpen) state.contextPopoverOpen = false;
        if (!state.modelPopoverOpen) state.showHiddenModels = false;
        syncSelf?.();
      }),
    onToggleContextPopover:
      onToggleContextPopover ||
      (() => {
        state.contextPopoverOpen = !state.contextPopoverOpen;
        if (state.contextPopoverOpen) {
          state.modelPopoverOpen = false;
          state.showHiddenModels = false;
        }
        syncSelf?.();
      }),
    onCloseModelPopover:
      onCloseModelPopover ||
      (() => {
        state.modelPopoverOpen = false;
        state.showHiddenModels = false;
        syncSelf?.();
      }),
    onCloseContextPopover:
      onCloseContextPopover ||
      (() => {
        state.contextPopoverOpen = false;
        syncSelf?.();
      }),
    ...(onToggleShowHiddenModels ? { onToggleShowHiddenModels } : {}),
    onPickCamera: () => refs.mediaCameraInput?.click(),
    onPickImages: () => refs.mediaImageInput?.click(),
    onPickFiles: () => refs.mediaFileInput?.click(),
    ...(onScrollBottom ? { onScrollBottom } : {}),
    ...(footerProps || {}),
    ...(!writable ? { canWrite: false } : {}),
    ...(!allows('canCompact') ? { compactSupported: false, onCompact: null } : {}),
  });

  if (refs.actionBanner) {
    if (renderCustomActionBanner?.(refs.actionBanner)) return;
    const msg = state.actionError || state.actionNotice || '';
    setHidden(refs.actionBanner, !msg);
    if (msg) {
      attrs(refs.actionBanner, { 'data-tone': state.actionError ? 'danger' : 'ok' });
      refs.actionBanner.textContent = msg;
    } else {
      refs.actionBanner.textContent = '';
    }
  }
}
