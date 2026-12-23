---
title: The /_api gateway
description: "The same-origin /_api/* endpoints an app calls for everything dynamic: identity, LLM proxying with streaming and structured output, app data in three scopes with compare-and-swap writes, the fetch proxy, and background jobs — gated by the manifest, metered and budgeted."
---

# The `/_api` gateway

Apps are static frontends with no server code, so everything dynamic goes
through the gateway the platform serves on your app's own origin, at `/_api/*`.
It is same-origin and uses the session cookie, so there is no CORS and no key.
Call it with a plain `fetch`.

Each part of the gateway is gated by the [app manifest](./manifest), metered,
and budgeted. A capability the manifest doesn't grant answers `403`; that is the
expected failure, not a bug.

Calls that change data are Origin-checked, so they must come from the app's own
page. A `curl` from a terminal is refused. To call the gateway from a local dev
server, use the [dev gateway](./dev-gateway).

Every endpoint's request and response schemas are listed in the generated
[app API reference](./api-reference).

## Identity

Unless the app is `public`, the platform only serves signed-in users, so you
don't build a login screen. `GET /_api/me` returns the current user:

```json
{ "user": { "id": "…", "displayName": "Ada Lovelace", "email": "ada@example.com" } }
```

- **Use `id` as the key** for anything you store about a person. It is the
  user's directory object id: stable for the life of the user, and the value the
  data scopes already partition on.
- **`displayName` and `email` are for display only.** `email` is `null` when
  there is no address to show. A shared-password app, for example, signs
  everyone in as `Guest`. Handle that case instead of printing "null", and never
  use `email` as an identity or as somewhere to send messages.

