/**
 * Main Composer Footer Smart Subagent Capsule (#agy-main-subagent-pill) & Selector Menu (#agy-subagent-menu).
 */
import { OWN_FOOTER_PILL_IDS, markOwn, appendNode, bindEvent, dropAttr, elementById, findOne, hasAttr, nearest, newElement, pageElement, readAttr, rectOf, stopEvent, writeAttr, ATTR_AGY_MODEL_WRAP, ATTR_AGY_PICKER_HOST, ATTR_AGY_SUB_PILL, ATTR_AG_I18N_IGNORE, ATTR_DECK_MODEL_BUBBLE, ATTR_NO_DRAG, ATTR_OPEN, ATTR_TESTID, SEL_AGY_COMPOSER_FOOTER, SEL_BUTTON_DECK_MODEL_BUBBLE_HIDDEN, SEL_CONVERSATION_VIEW_AGENT_INPUT_BOX, SEL_SCOPE_BUTTON_FIRST_OF_TYPE, UI_AGY_CAPSULE_PICKER_HOST, UI_AGY_MAIN_SUBAGENT_PILL } from '../../core/dom.mjs';
import { getActiveRouteCid, isArray } from '../../core/env.mjs';
import { getActiveSubagentTabId, isAuxPanelOpen } from './panel-handoff.mjs';
import { getSubagentLabel, renderMainSubagentPill, renderSubagentMenu } from './pills.mjs';
import {
  collectEnrichedChildren, createSubagentLifecycleStore, readLiveReduxSummaries, resetReduxStoreCache,
} from './state.mjs';

export const MAIN_SUBAGENT_PILL_ID = UI_AGY_MAIN_SUBAGENT_PILL;
export const SUBAGENT_MENU_ID = 'agy-subagent-menu';
const byId = (id) => elementById(id);

