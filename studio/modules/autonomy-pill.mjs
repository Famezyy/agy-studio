/**
 * On-Demand Row-1 Autonomy Status Capsule (`#agy-autonomy-pill`):
 * - Single-observer MagaKernel citizen (zero standalone MutationObserver, zero idle footprint).
 * - Consolidates Reviewing, Resume, Boost, Review, Compact, and Continue-in-New-Chat into ONE
 *   direct-action Row-1 `<div>` capsule (`OWN_ROW1_PILL_IDS`) that hides completely when idle.
 */
import { getMainComposerBox, makeOwnEl } from '../core/composer-dom.mjs';
import { markOwn, setAttr, setLeafText } from '../core/dom.mjs';
import { getActiveRouteCid, isComposerRunning, isConversationBusy, isHandoffBusy, isZhUi, L } from '../core/env.mjs';
import { renderAutonomyIconInto } from '../shared/autonomy-icons.mjs';
import { resolveAutonomyProfileState } from '../shared/prefs-schema.mjs';
import { createAutonomyActions } from './autonomy/actions.mjs';
import { createAutonomyFxController } from './autonomy/fx.mjs';
import { MISSION_POPOVER_ID, createMissionController } from './autonomy/mission-popover.mjs';
import {
  AUTONOMY_PILL_ID,
  LEGACY_ROW1_NODE_IDS,
  cleanupLegacyRow1Pills,
  getProfileDisplayLabel,
  resolveAutonomyPillViewModel,
} from './autonomy/viewmodel.mjs';

export {
  AUTONOMY_PILL_ID,
  LEGACY_ROW1_NODE_IDS,
  MISSION_POPOVER_ID,
  cleanupLegacyRow1Pills,
  createMissionController,
  getProfileDisplayLabel,
  resolveAutonomyPillViewModel,
};

