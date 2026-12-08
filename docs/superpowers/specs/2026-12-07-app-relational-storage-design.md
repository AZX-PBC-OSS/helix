# App tables: relational storage for hosted apps — design

**Status:** Design for review, 2026-12-07 (second revision). Not approved,
nothing built.
**History:** replaces the sketch committed earlier on this branch. The sketch
was reviewed by Astra (Archon run `54a28d92`, verdict `not_ready`); the first
full design was reviewed by Kimi (Archon run `da4a9bed`, diff review only, the
run hit its spend cap before red-team). Appendix A maps both reviews' findings
to the sections that answer them.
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
records with empty ones because `shared` has no delete; synced by listing nine
prefixes to the end and diffing versions; and kept its own write-policy table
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
- Restoring a removed table (5.4). Its data is kept until the owner deletes it.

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
  group id, checked against the session's re-checked `groups` snapshot.
- **Deferred until an app asks**: a group-scoped `authored` (team reads, each
  member modifies own).

**Who can use tables (v1).** Only apps with sign-in visibility (Entra SSO). The
manifest validator refuses a `db` capability on an app with `password` or
`public` visibility, and a visibility change away from SSO is refused while the
app has a `db` capability. Reason: patterns are built on a stable author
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
  only `env='dev'` rows. They never apply on app hosts. They live in the
  registry projection with the app's dev settings.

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
    writesPerDay: 50000      # existing data budget, counts table writes too
