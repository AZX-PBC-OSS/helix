import { webcrypto } from "node:crypto";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import {
  ConsentAttemptTagSchema,
  CONNECT_MESSAGE_VERSION,
  CONSENT_ATTEMPT_TTL_SECONDS,
  CONSENT_MESSAGE_OUTCOMES,
  CONSENT_MESSAGE_REASONS,
  HELIX_CONNECT_MESSAGE_SOURCE,
  type ConnectOutcomeMessage,
} from "@azx-pbc/shared";
import {
  ROUTE_CONSENT_CANCEL,
  ROUTE_CONSENT_START,
  ROUTE_CONSENT_STATUS,
} from "@azx-pbc/shared/telemetry";
import { buildApp } from "../app.js";
import { testEdgeConfig } from "../test/config.js";
import { FakeBlobReader, FakeRegistry, registryEntry } from "../test/fakes.js";
import type { ProxiedOriginCredential } from "../registry/projection.js";
import { buildConnectScript } from "./connectHelper.js";

/**
 * The connect helper. The script
 * is platform-authored inline JS, so its behavior is driven here in a scripted
 * browser-shaped sandbox: the REAL built script evaluates against fake
 * `window`/timers, and the tests drive gestures, messages, popup closes and
 * clock advances by hand. Nothing of the helper is re-implemented in the tests
 * — the string the edge ships is the thing under test.
 *
 * The HTTP-level half (below) proves the injection gating: the helper ships
 * only under the manifest's `shim.connect` grant, the
 * fetch shim's own behavior is untouched, and the receiver-verification
 * origins are the app host + the auth host.
 */

const APP_ORIGIN = "https://demo.local.helix.azxlabs.io:8080";
const AUTH_ORIGIN = "https://auth.local.helix.azxlabs.io:8080";
const VENDOR_ORIGIN = "https://vendor.example";
const PLATFORM_ORIGINS = [APP_ORIGIN, AUTH_ORIGIN];
const CANCEL_URL = `${APP_ORIGIN}${ROUTE_CONSENT_CANCEL}`;
const statusUrlFor = (ref: string): string =>
  `${APP_ORIGIN}${ROUTE_CONSENT_STATUS.replace(":ref", encodeURIComponent(ref))}`;
/** The helper's shipped cadences; the real script constant drives behaviour. */
const CLOSE_POLL_MS = 250;
const STATUS_POLL_MS = 1500;
const SETTLE_MS = 300;

/** A valid completion message the way a platform popup page posts it. */
function message(overrides: Partial<ConnectOutcomeMessage> = {}): ConnectOutcomeMessage {
  return {
    source: HELIX_CONNECT_MESSAGE_SOURCE,
    version: CONNECT_MESSAGE_VERSION,
    provider: "asana",
    outcome: "connected",
    reason: null,
    ...overrides,
  };
}

/** A manual clock — the helper's poll interval and five-minute deadline are
 * driven deterministically, with the shipped constants untouched. */
class ManualClock {
  #now = 0;
  #seq = 0;
  #timers = new Map<number, { at: number; interval: number | null; fn: () => void }>();

  setTimeout(fn: () => void, ms: number): number {
    return this.#schedule(fn, ms, null);
  }

  setInterval(fn: () => void, ms: number): number {
    return this.#schedule(fn, ms, ms);
  }

  #schedule(fn: () => void, ms: number, interval: number | null): number {
    const id = ++this.#seq;
    this.#timers.set(id, { at: this.#now + ms, interval, fn });
    return id;
  }

  clearTimeout(id: number): void {
    this.#timers.delete(id);
  }

  /** Run every timer due within `ms`, in time order (newly scheduled ones too). */
  advance(ms: number): void {
    const end = this.#now + ms;
    for (;;) {
      const due = [...this.#timers.entries()]
        .filter(([, t]) => t.at <= end)
        .sort((a, b) => a[1].at - b[1].at || a[0] - b[0]);
      if (due.length === 0) break;
      const [id, timer] = due[0]!;
      this.#now = Math.max(this.#now, timer.at);
      if (timer.interval === null) this.#timers.delete(id);
      else timer.at = this.#now + timer.interval;
      timer.fn();
    }
    this.#now = end;
  }

  /** Live timers — the leak assertion (an uncleared poll interval survives). */
  get pendingCount(): number {
    return this.#timers.size;
  }
}

interface RecordedFetch {
  url: string;
  method: string | undefined;
  credentials: string | undefined;
  cache: string | undefined;
  body: unknown;
  signal: AbortSignal | undefined;
}

interface FakePopup {
  closed: boolean;
}

/** A scripted answer for a status-route GET; the helper treats only 200 JSON decisively. */
type StatusReply =
  | { kind: "status"; httpStatus?: number; body?: unknown }
  | { kind: "malformed-json" }
  | { kind: "network-error" };

interface HeldStatus {
  release(reply: StatusReply): void;
}

/**
 * The browser-shaped sandbox: `window` with addEventListener/open/fetch/
 * location/crypto, a scriptable status route, timers wired to the manual
 * clock, and optionally a `document` for visibility tracking.
 * `dispatchMessage`/`dispatchFocus`/`dispatchBlur`/`dispatchVisibility` play
 * the browser delivering those events to the page.
 */
