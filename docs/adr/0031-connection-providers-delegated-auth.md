# 0031. Connection providers: MCP-first delegated auth, tenant-key as fallback

**Status:** Accepted (2026-09-25, proposed 2026-07-29). Phases 1 through 4 are implemented; see the 2026-09-25 amendment below for the deviations implementation carries, and the 2026-08-04 amendment note above for what this ADR does and does not own. Phases 5 through 7 remain future work. The app-facing connection-status read (2026-09-28 amendment) is implemented. The 2026-11-10 amendment is implemented through secret-backed connections; see [the feature reference](../features/secrets-and-connections.md#service-account-oauth). The 2026-12-24 amendment (consent bound to the initiating user's browser) is implemented.
**Related:** ADR [0006](0006-secret-custody-seam.md) (`SecretStore` custody — the seam per-user tokens reuse), [0005](0005-ssrf-egress-controls.md) (SSRF + secret injection — the outbound mechanism), [0013](0013-egress-trust-model.md) (egress trust model — the attested instruction this extends), [0002](0002-postgres-role-split-rls.md) (role split — why `helix_edge` still cannot read a token), [0007](0007-portal-authz-v0.md) (portal authz v0 — **blocks** the group-policy half), [0016](0016-capability-manifest-approval-classifier.md) (approval classifier — catalog edits ride it), [0014](0014-same-origin-api-gateway.md) (same-origin gateway), [0017](0017-registry-listen-notify-projection.md) (LISTEN/NOTIFY projection — the no-redeploy mechanism), [0028](0028-deployment-model-customer-deployed.md) (customer-deployed — why registration is per-deployment), [0021](0021-metering-ledger.md) (metering — where "who used what" is already answered). **Design:** `docs/design/secrets-and-connections.md` §10 q2 and `docs/design/fetch-proxy.md` §10 q2 both defer "injection recipes beyond the three"; this ADR answers them and supersedes that deferral.

> **Amendment (2026-08-04) — a stateless derived recipe landed ahead of this ADR, and is independent of it.**
> The Related line below claims this ADR supersedes the design docs' "injection recipes beyond the three" deferral. That over-reaches, and while this ADR is still **Proposed** and unimplemented it would read as though *all* recipe evolution must wait for the provider catalog. It does not. A fourth recipe — **`hmac-timestamp`** (secrets design §2.1) — has shipped: a credential derived per request from the key and the clock, with no token cache, no second network hop, and no request context.
>
> The line the design docs now draw is **stateless vs. stateful**, not static vs. dynamic. Stateless derivations are sibling kinds in code, reviewed with tests, and cost a pure function plus a schema variant. What this ADR actually owns is the **stateful and delegated** half: per-user OAuth, refresh-token custody, and the authorization question of who may use which provider. Those are untouched by the above, and remain the reason this ADR exists.

## Amendment (2026-09-25) — Accepted, with the accumulated implementation amendments

Implemented through phases 1–4 of the Phasing section: the catalog as Postgres
data with admin CRUD + import/export, the per-user connection substrate, and
one `rest-delegated` provider (Asana in the deployment, a fixture vendor in CI)
end to end. The decision letters below were amended as the operator ratified
during that implementation work. They are restated here because this ADR is
where a reader checks what the decision actually says now.

1. **The connect UX is a platform popup, not an in-page shim interstitial**
   (decision 8). The platform renders the consent flow in a popup window —
   pre-vendor gates, terminal pages, and the completion page — and the
   documented `window.helix.connect` helper *opens* it. No UI is injected into
   app documents.
2. **Egress gains seal-and-persist for refresh** (decision 7's custody split).
   The portal seals at connect; egress seals rotated material at renewal.
   Both ride the same `SecretStore` seam and the same egress-only read
   posture.
3. **Catalog writes are admin-direct and audited; the privilege change rides
   the approval queue** (decision 5). Adding an origin or a provider
   binding to a manifest is still classified high-risk; editing the catalog
   row itself is an admin write, not an approval request.
4. **Two editors means form + import/export** (decision 4). The JSON
   export/import document *is* the text backstop — no raw-YAML editor, no
   second editor surface to keep parse-compatible.
5. **A fifth deviation from the design session:** the connect helper ships
   inside the opt-in, first-class shim capability (`capabilities.shim:
   {fetch, connect}`, with `fetch.shim` accepted as a legacy alias normalized
   on parse) rather than being injected for every provider-bound app. The
   platform does not inject JavaScript unbidden; opting in is a manifest
   grant.
6. **The pending-flow row is written by the control plane, not the edge.**
   A start consult over one internal edge→portal seam
   is what the edge calls; the edge gains **zero** new database grants.
7. **Egress is the sole sealer, opener, and destroyer of user-delegated token
   material.** The portal never handles plaintext
   delegated tokens; it seals only provider client credentials.
8. **Client credentials live as sealed material on the env-partitioned
   provider row**, not in env-agnostic platform-scoped `app_secrets` rows
   (decision 9's storage letter narrowed). Env binding is
   structural — row env + env-literal RLS — not resolver discipline. The
   platform-scoped `app_secrets` path stays exactly as it is (LLM keys); no
   provider credential may route through it.
9. **The OAuth client's network leg rides the mechanism plane** (decision
   10's letter narrowed). The fixed callback, the control-plane
   client registration, and control-plane orchestration all hold; but every
   server-side vendor OAuth call — code exchange and refresh — originates in
   `helix-egress`, so the portal never makes a vendor call and provider
   onboarding stays purely runtime.
10. **The manifest binding widens by a strict-parsed `provider` sibling, not
    by widening `connection` in place** (decision 1's binding-widening letter
    narrowed). The instruction and manifest origin schemas
    became **strict** at the same time, so a future widening fails closed at
    an older plane instead of being silently stripped. Roll order is
    consumers-before-producers: egress, then portal, then edge — a
    deployment discipline recorded in the runbook
    ([connection-provider-rollout](../runbooks/connection-provider-rollout.md)).
11. **"Readable only by `helix_egress`" takes ADR-0006's precise form**
    (decision 7's letter narrowed): egress alone opens and
    destroys delegated material, while the portal reads and writes the rows
    (list, revoke, callback CAS, invalidation) without plaintext access. The
    edge has no grant on any of the three new tables.
12. **Connect-race losers retire through the in-row ledger and the egress
    sweep, not a portal-side release.** Within the 15-minute bound the losing attempt's sealed material is
    destroyed — the portal cannot destroy delegated material, so the
    observable contract ("no orphans") is met by the sweep rather than a
    synchronous release.
13. **A resubmit re-stamps a stale binding** (the recovery path,
    made mechanical). A sensitive edit's revision bump stale-dates every
    approved binding for that ref, and the classifier's value-diff cannot see
    an unchanged origin to re-file it — so the write-gate itself re-elevates
    any still-requested binding whose approved stamps are all stale, filing it
    as a fresh stamped add for admin approval. The recovery for the
    "Reapproval needed" badge is the save the badge already asks for; a
    binding whose stamps are current still classifies as nothing (a resave
    stays a no-op), and a removed binding is never re-elevated. The shared
    classifier stays stamp-blind — staleness is approval domain, read from
    `approval_requests` inside the gate's transaction.

Decision 6's LISTEN/NOTIFY letter is unchanged; one consequence is fixed by
implementation: egress is the **only** listener of the provider-change channel
— the edge holds no provider configuration at all. The
deferred cache-sizing re-check (decision 16's residual) and the
seal→write retirement residual are tracked in [`TODO.md`](../../TODO.md).

## Amendment (2026-09-28) — the app-facing connection-status read

Apps could only learn whether a user held a working connection by failing a
real provider-bound call (`403 connection_required`) or by calling
`window.helix.connect` and reading `already_connected` — both fine postures
(the former remains the authoritative answer at call time), but neither shapes
a UI: the first costs a real egress round-trip and a ledger row, the second
needs a user gesture and a popup. This amendment adds a read-only check:
`GET /_api/connections/:ref/status` on the app host (prod, session cookie) and
`GET /:slug/_api/connections/:ref/status` (dev tier, bearer + Origin
allowlist), forwarding over a new internal portal route
(`POST /internal/connections/status`) on the same internal-JWT seam the
consult and cancel ride.

1. **The answer is the row state the next delegated call would act on, and
   nothing more.** Three words: `connected` (a `live` row — a dead token still
   reads connected, because renewal runs invisibly at call time),
   `not_connected` (every unhealthy state collapsed, indistinguishably — never
   connected, reconnect-needed, invalidated, dead token — because the remedy
   is the same Connect control and the delegated-call error table already
   refuses to distinguish them), and `not_available` (a consult gate would
   refuse: unknown app, binding not effective, provider missing in the
   caller's tier). It is Helix's own row state — never a verified vendor-side
   grant, the same honesty My Connections holds; no vendor is contacted.
2. **Anti-reconnaissance: the binding must be effective.** A status read
   answers only for a provider the asking app's effective manifest binds
   (approved stamps matching the row's revision — the consult's own gates).
   An app cannot probe whether its users hold connections to providers it
   does not use, and `not_available` deliberately does not distinguish which
   gate refused.
3. **The edge gains zero new database grants** (amendment 6's rule holds).
   The status decision is the portal's `connectionStatus()` — the consult's
   gates 1–4 with no attempt write, no custody open, no nonce, and no write of
   any kind. Read-only means the read is safe on page load and can never
   create consent-flow state.
4. **A read, not a navigation.** Unlike the start route there is no
   same-origin navigation guard and no CSRF check: the status route is a
   `GET` JSON read for page script with the `/_api/me` posture — session-gated
    (`usableSession`: pseudonyms and anonymous visitors are refused `401`;
    a refresh-due session stays usable), `no-store`, and the
   response body is the status word and nothing else. The dev tier is a GET
   (no popup exists in this flow, so no token-in-URL concern) behind the same
   resolver gate as the dev start POST.
5. **Telemetry** rides the existing `helix.consent.operations` counter with a
   seventh operation value (`status`) and three spans
   (`helix.consent.status` / `.status.edge` / `.status.dev`), outcome
   vocabularies bounded in `@azx-pbc/shared/telemetry`, with the identity
   never a dimension or attribute.

## Context

A connection today is a manifest binding — `capabilities.fetch.origins[].connection` names a sealed secret, and `helix-egress` resolves and injects it on the outbound hop (ADR [0005](0005-ssrf-egress-controls.md)/[0006](0006-secret-custody-seam.md)). The injection recipes are all **static credential** shapes: `header-bearer`, `header`, `query`. OAuth was explicitly deferred twice (design §10 q2 in both documents).

Three requirements arrived together and turn out to have one answer:

1. **Pluggable connected services** — adding a service should not be bespoke manifest editing, and the operator wants to edit the definition **in a UI without redeploying infra**, with import/export of the underlying format and direct text editing as a backstop.
2. **Access controls on who can use what.**
3. **The supported APIs and their docs discoverable by an agent via MCP / remote MCP.**

Two findings shape the decision.

**Finding 1 — the authorization asymmetry.** If a provider supports per-user delegated auth, the provider enforces access and Helix carries no policy. If it does not, Helix becomes the authorization authority for that provider's data — for Ashby that means reimplementing recruiting permissions in a manifest, where every gap is a candidate-PII disclosure. The consequence asymmetry, not the probability, settles the preference: **prefer delegation wherever it is on offer.**

**Finding 2 — for several target services the MCP surface delegates and the REST surface does not.** From a 2026-07-29 vendor survey:

| Service | REST auth | MCP auth | Kind |
| --- | --- | --- | --- |
| **Ashby** | Basic auth, **workspace** API key, coarse per-module read/write | `mcp.ashbyhq.com/mcp/v1` — per-user OAuth, scoped to that user's Ashby permissions | `mcp-remote` (REST would be `rest-tenant-key`) |
| **Asana** | OAuth2 (self-serve registration, refresh tokens) or PAT | `mcp.asana.com/v2/mcp` — OAuth2, per-user permissions, **no** dynamic client registration | `mcp-remote` |
| **Harvest** | OAuth2 (self-serve) or PAT + `Harvest-Account-Id` | none | `rest-delegated` |
| **Forecast** | same Harvest ID OAuth app (select both products at registration) | none | `rest-delegated` |
| **GitHub** | GitHub App user access tokens (fine-grained) — preferred over OAuth Apps | `api.githubcopilot.com/mcp/` — OAuth | `mcp-remote` |
| **Fathom** | `X-Api-Key`, **per-user** keys, 60 req/min | community only; official unclear | `rest-delegated` (manual acquisition) |
| **Clarify** | `Authorization: api-key`, **per-workspace, admin-only**; OAuth "for partners" | exists, appears API-key-based | `rest-tenant-key` |

So the highest-risk integration on the list moves from "Helix must implement recruiting permissions" to "Ashby enforces it" purely by choosing MCP over REST. That reframes requirement 3: **MCP is not a discoverability layer bolted on top of the connection story — for a majority of these providers it *is* the connection story**, and it satisfies requirements 1–3 at once.

**A third constraint rules out the cheap path.** Apps on this platform will be used by non-technical internal staff. "Mint a PAT and paste it into Helix" is not viable as a user-facing flow, and it is also a *security* regression: PATs on these services are typically unscoped and non-expiring, so it amounts to collecting maximally-privileged permanent credentials from people not equipped to evaluate that. OAuth is both the better UX (the "Sign in with Google" pattern users already know) and the better posture. PAT entry survives only as a developer bootstrap path.

## Decision

Introduce a **connection provider catalog** as first-class control-plane data, with three provider kinds, and prefer delegated auth wherever the vendor offers it.

1. **Three provider kinds, one catalog object.** The `kind` determines how credentials are acquired and **who enforces access**:
   - **`mcp-remote`** — a hosted MCP server, per-user OAuth. The vendor enforces access. Tool and documentation discovery is intrinsic.
   - **`rest-delegated`** — REST behind per-user OAuth (or, degraded, a per-user key). The vendor still enforces access.
   - **`rest-tenant-key`** — one workspace/tenant credential. **Helix must carry policy** (decision 11).

   The manifest binding widens from `connection: <secretName>` to a provider reference carrying the kind, so an app author names a provider rather than a credential.

2. **MCP-first where available.** When a vendor's MCP server delegates per-user, prefer it over that vendor's REST API. It collapses three problems into one mechanism: delegated authorization, agent-facing discoverability, and one auth pattern instead of two.

3. **The catalog is Postgres data; the text format is a projection, not the source of truth.** A Caddyfile-style config file is the wrong shape here: catalog entries are referenced by grants, manifest bindings, approval rows, and audit rows in `gateway_calls`, so they need stable IDs and foreign keys, and they change on a different clock than infra.

4. **One zod schema, two editors, one write path.** The schema lives in `@azx-pbc/shared` (convention: zod at every boundary). The structured form and the raw-YAML backstop both parse → validate → `PUT` the same route, so the raw editor can never express what the form cannot. Precedent: `CapabilitiesTab.tsx:497` already renders a read-only `manifest.yaml` beside a structured form; this makes that pattern editable. Import/export falls out of round-tripping the same schema.

5. **Catalog edits ride the approval write-gate** (`classifyChange`, ADR [0016](0016-capability-manifest-approval-classifier.md)). Adding an origin, widening allowed paths, or changing an injection recipe is a privilege change, not a UI save.

6. **Catalog invalidation over LISTEN/NOTIFY** (ADR [0017](0017-registry-listen-notify-projection.md) pattern), because egress will cache resolved provider config. This is what actually delivers the "edit in a UI without redeploying infra" requirement; without it the requirement is unmet regardless of where the data lives.

7. **Per-user credentials are keyed `(userOid, providerId)` — not per app.** A new sealed table (`user_connections`: access material, refresh material, `expiresAt`, granted scopes, `grantedAt`), sealed via the existing `SecretStore` seam and readable **only** by `helix_egress`, exactly as `app_secrets` is (ADR [0002](0002-postgres-role-split-rls.md)/[0006](0006-secret-custody-seam.md)). Consequence worth stating: a user connects a provider **once, platform-wide**, and every app granted that provider reuses it. The friction is one action per person per provider for the lifetime of the platform, not one per app.

8. **`connection_required` is a structured error, and the shim owns the connect UX.** A missing connection must not surface as a bare 403. Egress/edge return a distinguishable code plus provider metadata; the already-injected fetch shim (`apps/edge/src/serving/shim.ts`, opt-in via `capabilities.fetch.shim`) renders a **platform-provided** connect interstitial, runs the flow, and retries the original call. This is the difference between one correct implementation and N vibe-coded apps each reinventing it badly — and it is the strongest argument yet for the shim's existence.

9. **OAuth client credentials are `platform`-scoped secrets.** That scope already exists in `SecretScopeSchema` for the LLM key. An admin pastes `client_id`/`client_secret` into the catalog UI after the out-of-band vendor registration. No env var, no deploy.

10. **One fixed callback URL for every provider**, disambiguated by `state`: `https://auth.<base>/connections/callback`. Several vendors require exact-match redirect URIs, so a single stable value means each new registration pastes the same string. **The OAuth client and callback live on the control plane, not the edge** — OAuth client code has no business in the dependency-minimal trusted path (ADR [0003](0003-dependency-minimal-edge.md)).

11. **Registration is per-deployment, not Helix-owned.** Same argument as ADR [0030](0030-repo-backed-apps-pull-attested-artifacts.md) decision 9: under ADR [0028](0028-deployment-model-customer-deployed.md) a Helix-owned OAuth client would require shipping its `client_secret` into every customer deployment, letting each customer's Helix impersonate the platform against every other customer's tenant. Each deployment registers its own apps. This is a real onboarding cost and it is not avoidable.

12. **`rest-tenant-key` providers get a coarse allowlist over `(method, path, caller groups)`, deny-by-default.** Enforced twice: the edge decides and stamps the decision into the attested instruction — which already binds `method` + `path` (ADR [0013](0013-egress-trust-model.md) step 2) — and egress re-checks independently. `groups` already rides the session into `apps/edge/src/auth/gate.ts:50,85`, so the enforcement point exists.

13. **Explicit non-goal: row-level authorization.** The decision-12 allowlist is path-level. It expresses "recruiting may list candidates"; it cannot express "Kyle sees only candidates for reqs he owns," and no catalog schema fixes that because the vendor's API will not partition it. The governing rule: **for tenant-key providers, only expose endpoints where path-level granularity is sufficient.** An endpoint needing row-level rules does not go in the catalog — it goes behind a purpose-built app with its own logic, or it is not exposed. This line is what prevents slowly reimplementing a vendor's permission model badly.

14. **No response-body filtering, ever.** Allow or deny the call; never rewrite the answer. Filtering fields out of responses means owning a security-critical transformation per endpoint per API version that fails silently when the vendor adds a field.

15. **Token refresh is single-flight per `(userOid, providerId)`.** Vendors that rotate refresh tokens invalidate the old one on use, so two concurrent refreshes race and one loses the token permanently. The new token must be stored atomically.

16. **Two hard prerequisites, not follow-ups.**
    - ✅ **Cleared 2026-07-30 — the prod Key Vault `SecretStore` is wired.** The requirement stands as written: the dev AES-GCM envelope is hygiene, not a boundary, and a refresh token is *standing access*, not a rotatable string — this stores N users × M providers of them, so per-user tokens could not ship on the dev envelope. `KeyVaultSecretStore` is implemented (`packages/secret-store/src/keyvault.ts`, b5c0c19) with a bounded timeout/retry budget and a version-pinned plaintext cache, and hardened under dual review (a69b1e6); see the [ADR-0006 amendment](0006-secret-custody-seam.md) §§4–5 for the full reasoning. **Verified against a live Key Vault in the deployment (2026-07-30)** — seal and open both run through a real vault under real managed identities, so this is no longer a code-complete-but-unproven prerequisite. Three residuals this decision carries forward:
      - `destroy()` is a *soft* delete under purge protection (90-day retention), which matters more for a revoked user token than for a rotatable API key. Revoking a connection stops it being served; it does not erase it.
      - Decision 15's atomic store-on-refresh must follow the pattern the amendment's §4b now establishes rather than the best-effort `destroy().catch(() => {})` that preceded it: a `release()` rollback on every seal→write path, and a **compare-and-swap** on the row so a lost race is a `409` instead of a silently orphaned vault entry. Refresh-token rotation is exactly the concurrent seal-then-write shape the CAS exists for, so `user_connections` should adopt it from its first commit, not retrofit it.
      - The **egress plaintext cache is per-`(name, version)` and process-local**, sized for tens of app secrets. N users × M providers changes that arithmetic; re-check `cacheMax`/TTL against the real key cardinality before phase 3 ships, and see the open dwell-policy item in [`TODO.md`](../../TODO.md).
    - **ADR [0007](0007-portal-authz-v0.md) must be resolved** before decision 12. **Half-cleared:** the `authenticated == authorized` BOLA gap is closed by the `ownsApp` owner-or-admin gate (issue #9), so an authenticated principal can no longer mutate another app's secrets. What decision 12 actually needs is still open — **per-app RBAC (owner/editor/viewer) remains the `PreviewBadge` stub**, and "which callers may use which provider endpoints" is not expressible against an owner-or-admin binary.

## Consequences

- **The flat-key RBAC problem shrinks to one provider.** Ashby, Asana, and GitHub move to delegated auth via MCP; Harvest, Forecast, and Fathom are per-user on the REST path. **Clarify is the only true `rest-tenant-key` service on the list.** Building the decision-12 allowlist engine as general infrastructure for one provider is premature — defer it until Clarify (or a second tenant-key provider) is actually in scope.
- **Registration burden is smaller than feared, and it is not a review process.** Asana, Harvest, and GitHub are all self-serve with no approval for internal use; only app-directory/marketplace *listing* is reviewed, and that is never needed. One Harvest ID OAuth app covers both Harvest and Forecast, so **3 registrations cover 4 services.**
- **The `SecretStore` seam absorbs per-user tokens with no new custody mechanism** — same `seal`/`open`/`destroy`, same `helix_egress`-only read, same "edge RCE cannot dump a credential" property. What is new is quantity and value, which is what made decision 16 non-negotiable. That the Key Vault impl swapped in behind the seam with the portal and egress call sites untouched is the seam paying for itself, and the evidence that `user_connections` can reuse it rather than invent custody.
- **`gateway_calls` already answers "who used what"** (ADR [0021](0021-metering-ledger.md)), so the audit half of requirement 2 needs no new machinery.
- **The MCP surface becomes a second protocol in the egress path.** Today egress speaks HTTP request/response. An MCP client (streamable HTTP, session semantics, tool listing) is genuinely new surface, and it lands in the *mechanism* plane where the credentials are. Weigh against ADR [0003](0003-dependency-minimal-edge.md) — the edge stays untouched, but "dependency-minimal" reasoning should extend to egress by degree.
- **A vendor's MCP token may not be reusable for its REST API.** Asana states plainly that tokens issued for MCP apps only work with the MCP server. Supporting both surfaces for one vendor therefore means two registrations and two token sets in `user_connections` — the data model must not assume one token per `(user, provider)` pair.
- **The catalog UI cannot be fully self-service.** Every OAuth provider requires an out-of-band vendor-side registration before an admin can paste credentials, and Asana's V2 MCP explicitly does not support dynamic client registration. The no-redeploy requirement is met; a no-human-steps requirement is not achievable.
- **Org-level app allowlisting is a deployment prerequisite.** Asana Enterprise plans can allowlist integrations with admin approve/block, and the authorize endpoint requires the app be available in the user's workspace. If that is on and Helix is not pre-approved, *every* user hits a confusing wall. Must be a deliberate onboarding step.
- **Inbound MCP (Helix as a remote MCP server) is not decided here.** It is the natural sibling — and notably it is where dynamic client registration *does* earn its keep, unlike the outbound direction — but it is a separate surface with its own authz story. Out of scope; see Open questions.

## Threat model (extends architecture §10)

| Threat | Mitigation |
| --- | --- |
| Compromised edge dumps third-party credentials | No grant on `app_secrets` or `user_connections`, no decryption seam (ADR [0002](0002-postgres-role-split-rls.md)/[0006](0006-secret-custody-seam.md)) |
| App reads another user's third-party data | Delegated token is resolved from the *verified session's* `oid`; the vendor enforces scope (decisions 1, 7) |
| App escalates via a tenant key beyond its grant | Deny-by-default `(method, path, groups)` allowlist, enforced at edge **and** egress (decision 12) |
| Helix's policy gap discloses vendor-protected records | Row-level authorization is an explicit non-goal; only path-granular endpoints are exposed (decision 13) |
| Response filtering silently fails open on a new vendor field | No response filtering exists to fail (decision 14) |
| Non-technical user hands over an unscoped permanent PAT | PAT entry is not a user-facing path; OAuth is (Context, third constraint) |
| Concurrent refresh permanently invalidates a user's connection | Single-flight per `(userOid, providerId)`, atomic store (decision 15) |
| Refresh-token exfil from DB backup / snapshot | Key Vault as store — the row holds a reference, not ciphertext beside its key (ADR [0006](0006-secret-custody-seam.md), decision 16) |
| Cross-customer impersonation from a shared OAuth client secret | Per-deployment registration; no client secret ships to customers (decision 11) |
| Instruction replay / verb-resource confusion on the new path | Existing `jti` burn + `aud` + `method`/`path` binding (ADR [0013](0013-egress-trust-model.md)) |
| Catalog edited in the UI to widen reach silently | Catalog edits ride the approval write-gate (decision 5) |
| Authorization-code interception on the callback | PKCE + `state` nonce; one fixed HTTPS callback (decision 10) |
| A connection is completed by someone other than the user who started it | The completing browser proves its identity on the auth host and holds the per-attempt binding cookie; a callback without the matching proof burns the attempt before any exchange (2026-12-24 amendment) |
| Stale catalog serves a revoked provider indefinitely | LISTEN/NOTIFY invalidation; inherit ADR [0025](0025-registry-projection-hardening.md)'s staleness observability |

## Phasing

1. **Catalog as data.** Schema in `@azx-pbc/shared`, `connection_providers` table, portal CRUD, structured form + raw-YAML backstop, import/export, approval-gate wiring, LISTEN/NOTIFY invalidation. Ships value immediately for the *existing* static-secret providers with no new auth machinery.
2. **Prerequisites** (decision 16). ✅ Key Vault `SecretStore` wired and verified against a live vault (2026-07-30). ⏳ ADR [0007](0007-portal-authz-v0.md): the `ownsApp` BOLA gate has landed, but per-app RBAC — what decision 12 needs — has not. **Phase 3 is unblocked; phase 6 is not.**
3. **Per-user connection substrate.** `user_connections` table + custody, egress resolution by `(userOid, providerId)`, `connection_required` error code, shim connect interstitial, portal "my connections" page with revoke. Testable end to end against **one** provider.
4. **First delegated provider: Asana or GitHub** on `rest-delegated`/OAuth — self-serve registration, refresh + single-flight, real consent flow. Chosen over Ashby first because the failure modes are cheaper to debug against non-sensitive data.
5. **`mcp-remote` kind.** MCP client in egress, tool/doc discovery surfaced to app authors and agents, then Ashby (the highest-value case) via `mcp.ashbyhq.com/mcp/v1`.
6. **`rest-tenant-key` + the group allowlist** — only when Clarify or a second tenant-key provider is actually in scope (see Consequences).
7. **Later.** Inbound MCP (Helix as a remote MCP server); OAuth client-credentials for service-to-service providers (accepted through secret-backed connections in the 2026-11-10 amendment below; not yet implemented); rotation/expiry policy off `rotatedAt`.

## Open questions

- **Which Fathom?** The survey covered Fathom the AI notetaker (`developers.fathom.ai`). Fathom Analytics (`usefathom.com`) is a different product with different auth. Load-bearing for its kind; confirm before phase 5.
- **Do Asana's refresh tokens rotate?** Their docs do not say. Determines whether decision 15's single-flight guard is load-bearing or merely prudent for that provider.
- **Does Ashby's MCP server require pre-registration, or support dynamic client registration?** Not confirmed. Affects whether phase 5 needs a fourth vendor registration.
- **Is Clarify's partner OAuth programme reachable?** This is the one place a vendor gate could genuinely block delegation. Worth a direct sales-channel question rather than more desk research — and the answer decides whether phase 6 is ever needed.
- **Does the MCP client belong in `helix-egress`, or in a fourth runtime?** Egress is the credential holder, which argues for it. But MCP is materially more protocol surface than HTTP request/response, and ADR [0001](0001-three-runtime-split.md)'s split was drawn on trust boundaries — is "speaks a chatty session protocol to the internet" a different enough zone to matter?
- **How do background / scheduled callers work?** Anything without a user session has no delegated token. Options: a service-account fallback per provider (reintroducing the tenant-key policy problem for that path only), or refusing unattended access to delegated providers outright. Leaning refuse-by-default, but it needs deciding before the first scheduled workload.
- **Should `mcp` in `CapabilitiesSchema` be reused or replaced?** It exists today as a `string[]` with an approval classifier and zero runtime. Reusing it for `mcp-remote` provider references is tempting but it currently means something vaguer ("platform-registered MCP servers this app may reach, exposed as REST").
- **Does per-user delegation change the metering story?** `gateway_calls` is app-keyed. Per-user delegated calls may want a user dimension for quota and audit, which is a schema question against ADR [0021](0021-metering-ledger.md).

## Provenance

Design conversation, 2026-07-28/29, from a request to make the backend pluggable across connected services with access controls and agent-facing discoverability. Three corrections landed against the initial framing and are recorded because each changed the architecture:

1. **A PAT-first sequencing was proposed and withdrawn.** It assumed a developer user population; the actual users are non-technical internal staff, and PATs are additionally unscoped and non-expiring, making the "cheap" path both worse UX and worse security.
2. **A Caddyfile-style config file was the initial instinct and was rejected** in favour of DB-as-source-of-truth with the text format as a projection — because catalog rows are referenced by grants, approvals, and audit history, and because the no-redeploy requirement is actually satisfied by LISTEN/NOTIFY invalidation, not by file-versus-database.
3. **MCP was initially framed as a discoverability layer on top of the fetch-proxy.** The vendor survey inverted this: for Ashby, Asana, and GitHub the MCP surface delegates per-user while the REST surface does not, so MCP-first is the *authorization* decision as much as the discoverability one. This is the reason the ADR is titled the way it is.

Vendor findings are dated 2026-07-29 and several are marked unverified in Open questions rather than assumed. Registration programmes change; re-verify before each provider lands.

## Amendment (2026-11-10) — Service-account OAuth through secret-backed connections

**Status: Accepted; not yet implemented.** This amendment resolves the
service-account token-acquisition deferral in phase 7 and the secrets design
§10 question 2. It adds a lifecycle for shared credentials alongside the existing
per-user delegated lifecycle. It does not change the behavior of delegated
connections or implement phase 6's provider group-policy engine.

### Context and observed behavior

Hosted apps need to call third-party APIs using shared service accounts that
obtain bearer tokens through OAuth grants.
Existing secret injection can present a fixed or locally derived credential,
but cannot acquire and renew an access token for such an account.

Authorized interoperability testing in a non-production environment established:

- Standard form-encoded `grant_type=password`, `username`, and `password` fields
  work without vendor-specific request-format overrides for the tested flow.
- Responses include `access_token`, `token_type: Bearer`, `expires_in`,
  `refresh_token`, `id_token`, and `scope`. The decoded access-token timestamps
  agree with the advertised lifetime; actual expiry was not waited out, and
  decoded claims were not independently signature-verified.
- Multiple access tokens from successive password grants remained usable for
  an authenticated read operation after issuance. Missing and invalid tokens
  returned 401. Coexistence is an observation, not a cross-provider guarantee.
- Successive standard `grant_type=refresh_token` exchanges through the same
  endpoint succeeded. Each returned a different refresh token and a new access
  token. Previously issued access tokens remained usable. Old refresh tokens
  were not replayed; their invalidation and reuse detection settings remain
  unverified.

### Decision

1. **Support service-account OAuth as a core capability.** Ship the
   [client-credentials grant](https://www.rfc-editor.org/rfc/rfc6749.html#section-4.4),
   explicit legacy
   [password-grant support](https://www.rfc-editor.org/rfc/rfc6749.html#section-4.3),
   and [refresh-token renewal](https://www.rfc-editor.org/rfc/rfc6749.html#section-6)
   where supplied. Client credentials is the preferred option when the vendor
   offers it. Password grants are a compatibility exception: current
   [OAuth security guidance](https://www.rfc-editor.org/rfc/rfc9700.html#section-2.4)
   prohibits their use. Supporting the historical protocol does not make that
   exception compliant with current security guidance. For client credentials,
   obtaining another access token through the grant is the normal renewal path;
   a refresh token is not required. Helix's existing use of client credentials
   to authenticate its delegated OAuth client is distinct from implementing
   the client-credentials grant.
2. **Configure through the existing secret-backed connection model.** App
   owners configure app-scoped credentials; administrators can configure global
   credentials shared through existing grants. App use remains approval-gated.
   The reserved internal `platform` secret scope is not repurposed. This feature
   does not require onboarding through the delegated provider catalog. The
   existing four injection kinds remain supported without behavioral changes.
   Acquisition resolves an access token inside egress for bearer injection;
   neither credentials nor tokens are returned to the app through configuration
   or authentication APIs.
3. **Make the shared authority explicit in Portal.** Configuration, connection
   details, and approval views explain that upstream calls use the service
   account's permissions, not each app user's permissions. Suggested wording:
   “Requests through this connection use the configured service account's
   permissions. The external API does not apply each app user's individual
   permissions. Only connect accounts whose access is appropriate for everyone
   allowed to use this connection.” Existing authorization and per-app audit
   still apply; the warning does not grant access or implement upstream
   row-level authorization.
4. **Keep authentication configuration immutable after creation.** Token
   endpoint, grant type, client-authentication method, and requested scopes are
   configuration. Fundamental changes require a replacement and approval before
   app use. Credential material remains rotatable through the existing model;
   rotation invalidates the associated token state and caches. A token endpoint
   is a credential recipient and must be part of the approved configuration,
   including when its origin differs from the resource API. Apps cannot override
   it per request.
5. **Recover automatically before exposing authentication failure.** Use a
   valid cached access token. On expiry or a clear upstream rejection of that
   token, try refresh when available. If refresh is unavailable or unusable,
   attempt the configured grant with the stored credentials. A refresh-token
   rejection or uncertain rotation permits this fresh grant without operator
   confirmation; do not blindly replay a refresh token that may have been
   consumed. The choice favors service availability and means revoking only a
   refresh token does not necessarily disable the connection while its stored
   grant credentials remain usable. Local disabling/deletion must stop recovery.
   Each request gets a bounded recovery sequence within a total deadline;
   rate limits and backoff are respected. Temporary unavailability can recover
   on later calls; rejected stored credentials require operator attention.
   Successful fallback remains invisible to app users but observable to operators.
6. **Coordinate the full acquisition and recovery sequence through Postgres.**
   Reuse the existing session advisory-lock pattern and local in-flight request
   coalescing. Use a separate lock namespace keyed by stable secret identity and
   environment, rather than the delegated `(userOid, providerId, env)` key. Apps
   granted the same global credential share its token state and lock. Acquire
   before initial issuance as well as renewal, re-read authoritative state after
   acquisition, and hold the lock across refresh, fallback grant, and publication
   of the result. Shared state contains sealed token references, expiry, and
   version information; a lock with only independent replica caches is
   insufficient. Persist access/refresh replacement atomically with a conditional
   write tied to the credential and token versions read. An old attempt cannot
   overwrite rotation, deletion, or replacement. A delayed authentication failure
   for an older access-token generation cannot invalidate a newer one. Store a
   bounded shared retry cooldown so queued callers do not repeat a failed login
   sequentially. Bound lock waits and the overall recovery time, and release the
   database session safely on every exit path.
7. **Keep recovery within the existing trust boundary.** All vendor token calls
   originate in egress and use its protected, DNS-pinned transport with SSRF
   checks, bounded responses, deadlines, and no credential forwarding through
   redirects. Credentials stay write-only; tokens use the existing `SecretStore`
   custody seam. The edge gains no credential-read access. Reuse custody and
   coordination mechanisms without adopting the per-user connection identity or
   changing its reconnect policy. A refresh response omitting a replacement
   refresh token retains the existing one under the OAuth rules.
8. **Bound replay of the resource request separately from token recovery.**
   After a clear authentication rejection, allow a bounded retry with the
   recovered token when the request can be safely replayed. Do not treat a
   permission denial, generic server error, or ambiguous timeout as permission
   to replay a possibly completed write. Body replay and streaming limits must
   be explicit in implementation; token recovery is not an unbounded request
   retry mechanism.
9. **Ship instrumentation and adversarial tests with implementation.** Record
   bounded acquisition/refresh/fallback outcomes, durations, and contention
   through existing telemetry conventions. Never record credentials, tokens,
   or raw vendor error bodies. Update the observability inventory and verify
   behavior with telemetry disabled. Tests must cover concurrent replicas,
   refresh rotation, uncertain results, fallback, stale-token failures,
   credential rotation/deletion races, cooldowns, and request replay boundaries.

### Consequences and implementation details still to resolve

The feature adds shared token state and a network hop on acquisition to the
secret-backed path. Reusing existing infrastructure still requires reviewing
database grants, lock/session cleanup, sealed-material retirement, and connection
pool capacity. The lock covers network time but must not require a long-lived
database transaction. Vendor success followed by a process or storage failure
cannot be made atomic with the vendor; the recovery state must account for that.

The detailed schema, API/UI fields, initial client-authentication methods,
scope/audience parameters, expiry handling when metadata is missing, deadline
and cooldown values, token-cache invalidation mechanism, and replayable-body
limits remain implementation design work. Defaults must not assume a token is a
JWT or infer trusted expiry from an unverified decoded claim. No generic
authentication scripting or vendor-specific serialization feature is approved
by this amendment; add compatibility options only for demonstrated requirements.

The existing response-body credential-reflection residual described in ADR-0005
still applies to bearer injection. This amendment does not claim that an
arbitrary upstream cannot echo a credential into an app-visible response.

**Provenance:** Operator design discussion and authorized interoperability
testing, 2026-11-10. The decisions above are accepted; no implementation or
production validation is implied by that testing.

## Amendment (2026-12-24): the consent callback is bound to the initiating user's browser

A connection is saved only when the browser that completes consent has proven
it belongs to the Helix principal who started the attempt. Before the vendor
redirect, the popup authenticates on the auth host with the platform's OIDC
client (the same registration and `/callback` redirect URI the login flow
uses), and the authenticated principal must equal the attempt's user. The
browser then receives a per-attempt `__Host-` binding cookie, and the attempt
row stores only its SHA-256 hash. The callback claims the attempt only when
the proof the edge forwards over the internal seam matches that hash, and only
then is the vendor code exchanged. A callback without a matching proof
destroys the attempt before anything is exchanged, and there is no
compatibility path that allows an unproven completion.

`state` and PKCE identify the transaction. The identity check and binding
cookie tie it to a browser. This applies to
the production and dev journeys alike, and the connect helper is unchanged.
The edge performs the identity check with its existing login client, so vendor
OAuth client code still does not live on the edge (decision 10), and the
portal's consent routes accept calls only from the edge over the internal-JWT
seam.

Two earlier letters read with this one. The platform popup of the 2026-09-25
amendment (item 1) now visits the auth host, and through it the identity
provider, before the vendor's consent screen, so every consent popup carries
an IdP interaction inside the attempt's five-minute TTL. Decision 10's single
fixed vendor callback remains `/connections/callback`; the platform's own
identity proof instead reuses the login flow's `/callback` before the vendor
redirect. The threat model's new row above is this amendment's mitigation.
Residual: IdP or vendor login CSRF, and sibling-app cookie denial of service
(the #16 residual of [ADR-0019](0019-subdomain-per-app-isolation.md)).

**Provenance:** Operator design session, 2026-12-24, on binding delegated
consent to the initiating user and browser. The deployment order is portal
before edge, per the
[connection-provider rollout runbook](../runbooks/connection-provider-rollout.md).
