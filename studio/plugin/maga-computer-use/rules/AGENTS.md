<!-- BEGIN maga-computer-use-rule -->
## AGY Studio · 原生桌面 GUI 自动化（`maga-computer-use`）

- **多步桌面流程交由专职子智能体**：多步原生桌面 GUI 操作统一派发给 `gui-operator` 子智能体，避免原始观察快照污染主会话上下文，主线程仅保留精简结果回执。
- **严格浏览器隔离**：严禁通过 `computer_*` 工具操控受管浏览器窗口（Google Chrome、Chromium、Microsoft Edge），网页与浏览器任务一律走 `maga-browser`。
- **单步受限与人工接管尊重**：操作前必须先观察指定窗口，每次调用仅派发一次受限变更；遇快照过期须先重新观察；触发红色人工接管或审批暂停时立即停手，严禁重试绕过。
<!-- END maga-computer-use-rule -->
