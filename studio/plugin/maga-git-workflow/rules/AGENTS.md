<!-- BEGIN maga-git-workflow-rule -->
## AGY Studio · Git 工作树与提交卫生（`maga-git-workflow`）

- 在 `protect-main` 或 `worktree-only` 仓库中，所有代码修改与提交必须路由至特性分支或兄弟 worktree（使用仓库文档命令、`~/.gemini/config/plugins/maga-git-workflow/bin/wt.mjs` 或 `git worktree add`）。
- **提交规范与线性历史**：采用 Conventional Commits（`<type>(<scope>): <summary>`，`<= 72` 字符；多文件改动附简要要点正文）。推送 `main` 或打发布 tag 前，先核查 `origin/main..HEAD`，将未推送的修补提交、CI 微调与重复 `--no-ff` 合并气泡整理为清晰线性的逻辑提交（`--ff-only` 或 `--squash`；`--no-ff` 仅保留给外部贡献者 PR）。严禁改写已推送到远程的历史提交。
<!-- END maga-git-workflow-rule -->
