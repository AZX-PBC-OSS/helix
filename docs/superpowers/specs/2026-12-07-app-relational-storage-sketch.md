# App relational storage ("Supabase at home") — design sketch

**Status:** Draft sketch for review, 2026-12-07. Not approved, nothing built.
Names in the code below are illustrative.

## Why

Apps' data is almost always relational, but the app-data gateway offers only
key-addressed JSON values in three scopes (`user`, `collection`, `shared`;
ADR-0015, ADR-0041, ADR-0042). The goal is better developer experience for
reading and writing relational data, without weakening the platform's stance
that every app frontend is hostile (architecture decision 1, ADR-0020).

The motivating evidence is a real deployed app (a field-sales list/route
planner) built on the `shared` + `user` scopes. To fit relational data into
keys it had to build:

- ~20 key prefixes (`aln/{county}/{group}`, `res/…`, `dec/{propertyId}`,
  `out/…`, `case/…`) and a 314-line key builder/parser; relations are ids
  embedded in key strings.
- Packing: 50 properties per record to stay under the 64 KiB value cap, long
  tail fields in sidecar records with numbered continuation parts, a
  deterministic repacker, and a computed write budget per upload.
- Tombstone-by-overwrite: obsolete parts are rewritten as empty records because
  `shared` has no delete (the ABA/version blocker in TODO.md).
- Sync by listing nine prefixes to the end and diffing versions, since the store
  cannot answer "changed since X" or "everything for route Y".
- An in-app write-policy table (who may write `settings`, `aln/`, …). Helix grants
  are app-wide, so this is explicitly **not** a security boundary: any signed-in
  user can call the gateway directly and write any key the app may write.

## Decisions so far

1. **Per-row access comes from a fixed set of named access patterns** (below),
   one per table, approved like today's grants, enforced by the edge from the
   verified session and again by Postgres RLS. No app-authored policy
   expressions.
2. **Storage is option 2: rows as JSONB documents in shared platform tables.**
   Rejected: per-app real Postgres schemas (per-deploy DDL, dynamic SQL in the
   trusted path, per-schema grants); a database per app (new infra, volumes,
   per-app ops); running Supabase/PostgREST (needs trusted developer-written
   policies, exposes SQL); a managed document DB (new dependency, ties installs
   to Azure). The API must never expose SQL, so moving to real tables later
   stays possible.

Out of scope for now: offline replica / outbox sync engines (apps keep their
own), realtime subscriptions, file storage, aggregates beyond what's listed.

## Access patterns (decided 2026-12-07, after the Astra review)

Each table declares exactly one named pattern. Three questions per table: who
**reads**, who **creates**, who **modifies** (update or delete). "Author" is the
row's creator, stamped by the platform from the session (ADR-0048 `oid`) and
never settable or changeable by the app.

| Pattern | Read | Create | Modify | Typical use |
|---|---|---|---|---|
| `private` | author | any signed-in | author | my notes, drafts, routes |
| `authored` | any signed-in | any signed-in | author | comments, posts, visit outcomes |
| `shared` | any signed-in | any signed-in | any signed-in | collaborative lists |
| `curated` | any signed-in | group | group | catalogs, settings, reference data |
| `team` | group | group | group | internal team data |
| `inbox` | group | any signed-in | nobody | feedback, submissions |

- Modifiers are always a subset of readers. `inbox` is the only pattern where a
  creator cannot read rows back, and nobody can modify its rows. This is why
  the review's write-without-read findings (update/delete through an invisible
  row) cannot arise.
- Unique fields: allowed on `authored`, `shared`, `curated`, `team` (every
  creator can see every row, so "already taken" reveals nothing hidden). On
  `private`, uniqueness is per author. Not allowed on `inbox`.
- Exposure order for approval: `private` < `team` < `curated` < `authored` <
  `shared`; `inbox` is classified like collections. A move to a wider pattern
  is an increase (admin approval, ADR-0016); a move to a narrower one is a
  reduction and applies immediately.
- Groups: declared in the manifest as `name: <entra group id>`, owner-approved,
  checked against the session's re-checked `groups` snapshot. Changing the id
  behind a name is an increase.
- Today's anonymous `collection` stays as is.
- Deferred until an app asks: a group-scoped `authored` (team reads, each
  member modifies own).

## App side

### Manifest

```yaml
capabilities:
  db:
    groups:
      program-team: 3f1c…
    tables:
      properties:
        fields:
          name:    { type: text, required: true }
          county:  { type: text, required: true }
          apiId:   { type: text, unique: true }
          units:   { type: number }
          details: { type: json }
        access: curated
        group: program-team
      routes:
        fields:
          name:   { type: text, required: true }
          status: { type: text, enum: [open, done] }
        access: private
      stops:
        fields:
          route:    { ref: routes, required: true }
          property: { ref: properties, required: true }
          position: { type: number }
        access: private
      outcomes:
        fields:
          property:  { ref: properties, required: true }
          kind:      { type: text, enum: [signed, declined, try_again] }
          visitedAt: { type: timestamp }
        access: authored
```

