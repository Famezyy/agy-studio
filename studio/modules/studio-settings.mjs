/**
 * AGY Studio Unified Settings UI (Stacked L1 -> L2 -> L3 Drill-down):
 * 1. Overview top-bar gear trigger (#agy-maga-settings-trigger) -> right drawer (#agy-maga-settings-drawer).
 * 2. Embedded pane inside Antigravity Settings (#ag-claude-ux-settings-nav / #ag-claude-ux-settings-panel).
 */

import { markOwn, setAttr, setLeafText } from '../core/dom.mjs';
import { getActiveRouteCid, isZhUi } from '../core/env.mjs';
import { domSignature, h } from '../shared/dom-kit.mjs';
import { DRAWER_ID, NAV_WRAP_ID, PANEL_ID, ROOT_ID, STUDIO_BRAND_NAME, TRIGGER_ID, buildDefaultPreviewSelectionMap, computeSettingsDrawerTopInset, createGearIcon } from './settings/constants.mjs';
import { bindSettingsRootEvents, clearSensitiveSettingsDrafts, loadAiSuggestionsConfigIfNeeded, loadAppearancePresetsIfNeeded, loadCodexStatusIfNeeded, loadGitWorkflowStatusIfNeeded, loadRemoteControlStatusIfNeeded, loadStudioVersionInfoIfNeeded, loadWorkingGuidelinesIfNeeded, stopUpdateStatusPolling } from './settings/events.mjs';
import { createFxPreviewController } from './settings/preview.mjs';
import { applyToastAria, buildBreadcrumbTrail, dismissSettingsPopovers, resolveSettingsScrollEl, restoreDrawerFocus, restoreSettingsScroll, setDrawerAccessibility } from './settings/ui-primitives.mjs';
import { getViewMeta, renderSettingsHeader, renderSettingsViewBody } from './settings/views.mjs';

export function createStudioSettingsRuntime({
  studioPrefs,
  appearance = null,
  mountEffortBar,
  mountOrchestratorSwitch,
  motionThemes,
  shadowCss = '',
  labelsByLang = null,
} = {}) {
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
    if (plan.navWrap || plan.activePanel || plan.stalePanelRoot) syncNativeSettingsHost();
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
    if (typeof window === 'object' && window.__agyStudioSettings === api) window.__agyStudioSettings = null;
  }

  const api = {
    topics: ['settings', 'overview', 'route', 'prefs'],
    openDrawer, closeDrawer, pushView, popView, read, write, sync, dispose,
    isDrawerOpen: () => drawerOpen,
  };
  if (typeof window === 'object' && window) window.__agyStudioSettings = api;
  return api;
}
