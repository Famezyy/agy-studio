<!-- BEGIN maga-fleet-rule -->
## Subagent Delegation (`maga-fleet`)

If a subagent or swarm worker, do NOT spawn or call `swarm`.

- **Roles (`invoke_subagent`, max 5; `maga-delegate`)**:
  - `scout` (`flash`): `>=5`-file/unknown-path, logs/CI, `search_web`/RO SSH, or mechanical provenance facts (no verdicts).
  - `runner`/`worker` (`inherit`): 2nd failed run/CI or anchor-rich disjoint edits (execution only, never planning).
- **Orchestrator Split**: Pick Orchestrator at step 0; planning uses `scout` only, execution inherits Executor; sign-off uses `runner` evidence, `codex_review`/`review-opus`, or Planner Review checkpoint.
- **Discipline & Swarm**: Single-wave (`<=15` files); no `worker` pre-approval; fan out `2-4` (`>=2` clusters); relay `HANDOFF_NEEDED`; `kill` failed children. For `opus-gate` skill or user `/swarm`, pin `model` (`gemini-4-neon-high` authors, `gemini-4-carbon-high` reviewers), skip `workspace:"share"` on `.env`/data.
<!-- END maga-fleet-rule -->
