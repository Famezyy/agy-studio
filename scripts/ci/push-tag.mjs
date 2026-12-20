#!/usr/bin/env node
/**
 * Create (or verify) an annotated SemVer tag on HEAD and push both the current
 * branch and the tag to `origin`.
 *
 * Usage:
 *   npm run release:push -- v2.8.4
 *   npm run release:push -- 2.8.4
 *   npm run release:push -- --tag=v2.8.4
 */
import { execFileSync } from 'node:child_process';

const SEMVER_TAG_RE = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

function git(args, { inherit = false } = {}) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
  });
}

function parseTagArg(argv) {
  let raw = '';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--tag' || arg === '-t') {
      raw = argv[i + 1] || '';
      break;
    }
    if (arg.startsWith('--tag=')) {
      raw = arg.slice('--tag='.length);
      break;
    }
    if (!arg.startsWith('-')) {
      raw = arg;
      break;
    }
  }
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  return trimmed.startsWith('v') ? trimmed : `v${trimmed}`;
}

function main() {
  const tag = parseTagArg(process.argv.slice(2));
  if (!tag || !SEMVER_TAG_RE.test(tag)) {
    console.error('Usage: npm run release:push -- <vX.Y.Z|X.Y.Z>');
    process.exit(1);
  }

  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  if (!branch || branch === 'HEAD') {
    console.error('Refusing to push from a detached HEAD. Checkout a branch first.');
    process.exit(1);
  }

  const headSha = git(['rev-parse', 'HEAD']).trim();
  let existingTagSha = '';
  try {
    existingTagSha = git(['rev-parse', `${tag}^{commit}`]).trim();
  } catch {}

  if (!existingTagSha) {
    console.log(`[release:push] Creating annotated tag ${tag} at ${headSha.slice(0, 7)}...`);
    git(['tag', '-a', tag, '-m', `Release ${tag}`], { inherit: true });
  } else if (existingTagSha !== headSha) {
    console.error(
      `[release:push] Tag ${tag} already exists at ${existingTagSha.slice(0, 7)}, which does not match HEAD (${headSha.slice(0, 7)}).`
    );
    process.exit(1);
  } else {
    console.log(`[release:push] Tag ${tag} already points to HEAD (${headSha.slice(0, 7)}); reusing it.`);
  }

  console.log(`[release:push] Pushing ${branch} and ${tag} to origin...`);
  git(['push', 'origin', branch, tag], { inherit: true });
}

main();
