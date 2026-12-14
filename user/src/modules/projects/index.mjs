/**
 * Claude-Style Projects Workspace Orchestrator (#ag-claude-projects-view Grid & Detail).
 */
import { mediaMessage } from '../remote-tap-helpers.mjs';
import { rpcReady } from '../../../../studio/core/ui-helpers.mjs';
import {
  asText, hasWindow, isArray, isCallable, isNumeric, isRecord, isString, trimText,
} from '../../../../studio/core/env.mjs';
import { appendNode, bindEvent, dropAttr, elementById, findAll, findOne, hasAttr, nearest, newElement, pageElement, pageElements, readAttr, rectOf, stopEvent, unbindEvent, writeAttr, classSpan, setAttr, ATTR_ACTIVE, ATTR_AG_I18N_IGNORE, ATTR_AG_PD_PROJ_ID, ATTR_AG_PROJ_ID, ATTR_ARIA_CURRENT, ATTR_ARIA_EXPANDED, ATTR_ARIA_HIDDEN, ATTR_ARIA_LABEL, ATTR_MAGA_OWN, ATTR_OPEN, ATTR_TESTID, EVENT_PROJECTS_RENDERED, EVENT_PROJECTS_USAGE_UPDATED, SEL_AG_PD_COMPOSER_INPUT, SEL_AUTOMATIONS_BUTTON, SEL_AUX_PANE_SPLIT_SPLIT_TRANSITION, SEL_SIDEBAR_ADD_PROJECT_BUTTON, UI_AG_CLAUDE_PROJECTS_NAV_BTN, UI_AG_CLAUDE_PROJECTS_VIEW, UI_AG_PD_MODEL_BTN, UI_AG_RECENT_ROW_MENU } from '../../../../studio/core/dom.mjs';
import { createProjectSharedContext } from './shared.mjs';
import { desktopRpc } from '../../../../studio/shared/rpc-client.mjs';
import { h, setChildren, renderIcon } from '../../core/dom-svg.mjs';
import { createProjectMentionsMedia } from './mentions-media.mjs';
import { createProjectNativeStore } from './native-store.mjs';
import { createProjectModals } from './modals.mjs';
import { createProjectWorkspaceUi } from './workspace-ui.mjs';
import { createConvProjectTopbar } from './conv-topbar.mjs';
import { createWorktreeUiController } from './worktree-ui.mjs';
import { createHandoffLaunchHelper } from './handoff-launch.mjs';
import { createProjectDetailView } from './detail-view.mjs';
import {
  computeProjectsOverlayMetrics, findLeftSidebarEl, findLeftSidebarTrackEl, measureTopMenuBarHeight, syncWinTopBarCssVar,
} from './chrome-geometry.mjs';

const SEL_AG_PROJ_MENU = '[data-ag-proj-menu]';
const UI_AG_PROJECTS_FLOAT_TOAST = 'ag-projects-float-toast';


