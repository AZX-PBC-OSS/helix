import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import type { OpenAiChatCompletionChunk } from "@azx-pbc/shared";
import { startRecordingTelemetry, type RecordingTelemetry } from "@azx-pbc/telemetry/testing";
import { ATTR_LLM_TOOLS, ROUTE_OPENAI, SPAN_LLM } from "@azx-pbc/shared/telemetry";
import { buildApp } from "../app.js";
import { SESSION_COOKIE } from "../auth/cookies.js";
import { hashSessionToken, newSessionToken } from "../auth/sessions.js";
import { testAuthConfig, testEdgeConfig } from "../test/config.js";
import {
  FakeBlobReader,
  FakeLlmProvider,
  FakeOidcClient,
  FakeRegistry,
  FakeSessionStore,
  FakeUsageStore,
  registryEntry,
} from "../test/fakes.js";
import { RoutingLlmProvider } from "./routingLlmProvider.js";
import {
  mapAnthropicStream,
  mapOpenAiStream,
  LlmProviderError,
  type LlmProvider,
} from "./provider.js";
import { assertConformance, recordConformance } from "../test/conformance.js";

afterEach(assertConformance);

/**
 * The OpenAI-compatible surface (`/_api/openai/v1/*`). It rides the exact same
 * policy/metering spine as `/_api/llm/chat` (that regression lives in
 * `llm.test.ts`); these tests pin the OpenAI **envelope** — request translation,
 * `chat.completion(.chunk)` framing, OpenAI-shaped errors, `/v1/models`, and the
 * routing 503 — over the shared fakes.
 */

let recording: RecordingTelemetry;

beforeAll(() => {
  recording = startRecordingTelemetry();
});
afterEach(() => {
  recording.reset();
});
afterAll(async () => {
  await recording.restore();
});

const APP_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PREFIX = "apps/a/1/";
const HOST = "demo.local.helix.azxlabs.io";
const ORIGIN = "https://demo.local.helix.azxlabs.io:8080";
const MODEL = "claude-opus-4-8";

interface Edge {
  app: FastifyInstance;
  sessions: FakeSessionStore;
  provider: FakeLlmProvider;
  usage: FakeUsageStore;
}

function buildEdge(
  opts: { models?: string[]; provider?: LlmProvider; noGrant?: boolean; uncapped?: boolean } = {},
): Edge {
  const sessions = new FakeSessionStore();
  const provider = new FakeLlmProvider();
  const usage = new FakeUsageStore();
  const app = buildApp({
    config: testEdgeConfig({ auth: testAuthConfig(), allowUnauthenticated: false }),
    registry: new FakeRegistry([
      registryEntry({
        appId: APP_ID,
        slug: "demo",
        blobPrefix: PREFIX,
        llm: opts.noGrant
          ? null
          : { models: opts.models ?? [MODEL], dollarsPerDay: opts.uncapped ? undefined : 1 },
      }),
    ]),
    blob: new FakeBlobReader(),
    sessions,
    oidc: new FakeOidcClient(),
    llmProvider: opts.provider ?? provider,
    usage,
  });
  recordConformance(app);
  return { app, sessions, provider, usage };
}

async function seedSession(sessions: FakeSessionStore): Promise<string> {
  const id = randomUUID();
  await sessions.createPending({
    id,
    appId: APP_ID,
    user: {
      oid: "oid-alice",
      displayName: "Alice Anders",
      name: null,
      email: null,
      kind: "user",
      groups: [],
    },
    refreshDueAt: new Date(Date.now() + 60_000),
    expiresAt: new Date(Date.now() + 3_600_000),
  });
  const token = newSessionToken();
  await sessions.redeem(id, APP_ID, hashSessionToken(token));
  return token;
}

function completions(
  edge: Edge,
  token: string | null,
  body: unknown,
  opts: { origin?: string | null; native?: boolean } = {},
): Promise<LightMyRequestResponse> {
  const origin = opts.origin === undefined ? ORIGIN : opts.origin;
  return edge.app.inject({
    method: "POST",
    url: opts.native ? "/_api/llm/chat" : "/_api/openai/v1/chat/completions",
    headers: {
      host: HOST,
      "sec-fetch-mode": "cors",
      "content-type": "application/json",
      ...(origin ? { origin } : {}),
      ...(token ? { cookie: `${SESSION_COOKIE}=${token}` } : {}),
    },
    payload: body as object,
  });
}

