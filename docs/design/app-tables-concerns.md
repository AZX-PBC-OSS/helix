# App tables: concerns and answers

**Status:** Working document, 2026-12-08; updated 2026-12-14 after the panel review. Companion to
the [design](app-tables.md) and [ADR-0057](../adr/0057-app-tables.md). Nothing built.

This lists the questions people will ask before agreeing to build app tables,
grouped by who is likely to ask. Each has an answer and a verdict:

- **Answered**: the design already covers it (section given).
- **Weak**: there is an answer, but a reasonable person could push back.
- **Open**: no good answer yet; a decision is needed before building.

The open and weak items are collected at the end.

---

## 1. Platform maintainers

| # | Concern | Answer | Verdict |
|---|---|---|---|
| M1 | Why build this instead of exposing Postgres (Supabase/PostgREST) or giving each app its own database? | Exposing SQL needs trusted policy authors; per-app databases add infrastructure RLS already replaces. Design 4.1. | Answered |
| M2 | JSONB in one shared table won't perform. | Equality filters use the GIN index, which spans every app's rows, so a common field and value also matches other apps' rows before the table filter. Range filters and sorts on fields are not indexed: within one table they scan that table's rows. `rowsMax` (200,000 per app per tier) bounds the scan, and the existing per-query `statement_timeout` (`apps/edge/src/db/pool.ts`) bounds the worst case. There is no measured number yet. | **Weak**: needs a load test with a 200k-row table, a common field and value shared with other apps, and a stated p95 target, in phase 2 before sync is built |
| M3 | One heavy app slows every other app (noisy neighbour). | Same pool, same table. Bounds: page size, include budget, statement timeout, `rowsMax`. There is **no read budget** (also true of the list verb today, TODO.md). | **Weak**: a per-app read rate limit is the obvious addition |
| M4 | A lot of new code in the edge, the trusted path. | No new dependency, no ORM, fixed SQL with parameters only (design 5.7). Still the largest addition to the edge since auth. | **Weak**: commit to a dedicated security review pass, as the auth handoff got |
| M5 | Every request now does a revision check, and every write an advisory lock. | One indexed lookup and one in-memory lock per transaction. The lock only waits during a schema step on that table. | Answered |
| M6 | Prisma can't express `xid8`, per-role policies or definer functions. | Prisma models for the tables (with `Unsupported("xid8")`), and the rest in hand-written migration SQL guarded by `pg_roles` checks, as the existing RLS migrations do. | Answered |
| M7 | The repo's columns are camelCase (`"appId"`); the design's SQL is snake_case. | The design's SQL is illustrative; the build follows the repo's Prisma convention. | Answered |
| M8 | One long-open transaction anywhere delays every app's `changes()` feed. | True; it never loses rows. Metric `INSTR_DB_FEED_HORIZON_AGE` (design 5.9, 5.13). | Answered |
| M9 | What happens to rows when an app is archived? | Not covered. Apps are archived, not deleted (`apps/portal/src/routes/apps.ts:329-346`). | **Open** |
| M10 | Two ways to store data (`shared` prefixes and tables). Which should app authors use? | Tables for anything relational on SSO apps; key-value scopes stay for password/public apps and simple settings. Docs and the deploy skill must say so. | Answered (docs work) |

## 2. Security reviewers

| # | Concern | Answer | Verdict |
|---|---|---|---|
| S1 | A hostile frontend calls the API directly. | Expected. Patterns are enforced per user by the edge and by RLS, never by the UI (design 5.1, 5.6). | Answered |
| S2 | An edge compromise reads every app's rows. | Yes, as with `app_data` today: GUC-based RLS is not containment of a compromised process (ADR-0002). Grants are: the edge cannot delete rows, change authors or touch secrets. | Answered (stated honestly) |
| S3 | Someone removed from a group keeps access. | Until the session's next group re-check, the same cadence as app visibility. `changes()` then answers 410 and the client clears its copy (design 5.9). | Answered |
| S4 | `authorId` exposes a stable directory id. | The same value `/_api/me` already returns, and only on patterns where readers see other people's rows. | Answered |
| S5 | Unique values are stored as unsalted hashes; emails are guessable. | The portal reads them all; the edge reads only reservations of rows the caller may modify, under RLS. A compromised edge can read them all, and the rows anyway. | Answered |
| S6 | One user floods an `inbox` or `shared` table and uses up the app's daily write budget for everyone. | `writesPerDay` is per app, not per user, as for `app_data` today. | **Weak**: a per-user write rate limit would fix it; not designed |
| S7 | Rotating the edge auth secret breaks cursors. | They fail as `cursor_mismatch` and clients restart the listing or resync. Document it. | Answered |
| S8 | Anyone with a dev token can act as any persona. | Only on the dev tier, which holds only dev data (design 5.1). | Answered |
| S9 | Expensive queries (100-value `in` × 8 filters) as a denial of service. | Bounded by the query schema, include budget and statement timeout; see M3. | Weak (same as M3) |
| S10 | Deleting a field leaves its values in the database. | Yes: removed fields are hidden, not erased, so re-adding restores them (design 5.4). An owner who removes a field to get rid of data hasn't. | **Open** |
| S11 | A person leaves the organisation; their private rows remain. | No per-person erasure exists. Tombstones also keep `author_oid` for the retention period. | **Open** |
| S12 | Can the app's owner read my `private` rows? | Yes, in the portal's Tables view and export, audited (design 5.10). `private` means private from other users, not from the owner; the docs say so. | Answered (decided 2026-12-14) |
| S13 | A user in more than about 200 groups. | Entra drops the groups claim; every group rule denies them, logged, as for `group` visibility today (ADR-0040). | Answered (inherited limitation) |
| S14 | Can the edge read other apps' table names, group ids or row counts? | No: the metadata tables are partitioned by app and tier like the rows (design 5.5). | Answered |

