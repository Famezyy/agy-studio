/**
 * Shared runtime context, feature state, async lifecycle & DOM primitives
 * for modular user/src/* runtime (compiled via esbuild to user/custom.js).
 */
import { rpcReady } from '../../../studio/core/ui-helpers.mjs';
import { dropAttr, elementById, hasAttr, nearest, pageElements, readAttr, writeAttr, ATTR_AG_CJK_SCALE, ATTR_AG_INLINE_STREAM, ATTR_AG_PINNED, SEL_AG_ORBIT_DOTS_AG_ELAPSED_TIMER, UI_AG_CLAUDE_CTX_RING, UI_AG_LIVE_METRICS_TOOLTIP } from '../../../studio/core/dom.mjs';
import { asText, hasDocument, isArray, isCallable } from '../../../studio/core/env.mjs';
import { desktopRpc } from '../../../studio/shared/rpc-client.mjs';

export function hasIndexKey(col, id) {
  if (!col || !id) return false;
  if (isCallable(col.has)) return col.has(id);
  if (isArray(col)) return col.includes(id);
  if (typeof col === 'object') return Object.prototype.hasOwnProperty.call(col, id);
  return false;
}

export function createCustomRuntime(ctxArg) {
  const CFG_ROOT = (ctxArg && (ctxArg.config || ctxArg)) || {};
  const MODS = (ctxArg && (ctxArg.modules || (ctxArg.config && ctxArg.config.modules))) || {};
  const CFG_UI_STATE =
    CFG_ROOT.uiState && typeof CFG_ROOT.uiState === 'object' && !isArray(CFG_ROOT.uiState) ? CFG_ROOT.uiState : {};
  const VALID_CJK_SCALES = ['94.5', '95', '100'];

  function normalizeCjkScale(v) {
    const s = String(v == null ? '' : v).trim().replace(/%$/, '');
    return VALID_CJK_SCALES.includes(s) ? s : null;
  }

  let currentCjkScale = normalizeCjkScale(CFG_ROOT.cjkFontScale) || '95';

  function resolveStudioCssReady() {
    if (Object.prototype.hasOwnProperty.call(MODS, 'customCss') && MODS.customCss === false) { return false; }
    if (ctxArg && isCallable(ctxArg.isStudioCssReady)) {
      try { return Boolean(ctxArg.isStudioCssReady()); } catch { return false; }
    }
    if (ctxArg && typeof ctxArg.studioCssReady === 'boolean') { return ctxArg.studioCssReady; }
    if (hasDocument() && isCallable(document.getElementById)) {
      const baseStyle = elementById('ag-custom-fonts');
      const customStyle = elementById('antigravity-user-custom-style');
      if (baseStyle || customStyle) {
        if (!customStyle || !customStyle.isConnected) return false;
        const text = asText(customStyle.textContent);
        return text.includes('--ag-studio-css-ready') || text.includes('/* === BEGIN AGY-STUDIO-CSS === */');
      }
    }
    return true;
  }

  const studioCssReady = resolveStudioCssReady();

  function effectiveModBool(key, defaultVal = true) {
    if (Object.prototype.hasOwnProperty.call(MODS, key)) { return Boolean(MODS[key]); }
    return defaultVal;
  }

  const FEAT = {
    i18n: effectiveModBool('i18n', false),
    stepUnfold: studioCssReady && effectiveModBool('claudeUxStepUnfold', true),
    collapseAnim: studioCssReady && effectiveModBool('claudeUxCollapseAnimation', true),
    runningTimer: studioCssReady && effectiveModBool('claudeUxRunningTimer', true),
    contextRing: studioCssReady && effectiveModBool('claudeUxContextRing', true),
    inlineUndo: studioCssReady && effectiveModBool('claudeUxInlineUndo', true),
    folderStatus: studioCssReady && effectiveModBool('claudeUxFolderStatus', true),
    recentSection: studioCssReady && effectiveModBool('claudeUxRecentSection', false),
    projects: studioCssReady && effectiveModBool('claudeUxProjects', true),
    hideSidebarProjects: studioCssReady && effectiveModBool('claudeUxHideSidebarProjects', false),
    customizations: studioCssReady && effectiveModBool('claudeUxCustomizations', true),
    codeFold: studioCssReady && effectiveModBool('claudeUxCodeFold', true),
    overviewPanel: studioCssReady && effectiveModBool('claudeUxOverviewPanel', true),
  };

  const L = (zh, en) => (FEAT.i18n ? zh : en);

  const navPlatform = typeof navigator !== 'undefined' && navigator ? asText(navigator.platform) : '';
  const platform =
    (ctxArg && ctxArg.boot && ctxArg.boot.platform) ||
    (/Win/i.test(navPlatform) ? 'win32' : /Linux/i.test(navPlatform) ? 'linux' : 'darwin');
  const FILE_MANAGER_ZH = platform === 'win32' ? '资源管理器' : platform === 'linux' ? '文件管理器' : '访达';
  const FILE_MANAGER_EN = platform === 'win32' ? 'Explorer' : platform === 'linux' ? 'Files' : 'Finder';

  const docRoot = hasDocument() ? document.documentElement : null;
  const origDocLang = docRoot ? readAttr(docRoot, 'lang') : null;
  const hadDocLang = docRoot ? hasAttr(docRoot, 'lang') : false;

  const pendingRafs = new Set();
  const pendingTimeouts = new Set();

  const state = {
    disposed: false,
    lastSyncTs: 0,
    // Shared cross-module runtime flags
    recentCollapsed: false,
    unifiedRecentCollapsed: false,
    recentLastSig: '',
    sidebarStoreRef: null,
    projectsViewOpen: false,
    projectsModalEl: null,
    projectsModalState: null,
    quotaDisplayMode: ctxArg?.studioPrefs?.quotaDisplayMode || 'used',
    quotaPopoverOpen: false,
    quotaFetchInFlight: false,
    lastForceQuotaFetchTs: 0,
    wasOvPaneGenerating: false,
    cachedUserTierName: '',
    cachedQuotaGroups: null,
    manualCompactPending: false,
    latestCtxState: { cascadeId: '', hasData: false, pct: 0, ratioText: '', isStaleCompacted: false },
    activeInlineEdit: null,
  };

  function frame(fn) {
    if (state.disposed) return 0;
    const id = requestAnimationFrame((ts) => { pendingRafs.delete(id); if (!state.disposed) fn(ts); });
    pendingRafs.add(id);
    return id;
  }

  function later(fn, ms) {
    if (state.disposed) return 0;
    const id = setTimeout(() => { pendingTimeouts.delete(id); if (!state.disposed) fn(); }, ms);
    pendingTimeouts.add(id);
    return id;
  }

  function cancelLater(id) {
    if (!id) return;
    clearTimeout(id);
    pendingTimeouts.delete(id);
  }

  function cleanupPendingAsync() {
    for (const id of pendingRafs) cancelAnimationFrame(id);
    pendingRafs.clear();
    for (const id of pendingTimeouts) clearTimeout(id);
    pendingTimeouts.clear();
  }

  function setLeafText(el, nextText) {
    if (!el) return;
    const str = String(nextText ?? '');
    const first = el.firstChild;
    if (first && first.nodeType === 3 && el.childNodes.length === 1) {
      if (first.nodeValue !== str) first.nodeValue = str;
      return;
    }
    if (el.textContent !== str) el.textContent = str;
  }

  function escapeHtml(str) {
    return asText(str) .replace(/&/g, '&amp;') .replace(/</g, '&lt;') .replace(/>/g, '&gt;') .replace(/"/g, '&quot;');
  }

  function syncAttrTargetSet(attr, desiredSet) {
    pageElements(`[${attr}]`).forEach((el) => { if (!desiredSet.has(el)) dropAttr(el, attr); });
    for (const el of desiredSet) {
      if (el && readAttr(el, attr) !== '1') writeAttr(el, attr, '1');
    }
  }

  const OWN_SEL =
    '[data-maga-own], .ag-collapse-ghost, .ag-orbit-dots, .ag-elapsed-timer, #ag-claude-ctx-ring, #ag-claude-quota-popover, .ag-claude-inline-editor, .ag-claude-folder-badges, #ag-claude-recent-section, #ag-claude-sidebar-projects, #ag-sbp-sort-menu, #ag-recent-row-menu, #ag-project-action-menu, #ag-claude-ux-settings-nav, #ag-claude-ux-settings-panel, #ag-settings-stats-wrap, .ag-settings-subhdr-chev, #ag-claude-projects-nav-btn, #ag-claude-projects-view, #ag-claude-project-modal, .ag-code-fold-toggle, .ag-code-fold-bar, .ag-leak-fold-bar, #ag-claude-ov-sections, [data-agy-picker-host="1"], #agy-capsule-picker-host, #agy-main-subagent-pill, #agy-subagent-menu, #agy-autonomy-pill, #agy-resume-pill, #agy-opus-gate-pill, #agy-opus-gate-menu, #agy-auto-compact-pill, #agy-anchors-pill, #agy-anchors-menu, #agy-step-plan-bar, [data-agy-sub-pill], #agy-ov-usage-card, #agy-conv-project-bar, #agy-conv-project-menu, #agy-wt-menu, #agy-usage-tooltip, #agy-maga-settings-trigger, #agy-maga-settings-drawer, #agy-maga-settings-root';
  const CLASS_WATCH_SEL =
    '[id="antigravity.agentSidePanelInputBox"], [data-testid="tool-group-collapsible"], [data-testid="worked-for-collapsible"], [data-testid="progress-updates-collapsible"], [data-testid="ephemeral-tool-status"]';

  function isOwnNode(n) {
    const el = n && (n.nodeType === 1 ? n : n.parentElement);
    return Boolean(el && el.closest && nearest(el, OWN_SEL));
  }

  function isOwnChildListMutation(m) {
    if (isOwnNode(m.target)) return true;
    const total = m.addedNodes.length + m.removedNodes.length;
    if (!total) return true;
    for (const n of m.addedNodes) if (!isOwnNode(n)) return false;
    for (const n of m.removedNodes) if (!isOwnNode(n)) return false;
    return true;
  }

  const BRIDGED_MOD_FEAT_MAP = {
    i18n: 'i18n',
    claudeUxContextRing: 'contextRing',
    claudeUxStepUnfold: 'stepUnfold',
    claudeUxRunningTimer: 'runningTimer',
    claudeUxCollapseAnimation: 'collapseAnim',
    claudeUxCodeFold: 'codeFold',
    claudeUxInlineUndo: 'inlineUndo',
    claudeUxFolderStatus: 'folderStatus',
    claudeUxProjects: 'projects',
    claudeUxHideSidebarProjects: 'hideSidebarProjects',
    claudeUxCustomizations: 'customizations',
    claudeUxOverviewPanel: 'overviewPanel',
  };

  function persistUiPrefsToDaemon(patch) {
    if (!rpcReady()) return;
    desktopRpc.studio.uiPrefs.save({ ...patch, updatedAt: Date.now() });
  }

  function scheduleSync(topics = ['all'], urgent = false) { if (!state.disposed) rt.kernel?.markDirty(topics, urgent); }

  function applyImmediateFeatureEffects(featKey, on) {
    if (featKey === 'i18n') {
      rt.i18n?.applyUiI18nState?.(on);
      rt.settingsHost?.updateSettingsNavLabel?.();
      rt.settingsHost?.syncSettingsStatsGroup?.();
      if (state.quotaPopoverOpen) rt.metricsQuota?.renderQuotaPopoverBody?.();
      rt.metricsQuota?.updateComposerRingVisuals?.();
      rt.metrics?.refresh();
      state.recentLastSig = '';
      if (state.activeInlineEdit) rt.inlineUndo?.renderInlineEditMeta?.(state.activeInlineEdit);
      rt.projects?.refreshProjectsLanguageUi?.();
      rt.customizations?.syncCustomizationsEnhancement?.();
      rt.overviewPanel?.renderOverviewPanel?.(true);
    } else if (featKey === 'projects') {
      if (!on) rt.projects?.teardownProjectsWorkspace?.(); else rt.projects?.syncProjectsWorkspace?.();
    } else if (featKey === 'hideSidebarProjects') { rt.sidebarRecents?.syncSidebarHideNativeProjects?.(); } else if (featKey === 'customizations') {
      if (!on) rt.customizations?.teardownCustomizationsEnhancement?.();
      else rt.customizations?.syncCustomizationsEnhancement?.();
    } else if (featKey === 'contextRing') {
      if (!on) {
        const ring = elementById(UI_AG_CLAUDE_CTX_RING);
        if (ring) ring.remove();
        rt.metricsQuota?.closeQuotaPopover?.();
        const tt = elementById(UI_AG_LIVE_METRICS_TOOLTIP);
        if (tt) dropAttr(tt, ATTR_AG_PINNED);
      }
      rt.metrics?.refresh();
    } else if (featKey === 'stepUnfold' && !on) {
      pageElements('[data-ag-inline-stream]').forEach((el) => dropAttr(el, ATTR_AG_INLINE_STREAM));
    } else if (featKey === 'runningTimer' && !on) {
      pageElements(SEL_AG_ORBIT_DOTS_AG_ELAPSED_TIMER).forEach((n) => n.remove());
    } else if (featKey === 'inlineUndo' && !on) { rt.inlineUndo?.closeInlineEdit?.(false); } else if (featKey === 'codeFold' && !on) { rt.stepStream?.teardownCodeBlocks?.(); } else if (featKey === 'overviewPanel') {
      if (!on) rt.overviewPanel?.teardownOverviewPanel?.(); else rt.overviewPanel?.syncOverviewPanel?.(true);
    }
    rt.sidebarRecents?.syncSidebarEnhancements?.();
    scheduleSync(['all'], true);
  }

  function setCjkScaleOverride(rawScale) {
    const next = normalizeCjkScale(rawScale);
    if (!next) return;
    currentCjkScale = next;
    persistUiPrefsToDaemon({ cjkFontScale: next });
    if (docRoot) { writeAttr(docRoot, ATTR_AG_CJK_SCALE, next); }
  }

  function setModuleOverride(modKey, featKey, nextBool) {
    FEAT[featKey] = Boolean(nextBool);
    persistUiPrefsToDaemon({ modules: { [modKey]: FEAT[featKey] } });
    applyImmediateFeatureEffects(featKey, FEAT[featKey]);
  }

  const rt = {
    ctx: ctxArg,
    CFG_ROOT,
    MODS,
    CFG_UI_STATE,
    VALID_CJK_SCALES,
    normalizeCjkScale,
    studioCssReady,
    getCjkScale: () => currentCjkScale,
    FEAT,
    L,
    platform,
    isWindows: platform === 'win32',
    FILE_MANAGER_ZH,
    FILE_MANAGER_EN,
    docRoot,
    origDocLang,
    hadDocLang,
    state,
    frame,
    later,
    cancelLater,
    cleanupPendingAsync,
    setLeafText,
    escapeHtml,
    syncAttrTargetSet,
    OWN_SEL,
    CLASS_WATCH_SEL,
    isOwnNode,
    isOwnChildListMutation,
    BRIDGED_MOD_FEAT_MAP,
    persistUiPrefsToDaemon,
    setCjkScaleOverride,
    setModuleOverride,
    scheduleSync,
  };
  return rt;
}

export function conversationProjectId(state, cid, summary) {
  const id = asText(summary.trajectoryMetadata?.projectId || summary.projectId);
  if (id && id !== 'outside-of-project') return id;
  const index = state?.trajectorySummaries?.indexes?.byProject;
  if (cid && index && typeof index === 'object') {
    for (const [candidate, ids] of Object.entries(index)) {
      if (candidate && candidate !== 'outside-of-project' && hasIndexKey(ids, cid)) return candidate;
    }
  }
  return id;
}

export function conversationWorkspaceUris(summary) {
  const meta = summary.trajectoryMetadata;
  const workspaces = (summary.workspaces || []).concat(meta?.workspaces || []);
  return (meta?.workspaceUris || []).concat(workspaces.map(ws => ws && (ws.workspaceFolderAbsoluteUri || ws.uri || ws)));
}

export function scopeItem(kind, value) {
  return { $typeName: 'exa.codeium_common_pb.ContextScopeItem', scopeItem: { case: kind, value } };
}

export function messageChunk(kind, value) {
  return { $typeName: 'exa.codeium_common_pb.TextOrScopeItem', chunk: { case: kind, value } };
}
