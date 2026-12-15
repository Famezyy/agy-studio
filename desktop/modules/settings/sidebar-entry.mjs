/**
 * Left Sidebar Top-Navigation Entry for AGY Studio Settings (`#agy-studio-sidebar-entry`).
 * Mounts Pure-DOM button after the Extensions/Plugins group inside `[data-testid="sidebar-navigation-items"]`
 * (above the divider & Pinned section), toggles the unified right settings drawer, and syncs active/a11y state.
 */
import {
  appendNode, bindEvent, elementById, findOne, hasAttr, markOwn, newElement, pageElement, setAttr, setChildren,
  setLeafText, stopEvent, writeAttr, classSpan, ATTR_AGY_MAGA_SETTINGS_OPEN, ATTR_AG_I18N_IGNORE, ATTR_ARIA_EXPANDED,
  ATTR_ARIA_LABEL, ATTR_NO_DRAG, ATTR_TESTID, SEL_AUTOMATIONS_BUTTON, SEL_SIDEBAR_NAVIGATION_ITEMS,
  UI_AG_CLAUDE_PROJECTS_NAV_BTN,
} from '../../core/dom.mjs';
import { h } from '../../../studio/shared/dom-kit.mjs';
import { SIDEBAR_ENTRY_ID, createStudioSidebarIcon } from './constants.mjs';

const SEL_PLUGINS_ANCHOR = '[data-testid="plugins-button"], a[href="/customizations"], a[href^="/customizations"]';
const SEL_FALLBACK_CLASS_TPL = '[data-testid="plugins-button"], a[href="/customizations"], button, a';

function normalizeNavButtonClass(raw) {
  const cls = String(raw || '').replace(/\bbg-sidebar-secondary\b/g, 'bg-transparent').trim();
  return cls || 'agy-button inline-flex items-center w-full justify-start min-w-0 gap-2 px-2.5 py-1.5 rounded-lg';
}

function resolveAnchorTarget() {
  const navList = pageElement(SEL_SIDEBAR_NAVIGATION_ITEMS);
  const autoBtn = pageElement(SEL_AUTOMATIONS_BUTTON);
  if (navList) {
    const tplBtn = autoBtn || findOne(navList, SEL_FALLBACK_CLASS_TPL);
    return { mode: 'append', parent: navList, anchor: null, tplBtn };
  }
  const parent = autoBtn?.parentElement || null;
  if (!parent) return null;
  const pluginsEl = findOne(parent, SEL_PLUGINS_ANCHOR);
  let anchor = pluginsEl;
  while (anchor && anchor.parentElement && anchor.parentElement !== parent) anchor = anchor.parentElement;
  if (!anchor || anchor.parentElement !== parent) {
    const projBtn = elementById(UI_AG_CLAUDE_PROJECTS_NAV_BTN);
    anchor = projBtn && projBtn.parentElement === parent ? projBtn : autoBtn;
  }
  return { mode: 'after', parent, anchor, tplBtn: autoBtn };
}

export function createStudioSidebarEntry({ isDrawerOpen, toggleDrawer, getLabel, getAriaLabel } = {}) {
  function syncState(btn = elementById(SIDEBAR_ENTRY_ID)) {
    if (!btn) return;
    const open = isDrawerOpen
      ? Boolean(isDrawerOpen())
      : Boolean(typeof document === 'object' && hasAttr(document.body, ATTR_AGY_MAGA_SETTINGS_OPEN));
    setAttr(btn, ATTR_ARIA_EXPANDED, open ? 'true' : 'false');
    setAttr(btn, 'data-active', open ? 'true' : 'false');
    const aria = String(getAriaLabel?.() || getLabel?.() || '');
    if (aria) {
      setAttr(btn, ATTR_ARIA_LABEL, aria);
      if (btn.title !== aria) btn.title = aria;
    }
    const lblEl = findOne(btn, '.agy-studio-nav-label');
    const text = String(getLabel?.() || '');
    if (lblEl && text) setLeafText(lblEl, text);
  }

  function sync() {
    const target = resolveAnchorTarget();
    if (!target) return false;
    let btn = elementById(SIDEBAR_ENTRY_ID);
    if (!btn) {
      btn = newElement('button', {
        id: SIDEBAR_ENTRY_ID, type: 'button', [ATTR_TESTID]: SIDEBAR_ENTRY_ID,
      });
      markOwn(btn);
      writeAttr(btn, ATTR_AG_I18N_IGNORE, '1');
      writeAttr(btn, ATTR_NO_DRAG, '');
      setChildren(
        btn,
        classSpan(h, 'shrink-0 flex items-center', null, createStudioSidebarIcon(document)),
        classSpan(h, 'truncate agy-studio-nav-label', null, String(getLabel?.() || ''))
      );
      bindEvent(btn, 'click', (e) => {
        stopEvent(e);
        toggleDrawer?.();
      });
    } else {
      markOwn(btn);
    }
    const nextCls = normalizeNavButtonClass(target.tplBtn?.className);
    if (btn.className !== nextCls) btn.className = nextCls;
    const wasFocused = typeof document === 'object' && document.activeElement === btn;
    let moved = false;
    if (target.mode === 'append') {
      if (btn.parentElement !== target.parent || target.parent.lastElementChild !== btn) {
        appendNode(target.parent, btn);
        moved = true;
      }
    } else if (target.anchor && (btn.parentElement !== target.parent || btn.previousElementSibling !== target.anchor)) {
      target.anchor.insertAdjacentElement('afterend', btn);
      moved = true;
    }
    if (moved && wasFocused && document.activeElement !== btn) {
      try { btn.focus({ preventScroll: true }); } catch {}
    }
    syncState(btn);
    return true;
  }

  function dispose() {
    elementById(SIDEBAR_ENTRY_ID)?.remove();
  }

  return { sync, syncState, dispose };
}
