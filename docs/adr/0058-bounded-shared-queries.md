# 0058. Fetch shared documents in bounded batches

**Status:** Proposed.

**Related:** ADR-0041 (versions), ADR-0042 (shared grants and listing),
ADR-0054 (route contracts).

## Context

Listing shared keys returns metadata. A client that needs 100 distinct
values still makes 100 GETs, even if it caches every read. Each request
repeats gateway checks, database access and metering. Some clients need
only a few values after comparing listed versions with their cache. Others
need every value under a prefix on first load.

## Decision

Add a read-only `POST /_api/data/shared/query` with two mutually exclusive
request shapes. Ship both modes together. Keep existing GETs, writes and
manifests unchanged.

- For known keys accept `{"keys":["item/1","item/2"]}` with 1–32 distinct valid
  keys. Check each with the shared GET read rule before lookup. Deny the
  whole request with 403 if any key is unauthorized, regardless of existence.
  Return found rows in request order and omit missing keys. A stored JSON
  null still has a row.
- For full reads accept `{"prefix":"item/","limit":32}` with an optional
  `cursor`. Apply the shared list grant to the requested prefix. Reuse its
  literal prefix matching, bytewise key order and exclusive cursor semantics.
  Default and cap the page at 32 rows. Return `nextCursor` only when more
  rows exist. Each page sees its own snapshot.

Both return `rows` containing `key`, `value`, `updatedAt` and the opaque
`version` usable for conditional writes. Keep metadata-only listing cheap
for clients that already cache values.

Use one parameterized data SELECT per request against `app_data`, scoped
to the authenticated app, environment and shared rows under existing RLS.
Use `key = ANY(...)` for batches and the list query with one lookahead row
for pages. The small cap limits materialized values to roughly 2 MiB at
the current 64 KiB write limit, before serialization overhead. Bound request
size and statement time. Keep existing gateway throttling and metering,
including denials. Record duration, returned rows and bytes without keys,
prefixes or values.

## Consequences

No migration or new index is required to implement these reads. Clients
must adopt the endpoint to reduce traffic. A cold read of 100 small documents
takes four prefix requests. Repeated full scans still cost database work.

Before rollout, compare request count, database time, response bytes and
p95 latency against list plus GET under concurrent cold and cached reads.
Test mixed grants, missing keys, partition isolation and page boundaries.

Defer JSON predicates, sorting by value, joins, new scopes and sync feeds.
Measure remaining traffic before adding query operations that scan documents.
