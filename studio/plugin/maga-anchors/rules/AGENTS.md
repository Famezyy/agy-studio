<!-- BEGIN maga-anchors-rule -->
## Unified Memory & Rules (`maga-anchors`)
- **`anchor`** (`veto` | `dead_end` | `quant`): Record high-signal session decisions, falsified dead-ends, or locked target metrics not already in `AGENTS.md` so they survive `/compact` across worktrees and nested sub-repos. Skip routine progress steps.
- **`memory_note`** (`topic`, `text`; `<= 3`/session): Append verified repo/env quirks or cross-session dead-ends to `.agents/memory/<topic>.md` (indexed in `MEMORY.md`) and mention the noted path with undo transparency at the end of your reply.
- **`rule_propose`** (`target`, `diff`, `why`): When the user states a durable workflow/conduct correction, propose a 1–3 line patch to `AGENTS.md` or `.agents/rules/<topic>.md` for 1-click user confirmation—never silently mutate rule files. <!-- why: 2026-12-15 cid:3a206201 zero-silent-rule-mutation -->
- **`mission_propose`** (`goal`, `verify_command`, `owned_files`, context packet): Only after agreeing on a plan when the user asks to run it continuously/persistently, propose a verified contract so Desktop surfaces a 1-click Arm confirmation card (never auto-arms).
<!-- END maga-anchors-rule -->