### Client

Types generated from the manifest (`helix types`); plain same-origin `fetch` to
`/_api/db/*`, so no CSP change.

```ts
const db = createDb<Schema>();

const routes = await db
  .from("routes")
  .where("status", "eq", "open")
  .order("createdAt", "desc")
  .include("stops", (s) => s.order("position", "asc").include("property"))
  .list({ limit: 50 });

await db.from("outcomes").insert({ property: propertyId, kind: "signed", visitedAt: new Date().toISOString() });
await db.from("routes").update(route.id, { name: "North loop" }, { ifVersion: route.version });
const delta = await db.from("outcomes").changes({ since: cursor });
```

Wire shape: one JSON query per table.

```http
POST /_api/db/routes/query
{ "where": [{ "field": "status", "op": "eq", "value": "open" }],
  "order": { "field": "createdAt", "dir": "desc" },
  "limit": 50,
  "include": [{ "rel": "stops", "order": { "field": "position", "dir": "asc" },
                "include": [{ "rel": "property" }] }] }
```

## Platform side

### Storage (portal-owned Prisma migration)

```sql
CREATE TABLE app_rows (
  app_id uuid NOT NULL, env text NOT NULL, tbl text NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  owner_oid text,                       -- from the session, never the body
  data jsonb NOT NULL,
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,               -- tombstone for changes(); retained N days
  PRIMARY KEY (app_id, env, tbl, id)
);
CREATE INDEX app_rows_data   ON app_rows USING gin (data jsonb_path_ops);
CREATE INDEX app_rows_recent ON app_rows (app_id, env, tbl, updated_at DESC, id DESC);

-- Portal writes from the approved manifest at promotion; edge SELECT only.
CREATE TABLE app_tables (
  app_id uuid, env text, tbl text,
  read_rule  text NOT NULL CHECK (read_rule  IN ('owner','signed_in','group')),
  write_rule text NOT NULL CHECK (write_rule IN ('owner','signed_in','group')),
  read_group text, write_group text,
  PRIMARY KEY (app_id, env, tbl)
);

CREATE TABLE app_row_uniques (
  app_id uuid, env text, tbl text, field text, value text, row_id uuid NOT NULL,
  PRIMARY KEY (app_id, env, tbl, field, value)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON app_rows, app_row_uniques TO helix_edge;
GRANT SELECT ON app_tables TO helix_edge;
```

### RLS

```sql
CREATE FUNCTION app_rule_allows(rule text, grp text, row_owner text) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT CASE rule
    WHEN 'owner'     THEN row_owner = nullif(current_setting('app.user_oid', true), '')
    WHEN 'signed_in' THEN nullif(current_setting('app.user_oid', true), '') IS NOT NULL
    WHEN 'group'     THEN grp = ANY (string_to_array(current_setting('app.groups', true), ','))
    ELSE false
  END $$;

ALTER TABLE app_rows ENABLE ROW LEVEL SECURITY;

CREATE POLICY app_rows_read ON app_rows FOR SELECT USING (
  app_id = current_setting('app.app_id')::uuid
  AND EXISTS (SELECT 1 FROM app_tables t
              WHERE (t.app_id, t.env, t.tbl) = (app_rows.app_id, app_rows.env, app_rows.tbl)
                AND app_rule_allows(t.read_rule, t.read_group, app_rows.owner_oid)));

CREATE POLICY app_rows_insert ON app_rows FOR INSERT WITH CHECK (
  app_id = current_setting('app.app_id')::uuid
  AND owner_oid = nullif(current_setting('app.user_oid', true), '')
  AND EXISTS (SELECT 1 FROM app_tables t
              WHERE (t.app_id, t.env, t.tbl) = (app_rows.app_id, app_rows.env, app_rows.tbl)
                AND app_rule_allows(t.write_rule, t.write_group, NULL)));
-- UPDATE/DELETE: same pattern with the write rule; 'owner' checks the row's owner_oid.
```

Session values are set per transaction with `set_config(..., true)` from the
verified session only, as `app_data` does today (`apps/edge/src/gateway/data.ts`).

### Edge query compilation

Query language is a zod schema in `@azx-pbc/shared`. Field names are validated
against the manifest declaration and passed as **parameters** (`data ->> $n`);
no app input is ever interpolated into SQL text.

