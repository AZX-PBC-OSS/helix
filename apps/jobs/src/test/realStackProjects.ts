/**
 * CI runs each group on its own runner with one Vitest worker. Keep the
 * longest recovery suite alone; balance the other groups by elapsed time,
 * not file count. ciGate.test.ts checks that every stack suite appears once.
 * See docs/runbooks/ci-test-concurrency.md before changing the grouping.
 */
export const REAL_STACK_PROJECTS = {
  "real-stack-recovery": ["runtimeRecovery"],
  "real-stack-outbound": ["outboundFetch", "capacity"],
  "real-stack-lifecycle": ["lifecycleCancellation", "retryIdentity", "retention"],
  "real-stack-overlap": [
    "workerOverlap",
    "deployedComposition",
    "trustBoundary",
    "journey",
    "namedServers",
    "realStack",
  ],
};

export function realStackFiles(suites: readonly string[]): string[] {
  return suites.map((suite) => `apps/jobs/src/${suite}.integration.test.ts`);
}

export const REAL_STACK_FILES = Object.values(REAL_STACK_PROJECTS).flatMap(realStackFiles);
