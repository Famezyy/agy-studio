---
name: anchors
description: 管理会话锚点、`.agents/memory/` 主题卡、`.agents/rules/` 一键提案、Why-Pin 规则保护和 `.agents/locks.json` 确定性锁。
---

# AGY Studio 托管插件套件 · 统一记忆与防漂移（`anchors`）

`maga-anchors` 以宿主原生文件为唯一依据，让长程任务跨会话和 `/compact` 保留关键裁决与规则。

## 三个只追加的 MCP 工具

1. `anchor({ kind: "veto" | "dead_end" | "quant", text })` 将用户否决、已证伪路径或锁定指标追加到 `sessions/<cid>.md`。只按会话 ID 定位，切换兄弟工作树或嵌套子仓的工作目录不影响归属。压缩后最多重新注入 12 条高优先级记录。
2. `memory_note({ topic, text })` 将实测环境特性或已核实的死胡同追加到 `<mainRoot>/.agents/memory/<topic>.md`，自动索引至 `MEMORY.md`。兄弟工作树通过目录符号链接或联接点实时共享。每会话 `<= 3` 条，回复末尾注明路径和一键撤销入口 `Undo`。
3. `rule_propose({ target, diff, why })` 提交 `1–3` 行规则补丁，目标为 `AGENTS.md`、`GEMINI.md` 或 `.agents/rules/<slug>.md`。通过单行 `[Apply] [Dismiss]` 提示确认，未经用户明确批准严禁改写规则。

## Why-Pin 跨会话保护

用行内标记 `<!-- why: ... -->` 记录关键约束的依据，例如 `<!-- why: YYYY-MM-DD cid:xxxx rationale -->`。编辑 `AGENTS.md`、`GEMINI.md`、`.agents/rules/*.md` 或 `SKILL.md` 时，若删除带标记的条款或关键禁止性条款，需迁移至另一份 `.agents/rules/*.md` 或声明 `<!-- retire: reason -->`。否则 `PreToolUse` 会以 `force_ask` 展示原始依据并请求确认。

## 确定性锁

`.agents/locks.json` 中的 `lockedFiles`、`paramLocks`（`KEY=val` 或 `--flag`）和 Shell 禁用模式 `bannedPatterns`（`Tombstones`）由 `PreToolUse` 直接检查，命中即 `force_ask`，无需模型判断。
