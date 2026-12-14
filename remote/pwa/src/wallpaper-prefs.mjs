// Appearance tuning, native brightness and attachment preferences.
import { syncNativeAppBrightness } from './native-bridge.mjs';
import { DEFAULT_MAX_ATTACHMENTS, normalizeMaxAttachments } from './ui-helpers.mjs';
import { WALLPAPER_STORAGE_KEYS, safeReadLs, safeWriteLs } from './wallpaper-storage.mjs';

export const DEFAULT_GLASS_LEVEL = 'medium';
export const GLASS_LEVELS = Object.freeze([
  { id: 'low', label: '低', blurPx: 8, satPct: 125, hint: '低 · 8px 省电' },
  { id: 'medium', label: '中', blurPx: 16, satPct: 150, hint: '中 · 16px 均衡' },
  { id: 'high', label: '高', blurPx: 26, satPct: 170, hint: '高 · 26px 极致' },
]);
export const BRIGHTNESS_MODES = Object.freeze([
  { id: 'system', label: '跟随系统' },
  { id: 'delta', label: '跟随 + 偏移' },
  { id: 'fixed', label: '固定亮度' },
]);
export const DEFAULT_BRIGHTNESS_MODE = 'system';
export const DEFAULT_BRIGHTNESS_DELTA = 15;
export const MIN_BRIGHTNESS_DELTA = -30;
export const MAX_BRIGHTNESS_DELTA = 50;
export const DEFAULT_BRIGHTNESS_FIXED = 45;
export const MIN_BRIGHTNESS_FIXED = 5;
export const MAX_BRIGHTNESS_FIXED = 100;
export const DEFAULT_BRIGHTNESS_DARK_ONLY = true;

export const DEFAULT_PROJECT_GAP_PX = 6;
export const DEFAULT_WALLPAPER_BLUR_PX = 0;
export const MIN_WALLPAPER_BLUR_PX = 0;
export const MAX_WALLPAPER_BLUR_PX = 16;
export const DEFAULT_CARD_RADIUS_PX = 18;
export const MIN_CARD_RADIUS_PX = 10;
export const MAX_CARD_RADIUS_PX = 26;
export const DEFAULT_SURFACE_ALPHA = 64;
export const MIN_SURFACE_ALPHA = 12;
export const MAX_SURFACE_ALPHA = 95;

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (Number.isFinite(n) && val !== '' && val !== null && val !== undefined) {
    return Math.max(min, Math.min(max, Math.round(n)));
  }
  return fallback;
}

export function normalizeListStyle(raw) {
  return raw === 'project' || raw === 'recent' ? raw : 'auto';
}

export function normalizeLayoutPref(raw) {
  return raw === 'desktop' || raw === 'mobile' ? raw : 'auto';
}

export function normalizeBrightnessMode(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return s === 'delta' || s === 'fixed' ? s : DEFAULT_BRIGHTNESS_MODE;
}

export function normalizeBrightnessDelta(val) {
  return clampInt(val, MIN_BRIGHTNESS_DELTA, MAX_BRIGHTNESS_DELTA, DEFAULT_BRIGHTNESS_DELTA);
}

export function normalizeBrightnessFixed(val) {
  return clampInt(val, MIN_BRIGHTNESS_FIXED, MAX_BRIGHTNESS_FIXED, DEFAULT_BRIGHTNESS_FIXED);
}

export function normalizeBrightnessDarkOnly(val) {
  if (val === false || val === 'false' || val === '0' || val === 0) return false;
  return DEFAULT_BRIGHTNESS_DARK_ONLY;
}

export function formatBrightnessDelta(val) {
  const d = normalizeBrightnessDelta(val);
  return d > 0 ? `+${d}%` : `${d}%`;
}

export function resolveDarkTheme(themePref = 'auto') {
  if (themePref === 'dark') return true;
  if (themePref === 'light') return false;
  try {
    return Boolean(typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)')?.matches);
  } catch {
    return false;
  }
}

