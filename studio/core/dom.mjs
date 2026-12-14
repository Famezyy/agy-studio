/**
 * Shared DOM primitives & zero-churn O(1) mutation helpers for MAGA.
 * All Studio-managed nodes carry `data-maga-own="1"` so the root MutationObserver
 * ignores self-writes without expensive multi-selector `.closest()` traversals.
 */



// Reused host selectors, event names and attributes across desktop surfaces.
export const ATTR_ACTIVE = 'data-active';
export const ATTR_AG_CJK_SCALE = 'data-ag-cjk-scale';
export const ATTR_AG_HAS_DETAIL = 'data-ag-has-detail';
export const ATTR_AG_I18N_IGNORE = 'data-ag-i18n-ignore';
export const ATTR_AG_INLINE_STREAM = 'data-ag-inline-stream';
export const ATTR_AG_PD_PROJ_ID = 'data-ag-pd-proj-id';
export const ATTR_AG_PINNED = 'data-ag-pinned';
export const ATTR_AG_PROJ_ID = 'data-ag-proj-id';
export const ATTR_AG_ROW_MODE = 'data-ag-row-mode';
export const ATTR_AG_UX_LANG = 'data-ag-ux-lang';
export const ATTR_AG_UX_TT = 'data-ag-ux-tt';
export const ATTR_AGY_CTX_TIER = 'data-agy-ctx-tier';
export const ATTR_AGY_DOCK_TIER = 'data-agy-dock-tier';
export const ATTR_AGY_HAS_RATIO = 'data-agy-has-ratio';
export const ATTR_AGY_HAS_ROW2 = 'data-agy-has-row2';
export const ATTR_AGY_HAS_SPEED_NUM = 'data-agy-has-speed-num';
export const ATTR_AGY_MAGA_SETTINGS_OPEN = 'data-agy-maga-settings-open';
export const ATTR_AGY_MODEL_WRAP = 'data-agy-model-wrap';
export const ATTR_AGY_MOTION = 'data-agy-motion';
export const ATTR_AGY_PERF = 'data-agy-perf';
export const ATTR_AGY_PICKER_HOST = 'data-agy-picker-host';
export const ATTR_AGY_PLATFORM = 'data-agy-platform';
export const ATTR_AGY_SPEED_TIER = 'data-agy-speed-tier';
export const ATTR_AGY_SUB_ACTIVE = 'data-agy-sub-active';
export const ATTR_AGY_SUB_PILL = 'data-agy-sub-pill';
export const ATTR_AGY_SUB_STATE = 'data-agy-sub-state';
export const ATTR_AGY_WORKING_PLACEHOLDER = 'data-agy-working-placeholder';
export const ATTR_ARIA_CHECKED = 'aria-checked';
export const ATTR_ARIA_CURRENT = 'aria-current';
export const ATTR_ARIA_DISABLED = 'aria-disabled';
export const ATTR_ARIA_EXPANDED = 'aria-expanded';
export const ATTR_ARIA_HIDDEN = 'aria-hidden';
export const ATTR_ARIA_LABEL = 'aria-label';
export const ATTR_CASCADE_ID = 'data-cascade-id';
export const ATTR_COLLAPSED = 'data-collapsed';
export const ATTR_DECK_MODEL_BUBBLE = 'data-deck-model-bubble';
export const ATTR_DOCK_TIER = 'data-dock-tier';
export const ATTR_DRAG = 'data-drag';
export const ATTR_DRAGGING = 'data-dragging';
export const ATTR_INDEX = 'data-index';
export const ATTR_MAGA_EDITOR_WRAP = 'data-maga-editor-wrap';
export const ATTR_MAGA_FOOTER_SHELL = 'data-maga-footer-shell';
export const ATTR_MAGA_HAS_BROWSER_HOLE = 'data-maga-has-browser-hole';
export const ATTR_MAGA_HAS_TOOLS = 'data-maga-has-tools';
export const ATTR_MAGA_NATIVE_ELAPSED = 'data-maga-native-elapsed';
export const ATTR_MAGA_OWN = 'data-maga-own';
export const ATTR_MAGA_PIN_GLYPH = 'data-maga-pin-glyph';
export const ATTR_MAGA_Q_ICON = 'data-maga-q-icon';
export const ATTR_MENU_OPEN = 'data-menu-open';
export const ATTR_MODE = 'data-mode';
export const ATTR_MS_CODEX_EFFORT = 'data-ms-codex-effort';
export const ATTR_MS_CODEX_MODE = 'data-ms-codex-mode';
export const ATTR_MS_CODEX_MODEL = 'data-ms-codex-model';
export const ATTR_MS_HOST = 'data-ms-host';
export const ATTR_MS_REMOTE_PAIR_ROLE = 'data-ms-remote-pair-role';
export const ATTR_MS_REMOTE_PAIR_TTL = 'data-ms-remote-pair-ttl';
export const ATTR_MS_REMOTE_PROXY_LOC = 'data-ms-remote-proxy-loc';
export const ATTR_MS_REMOTE_TRANSPORT = 'data-ms-remote-transport';
export const ATTR_MS_WF_PROJ_MODE = 'data-ms-wf-proj-mode';
export const ATTR_MS_WF_PROJ_REMOTE_KILL = 'data-ms-wf-proj-remote-kill';
export const ATTR_NO_DRAG = 'data-no-drag';
export const ATTR_OPEN = 'data-open';
export const ATTR_ORIG_TITLE = 'data-orig-title';
export const ATTR_SIDEBAR_SECTION_DROP_ID = 'data-sidebar-section-drop-id';
export const ATTR_SIG = 'data-sig';
export const ATTR_SPLIT_TRANSITION = 'data-split-transition';
export const ATTR_STATE = 'data-state';
export const ATTR_SUBTEXT = 'data-subtext';
export const ATTR_TESTID = 'data-testid';
export const ATTR_TONE = 'data-tone';
export const ATTR_VISIBLE = 'data-visible';
export const EVENT_CODEX_STATUS_UPDATED = 'agy:codex-status-updated';
export const EVENT_GUIDELINES_UPDATED = 'agy:guidelines-updated';
export const EVENT_OPEN_VERIFY_LAND_MENU = 'agy:open-verify-land-menu';
export const EVENT_OVERVIEW_RENDERED = 'agy:overview-rendered';
export const EVENT_PROJECTS_RENDERED = 'agy:projects-rendered';
export const EVENT_PROJECTS_USAGE_UPDATED = 'agy:projects-usage-updated';
export const EVENT_ROUTE_CHANGE = 'agy:route-change';
export const EVENT_SIDEBAR_CAP_PREFS_CHANGED = 'agy:sidebar-cap-prefs-changed';
export const EVENT_VERIFY_LAND_STATUS = 'agy:verify-land-status';
export const SEL_AG_LIVE_METRICS_PILL = '#ag-live-metrics-pill';
export const SEL_AG_LIVE_METRICS_TEXT = '#ag-live-metrics-text';
export const SEL_AG_ORBIT_DOTS_AG_ELAPSED_TIMER = '.ag-orbit-dots, .ag-elapsed-timer';
export const SEL_AG_PD_COMPOSER_INPUT = '#ag-pd-composer-input';
export const SEL_AGENT_INPUT_BOX = '[data-testid="agent-input-box"]';
export const SEL_AGENT_RESPONSE = '[data-testid="agent-response"]';
export const SEL_AGENTS_MEMORY_MEMORY_MD = '.agents/memory/MEMORY.md';
export const SEL_AGY_COMPOSER_FOOTER = '.agy-composer-footer';
export const SEL_AGY_COMPOSER_FOOTER_BUTTON_INPUT_CANCEL_BUTTON = '.agy-composer-footer button[data-testid="input-cancel-button"]';
export const SEL_AUTOMATIONS_BUTTON = '[data-testid="automations-button"]';
export const SEL_AUTOSCROLL_VIEWPORT = '[data-testid="autoscroll-viewport"]';
export const SEL_AUX_PANE_SPLIT = '[data-testid="aux-pane-split"]';
export const SEL_AUX_PANE_SPLIT_SPLIT_TRANSITION = '[data-testid="aux-pane-split"][data-split-transition]';
export const SEL_BG_SIDEBAR = '.bg-sidebar';
export const SEL_BUTTON_DECK_MODEL_BUBBLE_HIDDEN = 'button[data-deck-model-bubble="hidden"]';
export const SEL_BUTTON_INPUT_CANCEL_BUTTON = 'button[data-testid="input-cancel-button"]';
export const SEL_BUTTON_MODEL_SELECTOR_TRIGGER = 'button[data-testid="model-selector-trigger"]';
export const SEL_BUTTON_OVERVIEW_PANEL_ROW_REVIEW = 'button[data-testid="overview-panel-row-review"]';
export const SEL_BUTTON_PROJECT_HEADER = 'button[data-testid="project-header"]';
export const SEL_BUTTON_STEP_PLAN_CHIP = 'button[data-testid="step-plan-chip"]';
export const SEL_BUTTON_TOGGLE_AUX_SIDEBAR = 'button[data-testid="toggle-aux-sidebar"]';
export const SEL_BUTTON_TOGGLE_OVERVIEW_PANEL = 'button[data-testid="toggle-overview-panel"]';
export const SEL_CONVERSATION_LIST_SIDEBAR = '[data-testid="conversation-list-sidebar"]';
export const SEL_CONVERSATION_ROW_SIDEBAR_SELECTED_TRUE = '[data-testid="conversation-row-sidebar"][data-selected="true"]';
export const SEL_CONVERSATION_VIEW = '[data-testid="conversation-view"]';
export const SEL_CONVERSATION_VIEW_AGENT_INPUT_BOX = '[data-testid="conversation-view"] [data-testid="agent-input-box"]';
export const SEL_CUSTOMIZATIONS_SEARCH = '[data-testid="customizations-search"]';
export const SEL_ID_ANTIGRAVITY_AGENT_SIDE_PANEL_INPUT_BOX = '[id="antigravity.agentSidePanelInputBox"]';
export const SEL_LEXICAL_EDITOR_TRUE = '[data-lexical-editor="true"]';
export const SEL_MAIN_CONTENT_BODY_SIDE_PANEL_BODY = '[data-main-content-body], [data-side-panel-body]';
export const SEL_OVERVIEW_PANEL = '[data-testid="overview-panel"]';
export const SEL_OVERVIEW_PANEL_HOST = '[data-testid="overview-panel-host"]';
export const SEL_PINNED_SECTION_HEADER_COORDINATOR_SECTION_HEADER = '[data-testid="pinned-section-header"], [data-testid="coordinator-section-header"]';
export const SEL_PROJECT_HEADER = '[data-testid="project-header"]';
export const SEL_SCOPE_BUTTON_FIRST_OF_TYPE = ':scope > button:first-of-type';
export const SEL_SECTION_HEADER = '[data-testid="section-header"]';
export const SEL_SETTINGS_SIDEBAR = '[data-testid="settings-sidebar"]';
export const SEL_SIDE_PANEL_COMPOSER_SUBAGENT_TAB_COMPOSER = '[data-side-panel-composer], [data-testid="subagent-tab-composer"]';
export const SEL_SIDE_QUESTION_TAB_CONTENT_VOICE_DOCK_COMPOSER = '[data-testid="side-question-tab-content"], [data-testid="voice-dock-composer"]';
export const SEL_SIDEBAR_ADD_PROJECT_BUTTON = '[data-testid="sidebar-add-project-button"]';
export const SEL_SIDEBAR_NAVIGATION_ITEMS = '[data-testid="sidebar-navigation-items"]';
export const SEL_SIDEBAR_SECTION_DROP_ID = '[data-sidebar-section-drop-id]';
export const SEL_STEP_ROWS_TRUE = '[data-step-rows="true"]';
export const SEL_SUBAGENT_TAB_COMPOSER = '[data-testid="subagent-tab-composer"]';
export const SEL_SUBAGENT_TAB_CONVERSATION = '[data-testid="subagent-tab-conversation"]';
export const SEL_SYSTEM_MESSAGE_ROW = '[data-testid="system-message-row"]';
export const SEL_THINKING_COLLAPSIBLE_TRIGGER_DIV = '[data-testid="thinking-collapsible-trigger"] + div';
export const SEL_TOOL_GROUP_COLLAPSIBLE_DIV = '[data-testid="tool-group-collapsible"] + div';
export const SEL_TOOL_GROUP_ELAPSED = '[data-testid="tool-group-elapsed"]';
export const SEL_USER_MESSAGE_CONTENT = '[data-testid="user-message-content"]';
export const UI_AG_CLAUDE_CTX_RING = 'ag-claude-ctx-ring';
export const UI_AG_CLAUDE_FOLDER_BADGE = 'ag-claude-folder-badge';
export const UI_AG_CLAUDE_OV_SECTIONS = 'ag-claude-ov-sections';
export const UI_AG_CLAUDE_PROJECTS_NAV_BTN = 'ag-claude-projects-nav-btn';
export const UI_AG_CLAUDE_PROJECTS_VIEW = 'ag-claude-projects-view';
export const UI_AG_CLAUDE_QUOTA_POPOVER = 'ag-claude-quota-popover';
export const UI_AG_CLAUDE_RECENT_SECTION = 'ag-claude-recent-section';
export const UI_AG_CLAUDE_SIDEBAR_PROJECTS = 'ag-claude-sidebar-projects';
export const UI_AG_CLAUDE_UNREAD_DOT = 'ag-claude-unread-dot';
export const UI_AG_COLLAPSE_GHOST = 'ag-collapse-ghost';
export const UI_AG_CPB_MENU_SEP = 'ag-cpb-menu-sep';
export const UI_AG_LIVE_METRICS_PILL = 'ag-live-metrics-pill';
export const UI_AG_LIVE_METRICS_TOOLTIP = 'ag-live-metrics-tooltip';
export const UI_AG_OV_CARD = 'ag-ov-card';
export const UI_AG_OV_CARD_BODY = 'ag-ov-card-body';
export const UI_AG_OV_CARD_HDR = 'ag-ov-card-hdr';
export const UI_AG_OV_HDR_TOGGLE = 'ag-ov-hdr-toggle';
export const UI_AG_OV_MUTED_AG_OV_TABULAR = 'ag-ov-muted ag-ov-tabular';
export const UI_AG_OV_SPINNING = 'ag-ov-spinning';
export const UI_AG_PD_COMPOSER_INPUT = 'ag-pd-composer-input';
export const UI_AG_PD_MEDIA_STRIP = 'ag-pd-media-strip';
export const UI_AG_PD_MENTION_PILLS = 'ag-pd-mention-pills';
export const UI_AG_PD_MENTION_POPOVER = 'ag-pd-mention-popover';
export const UI_AG_PD_MODEL_BTN = 'ag-pd-model-btn';
export const UI_AG_PM_DIALOG_AG_PM_SCHED_DIALOG = 'ag-pm-dialog ag-pm-sched-dialog';
export const UI_AG_PM_ERROR = 'ag-pm-error';
export const UI_AG_PM_FOOTER_ACTIONS = 'ag-pm-footer-actions';
export const UI_AG_PM_FOOTER_AG_SCHED_FOOTER = 'ag-pm-footer ag-sched-footer';
export const UI_AG_PM_HDR_AG_SCHED_HDR = 'ag-pm-hdr ag-sched-hdr';
export const UI_AG_PM_ICON = 'ag-pm-icon';
export const UI_AG_PM_PRIMARY_BTN = 'ag-pm-primary-btn';
export const UI_AG_PM_SECONDARY_BTN = 'ag-pm-secondary-btn';
export const UI_AG_PM_TEXTAREA = 'ag-pm-textarea';
export const UI_AG_PM_TITLE = 'ag-pm-title';
export const UI_AG_PM_TITLE_WRAP = 'ag-pm-title-wrap';
export const UI_AG_PROJECT_ACTION_MENU = 'ag-project-action-menu';
export const UI_AG_RECENT_ROW_MENU = 'ag-recent-row-menu';
export const UI_AG_SBP_SORT_MENU = 'ag-sbp-sort-menu';
export const UI_AG_SCHED_FIELD = 'ag-sched-field';
export const UI_AG_SCHED_FOOTER_RIGHT = 'ag-sched-footer-right';
export const UI_AG_SCHED_INPUT = 'ag-sched-input';
export const UI_AG_SCHED_LABEL = 'ag-sched-label';
export const UI_AG_SCHED_REQ = 'ag-sched-req';
export const UI_AG_SEP = 'ag-sep';
export const UI_AGY_AUTONOMY_PILL = 'agy-autonomy-pill';
export const UI_AGY_CAPSULE_PICKER_HOST = 'agy-capsule-picker-host';
export const UI_AGY_CODEX_LIVE_PILL = 'agy-codex-live-pill';
export const UI_AGY_MAIN_SUBAGENT_PILL = 'agy-main-subagent-pill';
export const UI_AGY_MS_INPUT = 'agy-ms-input';
export const UI_AGY_MS_INPUT_ROW = 'agy-ms-input-row';
export const UI_AGY_MS_LINK_BTN = 'agy-ms-link-btn';
export const UI_AGY_MS_ROW_DESC = 'agy-ms-row-desc';
export const UI_AGY_MS_ROW_TEXT = 'agy-ms-row-text';
export const UI_AGY_MS_ROW_TITLE = 'agy-ms-row-title';
export const UI_AGY_MS_STATUS_LINE = 'agy-ms-status-line';
export const UI_AGY_RULE_PROPOSAL_BAR = 'agy-rule-proposal-bar';
export const UI_AGY_STEP_PLAN_BAR = 'agy-step-plan-bar';
export const UI_AGY_WT_MENU = 'agy-wt-menu';
export const OWN_ATTR = ATTR_MAGA_OWN;

