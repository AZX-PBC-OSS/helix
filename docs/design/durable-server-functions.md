# Durable server functions

**Status:** Proposed. Implements [ADR-0053](../adr/0053-app-authored-jobs.md); nothing here is built yet.
**Updated:** 2026-12-21.

ADR-0053 decides what durable server functions are and how they are contained.
Each run of a function is a durable job on ADR-0045's jobs plane, served by the
job server `functions`, so the wire routes below are ADR-0045's routes. This document
specifies the interfaces that implement those decisions: the callback operations
the runner uses, the answers a function receives, the retry rules, the protocol between
the runner and its sandbox hosts, author tooling, the isolation self-check, the
deployment settings and what a restore means. Where this document and the ADR
disagree, the ADR wins.

Values marked _from the spike_ are set from the evidence ADR-0053 requires before
intake opens.

## 1. Callback operations

The runner reaches the edge only through ADR-0045's signed jobs → edge callback.
Server functions add one operation per kind of `h.*` request, plus the function source
and the end-of-run report. Every instruction binds the server, operation, root run
id, child path, request position and body hash, and is single-use.

"Run checks" below means: the run record exists, is accepted (not pending or
stopped), is within its deadline and on the app's current generation, names the
signing server, and matches the callback's app, environment and owner (ADR-0053
I5). "Function live" means: the function is still approved and still in the app's
live version.

| Operation | Signed request | Edge checks, in order | Answer to the runner |
|---|---|---|---|
| `fetch` | URL, method, allowed headers, body | run checks; function live; origin granted; delegated origins refused; background request budget; fetch policy; mint the egress instruction | upstream status, headers that pass the response blocklist, body |
| `data.get` | scope, key | run checks; function live; read grant; background request budget | status, value, version |
| `data.list` | scope, prefix, cursor | run checks; function live; ADR-0042 list grant; background request budget | status, keys, cursor |
| `data.put` | scope, key, value, precondition | run checks; function live; write grant; server-only prefixes allow runs; background write budget; CAS | status, version; on `412`, the current version |
| `data.append` | collection, item, effect key | run checks; function live; collection grant; background write budget; insert with the run id and effect key, `ON CONFLICT DO NOTHING` | status (a repeat answers as the first did) |
| `llm` | model, messages, options | run checks; function live; model allowed; background LLM budget, reserving the call's maximum cost | status, streamed body |
| `function.source` | source hash | run checks; the hash is the one the run record pins; read from the pinned version's stored bundle | function source |
| `run.end` | outcome code | signing server, app, environment and owner match the record; **not** the stopped mark, deadline, generation or function. Sets the stopped mark, or acknowledges one already set | acknowledgement |

