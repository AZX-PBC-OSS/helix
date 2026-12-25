import { createHash } from "node:crypto";

/**
 * Cookie handling, hand-rolled: the platform's cookies are the app-host
 * session, the auth-host login OIDC flow state, and the two per-attempt
 * consent cookies (the consent OIDC flow cookie and the browser binding
 * cookie). A parser plus a handful of serializers is less trusted-path surface
 * than @fastify/cookie (dep-minimal rule, project plan §6).
 *
 * Every name carries the `__Host-` prefix (architecture §4.2): browsers refuse
 * to store them with a `Domain` attribute, which is the cookie-tossing
 * defense: a malicious sibling app cannot shadow them. The consent cookie
 * families are per-attempt (`h(state)` in the name) so several apps and tabs
 * can run at once, and bounded by a cap that clears excess cookies when a new
 * one is set.
 */

export const SESSION_COOKIE = "__Host-session";
export const FLOW_COOKIE = "__Host-oidc-flow";

/** Both consent cookie families live for the attempt's five-minute TTL. */
export const CONSENT_COOKIE_MAX_AGE_SEC = 300;
export const CONSENT_OIDC_COOKIE_CAP = 4;
export const CONSENT_BINDING_COOKIE_CAP = 8;
const CONSENT_OIDC_PREFIX = "__Host-consent-oidc-";
const CONSENT_BINDING_PREFIX = "__Host-consent-";
const CONSENT_HASH_LENGTH = 22;

/** `h(x)`: first 22 chars of base64url(SHA-256(x)). */
export function consentCookieHash(value: string): string {
  return createHash("sha256").update(value).digest("base64url").slice(0, CONSENT_HASH_LENGTH);
}

export function consentOidcCookieName(state: string): string {
  return `${CONSENT_OIDC_PREFIX}${consentCookieHash(state)}`;
}

export function consentBindingCookieName(state: string): string {
  return `${CONSENT_BINDING_PREFIX}${consentCookieHash(state)}`;
}

type ConsentCookieFamily = "oidc" | "binding";

const CONSENT_SUFFIX_PATTERN = /^[A-Za-z0-9_-]{22}$/;

function inConsentFamily(name: string, family: ConsentCookieFamily): boolean {
  const prefix = family === "oidc" ? CONSENT_OIDC_PREFIX : CONSENT_BINDING_PREFIX;
  if (!name.startsWith(prefix)) return false;
  if (family === "binding" && name.startsWith(CONSENT_OIDC_PREFIX)) return false;
  return CONSENT_SUFFIX_PATTERN.test(name.slice(prefix.length));
}

/** Cookie-value charset we ever emit: base64url / JWS compact. */
const VALUE_PATTERN = /^[A-Za-z0-9_.-]+$/;

/**
 * Parse a Cookie header into a name → value map. A name sent twice with
 * different values is dropped entirely — an ambiguous credential is treated
 * as absent rather than letting attacker-ordered duplicates win.
 */
export function parseCookieHeader(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!header) return out;
  const ambiguous = new Set<string>();

  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    let value = part.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1);
    }
    if (!name) continue;
    const existing = out.get(name);
    if (existing !== undefined && existing !== value) {
      ambiguous.add(name);
    }
    out.set(name, value);
  }

  for (const name of ambiguous) out.delete(name);
  return out;
}

function assertValue(value: string): void {
  if (!VALUE_PATTERN.test(value)) {
    throw new Error("cookie value contains characters outside the emitted charset");
  }
}

/**
 * `__Host-` requirements are non-negotiable: Secure, Path=/, no Domain.
 * HttpOnly keeps app JS away from it; Lax still sends it on top-level
 * navigations (the redirect back from auth).
 */
export function serializeSessionCookie(value: string, maxAgeSec: number): string {
  assertValue(value);
  return `${SESSION_COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(maxAgeSec)}`;
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`;
}

/** Flow cookie lives only for the IdP round-trip on the auth host. */
export function serializeFlowCookie(value: string, maxAgeSec: number): string {
  assertValue(value);
  return `${FLOW_COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(maxAgeSec)}`;
}

export function clearFlowCookie(): string {
  return `${FLOW_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`;
}

const CONSENT_COOKIE_NAME_PATTERN = /^__Host-consent-(?:oidc-)?[A-Za-z0-9_-]{22}$/;

function assertConsentCookieName(name: string): void {
  if (!CONSENT_COOKIE_NAME_PATTERN.test(name)) {
    throw new Error("consent cookie name is not a per-attempt __Host- consent name");
  }
}

/** One per-attempt consent cookie with the exact `__Host-` attribute set. */
export function serializeConsentCookie(
  name: string,
  value: string,
  maxAgeSec = CONSENT_COOKIE_MAX_AGE_SEC,
): string {
  assertConsentCookieName(name);
  assertValue(value);
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(maxAgeSec)}`;
}

export function clearConsentCookie(name: string): string {
  assertConsentCookieName(name);
  return `${name}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`;
}

/**
 * Clear lines for other cookies in the same per-attempt family when setting
 * `newName`: keeps at most `cap - 1` existing names (header order, so the
 * earliest are cleared) so the new cookie leaves exactly `cap` at most. The
 * request's own names are the bound; no cookie-jar enumeration exists.
 */
export function consentCookieClearLines(
  cookieHeader: string | undefined,
  family: ConsentCookieFamily,
  newName: string,
  cap: number,
): string[] {
  const names = [...parseCookieHeader(cookieHeader).keys()]
    .filter((name) => inConsentFamily(name, family))
    .filter((name) => name !== newName);
  const excess = Math.max(0, names.length - (cap - 1));
  return names.slice(0, excess).map((name) => clearConsentCookie(name));
}
