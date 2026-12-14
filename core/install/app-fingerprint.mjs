/** Read-only Desktop discovery. No installer or daemon initialization. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { basenameSameStyle, dirnameSameStyle, joinSameStyle, normalizeComparePath } from '../shared/platform-paths.mjs';

const HOME = os.homedir();

export function getAntigravityAppFingerprint() {
  if (process.platform === 'darwin') {
    const plist = '/Applications/Antigravity.app/Contents/Info.plist';
    const asar = '/Applications/Antigravity.app/Contents/Resources/app.asar';
    let version = 'unknown';
    try {
      version = execFileSync('plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', plist], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore']
      }).trim();
    } catch {}
    let asarSig = 'missing';
    let changedAtMs = 0;
    try {
      const st = fs.statSync(asar);
      changedAtMs = Math.max(st.mtimeMs, st.ctimeMs);
      asarSig = `${st.size}:${Math.floor(st.mtimeMs)}`;
    } catch {}
    return { version, asarSig, changedAtMs, sig: `${version}|${asarSig}` };
  }
  if (process.platform === 'win32') {
    return getWinAntigravityFingerprint({ home: HOME });
  }
  return { version: 'unknown', asarSig: 'unknown', changedAtMs: 0, sig: process.platform };
}

/**
 * Disambiguate Antigravity Desktop 2.0 from Antigravity IDE (VS Code fork sharing `Antigravity.exe`).
 */
export function isAntigravityDesktopExe(exePath, { existsSync = fs.existsSync, env = process.env } = {}) {
  if (!exePath || typeof exePath !== 'string') return false;
  const override = env.AGY_APP_EXE || env.ANTI_CLAUDE_APP_EXE || '';
  if (override && normalizeComparePath(override) === normalizeComparePath(exePath)) {
    return true;
  }
  const dir = dirnameSameStyle(exePath);
  if (!dir || dir === exePath) return false;
  if (existsSync(joinSameStyle(dir, 'resources', 'app', 'product.json'))) return false;
  if (existsSync(joinSameStyle(dir, 'resources', 'app', 'out', 'vs'))) return false;
  return Boolean(existsSync(joinSameStyle(dir, 'resources', 'app.asar')));
}

function compareSquirrelVersionDesc(a, b) {
  const pa = String(a || '').replace(/^app-/i, '').split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '').replace(/^app-/i, '').split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i += 1) {
    const diff = (pb[i] || 0) - (pa[i] || 0);
    if (diff !== 0) return diff;
  }
  return String(b || '').localeCompare(String(a || ''));
}

export function findWinAntigravityDesktopExe({
  home = HOME,
  env = process.env,
  existsSync = fs.existsSync,
  readdirSync = fs.readdirSync,
} = {}) {
  const candidates = [];
  const override = env.AGY_APP_EXE || env.ANTI_CLAUDE_APP_EXE || '';
  if (override) candidates.push(override);

  const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const programFiles = env.ProgramFiles || env.PROGRAMFILES || 'C:\\Program Files';
  const programFilesX86 = env['ProgramFiles(x86)'] || env.PROGRAMFILES_X86 || 'C:\\Program Files (x86)';

  candidates.push(joinSameStyle(localAppData, 'Programs', 'Antigravity', 'Antigravity.exe'));

  const squirrelRoot = joinSameStyle(localAppData, 'Antigravity');
  try {
    if (existsSync(squirrelRoot)) {
      const entries = readdirSync(squirrelRoot, { withFileTypes: true });
      const appDirs = entries
        .filter((ent) => {
          const name = typeof ent === 'string' ? ent : ent?.name;
          const isDir = typeof ent === 'string' ? true : ent?.isDirectory?.();
          return Boolean(isDir && /^app-\d+/i.test(name));
        })
        .map((ent) => (typeof ent === 'string' ? ent : ent.name))
        .sort(compareSquirrelVersionDesc);
      for (const dirName of appDirs) {
        candidates.push(joinSameStyle(squirrelRoot, dirName, 'Antigravity.exe'));
      }
    }
  } catch {}

  candidates.push(
    joinSameStyle(programFiles, 'Antigravity', 'Antigravity.exe'),
    joinSameStyle(programFilesX86, 'Antigravity', 'Antigravity.exe')
  );

  for (const cand of candidates) {
    if (!cand) continue;
    try {
      if (existsSync(cand) && isAntigravityDesktopExe(cand, { existsSync, env })) {
        return cand;
      }
    } catch {}
  }
  return null;
}

