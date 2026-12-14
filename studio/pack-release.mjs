#!/usr/bin/env node
/**
 * Release Packager for AGY Studio (`agy-studio`).
 * Pre-compiles browser bundles (`user/custom.js` + `studio/prebuilt/studio-entry.js`)
 * and emits zero-`npm-install` Release archives (`.tar.gz` for macOS, `.zip` for Windows)
 * + SHA-256 checksums under `dist/`.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyPathRecursiveSync, isDirectEntryExecution } from '../core/daemon/env.mjs';
import { createTarGzArchive } from './tar-gz.mjs';
import { buildHookCore } from './build-hooks.mjs';
import {
  PREBUILT_STUDIO_ENTRY,
  REMOTE_PWA_DIST,
  REPO_ROOT,
  buildRemotePwa,
  buildUserCustomJs,
  compileStudioCoreIife,
} from './build.mjs';

const __filename = fileURLToPath(import.meta.url);
const DIST_DIR = path.join(REPO_ROOT, 'dist');

const INCLUDE_FILES = [
  'package.json',
  'LICENSE',
  'README.md',
  'README.zh-CN.md',
  'INSTALL.md',
  'CHANGELOG.md',
  'install.mjs',
  'install.sh',
  'uninstall.sh',
  'install.ps1',
  'uninstall.ps1',
];

const INCLUDE_DIRS = [
  'core',
  'cli',
  'assets',
  'vendor',
  'studio',
  'user',
  'remote',
];

function parseCliOpts(argv) {
  let outDir = DIST_DIR;
  let versionOverride = '';
  let platform = 'macos';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out-dir' && argv[i + 1]) {
      outDir = path.resolve(argv[++i]);
    } else if (a === '--version' && argv[i + 1]) {
      versionOverride = argv[++i].replace(/^v/, '').trim();
    } else if (a === '--platform' && argv[i + 1]) {
      platform = String(argv[++i]).trim().toLowerCase();
    }
  }
  return { outDir, versionOverride, platform };
}

function createZipArchive(stageParent, rootName, archivePath) {
  if (process.platform === 'win32') {
    const srcExpr = path.join(stageParent, rootName).replace(/'/g, "''");
    const dstExpr = archivePath.replace(/'/g, "''");
    const psScript = [
      "$ErrorActionPreference = 'Stop'",
      'Add-Type -AssemblyName System.IO.Compression',
      'Add-Type -AssemblyName System.IO.Compression.FileSystem',
      `$dst = '${dstExpr}'`,
      'if (Test-Path -LiteralPath $dst) { Remove-Item -LiteralPath $dst -Force }',
      `[System.IO.Compression.ZipFile]::CreateFromDirectory('${srcExpr}', $dst, [System.IO.Compression.CompressionLevel]::Optimal, $true)`,
    ].join('; ');
    execFileSync('powershell', ['-NoProfile', '-Command', psScript], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return;
  }
  try {
    execFileSync('zip', ['-rq', archivePath, rootName], {
      cwd: stageParent,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return;
  } catch (err) {
    if (process.platform === 'darwin') {
      execFileSync('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', path.join(stageParent, rootName), archivePath], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return;
    }
    throw err;
  }
}

function stagePackageTree(stageRoot, hookBundles) {
  mkdirSync(stageRoot, { recursive: true });
  const normCmp = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const skipBuiltPaths = new Set([
    normCmp(path.dirname(PREBUILT_STUDIO_ENTRY)),
    normCmp(REMOTE_PWA_DIST),
    normCmp(path.join(REPO_ROOT, 'studio', 'daemon')),
    normCmp(path.join(REPO_ROOT, 'user', 'custom.js')),
  ]);

  for (const rel of INCLUDE_FILES) {
    const src = path.join(REPO_ROOT, rel);
    if (existsSync(src)) {
      copyPathRecursiveSync(src, path.join(stageRoot, rel));
    }
  }

  for (const dir of INCLUDE_DIRS) {
    const src = path.join(REPO_ROOT, dir);
    if (existsSync(src)) {
      copyPathRecursiveSync(src, path.join(stageRoot, dir), {
        filter: (srcPath) => {
          if (skipBuiltPaths.has(normCmp(srcPath)) || srcPath.endsWith('.gen.mjs')) {
            return false;
          }
          const base = path.basename(srcPath);
          if (base === '.DS_Store' || base.endsWith('.log') || base.endsWith('.tmp') || base.endsWith('.lock') || base.startsWith('.env')) {
            return false;
          }
          if (
            base === '.gradle' ||
            base === 'local.properties' ||
            base === 'android-latest.json' ||
            base === 'AGY-Studio-Remote.apk' ||
            base === 'android-release.jks' ||
            base.endsWith('.apk') ||
            base.endsWith('.jks') ||
            base.endsWith('.keystore') ||
            base.endsWith('.aab')
          ) {
            return false;
          }
          if (base === 'build' && srcPath.includes(`${path.sep}remote${path.sep}android${path.sep}`)) {
            return false;
          }
          if (
            base === 'studio-prefs.json' ||
            base === 'project-suggestions-config.json' ||
            base === 'gateway.pid' ||
            base === 'bridge.sock' ||
            base === 'audit.jsonl' ||
            base === 'pairing.json' ||
            base === 'devices.json' ||
            base === 'gateway-identity.json' ||
            base === 'device-last-seen.json'
          ) {
            return false;
          }
          return true;
        },
      });
    }
  }

  for (const rel of ['services/update-worker.mjs', 'stores/git-service.mjs', 'stores/transcript-store.mjs']) {
    if (!existsSync(path.join(stageRoot, 'core', 'daemon', rel))) throw new Error(`Missing daemon module: ${rel}`);
  }

  // Only ship declared outputs, even if a prior build left other bundles behind.
  for (const rel of hookBundles) {
    const destination = path.join(stageRoot, rel);
    mkdirSync(path.dirname(destination), { recursive: true });
    copyPathRecursiveSync(path.join(REPO_ROOT, rel), destination);
  }

  const installAgentDoc = path.join(REPO_ROOT, 'docs', 'INSTALL_AGENT.md');
  if (existsSync(installAgentDoc)) {
    mkdirSync(path.join(stageRoot, 'docs'), { recursive: true });
    copyPathRecursiveSync(installAgentDoc, path.join(stageRoot, 'docs', 'INSTALL_AGENT.md'));
  }
}

export function extractChangelogNotes(markdown, version) {
  const cleanVer = String(version || '').replace(/^v/i, '').trim();
  if (!cleanVer) return '';
  const sections = String(markdown || '').split(/^## \[/m);
  for (let i = 1; i < sections.length; i += 1) {
    const sec = sections[i];
    if (!sec.startsWith(`${cleanVer}]`)) continue;
    const nl = sec.indexOf('\n');
    if (nl < 0) return '';
    return sec.slice(nl + 1).trim();
  }
  return '';
}

export async function packRelease({
  outDir = DIST_DIR,
  stageDir = tmpdir(),
  versionOverride = '',
  platform = 'macos',
} = {}) {
  const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const version = versionOverride || String(pkg.version || '0.0.0').trim();
  const requested = String(platform || 'macos').toLowerCase();
  const targets = requested === 'all' ? ['macos', 'windows'] : [requested];
  for (const t of targets) {
    if (t !== 'macos' && t !== 'windows') {
      throw new Error(`Unsupported release platform '${t}'. Expected macos | windows | all.`);
    }
  }

  const hookBundles = await buildHookCore();

  // Pre-compile runtime & remote PWA bundles in memory / temp staging so end users do NOT need `npm install` or `esbuild`,
  //    and concurrent tests / pack runs never overwrite browser build outputs.
  const userBundle = await buildUserCustomJs({ writeToRepo: false, allowPrebuilt: false });
  const studioIife = await compileStudioCoreIife();
  mkdirSync(stageDir, { recursive: true });
  const remoteStageDir = mkdtempSync(path.join(stageDir, 'maga-remote-stage-'));
  const remoteDistTemp = path.join(remoteStageDir, 'dist');
  const artifacts = [];

  try {
    await buildRemotePwa({ outDir: remoteDistTemp, allowPrebuilt: false });
    mkdirSync(outDir, { recursive: true });

    for (const target of targets) {
      const rootName = `agy-studio-v${version}-${target}`;
      const archiveName = target === 'windows' ? `${rootName}.zip` : `${rootName}.tar.gz`;
      const archivePath = path.join(outDir, archiveName);
      const shaPath = `${archivePath}.sha256`;

      const stageParent = mkdtempSync(path.join(stageDir, 'maga-release-'));
      const stageRoot = path.join(stageParent, rootName);

      try {
        stagePackageTree(stageRoot, hookBundles);
        mkdirSync(path.join(stageRoot, 'user'), { recursive: true });
        writeFileSync(path.join(stageRoot, 'user', 'custom.js'), userBundle.code, 'utf8');
        copyPathRecursiveSync(remoteDistTemp, path.join(stageRoot, 'remote', 'pwa', 'dist'));
        const prebuiltEntry = path.join(stageRoot, 'studio', 'prebuilt', 'studio-entry.js');
        mkdirSync(path.dirname(prebuiltEntry), { recursive: true });
        writeFileSync(prebuiltEntry, `${studioIife}\n`, 'utf8');

        if (target === 'windows') {
          createZipArchive(stageParent, rootName, archivePath);
        } else {
          createTarGzArchive(stageParent, rootName, archivePath);
        }

        const buf = readFileSync(archivePath);
        const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
        writeFileSync(shaPath, `${sha256}  ${archiveName}\n`, 'utf8');

        artifacts.push({
          platform: target,
          archive: archivePath,
          sha256File: shaPath,
          sha256,
          bytes: statSync(archivePath).size,
        });
      } finally {
        rmSync(stageParent, { recursive: true, force: true });
      }
    }
  } finally {
    rmSync(remoteStageDir, { recursive: true, force: true });
  }

  const primary = artifacts[0];
  return {
    ok: true,
    version,
    platform: requested,
    archive: primary.archive,
    sha256File: primary.sha256File,
    sha256: primary.sha256,
    bytes: primary.bytes,
    artifacts,
  };
}

const isMain = isDirectEntryExecution(import.meta.url);

if (isMain) {
  const opts = parseCliOpts(process.argv.slice(2));
  const result = await packRelease(opts);
  console.log(JSON.stringify(result, null, 2));
}