```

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
cursors stay small), `maxLength`.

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
manifest. It is not re-checked against later narrowings of T, because reads
never trust it (next paragraph).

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
| Add a `private` or `inbox` table | baseline (like `user` scope and collections) |
| Add an `authored`, `shared`, `curated` or `team` table | elevated (unbounded creation and/or shared readership, like write prefixes) |
| Move a table to a wider pattern (exposure order `private` < `team` < `curated` < `authored` < `shared`; `inbox` treated like collections) | elevated |
| Move to a narrower pattern, remove a table, remove a field, drop an option | reduction: applies immediately, no deploy |
| Add or change a group id behind a name | elevated |
| Raise `rowsMax` / `writesPerDay` | as existing budgets |
| Add a field, relation or option | baseline, if it passes the declaration rules |
| Change a field's type | refused at validation (add a new field instead) |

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

**Every effective state is validated.** Before any group is applied (baseline,
approval, reduction or rollback), the portal validates the whole resulting
effective declaration against 5.2. A group that would leave an invalid
effective state is held with the reason, not applied. An approval decided
after intervening edits validates against the effective state at decision
time.

**App creation.** The create route stores capabilities without classification
today (`apps/portal/src/routes/apps.ts:131-143`). For `db` only, creation
classifies the declaration against an empty effective state: baseline tables
become effective at once, and elevated tables are filed as an approval request
and stay **pending**. A pending table is unusable: it has no `app_db_tables`
row, the edge returns 404 `unknown_table`, and the portal shows it as awaiting
approval. Other capabilities keep their current birth behaviour.

**Where the effective state lives.** The portal writes the effective
declaration into `app_db_tables` (pattern, group, state, revision) whenever the
effective manifest changes (approval, reduction, rollback, an unblocked change),
not on promotion. Field declarations travel in the effective manifest the
registry projection already carries.

**Both must allow.** The edge decides from its projection (ADR-0017): table,
pattern, group, fields. The database decides from `app_db_tables` through RLS
(5.6). A request succeeds only when both allow it. A stale projection can
therefore make the edge deny something the database would allow, or attempt
something the database refuses; it can never make the database allow what the
current effective state denies. The edge maps an RLS refusal to the same denial
it would have produced itself. There is no ADR-0017 amendment and no
per-request registry read.

### 5.4 Schema changes

The manifest belongs to the app, not to a version, so preview versions see the
same tables as live. Separate test data is the dev tier's job (`env=dev`).
Every change below applies to both tiers.

| Edit | Effect on existing rows |
|---|---|
| Add a table, optional field, relation | Immediate; existing rows lack the field. |
| Add a required field (with a `default`) | **Backfilled** (below). Reads, filters, sorts and cursors only ever see stored values. |
| Make an existing optional field required | Needs a `default` for rows missing it; backfilled the same way. Not allowed for `ref` or `unique` fields while any row lacks a value: blocked by data. |
| Add `unique`, or change a pattern so a unique field's scope widens (`private` → any table-wide pattern) | Reservations rebuilt; **blocked by data** while duplicates exist (below). |
| Narrow a unique field's scope (table-wide → `private`) | Reservations rebuilt per author; never conflicts. |
| Drop `unique` | Reservations deleted. |
| Remove a field | No longer validated, returned, filterable or sortable. The value stays in `data`; re-adding the field with the same type restores it (and re-runs backfill and uniqueness checks as for an addition). |
| Change a field's type | Refused. |
| Narrow a referenced table, or remove it | Never blocked. Refs to rows the caller cannot read return `null` (5.2). |
| Remove a table | The table's state becomes `removed`: invisible to the edge, rows kept **until the owner deletes them** in the portal. |
| Re-add a removed table's name | A **new, empty** table (new table id). Restoring the removed table is deferred; its data stays exportable. |

**Backfill.** When a required field is added, the portal applies it in two
steps: it records the field as optional in the effective state, writes the
default into every live row missing it (batches of 1,000, as `helix_portal`,
through the normal `BEFORE UPDATE` trigger so `version` and `txid` advance and
`changes()` delivers the new values), then marks the field required in a new
revision. While backfill runs, the portal shows the change as applying.

**Blocked by data.** A change that would leave a `unique` field with duplicates
(or a required `ref`/`unique` field with missing values) is held as **blocked
by data**:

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

**Applying a uniqueness change atomically.** The check and the reservation
build must see a stable table: every runtime write to a table that has a unique
field takes `pg_advisory_xact_lock_shared` on the table id, and the portal's
apply takes the exclusive form, checks for duplicates, rebuilds
`app_row_uniques` for the field and writes the new effective revision in one
transaction. Writes to the table wait for that transaction only.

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
  revision            bigint NOT NULL,              -- effective-declaration revision
  purged_through_txid xid8 NOT NULL DEFAULT '0',    -- highest txid of any purged tombstone (5.9)
  live_rows           bigint NOT NULL DEFAULT 0,    -- for rowsMax
  created_at          timestamptz NOT NULL DEFAULT now(),
  removed_at          timestamptz,
  CHECK ((pattern IN ('curated','team','inbox')) = (group_id IS NOT NULL))
);
CREATE UNIQUE INDEX app_db_tables_active_name ON app_db_tables (app_id, env, name) WHERE state = 'active';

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
  idem_key     text,                                  -- per-author idempotency key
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

**Grants** (layer 1, survives an edge compromise):

```sql
GRANT SELECT ON app_db_tables TO helix_edge, helix_dev;
GRANT SELECT, INSERT (table_id, app_id, env, id, data, idem_key) ON app_rows TO helix_edge, helix_dev;
GRANT UPDATE (data, deleted_at) ON app_rows TO helix_edge, helix_dev;
GRANT SELECT, INSERT, DELETE ON app_row_uniques TO helix_edge, helix_dev;   -- SELECT is RLS-limited to own modifiable rows; no UPDATE
-- no DELETE on app_rows for either runtime role: delete is a tombstone UPDATE; purge is portal-side
GRANT SELECT, UPDATE (data), DELETE ON app_rows TO helix_portal;            -- UPDATE only for backfill (5.4)
GRANT SELECT, INSERT, DELETE ON app_row_uniques TO helix_portal;            -- reservation rebuilds (5.4)
GRANT SELECT, INSERT, UPDATE ON app_db_tables, app_db_personas TO helix_portal;
GRANT DELETE ON app_db_personas TO helix_portal;
GRANT SELECT ON app_db_personas TO helix_dev;
```

The runtime roles update `app_db_tables.live_rows` through a narrow
`SECURITY DEFINER` function that only adjusts the counter of a table the
caller's partition owns; they get no `UPDATE` on `app_db_tables` itself.

`id`, `author_oid`, `table_id`, `app_id`, `env`, `version`, timestamps and
`txid` cannot appear in a runtime role's `UPDATE` (column grants), and the
triggers own the platform-controlled values.

### 5.6 Row-level security

`ENABLE` and `FORCE ROW LEVEL SECURITY` on `app_rows` and `app_row_uniques`.
Policies are per role so each hardcodes its tier, matching the existing
partition. Shown for `helix_edge` (`'prod'`); `helix_dev` is identical with
`'dev'`.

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
    WHEN 'curated' THEN app_db_in_group(g) WHEN 'team' THEN app_db_in_group(g)
    ELSE true
  END $$;
CREATE FUNCTION app_db_can_modify(p app_db_pattern, g text, author text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT app_db_uid() IS NOT NULL AND CASE p
    WHEN 'private' THEN author = app_db_uid() WHEN 'authored' THEN author = app_db_uid()
    WHEN 'shared' THEN true
    WHEN 'curated' THEN app_db_in_group(g) WHEN 'team' THEN app_db_in_group(g)
    WHEN 'inbox' THEN false
  END $$;

-- The table must be this app's, this tier's, and active. A removed or unknown
-- table yields NULL pattern, every can_* returns NULL, and the policy denies.
CREATE FUNCTION app_db_table(tid uuid) RETURNS app_db_tables LANGUAGE sql STABLE AS $$
  SELECT t.* FROM app_db_tables t
   WHERE t.id = tid AND t.app_id = current_setting('app.app_id', true)::uuid
     AND t.env = 'prod' AND t.state = 'active' $$;

CREATE POLICY edge_read ON app_rows FOR SELECT TO helix_edge USING (
  env = 'prod' AND app_id = current_setting('app.app_id', true)::uuid
  AND app_db_can_read((app_db_table(table_id)).pattern, (app_db_table(table_id)).group_id, author_oid));

CREATE POLICY edge_insert ON app_rows FOR INSERT TO helix_edge WITH CHECK (
  env = 'prod' AND app_id = current_setting('app.app_id', true)::uuid
  AND author_oid = app_db_uid()                       -- the trigger set it; this proves it
  AND app_db_can_create((app_db_table(table_id)).pattern, (app_db_table(table_id)).group_id));

CREATE POLICY edge_update ON app_rows FOR UPDATE TO helix_edge
  USING (env = 'prod' AND app_id = current_setting('app.app_id', true)::uuid
         AND deleted_at IS NULL
         AND app_db_can_modify((app_db_table(table_id)).pattern, (app_db_table(table_id)).group_id, author_oid))
  WITH CHECK (env = 'prod' AND app_id = current_setting('app.app_id', true)::uuid
         AND app_db_can_modify((app_db_table(table_id)).pattern, (app_db_table(table_id)).group_id, author_oid));

-- Reservations: visible, insertable and deletable only for a live row the caller
-- may modify. Every pattern that allows unique fields has creators ⊆ modifiers
-- for their own new row, so this covers inserts too.
CREATE FUNCTION app_db_owns_reservation(tid uuid, rid uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM app_rows r WHERE r.table_id = tid AND r.id = rid AND r.deleted_at IS NULL
                 AND app_db_can_modify((app_db_table(r.table_id)).pattern, (app_db_table(r.table_id)).group_id, r.author_oid)) $$;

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
- The migration owner has no row policy and is subject to `FORCE`, so it cannot
  touch rows. Data maintenance (backfill, rebuilds, purge) runs as
  `helix_portal` from portal code, never inside a migration.
- `app.groups` is set by `withPartition` to the comma-joined intersection of
  the session's re-checked groups with the group ids this app's manifest names
  (at most 16), after checking each is a GUID. Nothing unbounded or unvalidated
  reaches the GUC.

### 5.7 Edge request path

Same shared preamble as `/_api/data/*`: resolve the app from the host, run the
session gate (an SSO session is required; 5.1), enforce same-Origin, resolve
`env` from the surface (`prod` on app hosts, `dev` on the dev-gateway, with
persona resolution there), resolve the table from the **effective**
declaration in the projection (404 `unknown_table` for missing, removed,
pending or never-approved). Then, inside `withPartition`, which this design
extends to also set `app.groups` (5.6).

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
  after: z.string().max(2048).optional(),
  include: z.array(IncludeSchema).max(4).default([]),     // depth ≤ 2
});
```

After zod, the compiler checks each filter against the declared field type
(`json` fields are not filterable; range ops only on `number`, `timestamp`,
`text`; `ref` fields `eq`/`in` only; `in` values all of the field's type) and
returns 400 `invalid_query` before any SQL runs.

Compilation (field names are parameters, never SQL text):

- `eq` on a scalar → `data @> $n::jsonb` with `{"field": value}`, so the GIN
  `jsonb_path_ops` index serves it.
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
- Consistency: all of one request's queries run in one `REPEATABLE READ`
  transaction, so a parent and its children describe one snapshot.

#### Writes

- **Validation**: the body is validated against the effective field
  declarations (types, enum, `maxLength`, `required`), unknown fields rejected.
  Serialized `data` ≤ 64 KiB, like `app_data`.
- **References**: each `ref` value must name a live row in the target table
  that the caller can read. Missing, deleted and unreadable all return the same
  400 `invalid_reference` with the field name only.
- **Uniques**: tables with a unique field take the shared advisory lock (5.4).
  In a savepoint, `INSERT INTO app_row_uniques` with the sha256 of the canonical
  value; a `23505` becomes 409 `unique_conflict` with the field name. On update
  of a unique field, in the same transaction as the `If-Match` update and only
  after it matched: delete the row's old reservation for that field, insert the
  new one; any failure rolls back the whole update. On delete: release, then
  tombstone (5.6 note).
- **Idempotency**: inserts accept an `Idempotency-Key` header (per row in a
  batch, `idempotencyKey` in each item). A repeat from the same author on the
  same table returns the original row (200) instead of creating a second. For
  `inbox`, where the creator cannot read the row, a repeat returns 200
  `{ replayed: true }` with no id or data. Keys are scoped to the author, so one
  user's key cannot probe another's.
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
  `writesPerDay`. `admitWrite` (`apps/edge/src/gateway/data-handler.ts:361`)
  gains a count: it admits when `used + N ≤ budget` and meters N writes, so a
  100-row batch cannot overshoot the budget by 99. Inserts also check `rowsMax`
  against `live_rows` (live rows per app per tier, summed across tables);
  insert and delete adjust `live_rows` in the write transaction.

### 5.8 Pagination

- Keyset only. Responses are `{ rows, next }`; `next` is an opaque cursor or
  `null`. Up to 200 rows per page; the edge fetches `limit + 1` to know if more
  exist.
- The order is the requested field (a system field, or a field declared
  `sortable`, which implies `required` and so is always stored) then `id`, both
  in the requested direction. Default order: `createdAt desc, id desc`.
- The cursor is base64url JSON: `{ v: <sort value as Postgres text>, id, q:
  <hash of table id, effective revision, where, order> }`, at most 2 KiB
  encoded (a 256-byte sortable text value fits even fully escaped).
  The sort value is produced by Postgres (`::text` of the typed expression),
  never by a JavaScript `Date`, so microsecond timestamps round-trip exactly.
- Comparison uses the same typed expression and collation as the `ORDER BY`:
  `(expr, id) < ($v::type, $id)` for descending, `>` for ascending.
- A cursor whose `q` does not match the request, or whose revision is stale
  (the table's declaration changed), returns 400 `cursor_mismatch`; the client
  restarts the listing.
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
  "follow changes".
- **Tombstone purge**: tombstones older than the retention period (proposal:
  30 days) are deleted by a portal loop, which also raises the table's
  `purged_through_txid` to the highest txid it purged, in the same transaction.
  Every cursor carries `p`, the `purged_through_txid` it saw when its pass
  started. A call returns 410 `resync_required` when the table's
  `purged_through_txid` is now above `p` **and** at or above the cursor's
  position `t`: a tombstone the client had not reached may be gone. A purge
  that only removes tombstones the client has already passed causes no resync.
- **Access changes**: the cursor records the table's effective revision and a
  hash of the caller's relevant group membership for that table. If either
  changed, the call returns 410 `resync_required`, so a user newly admitted to a
  group gets old rows, and a user removed from one stops receiving tombstones.
- Tombstones keep `author_oid`, so a `private` tombstone is only delivered to
  its author, through the same pattern predicate and RLS as live rows.
- Ref fields in changed rows are resolved as in 5.2.

### 5.10 Portal (owner side)

- A **Tables** view per app, next to the existing Data tab: per table, a
  read-only paged browser (the same derived-column and CSV-neutralisation rules
  as the collection drain), export to CSV/JSON (streamed; the existing export's
  memory problem in TODO.md must not be copied), row counts per tier, and the
  table's pending, applying (backfill) or blocked changes with their conflicts
  (5.4).
- **Removed tables**: listed with their row counts and removal date; actions
  **Export** and **Delete data** (typed-name confirmation; `DELETE` as
  `helix_portal`). No restore in v1.
- **Inbox tables**: owners read and export rows, and may delete rows they have
  dealt with, like the collection drain.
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
  `INSTR_DB_INCLUDE_BUDGET_EXCEEDED`; portal loops `SPAN_DB_PURGE`,
  `SPAN_DB_BACKFILL`, `SPAN_DB_BLOCKED_RECHECK`.
- Edge spans via `spanRoute`; dimensions `appId`, table name (bounded by the
  32-table cap), verb, outcome (`ok`, `denied`, `invalid`, `conflict`,
  `precondition_failed`, `resync_required`). Never `userOid`, persona names,
  row ids, filter values, field values or the cursor.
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
  `app_db_tables`; neither can `SELECT` another user's or another app's
  reservations; cross-app access matches zero rows.
- **Portal role**: as `helix_portal`, select, export, backfill, rebuild
  reservations, delete removed-table data and purge tombstones, asserting the
  row counts affected. The migration owner touching a row is refused.
- **Pattern matrix**: for each of the six patterns × {read, create, modify,
  delete, include-as-target, ref-resolution, changes} × {author, other
  signed-in user, group member, non-member, no session}, the expected
  allow/deny, run **twice**: through the edge, and as raw SQL under the role
  with the edge's predicate removed (RLS alone).
- **Both must allow**: an edge whose projection is older than a narrowing (and
  one older than a removal) attempts the old access; the database refuses and
  the edge answers with its normal denial.
- **Oracles**: `invalid_reference` identical for missing/deleted/unreadable;
  no `unique_conflict` reachable on a pattern where a creator cannot read every
  row; `truncated` and counts unaffected by unreadable children; private
  tombstones never reach non-authors; a ref to a row in a table later narrowed
  or removed reads `null`, and filtering by that id matches nothing, for a
  second user; an `inbox` idempotent replay reveals no id.
- **Approval**: an elevated table at app creation is pending and returns
  `unknown_table`; a pending widening never makes an existing row readable; a
  mixed submission (widen `inbox` to `shared` plus add `unique`) applies
  nothing until approved, then applies as one unit; a reduction applies without
  promotion; approval after intervening edits validates against the current
  effective state; reusing a removed table's name starts empty.
- **Schema changes**: adding a required field backfills every live row and
  bumps `version`/`txid`; filters, ordering and cursors agree with responses
  before and after; adding `unique` over duplicates is blocked, shows the
  conflicts, and applies by itself once the app removes them; widening a
  `private` table with a per-author unique field over cross-author duplicates
  is blocked the same way; narrowing to `private` rebuilds reservations per
  author and a later duplicate per author is refused; drop and re-add of
  `unique` leaves no stale reservation; a write racing the apply cannot commit a
  duplicate.
- **Concurrency**: two-transaction test for `changes()`: A writes and stays
  open, B writes and commits; while A is open neither A nor B is returned; after
  A commits both appear exactly once in `(txid, id)` order. A 100-row batch
  paged 30 at a time returns each row once. A purge between two pages that
  removes a tombstone the client had not reached returns 410; one that removes
  only passed tombstones does not. Concurrent inserts of one unique value
  (exactly one wins); unique rename then delete, inspecting both tables after
  each step; idempotent insert replays.
- **Pagination**: ascending and descending, number vs text ordering, timestamp
  microsecond round-trip, cursor tampering and mismatch, a 256-byte multibyte
  sortable value within the cursor cap.
- **Identity**: a `db` capability on a password or public app is refused at
  validation; on the dev tier a persona sees exactly its groups' rows, an
  unknown persona is 400, and the header is ignored on app hosts.
- **Budgets**: a 100-row batch with 50 writes left is refused whole.
- `OTEL_SDK_DISABLED=1` still serves every route; a forced unique violation and
  cast failure leave no value in any span attribute.

## 7. Documentation

- A new ADR: app tables with named access patterns on JSONB storage (decisions
  4.1, 4.2, 4.3, 5.1, 5.3, 5.4, 5.9). Update ADR-0015's status with a pointer.
- `docs/features/app-tables.md` (as built), `docs/design/app-data-storage.md`
  §9 pointer, `docs/design/dev-mode.md` (personas), `docs/features/observability.md`,
  the app-author docs in `apps/docs/src/apps/` (a new page; no existing page
  renamed, ADR-0052), and `packages/deploy-skill` pointers.

## 8. Left to the builder

- Exact classifier risk levels and delta kinds per change (5.3), mirroring
  `approval.ts`.
- Tombstone retention, the re-check interval, `rowsMax` default and the other
  numbers in 5.12.
- Whether the policies call `app_db_table()` or join once (5.6 note), confirmed
  with `EXPLAIN` on a seeded table.
- How the projection carries the effective db declaration and personas, within
  ADR-0025's freshness rules.
- The `admitWrite` count change and how N writes are metered (N ledger rows or
  one row with a count), as long as `used + N ≤ budget` holds.
- Client packaging (5.11) and the portal Tables view's layout.

## Appendix A — Review findings and where they are answered

### Astra, on the sketch (run `54a28d92`)

| # | Finding | Answer |
|---|---|---|
| C1 | Wrong-tier access | 5.5 grants for both roles; 5.6 per-role policies hardcode env; 6 role-split tests |
| C2 | Edge can read/alter every app's reservations | 5.5 no UPDATE on uniques, SELECT limited by 5.6 to own modifiable rows; hashed values |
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
| O | Appendix A overstated | This appendix, revised |
| O | Author-only questions | Answered: creation (5.3), transitions (5.4), identity (5.1), ADR-0017 (5.3), restore (5.4), batch metering (5.7) |
