/**
 * Sidebar Projects Smart Cap (default 4 per project / 8 total across Projects)
 * with activity/unread-weighted allocation (protecting pending/running/subagent/unread/activeId
 * & prioritizing recently active projects over dormant ones), reset-to-compact on collapse,
 * configurable sorting (`recent` / `fixed` / `name` / `usage`), and anti-jump cooldown.
 */
import { rpcReady } from '../../../studio/core/ui-helpers.mjs';
import {
  asList, asText, hasDocument, hasWindow, isArray, isCallable, isFiniteNumber, isRecord, isString, trimText, summariesOf,
} from '../../../studio/core/env.mjs';
import { appendNode, bindEvent, dropAttr, elementById, findAll, findOne, hasAttr, nearest, newElement, pageElement, pageElements, readAttr, rectOf, stopEvent, unbindEvent, writeAttr, actionButton, classDiv, classSpan, setAttr, ATTR_AG_I18N_IGNORE, ATTR_ARIA_EXPANDED, ATTR_ARIA_LABEL, ATTR_COLLAPSED, ATTR_INDEX, ATTR_MAGA_OWN, ATTR_ORIG_TITLE, ATTR_SIDEBAR_SECTION_DROP_ID, EVENT_PROJECTS_USAGE_UPDATED, EVENT_SIDEBAR_CAP_PREFS_CHANGED, SEL_BUTTON_PROJECT_HEADER, SEL_PINNED_SECTION_HEADER_COORDINATOR_SECTION_HEADER, SEL_SECTION_HEADER, SEL_SIDEBAR_ADD_PROJECT_BUTTON, SEL_SIDEBAR_SECTION_DROP_ID, UI_AG_CLAUDE_FOLDER_BADGE, UI_AG_CLAUDE_SIDEBAR_PROJECTS, UI_AG_CLAUDE_UNREAD_DOT, UI_AG_SBP_SORT_MENU } from '../../../studio/core/dom.mjs';
import {
  formatRunningBreakdownTooltip, pickDominantRunningSubkind, renderRunningGlyphEl, renderConversationRow,
  bindConversationRows, syncRowMeta,
} from './sidebar-status.mjs';
import { desktopRpc } from '../../../studio/shared/rpc-client.mjs';
import { createDomKit } from '../../../studio/shared/dom-kit.mjs';
import { hasIndexKey } from '../core/runtime-ctx.mjs';
import { setChildren, strokeSvg, iconPlus16, iconChevronDown16, iconPendingGlyph } from '../core/dom-svg.mjs';
import {
  summarizeChatStatuses, emptyStatus, selectVisibleChatsWithPriority, allocateExpandedProjects,
} from './sidebar-project-allocation.mjs';

const SEL_AG_CLAUDE_SIDEBAR_PROJECTS_AG_SBP_SORT_TOGGLE = '#ag-claude-sidebar-projects [data-ag-sbp-sort-toggle]';
const SEL_SCOPE_AG_SBP_SEC_HDR_BAR = ':scope > .ag-sbp-sec-hdr-bar';
const UI_AG_SBP_MORE_BTN_IS_INDENTED = 'ag-sbp-more-btn is-indented';
const UI_AG_SBP_MORE_HINT = 'ag-sbp-more-hint';


const COLLAPSED_PROJS_KEY = 'agy_sbp_collapsed_v1';
const COLLAPSED_SECS_KEY = 'agy_sbp_sec_collapsed_v1';
const DEFAULT_MAX_PER_PROJECT = 4;
const DEFAULT_MAX_TOTAL = 8;
const DEFAULT_STANDALONE_LIMIT = 8;
const DEFAULT_SORT_MODE = 'recent';
const DEFAULT_SORT_COOLDOWN_SEC = 300;
const VALID_SORT_MODES = new Set(['recent', 'fixed', 'name', 'usage']);
const VALID_SORT_COOLDOWNS = new Set([0, 60, 300]);
const USAGE_CACHE_TTL_MS = 25000;

const svgFolder = (doc) => strokeSvg(13.5, ['M2 4.4A1.2 1.2 0 0 1 3.2 3.2h3.1l1.2 1.3h5.3a1.2 1.2 0 0 1 1.2 1.2v6.1a1.2 1.2 0 0 1-1.2 1.2H3.2A1.2 1.2 0 0 1 2 11.8V4.4z'], { 'stroke-width': '1.35' }, '0 0 16 16', doc);
const svgChev = (doc) => iconChevronDown16(12, '1.6', {}, doc);
const svgCockpit = (doc) => strokeSvg(12.5, [['rect', { x: 2.5, y: 2.5, width: 4.5, height: 4.5, rx: 1 }], ['rect', { x: 9, y: 2.5, width: 4.5, height: 4.5, rx: 1 }], ['rect', { x: 2.5, y: 9, width: 4.5, height: 4.5, rx: 1 }], ['rect', { x: 9, y: 9, width: 4.5, height: 4.5, rx: 1 }]], { 'stroke-width': '1.4' }, '0 0 16 16', doc);
const svgPlus = (doc) => iconPlus16(13, '1.55', {}, doc);
const svgSort = (doc) => strokeSvg(12.5, ['M5.2 3.2v9.6M5.2 3.2L3.2 5.2M5.2 3.2l2 2M10.8 12.8V3.2M10.8 12.8l-2-2M10.8 12.8l2-2'], { 'stroke-width': '1.45' }, '0 0 16 16', doc);
const svgRefresh = (doc) => strokeSvg(12, ['M13 7.5A5 5 0 1 0 11.7 11.4', 'M13.2 4.1v3.4H9.8'], { 'stroke-width': '1.45' }, '0 0 16 16', doc);

export function computeSidebarProjectAllocation(
  projects,
  { maxPerProject = DEFAULT_MAX_PER_PROJECT, maxTotal = DEFAULT_MAX_TOTAL, activeId = '', nowSec } = {}
) {
  const list = asList(projects);
  const perCap = Number(maxPerProject) > 0 ? Math.floor(Number(maxPerProject)) : Infinity;
  const totCap = Number(maxTotal) > 0 ? Math.floor(Number(maxTotal)) : Infinity;
  const effectiveNowSec = isFiniteNumber(Number(nowSec)) && Number(nowSec) > 0 ? Math.floor(Number(nowSec)) : Math.floor(Date.now() / 1000);
  const hasChats = (p) => Boolean(p && !p.collapsed && isArray(p.chats) && p.chats.length > 0);
  const allocOpts = { perCap, totCap, activeId, nowSec: effectiveNowSec };
  const allocMap = allocateExpandedProjects(list.filter((p) => hasChats(p) && !p.expandedOverride), allocOpts);
  const compactAllocMap =
    list.some((p) => hasChats(p) && p.expandedOverride) && (perCap < Infinity || totCap < Infinity)
      ? allocateExpandedProjects(list.filter(hasChats), allocOpts)
      : null;

  let totalVisible = 0, totalChats = 0, hiddenTotal = 0, attentionTotal = 0, expandedOverrideCount = 0;
  const items = list.map((p) => {
    const chats = asList(p?.chats);
    totalChats += chats.length;
    const allStatus = summarizeChatStatuses(chats);
    attentionTotal += allStatus.pending + allStatus.running + allStatus.unread;
    if (!p || p.collapsed) {
      return { ...p, visibleChats: [], hiddenCount: 0, hiddenStatus: emptyStatus(), allStatus, canCollapseToCompact: false };
    }
    if (p.expandedOverride) {
      totalVisible += chats.length;
      const canCollapseToCompact = chats.length > (compactAllocMap ? compactAllocMap.get(p.id) || 0 : chats.length);
      if (canCollapseToCompact) expandedOverrideCount += 1;
      return { ...p, visibleChats: chats.slice(), hiddenCount: 0, hiddenStatus: emptyStatus(), allStatus, canCollapseToCompact };
    }
    const visibleChats = selectVisibleChatsWithPriority(chats, allocMap.get(p.id) || 0, activeId);
    const visibleIdSet = new Set(visibleChats.map((c) => c.id));
    const hiddenChats = chats.filter((c) => !visibleIdSet.has(c.id));
    totalVisible += visibleChats.length;
    hiddenTotal += hiddenChats.length;
    return { ...p, visibleChats, hiddenCount: hiddenChats.length, hiddenStatus: summarizeChatStatuses(hiddenChats), allStatus, canCollapseToCompact: false };
  });

  return { items, allocMap, totalVisible, totalChats, hiddenTotal, attentionTotal, expandedOverrideCount };
}

/**
 * Pure project ordering resolver with anti-jump cooldown snapshot for `recent` mode.
 */