export function createAutonomyPillRuntime({
  studioPrefs,
  motionThemes,
  resumeController,
  reviewController,
  compactController,
  handoffController,
  missionController: externalMissionController,
  onPillVisualChange,
} = {}) {
  const PILL_ID = AUTONOMY_PILL_ID;

  let disposed = false;
  let prevCid = '';
  let lastViewModel = null;

  const ownsMissionController = !externalMissionController;
  const missionController =
    externalMissionController ||
    createMissionController({
      studioPrefs,
      onChange: () => {
        if (disposed) return;
        const pillChanged = sync();
        if (pillChanged) onPillVisualChange?.();
      },
    });

  const fxCtl = createAutonomyFxController({
    studioPrefs,
    motionThemes,
    isDisposed: () => disposed,
  });

  const actions = createAutonomyActions({
    resumeController,
    reviewController,
    compactController,
    handoffController,
    missionController,
    onPillVisualChange,
    isDisposed: () => disposed,
    collectSignals,
    getLastViewModel: () => lastViewModel,
    syncPill: () => sync(),
  });

  function collectSignals(
    cid = getActiveRouteCid(),
    isRunningArg = undefined,
    isBusyArg = undefined,
    isHandoffBusyArg = undefined
  ) {
    const prefs = studioPrefs?.get?.() || {};
    const profileState = resolveAutonomyProfileState(prefs);
    const resume = resumeController?.getSignal?.(cid) || null;
    const review = reviewController?.getSignal?.(cid) || null;
    const compact = compactController?.getSignal?.(cid) || null;
    const rawHandoff = handoffController?.getSignal?.(cid) || null;
    const handoff =
      rawHandoff && actions.isHandoffDismissed(cid, rawHandoff.compactionCount)
        ? { ...rawHandoff, dismissed: true, recommended: false }
        : rawHandoff;
    const mission = missionController?.getSignal?.(cid) || null;
    const isZh = isZhUi();
    const isRunning = isRunningArg !== undefined ? Boolean(isRunningArg) : isComposerRunning();
    const isBusy = isBusyArg !== undefined ? Boolean(isBusyArg || isRunning) : isConversationBusy(cid, { isRunning });
    const handoffBusy =
      isHandoffBusyArg !== undefined ? Boolean(isHandoffBusyArg || isRunning) : isHandoffBusy(cid, { isRunning });
    const vm = resolveAutonomyPillViewModel({
      cid,
      prefs,
      profileState,
      isZh,
      isRunning,
      isBusy,
      isHandoffBusy: handoffBusy,
      resume,
      review,
      compact,
      handoff,
      mission,
    });
    return {
      cid,
      prefs,
      profileState,
      resume,
      review,
      compact,
      handoff,
      mission,
      isZh,
      isRunning,
      isBusy,
      isHandoffBusy: handoffBusy,
      vm,
    };
  }

  function ensurePillEl() {
    let pill = document.getElementById(PILL_ID);
    if (pill && pill.tagName !== 'DIV') {
      // Defensive Row-1 invariant: top-level Row-1 pill MUST be a <div>, never a <button>
      pill.remove();
      pill = null;
    }
    if (!pill) {
      pill = document.createElement('div');
      pill.id = PILL_ID;
      pill.className = 'agy-autonomy-pill';
      markOwn(pill);
      pill.setAttribute('data-no-drag', '');
      pill.setAttribute('data-ag-i18n-ignore', '1');

      const canvas = makeOwnEl('canvas', 'agy-auto-fx', null, { 'aria-hidden': 'true' });
      const mainBtn = makeOwnEl('button', 'agy-auto-main');
      mainBtn.append(
        makeOwnEl('span', 'agy-auto-ico', null, { 'aria-hidden': 'true' }),
        makeOwnEl('span', 'agy-auto-label'),
        makeOwnEl('span', 'agy-auto-tight'),
        makeOwnEl('span', 'agy-auto-badge', null, { hidden: true })
      );
      const dismissBtn = makeOwnEl('button', 'agy-auto-dismiss', '×', {
        hidden: true,
        'aria-label': L('关闭提示', 'Dismiss'),
      });

      pill.append(canvas, mainBtn, dismissBtn);

      mainBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        actions.handleDirectPillClick();
      });

      dismissBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        actions.handleDismissClick();
      });
    } else {
      markOwn(pill);
    }
    return pill;
  }

  function hideExistingPill() {
    const existing = document.getElementById(PILL_ID);
    if (!existing) return false;
    const wasVisible = !existing.hidden;
    if (wasVisible) existing.hidden = true;
    if (existing.getAttribute('data-state') !== 'idle') {
      setAttr(existing, 'data-state', 'idle');
      setAttr(existing, 'data-sig', '');
    }
    return wasVisible;
  }

  function render(plan = null) {
    if (disposed || typeof document === 'undefined') return false;
    cleanupLegacyRow1Pills(document);

    const cid = plan ? plan.cid : getActiveRouteCid();
    const box = plan ? plan.box : getMainComposerBox();
    const footer = plan ? plan.footer : box?.querySelector?.('.agy-composer-footer') || null;
    const leftGroup = plan ? plan.leftGroup : footer?.children?.[0] || null;

    if (cid !== prevCid) {
      prevCid = cid;
      fxCtl.stopFxLoop();
    }

    if (!footer || !leftGroup) {
      fxCtl.stopFxLoop();
      return hideExistingPill();
    }

    const snap = collectSignals(
      cid,
      plan ? plan.isRunning ?? plan.running : undefined,
      plan ? plan.isBusy ?? plan.busy : undefined,
      plan ? plan.isHandoffBusy ?? plan.handoffBusy : undefined
    );
    const { vm } = snap;
    lastViewModel = vm;

    if (vm.state === 'idle' || vm.visible === false) {
      fxCtl.stopFxLoop();
      return hideExistingPill();
    }

    const pill = ensurePillEl();
    let pillVisualChanged = false;
    if (pill.parentElement !== leftGroup) {
      leftGroup.insertBefore(pill, leftGroup.firstChild);
      pillVisualChanged = true;
    }
    if (pill.hidden) {
      pill.hidden = false;
      pillVisualChanged = true;
    }

    const langTag = snap.isZh ? 'zh' : 'en';
    const sig = [
      cid,
      langTag,
      vm.state,
      vm.tone,
      vm.profile,
      vm.iconKind,
      vm.isCustom ? '1' : '0',
      vm.label,
      vm.tightLabel,
      vm.badgeText,
      vm.reviewing ? '1' : '0',
      vm.reviewerModel,
      vm.quotaBlocked ? '1' : '0',
      vm.linkedOpen ? '1' : '0',
      vm.canDismiss ? '1' : '0',
    ].join('|');

    if (pill.getAttribute('data-sig') !== sig) {
      pillVisualChanged = true;
      setAttr(pill, 'data-sig', sig);
      setAttr(pill, 'data-state', vm.state);
      setAttr(pill, 'data-tone', vm.tone);
      setAttr(pill, 'data-profile', vm.profile);
      setAttr(pill, 'data-custom', vm.isCustom ? '1' : '0');
      setAttr(pill, 'data-reviewing', vm.reviewing ? '1' : '0');
      setAttr(pill, 'data-reviewer-model', vm.reviewerModel);
      setAttr(pill, 'data-quota-blocked', vm.quotaBlocked ? '1' : '0');
      setAttr(pill, 'data-linked-open', vm.linkedOpen ? '1' : '0');

      const icoEl = pill.querySelector('.agy-auto-ico');
      const lblEl = pill.querySelector('.agy-auto-label');
      const tightEl = pill.querySelector('.agy-auto-tight');
      const badgeEl = pill.querySelector('.agy-auto-badge');
      const mainBtn = pill.querySelector('.agy-auto-main');
      const disBtn = pill.querySelector('.agy-auto-dismiss');

      if (icoEl) renderAutonomyIconInto(icoEl, vm.iconKind, { size: 13, className: 'agy-auto-svg' });
      if (lblEl) setLeafText(lblEl, vm.label);
      if (tightEl) setLeafText(tightEl, vm.tightLabel);
      if (badgeEl) {
        if (vm.badgeText) {
          setLeafText(badgeEl, vm.badgeText);
          if (badgeEl.hidden) badgeEl.hidden = false;
        } else if (!badgeEl.hidden) {
          badgeEl.hidden = true;
          setLeafText(badgeEl, '');
        }
      }
      if (mainBtn) {
        if (mainBtn.title !== vm.tip) mainBtn.title = vm.tip;
        setAttr(mainBtn, 'aria-label', `${vm.label}${vm.badgeText ? ` (${vm.badgeText})` : ''}`);
      }
      if (disBtn) {
        const wantHidden = !vm.canDismiss;
        if (disBtn.hidden !== wantHidden) disBtn.hidden = wantHidden;
        const dismissLbl = snap.isZh ? '关闭提示' : 'Dismiss';
        if (disBtn.title !== dismissLbl) disBtn.title = dismissLbl;
        setAttr(disBtn, 'aria-label', dismissLbl);
      }
    }

    if (vm.reviewing) {
      fxCtl.startFxLoop(pill.querySelector('.agy-auto-fx'), vm.reviewerModel);
    } else {
      fxCtl.stopFxLoop();
    }

    return pillVisualChanged;
  }

  const offStudioPrefs = studioPrefs?.subscribe?.(() => {
    if (disposed) return;
    const pillChanged = sync();
    if (pillChanged) onPillVisualChange?.();
  });

  function mount() {
    if (disposed) return;
    cleanupLegacyRow1Pills();
  }

  function read(snapshot = null) {
    if (disposed) return null;
    const cid = snapshot ? snapshot.cid : getActiveRouteCid();
    const box = snapshot ? snapshot.mainBox : getMainComposerBox();
    const footer = box?.querySelector?.('.agy-composer-footer') || null;
    const leftGroup = footer?.children?.[0] || null;
    const isRunning = snapshot ? snapshot.isRunning : isComposerRunning();
    const isBusy = snapshot ? Boolean(snapshot.isBusy || isRunning) : isConversationBusy(cid, { isRunning });
    const isHandoffBusyFlag = snapshot ? Boolean(snapshot.isHandoffBusy || isRunning) : isHandoffBusy(cid, { isRunning });
    return { cid, box, footer, leftGroup, isRunning, isBusy, isHandoffBusy: isHandoffBusyFlag };
  }

  function write(snapshot = null, planArg = undefined) {
    if (disposed) return false;
    const plan = planArg !== undefined ? planArg : read(snapshot);
    if (!plan) return false;
    return render(plan);
  }

  function sync() {
    if (disposed) return false;
    return write(null, read(null));
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    fxCtl.dispose();
    actions.dispose();
    if (ownsMissionController) missionController?.dispose?.();
    offStudioPrefs?.();
    if (typeof document !== 'undefined') {
      document.getElementById(PILL_ID)?.remove();
    }
    lastViewModel = null;
  }

  return {
    topics: ['composer', 'route', 'prefs', 'metrics', 'subagent'],
    mount,
    read,
    write,
    sync,
    dispose,
    openMenu: () => actions.openSettingsDrawer(),
    closeMenu: () => {},
    getViewModel: () => lastViewModel || collectSignals(getActiveRouteCid()).vm,
  };
}
