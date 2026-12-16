# Custom jobs second panel review — 2026-12-13

A second panel of five model reviewers, from three model families, reviewed the
2026-12-12 revision of [ADR-0053](../adr/0053-app-authored-jobs.md), with
[`docs/design/custom-jobs.md`](../design/custom-jobs.md) and the
[first panel's record](2026-12-10-app-jobs-panel-review.md), as branch commit
`b8fa472` against `main` commit `3288540`. All five returned "not ready". The Helix
owners went through the findings over 2026-12-13 to 2026-12-15, and ADR-0053 and
the design doc were revised on 2026-12-15. This record is the snapshot of what
the panel found and what was decided about each finding; the revised ADR is the
current statement.

## How the review ran

- **Round 1, independent.** Three reviewers reviewed the change as a diff:
  - Kimi (Moonshot AI);
  - Claude Opus (Anthropic);
  - GPT Sol (OpenAI).
- **Round 2, judging.** Two reviewers from different families judged every round-1
  finding (confirm, refute, or change severity) and did their own review:
  - GPT Astra (OpenAI);
  - Claude Fable (Anthropic).
- **The task was unguided:** review the change. No checklist was given.

**Limits of the evidence:**
- The change is documentation, so reviewers argued from the text and the code it
  describes. Kimi, Opus and Astra wrote probe tests against the documented examples and
  current code; those tests are not in the tree. Fable wrote none.
- Nothing was deployed to ACA. Fable could not open the quickjs-ng issues the
  engine decision cites; on 2026-12-13 both were confirmed to exist and be open,
  but their timing figure was not reproduced.

## What held up

- The durable-execution shape, the engine choice and the three walls: no reviewer
  challenged them.
- Archiving raises the app's generation, as the ADR claimed (Fable checked
  `apps/portal/src/jobs/lifecycle.ts`).
- None of the 45 round-1 findings was refuted outright.

## Decisions

Severities are the round-2 judges' where they differed from round 1.

