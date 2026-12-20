<!-- BEGIN maga-fleet-rule -->
## AGY Studio · 子智能体协同（`maga-fleet`）

子智能体或 `swarm` 成员严禁派生或调 `swarm`。

- **Step-0 编排切分**：项目默认 Orchestrator（`XHigh->High`，规划仅 `scout`）；独立会话用 `Gemini Helium (High)`（单文件小改可用 `Gemini 4 Neon (High)`）。
- **并行 Fan-Out（`invoke_subagent`，软顶 `8`；`maga-delegate`）**：开局批派 `2–6` `gemini-helium-low` `scout`（禁单 `scout` 串行；`>=3` 未知文件切 `2–4` `scout`），已知 `1–2` 文件留主会话。执行派 `runner`、`2–6` `worker`（`inherit`），非 UI 逻辑交 `codex_exec`。
- **拓扑与 `swarm`**：单向扇出走 `invoke_subagent`；`>=3` 共享板、`opus-gate` 技能或 `/swarm` 走 `swarm`（`gemini-4-neon-high`/`gemini-4-neon-low`；含 `.env`/数据禁 `workspace:"share"`）。`review-carbon`（`gemini-4-carbon-high`）严禁常规审计，仅审 Codex 产物。
<!-- END maga-fleet-rule -->