export function resolveSidebarProjectOrder(projects, snapshot = null, opts = {}) {
  const list = isArray(projects) ? projects.slice() : [];
  const sortMode = VALID_SORT_MODES.has(opts.sortMode) ? opts.sortMode : DEFAULT_SORT_MODE;
  const rawCd = opts.cooldownSec === undefined || opts.cooldownSec === null ? DEFAULT_SORT_COOLDOWN_SEC : Number(opts.cooldownSec);
  const cooldownSec = isFiniteNumber(rawCd) && VALID_SORT_COOLDOWNS.has(Math.round(rawCd)) ? Math.round(rawCd) : DEFAULT_SORT_COOLDOWN_SEC;
  const usageByProject = opts.usageByProject && typeof opts.usageByProject === 'object' ? opts.usageByProject : null;
  const nowMs = isFiniteNumber(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
  const forceRefresh = Boolean(opts.forceRefresh);
  const done = (ordered) => ({
    orderedProjects: ordered,
    nextSnapshot: { mode: sortMode, orderIds: ordered.map((p) => p.id), lastSortedAt: nowMs },
    didReorder: true,
    hasPendingDrift: false,
  });

  if (sortMode === 'fixed') return done(list.sort((a, b) => (a.origIdx ?? 0) - (b.origIdx ?? 0)));
  if (sortMode === 'name') {
    return done(list.sort((a, b) => asText(a.name).localeCompare(asText(b.name), 'zh-Hans-CN') || (a.origIdx ?? 0) - (b.origIdx ?? 0)));
  }
  if (sortMode === 'usage') {
    return done(list.sort((a, b) => (Number(usageByProject?.[b.id]?.totalTokens || 0) - Number(usageByProject?.[a.id]?.totalTokens || 0)) || (a.origIdx ?? 0) - (b.origIdx ?? 0)));
  }

  // `recent` mode with anti-jump order snapshot
  const fresh = list.sort((a, b) => ((b.chats?.[0]?.updatedAt || 0) - (a.chats?.[0]?.updatedAt || 0)) || (a.origIdx ?? 0) - (b.origIdx ?? 0));
  const freshIds = fresh.map((p) => p.id);
  const prevIds = asList(snapshot?.orderIds);
  const prevSet = new Set(prevIds);
  const sameSet = snapshot?.mode === 'recent' && prevIds.length === freshIds.length && freshIds.every((id) => prevSet.has(id));
  const cooldownExpired = cooldownSec > 0 && isFiniteNumber(snapshot?.lastSortedAt) && nowMs - snapshot.lastSortedAt >= cooldownSec * 1000;
  if (forceRefresh || !sameSet || cooldownExpired) return done(fresh);

  const byId = new Map(fresh.map((p) => [p.id, p]));
  return {
    orderedProjects: prevIds.map((id) => byId.get(id)).filter(Boolean),
    nextSnapshot: snapshot,
    didReorder: false,
    hasPendingDrift: freshIds.join(',') !== prevIds.join(','),
  };
}

export function createSidebarProjectsModule(rt) {
  const { FEAT, L, docRoot, state: rtState, frame, setLeafText } = rt;
  const sidebar = () => rt.sidebarRecents;
  const requestSync = () => sidebar()?.scheduleSidebarSync?.();
  const closeRowMenu = (...args) => sidebar()?.closeRecentRowMenu?.(...args);
  const currentBindings = fallback => sidebar()?.findSidebarBindings?.() || fallback;

  let lastSig = '';
  let lastAgeSig = '';
  let lastActiveId = '';
  let lastDragEndTs = 0;
  let renamingId = '';
  let standaloneLimit = DEFAULT_STANDALONE_LIMIT;
  let itemsById = new Map();
  let seededNativeCollapsed = false;
  let sortSnapshot = null;
  let forceSortRefresh = false;
  let lastPublishedOrderSig = '';
  let lastAllocByKey = {};
  let lastPublishedStateSig = '';
  let sortMenuOpen = false;
  let sortMenuDocBound = false;
  let sidebarUsageMap = Object.create(null);
  let usageFetchedAt = 0;
  let usageFetchSig = '';
  let usageInFlightSig = '';
  let latestProjects = [], lastSyncCtx = null, lastProjSecHdrSig = '', lastProjSecHdrKey = '', lastStandaloneSig = '', lastStandaloneLang = '';
  let lastProjSigs = new Map();
  const rowSigWeakMap = new WeakMap(), hdrFeatWeakMap = new WeakMap();
  const expandedProjectIds = new Set();

  function resetRenderCache() {
    lastSig = ''; lastAgeSig = ''; lastActiveId = ''; lastSyncCtx = null;
    lastProjSecHdrSig = ''; lastProjSecHdrKey = ''; lastStandaloneSig = ''; lastStandaloneLang = '';
    lastProjSigs.clear();
  }

  function loadJsonSet(key, fallback) {
    try {
      const raw = typeof localStorage === 'object' && localStorage ? localStorage.getItem(key) : null;
      if (!raw) return new Set(fallback);
      const arr = JSON.parse(raw);
      return isArray(arr) ? new Set(arr.filter((x) => isString(x))) : new Set(fallback);
    } catch { return new Set(fallback); }
  }

  function saveJsonSet(key, set) {
    try {
      if (typeof localStorage === 'object' && localStorage) {
        localStorage.setItem(key, JSON.stringify(Array.from(set)));
      }
    } catch {}
  }

  const collapsedProjects = loadJsonSet(COLLAPSED_PROJS_KEY, []);
  const collapsedSections = loadJsonSet(COLLAPSED_SECS_KEY, []);

  function readCapPrefs() {
    const attrOn = readAttr(docRoot, 'data-agy-sb-cap');
    const enabled = attrOn !== '0';
    const rawPer = readAttr(docRoot, 'data-agy-sb-cap-per');
    const rawTot = readAttr(docRoot, 'data-agy-sb-cap-total');
    const maxPerProject = rawPer !== null && rawPer !== '' && isFiniteNumber(Number(rawPer))
      ? Math.max(0, Math.round(Number(rawPer)))
      : DEFAULT_MAX_PER_PROJECT;
    const maxTotal = rawTot !== null && rawTot !== '' && isFiniteNumber(Number(rawTot))
      ? Math.max(0, Math.round(Number(rawTot)))
      : DEFAULT_MAX_TOTAL;
    return { enabled, maxPerProject, maxTotal };
  }

  function publishSidebarProjectState({ cap = readCapPrefs(), allocMap = null, notify = true } = {}) {
    if (allocMap instanceof Map) { lastAllocByKey = Object.fromEntries(allocMap); }
    const collapsedKeys = Array.from(collapsedProjects);
    const expandedGroupKeys = Array.from(expandedProjectIds);
    const nextCap = {
      enabled: Boolean(cap?.enabled),
      maxPerProject: Number(cap?.maxPerProject ?? DEFAULT_MAX_PER_PROJECT),
      maxTotal: Number(cap?.maxTotal ?? DEFAULT_MAX_TOTAL),
    };
    const nextState = {
      collapsedKeys, expandedGroupKeys, cap: nextCap, allocByKey: { ...lastAllocByKey }, updatedAt: Date.now(),
    };
    if (hasWindow()) { window.__agySidebarProjectState = nextState; }
    const stateSig = JSON.stringify([collapsedKeys, expandedGroupKeys, nextCap, nextState.allocByKey]);
    if (stateSig !== lastPublishedStateSig) {
      lastPublishedStateSig = stateSig;
      if (notify) { try { window.__agRemoteTap?.notifyProjectOrderChanged?.(); } catch {} }
    }
  }

  function readSortPrefs() {
    const attrMode = readAttr(docRoot, 'data-agy-sb-sort');
    const attrCd = readAttr(docRoot, 'data-agy-sb-sort-cd');
    const sortMode = VALID_SORT_MODES.has(attrMode) ? attrMode : DEFAULT_SORT_MODE;

    const parseCd = (v) => {
      if (v === null || v === undefined || v === '') return null;
      const n = Number(v);
      return isFiniteNumber(n) && VALID_SORT_COOLDOWNS.has(Math.round(n)) ? Math.round(n) : null;
    };
    const cooldownSec = parseCd(attrCd) ?? DEFAULT_SORT_COOLDOWN_SEC;
    return { sortMode, cooldownSec };
  }

  function applySortAttributes(sortMode, cooldownSec) {
    if (docRoot) {
      writeAttr(docRoot, 'data-agy-sb-sort', sortMode);
      writeAttr(docRoot, 'data-agy-sb-sort-cd', String(cooldownSec));
    }
  }

  function applySortPrefUpdate({ sortMode, cooldownSec } = {}) {
    const cur = readSortPrefs();
    const nextMode = VALID_SORT_MODES.has(sortMode) ? sortMode : cur.sortMode;
    const nextCd = VALID_SORT_COOLDOWNS.has(cooldownSec) ? cooldownSec : cur.cooldownSec;
    applySortAttributes(nextMode, nextCd);
    try {
      if (typeof window === 'object' && window.__agyStudioPrefs && isCallable(window.__agyStudioPrefs.patch)) {
        window.__agyStudioPrefs.patch({ sidebarProjectSortMode: nextMode, sidebarProjectSortCooldownSec: nextCd });
      }
    } catch {}
    forceSortRefresh = true;
    lastSig = '';
    if (sortMenuOpen) renderSortMenu();
    requestSync();
  }

  function isCapActive() { return !FEAT.hideSidebarProjects && readCapPrefs().enabled; }

  function hasNativeVirtualizedSidebar(scrollBox) {
    const list = scrollBox && scrollBox.firstElementChild;
    if (!list) return false;
    if (list.dataset?.agCutIdx !== undefined) return true;
    const KEPT_RE = /^(pinned|置顶对话|coordinators|协调器|编排器)$/i;
    for (const child of list.children || []) {
      if (readAttr(child, ATTR_INDEX) === null || !hasAttr(child, ATTR_INDEX)) continue;
      if (findOne(child, SEL_SIDEBAR_ADD_PROJECT_BUTTON)) return true;
      const sh = findOne(child, SEL_SECTION_HEADER);
      if (sh) {
        const isKept = Boolean(
          findOne(sh, SEL_PINNED_SECTION_HEADER_COORDINATOR_SECTION_HEADER) ||
            KEPT_RE.test(trimText(readAttr(sh, 'data-title'))) ||
            KEPT_RE.test(trimText(sh.textContent))
        );
        if (!isKept) return true;
      }
    }
    return false;
  }

  function seedCollapsedFromNative(sidebar) {
    if (seededNativeCollapsed || !sidebar) return;
    const headers = findAll(sidebar, SEL_BUTTON_PROJECT_HEADER);
    if (!headers || !headers.length) return;
    seededNativeCollapsed = true;
    let changed = false;
    for (const hdr of headers) {
      const drop = nearest(hdr, SEL_SIDEBAR_SECTION_DROP_ID);
      const pid = readAttr(drop, ATTR_SIDEBAR_SECTION_DROP_ID);
      if (pid && readAttr(hdr, ATTR_ARIA_EXPANDED) === 'false' && !collapsedProjects.has(pid)) {
        collapsedProjects.add(pid);
        changed = true;
      }
    }
    if (changed) { saveJsonSet(COLLAPSED_PROJS_KEY, collapsedProjects); publishSidebarProjectState(); }
  }

  function closeSortMenu() {
    sortMenuOpen = false;
    if (hasDocument()) {
      const menu = elementById(UI_AG_SBP_SORT_MENU);
      if (menu) menu.remove();
      const btn = pageElement(SEL_AG_CLAUDE_SIDEBAR_PROJECTS_AG_SBP_SORT_TOGGLE);
      if (btn) writeAttr(btn, ATTR_ARIA_EXPANDED, 'false');
    }
    if (sortMenuDocBound && hasDocument()) {
      unbindEvent(document, 'mousedown', onSortMenuDocDown, true);
      unbindEvent(document, 'keydown', onSortMenuDocKey, true);
      if (hasWindow()) unbindEvent(window, 'resize', closeSortMenu);
      sortMenuDocBound = false;
    }
  }

  function onSortMenuDocDown(ev) {
    const t = ev && ev.target;
    if (nearest(t, '#ag-sbp-sort-menu, [data-ag-sbp-sort-toggle]')) return;
    closeSortMenu();
  }

  function onSortMenuDocKey(ev) { if (ev && ev.key === 'Escape') { stopEvent(ev); closeSortMenu(); } }

  function renderSortMenu(anchorBtn = null) {
    if (!hasDocument() || !document.body) return;
    const trigger = anchorBtn || pageElement(SEL_AG_CLAUDE_SIDEBAR_PROJECTS_AG_SBP_SORT_TOGGLE);
    if (!trigger) { closeSortMenu(); return; }
    let menu = elementById(UI_AG_SBP_SORT_MENU);
    if (!menu) {
      menu = newElement('div');
      menu.id = UI_AG_SBP_SORT_MENU;
      writeAttr(menu, 'role', 'menu');
      writeAttr(menu, ATTR_MAGA_OWN, '1');
      writeAttr(menu, ATTR_AG_I18N_IGNORE, '1');
      bindEvent(menu, 'click', (ev) => {
        const modeBtn = nearest(ev.target, '[data-ag-sbp-sort-mode]');
        if (modeBtn) {
          stopEvent(ev);
          const nextMode = readAttr(modeBtn, 'data-ag-sbp-sort-mode');
          applySortPrefUpdate({ sortMode: nextMode });
          closeSortMenu();
          return;
        }
        const cdBtn = nearest(ev.target, '[data-ag-sbp-sort-cd]');
        if (cdBtn) {
          stopEvent(ev);
          const nextCd = Number(readAttr(cdBtn, 'data-ag-sbp-sort-cd'));
          if (VALID_SORT_COOLDOWNS.has(nextCd)) { applySortPrefUpdate({ cooldownSec: nextCd }); }
          return;
        }
        const refreshNow = nearest(ev.target, '[data-ag-sbp-menu-refresh]');
        if (refreshNow) {
          stopEvent(ev);
          forceSortRefresh = true;
          usageFetchedAt = 0;
          lastSig = '';
          closeSortMenu();
          requestSync();
        }
      });
      appendNode(document.body, menu);
    }

    const { sortMode, cooldownSec } = readSortPrefs();
    const modeOpts = [
      ['recent', L('最近活跃', 'Recent activity')], ['fixed', L('固定顺序', 'Fixed order')],
      ['name', L('按名称 (A–Z)', 'Name (A–Z)')], ['usage', L('按用量 (Token)', 'Token usage')],
    ];
    const doc = menu.ownerDocument || document;
    const { h: kh } = createDomKit(doc);
    const itemEls = modeOpts.map(([val, lbl]) => {
      const active = sortMode === val;
      return actionButton(kh, { className: 'ag-sbp-sm-item', role: 'menuitemradio', 'aria-checked': active ? 'true' : 'false', 'data-ag-sbp-sort-mode': val },
        kh('span', null, lbl),
        kh('span', { className: 'ag-sbp-sm-check', 'aria-hidden': 'true' }, active ? '✓' : '')
      );
    });
    const cdNodes =
      sortMode === 'recent'
        ? [
            classDiv(kh, 'ag-sbp-sm-sep', null),
            classDiv(kh, 'ag-sbp-sm-cd-wrap', null,
              classDiv(kh, 'ag-sbp-sm-cd-hdr', null,
                kh('span', null, L('重排冷却', 'Reorder cooldown')),
                actionButton(kh, { className: 'ag-sbp-sm-now', 'data-ag-sbp-menu-refresh': '1' }, L('立即重排', 'Refresh'))
              ),
              classDiv(kh, 'ag-sbp-sm-cd-pills', null,
                [[60, '1m'], [300, '5m'], [0, L('仅手动', 'Manual')]].map(([val, lbl]) =>
                  actionButton(kh, { className: 'ag-sbp-sm-cd-pill', 'data-active': cooldownSec === val ? 'true' : 'false', 'data-ag-sbp-sort-cd': String(val) }, lbl)
                )
              )
            ),
          ]
        : [];
    setChildren(menu, classDiv(kh, 'ag-sbp-sm-hdr', null, L('项目排序', 'Sort Projects')), ...itemEls, ...cdNodes);

    const r = trigger.getBoundingClientRect ? rectOf(trigger) : { left: 16, right: 180, bottom: 40 };
    const menuW = 196;
    const menuH = Math.max(132, menu.offsetHeight || 168);
    const vw = hasWindow() ? window.innerWidth || 1200 : 1200;
    const vh = hasWindow() ? window.innerHeight || 800 : 800;
    const left = Math.min(Math.max(8, (r.right || 180) - menuW), Math.max(8, vw - menuW - 8));
    const top = (r.bottom || 40) + 4 + menuH > vh - 8 ? Math.max(8, (r.top || 40) - menuH - 4) : Math.max(8, (r.bottom || 40) + 4);
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
    writeAttr(trigger, ATTR_ARIA_EXPANDED, 'true');

    if (!sortMenuDocBound) {
      bindEvent(document, 'mousedown', onSortMenuDocDown, true);
      bindEvent(document, 'keydown', onSortMenuDocKey, true);
      if (hasWindow()) bindEvent(window, 'resize', closeSortMenu);
      sortMenuDocBound = true;
    }
  }

  function toggleSortMenu(btn) {
    if (sortMenuOpen) { closeSortMenu(); } else { sortMenuOpen = true; renderSortMenu(btn); }
  }

  function ensureSidebarUsageIfNeeded(projects, force = false) {
    if (!rpcReady()) return;
    const projectGroups = {};
    const sigParts = [];
    let hasIds = false;
    for (const p of projects || []) {
      const ids = isArray(p?.chats) ? p.chats.map((c) => c.id).filter(Boolean) : [];
      projectGroups[p.id] = ids;
      sigParts.push(`${p.id}:${ids.join(',')}`);
      if (ids.length > 0) hasIds = true;
    }
    if (!hasIds) return;
    sigParts.sort();
    const sig = sigParts.join('|');
    const now = Date.now();
    if (!force && sig === usageFetchSig && now - usageFetchedAt < USAGE_CACHE_TTL_MS) return;
    if (usageInFlightSig === sig) return;
    usageInFlightSig = sig;
    const activeId = rt.metricsQuota?.getActiveCascadeId?.() || '';
    desktopRpc.studio.usage
      .get({ projectGroups, activeId, force })
      .then((res) => {
        if (rtState.disposed || !res || !res.ok || !res.byProject) return;
        Object.assign(sidebarUsageMap, res.byProject);
        usageFetchSig = sig;
        usageFetchedAt = Date.now();
        lastSig = '';
        requestSync();
      })
      .finally(() => { if (usageInFlightSig === sig) usageInFlightSig = ''; });
  }

  function remove() {
    closeSortMenu();
    closeRowMenu('sbp');
    renamingId = '';
    const el = hasDocument() ? elementById(UI_AG_CLAUDE_SIDEBAR_PROJECTS) : null;
    if (el) el.remove();
    resetRenderCache();
    sortSnapshot = null;
    expandedProjectIds.clear();
    standaloneLimit = DEFAULT_STANDALONE_LIMIT;
    itemsById.clear();
  }

  function startInlineRename(id) {
    if (!id) return;
    closeRowMenu();
    renamingId = id;
    lastSig = '';
    sidebar()?.syncSidebarEnhancements?.();
    frame?.(() => {
      const input = hasDocument() ? pageElement('#ag-claude-sidebar-projects [data-ag-sbp-rename-input]') : null;
      if (input) { input.focus(); try { input.select(); } catch {} }
    });
  }

  function commitInlineRename(input, commit) {
    if (!input || !renamingId || input.dataset?.agSbpCommitted === '1') return;
    if (input.dataset) input.dataset.agSbpCommitted = '1';
    const id = readAttr(input, 'data-ag-sbp-rename-input') || renamingId;
    const orig = readAttr(input, ATTR_ORIG_TITLE) || '';
    const nextVal = trimText(input.value);
    renamingId = '';
    lastSig = '';
    if (commit && id && nextVal && nextVal !== orig) {
      sidebar()?.mutateRecentConversationAnnotation?.(id, { title: nextVal }, sidebar()?.findSidebarBindings?.());
    }
    sidebar()?.syncSidebarEnhancements?.();
    requestSync();
  }

  function collectSectionsData(bindings, state, activeId, hasFocus) {
    const rawProjects = (state?.sidebarProjects?.projects) || [];
    const summaries = (summariesOf(state)) || {};
    const indexes = (state?.trajectorySummaries?.indexes) || {};
    const byProject = indexes.byProject || {};
    const idxCoord = indexes.coordinator;

    const projectMap = new Map();
    const projects = [];
    const folderToProjId = new Map();
    const decodePath = (u) => {
      if (rt.projects?.decodeFileUriToPath) return rt.projects?.decodeFileUriToPath(u);
      const s = trimText(u);
      if (!s) return '';
      if (!/^file:\/\//i.test(s)) return s;
      try { return decodeURIComponent(new URL(s).pathname).replace(/^\/([A-Za-z]:)/, '$1'); } catch { return ''; }
    };

    rawProjects.forEach((p, idx) => {
      if (!p || !p.id || p.archived) return;
      const rawName = trimText(p.name);
      if (!rawName || rawName === 'swarm/swarm_board' || p.id === 'outside-of-project') return;
      const isCli = p.id === 'default-cli-project';
      const label = isCli ? L('CLI 项目', 'CLI Project') : (bindings.projectLabels?.get(p.id) || rawName);
      const uris = asList(p.folderUris);
      const folderPaths = [];
      for (const u of uris) {
        const decoded = decodePath(u);
        if (decoded) folderPaths.push(decoded);
        const norm = decoded.replace(/[\\/]+$/, '').toLowerCase();
        if (norm && !folderToProjId.has(norm)) folderToProjId.set(norm, p.id);
      }
      const entry = {
        id: p.id,
        name: label,
        rawName,
        folderPaths,
        origIdx: idx,
        collapsed: collapsedProjects.has(p.id),
        expandedOverride: expandedProjectIds.has(p.id),
        chats: [],
      };
      projectMap.set(p.id, entry);
      projects.push(entry);
    });

    const cidToByProj = new Map();
    for (const [pid, rawIds] of Object.entries(byProject)) {
      if (!projectMap.has(pid) || !rawIds) continue;
      const arr =
        isCallable(rawIds[Symbol.iterator]) ? Array.from(rawIds) : typeof rawIds === 'object' ? Object.keys(rawIds) : [];
      for (const cid of arr) {
        if (cid && !cidToByProj.has(cid)) cidToByProj.set(cid, pid);
      }
    }

    const standaloneChats = [];
    const protoSec = (ts) => (sidebar()?.protoSeconds ? sidebar()?.protoSeconds(ts) : Number(ts?.seconds ?? ts ?? 0) || 0);

    for (const [cid, summary] of Object.entries(summaries)) {
      if (!summary || !sidebar()?.isSidebarVisibleSummary?.(cid, summary, state)) continue;
      if (sidebar()?.isSummaryPinned?.(cid, summary, state)) continue;

      const status = sidebar()?.classifySidebarConversation?.(cid, summary, state, activeId, hasFocus) || null;
      const rawTitle = summary.annotations?.title || summary.summary;
      const isLiveOrActiveUntitled =
        !rawTitle &&
        (cid === activeId || (status && (status.kind === 'running' || status.kind === 'pending')) ||
          Number(summary.stepCount || 0) > 0);
      if (!rawTitle && !isLiveOrActiveUntitled) continue;

      const title = rawTitle ? String(rawTitle) : L('新对话', 'New conversation');
      const updatedAt = Math.max(protoSec(summary.lastModifiedTime), protoSec(summary.createdTime));

      const meta = summary.trajectoryMetadata || {};
      let ownerPid = asText(meta.projectId || summary.projectId);
      if (!projectMap.has(ownerPid)) ownerPid = cidToByProj.get(cid) || '';
      if (!ownerPid && folderToProjId.size) {
        const wsList = (summary.workspaces || []).concat(meta.workspaces || []);
        for (const ws of wsList) {
          const rawUri = ws && (ws.workspaceFolderAbsoluteUri || ws.uri || ws);
          const norm = rawUri ? decodePath(rawUri).replace(/[\\/]+$/, '').toLowerCase() : '';
          if (norm && folderToProjId.has(norm)) { ownerPid = folderToProjId.get(norm); break; }
        }
      }

      const item = {
        id: cid,
        title,
        projectId: projectMap.has(ownerPid) ? ownerPid : '',
        project: projectMap.has(ownerPid) ? projectMap.get(ownerPid).name : '',
        updatedAt,
        status,
      };

      if (item.projectId) { projectMap.get(item.projectId).chats.push(item); } else if (!hasIndexKey(idxCoord, cid)) { standaloneChats.push(item); }
    }

    for (const proj of projects) { proj.chats.sort((a, b) => b.updatedAt - a.updatedAt); }
    standaloneChats.sort((a, b) => b.updatedAt - a.updatedAt);

    return { projects, standaloneChats };
  }

  function renderCollapsedProjBadgeNodes(p, kh, doc) {
    const st = sidebar()?.pickDominantRunningSubkind ? summarizeChatStatuses(p.chats, sidebar()?.pickDominantRunningSubkind) : p.allStatus;
    const parts = [];
    if (st.pending > 0) {
      parts.push(kh('span', { className: UI_AG_CLAUDE_FOLDER_BADGE, 'data-kind': 'pending' }, iconPendingGlyph(st.pendingSubkind, doc), kh('span', null, String(st.pending))));
    }
    if (st.running > 0) {
      parts.push(kh('span', { className: UI_AG_CLAUDE_FOLDER_BADGE, 'data-kind': 'running', 'data-subkind': st.runningSubkind }, renderRunningGlyphEl(st.runningSubkind, doc), kh('span', null, String(st.running))));
    }
    if (st.unread > 0 && parts.length < 2) {
      parts.push(kh('span', { className: UI_AG_CLAUDE_FOLDER_BADGE, 'data-kind': 'unread' }, classSpan(kh, UI_AG_CLAUDE_UNREAD_DOT, null), kh('span', null, String(st.unread))));
    }
    return parts.slice(0, 2);
  }

  function buildProjHeaderTitle(p) {
    const base = !p.collapsed && p.hiddenCount > 0 ? `${p.name} (${p.visibleChats.length}/${p.chats.length})` : `${p.name} (${p.chats.length})`;
    const st = p.allStatus || summarizeChatStatuses(p.chats);
    const runningItems = st.running > 0
      ? p.chats.filter((c) => c.status?.kind === 'running').map((c) => ({ subkind: c.status.subkind || 'orbit', detail: c.status.detail || '', title: c.title }))
      : [];
    if (!runningItems.length && !st.pending && !st.unread) return base;
    const parts = [base];
    if (st.pending > 0) parts.push(L(`${st.pending} 个待确认`, `${st.pending} pending`));
    if (st.unread > 0) parts.push(L(`${st.unread} 条未读`, `${st.unread} unread`));
    if (runningItems.length) parts.push((sidebar()?.formatRunningBreakdownTooltip || formatRunningBreakdownTooltip)(runningItems, L));
    return parts.join('\n');
  }

  function renderHiddenStatusHints(hiddenStatus, kh) {
    if (!hiddenStatus) return null;
    const badges = [
      hiddenStatus.pending > 0 && kh('span', { className: UI_AG_SBP_MORE_HINT, 'data-kind': 'pending' }, L(`${hiddenStatus.pending} 待确认`, `${hiddenStatus.pending} pending`)),
      hiddenStatus.running > 0 && kh('span', { className: UI_AG_SBP_MORE_HINT, 'data-kind': 'running' }, L(`${hiddenStatus.running} 活跃`, `${hiddenStatus.running} active`)),
      hiddenStatus.unread > 0 && kh('span', { className: UI_AG_SBP_MORE_HINT, 'data-kind': 'unread' }, L(`${hiddenStatus.unread} 未读`, `${hiddenStatus.unread} unread`)),
    ].filter(Boolean);
    return badges.length > 0 ? classSpan(kh, 'ag-sbp-more-hints', null, badges) : null;
  }

  function renderRowEl(it, activeId, nowSec, indented, kh, doc) {
    return renderConversationRow(it, {
      prefix: 'sbp', activeId, age: sidebar()?.formatRelativeAge?.(it.updatedAt, nowSec) || '',
      renaming: Boolean(renamingId && renamingId === it.id), indented, kh, doc, L,
      branch: rt.projects?.getConversationBranchBadge?.(it.id), runningTip: sidebar()?.formatRunningStatusTooltip,
    });
  }

  const setTxt = (el, txt) => { if (!el) return; if (setLeafText) setLeafText(el, txt); else if (el.textContent !== txt) el.textContent = txt; };
  const getRefreshTip = (sortMode, hasPendingDrift) =>
    sortMode === 'usage' ? L('刷新项目用量排序', 'Refresh usage sort')
      : hasPendingDrift ? L('有新的活跃项目 · 点击立即重排', 'Recent activity changed · Click to reorder now')
        : L('手动刷新项目排序', 'Refresh project order');

  function reconcileChildOrder(parent, desired) {
    const keep = new Set(desired);
    for (let cur = parent.firstChild; cur; ) { const next = cur.nextSibling; if (!keep.has(cur)) cur.remove(); cur = next; }
    for (let i = 0; i < desired.length; i += 1) { const at = parent.childNodes[i]; if (at !== desired[i]) parent.insertBefore(desired[i], at || null); }
  }

  function syncRowsMetaInPlace(sec, activeId, prevActiveId, ageSig, prevAgeSig, ageById) {
    syncRowMeta(sec, 'sbp', activeId, prevActiveId, ageSig !== prevAgeSig && ageById, setTxt);
  }

  function buildRenderModel({ orderedProjects, standaloneChats, capPrefs, sortMode, cooldownSec, hasPendingDrift, activeId, nowSec }) {
    const { maxPerProject, maxTotal } = capPrefs;
    const allocated = computeSidebarProjectAllocation(orderedProjects, { maxPerProject, maxTotal, activeId, nowSec });
    const standaloneShown = selectVisibleChatsWithPriority(standaloneChats, standaloneLimit, activeId);
    const projSecCollapsed = collapsedSections.has('projects'), convSecCollapsed = collapsedSections.has('conversations');
    const i18nBit = FEAT.i18n ? 1 : 0;
    const statusDigest = (st) => (st ? `${st.pending}:${st.pendingSubkind || ''}:${st.running}:${st.runningSubkind || ''}:${st.unread}` : '0::0::0');
    const ageById = new Map(), ageParts = [];
    const makeRowSig = (c) => {
      const age = c.status && c.status.kind !== 'unread' ? '' : (sidebar()?.formatRelativeAge ? sidebar()?.formatRelativeAge(c.updatedAt, nowSec) : '');
      if (age) ageById.set(c.id, age);
      ageParts.push(`${c.id}=${age}`);
      return `${c.id}:${c.title}:${rt.projects?.getConversationBranchBadge?.(c.id) || ''}:${c.status ? `${c.status.kind}-${c.status.subkind}-${c.status.detail || ''}` : 'idle'}:${age ? 1 : 0}:${renamingId === c.id ? 1 : 0}:${i18nBit}`;
    };
    const projSigMap = new Map(), projSigParts = [];
    for (const p of allocated.items) {
      const hdrTitle = buildProjHeaderTitle(p), rowSigs = new Map();
      const rowSigArr = p.visibleChats.map((c) => { const rs = makeRowSig(c); rowSigs.set(c.id, rs); return rs; });
      const hdrSig = `${i18nBit}:${FEAT.projects ? 1 : 0}:${FEAT.folderStatus ? 1 : 0}:${p.name}:${p.collapsed ? 1 : 0}:${p.chats.length}:${p.visibleChats.length}:${p.hiddenCount}:${statusDigest(p.allStatus)}:${hdrTitle}`;
      const bodySig = `${i18nBit}:${p.collapsed ? 1 : 0}:${p.canCollapseToCompact ? 1 : 0}:${p.hiddenCount}:${statusDigest(p.hiddenStatus)}:${rowSigArr.join(',')}`;
      const blockSig = `${hdrSig}||${bodySig}`;
      projSigMap.set(p.id, { hdrTitle, hdrSig, bodySig, blockSig, rowSigs });
      projSigParts.push(`${p.id}=${blockSig}`);
    }
    const standaloneRowSigs = new Map();
    const standaloneRowSigArr = standaloneShown.map((c) => { const rs = makeRowSig(c); standaloneRowSigs.set(c.id, rs); return rs; });
    const projSecHdrSig = `${i18nBit}:${maxPerProject}:${maxTotal}:${sortMode}:${hasPendingDrift ? 1 : 0}:${projSecCollapsed ? 1 : 0}:${allocated.totalVisible}/${allocated.totalChats}:${allocated.hiddenTotal}:${allocated.attentionTotal}:${allocated.expandedOverrideCount}:${sortMenuOpen ? 1 : 0}`;
    const standaloneSig = `${i18nBit}:${convSecCollapsed ? 1 : 0}:${standaloneChats.length}:${standaloneRowSigArr.join(',')}`;
    const structSig = `${projSecHdrSig}||${cooldownSec}||${standaloneLimit}||${renamingId}||${projSigParts.join('|')}||${standaloneSig}`;
    return {
      allocated, standaloneChats, standaloneShown, capPrefs, maxPerProject, maxTotal, sortMode, cooldownSec,
      hasPendingDrift, activeId, nowSec, projSecCollapsed, convSecCollapsed, ageById, projSigMap,
      standaloneRowSigs, projSecHdrSig, standaloneSig, structSig, ageSig: ageParts.join('|'),
    };
  }

  function buildBudgetPillSpec(allocated, maxPerProject, maxTotal) {
    if (allocated.hiddenTotal <= 0 && allocated.expandedOverrideCount <= 0) return null;
    const tipParts = [L(`项目区上限：单项目 ${maxPerProject || '∞'} · 合计 ${maxTotal || '∞'}（当前展示 ${allocated.totalVisible}/${allocated.totalChats}）`, `Sidebar cap: ${maxPerProject || '∞'}/project · ${maxTotal || '∞'} total (${allocated.totalVisible}/${allocated.totalChats} shown)`)];
    if (allocated.attentionTotal > 0) tipParts.push(L(`活跃/未读优先展示（共 ${allocated.attentionTotal} 条）`, `${allocated.attentionTotal} active/unread prioritized`));
    if (allocated.expandedOverrideCount > 0) tipParts.push(L(`已有 ${allocated.expandedOverrideCount} 个项目临时展开，合上后自动恢复精简`, `${allocated.expandedOverrideCount} temporarily expanded; collapse to reset`));
    return { text: `${allocated.totalVisible}/${allocated.totalChats}`, title: tipParts.join('\n'), expandedOverride: allocated.expandedOverrideCount > 0 };
  }

  function buildProjHdrWrap(p, hdrTitle, kh, doc) {
    const badgeNodes = p.collapsed && FEAT.folderStatus ? renderCollapsedProjBadgeNodes(p, kh, doc) : [];
    const el = kh(
      'div', { className: 'ag-sbp-proj-hdr-wrap', 'data-collapsed': p.collapsed ? 'true' : 'false' },
      actionButton(kh, { className: 'ag-sbp-proj-hdr', 'data-ag-sbp-proj-toggle': p.id, 'aria-expanded': p.collapsed ? 'false' : 'true', title: hdrTitle },
        classSpan(kh, 'ag-sbp-proj-chev', null, svgChev(doc)),
        classSpan(kh, 'ag-sbp-proj-ico', null, svgFolder(doc)),
        classSpan(kh, 'ag-sbp-proj-name', null, p.name)),
      badgeNodes.length > 0 && kh('div', { className: 'ag-sbp-proj-badges', 'aria-hidden': 'true' }, badgeNodes),
      classDiv(kh, 'ag-sbp-proj-actions', null,
        FEAT.projects && actionButton(kh, { className: 'ag-sbp-act-btn', 'data-ag-sbp-proj-open': p.id, title: L('在项目页打开', 'Open in Projects'), 'aria-label': L('在项目页打开', 'Open in Projects') }, svgCockpit(doc)),
        actionButton(kh, { className: 'ag-sbp-act-btn', 'data-ag-sbp-proj-new': p.id, title: L('在项目中新建对话', 'New chat in project'), 'aria-label': L('在项目中新建对话', 'New chat in project') }, svgPlus(doc)))
    );
    hdrFeatWeakMap.set(el, `${FEAT.i18n ? 1 : 0}:${FEAT.projects ? 1 : 0}`);
    return el;
  }

  function patchProjHdrWrap(blockEl, p, hdrTitle, kh, doc) {
    const hdrWrap = findOne(blockEl, ':scope > .ag-sbp-proj-hdr-wrap');
    if (!hdrWrap || hdrFeatWeakMap.get(hdrWrap) !== `${FEAT.i18n ? 1 : 0}:${FEAT.projects ? 1 : 0}`) {
      const next = buildProjHdrWrap(p, hdrTitle, kh, doc);
      if (hdrWrap) blockEl.replaceChild(next, hdrWrap); else blockEl.insertBefore(next, blockEl.firstChild);
      return;
    }
    const colStr = p.collapsed ? 'true' : 'false';
    setAttr(hdrWrap, ATTR_COLLAPSED, colStr);
    const hdrBtn = findOne(hdrWrap, ':scope > .ag-sbp-proj-hdr');
    if (hdrBtn) {
      const expStr = p.collapsed ? 'false' : 'true';
      setAttr(hdrBtn, ATTR_ARIA_EXPANDED, expStr);
      setAttr(hdrBtn, 'title', hdrTitle);
      setTxt(findOne(hdrBtn, '.ag-sbp-proj-name'), p.name);
    }
    const badgeNodes = p.collapsed && FEAT.folderStatus ? renderCollapsedProjBadgeNodes(p, kh, doc) : [];
    const oldBadges = findOne(hdrWrap, ':scope > .ag-sbp-proj-badges');
    if (badgeNodes.length > 0) {
      if (oldBadges) setChildren(oldBadges, badgeNodes);
      else hdrWrap.insertBefore(kh('div', { className: 'ag-sbp-proj-badges', 'aria-hidden': 'true' }, badgeNodes), findOne(hdrWrap, ':scope > .ag-sbp-proj-actions'));
    } else if (oldBadges) oldBadges.remove();
  }

  function reconcileRowList(container, chats, rowSigs, indented, footerEl, activeId, nowSec, kh, doc) {
    const existingByCid = new Map();
    for (const ch of container.children) { const cid = readAttr(ch, 'data-ag-sbp-id'); if (cid) existingByCid.set(cid, ch); }
    const desired = chats.map((c) => {
      const sig = rowSigs.get(c.id), oldRow = existingByCid.get(c.id);
      if (oldRow && rowSigWeakMap.get(oldRow) === sig) return oldRow;
      const row = renderRowEl(c, activeId, nowSec, indented, kh, doc);
      rowSigWeakMap.set(row, sig);
      return row;
    });
    if (footerEl) desired.push(footerEl);
    reconcileChildOrder(container, desired);
  }

  function reconcileProjBody(blockEl, p, rowSigs, activeId, nowSec, kh, doc) {
    let rowsWrap = findOne(blockEl, ':scope > .ag-sbp-proj-rows');
    if (p.collapsed) { if (rowsWrap) rowsWrap.remove(); return; }
    let footerToggle = null;
    if (p.hiddenCount > 0) {
      const moreLabel = p.visibleChats.length === 0
        ? (FEAT.i18n ? `展开全部 ${p.hiddenCount} 条` : `Show all ${p.hiddenCount}`)
        : (FEAT.i18n ? `展开余下 ${p.hiddenCount} 条` : `Show ${p.hiddenCount} more`);
      footerToggle = actionButton(kh, { className: UI_AG_SBP_MORE_BTN_IS_INDENTED, 'data-ag-sbp-more-proj': p.id },
        classSpan(kh, 'ag-sbp-more-label', null, moreLabel), renderHiddenStatusHints(p.hiddenStatus, kh));
    } else if (p.canCollapseToCompact) {
      footerToggle = actionButton(kh, { className: UI_AG_SBP_MORE_BTN_IS_INDENTED, 'data-ag-sbp-less-proj': p.id }, L('收起至精简视图', 'Show less'));
    }
    if (!p.visibleChats.length && !footerToggle) { if (rowsWrap) rowsWrap.remove(); return; }
    if (!rowsWrap) { rowsWrap = classDiv(kh, 'ag-sbp-proj-rows', null); appendNode(blockEl, rowsWrap); }
    reconcileRowList(rowsWrap, p.visibleChats, rowSigs, true, footerToggle, activeId, nowSec, kh, doc);
  }

  function buildProjectsSecHdrBar(model, kh, doc) {
    const { allocated, maxPerProject, maxTotal, sortMode, hasPendingDrift, projSecCollapsed } = model;
    const pillSpec = buildBudgetPillSpec(allocated, maxPerProject, maxTotal);
    const pillEl = pillSpec ? kh('span', { className: 'ag-sbp-budget-pill', ...(pillSpec.expandedOverride ? { 'data-expanded-override': '1' } : {}), title: pillSpec.title }, pillSpec.text) : null;
    const sortModeLabel = sortMode === 'fixed' ? L('固定顺序', 'Fixed') : sortMode === 'name' ? L('按名称', 'Name') : sortMode === 'usage' ? L('按用量', 'Usage') : L('最近活跃', 'Recent');
    const refreshTip = getRefreshTip(sortMode, hasPendingDrift);
    return classDiv(kh, 'ag-sbp-sec-hdr-bar', null,
      actionButton(kh, { className: 'ag-sbp-sec-hdr', 'data-ag-sbp-sec-toggle': 'projects', 'aria-expanded': !projSecCollapsed },
        kh('span', null, L('项目', 'Projects')), pillEl, classSpan(kh, 'ag-sbp-sec-chev', null, svgChev(doc))),
      classDiv(kh, 'ag-sbp-sec-tools', null,
        (sortMode === 'recent' || sortMode === 'usage') && kh('button', { type: 'button', className: 'ag-sbp-sec-tool ag-sbp-refresh-btn', 'data-ag-sbp-sort-refresh': '1', 'data-stale': hasPendingDrift ? '1' : '0', title: refreshTip, 'aria-label': refreshTip }, svgRefresh(doc)),
        kh('button', { type: 'button', className: 'ag-sbp-sec-tool ag-sbp-sort-btn', 'data-ag-sbp-sort-toggle': '1', 'data-sort-mode': sortMode, 'aria-haspopup': 'menu', 'aria-expanded': sortMenuOpen ? 'true' : 'false', title: L(`排序方式：${sortModeLabel}`, `Sort: ${sortModeLabel}`), 'aria-label': L('切换项目排序方式', 'Sort projects') }, svgSort(doc)),
        actionButton(kh, { className: 'ag-sbp-sec-add', 'data-ag-sbp-new-proj': '1', title: L('新建项目', 'New project'), 'aria-label': L('新建项目', 'New project') }, svgPlus(doc)))
    );
  }

  function patchProjectsSecHdrInPlace(projectsSecEl, model, kh) {
    const { allocated, maxPerProject, maxTotal, sortMode, hasPendingDrift, projSecCollapsed } = model;
    writeAttr(projectsSecEl, ATTR_COLLAPSED, projSecCollapsed ? '1' : '0');
    const toggleBtn = findOne(projectsSecEl, '[data-ag-sbp-sec-toggle="projects"]');
    if (toggleBtn) {
      writeAttr(toggleBtn, ATTR_ARIA_EXPANDED, projSecCollapsed ? 'false' : 'true');
      const pillSpec = buildBudgetPillSpec(allocated, maxPerProject, maxTotal);
      let pillEl = findOne(toggleBtn, '.ag-sbp-budget-pill');
      if (pillSpec) {
        if (!pillEl) { pillEl = classSpan(kh, 'ag-sbp-budget-pill', null, pillSpec.text); toggleBtn.insertBefore(pillEl, findOne(toggleBtn, '.ag-sbp-sec-chev')); }
        else setTxt(pillEl, pillSpec.text);
        setAttr(pillEl, 'title', pillSpec.title);
        if (pillSpec.expandedOverride) writeAttr(pillEl, 'data-expanded-override', '1'); else dropAttr(pillEl, 'data-expanded-override');
      } else if (pillEl) pillEl.remove();
    }
    const refreshBtn = findOne(projectsSecEl, '[data-ag-sbp-sort-refresh]');
    if (refreshBtn) {
      const tip = getRefreshTip(sortMode, hasPendingDrift);
      writeAttr(refreshBtn, 'data-stale', hasPendingDrift ? '1' : '0');
      writeAttr(refreshBtn, 'title', tip);
      writeAttr(refreshBtn, ATTR_ARIA_LABEL, tip);
    }
    const sortBtn = findOne(projectsSecEl, '[data-ag-sbp-sort-toggle]');
    if (sortBtn) writeAttr(sortBtn, ATTR_ARIA_EXPANDED, sortMenuOpen ? 'true' : 'false');
  }

  function reconcileSectionDom(sec, model, prevActiveId, prevAgeSig) {
    const doc = sec.ownerDocument || document, { h: kh } = createDomKit(doc);
    const { allocated, standaloneChats, standaloneShown, activeId, nowSec, projSecCollapsed, convSecCollapsed } = model;

    let projectsSecEl = findOne(sec, ':scope > .ag-sbp-section[data-section="projects"]');
    if (!allocated.items.length) {
      if (projectsSecEl) projectsSecEl.remove();
      projectsSecEl = null; lastProjSecHdrSig = ''; lastProjSecHdrKey = ''; lastProjSigs.clear();
    } else {
      const hdrKey = `${FEAT.i18n ? 1 : 0}:${model.sortMode}`;
      if (!projectsSecEl) {
        projectsSecEl = kh('div', { className: 'ag-sbp-section', 'data-section': 'projects', 'data-collapsed': projSecCollapsed ? '1' : '0' }, buildProjectsSecHdrBar(model, kh, doc), classDiv(kh, 'ag-sbp-proj-list', null));
        lastProjSecHdrSig = model.projSecHdrSig; lastProjSecHdrKey = hdrKey;
      } else if (model.projSecHdrSig !== lastProjSecHdrSig) {
        if (hdrKey !== lastProjSecHdrKey) {
          writeAttr(projectsSecEl, ATTR_COLLAPSED, projSecCollapsed ? '1' : '0');
          const oldBar = findOne(projectsSecEl, SEL_SCOPE_AG_SBP_SEC_HDR_BAR), nextBar = buildProjectsSecHdrBar(model, kh, doc);
          if (oldBar) projectsSecEl.replaceChild(nextBar, oldBar); else projectsSecEl.insertBefore(nextBar, projectsSecEl.firstChild);
          lastProjSecHdrKey = hdrKey;
        } else patchProjectsSecHdrInPlace(projectsSecEl, model, kh);
        lastProjSecHdrSig = model.projSecHdrSig;
      }
      const listEl = findOne(projectsSecEl, ':scope > .ag-sbp-proj-list');
      if (projSecCollapsed) {
        if (listEl && listEl.firstChild) setChildren(listEl);
        lastProjSigs.clear();
      } else if (listEl) {
        const existingBlocks = new Map();
        for (const ch of listEl.children) { const pid = readAttr(ch, 'data-proj-id'); if (pid) existingBlocks.set(pid, ch); }
        const desiredBlocks = [], nextSigs = new Map();
        for (const p of allocated.items) {
          const sigs = model.projSigMap.get(p.id), prev = lastProjSigs.get(p.id);
          let blockEl = existingBlocks.get(p.id);
          if (!blockEl) {
            blockEl = kh('div', { className: 'ag-sbp-proj-block', 'data-proj-id': p.id }, buildProjHdrWrap(p, sigs.hdrTitle, kh, doc));
            reconcileProjBody(blockEl, p, sigs.rowSigs, activeId, nowSec, kh, doc);
          } else if (!prev || prev.blockSig !== sigs.blockSig) {
            if (!prev || prev.hdrSig !== sigs.hdrSig) patchProjHdrWrap(blockEl, p, sigs.hdrTitle, kh, doc);
            if (!prev || prev.bodySig !== sigs.bodySig) reconcileProjBody(blockEl, p, sigs.rowSigs, activeId, nowSec, kh, doc);
          }
          nextSigs.set(p.id, sigs);
          desiredBlocks.push(blockEl);
        }
        lastProjSigs = nextSigs;
        reconcileChildOrder(listEl, desiredBlocks);
      }
    }

    let standaloneSecEl = findOne(sec, ':scope > .ag-sbp-section[data-section="conversations"]');
    if (!standaloneChats.length) {
      if (standaloneSecEl) standaloneSecEl.remove();
      standaloneSecEl = null; lastStandaloneSig = ''; lastStandaloneLang = '';
    } else if (!standaloneSecEl || model.standaloneSig !== lastStandaloneSig) {
      const langKey = FEAT.i18n ? '1' : '0';
      const buildConvHdr = () => classDiv(kh, 'ag-sbp-sec-hdr-bar', null,
        actionButton(kh, { className: 'ag-sbp-sec-hdr', 'data-ag-sbp-sec-toggle': 'conversations', 'aria-expanded': !convSecCollapsed },
          kh('span', null, L('对话', 'Conversations')), classSpan(kh, 'ag-sbp-sec-chev', null, svgChev(doc))),
        actionButton(kh, { className: 'ag-sbp-sec-add', 'data-ag-sbp-new-chat': '1', title: L('新建对话', 'New conversation'), 'aria-label': L('新建对话', 'New conversation') }, svgPlus(doc)));
      if (!standaloneSecEl) {
        standaloneSecEl = kh('div', { className: 'ag-sbp-section', 'data-section': 'conversations', 'data-collapsed': convSecCollapsed ? '1' : '0' }, buildConvHdr());
        lastStandaloneLang = langKey;
      } else {
        writeAttr(standaloneSecEl, ATTR_COLLAPSED, convSecCollapsed ? '1' : '0');
        if (lastStandaloneLang !== langKey) {
          const oldBar = findOne(standaloneSecEl, SEL_SCOPE_AG_SBP_SEC_HDR_BAR), nextBar = buildConvHdr();
          if (oldBar) standaloneSecEl.replaceChild(nextBar, oldBar); else standaloneSecEl.insertBefore(nextBar, standaloneSecEl.firstChild);
          lastStandaloneLang = langKey;
        } else {
          const btn = findOne(standaloneSecEl, '[data-ag-sbp-sec-toggle="conversations"]');
          if (btn) writeAttr(btn, ATTR_ARIA_EXPANDED, convSecCollapsed ? 'false' : 'true');
        }
      }
      let convList = findOne(standaloneSecEl, ':scope > .ag-sbp-conv-list');
      if (convSecCollapsed) { if (convList) convList.remove(); }
      else {
        if (!convList) { convList = classDiv(kh, 'ag-sbp-conv-list', null); appendNode(standaloneSecEl, convList); }
        const moreEl = standaloneChats.length > standaloneShown.length
          ? actionButton(kh, { className: 'ag-sbp-more-btn', 'data-ag-sbp-more-chats': '1' }, FEAT.i18n ? `显示更多（还有 ${standaloneChats.length - standaloneShown.length} 条）` : `Show more (${standaloneChats.length - standaloneShown.length} left)`)
          : null;
        reconcileRowList(convList, standaloneShown, model.standaloneRowSigs, false, moreEl, activeId, nowSec, kh, doc);
      }
      lastStandaloneSig = model.standaloneSig;
    }

    reconcileChildOrder(sec, [projectsSecEl, standaloneSecEl].filter(Boolean));
    syncRowsMetaInPlace(sec, activeId, prevActiveId, model.ageSig, prevAgeSig, model.ageById);
  }

  function applyLocalTogglePatch(sec) {
    if (!lastSyncCtx || !sec || !sec.isConnected || renamingId) return false;
    const capPrefs = readCapPrefs();
    if (!capPrefs.enabled) return false;
    for (const p of lastSyncCtx.orderedProjects) { p.collapsed = collapsedProjects.has(p.id); p.expandedOverride = expandedProjectIds.has(p.id); }
    const nowSec = Math.floor(Date.now() / 1000);
    const model = buildRenderModel({ ...lastSyncCtx, capPrefs, nowSec });
    publishSidebarProjectState({ cap: capPrefs, allocMap: model.allocated.allocMap, notify: false });
    try { window.__agRemoteTap?.notifyProjectOrderChanged?.(); } catch {}
    reconcileSectionDom(sec, model, lastActiveId, lastAgeSig);
    lastSig = model.structSig; lastAgeSig = model.ageSig; lastActiveId = model.activeId;
    lastSyncCtx = { ...lastSyncCtx, capPrefs, nowSec };
    if (sortMenuOpen) renderSortMenu();
    return true;
  }

  function sync(bindings, state, activeId, hasFocus) {
    if (rtState.disposed || !bindings || !isCapActive()) {
      if (!rtState.disposed && bindings) publishSidebarProjectState({ cap: readCapPrefs() });
      remove();
      return false;
    }
    const { host: sbParent, container: sbGrand } = sidebar()?.getSidebarListHost?.(bindings.sidebar) || {};
    if (!sbParent || !sbGrand) { remove(); return false; }
    if (!hasNativeVirtualizedSidebar(bindings.sidebar)) { remove(); return false; }
    seedCollapsedFromNative(bindings.sidebar);

    const existingSec = hasDocument() ? elementById(UI_AG_CLAUDE_SIDEBAR_PROJECTS) : null;
    if (renamingId && existingSec && findOne(existingSec, '[data-ag-sbp-rename-input]')) { return true; }

    const capPrefs = readCapPrefs();
    const { sortMode, cooldownSec } = readSortPrefs();
    const { projects: rawProjects, standaloneChats } = collectSectionsData(bindings, state, activeId, hasFocus);
    latestProjects = rawProjects;
    if (!rawProjects.length && !standaloneChats.length) { remove(); return false; }

    if (sortMode === 'usage') { ensureSidebarUsageIfNeeded(rawProjects, forceSortRefresh); }

    const orderRes = resolveSidebarProjectOrder(rawProjects, sortSnapshot, {
      sortMode, cooldownSec, usageByProject: sidebarUsageMap, nowMs: Date.now(), forceRefresh: forceSortRefresh,
    });
    sortSnapshot = orderRes.nextSnapshot;
    forceSortRefresh = false;
    const liveOrderIds = orderRes.orderedProjects.map((p) => p.id);
    const liveOrderSig = `${sortMode}|${liveOrderIds.join(',')}`;
    if (hasWindow()) {
      window.__agySidebarProjectOrder = { mode: sortMode, orderIds: liveOrderIds, updatedAt: Date.now() };
    }
    if (liveOrderSig !== lastPublishedOrderSig) {
      lastPublishedOrderSig = liveOrderSig;
      try { window.__agRemoteTap?.notifyProjectOrderChanged?.(); } catch {}
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const liveProjIdSet = new Set(orderRes.orderedProjects.map((p) => p.id));
    for (const pid of expandedProjectIds) if (!liveProjIdSet.has(pid)) expandedProjectIds.delete(pid);

    const syncCtx = { orderedProjects: orderRes.orderedProjects, standaloneChats, capPrefs, sortMode, cooldownSec, hasPendingDrift: Boolean(orderRes.hasPendingDrift), activeId, nowSec };
    const model = buildRenderModel(syncCtx);
    publishSidebarProjectState({ cap: capPrefs, allocMap: model.allocated.allocMap });

    itemsById = new Map();
    for (const p of model.allocated.items) for (const c of p.chats) itemsById.set(c.id, c);
    for (const c of standaloneChats) itemsById.set(c.id, c);

    let sec = elementById(UI_AG_CLAUDE_SIDEBAR_PROJECTS);
    const wrongParent = !sec || sec.parentElement !== sbGrand;
    const wrongPosition = sec && sec.parentElement === sbGrand && sec.previousSibling !== sbParent;

    if (wrongParent) {
      if (sec) sec.remove();
      sec = newElement('section');
      sec.id = UI_AG_CLAUDE_SIDEBAR_PROJECTS;
      writeAttr(sec, ATTR_MAGA_OWN, '1');
      writeAttr(sec, ATTR_AG_I18N_IGNORE, '1');
      writeAttr(sec, ATTR_ARIA_LABEL, L('项目与对话', 'Projects & Conversations'));
      bindEvent(sec, 'click', (ev) => {
        const t = ev.target;
        if (!t || !t.closest) return;
        const stop = () => { stopEvent(ev); };
        const resync = () => {
          publishSidebarProjectState({ notify: false });
          try { window.__agRemoteTap?.notifyProjectOrderChanged?.(); } catch {}
          lastSig = '';
          requestSync();
        };
        const patchOrResync = () => { if (!applyLocalTogglePatch(sec)) resync(); };
        const hit = (sel) => nearest(t, sel);
        let el;

        if ((el = hit('[data-ag-sbp-sec-toggle]'))) {
          stop();
          const secKey = readAttr(el, 'data-ag-sbp-sec-toggle');
          if (secKey === 'projects') expandedProjectIds.clear();
          else if (secKey === 'conversations') standaloneLimit = DEFAULT_STANDALONE_LIMIT;
          if (collapsedSections.has(secKey)) collapsedSections.delete(secKey); else collapsedSections.add(secKey);
          saveJsonSet(COLLAPSED_SECS_KEY, collapsedSections);
          return patchOrResync();
        }
        if (hit('[data-ag-sbp-sort-refresh]')) { stop(); closeSortMenu(); forceSortRefresh = true; usageFetchedAt = 0; return resync(); }
        if ((el = hit('[data-ag-sbp-sort-toggle]'))) { stop(); closeRowMenu(); return toggleSortMenu(el); }
        if (hit('[data-ag-sbp-new-proj]')) { stop(); closeSortMenu(); closeRowMenu(); return rt.projects?.triggerNativeNewProject?.(); }
        if (hit('[data-ag-sbp-new-chat]')) {
          stop(); closeSortMenu(); closeRowMenu();
          if (rtState.projectsViewOpen) rt.projects?.closeProjectsView?.();
          return sidebar()?.triggerNewConversationFromSidebar?.(currentBindings(bindings));
        }
        if ((el = hit('[data-ag-sbp-proj-new]'))) { stop(); closeRowMenu(); const pid = readAttr(el, 'data-ag-sbp-proj-new'); if (pid) rt.projects?.startNewChatInProjectById?.(pid); return; }
        if ((el = hit('[data-ag-sbp-proj-open]'))) { stop(); closeRowMenu(); const pid = readAttr(el, 'data-ag-sbp-proj-open'); if (pid && FEAT.projects) rt.projects?.openProjectsView?.(pid); return; }
        if ((el = hit('[data-ag-sbp-proj-toggle]'))) {
          stop();
          const pid = readAttr(el, 'data-ag-sbp-proj-toggle');
          if (pid) {
            expandedProjectIds.delete(pid);
            if (collapsedProjects.has(pid)) collapsedProjects.delete(pid); else collapsedProjects.add(pid);
            saveJsonSet(COLLAPSED_PROJS_KEY, collapsedProjects);
            patchOrResync();
          }
          return;
        }
        if ((el = hit('[data-ag-sbp-more-proj]'))) { stop(); const pid = readAttr(el, 'data-ag-sbp-more-proj'); if (pid) { expandedProjectIds.add(pid); patchOrResync(); } return; }
        if ((el = hit('[data-ag-sbp-less-proj]'))) { stop(); const pid = readAttr(el, 'data-ag-sbp-less-proj'); if (pid) { expandedProjectIds.delete(pid); patchOrResync(); } return; }
        if (hit('[data-ag-sbp-more-chats]')) { stop(); standaloneLimit += 20; return patchOrResync(); }
        if ((el = hit('[data-ag-sbp-pin]'))) { stop(); closeRowMenu(); return sidebar()?.mutateRecentConversationAnnotation?.(readAttr(el, 'data-ag-sbp-pin'), { pinned: true }, currentBindings(bindings)); }
        if ((el = hit('[data-ag-sbp-menu]'))) {
          stop(); closeSortMenu();
          const item = itemsById.get(readAttr(el, 'data-ag-sbp-menu')), r = rectOf(el);
          if (item) sidebar()?.openRecentRowMenu?.(item, r.right + 4, r.bottom + 4, 'sbp');
          return;
        }
        if (hit('[data-ag-sbp-rename-input]')) { ev.stopPropagation(); return; }
        if ((el = hit('[data-ag-sbp-id]'))) {
          if (Date.now() - lastDragEndTs < 260) return;
          const cid = readAttr(el, 'data-ag-sbp-id');
          if (renamingId && renamingId === cid) return;
          closeRowMenu();
          if (rtState.projectsViewOpen) rt.projects?.closeProjectsView?.();
          sidebar()?.navigateSidebarConversation?.(cid, currentBindings(bindings));
          requestSync();
        }
      });

      bindConversationRows(sec, 'sbp', {
        getItem: id => itemsById.get(id), getRenaming: () => renamingId, commit: commitInlineRename,
        menu(item, x, y) {
          closeSortMenu();
          sidebar()?.openRecentRowMenu?.(item, x, y, 'sbp');
        },
        drag: (...args) => sidebar()?.attachConversationDragTransfer?.(...args),
        dragEnded: ts => { lastDragEndTs = ts; },
        navigate(id) {
          if (rtState.projectsViewOpen) rt.projects?.closeProjectsView?.();
          sidebar()?.navigateSidebarConversation?.(id, currentBindings(bindings));
          requestSync();
        },
      });
      sbGrand.insertBefore(sec, sbParent.nextSibling);
      resetRenderCache();
    } else if (wrongPosition) {
      sbGrand.insertBefore(sec, sbParent.nextSibling);
      lastSig = '';
      lastAgeSig = '';
      lastActiveId = '';
    }

    lastSyncCtx = syncCtx;
    if (model.structSig === lastSig) {
      syncRowsMetaInPlace(sec, activeId, lastActiveId, model.ageSig, lastAgeSig, model.ageById);
      lastActiveId = activeId;
      lastAgeSig = model.ageSig;
      return true;
    }

    const prevActiveId = lastActiveId;
    const prevAgeSig = lastAgeSig;
    lastSig = model.structSig;
    lastAgeSig = model.ageSig;
    lastActiveId = activeId;
    reconcileSectionDom(sec, model, prevActiveId, prevAgeSig);
    if (sortMenuOpen) renderSortMenu();
    return true;
  }

  const onPrefsChanged = () => {
    expandedProjectIds.clear();
    forceSortRefresh = true;
    lastSig = '';
    publishSidebarProjectState({ cap: readCapPrefs() });
    if (sortMenuOpen) renderSortMenu();
    requestSync();
    sidebar()?.syncSidebarHideNativeProjects?.();
  };
  const onProjectsUsageUpdated = (e) => {
    const next = e?.detail?.byProject;
    if (!isRecord(next)) return;
    Object.assign(sidebarUsageMap, next);
    usageFetchedAt = Date.now();
    if (readSortPrefs().sortMode === 'usage') { lastSig = ''; requestSync(); }
  };
  if (hasWindow() && isCallable(window.addEventListener)) {
    bindEvent(window, EVENT_SIDEBAR_CAP_PREFS_CHANGED, onPrefsChanged);
    bindEvent(window, EVENT_PROJECTS_USAGE_UPDATED, onProjectsUsageUpdated);
  }

  function normProjectPath(s) {
    return trimText(s)
      .replace(/^file:\/\//i, '')
      .replace(/^\/([A-Za-z]:)/, '$1')
      .replace(/\\/g, '/')
      .replace(/\/+$/, '')
      .toLowerCase();
  }

  function resolveTargetProjectId(projectKey = '', projectName = '') {
    const reqKey = trimText(projectKey);
    const reqName = trimText(projectName);
    if (!reqKey && !reqName) return '';
    const domBtns =
      hasDocument() ? Array.from(pageElements('#ag-claude-sidebar-projects [data-ag-sbp-proj-toggle]')) : [];
    const domEntries = domBtns
      .map((b) => ({
        id: trimText(readAttr(b, 'data-ag-sbp-proj-toggle')),
        name: trimText(findOne(b, '.ag-sbp-proj-name')?.textContent),
      }))
      .filter((e) => e.id);
    const known = [...latestProjects, ...domEntries];
    for (const p of known) {
      if (reqKey && p.id === reqKey) return p.id;
    }
    if (reqKey && (collapsedProjects.has(reqKey) || expandedProjectIds.has(reqKey))) return reqKey;
    for (const p of known) {
      if ((reqName && (p.name === reqName || p.rawName === reqName)) || (reqKey && (p.name === reqKey || p.rawName === reqKey))) {
        return p.id;
      }
    }
    const normTargets = [reqKey, reqName].map(normProjectPath).filter(Boolean);
    for (const p of known) {
      const cands = [p.id, p.name, p.rawName, ...(asList(p.folderPaths))].map(normProjectPath).filter(Boolean);
      if (normTargets.some((t) => cands.includes(t))) return p.id;
    }
    for (const set of [collapsedProjects, expandedProjectIds]) {
      for (const k of set) {
        const nk = normProjectPath(k);
        if (nk && normTargets.includes(nk)) return k;
      }
    }
    return reqKey || reqName;
  }

  function setProjectState({ projectKey = '', projectName = '', collapsed, expandedMore } = {}) {
    const pid = resolveTargetProjectId(projectKey, projectName);
    if (!pid) return { ok: false, error: 'invalid_project_key' };
    const hasCollapsed = typeof collapsed === 'boolean';
    const hasExpandedMore = typeof expandedMore === 'boolean';
    if (!hasCollapsed && !hasExpandedMore) return { ok: false, error: 'invalid_project_state' };
    if (hasCollapsed) {
      if (collapsed) collapsedProjects.add(pid); else collapsedProjects.delete(pid);
      saveJsonSet(COLLAPSED_PROJS_KEY, collapsedProjects);
    }
    if (hasExpandedMore) { if (expandedMore) expandedProjectIds.add(pid); else expandedProjectIds.delete(pid); }
    publishSidebarProjectState({ notify: false });
    try { window.__agRemoteTap?.notifyProjectOrderChanged?.(); } catch {}
    lastSig = '';
    requestSync();
    return {
      ok: true, projectKey: pid, collapsed: collapsedProjects.has(pid), expandedMore: expandedProjectIds.has(pid),
    };
  }

  const projectControl = { setProjectState };
  if (hasWindow()) { window.__agySidebarProjectControl = projectControl; }

  function dispose() {
    if (hasWindow() && isCallable(window.removeEventListener)) {
      unbindEvent(window, EVENT_SIDEBAR_CAP_PREFS_CHANGED, onPrefsChanged);
      unbindEvent(window, EVENT_PROJECTS_USAGE_UPDATED, onProjectsUsageUpdated);
    }
    if (hasWindow() && window.__agySidebarProjectControl === projectControl) {
      window.__agySidebarProjectControl = null;
    }
    remove();
  }

  return { isCapActive, sync, remove, dispose, startInlineRename };
}
