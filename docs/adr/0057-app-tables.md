# 0057. App tables: relational storage for hosted apps

**Status:** Proposed (2026-12-08). Nothing built.

**Related:** ADR-0002 (role split and RLS), ADR-0015 (three-scope app data),
ADR-0016 (approval classifier), ADR-0017 (registry projection), ADR-0021
(metering), ADR-0041 (write concurrency), ADR-0048 (canonical `oid`).
**Design:** [App tables design](../superpowers/specs/2026-12-07-app-relational-storage-design.md).
**Open questions:** [Concerns and answers](../superpowers/specs/2026-12-08-app-tables-concerns.md).

## Context

Most hosted apps keep relational data, and the app-data gateway offers only
key-addressed JSON values. One deployed field-sales planner shows the cost.
It needed about 20 key prefixes and a 314-line key builder, and it packed
records 50 to a value to stay under the 64 KiB cap. With no delete, it wrote
empty records over obsolete ones. It synced by listing nine prefixes and
diffing them. Its write rules were not a security boundary, because grants are
app-wide and any signed-in user can call the gateway directly.

App authors need to declare tables and then filter, page, relate and change
rows. Each table needs per-row access rules. Every frontend stays hostile, and
no app-written policy or SQL may reach the database.

## Decision

Apps declare **tables** in a new `db` manifest capability. The edge serves
them at `/_api/db/*`.

- **Storage.** Rows are JSONB documents in shared, portal-owned platform
  tables, partitioned by app and env tier. A second table holds unique-value
  reservations. There is no per-app DDL: a schema change is a manifest change.
  The edge validates fields, types and references against the manifest, using
  fixed, parameterised SQL. It adds no dependency and no ORM.
- **Access.** Each table picks one of six named patterns:
  - `private`: authors read and change their own rows.
  - `authored`: everyone reads; authors change their own rows.
  - `shared`: everyone reads and changes.
  - `curated`: everyone reads; a group changes.
  - `team`: a group reads and changes.
  - `inbox`: anyone writes; a group reads.

  The author is stamped from the session by a database trigger. The edge
  enforces the pattern, and Postgres RLS enforces it again under `helix_edge`
  and `helix_dev`.
- **Who can use them.** Only apps with SSO visibility (internal or group).
  Password and public apps have no stable identity per person, so they keep
  the existing scopes.
- **Approval.** `private` and `inbox` tables are baseline. The other patterns
  are elevated and go through the existing classifier, one table per approval.
  A table is approved only if every effective state along the way is valid.
  App creation is classified too, so an elevated table stays pending until an
  admin approves it. A pattern change applies immediately only if, for every
  verb, it narrows who may act.
- **Reading.** A JSON query language is compiled to parameterised SQL. It
  supports equality and range filters, includes along declared references, and
  keyset pages sorted by id, `createdAt` or `updatedAt`. Cursors are signed and
  bound to the app, tier, table, caller and table declaration.
- **Sync.** A `changes()` feed is ordered by transaction id, read only up to
  the snapshot horizon, so a slow commit is never skipped. Deletes leave
  tombstones for 30 days. A cursor older than a purge gets 410 and must resync.
- **Schema change.** Every transaction checks the app's database revision, so
  an edge with a stale declaration never writes under removed fields.
  Required fields are backfilled in steps. A uniqueness change blocked by
  existing duplicates is held, and the portal shows the conflicting rows. The
  app fixes them, and the change then applies by itself.
- **Limits.** `rowsMax` per app and tier is enforced atomically. Writes count
  against `data.writesPerDay`, which a `db` capability requires.
- **Owner side.** The portal can browse, export and delete rows. Owners cannot
  edit rows.

## Consequences

- Relational apps no longer hand-roll keys, packing, sync or write rules. Data
  access is enforced by the platform, not by the app.
- The database does not enforce types or references; the edge does. Range
  filters and field sorts are not indexed, so tables are bounded by `rowsMax`
  and the statement timeout. A load test with a stated p95 target is required
  before building past the first phase.
- This is the largest addition to the edge since auth. It gets a dedicated
  security review, and the RLS role tests must cover every pattern.
- Existing app-data scopes are unchanged and remain the choice for password
  and public apps.
- The API never exposes SQL, so moving a large app to real tables later stays
  possible.

Not yet decided, with proposals in the concerns document:

- Importing existing data.
- Atomic writes across tables.
- Approval on the dev tier.
- Upsert, and renaming a field.
- Erasing data from a removed field, or a departed person's rows.
- What happens to rows when an app is archived.

## Alternatives

- **A Postgres schema per app.** Rejected: DDL on every deploy, dynamic SQL
  against tables discovered at runtime in the trusted path, and grants and
  policies for each schema.
- **Supabase or PostgREST.** Rejected: needs trusted authors for policies and
  exposes SQL to hostile frontends.
- **A database per app (SQLite, or a Postgres database).** Rejected: new
  infrastructure, plus backup and operations for each app, for isolation RLS
  already gives.
- **Rules written by agents as RLS expressions.** Rejected: approving
  arbitrary predicates safely is not realistic.
