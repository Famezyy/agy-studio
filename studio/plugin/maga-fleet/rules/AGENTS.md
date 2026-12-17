<!-- BEGIN maga-fleet-rule -->
## Subagent Delegation (`maga-fleet`)

If a subagent or swarm worker, do NOT spawn or call `swarm`.

- **Step-0 & Orchestrator Split**: Direct `Gemini 4 Neon (High)` for clear fixes, known-file edits, or Codex runs; Orchestrator (`XHigh->High`, `scout`-only) only for unconverged architecture or invariants.
- **Single-Agent First (`invoke_subagent`, max 5; `maga-delegate`)**: `1 scout` (`flash`) for unknown paths/`>=5` files/logs/`search_web`/RO SSH; `1 runner` (`inherit`) before failure on loops; non-UI logic -> `codex_exec`; UI/glue -> `worker` (`inherit`, disjoint, `<=15` files).
- **Topology & Swarm**: `1-4` one-way lanes -> `invoke_subagent`; `>=3` shared-board synthesis, `opus-gate` skill, or user `/swarm` -> `swarm` (`gemini-4-neon-high`, `gemini-4-neon-low` RO; skip `workspace:"share"` on `.env`/data). Warm `review-carbon` (`gemini-4-carbon-high`) is strictly for Codex-authored review, never routine audits.
<!-- END maga-fleet-rule -->
