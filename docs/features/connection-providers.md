# Connection providers (OAuth)

> **Related ADRs:** [ADR-0031](../adr/0031-connection-providers-delegated-auth.md) (connection providers and delegated auth) · [ADR-0006](../adr/0006-secret-custody-seam.md) (secret custody) · [ADR-0002](../adr/0002-postgres-role-split-rls.md) (role split + RLS).

The operator-facing half of the OAuth-connections feature: the **provider
catalog** — administrator-configured vendor OAuth registrations — and **My
Connections**, where any signed-in user sees and ends their own consent. The
app-author half (manifest bindings, the connect helper, the error codes) is in
[fetch-proxy.md](./fetch-proxy.md). Custody internals shared with connection
secrets are in [secrets-and-connections.md](./secrets-and-connections.md).

A **provider** is one vendor integration in one environment. A **connection**
is one user's consent to it. Providers are control-plane data: created, edited,
imported, and exported in the portal without redeploying, and distributed to
`helix-egress` over LISTEN/NOTIFY so a cached configuration never outlives the
row (ADR-0031 decision 6). The provider `kind` ships
`rest-delegated` only — other kinds join the enum when they are implemented, so
a kind that cannot serve a call cannot be configured.

## Routes

All under `/api/v1`, bearer-gated through the portal's verifier chain; every
provider route is admin-only and audited.

| Route | Purpose | Notable responses |
| --- | --- | --- |
| `GET /api/v1/providers` | list (metadata only) + the deployment's callback URL | — |
| `POST /api/v1/providers` | create | 409 duplicate ref+env; 422 validation |
| `GET /api/v1/providers/:id` | edit-form source + inspect | 404 unknown |
| `PUT /api/v1/providers/:id` | edit (carries the loaded revision) | 409 stale revision; 409 `confirmation_required` with impact; 422 |
| `DELETE /api/v1/providers/:id` | delete (carries the same acknowledgement) | 200 `already_removed` on repeat; 409 `confirmation_required` |
| `GET /api/v1/providers/:id/impact` | bound apps, connection count, pending attempts | — |
| `GET /api/v1/providers/:id/export` | credential-free JSON download | failure = error, never a partial file |
| `POST /api/v1/providers/import/preview` | parse + validate + collision/diff preview | 400 malformed |
| `POST /api/v1/providers/import` | apply in the chosen mode | same rules as create/edit |

The SPA surfaces are `/admin/providers` (list, env badges + All/Dev/Prod
filter), `/admin/providers/new`, and `/admin/providers/:id` (edit form with the
sensitive-change review panel).

## Provider configuration

A provider row carries: a **ref** (lowercase letters, digits, hyphens — the
secret-name convention, ≤64 chars; the key manifests and the catalogue use),
a display name, the **environment**, the vendor's authorize and token
endpoints, the OAuth client ID, client authentication method, optional client secret,
the requested permissions,
the API destinations, and the **token placement** — how the user's delegated
access token is presented to the vendor's API: `Authorization: Bearer` (the
default) or one explicitly named header. Query-string tokens and signing
recipes are not representable for a delegated user token.

`ref`, `kind`, and `env` are identity — fixed at create. Everything else is
editable.

**Client credentials are write-only.** They cross the API boundary in plaintext
only on create, on an edit that supplies them, and on an import apply; the
portal seals them onto the row through the `SecretStore` (kv-connections — the
portal seals, egress opens, the edge has no grant). No read, no list, and no
export ever returns them: the metadata response shape structurally omits the
credential fields, so "not returned" cannot drift into "returned empty".

**Revision and stale saves.** Every sensitive mutation advances the row's
`revision` — one field serving three consumers: admin concurrency, the egress
cache, and consent staleness. An edit submits the revision it
loaded; if the row moved on, the save is rejected with a 409 and the form keeps
the draft — reload, review the current settings, confirm again. Two concurrent
credential rotations arbitrate the same way: the loser's sealed material is
released, not stranded.

**The fixed callback URL.** The providers list shows the deployment's single
OAuth callback — `https://auth.<apps base>/connections/callback` — with a copy
button and the instruction to register that exact value with the vendor. The
portal derives it at runtime from the apps base by the reserved-subdomain
convention; it is never a build-time variable, and one value serves every
provider (ADR-0031 decision 10).

## JSON import / export

The text backstop is the JSON document, round-tripped through one shared
schema — there is no second format and no in-portal free-text editor.

