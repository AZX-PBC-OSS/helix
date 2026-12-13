# 0053. Custom jobs: app code that keeps working on the server, run in QuickJS compiled to WebAssembly

**Status:** Proposed _(2026-10-30; from a customer team, for review by the Helix owners. Revised 2026-12-12 after a panel review: [review](../reviews/2026-12-10-app-jobs-panel-review.md))_

**Related:**
- ADR [0045](0045-app-triggered-durable-jobs-plane.md) and [`docs/design/background-jobs-plane.md`](../design/background-jobs-plane.md): the jobs plane. Custom jobs are a **second named job service** under its 2026-10-13 amendment. The design's §6 says "blocking or uncooperative future job code needs its own isolation/execution decision"; this ADR is that decision, and supersedes ADR-0045's "app-authored job code" non-goal for this shape only.
- [`docs/design/custom-jobs.md`](../design/custom-jobs.md): the callback operations, answer shape, retry rules, replay protocol and author tooling that implement this ADR.
- ADR [0020](0020-static-only-apps-v1.md): relaxed for this one surface.
- App-data a job may touch: ADRs [0015](0015-app-data-three-scope-model.md), [0041](0041-app-data-write-concurrency.md), [0042](0042-shared-prefix-grants-and-list-verb.md).
- Approval and version pinning: ADRs [0016](0016-capability-manifest-approval-classifier.md), [0018](0018-deploy-model-immutable-versions.md).
- Delegated connections stay refused for unattended callers: ADR [0031](0031-connection-providers-delegated-auth.md).
- Shared counters, daily budgets, metering ledger: ADRs [0011](0011-in-memory-rate-limiting.md), [0021](0021-metering-ledger.md).
- Why the sandbox holds nothing, and must contain an engine bug on an unpatched install: ADRs [0012](0012-edge-portal-codeploy.md), [0028](0028-deployment-model-customer-deployed.md).
- `docs/design/custom-backends.md` §1 (the invariant), §2 (isolation landscape), §3 rung 1, §8 open question 2 (whether Wasm runtimes are a real rung-1 boundary; answered here for one workload).
- Evidence: [`docs/reviews/2026-10-28-app-jobs-engine-spikes.md`](../reviews/2026-10-28-app-jobs-engine-spikes.md), cited as `[spikes §n]`, and the [2026-12-10 panel review](../reviews/2026-12-10-app-jobs-panel-review.md).

## Summary

An app may ship **custom jobs**: server-side `async` functions, each in a **module** file, that keep running after the tab closes. A job never performs I/O. A trusted runner performs each request it makes through the edge, under the app's grants, budgets, metering and audit; records the answers in a history; and replays the job after a crash. This is the Temporal and Azure Durable Functions model, with untrusted code.

- **Turning it on:** an operator deploys custom jobs with `deployCustomJobs`. Background fetch (`jobs:fetch`) needs none of it.
- **Starting:** after an admin approves the app's modules, a signed-in user whom the module allows submits a run and owns it. The edge keeps a **run record** and checks every request against it.
- **Authority:** the app's grants and a background budget of its own, never the user's.
- **Limits:** the operator's: deadline (24 hours by default), per-app concurrency, per-run steps, per-origin pace.
- **Engine:** QuickJS compiled to WebAssembly, built by Helix, with fuel metering. One instance per run, one sandbox process per app, in a pool with no credentials and no network.

The decisions below are the Helix owners' direction. Values still to be set are in [Proposals awaiting a decision](#proposals-awaiting-a-decision), and intake depends on [Evidence before intake](#evidence-before-intake).

## How a job works

```js
// jobs/summarize.js: fetch an article, summarise it, and save the summary.
export default async function summarize({ articleId }, h) {
  const article = await h.fetch({ origin: "news", path: `/articles/${articleId}` });
  const summary = await h.llm({
    model: "small",
    messages: [{ role: "user", content: `Summarise: ${article.body}` }],
  });
  // LLM output built from fetched text is untrusted: check it before storing it.
  const text = summary.body?.text;
  if (typeof text !== "string" || text.length > 4000) throw new Error("unexpected summary");
  await h.data.put({
    scope: "shared",
    key: `summaries/${articleId}`,
    value: text,
    ifNoneMatch: "*", // create only: every put needs a precondition (ADR-0041)
  });
  return { done: true };
}
```

1. **Ask.** `h.fetch(...)` records a request and returns a promise. It opens no connection.
2. **Perform.** When the job can only wait, the runner sends its pending requests through the edge, which checks each like a browser call.
3. **Record.** The runner appends the answer to the history, and the job resumes from its `await`.
4. **Replay.** After a crash, a fresh sandbox reruns the job, answering from the history in the original order with no network calls, until the job asks for something new.

So a job must be deterministic: no `Date` or `Math.random` (it uses the recorded `h.now()` and `h.random()`), and no state outside its own variables. A replay that diverges from the history fails with `nondeterminism`.

Requests can run concurrently, and long work can be split into **child runs**, each with its own history. A child is named by the module export it runs:

```js
const [a, b] = await Promise.all([h.fetch(reqA), h.fetch(reqB)]);
const results = await Promise.all(items.map((item) => h.child("resolveOne", item)));
```

