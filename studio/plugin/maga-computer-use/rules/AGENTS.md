<!-- BEGIN maga-computer-use-rule -->
## Desktop GUI Automation (`maga-computer-use`)

- **Delegate multi-step GUI workflows**: Route multi-step native desktop GUI tasks to the `gui-operator` subagent so raw observation snapshots stay out of the main conversation context; keep only concise outcome receipts in the main thread.
- **Strict browser isolation**: Never target governed browser windows (Google Chrome, Chromium, Microsoft Edge) through `computer_*` tools—use `maga-browser` for web and browser workflows.
- **Single bounded step & takeover respect**: Always observe a specific window before acting, dispatch one bounded mutation per call, re-observe after stale snapshot errors, and pause immediately on Red takeover or approval holds without retrying around them.
<!-- END maga-computer-use-rule -->
