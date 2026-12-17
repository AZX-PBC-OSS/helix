import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { type JWTPayload, jwtVerify } from "jose";
import { hashDevToken, newDevToken } from "@azx-pbc/shared/devToken";
import { INSTRUCTION_JWT_TYP, type HealthCheck, JOBS_REACHABILITY_CHECK } from "@azx-pbc/shared";
import { buildDevGateway } from "./app.js";
import type { JobsReachabilitySnapshot } from "../jobs/reachability.js";
import type { DevTokenRow, DevTokenStore } from "./devTokenStore.js";
import { testDevGatewayConfig } from "../test/config.js";
import { FakeAppDataStore, FakeRegistry, FakeUsageStore, registryEntry } from "../test/fakes.js";
import { TRUST_PROXY_CHECK_NAME, TRUST_PROXY_WINDOW } from "../routing/trustProxyHealth.js";
import type { AppDataStore, PutResult, SharedKeyPage, StoredValue } from "../gateway/data.js";
import type { LlmProvider } from "../gateway/provider.js";
import type { EgressProvider, EgressRequest, EgressResponse } from "../gateway/egressProvider.js";
import { deriveInstructionKey } from "../gateway/instruction.js";
import type { ProxiedOriginCredential } from "../registry/projection.js";
import type { Env } from "@azx-pbc/shared";

/**
 * Adversarial coverage for the dev-gateway (dev-mode design §5.3/§5.4) — the
 * step-3 security thesis. A cross-origin caller reaches an app's env=dev
 * partition ONLY with a valid, non-revoked, non-expired, app-bound token from a
 * registered origin; every failure is fail-closed and emits no CORS reflection;
 * and the tier is `dev`, baked into the resolver, uninfluenced by request input.
 */

const APP_A = "11111111-1111-4111-8111-111111111111";
const APP_B = "22222222-2222-4222-8222-222222222222";
const GOOD_ORIGIN = "https://myapp.lovable.app";

/** In-memory dev-token store keyed by hash (the real store's shape). */
class FakeDevTokenStore implements DevTokenStore {
  readonly rows = new Map<string, DevTokenRow>();
  add(token: string, row: DevTokenRow): void {
    this.rows.set(hashDevToken(token), row);
  }
  async resolve(tokenHash: string): Promise<DevTokenRow | null> {
    return this.rows.get(tokenHash) ?? null;
  }
  async originAllowed(appId: string, origin: string): Promise<boolean> {
    for (const r of this.rows.values()) {
      if (
        r.appId === appId &&
        r.revokedAt === null &&
        r.expiresAt.getTime() > Date.now() &&
        r.origins.includes(origin)
      ) {
        return true;
      }
    }
    return false;
  }
  async close(): Promise<void> {}
}

/** Records the `env` the handlers thread into the store — proves env=dev routing. */
class EnvRecordingStore implements AppDataStore {
  lastEnv: Env | null = null;
  async putUserKey(_a: string, _u: string, _k: string, _v: unknown, env: Env): Promise<PutResult> {
    this.lastEnv = env;
    return { kind: "ok", version: "1", updatedAt: new Date().toISOString() };
  }
  async getUserKey(): Promise<StoredValue | null> {
    return null;
  }
  async deleteUserKey(): Promise<boolean> {
    return false;
  }
  async listUserKeys(): Promise<never[]> {
    return [];
  }
  async appendCollection(): Promise<void> {}
  async getShared(): Promise<StoredValue | null> {
    return null;
  }
  async queryShared(_app: string, _q: unknown, env: Env) {
    this.lastEnv = env;
    return { rows: [] };
  }
  async listShared(): Promise<SharedKeyPage> {
    return { keys: [] };
  }
  async putShared(): Promise<PutResult> {
    return { kind: "ok", version: "1", updatedAt: new Date().toISOString() };
  }
  async close(): Promise<void> {}
}

function future(): Date {
  return new Date(Date.now() + 60_000);
}
function past(): Date {
  return new Date(Date.now() - 60_000);
}

function build(
  devTokens: FakeDevTokenStore,
  store: AppDataStore = new FakeAppDataStore(),
  llmProvider: LlmProvider | null = null,
) {
  const registry = new FakeRegistry([
    registryEntry({
      slug: "myapp",
      appId: APP_A,
      llm: llmProvider ? { models: ["claude-sonnet-5"], dollarsPerDay: 1 } : null,
      data: {
        user: true,
        collections: [],
        sharedRead: ["item"],
        sharedWrite: [],
        sharedReadPrefixes: [],
        sharedWritePrefixes: [],
      },
    }),
    registryEntry({
      slug: "otherapp",
      appId: APP_B,
      data: {
        user: true,
        collections: [],
        sharedRead: [],
        sharedWrite: [],
        sharedReadPrefixes: [],
        sharedWritePrefixes: [],
      },
    }),
  ]);
  const app: FastifyInstance = buildDevGateway({
    config: testDevGatewayConfig(),
    registry,
    devTokens,
    appData: store,
    usage: new FakeUsageStore(),
    llmProvider,
    egress: null,
    instructionKey: null,
    jobsForwarder: null,
    jobsCallbackBurns: null,
    portal: null,
  });
  return app;
}

