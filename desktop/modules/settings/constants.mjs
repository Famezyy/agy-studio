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
export const PREVIEW_THINKING_SAMPLE = Object.freeze([
  '思考 · 正在检查鉴权中间件与会话过期逻辑…', 'Thinking · Checking auth middleware & session expiry…',
]);
export const PREVIEW_NEW_BADGE_LABEL = Object.freeze(['新', 'New']);
export const CJK_SCALE_COPY = Object.freeze({
  title: Object.freeze(['中文字号比例', 'Chinese text scale']),
  desc: Object.freeze([ '调整中文与英文混排时的视觉字号比例（95% 为默认）', 'Balances Chinese glyph size alongside Latin text (95% default)', ]),
});
export const REPO_PATH_PLACEHOLDER = Object.freeze(['输入仓库文件夹路径', 'Enter repository folder path']);
export const CONFIG_DIR_LABEL = Object.freeze(['本地应用配置目录', 'local app data directory']);

export function formatBrandVersionLabel(version) {
  return version && version !== '0.0.0' ? `${STUDIO_BRAND_NAME} v${version}` : STUDIO_BRAND_NAME;
}

const pathShape = (d) => ['path', { d }];
const circleShape = (cx, cy, r, filled) => [
  'circle',
  filled ? { cx, cy, r, fill: 'currentColor', stroke: 'none' } : { cx, cy, r },
];
const VIEWBOX_16 = '0 0 16 16';

function buildStrokeSvg(attrs, shapes, doc) {
  return svgEl(
    'svg',
    {
      doc, fill: 'none', stroke: 'currentColor', 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
      'aria-hidden': 'true', ...attrs,
    },
    shapes.map(([tag, shapeAttrs]) => svgEl(tag, { doc, ...shapeAttrs }))
  );
}

const strokeIcon16 = (size, strokeWidth, d, doc, className) =>
  buildStrokeSvg(
    { ...(className ? { className } : {}), width: size, height: size, viewBox: VIEWBOX_16, 'stroke-width': strokeWidth },
    [pathShape(d)], doc
  );

export function createStudioSidebarIcon(doc) {
  return buildStrokeSvg(
    { width: '16', height: '16', viewBox: VIEWBOX_16, 'stroke-width': '1.35' },
    [
      circleShape('8', '8', '1.9', true),
      pathShape('M3.24 5.25A5.5 5.5 0 0 1 11.68 3.91'),
      circleShape('11.7', '3.9', '1.15', true),
      pathShape('M12.76 10.75A5.5 5.5 0 0 1 4.32 12.09'),
      circleShape('4.3', '12.1', '1.15', true),
    ],
    doc
  );
}

export const createCloseIcon = (doc) => strokeIcon16('14', '1.6', 'M4 4l8 8M12 4l-8 8', doc);
export const createBackIcon = (doc) => strokeIcon16('12', '1.7', 'M10 3.5L5.5 8 10 12.5', doc);
export const createChevRightIcon = (doc) => strokeIcon16('13', '1.6', 'M6 3.5L10.5 8 6 12.5', doc, 'agy-ms-chev');
export const createCheckSmIcon = (doc) => strokeIcon16('13', '1.8', 'M3.5 8.5l3 3 6-6.5', doc);

export function createDownSmIcon(doc) {
  return svgEl(
    'svg',
    {
      doc, width: '12', height: '12', viewBox: '0 -960 960 960', fill: 'currentColor', 'aria-hidden': 'true',
      style: { opacity: '0.75' },
    },
    svgEl('path', { doc, d: 'M480-357.85L253.85-584L296-626.15l184,184l184-184L706.15-584L480-357.85Z' })
  );
}

