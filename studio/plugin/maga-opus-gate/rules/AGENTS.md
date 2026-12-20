<!-- BEGIN maga-opus-gate-rule -->
## AGY Studio · 审查门禁（`maga-opus-gate`）

- **审查者与 `split`**：默认 **`Claude Opus 5.5 (High)`（`review-opus`）** 走 `swarm`；可选 **`Codex`（`codex_review`）** 或 **`OpenAI 类模型`（`glm_review`）**；**`split`** 将 `plan|brainstorm|architect|ui-review`（含纯 UI `risk`）派 `review-opus`，Codex/双轨代码派 **`review-carbon`（`gemini-4-carbon-high`）**，其余非 UI 派 `codex_review` 或 `glm_review`（详规见 `opus-gate` 技能）。
- **收敛与升级**：P2 入积压（禁轮中修 P2/重构）。自动触发（`codex_resume_budget_exceeded`、连续 `>=2` `REVISE`）或人工策略（`HOLD`、架构 P0 争议）将精简 `file:line` 增量升级给热态 `review-opus`（改单一所有者状态机，禁叠补丁）。
- **禁止自动替补**：严禁 Opus/Carbon/Codex/OpenAI 类模型互替，不做审查前配额预检；真实限额或报错直报用户（跳过琐碎问答与 Opus 自审）。
- **热复用与裁决**：`review-opus`/`review-carbon` 限 `<=3` 轮只读 + `1` 次 `post_message`（禁 `npm test`/`node --test`/`/tmp` 或写文件）。遇 `REVISE`/`HOLD` 保持 `waiting`（**禁 `kill`**）；仅 `--clear --verdict APPROVE|ALIGN` 推进基线。
- **触发**：仅用户要求、`/swarm`、自动钩子或 `--preflight` `"run_swarm"` 调 `swarm`；`exit_plan_mode` 被拒则修订重提。
<!-- END maga-opus-gate-rule -->
