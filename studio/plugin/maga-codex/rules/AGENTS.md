<!-- BEGIN maga-codex-rule -->
## MAGA Codex (`maga-codex`)

- **Routing**: Proactively assign bounded, test-backed non-UI logic, surgical refactors, hard non-UI bug fixes, and self-contained backend/algorithm scripts to `codex_exec`/`codex_resume` upfront when `codexExecEnabled` (no `codex_quota`/`codex_status` pre-calls; built-in `codexExecMinQuotaPct` floor handles safety; 1 writer/worktree, up to 4 concurrent jobs across worktrees/reviews); keep UI, glue, and host checks in `maga-fleet`. Proactively run `codex_review` on material non-UI diffs authored by another model family (or on request / Review Gate).
- **Isolation**: Load skill once; enforce `codexRelayAllowedRepos`, worktree+`owned_files`, local tests.
- **Convergence**: `code_review` defaults `ephemeral: false` (R2+ Scope Lock); P2s in backlog; escalate to `review-opus` on resume-budget hit or `>=2` `REVISE`.
<!-- END maga-codex-rule -->
