# App tables: relational storage for hosted apps — design

**Status:** Proposed, with [ADR-0057](../adr/0057-app-tables.md). Revised 2026-12-14 after a panel review. Nothing built.
**Decision:** [ADR-0057](../adr/0057-app-tables.md).
**Reviews:** [2026-12-08 design reviews](../reviews/2026-12-08-app-tables-design-reviews.md)
and the [2026-12-14 panel review](../reviews/2026-12-14-app-tables-panel-review.md)
map each review finding to the section that answers it.
**Concerns:** [app-tables-concerns.md](app-tables-concerns.md).
**Related:** ADR-0002 (role split + RLS), ADR-0007 (portal authz), ADR-0015
(three-scope app data), ADR-0016 (approval classifier), ADR-0017/0025 (registry
projection), ADR-0020 (static-only), ADR-0021 (metering), ADR-0023 (app-id
partitioning), ADR-0037 (telemetry), ADR-0041 (write concurrency), ADR-0042
(prefix grants + list), ADR-0043 (identifiers), ADR-0048 (canonical `oid`),
`docs/design/app-data-storage.md`, `docs/design/dev-mode.md`.

---

## 1. Intent

Hosted apps' data is almost always relational. The app-data gateway gives them
key-addressed JSON values in three scopes (`user`, `collection`, `shared`), and
building relational data on keys is painful. The goal is **better developer
experience for reading and writing relational data**: declare tables, then
query, filter, page, relate and change rows, while every frontend stays hostile
(architecture decision 1).

The motivating evidence is a deployed field-sales planner built on `shared` +
`user`. To fit its data into keys it built about 20 key prefixes and a 314-line
key builder (relations are ids inside key strings); packed 50 records per value
to stay under the 64 KiB cap, with sidecar records, numbered continuation parts,
a deterministic repacker and a per-upload write budget; overwrote obsolete
records with empty ones because `shared` has no delete; synced by listing its
shared prefixes to the end and diffing versions; and kept its own write-policy table
that it documents as **not** a security boundary, because Helix grants are
app-wide and any signed-in user can call the gateway directly.

## 2. Goals, non-goals, anti-goals

**Goals**

- An app declares tables, typed fields and references in its manifest.
- It filters, sorts, pages and follows references through `/_api/db/*`, with a
  typed client generated from the manifest.
- Per-row access comes from one of six named **access patterns** per table,
  enforced by the edge and again by Postgres RLS, approved through the existing
  classifier.
- A `changes()` feed an app can build sync on without missing a row.
- Existing app-data scopes keep working unchanged.

**Non-goals (this version)**

- Realtime subscriptions, file storage, aggregates (a `count()` may follow),
  offline sync engines, owner editing of rows in the portal (including fixing
  rows that block a change, 5.4), in-place field type conversion, joins beyond
  declared references.
- Tables for apps with `password` or `public` visibility (5.1).
- Tables for custom jobs (ADR-0053). Every row needs an author from a
  signed-in session, and a job has none. How a job reads and writes tables is
  for ADR-0053 or a later change to decide; until then jobs keep key-value app
  data.
- Restoring a removed table (5.4). Its data is kept until the owner deletes it.
- Rules about the state of a write: whether a write is valid given other rows,
  the row's previous values, or how its value was produced. The app's code
  decides these. Who-rules beyond the six patterns (for example roles instead
  of one group per table) wait for per-app roles (ADR-0007).

**Anti-goals — failure even if it works**

- An app-authored policy, predicate or SQL fragment reaches the database.
- A rule depends on anything the frontend sends rather than the verified
  session and the approved manifest.
- An agent's manifest edit destroys data.
- A widening of access takes effect before admin approval, including at app
  creation.
- A field declared `unique` holds duplicate values.
- A new runtime dependency in the edge (ADR-0003), or an ORM in the edge.

## 3. Constraints from the repository

- Same-origin gateway on the app host (ADR-0014); Origin/CSRF checks as today.
- `helix_edge` sees `env='prod'` only and `helix_dev` sees `env='dev'` only;
  both hardcode their env literal in RLS (`apps/edge/src/db/partition.ts`,
  `role-split.integration.test.ts`). The `app.env` GUC is defense in depth.
- GUCs are set only through `withPartition` (`set_config(..., true)`).
- Neither runtime role owns the tables; no `BYPASSRLS` (ADR-0002). `helix_portal`
  is also a non-owner without `BYPASSRLS`, so it needs its own policies.
- The portal owns the schema and migrations (Prisma); the edge uses hand SQL.
- The edge decides from its in-memory registry projection and never queries the
  registry per request (ADR-0017, ADR-0025).
- Identifiers follow ADR-0043 (printable ASCII rules).
- Telemetry ships with the change (AGENTS.md).

## 4. Approaches

### 4.1 Storage

| Option | Shape | Why not / why |
|---|---|---|
| Real tables per app | A Postgres schema per app, DDL from the manifest | Per-deploy DDL and migrations, dynamic SQL against runtime-discovered tables in the trusted path, per-schema grants and policies. |
| **Rows as JSONB documents in platform tables (chosen)** | One rows table keyed by app, env, table id; fields validated by the edge from the manifest | No per-app DDL; schema change is a manifest diff; extends `app_data`'s grant and RLS model; fixed hand-written SQL. Cost: the database does not enforce types or references (the gateway does), and ad-hoc filters slow down past ~10^5 rows per table. |
| Database per app | SQLite/libSQL or a Postgres database per app | New infrastructure, durable volumes, per-app backup and ops, for isolation RLS already gives. |
| Supabase/PostgREST | Expose Postgres with developer policies | Requires trusted policy authors and exposes SQL. |
| Managed document DB | e.g. Cosmos | New dependency; ties installs to one cloud. |

The API never exposes SQL, so moving a large app to real tables later stays
possible.

### 4.2 Access rules

| Option | Why not / why |
|---|---|
| **Fixed named patterns, owner-approved (chosen)** | Small, testable, classifiable; covers the motivating app. Rules outside the set are impossible until added. |
| Agent-written RLS expressions | Approving arbitrary predicates safely is not realistic; a policy bug is a leak. |
| App-wide grants, ergonomics only | Leaves the motivating app's authorization gap open. |

Independent read and write rules were tried first and rejected after review:
any combination where someone may modify a row they cannot read either cannot
work under Postgres RLS (UPDATE/DELETE need SELECT visibility) or leaks through
uniqueness. The patterns below enumerate only the combinations that hold.

### 4.3 Data that blocks a schema change

| Option | Why not / why |
|---|---|
| Refuse the change | The owner is stuck: in `private` and `authored` tables only authors can fix their rows. |
| Grandfather existing duplicates | `unique` would be false for some rows; an app that looks rows up by that field can silently get two. |
| Owner deletes or edits conflicting rows in the portal | A new owner-side write path; the user chose not to build one. |
| **Hold the change as blocked, show the conflicts, let the app fix them (chosen)** | No new write path; the change applies by itself once the data allows it. |

## 5. Design

### 5.1 Access patterns

"Author" is the row's creator, stamped from the session (`oid`, ADR-0048) by a
database trigger. The app can never set or change it.

| Pattern | Read | Create | Modify (update, delete) |
|---|---|---|---|
| `private` | author | any signed-in user | author |
| `authored` | any signed-in user | any signed-in user | author |
| `shared` | any signed-in user | any signed-in user | any signed-in user |
| `curated` | any signed-in user | group | group |
| `team` | group | group | group |
| `inbox` | group | any signed-in user | nobody |

- In every pattern, modifiers ⊆ readers. `inbox` is the only pattern where a
  creator cannot read rows back; nobody modifies its rows (owners delete them
  from the portal).
- **Group**: one per table, named in the manifest's `groups` map to an Entra
  group id, checked against the session's re-checked `groups` snapshot. A user
  in more than about 200 groups gets no groups claim from Entra; the edge then
  reads no groups and denies every group rule, as it does for `group`
  visibility today (ADR-0040 decision 10, `apps/edge/src/auth/oidc.ts`). The
  same limitation, logged the same way.
- **Deferred until an app asks**: a group-scoped `authored` (team reads, each
  member modifies own).