export function createMainSubagentPillController({ subCacheByCid, isEnabled, isDisposed, onOpenSubagent, onPollActiveChild, onLayoutChange }) {
  const lifecycle = createSubagentLifecycleStore();
  let menuEl = null;
  let menuOpen = false;
  let showHistory = false;
  let hasActiveOrPending = false;

  function closeMenu() {
    menuOpen = false;
    showHistory = false;
    dropAttr(menuEl, ATTR_OPEN);
  }

  function classify(cid = getActiveRouteCid()) {
    const now = Date.now();
    const all = collectEnrichedChildren(cid, {
      metricsPayload: typeof window === 'object' ? window.__ag_last_metrics || null : null,
      reduxSummaries: readLiveReduxSummaries(),
      subCacheByCid,
      now,
    });
    const auxOpen = isAuxPanelOpen();
    const activeTabId = auxOpen ? getActiveSubagentTabId() : '';
    return { auxOpen, activeTabId, ...lifecycle.classify(all, { auxOpen, activeTabId }) };
  }

  function ensureMenu() {
    if (menuEl?.isConnected) return menuEl;
    menuEl = byId(SUBAGENT_MENU_ID);
    if (!menuEl) {
      menuEl = newElement('div');
      menuEl.id = SUBAGENT_MENU_ID;
      writeAttr(menuEl, ATTR_AG_I18N_IGNORE, '1');
      bindEvent(menuEl, 'click', (e) => {
        const hit = nearest(e.target, '[data-agy-toggle-sub-history="1"], button[data-agy-open-sub]');
        if (!hit) return;
        e.stopPropagation();
        if (hasAttr(hit, 'data-agy-toggle-sub-history')) {
          showHistory = !showHistory;
          const p = byId(MAIN_SUBAGENT_PILL_ID);
          if (p) openMenu(p, classify());
          return;
        }
        const cid = readAttr(hit, 'data-agy-open-sub'), lbl = readAttr(hit, 'data-agy-sub-label') || '';
        closeMenu();
        if (cid) onOpenSubagent?.(cid, lbl);
      });
      appendNode(document.body, menuEl);
    }
    markOwn(menuEl);
    return menuEl;
  }

  function openMenu(pill, st) {
    if (isArray(st?.silent)) { for (const ch of st.silent) onPollActiveChild?.(ch.id, { silent: true }); }
    const el = ensureMenu();
    renderSubagentMenu(el, { ...st, showHistory });
    writeAttr(el, ATTR_OPEN, '1');
    menuOpen = true;
    const r = rectOf(pill);
    const mw = el.offsetWidth || 248;
    el.style.left = `${Math.round(Math.max(10, Math.min(r.left, window.innerWidth - mw - 12)))}px`;
    el.style.bottom = `${Math.round(Math.max(10, window.innerHeight - r.top + 8))}px`;
  }

  const handleDocClickOutside = (e) => {
    if (menuOpen && !menuEl?.contains(e.target) && !e.target?.closest?.(`#${MAIN_SUBAGENT_PILL_ID}`)) closeMenu();
  };
  const handleDocKey = (e) => { if (menuOpen && e.key === 'Escape') closeMenu(); };

  function syncMainEntry(mainBoxArg = null, cidArg = undefined) {
    if (isDisposed() || !isEnabled()) { hasActiveOrPending = false; byId(MAIN_SUBAGENT_PILL_ID)?.remove(); closeMenu(); return; }
    const box = mainBoxArg || byId('antigravity.agentSidePanelInputBox') || pageElement(SEL_CONVERSATION_VIEW_AGENT_INPUT_BOX);
    const left = box?.querySelector(SEL_AGY_COMPOSER_FOOTER)?.children?.[0];
    if (!left) { hasActiveOrPending = false; closeMenu(); return; }

    const addBtn = findOne(left, SEL_SCOPE_BUTTON_FIRST_OF_TYPE);
    const hasNative = Array.from(left.children).some(
      (ch) =>
        ch !== addBtn && !ch.hidden && ch.style?.display !== 'none' && !OWN_FOOTER_PILL_IDS.has(ch.id) &&
        ch.id !== UI_AGY_CAPSULE_PICKER_HOST &&
        !hasAttr(ch, ATTR_AGY_PICKER_HOST) &&
        !hasAttr(ch, ATTR_AGY_SUB_PILL) &&
        readAttr(ch, ATTR_AGY_MODEL_WRAP) !== '1' &&
        readAttr(ch, ATTR_DECK_MODEL_BUBBLE) !== 'hidden' &&
        readAttr(ch, ATTR_TESTID) !== 'selected-agent-chip' &&
        ch.tagName !== 'INPUT' &&
        !findOne(ch, SEL_BUTTON_DECK_MODEL_BUBBLE_HIDDEN) &&
        rectOf(ch).width > 1
    );

    const st = classify(cidArg !== undefined ? cidArg : getActiveRouteCid());
    if (isArray(st.silent) && st.silent.length) {
      for (const ch of st.silent) onPollActiveChild?.(ch.id, { silent: true });
    }
    const pollList = isArray(st.pollCandidates) ? st.pollCandidates : st.active;
    hasActiveOrPending = st.active.length > 0 || pollList.length > 0;
    for (const ch of pollList) onPollActiveChild?.(ch.id);

    let pill = byId(MAIN_SUBAGENT_PILL_ID);
    if (hasNative || !st.shouldShowMainPill) {
      if (pill) { pill.remove(); onLayoutChange?.(); }
      closeMenu();
      return;
    }

    if (!pill) {
      pill = newElement('button');
      pill.id = MAIN_SUBAGENT_PILL_ID;
      pill.type = 'button';
      writeAttr(pill, ATTR_NO_DRAG, '');
      writeAttr(pill, ATTR_AG_I18N_IGNORE, '1');
      bindEvent(pill, 'click', (e) => {
        stopEvent(e);
        const cur = classify();
        if (!cur.shouldShowMainPill) return closeMenu();
        if (cur.relevant.length === 1) {
          closeMenu();
          onOpenSubagent?.(cur.relevant[0].id, getSubagentLabel(cur.relevant[0]));
        } else if (menuOpen) closeMenu(); else { showHistory = false; openMenu(pill, cur); }
      });
      bindEvent(pill, 'contextmenu', (e) => {
        const cur = classify();
        if (cur.all.length <= 1) return;
        stopEvent(e);
        showHistory = cur.history.length > 0 && cur.relevant.length <= 1;
        openMenu(pill, cur);
      });
    }
    markOwn(pill);
    if (pill.parentElement !== left) { appendNode(left, pill); onLayoutChange?.(); }
    renderMainSubagentPill(pill, { ...st, historyCount: st.history.length });
    if (menuOpen && menuEl) openMenu(pill, st);
  }

  function removeDom() {
    closeMenu();
    try { menuEl?.remove(); } catch {}
    menuEl = null;
    byId(MAIN_SUBAGENT_PILL_ID)?.remove();
    byId(SUBAGENT_MENU_ID)?.remove();
  }

  return {
    syncMainEntry,
    closeMenu,
    isMenuOpen: () => menuOpen,
    hasActiveWork: () => hasActiveOrPending,
    handleDocClickOutside,
    handleDocKey,
    removeDom,
    dispose() { hasActiveOrPending = false; resetReduxStoreCache(); removeDom(); },
  };
}
