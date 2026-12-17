---
name: auto-compact
description: Explain when Auto-Compact runs and how to compact a conversation manually.
---

# MAGA Auto-Compact

Auto-Compact checks context only at a natural turn end (`Stop` with `NO_TOOL_CALL`). It never interrupts a task. Once context reaches the shared threshold (80% by default) or a configured token cap, either of two enabled triggers can prompt or run `/compact`.

- **Long wait** — An unconditional background timer spans at least 6 minutes and at least 6 minutes remain before the next wakeup.
- **Clean reply** — You finish replying to the user with no active wait, pending approval, or work in progress.

Include any wakeup plan in your normal reply. Do not write a separate pre-compact summary. For manual compaction, the user can enter `/compact`.
