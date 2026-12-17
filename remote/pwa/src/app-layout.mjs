/**
 * AGY Studio Remote PWA — Mobile layout and shell event handlers
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import { autoResizeTextarea, closeAttachPopover } from './composer-bar.mjs';
import {
  applyThemePref,
  saveConversationDraft,
  saveTurboConfirmedCid,
} from './mobile-enhancements.mjs';
import { syncEngineBadgeEl } from './ui-helpers.mjs';
import { flushEngineDraft } from './session-engine.mjs';
import { createIdempotencyKey } from './ws-client.mjs';

const stateMobileHistory = new WeakMap();
const stateConvoActionSheet = new WeakMap();

export const flushActiveDraft = (state, workspaceRefs = null) => flushEngineDraft(state, workspaceRefs);

export function applyLayoutAttrsToDom({ rootEl, state, workspaceRefs, renderMoreMenu }) {
  if (!rootEl) return;
  applyThemePref(state.themePref, state.palettePref);
  rootEl.setAttribute('data-layout-mode', 'mobile');
  rootEl.setAttribute('data-engine', state.activeEngine || 'agy');
  rootEl.setAttribute('data-mobile-view', state.mobileView);
  rootEl.setAttribute('data-mobile-tab', state.mobileTab);

  if (workspaceRefs && rootEl.contains(workspaceRefs.topbar)) {
    const eng = state.activeEngine === 'codex' ? 'codex' : 'agy';
    for (const b of [workspaceRefs.engineBadge, workspaceRefs.detailEngineBadge]) syncEngineBadgeEl(b, eng, state.codex?.cdpAvailability === 'ready');
    workspaceRefs.navChatsBtn.setAttribute('aria-pressed', state.mobileTab === 'chats' ? 'true' : 'false');
    workspaceRefs.navApprovalsBtn.setAttribute('aria-pressed', state.mobileTab === 'approvals' ? 'true' : 'false');
    workspaceRefs.navOverviewBtn.setAttribute('aria-pressed', state.mobileTab === 'overview' ? 'true' : 'false');
    if (eng !== 'codex') workspaceRefs.draftInput.placeholder = '输入指令…';
    workspaceRefs.searchInput.placeholder = '搜索会话 / ID…';
    renderMoreMenu();
  }
}

export function bindGlobalUiListeners({
  state,
  getWorkspaceRefs,
  renderMoreMenu,
  renderNewChatOverlay,
  viewerCtrl,
  syncComposerControls,
  mobileHistory = null,
  convoActionSheet = null,
}) {
  if (typeof window === 'undefined') return;
  if (state && mobileHistory) stateMobileHistory.set(state, mobileHistory);
  if (state && convoActionSheet) stateConvoActionSheet.set(state, convoActionSheet);
  if (typeof window !== 'undefined') {
    const flushNow = () => flushActiveDraft(state, getWorkspaceRefs());
    window.addEventListener('pagehide', flushNow);
    window.addEventListener('beforeunload', flushNow);
    window.addEventListener('blur', flushNow);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') flushNow();
      });
    }
  }
  window.addEventListener('keydown', (ev) => {
    if (ev.isComposing || ev.keyCode === 229) return;
    const workspaceRefs = getWorkspaceRefs();
    const attachOpen = Boolean(workspaceRefs?.attachPopover?.dataset?.open === 'true');
    const sheetCtrl = convoActionSheet || stateConvoActionSheet.get(state) || null;
    const convoSheetOpen = Boolean(sheetCtrl?.isOpen?.());
    if (
      ev.key === 'Escape' &&
      (attachOpen ||
        convoSheetOpen ||
        state.modelPopoverOpen ||
        state.contextPopoverOpen ||
        state.moreMenuOpen ||
        state.newChatOpen ||
        state.viewer?.open)
    ) {
      const mh = mobileHistory || stateMobileHistory.get(state) || null;
      const hadPopovers = Boolean(state.modelPopoverOpen || state.contextPopoverOpen);
      const hadMoreMenu = Boolean(state.moreMenuOpen);
      const hadViewer = Boolean(state.viewer?.open);
      const hadNewChat = Boolean(state.newChatOpen && !state.newChatBusy);

      if (attachOpen) {
        closeAttachPopover(workspaceRefs, { restoreFocus: true });
      }
      if (hadPopovers) {
        state.modelPopoverOpen = false;
        state.contextPopoverOpen = false;
        syncComposerControls?.();
      }
      if (hadMoreMenu) {
        state.moreMenuOpen = false;
        renderMoreMenu?.();
      }

      const isMobileModal = window.history?.state?.rcView === 'modal';
      const popHistory = () => {
        if (!isMobileModal) return;
        try { window.history.back(); } catch {}
      };
      if (convoSheetOpen) {
        sheetCtrl.close();
      } else if (hadViewer) {
        if (typeof viewerCtrl?.close === 'function') viewerCtrl.close();
        else {
          state.viewer.open = false;
          viewerCtrl?.render?.();
          if (typeof mh?.leaveModal === 'function') mh.leaveModal();
          else popHistory();
        }
      } else if (hadNewChat) {
        if (typeof mh?.leaveModal === 'function') {
          mh.leaveModal();
          if (!isMobileModal && state.newChatOpen) {
            state.newChatOpen = false;
            state.newChatError = '';
            renderNewChatOverlay?.();
          }
        } else {
          state.newChatOpen = false;
          state.newChatError = '';
          renderNewChatOverlay?.();
          popHistory();
        }
      }
    }
  });
  if (typeof document !== 'undefined') {
    document.addEventListener('click', (ev) => {
      const workspaceRefs = getWorkspaceRefs();
      const path = typeof ev.composedPath === 'function' ? ev.composedPath() : [];
      if (state.moreMenuOpen && workspaceRefs?.moreMenu) {
        const targetDetached = Boolean(ev.target && ev.target.isConnected === false);
        const insideMenu =
          targetDetached ||
          path.includes(workspaceRefs.moreMenu) ||
          path.some((n) => n?.classList?.contains?.('rc-more-sheet')) ||
          workspaceRefs.moreMenu.contains(ev.target);
        if (!insideMenu) {
          state.moreMenuOpen = false;
          renderMoreMenu();
        }
      }
      if ((!state.modelPopoverOpen && !state.contextPopoverOpen) || !workspaceRefs?.composerCard) return;
      if (path.includes(workspaceRefs.composerCard) || workspaceRefs.composerCard.contains(ev.target)) {
        return;
      }
      state.modelPopoverOpen = false;
      state.contextPopoverOpen = false;
      syncComposerControls();
    });
  }
}

export function buildWorkspaceShellHandlers({
  state,
  getWorkspaceRefs,
  getTapSession,
  getCodexCtrl = null,
  applyLayoutAttrs,
  renderSidebarList,
  renderStudioPanels,
  refreshDecisionInbox,
  renderNewChatOverlay,
  syncComposerControls,
  setActionNotice,
  toggleMoreMenu,
  mobileHistory,
  viewerCtrl,
  convoActionSheet,
  handleSendDraft,
  attachImageFiles,
  handleCancelConvo,
  onMobileTabChanged = null,
}) {
  if (state && mobileHistory) stateMobileHistory.set(state, mobileHistory);
  if (state && convoActionSheet) stateConvoActionSheet.set(state, convoActionSheet);
  const isCodex = () => state.activeEngine === 'codex';
  return {
    onRefreshAll: async () => {
      const ok = await getTapSession().refreshAllData({ manual: true });
      if (ok) setActionNotice(state.wsStatus === 'connected' ? '已刷新最新状态' : '正在尝试重连…');
    },
    onToggleMoreMenu: toggleMoreMenu,
    onToggleEngine: () => getCodexCtrl?.()?.switchEngine?.(state.activeEngine === 'codex' ? 'agy' : 'codex'),
    onSearchInput: (q) => {
      if (isCodex()) return getCodexCtrl?.()?.setSearchQuery?.(q);
      state.searchQuery = q;
      renderSidebarList();
    },
    onOpenNewChat: () => {
      if (isCodex()) return getCodexCtrl?.()?.openNewChat?.();
      state.newChatOpen = true;
      state.newChatProjectId = state.selectedProjectId || '';
      state.newChatError = '';
      state.newChatTurboConfirmed = Boolean(state.newChatTurboDefault);
      mobileHistory.enterModal();
      renderNewChatOverlay();
    },
    onBackToList: () => mobileHistory.leaveDetail(),
    onOpenArtifacts: () =>
      isCodex() ? viewerCtrl.openArtifacts(state.codex?.selectedThreadId || '') : viewerCtrl.openArtifacts(state.selectedId || ''),
    onOpenSelectedConvoActions: () => {
      if (isCodex()) {
        if (state.codex?.selectedThreadId) convoActionSheet.open(state.codex.selectedThreadId);
        return;
      }
      if (state.selectedId) convoActionSheet.open(state.selectedId);
    },
    onDismissActionBanner: () => {
      if (isCodex() && getCodexCtrl?.()?.hasPendingGuard?.()) return;
      state.actionError = '';
      setActionNotice('');
      syncComposerControls();
    },
    onToggleTurboWrite: (checked) => {
      state.turboWriteConfirmed = Boolean(checked);
      if (state.selectedId) {
        if (state.turboWriteConfirmed) state.turboConfirmedCids.add(state.selectedId);
        else state.turboConfirmedCids.delete(state.selectedId);
        saveTurboConfirmedCid(state.identity, state.selectedId, state.turboWriteConfirmed);
      }
      syncComposerControls();
    },
    onDraftInput: (val, target) => {
      if (isCodex()) return getCodexCtrl?.()?.handleDraftInput?.(val, target);
      const prevHas = Boolean(String(state.draftText || '').trim()) || (Array.isArray(state.draftMedia) && state.draftMedia.length > 0);
      state.draftText = val;
      if (state.selectedId) saveConversationDraft(state.selectedId, state.draftText);
      const nextHas = Boolean(String(state.draftText || '').trim()) || (Array.isArray(state.draftMedia) && state.draftMedia.length > 0);
      state.draftIdempotencyKey = createIdempotencyKey();
      state.actionError = '';
      autoResizeTextarea(target);
      syncComposerControls();
      if (prevHas !== nextHas) renderSidebarList();
    },
    onDraftBlur: (val) => {
      if (typeof val === 'string') {
        if (isCodex()) {
          const tid = String(state.codex?.selectedThreadId || '').trim();
          if (tid) {
            if (state.codex) state.codex.draftText = val;
            saveConversationDraft(`codex:${tid}`, val);
          }
        } else if (state.selectedId) {
          state.draftText = val;
          saveConversationDraft(state.selectedId, val);
        }
      } else {
        flushActiveDraft(state, getWorkspaceRefs());
      }
    },
    onSendDraft: () => handleSendDraft(),
    onAttachImageFiles: (files) => attachImageFiles(files),
    onCancelConvo: () => handleCancelConvo(),
    onSwitchMobileTab: (tab) => {
      flushActiveDraft(state, getWorkspaceRefs());
      state.mobileTab = tab;
      state.mobileView = 'list';
      applyLayoutAttrs();
      renderSidebarList();
      if (typeof onMobileTabChanged === 'function') {
        onMobileTabChanged(tab);
        return;
      }
      if (tab === 'approvals') {
        refreshDecisionInbox();
      } else if (tab === 'overview') {
        renderStudioPanels();
      }
    },
  };
}
