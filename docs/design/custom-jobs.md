# Custom jobs

**Status:** Proposed. Implements [ADR-0053](../adr/0053-app-authored-jobs.md); nothing here is built yet.
**Updated:** 2026-12-15.

ADR-0053 decides what custom jobs are and how they are contained. This document
specifies the interfaces that implement those decisions: the callback operations
the runner uses, the answers a job receives, the retry rules, the protocol between
the runner and its sandbox hosts, author tooling, the isolation self-check, the
deployment settings and the restore steps. Where this document and the ADR
disagree, the ADR wins.

Values marked _from the spike_ are set from the evidence ADR-0053 requires before
intake opens.

## 1. Callback operations

The runner reaches the edge only through ADR-0045's signed jobs → edge callback.
Custom jobs add one operation per kind of `h.*` request, plus the module source
and the end-of-run report. Every instruction binds the server, operation, root run
id, child path, request position and body hash, and is single-use.

| Operation | Signed request | Edge checks, in order | Answer to the runner |
|---|---|---|---|
| `fetch` | origin name, method, path, query, allowed headers, body | run record (I5); module approved and in the live version; origin granted; delegated origins refused; background request budget; fetch policy; mint the egress instruction with the effect key | upstream status, allowed headers, body |
| `data.get` | scope, key | run record; read grant; background request budget | status, value, version |
| `data.list` | scope, prefix, cursor | run record; ADR-0042 list grant; background request budget | status, keys, cursor |
| `data.put` | scope, key, value, precondition | run record; write grant; jobs-only prefixes allow runs; background write budget; CAS | status, version; on `412`, the current version |
| `data.append` | collection, item, effect key | run record; collection grant; background write budget; insert with the run id and effect key, `ON CONFLICT DO NOTHING` | status (a repeat answers as the first did) |
| `llm` | model, messages, options | run record; model allowed; background LLM budget | status, streamed body |
| `module.source` | module hash | run record; hash is the one the run record pins | module source |
| `run.end` | outcome code | run record; sets the stopped mark. Idempotent; the runner retries it until acknowledged | acknowledgement |

- **Run record.** The callback names the root run; a child's requests carry its
  child path. The edge reads the record from the database on every callback, and
  refuses one whose server is not the instruction's signer.
- **Server per route.** The existing `jobs:fetch` callback accepts only claims
  whose qualified type is one of the app's granted platform `jobs.types`, so a
  `modules:*` claim is refused there. The operations above accept only the server
  the run record names. The implementing change replaces the existing test that
  expects a second configured server to use the `jobs:fetch` callback with tests
  that refuse the wrong server on each route.
- **Same policy cores as the browser path.** Each operation calls the same edge
  code a `/_api/*` route uses, with explicit run authority instead of a session.
  The edge never fabricates a session.
- **Request sizes.** Each operation accepts the same request size as the matching
  `/_api/*` route: an app-data value up to the shared-data value limit, a fetch
  body up to the fetch proxy's limit, an LLM request up to the gateway's limit.
- **Egress enforces non-`GET` fetches.** The edge signs the method, path, query
  and credential destination, and egress refuses anything that differs.
- **Budget accounting.** The edge checks the background counters before dispatch
  and records actual use after the answer: writes only on success, LLM calls by
  their actual cost. Rows in `gateway_calls` carry `jobRunId`, and the browser
  budget readers skip them.
- **LLM answers stream.** The edge pipes the upstream stream to the runner without
  buffering it. The runner assembles the full answer before recording it.
- **Answer size.** Each answer is capped at a limit _from the spike_, below the
  frame cap in section 4. An answer over the cap reaches the job as an answer with
  its status, no body and `error: "too_large"`, because the upstream may already
  have acted.
- **Envelope.** The callback's own status says whether the edge performed the
  operation. An upstream's status, including a `503`, travels inside the answer,
  so the runner never confuses an upstream failure with a platform one.

## 2. Answers and refusals

Every `h.*` request resolves to one answer shape. The types are published with
the app contracts package ([ADR-0056](../adr/0056-published-app-contracts.md)).

