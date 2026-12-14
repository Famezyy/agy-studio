/**
 * Overview <-> Auxiliary Side-Panel Choreography, Mutual Exclusion & 50/50 Split Pre-Arming.
 */
import { bindEvent, dropAttr, findOne, hasAttr, nearest, pageElements, reactFiberKey, readAttr, rectOf, unbindEvent, writeAttr, ATTR_AGY_MAGA_SETTINGS_OPEN, ATTR_AGY_MOTION, ATTR_ARIA_EXPANDED, ATTR_ARIA_HIDDEN, ATTR_CASCADE_ID, ATTR_SPLIT_TRANSITION, SEL_AUTOSCROLL_VIEWPORT, SEL_AUX_PANE_SPLIT, SEL_BUTTON_TOGGLE_AUX_SIDEBAR, SEL_BUTTON_TOGGLE_OVERVIEW_PANEL, SEL_CONVERSATION_VIEW, SEL_OVERVIEW_PANEL_HOST, SEL_SUBAGENT_TAB_CONVERSATION } from '../../core/dom.mjs';
import {
  getActiveRouteCid, hasWindow, isCallable, isFiniteNumber, isRecord, isString, trimText,
} from '../../core/env.mjs';

const ATTR_AGY_SUB_SWITCHING = 'data-agy-sub-switching';


export const SUBAGENT_NODE_SEL = '[data-testid="subagent-node"]';
const S_AUX_BTN = SEL_BUTTON_TOGGLE_AUX_SIDEBAR;
const S_OV_BTN = SEL_BUTTON_TOGGLE_OVERVIEW_PANEL;
const S_SPLIT = SEL_AUX_PANE_SPLIT;
const S_OV_HOST = SEL_OVERVIEW_PANEL_HOST;
const S_CONV = SEL_SUBAGENT_TAB_CONVERSATION;
const S_SCR = '.agy-scroll-bottom';
const A_HANDOFF = 'data-agy-panel-handoff';
const A_SET = ATTR_AGY_MAGA_SETTINGS_OPEN;
const V_RES = '--agy-hold-ov-reserve';
const V_GUT = '--agy-hold-ov-gutter';
const qs = (s, r = document) => findOne(r, s) || null;
const auxBtnEl = () => qs(S_AUX_BTN);
const ovBtnEl = () => qs(S_OV_BTN);
const splitEl = () => qs(S_SPLIT);
const fiberOf = (el) => { if (!el) return null; const k = reactFiberKey(el); return k ? el[k] : null; };

export function isAuxPanelOpen() {
  const b = auxBtnEl();
  if (b) return readAttr(b, ATTR_ARIA_EXPANDED) === 'true';
  const aux = splitEl()?.children?.[2];
  return Boolean(aux && rectOf(aux).width > 40);
}

export const isOverviewOpen = () => readAttr(ovBtnEl(), 'aria-pressed') === 'true';

export function getActiveSubagentTabId() {
  try {
    const m = (new URLSearchParams(location.search).get('tab') || '').match(/^subagent_convo__(.+)$/);
    return m ? m[1] : '';
  } catch { return ''; }
}

export function extractSubagentNodeCascadeId(node) {
  if (!node) return '';
  const direct = trimText(readAttr(node, ATTR_CASCADE_ID));
  if (direct) return direct;
  try {
    let f = fiberOf(node);
    for (let i = 0; i < 6 && f; i++, f = f.return) {
      const p = f.memoizedProps || {};
      const raw = p.conversationId || p.cascadeId || p.id;
      if (isString(raw) && raw.trim()) return raw.trim();
    }
  } catch {}
  return '';
}

export function findNativeSubagentNode(subId, label) {
  const nodes = pageElements(SUBAGENT_NODE_SEL);
  for (const n of nodes) if (extractSubagentNodeCascadeId(n) === subId) return n;
  if (label) {
    const lo = label.toLowerCase();
    for (const n of nodes) {
      const t = (n.textContent || '').trim().toLowerCase();
      if (t === lo || t.includes(`(${lo})`)) return n;
    }
  }
  return null;
}

