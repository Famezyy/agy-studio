---
name: anchors
description: 管理会话锚点、`.agents/memory/` 主题卡、`.agents/rules/` 一键提案、Why-Pin 规则保护和 `.agents/locks.json` 确定性锁。
---

# AGY Studio 托管插件套件 · 统一记忆与防漂移（`anchors`）

`maga-anchors` 以宿主原生文件为唯一依据，让长程任务跨会话和 `/compact` 保留关键裁决与规则。

## 四个 MCP 工具

1. `anchor({ kind: "veto" | "dead_end" | "quant", text, scope?, when? })` 将自包含的裁决、已证伪路径或锁定指标追加到 `sessions/<cid>.md`（附生效前提 `when` 与仓库/分支元数据）。按会话 ID 隔离防漂移（压缩后最多重注 12 条）；仅顶层主对话的 `scope: "project"` 条目汇入项目 `k/5` 待提炼候选池。
2. `memory_note({ topic, text, replaces?, source? })` 将已核实的跨对话死胡同或环境怪癖写入 `<mainRoot>/.agents/memory/<topic>.md` 并更新 `MEMORY.md` 索引。每会话 `<= 3` 条，单卡 `<= 12` 条、单项目 `<= 15` 卡、索引 `<= 2,500` 字；满额拒写并返回现有可替换 ID，通过 `replaces` 原位替换机器行（手写行与 `<!-- pin -->` 不可覆盖，撤销时完整还原）；晋升候选锚点时附 `source: "anc:..."`。
3. `anchor_dismiss({ anchorId, reason? })` 在记忆提炼评审中将过时、含糊、一次性或未入选的项目候选锚点标记为 `discarded` 结案。
4. `rule_propose({ target, diff, why })` 提交 `1–3` 行规则补丁，目标为 `AGENTS.md`、`GEMINI.md` 或 `.agents/rules/<slug>.md`。通过项目页原地审阅确认，未经用户明确批准严禁改写规则。

## Why-Pin 跨会话保护

用行内标记 `<!-- why: ... -->` 记录关键约束的依据，例如 `<!-- why: YYYY-MM-DD cid:xxxx rationale -->`。编辑 `AGENTS.md`、`GEMINI.md`、`.agents/rules/*.md` 或 `SKILL.md` 时，若删除带标记的条款或关键禁止性条款，需迁移至另一份 `.agents/rules/*.md` 或声明 `<!-- retire: reason -->`。否则 `PreToolUse` 会以 `force_ask` 展示原始依据并请求确认。

## 确定性锁

`.agents/locks.json` 中的 `lockedFiles`、`paramLocks`（`KEY=val` 或 `--flag`）和 Shell 禁用模式 `bannedPatterns`（`Tombstones`）由 `PreToolUse` 直接检查，命中即 `force_ask`，无需模型判断。
