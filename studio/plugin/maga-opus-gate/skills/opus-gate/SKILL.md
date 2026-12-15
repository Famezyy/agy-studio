---
name: opus-gate
description: Quota-guarded plan, UI, debugging, and code reviews using Claude Opus, Gemini 4 Carbon, or the read-only Codex CLI.
---

# MAGA Review Gate (`opus-gate`)

Choose `opus`, `codex`, or `split` with `opusGateModel`. Opus uses Claude Opus 5.5 (High) via `swarm`. Codex uses the read-only `codex_review` MCP tool from `maga-codex`. Split mode selects a reviewer for each checkpoint. Carbon is available through split routing only.

## Split routing

Apply the first matching rule.

1. Send deadlocks to `review-opus` for arbitration, even on Codex-authored or mixed dual-lane diffs. This includes `>= 2` consecutive non-Opus `REVISE` verdicts (tracked symmetrically for both `codex_review` and `review-carbon` via `clearGateState`), `codexEscalationRequired`, or an explicit `overrideModel: "opus"`.
2. Send `plan`, `architect`, `brainstorm`, `ui-review`, and UI-only `risk` changes to `review-opus`.
3. For Codex-authored code — including mixed dual-lane diffs containing merged Codex-authored code — use an independent read-only `review-carbon` worker via `swarm` with `gemini-4-carbon-high` (Gemini 4 Carbon High) as the **sole authoritative reviewer** (preventing parallel reviewer baseline races). This applies to `risk`, `debug`, `diff`, `release`, and `code_audit`, plus `review` or `stop` with audit subtype `diff`, `release`, `code_audit`, or `risk`.
4. Send all other code diffs to `codex_review`. Generic `review` and `stop` checkpoints without a code audit subtype use Opus.

Resolve the reviewer before checking the parent model. Gemini Neon and Carbon coordinators can dispatch `review-carbon`. An Opus parent skips Opus and Carbon checkpoints and remains eligible for Codex review.

## Procedure

### Fast-Path: Explicit User Request
- If the user explicitly asks for a review or checkpoint, **skip Step 0 Preflight AND skip `swarm{action: "models"}` quota threshold gating**.
- **Never Spawn Top-Level Opus Sessions**: When the user asks to brainstorm or discuss with Opus, NEVER create a new top-level `claude-opus-*` conversation via `CreateConversation` — open a standard Gemini session and summon `review-opus` via `swarm`.
- Launch `claude-opus-5-5-high` (worker `review-opus`) for Opus reviews (or when configured `opusGateModel` is `'opus'`). If the runtime returns an actual quota exhaustion or model error, notify the user directly — **never auto-substitute Opus with Carbon or Codex** (or vice versa).
- **Codex CLI Reviewer (`opusGateModel === 'codex'` or Codex-routed `split`)**: When `opusGateModel === 'codex'`, Step 0 returns `reviewerModel: "codex"` / `dispatchTool: "codex_review"`, or the user explicitly asks for a Codex review, invoke the read-only `codex_review` MCP tool from `maga-codex` directly instead of `swarm`. If `codex_review` fails (binary missing, relay repo not allowlisted, timeout, or schema error), treat the gate as **not passed** (fail-closed — never silently approve; rerun or invoke `review-opus` manually).
- **Dual-Expert Protocol (Explicit Request OR Codex Escalation)**: Use when the user explicitly requests **both** Claude Opus and Codex, OR when Codex returns **`HOLD`**, hits **`codex_resume_budget_exceeded`**, reaches **`>= 2` consecutive `REVISE` verdicts** on the same state cluster/diff, or raises an **architectural P0 dispute**:
  - **Cross-Family Split, P2 Backlog & Convergence Stop**: Codex (`codex_review`) excels at backend logic, concurrency, state machines, security boundaries, and narrow code/math fact-checks; reserve open-ended direction, trade-offs, UI/design critique, and architecture co-design for `review-opus`. Keep P2s in backlog (no mid-loop P2 fixes or refactors) and summarize in plain language. If a diff hits `>= 2` consecutive `REVISE` verdicts on the same state cluster, stop stacking counters or band-aid patches — step back to a single-owner state machine and escalate to `review-opus` to decide architecture redesign vs. downgrade/approve.
  - Require `review-opus` to verify material code, CLI, or config feasibility claims directly against repository files within its existing `<= 3` batched read/verify turn budget before issuing a final ruling.
  - When Codex surfaces verified `file:line` findings, `HOLD`, `codex_resume_budget_exceeded`, `>= 2` consecutive `REVISE` verdicts, or architectural P0 counter-evidence (using `codex_review` with `mode: "analysis"` for plans/architecture or default `code_review` for diffs), feed only the concise verified `file:line` evidence delta to the warm `review-opus` worker via `post_message` in Round 2 so prompt cache stays intact.

