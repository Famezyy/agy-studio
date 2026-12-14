/**
 * Main Composer Footer Smart Subagent Capsule (#agy-main-subagent-pill) & Selector Menu (#agy-subagent-menu).
 */
import { OWN_FOOTER_PILL_IDS, markOwn } from '../../core/dom.mjs';
import { getActiveRouteCid } from '../../core/env.mjs';
import { getActiveSubagentTabId, isAuxPanelOpen } from './panel-handoff.mjs';
import { getSubagentLabel, renderMainSubagentPill, renderSubagentMenu } from './pills.mjs';
import { collectEnrichedChildren, createSubagentLifecycleStore, readLiveReduxSummaries, resetReduxStoreCache } from './state.mjs';

export const MAIN_SUBAGENT_PILL_ID = 'agy-main-subagent-pill';
export const SUBAGENT_MENU_ID = 'agy-subagent-menu';
const byId = (id) => document.getElementById(id);

export function createMainSubagentPillController({ subCacheByCid, isEnabled, isDisposed, onOpenSubagent, onPollActiveChild, onLayoutChange }) {
  const lifecycle = createSubagentLifecycleStore();
  let menuEl = null;
  let menuOpen = false;
  let showHistory = false;
  let hasActiveOrPending = false;

  function closeMenu() {
    menuOpen = false;
    showHistory = false;
    menuEl?.removeAttribute('data-open');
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
      menuEl = document.createElement('div');
      menuEl.id = SUBAGENT_MENU_ID;
      menuEl.setAttribute('data-ag-i18n-ignore', '1');
      menuEl.addEventListener('click', (e) => {
        const hit = e.target?.closest?.('[data-agy-toggle-sub-history="1"], button[data-agy-open-sub]');
        if (!hit) return;
        e.stopPropagation();
        if (hit.hasAttribute('data-agy-toggle-sub-history')) {
          showHistory = !showHistory;
          const p = byId(MAIN_SUBAGENT_PILL_ID);
          if (p) openMenu(p, classify());
          return;
        }
        const cid = hit.getAttribute('data-agy-open-sub'), lbl = hit.getAttribute('data-agy-sub-label') || '';
        closeMenu();
        if (cid) onOpenSubagent?.(cid, lbl);
      });
      document.body.appendChild(menuEl);
    }
    markOwn(menuEl);
    return menuEl;
  }

  function openMenu(pill, st) {
    if (Array.isArray(st?.silent)) {
      for (const ch of st.silent) onPollActiveChild?.(ch.id, { silent: true });
    }
    const el = ensureMenu();
    renderSubagentMenu(el, { ...st, showHistory });
    el.setAttribute('data-open', '1');
    menuOpen = true;
    const r = pill.getBoundingClientRect();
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
    const box = mainBoxArg || byId('antigravity.agentSidePanelInputBox') || document.querySelector('[data-testid="conversation-view"] [data-testid="agent-input-box"]');
    const left = box?.querySelector('.agy-composer-footer')?.children?.[0];
    if (!left) { hasActiveOrPending = false; closeMenu(); return; }

    const addBtn = left.querySelector(':scope > button:first-of-type');
    const hasNative = Array.from(left.children).some(
      (ch) =>
        ch !== addBtn &&
        !ch.hidden &&
        ch.style?.display !== 'none' &&
        !OWN_FOOTER_PILL_IDS.has(ch.id) &&
        ch.id !== 'agy-capsule-picker-host' &&
        !ch.hasAttribute('data-agy-picker-host') &&
        !ch.hasAttribute('data-agy-sub-pill') &&
        ch.getAttribute?.('data-agy-model-wrap') !== '1' &&
        ch.getAttribute?.('data-deck-model-bubble') !== 'hidden' &&
        ch.getAttribute?.('data-testid') !== 'selected-agent-chip' &&
        ch.tagName !== 'INPUT' &&
        !ch.querySelector?.('button[data-deck-model-bubble="hidden"]') &&
        ch.getBoundingClientRect().width > 1
    );

    const st = classify(cidArg !== undefined ? cidArg : getActiveRouteCid());
    if (Array.isArray(st.silent) && st.silent.length) {
      for (const ch of st.silent) onPollActiveChild?.(ch.id, { silent: true });
    }
    const pollList = Array.isArray(st.pollCandidates) ? st.pollCandidates : st.active;
    hasActiveOrPending = st.active.length > 0 || pollList.length > 0;
    for (const ch of pollList) onPollActiveChild?.(ch.id);

    let pill = byId(MAIN_SUBAGENT_PILL_ID);
    if (hasNative || !st.shouldShowMainPill) {
      if (pill) { pill.remove(); onLayoutChange?.(); }
      closeMenu();
      return;
    }

    if (!pill) {
      pill = document.createElement('button');
      pill.id = MAIN_SUBAGENT_PILL_ID;
      pill.type = 'button';
      pill.setAttribute('data-no-drag', '');
      pill.setAttribute('data-ag-i18n-ignore', '1');
      pill.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const cur = classify();
        if (!cur.shouldShowMainPill) return closeMenu();
        if (cur.relevant.length === 1) {
          closeMenu();
          onOpenSubagent?.(cur.relevant[0].id, getSubagentLabel(cur.relevant[0]));
        } else if (menuOpen) closeMenu();
        else { showHistory = false; openMenu(pill, cur); }
      });
      pill.addEventListener('contextmenu', (e) => {
        const cur = classify();
        if (cur.all.length <= 1) return;
        e.preventDefault();
        e.stopPropagation();
        showHistory = cur.history.length > 0 && cur.relevant.length <= 1;
        openMenu(pill, cur);
      });
    }
    markOwn(pill);
    if (pill.parentElement !== left) { left.appendChild(pill); onLayoutChange?.(); }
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
