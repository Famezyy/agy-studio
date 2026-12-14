/**
 * AGY Studio Unified Settings UI (Stacked L1 -> L2 -> L3 Drill-down):
 * 1. Overview top-bar gear trigger (#agy-maga-settings-trigger) -> right drawer (#agy-maga-settings-drawer).
 * 2. Embedded pane inside Antigravity Settings (#ag-claude-ux-settings-nav / #ag-claude-ux-settings-panel).
 */

import { setChildren, iconChevronDown16 } from '../../user/src/core/dom-svg.mjs';
import { markOwn, setAttr, setLeafText } from '../core/dom.mjs';
import { getActiveRouteCid, isZhUi } from '../core/env.mjs';
import { domSignature, h } from '../shared/dom-kit.mjs';
import { DRAWER_ID, NAV_WRAP_ID, PANEL_ID, ROOT_ID, STUDIO_BRAND_NAME, TRIGGER_ID, buildDefaultPreviewSelectionMap, computeSettingsDrawerTopInset, createGearIcon } from './settings/constants.mjs';
import { bindSettingsRootEvents, clearSensitiveSettingsDrafts, loadAiSuggestionsConfigIfNeeded, loadAppearancePresetsIfNeeded, loadCodexStatusIfNeeded, loadGitWorkflowStatusIfNeeded, loadRemoteControlStatusIfNeeded, loadStudioVersionInfoIfNeeded, loadWorkingGuidelinesIfNeeded, stopUpdateStatusPolling } from './settings/events.mjs';
import { createFxPreviewController } from './settings/preview.mjs';
import { applyToastAria, buildBreadcrumbTrail, dismissSettingsPopovers, resolveSettingsScrollEl, restoreDrawerFocus, restoreSettingsScroll, setDrawerAccessibility } from './settings/ui-primitives.mjs';
import { getViewMeta, renderSettingsHeader, renderSettingsViewBody } from './settings/views.mjs';

