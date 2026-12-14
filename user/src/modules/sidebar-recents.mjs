/**
 * Sidebar Enhancements: Collapsed project folder status badges, top Recents section,
 * pinned drag-to-composer, and native sidebar Projects hiding.
 */
import {
  asText, hasWindow, isArray, isCallable, isNumeric, isString, trimText, indexesOf, summariesOf,
} from '../../../studio/core/env.mjs';
import { rpcReady } from '../../../studio/core/ui-helpers.mjs';
import { appendNode, bindEvent, dropAttr, elementById, findAll, findOne, hasAttr, nearest, newElement, pageElement, pageElements, readAttr, rectOf, stopEvent, unbindEvent, writeAttr, actionButton, classDiv, classSpan, setAttr, ATTR_AG_I18N_IGNORE, ATTR_AG_PD_PROJ_ID, ATTR_ARIA_EXPANDED, ATTR_ARIA_HIDDEN, ATTR_ARIA_LABEL, ATTR_CASCADE_ID, ATTR_COLLAPSED, ATTR_DRAG, ATTR_MODE, ATTR_SIDEBAR_SECTION_DROP_ID, SEL_AG_PD_COMPOSER_INPUT, SEL_BG_SIDEBAR, SEL_BUTTON_PROJECT_HEADER, SEL_CONVERSATION_LIST_SIDEBAR, SEL_CONVERSATION_VIEW, SEL_ID_ANTIGRAVITY_AGENT_SIDE_PANEL_INPUT_BOX, SEL_SIDEBAR_SECTION_DROP_ID, UI_AG_CLAUDE_FOLDER_BADGE, UI_AG_CLAUDE_PROJECTS_VIEW, UI_AG_CLAUDE_RECENT_SECTION, UI_AG_CLAUDE_UNREAD_DOT } from '../../../studio/core/dom.mjs';
import {
  classifyRunningSubkind, createBgTaskStatusClient, formatRunningBreakdownTooltip, formatRunningPillText,
  formatRunningStatusTooltip, pickDominantRunningSubkind, renderRunningGlyphEl, renderConversationRow,
  bindConversationRows, syncRowMeta,
} from './sidebar-status.mjs';
import {
  attachConversationDragTransfer as attachConversationDragTransferRaw, attachFileDragTransfer,
  buildCiderConversationPayload as buildCiderConversationPayloadRaw, buildCiderFilePayload,
  extractDroppedContextMentions, hasDroppedContextPayload,
} from './sidebar-dnd.mjs';
import { createSidebarRecentRowMenu } from './sidebar/recent-row-menu.mjs';
import { createSidebarHideNativeProjects } from './sidebar/hide-native-projects.mjs';
import { hasIndexKey, scopeItem } from '../core/runtime-ctx.mjs';
import { desktopRpc } from '../../../studio/shared/rpc-client.mjs';
import { createDomKit } from '../../../studio/shared/dom-kit.mjs';
import {
  setChildren, iconPlus16, iconRecentPin, iconRecentFolder, iconRecentRename, iconRecentArchive, iconRecentTrash,
  iconRecentCopy, iconPendingGlyph,
} from '../core/dom-svg.mjs';

const ATTR_AG_FOLDER_TIP = 'data-ag-folder-tip';
const ATTR_AG_ORIG_FOLDER_TITLE = 'data-ag-orig-folder-title';
const ATTR_AG_PINNED_CHAT_DROP = 'data-ag-pinned-chat-drop';
const ATTR_AG_PINNED_GHOST_ACTIVE = 'data-ag-pinned-ghost-active';
const SEL_AG_RECENT_RENAME_INPUT = '[data-ag-recent-rename-input]';


