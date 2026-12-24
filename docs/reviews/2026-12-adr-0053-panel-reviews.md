# ADR-0053 panel reviews — December 2026

Three panels of model reviewers reviewed [ADR-0053](../adr/0053-app-authored-jobs.md)
and, from the second panel on, its design doc, now
[`docs/design/durable-server-functions.md`](../design/durable-server-functions.md).
The feature was called custom jobs during these reviews and was renamed durable
server functions on 2026-12-21; the findings below keep the names the panels
used (modules, the module service, jobs-only prefixes), which are now functions,
the functions service and server-only prefixes. After each panel, the
findings were walked through one at a time, decided, and the ADR revised. This
record is the snapshot of what the panels found and which findings changed the
design; the ADR is the current statement.

## How the panels ran

| Panel | Date | Reviewed | Round 1 | Round 2 | Verdict |
|---|---|---|---|---|---|
| 1 | 2026-12-10 | ADR-0053 as on `main` (`3288540`) and the concept behind it | Kimi, Claude Opus, GPT Sol | GPT Astra, Claude Fable | No verdict: a research review |
| 2 | 2026-12-13 | The first revision, branch commit `b8fa472` | Kimi, Claude Opus, GPT Sol | GPT Astra, Claude Fable | All five: not ready |
| 3 | 2026-12-16 | The second revision, branch commit `f7e9c72` | Kimi, Claude Opus, GPT Terra | GPT Sol, Claude Fable | All five: not ready |

- **Round 1 was independent.** Each reviewer reported every finding with its
  severity, location and evidence. The task was unguided: panel 1 was asked to
  focus on security and developer experience, panels 2 and 3 only to review the
  change. No checklist was given.
- **Round 2 judged round 1.** Two reviewers from other model families confirmed,
  refuted or re-rated every round-1 finding, then did their own review.

**Limits of the evidence:**
- The subject is documentation. Reviewers argued from the text and the code it
  describes. Several wrote probe tests against the examples and current code;
  those tests are not in the tree.
- Nothing was executed against an engine build or deployed to ACA. The quickjs-ng
  issues behind the fuel decision were confirmed to exist and be open on
  2026-12-13; their timing figure was not reproduced, and the spike measures it.
- Some single-reviewer findings were not independently verified. Where the
  revision relied on one, it was checked against the code first.

## What held up

- **The concept:** durable execution with deterministic, I/O-free job code and a
  trusted runner. No reviewer in any panel found it unsound.
- **The engine:** QuickJS in Wasm over self-hosted workerd, which all three
  first-panel reviewers agreed on.
- **The existing controls:** signed single-use callback instructions, exact-owner
  reads, refusing delegated credentials to unattended callers, egress enforcement
  of the signed credential destination, loading source rather than bytecode, and
  one Wasm instance per run.
- **The decisions of panels 1 and 2:** panel 3 challenged none of them, and its
  findings concerned protocol detail, the restore runbook and the worked examples.

## Findings that changed the design

Panel numbers show where each finding was raised.

