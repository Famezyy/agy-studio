/**
 * Native Sidebar Virtual List Hiding, Pinned Height Measurement & Pinned Row Tooltips.
 * Extracted verbatim from sidebar-recents.mjs to keep modules well under the 2,000-line ceiling.
 */
import { asText, isCallable, isFiniteNumber, isString, trimText } from '../../../../studio/core/env.mjs';
import { bindEvent, dropAttr, elementById, findAll, findOne, hasAttr, pageElement, pageElements, readAttr, rectOf, unbindEvent, writeAttr, setAttr, ATTR_ARIA_LABEL, ATTR_INDEX, ATTR_MAGA_PIN_GLYPH, ATTR_SUBTEXT, SEL_CONVERSATION_LIST_SIDEBAR, SEL_PINNED_SECTION_HEADER_COORDINATOR_SECTION_HEADER, SEL_SECTION_HEADER, SEL_SIDEBAR_ADD_PROJECT_BUTTON, UI_AG_CLAUDE_RECENT_SECTION, UI_AG_CLAUDE_SIDEBAR_PROJECTS } from '../../../../studio/core/dom.mjs';

const ATTR_AG_PIN_TIP = 'data-ag-pin-tip';
const ATTR_AG_SB_HIDE_PROJ = 'data-ag-sb-hide-proj';
const ATTR_AG_SB_SHIFT_UP = 'data-ag-sb-shift-up';
const ATTR_AG_SB_UNIFIED = 'data-ag-sb-unified';

