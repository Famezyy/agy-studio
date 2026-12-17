/**
 * Pure-DOM View Entrypoints & Rail/Header Orchestration for AGY Studio Settings.
 */
import { actionButton, classSpan, UI_AGY_MS_ROW_DESC, UI_AGY_MS_ROW_TEXT, UI_AGY_MS_ROW_TITLE } from '../../core/dom.mjs';
import { h } from '../../../studio/shared/dom-kit.mjs';
import { createBackIcon, createCategoryIcon, createChevRightIcon, createCloseIcon } from './constants.mjs';
import {
  LEGACY_VIEW_ALIASES, SETTINGS_CATEGORIES, SETTINGS_VIEWS, buildBreadcrumbTrail, getViewMeta,
  getViewRequiredLoaders, resolveCanonicalView,
} from './nav-registry.mjs';
import { getRemoteL1Summary, renderL2Remote } from './remote-view.mjs';
import { settingsElement, renderCard, renderDrillRow, renderOptGroup, renderSegRow, renderSwitchRow } from './ui-primitives.mjs';
import { getAccentLabel, getAppearanceEntrySummary, getWallpaperLabel, renderL2Appearance, renderL3AppearanceWallpaper } from './views-appearance.mjs';
import { formatAutomationSummary, formatCompactionSummary, formatReviewSummary, formatReviewerLabel, renderL2Automation } from './views-autonomy.mjs';
import { formatChatSummary, renderL2Chat, renderStepStreamPreview } from './views-chat.mjs';
import { getCodexChannelSummary, getHostExecutorSummary, renderCodexStatusRow, renderL2Models, renderL3Codex, renderL3ModelsCatalog } from './views-models.mjs';
import { formatRulesSummary, formatWorkingGuidelinesSummary, renderL2Rules, renderL3GitWorkflow } from './views-rules.mjs';
import { formatSystemSummary, renderL2System } from './views-system.mjs';

export {
  LEGACY_VIEW_ALIASES, SETTINGS_CATEGORIES, SETTINGS_VIEWS, buildBreadcrumbTrail, formatAutomationSummary,
  formatCompactionSummary, formatReviewSummary, formatReviewerLabel, formatRulesSummary, formatSystemSummary,
  formatWorkingGuidelinesSummary, getAccentLabel, getAppearanceEntrySummary, getCodexChannelSummary,
  getHostExecutorSummary, getRemoteL1Summary, getViewMeta, getViewRequiredLoaders, getWallpaperLabel,
  renderCodexStatusRow, renderDrillRow, renderL2Appearance, renderL2Automation, renderL2Chat, renderL2Models,
  renderL2Remote, renderL2Rules, renderL2System, renderL3AppearanceWallpaper, renderL3Codex, renderL3GitWorkflow,
  renderL3ModelsCatalog, renderOptGroup, renderSegRow, renderStepStreamPreview, renderSwitchRow, resolveCanonicalView,
};

function getCategorySummary(id, p, base, catalog, { studioPrefs, state, L }) {
  if (id === 'chat') return formatChatSummary(p, { studioPrefs, L });
  if (id === 'models') {
    const execVal = studioPrefs?.getHostPref?.('orchestratorExecutorModel');
    return `${getHostExecutorSummary(catalog, execVal, L)} · ${getCodexChannelSummary(state, L)}`;
  }
  if (id === 'automation') return formatAutomationSummary(p, L);
  if (id === 'rules') return formatRulesSummary(p, L);
  if (id === 'appearance') return `${base?.modules?.i18n ? '中文' : 'EN'} · ${base?.cjkFontScale || '95'}% · ${getAppearanceEntrySummary(p, L)}`;
  if (id === 'remote') return getRemoteL1Summary(state, L);
  if (id === 'system') return formatSystemSummary(state, L);
  return '';
}