export const OWN_ROW1_PILL_IDS = new Set([UI_AGY_AUTONOMY_PILL]);

export const OWN_FOOTER_PILL_IDS = new Set([
  UI_AG_CLAUDE_CTX_RING, UI_AG_LIVE_METRICS_PILL, UI_AGY_MAIN_SUBAGENT_PILL, UI_AGY_CODEX_LIVE_PILL, ...OWN_ROW1_PILL_IDS,
]);

export const OWN_HOST_IDS = new Set([
  UI_AGY_CAPSULE_PICKER_HOST,
  UI_AGY_AUTONOMY_PILL,
  UI_AGY_MAIN_SUBAGENT_PILL,
  'agy-subagent-menu',
  UI_AGY_CODEX_LIVE_PILL,
  // Legacy Row-1 pill IDs retained temporarily in OWN_HOST_IDS for hot-reload cleanup window safety
  'agy-resume-pill',
  'agy-opus-gate-pill',
  'agy-opus-gate-menu',
  'agy-auto-compact-pill',
  'agy-anchors-pill',
  'agy-anchors-menu',
  UI_AGY_RULE_PROPOSAL_BAR,
  UI_AGY_STEP_PLAN_BAR,
  'agy-ov-usage-card',
  'agy-pd-usage-slot',
  'agy-pd-usage-card',
  'agy-pd-hero-usage',
  'agy-conv-project-bar',
  'agy-conv-project-menu',
  UI_AGY_WT_MENU,
  'agy-usage-tooltip',
  'agy-maga-settings-trigger',
  'agy-maga-settings-drawer',
  'agy-maga-settings-root',
  'agy-appearance-bg',
  'agy-appearance-bg-img',
  'agy-appearance-bg-scrim',
  UI_AG_CLAUDE_PROJECTS_NAV_BTN,
  UI_AG_CLAUDE_PROJECTS_VIEW,
  'ag-claude-project-modal',
  UI_AG_CLAUDE_OV_SECTIONS,
  UI_AG_CLAUDE_RECENT_SECTION,
  UI_AG_CLAUDE_SIDEBAR_PROJECTS,
  UI_AG_SBP_SORT_MENU,
  UI_AG_RECENT_ROW_MENU,
  UI_AG_PROJECT_ACTION_MENU,
  UI_AG_CLAUDE_CTX_RING,
  UI_AG_CLAUDE_QUOTA_POPOVER,
  UI_AG_LIVE_METRICS_PILL,
  UI_AG_LIVE_METRICS_TOOLTIP,
  'ag-claude-ux-settings-nav',
  'ag-claude-ux-settings-panel',
]);

