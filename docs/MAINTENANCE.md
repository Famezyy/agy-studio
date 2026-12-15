# AGY Studio Long-Term Maintenance Runbook (`v2.1.0` LTS)

This guide is written for **low-touch maintenance**: when Antigravity Desktop auto-updates months from now, use this 3-step runbook to diagnose drift, isolate issues in seconds, and keep working without blocking on AGY Studio.

---

## 1. Emergency Pause / Safe Mode (1 Command, Zero Uninstall)

If an Antigravity Desktop update breaks UI layout or causes any anomaly, pause AGY Studio immediately without losing settings, usage history, or paired devices:

```bash
# Pause all runtime DOM/CSS injection & background Auto-Compact dispatch
npm run studio:off
# (or: node studio/cli.mjs off)

# Resume after verifying or updating
npm run studio:on
# (or: node studio/cli.mjs on)
```

- **How it works**: writes `"paused": true` into `~/.gemini/antigravity/anti-claude/daemon-options.json` (`autoRelaunch` and `studio-prefs.json` remain intact). The running daemon detects the change within 2.5s and uninjects Studio UI cleanly.
- **Automatic Host-Drift Safe Mode**: Whenever a newer Antigravity Desktop version exceeds `VERIFIED_HOST_BASELINES.latestVerifiedVersion` in [`studio/host/contracts.mjs`](../studio/host/contracts.mjs), the daemon runs a read-only contract check once per new version. If a **critical** DOM, React Fiber, or SQLite contract fails, it automatically engages `safeMode` (`enabled = false`, Remote write RPCs return `safe_mode_active`, and background `/compact` dispatch pauses).
- **Inspect or clear `safeMode` manually**:
  ```bash
  node studio/cli.mjs safe-mode status
  node studio/cli.mjs safe-mode off
  ```

---

## 2. 3-Step Runbook When Antigravity Updates Break Something

1. **Probe host contracts (read-only)**:
   ```bash
   npm run probe:host
   ```
   - Inspect `hostVersion`, `summary.criticalFailures`, and `results[]` (`read_dom_testid`, `read_fiber_store`, `sqlite_schema`).
   - If Antigravity renamed a `data-testid` or changed a React store path, `results[]` names the exact contract ID and `modulePaths`.
2. **Check daemon, plugins & bundle health**:
   ```bash
   npm run doctor
   ```
   - Check `paused`, `safeMode`, `hostBaseline`, `daemonAlignedWithDeploy`, and `cdpStatus`.
   - Confirm `baseDoctor.coreEngine.daemon.running === true` and `studioBundle.jsInjected === true`.
3. **Update baseline or selectors, test, and redeploy**:
   - Fix any broken selector/adapter referenced in `results[].modulePaths`.
   - Update `VERIFIED_HOST_BASELINES.latestVerifiedVersion` in [`studio/host/contracts.mjs`](../studio/host/contracts.mjs) (and [`test/fixtures/darwin/chrome-layout.json`](../test/fixtures/darwin/chrome-layout.json) / `win32` fixture via `npm run capture:chrome-fixture` if Chrome layout shifted).
   - Run the full verification & deploy cycle:
     ```bash
     npm run build:remote && npm test
     npm run deploy
     launchctl kickstart -k "gui/$(id -u)/com.antigravity.anti-claude.daemon" && sleep 2
     npm run doctor && npm run smoke:live
     ```

> **CI Schedule Note**: GitHub Actions automatically disables the weekly Monday `schedule` cron in [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) after 60 days of repository inactivity, and CI verifies Node/dependency/unit invariants rather than a live Antigravity Desktop binary. Always rely on `npm run probe:host` + `npm run smoke:live` on your own machine after an Antigravity upgrade.

---

## 3. Intentionally Frozen Boundaries (Do Not Refactor Casually)

- **Unified desktop runtime (`desktop/`)**: All Desktop browser modules live in one Pure-DOM `desktop/` tree and compile into a single `user/custom.js` bundle exposed via a single frozen `window.__agyStudio` handle (zero `user/src/`, zero `RUNTIME_HOOK_KEYS`, zero `new Function`). Keep `~/.gemini/antigravity/anti-claude/` and `com.antigravity.anti-claude.daemon` stable for seamless upgrades.
- **Headless pill controllers**: `desktop/modules/opus-gate-pill.mjs`, `anchors-pill.mjs`, `resume-banner.mjs`, and `auto-compact.mjs` are headless controllers feeding `#agy-autonomy-pill` (`autonomy-pill.mjs`); their filenames and `MagaKernel` registrations are kept stable for compatibility.
- **Standalone plugin hooks (`studio/plugin/`)**: Hooks under `studio/plugin/maga-*/hooks/` are copied standalone into `~/.gemini/config/plugins/` and must stay free of relative imports outside their own plugin directory. Shared foundation logic (`core/shared/proto-wire.mjs`, `shell-parser.mjs`, etc.) is bundled deterministically via `npm run build:hooks` and locked by [`test/invariants/architecture.invariants.test.mjs`](../test/invariants/architecture.invariants.test.mjs).
- **Host files remain strictly read-only**: Never write `~/.gemini/config/config.json`, `~/.gemini/antigravity/antigravity_state.pbtxt`, or `/Applications/Antigravity.app`.

---

## 4. Rollback & Clean Uninstall

- **Revert Studio blocks only** (keeps user layer & base daemon):
  ```bash
  npm run rollback
  ```
- **Full zero-trace uninstall** (restores pre-install backups, removes LaunchAgent / Scheduled Task, preserves user local edits):
  ```bash
  bash ./uninstall.sh        # macOS
  # or .\uninstall.ps1       # Windows PowerShell
  ```
