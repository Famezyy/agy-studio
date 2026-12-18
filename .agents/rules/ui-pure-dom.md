---
trigger: model_decision
description: 编辑或审查桌面 UI、设置面板、CSS 样式或远程 PWA 模块（desktop/**、studio/shared/dom-kit.mjs、studio/styles/**、user/custom.css、remote/pwa/**）时激活。
paths:
  - desktop/**
  - studio/shared/dom-kit.mjs
  - studio/styles/**
  - user/custom.css
  - remote/pwa/**
---
# 纯 DOM、CSS 特异性与单观察器 UI 规范

- **零不安全 HTML 注入点**：在 `desktop/**`、`studio/shared/dom-kit.mjs` 与 `remote/pwa/**` 中严禁使用 `innerHTML`、`outerHTML`、`insertAdjacentHTML` 或 `document.write`（Law 5 强制校验）。 <!-- why: 2026-12-08 law5-pure-dom-ratchet -->
- **单观察器与 CSS 性能红线**：严禁在 `desktop/modules/settings/**` 或 `desktop/modules/remote-tap*` 内新建 `MutationObserver`；桌面与远程样式表均严禁使用 CSS `:has()` 或 `100dvh`；Remote PWA 严格走 CSSOM（禁止内联 `style:` 属性）。 <!-- why: 2026-11-24 pre1-observer-frame-drop -->
- **Z-index、宿主 DOM 注册表与 Antigravity 2.40 特异性**：仅用 `0–5` 或 `var(--agy-z-*)` 令牌（`studio/styles/00-tokens.css`）；`!important` 严格限定在 `studio/styles/host-overrides.css`（受 `test/size-baseline.json` 约束）；顶层注入的宿主 DOM ID 必须登记到 `OWN_HOST_IDS`（`desktop/core/dom.mjs`）并带 `data-maga-own="1"`。覆盖 Antigravity 2.40 未分层 `body[data-agy-theme]` 规则时须用显式高特异性选择器（如 `body[data-agy-theme] ...`），并用 `:not(...)` 保护旧布局选择器不误伤新行/新模式。
- **定时器防饿死与真机 UI 验收**：禁止让 `MagaKernel` `write()` 回调或重复重置的防抖轮询无限推迟已排队的定时器（须守护预定时间戳或设最大等待上限）。涉及选择器/CSS 变更必须跑 `npm run probe:host`、Chrome E2E 或实机截图，单测不代表真实宿主渲染正确。
- **唯一 RPC 桥**：调用 daemon 方法一律经强类型 `desktopRpc`（`__agProjectCall` 仅允许在 `core/runtime.js` 与 `studio/shared/rpc-client.mjs` 中使用）。
