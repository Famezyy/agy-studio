# AGY Studio（`agy-studio`）— 架构与开发治理规范

面向 **Google Antigravity Desktop 2.0** 的零侵入 **macOS & Windows 10/11** 增强套件 + 远程控制伴侣，同时也是 9 个 `studio/plugin/maga-*` 托管插件的唯一源码真源。

> **核心红线**：严禁修改 `/Applications/Antigravity.app`、`Antigravity.exe`、`app.asar`、`~/.gemini/config/config.json` 或 `antigravity_state.pbtxt`。

## 1. 分层架构（`npm run test:invariants` 强制校验 Laws 1–8）
- **L0**（`studio/shared/*.mjs`、`remote/shared/protocol.mjs`）：同构纯逻辑，禁止依赖 `node:*` 或在导入时产生 DOM 副作用。
- **L1**（`core/shared/*.mjs`）：仅依赖 `node:*` + L0（FS、路径 containment、Git/worktree、SQLite、脱敏、proto-wire、shell 解析）。
- **L2**（`core/daemon.mjs`、`core/daemon/**`、`remote/gateway/`）：统一 RPC 注册表与 `studio-prefs.json`；禁止导入 `studio/plugin/**`。
- **L2p**（`studio/plugin/maga-*`）：AGY Studio 托管插件套件，100% 自包含、领域中立（仅依赖 `node:*` + 本插件目录；共享 L1 经 `npm run build:hooks` 生成 `**/core.gen.mjs`；通过 `npm run deploy` 同步至 `~/.gemini/config/plugins/`，严禁手改已部署副本）。
- **L3**（`desktop/`、`studio/styles/`、`user/custom.css`、`remote/pwa/src/`、`remote/android/`）：纯 DOM `desktop/` → `user/custom.js`，单一 `MagaKernel` 观察器，`--agy-z-*` 令牌，`!important` 仅允许出现在 `studio/styles/host-overrides.css`。

## 2. 领域按需规则（改动对应目录前先读）
- **桌面 UI / CSS / PWA**（`desktop/**`、`studio/shared/dom-kit.mjs`、`studio/styles/**`、`user/custom.css`、`remote/pwa/**`）：`.agents/rules/ui-pure-dom.md`。
- **Daemon / SQLite / Git / 安装器**（`core/daemon*`、`core/shared/{git-paths,sqlite}.mjs`、`core/install/**`、`install.*`、`studio/host/**`）：`.agents/rules/windows-and-host-safety.md`。
- **托管插件 / 钩子 / MCP**（`studio/plugin/**`、`studio/build-hooks.mjs`、`studio/hook-core/**`）：`.agents/rules/plugin-isolation.md`。

## 3. 防膨胀六原则
1. **单一主路径**：直接扩展 `desktop/`、`core/daemon/services/`、`studio/shared/rpc-contract.mjs` 与 `studio-prefs.json`，禁止新增垫片、旧 RPC 别名或影子配置；保持 `maga-remote/1` 增量可选、Android 为薄壳。
2. **优先复用**：先查 `core/shared/{fs-atomic,platform-paths,git-paths,sqlite,sanitize,shell-parser,proto-wire}.mjs`、`core/daemon/stores/{process,conversation-state}.mjs`、`desktop/core/{dom,env,composer-dom}.mjs` 与 `studio/shared/dom-kit.mjs`。
3. **干净拆分**：单模块目标 `< 800` 行，CI 强制校验 `test/size-baseline.json`；禁止压缩格式或拼凑无关逻辑绕过行数上限。
4. **构建产物不追踪**：保持 `user/custom.js`、`**/core.gen.mjs`、`remote/pwa/dist/` 与 `dist/` 未追踪。
5. **最小隔离测试**：统一在 `mkdtemp` 内运行，远离 `~/.gemini` 与真实 LS（`opts.lsAddress !== undefined`），每次修复补 1 条最小回归测试。
6. **及时清理死路径**：同一 PR 内删除被替代的代码、CSS、RPC、配置项、测试与文档（或在 `COMPAT_SHIMS`/`STATE_REGISTRY` 标注 `removeIn`）。

## 4. 双端 `dev` → `main` 工作流与校验
- **分支约定**：`dev` 是 Mac 与 Windows 共享的日常集成分支（开发机主仓常驻干净 `dev` 执行 `git pull --rebase`、合并验收与本机部署——`npm run install-all` / `npm run deploy` 原生放行干净主仓 `dev`；`worktree-only` 模式下允许主仓在 `main` 与 `dev` 间切换并自动从 `dev` 经 `wt:new` 拉出兄弟 worktree 进行修改，严禁在主仓直接编辑或提交）。`main` 保持受保护且始终可发版，仅双端验收通过且清零 `TODO(parity:...)` 的批次经 `--ff-only` 从 `dev` 晋升 `main` 后打 `v*` tag。通用 Conventional Commits 与线性整理规范遵循 `maga-git-workflow`。
- **双端对称适配交接（`darwin` ⇄ `win32`）**：跨平台逻辑一次编写并经 `npm run test:changed` + CI 验收；真 OS 专属适配器（安装器、服务、CDP 启动、系统弹窗）由先开发端完成共享契约 + 本端实现，并在 `dev` 留显式 `TODO(parity:darwin)` 或 `TODO(parity:win32)` 占位（严禁盲写假 mock 敷衍另一端）；对端拉取 `dev` 补齐实机验证并清零后方可晋升 `main`。
- **按平台路由的分层测试**：`dev` 日常跑受影响测试（`npm run test:changed`；CI 跑 `preflight` + `test-affected`）；晋升 `dev` → `main` 前跑全量双端矩阵：
```bash
npm run build && npm run test:invariants && npm test && npm run test:smoke
```
更新 `CHANGELOG.md` 的 `[Unreleased]`；UI/CSS/宿主改动必须实机验收（`npm run probe:host`、Chrome E2E 或截图）；未在真实 Windows 跑过严禁宣称 Windows 实机通过。详见 `CONTRIBUTING.md`。
