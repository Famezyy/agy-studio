/** Preserve the input path dialect even when probing Windows layouts on another OS. */
import fs from 'node:fs';
import os from 'node:os';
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

export function foldPathCase(resolved, platform = process.platform) {
  return platform === 'darwin' || platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function normalizePathForCompare(p, platform = process.platform) {
  const raw = String(p || '');
  if (!raw) return '';
  const resolved =
    platform === 'win32' && process.platform !== 'win32'
      ? path.win32.resolve(raw)
      : path.resolve(raw);
  return foldPathCase(resolved, platform);
}

export function resolveRealPathBestEffort(absPath, realpath = fs.realpathSync, fallback = (p) => p) {
  const resolved = path.resolve(String(absPath || ''));
  try {
    return realpath(resolved);
  } catch {}
  /* Walk up until an existing ancestor is found, then join the remaining suffix */
  const suffix = [];
  let cur = resolved;
  while (cur && cur !== path.dirname(cur)) {
    try {
      const realBase = realpath(cur);
      return suffix.length ? path.join(realBase, ...suffix.reverse()) : realBase;
    } catch {}
    suffix.push(path.basename(cur));
    cur = path.dirname(cur);
  }
  return fallback(resolved);
}

export function isPathInsideDir(parentDir, targetPath, { platform = process.platform } = {}) {
  const pathMod = platform === 'win32' && process.platform !== 'win32' ? path.win32 : path;
  const rel = pathMod.relative(
    normalizePathForCompare(parentDir, platform),
    normalizePathForCompare(targetPath, platform)
  );
  return Boolean(rel && !/^\.\.(?:[\\/]|$)/.test(rel) && !pathMod.isAbsolute(rel));
}

export function formatShortPath(absPath) {
  const s = String(absPath || '').trim();
  if (!s) return '';
  const home = os.homedir();
  if (home && (s === home || s.startsWith(`${home}${path.sep}`))) {
    return s === home ? '~' : `~${s.slice(home.length)}`;
  }
  return s;
}