| Finding | Raised by | Severity | Revised ADR |
|---|---|---|---|
| Parents hold concurrency slots while waiting on children, so the worked example stalls until its deadline | Kimi, Opus, Sol; both judges | Critical | **Decided:** a waiting run holds no capacity. The per-app running-runs limit is replaced by per-app limits on executing steps and requests in flight; open runs are bounded by root caps and a per-run request limit counting `h.child` (Decision 5) |
| Child runs have no edge identity, and effect keys collide across sibling histories | Kimi, Opus, Sol; both judges | Critical (Astra), Warning (Fable) | **Decided:** children act under the root's run record; callbacks carry the root run id and a deterministic child path; effect key `root:path:position`; only the root reports its end; `open` names the export (Decisions 1, 4; design §1, §4) |
| The existing `jobs:fetch` callback accepts any configured server's signature with no run lookup, so the module service could bypass the run check | Astra | Critical | **Decided:** `jobs:fetch` accepts only claims whose qualified type the app was granted; custom-job operations accept only the server the run record names; adversarial tests both ways (Decision 4) |
| The browser tab driver cannot perform the worked example's jobs-only write | Kimi, Sol; both judges | Warning | **Decided:** the tab driver is dropped; debugging is `helix jobs replay`, testing is a server run (Decision 1, Alternatives) |
| Enabling jobs-only leaves records browsers wrote earlier looking trusted | Astra | Warning | **Decided:** guidance to write to a new prefix or rebuild (Decision 2, design §5) |
| Collection duplicate keys sit in `meta`, which no app or job can read; the run id has no column | Fable | Warning | **Decided:** `run_id` and `effect_key` columns, a partial unique index and `ON CONFLICT DO NOTHING` (Decision 4) |
| Author-written input schemas can stall the shared edge (`pattern` took 10.9 s on 30 bytes) | Opus; both judges | Warning | **Decided:** a restricted schema language checked at deploy, objects always closed, a Helix-owned linear validator at the edge (Decision 2) |
| Per-app processes "under their own uid" need a privileged spawner the ADR never names, and contradict "all capabilities dropped" | Fable | Warning | **Decided:** the spike selects package A (dynamic sessions per app and environment) or package B (own subnet plus a named supervisor); the uid and capability claims are evidence items, not facts (Decision 7) |
| Restoring `helix` and adding one can reuse a generation issued since the backup; callbacks can resume before the increment lands | Kimi, Sol; both judges | Critical (Astra), Warning (Fable) | **Decided:** raise every generation by about 1,000,000 and keep callbacks closed until the edge has loaded it (Decision 3, design §8) |
| Restoring the module-service database resends every effect since the backup | Fable | Warning | **Decided:** stop in-progress runs before the runner starts; outcome `restored` (Decision 3, design §8) |
| The ListGen writer re-reads only the version and writes a stale value, erasing concurrent updates | Kimi, Sol; both judges | Critical (Astra), Warning (Fable) | **Fixed:** the writer re-applies its change to the latest record on every attempt |
| Collection appends and data reads skip the background budget | Kimi, Opus, Sol; both judges | Warning | **Fixed:** design §1 charges reads and appends |
| The `+1` counter store cannot hold LLM dollars, and charging at check time charges `412` retries | Kimi; both judges | Warning | **Fixed:** check before dispatch, record actual use after the answer; the counter store gains an increment by an amount (Decision 5) |
| Job rows in `gateway_calls` still count against the tab's budget readers | Astra | Warning | **Fixed:** browser readers skip rows with a `jobRunId` (Decision 5) |
| Removing or narrowing `jobsOnly`, or loosening an input schema, needs no admin | Kimi, Opus; both judges | Warning | **Fixed:** both elevated; `path` changes are code changes (Decision 2) |
| `jobsOnly` is declared on one module but any module may write the prefix | Fable | Observation | **Fixed:** declared at app level (Decision 2) |
| Sandbox processes are per app, not per app and environment | Kimi; both judges | Warning | **Fixed:** per app and environment throughout |
| No callback reports a run's end | Kimi; both judges | Warning | **Fixed:** `run.end` operation (design §1) |
| Logs and progress have no path from the sandbox | Kimi; both judges | Warning | **Fixed:** step results carry them; the runner keeps them only on first execution (Decision 8, design §4) |
| The self-check must reach the runner, but the NSG allows no such outbound traffic | Kimi; both judges | Warning | **Fixed:** the runner opens every connection; the probe answers on it (Decision 7, design §6) |
| A fresh install has no trigger for its first isolation check | Sol; both judges | Warning (Astra), Observation (Fable) | **Fixed:** a probe host at deploy and after each pool image update |
| `Idempotency-Key` is not in the header safelist, so the effect key never reaches the upstream | Kimi; both judges | Warning (Astra), Observation (Fable) | **Fixed:** the edge stamps it on the egress instruction after the safelist (design §3) |
| The `412` answer drops `currentVersion`, which write-only callers need | Kimi; both judges | Warning | **Fixed:** the `412` body carries it (design §2) |
| A transport failure after dispatch has no valid answer status | Kimi, Sol; both judges | Warning | **Fixed:** `status: 0`, `error: "transport"` (design §2) |
| The summary example reads `text` instead of `content` and stores an LLM error | Kimi, Sol; both judges | Warning | **Fixed:** checks both statuses and reads `content` |
| The example schema accepts extra fields | Kimi, Sol; both judges | Warning | **Fixed:** objects are always closed |
| The example reports completed work after a failed write | Astra | Warning | **Fixed:** a failed write throws |
| A group of matched results is 77 KB, over the 64 KiB value limit | Astra | Warning | **Fixed:** settled properties keep only the matching query |
| Result reads treat every non-200 as absent | Kimi; both judges | Warning (Astra), Observation (Fable) | **Fixed:** only `404` is absent; other statuses throw |
| A missing group index throws a generic error | Sol; both judges | Observation | **Fixed:** the example checks the status and names the record |
| The owner result route still caps answers at 64 KiB | Astra | Warning | **Fixed:** the custom-job limit for the module service, 64 KiB kept for `jobs:fetch` (Decision 8) |
| `open` cannot select a child's export; the first step cannot carry a result or recorded values; one step's answers can exceed a frame | Astra | Warning | **Fixed:** `open` carries the export; `open` and `step` return the same step result; live answers are chunked like replay (design §4) |
| Chunked replay has no final-chunk marker | Kimi; both judges | Warning (Astra), Observation (Fable) | **Fixed:** the last chunk is marked `final` |
| Request-size limits for body-carrying operations are unstated | Kimi; both judges | Observation | **Fixed:** each operation inherits its `/_api/*` route's limit (design §1) |
| The edge's retry-key lookup has no stated scope or lifetime; a failed forward leaves a live record | Fable | Warning | **Fixed:** scoped to app, environment, owner, module, key and bytes; thirty days; refused forwards stop the record (Decision 3) |
| A platform `503` retry has no limit and conflicts with "5xx is an answer" | Opus; both judges | Warning (Astra), Observation (Fable) | **Fixed:** upstream statuses are answers; platform failures retry a bounded number of times, then a transport answer (design §3) |
| The `429` back-off is stated as a rule while the ADR lists it as a proposal; appends described as carrying a precondition | Opus; both judges | Observation | **Fixed:** behaviour stated, values left to the proposal; append retries rely on the effect key |
| Revocation is not immediate: the registry reload is debounced and the callback can read the old projection after burning a nonce | Sol, Opus; both judges | Warning (Astra), Observation (Fable) | **Decided:** run-record stops take effect at the next request; generation stops within the reload window (about 100 ms, at most one 60-second reconcile interval), stated as a residual risk. Reading the generation from the database is **open** (open question 7). The first record's sentence is corrected |
| Outcome codes are missing for stale generations, removed modules, other modules' runs on revocation, ungranted data, disallowed models, missing preconditions and unknown child exports | Opus, Fable; Astra | Observation | **Fixed:** `app_stopped`, `module_removed`, `restored`, `request_refused` and `job_error` rows; every background-budget refusal is `refused_budget` |
| The manifest gives no name for lowering the background write budget | Opus; Astra | Observation | **Fixed:** `writesPerDay` in the example |
| An oversized answer ends the run after the effect already happened | Fable | Observation | **Fixed:** delivered as an answer marked `too_large` (design §1) |
| The interrupt deadline is wall-clock, the weakness used to reject a watchdog alone | Fable | Observation | **Fixed:** set well above the fuel allowance so it never trips first |
| Queue order across owners is unspecified; queue time and the deadline | Opus; both judges | Observation | **Fixed:** round-robin across owners; queueing counts toward the deadline |
| The deploy skill would state availability, which ADR-0052 reserves for `helix capabilities` | Astra | Observation | **Fixed:** the skill points to `helix capabilities` |
| "Whether ACA can express the pool" is listed as answered | Fable | Observation | **Fixed:** back as open question 9, tied to evidence items 4 and 5 |
| The engine's key facts rest on one unverified source | Fable | Observation | **Fixed:** issues linked and confirmed open; the timing marked unreproduced and measured by evidence item 2 |
| The CLI has no specified way to authenticate as the run's owner on the app host | Astra | Warning | **Open:** open question 8 |

## Contested points

- **Severity of the deadlock, child identity and restore findings.** Astra rated
  all three critical; Fable lowered child identity and restore to warnings, as
  gaps to close before building rather than defects in built code. Both agreed
  each needed a decision.
- **The `Idempotency-Key` safelist.** Kimi and Astra read it as a defect; Fable
  noted the safelist governs app-supplied headers, so a header stamped after it is
  a normal design that only needed stating. The revision states it.
