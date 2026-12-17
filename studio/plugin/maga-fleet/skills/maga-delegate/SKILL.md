---
name: maga-delegate
description: Seamless parallel & clean-context subagent playbook (scout, runner, worker) with Orchestrator two-phase delegation, clean-context run->fix offloading, workspace boundaries, and concise receipts.
---

# MAGA Seamless Subagent Delegation (`maga-delegate`)

Choose by communication topology: route independent one-way parallel fan-out returning to the coordinator through `invoke_subagent` (normally `2–6` parallel slices, soft cap `8`; independent lane count alone never switches topology). Open `swarm` for `>=3` lanes needing shared-board cross-pollination or architecture synthesis, for `opus-gate` checkpoints, or on explicit user `/swarm`. Pin `model: "gemini-4-neon-high"` by default or `model: "gemini-4-neon-low"` for lightweight read-only research waves. Avoid `workspace: "share"` on repos with gitignored `.env`, datasets, checkpoints, or local venvs.

Follow the review rules. Keep a single warm `review-carbon` (`model: "gemini-4-carbon-high"`) strictly for Codex-authored code review. Reuse it for follow-ups. Never use Carbon for routine audits or checks.

## 1. Role Selection & Concurrency Caps

| Role | Model | Max Concurrent | Purpose |
| :--- | :--- | :--- | :--- |
| `scout` | `flash` | `6–8` (`2–6` typical) | Read-only Turn-1 parallel recon (paths, styles, callers, history, logs, `search_web` docs, RO SSH) and mechanical provenance facts — one question per scout, **never** `PASS`/`✅`/`APPROVE` verdicts. |
| `runner` | `inherit` | `1–2` | Single-thread `run->fix` loops (`>=3` tries or heavy logs: remote SSH/container/batch smoke, env debugging, build/test fix loops). Long async waits stay in parent via native timers. |
| `worker` | `inherit` | `2–6` parallel | Disjoint parallel implementation of UI, glue, tests, or configs with small blast radius and non-overlapping `Owned files`. |

> **Routing & Model Inheritance**: Custom agent YAML `model:` is authoritative (`scout` stays on `flash`; `runner` and `worker` inherit the active parent/executor model). Do **not** rely on `invoke_subagent(Model)` to override a custom agent's declared `model:`. If a parent session is somehow on Claude Opus, subagent delegation triggers a confirmation/guard — avoid running heavy `inherit` workers under Opus main sessions, and use `codex_review` for cross-family backend audits when `maga-codex` is enabled.

### Orchestrator Two-Phase Fleet Split
- **Step-0 Selection** (Step-0 Routing) — Start directly on `Gemini 4 Neon (High)` for clear fixes, known-file edits, follow-ups, routine code reviews, and Codex-heavy execution. Select Orchestrator (`XHigh -> High`) only for unconverged architecture, cross-system invariants, or high-risk ambiguous work. Choose at conversation start because the host ignores mid-conversation changes.
- **Planning Phase**: Dispatch ONLY `scout` (fixed `flash`, read-only) for broad codebase, log, or documentation exploration — **NEVER** dispatch `inherit` roles (`worker` / `runner`) during planning.
- **Execution Phase**: `worker` and `runner` inherit the active Executor tier (e.g. `Gemini 4 Neon (High)`) cleanly with no nested plan-mode wrapper.
- **Quality & Final Sign-Off**: Rely on `runner` for real test/environment evidence, `scout` for mechanical read-only provenance facts (never verdicts), cross-family review (`codex_review` / `review-opus`) for code/architecture quality, and optional **Orchestrator Planner Review** (the Planner explicitly writes a hand-back checkpoint in high-stakes plans so the warm-cached Planner verifies results and replies directly).

**Soft total concurrency cap**: `8` active subagents across turns (`max_depth = 1`; queue excess slices in a follow-up wave when capacity is reached). Never `fork` or dump full chat history; write a self-contained scoped brief.

## 2. Clean-Context Offload & Plan-Time Delegation

