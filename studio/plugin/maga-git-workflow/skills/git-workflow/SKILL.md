---
name: git-workflow
description: Zero-config parallel Git worktree & tiered branch protection workflow (`observe` | `protect-main` | `worktree-only`) across any Antigravity project using MAGA's universal `wt.mjs` CLI.
---

# MAGA Parallel Git Workflow (`git-workflow`)

Safely isolate concurrent tasks into sibling Git worktrees (`<repo>-wt/<slug>`) across **any** local Git repository without needing per-repo scripts or config files.

## Policy Tiers (Configured per project in MAGA Cockpit / Settings)
- **`observe`** *(default)*: Zero friction; blocks force-push to protected branches (`main`, `master`, `origin/HEAD`) and auto-tracks linked worktrees per conversation in MAGA UI.
- **`protect-main`**: Blocks direct file edits & `git commit` on protected branches while allowing feature branches or worktrees.
- **`worktree-only`**: Locks primary checkout to clean main branch; all changes occur inside `<repo>-wt/<slug>` worktrees.

## Quick Commands (Works in Any Git Repo)
```bash
WT="$HOME/.gemini/config/plugins/maga-git-workflow/bin/wt.mjs"

# Check effective policy (read-only) & existing worktrees
node "$WT" policy --repo "$(pwd)"
node "$WT" list --repo "$(pwd)"

# Create an isolated worktree (supports feat/<slug> or custom branch names)
node "$WT" new feat/my-task --repo "$(pwd)"

# After squashing/rebasing into clean Conventional Commits and landing via `git merge --ff-only <branch>` (or `--squash`), remove clean worktree + merged branch
node "$WT" clean feat/my-task --repo "$(pwd)" --delete-branch
# If clean is refused only because THIS session was just active there, re-run with --force-active
```

## Commit Hygiene & Pre-Push Consolidation
- **Conventional Commits**: Format headers as `<type>(<scope>): <imperative summary>` (`<= 72` chars) and add a brief 2–5 bullet body explaining what changed and why for multi-file or behavioral changes.
- **Linear Landing**: Rebase/squash follow-up fixups, review tweaks, and CI adjustments into their parent logical commit and land linearly via `git merge --ff-only` (or `git merge --squash`). Reserve `--no-ff` strictly for external contributor PRs whose authorship must be preserved.
- **Pre-Push & Pre-Release Gate**: Before `git push origin main` or tagging a release, inspect `git log --oneline origin/main..HEAD`, consolidate any unpushed fixups or repeated merge bubbles, and verify tree identity (`git diff <old-sha> HEAD`) — never rewrite commits already pushed to remote.

## Notes & Boundaries
- **Dependency handling**: When a repo contains `node_modules`, creating a worktree symlinks `node_modules` and writes `/node_modules` into untracked repo metadata (`.git/info/exclude`); Python/Rust/Go/LaTeX repos are left completely untouched.
- **Soft safety rail**: Client-side hooks prevent accidental local edits and force-pushes; keep remote server branch protection enabled on critical repositories.
- **Emergency escape hatches**: `MAGA_ALLOW_MAIN_COMMIT=1` (explicit commit on protected branch), `MAGA_ALLOW_PRIMARY_CHECKOUT=1` (e.g., `git bisect` on primary checkout), and `MAGA_ALLOW_LEASE_PUSH=1` (explicit user-approved `--force-with-lease` history consolidation on protected branches; never unlocks blind `--force`/`-f`/`+refspec` or branch deletion).
