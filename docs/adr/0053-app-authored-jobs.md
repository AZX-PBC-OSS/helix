# 0053. Custom jobs: app code that keeps working on the server, run in QuickJS compiled to WebAssembly

**Status:** Proposed _(2026-10-30; from a customer team, for review by the Helix owners. Revised 2026-12-12 after a panel review ([review](../reviews/2026-12-10-app-jobs-panel-review.md)), and 2026-12-15 after a second panel ([review](../reviews/2026-12-13-custom-jobs-second-panel-review.md)))_

**Related:**
- ADR [0045](0045-app-triggered-durable-jobs-plane.md) and [`docs/design/background-jobs-plane.md`](../design/background-jobs-plane.md): the jobs plane. Custom jobs are a **second named job service** under its 2026-10-13 amendment. The design's §6 says "blocking or uncooperative future job code needs its own isolation/execution decision"; this ADR is that decision, and supersedes ADR-0045's "app-authored job code" non-goal for this shape only.
- [`docs/design/custom-jobs.md`](../design/custom-jobs.md): the callback operations, answer shape, retry rules, sandbox protocol, author tooling, self-check and restore steps that implement this ADR.
- ADR [0020](0020-static-only-apps-v1.md): relaxed for this one surface.
- App-data a job may touch: ADRs [0015](0015-app-data-three-scope-model.md), [0041](0041-app-data-write-concurrency.md), [0042](0042-shared-prefix-grants-and-list-verb.md).
- Approval and version pinning: ADRs [0016](0016-capability-manifest-approval-classifier.md), [0018](0018-deploy-model-immutable-versions.md).
- Delegated connections stay refused for unattended callers: ADR [0031](0031-connection-providers-delegated-auth.md).
- Shared counters, daily budgets, metering ledger: ADRs [0011](0011-in-memory-rate-limiting.md), [0021](0021-metering-ledger.md).
- Why the sandbox holds nothing, and must contain an engine bug on an unpatched install: ADRs [0012](0012-edge-portal-codeploy.md), [0028](0028-deployment-model-customer-deployed.md).
- `docs/design/custom-backends.md` §1 (the invariant), §2 (isolation landscape), §3 rung 1, §8 open question 2 (whether Wasm runtimes are a real rung-1 boundary; answered here for one workload).
- Evidence: [`docs/reviews/2026-10-28-app-jobs-engine-spikes.md`](../reviews/2026-10-28-app-jobs-engine-spikes.md), cited as `[spikes §n]`, and the two panel reviews above.

## Summary

An app may ship **custom jobs**: server-side `async` functions, each in a **module** file, that keep running after the tab closes. A job never performs I/O. A trusted runner performs each request it makes through the edge, under the app's grants, budgets, metering and audit; records the answers in a history; and replays the job after a crash. This is the Temporal and Azure Durable Functions model, with untrusted code.

- **Turning it on:** an operator deploys custom jobs with `deployCustomJobs`. Background fetch (`jobs:fetch`) needs none of it.
- **Starting:** after an admin approves the app's modules, a signed-in user whom the module allows submits a run and owns it. The edge keeps a **run record** and checks every request against it.
- **Authority:** the app's grants and a background budget of its own, never the user's.
- **Limits:** the operator's: deadline (24 hours by default), per-app executing steps and requests in flight, per-run requests, per-origin pace.
- **Engine:** QuickJS compiled to WebAssembly, built by Helix, with fuel metering. One instance per run, one sandbox process per app and environment, in a pool with no credentials and no network.

The decisions below are the Helix owners' direction. Values still to be set are in [Proposals awaiting a decision](#proposals-awaiting-a-decision), and intake depends on [Evidence before intake](#evidence-before-intake).

## How a job works

