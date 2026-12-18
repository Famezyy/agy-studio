---
trigger: model_decision
description: 编辑 daemon 服务、SQLite/transcript 读取器、安装器、Git/worktree 工具或 macOS/Windows 跨平台路径（core/daemon.mjs、core/daemon/**、core/shared/{git-paths,sqlite}.mjs、core/install/**、install.*、studio/host/**）时激活。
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
# 宿主安全、测试隔离与双端对齐规范

- **宿主软失败读取与 SQLite 纪律**：所有宿主 schema 假设须经 `studio/host/contracts.mjs`（`safeMode` 熔断）。读取 Antigravity SQLite 一律走 `withReadOnlySqlite`（`core/shared/sqlite.mjs`），复制 DB 与 `-wal`（刻意省略 `-shm` 由只读恢复重建）或只读不可变打开，并在 `finally { db.close() }` 内关闭句柄。 <!-- why: 2026-11-28 inv04-sqlite-discipline -->
- **Git 根目录与 worktree 解析**：统一经 `findGitRootsNoSpawn`（`core/shared/git-paths.mjs`）解析仓库根。严禁假设 `.git` 是目录或存在 `commondir`——无 `commondir` 的 `.git` 指针文件仅在 `gitDir` 匹配 `.../.git/worktrees/<name>` 时才视为关联 worktree，确保子模块与 `--separate-git-dir` 隔离。
- **测试隔离 Language Server（`INV-09`）**：严禁写 `opts.lsAddress || process.env.ANTIGRAVITY_LS_ADDRESS`，必须判 `opts.lsAddress !== undefined ? opts.lsAddress : process.env.ANTIGRAVITY_LS_ADDRESS`，确保隔离测试永不命中真实 LS。 <!-- why: 2026-12-11 inv09-hermetic-ls-isolation -->
- **双端对齐（`I13`）与 `dev` 对称交接（`darwin` ⇄ `win32`）**：妥善处理 Windows 8.3 短路径、非 ASCII 用户名、Named Pipes、PowerShell 转义、`windowsHide: true`、未追踪共享目录 junction（Windows 不得强求文件软链）及 `win32` 轻性能模式零 backdrop-blur。严禁盲写假 mock 冒充对端适配——先开发端在 `dev` 定义共享契约与本端实现，并留显式 `TODO(parity:darwin)` / `TODO(parity:win32)` 占位；对端拉取 `dev` 补齐实机验证并清零后方可合入 `main`。未在对应系统实机运行严禁宣称通过。