export function createSidebarHideNativeProjects(rt, deps = {}) {
  const { FEAT, L, state: rtState, frame, later, cancelLater, syncAttrTargetSet } = rt;
  const { findSidebarBindings, getSidebarListHost, getActiveCascadeId, syncRecentSection } = deps;

  let sidebarHideRaf = 0;
  let sidebarHideScrollEl = null;
  let stopObservingList = null;
  let sidebarListLayoutTarget = null;
  let layoutMoScheduled = false;
  let tooltipMoScheduled = false;
  let pinnedMeasureRetryTimer = 0;
  let pinnedMeasureRetries = 0;
  let keptMemo = null;

  const enqueueMoMicrotask = (fn) => {
    if (typeof queueMicrotask === 'function') queueMicrotask(fn); else Promise.resolve().then(fn);
  };

  function isNativeProjectsHidden() { return Boolean(FEAT.hideSidebarProjects || rt.sidebarProjects?.isCapActive?.()); }

  function scheduleSidebarHideSync() {
    if (rtState.disposed || sidebarHideRaf) return;
    sidebarHideRaf = frame(() => {
      sidebarHideRaf = 0;
      if (!rtState.disposed && isNativeProjectsHidden()) syncSidebarHideNativeProjects();
    });
  }

  function syncPinnedSidebarRowTooltips(root) {
    const scope = root || document;
    const pinGlyphSpans = new Set();
    findAll(scope, '[data-testid="conversation-row-sidebar"][data-pinned="true"] span > svg[data-project-glyph]').forEach((svg) => {
      if (svg.parentElement) pinGlyphSpans.add(svg.parentElement);
    });
    syncAttrTargetSet(ATTR_MAGA_PIN_GLYPH, pinGlyphSpans);

    const rows = findAll(scope, '[data-testid="conversation-row-sidebar"][data-pinned="true"][data-subtext]');
    for (const row of rows) {
      const subtext = trimText(readAttr(row, ATTR_SUBTEXT));
      const link = findOne(row, 'a[href]');
      if (!subtext) {
        if (link && readAttr(link, ATTR_AG_PIN_TIP) === '1') {
          dropAttr(link, 'title');
          dropAttr(link, ATTR_AG_PIN_TIP);
        }
        continue;
      }
      const titleSpan = findOne(row, '.flex-col > span');
      const baseTitle = trimText((link && readAttr(link, ATTR_ARIA_LABEL)) || (titleSpan && titleSpan.textContent));
      const tip = baseTitle ? `${baseTitle}\n${L('所属项目：', 'Project: ')}${subtext}` : `${L('所属项目：', 'Project: ')}${subtext}`;
      const target = link || row;
      if (readAttr(target, 'title') !== tip) {
        writeAttr(target, 'title', tip);
        writeAttr(target, ATTR_AG_PIN_TIP, '1');
      }
    }
  }

  function clearPinnedSidebarRowTooltips() {
    pageElements('[data-ag-pin-tip="1"]').forEach((el) => { dropAttr(el, 'title'); dropAttr(el, ATTR_AG_PIN_TIP); });
    pageElements('[data-maga-pin-glyph="1"]').forEach((el) => { dropAttr(el, ATTR_MAGA_PIN_GLYPH); });
  }

  function parseVirtualTranslateY(el) {
    if (!el) return 0;
    const tf = asText(el.style && el.style.transform);
    const m = tf.match(/translateY\(([-\d.]+)px\)/i);
    if (m) return Number(m[1]) || 0;
    return 0;
  }

  function clearPinnedMeasureRetry() {
    if (pinnedMeasureRetryTimer) {
      if (isCallable(cancelLater)) cancelLater(pinnedMeasureRetryTimer); else clearTimeout(pinnedMeasureRetryTimer);
      pinnedMeasureRetryTimer = 0;
    }
    pinnedMeasureRetries = 0;
  }

  function schedulePinnedMeasureRetry() {
    if (rtState.disposed || pinnedMeasureRetryTimer || pinnedMeasureRetries >= 6) return;
    pinnedMeasureRetries += 1;
    pinnedMeasureRetryTimer = later(() => {
      pinnedMeasureRetryTimer = 0;
      if (!rtState.disposed && isNativeProjectsHidden()) syncSidebarHideNativeProjects();
    }, 80);
  }

  function countActiveStoreKeptItems(state) {
    const ts = state && state.trajectorySummaries;
    const hasStore = Boolean(ts && typeof ts === 'object');
    if (!hasStore) return { hasStore: false, pinnedCount: 0, coordCount: 0, total: 0 };
    const rawSummaries = ts.summaries || null;
    const rawIndexes = ts.indexes || null;
    const rawPinned = rawIndexes ? rawIndexes.pinned : null;
    const rawCoordinator = rawIndexes ? rawIndexes.coordinator : null;
    if (
      keptMemo && keptMemo.summaries === rawSummaries && keptMemo.indexes === rawIndexes &&
      keptMemo.pinned === rawPinned &&
      keptMemo.coordinator === rawCoordinator
    ) { return keptMemo.result; }
    const summaries = rawSummaries || {};
    const indexes = rawIndexes || {};
    const toIds = (col) => {
      if (!col) return [];
      if (isCallable(col[Symbol.iterator]) && !isString(col)) return Array.from(col);
      if (typeof col === 'object') return Object.keys(col);
      return [];
    };
    const pinnedIds = new Set();
    for (const id of toIds(indexes.pinned)) {
      if (id && !(summaries[id] && summaries[id].annotations && summaries[id].annotations.archived)) pinnedIds.add(id);
    }
    for (const [id, s] of Object.entries(summaries)) {
      if (id && s?.annotations?.pinned && !s.annotations.archived) pinnedIds.add(id);
    }
    let coordCount = 0;
    for (const id of toIds(indexes.coordinator)) {
      if (id && !(summaries[id] && summaries[id].annotations && summaries[id].annotations.archived)) coordCount += 1;
    }
    const result = { hasStore, pinnedCount: pinnedIds.size, coordCount, total: pinnedIds.size + coordCount };
    keptMemo = { summaries: rawSummaries, indexes: rawIndexes, pinned: rawPinned, coordinator: rawCoordinator, result };
    return result;
  }

  function estimatePinnedBootstrapHeight(cutIdx, storeKept) {
    const estRows = Math.max(Number(cutIdx) || 0, storeKept.total + (storeKept.pinnedCount > 0 ? 1 : 0) + (storeKept.coordCount > 0 ? 1 : 0), 2);
    return Math.max(72, Math.min(360, estRows * 36));
  }

  function clearSidebarHideNativeProjects() {
    keptMemo = null;
    clearPinnedMeasureRetry();
    if (sidebarHideScrollEl) {
      unbindEvent(sidebarHideScrollEl, 'scroll', onSidebarHideScroll);
      sidebarHideScrollEl = null;
    }
    if (stopObservingList) {
      try { stopObservingList(); } catch {}
      stopObservingList = null;
      sidebarListLayoutTarget = null;
    }
    const scrollBox = pageElement(SEL_CONVERSATION_LIST_SIDEBAR);
    const { host: sbParent } = getSidebarListHost(scrollBox);
    if (sbParent) { dropAttr(sbParent, ATTR_AG_SB_UNIFIED); sbParent.style.removeProperty('--ag-sb-pinned-height'); }
    if (scrollBox && scrollBox !== sbParent) {
      dropAttr(scrollBox, ATTR_AG_SB_UNIFIED);
      scrollBox.style.removeProperty('--ag-sb-pinned-height');
    }
    const list = scrollBox && scrollBox.firstElementChild;
    if (!list) return;
    list.style.removeProperty('--ag-sb-proj-shift');
    delete list.dataset.agProjIdx;
    delete list.dataset.agConvIdx;
    delete list.dataset.agProjShift;
    delete list.dataset.agCutIdx;
    delete list.dataset.agPinnedH;
    for (const child of list.children) {
      dropAttr(child, ATTR_AG_SB_HIDE_PROJ);
      dropAttr(child, ATTR_AG_SB_SHIFT_UP);
    }
  }

  function setPinnedHostState(el, mode, px) {
    setAttr(el, ATTR_AG_SB_UNIFIED, mode);
    if (el.style.getPropertyValue('--ag-sb-pinned-height') !== px) el.style.setProperty('--ag-sb-pinned-height', px);
  }

  function onSidebarHideScroll() {
    if (sidebarHideScrollEl && sidebarHideScrollEl.scrollTop > 0) {
      try { sidebarHideScrollEl.scrollTop = 0; } catch {}
    }
    scheduleSidebarHideSync();
  }

  function syncSidebarHideNativeProjects() {
    const scrollBox = pageElement(SEL_CONVERSATION_LIST_SIDEBAR);
    const capActive = Boolean(rt.sidebarProjects?.isCapActive?.());
    if (rtState.disposed || (!FEAT.hideSidebarProjects && !capActive)) {
      if (scrollBox && !rtState.disposed) syncPinnedSidebarRowTooltips(scrollBox);
      clearSidebarHideNativeProjects();
      return;
    }
    const { host: sbParent } = getSidebarListHost(scrollBox);
    const list = scrollBox && scrollBox.firstElementChild;
    if (!scrollBox || !sbParent || !list) {
      if (scrollBox && !rtState.disposed) syncPinnedSidebarRowTooltips(scrollBox);
      return;
    }

    /* Guard against hiding native sidebar lists when custom sidebar section failed to mount on a live React host */
    const hasReactHost = Boolean(
      elementById('root') || Object.keys(list).some((k) => k.startsWith('__react')) ||
        Object.keys(scrollBox).some((k) => k.startsWith('__react'))
    );
    const expectedSecId = FEAT.hideSidebarProjects ? UI_AG_CLAUDE_RECENT_SECTION : UI_AG_CLAUDE_SIDEBAR_PROJECTS;
    if (hasReactHost && !elementById(expectedSecId)) {
      const bindings = findSidebarBindings();
      if (bindings) {
        if (FEAT.hideSidebarProjects) {
          syncRecentSection(
            bindings,
            bindings.store.getState(),
            getActiveCascadeId(),
            isCallable(document.hasFocus) ? document.hasFocus() : true
          );
        } else {
          rt.sidebarProjects?.sync?.(
            bindings,
            bindings.store.getState(),
            getActiveCascadeId(),
            isCallable(document.hasFocus) ? document.hasFocus() : true
          );
        }
      }
      if (!elementById(expectedSecId)) {
        syncPinnedSidebarRowTooltips(scrollBox);
        clearSidebarHideNativeProjects();
        return;
      }
    }

    const storeKept = countActiveStoreKeptItems(findSidebarBindings()?.store?.getState?.());
    const indexed = [];
    for (const child of list.children) {
      const rawIdx = readAttr(child, ATTR_INDEX);
      if (rawIdx === null || rawIdx === '') continue;
      const idx = Number(rawIdx);
      if (isFiniteNumber(idx)) indexed.push({ idx, el: child, isPinnedRow: false, rectH: 0 });
    }
    if (!indexed.length) {
      syncPinnedSidebarRowTooltips(scrollBox);
      if (storeKept.total > 0) {
        setPinnedHostState(sbParent, 'pinned', `${estimatePinnedBootstrapHeight(0, storeKept)}px`);
        schedulePinnedMeasureRetry();
      } else if (storeKept.hasStore && storeKept.total === 0 && readAttr(sbParent, ATTR_AG_SB_UNIFIED) === 'pinned') {
        clearPinnedMeasureRetry();
        setPinnedHostState(sbParent, 'empty', '0px');
      }
      return;
    }
    indexed.sort((a, b) => a.idx - b.idx);

    /* Sections that stay native above the cut: Pinned and (v2.34+) Coordinators, which the native list
       renders BEFORE Pinned. Match by testid / data-title first so localized header text cannot misfire. */
    const KEPT_HDR_RE = /^(pinned|置顶对话|coordinators|协调器|编排器)$/i;
    const isKeptSectionHeader = (sh) =>
      Boolean(
        sh &&
        (findOne(sh, SEL_PINNED_SECTION_HEADER_COORDINATOR_SECTION_HEADER) ||
          KEPT_HDR_RE.test(trimText(readAttr(sh, 'data-title'))) ||
          KEPT_HDR_RE.test(trimText(sh.textContent)))
      );
    let hasPinnedHdr = false;
    let hasPinnedRowInDom = false;
    let projectsCutItem = null;
    let fallbackCutItem = null;
    for (let i = 0; i < indexed.length; i += 1) {
      const item = indexed[i];
      const sh = findOne(item.el, SEL_SECTION_HEADER);
      if (sh) { if (isKeptSectionHeader(sh)) hasPinnedHdr = true; else if (!fallbackCutItem) fallbackCutItem = item; }
      if (!projectsCutItem && findOne(item.el, SEL_SIDEBAR_ADD_PROJECT_BUTTON)) {
        projectsCutItem = item;
      }
      const isPinnedRow = Boolean(findOne(item.el, '[data-testid="conversation-row-sidebar"][data-pinned="true"]'));
      item.isPinnedRow = isPinnedRow;
      if (isPinnedRow) hasPinnedRowInDom = true;
    }
    const hasDomKept = hasPinnedHdr || hasPinnedRowInDom;
    const confirmedStoreEmpty = storeKept.hasStore && storeKept.total === 0;
    const cutItem = projectsCutItem || fallbackCutItem;
    const cutIsProjectsHeader = Boolean(projectsCutItem);

    /* Layout READ phase: measure scrollTop & bounding rects BEFORE any DOM writes to avoid forced reflows */
    const needsScrollTopReset = Boolean(scrollBox.scrollTop > 0);
    let preReadLastRectH = 0;
    if (!cutItem) {
      if (list.dataset.agCutIdx === undefined && hasPinnedHdr) {
        const lastEl = indexed[indexed.length - 1].el;
        preReadLastRectH = (lastEl.getBoundingClientRect && rectOf(lastEl).height) || 0;
      } else if (list.dataset.agCutIdx !== undefined) {
        for (let i = 0; i < indexed.length; i += 1) {
          if (indexed[i].isPinnedRow) {
            const el = indexed[i].el;
            indexed[i].rectH = (el.getBoundingClientRect && rectOf(el).height) || 0;
          }
        }
      }
    }

    /* DOM WRITE phase */
    syncPinnedSidebarRowTooltips(scrollBox);

    if (cutItem) {
      const isStickyFallback = !cutIsProjectsHeader && asText(cutItem.el?.style?.position).toLowerCase() === 'sticky';
      const measuredH = cutItem.idx === 0 ? 0 : Math.max(0, Math.round(parseVirtualTranslateY(cutItem.el)));
      let pinnedH = measuredH;
      let effectiveCutIdx = cutItem.idx;
      if (confirmedStoreEmpty && !hasDomKept) {
        pinnedH = 0;
        effectiveCutIdx = 0;
        clearPinnedMeasureRetry();
      } else if (measuredH > 0) { clearPinnedMeasureRetry(); } else if (
        storeKept.total > 0 || hasDomKept || (cutItem.idx > 0 && !isStickyFallback && !storeKept.hasStore)
      ) {
        pinnedH = estimatePinnedBootstrapHeight(cutItem.idx, storeKept);
        schedulePinnedMeasureRetry();
      } else {
        pinnedH = 0;
        if (isStickyFallback && !hasDomKept) effectiveCutIdx = 0;
        clearPinnedMeasureRetry();
      }
      const nextCutStr = String(effectiveCutIdx);
      const nextPinnedStr = String(pinnedH);
      if (list.dataset.agCutIdx !== nextCutStr) list.dataset.agCutIdx = nextCutStr;
      if (list.dataset.agPinnedH !== nextPinnedStr) list.dataset.agPinnedH = nextPinnedStr;
    }

    if (list.dataset.agCutIdx === undefined && !hasPinnedHdr) {
      /* Structure did not match any known section header — do NOT lock scrollTop or hide native list */
      clearSidebarHideNativeProjects();
      return;
    }

    /* Bind scroll lock & virtual-list observer only after confirming the native sidebar structure matches */
    if (sidebarHideScrollEl !== scrollBox) {
      if (sidebarHideScrollEl) unbindEvent(sidebarHideScrollEl, 'scroll', onSidebarHideScroll);
      sidebarHideScrollEl = scrollBox;
      bindEvent(scrollBox, 'scroll', onSidebarHideScroll, { passive: true });
    }
    if (rt.kernel && sidebarListLayoutTarget !== list) {
      stopObservingList?.();
      sidebarListLayoutTarget = list;
      stopObservingList = rt.kernel.observeTarget(list, {
        subtree: true,
        attributes: true,
        attributeFilter: ['style', ATTR_SUBTEXT, ATTR_INDEX],
      }, (muts) => {
        if (rtState.disposed || (!FEAT.hideSidebarProjects && !rt.sidebarProjects?.isCapActive?.())) return;
        let needTooltip = false;
        let needLayout = false;
        for (const m of muts) {
          if (m.attributeName === ATTR_SUBTEXT) { needTooltip = true; } else if ((m.attributeName === 'style' || m.attributeName === ATTR_INDEX) && m.target && m.target.parentElement === list) {
            needLayout = true;
          }
          if (needTooltip && needLayout) break;
        }
        if (needTooltip && !tooltipMoScheduled) {
          tooltipMoScheduled = true;
          enqueueMoMicrotask(() => {
            tooltipMoScheduled = false;
            if (rtState.disposed || (!FEAT.hideSidebarProjects && !rt.sidebarProjects?.isCapActive?.())) return;
            const curSb = pageElement(SEL_CONVERSATION_LIST_SIDEBAR);
            if (curSb) syncPinnedSidebarRowTooltips(curSb);
          });
        }
        if (needLayout && !layoutMoScheduled) {
          if (typeof requestAnimationFrame === 'function') { scheduleSidebarHideSync(); } else {
            layoutMoScheduled = true;
            enqueueMoMicrotask(() => {
              layoutMoScheduled = false;
              if (!rtState.disposed && isNativeProjectsHidden()) syncSidebarHideNativeProjects();
            });
          }
        }
      });
    }
    if (needsScrollTopReset) { try { scrollBox.scrollTop = 0; } catch {} }

    if (list.dataset.agCutIdx === undefined) {
      // Only pinned section exists in virtual list (no native Projects/Conversations headers rendered)
      const last = indexed[indexed.length - 1];
      const lastY = parseVirtualTranslateY(last.el);
      const lastRectH = preReadLastRectH;
      let estH = Math.max(0, Math.round(lastY + (lastRectH || 33) + 12));
      if ((estH === 0 || (lastY === 0 && lastRectH === 0)) && (hasPinnedHdr || storeKept.total > 0)) {
        estH = estimatePinnedBootstrapHeight(indexed.length, storeKept);
        schedulePinnedMeasureRetry();
      } else { clearPinnedMeasureRetry(); }
      setPinnedHostState(sbParent, estH > 0 ? 'pinned' : 'empty', `${estH}px`);
      for (const { el } of indexed) {
        if (hasAttr(el, ATTR_AG_SB_HIDE_PROJ)) dropAttr(el, ATTR_AG_SB_HIDE_PROJ);
        if (hasAttr(el, ATTR_AG_SB_SHIFT_UP)) dropAttr(el, ATTR_AG_SB_SHIFT_UP);
      }
      return;
    }

    let cutIdx = Number(list.dataset.agCutIdx);
    let pinnedH = Number(list.dataset.agPinnedH) || 0;
    if (!cutItem) {
      let maxPinnedIdx = -1;
      let maxPinnedBottom = pinnedH;
      for (const { idx, el, isPinnedRow, rectH } of indexed) {
        if (isPinnedRow) {
          if (idx > maxPinnedIdx) maxPinnedIdx = idx;
          const b = Math.round(parseVirtualTranslateY(el) + (rectH || 33));
          if (b > maxPinnedBottom) maxPinnedBottom = b;
        }
      }
      if (maxPinnedIdx >= cutIdx) {
        cutIdx = maxPinnedIdx + 1;
        pinnedH = maxPinnedBottom;
        const nextCutStr = String(cutIdx);
        const nextPinnedStr = String(pinnedH);
        if (list.dataset.agCutIdx !== nextCutStr) list.dataset.agCutIdx = nextCutStr;
        if (list.dataset.agPinnedH !== nextPinnedStr) list.dataset.agPinnedH = nextPinnedStr;
      }
    }
    setPinnedHostState(sbParent, pinnedH > 0 ? 'pinned' : 'empty', `${pinnedH}px`);
    if (list.style.getPropertyValue('--ag-sb-proj-shift')) list.style.removeProperty('--ag-sb-proj-shift');

    for (const { idx, el, isPinnedRow } of indexed) {
      if (hasAttr(el, ATTR_AG_SB_SHIFT_UP)) dropAttr(el, ATTR_AG_SB_SHIFT_UP);
      if (idx >= cutIdx && !isPinnedRow) { setAttr(el, ATTR_AG_SB_HIDE_PROJ, '1'); } else {
        if (hasAttr(el, ATTR_AG_SB_HIDE_PROJ)) dropAttr(el, ATTR_AG_SB_HIDE_PROJ);
      }
    }
  }

  return {
    isNativeProjectsHidden,
    scheduleSidebarHideSync,
    syncSidebarHideNativeProjects,
    clearSidebarHideNativeProjects,
    syncPinnedSidebarRowTooltips,
    clearPinnedSidebarRowTooltips,
    clearPinnedMeasureRetry,
    dispose() {
      keptMemo = null;
      layoutMoScheduled = false;
      tooltipMoScheduled = false;
      clearPinnedMeasureRetry();
      clearSidebarHideNativeProjects();
      clearPinnedSidebarRowTooltips();
      sidebarHideRaf = 0;
    },
  };
}
