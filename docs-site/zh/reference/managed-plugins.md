# AGY Studio 托管插件套件

AGY Studio 将托管插件同步到 `~/.gemini/config/plugins/`（Windows 下为 `%USERPROFILE%\.gemini\config\plugins\`），通过 `stableNodePath()` 将钩子命令固定到稳定的 Node.js 可执行文件。同步可重复执行，个人规则文件 `~/.gemini/AGENTS.md` 保持原样。

## 插件与钩子清单（由源码自动提取）

<!-- BEGIN GENERATED:PLUGINS -->
| 插件名 | 安装方式 | 挂载 Hook | 内置技能 / 子代理 | 职责说明 |
| :--- | :--- | :--- | :--- | :--- |
| `maga-opus-gate` | 默认安装 | `PreToolUse`, `PostToolUse`, `Stop` | 技能 `opus-gate` | Quota-guarded Claude Opus 5.5 & optional Codex architecture, debugging & audit checkpoints for Antigravity 2.0. |
| `maga-auto-compact` | 默认安装 | `Stop` | 技能 `auto-compact` | Cache-aware automatic /compact before long schedule waits and on high context usage. |
| `maga-git-workflow` | 默认安装 | `SessionStart`, `PreToolUse` | 技能 `git-workflow`, 技能 `project-governance` | Zero-pollution tiered branch protection, parallel worktree management & per-conversation attribution across all Antigravity Git repositories. |
| `maga-anchors` | 默认安装 | `PreToolUse`, `PostToolUse`, `PreInvocation`, `Stop` | 技能 `anchors` | Three-tool unified session anchors, topic memory, Why-Pin rule guard, and deterministic .agents/locks.json PreToolUse guard. |
| `maga-fleet` | 默认安装 | 无 Hook | 技能 `maga-delegate`, 子代理 `runner`, 子代理 `scout`, 子代理 `worker` | AGY Studio background parallel & clean-context subagent delegation (scout, runner, worker). |
| `maga-fast-io` | 默认安装 | 无 Hook | 无 | Default-on, toggleable cross-platform agent conduct, plain-language reporting, honest verification, and progress rhythm rules. |
| `maga-codex` | 可选 (`codexPluginEnabled`) | `PreToolUse` | 技能 `codex-exec`, 技能 `codex-review` | Worktree-isolated non-UI coding (codex_exec / codex_resume) and read-only cross-family review (codex_review) via local OpenAI Codex CLI with relay repo allowlist and orphan-proof process cleanup. |
| `maga-browser` | 可选 (`browserPluginEnabled`) | 无 Hook | 无 | Structured browser automation tools routing isolated named Chrome slots and paired personal Chrome profiles through the local Automation Broker. |
| `maga-computer-use` | 可选 (`computerUsePluginEnabled`) | 无 Hook | 子代理 `gui-operator` | Window-scoped desktop GUI automation routed through the AGY Studio Automation Broker with browser policy isolation, mixed-DPI mapping, and human takeover guards. |
<!-- END GENERATED:PLUGINS -->

---

## 启停与管理

- **默认安装**。执行 `install` 或 `deploy` 时自动同步 6 个默认插件。用 `--no-rules` 或 `-NoRules` 关闭 `maga-fast-io`，用 `--with-rules` 或 `-WithRules` 重新启用。
- **可选安装**。在设置中通过 `codexPluginEnabled`、`browserPluginEnabled`、`computerUsePluginEnabled` 分别启用 Codex 协作、浏览器自动化和原生桌面自动化。
- **局部或全局开关**。在 AGY Studio 设置中可单独关闭门禁或切换到仅提示模式。运行 `npm run studio:off` 可保留插件并暂停界面增强。
- **完整清理**。执行 `node studio/cli.mjs rollback` 或卸载脚本即可移除全部托管插件，保留个人聊天数据与原配置。