export function createSidebarRecentsModule(rt) {
  const { FEAT, L, CFG_UI_STATE, docRoot, state: rtState, frame, later, persistUiPrefsToDaemon, setLeafText } = rt;
  const activeReactFiber = (...args) => rt.inlineUndo?.activeReactFiber?.(...args);
  const getActiveCascadeId = (...args) => rt.metricsQuota?.getActiveCascadeId?.(...args) || '';
  const appendDroppedMentionsToPdComposer = (...args) => rt.projects?.appendDroppedMentionsToPdComposer?.(...args);
  const openProjectsView = (...args) => rt.projects?.openProjectsView?.(...args);
  const closeProjectsView = (...args) => rt.projects?.closeProjectsView?.(...args);

  /* ==========================================================================
   * 8. Sidebar Enhancements: Collapsed Project Status Badges + Top Recents
   *    - Purely reads in-memory Redux `trajectorySummaries` (0 network calls).
   *    - Badges automatically fade on hover to yield to native `+ / ⋯` actions.
   *    - Top `最近对话` sorts `pending > running > recent` with 0ms router switch.
   * ========================================================================== */
  const SIDEBAR_IGNORED_TYPES = new Set([21, 22, 23]);
  const RECENT_PIN_SVG = iconRecentPin;
  const RECENT_FOLDER_SVG = iconRecentFolder;
  const RECENT_RENAME_SVG = iconRecentRename;
  const RECENT_ARCHIVE_SVG = iconRecentArchive;
  const RECENT_TRASH_SVG = iconRecentTrash;
  const RECENT_COPY_SVG = iconRecentCopy;

  rtState.sidebarStoreRef = null;
  let sidebarStoreUnsub = null;
  let lastStoreSnap = null;
  let sidebarSyncTimer = 0;
  let cachedSidebarActionsCtx = null;
  let bindingsCache = null;
  let recentExpanded = false;
  let recentPageLimit = 50;
  rtState.recentLastSig = '';
  let lastRecentAgeSig = '';
  let recentItemsById = new Map();
  let recentLastDragEndTs = 0;
  let lastRecentActiveId = '';

  const recentRowMenu = createSidebarRecentRowMenu(rt, {
    icons: {
      RECENT_PIN_SVG, RECENT_FOLDER_SVG, RECENT_RENAME_SVG, RECENT_ARCHIVE_SVG, RECENT_TRASH_SVG, RECENT_COPY_SVG,
    },
    findSidebarBindings,
    getSidebarActionsCtx,
    openProjectsView,
    mutateRecentConversationAnnotation,
    deleteRecentConversation,
    syncSidebarEnhancements,
  });
  const {
    getRecentRenamingId, clearRecentRenamingId, closeRecentRowMenu, openRecentRowMenu, commitRecentInlineRename,
  } = recentRowMenu;

  const hideNativeProjects = createSidebarHideNativeProjects(rt, {
    findSidebarBindings, getSidebarListHost, getActiveCascadeId, syncRecentSection,
  });
  const {
    isNativeProjectsHidden, scheduleSidebarHideSync, syncSidebarHideNativeProjects, clearSidebarHideNativeProjects,
    syncPinnedSidebarRowTooltips, clearPinnedSidebarRowTooltips, clearPinnedMeasureRetry,
  } = hideNativeProjects;

  const bgStatusClient = createBgTaskStatusClient({
    onUpdated: () => {
      if (rtState.disposed) return;
      rtState.recentLastSig = '';
      scheduleSidebarSync();
      rt.projects?.refreshProjectsViewIfOpen?.();
    },
    callRpc: (action, payload, timeoutMs) =>
      rpcReady() ? desktopRpc.call(action, payload, { timeoutMs }) : Promise.resolve(null),
  });

  /* ---- v2.34+ Conversation & File Drag-to-Composer (`application/context-scope-item-cider`) ---- */
  const buildCiderConversationPayload = (id, title) =>
    buildCiderConversationPayloadRaw(id, title, L('对话', 'Conversation'));
  const attachConversationDragTransfer = (dt, id, title) =>
    attachConversationDragTransferRaw(dt, id, title, L('对话', 'Conversation'));
  void buildCiderConversationPayload;
  void buildCiderFilePayload;

  /* Bridge native pointer-dragged Pinned Sidebar rows (`[data-testid="conversation-row-sidebar"]`) into composers */
  let pinnedDragState = null;
  let pinnedDragOverCid = null;
  let pinnedDragGhostEl = null;
  function getLayoutReduxStore() {
    const bindings = findSidebarBindings();
    if (bindings && bindings.store && isCallable(bindings.store.dispatch)) { return bindings.store; }
    return null;
  }
  function setPinnedChatDragOverTarget(nextCid) {
    const normalized = nextCid || null;
    if (pinnedDragOverCid === normalized) return;
    pinnedDragOverCid = normalized;
    const store = getLayoutReduxStore();
    if (store) {
      try {
        store.dispatch({ type: 'layout/setDragOverChatCascadeId', payload: normalized });
        if (normalized) { store.dispatch({ type: 'layout/setPendingSplitDrop', payload: null }); }
      } catch {}
    }
  }
  function removePinnedDragGhost() {
    if (pinnedDragGhostEl) { try { pinnedDragGhostEl.remove(); } catch {} pinnedDragGhostEl = null; }
    if (docRoot) dropAttr(docRoot, ATTR_AG_PINNED_GHOST_ACTIVE);
  }
  function updatePinnedDragGhost(st, x, y) {
    if (!st || x <= st.sidebarRight - 8 || !document.body) { removePinnedDragGhost(); return; }
    if (!pinnedDragGhostEl) {
      const ghost = newElement('div');
      ghost.id = 'ag-pinned-drag-ghost';
      ghost.className = 'ag-pinned-drag-ghost';
      writeAttr(ghost, ATTR_ARIA_HIDDEN, 'true');
      writeAttr(ghost, ATTR_AG_I18N_IGNORE, '1');
      const doc = ghost.ownerDocument || document;
      const { h: kh } = createDomKit(doc);
      setChildren(
        ghost,
        classSpan(kh, 'ag-pinned-drag-ghost-title', null, st.title),
        classSpan(kh, 'ag-pinned-drag-ghost-pin', null, iconRecentPin(doc))
      );
      appendNode(document.body, ghost);
      pinnedDragGhostEl = ghost;
    }
    if (docRoot) writeAttr(docRoot, ATTR_AG_PINNED_GHOST_ACTIVE, 'true');
    pinnedDragGhostEl.style.width = `${st.rowWidth}px`;
    pinnedDragGhostEl.style.transform = `translate3d(${Math.round(x - st.grabOffsetX)}px, ${Math.round(y - st.grabOffsetY)}px, 0)`;
  }
  function clearPinnedDropZoneHighlightOnly() {
    if (docRoot) dropAttr(docRoot, ATTR_AG_PINNED_CHAT_DROP);
    setPinnedChatDragOverTarget(null);
    pageElements('#antigravity\\.agentSidePanelInputBox[data-ag-convo-drop], [data-ag-pd-composer-box][data-drag="convo"]')
      .forEach((el) => {
        dropAttr(el, 'data-ag-convo-drop');
        if (readAttr(el, ATTR_DRAG) === 'convo') dropAttr(el, ATTR_DRAG);
      });
  }
  function clearPinnedComposerDropHighlights() { clearPinnedDropZoneHighlightOnly(); removePinnedDragGhost(); }
  function findComposerUnderPoint(x, y) {
    const pdView = pageElement('#ag-claude-projects-view:not([hidden])');
    if (pdView) {
      const pdBox = findOne(pdView, '[data-ag-pd-composer-box]');
      if (pdBox) {
        const pdLeft = nearest(pdBox, '.ag-pd-left') || pdBox;
        const r = rectOf(pdLeft);
        if (r.width > 0 && r.height > 0 && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
          return { kind: 'project', el: pdBox };
        }
      }
    }
    const views = pageElements(SEL_CONVERSATION_VIEW);
    for (const view of views) {
      const r = rectOf(view);
      if (r.width > 0 && r.height > 0 && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
        const box = findOne(view, SEL_ID_ANTIGRAVITY_AGENT_SIDE_PANEL_INPUT_BOX);
        const boxRect = box ? rectOf(box) : null;
        const inBox = Boolean(
          boxRect && boxRect.width > 0 && boxRect.height > 0 && x >= boxRect.left && x <= boxRect.right && y >= boxRect.top && y <= boxRect.bottom
        );
        /* Leave left/right edge bands (~14%, capped at 96px) outside the composer free for official split-pane drag */
        const splitEdge = Math.min(96, r.width * 0.14);
        if (!inBox && r.width >= 360 && (x - r.left < splitEdge || r.right - x < splitEdge)) { return null; }
        return { kind: 'native', el: box || view, viewEl: view, targetCid: readAttr(view, ATTR_CASCADE_ID) || '' };
      }
    }
    const nativeBoxes = pageElements(SEL_ID_ANTIGRAVITY_AGENT_SIDE_PANEL_INPUT_BOX);
    for (const box of nativeBoxes) {
      const r = rectOf(box);
      if (r.width > 0 && r.height > 0 && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
        const viewEl = nearest(box, SEL_CONVERSATION_VIEW);
        return { kind: 'native', el: box, viewEl, targetCid: (viewEl && readAttr(viewEl, ATTR_CASCADE_ID)) || '' };
      }
    }
    return null;
  }
  let dispatchingSyntheticPointerCancel = false;
  function cancelNativeDndSilently() {
    /* Cancel dnd-kit PointerSensor via synthetic pointercancel instead of Escape (which can stop live generation) */
    dispatchingSyntheticPointerCancel = true;
    try {
      const cancelEv =
        typeof PointerEvent === 'function'
          ? new PointerEvent('pointercancel', { bubbles: true, cancelable: false })
          : new Event('pointercancel', { bubbles: true });
      window.dispatchEvent(cancelEv);
    } catch {}
    dispatchingSyntheticPointerCancel = false;
  }
  const onPinnedRowPointerDown = (ev) => {
    if (rtState.disposed || ev.button !== 0 || ev.altKey) return;
    if ( nearest(ev.target, 'button, input, textarea, [contenteditable="true"], .agy-row-actions') ) { return; }
    const row = nearest(ev.target, '[data-testid="conversation-row-sidebar"][data-cascade-id]');
    if (!row) return;
    /* Only intercept Pinned rows (native unpinned rows keep native split-drag unless unified Recents replaces them) */
    const isPinnedRow =
      readAttr(row, 'data-pinned') === 'true' || Boolean(row.closest && nearest(row, '[data-ag-sb-unified="pinned"]'));
    if (!isPinnedRow) return;
    const cid = readAttr(row, ATTR_CASCADE_ID);
    if (!cid) return;
    const a = findOne(row, 'a[href]');
    const span = findOne(row, '.flex-col > span');
    const title =
      (span && span.textContent && span.textContent.trim()) || (a && readAttr(a, ATTR_ARIA_LABEL)) || cid.slice(0, 8);
    const rowRect = rectOf(row);
    const sbEl = nearest(row, SEL_BG_SIDEBAR);
    const sbRect = sbEl ? rectOf(sbEl) : null;
    pinnedDragState = {
      id: cid,
      title,
      startX: ev.clientX,
      startY: ev.clientY,
      active: false,
      grabOffsetX: rowRect.width > 0 ? Math.max(12, Math.min(rowRect.width - 12, ev.clientX - rowRect.left)) : 48,
      grabOffsetY: rowRect.height > 0 ? Math.max(8, Math.min(rowRect.height - 8, ev.clientY - rowRect.top)) : 16,
      rowWidth: rowRect.width > 0 ? Math.max(168, Math.min(248, Math.round(rowRect.width))) : 216,
      sidebarRight: sbRect && sbRect.width > 0 ? sbRect.right : rowRect.right || 256
    };
    bindPinnedDragWindowListeners();
  };
  const onPinnedRowPointerMove = (ev) => {
    if (!pinnedDragState || rtState.disposed) return;
    if (ev.altKey) { clearPinnedComposerDropHighlights(); return; }
    const dx = ev.clientX - pinnedDragState.startX;
    const dy = ev.clientY - pinnedDragState.startY;
    if (!pinnedDragState.active && dx * dx + dy * dy < 49) return;
    pinnedDragState.active = true;
    updatePinnedDragGhost(pinnedDragState, ev.clientX, ev.clientY);
    const hit = findComposerUnderPoint(ev.clientX, ev.clientY);
    if (!hit) { clearPinnedDropZoneHighlightOnly(); return; }
    if (hit.kind === 'project') {
      if (docRoot) writeAttr(docRoot, ATTR_AG_PINNED_CHAT_DROP, 'true');
      setPinnedChatDragOverTarget(null);
      writeAttr(hit.el, ATTR_DRAG, 'convo');
    } else if (hit.kind === 'native') {
      const targetCid = hit.targetCid || '';
      if (targetCid && targetCid === pinnedDragState.id) { clearPinnedDropZoneHighlightOnly(); return; }
      if (docRoot) writeAttr(docRoot, ATTR_AG_PINNED_CHAT_DROP, 'true');
      if (targetCid) {
        setPinnedChatDragOverTarget(targetCid);
        const store = getLayoutReduxStore();
        if (store) {
          frame(() => {
            if (pinnedDragState && pinnedDragOverCid === targetCid) {
              try {
                if (store.getState && store.getState().layout && store.getState().layout.pendingSplitDrop) {
                  store.dispatch({ type: 'layout/setPendingSplitDrop', payload: null });
                }
              } catch {}
            }
          });
        }
      } else {
        setPinnedChatDragOverTarget(null);
        writeAttr(hit.el, 'data-ag-convo-drop', 'true');
      }
    }
  };
  const onPinnedRowPointerUp = (ev) => {
    if (!pinnedDragState) return;
    const st = pinnedDragState;
    pinnedDragState = null;
    unbindPinnedDragWindowListeners();
    clearPinnedComposerDropHighlights();
    if (!st.active || rtState.disposed || ev.altKey) return;
    const hit = findComposerUnderPoint(ev.clientX, ev.clientY);
    if (!hit) return;
    if (hit.kind === 'project') {
      stopEvent(ev);
      ev.stopImmediatePropagation();
      cancelNativeDndSilently();
      const projView = elementById(UI_AG_CLAUDE_PROJECTS_VIEW);
      const projId = projView && readAttr(projView, ATTR_AG_PD_PROJ_ID);
      const compInput = findOne(hit.el, SEL_AG_PD_COMPOSER_INPUT);
      if (projId && compInput) {
        appendDroppedMentionsToPdComposer({ id: projId }, compInput, [
          {
            kind: 'conversation',
            label: st.title,
            scopeItem: scopeItem('conversation', {
              $typeName: 'exa.codeium_common_pb.ConversationScopeItem',
              id: st.id,
              title: st.title,
              source: ''
            })
          }
        ]);
      }
      return;
    }
    if (hit.kind === 'native') {
      const targetCid = hit.targetCid || '';
      if (targetCid && targetCid === st.id) return;
      stopEvent(ev);
      ev.stopImmediatePropagation();
      cancelNativeDndSilently();
      const store = getLayoutReduxStore();
      if (targetCid && store) {
        store.dispatch({ type: 'layout/setPendingSplitDrop', payload: null });
        store.dispatch({
          type: 'layout/setPendingChatDrop',
          payload: {
            cascadeId: targetCid,
            payload: { type: 'conversation', conversationId: st.id, title: st.title }
          }
        });
        return;
      }
      try {
        if (typeof DataTransfer === 'function' && typeof DragEvent === 'function') {
          const dt = new DataTransfer();
          attachConversationDragTransfer(dt, st.id, st.title);
          hit.el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
        }
      } catch {}
    }
  };
  const onPinnedRowPointerCancel = () => {
    if (dispatchingSyntheticPointerCancel) return;
    pinnedDragState = null;
    unbindPinnedDragWindowListeners();
    clearPinnedComposerDropHighlights();
  };
  let pinnedDragWinBound = false;
  const bindPinnedDragWindowListeners = () => {
    if (pinnedDragWinBound || !hasWindow()) return;
    pinnedDragWinBound = true;
    bindEvent(window, 'pointermove', onPinnedRowPointerMove, true);
    bindEvent(window, 'pointerup', onPinnedRowPointerUp, true);
    bindEvent(window, 'pointercancel', onPinnedRowPointerCancel, true);
  };
  const unbindPinnedDragWindowListeners = () => {
    if (!pinnedDragWinBound || !hasWindow()) return;
    pinnedDragWinBound = false;
    unbindEvent(window, 'pointermove', onPinnedRowPointerMove, true);
    unbindEvent(window, 'pointerup', onPinnedRowPointerUp, true);
    unbindEvent(window, 'pointercancel', onPinnedRowPointerCancel, true);
  };
  bindEvent(document, 'pointerdown', onPinnedRowPointerDown, true);
  rtState.recentCollapsed = Boolean(CFG_UI_STATE.recentCollapsed);
  rtState.unifiedRecentCollapsed = Boolean(CFG_UI_STATE.unifiedRecentCollapsed);

  function protoSeconds(ts) {
    if (!ts) return 0;
    if (isNumeric(ts)) return ts;
    if (ts.seconds !== undefined && ts.seconds !== null) return Number(ts.seconds) || 0;
    return 0;
  }

  function pendingSubkindOf(waitingStep) {
    const tool = asText(waitingStep?.metadata?.toolCall?.name) .split(':') .pop();
    if (tool === 'ask_permission') {
      try {
        const args = JSON.parse((waitingStep.metadata && waitingStep.metadata.toolCall && waitingStep.metadata.toolCall.argumentsJson) || '{}');
        if (args.command || args.CommandLine) return 'terminal';
        if (args.read_file || args.write_file || args.Path || args.AbsolutePath || args.TargetFile) return 'lock';
      } catch {}
      return 'lock';
    }
    if (/run_command|command/i.test(tool)) return 'terminal';
    return 'bell';
  }

  function getIndexSize(idxCol) {
    if (!idxCol) return 0;
    if (isNumeric(idxCol.size)) return idxCol.size;
    if (isArray(idxCol)) return idxCol.length;
    if (typeof idxCol === 'object') return Object.keys(idxCol).length;
    return 0;
  }

  function isSummaryPinned(id, summary, state) {
    if (summary?.annotations?.pinned) return true;
    const idxPinned = indexesOf(state)?.pinned;
    return hasIndexKey(idxPinned, id);
  }

  function isSidebarVisibleSummary(id, summary, state) {
    if (!id || !summary) return false;
    if (summary.annotations && summary.annotations.archived) return false;
    if (summary.trajectoryMetadata && summary.trajectoryMetadata.parentConversationId) return false;
    if (summary.trajectoryMetadata && summary.trajectoryMetadata.isBattleModeFork) return false;
    if (
      summary.trajectoryMetadata && summary.trajectoryMetadata.sourceMetadata &&
      summary.trajectoryMetadata.sourceMetadata.hideFromConversationList
    ) { return false; }
    if (SIDEBAR_IGNORED_TYPES.has(summary.trajectoryType)) return false;
    /* Antigravity partitions top-level conversations between `indexes.pinned` and `indexes.sidebar`
     * (`indexes.sidebar` excludes pinned conversations). Pinned items and external summaries are still visible. */
    if (isSummaryPinned(id, summary, state)) return true;
    const primarySummaries = summariesOf(state);
    if (primarySummaries && !Object.hasOwn(primarySummaries, id)) { return true; }
    const idxSidebar = indexesOf(state)?.sidebar;
    if (idxSidebar && getIndexSize(idxSidebar) > 0 && !hasIndexKey(idxSidebar, id)) { return false; }
    return true;
  }

  /* Left sidebar & Recents rely on native CSS `text-autospace: normal` (1/8em optical boundary, matching right-pane prose
   * without mutating DOM text nodes or polluting copied conversation titles with extra ASCII spaces). */
  let legacySidebarCjkRestored = false;
  function restoreLegacySidebarCjkNodes(force = false) {
    if (!force && legacySidebarCjkRestored) return;
    legacySidebarCjkRestored = true;
    pageElements('[data-ag-orig-cjk]').forEach((el) => {
      const orig = readAttr(el, 'data-ag-orig-cjk');
      dropAttr(el, 'data-ag-orig-cjk');
      if (orig !== null && el.childNodes.length === 1 && el.firstChild && el.firstChild.nodeType === 3) {
        el.firstChild.nodeValue = orig;
      }
    });
  }

  function classifySidebarConversation(id, summary, state, activeId, hasFocus) {
    if (!isSidebarVisibleSummary(id, summary, state)) return null;

    const summaries = (summariesOf(state)) || {};
    const byParent = indexesOf(state)?.byParent;
    let waitingStep = (summary.waitingSteps && summary.waitingSteps[0]) || null;
    const rawChildren = byParent && byParent[id];
    if (!waitingStep && rawChildren) {
      const childIds =
        isCallable(rawChildren[Symbol.iterator])
          ? rawChildren
          : typeof rawChildren === 'object' ? Object.keys(rawChildren) : [];
      for (const cid of childIds) {
        const ch = summaries[cid];
        if (ch?.waitingSteps?.length) { waitingStep = ch.waitingSteps[0]; break; }
      }
    }
    const title = String(summary.annotations?.title || summary.summary || id);
    if (waitingStep) { return { kind: 'pending', subkind: pendingSubkindOf(waitingStep), title }; }

    const runCls = classifyRunningSubkind(id, summary, state, bgStatusClient.getCachedState(id));
    if (runCls) {
      return {
        kind: 'running', subkind: runCls.subkind, detail: runCls.detail, needsBgLookup: runCls.needsBgLookup, title,
      };
    }

    if (!summary.notFullyIdle) {
      const marked = Boolean(summary.annotations && summary.annotations.markedAsUnread);
      const isFocusedHere = activeId === id && hasFocus;
      if (marked || !isFocusedHere) {
        const lastMod = protoSeconds(summary.lastModifiedTime);
        const remoteView = protoSeconds(summary.annotations && summary.annotations.lastUserViewTime);
        const localView = Number((state?.conversation?.localLastViewedTimes && state.conversation.localLastViewedTimes[id]) || 0);
        if (marked || (lastMod > 0 && lastMod > Math.max(remoteView, localView))) {
          return { kind: 'unread', subkind: 'dot', title };
        }
      }
    }
    return null;
  }


  function populateBindingsProjectLabels(entry, sidebar) {
    const st = entry.store.getState && entry.store.getState();
    const rawProjects = (st?.sidebarProjects?.projects) || null;
    const langFlag = FEAT.i18n ? 1 : 0;
    const now = Date.now();
    const needStore = !entry.labelsSeeded || rawProjects !== entry.projectsRef || langFlag !== entry.labelsLang;
    const needDom = (!rawProjects || !rawProjects.length) && now - entry.labelsAt >= 2000;
    if (!needStore && !needDom) return;
    entry.projectsRef = rawProjects; entry.labelsLang = langFlag; entry.labelsSeeded = true; entry.labelsAt = now;
    const labels = new Map();
    if (isArray(rawProjects)) {
      for (const p of rawProjects) {
        if (!p || !p.id || p.id === 'outside-of-project') continue;
        const lbl = p.id === 'default-cli-project' ? L('CLI 项目', 'CLI Project') : trimText(p.name);
        if (lbl) labels.set(p.id, lbl);
      }
    }
    for (const [k, v] of entry.fiberLabels) { if (!labels.has(k)) labels.set(k, v); }
    if (needStore || needDom || !labels.size) {
      for (const hdr of findAll(sidebar, SEL_BUTTON_PROJECT_HEADER)) {
        const drop = nearest(hdr, SEL_SIDEBAR_SECTION_DROP_ID);
        const pid = drop && readAttr(drop, ATTR_SIDEBAR_SECTION_DROP_ID);
        const lbl = readAttr(hdr, 'data-project-label') || (hdr.textContent || '').trim();
        if (pid && lbl && !labels.has(pid)) labels.set(pid, lbl);
      }
    }
    entry.projectLabels = labels;
  }

  function findSidebarBindings() {
    const sidebar = pageElement(SEL_CONVERSATION_LIST_SIDEBAR);
    if (!sidebar) { bindingsCache = null; return null; }
    const readGroupsFromFiber = (startFiber, maxDepth, entry, groupsOnly) => {
      for (let cur = startFiber, d = 0; cur && d < maxDepth; d++, cur = cur.return) {
        const p = cur.memoizedProps;
        if (!groupsOnly) {
          if (p && p.sidebarStore && !entry.store) entry.store = p.sidebarStore;
          if (p && p.sidebarRouter && !entry.router) entry.router = p.sidebarRouter;
          if (p && p.sidebarActions && !entry.actionsCtx) entry.actionsCtx = p.sidebarActions;
        }
        if (isArray(p?.sidebarGroups) && !entry.groupsById.size) {
          for (const g of p.sidebarGroups) {
            if (g && g.id) { entry.groupsById.set(g.id, g.conversationIds || []); if (g.label || g.name) entry.fiberLabels.set(g.id, g.label || g.name); }
          }
        }
        if (!entry.groupsById.size) {
          for (let s = cur.memoizedState; s; s = s.next) {
            const v = s.memoizedState;
            if (isArray(v) && v.length && v[0] && isArray(v[0].conversationIds)) {
              for (const g of v) {
                if (g && g.id) { entry.groupsById.set(g.id, g.conversationIds || []); const lbl = g.label || g.name || g.title; if (lbl) entry.fiberLabels.set(g.id, lbl); }
              }
              if (entry.groupsById.size) break;
            }
          }
        }
        if (groupsOnly) { if (entry.groupsById.size) break; continue; }
        for (let dep = cur.dependencies && cur.dependencies.firstContext; dep; dep = dep.next) {
          const mv = dep.memoizedValue;
          if (!entry.store && mv && mv.store && isCallable(mv.store.getState) && mv.store.getState()?.trajectorySummaries?.summaries) entry.store = mv.store;
          if (!entry.router && isCallable(mv?.navigate) && mv.state && mv.state.location) entry.router = mv;
          if (!entry.stepHandler && mv && mv.stepHandler && isCallable(mv.stepHandler.openConversation)) entry.stepHandler = mv.stepHandler;
          if (!entry.actionsCtx && mv && (isCallable(mv.updateConversationAnnotations) || isCallable(mv.deleteCascadeTrajectory))) entry.actionsCtx = mv;
        }
        if (entry.store && entry.router && entry.actionsCtx && entry.groupsById.size) break;
      }
    };
    const retryActionsRow = (entry) => {
      if (entry.actionsCtx || entry.actionsRetried) return;
      const anyRow = findOne(sidebar, '[data-testid="conversation-row-sidebar"]');
      if (!anyRow) return;
      entry.actionsRetried = true;
      readGroupsFromFiber(activeReactFiber(anyRow), 36, entry, false);
      if (entry.actionsCtx) cachedSidebarActionsCtx = entry.actionsCtx;
    };
    if (bindingsCache && bindingsCache.sidebar === sidebar && sidebar.isConnected && bindingsCache.store) {
      retryActionsRow(bindingsCache);
      const ts = bindingsCache.store.getState?.()?.trajectorySummaries;
      if (ts && (ts.summaries !== bindingsCache.groupsSummariesRef || ts.indexes !== bindingsCache.groupsIndexesRef)) {
        bindingsCache.groupsById.clear(); bindingsCache.fiberLabels.clear();
        readGroupsFromFiber(activeReactFiber(sidebar.firstElementChild || sidebar) || activeReactFiber(sidebar), 36, bindingsCache, true);
        bindingsCache.groupsSummariesRef = ts.summaries; bindingsCache.groupsIndexesRef = ts.indexes;
        bindingsCache.labelsSeeded = false;
      }
      populateBindingsProjectLabels(bindingsCache, sidebar);
      return bindingsCache;
    }
    const entry = {
      sidebar, store: null, router: null, stepHandler: null, actionsCtx: cachedSidebarActionsCtx, groupsById: new Map(),
      fiberLabels: new Map(), projectLabels: new Map(), projectsRef: null, groupsSummariesRef: null,
      groupsIndexesRef: null, labelsLang: -1, labelsSeeded: false, labelsAt: 0, actionsRetried: false,
    };
    readGroupsFromFiber(activeReactFiber(sidebar.firstElementChild || sidebar) || activeReactFiber(sidebar), 36, entry, false);
    retryActionsRow(entry);
    if (!entry.store) { bindingsCache = null; return null; }
    if (entry.actionsCtx) cachedSidebarActionsCtx = entry.actionsCtx;
    const initTs = entry.store.getState?.()?.trajectorySummaries;
    entry.groupsSummariesRef = initTs?.summaries || null; entry.groupsIndexesRef = initTs?.indexes || null;
    populateBindingsProjectLabels(entry, sidebar);
    bindingsCache = entry;
    return entry;
  }

  function resolveProjectHeaderId(btn) {
    const drop = nearest(btn, SEL_SIDEBAR_SECTION_DROP_ID);
    if (drop) { const id = readAttr(drop, ATTR_SIDEBAR_SECTION_DROP_ID); if (id) return id; }
    for (let f = activeReactFiber(btn), d = 0; f && d < 10; f = f.return, d++) {
      const p = f.memoizedProps;
      if (p && isString(p.projectId) && p.projectId) return p.projectId;
      if (p && isString(p.brandedProjectId) && p.brandedProjectId) return p.brandedProjectId;
    }
    return '';
  }

  function clearAllFolderBadges() {
    pageElements('.ag-claude-folder-badges').forEach((el) => el.remove());
    pageElements('button[data-testid="project-header"][data-ag-folder-tip]').forEach((btn) => {
      const orig = readAttr(btn, ATTR_AG_ORIG_FOLDER_TITLE);
      dropAttr(btn, ATTR_AG_FOLDER_TIP);
      dropAttr(btn, ATTR_AG_ORIG_FOLDER_TITLE);
      if (orig) writeAttr(btn, 'title', orig); else dropAttr(btn, 'title');
    });
  }

  function syncFolderStatusBadges(bindings, state, activeId, hasFocus) {
    if (!FEAT.folderStatus || !bindings) { clearAllFolderBadges(); return; }
    const summaries = (summariesOf(state)) || {};
    const headers = findAll(bindings.sidebar, SEL_BUTTON_PROJECT_HEADER);
    for (const btn of headers) {
      const host = nearest(btn, '.group\\/header') || btn.parentElement;
      if (!host) continue;
      if (!host.style.position && !host.classList.contains('relative')) { host.style.position = 'relative'; }
      const collapsed = readAttr(btn, ATTR_ARIA_EXPANDED) === 'false';
      const pid = collapsed ? resolveProjectHeaderId(btn) : '';
      const convIds = pid ? bindings.groupsById.get(pid) : null;
      let badgeWrap = findOne(host, ':scope > .ag-claude-folder-badges');

      if (!collapsed || !convIds || !convIds.length) {
        if (badgeWrap) badgeWrap.remove();
        if (hasAttr(btn, ATTR_AG_FOLDER_TIP)) {
          const orig = readAttr(btn, ATTR_AG_ORIG_FOLDER_TITLE);
          dropAttr(btn, ATTR_AG_FOLDER_TIP);
          dropAttr(btn, ATTR_AG_ORIG_FOLDER_TITLE);
          if (orig) writeAttr(btn, 'title', orig); else dropAttr(btn, 'title');
        }
        continue;
      }

      const buckets = {
        pending: { kind: 'pending', count: 0, subkind: null, titles: [] },
        running: { kind: 'running', count: 0, subkind: 'orbit', items: [], titles: [] },
        unread: { kind: 'unread', count: 0, subkind: 'dot', titles: [] }
      };
      const seen = new Set();
      for (const cid of convIds) {
        if (!cid || seen.has(cid)) continue;
        seen.add(cid);
        const cls = classifySidebarConversation(cid, summaries[cid], state, activeId, hasFocus);
        if (!cls) continue;
        const b = buckets[cls.kind];
        b.count += 1;
        if (cls.kind === 'running') {
          b.items.push({ subkind: cls.subkind || 'orbit', detail: cls.detail || '', title: cls.title || '' });
        } else if (!b.subkind) { b.subkind = cls.subkind; }
        if (b.titles.length < 3 && cls.title) b.titles.push(cls.title);
      }
      if (buckets.running.count > 0) {
        buckets.running.subkind = pickDominantRunningSubkind(buckets.running.items.map((x) => x.subkind));
      }

      const active = ['pending', 'running', 'unread'].map((k) => buckets[k]).filter((b) => b.count > 0);
      if (!active.length) {
        if (badgeWrap) badgeWrap.remove();
        if (hasAttr(btn, ATTR_AG_FOLDER_TIP)) {
          const orig = readAttr(btn, ATTR_AG_ORIG_FOLDER_TITLE);
          dropAttr(btn, ATTR_AG_FOLDER_TIP);
          dropAttr(btn, ATTR_AG_ORIG_FOLDER_TITLE);
          if (orig) writeAttr(btn, 'title', orig); else dropAttr(btn, 'title');
        }
        continue;
      }

      const kindLabels = FEAT.i18n
        ? { pending: '待处理', running: '运行中', unread: '已完成未读' }
        : { pending: 'pending', running: 'running', unread: 'unread' };
      const summaryLine = active
        .map((b) => (FEAT.i18n ? `${b.count} 个${kindLabels[b.kind]}` : `${b.count} ${kindLabels[b.kind]}`))
        .join(' · ');
      const detailLines = active
        .flatMap((b) =>
          b.kind === 'running'
            ? b.items.slice(0, 3).map((it) => `${it.title} · ${formatRunningStatusTooltip(it, L)}`)
            : b.titles.map((t) => `${kindLabels[b.kind]}${FEAT.i18n ? '：' : ': '}${t}`)
        )
        .slice(0, 4);
      const tip = detailLines.length ? `${summaryLine}\n${detailLines.join('\n')}` : summaryLine;
      if (!hasAttr(btn, ATTR_AG_FOLDER_TIP)) {
        const orig = readAttr(btn, 'title');
        if (orig) writeAttr(btn, ATTR_AG_ORIG_FOLDER_TITLE, orig);
        writeAttr(btn, ATTR_AG_FOLDER_TIP, 'true');
      }
      setAttr(btn, 'title', tip);

      if (!badgeWrap) {
        badgeWrap = newElement('div');
        badgeWrap.className = 'ag-claude-folder-badges';
        writeAttr(badgeWrap, ATTR_ARIA_HIDDEN, 'true');
        appendNode(host, badgeWrap);
      }
      const sig = `${active.map((b) => `${b.kind}:${b.subkind}:${b.count}`).join('|')}`;
      if (readAttr(badgeWrap, 'data-ag-sig') !== sig) {
        writeAttr(badgeWrap, 'data-ag-sig', sig);
        const doc = badgeWrap.ownerDocument || document;
        const { h: kh } = createDomKit(doc);
        const badgeNodes = active.slice(0, 2).map((b) => {
          const ico =
            b.kind === 'pending'
              ? iconPendingGlyph(b.subkind, doc)
              : b.kind === 'running'
                ? renderRunningGlyphEl(b.subkind, doc)
                : classSpan(kh, UI_AG_CLAUDE_UNREAD_DOT, null);
          return kh(
            'span',
            { className: UI_AG_CLAUDE_FOLDER_BADGE, 'data-kind': b.kind, ...(b.kind === 'running' ? { 'data-subkind': b.subkind || 'orbit' } : {}) },
            ico,
            kh('span', null, String(b.count))
          );
        });
        setChildren(badgeWrap, ...badgeNodes);
      }
    }
  }

  function formatRelativeAge(sec, nowSec) {
    if (!sec) return '';
    const diff = Math.max(0, nowSec - sec);
    if (diff < 60) return L('刚刚', 'now');
    if (diff < 3600) return `${Math.floor(diff / 60)}m`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
    return `${Math.floor(diff / 86400)}d`;
  }

  function getSidebarListHost(sidebar) {
    if (!sidebar) return { host: null, container: null };
    const p = sidebar.parentElement;
    const isDedicatedWrap = Boolean(
      p && p !== document.body && !p.classList.contains('bg-sidebar') &&
        !findOne(p, '[data-testid="automations-button"], [data-testid="new-conversation-button"]')
    );
    const host = isDedicatedWrap ? p : sidebar;
    return { host, container: host && host.parentElement };
  }

  function resolveSummaryProjectInfo(id, summary, projectLabels, state) {
    const meta = (summary && summary.trajectoryMetadata) || {};
    let pid = asText(meta.projectId || (summary && summary.projectId));
    if ((!pid || pid === 'outside-of-project') && id && state) {
      const byProject = indexesOf(state)?.byProject;
      if (byProject && typeof byProject === 'object') {
        for (const [candPid, rawIds] of Object.entries(byProject)) {
          if (!candPid || candPid === 'outside-of-project') continue;
          if (hasIndexKey(rawIds, id)) { pid = candPid; break; }
        }
      }
    }
    const rawProjects = (state?.sidebarProjects?.projects) || [];
    if (pid && pid !== 'outside-of-project') {
      if (projectLabels && projectLabels.has(pid)) return { id: pid, name: projectLabels.get(pid) };
      const found = rawProjects.find((p) => p && p.id === pid);
      if (found) {
        const nm = found.id === 'default-cli-project' ? L('CLI 项目', 'CLI Project') : trimText(found.name);
        if (nm) return { id: pid, name: nm };
      }
      const uri = (meta.workspaceUris && meta.workspaceUris[0]) || '';
      const fallback = decodeURIComponent(String(uri).split('/').filter(Boolean).pop() || '');
      return { id: pid, name: fallback };
    }
    const wsUri = (meta.workspaceUris && meta.workspaceUris[0]) || '';
    if (wsUri) {
      const found = rawProjects.find((p) => isArray(p?.folderUris) && p.folderUris.includes(wsUri));
      if (found && found.id && found.id !== 'outside-of-project') {
        const nm = found.id === 'default-cli-project' ? L('CLI 项目', 'CLI Project') : trimText(found.name);
        if (nm) return { id: found.id, name: nm };
      }
    }
    return { id: '', name: '' };
  }

  function navigateSidebarConversation(id, bindings) {
    if (!id) return;
    if (bindings && bindings.router && isCallable(bindings.router.navigate)) {
      try {
        bindings.router.navigate({ to: '/c/$cascadeId', params: { cascadeId: id } });
        return;
      } catch {}
    }
    if (bindings && bindings.stepHandler && isCallable(bindings.stepHandler.openConversation)) {
      try {
        bindings.stepHandler.openConversation(id);
        return;
      } catch {}
    }
    const link = pageElement(`a[href*="/c/${id}"]`);
    if (isCallable(link?.click)) { link.click(); return; }
    if (typeof history === 'object' && isCallable(history.pushState)) {
      history.pushState(null, '', `/c/${id}`);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }
  }

  function triggerNewConversationFromSidebar(bindings) {
    const newBtn = pageElement('[data-testid="new-conversation-button"], a[href="/"]');
    if (isCallable(newBtn?.click)) {
      try {
        newBtn.click();
        return;
      } catch {}
    }
    if (bindings && bindings.router && isCallable(bindings.router.navigate)) {
      try {
        bindings.router.navigate({ to: '/' });
        return;
      } catch {}
    }
    if (typeof history === 'object' && isCallable(history.pushState)) {
      history.pushState(null, '', '/');
      window.dispatchEvent(new PopStateEvent('popstate'));
    }
  }

  function getSidebarActionsCtx(bindings) {
    return (bindings && bindings.actionsCtx) || cachedSidebarActionsCtx || null;
  }

  async function mutateRecentConversationAnnotation(id, patch, bindings) {
    const act = getSidebarActionsCtx(bindings);
    if (!id || !act || !isCallable(act.updateConversationAnnotations)) return false;
    try {
      await act.updateConversationAnnotations(id, patch, true);
      rtState.recentLastSig = '';
      scheduleSidebarSync();
      if (patch && Object.hasOwn(patch, 'pinned') && isNativeProjectsHidden()) { scheduleSidebarHideSync(); }
      return true;
    } catch { return false; }
  }

  async function deleteRecentConversation(id, bindings) {
    const act = getSidebarActionsCtx(bindings);
    if (!id || !act || !isCallable(act.deleteCascadeTrajectory)) return false;
    try {
      const wasActive = getActiveCascadeId() === id;
      await act.deleteCascadeTrajectory(id);
      if (wasActive) triggerNewConversationFromSidebar(bindings);
      rtState.recentLastSig = '';
      scheduleSidebarSync();
      return true;
    } catch { return false; }
  }

  function removeRecentSection() {
    closeRecentRowMenu('recent');
    clearRecentRenamingId();
    const el = elementById(UI_AG_CLAUDE_RECENT_SECTION);
    if (el) el.remove();
    rtState.recentLastSig = '';
    lastRecentAgeSig = '';
    lastRecentActiveId = '';
  }

  function syncRecentSection(bindings, state, activeId, hasFocus) {
    const isUnified = Boolean(FEAT.hideSidebarProjects);
    if ((!isUnified && !FEAT.recentSection) || !bindings) { removeRecentSection(); return; }
    const { host: sbParent, container: sbGrand } = getSidebarListHost(bindings.sidebar);
    if (!sbParent || !sbGrand) return;

    const summaries = (summariesOf(state)) || {};
    const list = [];
    for (const [id, summary] of Object.entries(summaries)) {
      if (!isSidebarVisibleSummary(id, summary, state)) continue;
      if (isSummaryPinned(id, summary, state)) continue;
      const status = classifySidebarConversation(id, summary, state, activeId, hasFocus);
      const rawTitle = summary.annotations?.title || summary.summary;
      const isLiveOrActiveUntitled =
        !rawTitle &&
        (id === activeId || (status && (status.kind === 'running' || status.kind === 'pending')) ||
          Number(summary.stepCount || 0) > 0);
      if (!rawTitle && !isLiveOrActiveUntitled) continue;
      const title = rawTitle ? String(rawTitle) : L('新对话', 'New conversation');
      const updatedAt = Math.max(protoSeconds(summary.lastModifiedTime), protoSeconds(summary.createdTime));
      const priority = status && status.kind === 'pending' ? 3 : status && status.kind === 'running' ? 2 : 1;
      const projInfo = resolveSummaryProjectInfo(id, summary, bindings.projectLabels, state);
      list.push({ id, title, project: projInfo.name, projectId: projInfo.id, updatedAt, status, priority });
    }
    if (!list.length && !isUnified) { removeRecentSection(); return; }
    list.sort((a, b) => b.priority - a.priority || b.updatedAt - a.updatedAt);
    recentItemsById = new Map(list.map((it) => [it.id, it]));
    const limit = isUnified ? recentPageLimit : recentExpanded ? 8 : 4;
    const items = list.slice(0, limit);
    const total = list.length;
    const nowSec = Math.floor(Date.now() / 1000);
    const mode = isUnified ? 'unified' : 'compact';

    let sec = elementById(UI_AG_CLAUDE_RECENT_SECTION);
    const desiredRef = isUnified ? sbParent.nextSibling : sbParent;
    const wrongParent = !sec || sec.parentElement !== sbGrand;
    const wrongPosition =
      sec && sec.parentElement === sbGrand &&
      (isUnified ? sec.previousSibling !== sbParent : sec.nextSibling !== sbParent);

    if (wrongParent) {
      if (sec) sec.remove();
      sec = newElement('section');
      sec.id = UI_AG_CLAUDE_RECENT_SECTION;
      writeAttr(sec, ATTR_AG_I18N_IGNORE, '1');
      writeAttr(sec, ATTR_ARIA_LABEL, L('最近对话', 'Recents'));
      bindEvent(sec, 'click', (ev) => {
        const newBtn = nearest(ev.target, '[data-ag-recent-new]');
        if (newBtn) {
          stopEvent(ev);
          closeRecentRowMenu();
          if (rtState.projectsViewOpen) closeProjectsView();
          triggerNewConversationFromSidebar(findSidebarBindings() || bindings);
          return;
        }
        const hdr = nearest(ev.target, '[data-ag-recent-toggle]');
        if (hdr) {
          const key = readAttr(sec, ATTR_MODE) === 'unified' ? 'unifiedRecentCollapsed' : 'recentCollapsed';
          rtState[key] = !rtState[key];
          persistUiPrefsToDaemon({ uiState: { [key]: rtState[key] } });
          rtState.recentLastSig = '';
          syncSidebarEnhancements();
          return;
        }
        const more = nearest(ev.target, '[data-ag-recent-more]');
        if (more) {
          if (readAttr(sec, ATTR_MODE) === 'unified') { recentPageLimit += 50; } else { recentExpanded = !recentExpanded; }
          rtState.recentLastSig = '';
          syncSidebarEnhancements();
          return;
        }
        const pinBtn = nearest(ev.target, '[data-ag-recent-pin]');
        if (pinBtn) {
          stopEvent(ev);
          closeRecentRowMenu();
          const cid = readAttr(pinBtn, 'data-ag-recent-pin');
          mutateRecentConversationAnnotation(cid, { pinned: true }, findSidebarBindings() || bindings);
          return;
        }
        const menuBtn = nearest(ev.target, '[data-ag-recent-menu]');
        if (menuBtn) {
          stopEvent(ev);
          const cid = readAttr(menuBtn, 'data-ag-recent-menu');
          const item = recentItemsById.get(cid);
          const r = rectOf(menuBtn);
          openRecentRowMenu(item, r.right + 4, r.bottom + 4);
          return;
        }
        if (nearest(ev.target, SEL_AG_RECENT_RENAME_INPUT)) { ev.stopPropagation(); return; }
        const row = nearest(ev.target, '[data-ag-recent-id]');
        if (row) {
          if (Date.now() - recentLastDragEndTs < 260) return;
          const cid = readAttr(row, 'data-ag-recent-id');
          const renamingId = getRecentRenamingId();
          if (renamingId && renamingId === cid) return;
          closeRecentRowMenu();
          if (rtState.projectsViewOpen) closeProjectsView();
          const curBindings = findSidebarBindings() || bindings;
          navigateSidebarConversation(cid, curBindings);
          scheduleSidebarSync();
        }
      });
      bindConversationRows(sec, 'recent', {
        getItem: id => recentItemsById.get(id), getRenaming: getRecentRenamingId,
        commit: commitRecentInlineRename, menu: openRecentRowMenu, drag: attachConversationDragTransfer,
        dragEnded: ts => { recentLastDragEndTs = ts; },
        navigate(id) {
          if (rtState.projectsViewOpen) closeProjectsView();
          navigateSidebarConversation(id, findSidebarBindings() || bindings);
          scheduleSidebarSync();
        },
      });
      sbGrand.insertBefore(sec, desiredRef);
      rtState.recentLastSig = '';
      lastRecentActiveId = '';
    } else if (wrongPosition) {
      sbGrand.insertBefore(sec, desiredRef);
      rtState.recentLastSig = '';
      lastRecentActiveId = '';
    }

    if (readAttr(sec, ATTR_MODE) !== mode) {
      writeAttr(sec, ATTR_MODE, mode);
      rtState.recentLastSig = '';
      lastRecentActiveId = '';
    }

    const curRenamingId = getRecentRenamingId();
    if (curRenamingId && findOne(sec, SEL_AG_RECENT_RENAME_INPUT)) { return; }

    const isCollapsed = isUnified ? rtState.unifiedRecentCollapsed : rtState.recentCollapsed;
    if (isCollapsed) { setAttr(sec, ATTR_COLLAPSED, '1'); } else if (hasAttr(sec, ATTR_COLLAPSED)) { dropAttr(sec, ATTR_COLLAPSED); }
    const ageById = new Map();
    const ageParts = [];
    const structSig = `${mode}|${FEAT.i18n ? 1 : 0}|${isCollapsed ? 1 : 0}|${isUnified ? recentPageLimit : recentExpanded ? 1 : 0}|${curRenamingId}|${total}|${items
      .map((it) => {
        const age = it.status && it.status.kind !== 'unread' ? '' : formatRelativeAge(it.updatedAt, nowSec);
        const hasAgeSpan = !it.status || (it.status.kind === 'unread' && Boolean(age));
        ageById.set(it.id, age);
        ageParts.push(`${it.id}=${age}`);
        return `${it.id}:${it.title}:${it.project}:${rt.projects?.getConversationBranchBadge?.(it.id) || ''}:${it.status ? `${it.status.kind}-${it.status.subkind}-${it.status.detail || ''}` : 'idle'}:${hasAgeSpan ? 1 : 0}`;
      })
      .join(';')}`;
    const ageSig = ageParts.join('|');
    if (structSig === rtState.recentLastSig) {
      syncRowMeta(sec, 'recent', activeId, lastRecentActiveId, ageSig !== lastRecentAgeSig && ageById, setLeafText);
      lastRecentActiveId = activeId;
      lastRecentAgeSig = ageSig;
      return;
    }
    rtState.recentLastSig = structSig;
    lastRecentAgeSig = ageSig;
    lastRecentActiveId = activeId;
    writeAttr(sec, ATTR_ARIA_LABEL, L('最近对话', 'Recents'));

    const doc = sec.ownerDocument || document;
    const { h: kh } = createDomKit(doc);
    const hdrBtn = actionButton(kh, { className: 'ag-recent-hdr', 'data-ag-recent-toggle': '', 'aria-expanded': !isCollapsed }, kh('span', null, L('最近对话', 'Recents')), classSpan(kh, 'ag-recent-chevron', null, '▾'));
    const headerEl = isUnified
      ? classDiv(kh, 'ag-recent-hdr-bar', null,
          hdrBtn,
          actionButton(kh, { className: 'ag-recent-new-btn', 'data-ag-recent-new': '', title: L('新建对话', 'New conversation'), 'aria-label': L('新建对话', 'New conversation') }, iconPlus16(13, '1.55', {}, doc))
        )
      : hdrBtn;

    const moreEl = isUnified
      ? total > items.length
        ? actionButton(kh, { className: 'ag-recent-more', 'data-ag-recent-more': '' }, FEAT.i18n ? `显示更多（还有 ${total - items.length} 条）` : `Show more (${total - items.length} left)`)
        : null
      : total > 4
        ? actionButton(kh, { className: 'ag-recent-more', 'data-ag-recent-more': '' }, recentExpanded ? L('收起', 'Show less') : L('展开更多', 'Show more'))
        : null;

    const bodyNodes = isCollapsed
      ? []
      : items.length
        ? [
            classDiv(kh, 'ag-recent-list', null,
              items.map(it => renderConversationRow(it, {
                prefix: 'recent', activeId, age: ageById.get(it.id) || '', kh, doc, L, actions: isUnified,
                renaming: isUnified && curRenamingId === it.id,
                branch: rt.projects?.getConversationBranchBadge?.(it.id),
              }))
            ),
            moreEl,
          ]
        : [classDiv(kh, 'ag-recent-empty', null, L('暂无最近对话', 'No recent conversations'))];

    setChildren(sec, headerEl, ...bodyNodes);
  }

  function scheduleSidebarSync() {
    if (rtState.disposed || sidebarSyncTimer) return;
    sidebarSyncTimer = later(() => { sidebarSyncTimer = 0; syncSidebarEnhancements(); }, 90);
  }

  function syncSidebarEnhancements() {
    if (rtState.disposed) return;
    restoreLegacySidebarCjkNodes();
    const unifiedRecentsOn = Boolean(FEAT.hideSidebarProjects);
    if (!FEAT.folderStatus && !FEAT.recentSection && !unifiedRecentsOn) {
      if (sidebarStoreUnsub) {
        sidebarStoreUnsub();
        sidebarStoreUnsub = null;
        rtState.sidebarStoreRef = null;
        lastStoreSnap = null;
      }
      clearAllFolderBadges();
      removeRecentSection();
      syncSidebarHideNativeProjects();
      return;
    }
    const bindings = findSidebarBindings();
    if (!bindings) { syncSidebarHideNativeProjects(); return; }
    if (rtState.sidebarStoreRef !== bindings.store) {
      if (sidebarStoreUnsub) sidebarStoreUnsub();
      rtState.sidebarStoreRef = bindings.store;
      const readSnap = () => {
        const st = bindings.store.getState?.();
        return st && typeof st === 'object'
          ? { root: st, summaries: summariesOf(st), indexes: indexesOf(st), projects: st.sidebarProjects?.projects, convoState: st.conversation?.convoState, viewed: st.conversation?.localLastViewedTimes }
          : null;
      };
      lastStoreSnap = readSnap();
      if (isCallable(bindings.store.subscribe)) {
        sidebarStoreUnsub = bindings.store.subscribe(() => {
          const st = bindings.store.getState?.();
          const prev = lastStoreSnap;
          if (st && prev && st !== prev.root && summariesOf(st) === prev.summaries && indexesOf(st) === prev.indexes && st.sidebarProjects?.projects === prev.projects && st.conversation?.convoState === prev.convoState && st.conversation?.localLastViewedTimes === prev.viewed) {
            prev.root = st;
            return;
          }
          lastStoreSnap = readSnap();
          scheduleSidebarSync();
          if (isNativeProjectsHidden()) scheduleSidebarHideSync();
        });
      } else { sidebarStoreUnsub = null; }
    }
    const state = bindings.store.getState();
    const activeId = getActiveCascadeId();
    const hasFocus = isCallable(document.hasFocus) ? document.hasFocus() : true;
    const bgCandidates = [];
    const summaries = (summariesOf(state)) || {};
    for (const [cid, sum] of Object.entries(summaries)) {
      if (!sum || sum.killed || !isSidebarVisibleSummary(cid, sum, state)) continue;
      const runCls = classifyRunningSubkind(cid, sum, state, null);
      if (runCls && runCls.needsBgLookup) {
        bgCandidates.push({
          id: cid,
          sig: `${protoSeconds(sum.lastModifiedTime)}:${sum.stepCount || 0}:${sum.backgroundTaskCount || 0}`,
        });
      }
    }
    bgStatusClient.syncCandidates(bgCandidates);
    syncFolderStatusBadges(bindings, state, activeId, hasFocus);
    syncRecentSection(bindings, state, activeId, hasFocus);
    rt.sidebarProjects?.sync?.(bindings, state, activeId, hasFocus);
    syncSidebarHideNativeProjects();
    rt.projects?.syncConvProjectTopbar?.();
  }

  const onWindowSidebarEvent = () => scheduleSidebarSync();
  bindEvent(window, 'focus', onWindowSidebarEvent);
  bindEvent(window, 'blur', onWindowSidebarEvent);
  bindEvent(window, 'popstate', onWindowSidebarEvent);

  function dispose() {
    clearPinnedMeasureRetry();
    pinnedDragState = null;
    unbindEvent(document, 'pointerdown', onPinnedRowPointerDown, true);
    unbindPinnedDragWindowListeners();
    clearPinnedComposerDropHighlights();
    unbindEvent(window, 'focus', onWindowSidebarEvent);
    unbindEvent(window, 'blur', onWindowSidebarEvent);
    unbindEvent(window, 'popstate', onWindowSidebarEvent);
    bgStatusClient.dispose();
    if (sidebarStoreUnsub) {
      sidebarStoreUnsub();
      sidebarStoreUnsub = null;
      rtState.sidebarStoreRef = null;
    }
    lastStoreSnap = null;
    bindingsCache = null;
    cachedSidebarActionsCtx = null;
    clearAllFolderBadges();
    removeRecentSection();
    recentRowMenu.dispose();
    hideNativeProjects.dispose();
    restoreLegacySidebarCjkNodes(true);
  }

  return {
    syncSidebarEnhancements, syncSidebarHideNativeProjects, clearSidebarHideNativeProjects, syncPinnedSidebarRowTooltips,
    clearPinnedSidebarRowTooltips, attachConversationDragTransfer, attachFileDragTransfer, hasDroppedContextPayload,
    extractDroppedContextMentions, protoSeconds, isSummaryPinned, isSidebarVisibleSummary, findSidebarBindings,
    getSidebarListHost, navigateSidebarConversation, closeRecentRowMenu, syncRecentSection, scheduleSidebarSync,
    classifySidebarConversation, formatRunningStatusTooltip, formatRunningPillText, formatRunningBreakdownTooltip,
    pickDominantRunningSubkind, formatRelativeAge, openRecentRowMenu, mutateRecentConversationAnnotation,
    triggerNewConversationFromSidebar, dispose,
  };
}