**Who can use tables (v1).** Only apps with sign-in visibility (Entra SSO). The
manifest validator refuses a `db` capability on an app with `password` or
`public` visibility, and a visibility change away from SSO is refused while the
app has a `db` capability. While an app has tables, a visibility change that
lets more people sign in (`group` to `internal`, or adding groups to a `group`
app's list) widens every table readable or writable by "any signed-in user",
so it is elevated and waits for an admin, like any other widening (5.3).
Reason for the SSO rule: patterns are built on a stable author
identity. Password apps mint a fresh pseudonym per login
(`apps/edge/src/auth/password.ts:58-60`), so a `private` row would be lost at
the next login; public apps have no identity for anonymous visitors
(`gate.ts:123-153`). Those apps keep the existing storage, and the anonymous
write-only `collection` stays the way to take anonymous submissions.

**Dev tier identity (personas).** On the dev-gateway today every request
resolves to the developer with `groups: []`
(`apps/edge/src/devGateway/resolver.ts`), which would make every group pattern
untestable. For tables:

- The developer defines **personas** for an app in the portal: a name (same
  name rule as 5.2) and a subset of the manifest's declared group names.
- A dev-gateway request with `X-Helix-Dev-Persona: <name>` resolves to a
  synthetic identity `oid = "dev-persona:<appId>:<name>"` whose groups are the
  persona's group ids. An unknown persona name is 400.
- With no header, the request is the developer as today, plus membership of
  every group the manifest declares.
- Personas exist only on the dev surface, which runs as `helix_dev` and sees
  only `env='dev'` rows. They never apply on app hosts. They are stored in
  `app_db_personas` (5.5) and reach the edge in the registry projection.

### 5.2 Manifest

```yaml
capabilities:
  db:
    groups:
      program-team: 3f1c9a2e-…        # Entra group id
    tables:
      properties:
        access: curated
        group: program-team
        fields:
          name:    { type: text, required: true, sortable: true }
          county:  { type: text, required: true }
          apiId:   { type: text, unique: true }
          units:   { type: number }
          details: { type: json }
      routes:
        access: private
        fields:
          name:   { type: text, required: true, unique: true }   # unique per author
          status: { type: text, enum: [open, done], required: true, default: open }
        relations:
          stops: { table: stops, field: route }      # routes → its stops
      stops:
        access: private
        fields:
          route:    { ref: routes, required: true }
          property: { ref: properties, required: true }
          position: { type: number, required: true, default: 0, sortable: true }
      outcomes:
        access: authored
        fields:
          property:  { ref: properties, required: true }
          kind:      { type: text, enum: [signed, declined, try_again], required: true }
          visitedAt: { type: timestamp, required: true, sortable: true }
      feedback:
        access: inbox
        group: program-team
        fields:
          body: { type: text, required: true, maxLength: 4000 }
    rowsMax: 200000          # per app, per tier
  data:
    writesPerDay: 50000      # the existing data budget; table writes count against it
```

A `db` capability requires `data.writesPerDay` to be set, as write prefixes do
(ADR-0042): tables use the app's one existing write budget rather than a second
one.

Reverse relations are declared on the referenced table (`relations` above), so
two refs to one table never collide.

**Field types**: `text` (default `maxLength` 4096; `enum` allowed), `number`
(finite IEEE double), `boolean`, `timestamp` (ISO 8601 UTC, millisecond
precision, stored in canonical fixed-width form), `json` (opaque; not
filterable, sortable or unique), `ref` (a row id in a named table; filterable
with `eq`/`in` only, not sortable).

**Field options**: `required`, `default` (required when adding a `required`
field to a table that has rows; not allowed on `ref` or `unique` fields),
`unique`, `sortable` (on `text`, `number`, `timestamp`, `boolean`; requires
`required`; a sortable `text` field's `maxLength` is 256 UTF-8 bytes at most so
cursors stay small), `maxLength`. A missing optional value never takes part in
uniqueness: only stored values are reserved, as with SQL `NULL`s.

A `ref` or `unique` field therefore cannot be added as `required` to a table
that already has rows: there is no safe default (a default ref would hand every
historical row the same, possibly unreadable, id; a default unique value would
collide). Add it as optional, have the app fill it, then make it required
(5.4).

**Names**: table, field, relation, group and persona names match
`^[a-z][a-zA-Z0-9]{0,47}$` (a subset of ADR-0043's printable ASCII), and may not
be a system field (`id`, `version`, `createdAt`, `updatedAt`, `authorId`,
`mine`, `deleted`). Limits: 32 tables per app, 64 fields per table, 8 relations
per table, 16 groups per app. These bounds also keep `table` a bounded
telemetry dimension.

**Reference rule** (declaration time): a `ref` from table S to table T is
allowed when T is readable by every signed-in user (`authored`, `shared`,
`curated`), or when S and T have the same pattern and the same group. `inbox`
tables may reference but may not be referenced. The rule applies to a requested
manifest, for refs that the request adds or changes. A ref that already exists
is never re-checked when only its target T narrows, changes group or is
removed, because reads never trust the rule (next paragraph); such a reduction
is never held for it. When one request adds S with a ref to a T that is itself
waiting for approval, S joins T's unit (5.3) and they apply together.

**Ref values are resolved on every read.** A response, a `changes()` row or an
include returns a ref field's id only when the caller can currently read the
target row; otherwise the field reads `null`. The edge resolves each page's ref
values per ref field in one batched query (`id = ANY($ids)` under the target's
pattern predicate and RLS), the same query a forward include runs without the
data. An `eq`/`in` filter on a ref field first checks which of the filter's ids
the caller can read and drops the rest, so filtering by an unreadable id
matches nothing. This holds through any later narrowing, group change, row
deletion or table removal of T, which is why narrowing a referenced table is
never blocked.

**Unique rule** (declaration time): `unique` is allowed on `authored`,
`shared`, `curated` and `team` (every creator can read every row, so a
conflict reveals nothing hidden); on `private` it is unique **per author**; it
is not allowed on `inbox`. A requested manifest that moves a table to `inbox`
must drop its `unique` options in the same change.

### 5.3 Approval and effective state

The `db` capability goes through `classifyChange` (ADR-0016) like every other
grant. The edge and the database only ever see the **effective** (approved)
declaration, never the requested one.

| Change | Classification (proposal; builder sets exact risk) |
|---|---|
| Add a `private` table, or an `inbox` table whose group is already approved | baseline (like `user` scope and collections) |
| Add an `authored`, `shared`, `curated` or `team` table | elevated (unbounded creation and/or shared readership, like write prefixes) |
| Change a table's pattern so that anyone gains read, create or modify (rule below) | elevated |
| Change a pattern so that nobody gains anything; remove a table, remove a field, drop an option | reduction: applies immediately, no deploy |
| Add or change a group id behind a name | elevated, as its own unit (below) |
| A visibility change that lets more people sign in, while the app has tables | elevated (5.1) |
| Raise `rowsMax` / `writesPerDay` | as existing budgets |
| Add a field, relation or option | baseline, if it passes the declaration rules |
| Change a field's type | refused at validation (add a new field instead) |

**Pattern changes are compared per verb.** The six patterns do not sit on one
line from narrow to wide: `team` → `private` takes reading away from the group
but lets every signed-in user create, and `authored` → `curated` lets group
members modify other people's rows. So the classifier compares the audience of
each verb separately, using the sets in 5.1: `nobody` ⊂ `author` ⊂ `all`,
`nobody` ⊂ `group` ⊂ `all`, with `author` and `group` incomparable (and a
different group id incomparable with the old one). A change is a reduction only
when, for read, create **and** modify, the new audience is a subset of the old;
anything else is elevated. Examples: `shared` → `private` and `shared` →
`inbox` are reductions; `team` → `private`, `private` → `team` and
`authored` → `curated` are elevated. Tests cover all 30 ordered pairs.

**A `db` area in the classifier.** `deltaArea` today sends an unknown snapshot
prefix to `externalOrigins` (`packages/shared/src/approval.ts:814-825`). `db`
gets its own area and its own delta kinds, so it is never misfiled.

**One table is one unit.** A requested change is grouped per table: the table's
pattern, group, fields, options and relations. If any delta in a table's group
is elevated, the whole group waits for approval, including its baseline parts;
otherwise the group applies at once. A new elevated table is filed with its
complete declaration. This stops a baseline delta landing on a state it was
not valid for (for example a `unique` option applied to a table that is still
`inbox` because the widening that made it legal is pending).

**Groups are their own units.** A group name's id is approved once, as its own
unit, however many tables use it. A table unit that uses a group still waiting
for approval waits with it. So a first `inbox` table with a new group waits
once, for the group; later `inbox` tables on that group are baseline. A
pattern change that is a reduction for every verb but names a new group (for
example `shared` → `inbox` with a group not yet approved) waits for the group
in the same way.

**Every effective state is validated.** Before any unit is applied (baseline,
approval or reduction), the portal validates the whole resulting
effective declaration against 5.2. A group that would leave an invalid
effective state is held with the reason, not applied. An approval decided
after intervening edits validates against the effective state at decision
time. Validation includes the visibility rule in 5.1, so the password-enable
route (`apps/portal/src/routes/apps.ts:580-655`) refuses while a `db`
capability exists.

**App creation.** The create route stores capabilities without classification
today (`apps/portal/src/routes/apps.ts:131-143`). For `db` only, creation
classifies the declaration against an empty effective state: baseline tables
become effective at once, and elevated tables are filed as an approval request
and stay **pending**. A pending table is unusable: it has no `app_db_tables`
row, the edge returns 404 `unknown_table`, and the portal shows it as awaiting
approval. Other capabilities keep their current birth behaviour.

**Where the effective state lives.** The portal writes the effective
declaration into `app_db_tables` (pattern, group, state) whenever the
effective manifest changes (approval, reduction, an unblocked change, a
backfill step), not on promotion or version rollback. Capabilities belong to
the app, not to a version: rollback moves only the live version pointer
(`apps/portal/src/deploy/pointer.ts`) and never changes tables. Field declarations travel in the effective
manifest the registry projection already carries. Every such change also bumps
the app's **db revision** (`app_db_state.revision`, one counter per app and
tier), in the same transaction.

**Both must allow, at the same revision.** The edge decides from its
projection (ADR-0017): table, pattern, group, fields. The database decides from
`app_db_tables` through RLS (5.6). The database knows patterns and groups but
not field rules, so a stale edge could otherwise keep returning a removed field
or writing under an old declaration. To close that:

- `withPartition` sets `app.db_revision` to the revision the edge's projection
  holds for the app.
- Every db transaction runs `SELECT app_db_assert_revision(<tier>)`, which compares
  it with `app_db_state.revision` and raises SQLSTATE `HXD01` on a mismatch.
  RLS also requires the match (5.6), so a statement that skipped the assertion
  still sees and writes nothing.
- **Isolation and order.** Writes run at `READ COMMITTED` (the edge's default:
  `withPartition` opens with a plain `BEGIN`). A write transaction's first
  statement takes the table's shared advisory lock (5.4); the assertion comes
  second. Under `READ COMMITTED` each statement takes a fresh snapshot, so an
  assertion that ran after waiting on a schema step sees that step's new
  revision and fails. Reads run at `REPEATABLE READ` (5.7), take no lock, and
  assert first: a read that overlaps a schema step returns what was valid at
  its snapshot. Under `READ COMMITTED` the `rowsMax` update (5.7) queues
  concurrent inserts, and a stale `If-Match` re-checks the version after any
  wait and gets its 412 rather than a serialization error.
- On `HXD01` the edge waits briefly for its projection to catch up (LISTEN/NOTIFY
  normally delivers in milliseconds; proposal: up to 2 s), retries once, and
  otherwise answers 503 `declaration_refreshing` with `Retry-After: 1`.

This is not a per-request registry read: the edge still decides everything from
its projection, and the database only refuses to act on an out-of-date
decision. A stale projection can make a request wait or fail; it can never make
it succeed under rules that are no longer in force. There is no ADR-0017
amendment.

### 5.4 Schema changes

The manifest belongs to the app, not to a version, so preview versions see the
same tables as live. Separate test data is the dev tier's job (`env=dev`).
Every change below applies to both tiers.

| Edit | Effect on existing rows |
|---|---|
| Add a table, optional field, relation | Immediate; existing rows lack the field. |
| Add a required field (with a `default`) | **Backfilled** (below). Reads, filters, sorts and cursors only ever see stored values. |
| Make an existing optional field required | Needs a `default` for rows missing it; backfilled the same way. Not allowed for `ref` or `unique` fields while any row lacks a value: blocked by data. |
| Tighten a field: lower `maxLength`, remove an `enum` value, add `sortable` (which caps text at 256 bytes) | **Blocked by data** while any live row's value breaks the new rule. |
| Add `unique`, or change a pattern so a unique field's scope widens (`private` → any table-wide pattern) | Reservations rebuilt; **blocked by data** while duplicates exist (below). |
| Narrow a unique field's scope (table-wide → `private`) | Reservations rebuilt per author; never conflicts. |
| Drop `unique` | Reservations deleted. |
| Remove a field | No longer validated, returned, filterable or sortable. The value stays in `data`; re-adding the field with the same type restores it (and re-runs backfill and uniqueness checks as for an addition). Re-adding the name with a **different** type is refused while any row still holds a value under that name. |
| Change a field's type | Refused. |
| Narrow a referenced table, or remove it | Never blocked. Refs to rows the caller cannot read return `null` (5.2). |
| Remove a table | The table's state becomes `removed`: invisible to the edge, rows kept **until the owner deletes them** in the portal. |
| Re-add a removed table's name | A **new, empty** table (new table id). Restoring the removed table is deferred; its data stays exportable. |

**Backfill.** When a required field is added, the portal first checks that
the default fits: a live row that the default would push past 64 KiB blocks the
change (blocked by data, below). Then it applies the field in steps:

1. A new revision records the field as optional **with its default**. From this
   revision on, the edge writes the default into every insert that omits the
   field, so no new row can lack it.
2. The portal writes the default into every live row still missing it (batches
   of 1,000, as `helix_portal`, through the normal `BEFORE UPDATE` trigger so
   `version` and `txid` advance and `changes()` delivers the new values).
3. Under the table's exclusive lock (below), it fills any row still missing the
   field and bumps the revision with the field marked required, in one
   transaction. A writer still holding the step-1 revision is refused by the
   revision check.

The portal records backfill and blocked-change progress durably, so a restart
resumes it, and it applies each step to both tiers before moving on. While
backfill runs, the portal shows the change as applying.

A backfill bumps the `version` of every row it fills. That is the cost of
adding a required field: every edit in flight against those rows gets a 412
and must re-read, and every syncing client receives the whole table again
through `changes()`. App docs say so, and suggest adding fields as optional
when the table is large and busy.

**Blocked by data.** A change that would leave a `unique` field with
duplicates, a required `ref`/`unique` field with missing values, a value that
breaks a tightened rule, or a row that a backfill default would push past
64 KiB is held as **blocked by data**:

- It still goes through approval as normal. Approval and data are independent
  conditions; the change applies when both hold.
- The old effective state stays in force meanwhile.
- The portal shows, per blocked change, what blocks it: the field, each
  conflicting value with its row count, and the conflicting rows themselves in
  the same read-only Tables browser (filtered to them), with an export. For a
  `private` table it shows the conflict per author without merging authors'
  rows into one list.
- Fixing the rows is the app's job (or its users', through the app). The portal
  shows the problem but offers no way to edit or delete the rows.
