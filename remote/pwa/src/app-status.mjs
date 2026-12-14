import { STORAGE_KEYS, writeStoredPref } from './mobile-enhancements.mjs';
import { syncTopStatusDom } from './session-engine.mjs';
import { renderFilterChipsView } from './sidebar-view.mjs';
import { formatPresetBadge, isSafeNonTurboPreset } from './ui-helpers.mjs';

export function renderTopStatus({
  isCodex, codexCtrl, ensureWorkspaceShell, applyLayoutAttrs, state, alertManager, handleUnpairDevice,
  tapSession, syncComposerControls, onRelogin,
}) {
  if (isCodex()) return codexCtrl.renderTopStatus();
  const refs = ensureWorkspaceShell();
  applyLayoutAttrs();
  const presetInfo = formatPresetBadge(state.globalPreset);
  syncTopStatusDom({
    refs,
    engine: 'agy',
    cdpReady: state.codex.cdpAvailability === 'ready',
    wsStatus: state.wsStatus,
    wsDetail: state.wsDetail,
    wsRttMs: state.wsRttMs,
    hostAttached: state.hostAttached,
    hostConnected: Boolean(state.hostAttached && state.wsStatus === 'connected'),
    hostText: state.hostAttached ? 'CDP' : '只读离线',
    hostTitle: state.hostAttached ? `CDP 实时 (${state.source || 'cdp'})` : '宿主离线 · 磁盘只读',
    presetTone: presetInfo.tone,
    presetSafe: isSafeNonTurboPreset(state.globalPreset),
    presetText: Number(state.globalPreset) === 3 ? 'TURBO' : presetInfo.label,
    presetTitle: `本机权限策略：${presetInfo.label}`,
    identity: state.identity,
    noticeState: state,
    alertManager,
    onRepair: () => handleUnpairDevice(),
    onReconnect: () => tapSession.getWsClient()?.reconnectNow?.(),
    onRelogin,
  });
  refs.wsPill.setAttribute('data-state', state.wsStatus);
  syncComposerControls();
}

export function renderFilterChips(actions) {
  const {
    isCodex, codexCtrl, ensureWorkspaceShell, state, alertManager, tapSession,
    getResolvedLayoutMode, renderSidebarList, syncActiveCustomTheme, renderStudioPanels,
  } = actions;
  if (isCodex()) return codexCtrl.renderFilterChips();
  const refresh = () => { renderFilterChips(actions); renderSidebarList(); };
  renderFilterChipsView({
    state,
    refs: ensureWorkspaceShell(),
    resolvedLayoutMode: getResolvedLayoutMode(),
    unreadIds: new Set(alertManager.getUnreadIds()),
    onSelectFilter: (id) => { state.filter = id; refresh(); },
    onSelectGroupBy: (id) => {
      state.sidebarGroupBy = id;
      writeStoredPref(STORAGE_KEYS.sidebarGroupBy, id);
      syncActiveCustomTheme();
      refresh();
    },
    onToggleSubagents: () => {
      state.includeSubagents = !state.includeSubagents;
      refresh();
      tapSession.getWsClient()?.refreshList(state.includeSubagents).then(tapSession.applyConvoListResult).catch(() => {});
    },
    onSelectProject: (nextPid) => {
      state.selectedProjectId = nextPid || '';
      renderStudioPanels();
      refresh();
    },
  });
}