/** Extract the JSON `data:` frames from an SSE body (skipping the `[DONE]` sentinel). */
function sseChunks(body: string): OpenAiChatCompletionChunk[] {
  return body
    .split("\n")
    .filter((l) => l.startsWith("data: "))
    .map((l) => l.slice("data: ".length))
    .filter((d) => d !== "[DONE]")
    .map((d) => JSON.parse(d) as OpenAiChatCompletionChunk);
}

const ASK = { model: MODEL, messages: [{ role: "user", content: "hi" }] };

describe("streaming", () => {
  it("frames chat.completion.chunk with a role chunk, content, finish, and [DONE]", async () => {
    const edge = buildEdge();
    const token = await seedSession(edge.sessions);
    const res = await completions(edge, token, { ...ASK, stream: true });

    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/event-stream");
    expect(res.body.trimEnd().endsWith("data: [DONE]")).toBe(true);

    const chunks = sseChunks(res.body);
    for (const c of chunks) expect(c.object).toBe("chat.completion.chunk");
    // First chunk announces the assistant role.
    expect(chunks[0]?.choices[0]?.delta).toEqual({ role: "assistant" });
    // Content deltas carry the provider's scripted text.
    const text = chunks
      .flatMap((c) => c.choices)
      .map((ch) => ch?.delta?.content ?? "")
      .join("");
    expect(text).toBe("Hello world");
    // A finish chunk maps end_turn -> stop.
    expect(chunks.some((c) => c.choices[0]?.finish_reason === "stop")).toBe(true);
    // Stable id across all chunks.
    const ids = new Set(chunks.map((c) => c.id));
    expect(ids.size).toBe(1);
    expect([...ids][0]).toMatch(/^chatcmpl-/);

    // Metered exactly once.
    expect(edge.usage.records).toHaveLength(1);
    expect(edge.usage.records[0]).toMatchObject({ capability: "llm", model: MODEL, outcome: "ok" });
  });

  it("emits a trailing usage chunk only when stream_options.include_usage is set", async () => {
    const edge = buildEdge();
    const token = await seedSession(edge.sessions);

    const withUsage = await completions(edge, token, {
      ...ASK,
      stream: true,
      stream_options: { include_usage: true },
    });
    const usageChunk = sseChunks(withUsage.body).find((c) => c.usage != null);
    expect(usageChunk).toBeDefined();
    expect(usageChunk?.usage).toEqual({ prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 });

    const without = await completions(edge, token, { ...ASK, stream: true });
    expect(sseChunks(without.body).some((c) => c.usage != null)).toBe(false);
  });

  it("502s a failure that happens before the first chunk", async () => {
    const edge = buildEdge();
    // `error` throws before yielding, so no chunk is out and a real status is still
    // possible (ADR-0034). Previously this degraded to 200 + an error chunk.
    edge.provider.error = new Error("boom");
    const token = await seedSession(edge.sessions);
    const res = await completions(edge, token, { ...ASK, stream: true });

    expect(res.statusCode).toBe(502);
    expect(res.headers["content-type"]).toContain("application/json");
    expect(res.json().error.type).toBe("api_error");
    expect(edge.usage.records[0]).toMatchObject({ outcome: "error" });
  });

  it("passes an upstream 429 through as 429 rate_limit_exceeded with retry-after", async () => {
    const edge = buildEdge();
    // What EgressLlmProvider throws when Foundry answers 429 with a retry-after.
    edge.provider.error = new LlmProviderError("egress llm call failed (429): nope", 429, 30);
    const token = await seedSession(edge.sessions);
    const res = await completions(edge, token, { ...ASK, stream: true });

    expect(res.statusCode).toBe(429);
    expect(res.headers["retry-after"]).toBe("30");
    expect(res.json().error).toMatchObject({
      type: "rate_limit_exceeded",
      code: "rate_limit_exceeded",
    });
  });

  it("surfaces a genuinely mid-stream error as an error chunk with no [DONE]", async () => {
    const edge = buildEdge();
    // Throw after the first delta so the chunk stream is already committed.
    edge.provider.onDelta = (i) => {
      if (i === 1) throw new Error("boom mid-stream");
    };
    const token = await seedSession(edge.sessions);
    const res = await completions(edge, token, { ...ASK, stream: true });

    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('"error"');
    expect(res.body).not.toContain("[DONE]");
    expect(edge.usage.records[0]).toMatchObject({ outcome: "error" });
  });
});

