# Custom jobs

**Status:** Proposed. Implements [ADR-0053](../adr/0053-app-authored-jobs.md); nothing here is built yet.
**Updated:** 2026-12-12.

ADR-0053 decides what custom jobs are and how they are contained. This document
specifies the interfaces that implement those decisions: the callback operations
the runner uses, the answers a job receives, the retry rules, the protocol between
the runner and its sandbox hosts, author tooling, the isolation self-check and the
deployment settings. Where this document and the ADR disagree, the ADR wins.

Values marked _from the spike_ are set from the evidence ADR-0053 requires before
intake opens.

## 1. Callback operations

The runner reaches the edge only through ADR-0045's signed jobs → edge callback.
Custom jobs add one operation per kind of `h.*` request. Every instruction binds
the server, operation, run id, request position and body hash, and is single-use.

| Operation | Signed request | Edge checks, in order | Answer to the runner |
|---|---|---|---|
| `fetch` | origin name, method, path, query, allowed headers, body | run record (I5); module approved; origin granted; delegated origins refused; background budget; fetch policy; mint the egress instruction | upstream status, allowed headers, body |
| `data.get` | scope, key | run record; read grant | status, value, version |
| `data.list` | scope, prefix, cursor | run record; ADR-0042 list grant | status, keys, cursor |
| `data.put` | scope, key, value, precondition | run record; write grant; jobs-only prefixes allow runs; background write budget; CAS | status, version |
| `data.append` | collection, item, effect key | run record; collection grant | status |
| `llm` | model, messages, options | run record; model allowed; background LLM budget | status, streamed body |
| `module.source` | module hash | run record; hash is the one the run record pins | module source |

- **Same policy cores as the browser path.** Each operation calls the same edge
  code a `/_api/*` route uses, with explicit run authority instead of a session.
  The edge never fabricates a session.
- **Egress enforces non-`GET` fetches.** The edge signs the method, path, query
  and credential destination, and egress refuses anything that differs.
- **LLM answers stream.** The edge pipes the upstream stream to the runner without
  buffering it. The runner assembles the full answer before recording it.
- **Answer size.** Each answer is capped at a limit _from the spike_, below the
  frame cap in section 4. An answer over the cap is a refusal, not a truncated
  answer.
- **Attribution.** Writes and appends record `jobRunId` and the run's owner.
  Collection rows written by a run carry no IP hash or user agent, and carry the
  effect key (section 3) in `meta`.

## 2. Answers and refusals

Every `h.*` request resolves to one answer shape. The types are published with
the app contracts package ([ADR-0056](../adr/0056-published-app-contracts.md)).

```ts
type Answer<T = unknown> = {
  status: number;   // the upstream's or data store's HTTP status
  body: T | null;   // parsed JSON when the content type is JSON, otherwise text; null when empty
  version?: string; // app-data reads and writes: the record's ETag
};
```

- A missing app-data key is `{ status: 404, body: null }` for `get`, everywhere.
- A successful `put` is `{ status: 200 or 201, body: null, version }`. A failed
  precondition is `{ status: 412, body: null }`.
- An upstream 4xx or 5xx is an answer with that status and body.
- **Platform refusals are not answers.** The callback answers the runner with a
  refusal code, and the runner ends the run with the matching ADR-0053 outcome
  (`refused_budget`, `outbound_quota_exceeded`, `outbound_forbidden`,
  `approval_revoked`, `refused_ceiling` and so on). Job code never sees them.

## 3. Retries and repeated effects

The runner classifies every failure before the job sees anything.

| Failure | What the runner does |
|---|---|
| Upstream `429` | Halves the origin's pace, honours `Retry-After`, retries up to 5 times, then hands the 429 to the job as an answer |
| LLM rate limit for a short window | Waits for the window and retries; it does not end the run |
| `503` or network error, request known not to have reached the upstream | Retries with back-off, for every operation |
| `503` or network error, request may have reached the upstream | Retries reads, data writes (which carry a precondition) and LLM calls. A non-`GET` fetch is not retried: the job gets the failure as an answer |
| Daily budget exhausted, module revoked, stale generation, run stopped | Ends the run with the matching outcome |

Effects are at-least-once (ADR-0053 Decision 8):

