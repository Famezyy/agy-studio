<!-- BEGIN maga-opus-gate-rule -->
## MAGA Review Gate

- **Reviewers & Split**: Default **`Claude Opus 5.5 (High)` (`review-opus`)** via `swarm`; optional **`Codex` (`codex_review`)**; **`split`** routes `plan|brainstorm|architect|ui-review` (+ UI-only `risk`) to `review-opus` and `risk|debug|diff|release` to `codex_review`.
- **Codex Loop & Escalation**: Keep P2s in backlog (no mid-loop P2 fixes/refactors). Escalate `file:line` delta to warm `review-opus` on `HOLD`, `codex_resume_budget_exceeded`, `>=2` consecutive `REVISE` on the same state cluster/diff (switch to a single-owner state machine instead of stacking patches), or architectural P0 disputes.
- **No Auto-Substitution**: Below floor (Opus `<20%` 5h / `<15%` weekly; Codex `<=0%`), pause auto triggers and show the dock pill — **never auto-substitute Opus with Carbon or Codex** (or vice versa). Explicit requests bypass quota gating (skip trivial Q&A or Opus self-review).
- **Warm Reuse & Verdicts**: Cap `review-opus` to `<=3` batched read/verify turns + `1` `post_message` (no `npm test`, `node --test`, `/tmp` probes, or writes). Keep `review-opus` `waiting` across `REVISE`/`HOLD` — **never `kill` on `HOLD`/`REVISE`**; only `--clear --verdict APPROVE|ALIGN` advances baselines.
- **Auto Hook & Plan Gate**: Call `swarm` (`review-opus`) only on explicit request, `/swarm`, auto hook, or `--preflight` `"run_swarm"`. If `exit_plan_mode` is denied, revise and re-call it.
<!-- END maga-opus-gate-rule -->
