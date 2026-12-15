#!/usr/bin/env node
/**
 * Fast pre-release metadata validator & SemVer synchronizer (`scripts/ci/release-check.mjs`).
 * Validates all 6 version slots across root + docs-site manifests & lockfiles, CHANGELOG notes,
 * and documented host baseline alignment before running expensive full test suites.
 *
 * Usage:
 *   node scripts/ci/release-check.mjs [--tag vX.Y.Z] [--allow-unreleased]
 *   node scripts/ci/release-check.mjs --set-version X.Y.Z
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDirectEntryExecution } from '../../core/daemon/env.mjs';
import { VERIFIED_HOST_BASELINES } from '../../studio/host/contracts.mjs';
import { extractChangelogNotes } from '../../studio/pack-release.mjs';

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), '..', '..');

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

const VERSION_FILES = Object.freeze([
  { rel: 'package.json', lockfile: false },
  { rel: 'package-lock.json', lockfile: true },
  { rel: 'docs-site/package.json', lockfile: false },
  { rel: 'docs-site/package-lock.json', lockfile: true },
]);

const HOST_BASELINE_DOCS = Object.freeze([
  'README.md',
  'README.zh-CN.md',
  'docs-site/index.md',
  'docs-site/zh/index.md',
]);

function readJsonFile(absPath) {
  return JSON.parse(fs.readFileSync(absPath, 'utf8'));
}

export function setReleaseVersion(rawVersion, { repoRoot = REPO_ROOT } = {}) {
  const version = String(rawVersion || '').replace(/^v/i, '').trim();
  if (!SEMVER_RE.test(version)) {
    throw new Error(`Invalid SemVer version '${rawVersion}'`);
  }
  const updated = [];
  for (const item of VERSION_FILES) {
    const abs = path.join(repoRoot, item.rel);
    if (!fs.existsSync(abs)) {
      throw new Error(`Missing version file: ${item.rel}`);
    }
    const parsed = readJsonFile(abs);
    let dirty = false;
    if (parsed.version !== version) {
      parsed.version = version;
      dirty = true;
    }
    if (item.lockfile && parsed.packages && typeof parsed.packages[''] === 'object') {
      if (parsed.packages[''].version !== version) {
        parsed.packages[''].version = version;
        dirty = true;
      }
    }
    if (dirty) {
      fs.writeFileSync(abs, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
      updated.push(item.rel);
    }
  }
  return { ok: true, version, updated };
}

export function checkReleaseMetadata({
  repoRoot = REPO_ROOT,
  expectedVersion = '',
  requireChangelog = true,
  checkHostBaselineDocs = true,
  hostBaselineVersion = VERIFIED_HOST_BASELINES.latestVerifiedVersion,
} = {}) {
  const errors = [];
  const versions = {};
  const cleanExpected = String(expectedVersion || '').replace(/^v/i, '').trim();
  if (cleanExpected && !SEMVER_RE.test(cleanExpected)) {
    errors.push(`Invalid expected version '${expectedVersion}'`);
  }

  let rootVersion = '';
  for (const item of VERSION_FILES) {
    const abs = path.join(repoRoot, item.rel);
    if (!fs.existsSync(abs)) {
      errors.push(`Missing required manifest/lockfile: ${item.rel}`);
      continue;
    }
    let parsed;
    try {
      parsed = readJsonFile(abs);
    } catch (err) {
      errors.push(`Invalid JSON in ${item.rel}: ${err?.message || err}`);
      continue;
    }
    const topVer = String(parsed.version || '').trim();
    versions[item.rel] = topVer;
    if (item.rel === 'package.json') rootVersion = topVer;
    if (!SEMVER_RE.test(topVer)) {
      errors.push(`Invalid SemVer in ${item.rel}.version: '${topVer}'`);
    }
    if (item.lockfile) {
      const rootPkgVer = String(parsed.packages?.['']?.version || '').trim();
      versions[`${item.rel}#packages['']`] = rootPkgVer;
      if (rootPkgVer !== topVer) {
        errors.push(`${item.rel} packages[''].version ('${rootPkgVer}') !== version ('${topVer}')`);
      }
    }
  }

  const targetVer = cleanExpected || rootVersion;
  if (targetVer) {
    for (const [slot, val] of Object.entries(versions)) {
      if (val !== targetVer) {
        errors.push(`Version mismatch in ${slot}: got '${val}', expected '${targetVer}'`);
      }
    }
  }

  let changelogHasNotes = false;
  if (requireChangelog && targetVer) {
    const changelogPath = path.join(repoRoot, 'CHANGELOG.md');
    if (!fs.existsSync(changelogPath)) {
      errors.push('Missing CHANGELOG.md');
    } else {
      const notes = extractChangelogNotes(fs.readFileSync(changelogPath, 'utf8'), targetVer);
      changelogHasNotes = Boolean(notes && notes.trim());
      if (!changelogHasNotes) {
        errors.push(`CHANGELOG.md missing non-empty section '## [${targetVer}]'`);
      }
    }
  }

  if (checkHostBaselineDocs && hostBaselineVersion) {
    for (const rel of HOST_BASELINE_DOCS) {
      const abs = path.join(repoRoot, rel);
      if (!fs.existsSync(abs)) continue;
      const text = fs.readFileSync(abs, 'utf8');
      if (!text.includes(hostBaselineVersion)) {
        errors.push(`${rel} does not mention latest verified host baseline '${hostBaselineVersion}'`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    version: targetVer,
    versions,
    changelogHasNotes,
    hostBaselineVersion,
    errors,
  };
}

if (isDirectEntryExecution(import.meta.url)) {
  const args = process.argv.slice(2);
  let setVersion = '';
  let expectedVersion = '';
  let requireChangelog = true;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--set-version' && args[i + 1]) setVersion = args[++i];
    else if ((args[i] === '--tag' || args[i] === '--version') && args[i + 1]) expectedVersion = args[++i];
    else if (args[i] === '--allow-unreleased') requireChangelog = false;
  }

  if (setVersion) {
    const res = setReleaseVersion(setVersion);
    console.log(JSON.stringify(res));
    process.exit(0);
  }

  const res = checkReleaseMetadata({ expectedVersion, requireChangelog });
  console.log(JSON.stringify(res));
  if (!res.ok) {
    for (const err of res.errors) console.error(`[release-check] ${err}`);
    process.exit(1);
  }
}