export function createStudioSettingsRuntime({
  runtime,
  studioPrefs,
  appearance = null,
  mountEffortBar,
  mountOrchestratorSwitch,
  motionThemes,
  shadowCss = '',
  labelsByLang = null,
} = {}) {
  const nativeHost = runtime ? createSettingsHostModule(runtime) : null;
  if (runtime) runtime.settingsHost = nativeHost;
  let disposed = false, drawerEl = null, drawerOpen = false;
  let restoreOverviewOnClose = false, restoreRouteCid = '';
  let restoreTimer = 0, openRaf = 0, lastDrawerTopPx = -1;
  let lastRoutePath = typeof location === 'object' ? String(location.pathname || '') : '';
  const mkHost = () => ({ stack: [{ view: 'l1' }], navDir: '', toastTimer: 0, toastVisible: false, toastText: '', toastTone: 'ok', lastFocus: null });
  const hosts = { drawer: mkHost(), page: mkHost() };

  const state = {
    autonomyAdvancedOpen: false, resetArmed: false, updateArmed: false,
    updateVersionInfo: null, updateCheck: null, updateJob: null,
    fxStudioTab: 'capsule', fxPreviewModel: 'Gemini 4 Neon', fxPreviewActiveModel: 'Gemini 4 Neon',
    fxPreviewSelectedByModel: buildDefaultPreviewSelectionMap(studioPrefs?.get?.()?.defaultTierByFamily),
    fxPreviewOrchOn: true,
    aiSuggestionsCfg: null, aiSuggestionsLoading: false, aiSuggestionsTestStatus: null,
    gitWorkflowStatus: null, gitWorkflowLoading: false, codexStatus: null, codexLoading: false,
    remoteStatus: null, remoteLoading: false, remotePairing: null,
    remoteDiagnostics: null, remoteDraft: null, remotePairRole: 'observe', remotePairTtl: 120,
    guidelinesData: null, guidelinesLoading: false, guidelinesBusy: false,
  };

  const isZh = () => isZhUi();
  const L = (zh, en) => (isZh() ? zh : en);
  const getActiveCid = () => getActiveRouteCid();
  const getOvToggleBtn = () => document.querySelector('button[data-testid="toggle-overview-panel"]');
  const getAuxToggleBtn = () => document.querySelector('button[data-testid="toggle-aux-sidebar"]');
  const isOverviewOpen = () => getOvToggleBtn()?.getAttribute('aria-pressed') === 'true';
  const isAuxOpen = () => getAuxToggleBtn()?.getAttribute('aria-expanded') === 'true';

  function dotColorSafe(name) {
    try {
      const c = typeof motionThemes === 'function' ? motionThemes().dotColorFor(name) : '';
      return c || '#7c5ce6';
    } catch {
      return '#7c5ce6';
    }
  }

  function prefersReducedMotion() {
    const ml = studioPrefs?.get?.()?.motionLevel || document.documentElement?.getAttribute?.('data-agy-motion');
    if (ml === 'reduced' || ml === 'off') return true;
    try {
      return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
    } catch {
      return false;
    }
  }

  function getActiveEmbeddedPanel() {
    const panel = document.getElementById(PANEL_ID);
    return panel && !panel.hidden ? panel : null;
  }

  const getActiveMode = () => (drawerOpen && drawerEl ? 'drawer' : getActiveEmbeddedPanel() ? 'page' : null);
  const getHostEl = (mode) => (mode === 'drawer' ? (drawerOpen ? drawerEl : null) : getActiveEmbeddedPanel());
  const getActiveContainer = () => {
    const mode = getActiveMode();
    const el = mode ? getHostEl(mode) : null;
    return el?.querySelector?.(`#${ROOT_ID}`) ? el : null;
  };
  let mountedPageRoot = null;
  const disposeRootEl = (root) => {
    if (!root) return;
    root.__agyMsDispose?.();
    root.__agyMsDispose = null;
    root.remove?.();
    if (root === mountedPageRoot) mountedPageRoot = null;
  };
  const unmountHostRoot = (hostEl) => { disposeRootEl(hostEl?.querySelector?.(`#${ROOT_ID}`)); };
  const clearTransientCredentials = () => {
    clearSensitiveSettingsDrafts(state, mountedPageRoot);
    if (drawerEl) clearSensitiveSettingsDrafts(null, drawerEl);
  };
  const disposeStalePageRoot = (activePanel = null) => {
    if (!mountedPageRoot) return false;
    if (activePanel && activePanel.contains(mountedPageRoot) && mountedPageRoot.isConnected) return false;
    clearTransientCredentials();
    disposeRootEl(mountedPageRoot);
    return true;
  };
  const dialogLabel = () => L('AGY Studio 设置', 'AGY Studio Settings');

  const fxController = createFxPreviewController({
    shadowCss, labelsByLang, mountEffortBar, mountOrchestratorSwitch,
    state, L, isZh, dotColorSafe, getActiveContainer,
  });

  function currentView(mode = getActiveMode() || 'drawer') {
    const s = hosts[mode].stack;
    return s[s.length - 1] || { view: 'l1' };
  }

  function pushView(view, meta = null, mode = getActiveMode() || 'drawer') {
    const host = hosts[mode];
    host.navDir = 'forward';
    state.resetArmed = state.updateArmed = false;
    host.stack.push(meta ? { view, meta } : { view });
    renderHost(mode, false);
  }

  function popView(mode = getActiveMode() || 'drawer') {
    const host = hosts[mode];
    if (host.stack.length <= 1) return false;
    host.navDir = 'back';
    state.resetArmed = state.updateArmed = false;
    const popped = host.stack.pop();
    if (popped?.view === 'workspace-ai-suggestions' || popped?.view === 'models-codex') clearTransientCredentials();
    renderHost(mode, false);
    return true;
  }

  function flashToast(msgZh, msgEn, tone = 'ok', mode = getActiveMode() || 'drawer') {
    const host = hosts[mode];
    host.toastText = L(msgZh, msgEn);
    host.toastTone = tone;
    host.toastVisible = true;
    const toastEl = getHostEl(mode)?.querySelector('.agy-ms-toast');
    if (toastEl) {
      applyToastAria(toastEl);
      toastEl.textContent = host.toastText;
      toastEl.setAttribute('data-tone', tone);
      toastEl.setAttribute('data-visible', '1');
    }
    if (host.toastTimer) clearTimeout(host.toastTimer);
    host.toastTimer = setTimeout(() => {
      host.toastTimer = 0;
      host.toastVisible = false;
      getHostEl(mode)?.querySelector('.agy-ms-toast')?.setAttribute('data-visible', '0');
    }, 1500);
  }

  /* ---- Drawer Lifecycle ---- */

  function ensureDrawerEl() {
    if (drawerEl && drawerEl.isConnected) return drawerEl;
    drawerEl = document.getElementById(DRAWER_ID);
    if (!drawerEl) {
      drawerEl = document.createElement('aside');
      drawerEl.id = DRAWER_ID;
      markOwn(drawerEl);
      drawerEl.setAttribute('role', 'dialog');
      drawerEl.setAttribute('aria-modal', 'false');
      drawerEl.setAttribute('data-ag-i18n-ignore', '1');
      drawerEl.setAttribute('data-no-drag', '');
      setDrawerAccessibility(drawerEl, !drawerOpen, dialogLabel());
      lastDrawerTopPx = -1;
      document.body.appendChild(drawerEl);
    } else {
      markOwn(drawerEl);
      setDrawerAccessibility(drawerEl, !drawerOpen, dialogLabel());
    }
    return drawerEl;
  }

  function updateTriggerState() {
    const btn = document.getElementById(TRIGGER_ID);
    if (!btn) return;
    setAttr(btn, 'aria-expanded', drawerOpen ? 'true' : 'false');
    const lbl = dialogLabel();
    setAttr(btn, 'aria-label', lbl);
    if (btn.title !== lbl) btn.title = lbl;
  }

  function applyDrawerTopInset(el, topPx) {
    if (!el || !Number.isFinite(topPx) || topPx === lastDrawerTopPx) return;
    lastDrawerTopPx = topPx;
    el.style?.setProperty?.('--agy-drawer-top', `${topPx}px`);
  }

  const S_OPEN = 'data-agy-maga-settings-open';
  const hasOpen = (e) => Boolean(e?.hasAttribute?.(S_OPEN));
  const syncOpen = (on) => {
    const b = document.body, d = document.documentElement;
    on ? b?.setAttribute?.(S_OPEN, '1') : b?.removeAttribute?.(S_OPEN);
    if (hasOpen(d)) d.removeAttribute(S_OPEN);
  };
  const clrRaf = () => { if (openRaf && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(openRaf); openRaf = 0; } };
  function openDrawer(initialView = null, opts = null) {
    if (disposed) return;
    const targetView = typeof initialView === 'string' && initialView && initialView !== 'l1' ? initialView : '';
    const nextRepoOverride = typeof opts?.repoRoot === 'string' ? opts.repoRoot.trim() : '';
    state.guidelinesRepoOverride = targetView === 'working-guidelines' ? nextRepoOverride : '';
    if (drawerOpen) {
      if (targetView) {
        hosts.drawer.stack = [{ view: 'l1' }, { view: targetView }];
        hosts.drawer.navDir = 'forward';
        if (targetView === 'working-guidelines') state._guidelinesLoadedKey = '';
        if (drawerEl) renderInto(drawerEl, 'drawer', false);
      }
      return;
    }
    const ovBtn = getOvToggleBtn(), auxBtn = getAuxToggleBtn();
    const topInset = computeSettingsDrawerTopInset(ovBtn, auxBtn);
    const wasExisting = Boolean((drawerEl && drawerEl.isConnected) || document.getElementById(DRAWER_ID));
    const prevActive = document.activeElement;
    hosts.drawer.lastFocus = prevActive && typeof prevActive.focus === 'function' && !drawerEl?.contains?.(prevActive) ? prevActive : null;
    dismissSettingsPopovers(DRAWER_ID);
    if (restoreTimer) { clearTimeout(restoreTimer); restoreTimer = 0; }
    clrRaf();
    restoreOverviewOnClose = isOverviewOpen();
    restoreRouteCid = getActiveCid();
    syncOpen(true);
    if (isAuxOpen()) { try { auxBtn?.click?.(); } catch {} }
    if (restoreOverviewOnClose) { try { ovBtn?.click?.(); } catch {} }
    drawerOpen = true;
    hosts.drawer.stack = targetView ? [{ view: 'l1' }, { view: targetView }] : [{ view: 'l1' }];
    hosts.drawer.navDir = '';
    state.autonomyAdvancedOpen = state.resetArmed = state.updateArmed = false;
    state._guidelinesLoadedKey = '';
    disposeStalePageRoot(null);
    clearTransientCredentials();
    unmountHostRoot(document.getElementById(PANEL_ID));
    const el = ensureDrawerEl();
    setDrawerAccessibility(el, false, dialogLabel());
    applyDrawerTopInset(el, topInset);
    renderInto(el, 'drawer', false);
    if (!wasExisting && !prefersReducedMotion() && typeof requestAnimationFrame === 'function') {
      openRaf = requestAnimationFrame(() => {
        openRaf = 0;
        if (!disposed && drawerOpen && drawerEl === el) el.setAttribute('data-open', '1');
      });
    } else {
      el.setAttribute('data-open', '1');
    }
    updateTriggerState();
  }

  function closeDrawer({ restore = true } = {}) {
    if (!drawerOpen && !hasOpen(document.body) && !hasOpen(document.documentElement)) return;
    const shouldRestore = restore && restoreOverviewOnClose && restoreRouteCid && restoreRouteCid === getActiveCid();
    const targetCid = restoreRouteCid;
    drawerOpen = false;
    restoreOverviewOnClose = false;
    restoreRouteCid = '';
    state.resetArmed = state.updateArmed = false;
    state.guidelinesRepoOverride = '';
    clearTransientCredentials();
    restoreDrawerFocus(drawerEl, hosts.drawer.lastFocus, TRIGGER_ID);
    hosts.drawer.lastFocus = null;
    updateTriggerState();
    fxController.disposeFxPreview();
    clrRaf();
    if (drawerEl) {
      drawerEl.removeAttribute('data-open');
      setDrawerAccessibility(drawerEl, true, dialogLabel());
    }

    const finish = () => {
      restoreTimer = 0;
      if (disposed || drawerOpen) return;
      unmountHostRoot(drawerEl);
      syncOpen(false);
      if (shouldRestore && targetCid === getActiveCid() && !isAuxOpen() && !isOverviewOpen()) {
        const ovBtn = getOvToggleBtn();
        if (ovBtn && !ovBtn.disabled) { try { ovBtn.click(); } catch {} }
      }
      const panel = getActiveEmbeddedPanel();
      if (panel) renderInto(panel, 'page', true);
    };

    if (restoreTimer) clearTimeout(restoreTimer);
    if (!restore || prefersReducedMotion()) finish();
    else restoreTimer = setTimeout(finish, 180);
  }

  function renderHost(mode, preserveScroll = true) {
    if (disposed || getActiveMode() !== mode) return;
    const el = getHostEl(mode);
    if (el) renderInto(el, mode, preserveScroll);
  }

  function renderActiveHost(preserveScroll = true) {
    const mode = getActiveMode();
    if (mode) renderHost(mode, preserveScroll);
  }

  function renderInto(hostEl, mode, preserveScroll = true) {
    if (!hostEl || disposed) return;
    const otherHost = mode === 'drawer' ? document.getElementById(PANEL_ID) : drawerEl || document.getElementById(DRAWER_ID);
    if (otherHost && otherHost !== hostEl) unmountHostRoot(otherHost);
    if (mode === 'page') disposeStalePageRoot(hostEl);
    let root = hostEl.querySelector(`#${ROOT_ID}`);
    if (!root) {
      root = document.createElement('div');
      root.id = ROOT_ID;
      markOwn(root);
      root.setAttribute('data-ms-root', '1');
      root.setAttribute('data-ms-host', mode);
      root.setAttribute('data-ag-i18n-ignore', '1');
      if (mode === 'drawer') hostEl.replaceChildren(root);
      else { setAttr(hostEl, 'data-agy-maga-host', '1'); hostEl.appendChild(root); }
      bindRootEvents(root, mode);
    } else {
      markOwn(root);
      setAttr(root, 'data-ms-root', '1');
      setAttr(root, 'data-ms-host', mode);
      if (mode === 'page') setAttr(hostEl, 'data-agy-maga-host', '1');
    }
    if (mode === 'page') mountedPageRoot = root;
    if (mode === 'drawer') setAttr(hostEl, 'aria-label', dialogLabel());
    const prevScrollEl = preserveScroll ? resolveSettingsScrollEl(hostEl, root, mode) : null;
    const prevScrollTop = prevScrollEl ? prevScrollEl.scrollTop : 0;
    const nextRootClass = mode === 'drawer' ? 'is-drawer' : 'is-page';
    if (root.className !== nextRootClass) root.className = nextRootClass;

    const host = hosts[mode];
    const p = studioPrefs.get(), base = studioPrefs.getBaseState(), catalog = studioPrefs.getModelCatalog();
    const cur = currentView(mode);
    const onLoaded = () => renderActiveHost(true);
    loadAiSuggestionsConfigIfNeeded(state, cur.view, onLoaded);
    loadGitWorkflowStatusIfNeeded(state, cur.view, onLoaded);
    loadRemoteControlStatusIfNeeded(state, cur.view, onLoaded);
    loadStudioVersionInfoIfNeeded(state, cur.view, onLoaded);
    loadCodexStatusIfNeeded(state, cur.view, onLoaded);
    loadAppearancePresetsIfNeeded(state, cur.view, appearance, onLoaded);
    loadWorkingGuidelinesIfNeeded(state, cur.view, onLoaded);
    const baseMeta = getViewMeta(cur.view, L);
    const meta = { title: cur.meta?.title || baseMeta.title, parent: buildBreadcrumbTrail(host.stack, getViewMeta, L) };
    const doc = root.ownerDocument;
    const viewCtx = { studioPrefs, appearance, state, L, renderCapsulePreview: fxController.renderCapsulePreview, doc };

    const wantsFx = cur.view === 'models-theme' && (p.showEffortBar || state.fxStudioTab !== 'capsule');
    const bodyContent = renderSettingsViewBody(cur.view, { p, base, catalog, state, viewCtx });
    const headerEl = renderSettingsHeader(meta, {
      canBack: host.stack.length > 1, mode,
      toastText: host.toastText, toastTone: host.toastTone, toastVisible: host.toastVisible, L, doc,
    });
    applyToastAria(headerEl.querySelector?.('.agy-ms-toast'));

    const dir = host.navDir;
    host.navDir = '';
    const bodyEl = h('div', { doc, className: 'agy-ms-body', 'data-nav-dir': dir || null }, bodyContent);

    const nextSig = `${domSignature(headerEl)}|${domSignature(bodyEl)}`;
    if (!dir && root.__agyLastSig === nextSig && root.querySelector('.agy-ms-body') && (!wantsFx || root.querySelector('.agy-ms-prev-fx-host [data-agy-fx-preview]'))) {
      return;
    }

    fxController.detachBeforeRebuild(wantsFx);
    root.__agyLastSig = nextSig;
    root.replaceChildren(headerEl, bodyEl);
    if (wantsFx) fxController.mountFxPreviewInto(root, '.agy-ms-prev-fx-host');
    restoreSettingsScroll(hostEl, bodyEl, prevScrollEl, prevScrollTop, mode, preserveScroll);
  }

  /* ---- Root Event Delegation ---- */

  function bindRootEvents(root, mode) {
    bindSettingsRootEvents(root, {
      studioPrefs, appearance, state, closeDrawer,
      pushView: (view, meta = null) => pushView(view, meta, mode),
      popView: () => popView(mode),
      renderActiveHost: (preserve = true) => renderActiveHost(preserve),
      flashToast: (zh, en, tone = 'ok') => flashToast(zh, en, tone, mode),
    });
  }

  /* ---- Host Mounting & Native Event Integration ---- */

  function syncOverviewTrigger() {
    const ov = document.querySelector('[data-testid="overview-panel"]');
    const customizeBtn = ov?.querySelector('button[data-testid="overview-panel-customize-trigger"]');
    const rightGroup = customizeBtn?.parentElement;
    if (!rightGroup) return;

    let btn = document.getElementById(TRIGGER_ID);
    if (!btn) {
      btn = document.createElement('button');
      btn.id = TRIGGER_ID;
      btn.type = 'button';
      markOwn(btn);
      btn.setAttribute('data-ag-i18n-ignore', '1');
      btn.setAttribute('data-no-drag', '');
      btn.replaceChildren(createGearIcon(document));
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (drawerOpen) closeDrawer({ restore: true });
        else openDrawer();
      });
    } else {
      markOwn(btn);
    }
    if (btn.parentElement !== rightGroup || btn.nextElementSibling !== customizeBtn) {
      rightGroup.insertBefore(btn, customizeBtn);
    }
    updateTriggerState();
  }

  function syncNativeSettingsHost() {
    const navWrap = document.getElementById(NAV_WRAP_ID);
    const navBtn = navWrap?.querySelector('button');
    if (navBtn) {
      const span = navBtn.querySelector('span');
      if (span) setLeafText(span, STUDIO_BRAND_NAME);
      setAttr(navBtn, 'aria-label', L('AGY Studio 设置', 'AGY Studio Settings'));
      if (!navBtn.__agyMagaBound) {
        navBtn.__agyMagaBound = true;
        navBtn.addEventListener('click', () => {
          if (drawerOpen) closeDrawer({ restore: false });
          requestAnimationFrame(() => syncNativeSettingsHost());
        });
      }
    }

    if (drawerOpen) return;
    const panel = getActiveEmbeddedPanel();
    disposeStalePageRoot(panel);
    if (panel) {
      renderInto(panel, 'page', true);
    } else {
      const rawPanel = document.getElementById(PANEL_ID);
      if (rawPanel?.querySelector?.(`#${ROOT_ID}`)) {
        clearTransientCredentials();
        unmountHostRoot(rawPanel);
      }
    }
  }

  const onDocKeyDown = (e) => {
    if (e.key !== 'Escape') return;
    if (drawerOpen) {
      e.preventDefault();
      e.stopPropagation();
      if (!popView('drawer')) closeDrawer({ restore: true });
      return;
    }
    const panel = getActiveEmbeddedPanel();
    if (panel && hosts.page.stack.length > 1) {
      const activeEl = document.activeElement;
      const inPage = panel.contains(e.target) || (activeEl && panel.contains(activeEl)) || !activeEl || activeEl === document.body;
      if (inPage) {
        e.preventDefault();
        e.stopPropagation();
        popView('page');
      }
    }
  };

  const onDocClickCapture = (e) => {
    if (!drawerOpen) return;
    if (drawerEl?.contains(e.target)) return;
    if (e.target?.closest?.(`#${TRIGGER_ID}`)) return;
    const toggleHit = e.target?.closest?.('button[data-testid="toggle-overview-panel"], button[data-testid="toggle-aux-sidebar"]');
    if (toggleHit) {
      closeDrawer({ restore: false });
    }
  };

  const onGuidelinesUpdated = () => {
    if (disposed) return;
    const mode = getActiveMode();
    if (mode && currentView(mode)?.view === 'working-guidelines') {
      state._guidelinesLoadedKey = '';
      loadWorkingGuidelinesIfNeeded(state, 'working-guidelines', () => renderActiveHost(true), { force: true });
    }
  };
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('agy:guidelines-updated', onGuidelinesUpdated);
  }
  document.addEventListener('keydown', onDocKeyDown, true);
  document.addEventListener('click', onDocClickCapture, true);

  const offPrefsSub = studioPrefs?.subscribe?.(() => {
    if (disposed) return;
    updateTriggerState();
    renderActiveHost(true);
  });

  function read(snapshot = null) {
    if (disposed) return null;
    const curPath = snapshot ? snapshot.pathname : String(location.pathname || '');
    const ov = snapshot ? snapshot.ovPanel : document.querySelector('[data-testid="overview-panel"]');
    const customizeBtn = ov?.querySelector?.('button[data-testid="overview-panel-customize-trigger"]') || null;
    const navWrap = document.getElementById(NAV_WRAP_ID);
    const activePanel = getActiveEmbeddedPanel();
    const stalePanelRoot = Boolean(mountedPageRoot && (!activePanel || !activePanel.contains(mountedPageRoot) || !mountedPageRoot.isConnected)) || (!activePanel && Boolean(document.getElementById(PANEL_ID)?.querySelector?.(`#${ROOT_ID}`)));
    const drawerTopPx = drawerOpen && drawerEl ? computeSettingsDrawerTopInset(getOvToggleBtn(), getAuxToggleBtn()) : -1;
    return { curPath, customizeBtn, navWrap, activePanel, stalePanelRoot, drawerTopPx };
  }

  function write(snapshot = null, planArg = undefined) {
    if (disposed) return;
    const plan = planArg !== undefined ? planArg : read(snapshot);
    if (!plan) return;
    if (plan.curPath !== lastRoutePath) {
      lastRoutePath = plan.curPath;
      if (drawerOpen) closeDrawer({ restore: false });
    }
    if (drawerOpen && drawerEl && plan.drawerTopPx >= 0) applyDrawerTopInset(drawerEl, plan.drawerTopPx);
    if (plan.customizeBtn) syncOverviewTrigger();
    nativeHost?.reconcileSettingsPanel();
    if (nativeHost?.getSidebarRef() || plan.navWrap || plan.activePanel || plan.stalePanelRoot) syncNativeSettingsHost();
  }

  function sync() {
    if (disposed) return;
    write(null, read(null));
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    offPrefsSub?.();
    fxController.disposeFxPreview();
    if (restoreTimer) clearTimeout(restoreTimer);
    clrRaf();
    lastDrawerTopPx = -1;
    if (hosts.drawer.toastTimer) clearTimeout(hosts.drawer.toastTimer);
    if (hosts.page.toastTimer) clearTimeout(hosts.page.toastTimer);
    clearTransientCredentials();
    stopUpdateStatusPolling(state);
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('agy:guidelines-updated', onGuidelinesUpdated);
    }
    document.removeEventListener('keydown', onDocKeyDown, true);
    document.removeEventListener('click', onDocClickCapture, true);
    syncOpen(false);
    document.getElementById(TRIGGER_ID)?.remove();
    const drawer = drawerEl || document.getElementById(DRAWER_ID);
    drawer?.querySelector?.(`#${ROOT_ID}`)?.__agyMsDispose?.();
    drawer?.__agyMsDispose?.();
    drawer?.remove();
    const panel = document.getElementById(PANEL_ID);
    disposeRootEl(mountedPageRoot);
    if (panel) { panel.removeAttribute('data-agy-maga-host'); unmountHostRoot(panel); panel.__agyMsDispose?.(); }
    nativeHost?.detachSettingsPanel();
  }

  const api = {
    topics: ['settings', 'overview', 'route', 'prefs'],
    openDrawer, closeDrawer, pushView, popView, read, write, sync, dispose,
    isDrawerOpen: () => drawerOpen,
  };
  return api;
}