| Finding | Panel | Decision | Where |
|---|---|---|---|
| A sandbox host shared by apps lets a double escape act with another app's grants | 1 | One sandbox process per app and environment, always, bound by the runner | Decision 7, wall 3 |
| The pool is not network-isolated on Azure: workload profiles share a subnet, the firewall is off on both installs, and its allow list includes multi-tenant hosts | 1 | Network isolation is always on and separate from the firewall; an isolation self-check gates intake | Decision 7, design §6 |
| Per-app processes "under their own uid" need a privileged spawner the ADR never named | 2 | The spike chooses package A (dynamic sessions per app) or package B (own subnet and a named supervisor); the uid and capability claims are evidence items | Decision 7, Evidence before intake |
| Native built-ins never check the QuickJS interrupt, and the interrupt state lives in guest-writable memory | 1 | Fuel metering added at build time, its counter in a Wasm global; a watchdog as backstop | Decision 6 |
| Children had no durable identity, then no edge identity, and effect keys collided across siblings | 1, 2 | Children are named by export and act under the root's run record, with a child path; effect key `root:path:position` | Decisions 1, 4 |
| A parent waiting on children holds its slot, so the worked example deadlocks | 2 | Runs always yield while waiting; per-app limits on executing steps and requests in flight replace the running-runs limit | Decision 5 |
| Child failures had no defined meaning | 3 | A child's own failure rejects `h.child` and is recorded; platform refusals end the whole tree | Decision 1, design §2 |
| A lost answer repeats an effect, and a read the job acted on may never have been saved | 1, 3 | Effects are at-least-once, stated; every delivered answer is saved before any effect is dispatched | Decisions 1, 8, design §3 |
| Duplicate collection rows could not be dropped by any reader | 2 | `effect_key` and `run_id` columns with a partial unique index; job appends use `ON CONFLICT DO NOTHING` | Decision 4 |
| A job cannot safely retry a failed POST | 3 | `idempotency-key` joins the request header safelist; the automatic key is a hash of the effect key | Decisions 1, 8, design §3 |
| Removing an approval did not stop runs in flight, and the edge run record had no finished state | 1 | Removing an approval raises the app's generation; the runner reports a run's end | Decision 3 |
| The legacy `jobs:fetch` callback accepted any configured server, bypassing the run check | 2 | Each callback route accepts only its own server, from claims the edge already has | Decision 4 |
| Database restores could revive stopped runs or repeat effects; the panel-2 fix had its own holes | 1, 2, 3 | All Helix databases live on one server and restore together; repeats after a restore are an accepted risk. The generation jump and restore runbook were dropped | Decision 3, Alternatives |
| A temporary refusal burned the retry key; a timed-out forward left an unreachable record | 3 | A run record is pending until the module service confirms it; a refusal or timeout stops it and frees the key | Decision 3 |
| Budgets were optional, shared with browser users and counted with `COUNT(*)` | 1 | A separate background budget with operator defaults, counted in the counter store; LLM calls reserve their maximum cost | Decision 5 |
| One user could fill an app's 20 unfinished slots with sleeping runs | 3 | A per-owner cap on unfinished custom runs | Decision 3 |
| Pruning `gateway_calls` contradicted ADR-0021's append-only ledger | 3 | Dropped; ledger growth noted and left to ADR-0021's deferred retention item | Consequences |
| Any signed-in user could start a module with any input, and author-written schemas could stall the shared edge | 1, 2 | Per-module `startableBy`; a restricted schema language checked at deploy and a Helix-owned linear validator at the edge | Decision 2 |
| Adding a module needed no admin, and removing protections was classed as baseline | 1, 2 | Adding a module, widening `startableBy`, loosening a schema, removing a `serverOnly` prefix and raising a background budget are elevated | Decision 2 |
| Private results moved to shared storage would be visible to everyone, and browsers could forge job output | 1 | Large private results stored by the module service; app-level jobs-only prefixes | Decisions 2, 8 |
| Owner routes would refuse module runs, and would hide outcomes once a module was removed | 3 | Owner reads depend on ownership, app access and retention only | Decision 3, design §5 |
| The browser tab driver could not perform jobs-only writes, and was a second path with different authority | 2 | The tab driver was dropped; debugging is `helix functions replay` | Decision 1, Alternatives |
| Testing in the dev tier ran the live module | 3 | Dev-tier submissions carry their own module source | Decision 3, design §5 |
| Authors had no logs, history or consistent answer shape | 1 | Owner routes and CLI for logs and history; one answer shape; stated retry rules | Decision 8, design §2–§5 |

## Accepted risks and open items

- **Accepted:** a run continues after its owner loses access to the app; approval
  covers the module list, not each code version; repeated effects after a
  restore; a double escape reads other owners' runs in the same app's process;
  revocation by generation takes effect within the registry's reload window.
- **Open:** who watches quickjs-ng upstream, how the CLI authenticates as a run's
  owner, and reading the generation from the database so stops are immediate.
  See the ADR's open questions.

## Everything else

The panels raised well over a hundred findings in total. Those not listed above were
mechanical: missing outcome codes and callback operations, protocol fields,
size limits, inconsistencies between the ADR and the design doc, and defects in
the worked examples. All were fixed in the text. About a third of the third
panel's findings concerned the ListGen example's code, which was trimmed to a
labelled sketch instead. The full panel reports are kept outside the repository.
