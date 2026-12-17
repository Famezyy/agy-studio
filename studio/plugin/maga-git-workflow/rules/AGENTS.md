<!-- BEGIN maga-git-workflow-rule -->
## MAGA Git Workflow
- In `protect-main` or `worktree-only` repos, route code edits/commits into a feature branch or sibling worktree using the repo's documented worktree command, `~/.gemini/config/plugins/maga-git-workflow/bin/wt.mjs`, or `git worktree add`.
- **Commit hygiene & linear history**: Use Conventional Commits (`<type>(<scope>): <summary>`, `<= 72` chars, plus a concise bullet body for multi-file changes). Before pushing `main` or tagging a release, inspect `origin/main..HEAD` and consolidate unpushed fixups, CI tweaks, and repeated `--no-ff` merge bubbles into clean linear logical commits (`--ff-only` or `--squash`; reserve `--no-ff` only for external contributor PRs). Never rewrite commits already pushed to remote.
<!-- END maga-git-workflow-rule -->