export function readInitialBrightnessPrefs() {
  const rawDelta = safeReadLs(WALLPAPER_STORAGE_KEYS.brightnessDelta, '');
  const rawFixed = safeReadLs(WALLPAPER_STORAGE_KEYS.brightnessFixed, '');
  const rawDarkOnly = safeReadLs(WALLPAPER_STORAGE_KEYS.brightnessDarkOnly, '');
  return {
    brightnessMode: normalizeBrightnessMode(safeReadLs(WALLPAPER_STORAGE_KEYS.brightnessMode, DEFAULT_BRIGHTNESS_MODE)),
    brightnessDelta: normalizeBrightnessDelta(rawDelta === '' ? DEFAULT_BRIGHTNESS_DELTA : Number(rawDelta)),
    brightnessFixed: normalizeBrightnessFixed(rawFixed === '' ? DEFAULT_BRIGHTNESS_FIXED : Number(rawFixed)),
    brightnessDarkOnly: rawDarkOnly === '' ? DEFAULT_BRIGHTNESS_DARK_ONLY : normalizeBrightnessDarkOnly(rawDarkOnly),
  };
}

export function writeBrightnessPrefs({ brightnessMode, brightnessDelta, brightnessFixed, brightnessDarkOnly } = {}) {
  if (brightnessMode !== undefined) safeWriteLs(WALLPAPER_STORAGE_KEYS.brightnessMode, normalizeBrightnessMode(brightnessMode));
  if (brightnessDelta !== undefined) safeWriteLs(WALLPAPER_STORAGE_KEYS.brightnessDelta, String(normalizeBrightnessDelta(brightnessDelta)));
  if (brightnessFixed !== undefined) safeWriteLs(WALLPAPER_STORAGE_KEYS.brightnessFixed, String(normalizeBrightnessFixed(brightnessFixed)));
  if (brightnessDarkOnly !== undefined) safeWriteLs(WALLPAPER_STORAGE_KEYS.brightnessDarkOnly, normalizeBrightnessDarkOnly(brightnessDarkOnly) ? 'true' : 'false');
}

export function applyBrightnessPrefs(prefs = {}, themePref = 'auto') {
  const mode = normalizeBrightnessMode(prefs.brightnessMode ?? prefs.mode);
  const delta = normalizeBrightnessDelta(prefs.brightnessDelta ?? prefs.delta);
  const fixed = normalizeBrightnessFixed(prefs.brightnessFixed ?? prefs.fixed);
  const darkOnly = normalizeBrightnessDarkOnly(prefs.brightnessDarkOnly ?? prefs.darkOnly);
  const isDark = typeof prefs.isDark === 'boolean' ? prefs.isDark : resolveDarkTheme(themePref);
  syncNativeAppBrightness({ mode, delta, fixed, darkOnly, isDark });
  return { brightnessMode: mode, brightnessDelta: delta, brightnessFixed: fixed, brightnessDarkOnly: darkOnly };
}

export function readMaxAttachments() {
  const raw = safeReadLs(WALLPAPER_STORAGE_KEYS.maxAttachments, '');
  return normalizeMaxAttachments(raw === '' ? DEFAULT_MAX_ATTACHMENTS : Number(raw));
}

export function writeMaxAttachments(val) {
  const norm = normalizeMaxAttachments(val);
  safeWriteLs(WALLPAPER_STORAGE_KEYS.maxAttachments, String(norm));
  return norm;
}

export function normalizeComposerFooter(raw) {
  const o = raw && typeof raw === 'object' ? raw : {};
  return {
    context: o.context !== false,
    speed: o.speed !== false,
    quota: o.quota !== false,
  };
}

export function normalizeWallpaperBlurPx(val) {
  return clampInt(val, MIN_WALLPAPER_BLUR_PX, MAX_WALLPAPER_BLUR_PX, DEFAULT_WALLPAPER_BLUR_PX);
}

export function normalizeCardRadiusPx(val) {
  return clampInt(val, MIN_CARD_RADIUS_PX, MAX_CARD_RADIUS_PX, DEFAULT_CARD_RADIUS_PX);
}

export function normalizeSurfaceAlpha(val) {
  return clampInt(val, MIN_SURFACE_ALPHA, MAX_SURFACE_ALPHA, DEFAULT_SURFACE_ALPHA);
}

export function normalizeProjectGapPx(gap) {
  const n = Number(gap);
  if (Number.isFinite(n) && gap !== '' && gap !== null && gap !== undefined) {
    return Math.max(0, Math.min(20, Math.round(n)));
  }
  return DEFAULT_PROJECT_GAP_PX;
}

