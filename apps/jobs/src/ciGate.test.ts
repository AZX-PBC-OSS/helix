import { execFileSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { REQUIRED_AMBIENT_KEYS } from "./test/realStack.js";
import { REAL_STACK_FILES, REAL_STACK_PROJECTS } from "./test/realStackProjects.js";

/**
 * The gate's CI wiring, pinned statically: GitHub Actions cannot run here, so
 * the only way a step can vanish from CI while the local gate still runs it —
 * or a real-stack prerequisite can go missing from the `test` job — is for a
 * test to read the workflow text and fail loudly. There is no YAML parser
 * dependency, so the extraction is plain string/regex over the files, the way
 * imagePackaging.test.ts does it.
 */

const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function readRepo(relativePath: string): string {
  return readFileSync(path.join(REPO_ROOT, relativePath), "utf8");
}

const WORKFLOW = readRepo(".github/workflows/ci.yml");
const DEV_COMPOSE = readRepo(".devcontainer/docker-compose.yml");
const GATE_SCRIPT = readRepo("check-and-lint.sh");

/**
 * The text of one job block: from `  <name>:` to the next two-space-indented
 * job key (every line inside a job block is deeper than that) or EOF.
 */
function jobBlock(name: string): string {
  const marker = `\n  ${name}:\n`;
  const start = WORKFLOW.indexOf(marker);
  expect(
    start === -1 ? undefined : start,
    `the ${name} job is missing from ci.yml — fix this extraction; the pins below are unverified until it reads`,
  ).toBeDefined();
  const bodyLines = WORKFLOW.slice(start + marker.length).split("\n");
  const end = bodyLines.findIndex((line) => /^ {2}[a-z][a-z0-9-]*:$/.test(line));
  return (end === -1 ? bodyLines : bodyLines.slice(0, end)).join("\n");
}

/** A job block's steps, split on the six-space list marker every step starts with. */
function steps(block: string): string[] {
  return block.split("\n      - ").slice(1);
}

describe("the CI jobs together run the whole local gate", () => {
  // CI invokes ./check-and-lint.sh by step name, so the gate a developer runs
  // and the gate CI runs stay one script. The flip side: a step added to the
  // script but named in no CI job runs locally and never in CI. This pin
  // makes that a red test instead of a silent gap, and refuses the soft-fail
  // forms (`|| true`, continue-on-error) that would green a failing gate step.
  it("runs static checks, dedicated types packaging, and sharded tests", () => {
    const all =
      GATE_SCRIPT.match(/ALL_STEPS=\(([^\n]*)\)/)?.[1]
        ?.trim()
        .split(/\s+/) ?? [];
    expect(
      all.length,
      "check-and-lint.sh's ALL_STEPS cannot be parsed — fix this extraction",
    ).toBeGreaterThan(0);

    const staticSteps = steps(jobBlock("static"));
    const staticRun = staticSteps.find((step) => step.includes("./check-and-lint.sh"));
    expect(staticRun, "the static job never runs ./check-and-lint.sh").toBeDefined();
    const staticNamed =
      (staticRun as string)
        .match(/^ {8}run: \.\/check-and-lint\.sh (.+)$/m)?.[1]
        ?.trim()
        .split(/\s+/) ?? [];
    expect(staticNamed).toEqual(all.filter((name) => name !== "test" && name !== "pack-types"));
    expect(all).toContain("pack-types");
    const packageSteps = steps(jobBlock("package-types"));
    const packageCommand = GATE_SCRIPT.match(
      /^wants pack-types && run_step "pack-types" (.+)$/m,
    )?.[1];
    expect(packageCommand).toBeDefined();
    const packageRun = packageSteps.find((step) =>
      step.includes(`run: ${packageCommand} --out "$RUNNER_TEMP/helix-types.tgz"`),
    );
    expect(packageRun, "the types job must run the local packaging check").toBeDefined();
    expect(packageRun).not.toContain("|| true");
    expect(jobBlock("package-types")).not.toContain("continue-on-error");
    const upload = packageSteps.find((step) => step.includes("actions/upload-artifact@"));
    expect(upload).toContain("name: helix-types-tarball");
    expect(upload).toContain("path: ${{ runner.temp }}/helix-types.tgz");
    expect(upload).toContain("if-no-files-found: error");
    expect(packageSteps.indexOf(upload!)).toBeGreaterThan(packageSteps.indexOf(packageRun!));

    const testSteps = steps(jobBlock("test"));
    const testRun = testSteps.find((step) => step.includes("./check-and-lint.sh"));
    expect(testRun, "the test job never runs ./check-and-lint.sh").toBeDefined();
    expect(testRun).toContain(
      './check-and-lint.sh test -- --project="${{ matrix.project }}" --shard=${{ matrix.shard }}',
    );

    for (const runStep of [staticRun as string, testRun as string]) {
      const command = runStep.split("\n").find((line) => line.includes("./check-and-lint.sh"));
      expect(command).not.toContain("|| true");
      expect(runStep).not.toContain("continue-on-error");
    }
  });
});

interface TestLane {
  lane: string;
  project: string;
  shard: string;
  workers: number;
}

function testLanes(): TestLane[] {
  const block = jobBlock("test");
  const matrix = block.slice(block.indexOf("      matrix:"), block.indexOf("    services:"));
  const lanes = [
    ...matrix.matchAll(
      /- lane: (\S+)\n +project: "?([^"\n]+)"?\n +shard: "(\d+\/\d+)"\n +workers: (\d+)/g,
    ),
  ].map((match) => ({
    lane: match[1]!,
    project: match[2]!,
    shard: match[3]!,
    workers: Number(match[4]),
  }));
  expect(lanes.length, "every matrix entry must be parsed").toBe(
    [...matrix.matchAll(/^ {10}- lane:/gm)].length,
  );
  return lanes;
}

