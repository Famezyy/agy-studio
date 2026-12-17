---
name: codex-review
description: Read-only cross-family code review and design analysis via local OpenAI Codex CLI (`codex_review`) with relay repo allowlist and orphan-proof cleanup.
---

# MAGA Codex Review (`codex-review`)

Run an independent, read-only cross-family backend code review via the `maga-codex` MCP tools (`codex_status`, `codex_review`, `codex_cancel`).

## When to Use (Proactive Cross-Family Review)
- Proactively invoke `codex_review` before landing material non-UI code diffs authored by another model family, when Codex is selected as the Review Gate reviewer, or on explicit user request (review policy stays independent of write permission `codexExecEnabled`).
- **Best-fit scope**: backend logic, concurrency, state machines, security boundaries, and narrow code/math fact-checks.
- **Avoid**: trivial edits, UI/style nits, open-ended strategy/ideation, or demanding production-level defensive hardening on exploratory, prototype, or one-off experiment scripts.
- **NEVER** substitute `codex_review` for routine `maga-fleet` delegation (`scout`, `runner`, `worker`).

## Author != Reviewer, Signal Filter & Plain-Language Translation
- Treat Codex findings as an external peer review, never as ground truth.
- **Parent Signal Filter & Plain-Language Translation**: never paste raw Codex jargon verbatim to the user; filter out speculative or pedantic P2s, verify cited `file:line` sources and run relevant local tests first, and present plain-language practical impact.
- Codex runs under `--sandbox read-only` (resumable `ephemeral: false` by default for `code_review`; `--ephemeral` by default for `analysis`) and cannot edit workspace files.
- **Residual read risk**: `--sandbox read-only` blocks writes only (it can still read files outside `cwd` at the OS level), so the relay repo allowlist and cwd-contained `files` scoping remain essential.

## Workflow
1. **Diagnostic Preflight (`codex_status`, only on gate/relay/freshness failures)**:
   - Dispatch `codex_review` directly without a pre-call to `codex_status`. Use `codex_status({ cwd })` only when diagnosing a failed gate, CLI availability, `isThirdPartyRelay` / `repo_access`, or stale MCP server checks.
   - If `isThirdPartyRelay` is `true` and `repo_access.allowed` is `false` (`relay_repo_not_allowlisted`), stop and surface the exact denied repo path and active relay to the user: add that repo path to `codexRelayAllowedRepos` in AGY Studio Settings (or `AGY_CODEX_ALLOWED_REPOS`), or switch `~/.codex/config.toml` to an official OpenAI direct endpoint.
   - **Never** expect unlisted repos or unrelated local paths to be auto-allowed on third-party relays.
