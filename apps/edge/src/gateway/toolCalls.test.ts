import { Readable } from "node:stream";
import { describe, it, expect } from "vitest";
import { LlmChatRequestSchema } from "@azx-pbc/shared";
import { openAiCodec } from "./openaiCodec.js";
import { nativeCodec } from "./llmCodec.js";
import { ToolCalls } from "./toolCalls.js";
import {
  anthropicRequestBody,
  openAiRequestBody,
  mapAnthropicStream,
  mapOpenAiStream,
} from "./provider.js";

const model = "gpt-5.6-luna";
const user = { role: "user", content: "Compare Paris and Oslo" };
const parameters = { type: "object", properties: { city: { type: "string" } } };
const fn = { name: "weather", description: "Local temperature", parameters, strict: true };
const definition = { type: "function", function: fn };
const tools = [definition];
const choice = { type: "function", function: { name: "weather" } };
const calls = ["Paris", "Oslo"].map((city, index) => ({
  id: "c" + index,
  type: "function",
  function: { name: "weather", arguments: JSON.stringify({ city }) },
}));
const assistant = { role: "assistant", content: "Checking", tool_calls: calls };
const results = [
  { role: "tool", tool_call_id: "c1", content: "10" },
  { role: "tool", tool_call_id: "c0", content: "19" },
];
const messages = [user, assistant, ...results];
const request = { model, tools, messages, tool_choice: choice, parallel_tool_calls: false };

describe("function request translation", () => {
  it("preserves mixed text, parallel IDs and out-of-order results on both upstreams", () => {
    const parsed = openAiCodec.parse(request);
    if (!parsed.ok) throw Error(parsed.message);
    const native = {
      model,
      tools: [fn],
      messages: [
        user,
        {
          role: "assistant",
          content: "Checking",
          toolCalls: calls.map((c) => ({ id: c.id, ...c.function })),
        },
        ...results.map((r) => ({ role: r.role, toolCallId: r.tool_call_id, content: r.content })),
      ],
      toolChoice: { name: "weather" },
      parallelToolCalls: false,
      stream: false,
    };
    expect(nativeCodec.parse(native)).toEqual({ ok: true, chat: parsed.chat });
    expect(JSON.parse(openAiRequestBody(parsed.chat))).toMatchObject({
      ...request,
      reasoning_effort: "none",
    });
    const body = JSON.parse(anthropicRequestBody(parsed.chat));
    expect(body.tools).toEqual([
      { name: "weather", description: fn.description, input_schema: parameters, strict: true },
    ]);
    expect(body.tool_choice).toEqual({
      type: "tool",
      name: "weather",
      disable_parallel_tool_use: true,
    });
    expect(body.messages).toEqual([
      user,
      {
        role: "assistant",
        content: [
          { type: "text", text: "Checking" },
          { type: "tool_use", id: "c0", name: "weather", input: { city: "Paris" } },
          { type: "tool_use", id: "c1", name: "weather", input: { city: "Oslo" } },
        ],
      },
      {
        role: "user",
        content: results.map((r) => ({
          type: "tool_result",
          tool_use_id: r.tool_call_id,
          content: r.content,
        })),
      },
    ]);
  });
  it.each(["auto", "none", "required"])("maps %s", (tool_choice) => {
    const parsed = openAiCodec.parse({ ...request, tool_choice });
    if (!parsed.ok) throw Error(parsed.message);
    expect(JSON.parse(anthropicRequestBody(parsed.chat)).tool_choice).toEqual({
      type: tool_choice === "required" ? "any" : tool_choice,
      ...(tool_choice !== "none" ? { disable_parallel_tool_use: true } : {}),
    });
    expect(JSON.parse(openAiRequestBody(parsed.chat)).tool_choice).toBe(tool_choice);
  });
  it.each([model, "gpt-5.6-terra", "gpt-4.1"])("limits reasoning override on %s", (model) => {
    const chat = LlmChatRequestSchema.parse({ model, messages: [user] });
    expect(openAiRequestBody(chat)).not.toContain("reasoning_effort");
    expect(JSON.parse(openAiRequestBody({ ...chat, tools: [fn] })).reasoning_effort).toBe(
      model === "gpt-4.1" ? undefined : "none",
    );
  });
  it.each([
    { tools: [definition, definition] },
    { tools: [{ type: "web_search" }] },
    { tools: [{ type: "function", function: { name: "bad name" } }] },
    { tool_choice: { type: "function", function: { name: "missing" } } },
    { messages: [user, assistant] },
    { messages: [user, assistant, results[0], results[0]] },
    { messages: [user, assistant, user, ...results] },
    { messages: [user, ...results] },
    { messages: [{ ...assistant, role: "user" }, ...results] },
    { messages: [{ ...assistant, tool_calls: [calls[0], calls[0]] }, ...results] },
    ...["[]", "null", "{", "1"].map((args) => ({
      messages: [
        {
          ...assistant,
          tool_calls: [
            { id: "c1", type: "function", function: { name: "weather", arguments: args } },
          ],
        },
        results[0],
      ],
    })),
  ])("refuses malformed definitions or history %#", (override) => {
    expect(openAiCodec.parse({ ...request, ...override })).toMatchObject({
      ok: false,
      status: 400,
    });
  });
});

