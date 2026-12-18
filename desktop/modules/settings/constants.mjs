/**
 * Static UI Constants, Pure-DOM SVG Icons & Preview Sample Definitions for AGY Studio Settings.
 */
import { findAll, findOne, rectOf, SEL_AUX_PANE_SPLIT, SEL_BG_SIDEBAR, SEL_OVERVIEW_PANEL_HOST } from '../../core/dom.mjs';
import { asText, hasDocument, hasWindow, isString, isRecord } from '../../core/env.mjs';
import { svgEl } from '../../../studio/shared/dom-kit.mjs';

export const SIDEBAR_ENTRY_ID = 'agy-studio-sidebar-entry';
export const DRAWER_ID = 'agy-maga-settings-drawer';
export const DRAWER_DOCK_RESERVE_PX = 460;
export const MIN_DOCKED_MAIN_WIDTH_PX = 460;
export const ROOT_ID = 'agy-maga-settings-root';
export const NAV_WRAP_ID = 'ag-claude-ux-settings-nav';
export const PANEL_ID = 'ag-claude-ux-settings-panel';

export const STUDIO_BRAND_NAME = 'AGY Studio';

const pathShape = (d) => ['path', { d }];
const circleShape = (cx, cy, r, filled) => [
  'circle',
  filled ? { cx, cy, r, fill: 'currentColor', stroke: 'none' } : { cx, cy, r },
];
const VIEWBOX_16 = '0 0 16 16';