function createSandbox(
  opts: { blockPopup?: boolean; acknowledgeRejects?: boolean; withDocument?: boolean } = {},
) {
  const clock = new ManualClock();
  const listeners = new Map<string, ((event: unknown) => void)[]>();
  const addedTypes: string[] = [];
  const removedTypes: string[] = [];
  const opens: { url: string; features: string }[] = [];
  const fetches: RecordedFetch[] = [];
  const popups: FakePopup[] = [];

  const addEventListener = (type: string, fn: (event: unknown) => void): void => {
    addedTypes.push(type);
    const list = listeners.get(type) ?? [];
    list.push(fn);
    listeners.set(type, list);
  };
  const removeEventListener = (type: string, fn: (event: unknown) => void): void => {
    removedTypes.push(type);
    const list = listeners.get(type) ?? [];
    const at = list.indexOf(fn);
    if (at >= 0) list.splice(at, 1);
  };
  const dispatch = (type: string, event?: unknown): void => {
    for (const fn of [...(listeners.get(type) ?? [])]) fn(event);
  };

  let statusDefault: StatusReply = {
    kind: "status",
    httpStatus: 200,
    body: { status: "not_connected" },
  };
  let holdNextStatus = false;
  const heldStatuses: HeldStatus[] = [];
  let statusFetchCount = 0;
  let activeStatusFetches = 0;
  let maxConcurrentStatusFetches = 0;

  const responseFor = (reply: StatusReply): Promise<unknown> => {
    if (reply.kind === "network-error") return Promise.reject(new Error("network down"));
    if (reply.kind === "malformed-json") {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.reject(new SyntaxError("Unexpected token in JSON")),
      });
    }
    const httpStatus = reply.httpStatus ?? 200;
    return Promise.resolve({
      ok: httpStatus >= 200 && httpStatus < 300,
      status: httpStatus,
      json: () => Promise.resolve(reply.body ?? { status: "not_connected" }),
    });
  };

  const windowObj: {
    location: { origin: string };
    crypto: { getRandomValues(array: Uint8Array): Uint8Array };
    addEventListener: (type: string, fn: (event: unknown) => void) => void;
    removeEventListener: (type: string, fn: (event: unknown) => void) => void;
    open: (url: string, target: string, features: string) => FakePopup | null;
    fetch: (
      url: string,
      init?: {
        method?: string;
        credentials?: string;
        cache?: string;
        body?: string;
        signal?: AbortSignal;
      },
    ) => Promise<unknown>;
    helix?: { connect?: (ref: unknown) => Promise<unknown> };
  } = {
    location: { origin: APP_ORIGIN },
    crypto: webcrypto,
    addEventListener,
    removeEventListener,
    open: (url: string, _target: string, features: string): FakePopup | null => {
      opens.push({ url, features });
      if (opts.blockPopup) return null;
      const popup: FakePopup = { closed: false };
      popups.push(popup);
      return popup;
    },
    // A sentinel: if the helper (or anything it runs) patched fetch, the test
    // sees the identity change — patching is the fetch shim's job, never the
    // helper's.
    fetch: (
      url: string,
      init?: {
        method?: string;
        credentials?: string;
        cache?: string;
        body?: string;
        signal?: AbortSignal;
      },
    ) => {
      fetches.push({
        url,
        method: init?.method,
        credentials: init?.credentials,
        cache: init?.cache,
        body: init?.body === undefined ? undefined : (JSON.parse(init.body) as unknown),
        signal: init?.signal,
      });
      if (init?.method === "GET") {
        statusFetchCount += 1;
        activeStatusFetches += 1;
        maxConcurrentStatusFetches = Math.max(maxConcurrentStatusFetches, activeStatusFetches);
        const tracked = (promise: Promise<unknown>): Promise<unknown> =>
          promise.then(
            (response) => {
              activeStatusFetches -= 1;
              return response;
            },
            (err: unknown) => {
              activeStatusFetches -= 1;
              throw err;
            },
          );
        if (holdNextStatus) {
          holdNextStatus = false;
          return tracked(
            new Promise((resolve) => {
              heldStatuses.push({
                release: (reply) => resolve(responseFor(reply)),
              });
            }),
          );
        }
        return tracked(responseFor(statusDefault));
      }
      if (opts.acknowledgeRejects) return Promise.reject(new Error("network down"));
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ outcome: "cancelled" }),
      });
    },
  };

  const doc = {
    visibilityState: "visible" as string,
    addEventListener,
    removeEventListener,
  };

  const sandbox: Record<string, unknown> = {
    window: windowObj,
    AbortController,
    setTimeout: (fn: () => void, ms: number) => clock.setTimeout(fn, ms),
    clearTimeout: (id: number) => clock.clearTimeout(id),
    setInterval: (fn: () => void, ms: number) => clock.setInterval(fn, ms),
    clearInterval: (id: number) => clock.clearTimeout(id),
  };
  if (opts.withDocument !== false) sandbox.document = doc;
  vm.runInNewContext(buildConnectScript({ platformOrigins: PLATFORM_ORIGINS }), sandbox);

  return {
    clock,
    connect: windowObj.helix!.connect!,
    helixObject: windowObj.helix as object,
    opens,
    fetches,
    popups,
    get popup(): FakePopup {
      return popups[0]!;
    },
    doc,
    addedTypes,
    removedTypes,
    messageListenerCount: () => (listeners.get("message") ?? []).length,
    listenerCount: (type: string) => (listeners.get(type) ?? []).length,
    dispatchMessage: (event: { source: unknown; origin: string; data: unknown }): void => {
      dispatch("message", event);
    },
    dispatchBlur: (): void => {
      dispatch("blur");
    },
    dispatchFocus: (): void => {
      dispatch("focus");
    },
    dispatchVisibility: (): void => {
      dispatch("visibilitychange");
    },
    setStatusDefault: (reply: StatusReply): void => {
      statusDefault = reply;
    },
    setStatus: (status: string, httpStatus = 200): void => {
      statusDefault = { kind: "status", httpStatus, body: { status } };
    },
    holdNextStatus: (): void => {
      holdNextStatus = true;
    },
    heldStatusCount: (): number => heldStatuses.length,
    releaseHeldStatus: (reply: StatusReply): void => {
      const held = heldStatuses.shift();
      if (!held) throw new Error("no held status request");
      held.release(reply);
    },
    statusFetchCount: (): number => statusFetchCount,
    maxConcurrentStatusFetches: (): number => maxConcurrentStatusFetches,
    cancelFetches: (): RecordedFetch[] => fetches.filter((f) => f.url === CANCEL_URL),
    statusFetches: (): RecordedFetch[] => fetches.filter((f) => f.method === "GET"),
  };
}

/** Let every pending microtask (fetch response chains included) settle. */
async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** Resolve-or-not probe: flush the microtask queue and see whether `p` settled. */
async function resolvedValue(
  p: Promise<unknown>,
): Promise<{ settled: boolean; rejected?: boolean; value?: unknown }> {
  let settled = false;
  let rejected = false;
  let value: unknown;
  p.then(
    (v) => {
      settled = true;
      value = v;
    },
    () => {
      settled = true;
      rejected = true;
    },
  );
  await flush();
  return { settled, rejected, value };
}

type Sandbox = ReturnType<typeof createSandbox>;

/** Detect the popup closure on the helper's close poll and let the immediate status check settle. */
async function closeDetected(s: Sandbox, popup: FakePopup = s.popup): Promise<void> {
  popup.closed = true;
  s.clock.advance(CLOSE_POLL_MS);
  await flush();
}

describe("the connect helper script — surface", () => {
  it("defines window.helix.connect as a function, and double injection is a no-op", () => {
    const s = createSandbox();
    expect(typeof s.connect).toBe("function");
    // Re-evaluating the same document's script (a platform bug or a future
    // refactor) must not rewrap the function.
    const before = s.helixObject;
    vm.runInNewContext(buildConnectScript({ platformOrigins: PLATFORM_ORIGINS }), {
      window: { __helixConnect: true, helix: before, addEventListener: () => {} },
    });
    expect(s.helixObject).toBe(before);
  });

  it("never patches fetch or XHR — interception is the fetch shim's grant alone", () => {
    // The compatibility promise: an app can hold both
    // grants; the helper must not grow shim behavior of its own.
    const js = buildConnectScript({ platformOrigins: PLATFORM_ORIGINS });
    expect(js).not.toContain("XMLHttpRequest");
    expect(js).not.toContain("window.fetch =");
    expect(js).not.toContain("origFetch");
    expect(js).toContain("//# sourceURL=helix/connect-helper.js");
  });

  it("a user-gesture call opens exactly one popup at the start route with the attempt tag", async () => {
    const s = createSandbox();
    const p = s.connect("asana");
    expect(s.opens).toHaveLength(1);
    const url = new URL(s.opens[0]!.url);
    expect(url.origin).toBe(APP_ORIGIN);
    expect(url.pathname).toBe(ROUTE_CONSENT_START.replace(":ref", "asana"));
    expect(url.searchParams.has("attempt")).toBe(true);
    const tag = url.searchParams.get("attempt") ?? "";
    expect(ConsentAttemptTagSchema.safeParse(tag).success).toBe(true);
    // The popup shape the platform fixes (~520×680, resizable).
    expect(s.opens[0]!.features).toContain("popup=yes");
    expect(s.opens[0]!.features).toContain("resizable=yes");
    expect(s.clock.pendingCount).toBe(2); // poll interval + five-minute deadline
    void p;
  });

  it("builds its URLs from window.location.origin, never document.baseURI", () => {
    // A hostile <base href> in the app document must not be able to move the
    // popup or the cancellation call off the app origin.
    const js = buildConnectScript({ platformOrigins: PLATFORM_ORIGINS });
    expect(js).not.toContain("baseURI");
    expect(js).toContain("window.location.origin");
  });
});

describe("the connect helper script — blocked", () => {
  it("resolves blocked immediately when window.open refuses, with no navigation and no retry", async () => {
    const s = createSandbox({ blockPopup: true });
    const { settled, value } = await resolvedValue(s.connect("asana"));
    expect(settled).toBe(true);
    // No attempt was started — no tag on the result, nothing to cancel.
    expect(value).toEqual({ outcome: "blocked", provider: "asana" });
    expect(s.opens).toHaveLength(1); // exactly one attempt, never retried
    expect(s.fetches).toHaveLength(0); // no cancellation to acknowledge
    expect(s.messageListenerCount()).toBe(0);
    expect(s.clock.pendingCount).toBe(0);
  });
});

