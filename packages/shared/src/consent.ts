import { z } from "zod";

import { SLUG_PATTERN } from "./app.js";
import { ProviderRefSchema } from "./providers.js";

/**
 * The consent-flow operation contracts: the one definition for the internal
 * edge→portal **consult**, **bind**, **cancel**, and **status** operations.
 * The edge's start route, the auth-host consent entry's bind, the dev
 * gateway, the helper's cancellation, the callback (via the portal's claim
 * probe), and the app-facing status read all build against these schemas;
 * none restates a field.
 *
 * The control plane owns all consent-flow state: the edge attests *who* is
 * asking (identity verified on its side, carried here as data), and the portal
 * decides — binding effectiveness, connection status — and writes the pending
 * attempt. `helix_edge` holds no grant on the flow table, so
 * every write happens behind these operations.
 *
 * The wire deliberately carries **no `env` field**. The identity union's kind
 * pins the tier portal-side — a `user` consult is a `prod` consult, a `dev`
 * consult is a `dev` consult — so no caller can parameterize the environment.
 * The "developerOid + env: dev" pairing is this union's dev kind: the tier
 * marker is the kind itself.
 */

/** The consent attempt's lifetime: five minutes from consult. */
export const CONSENT_ATTEMPT_TTL_SECONDS = 300;

/**
 * The OAuth `state` parameter: 256 bits of entropy, base64url — 43 unreserved
 * characters for the vendor attempt (the auth-host's consent OIDC state adds a
 * short flow marker). It is the attempt's lookup key on the callback and the
 * cancel (unique, single-use); the browser binding is carried separately by
 * the per-attempt `__Host-` cookie and its stored hash. The same bound shapes
 * the PKCE verifier (RFC 7636 §4.1).
 */
export const ConsentStateSchema = z.string().min(43).max(128);
/** The consent-entry handoff nonce: same entropy discipline as state. */
export const ConsentNonceSchema = z.string().min(16).max(128);

/**
 * The correlation tag an app may attach to a consent start (`?attempt=`, the
 * raw entry) or that the helper mints per call. The platform pages
 * echo it into the completion message, and receivers verify it matches when
 * supplied — so its shape is bounded and URL-safe.
 */
export const ConsentAttemptTagSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._~-]+$/, "must be URL-safe punctuation, letters, or digits");

/**
 * Who the consult is for, as the edge attested it:
 *
 * - `user` — a signed-in Helix user on the app host; the prod tier. `userOid`
 *   is the session's verified principal oid (ADR-0048).
 * - `dev` — a dev-token caller through the dev gateway; the dev
 *   tier. The attempt keys to the token's `developerOid` in the dev
 *   environment.
 *
 * Both arms carry the attempt's single-use `nonce`: prod's start route and
 * the dev gateway's start route both mint it for the auth-host entry URL the
 * popup opens. The consult writes it (unique; a replayed handoff URL cannot
 * mint a second attempt).
 *
 * Anonymous visitors and shared-password pseudonyms are absent on purpose:
 * they can never establish a delegated connection, so
 * there is no identity shape that could carry one — the parse refuses them
 * upstream of any state decision.
 */
export const ConsentIdentitySchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("user"),
    userOid: z.string().min(1).max(128),
    nonce: ConsentNonceSchema,
  }),
  z.strictObject({
    kind: z.literal("dev"),
    developerOid: z.string().min(1).max(128),
    nonce: ConsentNonceSchema,
  }),
]);
export type ConsentIdentity = z.infer<typeof ConsentIdentitySchema>;

/**
 * http(s) URL without userinfo — the shape of both consult-carried URLs below
 * and of the exchange operation's `redirectUri` (the same edge-supplied
 * callback value). The userinfo refusal is the provider-endpoint rule
 * (client auth never rides a URL), applied to every URL the consent/exchange
 * seams carry for the same reason.
 */
