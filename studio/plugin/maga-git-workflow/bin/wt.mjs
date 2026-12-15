#!/usr/bin/env node
/**
 * Universal MAGA Git Worktree CLI (`~/.gemini/config/plugins/maga-git-workflow/bin/wt.mjs`).
 * Works in ANY local Git repository without requiring repo-local npm scripts or config files.
 * Note: `policy` subcommand is strictly read-only; policy changes happen via MAGA Cockpit / Settings.
 */
import path from 'node:path';
import {
  createRepoWorktreeCore, printJson, getProtectedBranchesForRepo, listRepoWorktreesPorcelainAsync,
  normalizeRealPath, removeRepoWorktreeCore, resolveCommonGitDirAsync,
} from '../lib/worktree-core.mjs';
import { readWorkflowPolicy, resolveEffectiveProjectPolicy, resolveGitContext } from '../hooks/git-guard.mjs';

function parseArgs(argv) {
  const positional = [], flags = new Map();
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === '--delete-branch' || tok === '--force-active' || tok === '--json') {
      flags.set(tok, true);
    } else if ((tok === '--base' || tok === '--repo' || tok === '--cid') && i + 1 < argv.length) {
      flags.set(tok, argv[++i]);
    } else if (!tok.startsWith('-')) positional.push(tok);
  }
  return { positional, flags };
}

function report(result) {
  printJson(result, 2);
  if (!result.ok) process.exit(1);
}

async function main() {
  const [sub = 'list', ...rest] = process.argv.slice(2);
  const { positional, flags } = parseArgs(rest);
  const repoDir = path.resolve(flags.get('--repo') || process.cwd());

  if (sub === 'list') return report(await listRepoWorktreesPorcelainAsync(repoDir));
  if (sub === 'new' || sub === 'clean') {
    const [target] = positional;
    if (!target) {
      console.error(sub === 'new'
        ? 'Usage: node wt.mjs new <branch-or-slug> [--repo <dir>] [--base <branch>]'
        : 'Usage: node wt.mjs clean <branch-or-path> [--repo <dir>] [--delete-branch] [--force-active]');
      process.exit(1);
    }
    const listRes = await listRepoWorktreesPorcelainAsync(repoDir);
    if (!listRes.ok) return report(listRes);
    const mainEntry = listRes.worktrees.find(w => w.isMain) || listRes.worktrees[0];
    if (sub === 'new') {
      const gitCtx = await resolveCommonGitDirAsync(repoDir), policy = readWorkflowPolicy();
      const eff = gitCtx ? resolveEffectiveProjectPolicy(gitCtx, policy) : null;
      const branch = target.includes('/') ? { branch: target, allowGenericBranch: true } : { type: 'feat', slug: target };
      return report(await createRepoWorktreeCore(mainEntry, {
        ...branch, baseBranch: flags.get('--base') || '', commonDir: gitCtx?.commonDir || '',
        protectedBranches: eff ? Array.from(eff.protectedBranches) : null,
      }));
    }
    const targetNorm = normalizeRealPath(path.resolve(repoDir, target));
    const matched = listRes.worktrees.find(
      (w) =>
        w.branch === target || normalizeRealPath(w.realPath) === targetNorm ||
        normalizeRealPath(w.path) === targetNorm
    );
    const worktreePath = matched ? matched.realPath : target;
    const callerCid = String(flags.get('--cid') || process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
    const removed = await removeRepoWorktreeCore(mainEntry, listRes.worktrees, {
      worktreePath, deleteBranch: Boolean(flags.get('--delete-branch')),
      forceActive: Boolean(flags.get('--force-active')), callerCid, commonDir: listRes.commonDir,
    });
    return report(removed);
  }

  if (sub === 'policy') {
    const ctx = resolveGitContext(repoDir), policy = readWorkflowPolicy();
    if (!ctx) return report({ ok: false, error: 'not_git_repo', defaultMode: policy.defaultMode });
    const eff = resolveEffectiveProjectPolicy(ctx, policy);
    const prot = Array.from(getProtectedBranchesForRepo(ctx.commonDir, Array.from(eff.protectedBranches)));
    return report({
      ok: true, readOnly: true, repoRoot: ctx.mainRoot, commonDirKey: ctx.commonDirKey, branch: ctx.branch,
      isLinkedWorktree: ctx.isLinkedWorktree, mode: eff.mode, source: eff.source, protectedBranches: prot,
      blockForcePushProtected: eff.blockForcePushProtected,
      blockPushTags: eff.blockPushTags,
      note: 'Change per-project mode via AGY Studio Projects Cockpit or AGY Studio Settings UI.',
    });
  }

  console.error(`Unknown wt.mjs command: ${sub}. Expected list | new | clean | policy.`);
  process.exit(1);
}

main().catch((err) => {
  console.error(String(err?.message || err));
  process.exit(1);
});
