import type { LlmChatRequest, ToolCall, ToolDelta } from "@azx-pbc/shared";

export function openAiCall({ id, name, arguments: args }: ToolCall) {
  return { id, type: "function" as const, function: { name, arguments: args } };
}

export function hasFunctionTools(req: LlmChatRequest): boolean {
  return Boolean(req.tools?.length || req.messages.some((m) => m.role === "tool"));
}

export function openAiConversation(req: LlmChatRequest) {
  const messages: unknown[] = req.system ? [{ role: "system", content: req.system }] : [];
  for (const m of req.messages) {
    messages.push({
      role: m.role,
      content: m.content ?? null,
      tool_calls: m.toolCalls?.map(openAiCall),
      tool_call_id: m.toolCallId,
    });
  }
  const tools = req.tools?.length ? req.tools : undefined;
  const choice = req.toolChoice;
  return {
    messages,
    tools: tools?.map((fn) => ({ type: "function", function: fn })),
    tool_choice:
      tools && (typeof choice === "object" ? { type: "function", function: choice } : choice),
    parallel_tool_calls: tools && req.parallelToolCalls,
  };
}

export function anthropicConversation(req: LlmChatRequest) {
  const messages: unknown[] = [];
  // All results for a parallel batch must lead the same user turn.
  let results: unknown[] | undefined;
  for (const m of req.messages) {
    if (m.role === "tool") {
      if (!results) {
        results = [];
        messages.push({ role: "user", content: results });
      }
      results.push({ type: "tool_result", tool_use_id: m.toolCallId, content: m.content });
      continue;
    }
    results = undefined;
    if (!m.toolCalls) {
      messages.push(m);
      continue;
    }
    messages.push({
      role: "assistant",
      content: [
        ...(m.content ? [{ type: "text", text: m.content }] : []),
        ...m.toolCalls.map((c) => ({
          type: "tool_use",
          id: c.id,
          name: c.name,
          input: JSON.parse(c.arguments),
        })),
      ],
    });
  }
  const choice = req.toolChoice ?? "auto";
  const tools = req.tools?.length ? req.tools : undefined;
  return {
    messages,
    tools: tools?.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters ?? { type: "object", properties: {} },
      strict: t.strict ?? undefined,
    })),
    tool_choice: tools && {
      ...(typeof choice === "object"
        ? { type: "tool", name: choice.name }
        : { type: choice === "required" ? "any" : choice }),
      ...(choice !== "none" && req.parallelToolCalls === false
        ? { disable_parallel_tool_use: true }
        : {}),
    },
  };
}

/** Keep only call identities while streaming. Buffered responses also need the argument fragments. */
export class ToolCalls {
  readonly calls: ToolCall[] = [];

  constructor(private readonly collect: boolean) {}

  add(d: ToolDelta): ToolDelta {
    const current = this.calls[d.index];
    if (!current) {
      if (
        !d.id ||
        !d.name ||
        d.index !== this.calls.length ||
        this.calls.some((c) => c.id === d.id)
      )
        throw new Error("invalid upstream tool start");
      this.calls.push({ id: d.id, name: d.name, arguments: this.collect ? d.arguments : "" });
      return d;
    } else {
      if ((d.id && d.id !== current.id) || (d.name && d.name !== current.name))
        throw new Error("inconsistent upstream tool delta");
      if (this.collect) current.arguments += d.arguments;
      // Stream assemblers may concatenate repeated identity fields.
      return { index: d.index, arguments: d.arguments };
    }
  }
}
