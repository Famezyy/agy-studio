<!-- BEGIN maga-opus-gate-rule -->
## MAGA Review Gate

- **Reviewers & Split**: Default **`Claude Opus 5.5 (High)` (`review-opus`)** via `swarm`; optional **`Codex` (`codex_review`)** when `opusGateModel: 'codex'` or requested; opt-in **`split`** routes `plan|brainstorm|architect|ui-review` (and UI-only `risk`) to `review-opus` and `risk|debug|diff|release` to `codex_review`. Escalate to warm `review-opus` (`file:line` delta only) on Codex `HOLD` or architectural P0 disputes.
- **No Auto-Substitution**: Pause auto triggers and show the dock pill when below floor (Opus `< 20%` 5h / `< 15%` weekly; Codex `<= 0%`) — **never auto-substitute Opus with Carbon or Codex** (or vice versa).
- **On-Demand**: Explicit user requests run directly without quota gating (skip trivial Q&A or Opus-directed self-review when already on Opus).
- **Warm Reuse & Verdict Integrity**: Cap `review-opus` to `<= 3` batched read/verify turns + `1` `post_message` turn (no `npm test`, `node --test`, `/tmp` probes, or writes). Keep `review-opus` in `waiting` across `REVISE`/`HOLD` and mid-task checkpoints — **never `kill` on `HOLD`/`REVISE`**; `kill` never approves (only `--clear --verdict APPROVE|ALIGN` advances baselines).
- **Auto Hook & Plan Gate**: Invoke `swarm` (`review-opus`) only on explicit request, `/swarm`, auto hook, or `--preflight` `"run_swarm"`. If `exit_plan_mode` is denied, review the saved plan, revise, and re-call `exit_plan_mode`.
<!-- END maga-opus-gate-rule -->
