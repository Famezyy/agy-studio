/**
 * Native Sidebar Virtual List Hiding, Pinned Height Measurement & Pinned Row Tooltips.
 * Extracted verbatim from sidebar-recents.mjs to keep modules well under the 2,000-line ceiling.
 */
export function createSidebarHideNativeProjects(rt, deps = {}) {
  const { FEAT, L, state: rtState, frame, later, cancelLater, syncAttrTargetSet, hooks } = rt;
  const { findSidebarBindings, getSidebarListHost, getActiveCascadeId, syncRecentSection } = deps;

  let sidebarHideRaf = 0;
  let sidebarHideScrollEl = null;
  let sidebarListLayoutMo = null;
  let sidebarListLayoutTarget = null;
  let layoutMoScheduled = false;
  let tooltipMoScheduled = false;
  let pinnedMeasureRetryTimer = 0;
  let pinnedMeasureRetries = 0;
  let keptMemo = null;

  const enqueueMoMicrotask = (fn) => {
    if (typeof queueMicrotask === 'function') queueMicrotask(fn);
    else Promise.resolve().then(fn);
  };

  function isNativeProjectsHidden() {
    return Boolean(FEAT.hideSidebarProjects || hooks.isSidebarProjectsCapActive?.());
  }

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
    scope.querySelectorAll('[data-testid="conversation-row-sidebar"][data-pinned="true"] span > svg[data-project-glyph]').forEach((svg) => {
      if (svg.parentElement) pinGlyphSpans.add(svg.parentElement);
    });
    syncAttrTargetSet('data-maga-pin-glyph', pinGlyphSpans);

    const rows = scope.querySelectorAll('[data-testid="conversation-row-sidebar"][data-pinned="true"][data-subtext]');
    for (const row of rows) {
      const subtext = String(row.getAttribute('data-subtext') || '').trim();
      const link = row.querySelector('a[href]');
      if (!subtext) {
        if (link && link.getAttribute('data-ag-pin-tip') === '1') {
          link.removeAttribute('title');
          link.removeAttribute('data-ag-pin-tip');
        }
        continue;
      }
      const titleSpan = row.querySelector('.flex-col > span');
      const baseTitle = String((link && link.getAttribute('aria-label')) || (titleSpan && titleSpan.textContent) || '').trim();
      const tip = baseTitle ? `${baseTitle}\n${L('所属项目：', 'Project: ')}${subtext}` : `${L('所属项目：', 'Project: ')}${subtext}`;
      const target = link || row;
      if (target.getAttribute('title') !== tip) {
        target.setAttribute('title', tip);
        target.setAttribute('data-ag-pin-tip', '1');
      }
    }
  }

  function clearPinnedSidebarRowTooltips() {
    document.querySelectorAll('[data-ag-pin-tip="1"]').forEach((el) => {
      el.removeAttribute('title');
      el.removeAttribute('data-ag-pin-tip');
    });
    document.querySelectorAll('[data-maga-pin-glyph="1"]').forEach((el) => {
      el.removeAttribute('data-maga-pin-glyph');
    });
  }

  function parseVirtualTranslateY(el) {
    if (!el) return 0;
    const tf = String((el.style && el.style.transform) || '');
    const m = tf.match(/translateY\(([-\d.]+)px\)/i);
    if (m) return Number(m[1]) || 0;
    return 0;
  }

  function clearPinnedMeasureRetry() {
    if (pinnedMeasureRetryTimer) {
      if (typeof cancelLater === 'function') cancelLater(pinnedMeasureRetryTimer);
      else clearTimeout(pinnedMeasureRetryTimer);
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
      keptMemo &&
      keptMemo.summaries === rawSummaries &&
      keptMemo.indexes === rawIndexes &&
      keptMemo.pinned === rawPinned &&
      keptMemo.coordinator === rawCoordinator
    ) {
      return keptMemo.result;
    }
    const summaries = rawSummaries || {};
    const indexes = rawIndexes || {};
    const toIds = (col) => {
      if (!col) return [];
      if (typeof col[Symbol.iterator] === 'function' && typeof col !== 'string') return Array.from(col);
      if (typeof col === 'object') return Object.keys(col);
      return [];
    };
    const pinnedIds = new Set();
    for (const id of toIds(indexes.pinned)) {
      if (id && !(summaries[id] && summaries[id].annotations && summaries[id].annotations.archived)) pinnedIds.add(id);
    }
    for (const [id, s] of Object.entries(summaries)) {
      if (id && s && s.annotations && s.annotations.pinned && !s.annotations.archived) pinnedIds.add(id);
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
      sidebarHideScrollEl.removeEventListener('scroll', onSidebarHideScroll);
      sidebarHideScrollEl = null;
    }
    if (sidebarListLayoutMo) {
      try {
        sidebarListLayoutMo.disconnect();
      } catch {}
      sidebarListLayoutMo = null;
      sidebarListLayoutTarget = null;
    }
    const scrollBox = document.querySelector('[data-testid="conversation-list-sidebar"]');
    const { host: sbParent } = getSidebarListHost(scrollBox);
    if (sbParent) {
      sbParent.removeAttribute('data-ag-sb-unified');
      sbParent.style.removeProperty('--ag-sb-pinned-height');
    }
    if (scrollBox && scrollBox !== sbParent) {
      scrollBox.removeAttribute('data-ag-sb-unified');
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
      child.removeAttribute('data-ag-sb-hide-proj');
      child.removeAttribute('data-ag-sb-shift-up');
    }
  }

  function setPinnedHostState(el, mode, px) {
    if (el.getAttribute('data-ag-sb-unified') !== mode) el.setAttribute('data-ag-sb-unified', mode);
    if (el.style.getPropertyValue('--ag-sb-pinned-height') !== px) el.style.setProperty('--ag-sb-pinned-height', px);
  }

  function onSidebarHideScroll() {
    if (sidebarHideScrollEl && sidebarHideScrollEl.scrollTop > 0) {
      try { sidebarHideScrollEl.scrollTop = 0; } catch {}
    }
    scheduleSidebarHideSync();
  }

  function syncSidebarHideNativeProjects() {
    const scrollBox = document.querySelector('[data-testid="conversation-list-sidebar"]');
    const capActive = Boolean(hooks.isSidebarProjectsCapActive?.());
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
      document.getElementById('root') ||
        Object.keys(list).some((k) => k.startsWith('__react')) ||
        Object.keys(scrollBox).some((k) => k.startsWith('__react'))
    );
    const expectedSecId = FEAT.hideSidebarProjects ? 'ag-claude-recent-section' : 'ag-claude-sidebar-projects';
    if (hasReactHost && !document.getElementById(expectedSecId)) {
      const bindings = findSidebarBindings();
      if (bindings) {
        if (FEAT.hideSidebarProjects) {
          syncRecentSection(
            bindings,
            bindings.store.getState(),
            getActiveCascadeId(),
            typeof document.hasFocus === 'function' ? document.hasFocus() : true
          );
        } else {
          hooks.syncSidebarProjects?.(
            bindings,
            bindings.store.getState(),
            getActiveCascadeId(),
            typeof document.hasFocus === 'function' ? document.hasFocus() : true
          );
        }
      }
      if (!document.getElementById(expectedSecId)) {
        syncPinnedSidebarRowTooltips(scrollBox);
        clearSidebarHideNativeProjects();
        return;
      }
    }

    const storeKept = countActiveStoreKeptItems(findSidebarBindings()?.store?.getState?.());
    const indexed = [];
    for (const child of list.children) {
      const rawIdx = child.getAttribute('data-index');
      if (rawIdx === null || rawIdx === '') continue;
      const idx = Number(rawIdx);
      if (Number.isFinite(idx)) indexed.push({ idx, el: child, isPinnedRow: false, rectH: 0 });
    }
    if (!indexed.length) {
      syncPinnedSidebarRowTooltips(scrollBox);
      if (storeKept.total > 0) {
        setPinnedHostState(sbParent, 'pinned', `${estimatePinnedBootstrapHeight(0, storeKept)}px`);
        schedulePinnedMeasureRetry();
      } else if (storeKept.hasStore && storeKept.total === 0 && sbParent.getAttribute('data-ag-sb-unified') === 'pinned') {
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
        (sh.querySelector('[data-testid="pinned-section-header"], [data-testid="coordinator-section-header"]') ||
          KEPT_HDR_RE.test(String(sh.getAttribute('data-title') || '').trim()) ||
          KEPT_HDR_RE.test(String(sh.textContent || '').trim()))
      );
    let hasPinnedHdr = false;
    let hasPinnedRowInDom = false;
    let projectsCutItem = null;
    let fallbackCutItem = null;
    for (let i = 0; i < indexed.length; i += 1) {
      const item = indexed[i];
      const sh = item.el.querySelector('[data-testid="section-header"]');
      if (sh) {
        if (isKeptSectionHeader(sh)) hasPinnedHdr = true;
        else if (!fallbackCutItem) fallbackCutItem = item;
      }
      if (!projectsCutItem && item.el.querySelector('[data-testid="sidebar-add-project-button"]')) {
        projectsCutItem = item;
      }
      const isPinnedRow = Boolean(item.el.querySelector('[data-testid="conversation-row-sidebar"][data-pinned="true"]'));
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
        preReadLastRectH = (lastEl.getBoundingClientRect && lastEl.getBoundingClientRect().height) || 0;
      } else if (list.dataset.agCutIdx !== undefined) {
        for (let i = 0; i < indexed.length; i += 1) {
          if (indexed[i].isPinnedRow) {
            const el = indexed[i].el;
            indexed[i].rectH = (el.getBoundingClientRect && el.getBoundingClientRect().height) || 0;
          }
        }
      }
    }

    /* DOM WRITE phase */
    syncPinnedSidebarRowTooltips(scrollBox);

    if (cutItem) {
      const isStickyFallback =
        !cutIsProjectsHeader &&
        String(cutItem.el?.style?.position || '').toLowerCase() === 'sticky';
      const measuredH = cutItem.idx === 0 ? 0 : Math.max(0, Math.round(parseVirtualTranslateY(cutItem.el)));
      let pinnedH = measuredH;
      let effectiveCutIdx = cutItem.idx;
      if (confirmedStoreEmpty && !hasDomKept) {
        pinnedH = 0;
        effectiveCutIdx = 0;
        clearPinnedMeasureRetry();
      } else if (measuredH > 0) {
        clearPinnedMeasureRetry();
      } else if (
        storeKept.total > 0 ||
        hasDomKept ||
        (cutItem.idx > 0 && !isStickyFallback && !storeKept.hasStore)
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
      if (sidebarHideScrollEl) sidebarHideScrollEl.removeEventListener('scroll', onSidebarHideScroll);
      sidebarHideScrollEl = scrollBox;
      scrollBox.addEventListener('scroll', onSidebarHideScroll, { passive: true });
    }
    if (typeof MutationObserver !== 'undefined' && sidebarListLayoutTarget !== list) {
      if (sidebarListLayoutMo) {
        try {
          sidebarListLayoutMo.disconnect();
        } catch {}
      }
      sidebarListLayoutTarget = list;
      sidebarListLayoutMo = new MutationObserver((muts) => {
        if (rtState.disposed || (!FEAT.hideSidebarProjects && !hooks.isSidebarProjectsCapActive?.())) return;
        let needTooltip = false;
        let needLayout = false;
        for (const m of muts) {
          if (m.attributeName === 'data-subtext') {
            needTooltip = true;
          } else if ((m.attributeName === 'style' || m.attributeName === 'data-index') && m.target && m.target.parentElement === list) {
            needLayout = true;
          }
          if (needTooltip && needLayout) break;
        }
        if (needTooltip && !tooltipMoScheduled) {
          tooltipMoScheduled = true;
          enqueueMoMicrotask(() => {
            tooltipMoScheduled = false;
            if (rtState.disposed || (!FEAT.hideSidebarProjects && !hooks.isSidebarProjectsCapActive?.())) return;
            const curSb = document.querySelector('[data-testid="conversation-list-sidebar"]');
            if (curSb) syncPinnedSidebarRowTooltips(curSb);
          });
        }
        if (needLayout && !layoutMoScheduled) {
          if (typeof requestAnimationFrame === 'function') {
            scheduleSidebarHideSync();
          } else {
            layoutMoScheduled = true;
            enqueueMoMicrotask(() => {
              layoutMoScheduled = false;
              if (!rtState.disposed && isNativeProjectsHidden()) syncSidebarHideNativeProjects();
            });
          }
        }
      });
      sidebarListLayoutMo.observe(list, {
        subtree: true,
        attributes: true,
        attributeFilter: ['style', 'data-subtext', 'data-index']
      });
    }
    if (needsScrollTopReset) {
      try {
        scrollBox.scrollTop = 0;
      } catch {}
    }

    if (list.dataset.agCutIdx === undefined) {
      // Only pinned section exists in virtual list (no native Projects/Conversations headers rendered)
      const last = indexed[indexed.length - 1];
      const lastY = parseVirtualTranslateY(last.el);
      const lastRectH = preReadLastRectH;
      let estH = Math.max(0, Math.round(lastY + (lastRectH || 33) + 12));
      if ((estH === 0 || (lastY === 0 && lastRectH === 0)) && (hasPinnedHdr || storeKept.total > 0)) {
        estH = estimatePinnedBootstrapHeight(indexed.length, storeKept);
        schedulePinnedMeasureRetry();
      } else {
        clearPinnedMeasureRetry();
      }
      setPinnedHostState(sbParent, estH > 0 ? 'pinned' : 'empty', `${estH}px`);
      for (const { el } of indexed) {
        if (el.hasAttribute('data-ag-sb-hide-proj')) el.removeAttribute('data-ag-sb-hide-proj');
        if (el.hasAttribute('data-ag-sb-shift-up')) el.removeAttribute('data-ag-sb-shift-up');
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
      if (el.hasAttribute('data-ag-sb-shift-up')) el.removeAttribute('data-ag-sb-shift-up');
      if (idx >= cutIdx && !isPinnedRow) {
        if (el.getAttribute('data-ag-sb-hide-proj') !== '1') el.setAttribute('data-ag-sb-hide-proj', '1');
      } else {
        if (el.hasAttribute('data-ag-sb-hide-proj')) el.removeAttribute('data-ag-sb-hide-proj');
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