1. **Independence-Based Fan-Out First (Turn 1)**: Before the first exploratory read, split unknowns into independent questions and dispatch `2–6` orthogonal `flash` `scout`s in ONE parallel `invoke_subagent` turn (one question/boundary/stop-condition per scout — never serialize multiple independent angles into `1` mega-scout). Run any single bounded live localhost probe in the parent concurrently with static `scout`s. Use `1` child only when the remaining work is genuinely one inseparable investigation.
2. **Certainty Fast-Path & Execution Fan-Out**: Work inline only when the answer is already known or the exact `1–2` target files, change, and verification are deterministic upfront (no unresolved callers, history, logs, or multi-cause bugs; reclassify immediately if an unknown appears). After plan approval on a Neon executor, split disjoint UI/glue/test/config edits into `2–6` parallel `worker` slices in ONE turn (low blast radius, easy rollback), offload predictable test/env/SSH loops to `runner` before failure, and route bounded non-UI logic to `codex_exec` (single writer per worktree).
3. **Plan-Time Delegation** — At `exit_plan_mode`, declare `Execution owner: High` (or `High | Codex` when `codexExecEnabled` is active), `Parallel: none | invoke_subagent (2-6 parallel slices, soft cap 8) | swarm (>=3 shared-board)`, and `Verify: exact host/test command or live observation`. Name each delegated role, target paths, and pass criteria in the steps; mentioning `scout` or `runner` never replaces assigning `Execution owner`.
   - **Plan-Time Owner Lane Split**: Separate owner from parallelism. A single Codex writer is a valid `Single` lane (`Lane: Single (High | Codex) | Dual(--base)`); use `Dual(--base)` when `>= 3` files split across genuinely independent Codex backend and Gemini UI/glue tracks (keep `<3`-file glue, UI/CSS, and `AGENTS.md` on Gemini).
4. **Offload Single-Thread Dirty Loops (`runner`)**: Even on the critical path with concurrency=1, offload any step expected to take `>=3` run->fix iterations or produce verbose build/SSH/container logs to `runner`. Let it iterate (stuck-loop guard: **6 stuck iterations / 25 min** without forward stage progress; multi-stage probes continue while producing new evidence) and return only the green command, harness diff, and **Learned Env Facts**.
   - **Re-dispatch cap**: If `runner` fails `BLOCKED`, parent may adjust the brief using its `Learned Env Facts` and re-dispatch **at most once** before deciding inline or escalating to the user.
   - **Context pressure / research offload**: When main context grows heavy (`>= 200k` / `300k`) or the user asks for side-by-side branch/doc research, immediately spawn `scout`.
5. **Critical-Path Local + Sidecar Parallel**: Keep truly local 1–2 step deterministic edits in the main thread while fanning out `scout`s / `worker`s in parallel. Never fall back to skipping delegation on non-trivial exploratory or iterative work.
6. **Trust, Reuse & Passive Wakeup**: Trust authoritative `scout` receipts (`file:line`) without duplicating reads; reuse idle subagents via `send_message` for closely related follow-ups only within the **Reuse Cap** below. Never poll active subagents via repeated `manage_subagents("list")` + `schedule` loops — end your turn so passive wakeup delivers child messages automatically.
7. **Full-Scope Retrospective Fan-Out (`scout`)**: For open-ended retrospectives or multi-run analyses, anchor the full `baseline -> HEAD` scope up front and fan out `scout`s over independent slices rather than narrowing prematurely to only the latest run or commit.
8. **Wave Slicing, Sign-Off & Review-Fix Test Discipline**: Slice multi-wave work into single-wave PRs (`<= 15` files) instead of multi-area mega-diffs. Never dispatch implementation `worker`s before user sign-off on the plan/direction. During review-fix loops, run targeted affected test files and save full-suite runs for pre-land verification.

## 3. Workspace & Shared-Safety Boundaries

