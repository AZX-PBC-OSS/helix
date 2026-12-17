import "./style.css";
import { CallBatch, tools, runTool, type Call, type Fragment } from "./tools.js";

/**
 * A static chatbot that calls an LLM through the AZX gateway. There is no API
 * key in this code: the app POSTs to a same-origin gateway path. The edge
 * enforces the app's model allowlist and budget, and egress injects the vendor
 * key. The gateway streams the reply back. The session cookie rides along automatically.
 *
 * Models use the OpenAI-compatible chat/completions format. The model id
 * selects the vendor; the picker lists the app's allowlisted models from
 * `GET /_api/openai/v1/models`.
 */

type Role = "user" | "assistant";
type Message =
  | { role: Role; content: string }
  | { role: "assistant"; content: string | null; tool_calls: Call[] }
  | { role: "tool"; tool_call_id: string; content: string };
const toolMode = document.querySelector<HTMLInputElement>("#tools-mode")!;
const toolBox = document.querySelector<HTMLElement>("#tools-box")!;

const messagesEl = document.querySelector<HTMLUListElement>("#messages")!;
const form = document.querySelector<HTMLFormElement>("#chat-form")!;
const input = document.querySelector<HTMLInputElement>("#chat-input")!;
const sendBtn = document.querySelector<HTMLButtonElement>("#send")!;
const whoamiEl = document.querySelector<HTMLParagraphElement>("#whoami")!;
const modelSel = document.querySelector<HTMLSelectElement>("#model")!;
const jsonModeEl = document.querySelector<HTMLInputElement>("#json-mode")!;
const schemaBoxEl = document.querySelector<HTMLDivElement>("#schema-box")!;
const schemaEl = document.querySelector<HTMLTextAreaElement>("#schema")!;
const schemaStatusEl = document.querySelector<HTMLParagraphElement>("#schema-status")!;

const history: Message[] = [];

/** Append a bubble and return its content node so streaming can grow it. */
function addBubble(role: Role | "error" | "tool", text = ""): HTMLElement {
  const li = document.createElement("li");
  li.className = `bubble ${role}`;
  const body = document.createElement("span");
  body.className = "body";
  body.textContent = text;
  li.append(body);
  messagesEl.append(li);
  li.scrollIntoView({ block: "end" });
  return body;
}

/** Show who the gateway sees us as (Appendix A.6 `/_api/me`). */
async function loadWhoami(): Promise<void> {
  try {
    const res = await fetch("/_api/me", { headers: { accept: "application/json" } });
    if (res.status === 401) {
      whoamiEl.innerHTML = `Not signed in — <a href="/">sign in</a> to chat.`;
      return;
    }
    if (!res.ok) return;
    const me = (await res.json()) as { user: { displayName: string } };
    whoamiEl.textContent = `Signed in as ${me.user.displayName}`;
  } catch {
    /* offline / dev — leave it blank */
  }
}

/** A known-good default so the app can still chat when the model list can't load. */
const FALLBACK_MODEL = "claude-opus-4-8";

function setModels(ids: string[], disabled = false): void {
  modelSel.innerHTML = "";
  for (const id of ids) {
    const opt = document.createElement("option");
    opt.value = id;
    opt.textContent = id;
    modelSel.append(opt);
  }
  modelSel.disabled = disabled;
}

/**
 * Populate the model picker from the app's own allowlist. The OpenAI-compatible
 * `GET /_api/openai/v1/models` returns exactly `capabilities.llm.models` (a mix
 * of `claude-*` and `gpt-*`/`o*`), so the dropdown mirrors what the app is
 * actually granted — nothing is hardcoded here.
 *
 * On any failure it falls back to a single known-good model rather than
 * hard-blocking, so a send still reaches the gateway and surfaces the *real*
 * error (`model_not_allowed`, 401, …) instead of a guess about the cause.
 */
async function loadModels(): Promise<void> {
  try {
    const res = await fetch("/_api/openai/v1/models", { headers: { accept: "application/json" } });
    if (!res.ok) {
      setModels([FALLBACK_MODEL]);
      return;
    }
    const list = (await res.json()) as { data: Array<{ id: string }> };
    setModels(list.data.length > 0 ? list.data.map((m) => m.id) : [FALLBACK_MODEL]);
  } catch {
    setModels([FALLBACK_MODEL]);
  }
}