The [worked example](#worked-example-a-listgen-refresh) shows a full workload.

## Glossary

| Term | Meaning |
|---|---|
| **Custom job**, **module** | The feature, and the bundled file holding one job's code |
| **Run**, **child run** | One execution of a module, owned by the user who started it. A child run is started by `h.child` and belongs to its parent |
| **Request**, **answer**, **refusal** | An effect the job asks for; the upstream's or data store's response, including a 4xx or 5xx; the platform declining it (never handed to the job) |
| **Step** | One hand-off: the runner delivers answers; the job runs until it waits on requests only |
| **History** | The runner's append-only record of a run's requests, answers and recorded values; the only source of truth |
| **Replay** | Rerunning a job in a fresh instance, answering from its history step by step, until it asks for something unrecorded |
| **Module service** | The named job service that serves runs (ADR-0045, 2026-10-13 amendment): a trusted **runner** plus a **sandbox pool** of **sandbox hosts**, one process per app, each holding engine **instances** (one Wasm instance per run) |
| **Prelude** | Trusted JavaScript loaded before the job; installs `h`, removes what jobs must not have |
| **Fuel** | A counter, added to the engine at build time, that every executed block of code decrements; running out ends the instance |
| **Run record** | The edge's record of an accepted run: app, environment, owner, module hash, generation, deadline, stopped mark |
| **Run header** | What a run is pinned to at start: module hash, engine build, limit settings |
| **Background budget** | An app's daily allowance for custom jobs, separate from the budgets its tab uses |
| **Callback** | ADR-0045's signed jobs → edge hop, through which a job service asks the edge to perform an operation |

## Context

### What apps cannot do today

Apps are static bundles (ADR-0020) whose `/_api/*` requests end when the tab stops listening. ADR-0045's durable jobs are **platform-authored types** only, such as `jobs:fetch` (one governed `GET`, result kept as JSON): trusted code, at most 60 minutes, no app code, sub-jobs or app-data writes. So app logic cannot outlive its tab:

- **ListGen** checks properties against a rate-limited account-lookup API with a per-property planner that stops at the first hit under a call cap. A refresh is about 21,000 lookups over hours, run in users' tabs coordinated by app-data leases and rate-grant slots: nothing runs without an open tab, and each tab has its own rate limiter.
- **The ADR-0041/0045 pilot app.** Its LLM pipeline is ADR-0045's deferred workload; branching on phase results (re-researching a thin result) is app logic.

### The shape: the job decides, the platform does

Durable-execution systems split deterministic, I/O-free **workflow code**, which _asks_, from an **executor**, which performs each request, records the answer in a history, and replays the code after a crash. Temporal workflows and Azure Durable Functions orchestrators work this way; AWS Step Functions and Cloudflare Workflows share the shape. Temporal's TypeScript SDK uses plain `async`/`await`, replaces `Date` and `Math.random` with replay-safe versions and makes `WeakRef` throw, so this constraint on authors is normal.

Here the app writes the workflow code and the runner is the executor. What is new is that the code is **untrusted**: those systems mostly run operator-deployed code, and their sandboxes exist for determinism, not security.

### Why not another platform job type

ADR-0045 decision 8: "if the job's API mentions any noun from the pilot app's problem domain, the abstraction is wrong." The **I/O half** ("call this origin at this pace, record the answer, back off on 429") passes, so the platform owns it. The **control-flow half** (ListGen's address ladder, the pilot's re-research rule) cannot: a payload expressive enough for it is a program, and the platform would end up owning an interpreter. Running the app's JavaScript with I/O removed is the honest version.

### The constraint: untrusted code on our servers

custom-backends.md §1:

> A custom backend is just another untrusted tenant. It gets its capabilities _through_ the gateway, holds no ambient cloud credentials, and the gateway stays the single choke point for identity, authz, quota, and audit.

Job code is rung 1 of custom-backends.md §3 (untrusted tenant code on our servers), narrowed: no I/O, no credential, no inbound traffic, and admin approval before any run.

**The attacker** is a malicious or compromised app author, or a poisoned dependency, in an approved app; or any user of an app, who can start its modules with input of their choosing. Installs are single-tenant (ADR-0028), but apps distrust each other (ADR-0019). Customers pull patches; Helix does not push them (ADR-0028). So **the design must contain a known engine bug on an unpatched install.**

### How others run untrusted code

| System | What it does | Lesson |
|---|---|---|
| Cloudflare Workers for Platforms and Dynamic Workflows | Policy runs before tenant code; outbound workers inject credentials (custom-backends.md §1). Dynamic Workflows load each tenant's own workflow code by name | Policy before tenant code is the right seam; workflows can be named, tenant-supplied code |
| Shopify Functions | Untrusted app JavaScript on Shopify's servers, as Wasm built with Javy (Shopify's QuickJS-based toolchain), under hard limits including an instruction-count cap; each call runs to completion | QuickJS in Wasm is a production server-side boundary, and instruction counting is how it bounds CPU |
| Vercel Workflow SDK | An opt-in runtime (`WORKFLOW_VM=quickjs`) runs workflow functions in QuickJS compiled to Wasm and, after 1,000 events, saves the VM's memory when a run suspends. The event log stays authoritative | Paused QuickJS-in-Wasm workflows ship in a product. Its documentation does not describe isolation between tenants |
| LangChain (2026-06-30) | Experimental QuickJS-in-Wasm runtime for agent code that serializes the interpreter's memory to pause and resume, "working with a few close partners to bring them into production" | The same engine choice for untrusted code, not yet in general production |
| Figma plugins | In 2019, after a vulnerability in a JavaScript-level sandbox, moved to "a JavaScript VM written in C and cross-compiled to WebAssembly" (QuickJS), in the browser | Chosen after a sandbox that hid globals in the same engine failed |
| Temporal TypeScript SDK | Ran workflows in `isolated-vm`; has since switched away | Determinism sandboxes are not security sandboxes |

Paused QuickJS in Wasm now runs in at least one shipped product. No public system documents running it for many mutually distrusting tenants on one server; the spikes and the evidence required before intake cover that combination.

## Decision

### Invariants

Cite as "0053 I5".

- **I1. Job code performs no I/O.** Every effect is a request the runner performs.
- **I2. Job code has no credential, network, clock or randomness.** Time and randomness come only from `h.now()` and `h.random()`, whose values are recorded.
- **I3. A run starts only for a module an admin approved, only on the submission of a signed-in user the module allows, and only with input that matches the module's schema.** That user owns it.
- **I4. A run never acts as the user.** No user-scope data, delegated connection or user token.
- **I5. The edge decides from its own run record, then applies its ordinary checks.** A request is refused unless it belongs to a run the edge accepted that is not stopped, not past its deadline, and on the app's current generation. Nothing the module service asserts widens a run.
- **I6. A refusal is never handed to the job as an answer.** It ends the run.
- **I7. The runner's history is the only source of truth.** Sandbox state is a cache; every sandbox frame is untrusted input.
- **I8. One engine bug, on an unpatched install, reaches only its own run's instance,** plus what its fixed imports expose. A second, independent bug reaches only its own app's sandbox process, which holds no credential, network or authority beyond that app's runs. Reaching another app takes a kernel or container escape. An engine bug can stall only its own app's runs.
- **I9. Replay is checked.** Each request, each recorded value and a hash of the return value must match the history, or the run fails.
- **I10. Engine upgrades drain; they never kill a live run.** An instance runs only on the engine build pinned in its run header.

### Decision 1. The contract: an async function that asks for every effect

A module is one ES module file, produced by the app's own bundler, whose default export is an `async` function `(input, h)`. Its return value is the run's result. Its source may import pure libraries that the bundler inlines; the bundled file has no runtime imports.

`h` is the job's only way to affect anything. Each request returns a promise of its answer:

| Request | The runner, through the edge (Decision 4) | Governed by |
|---|---|---|
| `h.fetch(req)` | One fetch-proxy call to an origin the manifest allows, with method and body. Delegated-connection origins refused | Fetch grant, background budget, secrets and SSRF rules (ADR-0005, ADR-0013); operator pacing |
| `h.llm(req)` | One LLM-gateway call | Model allowlist, background budget |
| `h.data.get/put/list` | `shared` app-data. `put` needs a precondition (ADR-0041). `list` is ADR-0042's prefix verb | Data grants, background budget, CAS |
| `h.data.append` | `collection` app-data, append only (ADR-0015). No `user` scope (I4) | Data grants |
| `h.sleep(ms)` | A durable timer | None |
| `h.child(name, input)` | A child run of the module's export `name`; resolves to its return value | The app's concurrency limit |

`h.now()`, `h.random()`, `h.progress(...)` and `h.log(text)` are not requests and return at once. Every answer has one shape, defined in the design doc and published as a TypeScript types package.

