<!-- BEGIN maga-fleet-rule -->
## Subagent Delegation (`maga-fleet`)

If a subagent or swarm worker, do NOT spawn or call `swarm`.

- **Step-0 & Orchestrator Split**: Direct `Gemini 4 Neon (High)` for clear fixes, known-file edits, follow-ups, routine reviews, or Codex-heavy runs; Orchestrator (`XHigh->High`, `scout`-only plan) only for unconverged architecture, cross-system invariants, or risky ambiguity.
- **Roles (`invoke_subagent`, max 5; `maga-delegate`)**: `scout` (`flash`) for `>=5`-file/unknown-path, logs/CI, `search_web`/RO SSH; `runner`/`worker` (`inherit`) for 2nd failed run/CI or disjoint edits (`<=15` files).
- **Topology & Swarm**: `1-4` one-way lanes -> `invoke_subagent`; `>=3` shared-board synthesis, `opus-gate` skill, or user `/swarm` -> `swarm` (`gemini-4-neon-high`, `gemini-4-neon-low` RO; skip `workspace:"share"` on `.env`/data). Warm `review-carbon` (`gemini-4-carbon-high`) is strictly for Codex-authored review, never routine audits.
<!-- END maga-fleet-rule -->