export const HttpUrlNoUserinfoSchema = (() => {
  // Mirrors the ENDPOINT_USERINFO guard in providers.ts (see its parser-input
  // rationale); restated here rather than exported so that file's guard keeps
  // its own single reader.
  const userinfo = /^https?:\/\/[/\\]*[^/?#\\]*@/i;
  return z
    .url({ protocol: /^https?$/ })
    .refine(
      (value) => !userinfo.test(value.replace(/[\t\n\r]/g, "")),
      "URL must not carry userinfo",
    );
})();

/**
 * `POST` body of the internal consult (the edge sends the
 * verified caller identity, app, provider ref, opener origin, and callback
 * URL). Strict: an unknown key is a producer/consumer skew, and skew fails
 * closed (the strict-parse discipline).
 *
 * - `openerOrigin` — the origin of the page that opened the consent popup,
 *   verified same-origin by the edge's start guard (or the dev token's
 *   validated Origin). The completion message's **exact target origin**
 *   is recorded from this value and derived by nothing else. Parsed to its
 *   canonical origin so the
 *   stored value compares equal to the postMessage target the completion page
 *   computes from it.
 * - `callbackUrl` — the edge-supplied OAuth callback URL, from the edge's own
 *   auth-host origin: the single source of that value. The consult uses it
 *   verbatim as the authorize request's
 *   `redirect_uri` and never derives an alternative. */
export const ConsultRequestSchema = z.strictObject({
  identity: ConsentIdentitySchema,
  appSlug: z.string().regex(SLUG_PATTERN, "must be a lowercase DNS label (a-z, 0-9, hyphen)"),
  providerRef: ProviderRefSchema,
  openerOrigin: HttpUrlNoUserinfoSchema.transform((value) => new URL(value).origin),
  callbackUrl: HttpUrlNoUserinfoSchema,
});
export type ConsultRequest = z.infer<typeof ConsultRequestSchema>;

/** The consult's terminal outcomes — the bounded set. */
export const CONSENT_CONSULT_OUTCOMES = ["started", "already_connected", "not_available"] as const;
export type ConsultOutcome = (typeof CONSENT_CONSULT_OUTCOMES)[number];

/**
 * The consult response: either a terminal outcome (no state written —
 * `signin_required` is detected edge-side before the consult is ever made) or
 * the pending attempt's assembled vendor authorize URL.
 *
 * `authorizeUrl` is complete: `response_type=code`, the provider's client id,
 * the edge-supplied callback URL, the fresh `state`, and the S256 PKCE
 * challenge. It carries only OAuth protocol parameters — the client secret
 * stays sealed on the provider row, and no token or bearer material ever
 * appears (the adversarial scan asserts this).
 */
export const ConsultResponseSchema = z.discriminatedUnion("outcome", [
  z.strictObject({ outcome: z.literal("already_connected") }),
  z.strictObject({ outcome: z.literal("not_available") }),
  z.strictObject({ outcome: z.literal("started"), authorizeUrl: z.url() }),
]);
export type ConsultResponse = z.infer<typeof ConsultResponseSchema>;

/**
 * Who a connection-status read (or cancel) is for, as the edge attested it.
 * No `nonce`: neither operation hands off an attempt for a popup, so there is
 * nothing for a nonce to name. The tier is still pinned by the kind, never a
 * wire field (the consult union's rule, kept intact).
 */
export const ConnectionStatusIdentitySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("user"), userOid: z.string().min(1).max(128) }),
  z.strictObject({ kind: z.literal("dev"), developerOid: z.string().min(1).max(128) }),
]);
export type ConnectionStatusIdentity = z.infer<typeof ConnectionStatusIdentitySchema>;

/**
 * `POST` body of the internal cancel (own-attempts-only;
 * the helper's acknowledged cancellation): which attempt, and the
 * identity claiming ownership of it. The attempt is named by its `state` —
 * the same single-use key the callback redeems, so cancel and completion
 * arbitrate over one lookup key.
 */
export const CancelRequestSchema = z.strictObject({
  identity: ConnectionStatusIdentitySchema,
  state: ConsentStateSchema,
});
export type CancelRequest = z.infer<typeof CancelRequestSchema>;

/**
 * The cancel response. `cancelled` — the caller owns the attempt, it was
 * still live, and it is now marked cancelled (a late completion cannot claim
 * it). `not_cancellable` — everything else, deliberately indistinguishable:
 * an unknown state, an expired or already-finished attempt, and an attempt
 * owned by someone else all answer the same way, so a caller holding another
 * user's state learns nothing by asking (the M3 indistinguishable-denial
 * posture; the refusal is still observable in the DB, which is what the
 * tests assert).
 */
export const CONSENT_CANCEL_OUTCOMES = ["cancelled", "not_cancellable"] as const;
export type CancelOutcome = (typeof CONSENT_CANCEL_OUTCOMES)[number];

export const CancelResponseSchema = z.strictObject({
  outcome: z.enum(CONSENT_CANCEL_OUTCOMES),
});
export type CancelResponse = z.infer<typeof CancelResponseSchema>;

/** The header the edge sets on the vendor callback hop with the browser proof. */
export const CONSENT_PROOF_HEADER = "x-helix-consent-proof";

/** A SHA-256 digest in base64url (43 characters): the browser-binding hash. */
export const ConsentBindingHashSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/, "must be a base64url SHA-256 digest");