export function renderSettingsRail({ activeCategoryId = 'chat', L, doc } = {}) {
  const items = SETTINGS_CATEGORIES.map((cat) => {
    const active = cat.id === activeCategoryId;
    return actionButton(
      h,
      {
        className: `agy-ms-rail-btn${active ? ' is-active' : ''}`,
        'data-ms-rail-cat': cat.id,
        'aria-current': active ? 'page' : null,
        doc,
      },
      classSpan(h, 'agy-ms-rail-ico', doc, createCategoryIcon(cat.id, doc)),
      classSpan(h, 'agy-ms-rail-lbl', doc, L(cat.titleZh, cat.titleEn))
    );
  });
  return h('nav', { className: 'agy-ms-rail', 'aria-label': L('设置分类', 'Settings categories'), doc }, items);
}

export function renderL1(p, base, catalog, { studioPrefs, state, L, doc } = {}) {
  const span = settingsElement(doc, 'span', true);
  const catButtons = SETTINGS_CATEGORIES.map((cat) => {
    const sum = getCategorySummary(cat.id, p, base, catalog, { studioPrefs, state, L });
    return actionButton(
      h,
      { className: 'agy-ms-cat', 'data-ms-nav': cat.id, doc },
      span(
        'agy-ms-cat-main',
        span('agy-ms-cat-ico', createCategoryIcon(cat.id, doc)),
        span(
          UI_AGY_MS_ROW_TEXT,
          span({ className: UI_AGY_MS_ROW_TITLE, style: { display: 'block' } }, L(cat.titleZh, cat.titleEn)),
          span({ className: UI_AGY_MS_ROW_DESC, style: { display: 'block' } }, L(cat.descZh, cat.descEn))
        )
      ),
      span('agy-ms-drill-end', span('agy-ms-summary', sum), createChevRightIcon(doc))
    );
  });
  return renderCard(catButtons, '', doc);
}

export function renderSettingsHeader(meta, { canBack, mode, toastText, toastTone, toastVisible, L, doc }) {
  const div = settingsElement(doc, 'div');
  return div(
    'agy-ms-header',
    div(
      'agy-ms-header-left',
      canBack ? actionButton(h, { className: 'agy-ms-back', 'data-ms-action': 'back', doc }, createBackIcon(doc), h('span', { doc }, L('返回', 'Back'))) : null,
      div({ style: { minWidth: '0' } }, canBack && meta.parent ? div('agy-ms-crumb', meta.parent) : null, h('h2', { className: 'agy-ms-title', doc }, meta.title))
    ),
    div(
      'agy-ms-header-right',
      h('span', { doc, className: 'agy-ms-toast', role: 'status', 'aria-live': 'polite', 'data-tone': toastTone, 'data-visible': toastVisible ? '1' : '0' }, toastText),
      mode === 'drawer' ? actionButton(h, { doc, className: 'agy-ms-close', 'data-ms-action': 'close-drawer', 'aria-label': L('关闭设置', 'Close settings') }, createCloseIcon(doc)) : null
    )
  );
}

export function renderSettingsViewBody(viewName, { p, base, catalog, state, viewCtx: ctx }) {
  const canonical = viewName === 'workspace-ai-suggestions' ? 'l1' : resolveCanonicalView(viewName, '');
  const renderers = {
    l1: () => renderL1(p, base, catalog, ctx),
    chat: () => renderL2Chat(p, base, ctx),
    models: () => renderL2Models(p, catalog, ctx),
    'models-catalog': () => renderL3ModelsCatalog(p, catalog, ctx),
    'models-codex': () => renderL3Codex(p, ctx),
    automation: () => renderL2Automation(p, ctx),
    rules: () => renderL2Rules(p, ctx),
    'rules-git-repos': () => renderL3GitWorkflow(state, ctx),
    appearance: () => renderL2Appearance(p, base, ctx),
    'appearance-wallpaper': () => renderL3AppearanceWallpaper(p, ctx),
    remote: () => renderL2Remote(state, ctx),
    system: () => renderL2System(p, ctx),
  };
  return canonical && renderers[canonical] ? renderers[canonical]() : null;
}
