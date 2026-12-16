# App-authored jobs panel review — 2026-12-10

A panel of five model reviewers, from three model families, reviewed
[ADR-0053](../adr/0053-app-authored-jobs.md) at `main` commit `3288540` and the
concept behind it, with a focus on security and developer experience. The Helix
owners went through the findings over 2026-12-10 to 2026-12-12, and ADR-0053 was
revised on 2026-12-12. This record is the snapshot of what the panel found and
what was decided about each finding; the revised ADR is the current statement.

## How the review ran

- **Round 1, independent.** Three reviewers read the ADR, the
  [engine spikes](2026-10-28-app-jobs-engine-spikes.md), the jobs plane design and
  the relevant code, and researched the concept and its prior art:
  - Kimi (Moonshot AI);
  - Claude Opus (Anthropic);
  - GPT Sol (OpenAI).
- **Round 2, judging.** Two reviewers from different families judged every round-1
  finding (confirm, refute, or change severity) and did their own review:
  - GPT Astra (OpenAI);
  - Claude Fable (Anthropic).
- **The task was unguided:** review the ADR and the concept, report every finding
  with its severity, location and evidence, focusing on security and developer
  experience. No checklist was given.

**Limits of the evidence:**
- Nothing was executed. No exploit was attempted, nothing was deployed to ACA,
  and the interrupt claims below rest on upstream source and issues, not a
  measurement on the Helix build.
- Kimi's verification pass stopped partway. Fable's four investigator reports
  were never merged or verified; its findings are single-source.
- Only some external links were opened by the reviewers. The prior-art facts
  used in the revised ADR were re-checked against the source pages on 2026-12-12.

## What held up

- The existing controls: signed single-use callback instructions, exact-owner
  reads, refusing delegated credentials to unattended callers, egress enforcement
  of the signed credential destination, loading source rather than bytecode, and
  one Wasm instance per run.
- QuickJS in Wasm over self-hosted workerd: all three round-1 reviewers agreed.
- The durable-execution concept: no reviewer found it unsound.

## Findings and what the revised ADR does

Severities are the round-2 judges' where they differed from round 1.

