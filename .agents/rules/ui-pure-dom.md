---
trigger: model_decision
description: Activate whenever editing or reviewing Desktop UI, Settings, CSS styles, or Remote PWA modules (desktop/**, studio/shared/dom-kit.mjs, studio/styles/**, user/custom.css, remote/pwa/**).
paths:
  - desktop/**
  - studio/shared/dom-kit.mjs
  - studio/styles/**
  - user/custom.css
  - remote/pwa/**
---
# Pure-DOM, CSS Specificity & Single-Observer UI Rules

- **Zero unsafe HTML sinks**: Never use `innerHTML`, `outerHTML`, `insertAdjacentHTML`, or `document.write` in `desktop/**`, `studio/shared/dom-kit.mjs`, or `remote/pwa/**` (enforced by Law 5). <!-- why: 2026-12-08 law5-pure-dom-ratchet -->
- **Single observer & CSS performance**: Never spawn `MutationObserver` in `desktop/modules/settings/**` or `desktop/modules/remote-tap*`; never use CSS `:has()` or `100dvh` in desktop or remote stylesheets; Remote PWA uses strict CSSOM (zero inline `style:` attributes). <!-- why: 2026-11-24 pre1-observer-frame-drop -->
- **Z-index, Host DOM registry & Antigravity 2.40 specificity**: Use `0–5` or `var(--agy-z-*)` tokens (`studio/styles/00-tokens.css`), confine `!important` strictly to `studio/styles/host-overrides.css` (within `test/size-baseline.json`), and register top-level injected host DOM IDs in `OWN_HOST_IDS` (`desktop/core/dom.mjs`) with `data-maga-own="1"`. When overriding Antigravity 2.40's unlayered `body[data-agy-theme]` rules, use explicit selector specificity (e.g. `body[data-agy-theme] ...`) and guard legacy layout selectors with `:not(...)` so they never collide with newer rows/modes.
- **Timer non-starvation & live UI verification**: Never let `MagaKernel` `write()` callbacks or re-armed debounced pollers push back an earlier pending timer indefinitely (guard scheduled timestamps or enforce max-wait). For selector/CSS PRs, run `npm run probe:host`, Chrome E2E, or a live screenshot check—unit tests alone do not prove rendered host styles.
- **Canonical RPC bridge**: Call daemon methods exclusively via typed `desktopRpc` (`__agProjectCall` is permitted only in `core/runtime.js` and `studio/shared/rpc-client.mjs`).