0. **Step 0: Preflight Gate (Required for Model-Initiated Semantic Checkpoints)**:
   - Run this preflight check **before** calling `swarm` whenever you initiate a Review Gate via semantic self-judgment. (Skip Step 0 on explicit user requests OR `[MAGA Review Gate]` / `[MAGA Opus Gate]` `PreToolUse` plan-gate / `Stop` auto-continue hooks.)
   - Always pass `--model` with your active session model name/id so checkpoint-aware self-skip works accurately:
     ```bash
     node ~/.gemini/config/plugins/maga-opus-gate/hooks/gate-check.mjs --preflight --kind <plan|risk|debug|stop|review|brainstorm|architect|ui-review|diff|release|code_audit> --model "<your current model name or id>" --reason "<concise 1-line summary>" --cid "<Conversation ID>" [--files "<comma-separated paths>"]
     ```
     Pass changed repo-relative paths with `--files` so preflight can detect Codex authorship and UI-only changes. Supply `--audit-subtype` for code audits under `review` or `stop`. Omit `--cid` only when no conversation ID is available.
   - Branch strictly on the returned JSON `action`:
     - `"skip"` → Do **NOT** call `swarm`; proceed silently.
     - `"propose"` → Do **NOT** call `swarm`; add a concise 1-line note at the end of your reply stating that a Review Gate suggestion is queued in the MAGA bottom-bar pill (`✦ 请求审查`) for user confirmation (and note if automatic review paused at the quota floor).
     - `"run_swarm"` → Proceed to **Steps 1–4** using the returned `recommendedModelId` and `workerName` (or `codex_review` directly when `dispatchTool === "codex_review"`).

1. **Live Quota Check (Hook & Semantic Auto Paths Only)**:
   - For `review-opus` and `review-carbon`, always call `swarm` with `action: "models", all: true` to confirm live `quota_remaining` for the selected model (never skip based on a global timestamp). Check the Claude pool for Opus and the Gemini pool for Carbon.
   - **Strict No Auto-Substitution** applies to all three reviewers. Pause automatic review and show the manual dock pill if the selected Claude or Gemini pool is below either configured floor (defaults of 20% for five hours and 15% weekly; configurable down to `0%` to disable). For Codex, pause at 0% in either window. Keep the selected reviewer even if another pool has quota.

2. **Spawn or reuse one model-scoped worker**
   - Do **NOT** add `narrator` or `monitor` workers.
   - Pair `review-opus` with `model: "claude-opus-5-5-high"` and `review-carbon` with `model: "gemini-4-carbon-high"`. Use the selected pair throughout the review.
   - If this conversation already has a `waiting` worker for the selected pair, check via `swarm{action: "status"}` (only if a swarm is already active) and wake it incrementally with `post_message` to preserve prompt cache.
   - If a worker with that base name was already `killed` earlier in the same conversation, suffix `-2` / `-3` (e.g., `review-opus-2`), as `swarm add` rejects previously killed names.
   - Otherwise spawn one worker using the selected pair. This example runs a Carbon review.
     ```
     swarm{
       action: "add",
       name: "review-carbon",
       model: "gemini-4-carbon-high",
       brief: "..."
     }
     ```
   - **Evidence-First Brief & Exploration Budget**:
     - Omit `fork` for `plan`, `risk`, `stop`, `ui-review`, and `review` gates; pass `fork: "coordinator"` **only** for `debug` escalation when warm multi-turn failure context is essential.
     - Include the **exact active worktree absolute path** (and base branch if diffing), passing test/invariant ledger, claim-anchored `git diff -U3` hunks centered on `file:line` claims (avoiding alphabetical head-truncation), live observation artifacts when applicable (probe output, screenshots, pulse status), explicit `Escape Valve` (`<= 2` paths), Minority/Loser Steelman, and Omitted Context Manifest.
     - When writing briefs to disk before spawning, assert `stat.size > 0` and required section headers exist before invoking `swarm add`.
     - Require the worker to stay Diff-First: inspect the supplied `git diff` hunks first, use range-limited `read_file` calls (`<= 8` files, never full-file sweeps), batch parallel checks within **`<= 3` read/verify turns + `1` `post_message` turn**, and keep output under **500 words**.