/**
 * `POST` body of the internal bind: the signed-in user returning from the IdP
 * entry proves the attempt with the nonce from the entry URL and records the
 * hash of the browser's per-attempt binding secret. Strict: skew fails closed.
 */
export const BindRequestSchema = z.strictObject({
  nonce: ConsentNonceSchema,
  userOid: z.string().min(1).max(128),
  bindingHash: ConsentBindingHashSchema,
});
export type BindRequest = z.infer<typeof BindRequestSchema>;

/**
 * The bind response: `bound` carries the vendor authorize URL re-derived from
 * the attempt and provider rows, exactly as the consult assembles it;
 * `refused` means the attempt was not bound to this user (wrong account,
 * replayed, expired, cancelled, or the provider moved on).
 */
export const BindResponseSchema = z.discriminatedUnion("outcome", [
  z.strictObject({ outcome: z.literal("bound"), authorizeUrl: z.url() }),
  z.strictObject({ outcome: z.literal("refused") }),
]);
export type BindResponse = z.infer<typeof BindResponseSchema>;

/**
 * `POST` body of the internal connection-status read (ADR-0031 as amended —
 * the app-facing `GET /_api/connections/:ref/status` forwards here). Strict,
 * like every boundary in this file.
 */
export const ConnectionStatusRequestSchema = z.strictObject({
  identity: ConnectionStatusIdentitySchema,
  appSlug: z.string().regex(SLUG_PATTERN, "must be a lowercase DNS label (a-z, 0-9, hyphen)"),
  providerRef: ProviderRefSchema,
});
export type ConnectionStatusRequest = z.infer<typeof ConnectionStatusRequestSchema>;

/**
 * The status read's answer — Helix's own row state, the same collapse the
 * delegated-call error table makes: `connected` is the condition under which
 * the next provider-bound call dispatches (modulo a transient renewal), and
 * `not_connected` is the condition under which it answers 403
 * `connection_required` — never connected, reconnect-needed, invalidated, or a
 * dead token, indistinguishably, because the remedy (Connect) is identical.
 * `not_available` means the consult's own gates would refuse: unknown app, a
 * binding that is not effective, or a provider row missing in the caller's
 * tier. It reflects Helix's rows only — never a verified vendor-side grant.
 */
export const ConnectionStatusResponseSchema = z.strictObject({
  status: z.enum(["connected", "not_connected", "not_available"]),
});
export type ConnectionStatusResponse = z.infer<typeof ConnectionStatusResponseSchema>;

/**
 * The app-facing body of `POST /_api/connections/attempt/cancel` —
 * the helper's acknowledgement after its popup-close recovery either proves a
 * live connection or accepts a settled not-connected close. The caller is the
 * app's own page (the session cookie authorizes it; the route re-checks
 * origin), and it knows only what it chose itself: the provider ref and the
 * attempt correlation tag it put on the start URL. The edge maps the tag to
 * the attempt's OAuth `state` (CancelRequestSchema above), the one lookup key
 * the control plane's cancel arbitrates over. Strict, same fail-closed
 * discipline as every boundary here.
 */
export const AttemptCancelRequestSchema = z.strictObject({
  provider: ProviderRefSchema,
  attempt: ConsentAttemptTagSchema,
});
export type AttemptCancelRequest = z.infer<typeof AttemptCancelRequestSchema>;

/**
 * The auth-host path both consent popups enter through: the single entry
 * that signs the browser in with the platform's OIDC client before the vendor
 * redirect. The edge both serves the route at this constant and builds the
 * entry URL for the prod start route and the dev gateway's popup URL from it:
 * one definition, so the two planes cannot drift (the
 * `CONNECTIONS_CALLBACK_PATH` keep-in-sync convention,
 * `apps/portal/src/deployment.ts`).
 */
export const CONSENT_NONCE_ENTRY_PATH = "/connections/consent/start";

/**
 * The fixed OAuth callback path the vendor redirects the popup to — one fixed
 * callback per install: the auth host plus this path,
 * reached through the edge's `/connections/*` reverse proxy, portal-served.
 * The edge's proxy prefix (`apps/edge/src/routing/connectionsProxy.ts`
 * `CONNECTIONS_PREFIX`) and the portal's route registration must keep matching
 * it — the `CONNECTIONS_CALLBACK_PATH` keep-in-sync convention
 * (`apps/portal/src/deployment.ts`), now sourced here so both planes and the
 * telemetry route constant cannot drift.
 */
export const CONNECTIONS_CALLBACK_PATH = "/connections/callback";