describe("the connect helper script — receiver verification", () => {
  it("discards a forged message from a sibling window, the vendor's page, or any other origin/source", async () => {
    const s = createSandbox();
    const p = s.connect("asana");
    const tag = new URL(s.opens[0]!.url).searchParams.get("attempt")!;

    const forgeries: {
      name: string;
      event: { source: unknown; origin: string; data: unknown };
    }[] = [
      {
        name: "a sibling window (the app's own second popup)",
        event: {
          source: { fake: "sibling" },
          origin: AUTH_ORIGIN,
          data: message({ attempt: tag }),
        },
      },
      {
        name: "the app's own page — origin is a platform origin, sender is not the popup",
        event: { source: { fake: "self" }, origin: APP_ORIGIN, data: message({ attempt: tag }) },
      },
      {
        name: "the vendor's authorize page",
        event: { source: s.popup, origin: VENDOR_ORIGIN, data: message({ attempt: tag }) },
      },
      {
        name: "any other origin",
        event: { source: s.popup, origin: "https://evil.example", data: message({ attempt: tag }) },
      },
      {
        name: "wrong producer source",
        event: {
          source: s.popup,
          origin: AUTH_ORIGIN,
          data: { ...message({ attempt: tag }), source: "evil" },
        },
      },
      {
        name: "wrong contract version",
        event: {
          source: s.popup,
          origin: AUTH_ORIGIN,
          data: { ...message({ attempt: tag }), version: 2 },
        },
      },
      {
        name: "a different provider",
        event: {
          source: s.popup,
          origin: AUTH_ORIGIN,
          data: message({ provider: "gitlab", attempt: tag }),
        },
      },
      {
        name: "another attempt's tag",
        event: { source: s.popup, origin: AUTH_ORIGIN, data: message({ attempt: "f".repeat(32) }) },
      },
      {
        name: "an outcome outside the bounded vocabulary",
        event: {
          source: s.popup,
          origin: AUTH_ORIGIN,
          data: { ...message({ attempt: tag }), outcome: "pwned" },
        },
      },
      {
        name: "a reason carried with a non-error outcome",
        event: {
          source: s.popup,
          origin: AUTH_ORIGIN,
          data: message({ outcome: "connected", reason: "conflict", attempt: tag }),
        },
      },
      {
        name: "an error reason outside the bounded set",
        event: {
          source: s.popup,
          origin: AUTH_ORIGIN,
          data: { ...message({ outcome: "error", attempt: tag }), reason: "nope" },
        },
      },
      {
        name: "the reason field missing entirely (a producer skew)",
        event: {
          source: s.popup,
          origin: AUTH_ORIGIN,
          data: {
            source: HELIX_CONNECT_MESSAGE_SOURCE,
            version: CONNECT_MESSAGE_VERSION,
            attempt: tag,
            provider: "asana",
            outcome: "connected",
          },
        },
      },
      { name: "a null payload", event: { source: s.popup, origin: AUTH_ORIGIN, data: null } },
      {
        name: "a string payload",
        event: { source: s.popup, origin: AUTH_ORIGIN, data: "connected" },
      },
      { name: "an array payload", event: { source: s.popup, origin: AUTH_ORIGIN, data: [] } },
    ];

    for (const { name, event } of forgeries) {
      s.dispatchMessage(event);
      const { settled } = await resolvedValue(p);
      expect(settled, `a forged message must be discarded: ${name}`).toBe(false);
    }

    // The discards did not wedge the flow: the REAL completion still lands.
    s.dispatchMessage({ source: s.popup, origin: AUTH_ORIGIN, data: message({ attempt: tag }) });
    const { settled, value } = await resolvedValue(p);
    expect(settled).toBe(true);
    expect(value).toEqual({ outcome: "connected", provider: "asana", attempt: tag });
  });

  it("binds a tag-less completion message to the popup it opened (sender + origin verify)", async () => {
    // The completion pages post from the auth host; when the message
    // carries no attempt tag, the sender check is what binds it to this call.
    const s = createSandbox();
    const p = s.connect("asana");
    s.dispatchMessage({ source: s.popup, origin: AUTH_ORIGIN, data: message() });
    const { settled, value } = await resolvedValue(p);
    expect(settled).toBe(true);
    expect(value).toEqual({
      outcome: "connected",
      provider: "asana",
      attempt: new URL(s.opens[0]!.url).searchParams.get("attempt"),
    });
  });
});

describe("the connect helper script — outcome relay", () => {
  it.each([
    ["connected", { outcome: "connected" }],
    ["already_connected", { outcome: "already_connected" }],
    ["denied", { outcome: "denied" }],
    ["signin_required", { outcome: "signin_required" }],
    [
      "error with a bounded reason (the losing saver's conflict)",
      { outcome: "error", reason: "conflict" },
    ],
  ] as const)("relays %s", async (_name, over) => {
    const s = createSandbox();
    const p = s.connect("asana");
    const tag = new URL(s.opens[0]!.url).searchParams.get("attempt")!;
    s.dispatchMessage({
      source: s.popup,
      origin: AUTH_ORIGIN,
      data: message({ ...over, attempt: tag }),
    });
    const { settled, value } = await resolvedValue(p);
    expect(settled).toBe(true);
    expect(value).toEqual({ ...over, provider: "asana", attempt: tag });
  });

  it("relays a schema-valid error message whose reason is null as a reason-less error", async () => {
    const s = createSandbox();
    const p = s.connect("asana");
    const tag = new URL(s.opens[0]!.url).searchParams.get("attempt")!;
    s.dispatchMessage({
      source: s.popup,
      origin: AUTH_ORIGIN,
      data: message({ outcome: "error", reason: null, attempt: tag }),
    });
    const { settled, value } = await resolvedValue(p);
    expect(settled).toBe(true);
    expect(value).toEqual({ outcome: "error", provider: "asana", attempt: tag });
  });
});

describe("the connect helper script — cancelled", () => {
  it("acknowledges cancellation after focus returns and the settle check still shows not_connected", async () => {
    const s = createSandbox();
    const p = s.connect("asana");
    const tag = new URL(s.opens[0]!.url).searchParams.get("attempt")!;

    s.dispatchBlur();
    await closeDetected(s);
    s.dispatchFocus();
    await flush();
    s.clock.advance(SETTLE_MS);
    await flush();

    const { settled, rejected, value } = await resolvedValue(p);
    expect(settled).toBe(true);
    expect(rejected).toBe(false);
    expect(value).toEqual({ outcome: "cancelled", provider: "asana", attempt: tag });
    // The acknowledgement rides the session (same-origin credentials) with the
    // helper's own correlation body — the route maps the tag to the attempt.
    const cancels = s.cancelFetches();
    expect(cancels).toHaveLength(1);
    expect(cancels[0]!.url).toBe(CANCEL_URL);
    expect(cancels[0]!.method).toBe("POST");
    expect(cancels[0]!.credentials).toBe("same-origin");
    expect(cancels[0]!.body).toEqual({ provider: "asana", attempt: tag });
    expect(s.messageListenerCount()).toBe(0);
    expect(s.clock.pendingCount).toBe(0);
  });

  it("resolves cancelled even when the acknowledgement fails — best-effort, fire once", async () => {
    const s = createSandbox({ acknowledgeRejects: true });
    const p = s.connect("asana");
    const tag = new URL(s.opens[0]!.url).searchParams.get("attempt")!;
    s.dispatchBlur();
    await closeDetected(s);
    s.dispatchFocus();
    await flush();
    s.clock.advance(SETTLE_MS);
    await flush();
    const { settled, value } = await resolvedValue(p);
    expect(settled).toBe(true);
    expect(value).toEqual({ outcome: "cancelled", provider: "asana", attempt: tag });
    expect(s.cancelFetches()).toHaveLength(1); // fired once, never retried, never replayed
  });

  it("a late message after cancellation resolves nothing further", async () => {
    const s = createSandbox();
    const p = s.connect("asana");
    const tag = new URL(s.opens[0]!.url).searchParams.get("attempt")!;
    s.dispatchBlur();
    await closeDetected(s);
    s.dispatchFocus();
    await flush();
    s.clock.advance(SETTLE_MS);
    await flush();
    await resolvedValue(p);
    const statusBefore = s.statusFetchCount();
    // A forged "connected" after cancellation changes nothing: the outcome was
    // delivered, the listeners are gone — the flip side.
    s.dispatchMessage({ source: s.popup, origin: AUTH_ORIGIN, data: message({ attempt: tag }) });
    await flush();
    expect(s.cancelFetches()).toHaveLength(1);
    expect(s.statusFetchCount()).toBe(statusBefore);
    expect(s.messageListenerCount()).toBe(0);
  });
});