function listedTests(args: string[] = []): Array<{ file: string; projectName: string }> {
  return JSON.parse(
    execFileSync(
      process.execPath,
      [
        path.join(REPO_ROOT, "node_modules/vitest/vitest.mjs"),
        "list",
        "--filesOnly",
        "--json",
        ...args,
      ],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: 30_000 },
    ),
  );
}

describe("CI partitions the complete suite without overlapping platforms", () => {
  it("assigns every real-stack suite to exactly one named group", () => {
    const stackSuites = globSync("{apps,packages}/*/src/**/*.test.ts", { cwd: REPO_ROOT })
      .filter((file) => /\bstartRealStack\s*\(/.test(readRepo(file)))
      .sort();
    expect([...REAL_STACK_FILES].sort()).toEqual(stackSuites);
    expect(new Set(REAL_STACK_FILES).size).toBe(REAL_STACK_FILES.length);
  });

  it("runs ordinary shards separately from one-worker real-stack groups", () => {
    const lanes = testLanes();
    const standard = lanes.filter((lane) => lane.lane === "standard");
    expect(standard).toEqual([
      { lane: "standard", project: "!real-stack-*", shard: "1/2", workers: 4 },
      { lane: "standard", project: "!real-stack-*", shard: "2/2", workers: 4 },
    ]);
    const stacks = lanes.filter((lane) => lane.lane !== "standard");
    expect(stacks.map((lane) => lane.project).sort()).toEqual(
      Object.keys(REAL_STACK_PROJECTS).sort(),
    );
    for (const lane of stacks) {
      expect(lane.lane).toBe(lane.project);
      expect(lane.shard).toBe("1/1");
      expect(lane.workers).toBe(1);
    }
    const run = steps(jobBlock("test")).find((step) => step.includes("./check-and-lint.sh"));
    expect(run).toContain("HELIX_TEST_MAX_WORKERS: ${{ matrix.workers }}");
    expect(run).toContain('HELIX_REAL_STACK_SLOTS: "1"');
    expect(jobBlock("test")).toContain("fail-fast: false");
    expect(jobBlock("test")).not.toContain("continue-on-error");
  });

  it(
    "discovers every test file exactly once across the CI project selectors",
    { timeout: 120_000 },
    () => {
      const all = listedTests();
      // list --filesOnly filters projects but does not apply sharding. The
      // matrix check above covers shard indices; discover each project once.
      const lanes = testLanes().filter(
        (lane, index, all) => all.findIndex((other) => other.project === lane.project) === index,
      );
      const selected = lanes.flatMap((lane) => {
        const tests = listedTests([`--project=${lane.project}`]);
        expect(tests.length, `empty CI lane: ${lane.lane} ${lane.shard}`).toBeGreaterThan(0);
        for (const test of tests) {
          const isStack = REAL_STACK_FILES.includes(path.relative(REPO_ROOT, test.file));
          expect(isStack, test.file).toBe(lane.lane !== "standard");
        }
        return tests;
      });
      const files = selected.map((test) => test.file).sort();
      expect(new Set(files).size).toBe(files.length);
      expect(files).toEqual(all.map((test) => test.file).sort());
    },
  );
});

describe("the test job provisions the real roles before the suite", () => {
  // The suites fail confusingly without the runtime roles; the provisioning
  // must also happen before the run step, not after (or alongside) the suite.
  it("applies the db-init SQL with ON_ERROR_STOP before Run checks (test)", () => {
    const testSteps = steps(jobBlock("test"));
    const roles = testSteps.findIndex(
      (step) => step.includes(".devcontainer/db-init/") && step.includes("ON_ERROR_STOP=1"),
    );
    expect(
      roles,
      "the test job never applies .devcontainer/db-init/*.sql with ON_ERROR_STOP=1",
    ).toBeGreaterThan(-1);
    const run = testSteps.findIndex((step) => step.includes("Run checks (test)"));
    expect(run, "the test job has no Run checks (test) step").toBeGreaterThan(-1);
    expect(roles, "the role provisioning must precede the test run").toBeLessThan(run);
  });
});

describe("the test job carries what the real-stack harness requires", () => {
  // startRealStack refuses to boot without its ambient keys, the portal/egress
  // boot paths read the dev KEK, and the child services reach each other
  // through the stack hostnames — which must resolve to loopback before any
  // of it starts. A key dropped from the job's env surfaces as a boot refusal
  // deep inside a shard log; the pin keeps the job honest instead.
  const testJob = jobBlock("test");
  const envBlock = testJob.slice(testJob.indexOf("    env:"), testJob.indexOf("    steps:"));
  const testSteps = steps(testJob);

  it("sets every REQUIRED_AMBIENT_KEYS key plus the KEK and the test DSN", () => {
    for (const key of REQUIRED_AMBIENT_KEYS) {
      expect(envBlock, `${key} is missing from the test job's env`).toMatch(
        new RegExp(`^ {6}${key}:`, "m"),
      );
    }
    expect(envBlock, "DEV_SECRETS_KEK_FILE is missing from the test job's env").toMatch(
      /^ {6}DEV_SECRETS_KEK_FILE:/m,
    );
    expect(envBlock, "TEST_DATABASE_URL is missing from the test job's env").toMatch(
      /^ {6}TEST_DATABASE_URL:/m,
    );
  });

  it("generates the dev KEK file", () => {
    const kek = testSteps.find((step) =>
      step.includes('openssl rand -hex 32 > "$DEV_SECRETS_KEK_FILE"'),
    );
    expect(kek, "no step generates $DEV_SECRETS_KEK_FILE").toBeDefined();
  });

  it("maps the stack hostnames to localhost before the run step", () => {
    const domain = envBlock.match(/^ {6}EDGE_BASE_DOMAIN: (\S+)$/m)?.[1];
    expect(
      domain,
      "the test job env does not name EDGE_BASE_DOMAIN — fix this extraction",
    ).toBeDefined();
    const hostsStep = testSteps.find((step) => step.includes("/etc/hosts"));
    expect(hostsStep, "no step maps the stack hostnames in /etc/hosts").toBeDefined();
    const runLine = (hostsStep as string).match(/^ {8}run: (.+)$/m)?.[1] ?? "";
    const mapped =
      runLine
        .match(/127\.0\.0\.1 ([^"]+)/)?.[1]
        ?.trim()
        .split(/\s+/) ?? [];
    expect(new Set(mapped)).toEqual(
      new Set(["db", "azurite", domain as string, `auth.${domain}`, `dev-api.${domain}`]),
    );
    const run = testSteps.findIndex((step) => step.includes("Run checks (test)"));
    expect(
      testSteps.indexOf(hostsStep as string),
      "the /etc/hosts mapping must precede the test run",
    ).toBeLessThan(run);
  });
});

describe("the test job's Postgres has the dev container's connection budget", () => {
  // The real-stack suites hold ~35 Postgres connections each and a shard can
  // run several at once, so the default 100 is not enough. A service container
  // cannot take a `command:`, so the job applies the dev container's budget
  // with ALTER SYSTEM + a restart — and must check the setting took, since a
  // silently unchanged budget fails suites at their connection peak, far from
  // the cause.
  it("raises max_connections to the dev value and verifies it took", () => {
    const dev = DEV_COMPOSE.match(/max_connections=(\d+)/)?.[1];
    expect(
      dev,
      "the dev container's max_connections cannot be parsed — fix this extraction",
    ).toBeDefined();
    const testSteps = steps(jobBlock("test"));
    const raise = testSteps.find((step) =>
      step.includes(`ALTER SYSTEM SET max_connections = ${dev}`),
    );
    expect(raise, `no step sets max_connections to the dev container's ${dev}`).toBeDefined();
    const step = raise as string;
    expect(step).toContain('docker restart "${{ job.services.db.id }}"');
    expect(step).toContain("SHOW max_connections");
    expect(step).toContain(`test "$actual" = "${dev}"`);
    const run = testSteps.findIndex((step) => step.includes("Run checks (test)"));
    expect(
      testSteps.indexOf(step),
      "the max_connections raise must precede the test run",
    ).toBeLessThan(run);
  });
});

describe("infrastructure validation stays in delivery", () => {
  // The Bicep templates are the deployed topology's source of truth, and the
  // publish path is where a broken template or a red lane must stop — the
  // image jobs wait on every gate so nothing ships past a failure.
  it("compiles the main template and its params in the bicep job", () => {
    const compile = steps(jobBlock("bicep")).find((step) => step.includes("az bicep build"));
    expect(compile, "the bicep job never compiles a template").toBeDefined();
    expect(compile).toContain("az bicep build --file infra/azure/main.bicep");
    expect(compile).toContain("az bicep build-params --file infra/azure/main.bicepparam");
  });

  it("has package and images wait on every gate job", () => {
    for (const name of ["package", "package-types", "images"]) {
      expect(jobBlock(name), `the ${name} job does not wait on the whole gate`).toMatch(
        /^ {4}needs: \[static, test, browser-lane\]$/m,
      );
    }
  });
});

describe("every job has a bound", () => {
  // A hung suite or image build otherwise burns the 6h runner default. The
  // test job's bound must also leave room for fault-injection polling deadlines.
  it("declares timeout-minutes on every gate job, the test job's at least 30", () => {
    for (const name of [
      "static",
      "test",
      "browser-lane",
      "bicep",
      "package",
      "package-types",
      "images",
    ]) {
      expect(jobBlock(name), `the ${name} job declares no timeout-minutes`).toMatch(
        /^ {4}timeout-minutes: \d+$/m,
      );
    }
    const test = jobBlock("test").match(/^ {4}timeout-minutes: (\d+)$/m)?.[1];
    expect(
      Number(test),
      "the test job's timeout must leave room for fault-injection polling deadlines",
    ).toBeGreaterThanOrEqual(30);
  });
});
