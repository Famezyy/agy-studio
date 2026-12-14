/**
 * Per-frame read-only DOM/state snapshot captured once during MagaKernel Phase 1 (Read).
 */
import { elementById, hasAttr, nearest, pageElement, pageElements, readAttr, ATTR_ARIA_HIDDEN, ATTR_SPLIT_TRANSITION, SEL_AGY_COMPOSER_FOOTER, SEL_AUX_PANE_SPLIT, SEL_CONVERSATION_VIEW_AGENT_INPUT_BOX, SEL_OVERVIEW_PANEL, SEL_SETTINGS_SIDEBAR, SEL_SIDE_QUESTION_TAB_CONTENT_VOICE_DOCK_COMPOSER } from './dom.mjs';
import {
  getActiveRouteCid, hasValidMetricsForCurrentChat, isComposerRunning, isConversationBusy, isHandoffBusy, isZhUi, asText,
  hasDocument, hasWindow,
} from './env.mjs';

const EXCLUDED_FOOTER = SEL_SIDE_QUESTION_TAB_CONTENT_VOICE_DOCK_COMPOSER;

function lazy(fn) {
  let done = false;
  let val;
  return () => (done ? val : ((done = true), (val = fn())));
}

export function captureFrameSnapshot(topics = new Set(['all'])) {
  const now = Date.now();
  const hasDoc = hasDocument();
  const hidden = hasDoc ? Boolean(document.hidden) : false;
  const pathname = typeof location !== 'undefined' ? asText(location.pathname) : '';
  const search = typeof location !== 'undefined' ? asText(location.search) : '';
  const cid = getActiveRouteCid();
  const isZh = isZhUi();
  const langTag = isZh ? 'zh' : 'en';
  const metrics = hasWindow() ? window.__ag_last_metrics || null : null;
  const validMetrics = hasValidMetricsForCurrentChat(cid);

  const getMainBox = lazy(() =>
    hasDoc
      ? elementById('antigravity.agentSidePanelInputBox') ||
        pageElement(SEL_CONVERSATION_VIEW_AGENT_INPUT_BOX) ||
        null
      : null
  );
  const getFooters = lazy(() =>
    hasDoc ? Array.from(pageElements(SEL_AGY_COMPOSER_FOOTER) || []).filter((f) => !nearest(f, EXCLUDED_FOOTER)) : []
  );
  const getIsRunning = lazy(() => isComposerRunning());
  const getIsBusy = lazy(() => isConversationBusy(cid, { isRunning: getIsRunning() }));
  const getIsHandoffBusy = lazy(() => isHandoffBusy(cid, { isRunning: getIsRunning() }));
  const getOvPanel = lazy(() => (hasDoc ? pageElement(SEL_OVERVIEW_PANEL) : null));
  const getOverviewOpen = lazy(() => {
    const p = getOvPanel();
    return Boolean(p && !p.hidden && readAttr(p, ATTR_ARIA_HIDDEN) !== 'true');
  });
  const getAuxSplit = lazy(() => (hasDoc ? pageElement(SEL_AUX_PANE_SPLIT) : null));
  const getSplitAnimating = lazy(() => {
    const s = getAuxSplit();
    return Boolean(s && hasAttr(s, ATTR_SPLIT_TRANSITION));
  });
  const getSettingsSidebar = lazy(() => (hasDoc ? pageElement(SEL_SETTINGS_SIDEBAR) : null));

  return {
    now,
    hidden,
    pathname,
    search,
    cid,
    isZh,
    langTag,
    get mainBox() { return getMainBox(); },
    get footers() { return getFooters(); },
    get isRunning() { return getIsRunning(); },
    get isBusy() { return getIsBusy(); },
    get isHandoffBusy() { return getIsHandoffBusy(); },
    get ovPanel() { return getOvPanel(); },
    get overviewOpen() { return getOverviewOpen(); },
    get auxSplit() { return getAuxSplit(); },
    get splitAnimating() { return getSplitAnimating(); },
    get settingsSidebar() { return getSettingsSidebar(); },
    metrics,
    validMetrics,
    topics,
  };
}