describe("the connect helper script: COOP close recovery", () => {
  it("closing while unfocused does not cancel; status polling resolves connected and cancels only this call's attempt tag", async () => {
    const s = createSandbox();
    const p = s.connect("asana");
    const tag = new URL(s.opens[0]!.url).searchParams.get("attempt")!;

    s.dispatchBlur();
    await closeDetected(s);
    let state = await resolvedValue(p);
    expect(state.settled).toBe(false);
    expect(state.rejected).toBe(false);
    expect(s.cancelFetches()).toHaveLength(0);

    // The immediate close check rides the session-gated status route with no-store.
    const statuses = s.statusFetches();
    expect(statuses).toHaveLength(1);
    expect(statuses[0]!.url).toBe(statusUrlFor("asana"));
    expect(statuses[0]!.method).toBe("GET");
    expect(statuses[0]!.credentials).toBe("same-origin");
    expect(statuses[0]!.cache).toBe("no-store");

    // The next poll arrives at ~1.5 s cadence, not sooner.
    s.clock.advance(STATUS_POLL_MS - 1);
    await flush();
    expect(s.statusFetchCount()).toBe(1);
    expect(s.cancelFetches()).toHaveLength(0);

    s.setStatus("connected");
    s.clock.advance(1);
    await flush();
    state = await resolvedValue(p);
    expect(state.settled).toBe(true);
    expect(state.rejected).toBe(false);
    expect(state.value).toEqual({ outcome: "connected", provider: "asana", attempt: tag });
    expect(s.statusFetchCount()).toBe(2);
    const cancels = s.cancelFetches();
    expect(cancels).toHaveLength(1);
    expect(cancels[0]!.url).toBe(CANCEL_URL);
    expect(cancels[0]!.method).toBe("POST");
    expect(cancels[0]!.credentials).toBe("same-origin");
    expect(cancels[0]!.body).toEqual({ provider: "asana", attempt: tag });
    for (const type of ["message", "blur", "focus", "visibilitychange"]) {
      expect(s.listenerCount(type)).toBe(0);
    }
    expect(s.clock.pendingCount).toBe(0);
  });

  it("while the popup stays open, losing focus starts status polling and resolves connected when saved", async () => {
    const s = createSandbox();
    const p = s.connect("asana");
    const tag = new URL(s.opens[0]!.url).searchParams.get("attempt")!;

    s.dispatchBlur();
    await flush();
    expect(s.popup.closed).toBe(false);
    expect(s.statusFetchCount()).toBe(0);

    s.clock.advance(STATUS_POLL_MS - 1);
    await flush();
    expect(s.statusFetchCount()).toBe(0);

    s.setStatus("connected");
    s.clock.advance(1);
    await flush();
    const state = await resolvedValue(p);
    expect(state.settled).toBe(true);
    expect(state.rejected).toBe(false);
    expect(state.value).toEqual({ outcome: "connected", provider: "asana", attempt: tag });
    expect(s.statusFetchCount()).toBe(1);
    expect(s.cancelFetches()).toHaveLength(1);
    expect((s.cancelFetches()[0]!.body as { attempt: string }).attempt).toBe(tag);
    for (const type of ["message", "blur", "focus", "visibilitychange"]) {
      expect(s.listenerCount(type)).toBe(0);
    }
    expect(s.clock.pendingCount).toBe(0);
  });

  it("focus and visibility recheck status immediately before the popup closes without cancelling", async () => {
    const s = createSandbox();
    const p = s.connect("asana");
    const tag = new URL(s.opens[0]!.url).searchParams.get("attempt")!;

    s.dispatchBlur();
    await flush();
    expect(s.statusFetchCount()).toBe(0);

    s.dispatchFocus();
    await flush();
    expect(s.statusFetchCount()).toBe(1);
    expect((await resolvedValue(p)).settled).toBe(false);
    expect(s.cancelFetches()).toHaveLength(0);

    s.doc.visibilityState = "hidden";
    s.dispatchVisibility();
    await flush();
    expect(s.statusFetchCount()).toBe(1);

    s.doc.visibilityState = "visible";
    s.setStatus("connected");
    s.dispatchVisibility();
    await flush();
    const state = await resolvedValue(p);
    expect(state.settled).toBe(true);
    expect(state.rejected).toBe(false);
    expect(state.value).toEqual({ outcome: "connected", provider: "asana", attempt: tag });
    expect(s.statusFetchCount()).toBe(2);
    expect(s.cancelFetches()).toHaveLength(1);
    expect(s.popup.closed).toBe(false);
    expect(s.clock.pendingCount).toBe(0);
  });

  it("returning focus triggers an immediate status recheck and resolves connected when persisted", async () => {
    const s = createSandbox();
    const p = s.connect("asana");
    const tag = new URL(s.opens[0]!.url).searchParams.get("attempt")!;

    s.dispatchBlur();
    await closeDetected(s);
    expect((await resolvedValue(p)).settled).toBe(false);
    expect(s.statusFetchCount()).toBe(1);

    s.setStatus("connected");
    s.dispatchFocus();
    await flush();
    const state = await resolvedValue(p);
    expect(state.settled).toBe(true);
    expect(state.value).toEqual({ outcome: "connected", provider: "asana", attempt: tag });
    expect(s.statusFetchCount()).toBe(2);
    expect(s.cancelFetches()).toHaveLength(1);
  });

  it("becoming visible on visibilitychange triggers an immediate status recheck and resolves connected", async () => {
    const s = createSandbox();
    const p = s.connect("asana");
    const tag = new URL(s.opens[0]!.url).searchParams.get("attempt")!;

    s.dispatchBlur();
    await closeDetected(s);
    expect(s.statusFetchCount()).toBe(1);

    s.doc.visibilityState = "hidden";
    s.dispatchVisibility();
    await flush();
    expect(s.statusFetchCount()).toBe(1); // hidden is not a recheck

    s.doc.visibilityState = "visible";
    s.setStatus("connected");
    s.dispatchVisibility();
    await flush();
    const state = await resolvedValue(p);
    expect(state.settled).toBe(true);
    expect(state.value).toEqual({ outcome: "connected", provider: "asana", attempt: tag });
    expect(s.statusFetchCount()).toBe(2);
    expect(s.cancelFetches()).toHaveLength(1);
  });

  it("after blur, close, and focus waits the settle check and resolves connected if status flips during it", async () => {
    const s = createSandbox();
    const p = s.connect("asana");
    const tag = new URL(s.opens[0]!.url).searchParams.get("attempt")!;

    s.dispatchBlur();
    await closeDetected(s);
    s.dispatchFocus();
    await flush();
    expect(s.statusFetchCount()).toBe(2); // close check + focus recheck

    s.setStatus("connected");
    s.clock.advance(SETTLE_MS - 1);
    await flush();
    let state = await resolvedValue(p);
    expect(state.settled).toBe(false);
    expect(s.statusFetchCount()).toBe(2);
    expect(s.cancelFetches()).toHaveLength(0);

    s.clock.advance(1);
    await flush();
    state = await resolvedValue(p);
    expect(state.settled).toBe(true);
    expect(state.value).toEqual({ outcome: "connected", provider: "asana", attempt: tag });
    expect(s.cancelFetches()).toHaveLength(1);
    expect((s.cancelFetches()[0]!.body as { attempt: string }).attempt).toBe(tag);
  });

  it("after blur, close, and focus calls acknowledgeCancel once and resolves cancelled when the settle check still shows not_connected", async () => {
    const s = createSandbox();
    const p = s.connect("asana");
    const tag = new URL(s.opens[0]!.url).searchParams.get("attempt")!;

    s.dispatchBlur();
    await closeDetected(s);
    s.dispatchFocus();
    await flush();
    s.clock.advance(SETTLE_MS - 1);
    await flush();
    let state = await resolvedValue(p);
    expect(state.settled).toBe(false);
    expect(s.cancelFetches()).toHaveLength(0);

    s.clock.advance(1);
    await flush();
    state = await resolvedValue(p);
    expect(state.settled).toBe(true);
    expect(state.rejected).toBe(false);
    expect(state.value).toEqual({ outcome: "cancelled", provider: "asana", attempt: tag });
    expect(s.cancelFetches()).toHaveLength(1);
    expect((s.cancelFetches()[0]!.body as { attempt: string }).attempt).toBe(tag);

    const statusBefore = s.statusFetchCount();
    s.clock.advance(STATUS_POLL_MS * 2);
    await flush();
    expect(s.cancelFetches()).toHaveLength(1);
    expect(s.statusFetchCount()).toBe(statusBefore);
    expect(s.clock.pendingCount).toBe(0);
  });

  it("never cancels when focus was never lost, and recovers connected when status arrives", async () => {
    const s = createSandbox();
    const p = s.connect("asana");
    const tag = new URL(s.opens[0]!.url).searchParams.get("attempt")!;

    await closeDetected(s);
    // A focus event without any prior blur is not "regained focus".
    s.dispatchFocus();
    await flush();
    s.clock.advance(STATUS_POLL_MS);
    await flush();
    s.clock.advance(SETTLE_MS);
    await flush();
    let state = await resolvedValue(p);
    expect(state.settled).toBe(false);
    expect(s.cancelFetches()).toHaveLength(0);

    s.setStatus("connected");
    s.clock.advance(STATUS_POLL_MS);
    await flush();
    state = await resolvedValue(p);
    expect(state.settled).toBe(true);
    expect(state.value).toEqual({ outcome: "connected", provider: "asana", attempt: tag });
    expect(s.cancelFetches()).toHaveLength(1);
  });

  it("never cancels when focus status is uncertain and exits timeout at the five-minute deadline", async () => {
    const s = createSandbox();
    const p = s.connect("asana");
    const tag = new URL(s.opens[0]!.url).searchParams.get("attempt")!;

    await closeDetected(s);
    s.clock.advance(CONSENT_ATTEMPT_TTL_SECONDS * 1000 - CLOSE_POLL_MS);
    await flush();
    const state = await resolvedValue(p);
    expect(state.settled).toBe(true);
    expect(state.value).toEqual({ outcome: "timeout", provider: "asana", attempt: tag });
    expect(s.cancelFetches()).toHaveLength(0);
    expect(s.fetches.filter((f) => f.method === "POST")).toHaveLength(0);
    expect(s.clock.pendingCount).toBe(0);
  });

  const invalidStatusCases: [string, StatusReply][] = [
    ["a network rejection", { kind: "network-error" }],
    ["HTTP 401", { kind: "status", httpStatus: 401, body: { error: "unauthorized" } }],
    ["HTTP 404", { kind: "status", httpStatus: 404, body: { error: "not_found" } }],
    ["HTTP 503", { kind: "status", httpStatus: 503, body: { error: "unavailable" } }],
    ["malformed JSON", { kind: "malformed-json" }],
    [
      "status not_available",
      { kind: "status", httpStatus: 200, body: { status: "not_available" } },
    ],
  ];

  async function driveInvalidStatusSequence(
    s: Sandbox,
  ): Promise<{ p: Promise<unknown>; tag: string }> {
    const p = s.connect("asana");
    const tag = new URL(s.opens[0]!.url).searchParams.get("attempt")!;
    s.dispatchBlur();
    await closeDetected(s);
    s.dispatchFocus();
    await flush();
    s.clock.advance(SETTLE_MS);
    await flush();
    const state = await resolvedValue(p);
    expect(state.settled).toBe(false);
    expect(state.rejected).toBe(false);
    expect(s.cancelFetches()).toHaveLength(0);
    expect(s.maxConcurrentStatusFetches()).toBe(1);
    return { p, tag };
  }

  it.each(invalidStatusCases)(
    "stays unsettled on %s, then a later valid not_connected on a regained-focus check cancels once",
    async (_name, reply) => {
      const s = createSandbox();
      s.setStatusDefault(reply);
      const { p, tag } = await driveInvalidStatusSequence(s);

      s.setStatus("not_connected");
      s.clock.advance(STATUS_POLL_MS);
      await flush();
      const state = await resolvedValue(p);
      expect(state.settled).toBe(true);
      expect(state.rejected).toBe(false);
      expect(state.value).toEqual({ outcome: "cancelled", provider: "asana", attempt: tag });
      expect(s.cancelFetches()).toHaveLength(1);
      expect((s.cancelFetches()[0]!.body as { attempt: string }).attempt).toBe(tag);
      expect(s.maxConcurrentStatusFetches()).toBe(1);
    },
  );

  it.each(invalidStatusCases)(
    "stays unsettled on %s, then a later valid connected recovers to connected",
    async (_name, reply) => {
      const s = createSandbox();
      s.setStatusDefault(reply);
      const { p, tag } = await driveInvalidStatusSequence(s);

      s.setStatus("connected");
      s.clock.advance(STATUS_POLL_MS);
      await flush();
      const state = await resolvedValue(p);
      expect(state.settled).toBe(true);
      expect(state.rejected).toBe(false);
      expect(state.value).toEqual({ outcome: "connected", provider: "asana", attempt: tag });
      expect(s.cancelFetches()).toHaveLength(1);
      expect(s.maxConcurrentStatusFetches()).toBe(1);
    },
  );

  it.each(invalidStatusCases)(
    "exits timeout at the five-minute deadline with zero cancels on persistent %s",
    async (_name, reply) => {
      const s = createSandbox();
      s.setStatusDefault(reply);
      const { p, tag } = await driveInvalidStatusSequence(s);

      s.clock.advance(CONSENT_ATTEMPT_TTL_SECONDS * 1000 - CLOSE_POLL_MS - SETTLE_MS);
      await flush();
      const state = await resolvedValue(p);
      expect(state.settled).toBe(true);
      expect(state.value).toEqual({ outcome: "timeout", provider: "asana", attempt: tag });
      expect(s.cancelFetches()).toHaveLength(0);
      expect(s.fetches.filter((f) => f.method === "POST")).toHaveLength(0);
      expect(s.maxConcurrentStatusFetches()).toBe(1);
      expect(s.clock.pendingCount).toBe(0);
    },
  );

  it("serializes an immediate recheck behind an in-flight status fetch instead of overlapping", async () => {
    const s = createSandbox();
    s.holdNextStatus();
    const p = s.connect("asana");
    const tag = new URL(s.opens[0]!.url).searchParams.get("attempt")!;

    s.dispatchBlur();
    s.popup.closed = true;
    s.clock.advance(CLOSE_POLL_MS);
    expect(s.statusFetchCount()).toBe(1);
    expect(s.heldStatusCount()).toBe(1);

    s.clock.advance(STATUS_POLL_MS);
    await flush();
    expect(s.statusFetchCount()).toBe(1); // poll skipped while in flight

    s.dispatchFocus();
    await flush();
    expect(s.statusFetchCount()).toBe(1); // immediate recheck queued, not overlapping
    expect(s.maxConcurrentStatusFetches()).toBe(1);

    s.setStatus("not_connected");
    s.releaseHeldStatus({ kind: "status", httpStatus: 200, body: { status: "not_connected" } });
    await flush();
    expect(s.statusFetchCount()).toBe(2); // queued recheck ran after the in-flight one
    expect(s.maxConcurrentStatusFetches()).toBe(1);
    expect(s.cancelFetches()).toHaveLength(0);
    expect((await resolvedValue(p)).settled).toBe(false);

    s.clock.advance(SETTLE_MS);
    await flush();
    const state = await resolvedValue(p);
    expect(state.settled).toBe(true);
    expect(state.value).toEqual({ outcome: "cancelled", provider: "asana", attempt: tag });
    expect(s.maxConcurrentStatusFetches()).toBe(1);
  });

  it("does not cancel from a pre-settle status response that lands after the settle timer", async () => {
    const s = createSandbox();
    const p = s.connect("asana");
    const tag = new URL(s.opens[0]!.url).searchParams.get("attempt")!;

    s.dispatchBlur();
    await closeDetected(s);
    s.holdNextStatus();
    s.dispatchFocus();
    await flush();
    expect(s.heldStatusCount()).toBe(1);

    s.clock.advance(SETTLE_MS);
    await flush();
    expect(s.statusFetchCount()).toBe(2);
    expect(s.maxConcurrentStatusFetches()).toBe(1);

    // The focus recheck started before the settle check and now answers after
    // it: the stale answer must not cancel; the queued settle check runs and
    // resolves the fresh connected state.
    s.setStatus("connected");
    s.releaseHeldStatus({ kind: "status", httpStatus: 200, body: { status: "not_connected" } });
    await flush();
    const state = await resolvedValue(p);
    expect(state.settled).toBe(true);
    expect(state.value).toEqual({ outcome: "connected", provider: "asana", attempt: tag });
    expect(s.cancelFetches()).toHaveLength(1);
    expect(s.maxConcurrentStatusFetches()).toBe(1);
  });

  it("does not cancel from a status response started in an earlier focus-settle cycle", async () => {
    const s = createSandbox();
    const p = s.connect("asana");
    const tag = new URL(s.opens[0]!.url).searchParams.get("attempt")!;

    s.dispatchBlur();
    await closeDetected(s);
    s.dispatchFocus();
    await flush();
    s.holdNextStatus();
    s.clock.advance(SETTLE_MS); // first settle check in flight
    await flush();
    expect(s.heldStatusCount()).toBe(1);

    // A second blur/focus cycle opens a fresh settle window while the older
    // check is still unresolved; the stale not_connected must not cancel.
    s.dispatchBlur();
    s.dispatchFocus();
    await flush();
    s.clock.advance(SETTLE_MS);
    await flush();
    expect(s.statusFetchCount()).toBe(3);

    s.setStatus("connected");
    s.releaseHeldStatus({ kind: "status", httpStatus: 200, body: { status: "not_connected" } });
    await flush();
    const state = await resolvedValue(p);
    expect(state.settled).toBe(true);
    expect(state.value).toEqual({ outcome: "connected", provider: "asana", attempt: tag });
    expect(s.cancelFetches()).toHaveLength(1); // connected acknowledgement only
    expect(s.maxConcurrentStatusFetches()).toBe(1);
  });

  it.each([
    { exit: "a verified completion", outcome: "connected" },
    { exit: "the attempt deadline", outcome: "timeout" },
  ] as const)("aborts an in-flight status request on $exit", async ({ exit, outcome }) => {
    const s = createSandbox();
    s.holdNextStatus();
    const p = s.connect("asana");
    const tag = new URL(s.opens[0]!.url).searchParams.get("attempt")!;
    await closeDetected(s);
    const status = s.statusFetches()[0]!;

    if (outcome === "connected") {
      s.dispatchMessage({ source: s.popup, origin: AUTH_ORIGIN, data: message({ attempt: tag }) });
    } else {
      s.clock.advance(CONSENT_ATTEMPT_TTL_SECONDS * 1000 - CLOSE_POLL_MS);
    }

    const state = await resolvedValue(p);
    expect(state.settled).toBe(true);
    expect(state.value).toEqual({ outcome, provider: "asana", attempt: tag });
    expect(status.signal?.aborted, exit).toBe(true);

    s.releaseHeldStatus({ kind: "status", body: { status: "not_connected" } });
    await flush();
    expect(s.cancelFetches()).toHaveLength(0);
  });

  it("ignores a late status response after a verified completion message settled the call", async () => {
    const s = createSandbox();
    s.holdNextStatus();
    const p = s.connect("asana");
    const tag = new URL(s.opens[0]!.url).searchParams.get("attempt")!;

    s.dispatchBlur();
    s.popup.closed = true;
    s.clock.advance(CLOSE_POLL_MS);
    expect(s.heldStatusCount()).toBe(1);

    // The non-COOP path still settles immediately on a verified message.
    s.dispatchMessage({ source: s.popup, origin: AUTH_ORIGIN, data: message({ attempt: tag }) });
    let state = await resolvedValue(p);
    expect(state.settled).toBe(true);
    expect(state.value).toEqual({ outcome: "connected", provider: "asana", attempt: tag });

    s.releaseHeldStatus({ kind: "status", httpStatus: 200, body: { status: "connected" } });
    await flush();
    state = await resolvedValue(p);
    expect(state.value).toEqual({ outcome: "connected", provider: "asana", attempt: tag });
    expect(s.statusFetchCount()).toBe(1);
    expect(s.cancelFetches()).toHaveLength(0);
    expect(s.clock.pendingCount).toBe(0);
    for (const type of ["message", "blur", "focus", "visibilitychange"]) {
      expect(s.listenerCount(type)).toBe(0);
    }
  });

  it("runs without a document global and still cancels after the focus settle check", async () => {
    const s = createSandbox({ withDocument: false });
    const p = s.connect("asana");
    const tag = new URL(s.opens[0]!.url).searchParams.get("attempt")!;

    s.dispatchBlur();
    await closeDetected(s);
    s.dispatchFocus();
    await flush();
    s.clock.advance(SETTLE_MS);
    await flush();
    const state = await resolvedValue(p);
    expect(state.settled).toBe(true);
    expect(state.value).toEqual({ outcome: "cancelled", provider: "asana", attempt: tag });
    expect(s.listenerCount("visibilitychange")).toBe(0);
    expect(s.listenerCount("message")).toBe(0);
    expect(s.listenerCount("blur")).toBe(0);
    expect(s.listenerCount("focus")).toBe(0);
    expect(s.clock.pendingCount).toBe(0);
  });
});