| Finding | Raised by | Severity | Revised ADR |
|---|---|---|---|
| A shared sandbox host lets a double escape act with other apps' grants, contradicting wall 3 | Kimi, Opus, Sol; both judges | High | **Decided:** one sandbox process per app, always, bound to that app by the runner (Decision 7, wall 3) |
| The pool's "no outbound network" is not true on Azure: workload profiles share a subnet, the firewall is off on both installs, and its allow list includes multi-tenant hosts | Kimi, Sol; Fable added the firewall and non-Azure points | High | **Decided:** own environment and subnet with a private registry, an isolation self-check on every install, dynamic sessions evaluated (Decision 7) |
| Native built-ins never check the QuickJS interrupt, so one line of job code can hold a thread for minutes | Fable | High | **Decided:** fuel metering added at build time, plus a watchdog (Decision 6) |
| The interrupt handler and stack limit live in guest-writable memory | Fable | High | **Decided:** fuel's counter lives in a Wasm global outside linear memory; I8 reworded |
| A lost answer repeats an effect; a replayed `put` can get a `412` for its own write | Kimi, Opus, Sol; both judges | High | **Decided:** effects are at-least-once, stated; effect answers saved before the next dispatch; `412` handled by re-reading; effect keys on fetches and collection rows. Edge receipts **deferred** (Decisions 1, 8) |
| `h.child(fn)` has no durable identity; the example's child functions are not exported | Kimi, Opus, Sol; Fable | High | **Decided:** children are named by export (Decision 1) |
| Child trees and requests in flight are unbounded | Kimi, Opus, Sol; both judges | High | **Decided:** per-app concurrency limit counting every run, with a queue; per-run step and in-flight limits (Decision 5) |
| Budgets are optional, and unset means unbounded | Kimi, Opus; both judges | High | **Decided:** operator defaults for a background budget that manifests can lower but not remove (Decision 5) |
| Runs and browser users share one daily budget | Fable | Medium | **Decided:** a separate background budget (Decision 5) |
| `gateway_calls` grows by a row per request and budgets count it with `COUNT(*)` | Fable | Medium | **Decided:** budget counters in the edge's counter store; `gateway_calls` pruned (Decision 5) |
| Any signed-in user can start a module directly, with any input | Fable | Medium | **Decided:** input schemas, per-module "who may start", input treated as untrusted (Decisions 1–3) |
| Moving large output to `shared` makes a private result visible to everyone with app access | Astra | High | **Decided:** larger private results stored by the module service (Decision 8) |
| Records described as job-only can be written by any browser | Astra | Medium | **Decided:** jobs-only shared-write prefixes (Decision 2) |
| Job-written collection rows would be attributed to the runner's network details | Astra | Medium | **Decided:** run id and owner, no IP hash or user agent (Decision 4) |
| Prompt injection from fetched content into shared data | Fable | Low–Medium | **Decided:** author guidance; LLM output is untrusted text |
| The edge run record has no finished state | Kimi, Opus, Sol | Medium (Fable), High (Astra) | **Decided:** the runner reports the end and the edge sets the stopped mark (Decision 3) |
| Removing an approval does not stop runs in flight today; revoke followed by re-approval is not fenced; the run is not bound to the approval that admitted it | Fable, Astra | High (Astra) | **Decided:** removing an approval increments the app's generation (Decision 3) |
| A database restore can revive authority or repeat effects | Astra | High if restored workers can dispatch | **Decided:** restore runbook increments every app's generation; repeats fall under at-least-once (Decision 3) |
| Stop is not immediate because the registry projection serves stale on load failure | Kimi, Opus | Medium (Fable), High (Astra) | **No change:** the projection reloads on database notification and is stale only when the database is unreachable, when the callback cannot burn its nonce either. _Corrected 2026-12-13: the reload is debounced and the listener reconnects on its own, so a stale read is also possible while the database is healthy; see the [second panel review](2026-12-13-custom-jobs-second-panel-review.md)._ |
| The callback carries only a bodyless `GET`, collapses failures, and caps answers at 64 KiB | Kimi, Opus, Sol | Medium–High | **Decided:** new callback operations, statuses passed through, streaming LLM; answer limit **from the spike** (Decision 4, design doc) |
| The replay frame cap (8 MiB) is smaller than the history cap (256 MiB) | Kimi, Sol; Fable | Medium | **Decided:** replay is chunked within the frame cap |
| Adding a job type is classified baseline, so a module could be added without an admin; the manifest cannot express modules; no per-file hash | Fable | Not rated separately | **Decided:** adding a module or widening who may start it is elevated; `modules` manifest entries; per-file hashes at deploy (Decision 2) |
| Spike evidence cannot be reproduced and did not run on Linux, ACA or the Helix build | Kimi, Sol | High (Astra), Medium (Fable) | **Decided:** a committed, CI-run spike gates intake (Evidence before intake) |
| The local engine differs from the server's | Kimi, Opus | Medium | **Decided:** the tab driver and local replay use the Helix-built `.wasm` |
| No route for owners to fetch logs or history; `h.log` and `h.progress` on replay undefined; inconsistent answer shapes; unclear retries | Kimi, Opus, Sol; Fable | Medium | **Decided:** owner routes and CLI; logging only on first execution; one answer shape; retry rules (design doc) |
| The child cap of 8 conflicts with the worked example | Kimi, Opus | Low | **Decided:** the per-parent cap is removed; children queue under the concurrency limit |
| Prior art: "no production system runs paused QuickJS jobs" | Opus, Sol; contested by Fable | Low | **Decided:** updated with Vercel's shipped opt-in runtime and LangChain's experimental one |
| A run continues after its owner loses access to the app | Kimi, Opus | Medium (both judges) | **Accepted risk**, unchanged |
| Approval covers the module list, not each code version | Opus, Sol | Medium (both judges) | **Accepted risk**, unchanged |
| A 24-hour deadline against long sleeps, with no continue-as-new | Fable | Medium | **Unchanged:** 24 hours, sleeping included, for the first release |
| Who watches quickjs-ng upstream | Kimi, Opus, Sol | Medium | **Open:** ADR open question 2 |

## Contested points

- **Vercel's QuickJS runtime.** Opus said it runs in production; Fable found only
  an RFC; Sol's verification and Astra found a shipped, opt-in runtime. The source
  pages, re-checked on 2026-12-12, support Sol and Astra.
- **An admin kill switch.** Opus said none exists; Astra and Fable said removing
  the module approval is the switch. Fable then showed it does not stop runs in
  flight today, which the generation increment now addresses.
- **Severities.** Fable lowered about thirty round-1 items, among them pacing, stop
  timing and sensitive history retention. Astra raised the near-deadline neighbour
  stall to High, which Fable's interrupt finding supports.