- **Default `Workspace: 'inherit'`**: `scout` and `runner` MUST default to `'inherit'`. Only use `Workspace: 'share'` when `>=2` `worker`s must run parallel colliding builds, because `share` does NOT copy gitignored files (`.env`, `ENV.md`, data/ckpt symlinks, local venvs) — `share` workers must return patch/commit info for parent integration.
- **Two-Mode Worker Contract (`worker`)**:
  1. Respect repo workflow: require a linked feature worktree on `worktree-only`/`protect-main` repos (NEVER `main`); allow assigned workspace edits on `observe` repos.
  2. **Shared-Worktree Slice Mode (default)**: assign explicit disjoint `Owned files` and `Do NOT touch` lists with zero overlap between parallel workers or the parent; workers run targeted owned-file checks ONLY and NEVER `git` write/commit/checkout/reset, repo-wide bundle builds, or full `npm test`.
  3. **Dedicated-Worktree Lane Mode (explicit parent grant only)**: when a brief explicitly grants an isolated linked worktree path, expected branch, owned paths, and allowed check/commit actions, those branch-local checks/commits are permitted; merge, push, deploy, release, and primary-checkout operations ALWAYS remain parent-only (linked worktrees do not isolate ports, shared services, or external build destinations).
  4. Parent owns integration, builds, full `npm test`, and landing; rely on `runner` for real test/environment evidence, `scout` for mechanical read-only provenance facts (never verdicts), and cross-family review (`codex_review` / `review-opus`) or an explicit Orchestrator Planner Review checkpoint for quality sign-off.