describe("the connect helper script — timeout", () => {
  it("resolves timeout at the five-minute bound with the popup open, and never acknowledges a cancel", async () => {
    const s = createSandbox();
    const p = s.connect("asana");
    const tag = new URL(s.opens[0]!.url).searchParams.get("attempt")!;

    s.clock.advance(CONSENT_ATTEMPT_TTL_SECONDS * 1000 - 1);
    let state = await resolvedValue(p);
    expect(state.settled).toBe(false); // one millisecond early is still waiting

    s.clock.advance(1);
    state = await resolvedValue(p);
    expect(state.settled).toBe(true);
    expect(state.value).toEqual({ outcome: "timeout", provider: "asana", attempt: tag });
    // The attempt expires server-side regardless — no cancel POST.
    expect(s.fetches).toHaveLength(0);
    expect(s.messageListenerCount()).toBe(0);
    for (const type of ["blur", "focus", "visibilitychange"]) {
      expect(s.listenerCount(type)).toBe(0);
    }
    expect(s.clock.pendingCount).toBe(0);

    // A completion after the timeout is nobody's outcome: no second resolve,
    // no new listeners, no new popups.
    s.dispatchMessage({ source: s.popup, origin: AUTH_ORIGIN, data: message({ attempt: tag }) });
    expect(s.opens).toHaveLength(1);
  });
});

