<!-- BEGIN maga-anchors-rule -->
## Unified Memory & Rules (`maga-anchors`)
- **`anchor`** (`veto` | `dead_end` | `quant`): Record high-signal session decisions, falsified dead-ends, or locked target metrics not already in `AGENTS.md` so they survive `/compact` across worktrees and nested sub-repos. Skip routine progress steps.
- **`memory_note`** (`topic`, `text`; `<= 3`/session): When conversation memory is enabled, append verified repo/env quirks or cross-session dead-ends to `.agents/memory/<topic>.md` (indexed in `MEMORY.md`) and mention the noted path with undo transparency at the end of your reply.
- **`rule_propose`** (`target`, `diff`, `why`): When the user states a durable workflow or conduct correction, queue a concise 1–3 line rule suggestion for explicit user review—prefer a local/untracked rule file (`.agents/rules/local-*.md`) for personal workflow preferences, route tracked repository rule edits through reviewed branch PRs, and never silently mutate rule files. <!-- why: 2026-12-15 zero-silent-rule-mutation -->
<!-- END maga-anchors-rule -->