**Export** re-reads the current configuration and produces
`{version: 1, provider: {…}}`: ref, display name, kind, endpoints, requested
permissions, API destinations, token placement, and client authentication. It carries **no client
credentials, no tokens, no secret references, and no environment** — it can be
committed, shared, and re-imported elsewhere safely. A failed read surfaces as
an export failure; a partial file is never offered. Repeating an export
changes nothing.

**Import** never applies blind. The file is parsed and validated against the
same schema the form uses, and the preview panel shows either the blocking
validation errors or the parsed fields plus an explicit mode:

- **Create a new provider** — choose the environment and enter the client ID at apply. Enter a secret for confidential methods. An existing ref+env
  collision is surfaced in the preview; it never becomes an implicit update.
- **Update an existing provider** — name the target explicitly; a name
  collision never silently selects one. The preview shows the per-field diff
  against the target's current values, flags the sensitive fields among them
  (by the same comparison the apply path's confirmation gate runs), and offers
  an optional client-secret replace (blank preserves the existing credential).

Apply reports created/updated or a distinguishable failure; a rejected import
leaves the provider unchanged; a lost apply response is outcome-not-confirmed —
refresh and review before importing again.

## Edits and deletion: impact, confirmation, invalidation

A **sensitive field set** is fixed once in `@azx-pbc/shared` and consumed
identically by the edit route, the import path, and the invalidation
transaction: client identity, authorize/token endpoints, requested permissions,
API destinations, and token placement. Changing the display name or rotating
the client secret is **not** sensitive — both preserve connections and
approvals. (Client-secret rotation is "supply a new value"; the sealed material
is never read back, so blank means keep.)

A sensitive delta submitted without an explicit invalidation acknowledgement is
rejected **409 `confirmation_required`**, carrying the impact payload — the
apps bound to the provider, the number of live user connections, and the number
of pending consent attempts. Nothing is applied and nothing is sealed before
the confirmation. The SPA renders the same counts in a review panel above a
field diff, with the warning sentence: existing connections and pending consent
attempts become invalid, and affected apps need approval again; Helix does not
create reapproval requests for them.

On confirm, one all-or-nothing transaction applies the settings write with the
revision bump, invalidates the affected user connections, kills the pending
consent attempts, and records the audit row. An interrupted edit leaves
everything exactly as it was.

What invalidation means downstream:

- The invalidated connections stop resolving — the next delegated call answers
  `connection_required`, and the provider-bound origin reads as blocked (503
  `provider_unavailable` when the provider row itself is the thing that moved).
  The full error table is in [fetch-proxy.md](./fetch-proxy.md).
- Affected apps' manifest bindings stop being effective. The Capabilities tab
  shows a **Reapproval needed** badge per bound origin.
- Pending consent popups die at their next step.

**Deletion** is always invalidating, so its confirmation is never optional.
A repeated delete of an already-removed provider answers `already_removed`,
keyed by the provider's surrogate id — it can never touch a replacement
provider recreated under the same ref. Recreating a provider with the same ref
restores nothing: old approvals and old consent stay gone. The removed row's
sealed credentials are released after the row is gone; a failed release is
reported (`provider.destroy_failed` audit event + error log) and never
un-deletes the row.

## Reapproval is owner-requested

After a sensitive edit or a deletion, nothing re-approves automatically. The
app owner resubmits by saving the manifest again: a save that still declares a
binding whose stamps have all gone stale **re-elevates it** — the write-gate
files it as a fresh, re-stamped (against the provider's current revision)
high-risk add even though the value is unchanged, because the classifier's
value-diff can no longer see it. An administrator approves the re-add like a
first grant, and the binding is effective again. An approval filed against a
provider configuration that changed after filing is rejected with a conflict
and must be resubmitted. There is no auto-reapproval queue — a privilege grant
is re-granted by a person, on request.

## Environments

Providers are env-partitioned end to end. `env` is chosen explicitly at create
and immutable after; the same ref may exist once per environment. Dev-tier
connections resolve only dev-tier providers and key to the dev caller's
developer identity; prod resolves only prod connections for signed-in
principals. A provider never moves between environments — configure each tier
deliberately. The catalogue exposes raw env-pinned rows
(`GET /api/v1/capabilities` → `fetch.providers`), so an app author sees exactly
what each tier can bind.

## Registering a vendor (Asana) — prerequisites and process

Helix does not own the OAuth client. Each deployment registers its own client
with the vendor out-of-band — a Helix-held client secret would let every
customer deployment impersonate the platform against every other customer's
tenant (ADR-0031 decision 11). The process, prerequisites only:

1. **Register the OAuth client with the vendor** (here: Asana's developer
   console — self-serve; registration programmes change, so re-verify against
   the vendor's current docs).
2. **Register the fixed callback URL** — the exact value shown on the
   providers list page. Several vendors require exact-match redirect URIs;
   one stable value means every provider pastes the same string.
3. **Enter the client ID and select the authentication method** on the provider
   form. Enter the client secret for confidential methods.
4. **Check organization-level app allowlisting.** Some vendors' enterprise
   plans let an organization allowlist integrations. Where that is on and the
   platform's app is not pre-approved, *every* user hits a consent wall —
   allowlisting is a deliberate onboarding step, not a per-user follow-up.
5. **Configure the requested permissions and API destinations** on the form;
   consent grants exactly the configured permissions, and the connect-time
   gate refuses an incomplete grant.

The vendor-specific observed behavior from the live deployment exercise (the
deployment-acceptance record) lives in
[`docs/runbooks/asana-deployment-acceptance.md`](../runbooks/asana-deployment-acceptance.md) —
pending until performed; this doc carries the process, not the observations.

## What disconnection does — and does not do

Disconnecting (in My Connections) ends **Helix access**: the row is invalidated
in one transaction — the retirement ledger mark commits with the status flip —
so resolution and renewal refuse immediately, including through another running
instance, and pending consent attempts for that connection die.

It does **not** reach the vendor. Dispatched vendor operations already in
flight may finish, and the vendor-side authorization itself remains — remove
the grant at the vendor if you want it gone. The confirmation dialog states
both, and names the apps sharing the connection in that environment.

Retired material is destroyed by the egress sweep within the recovery bound
(15 minutes). A failed destroy is visible on the
retirement metric and in a warn log, and is retried without manual
intervention. Cleanup never touches a current connection's material.

## Consent is bound to the user and browser who started it

A connection is saved only when the browser that completes the vendor's
consent has proved on the auth host that it belongs to the same principal who
started the attempt (ADR-0031, 2026-12-24 amendment). Production and dev
journeys share one entry
page on the auth host, `GET /connections/consent/start?nonce=…`:

1. The app's Connect control opens `GET /_api/connections/:ref/start` (prod)
   or calls the dev tier's start POST. Both routes run their pre-vendor gates
   and write the pending attempt. Prod answers `302` to the auth host's consent
   entry with a single-use `nonce`; dev returns that entry URL as `popupUrl`.
   Neither response goes directly to the vendor or exposes `state` to the app.
2. The entry page proves identity through the platform's OIDC client (the same
   Entra registration and `/callback` redirect URI the login flow uses). Only
   after the principal is known does the browser receive the vendor redirect.
3. On a successful bind the browser receives a per-attempt `__Host-` binding
   cookie (HttpOnly, Secure, SameSite=Lax, five-minute lifetime) and is
   redirected to the vendor's consent screen. The attempt row stores only the
   cookie value's SHA-256 hash.
4. The vendor redirects to `https://auth.<base>/connections/callback`. The
   edge forwards the cookie's value as the proof on the internal,
   token-protected call, and the portal claims the attempt only when that
   proof's hash matches the one stored on the attempt at bind time. Only then
   is the vendor code exchanged and the connection saved.

A callback for a pending attempt that arrives without a matching proof
destroys the attempt and renders a fixed refusal page: no code is exchanged
and no connection row is saved. A bind refused at the entry (the wrong account
was signed in) offers a "use a different account" retry that returns to the
entry with `prompt=select_account`. There is no compatibility path that
completes an attempt without the proof.

If an identity provider's `Cross-Origin-Opener-Policy` severs `window.opener`,
the flow still ends correctly and the connect helper is unchanged: success is
still found by the status polling described below, a severed popup's denial or
error reads as `cancelled`, and returning focus to the app mid-consent may
cancel the attempt. Every one of those ends fail-closed: a cancelled attempt
never exchanges a code or saves a connection, and the user can simply start
again.

## Consent popups across cross-origin boundaries

A consent popup can cross an identity provider that sends
`Cross-Origin-Opener-Policy: same-origin`. That policy severs `window.opener`
and makes `popup.closed` read `true` while the popup is still open, so a
closed-popup signal alone is not evidence the user cancelled. The
`window.helix.connect()` helper therefore tracks opener focus and visibility
and, starting when the opener loses focus or the popup reports closed, checks
the session-gated `GET /_api/connections/:ref/status` route about every 1.5 s
within the existing five-minute attempt TTL, rechecking immediately when focus
returns or the document becomes visible. Only a server-reported live
connection resolves `connected` and retires this call's own attempt; a verified
completion message still settles immediately.

The helper reports `cancelled` only after the popup reports closed, the opener
lost and regained focus, and a ~300 ms settle check still reports
`not_connected`, and if focus state is uncertain it waits for recovery or the
timeout rather than cancelling. Concurrent connect calls share opener focus
signals: on a focus return at most one popup cancellation is acknowledged per
focus generation, so a still-open COOP-severed sibling popup is never cancelled
prematurely. Additional concurrently closed popups remain pending and can still
recover to `connected` or receive a completion message. A later focus generation
can attribute one additional cancellation; without one, if a sibling is still
close/focus/settle-eligible when the existing five-minute attempt timeout
arrives, it settles `cancelled` there with its own acknowledgement rather than
risking a premature destructive cancel of a still-open COOP-severed popup. On
that severed path a vendor denial or error cannot deliver a completion message
and is reported as `cancelled`; that collapse is the accepted v1 trade-off, so
treat `cancelled` as "not connected". The status route's own contract is in
[fetch-proxy.md](./fetch-proxy.md#the-connection-status-check).

## My Connections

`/connections` — a Workspace nav item, available to every signed-in principal,
is the one user-scoped portal surface. One card per connection: provider
display name and environment badge, connected date, granted permissions as
badges, a status line — **Connected** or **Reconnect needed** — and
**Disconnect**.

The status is Helix's own row state. It never claims to have verified the
vendor-side grant, and the page shows no vendor profile. Apps ask the same
question about their own users through the app-facing status read
(`GET /_api/connections/:ref/status` — [fetch-proxy.md](./fetch-proxy.md)),
which shares this posture and this collapse of unhealthy states.

Disconnect asks for confirmation (the sharing apps, the two limits above), then
stops Helix access as described above. Repeating a disconnect of an
already-removed connection answers "Already removed" and cannot affect a newer
connection re-established afterwards. A lost response is shown as outcome not
confirmed — refresh My Connections and confirm again; nothing auto-resubmits.
The list refreshes on page entry, after actions, on explicit Refresh, and every
30 seconds while the page is visible (paused while hidden, refreshed on
return).

## Key files

- `apps/portal/src/routes/providers.ts` — provider CRUD, export/import, the impact route, and the invalidation transaction.
- `apps/portal/src/routes/connectionsInternal.ts`: the internal consult, cancel, bind, and connection-status routes (edge→portal, internal JWT).
- `apps/edge/src/routing/connectionStatus.ts` — the app-facing status read (prod); the dev twin is `apps/edge/src/devGateway/connectionStatus.ts`.
- `apps/portal/src/routes/connectionsMine.ts` — My Connections' list + disconnect (principal-scoped).
- `apps/portal/src/connections/completion.ts` — the callback's CAS/upsert save and the `connection.connected` audit event.
- `packages/shared/src/providers.ts` — the one provider schema set: editable fields, sensitive-field list, import/export document, impact + confirmation payloads.
- `apps/egress/src/providerCache.ts`, `apps/egress/src/providerListener.ts` — the revision-keyed egress cache and its LISTEN client.

## Planned / not yet built

- **`mcp-remote` and `rest-tenant-key` provider kinds** — ADR-0031 phases 5–6;
  the tenant-key allowlist also waits on per-app RBAC (`TODO.md`).
- **A per-user vendor profile retrieval** — non-goal; My Connections shows
  Helix's own metadata only.
- **Automatic reapproval queues, provider moves between environments, and
  whole-catalog import** — all explicit non-goals.
- **An in-portal free-text editor** — deferred until the schema is big enough
  to want one; import/export is the text backstop.

### Delegated client authentication

Choose the token endpoint authentication method from the vendor's registration.
Existing providers use `client_secret_post`. Choose `client_secret_basic` for
HTTP Basic or `none` for a public client. Public clients use PKCE and require
only a client ID. Both authorization code exchange and refresh use the selected
method.

Changing the method invalidates existing user connections and pending consent
attempts. Affected apps need approval again. Switching to a public client
retires the stored secret.
