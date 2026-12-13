<!-- BEGIN maga-codex-rule -->
## MAGA Codex (`maga-codex`)

- **Opt-In / Policy Split**: Use `codex_review` or `codex_exec`/`codex_resume` on user request, Review Gate, or user-policy Pro split (mandatory `codex_quota` preflight). NEVER hijack `maga-fleet` (`scout`/`runner`/`worker`/`verifier`), UI/scaffolding, or host checks.
- **Isolation**: Load `codex-review`/`codex-exec` skill first; enforce `codexRelayAllowedRepos`, `codexExecEnabled`, linked worktree + `owned_files`, and local diff/test verification.
<!-- END maga-codex-rule -->