3. **Mandatory Read-Only + `post_message` Brief Contract**:
   - **Strict Tool Prohibition**: Explicitly forbid file edits/writes, destructive shell commands, **`npm test`**, **`node --test`**, and **`/tmp` probe scripts** — the coordinator supplies test/invariant output in the brief so the reviewer spends turns solely on targeted read/verify inspection.
   - Require the worker to call `post_message` starting with `@coordinator [done]` — **never** write *"Do NOT call any tools"*, because `post_message` is a tool!
   - **Match Brief Framing to Task Mode** (avoid using a defensive audit template on creative/product work):
     - *Code / Security / Release Audit*: `Verdict` (`APPROVE` | `REVISE` | `HOLD`), `P0 / P1 / P2` (`<= 3` P2 items, concise `file:line`, failure scenario, minimal fix), **Assumption Falsification** (what real observation would falsify the riskiest external-boundary assumption; what outside-diff host/data contract could fail silently — for Desktop CSS/capsule changes, require real-host `probe:host` or live screenshot checks), plus a 1-line **Friction Check** (flag any rule/gate adding ceremony without real safety value).
     - *Product / Strategy / UI Brainstorm*: frame the worker as a **bold product co-architect**, start Round 1 by explicitly listing implicit legacy/release/compatibility assumptions for user sign-off or deletion, prohibit citing internal invariants during Round-1 ideation, ask for `>= 3` high-user-value proposals and *"what is the highest-impact thing we are too timid to build?"*; evaluate feasibility in Round 2.
     - *Autonomous / Overnight Shipping*: select from the user's stated priorities or product backlog—never default to zero-behavior-change housekeeping solely because it is mechanically verifiable.

4. **Warm Reuse, Verdict Integrity, Retire & Clear**:
   - Remember board tools (`post_message`, `read_board`, `swarm_wait`) arrive one turn *after* the first `swarm add` — end your turn with the exact `open_board` line returned by `swarm add` so its `@coordinator` post wakes you.
   - When `@coordinator [done]` arrives, present a concise summary of the reviewer's Verdict and which P0/P1 findings are adopted or deferred.
   - **Separate Warm `waiting` Reuse from Final `kill` (`waiting` costs 0 tokens)**:
     - **NEVER `kill` `review-opus` or `review-carbon` on `HOLD` / `REVISE` within the same wave/PR!** Keep the `waiting` reviewer alive across P0/P1 fix-ups for the current wave, waking it with only the concise fix diff delta via `post_message` so prompt cache stays hot. **Retire `review-carbon` at wave boundaries** (when moving to an unrelated wave/PR) instead of carrying 130k–200k stale context across waves.
     - **`swarm{action: "kill"}` NEVER approves a gate**: killing a worker only clears active worker tracking and does **not** advance `lastAudited*` baselines.
   - **Explicit Verdict Clear (`--clear --verdict`)**:
     - For swarm reviewers (`review-opus*`, `review-carbon*`), record non-approving outcomes without advancing baselines (`REVISE` / `HOLD` / `CHALLENGE`; `clearGateState` tracks consecutive `review-carbon*` `REVISE` verdicts across warm `post_message` reuse to trigger `review-opus` deadlock arbitration at `>= 2`). Automatically consumed `codex_review` verdicts are already tracked by `PostToolUse` and must **not** be cleared again with `--clear --verdict REVISE`:
       ```bash
       node ~/.gemini/config/plugins/maga-opus-gate/hooks/gate-check.mjs --clear --cid "<Conversation ID>" --dir "<active worktree path>" --verdict <REVISE|HOLD|CHALLENGE>
       ```
     - Only when all review checkpoints for the task are genuinely approved and finished, retire the worker with `swarm{action: "kill", name: "<active-worker-name>"}` AND record explicit approval to advance baselines:
       ```bash
       node ~/.gemini/config/plugins/maga-opus-gate/hooks/gate-check.mjs --clear --cid "<Conversation ID>" --dir "<active worktree path>" --verdict APPROVE
       ```