export function pushSubagentTab(subId) {
  try {
    const u = new URL(location.href);
    u.searchParams.set('tab', `subagent_convo__${subId}`);
    history.pushState(history.state, '', u.pathname + u.search + u.hash);
    window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
  } catch {}
}

export function createPanelHandoffController({ studioPrefs, isDisposed, closeMenu, onAfterPanelSync }) {
  let prevAux = null;
  let prevOv = null;
  let guardUntil = 0;
  let restoreCid = '';
  let holdRes = '0px';
  let holdGut = '0px';
  let holdTarget = null;
  let replaying = false;
  let bootedPreArm = false;
  let armedSplit = null;
  let armedWinW = 0;
  let preArmT = 0;
  let switchT = 0;
  let switchRaf = 0;
  const autoOpened = new Set();
  const timers = new Set();
  const hTimers = new Set();
  const afTimers = new Set();
  const rafs = new Set();
  let af = { cid: '', vp: null, detached: false, lastClickTs: 0, cleanup: null };

  const rootEl = () => document.documentElement;
  const drawerOpen = () => Boolean(hasAttr(document.body, A_SET) || hasAttr(rootEl(), A_SET));
  const hAttr = () => readAttr(holdTarget, A_HANDOFF) || readAttr(qs(S_OV_HOST), A_HANDOFF) || '';
  const rKey = () => getActiveRouteCid() || '__current__';
  const resetHold = () => { restoreCid = ''; holdRes = '0px'; holdGut = '0px'; };

  function reducedMotion() {
    const ml = studioPrefs?.get?.()?.motionLevel || readAttr(rootEl(), ATTR_AGY_MOTION);
    if (ml === 'reduced' || ml === 'off') return true;
    try { return Boolean(window?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches); } catch { return false; }
  }

  function later(fn, ms, pool = timers) {
    const id = setTimeout(() => { pool.delete(id); if (!isDisposed()) fn(); }, ms);
    pool.add(id);
    return id;
  }

  function raf(fn) {
    const id = requestAnimationFrame(() => { rafs.delete(id); if (!isDisposed()) fn(); });
    rafs.add(id);
    return id;
  }

  const clearPool = (p) => { for (const id of p) clearTimeout(id); p.clear(); };
  const unbindAf = () => { try { af.cleanup?.(); } catch {} af.vp = null; af.cleanup = null; };
  const reattachAf = () => { af.detached = false; af.lastClickTs = 0; };

  function isScrollBtnVisible(btn) {
    if (!btn?.isConnected || btn.hidden || readAttr(btn, ATTR_ARIA_HIDDEN) === 'true') return false;
    const cl = btn.classList, st = btn.style;
    if (cl && (cl.contains('hidden') || cl.contains('opacity-0') || cl.contains('pointer-events-none'))) return false;
    return !(st && (st.display === 'none' || st.opacity === '0' || st.pointerEvents === 'none' || st.visibility === 'hidden'));
  }

  function bindAf(conv, cid) {
    const vp = qs(SEL_AUTOSCROLL_VIEWPORT, conv);
    if (!vp) { unbindAf(); return null; }
    if (af.vp === vp && af.cid === cid) return vp;
    unbindAf();
    const isNew = af.cid !== cid;
    af.cid = cid;
    af.vp = vp;
    if (isNew) reattachAf();
    const host = nearest(vp, '[data-autoscroll-overlay-host]') || conv;
    let lastTop = vp.scrollTop || 0;
    const ls = [
      [vp, 'wheel', (e) => { if (Number(e?.deltaY || 0) < 0) af.detached = true; }, { passive: true }],
      [vp, 'pointerdown', (e) => { if (nearest(e?.target, S_SCR)) reattachAf(); else if (e?.target === vp) af.detached = true; }, { passive: true }],
      [vp, 'keydown', (e) => {
        if (e?.key === 'PageUp' || e?.key === 'ArrowUp' || e?.key === 'Home') af.detached = true;
        else if (e?.key === 'End') reattachAf();
      }, { passive: true }],
      [vp, 'scroll', () => {
        const top = vp.scrollTop || 0;
        const dist = Math.max(0, (vp.scrollHeight || 0) - (vp.clientHeight || 0) - top);
        if (dist <= 28) { if (af.detached) reattachAf(); } else if (top < lastTop - 4) af.detached = true;
        lastTop = top;
      }, { passive: true }],
      [host, 'click', (e) => { if (!replaying && nearest(e?.target, S_SCR)) reattachAf(); }, true],
    ];
    for (const [t, ev, fn, opt] of ls) bindEvent(t, ev, fn, opt);
    af.cleanup = () => { for (const [t, ev, fn, opt] of ls) unbindEvent(t, ev, fn, opt); };
    return vp;
  }

  function syncSubagentAutoFollow({ forceReset = false } = {}) {
    if (isDisposed() || !isAuxPanelOpen()) { unbindAf(); clearPool(afTimers); return false; }
    const conv = qs(S_CONV);
    const cid = readAttr(conv, ATTR_CASCADE_ID) || getActiveSubagentTabId();
    if (!conv || !cid) return false;
    if (forceReset) reattachAf();
    if (!bindAf(conv, cid) || af.detached) return false;
    const btn = qs(S_SCR, conv);
    const now = Date.now();
    if (isScrollBtnVisible(btn) && now - af.lastClickTs >= 180) {
      af.lastClickTs = now;
      safeClick(btn);
      return true;
    }
    return false;
  }

  function settleAf(cid = '') {
    clearPool(afTimers);
    if (cid) { af.cid = cid; reattachAf(); }
    raf(() => syncSubagentAutoFollow());
    for (const ms of [140, 360, 580]) later(() => syncSubagentAutoFollow(), ms, afTimers);
  }

  const clrHold = (n) => { try { const s = n?.style; s?.removeProperty?.(V_RES); s?.removeProperty?.(V_GUT); dropAttr(n, A_HANDOFF); } catch {} };

  function setHoldCss(res, gut, attr) {
    const h = qs(S_OV_HOST);
    if (res === null) {
      const p = holdTarget; holdTarget = null; clrHold(p);
      if (h && h !== p && hasAttr(h, A_HANDOFF)) clrHold(h);
      return;
    }
    const n = (res === undefined && holdTarget?.isConnected !== false && holdTarget) || h || document.body;
    if (holdTarget && holdTarget !== n) clrHold(holdTarget);
    if (!(holdTarget = n)) return;
    try {
      const s = n.style;
      if (res !== undefined) { s?.setProperty?.(V_RES, res); s?.setProperty?.(V_GUT, gut); }
      if (attr) writeAttr(n, A_HANDOFF, attr);
    } catch {}
  }

  const clearHandoff = () => { clearPool(hTimers); setHoldCss(null); };

  function safeClick(el) {
    if (!el || !isCallable(el.click)) return;
    replaying = true;
    try { el.click(); } finally { replaying = false; }
  }

  function ovCtxInfo() {
    let f = fiberOf(qs(S_OV_HOST));
    for (let i = 0; i < 14 && f; i++, f = f.return) {
      const v = f.memoizedProps?.value;
      if (v && typeof v === 'object' && 'breakpoint' in v && 'presentation' in v) {
        return { breakpoint: v.breakpoint, presentation: v.presentation, cascadeId: v.cascadeId, hydrated: v.hydrated !== false };
      }
    }
    return null;
  }

  function preArmEqual() {
    const split = splitEl();
    if (!split || isAuxPanelOpen() || hasAttr(split, ATTR_SPLIT_TRANSITION)) return false;
    const curWinW = hasWindow() ? (window.innerWidth || 0) : 0;
    if (armedSplit === split && armedWinW === curWinW) return false;
    let f = fiberOf(split), onResize = null, unit = '%', hasU = false, sideW = null, baseW = null;
    for (let i = 0; i < 16 && f; i++, f = f.return) {
      const p = f.memoizedProps;
      if (!isRecord(p)) continue;
      if (!onResize && isCallable(p.onResize)) onResize = p.onResize;
      if (!hasU && isString(p.auxPaneWidthUnit) && p.auxPaneWidthUnit) { unit = p.auxPaneWidthUnit; hasU = true; }
      else if (!hasU && isString(p.baseSizing?.unit) && p.baseSizing.unit) unit = p.baseSizing.unit;
      if (sideW === null && isFiniteNumber(p.sidePanelWidth)) sideW = p.sidePanelWidth;
      if (baseW === null && isFiniteNumber(p.baseSizing?.size) && p.baseSizing.size > 0) baseW = p.baseSizing.size;
      if (onResize && hasU && sideW !== null) break;
    }
    if (!isCallable(onResize)) return false;
    const curW = sideW ?? baseW;
    const targetW = unit === '%' ? 50 : Math.round((split.getBoundingClientRect?.().width || 0) / 2) || 480;
    if (curW !== null && Math.abs(curW - targetW) < 0.5) { armedSplit = split; armedWinW = curWinW; return false; }
    try { onResize(targetW); armedSplit = split; armedWinW = curWinW; return true; } catch { return false; }
  }

  function schedulePreArm() {
    if (preArmT) { clearTimeout(preArmT); timers.delete(preArmT); }
    preArmT = later(() => {
      preArmT = 0;
      if (!isAuxPanelOpen() && !hasAttr(splitEl(), ATTR_SPLIT_TRANSITION)) preArmEqual();
    }, 560);
  }

  function readOvHold() {
    const st = qs(S_OV_HOST)?.style;
    const r = (st?.getPropertyValue?.('--overview-panel-reserve') || '').trim();
    const g = (st?.getPropertyValue?.('--overview-panel-gutter-reserve') || '').trim();
    if ((r && r !== '0' && r !== '0px') || (g && g !== '0' && g !== '0px')) return { reserve: r || '0px', gutter: g || '0px' };
    if (readAttr(qs(SEL_CONVERSATION_VIEW), 'data-overview-gutter-reserve') === 'true') return { reserve: '0px', gutter: '336px' };
    return { reserve: '0px', gutter: '0px' };
  }

  function armAuxHold(allowFallback = false) {
    if (reducedMotion()) return false;
    let res = holdRes || '0px', gut = holdGut || '0px';
    if (res === '0px' && gut === '0px' && allowFallback && ((splitEl()?.getBoundingClientRect?.().width || window?.innerWidth || 0) >= 960)) gut = '336px';
    if (res === '0px' && gut === '0px') return false;
    setHoldCss(res, gut, 'aux-to-ov-closing');
    return true;
  }

  function ovToAuxHandoff(openAction) {
    clearPool(hTimers);
    const { reserve, gutter } = readOvHold();
    preArmEqual();
    holdRes = reserve;
    holdGut = gutter;
    setHoldCss(reserve, gutter, 'ov-to-aux-closing');
    guardUntil = Date.now() + 750;
    const ob = ovBtnEl();
    if (ob && isOverviewOpen()) { restoreCid = rKey(); safeClick(ob); prevOv = false; }
    const red = reducedMotion();
    later(() => { setHoldCss(undefined, undefined, 'ov-to-aux-opening'); openAction?.(); }, red ? 0 : 120, hTimers);
    later(clearHandoff, red ? 60 : 640, hTimers);
  }

  function replayOv({ routeCheck = '', held = false, clearOnFirst = false } = {}) {
    let sentAt = 0;
    const okR = () => !routeCheck || rKey() === routeCheck;
    const clickOv = () => {
      const ob = ovBtnEl();
      if (!ob || ob.disabled || isOverviewOpen()) return false;
      sentAt = Date.now();
      safeClick(ob);
      prevOv = isOverviewOpen();
      return true;
    };
    later(() => {
      if ((!routeCheck || !isAuxPanelOpen()) && okR()) {
        clickOv();
        if (clearOnFirst && isOverviewOpen()) restoreCid = '';
      }
    }, reducedMotion() ? 0 : 240, hTimers);
    later(() => {
      if ((!sentAt || Date.now() - sentAt >= 200) && !isAuxPanelOpen() && okR() && !isOverviewOpen()) clickOv();
      resetHold();
      if (held) clearHandoff();
    }, 540, hTimers);
  }

  function restoreOvIfNeeded() {
    if (drawerOpen() || !restoreCid) return false;
    const rk = rKey();
    if (restoreCid !== rk || isOverviewOpen()) { resetHold(); return false; }
    guardUntil = Date.now() + 750;
    clearPool(hTimers);
    replayOv({ routeCheck: rk, held: armAuxHold(false), clearOnFirst: true });
    return true;
  }

  function ensureDefaultOverviewOpen({ ignoreGuard = false } = {}) {
    if (drawerOpen()) return;
    const cid = getActiveRouteCid();
    if (!cid || autoOpened.has(cid) || isAuxPanelOpen()) return;
    if (!ignoreGuard && Date.now() < guardUntil) return;
    if (hTimers.size > 0 || hAttr() || qs(`${S_SPLIT}[data-split-transition]`)) return;
    const ob = ovBtnEl();
    if (!ob || ob.disabled) return;
    const ctx = ovCtxInfo();
    if (ctx && ((ctx.cascadeId && ctx.cascadeId !== cid) || !ctx.hydrated || ctx.presentation === 'dropdown' || ctx.breakpoint === 'small')) return;
    autoOpened.add(cid);
    if (!isOverviewOpen()) { safeClick(ob); prevOv = isOverviewOpen(); }
  }

  function enforcePanelMutualExclusion() {
    const auxOpen = isAuxPanelOpen(), ovOpen = isOverviewOpen(), now = Date.now();
    if (prevAux === null || prevOv === null) {
      prevAux = auxOpen;
      prevOv = ovOpen;
      if (!auxOpen && !bootedPreArm) { bootedPreArm = true; preArmEqual(); }
      return;
    }
    const auxOpened = !prevAux && auxOpen, auxClosed = prevAux && !auxOpen, ovClosed = prevOv && !ovOpen, ovOpened = !prevOv && ovOpen;
    prevAux = auxOpen;
    prevOv = ovOpen;
    if (drawerOpen()) return;
    const cid = getActiveRouteCid();
    if (ovClosed && now >= guardUntil && !restoreCid && cid) autoOpened.add(cid);
    if (auxOpened || auxClosed) { armedSplit = null; armedWinW = 0; }
    if (auxClosed) {
      schedulePreArm();
      if (!restoreOvIfNeeded() && cid && !autoOpened.has(cid)) {
        const d = reducedMotion() ? 0 : 280;
        guardUntil = Math.max(guardUntil, now + d);
        later(() => ensureDefaultOverviewOpen({ ignoreGuard: true }), d);
      }
    }
    if (now < guardUntil) return;
    if (auxOpened) {
      if (hAttr() === 'aux-to-ov-closing') clearHandoff();
      if (ovOpen) {
        guardUntil = now + 500;
        ({ reserve: holdRes, gutter: holdGut } = readOvHold());
        const ob = ovBtnEl();
        if (ob) { restoreCid = rKey(); safeClick(ob); prevOv = false; }
      }
    } else if (ovOpened && auxOpen) {
      guardUntil = now + 500;
      const ab = auxBtnEl();
      if (ab) { safeClick(ab); prevAux = false; }
    }
  }

  function pulseSwitch() {
    const conv = qs(S_CONV);
    if (!conv) return;
    dropAttr(conv, ATTR_AGY_SUB_SWITCHING);
    if (switchT) { clearTimeout(switchT); timers.delete(switchT); switchT = 0; }
    if (switchRaf) { cancelAnimationFrame(switchRaf); rafs.delete(switchRaf); switchRaf = 0; }
    switchRaf = raf(() => {
      switchRaf = 0;
      if (!conv.isConnected) return;
      writeAttr(conv, ATTR_AGY_SUB_SWITCHING, '1');
      if (switchT) { clearTimeout(switchT); timers.delete(switchT); }
      switchT = later(() => { switchT = 0; dropAttr(conv, ATTR_AGY_SUB_SWITCHING); }, 200);
    });
  }

  function openTab(subId, label, { toggleAux = false } = {}) {
    const node = findNativeSubagentNode(subId, label);
    if (node) safeClick(node);
    else {
      pushSubagentTab(subId);
      if (toggleAux && !isAuxPanelOpen()) safeClick(auxBtnEl());
    }
    if (!toggleAux) pulseSwitch();
    raf(() => {
      if (toggleAux && !isAuxPanelOpen()) safeClick(auxBtnEl());
      if (getActiveSubagentTabId() !== subId) pushSubagentTab(subId);
      if (toggleAux) prevAux = isAuxPanelOpen();
      settleAf(subId);
      onAfterPanelSync?.();
    });
  }

  function openOrToggleSubagentSidePanel(subId, { label = '', allowToggleClose = true } = {}) {
    if (!subId) return;
    const auxOpen = isAuxPanelOpen();
    if (allowToggleClose && auxOpen && getActiveSubagentTabId() === subId) {
      clearHandoff();
      const ab = auxBtnEl();
      if (ab) { safeClick(ab); raf(() => { enforcePanelMutualExclusion(); onAfterPanelSync?.(); }); }
      return;
    }
    if (auxOpen) return openTab(subId, label);
    if (isOverviewOpen()) return ovToAuxHandoff(() => openTab(subId, label, { toggleAux: true }));
    clearHandoff();
    if (preArmEqual()) raf(() => raf(() => openTab(subId, label, { toggleAux: true })));
    else openTab(subId, label, { toggleAux: true });
  }

  function handleToggleClick(e) {
    if (replaying) return true;
    const auxBtn = nearest(e.target, S_AUX_BTN);
    const ovBtn = nearest(e.target, S_OV_BTN);
    const subNode = nearest(e.target, '[data-testid="subagent-expand"], button[aria-label*="Stop" i]') ? null : nearest(e.target, SUBAGENT_NODE_SEL);

    if (ovBtn && isAuxPanelOpen() && !isOverviewOpen()) {
      e.preventDefault?.();
      e.stopPropagation?.();
      closeMenu?.();
      restoreCid = '';
      clearHandoff();
      const held = armAuxHold(true), a = auxBtnEl();
      guardUntil = Date.now() + 750;
      if (a) { safeClick(a); prevAux = false; }
      replayOv({ held });
      return true;
    }
    if (ovBtn && isOverviewOpen()) {
      const cid = getActiveRouteCid();
      if (cid) autoOpened.add(cid);
      resetHold();
      clearPool(hTimers);
    }
    const tCid = subNode ? extractSubagentNodeCascadeId(subNode) : '';
    if ((auxBtn || subNode) && isOverviewOpen() && !isAuxPanelOpen()) {
      const btn = auxBtn || subNode;
      e.preventDefault?.();
      e.stopPropagation?.();
      closeMenu?.();
      ovToAuxHandoff(() => {
        if (btn && btn.isConnected !== false) { safeClick(btn); settleAf(tCid); }
        else if (tCid) openTab(tCid, '', { toggleAux: true });
      });
      return true;
    }
    if (auxBtn || ovBtn || subNode) raf(() => { enforcePanelMutualExclusion(); if (subNode) settleAf(tCid); onAfterPanelSync?.(); });
    return false;
  }

  function dispose() {
    resetHold();
    autoOpened.clear();
    clearHandoff();
    clearPool(afTimers);
    unbindAf();
    af = { cid: '', vp: null, detached: false, lastClickTs: 0, cleanup: null };
    clearPool(timers);
    for (const id of rafs) cancelAnimationFrame(id);
    rafs.clear();
    armedSplit = null;
    armedWinW = 0;
    preArmT = 0;
    switchT = 0;
    switchRaf = 0;
  }

  return { enforcePanelMutualExclusion, ensureDefaultOverviewOpen, openOrToggleSubagentSidePanel, syncSubagentAutoFollow, handleToggleClick, dispose };
}
