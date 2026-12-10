import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_SHUTDOWN_GRACE_MS,
  developerLocalOverridesSkipped,
  installGracefulShutdown,
  parseBooleanEnv,
  resolveServicePort,
  resolveShutdownGraceMs,
  type ShutdownLogger,
} from "./lifecycle.js";

describe("parseBooleanEnv", () => {
  it("uses the declared default only when the variable is absent", () => {
    expect(parseBooleanEnv({}, "FLAG", true)).toBe(true);
    expect(parseBooleanEnv({ FLAG: "fAlSe" }, "FLAG", true)).toBe(false);
    for (const value of ["", " true ", "1", "yes"]) {
      expect(() => parseBooleanEnv({ FLAG: value }, "FLAG", true)).toThrow(/FLAG/);
    }
  });
});

type SignalHandler = (signal: NodeJS.Signals) => void;
/** The one mocked `process.exit` shape the drain tests wait on. */
type ExitMock = { mock: { calls: unknown[] } };

/**
 * Capture the handlers `installGracefulShutdown` registers WITHOUT registering
 * them on the vitest process — a real SIGTERM mid-suite would otherwise try to
 * drain a fake app. The spy swallows the registration entirely; tests invoke
 * the captured handler directly.
 */
function captureRegistration(): Map<NodeJS.Signals, SignalHandler> {
  const handlers = new Map<NodeJS.Signals, SignalHandler>();
  vi.spyOn(process, "once").mockImplementation(((
    signal: NodeJS.Signals,
    handler: SignalHandler,
  ) => {
    handlers.set(signal, handler);
    return process;
  }) as unknown as typeof process.once);
  return handlers;
}

const silentLog: ShutdownLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

/**
 * Wait for the drain's `finally` to run — signalled by the exit call, not by
 * counting microtask turns (a chain that outlives its test hits vitest's
 * `process.exit` stub after the mocks are restored, which reports as an
 * unhandled rejection). Each `setImmediate` yields a full turn, flushing every
 * pending microtask chain before the check.
 */
async function untilDrained(exit: ExitMock): Promise<void> {
  for (let i = 0; i < 100 && exit.mock.calls.length === 0; i++) {
    await new Promise((r) => setImmediate(r));
  }
  expect(exit.mock.calls.length).toBeGreaterThan(0);
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("resolveShutdownGraceMs", () => {
  it("defaults when unset or blank", () => {
    expect(resolveShutdownGraceMs({})).toBe(DEFAULT_SHUTDOWN_GRACE_MS);
    expect(resolveShutdownGraceMs({ SHUTDOWN_GRACE_MS: "" })).toBe(DEFAULT_SHUTDOWN_GRACE_MS);
    expect(resolveShutdownGraceMs({ SHUTDOWN_GRACE_MS: "  " })).toBe(DEFAULT_SHUTDOWN_GRACE_MS);
  });

  it("parses a positive millisecond value", () => {
    expect(resolveShutdownGraceMs({ SHUTDOWN_GRACE_MS: "25000" })).toBe(25_000);
    expect(resolveShutdownGraceMs({ SHUTDOWN_GRACE_MS: "500" })).toBe(500);
  });

  it("refuses garbage, zero and negatives, naming the variable", () => {
    for (const bad of ["abc", "0", "-1000", "1e999"]) {
      expect(() => resolveShutdownGraceMs({ SHUTDOWN_GRACE_MS: bad })).toThrow(/SHUTDOWN_GRACE_MS/);
    }
  });
});

describe("installGracefulShutdown", () => {
  it("registers SIGTERM and SIGINT via process.once", () => {
    const handlers = captureRegistration();
    installGracefulShutdown({ close: async () => {} }, silentLog);
    expect(handlers.get("SIGTERM")).toBeTypeOf("function");
    expect(handlers.get("SIGINT")).toBeTypeOf("function");
  });

  it("drains and exits 0 once close resolves", async () => {
    const handlers = captureRegistration();
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const close = vi.fn(async () => {});
    installGracefulShutdown({ close }, silentLog, { graceMs: 5_000 });

    handlers.get("SIGTERM")!("SIGTERM");

    expect(close).toHaveBeenCalledTimes(1);
    // Not before the drain finishes.
    expect(exit.mock.calls.length).toBe(0);
    await untilDrained(exit);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("exits 0 (after logging) even when close rejects", async () => {
    const handlers = captureRegistration();
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const error = vi.fn();
    const close = vi.fn(async () => {
      throw new Error("hook exploded");
    });
    installGracefulShutdown({ close }, { ...silentLog, error }, { graceMs: 5_000 });

    handlers.get("SIGTERM")!("SIGTERM");

    await untilDrained(exit);
    expect(exit).toHaveBeenCalledWith(0);
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ event: "shutdown.error" }),
      "close failed during shutdown",
    );
  });

  it("exits at the hard deadline when close hangs", () => {
    vi.useFakeTimers();
    const handlers = captureRegistration();
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const warn = vi.fn();
    const close = vi.fn(() => new Promise<void>(() => {})); // never settles
    installGracefulShutdown({ close }, { ...silentLog, warn }, { graceMs: 25 });

    handlers.get("SIGTERM")!("SIGTERM");
    expect(exit.mock.calls.length).toBe(0);

    vi.advanceTimersByTime(25);
    vi.runAllTimers(); // the exit rides a queued setImmediate (the flush tick)
    expect(exit).toHaveBeenCalledWith(0);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: "shutdown.timeout", graceMs: 25 }),
      "shutdown deadline exceeded — in-flight work did not finish; exiting",
    );
  });

  it("does not exit before the deadline while close is still in flight", () => {
    vi.useFakeTimers();
    const handlers = captureRegistration();
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const close = vi.fn(() => new Promise<void>(() => {}));
    installGracefulShutdown({ close }, silentLog, { graceMs: 5_000 });

    handlers.get("SIGTERM")!("SIGTERM");
    vi.advanceTimersByTime(4_999);
    expect(exit.mock.calls.length).toBe(0);
    vi.advanceTimersByTime(1);
    vi.runAllTimers(); // the exit rides a queued setImmediate (the flush tick)
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("ignores a second signal during the drain", async () => {
    const handlers = captureRegistration();
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const close = vi.fn(async () => {});
    installGracefulShutdown({ close }, silentLog, { graceMs: 5_000 });

    handlers.get("SIGTERM")!("SIGTERM");
    handlers.get("SIGINT")!("SIGINT");
    handlers.get("SIGTERM")!("SIGTERM");

    await untilDrained(exit);
    expect(close).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it("logs the signal and grace period on entry", async () => {
    const handlers = captureRegistration();
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const info = vi.fn();
    installGracefulShutdown({ close: async () => {} }, { ...silentLog, info }, { graceMs: 1_234 });

    handlers.get("SIGTERM")!("SIGTERM");

    await untilDrained(exit);
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ event: "shutdown.signal", signal: "SIGTERM", graceMs: 1_234 }),
      expect.stringContaining("SIGTERM"),
    );
  });

  it("resolves the grace period from the injected env", async () => {
    const handlers = captureRegistration();
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const info = vi.fn();
    installGracefulShutdown(
      { close: async () => {} },
      { ...silentLog, info },
      {
        env: { SHUTDOWN_GRACE_MS: "750" },
      },
    );
    expect(handlers.size).toBe(2);

    handlers.get("SIGINT")!("SIGINT");

    await untilDrained(exit);
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ event: "shutdown.signal", signal: "SIGINT", graceMs: 750 }),
      expect.any(String),
    );
  });

  it("throws at install time on a bad SHUTDOWN_GRACE_MS", () => {
    captureRegistration();
    expect(() =>
      installGracefulShutdown({ close: async () => {} }, silentLog, {
        env: { SHUTDOWN_GRACE_MS: "soon" },
      }),
    ).toThrow(/SHUTDOWN_GRACE_MS/);
  });
});

