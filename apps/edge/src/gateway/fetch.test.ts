import { randomBytes } from "node:crypto";
import {
  type ClientRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  createServer,
  request as httpRequest,
} from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough, Readable } from "node:stream";
import { request as undiciRequest } from "undici";
import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { type JWTPayload, jwtVerify } from "jose";
import { INSTRUCTION_AUDIENCE, INSTRUCTION_JWT_TYP, OUTCOME_HEADER } from "@azx-pbc/shared";
import { buildApp as buildEgressApp } from "@azx-pbc/egress/app";
import { buildApp } from "../app.js";
import type { ProxiedOriginCredential } from "../registry/projection.js";
import { testAuthConfig, testEdgeConfig } from "../test/config.js";
import { until, withServer } from "../test/socket.js";
import {
  FakeBlobReader,
  FakeOidcClient,
  FakeRegistry,
  FakeSessionStore,
  FakeUsageStore,
  registryEntry,
} from "../test/fakes.js";
import { RESPONSE_CACHE_HEADERS } from "./fetch.js";
import { deriveInstructionKey } from "./instruction.js";
import { MODEL_MAX, PATH_MAX } from "./usage.js";
import {
  EgressProviderError,
  HttpEgressProvider,
  type EgressProvider,
  type EgressRequest,
  type EgressResponse,
} from "./egressProvider.js";
import { assertConformance, recordConformance } from "../test/conformance.js";

afterEach(assertConformance);

/**
 * The `/_api/fetch` policy plane (fetch-proxy design §7): gate + CSRF, the
 * manifest proxy-origin allowlist, the per-app request budget, attested-
 * instruction minting, and metering. A fake egress captures what the edge
 * forwards; the egress service itself is tested in apps/egress.
 */

const APP_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PREFIX = "apps/a/1/";
const HOST = { host: "demo.local.helix.azxlabs.io" };
const ORIGIN = "https://demo.local.helix.azxlabs.io:8080";
const secret = randomBytes(32);
const key = deriveInstructionKey(secret);

/** undici rejects an in-flight request with this the moment its signal fires. */
function abortError(): Error {
  const err = new Error("This operation was aborted");
  err.name = "AbortError";
  return err;
}

class FakeEgress implements EgressProvider {
  calls: EgressRequest[] = [];
  outcome = "ok";
  /** The status the proxied response carries (the upstream's, verbatim). */
  status = 200;
  /** When set, the response body egress "returns" — used to exercise the cap. */
  responseBody: Readable | null = null;
  /** When set, the request body is fully drained so tests can measure its size. */
  drainRequest = false;
  drainedBytes = 0;
  /**
   * Hold the call open this long before answering, standing in for an upstream
   * that takes real time. At the default 0 the response is already resolved
   * before the edge could possibly abort, so a self-abort would be invisible —
   * any test asserting on abort behaviour has to set this.
   */
  delayMs = 0;
  /** Set when the edge's signal fired while this call was still in flight. */
  abortedDuringCall = false;
  /**
   * Set when the edge's signal fires at any point, including after this fake
   * already returned the response. A client disconnecting mid-stream aborts
   * the signal while `proxy()` has long since resolved, so `abortedDuringCall`
   * cannot observe it.
   */
  signalAborted = false;
  /** Extra response headers egress "returns", on top of the content type. */
  responseHeaders: Record<string, string | string[]> = {};
  /** When set, the forward rejects with it after recording the call. */
  failure: Error | null = null;

  async proxy(req: EgressRequest): Promise<EgressResponse> {
    this.calls.push(req);
    // Watch from the moment the call starts, not just during the delay window:
    // a client that hangs up mid-upload aborts while we are still draining, and
    // that has to be observable too.
    let settled = false;
    const onAbort = (): void => {
      this.signalAborted = true;
      // Only while in flight: once we have answered, the edge tearing the
      // request down is ordinary completion, not a cancelled call.
      if (!settled) this.abortedDuringCall = true;
    };
    if (req.signal.aborted) onAbort();
    else req.signal.addEventListener("abort", onAbort, { once: true });
    if (this.drainRequest && req.body && typeof req.body !== "string") {
      for await (const chunk of req.body as Readable) this.drainedBytes += (chunk as Buffer).length;
    }
    if (this.delayMs > 0) await this.#holdOpen(req.signal);
    settled = true;
    if (this.failure) throw this.failure;
    return {
      status: this.status,
      headers: { "content-type": "application/json", ...this.responseHeaders },
      body: this.responseBody ?? Readable.from([Buffer.from(JSON.stringify({ ok: true }))]),
      outcome: this.outcome,
    };
  }

  /**
   * Mirror undici's contract, which is the whole point of the fake here: a call
   * in flight rejects with an AbortError as soon as its signal fires. A fake
   * that ignored the signal would answer 200 even while the edge was aborting
   * it, and the bug this guards against would pass.
   */
  #holdOpen(signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(abortError());
        return;
      }
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(abortError());
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, this.delayMs);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  async close(): Promise<void> {}
}

interface FetchEdge {
  app: FastifyInstance;
  egress: FakeEgress;
  usage: FakeUsageStore;
}

interface BuildFetchEdgeOptions {
  connections?: Map<string, ProxiedOriginCredential>;
  requestsPerDay?: number | null;
  maxBodyBytes?: number;
  usage?: FakeUsageStore;
  /** Overrides the derived instruction key (a broken key makes the mint throw). */
  instructionKey?: Buffer;
}

function buildFetchEdgeWithEgress(
  opts: BuildFetchEdgeOptions,
  egress: EgressProvider | null,
): { app: FastifyInstance; usage: FakeUsageStore } {
  const usage = opts.usage ?? new FakeUsageStore();
  const connections =
    opts.connections ??
    new Map<string, ProxiedOriginCredential>([
      ["https://api.github.com", { kind: "keyless" }],
      ["https://api.stripe.com", { kind: "secret", connection: "stripe" }],
    ]);
  const app = buildApp({
    config: testEdgeConfig({
      auth: testAuthConfig(),
      allowUnauthenticated: false,
      fetch: {
        egressUrl: null,
        instructionSecret: null,
        timeoutMs: 30_000,
        maxBodyBytes: opts.maxBodyBytes ?? 10 * 1024 * 1024,
      },
    }),
    registry: new FakeRegistry([
      registryEntry({
        appId: APP_ID,
        slug: "demo",
        blobPrefix: PREFIX,
        visibilityMode: "public", // anonymous caller — no session needed
        fetch: { connections, requestsPerDay: opts.requestsPerDay ?? null, shim: false },
      }),
    ]),
    blob: new FakeBlobReader(),
    sessions: new FakeSessionStore(),
    oidc: new FakeOidcClient(),
    usage,
    egress,
    instructionKey: egress === null ? null : (opts.instructionKey ?? key),
  });
  recordConformance(app);
  return { app, usage };
}

function buildFetchEdge(opts: BuildFetchEdgeOptions & { withEgress?: boolean } = {}): FetchEdge {
  const egress = new FakeEgress();
  const { withEgress = true, ...rest } = opts;
  const { app, usage } = buildFetchEdgeWithEgress(rest, withEgress ? egress : null);
  return { app, egress, usage };
}

async function decode(token: string): Promise<JWTPayload> {
  const { payload } = await jwtVerify(token, key, { typ: INSTRUCTION_JWT_TYP });
  return payload;
}

