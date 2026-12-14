// Pure-DOM builders for the appearance settings menu.
import {
  DEFAULT_MAX_ATTACHMENTS, MAX_MAX_ATTACHMENTS, MIN_MAX_ATTACHMENTS, normalizeMaxAttachments,
  btn, div, el, setHidden, span,
} from './ui-helpers.mjs';
import {
  BUILTIN_WALLPAPERS, MAX_WALLPAPER_OPACITY, MIN_WALLPAPER_OPACITY, WALLPAPER_TONES,
  matchWallpaperToneForOpacity, normalizeWallpaperId, normalizeWallpaperOpacity,
  resolveWallpaperSrc, sanitizeCustomWallpaperUrl,
} from './wallpaper-background.mjs';
import {
  BRIGHTNESS_MODES, DEFAULT_BRIGHTNESS_DARK_ONLY, DEFAULT_BRIGHTNESS_MODE,
  DEFAULT_BRIGHTNESS_DELTA, MAX_BRIGHTNESS_DELTA, MIN_BRIGHTNESS_DELTA,
  DEFAULT_BRIGHTNESS_FIXED, MAX_BRIGHTNESS_FIXED, MIN_BRIGHTNESS_FIXED,
  DEFAULT_CARD_RADIUS_PX, MAX_CARD_RADIUS_PX, MIN_CARD_RADIUS_PX,
  DEFAULT_PROJECT_GAP_PX, DEFAULT_SURFACE_ALPHA, MAX_SURFACE_ALPHA, MIN_SURFACE_ALPHA,
  DEFAULT_WALLPAPER_BLUR_PX, MAX_WALLPAPER_BLUR_PX, MIN_WALLPAPER_BLUR_PX,
  formatBrightnessDelta, normalizeBrightnessDarkOnly, normalizeBrightnessDelta,
  normalizeBrightnessFixed, normalizeBrightnessMode, normalizeCardRadiusPx,
  normalizeProjectGapPx, normalizeSurfaceAlpha, normalizeWallpaperBlurPx,
} from './wallpaper-prefs.mjs';
import { buildRangeSliderBlock, createScrollSafeRange } from './wallpaper-range.mjs';
import { VISUAL_THEME_PACKS, formatCustomThemeDesc } from './wallpaper-themes.mjs';

const stopEv = (fn) => (ev) => { ev?.stopPropagation?.(); fn?.(); };