export function createProjectsModule(rt, modelApi) {
  const ctx = createProjectSharedContext(rt, modelApi);
  const {
    FEAT, L, rtState, frame, later, escapeHtml, setLeafText, pState, ICONS, pHooks, activeReactFiber, getActiveCascadeId,
    syncCustomizationsEnhancement, navigateSidebarConversation,
  } = ctx;
  const { SVG_CLAUDE_PROJECTS_ICON, RECENT_MORE_SVG } = ICONS;
  const {
    displayEffortLabel, discoverModelSelectorApi, buildModelCatalog, pickVariantForFamily, syncProjectDetailModelTrigger,
    applyModelSelectionOption,
  } = modelApi;

  const nativeStore = createProjectNativeStore(ctx);
  const mentionsMedia = createProjectMentionsMedia(ctx);
  const modals = createProjectModals(ctx);
  const workspaceUi = createProjectWorkspaceUi(ctx);
  const worktreeUi = createWorktreeUiController(ctx);

  const {
    clearNewProjectWatcher, decodeFileUriToPath, formatShortHomePath, formatProjectTimeAgo,
    resolveProjectsStoreAndBindings, collectNativeProjects, collectNativeProjectStubs, closeProjectActionMenu,
    renderProjectActionMenu, openProjectActionMenu, renderRenameProjectModal, saveProjectContextDelta,
    refreshProjectsContexts,
  } = nativeStore;

  const { getProjectMentionMap, closePdMentionMenu, appendDroppedMentionsToPdComposer, buildComposerSubmitChunks } = mentionsMedia;

  const { openProjectInstructionsModal, renderProjectContextModal, renderProjectScheduledModal } = modals;

  const { emitProjectsEvent, fetchProjectWorkspaceStatus, buildProjectsGridView } = workspaceUi;

  let cachedTopBarHeight = -1;
  let cachedTopBarWinW = 0;
  let cachedTopBarDpr = 0;
  let topBarListenersBound = false;

  const invalidateTopBarHeightCache = () => { cachedTopBarHeight = -1; };

  function getCachedTopMenuBarHeight() {
    const curW = hasWindow() && window.innerWidth ? window.innerWidth : 0;
    const curDpr = hasWindow() && window.devicePixelRatio ? window.devicePixelRatio : 1;
    if (cachedTopBarHeight > 0 && curW === cachedTopBarWinW && curDpr === cachedTopBarDpr && !rtState.projectsViewOpen) {
      return cachedTopBarHeight;
    }
    const h = measureTopMenuBarHeight();
    cachedTopBarHeight = h;
    cachedTopBarWinW = curW;
    cachedTopBarDpr = curDpr;
    return h;
  }

  function ensureTopBarCacheListeners() {
    if (topBarListenersBound || !hasWindow()) return;
    topBarListenersBound = true;
    bindEvent(window, 'resize', invalidateTopBarHeightCache);
    bindEvent(window, 'popstate', invalidateTopBarHeightCache);
    bindEvent(window.visualViewport, 'resize', invalidateTopBarHeightCache);
    bindEvent(document, 'fullscreenchange', invalidateTopBarHeightCache);
  }

  function positionProjectsOverlay() {
    const topBarPx = getCachedTopMenuBarHeight();
    syncWinTopBarCssVar(topBarPx);
    if (!pState.projectsViewEl || !rtState.projectsViewOpen) return;
    const sidebar = findLeftSidebarEl();
    const track = sidebar ? findLeftSidebarTrackEl(sidebar) : null;
    const winW = hasWindow() && window.innerWidth ? window.innerWidth : 0;
    const sidebarRect = isCallable(sidebar?.getBoundingClientRect) ? rectOf(sidebar) : null;
    const trackRect = track && track !== sidebar && isCallable(track.getBoundingClientRect) ? rectOf(track) : null;
    const { leftPx, topPx, collapsed, safeLeftPad } = computeProjectsOverlayMetrics({
      sidebarRect, trackRect, topBarPx, winW,
    });
    if (topPx > 0) syncWinTopBarCssVar(topPx);
    const leftStr = `${leftPx}px`;
    const topStr = `${topPx}px`;
    const collapsedStr = collapsed ? 'true' : 'false';
    const padStr = `${safeLeftPad}px`;
    if (pState.projectsViewEl.style.left !== leftStr) pState.projectsViewEl.style.left = leftStr;
    if (pState.projectsViewEl.style.getPropertyValue('--ag-proj-top') !== topStr) pState.projectsViewEl.style.setProperty('--ag-proj-top', topStr);
    setAttr(pState.projectsViewEl, 'data-sidebar-collapsed', collapsedStr);
    if (pState.projectsViewEl.style.getPropertyValue('--ag-proj-topbar-pl') !== padStr) pState.projectsViewEl.style.setProperty('--ag-proj-topbar-pl', padStr);
  }

  let overlayRaf = 0, overlayDirty = false, overlaySettleTimer = 0;
  function clearProjectsOverlayTimers() {
    if (overlayRaf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(overlayRaf);
    overlayRaf = 0; overlayDirty = false;
    if (overlaySettleTimer) { clearTimeout(overlaySettleTimer); overlaySettleTimer = 0; }
  }
  function scheduleProjectsOverlayPosition() {
    if (rtState.disposed || !rtState.projectsViewOpen) return;
    if (pageElement(SEL_AUX_PANE_SPLIT_SPLIT_TRANSITION)) {
      if (overlaySettleTimer) clearTimeout(overlaySettleTimer);
      overlaySettleTimer = setTimeout(() => { overlaySettleTimer = 0; scheduleProjectsOverlayPosition(); }, 180);
      return;
    }
    if (overlaySettleTimer) { clearTimeout(overlaySettleTimer); overlaySettleTimer = 0; }
    if (overlayRaf) { overlayDirty = true; return; }
    positionProjectsOverlay();
    if (typeof requestAnimationFrame === 'function') {
      overlayRaf = requestAnimationFrame(() => {
        overlayRaf = 0;
        if (overlayDirty) { overlayDirty = false; scheduleProjectsOverlayPosition(); }
      });
    }
  }

  function ensureProjectsSidebarObserver() {
    if (typeof ResizeObserver === 'undefined') return;
    const sb = findLeftSidebarEl();
    const track = sb ? findLeftSidebarTrackEl(sb) : null;
    if (!sb || (pState.projectsSidebarRoTarget === sb && pState.projectsSidebarRoTrack === track)) return;
    if (pState.projectsSidebarRo) { try { pState.projectsSidebarRo.disconnect(); } catch {} }
    pState.projectsSidebarRoTarget = sb;
    pState.projectsSidebarRoTrack = track;
    pState.projectsSidebarRo = new ResizeObserver(() => scheduleProjectsOverlayPosition());
    try {
      pState.projectsSidebarRo.observe(sb);
      if (track && track !== sb) pState.projectsSidebarRo.observe(track);
    } catch {}
  }

  function updateProjectsNavActiveVisual() {
    const btn = elementById(UI_AG_CLAUDE_PROJECTS_NAV_BTN);
    if (!btn) return;
    const actStr = rtState.projectsViewOpen ? 'true' : 'false';
    const curStr = rtState.projectsViewOpen ? 'page' : 'false';
    setAttr(btn, ATTR_ACTIVE, actStr);
    setAttr(btn, ATTR_ARIA_CURRENT, curStr);
    const lbl = findOne(btn, '.ag-proj-nav-label');
    const nextLbl = L('项目', 'Projects');
    if (lbl) setLeafText(lbl, nextLbl);
  }

  let projectsOpenedPathname = '';
  let sharedModalEscBound = false;

  function isCustomizationsModalKind(st) { return Boolean(st && (st.kind === 'addSkill' || st.kind === 'addAgent')); }

  function onSharedModalEscKeyDown(e) {
    if (rtState.disposed || e.key !== 'Escape' || e.isComposing || e.keyCode === 229) return;
    if (!rtState.projectsModalEl || !rtState.projectsModalEl.isConnected) return;
    if (pState.projectsDocListenerBound) return; // handled by onProjectsGlobalKeyDown when Projects is enabled
    stopEvent(e);
    closeProjectsModal();
  }

  function ensureSharedModalEscBound() {
    if (sharedModalEscBound) return;
    sharedModalEscBound = true;
    bindEvent(document, 'keydown', onSharedModalEscKeyDown, true);
  }

  function closeProjectsModal() {
    rtState.projectsModalState = null;
    if (rtState.projectsModalEl) { rtState.projectsModalEl.remove(); rtState.projectsModalEl = null; }
  }

  function closePdModelMenu() {
    pState.pdModelMenuOpen = false;
    if (pState.pdModelMenuEl) { pState.pdModelMenuEl.remove(); pState.pdModelMenuEl = null; }
    const btn = elementById(UI_AG_PD_MODEL_BTN);
    if (btn) { writeAttr(btn, ATTR_ARIA_EXPANDED, 'false'); dropAttr(btn, 'data-ag-model-open'); }
  }

  function renderPdModelMenu(pdBtn) {
    const api = discoverModelSelectorApi(pdBtn);
    if (!api) return;
    const cat = buildModelCatalog(api);
    const activeFamName = cat.activeFamily ? cat.activeFamily.baseName : '';
    const activeEffort = cat.activeVariant?.effort || 'Medium';

    if (pState.pdModelMenuEl) pState.pdModelMenuEl.remove();
    const menu = newElement('div');
    menu.id = 'ag-pd-model-menu';
    writeAttr(menu, 'role', 'menu');
    writeAttr(menu, ATTR_OPEN, 'true');
    writeAttr(menu, ATTR_AG_I18N_IGNORE, '1');

    const addRow = (fam) => {
      const isAct = fam.baseName === activeFamName;
      const row = newElement('button');
      row.type = 'button';
      row.className = 'ag-pd-mm-row';
      writeAttr(row, 'role', 'menuitem');
      writeAttr(row, 'data-ag-pd-model-family', fam.baseName);
      writeAttr(row, ATTR_ACTIVE, isAct ? 'true' : 'false');
      const v = pickVariantForFamily(fam, activeEffort);
      const effText = v && v.effort ? displayEffortLabel(v.effort) : '';
      setChildren(
        row,
        classSpan(h, 'ag-pd-mm-name', null, fam.baseName),
        classSpan(h, 'ag-pd-mm-meta', null, effText || '', isAct && h('span', { className: 'ag-pd-mm-check', 'aria-hidden': 'true' }, '✓'))
      );
      bindEvent(row, 'click', (e) => {
        stopEvent(e);
        const chosen = pickVariantForFamily(fam, activeEffort);
        if (chosen && chosen.opt) applyModelSelectionOption(api, chosen.opt, chosen.plannerOpt);
        closePdModelMenu();
        syncProjectDetailModelTrigger();
      });
      appendNode(menu, row);
    };

    for (const fam of cat.primaryFamilies) addRow(fam);
    if (cat.moreFamilies.length) {
      const div = newElement('div');
      div.className = 'ag-pd-mm-sep';
      appendNode(menu, div);
      for (const entry of cat.moreFamilies) addRow(entry.fam);
    }

    if (cat.activeFamily && cat.activeFamily.variants.length > 1) {
      const effWrap = newElement('div');
      effWrap.className = 'ag-pd-mm-effs';
      for (const v of cat.activeFamily.variants) {
        if (!v.effort) continue;
        const pill = newElement('button');
        pill.type = 'button';
        pill.className = 'ag-pd-mm-eff';
        writeAttr(pill, ATTR_ACTIVE, v.effort === activeEffort ? 'true' : 'false');
        pill.textContent = displayEffortLabel(v.effort);
        bindEvent(pill, 'click', (e) => {
          stopEvent(e);
          applyModelSelectionOption(api, v.opt, v.plannerOpt);
          closePdModelMenu();
          syncProjectDetailModelTrigger();
        });
        appendNode(effWrap, pill);
      }
      if (effWrap.childElementCount) appendNode(menu, effWrap);
    }

    const host = nearest(pdBtn, '.ag-pd-composer-right') || pdBtn.parentElement || pState.projectsViewEl;
    if (!host) return;
    appendNode(host, menu);
    pState.pdModelMenuEl = menu;
    pState.pdModelMenuOpen = true;
    writeAttr(pdBtn, ATTR_ARIA_EXPANDED, 'true');
    writeAttr(pdBtn, 'data-ag-model-open', 'true');
  }

  function togglePdModelMenu(pdBtn) {
    if (pState.pdModelMenuOpen) { closePdModelMenu(); } else { renderPdModelMenu(pdBtn); }
  }

  const convTopbar = createConvProjectTopbar({
    FEAT,
    L,
    rtState,
    pState,
    escapeHtml,
    later,
    getActiveCascadeId,
    decodeFileUriToPath,
    formatShortHomePath,
    resolveProjectsStoreAndBindings,
    collectNativeProjects,
    openProjectsView: (...args) => openProjectsView(...args),
    startNewChatInProject: (...args) => startNewChatInProject(...args),
    showProjectsFloatingNotice: (...args) => showProjectsFloatingNotice(...args),
    worktreeUi,
    fetchProjectWorkspaceStatus,
  });

  function closeProjectsView(opts = {}) {
    clearNewProjectWatcher();
    closeProjectActionMenu();
    closePdMentionMenu();
    closePdModelMenu();
    const keepCustModal = !opts.forceCloseAllModals && isCustomizationsModalKind(rtState.projectsModalState);
    if (!rtState.projectsViewOpen && (keepCustModal || !rtState.projectsModalEl)) return;
    if (!keepCustModal) closeProjectsModal();
    pState.projectFolderDropdownOpen = false;
    pState.projectFolderSearch = '';
    pState.pdBreadcrumbMenuOpen = false;
    rtState.projectsViewOpen = false;
    projectsOpenedPathname = '';
    if (pState.projectsViewEl) { writeAttr(pState.projectsViewEl, ATTR_OPEN, 'false'); }
    emitProjectsEvent(EVENT_PROJECTS_RENDERED);
    rt.scheduleSync?.(['composer'], false);
    updateProjectsNavActiveVisual();
    convTopbar.sync();
  }

  function isNativeModalDialogOpen() {
    const dialogs = pageElements('[role="dialog"], .agy-dialog, [role="menu"], [role="listbox"], [data-popover-popup]');
    for (const el of dialogs) {
      if (
        !el || !el.isConnected ||
        nearest(el,
          '#ag-claude-project-modal, #ag-claude-projects-view, #ag-claude-quota-popover, #ag-recent-row-menu, #ag-project-action-menu, #agy-conv-project-menu'
        )
      ) { continue; }
      if (readAttr(el, ATTR_ARIA_HIDDEN) === 'true' || hasAttr(el, 'inert')) continue;
      try {
        const cs = window.getComputedStyle(el);
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0')) continue;
      } catch {}
      return true;
    }
    return false;
  }

  function onProjectsGlobalClick(e) {
    if (!rtState.projectsViewOpen) return;
    const t = e.target;
    if (!t || !t.closest) return;
    if (nearest(t, '[data-testid="sidebar-toggle"]')) {
      frame(() => { ensureProjectsSidebarObserver(); positionProjectsOverlay(); });
      later(() => { ensureProjectsSidebarObserver(); positionProjectsOverlay(); }, 160);
      later(() => { ensureProjectsSidebarObserver(); positionProjectsOverlay(); }, 320);
      return;
    }
    if (pState.pdMentionState.open && !nearest(t, '.ag-pd-composer-anchor, #ag-pd-mention-popover')) {
      closePdMentionMenu();
    }
    if (pState.pdModelMenuOpen && !nearest(t, '#ag-pd-model-menu, #ag-pd-model-btn')) { closePdModelMenu(); }
    if (pState.pdBreadcrumbMenuOpen && !nearest(t, '.ag-pd-crumb-wrap')) {
      pState.pdBreadcrumbMenuOpen = false;
      renderProjectsView();
    }
    if (pState.projectFolderDropdownOpen && !nearest(t, '[data-ag-pd-folder-menu], [data-ag-pd-folder-toggle]')) {
      pState.projectFolderDropdownOpen = false;
      pState.projectFolderSearch = '';
      if (pState.projectsViewEl) {
        const openMenu = findOne(pState.projectsViewEl, '[data-ag-pd-folder-menu]');
        if (openMenu) openMenu.remove();
        const toggleBtn = findOne(pState.projectsViewEl, '[data-ag-pd-folder-toggle]');
        if (toggleBtn) writeAttr(toggleBtn, ATTR_OPEN, 'false');
      }
    }
    if (
      nearest(t,
        '#ag-claude-projects-nav-btn, #ag-claude-projects-view, #ag-claude-project-modal, #ag-recent-row-menu, #ag-project-action-menu, .agy-dialog, [role="dialog"]'
      )
    ) { return; }
    if (
      nearest(t,
        'a[href="/"], [data-testid="new-conversation-button"], [data-testid="automations-button"], a[href="/customizations"], [data-testid="settings-button"], [data-testid="conversation-row-sidebar"], #ag-claude-recent-section [data-ag-recent-new], #ag-claude-sidebar-projects [data-ag-sbp-new-chat]'
      ) ||
      (nearest(t, '#ag-claude-recent-section .ag-recent-row') &&
        !nearest(t, '[data-ag-recent-pin], [data-ag-recent-menu], [data-ag-recent-rename-input]')) ||
      (nearest(t, '#ag-claude-sidebar-projects .ag-sbp-row') &&
        !nearest(t, '[data-ag-sbp-pin], [data-ag-sbp-menu], [data-ag-sbp-rename-input]'))
    ) { closeProjectsView(); }
  }

  function onProjectsGlobalKeyDown(e) {
    if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229) return;
    /* Let sidebar inline rename, recent row menu, model/quota popovers handle Escape first */
    if (
      (nearest(e.target, '[data-ag-recent-rename-input], [data-ag-sbp-rename-input]')) ||
      elementById(UI_AG_RECENT_ROW_MENU) ||
      rtState.quotaPopoverOpen
    ) { return; }
    if (pState.pdModelMenuOpen) {
      stopEvent(e);
      closePdModelMenu();
    } else if (pState.pdMentionState.open) {
      stopEvent(e);
      closePdMentionMenu();
    } else if (pState.projectMenuState) {
      stopEvent(e);
      closeProjectActionMenu();
    } else if (rtState.projectsModalEl && rtState.projectsModalEl.isConnected) {
      stopEvent(e);
      closeProjectsModal();
    } else if (isNativeModalDialogOpen()) { return; } else if (pState.pdBreadcrumbMenuOpen) {
      stopEvent(e);
      pState.pdBreadcrumbMenuOpen = false;
      renderProjectsView();
    } else if (pState.projectFolderDropdownOpen) {
      stopEvent(e);
      pState.projectFolderDropdownOpen = false;
      pState.projectFolderSearch = '';
      renderProjectsView();
    } else if (rtState.projectsViewOpen && pState.activeProjectId) {
      stopEvent(e);
      pState.activeProjectId = null;
      pState.projectSelectedFolderPath = '';
      renderProjectsView();
    } else if (rtState.projectsViewOpen) { stopEvent(e); closeProjectsView(); }
  }

  function findNativeNewProjectEntryAction(addBtn) {
    if (!addBtn) return null;
    let f = activeReactFiber(addBtn);
    for (let d = 0; f && d < 24; d++, f = f.return) {
      for (let h = f.memoizedState; h; h = h.next) {
        const ms = h.memoizedState;
        const list = isArray(ms) && isArray(ms[0]) ? ms[0] : isArray(ms) ? ms : null;
        if (!list || !list.length) continue;
        for (const it of list) {
          if (!isRecord(it) || it.disabled || !isCallable(it.onClick)) continue;
          const lbl = trimText(it.label || it.title);
          if (
            it.type === 'NEW_PROJECT' || /^(new project|create(?: new)? project|新建项目)$/i.test(lbl)
          ) { return () => it.onClick(); }
        }
      }
    }
    return null;
  }

  let knownNativeProjectIds = null;
  let onboardingRetryTimer = 0;

  function handleNewlyCreatedProject(proj, { navigateInOverlay = false } = {}) {
    if (rtState.disposed || !proj) return;
    if (proj.id && knownNativeProjectIds) { knownNativeProjectIds.add(proj.id); }
    if (rtState.projectsViewOpen && navigateInOverlay) { enterProjectWorkspace(proj); return; }
    if (!proj.dirPath) return;
    pState.govOnboardingByProj[proj.dirPath] = Date.now();
    if (!rtState.projectsViewOpen) { convTopbar.sync(); } else { renderProjectsView(); }
    const attemptFetch = (allowRetry) => {
      Promise.resolve(fetchProjectWorkspaceStatus(proj.dirPath, { force: true }))
        .then((res) => {
          if (rtState.disposed) return;
          if (res && res.ok) { if (!rtState.projectsViewOpen) convTopbar.sync(); else renderProjectsView(); return; }
          if (allowRetry) {
            if (onboardingRetryTimer) clearTimeout(onboardingRetryTimer);
            onboardingRetryTimer = later(() => { onboardingRetryTimer = 0; if (!rtState.disposed) attemptFetch(false); }, 1500);
          }
        })
        .catch(() => {});
    };
    attemptFetch(true);
  }

  function armNewProjectCompletionWatcher(store, bindings) {
    clearNewProjectWatcher();
    if (!store || !isCallable(store.subscribe) || !isCallable(store.getState)) { return; }
    const beforeIds = new Set(collectNativeProjects().map((p) => p.id));
    const readSearchProj = () => { const loc = bindings?.router?.state?.location; return (loc?.search?.project) || ''; };
    const beforeSearchProj = readSearchProj();
    let sawDialogOpen = false;
    let closeGraceTimer = 0;
    let lastWatchSig = '';

    const onCreated = (proj) => {
      clearNewProjectWatcher();
      handleNewlyCreatedProject(proj, { navigateInOverlay: true });
    };

    const unsub = store.subscribe(() => {
      if (rtState.disposed) { clearNewProjectWatcher(); return; }
      const st = store.getState();
      const rawList = (st?.sidebarProjects?.projects) || [];
      const isOpen = Boolean((st?.newProject?.isOpen) || isNativeModalDialogOpen());
      const nextSearchProj = readSearchProj();
      const watchSig = `${isOpen ? 1 : 0}|${nextSearchProj}|${rawList.length}|${rawList.map((p) => (p && p.id) || '').join(',')}`;
      if (watchSig === lastWatchSig) return;
      lastWatchSig = watchSig;

      if (isOpen) { sawDialogOpen = true; if (closeGraceTimer) { clearTimeout(closeGraceTimer); closeGraceTimer = 0; } }
      const curProjects = collectNativeProjects();
      const created = curProjects.find((p) => p.id && !beforeIds.has(p.id));
      if (created) { onCreated(created); return; }
      if (sawDialogOpen && !isOpen && nextSearchProj && nextSearchProj !== beforeSearchProj) {
        const selectedExisting = curProjects.find((p) => p.id === nextSearchProj);
        if (selectedExisting) { onCreated(selectedExisting); return; }
      }
      if (sawDialogOpen && !isOpen && !closeGraceTimer) {
        closeGraceTimer = later(() => { clearNewProjectWatcher(); }, 2500);
      }
    });

    const maxTimer = later(() => { clearNewProjectWatcher(); }, 60000);

    pState.newProjectWatchCleanup = () => {
      if (closeGraceTimer) { clearTimeout(closeGraceTimer); closeGraceTimer = 0; }
      if (maxTimer) clearTimeout(maxTimer);
      if (isCallable(unsub)) unsub();
    };
  }

  function triggerNativeNewProject() {
    const addBtn = pageElement(SEL_SIDEBAR_ADD_PROJECT_BUTTON);
    const { store, bindings } = resolveProjectsStoreAndBindings();
    const directEntryAction = findNativeNewProjectEntryAction(addBtn);
    const st = isCallable(store?.getState) ? store.getState() : null;
    const hasNewProjectSlice = Boolean(
      st && st.newProject && typeof st.newProject === 'object' && isCallable(store?.dispatch)
    );

    if (directEntryAction) {
      armNewProjectCompletionWatcher(store, bindings);
      directEntryAction();
      return;
    }

    if (hasNewProjectSlice) {
      armNewProjectCompletionWatcher(store, bindings);
      store.dispatch({ type: 'newProject/reset' });
      store.dispatch({ type: 'newProject/setStep', payload: 'folderSelection' });
      store.dispatch({ type: 'newProject/setIsOpen', payload: true });
      return;
    }

    if (!addBtn) return;

    const isMultiMenuTrigger =
      hasAttr(addBtn, 'data-base-ui-click-trigger') || readAttr(addBtn, 'aria-haspopup') === 'dialog' ||
      readAttr(addBtn, 'aria-haspopup') === 'menu';

    if (isMultiMenuTrigger) {
      armNewProjectCompletionWatcher(store, bindings);
      addBtn.click();
      later(() => {
        if (rtState.disposed) return;
        const popups = pageElements('[data-popover-popup], [role="menu"], [role="dialog"]');
        for (const pop of popups) {
          if (!pop || nearest(pop, '#ag-claude-project-modal, #ag-claude-projects-view, .agy-dialog')) continue;
          const items = findAll(pop, 'button, [role="menuitem"], [role="option"], .main-row-trigger');
          for (const item of items) {
            const txt = trimText(item.textContent);
            if (/^(new project|create(?: new)? project|新建项目)$/i.test(txt)) { item.click(); return; }
          }
        }
      }, 24);
      return;
    }

    armNewProjectCompletionWatcher(store, bindings);
    closeProjectsView();
    addBtn.click();
  }

  function openConversationFromProject(cid) {
    const { bindings } = resolveProjectsStoreAndBindings();
    closeProjectsView();
    if (cid) navigateSidebarConversation(cid, bindings);
  }

  function buildFallbackMediaObjects(mediaList) {
    return mediaList.map(m => mediaMessage(m.mimeType || 'image/png', m.name || 'pasted-image.png',
      m.bytes || new Uint8Array(0), m.bytes || new Uint8Array(0)));
  }

  let floatToastTimer = 0;

  function showProjectsFloatingNotice(msg, actionOpts = null) {
    if (rtState.disposed || !document.body || !msg) return;
    if (floatToastTimer) { clearTimeout(floatToastTimer); floatToastTimer = 0; }
    const old = elementById(UI_AG_PROJECTS_FLOAT_TOAST);
    if (old) old.remove();
    const toast = newElement('div');
    toast.id = UI_AG_PROJECTS_FLOAT_TOAST;
    writeAttr(toast, 'role', 'status');
    writeAttr(toast, ATTR_MAGA_OWN, '1');
    writeAttr(toast, ATTR_AG_I18N_IGNORE, '1');
    const hasAction = Boolean(isCallable(actionOpts?.onAction) && actionOpts.actionLabel);
    toast.style.cssText =
      `position:fixed;bottom:24px;right:24px;z-index:2147483000;max-width:400px;padding:10px 14px;border-radius:10px;background:rgba(30,30,30,0.92);color:#fff;font-size:13px;line-height:1.4;box-shadow:0 8px 24px rgba(0,0,0,0.28);pointer-events:${hasAction ? 'auto' : 'none'};${hasAction ? 'display:inline-flex;align-items:center;gap:10px;' : ''}`;
    if (hasAction) {
      const txtEl = newElement('span');
      txtEl.textContent = msg;
      const actBtn = newElement('button');
      actBtn.type = 'button';
      actBtn.className = 'ag-proj-toast-act';
      writeAttr(actBtn, 'data-ag-proj-toast-act', 'true');
      actBtn.textContent = String(actionOpts.actionLabel);
      bindEvent(actBtn, 'click', (e) => {
        stopEvent(e);
        if (floatToastTimer) { clearTimeout(floatToastTimer); floatToastTimer = 0; }
        if (toast.isConnected) toast.remove();
        actionOpts.onAction();
      });
      appendNode(toast, txtEl);
      appendNode(toast, actBtn);
    } else { toast.textContent = msg; }
    appendNode(document.body, toast);
    floatToastTimer = later(() => { floatToastTimer = 0; if (toast.isConnected) toast.remove(); }, hasAction ? 7000 : 4500);
  }

  function startNewChatInProject(project, initialPrompt = '', mentionEntries = [], mediaEntries = [], rollbackDraft = null, launchOpts = null) {
    const { store, bindings } = resolveProjectsStoreAndBindings();
    const prompt = trimText(initialPrompt);
    const submitChunks = buildComposerSubmitChunks(prompt, mentionEntries);
    const mediaList = isArray(mediaEntries) ? mediaEntries.filter(Boolean) : [];
    const prevInputBox = elementById('antigravity.agentSidePanelInputBox');
    const prevPath = bindings?.router?.state?.location ? bindings.router.state.location.pathname : '';
    const wasOnHome = prevPath === '/';

    const restoreComposerDraftOnFailure = () => {
      if (!rollbackDraft || !project || !project.id) return;
      if (rollbackDraft.raw) pState.projectComposerDrafts.set(project.id, rollbackDraft.raw);
      if (isArray(rollbackDraft.mediaArr) && rollbackDraft.mediaArr.length) {
        pState.projectComposerMedia.set(project.id, rollbackDraft.mediaArr.slice());
      }
      if (isArray(rollbackDraft.mentionEntries) && rollbackDraft.mentionEntries.length) {
        const mMap = getProjectMentionMap(project.id, true);
        for (const en of rollbackDraft.mentionEntries) {
          if (en && en.token) mMap.set(en.token, en);
        }
      }
      showProjectsFloatingNotice(
        L('未能找到主输入框，消息与附件已保留在项目草稿中，请重试。', 'Composer unavailable — your draft and attachments were preserved.')
      );
    };

    if (isCallable(store?.dispatch) && project && project.id) {
      try {
        store.dispatch({ type: 'newConvoResourceSelector/setMagicWorkspaceSelected', payload: false });
        store.dispatch({ type: 'newConvoResourceSelector/setPseudoProjectSelected', payload: false });
        store.dispatch({ type: 'newConvoResourceSelector/setLastSelectedProject', payload: project.id });
      } catch {}
    }
    closeProjectsView();
    if (bindings && bindings.router && isCallable(bindings.router.navigate)) {
      try { bindings.router.navigate({ to: '/', search: project && project.id ? { project: project.id } : {} }); } catch {}
    } else {
      const newBtn = pageElement('[data-testid="new-conversation-button"]');
      if (newBtn) newBtn.click();
    }

    if (!submitChunks.length && !mediaList.length) return;
    let tries = 0;
    let landedAtTry = -1;
    let submitting = false;
    const trySubmit = () => {
      if (rtState.disposed || submitting) return;
      const loc = bindings?.router?.state?.location;
      const atHome = !loc || loc.pathname === '/';
      const projectMatched = !loc || !project || !project.id || (loc.search && loc.search.project === project.id);
      const box = elementById('antigravity.agentSidePanelInputBox');
      const readyDom = Boolean(box && (wasOnHome || box !== prevInputBox || tries >= 16));
      if (!atHome || !projectMatched || !readyDom) {
        if (++tries < 35) later(trySubmit, 70);
        else {
          restoreComposerDraftOnFailure();
          launchOpts?.onOutcome?.({ phase: 'nav_fail', error: 'composer_unavailable' });
        }
        return;
      }
      /* Give the newly mounted Home composer one extra tick so its project & workspace hooks settle */
      if (landedAtTry === -1) {
        landedAtTry = tries;
        if (isCallable(launchOpts?.beforeSubmit)) {
          submitting = true;
          (async () => {
            try { await launchOpts.beforeSubmit(); } catch {}
            if (rtState.disposed) return;
            const resumeAfterModelSettle = () => {
              if (rtState.disposed) return;
              submitting = false;
              later(trySubmit, 90);
            };
            if (typeof requestAnimationFrame === 'function') {
              requestAnimationFrame(() => requestAnimationFrame(resumeAfterModelSettle));
            } else { later(resumeAfterModelSettle, 40); }
          })();
          return;
        }
        later(trySubmit, 140);
        return;
      }
      let handleSubmit = null;
      let inputBoxRef = null;
      let f = activeReactFiber(box);
      for (let d = 0; f && d < 36 && (!handleSubmit || !inputBoxRef); d++, f = f.return) {
        const mp = f.memoizedProps;
        if (!handleSubmit && isCallable(mp?.handleSubmit)) { handleSubmit = mp.handleSubmit; }
        if (!inputBoxRef && mp?.inputBoxRef?.current) { inputBoxRef = mp.inputBoxRef.current; }
      }
      if (handleSubmit) {
        const scopeRes = isCallable(launchOpts?.scopeGuard) ? launchOpts.scopeGuard() : { ok: true };
        if (scopeRes && scopeRes.ok === false) {
          launchOpts?.onOutcome?.({ phase: 'scope_mismatch', error: scopeRes.reason || 'scope_mismatch' });
          return;
        }
        submitting = true;
        (async () => {
          let resolvedMedia = [];
          if (mediaList.length) {
            if (
              inputBoxRef && isCallable(inputBoxRef.attachFiles) && isCallable(inputBoxRef.getMediaAttachments)
            ) {
              try {
                if (isCallable(inputBoxRef.setMediaAttachments)) { inputBoxRef.setMediaAttachments([]); }
                const filesToAttach = mediaList.map((m) =>
                  typeof File === 'function' && !(m.file instanceof File)
                    ? new File([m.bytes || new Uint8Array(0)], m.name || 'pasted-image.png', {
                        type: m.mimeType || 'image/png'
                      })
                    : m.file
                );
                await inputBoxRef.attachFiles(filesToAttach);
                const deadline = Date.now() + 1500;
                while (Date.now() < deadline) {
                  const curAtt = inputBoxRef.getMediaAttachments() || [];
                  if (curAtt.length >= filesToAttach.length && curAtt.every((a) => Boolean(a && a.uri))) { break; }
                  await new Promise((r) => setTimeout(r, 40));
                }
                resolvedMedia = (inputBoxRef.getMediaAttachments() || []).slice();
              } catch {}
            }
            if (!resolvedMedia.length) { resolvedMedia = buildFallbackMediaObjects(mediaList); }
          }
          const clearEditor = () => {
            if (isCallable(inputBoxRef?.setMediaAttachments)) {
              try {
                inputBoxRef.setMediaAttachments([]);
                if (isCallable(inputBoxRef.forgetTrackedUploads)) { inputBoxRef.forgetTrackedUploads(); }
              } catch {}
            }
          };
          try {
            await handleSubmit(submitChunks, resolvedMedia, clearEditor);
            launchOpts?.onOutcome?.({ phase: 'submitted' });
          } catch (err) {
            restoreComposerDraftOnFailure();
            launchOpts?.onOutcome?.({ phase: 'submit_threw', error: String(err?.message || err || 'submit_failed') });
          } finally {
            if (mediaList.length) clearEditor();
          }
        })();
        return;
      }
      if (++tries < 35) later(trySubmit, 70);
      else {
        restoreComposerDraftOnFailure();
        launchOpts?.onOutcome?.({ phase: 'nav_fail', error: 'handle_submit_unavailable' });
      }
    };
    later(trySubmit, 110);
  }

  function startNewChatInProjectById(projectId, initialPrompt = '') {
    const prompt = trimText(initialPrompt);
    if (!projectId) { startNewChatInProject(null, prompt); return true; }
    const proj = collectNativeProjects().find((p) => p.id === projectId);
    if (!proj) return false;
    startNewChatInProject(proj, prompt);
    return true;
  }

  function syncConvProjectTopbar() { convTopbar.sync(); }

  function ensureProjectsViewEl() {
    if (pState.projectsViewEl && pState.projectsViewEl.isConnected) return pState.projectsViewEl;
    const el = newElement('section');
    el.id = UI_AG_CLAUDE_PROJECTS_VIEW;
    writeAttr(el, ATTR_AG_I18N_IGNORE, '1');
    writeAttr(el, ATTR_OPEN, 'false');
    writeAttr(el, ATTR_ARIA_LABEL, L('项目工作区', 'Projects Workspace'));
    appendNode(document.body, el);
    pState.projectsViewEl = el;
    return el;
  }

  function enterProjectWorkspace(proj) {
    if (!proj) return;
    pState.activeProjectId = proj.id;
    pState.projectChatSearchQuery = '';
    pState.pdBreadcrumbMenuOpen = false;
    pState.projectSelectedFolderPath = '';
    renderProjectsView();
    worktreeUi.warmConvWorktreeMap(false);
    if (proj.dirPath) {
      worktreeUi.warmRepoWorktrees(proj.dirPath, { includeStats: true });
      fetchProjectWorkspaceStatus(proj.dirPath);
    }
    if (proj.dirPath && rpcReady()) {
      const prevSig = JSON.stringify(pState.projectsContextMap[proj.dirPath] || null);
      desktopRpc.project.context.read({ dirPath: proj.dirPath }).then((fresh) => {
        if (!rtState.disposed && fresh && fresh.ok) {
          pState.projectsContextMap[proj.dirPath] = fresh;
          if (rtState.projectsViewOpen && pState.activeProjectId === proj.id && JSON.stringify(fresh) !== prevSig) {
            renderProjectsView();
          }
        }
      });
    }
  }

  const detailView = createProjectDetailView(ctx, {
    formatShortHomePath,
    formatProjectTimeAgo,
    closeProjectActionMenu,
    openProjectActionMenu,
    closeProjectsModal,
    pickAndAddFolderToProject: nativeStore.pickAndAddFolderToProject,
    removeExtraFolderFromProject: nativeStore.removeExtraFolderFromProject,
    pickAndAddFilesToProject: nativeStore.pickAndAddFilesToProject,
    addDroppedFilesToProject: nativeStore.addDroppedFilesToProject,
    removeFileFromProject: nativeStore.removeFileFromProject,
    getProjectMentionMap,
    closePdMentionMenu,
    renderPdMentionPopover: mentionsMedia.renderPdMentionPopover,
    syncPdMentionPills: mentionsMedia.syncPdMentionPills,
    getProjectMediaList: mentionsMedia.getProjectMediaList,
    extractComposerImageFiles: mentionsMedia.extractComposerImageFiles,
    stagePdComposerImageFiles: mentionsMedia.stagePdComposerImageFiles,
    syncPdMediaStrip: mentionsMedia.syncPdMediaStrip,
    movePdMentionSelection: mentionsMedia.movePdMentionSelection,
    applyPdMentionSelection: mentionsMedia.applyPdMentionSelection,
    appendDroppedMentionsToPdComposer,
    openUrlAtTextareaCaret: mentionsMedia.openUrlAtTextareaCaret,
    updatePdMentionMenuForInput: mentionsMedia.updatePdMentionMenuForInput,
    openProjectInstructionsModal,
    runProjectScheduledTask: modals.runProjectScheduledTask,
    deleteProjectScheduledTaskFromUi: modals.deleteProjectScheduledTaskFromUi,
    openProjectScheduledModal: modals.openProjectScheduledModal,
    bindProjectWorkspaceEvents: workspaceUi.bindProjectWorkspaceEvents,
    buildTopbar: workspaceUi.buildTopbar,
    buildProjectHero: workspaceUi.buildProjectHero,
    buildRecentsHeader: workspaceUi.buildRecentsHeader,
    buildDetailChats: workspaceUi.buildDetailChats,
    buildDetailFiles: workspaceUi.buildDetailFiles,
    buildDetailScheduled: workspaceUi.buildDetailScheduled,
    buildFolderMenu: workspaceUi.buildFolderMenu,
    openRecentRowMenu: (...args) => rt.sidebarRecents?.openRecentRowMenu?.(...args),
    mutateRecentConversationAnnotation: (...args) => rt.sidebarRecents?.mutateRecentConversationAnnotation?.(...args),
    findSidebarBindings: ctx.findSidebarBindings,
    renderProjectsView,
    enterProjectWorkspace,
    startNewChatInProject,
    togglePdModelMenu,
    openConversationFromProject,
    showProjectsFloatingNotice,
    closeProjectsView,
  });
  const { renderProjectDetailView, renderProjectFilesModal, renderProjectTasksModal } = detailView;

  function renderProjectsView() {
    const el = ensureProjectsViewEl();
    const prevProjId = readAttr(el, ATTR_AG_PD_PROJ_ID);
    const prevComp = prevProjId ? findOne(el, SEL_AG_PD_COMPOSER_INPUT) : null;
    if (prevProjId && prevComp) {
      if (prevComp.value) pState.projectComposerDrafts.set(prevProjId, prevComp.value);
      else pState.projectComposerDrafts.delete(prevProjId);
    }
    const allProjects = collectNativeProjects();
    if (pState.activeProjectId) {
      const target = allProjects.find((p) => p.id === pState.activeProjectId);
      if (target) {
        renderProjectDetailView(el, target, allProjects);
        if (rtState.projectsModalState?.kind === 'files' && rtState.projectsModalState.project?.id === target.id) {
          rtState.projectsModalState.project = target;
          renderProjectFilesModal();
        } else if (rtState.projectsModalState?.kind === 'tasks' && rtState.projectsModalState.project?.id === target.id) {
          rtState.projectsModalState.project = target;
          renderProjectTasksModal();
        }
        emitProjectsEvent(EVENT_PROJECTS_RENDERED);
        rt.scheduleSync?.(['composer'], false);
        return;
      }
      pState.activeProjectId = null;
    }
    dropAttr(el, ATTR_AG_PD_PROJ_ID);

    const prevSearchEl = findOne(el, '#ag-proj-search-input');
    const hadSearchFocus = prevSearchEl && document.activeElement === prevSearchEl;
    const selStart = hadSearchFocus ? prevSearchEl.selectionStart : null;

    setChildren(el, buildProjectsGridView({ allProjects, FEAT, RECENT_MORE_SVG, formatProjectTimeAgo }));

    const searchInput = findOne(el, '#ag-proj-search-input');
    if (searchInput) {
      if (hadSearchFocus) {
        searchInput.focus();
        if (isNumeric(selStart)) { try { searchInput.setSelectionRange(selStart, selStart); } catch {} }
      }
      bindEvent(searchInput, 'input', () => {
        pState.projectsSearchQuery = searchInput.value || '';
        renderProjectsView();
      });
    }

    const sortBtn = findOne(el, '[data-ag-proj-sort]');
    if (sortBtn) {
      bindEvent(sortBtn, 'click', () => {
        pState.projectsSortMode =
          pState.projectsSortMode === 'recent' ? 'usage' : pState.projectsSortMode === 'usage' ? 'name' : 'recent';
        renderProjectsView();
      });
    }

    const newBtn = findOne(el, '[data-ag-proj-new]');
    if (newBtn) { bindEvent(newBtn, 'click', () => triggerNativeNewProject()); }

    const byId = new Map(allProjects.map((p) => [p.id, p]));
    const enterProject = (proj) => enterProjectWorkspace(proj);

    findAll(el, '.ag-proj-card').forEach((card) => {
      const proj = byId.get(readAttr(card, ATTR_AG_PROJ_ID));
      if (!proj) return;
      bindEvent(card, 'click', (e) => {
        if (nearest(e.target, SEL_AG_PROJ_MENU)) return;
        closeProjectActionMenu();
        enterProject(proj);
      });
      if (!proj.isBuiltin) {
        bindEvent(card, 'contextmenu', (e) => { stopEvent(e); openProjectActionMenu(proj, e.clientX, e.clientY); });
        const moreBtn = findOne(card, SEL_AG_PROJ_MENU);
        if (moreBtn) {
          bindEvent(moreBtn, 'click', (e) => {
            stopEvent(e);
            const r = rectOf(moreBtn);
            openProjectActionMenu(proj, Math.max(8, Math.round(r.right - 216)), Math.round(r.bottom + 6), moreBtn);
          });
        }
      }
      bindEvent(card, 'keydown', (e) => {
        if (e.key === 'Enter' && !(nearest(e.target, SEL_AG_PROJ_MENU))) {
          e.preventDefault();
          closeProjectActionMenu();
          enterProject(proj);
        }
      });
    });
    emitProjectsEvent(EVENT_PROJECTS_RENDERED);
    rt.scheduleSync?.(['composer'], false);
  }


  const onProjectsUsageUpdated = (e) => {
    if (rtState.disposed) return;
    const next = e?.detail?.byProject;
    if (!isRecord(next)) return;
    Object.assign(pState.projectsUsageMap, next);
    if (rtState.projectsViewOpen && !pState.activeProjectId && pState.projectsSortMode === 'usage') {
      renderProjectsView();
    }
  };
  let projectsUsageListenerBound = false;

  function openProjectsView(targetProjectId) {
    if (!projectsUsageListenerBound) {
      projectsUsageListenerBound = true;
      bindEvent(window, EVENT_PROJECTS_USAGE_UPDATED, onProjectsUsageUpdated);
    }
    rtState.projectsViewOpen = true;
    projectsOpenedPathname = asText(window.location && window.location.pathname);
    pState.activeProjectId = isString(targetProjectId) && targetProjectId ? targetProjectId : null;
    pState.projectChatSearchQuery = '';
    pState.projectSelectedFolderPath = '';
    pState.pdBreadcrumbMenuOpen = false;
    convTopbar.teardown();
    ensureProjectsSidebarObserver();
    const el = ensureProjectsViewEl();
    positionProjectsOverlay();
    writeAttr(el, ATTR_OPEN, 'true');
    renderProjectsView();
    updateProjectsNavActiveVisual();
    const nativeProjects = collectNativeProjects();
    refreshProjectsContexts(nativeProjects);
    worktreeUi.warmConvWorktreeMap(false);
    if (pState.activeProjectId) {
      const target = nativeProjects.find((p) => p.id === pState.activeProjectId);
      if (target && target.dirPath) {
        worktreeUi.warmRepoWorktrees(target.dirPath, { includeStats: true });
        fetchProjectWorkspaceStatus(target.dirPath);
      }
    }
  }

  function toggleProjectsView() {
    if (rtState.projectsViewOpen && pState.activeProjectId) {
      pState.activeProjectId = null;
      pState.projectChatSearchQuery = '';
      pState.pdBreadcrumbMenuOpen = false;
      pState.projectFolderDropdownOpen = false;
      pState.projectFolderSearch = '';
      pState.projectSelectedFolderPath = '';
      renderProjectsView();
    } else if (rtState.projectsViewOpen) { closeProjectsView(); } else { openProjectsView(); }
  }

  function refreshProjectsLanguageUi() {
    updateProjectsNavActiveVisual();
    convTopbar.sync();
    if (rtState.projectsViewOpen) renderProjectsView();
    if (pState.projectMenuState) renderProjectActionMenu();
    if (rtState.projectsModalState) {
      if (rtState.projectsModalState.kind === 'scheduled') renderProjectScheduledModal();
      else if (rtState.projectsModalState.kind === 'files') renderProjectFilesModal();
      else if (rtState.projectsModalState.kind === 'tasks') renderProjectTasksModal();
      else if (rtState.projectsModalState.kind === 'renameProject') renderRenameProjectModal();
      else renderProjectContextModal();
    }
  }

  function refreshProjectsViewIfOpen() { if (rtState.projectsViewOpen) renderProjectsView(); }

  function teardownProjectsWorkspace(opts = {}) {
    convTopbar.teardown();
    worktreeUi.teardown();
    closeProjectsView({ forceCloseAllModals: Boolean(opts.forceCloseAllModals) });
    if (projectsUsageListenerBound) {
      unbindEvent(window, EVENT_PROJECTS_USAGE_UPDATED, onProjectsUsageUpdated);
      projectsUsageListenerBound = false;
    }
    pState.pdCommitDetailMap = {};
    pState.pdCommitBusyKey = '';
    pState.projectsUsageMap = {};
    pState.projectMgmtSvcRef = null;
    pState.cascadeRpcSvcRef = null;
    pState.projectComposerMentions.clear();
    pState.projectComposerMedia.clear();
    pState.pdMentionCache.rulesByKey.clear();
    pState.pdMentionCache.pluginsByKey.clear();
    pState.optimisticallyDeletedProjectIds.clear();
    pState.optimisticallyArchivedProjectIds.clear();
    pState.optimisticProjectNames.clear();
    pState.projectsWorkspaceBusyDirs.clear();
    pState.projectChatSearchQuery = '';
    const btn = elementById(UI_AG_CLAUDE_PROJECTS_NAV_BTN);
    if (btn) btn.remove();
    if (pState.projectsViewEl) { pState.projectsViewEl.remove(); pState.projectsViewEl = null; }
    clearProjectsOverlayTimers();
    if (pState.projectsSidebarRo) {
      try { pState.projectsSidebarRo.disconnect(); } catch {}
      pState.projectsSidebarRo = null;
      pState.projectsSidebarRoTarget = null;
      pState.projectsSidebarRoTrack = null;
    }
    if (document.documentElement?.style?.getPropertyValue?.('--ag-win-top-bar') !== '') {
      document.documentElement?.style?.removeProperty?.('--ag-win-top-bar');
    }
    invalidateTopBarHeightCache();
    if (topBarListenersBound && hasWindow()) {
      unbindEvent(window, 'resize', invalidateTopBarHeightCache);
      unbindEvent(window, 'popstate', invalidateTopBarHeightCache);
      unbindEvent(window.visualViewport, 'resize', invalidateTopBarHeightCache);
      unbindEvent(document, 'fullscreenchange', invalidateTopBarHeightCache);
      topBarListenersBound = false;
    }
    if (pState.projectsDocListenerBound) {
      unbindEvent(document, 'click', onProjectsGlobalClick, true);
      unbindEvent(document, 'keydown', onProjectsGlobalKeyDown, true);
      unbindEvent(window, 'resize', positionProjectsOverlay);
      unbindEvent(window, 'popstate', onProjectsNavRouteChange);
      pState.projectsDocListenerBound = false;
    }
  }

  function onProjectsNavRouteChange() {
    if (rtState.projectsViewOpen) {
      const curPath = asText(window.location && window.location.pathname);
      const curSearch = asText(window.location && window.location.search);
      if (curPath !== projectsOpenedPathname || /(?:^|[?&])settingsOpen=true(?:&|$)/i.test(curSearch)) {
        closeProjectsView();
      }
    }
    convTopbar.sync();
  }

  function syncProjectsWorkspace() {
    if (!projectsUsageListenerBound) {
      projectsUsageListenerBound = true;
      bindEvent(window, EVENT_PROJECTS_USAGE_UPDATED, onProjectsUsageUpdated);
    }
    syncCustomizationsEnhancement();
    if (!FEAT.projects) {
      if (rtState.projectsViewOpen || pState.projectsViewEl || pState.projectsDocListenerBound || elementById(UI_AG_CLAUDE_PROJECTS_NAV_BTN)) {
        teardownProjectsWorkspace();
      }
      return;
    }
    ensureTopBarCacheListeners();
    syncWinTopBarCssVar(getCachedTopMenuBarHeight());
    if (rtState.projectsViewOpen) { onProjectsNavRouteChange(); }
    const allNow = collectNativeProjectStubs();
    if (!knownNativeProjectIds) {
      if (allNow.some((p) => p && !p.isBuiltin && p.id)) {
        knownNativeProjectIds = new Set(allNow.map((p) => p.id).filter(Boolean));
      }
    } else {
      for (const proj of allNow) {
        if (!proj || !proj.id || proj.isBuiltin || knownNativeProjectIds.has(proj.id)) continue;
        knownNativeProjectIds.add(proj.id);
        if (!pState.newProjectWatchCleanup && proj.dirPath && !pState.govOnboardingByProj?.[proj.dirPath]) {
          handleNewlyCreatedProject(proj, { navigateInOverlay: false });
        }
      }
    }
    convTopbar.sync();
    const autoBtn = pageElement(SEL_AUTOMATIONS_BUTTON);
    if (!autoBtn || !autoBtn.parentElement) return;
    let navBtn = elementById(UI_AG_CLAUDE_PROJECTS_NAV_BTN);
    if (!navBtn) {
      navBtn = newElement('button');
      navBtn.type = 'button';
      navBtn.id = UI_AG_CLAUDE_PROJECTS_NAV_BTN;
      writeAttr(navBtn, ATTR_TESTID, 'claude-projects-nav-button');
      writeAttr(navBtn, ATTR_AG_I18N_IGNORE, '1');
      navBtn.className = autoBtn.className;
      setChildren(
        navBtn,
        classSpan(h, 'shrink-0 flex items-center', null, renderIcon(SVG_CLAUDE_PROJECTS_ICON)),
        classSpan(h, 'truncate ag-proj-nav-label', null, L('项目', 'Projects'))
      );
      bindEvent(navBtn, 'click', (e) => { stopEvent(e); toggleProjectsView(); });
    }
    /* Keep positioned directly between Automations (`automations-button`) and Skills (`/customizations`) */
    if (navBtn.previousElementSibling !== autoBtn) { autoBtn.insertAdjacentElement('afterend', navBtn); }
    updateProjectsNavActiveVisual();
    if (!pState.projectsDocListenerBound) {
      pState.projectsDocListenerBound = true;
      bindEvent(document, 'click', onProjectsGlobalClick, true);
      bindEvent(document, 'keydown', onProjectsGlobalKeyDown, true);
      bindEvent(window, 'resize', positionProjectsOverlay);
      bindEvent(window, 'popstate', onProjectsNavRouteChange);
    }
    if (rtState.projectsViewOpen) { ensureProjectsSidebarObserver(); positionProjectsOverlay(); }
  }

  Object.assign(pHooks, {
    resolveProjectsStoreAndBindings,
    collectNativeProjects,
    decodeFileUriToPath,
    formatShortHomePath,
    formatProjectTimeAgo,
    saveProjectContextDelta,
    renderProjectsView,
    closeProjectsModal,
    showProjectsFloatingNotice,
    startNewChatInProject,
    appendDroppedMentionsToPdComposer,
    openProjectsView,
    onWorktreeMapChanged: () => { convTopbar.sync(); if (rtState.projectsViewOpen) renderProjectsView(); },
    syncConvProjectTopbar,
    getConversationBranchBadge: worktreeUi.getConversationBranchBadge,
  });

  const handoffLaunch = createHandoffLaunchHelper({ rtState, setComposerText: ctx.setComposerText, modelApi, activeReactFiber, getActiveCascadeId, decodeFileUriToPath, resolveProjectsStoreAndBindings, collectNativeProjects, startNewChatInProject, openConversationFromProject });

  function dispose() {
    pState.projectComposerDrafts.clear();
    detailView.dispose();
    if (projectsUsageListenerBound) {
      unbindEvent(window, EVENT_PROJECTS_USAGE_UPDATED, onProjectsUsageUpdated);
      projectsUsageListenerBound = false;
    }
    teardownProjectsWorkspace({ forceCloseAllModals: true });
    if (sharedModalEscBound) {
      unbindEvent(document, 'keydown', onSharedModalEscKeyDown, true);
      sharedModalEscBound = false;
    }
    const floatToast = elementById(UI_AG_PROJECTS_FLOAT_TOAST);
    if (floatToast) floatToast.remove();
    if (floatToastTimer) { clearTimeout(floatToastTimer); floatToastTimer = 0; }
    if (onboardingRetryTimer) { clearTimeout(onboardingRetryTimer); onboardingRetryTimer = 0; }
  }

  return {
    syncProjectsWorkspace,
    teardownProjectsWorkspace,
    appendDroppedMentionsToPdComposer,
    decodeFileUriToPath,
    formatShortHomePath,
    resolveProjectsStoreAndBindings,
    collectNativeProjects,
    openConversationFromProject,
    startNewChatInProjectById,
    syncConvProjectTopbar,
    showProjectsFloatingNotice,
    openProjectInstructionsModal,
    openProjectsView,
    closeProjectsView,
    triggerNativeNewProject,
    refreshProjectsLanguageUi,
    refreshProjectsViewIfOpen,
    ensureSharedModalEscBound,
    closeProjectsModal,
    loadConvWorktreeMap: worktreeUi.loadConvWorktreeMap,
    getConversationBranchBadge: worktreeUi.getConversationBranchBadge,
    ...handoffLaunch,
    dispose,
  };
}
