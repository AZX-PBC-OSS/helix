# App tables design: review findings and where they are answered

**Date:** 2026-12-08. A dated record; not maintained.
**Design:** [`docs/design/app-tables.md`](../design/app-tables.md), cited below by section number.
**Decision:** [ADR-0057](../adr/0057-app-tables.md).

Three model reviews, run through Archon's review workflow, shaped the design:

- **Astra**, on the first sketch (run `54a28d92`, verdict `not_ready`).
- **Kimi**, on the first full design (run `da4a9bed`; a diff review only, because
  the run reached its spend cap before the red-team step).
- **Kimi**, on the second revision (run `d2f5d045`).

Each table lists a review's findings and the design section that answers each.
Section numbers refer to the design as of this date.

### Astra, on the sketch (run `54a28d92`)

| # | Finding | Answer |
|---|---|---|
| C1 | Wrong-tier access | 5.5 grants for both roles; 5.6 per-role policies hardcode env; 6 role-split tests |
| C2 | Edge can read/alter every app's reservations | 5.5 no UPDATE on uniques, SELECT limited by 5.6 to own modifiable rows; hashed values. RLS on GUCs is not containment of an edge compromise (ADR-0002); grants are |
| C3 | Author-only insert rejected (NULL owner) | 5.5 trigger stamps author; 5.6 insert policy compares the stamped value |
| C4 | Write without read | 5.1 patterns: modifiers ⊆ readers |
| C5 | Update can change ownership/identity | 5.5 column grants + triggers |
| C6 | Uniqueness reveals hidden rows | 5.2 unique rule |
| C7 | `changes()` incomplete with a delay | 5.9 `xid8` passes bounded by snapshot `xmin`, `(txid, id)` continuation |
| C8 | Promotion is not the approval authority | 5.3 effective state written on approval/reduction/rollback; creation classified |
| C9 | Name reuse exposes retained rows | 5.4/5.5 table ids, `state`, active-name index; restore deferred |
| W | Edge-side rule missing | 5.7 per-verb edge check + RLS, tested both ways |
| W | Reference disclosure / one failure result | 5.2 reference rule and read-time ref resolution; 5.7 `invalid_reference` |
| W | Expired tombstones / permission changes | 5.9 purge high-water mark and `resync_required` |
| W | Cursor correctness | 5.8 typed expressions, Postgres-rendered values, size cap |
| W | Reservation update/release | 5.6 reservation policies; 5.7 uniques |
| W | Unbounded include work | 5.7 include bounds, fail rather than truncate |
| W | GIN index doesn't serve `->>` | 5.7 `eq` compiles to `@>` |
| W | Group / missing GUC semantics | 5.6 `app_db_uid()`, `app_db_in_group()` deny on missing; bounded `app.groups` |
| W | Filter typing | 5.7 compiler type checks |
| W | Unbounded row creation | 5.7 `writesPerDay` (N per batch) + `rowsMax` |
| W | Names ambiguous / colliding with system fields | 5.2 name rules |
| W | Lost insert reply duplicates | 5.7 idempotency keys |
| W | Edited sort field moves rows | 5.8 known limitation, documented |
| W | Parent/child inconsistent snapshot | 5.7 `REPEATABLE READ` |
| W | Reference check vs concurrent delete | 5.7: delete leaves refs dangling by design; they read as `null` |
| W | List-to-changes handoff | 5.9 first sync via `changes({ since: null })` |
| W | Creator identity exposure | 5.7 `authorId` only where readers see others' rows |
| W | Unique text exceeds index limit | 5.5 `value_hash` |
| W | Forced RLS omitted | 5.6 `FORCE ROW LEVEL SECURITY` plus a portal policy |
| W | Two refs to one table | 5.2 named relations |
| O | Telemetry redaction | 5.13, including DB error text |
| O | Fresh session with no groups | 5.6 deny on missing; group patterns need a re-checked snapshot |

### Kimi, on the first full design (run `da4a9bed`)

