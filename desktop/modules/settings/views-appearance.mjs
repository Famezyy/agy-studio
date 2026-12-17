/**
 * Pure-DOM Views for AGY Studio Settings -> Appearance & Language (L2 + L3 Wallpaper Studio).
 */
import { actionButton, classDiv, UI_AGY_MS_ROW_DESC, UI_AGY_MS_ROW_TITLE } from '../../core/dom.mjs';
import { fragmentWithDoc, h } from '../../../studio/shared/dom-kit.mjs';
import { APPEARANCE_ACCENT_PRESETS, APPEARANCE_RADIUS_OPTIONS, APPEARANCE_WALLPAPER_PRESETS } from './constants.mjs';
import { percentOptions, renderActionBtn, renderDrillRow, renderNote, renderSectionL, renderSegRowL, renderSwitchRow, renderTools } from './ui-primitives.mjs';

const MOTION_OPTIONS = [['full', '完整', 'Full'], ['reduced', '精简', 'Reduced'], ['off', '关闭', 'Off']];

const SLIDER_SPECS = [
  ['appearanceWallpaperOpacity', '壁纸不透明度', 'Wallpaper opacity', '调整背景壁纸可见程度', 'Controls background wallpaper visibility', 0, 100, '%', 35],
  ['appearanceWallpaperBlur', '背景模糊', 'Background blur', '仅模糊壁纸图层，文字与代码保持清晰', 'Blurs only the wallpaper layer while keeping text sharp', 0, 32, 'px', 8],
  ['appearanceWallpaperDim', '对比度', 'Contrast', '自动适配浅色与深色背景，确保文字清晰可读', 'Balances light and dark backgrounds so text stays readable', 0, 85, '%', 35],
];

const findLabel = (list, id, L, fallback) => {
  const hit = list.find((item) => item[0] === id);
  return hit ? L(hit[1], hit[2]) : fallback;
};

export function getWallpaperLabel(wpId, L) {
  if (!wpId || wpId === 'none') return L('默认纯色', 'Default Solid');
  if (wpId === 'custom') return L('自定义图片', 'Custom Image');
  return findLabel(APPEARANCE_WALLPAPER_PRESETS, wpId, L, wpId);
}

export function getAccentLabel(accentId, L) {
  return findLabel(APPEARANCE_ACCENT_PRESETS, accentId, L, L('默认蓝', 'Default blue'));
}

export function getAppearanceEntrySummary(p, L) {
  const wp = p?.appearanceWallpaper || 'none';
  const accent = p?.appearanceAccent || 'default';
  const radius = p?.appearanceRadiusScale || 'default';
  const wpLbl = wp === 'none' ? L('纯色', 'Solid') : getWallpaperLabel(wp, L);
  if (accent !== 'default') return `${wpLbl} · ${getAccentLabel(accent, L)}`;
  if (radius !== 'default') return `${wpLbl} · ${findLabel(APPEARANCE_RADIUS_OPTIONS, radius, L, radius)}`;
  return wpLbl;
}

export function renderL2Appearance(p = {}, base = {}, { L, doc } = {}) {
  const radius = p?.appearanceRadiusScale || 'default';
  const accent = p?.appearanceAccent || 'default';
  const swatches = APPEARANCE_ACCENT_PRESETS.map(([id, zh, en, color]) =>
    h(
      'button',
      {
        doc,
        type: 'button',
        className: 'agy-ap-swatch',
        role: 'radio',
        tabIndex: accent === id ? 0 : -1,
        'data-ms-seg-kind': 'studio',
        'data-ms-seg-key': 'appearanceAccent',
        'data-ms-seg-val': id,
        'aria-checked': accent === id,
      },
      h('span', { doc, className: 'agy-ap-swatch-dot', style: { backgroundColor: color }, 'aria-hidden': true }),
      h('span', { doc }, L(zh, en))
    )
  );

  return fragmentWithDoc(
    doc,
    renderSectionL(
      L,
      '语言与排版',
      'Language & typography',
      [
        renderSwitchRow('i18n', 'base', L('简体中文界面', 'Simplified Chinese'), L('将界面与 AGY Studio 设置切换为简体中文', 'Displays UI and AGY Studio settings in Simplified Chinese'), Boolean(base?.modules?.i18n), doc),
        renderSegRowL(L, 'cjkFontScale', '中文字号比例', 'Chinese text scale', '调整中文与西文的视觉字号比例（默认 95%）', 'Adjusts Chinese text scale relative to Latin (95% default)', percentOptions(['94.5', '95', '100']), base?.cjkFontScale || '95', 'cjk', false, doc),
      ],
      '',
      doc
    ),
    renderSectionL(
      L,
      '界面风格',
      'Interface style',
      [
        renderSegRowL(L, 'motionLevel', '交互动效', 'Animation & motion', '控制面板、胶囊与思考条动画效果', 'Controls panel, capsule, and effort bar animations', MOTION_OPTIONS, p?.motionLevel || 'full', 'studio', false, doc),
        renderSegRowL(L, 'appearanceRadiusScale', '圆角尺度', 'Corner radius', '调整面板、卡片、胶囊与输入框的圆角大小', 'Adjusts corner roundness across panels, cards, capsules, and inputs', APPEARANCE_RADIUS_OPTIONS, radius, 'studio', false, doc),
        h('div', { doc, className: 'agy-ap-swatches', role: 'radiogroup', 'aria-label': L('强调色', 'Accent') }, swatches),
      ],
      '',
      doc
    ),
    renderSectionL(
      L,
      '桌面壁纸',
      'Desktop wallpaper',
      renderDrillRow(
        'appearance-wallpaper',
        L('桌面壁纸工坊', 'Wallpaper Studio'),
        L('预设壁纸、上传/粘贴自定义图片、不透明度、模糊与对比度', 'Presets, upload/paste custom image, opacity, blur & contrast'),
        getWallpaperLabel(p?.appearanceWallpaper || 'none', L),
        doc
      ),
      '',
      doc
    )
  );
}

