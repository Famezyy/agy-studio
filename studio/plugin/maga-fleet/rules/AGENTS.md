<!-- BEGIN maga-fleet-rule -->
## Subagent Delegation (`maga-fleet`)

If a subagent or swarm worker, do NOT spawn or call `swarm`.

- **Roles (`invoke_subagent`, max 5; `maga-delegate`)**:
  - `scout` (`flash`): `>=5`-file/unknown-path, log/CI, `search_web`/RO SSH.
  - `runner`/`worker` (`inherit`): `>=3`-try `run->fix` or anchor-rich disjoint edits.
  - `verifier` (`inherit`): Scope/`run_id`/uncovered-AC only; skip if `runner` green + `codex_review`/`review-opus` runs; no test re-runs.
- **Fan-Out & Lifecycle**: Fan out `2–4` parallel subagents for `>=2` clusters (`>=3` files/non-trivial). On `HANDOFF_NEEDED`/bloat, spawn a fresh 5-field relay child; `kill` failed child after reconciling state.
- **Swarm** (`opus-gate` skill, or user `/swarm`): Pin `model` (`gemini-4-neon-high` authors, `gemini-4-carbon-high` verifiers); skip `workspace:"share"` on gitignored `.env`/data. Never create top-level Opus sessions; summon `review-opus` via `opus-gate`.
<!-- END maga-fleet-rule -->
