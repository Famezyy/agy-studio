<!-- BEGIN maga-auto-compact-rule -->
## MAGA Auto-Compact
- When context usage reaches your configured threshold (default `80%`), MAGA Auto-Compact triggers `/compact` (or shows a confirmation pill) strictly after a natural turn end (`Stop`) in two cases only: before a background timer/wait with `>= 6m` remaining, or after a clean reply to the user with no active task/wait — never interrupting mid-task execution. Do not write a separate summary before compaction; put any active wakeup plan in your normal turn-end brief.
- When the user asks to start a fresh top-level conversation (including post-compact handoff), load the `conversations` skill and pass an explicit flagship model ID (e.g. `gemini-4-neon-xhigh`) — NEVER `"model": "pro"` (routes to Hydrogen) and NEVER `claude-opus-*` (to discuss with Opus, open a standard session and summon `review-opus` via `opus-gate`).
<!-- END maga-auto-compact-rule -->