export function buildWallpaperPickerGroups({
  wallpaperId = 'none',
  wallpaperTone = 'balanced',
  wallpaperOpacity = undefined,
  wallpaperBlurPx = DEFAULT_WALLPAPER_BLUR_PX,
  wallpaperCustomUrl = '',
  onSelectWallpaper = null,
  onSelectTone = null,
  onSelectOpacity = null,
  onSelectBlur = null,
  onPickCustomFile = null,
} = {}) {
  const normId = normalizeWallpaperId(wallpaperId, wallpaperCustomUrl);
  const normOp = normalizeWallpaperOpacity(wallpaperOpacity, wallpaperTone);
  const matchedTone = matchWallpaperToneForOpacity(normOp);
  const customSafe = sanitizeCustomWallpaperUrl(wallpaperCustomUrl);
  const groups = [];

  if (onSelectTone || onSelectOpacity || onSelectBlur) {
    const tuningItems = [buildAppearancePreviewBlock({ wallpaperId: normId, wallpaperCustomUrl: customSafe })];
    if (onSelectTone || onSelectOpacity) {
      const segBtns = WALLPAPER_TONES.map((t) =>
        btn('rc-theme-seg-btn', t.label, stopEv(() => (onSelectTone ? onSelectTone(t.id) : onSelectOpacity?.(t.opacity, { commit: true }))), { role: 'radio', 'aria-checked': matchedTone === t.id ? 'true' : 'false', 'data-wp-tone-opt': t.id })
      );

      const valPill = span('rc-range-val', `${normOp}%`);
      const syncOpacityUi = (nextOp) => {
        const hit = matchWallpaperToneForOpacity(nextOp);
        valPill.textContent = `${nextOp}%`;
        for (const b of segBtns) b.setAttribute('aria-checked', b.getAttribute('data-wp-tone-opt') === hit ? 'true' : 'false');
      };
      const slider = createScrollSafeRange({
        min: MIN_WALLPAPER_OPACITY, max: MAX_WALLPAPER_OPACITY, value: normOp, ariaLabel: '背景遮罩浓度', normalize: normalizeWallpaperOpacity,
        onLive: (nextOp) => { syncOpacityUi(nextOp); onSelectOpacity?.(nextOp, { commit: false }); },
        onCommit: (nextOp) => { syncOpacityUi(nextOp); onSelectOpacity?.(nextOp, { commit: true }); },
      });

      tuningItems.push(
        div('rc-more-seg-block',
          div('rc-range-head', span('rc-more-row-title', '背景遮罩浓度'), valPill),
          el('div', { className: 'rc-theme-seg', role: 'radiogroup', 'aria-label': '背景通透度预设' }, ...segBtns),
          div('rc-range-row', span('rc-range-end', '更清透'), slider, span('rc-range-end', '更护眼'))
        )
      );
    }
    if (onSelectBlur) {
      tuningItems.push(buildRangeSliderBlock({ title: '背景模糊度 (Blur)', ariaLabel: '背景模糊度', min: MIN_WALLPAPER_BLUR_PX, max: MAX_WALLPAPER_BLUR_PX, value: normalizeWallpaperBlurPx(wallpaperBlurPx), unit: 'px', lowLabel: '清晰', highLabel: '柔焦', normalize: normalizeWallpaperBlurPx, onSelect: onSelectBlur }));
    }
    tuningItems.push(div('rc-more-card-note', '模糊与遮罩仅作用于底层壁纸，确保前景文字与代码 100% 锐利清晰；浅色下建议开启 3–6px 柔焦。'));
    groups.push(tuningItems);
  }

  const fileInput = onPickCustomFile
    ? el('input', { type: 'file', accept: 'image/*', className: 'rc-hidden', onChange: (ev) => { const f = ev?.target?.files?.[0]; if (ev?.target) ev.target.value = ''; if (f) onPickCustomFile(f); } })
    : null;

  const mkTile = ({ id, name, badge = '', isDefault = false, isUpload = false, src = '', onClick }) => {
    const selected = normId === id && !isUpload;
    return btn(
      `rc-wp-tile${isDefault ? ' is-default' : ''}${isUpload ? ' is-upload' : ''}`,
      null,
      stopEv(onClick),
      { 'data-wp-id': id, 'aria-pressed': selected ? 'true' : 'false' },
      src ? el('img', { className: 'rc-wp-thumb', src, alt: name, loading: 'lazy' }) : span('rc-wp-placeholder', isUpload ? '+' : '✦', { 'aria-hidden': 'true' }),
      badge ? span('rc-wp-mode-tag', badge) : null,
      selected ? span('rc-wp-check', '✓', { 'aria-hidden': 'true' }) : null,
      span('rc-wp-label', name)
    );
  };

  const tiles = [mkTile({ id: 'none', name: '默认背景', isDefault: true, onClick: () => onSelectWallpaper?.('none') })];
  if (customSafe) tiles.push(mkTile({ id: 'custom', name: '我的壁纸', src: customSafe, onClick: () => onSelectWallpaper?.('custom') }));
  if (fileInput) tiles.push(mkTile({ id: 'upload', name: customSafe ? '更换相册图' : '相册上传', isUpload: true, onClick: () => fileInput.click() }));
  for (const wp of BUILTIN_WALLPAPERS) tiles.push(mkTile({ id: wp.id, name: wp.name, badge: wp.mode === 'light' ? '浅' : wp.mode === 'dark' ? '深' : '通', src: wp.src, onClick: () => onSelectWallpaper?.(wp.id) }));

  groups.push([div('rc-wp-grid-wrap', fileInput, div('rc-wp-grid', ...tiles))]);
  return groups;
}

