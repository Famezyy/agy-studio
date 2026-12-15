<!-- BEGIN maga-codex-rule -->
## MAGA Codex (`maga-codex`)

- **Routing**: Use `codex_exec`/`codex_resume` directly (internal `codexExecMinQuotaPct` floor replaces separate `codex_quota` pre-calls) for bounded, test-backed logic modules (`codexExecEnabled`, 1 writer/worktree); keep UI/glue/host checks in `maga-fleet`. Use `codex_review` on request or Review Gate.
- **Isolation**: Load skill once; enforce `codexRelayAllowedRepos`, worktree+`owned_files`, local tests.
- **Convergence**: `code_review` defaults `ephemeral: false` (R2+ Scope Lock); P2s in backlog; escalate to `review-opus` on resume-budget hit or `>=2` `REVISE`.
<!-- END maga-codex-rule -->