describe("the connect helper script: listener lifetime (every exit path)", () => {
  it("releases message, blur, focus, and visibilitychange listeners and every timer across every exit", async () => {
    const exits = ["postMessage", "coop-connected", "cancelled", "timeout", "blocked"] as const;
    for (const exit of exits) {
      const s = createSandbox({ blockPopup: exit === "blocked" });
      const p = s.connect("asana");

      if (exit === "blocked") {
        const state = await resolvedValue(p);
        expect(state.settled).toBe(true);
        expect(state.value).toEqual({ outcome: "blocked", provider: "asana" });
      } else {
        expect(s.messageListenerCount()).toBe(1);
        expect(s.listenerCount("blur")).toBe(1);
        expect(s.listenerCount("focus")).toBe(1);
        expect(s.listenerCount("visibilitychange")).toBe(1);
        const tag = new URL(s.opens[0]!.url).searchParams.get("attempt")!;

        if (exit === "postMessage") {
          s.dispatchMessage({
            source: s.popup,
            origin: AUTH_ORIGIN,
            data: message({ attempt: tag }),
          });
        } else if (exit === "coop-connected") {
          s.setStatus("connected");
          await closeDetected(s);
        } else if (exit === "cancelled") {
          s.dispatchBlur();
          await closeDetected(s);
          s.dispatchFocus();
          await flush();
          s.clock.advance(SETTLE_MS);
          await flush();
        } else {
          s.clock.advance(CONSENT_ATTEMPT_TTL_SECONDS * 1000);
          await flush();
        }

        const state = await resolvedValue(p);
        expect(state.settled).toBe(true);
        expect(state.rejected).toBe(false);
        expect((state.value as { outcome: string }).outcome).toBe(
          exit === "cancelled" ? "cancelled" : exit === "timeout" ? "timeout" : "connected",
        );
      }

      for (const type of ["message", "blur", "focus", "visibilitychange"]) {
        expect(s.listenerCount(type), `${exit} released ${type}`).toBe(0);
        const added = s.addedTypes.filter((t) => t === type).length;
        const removed = s.removedTypes.filter((t) => t === type).length;
        const expected = exit === "blocked" ? 0 : 1;
        expect(added, `${exit} acquired ${type}`).toBe(expected);
        expect(removed, `${exit} removed ${type}`).toBe(expected);
      }
      expect(s.clock.pendingCount, `${exit} released timers`).toBe(0);
    }
  });
});