export function buildCustomThemeBlock({
  customThemes = [],
  activeCustomId = '',
  onApplyCustomTheme = null,
  onSaveCustomTheme = null,
  onDeleteCustomTheme = null,
} = {}) {
  if (!onSaveCustomTheme && !onApplyCustomTheme) return null;
  const list = Array.isArray(customThemes) ? customThemes : [];
  const activeTheme = activeCustomId ? list.find((t) => t.id === activeCustomId) || null : null;
  const addLabel = activeTheme ? '+ 另存为' : '+ 保存当前';
  const inp = el('input', {
    type: 'text',
    className: 'rc-ct-input',
    maxLength: 24,
    placeholder: `主题名称（默认：我的主题 ${list.length + 1}）`,
    'aria-label': '自定义主题名称',
    onClick: (ev) => ev?.stopPropagation?.(),
    onKeyDown: (ev) => {
      ev?.stopPropagation?.();
      if (ev.key === 'Enter') {
        ev.preventDefault();
        submit();
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        toggleForm(false);
      }
    },
  });
  const form = el('div', { className: 'rc-ct-form rc-hidden', onClick: (ev) => ev?.stopPropagation?.() });
  const addBtn = onSaveCustomTheme
    ? btn('rc-ct-add', addLabel, stopEv(() => toggleForm(form.classList.contains('rc-hidden'))), { 'data-save-custom-theme-open': 'true' })
    : null;
  const toggleForm = (show) => {
    setHidden(form, !show);
    if (addBtn) addBtn.textContent = show ? '收起' : addLabel;
    if (show) { inp.value = ''; setTimeout(() => inp.focus?.(), 0); }
  };
  const submit = () => { const nm = inp.value.trim(); toggleForm(false); onSaveCustomTheme?.(nm); };
  form.append(
    inp,
    btn('rc-ct-btn is-primary', '保存', stopEv(submit), { 'data-save-custom-theme-confirm': 'true' }),
    btn('rc-ct-btn', '取消', stopEv(() => toggleForm(false)))
  );

  const cards = list.map((t) => {
    const active = activeCustomId === t.id;
    const src = resolveWallpaperSrc(t.wallpaper, t.customUrl);
    const mt = t.theme === 'light' ? '浅' : t.theme === 'dark' ? '深' : '自';
    const desc = formatCustomThemeDesc(t);
    const cardBtn = el(
      'button',
      {
        type: 'button',
        className: `rc-tp-card${src ? '' : ' is-classic'}`,
        'data-custom-theme': t.id,
        'aria-pressed': active ? 'true' : 'false',
        onClick: (ev) => {
          ev?.stopPropagation?.();
          onApplyCustomTheme?.(t.id);
        },
      },
      src ? el('img', { className: 'rc-tp-bg', src, alt: t.name, loading: 'lazy' }) : null,
      el('span', { className: 'rc-tp-scrim', 'data-mode': t.theme, 'aria-hidden': 'true' }),
      el('span', { className: 'rc-wp-mode-tag', text: active ? `${mt} ✓` : mt }),
      el(
        'span',
        { className: 'rc-tp-meta' },
        el('span', { className: 'rc-tp-name', text: t.name }),
        el('span', { className: 'rc-tp-desc', text: desc })
      )
    );
    let delArmed = false;
    const delBtn = onDeleteCustomTheme
      ? el('button', {
          type: 'button',
          className: 'rc-ct-del',
          'data-del-custom-theme': t.id,
          'aria-label': `删除主题 ${t.name}`,
          text: '×',
          onClick: (ev) => {
            ev?.stopPropagation?.();
            if (!delArmed) {
              delArmed = true;
              delBtn.textContent = '删?';
              delBtn.setAttribute('data-confirm', 'true');
              return;
            }
            onDeleteCustomTheme(t.id);
          },
        })
      : null;
    return el('div', { className: 'rc-tp-wrap' }, cardBtn, delBtn);
  });

  return el(
    'div',
    { className: 'rc-more-seg-block' },
    el(
      'div',
      { className: 'rc-range-head' },
      el('span', { className: 'rc-more-row-title', text: list.length ? `我的自定义主题 (${list.length})` : '我的自定义主题' }),
      addBtn
    ),
    form,
    list.length
      ? el('div', { className: 'rc-tp-strip' }, ...cards)
      : el('div', { className: 'rc-ct-empty', text: '调好本页所有显示与界面配置（外观、配色、列表、视图、亮度、玻璃、壁纸与底栏）后，点「+ 保存当前」即可存为专属主题。' }),
    activeTheme
      ? el('div', { className: 'rc-ct-empty', text: `正在使用「${activeTheme.name}」，修改本页任意显示配置将自动更新保存。` })
      : null
  );
}