const OWN_HELPER_CLASSES = ['ag-elapsed-timer', 'ag-orbit-dots', UI_AG_COLLAPSE_GHOST, 'ag-claude-folder-badges'];

export function markOwn(el) {
  if (el && el.nodeType === 1 && readAttr(el, OWN_ATTR) !== '1') { writeAttr(el, OWN_ATTR, '1'); }
  return el;
}

export function isOwnNode(node, extraFallbackSel = '') {
  let cur = node && (node.nodeType === 1 ? node : node.parentElement);
  const body = typeof document !== 'undefined' ? document.body : null;
  const docEl = typeof document !== 'undefined' ? document.documentElement : null;
  while (cur && cur.nodeType === 1) {
    if (hasAttr(cur, OWN_ATTR)) return true;
    if (hasAttr(cur, ATTR_AGY_PICKER_HOST) || hasAttr(cur, ATTR_AGY_SUB_PILL)) return true;
    if (cur.id && OWN_HOST_IDS.has(cur.id)) return true;
    const cn = cur.className;
    if (typeof cn === 'string' && cn.includes('ag-')) {
      const cls = cur.classList;
      if (cls) {
        for (let i = 0; i < OWN_HELPER_CLASSES.length; i++) {
          if (cls.contains(OWN_HELPER_CLASSES[i])) return true;
        }
      }
    }
    if (extraFallbackSel && cur.matches?.(extraFallbackSel)) return true;
    if (cur === body || cur === docEl) break;
    cur = cur.parentElement;
  }
  return false;
}

