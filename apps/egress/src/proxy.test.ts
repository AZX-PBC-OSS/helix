import { randomBytes, randomUUID } from "node:crypto";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { SignJWT } from "jose";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { startRecordingTelemetry, type RecordingTelemetry } from "@azx-pbc/telemetry/testing";
import {
  INSTRUCTION_AUDIENCE,
  INSTRUCTION_HEADER,
  INSTRUCTION_JWT_TYP,
  METHOD_HEADER,
  OUTCOME_HEADER,
  TARGET_HEADER,
} from "@azx-pbc/shared";
import { buildApp } from "./app.js";
import type { EgressConfig } from "./config.js";
import { signTimestamp } from "./hmac.js";
import { deriveInstructionKey } from "./instruction.js";
import type { ResolvedConnection, SecretResolver } from "./secrets.js";

const secret = randomBytes(32);
const key = deriveInstructionKey(secret);

// Real in-memory span/metric providers, so the outcome-label assertions below
// pin what the *span* says — the thing alerting reads — not just the header.
let recording: RecordingTelemetry;

// An upstream that echoes what it received, so we can assert injection + method.
let upstream: Server;
let origin: string;
beforeAll(async () => {
  recording = startRecordingTelemetry();
  upstream = createServer((req, res) => {
    if (req.url?.startsWith("/service-oauth")) {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const denied = req.url!.includes("permission");
        const old = req.headers.authorization === "Bearer old-token";
        res.statusCode = denied ? 403 : old ? 401 : 200;
        if (old && !req.url!.includes("bare"))
          res.setHeader("www-authenticate", 'Bearer error="invalid_token"');
        res.end(
          JSON.stringify({ received: Buffer.concat(chunks).toString(), success: !old && !denied }),
        );
      });
      return;
    }
    // A throttling route: egress must label the proxied 429 so alerting on
    // `helix.outcome` can distinguish a vendor throttle from a clean pass.
    if (req.url === "/throttle") {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "30" });
      res.end(JSON.stringify({ error: { code: "429", message: "Rate limit exceeded" } }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          method: req.method,
          path: req.url,
          authorization: req.headers["authorization"] ?? null,
          host: req.headers["host"] ?? null,
          cookie: req.headers["cookie"] ?? null,
          xDate: req.headers["x-date"] ?? null,
          idempotencyKey: req.headers["idempotency-key"] ?? null,
          // Echo the received body so tests can assert it transited intact.
          received: Buffer.concat(chunks).toString("utf8"),
        }),
      );
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
});
afterEach(() => recording.reset());
afterAll(async () => {
  await recording.restore();
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
});

/** The private half of the hmac fixture pair — also the needle for leak assertions. */
const HMAC_PRIVATE = "ghp_LIVEPRIVATEKEY_abcdefghijklmnop";
const HMAC_BLOB = JSON.stringify({ credential: "pub-abc", key: HMAC_PRIVATE });
const HMAC_RECIPE = {
  kind: "hmac-timestamp",
  timestampHeader: "x-date",
  authHeader: "authorization",
  template: "Credential={credential},Signature={signature}",
} as const;

const fakeResolver: SecretResolver = {
  resolve: async (_appId, connection): Promise<ResolvedConnection | null> => {
    switch (connection) {
      case "gh":
        return { value: "ghp_secret", injection: { kind: "header-bearer" } };
      case "hmac":
        return { value: HMAC_BLOB, injection: HMAC_RECIPE };
      // A recipe⇄material mismatch: the recipe wants a blob, the material is a
      // bare token. The portal now refuses this at write time, but rows predating
      // that check exist, so the read path must fail closed and opaquely.
      case "hmac-bad":
        return { value: HMAC_PRIVATE, injection: HMAC_RECIPE };
      default:
        return null;
    }
  },
  close: async () => {},
};

function makeApp(
  allowPrivate: boolean,
  resolver: SecretResolver | null = fakeResolver,
  logs?: string[],
) {
  const config = {
    limits: { maxBodyBytes: 1024 * 1024, timeoutMs: 5000 },
    allowPrivate,
    // Loopback echo upstreams are http; open the cleartext-injection seam so
    // these functional tests exercise injection without TLS (the prod guard and
    // its refusal path are covered in adversarial.test.ts — issue #11).
    allowInsecureConnection: true,
  } as EgressConfig;
  // No burn store here: these functional tests each mint a fresh (unique jti)
  // instruction, so replay protection is irrelevant; it's covered on its own in
  // adversarial.test.ts.
  return buildApp(
    { config, resolver, instructionKey: key, burnStore: null },
    logs
      ? {
          stream: {
            write: (line: string) => {
              logs.push(line);
            },
          },
        }
      : undefined,
  );
}