/** Split an SSE body into records (blank-line separated) and hand each to `onRecord`. */
async function readSse(
  body: ReadableStream<Uint8Array>,
  onRecord: (record: string) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let sep: number;
    while ((sep = buf.indexOf("\n\n")) !== -1) {
      onRecord(buf.slice(0, sep));
      buf = buf.slice(sep + 2);
    }
  }
}

/** `data:` payload of an SSE record (concatenated `data:` lines). */
function dataOf(record: string): string {
  const lines: string[] = [];
  for (const line of record.split("\n")) {
    if (line.startsWith("data:")) lines.push(line.slice(5).trimStart());
  }
  return lines.join("\n");
}

/** OpenAI surface: `data: {chunk}` frames; `[DONE]` ends; an `error` object throws. */
function openAiRecord(
  record: string,
  onDelta: (text: string) => void,
  batch: CallBatch,
  onFinish: (reason: string) => void,
): boolean {
  const data = dataOf(record);
  if (data === "[DONE]") return true;
  if (!data) return false;
  const parsed = JSON.parse(data) as {
    choices?: Array<{
      delta?: { content?: string; tool_calls?: Fragment[] };
      finish_reason?: string | null;
    }>;
    error?: { message?: string };
  };
  if (parsed.error) throw new Error(parsed.error.message ?? "stream error");
  for (const choice of parsed.choices ?? []) {
    for (const part of choice.delta?.tool_calls ?? []) batch.add(part);
    if (choice.finish_reason) onFinish(choice.finish_reason);
    if (choice.delta?.content) onDelta(choice.delta.content);
    if (choice.finish_reason === "length") {
      throw new Error("The reply was cut short by the model's output cap. Try a shorter request.");
    }
    if (choice.finish_reason === "content_filter") {
      throw new Error("The model declined to answer this request.");
    }
  }
  return false;
}

/** Schema-constrained JSON arrives through the same text deltas as a prose reply. */
const DEFAULT_SCHEMA = {
  type: "object",
  properties: {
    answer: { type: "string" },
    followUps: { type: "array", items: { type: "string" } },
  },
  required: ["answer", "followUps"],
  additionalProperties: false,
};

/** The schema in the box, or null when it isn't valid JSON (reported inline). */
function currentSchema(): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(schemaEl.value) as Record<string, unknown>;
    schemaStatusEl.textContent = "";
    schemaStatusEl.classList.remove("bad");
    return parsed;
  } catch (err) {
    schemaStatusEl.textContent = `Not valid JSON: ${err instanceof Error ? err.message : String(err)}`;
    schemaStatusEl.classList.add("bad");
    return null;
  }
}

function jsonModeBody(): Record<string, unknown> | null {
  if (!jsonModeEl.checked) return {};
  const schema = currentSchema();
  if (!schema) return null; // don't spend a call on a body we know is malformed
  return {
    response_format: {
      type: "json_schema",
      json_schema: { name: "answer", schema },
    },
  };
}

schemaEl.value = JSON.stringify(DEFAULT_SCHEMA, null, 2);
jsonModeEl.addEventListener("change", () => {
  schemaBoxEl.hidden = !jsonModeEl.checked;
  if (jsonModeEl.checked) {
    toolMode.checked = false;
    toolBox.hidden = true;
  }
});
toolMode.addEventListener("change", () => {
  toolBox.hidden = !toolMode.checked;
  if (toolMode.checked) {
    jsonModeEl.checked = false;
    schemaBoxEl.hidden = true;
  }
});
for (const button of toolBox.querySelectorAll("button")) {
  button.addEventListener("click", () => {
    input.value = button.dataset.prompt!;
    input.focus();
  });
}
schemaEl.addEventListener("input", () => {
  if (jsonModeEl.checked) currentSchema();
});