2. **Dispatch (`codex_review`)**:
   - Provide `cwd` (exact worktree/repo root), focused `prompt` (diff scope, invariants, suspected risks — never secrets), optional `diff_base` (git ref for automatic compact diff injection, defaulting to `HEAD` in `code_review`; pass `"none"` to disable), optional `files` list, optional `mode`, and optional `model` / `reasoning_effort` (`low` | `medium` | `high` | `xhigh` | `max`) / `timeout_sec`.
   - **Execution Discipline & Compact Diff Injection**: `code_review` automatically pre-injects a bounded (`<= 25KB`), redacted compact `git diff -U3` (with omitted/binary/untracked manifest) and checks pre- vs post-review worktree fingerprints (returning `HOLD` with `receipt_credited: false` if the worktree drifts mid-review). Both `code_review` and `analysis` forbid running tests, builds, or inline JSDOM/probe scripts and budget read-only shell inspections (`<= 5` batched commands, `<= 2` on R2+).
   - **Modes & Severity-to-Verdict Rules**:
     - `mode: "code_review"` (default): pragmatic backend code audit returning `verdict` (`APPROVE` | `REVISE` | `HOLD`), plain-language `summary`, up to 5 concrete `findings` (`P0`–`P2` with `line_range`, `failure_scenario`, `minimal_fix`), observed+reported `commands_run`, `git_stat`, `usage`, and `estimated_cost_usd`. `APPROVE` is required when 0 reproducible blocking P0/P1 defects exist (verified P2-only nits MUST return `APPROVE`, never `REVISE`); `REVISE` is reserved strictly for reproducible P0/P1 blockers; `HOLD` signals missing material evidence.
     - `mode: "analysis"`: materiality-first architecture, design, or experiment fact-check returning `verdict` (`ALIGN` | `CHALLENGE` | `REVISE`), plain-language `summary`, `verified_evidence` (`[{ claim, source, finding }]`), `recommendations`, up to 3 material `open_risks`, observed+reported `commands_run`, `git_stat`, `usage`, and `estimated_cost_usd`. Supporting the main direction with minor caveats/open risks returns `ALIGN` (with `open_risks`), not automatic `REVISE`.
   - **Read-Only Session Continuity, R2+ Scope Lock & Convergence / Escalation Cap**:
     - `mode: "code_review"` defaults to `ephemeral: false` (omitting `--ephemeral` and returning a server-bound `session_id` so R2+ Scope Lock activates automatically on Turn 2+); pass `ephemeral: true` only for one-off throwaway reviews. `mode: "analysis"` defaults to `ephemeral: true`; pass `ephemeral: false` on Turn 1 when planning a follow-up analysis turn.
     - On Turn 2+, pass that `session_id` with the matching `cwd`, `mode`, and provider to continue strictly under `--sandbox read-only`. Resuming fails closed on unknown IDs, cross-mode (`exec` / `code_review` / `analysis`), cross-cwd, or cross-provider mismatches.
     - **R2+ Scope Lock (`code_review`)**: resumed `code_review` turns are locked strictly to verifying original P0/P1 findings, the supplied fix delta, and direct regressions (stopping with `APPROVE` once blockers clear; no widening to unrelated 2nd-order P2 edges). Broader follow-up questions remain allowed in `mode: "analysis"`.
     - **Convergence & Escalation Cap**: `codex_review` enforces a max of **2 resume rounds** per `session_id` (no gross-token cap), failing closed with `codex_resume_budget_exceeded` and `escalate: "review-opus"`. Stop patching and escalate the concise `file:line` delta to `review-opus` whenever resume rounds are exhausted OR after `>= 2` consecutive `REVISE` verdicts on the same state cluster/diff — never restart an unbounded fresh ephemeral review loop.
     - **Loop Hygiene**: log verified P2 findings to a follow-up backlog without fixing them mid-loop; forbid mid-loop refactors unrelated to cited P0/P1 blockers; run only targeted affected test files between review rounds and reserve full-suite runs for pre-land verification.
   - **Diagnostics, Output Compaction & Error Signals**:
     - Non-mutating `verdict_warnings` flag mismatches or cap overruns (`contradictory_revise_no_blockers`, `contradictory_approve_with_blockers`, `findings_count_exceeded`, `open_risks_count_exceeded`) without altering `verdict`.
     - Oversized results (`> 3500` chars or `> 5` findings) persist the redacted full JSON sidecar at `report_path` first (falling back to the complete inline result if sidecar write fails) and return a severity-ordered (`P0 > P1 > P2`) trimmed summary with `truncated: true`, never hiding P0/P1 blockers and counting trimmed P2s in `omitted_findings_count`.
     - Rate-limit / usage-limit CLI failures return `error: "codex_quota_exhausted"` (with optional `retry_hint`).
   - Returned `commands_run` is authoritative from redacted CLI-observed executions (separating any unobserved model self-reports into `commands_reported_unobserved`, and falling back to redacted self-reports only when no CLI commands were observed).
3. **Abort (`codex_cancel`)**:
   - Call `codex_cancel` (`{ job_id }` or `{ job_id: "all" }`) if a review becomes obsolete or hangs; process groups are terminated cleanly.