async function mint(claims: {
  method?: string;
  path?: string;
  query?: string;
  origin: string;
  connection?: string;
  appId?: string;
}): Promise<string> {
  // Unique requestId per call so a shared burn store (where wired) wouldn't
  // reject the second mint as a replay.
  const requestId = randomUUID();
  const jwt = new SignJWT({
    appId: claims.appId ?? "app-1",
    userOid: "user-1",
    capability: "fetch",
    origin: claims.origin,
    method: claims.method ?? "GET",
    path: claims.path ?? "/",
    query: claims.query ?? "",
    requestId,
    ...(claims.connection ? { connection: claims.connection } : {}),
  })
    .setProtectedHeader({ alg: "HS256", typ: INSTRUCTION_JWT_TYP })
    .setJti(requestId)
    .setAudience(INSTRUCTION_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("30s");
  return jwt.sign(key);
}

/** Reject into the test's teardown path instead of relying on Vitest's timeout. */
async function within<T>(work: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), 2_000);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

describe("egress error logs", () => {
  it("keeps credential fragments out of the unhandled-error response and log", async () => {
    const logs: string[] = [];
    const app = makeApp(false, null, logs);
    const fragment = "KEYFRAG";
    app.get("/throw", async () => JSON.parse(fragment));
    try {
      // Ensure the fixture actually exercises a parser message containing the input.
      expect(() => JSON.parse(fragment)).toThrow(fragment);
      const reply = await app.inject({ method: "GET", url: "/throw" });
      expect(reply.statusCode).toBe(500);
      expect(reply.json()).toEqual({ code: "upstream_error", message: "egress request failed" });
      expect(logs.join("")).not.toContain(fragment);
      const event = logs
        .map((line) => JSON.parse(line))
        .find((line) => line.event === "egress.unhandled_error");
      expect(event).toMatchObject({
        level: 50,
        reqId: expect.any(String),
        msg: "unhandled error in egress",
      });
      expect(event.err.type).toBe("SyntaxError");
      expect(event.err).not.toHaveProperty("stack");
      expect(event.err).not.toHaveProperty("message");
    } finally {
      await app.close();
    }
  });

  it("keeps bounded diagnostics on root and child logger error paths", async () => {
    const logs: string[] = [];
    const app = makeApp(false, null, logs);
    const marker = "PRIVATE_FIXTURE";
    const err = Object.assign(
      new TypeError(marker + "\n    at /apps/egress/src/proxy.ts:99:1", {
        cause: new Error(marker),
      }),
      { code: "ECONNRESET", detail: marker },
    );
    err.stack = [
      err.toString(),
      `    at ${marker} (file:///apps/egress/src/proxy.ts:40:8)`,
      `    at file:///apps/egress/src/${marker}.ts:1:2`,
      `    at https://example.test/code.js?token=${marker}:1:3`,
      "    at /app/packages/secret-store/src/keyvault.ts:12:3",
      "    at /app/apps/egress/src/exchange.ts:21:9",
      "    at /app/apps/egress/src/server.ts:17:1",
    ].join("\n");
    const expected = {
      type: "TypeError",
      code: "ECONNRESET",
      frames: [
        "apps/egress/src/proxy.ts:40:8",
        "packages/secret-store/src/keyvault.ts:12:3",
        "apps/egress/src/exchange.ts:21:9",
      ],
    };
    try {
      app.log.error(err);
      const child = app.log.child({ pool: "secrets" });
      child.warn({ err });
      child.error({ err }, err.message);
      child.error(
        { err: Object.assign(new Error(marker), { code: marker }), vaultCode: marker },
        "connection secret resolution failed",
      );
      child.warn(
        { err: { message: marker, cause: marker }, vaultCode: "SecretNotFound" },
        "vault request failed",
      );
      expect(logs.join("")).not.toContain(marker);
      const lines = logs.map((line) => JSON.parse(line));
      expect(lines).toHaveLength(5);
      for (const line of lines.slice(0, 3)) {
        expect(line.err).toEqual(expected);
        expect(line.msg).toBe("egress error");
      }
      expect(lines[3].err).toEqual({ type: "Error" });
      expect(lines[3]).not.toHaveProperty("vaultCode");
      expect(lines[4]).toMatchObject({ err: { type: "Unknown" }, vaultCode: "SecretNotFound" });
    } finally {
      await app.close();
    }
  });
});

