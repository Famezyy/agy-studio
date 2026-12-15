# Contributing to AGY Studio

Thank you for contributing to **AGY Studio (`agy-studio`)**!

This repository uses **Trunk-Based Development**: `main` is the single integration branch, while end-user installs default to the latest GitHub Release tag (`--channel stable`).

---

## External Contributors (Fork & Pull Request)

1. **Fork & Branch**: Fork the repository, create a short-lived branch from `main` (e.g. `feat/my-fix` or `fix/windows-path`), and open a Pull Request targeting **`main`**.
2. **Prerequisites**: Node.js `>= 22`, then run `npm ci`.
3. **Verify Locally**:
   ```bash
   npm run build && npm run test:invariants && npm test && npm run test:smoke
   ```
   All tests must pass with **0 failures and 0 skipped** (`npm test` also rebuilds artifacts and runs all tiers).
4. **Update `CHANGELOG.md`**: Add a concise scoped entry under `## [Unreleased]` (`[cross]`, `[mac]`, `[win]`, or `[remote]`).
5. **Host Coupling Check** *(required when editing selectors, CSS, React fiber lookups, SQLite/Protobuf decoders, or RPC payloads)*:
   Verify against a local Antigravity Desktop instance with `npm run probe:host` (and a live screenshot or Chrome E2E run for UI/CSS changes) and summarize the result in your PR.
6. **What You Do NOT Need**:
   - You do **not** need local `.githooks`, sibling worktrees (`npm run wt:new`), or maintainer `smoke/darwin` / `smoke/win32` commit statuses.
   - Maintainers typically merge external PRs via **Squash Merge**.

---

## Engineering Standards & PR Checklist

Read [`AGENTS.md`](./AGENTS.md) for the full layered architecture, host redlines, and anti-bloat rules. Automated CI invariants enforce Laws 1–8 and the file/bundle caps in [`test/size-baseline.json`](./test/size-baseline.json). Before opening a PR, double-check:

- **Reuse & single path**: Built on the canonical modules and shared helpers in `core/shared/` and `desktop/core/` rather than adding shims or duplicate helpers.
- **Complete retirement**: Replaced code, CSS, RPC entries, prefs, tests, and docs are removed in the same PR.
- **Minimal hermetic regression test**: New behavior or bug fixes include an isolated `mkdtemp` test without live `~/.gemini` or Language Server dependencies.
- **Dual-OS honesty**: macOS (`darwin`) and Windows 10/11 (`win32`) assumptions are respected, and untested platforms are marked unverified.

---

## Maintainer Workflow

Maintainers running the live local daemon from the primary `main` checkout follow a stricter local workflow:

- **Isolated Worktrees**: Create sibling worktrees (`npm run wt:new -- <type>/<slug>`) and keep the primary checkout permanently on clean `main`. Merge maintainer branches with `git merge --no-ff`.
- **Live Deploy & Smoke**: After merging to clean `main`, run `npm run deploy`, restart the local daemon if `core/daemon/` or `core/shared/` changed, and run `npm run doctor && npm run smoke:live` (`smoke/darwin` / `smoke/win32`).
- **Releases & Hotfixes**: Align `package.json` and `CHANGELOG.md`, push an explicit annotated tag `git push origin vX.Y.Z` (never `git push --tags`). If cherry-picking a hotfix onto a historical release branch (`release/vX.Y.x`), delete the remote hotfix branch before pushing the tag so `stranded-branches` stays green.
