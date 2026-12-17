# Persistent Working Memory, Rules & Workspace Hygiene

Long threads lose hard-won decisions across multiple compactions, recurring fixes get repeated from scratch, and finished worktrees quietly pile up. AGY Studio connects persistent working memory, cross-chat milestone handoffs, on-demand project rules, and repo-level workspace hygiene into one local loop.

---

## Persistent Working Memory & Cross-Chat Handoff (`maga-anchors`)

Instead of stuffing bulky prose summaries before `/compact`, `maga-anchors` stores verified high-signal facts in per-session anchor logs (`sessions/<cid>.md`) and restores them precisely across compactions and chat handoffs:

- **3-Tool `maga-anchors` MCP Server**:
  - `anchor` (`veto` | `dead_end` | `quant`): records explicit user constraints, empirically falsified dead ends, or locked quantitative targets not already covered by `AGENTS.md` / `GEMINI.md`.
  - `memory_note` (`<= 3` / session): appends verified repo quirks or cross-session dead ends into `.agents/memory/<topic>.md` (indexed in `MEMORY.md`) with a one-click inline **Undo** chip above the composer.
  - `rule_propose`: queues concise rule diffs for explicit user approval via an inline **Apply / Dismiss** chip — never silently mutating rule files.
- **Bounded Post-Compaction Re-Anchoring**: after `/compact` completes, `maga-anchors` injects a compact one-shot reminder (`<= 12` prioritized items, `veto > quant > dead_end`, `<= 2,200` chars) to restore locked decisions without disturbing your prompt cache on normal turns.
- **One-Click Manual Milestone Handoff v2**: trigger **Continue in new chat** anytime from the Quota Popover. The daemon runs a single-pass assembler (`<= 36,000` chars, zero extra LLM calls) that preserves the full native `CHECKPOINT`, carries attributed `G0..Gn` user requests plus `.agents/locks.json` and live active-worktree Git / test-freshness (`CURRENT`/`STALE`/`FAILED`) state, separates active worktree from policy root, and lets `maga-anchors` inherit parent session anchors into the child chat via trusted nonces (`handoff-nonces.json`).

---

## Repo-Level Workspace Hygiene

Keep active repositories clean from the **Overview** page without risking unmerged work or deleting conversations permanently:

- **Repo-Scoped Overview Card**: groups sibling worktrees by repository (`git-common-dir`) so each repo surfaces only its own stale merged chats, orphan worktrees, and rule rot, alongside compact jump links to other repos with pending items. Remote GitHub PR lookups stay off by default (pass `--include-prs` to opt in).
- **Safety Gates & Squash-Merge Detection**: merged-chat cleanup requires a 72-hour idle and commit-age gate and excludes dirty worktrees, pinned/starred chats, active runs, and live schedules. Orphan worktree detection uses `git cherry` to catch squash-merged branches and cleans clean worktrees while keeping branch refs intact.
- **Real-Time Cache & Stable Dismissals**: rule-rot scans cache against `HEAD`, rule files, and `learn-state`; dismissed items (`chat:`, `wt:`, `rot:`) stay hidden across refreshes.
- **24-Hour Undo (UI & CLI)**: batch cleanup always uses reversible archiving (never permanent deletion) and retains a 24-hour undo receipt in both the Overview card and the CLI (dry-run by default; add `--apply` to execute):
  ```bash
  node studio/cli.mjs maintain --dir .
  node studio/cli.mjs maintain --dir . --archive-merged --apply
  node studio/cli.mjs maintain --undo --apply
  ```
