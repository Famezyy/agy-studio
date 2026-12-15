/**
 * Pure geometry & DOM lookup helpers for positioning the Projects overlay
 * and synchronizing `--ag-win-top-bar` across macOS and Windows Electron shells.
 */
import {
  setAttr, setStyle, eventGroup, pageElement, SEL_AUX_PANE_SPLIT_SPLIT_TRANSITION, findAll, findOne, nearest, rectOf,
  SEL_AUTOMATIONS_BUTTON, SEL_BG_SIDEBAR, SEL_PROJECT_HEADER, UI_AG_CLAUDE_PROJECTS_NAV_BTN,
} from '../../core/dom.mjs';
import { asText, hasDocument, hasWindow, isCallable, isNumeric } from '../../core/env.mjs';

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
  let leftPx = 0, topPx = 0;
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
    doc.getElementById(UI_AG_CLAUDE_PROJECTS_NAV_BTN), findOne(doc, SEL_AUTOMATIONS_BUTTON),
    findOne(doc, SEL_PROJECT_HEADER),
  ];
  for (const anchor of anchors) {
    const sb = isCallable(anchor?.closest) ? nearest(anchor, SEL_BG_SIDEBAR) : null;
    if (sb && !isTopMenuBarBgSidebar(sb, win)) return sb;
  }
  const cands = findAll(doc, SEL_BG_SIDEBAR), winW = win?.innerWidth ? win.innerWidth : 0;
  for (let i = 0; i < cands.length; i += 1) {
    const sb = cands[i], r = rectOf(sb);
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
    const clip = cs && (cs.overflow === 'hidden' || cs.overflowX === 'hidden' || asText(cs.transition).includes('width'));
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
  const cands = findAll(doc, SEL_BG_SIDEBAR), winW = win?.innerWidth ? win.innerWidth : 0;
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
    if (root.style.getPropertyValue('--ag-win-top-bar') !== nextVal) { root.style.setProperty('--ag-win-top-bar', nextVal); }
  } else if (root.style.getPropertyValue('--ag-win-top-bar') !== '') { root.style.removeProperty('--ag-win-top-bar'); }
}

export function createOverlayLayout(rtState, pState) {
  let cachedTopBarHeight = -1, cachedTopBarWinW = 0, cachedTopBarDpr = 0;

  const invalidateTopBarHeightCache = () => { cachedTopBarHeight = -1; };

  function getCachedTopMenuBarHeight() {
    const curW = hasWindow() && window.innerWidth ? window.innerWidth : 0;
    const curDpr = hasWindow() && window.devicePixelRatio ? window.devicePixelRatio : 1;
    if (cachedTopBarHeight > 0 && curW === cachedTopBarWinW && curDpr === cachedTopBarDpr && !rtState.projectsViewOpen) {
      return cachedTopBarHeight;
    }
    const h = measureTopMenuBarHeight();
    cachedTopBarHeight = h;
    cachedTopBarWinW = curW;
    cachedTopBarDpr = curDpr;
    return h;
  }

  const listeners = eventGroup(() => [
    [window, 'resize', invalidateTopBarHeightCache], [window, 'popstate', invalidateTopBarHeightCache],
    [window.visualViewport, 'resize', invalidateTopBarHeightCache], [document, 'fullscreenchange', invalidateTopBarHeightCache],
  ]);
  const ensureTopBarCacheListeners = () => { if (hasWindow()) listeners.start(); };

  function positionProjectsOverlay() {
    const topBarPx = getCachedTopMenuBarHeight();
    syncWinTopBarCssVar(topBarPx);
    if (!pState.projectsViewEl || !rtState.projectsViewOpen) return;
    const sidebar = findLeftSidebarEl();
    const track = sidebar ? findLeftSidebarTrackEl(sidebar) : null;
    const winW = hasWindow() && window.innerWidth ? window.innerWidth : 0;
    const sidebarRect = isCallable(sidebar?.getBoundingClientRect) ? rectOf(sidebar) : null;
    const trackRect = track && track !== sidebar && isCallable(track.getBoundingClientRect) ? rectOf(track) : null;
    const { leftPx, topPx, collapsed, safeLeftPad } = computeProjectsOverlayMetrics({ sidebarRect, trackRect, topBarPx, winW, });
    if (topPx > 0) syncWinTopBarCssVar(topPx);
    const el = pState.projectsViewEl;
    setStyle(el, 'left', leftPx + 'px');
    setStyle(el, '--ag-proj-top', topPx + 'px');
    setStyle(el, '--ag-proj-topbar-pl', safeLeftPad + 'px');
    setAttr(el, 'data-sidebar-collapsed', String(collapsed));
  }

  let overlayRaf = 0, overlayDirty = false, overlaySettleTimer = 0;
  function clearProjectsOverlayTimers() {
    if (overlayRaf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(overlayRaf);
    overlayRaf = 0; overlayDirty = false;
    if (overlaySettleTimer) { clearTimeout(overlaySettleTimer); overlaySettleTimer = 0; }
  }
  function scheduleProjectsOverlayPosition() {
    if (rtState.disposed || !rtState.projectsViewOpen) return;
    if (pageElement(SEL_AUX_PANE_SPLIT_SPLIT_TRANSITION)) {
      if (overlaySettleTimer) clearTimeout(overlaySettleTimer);
      overlaySettleTimer = setTimeout(() => { overlaySettleTimer = 0; scheduleProjectsOverlayPosition(); }, 180);
      return;
    }
    if (overlaySettleTimer) { clearTimeout(overlaySettleTimer); overlaySettleTimer = 0; }
    if (overlayRaf) { overlayDirty = true; return; }
    positionProjectsOverlay();
    if (typeof requestAnimationFrame === 'function') {
      overlayRaf = requestAnimationFrame(() => {
        overlayRaf = 0;
        if (overlayDirty) { overlayDirty = false; scheduleProjectsOverlayPosition(); }
      });
    }
  }

  function ensureProjectsSidebarObserver() {
    if (typeof ResizeObserver === 'undefined') return;
    const sb = findLeftSidebarEl(), track = sb ? findLeftSidebarTrackEl(sb) : null;
    if (!sb || (pState.projectsSidebarRoTarget === sb && pState.projectsSidebarRoTrack === track)) return;
    if (pState.projectsSidebarRo) { try { pState.projectsSidebarRo.disconnect(); } catch {} }
    pState.projectsSidebarRoTarget = sb;
    pState.projectsSidebarRoTrack = track;
    pState.projectsSidebarRo = new ResizeObserver(() => scheduleProjectsOverlayPosition());
    try { pState.projectsSidebarRo.observe(sb); if (track && track !== sb) pState.projectsSidebarRo.observe(track); } catch {}
  }

  function disposeOverlay() {
    clearProjectsOverlayTimers();
    if (pState.projectsSidebarRo) {
      try { pState.projectsSidebarRo.disconnect(); } catch {}
      pState.projectsSidebarRo = null;
      pState.projectsSidebarRoTarget = null;
      pState.projectsSidebarRoTrack = null;
    }
    if (document.documentElement?.style?.getPropertyValue?.('--ag-win-top-bar') !== '') {
      document.documentElement?.style?.removeProperty?.('--ag-win-top-bar');
    }
    invalidateTopBarHeightCache();
    listeners.stop();
  }
  return { getCachedTopMenuBarHeight, ensureTopBarCacheListeners, positionProjectsOverlay,
    ensureProjectsSidebarObserver, disposeOverlay };
}
