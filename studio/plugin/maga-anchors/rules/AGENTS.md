<!-- BEGIN maga-anchors-rule -->
## AGY Studio · 统一记忆与防漂移规则（`maga-anchors`）

- **`anchor`**（`veto` | `dead_end` | `quant`）：记录未写入 `AGENTS.md` 的高信号会话裁决、已证伪死胡同或锁定指标，确保跨 `/compact`、兄弟 worktree 与嵌套子仓不丢失；跳过常规进度流水账。
- **`memory_note`**（`topic`、`text`；`<= 3` 条/会话）：开启对话记忆时，将已核实的仓库/环境怪癖或跨会话死胡同追加到 `.agents/memory/<topic>.md`（自动索引至 `MEMORY.md`），并在回复末尾注明路径与可撤销提示。
- **`rule_propose`**（`target`、`diff`、`why`）：用户提出长期流程或行为纠偏时，排队提交 `1–3` 行精简规则建议供人工确认——个人偏好优先落未追踪的 `.agents/rules/local-*.md`，受追踪规则走分支 PR，严禁静默改写规则文件。 <!-- why: 2026-12-15 zero-silent-rule-mutation -->
<!-- END maga-anchors-rule -->