const CAT_ICON_SHAPES = {
  'working-guidelines': [
    ['rect', { x: '3', y: '2.2', width: '10', height: '11.6', rx: '1.8' }],
    pathShape('M5.6 6h4.8M5.6 8.8h4.8M5.6 11.4h3'),
  ],
  models: [pathShape('M8 2l5 2.8v6.4L8 14l-5-2.8V4.8L8 2z'), pathShape('M8 14V7.6M13 4.8L8 7.6 3 4.8')],
  stream: [pathShape('M3 4.5h10M3 8h7.5M3 11.5h5.5')],
  workspace: [['rect', { x: '2.5', y: '3', width: '11', height: '10', rx: '1.8' }], pathShape('M10 3v10')],
  remote: [['rect', { x: '4.5', y: '1.8', width: '7', height: '12.4', rx: '1.6' }], pathShape('M7.2 11.8h1.6')],
  appearance: [circleShape('8', '8', '5.5'), pathShape('M8 2.5v11M8 8h5.5')],
};

export function createCategoryIcon(id, doc) {
  const shapes = CAT_ICON_SHAPES[id];
  return shapes ? buildStrokeSvg({ width: '15', height: '15', viewBox: VIEWBOX_16, 'stroke-width': '1.45' }, shapes, doc) : null;
}

const ORCH_MINI_ICON_SPECS = {
  prism: [
    '1.35',
    [pathShape('M1.2 8H4.6'), pathShape('M7.6 4.4L10.6 8L7.6 11.6L4.6 8Z'), pathShape('M11.6 4.8H14.8M11.9 8H14.8M11.6 11.2H14.8')],
  ],
  gravity: [
    '1.3',
    [
      circleShape('8', '8', '2.05', true), pathShape('M3.4 4.8A5.6 5.6 0 0 1 11.2 3.4'),
      circleShape('11.6', '3.8', '1.1', true), pathShape('M12.6 11.2A5.6 5.6 0 0 1 4.8 12.6'),
      circleShape('4.4', '12.2', '1.1', true),
    ],
  ],
  semicircle: [
    '1.2',
    [
      circleShape('8', '12.2', '1.8', true), circleShape('2.2', '8.7', '1.12'), circleShape('4.5', '5.8', '1.12'),
      circleShape('8', '4.7', '1.12'), circleShape('11.5', '5.8', '1.12'), circleShape('13.8', '8.7', '1.12'),
    ],
  ],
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
  ['Gemini 4 Neon', 'Neon', 'high'], ['Gemini 4 Carbon', 'Carbon', 'medium'], ['Gemini 4 Argon', 'Argon', 'medium'],
  ['Gemini 4 Hydrogen', 'Hydrogen', 'medium'], ['Claude Opus 5.5', 'Opus', 'medium'],
];

const TIERS_3 = ['Low', 'Medium', 'High'], TIERS_4 = [...TIERS_3, 'XHigh'];
export const PREVIEW_SAMPLE_GROUPS = Object.fromEntries(
  PREVIEW_MODEL_LIST.map(([name], idx) => [
    name,
    {
      name, isMultiTier: true,
      items: (idx === 0 || idx === 3 ? TIERS_4 : TIERS_3).map((tier) => ({ label: `${name} (${tier})`, tier })),
    },
  ])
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
    out[name] = (
      items.find((it) => it.tier.toLowerCase() === prefTier) || items.find((it) => it.tier.toLowerCase() === fallbackTier) ||
      items[0]
    ).label;
  }
  return out;
}

export function computeSettingsDrawerTopInset(ovBtn = null, auxBtn = null) {
  if (!hasDocument()) return 48;
  const getRect = (el) => rectOf(el);
  const hr = getRect(findOne(document, SEL_OVERVIEW_PANEL_HOST));
  if (hr && hr.top >= 32 && hr.top <= 140) return Math.max(48, Math.round(hr.top + 8));
  const br = getRect(ovBtn || auxBtn);
  if (br && br.bottom >= 32 && br.bottom <= 130) return Math.max(48, Math.round(br.bottom + 14));
  const winW = hasWindow() && window.innerWidth ? window.innerWidth : 0;
  const bar = Array.from(findAll(document, SEL_BG_SIDEBAR) || []).find((node) => {
    const r = getRect(node);
    return r && r.top >= -1 && r.top <= 4 && r.height >= 16 && r.height <= 56 && winW > 200 && r.width >= winW - 160;
  });
  return bar ? Math.max(48, Math.round(getRect(bar).bottom + 48)) : 48;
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
