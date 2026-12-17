# Parallel Subagents & Verification

The built-in `maga-fleet` plugin splits complex work across three specialized subagents so heavy search dumps, build logs, and retry loops stay out of your main conversation context.

---

## Three Specialized Subagents (`maga-fleet`)

`maga-fleet` runs three single-hop (`max_depth = 1`) subagents. Read-only `scout` uses `flash` for fast exploration and mechanical provenance collection, while `worker` and `runner` inherit your active model (`inherit`):

| Subagent | Default Model | Concurrency | Role & Boundaries |
| :--- | :--- | :--- | :--- |
| `scout` | `flash` | Up to 5 | Read-only codebase, log, web, and read-only SSH exploration, plus mechanical provenance gathering (`git diff --name-only`, `run_id` excerpts, unverified acceptance-criteria gaps); returns concise `<= 150`-word `file:line` receipts without issuing quality verdicts. |
| `worker` | `inherit` | 3 soft (5 disjoint) | Bounded implementation edits inside a linked worktree on strictly disjoint `Owned files`; runs targeted unit tests only (never `git` writes or repo-wide builds). |
| `runner` | `inherit` | 1–2 loops | Runs iterative build, test, or environment fix loops (`<= 6` tries) and reports passing commands, diffs, and discovered environment facts. |

Active subagents appear live in the bottom-bar capsule and clear automatically once finished. Full role status and `50/50` split-pane inspection live in the auxiliary side panel so you can watch child progress without leaving your main thread.

### Orchestrator Two-Phase Workflow

When running with Antigravity's Orchestrator mode (pair a flagship Planner such as `Gemini 4 Neon (XHigh)` with a capable Executor such as `Gemini 4 Neon (High)`):

- **Enable at step 0**: Select Orchestrator before sending the first message in a new conversation; switching mid-conversation is ignored by the host.
- **Planning phase**: Dispatch only `scout` (fixed `flash`, read-only) for multi-file codebase, log, or documentation lookups — never spawn `inherit` roles (`worker` or `runner`) while planning.
- **Execution phase**: `worker` and `runner` inherit the active Executor tier directly with no nested plan-mode wrapper.
- **Quality & sign-off**: Combine `runner` test/environment evidence, `scout` mechanical provenance facts (no verdicts), cross-family review (`codex_review` or `review-opus`), and optional **Orchestrator Planner Review** (explicit hand-back checkpoint in high-stakes plans so the warm-cached Planner checks results and replies directly).

---

## Clean Handoff & Context Guards

To prevent subagents from burning runaway context or returning bloated logs, deterministic guardrails govern child budgets and parent fan-out:

- **Two-Stage Child Context Gate**:
  1. **Soft wrap-up at `300k` tokens**: advisory checkpoint to wrap up the current atomic step and return a structured receipt if feasible.
  2. **Hard handoff at `420k` tokens**: opens a 3-call grace window to leave files clean and compilable, then blocks further writes and requires a compact 5-field `HANDOFF_NEEDED` receipt via `send_message`.
- **Parent & Receipt Hygiene**:
  - Enforces `max_depth = 1`, targets `<= 3,500`-char receipts (`6,144`-char hard cap; writers write bulky logs to scratch and pass only path + summary while `scout` stays strictly read-only), and blocks non-daemon subagent shell `sleep` loops above `120s`.
  - Prevents repeatedly waking an exhausted or `HANDOFF_NEEDED` child, guiding the parent to spawn a fresh child with the handoff brief instead.
  - Guards unrequested top-level Opus or ambiguous `"pro"` sessions and nudges parallel fan-out on broad multi-area edits (`>= 6` files across `>= 2` directories).

---

## Evidence-Backed Verification & Failure Escalation

### Provenance, Cross-Family Review & Live Probes

Quality verification separates mechanical evidence gathering from judgment:

- **`runner`** executes real test suites, smoke scripts, and environment probes, returning exact exit status, passing commands, and discovered environment facts.
- **`scout`** performs strictly mechanical read-only provenance checks when requested (git branch/revision, `git diff --name-only` scope check, `run_id` raw excerpts, and which acceptance criteria still lack live evidence) — never awarding `PASS`, `✅`, or `APPROVE`.
- **Final judgment** comes from cross-family review (`codex_review` / `review-opus`), the parent agent checking raw outputs, or an explicit **Orchestrator Planner Review** checkpoint.

Built-in verification commands for real-environment checks:

```bash
# Live CDP DOM/layout assertions, truncation checks & clipped screenshot capture
npm run probe:live

# Read-only real-corpus & cold-start shadow E2E check
npm run probe:shadow

# Zero-dependency parallel real-Chrome UI E2E suite (desktop, PWA & docs)
npm run test:ui:chrome -- --surface all

# Post-deploy live smoke & plugin pulse freshness check
npm run smoke:live -- --require-fresh-since-deploy
```

### Two-Step Failure Escalation (`/boost`)

When a session gets stuck repeating the same failing command (ignoring benign read-only checks like `ls` or `git status` in between), `maga-opus-gate` steps in cleanly:

1. **After `3` same-signature failures**: injects a one-shot nudge to delegate iterative debugging to `runner` or root-cause tracing to a fresh `scout`.
2. **After `2` more failures**: when the turn stops and Antigravity's native `/boost` command is available, surfaces a user-confirmed **`⚡ Try /boost`** state in `#agy-autonomy-pill` with an editable handoff brief combining your working memory and failure signature.
