# Contributing to AGY Studio

Thank you for contributing to **AGY Studio (`agy-studio`)**!

This repository uses a **`dev` → `main` Dual-OS Integration Workflow**: `dev` is the daily cross-machine integration branch for macOS and Windows development, `main` is the protected release-ready branch, and end-user installs default to the latest GitHub Release tag (`--channel stable`).

---

## External Contributors (Fork & Pull Request)

1. **Fork & Branch**: Fork the repository, create a short-lived branch from `main` (e.g. `feat/my-fix` or `fix/windows-path`), and open a Pull Request targeting **`main`**.
2. **Prerequisites**: Node.js `>= 22`, then run `npm ci`.
3. **Verify Locally**:
   ```bash
   npm run build && npm run test:invariants && npm test && npm run test:smoke
   ```
   All applicable platform tests must pass with **0 failures** (`npm test` also rebuilds artifacts and runs all tiers; OS-exclusive macOS/Windows tests automatically skip on the other OS, while shared tests run everywhere).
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

## Commit Hygiene & History

Keep `main` readable so `git log` immediately communicates what changed and why:

- **Conventional Commits**: Use `<type>(<scope>): <imperative summary>` (`<= 72` chars; `feat|fix|refactor|perf|docs|test|chore|ci|build`). For multi-file or behavioral changes, add a concise 2–5 bullet body explaining what changed and why in audience-facing prose (no `wip`/`fixup` noise or internal PR/sprint labels).
- **One Logical Change per Commit**: Squash follow-up fixups, review tweaks, and CI/budget adjustments into their parent logical commit before landing; avoid repetitive `--no-ff` merge bubbles.
- **Pre-Push & Pre-Release Consolidation**: Before pushing `origin/main` or tagging a release, review `git log --oneline origin/main..HEAD` so unpushed history is linear and self-explanatory. Never rewrite commits already pushed to `origin/main`.

---

## Maintainer Workflow

Maintainers developing across macOS and Windows follow the **`dev` → `main`** dual-OS handoff workflow:

- **`dev` Integration Branch (Unprotected)**: Keep dev machines' primary checkouts on clean `dev` to sync Mac and Windows via `origin/dev` (`git pull --rebase origin dev`, verify with `npm run test:changed`, deploy locally via `npm run deploy` / `node studio/cli.mjs install` with full plugin sync, then push `origin/dev`). Under `worktree-only`, switching the primary checkout between `main` and `dev` is permitted while code edits remain isolated in sibling worktrees branched off `dev` via `npm run wt:new -- <type>/<slug>` (worktrees automatically inherit `dev` when the primary checkout is on `dev`). Pushes to `dev` run fast `preflight` + affected tests in CI (no full dual-OS matrix), and `dev` may legitimately stay ahead of `main` between releases.
- **Symmetric OS-Adapter Contract Handoff (`darwin` ⇄ `win32`)**: Implement shared cross-platform logic once on `dev`. When adding OS-exclusive system adapters (installers, services, CDP bootstrap, OS dialogs) on either macOS or Windows, define the interface contract and implement the current OS on `dev` while leaving an explicit stub for the other OS tagged `TODO(parity:darwin)` or `TODO(parity:win32)` (never blind-write mock-only adapters for the unverified OS). On the other machine, pull `dev`, find all `TODO(parity:<os>)` markers, complete and live-verify the peer implementation, and clear every parity TODO before promoting `dev` → `main`.
- **Promotion & Releases (`dev` → `main`)**: Once a batch on `dev` is dual-OS complete and verified, consolidate history cleanly, fast-forward `main` to `dev` (`git merge --ff-only dev`), and push `origin/main` to run the full macOS + Windows dual-OS matrix (including Windows Chrome UI E2E and prebuilt smoke). After dual-OS CI and live `npm run doctor && npm run smoke:live` (`smoke/darwin` / `smoke/win32`) pass, align `package.json` and `CHANGELOG.md` and push an explicit annotated tag `git push origin vX.Y.Z` (never `git push --tags`). If cherry-picking a hotfix onto a historical release branch (`release/vX.Y.x`), delete the remote hotfix branch before pushing the tag so `stranded-branches` stays green.
