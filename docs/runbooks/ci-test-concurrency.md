# CI test concurrency

Run full-platform suites on separate runners with one Vitest worker each.
An ordinary test file and a suite that starts an IdP, portal, edge, dev gateway,
egress and jobs service have different resource costs. Counting both as one
worker hid contention behind otherwise reasonable worker limits.

## Budgets and coverage

The `test` matrix in `.github/workflows/ci.yml` has six entries:

| Lane | Runners | Workers per runner | Suites |
| --- | ---: | ---: | --- |
| `standard` | 2 shards | 4 | `node` and `portal-web`; excludes all `real-stack-*` projects |
| `real-stack-recovery` | 1 | 1 | Runtime recovery, trust boundary, named servers |
| `real-stack-outbound` | 1 | 1 | Outbound fetch, capacity |
| `real-stack-lifecycle` | 1 | 1 | Lifecycle cancellation, retry identity, retention |
| `real-stack-overlap` | 1 | 1 | Worker overlap, deployed composition, journey, harness smoke |

Each entry has its own Postgres and Azurite. A real stack holds roughly 35
database connections; `HELIX_REAL_STACK_SLOTS=1` backs up the worker limit.
The database's 300-connection ceiling remains available to ordinary integration
tests. Increasing that ceiling does not create CPU capacity.

`apps/jobs/src/test/realStackProjects.ts` owns the groups. The node project excludes
their files. CI selects one real-stack project per runner and sets
`HELIX_TEST_MAX_WORKERS=1`, so its files run serially. `ciGate.test.ts` checks group membership, matrix budgets and shard
coverage, and asks Vitest to list the files selected by each CI project filter.
The project selections must cover the full suite exactly once. New suites calling
`startRealStack` must be assigned to a group.

All six entries are required by the existing `needs: test` dependency on CLI
packaging and image publication. A failure does not cancel sibling test entries.
No path filters or test retries bypass this gate. The static, browser and Bicep
jobs start alongside the test matrix: nine jobs can be active in this first wave.
Account-wide queueing still needs to be included when measuring delivery time.

GitHub currently documents 4 vCPUs and 16 GB RAM for public-repository standard
Linux runners. The six-entry layout spends more runner setup time to give each
platform its own resources. See [runner specifications](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)
and [account concurrency limits](https://docs.github.com/en/actions/reference/limits).

## Reproduce a lane

Run in the dev container, one invocation at a time:

```bash
# Ordinary tests: repeat with 2/2 for the other shard.
HELIX_TEST_MAX_WORKERS=4 HELIX_REAL_STACK_SLOTS=1 \
  ./check-and-lint.sh test -- --project='!real-stack-*' --shard=1/2

# One complete platform at a time; choose any real-stack project from the table.
HELIX_TEST_MAX_WORKERS=1 HELIX_REAL_STACK_SLOTS=1 \
  ./check-and-lint.sh test -- --project=real-stack-recovery --shard=1/1

# The complete local gate, including every project.
./check-and-lint.sh
```

The node project's shared database setup runs once before suite execution;
real-stack suites provision their own fresh databases. SPA-only runs need no
database. Separate local invocations selecting `node` must not share a test
database concurrently because setup truncates it. On a large host, running
several projects in one invocation is supported:
they share `HELIX_TEST_MAX_WORKERS` (default ten), and `HELIX_REAL_STACK_SLOTS`
retains its local default ceiling of six. The one-worker setting belongs to the
CI runner, so local runs can still parallelize suites across and within projects.

## Measure before tuning

The initial groups used local elapsed times to keep the longest recovery suite
alone and distribute the other expensive suites. In the last four successful CI runs
before this split, the slowest mixed test shard took 258–297 seconds including
setup. The [first successful run of the recovery fix](https://github.com/AZX-PBC-OSS/helix/actions/runs/46500671741)
had shard job times of 285, 226 and 297 seconds. Compare new first attempts to
that baseline; a successful rerun must not erase a failed first attempt.

On 2026-11-30, the isolated recovery lane passed locally with one worker and
four-core CPU affinity in 176 seconds for the test step. Its six tests included
the deterministic startup-race regression. Postgres and Azurite were outside
that affinity restriction, so this establishes that the lane works under the
worker budget, not its eventual hosted duration.

The [first hosted run of the split](https://github.com/AZX-PBC-OSS/helix/actions/runs/46505105311)
passed on its first attempt. Its full-stack suite totals were 177 seconds for
recovery, 207 for outbound, 228 for lifecycle and 269 for overlap. Full-stack
runners averaged 84–94% CPU idle, retained over 9 GiB free memory and showed no
swapping or CPU steal in the one-second samples. This establishes headroom for
the current layout in that run, not a safe higher concurrency or a long-term
failure rate.

The current grouping moves trust boundary (26.5 seconds) and named servers
(19.1 seconds) from overlap to recovery. Holding those measured durations
constant projects about 223 seconds of suite time in each of those groups,
with lifecycle becoming the longest at 228 seconds. That could save roughly
40–45 seconds on the slowest test step without increasing concurrency; verify
the gain in subsequent hosted runs. JUnit's top-level time sums suite durations,
so it is not elapsed wall time for the parallel ordinary-test shards.

Every test entry uploads `test-<lane>-<index>` artifacts for seven days, including
on failure. They contain:

- `junit.xml`: suite/test durations and failures. The suite duration includes
  setup and teardown; summing only test-case durations misses stack boot costs.
- `cpus.txt`: the runner's available CPU count.
- `resources.txt`: one-second `vmstat` samples covering the test command, including
  its child services and the runner's storage containers. The first sample's CPU
  values are averages since boot; use subsequent samples for the test interval.
  Inspect runnable tasks (`r`), CPU idle/wait/steal (`id`, `wa`, `st`) and swapping
  (`si`, `so`) together. Low free memory alone is not evidence of pressure because
  Linux uses memory for caches.

Use several first-attempt runs to compare each lane's duration, the slowest lane,
queue delay and failure rate. Keep setup time separate from the test step's
`timing:` line. A local CPU-affinity experiment can expose contention but cannot
reproduce GitHub's CPU performance, disk, memory limit or scheduling variability.

If one full-stack group consistently determines completion time while another
finishes early, move a suite between groups first. If every group is busy, add a
runner only after accounting for setup cost and account queueing. Keep one worker
per full-stack runner; raising it requires evidence that competing platforms
retain headroom. Tune ordinary-test workers independently. Growing deadlines,
adding retries or weakening assertions does not establish a safe resource budget.

Before shipping a change, run the coverage/budget test, validate the workflow
with `actionlint .github/workflows/ci.yml`, and pass the complete local gate.
After rollout, use the hosted artifacts to confirm the expected trade-off.
