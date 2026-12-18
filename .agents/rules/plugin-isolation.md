---
trigger: model_decision
description: 编辑 AGY Studio 独立托管插件、钩子、MCP 服务或共享钩子基础包（studio/plugin/**、studio/build-hooks.mjs、studio/hook-core/** 或被打包进钩子的 core/shared/**）时激活。
paths:
  - studio/plugin/**
  - core/shared/**
  - studio/build-hooks.mjs
  - studio/hook-core/**
---
# AGY Studio 托管插件与钩子隔离规范

- **100% 自包含且领域中立**：`studio/plugin/<name>/**` 仅允许导入 `node:*` 及插件目录内相对路径，严禁出现单项目或个人科研专属词汇（如 `srun`、`sbatch`、`latexmk`、`冒烟`、`wt:new`、`Developer/MAGA` 等；由 Laws 2–3 强制校验）。 <!-- why: 2026-12-08 law2-law3-plugin-neutrality -->
- **共享基础包自动生成**：严禁手改 `**/core.gen.mjs`；改动被打包进插件的 `core/shared/*.mjs` 或 `studio/hook-core/manifest.mjs` 后，必须运行 `npm run build:hooks` 保持产物 LF 换行且最新。
- **钩子清单与 5 工具编辑匹配器对齐（`INV-01`）**：`hooks.json` 中工具类事件（`PreToolUse`、`PostToolUse`）须包在 `{ matcher, hooks: [...] }` 内，且拦截文件编辑的 matcher 必须覆盖全部 5 个标准编辑工具（`edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content`）。非工具生命周期事件（`SessionStart`、`PreInvocation`、`PostInvocation`、`Stop`）必须为扁平 `{ type: "command", command, timeout }` 对象，禁止嵌套 `hooks` 数组。 <!-- why: 2026-12-08 flat-nontool-hook-schema -->
- **跨平台 CLI 入口校验（`INV-02`）**：经 `process.argv[1]` 执行的入口脚本必须对 `fs.realpathSync.native` 归一化（`win32` 转小写），严禁依赖 `new URL(import.meta.url).pathname`。
- **MCP Schema 与钩子 Matcher 仅限 RE2 语法**：Antigravity 使用 RE2 编译 MCP 工具 JSON Schema 的 `pattern` 与 `hooks.json` matcher；严禁使用环视（`(?=`、`(?!`、`(?<=`、`(?<!`）或反向引用（`\1`），否则会导致宿主全局启动失败——请改用正向 RE2 + `maxLength`，并在 handler 中补齐额外校验。 <!-- why: 2026-12-15 re2-mcp-schema-startup-crash -->
