# AGY Studio (`agy-studio`) — Architecture & Contributor Rules

Zero-invasive **macOS & Windows 10/11** engineering suite + Remote Control companion for **Google Antigravity Desktop 2.0**.

> **Core Redline**: Never modify `/Applications/Antigravity.app`, `Antigravity.exe`, `app.asar`, `~/.gemini/config/config.json`, or `antigravity_state.pbtxt`.

## 1. Layers (Laws 1–8 enforced by `npm run test:invariants`)
- **L0** (`studio/shared/*.mjs`, `remote/shared/protocol.mjs`): isomorphic, no `node:*`, no import-time DOM side effects.
- **L1** (`core/shared/*.mjs`): `node:*` + L0 only (atomic FS, containment, Git/worktree, read-only SQLite, sanitize, proto-wire, shell parser).
- **L2** (`core/daemon.mjs`, `core/daemon/{rpc,services,stores,remote}/`, `remote/gateway/`): single RPC registry & `studio-prefs.json`; never imports `studio/plugin/**`.
- **L2p** (`studio/plugin/maga-*`): self-contained, domain-neutral (`node:*` + own dir; shared L1 via `npm run build:hooks` -> untracked `**/core.gen.mjs`).
- **L3** (`desktop/`, `studio/styles/`, `user/custom.css`, `remote/pwa/src/`, `remote/android/`): Pure-DOM `desktop/` -> untracked `user/custom.js`, single `MagaKernel` observer, `--agy-z-*` tokens, `!important` only in `studio/styles/host-overrides.css`.

## 2. Anti-Bloat Rules
1. **One Canonical Path**: Extend `desktop/`, `core/daemon/services/`, `studio/shared/rpc-contract.mjs`, and `studio-prefs.json` directly—no parallel shims, legacy RPC aliases, or shadow configs. Keep `maga-remote/1` additive-optional and Android a thin gateway shell.
2. **Reuse First**: Check `core/shared/{fs-atomic,platform-paths,git-paths,sqlite,sanitize,shell-parser,proto-wire}.mjs`, `core/daemon/stores/{process,conversation-state}.mjs`, `desktop/core/{dom,env,composer-dom}.mjs`, and `studio/shared/dom-kit.mjs` before writing helpers.
3. **Split Cleanly**: Aim `< 800` lines/module; CI enforces hard caps in `test/size-baseline.json`. Never minify formatting or pack unrelated code to dodge caps.
4. **Desktop CSS, Timers & Artifacts**: Keep build outputs (`user/custom.js`, `**/core.gen.mjs`, `remote/pwa/dist/`, `dist/`) untracked. Beat Antigravity 2.40 unlayered `body[data-agy-theme]` with explicit specificity and guard legacy layout selectors via `:not(...)`. Never let `MagaKernel` `write()` / debounces starve timers (preserve earlier deadlines / max-wait).
5. **Hermetic Minimal Tests**: Use `mkdtemp`, keep off `~/.gemini` and live LS (`opts.lsAddress !== undefined`), and add one minimal regression test per fix.
6. **Retire Dead Paths**: Delete replaced code, CSS, RPCs, prefs, tests, and docs in the same PR (or declare `removeIn` in `COMPAT_SHIMS`/`STATE_REGISTRY`).

## 3. Host Safety, Dual-OS & Checks
- **SQLite & Git**: Use `studio/host/contracts.mjs` + `withReadOnlySqlite` (`core/shared/sqlite.mjs`, `finally { db.close() }`). Resolve roots via `findGitRootsNoSpawn` (`core/shared/git-paths.mjs`)—never assume `.git` is a dir or `commondir` exists.
- **Dual-OS**: Handle Windows 8.3/non-ASCII paths, Named Pipes, `windowsHide: true`, junctions, and win32 perf-lite (no backdrop-blur). Never claim Windows live verification without real Windows runs.
- **Required Checks** (add `[Unreleased]` entry in `CHANGELOG.md`; run `npm run probe:host` / Chrome E2E / live screenshot for selector/CSS/host PRs; see `CONTRIBUTING.md`):
  ```bash
  npm run build && npm run test:invariants && npm test && npm run test:smoke
  ```
