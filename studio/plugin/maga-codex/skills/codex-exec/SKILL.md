---
name: codex-exec
description: Proactive worktree-isolated coding execution (`codex_exec` / `codex_resume`) via local OpenAI Codex CLI under `--sandbox workspace-write`, explicit `owned_files` fencing, and post-run git delta audit.
---

# Codex Exec (`codex-exec`)

## Routing & Safety Boundaries

- **Use proactively** before editing whenever `codexExecEnabled` is active and a task is a bounded, test-backed non-UI implementation, surgical refactoring, hard non-UI debugging, or self-contained backend/algorithm/eval script — route by capability directly with no pre-call to `codex_quota` or `codex_status` and no arbitrary line-count cutoff.
- **Not for** routine scouting, scaffolding, UI/CSS work, multi-file glue, trivial edits, read-only review, or host-dependent verification. Keep those tasks with the parent or `maga-fleet`.
- **Hard gate.** Both `codex_exec` and `codex_resume` require `codexPluginEnabled: true` and `codexExecEnabled: true` in preferences or the existing `AGY_CODEX_EXEC_ENABLED=1` override. An explicit request cannot bypass a closed gate.
- **Single writer per worktree.** Never run Codex in parallel with a `worker` in the same checkout, even for disjoint files. Wait for the writer to finish on `worktree_busy`. The default global limit is four concurrent jobs across distinct worktrees or read-only reviews.
- Use a linked Git worktree on a feature branch. Detached HEAD, `main`, `master` and `release/*` are blocked. Third-party relays require explicit repository access through `codexRelayAllowedRepos`. Keep `--sandbox workspace-write` and `approval_policy="never"`.

## Dispatch & Built-In Quota Floor

Dispatch directly with `codex_exec` — no separate `codex_quota` pre-call is required.

1. **Built-in anti-half-edit floor.** For official endpoints, `codex_exec` automatically reads the fresh local quota snapshot and enforces `codexExecMinQuotaPct` (default `5%`; set `0%` in Settings or `AGY_CODEX_MIN_QUOTA_PCT=0` to disable; fail-soft when no fresh snapshot exists; skipped on third-party relays). Call `codex_quota` only when you need live quota telemetry or diagnostics.
2. **Dispatch.** Call `codex_exec` with the exact worktree root as `cwd`, non-empty `owned_files` and a focused `prompt`. Include relevant `file:line` references, reusable helpers, acceptance criteria and exact test commands. Use worktree-relative files or narrow trailing-`/` directory prefixes. New paths must stay inside the worktree without symlink escape.
3. **Trigger-based effort routing.** Pass `reasoning_effort: "medium"` for deterministic Spec-First TDD runs (failing tests already exist) and bounded refactors; keep `"high"` for concurrency, security, state machines, and ambiguous or hard debugging (`low` | `medium` | `high` | `xhigh` | `max`).
4. **Sandbox scratch & speed discipline.** `codex_exec` and `codex_resume` automatically provision a canonical scratch directory outside the worktree (`--add-dir`, `TMPDIR`/`TEMP`/`TMP`, `NODE_DISABLE_COMPILE_CACHE=1`, and macOS CLT Git `PATH`). Instruct one batched initial read, skip pre-edit baseline red-test re-runs when the parent already confirmed red, run one targeted test command after edits (plus `npm run build:hooks` if touching `core/shared/`), require an AC-to-test map in `verification`, and stop once green.
5. **Resume caps & timeout recovery.** `codex_resume` enforces a max of **6 resume rounds** (no gross-token cap; optional USD backstop only when `AGY_CODEX_MAX_EXEC_COST_USD` > 0 is explicitly set for metered endpoints). On `codex_timeout`, inspect `resumable` and `resume_block_reason` alongside `session_id` and `changed_files` to continue directly when `resumable === true`.

`codex_status` is diagnostic-only. Use it with `{ cwd }` to investigate a failed gate, CLI availability, `exec_enabled`, `worktree_isolation`, `repo_access`, or `server_freshness.stale_mcp_server` (check after deploys and reconnect MCP when stale). Dispatch enforces the gates directly.

## Selective Spec-First Cross-Family TDD

Choose spec-first TDD when another model family can express the intended behavior as deterministic tests, such as a bug reproduction or a boundary condition.

1. The parent writes the failing tests first in the linked worktree. Run them and confirm they fail for the expected reason. Keep a baseline of their contents, including untracked files.
2. Exclude all test files from `owned_files`, including through directory prefixes. Give Codex the read-only spec path and command. Ask it to change implementation files only and report `BLOCKED` with the conflicting assertion and contract if they disagree.
3. Allow at most one `BLOCKED` spec-fix round. The parent verifies the conflict, corrects a genuinely incorrect spec and reruns it before resuming. Never weaken a valid assertion to pass. Stop and resolve any remaining disagreement before further dispatch.

## Audit and Follow-Up

- Inspect `changed_files`, `commits_added`, `out_of_scope_files` and `protected_path_violations` after every run. **`needs_audit: true` blocks landing** even with `ok: true, status: "DONE"`. Review the diff, staged changes and untracked specs against the baseline. Resolve unauthorized changes without disturbing pre-existing work. Protected paths include `.git/`, `.githooks/`, `.agents/`, and `AGENTS.md` / `GEMINI.md` (including nested plugin rules) — those protected files always stay on the parent.
- When `truncated: true`, inspect the full redacted JSON at `report_path` before acting. Check `omitted_notes_count` and recover every pending command. Distinguish observed commands from `commands_reported_unobserved`. Independently run targeted tests and obtain independent verification before landing.
- A sandbox restriction such as loopback bind `EPERM` or a blocked host service leaves required checks `PARTIAL`. The parent runs the exact pending commands on the host in the same worktree. Keep the result partial until the required checks run.
- Use at most 2 `codex_resume` rounds for focused implementation fixes, counting any spec-fix round. Reuse the bound `session_id`, provider and worktree. Pass non-empty `owned_files` each time or the call fails with `codex_owned_files_required`. Never resume just to retry sandbox-blocked checks. If blockers remain, return them to the parent.
- **Cross-wave `codex_resume` & `server_freshness`.** Closely related sequential waves in the same worktree, branch, and provider may reuse `codex_resume` (within the 2-resume cap) by restating the latest `HEAD`, `git diff/log <prev-head>..HEAD`, fresh `owned_files`, and acceptance tests. Check `codex_status.server_freshness.stale_mcp_server` after deploys and reconnect MCP when stale.
- On `codex_quota_exhausted`, inspect the audit and optional `retry_hint` before retrying. For a stalled or drifting job, call `codex_cancel` with its `job_id`.

## Parent Plain-Language Filter

Never echo raw `risks_or_notes` or defensive caveats verbatim to the user. Report what changed, which checks passed or failed and what remains blocked in plain language. Preserve exact pending commands and omit speculative caveats.