| # | Finding | Answer |
|---|---|---|
| C1 | Ref ids disclosed through defaults and later target narrowing | 5.2 no defaults on `ref`; ref values resolved on every read and filter |
| C2 | Elevated tables at app creation without approval | 5.3 creation classifies `db`; elevated tables pending and unusable |
| C3 | Baseline and elevated deltas applied separately | 5.3 one table is one unit; every effective state validated; `db` classifier area |
| C4 | Uniques under pattern and option evolution | 5.4 reservation rebuilds, blocked by data, atomic apply with advisory lock |
| C5 | `FORCE` RLS with no portal policy | 5.6 `portal_all`; migration owner never touches rows |
| C6 | Reservation grants break update/delete; tombstone anchor | 5.5 SELECT grant; 5.6 `app_db_owns_reservation` with `deleted_at IS NULL`; release before tombstone |
| C7 | `changes()` cursor incomplete; purge horizon | 5.9 passes, `(txid, id)` continuation, nil-UUID start, `purged_through_txid` |
| C8 | Read-time defaults disagree with filters and cursors | 5.4 backfill; required fields are always stored |
| W | Create policy admits removed tables; one tier helper for two roles | 5.6 `app_db_table()` requires `state = 'active'`, per-role copies with their own env literal |
| W | `inbox` idempotent replay needs to read the row | 5.7 replay returns `{ replayed: true }` with no id |
| W | Password/public/dev identity | 5.1 SSO apps only in v1; dev personas |
| W | Budget wiring for batches | 5.7 N writes, `used + N ≤ budget` |
| W | "Database wins" conflicts with ADR-0017 | 5.3 both must allow; no per-request registry read |
| W | No effective field-declaration storage | 5.3 fields travel in the effective manifest in the projection |
| W | Cursor size | 5.2 256-byte sortable text; 5.8 2 KiB cursor |
| W | Group serialization into the GUC | 5.6 note: validated, intersected, bounded |
| W | Restore model | 5.4 restore deferred |
| W | Blanket group refusal at the edge | 5.7 per-verb check |
| W | DB exceptions in telemetry | 5.13 SQLSTATE only |
| O | No audit for owner actions | 5.10 audit |
| O | Test gaps | 6, expanded per finding |
| O | Appendix A overstated | The appendix (now this record), revised |
| O | Author-only questions | Answered: creation (5.3), transitions (5.4), identity (5.1), ADR-0017 (5.3), restore (5.4), batch metering (5.7) |

### Kimi, on the second revision (run `d2f5d045`)

Rows in the two tables above that this review found partial are completed by
the answers below.

| # | Finding | Answer |
|---|---|---|
| C1 | Removed tables still accept inserts (`ELSE true` on a NULL pattern) | 5.6 explicit branch per pattern, `ELSE false`; 6 raw-SQL test |
| C2 | One exposure order turns some widenings into reductions | 5.3 per-verb audience comparison; 6 all 30 pairs |
| C3 | The database cannot enforce field rules for a stale edge | 5.3 app db revision, `app_db_assert_revision()`, RLS requires it |
| C4 | The uniqueness lock misses old-declaration writers and old scopes | 5.4 every write takes the lock, revision bumped in the apply; stale writers refused |
| C5 | Backfill race leaves a required field missing | 5.4 default written on insert from step 1; final step under the lock; revision check |
| C6 | Purge mark misses out-of-order purges | 5.9 `purge_gen` bumped by every purge, `purged_through_txid` only grows |
| C7 | Owner inbox delete bypasses `changes()` | 5.10 owner delete is a tombstone; 5.5 portal `UPDATE (data, deleted_at)` |
| W | `changes()` cursor unbound and unsigned | 5.9 signed and bound to app, tier, table and caller; strict parsing |
| W | Removed group member gets 403 instead of 410 | 5.9 access check before the read rule; client clears on 410 |
| W | Ref rule contradicts "narrowing never blocked" | 5.2 existing refs exempt; dependent tables join one unit |
| W | Bootstrap default privileges re-widen portal grants | 5.5 revokes plus bootstrap carve-outs; 6 regrant test |
| W | `authorId` ordering leaks inbox authors; cursor size wrong | 5.8 system sort fields limited; signed cursor, 4096-character cap |
| W | `rowsMax` racy | 5.7 `app_db_reserve_rows` conditional update on `app_db_state` |
| W | Idempotency body changes and key size | 5.7 `idem_hash`, 409 `idempotency_conflict`, 128-byte keys, inbox replay function |
| W | Migration-owner claim false for the superuser owner | 5.6 note narrowed; 6 scratch non-superuser owner |
| O | One open writer stalls every feed | 5.9 feed lag noted; 5.13 `INSTR_DB_FEED_HORIZON_AGE` |
| O | Author-only questions | Settled: transitions (5.3), revision and locking (5.3, 5.4), purge and cursor (5.9), inbox deletion (5.10), ref exemption (5.2), replay (5.7), defaults on insert (5.7), optional values and uniqueness (5.2) |