/** Read `package.json`'s version directly from an Electron ASAR archive without spawning child processes. */
export function readVersionFromAsar(asarPath, { existsSync = fs.existsSync, readFileSync = fs.readFileSync } = {}) {
  if (!asarPath || !existsSync(asarPath)) return null;
  let fd = null;
  try {
    fd = fs.openSync(asarPath, 'r');
    const hdr = Buffer.alloc(16);
    if (fs.readSync(fd, hdr, 0, 16, 0) < 16) return null;
    if (hdr.readUInt32LE(0) !== 4) return null;
    const headerPickleSize = hdr.readUInt32LE(4);
    const headerJsonLen = hdr.readUInt32LE(12);
    if (
      headerPickleSize < 8 ||
      headerJsonLen <= 0 ||
      headerJsonLen > 32 * 1024 * 1024 ||
      headerJsonLen > headerPickleSize
    ) {
      return null;
    }
    const jsonBuf = Buffer.alloc(headerJsonLen);
    if (fs.readSync(fd, jsonBuf, 0, headerJsonLen, 16) < headerJsonLen) return null;
    const idx = JSON.parse(jsonBuf.toString('utf8'));
    const pkg = idx?.files?.['package.json'];
    if (!pkg || typeof pkg !== 'object') return null;

    if (pkg.unpacked === true) {
      const unpackedPkg = joinSameStyle(`${asarPath}.unpacked`, 'package.json');
      if (!existsSync(unpackedPkg)) return null;
      const parsed = JSON.parse(readFileSync(unpackedPkg, 'utf8'));
      const ver = typeof parsed?.version === 'string' ? parsed.version.trim() : '';
      return ver || null;
    }

    const pkgOffset = Number(pkg.offset);
    const pkgSize = Number(pkg.size);
    if (!Number.isFinite(pkgOffset) || pkgOffset < 0 || !Number.isFinite(pkgSize) || pkgSize <= 0 || pkgSize > 256 * 1024) {
      return null;
    }
    const pkgBuf = Buffer.alloc(pkgSize);
    if (fs.readSync(fd, pkgBuf, 0, pkgSize, 8 + headerPickleSize + pkgOffset) < pkgSize) return null;
    const parsed = JSON.parse(pkgBuf.toString('utf8'));
    const ver = typeof parsed?.version === 'string' ? parsed.version.trim() : '';
    return ver || null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

export function getWinAntigravityFingerprint(opts = {}) {
  const existsSync = opts.existsSync || fs.existsSync;
  const statSync = opts.statSync || fs.statSync;
  const readFileSync = opts.readFileSync || fs.readFileSync;
  const exePath = findWinAntigravityDesktopExe(opts);
  if (!exePath) {
    return { version: 'unknown', asarSig: 'missing', changedAtMs: 0, sig: 'win32', exePath: null };
  }
  const appDir = dirnameSameStyle(exePath);
  const asarPath = joinSameStyle(appDir, 'resources', 'app.asar');
  let asarSig = 'missing';
  let changedAtMs = 0;
  try {
    const st = statSync(asarPath);
    changedAtMs = Math.max(st.mtimeMs || 0, st.ctimeMs || 0);
    asarSig = `${st.size}:${Math.floor(st.mtimeMs || 0)}`;
  } catch {}

  let version = 'unknown';
  const parentName = basenameSameStyle(appDir);
  const squirrelMatch = parentName.match(/^app-(\d+\.\d+[^\s\\/]*)$/i);
  if (squirrelMatch) {
    version = squirrelMatch[1];
  } else {
    const updateYml = joinSameStyle(appDir, 'resources', 'app-update.yml');
    try {
      if (existsSync(updateYml)) {
        const raw = readFileSync(updateYml, 'utf8');
        const vm = raw.match(/^\s*version:\s*['"]?([^\s'"\r\n]+)['"]?/m);
        if (vm) version = vm[1].trim();
      }
    } catch {}
  }
  if (version === 'unknown' && existsSync(asarPath)) {
    const asarVer = readVersionFromAsar(asarPath, { existsSync, readFileSync });
    if (asarVer) version = asarVer;
  }
  return {
    version,
    asarSig,
    changedAtMs,
    sig: `${version}|${asarSig}`,
    exePath,
  };
}