- The portal re-checks blocked changes on a loop (proposal: every 5 minutes, and
  on the owner's "check now"), and applies a change as soon as nothing blocks
  it.
- The owner can **withdraw** a blocked change; the requested manifest then
  reports the field as not unique (or not required) until the next deploy asks
  again.

**Applying a schema step atomically.** Every runtime write transaction, on every
table whatever its declaration, takes `pg_advisory_xact_lock_shared` on the
table id (hashed to a signed `bigint` key the way `apps/egress/src/renewal.ts:84-100`
does) as its first statement, and asserts the revision after it, at
`READ COMMITTED` (5.3). A uniqueness change or the final backfill
step takes the exclusive form, checks the data, rebuilds `app_row_uniques` for
the field (with the scope the new pattern implies) and bumps the revision in one
transaction. Writes to that table wait for the transaction only. A writer that
held the old revision then fails the revision check, so no write built from an
old declaration (no lock, old reservation scope, field still optional) can
commit after the change.

### 5.5 Storage (portal-owned migration)

```sql
CREATE TYPE app_db_pattern AS ENUM ('private','authored','shared','curated','team','inbox');

CREATE TABLE app_db_tables (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  app_id              uuid NOT NULL REFERENCES apps(id),
  env                 text NOT NULL CHECK (env IN ('prod','dev')),
  name                text NOT NULL,
  pattern             app_db_pattern NOT NULL,
  group_id            text,                         -- Entra group id when the pattern uses one
  state               text NOT NULL DEFAULT 'active' CHECK (state IN ('active','removed')),
  purge_gen           bigint NOT NULL DEFAULT 0,    -- bumped by every purge run that deletes a tombstone (5.9)
  purged_through_txid xid8 NOT NULL DEFAULT '0',    -- greatest txid ever purged; only grows (5.9)
  created_at          timestamptz NOT NULL DEFAULT now(),
  removed_at          timestamptz,
  CHECK ((pattern IN ('curated','team','inbox')) = (group_id IS NOT NULL))
);
CREATE UNIQUE INDEX app_db_tables_active_name ON app_db_tables (app_id, env, name) WHERE state = 'active';

CREATE TABLE app_db_state (                             -- one row per app and tier
  app_id    uuid NOT NULL REFERENCES apps(id),
  env       text NOT NULL CHECK (env IN ('prod','dev')),
  revision   bigint NOT NULL,                           -- the app's db revision (5.3)
  live_rows  bigint NOT NULL DEFAULT 0,                 -- live (non-tombstone) rows in active tables (5.7)
  rows_max   bigint NOT NULL,                           -- the effective rowsMax, written with the revision
  feed_epoch uuid NOT NULL DEFAULT gen_random_uuid(),   -- changes() cursors carry it; a restore regenerates it (5.9)
  PRIMARY KEY (app_id, env)
);

CREATE TABLE app_rows (
  table_id     uuid NOT NULL REFERENCES app_db_tables(id),
  app_id       uuid NOT NULL,
  env          text NOT NULL,
  id           uuid NOT NULL CHECK (id <> '00000000-0000-0000-0000-000000000000'),
  author_oid   text NOT NULL,                         -- set by trigger from app.user_oid
  data         jsonb NOT NULL,
  version      bigint NOT NULL DEFAULT 1,             -- bumped by trigger
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),    -- set by trigger
  deleted_at   timestamptz,                           -- tombstone; data cleared on delete
  txid         xid8 NOT NULL DEFAULT pg_current_xact_id(),  -- set by trigger; changes() order
  idem_key     text CHECK (octet_length(idem_key) <= 128),  -- per-author idempotency key
  idem_hash    bytea,                                 -- sha256 of the canonical request row, for replay checks
  PRIMARY KEY (table_id, id)
);
CREATE INDEX app_rows_data    ON app_rows USING gin (data jsonb_path_ops);
CREATE INDEX app_rows_changes ON app_rows (table_id, txid, id);
CREATE INDEX app_rows_recent  ON app_rows (table_id, created_at DESC, id DESC) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX app_rows_idem ON app_rows (table_id, author_oid, idem_key) WHERE idem_key IS NOT NULL;

CREATE TABLE app_row_uniques (
  table_id    uuid NOT NULL REFERENCES app_db_tables(id),
  app_id      uuid NOT NULL,
  env         text NOT NULL,
  field       text NOT NULL,
  scope_oid   text NOT NULL DEFAULT '',               -- author for `private`, '' otherwise
  value_hash  bytea NOT NULL,                         -- sha256 of the canonical value: no index-size limit, no stored plaintext
  row_id      uuid NOT NULL,
  PRIMARY KEY (table_id, field, scope_oid, value_hash),
  FOREIGN KEY (table_id, row_id) REFERENCES app_rows (table_id, id)
);
CREATE INDEX app_row_uniques_row ON app_row_uniques (table_id, row_id);

CREATE TABLE app_db_personas (                          -- dev tier only (5.1)
  app_id      uuid NOT NULL REFERENCES apps(id),
  name        text NOT NULL,
  group_names text[] NOT NULL,
  PRIMARY KEY (app_id, name)
);
```

`app_id` and `env` are denormalized onto rows and reservations so RLS can check
them without a join; a constraint trigger checks they match the table's.

**Triggers** (owned by the migration role; they run regardless of the caller's
column grants):

- `BEFORE INSERT ON app_rows`: `author_oid := current_setting('app.user_oid')`
  (raise if missing), `version := 1`, `txid := pg_current_xact_id()`,
  timestamps from `now()`. Anything the caller supplied for those is discarded.
- `BEFORE UPDATE ON app_rows`: `version := OLD.version + 1`,
  `updated_at := now()`, `txid := pg_current_xact_id()`; raise if a deleted row
  is being changed.

**Grants** (layer 1: they hold even if the edge process is compromised; RLS on
GUCs does not, ADR-0002):

```sql
GRANT SELECT ON app_db_tables TO helix_edge, helix_dev;
GRANT SELECT, INSERT (table_id, app_id, env, id, data, idem_key, idem_hash) ON app_rows TO helix_edge, helix_dev;
GRANT UPDATE (data, deleted_at) ON app_rows TO helix_edge, helix_dev;
GRANT SELECT, INSERT, DELETE ON app_row_uniques TO helix_edge, helix_dev;   -- SELECT is RLS-limited to own modifiable rows; no UPDATE
-- no DELETE on app_rows for either runtime role: delete is a tombstone UPDATE; purge is portal-side
GRANT SELECT ON app_db_state TO helix_edge, helix_dev;
GRANT SELECT, UPDATE (data, deleted_at), DELETE ON app_rows TO helix_portal; -- backfill (5.4), owner inbox tombstones (5.10), purge
GRANT SELECT, INSERT, DELETE ON app_row_uniques TO helix_portal;            -- reservation rebuilds (5.4)
GRANT SELECT, INSERT, UPDATE ON app_db_tables, app_db_state, app_db_personas TO helix_portal;
GRANT DELETE ON app_db_personas TO helix_portal;
GRANT SELECT ON app_db_personas TO helix_dev;
```

**Default privileges.** Both bootstrap grant scripts
(`.devcontainer/db-init/02-portal-bootstrap-grants.sql:34-39` and
`infra/azure/sql/02-portal-bootstrap-grants.sql:35-40`) give `helix_portal` full
DML on every table the owner creates, which would silently widen the grants
above. The migration revokes everything beyond them (`REVOKE INSERT, UPDATE ON
app_rows FROM helix_portal` and so on, then re-grants the column list), and
both bootstrap scripts add these tables to their carve-outs so a re-run does not
re-widen them. `bootstrap-regrant.integration.test.ts` and
`provisioning-parity.test.ts` gain the new tables.

**Definer functions.** The runtime roles change `app_db_state.live_rows` only
through `app_db_reserve_rows(n)` and `app_db_release_rows(n)` (5.7), and replay
inbox idempotency keys only through `app_db_inbox_replay(table_id, key, hash)`
(5.7). All three are `SECURITY DEFINER`, take the tier from the calling role
(never from a GUC), act only on the caller's own app and tier (and, for replay,
the author from the GUCs), pin `search_path` and have `EXECUTE` revoked from
`PUBLIC`, following
`apps/portal/prisma/migrations/20260721035543_rls_sessions_definer_lookup/migration.sql:64-87`.