function putUser(
  app: FastifyInstance,
  slug: string,
  opts: { token?: string; origin?: string } = {},
) {
  const headers: Record<string, string> = {};
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.origin) headers.origin = opts.origin;
  return app.inject({
    method: "PUT",
    url: `/${slug}/_api/data/user/foo`,
    headers,
    payload: { hello: "world" },
  });
}

describe("dev-gateway /health", () => {
  it("reports registry freshness on the same contract as the edge (ADR-0025)", async () => {
    const app = build(new FakeDevTokenStore());
    const res = await app.inject({ url: "/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      status: "ok",
      checks: [
        { name: "registry-projection", status: "ok" },
        // Local dev sends no forwarded header, so the trust-proxy check has
        // nothing measured yet — the same "not enough traffic" state the edge
        // reports on an idle install (ADR-0011).
        { name: "trust-proxy", status: "ok" },
      ],
    });
    await app.close();
  });

  it("carries the jobs_reachability check only when jobs servers are configured (ADR-0009)", async () => {
    // The getter stands in for the probe loop's snapshot (its state machine is
    // reachability.test.ts's subject); what this leg pins is the composition —
    // the check appears when the dep is wired, with its own name, and the
    // disabled build above reports no jobs dependency at all.
    const observed: JobsReachabilitySnapshot = {
      started: true,
      passes: 2,
      lastPassAt: new Date().toISOString(),
      lastOkPassAt: new Date().toISOString(),
      servers: [
        {
          server: "jobs",
          state: "unreachable",
          reported: null,
          lastReachableAt: null,
          unreachableSince: new Date().toISOString(),
          reason: "no_answer",
        },
      ],
    };
    const app: FastifyInstance = buildDevGateway({
      config: testDevGatewayConfig(),
      registry: new FakeRegistry([registryEntry({ slug: "myapp", appId: APP_A })]),
      devTokens: new FakeDevTokenStore(),
      appData: new FakeAppDataStore(),
      usage: new FakeUsageStore(),
      llmProvider: null,
      egress: null,
      instructionKey: null,
      jobsForwarder: null,
      jobsReachability: () => observed,
      jobsCallbackBurns: null,
      portal: null,
    });
    const res = await app.inject({ url: "/health" });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ status: string; checks?: HealthCheck[] }>();
    const check = body.checks?.find((c) => c.name === JOBS_REACHABILITY_CHECK);
    // One configured server, unreachable — the whole configured plane is
    // down, but the gateway still serves, so the check (and the roll-up)
    // degrade rather than error.
    expect(check?.status).toBe("degraded");
    expect(check?.detail).toMatch(/every configured jobs server is unreachable/);
    expect(body.status).toBe("degraded");
    await app.close();
  });

  it("degrades, still 200, when the dev tier's projection goes stale", async () => {
    const registry = new FakeRegistry([registryEntry({ slug: "myapp", appId: APP_A })]);
    registry.freshnessOverride = { staleForMs: 21 * 60_000, consecutiveLoadFailures: 21 };
    const app: FastifyInstance = buildDevGateway({
      config: testDevGatewayConfig(),
      registry,
      devTokens: new FakeDevTokenStore(),
      appData: new FakeAppDataStore(),
      usage: new FakeUsageStore(),
      llmProvider: null,
      egress: null,
      instructionKey: null,
      jobsForwarder: null,
      jobsCallbackBurns: null,
      portal: null,
    });
    const res = await app.inject({ url: "/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("error");
    await app.close();
  });

  it("degrades on the trust-proxy check after N forwarded requests the config refuses (ADR-0011)", async () => {
    const app: FastifyInstance = buildDevGateway({
      config: testDevGatewayConfig({ trustProxy: false }),
      registry: new FakeRegistry([registryEntry({ slug: "myapp", appId: APP_A })]),
      devTokens: new FakeDevTokenStore(),
      appData: new FakeAppDataStore(),
      usage: new FakeUsageStore(),
      llmProvider: null,
      egress: null,
      instructionKey: null,
      jobsForwarder: null,
      jobsCallbackBurns: null,
      portal: null,
    });
    await app.ready();
    for (let i = 0; i < TRUST_PROXY_WINDOW; i++) {
      await app.inject({ url: "/health", headers: { "x-forwarded-for": "203.0.113.7" } });
    }
    const res = await app.inject({ url: "/health" });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ checks?: HealthCheck[] }>();
    const check = body.checks?.find((c) => c.name === TRUST_PROXY_CHECK_NAME);
    expect(check?.status).toBe("degraded");
    expect(check?.detail).toContain("EDGE_TRUST_PROXY");
    await app.close();
  });
});

