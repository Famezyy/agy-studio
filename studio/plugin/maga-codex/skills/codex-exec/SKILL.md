---
name: codex-exec
description: Opt-in worktree-isolated coding execution (`codex_exec` / `codex_resume`) via local OpenAI Codex CLI under `--sandbox workspace-write`, explicit `owned_files` fencing, and post-run git delta audit.
---

# MAGA Codex Exec (`codex-exec`)

Delegate bounded implementation or surgical refactoring tasks to local OpenAI Codex CLI via `maga-codex` MCP tools (`codex_status`, `codex_quota`, `codex_exec`, `codex_resume`, `codex_cancel`).

## Strict Opt-In & Non-Hijack Policy
- **Opt-In Gate**: `codex_exec` and `codex_resume` fail closed unless `codexExecEnabled: true` in AGY Studio Settings (`studio-prefs.json`) or `AGY_CODEX_EXEC_ENABLED=1`.
- **Smart-Split Boundary (Never Hijack `maga-fleet`)**: Invoke `codex_exec` / `codex_resume` only on explicit user request or when user global policy authorizes Pro-tier bounded delegation (`codexExecEnabled: true`, linked worktree, `owned_files` fenced). Never substitute for routine `maga-fleet` (`scout`/`runner`/`worker`/`verifier`), scaffolding, frontend/UI, small edits, or host-coupled verification; always supply exact `file:line` context & existing reusable helpers.

## Mandatory Safety & Isolation Rules
1. **Preflight (`codex_status` + `codex_quota`)**:
   - Call `codex_status` with `{ cwd }` and verify:
     - `exec_enabled.enabled === true`
     - `worktree_isolation.allowed === true` (linked Git worktree on a non-protected feature branch; `main`, `master`, `release/*`, and detached HEAD are always blocked)
     - `repo_access.allowed === true` (when using a third-party relay, the worktree/repo MUST be in `codexRelayAllowedRepos`; unlisted repos and `~/Research/**` are never auto-allowed)
   - Call `codex_quota` (**mandatory** for policy-authorized dispatch; optional for explicit user requests) to inspect local spend telemetry and official ChatGPT rate limits (skipped automatically on third-party relays). Policy-authorized dispatch MUST fail closed if `official_quota.available !== true`, `planType` is null/non-Pro, or remaining quota is below floor.
2. **Scoped Dispatch (`codex_exec`)**:
   - Pass exact `cwd` (linked worktree path), explicit `owned_files` (worktree-relative files or trailing-`/` directory prefixes; new files not yet on disk are permitted if parent dirs stay inside the worktree without symlink escape), and a concrete task `prompt` with acceptance criteria & test expectations.
   - Codex runs strictly with `--sandbox workspace-write` and `approval_policy="never"` (never `--dangerously-bypass-approvals-and-sandbox` or `danger-full-access`).
   - Only one write job may run per worktree at a time (`worktree_busy`), capped at 2 concurrent jobs globally.
3. **Follow-Up Turns (`codex_resume`)**:
   - Reuse the returned `session_id` with `codex_resume` in the same linked worktree and a **required non-empty** `owned_files` scope (`minItems: 1`; omitted or empty `owned_files` fails closed with `codex_owned_files_required`). Do not use `codex_resume` merely to retry verification commands blocked by sandbox restrictions.
   - Rate-limit / usage-limit exits on `codex_exec` or `codex_resume` return `error: "codex_quota_exhausted"` (with optional `retry_hint`) while preserving post-run git delta audit fields.
4. **Post-Run Audit, Sandbox-Blocked Checks & Independent Verification**:
   - Inspect `out_of_scope_files`, `protected_path_violations` (`.git/`, `.githooks/`, `.agents/`, `AGENTS.md`, `GEMINI.md`), and `needs_audit`. If `needs_audit` is `true`, inspect `git diff` immediately and revert unauthorized edits.
   - **Honest `PARTIAL` on Sandbox-Blocked Checks**: When sandbox limits (such as loopback bind `EPERM` or blocked host services) prevent required verification inside `codex_exec`, `status` stays `"PARTIAL"` and `risks_or_notes` separates completed edits/checks from the exact pending host-run commands. Run those pending commands yourself in the worktree rather than auto-treating `"PARTIAL"` as `"DONE"`.
   - **Never trust `status: "DONE"` or `verification` claims blindly**: inspect modified files, run targeted local tests yourself, and invoke an independent Verifier (`maga-fleet` `verifier` or Opus gate) before landing.
5. **Abort (`codex_cancel`)**:
   - Call `codex_cancel` (`{ job_id }` or `{ job_id: "all" }`) if a run stalls or drifts; entire process trees are terminated cleanly.
