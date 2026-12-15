---
trigger: model_decision
description: Activate whenever editing standalone managed plugins, hooks, MCP servers, or shared hook foundation bundles (studio/plugin/**, studio/build-hooks.mjs, studio/hook-core/**, or core/shared/** when bundled into hooks).
paths:
  - studio/plugin/**
  - core/shared/**
  - studio/build-hooks.mjs
  - studio/hook-core/**
---
# Standalone Managed Plugin & Hook Isolation Rules

- **100% self-contained & domain-neutral**: Files under `studio/plugin/<name>/**` may import ONLY `node:*` and relative paths inside their own plugin directory, and must never contain project-specific or research-specific terms (`srun`, `sbatch`, `latexmk`, `wt:new`, `Developer/MAGA`, etc.; enforced by Laws 2–3). <!-- why: 2026-12-08 law2-law3-plugin-neutrality -->
- **Generated shared foundation**: Never edit `**/core.gen.mjs` by hand; after modifying `core/shared/*.mjs` (when bundled into plugins) or `studio/hook-core/manifest.mjs`, run `npm run build:hooks` so generated bundles stay LF-normalized and fresh.
- **Hook manifest & 5-tool edit-matcher parity (`INV-01`)**: In `hooks.json`, tool events (`PreToolUse`, `PostToolUse`) wrap handlers in `{ matcher, hooks: [...] }`, and any matcher intercepting file edits (`edit_file` or `write_file`) must include all 5 canonical file-edit tools (`edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content`). Non-tool events (`SessionStart`, `PreInvocation`, `PostInvocation`, `Stop`) MUST be flat `{ type: "command", command, timeout }` objects without a nested `hooks` array. <!-- why: 2026-12-08 flat-nontool-hook-schema -->
- **Cross-platform CLI entry check (`INV-02`)**: Entry scripts executed via `process.argv[1]` must normalize `fs.realpathSync.native` (lowercased on `win32`) and never rely on `new URL(import.meta.url).pathname`.
- **RE2-only MCP schemas & hook matchers**: Antigravity parses MCP tool JSON Schema `pattern` fields and `hooks.json` matchers with RE2; never use lookarounds (`(?=`, `(?!`, `(?<=`, `(?<!`) or backreferences (`\1`), or Agent startup fails globally—express constraints with positive RE2 syntax + `maxLength` and validate extras in handlers. <!-- why: 2026-12-15 re2-mcp-schema-startup-crash -->