```ts
type Answer<T = unknown> = {
  status: number;   // the upstream's or data store's HTTP status; 0 when no reply arrived
  body: T | null;   // parsed JSON when the content type is JSON, otherwise text; null when empty
  version?: string; // app-data reads and writes: the record's ETag
  error?: "transport" | "too_large"; // set only when status alone cannot describe the answer
};
```

- A missing app-data key is `{ status: 404, body: null }` for `get`, everywhere.
- A successful `put` is `{ status: 200 or 201, body: null, version }`. A failed
  precondition is `{ status: 412, body: { currentVersion } }`, where
  `currentVersion` is `null` when the key is absent. A writer without read access
  needs it to retry.
- An LLM answer's body is the non-streaming `/_api/llm/chat` response: `model`,
  `content`, `stopReason`, `usage`.
- An upstream 4xx or 5xx is an answer with that status and body.
- A request that may have reached the upstream but got no reply is
  `{ status: 0, body: null, error: "transport" }`. The job cannot know whether it
  took effect.
- **Platform refusals are not answers.** The callback answers the runner with a
  refusal code, and the runner ends the run with the matching ADR-0053 outcome
  (`refused_budget`, `request_refused`, `outbound_forbidden`, `approval_revoked`,
  `app_stopped`, `module_removed`, `refused_ceiling` and so on). Job code never
  sees them.

## 3. Retries and repeated effects

The runner classifies every failure before the job sees anything. Retry counts
marked _proposal_ are set by the decision ADR-0053 lists.

| Failure | What the runner does |
|---|---|
| Upstream `429` | Slows the origin's pace, honours `Retry-After`, retries a bounded number of times (_proposal_), then hands the 429 to the job |
| LLM rate limit for a short window | Waits for the window and retries, within the run's deadline |
| Any other upstream status, including `503` | An answer; not retried by the runner |
| Platform `503` or network error, request known not to have reached the upstream | Retries with back-off up to a bounded count (_proposal_), for every operation, then hands the job a transport-failure answer |
| Platform `503` or network error, request may have reached the upstream | Retries reads, `data.put` (its precondition makes a repeat safe), `data.append` (its effect key makes a repeat a no-op) and LLM calls, up to the same bound. A non-`GET` fetch is not retried: the job gets a transport-failure answer |
| Budget exhausted, module revoked or removed, stale generation, run stopped | Ends the run with the matching outcome |

Effects are at-least-once (ADR-0053 Decision 8):

- **Effect key.** Each request has a key, `<rootRunId>:<childPath>:<position>`,
  where the root's child path is empty and position is the request's place in its
  own history. Replay reproduces it.
- **Fetch.** The edge puts the key on the egress instruction as
  `Idempotency-Key`, after the request headers have passed the header safelist,
  which does not admit that header from the job. Egress forwards it to the
  upstream.
- **Append.** The edge stores the key in the row's `effect_key` column; the
  partial unique index on app, collection and effect key turns a repeat into a
  no-op.
- **History writes.** The runner appends the answers to data writes, LLM calls and
  non-`GET` fetches to the history before its next dispatch. Answers to reads may
  be batched.
- **Own-write `412`.** After a crash, a replayed `put` can fail its precondition
  because of its own earlier write. Job code re-reads, re-applies its change and
  writes again.

## 4. Sandbox protocol

Newline-delimited JSON between the runner and its sandbox hosts over the pool's
private network, multiplexed by request id. The runner opens every connection;
hosts open none.

| Operation | The runner sends | The sandbox host returns |
|---|---|---|
| `assign` | the app id and environment the process serves | acknowledgement |
| `open` | root run id, child path, export name, module source, input, limits, fuel per step | a step result |
| `step` | the step's answers, in chunks with the last marked `final`; fuel for the step | a step result |
| `replay` | the history, in chunks with the last marked `final` | the step result of the first step with no recorded answer |
| `probe` | — | the self-check's results (section 6) |
| `close` | run id | — |

A **step result** is the requests the run now waits on, or its result, or the
error it threw; plus any `h.now()` and `h.random()` values it recorded, `h.log`
lines and `h.progress` values. `open` returns the same shape, so a job that
records a value or returns before its first request is handled like any other
step.

- **One app and environment per process.** The runner sends `assign` once, when
  the process starts. It refuses any later frame that names a run of another app
  or environment, and closes the connection.