- **Answers and refusals (I6).** Anything the upstream or data store says is an **answer**: a 4xx or 5xx, a 429 once the runner's retries are used up, a CAS `412`. A **platform** refusal (limit, budget, fetch policy, revoked approval, stale generation) ends the run with a visible outcome. In a spike, a daily-cap refusal delivered as an answer silently became "processed, no match" for 44 properties [spikes §4].
- **Effects are at-least-once.** After a crash, a write, an LLM call or a fetch can happen twice (Decision 8). A replayed `put` can receive a `412` for its own earlier write, so job code handles `412` by re-reading and retrying, as ADR-0041 expects of every writer.
- **Child runs.** `name` is an export of the same module; the history records the name, and an unknown name fails when the child is requested. A child has its own history, which keeps any one history short. It is part of its parent, not a job: no `/_api/jobs` reference and no place in ADR-0045's unfinished or retained caps. Its requests count against its parent's limits and the app's budget, and it takes a slot under the app's concurrency limit (Decision 5).
- **Determinism is enforced (I2, I9).** No `Date`, `Math.random`, timers or host APIs. Replay delivers the recorded answers in the same steps, so even `Promise.race` replays correctly. A mismatch fails the run with `nondeterminism`. The run header prevents the other cause, a module changing mid-run.
- **Input is untrusted.** Anyone the module allows can start it with any input that matches its schema, whatever the app's pages show them. Modules work out what to touch from the app's own data, not from their input.
- **Browser and server run the same engine.** A small client-side driver runs the same module in a tab through `/_api/*`, on the same Helix-built `.wasm`, and authors can replay a downloaded history on that build locally.
- **Apps depend on the contract, not the engine** (as in ADR-0045 decision 2), so the engine can change without touching an app.

### Decision 2. The manifest lists modules; an admin approves them

ADR-0045's `jobs` grant gains a `modules` section, and the app's budgets gain a background budget (illustrative syntax):

```ts
jobs: {
  types: ["jobs:fetch"],                       // ADR-0045 platform job types, unchanged
  modules: {
    refresh: {
      path: "jobs/refresh.js",                 // served as the qualified type `modules:refresh`
      input: { type: "object", properties: { refreshId: { type: "string" } }, required: ["refreshId"] },
      startableBy: { groups: ["<listgen-admins group id>"] }, // omitted: any user of the app
      jobsOnly: ["results/"],                  // shared-write prefixes only this app's runs may write
    },
  },
},
budgets: { background: { requestsPerDay: 25000, dollarsPerDay: 5 } }, // lowers the operator's default
```

- **A module has the app's own grants** (fetch origins, LLM models, `shared` and `collection` app-data), never more, never user scope or delegated connections (I4). Narrowing a module to a subset is a [proposal](#proposals-awaiting-a-decision).
- **Input schema.** The edge validates every submission's input against the module's JSON schema before it accepts a run.
- **Who may start it.** A module is startable by any user of the app, or only by members of listed groups. The edge intersects the user's groups with the list at submit, as it does for app access. This is the first per-user permission inside an app; it is shaped to become part of per-app roles when those are built.
- **Jobs-only prefixes.** A shared-write prefix the app is granted can be marked jobs only. The edge refuses browser writes to it; everyone with app access can still read it.
- **Approval.** Adding a module, or widening who may start one, is **elevated** in `classifyChange` (ADR-0016) and needs an admin. Removing a module or narrowing who may start it is baseline. Platform job types stay baseline grants; modules must not reuse that path.
- **Code changes need no new approval** if the manifest is unchanged. Every version is bounded by the app's grants and budgets, the operator's limits and the edge's per-request checks.
- **Each run pins its module.** A deploy records the sha256 of each module file in the version. The run record holds the hash in the app's live version at acceptance. The module service fetches that source through the callback and keeps it, by hash, while any run uses it, so rollbacks, archiving and redeploys never change a run in flight.
- **Module source is visible to app users.** It is part of the static bundle, because it also runs in the tab. Modules hold no secrets.

**Deliberate difference from ADR-0045:** granted types "must come from the installed production catalogue … never arbitrary actor names". Module names are the app's own; the admin's approval of the module list replaces the catalogue.

### Decision 3. Starting, owning and stopping a run

**Starting.** A signed-in user calls `POST /_api/jobs/modules/types/<module>` with JSON input and an optional `Idempotency-Key`. The edge accepts only approved modules, only from users the module allows, and only input that matches its schema. ADR-0045's submission throttle, retry-key rules, 64 KiB input limit and caps on unfinished and retained runs apply.

**Run record.** Before forwarding, the edge writes one in `helix`: app, environment, owner (canonical oid, ADR-0048), module hash, the app's `jobsGeneration`, deadline. The signed submission carries its id, and every callback names it. A resend with the same `Idempotency-Key` and bytes finds the same record, so a retry never makes a second run. ADR-0045's edge keeps no job records; this departure is for custom jobs only, because their code is untrusted and they run for hours.

**Owner and authority.** The submitting user owns the run (its audit trail, reading its result, logs and history, cancelling), under ADR-0045's exact-owner checks. Authority is the app's: the user is who the run is attributed to, not its principal. The run never uses, stores or forwards the user's session or refresh token (I4). ADR-0031's unattended-caller question stays open; the default is still to refuse.

**A run stops** when it finishes, at its **deadline** (operator-set, **24 hours by default**, sleeping included), or when its **owner cancels**, an **admin stops** it, an **admin removes** the module's approval, or the **app is archived**. Signing out or losing access to the app does **not** stop it (an accepted risk).

- **The edge refuses at once (authoritative).** The run record's stopped mark is set by the edge for an owner's cancel, by the portal for an admin's stop, and by the edge when the runner reports that the run ended. The deadline is the backstop if that report never arrives.
- **Removing an approval increments the app's `jobsGeneration`,** as archiving does. Every run of the app then fails the generation check, and re-approving the module does not revive them. This ends all the app's custom-job and `jobs:fetch` runs, which suits a rare action meaning "stop this app's background work". Lifecycle delivery treats the increment as a new generation with the app still live.
- **The module service cancels too.** The owner's cancel uses ADR-0045's cancel route; admin stops, revocations and archiving use ADR-0045's lifecycle outbox, which gains a per-run record type. The runner checks before each dispatch and before resuming from `h.sleep`. The module service has no platform-database access, so a slow cancel only wastes sandbox time.
- **After a restore.** Restoring the `helix` database could revive a stopped run record, so the restore runbook increments every app's `jobsGeneration` afterwards. A restored module-service database needs no step: the edge refuses runs it has stopped.

### Decision 4. Every request goes through the edge

**The runner uses ADR-0045's signed jobs → edge callback,** discipline unchanged: separate secrets per server and direction; short-lived instructions binding server, operation, resource and body hash; nonces burned in a table granted to the edge alone; generation checked before dispatch; environment tiers refused across; one fetch-policy core for browser and job callers.

