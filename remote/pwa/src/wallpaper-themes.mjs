// Visual presets and saved theme snapshots, including migration of older records.
import { normalizeMaxAttachments } from './ui-helpers.mjs';
import { normalizeWallpaperId, normalizeWallpaperOpacity, sanitizeCustomWallpaperUrl } from './wallpaper-background.mjs';
import {
  formatBrightnessDelta,
  normalizeBrightnessDarkOnly,
  normalizeBrightnessDelta,
  normalizeBrightnessFixed,
  normalizeBrightnessMode,
  normalizeCardRadiusPx,
  normalizeComposerFooter,
  normalizeGlassLevel,
  normalizeLayoutPref,
  normalizeListStyle,
  normalizeProjectGapPx,
  normalizeSurfaceAlpha,
  normalizeWallpaperBlurPx,
} from './wallpaper-prefs.mjs';
import { WALLPAPER_STORAGE_KEYS, safeReadLs, safeWriteLs } from './wallpaper-storage.mjs';

export const VISUAL_THEME_PACKS = Object.freeze(
  [
    ['classic', '经典默认', '原生液态玻璃', 'auto', 'default', 'none', 82, 0, 18, 64],
    ['azure-breeze', '澄澈海风', '浅色 · 青蓝雾感', 'light', 'slate-cobalt', 'wp-04', 48, 4, 20, 54],
    ['morning-moss', '晨光花房', '浅色 · 松烟护眼', 'light', 'moss-studio', 'wp-07', 52, 4, 20, 56],
    ['sakura-warm', '樱雨黄昏', '浅色 · 暖陶柔焦', 'light', 'claude-warm', 'wp-02', 52, 4, 20, 56],
    ['amber-cafe', '琥珀咖啡', '浅色 · 暖阳拿铁', 'light', 'graphite-amber', 'wp-10', 48, 4, 22, 56],
    ['lavender-glow', '雾紫晴光', '浅色 · 流光星紫', 'light', 'nebula-iris', 'wp-11', 44, 3, 22, 54],
    ['cozy-amber', '静谧书屋', '深色 · 琥珀暖灯', 'dark', 'graphite-amber', 'wp-03', 68, 0, 18, 48],
    ['cyber-iris', '星夜霓虹', '深色 · 星岚赛博', 'dark', 'nebula-iris', 'wp-01', 66, 0, 18, 46],
    ['starlight-mono', '银河列车', '深色 · 极简深空', 'dark', 'monochrome', 'wp-09', 70, 0, 18, 50],
    ['wisteria-moon', '紫藤月影', '深色 · 紫藤月夜', 'dark', 'nebula-iris', 'wp-05', 64, 0, 20, 46],
    ['aurora-snow', '极光雪境', '深色 · 极光冰蓝', 'dark', 'slate-cobalt', 'wp-06', 66, 0, 20, 48],
    ['crimson-bamboo', '绯红竹林', '深色 · 幽篁绯灯', 'dark', 'moss-studio', 'wp-08', 66, 0, 18, 48],
  ].map(([id, name, desc, mode, palette, wallpaper, opacity, blur, radius, surfaceAlpha]) => ({
    id,
    name,
    desc,
    mode,
    theme: mode,
    palette,
    wallpaper,
    opacity,
    blur,
    radius,
    surfaceAlpha,
  }))
);

const THEME_PACK_BY_ID = new Map(VISUAL_THEME_PACKS.map((p) => [p.id, p]));

export function getVisualThemePack(id) {
  return THEME_PACK_BY_ID.get(String(id || '').trim()) || null;
}

export function matchVisualThemePack({ themePref = 'auto', palettePref = 'default', wallpaperId = 'none' } = {}) {
  const wp = String(wallpaperId || 'none');
  const pal = String(palettePref || 'default');
  const th = String(themePref || 'auto');
  for (const p of VISUAL_THEME_PACKS) {
    if (p.wallpaper !== wp || p.palette !== pal) continue;
    if (p.id === 'classic' || p.theme === th) return p.id;
  }
  return '';
}