export function readInitialAppearanceTuning() {
  const rawGap = safeReadLs(WALLPAPER_STORAGE_KEYS.projectGap, '');
  const rawBlur = safeReadLs(WALLPAPER_STORAGE_KEYS.blur, '');
  const rawRadius = safeReadLs(WALLPAPER_STORAGE_KEYS.radius, '');
  const rawAlpha = safeReadLs(WALLPAPER_STORAGE_KEYS.surfaceAlpha, '');
  return {
    projectGapPx: normalizeProjectGapPx(rawGap === '' ? DEFAULT_PROJECT_GAP_PX : Number(rawGap)),
    wallpaperBlurPx: normalizeWallpaperBlurPx(rawBlur === '' ? DEFAULT_WALLPAPER_BLUR_PX : Number(rawBlur)),
    cardRadiusPx: normalizeCardRadiusPx(rawRadius === '' ? DEFAULT_CARD_RADIUS_PX : Number(rawRadius)),
    surfaceAlpha: normalizeSurfaceAlpha(rawAlpha === '' ? DEFAULT_SURFACE_ALPHA : Number(rawAlpha)),
  };
}

export function writeAppearanceTuning({ wallpaperBlurPx, cardRadiusPx, surfaceAlpha, projectGapPx } = {}) {
  if (wallpaperBlurPx !== undefined) safeWriteLs(WALLPAPER_STORAGE_KEYS.blur, String(normalizeWallpaperBlurPx(wallpaperBlurPx)));
  if (cardRadiusPx !== undefined) safeWriteLs(WALLPAPER_STORAGE_KEYS.radius, String(normalizeCardRadiusPx(cardRadiusPx)));
  if (surfaceAlpha !== undefined) safeWriteLs(WALLPAPER_STORAGE_KEYS.surfaceAlpha, String(normalizeSurfaceAlpha(surfaceAlpha)));
  if (projectGapPx !== undefined) safeWriteLs(WALLPAPER_STORAGE_KEYS.projectGap, String(normalizeProjectGapPx(projectGapPx)));
}

export function applyAppearanceTuning({ wallpaperBlurPx, cardRadiusPx, surfaceAlpha, projectGapPx } = {}) {
  const out = {};
  const style = typeof document !== 'undefined' ? document.documentElement?.style : null;
  if (wallpaperBlurPx !== undefined) {
    const b = normalizeWallpaperBlurPx(wallpaperBlurPx);
    out.wallpaperBlurPx = b;
    if (style) {
      style.setProperty('--wp-blur', `${b}px`);
      style.setProperty('--wp-scale', b > 0 ? '1.07' : '1');
    }
  }
  if (cardRadiusPx !== undefined) {
    const r = normalizeCardRadiusPx(cardRadiusPx);
    out.cardRadiusPx = r;
    if (style) style.setProperty('--rc-card-r', `${r}px`);
  }
  if (surfaceAlpha !== undefined) {
    const a = normalizeSurfaceAlpha(surfaceAlpha);
    out.surfaceAlpha = a;
    if (style) style.setProperty('--rc-glass-a', String(a / 100));
  }
  if (projectGapPx !== undefined) {
    const g = normalizeProjectGapPx(projectGapPx);
    out.projectGapPx = g;
    if (style) style.setProperty('--rc-proj-gap', `${g}px`);
  }
  return out;
}

export function readInitialProjectGap() {
  return readInitialAppearanceTuning().projectGapPx;
}

export function writeProjectGap(gap) {
  const norm = normalizeProjectGapPx(gap);
  writeAppearanceTuning({ projectGapPx: norm });
  return norm;
}

export function applyProjectGapPref(gap) {
  return applyAppearanceTuning({ projectGapPx: gap }).projectGapPx;
}

export function normalizeGlassLevel(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return s === 'low' || s === 'high' ? s : DEFAULT_GLASS_LEVEL;
}

export function readLiquidGlassLevel() {
  return normalizeGlassLevel(safeReadLs(WALLPAPER_STORAGE_KEYS.glassLevel, DEFAULT_GLASS_LEVEL));
}

export function writeLiquidGlassLevel(level) {
  const norm = normalizeGlassLevel(level);
  safeWriteLs(WALLPAPER_STORAGE_KEYS.glassLevel, norm);
  return norm;
}

export function applyLiquidGlassLevel(level) {
  const norm = normalizeGlassLevel(level);
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.setAttribute('data-glass-level', norm);
  }
  return norm;
}
