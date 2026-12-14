# Reviews

Dated, point-in-time artifacts: review outputs, verification passes, and decision-support written
for a specific review. **Nothing here is maintained.** Each document is evidence of what was
believed and found on its date — reading one and assuming it describes the platform today is a
mistake. Where a review's conclusion still stands, it was folded into an
[ADR](../adr/) or a [feature doc](../features/), and _that_ is the current statement.

| Document                                                                                   | Date       | What it is                                                                                                                                     |
| ------------------------------------------------------------------------------------------ | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`2026-06-25-architecture-review.md`](2026-06-25-architecture-review.md)                   | 2026-06-25 | Review of the backend trusted path (edge, portal, egress, shared, secret-store) — where the implementation was thinner than the design claimed. |
| [`2026-06-25-architecture-review/`](2026-06-25-architecture-review/)                       | 2026-06-25 | The same pass's per-finding write-ups: SSRF/IPv6 canonicalization, instruction replay, edge↔egress TLS, instruction hardening, fail-closed startup guards, connection-binding integrity, docs consistency. |
| [`2026-06-26-adr-challenge.md`](2026-06-26-adr-challenge.md)                               | 2026-06-26 | A 5-model adversarial panel challenging every ADR then on file (UPHOLD / WEAKEN / OVERTURN), grounded in source.                                |
| [`2026-06-26-adr-challenge-verification.md`](2026-06-26-adr-challenge-verification.md)     | 2026-06-26 | Independent re-check of every row of the challenge against source — which challenges held, and which didn't.                                    |
| [`2026-06-build-vs-buy.md`](2026-06-build-vs-buy.md)                                       | 2026-06    | Decision-support for the M4.5 design review: why build Helix rather than assemble it from off-the-shelf products, and the strategic fork behind that verdict. |
| [`2026-08-20-entra-group-permissions-probe.md`](2026-08-20-entra-group-permissions-probe.md) | 2026-08-20 | Empirical probe of Microsoft Graph permission scoping for Entra group visibility: `GroupMember.Read.All` vs `Group.Read.All` across sixteen calls, claim transitivity, and the delegated user-plane alternative. Folded into [ADR-0040](../adr/0040-entra-group-visibility-directory-seam.md). |
| [`2026-08-20-entra-group-permissions-probe-protocol.md`](2026-08-20-entra-group-permissions-probe-protocol.md) | 2026-08-20 | The handoff brief that errand ran from — the `az`/Graph test protocol, kept so the probe can be repeated against another tenant. |
| [`2026-10-21-background-jobs-acceptance.md`](2026-10-21-background-jobs-acceptance.md) | 2026-10-21 | Release acceptance of the background jobs plane against its 71 criteria: the gate, the real-stack suites, a hand-driven journey, and the residuals left for a live rollout. |
| [`jobs-runner-poc-2026-10-08.md`](jobs-runner-poc-2026-10-08.md) | 2026-10-08 | Local pg-boss/TaskQ experiments: shared fault matrix, observed execution overlap, integration costs and production gaps. Informs ADR-0045's later runner decision. |
| [`2026-10-28-app-jobs-engine-spikes.md`](2026-10-28-app-jobs-engine-spikes.md) | 2026-10-28 | Findings of five spikes testing QuickJS-in-Wasm and self-hosted workerd as the engine for app-authored, no-I/O jobs: step and replay cost, limits, escape surface, isolation unit, a Helix-owned QuickJS build. Folded into [ADR-0053](../adr/0053-app-authored-jobs.md). |
| [`2026-12-08-app-tables-design-reviews.md`](2026-12-08-app-tables-design-reviews.md) | 2026-12-08 | Three model reviews (Astra, Kimi twice) of the app tables design, each finding mapped to the section that answers it. Folded into [ADR-0057](../adr/0057-app-tables.md). |
| [`2026-12-14-app-tables-panel-review.md`](2026-12-14-app-tables-panel-review.md) | 2026-12-14 | Panel review of ADR-0057 and the app tables design (Opus, Kimi, then Fable judging both), each finding mapped to its answer. Folded into [ADR-0057](../adr/0057-app-tables.md). |

ADRs 0001–0013 were scaffolded from the 2026-06-25 review; `ISSUE-xx` / `DEC-xx` references in
those ADRs point into it. ADRs 0025–0026 came out of the same pass. The open follow-ups distilled
from all of it live in [`../../TODO.md`](../../TODO.md).