function buildStrokeSvg(attrs, shapes, doc) {
  const base = { doc, fill: 'none', stroke: 'currentColor', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' };
  return svgEl('svg', { ...base, ...attrs }, shapes.map(([tag, shapeAttrs]) => svgEl(tag, { doc, ...shapeAttrs })));
}

const strokeIcon16 = (size, strokeWidth, d, doc, className) => buildStrokeSvg(
  { ...(className ? { className } : {}), width: size, height: size, viewBox: VIEWBOX_16, 'stroke-width': strokeWidth }, [pathShape(d)], doc,
);

export function createStudioSidebarIcon(doc) {
  return buildStrokeSvg({ width: '16', height: '16', viewBox: VIEWBOX_16, 'stroke-width': '1.35' }, [
    circleShape('8', '8', '1.9', true), pathShape('M3.24 5.25A5.5 5.5 0 0 1 11.68 3.91'),
    circleShape('11.7', '3.9', '1.15', true), pathShape('M12.76 10.75A5.5 5.5 0 0 1 4.32 12.09'),
    circleShape('4.3', '12.1', '1.15', true),
  ], doc);
}

export const createCloseIcon = (doc) => strokeIcon16('14', '1.6', 'M4 4l8 8M12 4l-8 8', doc);
export const createBackIcon = (doc) => strokeIcon16('12', '1.7', 'M10 3.5L5.5 8 10 12.5', doc);
export const createChevRightIcon = (doc) => strokeIcon16('13', '1.6', 'M6 3.5L10.5 8 6 12.5', doc, 'agy-ms-chev');
export const createCheckSmIcon = (doc) => strokeIcon16('13', '1.8', 'M3.5 8.5l3 3 6-6.5', doc);

export function createDownSmIcon(doc) {
  const attrs = { doc, width: '12', height: '12', viewBox: '0 -960 960 960', fill: 'currentColor', 'aria-hidden': 'true', style: { opacity: '0.75' } };
  return svgEl('svg', attrs, svgEl('path', { doc, d: 'M480-357.85L253.85-584L296-626.15l184,184l184-184L706.15-584L480-357.85Z' }));
}

const CAT_ICON_SHAPES = {
  chat: [
    pathShape('M3.5 2.5h9A1.5 1.5 0 0 1 14 4v5.5a1.5 1.5 0 0 1-1.5 1.5H6.6L4 13.2V11h-.5A1.5 1.5 0 0 1 2 9.5V4a1.5 1.5 0 0 1 1.5-1.5z'),
    pathShape('M5 5.8h6M5 8.2h4'),
  ],
  models: [pathShape('M8 2l5 2.8v6.4L8 14l-5-2.8V4.8L8 2z'), pathShape('M8 14V7.6M13 4.8L8 7.6 3 4.8')],
  automation: [
    circleShape('4', '4.2', '1.6'),
    circleShape('12', '4.2', '1.6'),
    circleShape('8', '12', '1.6'),
    pathShape('M5.6 4.2h4.8M4.8 5.6L7.2 10.6M11.2 5.6L8.8 10.6'),
  ],
  rules: [
    pathShape('M8 2L3 4.2v3.6c0 3.1 2.1 5.3 5 6.2 2.9-.9 5-3.1 5-6.2V4.2L8 2z'),
    pathShape('M5.8 8l1.6 1.6 3-3.2'),
  ],
  appearance: [circleShape('8', '8', '5.5'), pathShape('M8 2.5v11M8 8h5.5')],
  remote: [['rect', { x: '4.5', y: '1.8', width: '7', height: '12.4', rx: '1.6' }], pathShape('M7.2 11.8h1.6')],
  system: [
    pathShape('M3 4.5h10M3 8h10M3 11.5h10'),
    circleShape('5.5', '4.5', '1.3', true),
    circleShape('10.5', '8', '1.3', true),
    circleShape('6.5', '11.5', '1.3', true),
  ],
};

export function createCategoryIcon(id, doc) {
  const shapes = CAT_ICON_SHAPES[id];
  return shapes ? buildStrokeSvg({ width: '15', height: '15', viewBox: VIEWBOX_16, 'stroke-width': '1.45' }, shapes, doc) : null;
}

const ORCH_MINI_ICON_SPECS = {
  prism: ['1.35', [
    pathShape('M1.2 8H4.6'), pathShape('M7.6 4.4L10.6 8L7.6 11.6L4.6 8Z'),
    pathShape('M11.6 4.8H14.8M11.9 8H14.8M11.6 11.2H14.8'),
  ]],
  gravity: ['1.3', [
    circleShape('8', '8', '2.05', true), pathShape('M3.4 4.8A5.6 5.6 0 0 1 11.2 3.4'),
    circleShape('11.6', '3.8', '1.1', true), pathShape('M12.6 11.2A5.6 5.6 0 0 1 4.8 12.6'),
    circleShape('4.4', '12.2', '1.1', true),
  ]],
  semicircle: ['1.2', [
    circleShape('8', '12.2', '1.8', true),
    ...[['2.2', '8.7'], ['4.5', '5.8'], ['8', '4.7'], ['11.5', '5.8'], ['13.8', '8.7']].map(([cx, cy]) => circleShape(cx, cy, '1.12')),
  ]],
};

export function createOrchMiniIcon(kind, doc) {
  const spec = ORCH_MINI_ICON_SPECS[kind];
  return spec ? buildStrokeSvg({ viewBox: VIEWBOX_16, 'stroke-width': spec[0] }, spec[1], doc) : null;
}

export const APPEARANCE_WALLPAPER_PRESETS = Object.freeze([
  ['wp-01', '星夜霓虹', 'Starlight Neon'], ['wp-02', '樱雨黄昏', 'Sakura Dusk'], ['wp-03', '静谧书屋', 'Quiet Study'],
  ['wp-04', '澄澈海风', 'Azure Breeze'], ['wp-05', '紫藤月影', 'Wisteria Moon'], ['wp-06', '极光雪境', 'Aurora Snow'],
  ['wp-07', '晨光花房', 'Morning Conservatory'], ['wp-08', '绯红竹林', 'Crimson Bamboo'], ['wp-09', '银河列车', 'Galaxy Express'],
  ['wp-10', '琥珀咖啡馆', 'Amber Cafe'],
]);

export const APPEARANCE_ACCENT_PRESETS = Object.freeze([
  ['default', '默认蓝', 'Default blue', '#2F75C3'], ['terracotta', '暖陶', 'Terracotta', '#C96442'],
  ['indigo', '靛蓝', 'Indigo', '#4F46E5'], ['emerald', '松绿', 'Emerald', '#059669'],
  ['rose', '玫红', 'Rose', '#E11D48'], ['amber', '琥珀', 'Amber', '#D97706'], ['mono', '极简灰', 'Mono', '#52524E'],
]);

export const APPEARANCE_RADIUS_OPTIONS = Object.freeze([
  ['compact', '紧凑', 'Compact'], ['default', '标准', 'Default'], ['rounded', '圆润', 'Rounded'],
]);

export const APPEARANCE_RESET_PATCH = Object.freeze({
  appearanceWallpaper: 'none', appearanceWallpaperOpacity: 35, appearanceWallpaperBlur: 8, appearanceWallpaperDim: 35,
  appearanceRadiusScale: 'default', appearanceAccent: 'default',
});

export const TIER_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'extra', 'max'];
export const TIER_NAMES = {
  off: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', extra: 'Extra', max: 'Max',
};

