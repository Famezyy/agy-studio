<!-- BEGIN maga-browser-rule -->
## Browser Automation Routing (`maga-browser`)

- **T0 (Direct Tools First)**: Prefer direct local CLIs, APIs, or file inspection before driving a browser.
- **T1 (Isolated Named Slots)**: Default to isolated named browser slots (`browser_list_slots`, then `browser_open` with `slotId`) for clean, repeatable web checks without touching personal browser sessions.
- **T2 (Paired Personal Profiles & Observe-Before-Act)**: Target a paired personal profile (`profileId` or `alias`) only when an authenticated personal session is required. Always call `browser_observe` first and act on versioned semantic refs (`@r<rev>:<idx>`).
- **T3 (Safety Boundaries)**: Respect `requires_foreground`, `target_stale`, `target_obscured`, `target_suspended`, and `outcome_unknown` responses cleanly—re-observe on stale refs, never silently downgrade to blind screen clicks, and never attempt arbitrary script evaluation or cookie extraction.
<!-- END maga-browser-rule -->