- **Frames.** Every frame is capped at the frame cap (proposed 8 MiB), parsed,
  matched to an outstanding request id and validated like a request. Answers for a
  live step and a replayed history are both split across frames within the cap,
  keeping their order; the host acts only on the frame marked `final`.
- **Recorded values.** The runner appends sandbox-produced `h.now()` and
  `h.random()` values to the history and sends them back on replay.
- **Logs and progress.** The runner keeps them from a step the first time it runs,
  and drops them from steps it already holds in the history.
- **Starting and reaping hosts.** Under package A (ADR-0053 Decision 7), each
  dynamic session is one app and environment's host, started and stopped through
  the sessions API. Under package B, a supervisor in each pool container starts
  hosts under fresh uids on the runner's request and reaps them if the runner
  dies; their runs replay elsewhere. The supervisor accepts only `start` and
  `stop` from the runner and nothing from hosts.

## 5. Author tooling

- **Owner routes.** Alongside ADR-0045's poll, cancel and result routes, the
  owner can read `GET /_api/jobs/modules/:jobId/logs` and
  `GET /_api/jobs/modules/:jobId/history`, under the same exact-owner rule and
  retention as the result. The result route's size limit for the module service
  is the custom-job result limit; `jobs:fetch` keeps 64 KiB.
- **CLI.** `helix jobs logs <jobId>`, `helix jobs history <jobId>` (writes the
  history as JSON), and `helix jobs replay <history.json> --module <file>`, which
  replays a history against a module on the Helix-built engine and reports the
  first mismatch. How the first two authenticate as the run's owner is ADR-0053
  open question 8.
- **Testing.** Authors test a module with a server run, for example in the app's
  development environment, read its logs and history, and replay the history
  locally. Nothing runs modules
  in a browser tab.
- **Replay side effects.** `h.log` and `h.progress` take effect only the first
  time a step runs. During replay they do nothing.
- **Discovery.** `helix capabilities` reports custom jobs as available only when
  the install deploys them, and lists the operator's defaults for background
  budgets and per-app limits. The deploy skill points there and states no
  availability itself.
- **Adopting jobs-only.** Records browsers wrote under a prefix before it became
  jobs only stay there. Write job output to a new prefix, or rebuild the old one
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
| Answer the runner's `probe` on the connection the runner opened | the answer arrives |

On any failure the host refuses runs and reports it. The module service's
`/health` carries a `sandbox_isolation` check that is `degraded` while any host
fails, and custom-job intake on the install stays closed until it passes. An
install that is not on Azure meets the same table; the Azure-specific rows become
that platform's metadata and identity endpoints and object store.

## 7. Deployment

- **`deployCustomJobs`** (Bicep, off by default) requires `deployJobs` and
  deploys the runner, beside the `jobs` service, and the sandbox pool in the
  package the spike selects:
  - **Package A:** an ACA dynamic sessions pool with egress disabled, one session
    per app and environment.
  - **Package B:** an ACA environment and subnet for the pool, with an NSG that
    denies outbound traffic except the registry's private endpoint and the
    platform addresses ACA needs (_from the spike_), and a private container
    registry with a private endpoint in the VNet, into which the release pipeline
    copies the pool image.
- **Operator settings:** default background budgets, the per-app limits on
  executing steps and requests in flight, per-run limits, per-origin paces, fuel
  per step, the interrupt deadline and the watchdog limit.

## 8. Restores

- **`helix` database.** Before the edge and the job services take traffic again:
  1. keep job callbacks closed (the module service and `jobs` workers stopped);
  2. raise every app's `jobsGeneration` by 1,000,000;
  3. mark every in-progress custom-job run ended with `restored` in the module
     service's database;
  4. confirm every edge replica has loaded the new values, then start the workers.

  The jump fences every run that existed before the restore, so step 3 only gives
  their owners the right outcome. `jobs:fetch` runs fail the generation check as
  ADR-0045 maps it.
- **Module-service database.** Before the runner starts, stop every run that was
  in progress at the time of the backup: mark it ended with `restored` and send
  `run.end` for it once the runner is up. Owners can start the work again.