```js
// jobs/summarize.js: fetch an article, summarise it, and save the summary.
export default async function summarize({ articleId }, h) {
  const article = await h.fetch({ origin: "news", path: `/articles/${articleId}` });
  if (article.status !== 200) throw new Error(`article ${articleId}: status ${article.status}`);
  const summary = await h.llm({
    model: "small",
    messages: [{ role: "user", content: `Summarise: ${article.body}` }],
  });
  if (summary.status !== 200) throw new Error(`summary: status ${summary.status}`);
  // LLM output built from fetched text is untrusted: check it before storing it.
  const text = summary.body?.content;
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
| **Run**, **root run**, **child run** | One execution of a module. A root run is started by a user, who owns it; a child run is started by `h.child` and belongs to its root |
| **Child path** | A child's place in its root's tree, such as `2/7` (the 7th child of the root's 2nd child). Deterministic, so a replay produces the same paths |
| **Request**, **answer**, **refusal** | An effect the job asks for; the upstream's or data store's response, including a 4xx or 5xx; the platform declining it (never handed to the job) |
| **Effect key** | Root run id, child path and the request's position in that history. The same on every replay |
| **Step** | One hand-off: the runner delivers answers; the job runs until it waits on requests only |
| **History** | The runner's append-only record of a run's requests, answers and recorded values; the only source of truth |
| **Replay** | Rerunning a job in a fresh instance, answering from its history step by step, until it asks for something unrecorded |
| **Module service** | The named job service that serves runs (ADR-0045, 2026-10-13 amendment): a trusted **runner** plus a **sandbox pool** of **sandbox hosts**, one process per app and environment, each holding engine **instances** (one Wasm instance per run) |
| **Prelude** | Trusted JavaScript loaded before the job; installs `h`, removes what jobs must not have |
| **Fuel** | A counter, added to the engine at build time, that every executed block of code decrements; running out ends the instance |
| **Run record** | The edge's record of an accepted root run: app, environment, server, owner, module hash, generation, deadline, stopped mark. Its children act under it |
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
- **I3. A root run starts only for a module an admin approved, only on the submission of a signed-in user the module allows, and only with input that matches the module's schema.** That user owns it. Child runs act under their root.
- **I4. A run never acts as the user.** No user-scope data, delegated connection or user token.
- **I5. The edge decides from its own run record, then applies its ordinary checks.** A request is refused unless it belongs to a root run the edge accepted, from the server that record names, that is not stopped, not past its deadline, and on the app's current generation. Nothing the module service asserts widens a run.
- **I6. A refusal is never handed to the job as an answer.** It ends the run.
- **I7. The runner's history is the only source of truth.** Sandbox state is a cache; every sandbox frame is untrusted input.
- **I8. One engine bug, on an unpatched install, reaches only its own run's instance,** plus what its fixed imports expose. A second, independent bug reaches only its own app's sandbox process for one environment, which holds no credential, network or authority beyond those runs. Reaching another app takes a kernel or container escape. An engine bug can stall only its own app's runs.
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
| `h.data.append` | `collection` app-data, append only (ADR-0015). No `user` scope (I4) | Data grants, background budget |
| `h.sleep(ms)` | A durable timer | None |
| `h.child(name, input)` | A child run of the module's export `name`; resolves to its return value | Counts as one request against the root's per-run limit |

`h.now()`, `h.random()`, `h.progress(...)` and `h.log(text)` are not requests and return at once. Every answer has one shape, defined in the design doc and published as a TypeScript types package. An LLM answer's body is the non-streaming `/_api/llm/chat` response, with the text in `content`.

- **Answers and refusals (I6).** Anything the upstream or data store says is an **answer**: a 4xx or 5xx, a 429 once the runner's retries are used up, a CAS `412` with the record's current version. So is a request that may have reached the upstream but got no reply, and an answer over the size limit; both are marked so the job can tell them from an HTTP status. A **platform** refusal (limit, budget, grant, fetch policy, revoked approval, stale generation) ends the run with a visible outcome. In a spike, a daily-cap refusal delivered as an answer silently became "processed, no match" for 44 properties [spikes §4].
- **Effects are at-least-once.** After a crash, an LLM call or a fetch can happen twice, and a `put` can be resent (Decision 8). A replayed `put` can receive a `412` for its own earlier write, so job code handles `412` by re-reading, re-applying its change and writing again, as ADR-0041 expects of every writer. A repeated collection append is dropped by the database.
- **Child runs.** `name` is an export of the same module; the history records the name, and an unknown name fails the run when the child is requested. A child has its own history, which keeps any one history short. It acts under its root's run record: every request it makes names the root run and the child's path, so stopping or ending the root covers the whole tree, and only the root reports its end. A child is not a job: no `/_api/jobs` reference and no place in ADR-0045's unfinished or retained caps.
- **Determinism is enforced (I2, I9).** No `Date`, `Math.random`, timers or host APIs. Replay delivers the recorded answers in the same steps, so even `Promise.race` replays correctly. A mismatch fails the run with `nondeterminism`. The run header prevents the other cause, a module changing mid-run.
- **Input is untrusted.** Anyone the module allows can start it with any input that matches its schema, whatever the app's pages show them. Modules work out what to touch from the app's own data, not from their input.
- **Authors debug on the production engine.** `helix jobs replay` runs a downloaded history against a module on the same Helix-built `.wasm` the pool runs. Live testing is a server run, read through the owner's log and history routes. Nothing runs modules in a tab.
- **Apps depend on the contract, not the engine** (as in ADR-0045 decision 2), so the engine can change without touching an app.

### Decision 2. The manifest lists modules; an admin approves them

ADR-0045's `jobs` grant gains `modules` and `jobsOnly`, and the app's budgets gain a background budget (illustrative syntax):

```ts
jobs: {
  types: ["jobs:fetch"],                       // ADR-0045 platform job types, unchanged
  jobsOnly: ["results/"],                      // shared-write prefixes only this app's runs may write
  modules: {
    refresh: {
      path: "jobs/refresh.js",                 // served as the qualified type `modules:refresh`
      input: { type: "object", properties: { refreshId: { type: "string", maxLength: 64 } }, required: ["refreshId"] },
      startableBy: { groups: ["<listgen-admins group id>"] }, // omitted: any user of the app
    },
  },
},
budgets: { background: { requestsPerDay: 25000, writesPerDay: 5000, dollarsPerDay: 5 } }, // lowers the operator's defaults
```

- **A module has the app's own grants** (fetch origins, LLM models, `shared` and `collection` app-data), never more, never user scope or delegated connections (I4). Narrowing a module to a subset is a [proposal](#proposals-awaiting-a-decision).
- **Input schema, in a restricted language.** Allowed keywords: `type` (object, string, number, integer, boolean, array), `properties`, `required`, `enum`, `maxLength`, `minimum`, `maximum`, `items` and `maxItems`. Objects never accept properties they do not list. `pattern`, `format`, `$ref`, `anyOf`, `oneOf`, `allOf` and `not` are refused, because an author-written regex or nested alternative can take the edge's shared event loop seconds per check. The portal refuses any other schema at deploy, and the edge checks submissions with a small Helix-owned validator whose cost grows with the input's size, not a general JSON Schema library. Finer checks belong in the module, since its input is untrusted anyway.
- **Who may start it.** A module is startable by any user of the app, or only by members of listed groups. The edge intersects the user's groups with the list at submit, as it does for app access. This is the first per-user permission inside an app; it is shaped to become part of per-app roles when those are built.
- **Jobs-only prefixes** are declared for the app, not per module, because any module of the app may write them. The edge refuses browser writes to them; everyone with app access can still read them. Marking an existing prefix jobs only does not make records browsers already wrote there trustworthy, so an app adopting it writes job output to a new prefix, or rebuilds the old one with a full run.
- **Approval.** These changes are **elevated** in `classifyChange` (ADR-0016) and need an admin: adding a module; widening who may start one; loosening a module's input schema so that it accepts input the old one refused; and removing or narrowing a jobs-only prefix, which widens who may write it. Removing a module, narrowing who may start it, tightening a schema and adding a jobs-only prefix are baseline. Platform job types stay baseline grants; modules must not reuse that path.
- **Code changes need no new approval** if the manifest is unchanged; changing a module's `path` is a code change. Every version is bounded by the app's grants and budgets, the operator's limits and the edge's per-request checks.
- **Each run pins its module.** A deploy records the sha256 of each module file in the version. The run record holds the hash in the app's live version at acceptance. The module service fetches that source through the callback and keeps it, by hash, while any run uses it, so new code never changes a run in flight. A live version that no longer lists the module, after a redeploy or rollback, ends that module's runs at their next request with `module_removed`.
- **Module files ship in the app's bundle,** readable by its users like any bundle file. Modules hold no secrets.

**Deliberate difference from ADR-0045:** granted types "must come from the installed production catalogue … never arbitrary actor names". Module names are the app's own; the admin's approval of the module list replaces the catalogue.

### Decision 3. Starting, owning and stopping a run

**Starting.** A signed-in user calls `POST /_api/jobs/modules/types/<module>` with JSON input and an optional `Idempotency-Key`. The edge accepts only approved modules, only from users the module allows, and only input that matches its schema. ADR-0045's submission throttle, 64 KiB input limit and caps on unfinished and retained runs apply.

**Run record.** Before forwarding, the edge writes one in `helix`: app, environment, server, owner (canonical oid, ADR-0048), module hash, the app's `jobsGeneration`, deadline. The signed submission carries its id, and every callback names it. ADR-0045's edge keeps no job records; this departure is for custom jobs only, because their code is untrusted and they run for hours.

- **Retry keys.** For custom jobs the edge's record holds the retry key, and the module service takes the run id the edge sends. A resend finds the same record only with the same app, environment, owner, module, key and input bytes, so a retry never makes a second run and one user's key never reaches another user's run. The key is kept, as ADR-0045 keeps keys, for thirty days after the run ends.
- **Failed forwards.** If the module service refuses the forward, the edge marks the record stopped. If the forward times out, the record stays live and counts against the owner's unfinished cap; a keyed resend forwards it again, and otherwise its deadline ends it.

**Owner and authority.** The submitting user owns the run (its audit trail, reading its result, logs and history, cancelling), under ADR-0045's exact-owner checks. Authority is the app's: the user is who the run is attributed to, not its principal. The run never uses, stores or forwards the user's session or refresh token (I4). ADR-0031's unattended-caller question stays open; the default is still to refuse.

**A run stops** when it finishes, at its **deadline** (operator-set, **24 hours by default**, sleeping and queueing included), or when its **owner cancels**, an **admin stops** it, an **admin removes** the module's approval, a redeploy **removes the module**, or the **app is archived**. Signing out or losing access to the app does **not** stop it (an accepted risk).

- **Stops on the run record take effect at the next request.** The edge reads the record from the database on every callback, not from its registry copy. The stopped mark is set by the edge for an owner's cancel, by the portal for an admin's stop, and by the edge when the runner reports that the root run ended. The deadline is the backstop if that report never arrives.
- **Stops through the generation take effect when the edge's registry copy reloads:** about 100 ms after the change, or within one reconcile interval (60 seconds by default) if the change notification is missed. A callback in that window still passes. Whether the callback should read the generation from the database instead is open question 7.
- **Removing an approval increments the app's `jobsGeneration`,** as archiving does. Every run of the app then fails the generation check, and re-approving the module does not revive them. This ends all the app's custom-job and `jobs:fetch` runs, which suits a rare action meaning "stop this app's background work". The revoked module's runs end with `approval_revoked`, its other modules' runs with `app_stopped`, and `jobs:fetch` runs as ADR-0045 already maps a stale generation. Lifecycle delivery treats the increment as a new generation with the app still live, which needs a code path that raises the generation without changing the archived state.
- **The module service cancels too.** The owner's cancel uses ADR-0045's cancel route; admin stops, revocations and archiving use ADR-0045's lifecycle outbox, which gains a per-run record type. The runner checks before each dispatch and before resuming from `h.sleep`. The module service has no platform-database access, so a slow cancel only wastes sandbox time.
- **Restoring the `helix` database** could make a stopped run look live and set each app's generation back to a value issued since the backup. Incrementing it by one could land on such a value and revive work stopped after the backup. So the restore runbook raises every app's generation by a large jump (about 1,000,000; the column is a 32-bit integer) and keeps job callbacks closed until the edge has loaded the new values.
- **Restoring the module-service database** leaves in-progress runs with histories shorter than what happened; replaying them would resend every request since the backup. So the runbook stops every run that was in progress before the runner starts again. Runs ended by either restore end with `restored`. The steps are in the [design doc](../design/custom-jobs.md#8-restores).

### Decision 4. Every request goes through the edge

**The runner uses ADR-0045's signed jobs → edge callback,** discipline unchanged: separate secrets per server and direction; short-lived instructions binding server, operation, resource and body hash; nonces burned in a table granted to the edge alone; generation checked before dispatch; environment tiers refused across; one fetch-policy core for browser and job callers.

- **New callback operations** carry the `h.*` requests: fetch with method, headers and body; data get, put, list and append; LLM; a run's pinned module source by hash; and the runner's report that a root run ended. Today's callback sends only a bodyless `GET` for `jobs:fetch` and collapses every upstream failure into one refusal. The operations, and the request-size limits they inherit from the matching `/_api/*` routes, are specified in the [design doc](../design/custom-jobs.md#1-callback-operations). Non-`GET` fetches rely on egress enforcing the signed method, path, query and credential destination.
- **Each callback accepts only its own server.** Today the `jobs:fetch` callback accepts any configured server's signature and looks up no run, and a test expects a second server to succeed. That callback now accepts only claims whose qualified type is one of the app's granted platform `jobs.types`, so the module service's `modules:*` claims are refused there. The custom-job operations require the signing server to be the one the run record names. Neither needs new configuration: the qualified type already names its server.
- **The edge never takes a run's authority from the callback (I5).** Each callback names the root run and the child path. The edge refuses if the run record is missing, stopped, past its deadline, on an old generation, names another server, or disagrees with the callback's app, environment or owner. Then it applies the `/_api/*` policy path: module still approved and still in the live version, request within grants, background budget, fetch policy, jobs-only prefixes, metering, audit. `gateway_calls` gains a `jobRunId` column.
- **Upstream failures are answers.** An upstream 4xx or 5xx reaches the job with its status and body. Platform refusals end the run.
- **LLM answers stream through the edge** without being buffered there; the runner assembles the full answer for the history.
- **Collection rows written by a run** carry the run id and effect key in two new nullable columns, with no IP hash or user agent, which would describe the runner. A unique index on app, collection and effect key, applying only where the key is set, lets the edge append with `INSERT … ON CONFLICT DO NOTHING`, which needs only the INSERT privilege the edge already has. A repeated append answers as the first did. Browser rows have no key and are unaffected.
- **Job code never sees the callback credential (I2).** Only the runner holds it.
- **Adversarial tests** cover every new operation **in the same change**: unknown, stopped, expired or stale-generation run; mismatched app, environment or owner; a callback signed by the wrong server on either the old route or the new operations; unapproved or removed module; disallowed user; input outside the schema, and a schema outside the restricted language; archived app; request outside grants or over budget; browser write to a jobs-only prefix; data write without a precondition; a repeated append with the same effect key.

### Decision 5. Budgets and limits

Every limit is either an app budget the operator bounds, or an operator setting. Nothing is unbounded.

- **A background budget.** Custom jobs draw on their own daily allowance for requests, writes and LLM spend, separate from the budgets the app's tab uses, which do not change. Every refusal from it ends the run with `refused_budget`. A run cannot use up the tab's allowance, and heavy use in a tab cannot end a run.
- **Install defaults.** The operator sets default background budgets. A manifest may set lower ones but cannot remove them; a manifest that sets none gets the defaults.
- **Per-app limits on work, not on runs.** The operator sets, per app and environment, how many steps may execute at once (sandbox CPU) and how many requests may be in flight at once (each fetch, LLM or data request holds one until its answer arrives). A run waiting on anything (requests, children or a sleep) holds neither, so a parent waiting on its children never blocks them. Steps and requests over a limit queue rather than fail, served round-robin across the app's owners so one user's backlog cannot starve another's runs.
- **Open runs** are bounded by ADR-0045's caps on unfinished root runs and by the per-run request limit, which counts each `h.child` as a request. A child is admitted only if its root's request count has room.
- **Per-run limits,** enforced by the runner before dispatch: deadline, requests, requests in flight, history size. Values other than the deadline are [proposals](#proposals-awaiting-a-decision).
- **Counting.** The edge checks the background budget before dispatch from daily counters in its counter store (`apps/edge/src/gateway/counterStore.ts`), instead of counting `gateway_calls` rows, and records actual use after the answer: a write counts only when it succeeds, so a `412` costs nothing (ADR-0041 decision 7), and an LLM call adds its actual cost. The counter store therefore gains an increment by an amount. Concurrent requests can overshoot a budget by at most the app's requests in flight. The tab's budget readers skip rows with a `jobRunId`, so job traffic never draws on the tab's allowance. `gateway_calls` gets a retention period and is pruned.
- **Pacing.** The operator sets a **pace per origin** in calls per second. The runner holds every request to it across runner processes, since ADR-0045's rolling deployments briefly run two workers. On an upstream 429 the runner slows that origin, honours `Retry-After` and retries a bounded number of times; then the job gets the 429 as an answer. The back-off values are a proposal, and the design doc gives the retry rules.

### Decision 6. The engine: QuickJS compiled to WebAssembly, built by Helix, with fuel

**Why.** A job needs only ECMAScript over JSON, so the smallest boundary is practical. Guest objects in a QuickJS Wasm instance hold no host references, and the instance reaches the host only through fixed imports: 19 in the Helix build (abort and assert, a clock, heap resize, stdout and stderr, glue callbacks), none for files or sockets [spikes §1]. A QuickJS memory-safety bug corrupts only its instance; going further takes a second, independent bug in V8's WebAssembly implementation or an import (I8). **One instance per run, never shared.**

**Loading and stepping.** A fresh instance gets the prelude, then the job's **source**: never bytecode, which quickjs-ng treats as equivalent to untrusted native code [spikes §5]. No module loader is installed. A step resolves the delivered answers and drains QuickJS's pending-job queue; the requests still outstanding are its output.

**Ambient API (I2):** ECMAScript built-ins only. No `Date`; `Math.random` throws; no timers, `console`, `WebAssembly`, `Atomics`, `WeakRef` or `FinalizationRegistry`. `h` is frozen; the prelude deletes its own globals before the job loads. Each engine upgrade checks reachable globals against an allowlist; any change blocks it.

**Per-run limits inside the engine.** QuickJS checks its interrupt deadline only in the interpreter loop and a few built-ins, so native loops in string, JSON, typed-array and BigInt built-ins never check it. [quickjs-ng issue 1753](https://github.com/quickjs-ng/quickjs/issues/1753) reports `Array.prototype.join.call({length: 2**32-1}, "")` running for four to five minutes, and [issue 1856](https://github.com/quickjs-ng/quickjs/issues/1856) lists more cases. The interrupt handler and stack limit also live in linear memory, which a memory-safety bug can overwrite. Fuel closes both gaps. Both issues were open on 2026-12-13; the timing and the linear-memory claim come from one reviewer's reading and were not reproduced, so evidence item 2 measures them on the Helix build.

| Limit | Mechanism | A tripped limit takes down |
|---|---|---|
| Memory | QuickJS heap limit, plus a hard per-instance `WebAssembly.Memory` maximum (the guarantee) | The run. **Any out-of-memory error ends the instance**, because an out-of-memory runtime can trap later [spikes §1] |
| Stack | QuickJS stack limit, below where V8's own stack overflows first [spikes §1] | The run. Any host-level fault discards the instance |
| CPU per step: fuel | A metering pass after `emcc` adds a counter, held in a Wasm global outside linear memory, that every executed block decrements, built-ins included. The runner sets each step's fuel | The run, with `engine_limit`. Fuel counts work, not time, so a replay trips at the same point |
| CPU per step: interrupt | QuickJS's interrupt deadline, uncatchable by job code. It is wall-clock time, so it is set well above what the step's fuel allows and never trips first on a busy host | The run |
| Wall clock: watchdog | Each sandbox host's main thread gives every step a limit well above the fuel allowance and calls `worker.terminate()` on overrun | The run in progress fails with `engine_limit`; the thread's other runs, all the same app's, replay elsewhere. Each firing raises an alert |

**Helix builds the engine.** The npm `quickjs-emscripten` builds bundle quickjs-ng v0.12.1, five or more releases behind; upstream's regression test for the critical GHSA-m53g-qx47-3h38 crashes both; and their memory limit fails (a 32 MiB limit let a job reach 2 GiB) [spikes §1]. Helix CI builds from a pinned, sha256-checked quickjs-ng release amalgam, or a pinned master commit for an unreleased memory-safety fix; quickjs-emscripten's C glue at a pinned commit plus a Helix patch of about 40 lines; `emcc` from the digest-pinned `emscripten/emsdk` image; and the fuel metering pass. No quickjs-libc. Each bump passes a release suite: smoke job, memory bombs, fuel and interrupt probes including the issue 1753 and 1856 cases, a check that the metering pass ran, stack and out-of-memory probes, globals allowlist, Wasm import list, and upstream security regression tests. It records the upstream tag or commit, amalgam sha256, emsdk digest and `.wasm` sha256.

**Standing cost.** Since 2026-10-11, quickjs-ng accepts no private security reports and issues no CVEs, and fixes reach master weeks before a release [spikes §5]. No scanner will flag exposure, so the module service's owner reviews quickjs-ng master at least weekly, rebuilds from a pinned commit when a memory-safety fix lands, and ships rebuilds as flagged security releases named in the release notes and deployment catalogue (ADR-0036). Effort: about half a day per routine release; one to three days when the C API or emsdk breaks [spikes §1]. **Node's patch level becomes part of the boundary,** because V8 runs the Wasm.

### Decision 7. The module service: a runner, and a sandbox pool that holds nothing

**`deployCustomJobs`** deploys the module service. It is off by default and requires `deployJobs`. When it is off, the portal refuses module approvals and `helix capabilities` reports custom jobs as unavailable. The deploy skill states no availability; it points authors to `helix capabilities` (ADR-0052).

The service is **a second named job service under ADR-0045**, with what that amendment gives every server: a private database with runtime and migration roles, three directional secrets, a lifecycle-outbox target, deployment-optional intake. It has **two images**:

- **The runner** holds the database credentials and callback signing key. It drives runs, keeps histories and performs requests through the callback.
- **The sandbox pool** runs job code and holds nothing worth stealing: no managed identity, no Key Vault, database or mounted secrets, and no outbound network. Sandbox hosts run with cgroup CPU and memory limits, a read-only root filesystem and a non-root user. Whether ACA lets Helix drop Linux capabilities or set `no-new-privileges` is not documented; the spike establishes it.

**One sandbox host process per app and environment.** A sandbox host produces every request its runs make, so a host shared by two apps, or by one app's development and production runs, would let one double escape act with the other's grants or data. Each app's runs in each environment therefore execute in a process of their own. A process starts for the first such run and exits when none are left. The runner assigns each process to one app and environment, and refuses, on that connection, any frame naming another run. Inside it, a main-thread router fronts `worker_threads`; an instance lives on one thread, idle instances are evicted under a per-thread cap and replay on their next step, and a dead thread's runs replay on another [spikes §2].

**Who starts those processes, and what separates them, is decided by the spike, as one of two packages:**

- **A. ACA dynamic sessions,** one session per app and environment, with egress disabled. Azure puts each session behind its own Hyper-V boundary and starts it, so Helix runs no process spawner and the pool shares no kernel between apps. This package also gives the network isolation below.
- **B. Its own subnet, plus a named supervisor** in each pool container. The supervisor holds only the privilege to start a process under a fresh uid, never runs job code, accepts only "start a host for this app and environment" and "stop" from the runner and no frame from a host, and reaps hosts if the runner dies. The spike must show that hosts under separate uids cannot trace or read each other, and what capability control ACA allows.

**The pool's network is isolated on every install, whatever the firewall setting.** Workload profiles share their environment's subnet, network rules apply per subnet, and with `deployFirewall=false` the `apps` subnet has default internet egress. With the firewall on, its platform allow list still includes multi-tenant hosts (`*.blob.core.windows.net`, `ghcr.io`) an attacker can own accounts on. So:

- **Under package B, the pool runs in its own ACA environment and subnet.** Its NSG denies all outbound traffic except the private endpoint of a private container registry holding the pool image, plus what ACA needs to run the environment, which the spike establishes. The release pipeline copies the pool image into that registry. **Under package A**, disabled session egress does the same.
- **Hosts open no connections.** The runner connects to each host, and every exchange, including the self-check's runner probe, travels on that connection.
- **Each sandbox host checks its own isolation** at start and periodically. It must fail to resolve or reach a public address, the cloud metadata endpoint, a managed identity endpoint and Azure Blob Storage, and must answer the runner. On any failure the host refuses runs, the service reports `degraded` on `/health`, and intake on that install stays closed. At deploy, and after every pool image update, the runner starts a probe host that runs only the self-check, so a fresh install can open intake before its first run. This list is also the contract for installs not on Azure.

**Protocol (I7):** newline-delimited JSON between the runner and its sandbox hosts, multiplexed by request id. Every frame from a sandbox host is untrusted: size-capped, parsed, matched to an outstanding request id and validated like a request. A step's answers and a replayed history are both sent in chunks within the frame cap, with the last chunk marked. The operations are in the [design doc](../design/custom-jobs.md#4-sandbox-protocol).

### Decision 8. Durability, history, results, logs and telemetry

**Each step,** the runner (dispatching through pg-boss in its own database, holding the run's claim and heartbeat) delivers arrived answers, takes the requests the job now waits on, checks its stop list and limits, dispatches each request through the callback at the origin's pace, and appends the step to the history.

- **The history is truth; a sticky instance is a cache (I7).** After a crash, restart, eviction or move, a fresh instance replays against the history with no network calls, in milliseconds for thousands of steps [spikes §2]. Replay time is recorded as a metric.
- **At-least-once effects.** An answer not yet in the history can repeat after a crash. To keep that window small, the runner appends the answers to data writes, LLM calls and non-`GET` fetches before its next dispatch; reads may be batched. Each request carries its effect key. For `h.fetch` the edge adds it as the `Idempotency-Key` header after filtering the job's own headers, so it reaches upstreams that de-duplicate and the job cannot override it. For collection appends, the unique index drops the repeat (Decision 4).
- **The run header pins** module hash, engine build and limit settings. A resume refuses if any differs.
- **Engine upgrades drain (I10).** The pool keeps every engine build with live runs; new runs start on the newest. An emergency upgrade that cannot wait is an explicit operator action that ends affected runs with `engine_retired`.
- **Results are private.** One per root run: the return value, readable only by the run's owner. Custom jobs get a larger result limit than ADR-0045's 64 KiB, stored in the module service's database under the history's retention. The owner's result route carries that limit for the module service, and keeps ADR-0045's 64 KiB bound for `jobs:fetch`. Output meant for everyone goes to `shared` app-data, usually under a jobs-only prefix. A child's return value goes to its parent.
- **Data writes** go through the edge with CAS, so the module service, like `jobs`, has no `app_data` grant.
- **The history is handled like a result,** since it holds third-party content: only in the module service's database, readable only by the run's owner (no admin override), for seven days after the run ends, then deleted within ADR-0045's cleanup bounds.
- **Logs and progress.** Each step's output from the sandbox carries `h.log` lines and `h.progress` values with its requests. The runner keeps them only the first time a step runs and drops them from replayed steps. Logs are stored with the run, capped, visible only to the owner, and never written to the platform log store, because they are untrusted text. Progress appears on ADR-0045's poll route.
- **Owner access.** Owners can download a run's result, logs and history through owner-only routes and the `helix` CLI, and replay a history locally ([design doc](../design/custom-jobs.md#5-author-tooling)). How the CLI proves to the app host that its user is the run's owner is open question 8.
- **Delivery gate.** Before intake opens, the service passes ADR-0045's common wire and signing fixtures and behavioural failure matrix, and the [evidence before intake](#evidence-before-intake).
- **Telemetry.** ADR-0045's rules apply. New spans: run lifecycle, replay, request dispatch, pacing, callback checks. New signals: watchdog firings, failed self-checks, replay time, queue wait under the per-app limits, refusals by server mismatch. Bounded dimensions: `appId`, environment, module-hash prefix, request kind, stop reason, engine build; never the owner's oid. `docs/features/observability.md` is updated in the same change.

**Outcomes.** Runs use ADR-0045's poll, cancel and result routes, statuses and retention, adding these `error.code` values:

| Outcome | Status | `error.code` |
|---|---|---|
| Cancelled by the owner or stopped by an admin | `cancelled` | `cancelled` |
| This module's approval removed | `cancelled` | `approval_revoked` |
| The app archived, or another module's approval removed (any other stale generation) | `cancelled` | `app_stopped` |
| The module is no longer in the app's live version | `cancelled` | `module_removed` |
| Ended by a database restore | `cancelled` | `restored` |
| Deadline reached | `failed` | `timeout` |
| Refused by a per-run limit | `failed` | `refused_ceiling` |
| Refused by the background budget (requests, writes or LLM spend) | `failed` | `refused_budget` |
| Refused by fetch policy | `failed` | `outbound_forbidden` or `delegated_unattended`, as for `jobs:fetch` |
| A request outside the app's grants: data scope or key, LLM model, or a write without a precondition | `failed` | `request_refused` |
| Engine limit tripped (memory, stack, fuel, watchdog) | `failed` | `engine_limit` |
| Replay did not match the history | `failed` | `nondeterminism` |
| Emergency engine retirement | `failed` | `engine_retired` |
| The job threw, or asked for a child export that does not exist | `failed` | `job_error` |
| Platform interruption with no recovery left | `crashed` | `platform_error` |

## Security: three walls

1. **Policy: an approved job can only ask, and every ask is checked.** Nothing runs without module approval, an allowed user and schema-valid input; the edge checks each request against its run record, grants, background budget, fetch policy and jobs-only prefixes, then meters and attributes it. _An attacker inside this wall_ gets what the app's grants and background budget allow, attributed under `jobRunId`: what its browser code could already do with a tab open.
2. **Engine: job code holds and reaches nothing, and one bug stays in one run.** No credential, network, clock or randomness; its own Wasm instance with 19 fixed imports; fuel and a watchdog bound its CPU. _An attacker with a QuickJS memory-safety bug_ controls only their own run's instance, which they already controlled.
3. **Platform: the sandbox holds nothing, reaches nothing, and serves one app in one environment.** Sandbox hosts have no identity, secrets, database or network, each serves one app and environment, the runner treats every frame as untrusted, and the edge does not take its word for which run a request belongs to. _An attacker with two chained bugs_ reaches their own app's sandbox process for that environment, which holds only authority they already had. Reaching another app needs a kernel or container escape.

Installs are patched only when a customer pulls a release (ADR-0028), so walls 2 and 3 must contain a **known, unpatched** engine bug (I8); hence the Helix-owned build and weekly upstream watch.

| Attacker, shallowest first | What they get | What stops them going further |
|---|---|---|
| A misbehaving approved job | Any request within the app's grants and background budget | Module approval; edge checks per request; per-app and per-run limits; metering and audit by `jobRunId` |
| A user starting a module directly, with crafted input | Runs of the modules they are allowed to start, with schema-valid input | Who may start each module; input schemas; modules that take what to touch from app data; ADR-0045's throttle |
| An author writing a schema built to be slow to check | Nothing | The restricted schema language, checked at deploy; a validator linear in input size |
| App JavaScript starting runs the user did not intend | Runs owned by that user | ADR-0045's throttle and caps, background budget, attribution, the user's cancel |
| A browser writing records the app treats as job output | Nothing under a jobs-only prefix | The edge refuses browser writes to jobs-only prefixes; removing one needs an admin |
| Prompt injection in fetched content | LLM output that misleads readers of the app's data, within its grants | Grants bound what a job can do; author guidance treats LLM output as untrusted text |
| A runaway, memory-bomb or deep-recursion job, or a native-loop stall | Its own run fails | Memory maximum, stack limit, fuel, interrupt deadline, watchdog |
| A QuickJS memory-safety bug | Its own run's instance, plus the host clock, stderr and its own recorded values | One instance per run; 19 fixed imports; fuel outside linear memory; Helix-built engine tracking upstream master |
| A QuickJS bug plus a V8 Wasm or host-import bug | Its own app's sandbox process for one environment: those runs. No credential or network | One process per app and environment, bound to it by the runner; a session or uid boundary from the package the spike selects; isolated pool network with a self-check |
| Escape to the node (a kernel or container bug) | The pool's nodes, and other apps' processes | Package A's per-session Hyper-V boundary, or package B's environment and subnet hosting nothing else |
| A compromised sandbox host lying in its frames | Wrong answers or values for its own app's runs | Frames capped, matched by id, validated; the runner's history is authoritative |
| A compromised runner | In runs the edge accepted and has not stopped: spend within their apps' grants and budgets, and forge their answers. Cannot invent a run, revive a stopped one, or use the `jobs` server's callback | The edge's run record and generation check; each callback accepting only its own server; background budgets; attribution; per-server secrets and databases (ADR-0045) |
| A restored `helix` database | Stopped run records, and generations issued since the backup, that look current again | The restore runbook's generation jump, with callbacks closed until the edge has loaded it |
| A restored module-service database | Every request since the backup sent again | The restore runbook stops in-progress runs before the runner starts |
| The owner loses access mid-run | Requests until the run finishes, is stopped or hits its deadline | The deadline; owner or admin stop, enforced at the edge on the next request |
| Hostile log content | Text shown to the run's owner | Stored per run, capped, never in the platform log store |

**Accepted residual risks:** the compromised-runner and owner-loses-access rows; a kernel or container escape crossing between apps; LLM calls and fetches repeated after a crash (Decision 8); approval covers the module list, not each code version, so authors can change job code without re-approval, within the app's grants and the operator's limits; an app can start a run for a signed-in user without a click, as with `jobs:fetch` today; a generation stop can take up to one reconcile interval to reach a callback; quickjs-ng issues no CVEs, so detection depends on the weekly upstream watch (open question 2).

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
- **A per-app limit on running runs.** The 2026-12-12 revision counted every run, children included, and released a slot only while sleeping. A parent waiting on its children then held the slots they needed, so the worked example could stall until its deadline. Limiting executing steps and requests in flight bounds the same resources without that deadlock, as Temporal's separate workflow-task and activity slots do.
- **An edge run record per child.** Would allow stopping one child alone, at the cost of an "admit child" callback and a row per child, thousands for one ListGen refresh. Children act under their root instead.
- **A driver that runs modules live in a browser tab.** Dropped. It could not perform jobs-only writes, since the edge cannot tell it from any other browser code; it needed its own sleep, children, budgets and retries; and loading the `.wasm` within the app's CSP was unsolved. Local replay covers debugging.
- **Leaving duplicate collection rows for the owner to remove.** Rejected: collections are write-only for apps (ADR-0015), so no app or job could ever drop them. The unique effect-key index prevents them instead.
- **Full JSON Schema at the edge,** with a linear-time regex engine for `pattern`. Rejected: a native dependency in the trusted path, and nested alternatives stay expensive.
- **A watchdog without fuel.** Simpler, and it bounds a stuck thread, but it is wall-clock based, so a replay can trip where the original run did not, and it ends every run on the thread. Fuel bounds the run itself; the watchdog stays as the backstop.
- **An edge receipt table for exactly-once effects.** Deferred. It would return the first answer to a repeated write or LLM call, at the cost of a new table and a lookup on every effect. Adding it later would not change the job API.
- **Memory snapshots** (as in Vercel's runtime). Deferred: replay is fast at Helix's history sizes, chunked replay frames solve frame size, and each snapshot is attacker-written memory Helix would keep. If added, each snapshot must be signed; bound to its run, module hash and engine build; restored only into a fresh process for the same app; discarded on engine upgrade; and held to the history's access and retention rules.
- **Writing large results to the owner's `user` app-data.** Rejected: it would breach I4. Results are stored privately by the module service instead.

### Other engines

Requirements: runs the module unchanged from source; no ambient I/O, clock or randomness; enforces limits; isolation unit no wider than one app's runs; pinned build; contains one bug on an unpatched install.

**workerd** (Cloudflare's open-source Workers runtime) was spiked three times [spikes §3]. For it: alignment with Cloudflare's agent ecosystem, browser V8 semantics, and easier jobs that do their own I/O. Against it: no limits when self-hosted ("single-tenant policy: no limits"); runs in one isolate share a trust domain, so safe isolation needs a container per (app, owner) created at runtime; a large ambient surface closed by a hand-maintained prelude, with DNS lookups even under `allow = []`; and platform modules reachable from job code [spikes §3].

| Requirement | QuickJS in Wasm (chosen) | workerd | Javy plus Wasmtime |
|---|---|---|---|
| Isolation unit | One Wasm instance per run, one process per app and environment | One container per (app, owner) | One OS process per step |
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
- **One engine bug, or two, stays inside one app and environment.** Crossing apps needs a kernel or container escape, which matches the browser's posture.
- **Isolation is tested on every install** by the self-check, which also defines what installs off Azure must provide.
- **Authors debug on the production engine,** locally, from a downloaded history.

**Bad, and accepted:**
- **More infrastructure.** Custom jobs add either dynamic sessions or an ACA environment and subnet with a private registry and private endpoint (roughly $50 a month, to be confirmed), a release step for the pool image, and capacity that may bill while idle.
- **Memory grows with the number of apps and environments running jobs at once,** one sandbox process each. The spike measures it.
- **Fuel slows job code,** by an amount the spike measures, and adds a metering step to the engine build and release suite.
- **Removing one module's approval ends all the app's background runs,** including `jobs:fetch`, because the generation is per app.
- **A redeploy or rollback that drops a module ends that module's runs.**
- **LLM calls and fetches can repeat after a crash:** an occasional double-billed LLM call or repeated external `POST`. Collection appends do not repeat.
- **The first per-user permission inside an app** arrives before per-app roles; it has to fold into them later.
- **Engine bugs become reachable server-side for the first time,** with a weekly upstream watch and Node's patch level as part of the boundary.
- **ADR-0020 is relaxed for one surface.** Bundles stay static; the gateway stays the only dynamic surface.
- **Two schema changes in `helix`:** a run-record table, and run-id and effect-key columns with a unique index on `app_collection_items`.
- **Docs change in the implementing work:** `apps/docs/src/apps/jobs.md`'s "jobs run platform-provided code only", the deploy skill's "no server code" (pointing to `helix capabilities` rather than stating availability), a new operator page for custom jobs, and the restore runbooks.

## Explicit non-goals

- **Jobs that perform their own I/O.** Every effect goes through the runner.
- **Acting as the user.** No user-scope app-data, delegated connections or user tokens.
- **Scheduled or standing runs.** Every run starts from a signed-in user's submission (open question 3).
- **Bytecode, runtime imports or a module loader.** Modules are single bundled source files.
- **Running modules in a browser tab.**
- **Replacing or changing ADR-0045's platform job types and the `jobs` service.** `jobs:fetch` stays right when no app logic is involved; its callback only gains the check that the claimed type is one the app was granted.

## Proposals awaiting a decision

None is decided; each needs a Helix owners' decision, informed by the spike, before implementation.

| Proposal | Proposed value or mechanism | Why |
|---|---|---|
| Per-run request limit | Up to 50,000 requests across the tree, each `h.child` counting as one | A ListGen refresh is about 21,000 lookups plus a few thousand public-data and app-data calls |
| Per-run history limit | 256 MiB | A history keeps whole answers. Re-measure in the spike |
| Requests in flight per run | From the spike | Bounds one run's burst within the app's limit |
| Default per-app executing steps and requests in flight | From the spike | Fairness between apps on one install |
| Default background budgets | From the spike and the first customers | Generous: these limits are about safety inside one organisation |
| Fuel per step | From the spike | Enough for real work between requests |
| Interrupt deadline per step | Well above the fuel allowance; from the spike | Must never trip before fuel |
| Wall-clock watchdog limit | About ten times the expected step time | Must never race fuel |
| Answer limit per request | From the spike, below the frame cap | Fits answers in the history and in replay frames |
| Result limit | From the spike | Large private results, under the history's retention |
| Retries for platform failures | Up to 5 attempts with back-off, then a transport-failure answer | A platform 503 or network error must not hold a run until its deadline |
| Pacing across runner processes | Shared counters in the module service's own Postgres database | ADR-0045 already gives the service a database; no Redis |
| One pace per origin shared by every app | Yes, with an optional per-app split | Two apps on one upstream doubled each other's run time [spikes §4] |
| Back-off on upstream 429 | Halve the pace, honour `Retry-After`, retry up to 5 times, then hand the 429 to the job | The usual additive-increase, multiplicative-decrease shape |
| Engine memory limit | 48 MiB heap limit inside a 64 MiB `WebAssembly.Memory` maximum | The Helix build held a 32 MiB limit at 31 MiB [spikes §1] |
| Engine stack limit | 256 KiB or less | At 512 KiB or more, V8's own stack overflowed first [spikes §1] |
| Protocol frame cap | 8 MiB | The spikes' value; answers and replay are chunked within it |
| Narrowing a module to a subset of the app's grants | Optional per-module `uses` list: fetch origins and data prefixes | Lets an admin approve a module that touches less than the whole app |

## Open questions

1. **Service name.** The feature is called custom jobs. The internal server name (`modules` in this ADR) and how ADR-0045's catalogue advertises it are still open.
2. **Who watches upstream?** Who reviews quickjs-ng master weekly, and what triggers a release from a pinned commit rather than a tag?
3. **Scheduled triggers** as standing approvals ("run nightly until revoked"): decide here, or in their own ADR?
4. **Module source size.** What is the largest module the service accepts?
5. **Pacing for browser callers?** The same operator setting could pace the fetch proxy for every caller, not only custom jobs.
6. **quickjs-ng or Bellard QuickJS?** ng releases faster and runs test262 in CI; Bellard's is in OSS-Fuzz and was slightly faster in the spike [spikes §5].
7. **Immediate generation stops.** Should the callback read the app's generation from the database rather than the registry copy, closing the reload window (Decision 3) at the cost of a query per callback?
8. **CLI owner access.** How does `helix jobs logs` and `history` prove the run's owner to the app host: a portal route that forwards to the module service, or a session for the app host obtained by the CLI?
9. **Can ACA express the pool?** Which package the spike selects, the minimum outbound access ACA needs, and its capability controls (evidence items 4 and 5).
10. **The out-of-memory trap.** In the glue or the engine, and does quickjs-ng master's `8e14a39` fix it? The terminal-instance rule contains it either way [spikes §1].

The 2026-12-12 revision settled whether the Javy plus Wasmtime fallback is needed: not for the first release.

## Evidence before intake

The original spikes ran on macOS, used the npm build for the pool tests, and were not kept. The new spike is committed, runs in CI on Linux, uses the Helix-built engine, and starts from the sandbox probe harness on the `poc/adr-0053-fetch-authority` branch. Its results are recorded in `docs/reviews/`. It must show:

1. **Engine:** the existing probe suite passes on the Helix build, including the heap bomb that failed on the npm build, with step, replay and memory figures re-measured on the `async`-function contract.
2. **Fuel:** the metering pass works on the Helix build; the issue 1753 and 1856 cases behave as reported without fuel, and fuel stops them and ends the instance cleanly; the slowdown it causes; a suggested allowance per step.
3. **Watchdog:** `worker.terminate()` stops a thread stuck inside Wasm.
4. **Per-app processes:** memory per process; which package fits (dynamic sessions per app and environment, or a supervisor starting processes under separate uids); for package B, that hosts cannot trace or read each other and which capability controls ACA allows; the runner refuses a run from another app's or environment's connection.
5. **Network on ACA:** for package A, dynamic sessions with egress disabled, for cost, start-up time, image source and fit with long-lived processes; for package B, the isolated pool environment with a private registry and the minimum outbound access ACA needs.
6. **Self-check:** the probe host passes on an isolated pool at deploy, and the check fails against each reachable target it tests.
7. **Replay:** chunked replay and chunked answer delivery work; replay time at 50,000 steps.
8. **Values** for the proposals marked "from the spike".

**Intake on an install opens only after these results are recorded and the self-check passes on that install.**

## Worked example: a ListGen refresh

Illustrative, like Decision 2's manifest syntax. ListGen keeps its properties in `shared` app-data, about 50 per group record (`aln/<group>`), and its list of groups in `aln/index`. A refresh confirms each property against a rate-limited account-lookup API: at most **15 lookup calls** per property, stopping at the first match. The planner works in tiers, cheapest first: the address as listed (0); spelling repairs from the official address point (1); other addresses on the same or nearby same-owner parcels (2); affordable-housing records bundled with the module (3); other address points within 150 m (4).

**Pass 1** runs tiers 0–1 for every property; **pass 2** runs tiers 2–4 for properties still unresolved. Each group's results go to `results/<group>`, a jobs-only prefix this version of ListGen writes for the first time, so no tab-written record sits there. Settled properties keep only the query that matched, so a group's record stays under the 64 KiB app-data value limit. People's review decisions live in separate records the job never touches. The `refresh` module is startable only by ListGen's admins, and its input is just a refresh id.

```js
// jobs/refresh.js. The planner imports are pure: no I/O, no Date, no Math.random.
import { planQueries, matchPremise, checkEligibility, publicDataRequest } from "../lib/planner.js";

const MAX_CALLS_PER_PROPERTY = 15;
const TIERS_BY_PASS = { 1: [0, 1], 2: [2, 3, 4] };

export default async function refresh({ refreshId }, h) {
  // Which groups to refresh comes from the app's own data, never from the input.
  const index = await h.data.get({ scope: "shared", key: "aln/index" });
  if (index.status !== 200) throw new Error(`aln/index: status ${index.status}`);
  const groups = index.body.groups;
  for (const pass of [1, 2]) {
    // A parent waiting on children holds no capacity; children run as the app's limits allow.
    await Promise.all(groups.map((group) => h.child("resolveGroup", { refreshId, group, pass })));
    h.progress({ step: pass, of: 2, label: `Pass ${pass} of 2` });
  }
  return { refreshId, groups: groups.length };
}

export async function resolveGroup({ refreshId, group, pass }, h) {
  const aln = await h.data.get({ scope: "shared", key: `aln/${group}` });
  if (aln.status !== 200) throw new Error(`aln/${group}: status ${aln.status}`);
  const prev = await readResults(group, h);
  const earlier = prev?.body.refreshId === refreshId ? prev.body.properties : {};

  const todo = aln.body.properties.filter((p) => needsWork(p, pass, earlier));
  if (todo.length === 0) return 0;

  const results = await Promise.all(
    todo.map((property) =>
      h.child("resolveProperty", { property, pass, earlier: earlier[property.id] ?? null }),
    ),
  );
  const mine = Object.fromEntries(todo.map((property, i) => [property.id, results[i]]));
  // Apply this run's results to whatever the record holds when it is written (ADR-0041).
  await writeResults(group, h, (current) => ({
    refreshId,
    properties: { ...(current?.refreshId === refreshId ? current.properties : {}), ...mine },
  }));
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
      if (calls >= MAX_CALLS_PER_PROPERTY) return { resolution: "stopped_at_cap", calls };
      calls += 1;
      tried.push(query);
      const answer = await h.fetch({ origin: "lookup", path: "/premises/search", query });
      if (answer.status !== 200) return { resolution: "lookup_failed", status: answer.status, calls };
      const premise = matchPremise(property, tier, answer.body);
      if (premise) {
        return { resolution: "candidate", premise, tier, query, calls, eligibility: checkEligibility(premise) };
      }
    }
  }
  // Only unresolved properties keep their tried queries, for pass 2.
  return pass === 1 ? { resolution: "unresolved", calls, tried } : { resolution: "not_found", calls };
}

function needsWork(property, pass, earlier) {
  const result = earlier[property.id];
  return pass === 1 ? result === undefined : result?.resolution === "unresolved";
}

async function readResults(group, h) {
  const answer = await h.data.get({ scope: "shared", key: `results/${group}` });
  if (answer.status === 404) return null; // no results yet
  if (answer.status !== 200) throw new Error(`results/${group}: status ${answer.status}`);
  return answer;
}

// Write with a CAS precondition (ADR-0041). A 412 means the record changed since it was read,
// possibly by this run's own write before a crash: re-read, re-apply the change and write again.
async function writeResults(group, h, apply) {
  for (;;) {
    const current = await readResults(group, h);
    const precondition = current ? { ifMatch: current.version } : { ifNoneMatch: "*" };
    const value = apply(current?.body ?? null);
    const write = await h.data.put({ scope: "shared", key: `results/${group}`, value, ...precondition });
    if (write.status === 200 || write.status === 201) return;
    if (write.status !== 412) throw new Error(`results/${group}: write status ${write.status}`);
  }
}
```

- **Nothing here waits on a timer, retries a request, counts a rate or saves a checkpoint.** The runner does all that.
- **A lookup error is an answer, not a refusal.** An upstream 5xx, or a 429 outlasting the runner's retries, arrives as `answer.status` and becomes `lookup_failed`. A limit or budget refusal ends the run (I6). A failed write or a missing record throws, so the run ends `job_error` instead of reporting work it did not save.

**Starting it.** The "Start refresh" button, shown only to admins, calls `POST /_api/jobs/modules/types/refresh` with `{ refreshId }` and one `Idempotency-Key` per click, reused only to resend that click after a lost reply. A user outside the admins group who calls the route directly is refused, and so is any input other than a refresh id of at most 64 characters.

**What happens during the run:**
1. **Each lookup goes through the edge,** which checks the `lookup` grant and the background budget and meters the call. Egress injects the API key, which the job never sees. The runner holds the operator's pace for the `lookup` origin and slows on a 429.
2. **The user closes the tab.** Nothing changes. Progress is there when they reopen ListGen.
3. **A runner process crashes.** A fresh sandbox replays each open run from its history in milliseconds, with no lookups, and continues from the first unanswered request.
4. **The background budget runs out.** The edge refuses the next lookup; the run ends `failed` with `refused_budget`. People using ListGen in their tabs are unaffected. Tomorrow, a new run of the same refresh id skips every property already settled.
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
