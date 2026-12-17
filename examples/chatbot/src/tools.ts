function defineTool(name: string, description: string, properties: Record<string, unknown>) {
  return {
    type: "function",
    function: {
      name,
      description,
      parameters: {
        type: "object",
        properties,
        required: Object.keys(properties),
        additionalProperties: false,
      },
    },
  };
}

export const tools = [
  defineTool("roll_dice", "Roll up to 12 dice in the browser and return each roll and the total.", {
    count: { type: "integer", minimum: 1, maximum: 12 },
    sides: { type: "integer", minimum: 2, maximum: 100 },
  }),
  defineTool(
    "world_clock",
    "Get the current date and time in an IANA time zone, for example Asia/Tokyo.",
    {
      zone: { type: "string" },
    },
  ),
];

export interface Call {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}
export interface Fragment {
  index: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

// Multiple calls can stream interleaved. Never parse or run a partial call.
export class CallBatch {
  private calls: Call[] = [];
  add(part: Fragment) {
    const fn = part.function;
    const call = this.calls[part.index];
    if (!call) {
      if (
        part.index !== this.calls.length ||
        !part.id ||
        !fn?.name ||
        this.calls.some((c) => c.id === part.id)
      )
        throw Error("Invalid tool call.");
      this.calls.push({
        type: "function",
        id: part.id,
        function: { name: fn.name, arguments: fn.arguments ?? "" },
      });
    } else {
      if ((part.id && call.id !== part.id) || (fn?.name && fn.name !== call.function.name))
        throw Error("Conflicting tool call fragments.");
      call.function.arguments += fn?.arguments ?? "";
    }
  }
  finish(reason: string | undefined) {
    if ((reason === "tool_calls") !== Boolean(this.calls.length))
      throw Error("Incomplete tool response.");
    return this.calls;
  }
}

// Model output is untrusted. Only these two local, side-effect-free operations are available.
export function runTool(call: Call) {
  const { name, arguments: raw } = call.function;
  const args = JSON.parse(raw);
  if (!args || typeof args !== "object" || Array.isArray(args))
    throw Error("Expected a JSON object for tool arguments.");
  if (name === "roll_dice") {
    const { count, sides } = args;
    if (
      !Number.isInteger(count) ||
      count < 1 ||
      count > 12 ||
      !Number.isInteger(sides) ||
      sides < 2 ||
      sides > 100 ||
      Object.keys(args).length !== 2
    )
      return { error: "Use 1–12 dice with 2–100 sides." };
    const rolls = Array.from({ length: count }, () => 1 + Math.floor(Math.random() * sides));
    return { rolls, total: rolls.reduce((a, b) => a + b, 0) };
  }
  if (name === "world_clock") {
    const { zone } = args;
    if (typeof zone === "string" && zone.length <= 80 && Object.keys(args).length === 1) {
      try {
        const localTime = new Intl.DateTimeFormat("en-GB", {
          timeZone: zone,
          dateStyle: "medium",
          timeStyle: "long",
        }).format(new Date());
        return { zone, localTime };
      } catch {
        /* The browser may not recognize this zone. */
      }
    }
    return { error: "Use a valid IANA time zone." };
  }
  throw Error("The model requested an unknown tool.");
}
