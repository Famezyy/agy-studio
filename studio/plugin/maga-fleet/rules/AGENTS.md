<!-- BEGIN maga-fleet-rule -->
## Subagent Delegation (`maga-fleet`)

If a subagent or swarm worker, do NOT spawn or call `swarm`.

- **Roles (`invoke_subagent`, max 5; `maga-delegate`)**:
  - `scout` (`flash`): dispatch first for `>=5`-file/unknown-path, big logs/history, CI, `search_web`/RO SSH.
  - `runner`/`worker` (`inherit`): 2nd failed run/CI or anchor-rich disjoint edits.
  - `verifier` (`inherit`): Scope/`run_id`/AC audit; skip if `runner` green + `codex_review`/`review-opus`; no re-runs.
- **Discipline & Fan-Out**: Single-wave PRs (`<=15` files); no `worker`s before scope OK (plan/go/list); review-fix runs targeted tests, full suite pre-land. Fan out `2-4` parallel children (`>=2` clusters); relay `HANDOFF_NEEDED`; `kill` failed children.
- **Swarm** (`opus-gate` skill or user `/swarm`): Pin `model` (`gemini-4-neon-high` authors, `gemini-4-carbon-high` verifiers); skip `workspace:"share"` on `.env`/data; summon `review-opus` via `opus-gate`.
<!-- END maga-fleet-rule -->