describe("dev-gateway DevTokenResolver", () => {
  it("admits a valid token from a registered origin and routes to env=dev", async () => {
    const tokens = new FakeDevTokenStore();
    const token = newDevToken();
    tokens.add(token, {
      appId: APP_A,
      developerOid: "dev@azx.io",
      origins: [GOOD_ORIGIN],
      expiresAt: future(),
      revokedAt: null,
    });
    const store = new EnvRecordingStore();
    const app = build(tokens, store);

    const res = await putUser(app, "myapp", { token, origin: GOOD_ORIGIN });
    expect(res.statusCode).toBe(200);
    // CORS reflected on the response…
    expect(res.headers["access-control-allow-origin"]).toBe(GOOD_ORIGIN);
    // …and the write landed in env=dev (the resolver's env threaded to the store).
    expect(store.lastEnv).toBe("dev");
    store.lastEnv = null;
    const query = await app.inject({
      method: "POST",
      url: "/myapp/_api/data/shared/query",
      headers: { authorization: "Bearer " + token, origin: GOOD_ORIGIN },
      payload: { keys: ["item"] },
    });
    expect(query.statusCode).toBe(200);
    expect(store.lastEnv).toBe("dev");
    await app.close();
  });

  it("rejects an unknown / revoked / expired token with 401 and no CORS", async () => {
    const tokens = new FakeDevTokenStore();
    const revoked = newDevToken();
    const expired = newDevToken();
    tokens.add(revoked, {
      appId: APP_A,
      developerOid: "d",
      origins: [GOOD_ORIGIN],
      expiresAt: future(),
      revokedAt: new Date(),
    });
    tokens.add(expired, {
      appId: APP_A,
      developerOid: "d",
      origins: [GOOD_ORIGIN],
      expiresAt: past(),
      revokedAt: null,
    });
    const app = build(tokens);
    for (const token of [newDevToken(), revoked, expired]) {
      const res = await putUser(app, "myapp", { token, origin: GOOD_ORIGIN });
      expect(res.statusCode).toBe(401);
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    }
    // No token at all → 401 too.
    expect((await putUser(app, "myapp", { origin: GOOD_ORIGIN })).statusCode).toBe(401);
    await app.close();
  });

  it("refuses a token bound to another app (403), even with a valid origin", async () => {
    const tokens = new FakeDevTokenStore();
    const token = newDevToken();
    tokens.add(token, {
      appId: APP_A,
      developerOid: "d",
      origins: [GOOD_ORIGIN],
      expiresAt: future(),
      revokedAt: null,
    });
    const app = build(tokens);
    // APP_A's token presented on APP_B's path → 403 (the token is app-bound).
    const res = await putUser(app, "otherapp", { token, origin: GOOD_ORIGIN });
    expect(res.statusCode).toBe(403);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    await app.close();
  });

  it("refuses an unregistered origin with 403 and emits no CORS reflection", async () => {
    const tokens = new FakeDevTokenStore();
    const token = newDevToken();
    tokens.add(token, {
      appId: APP_A,
      developerOid: "d",
      origins: [GOOD_ORIGIN],
      expiresAt: future(),
      revokedAt: null,
    });
    const app = build(tokens);
    const res = await putUser(app, "myapp", { token, origin: "https://evil.example" });
    expect(res.statusCode).toBe(403);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    await app.close();
  });

  it("never lets request input change the tier — env stays 'dev'", async () => {
    const tokens = new FakeDevTokenStore();
    const token = newDevToken();
    tokens.add(token, {
      appId: APP_A,
      developerOid: "d",
      origins: [GOOD_ORIGIN],
      expiresAt: future(),
      revokedAt: null,
    });
    const store = new EnvRecordingStore();
    const app = build(tokens, store);
    // A forged env hint on the request must be ignored.
    const res = await app.inject({
      method: "PUT",
      url: `/myapp/_api/data/user/foo?env=prod`,
      headers: { authorization: `Bearer ${token}`, origin: GOOD_ORIGIN, "x-helix-env": "prod" },
      payload: { x: 1 },
    });
    expect(res.statusCode).toBe(200);
    expect(store.lastEnv).toBe("dev");
    await app.close();
  });
});