describe("malformed JSON", () => {
  // Fastify's parser refuses the body before the OpenAI codec runs, so the
  // 400 carries the platform envelope. The contract declares both shapes, and
  // the conformance recorder checks this response against it.
  it("is a 400 in the platform's ApiError envelope", async () => {
    const edge = buildEdge();
    const token = await seedSession(edge.sessions);
    const res = await completions(edge, token, "{not json");
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBeTypeOf("string");
    expect(res.json().error.type).toBeUndefined();
  });
});

describe("non-streaming", () => {
  it("returns a chat.completion body with mapped usage", async () => {
    const edge = buildEdge();
    const token = await seedSession(edge.sessions);
    const res = await completions(edge, token, ASK); // stream defaults to false for OpenAI

    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("application/json");
    const body = res.json();
    expect(body.object).toBe("chat.completion");
    expect(body.id).toMatch(/^chatcmpl-/);
    expect(body.choices[0].message).toEqual({ role: "assistant", content: "Hello world" });
    expect(body.choices[0].finish_reason).toBe("stop");
    expect(body.usage).toEqual({ prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 });
    expect(edge.usage.records).toHaveLength(1);
  });

  it("hoists system/developer messages into the neutral system channel", async () => {
    const edge = buildEdge();
    const token = await seedSession(edge.sessions);
    await completions(edge, token, {
      model: MODEL,
      messages: [
        { role: "system", content: "be terse" },
        { role: "user", content: "hi" },
      ],
    });
    expect(edge.provider.calls[0]?.system).toBe("be terse");
    expect(edge.provider.calls[0]?.messages).toEqual([{ role: "user", content: "hi" }]);
  });
});

describe("rejects unsupported features with an OpenAI error", () => {
  it("400s on incomplete tool definitions", async () => {
    const edge = buildEdge();
    const token = await seedSession(edge.sessions);
    const res = await completions(edge, token, { ...ASK, tools: [{ type: "function" }] });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.type).toBe("invalid_request_error");
    expect(edge.provider.calls).toHaveLength(0);
  });

  it("400s on multimodal (array) content", async () => {
    const edge = buildEdge();
    const token = await seedSession(edge.sessions);
    const res = await completions(edge, token, {
      model: MODEL,
      messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "x" } }] }],
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.type).toBe("invalid_request_error");
  });

  it("400s on an orphan tool result", async () => {
    const edge = buildEdge();
    const token = await seedSession(edge.sessions);
    const res = await completions(edge, token, {
      model: MODEL,
      messages: [{ role: "tool", content: "result", tool_call_id: "x" }],
    });
    expect(res.statusCode).toBe(400);
  });

  it("400s a behaviour-changing param and names it in `param`", async () => {
    const edge = buildEdge();
    const token = await seedSession(edge.sessions);
    const res = await completions(edge, token, { ...ASK, seed: 7 });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.param).toBe("seed");
    expect(edge.provider.calls).toHaveLength(0);
  });

  it("accepts n:1 (no-op default) but 400s n>1", async () => {
    const edge = buildEdge();
    const token = await seedSession(edge.sessions);
    const ok = await completions(edge, token, { ...ASK, n: 1 });
    expect(ok.statusCode).toBe(200);
    const bad = await completions(edge, token, { ...ASK, n: 2 });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.param).toBe("n");
  });

  it("surfaces the zod field path in `param` on a schema failure", async () => {
    const edge = buildEdge();
    const token = await seedSession(edge.sessions);
    // content:"" is legal in OpenAI but fails the neutral min(1) → a 400 that
    // points at the field rather than an opaque "invalid request".
    const res = await completions(edge, token, {
      model: MODEL,
      messages: [{ role: "user", content: "" }],
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.param).toBeTruthy();
  });
});

describe("opting out of tools is allowed", () => {
  it('serves tool_choice:"none" with an empty tools list', async () => {
    const edge = buildEdge();
    const token = await seedSession(edge.sessions);
    const res = await completions(edge, token, { ...ASK, tool_choice: "none", tools: [] });
    expect(res.statusCode).toBe(200);
    expect(edge.provider.calls).toHaveLength(1);
  });
});