/**
 * The dev-tier start route's response (the one-time
 * popup handoff): the dev app POSTs with its bearer token and receives either
 * a terminal outcome or a single-use popup URL.
 *
 * `popupUrl` is {@link CONSENT_NONCE_ENTRY_PATH} on the auth host with the
 * attempt's single-use `nonce` as the one query parameter — every component is
 * nonce/reference material, because the dev bearer token must never leave the
 * authenticated POST. The vendor authorize URL is deliberately **not**
 * carried: it is dropped from both start routes, and the portal re-derives it
 * at bind from the stored attempt data, keeping the PKCE verifier server-side.
 */
export const DevConsentStartResponseSchema = z.discriminatedUnion("outcome", [
  z.strictObject({ outcome: z.literal("started"), popupUrl: z.url() }),
  z.strictObject({ outcome: z.literal("already_connected") }),
  z.strictObject({ outcome: z.literal("not_available") }),
]);
export type DevConsentStartResponse = z.infer<typeof DevConsentStartResponseSchema>;

/**
 * The app-facing outcome message every consent popup page posts to its opener
 * through `window.postMessage` before closing. Three parties build or consume
 * this exact shape — the edge's
 * start-route terminal pages, the documented helper's receiver,
 * and the portal's completion pages — so it is defined once,
 * here, and parsed at every producer; a receiver that type-checks its
 * `message` events against this schema can trust nothing else about the event.
 *
 * It is a notification, never an authorization grant: completion messages
 * carry outcomes only — never credentials, dev bearer tokens, or token
 * values — and a message alone can never read as successful
 * consent to the platform (the verification is about who sent it,
 * enforced on the receiving side).
 */
export const HELIX_CONNECT_MESSAGE_SOURCE = "helix-connect";
/** The message contract's version — bumped only for a breaking shape change. */
export const CONNECT_MESSAGE_VERSION = 1;

/**
 * The message's outcome vocabulary — the helper's observable outcome set.
 * Platform pages post a subset of it; the
 * full set is the contract so a receiver's parsing never has to widen.
 */
export const CONSENT_MESSAGE_OUTCOMES = [
  "connected",
  "already_connected",
  "denied",
  "cancelled",
  "timeout",
  "blocked",
  "signin_required",
  "error",
] as const;

/**
 * Why an `error` outcome happened (`reason`
 * rides outcome `error` only). Bounded so an app can branch on it.
 */
export const CONSENT_MESSAGE_REASONS = [
  "conflict",
  "provider_unavailable",
  "provider_misconfigured",
  "provider_incompatible",
  "service_unavailable",
] as const;

/**
 * Strict: an unknown key is a producer skew and the message is a notification —
 * a receiver dropping an unexpected shape is the fail-closed posture (the
 * strict-parse discipline). `attempt` is the app-supplied correlation tag,
 * present
 * only when the start URL carried one; receivers verify it matches when
 * supplied. `reason` is `null` unless the outcome is `error`.
 */
export const ConnectOutcomeMessageSchema = z
  .strictObject({
    source: z.literal(HELIX_CONNECT_MESSAGE_SOURCE),
    version: z.literal(CONNECT_MESSAGE_VERSION),
    attempt: ConsentAttemptTagSchema.optional(),
    provider: ProviderRefSchema,
    outcome: z.enum(CONSENT_MESSAGE_OUTCOMES),
    reason: z.enum(CONSENT_MESSAGE_REASONS).nullable(),
  })
  .refine((message) => message.outcome === "error" || message.reason === null, {
    error: "reason is only carried with the error outcome",
  });
export type ConnectOutcomeMessage = z.infer<typeof ConnectOutcomeMessageSchema>;

/**
 * What `window.helix.connect()` resolves with
 * — the app-facing result type the helper's script implements and the journey
 * suites assert against. One outcome per call, never a rejection: `blocked`
 * (no popup — nothing was started, so no `attempt`), `cancelled` and `timeout`
 * (the helper's own exits), and every verified message outcome relayed with
 * the fields the message carried. `reason` rides outcome `error` only, the
 * same rule {@link ConnectOutcomeMessageSchema} enforces for the message.
 */
export const ConnectResultSchema = z
  .object({
    outcome: z.enum(CONSENT_MESSAGE_OUTCOMES),
    provider: z.string(),
    attempt: ConsentAttemptTagSchema.optional(),
    reason: z.enum(CONSENT_MESSAGE_REASONS).optional(),
  })
  .refine((result) => result.outcome === "error" || result.reason === undefined, {
    error: "reason is only carried with the error outcome",
  });
export type ConnectResult = z.infer<typeof ConnectResultSchema>;
