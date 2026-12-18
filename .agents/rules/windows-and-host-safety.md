---
trigger: model_decision
description: Activate whenever editing daemon services, SQLite/transcript readers, installers, Git/worktree helpers, or cross-platform Windows/macOS paths (core/daemon.mjs, core/daemon/**, core/shared/{git-paths,sqlite}.mjs, core/install/**, install.*, studio/host/**).
paths:
  - core/daemon.mjs
  - core/daemon/**
  - core/shared/git-paths.mjs
  - core/shared/sqlite.mjs
  - core/install/**
  - studio/host/**
  - install.mjs
  - install.sh
  - install.ps1
---
# Host Safety, Hermeticity & Dual-OS Parity Rules

- **Fail-soft host reads & SQLite discipline**: Route host schema assumptions through `studio/host/contracts.mjs` (`safeMode` tripwire). Read Antigravity SQLite databases via `withReadOnlySqlite` (`core/shared/sqlite.mjs`), which copies the DB and `-wal` (deliberately omitting `-shm` so SQLite rebuilds it during read-only recovery) or opens immutable read-only, and always closes handles inside `finally { db.close() }`. <!-- why: 2026-11-28 inv04-sqlite-discipline -->
- **Git root & worktree resolution**: Resolve repository roots via `findGitRootsNoSpawn` (`core/shared/git-paths.mjs`). Never assume `.git` is a directory or that `commondir` exists—only treat a `.git` pointer file without `commondir` as a linked worktree when `gitDir` matches `.../.git/worktrees/<name>`, keeping sibling submodules and `--separate-git-dir` isolated.
- **Hermetic Language Server isolation (`INV-09`)**: Never write `opts.lsAddress || process.env.ANTIGRAVITY_LS_ADDRESS`; always check `opts.lsAddress !== undefined ? opts.lsAddress : process.env.ANTIGRAVITY_LS_ADDRESS` so hermetic tests never hit the live Language Server. <!-- why: 2026-12-11 inv09-hermetic-ls-isolation -->
- **Dual-OS parity (`I13`) & symmetric `dev` handoff (`darwin` ⇄ `win32`)**: Handle Windows 8.3 short paths, non-ASCII profiles, Named Pipes, PowerShell quoting, `windowsHide: true`, directory junctions (`'junction'`) for untracked shared directories (never require file symlinks on Windows), and zero backdrop-blur under `win32` perf-lite mode. Never blind-write fake-mocked OS adapters for the other platform—whichever OS develops first defines the shared contract + current-OS implementation on `dev` and leaves an explicit peer stub marked `TODO(parity:darwin)` or `TODO(parity:win32)`; the peer machine pulls `dev`, completes & live-verifies its adapter, and clears all `TODO(parity:...)` markers before merging `dev` → `main`. Never claim live verification on an OS you did not run on.
