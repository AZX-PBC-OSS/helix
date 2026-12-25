import { createHash, randomBytes } from "node:crypto";
import { trace } from "@opentelemetry/api";
import type { FastifyReply, FastifyRequest } from "fastify";
import {
  BindRequestSchema,
  CONSENT_NONCE_ENTRY_PATH,
  ConsentNonceSchema,
  ConsentStateSchema,
  type BindResponse,
} from "@azx-pbc/shared";
import { spanUrlAttributes } from "@azx-pbc/shared/logging";
import {
  ATTR_METHOD,
  ATTR_OUTCOME,
  ROUTE_CONNECTIONS_NONCE_ENTRY,
  SPAN_CONSENT_ENTRY,
  type ConsentEntryOutcome,
  type ConsentReturnOutcome,
} from "@azx-pbc/shared/telemetry";
import { publicOrigin, type EdgeConfig } from "../config.js";
import { AUTH_PAGE_CSP, escapeHtml, renderAuthPage } from "../serving/authChrome.js";
import {
  CONSENT_BINDING_COOKIE_CAP,
  CONSENT_COOKIE_MAX_AGE_SEC,
  CONSENT_OIDC_COOKIE_CAP,
  clearConsentCookie,
  consentBindingCookieName,
  consentCookieClearLines,
  consentOidcCookieName,
  parseCookieHeader,
  serializeConsentCookie,
} from "../auth/cookies.js";
import {
  CONSENT_FLOW_TTL_SEC,
  mintConsentFlowToken,
  verifyConsentFlowToken,
  type ConsentFlowState,
} from "../auth/consentFlow.js";
import {
  codeChallengeFor,
  newCodeVerifier,
  newOidcNonce,
  newOidcState,
  type OidcClient,
} from "../auth/oidc.js";
import type { AuthKeys } from "../auth/secrets.js";
import { spanRoute } from "../telemetry.js";
import { abortOnClientGone } from "../gateway/clientGone.js";
import { callBind } from "./consultCall.js";
import type { PortalProvider } from "./portalProvider.js";

/**
 * The single auth-host consent entry and the consent branch of the OIDC
 * return. Both production and dev popups open
 * `GET /connections/consent/start?nonce=…` on the auth host, sign in through
 * the platform's OIDC client (the same client and `/callback` redirect URI the
 * login flow uses), and only then receive the vendor redirect and the
 * per-attempt browser binding cookie. The portal's bind enforces that the
 * signed-in principal owns the attempt and hashes the binding secret into the
 * attempt row.
 *
 * The OIDC round-trip state lives in its own per-attempt cookie
 * (`__Host-consent-oidc-<h(state_o)>`) carrying a `helix-consent-flow+jwt`,
 * so the login flow cookie and consent flow cookie are never interchangeable.
 */

export interface ConsentBindRuntime {
  config: EdgeConfig;
  /** null ⇒ no auth stack on this edge; the entry 503s fail-closed. */
  oidc: OidcClient | null;
  keys: AuthKeys | null;
  /** null ⇒ EDGE_PORTAL_URL unset; the entry and bind 503 fail-closed. */
  portal: PortalProvider | null;
  /** null ⇒ HELIX_INTERNAL_SECRET unset; same fail-closed answer. */
  internalKey: Buffer | null;
}

const FRESH_BYTES = 32;
const CONSENT_OIDC_STATE_PREFIX = "consent-";