- **Selective 3-Phase Async Dual-Lane** (only for genuinely independent tracks where a bounded Codex backend/logic slice justifies integration):
  1. **Phase 0 (Contract Lock + Failing Seam Test)**: Parent freezes the shared interface contract and writes `>= 1` failing zero-mock producer→consumer seam test on `feat/<slug>` (excluding both contract and seam test from Codex `owned_files`).
  2. **Phase 1 (Async Dual-Track)**: Create a child worktree branched from the feature branch via `wt.mjs new <type>/<slug>-codex --base <type>/<slug>` (or the repo's worktree CLI `--base <type>/<slug>`), then launch `codex_exec` asynchronously on the child worktree while Gemini builds disjoint UI/glue/docs on `<type>/<slug>`. If the contract must change mid-flight, call `codex_cancel` and re-lock.
  3. **Phase 2 (Merge → Verify → Review → Clean)**: Commit both lanes, merge the child branch into `<type>/<slug>` (`git merge --no-ff`), run the seam test + full suite, complete authoritative review (route mixed dual-lane diffs to `review-carbon` as sole authoritative reviewer with `review-opus` arbitration on deadlock), and **only clean the child worktree after reviews are green** (deferring child branch deletion until `<type>/<slug>` lands on `main`).
- **Harness-Only Fence (`runner`)**: Brief MUST list `Editable harness files` (e.g., `scripts/smoke_*` or test harness), exact `Repro / Env gotchas`, `Target host` (1 host max), and `Done criteria`. Forbid editing core logic/model/eval/metric files; if root cause is in core code, `runner` stops and reports diagnosis + proposed diff.

## 4. Anchor-Rich Brief & Receipt Contract

Include in every brief: workspace/worktree path, `Owned files` / `Editable harness files`, `Do NOT touch` boundary, and `"You are not alone in this workspace; never revert edits made by others."`
- **Anchor-Rich Worker Briefs & Compact Context Pack** (keep to ~4 compact lines; skip ceremony on 1-file trivial tasks):
  - **Shared-Wave Receipt Reuse**: whenever `>= 2` children inspect or touch overlapping files in a wave (e.g., `scout` -> `worker`), paste the earlier receipt's verified `file:line` anchors, signatures, and `<rev>` directly into later briefs under `Already Verified (Do Not Re-Read)` so downstream children skip redundant full reads.
  - **`worker`**: `Owned / Do-NOT-touch`, `Already Verified (Do Not Re-Read)` (`<rev>` + `file:line`/signatures/reusable helpers), exact targeted verify command, and any known contract/size/invariant constraints (no mandatory `scout` pass and no arbitrary file-count ceiling).
  - **`runner`**: mode (`Verify/Smoke` vs `Iterative/Multi-Probe/E2E`), `Editable harness files` + explicit `Exit-on-Core-Failure` boundary (excluding env/dependency/harness issues the runner owns), host/repro/env gotchas, and stage/done criteria.
  - **`scout`**: numbered questions + explicit stop condition (or exact post-run provenance checklist: git rev/diff/status, `run_id` raw excerpts, unverified AC gaps — facts/paths only, never verdicts); prefer a **fresh `scout`** per independent patrol wave (retaining closely related follow-ups within the Reuse Cap), and never route file edits to `scout`.
- Never ask `scout` for long prose (`<= 150`w target, `250`w hard ceiling).
- Require structured receipts from `worker` (`<= 150`w) and `runner` (`<= 180`w): `Verdict/Conclusion`, `Green Command / Repro` (for runner), `Changes / Evidence` (`file:line` or symbol/hunk), **`Learned Env Facts`** (env quirks for reuse), `Checks` (exact pass/fail), and `Risks / Core-Code Findings`.
- **Receipt Size Cap (`<= 3500` target / `<= 6144` hard cap) & Delivery**: Target `<= 3500` chars on first `send_message` (`<= 6144` chars hard cap; on Receipt Cap deny, rewrite once to `<= 3500` chars — never micro-trim repeatedly or split `[1/2][2/2]`). Address `Recipient` to the assigning parent's exact UUID and send one terminal `send_message` per assignment:
  - Read-only role (`scout`) NEVER writes scratch files; cite existing paths and reproducible read-only commands/queries instead of pasting raw dumps.
  - Writer roles (`worker`, `runner`) write bulky logs or raw JSON to scratch and pass only the path + concise summary.
  - Do not repeat a successfully sent `send_message` receipt in the final response; if `send_message` fails repeatedly, end with a concise structured final response so host idle notification delivers it.

## 5. Hard Context Gate, Reuse Cap & Lifecycle Hygiene

1. **Hard Context Handoff Gate (`420k`)**:
   - At `420k` context, a 3-call grace window opens to leave files clean/compilable before mutating tools are denied while reads and `send_message` remain open; reserve `HANDOFF_NEEDED` strictly for unfinished work that hits this `420k` hard gate.
2. **Required 5-Field `HANDOFF_NEEDED` Relay Template**: When a child cannot finish before the `420k` hard handoff gate, it returns via `send_message` (`<= 3500` target / `<= 6144` hard cap) with:
   - `Status`: `HANDOFF_NEEDED` (or `PARTIAL` / `BLOCKED`; never combine two failing runs into a stitched `PASS`).
   - `Completed & Verified + paths`: verified outputs, `file:line` changes, and scratch log/JSON paths.
   - `Workspace/Remote State`: modified files, running processes/PIDs, or remote host state.
   - `Learned Env Facts`: non-obvious CLI/env quirks discovered.
   - `Next Concrete Step`: exact command, edit, or check to execute next.
3. **Reuse Cap & Fresh Relay Child**: NEVER `send_message` a new work phase to a child with `>= 2` wakeups AND (`>= 220k` context or `HANDOFF_NEEDED`). Instead, spawn a fresh `0k`-context Relay child seeded with the 5-field handoff (max `<= 2` automatic relays before checking in with the user), or take over `>5m` waits in the parent via a native `schedule` timer.
4. **Fatal Child Cleanup Hygiene**: On confirmed fatal child failure, reconcile modified files, remote jobs, and file ownership before spawning a replacement, and `kill` the failed child so no zombie persists.
5. **Final-Report Translation**: Translate child receipts into plain user-visible outcomes before reporting to the user; child IDs, wave/slice labels, and `file:line` diffs go only in a brief closing provenance block.
6. **No Poll Loops**: Never poll active subagents via repeated `manage_subagents("list")` + `schedule` loops; end your turn for passive wakeup.

## 6. Escalation Handoff

- On Rung 1 (`[MAGA Escalation · Rung 1]` from `gate-check`), immediately offload iterative run->fix debugging to `runner` (or read-only trace to `scout`) — delegating the loop IS executing the plan.
- Reserve `/boost` for genuinely hard architectural/semantic problems surfaced by the user-confirmed `⚡ Boost` pill.