- **Pending runs.** A callback for a run whose record is still pending (the edge
  has forwarded it but not yet recorded the functions service's confirmation)
  answers with a retryable refusal. The runner's platform retries in section 3
  cover the gap.
- **Server per route.** The existing `jobs:fetch` callback accepts only claims
  whose qualified type is one of the app's granted platform `jobs.types`, so a
  `functions:*` claim is refused there. The operations above accept only the server
  the run record names. The implementing change replaces the existing test that
  expects a second configured server to use the `jobs:fetch` callback with tests
  that refuse the wrong server on each route.
- **Same policy cores as the browser path.** Each operation calls the same edge
  code a `/_api/*` route uses, with explicit run authority instead of a session.
  The edge never fabricates a session.
- **Body limits.** Each operation reads at most the matching `/_api/*` route's
  request limit plus room for the operation's envelope: an app-data value up to
  the shared-data value limit, a fetch body up to the fetch proxy's limit, an LLM
  request up to the gateway's limit. This replaces ADR-0045's fixed 64 KiB
  callback read for these operations; the `jobs:fetch` callback keeps it.
- **Egress enforces non-`GET` fetches.** The edge signs the method, path, query
  and credential destination, and egress refuses anything that differs.
- **Budget accounting.** The edge checks the background counters before dispatch
  with a read that does not increment, and records actual use after the answer:
  writes only on success. An LLM call reserves its maximum cost (input plus its
  maximum output tokens, or the gateway's default maximum, priced) before
  dispatch and is corrected to its actual cost after the answer. Amounts are
  micro-dollars in a 64-bit counter column. The rolling-hour limit of the tab's
  LLM budget applies to the background LLM budget too. Rows in `gateway_calls`
  carry `jobRunId`, and the browser budget readers skip them.
- **LLM answers stream.** The edge pipes the upstream stream to the runner without
  buffering it. The runner assembles the full answer before recording it.
- **Answer size.** Each answer is capped at a limit _from the spike_, below the
  frame cap in section 4. An answer over the cap reaches the function as an answer with
  its status, no body and `error: "too_large"`, because the upstream may already
  have acted.
- **Envelope.** The callback's own status says whether the edge performed the
  operation. An upstream's status, including a `503`, travels inside the answer,
  so the runner never confuses an upstream failure with a platform one.

## 2. Answers and refusals

Every `h.*` request resolves to one answer shape, except `h.child`, which
resolves to the child's return value. The types are published with the app
contracts package ([ADR-0056](../adr/0056-published-app-contracts.md)).

```ts
type Answer<T = unknown> = {
  status: number;   // the upstream's or data store's HTTP status; 0 when no reply arrived
  body: T | null;   // parsed JSON when the content type is JSON, otherwise text; null when empty
  headers?: Record<string, string>; // fetch only: response headers that pass the blocklist
  version?: string; // app-data reads and writes: the record's ETag
  error?: "transport" | "too_large"; // set only when status alone cannot describe the answer
};

// h.child rejects with this when the child itself fails.
type ChildError = Error & {
  code: "job_error" | "engine_limit" | "nondeterminism";
  message: string;  // the child's error message, capped at 1 KiB
};
```

- **Status alone does not mean a body arrived.** An answer over the size cap
  keeps its status and has `body: null` with `error: "too_large"`. Function code checks
  `error` and the body's type before using it.
- A missing app-data key is `{ status: 404, body: null }` for `get`, everywhere.
- A successful `put` is `{ status: 200 or 201, body: null, version }`. A failed
  precondition is `{ status: 412, body: { currentVersion } }`, where
  `currentVersion` is `null` when the key is absent. A writer without read access
  needs it to retry. A value over the shared-data value limit is an answer with
  status `400`, as the browser route gives.
- An LLM answer's body is the non-streaming `/_api/llm/chat` response: `model`,
  `content`, `stopReason`, `usage`.
- An upstream 4xx or 5xx is an answer with that status and body.
- A request that may have reached the upstream but got no reply is
  `{ status: 0, body: null, error: "transport" }`. The function cannot know whether it
  took effect.
- **A child's own failure** (an error it throws, an engine limit, or
  `nondeterminism`) rejects the parent's `h.child` promise with a `ChildError`.
  The runner records it in the parent's history as the answer to that request,
  as `{ child: { error: { code, message } } }`, so replay rejects the same way.
- **Platform refusals are not answers.** The callback answers the runner with a
  refusal code, and the runner ends the root run and all its children with the
  matching ADR-0053 outcome (`refused_budget`, `request_refused`,
  `outbound_forbidden`, `approval_revoked`, `app_stopped`, `function_removed`,
  `refused_ceiling` and so on). Function code never sees them.

## 3. Retries and repeated effects

The runner classifies every failure before the function sees anything. Retry counts
marked _proposal_ are set by the decision ADR-0053 lists.

| Failure | What the runner does |
|---|---|
| Upstream `429` | Slows the origin's pace, honours `Retry-After`, retries a bounded number of times (_proposal_), then hands the 429 to the function |
| LLM rate limit for a short window | Waits for the window and retries, within the run's deadline |
| Any other upstream status, including `503` | An answer; not retried by the runner. The function decides whether to try again |
| Platform `503` or network error, request known not to have reached the upstream, or a pending run | Retries with back-off up to a bounded count (_proposal_), for every operation, then hands the function a transport-failure answer |
| Platform `503` or network error, request may have reached the upstream | Retries reads, `data.put` (its precondition makes a repeat safe), `data.append` (its effect key makes a repeat a no-op) and LLM calls, up to the same bound. A non-`GET` fetch is not retried: the function gets a transport-failure answer |
| Budget exhausted, function revoked or removed, stale generation, run stopped | Ends the run with the matching outcome |

Effects are at-least-once (ADR-0053 Decision 8):

- **Effect key.** Each request has a key, `<rootRunId>:<childPath>:<position>`,
  where the root's child path is empty and position is the request's place in its
  own history. Replay reproduces it.
- **Fetch idempotency keys.** `idempotency-key` joins the request header safelist
  in `packages/shared/src/fetch.ts`, for browser apps and server functions alike. If the function
  sets one, the edge forwards it unchanged. If it sets none, the edge adds
  `Idempotency-Key: <hex SHA-256 of the effect key>` to every non-`GET` fetch, on
  the egress instruction, so the upstream sees a stable key but no run id. `GET`
  fetches carry none.
- **Retrying a POST from function code.** A second `h.fetch` is a new request at a new
  position, so the automatic key differs and the upstream may act twice. A function
  that wants a safe retry picks a key before its first attempt (from its input or
  `h.random()`) and sends the same key on every attempt.
- **Append.** The edge stores the key in the row's `effect_key` column; the
  partial unique index on app, collection and effect key turns a repeat into a
  no-op.
- **Save before effect.** Before dispatching any write, append, LLM call or
  non-`GET` fetch, the runner saves every answer it has delivered and every clock
  reading and seed it has sent. Read answers may be batched only between effects.
  So a replay always rebuilds the request that was actually sent under each
  effect key.
- **Own-write `412`.** A resent `put`, after a crash or after the runner retried
  an uncertain platform failure, can fail its precondition because of its own
  earlier write. Function code re-reads, re-applies its change and writes again. For a
  create-only `put` (`ifNoneMatch: "*"`), a `412` may mean the function's own record
  is already there; author guidance says so.

## 4. Sandbox protocol

The runner drives every exchange; hosts open no connections. Under package B
(ADR-0053 Decision 7) the transport is newline-delimited JSON on connections the
runner opens over the pool's private network, multiplexed by request id. Under
package A it is HTTPS requests to the session pool's endpoint, authorised by an
Entra token for the runner's identity; the spike shows how these operations map
onto request and response exchanges and the pool's idle cooldown (evidence
item 5).

