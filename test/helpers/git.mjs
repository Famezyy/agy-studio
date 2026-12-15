import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir } from './tmp.mjs';

export function makeTmpDir(t, prefix = 'agy-test-') {
  if (!t?.after || !prefix || /[\\/:]/.test(prefix)) throw new TypeError('Expected a test context and directory prefix');
  return makeTempDir(prefix, t);
}

/** Keep inherited worktree, index, hook and credential settings out of fixtures. */
export function git(cwd, args, { env = {}, input } = {}) {
  const inherited = Object.entries(process.env).filter(([key]) => !/^(GIT_|SSH_ASKPASS)/i.test(key));
  return execFileSync('git', args, {
    cwd, input, encoding: 'utf8', windowsHide: true,
    stdio: [input == null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    env: {
      ...Object.fromEntries(inherited), ...env,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '',
      GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never',
      GIT_EDITOR: ':', GIT_SEQUENCE_EDITOR: ':', GIT_MERGE_AUTOEDIT: 'no',
    },
  }).trim();
}

function initRepo(dir, { files = { 'README.md': '# Fixture\n' }, initialCommit = true, branch = 'main' }) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', branch]);
  git(dir, ['config', 'user.name', 'Fixture']);
  git(dir, ['config', 'user.email', 'fixture@example.invalid']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  for (const [name, contents] of Object.entries(files)) {
    if (!name || path.isAbsolute(name) || name.includes(':') || name.split(/[\\/]/).some(p => /^(\.\.|\.git)$/i.test(p))) {
      throw new Error(`Invalid fixture path: ${name}`);
    }
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  }
  if (initialCommit) {
    git(dir, ['add', '--all']);
    git(dir, ['commit', '--allow-empty', '-m', typeof initialCommit === 'string' ? initialCommit : 'init']);
  }
  return dir;
}

export function createTmpRepo(t, options = {}) {
  return initRepo(makeTmpDir(t, 'agy-repo-'), options);
}

export function createLinkedWorktreeRepo(t, { branch = 'feat/test', slug = 'repo-wt', files } = {}) {
  if (!slug || /[\\/:]/.test(slug) || slug === '.' || slug === '..') throw new Error('Invalid worktree slug');
  const root = makeTmpDir(t, 'agy-wt-');
  const mainDir = initRepo(path.join(root, 'repo-main'), { files });
  const wtDir = path.join(root, slug);
  git(mainDir, ['worktree', 'add', '-b', branch, wtDir]);
  return { root, mainDir, wtDir: fs.realpathSync.native(wtDir) };
}