export const PREVIEW_MODEL_LIST = [
  ['Gemini 4 Neon', 'Neon', 'high'], ['Gemini 4 Carbon', 'Carbon', 'medium'], ['Gemini Helium', 'Helium', 'medium'],
  ['Gemini 4 Argon', 'Argon', 'medium'], ['Gemini 4 Hydrogen', 'Hydrogen', 'medium'], ['Claude Opus 5.5', 'Opus', 'medium'],
];

const TIERS_3 = ['Low', 'Medium', 'High'], TIERS_4 = [...TIERS_3, 'XHigh'];
export const PREVIEW_SAMPLE_GROUPS = Object.fromEntries(
  PREVIEW_MODEL_LIST.map(([name]) => [name, {
    name, isMultiTier: true,
    items: (/\b(neon|helium|hydrogen)\b/i.test(name) ? TIERS_4 : TIERS_3).map((tier) => ({ label: `${name} (${tier})`, tier })),
  }]),
);

export { escapeHtml as esc } from '../../core/dom.mjs';

export function extractPreviewTierName(label, fallback = 'High') {
  const m = /\((off|low|medium|high|extra|xhigh|max|minimal)(?:\s+thinking)?\)$/i.exec(asText(label));
  return m ? (TIER_NAMES[m[1].toLowerCase()] || m[1]) : fallback;
}

export function buildDefaultPreviewSelectionMap(tierOverrides) {
  const out = {}, map = isRecord(tierOverrides) ? tierOverrides : {};
  for (const [name, , fallbackTier] of PREVIEW_MODEL_LIST) {
    const items = PREVIEW_SAMPLE_GROUPS[name].items;
    const prefTier = isString(map[name]) ? map[name].toLowerCase() : fallbackTier;
    const matchTier = (tier) => items.find((it) => it.tier.toLowerCase() === tier);
    out[name] = (matchTier(prefTier) || matchTier(fallbackTier) || items[0]).label;
  }
  return out;
}

export function computeSettingsDrawerTopInset(ovBtn = null, auxBtn = null) {
  if (!hasDocument()) return 48;
  const hr = rectOf(findOne(document, SEL_OVERVIEW_PANEL_HOST));
  if (hr && hr.top >= 32 && hr.top <= 140) return Math.max(48, Math.round(hr.top + 8));
  const br = rectOf(ovBtn || auxBtn);
  if (br && br.bottom >= 32 && br.bottom <= 130) return Math.max(48, Math.round(br.bottom + 14));
  const winW = hasWindow() && window.innerWidth ? window.innerWidth : 0;
  const bar = Array.from(findAll(document, SEL_BG_SIDEBAR) || []).find((node) => {
    const r = rectOf(node);
    return r && r.top >= -1 && r.top <= 4 && r.height >= 16 && r.height <= 56 && winW > 200 && r.width >= winW - 160;
  });
  return bar ? Math.max(48, Math.round(rectOf(bar).bottom + 48)) : 48;
}

export function computeSettingsDrawerDock() {
  if (!hasDocument()) return { dock: false, dockTopPx: -1 };
  const mainBody = findOne(document, '[data-main-content-body]');
  const splitEl = findOne(document, SEL_AUX_PANE_SPLIT);
  const splitW = rectOf(splitEl)?.width || 0;
  const parentW = rectOf(mainBody?.parentElement)?.width || 0;
  let availW = splitW > 0 ? splitW : parentW;
  if (!availW && hasWindow() && window.innerWidth > 0) {
    const sb = findOne(document, SEL_BG_SIDEBAR);
    const sbRawW = rectOf(sb)?.width || 0;
    const sbW = sbRawW > 0 && sbRawW < window.innerWidth * 0.5 ? sbRawW : 0;
    availW = window.innerWidth - sbW;
  }
  const dock = availW >= DRAWER_DOCK_RESERVE_PX + MIN_DOCKED_MAIN_WIDTH_PX;
  const mainRect = rectOf(mainBody);
  const dockTopPx = mainRect && mainRect.top >= 32 && mainRect.top <= 140 ? Math.round(mainRect.top) : -1;
  return { dock, dockTopPx };
}
