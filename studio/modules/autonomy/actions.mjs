/**
 * Direct-click & dismiss action dispatcher for on-demand `#agy-autonomy-pill`.
 */
import { getActiveRouteCid } from '../../core/env.mjs';
import { normalizeConcreteReviewerModel, normalizeReviewerModel } from '../opus-gate-pill.mjs';

export function createAutonomyActions({
  resumeController,
  reviewController,
  compactController,
  handoffController,
  missionController,
  onPillVisualChange,
  isDisposed,
  collectSignals,
  getLastViewModel,
  syncPill,
} = {}) {
  const dismissedHandoffByCid = new Map();

  function notifyFailure(msg) {
    if (!msg) return;
    try {
      window?.__agClaudeUxBridge?.showProjectsFloatingNotice?.(msg);
    } catch {}
  }

  function isHandoffDismissed(cid, compactionCount = 0) {
    if (!cid || !dismissedHandoffByCid.has(cid)) return false;
    return Number(compactionCount || 0) <= Number(dismissedHandoffByCid.get(cid) || 0);
  }

  function openSettingsDrawer() {
    if (typeof window?.__agyStudioSettings?.openDrawer === 'function') {
      window.__agyStudioSettings.openDrawer();
      return true;
    }
    const trigger = typeof document !== 'undefined' ? document.getElementById('agy-maga-settings-trigger') : null;
    if (trigger && typeof trigger.click === 'function') {
      trigger.click();
      return true;
    }
    return false;
  }

  function handleDirectPillClick() {
    if (isDisposed?.()) return false;
    const snap = collectSignals?.(getActiveRouteCid()) || null;
    const vm = snap?.vm || getLastViewModel?.();
    if (!vm || vm.visible === false || vm.state === 'idle') return false;
    const cid = snap?.cid || vm.cid || getActiveRouteCid();
    const tr = (zh, en) => (snap?.isZh ? zh : en);

    switch (vm.state) {
      case 'reviewing':
        return Boolean(reviewController?.openActiveReview?.(cid));
      case 'resume':
        return Boolean(resumeController?.triggerResume?.(cid, snap?.resume?.lastIdx));
      case 'boost': {
        const brief = snap?.review?.boostBrief?.brief || '';
        void Promise.resolve(reviewController?.runBoost?.(cid, brief)).then((ok) => {
          if (ok === false) notifyFailure(tr('无法启动 /boost，请确认主输入框可用', 'Failed to launch /boost'));
        });
        return true;
      }
      case 'review': {
        const cfgModel = String(snap?.prefs?.opusGateModel || snap?.review?.configuredModel || '').trim().toLowerCase();
        const prop = snap?.review?.proposal || null;
        const concreteModel =
          normalizeConcreteReviewerModel(vm.reviewerModel) ||
          normalizeConcreteReviewerModel(prop?.reviewerModel || prop?.effectiveModel || prop?.model);
        const modelOverride = !cfgModel || cfgModel === 'split' ? concreteModel || null : normalizeReviewerModel(cfgModel, 'opus');
        void Promise.resolve(reviewController?.runReview?.(prop?.kind || 'review', modelOverride)).then((ok) => {
          if (ok === false) notifyFailure(tr('发起审查失败，请确认当前对话空闲且服务在线', 'Failed to start review'));
        });
        return true;
      }
      case 'compact':
        void Promise.resolve(compactController?.triggerCompact?.(cid, snap?.compact?.request || null)).then((ok) => {
          if (ok === false) notifyFailure(tr('执行压缩失败，请确认输入框为空且对话空闲', 'Failed to run /compact'));
        });
        return true;
      case 'handed_off': {
        const targetCid = vm.targetCid || snap?.handoff?.handoffTarget?.cid || '';
        return targetCid ? Boolean(handoffController?.openHandoffTarget?.(targetCid)) : false;
      }
      case 'handoff':
        if (snap?.handoff?.inFlight) return false;
        void handoffController?.executeHandoff?.({ cid, copyOnly: false });
        return true;
      case 'mission_proposal':
      case 'mission':
        return Boolean(missionController?.openPopover?.(cid));
      default:
        return false;
    }
  }

  function handleDismissClick() {
    if (isDisposed?.()) return false;
    const vm = getLastViewModel?.();
    if (!vm || !vm.canDismiss) return false;
    const cid = vm.cid || getActiveRouteCid();
    if (!cid) return false;
    if (vm.dismissTarget === 'resume') {
      resumeController?.dismissResume?.(cid, vm.dismissPayload ?? null);
    } else if (vm.dismissTarget === 'review') {
      reviewController?.dismissProposal?.(cid, vm.dismissPayload || null);
    } else if (vm.dismissTarget === 'compact') {
      compactController?.dismissCompact?.(cid, vm.dismissPayload || null, { persist: true });
    } else if (vm.dismissTarget === 'mission_proposal') {
      void missionController?.dismissProposal?.(cid, vm.dismissPayload ?? null);
    } else if (vm.dismissTarget === 'handoff') {
      dismissedHandoffByCid.set(cid, Number(vm.dismissPayload || 0));
      handoffController?.dismissHandoff?.(cid);
    } else {
      return false;
    }
    const pillChanged = syncPill?.();
    if (pillChanged) onPillVisualChange?.();
    return true;
  }

  function dispose() {
    dismissedHandoffByCid.clear();
  }

  return {
    handleDirectPillClick,
    handleDismissClick,
    openSettingsDrawer,
    isHandoffDismissed,
    dispose,
  };
}
