# App tables: relational storage for hosted apps — design

**Status:** Design for review, 2026-12-07. Not approved, nothing built.
**Replaces:** the sketch committed earlier on this branch, and its Astra review
(Archon run `54a28d92`, verdict `not_ready`). Appendix A maps each review finding
to the section that answers it.
**Related:** ADR-0002 (role split + RLS), ADR-0007 (portal authz), ADR-0015
(three-scope app data), ADR-0016 (approval classifier), ADR-0020 (static-only),
ADR-0021 (metering), ADR-0023 (app-id partitioning), ADR-0037 (telemetry),
ADR-0041 (write concurrency), ADR-0042 (prefix grants + list), ADR-0043
(identifiers), ADR-0048 (canonical `oid`), `docs/design/app-data-storage.md`,
`docs/design/dev-mode.md`.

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
  offline sync engines, owner editing of rows in the portal, in-place field type
  conversion, joins beyond declared references.

**Anti-goals — failure even if it works**

- An app-authored policy, predicate or SQL fragment reaches the database.
- A rule depends on anything the frontend sends rather than the verified
  session and the approved manifest.
- An agent's manifest edit destroys data.
- A widening of access takes effect before admin approval.
- A new runtime dependency in the edge (ADR-0003), or an ORM in the edge.

## 3. Constraints from the repository

- Same-origin gateway on the app host (ADR-0014); Origin/CSRF checks as today.
- `helix_edge` sees `env='prod'` only and `helix_dev` sees `env='dev'` only;
  both hardcode their env literal in RLS (`apps/edge/src/db/partition.ts`,
  `role-split.integration.test.ts`). The `app.env` GUC is defense in depth.
- GUCs are set only through `withPartition` (`set_config(..., true)`).
- Neither runtime role owns the tables; no `BYPASSRLS` (ADR-0002).
- The portal owns the schema and migrations (Prisma); the edge uses hand SQL.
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
- "Signed-in user" means a session of this app. Apps with `public` visibility
  have no identity for anonymous visitors (app-data design §6); patterns need a
  signed-in caller for every verb. The anonymous write-only `collection` stays
  the way to take anonymous submissions.
- **Group**: one per table, named in the manifest's `groups` map to an Entra
  group id, checked against the session's re-checked `groups` snapshot.
- **Deferred until an app asks**: a group-scoped `authored` (team reads, each
  member modifies own).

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
      stops:
        access: private
        fields:
          route:    { ref: routes, required: true }
          property: { ref: properties, required: true }
          position: { type: number, required: true, default: 0, sortable: true }
        relations:
          # reverse include names are declared, so two refs to one table never collide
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

Reverse relations are declared on the referenced table:

```yaml
      routes:
        relations:
          stops: { table: stops, field: route }      # routes → its stops
```

**Field types**: `text` (default `maxLength` 4096; `enum` allowed), `number`
(finite IEEE double), `boolean`, `timestamp` (ISO 8601 UTC, millisecond
precision, stored in canonical fixed-width form), `json` (opaque; not
filterable, sortable or unique), `ref` (a row id in a named table).