describe("resolveServicePort", () => {
  it("resolves the first set key in priority order", () => {
    expect(resolveServicePort({ A: "8080", B: "9090" }, ["A", "B"], 3000)).toBe(8080);
    expect(resolveServicePort({ B: "9090" }, ["A", "B"], 3000)).toBe(9090);
  });

  it("an unset key falls through to the next, then the fallback", () => {
    expect(resolveServicePort({}, ["A", "B"], 3000)).toBe(3000);
  });

  it("a set-but-blank value is a boot error naming the key, not a silent fallback", () => {
    // The defect class: `Number("")` is 0 and Fastify's listen({ port: 0 })
    // binds an OS-assigned port — a service silently unreachable where the
    // operator pointed. Blank is set-but-unusable, deliberately stricter than
    // the blank-means-unset interval knobs.
    expect(() => resolveServicePort({ A: "" }, ["A", "B"], 3000)).toThrow(/A must be a TCP port/);
    expect(() => resolveServicePort({ A: "   " }, ["A", "B"], 3000)).toThrow(
      /A must be a TCP port/,
    );
  });

  it("a garbage or out-of-range value fails at boot naming the key", () => {
    for (const raw of ["abc", "0", "-5", "65536", "8080.5"]) {
      expect(() => resolveServicePort({ A: raw }, ["A"], 3000)).toThrow(/A must be a TCP port/);
    }
  });

  it("accepts the values the inline Number() parse accepted", () => {
    expect(resolveServicePort({ A: "8080" }, ["A"], 3000)).toBe(8080);
    expect(resolveServicePort({ A: " 8080 " }, ["A"], 3000)).toBe(8080);
    expect(resolveServicePort({ A: "0x1F90" }, ["A"], 3000)).toBe(8080);
    expect(resolveServicePort({ A: "65535" }, ["A"], 3000)).toBe(65535);
  });
});

describe("developerLocalOverridesSkipped", () => {
  it("skips the developer-local override file under the stack tooling's spellings", () => {
    // The stack tooling emits "1" (scripts/stack-env.mjs, the smoke driver);
    // "true" is the accepted human spelling. One home for the flag and its
    // vocabulary: the guard is copied into five composition roots, and a
    // vocabulary drift between copies would split resolved stacks across two
    // credential sets.
    for (const value of ["1", "true"]) {
      expect(developerLocalOverridesSkipped({ HELIX_STACK_ENV: value })).toBe(true);
    }
  });

  it("keeps the dev-stack override convention for unset, blank and opt-out values", () => {
    // Offset 0 emits nothing — the developer's .env.local files are the
    // configuration there, values winning over the inherited environment.
    for (const value of [undefined, "", "  ", "0", "false", "yes"]) {
      expect(developerLocalOverridesSkipped({ HELIX_STACK_ENV: value })).toBe(false);
    }
    expect(developerLocalOverridesSkipped({})).toBe(false);
  });
});