describe("the connect helper script — no replay, no automatic behavior", () => {
  it("after connected, the helper makes no calls and opens no popups of its own", async () => {
    const s = createSandbox();
    const p = s.connect("asana");
    const tag = new URL(s.opens[0]!.url).searchParams.get("attempt")!;
    s.dispatchMessage({ source: s.popup, origin: AUTH_ORIGIN, data: message({ attempt: tag }) });
    await resolvedValue(p);
    // No retry of the start, no cancellation, no watch on any response: the
    // app decides what happens next.
    expect(s.opens).toHaveLength(1);
    expect(s.fetches).toHaveLength(0);
    expect(s.messageListenerCount()).toBe(0);
    expect(s.clock.pendingCount).toBe(0);
  });

  it("a malformed provider ref resolves a bounded error without opening anything", async () => {
    const s = createSandbox();
    for (const bad of [
      "NOT A REF",
      "../etc/passwd",
      "asana?x=1",
      "",
      "a".repeat(65),
      42,
      undefined,
    ]) {
      const { settled, value } = await resolvedValue(s.connect(bad));
      expect(settled, String(bad)).toBe(true);
      expect(value).toEqual({
        outcome: "error",
        provider: String(bad),
        reason: "provider_unavailable",
      });
    }
    expect(s.opens).toHaveLength(0);
    expect(s.fetches).toHaveLength(0);
    expect(s.messageListenerCount()).toBe(0);
  });
});

describe("the connect helper script — concurrent calls", () => {
  it("each call gets its own attempt tag, its own popup, its own status checks, and its own outcome", async () => {
    const s = createSandbox();
    const p1 = s.connect("asana");
    const p2 = s.connect("asana");
    expect(s.opens).toHaveLength(2);
    expect(s.popups).toHaveLength(2);
    const tag1 = new URL(s.opens[0]!.url).searchParams.get("attempt")!;
    const tag2 = new URL(s.opens[1]!.url).searchParams.get("attempt")!;
    expect(tag1).not.toBe(tag2);

    // Call 2's popup completes; call 1 keeps waiting on its own popup.
    s.dispatchMessage({
      source: s.popups[1]!,
      origin: AUTH_ORIGIN,
      data: message({ attempt: tag2 }),
    });
    const second = await resolvedValue(p2);
    expect(second.settled).toBe(true);
    expect((second.value as { attempt: string }).attempt).toBe(tag2);
    const firstEarly = await resolvedValue(p1);
    expect(firstEarly.settled).toBe(false);

    // Call 1's popup closes and focus settles; only call 1 polls and acknowledges,
    // and its acknowledgement carries ITS tag only.
    s.dispatchBlur();
    await closeDetected(s, s.popups[0]!);
    expect(s.statusFetchCount()).toBe(1);
    s.dispatchFocus();
    await flush();
    s.clock.advance(SETTLE_MS);
    await flush();
    const first = await resolvedValue(p1);
    expect(first.settled).toBe(true);
    expect(first.value).toEqual({ outcome: "cancelled", provider: "asana", attempt: tag1 });
    expect(s.statusFetchCount()).toBe(3);
    const cancels = s.cancelFetches();
    expect(cancels).toHaveLength(1);
    expect((cancels[0]!.body as { attempt: string }).attempt).toBe(tag1);
  });

  it("closing one COOP-severed popup does not cancel another pending connect call", async () => {
    const s = createSandbox();
    const first = s.connect("asana");
    const second = s.connect("asana");
    const firstTag = new URL(s.opens[0]!.url).searchParams.get("attempt")!;
    const secondTag = new URL(s.opens[1]!.url).searchParams.get("attempt")!;

    s.dispatchBlur();
    // COOP makes both WindowProxies report closed while both popups are still
    // physically open. Closing one and returning to the opener must not cancel
    // the other call, whose own attempt is still pending.
    await closeDetected(s, s.popups[0]!);
    await closeDetected(s, s.popups[1]!);
    s.dispatchFocus();
    await flush();
    s.clock.advance(SETTLE_MS);
    await flush();

    expect((await resolvedValue(first)).value).toEqual({
      outcome: "cancelled",
      provider: "asana",
      attempt: firstTag,
    });
    expect((await resolvedValue(second)).settled).toBe(false);
    expect(s.cancelFetches().map((fetch) => fetch.body)).toEqual([
      { provider: "asana", attempt: firstTag },
    ]);

    s.setStatus("connected");
    s.clock.advance(STATUS_POLL_MS);
    await flush();
    expect((await resolvedValue(second)).value).toEqual({
      outcome: "connected",
      provider: "asana",
      attempt: secondTag,
    });
    for (const type of ["message", "blur", "focus", "visibilitychange"]) {
      expect(s.listenerCount(type)).toBe(0);
    }
    expect(s.clock.pendingCount).toBe(0);
  });

  it("a later focus generation lets the remaining sibling settle its own cancellation", async () => {
    const s = createSandbox();
    const first = s.connect("asana");
    const second = s.connect("asana");
    const firstTag = new URL(s.opens[0]!.url).searchParams.get("attempt")!;
    const secondTag = new URL(s.opens[1]!.url).searchParams.get("attempt")!;

    s.dispatchBlur();
    await closeDetected(s, s.popups[0]!);
    await closeDetected(s, s.popups[1]!);
    s.dispatchFocus();
    await flush();
    s.clock.advance(SETTLE_MS);
    await flush();

    expect((await resolvedValue(first)).value).toMatchObject({
      outcome: "cancelled",
      attempt: firstTag,
    });
    expect((await resolvedValue(second)).settled).toBe(false);
    expect(s.cancelFetches()).toHaveLength(1);

    // Switching away from and back to the opener is a new focus generation.
    // The first call has released its listeners, so the remaining call can now
    // claim cancellation instead of waiting for its deadline.
    s.dispatchBlur();
    s.dispatchFocus();
    await flush();
    s.clock.advance(SETTLE_MS);
    await flush();

    expect((await resolvedValue(second)).value).toEqual({
      outcome: "cancelled",
      provider: "asana",
      attempt: secondTag,
    });
    expect(s.cancelFetches().map((fetch) => fetch.body)).toEqual([
      { provider: "asana", attempt: firstTag },
      { provider: "asana", attempt: secondTag },
    ]);
    for (const type of ["message", "blur", "focus", "visibilitychange"]) {
      expect(s.listenerCount(type)).toBe(0);
    }
    expect(s.clock.pendingCount).toBe(0);
  });

  it("settles one eligible popup promptly and the claimed-generation sibling at the timeout after a shared focus return", async () => {
    const s = createSandbox();
    const first = s.connect("asana");
    const second = s.connect("asana");
    const firstTag = new URL(s.opens[0]!.url).searchParams.get("attempt")!;
    const secondTag = new URL(s.opens[1]!.url).searchParams.get("attempt")!;

    s.dispatchBlur();
    // Both flags represent real user closes, but one focus return can claim at
    // most one cancellation: the still-open COOP case above is indistinguishable
    // from this one at the opener, so the second call must not cancel promptly.
    await closeDetected(s, s.popups[0]!);
    await closeDetected(s, s.popups[1]!);
    s.dispatchFocus();
    await flush();
    s.clock.advance(SETTLE_MS);
    await flush();

    const firstState = await resolvedValue(first);
    expect(firstState.settled).toBe(true);
    expect(firstState.value).toEqual({
      outcome: "cancelled",
      provider: "asana",
      attempt: firstTag,
    });
    const secondEarly = await resolvedValue(second);
    expect(secondEarly.settled).toBe(false);
    expect(s.cancelFetches().map((fetch) => fetch.body)).toEqual([
      { provider: "asana", attempt: firstTag },
    ]);
    // Only the first call has released its listeners and timers.
    for (const type of ["message", "blur", "focus", "visibilitychange"]) {
      expect(s.listenerCount(type)).toBe(1);
    }
    expect(s.clock.pendingCount).toBe(2);

    // The sibling remains eligible but its focus generation was already claimed,
    // so it settles as cancelled with its own acknowledgement at the attempt
    // timeout instead of risking a premature destructive cancel of a COOP peer.
    s.clock.advance(CONSENT_ATTEMPT_TTL_SECONDS * 1000 - (2 * CLOSE_POLL_MS + SETTLE_MS));
    await flush();

    const secondState = await resolvedValue(second);
    expect(secondState.settled).toBe(true);
    expect(secondState.rejected).toBe(false);
    expect(secondState.value).toEqual({
      outcome: "cancelled",
      provider: "asana",
      attempt: secondTag,
    });
    expect(s.cancelFetches().map((fetch) => fetch.body)).toEqual([
      { provider: "asana", attempt: firstTag },
      { provider: "asana", attempt: secondTag },
    ]);
    for (const type of ["message", "blur", "focus", "visibilitychange"]) {
      expect(s.listenerCount(type)).toBe(0);
    }
    expect(s.clock.pendingCount).toBe(0);
  });
});