- **New callback operations** carry the `h.*` requests: fetch with method, headers and body; data get, put, list and append; LLM; and a run's pinned module source by hash. Today's callback sends only a bodyless `GET` for `jobs:fetch` and collapses every upstream failure into one refusal. The operations are specified in the [design doc](../design/custom-jobs.md#1-callback-operations). Non-`GET` fetches rely on egress enforcing the signed method, path, query and credential destination.
- **The edge never takes a run's authority from the callback (I5).** It refuses if the named run record is missing, stopped, past its deadline or on an old generation, or disagrees with the callback's app, environment or owner. Then it applies the `/_api/*` policy path: module still approved, request within grants, background budget, fetch policy, jobs-only prefixes, metering, audit. `gateway_calls` gains a `jobRunId` column.
- **Upstream failures are answers.** An upstream 4xx or 5xx reaches the job with its status and body. Platform refusals end the run.
- **LLM answers stream through the edge** without being buffered there; the runner assembles the full answer for the history.
- **Attribution.** Collection rows written by a run record the run id and its owner, with no IP hash or user agent, which would describe the runner.
- **Job code never sees the callback credential (I2).** Only the runner holds it.
- **Adversarial tests** cover every new operation **in the same change**: unknown, stopped, expired or stale-generation run; mismatched app, environment or owner; unapproved module; disallowed user; input outside the schema; archived app; request outside grants or over budget; browser write to a jobs-only prefix; data write without a precondition.

### Decision 5. Budgets and limits

Every limit is either an app budget the operator bounds, or an operator setting. Nothing is unbounded.

- **A background budget.** Custom jobs draw on their own daily allowance for requests, LLM spend and writes, separate from the budgets the app's tab uses, which do not change. A run cannot use up the tab's allowance, and heavy use in a tab cannot end a run.
- **Install defaults.** The operator sets default background budgets. A manifest may set lower ones but cannot remove them; a manifest that sets none gets the defaults.
- **Per-app concurrency.** The operator sets the most runs one app may have running at once, per environment. Every run counts, including children. Runs over the limit wait in a queue; they do not fail. A sleeping run does not hold a slot.
- **Per-run limits,** enforced by the runner before dispatch: deadline, steps, requests in flight, history size. Values other than the deadline are [proposals](#proposals-awaiting-a-decision).
- **Counting.** Budget checks increment daily counters in the edge's fixed-window counter store (`apps/edge/src/gateway/counterStore.ts`) instead of counting `gateway_calls` rows. `gateway_calls` gets a retention period and is pruned.
- **Pacing.** The operator sets a **pace per origin** in calls per second. The runner holds every request to it across runner processes, since ADR-0045's rolling deployments briefly run two workers. On an upstream 429 it slows down, honours `Retry-After` and retries; when retries run out, the job gets the 429 as an answer. The design doc gives the full retry rules.

### Decision 6. The engine: QuickJS compiled to WebAssembly, built by Helix, with fuel

**Why.** A job needs only ECMAScript over JSON, so the smallest boundary is practical. Guest objects in a QuickJS Wasm instance hold no host references, and the instance reaches the host only through fixed imports: 19 in the Helix build (abort and assert, a clock, heap resize, stdout and stderr, glue callbacks), none for files or sockets [spikes §1]. A QuickJS memory-safety bug corrupts only its instance; going further takes a second, independent bug in V8's WebAssembly implementation or an import (I8). **One instance per run, never shared.**

**Loading and stepping.** A fresh instance gets the prelude, then the job's **source**: never bytecode, which quickjs-ng treats as equivalent to untrusted native code [spikes §5]. No module loader is installed. A step resolves the delivered answers and drains QuickJS's pending-job queue; the requests still outstanding are its output.

**Ambient API (I2):** ECMAScript built-ins only. No `Date`; `Math.random` throws; no timers, `console`, `WebAssembly`, `Atomics`, `WeakRef` or `FinalizationRegistry`. `h` is frozen; the prelude deletes its own globals before the job loads. Each engine upgrade checks reachable globals against an allowlist; any change blocks it.

**Per-run limits inside the engine.** QuickJS checks its interrupt deadline only in the interpreter loop and a few built-ins, so native loops in string, JSON, typed-array and BigInt built-ins never check it: in quickjs-ng issue 1753, `Array.prototype.join.call({length: 2**32-1}, "")` ran for four to five minutes, and issue 1856 lists more cases. The interrupt handler and stack limit also live in linear memory, which a memory-safety bug can overwrite. Fuel closes both gaps.

| Limit | Mechanism | A tripped limit takes down |
|---|---|---|
| Memory | QuickJS heap limit, plus a hard per-instance `WebAssembly.Memory` maximum (the guarantee) | The run. **Any out-of-memory error ends the instance**, because an out-of-memory runtime can trap later [spikes §1] |
| Stack | QuickJS stack limit, below where V8's own stack overflows first [spikes §1] | The run. Any host-level fault discards the instance |
| CPU per step: fuel | A metering pass after `emcc` adds a counter, held in a Wasm global outside linear memory, that every executed block decrements, built-ins included. The runner sets each step's fuel | The run, with `engine_limit`. Fuel counts work, not time, so a replay trips at the same point |
| CPU per step: interrupt | QuickJS's interrupt deadline, uncatchable by job code; the cheap first check | The run |
| Wall clock: watchdog | Each sandbox host's main thread gives every step a limit well above the fuel allowance and calls `worker.terminate()` on overrun | The run in progress fails with `engine_limit`; the thread's other runs, all the same app's, replay elsewhere. Each firing raises an alert |

**Helix builds the engine.** The npm `quickjs-emscripten` builds bundle quickjs-ng v0.12.1, five or more releases behind; upstream's regression test for the critical GHSA-m53g-qx47-3h38 crashes both; and their memory limit fails (a 32 MiB limit let a job reach 2 GiB) [spikes §1]. Helix CI builds from a pinned, sha256-checked quickjs-ng release amalgam, or a pinned master commit for an unreleased memory-safety fix; quickjs-emscripten's C glue at a pinned commit plus a Helix patch of about 40 lines; `emcc` from the digest-pinned `emscripten/emsdk` image; and the fuel metering pass. No quickjs-libc. Each bump passes a release suite: smoke job, memory bombs, fuel and interrupt probes including the issue 1753 and 1856 cases, a check that the metering pass ran, stack and out-of-memory probes, globals allowlist, Wasm import list, and upstream security regression tests. It records the upstream tag or commit, amalgam sha256, emsdk digest and `.wasm` sha256.

**Standing cost.** Since 2026-10-11, quickjs-ng accepts no private security reports and issues no CVEs, and fixes reach master weeks before a release [spikes §5]. No scanner will flag exposure, so the module service's owner reviews quickjs-ng master at least weekly, rebuilds from a pinned commit when a memory-safety fix lands, and ships rebuilds as flagged security releases named in the release notes and deployment catalogue (ADR-0036). Effort: about half a day per routine release; one to three days when the C API or emsdk breaks [spikes §1]. **Node's patch level becomes part of the boundary,** because V8 runs the Wasm.

### Decision 7. The module service: a runner, and a sandbox pool that holds nothing

**`deployCustomJobs`** deploys the module service. It is off by default and requires `deployJobs`. When it is off, the portal refuses module approvals, `helix capabilities` reports custom jobs as unavailable, and the deploy skill says so.

The service is **a second named job service under ADR-0045**, with what that amendment gives every server: a private database with runtime and migration roles, three directional secrets, a lifecycle-outbox target, deployment-optional intake. It has **two images**:

- **The runner** holds the database credentials and callback signing key. It drives runs, keeps histories and performs requests through the callback.
- **The sandbox pool** runs job code and holds nothing worth stealing: no managed identity, no Key Vault, database or mounted secrets, and no outbound network. Sandbox hosts run with cgroup CPU and memory limits, a read-only root filesystem, all capabilities dropped, `no-new-privileges` and a non-root user.

**One sandbox host process per app.** A sandbox host produces every request its runs make, so a host shared by two apps would let one double escape act with the other app's grants. Every app's runs therefore execute in a process of their own. A process starts for an app's first run and exits when the app has none left. The runner assigns each process to one app and refuses, on that connection, any frame naming another app's run. Each process runs as its own uid, with no ptrace, no access to another process's `/proc`, and no shared writable files. Inside it, a main-thread router fronts `worker_threads`; an instance lives on one thread, idle instances are evicted under a per-thread cap and replay on their next step, and a dead thread's runs replay on another [spikes §2].

**The pool's network is isolated on every install, whatever the firewall setting.** Workload profiles share their environment's subnet, network rules apply per subnet, and with `deployFirewall=false` the `apps` subnet has default internet egress. With the firewall on, its platform allow list still includes multi-tenant hosts (`*.blob.core.windows.net`, `ghcr.io`) an attacker can own accounts on. So:

- **The pool runs in its own ACA environment and subnet.** Its NSG denies all outbound traffic except the private endpoint of a private container registry holding the pool image, plus what ACA needs to run the environment, which the spike establishes. Inbound traffic comes only from the runner. The release pipeline copies the pool image into that registry.
- **ACA dynamic sessions with egress disabled are evaluated alongside.** If they fit, they can replace the subnet design and would put each app behind a Hyper-V boundary as well.
- **Each sandbox host checks its own isolation** at start and periodically. It must fail to resolve or reach a public address, the cloud metadata endpoint, a managed identity endpoint and Azure Blob Storage, and must reach the runner. On any failure the host refuses runs, the service reports `degraded` on `/health`, and intake on that install stays closed. This list is also the contract for installs not on Azure.

**Protocol (I7):** newline-delimited JSON between the runner and its sandbox hosts, multiplexed by request id. Every frame from a sandbox host is untrusted: size-capped, parsed, matched to an outstanding request id and validated like a request. Replay sends a history in chunks, each within the frame cap. The operations are in the [design doc](../design/custom-jobs.md#4-sandbox-protocol).

### Decision 8. Durability, history, results, logs and telemetry

**Each step,** the runner (dispatching through pg-boss in its own database, holding the run's claim and heartbeat) delivers arrived answers, takes the requests the job now waits on, checks its stop list and limits, dispatches each request through the callback at the origin's pace, and appends the step to the history.

- **The history is truth; a sticky instance is a cache (I7).** After a crash, restart, eviction or move, a fresh instance replays against the history with no network calls, in milliseconds for thousands of steps [spikes §2]. Replay time is recorded as a metric.
- **At-least-once effects.** An answer not yet in the history can repeat after a crash. To keep that window small, the runner appends the answers to data writes, LLM calls and non-`GET` fetches before its next dispatch; reads may be batched. `h.fetch` carries an idempotency key built from the run and the request's position, for upstreams that de-duplicate, and collection rows carry the same key in `meta` so readers can drop duplicates.
- **The run header pins** module hash, engine build and limit settings. A resume refuses if any differs.
- **Engine upgrades drain (I10).** The pool keeps every engine build with live runs; new runs start on the newest. An emergency upgrade that cannot wait is an explicit operator action that ends affected runs with `engine_retired`.
- **Results are private.** One per run: the return value, readable only by the run's owner. Custom jobs get a larger result limit than ADR-0045's 64 KiB, stored in the module service's database under the history's retention. Output meant for everyone goes to `shared` app-data, usually under a jobs-only prefix. A child's return value goes to its parent.
- **Data writes** go through the edge with CAS, so the module service, like `jobs`, has no `app_data` grant.
- **The history is handled like a result,** since it holds third-party content: only in the module service's database, readable only by the run's owner (no admin override), for seven days after the run ends, then deleted within ADR-0045's cleanup bounds.
- **Logs.** `h.log` output is stored with the run, capped, visible only to the owner, and never written to the platform log store, because it is untrusted text. `h.log` and `h.progress` take effect only the first time a step runs, never during replay.
- **Owner access.** Owners can download a run's result, logs and history through owner-only routes and the `helix` CLI, and replay a history locally ([design doc](../design/custom-jobs.md#5-author-tooling)).
- **Delivery gate.** Before intake opens, the service passes ADR-0045's common wire and signing fixtures and behavioural failure matrix, and the [evidence before intake](#evidence-before-intake).
- **Telemetry.** ADR-0045's rules apply. New spans: run lifecycle, replay, request dispatch, pacing, callback checks. New signals: watchdog firings, failed self-checks, replay time, queue wait under the concurrency limit. Bounded dimensions: `appId`, module-hash prefix, request kind, stop reason, engine build; never the owner's oid. `docs/features/observability.md` is updated in the same change.

**Outcomes.** Runs use ADR-0045's poll, cancel and result routes, statuses and retention, adding these `error.code` values:

| Outcome | Status | `error.code` |
|---|---|---|
| Cancelled by the owner, stopped by an admin, or ended by archiving | `cancelled` | `cancelled` |
| Module approval removed | `cancelled` | `approval_revoked` |
| Deadline reached | `failed` | `timeout` |
| Refused by a per-run limit | `failed` | `refused_ceiling` |
| Refused by the app's fetch budget | `failed` | `outbound_quota_exceeded`, as for `jobs:fetch` |
| Refused by the app's LLM or data budget | `failed` | `refused_budget` |
| Refused by fetch policy | `failed` | `outbound_forbidden` or `delegated_unattended`, as for `jobs:fetch` |
| Engine limit tripped (memory, stack, fuel, watchdog) | `failed` | `engine_limit` |
| Replay did not match the history | `failed` | `nondeterminism` |
| Emergency engine retirement | `failed` | `engine_retired` |
| The job threw | `failed` | `job_error` |
| Platform interruption with no recovery left | `crashed` | `platform_error` |

## Security: three walls

1. **Policy: an approved job can only ask, and every ask is checked.** Nothing runs without module approval, an allowed user and schema-valid input; the edge checks each request against its run record, grants, background budget, fetch policy and jobs-only prefixes, then meters and attributes it. _An attacker inside this wall_ gets what the app's grants and background budget allow, attributed under `jobRunId`: what its browser code could already do with a tab open.
2. **Engine: job code holds and reaches nothing, and one bug stays in one run.** No credential, network, clock or randomness; its own Wasm instance with 19 fixed imports; fuel and a watchdog bound its CPU. _An attacker with a QuickJS memory-safety bug_ controls only their own run's instance, which they already controlled.
3. **Platform: the sandbox holds nothing, reaches nothing, and serves one app.** Sandbox hosts have no identity, secrets, database or network, each serves one app, the runner treats every frame as untrusted, and the edge does not take its word for which run a request belongs to. _An attacker with two chained bugs_ reaches their own app's sandbox process, which holds only authority they already had. Reaching another app needs a kernel or container escape.

Installs are patched only when a customer pulls a release (ADR-0028), so walls 2 and 3 must contain a **known, unpatched** engine bug (I8); hence the Helix-owned build and weekly upstream watch.

| Attacker, shallowest first | What they get | What stops them going further |
|---|---|---|
| A misbehaving approved job | Any request within the app's grants and background budget | Module approval; edge checks per request; per-app concurrency and per-run limits; metering and audit by `jobRunId` |
| A user starting a module directly, with crafted input | Runs of the modules they are allowed to start, with schema-valid input | Who may start each module; input schemas; modules that take what to touch from app data; ADR-0045's throttle |
| App JavaScript starting runs the user did not intend | Runs owned by that user | ADR-0045's throttle and caps, background budget, attribution, the user's cancel |
| A browser writing records the app treats as job output | Nothing under a jobs-only prefix | The edge refuses browser writes to jobs-only prefixes |
| Prompt injection in fetched content | LLM output that misleads readers of the app's data, within its grants | Grants bound what a job can do; author guidance treats LLM output as untrusted text |
| A runaway, memory-bomb or deep-recursion job, or a native-loop stall | Its own run fails | Memory maximum, stack limit, fuel, interrupt deadline, watchdog |
| A QuickJS memory-safety bug | Its own run's instance, plus the host clock, stderr and its own recorded values | One instance per run; 19 fixed imports; fuel outside linear memory; Helix-built engine tracking upstream master |
| A QuickJS bug plus a V8 Wasm or host-import bug | Its own app's sandbox process: that app's runs. No credential or network | One process per app, bound to that app by the runner; own uid, no ptrace; isolated pool network with a self-check |
| Escape to the node (a kernel or container bug) | The pool's nodes, and other apps' processes | Pool in its own environment and subnet, hosting nothing else; dynamic sessions if adopted |
| A compromised sandbox host lying in its frames | Wrong answers or values for its own app's runs | Frames capped, matched by id, validated; the runner's history is authoritative |
| A compromised runner | In runs the edge accepted and has not stopped: spend within their apps' grants and budgets, and forge their answers. Cannot invent a run or revive a stopped one | The edge's run record and generation check; background budgets; attribution; per-server secrets and databases (ADR-0045) |
| A restored `helix` database | Stopped run records that look live again | The restore runbook increments every app's generation |
| The owner loses access mid-run | Requests until the run finishes, is stopped or hits its deadline | The deadline; owner or admin stop, enforced at the edge at once |
| Hostile log content | Text shown to the run's owner | Stored per run, capped, never in the platform log store |

**Accepted residual risks:** the compromised-runner and owner-loses-access rows; a kernel or container escape crossing between apps; effects repeated after a crash (Decision 8); approval covers the module list, not each code version, so authors can change job code without re-approval, within the app's grants and the operator's limits; an app can start a run for a signed-in user without a click, as with `jobs:fetch` today; quickjs-ng issues no CVEs, so detection depends on the weekly upstream watch (open question 2).

## Alternatives considered

### Other shapes and mechanisms

- **Async generators that `yield` requests.** The first form, measured by the spikes. Same security; replaced because developers write `await`, as Temporal's TypeScript SDK does.
- **A consent popup per run.** Too heavy. Admin approval, who may start a module, budgets, operator limits and edge checks bound the run instead.
- **Admin re-approval of job code by hash on every change.** Rejected for v1: a review step per redeploy, when grants, budgets, limits and per-request checks already bound any version.
- **Per-module limits in the manifest.** Rejected for v1 in favour of operator settings and the background budget.
- **A platform "fetch campaign" job type (rung 0).** Good for the I/O half, which the runner keeps; rejected for control flow, because the plan language would grow into an interpreter.
- **App modules inside the `jobs` service.** Rejected: its worker holds that server's database credentials and signing secrets beside the code it runs, and assumes trusted handlers and a 60-minute deadline.
- **Jobs that do their own I/O.** Needs network-level containment of a live engine and a per-run credential channel. Spiked on workerd [spikes §3]; a possible later stage needing its own ADR.
- **Running with the user's session, token or delegated authority.** Rejected; ADR-0031 stays open.
- **One sandbox host shared by every app.** Rejected: a double escape would act with co-resident apps' grants. So was **an install setting choosing shared or per-app hosts**: two security stories, two configurations to test and document, for a memory saving nobody measured. **Choosing per-app hosts from an app's grants** was rejected too, because grants do not show how sensitive an app's data is.
- **Relying on the egress firewall for the pool's network.** Rejected: it costs about $900 a month per install, both production installs run without it, and its allow list includes multi-tenant hosts. The firewall stays a separate decision about the edge.
- **A watchdog without fuel.** Simpler, and it bounds a stuck thread, but it is wall-clock based, so a replay can trip where the original run did not, and it ends every run on the thread. Fuel bounds the run itself; the watchdog stays as the backstop.
- **An edge receipt table for exactly-once effects.** Deferred. It would return the first answer to a repeated write or LLM call, at the cost of a new table and a lookup on every effect. Adding it later would not change the job API.
- **Memory snapshots** (as in Vercel's runtime). Deferred: replay is fast at Helix's history sizes, chunked replay frames solve frame size, and each snapshot is attacker-written memory Helix would keep. If added, each snapshot must be signed; bound to its run, module hash and engine build; restored only into a fresh process for the same app; discarded on engine upgrade; and held to the history's access and retention rules.
- **Writing large results to the owner's `user` app-data.** Rejected: it would breach I4. Results are stored privately by the module service instead.

### Other engines

Requirements: runs the module unchanged from source; no ambient I/O, clock or randomness; enforces limits; isolation unit no wider than one app's runs; pinned build; contains one bug on an unpatched install.

**workerd** (Cloudflare's open-source Workers runtime) was spiked three times [spikes §3]. For it: alignment with Cloudflare's agent ecosystem, browser V8 semantics, and easier jobs that do their own I/O. Against it: no limits when self-hosted ("single-tenant policy: no limits"); runs in one isolate share a trust domain, so safe isolation needs a container per (app, owner) created at runtime; a large ambient surface closed by a hand-maintained prelude, with DNS lookups even under `allow = []`; and platform modules reachable from job code [spikes §3].

| Requirement | QuickJS in Wasm (chosen) | workerd | Javy plus Wasmtime |
|---|---|---|---|
| Isolation unit | One Wasm instance per run, one process per app | One container per (app, owner) | One OS process per step |
| CPU limits | Fuel, interrupt and watchdog, per step | External watchdog and cgroups; a kill takes the whole process | Deterministic fuel and a memory cap, per step |
| Ambient surface | Only what the prelude installs; 19 imports | A prelude plus a per-upgrade globals audit | Javy's fixed surface |
| Patch stream | Helix-owned build; no upstream CVEs | Cloudflare's, including V8's | Bytecode Alliance's [spikes §5] |
| Paused runs between steps | Yes (sticky) | Yes (sticky) | No: every step replays |
| New runtime component | None beyond Node | workerd | A 60 MB CLI or a Rust sidecar |

- **Javy plus Wasmtime:** the strongest per-step boundary, **kept as the named fallback**. Not needed for the first release: fuel on the Helix build gives the deterministic CPU limit, without a Rust component.
- **Native QuickJS:** faster, but one memory bug runs native code in the host.
- **npm `quickjs-emscripten` builds as shipped:** behind on security fixes; memory limit fails.
- **`isolated-vm`** (maintenance mode, leaked handles are a "springboard back into the nodejs isolate") and **Node's `vm` module** (not a security boundary): rejected.
- **Hosted engines** (Cloudflare Workers for Platforms or Workflows, Deno Subhosting): rejected under ADR-0028; code and data would leave the customer's cloud.

## Consequences

**Good:**
- **Apps gain durable server work** without Helix owning their domain logic, and ListGen's leases, rate-grant slots, checkpoints and Web Worker go away.
- **Every effect stays inside the gateway's checks,** with its own budget, so background work cannot starve the app's tab or the reverse.
- **One engine bug, or two, stays inside one app.** Crossing apps needs a kernel or container escape, which matches the browser's posture.
- **Isolation is tested on every install** by the self-check, which also defines what installs off Azure must provide.
- **Authors debug on the production engine,** locally and in the tab.

**Bad, and accepted:**
- **More infrastructure.** Custom jobs add an ACA environment and subnet, a private registry with a private endpoint (roughly $50 a month, to be confirmed), a release step copying the pool image, and nodes that bill while idle.
- **Memory grows with the number of apps running jobs at once,** one sandbox process each. The spike measures it.
- **Fuel slows job code,** by an amount the spike measures, and adds a metering step to the engine build and release suite.
- **Removing one module's approval ends all the app's background runs,** including `jobs:fetch`, because the generation is per app.
- **Effects can repeat after a crash:** an occasional duplicate collection row, double-billed LLM call or repeated external `POST`.
- **The first per-user permission inside an app** arrives before per-app roles; it has to fold into them later.
- **Engine bugs become reachable server-side for the first time,** with a weekly upstream watch and Node's patch level as part of the boundary.
- **ADR-0020 is relaxed for one surface.** Bundles stay static; the gateway stays the only dynamic surface.
- **Docs change in the implementing work:** `apps/docs/src/apps/jobs.md`'s "jobs run platform-provided code only", the deploy skill's "no server code", and a new operator page for custom jobs.

## Explicit non-goals

- **Jobs that perform their own I/O.** Every effect goes through the runner.
- **Acting as the user.** No user-scope app-data, delegated connections or user tokens.
- **Scheduled or standing runs.** Every run starts from a signed-in user's submission (open question 3).
- **Bytecode, runtime imports or a module loader.** Modules are single bundled source files.
- **Replacing or changing ADR-0045's platform job types and the `jobs` service.** `jobs:fetch` stays right when no app logic is involved.

## Proposals awaiting a decision

None is decided; each needs a Helix owners' decision, informed by the spike, before implementation.

| Proposal | Proposed value or mechanism | Why |
|---|---|---|
| Per-run step and request limit | Up to 50,000 requests, children included | A ListGen refresh is about 21,000 lookups plus a few thousand public-data and app-data calls |
| Per-run history limit | 256 MiB | A history keeps whole answers. Re-measure in the spike |
| Requests in flight per run | From the spike | Bounds one run's burst within the concurrency limit |
| Default per-app concurrency | From the spike | Fairness between apps on one install |
| Default background budgets | From the spike and the first customers | Generous: these limits are about safety inside one organisation |
| Fuel per step | From the spike | Enough for real work between requests |
| Wall-clock watchdog limit | About ten times the expected step time | Must never race fuel |
| Answer limit per request | From the spike, below the frame cap | Fits answers in the history and in replay frames |
| Result limit | From the spike | Large private results, under the history's retention |
| Pacing across runner processes | Shared counters in the module service's own Postgres database | ADR-0045 already gives the service a database; no Redis |
| One pace per origin shared by every app | Yes, with an optional per-app split | Two apps on one upstream doubled each other's run time [spikes §4] |
| Back-off on upstream 429 | Halve the pace, honour `Retry-After`, retry up to 5 times, then hand the 429 to the job | The usual additive-increase, multiplicative-decrease shape |
| Engine memory limit | 48 MiB heap limit inside a 64 MiB `WebAssembly.Memory` maximum | The Helix build held a 32 MiB limit at 31 MiB [spikes §1] |
| Engine stack limit | 256 KiB or less | At 512 KiB or more, V8's own stack overflowed first [spikes §1] |
| Interrupt deadline per step | 100–250 ms | Enough for real work between requests |
| Protocol frame cap | 8 MiB | The spikes' value; replay is chunked within it |
| Narrowing a module to a subset of the app's grants | Optional per-module `uses` list: fetch origins and data prefixes | Lets an admin approve a module that touches less than the whole app |

## Open questions

1. **Service name.** The feature is called custom jobs. The internal server name (`modules` in this ADR) and how ADR-0045's catalogue advertises it are still open.
2. **Who watches upstream?** Who reviews quickjs-ng master weekly, and what triggers a release from a pinned commit rather than a tag?
3. **Scheduled triggers** as standing approvals ("run nightly until revoked"): decide here, or in their own ADR?
4. **Module source size.** What is the largest module the service accepts?
5. **Pacing for browser callers?** The same operator setting could pace the fetch proxy for every caller, not only custom jobs.
6. **quickjs-ng or Bellard QuickJS?** ng releases faster and runs test262 in CI; Bellard's is in OSS-Fuzz and was slightly faster in the spike [spikes §5].
7. **The out-of-memory trap.** In the glue or the engine, and does quickjs-ng master's `8e14a39` fix it? The terminal-instance rule contains it either way [spikes §1].

Earlier questions answered by the 2026-12-12 revision: whether ACA can express the pool (Decision 7), and whether the Javy plus Wasmtime fallback is needed (not for the first release).

## Evidence before intake

The original spikes ran on macOS, used the npm build for the pool tests, and were not kept. The new spike is committed, runs in CI on Linux, uses the Helix-built engine, and starts from the sandbox probe harness on the `poc/adr-0053-fetch-authority` branch. Its results are recorded in `docs/reviews/`. It must show:

1. **Engine:** the existing probe suite passes on the Helix build, including the heap bomb that failed on the npm build, with step, replay and memory figures re-measured on the `async`-function contract.
2. **Fuel:** the metering pass works on the Helix build; fuel stops the issue 1753 and 1856 cases and ends the instance cleanly; the slowdown it causes; a suggested allowance per step.
3. **Watchdog:** `worker.terminate()` stops a thread stuck inside Wasm.
4. **One process per app:** memory per process; uid separation without ptrace holds; the runner refuses a run from another app's connection.
5. **Network on ACA:** the isolated pool environment with a private registry, and the minimum outbound access ACA needs; dynamic sessions with egress disabled, for cost, start-up time, image source and fit with long-lived processes.
6. **Self-check:** passes on an isolated pool and fails against each reachable target it checks.
7. **Replay:** chunked replay works; replay time at 50,000 steps.
8. **Values** for the proposals marked "from the spike".

**Intake on an install opens only after these results are recorded and the self-check passes on that install.**

## Worked example: a ListGen refresh

Illustrative, like Decision 2's manifest syntax. ListGen keeps its properties in `shared` app-data, about 50 per group record (`aln/<group>`), and its list of groups in `aln/index`. A refresh confirms each property against a rate-limited account-lookup API: at most **15 lookup calls** per property, stopping at the first match. The planner works in tiers, cheapest first: the address as listed (0); spelling repairs from the official address point (1); other addresses on the same or nearby same-owner parcels (2); affordable-housing records bundled with the module (3); other address points within 150 m (4).

**Pass 1** runs tiers 0–1 for every property; **pass 2** runs tiers 2–4 for properties still unresolved. Each group's results go to `results/<group>`, a jobs-only prefix. People's review decisions live in separate records the job never touches. The `refresh` module is startable only by ListGen's admins, and its input is just a refresh id.

```js
// jobs/refresh.js. The planner imports are pure: no I/O, no Date, no Math.random.
import { planQueries, matchPremise, checkEligibility, publicDataRequest } from "../lib/planner.js";

const MAX_CALLS_PER_PROPERTY = 15;
const TIERS_BY_PASS = { 1: [0, 1], 2: [2, 3, 4] };

export default async function refresh({ refreshId }, h) {
  // Which groups to refresh comes from the app's own data, never from the input.
  const index = await h.data.get({ scope: "shared", key: "aln/index" });
  const groups = index.body.groups;
  for (const pass of [1, 2]) {
    // Children beyond the app's concurrency limit wait in the queue.
    await Promise.all(groups.map((group) => h.child("resolveGroup", { refreshId, group, pass })));
    h.progress({ step: pass, of: 2, label: `Pass ${pass} of 2` });
  }
  return { refreshId, groups: groups.length };
}

export async function resolveGroup({ refreshId, group, pass }, h) {
  const aln = await h.data.get({ scope: "shared", key: `aln/${group}` });
  const prev = await readResults(group, h);
  const earlier = prev?.body.refreshId === refreshId ? prev.body.properties : {};

  const todo = aln.body.properties.filter((p) => needsWork(p, pass, earlier));
  if (todo.length === 0) return 0;

  const results = await Promise.all(
    todo.map((property) =>
      h.child("resolveProperty", { property, pass, earlier: earlier[property.id] ?? null }),
    ),
  );
  const properties = { ...earlier };
  todo.forEach((property, i) => (properties[property.id] = results[i]));
  await writeResults(group, { refreshId, properties }, h);
  return todo.length;
}

export async function resolveProperty({ property, pass, earlier }, h) {
  const tried = earlier?.tried ?? []; // pass 2 does not repeat pass 1's queries
  let calls = earlier?.calls ?? 0;

  for (const tier of TIERS_BY_PASS[pass]) {
    const request = publicDataRequest(property, tier);
    const context = request ? await h.fetch(request) : null;
    const data = context?.status === 200 ? context.body : null;
    for (const query of planQueries(property, tier, data, tried)) {
      if (calls >= MAX_CALLS_PER_PROPERTY) return { resolution: "stopped_at_cap", calls, tried };
      calls += 1;
      tried.push(query);
      const answer = await h.fetch({ origin: "lookup", path: "/premises/search", query });
      if (answer.status !== 200) {
        return { resolution: "lookup_failed", status: answer.status, calls, tried };
      }
      const premise = matchPremise(property, tier, answer.body);
      if (premise) {
        return { resolution: "candidate", premise, tier, calls, tried, eligibility: checkEligibility(premise) };
      }
    }
  }
  return { resolution: pass === 1 ? "unresolved" : "not_found", calls, tried };
}

function needsWork(property, pass, earlier) {
  const result = earlier[property.id];
  return pass === 1 ? result === undefined : result?.resolution === "unresolved";
}

async function readResults(group, h) {
  const answer = await h.data.get({ scope: "shared", key: `results/${group}` });
  return answer.status === 200 ? answer : null; // 404: no results yet
}

// Write with a CAS precondition (ADR-0041). A 412 means the record changed since we read it,
// possibly by this run's own write before a crash: re-read and write again.
async function writeResults(group, value, h) {
  for (;;) {
    const current = await readResults(group, h);
    const precondition = current ? { ifMatch: current.version } : { ifNoneMatch: "*" };
    const write = await h.data.put({ scope: "shared", key: `results/${group}`, value, ...precondition });
    if (write.status !== 412) return write;
  }
}
```

- **Nothing here waits on a timer, retries a request, counts a rate or saves a checkpoint.** The runner does all that, and the same code runs in the tab with the client-side driver.
- **A lookup error is an answer, not a refusal.** An upstream 5xx, or a 429 outlasting the runner's retries, arrives as `answer.status` and becomes `lookup_failed`. A limit or budget refusal ends the run (I6).

**Starting it.** The "Start refresh" button, shown only to admins, calls `POST /_api/jobs/modules/types/refresh` with `{ refreshId }` and one `Idempotency-Key` per click, reused only to resend that click after a lost reply. A user outside the admins group who calls the route directly is refused, and so is any input other than a refresh id.

**What happens during the run:**
1. **Each lookup goes through the edge,** which checks the `lookup` grant and the background budget and meters the call. Egress injects the API key, which the job never sees. The runner holds the operator's pace for the `lookup` origin and slows on a 429.
2. **The user closes the tab.** Nothing changes. Progress is there when they reopen ListGen.
3. **A runner process crashes.** A fresh sandbox replays each open run from its history in milliseconds, with no lookups, and continues from the first unanswered request.
4. **The background budget runs out.** The edge refuses the next lookup; the run ends `failed` with `outbound_quota_exceeded`. People using ListGen in their tabs are unaffected. Tomorrow, a new run of the same refresh id skips every property already settled.
5. **The run finishes,** returning `{ refreshId, groups }`. The real output is the `results/` records, which ListGen's map and review queue read as today, and which no browser can forge.

| ListGen runs this in the browser today | With custom jobs |
|---|---|
| Batch leases in app-data, with heartbeat tokens and lease expiry judged by each tab's own clock | The runner's claim on the run |
| Rate-grant slot records, and a token bucket in each tab at a share of the total pace | The operator's pace for the origin |
| Checkpoint writes in a fixed order, with a cursor per batch | The history, and replay |
| A dedicated Web Worker, and a stall warning when no tab holds a lease | Nothing: the run needs no tab |
| A self-imposed daily call cap, summed from per-batch counts | The per-run limit and the background budget |

## Appendix: evidence

From the [engine spikes](../reviews/2026-10-28-app-jobs-engine-spikes.md), on synthetic data, mostly on a developer laptop (macOS, arm64, Docker Desktop); ACA and production hardware may differ. **Step, replay and memory figures were measured on the earlier async-generator contract** and are re-measured before intake opens.

| Claim | Figure | Spikes section |
|---|---|---|
| Starting an instance with prelude and job loaded | about 0.5–0.6 ms | §1 |
| One step, in-thread | 11–12 µs (async generator) | §1 |
| Replaying 1,000 steps | 11–12 ms in-thread; 18–19 ms across the process split | §1, §2 |
| Memory per paused run | about 0.4–0.5 MiB, plus about 24 MiB per thread | §1, §2 |
| Throughput | about 29k steps/s on one pool thread; about 100k steps/s on four threads with 1,000 paused runs | §2 |
| Process-split cost | about 25 µs per step at p50 | §2 |
| Thread-death recovery | 250 runs in 83–195 ms, with no step lost or duplicated | §2 |
| Eviction cliff | about 30× slower when the resident cap is below the working set | §2 |
| Helix build | about 20 s, byte-identical across runs, a 571 KB `.wasm` with 19 imports, passes the GHSA-m53g test | §1 |
| Memory limit | a 32 MiB limit stops bombs at 31 MiB with the Helix build; a job reached 2 GiB with the npm build | §1 |
| Runaway containment | a canary in another instance survived every probe | §1 |
| Crash test | after the runner and sandbox were both killed mid-run, the run resolved all 50 properties (301 calls) with no duplicate answered request | §4 |
| Shared upstream | two apps on one upstream doubled each other's run time | §4 |
| Javy plus Wasmtime | fuel stopped a spin in 11 ms; each step costs about 4.8 ms of process start | §1 |
| workerd | no limits enforced when self-hosted; runs sharing an isolate could capture each other's requests; `allow = []` still performed DNS lookups | §3 |
