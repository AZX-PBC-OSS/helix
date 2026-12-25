export interface paths {
  "/_api/me": {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /**
     * Read the signed-in user
     * @description How a static app learns who is signed in: the principal id, display name and email address, and nothing else. Use `id` to key data; never display it.
     *
     *     Requires the app's session.
     */
    get: operations["getMe"];
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  "/_api/llm/chat": {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /**
     * Run a chat completion (legacy)
     * @description **Legacy: do not use in new code.** Call `POST /_api/openai/v1/chat/completions` instead; it serves the same models under the same policy, budget and metering, and existing callers of this route should move to it. The platform's provider-neutral LLM call. `model` must be on the app's manifest allowlist; the edge routes it to the vendor that serves it and meters the call against the app's budget. The request must carry the app's own `Origin` (CSRF check).
     *
     *     Public apps accept anonymous callers; every other visibility mode requires the app's session.
     */
    post: operations["llmChat"];
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  "/_api/openai/v1/chat/completions": {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /**
     * Create a chat completion (OpenAI-compatible)
     * @description The recommended way to call a model, for every model the deployment serves, Claude included. An OpenAI-compatible subset over the same policy, budget and metering as the legacy `/_api/llm/chat`. Point an OpenAI client's `baseURL` at `<app origin>/_api/openai/v1`; the session cookie authenticates, and the SDK's `apiKey` is ignored. Errors raised by this surface use OpenAI's error envelope; the session gate's 401, JSON body-parser errors, and the edge's 500 keep the platform's `ApiError` envelope. Routing failures may return plain text or HTML.
     *
     *     Supports function tools and tool results. Multimodal content, `json_object`, and the sampling parameters the platform cannot honor (`n` other than 1, `seed`, `logit_bias`, the penalties, `logprobs`) are refused with a 400 rather than dropped. The request must carry the app's own `Origin` (CSRF check).
     *
     *     Public apps accept anonymous callers; every other visibility mode requires the app's session.
     */
    post: operations["createOpenAiChatCompletion"];
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  "/_api/openai/v1/models": {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /**
     * List the app's models (OpenAI-compatible)
     * @description The recommended way to call a model, for every model the deployment serves, Claude included. An OpenAI-compatible subset over the same policy, budget and metering as the legacy `/_api/llm/chat`. Point an OpenAI client's `baseURL` at `<app origin>/_api/openai/v1`; the session cookie authenticates, and the SDK's `apiKey` is ignored. Errors raised by this surface use OpenAI's error envelope; the session gate's 401, JSON body-parser errors, and the edge's 500 keep the platform's `ApiError` envelope. Routing failures may return plain text or HTML.
     *
     *     Lists the models on the app's own allowlist, not the platform catalogue.
     *
     *     Public apps accept anonymous callers; every other visibility mode requires the app's session.
     */
    get: operations["listOpenAiModels"];
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  "/_api/data/user/{key}": {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /**
     * Read a user-scoped value
     * @description User scope: each signed-in user's own keys, invisible to every other user. Unavailable to anonymous visitors of public apps.
     *
     *     Requires the app's session.
     */
    get: operations["getUserData"];
    /**
     * Write a user-scoped value
     * @description User scope: each signed-in user's own keys, invisible to every other user. Unavailable to anonymous visitors of public apps.
     *
     *     Last write wins unless the request states a precondition (`If-Match` or `If-None-Match: *`). The request must carry the app's own `Origin` (CSRF check).
     *
     *     Requires the app's session.
     */
    put: operations["putUserData"];
    post?: never;
    /**
     * Delete a user-scoped value
     * @description User scope: each signed-in user's own keys, invisible to every other user. Unavailable to anonymous visitors of public apps.
     *
     *     The request must carry the app's own `Origin` (CSRF check).
     *
     *     Requires the app's session.
     */
    delete: operations["deleteUserData"];
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  "/_api/data/user": {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /**
     * List the caller's user-scoped keys
     * @description User scope: each signed-in user's own keys, invisible to every other user. Unavailable to anonymous visitors of public apps.
     *
     *     Keys and write times only, never values.
     *
     *     Requires the app's session.
     */
    get: operations["listUserData"];
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  "/_api/data/collections/{name}": {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /**
     * Append an item to a collection
     * @description Collections are write-only: an app can append items, and only the app's owner can read them, in the portal. There is no read, list or delete route, and the response carries no item id. Anonymous visitors of public apps may append. The request must carry the app's own `Origin` (CSRF check).
     *
     *     Public apps accept anonymous callers; every other visibility mode requires the app's session.
     */
    post: operations["appendCollectionItem"];
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  "/_api/data/shared/query": {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /**
     * Read shared documents by keys or prefix
     * @description Supply 1–100 distinct readable keys in request order (missing keys omitted), or a granted prefix with optional cursor and limit (default 100). Requires same origin. Returns versions for conditional writes.
     *
     *     Public apps accept anonymous callers; every other visibility mode requires the app's session.
     */
    post: operations["querySharedData"];
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  "/_api/data/shared": {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /**
     * List shared keys under a prefix
     * @description Shared scope: app-wide keys every visitor the app admits can reach, limited to the keys and prefixes the app's manifest grants.
     *
     *     The prefix must be covered by one of the app's shared-read prefix grants; a literal key grant does not allow listing. Returns at most 200 keys per page, with versions and write times but no values.
     *
     *     Public apps accept anonymous callers; every other visibility mode requires the app's session.
     */
    get: operations["listSharedData"];
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  "/_api/data/shared/{key}": {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /**
     * Read a shared value
     * @description Shared scope: app-wide keys every visitor the app admits can reach, limited to the keys and prefixes the app's manifest grants.
     *
     *     Public apps accept anonymous callers; every other visibility mode requires the app's session.
     */
    get: operations["getSharedData"];
    /**
     * Write a shared value
     * @description Shared scope: app-wide keys every visitor the app admits can reach, limited to the keys and prefixes the app's manifest grants.
     *
     *     Every shared write must state a precondition: `If-Match: "<version>"` from the last read, or `If-None-Match: *` to create the key. The request must carry the app's own `Origin` (CSRF check).
     *
     *     Public apps accept anonymous callers; every other visibility mode requires the app's session.
     */
    put: operations["putSharedData"];
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  "/_api/connections/{ref}/start": {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /**
     * Open the consent flow for a provider
     * @description The entry to the consent popup: a same-origin browser navigation, not a `fetch`. Open it in a popup (the `window.helix.connect` helper does). With a usable session and a provider the app binds, the popup is redirected to the auth-host consent entry, which signs the browser in and then sends it to the provider's authorize URL; every other outcome renders a terminal page that posts its outcome to the opener.
     *
     *     The navigation must be same-origin: `Sec-Fetch-Site`, when sent, must be `same-origin`, and `Origin` or `Referer` must name the app's own origin. A shared-password session cannot connect accounts and is treated as signed out.
     *
     *     Requires the app's session.
     */
    get: operations["startConnection"];
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  "/_api/connections/attempt/cancel": {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /**
     * Acknowledge a closed consent popup
     * @description The connect helper calls this when the consent popup closed without posting an outcome, so a late completion of that attempt cannot succeed. Only attempts this caller started can be cancelled. The request must carry the app's own `Origin` (CSRF check).
     *
     *     Requires the app's session.
     */
    post: operations["cancelConnectionAttempt"];
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  "/_api/connections/{ref}/status": {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /**
     * Read the caller's connection status for a provider
     * @description Whether the signed-in user's next call to this provider will be sent with their connection, from the platform's own records; no call is made to the provider. `connected`: it will. `not_connected`: it would be refused with `connection_required`, so offer Connect. `not_available`: the app does not bind this provider, or the provider is not available. A shared-password session is treated as signed out.
     *
     *     Requires the app's session.
     */
    get: operations["getConnectionStatus"];
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  "/_api/fetch/{path}": {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /**
     * Proxy a GET request to an external origin
     * @description Calls an external origin the app's manifest grants, through the platform. Put the whole target URL after the prefix, either raw or percent-encoded: `fetch('/_api/fetch/https://api.example.com/v1/items?q=1')`. The call is same-origin, so it needs no CSP change. When the grant has a connection secret or a delegated user connection, the platform adds the credential; the app never sees it.
     *
     *     The method, the body and these request headers are forwarded: `accept`, `accept-language`, `anthropic-version`, `content-type`, `idempotency-key`, `if-modified-since`, `if-none-match`, `user-agent`. Every other header, `Cookie` and `Authorization` included, is dropped. The edge also reads `Origin` (it must be the app's own, a CSRF check), the session cookie, and `Content-Length` (a declared body over the size cap is refused before the call).
     *
     *     The upstream's response comes back with its own status, headers and body, streamed. The platform removes `Set-Cookie`, `Location`, credential and hop-by-hop headers, and caching headers, and answers `Cache-Control: no-store`. Upstream redirects are not followed. A body over the size cap is truncated, because the status is already sent.
     *
     *     When the platform refuses a call instead, the body is a `FetchProxyError` JSON object: `{ code, message }`, with `provider` on the delegated-connection codes. The statuses below list the refusals; the platform's connection service can also answer `connection_required` (403), `replay` (409), `provider_misconfigured` (502) and `provider_unavailable` (503) with the same shape.
     *
     *     Public apps accept anonymous callers; every other visibility mode requires the app's session.
     */
    get: operations["fetchProxyGet"];
    /**
     * Proxy a PUT request to an external origin
     * @description Calls an external origin the app's manifest grants, through the platform. Put the whole target URL after the prefix, either raw or percent-encoded: `fetch('/_api/fetch/https://api.example.com/v1/items?q=1')`. The call is same-origin, so it needs no CSP change. When the grant has a connection secret or a delegated user connection, the platform adds the credential; the app never sees it.
     *
     *     The method, the body and these request headers are forwarded: `accept`, `accept-language`, `anthropic-version`, `content-type`, `idempotency-key`, `if-modified-since`, `if-none-match`, `user-agent`. Every other header, `Cookie` and `Authorization` included, is dropped. The edge also reads `Origin` (it must be the app's own, a CSRF check), the session cookie, and `Content-Length` (a declared body over the size cap is refused before the call).
     *
     *     The upstream's response comes back with its own status, headers and body, streamed. The platform removes `Set-Cookie`, `Location`, credential and hop-by-hop headers, and caching headers, and answers `Cache-Control: no-store`. Upstream redirects are not followed. A body over the size cap is truncated, because the status is already sent.
     *
     *     When the platform refuses a call instead, the body is a `FetchProxyError` JSON object: `{ code, message }`, with `provider` on the delegated-connection codes. The statuses below list the refusals; the platform's connection service can also answer `connection_required` (403), `replay` (409), `provider_misconfigured` (502) and `provider_unavailable` (503) with the same shape.
     *
     *     Public apps accept anonymous callers; every other visibility mode requires the app's session.
     */
    put: operations["fetchProxyPut"];
    /**
     * Proxy a POST request to an external origin
     * @description Calls an external origin the app's manifest grants, through the platform. Put the whole target URL after the prefix, either raw or percent-encoded: `fetch('/_api/fetch/https://api.example.com/v1/items?q=1')`. The call is same-origin, so it needs no CSP change. When the grant has a connection secret or a delegated user connection, the platform adds the credential; the app never sees it.
     *
     *     The method, the body and these request headers are forwarded: `accept`, `accept-language`, `anthropic-version`, `content-type`, `idempotency-key`, `if-modified-since`, `if-none-match`, `user-agent`. Every other header, `Cookie` and `Authorization` included, is dropped. The edge also reads `Origin` (it must be the app's own, a CSRF check), the session cookie, and `Content-Length` (a declared body over the size cap is refused before the call).
     *
     *     The upstream's response comes back with its own status, headers and body, streamed. The platform removes `Set-Cookie`, `Location`, credential and hop-by-hop headers, and caching headers, and answers `Cache-Control: no-store`. Upstream redirects are not followed. A body over the size cap is truncated, because the status is already sent.
     *
     *     When the platform refuses a call instead, the body is a `FetchProxyError` JSON object: `{ code, message }`, with `provider` on the delegated-connection codes. The statuses below list the refusals; the platform's connection service can also answer `connection_required` (403), `replay` (409), `provider_misconfigured` (502) and `provider_unavailable` (503) with the same shape.
     *
     *     Public apps accept anonymous callers; every other visibility mode requires the app's session.
     */
    post: operations["fetchProxyPost"];
    /**
     * Proxy a DELETE request to an external origin
     * @description Calls an external origin the app's manifest grants, through the platform. Put the whole target URL after the prefix, either raw or percent-encoded: `fetch('/_api/fetch/https://api.example.com/v1/items?q=1')`. The call is same-origin, so it needs no CSP change. When the grant has a connection secret or a delegated user connection, the platform adds the credential; the app never sees it.
     *
     *     The method, the body and these request headers are forwarded: `accept`, `accept-language`, `anthropic-version`, `content-type`, `idempotency-key`, `if-modified-since`, `if-none-match`, `user-agent`. Every other header, `Cookie` and `Authorization` included, is dropped. The edge also reads `Origin` (it must be the app's own, a CSRF check), the session cookie, and `Content-Length` (a declared body over the size cap is refused before the call).
     *
     *     The upstream's response comes back with its own status, headers and body, streamed. The platform removes `Set-Cookie`, `Location`, credential and hop-by-hop headers, and caching headers, and answers `Cache-Control: no-store`. Upstream redirects are not followed. A body over the size cap is truncated, because the status is already sent.
     *
     *     When the platform refuses a call instead, the body is a `FetchProxyError` JSON object: `{ code, message }`, with `provider` on the delegated-connection codes. The statuses below list the refusals; the platform's connection service can also answer `connection_required` (403), `replay` (409), `provider_misconfigured` (502) and `provider_unavailable` (503) with the same shape.
     *
     *     Public apps accept anonymous callers; every other visibility mode requires the app's session.
     */
    delete: operations["fetchProxyDelete"];
    /**
     * Proxy a OPTIONS request to an external origin
     * @description Calls an external origin the app's manifest grants, through the platform. Put the whole target URL after the prefix, either raw or percent-encoded: `fetch('/_api/fetch/https://api.example.com/v1/items?q=1')`. The call is same-origin, so it needs no CSP change. When the grant has a connection secret or a delegated user connection, the platform adds the credential; the app never sees it.
     *
     *     The method, the body and these request headers are forwarded: `accept`, `accept-language`, `anthropic-version`, `content-type`, `idempotency-key`, `if-modified-since`, `if-none-match`, `user-agent`. Every other header, `Cookie` and `Authorization` included, is dropped. The edge also reads `Origin` (it must be the app's own, a CSRF check), the session cookie, and `Content-Length` (a declared body over the size cap is refused before the call).
     *
     *     The upstream's response comes back with its own status, headers and body, streamed. The platform removes `Set-Cookie`, `Location`, credential and hop-by-hop headers, and caching headers, and answers `Cache-Control: no-store`. Upstream redirects are not followed. A body over the size cap is truncated, because the status is already sent.
     *
     *     When the platform refuses a call instead, the body is a `FetchProxyError` JSON object: `{ code, message }`, with `provider` on the delegated-connection codes. The statuses below list the refusals; the platform's connection service can also answer `connection_required` (403), `replay` (409), `provider_misconfigured` (502) and `provider_unavailable` (503) with the same shape.
     *
     *     Public apps accept anonymous callers; every other visibility mode requires the app's session.
     */
    options: operations["fetchProxyOptions"];
    head?: never;
    /**
     * Proxy a PATCH request to an external origin
     * @description Calls an external origin the app's manifest grants, through the platform. Put the whole target URL after the prefix, either raw or percent-encoded: `fetch('/_api/fetch/https://api.example.com/v1/items?q=1')`. The call is same-origin, so it needs no CSP change. When the grant has a connection secret or a delegated user connection, the platform adds the credential; the app never sees it.
     *
     *     The method, the body and these request headers are forwarded: `accept`, `accept-language`, `anthropic-version`, `content-type`, `idempotency-key`, `if-modified-since`, `if-none-match`, `user-agent`. Every other header, `Cookie` and `Authorization` included, is dropped. The edge also reads `Origin` (it must be the app's own, a CSRF check), the session cookie, and `Content-Length` (a declared body over the size cap is refused before the call).
     *
     *     The upstream's response comes back with its own status, headers and body, streamed. The platform removes `Set-Cookie`, `Location`, credential and hop-by-hop headers, and caching headers, and answers `Cache-Control: no-store`. Upstream redirects are not followed. A body over the size cap is truncated, because the status is already sent.
     *
     *     When the platform refuses a call instead, the body is a `FetchProxyError` JSON object: `{ code, message }`, with `provider` on the delegated-connection codes. The statuses below list the refusals; the platform's connection service can also answer `connection_required` (403), `replay` (409), `provider_misconfigured` (502) and `provider_unavailable` (503) with the same shape.
     *
     *     Public apps accept anonymous callers; every other visibility mode requires the app's session.
     */
    patch: operations["fetchProxyPatch"];
    trace?: never;
  };
  "/_api/jobs/{server}/types/{type}": {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /**
     * Submit a job
     * @description Background jobs run platform-owned job types for the app, asynchronously. Only a signed-in user may submit or read jobs; anonymous visitors and shared-password sessions are refused with 403 `forbidden`, and a job is visible only to the user who submitted it.
     *
     *     The body is the job's input, forwarded byte for byte. Send an `Idempotency-Key` to make a retry safe: a repeat with the same key and input returns the original job. Submissions are charged against the app's submission budget whatever their outcome. The request must carry the app's own `Origin` (CSRF check).
     *
     *     Refusals the jobs service makes are forwarded with their own status and a `JobRequestError` body; the statuses below list the ones a caller should expect.
     *
     *     Requires the app's session.
     */
    post: operations["submitJob"];
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  "/_api/jobs/{server}/{jobId}": {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /**
     * Read a job's state
     * @description Background jobs run platform-owned job types for the app, asynchronously. Only a signed-in user may submit or read jobs; anonymous visitors and shared-password sessions are refused with 403 `forbidden`, and a job is visible only to the user who submitted it.
     *
     *     The complete latest state of the job: poll this until `status` is terminal.
     *
     *     Refusals the jobs service makes are forwarded with their own status and a `JobRequestError` body; the statuses below list the ones a caller should expect.
     *
     *     Requires the app's session.
     */
    get: operations["getJob"];
    put?: never;
    post?: never;
    /**
     * Request a job's cancellation
     * @description Background jobs run platform-owned job types for the app, asynchronously. Only a signed-in user may submit or read jobs; anonymous visitors and shared-password sessions are refused with 403 `forbidden`, and a job is visible only to the user who submitted it.
     *
     *     Records the request durably; the job may still finish first. The request must carry the app's own `Origin` (CSRF check).
     *
     *     Refusals the jobs service makes are forwarded with their own status and a `JobRequestError` body; the statuses below list the ones a caller should expect.
     *
     *     Requires the app's session.
     */
    delete: operations["cancelJob"];
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  "/_api/jobs/{server}/{jobId}/result": {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /**
     * Read a finished job's result
     * @description Background jobs run platform-owned job types for the app, asynchronously. Only a signed-in user may submit or read jobs; anonymous visitors and shared-password sessions are refused with 403 `forbidden`, and a job is visible only to the user who submitted it.
     *
     *     The result of a succeeded job, until it expires.
     *
     *     Refusals the jobs service makes are forwarded with their own status and a `JobRequestError` body; the statuses below list the ones a caller should expect.
     *
     *     Requires the app's session.
     */
    get: operations["getJobResult"];
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
}
export type webhooks = Record<string, never>;
export interface components {
  schemas: {
    /** @description The platform's error envelope. */
    ApiError: {
      error: {
        code: components["schemas"]["ApiErrorCode"];
        message: string;
        details?: unknown;
      };
    };
    /** @enum {string} */
    ApiErrorCode:
      | "validation_failed"
      | "not_found"
      | "slug_taken"
      | "bundle_invalid"
      | "unauthorized"
      | "forbidden"
      | "conflict"
      | "confirmation_required"
      | "model_not_allowed"
      | "quota_exceeded"
      | "rate_limited"
      | "precondition_required"
      | "capability_unavailable"
      | "internal";
    /** @description OpenAI's error envelope. */
    OpenAiError: {
      error: {
        message: string;
        type: string;
        param: string | null;
        code: string | null;
      };
    };
    /** @description A stored value's key and write time. */
    DataPutResponse: {
      key: string;
      /** Format: date-time */
      updatedAt: string;
    };
    /** @description A stated write precondition did not hold. Re-read and retry. */
    DataConflictError: {
      error: {
        /** @constant */
        code: "conflict";
        message: string;
        details: {
          currentVersion: string | null;
        };
      };
    };
    /** @description A stored value. */
    DataGetResponse: {
      key: string;
      /** @description The stored JSON value, as written. */
      value: unknown;
    };
    /** @description The caller's user-scoped keys, without values. */
    DataKeyList: {
      keys: {
        key: string;
        /** Format: date-time */
        updatedAt: string;
      }[];
    };
    /** @description One page of shared keys under a prefix. */
    SharedKeyPage: {
      keys: {
        key: string;
        /** @description The value's opaque version. Send it back as `If-Match: "<version>"`. */
        version: string;
        /** Format: date-time */
        updatedAt: string;
      }[];
      /** @description Pass as `cursor` to read the next page. Absent on the last page. */
      nextCursor?: string;
    };
    /** @description A fetch-proxy refusal. */
    FetchProxyError: {
      /** @enum {string} */
      code:
        | "forbidden"
        | "rate_limited"
        | "bad_target"
        | "blocked"
        | "too_large"
        | "replay"
        | "upstream_error"
        | "connection_required"
        | "provider_unavailable"
        | "provider_misconfigured"
        | "service_account_unavailable"
        | "service_account_rejected";
      message: string;
      provider?: {
        ref: string;
        displayName?: string;
      };
    };
    /** @description A jobs operation's error. */
    JobRequestError:
      | {
          /** @enum {string} */
          code:
            | "payload_invalid"
            | "execution_input_invalid"
            | "timeout"
            | "cancelled"
            | "attempts_exhausted"
            | "outbound_forbidden"
            | "outbound_quota_exceeded"
            | "delegated_unattended"
            | "upstream_error"
            | "result_invalid"
            | "result_too_large"
            | "platform_error"
            | "unauthorized"
            | "forbidden"
            | "job_not_found"
            | "idempotency_conflict"
            | "idempotency_key_invalid"
            | "payload_too_large"
            | "job_not_ready"
            | "job_terminal"
            | "result_expired"
            | "rate_limited"
            | "jobs_capacity_exceeded"
            | "job_server_unknown"
            | "jobs_disabled"
            | "jobs_unavailable";
          message: string;
        }
      | {
          /** @enum {string} */
          code:
            | "payload_invalid"
            | "execution_input_invalid"
            | "timeout"
            | "cancelled"
            | "attempts_exhausted"
            | "outbound_forbidden"
            | "outbound_quota_exceeded"
            | "delegated_unattended"
            | "upstream_error"
            | "result_invalid"
            | "result_too_large"
            | "platform_error"
            | "unauthorized"
            | "forbidden"
            | "job_not_found"
            | "idempotency_conflict"
            | "idempotency_key_invalid"
            | "payload_too_large"
            | "job_not_ready"
            | "job_terminal"
            | "result_expired"
            | "rate_limited"
            | "jobs_capacity_exceeded"
            | "job_server_unknown"
            | "jobs_disabled"
            | "jobs_unavailable";
          message: string;
          /** @enum {string} */
          status:
            | "queued"
            | "running"
            | "succeeded"
            | "failed"
            | "crashed"
            | "cancelled"
            | "expired";
          error: {
            /** @enum {string} */
            code:
              | "payload_invalid"
              | "execution_input_invalid"
              | "timeout"
              | "cancelled"
              | "attempts_exhausted"
              | "outbound_forbidden"
              | "outbound_quota_exceeded"
              | "delegated_unattended"
              | "upstream_error"
              | "result_invalid"
              | "result_too_large"
              | "platform_error";
            message: string;
          } | null;
        };
  };
  responses: never;
  parameters: never;
  requestBodies: never;
  headers: never;
  pathItems: never;
}
export type $defs = Record<string, never>;
export interface operations {
  getMe: {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    requestBody?: never;
    responses: {
      /** @description The signed-in user. */
      200: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": {
            user: {
              id: string;
              displayName: string;
              email: string | null;
            };
          };
        };
      };
      /** @description A top-level navigation (`Sec-Fetch-Mode: navigate`, or an `Accept` that includes `text/html`) without a usable session is redirected into sign-in instead of receiving the 401. */
      302: {
        headers: {
          /** @description Where the browser is sent. */
          location: string;
          [name: string]: unknown;
        };
        content?: never;
      };
      /** @description No session, or the session no longer grants access to this app (`unauthorized`), or the session is due for a refresh (`refresh_required`). Reload the page so the browser navigates through sign-in. */
      401: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description Not found. The request was not made on an app host, the app does not exist or has no live version, or this capability is not configured on this deployment. The reasons are deliberately indistinguishable.
       *
       *     - `text/plain`: `Not found`
       */
      404: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
        };
      };
      /** @description The app is archived. The response carries `Clear-Site-Data` so the browser drops the app's cached UI and storage. */
      410: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/html": unknown;
        };
      };
      /** @description An unhandled failure (`internal`). */
      500: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description The edge has not loaded the app registry yet. Retry shortly. */
      503: {
        headers: {
          /** @description Seconds to wait before retrying. */
          "retry-after": string;
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
        };
      };
    };
  };
  llmChat: {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    requestBody: {
      content: {
        "application/json": {
          tools?: {
            name: string;
            description?: string;
            parameters?: {
              [key: string]: unknown;
            };
            strict?: boolean | null;
          }[];
          toolChoice?:
            | ("auto" | "none" | "required")
            | {
                name: string;
              };
          parallelToolCalls?: boolean;
          model: string;
          messages: (
            | {
                /** @constant */
                role: "user";
                content: string;
                toolCalls?: unknown;
                toolCallId?: unknown;
              }
            | {
                /** @constant */
                role: "assistant";
                content?: string | null;
                toolCalls?: {
                  id: string;
                  name: string;
                  arguments: string;
                }[];
                toolCallId?: unknown;
              }
            | {
                /** @constant */
                role: "tool";
                content: string;
                toolCallId: string;
                toolCalls?: unknown;
              }
          )[];
          system?: string;
          maxTokens?: number;
          temperature?: number;
          topP?: number;
          stop?: string[];
          responseFormat?: {
            /** @constant */
            type: "json_schema";
            name?: string;
            schema: {
              [key: string]: unknown;
            };
          };
          /** @default true */
          stream?: boolean;
        };
      };
    };
    responses: {
      /**
       * @description The completion: a JSON body when `stream` is false, otherwise an event stream.
       *
       *     - `application/json`: The whole completion (`stream: false`).
       *     - `text/event-stream`: Sent when `stream` is true (the default). Named events, each `data:` line one JSON object:
       *
       *     - `event: delta` — `{ text }` (`LlmStreamDelta`), zero or more.
       *     - `event: tool_delta` — `{ index, id?, name?, arguments }`. Append argument fragments by index.
       *     - `event: done` — `{ stopReason, usage }` (`LlmStreamDone`), terminal on success.
       *     - `event: error` — `{ code, message }` (`LlmStreamError`), terminal on a failure after the stream started.
       *
       *     A failure before the first delta is answered with an error status instead of a stream.
       */
      200: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": {
            toolCalls?: {
              id: string;
              name: string;
              arguments: string;
            }[];
            model: string;
            content: string;
            stopReason: string;
            usage: {
              inputTokens: number;
              outputTokens: number;
              /** @default 0 */
              cacheReadInputTokens: number;
              /** @default 0 */
              cacheCreationInputTokens: number;
            };
          };
          "text/event-stream": unknown;
        };
      };
      /** @description A top-level navigation (`Sec-Fetch-Mode: navigate`, or an `Accept` that includes `text/html`) without a usable session is redirected into sign-in instead of receiving the 401. */
      302: {
        headers: {
          /** @description Where the browser is sent. */
          location: string;
          [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The body is not a valid chat request, the model does not support `responseFormat`, or the upstream rejected the request as invalid (`validation_failed`). */
      400: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description No session, or the session no longer grants access to this app (`unauthorized`), or the session is due for a refresh (`refresh_required`). Reload the page so the browser navigates through sign-in. */
      401: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The `Origin` is not the app's own, or the app has no LLM grant (`forbidden`); or the model is not on the app's allowlist or has no price (`model_not_allowed`).
       *
       *     The deployment's operator policy does not allow apps with this app's visibility mode.
       *
       *     - `text/plain`: `Forbidden`
       */
      403: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description Not found. The request was not made on an app host, the app does not exist or has no live version, or this capability is not configured on this deployment. The reasons are deliberately indistinguishable.
       *
       *     - `text/plain`: `Not found`
       */
      404: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
        };
      };
      /** @description The app is archived. The response carries `Clear-Site-Data` so the browser drops the app's cached UI and storage. */
      410: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/html": unknown;
        };
      };
      /** @description The body exceeds the edge's request size limit (code `internal`). */
      413: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description The body is not `application/json` (code `internal`). */
      415: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description The app's daily spend budget is exhausted (`quota_exceeded`), its rolling-hour burst budget is exhausted (`rate_limited`), the anonymous per-IP budget is exhausted on a public app (`rate_limited`), or the upstream model throttled the call (`rate_limited`, with `Retry-After`). */
      429: {
        headers: {
          "retry-after"?: string;
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description An unhandled failure (`internal`). */
      500: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description The upstream call failed (`internal`). */
      502: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The LLM capability is not configured on this deployment, or no upstream serves this model (`capability_unavailable`).
       *
       *     The edge has not loaded the app registry yet. Retry shortly.
       */
      503: {
        headers: {
          /** @description Seconds to wait before retrying. */
          "retry-after": string;
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["ApiError"];
        };
      };
    };
  };
  createOpenAiChatCompletion: {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    requestBody: {
      content: {
        "application/json": {
          model: string;
          messages: {
            /** @enum {string} */
            role: "system" | "developer" | "user" | "assistant" | "tool";
            content?: (string | unknown[]) | null;
            tool_calls?:
              | {
                  /** @constant */
                  type: "function";
                  id: string;
                  function: {
                    name: string;
                    arguments: string;
                  };
                }[]
              | null;
            tool_call_id?: string;
            name?: string;
          }[];
          max_tokens?: number;
          max_completion_tokens?: number;
          temperature?: number;
          top_p?: number;
          stop?: string | string[];
          stream?: boolean;
          stream_options?: {
            include_usage?: boolean;
          };
          tools?: {
            /** @constant */
            type: "function";
            function: {
              name: string;
              description?: string;
              parameters?: {
                [key: string]: unknown;
              };
              strict?: boolean | null;
            };
          }[];
          tool_choice?:
            | ("auto" | "none" | "required")
            | {
                /** @constant */
                type: "function";
                function: {
                  name: string;
                };
              };
          parallel_tool_calls?: boolean;
          response_format?:
            | (
                | {
                    /** @constant */
                    type: "json_schema";
                    json_schema: {
                      name?: string;
                      schema: {
                        [key: string]: unknown;
                      };
                      strict?: boolean | null;
                      description?: string;
                    };
                  }
                | {
                    /** @constant */
                    type: "json_object";
                  }
                | {
                    /** @constant */
                    type: "text";
                  }
              )
            | null;
          n?: unknown;
          seed?: unknown;
          logit_bias?: unknown;
          presence_penalty?: unknown;
          frequency_penalty?: unknown;
          logprobs?: unknown;
          top_logprobs?: unknown;
        };
      };
    };
    responses: {
      /**
       * @description The completion: a JSON body unless `stream` is true.
       *
       *     - `application/json`: A `chat.completion` object.
       *     - `text/event-stream`: Sent when `stream` is true. Each event is a `data:` line holding one `chat.completion.chunk` (`OpenAiChatCompletionChunk`): the first carries `delta.role`, then text or indexed `delta.tool_calls` fragments, then one with `finish_reason`. When `stream_options.include_usage` is true a final chunk with empty `choices` carries `usage`. The stream ends with `data: [DONE]`. A failure after the stream started is sent as one `data:` line holding the OpenAI error envelope, with no `[DONE]`.
       */
      200: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": {
            id: string;
            /** @constant */
            object: "chat.completion";
            created: number;
            model: string;
            choices: {
              index: number;
              message: {
                /** @constant */
                role: "assistant";
                content: string | null;
                tool_calls?: {
                  /** @constant */
                  type: "function";
                  id: string;
                  function: {
                    name: string;
                    arguments: string;
                  };
                }[];
              };
              finish_reason: string;
            }[];
            usage: {
              prompt_tokens: number;
              completion_tokens: number;
              total_tokens: number;
            };
          };
          "text/event-stream": unknown;
        };
      };
      /** @description A top-level navigation (`Sec-Fetch-Mode: navigate`, or an `Accept` that includes `text/html`) without a usable session is redirected into sign-in instead of receiving the 401. */
      302: {
        headers: {
          /** @description Where the browser is sent. */
          location: string;
          [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request is invalid or uses an unsupported feature (an OpenAI error, `invalid_request_error`, with `param` naming the field), or the upstream rejected it. A body that is not valid JSON is refused before the OpenAI-compatible layer runs, with the platform's `ApiError` envelope instead. */
      400: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json":
            | components["schemas"]["OpenAiError"]
            | components["schemas"]["ApiError"];
        };
      };
      /** @description No session, or the session no longer grants access to this app (`unauthorized`), or the session is due for a refresh (`refresh_required`). Reload the page so the browser navigates through sign-in. */
      401: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The `Origin` is not the app's own, or the app has no LLM grant (`invalid_request_error`); or the model is not allowed (`model_not_found`).
       *
       *     The deployment's operator policy does not allow apps with this app's visibility mode.
       *
       *     - `text/plain`: `Forbidden`
       */
      403: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["OpenAiError"];
        };
      };
      /**
       * @description Not found. The request was not made on an app host, the app does not exist or has no live version, or this capability is not configured on this deployment. The reasons are deliberately indistinguishable.
       *
       *     - `text/plain`: `Not found`
       */
      404: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
        };
      };
      /** @description The app is archived. The response carries `Clear-Site-Data` so the browser drops the app's cached UI and storage. */
      410: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/html": unknown;
        };
      };
      /** @description The body exceeds the edge's request size limit (code `internal`). */
      413: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description The body is not `application/json` (code `internal`). */
      415: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description A spend budget is exhausted (`insufficient_quota`), or a per-IP, burst or upstream limit applies (`rate_limit_exceeded`, with `Retry-After` when the upstream sent one). */
      429: {
        headers: {
          "retry-after"?: string;
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["OpenAiError"];
        };
      };
      /** @description An unhandled failure (`internal`). */
      500: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description The upstream call failed (`api_error`). */
      502: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["OpenAiError"];
        };
      };
      /**
       * @description The LLM capability is not configured, or no upstream serves this model (`api_error`).
       *
       *     The edge has not loaded the app registry yet. Retry shortly.
       */
      503: {
        headers: {
          /** @description Seconds to wait before retrying. */
          "retry-after": string;
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["OpenAiError"];
        };
      };
    };
  };
  listOpenAiModels: {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    requestBody?: never;
    responses: {
      /** @description The app's allowlisted models. */
      200: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": {
            /** @constant */
            object: "list";
            data: {
              id: string;
              /** @constant */
              object: "model";
              created: number;
              owned_by: string;
            }[];
          };
        };
      };
      /** @description A top-level navigation (`Sec-Fetch-Mode: navigate`, or an `Accept` that includes `text/html`) without a usable session is redirected into sign-in instead of receiving the 401. */
      302: {
        headers: {
          /** @description Where the browser is sent. */
          location: string;
          [name: string]: unknown;
        };
        content?: never;
      };
      /** @description No session, or the session no longer grants access to this app (`unauthorized`), or the session is due for a refresh (`refresh_required`). Reload the page so the browser navigates through sign-in. */
      401: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The app has no LLM grant (`invalid_request_error`).
       *
       *     The deployment's operator policy does not allow apps with this app's visibility mode.
       *
       *     - `text/plain`: `Forbidden`
       */
      403: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["OpenAiError"];
        };
      };
      /**
       * @description Not found. The request was not made on an app host, the app does not exist or has no live version, or this capability is not configured on this deployment. The reasons are deliberately indistinguishable.
       *
       *     - `text/plain`: `Not found`
       */
      404: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
        };
      };
      /** @description The app is archived. The response carries `Clear-Site-Data` so the browser drops the app's cached UI and storage. */
      410: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/html": unknown;
        };
      };
      /** @description The anonymous per-IP budget is exhausted (`rate_limit_exceeded`). */
      429: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["OpenAiError"];
        };
      };
      /** @description An unhandled failure (`internal`). */
      500: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description The edge has not loaded the app registry yet. Retry shortly. */
      503: {
        headers: {
          /** @description Seconds to wait before retrying. */
          "retry-after": string;
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
        };
      };
    };
  };
  getUserData: {
    parameters: {
      query?: never;
      header?: never;
      path: {
        /** @description The key. 1–256 printable ASCII characters, with no leading or trailing space. Percent-encode it in the path. */
        key: string;
      };
      cookie?: never;
    };
    requestBody?: never;
    responses: {
      /** @description The stored value. */
      200: {
        headers: {
          /** @description The value's version as a strong ETag, `"<version>"`. */
          etag: string;
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["DataGetResponse"];
        };
      };
      /** @description A top-level navigation (`Sec-Fetch-Mode: navigate`, or an `Accept` that includes `text/html`) without a usable session is redirected into sign-in instead of receiving the 401. */
      302: {
        headers: {
          /** @description Where the browser is sent. */
          location: string;
          [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The key is invalid (`validation_failed`). */
      400: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description No session, or the session no longer grants access to this app (`unauthorized`), or the session is due for a refresh (`refresh_required`). Reload the page so the browser navigates through sign-in. */
      401: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The app has no data capability (`forbidden`), no user-scope grant, or the caller is anonymous.
       *
       *     The deployment's operator policy does not allow apps with this app's visibility mode.
       *
       *     - `text/plain`: `Forbidden`
       */
      403: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description No value is stored under this key (`not_found`).
       *
       *     Not found. The request was not made on an app host, the app does not exist or has no live version, or this capability is not configured on this deployment. The reasons are deliberately indistinguishable.
       *
       *     - `text/plain`: `Not found`
       */
      404: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description The app is archived. The response carries `Clear-Site-Data` so the browser drops the app's cached UI and storage. */
      410: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/html": unknown;
        };
      };
      /** @description The anonymous per-IP budget is exhausted on a public app (`rate_limited`). */
      429: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description An unhandled failure (`internal`). */
      500: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description The data store failed (`internal`). */
      502: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The data capability is not configured on this deployment (`capability_unavailable`).
       *
       *     The edge has not loaded the app registry yet. Retry shortly.
       */
      503: {
        headers: {
          /** @description Seconds to wait before retrying. */
          "retry-after": string;
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["ApiError"];
        };
      };
    };
  };
  putUserData: {
    parameters: {
      query?: never;
      header?: {
        /** @description Must be the app's own origin (CSRF check). Browsers send it. */
        origin?: string;
        /** @description Write only if the current version is this one: exactly one strong ETag, `"<version>"`. `If-Match: *`, lists and weak validators are refused. */
        "if-match"?: string;
        /** @description `*`: create the key only if it does not exist yet. */
        "if-none-match"?: string;
      };
      path: {
        /** @description The key. 1–256 printable ASCII characters, with no leading or trailing space. Percent-encode it in the path. */
        key: string;
      };
      cookie?: never;
    };
    /** @description The value to store. Any JSON value, `null` included, up to 64 KiB serialized. */
    requestBody: {
      content: {
        "application/json": unknown;
      };
    };
    responses: {
      /** @description The value was stored. */
      200: {
        headers: {
          /** @description The value's version as a strong ETag, `"<version>"`. */
          etag: string;
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["DataPutResponse"];
        };
      };
      /** @description A top-level navigation (`Sec-Fetch-Mode: navigate`, or an `Accept` that includes `text/html`) without a usable session is redirected into sign-in instead of receiving the 401. */
      302: {
        headers: {
          /** @description Where the browser is sent. */
          location: string;
          [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The key, the body, its size, or a precondition header is invalid (`validation_failed`). */
      400: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description No session, or the session no longer grants access to this app (`unauthorized`), or the session is due for a refresh (`refresh_required`). Reload the page so the browser navigates through sign-in. */
      401: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The app has no data capability (`forbidden`), no user-scope grant, or the caller is anonymous; or the `Origin` is not the app's own.
       *
       *     The deployment's operator policy does not allow apps with this app's visibility mode.
       *
       *     - `text/plain`: `Forbidden`
       */
      403: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description Not found. The request was not made on an app host, the app does not exist or has no live version, or this capability is not configured on this deployment. The reasons are deliberately indistinguishable.
       *
       *     - `text/plain`: `Not found`
       */
      404: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
        };
      };
      /** @description The app is archived. The response carries `Clear-Site-Data` so the browser drops the app's cached UI and storage. */
      410: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/html": unknown;
        };
      };
      /** @description A stated precondition did not hold: the value changed since it was read, or it already exists for `If-None-Match: *` (`conflict`). `details.currentVersion` is the version to retry against, or null when the key is absent. Not charged against the write budget. */
      412: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["DataConflictError"];
        };
      };
      /** @description The body exceeds the edge's request size limit (code `internal`). */
      413: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description The body is not `application/json` (code `internal`). */
      415: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description The anonymous per-IP budget is exhausted on a public app (`rate_limited`), or the app's daily write budget is exhausted (`quota_exceeded`). */
      429: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description An unhandled failure (`internal`). */
      500: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description The data store failed (`internal`). */
      502: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The data capability is not configured on this deployment (`capability_unavailable`).
       *
       *     The edge has not loaded the app registry yet. Retry shortly.
       */
      503: {
        headers: {
          /** @description Seconds to wait before retrying. */
          "retry-after": string;
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["ApiError"];
        };
      };
    };
  };
  deleteUserData: {
    parameters: {
      query?: never;
      header?: {
        /** @description Must be the app's own origin (CSRF check). Browsers send it. */
        origin?: string;
      };
      path: {
        /** @description The key. 1–256 printable ASCII characters, with no leading or trailing space. Percent-encode it in the path. */
        key: string;
      };
      cookie?: never;
    };
    requestBody?: never;
    responses: {
      /** @description The value was deleted. */
      204: {
        headers: {
          [name: string]: unknown;
        };
        content?: never;
      };
      /** @description A top-level navigation (`Sec-Fetch-Mode: navigate`, or an `Accept` that includes `text/html`) without a usable session is redirected into sign-in instead of receiving the 401. */
      302: {
        headers: {
          /** @description Where the browser is sent. */
          location: string;
          [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The key is invalid (`validation_failed`). */
      400: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description No session, or the session no longer grants access to this app (`unauthorized`), or the session is due for a refresh (`refresh_required`). Reload the page so the browser navigates through sign-in. */
      401: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The app has no data capability (`forbidden`), no user-scope grant, or the caller is anonymous; or the `Origin` is not the app's own.
       *
       *     The deployment's operator policy does not allow apps with this app's visibility mode.
       *
       *     - `text/plain`: `Forbidden`
       */
      403: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description No value is stored under this key (`not_found`).
       *
       *     Not found. The request was not made on an app host, the app does not exist or has no live version, or this capability is not configured on this deployment. The reasons are deliberately indistinguishable.
       *
       *     - `text/plain`: `Not found`
       */
      404: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description The app is archived. The response carries `Clear-Site-Data` so the browser drops the app's cached UI and storage. */
      410: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/html": unknown;
        };
      };
      /** @description The anonymous per-IP budget is exhausted on a public app (`rate_limited`). */
      429: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description An unhandled failure (`internal`). */
      500: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description The data store failed (`internal`). */
      502: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The data capability is not configured on this deployment (`capability_unavailable`).
       *
       *     The edge has not loaded the app registry yet. Retry shortly.
       */
      503: {
        headers: {
          /** @description Seconds to wait before retrying. */
          "retry-after": string;
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["ApiError"];
        };
      };
    };
  };
  listUserData: {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    requestBody?: never;
    responses: {
      /** @description The caller's keys. */
      200: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["DataKeyList"];
        };
      };
      /** @description A top-level navigation (`Sec-Fetch-Mode: navigate`, or an `Accept` that includes `text/html`) without a usable session is redirected into sign-in instead of receiving the 401. */
      302: {
        headers: {
          /** @description Where the browser is sent. */
          location: string;
          [name: string]: unknown;
        };
        content?: never;
      };
      /** @description No session, or the session no longer grants access to this app (`unauthorized`), or the session is due for a refresh (`refresh_required`). Reload the page so the browser navigates through sign-in. */
      401: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The app has no data capability (`forbidden`), no user-scope grant, or the caller is anonymous.
       *
       *     The deployment's operator policy does not allow apps with this app's visibility mode.
       *
       *     - `text/plain`: `Forbidden`
       */
      403: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description Not found. The request was not made on an app host, the app does not exist or has no live version, or this capability is not configured on this deployment. The reasons are deliberately indistinguishable.
       *
       *     - `text/plain`: `Not found`
       */
      404: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
        };
      };
      /** @description The app is archived. The response carries `Clear-Site-Data` so the browser drops the app's cached UI and storage. */
      410: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/html": unknown;
        };
      };
      /** @description The anonymous per-IP budget is exhausted on a public app (`rate_limited`). */
      429: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description An unhandled failure (`internal`). */
      500: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description The data store failed (`internal`). */
      502: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The data capability is not configured on this deployment (`capability_unavailable`).
       *
       *     The edge has not loaded the app registry yet. Retry shortly.
       */
      503: {
        headers: {
          /** @description Seconds to wait before retrying. */
          "retry-after": string;
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["ApiError"];
        };
      };
    };
  };
  appendCollectionItem: {
    parameters: {
      query?: never;
      header?: {
        /** @description Must be the app's own origin (CSRF check). Browsers send it. */
        origin?: string;
      };
      path: {
        /** @description A collection the app's manifest declares. */
        name: string;
      };
      cookie?: never;
    };
    /** @description The item. Any JSON value, `null` included, up to 64 KiB serialized. */
    requestBody: {
      content: {
        "application/json": unknown;
      };
    };
    responses: {
      /** @description The item was appended. */
      201: {
        headers: {
          [name: string]: unknown;
        };
        content?: never;
      };
      /** @description A top-level navigation (`Sec-Fetch-Mode: navigate`, or an `Accept` that includes `text/html`) without a usable session is redirected into sign-in instead of receiving the 401. */
      302: {
        headers: {
          /** @description Where the browser is sent. */
          location: string;
          [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The name, the body or its size is invalid (`validation_failed`). */
      400: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description No session, or the session no longer grants access to this app (`unauthorized`), or the session is due for a refresh (`refresh_required`). Reload the page so the browser navigates through sign-in. */
      401: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The app has no data capability (`forbidden`), the collection is not declared in the manifest, or the `Origin` is not the app's own.
       *
       *     The deployment's operator policy does not allow apps with this app's visibility mode.
       *
       *     - `text/plain`: `Forbidden`
       */
      403: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description Not found. The request was not made on an app host, the app does not exist or has no live version, or this capability is not configured on this deployment. The reasons are deliberately indistinguishable.
       *
       *     - `text/plain`: `Not found`
       */
      404: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
        };
      };
      /** @description The app is archived. The response carries `Clear-Site-Data` so the browser drops the app's cached UI and storage. */
      410: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/html": unknown;
        };
      };
      /** @description The body exceeds the edge's request size limit (code `internal`). */
      413: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description The body is not `application/json` (code `internal`). */
      415: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description The anonymous per-IP budget is exhausted on a public app (`rate_limited`), or the app's daily write budget is exhausted (`quota_exceeded`). */
      429: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description An unhandled failure (`internal`). */
      500: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description The data store failed (`internal`). */
      502: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The data capability is not configured on this deployment (`capability_unavailable`).
       *
       *     The edge has not loaded the app registry yet. Retry shortly.
       */
      503: {
        headers: {
          /** @description Seconds to wait before retrying. */
          "retry-after": string;
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["ApiError"];
        };
      };
    };
  };
  querySharedData: {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    requestBody: {
      content: {
        "application/json":
          | {
              keys: string[];
            }
          | {
              prefix: string;
              limit?: number;
              cursor?: string;
            };
      };
    };
    responses: {
      /** @description Shared documents in request or key order. */
      200: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": {
            rows: {
              key: string;
              /** @description The value's opaque version. Send it back as `If-Match: "<version>"`. */
              version: string;
              /** Format: date-time */
              updatedAt: string;
              value: unknown;
            }[];
            nextCursor?: string;
          };
        };
      };
      /** @description A top-level navigation (`Sec-Fetch-Mode: navigate`, or an `Accept` that includes `text/html`) without a usable session is redirected into sign-in instead of receiving the 401. */
      302: {
        headers: {
          /** @description Where the browser is sent. */
          location: string;
          [name: string]: unknown;
        };
        content?: never;
      };
      /** @description Invalid query or cursor. */
      400: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description No session, or the session no longer grants access to this app (`unauthorized`), or the session is due for a refresh (`refresh_required`). Reload the page so the browser navigates through sign-in. */
      401: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The app has no data capability (`forbidden`), unauthorized origin, key or prefix.
       *
       *     The deployment's operator policy does not allow apps with this app's visibility mode.
       *
       *     - `text/plain`: `Forbidden`
       */
      403: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description Not found. The request was not made on an app host, the app does not exist or has no live version, or this capability is not configured on this deployment. The reasons are deliberately indistinguishable.
       *
       *     - `text/plain`: `Not found`
       */
      404: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
        };
      };
      /** @description The app is archived. The response carries `Clear-Site-Data` so the browser drops the app's cached UI and storage. */
      410: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/html": unknown;
        };
      };
      /** @description The body exceeds the edge's request size limit (code `internal`). */
      413: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description The body is not `application/json` (code `internal`). */
      415: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description The anonymous per-IP budget is exhausted on a public app (`rate_limited`). */
      429: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description An unhandled failure (`internal`). */
      500: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description The data store failed (`internal`). */
      502: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The data capability is not configured on this deployment (`capability_unavailable`).
       *
       *     The edge has not loaded the app registry yet. Retry shortly.
       */
      503: {
        headers: {
          /** @description Seconds to wait before retrying. */
          "retry-after": string;
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["ApiError"];
        };
      };
    };
  };
  listSharedData: {
    parameters: {
      query: {
        /** @description The key prefix to list, equal to or narrower than a granted prefix. 1–256 printable ASCII characters, with no leading or trailing space. Percent-encode it in the path. */
        prefix: string;
        /** @description The `nextCursor` of the previous page. Opaque. */
        cursor?: string;
      };
      header?: never;
      path?: never;
      cookie?: never;
    };
    requestBody?: never;
    responses: {
      /** @description One page of keys, in key order. */
      200: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["SharedKeyPage"];
        };
      };
      /** @description A top-level navigation (`Sec-Fetch-Mode: navigate`, or an `Accept` that includes `text/html`) without a usable session is redirected into sign-in instead of receiving the 401. */
      302: {
        headers: {
          /** @description Where the browser is sent. */
          location: string;
          [name: string]: unknown;
        };
        content?: never;
      };
      /** @description `prefix` is missing or invalid, or `cursor` is invalid or repeated (`validation_failed`). */
      400: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description No session, or the session no longer grants access to this app (`unauthorized`), or the session is due for a refresh (`refresh_required`). Reload the page so the browser navigates through sign-in. */
      401: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The app has no data capability (`forbidden`), or no shared-read prefix grant covers `prefix`.
       *
       *     The deployment's operator policy does not allow apps with this app's visibility mode.
       *
       *     - `text/plain`: `Forbidden`
       */
      403: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description Not found. The request was not made on an app host, the app does not exist or has no live version, or this capability is not configured on this deployment. The reasons are deliberately indistinguishable.
       *
       *     - `text/plain`: `Not found`
       */
      404: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
        };
      };
      /** @description The app is archived. The response carries `Clear-Site-Data` so the browser drops the app's cached UI and storage. */
      410: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/html": unknown;
        };
      };
      /** @description The anonymous per-IP budget is exhausted on a public app (`rate_limited`). */
      429: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description An unhandled failure (`internal`). */
      500: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description The data store failed (`internal`). */
      502: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The data capability is not configured on this deployment (`capability_unavailable`).
       *
       *     The edge has not loaded the app registry yet. Retry shortly.
       */
      503: {
        headers: {
          /** @description Seconds to wait before retrying. */
          "retry-after": string;
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["ApiError"];
        };
      };
    };
  };
  getSharedData: {
    parameters: {
      query?: never;
      header?: never;
      path: {
        /** @description The key. 1–256 printable ASCII characters, with no leading or trailing space. Percent-encode it in the path. */
        key: string;
      };
      cookie?: never;
    };
    requestBody?: never;
    responses: {
      /** @description The stored value. */
      200: {
        headers: {
          /** @description The value's version as a strong ETag, `"<version>"`. */
          etag: string;
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["DataGetResponse"];
        };
      };
      /** @description A top-level navigation (`Sec-Fetch-Mode: navigate`, or an `Accept` that includes `text/html`) without a usable session is redirected into sign-in instead of receiving the 401. */
      302: {
        headers: {
          /** @description Where the browser is sent. */
          location: string;
          [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The key is invalid (`validation_failed`). */
      400: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description No session, or the session no longer grants access to this app (`unauthorized`), or the session is due for a refresh (`refresh_required`). Reload the page so the browser navigates through sign-in. */
      401: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The app has no data capability (`forbidden`), or the key is not shared-readable.
       *
       *     The deployment's operator policy does not allow apps with this app's visibility mode.
       *
       *     - `text/plain`: `Forbidden`
       */
      403: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description No value is stored under this key (`not_found`).
       *
       *     Not found. The request was not made on an app host, the app does not exist or has no live version, or this capability is not configured on this deployment. The reasons are deliberately indistinguishable.
       *
       *     - `text/plain`: `Not found`
       */
      404: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description The app is archived. The response carries `Clear-Site-Data` so the browser drops the app's cached UI and storage. */
      410: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/html": unknown;
        };
      };
      /** @description The anonymous per-IP budget is exhausted on a public app (`rate_limited`). */
      429: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description An unhandled failure (`internal`). */
      500: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description The data store failed (`internal`). */
      502: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The data capability is not configured on this deployment (`capability_unavailable`).
       *
       *     The edge has not loaded the app registry yet. Retry shortly.
       */
      503: {
        headers: {
          /** @description Seconds to wait before retrying. */
          "retry-after": string;
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["ApiError"];
        };
      };
    };
  };
  putSharedData: {
    parameters: {
      query?: never;
      header?: {
        /** @description Must be the app's own origin (CSRF check). Browsers send it. */
        origin?: string;
        /** @description Write only if the current version is this one: exactly one strong ETag, `"<version>"`. `If-Match: *`, lists and weak validators are refused. */
        "if-match"?: string;
        /** @description `*`: create the key only if it does not exist yet. */
        "if-none-match"?: string;
      };
      path: {
        /** @description The key. 1–256 printable ASCII characters, with no leading or trailing space. Percent-encode it in the path. */
        key: string;
      };
      cookie?: never;
    };
    /** @description The value to store. Any JSON value, `null` included, up to 64 KiB serialized. */
    requestBody: {
      content: {
        "application/json": unknown;
      };
    };
    responses: {
      /** @description The value was stored. */
      200: {
        headers: {
          /** @description The value's version as a strong ETag, `"<version>"`. */
          etag: string;
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["DataPutResponse"];
        };
      };
      /** @description A top-level navigation (`Sec-Fetch-Mode: navigate`, or an `Accept` that includes `text/html`) without a usable session is redirected into sign-in instead of receiving the 401. */
      302: {
        headers: {
          /** @description Where the browser is sent. */
          location: string;
          [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The key, the body, its size, or a precondition header is invalid (`validation_failed`). */
      400: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description No session, or the session no longer grants access to this app (`unauthorized`), or the session is due for a refresh (`refresh_required`). Reload the page so the browser navigates through sign-in. */
      401: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The app has no data capability (`forbidden`), the key is not shared-writable, or the `Origin` is not the app's own.
       *
       *     The deployment's operator policy does not allow apps with this app's visibility mode.
       *
       *     - `text/plain`: `Forbidden`
       */
      403: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description Not found. The request was not made on an app host, the app does not exist or has no live version, or this capability is not configured on this deployment. The reasons are deliberately indistinguishable.
       *
       *     - `text/plain`: `Not found`
       */
      404: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
        };
      };
      /** @description The app is archived. The response carries `Clear-Site-Data` so the browser drops the app's cached UI and storage. */
      410: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/html": unknown;
        };
      };
      /** @description A stated precondition did not hold: the value changed since it was read, or it already exists for `If-None-Match: *` (`conflict`). `details.currentVersion` is the version to retry against, or null when the key is absent. Not charged against the write budget. */
      412: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["DataConflictError"];
        };
      };
      /** @description The body exceeds the edge's request size limit (code `internal`). */
      413: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description The body is not `application/json` (code `internal`). */
      415: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description The write stated no precondition, or only `If-Match: *` (`precondition_required`). Not charged against the write budget. */
      428: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description The anonymous per-IP budget is exhausted on a public app (`rate_limited`), or the app's daily write budget is exhausted (`quota_exceeded`). */
      429: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description An unhandled failure (`internal`). */
      500: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description The data store failed (`internal`). */
      502: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The data capability is not configured on this deployment (`capability_unavailable`).
       *
       *     The edge has not loaded the app registry yet. Retry shortly.
       */
      503: {
        headers: {
          /** @description Seconds to wait before retrying. */
          "retry-after": string;
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["ApiError"];
        };
      };
    };
  };
  startConnection: {
    parameters: {
      query?: {
        /** @description A correlation tag the outcome message echoes back. At most one. */
        attempt?: string;
      };
      header?: never;
      path: {
        /** @description The provider reference the app's manifest binds. A malformed reference answers the plain-text 404. */
        ref: string;
      };
      cookie?: never;
    };
    requestBody?: never;
    responses: {
      /** @description The caller is already connected, or the connection is not available to this app. A terminal page in the platform's chrome. It posts the outcome to the opener (`window.opener.postMessage`, a `ConnectOutcomeMessage`) and offers Close. */
      200: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/html": unknown;
        };
      };
      /** @description The consent attempt started; the popup goes to the auth-host consent entry (`https://auth.<base>/connections/consent/start?nonce=…`), which signs the browser in and then sends it to the provider's authorize URL. */
      302: {
        headers: {
          /** @description The auth-host consent entry URL carrying the attempt's nonce. */
          location: string;
          [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The `attempt` tag is malformed or repeated. */
      400: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
        };
      };
      /** @description No usable session: the sign-in-required page. A terminal page in the platform's chrome. It posts the outcome to the opener (`window.opener.postMessage`, a `ConnectOutcomeMessage`) and offers Close. */
      401: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/html": unknown;
        };
      };
      /**
       * @description The navigation is not same-origin.
       *
       *     - `text/plain`: `Forbidden`
       */
      403: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
        };
      };
      /**
       * @description Not found. The request was not made on an app host, the app does not exist or has no live version, or this capability is not configured on this deployment. The reasons are deliberately indistinguishable.
       *
       *     - `text/plain`: `Not found`
       */
      404: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
        };
      };
      /** @description The app is archived. The response carries `Clear-Site-Data` so the browser drops the app's cached UI and storage. */
      410: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/html": unknown;
        };
      };
      /** @description An unhandled failure (`internal`). */
      500: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The consent attempt could not start (the platform's connection service failed or is not configured). A terminal page in the platform's chrome. It posts the outcome to the opener (`window.opener.postMessage`, a `ConnectOutcomeMessage`) and offers Close.
       *
       *     The edge has not loaded the app registry yet. Retry shortly.
       */
      503: {
        headers: {
          /** @description Seconds to wait before retrying. */
          "retry-after": string;
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "text/html": unknown;
        };
      };
    };
  };
  cancelConnectionAttempt: {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    requestBody: {
      content: {
        "application/json": {
          provider: string;
          attempt: string;
        };
      };
    };
    responses: {
      /** @description `cancelled`, or `not_cancellable` for an unknown, finished, expired or foreign attempt (indistinguishable on purpose). */
      200: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": {
            /** @enum {string} */
            outcome: "cancelled" | "not_cancellable";
          };
        };
      };
      /** @description The body is malformed (`validation_failed`). */
      400: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description No usable session (`unauthorized`). */
      401: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The `Origin` is not the app's own.
       *
       *     - `text/plain`: `Forbidden`
       */
      403: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
        };
      };
      /**
       * @description Not found. The request was not made on an app host, the app does not exist or has no live version, or this capability is not configured on this deployment. The reasons are deliberately indistinguishable.
       *
       *     - `text/plain`: `Not found`
       */
      404: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
        };
      };
      /** @description The app is archived. The response carries `Clear-Site-Data` so the browser drops the app's cached UI and storage. */
      410: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/html": unknown;
        };
      };
      /** @description The body exceeds the edge's request size limit (code `internal`). */
      413: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description The body is not `application/json` (code `internal`). */
      415: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /** @description An unhandled failure (`internal`). */
      500: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The platform's connection service failed or is not configured (`capability_unavailable`).
       *
       *     The edge has not loaded the app registry yet. Retry shortly.
       */
      503: {
        headers: {
          /** @description Seconds to wait before retrying. */
          "retry-after": string;
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["ApiError"];
        };
      };
    };
  };
  getConnectionStatus: {
    parameters: {
      query?: never;
      header?: never;
      path: {
        /** @description The provider reference the app's manifest binds. A malformed reference answers the plain-text 404. */
        ref: string;
      };
      cookie?: never;
    };
    requestBody?: never;
    responses: {
      /** @description The connection status. */
      200: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": {
            /** @enum {string} */
            status: "connected" | "not_connected" | "not_available";
          };
        };
      };
      /** @description No usable session (`unauthorized`). */
      401: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description Not found. The request was not made on an app host, the app does not exist or has no live version, or this capability is not configured on this deployment. The reasons are deliberately indistinguishable.
       *
       *     - `text/plain`: `Not found`
       */
      404: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
        };
      };
      /** @description The app is archived. The response carries `Clear-Site-Data` so the browser drops the app's cached UI and storage. */
      410: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/html": unknown;
        };
      };
      /** @description An unhandled failure (`internal`). */
      500: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The platform's connection service failed or is not configured (`capability_unavailable`).
       *
       *     The edge has not loaded the app registry yet. Retry shortly.
       */
      503: {
        headers: {
          /** @description Seconds to wait before retrying. */
          "retry-after": string;
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["ApiError"];
        };
      };
    };
  };
  fetchProxyGet: {
    parameters: {
      query?: never;
      header?: {
        /** @description Must be the app's own origin (CSRF check). Browsers send it. */
        origin?: string;
        /** @description A declared body over the size cap is refused with 413 up front. */
        "content-length"?: string;
      };
      path: {
        /** @description The target URL, `http:` or `https:`, raw or percent-encoded. */
        path: string;
      };
      cookie?: never;
    };
    requestBody?: never;
    responses: {
      /** @description A top-level navigation (`Sec-Fetch-Mode: navigate`, or an `Accept` that includes `text/html`) without a usable session is redirected into sign-in instead of receiving the 401. */
      302: {
        headers: {
          /** @description Where the browser is sent. */
          location: string;
          [name: string]: unknown;
        };
        content?: never;
      };
      /**
       * @description The target URL is missing, malformed, or not http(s) (`bad_target`). Or the upstream's own response with this status, passed through.
       *
       *     - `application/json`: A `FetchProxyError` refusal, or the upstream's JSON body.
       *     - `*\/*`: The upstream's body, in its own media type.
       */
      400: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["FetchProxyError"] | unknown;
          "*/*": unknown;
        };
      };
      /** @description No session, or the session no longer grants access to this app (`unauthorized`), or the session is due for a refresh (`refresh_required`). Reload the page so the browser navigates through sign-in. */
      401: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The target origin is not granted to the app, or the `Origin` is not the app's own (`forbidden`); or the grant needs a delegated connection the caller does not have (`connection_required`, with `provider`). Or the upstream's own response with this status, passed through.
       *
       *     The deployment's operator policy does not allow apps with this app's visibility mode.
       *
       *     - `text/plain`: `Forbidden`
       *     - `application/json`: A `FetchProxyError` refusal, or the upstream's JSON body.
       *     - `*\/*`: The upstream's body, in its own media type.
       */
      403: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["FetchProxyError"] | unknown;
          "*/*": unknown;
        };
      };
      /**
       * @description Not found. The request was not made on an app host, the app does not exist or has no live version, or this capability is not configured on this deployment. The reasons are deliberately indistinguishable.
       *
       *     - `text/plain`: `Not found`
       */
      404: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
        };
      };
      /** @description The app is archived. The response carries `Clear-Site-Data` so the browser drops the app's cached UI and storage. */
      410: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/html": unknown;
        };
      };
      /**
       * @description The request body exceeds the size cap (`too_large`). Or the upstream's own response with this status, passed through.
       *
       *     - `application/json`: A `FetchProxyError` refusal, or the upstream's JSON body.
       *     - `*\/*`: The upstream's body, in its own media type.
       */
      413: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["FetchProxyError"] | unknown;
          "*/*": unknown;
        };
      };
      /**
       * @description The app's daily fetch budget, or the anonymous per-IP budget, is exhausted (`rate_limited`). Or the upstream's own response with this status, passed through.
       *
       *     - `application/json`: A `FetchProxyError` refusal, or the upstream's JSON body.
       *     - `*\/*`: The upstream's body, in its own media type.
       */
      429: {
        headers: {
          "retry-after"?: string;
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["FetchProxyError"] | unknown;
          "*/*": unknown;
        };
      };
      /** @description An unhandled failure (`internal`). */
      500: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The platform's egress or the upstream call failed (`upstream_error`). Or the upstream's own response with this status, passed through.
       *
       *     - `application/json`: A `FetchProxyError` refusal, or the upstream's JSON body.
       *     - `*\/*`: The upstream's body, in its own media type.
       */
      502: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["FetchProxyError"] | unknown;
          "*/*": unknown;
        };
      };
      /**
       * @description The fetch capability is not configured on this deployment (`upstream_error`). Or the upstream's own response with this status, passed through.
       *
       *     The edge has not loaded the app registry yet. Retry shortly.
       *
       *     - `application/json`: A `FetchProxyError` refusal, or the upstream's JSON body.
       *     - `*\/*`: The upstream's body, in its own media type.
       */
      503: {
        headers: {
          /** @description Seconds to wait before retrying. */
          "retry-after": string;
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["FetchProxyError"] | unknown;
          "*/*": unknown;
        };
      };
      /**
       * @description The upstream's response, passed through with its own status, headers and body (streamed).
       *
       *     - `*\/*`: The upstream's body.
       */
      default: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "*/*": unknown;
        };
      };
    };
  };
  fetchProxyPut: {
    parameters: {
      query?: never;
      header?: {
        /** @description Must be the app's own origin (CSRF check). Browsers send it. */
        origin?: string;
        /** @description A declared body over the size cap is refused with 413 up front. */
        "content-length"?: string;
      };
      path: {
        /** @description The target URL, `http:` or `https:`, raw or percent-encoded. */
        path: string;
      };
      cookie?: never;
    };
    /**
     * @description Any body, forwarded byte for byte with its `Content-Type`. Not parsed.
     *
     *     - `*\/*`: Passed through unchanged.
     */
    requestBody?: {
      content: {
        "*/*": unknown;
      };
    };
    responses: {
      /** @description A top-level navigation (`Sec-Fetch-Mode: navigate`, or an `Accept` that includes `text/html`) without a usable session is redirected into sign-in instead of receiving the 401. */
      302: {
        headers: {
          /** @description Where the browser is sent. */
          location: string;
          [name: string]: unknown;
        };
        content?: never;
      };
      /**
       * @description The target URL is missing, malformed, or not http(s) (`bad_target`). Or the upstream's own response with this status, passed through.
       *
       *     - `application/json`: A `FetchProxyError` refusal, or the upstream's JSON body.
       *     - `*\/*`: The upstream's body, in its own media type.
       */
      400: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["FetchProxyError"] | unknown;
          "*/*": unknown;
        };
      };
      /** @description No session, or the session no longer grants access to this app (`unauthorized`), or the session is due for a refresh (`refresh_required`). Reload the page so the browser navigates through sign-in. */
      401: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The target origin is not granted to the app, or the `Origin` is not the app's own (`forbidden`); or the grant needs a delegated connection the caller does not have (`connection_required`, with `provider`). Or the upstream's own response with this status, passed through.
       *
       *     The deployment's operator policy does not allow apps with this app's visibility mode.
       *
       *     - `text/plain`: `Forbidden`
       *     - `application/json`: A `FetchProxyError` refusal, or the upstream's JSON body.
       *     - `*\/*`: The upstream's body, in its own media type.
       */
      403: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["FetchProxyError"] | unknown;
          "*/*": unknown;
        };
      };
      /**
       * @description Not found. The request was not made on an app host, the app does not exist or has no live version, or this capability is not configured on this deployment. The reasons are deliberately indistinguishable.
       *
       *     - `text/plain`: `Not found`
       */
      404: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
        };
      };
      /** @description The app is archived. The response carries `Clear-Site-Data` so the browser drops the app's cached UI and storage. */
      410: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/html": unknown;
        };
      };
      /**
       * @description The request body exceeds the size cap (`too_large`). Or the upstream's own response with this status, passed through.
       *
       *     - `application/json`: A `FetchProxyError` refusal, or the upstream's JSON body.
       *     - `*\/*`: The upstream's body, in its own media type.
       */
      413: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["FetchProxyError"] | unknown;
          "*/*": unknown;
        };
      };
      /**
       * @description The app's daily fetch budget, or the anonymous per-IP budget, is exhausted (`rate_limited`). Or the upstream's own response with this status, passed through.
       *
       *     - `application/json`: A `FetchProxyError` refusal, or the upstream's JSON body.
       *     - `*\/*`: The upstream's body, in its own media type.
       */
      429: {
        headers: {
          "retry-after"?: string;
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["FetchProxyError"] | unknown;
          "*/*": unknown;
        };
      };
      /** @description An unhandled failure (`internal`). */
      500: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The platform's egress or the upstream call failed (`upstream_error`). Or the upstream's own response with this status, passed through.
       *
       *     - `application/json`: A `FetchProxyError` refusal, or the upstream's JSON body.
       *     - `*\/*`: The upstream's body, in its own media type.
       */
      502: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["FetchProxyError"] | unknown;
          "*/*": unknown;
        };
      };
      /**
       * @description The fetch capability is not configured on this deployment (`upstream_error`). Or the upstream's own response with this status, passed through.
       *
       *     The edge has not loaded the app registry yet. Retry shortly.
       *
       *     - `application/json`: A `FetchProxyError` refusal, or the upstream's JSON body.
       *     - `*\/*`: The upstream's body, in its own media type.
       */
      503: {
        headers: {
          /** @description Seconds to wait before retrying. */
          "retry-after": string;
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["FetchProxyError"] | unknown;
          "*/*": unknown;
        };
      };
      /**
       * @description The upstream's response, passed through with its own status, headers and body (streamed).
       *
       *     - `*\/*`: The upstream's body.
       */
      default: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "*/*": unknown;
        };
      };
    };
  };
  fetchProxyPost: {
    parameters: {
      query?: never;
      header?: {
        /** @description Must be the app's own origin (CSRF check). Browsers send it. */
        origin?: string;
        /** @description A declared body over the size cap is refused with 413 up front. */
        "content-length"?: string;
      };
      path: {
        /** @description The target URL, `http:` or `https:`, raw or percent-encoded. */
        path: string;
      };
      cookie?: never;
    };
    /**
     * @description Any body, forwarded byte for byte with its `Content-Type`. Not parsed.
     *
     *     - `*\/*`: Passed through unchanged.
     */
    requestBody?: {
      content: {
        "*/*": unknown;
      };
    };
    responses: {
      /** @description A top-level navigation (`Sec-Fetch-Mode: navigate`, or an `Accept` that includes `text/html`) without a usable session is redirected into sign-in instead of receiving the 401. */
      302: {
        headers: {
          /** @description Where the browser is sent. */
          location: string;
          [name: string]: unknown;
        };
        content?: never;
      };
      /**
       * @description The target URL is missing, malformed, or not http(s) (`bad_target`). Or the upstream's own response with this status, passed through.
       *
       *     - `application/json`: A `FetchProxyError` refusal, or the upstream's JSON body.
       *     - `*\/*`: The upstream's body, in its own media type.
       */
      400: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["FetchProxyError"] | unknown;
          "*/*": unknown;
        };
      };
      /** @description No session, or the session no longer grants access to this app (`unauthorized`), or the session is due for a refresh (`refresh_required`). Reload the page so the browser navigates through sign-in. */
      401: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The target origin is not granted to the app, or the `Origin` is not the app's own (`forbidden`); or the grant needs a delegated connection the caller does not have (`connection_required`, with `provider`). Or the upstream's own response with this status, passed through.
       *
       *     The deployment's operator policy does not allow apps with this app's visibility mode.
       *
       *     - `text/plain`: `Forbidden`
       *     - `application/json`: A `FetchProxyError` refusal, or the upstream's JSON body.
       *     - `*\/*`: The upstream's body, in its own media type.
       */
      403: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["FetchProxyError"] | unknown;
          "*/*": unknown;
        };
      };
      /**
       * @description Not found. The request was not made on an app host, the app does not exist or has no live version, or this capability is not configured on this deployment. The reasons are deliberately indistinguishable.
       *
       *     - `text/plain`: `Not found`
       */
      404: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
        };
      };
      /** @description The app is archived. The response carries `Clear-Site-Data` so the browser drops the app's cached UI and storage. */
      410: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/html": unknown;
        };
      };
      /**
       * @description The request body exceeds the size cap (`too_large`). Or the upstream's own response with this status, passed through.
       *
       *     - `application/json`: A `FetchProxyError` refusal, or the upstream's JSON body.
       *     - `*\/*`: The upstream's body, in its own media type.
       */
      413: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["FetchProxyError"] | unknown;
          "*/*": unknown;
        };
      };
      /**
       * @description The app's daily fetch budget, or the anonymous per-IP budget, is exhausted (`rate_limited`). Or the upstream's own response with this status, passed through.
       *
       *     - `application/json`: A `FetchProxyError` refusal, or the upstream's JSON body.
       *     - `*\/*`: The upstream's body, in its own media type.
       */
      429: {
        headers: {
          "retry-after"?: string;
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["FetchProxyError"] | unknown;
          "*/*": unknown;
        };
      };
      /** @description An unhandled failure (`internal`). */
      500: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The platform's egress or the upstream call failed (`upstream_error`). Or the upstream's own response with this status, passed through.
       *
       *     - `application/json`: A `FetchProxyError` refusal, or the upstream's JSON body.
       *     - `*\/*`: The upstream's body, in its own media type.
       */
      502: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["FetchProxyError"] | unknown;
          "*/*": unknown;
        };
      };
      /**
       * @description The fetch capability is not configured on this deployment (`upstream_error`). Or the upstream's own response with this status, passed through.
       *
       *     The edge has not loaded the app registry yet. Retry shortly.
       *
       *     - `application/json`: A `FetchProxyError` refusal, or the upstream's JSON body.
       *     - `*\/*`: The upstream's body, in its own media type.
       */
      503: {
        headers: {
          /** @description Seconds to wait before retrying. */
          "retry-after": string;
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["FetchProxyError"] | unknown;
          "*/*": unknown;
        };
      };
      /**
       * @description The upstream's response, passed through with its own status, headers and body (streamed).
       *
       *     - `*\/*`: The upstream's body.
       */
      default: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "*/*": unknown;
        };
      };
    };
  };
  fetchProxyDelete: {
    parameters: {
      query?: never;
      header?: {
        /** @description Must be the app's own origin (CSRF check). Browsers send it. */
        origin?: string;
        /** @description A declared body over the size cap is refused with 413 up front. */
        "content-length"?: string;
      };
      path: {
        /** @description The target URL, `http:` or `https:`, raw or percent-encoded. */
        path: string;
      };
      cookie?: never;
    };
    /**
     * @description Any body, forwarded byte for byte with its `Content-Type`. Not parsed.
     *
     *     - `*\/*`: Passed through unchanged.
     */
    requestBody?: {
      content: {
        "*/*": unknown;
      };
    };
    responses: {
      /** @description A top-level navigation (`Sec-Fetch-Mode: navigate`, or an `Accept` that includes `text/html`) without a usable session is redirected into sign-in instead of receiving the 401. */
      302: {
        headers: {
          /** @description Where the browser is sent. */
          location: string;
          [name: string]: unknown;
        };
        content?: never;
      };
      /**
       * @description The target URL is missing, malformed, or not http(s) (`bad_target`). Or the upstream's own response with this status, passed through.
       *
       *     - `application/json`: A `FetchProxyError` refusal, or the upstream's JSON body.
       *     - `*\/*`: The upstream's body, in its own media type.
       */
      400: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["FetchProxyError"] | unknown;
          "*/*": unknown;
        };
      };
      /** @description No session, or the session no longer grants access to this app (`unauthorized`), or the session is due for a refresh (`refresh_required`). Reload the page so the browser navigates through sign-in. */
      401: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The target origin is not granted to the app, or the `Origin` is not the app's own (`forbidden`); or the grant needs a delegated connection the caller does not have (`connection_required`, with `provider`). Or the upstream's own response with this status, passed through.
       *
       *     The deployment's operator policy does not allow apps with this app's visibility mode.
       *
       *     - `text/plain`: `Forbidden`
       *     - `application/json`: A `FetchProxyError` refusal, or the upstream's JSON body.
       *     - `*\/*`: The upstream's body, in its own media type.
       */
      403: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["FetchProxyError"] | unknown;
          "*/*": unknown;
        };
      };
      /**
       * @description Not found. The request was not made on an app host, the app does not exist or has no live version, or this capability is not configured on this deployment. The reasons are deliberately indistinguishable.
       *
       *     - `text/plain`: `Not found`
       */
      404: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
        };
      };
      /** @description The app is archived. The response carries `Clear-Site-Data` so the browser drops the app's cached UI and storage. */
      410: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/html": unknown;
        };
      };
      /**
       * @description The request body exceeds the size cap (`too_large`). Or the upstream's own response with this status, passed through.
       *
       *     - `application/json`: A `FetchProxyError` refusal, or the upstream's JSON body.
       *     - `*\/*`: The upstream's body, in its own media type.
       */
      413: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["FetchProxyError"] | unknown;
          "*/*": unknown;
        };
      };
      /**
       * @description The app's daily fetch budget, or the anonymous per-IP budget, is exhausted (`rate_limited`). Or the upstream's own response with this status, passed through.
       *
       *     - `application/json`: A `FetchProxyError` refusal, or the upstream's JSON body.
       *     - `*\/*`: The upstream's body, in its own media type.
       */
      429: {
        headers: {
          "retry-after"?: string;
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["FetchProxyError"] | unknown;
          "*/*": unknown;
        };
      };
      /** @description An unhandled failure (`internal`). */
      500: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The platform's egress or the upstream call failed (`upstream_error`). Or the upstream's own response with this status, passed through.
       *
       *     - `application/json`: A `FetchProxyError` refusal, or the upstream's JSON body.
       *     - `*\/*`: The upstream's body, in its own media type.
       */
      502: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["FetchProxyError"] | unknown;
          "*/*": unknown;
        };
      };
      /**
       * @description The fetch capability is not configured on this deployment (`upstream_error`). Or the upstream's own response with this status, passed through.
       *
       *     The edge has not loaded the app registry yet. Retry shortly.
       *
       *     - `application/json`: A `FetchProxyError` refusal, or the upstream's JSON body.
       *     - `*\/*`: The upstream's body, in its own media type.
       */
      503: {
        headers: {
          /** @description Seconds to wait before retrying. */
          "retry-after": string;
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["FetchProxyError"] | unknown;
          "*/*": unknown;
        };
      };
      /**
       * @description The upstream's response, passed through with its own status, headers and body (streamed).
       *
       *     - `*\/*`: The upstream's body.
       */
      default: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "*/*": unknown;
        };
      };
    };
  };
  fetchProxyOptions: {
    parameters: {
      query?: never;
      header?: {
        /** @description Must be the app's own origin (CSRF check). Browsers send it. */
        origin?: string;
        /** @description A declared body over the size cap is refused with 413 up front. */
        "content-length"?: string;
      };
      path: {
        /** @description The target URL, `http:` or `https:`, raw or percent-encoded. */
        path: string;
      };
      cookie?: never;
    };
    requestBody?: never;
    responses: {
      /** @description A top-level navigation (`Sec-Fetch-Mode: navigate`, or an `Accept` that includes `text/html`) without a usable session is redirected into sign-in instead of receiving the 401. */
      302: {
        headers: {
          /** @description Where the browser is sent. */
          location: string;
          [name: string]: unknown;
        };
        content?: never;
      };
      /**
       * @description The target URL is missing, malformed, or not http(s) (`bad_target`). Or the upstream's own response with this status, passed through.
       *
       *     - `application/json`: A `FetchProxyError` refusal, or the upstream's JSON body.
       *     - `*\/*`: The upstream's body, in its own media type.
       */
      400: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["FetchProxyError"] | unknown;
          "*/*": unknown;
        };
      };
      /** @description No session, or the session no longer grants access to this app (`unauthorized`), or the session is due for a refresh (`refresh_required`). Reload the page so the browser navigates through sign-in. */
      401: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The target origin is not granted to the app, or the `Origin` is not the app's own (`forbidden`); or the grant needs a delegated connection the caller does not have (`connection_required`, with `provider`). Or the upstream's own response with this status, passed through.
       *
       *     The deployment's operator policy does not allow apps with this app's visibility mode.
       *
       *     - `text/plain`: `Forbidden`
       *     - `application/json`: A `FetchProxyError` refusal, or the upstream's JSON body.
       *     - `*\/*`: The upstream's body, in its own media type.
       */
      403: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["FetchProxyError"] | unknown;
          "*/*": unknown;
        };
      };
      /**
       * @description Not found. The request was not made on an app host, the app does not exist or has no live version, or this capability is not configured on this deployment. The reasons are deliberately indistinguishable.
       *
       *     - `text/plain`: `Not found`
       */
      404: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
        };
      };
      /** @description The app is archived. The response carries `Clear-Site-Data` so the browser drops the app's cached UI and storage. */
      410: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/html": unknown;
        };
      };
      /**
       * @description The request body exceeds the size cap (`too_large`). Or the upstream's own response with this status, passed through.
       *
       *     - `application/json`: A `FetchProxyError` refusal, or the upstream's JSON body.
       *     - `*\/*`: The upstream's body, in its own media type.
       */
      413: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["FetchProxyError"] | unknown;
          "*/*": unknown;
        };
      };
      /**
       * @description The app's daily fetch budget, or the anonymous per-IP budget, is exhausted (`rate_limited`). Or the upstream's own response with this status, passed through.
       *
       *     - `application/json`: A `FetchProxyError` refusal, or the upstream's JSON body.
       *     - `*\/*`: The upstream's body, in its own media type.
       */
      429: {
        headers: {
          "retry-after"?: string;
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["FetchProxyError"] | unknown;
          "*/*": unknown;
        };
      };
      /** @description An unhandled failure (`internal`). */
      500: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The platform's egress or the upstream call failed (`upstream_error`). Or the upstream's own response with this status, passed through.
       *
       *     - `application/json`: A `FetchProxyError` refusal, or the upstream's JSON body.
       *     - `*\/*`: The upstream's body, in its own media type.
       */
      502: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["FetchProxyError"] | unknown;
          "*/*": unknown;
        };
      };
      /**
       * @description The fetch capability is not configured on this deployment (`upstream_error`). Or the upstream's own response with this status, passed through.
       *
       *     The edge has not loaded the app registry yet. Retry shortly.
       *
       *     - `application/json`: A `FetchProxyError` refusal, or the upstream's JSON body.
       *     - `*\/*`: The upstream's body, in its own media type.
       */
      503: {
        headers: {
          /** @description Seconds to wait before retrying. */
          "retry-after": string;
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["FetchProxyError"] | unknown;
          "*/*": unknown;
        };
      };
      /**
       * @description The upstream's response, passed through with its own status, headers and body (streamed).
       *
       *     - `*\/*`: The upstream's body.
       */
      default: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "*/*": unknown;
        };
      };
    };
  };
  fetchProxyPatch: {
    parameters: {
      query?: never;
      header?: {
        /** @description Must be the app's own origin (CSRF check). Browsers send it. */
        origin?: string;
        /** @description A declared body over the size cap is refused with 413 up front. */
        "content-length"?: string;
      };
      path: {
        /** @description The target URL, `http:` or `https:`, raw or percent-encoded. */
        path: string;
      };
      cookie?: never;
    };
    /**
     * @description Any body, forwarded byte for byte with its `Content-Type`. Not parsed.
     *
     *     - `*\/*`: Passed through unchanged.
     */
    requestBody?: {
      content: {
        "*/*": unknown;
      };
    };
    responses: {
      /** @description A top-level navigation (`Sec-Fetch-Mode: navigate`, or an `Accept` that includes `text/html`) without a usable session is redirected into sign-in instead of receiving the 401. */
      302: {
        headers: {
          /** @description Where the browser is sent. */
          location: string;
          [name: string]: unknown;
        };
        content?: never;
      };
      /**
       * @description The target URL is missing, malformed, or not http(s) (`bad_target`). Or the upstream's own response with this status, passed through.
       *
       *     - `application/json`: A `FetchProxyError` refusal, or the upstream's JSON body.
       *     - `*\/*`: The upstream's body, in its own media type.
       */
      400: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["FetchProxyError"] | unknown;
          "*/*": unknown;
        };
      };
      /** @description No session, or the session no longer grants access to this app (`unauthorized`), or the session is due for a refresh (`refresh_required`). Reload the page so the browser navigates through sign-in. */
      401: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The target origin is not granted to the app, or the `Origin` is not the app's own (`forbidden`); or the grant needs a delegated connection the caller does not have (`connection_required`, with `provider`). Or the upstream's own response with this status, passed through.
       *
       *     The deployment's operator policy does not allow apps with this app's visibility mode.
       *
       *     - `text/plain`: `Forbidden`
       *     - `application/json`: A `FetchProxyError` refusal, or the upstream's JSON body.
       *     - `*\/*`: The upstream's body, in its own media type.
       */
      403: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["FetchProxyError"] | unknown;
          "*/*": unknown;
        };
      };
      /**
       * @description Not found. The request was not made on an app host, the app does not exist or has no live version, or this capability is not configured on this deployment. The reasons are deliberately indistinguishable.
       *
       *     - `text/plain`: `Not found`
       */
      404: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
        };
      };
      /** @description The app is archived. The response carries `Clear-Site-Data` so the browser drops the app's cached UI and storage. */
      410: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/html": unknown;
        };
      };
      /**
       * @description The request body exceeds the size cap (`too_large`). Or the upstream's own response with this status, passed through.
       *
       *     - `application/json`: A `FetchProxyError` refusal, or the upstream's JSON body.
       *     - `*\/*`: The upstream's body, in its own media type.
       */
      413: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["FetchProxyError"] | unknown;
          "*/*": unknown;
        };
      };
      /**
       * @description The app's daily fetch budget, or the anonymous per-IP budget, is exhausted (`rate_limited`). Or the upstream's own response with this status, passed through.
       *
       *     - `application/json`: A `FetchProxyError` refusal, or the upstream's JSON body.
       *     - `*\/*`: The upstream's body, in its own media type.
       */
      429: {
        headers: {
          "retry-after"?: string;
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["FetchProxyError"] | unknown;
          "*/*": unknown;
        };
      };
      /** @description An unhandled failure (`internal`). */
      500: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description The platform's egress or the upstream call failed (`upstream_error`). Or the upstream's own response with this status, passed through.
       *
       *     - `application/json`: A `FetchProxyError` refusal, or the upstream's JSON body.
       *     - `*\/*`: The upstream's body, in its own media type.
       */
      502: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["FetchProxyError"] | unknown;
          "*/*": unknown;
        };
      };
      /**
       * @description The fetch capability is not configured on this deployment (`upstream_error`). Or the upstream's own response with this status, passed through.
       *
       *     The edge has not loaded the app registry yet. Retry shortly.
       *
       *     - `application/json`: A `FetchProxyError` refusal, or the upstream's JSON body.
       *     - `*\/*`: The upstream's body, in its own media type.
       */
      503: {
        headers: {
          /** @description Seconds to wait before retrying. */
          "retry-after": string;
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["FetchProxyError"] | unknown;
          "*/*": unknown;
        };
      };
      /**
       * @description The upstream's response, passed through with its own status, headers and body (streamed).
       *
       *     - `*\/*`: The upstream's body.
       */
      default: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "*/*": unknown;
        };
      };
    };
  };
  submitJob: {
    parameters: {
      query?: never;
      header?: {
        /** @description Must be the app's own origin (CSRF check). Browsers send it. */
        origin?: string;
        /** @description An optional retry key, at most 128 bytes, not empty or whitespace. */
        "idempotency-key"?: string;
      };
      path: {
        /** @description The job server, `jobs` on this platform. */
        server: string;
        /** @description The job type within the server, e.g. `fetch`. The app's manifest must grant it. */
        type: string;
      };
      cookie?: never;
    };
    /** @description The job input as JSON, at most 65536 bytes. Its shape depends on the type; the schema below is the `jobs:fetch` input. */
    requestBody: {
      content: {
        "application/json": {
          url: string;
        };
      };
    };
    responses: {
      /** @description The job was accepted, or this is a keyed replay of an accepted job. Poll the snapshot. */
      202: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": {
            server: string;
            jobId: string;
            /** @enum {string} */
            status:
              | "queued"
              | "running"
              | "succeeded"
              | "failed"
              | "crashed"
              | "cancelled"
              | "expired";
          };
        };
      };
      /** @description A top-level navigation (`Sec-Fetch-Mode: navigate`, or an `Accept` that includes `text/html`) without a usable session is redirected into sign-in instead of receiving the 401. */
      302: {
        headers: {
          /** @description Where the browser is sent. */
          location: string;
          [name: string]: unknown;
        };
        content?: never;
      };
      /** @description No job server has this name (`job_server_unknown`), the `Idempotency-Key` is invalid (`idempotency_key_invalid`), or the input is not valid for the type (`payload_invalid`). */
      400: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["JobRequestError"];
        };
      };
      /**
       * @description The jobs service refused the platform's own signed request (a `JobRequestError` with `unauthorized`), which is a platform fault, not the caller's.
       *
       *     No session, or the session no longer grants access to this app (`unauthorized`), or the session is due for a refresh (`refresh_required`). Reload the page so the browser navigates through sign-in.
       */
      401: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json":
            | components["schemas"]["ApiError"]
            | components["schemas"]["JobRequestError"];
        };
      };
      /**
       * @description The caller may not use jobs, the `Origin` is not the app's own, or the app's manifest does not grant this type (`forbidden`).
       *
       *     The deployment's operator policy does not allow apps with this app's visibility mode.
       *
       *     - `text/plain`: `Forbidden`
       */
      403: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["JobRequestError"];
        };
      };
      /**
       * @description Not found. The request was not made on an app host, the app does not exist or has no live version, or this capability is not configured on this deployment. The reasons are deliberately indistinguishable.
       *
       *     - `text/plain`: `Not found`
       */
      404: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
        };
      };
      /** @description The `Idempotency-Key` was already used with different input (`idempotency_conflict`, with the existing job's `status` and `error`). */
      409: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["JobRequestError"];
        };
      };
      /** @description The app is archived. The response carries `Clear-Site-Data` so the browser drops the app's cached UI and storage. */
      410: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/html": unknown;
        };
      };
      /** @description The input exceeds the size limit (`payload_too_large`). */
      413: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["JobRequestError"];
        };
      };
      /** @description The app's submission budget is exhausted (`rate_limited`), or the jobs service has no capacity (`jobs_capacity_exceeded`). */
      429: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["JobRequestError"];
        };
      };
      /** @description An unhandled failure (`internal`). */
      500: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description Background jobs are not enabled on this deployment (`jobs_disabled`), or the jobs service did not answer usefully (`jobs_unavailable`). Retry `jobs_unavailable`; a submission's outcome is then unknown.
       *
       *     The edge has not loaded the app registry yet. Retry shortly.
       */
      503: {
        headers: {
          /** @description Seconds to wait before retrying. */
          "retry-after": string;
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["JobRequestError"];
        };
      };
    };
  };
  getJob: {
    parameters: {
      query?: never;
      header?: never;
      path: {
        /** @description The job server, `jobs` on this platform. */
        server: string;
        /** @description The `jobId` from the submission's acceptance. 1–128 characters. */
        jobId: string;
      };
      cookie?: never;
    };
    requestBody?: never;
    responses: {
      /** @description The job's state. */
      200: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": {
            server: string;
            jobId: string;
            type: string;
            /** @enum {string} */
            status:
              | "queued"
              | "running"
              | "succeeded"
              | "failed"
              | "crashed"
              | "cancelled"
              | "expired";
            attempt: number | null;
            progress: {
              step: number;
              of: number;
              label: string;
            } | null;
            cancellationRequested: boolean;
            resultExpiresAt: string | null;
            recordExpiresAt: string | null;
            error: {
              /** @enum {string} */
              code:
                | "payload_invalid"
                | "execution_input_invalid"
                | "timeout"
                | "cancelled"
                | "attempts_exhausted"
                | "outbound_forbidden"
                | "outbound_quota_exceeded"
                | "delegated_unattended"
                | "upstream_error"
                | "result_invalid"
                | "result_too_large"
                | "platform_error";
              message: string;
            } | null;
          };
        };
      };
      /** @description A top-level navigation (`Sec-Fetch-Mode: navigate`, or an `Accept` that includes `text/html`) without a usable session is redirected into sign-in instead of receiving the 401. */
      302: {
        headers: {
          /** @description Where the browser is sent. */
          location: string;
          [name: string]: unknown;
        };
        content?: never;
      };
      /**
       * @description The jobs service refused the platform's own signed request (a `JobRequestError` with `unauthorized`), which is a platform fault, not the caller's.
       *
       *     No session, or the session no longer grants access to this app (`unauthorized`), or the session is due for a refresh (`refresh_required`). Reload the page so the browser navigates through sign-in.
       */
      401: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json":
            | components["schemas"]["ApiError"]
            | components["schemas"]["JobRequestError"];
        };
      };
      /**
       * @description The caller may not use jobs, or the job's type is no longer granted (`forbidden`).
       *
       *     The deployment's operator policy does not allow apps with this app's visibility mode.
       *
       *     - `text/plain`: `Forbidden`
       */
      403: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["JobRequestError"];
        };
      };
      /**
       * @description No job matches this reference for this caller (`job_not_found`).
       *
       *     Not found. The request was not made on an app host, the app does not exist or has no live version, or this capability is not configured on this deployment. The reasons are deliberately indistinguishable.
       *
       *     - `text/plain`: `Not found`
       */
      404: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["JobRequestError"];
        };
      };
      /** @description The app is archived. The response carries `Clear-Site-Data` so the browser drops the app's cached UI and storage. */
      410: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/html": unknown;
        };
      };
      /** @description An unhandled failure (`internal`). */
      500: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description Background jobs are not enabled on this deployment (`jobs_disabled`), or the jobs service did not answer usefully (`jobs_unavailable`). Retry `jobs_unavailable`; a submission's outcome is then unknown.
       *
       *     The edge has not loaded the app registry yet. Retry shortly.
       */
      503: {
        headers: {
          /** @description Seconds to wait before retrying. */
          "retry-after": string;
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["JobRequestError"];
        };
      };
    };
  };
  cancelJob: {
    parameters: {
      query?: never;
      header?: {
        /** @description Must be the app's own origin (CSRF check). Browsers send it. */
        origin?: string;
      };
      path: {
        /** @description The job server, `jobs` on this platform. */
        server: string;
        /** @description The `jobId` from the submission's acceptance. 1–128 characters. */
        jobId: string;
      };
      cookie?: never;
    };
    requestBody?: never;
    responses: {
      /** @description The cancellation request was recorded. */
      202: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": {
            server: string;
            jobId: string;
            /** @constant */
            cancellationRequested: true;
          };
        };
      };
      /** @description A top-level navigation (`Sec-Fetch-Mode: navigate`, or an `Accept` that includes `text/html`) without a usable session is redirected into sign-in instead of receiving the 401. */
      302: {
        headers: {
          /** @description Where the browser is sent. */
          location: string;
          [name: string]: unknown;
        };
        content?: never;
      };
      /**
       * @description The jobs service refused the platform's own signed request (a `JobRequestError` with `unauthorized`), which is a platform fault, not the caller's.
       *
       *     No session, or the session no longer grants access to this app (`unauthorized`), or the session is due for a refresh (`refresh_required`). Reload the page so the browser navigates through sign-in.
       */
      401: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json":
            | components["schemas"]["ApiError"]
            | components["schemas"]["JobRequestError"];
        };
      };
      /**
       * @description The caller may not use jobs, the `Origin` is not the app's own, or the job's type is no longer granted (`forbidden`).
       *
       *     The deployment's operator policy does not allow apps with this app's visibility mode.
       *
       *     - `text/plain`: `Forbidden`
       */
      403: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["JobRequestError"];
        };
      };
      /**
       * @description No job matches this reference for this caller (`job_not_found`).
       *
       *     Not found. The request was not made on an app host, the app does not exist or has no live version, or this capability is not configured on this deployment. The reasons are deliberately indistinguishable.
       *
       *     - `text/plain`: `Not found`
       */
      404: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["JobRequestError"];
        };
      };
      /** @description The job has already finished (`job_terminal`, with its `status` and `error`). */
      409: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["JobRequestError"];
        };
      };
      /** @description The app is archived. The response carries `Clear-Site-Data` so the browser drops the app's cached UI and storage. */
      410: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/html": unknown;
        };
      };
      /** @description An unhandled failure (`internal`). */
      500: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description Background jobs are not enabled on this deployment (`jobs_disabled`), or the jobs service did not answer usefully (`jobs_unavailable`). Retry `jobs_unavailable`; a submission's outcome is then unknown.
       *
       *     The edge has not loaded the app registry yet. Retry shortly.
       */
      503: {
        headers: {
          /** @description Seconds to wait before retrying. */
          "retry-after": string;
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["JobRequestError"];
        };
      };
    };
  };
  getJobResult: {
    parameters: {
      query?: never;
      header?: never;
      path: {
        /** @description The job server, `jobs` on this platform. */
        server: string;
        /** @description The `jobId` from the submission's acceptance. 1–128 characters. */
        jobId: string;
      };
      cookie?: never;
    };
    requestBody?: never;
    responses: {
      /**
       * @description The job's result: any JSON value, `null` included, as the job produced it.
       *
       *     - `application/json`: The raw JSON result. For `jobs:fetch`, see `FetchJobResult`.
       */
      200: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": unknown;
        };
      };
      /** @description A top-level navigation (`Sec-Fetch-Mode: navigate`, or an `Accept` that includes `text/html`) without a usable session is redirected into sign-in instead of receiving the 401. */
      302: {
        headers: {
          /** @description Where the browser is sent. */
          location: string;
          [name: string]: unknown;
        };
        content?: never;
      };
      /**
       * @description The jobs service refused the platform's own signed request (a `JobRequestError` with `unauthorized`), which is a platform fault, not the caller's.
       *
       *     No session, or the session no longer grants access to this app (`unauthorized`), or the session is due for a refresh (`refresh_required`). Reload the page so the browser navigates through sign-in.
       */
      401: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json":
            | components["schemas"]["ApiError"]
            | components["schemas"]["JobRequestError"];
        };
      };
      /**
       * @description The caller may not use jobs, or the job's type is no longer granted (`forbidden`).
       *
       *     The deployment's operator policy does not allow apps with this app's visibility mode.
       *
       *     - `text/plain`: `Forbidden`
       */
      403: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["JobRequestError"];
        };
      };
      /**
       * @description No job matches this reference for this caller (`job_not_found`).
       *
       *     Not found. The request was not made on an app host, the app does not exist or has no live version, or this capability is not configured on this deployment. The reasons are deliberately indistinguishable.
       *
       *     - `text/plain`: `Not found`
       */
      404: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["JobRequestError"];
        };
      };
      /** @description The job has not finished (`job_not_ready`), or finished without a result (`job_terminal`), with the job's `status` and `error`. */
      409: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["JobRequestError"];
        };
      };
      /**
       * @description The result has expired (`result_expired`).
       *
       *     The app is archived. The response carries `Clear-Site-Data` so the browser drops the app's cached UI and storage.
       */
      410: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "text/html": unknown;
          "application/json": components["schemas"]["JobRequestError"];
        };
      };
      /** @description An unhandled failure (`internal`). */
      500: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          "application/json": components["schemas"]["ApiError"];
        };
      };
      /**
       * @description Background jobs are not enabled on this deployment (`jobs_disabled`), or the jobs service did not answer usefully (`jobs_unavailable`). Retry `jobs_unavailable`; a submission's outcome is then unknown.
       *
       *     The edge has not loaded the app registry yet. Retry shortly.
       */
      503: {
        headers: {
          /** @description Seconds to wait before retrying. */
          "retry-after": string;
          [name: string]: unknown;
        };
        content: {
          "text/plain": unknown;
          "application/json": components["schemas"]["JobRequestError"];
        };
      };
    };
  };
}