export function buildThemePackStrip({ activePackId = '', onApplyThemePack = null } = {}) {
  if (!onApplyThemePack) return null;
  const cards = VISUAL_THEME_PACKS.map((pack) => {
    const active = activePackId === pack.id;
    const wpSrc = resolveWallpaperSrc(pack.wallpaper);
    const modeTag = pack.mode === 'light' ? '浅' : pack.mode === 'dark' ? '深' : '默认';
    return el(
      'button',
      {
        type: 'button',
        className: `rc-tp-card${pack.id === 'classic' ? ' is-classic' : ''}`,
        'data-theme-pack': pack.id,
        'aria-pressed': active ? 'true' : 'false',
        onClick: (ev) => {
          ev?.stopPropagation?.();
          onApplyThemePack(pack.id);
        },
      },
      wpSrc
        ? el('img', { className: 'rc-tp-bg', src: wpSrc, alt: pack.name, loading: 'lazy' })
        : el('span', { className: 'rc-tp-classic-orb', 'aria-hidden': 'true' }),
      el('span', { className: 'rc-tp-scrim', 'data-mode': pack.mode, 'aria-hidden': 'true' }),
      el('span', { className: 'rc-wp-mode-tag', text: modeTag }),
      active ? el('span', { className: 'rc-wp-check', text: '✓', 'aria-hidden': 'true' }) : null,
      el(
        'span',
        { className: 'rc-tp-meta' },
        el('span', { className: 'rc-tp-name', text: pack.name }),
        el('span', { className: 'rc-tp-desc', text: pack.desc })
      )
    );
  });
  return el(
    'div',
    { className: 'rc-more-seg-block' },
    el(
      'div',
      { className: 'rc-range-head' },
      el('span', { className: 'rc-more-row-title', text: '一键视觉主题' }),
      el('span', { className: 'rc-range-end', text: '联动外观·配色·壁纸' })
    ),
    el('div', { className: 'rc-tp-strip' }, ...cards)
  );
}

export function buildAppearancePreviewBlock({ wallpaperId = 'none', wallpaperCustomUrl = '' } = {}) {
  const src = resolveWallpaperSrc(wallpaperId, wallpaperCustomUrl);
  const card = (n, bc, bt, sub) =>
    div('rc-tune-pv-card', div('rc-tune-pv-head', span('rc-tune-pv-ico', null, { 'aria-hidden': 'true' }), span('rc-tune-pv-name', n), span(bc, bt)), sub ? div('rc-tune-pv-row', span('rc-tune-pv-dot', null, { 'aria-hidden': 'true' }), span('rc-tune-pv-sub', sub)) : null);
  return div(
    'rc-more-seg-block',
    div('rc-range-head', span('rc-more-row-title', '实时效果示例'), span('rc-range-end', '拖动滑块即时生效')),
    el(
      'div',
      { className: `rc-tune-pv${src ? '' : ' is-orb'}`, 'aria-hidden': 'true' },
      src ? el('img', { className: 'rc-wp-img', src, alt: '' }) : null,
      src ? div('rc-wp-scrim') : null,
      div('rc-tune-pv-stack', card('gemini-test', 'rc-proj-running-badge', '1 进行', 'app优化 · 刚刚'), card('agy-studio', 'rc-proj-unread-badge', '2 未读'))
    )
  );
}

