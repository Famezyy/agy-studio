/**
 * Per-frame read-only DOM/state snapshot captured once during MagaKernel Phase 1 (Read).
 */
import { getActiveRouteCid, hasValidMetricsForCurrentChat, isComposerRunning, isConversationBusy, isHandoffBusy, isZhUi } from './env.mjs';

const EXCLUDED_FOOTER = '[data-testid="side-question-tab-content"], [data-testid="voice-dock-composer"]';

function lazy(fn) {
  let done = false;
  let val;
  return () => (done ? val : ((done = true), (val = fn())));
}

export function captureFrameSnapshot(topics = new Set(['all'])) {
  const now = Date.now();
  const hasDoc = typeof document !== 'undefined';
  const hidden = hasDoc ? Boolean(document.hidden) : false;
  const pathname = typeof location !== 'undefined' ? String(location.pathname || '') : '';
  const search = typeof location !== 'undefined' ? String(location.search || '') : '';
  const cid = getActiveRouteCid();
  const isZh = isZhUi();
  const langTag = isZh ? 'zh' : 'en';
  const metrics = typeof window !== 'undefined' ? window.__ag_last_metrics || null : null;
  const validMetrics = hasValidMetricsForCurrentChat(cid);

  const getMainBox = lazy(() =>
    hasDoc
      ? document.getElementById('antigravity.agentSidePanelInputBox') ||
        document.querySelector('[data-testid="conversation-view"] [data-testid="agent-input-box"]') ||
        null
      : null
  );
  const getFooters = lazy(() =>
    hasDoc
      ? Array.from(document.querySelectorAll('.agy-composer-footer') || []).filter((f) => !f.closest?.(EXCLUDED_FOOTER))
      : []
  );
  const getIsRunning = lazy(() => isComposerRunning());
  const getIsBusy = lazy(() => isConversationBusy(cid, { isRunning: getIsRunning() }));
  const getIsHandoffBusy = lazy(() => isHandoffBusy(cid, { isRunning: getIsRunning() }));
  const getOvPanel = lazy(() => (hasDoc ? document.querySelector('[data-testid="overview-panel"]') : null));
  const getOverviewOpen = lazy(() => {
    const p = getOvPanel();
    return Boolean(p && !p.hidden && p.getAttribute?.('aria-hidden') !== 'true');
  });
  const getAuxSplit = lazy(() => (hasDoc ? document.querySelector('[data-testid="aux-pane-split"]') : null));
  const getSplitAnimating = lazy(() => {
    const s = getAuxSplit();
    return Boolean(s && s.hasAttribute?.('data-split-transition'));
  });
  const getSettingsSidebar = lazy(() => (hasDoc ? document.querySelector('[data-testid="settings-sidebar"]') : null));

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