export function createSettingsHostModule(rt) {
  const { FEAT, L, state: rtState, setLeafText } = rt;

  let settingsSidebarRef = null;
  let settingsRightRef = null;
  let settingsNavWrap = null;
  let settingsNavBtn = null;
  let settingsPanelEl = null;
  let settingsStatsOpen = false;
  let settingsStatsProjOpen = false;
  let settingsStatsUnlinkedOpen = false;
  let settingsStatsBtnWrap = null;

  function cleanupSettingsStatsGroup(sb) {
    if (settingsStatsBtnWrap && settingsStatsBtnWrap.parentNode) settingsStatsBtnWrap.remove();
    settingsStatsBtnWrap = null;
    const root = sb || null;
    if (!root) return;
    root.removeAttribute('data-ag-stats-ready');
    root.querySelectorAll('.ag-settings-subhdr-chev').forEach((el) => el.remove());
    root
      .querySelectorAll(
        '[data-ag-stats-hidden], [data-ag-stats-subhdr], [data-ag-stats-list], [data-ag-stats-open], [data-ag-stats-active], [data-ag-stats-passthrough]'
      )
      .forEach((el) => {
        if (el.__agStatsHandlers) {
          el.removeEventListener('click', el.__agStatsHandlers.onClick);
          el.removeEventListener('keydown', el.__agStatsHandlers.onKeyDown);
          delete el.__agStatsHandlers;
        }
        delete el.__agStatsBound;
        el.removeAttribute('data-ag-stats-hidden');
        el.removeAttribute('data-ag-stats-subhdr');
        el.removeAttribute('data-ag-stats-list');
        el.removeAttribute('data-ag-stats-open');
        el.removeAttribute('data-ag-stats-active');
        el.removeAttribute('data-ag-stats-passthrough');
        el.removeAttribute('role');
        el.removeAttribute('tabindex');
        el.removeAttribute('aria-expanded');
      });
  }

  function syncSettingsStatsGroup(sb) {
    const sidebar = sb || settingsSidebarRef || document.querySelector('[data-testid="settings-sidebar"]');
    if (!sidebar || rtState.disposed) return;

    let projHdr = null;
    let projList = null;
    let unlinkedHdr = null;
    let unlinkedList = null;

    for (const h2 of sidebar.querySelectorAll('h2')) {
      const txt = (h2.textContent || '').trim();
      const wrap = h2.parentElement;
      if (!wrap || wrap === sidebar) continue;
      if (!projHdr && /^(Projects|项目)$/i.test(txt)) {
        wrap.removeAttribute('data-ag-stats-passthrough');
        projHdr = wrap;
        const next = wrap.nextElementSibling;
        if (next && !next.querySelector('h2')) {
          next.removeAttribute('data-ag-stats-passthrough');
          projList = next;
        }
      } else if (!unlinkedHdr && /^(Not in Project|Outside of Project|未关联项目)$/i.test(txt)) {
        wrap.removeAttribute('data-ag-stats-passthrough');
        unlinkedHdr = wrap;
        const next = wrap.nextElementSibling;
        if (next && !next.querySelector('h2')) {
          next.removeAttribute('data-ag-stats-passthrough');
          unlinkedList = next;
        }
      } else {
        wrap.setAttribute('data-ag-stats-passthrough', '1');
        const next = wrap.nextElementSibling;
        if (next && !next.querySelector('h2')) next.setAttribute('data-ag-stats-passthrough', '1');
      }
    }

    const firstAnchor = projHdr || unlinkedHdr;
    if (!firstAnchor || !firstAnchor.parentElement) {
      cleanupSettingsStatsGroup(sidebar);
      return;
    }
    if (sidebar.getAttribute('data-ag-stats-ready') !== '1') {
      sidebar.setAttribute('data-ag-stats-ready', '1');
    }

    const nativeNavBtn =
      sidebar.querySelector('button[data-testid="settings-nav-item-Browser"]') ||
      sidebar.querySelector('button[data-testid="settings-nav-item-Appearance"]') ||
      sidebar.querySelector('button[data-testid^="settings-nav-item-"]:not([data-testid="settings-nav-item-Stats"])');
    const navWrapCls = (nativeNavBtn && nativeNavBtn.parentElement && nativeNavBtn.parentElement.className) || 'relative group/nav-item mx-2';
    const navBtnCls = nativeNavBtn
      ? (nativeNavBtn.className || '').replace(/\bbg-sidebar-secondary\b/g, 'hover:bg-sidebar-muted')
      : '';

    if (!settingsStatsBtnWrap || !settingsStatsBtnWrap.isConnected || settingsStatsBtnWrap.parentElement !== firstAnchor.parentElement) {
      if (settingsStatsBtnWrap && settingsStatsBtnWrap.parentNode) settingsStatsBtnWrap.remove();
      const wrap = document.createElement('div');
      wrap.id = 'ag-settings-stats-wrap';
      wrap.setAttribute('data-ag-i18n-ignore', '1');
      wrap.className = navWrapCls;
      const toggleBtn = h(
        'button',
        {
          type: 'button',
          id: 'ag-settings-stats-toggle',
          'data-testid': 'settings-nav-item-Stats',
          className: `${navBtnCls} ag-settings-stats-toggle`,
          'aria-expanded': settingsStatsOpen ? 'true' : 'false',
        },
        h('span', { className: 'transition-colors select-none truncate flex-1 ag-settings-stats-lbl' }, L('统计', 'Stats')),
        h('span', { className: 'ag-settings-stats-chev', 'aria-hidden': 'true' }, iconChevronDown16(13, '1.5'))
      );
      toggleBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        settingsStatsOpen = !settingsStatsOpen;
        syncSettingsStatsGroup(sidebar);
      });
      setChildren(wrap, toggleBtn);
      firstAnchor.insertAdjacentElement('beforebegin', wrap);
      settingsStatsBtnWrap = wrap;
    }

    const claudePaneOpen = sidebar.hasAttribute('data-ag-claude-nav-open');
    const projHasActive = !claudePaneOpen && Boolean(projList && projList.querySelector('.bg-sidebar-secondary'));
    const unlinkedHasActive = !claudePaneOpen && Boolean(unlinkedList && unlinkedList.querySelector('.bg-sidebar-secondary'));

    const statsToggle = settingsStatsBtnWrap.querySelector('#ag-settings-stats-toggle');
    if (statsToggle) {
      statsToggle.setAttribute('aria-expanded', settingsStatsOpen ? 'true' : 'false');
      statsToggle.setAttribute('data-open', settingsStatsOpen ? 'true' : 'false');
      statsToggle.classList.toggle('bg-sidebar-secondary', !settingsStatsOpen && (projHasActive || unlinkedHasActive));
      const lbl = statsToggle.querySelector('.ag-settings-stats-lbl');
      if (lbl) setLeafText(lbl, L('统计', 'Stats'));
    }

    const bindSubHdr = (hdrEl, isOpen, hasActiveChild, onToggle) => {
      if (!hdrEl) return;
      hdrEl.setAttribute('data-ag-stats-subhdr', '1');
      hdrEl.setAttribute('data-ag-stats-open', isOpen ? 'true' : 'false');
      hdrEl.setAttribute('data-ag-stats-active', !isOpen && hasActiveChild ? 'true' : 'false');
      hdrEl.setAttribute('role', 'button');
      hdrEl.setAttribute('tabindex', '0');
      hdrEl.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
      if (!hdrEl.querySelector('.ag-settings-subhdr-chev')) {
        const chev = h(
          'span',
          { className: 'ag-settings-subhdr-chev', 'data-ag-i18n-ignore': '1', 'aria-hidden': 'true' },
          iconChevronDown16(13, '1.5')
        );
        hdrEl.appendChild(chev);
      }
      if (settingsStatsOpen) hdrEl.removeAttribute('data-ag-stats-hidden');
      else hdrEl.setAttribute('data-ag-stats-hidden', '1');
      if (!hdrEl.__agStatsBound) {
        hdrEl.__agStatsBound = true;
        const onClick = (e) => {
          if (e.target && e.target !== hdrEl && e.target.closest && e.target.closest('button, a, input, select')) {
            return;
          }
          e.preventDefault();
          e.stopPropagation();
          onToggle();
        };
        const onKeyDown = (e) => {
          if (e.target && e.target !== hdrEl && e.target.closest && e.target.closest('button, a, input, select')) {
            return;
          }
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            e.stopPropagation();
            onToggle();
          }
        };
        hdrEl.__agStatsHandlers = { onClick, onKeyDown };
        hdrEl.addEventListener('click', onClick);
        hdrEl.addEventListener('keydown', onKeyDown);
      }
    };

    bindSubHdr(projHdr, settingsStatsProjOpen, projHasActive, () => {
      settingsStatsProjOpen = !settingsStatsProjOpen;
      syncSettingsStatsGroup(sidebar);
    });
    if (projList) {
      projList.setAttribute('data-ag-stats-list', '1');
      if (settingsStatsOpen && settingsStatsProjOpen) projList.removeAttribute('data-ag-stats-hidden');
      else projList.setAttribute('data-ag-stats-hidden', '1');
    }

    bindSubHdr(unlinkedHdr, settingsStatsUnlinkedOpen, unlinkedHasActive, () => {
      settingsStatsUnlinkedOpen = !settingsStatsUnlinkedOpen;
      syncSettingsStatsGroup(sidebar);
    });
    if (unlinkedList) {
      unlinkedList.setAttribute('data-ag-stats-list', '1');
      if (settingsStatsOpen && settingsStatsUnlinkedOpen) unlinkedList.removeAttribute('data-ag-stats-hidden');
      else unlinkedList.setAttribute('data-ag-stats-hidden', '1');
    }
  }

  function closeClaudeUxSettingsPane() {
    if (settingsRightRef) settingsRightRef.removeAttribute('data-ag-claude-settings-open');
    if (settingsSidebarRef) settingsSidebarRef.removeAttribute('data-ag-claude-nav-open');
    if (settingsNavBtn) {
      settingsNavBtn.classList.remove('bg-sidebar-secondary');
      settingsNavBtn.removeAttribute('aria-current');
    }
    if (settingsPanelEl) settingsPanelEl.hidden = true;
  }

  function onNativeSettingsNavClick(e) {
    if (
      e.target &&
      e.target.closest &&
      !e.target.closest('#ag-claude-ux-settings-nav, #ag-settings-stats-wrap, [data-ag-stats-subhdr="1"]') &&
      e.target.closest('button')
    ) {
      closeClaudeUxSettingsPane();
      requestAnimationFrame(() => syncSettingsStatsGroup());
    }
  }

  function openClaudeUxSettingsPane() {
    if (!settingsSidebarRef || !settingsRightRef || !settingsNavBtn) return;
    settingsSidebarRef.setAttribute('data-ag-claude-nav-open', 'true');
    settingsRightRef.setAttribute('data-ag-claude-settings-open', 'true');
    settingsNavBtn.classList.add('bg-sidebar-secondary');
    settingsNavBtn.setAttribute('aria-current', 'page');
    syncSettingsStatsGroup(settingsSidebarRef);

    if (!settingsPanelEl || settingsPanelEl.parentElement !== settingsRightRef) {
      if (settingsPanelEl) settingsPanelEl.remove();
      const panel = document.createElement('div');
      panel.id = 'ag-claude-ux-settings-panel';
      panel.setAttribute('data-ag-i18n-ignore', '1');
      panel.setAttribute('role', 'region');
      settingsRightRef.appendChild(panel);
      settingsPanelEl = panel;
    }
    settingsPanelEl.setAttribute('aria-label', L('AGY Studio 设置', 'AGY Studio Settings'));
    settingsPanelEl.hidden = false;
    settingsRightRef.scrollTop = 0;
    rt.scheduleSync(['settings'], true);
  }

  function updateSettingsNavLabel() {
    if (settingsNavBtn) {
      setAttr(settingsNavBtn, 'aria-label', L('AGY Studio 设置', 'AGY Studio Settings'));
    }
    if (settingsPanelEl) {
      settingsPanelEl.setAttribute('aria-label', L('AGY Studio 设置', 'AGY Studio Settings'));
    }
  }

  function detachSettingsPanel() {
    closeClaudeUxSettingsPane();
    cleanupSettingsStatsGroup(settingsSidebarRef || document.querySelector('[data-testid="settings-sidebar"]'));
    if (settingsSidebarRef) {
      settingsSidebarRef.removeEventListener('click', onNativeSettingsNavClick, true);
    }
    if (settingsNavWrap && settingsNavWrap.parentNode) settingsNavWrap.remove();
    if (settingsPanelEl && settingsPanelEl.parentNode) settingsPanelEl.remove();
    settingsSidebarRef = null;
    settingsRightRef = null;
    settingsNavWrap = null;
    settingsNavBtn = null;
    settingsPanelEl = null;
  }

  function reconcileSettingsPanel() {
    if (rtState.disposed) return;
    const sb = document.querySelector('[data-testid="settings-sidebar"]');
    if (!sb) {
      if (settingsSidebarRef || settingsStatsBtnWrap) {
        settingsStatsOpen = false;
        settingsStatsProjOpen = false;
        settingsStatsUnlinkedOpen = false;
        detachSettingsPanel();
      }
      return;
    }
    if (settingsNavWrap && settingsNavWrap.isConnected && settingsSidebarRef === sb) {
      if (!settingsRightRef || !settingsRightRef.isConnected) {
        const splitRootLive =
          sb.closest('[data-split-root="true"], [data-split-root]') ||
          (sb.parentElement && sb.parentElement.parentElement && sb.parentElement.parentElement.parentElement);
        const rightOuterLive =
          splitRootLive && splitRootLive.children && splitRootLive.children.length >= 2
            ? splitRootLive.children[splitRootLive.children.length - 1]
            : null;
        const rightContentLive = (rightOuterLive && rightOuterLive.firstElementChild) || rightOuterLive;
        if (rightContentLive) settingsRightRef = rightContentLive;
      }
      syncSettingsStatsGroup(sb);
      return;
    }
    if (settingsSidebarRef && settingsSidebarRef !== sb) {
      detachSettingsPanel();
    }

    const anchorBtn =
      sb.querySelector('button[data-testid="settings-nav-item-Appearance"]') ||
      sb.querySelector('button[data-testid="settings-nav-item-General"]') ||
      sb.querySelector('button[data-testid^="settings-nav-item-"]:not([data-testid="settings-nav-item-Stats"])');
    const splitRoot =
      sb.closest('[data-split-root="true"], [data-split-root]') ||
      (sb.parentElement && sb.parentElement.parentElement && sb.parentElement.parentElement.parentElement);
    const rightOuter = splitRoot && splitRoot.children && splitRoot.children.length >= 2 ? splitRoot.children[splitRoot.children.length - 1] : null;
    const rightContent = (rightOuter && rightOuter.firstElementChild) || rightOuter;
    if (!anchorBtn || !anchorBtn.parentElement || !anchorBtn.parentElement.parentElement || !rightContent) {
      syncSettingsStatsGroup(sb);
      return;
    }

    settingsSidebarRef = sb;
    settingsRightRef = rightContent;
    const navWrap = document.createElement('div');
    navWrap.id = 'ag-claude-ux-settings-nav';
    navWrap.setAttribute('data-ag-i18n-ignore', '1');
    navWrap.className = anchorBtn.parentElement.className || 'relative group/nav-item mx-2';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('data-testid', 'settings-nav-item-ClaudeUX');
    btn.className = (anchorBtn.className || '').replace(/\bbg-sidebar-secondary\b/g, 'hover:bg-sidebar-muted');
    setChildren(btn, h('span', { className: 'truncate' }, STUDIO_BRAND_NAME));
    setAttr(btn, 'aria-label', L('AGY Studio 设置', 'AGY Studio Settings'));
    btn.addEventListener('click', () => openClaudeUxSettingsPane());
    navWrap.appendChild(btn);

    anchorBtn.parentElement.insertAdjacentElement('afterend', navWrap);
    sb.addEventListener('click', onNativeSettingsNavClick, true);
    settingsNavWrap = navWrap;
    settingsNavBtn = btn;
    syncSettingsStatsGroup(sb);
  }

  return {
    getSidebarRef: () => settingsSidebarRef,
    reconcileSettingsPanel,
    detachSettingsPanel,
    syncSettingsStatsGroup,
    updateSettingsNavLabel,
  };
}
