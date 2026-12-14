import { isArray, isRecord, trimText } from '../../studio/core/env.mjs';
import { dropAttr, elementById, nearest, pageElement, pageElements, writeAttr, ATTR_AG_CJK_SCALE, ATTR_AG_UX_LANG, ATTR_ARIA_EXPANDED, SEL_SETTINGS_SIDEBAR } from '../../studio/core/dom.mjs';
/* global ctx */
import { createMagaKernel } from '../../studio/core/kernel.mjs';
import { createDesktopMetrics } from '../../studio/core/metrics-bus.mjs';
import { registerStudio } from '../../studio/entry.mjs';
import { createCustomRuntime } from './core/runtime-ctx.mjs';
import { createModelApi } from './core/model-api.mjs';
import { createStepStreamModule } from './modules/step-stream.mjs';
import { createI18nModule } from './modules/i18n.mjs';
import { createInlineUndoModule } from './modules/inline-undo.mjs';
import { createMetricsQuotaModule } from './modules/metrics-quota.mjs';
import { createSidebarRecentsModule } from './modules/sidebar-recents.mjs';
import { createSidebarProjectsModule } from './modules/sidebar-projects.mjs';
import { createCustomizationsModule } from './modules/customizations.mjs';
import { createProjectsModule } from './modules/projects/index.mjs';
import { createOverviewPanelModule } from './modules/overview-panel.mjs';
import { createRemoteTapModule } from './modules/remote-tap.mjs';

