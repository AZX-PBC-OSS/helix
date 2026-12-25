# Roll out the provider instruction field, and operate connection providers

Three procedures from the OAuth-connections work: the one-time **roll
order** the strict-parsed `provider` field requires, day-to-day **provider
administration** (edit/deletion impact, credential rotation, environment
separation), and the **browser-bound consent rollout**. The feature behavior is
documented in
[`docs/features/connection-providers.md`](../features/connection-providers.md);
the decision is the
[ADR-0031 amendment](../adr/0031-connection-providers-delegated-auth.md),
item 10.

## Part A — the roll order (consumers before producers)

### When you need this

Any release that carries the strict `provider` schema change — the attested instruction
gains a strict-parsed `provider` sibling field (XOR'd with `connection`), and
the instruction and manifest origin schemas become **strict**: unknown keys are
rejected, not stripped. On Azure this is any image roll from the release that
landed that change forward; the same ordering applies to a local compose
bring-up, which restarts everything at once and is fine.

### The order: egress, then portal, then edge

```bash
TAG=<the sha- tag to deploy>   # see "Deploying updates" — resolve once
az containerapp update -g <rg> -n <namePrefix>-egress --image ghcr.io/<owner>/helix-egress:$TAG
# verify egress is Running on the new tag, then:
az containerapp update -g <rg> -n <namePrefix>-portal --image ghcr.io/<owner>/helix-portal:$TAG
# verify, then — the dev gateway runs the edge image and rolls with it:
az containerapp update -g <rg> -n <namePrefix>-edge    --image ghcr.io/<owner>/helix-edge:$TAG
az containerapp update -g <rg> -n <namePrefix>-dev-gateway --image ghcr.io/<owner>/helix-edge:$TAG
```

**Do not loop all four in one command for this release** — the ordinary
"roll the apps" one-liner in
[Deploying updates](../../apps/docs/src/deploy/updates.md) is fine for most
releases, but this one has a real ordering constraint. Run migrations first,
as always.

### Why the order is binding

The instruction schema's evolution is the hazard. Before this change the
instruction schema was **non-strict** — an unknown key was silently stripped.
During a version skew, a new-form instruction (carrying `provider`) that an
**old egress** verifies would lose that field silently and go out
**unauthenticated** — the one direction that is worse than failing the call,
and the reason the schema became strict at the same time the field landed.

Rolling consumers first means every plane that can meet the new field already
verifies it strictly before any plane emits it:

- **New egress + old edge/portal** — safe. Old producers send old-form
  instructions (a `connection` secret name), which the new egress still
  verifies.
- **New edge + old egress** — the failure direction. The edge mints a
  `provider`-bearing instruction; the old egress strips the field and the call
  goes out without the injected credential. The vendor answers 401 and the app
  sees the upstream failure.

That bad direction self-heals at the **instruction TTL** — 30 seconds, the
signed claim's lifetime — so the exposure is bounded by how long an old egress
keeps serving after the edge rolls. It is only *reachable* if a provider
binding is approved mid-deploy (a human step on a fresh feature), and its
failure mode is a degraded unauthenticated vendor call — visible as vendor
401s — never credential exposure. The ratified residual is the minutes-long
mid-rollout window while replicas converge, accepted rather
than closed with a wire-format migration.

### Verify after the roll

1. The active revisions carry the new tag (the check in
   [Deploying updates](../../apps/docs/src/deploy/updates.md)).
2. A delegated journey through a provider-bound app: Connect → approved → the
   app's call reaches the vendor with the token. The
   `helix.egress.exchange` / `helix.egress.resolution` spans answer
   (`docs/features/observability.md`).
3. During the roll itself, watch for a burst of vendor 401s on
   provider-bound calls — the skew window's signature if the order was
   violated. The egress `helix.credential_source="delegated"` attribute on the
   proxy span distinguishes these calls from ordinary secret-bound traffic.

## Part B — provider administration operations

### Editing or deleting a provider (impact, confirmation)

A **sensitive** edit — client identity, authorize/token endpoints, requested
permissions, API destinations, token placement — invalidates every existing
user connection and pending consent attempt for the provider, in one
all-or-nothing transaction, and blocks affected apps' bindings until their
owners re-save the manifest. Display-name changes and client-secret rotations
are not sensitive and invalidate nothing.

The platform refuses a sensitive delta that arrives without an explicit
invalidation acknowledgement: 409 `confirmation_required` carrying the impact
payload (bound apps, live connections, pending attempts). The SPA's review
panel shows the same counts and the field diff before the confirm. Read the
counts before confirming — they are the blast radius, and deletion's
confirmation is never optional.

Deletion answers `already_removed` on a repeat and cannot touch a provider
recreated under the same ref. Nothing about a deletion is restorable by
recreating: old approvals and old consent stay gone.

### Rotating a provider's client credential

Rotate **at the vendor first**, then paste the new value into the provider
edit form (or the import's update mode). Supplying a client secret is a
non-sensitive rotation: connections stay live, no invalidation, no
reapproval. The edit is CAS'd on the loaded revision *and* on the stored
credential, so two concurrent rotations arbitrate — the loser's sealed
material is released, and a stale save is a 409, not a silent overwrite.

Leave the secret field **blank** on any edit that is not a rotation: the
stored material is never read back, so blank is the only way to say
"unchanged".

The same flow rotates the client ID — but supplying a client *ID* **is** a
sensitive change (it changes who the users consented to) and takes the full
confirmation path above.

### Environment separation

A provider is configured per environment and never moves: `env` is chosen at
create and immutable, and the same ref may exist once per environment. To
"move" a provider, configure the other environment as its own row — the JSON
export carries no environment, so the import's create mode asks for one. Dev
connections and prod connections never resolve each other's providers, and a
dev-tier connection keys to the developer identity of the dev caller.

## Part C: the browser-bound consent check (migration, then portal before edge)

### When you need this

Any release carrying the browser-bound consent check (the ADR-0031 amendment
of 2026-12-24): consent attempts carry a single-use nonce, the completing
browser proves its identity on the auth host and holds a per-attempt binding
cookie, and the portal claims the attempt only when the proof the edge
forwards matches the hash the attempt stored.

### The order: migration, then portal, then edge, immediately

All migrations, this one included, run through the `<namePrefix>-migrate`
Container Apps Job, which reaches the private-endpoint-only Postgres and reads
its admin password from Key Vault itself. "1. Run migrations" in
[Deploying updates](../../apps/docs/src/deploy/updates.md) is the routine.

```bash
TAG=<the sha- tag to deploy>
# 1. The additive migration (a nullable column on the consent-attempt table):
az containerapp job update -g <rg> -n <namePrefix>-migrate \
  --image ghcr.io/<owner>/helix-portal:$TAG
az containerapp job start  -g <rg> -n <namePrefix>-migrate

# read the result: a job that starts is not a job that succeeded
az containerapp job execution list -g <rg> -n <namePrefix>-migrate \
  --query "[0].{name:name,status:properties.status,start:properties.startTime}"

# 2. The portal: the proof check lives here, so it lands first, only after
#    step 1 reports Succeeded:
az containerapp update -g <rg> -n <namePrefix>-portal --image ghcr.io/<owner>/helix-portal:$TAG

# 2b. Confirm the old portal revision is gone before rolling the edge (and
#     before treating the window as outage-only). Until only the new revision
#     is active, not every portal replica applies the proof check. Only the
#     new revision should be listed as active:
az containerapp revision list -g <rg> -n <namePrefix>-portal \
  --query "[?properties.active].{rev:name,image:properties.template.containers[0].image,state:properties.runningState,replicas:properties.replicas}" -o table

# 3. The edge and dev gateway, immediately after (the dev gateway runs the edge image):
az containerapp update -g <rg> -n <namePrefix>-edge       --image ghcr.io/<owner>/helix-edge:$TAG
az containerapp update -g <rg> -n <namePrefix>-dev-gateway --image ghcr.io/<owner>/helix-edge:$TAG
```

Egress is untouched by this change. Portal and edge should follow one another
immediately. Once both planes are on the new tag, the skew window is a connect
outage only: still an outage for anyone connecting mid-roll. The proof check is
in force only once every portal replica runs the new tag. Wait for step 2b to
show only the new revision before rolling the edge.

### What each skew direction does

- **Connections started during the rollout window must be retried.** Strict
  consult validation rejects prod starts in either skew direction. A dev start
  can still be accepted because dev consults already carried a nonce, but its
  completion fails closed as below. Attempts live five minutes, so once both
  planes are on the new tag, Connect works again for the next attempt.
- **Old edge with new portal fails closed.** A prod start omits the required
  nonce and is refused. An attempt that was already started reaches the
  callback without a proof; the new portal refuses it and burns the attempt.
  With an old edge on the auth host, a dev popup cannot open its entry page,
  so the connect fails before the provider. Nothing is exchanged and no
  connection is saved.
- **New edge with old portal fails closed.** The old portal's strict consult
  schema rejects the new prod start's nonce. A dev consult still fits the old
  contract, but the old portal has no bind route, so the entry cannot
  complete.

### Rollback

- **Keep the portal on this release or later: the proof check runs there.**
  To stop new connects, roll back the edge only; nothing is saved without the
  check. Rolling the portal back alone turns the check off and production
  connects still fail. Rolling both back restores connects with the check
  off. Do that only as a deliberate, recorded decision, and roll forward as
  soon as possible.

### Before release, and after

- **Check Entra by hand before releasing.** Every consent popup now passes
  through the IdP, so check on real Entra whether the authorize round-trip
  severs `window.opener` (COOP) and how multi-account browsers behave. A
  severed opener is a documented, fail-closed outcome (success is still found
  by status polling, denials read as `cancelled`), but it should be a known
  result, not a surprise.
- **Watch `expired` outcomes against the 300 s TTL.** The attempt's five
  minutes now include the IdP interaction, so a rise in `expired` outcomes on
  the `helix.consent.operations` counter (operation `callback`) is the signal
  that the IdP hop is eating the budget.

## Related

- [`docs/features/connection-providers.md`](../features/connection-providers.md) — the operator feature doc.
- [Deploying updates](../../apps/docs/src/deploy/updates.md) — the routine update procedure this runbook overlays.
- [ADR-0031](../adr/0031-connection-providers-delegated-auth.md), the 2026-09-25 amendment — the decision letters this rollout discipline implements.