/** Pretty-print a JSON-mode reply; fall back to the raw text if it isn't JSON. */
function prettify(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

function showResult(call: Call, result: ReturnType<typeof runTool>) {
  const body = addBubble("tool");
  const details = document.createElement("details");
  const summary = document.createElement("summary");
  const label = call.function.name === "roll_dice" ? "Dice roller" : "World clock";
  const value =
    result.error ??
    (result.rolls
      ? result.rolls.join(" + ") + " = " + result.total
      : result.zone + " · " + result.localTime);
  summary.textContent = label + "   ·   " + value;
  const code = document.createElement("pre");
  code.textContent =
    call.function.name + "(" + call.function.arguments + ")\n→ " + JSON.stringify(result);
  details.append(summary, code);
  body.append(details);
}

async function complete(
  model: string,
  outgoing: Message[],
  options: Record<string, unknown>,
  reply: HTMLElement,
) {
  const batch = new CallBatch();
  let reason: string | undefined;

  let accumulated = "";
  let completed = false;

  const res = await fetch("/_api/openai/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model,
      messages: outgoing,
      max_tokens: 4096,
      stream: true,
      ...options,
    }),
  });

  if (!res.ok || !res.body) {
    // The session gate can return a 401 before the OpenAI handler runs.
    const err = (await res.json().catch(() => null)) as {
      error?: { code?: string; message?: string };
    } | null;
    throw new Error(
      res.status === 401
        ? "Your session expired — reload to sign in again."
        : `Request failed (${res.status}): ${err?.error?.message ?? res.statusText}`,
    );
  }

  await readSse(res.body, (record) => {
    const done = openAiRecord(
      record,
      (delta) => {
        accumulated += delta;
        reply.textContent = accumulated;
        reply.parentElement?.scrollIntoView({ block: "end" });
      },
      batch,
      (value) => {
        reason = value;
      },
    );
    completed ||= done;
  });
  if (!completed) throw new Error("The stream ended before the reply was complete. Try again.");
  const calls = batch.finish(reason);
  return { accumulated, calls };
}

async function send(text: string): Promise<void> {
  const model = modelSel.value;
  if (!model) {
    addBubble("error", "No model selected — sign in so the model list can load.");
    return;
  }

  const jsonBody = jsonModeBody();
  if (jsonBody === null) {
    addBubble("error", "Fix the response schema — it isn't valid JSON.");
    return;
  }

  addBubble("user", text);
  // Send with the pending turn, but don't commit to `history` until we have a
  // real answer — an empty assistant turn (a refusal, an aborted stream, an
  // o-series empty completion) would poison every later request, since message
  // content is validated non-empty upstream.
  const outgoing: Message[] = [...history, { role: "user", content: text }];

  let reply = addBubble("assistant", "Thinking…");
  const useTools = toolMode.checked;
  try {
    for (let turn = 0; turn < 2; turn++) {
      const options = useTools ? { tools, tool_choice: turn === 0 ? "auto" : "none" } : jsonBody;
      const { accumulated, calls } = await complete(model, outgoing, options, reply);
      if (calls.length) {
        if (!useTools || turn !== 0 || calls.length > 8)
          throw Error("Unexpected tool request or too many calls.");
        const results = calls.map((call) => ({ call, result: runTool(call) }));
        if (!accumulated) reply.parentElement?.remove();
        outgoing.push({ role: "assistant", content: accumulated || null, tool_calls: calls });
        for (const { call, result } of results) {
          const content = JSON.stringify(result);
          outgoing.push({ role: "tool", tool_call_id: call.id, content });
          showResult(call, result);
        }
        reply = addBubble("assistant", "Reading tool results…");
        continue;
      }
      if (!accumulated) throw Error("The model returned an empty answer.");

      // Re-render prettified once complete (partial JSON can't be parsed mid-stream).
      // History keeps the model's raw text — prettifying is display-only.
      if (jsonModeEl.checked) {
        reply.textContent = prettify(accumulated);
        reply.parentElement?.classList.add("json"); // the `li.bubble`, not the inner span
      }
      history.push(...outgoing.slice(history.length), { role: "assistant", content: accumulated });
      return;
    }
  } catch (err) {
    reply.parentElement?.classList.replace("assistant", "error");
    reply.textContent = `Stream error: ${err instanceof Error ? err.message : String(err)}`;
  }
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  const text = input.value.trim();
  if (!text) return;
  input.value = "";
  const controls = [
    input,
    sendBtn,
    modelSel,
    jsonModeEl,
    toolMode,
    schemaEl,
    ...toolBox.querySelectorAll("button"),
  ];
  for (const control of controls) control.disabled = true;
  void send(text).finally(() => {
    for (const control of controls) control.disabled = false;
    input.focus();
  });
});

void loadWhoami();
void loadModels();
