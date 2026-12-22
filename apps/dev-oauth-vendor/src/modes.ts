import { z } from "zod";

/**
 * The fixture's mode vocabulary — the shared test surface every consumer
 * suite (portal callback, egress renewal, edge flow, browser lane) imports
 * rather than restating.
 *
 * These are test knobs, not claims about any real vendor's behavior. Nothing
 * here may be read as "vendors rotate refresh tokens" or "vendors use this
 * scope convention". Real-vendor behavior belongs to live acceptance testing,
 * which no fixture substitutes for.
 */

/**
 * Token-endpoint behavior. The mode is per-instance (chosen at
 * `startDevOAuthVendor` or via `setModes`), never a module-level variable, so
 * concurrently running suites cannot leak state into each other.
 *
 * - `rotating` — a refresh grant retires the presented refresh token and
 *   issues a replacement, which the response carries as `refresh_token`.
 * - `non-rotating` — a refresh grant succeeds and omits `refresh_token`; the
 *   presented token stays valid (the retain-on-omission semantics).
 * - `hang` — every token request stalls until the caller gives up (the
 *   response is never written while the client is listening), to exercise
 *   timeout handling.
 * - `consumed-then-drop` — the presented grant (refresh token or
 *   authorization code) is consumed and a standard `invalid_grant` error is
 *   returned: nothing usable comes back, and the grant is gone on retry.
 */
export const TOKEN_MODES = ["rotating", "non-rotating", "hang", "consumed-then-drop"] as const;
export const TokenModeSchema = z.enum(TOKEN_MODES);
export type TokenMode = (typeof TOKEN_MODES)[number];

/** Authorize-endpoint behavior: complete the code flow, or refuse it. */
export const AUTHORIZE_MODES = ["approve", "deny"] as const;
export const AuthorizeModeSchema = z.enum(AUTHORIZE_MODES);
export type AuthorizeMode = (typeof AUTHORIZE_MODES)[number];

/**
 * Authorize-endpoint progression:
 *
 * - `none`: validate and redirect straight to `redirect_uri` (the default).
 * - `interactive`: after validation serve an HTML document carrying
 *   `Cross-Origin-Opener-Policy: same-origin` with a Continue link to the
 *   continuation endpoint, so a real browser commits the document across a
 *   COOP boundary before the final redirect.
 * - `auto`: serve the same document with an immediate meta-refresh
 *   continuation.
 */
export const COOP_HOP_MODES = ["none", "interactive", "auto"] as const;
export const CoopHopModeSchema = z.enum(COOP_HOP_MODES);
export type CoopHopMode = (typeof COOP_HOP_MODES)[number];

const NarrowedScopesSchema = z.array(z.string().min(1)).min(1);

const VendorModeFields = {
  tokenMode: TokenModeSchema,
  authorizeMode: AuthorizeModeSchema,
  coopHop: CoopHopModeSchema,
  /** Require HTTP Basic on POST /token and reject form-body client secrets. */
  requireClientSecretBasic: z.boolean(),
  /** Token responses advertise exactly these scopes instead of the granted set. */
  narrowedScopes: NarrowedScopesSchema.nullable(),
  /** Omit `scope` from refresh_token responses (RFC 6749 section 6). */
  omitRefreshScope: z.boolean(),
} as const;

/** A partial mode patch for `setModes`; absent keys keep their current value. */
export const VendorModesPatchSchema = z.object(VendorModeFields).partial();

/** Per-instance mode state, read at request time. */
export const VendorModesSchema = z.object({
  tokenMode: VendorModeFields.tokenMode.default("rotating"),
  authorizeMode: VendorModeFields.authorizeMode.default("approve"),
  coopHop: VendorModeFields.coopHop.default("none"),
  requireClientSecretBasic: VendorModeFields.requireClientSecretBasic.default(false),
  narrowedScopes: VendorModeFields.narrowedScopes.default(null),
  omitRefreshScope: VendorModeFields.omitRefreshScope.default(false),
});
export type VendorModes = z.infer<typeof VendorModesSchema>;

/**
 * The popup journeys the real-browser lane drives against the fixture.
 * Suites import this list so a journey added to the fixture's contract is
 * visibly missing from any lane that has not covered it yet.
 */
export const JOURNEYS = [
  "popup-consent-success",
  "popup-blocked",
  "consent-denied",
  "consent-cancelled",
  "consent-timeout",
  "lost-completion-signaling",
  "safe-completion-notification",
  "coop-hop-consent-success",
  "coop-hop-manual-close",
  "coop-hop-denial",
  "cross-user-isolation",
] as const;
export type Journey = (typeof JOURNEYS)[number];

/** The single fixture client (confidential), overridable per instance. */
export const DEFAULT_CLIENT_ID = "dev-oauth-client";
export const DEFAULT_CLIENT_SECRET = "dev-oauth-secret";

/**
 * The header the API destination checks when the token did not arrive as
 * `Authorization: Bearer` — the named-header placement (`TokenPlacement`
 * kind `header` in @azx-pbc/shared), overridable per instance.
 */
export const DEFAULT_API_TOKEN_HEADER = "x-user-token";
