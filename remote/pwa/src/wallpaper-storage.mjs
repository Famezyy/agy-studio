// Storage writes report quota errors so callers can keep the current theme on failure.

export const WALLPAPER_STORAGE_KEYS = Object.freeze({
  id: 'ui.wallpaper',
  tone: 'ui.wallpaperTone',
  opacity: 'ui.wallpaperOpacity',
  blur: 'ui.wallpaperBlur',
  radius: 'ui.cardRadius',
  surfaceAlpha: 'ui.surfaceAlpha',
  custom: 'ui.wallpaperCustom',
  projectGap: 'ui.projectGap',
  customThemes: 'ui.customThemes',
  activeCustomTheme: 'ui.activeCustomTheme',
  glassLevel: 'ui.liquidGlassLevel',
  brightnessMode: 'ui.brightnessMode',
  brightnessDelta: 'ui.brightnessDelta',
  brightnessFixed: 'ui.brightnessFixed',
  brightnessDarkOnly: 'ui.brightnessDarkOnly',
  maxAttachments: 'ui.maxAttachments',
});

export function safeReadLs(key, fallback = '') {
  try {
    const v = typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
    return v === null ? fallback : v;
  } catch {
    return fallback;
  }
}

export function safeWriteLs(key, value) {
  try {
    if (typeof localStorage === 'undefined') return false;
    if (!value) localStorage.removeItem(key);
    else localStorage.setItem(key, String(value));
    return true;
  } catch {
    return false;
  }
}