export { setLeafText } from '../shared/dom-kit.mjs';

export function setAttr(el, name, val) {
  if (!el) return false;
  if (val == null) { if (hasAttr(el, name)) { dropAttr(el, name); return true; } return false; }
  const str = String(val);
  if (readAttr(el, name) !== str) { writeAttr(el, name, str); return true; }
  return false;
}

export function setStyle(el, prop, val) {
  if (!el || !el.style) return false;
  const str = val == null ? '' : String(val);
  if (prop.startsWith('--') || prop.includes('-')) {
    if (el.style.getPropertyValue?.(prop) === str) return false;
    if (!str) el.style.removeProperty?.(prop); else el.style.setProperty?.(prop, str);
    return true;
  }
  if (el.style[prop] === str) return false;
  el.style[prop] = str;
  return true;
}

export function isVisibleFast(el) {
  if (!el || !el.isConnected) return false;
  if (el.hidden || el.style?.display === 'none' || el.style?.visibility === 'hidden') return false;
  if (typeof el.checkVisibility === 'function') {
    return el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  }
  return el.offsetParent !== null;
}

const ROW_FLEX_CLEANUP_KEY = '__agyRowFlexResizeCleanup';
let rowFlexCache = new WeakMap();
let rowFlexResizeBound = false;
let rowFlexResizeHandler = null;