export function renderL3AppearanceWallpaper(p = {}, { state = {}, appearance, L, doc } = {}) {
  const el = (tag, attrs, ...children) => h(tag, attrs ? { doc, ...attrs } : { doc }, ...children);
  const div = (className, ...children) => classDiv(el, className, null, ...children);
  const span = (className, ...children) => el('span', className ? { className } : null, ...children);
  const actionBtn = (action, label, cls = '', extra = {}) => renderActionBtn(action, label, cls, extra, doc);
  const section = (zh, en, children) => renderSectionL(L, zh, en, children, '', doc);
  const wp = p?.appearanceWallpaper || 'none';
  const [opacity, blur, dim] = SLIDER_SPECS.map(([key, , , , , , , , defVal]) => p?.[key] ?? defVal);
  const accent = p?.appearanceAccent || 'default';
  const cache = appearance?.getCacheState?.() || state?.appearanceCache || {};
  const thumbs = cache.thumbs || {};
  const hasCustom = Boolean(cache.hasCustom || thumbs.custom || wp === 'custom');
  const activeThumb = wp !== 'none' ? thumbs[wp] || appearance?.getCachedDataUrl?.(wp) || '' : '';

  const renderTile = (id, label, img) =>
    actionButton(
      el,
      { className: 'agy-ap-tile', role: 'radio', tabIndex: wp === id ? 0 : -1, 'data-ms-wp': id, 'aria-checked': wp === id },
      id === 'none'
        ? el('span', { className: 'agy-ap-tile-solid', 'aria-hidden': true })
        : img ? el('img', { className: 'agy-ap-tile-img', src: img, alt: '', 'aria-hidden': true }) : null,
      span('agy-ap-tile-label', label)
    );

  const previewBanner = el(
    'div',
    {
      className: 'agy-ap-preview',
      'data-ap-preview': '1',
      style: { '--agy-ap-pv-opacity': (opacity / 100).toFixed(2), '--agy-ap-pv-blur': `${blur}px`, '--agy-ap-pv-dim': (dim / 100).toFixed(2) },
    },
    activeThumb ? el('img', { className: 'agy-ap-preview-img', src: activeThumb, alt: '', 'aria-hidden': true }) : null,
    activeThumb ? el('div', { className: 'agy-ap-preview-scrim', 'aria-hidden': true }) : null,
    div(
      'agy-ap-preview-chrome',
      div(
        'agy-ap-preview-card',
        div('agy-ap-preview-title', getWallpaperLabel(wp, L)),
        div(
          'agy-ap-preview-sub',
          wp === 'none'
            ? L('原生纯色画布', 'Native solid canvas')
            : L(`不透明度 ${opacity}% · 模糊 ${blur}px · 对比度 ${dim}%`, `Opacity ${opacity}% · Blur ${blur}px · Contrast ${dim}%`)
        ),
        span('agy-ap-preview-pill', getAccentLabel(accent, L))
      ),
      el('span', { className: 'agy-ap-drop-hint', 'data-ap-drop-hint': '1' }, L('拖拽 / 粘贴图片', 'Drop / Paste image'))
    )
  );

  const tiles = [renderTile('none', L('默认纯色', 'Default'), '')];
  if (hasCustom) tiles.push(renderTile('custom', L('自定义图片', 'Custom'), thumbs.custom || ''));
  for (const [id, zh, en] of APPEARANCE_WALLPAPER_PRESETS) tiles.push(renderTile(id, L(zh, en), thumbs[id] || ''));

  const sliders = SLIDER_SPECS.map(([key, zhT, enT, zhD, enD, min, max, unit, defVal]) => {
    const val = p?.[key] ?? defVal;
    const title = L(zhT, enT);
    return div(
      'agy-ap-slider-row',
      div('agy-ap-slider-head', span(UI_AGY_MS_ROW_TITLE, title), el('span', { className: 'agy-ap-slider-val', 'data-ms-ap-val': key }, `${val}${unit}`)),
      el('input', { type: 'range', className: 'agy-ap-range', min, max, step: 1, value: val, 'data-ms-ap-range': key, 'data-ms-ap-unit': unit, 'aria-label': title }),
      div(UI_AGY_MS_ROW_DESC, L(zhD, enD))
    );
  });

  return fragmentWithDoc(
    doc,
    previewBanner,
    section('背景壁纸与自定义图片', 'Wallpaper Presets & Upload', [
      renderTools(
        [
          actionBtn('appearance-upload', L('上传本地图片', 'Upload Image')),
          hasCustom ? actionBtn('appearance-clear-custom', L('删除自定义', 'Clear Custom'), 'is-danger') : null,
          actionBtn('appearance-reset', L('恢复默认', 'Reset'), '', { style: { marginLeft: 'auto' } }),
          el('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp', 'data-ms-ap-file': '1', hidden: true }),
        ],
        {},
        doc
      ),
      el('div', { className: 'agy-ap-grid', role: 'radiogroup', 'aria-label': L('壁纸预设', 'Wallpaper presets') }, tiles),
      renderNote(L('支持拖拽或粘贴（⌘V / Ctrl+V）PNG / JPG / WebP（≤8 MB），保存在本机。', 'Drop or paste (Ctrl/⌘+V) PNG / JPG / WebP up to 8 MB, stored on this computer.'), doc),
    ]),
    section('壁纸效果', 'Wallpaper effects', sliders)
  );
}