- **Effect key.** Each request has a key, `<runId>:<position>`, where position is
  the request's place in the history. `fetch` sends it as `Idempotency-Key`;
  `data.append` stores it in the row's `meta`.
- **History writes.** The runner appends the answers to data writes, LLM calls and
  non-`GET` fetches to the history before its next dispatch. Answers to reads may
  be batched.
- **Own-write `412`.** After a crash, a replayed `put` can fail its precondition
  because of its own earlier write. Job code re-reads and writes again.

## 4. Sandbox protocol

Newline-delimited JSON between the runner and its sandbox hosts over the pool's
private network, multiplexed by request id.

| Operation | The runner sends | The sandbox host returns |
|---|---|---|
| `assign` | the app id the process serves | acknowledgement |
| `open` | run id, module source, input, limits, fuel per step | the first step's requests |
| `step` | the step's answers, fuel for the step | new requests, or the result, plus any `h.now()`/`h.random()` values |
| `replay` | the history, in chunks | the requests of the first step with no recorded answer |
| `close` | run id | — |

- **One app per process.** The runner sends `assign` once, when it starts the
  process. It refuses any later frame that names a run of another app, and closes
  the connection.
- **Frames.** Every frame is capped at the frame cap (proposed 8 MiB), parsed,
  matched to an outstanding request id and validated like a request. A replay
  sends the history as a sequence of `replay` frames, each within the cap; the
  host answers after the last.
- **Recorded values.** The runner appends sandbox-produced `h.now()` and
  `h.random()` values to the history and sends them back on replay.
- **Supervision.** A supervisor reaps sandbox hosts if the runner dies, and their
  runs replay elsewhere.

## 5. Author tooling

- **Owner routes.** Alongside ADR-0045's poll, cancel and result routes, the
  owner can read `GET /_api/jobs/modules/:jobId/logs` and
  `GET /_api/jobs/modules/:jobId/history`, under the same exact-owner rule and
  retention as the result.
- **CLI.** `helix jobs logs <jobId>`, `helix jobs history <jobId>` (writes the
  history as JSON), and `helix jobs replay <history.json> --module <file>`, which
  replays a history against a module on the Helix-built engine and reports the
  first mismatch.
- **Tab driver.** The client-side driver runs a module in the tab on the same
  versioned `.wasm` the sandbox pool runs, with `h.*` requests sent through
  `/_api/*`. How the driver obtains the `.wasm` within the app's CSP is part of
  the implementing change.
- **Replay side effects.** `h.log` and `h.progress` take effect only the first
  time a step runs. During replay they do nothing.
- **Discovery.** `helix capabilities` reports custom jobs as available only when
  the install deploys them, and lists the operator's defaults for background
  budgets and concurrency.

## 6. Isolation self-check

Each sandbox host runs the check when it starts and then periodically (interval
_from the spike_). Every probe below must fail, except the last:

| Probe | Pass when |
|---|---|
| Resolve a public DNS name | resolution fails |
| Open a TCP connection to a public IP address | the connection fails |
| Reach the cloud metadata endpoint, `169.254.169.254` | the connection fails |
| Reach a managed identity endpoint | the connection fails, and `IDENTITY_ENDPOINT` is unset |
| Reach an Azure Blob Storage host | the connection fails |
| Reach the runner | the connection succeeds |

On any failure the host refuses runs and reports it. The module service's
`/health` carries a `sandbox_isolation` check that is `degraded` while any host
fails, and custom-job intake on the install stays closed until it passes. An
install that is not on Azure meets the same table; the Azure-specific rows become
that platform's metadata and identity endpoints and object store.

## 7. Deployment

- **`deployCustomJobs`** (Bicep, off by default) requires `deployJobs` and
  deploys:
  - the runner, beside the `jobs` service;
  - an ACA environment and subnet for the sandbox pool, with an NSG that denies
    outbound traffic except the registry's private endpoint and the platform
    addresses ACA needs (_from the spike_);
  - a private container registry with a private endpoint in the VNet, into which
    the release pipeline copies the pool image.
- **Operator settings:** default background budgets, the per-app concurrency
  limit, per-run limits, per-origin paces, fuel per step and the watchdog limit.
- **Dynamic sessions.** If the spike shows ACA dynamic sessions with egress
  disabled fit the pool, they replace the pool environment, and this section
  changes with that decision.
