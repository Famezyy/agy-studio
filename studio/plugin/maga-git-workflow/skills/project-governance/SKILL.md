---
name: project-governance
description: 新建项目或接入已有仓库时，配置 AGY Studio 的 Git 工作流和项目门禁。
---

# AGY Studio 托管插件套件 · 项目治理（`project-governance`）

在 **设置 → Git 工作流** 中设置或清除项目级覆盖。集成方用 `getGitWorkflowPolicy` 查询策略、`setGitWorkflowPolicy` 更新策略、`initProjectGit` 初始化仓库。

| 模式 | 修改范围 |
| --- | --- |
| `observe` | 允许在当前检出目录日常编辑，仍检查无法撤销的操作与敏感信息。 |
| `protect-main` | 在受保护分支之外修改。 |
| `worktree-only` | 保持主检出目录停留在稳定分支（如 `main` 或运行常驻服务的集成分支），所有修改均在 `<repo>-wt/<slug>` 工作树完成。主目录运行常驻服务时选用此模式。 |

| 门禁 | 取值与作用 |
| --- | --- |
| `review` | `inherit` 继承全局 Opus 审查设置。`off`、`semi`、`auto` 分别指定关闭、半自动和自动审查。 |
| `shellLocks` | `hook` 由钩子执行命令锁，`launcher` 交给项目启动器。 |
| `remoteKill` | `guarded` 启用共享主机清理保护，`dedicated` 允许在专用主机上扩大清理范围。 |

新项目在 `observe` 下默认 `review: off`、`shellLocks: launcher`，其余模式默认 `review: inherit`、`shellLocks: hook`。远程清理均默认 `guarded`。

单独更新门禁时，向 `setGitWorkflowPolicy` 传入 `dirPath` 和 `gatesPatch`（如 `{ "review": "semi" }`）。传 `mode: 'default'` 清除项目覆盖。用 `localOnlyPaths` 列出允许本地编辑的临时文件或目录，路径相对于项目根目录。