describe("structured output (ADR-0034)", () => {
  const SCHEMA = {
    type: "object",
    properties: { city: { type: "string" } },
    required: ["city"],
    additionalProperties: false,
  };
  const JSON_SCHEMA = {
    type: "json_schema",
    json_schema: { name: "place", schema: SCHEMA, strict: true },
  };

  it("maps response_format.json_schema into the neutral responseFormat", async () => {
    const edge = buildEdge();
    const token = await seedSession(edge.sessions);
    const res = await completions(edge, token, { ...ASK, response_format: JSON_SCHEMA });
    expect(res.statusCode).toBe(200);
    expect(edge.provider.calls[0]?.responseFormat).toEqual({
      type: "json_schema",
      name: "place",
      schema: SCHEMA,
    });
  });

  it("accepts json_schema.strict:false as a no-op — the platform always enforces", async () => {
    const edge = buildEdge();
    const token = await seedSession(edge.sessions);
    // Stock OpenAI clients routinely omit `strict` (its default is false).
    // Rejecting that would break them, and enforcement is strictly stronger.
    const res = await completions(edge, token, {
      ...ASK,
      response_format: { type: "json_schema", json_schema: { name: "place", schema: SCHEMA } },
    });
    expect(res.statusCode).toBe(200);
    expect(edge.provider.calls[0]?.responseFormat).not.toHaveProperty("strict");
  });

  it("streams normally with a schema — the JSON arrives as ordinary content deltas", async () => {
    const edge = buildEdge();
    const token = await seedSession(edge.sessions);
    edge.provider.deltas = ['{"city":', '"Paris"}'];
    const res = await completions(edge, token, {
      ...ASK,
      stream: true,
      response_format: JSON_SCHEMA,
    });
    expect(res.statusCode).toBe(200);
    const content = sseChunks(res.body)
      .map((c) => c.choices[0]?.delta?.content ?? "")
      .join("");
    expect(JSON.parse(content)).toEqual({ city: "Paris" });
  });

  it('serves {type:"text"} as a no-op without a neutral responseFormat', async () => {
    const edge = buildEdge();
    const token = await seedSession(edge.sessions);
    const res = await completions(edge, token, { ...ASK, response_format: { type: "text" } });
    expect(res.statusCode).toBe(200);
    expect(edge.provider.calls[0]?.responseFormat).toBeUndefined();
  });

  it('400s {type:"json_object"} and names response_format.type', async () => {
    const edge = buildEdge();
    const token = await seedSession(edge.sessions);
    const res = await completions(edge, token, {
      ...ASK,
      response_format: { type: "json_object" },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.param).toBe("response_format.type");
    expect(edge.provider.calls).toHaveLength(0);
  });

  it("400s a model that cannot enforce a schema, named as the OpenAI field", async () => {
    const unsupported = "claude-sonnet-4-6";
    const edge = buildEdge({ models: [unsupported] });
    const token = await seedSession(edge.sessions);
    const res = await completions(edge, token, {
      model: unsupported,
      messages: [{ role: "user", content: "hi" }],
      response_format: JSON_SCHEMA,
    });
    expect(res.statusCode).toBe(400);
    // The handler speaks the neutral `responseFormat`; the codec renames it.
    expect(res.json().error.param).toBe("response_format");
    expect(edge.provider.calls).toHaveLength(0);
  });

  it("400s a non-object schema root, naming the exact OpenAI subfield", async () => {
    const edge = buildEdge();
    const token = await seedSession(edge.sessions);
    const res = await completions(edge, token, {
      ...ASK,
      response_format: {
        type: "json_schema",
        json_schema: { name: "bad", schema: { type: "string" } },
      },
    });
    expect(res.statusCode).toBe(400);
    // The neutral path is `responseFormat.schema`; the client sent it nested inside
    // json_schema, so that is what `param` must name.
    expect(res.json().error.param).toBe("response_format.json_schema.schema");
    expect(edge.provider.calls).toHaveLength(0);
  });

  it("names the exact subfield for a bad schema name too", async () => {
    const edge = buildEdge();
    const token = await seedSession(edge.sessions);
    const res = await completions(edge, token, {
      ...ASK,
      response_format: {
        type: "json_schema",
        json_schema: { name: "bad name!", schema: { type: "object" } },
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.param).toBe("response_format.json_schema.name");
  });

  it("accepts response_format: null as “no structured output”", async () => {
    const edge = buildEdge();
    const token = await seedSession(edge.sessions);
    // Clients and proxies that serialize every field send null rather than omitting.
    const res = await completions(edge, token, { ...ASK, response_format: null });
    expect(res.statusCode).toBe(200);
    expect(edge.provider.calls[0]?.responseFormat).toBeUndefined();
  });

  it("400s json_schema.description rather than silently dropping it", async () => {
    const edge = buildEdge();
    const token = await seedSession(edge.sessions);
    const res = await completions(edge, token, {
      ...ASK,
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "place",
          description: "a place",
          schema: { type: "object", additionalProperties: false },
        },
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.param).toBe("response_format.json_schema.description");
    expect(edge.provider.calls).toHaveLength(0);
  });

  it("400s a vendor-rejected schema as validation_failed, naming the OpenAI field", async () => {
    const edge = buildEdge();
    edge.provider.error = new LlmProviderError("egress llm call failed (400): nope", 400);
    const token = await seedSession(edge.sessions);
    const res = await completions(edge, token, {
      ...ASK,
      response_format: {
        type: "json_schema",
        json_schema: { name: "place", schema: { type: "object" } },
      },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.type).toBe("invalid_request_error");
    // The handler passes the neutral `responseFormat`; the codec renames it.
    expect(res.json().error.param).toBe("response_format");
    expect(res.body).not.toContain("egress llm call failed");
  });
});

describe("sampling params reach the provider", () => {
  it("forwards temperature/top_p/stop into the neutral request", async () => {
    const edge = buildEdge();
    const token = await seedSession(edge.sessions);
    await completions(edge, token, {
      ...ASK,
      temperature: 0.2,
      top_p: 0.5,
      stop: "\n\n",
    });
    expect(edge.provider.calls[0]).toMatchObject({
      temperature: 0.2,
      topP: 0.5,
      stop: ["\n\n"], // a string `stop` is normalized to a list
    });
  });
});

describe("authz maps to OpenAI errors", () => {
  it("401 without a session", async () => {
    const edge = buildEdge();
    const res = await completions(edge, null, ASK);
    expect(res.statusCode).toBe(401);
  });

  it("403 on a cross-app origin", async () => {
    const edge = buildEdge();
    const token = await seedSession(edge.sessions);
    const res = await completions(edge, token, ASK, {
      origin: "https://evil.local.helix.azxlabs.io:8080",
    });
    expect(res.statusCode).toBe(403);
  });

  it("model_not_found when the model is not allowlisted", async () => {
    const edge = buildEdge(); // allowlist is [claude-opus-4-8]
    const token = await seedSession(edge.sessions);
    const res = await completions(edge, token, {
      model: "gpt-4o",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe("model_not_found");
  });
});

describe("OpenAI models flow through and meter at OpenAI rates", () => {
  it("serves gpt-4.1 and meters its cost", async () => {
    const edge = buildEdge({ models: ["gpt-4.1"] });
    const token = await seedSession(edge.sessions);
    const res = await completions(edge, token, {
      model: "gpt-4.1",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.statusCode).toBe(200);
    expect(edge.provider.calls[0]?.model).toBe("gpt-4.1");
    // 5 in * $2/Mtok + 2 out * $8/Mtok = 26 micro-USD exactly.
    expect(edge.usage.records[0]).toMatchObject({ model: "gpt-4.1", costMicroUsd: 26 });
  });
});

describe("routing", () => {
  it("503s a curated model whose upstream family is not configured", async () => {
    // A routing provider with only anthropic wired; the app allowlists gpt-4o.
    const routing = new RoutingLlmProvider({ anthropic: new FakeLlmProvider(), openai: null });
    const edge = buildEdge({ models: ["gpt-4o"], provider: routing });
    const token = await seedSession(edge.sessions);
    const res = await completions(edge, token, {
      model: "gpt-4o",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.type).toBe("api_error");
  });
});

describe("GET /_api/openai/v1/models", () => {
  function models(edge: Edge, token: string | null): Promise<LightMyRequestResponse> {
    return edge.app.inject({
      method: "GET",
      url: "/_api/openai/v1/models",
      headers: { host: HOST, ...(token ? { cookie: `${SESSION_COOKIE}=${token}` } : {}) },
    });
  }

  it("keeps model discovery available for legacy grants", async () => {
    const edge = buildEdge({ uncapped: true });
    expect((await models(edge, await seedSession(edge.sessions))).statusCode).toBe(200);
  });

  it("lists the app's allowlisted models in OpenAI list shape", async () => {
    const edge = buildEdge({ models: [MODEL, "gpt-4o"] });
    const token = await seedSession(edge.sessions);
    const res = await models(edge, token);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.object).toBe("list");
    expect(body.data.map((m: { id: string }) => m.id)).toEqual([MODEL, "gpt-4o"]);
    // `created` is required on the OpenAI Model object.
    expect(body.data[0]).toMatchObject({ object: "model", owned_by: "helix", created: 0 });
  });

  it("401s without a session", async () => {
    const edge = buildEdge();
    const res = await models(edge, null);
    expect(res.statusCode).toBe(401);
  });

  it("403s (not an empty list) when the app has no LLM grant", async () => {
    const edge = buildEdge({ noGrant: true });
    const token = await seedSession(edge.sessions);
    const res = await models(edge, token);
    expect(res.statusCode).toBe(403);
    expect(res.json().error.type).toBe("invalid_request_error");
  });
});

describe("the OpenAI surface's span", () => {
  it("records http.route as the OpenAI route, not the native one", async () => {
    // During a production 429 diagnosis the span's hard-coded
    // `/_api/llm/chat` made OpenAI-surface traffic unfindable by route.
    const edge = buildEdge();
    const token = await seedSession(edge.sessions);
    await completions(edge, token, { ...ASK, stream: true });

    const span = recording.spans().find((s) => s.name === SPAN_LLM);
    expect(span).toBeDefined();
    expect(span?.attributes["http.route"]).toBe(ROUTE_OPENAI);
  });
});

// Captured 2026-12-16 via local signed egress with a required weather(city)
// function and "Call weather for Paris." Keep the vendor fragment boundaries,
// replace call IDs and omit completion metadata. Only local files are replayed.
describe.each(["gpt-5.6-luna", "gpt-5.6-terra", "claude-sonnet-5"])(
  "function replay %s",
  (model) => {
    const anthropic = model.startsWith("claude");
    const frames = JSON.parse(
      readFileSync(new URL(`./fixtures/${model}.json`, import.meta.url), "utf8"),
    ) as unknown[];
    const wire = frames
      .map((f) => "data: " + (typeof f === "string" ? f : JSON.stringify(f)) + "\n\n")
      .join("");
    const id = anthropic ? "toolu_sample" : "call_sample";
    const args = anthropic ? '{"city": "Paris"}' : '{"city":"Paris"}';
    const fn = {
      name: "weather",
      parameters: { type: "object", properties: { city: { type: "string" } } },
    };
    const usage = anthropic
      ? { inputTokens: 554, outputTokens: 38 }
      : { inputTokens: 121, outputTokens: 16 };
    it.each([
      { native: true, stream: false },
      { native: false, stream: false },
      { native: true, stream: true },
      { native: false, stream: true },
    ])("native=$native stream=$stream", async ({ native, stream }) => {
      const edge = buildEdge({
        models: [model],
        provider: {
          stream(req) {
            expect(req.tools).toEqual([fn]);
            expect(req.toolChoice).toBe("required");
            return (anthropic ? mapAnthropicStream : mapOpenAiStream)(
              Readable.from([Buffer.from(wire)]),
            );
          },
          async close() {},
        },
      });
      const res = await completions(
        edge,
        await seedSession(edge.sessions),
        {
          model,
          stream,
          messages: [{ role: "user", content: "Call weather for Paris." }],
          ...(native
            ? { tools: [fn], toolChoice: "required" }
            : {
                tools: [{ type: "function", function: fn }],
                tool_choice: "required",
                stream_options: { include_usage: true },
              }),
        },
        { native },
      );
      expect(res.statusCode).toBe(200);
      expect(edge.usage.records).toMatchObject([{ ...usage, outcome: "ok" }]);
      expect(edge.usage.records[0]?.costMicroUsd).toBeGreaterThan(0);
      const span = recording.spans().find((s) => s.name === SPAN_LLM);
      expect(span?.attributes[ATTR_LLM_TOOLS]).toBe(true);
      expect(JSON.stringify(span?.attributes)).not.toMatch(/Paris|weather|sample/);
      if (!stream) {
        if (native)
          expect(res.json()).toMatchObject({
            content: "",
            stopReason: "tool_use",
            toolCalls: [{ id, name: "weather", arguments: args }],
            usage,
          });
        else
          expect(res.json().choices).toEqual([
            {
              index: 0,
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  { type: "function", id, function: { name: "weather", arguments: args } },
                ],
              },
            },
          ]);
      } else if (native) {
        const parts = res.body
          .split("\n\n")
          .filter((p) => p.startsWith("event: tool_delta"))
          .map((p) => JSON.parse(p.split("data: ")[1]!));
        expect(parts[0]).toMatchObject({ index: 0, id, name: "weather" });
        expect(parts.map((p) => p.arguments).join("")).toBe(args);
        expect(res.body).toContain('event: done\ndata: {"stopReason":"tool_use"');
      } else {
        const chunks = sseChunks(res.body);
        const parts = chunks.flatMap((c) => c.choices[0]?.delta.tool_calls ?? []);
        expect(parts[0]).toMatchObject({
          index: 0,
          id,
          type: "function",
          function: { name: "weather" },
        });
        expect(parts.map((p) => p.function?.arguments).join("")).toBe(args);
        expect(chunks.at(-2)?.choices[0]?.finish_reason).toBe("tool_calls");
        expect(chunks.at(-1)?.usage?.prompt_tokens).toBe(usage.inputTokens);
        expect(res.body.trim().endsWith("data: [DONE]")).toBe(true);
      }
    });
  },
);

describe("function policy and errors", () => {
  const tools = [{ type: "function", function: { name: "weather" } }];
  it("rejects named choices before sending anything upstream", async () => {
    const edge = buildEdge();
    const res = await completions(edge, await seedSession(edge.sessions), {
      ...ASK,
      tools,
      tool_choice: { type: "function", function: { name: "unknown" } },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.param).toBe("tool_choice");
    expect(edge.provider.calls).toHaveLength(0);
  });
  it("still requires the existing grant", async () => {
    const edge = buildEdge({ noGrant: true });
    const res = await completions(edge, await seedSession(edge.sessions), { ...ASK, tools });
    expect(res.statusCode).toBe(403);
    expect(edge.provider.calls).toHaveLength(0);
  });
  it.each([true, false])(
    "redacts upstream diagnostics on tool turns (stream=%s)",
    async (stream) => {
      const edge = buildEdge();
      edge.provider.error = new LlmProviderError("rejected private argument", 400);
      const res = await completions(edge, await seedSession(edge.sessions), {
        ...ASK,
        tools,
        stream,
      });
      expect(res.statusCode).toBe(400);
      expect(res.body).not.toContain("private argument");
      expect(edge.usage.records[0]?.errorDetail).toBe("tool conversation failed (400)");
    },
  );
  it("terminates a broken tool stream in band without a success sentinel", async () => {
    const edge = buildEdge({
      provider: {
        async *stream() {
          yield {
            type: "tool_delta",
            delta: { index: 0, id: "call_id", name: "weather", arguments: "{" },
          };
          throw new LlmProviderError("private argument");
        },
        async close() {},
      },
    });
    const res = await completions(edge, await seedSession(edge.sessions), {
      ...ASK,
      tools,
      stream: true,
    });
    expect(res.body).toContain("tool_calls");
    expect(res.body).toContain('"error"');
    expect(res.body).not.toMatch(/private argument|\[DONE\]/);
    expect(edge.usage.records).toMatchObject([{ outcome: "error" }]);
  });
});

it.each([true, false])(
  "charges reported usage on an incomplete Claude tool block (stream=%s)",
  async (stream) => {
    const edge = buildEdge({
      provider: {
        stream() {
          const events = [
            {
              type: "message_start",
              message: {
                usage: { input_tokens: 500, output_tokens: 8, cache_read_input_tokens: 12 },
              },
            },
            {
              type: "content_block_start",
              index: 0,
              content_block: { type: "tool_use", id: "c", name: "clock" },
            },
          ];
          return mapAnthropicStream(
            Readable.from(events.map((e) => Buffer.from("data: " + JSON.stringify(e) + "\n\n"))),
          );
        },
        async close() {},
      },
    });
    const res = await completions(edge, await seedSession(edge.sessions), {
      ...ASK,
      tools: [{ type: "function", function: { name: "clock" } }],
      stream,
    });
    expect(res.statusCode).toBe(stream ? 200 : 502);
    expect(res.body).not.toContain("[DONE]");
    expect(edge.usage.records).toMatchObject([
      { outcome: "error", inputTokens: 500, outputTokens: 8, cacheReadInputTokens: 12 },
    ]);
    expect(edge.usage.records[0]?.costMicroUsd).toBeGreaterThan(0);
  },
);
