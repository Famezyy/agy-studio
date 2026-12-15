## Summary
<!-- What changed and why? Reference any related issue (`Closes #...`). -->

## Platform Tested
- [ ] macOS (`darwin`)
- [ ] Windows 10/11 (`win32`)
- [ ] Remote PWA / Gateway / Android

## Verification Checklist
- [ ] `npm run build && npm run test:invariants && npm test && npm run test:smoke` passed locally with 0 failures and 0 skipped
- [ ] Added a scoped entry (`[cross]`, `[mac]`, `[win]`, or `[remote]`) under `## [Unreleased]` in `CHANGELOG.md`
- [ ] Ran `npm run probe:host` (required only if touching host selectors, React fiber lookups, or RPC/SQLite/Protobuf contracts)
- [ ] Kept modules within `test/size-baseline.json` caps (`AGENTS.md`), added zero CSS `:has(...)` rules, and left generated build bundles untracked

## Windows Live / VM Pre-Release Smoke (when touching UI, installer, hooks, or daemon)
- [ ] Empty Pinned/Coordinator sidebar (`pinnedCount=0, coordCount=0`) during active streaming conversation: zero 360px blank-gap flickering
- [ ] Local project folder / file picker opens in the foreground above Antigravity
- [ ] `#agy-receipt-drawer`, `#agy-decision-inbox`, `#agy-fork-race-modal`, and `#agy-maga-settings-drawer` respect `--ag-win-top-bar` (`30px`) and do not obscure window controls
- [ ] In-app self-update completes cleanly (including paths with spaces / non-ASCII characters)
