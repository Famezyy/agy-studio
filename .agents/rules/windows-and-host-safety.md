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
- **Windows 10/11 parity (`I13`) & `dev` handoff**: Handle Windows 8.3 short paths, non-ASCII profiles, Named Pipes, PowerShell quoting, `windowsHide: true`, directory junctions (`'junction'`) for untracked shared directories (never require file symlinks on Windows), and zero backdrop-blur under `win32` perf-lite mode. Do not blind-write fake-mocked Windows OS adapters on macOS—define the interface contract and explicit Windows stub on `dev`, then implement and live-verify on real Windows before merging `dev` → `main`. Never claim Windows live verification unless tested on real Windows.
