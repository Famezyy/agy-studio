---
name: anchors
description: Manage unified session anchors, on-demand .agents/memory/ topic cards, 1-click .agents/rules/ proposals, Why-Pin rule guards, and deterministic .agents/locks.json guards.
---

# Unified Rules, Memory & Anti-Drift (`maga-anchors`)

Keep long-horizon engineering and research sessions immune to compaction amnesia and cross-session rule erosion using host-native files as the sole source of truth.

## 1. Three Append-Only MCP Primitives
1. **`anchor({ kind: "veto" | "dead_end" | "quant", text })`**: Appends a session-scoped constraint to `sessions/<cid>.md` (keyed strictly by conversation ID, immune to sibling-worktree or nested-subrepo CWD shifts) and re-injects up to 12 high-priority items after `/compact`.
2. **`memory_note({ topic, text })`**: Appends an empirical environment quirk or verified dead-end to `<mainRoot>/.agents/memory/<topic>.md` (auto-indexed in `MEMORY.md`, shared live across sibling worktrees via directory symlink/junction, reversible via 1-click Undo).
3. **`rule_propose({ target, diff, why })`**: Queues a 1–3 line normative rule patch targeting `AGENTS.md`, `GEMINI.md`, or `.agents/rules/<slug>.md` and surfaces a single-line inline confirmation chip (`[Apply] [Dismiss]`)—never mutating rules without explicit user approval.

## 2. Why-Pin Cross-Session Rule Guard (`<!-- why: ... -->`)
Load-bearing constraints carry an inline provenance pin (`<!-- why: YYYY-MM-DD cid:xxxx rationale -->`). Edits to `AGENTS.md`, `GEMINI.md`, `.agents/rules/*.md`, or `SKILL.md` that delete a pinned or load-bearing negative clause without migrating it to another `.agents/rules/*.md` file or declaring `<!-- retire: reason -->` trigger a `PreToolUse` `force_ask` confirmation showing the original rationale.

## 3. Deterministic Locks (`.agents/locks.json`)
Zero-LLM `PreToolUse` `force_ask` guard protecting `lockedFiles`, `paramLocks` (`KEY=val` / `--flag`), and shell `bannedPatterns` (`Tombstones`).