describe("dev-gateway CORS preflight", () => {
  it("exposes ETag on data responses so the cross-origin CAS loop can read it", async () => {
    // ADR-0041 review finding 1: ETag is not CORS-safelisted — without an
    // expose header, `res.headers.get("etag")` is null in a Lovable-hosted
    // dev app even though the header is on the wire, and its shared-write
    // loop can never take the If-Match branch.
    const tokens = new FakeDevTokenStore();
    const token = newDevToken();
    tokens.add(token, {
      appId: APP_A,
      developerOid: "d",
      origins: [GOOD_ORIGIN],
      expiresAt: future(),
      revokedAt: null,
    });
    const store = new FakeAppDataStore();
    await store.putShared(APP_A, "k", { seeded: true }, "dev", { kind: "ifNoneMatch" });
    const registry = new FakeRegistry([
      registryEntry({
        slug: "myapp",
        appId: APP_A,
        data: {
          user: true,
          collections: [],
          sharedRead: ["k"],
          sharedWrite: [],
          sharedReadPrefixes: [],
          sharedWritePrefixes: [],
        },
      }),
    ]);
    const app: FastifyInstance = buildDevGateway({
      config: testDevGatewayConfig(),
      registry,
      devTokens: tokens,
      appData: store,
      usage: new FakeUsageStore(),
      llmProvider: null,
      egress: null,
      instructionKey: null,
      jobsForwarder: null,
      jobsCallbackBurns: null,
      portal: null,
    });

    const res = await app.inject({
      method: "GET",
      url: "/myapp/_api/data/shared/k",
      headers: { authorization: `Bearer ${token}`, origin: GOOD_ORIGIN },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers.etag).toBe('"1"');
    expect(res.headers["access-control-expose-headers"]).toBe("etag");

    // The no-reflection invariant extends to the expose header: an
    // unregistered origin gets nothing (the resolver never sets devCorsOrigin).
    const denied = await app.inject({
      method: "GET",
      url: "/myapp/_api/data/shared/k",
      headers: { authorization: `Bearer ${token}`, origin: "https://evil.example" },
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.headers["access-control-allow-origin"]).toBeUndefined();
    expect(denied.headers["access-control-expose-headers"]).toBeUndefined();
    await app.close();
  });

  it("reflects a registered origin and allows the Authorization header", async () => {
    const tokens = new FakeDevTokenStore();
    tokens.add(newDevToken(), {
      appId: APP_A,
      developerOid: "d",
      origins: [GOOD_ORIGIN],
      expiresAt: future(),
      revokedAt: null,
    });
    const app = build(tokens);
    const res = await app.inject({
      method: "OPTIONS",
      url: "/myapp/_api/data/user/foo",
      headers: { origin: GOOD_ORIGIN, "access-control-request-headers": "if-none-match" },
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe(GOOD_ORIGIN);
    // Advertises every verb the routes accept, incl. the fetch-proxy's PATCH.
    expect(String(res.headers["access-control-allow-methods"])).toMatch(/PATCH/);
    // Echoes the browser's requested headers (so conditional headers aren't blocked).
    expect(String(res.headers["access-control-allow-headers"])).toMatch(/if-none-match/i);
    await app.close();
  });

  it("rejects a preflight from an unregistered origin with no CORS", async () => {
    const tokens = new FakeDevTokenStore();
    tokens.add(newDevToken(), {
      appId: APP_A,
      developerOid: "d",
      origins: [GOOD_ORIGIN],
      expiresAt: future(),
      revokedAt: null,
    });
    const app = build(tokens);
    const res = await app.inject({
      method: "OPTIONS",
      url: "/myapp/_api/data/user/foo",
      headers: { origin: "https://evil.example" },
    });
    expect(res.statusCode).toBe(403);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    await app.close();
  });
});

/**
 * The delegated mint on the dev tier. The dev gateway reuses the
 * edge's fetch handler unchanged, so a provider-bound origin mints a delegated
 * instruction there too — and the caller kind it must carry is the
 * dev token's `dev` (dev-tier delegation keys to the developer identity).
 * A capturing egress fake stands in for the mechanism plane, the same seam
 * `fetch.test.ts` uses on the prod path.
 */
describe("dev-gateway delegated fetch minting", () => {
  const INSTRUCTION_SECRET = randomBytes(32);
  const instructionKey = deriveInstructionKey(INSTRUCTION_SECRET);

  /** Captures forwarded instructions; answers a clean proxied 200. */
  class CapturingEgress implements EgressProvider {
    readonly calls: EgressRequest[] = [];
    async proxy(req: EgressRequest): Promise<EgressResponse> {
      this.calls.push(req);
      return {
        status: 200,
        headers: { "content-type": "application/json" },
        body: Readable.from([Buffer.from("{}")]),
        outcome: "ok",
      };
    }
    async close(): Promise<void> {}
  }

  async function decode(token: string): Promise<JWTPayload> {
    const { payload } = await jwtVerify(token, instructionKey, { typ: INSTRUCTION_JWT_TYP });
    return payload;
  }

  function buildDelegated(tokens: FakeDevTokenStore) {
    const egress = new CapturingEgress();
    const usage = new FakeUsageStore();
    const app: FastifyInstance = buildDevGateway({
      config: testDevGatewayConfig(),
      registry: new FakeRegistry([
        registryEntry({
          slug: "myapp",
          appId: APP_A,
          fetch: {
            connections: new Map<string, ProxiedOriginCredential>([
              [
                "https://api.github.com",
                { kind: "provider", provider: "github-app", required: false },
              ],
            ]),
            requestsPerDay: null,
            shim: false,
          },
        }),
      ]),
      devTokens: tokens,
      appData: new FakeAppDataStore(),
      usage,
      llmProvider: null,
      egress,
      instructionKey,
      jobsForwarder: null,
      jobsCallbackBurns: null,
      portal: null,
    });
    return { app, egress, usage };
  }

  it("stamps the dev caller's kind and the provider ref into the instruction", async () => {
    const tokens = new FakeDevTokenStore();
    const token = newDevToken();
    tokens.add(token, {
      appId: APP_A,
      developerOid: "oid-developer",
      origins: [GOOD_ORIGIN],
      expiresAt: future(),
      revokedAt: null,
    });
    const { app, egress, usage } = buildDelegated(tokens);
    const res = await app.inject({
      method: "GET",
      url: "/myapp/_api/fetch/https://api.github.com/users/octocat",
      headers: { authorization: `Bearer ${token}`, origin: GOOD_ORIGIN },
    });
    expect(res.statusCode).toBe(200);
    const claims = await decode(egress.calls[0]!.instruction);
    expect(claims.provider).toBe("github-app");
    expect(claims.connection).toBeUndefined();
    // The dev token's developer identity is kind `dev` — attested, never
    // inferred — and the instruction is env-partitioned to `dev`.
    expect(claims.userKind).toBe("dev");
    expect(claims.userOid).toBe("oid-developer");
    expect(claims.env).toBe("dev");
    expect(usage.records).toContainEqual(
      expect.objectContaining({
        capability: "fetch",
        outcome: "ok",
        userKind: "dev",
      }),
    );
    await app.close();
  });
});

describe("dev-gateway function calls", () => {
  it.each(["llm/chat", "openai/v1/chat/completions"])(
    "streams a tool-only response with CORS on %s",
    async (path) => {
      const tokens = new FakeDevTokenStore();
      const token = newDevToken();
      tokens.add(token, {
        appId: APP_A,
        developerOid: "dev@example.test",
        origins: [GOOD_ORIGIN],
        expiresAt: future(),
        revokedAt: null,
      });
      const app = build(tokens, undefined, {
        async *stream(req, opts) {
          expect(opts.env).toBe("dev");
          expect(req.tools).toEqual([{ name: "weather" }]);
          yield {
            type: "tool_delta",
            delta: { index: 0, id: "c", name: "weather", arguments: "{}" },
          };
          yield {
            type: "done",
            stopReason: "tool_use",
            usage: {
              inputTokens: 3,
              outputTokens: 4,
              cacheCreationInputTokens: 0,
              cacheReadInputTokens: 0,
            },
          };
        },
        async close() {},
      });
      const native = path === "llm/chat";
      const fn = { name: "weather" };
      const res = await app.inject({
        method: "POST",
        url: "/myapp/_api/" + path,
        headers: { origin: GOOD_ORIGIN, authorization: "Bearer " + token },
        payload: {
          model: "claude-sonnet-5",
          stream: true,
          messages: [{ role: "user", content: "Weather?" }],
          tools: [native ? fn : { type: "function", function: fn }],
        },
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers["access-control-allow-origin"]).toBe(GOOD_ORIGIN);
      expect(res.body).toContain(native ? "event: tool_delta" : '"tool_calls":[');
      expect(res.body).toContain(
        native ? '"stopReason":"tool_use"' : '"finish_reason":"tool_calls"',
      );
      await app.close();
    },
  );
});