export function buildAppearanceTuningBlocks({
  wallpaperId = 'none',
  wallpaperCustomUrl = '',
  cardRadiusPx = DEFAULT_CARD_RADIUS_PX,
  surfaceAlpha = DEFAULT_SURFACE_ALPHA,
  projectGapPx = DEFAULT_PROJECT_GAP_PX,
  onSelectCardRadius = null,
  onSelectSurfaceAlpha = null,
  onSelectProjectGap = null,
} = {}) {
  const sliders = [
    buildRangeSliderBlock({
      title: '卡片圆角',
      ariaLabel: '卡片圆角',
      min: MIN_CARD_RADIUS_PX,
      max: MAX_CARD_RADIUS_PX,
      value: cardRadiusPx,
      unit: 'px',
      lowLabel: '利落',
      highLabel: '圆润',
      normalize: normalizeCardRadiusPx,
      onSelect: onSelectCardRadius,
    }),
    buildRangeSliderBlock({
      title: '卡片通透度',
      ariaLabel: '卡片通透度',
      min: MIN_SURFACE_ALPHA,
      max: MAX_SURFACE_ALPHA,
      value: surfaceAlpha,
      unit: '%',
      lowLabel: '极透',
      highLabel: '磨砂',
      normalize: normalizeSurfaceAlpha,
      onSelect: onSelectSurfaceAlpha,
    }),
    buildRangeSliderBlock({
      title: '主页项目间距',
      ariaLabel: '项目卡片间距',
      min: 0,
      max: 20,
      value: projectGapPx,
      unit: 'px',
      lowLabel: '紧凑',
      highLabel: '宽松',
      normalize: normalizeProjectGapPx,
      onSelect: onSelectProjectGap,
    }),
  ].filter(Boolean);
  if (!sliders.length) return [];
  return [buildAppearancePreviewBlock({ wallpaperId, wallpaperCustomUrl }), ...sliders];
}

export function buildMaxAttachmentsBlock({
  maxAttachments = DEFAULT_MAX_ATTACHMENTS,
  onSelectMaxAttachments = null,
} = {}) {
  if (!onSelectMaxAttachments) return null;
  return buildRangeSliderBlock({
    title: '单次附件数量上限',
    ariaLabel: '单次附件数量上限',
    min: MIN_MAX_ATTACHMENTS,
    max: MAX_MAX_ATTACHMENTS,
    value: normalizeMaxAttachments(maxAttachments),
    unit: ' 个',
    lowLabel: `${MIN_MAX_ATTACHMENTS} 个`,
    highLabel: `${MAX_MAX_ATTACHMENTS} 个`,
    normalize: normalizeMaxAttachments,
    onSelect: onSelectMaxAttachments,
  });
}