describe("egress /proxy", () => {
  it("proxies a keyless GET and streams the upstream body back", async () => {
    const app = makeApp(true);
    const token = await mint({ origin, path: "/echo", method: "GET" });
    const res = await app.inject({
      method: "POST",
      url: "/proxy",
      headers: {
        [INSTRUCTION_HEADER]: token,
        [TARGET_HEADER]: `${origin}/echo`,
        [METHOD_HEADER]: "GET",
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers[OUTCOME_HEADER]).toBe("ok");
    const body = res.json();
    expect(body.method).toBe("GET");
    expect(body.path).toBe("/echo");
    expect(body.authorization).toBeNull(); // keyless: nothing injected
    await app.close();
  });

  it.each(["idempotency-key", "Idempotency-Key"])(
    "forwards the app's %s header to the upstream and keeps credential headers out",
    async (headerName) => {
      // Fastify and Node lowercase header names, and the shared safelist matches
      // the lowercased key, so either spelling reaches the upstream unchanged.
      const app = makeApp(true);
      try {
        const token = await mint({ origin, path: "/echo", method: "POST" });
        const res = await app.inject({
          method: "POST",
          url: "/proxy",
          headers: {
            [INSTRUCTION_HEADER]: token,
            [TARGET_HEADER]: `${origin}/echo`,
            [METHOD_HEADER]: "POST",
            [headerName]: "retry-1",
            "content-type": "application/json",
            cookie: "__Host-session=live-session",
            authorization: "Bearer app-supplied",
          },
          payload: JSON.stringify({ create: true }),
        });
        expect(res.statusCode).toBe(200);
        expect(res.headers[OUTCOME_HEADER]).toBe("ok");
        const body = res.json();
        expect(body.idempotencyKey).toBe("retry-1");
        expect(body.cookie).toBeNull();
        expect(body.authorization).toBeNull();
      } finally {
        await app.close();
      }
    },
  );

  it("labels a proxied upstream 429 as upstream_throttled and forwards retry-after", async () => {
    const app = makeApp(true);
    const token = await mint({
      origin,
      path: "/throttle",
      method: "GET",
    });
    const res = await app.inject({
      method: "POST",
      url: "/proxy",
      headers: {
        [INSTRUCTION_HEADER]: token,
        [TARGET_HEADER]: `${origin}/throttle`,
        [METHOD_HEADER]: "GET",
      },
    });
    // The 429 is proxied verbatim — egress does not decide it's a failure — but
    // the outcome label distinguishes it from a clean pass, and the vendor's
    // retry-after (not blocklisted) survives to the caller.
    expect(res.statusCode).toBe(429);
    expect(res.headers[OUTCOME_HEADER]).toBe("upstream_throttled");
    expect(res.headers["retry-after"]).toBe("30");

    // The span agrees with the header — this is what alerting reads. Previously
    // a real vendor throttle presented as `outcome: "ok"` + the status buried in
    // `helix.upstream.status`, and anything keyed on outcome missed it entirely.
    // Span status stays UNSET: a 429 from the vendor is not egress failing.
    const spans = recording.spans();
    expect(spans).toHaveLength(1);
    expect(spans[0]?.attributes["helix.outcome"]).toBe("upstream_throttled");
    expect(spans[0]?.attributes["helix.upstream.status"]).toBe(429);
    expect(spans[0]?.status.code).toBe(0); // UNSET
    await app.close();
  });

  it("injects a connection secret server-side (app never sent it)", async () => {
    const app = makeApp(true);
    const token = await mint({
      origin,
      connection: "gh",
      path: "/",
      method: "GET",
    });
    const res = await app.inject({
      method: "POST",
      url: "/proxy",
      headers: {
        [INSTRUCTION_HEADER]: token,
        [TARGET_HEADER]: `${origin}/`,
        [METHOD_HEADER]: "GET",
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().authorization).toBe("Bearer ghp_secret");
    await app.close();
  });

  it("derives an hmac-timestamp credential the app never computed", async () => {
    const app = makeApp(true);
    const token = await mint({
      origin,
      connection: "hmac",
      path: "/",
      method: "GET",
    });
    const before = Date.now();
    const res = await app.inject({
      method: "POST",
      url: "/proxy",
      headers: {
        [INSTRUCTION_HEADER]: token,
        [TARGET_HEADER]: `${origin}/`,
        [METHOD_HEADER]: "GET",
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.authorization).toMatch(/^Credential=pub-abc,Signature=[0-9a-f]{64}$/);
    // The timestamp went out as a real, current ISO instant.
    const sent = Date.parse(body.xDate);
    expect(sent).toBeGreaterThanOrEqual(before - 1000);
    expect(sent).toBeLessThanOrEqual(Date.now() + 1000);
    // Neither the private key nor the raw blob transited to the upstream.
    expect(res.payload).not.toContain(HMAC_PRIVATE);
    expect(res.payload).not.toContain('"key"');
    await app.close();
  });

  /**
   * The end-to-end binding test: recompute the signature over the timestamp the
   * upstream actually received. It fails if the two headers ever come from
   * different clock readings, or if the transmitted timestamp format diverges from
   * the signed one — a class of bug that authenticates locally and 401s in prod.
   */
  it("signs exactly the timestamp it transmits", async () => {
    const app = makeApp(true);
    const token = await mint({
      origin,
      connection: "hmac",
      path: "/",
      method: "GET",
    });
    const res = await app.inject({
      method: "POST",
      url: "/proxy",
      headers: {
        [INSTRUCTION_HEADER]: token,
        [TARGET_HEADER]: `${origin}/`,
        [METHOD_HEADER]: "GET",
      },
    });
    const body = res.json();
    const signature = /Signature=([0-9a-f]{64})$/.exec(body.authorization)?.[1];
    expect(signature).toBe(signTimestamp(HMAC_PRIVATE, body.xDate));
    await app.close();
  });

  it("refuses material that does not fit its recipe, opaquely", async () => {
    const app = makeApp(true);
    const token = await mint({
      origin,
      connection: "hmac-bad",
      path: "/",
      method: "GET",
    });
    const res = await app.inject({
      method: "POST",
      url: "/proxy",
      headers: {
        [INSTRUCTION_HEADER]: token,
        [TARGET_HEADER]: `${origin}/`,
        [METHOD_HEADER]: "GET",
      },
    });
    // Indistinguishable from a vault failure: an app must not learn *why*.
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({
      code: "upstream_error",
      message: "connection secret unavailable",
    });
    // V8 embeds a ~10-character prefix of its input in a JSON.parse message. That
    // input is the private key here, so pin its absence explicitly rather than
    // trusting the full-string check alone.
    expect(res.payload).not.toContain(HMAC_PRIVATE);
    expect(res.payload).not.toContain(HMAC_PRIVATE.slice(0, 10));
    await app.close();
  });

  it("forwards a JSON POST body intact (not consumed by a content-type parser)", async () => {
    // Regression: Fastify's built-in application/json parser must not drain
    // req.raw before the handler re-streams it (the LLM path is always JSON).
    const app = makeApp(true);
    const token = await mint({
      origin,
      path: "/v1/messages",
      method: "POST",
    });
    const payload = JSON.stringify({ model: "claude-opus-4-8", messages: [{ role: "user" }] });
    const res = await app.inject({
      method: "POST",
      url: "/proxy",
      headers: {
        [INSTRUCTION_HEADER]: token,
        [TARGET_HEADER]: `${origin}/v1/messages`,
        [METHOD_HEADER]: "POST",
        "content-type": "application/json",
      },
      payload,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.method).toBe("POST");
    expect(body.received).toBe(payload); // body transited byte-for-byte
    await app.close();
  });

  it("refuses a connection the app was not granted", async () => {
    const app = makeApp(true);
    const token = await mint({
      origin,
      connection: "nope",
      path: "/",
      method: "GET",
    });
    const res = await app.inject({
      method: "POST",
      url: "/proxy",
      headers: {
        [INSTRUCTION_HEADER]: token,
        [TARGET_HEADER]: `${origin}/`,
        [METHOD_HEADER]: "GET",
      },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe("forbidden");
    await app.close();
  });

  /**
   * Authority validation (bug-class ledger: secret-bearing requests to URLs
   * without authority validation). `URL.origin` ignores userinfo, so the origin
   * binding above cannot see `user:pass@` — and undici silently dials such a
   * URL rather than refusing it, normalizing credentials into an outbound call
   * they were never meant to carry. Credentials live in the connection store,
   * never the target; refuse instead of normalizing.
   */
  it("refuses a target carrying userinfo credentials", async () => {
    const app = makeApp(true);
    const token = await mint({
      origin,
      path: new URL(`${origin.replace("http://", "http://user:pass@")}/echo`).pathname,
      method: "GET",
    });
    const res = await app.inject({
      method: "POST",
      url: "/proxy",
      headers: {
        [INSTRUCTION_HEADER]: token,
        // Same origin as the instruction — only the userinfo differs, which is
        // exactly the component the origin check cannot see.
        [TARGET_HEADER]: `${origin.replace("http://", "http://user:pass@")}/echo`,
        [METHOD_HEADER]: "GET",
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("bad_target");
    await app.close();
  });

  /**
   * Header injection (bug-class ledger): a connection secret is configured
   * material, but a value carrying CR/LF must never be able to smuggle extra
   * headers into the outbound request. undici refuses such header values, the
   * throw is contained to the opaque 502, and nothing reaches the upstream.
   */
  it("contains a connection secret carrying control characters", async () => {
    const app = makeApp(true, {
      resolve: async () => ({
        value: "leak\r\nX-Evil: injected",
        injection: { kind: "header-bearer" } as const,
      }),
      close: async () => {},
    });
    const token = await mint({
      origin,
      connection: "gh",
      path: "/echo",
      method: "GET",
    });
    const res = await app.inject({
      method: "POST",
      url: "/proxy",
      headers: {
        [INSTRUCTION_HEADER]: token,
        [TARGET_HEADER]: `${origin}/echo`,
        [METHOD_HEADER]: "GET",
      },
    });
    expect(res.statusCode).toBe(502);
    expect(res.headers[OUTCOME_HEADER]).toBe("error");
    // The echo upstream answers only if the poisoned request actually went out;
    // the opaque 502 means it never did.
    expect(res.payload).not.toContain("injected");
    await app.close();
  });

  it("rejects a forged/absent instruction", async () => {
    const app = makeApp(true);
    const missing = await app.inject({
      method: "POST",
      url: "/proxy",
      headers: { [TARGET_HEADER]: `${origin}/` },
    });
    expect(missing.statusCode).toBe(400);

    const forged = await app.inject({
      method: "POST",
      url: "/proxy",
      headers: { [INSTRUCTION_HEADER]: "not.a.jwt", [TARGET_HEADER]: `${origin}/` },
    });
    expect(forged.statusCode).toBe(401);
    await app.close();
  });

  it("rejects a target whose origin does not match the instruction", async () => {
    const app = makeApp(true);
    const token = await mint({
      origin: "https://api.elsewhere.com",
      path: "/",
      method: "GET",
    });
    const res = await app.inject({
      method: "POST",
      url: "/proxy",
      headers: { [INSTRUCTION_HEADER]: token, [TARGET_HEADER]: `${origin}/` },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe("forbidden");
    await app.close();
  });

  it("blocks a loopback target when private ranges are not allowed (SSRF)", async () => {
    const app = makeApp(false); // prod posture
    const token = await mint({ origin, path: "/", method: "GET" });
    const res = await app.inject({
      method: "POST",
      url: "/proxy",
      headers: { [INSTRUCTION_HEADER]: token, [TARGET_HEADER]: `${origin}/` },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe("blocked");
    await app.close();
  });
});

describe("egress /proxy — connection pooling (ADR-0005 perf note)", () => {
  // The validate-and-pin moved into a shared dispatcher's connector, so repeated
  // calls to the same origin must reuse keep-alive sockets instead of paying a
  // fresh TCP+TLS handshake per call (the old per-request `Agent`). Guards against
  // a regression back to per-request dispatchers.
  it("reuses keep-alive sockets across requests to the same origin", async () => {
    let connections = 0;
    const server = createServer((_req, res) => res.end("ok"));
    server.on("connection", () => void connections++);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const localOrigin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const app = makeApp(true);
    const requests = 6;
    for (let i = 0; i < requests; i++) {
      const res = await app.inject({
        method: "POST",
        url: "/proxy",
        headers: {
          [INSTRUCTION_HEADER]: await mint({
            origin: localOrigin,
            path: new URL(`${localOrigin}/`).pathname,
            method: "GET",
          }),
          [TARGET_HEADER]: `${localOrigin}/`,
          [METHOD_HEADER]: "GET",
        },
      });
      expect(res.statusCode).toBe(200);
    }

    // Per-request Agents would open one TCP connection per request; a shared,
    // pooled dispatcher opens far fewer (typically one).
    expect(connections).toBeLessThan(requests);

    await app.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
});

describe("egress /proxy — the caller hanging up", () => {
  it("aborts an upstream request that has not answered when the caller closes", async () => {
    // An upstream that accepts the request and never sends headers.
    let arrived: () => void = () => {};
    const requestArrived = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    let upstreamClosed: () => void = () => {};
    const upstreamSocketClosed = new Promise<void>((resolve) => {
      upstreamClosed = resolve;
    });
    const hung = createServer((req) => {
      req.socket.once("close", () => upstreamClosed());
      arrived();
    });
    await new Promise<void>((resolve) => hung.listen(0, "127.0.0.1", resolve));
    const hungOrigin = `http://127.0.0.1:${(hung.address() as AddressInfo).port}`;

    // A long dispatcher timeout: only the caller's hang-up can end this request
    // inside the test's bound.
    const app = buildApp({
      config: {
        limits: { maxBodyBytes: 1024 * 1024, timeoutMs: 120_000 },
        allowPrivate: true,
        allowInsecureConnection: true,
      } as EgressConfig,
      resolver: null,
      instructionKey: key,
      burnStore: null,
    });
    const address = await app.listen({ port: 0, host: "127.0.0.1" });

    const caller = new AbortController();
    const pending = fetch(`${address}/proxy`, {
      method: "POST",
      headers: {
        [INSTRUCTION_HEADER]: await mint({
          origin: hungOrigin,
          path: "/hang",
          method: "GET",
        }),
        [TARGET_HEADER]: `${hungOrigin}/hang`,
        [METHOD_HEADER]: "GET",
      },
      signal: caller.signal,
    }).catch(() => null);
    await requestArrived;
    caller.abort();
    expect(await pending).toBeNull();

    const closedInTime = await Promise.race([
      upstreamSocketClosed.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5_000)),
    ]);
    expect(closedInTime, "the upstream socket closed after the caller hung up").toBe(true);

    // The span names the hang-up rather than an upstream failure or a 200.
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    const span = recording.spans().find((s) => s.attributes["helix.outcome"] !== undefined);
    expect(span?.attributes["helix.outcome"]).toBe("caller_gone");
    expect(span?.attributes["helix.client_disconnected"]).toBe(true);
    expect(span?.status.code).toBe(0); // UNSET

    await app.close();
    await new Promise<void>((resolve) => hung.close(() => resolve()));
  });
});

describe("egress /proxy: streaming text/event-stream", () => {
  it("streams chunks incrementally and forwards the upstream cache header, then closes the upstream when the caller disconnects mid-stream", async () => {
    let releaseSecond: (() => void) | null = null;
    let upstreamClosedFlag = false;
    let upstreamClosed: () => void = () => {};
    const closed = new Promise<void>((resolve) => {
      upstreamClosed = resolve;
    });
    const server = createServer((req, res) => {
      if (req.url !== "/events") {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "public, max-age=600",
        "x-accel-buffering": "no",
      });
      res.write("data: first\n\n");
      releaseSecond = () => res.write("data: second\n\n");
      res.once("close", () => {
        upstreamClosedFlag = true;
        upstreamClosed();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const eventsOrigin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const caller = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let app: ReturnType<typeof buildApp> | null = null;
    try {
      // A long dispatcher timeout so only the caller's mid-stream disconnect
      // can close the upstream inside this test's bound.
      app = buildApp({
        config: {
          limits: { maxBodyBytes: 1024 * 1024, timeoutMs: 120_000 },
          allowPrivate: true,
          allowInsecureConnection: true,
        } as EgressConfig,
        resolver: fakeResolver,
        instructionKey: key,
        burnStore: null,
      });
      const address = await app.listen({ port: 0, host: "127.0.0.1" });
      const response = await within(
        fetch(`${address}/proxy`, {
          method: "POST",
          headers: {
            [INSTRUCTION_HEADER]: await mint({
              origin: eventsOrigin,
              path: "/events",
              method: "GET",
            }),
            [TARGET_HEADER]: `${eventsOrigin}/events`,
            [METHOD_HEADER]: "GET",
          },
          signal: caller.signal,
        }),
        "the proxy response headers",
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("text/event-stream");
      // Egress forwards upstream cache headers unchanged; the edge forces no-store.
      expect(response.headers.get("cache-control")).toBe("public, max-age=600");

      reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let seen = "";
      const readUntil = async (marker: string): Promise<void> => {
        while (!seen.includes(marker)) {
          const { done, value } = await within(
            reader!.read(),
            `the response chunk containing ${marker}`,
          );
          if (done) throw new Error(`response stream ended before ${marker}`);
          seen += decoder.decode(value, { stream: true });
        }
      };

      await readUntil("data: first");
      expect(releaseSecond).not.toBeNull();
      releaseSecond!();
      await readUntil("data: second");
      // Both events arrived while the upstream response is still open.
      expect(upstreamClosedFlag).toBe(false);

      // The app-author API documented for Fetch Streams: cancelling the
      // reader must disconnect the caller just like aborting the fetch.
      await within(reader.cancel(), "the reader to cancel");
      await within(closed, "the upstream response to close after the caller hung up");
    } finally {
      if (reader) {
        await within(reader.cancel(), "reader cancellation during teardown").catch(() => undefined);
      }
      caller.abort();
      app?.server.closeAllConnections();
      // The egress dispatcher also waits for active upstream responses on
      // close. Disconnect both ends before awaiting either graceful close.
      server.closeAllConnections();
      try {
        if (app) await app.close();
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  });
});

describe("service-account proxy recovery", () => {
  function serviceResolver(recovered = false, granted = true) {
    const reject = vi.fn(async () => {});
    const recover = vi.fn(
      async (): Promise<ResolvedConnection | null> =>
        granted
          ? {
              value: "new-token",
              injection: { kind: "header-bearer" },
              oauth: {
                generation: 2,
                recovered: true,
                replaySafePostPaths: [],
                recover: async () => null,
                reject: async () => {},
              },
            }
          : null,
    );
    const resolver: SecretResolver = {
      close: async () => {},
      resolve: async () => ({
        value: "old-token",
        injection: { kind: "header-bearer" },
        oauth: {
          generation: 1,
          recovered,
          replaySafePostPaths: ["/service-oauth/read"],
          recover,
          reject,
        },
      }),
    };
    return { resolver, recover, reject };
  }
  it.each(["/service-oauth/bare", "/service-oauth/challenge"])(
    "recovers a rejected GET once at %s",
    async (path) => {
      const fixture = serviceResolver();
      const app = makeApp(true, fixture.resolver);
      try {
        const response = await app.inject({
          method: "GET",
          url: "/proxy",
          headers: {
            [INSTRUCTION_HEADER]: await mint({
              origin,
              connection: "service",
              path: new URL(`${origin}${path}`).pathname,
              method: "GET",
            }),
            [TARGET_HEADER]: `${origin}${path}`,
          },
        });
        expect(response.statusCode).toBe(200);
        expect(fixture.recover).toHaveBeenCalledTimes(1);
        expect(fixture.reject).toHaveBeenCalledTimes(1);
      } finally {
        await app.close();
      }
    },
  );
  it("replays the bounded body of an explicitly approved read-only POST", async () => {
    const fixture = serviceResolver();
    const app = makeApp(true, fixture.resolver);
    try {
      const response = await app.inject({
        method: "POST",
        url: "/proxy",
        payload: '{"query":"read"}',
        headers: {
          "content-type": "application/json",
          [METHOD_HEADER]: "POST",
          [INSTRUCTION_HEADER]: await mint({
            origin,
            connection: "service",
            path: "/service-oauth/read",
            method: "POST",
          }),
          [TARGET_HEADER]: `${origin}/service-oauth/read`,
        },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().received).toBe('{"query":"read"}');
      expect(fixture.recover).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });
  it.each(["write", "permission"])("does not replay a %s", async (path) => {
    const fixture = serviceResolver();
    const app = makeApp(true, fixture.resolver);
    try {
      const response = await app.inject({
        method: "POST",
        url: "/proxy",
        payload: "data",
        headers: {
          "content-type": "text/plain",
          [METHOD_HEADER]: "POST",
          [INSTRUCTION_HEADER]: await mint({
            origin,
            connection: "service",
            path: new URL(`${origin}/service-oauth/${path}`).pathname,
            method: "POST",
          }),
          [TARGET_HEADER]: `${origin}/service-oauth/${path}`,
        },
      });
      expect(response.statusCode).toBe(path === "permission" ? 403 : 401);
      expect(fixture.recover).not.toHaveBeenCalled();
      if (path === "permission") expect(fixture.reject).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
  it("does not restart the ladder after this operation already recovered", async () => {
    const fixture = serviceResolver(true);
    const app = makeApp(true, fixture.resolver);
    try {
      const response = await app.inject({
        method: "GET",
        url: "/proxy",
        headers: {
          [INSTRUCTION_HEADER]: await mint({
            origin,
            connection: "service",
            path: "/service-oauth/read",
            method: "GET",
          }),
          [TARGET_HEADER]: `${origin}/service-oauth/read`,
        },
      });
      expect(response.statusCode).toBe(401);
      expect(fixture.recover).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
  it("stops before replay when the grant was revoked during recovery", async () => {
    const fixture = serviceResolver(false, false);
    const app = makeApp(true, fixture.resolver);
    try {
      const response = await app.inject({
        method: "GET",
        url: "/proxy",
        headers: {
          [INSTRUCTION_HEADER]: await mint({
            origin,
            connection: "service",
            path: "/service-oauth/read",
            method: "GET",
          }),
          [TARGET_HEADER]: `${origin}/service-oauth/read`,
        },
      });
      expect(response.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });
  it("refuses a static replacement approved during recovery", async () => {
    const fixture = serviceResolver();
    fixture.recover.mockResolvedValueOnce({
      value: "static-SENTINEL",
      injection: { kind: "query", param: "key" },
    });
    const app = makeApp(true, fixture.resolver);
    try {
      const response = await app.inject({
        method: "GET",
        url: "/proxy",
        headers: {
          [INSTRUCTION_HEADER]: await mint({
            origin,
            connection: "service",
            path: "/service-oauth/read",
            method: "GET",
          }),
          [TARGET_HEADER]: `${origin}/service-oauth/read`,
        },
      });
      expect(response.statusCode).toBe(403);
      expect(response.body).not.toContain("SENTINEL");
    } finally {
      await app.close();
    }
  });
  it("refuses a replay-safe POST above the replay cap before dispatch", async () => {
    const fixture = serviceResolver();
    const app = makeApp(true, fixture.resolver);
    try {
      const response = await app.inject({
        method: "POST",
        url: "/proxy",
        payload: "x".repeat(262145),
        headers: {
          "content-type": "text/plain",
          [METHOD_HEADER]: "POST",
          [INSTRUCTION_HEADER]: await mint({
            origin,
            connection: "service",
            path: "/service-oauth/read",
            method: "POST",
          }),
          [TARGET_HEADER]: `${origin}/service-oauth/read`,
        },
      });
      expect(response.statusCode).toBe(413);
      expect(fixture.recover).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});

describe("binding before credential resolution", () => {
  it("rejects a changed query without resolving a credential", async () => {
    const resolve = vi.fn(async () => null);
    const logs: string[] = [];
    const app = makeApp(true, { resolve, close: async () => {} }, logs);
    try {
      const token = await mint({ origin, connection: "query", query: "?resource=a" });
      const res = await app.inject({
        method: "POST",
        url: "/proxy",
        headers: { [INSTRUCTION_HEADER]: token, [TARGET_HEADER]: `${origin}/?resource=b` },
      });
      expect(res.statusCode).toBe(403);
      expect(resolve).not.toHaveBeenCalled();
      expect(logs.join("")).not.toContain("resource=b");
      expect(logs.join("")).not.toContain(token);
    } finally {
      await app.close();
    }
  });

  it("injects a query credential after verifying the caller query", async () => {
    const logs: string[] = [];
    const app = makeApp(
      true,
      {
        resolve: async () => ({ value: "injected", injection: { kind: "query", param: "key" } }),
        close: async () => {},
      },
      logs,
    );
    try {
      const token = await mint({ origin, connection: "query", query: "?key=caller&resource=a" });
      const res = await app.inject({
        method: "POST",
        url: "/proxy",
        headers: {
          [INSTRUCTION_HEADER]: token,
          [TARGET_HEADER]: `${origin}/?key=caller&resource=a`,
        },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().path).toBe("/?key=injected&resource=a");
      expect(logs.join("")).not.toContain("key=caller");
      expect(logs.join("")).not.toContain("key=injected");
      expect(logs.join("")).not.toContain(token);
      const attributes = recording.spans().map((span) => span.attributes);
      expect(JSON.stringify(attributes)).not.toContain("key=caller");
      expect(JSON.stringify(attributes)).not.toContain("key=injected");
      expect(JSON.stringify(await recording.metrics())).not.toContain("key=caller");
    } finally {
      await app.close();
    }
  });
});
