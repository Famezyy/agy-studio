# Managed Plugins Matrix

AGY Studio synchronizes managed user-space plugins idempotently into `~/.gemini/config/plugins/` (`%USERPROFILE%\.gemini\config\plugins\` on Windows). Hook commands are pinned automatically to your stable Node.js binary path (`stableNodePath()`) and never edit `~/.gemini/AGENTS.md`.

## Plugin Inventory (Auto-Generated from Source)

<!-- BEGIN GENERATED:PLUGINS -->
| Plugin | Install Tier | Lifecycle Hooks | Bundled Skills / Agents | Summary |
| :--- | :--- | :--- | :--- | :--- |
| `maga-opus-gate` | Default | `PreToolUse`, `PostToolUse`, `Stop` | Skill `opus-gate` | Quota-guarded Claude Opus 5.5 & optional Codex architecture, debugging & audit checkpoints for Antigravity 2.0. |
| `maga-auto-compact` | Default | `Stop` | Skill `auto-compact` | Cache-aware automatic /compact before long schedule waits and on high context usage. |
| `maga-git-workflow` | Default | `SessionStart`, `PreToolUse` | Skill `git-workflow`, Skill `project-governance` | Zero-pollution tiered branch protection, parallel worktree management & per-conversation attribution across all Antigravity Git repositories. |
| `maga-anchors` | Default | `PreToolUse`, `PostToolUse`, `PreInvocation`, `Stop` | Skill `anchors` | Three-tool unified session anchors, topic memory, Why-Pin rule guard, and deterministic .agents/locks.json PreToolUse guard. |
| `maga-fleet` | Default | None | Skill `maga-delegate`, Agent `runner`, Agent `scout`, Agent `worker` | AGY Studio background parallel & clean-context subagent delegation (scout, runner, worker). |
| `maga-fast-io` | Default | None | None | Default-on, toggleable cross-platform agent conduct, plain-language reporting, honest verification, and progress rhythm rules. |
| `maga-codex` | Optional (`codexPluginEnabled`) | `PreToolUse` | Skill `codex-exec`, Skill `codex-review` | Worktree-isolated non-UI coding (codex_exec / codex_resume) and read-only cross-family review (codex_review) via local OpenAI Codex CLI with relay repo allowlist and orphan-proof process cleanup. |
| `maga-browser` | Optional (`browserPluginEnabled`) | None | None | Structured browser automation tools routing isolated named Chrome slots and paired personal Chrome profiles through the local Automation Broker. |
| `maga-computer-use` | Optional (`computerUsePluginEnabled`) | None | Agent `gui-operator` | Window-scoped desktop GUI automation routed through the AGY Studio Automation Broker with browser policy isolation, mixed-DPI mapping, and human takeover guards. |
<!-- END GENERATED:PLUGINS -->

---

## Managing & Disabling Plugins

- **Default plugins**. The six default plugins sync during `install` and `deploy`. Disable `maga-fast-io` with `--no-rules` or `-NoRules` and re-enable it with `--with-rules` or `-WithRules`.
- **Optional plugins**. In Settings, use `codexPluginEnabled`, `browserPluginEnabled` and `computerUsePluginEnabled` to enable Codex collaboration, browser automation and native desktop automation respectively.
- **Temporary pause**: Run `npm run studio:off` to pause UI attachment while keeping CLI/hook files intact, or toggle individual gates inside **AGY Studio Settings**.
- **Clean removal**: `node studio/cli.mjs rollback` strips injected bundles and removes Studio-managed plugins without deleting user conversations or personal settings.
