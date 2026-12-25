# connections browser lane

The real-browser acceptance lane for the OAuth-connections journey —
ADR-0010 part 2, spec criteria 51–53. A real Chromium drives the assembled
feature the way a user reaches it: a hosted app served by the real edge, the
`window.helix.connect()` helper granted by the manifest, and a consent popup
that travels start route → consult → auth-host consent entry → dev-IdP sign-in →
portal bind → fixture vendor → callback through the reverse proxy → egress
exchange + seal → connection row → completion message → the app's own retry →
the delegated call at the fixture's API destination.

The popup's identity proof is real: the lane's edge runs the production
`OpenIdConnectClient` against the in-process dev IdP, registered for the lane's
auth-host callback URI. Consent journeys complete real dev-IdP account
selection through the IdP's picker; no fake OIDC client is wired into the
browser composition.

This lane is **not part of the vitest run**. It boots the real edge, portal,
egress, dev IdP and fixture vendor in-process (the integration-suite
composition, `apps/edge/src/routing/connectionsJourney.integration.test.ts`)
on ephemeral ports against its own scratch database, fronts every
browser-facing hop with a TLS terminator (the edge's dev hosts and the vendor's
authorize screen), and drives a real browser.

## Run it (dev container)

```sh
pnpm lane:connections            # = xvfb-run -a pnpm --filter @azx-pbc/connections-lane test
# or, with playwright's own CLI passthrough (filters, --ui, …):
xvfb-run -a pnpm --filter @azx-pbc/connections-lane test
xvfb-run -a pnpm --filter @azx-pbc/connections-lane test --ui
```

Headed under Xvfb is deliberate (see `playwright.config.ts`): with Playwright's
CDP defaults the popup blocker never fires — headless Chromium under automation
leaves popups unblocked even with the `--disable-popup-blocking` default removed
(measured) — and the blocked-open journey must be engine evidence. The lane
removes that default and runs headed so Chromium's real one-popup-per-gesture
blocker does the blocking (criterion 26).

Requirements: Postgres with the least-privilege runtime roles
(`.devcontainer/db-init/01-roles.sql` — the dev container provisions them;
the suite fails loudly without them), `psql`, `openssl`, `xvfb-run`, and the
Playwright chromium binary (`pnpm exec playwright install chromium` — the dev
container's post-create pre-caches it).

## Journeys (spec criterion 53)

| Journey                                                                                   | Spec   | Where                                          |
| ----------------------------------------------------------------------------------------- | ------ | ---------------------------------------------- |
| Explicit successful consent, Bearer placement                                             | 52, 53 | `journeys.spec.ts`                             |
| Explicit successful consent, named-header placement                                       | 52, 53 | `journeys.spec.ts`                             |
| Blocked opening (the real popup blocker)                                                  | 25, 26 | `journeys.spec.ts`                             |
| Denial (distinct outcome; keyboard-completable popup, managed focus)                      | 25, 51 | `journeys.spec.ts`                             |
| Cancellation (popup closed mid-journey → cancel ack)                                      | 25, 29 | `journeys.spec.ts`                             |
| Timeout (already-expired attempt, arranged via the row's expiry)                          | 25     | `failures.spec.ts`                             |
| Lost completion signaling (message dropped after save → status recovery)                  | 29     | `failures.spec.ts`                             |
| Forged success from the app's own window / the vendor's page                              | 28     | `failures.spec.ts`                             |
| Vendor COOP-hop consent success (severed opener, status-polling recovery)                 | COOP   | `coopHop.spec.ts`                              |
| Vendor COOP-hop manual close (focus-aware cancel acknowledgment)                          | COOP   | `coopHop.spec.ts`                              |
| Vendor COOP-hop denial (severed vendor denial collapses to `cancelled`)                   | COOP   | `coopHop.spec.ts`                              |
| Cross-user status isolation (separate contexts, distinct principals)                      | COOP   | `crossUser.spec.ts`                            |
| Another user's auth-host entry link refused without reaching the vendor; starter finishes | AUTH   | `consentBinding.spec.ts`                       |
| Another browser's vendor callback burns the attempt; the starter's replay is refused      | AUTH   | `consentBinding.spec.ts`                       |
| Wrong-account bind refusal: heading focus, keyboard retry, `prompt=select_account`        | A11Y   | `consentBinding.spec.ts`                       |
| IdP COOP hop success (severed before vendor, status-polling recovery, delegated call)     | COOP   | `idpCoopHop.spec.ts`                           |
| IdP COOP hop vendor denial (collapses to `cancelled`, zero exchange, start again)         | COOP   | `idpCoopHop.spec.ts`                           |
| IdP COOP hop focus return + late vendor callback (cancelled, no exchange/save, retry)     | COOP   | `idpCoopHop.spec.ts`                           |
| IdP COOP hop manual close + late vendor callback (cancelled, no exchange/save, retry)     | COOP   | `idpCoopHop.spec.ts`                           |
| No automatic replay + the app's explicit retry after success                              | 31, 53 | `journeys.spec.ts` (network-level observation) |
| Disconnection through the real My Connections page → `connection_required`                | 43     | `my-connections.spec.ts`                       |

Determinism: waits are bounded condition polls, explicit popup interactions,
or event barriers (Playwright's `expect.poll` and the lane's own bounded
helpers), never arbitrary wall-clock sleeps. The fixture vendor's modes are
per-instance knobs, and the timeout leg backdates the attempt's `expiresAt`
through the row itself (arrange state) rather than waiting the five-minute wall
clock. The five-minute **value** is asserted in the shared contract's own
suite (`packages/shared/src/consent.test.ts`,
`CONSENT_ATTEMPT_TTL_SECONDS === 300`).

## What is arrange and what is act

Arranged (setup, through real surfaces): the app, its live version, the
provider row (credentials sealed by the portal's own create path), the manifest
binding + approval, the app page in Blob (the edge really serves it and really
injects the helper under `shim.connect`), and the app user's session row (the
cross-user journey adds a second dev-IdP fixture principal's session row for
its separate browser context). The browser's token for the My Connections leg
comes from a real OIDC login through the dev IdP; the edge session's `oid` is
the fixture user's `oid`, so both planes agree on the principal without any row
being supplied. Consent popups authenticate at the dev IdP through the real
account picker on first sign-in before the vendor redirect; a later connect in
the same browser reuses that IdP session.

Act (never arranged): every step of the consent journey, the delegated calls,
the disconnection.

## Watched fail (criterion 52's bar — the lane must detect an unwired join)

With the lane green, the edge's consult join was unwired once — the
composition's `portal` dep (`HttpPortalProvider`) pointed at a dead port. Every
journey went red immediately: the start route's consult call failed, the popup
landed on the edge's "Couldn't start" terminal page, the app's result was
`error`/`service_unavailable` instead of `connected`, no connection row
appeared, and the My Connections leg never got a connection to disconnect. (A
first attempt broke `config.portalUrl` instead — a value the edge's request
path never reads; the seam that carries the consult is the composition's
`portal` dep, and that is the join the lane proved.) Restored and re-run green.
Every asserted hop is a real production join; none is supplied by the lane.

## CI

The `browser-lane` job in `.github/workflows/ci.yml` starts independently (it
has no `needs`), alongside `static` and `test`, with Postgres provisioned the
same way the test job provisions it, the Chromium binary installed (+ cached)
per run, and traces/screenshots/videos uploaded on failure. The `package`,
`package-types` and `images` jobs wait for `static`, `test` and `browser-lane`.
CI remains Chromium-only; the fixture vendor and dev IdP are in-repo services
booted by the lane itself, not containers.