**Field options**: `required`, `default` (required when adding a `required`
field to a table that has rows), `unique`, `sortable` (requires `required`; a
sortable `text` field's `maxLength` is capped at 256 so cursors stay small),
`maxLength`.

**Names**: table, field, relation and group names match
`^[a-z][a-zA-Z0-9]{0,47}$` (a subset of ADR-0043's printable ASCII), and may not
be a system field (`id`, `version`, `createdAt`, `updatedAt`, `authorId`,
`mine`, `deleted`). Limits: 32 tables per app, 64 fields per table, 8 relations
per table. These bounds also keep `table` a bounded telemetry dimension.

**Reference rule** (declaration time): a `ref` from table S to table T is
allowed when T is readable by every signed-in user (`authored`, `shared`,
`curated`), or when S and T have the same pattern and the same group. So a
widely readable row can never carry the id of a row its readers cannot see.
`inbox` tables may reference but may not be referenced.

**Unique rule** (declaration time): `unique` is allowed on `authored`,
`shared`, `curated` and `team` (every creator can read every row, so a
conflict reveals nothing hidden); on `private` it is unique **per author**; it
is not allowed on `inbox`.

### 5.3 Approval and effective state

The `db` capability goes through `classifyChange` (ADR-0016) like every other
grant. The edge and the database only ever see the **effective** (approved)
declaration, never the requested one.

| Change | Classification (proposal; builder sets exact risk) |
|---|---|
| Add a `private` or `inbox` table | baseline (like `user` scope and collections) |
| Add an `authored`, `shared`, `curated` or `team` table | elevated (unbounded creation and/or shared readership, like write prefixes) |
| Move a table to a wider pattern (exposure order `private` < `team` < `curated` < `authored` < `shared`; `inbox` treated like collections) | elevated |
| Move to a narrower pattern, remove a table, remove a field | reduction: applies immediately, no deploy |
| Add or change a group id behind a name | elevated |
| Raise `rowsMax` / `writesPerDay` | as existing budgets |
| Add a field, relation or option | baseline, if it passes the declaration rules |
| Change a field's type | refused at validation (add a new field instead) |

The portal writes the effective declaration into `app_db_tables` /
`app_db_fields` whenever the effective manifest changes (approval, reduction,
rollback), not on promotion. The edge reads its copy through the existing
registry projection (ADR-0017/0025) and must never act on a declaration newer
than the database's: the projection carries the declaration revision, and the
edge's SQL always joins `app_db_tables` so the database's state wins.

### 5.4 Schema changes

The manifest belongs to the app, not to a version, so preview versions see the
same tables as live. Separate test data is the dev tier's job (`env=dev`).

| Edit | Effect on existing rows |
|---|---|
| Add a table, optional field, relation | Immediate; existing rows lack the field. |
| Add a required field | Needs a `default`; reads fill the default until the row is rewritten. |
| Remove a field | No longer validated, returned, filterable or sortable. The value stays in `data`; re-adding the field with the same type restores it. |
| Change a field's type | Refused. |
| Remove a table | The table's state becomes `removed`: invisible to the edge, rows kept **until the owner deletes them** in the portal. |
| Re-add a removed table's name | A **new, empty** table (new table id). The portal lists the removed one separately; the owner may restore it instead (5.10). |

### 5.5 Storage (portal-owned migration)

```sql
CREATE TYPE app_db_pattern AS ENUM ('private','authored','shared','curated','team','inbox');

CREATE TABLE app_db_tables (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  app_id      uuid NOT NULL REFERENCES apps(id),
  env         text NOT NULL CHECK (env IN ('prod','dev')),
  name        text NOT NULL,
  pattern     app_db_pattern NOT NULL,
  group_id    text,                                   -- Entra group id when the pattern uses one
  state       text NOT NULL DEFAULT 'active' CHECK (state IN ('active','removed')),
  revision    bigint NOT NULL,                        -- effective-declaration revision
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK ((pattern IN ('curated','team','inbox')) = (group_id IS NOT NULL))
);
CREATE UNIQUE INDEX app_db_tables_active_name ON app_db_tables (app_id, env, name) WHERE state = 'active';

CREATE TABLE app_rows (
  table_id     uuid NOT NULL REFERENCES app_db_tables(id),
  app_id       uuid NOT NULL,
  env          text NOT NULL,
  id           uuid NOT NULL,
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
GRANT INSERT, DELETE ON app_row_uniques TO helix_edge, helix_dev;   -- no SELECT, no UPDATE
-- no DELETE on app_rows for either runtime role: delete is a tombstone UPDATE; purge is portal-side
GRANT SELECT, DELETE ON app_rows, app_row_uniques TO helix_portal;
GRANT SELECT, INSERT, UPDATE ON app_db_tables TO helix_portal;
```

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

-- The table must be this app's, this tier's, and active.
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

-- Reservations: only for a row the caller may modify. Every pattern that allows
-- unique fields has creators ⊆ modifiers for their own new row, so this covers inserts too.
CREATE POLICY edge_uniq_ins ON app_row_uniques FOR INSERT TO helix_edge WITH CHECK (
  env = 'prod' AND app_id = current_setting('app.app_id', true)::uuid
  AND EXISTS (SELECT 1 FROM app_rows r WHERE r.table_id = app_row_uniques.table_id AND r.id = app_row_uniques.row_id
              AND app_db_can_modify((app_db_table(r.table_id)).pattern, (app_db_table(r.table_id)).group_id, r.author_oid)));
CREATE POLICY edge_uniq_del ON app_row_uniques FOR DELETE TO helix_edge USING (
  env = 'prod' AND app_id = current_setting('app.app_id', true)::uuid
  AND EXISTS (SELECT 1 FROM app_rows r WHERE r.table_id = app_row_uniques.table_id AND r.id = app_row_uniques.row_id
              AND app_db_can_modify((app_db_table(r.table_id)).pattern, (app_db_table(r.table_id)).group_id, r.author_oid)));
```

Notes:

- An insert into an `inbox` table must not use `RETURNING` (the creator fails
  the SELECT policy). The edge generates the row id itself and returns it.
- `app_db_table()` is called per row; the builder should confirm with
  `EXPLAIN` that it is evaluated once per statement for a fixed `table_id`
  (it is `STABLE` and the edge's queries always pin `table_id`), or rewrite the
  policies to join `app_db_tables` once.
- The reservation policies rely on the unique rule (5.2): `inbox`, the one
  pattern where a creator cannot modify, has no unique fields.

### 5.7 Edge request path

Same shared preamble as `/_api/data/*`: resolve the app from the host, run the
session gate, enforce same-Origin, resolve `env` from the surface (`prod` on
app hosts, `dev` on the dev-gateway), resolve the table from the **effective**
declaration (404 `unknown_table` for missing, removed, or not-yet-approved).
Then, inside `withPartition`, which this design extends to also set
`app.groups` from the session's re-checked group snapshot.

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

**The edge applies the pattern in its own SQL**, not only through RLS: every
statement carries `table_id = $t`, the tier, `deleted_at IS NULL` (except
`changes()`), and the pattern's predicate compiled from the declaration
(`author_oid = $uid` for `private`; nothing extra for signed-in reads; for group
patterns the edge refuses before querying when the caller is not in the group).
RLS is the second layer and must agree; tests run every case with the edge
predicate removed to prove RLS alone denies.

**Responses** carry `{ id, version, createdAt, updatedAt, authorId, mine, ...fields }`.
`authorId` is the author's `oid` (the same value `/_api/me` exposes as `id`),
returned only for patterns whose readers can see other people's rows (`authored`,
`shared`, `curated`, `team`); `private` returns `mine: true` and no `authorId`.
Removed fields are stripped; missing required fields read as their default.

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
  after: z.string().max(1024).optional(),
  include: z.array(IncludeSchema).max(4).default([]),     // depth ≤ 2
});
```

After zod, the compiler checks each filter against the declared field type
(`json` fields are not filterable; range ops only on `number`, `timestamp`,
`text`; `in` values all of the field's type) and returns 400 `invalid_query`
before any SQL runs.

Compilation (field names are parameters, never SQL text):

- `eq` on a scalar → `data @> $n::jsonb` with `{"field": value}`, so the GIN
  `jsonb_path_ops` index serves it.
- `neq`, `in`, range → the field's typed expression:
  `(data ->> $f)` for text, `(data ->> $f)::double precision` for number,
  `(data ->> $f)::boolean`, `(data ->> $f)::timestamptz` for timestamp. The
  canonical storage form guarantees the casts succeed for validated rows; a row
  missing an optional field yields NULL and fails the comparison, as SQL does.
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
- **Uniques**: in a savepoint, `INSERT INTO app_row_uniques` with the
  sha256 of the canonical value; a `23505` becomes 409 `unique_conflict` with
  the field name. On update of a unique field: delete the old reservation and
  insert the new one in the same transaction. On delete: release.
- **Idempotency**: inserts accept an `Idempotency-Key` header (per row in a
  batch, `idempotencyKey` in each item). A repeat from the same author on the
  same table returns the original row (200) instead of creating a second;
  for `inbox`, it returns the original id only. Keys are scoped to the author,
  so one user's key cannot probe another's.
- **Concurrency**: `PATCH` and `DELETE` require `If-Match: "<version>"`;
  mismatch returns 412 with the current version (the caller can read the row,
  since modifiers ⊆ readers). Insert is always a new row id, so ADR-0041's
  ABA concern (delete-and-recreate of a key restarting its version) does not
  apply: a row id is never reused.
- **Delete**: sets `deleted_at`, replaces `data` with `{}`, releases
  reservations. References to it now resolve to `null` (no cascade, no refusal:
  a refusal would reveal hidden referencing rows, a cascade would delete rows the
  caller cannot see).
- **Budgets**: every insert, update and delete counts against `writesPerDay`
  through the existing `admitWrite`; inserts also check `rowsMax` (live rows per
  app per tier, from a counter the write transaction maintains).

### 5.8 Pagination

- Keyset only. Responses are `{ rows, next }`; `next` is an opaque cursor or
  `null`. Up to 200 rows per page; the edge fetches `limit + 1` to know if more
  exist.
- The order is the requested field (a system field, or a field declared
  `sortable`, which implies `required`) then `id`, both in the requested
  direction. Default order: `createdAt desc, id desc`.
- The cursor is base64url JSON: `{ v: <sort value as Postgres text>, id, q:
  <hash of table id, effective revision, where, order> }`, at most 1 KiB.
  The sort value is produced by Postgres (`::text` of the typed expression), never
  by a JavaScript `Date`, so microsecond timestamps round-trip exactly.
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

- Each write stamps `txid = pg_current_xact_id()` (trigger).
- A changes call takes `s = pg_current_snapshot()` and returns readable rows
  with `cursor.txid ≤ txid < pg_snapshot_xmin(s)` (ties broken by `id` within a
  page), then advances the cursor's horizon to `pg_snapshot_xmin(s)`. Every
  transaction below `xmin` has committed or aborted, so no later commit can land
  behind the cursor. A long-running transaction delays the feed; it never makes
  it skip.
- **First sync**: `changes({ since: null })` returns a full snapshot in pages
  ordered by `(txid, id)` and ends with a cursor; there is no separate handoff
  between "list everything" and "follow changes".
- **Tombstones** are kept for a retention period (proposal: 30 days), then
  purged by a portal-side maintenance loop. A cursor older than the purge
  horizon returns 410 `resync_required`.
- **Access changes**: the cursor records the table's effective revision and a
  hash of the caller's relevant group membership for that table. If either
  changed, the call returns 410 `resync_required`, so a user newly admitted to a
  group gets old rows, and a user removed from one stops receiving tombstones.
- Tombstones keep `author_oid`, so a `private` tombstone is only delivered to
  its author, through the same pattern predicate and RLS as live rows.

### 5.10 Portal (owner side)

- A **Tables** view per app, next to the existing Data tab: per table, a
  read-only paged browser (the same derived-column and CSV-neutralisation rules
  as the collection drain), export to CSV/JSON (streamed; the existing export's
  memory problem in TODO.md must not be copied), row counts per tier.
- **Removed tables**: listed with their row counts and removal date; actions
  **Export**, **Delete data** (typed-name confirmation; `DELETE` as
  `helix_portal`), and **Restore** (rebinds the active name to the removed table
  id). Restore is refused while an active table holds the name, and a restore
  under a wider pattern than the table had is classified as an increase.
- Every owner route is `ownsApp`-gated (ADR-0007's amendment: any route
  returning data the app itself cannot read carries `ownsApp`; `inbox` rows are
  that case).
- The tombstone purge loop runs in the portal (it holds `DELETE`), with its own
  telemetry.

### 5.11 Client

- `helix types` generates `helix.gen.ts` from the effective manifest: a
  `Schema` type with each table's fields, refs and relations.
- A small dependency-free client (`createDb<Schema>()`) wraps the routes:
  `from(table).where().order().include().list()`, `.get(id)`, `.insert()`,
  `.insertMany()`, `.update(id, patch, { ifVersion })`, `.delete(id, { ifVersion })`,
  `.changes({ since })`, `page.more()`. Same-origin `fetch`; no CSP change.
- Packaging (in the helix app kit, or a new `packages/db-client` published like
  the CLI) is left to the builder.

### 5.12 Limits

| Limit | Value (proposal) |
|---|---|
| Tables per app | 32 |
| Fields per table / relations per table | 64 / 8 |
| Row size | 64 KiB serialized `data` |
| Rows per app per tier (`rowsMax`) | operator default 200,000 |
| Filters / `in` values / include branches / include depth | 8 / 100 / 4 / 2 |
| Page size | 200 |
| Included rows per request | 1,000 total, 100 per parent |
| Batch insert | 100 rows |
| Writes | existing `writesPerDay` |

Read budgets stay out of scope, as for the list verb today (TODO.md tracks
that gap).

### 5.13 Telemetry

Per AGENTS.md "Telemetry ships with the change":

- Constants in `packages/shared/src/telemetry.ts`: `ROUTE_DB_*`,
  `SPAN_DB_QUERY`, `SPAN_DB_WRITE`, `SPAN_DB_CHANGES`, `ATTR_DB_TABLE`,
  `ATTR_DB_OUTCOME`, `INSTR_DB_REQUESTS`, `INSTR_DB_ROWS_RETURNED`,
  `INSTR_DB_INCLUDE_BUDGET_EXCEEDED`; portal purge loop
  `SPAN_DB_PURGE`.
- Edge spans via `spanRoute`; dimensions `appId`, table name (bounded by the
  32-table cap), verb, outcome (`ok`, `denied`, `invalid`, `conflict`,
  `precondition_failed`, `resync_required`). Never `userOid`, row ids, filter
  values, field values or the cursor.
- Extend `spanRedaction.test.ts` and `traceBoundary.test.ts`; update the tables
  in `docs/features/observability.md`.

## 6. Tests that hold the design

- **Role split** (`role-split.integration.test.ts`): `helix_edge` sees only
  prod rows, `helix_dev` only dev, even with a forged `app.env`; neither can
  `UPDATE` `id`, `author_oid`, `table_id`, `app_id`, `env`, `version`, `txid`;
  neither can `DELETE` from `app_rows`; neither can `SELECT` or `UPDATE`
  `app_row_uniques` or write `app_db_tables`; cross-app access matches zero rows.
- **Pattern matrix**: for each of the six patterns × {read, create, modify,
  delete, include-as-target, changes} × {author, other signed-in user, group
  member, non-member, no session}, the expected allow/deny, run **twice**:
  through the edge, and as raw SQL under the role with the edge's predicate
  removed (RLS alone).
- **Oracles**: `invalid_reference` identical for missing/deleted/unreadable;
  no `unique_conflict` reachable on a pattern where a creator cannot read every
  row; `truncated` and counts unaffected by unreadable children; private
  tombstones never reach non-authors.
- **Approval**: a pending widening never makes an existing row readable; a
  reduction applies without promotion; reusing a removed table's name starts
  empty; restore under a wider pattern requires approval.
- **Concurrency**: two-transaction test for `changes()` (A writes and stays
  open, B writes and commits, reader pages, A commits, reader must still get A);
  concurrent inserts of one unique value (exactly one wins); idempotent insert
  replays.
- **Pagination**: ascending and descending, number vs text ordering, timestamp
  microsecond round-trip, cursor tampering and mismatch.
- `OTEL_SDK_DISABLED=1` still serves every route.

## 7. Documentation

- A new ADR: app tables with named access patterns on JSONB storage (decisions
  4.1, 4.2, 5.1, 5.3, 5.4, 5.9). Update ADR-0015's status with a pointer.
- `docs/features/app-tables.md` (as built), `docs/design/app-data-storage.md`
  §9 pointer, `docs/features/observability.md`, the app-author docs in
  `apps/docs/src/apps/` (a new page; no existing page renamed, ADR-0052), and
  `packages/deploy-skill` pointers.

## 8. Left to the builder

- Exact classifier risk levels per change (5.3), mirroring `approval.ts`.
- Tombstone retention, `rowsMax` default and the other numbers in 5.12.
- Whether the policies call `app_db_table()` or join once (5.6 note), confirmed
  with `EXPLAIN` on a seeded table.
- The `rowsMax` counter's shape (a per-table counter row updated in the write
  transaction is the obvious one).
- Client packaging (5.11) and the portal Tables view's layout.
- How the edge's registry projection carries the declaration (5.3), within
  ADR-0025's freshness rules.

## Appendix A — Astra review findings and where they are answered

| # | Finding | Answer |
|---|---|---|
| C1 | Wrong-tier access | 5.5 grants for both roles; 5.6 per-role policies hardcode env; 6 role-split tests |
| C2 | Edge can read/alter every app's reservations | 5.5 no SELECT/UPDATE on uniques; 5.6 reservation policies; hashed values |
| C3 | Author-only insert rejected (NULL owner) | 5.5 trigger stamps author; 5.6 insert policy compares the stamped value |
| C4 | Write without read | 5.1 patterns: modifiers ⊆ readers |
| C5 | Update can change ownership/identity | 5.5 column grants + triggers |
| C6 | Uniqueness reveals hidden rows | 5.2 unique rule |
| C7 | `changes()` incomplete with a delay | 5.9 `xid8` + snapshot `xmin` horizon |
| C8 | Promotion is not the approval authority | 5.3 effective state written on approval/reduction/rollback |
| C9 | Name reuse exposes retained rows | 5.4/5.5 table ids, `state`, active-name index; 5.10 restore rules |
| W | Edge-side rule missing | 5.7 edge predicate + RLS, tested both ways |
| W | Reference disclosure / one failure result | 5.2 reference rule; 5.7 `invalid_reference` |
| W | Expired tombstones / permission changes | 5.9 `resync_required` |
| W | Cursor correctness | 5.8 typed expressions, Postgres-rendered values, size cap |
| W | Reservation update/release | 5.7 uniques |
| W | Unbounded include work | 5.7 include bounds, fail rather than truncate |
| W | GIN index doesn't serve `->>` | 5.7 `eq` compiles to `@>` |
| W | Group / missing GUC semantics | 5.6 `app_db_uid()`, `app_db_in_group()` deny on missing |
| W | Filter typing | 5.7 compiler type checks |
| W | Unbounded row creation | 5.7 `writesPerDay` + `rowsMax` |
| W | Names ambiguous / colliding with system fields | 5.2 name rules |
| W | Lost insert reply duplicates | 5.7 idempotency keys |
| W | Edited sort field moves rows | 5.8 known limitation, documented |
| W | Parent/child inconsistent snapshot | 5.7 `REPEATABLE READ` |
| W | Reference check vs concurrent delete | 5.7: delete leaves refs dangling by design; a ref to a row deleted concurrently reads as `null` |
| W | List-to-changes handoff | 5.9 first sync via `changes({ since: null })` |
| W | Creator identity exposure | 5.7 `authorId` only where readers see others' rows |
| W | Unique text exceeds index limit | 5.5 `value_hash` |
| W | Forced RLS omitted | 5.6 `FORCE ROW LEVEL SECURITY` |
| W | Two refs to one table | 5.2 named relations |
| O | Telemetry redaction | 5.13 |
| O | Fresh session with no groups | 5.6 deny on missing; group patterns need a re-checked snapshot |
