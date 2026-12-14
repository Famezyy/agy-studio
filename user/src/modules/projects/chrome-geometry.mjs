/**
 * Pure geometry & DOM lookup helpers for positioning the Projects overlay
 * and synchronizing `--ag-win-top-bar` across macOS and Windows Electron shells.
 */
import { findAll, findOne, nearest, rectOf, SEL_AUTOMATIONS_BUTTON, SEL_BG_SIDEBAR, SEL_PROJECT_HEADER, UI_AG_CLAUDE_PROJECTS_NAV_BTN } from '../../../../studio/core/dom.mjs';
import { asText, hasDocument, hasWindow, isCallable, isNumeric } from '../../../../studio/core/env.mjs';

export function isTopMenuBarRect(rect, winW = 0) {
  return Boolean(rect && rect.height > 0 && rect.height <= 64 && winW > 200 && rect.width >= winW - 160);
}

export function isTopMenuBarAnchorRect(rect, winW = 0) {
  return Boolean(
    rect && rect.top >= -1 && rect.top <= 4 && rect.height >= 16 && rect.height <= 56 && winW > 200 && rect.width >= winW - 160
  );
}

export function computeProjectsOverlayMetrics({ sidebarRect = null, trackRect = null, topBarPx = 0, winW = 0 } = {}) {
  let r = sidebarRect;
  if (trackRect && trackRect.height > 80 && (!winW || trackRect.width < winW - 160)) { r = trackRect; }
  let leftPx = 0;
  let topPx = 0;
  if (r) {
    if (r.width > 8 && r.right > 8 && (!winW || r.right < winW - 160)) { leftPx = Math.round(r.right); }
    if (r.height > 80 && r.top >= 16 && r.top <= 56) { topPx = Math.round(r.top); }
  }
  if (!topPx && topBarPx > 0) { topPx = Math.round(topBarPx); }
  const collapsed = leftPx < 220;
  const safeLeftPad = collapsed ? Math.max(24, 224 - leftPx) : 24;
  return { leftPx, topPx, collapsed, safeLeftPad };
}

export function isTopMenuBarBgSidebar(el, win = hasWindow() ? window : null) {
  if (!el || !isCallable(el.getBoundingClientRect)) return false;
  const winW = win?.innerWidth ? win.innerWidth : 0;
  return isTopMenuBarRect(rectOf(el), winW);
}

export function findLeftSidebarEl(
  doc = hasDocument() ? document : null,
  win = hasWindow() ? window : null
) {
  if (!doc) return null;
  const anchors = [
    doc.getElementById(UI_AG_CLAUDE_PROJECTS_NAV_BTN),
    findOne(doc, SEL_AUTOMATIONS_BUTTON),
    findOne(doc, SEL_PROJECT_HEADER),
  ];
  for (const anchor of anchors) {
    const sb = isCallable(anchor?.closest) ? nearest(anchor, SEL_BG_SIDEBAR) : null;
    if (sb && !isTopMenuBarBgSidebar(sb, win)) return sb;
  }
  const cands = findAll(doc, SEL_BG_SIDEBAR);
  const winW = win?.innerWidth ? win.innerWidth : 0;
  for (let i = 0; i < cands.length; i += 1) {
    const sb = cands[i];
    const r = rectOf(sb);
    if (r.width > 20 && r.height > 80 && r.right > 0 && (!winW || r.right < winW - 160)) { return sb; }
  }
  for (let i = 0; i < cands.length; i += 1) {
    const sb = cands[i];
    if (sb.tagName === 'ASIDE' || (sb.classList && sb.classList.contains('flex-col'))) return sb;
  }
  return cands[0] || null;
}

export function findLeftSidebarTrackEl(
  sb,
  doc = hasDocument() ? document : null,
  win = hasWindow() ? window : null
) {
  const getStyle =
    isCallable(win?.getComputedStyle)
      ? win.getComputedStyle.bind(win)
      : typeof getComputedStyle === 'function' ? getComputedStyle : null;
  if (!sb || !doc || !getStyle) return sb || null;
  const winW = win?.innerWidth ? win.innerWidth : 0;
  let cur = sb.parentElement;
  for (let i = 0; i < 4 && cur && cur !== doc.body; i += 1, cur = cur.parentElement) {
    let cs = null;
    try { cs = getStyle(cur); } catch {}
    const clip =
      cs && (cs.overflow === 'hidden' || cs.overflowX === 'hidden' || asText(cs.transition).includes('width'));
    if (clip && isCallable(cur.getBoundingClientRect)) {
      const r = rectOf(cur);
      if (r.height > 80 && (!winW || r.width < winW - 160)) return cur;
    }
  }
  return sb;
}

export function measureTopMenuBarHeight(
  doc = hasDocument() ? document : null,
  win = hasWindow() ? window : null
) {
  if (!doc) return 0;
  const cands = findAll(doc, SEL_BG_SIDEBAR);
  const winW = win?.innerWidth ? win.innerWidth : 0;
  for (let i = 0; i < cands.length; i += 1) {
    const r = rectOf(cands[i]);
    if (isTopMenuBarAnchorRect(r, winW)) { return Math.round(r.bottom); }
  }
  return 0;
}

export function syncWinTopBarCssVar(
  topPx,
  doc = hasDocument() ? document : null,
  win = hasWindow() ? window : null
) {
  const resolvedTop = isNumeric(topPx) ? topPx : measureTopMenuBarHeight(doc, win);
  const root = doc ? doc.documentElement : null;
  if (!root || !root.style) return;
  if (resolvedTop > 0) {
    const nextVal = `${resolvedTop}px`;
    if (root.style.getPropertyValue('--ag-win-top-bar') !== nextVal) {
      root.style.setProperty('--ag-win-top-bar', nextVal);
    }
  } else if (root.style.getPropertyValue('--ag-win-top-bar') !== '') { root.style.removeProperty('--ag-win-top-bar'); }
}
