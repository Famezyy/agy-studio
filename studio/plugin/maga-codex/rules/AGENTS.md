<!-- BEGIN maga-codex-rule -->
## MAGA Codex (`maga-codex`)

- **Opt-In**: `codex_review`/`codex_exec`/`codex_resume` on request, Review Gate, or Pro split (`codex_quota`); never hijack `maga-fleet`/UI/host checks.
- **Isolation**: Load `codex-review`/`codex-exec`; enforce `codexRelayAllowedRepos`, `codexExecEnabled`, worktree+`owned_files`, local tests.
- **Convergence**: `code_review` defaults resumable `ephemeral: false` (R2+ Scope Lock); P2s in backlog; stop patching, escalate to `review-opus` on resume-budget hit or `>= 2` consecutive `REVISE`.
<!-- END maga-codex-rule -->