function mountDesktop(context) {
  // Clean up a previous installation when upgrading a live tab.
  window.__agClaudeUxDispose?.();
  window.__agyStudio?.dispose?.();
  const rt = createCustomRuntime(context);
  const { FEAT, docRoot, state: rtState, scheduleSync, studioCssReady } = rt;
  const kernel = createMagaKernel({ syncTheme: context.syncPreset, onMutations: (records) => rt.i18n.handleMutations(records) });
  rt.kernel = kernel;
  rtState.hasDomInvalidator = true;

  if (!studioCssReady) {
    console.warn('[AGY Studio] Studio CSS missing or disabled (customCss=false); keeping native Antigravity UI.');
  }

  if (docRoot && rt.origDocLang !== 'zh-CN') { writeAttr(docRoot, 'lang', 'zh-CN'); }
  if (docRoot) {
    writeAttr(docRoot, ATTR_AG_UX_LANG, FEAT.i18n ? 'zh' : 'en');
    writeAttr(docRoot, ATTR_AG_CJK_SCALE, rt.getCjkScale());
  }

  const modelApi = createModelApi(rt);
  const stepStream = rt.stepStream = createStepStreamModule(rt);
  const i18n = rt.i18n = createI18nModule(rt);
  const inlineUndo = rt.inlineUndo = createInlineUndoModule(rt);
  const metricsQuota = rt.metricsQuota = createMetricsQuotaModule(rt);
  const sidebarRecents = rt.sidebarRecents = createSidebarRecentsModule(rt);
  const sidebarProjects = rt.sidebarProjects = createSidebarProjectsModule(rt);

  const customizations = rt.customizations = createCustomizationsModule(rt);
  const projects = rt.projects = createProjectsModule(rt, modelApi);
  const overviewPanel = rt.overviewPanel = createOverviewPanelModule(rt, metricsQuota);
  const remoteTap = createRemoteTapModule(rt, modelApi);

  function syncStepStream() {
    if (rtState.disposed) return;
    rtState.lastSyncTs = Date.now();
    if (!studioCssReady) return;
    stepStream.sync();
    metricsQuota.sync();
    sidebarRecents.syncSidebarEnhancements();
    projects.syncProjectsWorkspace();
    overviewPanel.syncOverviewPanel(false);
  }

  function syncByTopics(topicSetOrArray) {
    if (rtState.disposed) return;
    const topics =
      topicSetOrArray instanceof Set ? topicSetOrArray : new Set(isArray(topicSetOrArray) ? topicSetOrArray : ['all']);
    if (!topics.size || topics.has('all')) { syncStepStream(); return; }
    rtState.lastSyncTs = Date.now();
    if (!studioCssReady) return;
    const isRoute = topics.has('route');
    if (topics.has('stream')) { stepStream.sync(); } else if (topics.has('composer') || topics.has('metrics')) {
      stepStream.syncCustomDomFlags({ composerOnly: true });
    }
    if (topics.has('composer') || topics.has('metrics') || isRoute) { metricsQuota.sync(); }
    if (topics.has('sidebar') || isRoute) {
      sidebarRecents.syncSidebarEnhancements();
      projects.syncProjectsWorkspace();
    }
    if (topics.has('overview') || isRoute) { overviewPanel.syncOverviewPanel(false); }
  }

  function handleImmediateMutation(mutations) {
    if (rtState.disposed || !studioCssReady) return;
    let sawChildList = false;
    const childListTargets = [];
    for (let i = 0; i < mutations.length; i++) {
      const m = mutations[i];
      if (m.type === 'attributes') {
        const t = m.target;
        if (!t || !t.getAttribute) continue;
        if (m.attributeName === ATTR_ARIA_EXPANDED) { stepStream.handleAriaExpandedMutation(t); } else if (m.attributeName === 'class') {
          if (!rt.isOwnNode(t) && t.closest && nearest(t, rt.CLASS_WATCH_SEL)) {
            stepStream.invalidateCachesForNode(t);
          }
        }
      } else if (m.type === 'childList') {
        if (!rt.isOwnChildListMutation(m)) {
          sawChildList = true;
          if (m.target) { childListTargets.push(m.target); stepStream.invalidateCachesForNode(m.target); }
          if (m.addedNodes && m.addedNodes.length) {
            for (let j = 0; j < m.addedNodes.length; j++) {
              const added = m.addedNodes[j];
              if (added && added.nodeType === 1) { stepStream.reconcileToolGroupButtons(added); }
            }
          }
        }
      }
    }
    /* Synchronously translate & reconcile Settings in the microtask BEFORE Frame 0 paints */
    if (!sawChildList) return;
    const sidebar = pageElement(SEL_SETTINGS_SIDEBAR);
    const root = nearest(sidebar, '[role="dialog"], [data-split-root]') || sidebar?.parentElement;
    if (sidebar !== rt.settingsHost.getSidebarRef() ||
        (root && childListTargets.some((node) => root.contains(node) || node.contains(root)))) {
      if (root && FEAT.i18n) i18n.uxTranslateSubtree(root);
      rt.settingsHost.reconcileSettingsPanel();
    }
  }

  function prepareBody() {
    const staleThemeToggle = elementById('ag-claude-topbar-theme');
    if (staleThemeToggle) staleThemeToggle.remove();
    pageElements('[data-ag-todo-dock], [data-ag-todo-mount]').forEach((el) => el.remove());
    pageElements('[data-ag-todo-primary], [data-ag-todo-merged], [data-ag-todo-empty-wrap], [data-ag-todo-marker-line]')
      .forEach((el) => {
        dropAttr(el, 'data-ag-todo-primary');
        dropAttr(el, 'data-ag-todo-merged');
        dropAttr(el, 'data-ag-todo-empty-wrap');
        dropAttr(el, 'data-ag-todo-marker-line');
      });
    i18n.applyUiI18nState(FEAT.i18n);
  }

  let disposeStudio;
  function dispose() {
    if (rtState.disposed) return;
    rtState.disposed = true;
    window.__ag_custom_js_mounted = false;
    rt.metrics.dispose();
    kernel.dispose();
    disposeStudio?.();
    rt.cleanupPendingAsync();

    inlineUndo.dispose();
    sidebarProjects.dispose();
    sidebarRecents.dispose();
    customizations.dispose();
    projects.dispose();
    overviewPanel.dispose();
    remoteTap.dispose();
    metricsQuota.dispose();
    stepStream.dispose();
    modelApi.dispose();
    i18n.dispose();

    if (window.__t?.dispose === dispose) delete window.__t;
    if (window.__agyStudio?.dispose === dispose) window.__agyStudio = null;
  }

  rt.metrics = createDesktopMetrics(rt);
  window.__agyStudio = Object.freeze({
    get settings() { return rt.settings; },
    studioCssReady,
    version: context.version || 'agy-studio',
    kernel,
    isUsingKernel: () => !rtState.disposed && kernel.getStats().observerCount === 1,
    dispose,
    renderMetrics: rt.metrics.render,
    checkRoute: rt.metrics.checkRoute,
    ensureMetricsPill: rt.metrics.ensurePill,
    getState() {
      const modules = Object.create(null);
      for (const [modKey, featKey] of Object.entries(rt.BRIDGED_MOD_FEAT_MAP)) {
        modules[modKey] = Boolean(FEAT[featKey]);
      }
      return { modules, cjkFontScale: rt.getCjkScale() };
    },
    setModule(modKey, nextBool) {
      const featKey = rt.BRIDGED_MOD_FEAT_MAP[modKey];
      if (!featKey) return false;
      rt.setModuleOverride(modKey, featKey, Boolean(nextBool));
      return true;
    },
    setCjkScale(rawScale) {
      rt.setCjkScaleOverride(rawScale);
      return rt.getCjkScale();
    },
    getExecutorBaseIds: modelApi.getExecutorBaseIds,
    getProjectModelSelector: modelApi.discoverModelSelectorApi,
    getOrchestratorPrefModel: modelApi.getOrchestratorPrefModel,
    triggerConversationCompact: metricsQuota.triggerConversationCompact,
    detectCompactStatus: metricsQuota.detectCompactStatus,
    openConversationFromProject: projects.openConversationFromProject,
    openProject: (id) => projects.openProjectsView(id || null),
    startNewChatInProjectById: projects.startNewChatInProjectById,
    resolveActiveConversationContext: projects.resolveActiveConversationContext,
    launchMilestoneHandoffChat: projects.launchMilestoneHandoffChat,
    showProjectsFloatingNotice: projects.showProjectsFloatingNotice,
    renameConversation(cid, title) {
      const cleanId = trimText(cid);
      const cleanTitle = trimText(title).slice(0, 120);
      if (!cleanId || !cleanTitle) return Promise.resolve(false);
      return sidebarRecents.mutateRecentConversationAnnotation(
        cleanId,
        { title: cleanTitle },
        sidebarRecents.findSidebarBindings()
      );
    },
    archiveConversation(cid, archived = true) {
      const cleanId = trimText(cid);
      if (!cleanId) return Promise.resolve(false);
      return sidebarRecents.mutateRecentConversationAnnotation(
        cleanId,
        { archived: Boolean(archived) },
        sidebarRecents.findSidebarBindings()
      );
    },
    getConversationInfo(cid) {
      const cleanId = trimText(cid);
      if (!cleanId) return { storeReady: false, exists: false, archived: false, title: '', customTitle: '' };
      const bindings = sidebarRecents.findSidebarBindings?.();
      const summaries = bindings?.store?.getState?.()?.trajectorySummaries?.summaries;
      if (!isRecord(summaries)) {
        return { storeReady: false, exists: false, archived: false, title: '', customTitle: '' };
      }
      const sum = summaries[cleanId];
      if (!sum) return { storeReady: true, exists: false, archived: false, title: '', customTitle: '' };
      const customTitle = trimText(sum?.annotations?.title);
      const summaryTitle = trimText(sum?.summary);
      return {
        storeReady: true,
        exists: true,
        archived: Boolean(sum?.annotations?.archived),
        title: customTitle || summaryTitle,
        customTitle,
      };
    },
  });
  context.onCleanup?.(dispose);
  try {
    prepareBody();
    kernel.registerImmediateMutationHandler(handleImmediateMutation);
    kernel.register({ id: 'custom-ux', topics: ['all'], write: ({ topics }) => syncByTopics(topics) });
    if (studioCssReady) disposeStudio = registerStudio(rt, window.__agyStudio);
    rt.metrics.start();
    kernel.start();
    if (document.hidden) { syncStepStream(); rt.settingsHost?.reconcileSettingsPanel(); }
    window.__ag_custom_js_mounted = true;
    if (window.__AG_ENABLE_TEST_HOOKS__) {
      window.__t = {
        scheduleSync, syncStepStream: () => kernel.flush(true), dispose,
        parseAndSlimMetricsPayload: metricsQuota.parseAndSlimMetricsPayload,
        cacheTierForRate: metricsQuota.cacheTierForRate,
        detectCompactStatus: metricsQuota.detectCompactStatus,
        triggerConversationCompact: metricsQuota.triggerConversationCompact,
      };
    }
  } catch (error) {
    dispose();
    throw error;
  }
}

mountDesktop(typeof ctx === 'undefined' ? {} : ctx || {});