`/_api/me` is never served from a cache, so an offline app can also use it to
check whether the network is back. See [Offline](./serving-and-csp#offline).

## Calling a language model

Call models through the **OpenAI-compatible API** at `/_api/openai/v1`. It
speaks the OpenAI Chat Completions format, so the official `openai` SDK works
with only a base-URL change. It serves **every** model your deployment offers,
Claude models included. The model id picks the vendor, not the API you call.

```js
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: `${location.origin}/_api/openai/v1`,
  apiKey: "unused", // ignored: the session cookie authenticates. Never put a real key here
  dangerouslyAllowBrowser: true, // safe here: there is no key to leak
});

const stream = await client.chat.completions.create({
  model: "claude-haiku-4-5", // must be in the manifest's llm.models
  messages: [
    { role: "system", content: "You are terse." },
    { role: "user", content: "hello" },
  ],
  max_tokens: 1024,
  stream: true,
});
for await (const chunk of stream) {
  output.textContent += chunk.choices[0]?.delta?.content ?? "";
}
```

You don't need the SDK. A plain `fetch` to the same endpoint works too:

```js
const res = await fetch("/_api/openai/v1/chat/completions", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    model: "claude-haiku-4-5",
    messages: [{ role: "user", content: "hello" }],
    max_tokens: 1024,
  }),
});
const body = await res.json();
if (!res.ok) throw new Error(body.error?.message ?? `Request failed (${res.status})`);
const reply = body.choices[0].message.content;
```

::: warning Use this API, not `/_api/llm/chat`
The platform's older provider-neutral route, `POST /_api/llm/chat`, still works
so that existing apps keep running. Don't use it in new code, and move existing
apps off it when you next change them. See
[Legacy: `/_api/llm/chat`](#legacy-llm-chat).
:::

`GET /_api/openai/v1/models` lists the models this app may call, which is the
manifest's allowlist. `helix capabilities` lists every model the deployment
serves. Choose the cheapest one that does the job: a small, fast model is
usually right for classification, extraction, and short text. The operator
chooses whether calls go to first-party vendors or Azure AI Foundry. The model
ids and the request format are the same either way.

Enabling any model requires a positive daily USD budget (`llm.dollarsPerDay`).
Older model grants without a cap use $10/day. Include a positive cap when saving the manifest.
All models share the budget and a rolling hourly burst limit. Once the budget is spent, new calls are refused and calls
already running finish.

**Set an output budget with `max_tokens` or `max_completion_tokens`.** If
both are supplied, `max_completion_tokens` wins. Without either, Claude gets
1024 tokens and non-reasoning OpenAI models use their own maximum. For
reasoning models, including GPT-5 and later, the gateway applies the model's
configured minimum completion budget even if you request less. That budget
covers reasoning and visible output together; it is currently 25,000 tokens.

### What is supported

The API covers **text chat, function tools and structured output**:

- `system` and `developer` messages. Both become the model's system prompt.
- `temperature`, `top_p`, `stop`, `stream`, and
  `stream_options.include_usage`.
- `response_format` with `json_schema`. See [Structured output](#structured-output).

The following unsupported features are **refused with a `400`**, and
`error.param` names the field: image or other
array `content`, `n` other than `1`, `seed`, `logit_bias`, `presence_penalty`,
`frequency_penalty`, `logprobs`, `top_logprobs`, and
`response_format: { type: "json_object" }`. Explicit defaults are accepted:
`n: 1`, `tool_choice: "none"`, an empty `tools` list, and
`response_format: { type: "text" }`. Unknown fields are stripped; don't rely
on features beyond the supported subset.

Errors use OpenAI's envelope, so the SDK throws its usual typed errors. See
[On the OpenAI-compatible API](./errors#on-the-openai-compatible-api).

### Streaming

With `stream: true`, the response is OpenAI-style server-sent events. Each
`data:` line is a `chat.completion.chunk`, the last chunk carries
`finish_reason`, and the stream ends with `data: [DONE]`. The SDK parses this
for you. With `stream_options: { include_usage: true }`, one more chunk with an
empty `choices` array carries the token `usage`.

If the call fails before the first chunk, you get a normal HTTP error status.
If it fails mid-stream, the stream ends with an error object instead of
`[DONE]`, and the SDK throws.

Without `stream`, the default is `false`, and you get a single
`chat.completion` body.

### Function tools

Declare functions in `tools`. The model requests calls and your app runs them.
For example, to look up weather with a browser function named `weather`:

```js
const model = "claude-sonnet-5"; // Choose a model allowed for this app.
const messages = [{ role: "user", content: "What is the weather in Paris?" }];
const tools = [
  {
    type: "function",
    function: {
      name: "weather",
      parameters: {
        type: "object",
        properties: { city: { type: "string" } },
        required: ["city"],
      },
    },
  },
];
const chat = (tool_choice) =>
  client.chat.completions.create({ model, messages, tools, tool_choice });
const first = await chat("required");
if (first.choices[0].finish_reason === "tool_calls") {
  const assistant = first.choices[0].message;
  messages.push(assistant);
  for (const call of assistant.tool_calls) {
    if (call.function.name !== "weather") throw Error("Unexpected function");
    const { city } = JSON.parse(call.function.arguments);
    if (typeof city !== "string") throw Error("Expected a city");
    const content = JSON.stringify(await weather(city));
    messages.push({ role: "tool", tool_call_id: call.id, content });
  }
  const final = await chat("none");
  console.log(final.choices[0].message.content);
}
```

Use `auto`, `none`, `required`, or `{ type: "function", function: { name: "weather" } }`
for `tool_choice`. Set `parallel_tool_calls: false` to limit calls to one per turn.
Tool definitions and results count toward input usage. Generated calls count
toward output usage. Each request uses the existing LLM grant and budget.
On Luna and Terra, tool conversations run with reasoning effort set to none.

When streaming, append `delta.tool_calls[].function.arguments` by call index.
Wait for a successful finish with `finish_reason: "tool_calls"` before parsing.
Treat arguments as untrusted and confirm sensitive actions with the user.
Return one string result per call before adding a new turn.

On `/_api/llm/chat`, pass the inner function objects in `tools`, use `toolChoice`
(a string or `{ name }`) and `parallelToolCalls`. The assistant returns
`toolCalls: [{ id, name, arguments }]` with `stopReason: "tool_use"`. Replay
these fields on an assistant message and reply with `{ role: "tool", toolCallId, content }`.
Streamed `tool_delta` events carry `index`, an argument fragment in `arguments`,
and the initial `id` and `name` for each call.

Both APIs accept up to 128 uniquely named functions. Parameter schemas
must be objects up to 32,768 serialized characters and depth 12. Replayed
arguments must encode a JSON object and fit within the request body limit.
Only client functions are supported.

### Structured output

Add `response_format` to get JSON that matches a schema:

```js
const res = await client.chat.completions.create({
  model: "claude-haiku-4-5",
  messages: [{ role: "user", content: "Rome, 3 days" }],
  max_tokens: 4096, // leave room for the JSON
  response_format: {
    type: "json_schema", // the only mode
    json_schema: {
      name: "itinerary", // [A-Za-z0-9_-]{1,64}
      schema: {
        type: "object", // the root must be an object
        properties: { days: { type: "array", items: { type: "string" } } },
        required: ["days"],
        additionalProperties: false, // required
      },
    },
  },
});

const choice = res.choices[0];
if (choice.finish_reason !== "stop") throw new Error(`Reply ended: ${choice.finish_reason}`);
if (!choice.message.content) throw new Error("The model returned no content");
const itinerary = JSON.parse(choice.message.content);
```

The JSON comes back as ordinary `content`, or in `delta.content` when
streaming. Call `JSON.parse` on it yourself.

The schema is always **enforced**; there is no best-effort mode. `strict` is
accepted and ignored, and `json_schema.description` is refused. The schema must
stay within the strict subset:

- every property is listed in `required`;
- `additionalProperties: false`;
- no recursion;
- no `minLength`, `minimum`, or similar constraints;
- under 32 KB and 12 levels deep.

If the response is a `400` whose `error.param` names
`response_format.json_schema.schema`, the provider rejected the schema. Fix it;
retrying the same schema won't help.

**Set `max_tokens` generously, and check `finish_reason` before parsing.**
Prose that hits the token limit is merely cut short. JSON that hits it can't be
parsed, so `JSON.parse` throws. Check that `finish_reason` is not `"length"`
before parsing. A `"content_filter"` finish means the model refused the request.

Not every model can enforce a schema. Asking one that can't returns `400`;
those models still work for plain text.

- **Can enforce a schema:** every `gpt-*` model, `claude-haiku-4-5`,
  `claude-opus-4-8`, `claude-opus-5`, `claude-sonnet-5`, `claude-fable-5`,
  `claude-fable-5-1`.
- **Cannot:** `claude-opus-4-7`, `claude-opus-4-6`, `claude-sonnet-4-6`.

### Legacy: `/_api/llm/chat` {#legacy-llm-chat}

`POST /_api/llm/chat` is the platform's original, provider-neutral LLM route.
It runs the same model allowlist, budget, and metering as the OpenAI-compatible
API, and apps that already call it keep working. **New code should not use
it.** When you next change an app that does, move it to
`/_api/openai/v1/chat/completions`. The two map one to one:

| `/_api/llm/chat` | `/_api/openai/v1/chat/completions` |
| --- | --- |
| top-level `system` | a `{ role: "system" }` message |
| `maxTokens` | `max_tokens` or `max_completion_tokens` (same model-specific defaults) |
| `stream` defaults to `true` | `stream` defaults to `false` |
| `event: delta` → `{ text }` | `choices[0].delta.content` |
| `event: done` → `{ stopReason, usage }` | the last chunk's `finish_reason`; `usage` with `stream_options.include_usage` |
| `stopReason: "max_tokens"` | `finish_reason: "length"` |
| `stopReason: "refusal"` | `finish_reason: "content_filter"` |
| `{ model, content, stopReason, usage }` | `choices[0].message.content`, `choices[0].finish_reason`, `usage` |
| `responseFormat: { type, name, schema }` | `response_format: { type: "json_schema", json_schema: { name, schema } }` |
| platform errors (`{ error: { code, message } }`) | OpenAI errors (`{ error: { message, type, param, code } }`) |

The legacy route's schemas are still in the [app API reference](./api-reference).

## Storing data

`/_api/data/*` is three stores with different access rules, not one general
key-value store:

```
PUT    /_api/data/user/:key          store a value for the signed-in user
GET    /_api/data/user/:key          read it back
DELETE /_api/data/user/:key
GET    /_api/data/user               list this user's keys
POST   /_api/data/collections/:name  append one item  → 201, empty body
GET    /_api/data/shared/:key        app-wide, readable by every user
PUT    /_api/data/shared/:key        compare-and-swap — see below
POST   /_api/data/shared/query       read up to 100 shared documents
GET    /_api/data/shared?prefix=p    list keys under a granted prefix
```

- **`user`** (`data.user: true`) is a private store per signed-in user, kept
  separate by the database itself. A `public` app has no user store and gets
  `403`.
- **`collections`** are **append-only and can't be read from the app**. There
  is no list, get, or delete call. They suit a signup form, a feedback box, or
  a survey. The owner reads the collection in the portal. Anonymous visitors to
  a `public` app can append.
- **`shared`** keys are visible to everyone who can open the app. Never put
  anything user-specific or sensitive in them.

Values are any JSON up to **64 KiB**. Keys, prefixes, and collection names are
identifiers, not prose: printable ASCII (`0x20`–`0x7E`), 1–256 characters, with
no leading or trailing space. Put human-readable text in the value.

```js
await fetch("/_api/data/user/prefs", {
  method: "PUT",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ theme: "dark" }),
});
const prefs = await (await fetch("/_api/data/user/prefs")).json();
```

### Shared writes are compare-and-swap

Every read of a `user` or `shared` key returns an `ETag: "<version>"` header.
The version is an opaque token, not a timestamp, so never parse it.

A `PUT /_api/data/shared/:key` **must** carry one of two headers:

- `If-Match: "<version>"`: write only if the value hasn't changed since you
  read it;
- `If-None-Match: *`: create the key only if it doesn't exist yet.

The responses that matter:

- **No header:** refused with `428 precondition_required`.
- **Stale version:** `412 conflict`. Someone else wrote between your read and
  your write. Re-read, apply your change again, and retry.

Neither response counts against `writesPerDay`, but always cap the number of
retries. `If-Match: *` is refused, because it guarantees nothing.

Writes to the `user` store may leave the header out, because the only race there
is one person in two tabs, and the last write winning is fine. If you do send
it, it is honored.

```js
// Read, modify, write with If-Match, and retry on 412.
async function updateShared(key, mutate) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(`/_api/data/shared/${key}`);
    // A failed read is not "key absent": treat only 404 as missing.
    if (!res.ok && res.status !== 404) throw new Error(`read failed: ${res.status}`);
    const current = res.status === 404 ? undefined : (await res.json()).value;
    const etag = res.headers.get("etag"); // null when the key doesn't exist yet
    const put = await fetch(`/_api/data/shared/${key}`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        ...(etag ? { "if-match": etag } : { "if-none-match": "*" }),
      },
      body: JSON.stringify(mutate(current)),
    });
    if (put.ok) return;
    if (put.status !== 412) throw new Error(`shared write failed: ${put.status}`);
    // 412: another write won; the next loop re-reads its value.
  }
  throw new Error(`"${key}" is contended — gave up after 3 attempts`);
}
```

The [`oversell` example](https://github.com/AZX-PBC-OSS/helix/tree/main/examples/oversell)
uses this loop to keep a stock count correct under concurrent buyers.

If a key is in `sharedWrite` but not `sharedRead`, the app can't read it
(`GET` answers `403`), so the loop above can't work. The `412` response still
includes the current version: retry once with
`if-match: "<error.details.currentVersion>"`. That overwrites a value you never
saw, so prefer granting `sharedRead` on any key the app writes.

### Prefix grants and listing

The literal `sharedRead` and `sharedWrite` lists are fixed in the manifest. An
app whose records are created by users, such as one key per submission
(`record:<id>`), can't list those ids in advance. Prefix grants solve that:

- **`sharedReadPrefixes` / `sharedWritePrefixes`** cover every key that starts
  with the prefix. The match is an exact "starts with"; there are no wildcards.
- They also allow **listing**. A list returns keys and versions but never
  values, 200 keys per page.

```js
// Create a record under a new random key. If-None-Match: * guarantees that
// if two writers somehow chose the same id, only one succeeds.
const id = crypto.randomUUID();
await fetch(`/_api/data/shared/record:${id}`, {
  method: "PUT",
  headers: { "content-type": "application/json", "if-none-match": "*" },
  body: JSON.stringify(record),
});

// List the records with one call. Don't keep your own "index" key: it is
// capped at 64 KiB, and concurrent creations would overwrite each other.
const page = await (await fetch("/_api/data/shared?prefix=record:")).json();
// page = { keys: [{ key, version, updatedAt }, ...], nextCursor? }
// Pass nextCursor back as ?cursor=… until it is absent. A listed version is a
// valid If-Match value, so you can update a key without reading it first.
```

Listing rules:

- The prefix you list must be covered by a `sharedReadPrefixes` grant, either
  equal to it or narrower.
- A literal `sharedRead` grant does not allow listing.
- There is no way to list without a prefix.
- A `403` on a list means the prefix isn't granted. That is the limit on what
  the app can enumerate, and the attempt is audited.

A write prefix requires a `writesPerDay` budget. Each call can create a new key,
and shared keys can't be deleted yet, so the manifest refuses
`sharedWritePrefixes` without that budget. Read prefixes need no budget.

## Calling external APIs

The page's [CSP](./serving-and-csp) sets `connect-src 'self'`, so the app can't
`fetch()` a third-party origin directly. There are two ways around that, and
both need a manifest grant:

- **The fetch proxy (`fetch.origins`)** is the recommended route. Put the
  absolute target URL after `/_api/fetch/`:

  ```js
  const r = await fetch("/_api/fetch/https://api.github.com/repos/vercel/next.js");
  ```

  The method, safelisted request headers, and body pass through. The
  [generated API reference](./api-reference) lists the forwarded headers. The
  platform:
  - injects the origin's stored `connection` credential, or the signed-in
    user's own token for a provider-bound origin (see
    [Connected accounts](./connected-accounts));
  - blocks private, loopback, and cloud-metadata addresses;
  - refuses redirects;
  - streams the response back incrementally without buffering, with
    `Cache-Control: no-store`, dropping the upstream's own cache headers
    (`Cache-Control`, `Expires`, and the CDN-targeted ones).

  The app's own `cookie` and `authorization` headers are never forwarded. Calls
  are always audited and metered. The [daily request cap](./manifest#daily-limits)
  (`fetch.requestsPerDay`) is optional. If you omit it, the proxy has no daily
  request cap.

  Server-sent events work through the proxy as a normal streamed response.
  Consume them with `fetch` and `response.body.getReader()`. Cancelling the
  fetch with `AbortController` or cancelling the reader closes the stream and
  propagates the disconnect upstream. The body cap and the default 120 second
  inactivity timeout still apply. `EventSource` is not rewritten by the fetch
  shim and remains outside it.

  One header is worth calling out: `Idempotency-Key` is forwarded unchanged,
  including on `POST`. For an upstream that supports it, reuse the same key for
  retries of one logical create or update so the upstream can deduplicate them.
  The platform never generates, stores, or replays a key, and the header never
  makes it retry a call. Choosing whether to retry is yours, apart from the
  bounded service-account authentication recovery described below.

- **`externalOrigins`** adds an origin to the page's `connect-src` and
  `img-src` CSP directives so the browser calls it directly. Use it only for
  public, keyless APIs that allow cross-origin requests. WebSocket and direct
  `EventSource` URLs are not rewritten by the fetch shim, so they need this
  route. Server-sent events consumed with `fetch` do go through the proxy;
  `EventSource` is not a supported way to consume them through it, because
  reconnect `Last-Event-ID` is not forwarded. Image, form, and font loads are
  outside the shim; `img-src` takes this grant, `form-action` stays `'self'`,
  and `font-src` keeps its fixed list.

### The fetch shim

With `shim: { fetch: true }` in the manifest, the platform adds a small script
to your HTML. It patches `fetch` and `XMLHttpRequest` so calls to granted
origins are routed through `/_api/fetch/<url>` automatically. This helps when
porting code that already calls a third-party API directly. In new code, write
the `/_api/fetch/` path yourself: it is explicit, and it works without the shim.
The older spelling `fetch.shim: true` still works.

## Background jobs

`/_api/jobs/*` starts platform-provided work that keeps running after the page
closes, such as a fetch whose JSON result you collect later. Your app submits
the job, polls its status, reads the result, and can cancel it. See
[Background jobs](/apps/jobs).

## Offline

An app can ask the platform for a service worker so it starts with no network.
See [Offline](./serving-and-csp#offline) for the build changes that requires.

## What to build with

The [example apps](https://github.com/AZX-PBC-OSS/helix/tree/main/examples)
are small, deployable references for each capability:

| Example | Shows |
| --- | --- |
| `hello-world` | The smallest deployable bundle |
| `chatbot` | Streaming an LLM through the gateway |
| `waitlist` | A public app with a write-only collection |
| `oversell` | The compare-and-swap write pattern |
| `fetch-proxy` | Calling the GitHub API with an injected key |
| `offline` | The offline service worker |

## Service-account OAuth connections

An owner can configure **Service account OAuth** under Connection secrets, then
bind the secret name to a proxied API origin and request approval. Administrators
can also grant a global service-account secret to several apps. The app calls the
existing `/_api/fetch/<url>` gateway; it must never collect passwords, exchange
tokens, or add an Authorization header itself.

Every caller uses the configured service account's upstream permissions. Choose
an account whose access is appropriate for everyone who can use the app. The
platform supports client credentials and, for legacy APIs, password grants with
refresh and automatic grant fallback. Prefer client credentials when supported.

The platform can retry a read once after a clear authentication rejection. POST
reads require the owner to configure and obtain approval for their exact paths;
those request bodies are limited to 256 KiB. Other writes are not replayed.
Permission denials and ambiguous network failures do not trigger automatic retries.
Temporary authentication failures return 503; an owner can inspect the connection
status and rotate rejected credentials in the portal. Replacing configuration
requires a new approval even when the secret name stays the same.

## Read shared documents in batches

Send JSON to `POST /_api/data/shared/query` from your app origin. For a cold
load, start with `{"prefix":"record:"}`. Pass the returned `nextCursor` as
`cursor` with the same prefix until it is absent. Each page reads the current
data in key order. Set `limit` to request fewer than the default 100 rows.
The prefix must fall under a granted shared read prefix.

For cached data, list key metadata first and request only changed keys in
groups of up to 100 distinct keys, for example
`{"keys":["record:2","record:5"]}`. One unauthorized key rejects the entire
batch with 403. Missing keys are omitted. Found keys retain request order.

Both forms return `rows` containing `key`, `value`, `updatedAt` and `version`.
A stored null still has a row. Quote the version when sending `If-Match`.
