// Built-in and custom images, scrim opacity and the document background layer.
import { el } from './ui-helpers.mjs';
import { WALLPAPER_STORAGE_KEYS, safeReadLs, safeWriteLs } from './wallpaper-storage.mjs';

export const BUILTIN_WALLPAPERS = Object.freeze(
  [
    ['wp-01', '星夜霓虹', 'dark'],
    ['wp-02', '樱雨黄昏', 'both'],
    ['wp-03', '静谧书屋', 'dark'],
    ['wp-04', '澄澈海风', 'light'],
    ['wp-05', '紫藤月影', 'dark'],
    ['wp-06', '极光雪境', 'dark'],
    ['wp-07', '晨光花房', 'light'],
    ['wp-08', '绯红竹林', 'dark'],
    ['wp-09', '银河列车', 'dark'],
    ['wp-10', '琥珀咖啡馆', 'both'],
    ['wp-11', '雾紫晴光', 'light'],
  ].map(([id, name, mode]) => ({ id, name, src: `/wallpapers/${id}.jpg`, mode }))
);

export const WALLPAPER_TONES = Object.freeze([
  { id: 'vivid', label: '清透', opacity: 56 },
  { id: 'balanced', label: '均衡', opacity: 82 },
  { id: 'soft', label: '柔和护眼', opacity: 100 },
]);

export const MIN_WALLPAPER_OPACITY = 20;
export const MAX_WALLPAPER_OPACITY = 100;