async function collect<T>(events: AsyncIterable<T>) {
  const output: T[] = [];
  for await (const event of events) output.push(event);
  return output;
}

function sse(...events: unknown[]) {
  return Readable.from(events.map((e) => Buffer.from("data: " + JSON.stringify(e) + "\n\n")));
}
const start = {
  type: "content_block_start",
  index: 2,
  content_block: { type: "tool_use", name: "weather", id: "c0", input: {} },
};
describe("stream state", () => {
  it("counts only tool blocks and supplies empty JSON for no-argument calls", async () => {
    const events = await collect(
      mapAnthropicStream(
        sse(
          {
            type: "content_block_delta",
            index: 1,
            delta: { type: "text_delta", text: "Checking" },
          },
          start,
          { type: "content_block_stop", index: 2 },
          { type: "message_delta", delta: { stop_reason: "tool_use" } },
          { type: "message_stop" },
        ),
      ),
    );
    expect(events).toMatchObject([
      { type: "delta", text: "Checking" },
      { type: "tool_delta", delta: { index: 0, id: "c0" } },
      { type: "tool_delta", delta: { index: 0, arguments: "{}" } },
      { type: "done", stopReason: "tool_use" },
    ]);
  });
  it("fails a truncated tool block", async () => {
    await expect(collect(mapAnthropicStream(sse(start)))).rejects.toThrow("unfinished");
  });
  it("assembles interleaved calls without retaining arguments on the streaming path", async () => {
    const buffered = new ToolCalls(true);
    const streamed = new ToolCalls(false);
    const chunk = (tool_calls: unknown[]) => ({ choices: [{ delta: { tool_calls } }] });
    for await (const e of mapOpenAiStream(
      sse(
        chunk(
          calls.map((c, index) => ({
            ...c,
            index,
            function: { name: "weather", arguments: '{"city":' },
          })),
        ),
        chunk([
          { index: 1, function: { arguments: '"Oslo"}' } },
          { index: 0, function: { arguments: '"Paris"}' } },
        ]),
        { usage: { prompt_tokens: 1, completion_tokens: 5 } },
      ),
    )) {
      if (e.type === "tool_delta") {
        buffered.add(e.delta);
        streamed.add(e.delta);
      }
    }
    expect(buffered.calls).toEqual(calls.map((c) => ({ id: c.id, ...c.function })));
    expect(streamed.calls.map((c) => c.arguments)).toEqual(["", ""]);
    expect(() => buffered.add({ index: 0, id: "changed", arguments: "" })).toThrow();
    expect(() => buffered.add({ index: 3, arguments: "" })).toThrow();
  });
});

describe("replay compatibility", () => {
  it.each([undefined, []])("keeps Claude history when definitions are removed %#", (tools) => {
    const parsed = openAiCodec.parse({
      model: "claude-sonnet-5",
      tools,
      tool_choice: "none",
      messages,
    });
    if (!parsed.ok) throw Error(parsed.message);
    const body = JSON.parse(anthropicRequestBody(parsed.chat));
    expect(body.tools).toBeUndefined();
    expect(body.tool_choice).toBeUndefined();
    expect(body.messages[1].content[1]).toMatchObject({ type: "tool_use", id: "c0" });
    expect(body.messages[2].content[1]).toMatchObject({ type: "tool_result", tool_use_id: "c0" });
  });
  it("fills only empty completed calls and emits identity once", async () => {
    const chunk = (tool_calls: unknown[]) => ({ choices: [{ delta: { tool_calls } }] });
    const first = { index: 0, id: "a", function: { name: "weather", arguments: "" } };
    const second = { index: 1, id: "b", function: { name: "weather", arguments: "" } };
    const events = mapOpenAiStream(
      sse(
        chunk([first, second]),
        chunk([{ ...first, function: { ...first.function, arguments: '{"city":"Paris"}' } }]),
        chunk([first]),
        {
          choices: [{ finish_reason: "tool_calls" }],
          usage: { prompt_tokens: 10, completion_tokens: 20 },
        },
      ),
    );
    const calls = new ToolCalls(true);
    const parts = [];
    for await (const e of events) if (e.type === "tool_delta") parts.push(calls.add(e.delta));
    expect(parts.slice(2)).toEqual([
      { index: 0, arguments: '{"city":"Paris"}' },
      { index: 0, arguments: "" },
      { index: 1, arguments: "{}" },
    ]);
    expect(calls.calls.map((c) => c.arguments)).toEqual(['{"city":"Paris"}', "{}"]);
    expect(() => calls.add({ index: 1, name: "different", arguments: "" })).toThrow("inconsistent");
  });
  it("accepts closed blocks with a final message delta but no message_stop", async () => {
    const events = await collect(
      mapAnthropicStream(
        sse(
          { type: "message_start", message: { usage: { input_tokens: 500 } } },
          start,
          { type: "content_block_stop", index: 2 },
          {
            type: "message_delta",
            delta: { stop_reason: "tool_use" },
            usage: { output_tokens: 100 },
          },
        ),
      ),
    );
    expect(events.at(-1)).toMatchObject({
      type: "done",
      stopReason: "tool_use",
      usage: { inputTokens: 500, outputTokens: 100 },
    });
  });
});
