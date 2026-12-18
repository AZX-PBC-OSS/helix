---
title: App manifest
description: "The per-app declaration of what an app may do: models, app-data scopes and prefixes, fetch origins with connections or OAuth providers, injected helpers, offline, visibility, and budgets — what applies immediately, what queues for approval, and how the gateway enforces it."
---

# The app manifest

Every app has a manifest that declares what it is allowed to do. The portal
stores it, and the gateway checks it on every call, so nothing an app does at
runtime can go beyond its manifest.

The manifest exists **before any code is deployed**. You edit it on the
portal's Capabilities tab, or with `GET`/`PUT /api/v1/apps/<slug>/manifest` on
the portal API.

A capability you didn't declare answers `403`. That is the expected failure,
not a bug.

## What an app can ask for

```jsonc
{
  "app": "my-app", // the slug
  // internal | password | public, or { "mode": "group", "groupIds": ["<id>", ...] }
  // for "members of any of these directory groups" (at most 10). Set group
  // visibility from the portal's Access tab, which has a picker.
  "visibility": { "mode": "internal" },
  "capabilities": {
    "llm": {
      "models": ["claude-haiku-4-5"], // exact ids; anything else is 403 model_not_allowed
      "dollarsPerDay": 5 // required daily spend cap in USD when models are enabled
    },
    "data": {
      "user": true, // a private store for each signed-in user
      "collections": ["signups"], // append-only; the app can't read them back
      "sharedRead": ["config"], // app-wide keys every user can read
      "sharedWrite": [], // writing a key does not grant reading it
      "sharedReadPrefixes": ["record:"], // every key starting with this prefix
      "sharedWritePrefixes": ["record:"], // same, for writes; REQUIRES writesPerDay
      "writesPerDay": 10000,
      "bytesPerDay": 50000000 // accepted but not enforced
    },
    "mcp": [], // accepted but not enforced yet: no MCP transport exists
    "externalOrigins": [], // origins the browser may call directly (adds them to the CSP)
    "fetch": {
      "origins": [
        { "origin": "https://api.github.com" }, // proxied, no credential
        { "origin": "https://api.stripe.com", "connection": "stripe-test" }, // stored secret, added server-side
        { "origin": "https://app.acme.example", "provider": "acme", "required": true } // the user's own OAuth connection
      ],
      "requestsPerDay": 10000 // optional daily request cap; omit for no daily cap
    },
    "shim": { "fetch": false, "connect": false }, // helper scripts the platform adds to your HTML
    "offline": { "scope": "/app/" }, // a service worker supplied by the platform
    "jobs": { "types": ["jobs:fetch"] } // background job types; jobs:fetch calls go through fetch.origins
  }
}
```

Every capability is an explicit grant; nothing is implied. An app with no `llm`
block can't call the model gateway, and an app with no `fetch` block can't
proxy an outbound call, and an app with no `jobs` block can't start a
[background job](./jobs).

What each capability does at runtime:

- `llm`, `data`, and `fetch`: [the `/_api` gateway](./gateway).
- `externalOrigins` and `offline`: [Serving rules and CSP](./serving-and-csp).
- `shim.fetch`: [the fetch shim](./gateway#the-fetch-shim).
- `shim.connect` and `provider` origins: [Connected accounts](./connected-accounts).
- `jobs`: [Background jobs](./jobs).

### Values that depend on your deployment

These are set by your deployment's operator, and `helix capabilities` lists
them:

- the model ids allowed in `llm.models`;
- the named `connection` secrets you can reference;
- the OAuth `provider` refs you can bind, and the API origins each one covers;
- the job types you can list in `jobs.types`;
- which visibility modes are allowed.

Use those names exactly. Don't guess them.

### Connections and providers

A fetch origin can carry one source of credentials, never both:

- **`connection`** names a secret the platform stores. The proxy adds it to every
  call to that origin, whoever is signed in. You never see its value, and
  credentials never go in app code or in the manifest.
- **`provider`** names an OAuth connection provider. The proxy adds **the
  signed-in user's own** token, so each user brings their own access. See
  [Connected accounts](./connected-accounts).

## Daily limits

The portal's **Daily request cap** is `fetch.requestsPerDay`. Leave it off
or omit the field to keep metering requests without imposing a daily cap.
To set a cap, enter a positive whole number. The example above allows
10,000 requests per day across all approved origins, including calls from
background jobs.

| Manifest field | When required | If omitted |
| --- | --- | --- |
| `fetch.requestsPerDay` | Optional | No daily proxy request cap |
| `data.writesPerDay` | Required when `data.sharedWritePrefixes` contains any prefixes | Otherwise, no daily write cap |
| `data.bytesPerDay` | Optional | No byte cap. The gateway does not enforce this field even when set. |
| `llm.dollarsPerDay` | Required in every `llm` block | Omit the entire block to disable LLM access. |

Older apps with models but no saved spend cap use $10/day. The portal shows
that amount until you choose another positive cap. New grants and manifest
updates must include a positive cap whenever they include `llm`.

Data reads don't count toward the write budget. Once a daily cap is reached,
the gateway refuses new requests covered by that cap with
[HTTP 429](./errors). Removing an optional cap while keeping the capability requires
admin approval.

## Visibility

An app is one of:

| Mode | Who can open it |
| --- | --- |
| `internal` | Signed-in users of the deployment (the default) |
| `group` | Members of specific directory groups |
| `password` | Anyone with the shared passphrase (only if the deployment allows it) |
| `public` | Anyone, no sign-in (only if the deployment allows it) |

## Approvals

Create the app with baseline permissions first. If any grant needs approval
or visibility is public, creation fails with HTTP 400. No app or approval
request is created. Retry without those permissions, then request them in
**Capabilities** or **Access**.

Changes inside your deployment's **baselines** apply immediately. The baselines
are the curated models and approval thresholds for LLM spend, data writes, data bytes,
and proxied requests; `helix capabilities` shows the numbers.

These changes are filed as an approval request for a platform admin instead:

- any `externalOrigins` entry;
- any `fetch.origins` entry;
- any `mcp` server;
- any `sharedReadPrefixes` or `sharedWritePrefixes` entry, since one prefix
  covers any number of keys;
- going `public`;
- a model outside the curated set;
- any budget above its baseline.

Plan for the wait. Don't design around it by, for example, hardcoding a key in
the bundle. The portal tells you which kind of change you are submitting before
you submit it.

Two more rules:

- **Reducing privilege never needs approval.** Removing a grant, lowering a
  budget, or going from public back to internal all apply immediately.
- **Removing an optional request or write cap requires approval** if you
  keep the grant. To remove the LLM spend cap, remove the entire `llm` block.

Changes within the baseline apply immediately. Changes that need approval
go into one pending request. If your first LLM cap needs approval, new models
wait for that approval too.

A write prefix also requires a `writesPerDay` budget. The manifest refuses
`sharedWritePrefixes` without one (a `400` naming the field), because each write
under a prefix can create a new key.

## Where this is enforced

The gateway checks the manifest on every request:

- each LLM call against the model list and the budget;
- each data call against the key, prefix, and collection grants;
- each proxied call against the origin list;
- each page load against the CSP built from the manifest.

Data keys (collection names, shared keys, and prefixes) must be printable
ASCII, so what the admin sees in the approval diff is exactly what was stored.

The schema is in [`packages/shared/src/manifest.ts`](https://github.com/AZX-PBC-OSS/helix/blob/main/packages/shared/src/manifest.ts).