Each run instance is named by an **instance id**: the root run id and child path.

| Operation | The runner sends | The sandbox host returns |
|---|---|---|
| `assign` | the app id and environment the process serves | acknowledgement |
| `open` | instance id, engine build, export name, function source, input, limits, fuel per step, the first clock reading and seed | a step result |
| `step` | instance id; the step's answers, in chunks with the last marked `final`; fuel; the step's clock reading and seed | a step result |
| `replay` | everything `open` sends, then the history in chunks with the last marked `final` | the step result of the first step with no recorded answer |
| `probe` | — | the self-check's results (section 6) |
| `close` | instance id | — |

A **step result** is the requests the instance now waits on, or its return
value, or the error it threw; plus `h.log` lines and `h.progress` values. It is
chunked like answers when it carries a large request body, with the last chunk
marked `final`, and the runner caps the total size of one step's requests at the
largest request the callback accepts. `open` returns the same shape, so a function that
returns before its first request is handled like any other step.

- **One app and environment per process.** The runner sends `assign` once, when
  the process starts. It refuses any later frame that names an instance of
  another app or environment, and closes the connection.
- **Engine builds.** A host holds the engine builds of its live runs, and refuses
  an `open` or `replay` naming a build it does not hold. `replay` rebuilds a fresh
  instance on the build pinned in the run header.
- **Frames.** Every frame is capped at the frame cap (proposed 8 MiB), parsed,
  matched to an outstanding request and instance and validated like a request.
  Chunks keep their order, and the receiver acts only on the frame marked `final`.
  An approved function always fits in one `open` frame, because the portal refuses
  at deploy a function over the function size limit.
- **Time and randomness.** The runner supplies each step's clock reading and a
  random seed from its own secure generator, and records both with the step. The
  prelude makes `h.now()` return the step's reading and seeds `h.random()`'s
  generator from the step's seed, so replay reproduces both from the history. The
  sandbox produces no values the runner must trust.
- **Logs and progress.** The runner keeps them from a step the first time it runs,
  and drops them from steps it already holds in the history.
- **Starting and reaping hosts.** Under package A, each dynamic session is one app
  and environment's host, started and stopped through the sessions API. Under
  package B, a supervisor in each pool container starts hosts under fresh uids on
  the runner's request and reaps them if the runner dies; their runs replay
  elsewhere. The supervisor accepts only `start` and `stop` from the runner and
  nothing from hosts.

## 5. Author tooling