/**
 * Removes the shared `window` resize listener backing `isRowFlexParent` and clears
 * its memoization cache. Safe to call repeatedly or across hot-reinjections.
 */
export function disposeRowFlexCache() {
  rowFlexCache = new WeakMap();
  if (typeof window !== 'undefined') {
    if (rowFlexResizeHandler && typeof window.removeEventListener === 'function') {
      unbindEvent(window, 'resize', rowFlexResizeHandler);
    }
    if (window[ROW_FLEX_CLEANUP_KEY] === disposeRowFlexCache) { delete window[ROW_FLEX_CLEANUP_KEY]; }
  }
  rowFlexResizeHandler = null;
  rowFlexResizeBound = false;
}

/**
 * Checks whether `el` is a row-oriented flex container, memoizing `getComputedStyle`
 * results per element and clearing on `window` resize to prevent Phase-2 forced reflows.
 */
export function isRowFlexParent(el) {
  if (!el || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return false;
  if (!rowFlexResizeBound && typeof window.addEventListener === 'function') {
    if (typeof window[ROW_FLEX_CLEANUP_KEY] === 'function') { try { window[ROW_FLEX_CLEANUP_KEY](); } catch {} }
    rowFlexResizeBound = true;
    rowFlexResizeHandler = () => { rowFlexCache = new WeakMap(); };
    bindEvent(window, 'resize', rowFlexResizeHandler, { passive: true });
    window[ROW_FLEX_CLEANUP_KEY] = disposeRowFlexCache;
  }
  if (rowFlexCache.has(el)) return rowFlexCache.get(el);
  let res = false;
  try {
    const cs = window.getComputedStyle(el);
    const disp = String(cs.display || '').toLowerCase();
    if (disp === 'flex' || disp === 'inline-flex') {
      res = String(cs.flexDirection || '').toLowerCase().startsWith('row');
    }
  } catch { res = false; }
  rowFlexCache.set(el, res);
  return res;
}

// Resolve the current document on each call so reinjection and detached
// documents never share nodes. Explicit roots also support shadow trees.
export const elementById = id => document.getElementById(id);
export const findOne = (root, selector) => root?.querySelector?.(selector);
export const findAll = (root, selector) => root?.querySelectorAll?.(selector);
export const pageElement = selector => document.querySelector(selector);
export const pageElements = selector => document.querySelectorAll(selector);
export const newElement = tag => document.createElement(tag);
export const nearest = (node, selector) => node?.closest?.(selector);
export const readAttr = (node, name) => node?.getAttribute?.(name);
export const hasAttr = (node, name) => node?.hasAttribute?.(name);
export const dropAttr = (node, name) => node?.removeAttribute?.(name);
// Unlike setAttr (a diff against the previous frame), these are direct
// writes for new nodes. A null value has the native attribute semantics.
export const writeAttr = (node, name, value) => node?.setAttribute?.(name, value);
export const appendNode = (parent, node) => parent.appendChild(node);
export const rectOf = node => node?.getBoundingClientRect?.();
export const bindEvent = (target, ...args) => target?.addEventListener?.(...args);
export const unbindEvent = (target, ...args) => target?.removeEventListener?.(...args);
export function stopEvent(event) { event.preventDefault(); event.stopPropagation(); }
export const reactFiberKey = element => Object.keys(element).find(key => key.startsWith('__reactFiber$'));

// The factory can be a document-bound dom-kit builder, including shadow or preview documents.
export const classDiv = (build, className, doc, ...children) => build('div', doc ? { className, doc } : { className }, ...children);
export const classSpan = (build, className, doc, ...children) => build('span', doc ? { className, doc } : { className }, ...children);
export const actionButton = (build, attrs, ...children) => build('button', { type: 'button', ...attrs }, ...children);