That migration uses `ENABLE`, not `FORCE`, because a function running as the
table owner is otherwise denied. `app_rows` uses `FORCE`, so these functions are
not owned by the migration owner. They are owned by a dedicated `NOLOGIN` role,
`helix_db_definer`, which has `SELECT` on `app_rows (table_id, app_id, env,
author_oid, idem_key, idem_hash, deleted_at)`, `UPDATE (live_rows)` on
`app_db_state`, and one policy on each, `FOR SELECT` / `FOR UPDATE TO
helix_db_definer USING (true)`. The functions' own `WHERE` clauses are the
restriction. No login role is a member of `helix_db_definer`. The migration test
calls each function as `helix_edge` and `helix_dev` under a scratch
non-superuser owner.

**Metadata is partitioned too.** `app_db_tables`, `app_db_state` and
`app_db_personas` get RLS for the runtime roles, with the same shape as the
rows: a runtime role sees only its own tier's literal and the app in
`app.app_id`. Without this, the edge could list every app's table names, group
ids and row counts.

`id`, `author_oid`, `table_id`, `app_id`, `env`, `version`, timestamps and
`txid` cannot appear in a runtime role's `UPDATE` (column grants), and the
triggers own the platform-controlled values.

### 5.6 Row-level security

`ENABLE` and `FORCE ROW LEVEL SECURITY` on `app_rows` and `app_row_uniques`.
Policies are per role so each hardcodes its tier, matching the existing
partition. The helper functions take the tier as an argument, and each role's
policies pass their own literal, so one set of functions serves both tiers.
Shown for `helix_edge` (`'prod'`); `helix_dev`'s policies are the same with
`'dev'`, and the dev edge calls `app_db_assert_revision('dev')`. The tier
argument is never taken from a GUC.