- **Owner routes.** Alongside ADR-0045's poll, cancel and result routes, the
  owner can read `GET /_api/jobs/functions/:jobId/logs` and
  `GET /_api/jobs/functions/:jobId/history`. For `functions:*` runs all five routes
  check only that the caller passes the app's access gate and is the run's
  recorded owner, within retention; they do not check that the function is still
  approved or present. Today the edge builds these routes' allowed types from
  `jobs.types` (`apps/edge/src/gateway/jobs.ts`) and the jobs service refuses a
  record whose type is absent (`apps/jobs/src/observation.ts`,
  `apps/jobs/src/cancellation.ts`); for the functions service the edge sends the
  caller's identity and the functions service checks the run's owner instead. The
  result route's size limit for the functions service is the server-function result
  limit; `jobs:fetch` keeps 64 KiB.
- **Dev-tier runs.** `POST <dev gateway>/<slug>/_api/jobs/functions/types/<function>`
  with a dev token takes `{ input, source }`, and `helix functions run --dev <function>`
  sends the local function file. The function name must be approved in the manifest;
  the source must fit the function size limit and is pinned by hash for the run and
  its children. The run uses dev data, budgets and secrets, and `startableBy` is
  not applied. Its background budget is counted the way the dev gateway counts its
  other budgets.
- **CLI.** `helix functions logs <jobId>`, `helix functions history <jobId>` (writes the
  history as JSON), and `helix functions replay <history.json> --source <file>`, which
  replays a history against a function on the Helix-built engine and reports the
  first mismatch. How the first two authenticate as the run's owner is ADR-0053
  open question 7.
- **Testing.** Authors run new function code in the dev tier, read its logs and
  history, and replay the history locally. Nothing runs functions in a browser tab.
- **Replay side effects.** `h.log` and `h.progress` take effect only the first
  time a step runs. During replay they do nothing.
- **Discovery.** `helix capabilities` reports server functions as available only when
  the install deploys them, and lists the operator's defaults for background
  budgets, per-app limits and the per-owner cap. The deploy skill points there and
  states no availability itself.
- **Adopting server-only.** Records browsers wrote under a prefix before it became
  server only stay there. Write function output to a new prefix, or rebuild the old one
  with a full run before readers trust it.

## 6. Isolation self-check

Each sandbox host runs the check when it starts and then periodically (interval
_from the spike_). At deploy, and after every pool image update, the runner starts
a probe host that runs only the check, so a fresh install can open intake before
any app has a run. Every probe below must fail, except the last:

| Probe | Pass when |
|---|---|
| Resolve a public DNS name | resolution fails |
| Open a TCP connection to a public IP address | the connection fails |
| Reach the cloud metadata endpoint, `169.254.169.254` | the connection fails |
| Reach a managed identity endpoint | the connection fails, and `IDENTITY_ENDPOINT` is unset |
| Reach an Azure Blob Storage host | the connection fails |
| Answer the runner's `probe` on the runner's connection or request | the answer arrives |

On any failure the host refuses runs and reports it. The functions service's
`/health` carries a `sandbox_isolation` check that is `degraded` while any host
fails, and server-function intake on the install stays closed until it passes. An
install that is not on Azure meets the same table; the Azure-specific rows become
that platform's metadata and identity endpoints and object store.

## 7. Deployment

- **`deployServerFunctions`** (Bicep, off by default) requires `deployJobs` and
  deploys the runner, beside the `jobs` service, and the sandbox pool in the
  package the spike selects:
  - **Package A:** an ACA dynamic sessions pool with egress disabled, one session
    per app and environment, and a role for the runner's identity on the pool.
  - **Package B:** an ACA environment and subnet for the pool, with an NSG that
    denies outbound traffic except the registry's private endpoint and the
    platform addresses ACA needs (_from the spike_), and a private container
    registry with a private endpoint in the VNet, into which the release pipeline
    copies the pool image.
- **The functions service's database** is created on the same PostgreSQL Flexible
  Server as the `helix` and jobs databases.
- **Operator settings:** default background budgets, the per-app limits on
  executing steps and requests in flight, the per-owner cap on unfinished runs,
  per-run limits, per-origin paces, fuel per step, the interrupt deadline and the
  watchdog limit.

## 8. Restores

All Helix databases live on one Flexible Server, and a point-in-time restore
restores the whole server to one moment, so run records, histories, generations
and the lifecycle outbox stay consistent with each other. Restoring one database
alone is unsupported.

After a restore, runs in progress at the restore point resume from their
histories and can repeat calls made since then, as ADR-0045's jobs already can.
An operator who wants to avoid repeats cancels all unfinished background work, in
both job services, before reopening intake.
