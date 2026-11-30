import { defineConfig } from "vitest/config";
import {
  REAL_STACK_FILES,
  REAL_STACK_PROJECTS,
  realStackFiles,
} from "./apps/jobs/src/test/realStackProjects.js";

// CI sets four workers for ordinary tests and one for a real-stack group.
// Local runs share this global budget across all projects.
function maxWorkers(): number {
  const raw = process.env.HELIX_TEST_MAX_WORKERS;
  if (raw === undefined || raw === "") return 10;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`HELIX_TEST_MAX_WORKERS must be a positive integer, got "${raw}"`);
  }
  return n;
}

const nodeEnvironment = {
  // The portal's env-built verifier chain requires an https issuer unless
  // this dev flag is set; tests inherit the container's http dev-IdP issuer.
  // The open-surface flags now default off (opt-in) — suites exercising the
  // public/password paths assume them on, so enable both here; the disallow
  // suites still flip the relevant flag to "false" explicitly.
  env: {
    PORTAL_OIDC_ALLOW_INSECURE: "true",
    PORTAL_ALLOW_PUBLIC_APPS: "true",
    PORTAL_ALLOW_PASSWORD_APPS: "true",
    // The internal-JWT keys. The portal's boot check
    // requires the edge↔portal key and egress's config the
    // portal↔egress one; the same dev-only well-known values the
    // devcontainer and CI set.
    HELIX_INTERNAL_SECRET: "aGVsaXgtZGV2LWludGVybmFsLXNlY3JldC0zMmItbWluIQ==",
    HELIX_EXCHANGE_SECRET: "aGVsaXgtZGV2LWV4Y2hhbmdlLXNlY3JldC0zMmItbWluIQ==",
    // Separation of duty stays ON for the suite whatever the ambient env
    // says — the devcontainer sets this true so a solo operator can drive
    // the whole approval loop locally, and inheriting that silently waived
    // the guard the approvals tests are asserting. The one test that wants
    // the flag opts in with `vi.stubEnv`.
    PORTAL_ALLOW_SELF_APPROVE: "false",
    // The devcontainer points this at the downloaded DB-IP file (ADR-0050).
    // Empty keeps every test-built portal from loading 127 MB; suites that
    // need geo inject a StaticGeoResolver.
    PORTAL_GEOIP_DB_PATH: "",
  },
};

// Shared node environment; each project uses the same boundary configuration.
export default defineConfig({
  test: {
    // One global budget even when several projects run locally.
    maxWorkers: maxWorkers(),
    projects: [
      {
        test: {
          ...nodeEnvironment,
          name: "node",
          include: ["{apps,packages}/*/src/**/*.test.ts"],
          exclude: ["**/node_modules/**", "apps/portal-web/**", ...REAL_STACK_FILES],
          environment: "node",
          // Only these tests use the shared test database. Real-stack suites
          // provision their own databases; SPA-only runs need no database.
          globalSetup: ["./vitest.globalSetup.ts"],
        },
      },
      ...Object.entries(REAL_STACK_PROJECTS).map(([name, suites]) => ({
        test: {
          ...nodeEnvironment,
          name,
          include: realStackFiles(suites),
          environment: "node" as const,
          // CI selects one group per runner and sets the global budget to one.
        },
      })),
      "./apps/portal-web/vite.config.ts",
    ],
  },
});