export const MAX_CUSTOM_THEMES = 12;

const CUSTOM_THEME_SCALAR_KEYS = Object.freeze([
  'theme',
  'palette',
  'listStyle',
  'layout',
  'glass',
  'glassLevel',
  'wallpaper',
  'opacity',
  'blur',
  'radius',
  'surfaceAlpha',
  'projectGap',
  'brightnessMode',
  'brightnessDelta',
  'brightnessFixed',
  'brightnessDarkOnly',
  'maxAttachments',
]);

export function normalizeCustomTheme(raw, idx = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const nm = String(raw.name || '').trim().slice(0, 24) || `我的主题 ${idx + 1}`;
  const id = String(raw.id || '').trim().slice(0, 48) || `ct-${Date.now().toString(36)}-${idx}`;
  const th = raw.theme === 'light' || raw.theme === 'dark' ? raw.theme : 'auto';
  const pal = String(raw.palette || 'default').trim() || 'default';
  const cu = sanitizeCustomWallpaperUrl(raw.customUrl || '');
  const wp = normalizeWallpaperId(raw.wallpaper || 'none', cu);
  return {
    id,
    name: nm,
    theme: th,
    palette: pal,
    listStyle: normalizeListStyle(raw.listStyle),
    layout: normalizeLayoutPref(raw.layout),
    glass: raw.glass !== false,
    glassLevel: normalizeGlassLevel(raw.glassLevel),
    wallpaper: wp,
    customUrl: wp === 'custom' ? cu : '',
    opacity: normalizeWallpaperOpacity(raw.opacity),
    blur: normalizeWallpaperBlurPx(raw.blur),
    radius: normalizeCardRadiusPx(raw.radius),
    surfaceAlpha: normalizeSurfaceAlpha(raw.surfaceAlpha),
    projectGap: normalizeProjectGapPx(raw.projectGap),
    brightnessMode: normalizeBrightnessMode(raw.brightnessMode),
    brightnessDelta: normalizeBrightnessDelta(raw.brightnessDelta),
    brightnessFixed: normalizeBrightnessFixed(raw.brightnessFixed),
    brightnessDarkOnly: normalizeBrightnessDarkOnly(raw.brightnessDarkOnly),
    composerFooter: normalizeComposerFooter(raw.composerFooter),
    maxAttachments: normalizeMaxAttachments(raw.maxAttachments),
  };
}

