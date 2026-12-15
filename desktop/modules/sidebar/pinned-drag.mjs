import {
  eventGroup, appendNode, bindEvent, dropAttr, elementById, findOne, nearest, newElement, pageElement, pageElements,
  readAttr, rectOf, stopEvent, unbindEvent, writeAttr, classSpan, ATTR_AG_I18N_IGNORE, ATTR_AG_PD_PROJ_ID,
  ATTR_ARIA_HIDDEN, ATTR_ARIA_LABEL, ATTR_CASCADE_ID, ATTR_DRAG, SEL_AG_PD_COMPOSER_INPUT, SEL_BG_SIDEBAR,
  SEL_CONVERSATION_VIEW, SEL_ID_ANTIGRAVITY_AGENT_SIDE_PANEL_INPUT_BOX, UI_AG_CLAUDE_PROJECTS_VIEW, setChildren,
  iconRecentPin,
} from '../../core/dom.mjs';
import { isCallable } from '../../core/env.mjs';
import { scopeItem } from '../../core/runtime-ctx.mjs';
import { createDomKit } from '../../../studio/shared/dom-kit.mjs';

const ATTR_AG_PINNED_CHAT_DROP = 'data-ag-pinned-chat-drop';
const ATTR_AG_PINNED_GHOST_ACTIVE = 'data-ag-pinned-ghost-active';

export function bindPinnedDrag({ docRoot, frame, state: rtState }, {
  findSidebarBindings, attachConversationDragTransfer, appendDroppedMentionsToPdComposer,
}) {
  /* Bridge native pointer-dragged Pinned Sidebar rows (`[data-testid="conversation-row-sidebar"]`) into composers */
  let pinnedDragState = null, pinnedDragOverCid = null, pinnedDragGhostEl = null;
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
      const ghost = newElement('div', {
        id: 'ag-pinned-drag-ghost', className: 'ag-pinned-drag-ghost', [ATTR_ARIA_HIDDEN]: 'true', [ATTR_AG_I18N_IGNORE]: '1',
      });
      const doc = ghost.ownerDocument || document;
      const { h: kh } = createDomKit(doc);
      setChildren(
        ghost, classSpan(kh, 'ag-pinned-drag-ghost-title', null, st.title),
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
      .forEach((el) => { dropAttr(el, 'data-ag-convo-drop'); if (readAttr(el, ATTR_DRAG) === 'convo') dropAttr(el, ATTR_DRAG); });
  }
  function clearPinnedComposerDropHighlights() { clearPinnedDropZoneHighlightOnly(); removePinnedDragGhost(); }
  function findComposerUnderPoint(x, y) {
    const pdView = pageElement('#ag-claude-projects-view:not([hidden])');
    if (pdView) {
      const pdBox = findOne(pdView, '[data-ag-pd-composer-box]');
      if (pdBox) {
        const pdLeft = nearest(pdBox, '.ag-pd-left') || pdBox, r = rectOf(pdLeft);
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
    const a = findOne(row, 'a[href]'), span = findOne(row, '.flex-col > span');
    const title =
      (span && span.textContent && span.textContent.trim()) || (a && readAttr(a, ATTR_ARIA_LABEL)) || cid.slice(0, 8);
    const rowRect = rectOf(row), sbEl = nearest(row, SEL_BG_SIDEBAR), sbRect = sbEl ? rectOf(sbEl) : null;
    pinnedDragState = {
      id: cid, title, startX: ev.clientX, startY: ev.clientY, active: false,
      grabOffsetX: rowRect.width > 0 ? Math.max(12, Math.min(rowRect.width - 12, ev.clientX - rowRect.left)) : 48,
      grabOffsetY: rowRect.height > 0 ? Math.max(8, Math.min(rowRect.height - 8, ev.clientY - rowRect.top)) : 16,
      rowWidth: rowRect.width > 0 ? Math.max(168, Math.min(248, Math.round(rowRect.width))) : 216,
      sidebarRight: sbRect && sbRect.width > 0 ? sbRect.right : rowRect.right || 256
    };
    pointerEvents.start();
  };
  const onPinnedRowPointerMove = (ev) => {
    if (!pinnedDragState || rtState.disposed) return;
    if (ev.altKey) { clearPinnedComposerDropHighlights(); return; }
    const dx = ev.clientX - pinnedDragState.startX, dy = ev.clientY - pinnedDragState.startY;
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
      } else { setPinnedChatDragOverTarget(null); writeAttr(hit.el, 'data-ag-convo-drop', 'true'); }
    }
  };
  const onPinnedRowPointerUp = (ev) => {
    if (!pinnedDragState) return;
    const st = pinnedDragState;
    pinnedDragState = null;
    pointerEvents.stop();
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
            kind: 'conversation', label: st.title,
            scopeItem: scopeItem('conversation', {
              $typeName: 'exa.codeium_common_pb.ConversationScopeItem', id: st.id, title: st.title, source: ''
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
          payload: { cascadeId: targetCid, payload: { type: 'conversation', conversationId: st.id, title: st.title } }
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
    pointerEvents.stop();
    clearPinnedComposerDropHighlights();
  };
  const pointerEvents = eventGroup(() => [
    [window, 'pointermove', onPinnedRowPointerMove, true], [window, 'pointerup', onPinnedRowPointerUp, true],
    [window, 'pointercancel', onPinnedRowPointerCancel, true],
  ]);
  bindEvent(document, 'pointerdown', onPinnedRowPointerDown, true);
  return () => {
    pinnedDragState = null;
    unbindEvent(document, 'pointerdown', onPinnedRowPointerDown, true);
    pointerEvents.stop();
    clearPinnedComposerDropHighlights();
  };
}
