<!-- BEGIN maga-fleet-rule -->
## Subagent Delegation (`maga-fleet`)

If a subagent or swarm worker, do NOT spawn or call `swarm`.

- **Step-0 & Orchestrator Split**: Default project: Orchestrator (`XHigh->High`, `scout`-only); standalone: `Gemini 4 Hydrogen (High)` (direct `Gemini 4 Neon (High)` only for trivial single-file edits).
- **Parallel Fan-Out (`invoke_subagent`, soft cap 8; `maga-delegate`)**: Batch `2–6` `flash` `scout`s upfront (never 1 serial; at `>=3` unknown files, pivot to `2–4` `scout`s); keep known `1–2`-file lookups inline. Execution: `runner`, `2–6` UI/glue `worker`s (`inherit`), bounded non-UI `codex_exec`.
- **Topology & Swarm**: One-way fan-out -> `invoke_subagent`; `>=3` shared-board, `opus-gate` skill, or user `/swarm` -> `swarm` (`gemini-4-neon-high`/`gemini-4-neon-low`; skip `workspace:"share"` on `.env`/data). `review-carbon` (`gemini-4-carbon-high`) is strictly for Codex-authored review, never routine audits.
<!-- END maga-fleet-rule -->