export function readCustomThemes() {
  try {
    const raw = safeReadLs(WALLPAPER_STORAGE_KEYS.customThemes, '');
    if (!raw) return [];
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    const out = [];
    const seen = new Set();
    for (let i = 0; i < arr.length && out.length < MAX_CUSTOM_THEMES; i += 1) {
      const t = normalizeCustomTheme(arr[i], out.length);
      if (t && !seen.has(t.id)) {
        seen.add(t.id);
        out.push(t);
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function backfillCustomThemes(currentSnapshot = {}) {
  try {
    const rawStr = safeReadLs(WALLPAPER_STORAGE_KEYS.customThemes, '');
    if (!rawStr) return { list: [], changed: false };
    const arr = JSON.parse(rawStr);
    if (!Array.isArray(arr)) return { list: [], changed: false };
    const snap = currentSnapshot && typeof currentSnapshot === 'object' ? currentSnapshot : {};
    const snapFooter = normalizeComposerFooter(snap.composerFooter ?? snap.composerFooterVis);
    const snapValues = {
      theme: snap.theme ?? snap.themePref,
      palette: snap.palette ?? snap.palettePref,
      listStyle: snap.listStyle ?? snap.sidebarGroupBy,
      layout: snap.layout ?? snap.layoutPref,
      glass: snap.glass ?? snap.liquidGlassPref,
      glassLevel: snap.glassLevel ?? snap.liquidGlassLevel,
      wallpaper: snap.wallpaper ?? snap.wallpaperId,
      opacity: snap.opacity ?? snap.wallpaperOpacity,
      blur: snap.blur ?? snap.wallpaperBlurPx,
      radius: snap.radius ?? snap.cardRadiusPx,
      surfaceAlpha: snap.surfaceAlpha,
      projectGap: snap.projectGap ?? snap.projectGapPx,
      brightnessMode: snap.brightnessMode,
      brightnessDelta: snap.brightnessDelta,
      brightnessFixed: snap.brightnessFixed,
      brightnessDarkOnly: snap.brightnessDarkOnly,
    };
    const out = [];
    const seen = new Set();
    let changed = false;
    for (let i = 0; i < arr.length && out.length < MAX_CUSTOM_THEMES; i += 1) {
      const raw = arr[i];
      if (!raw || typeof raw !== 'object') continue;
      const merged = { ...raw };
      for (const k of CUSTOM_THEME_SCALAR_KEYS) {
        if (!Object.prototype.hasOwnProperty.call(raw, k) || raw[k] === undefined || raw[k] === null) {
          if (snapValues[k] !== undefined) {
            merged[k] = snapValues[k];
            if (k === 'wallpaper' && snapValues[k] === 'custom' && (raw.customUrl === undefined || raw.customUrl === null)) {
              merged.customUrl = snap.customUrl ?? snap.wallpaperCustomUrl ?? '';
            }
          }
          changed = true;
        }
      }
      if (!raw.composerFooter || typeof raw.composerFooter !== 'object') {
        merged.composerFooter = { ...snapFooter };
        changed = true;
      } else {
        const cf = { ...raw.composerFooter };
        for (const sk of ['context', 'speed', 'quota']) {
          if (
            !Object.prototype.hasOwnProperty.call(raw.composerFooter, sk) ||
            raw.composerFooter[sk] === undefined ||
            raw.composerFooter[sk] === null
          ) {
            cf[sk] = snapFooter[sk];
            changed = true;
          }
        }
        merged.composerFooter = cf;
      }
      const norm = normalizeCustomTheme(merged, out.length);
      if (norm && !seen.has(norm.id)) {
        seen.add(norm.id);
        out.push(norm);
      }
    }
    if (changed) {
      safeWriteLs(WALLPAPER_STORAGE_KEYS.customThemes, out.length ? JSON.stringify(out) : '');
    }
    return { list: out, changed };
  } catch {
    return { list: readCustomThemes(), changed: false };
  }
}

export function saveCustomTheme(entry, existing = undefined) {
  const cur = Array.isArray(existing) ? existing.slice() : readCustomThemes();
  const baseName = String(entry?.name || '').trim().slice(0, 24) || `我的主题 ${cur.length + 1}`;
  const key = baseName.toLowerCase();
  const hitIdx = cur.findIndex((t) => (entry?.id && t.id === entry.id) || t.name.toLowerCase() === key);
  const norm = normalizeCustomTheme(
    { ...entry, name: baseName, id: hitIdx >= 0 ? cur[hitIdx].id : `ct-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}` },
    cur.length
  );
  if (!norm) return { ok: false, reason: 'invalid', list: cur };
  const next = hitIdx >= 0 ? cur.map((t, i) => (i === hitIdx ? norm : t)) : [norm, ...cur].slice(0, MAX_CUSTOM_THEMES);
  const saved = safeWriteLs(WALLPAPER_STORAGE_KEYS.customThemes, JSON.stringify(next));
  return saved ? { ok: true, theme: norm, list: next, updated: hitIdx >= 0 } : { ok: false, reason: 'quota', list: cur };
}

export function deleteCustomTheme(id, existing = undefined) {
  const cur = Array.isArray(existing) ? existing.slice() : readCustomThemes();
  const hit = cur.find((t) => t.id === id) || null;
  if (!hit) return { ok: false, removed: null, list: cur };
  const next = cur.filter((t) => t.id !== id);
  safeWriteLs(WALLPAPER_STORAGE_KEYS.customThemes, next.length ? JSON.stringify(next) : '');
  return { ok: true, removed: hit, list: next };
}

export function formatCustomThemeDesc(t) {
  const mode = normalizeBrightnessMode(t?.brightnessMode);
  const br =
    mode === 'delta'
      ? `·亮${formatBrightnessDelta(t?.brightnessDelta)}`
      : mode === 'fixed'
        ? `·亮${normalizeBrightnessFixed(t?.brightnessFixed)}%`
        : '';
  return `透${t.surfaceAlpha}%·圆${t.radius}${t.blur ? `·柔${t.blur}` : ''}${br}`;
}

export function readActiveCustomThemeId(list = undefined) {
  const raw = String(safeReadLs(WALLPAPER_STORAGE_KEYS.activeCustomTheme, '') || '').trim();
  if (!raw) return '';
  const themes = Array.isArray(list) ? list : readCustomThemes();
  return themes.some((t) => t.id === raw) ? raw : '';
}

export function writeActiveCustomThemeId(id) {
  const clean = String(id || '').trim();
  safeWriteLs(WALLPAPER_STORAGE_KEYS.activeCustomTheme, clean);
  return clean;
}

export function matchCustomTheme(s = {}, list = []) {
  const th = s.themePref === 'light' || s.themePref === 'dark' ? s.themePref : 'auto';
  const pal = String(s.palettePref || 'default');
  const ls = normalizeListStyle(s.listStyle ?? s.sidebarGroupBy);
  const ly = normalizeLayoutPref(s.layoutPref ?? s.layout);
  const gl = s.liquidGlassPref !== false;
  const gll = normalizeGlassLevel(s.liquidGlassLevel ?? s.glassLevel);
  const wp = String(s.wallpaperId || 'none');
  const cu = wp === 'custom' ? sanitizeCustomWallpaperUrl(s.wallpaperCustomUrl || '') : '';
  const op = normalizeWallpaperOpacity(s.wallpaperOpacity);
  const bl = normalizeWallpaperBlurPx(s.wallpaperBlurPx);
  const rd = normalizeCardRadiusPx(s.cardRadiusPx);
  const al = normalizeSurfaceAlpha(s.surfaceAlpha);
  const gp = normalizeProjectGapPx(s.projectGapPx);
  const bm = normalizeBrightnessMode(s.brightnessMode);
  const bd = normalizeBrightnessDelta(s.brightnessDelta);
  const bf = normalizeBrightnessFixed(s.brightnessFixed);
  const bdo = normalizeBrightnessDarkOnly(s.brightnessDarkOnly);
  const cf = normalizeComposerFooter(s.composerFooterVis ?? s.composerFooter);
  for (const t of Array.isArray(list) ? list : []) {
    const tcf = normalizeComposerFooter(t.composerFooter);
    if (
      t.theme === th &&
      t.palette === pal &&
      normalizeListStyle(t.listStyle) === ls &&
      normalizeLayoutPref(t.layout) === ly &&
      Boolean(t.glass) === gl &&
      normalizeGlassLevel(t.glassLevel) === gll &&
      t.wallpaper === wp &&
      (wp !== 'custom' || t.customUrl === cu) &&
      t.opacity === op &&
      t.blur === bl &&
      t.radius === rd &&
      t.surfaceAlpha === al &&
      t.projectGap === gp &&
      normalizeBrightnessMode(t.brightnessMode) === bm &&
      normalizeBrightnessDelta(t.brightnessDelta) === bd &&
      normalizeBrightnessFixed(t.brightnessFixed) === bf &&
      normalizeBrightnessDarkOnly(t.brightnessDarkOnly) === bdo &&
      tcf.context === cf.context &&
      tcf.speed === cf.speed &&
      tcf.quota === cf.quota
    ) {
      return t.id;
    }
  }
  return '';
}
