# App tables: panel review, and where each finding is answered

**Date:** 2026-12-14. A dated record; not maintained.
**Reviewed:** branch `design/app-db-sketch` at commit `df49d0c`: [ADR-0057](../adr/0057-app-tables.md), the [design](../design/app-tables.md), the [concerns register](../design/app-tables-concerns.md) and the [2026-12-08 review map](2026-12-08-app-tables-design-reviews.md).

## The panel

Reviews ran through Archon's azx workflows. Round 1 reviewed the change independently; round 2 judged every round-1 finding and looked for what round 1 missed.

| Round | Reviewer | Run | Verdict |
|---|---|---|---|
| 1 | Opus (`claude-opus-5-5`) | azx/review `5172dc83` | not_ready, 9 findings |
| 1 | Kimi (`kimi-k3p1-pro`) | azx/review `26fba1ce` | not_ready, 11 findings |
| 2 | Fable (`claude-fable-5-2`, Sonnet and GLM helpers) | azx/research `a14c17f3` | All 20 round-1 findings real, none refuted; 11 more found |

A third round-1 reviewer (Sol) did not run: its provider's spend limit was reached. Fable's first round-2 attempt as an azx/review run (`b0aa0781`) stopped at a per-step cost cap and produced no findings; the research run replaced it. Fable's research run used two independent investigators and a verification pass. Nothing was run against Postgres, and Kimi's red-team tests were read, not run.

## Decision taken during the review

The design stated no isolation level for writes and gave two orders for the table lock and the revision check (finding 1). The owner decided on 2026-12-14: **writes run at `READ COMMITTED`, take the table's shared lock first and assert the revision after it; reads keep `REPEATABLE READ`, take no lock and assert first.**

## Findings and answers

Section numbers refer to the design after the 2026-12-14 revision.

| # | Finding | Found by | Round 2 | Answer |
|---|---|---|---|---|
| 1 | A write waiting on a schema step commits under the old declaration if writes run at `REPEATABLE READ`; the design gives two orders for lock and revision check | Opus | Confirmed; investigators split blocking/warning on whether line 766 covered writes | Owner decision above; design 5.3, 5.4, 5.7; ADR Decision 5, I5; waiting-writer test in 6 |
| 2 | Under `REPEATABLE READ`, a second writer gets a serialization error instead of queueing or a 412 | Fable (part 1) | New | Same decision: `READ COMMITTED` queues inserts and re-checks `If-Match`; design 5.3 |
| 3 | Dev-tier helper functions hardcode `'prod'`; the earlier review map claimed per-role copies | Kimi (critical) | Confirmed; lowered to warning | Helpers take the tier as an argument from each role's policy literal; design 5.6; dev-tier test in 6 |
| 4 | Inbox replay cannot read rows under `FORCE` row security | Kimi | Confirmed | Definer functions owned by a `NOLOGIN` `helix_db_definer` role with narrow grants and its own policies; design 5.5 |
| 5 | The row-cap function has no source for its limit | Kimi | Confirmed | `app_db_state.rows_max`, written with each revision; design 5.5, 5.7 |
| 6 | Deletes and purges both decrement the live-row counter | Opus, Kimi | Confirmed; raised to warning | Only a live row ceasing to be live decrements; purge never does; `app_db_release_rows`; design 5.7 |
| 7 | A first `inbox` table cannot satisfy both approval rules; `shared` → `inbox` adds a group; shared groups have no unit | Kimi; Fable (part 1) | Confirmed | A group is its own approval unit; a table waits with a pending group; design 5.3; ADR Decision 4 |
| 8 | ADR says only the portal can read unique hashes | Opus | Confirmed; severity split | Corrected in the ADR and concerns S5 |
| 9 | Design says "Approved", ADR says "Proposed" | Opus | Confirmed | Both Proposed |
| 10 | A purge during a long first sync forces needless restarts | Opus | Confirmed; part 2 raised to warning | First-sync passes are exempt; design 5.9 |
| 11 | Synced references stay stale when a target is deleted or narrowed | Kimi | Confirmed by part 1, plausible per part 2 | `ah` covers referenced tables, so narrowing or removal sends a 410; clients resolve refs against their own copy of the target; design 5.9 |
| 12 | Remove and re-add of a field with another type | Kimi | Confirmed by part 1 | Refused while values remain; design 5.4 |
| 13 | A backfill can push a row past 64 KiB | Kimi | Confirmed by part 1 | Size preflight; such rows block the change; design 5.4 |
| 14 | Existing long values produce cursors the server rejects; no rule for tightening `maxLength` or `enum` | Kimi; Fable (part 1) | Confirmed by part 1 | Tightening a field is blocked by data; design 5.4 |
| 15 | Rollback listed as a source of schema change | Kimi | Confirmed | Removed; rollback never changes tables; design 5.3 |
| 16 | Jobs cannot use tables; the worked example moves job-written data into tables | Fable (part 1) | New | Non-goal for this version, decided with custom jobs; worked example notes the refresh runs in browser tabs today |
| 17 | The owner can widen "any signed-in user" by changing visibility without approval | Fable (part 1) | New | Elevated while the app has tables; design 5.1, 5.3; ADR I4, Decision 3 |
| 18 | Owners and platform admins read every `private` row in the portal, undisclosed | Fable (part 1) | New | Disclosed in the design, ADR Decision 10 and security table; owners keep the access (decided 2026-12-14) |
| 19 | `changes()` silently skips rows after a database restore | Fable (part 1) | New | Cursor ahead of the current transaction id gets 410; per-tier `feed_epoch` regenerated by the restore runbook; design 5.9 |
| 20 | Users in more than about 200 groups silently fail every group pattern | Fable (part 1) | New | The same fail-closed, logged limitation as `group` visibility (ADR-0040); documented in design 5.1 and the ADR |
| 21 | Table metadata readable across apps and tiers | Fable (part 1) | New | RLS on `app_db_tables`, `app_db_state`, `app_db_personas`; design 5.5 |
| 22 | "A compromised edge cannot change authors" overstates | Fable (part 1) | New | Corrected: it can create rows as anyone |
| 23 | The equality index spans every app's rows | Fable (part 1) | New | Load-test case; design 5.7; ADR consequences |
| 24 | A backfill re-sends the whole table and fails in-flight edits | Fable (part 1) | New | Documented cost; design 5.4; concerns D15 |
| 25 | Smaller inconsistencies: ADR-0015 wording, SSO on the dev gateway, where personas live, "this appendix" | Fable (part 1) | New | Each corrected |
| 26 | Housekeeping: stale open-question pointer, ListGen prefix counts, load-test phase, ADR date, blank line at the end of the ADR index | Opus, Kimi | Confirmed | Each corrected |

## Not answered by this revision

- Decided by the owner on 2026-12-14 after the review: owners keep seeing `private` rows, disclosed and audited; how jobs reach tables is decided with custom jobs, not in ADR-0057.
- Nothing was run against Postgres. The isolation decision follows documented Postgres behaviour; the design's waiting-writer test must prove it.
- ListGen's repository was not read by the panel.
