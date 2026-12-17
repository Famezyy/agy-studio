# 长期工作记忆、项目规则与工作区整理

长对话经过多轮压缩后容易忘掉定好的约束与试错结论，已合入的会话和孤立 worktree 也会慢慢堆积。AGY Studio 把跨压缩锚点记忆、一键跨对话交接、按需项目规则与按仓库工作区整理串成一套本地闭环。

---

## 长期工作记忆与跨对话交接（`maga-anchors`）

`maga-anchors` 不在 `/compact` 前塞入冗长摘要，而是将高信号约束沉淀到会话锚点文件（`sessions/<cid>.md`），在压缩后与跨对话交接时精准恢复：

- **3 工具 `maga-anchors` MCP 服务**：
  - `anchor`（`veto` / `dead_end` / `quant`）：记录尚未写入 `AGENTS.md` / `GEMINI.md` 的用户硬约束、已证伪路径或量化指标。
  - `memory_note`（每会话最多 3 条）：把仓库环境特性或跨会话避坑经验追加到 `.agents/memory/<topic>.md`（由 `MEMORY.md` 索引），并在输入框上方提供一键 **撤销** 提示条。
  - `rule_propose`：把精简规则 diff 排队交由用户通过输入框上方 **采纳 / 忽略** 提示条显式确认，绝不静默改写规则文件。
- **压缩后精准重锚**：`/compact` 完成后，`maga-anchors` 通过一次性提醒按 `veto > quant > dead_end` 优先级注入受控锚点（`<= 12` 条、`<= 2,200` 字符），普通回合零扰动 Prompt Cache。
- **一键手动跨对话交接 v2**：随时在额度浮窗点击 **在新对话继续**。后台守护进程单趟装配交接上下文（`<= 36,000` 字符，零额外 LLM 调用）：完整保留最新原生 `CHECKPOINT`，带入 `G0..Gn` 用户原始需求、`.agents/locks.json` 与当前活跃 worktree 的实时 Git / 测试新鲜度（`CURRENT`/`STALE`/`FAILED`），严格区分活跃 worktree 与策略主仓根目录，并通过受信 nonce（`handoff-nonces.json`）在子对话首轮自动继承父会话锚点。

---

## 按仓库整理工作区

在 **总览页** 一键保持活跃仓库清爽，既不误碰未合入改动，也不会永久删除聊天：

- **按仓库收敛的总览卡片**：通过 `git-common-dir` 归并同一仓库下的所有 worktree，只展示当前仓库的陈旧已合入会话、孤立 worktree 与规则失效项，并提供直达其他待处理仓库的跳转入口。默认不查询远程 GitHub PR（按需加 `--include-prs` 开启）。
- **安全门槛与 Squash-Merge 识别**：已合入会话清理需满足 72 小时静默与提交时效门槛，自动跳过脏工作区、置顶/星标会话、运行中任务与活跃定时任务；孤立 worktree 扫描通过 `git cherry` 识别 squash-merge 已合入分支，清理目录的同时保留分支引用。
- **实时缓存与持久忽略**：规则失效检测按 `HEAD`、规则文件与 `learn-state` 实时缓存；按条目指纹（`chat:`、`wt:`、`rot:`）记录忽略状态，刷新后不反复打扰。
- **24 小时可撤销归档（界面 & CLI）**：批量整理始终采用可逆归档（绝不永久删除），并在总览卡片与命令行保留 24 小时撤销回执（默认 dry-run 预览，加 `--apply` 才会执行）：
  ```bash
  node studio/cli.mjs maintain --dir .
  node studio/cli.mjs maintain --dir . --archive-merged --apply
  node studio/cli.mjs maintain --undo --apply
  ```