/**
 * The injection gating — at the HTTP surface,
 * against the real serving path. A provider binding is NOT the grant; the
 * manifest's `shim.connect` is.
 */
const HTML = "<!doctype html><html><head></head><body>hi</body></html>";

async function serveIndex(entry: ReturnType<typeof registryEntry>): Promise<{
  status: number;
  body: string;
  etag: string | undefined;
}> {
  const blob = new FakeBlobReader();
  blob.set(`${entry.blobPrefix}index.html`, {
    body: HTML,
    contentType: "text/html; charset=utf-8",
    etag: '"h1"',
  });
  const app = buildApp({
    config: testEdgeConfig({ allowUnauthenticated: true }),
    registry: new FakeRegistry([entry]),
    blob,
  });
  try {
    const res = await app.inject({
      url: "/",
      headers: { host: `${entry.slug}.local.helix.azxlabs.io` },
    });
    return { status: res.statusCode, body: res.body, etag: res.headers.etag as string | undefined };
  } finally {
    await app.close();
  }
}

describe("helper injection is gated by the manifest's shim.connect grant (adversarial)", () => {
  it("an app granting shim.connect serves the helper, with the platform origins baked in", async () => {
    const res = await serveIndex(
      registryEntry({
        appId: "a1",
        slug: "helper",
        blobPrefix: "apps/h/1/",
        shim: { fetch: false, connect: true },
      }),
    );
    const ownOrigin = "https://helper.local.helix.azxlabs.io:8080";
    expect(res.status).toBe(200);
    expect(res.body).toContain("window.helix.connect");
    expect(res.body).toContain("//# sourceURL=helix/connect-helper.js");
    // Receiver verification's origin set: the app's own host + the auth host.
    expect(res.body).toContain(ownOrigin);
    expect(res.body).toContain(AUTH_ORIGIN);
    // No foreign origin is ever baked.
    expect(res.body).not.toContain(VENDOR_ORIGIN);
    // The cancel route the helper acknowledges to and the status route it polls.
    expect(res.body).toContain(ROUTE_CONSENT_CANCEL);
    expect(res.body).toContain(ROUTE_CONSENT_STATUS);
    // Injected bytes ≠ blob etag.
    expect(res.etag).toBeUndefined();
  });

  it("a provider-bound app WITHOUT shim.connect receives no helper script", async () => {
    const res = await serveIndex(
      registryEntry({
        appId: "a2",
        slug: "bound",
        blobPrefix: "apps/b/1/",
        fetch: {
          connections: new Map<string, ProxiedOriginCredential>([
            ["https://api.asana.com", { kind: "provider", provider: "asana", required: true }],
          ]),
          requestsPerDay: null,
          shim: false,
        },
      }),
    );
    expect(res.status).toBe(200);
    expect(res.body).toBe(HTML); // nothing injected at all
    expect(res.body).not.toContain("window.helix.connect");
    expect(res.etag).toBe('"h1"');
  });

  it("a non-provider-bound app with only shim: {fetch: true} gets the fetch shim and no helper", async () => {
    const res = await serveIndex(
      registryEntry({
        appId: "a3",
        slug: "fetchonly",
        blobPrefix: "apps/f/1/",
        shim: { fetch: true, connect: false },
        fetch: {
          connections: new Map<string, ProxiedOriginCredential>([
            ["https://api.github.com", { kind: "keyless" }],
          ]),
          requestsPerDay: null,
          shim: true,
        },
      }),
    );
    expect(res.status).toBe(200);
    // The fetch shim is exactly as before the helper: both patches, this app's
    // origins, same transparency semantics.
    expect(res.body).toContain("window.fetch =");
    expect(res.body).toContain("XMLHttpRequest.prototype.open");
    expect(res.body).toContain("https://api.github.com");
    expect(res.body).toContain("//# sourceURL=helix/fetch-shim.js");
    // The helper is not there — connect was not granted.
    expect(res.body).not.toContain("window.helix.connect");
    expect(res.body).not.toContain("connect-helper.js");
  });

  it("an app with both grants gets both scripts, the fetch shim first", async () => {
    const res = await serveIndex(
      registryEntry({
        appId: "a4",
        slug: "both",
        blobPrefix: "apps/bo/1/",
        shim: { fetch: true, connect: true },
        fetch: {
          connections: new Map<string, ProxiedOriginCredential>([
            ["https://api.github.com", { kind: "keyless" }],
          ]),
          requestsPerDay: null,
          shim: true,
        },
      }),
    );
    expect(res.status).toBe(200);
    const shimAt = res.body.indexOf("helix/fetch-shim.js");
    const helperAt = res.body.indexOf("helix/connect-helper.js");
    expect(shimAt).toBeGreaterThanOrEqual(0);
    expect(helperAt).toBeGreaterThan(shimAt); // fetch patched before anything else
    expect(res.body).toContain("window.helix.connect");
  });

  it("an app without the grant serves its bytes untouched (etag preserved)", async () => {
    const res = await serveIndex(
      registryEntry({ appId: "a5", slug: "plain", blobPrefix: "apps/p/1/" }),
    );
    expect(res.body).toBe(HTML);
    expect(res.etag).toBe('"h1"');
  });
});

it("the helper's own exits are members of the shared outcome vocabulary", () => {
  // The helper resolves exactly the message contract's outcome set; its
  // helper-only exits (blocked, cancelled, timeout) are members of it, and so
  // are the bounded reasons it can report itself.
  for (const outcome of ["blocked", "cancelled", "timeout"] as const) {
    expect(CONSENT_MESSAGE_OUTCOMES).toContain(outcome);
  }
  for (const reason of ["provider_unavailable", "service_unavailable", "conflict"] as const) {
    expect(CONSENT_MESSAGE_REASONS).toContain(reason);
  }
});
