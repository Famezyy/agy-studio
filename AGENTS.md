# AGY Studio (`agy-studio`) — Architecture & Contributor Rules

Zero-invasive **macOS & Windows 10/11** suite + Remote Control companion for **Google Antigravity Desktop 2.0**.

> **Core Redline**: Never modify `/Applications/Antigravity.app`, `Antigravity.exe`, `app.asar`, `~/.gemini/config/config.json`, or `antigravity_state.pbtxt`.

## 1. Layers (`npm run test:invariants` enforces Laws 1–8)
- **L0** (`studio/shared/*.mjs`, `remote/shared/protocol.mjs`): isomorphic, no `node:*` or import-time DOM effects.
- **L1** (`core/shared/*.mjs`): `node:*` + L0 only (FS, containment, Git/worktree, SQLite, sanitize, proto-wire, shell parser).
- **L2** (`core/daemon.mjs`, `core/daemon/**`, `remote/gateway/`): single RPC registry & `studio-prefs.json`; never imports `studio/plugin/**`.
- **L2p** (`studio/plugin/maga-*`): self-contained, domain-neutral (`node:*` + own dir; shared L1 via `npm run build:hooks` -> `**/core.gen.mjs`).
- **L3** (`desktop/`, `studio/styles/`, `user/custom.css`, `remote/pwa/src/`, `remote/android/`): Pure-DOM `desktop/` -> `user/custom.js`, single `MagaKernel` observer, `--agy-z-*` tokens, `!important` only in `studio/styles/host-overrides.css`.

## 2. Domain Rules (Read Before Editing)
- **Desktop UI / CSS / PWA** (`desktop/**`, `studio/shared/dom-kit.mjs`, `studio/styles/**`, `user/custom.css`, `remote/pwa/**`): `.agents/rules/ui-pure-dom.md`.
- **Daemon / SQLite / Git / Install** (`core/daemon*`, `core/shared/{git-paths,sqlite}.mjs`, `core/install/**`, `install.*`, `studio/host/**`): `.agents/rules/windows-and-host-safety.md`.
- **Plugins / Hooks / MCP** (`studio/plugin/**`, `studio/build-hooks.mjs`, `studio/hook-core/**`): `.agents/rules/plugin-isolation.md`.

## 3. Anti-Bloat Rules
1. **One Canonical Path**: Extend `desktop/`, `core/daemon/services/`, `studio/shared/rpc-contract.mjs`, and `studio-prefs.json` directly—no shims, legacy RPC aliases, or shadow configs. Keep `maga-remote/1` additive-optional and Android a thin shell.
2. **Reuse First**: Check `core/shared/{fs-atomic,platform-paths,git-paths,sqlite,sanitize,shell-parser,proto-wire}.mjs`, `core/daemon/stores/{process,conversation-state}.mjs`, `desktop/core/{dom,env,composer-dom}.mjs`, and `studio/shared/dom-kit.mjs`.
3. **Split Cleanly**: Aim `< 800` lines/module; CI enforces `test/size-baseline.json`. Never minify formatting or pack unrelated code to dodge caps.
4. **Untracked Outputs**: Keep `user/custom.js`, `**/core.gen.mjs`, `remote/pwa/dist/`, and `dist/` untracked.
5. **Hermetic Minimal Tests**: Isolate in `mkdtemp`, stay off `~/.gemini` and live LS (`opts.lsAddress !== undefined`), add one minimal regression test per fix.
6. **Retire Dead Paths**: Remove replaced code, CSS, RPCs, prefs, tests, and docs in the same PR (or set `removeIn` in `COMPAT_SHIMS`/`STATE_REGISTRY`).

## 4. Dual-OS `dev` → `main` Workflow & Checks
- **Branches**: `dev` is the unprotected daily integration branch shared by Mac and Windows (pull `--rebase`, verify locally, deploy, and push `origin/dev`; optional `wt:new` worktrees automatically branch from `dev` when the primary checkout is on `dev`). `main` stays protected and strictly release-ready—only dual-OS complete, verified batches merge `dev` → `main` (`--ff-only`) before tagging `v*` releases. `dev` may stay ahead of `main` between releases.
- **Symmetric OS-Adapter Handoff (`darwin` ⇄ `win32`)**: Write shared cross-platform code once and verify via `npm run test:changed` + CI. For true OS-specific adapters (installers, services, CDP bootstrap, OS dialogs), whichever machine develops first implements the shared contract + current-OS adapter on `dev` and leaves an explicit other-OS stub marked `TODO(parity:darwin)` or `TODO(parity:win32)` (never blind-write fake-mocked code for the other OS). The other machine pulls `dev`, searches `TODO(parity:<os>)`, completes & live-verifies its adapter, and resolves all `TODO(parity:...)` markers before promoting `dev` → `main`.
- **Platform-Routed & Tiered Tests**: Pure macOS tests skip on Windows and pure Windows OS/service integration tests skip on macOS; shared cross-platform tests run on both OSes. On `dev`, run fast affected tests (`npm run test:changed` locally; `preflight` + `test-affected` in CI). When promoting `dev` → `main`, run the full dual-OS matrix (`npm test`, Windows Chrome UI E2E, and `npm run test:smoke`).
```bash
npm run build && npm run test:invariants && npm test && npm run test:smoke
```
Add `[Unreleased]` in `CHANGELOG.md`. Use Conventional Commits (with a brief bullet body for multi-file changes), consolidate unpushed fixups and merge bubbles into linear logical commits (`--ff-only`/`--squash`) before `git push origin main` or release tags, and never rewrite already-pushed `origin/main` history. Verify UI/CSS/host PRs live (`npm run probe:host`, Chrome E2E, or screenshot). Never claim Windows live verification without real Windows runs. See `CONTRIBUTING.md`.
