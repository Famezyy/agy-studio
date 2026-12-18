<!-- BEGIN maga-auto-compact-rule -->
## AGY Studio · 自动上下文压缩（`maga-auto-compact`）

- 上下文达到配置阈值（默认 `80%`）后，自动压缩仅在自然回合结束（`Stop`）的两种场景触发 `/compact`（或显示确认胶囊）：后台定时等待剩余 `>= 6m`，或已干净回复用户且无活跃任务/等待——严禁打断任务中途执行。压缩前不得另写总结，将后续唤醒计划直接写入正常回合简报。
- 压缩后交接或新建顶层会话时，加载 `conversations` 技能并显式传入旗舰模型 ID（如 `gemini-4-neon-xhigh`）——严禁传 `"model": "pro"`（会路由到 Hydrogen），严禁直开 `claude-opus-*` 顶层会话（需 Opus 讨论时开常规会话并经 `opus-gate` 召 `review-opus`）。
<!-- END maga-auto-compact-rule -->