```sql
-- Caller identity from GUCs set by withPartition; missing → NULL → deny.
CREATE FUNCTION app_db_uid() RETURNS text LANGUAGE sql STABLE AS
  $$ SELECT nullif(current_setting('app.user_oid', true), '') $$;
CREATE FUNCTION app_db_in_group(g text) RETURNS boolean LANGUAGE sql STABLE AS
  $$ SELECT g IS NOT NULL AND g = ANY (string_to_array(nullif(current_setting('app.groups', true), ''), ',')) $$;

CREATE FUNCTION app_db_can_read(p app_db_pattern, g text, author text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT app_db_uid() IS NOT NULL AND CASE p
    WHEN 'private' THEN author = app_db_uid()
    WHEN 'authored' THEN true WHEN 'shared' THEN true WHEN 'curated' THEN true
    WHEN 'team' THEN app_db_in_group(g) WHEN 'inbox' THEN app_db_in_group(g)
  END $$;
CREATE FUNCTION app_db_can_create(p app_db_pattern, g text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT app_db_uid() IS NOT NULL AND CASE p
    WHEN 'private' THEN true WHEN 'authored' THEN true WHEN 'shared' THEN true WHEN 'inbox' THEN true
    WHEN 'curated' THEN app_db_in_group(g) WHEN 'team' THEN app_db_in_group(g)
    ELSE false                                         -- NULL pattern: unknown, removed or stale table
  END $$;
CREATE FUNCTION app_db_can_modify(p app_db_pattern, g text, author text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT app_db_uid() IS NOT NULL AND CASE p
    WHEN 'private' THEN author = app_db_uid() WHEN 'authored' THEN author = app_db_uid()
    WHEN 'shared' THEN true
    WHEN 'curated' THEN app_db_in_group(g) WHEN 'team' THEN app_db_in_group(g)
    WHEN 'inbox' THEN false
  END $$;

-- The caller's revision must be current (5.3). `tier` is the calling role's literal.
CREATE FUNCTION app_db_revision_ok(tier text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM app_db_state s
                  WHERE s.app_id = current_setting('app.app_id', true)::uuid AND s.env = tier
                    AND s.revision = nullif(current_setting('app.db_revision', true), '')::bigint) $$;
CREATE FUNCTION app_db_assert_revision(tier text) RETURNS void LANGUAGE plpgsql STABLE AS $$
  BEGIN IF NOT app_db_revision_ok(tier) THEN RAISE EXCEPTION 'stale db revision' USING ERRCODE = 'HXD01'; END IF; END $$;

-- The table must be this app's, this tier's, active, and read at the current
-- revision. Otherwise there is no row: every can_* returns NULL or false, and
-- the policy denies. Every CASE above has an explicit branch per pattern, so a
-- NULL pattern never reaches an allowing branch.
CREATE FUNCTION app_db_table(tid uuid, tier text) RETURNS app_db_tables LANGUAGE sql STABLE AS $$
  SELECT t.* FROM app_db_tables t
   WHERE t.id = tid AND t.app_id = current_setting('app.app_id', true)::uuid
     AND t.env = tier AND t.state = 'active' AND app_db_revision_ok(tier) $$;

CREATE POLICY edge_read ON app_rows FOR SELECT TO helix_edge USING (
  env = 'prod' AND app_id = current_setting('app.app_id', true)::uuid
  AND app_db_can_read((app_db_table(table_id, 'prod')).pattern, (app_db_table(table_id, 'prod')).group_id, author_oid));

CREATE POLICY edge_insert ON app_rows FOR INSERT TO helix_edge WITH CHECK (
  env = 'prod' AND app_id = current_setting('app.app_id', true)::uuid
  AND author_oid = app_db_uid()                       -- the trigger set it; this proves it
  AND app_db_can_create((app_db_table(table_id, 'prod')).pattern, (app_db_table(table_id, 'prod')).group_id));

CREATE POLICY edge_update ON app_rows FOR UPDATE TO helix_edge
  USING (env = 'prod' AND app_id = current_setting('app.app_id', true)::uuid
         AND deleted_at IS NULL
         AND app_db_can_modify((app_db_table(table_id, 'prod')).pattern, (app_db_table(table_id, 'prod')).group_id, author_oid))
  WITH CHECK (env = 'prod' AND app_id = current_setting('app.app_id', true)::uuid
         AND app_db_can_modify((app_db_table(table_id, 'prod')).pattern, (app_db_table(table_id, 'prod')).group_id, author_oid));

-- Reservations: visible, insertable and deletable only for a live row the caller
-- may modify. Every pattern that allows unique fields has creators ⊆ modifiers
-- for their own new row, so this covers inserts too.
CREATE FUNCTION app_db_owns_reservation(tid uuid, rid uuid) RETURNS boolean  -- dev: a twin passing 'dev' LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM app_rows r WHERE r.table_id = tid AND r.id = rid AND r.deleted_at IS NULL
                 AND app_db_can_modify((app_db_table(r.table_id, 'prod')).pattern, (app_db_table(r.table_id, 'prod')).group_id, r.author_oid)) $$;

CREATE POLICY edge_uniq_sel ON app_row_uniques FOR SELECT TO helix_edge USING (
  env = 'prod' AND app_id = current_setting('app.app_id', true)::uuid AND app_db_owns_reservation(table_id, row_id));
CREATE POLICY edge_uniq_ins ON app_row_uniques FOR INSERT TO helix_edge WITH CHECK (
  env = 'prod' AND app_id = current_setting('app.app_id', true)::uuid AND app_db_owns_reservation(table_id, row_id));
CREATE POLICY edge_uniq_del ON app_row_uniques FOR DELETE TO helix_edge USING (
  env = 'prod' AND app_id = current_setting('app.app_id', true)::uuid AND app_db_owns_reservation(table_id, row_id));

-- The portal reads and maintains every row (owner views, export, purge, backfill,
-- reservation rebuilds). Same shape as app_collection_items_portal_all.
CREATE POLICY portal_all ON app_rows        FOR ALL TO helix_portal USING (true) WITH CHECK (true);
CREATE POLICY portal_all ON app_row_uniques FOR ALL TO helix_portal USING (true) WITH CHECK (true);
```

Notes:

- `app_db_owns_reservation` reads `app_rows` under the caller's own RLS, which
  is what we want: it can only see rows the caller may read. The tombstone
  delete releases reservations **before** setting `deleted_at` in the same
  transaction, because after it the row is no longer live and the policy would
  refuse the release.
- The reservation lookup the edge needs (delete the old hash on update) is a
  `DELETE ... WHERE table_id = $t AND row_id = $id AND field = $f`, which needs
  the SELECT grant and policy above. It can only ever match the caller's own
  modifiable rows, so it reveals nothing new.
- An insert into an `inbox` table must not use `RETURNING` (the creator fails
  the SELECT policy). The edge generates the row id itself and returns it.
