<!-- BEGIN maga-anchors-rule -->
## Session Memory (`maga-anchors`)
- **`anchor_record`** (at most once per turn; durable facts NOT in `AGENTS.md`): `user_veto`, `verified_dead_end` (`scope: "repo"` if cross-session), or `quant_anchor`. Write `statement` as one concise sentence in the user's language (no raw log fragments), and put rationale, constraints, `tried`/`why_failed`/`reopen_if`, and `evidence_ref` in `detail` and structured fields. Never log routine edits, typos, or micro-steps.
- **`milestone_record`** (major stage kickoff/completion only; 3–8 stages per session): upsert coarse cross-turn milestones via a stable `stage_key` (`active` -> `done`) with a concise user-language `title` naming concrete subject + outcome (no bare workflow verbs) and deliverables/commits/metrics in `detail`.
<!-- END maga-anchors-rule -->
