---
title: Configuration reference
description: "Every operator knob in two places: Bicep parameters resolved server-side from the install's Key Vault, and per-service environment variables."
---

# Configuration reference

Everything an operator configures lives in two places:

- **Bicep parameters** — `infra/azure/main.bicepparam`, applied by the deploy.
  The secret parameters carry no values: each is an `az.getSecret()` line that
  resolves from the install's own platform Key Vault, server-side at ARM, at
  deploy time.
- **The platform Key Vault** — the source of truth for every platform secret.
  The container apps hold versionless Key Vault *references* to it (resolved by
  Container Apps from inside the environment's VNet — the vault stays
  private-endpoint-only), and the apps themselves read only plain env vars.
  Environment variables appear exactly once in the lifecycle: the fresh-install
  bootstrap, before the vault exists — see
  [Secret environment variables](#secret-environment-variables).

This page lists the parameters you will actually touch, grouped by what they
affect. Every parameter also carries a `@description` in
[`main.bicep`](https://github.com/AZX-PBC-OSS/helix/blob/main/infra/azure/main.bicep),
which is the complete and current list.

## Names and resources

| Parameter | Default | What it is |
| --- | --- | --- |
| `namePrefix` | `helix-prod` | Prefix for every resource name |
| `location` | resource group's region | Azure region for all resources |
| `storageAccountName` | — | Globally unique, 3–24 lowercase alphanumerics |
| `platformVaultName` | — | Globally unique Key Vault name (platform config secrets) |
| `connectionsVaultName` | — | Globally unique Key Vault name (app connection secrets) |
| `delegatedVaultName` | — | Globally unique Key Vault name (user-delegated OAuth token material, egress-only) |
| `postgresServerName` | — | Globally unique Postgres Flexible Server name |
| `blobContainerName` | `app-bundles` | Blob container for app bundles |

## Data

| Parameter | Default | What it is |
| --- | --- | --- |
| `postgresSkuName` | `Standard_D2ds_v5` | Postgres SKU. A `Standard_B1ms` burstable SKU is fine for small installs and costs meaningfully less |
| `postgresSkuTier` | `GeneralPurpose` | Must match the SKU family (`Burstable` for B-series) |
| `postgresStorageSizeGB` | `32` | Postgres disk size. Growing it is a maintenance operation |

The Postgres **major version is deliberately not a parameter** — the module
default is the only control, so pulling new template commits into an apply can
drive an in-place major-version upgrade. Compare the live server version
against the module default before applying; see [Deploying
updates](/deploy/updates#when-you-do-need-a-full-apply).

## Domains and TLS

| Parameter | Default | What it is |
| --- | --- | --- |
| `appsDomain` | — | Your apps domain. Apps live on `<slug>.<appsDomain>`, sign-in on `auth.<appsDomain>`, the portal on `portal.<appsDomain>` |
| `deployCertbot` | `true` | The scheduled job that issues and renews the `*.<appsDomain>` Let's Encrypt certificate via DNS-01 |
| `acmeEmail` | *(empty)* | Required for the certificate — the job is skipped without it |
| `acmeServer` | Let's Encrypt **staging** | Switch to `https://acme-v02.api.letsencrypt.org/directory` once the flow is validated |
| `wildcardTlsBound` | `false` | Flip to `true` after the first certbot run (see below) |
| `domainVerificationId` | *(empty)* | ACA's custom-domain verification id (from the edge deployment output), needed before the first certbot run |
| `edgeTrustProxy` | `auto` | The address of the ingress the edge should trust for `req.ip`. Leave at `auto` behind ACA; set an address only if something else fronts the edge |

## TLS: the `wildcardTlsBound` flag

A certificate has to exist before a hostname can bind to it, so this is a
two-phase flag. While it is `false` (a fresh install), the certbot job makes
the bindings at runtime — but a full template re-apply **strips** them. After
the first successful certbot run, set it to `true` and re-apply; from then on
the template declares the bindings itself and re-applies preserve them.

Set it literally in `main.bicepparam`, never from an environment variable — a
set-but-blank variable reads as `false`, and that is the direction that wipes
the bindings. The what-if check in
[getting started](/deploy/getting-started#step-3-deploy-the-infrastructure)
catches a wrongly-off flag before it does damage.

## Feature gates

| Parameter | Default | What it is |
| --- | --- | --- |
| `deployApps` | `false` | The two-phase switch: `false` deploys infrastructure only, `true` adds the container apps |
| `deployFirewall` | `true` | The Azure Firewall that enforces the egress-only network zone. **Keep on for production** — it is the primary outbound control. `false` saves ~$920/month but removes network isolation; trusted single-tenant installs must accept that tradeoff. Mutually exclusive with NAT |
| `restrictEgressPrivateRanges` | `false` | Deny private IPv4 destinations from egress except its own subnet, PostgreSQL and the vault endpoints. Start new installs and upgrades with `false`. Verify vault membership and an approved secret-backed call, then set `true` in both parameter files, reapply, and repeat the check. Metadata and link-local denies apply in both modes. |
| `deployNatGateway` | `false` | Standard NAT Gateway and one static outbound IPv4 for the egress subnet. Requires `deployFirewall=false`; see [Static outbound IP](#static-outbound-ip) |
| `deployDevGateway` | `false` | The opt-in cross-origin dev surface (`dev-api.<appsDomain>`) for building apps locally against a deployed platform |
| `deployJobs` | `false` | The background-jobs service (internal ingress in the apps environment) and its wiring into the edge, dev gateway and portal. Turning it on is an explicit rollout step, and the apply refuses to run without the jobs passwords and signing roots (see [Operating background jobs](/deploy/jobs#enable-jobs-on-an-existing-installation)). `false` removes the service and every jobs setting from the other apps; the jobs database and its records stay |
| `jobsServerState` | `serving` | `retiring` withdraws the jobs types from new grants and closes intake: apps that already hold the grant can no longer submit new jobs. The service, its routing and its credentials stay, so existing jobs stay readable and cancellable and their retry keys still recover them. Disable jobs only after the jobs service's `jobs_intake` health check reports the server drained |
| `jobsIntakeOpen` | `true` | `false` closes intake on a serving server without withdrawing its types — new submissions get 503 `jobs_disabled` while existing jobs keep working. Ignored while retiring |
| `portalExternal` | `true` | Puts the portal on the public load balancer at `portal.<appsDomain>`, gated by Entra sign-in. Set `false` only if you will reach the portal over a private network path; nobody can deploy without reaching it, and deploys from GitHub-hosted CI runners need it public |
| `allowPublicApps` | `false` | Permits `public` (anonymous) app visibility on this install |
| `allowPasswordApps` | `false` | Permits `password` (shared-passphrase) app visibility |
| `deployFoundry` | `false` | Deploys an Azure AI Foundry account with the `foundryModels` deployments and routes all LLM inference to it, keyless (managed identity — no vendor key). See [Azure AI Foundry](/deploy/foundry) |

## Static outbound IP

For public APIs with IP allowlists, set `deployNatGateway=true` and
`deployFirewall=false` in both bootstrap and normal deployment parameter files.
Enabling both is rejected, including infrastructure-only deployments. Existing
installs retain their current behavior until NAT is enabled.

Read the `egressNatPublicIp` deployment output and give that IPv4 (or its /32)
to the API provider. All egress replicas share it. This is separate from the
Container Apps ingress IP. NAT provides a fixed source address, not destination
filtering; it does not restore the disabled firewall's network isolation.

The existing Consumption workload profile supports this. The template uses
Standard NAT, which is not zone-redundant; StandardV2 is currently unsupported
by Container Apps. Stable resource names preserve the IP across re-applies,
but deleting the public-IP resource can permanently lose the allowlisted address.

A prior firewall route overrides NAT even after the firewall flag is disabled.
Disabling NAT detaches it but may leave billable resources behind under
incremental deployment. Follow the operational README's
[enablement, migration and cleanup procedure](https://github.com/AZX-PBC-OSS/helix/blob/main/infra/azure/README.md#optional-static-outbound-ip-deploynatgateway)
and coordinate source-IP changes with the API provider.

## Azure AI Foundry

The full story — quota, regions, Marketplace terms, bring-your-own — is on
[Azure AI Foundry](/deploy/foundry). The parameters:

| Parameter | Default | What it is |
| --- | --- | --- |
| `deployFoundry` | `false` | Creates the account (in its own resource group) + deployments and wires both model families at it. Overrides the six `llm*` params |
| `foundryModels` | the catalog subset a fresh subscription can deploy | Models to deploy: `{ name, format, modelVersion?, modelName?, skuName?, capacity?, raiPolicyName? }`. Deployment `name` == the model id apps request; `modelName` is the escape hatch when the Foundry catalog's model name differs from it. Deployments are pay-per-token and cost nothing idle. The default excludes models a fresh pay-as-you-go subscription cannot deploy (Deprecating defaults, zero-quota Claude incl. `claude-sonnet-5`, unverified `gpt-4.1` family) — add them back once quota/verification lands |
| `egressManagedIdentityConnections` | *(empty)* | BYO-Foundry keyless: `connection=host-suffix` pairs egress may mint managed-identity tokens for. Ignored when `deployFoundry` is on |
| `foundryAttestation` | *(empty)* | Anthropic Marketplace attestation (`organizationName`/`countryCode`/`industry`) — required for Claude models on a fresh subscription |
| `foundryLocation` | the platform `location` | Account region. Model availability is regional; Claude is narrower than GPT |
| `foundryAccountName` | `<namePrefix>-foundry` | Globally unique (becomes `<name>.services.ai.azure.com`) |
| `foundryResourceGroupName` | `<namePrefix>-foundry-rg` | The account's own resource group — the boundary that keeps LLM spend out of the platform budget and gives it its own |
| `foundryDefaultCapacity` | `50` | Per-deployment rate limit in thousand-TPM units — a starting point; tiers scale with usage |
| `foundryDisableLocalAuth` | `true` | Refuses API-key auth on the account. Leave on: with managed identity there are no keys to leak |

The six `llm*` parameters (`llmEndpoint`, `llmAnthropicPath`,
`llmAnthropicConnection`, and the `llmOpenAi*` triple) are the BYO/manual path —
first-party defaults, or pointed at an existing Foundry account per the
[BYO section](/deploy/foundry#bring-your-own-foundry).

## App behavior

| Parameter | Default | What it is |
| --- | --- | --- |
| `llmEndpoint` / `llmOpenAiEndpoint` | `https://api.anthropic.com` / `https://api.openai.com` | The LLM upstreams the edge gateway proxies to (per model family). See [Azure AI Foundry](/deploy/foundry) for pointing them at your own subscription |
| `llmModelAllowlist` | *(empty)* | Catalog ids the portal advertises as servable (capability catalogue, agent skill, model picker). Empty with `deployFoundry` auto-derives from `foundryModels`; empty without it derives from seeded platform secrets. Set it to declare the set explicitly (e.g. a BYO Foundry serving a subset). Ids outside the platform catalog are ignored |
| `llmModelBlocklist` | *(empty)* | Catalog ids withheld even when otherwise servable, subtracted in either allowlist mode — the "everything except these" knob (e.g. `['claude-fable-5']` when your Anthropic upstream lacks that line) |
| `platformMonthlyUsdCap` | `1000` | Display-only LLM spend line on the admin Activity page. `0` hides it. Nothing enforces it — per-app daily budgets are the real limit |
| `deployMaxFileMb` | `50` | Max uncompressed size of any single file in a deployed bundle |
| `deployMaxBundleMb` | `250` | Max uncompressed size of the whole bundle (and the compressed upload). Raising it a lot wants more CPU/memory on the portal container |
| `edgeRestrictImageOrigins` | `false` | Require an approved external origin for remote images in hosted apps. See [Browser image policy](#browser-image-policy). |
| `fetchMaxBodyMb` | `25` | Max size of each direction of a `/_api/fetch` call (the request body and the response body). Sets `EDGE_FETCH_MAX_BODY_BYTES` on the edge and dev gateway and `EGRESS_MAX_BODY_BYTES` on egress. Each hop enforces it. A request body over the cap gets a 413. A response that declares an oversized `content-length` gets a 502 `upstream_error`; a response that crosses the cap while streaming is truncated |
| `imageRegistry` / `imageTag` | `ghcr.io/azx-pbc-oss` / `latest` | Where the three service images come from |
| `logLevel` | `info` | Log level for all four services. `debug` on the edge puts app-request detail in Log Analytics (30-day retention) — treat it as a data decision, not a volume one |

### Browser image policy

By default a hosted app can load images from any HTTPS host. A generated app can
display a logo, avatar, or product photo without an administrator reviewing each
image host. Repeated requests for routine assets create review fatigue and can
make a request for direct API access easier to overlook. Browser `fetch`, XHR,
and WebSocket connections are limited to the app’s own origin and its approved
`capabilities.externalOrigins`.

An image request can disclose app data in its URL even when the browser cannot
read the response. Set `param edgeRestrictImageOrigins = true` in your install’s
Bicep parameter file and deploy the edge to restrict this channel. Outside Azure,
set `EDGE_RESTRICT_IMAGE_ORIGINS=true`. The browser then allows images from the
app itself, `data:` and `blob:` URLs, and the app’s approved external origins.
Existing remote images may stop displaying. Bundling an image with the app
avoids a new grant. Approving its host also permits direct browser connections
to that origin. Offline apps pick up the policy when their worker updates online
and discards responses cached under the previous policy.

The switch applies to images. Generated apps can still use inline scripts, eval,
WebAssembly and the five supported script CDNs. Inline scripts also support the
platform’s fetch shim and offline registration. Page navigation can still send
data to another site. See [Serving rules and CSP](/apps/serving-and-csp) for the
full policy and CDN list.

## Observability and alerts

| Parameter | Default | What it is |
| --- | --- | --- |
| `deployTelemetry` | `true` | OTLP collectors + Application Insights. `false` leaves telemetry inert — the platform's documented default state |
| `deployAlerts` | `true` | Alert rules on the platform's own telemetry (registry staleness). With `deployJobs`, also the jobs alerts: a scheduled relay job reads the jobs service's and the portal's health bodies inside the environment, and rules fire on storage or worker failure, retained-storage saturation, overdue cleanup, lifecycle lag, and missing evidence. See `infra/azure/README.md` for each alert's first diagnostic step |
| `deployAvailabilityTests` | `true` | Outside HTTP probes on the public hosts — the only monitoring that works when the platform can't see itself. Billed per execution |
| `deployInfraAlerts` | `true` | Azure platform-metric rules: Postgres availability/storage, restart storms, edge 5xx |
| `alertEmails` | `[]` | Who alerts notify. **Empty means the rules still deploy and still fire — at nobody.** Always set this, or turn alerts off |
| `registryStalenessThresholdMs` | `1200000` | Staleness that fires the registry alert |
| `availabilityTestFrequencySeconds` | `300` | Probe interval per location — the cost knob for availability tests |
| `availabilityExtraTargets` | `[]` | Extra URLs to probe, e.g. one real hosted app |
| `edgeServerErrorThreshold` | `100` | Edge 5xx per 15 minutes before the alert fires. Deliberately insensitive: one broken app is not a platform incident |

## Cost

| Parameter | Default | What it is |
| --- | --- | --- |
| `deployCostBudget` | `true` | A monthly budget that **notifies** — nothing enforces it |
| `expectedMonthlyUsdExFirewall` | `125` | Expected monthly spend without the optional firewall or NAT Gateway. **Set this per install** — the Postgres SKU alone moves it by 2× |
| `firewallMonthlyUsd` | `920` | What `deployFirewall` adds per month |
| `natGatewayMonthlyUsd` | `40` | NAT monthly budgeting allowance, added only when enabled. Includes the public IP and processing; adjust for region and traffic. Not a price quote |
| `budgetHeadroomPercent` | `160` | Budget = expected × this. Below ~125% the notifications become a monthly "all is well" reminder |
| `monthlyCostBudgetUsd` | `0` | Override the derived budget entirely |
| `llmMonthlyBudgetUsd` | `1000` | LLM-axis budget on the Foundry account's own group (`deployFoundry` only). A direct amount, not derived; `0` = no LLM budget. Notify-only — per-app daily budgets and the deployments' TPM capacity are the real limits |

## Secret environment variables

These appear in exactly one place: the **fresh-install bootstrap**, before the
platform vault exists. `main.bootstrap.bicepparam` reads them from the
environment; the first applies write them into the vault, and from then on the
vault is the source of truth — steady-state applies source them with
`az.getSecret()` and read nothing secret from the environment. Keep the
generated values in your secrets store for disaster recovery, but expect to
never export them again.

| Variable | What |
| --- | --- |
| `HELIX_PG_ADMIN_PASSWORD` | Postgres admin password |
| `HELIX_EDGE_DB_PASSWORD` / `HELIX_PORTAL_DB_PASSWORD` / `HELIX_EGRESS_DB_PASSWORD` / `HELIX_DEV_DB_PASSWORD` | Per-role database passwords (each container runs as its own least-privilege Postgres role). Steady state sources the *assembled DSNs* instead (`edge-database-url` &c. in the vault); these are the bootstrap-only building blocks |
| `HELIX_EDGE_AUTH_SECRET` | Session cookie signing root |
| `HELIX_PORTAL_SECRET` | Shared-password app encryption key |
| `HELIX_INSTRUCTION_SECRET` | Shared edge→egress attestation key |
| `HELIX_INTERNAL_SECRET` | Shared edge↔portal internal-JWT key (the edge mints, the portal verifies) |
| `HELIX_EXCHANGE_SECRET` | Shared portal↔egress internal-JWT key (the portal mints, egress verifies) |
| `HELIX_EDGE_OIDC_PRIVATE_KEY` / `HELIX_EDGE_OIDC_CERTIFICATE` | Edge OIDC client certificate (base64 PEMs) |
| `HELIX_EDGE_OIDC_CLIENT_ID`, `HELIX_PORTAL_OIDC_AUDIENCE`, `HELIX_PORTAL_ADMIN_GROUP_ID`, `HELIX_AZX_CLI_CLIENT_ID`, `HELIX_AZX_WEB_CLIENT_ID` | The Entra values from [Entra setup](/deploy/entra-setup) — not secret, but env-sourced the same way |

Encoding rules live with the generation commands in
[Getting started](/deploy/getting-started#step-3-deploy-the-infrastructure)
(DSN passwords base64url; signing secrets standard base64).

Rotating any of these afterwards starts at the vault, not the environment —
see [Rotating a secret](/deploy/updates#rotating-a-secret).

## Runtime environment variables

Most runtime configuration is template-computed, not operator-set. The three
worth knowing are the ones the portal SPA reads at runtime (the SPA has no
build-time configuration at all):

| Variable | Set from | If absent |
| --- | --- | --- |
| `APP_PUBLIC_BASE` | `https://<appsDomain>` | The portal refuses to boot |
| `DEV_API_PUBLIC_BASE` | set when `deployDevGateway` | The SPA reports dev mode as disabled |
| `PLATFORM_MONTHLY_USD_CAP` | `platformMonthlyUsdCap` | No spend line on the Activity page |

The OAuth connections feature adds three more template-derived URLs —
each is the target app's ingress FQDN, so there is nothing to configure:

| Variable | App(s) | Set from | If absent |
| --- | --- | --- | --- |
| `EDGE_PORTAL_URL` | edge, dev-gateway | the portal's ingress FQDN | `/connections/*` proxy and consent surfaces answer fail-closed 503 |
| `PORTAL_EGRESS_URL` | portal | egress's ingress FQDN | the OAuth callback's code-exchange delegation is unwired; completion refuses |
| `AZURE_DELEGATED_KEY_VAULT_URL` | egress | the `kv-delegated` vault URI | no token store is built; delegated and service-account OAuth token operations fail closed |

The fetch-proxy body cap is set on every hop that enforces it, from one
parameter:

| Variable | App(s) | Set from | If absent |
| --- | --- | --- | --- |
| `EDGE_FETCH_MAX_BODY_BYTES` | edge, dev-gateway | `fetchMaxBodyMb` × 1 MiB | 10 MiB |
| `EGRESS_MAX_BODY_BYTES` | egress | `fetchMaxBodyMb` × 1 MiB | 10 MiB |

Background-jobs capacity runs on the platform defaults. The template sets
neither of these, so tuning one after sizing means adding it to that
container app in `main.bicep`:

| Variable | App(s) | Tunes | If absent |
| --- | --- | --- | --- |
| `EDGE_JOBS_LIMITS` | edge, dev-gateway | Submission attempts per app and environment, across the deployment, and the window length, as JSON: `{"submissionAttemptsPerAppEnv":10,"submissionAttemptsDeployment":100,"submissionWindowSeconds":60}` | Those defaults |
| `JOBS_LIMITS` | jobs | Unfinished, retained and running jobs, as JSON | The defaults in the jobs service's README |

Each value must be a positive whole number. An unknown key or a bad value
stops the service at boot with the variable named. The edge counts its
windows across all edge replicas. The dev gateway counts development
submissions in each replica's own memory, so each replica allows the full
limits and development traffic never uses up the production window. What a
change does to running work, and the measured figures to size against, are in
[Operating background jobs](/deploy/jobs#tune-capacity-limits).

The portal image also carries one setting for the app owner's Visitors view:

| Variable | Set from | If absent |
| --- | --- | --- |
| `PORTAL_GEOIP_DB_PATH` | the portal image (a DB-IP City Lite file downloaded at build) | Visit counts still work; approximate location reports itself unavailable |

The geolocation file is baked in when the portal image is built, so a new
monthly release arrives with the next image. If the download fails, the build
warns and continues, and the image ships without location. Pin a release with
the `GEOIP_DB_MONTH=YYYY-MM` build argument (a pinned release that can't be
downloaded fails the build), or pass `GEOIP_DB_MONTH=skip` to build without
one. DB-IP Lite is licensed CC-BY 4.0. The portal shows the required
attribution beside the location table; keep it if you change the UI. No visitor
address is sent anywhere, because the lookup reads the local file.

Per-service variables (OIDC endpoints, feature flags, database URLs) are read
in each service's `config.ts`: [`apps/edge/src/config.ts`](https://github.com/AZX-PBC-OSS/helix/blob/main/apps/edge/src/config.ts),
[`apps/portal/src/config.ts`](https://github.com/AZX-PBC-OSS/helix/blob/main/apps/portal/src/config.ts),
[`apps/egress/src/config.ts`](https://github.com/AZX-PBC-OSS/helix/blob/main/apps/egress/src/config.ts).

## Service-account OAuth

Configure these credentials in the portal, not in service environment variables.
App owners use Connection secrets; administrators use Secrets with the Global
scope and an explicit app grant. Choose the correct tier: the hosted app uses
`prod`, including a locally hosted app; the development gateway uses `dev`.

Prefer client credentials. Password grants are available only as a legacy
compatibility option. The portal stores the username/password and optional OAuth
client credentials separately from the immutable token endpoint and scopes.
Everyone using the connection exercises the same upstream account's permissions.

Create the secret, bind its name to the API origin in the app manifest, and
approve the request. Approval shows the token recipient as well as the resource
origin. Replacing the secret or adding a new environment requires another
manifest save and approval. Rotating credential values keeps the configuration
and clears issued tokens and failure state.

Status reflects actual calls: `temporary_failure` waits for a shared cooldown;
`needs_attention` requires credential rotation or replacement of incorrect
configuration. Revoking a refresh token alone is insufficient to disable access:
Helix can acquire another token using the stored credentials. Revoke the global
grant or delete the secret to stop new calls. Already dispatched requests can
finish.

Deploy the database migration first, egress second, and portal/API/UI writers
last. Keep the token retirement ledger and egress sweep during rollback. The
[contributor feature reference](https://github.com/AZX-PBC-OSS/helix/blob/main/docs/features/secrets-and-connections.md#service-account-oauth)
documents retry, custody, and rollout limits.

## Internal transport

Production internal service and telemetry URLs require HTTPS. Azure also enables
peer encryption behind Container Apps ingress. Application listeners remain HTTP
behind that managed boundary.

A deployment with its own authenticated service mesh can set
`HELIX_INTERNAL_TRANSPORT_MODE=mesh` and `HELIX_MESH_HTTP_ORIGINS` to a JSON array
of exact HTTP origins, for example `["http://egress.internal:8081"]`. Only listed
origins are exempt; wildcard hosts and path-based entries are refused. This is
an operator assertion that the mesh encrypts and authenticates the connection.
It does not configure a mesh or verify its protection. The default mode is
`https`; Azure deployments use that default without exceptions.

Mesh exceptions do not apply to databases, Blob, Key Vault, or identity providers.
Node database URLs in production require `sslmode=verify-full`; native Prisma
migration URLs use `sslmode=require&sslaccept=strict`. Update custom database
URLs before rolling out strict transport validation. Local development continues
to permit HTTP. Credential-free external API HTTP policy is unchanged.

Invalid service transport prevents startup. Invalid telemetry transport disables
export and logs a warning, while the service continues running. Managed identity
endpoints and container health probes remain platform-managed exceptions.
