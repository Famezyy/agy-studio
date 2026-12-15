import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
export const REPO = fs.realpathSync.native(path.resolve(path.dirname(__filename), '..', '..'));

export function gitLsFiles(patterns = [], { includeDeleted = false, includeUntracked = false } = {}) {
  const paths = Array.isArray(patterns) ? patterns : [patterns];
  const flags = includeUntracked ? ['--cached', '--others', '--exclude-standard'] : [];
  const args = ['-C', REPO, 'ls-files', ...flags, ...paths];
  const out = execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  return out
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((rel) => Boolean(rel) && (includeDeleted || fs.existsSync(path.join(REPO, rel))));
}

export function readSrc(rel) {
  return fs.readFileSync(path.join(REPO, rel), 'utf8');
}