- `app_db_table()` is called per row; the builder should confirm with
  `EXPLAIN` that it is evaluated once per statement for a fixed `table_id`
  (it is `STABLE` and the edge's queries always pin `table_id`), or rewrite the
  policies to join `app_db_tables` once.
- A non-superuser migration owner has no row policy and is subject to `FORCE`,
  so it cannot touch rows. In local development the owner is the `helix`
  superuser, which bypasses RLS, so this is not a guarantee there and the test
  in 6 uses a scratch non-superuser owner. Either way, data maintenance
  (backfill, rebuilds, purge) runs as `helix_portal` from portal code, never
  inside a migration.
- `app.groups` is set by `withPartition` to the comma-joined intersection of
  the session's re-checked groups with the group ids this app's manifest names
  (at most 16), after checking each is a GUID. Nothing unbounded or unvalidated
  reaches the GUC.

### 5.7 Edge request path

Same shared preamble as `/_api/data/*`: resolve the app from the host, run the
session gate (on app hosts an SSO session is required, 5.1; on the dev gateway
the identity is the dev token's developer or a persona), enforce same-Origin, resolve
`env` from the surface (`prod` on app hosts, `dev` on the dev-gateway, with
persona resolution there), resolve the table from the **effective**
declaration in the projection (404 `unknown_table` for missing, removed,
pending or never-approved). Then, inside `withPartition`, which this design
extends to also set `app.groups` (5.6) and `app.db_revision` (5.3), a write
transaction (`READ COMMITTED`) takes the table's shared advisory lock and then
asserts the revision; a read transaction (`REPEATABLE READ`) asserts the
revision first and takes no lock (5.3, 5.4).

| Route | Verb |
|---|---|
| `POST /_api/db/:table/query` | filter, sort, page, include |
| `GET /_api/db/:table/:id` | one row (optionally `?include=`) |
| `POST /_api/db/:table` | insert one row, or up to 100 in `{ rows: [...] }`, one transaction |
| `PATCH /_api/db/:table/:id` | partial update of declared fields; `If-Match` required |
| `DELETE /_api/db/:table/:id` | tombstone; `If-Match` required |
| `POST /_api/db/:table/changes` | changes since a cursor (5.9) |

Every route contract is a zod contract in `@azx-pbc/shared/contracts` (ADR-0054)
so the OpenAPI document covers it.

**The edge applies the pattern in its own SQL**, not only through RLS, and per
verb: it checks the pattern's rule for the operation in hand (5.1) and refuses
before querying when the caller fails it — for example an `inbox` create is
allowed to any signed-in user while an `inbox` read needs the group; a
`curated` read is open while its writes need the group. Every statement also
carries `table_id = $t`, the tier, `deleted_at IS NULL` (except `changes()`),
and the row predicate compiled from the declaration (`author_oid = $uid` for
`private` reads and for `private`/`authored` modifies). RLS is the second layer
and must agree; tests run every case with the edge predicate removed to prove
RLS alone denies.

**Responses** carry `{ id, version, createdAt, updatedAt, authorId, mine, ...fields }`.
`authorId` is the author's `oid` (the same value `/_api/me` exposes as `id`),
returned only for patterns whose readers can see other people's rows (`authored`,
`shared`, `curated`, `team`); `private` returns `mine: true` and no `authorId`.
Removed fields are stripped. Ref fields are resolved as in 5.2.

#### Query language

```ts
export const FilterSchema = z.discriminatedUnion("op", [
  z.object({ field: FieldName, op: z.enum(["eq", "neq"]), value: Scalar }),
  z.object({ field: FieldName, op: z.literal("in"), value: z.array(Scalar).min(1).max(100) }),
  z.object({ field: FieldName, op: z.enum(["gt", "gte", "lt", "lte"]), value: Scalar }),
]);
export const QuerySchema = z.object({
  where: z.array(FilterSchema).max(8).default([]),
  order: z.object({ field: FieldName, dir: z.enum(["asc", "desc"]) }).optional(),
  limit: z.int().min(1).max(200).default(50),
  after: z.string().max(4096).optional(),
  include: z.array(IncludeSchema).max(4).default([]),     // depth ≤ 2
});
```

After zod, the compiler checks each filter against the declared field type
(`json` fields are not filterable; range ops only on `number`, `timestamp`,
`text`; `ref` fields `eq`/`in` only; `in` values all of the field's type) and
returns 400 `invalid_query` before any SQL runs.

Compilation (field names are parameters, never SQL text):

- `eq` on a scalar → `data @> $n::jsonb` with `{"field": value}`, so the GIN
  `jsonb_path_ops` index serves it. The index spans every app's rows, so a
  common field and value (`{"status":"open"}`) matches rows in other apps
  before the table filter removes them. The load test covers this case; a
  composite or per-table partial index may be needed.
- `neq`, `in`, range → the field's typed expression:
  `(data ->> $f)` for text, `(data ->> $f)::double precision` for number,
  `(data ->> $f)::boolean`, `(data ->> $f)::timestamptz` for timestamp. The
  canonical storage form guarantees the casts succeed for validated rows; a row
  missing an optional field yields NULL and fails the comparison, as SQL does.
  Required fields are always stored (backfill, 5.4), so they never yield NULL.
- Ordering uses the same typed expression, `COLLATE "C"` for text, then `id`.

#### Includes

- **Forward** (`ref` field → target row) and **reverse** (declared relation →
  rows referencing this one). Each include is one extra query in the same
  transaction: `WHERE table_id = $target AND <target pattern predicate> AND
  deleted_at IS NULL AND id = ANY($ids)` (forward) or
  `AND data @> {"<field>": <id>}` batched per parent set (reverse).
- The target table's pattern predicate and RLS apply **before** counting, so a
  row the caller cannot read contributes neither data nor an id nor a
  `truncated` flag. A forward ref whose target is missing, deleted or unreadable
  returns `null`.
- Bounds: depth 2; reverse includes at most 100 rows per parent (with
  `truncated: true` when more exist and are readable); at most 1,000 included
  rows per request in total — past that the request fails 400
  `include_budget_exceeded` rather than silently truncating.
- Consistency: all of a read request's queries run in one `REPEATABLE READ`
  transaction, so a parent and its children describe one snapshot. Writes run
  at `READ COMMITTED` (5.3).

#### Writes

- **Validation**: the body is validated against the effective field
  declarations (types, enum, `maxLength`, `required`), unknown fields rejected.
  Serialized `data` ≤ 64 KiB, like `app_data`.
- **References**: each `ref` value must name a live row in the target table
  that the caller can read. Missing, deleted and unreadable all return the same
  400 `invalid_reference` with the field name only.
- **Defaults**: an insert that omits a field with a `default` gets the default
  written (5.4 step 1).
- **Uniques**: in a savepoint, `INSERT INTO app_row_uniques` with the sha256 of the canonical
  value; a `23505` becomes 409 `unique_conflict` with the field name. On update
  of a unique field, in the same transaction as the `If-Match` update and only
  after it matched: delete the row's old reservation for that field, insert the
  new one; any failure rolls back the whole update. On delete: release, then
  tombstone (5.6 note).
- **Idempotency**: inserts accept an `Idempotency-Key` header (per row in a
  batch, `idempotencyKey` in each item), at most 128 UTF-8 bytes (400 otherwise),
  matching the jobs API (`packages/shared/src/jobs.ts:641-657`). The row stores
  the key and `idem_hash`, the sha256 of the canonical request row. A repeat
  from the same author on the same table with the same body returns the
  original row's current state (200), which may be a tombstone; a repeat with a
  different body returns 409 `idempotency_conflict`, as jobs does
  (`packages/shared/src/contracts/app/jobs.ts:96-111`). Two items in one batch
  with the same key are 400. For `inbox`, where the creator cannot read the row,
  the edge calls `app_db_inbox_replay`, which looks only at the caller's own key
  and answers matched, conflict or none; a match returns 200 `{ replayed: true }`
  with no id or data. Keys are scoped to the author, so one user's key cannot
  probe another's. Once a tombstone is purged its key is free again, and a
  replay creates a new row; the client docs say so.
- **Concurrency**: `PATCH` and `DELETE` require `If-Match: "<version>"`;
  mismatch returns 412 with the current version (the caller can read the row,
  since modifiers ⊆ readers). Insert is always a new row id, so ADR-0041's
  ABA concern (delete-and-recreate of a key restarting its version) does not
  apply: a row id is never reused.
- **Delete**: releases reservations, then sets `deleted_at` and replaces `data`
  with `{}`. References to it now resolve to `null` (no cascade, no refusal:
  a refusal would reveal hidden referencing rows, a cascade would delete rows
  the caller cannot see).
- **Budgets**: a request that writes N rows counts as N writes against
  `data.writesPerDay`. `admitWrite` (`apps/edge/src/gateway/data-handler.ts:361`)
  gains a count: it admits when `used + N ≤ budget` and meters N writes (N ledger
  rows, because `usage.ts` counts rows), so a 100-row batch cannot overshoot the
  budget by 99. Like every write budget (ADR-0021), concurrent requests can
  finish slightly past it.
- **`rowsMax` is a hard cap.** An insert of N rows calls
  `app_db_reserve_rows(N)`, which runs `UPDATE app_db_state SET live_rows =
  live_rows + N WHERE <caller's app and tier> AND live_rows + N <= rows_max`;
  no row updated means 429 `rows_max_exceeded`. `rows_max` is the effective
  `rowsMax`, written by the portal with each revision. The counter goes down
  exactly when a live row stops being live: an edge delete calls
  `app_db_release_rows(1)` (no cap check, never below zero); an owner `inbox`
  delete subtracts in the portal; removing a table subtracts its live rows.
  Purging a tombstone never subtracts, because a tombstone was not counted. A
  lowered `rowsMax` refuses inserts until enough rows are deleted, and never
  refuses a delete.
  The row lock serializes one app's inserts on one tier for the rest of their
  transaction, which is acceptable at this scale; the counter can be sharded
  later if an app needs more.

### 5.8 Pagination

- Keyset only. Responses are `{ rows, next }`; `next` is an opaque cursor or
  `null`. Up to 200 rows per page; the edge fetches `limit + 1` to know if more
  exist.
- The order is the requested field (`id`, `createdAt`, `updatedAt`, or a field
  declared `sortable`, which implies `required` and so is always stored) then
  `id`, both in the requested direction. `authorId` is not sortable: an `inbox`
  reader could otherwise read authors out of the cursor. Default order:
  `createdAt desc, id desc`.
- The cursor is `base64url(JSON) "." base64url(HMAC-SHA256)`: `{ v: <sort value
  as Postgres text>, id, q: <hash of app, tier, table id, the table's
  declaration, caller oid, where, order> }`, signed with a key derived from the edge's auth secret
  (HKDF, label `helix-db-cursor`). A cursor that fails the signature, the size
  limit (`after` ≤ 4096 characters; the worst case, a 256-byte value of escaped
  control characters, is about 2.3 KiB) or the `q` match is 400
  `cursor_mismatch`.
  The sort value is produced by Postgres (`::text` of the typed expression),
  never by a JavaScript `Date`, so microsecond timestamps round-trip exactly.
- Comparison uses the same typed expression and collation as the `ORDER BY`:
  `(expr, id) < ($v::type, $id)` for descending, `>` for ascending.
- A cursor issued before the table's declaration changed is also 400
  `cursor_mismatch`; the client restarts the listing. Changes to other tables
  do not invalidate it.
- Known limitation: if a row's sort field is edited between pages it can move
  across the boundary (appear twice or be skipped). This is inherent in keyset
  paging over mutable fields; apps needing exact traversal sort by `createdAt`
  or `id`, or use `changes()`.
- No total counts. A separate `count()` can be added later.

### 5.9 `changes()`

The feed returns every row in a table, the caller can read, that was inserted,
updated or deleted since a cursor, including tombstones as `{ id, deleted: true,
version }`. It is ordered by commit-safe transaction ids, not timestamps.

- Each write stamps `txid = pg_current_xact_id()` (trigger), so all rows of one
  transaction share a txid.
- A feed is a sequence of **passes**. A pass covers rows with
  `lo ≤ (txid, id)` and `txid < hi`, where `hi = pg_snapshot_xmin(pg_current_snapshot())`
  taken when the pass starts. Every transaction below `hi` has committed or
  aborted, so no later commit can land inside a finished pass. A long-running
  transaction holds `hi` back and delays the feed; it never makes it skip.
- Within a pass the edge pages by `(txid, id) > ($t, $i) AND txid < $hi ORDER BY
  txid, id LIMIT n + 1`. The cursor carries `t` and `i` (the last row returned)
  and `hi`. A pass starts with `t = previous hi` and `i` = the nil UUID, which
  is below every row id (5.5's CHECK), so the first page of a pass includes
  every row at `txid = hi`. A batch whose rows share one txid can therefore span
  pages without repeats or gaps.
- When a page comes back short, the pass is complete; the returned cursor
  starts the next pass at the old `hi`, and the next call takes a fresh `hi`.
- A row updated during a pass gets a txid at or above `hi`, so it is delivered
  (again, with its newer version) in a later pass. Nothing is lost, and the
  client keeps the highest version it has seen per id.
- **First sync**: `changes({ since: null })` is a pass from the beginning that
  returns live rows only (a fresh client has nothing to delete) and ends with a
  normal cursor; there is no separate handoff between "list everything" and
  "follow changes". The cursor marks the pass as a first sync (`f`), and the
  purge check below skips it: a first sync delivers no tombstones, so a purge
  cannot make it miss anything. The cursor that ends the pass takes `g` from
  the table at that moment.
- **Tombstone purge**: tombstones older than the retention period (proposal:
  30 days) are deleted by a portal loop. A run that deletes any tombstone of a
  table, in the same transaction, increments the table's `purge_gen` and sets
  `purged_through_txid = greatest(purged_through_txid, <highest txid it
  purged>)`. Every cursor carries `g`, the `purge_gen` it saw when its pass
  started. A call returns 410 `resync_required` when the table's `purge_gen` is
  above `g` **and** the cursor's position `t` is at or below
  `purged_through_txid`: a purge has happened since the client looked, and it
  may have removed a tombstone the client had not reached. Because every purge
  bumps the generation, a tombstone purged out of txid order (an old
  transaction that committed late) still triggers the resync. A purge entirely
  behind the client's position causes none.
- **Restores.** Transaction ids go backwards when the database is restored from
  a backup or moved to a new cluster, so new writes could land below positions
  clients already hold and never be delivered. Two checks close this. A cursor
  whose `t` or `hi` is above `pg_current_xact_id()` gets 410. And every cursor
  carries `e`, the app tier's `feed_epoch`; the restore runbook regenerates
  every `feed_epoch`, so every cursor gets 410 after a restore, as ADR-0053's
  runbook bumps its generations.
- **The cursor is signed and bound** like the query cursor (5.8): `{ t, i, hi,
  g, e, f, ah }` plus a binding to app, tier, table id and caller oid, then an
  HMAC. `t` and `hi` parse as `xid8`, `i` as a UUID; anything else, a bad
  signature, or a cursor from another table, tier or user is 400
  `cursor_mismatch`.
- **Access changes**: `ah` is a hash of the table's pattern, its group id and
  the caller's membership of that group, and the same for every table it
  references. A narrowing, group change or removal of a referenced table
  therefore also sends the source table's readers a 410, and the resync
  resolves their refs again. `changes()` compares it **before**
  applying the pattern's read rule: if it changed, the call
  returns 410 `resync_required`, even when the caller can no longer read the
  table at all. The client's rule for 410 is to discard its local copy of the
  table and restart with `since: null`, which a removed user then answers with
  the normal 403. So a user newly admitted to a group gets old rows, and a user
  removed from one clears what they had.
- **Feed lag**: `hi` is the database-wide snapshot `xmin`, so one long-open
  transaction anywhere delays every app's feed (it never loses rows). The edge
  reports the age of `hi` as a metric (5.13) so operators can see it.
- Tombstones keep `author_oid`, so a `private` tombstone is only delivered to
  its author, through the same pattern predicate and RLS as live rows.
- Ref fields in changed rows are resolved as in 5.2, at delivery. Deleting a
  target row does not re-deliver the rows that reference it. A client resolves
  a ref against its own synced copy of the target table, and treats a ref to a
  row it does not hold, or holds as a tombstone, as `null`. The client library
  does this for includes it builds locally.

### 5.10 Portal (owner side)

- A **Tables** view per app, next to the existing Data tab: per table, a
  read-only paged browser (the same derived-column and CSV-neutralisation rules
  as the collection drain), export to CSV/JSON (streamed; the existing export's
  memory problem in TODO.md must not be copied), row counts per tier, and the
  table's pending, applying (backfill) or blocked changes with their conflicts
  (5.4).
- **Owners see every row, including `private` ones.** The Tables view and export
  show all of an app's rows to its owner, as the owner can already read
  `inbox` rows the app's users cannot. `private` means private from other
  users of the app, not from the app's owner. The app-author docs and the
  approval sentence say so. (Open: whether owners should see only counts for
  `private` tables; ADR-0057 open question.)
- **Removed tables**: listed with their row counts and removal date; actions
  **Export** and **Delete data** (typed-name confirmation; `DELETE` as
  `helix_portal`). No restore in v1.
- **Inbox tables**: owners read and export rows, and may delete rows they have
  dealt with. Unlike the collection drain, which deletes physically, an owner
  delete here is a tombstone: the portal sets `deleted_at` and clears `data` as
  `helix_portal`, the trigger bumps `version` and `txid`, and `live_rows` drops.
  Group members' synced copies receive the deletion through `changes()`, and the
  purge loop removes the tombstone later like any other.
- **Dev personas** (5.1): a small editor on the app's dev settings.
- Every owner route is `ownsApp`-gated (ADR-0007's amendment: any route
  returning data the app itself cannot read carries `ownsApp`; `inbox` rows are
  that case).
- **Audit**: every owner action that reads in bulk or destroys data writes an
  `audit_events` row: export, Delete data on a removed table, inbox row deletes,
  withdrawing a blocked change, and persona edits. Metadata carries the table
  name and row counts, never row values.
- The tombstone purge loop and the blocked-change re-check loop run in the
  portal (it holds the grants), each with its own telemetry.

### 5.11 Client

- `helix types` generates `helix.gen.ts` from the effective manifest: a
  `Schema` type with each table's fields, refs and relations.
- A small dependency-free client (`createDb<Schema>()`) wraps the routes:
  `from(table).where().order().include().list()`, `.get(id)`, `.insert()`,
  `.insertMany()`, `.update(id, patch, { ifVersion })`, `.delete(id, { ifVersion })`,
  `.changes({ since })`, `page.more()`. Same-origin `fetch`; no CSP change. On
  the dev tier it can set `X-Helix-Dev-Persona`.
- Packaging (in the helix app kit, or a new `packages/db-client` published like
  the CLI) is left to the builder.

### 5.12 Limits

| Limit | Value (proposal) |
|---|---|
| Tables per app | 32 |
| Fields per table / relations per table | 64 / 8 |
| Groups per app | 16 |
| Row size | 64 KiB serialized `data` |
| Rows per app per tier (`rowsMax`) | operator default 200,000 |
| Filters / `in` values / include branches / include depth | 8 / 100 / 4 / 2 |
| Page size | 200 |
| Included rows per request | 1,000 total, 100 per parent |
| Batch insert | 100 rows (counts as 100 writes) |
| Writes | existing `writesPerDay` |

Read budgets stay out of scope, as for the list verb today (TODO.md tracks
that gap).

### 5.13 Telemetry

Per AGENTS.md "Telemetry ships with the change":

- Constants in `packages/shared/src/telemetry.ts`: `ROUTE_DB_*`,
  `SPAN_DB_QUERY`, `SPAN_DB_WRITE`, `SPAN_DB_CHANGES`, `ATTR_DB_TABLE`,
  `ATTR_DB_OUTCOME`, `INSTR_DB_REQUESTS`, `INSTR_DB_ROWS_RETURNED`,
  `INSTR_DB_INCLUDE_BUDGET_EXCEEDED`, `INSTR_DB_STALE_REVISION` (count of
  `HXD01` refusals), `INSTR_DB_FEED_HORIZON_AGE` (age of `hi` per changes call,
  no app dimension needed since it is database-wide); portal loops
  `SPAN_DB_PURGE`, `SPAN_DB_BACKFILL`, `SPAN_DB_BLOCKED_RECHECK`.
- Edge spans via `spanRoute`; dimensions `appId`, table name (bounded by the
  32-table cap), verb, outcome (`ok`, `denied`, `invalid`, `conflict`,
  `precondition_failed`, `resync_required`, `stale_revision`, `rows_max`).
  Never `userOid`, persona names, row ids, filter values, field values or the cursor.
- **Database errors**: Postgres error messages and `DETAIL` lines can contain
  values (a unique violation's key, a cast failure's input). DB spans record
  the SQLSTATE code only, never the error message or a recorded exception, and
  the log line for a DB error carries the code and constraint name, not the
  message.
- Extend `spanRedaction.test.ts` and `traceBoundary.test.ts`; update the tables
  in `docs/features/observability.md`.

## 6. Tests that hold the design

- **Role split** (`role-split.integration.test.ts`): `helix_edge` sees only
  prod rows, `helix_dev` only dev, even with a forged `app.env`; neither can
  `UPDATE` `id`, `author_oid`, `table_id`, `app_id`, `env`, `version`, `txid`;
  neither can `DELETE` from `app_rows`, `UPDATE` `app_row_uniques`, or write
  `app_db_tables` or `app_db_state`; neither can `SELECT` another user's or
  another app's reservations; cross-app access matches zero rows; an insert into
  a removed table, as raw SQL with matching GUCs, is refused and inserts nothing.
- **Portal role**: as `helix_portal`, select, export, backfill, rebuild
  reservations, tombstone an inbox row, delete removed-table data and purge
  tombstones, asserting the row counts affected. `has_table_privilege` shows
  exactly the 5.5 grants after the migration **and after a bootstrap re-run**.
  A scratch non-superuser table owner is refused row access under `FORCE`.
- **Pattern matrix**: for each of the six patterns × {read, create, modify,
  delete, include-as-target, ref-resolution, changes} × {author, other
  signed-in user, group member, non-member, no session}, the expected
  allow/deny, run **twice**: through the edge, and as raw SQL under the role
  with the edge's predicate removed (RLS alone).
- **Pattern transitions**: all 30 ordered pattern pairs are classified by the
  per-verb rule, and each reduction, applied, admits no new reader, creator or
  modifier (route and raw RLS, as author, other user, group member, non-member).
- **Revision**: an edge whose projection is older than a narrowing, a removal,
  a field removal (it attempts to read, filter and write the removed field) or
  a field becoming required attempts the old access; the database raises
  `HXD01`, nothing is read or written, and after the projection catches up the
  retry follows the new rules. A statement that skips the assertion sees no
  rows. **The waiting writer**: a write that starts while a schema step holds
  the exclusive lock (first `unique` on a field, required field's last step)
  wakes after the step commits and gets `HXD01`, never a commit under the old
  declaration; run at `READ COMMITTED` and, to show why the level matters, at
  `REPEATABLE READ`, where the same schedule commits a duplicate.
- **Dev tier**: every pattern-matrix case also runs as `helix_dev` on dev rows
  through `app_db_assert_revision('dev')`, and a dev revision never satisfies a
  prod check or the reverse.
- **Definer functions**: under a scratch non-superuser owner, `inbox` replay
  finds the caller's own key and no one else's; reserve and release change only
  the caller's own app and tier; `helix_db_definer` cannot log in.
- **Oracles**: `invalid_reference` identical for missing/deleted/unreadable;
  no `unique_conflict` reachable on a pattern where a creator cannot read every
  row; `truncated` and counts unaffected by unreadable children; private
  tombstones never reach non-authors; a ref to a row in a table later narrowed
  or removed reads `null`, and filtering by that id matches nothing, for a
  second user; an `inbox` idempotent replay reveals no id; ordering by
  `authorId` is refused.
- **Approval**: an elevated table at app creation is pending and returns
  `unknown_table`; a pending widening never makes an existing row readable; a
  mixed submission (widen `inbox` to `shared` plus add `unique`) applies
  nothing until approved, then applies as one unit; a reduction applies without
  promotion; approval after intervening edits validates against the current
  effective state; reusing a removed table's name starts empty; narrowing a
  referenced table applies at once even though the existing ref would not pass
  the declaration rule today, and the ref then reads `null`; enabling a
  password on an app with tables is refused.
- **Schema changes**: adding a required field backfills every live row and
  bumps `version`/`txid`; filters, ordering and cursors agree with responses
  before and after; adding `unique` over duplicates is blocked, shows the
  conflicts, and applies by itself once the app removes them; widening a
  `private` table with a per-author unique field over cross-author duplicates
  is blocked the same way; narrowing to `private` rebuilds reservations per
  author and a later duplicate per author is refused; drop and re-add of
  `unique` leaves no stale reservation. Two-session schedules: a writer holding
  the old declaration during a first `unique` apply, and after each scope
  change (table-wide → `private`, `private` → table-wide), cannot commit a
  duplicate; a portal session paused between the last backfill batch and the
  required step, while an edge session inserts without the field, ends with
  every live row holding the field.
- **Concurrency**: two-transaction test for `changes()`: A writes and stays
  open, B writes and commits; while A is open neither A nor B is returned; after
  A commits both appear exactly once in `(txid, id)` order; an unrelated app's
  open writer delays the feed and delivery follows when it ends. A 100-row
  batch paged 30 at a time returns each row once. A purge between two pages
  that removes a tombstone the client had not reached returns 410; one that
  removes only passed tombstones does not; a lower-txid tombstone purged after
  a higher one (the late-commit case) still returns 410. An owner inbox delete
  reaches a synced client as a tombstone exactly once. A user removed from a
  group between two `changes()` calls gets 410, then 403 on `since: null`.
  Concurrent inserts of one unique value (exactly one wins); unique rename then
  delete, inspecting both tables after each step; idempotent replays with the
  same body, a different body (409, ordinary and `inbox`), duplicate keys in one
  batch, an oversized key, and after a purge.
- **Pagination**: ascending and descending, number vs text ordering, timestamp
  microsecond round-trip, a 256-byte sortable value of control characters within
  the cursor cap; query and `changes()` cursors reused across tables, tiers and
  users, and with each field edited (especially `g` and `hi`), are 400.
- **Identity**: a `db` capability on a password or public app is refused at
  validation; on the dev tier a persona sees exactly its groups' rows, an
  unknown persona is 400, and the header is ignored on app hosts.
- **Budgets**: a 100-row batch with 50 writes left is refused whole; two
  concurrent batches near `rowsMax` cannot together exceed it; insert, delete,
  purge, insert leaves `live_rows` equal to the real live count; a lowered
  `rowsMax` refuses inserts but not deletes.
- **Schema data checks**: re-adding a removed field with another type is
  refused while values remain; a backfill whose default would push a row past
  64 KiB is blocked and lists the row; lowering `maxLength`, removing an `enum`
  value or adding `sortable` over violating values is blocked; no emitted
  cursor exceeds the `after` limit.
- **Sync edge cases**: a purge during a first sync does not 410 it; narrowing a
  referenced table sends the source table's readers a 410; a cursor with `t`
  above the current transaction id, or from an older `feed_epoch`, gets 410.
- **Approval units**: a first `inbox` table with a new group waits for the
  group, a second on the same group applies at once; `shared` → `inbox` with a
  new group waits; a `group` → `internal` visibility change on an app with
  tables waits.
- **Metadata**: `helix_edge` cannot read another app's or the dev tier's
  `app_db_tables`, `app_db_state` or `app_db_personas` rows.
- `OTEL_SDK_DISABLED=1` still serves every route; a forced unique violation and
  cast failure leave no value in any span attribute or log line.

## 7. Documentation

- A new ADR: app tables with named access patterns on JSONB storage (decisions
  4.1, 4.2, 4.3, 5.1, 5.3, 5.4, 5.9). Update ADR-0015's status with a pointer.
- `docs/features/app-tables.md` (as built), `docs/design/app-data-storage.md`
  §9 pointer, `docs/design/dev-mode.md` (personas), `docs/features/observability.md`,
  the app-author docs in `apps/docs/src/apps/` (a new page; no existing page
  renamed, ADR-0052), and `packages/deploy-skill` pointers.

## 8. Left to the builder

- Exact classifier risk levels and delta kinds per change (5.3), mirroring
  `approval.ts`. Approval deltas carry scalar `from`/`to` today
  (`packages/shared/src/approval.ts:70-74`); filing a whole table as one unit
  needs an object-valued payload with a strict schema, applied exactly as
  approved.
- Tombstone retention, the re-check interval, `rowsMax` default and the other
  numbers in 5.12.
- Whether the policies call `app_db_table()` or join once (5.6 note), confirmed
  with `EXPLAIN` on a seeded table.
- How the projection carries the effective db declaration and personas, within
  ADR-0025's freshness rules.
- The shape of the durable backfill and blocked-change records, and how a step
  is coordinated across both tiers.
- Canonical JSON for `idem_hash` and unique-value hashing.
- Client packaging (5.11) and the portal Tables view's layout.