export function buildAppBrightnessBlocks({
  brightnessMode = DEFAULT_BRIGHTNESS_MODE,
  brightnessDelta = DEFAULT_BRIGHTNESS_DELTA,
  brightnessFixed = DEFAULT_BRIGHTNESS_FIXED,
  brightnessDarkOnly = DEFAULT_BRIGHTNESS_DARK_ONLY,
  isDarkTheme = true,
  systemBrightnessPct = -1,
  systemBrightnessAutomatic = false,
  onSelectMode = null,
  onSelectDelta = null,
  onSelectFixed = null,
  onToggleDarkOnly = null,
} = {}) {
  if (!onSelectMode) return [];
  const mode = normalizeBrightnessMode(brightnessMode);
  const delta = normalizeBrightnessDelta(brightnessDelta);
  const fixed = normalizeBrightnessFixed(brightnessFixed);
  const darkOnly = normalizeBrightnessDarkOnly(brightnessDarkOnly);
  const sysPct = Number.isFinite(Number(systemBrightnessPct)) && Number(systemBrightnessPct) >= 0 ? Math.round(Number(systemBrightnessPct)) : -1;
  const pausedByLight = mode !== 'system' && darkOnly && !isDarkTheme;

  const badgeTextFor = (d, f) => {
    if (mode === 'system') return '跟随系统';
    if (pausedByLight) return '浅色已暂停';
    return mode === 'delta' ? formatBrightnessDelta(d) : `${f}%`;
  };
  const noteTextFor = (d, f) => {
    if (mode === 'system') return '仅作用于当前 App 前台窗口，切出或锁屏自动恢复系统亮度；配置会随自定义主题保存。';
    if (pausedByLight) return '当前为浅色主题，亮度增强已暂停（切至深色或关闭上方开关后立即生效）。';
    if (mode === 'delta') {
      if (d === 0) return '当前偏移为 0%，与手机系统亮度一致；拖动滑块可即时预览。';
      if (systemBrightnessAutomatic) {
        return `手机已开启自动亮度，屏幕随环境光调节。仅调整 App 画面亮度 ${formatBrightnessDelta(d)}。`;
      }
      if (sysPct >= 0) {
        const eff = Math.max(2, Math.min(100, sysPct + d));
        return `跟随手机亮度实时微调（当前系统 ${sysPct}% → App ${eff}%），切出 App 自动恢复。`;
      }
      return `在手机当前亮度基础上实时偏移 ${formatBrightnessDelta(d)}，切出 App 或锁屏自动恢复。`;
    }
    return `App 前台固定为 ${f}% 亮度，切出或锁屏自动恢复系统亮度；配置会随自定义主题保存。`;
  };

  const statusPill = span('rc-range-val', badgeTextFor(delta, fixed));
  const noteEl = div('rc-more-card-note', noteTextFor(delta, fixed));

  const modeBlock = div(
    'rc-more-seg-block',
    div('rc-range-head', span('rc-more-row-title', 'App 屏幕亮度'), statusPill),
    el(
      'div',
      { className: 'rc-theme-seg', role: 'radiogroup', 'aria-label': 'App 屏幕亮度模式' },
      ...BRIGHTNESS_MODES.map((opt) =>
        btn('rc-theme-seg-btn', opt.label, stopEv(() => onSelectMode(opt.id)), {
          role: 'radio',
          'aria-checked': mode === opt.id ? 'true' : 'false',
          'data-brightness-mode-opt': opt.id,
        })
      )
    )
  );

  const items = [modeBlock];
  if (mode === 'delta' && onSelectDelta) {
    items.push(
      buildRangeSliderBlock({
        title: '相对系统亮度偏移',
        ariaLabel: '相对系统亮度偏移',
        min: MIN_BRIGHTNESS_DELTA,
        max: MAX_BRIGHTNESS_DELTA,
        value: delta,
        lowLabel: `${MIN_BRIGHTNESS_DELTA}%`,
        highLabel: `+${MAX_BRIGHTNESS_DELTA}%`,
        normalize: normalizeBrightnessDelta,
        formatValue: formatBrightnessDelta,
        onSelect: (v, opts) => {
          statusPill.textContent = badgeTextFor(v, fixed);
          noteEl.textContent = noteTextFor(v, fixed);
          onSelectDelta(v, opts);
        },
      })
    );
  } else if (mode === 'fixed' && onSelectFixed) {
    items.push(
      buildRangeSliderBlock({
        title: '固定屏幕亮度',
        ariaLabel: '固定屏幕亮度',
        min: MIN_BRIGHTNESS_FIXED,
        max: MAX_BRIGHTNESS_FIXED,
        value: fixed,
        unit: '%',
        lowLabel: `${MIN_BRIGHTNESS_FIXED}%`,
        highLabel: `${MAX_BRIGHTNESS_FIXED}%`,
        normalize: normalizeBrightnessFixed,
        onSelect: (v, opts) => {
          statusPill.textContent = badgeTextFor(delta, v);
          noteEl.textContent = noteTextFor(delta, v);
          onSelectFixed(v, opts);
        },
      })
    );
  }

  if (mode !== 'system' && onToggleDarkOnly) {
    items.push(
      btn(
        'rc-more-item rc-more-row',
        null,
        stopEv(() => onToggleDarkOnly()),
        { role: 'switch', 'aria-checked': darkOnly ? 'true' : 'false', 'data-brightness-dark-only': 'true' },
        span(
          'rc-more-row-main',
          null,
          null,
          span('rc-more-row-title', '仅深色主题生效'),
          span('rc-more-row-desc', '浅色主题自动恢复系统亮度，避免刺眼')
        ),
        span('rc-switch', null, { 'data-checked': darkOnly ? 'true' : 'false', 'aria-hidden': 'true' }, span('rc-switch-thumb'))
      )
    );
  }

  items.push(noteEl);
  return items.filter(Boolean);
}