/** Open a real-socket GET and resolve once response headers arrive. */
function openStream(
  url: string,
  headers: Record<string, string>,
): { req: ClientRequest; response: Promise<IncomingMessage> } {
  const req = httpRequest(url, { method: "GET", headers });
  const response = new Promise<IncomingMessage>((resolve, reject) => {
    const timer = setTimeout(() => {
      req.destroy();
      reject(new Error("timed out waiting for response headers"));
    }, 2_000);
    req.once("response", (res) => {
      clearTimeout(timer);
      resolve(res);
    });
    req.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  req.end();
  return { req, response };
}

/** Read a response body until `marker` arrives, with the stream still open. */
async function readUntil(res: IncomingMessage, marker: string): Promise<void> {
  let seen = "";
  let failure: Error | null = null;
  const onData = (chunk: Buffer): void => {
    seen += chunk.toString("utf8");
  };
  const onError = (err: Error): void => {
    failure = err;
  };
  const onEnd = (): void => {
    failure = new Error(`response stream ended before ${marker}`);
  };
  res.on("data", onData);
  res.once("error", onError);
  res.once("end", onEnd);
  res.resume();
  try {
    await until(
      () => seen.includes(marker) || failure !== null,
      `the response chunk containing ${marker}`,
    );
    if (failure) throw failure;
  } finally {
    res.off("data", onData);
    res.off("error", onError);
    res.off("end", onEnd);
    // Removing the last data listener leaves the response flowing, so pause
    // it until the next readUntil attaches a listener.
    res.pause();
  }
}

describe("/_api/fetch", () => {
  // The upstream's status and body pass through unchanged, including statuses
  // the platform also uses for its own refusals. The conformance recorder
  // checks each response against the contract's passthrough declarations.
  it.each([
    [201, "application/json", JSON.stringify({ upstream: true })],
    [400, "application/json", JSON.stringify({ upstream: true })],
    [418, "text/plain", "short and stout"],
    [403, "text/html", "<p>upstream says no</p>"],
  ])("passes an upstream %i (%s) through unchanged", async (status, type, body) => {
    const { app, egress } = buildFetchEdge();
    egress.status = status;
    egress.responseHeaders = { "content-type": type };
    egress.responseBody = Readable.from([Buffer.from(body)]);
    const res = await app.inject({
      method: "GET",
      url: "/_api/fetch/https://api.github.com/users/octocat",
      headers: { ...HOST, origin: ORIGIN },
    });
    expect(res.statusCode).toBe(status);
    expect(res.headers["content-type"]).toContain(type);
    expect(res.body).toBe(body);
  });

  it("proxies a keyless allowlisted origin, mints an instruction, meters it", async () => {
    const { app, egress, usage } = buildFetchEdge();
    const res = await app.inject({
      method: "GET",
      url: "/_api/fetch/https://api.github.com/users/octocat",
      headers: { ...HOST, origin: ORIGIN },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(egress.calls).toHaveLength(1);
    expect(egress.calls[0]!.target).toBe("https://api.github.com/users/octocat");
    const claims = await decode(egress.calls[0]!.instruction);
    expect(claims.origin).toBe("https://api.github.com");
    expect(claims.connection).toBeUndefined();
    expect(claims.userOid).toBe("anon");
    // Regression: a keyless call is not delegated — no provider ref
    // and no caller kind rides it, so the minted payload is unchanged.
    expect(claims.provider).toBeUndefined();
    expect(claims.userKind).toBeUndefined();
    // Instruction carries the aud + one-time jti (== requestId) egress asserts.
    expect(claims.aud).toBe(INSTRUCTION_AUDIENCE);
    expect(claims.jti).toBe(claims.requestId);
    expect(typeof claims.jti).toBe("string");
    expect(usage.records).toContainEqual(
      expect.objectContaining({
        capability: "fetch",
        model: "https://api.github.com",
        path: "/users/octocat",
        method: "GET",
        outcome: "ok",
      }),
    );
    await app.close();
  });

  it("names the connection in the instruction for a secret-bound origin", async () => {
    const { app, egress } = buildFetchEdge();
    const res = await app.inject({
      method: "GET",
      url: "/_api/fetch/https://api.stripe.com/v1/charges",
      headers: { ...HOST, origin: ORIGIN },
    });
    expect(res.statusCode).toBe(200);
    const claims = await decode(egress.calls[0]!.instruction);
    expect(claims.connection).toBe("stripe");
    // Regression: a secret-backed call is not delegated — no provider
    // ref and no caller kind rides it, so the minted payload is unchanged.
    expect(claims.provider).toBeUndefined();
    expect(claims.userKind).toBeUndefined();
    await app.close();
  });

  /**
   * Delegated origins: a provider-bound origin passes the same
   * allowlist gate a secret-bound one does — the gate ORDER is unchanged — and
   * the minted instruction carries the provider ref (never a connection name)
   * plus the caller's principal kind, which is mandatory on a
   * delegated instruction. The egress outcome vocabulary's delegated words
   * ledger per the outcome map's granularity.
   */
  describe("delegated origins", () => {
    /** One provider-bound origin, as an approved binding projects it. */
    function delegatedConnections(): Map<string, ProxiedOriginCredential> {
      return new Map([
        ["https://api.github.com", { kind: "provider", provider: "github-app", required: false }],
        ["https://api.stripe.com", { kind: "secret", connection: "stripe" }],
      ]);
    }

    it("mints a delegated instruction carrying the provider ref and no connection name", async () => {
      const { app, egress, usage } = buildFetchEdge({ connections: delegatedConnections() });
      const res = await app.inject({
        method: "GET",
        url: "/_api/fetch/https://api.github.com/users/octocat",
        headers: { ...HOST, origin: ORIGIN },
      });
      expect(res.statusCode).toBe(200);
      expect(egress.calls).toHaveLength(1);
      const claims = await decode(egress.calls[0]!.instruction);
      expect(claims.provider).toBe("github-app");
      // Exactly one credential source rides — and the edge
      // holds no secret for this origin to name anyway.
      expect(claims.connection).toBeUndefined();
      // The caller's kind is mandatory on a delegated instruction.
      // This caller is the public app's anonymous visitor — egress refuses it
      // BY KIND, so the edge must attest `anon`, never leave egress to
      // infer it from userOid's shape.
      expect(claims.userKind).toBe("anon");
      expect(claims.userOid).toBe("anon");
      // Delegated calls ride the existing metering and identity attribution
      // unchanged — no new user-dimension machinery.
      expect(usage.records).toContainEqual(
        expect.objectContaining({
          capability: "fetch",
          model: "https://api.github.com",
          outcome: "ok",
          userOid: "anon",
          userKind: "anon",
        }),
      );
      await app.close();
    });

    it("refuses an unapproved binding by the existing forbidden path", async () => {
      // An unapproved binding never reaches the projection's grant map — the
      // portal's approval chain gates the manifest before it becomes effective
      // (the edge never evaluates provider state; approval/binding
      // presence is all it sees, never liveness). The origin is simply not a
      // proxied origin here, so exactly the non-granted path answers.
      const { app, egress, usage } = buildFetchEdge({ connections: delegatedConnections() });
      const res = await app.inject({
        method: "GET",
        url: "/_api/fetch/https://api.notion.com/v1/users",
        headers: { ...HOST, origin: ORIGIN },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe("forbidden");
      expect(egress.calls).toHaveLength(0);
      expect(usage.records).toContainEqual(
        expect.objectContaining({
          capability: "fetch",
          model: "https://api.notion.com",
          outcome: "forbidden",
          statusCode: 403,
        }),
      );
      await app.close();
    });

    it("ledgers an egress connection_required under its own label, consuming budget", async () => {
      // Criterion 50: "user not connected" must stay distinguishable from
      // policy refusal in the metered record. The row also consumes the daily
      // fetch budget (fetchRequestsToday excludes only the pre-egress
      // refusals) — asserted here so the choice cannot silently flip.
      const { app, egress, usage } = buildFetchEdge({ connections: delegatedConnections() });
      egress.outcome = "connection_required";
      egress.status = 403;
      const res = await app.inject({
        method: "GET",
        url: "/_api/fetch/https://api.github.com/users/octocat",
        headers: { ...HOST, origin: ORIGIN },
      });
      expect(res.statusCode).toBe(403);
      const record = usage.records.find((r) => r.capability === "fetch");
      expect(record?.outcome).toBe("connection_required");
      expect(record?.outcome).not.toBe("refusal");
      expect(await usage.fetchRequestsToday()).toBe(1);
      await app.close();
    });

    it("ledgers provider-shaped refusals as refusal and temporary failure as error", async () => {
      // The ledger's outcome granularity: only `connection_required` gets a
      // label of its own; `provider_unavailable` / `provider_misconfigured`
      // meter as `refusal`; a temporary failure meters as `error`.
      const { app, egress, usage } = buildFetchEdge({ connections: delegatedConnections() });
      const call = () =>
        app.inject({
          method: "GET",
          url: "/_api/fetch/https://api.github.com/users/octocat",
          headers: { ...HOST, origin: ORIGIN },
        });
      const outcomeOf = () => usage.records.filter((r) => r.capability === "fetch").at(-1)?.outcome;

      egress.outcome = "provider_unavailable";
      egress.status = 503;
      expect((await call()).statusCode).toBe(503);
      expect(outcomeOf()).toBe("refusal");

      egress.outcome = "provider_misconfigured";
      egress.status = 502;
      expect((await call()).statusCode).toBe(502);
      expect(outcomeOf()).toBe("refusal");

      // The delegated temporary-failure shape: egress fails the call as its
      // existing upstream_error class (502, outcome `error`).
      egress.outcome = "error";
      egress.status = 502;
      expect((await call()).statusCode).toBe(502);
      expect(outcomeOf()).toBe("error");
      await app.close();
    });
  });

  it("preserves path and query in the forwarded target", async () => {
    const { app, egress } = buildFetchEdge();
    await app.inject({
      method: "GET",
      url: "/_api/fetch/https://api.github.com/search?q=helix&page=2",
      headers: { ...HOST, origin: ORIGIN },
    });
    expect(egress.calls[0]!.target).toBe("https://api.github.com/search?q=helix&page=2");
    await app.close();
  });

  it("meters the path but never the target's query string", async () => {
    // The query is forwarded upstream (above) and deliberately NOT persisted: an
    // app-chosen third-party URL routinely carries a live credential there, and
    // the ledger has no DELETE grant for any role. Same line the request-log
    // serializer draws (`redactFetchTarget`).
    const { app, usage } = buildFetchEdge();
    await app.inject({
      method: "GET",
      url: "/_api/fetch/https://api.github.com/search?api_key=sk-live-must-not-persist",
      headers: { ...HOST, origin: ORIGIN },
    });
    const record = usage.records.find((r) => r.capability === "fetch");
    expect(record?.path).toBe("/search");
    expect(JSON.stringify(usage.records)).not.toContain("sk-live-must-not-persist");
    await app.close();
  });

  it("redacts fetch ledger paths on success and refusal while signing and forwarding the original target", async () => {
    const { app, usage, egress } = buildFetchEdge();
    const path = "/services/T000/B000/" + "X".repeat(24);
    const query = "?key=query-fixture";
    try {
      for (const [origin, status] of [
        ["https://api.github.com", 200],
        ["https://other.example", 403],
      ] as const) {
        const res = await app.inject({
          method: "GET",
          url: `/_api/fetch/${origin}${path}${query}`,
          headers: { ...HOST, origin: ORIGIN },
        });
        expect(res.statusCode).toBe(status);
        expect(usage.records.at(-1)).toMatchObject({
          model: origin,
          path: "/services/T000/B000/:redacted",
        });
      }
      expect(egress.calls).toHaveLength(1);
      expect(egress.calls[0]!.target).toBe(`https://api.github.com${path}${query}`);
      expect(await decode(egress.calls[0]!.instruction)).toMatchObject({ path, query });
    } finally {
      await app.close();
    }
  });

  it("caps the origin it records for an absurd host", async () => {
    // `model` carries `target.origin` on a fetch row, and on a denial that
    // origin is whatever the app put in the URL — bounded only by Node's
    // maxHeaderSize until the store clamps it. Asserted through the fake, which
    // shares `clampRecord` with the real store.
    const { app, usage } = buildFetchEdge();
    await app.inject({
      method: "GET",
      url: `/_api/fetch/https://${"h".repeat(MODEL_MAX + 300)}.example.com/x`,
      headers: { ...HOST, origin: ORIGIN },
    });
    const record = usage.records.find((r) => r.capability === "fetch");
    expect(record?.model).toHaveLength(MODEL_MAX + 1);
    expect(record?.errorDetail?.length).toBeLessThanOrEqual(301);
    await app.close();
  });

  it("caps a pathological path rather than storing it whole", async () => {
    const { app, usage } = buildFetchEdge();
    await app.inject({
      method: "GET",
      url: `/_api/fetch/https://api.github.com${"/api".repeat(PATH_MAX)}`,
      headers: { ...HOST, origin: ORIGIN },
    });
    const record = usage.records.find((r) => r.capability === "fetch");
    expect(record?.path).toHaveLength(PATH_MAX + 1);
    expect(record?.path?.endsWith("…")).toBe(true);
    await app.close();
  });

  it("refuses an origin that is not a proxied origin (egress untouched)", async () => {
    const { app, egress, usage } = buildFetchEdge();
    const res = await app.inject({
      method: "GET",
      url: "/_api/fetch/https://api.evil.com/steal",
      headers: { ...HOST, origin: ORIGIN },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe("forbidden");
    expect(egress.calls).toHaveLength(0);
    // The denial is the most audit-interesting event on this surface, and it
    // used to leave no ledger trace at all.
    expect(usage.records).toContainEqual(
      expect.objectContaining({
        capability: "fetch",
        model: "https://api.evil.com",
        path: "/steal",
        method: "GET",
        outcome: "forbidden",
        statusCode: 403,
      }),
    );
    await app.close();
  });

  describe("canonical fetch origins", () => {
    // The registry stores the approved IDN (bücher.example) in ASCII form.
    const origin = "https://xn--bcher-kva.example";
    const connections = new Map<string, ProxiedOriginCredential>([
      [origin, { kind: "secret", connection: "catalog" }],
    ]);

    it.each([
      "https://xn--bcher-kva.example",
      "https://XN--BCHER-KVA.EXAMPLE",
      "https://xn--bcher-kva.example:443",
      "https://%78n--bcher-kva.example",
      encodeURI("https://bücher.example"),
      encodeURIComponent("https://bücher.example"),
    ])("forwards and signs the approved origin for %s", async (input) => {
      const { app, egress } = buildFetchEdge({ connections });
      try {
        const res = await app.inject({
          method: "GET",
          url: `/_api/fetch/${input}/catalog?q=book`,
          headers: { ...HOST, origin: ORIGIN },
        });
        expect(res.statusCode).toBe(200);
        expect(egress.calls).toHaveLength(1);
        const call = egress.calls[0]!;
        expect(call.target).toBe(`${origin}/catalog?q=book`);
        expect(await decode(call.instruction)).toMatchObject({
          origin,
          connection: "catalog",
          path: "/catalog",
          query: "?q=book",
          method: "GET",
        });
      } finally {
        await app.close();
      }
    });

    it.each([
      "https://xn--bcher-kva.example@other.example",
      encodeURIComponent("https://xn--bcher-kva.example@other.example"),
      "https://xn--bcher-kva.example%2eother.example",
      "https://xn--bcher-kva.example.",
      "https://xn--bcher-kva.example:8443",
      "http://xn--bcher-kva.example",
      encodeURI("https://büchér.example"),
      "https://xn--bchr-dpa5i.example",
    ])("refuses %s before forwarding to egress", async (input) => {
      const { app, egress } = buildFetchEdge({ connections });
      try {
        const res = await app.inject({
          method: "GET",
          url: `/_api/fetch/${input}/catalog?q=book`,
          headers: { ...HOST, origin: ORIGIN },
        });
        expect(res.statusCode).toBe(403);
        expect(res.json().code).toBe("forbidden");
        expect(egress.calls).toHaveLength(0);
      } finally {
        await app.close();
      }
    });
  });

  it("caps how many denials it meters, while still refusing every one", async () => {
    // The denial write is the one ledger append no other gate bounds: the
    // per-IP limiter skips authenticated callers, the allowlist check returns
    // before the daily budget, and `fetchRequestsToday` excludes `forbidden`.
    // Uncapped, a retry loop against a typo'd host appends to a table with no
    // DELETE grant at line rate.
    const { app, egress, usage } = buildFetchEdge();
    const attempts = 40;
    for (let i = 0; i < attempts; i += 1) {
      const res = await app.inject({
        method: "GET",
        url: "/_api/fetch/https://api.evil.com/steal",
        headers: { ...HOST, origin: ORIGIN },
      });
      // Every one is still refused — the cap throttles metering, never authz.
      expect(res.statusCode).toBe(403);
    }
    const denials = usage.records.filter((r) => r.outcome === "forbidden");
    expect(denials.length).toBeGreaterThan(0);
    expect(denials.length).toBeLessThan(attempts);
    expect(egress.calls).toHaveLength(0);
    await app.close();
  });

  it("rejects a cross-origin (CSRF) caller", async () => {
    const { app, egress } = buildFetchEdge();
    const res = await app.inject({
      method: "GET",
      url: "/_api/fetch/https://api.github.com/x",
      headers: { ...HOST, origin: "https://evil.local.helix.azxlabs.io:8080" },
    });
    expect(res.statusCode).toBe(403);
    expect(egress.calls).toHaveLength(0);
    await app.close();
  });

  /**
   * CSRF on the proxy must hold for **GET**, because a proxied GET spends a
   * connection credential and returns third-party data — so the reads-are-exempt
   * shortcut `data-handler` takes is not available here. But a same-origin
   * `fetch()` GET carries no `Origin` header at all (the Fetch standard appends
   * one only for CORS-tainted requests or non-GET/HEAD methods), so an
   * Origin-only check refused every legitimate browser read through the proxy.
   * `Sec-Fetch-Site` is the signal that covers both; these pin the matrix.
   */
  describe("CSRF: Sec-Fetch-Site as the GET-capable signal", () => {
    async function call(headers: Record<string, string>) {
      const { app, egress } = buildFetchEdge();
      const res = await app.inject({
        method: "GET",
        url: "/_api/fetch/https://api.github.com/x",
        headers: { ...HOST, ...headers },
      });
      await app.close();
      return { status: res.statusCode, egressCalls: egress.calls.length };
    }

    // The regression this fixes: the real browser shape for an app's own GET.
    it("allows a same-origin GET that carries no Origin header", async () => {
      expect(await call({ "sec-fetch-site": "same-origin" })).toMatchObject({ status: 200 });
    });

    // A sibling subdomain is same-*site*, so SameSite cookies do not stop it —
    // this is precisely the threat the origin check exists for.
    it("refuses a sibling subdomain (same-site) even with no Origin", async () => {
      expect(await call({ "sec-fetch-site": "same-site" })).toEqual({
        status: 403,
        egressCalls: 0,
      });
    });

    it("refuses a cross-site caller", async () => {
      expect(await call({ "sec-fetch-site": "cross-site" })).toEqual({
        status: 403,
        egressCalls: 0,
      });
    });

    /**
     * `none` means *no initiator* — a link opened from an email client, Slack, or
     * a native app, not just the address bar. `__Host-session` is `SameSite=Lax`,
     * so the session rides that navigation; accepting `none` would let an attacker
     * spend the app's connection credential against the victim's session, outside
     * the manifest allowlist and the budget.
     */
    it("refuses `none` — no initiator is a phishing channel, not a user typing", async () => {
      expect(await call({ "sec-fetch-site": "none" })).toEqual({ status: 403, egressCalls: 0 });
    });

    /**
     * Second, independent lock on the same attack. A proxied response is returned
     * on the app's own origin with an upstream-controlled `content-type`, no CSP
     * and no `nosniff`, so a `text/html` body reached by *navigation* would execute
     * script in the app's origin. No legitimate `/_api/*` caller navigates.
     */
    it.each([
      ["sec-fetch-mode: navigate", { "sec-fetch-mode": "navigate" }],
      ["sec-fetch-dest: document", { "sec-fetch-dest": "document" }],
      ["sec-fetch-dest: iframe", { "sec-fetch-dest": "iframe" }],
    ])("refuses a navigation even when same-origin (%s)", async (_label, extra) => {
      expect(await call({ "sec-fetch-site": "same-origin", ...extra })).toEqual({
        status: 403,
        egressCalls: 0,
      });
    });

    // The `accept` header is on the request safelist, so an app proxying an HTML
    // resource legitimately sends `text/html`. Unlike gate.ts's isNavigation, this
    // check must not sniff it — that would fail closed on a valid call.
    it("does not mistake an app fetching HTML for a navigation", async () => {
      expect(
        await call({ "sec-fetch-site": "same-origin", accept: "text/html,*/*" }),
      ).toMatchObject({ status: 200 });
    });

    // Sec-Fetch-Site is a forbidden header name, so page script cannot forge it;
    // a lying value beats the check only for a client that already holds the
    // session cookie — which is what CSRF exists to exploit *without* holding.
    it("lets Sec-Fetch-Site override a mismatched Origin", async () => {
      expect(
        await call({
          "sec-fetch-site": "same-origin",
          origin: "https://evil.local.helix.azxlabs.io:8080",
        }),
      ).toMatchObject({ status: 200 });
    });

    it("still refuses a cross-origin POST when Sec-Fetch-Site says cross-site", async () => {
      const { app, egress } = buildFetchEdge();
      const res = await app.inject({
        method: "POST",
        url: "/_api/fetch/https://api.github.com/x",
        headers: {
          ...HOST,
          "sec-fetch-site": "cross-site",
          origin: "https://evil.local.helix.azxlabs.io:8080",
        },
        payload: { a: 1 },
      });
      expect(res.statusCode).toBe(403);
      expect(egress.calls).toHaveLength(0);
      await app.close();
    });

    // Older clients that send no Fetch Metadata fall back to the exact Origin
    // match, and an absent Origin still fails closed — curl is refused.
    it("falls back to Origin when Sec-Fetch-Site is absent", async () => {
      expect(await call({ origin: ORIGIN })).toMatchObject({ status: 200 });
      expect(await call({ origin: "https://evil.local.helix.azxlabs.io:8080" })).toEqual({
        status: 403,
        egressCalls: 0,
      });
      expect(await call({})).toEqual({ status: 403, egressCalls: 0 });
    });
  });

  it("blocks when the daily request budget is exhausted", async () => {
    const { app, egress, usage } = buildFetchEdge({ requestsPerDay: 1 });
    usage.fetchToday = 1;
    const res = await app.inject({
      method: "GET",
      url: "/_api/fetch/https://api.github.com/x",
      headers: { ...HOST, origin: ORIGIN },
    });
    expect(res.statusCode).toBe(429);
    expect(egress.calls).toHaveLength(0);
    expect(usage.records).toContainEqual(
      // statusCode mirrors the 429 the handler answers, so an operator filtering
      // the audit log for 429s to size a requestsPerDay bump actually finds them.
      expect.objectContaining({ capability: "fetch", outcome: "quota_blocked", statusCode: 429 }),
    );
    await app.close();
  });

  it("503s when the capability is not configured (no egress)", async () => {
    const { app } = buildFetchEdge({ withEgress: false });
    const res = await app.inject({
      method: "GET",
      url: "/_api/fetch/https://api.github.com/x",
      headers: { ...HOST, origin: ORIGIN },
    });
    expect(res.statusCode).toBe(503);
    await app.close();
  });

  it("meters a proxied upstream 429 (outcome upstream_throttled) as an error", async () => {
    // Egress labels a vendor throttle `upstream_throttled` instead of `ok`, and
    // `toOutcome` folds that into the ledger's `error` — previously a throttle
    // metered as a clean `ok` and nothing keyed on outcome could find it.
    const { app, egress, usage } = buildFetchEdge();
    egress.status = 429;
    egress.outcome = "upstream_throttled";
    const res = await app.inject({
      method: "GET",
      url: "/_api/fetch/https://api.github.com/x",
      headers: { ...HOST, origin: ORIGIN },
    });
    expect(res.statusCode).toBe(429);
    expect(usage.records).toContainEqual(
      expect.objectContaining({ capability: "fetch", outcome: "error", statusCode: 429 }),
    );
    await app.close();
  });

  // Body-size cap (issue #8): the edge caps both hops independently of egress.
  it("refuses an over-cap request body with 413 before forwarding (fast-path)", async () => {
    const { app, egress, usage } = buildFetchEdge({ maxBodyBytes: 64 });
    const res = await app.inject({
      method: "POST",
      url: "/_api/fetch/https://api.github.com/x",
      headers: { ...HOST, origin: ORIGIN, "content-type": "application/octet-stream" },
      payload: Buffer.alloc(65, 0x61), // 65 > 64, with a truthful content-length
    });
    expect(res.statusCode).toBe(413);
    expect(res.json().code).toBe("too_large");
    expect(egress.calls).toHaveLength(0); // never dialed egress
    expect(usage.records).not.toContainEqual(expect.objectContaining({ outcome: "ok" }));
    await app.close();
  });

  it("forwards an under-cap request body intact (no false trip)", async () => {
    const { app, egress } = buildFetchEdge({ maxBodyBytes: 64 });
    egress.drainRequest = true;
    const res = await app.inject({
      method: "POST",
      url: "/_api/fetch/https://api.github.com/x",
      headers: { ...HOST, origin: ORIGIN, "content-type": "application/octet-stream" },
      payload: Buffer.alloc(40, 0x61),
    });
    expect(res.statusCode).toBe(200);
    expect(egress.calls).toHaveLength(1);
    expect(egress.drainedBytes).toBe(40); // body transited intact
    await app.close();
  });

  it("truncates an over-cap response body streaming back to the app", async () => {
    // Over a real socket, not inject: a mid-stream destroy is a *truncation*
    // (200 + short body), not a clean error — inject can't model that.
    const { app, egress } = buildFetchEdge({ maxBodyBytes: 64 });
    // 320 bytes across chunks, no content-length ⇒ the fast-path is inert.
    egress.responseBody = Readable.from(Array.from({ length: 8 }, () => Buffer.alloc(40, 0x61)));
    await withServer(app, async (base) => {
      const res = await undiciRequest(`${base}/_api/fetch/https://api.github.com/big`, {
        method: "GET",
        headers: { ...HOST, origin: ORIGIN },
      });
      expect(res.statusCode).toBe(200);
      let got = 0;
      try {
        for await (const chunk of res.body) got += (chunk as Buffer).length;
      } catch {
        // premature close — the expected shape of a truncated response
      }
      expect(got).toBeLessThanOrEqual(64); // counter cut it at the cap
      expect(got).toBeLessThan(320); // the full body never reached the app
    });
  });

  it("forwards its own request id to egress, distinct from the instruction jti", async () => {
    // The point of the whole correlation change: the edge's log line and
    // egress's land on one value, in two different Log Analytics workspaces.
    const { app, egress } = buildFetchEdge();
    const res = await app.inject({
      method: "GET",
      url: "/_api/fetch/https://api.github.com/users/octocat",
      headers: { ...HOST, origin: ORIGIN },
    });
    expect(res.statusCode).toBe(200);

    const call = egress.calls[0];
    expect(call?.correlationId).toBeTruthy();

    // NOT the jti. That is a single-use replay nonce burned by egress before it
    // resolves a secret (ADR-0013); ADR-0037 decision 7 says it must not be
    // refactored into a tracing concern, and a shared value would make an
    // operational id load-bearing for a security control.
    const claims = await decode(call?.instruction ?? "");
    expect(call?.correlationId).not.toBe(claims.jti);
    await app.close();
  });

  it("does not let an app shadow the correlation id with its own header", async () => {
    // `x-helix-request-id` is not on REQUEST_HEADER_SAFELIST, so it never
    // reaches `EgressRequest.headers` — and the platform headers are applied
    // after that spread besides. Two independent reasons; assert the outcome.
    const { app, egress } = buildFetchEdge();
    const forged = "00000000-0000-4000-8000-000000000000";
    const res = await app.inject({
      method: "GET",
      url: "/_api/fetch/https://api.github.com/users/octocat",
      headers: { ...HOST, origin: ORIGIN, "x-helix-request-id": forged },
    });
    expect(res.statusCode).toBe(200);

    const call = egress.calls[0];
    expect(call?.correlationId).not.toBe(forged);
    expect(call?.headers["x-helix-request-id"]).toBeUndefined();
    await app.close();
  });
});

describe("/_api/fetch — what crosses each hop", () => {
  it("forwards only safelisted request headers to egress", async () => {
    // The app must not smuggle the session cookie outbound or override the
    // credential egress injects, so anything off REQUEST_HEADER_SAFELIST stays
    // behind — including the platform's own auth headers.
    const { app, egress } = buildFetchEdge();
    const res = await app.inject({
      method: "GET",
      url: "/_api/fetch/https://api.github.com/users/octocat",
      headers: {
        ...HOST,
        origin: ORIGIN,
        accept: "application/vnd.github+json",
        "user-agent": "demo-app",
        cookie: "__Host-session=live-session",
        authorization: "Bearer app-supplied",
        "x-api-key": "app-supplied",
        "proxy-authorization": "Basic Zm9vOmJhcg==",
      },
    });
    expect(res.statusCode).toBe(200);
    expect(egress.calls[0]?.headers).toEqual({
      accept: "application/vnd.github+json",
      "user-agent": "demo-app",
    });
    await app.close();
  });

  it("forwards Idempotency-Key as lowercase idempotency-key with the value unchanged", async () => {
    // The standard IETF retry header, mixed-case as a browser would send it.
    // Node lowercases header names, and the safelist is lowercase, so the
    // egress hop sees `idempotency-key` with the app's exact value.
    const { app, egress } = buildFetchEdge();
    try {
      const res = await app.inject({
        method: "POST",
        url: "/_api/fetch/https://api.github.com/repos/octocat/issues",
        headers: {
          ...HOST,
          origin: ORIGIN,
          "Idempotency-Key": "retry-1",
          "content-type": "application/json",
          "user-agent": "demo-app/1.0",
          cookie: "__Host-session=live-session",
          authorization: "Bearer app-supplied",
          "x-api-key": "app-supplied",
          "proxy-authorization": "Basic Zm9vOmJhcg==",
        },
        payload: JSON.stringify({ title: "new issue" }),
      });
      expect(res.statusCode).toBe(200);
      expect(egress.calls[0]?.headers["idempotency-key"]).toBe("retry-1");
      // No mixed-case duplicate: what egress receives is exactly the safelist
      // match, not a second spelling of the same header.
      expect(egress.calls[0]?.headers).toEqual({
        "content-type": "application/json",
        "idempotency-key": "retry-1",
        "user-agent": "demo-app/1.0",
      });
    } finally {
      await app.close();
    }
  });

  it("strips blocklisted, platform and framing headers from the upstream response", async () => {
    const { app, egress } = buildFetchEdge();
    egress.responseHeaders = {
      "set-cookie": "upstream=1; Path=/",
      [OUTCOME_HEADER]: "ok",
      "content-length": "999",
      location: "https://elsewhere.example/",
      etag: '"v1"',
      "x-ratelimit-remaining": "41",
    };
    const res = await app.inject({
      method: "GET",
      url: "/_api/fetch/https://api.github.com/users/octocat",
      headers: { ...HOST, origin: ORIGIN },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(res.headers[OUTCOME_HEADER]).toBeUndefined();
    expect(res.headers.location).toBeUndefined();
    // Upstream's content-length is dropped: the edge re-streams and frames the
    // body itself, so the length on the wire is the real one, not upstream's.
    expect(res.headers["content-length"]).not.toBe("999");
    expect(res.json()).toEqual({ ok: true });
    // Ordinary upstream headers pass through.
    expect(res.headers.etag).toBe('"v1"');
    expect(res.headers["x-ratelimit-remaining"]).toBe("41");
    expect(res.headers["cache-control"]).toBe("no-store");
    await app.close();
  });

  // The upstream call may carry an injected credential, so the response must
  // never be stored by the browser or an intermediary. Each header that could
  // authorize storage is stripped, and the edge's own no-store is what the app
  // sees.
  const cacheDirectives: Record<string, string | string[]> = {
    "cache-control": "public, max-age=600",
    expires: "Wed, 21 Oct 2099 07:28:00 GMT",
    "surrogate-control": "max-age=600",
    "cdn-cache-control": "public, max-age=600",
    "cloudflare-cdn-cache-control": "max-age=600",
  };

  it("strips exactly the documented cache headers", () => {
    expect([...RESPONSE_CACHE_HEADERS].sort()).toEqual(Object.keys(cacheDirectives).sort());
  });

  for (const [name, value] of Object.entries(cacheDirectives)) {
    it(`keeps the edge's no-store over an upstream \`${name}\``, async () => {
      const { app, egress } = buildFetchEdge();
      egress.responseHeaders = { [name]: value };
      const res = await app.inject({
        method: "GET",
        url: "/_api/fetch/https://api.github.com/users/octocat",
        headers: { ...HOST, origin: ORIGIN },
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers["cache-control"]).toBe("no-store");
      if (name !== "cache-control") expect(res.headers[name]).toBeUndefined();
      await app.close();
    });
  }

  it("keeps no-store when upstream sends every cache header at once, repeated", async () => {
    const { app, egress } = buildFetchEdge();
    egress.responseHeaders = {
      ...cacheDirectives,
      "cache-control": ["public", "max-age=600"],
    };
    const res = await app.inject({
      method: "GET",
      url: "/_api/fetch/https://api.github.com/users/octocat",
      headers: { ...HOST, origin: ORIGIN },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    for (const name of RESPONSE_CACHE_HEADERS) {
      if (name !== "cache-control") expect(res.headers[name]).toBeUndefined();
    }
    await app.close();
  });

  it("answers 502 `egress request failed` when egress itself fails", async () => {
    const { app, egress, usage } = buildFetchEdge();
    egress.failure = new EgressProviderError("egress answered 500");
    const res = await app.inject({
      method: "GET",
      url: "/_api/fetch/https://api.github.com/x",
      headers: { ...HOST, origin: ORIGIN },
    });
    expect(res.statusCode).toBe(502);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.json()).toEqual({ code: "upstream_error", message: "egress request failed" });
    expect(usage.records).toEqual([
      expect.objectContaining({ capability: "fetch", outcome: "error", statusCode: null }),
    ]);
    await app.close();
  });

  it("answers 502 `fetch failed` for any other forward failure, with no error text", async () => {
    const { app, egress, usage } = buildFetchEdge();
    egress.failure = new Error("connect ECONNREFUSED 10.0.0.7:8081");
    const res = await app.inject({
      method: "GET",
      url: "/_api/fetch/https://api.github.com/x",
      headers: { ...HOST, origin: ORIGIN },
    });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ code: "upstream_error", message: "fetch failed" });
    expect(res.body).not.toContain("ECONNREFUSED");
    expect(usage.records).toEqual([
      expect.objectContaining({ capability: "fetch", outcome: "error" }),
    ]);
    await app.close();
  });
});

describe("/_api/fetch — a policy dependency that throws", () => {
  // The core lets a failure inside the budget read or the mint propagate
  // (`runFetchPolicy`'s docblock); the browser route does not catch it, so
  // Fastify's error handling answers. Nothing was dialled and no row is
  // written — the call is neither a denial nor a forward.
  class ThrowingBudgetStore extends FakeUsageStore {
    override async fetchRequestsToday(): Promise<number> {
      throw new Error("budget read failed");
    }
  }

  it("answers 500 with no ledger row when the budget read throws", async () => {
    const usage = new ThrowingBudgetStore();
    const { app, egress } = buildFetchEdge({ requestsPerDay: 10, usage });
    const res = await app.inject({
      method: "GET",
      url: "/_api/fetch/https://api.github.com/x",
      headers: { ...HOST, origin: ORIGIN },
    });
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain("budget read failed");
    expect(egress.calls).toHaveLength(0);
    expect(usage.records).toHaveLength(0);
    await app.close();
  });

  it("answers 500 with no ledger row when the mint throws", async () => {
    // A zero-length HMAC key is refused by the signer, standing in for any
    // mint failure.
    const { app, egress, usage } = buildFetchEdge({ instructionKey: Buffer.alloc(0) });
    const res = await app.inject({
      method: "GET",
      url: "/_api/fetch/https://api.github.com/x",
      headers: { ...HOST, origin: ORIGIN },
    });
    expect(res.statusCode).toBe(500);
    expect(egress.calls).toHaveLength(0);
    expect(usage.records).toHaveLength(0);
    await app.close();
  });
});

/**
 * Everything below runs over a real socket. `app.inject()` cannot reach this
 * class of bug: light-my-request never emits `'close'` on `req.raw` when the
 * body is consumed, so a handler that mistook that for a client disconnect
 * looked perfectly healthy under inject while failing every body-bearing
 * method in production.
 */
describe("/_api/fetch over a real socket", () => {
  const URL_PATH = "/_api/fetch/https://api.github.com/x";
  const JSON_BODY = JSON.stringify({ a: 1 });
  const JSON_BODY_BYTES = Buffer.byteLength(JSON_BODY);
  const JSON_HEADERS = { ...HOST, origin: ORIGIN, "content-type": "application/json" };

  it("proxies a POST with a JSON body", async () => {
    const { app, egress, usage } = buildFetchEdge();
    egress.drainRequest = true;
    // A delay is what makes the assertion meaningful: it leaves a window in
    // which a spurious abort could land, the way a real upstream does.
    egress.delayMs = 50;
    await withServer(app, async (base) => {
      const res = await undiciRequest(`${base}${URL_PATH}`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON_BODY,
      });
      expect(res.statusCode).toBe(200);
      expect(await res.body.json()).toEqual({ ok: true });
    });
    expect(egress.abortedDuringCall).toBe(false); // the request finishing is not a disconnect
    expect(egress.drainedBytes).toBe(JSON_BODY_BYTES);
    expect(usage.records).toContainEqual(expect.objectContaining({ outcome: "ok" }));
  });

  it("proxies a POST with no body", async () => {
    // The reporter's `content-length: 0` control: nothing about the *content*
    // of the body matters, only that the method is one that may carry one.
    const { app, egress } = buildFetchEdge();
    egress.drainRequest = true;
    egress.delayMs = 50;
    await withServer(app, async (base) => {
      const res = await undiciRequest(`${base}${URL_PATH}`, {
        method: "POST",
        headers: { ...HOST, origin: ORIGIN },
      });
      expect(res.statusCode).toBe(200);
      await res.body.text();
    });
    expect(egress.abortedDuringCall).toBe(false);
  });

  it.each(["PUT", "PATCH", "DELETE"] as const)("proxies %s", async (method) => {
    const { app, egress } = buildFetchEdge();
    egress.drainRequest = true;
    egress.delayMs = 50;
    await withServer(app, async (base) => {
      const res = await undiciRequest(`${base}${URL_PATH}`, {
        method,
        headers: JSON_HEADERS,
        body: JSON_BODY,
      });
      expect(res.statusCode).toBe(200);
      await res.body.text();
    });
    expect(egress.abortedDuringCall).toBe(false);
  });

  it("forwards a chunked multi-chunk body intact", async () => {
    // No content-length ⇒ chunked framing, the shape the report guessed was at
    // fault. It transits fine; the verb was never the upstream's problem.
    const { app, egress } = buildFetchEdge();
    egress.drainRequest = true;
    egress.delayMs = 50;
    await withServer(app, async (base) => {
      const res = await undiciRequest(`${base}${URL_PATH}`, {
        method: "POST",
        headers: { ...HOST, origin: ORIGIN, "content-type": "application/octet-stream" },
        body: Readable.from(Array.from({ length: 4 }, () => Buffer.alloc(1_000, 0x61))),
      });
      expect(res.statusCode).toBe(200);
      await res.body.text();
    });
    expect(egress.abortedDuringCall).toBe(false);
    expect(egress.drainedBytes).toBe(4_000);
  });

  it("still proxies GET and HEAD", async () => {
    const { app, egress } = buildFetchEdge();
    egress.delayMs = 50;
    await withServer(app, async (base) => {
      for (const method of ["GET", "HEAD"] as const) {
        const res = await undiciRequest(`${base}${URL_PATH}`, {
          method,
          headers: { ...HOST, origin: ORIGIN },
        });
        expect(res.statusCode).toBe(200);
        await res.body.dump();
      }
    });
    expect(egress.calls).toHaveLength(2);
    expect(egress.abortedDuringCall).toBe(false);
  });

  it("streams text/event-stream chunks before stream end, forces no-store, and aborts egress on mid-stream disconnect", async () => {
    const { app, egress } = buildFetchEdge();
    const body = new PassThrough();
    egress.responseBody = body;
    egress.responseHeaders = {
      "content-type": "text/event-stream",
      "cache-control": "public, max-age=600",
    };
    try {
      body.write("data: first\n\n");
      await withServer(app, async (base) => {
        const { req, response } = openStream(`${base}${URL_PATH}`, {
          ...HOST,
          origin: ORIGIN,
        });
        const res = await response;
        expect(res.statusCode).toBe(200);
        expect(res.headers["content-type"]).toContain("text/event-stream");
        expect(res.headers["cache-control"]).toBe("no-store");

        await readUntil(res, "data: first");
        expect(body.writableEnded).toBe(false);
        body.write("data: second\n\n");
        await readUntil(res, "data: second");
        expect(body.writableEnded).toBe(false);

        res.on("error", () => {
          // expected: the client socket is destroyed mid-response below
        });
        req.destroy();
        await until(() => egress.signalAborted, "the egress signal to abort mid-stream");
        // The response had already been returned; only the post-response
        // observer sees the disconnect, not the in-flight one.
        expect(egress.abortedDuringCall).toBe(false);
      });
    } finally {
      if (!body.destroyed) body.destroy();
    }
  });

  it("aborts the egress call when the client hangs up mid-upload", async () => {
    // The reason the signal exists. `req.raw` is still mid-body here, so this
    // is the case a `req.aborted`-based guard would also catch.
    const { app, egress } = buildFetchEdge();
    egress.drainRequest = true;
    const stalled = new Readable({ read() {} });
    stalled.push(Buffer.alloc(16, 0x61)); // one chunk, then nothing — never ends
    await withServer(app, async (base) => {
      const ac = new AbortController();
      const pending = undiciRequest(`${base}${URL_PATH}`, {
        method: "POST",
        headers: { ...HOST, origin: ORIGIN, "content-type": "application/octet-stream" },
        body: stalled,
        signal: ac.signal,
      }).catch(() => undefined);
      await until(() => egress.calls.length === 1, "egress to be dialed");
      ac.abort();
      stalled.destroy();
      await pending;
      await until(() => egress.abortedDuringCall, "the egress call to be aborted");
    });
  });

  it("aborts the egress call when the client uploads fully and then hangs up", async () => {
    // The case that decides the primitive: the body arrived complete, so
    // `req.raw.aborted` is false and Fastify's `onRequestAbort` would never
    // fire. Watching the *response* for a premature close is what catches it.
    const { app, egress, usage } = buildFetchEdge();
    egress.drainRequest = true;
    egress.delayMs = 5_000; // held open until the client gives up
    await withServer(app, async (base) => {
      const ac = new AbortController();
      const pending = undiciRequest(`${base}${URL_PATH}`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON_BODY,
        signal: ac.signal,
      }).catch(() => undefined);
      await until(() => egress.drainedBytes === JSON_BODY_BYTES, "the body to arrive in full");
      ac.abort();
      await pending;
      await until(() => egress.abortedDuringCall, "the egress call to be aborted");
    });
    expect(usage.records).toContainEqual(
      expect.objectContaining({ capability: "fetch", outcome: "error" }),
    );
  });

  it("answers 413 for an over-cap request body, not 502", async () => {
    // The cap trip and a disconnect both surface as a failed egress forward in
    // the same catch, so the fix must not blur one into the other.
    const { app, egress, usage } = buildFetchEdge({ maxBodyBytes: 64 });
    egress.drainRequest = true;
    await withServer(app, async (base) => {
      const res = await undiciRequest(`${base}${URL_PATH}`, {
        method: "POST",
        headers: { ...HOST, origin: ORIGIN, "content-type": "application/octet-stream" },
        body: Readable.from(Array.from({ length: 8 }, () => Buffer.alloc(40, 0x61))),
      }).catch(() => undefined);
      expect(res?.statusCode).toBe(413);
      expect(((await res?.body.json()) as { code: string }).code).toBe("too_large");
    });
    expect(usage.records).toContainEqual(expect.objectContaining({ statusCode: 413 }));
  });

  /**
   * A budget read the test parks mid-flight — standing in for the pre-forward
   * policy phase (the budget check, the mint) that runs between the route's
   * abort wiring and the egress dial.
   */
  class GatedBudgetStore extends FakeUsageStore {
    entered = false;
    #release: (() => void) | null = null;

    override async fetchRequestsToday(): Promise<number> {
      this.entered = true;
      await new Promise<void>((resolve) => {
        this.#release = resolve;
      });
      return super.fetchRequestsToday();
    }

    release(): void {
      this.#release?.();
    }
  }

  it("aborts the egress call when the client hangs up during the policy phase, before egress is dialed", async () => {
    // The abort listener registers before the policy run, so a hang-up during
    // the budget check — or the mint — aborts the forward too, instead of
    // completing a call nobody is waiting for. The budget read is parked
    // mid-flight, the client hangs up inside it, and only then does the
    // policy proceed: egress must observe the abort, and the abandoned
    // forward must ledger as the failed call it was.
    const gated = new GatedBudgetStore();
    const { app, egress, usage } = buildFetchEdge({ requestsPerDay: 5, usage: gated });
    egress.delayMs = 5_000; // held open — nothing may answer a caller who left
    await withServer(app, async (base) => {
      const ac = new AbortController();
      const pending = undiciRequest(`${base}${URL_PATH}`, {
        method: "GET",
        headers: { ...HOST, origin: ORIGIN },
        signal: ac.signal,
      }).catch(() => undefined);
      await until(() => gated.entered, "the budget check to be in flight");
      try {
        ac.abort();
        await pending;
        gated.release();
        await until(() => egress.abortedDuringCall, "the egress call to be aborted");
        await until(
          () => usage.records.some((r) => r.capability === "fetch" && r.outcome === "error"),
          "the failed forward's ledger row",
        );
      } finally {
        gated.release(); // the gate must open on every exit, or close() hangs
      }
    });
    expect(usage.records).toContainEqual(
      expect.objectContaining({ capability: "fetch", outcome: "error", statusCode: null }),
    );
  });
});

interface EventsUpstream {
  origin: string;
  receivedHeaders: () => IncomingHttpHeaders;
  writeSecond: () => void;
  responseClosed: () => boolean;
  dropConnections: () => void;
  close: () => Promise<void>;
}

/** A local HTTP upstream whose `/events` response stays open until the test
 * writes its second event, and records the headers the request carried. */
async function startEventsUpstream(): Promise<EventsUpstream> {
  let headers: IncomingHttpHeaders = {};
  let releaseSecond: (() => void) | null = null;
  let closed = false;
  const server: Server = createServer((req, res) => {
    if (req.url !== "/events") {
      res.writeHead(404).end();
      return;
    }
    headers = req.headers;
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "public, max-age=600",
    });
    res.write("data: first\n\n");
    releaseSecond = () => res.write("data: second\n\n");
    res.once("close", () => {
      closed = true;
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    receivedHeaders: () => headers,
    writeSecond: () => {
      if (!releaseSecond) throw new Error("the upstream never received /events");
      releaseSecond();
    },
    responseClosed: () => closed,
    dropConnections: () => server.closeAllConnections(),
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("/_api/fetch assembled across real edge -> HttpEgressProvider -> egress -> upstream", () => {
  it("forwards Idempotency-Key, streams SSE chunks with no-store, and propagates a mid-stream disconnect to the upstream", async () => {
    const upstream = await startEventsUpstream();
    try {
      const egressApp = buildEgressApp({
        config: {
          port: 0,
          host: "127.0.0.1",
          databaseUrl: "postgresql://unused",
          statementTimeoutMs: 5_000,
          providersReconcileIntervalMs: 60_000,
          retireSweepIntervalMs: 60_000,
          instructionSecret: secret,
          exchangeSecret: Buffer.alloc(32),
          limits: { maxBodyBytes: 1024 * 1024, timeoutMs: 120_000 },
          llmDestinations: [],
          managedIdentityConnections: [],
          allowPrivate: true,
          allowInsecureConnection: true,
        },
        resolver: null,
        instructionKey: key,
        burnStore: null,
      });
      await withServer(egressApp, async (egressBase) => {
        const provider = new HttpEgressProvider(egressBase, { timeoutMs: 120_000 });
        try {
          const { app } = buildFetchEdgeWithEgress(
            {
              connections: new Map<string, ProxiedOriginCredential>([
                [upstream.origin, { kind: "keyless" }],
              ]),
            },
            provider,
          );
          await withServer(app, async (base) => {
            const { req, response } = openStream(`${base}/_api/fetch/${upstream.origin}/events`, {
              ...HOST,
              origin: ORIGIN,
              "Idempotency-Key": "retry-1",
              cookie: "__Host-session=live-session",
              authorization: "Bearer app-supplied",
            });
            const res = await response;
            expect(res.statusCode).toBe(200);
            expect(res.headers["content-type"]).toContain("text/event-stream");
            expect(res.headers["cache-control"]).toBe("no-store");

            const headers = upstream.receivedHeaders();
            expect(headers["idempotency-key"]).toBe("retry-1");
            expect(headers.cookie).toBeUndefined();
            expect(headers.authorization).toBeUndefined();

            await readUntil(res, "data: first");
            upstream.writeSecond();
            await readUntil(res, "data: second");
            expect(upstream.responseClosed()).toBe(false);

            res.on("error", () => {
              // expected: the client socket is destroyed mid-response below
            });
            req.destroy();
            await until(
              () => upstream.responseClosed(),
              "the upstream response to close after the client disconnected",
            );
          });
        } finally {
          // Agent.close() waits for active responses. Drop the upstream first
          // so a broken abort path cannot deadlock the test's own teardown.
          upstream.dropConnections();
          await provider.close();
        }
      });
    } finally {
      await upstream.close();
    }
  });
});