const SAFE_DATA_IMG_RE = /^data:image\/(?:jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i;
const VALID_TONES = new Set(WALLPAPER_TONES.map((t) => t.id));
const TONE_TO_OPACITY = new Map(WALLPAPER_TONES.map((t) => [t.id, t.opacity]));
const BUILTIN_BY_ID = new Map(BUILTIN_WALLPAPERS.map((w) => [w.id, w]));

export function normalizeWallpaperTone(tone) {
  const t = String(tone || '').trim().toLowerCase();
  return VALID_TONES.has(t) ? t : 'balanced';
}

export function normalizeWallpaperOpacity(opacity, fallbackTone = 'balanced') {
  const n = Number(opacity);
  if (Number.isFinite(n) && opacity !== '' && opacity !== null && opacity !== undefined) {
    return Math.max(MIN_WALLPAPER_OPACITY, Math.min(MAX_WALLPAPER_OPACITY, Math.round(n)));
  }
  return TONE_TO_OPACITY.get(normalizeWallpaperTone(fallbackTone)) ?? 82;
}

export function matchWallpaperToneForOpacity(opacity) {
  const op = normalizeWallpaperOpacity(opacity);
  const hit = WALLPAPER_TONES.find((t) => t.opacity === op);
  return hit ? hit.id : '';
}

export function sanitizeCustomWallpaperUrl(url) {
  const s = String(url || '').trim();
  if (!s || s.length > 2_800_000) return '';
  return SAFE_DATA_IMG_RE.test(s) ? s : '';
}

export function normalizeWallpaperId(id, customUrl = '') {
  const v = String(id || '').trim();
  if (!v || v === 'none') return 'none';
  if (BUILTIN_BY_ID.has(v)) return v;
  if (v === 'custom' && sanitizeCustomWallpaperUrl(customUrl)) return 'custom';
  return 'none';
}

export function resolveWallpaperSrc(id, customUrl = '') {
  const normId = normalizeWallpaperId(id, customUrl);
  if (normId === 'none') return '';
  if (normId === 'custom') return sanitizeCustomWallpaperUrl(customUrl);
  return BUILTIN_BY_ID.get(normId)?.src || '';
}

export function getWallpaperSummaryLabel(id) {
  if (!id || id === 'none') return '默认背景';
  if (id === 'custom') return '自定义壁纸';
  return BUILTIN_BY_ID.get(id)?.name || '默认背景';
}

export function getWallpaperToneLabel(tone, opacity = undefined) {
  if (opacity !== undefined && opacity !== null) {
    const op = normalizeWallpaperOpacity(opacity, tone);
    const matched = matchWallpaperToneForOpacity(op);
    if (matched) return WALLPAPER_TONES.find((t) => t.id === matched)?.label || `${op}%`;
    return `自定义 ${op}%`;
  }
  const norm = normalizeWallpaperTone(tone);
  return WALLPAPER_TONES.find((t) => t.id === norm)?.label || '均衡';
}

export function readInitialWallpaperPrefs() {
  const customUrl = sanitizeCustomWallpaperUrl(safeReadLs(WALLPAPER_STORAGE_KEYS.custom, ''));
  const id = normalizeWallpaperId(safeReadLs(WALLPAPER_STORAGE_KEYS.id, 'none'), customUrl);
  const rawTone = safeReadLs(WALLPAPER_STORAGE_KEYS.tone, 'balanced');
  const rawOp = safeReadLs(WALLPAPER_STORAGE_KEYS.opacity, '');
  const opacity = normalizeWallpaperOpacity(rawOp === '' ? undefined : Number(rawOp), rawTone);
  const matchedTone = matchWallpaperToneForOpacity(opacity);
  return {
    wallpaperId: id,
    wallpaperTone: matchedTone || 'custom',
    wallpaperOpacity: opacity,
    wallpaperCustomUrl: customUrl,
  };
}

export function writeWallpaperPrefs({ id, tone, opacity, customUrl } = {}) {
  let ok = true;
  if (customUrl !== undefined) {
    const clean = sanitizeCustomWallpaperUrl(customUrl);
    if (customUrl && !clean) return false;
    ok = safeWriteLs(WALLPAPER_STORAGE_KEYS.custom, clean) && ok;
  }
  if (id !== undefined) {
    const effectiveCustom = customUrl !== undefined ? customUrl : safeReadLs(WALLPAPER_STORAGE_KEYS.custom, '');
    ok = safeWriteLs(WALLPAPER_STORAGE_KEYS.id, normalizeWallpaperId(id, effectiveCustom)) && ok;
  }
  if (opacity !== undefined) {
    const normOp = normalizeWallpaperOpacity(opacity, tone);
    const matched = matchWallpaperToneForOpacity(normOp);
    ok = safeWriteLs(WALLPAPER_STORAGE_KEYS.opacity, String(normOp)) && ok;
    ok = safeWriteLs(WALLPAPER_STORAGE_KEYS.tone, matched || 'custom') && ok;
  } else if (tone !== undefined) {
    const normTone = normalizeWallpaperTone(tone);
    const presetOp = TONE_TO_OPACITY.get(normTone) ?? 82;
    ok = safeWriteLs(WALLPAPER_STORAGE_KEYS.tone, normTone) && ok;
    ok = safeWriteLs(WALLPAPER_STORAGE_KEYS.opacity, String(presetOp)) && ok;
  }
  return ok;
}

export function applyWallpaperPrefs({ id = 'none', tone = 'balanced', opacity = undefined, customUrl = '' } = {}) {
  const normOp = normalizeWallpaperOpacity(opacity, tone);
  const matchedTone = matchWallpaperToneForOpacity(normOp);
  const effectiveTone = matchedTone || 'custom';
  const src = resolveWallpaperSrc(id, customUrl);
  const active = Boolean(src);
  if (typeof document === 'undefined') {
    return { active, id: active ? id : 'none', tone: effectiveTone, opacity: normOp, src };
  }
  const root = document.documentElement;
  root.setAttribute('data-wallpaper', active ? 'on' : 'off');
  root.setAttribute('data-wp-tone', effectiveTone);
  if (root.style) root.style.setProperty('--wp-op', String(normOp / 100));

  const body = document.body;
  if (!body) return { active, id: active ? id : 'none', tone: effectiveTone, opacity: normOp, src };

  let layer = document.getElementById('rc-wp-layer');
  if (!active) {
    if (layer) layer.remove();
    return { active: false, id: 'none', tone: effectiveTone, opacity: normOp, src: '' };
  }
  if (!layer) {
    layer = el(
      'div',
      { id: 'rc-wp-layer', className: 'rc-wp-layer', 'aria-hidden': 'true' },
      el('img', { className: 'rc-wp-img', alt: '' }),
      el('div', { className: 'rc-wp-scrim' })
    );
    body.insertBefore(layer, body.firstChild);
  }
  const img = layer.querySelector('.rc-wp-img');
  if (img && img.getAttribute('src') !== src) {
    img.setAttribute('src', src);
  }
  return { active: true, id: normalizeWallpaperId(id, customUrl), tone: effectiveTone, opacity: normOp, src };
}

export function compressCustomWallpaperFile(file, { maxEdge = 1080, quality = 0.8 } = {}) {
  return new Promise((resolve, reject) => {
    if (!file || typeof FileReader === 'undefined') {
      reject(new Error('当前环境不支持读取本地图片'));
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.onload = () => {
      const rawUrl = typeof reader.result === 'string' ? reader.result : '';
      if (!rawUrl.startsWith('data:image/')) {
        reject(new Error('请选择有效的图片文件'));
        return;
      }
      if (typeof Image === 'undefined' || typeof document === 'undefined') {
        resolve(rawUrl);
        return;
      }
      const img = new Image();
      img.onerror = () => reject(new Error('图片解码失败'));
      img.onload = () => {
        try {
          const w = img.naturalWidth || img.width || 1;
          const h = img.naturalHeight || img.height || 1;
          const scale = Math.min(1, maxEdge / Math.max(w, h));
          const tw = Math.max(1, Math.round(w * scale));
          const th = Math.max(1, Math.round(h * scale));
          const canvas = document.createElement('canvas');
          canvas.width = tw;
          canvas.height = th;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            resolve(rawUrl);
            return;
          }
          ctx.drawImage(img, 0, 0, tw, th);
          const out = canvas.toDataURL('image/jpeg', quality);
          resolve(out);
        } catch {
          resolve(rawUrl);
        }
      };
      img.src = rawUrl;
    };
    reader.readAsDataURL(file);
  });
}
