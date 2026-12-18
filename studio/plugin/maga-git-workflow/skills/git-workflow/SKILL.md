---
name: git-workflow
description: 通过通用 `wt.mjs` 在任意 Git 仓库并行使用工作树，按 `observe`、`protect-main` 或 `worktree-only` 保护分支。
---

# AGY Studio 托管插件套件 · 并行工作树与分支保护（`git-workflow`）

将并行任务隔离在兄弟工作树 `<repo>-wt/<slug>` 中，无需为仓库单独编写脚本或配置。

## 在控制台或设置中按项目选择策略

- **`observe`（默认）**。允许日常修改，拦截向受保护分支（`main`、`master`、`origin/HEAD`）强推。AGY Studio 按会话自动追踪关联工作树。
- **`protect-main`**。禁止在受保护分支直接编辑文件或执行 `git commit`，使用特性分支或工作树。
- **`worktree-only`**。保持主检出目录停留在稳定分支（如 `main` 或运行常驻服务的集成分支），所有修改均在 `<repo>-wt/<slug>` 工作树完成。

## 常用命令

```bash
WT="$HOME/.gemini/config/plugins/maga-git-workflow/bin/wt.mjs"

# 只读查询生效策略和已有工作树
node "$WT" policy --repo "$(pwd)"
node "$WT" list --repo "$(pwd)"

# 创建隔离工作树，支持 feat/<slug> 或自定义分支名
node "$WT" new feat/my-task --repo "$(pwd)"

# 整理提交并线性合入后，清理干净的工作树和已合入分支
node "$WT" clean feat/my-task --repo "$(pwd)" --delete-branch
```

仅当清理被拒的唯一原因是本会话刚在该目录活动，才加 `--force-active` 重试。

## 提交与推送

- 按 Conventional Commits 写标题 `<type>(<scope>): <imperative summary>`（祈使句，`<= 72` 个字符）。多文件或行为变更附 `2–5` 条正文，说明改动及原因。
- 用 `rebase` 或 `squash` 将修补、审查调整和 CI 微调归入对应逻辑提交，执行 `git merge --ff-only <branch>` 或 `git merge --squash` 线性合入。`--no-ff` 仅限需保留作者归属的外部贡献者 PR。
- 在 `git push origin main` 或打发布标签前，检查 `git log --oneline origin/main..HEAD`，整理未推送的零散修补和重复合并提交，用 `git diff <old-sha> HEAD` 确认文件树一致。严禁改写已推送的提交。

## 边界与应急开关

- 仓库含 `node_modules` 时，创建工作树会链接该目录，并将 `/node_modules` 写入未追踪的 `.git/info/exclude`。Python、Rust、Go、LaTeX 仓库保持原样。
- 客户端钩子防止本地误改和强推。关键仓库仍须启用远端分支保护。
- `MAGA_ALLOW_MAIN_COMMIT=1` 允许明确指定的受保护分支提交。`MAGA_ALLOW_PRIMARY_CHECKOUT=1` 允许在主检出目录执行 `git bisect` 等操作。
- `MAGA_ALLOW_LEASE_PUSH=1` 仅在用户明确批准整理受保护分支历史时放行 `--force-with-lease`。严禁借此使用 `--force`、`-f`、`+refspec` 盲推或删除分支。
