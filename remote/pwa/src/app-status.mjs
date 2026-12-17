import { STORAGE_KEYS, writeStoredPref } from './mobile-enhancements.mjs';
import { syncTopStatusDom } from './session-engine.mjs';
import { renderFilterChipsView } from './sidebar-view.mjs';

export function renderTopStatus({
  isCodex, codexCtrl, ensureWorkspaceShell, applyLayoutAttrs, state, alertManager, handleUnpairDevice,
  tapSession, syncComposerControls, onRelogin,
}) {
  if (isCodex()) return codexCtrl.renderTopStatus();
  const refs = ensureWorkspaceShell();
  applyLayoutAttrs();
  syncTopStatusDom({
    refs,
    engine: 'agy',
    cdpReady: state.codex.cdpAvailability === 'ready',
    wsStatus: state.wsStatus,
    wsDetail: state.wsDetail,
    wsRttMs: state.wsRttMs,
    hostAttached: state.hostAttached,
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
    renderSidebarList, syncActiveCustomTheme, renderStudioPanels,
  } = actions;
  if (isCodex()) return codexCtrl.renderFilterChips();
  const refresh = () => { renderFilterChips(actions); renderSidebarList(); };
  renderFilterChipsView({
    state,
    refs: ensureWorkspaceShell(),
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