## 3. Admins who approve changes

| # | Concern | Answer | Verdict |
|---|---|---|---|
| A1 | What exactly am I approving? | Not designed. Deltas today render as paths (`data.sharedWritePrefixes[+x]`). A table needs a plain sentence: "Anyone signed in can read `properties`; members of Program team can add and edit." | **Open** (approval UI copy) |
| A2 | Approval friction: an agent iterating on the dev tier waits for an admin before it can even test a `shared` table. | The manifest is app-level, so approval gates both tiers. | **Open** |
| A3 | Can an approved table later widen without me? | No. Any change that gives anyone new read, create or modify is elevated (design 5.3). | Answered |
| A4 | A change I approved hasn't taken effect. | It may be blocked by data or still backfilling; the portal shows why (design 5.4). | Answered |
| A5 | Can the owner widen who reaches a table by changing the app's visibility (`group` to `internal`)? | Not without approval: while an app has tables, a sign-in widening is elevated (design 5.1, 5.3). | Answered |

## 4. App authors and agents

| # | Concern | Answer | Verdict |
|---|---|---|---|
| D1 | How do I move my existing data (ListGen's packed `shared` keys) into tables? | Not designed. Through the API it costs one write per row against `writesPerDay`, and every imported row is authored by whoever ran the import, which breaks `private` and `authored` semantics. | **Open**, and the biggest adoption risk |
| D2 | I need to create a route and its stops atomically. | Only a batch into one table is atomic. Writes across tables can half-succeed. | **Open** |
| D3 | I need to insert-or-update by a unique field (sync from an external system by `apiId`). | No upsert. The app must query, then insert or update, and handle the race. | **Open** |
| D4 | I need search ("properties whose name contains…"). | Only equality, `in` and ranges. A prefix search works with `gte`/`lt` on a text field; contains does not exist. | **Weak** |
| D5 | I need counts and totals for a dashboard. | Deferred `count()` (design 2). Today: page through everything. | Weak (accepted non-goal) |
| D6 | I renamed a field and lost my data. | Rename means remove plus add; the old values stay under the old name, hidden. | **Open** |
| D7 | How does the agent or CLI learn that a table is pending, blocked or backfilling? | Not designed. `helix deploy` must print each table's state, and `helix types` must mark tables not yet effective. | **Open** (CLI design) |
| D8 | Generated types match my manifest, but the server is still on the old one. | Types come from the effective manifest (design 5.11), so code written against a pending table fails to compile until approval. That is correct but surprising. | Weak (document it, see D7) |
| D9 | Can my background jobs read or write tables? | Not in this version. Custom jobs (ADR-0053) reach key-value app data through the edge, but every table row needs an author from a signed-in session, and a job has none. Decided with custom jobs (ADR-0053 or a follow-up), not here. | Answered (non-goal, decided 2026-12-14) |
| D10 | Live updates. | Poll `changes()`. Realtime is a non-goal. | Answered (non-goal) |
| D11 | Can an owner load reference data (a property list) without writing an app screen for it? | No owner import exists, and the app's import counts against the write budget. | **Open** (overlaps D1) |
| D12 | Do the limits fit the motivating app? | 64 KiB rows, 32 tables, 200k rows. ListGen's data fits; its packing workarounds go away. Not measured against its real row counts. | Weak: check against ListGen's data |
| D13 | Can a table enforce a rule like "only the active refresh may settle results", or "only the lease holder writes an investigation"? | No. Patterns decide who may write; the declaration decides each field's shape. Rules about the state of a write are the app's code to decide (decided 2026-12-13; a non-goal in the design and ADR). Who-rules beyond the patterns wait for per-app roles. | Answered (decision) |
| D14 | Why not just add bulk reads and changed-since lists to key-value app data, as ListGen asked? | That fixes sync but leaves relations, packing, deletes and per-row access where they are, and the feed would be built twice. Tables cover all of them (ADR-0057, context). | Answered |
| D15 | I added a required field and every client re-synced the whole table. | A backfill bumps every filled row's version, so edits in flight get a 412 and syncing clients receive the table again (design 5.4). Add fields as optional on large, busy tables. | Answered (documented cost) |

## 5. Operators

| # | Concern | Answer | Verdict |
|---|---|---|---|
| O1 | How much storage does each app use, and what will it cost? | Row counts per tier in the portal (design 5.10). No bytes per app, no operator-wide view. | **Weak** |
| O2 | Can I turn the feature off for my install? | Not designed. Other open surfaces have operator switches (`PORTAL_ALLOW_*_APPS`). | **Open** (small) |
| O3 | An owner deleted a removed table's data by mistake. | Typed-name confirmation and audit; no undo. Restoring one app from a database backup restores every app. | Weak (accepted) |
| O4 | Removed tables kept forever grow storage. | Kept until the owner deletes them, by decision. O1's visibility helps. | Answered (decision) |
| O6 | We restored the database from a backup. Do clients miss changes? | No: transaction ids go backwards after a restore, so cursors ahead of the current id get 410, and the restore runbook regenerates every feed epoch so all cursors resync (design 5.9). | Answered (runbook step) |
| O5 | What do I alert on? | Spans and metrics in design 5.13: denials, stale-revision refusals, feed lag, purge and backfill loops. | Answered |

---

## Open items, with a proposed answer for each

1. **D1 + D11, bringing data in.** Proposal: an owner-run **import** in the
   portal (CSV/JSON into one table, as `helix_portal`). It doesn't count
   against the write budget, and rows are authored by a fixed `import:<owner>`
   identity. Imports into `private` tables need an author column mapped to real
   users, or are refused. Audited.
2. **D2, atomic writes across tables.** Proposal: a `POST /_api/db/batch` of up
   to 100 operations across tables, all-or-nothing, each checked as if sent
   alone. Or defer, and document that the app must order its writes and clean up.
3. **A2, approval on the dev tier.** Proposal: approval applies per tier, and
   dev-tier tables are baseline (dev data only, and the developer is the only
   user). Prod still needs approval. This changes "the manifest is app-level".
4. **M9, archived apps.** Proposal: rows are kept, unreachable while the app is
   archived, and deleted with the app if it is ever purged. The same as
   `app_data` should do; check what it does today.
5. **S10, removed-field data.** Proposal: the portal offers "erase values" on a
   removed field (owner, audited), which strips the key from every row through
   the backfill machinery.
6. **S11, a person leaves.** Proposal: the owner can erase one person's rows
   across an app's tables (by author), audited. Tombstones drop `author_oid` on
   purge.
7. **D3, upsert.** Proposal: `PUT /_api/db/:table?by=<uniqueField>` inserts or
   updates by a unique field, using the reservation to arbitrate the race.
8. **D6, rename.** Proposal: a field may declare `renamedFrom: <oldName>` (same
   type); the backfill machinery copies the values and the old name is removed
   in one change.
9. **D7 + A1, telling people what is happening.** CLI output and approval copy
   need a short design of their own; no decision, just work to schedule.
10. **O2, an operator switch.** Proposal: `PORTAL_ALLOW_APP_TABLES`, default on.

And the weak items worth committing to before building: a load test with a
target (M2), a per-app read rate limit (M3, S9), a per-user write rate limit
(S6), a dedicated security review (M4), and checking the limits against
ListGen's real data (D12).

## A plan in phases (no code)

Each phase ships something usable and is reviewed before the next.

1. **Foundation.** Manifest `db` schema and validation, the classifier's `db`
   area with per-verb pattern comparison and per-table units, the storage
   migration (tables, triggers, grants, RLS, revokes and bootstrap carve-outs),
   the portal syncing effective state, and role and RLS tests. Usable result:
   approved tables exist and the database enforces the patterns.
2. **Reading and writing.** Edge routes, query compiler, includes, pagination,
   signed cursors, idempotency, budgets, ref resolution, telemetry; `helix
   types` and the client. The load test (M2) runs here. Usable result: an app
   can use tables, without sync or schema evolution.
3. **Sync.** `changes()`, the purge loop, owner `inbox` tombstones.
4. **Schema evolution and owner tools.** Backfill, blocked-by-data uniqueness,
   the portal Tables view, conflict display, export, removed tables, audit.
   Plus whichever open items above are accepted (import, erase, rename).
5. **Dev personas and polish.** Personas, CLI status output, approval copy,
   docs.

The first phase can start before every open item is decided; items 1, 2, 3 and
7 change phases 2 and 4, and item 3 changes phase 1's approval work.
