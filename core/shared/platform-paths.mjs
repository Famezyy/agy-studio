/** Preserve the input path dialect even when probing Windows layouts on another OS. */
import path from 'node:path';

export function usesWinStylePath(p) {
  const s = String(p || '');
  return /^[A-Za-z]:[\\/]/.test(s) || s.includes('\\');
}

export function dirnameSameStyle(p) {
  return usesWinStylePath(p) ? path.win32.dirname(p) : path.dirname(p);
}

export function basenameSameStyle(p) {
  return usesWinStylePath(p) ? path.win32.basename(p) : path.basename(p);
}

export function joinSameStyle(base, ...segs) {
  return usesWinStylePath(base) ? path.win32.join(base, ...segs) : path.join(base, ...segs);
}

export function normalizeComparePath(p) {
  return String(p || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

export function normalizePosixRel(raw) {
  return String(raw || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
}