function sha256Base64url(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

function singleQueryValue(params: URLSearchParams, name: string): string | null {
  const values = params.getAll(name);
  return values.length === 1 ? (values[0] ?? null) : null;
}

function sendPlainBadRequest(reply: FastifyReply): void {
  reply
    .status(400)
    .header("cache-control", "no-store")
    .type("text/plain; charset=utf-8")
    .send("Invalid connection link.\n");
}

function sendConsentHtmlPage(
  reply: FastifyReply,
  status: 200 | 503,
  html: string,
  csp: string,
): void {
  reply
    .status(status)
    .header("cache-control", "no-store")
    .header("referrer-policy", "no-referrer")
    .header("content-security-policy", csp)
    .type("text/html; charset=utf-8")
    .send(html);
}

/** The bind-refusal page is interactive (it carries the retry link), so its
 * CSP allows the one inline script that moves focus to the heading on load.
 * Like every popup page, the heading takes focus and Tab reaches the action. */
const BIND_REFUSAL_CSP = `${AUTH_PAGE_CSP}; script-src 'unsafe-inline'`;
const FOCUS_HEADING_SCRIPT = `<script>(function () {
  "use strict";
  var heading = document.querySelector("h1");
  if (heading) heading.focus();
})();</script>`;

/** The fixed refusal page when a consent return cannot be completed. */
function sendRefusalPage(reply: FastifyReply): void {
  sendConsentHtmlPage(
    reply,
    200,
    renderAuthPage({
      title: "Connection not valid",
      heading: "This connection link isn't valid anymore",
      sub: "If you were connecting an app, close this window and select Connect again in the app.",
      footHtml: `<p class="foot">AZX · Helix connect</p>`,
    }),
    AUTH_PAGE_CSP,
  );
}

/**
 * The bind-refusal page: fixed text plus a link back to the entry with
 * `prompt=select_account`, so a browser signed in as the wrong account can
 * retry without reopening the app.
 */
function sendBindRefusalPage(reply: FastifyReply, nonce: string): void {
  const retry = new URL(CONSENT_NONCE_ENTRY_PATH, "https://auth.invalid");
  retry.searchParams.set("nonce", nonce);
  retry.searchParams.set("prompt", "select_account");
  const href = `${retry.pathname}${retry.search}`;
  sendConsentHtmlPage(
    reply,
    200,
    renderAuthPage({
      title: "Connection not valid",
      heading: "This connection link isn't valid for this account",
      sub: "This link is not valid for the signed-in account or has expired.",
      bodyHtml: `<p><a href="${escapeHtml(href)}">Use a different account</a></p>
<p>Otherwise close this window and select Connect again in the app.</p>`,
      footHtml: `<p class="foot">AZX · Helix connect</p>`,
      bodyEndHtml: FOCUS_HEADING_SCRIPT,
    }),
    BIND_REFUSAL_CSP,
  );
}

function sendCouldntContinuePage(reply: FastifyReply): void {
  sendConsentHtmlPage(
    reply,
    503,
    renderAuthPage({
      title: "Couldn't continue",
      heading: "Couldn't continue the connection",
      sub: "Close this window and select Connect again in the app.",
      footHtml: `<p class="foot">AZX · Helix connect</p>`,
    }),
    AUTH_PAGE_CSP,
  );
}

/** The consent OIDC callback return found for this `/callback` request, if any. */
export interface ConsentCallbackReturn {
  state: string;
  cookieName: string;
  flowToken: string | null;
}

/**
 * Detect a consent return by cookie name: the request's query `state` names
 * the per-attempt `__Host-consent-oidc-<h(state)>` cookie. A current consent
 * state also carries a marker so its return is still recognizable when that
 * cookie is absent. An unmarked return without the cookie is an ordinary
 * login callback; an existing unmarked consent cookie still dispatches here
 * for an attempt already in flight.
 */
export function findConsentCallbackReturn(req: FastifyRequest): ConsentCallbackReturn | null {
  const url = new URL(req.raw.url ?? "/", "http://auth.invalid");
  const stateParam = singleQueryValue(url.searchParams, "state");
  if (stateParam === null) return null;
  const parsed = ConsentStateSchema.safeParse(stateParam);
  if (!parsed.success) return null;
  const cookieName = consentOidcCookieName(parsed.data);
  const flowToken = parseCookieHeader(req.headers.cookie).get(cookieName) ?? null;
  if (flowToken === null && !parsed.data.startsWith(CONSENT_OIDC_STATE_PREFIX)) return null;
  return { state: parsed.data, cookieName, flowToken };
}

export function makeConsentEntryHandler(rt: ConsentBindRuntime) {
  return spanRoute(
    SPAN_CONSENT_ENTRY,
    (req) => ({
      "http.route": ROUTE_CONNECTIONS_NONCE_ENTRY,
      [ATTR_METHOD]: req.method,
      ...spanUrlAttributes(req.url),
    }),
    async function handleConsentEntry(req: FastifyRequest, reply: FastifyReply): Promise<void> {
      const setOutcome = (outcome: ConsentEntryOutcome): void => {
        trace.getActiveSpan()?.setAttributes({ [ATTR_OUTCOME]: outcome });
      };
      const url = new URL(req.raw.url ?? "/", "http://auth.invalid");
      const nonceParam = singleQueryValue(url.searchParams, "nonce");
      const nonceParsed = nonceParam === null ? null : ConsentNonceSchema.safeParse(nonceParam);
      if (!nonceParsed?.success) {
        setOutcome("invalid");
        sendPlainBadRequest(reply);
        return;
      }

      // The wrong-account retry link may request `select_account`; every other
      // value is malformed, and the default entry sends no prompt at all.
      const promptValues = url.searchParams.getAll("prompt");
      let prompt: "select_account" | undefined;
      if (promptValues.length === 0) {
        prompt = undefined;
      } else if (promptValues.length === 1 && promptValues[0] === "select_account") {
        prompt = "select_account";
      } else {
        setOutcome("invalid");
        sendPlainBadRequest(reply);
        return;
      }

      if (!rt.oidc || !rt.oidc.isReady() || !rt.keys || !rt.portal || !rt.internalKey) {
        setOutcome("unconfigured");
        sendCouldntContinuePage(reply);
        return;
      }

      const flow: ConsentFlowState = {
        state: `${CONSENT_OIDC_STATE_PREFIX}${newOidcState()}`,
        nonce: newOidcNonce(),
        codeVerifier: newCodeVerifier(),
        consentNonce: nonceParsed.data,
      };
      const token = await mintConsentFlowToken(flow, rt.keys.flowKey);
      const cookieName = consentOidcCookieName(flow.state);
      const cookieLine = serializeConsentCookie(cookieName, token, CONSENT_FLOW_TTL_SEC);
      const clears = consentCookieClearLines(
        req.headers.cookie,
        "oidc",
        cookieName,
        CONSENT_OIDC_COOKIE_CAP,
      );

      let authorizeUrl: string;
      try {
        authorizeUrl = rt.oidc.authorizationUrl({
          state: flow.state,
          nonce: flow.nonce,
          codeChallenge: await codeChallengeFor(flow.codeVerifier),
          ...(prompt ? { prompt } : {}),
        });
      } catch {
        setOutcome("error");
        sendCouldntContinuePage(reply);
        return;
      }

      setOutcome("redirected");
      reply
        .header("set-cookie", [cookieLine, ...clears])
        .header("cache-control", "no-store")
        .header("referrer-policy", "no-referrer")
        .redirect(authorizeUrl, 302);
    },
  );
}

/**
 * The consent branch of the auth-host `/callback`: burn the consent OIDC
 * cookie, verify the consent flow token (never touching the login flow
 * cookie), exchange the IdP code for the principal `oid`, call the portal bind
 * with the hashed binding secret, and on `bound` set the per-attempt binding
 * cookie and 303 to the vendor authorize URL.
 */
export async function handleConsentCallback(
  req: FastifyRequest,
  reply: FastifyReply,
  rt: ConsentBindRuntime,
  found: ConsentCallbackReturn,
): Promise<void> {
  const setOutcome = (outcome: ConsentReturnOutcome): void => {
    trace.getActiveSpan()?.setAttributes({ [ATTR_OUTCOME]: outcome });
  };

  // Strictly one-shot: burn the consent OIDC cookie before anything else.
  reply
    .header("set-cookie", clearConsentCookie(found.cookieName))
    .header("cache-control", "no-store");

  if (!rt.oidc || !rt.keys) {
    setOutcome("unconfigured");
    sendCouldntContinuePage(reply);
    return;
  }
  if (found.flowToken === null) {
    setOutcome("invalid_flow");
    sendRefusalPage(reply);
    return;
  }
  const flow = await verifyConsentFlowToken(found.flowToken, rt.keys.flowKey);
  if (!flow || flow.state !== found.state) {
    setOutcome("invalid_flow");
    sendRefusalPage(reply);
    return;
  }

  const url = new URL(req.raw.url ?? "/callback", "http://auth.invalid");
  if (url.searchParams.has("error")) {
    setOutcome("idp_error");
    sendRefusalPage(reply);
    return;
  }

  const callbackUrl = new URL(
    (req.raw.url ?? "/callback").replace(/^[^?]*/, "/callback"),
    publicOrigin(rt.config, "auth"),
  );
  let outcome;
  try {
    outcome = await rt.oidc.exchangeCode(callbackUrl, {
      state: flow.state,
      nonce: flow.nonce,
      codeVerifier: flow.codeVerifier,
    });
  } catch {
    outcome = { kind: "invalid" as const };
  }
  if (outcome.kind !== "ok") {
    req.log.warn({ event: "consent.oidc_exchange_failed" }, "consent OIDC code exchange failed");
    setOutcome("exchange_failed");
    sendRefusalPage(reply);
    return;
  }

  if (!rt.portal || !rt.internalKey) {
    setOutcome("unconfigured");
    sendCouldntContinuePage(reply);
    return;
  }

  // The browser holds this secret in the per-attempt cookie; the portal stores
  // only its SHA-256 hash and the callback later proves possession with it.
  const bindingSecret = randomBytes(FRESH_BYTES).toString("base64url");
  const bindingHash = sha256Base64url(bindingSecret);

  const signal = abortOnClientGone(reply);

  let bound: BindResponse;
  try {
    bound = await callBind(
      rt.portal,
      rt.internalKey,
      BindRequestSchema.parse({
        nonce: flow.consentNonce,
        userOid: outcome.identity.oid,
        bindingHash,
      }),
      String(req.id),
      signal,
    );
  } catch {
    req.log.warn({ event: "consent.bind_call_failed" }, "bind call failed");
    setOutcome("error");
    sendCouldntContinuePage(reply);
    return;
  }

  if (bound.outcome === "refused") {
    setOutcome("bind_refused");
    sendBindRefusalPage(reply, flow.consentNonce);
    return;
  }

  let vendorUrl: URL;
  let attemptState: string;
  try {
    vendorUrl = new URL(bound.authorizeUrl);
    const parsedState = ConsentStateSchema.safeParse(vendorUrl.searchParams.get("state"));
    if (vendorUrl.protocol !== "https:" || !parsedState.success) {
      setOutcome("error");
      sendCouldntContinuePage(reply);
      return;
    }
    attemptState = parsedState.data;
  } catch {
    setOutcome("error");
    sendCouldntContinuePage(reply);
    return;
  }

  const bindingCookieName = consentBindingCookieName(attemptState);
  const bindingCookie = serializeConsentCookie(
    bindingCookieName,
    bindingSecret,
    CONSENT_COOKIE_MAX_AGE_SEC,
  );
  const bindingClears = consentCookieClearLines(
    req.headers.cookie,
    "binding",
    bindingCookieName,
    CONSENT_BINDING_COOKIE_CAP,
  );
  setOutcome("redirected");
  reply
    .header("set-cookie", [bindingCookie, ...bindingClears])
    .header("cache-control", "no-store")
    .header("referrer-policy", "no-referrer")
    .redirect(vendorUrl.toString(), 303);
}