```ts
export const FilterSchema = z.object({
  field: FieldNameSchema,
  op: z.enum(["eq", "neq", "in", "gt", "gte", "lt", "lte"]),
  value: z.union([Scalar, z.array(Scalar).max(100)]),
});
export const QuerySchema = z.object({
  where: z.array(FilterSchema).max(8).default([]),
  order: z.object({ field: FieldNameSchema, dir: z.enum(["asc", "desc"]) }).optional(),
  limit: z.int().min(1).max(200).default(50),
  after: z.string().max(200).optional(),
  get include() { return z.array(IncludeSchema).max(4).default([]); },
});

export function compileWhere(table: TableDecl, q: Query, p: Params): string {
  const clauses = ["app_id = $1", "env = $2", `tbl = ${p.add(table.name)}`, "deleted_at IS NULL"];
  for (const f of q.where) {
    const decl = fieldOf(table, f.field);                 // 400 unknown_field
    const col = SYSTEM_FIELDS[f.field] ?? castFor(decl, `data ->> ${p.add(f.field)}`);
    clauses.push(f.op === "in"
      ? `${col} = ANY(${p.add(f.value)})`
      : `${col} ${SQL_OP[f.op]} ${p.add(coerce(decl, f.value))}`);
  }
  return clauses.join(" AND ");
}
```

Includes are a second query per relation (`data->>'route' = ANY($ids)`) in the
same RLS transaction, so the related table's own read rule applies.

Writes: validate body against field declarations; check each referenced row
exists and is readable (SELECT under RLS); reserve unique values in
`app_row_uniques`; insert with `owner_oid` from the session; all in one
transaction. Updates use `If-Match` versions as ADR-0041 does. Delete is by row
id; versions are per row id (uuid), so the shared-scope ABA blocker does not apply.

## Pagination

- Keyset only. Response `{ rows, next }`; `next` is an opaque cursor or `null`.
  Max 200 per page.
- Order always ends with `id` as a tie-breaker; cursor carries `(sortValue, id)`:
  `WHERE … AND (sortExpr, id) < ($v, $id) ORDER BY sortExpr DESC, id DESC LIMIT n+1`.
- Sortable fields: system fields (`createdAt`, `updatedAt`, `id`) or declared
  `required` fields only, so nulls never enter a cursor.
- The cursor embeds a hash of (table, where, order) and is refused against a
  different query (correctness, not security).
- Includes are capped per parent (e.g. 100) with a `truncated` flag; paging a
  child set is a direct query on the child table.
- No totals by default; a separate `count()` later if needed.

### `changes({ since })`

- Returns rows with `(updated_at, id) > cursor`, including tombstones as
  `{ id, deleted: true }`.
- Reads only up to a safe horizon (commits older than a few seconds) so a slow
  transaction that stamped an earlier `updated_at` but committed later is not
  skipped. Alternative considered: re-read an overlap window and dedupe by version.

### Performance

Filters ride the GIN index; ordering by a non-system field sorts in memory.
Fine at thousands of rows per table. A later `index: true` field option would
let the portal create a partial expression index per (app, table, field).

## Astra review (run 54a28d92, verdict not_ready) — fixes to fold in

The SQL above is the pre-review sketch. The full design must apply:

1. **Tiers:** reuse the existing partition (`apps/edge/src/db/partition.ts`):
   `helix_edge` sees prod only, `helix_dev` dev only; extend
   `role-split.integration.test.ts` to the new tables.
2. **Uniques table** gets the same app/tier/row controls as `app_rows`.
3. **Insert policy bug:** pass the proposed `owner_oid` to the rule check
   (the sketch passes NULL, which rejects every author-only insert).
4. **Immutable columns:** column-level UPDATE grant on `data`, `version`,
   `updated_at`, `deleted_at` only; `id`, `owner_oid`, `env`, `app_id`, table
   identity can never change. Asserted against the role.
5–6. **Write without read / unique oracle:** resolved by the access patterns.
7. **changes() completeness:** a timestamp plus delay cannot be complete. Use a
   commit-ordered marker (`xid8` per row, readers advance only to the
   snapshot's oldest open transaction). Expired cursors get a "resync" reply.
8. **Approval:** `app_tables` reflects the effective approved state through
   the ADR-0016 classifier, not promotion; reductions apply without a deploy.
9. **Table identity:** each declared table gets an internal id; rows key on it,
   so a reused name starts empty.

Warnings to carry: the edge applies the read rule in its own SQL as well as
RLS; includes respect each table's pattern before computing truncation;
idempotency keys on insert; `If-Match` on delete; a total per-request budget
for includes; equality filters use `@>` so the GIN index serves them; `FORCE
ROW LEVEL SECURITY`; new rows count against `writesPerDay`; decide whether
responses expose `owner_oid`; typed sort expressions shared by ORDER BY and
cursor; cursor size limits. Full report:
`~/.archon/workspaces/AZX-PBC-OSS/helix/artifacts/runs/54a28d92-69c3-4343-b696-7471dbf513f0/review-report.md`.

## Open questions

- What a manifest diff does to existing rows (additive automatic, destructive
  needs owner confirmation, proposed) and whether preview versions see live or
  separate data.
- Delete semantics when other rows reference the deleted row.
- Per-app row/byte quotas and read budgets.
- Telemetry: spans/instruments for the new gateway seam (AGENTS.md "Telemetry
  ships with the change").
