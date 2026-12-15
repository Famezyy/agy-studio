# AGY Studio (`agy-studio`) — Architecture & Contributor Rules

Zero-invasive **macOS & Windows 10/11** runtime engineering suite + encrypted Remote Control companion for **Google Antigravity Desktop 2.0** (`https://github.com/LiWithDream/agy-studio`).

> **Core Redline**: Never modify `/Applications/Antigravity.app`, `Antigravity.exe`, `app.asar`, `~/.gemini/config/config.json`, or `antigravity_state.pbtxt`. Everything runs via local daemon, CDP injection, and standalone user-space plugins.

## 1. Layered Architecture (Enforced by `npm run test:invariants`)
- **L0 Isomorphic Leaves** (`studio/shared/{prefs-schema,rpc-contract,rpc-client,dom-kit}.mjs`, `remote/shared/protocol.mjs`): zero `node:*`, zero import-time DOM side effects.
- **L1 Node Foundation** (`core/shared/*.mjs`): imports only `node:*` + L0. Shared atomic FS, path containment, Git root/worktree resolution, sanitization, protobuf wire decoding, and shell parsing live here.
- **L2 Daemon & Control Plane** (`core/daemon.mjs`, `core/daemon/rpc/`, `core/daemon/services/`, `core/daemon/remote/`, `remote/gateway/`): single declarative RPC registry, single `studio-prefs.json` store, and unified services. **Never imports `studio/plugin/**` (Law 1).**
- **L2p Standalone Managed Plugins** (`studio/plugin/maga-{opus-gate,auto-compact,git-workflow,anchors,fast-io,fleet,codex}/`): 100% domain-neutral and self-contained (`node:*` + own dir only; shared L1 helpers come exclusively from `npm run build:hooks` → untracked `**/core.gen.mjs`, Law 2–3).
- **L3 Clients** (`desktop/`, `studio/styles/`, `user/custom.css`, `remote/pwa/src/`, `remote/android/`): single Pure-DOM `desktop/` tree compiled into untracked `user/custom.js`, single `MagaKernel` observer, `--agy-z-*` layer tokens, zero `innerHTML` (Law 5), zero `:has()` / `100dvh`, and `!important` confined strictly to tagged host rules in `studio/styles/host-overrides.css` (Law 7).

## 2. Keep It Lean — Anti-Bloat Engineering Rules (For All PRs & Agents)
1. **One Canonical Path, Zero Parallel Shims**: Build directly on the canonical pipeline (`desktop/`, `core/daemon/services/`, `studio/shared/rpc-contract.mjs`, `studio-prefs.json`). Never introduce parallel directories, legacy RPC aliases, shadow config files, or unversioned compatibility shims; extend wire contracts (`maga-remote/1`) only via backward-compatible additive optional fields, and keep Android a thin shell over gateway projections.
2. **Reuse Shared Primitives First**: Before adding a helper, check `core/shared/{fs-atomic,platform-paths,git-paths,sanitize,exec-async,shell-parser,proto-wire}.mjs`, `core/daemon/stores/conversation-state.mjs`, `desktop/core/{dom,env,composer-dom}.mjs`, and `studio/shared/dom-kit.mjs`. Never copy-paste JSON/atomic write, path-containment, Git worktree, or DOM helpers across modules.
3. **Split by Responsibility, Never Pack to the Ceiling**: Keep modules focused (`<= 500–800` lines soft target; strict ceilings ratcheted in `test/size-baseline.json`). Never minify formatting or cram unrelated logic into a single file to stay under a line cap.
4. **CSS Specificity Discipline & Generated Artifact Hygiene**: Keep `user/custom.js`, `**/core.gen.mjs`, `remote/pwa/dist/`, and `dist/` untracked. Never add `!important` outside `studio/styles/host-overrides.css`; when overriding Antigravity 2.40's unlayered `body[data-agy-theme]` rules, use explicit specificity (e.g. `body[data-agy-theme] ...`) and guard legacy layout selectors with `:not(...)` so they never collide with newer rows/modes.
5. **High-Signal, Behavior-Driven Hermetic Tests**: Test observable contracts, failure boundaries, and real regressions inside isolated `mkdtemp` directories (never touch `~/.gemini` or live Language Server credentials; check `opts.lsAddress !== undefined`). Never mirror implementation details, duplicate fixtures, or copy huge mock payloads; every bug fix adds one minimal regression test covering its exact failure mode.
6. **Retire Dead Paths Completely**: When replacing or removing a feature, delete its code, CSS, RPC entries, pref defaults, tests, and doc references in the same PR—never leave orphaned controllers, stale hooks, or unused compatibility layers behind.

## 3. Host Safety, Dual-OS Parity & Verification
- **SQLite & Host Reads**: Route host schema assumptions through `studio/host/contracts.mjs`; read Antigravity SQLite databases read-only with `-wal`/`-shm` awareness and always close handles in `finally { db.close() }`.
- **Dual-OS (`darwin` + `win32`)**: Handle Windows 8.3 short paths, non-ASCII profiles, Named Pipes, `windowsHide: true` for background spawns, directory junctions, and zero backdrop-blur in `win32` perf-lite mode. Never claim Windows live verification unless tested on real Windows.
- **Required Local Checks Before PR / Merge**:
  ```bash
  npm run build && npm run test:invariants && npm test && npm run test:smoke
  ```
  Add a concise scoped `[Unreleased]` entry in `CHANGELOG.md` (`[cross]`, `[mac]`, `[win]`, or `[remote]`). When editing selectors, styles, or host adapters, verify against a live Antigravity instance (`npm run probe:host` / Chrome E2E). See `CONTRIBUTING.md` for contributor workflow; local maintainer overrides & session memory live in untracked `.agents/`.
