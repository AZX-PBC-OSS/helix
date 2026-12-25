import { describe, expect, it } from "vitest";
import {
  CONSENT_BINDING_COOKIE_CAP,
  CONSENT_OIDC_COOKIE_CAP,
  FLOW_COOKIE,
  SESSION_COOKIE,
  clearConsentCookie,
  clearFlowCookie,
  clearSessionCookie,
  consentBindingCookieName,
  consentCookieClearLines,
  consentCookieHash,
  consentOidcCookieName,
  parseCookieHeader,
  serializeConsentCookie,
  serializeFlowCookie,
  serializeSessionCookie,
} from "./cookies.js";

describe("parseCookieHeader", () => {
  it("parses simple pairs and trims whitespace", () => {
    const jar = parseCookieHeader("a=1; b=2;c=3");
    expect(jar.get("a")).toBe("1");
    expect(jar.get("b")).toBe("2");
    expect(jar.get("c")).toBe("3");
  });

  it("returns empty for absent or junk headers", () => {
    expect(parseCookieHeader(undefined).size).toBe(0);
    expect(parseCookieHeader("").size).toBe(0);
    expect(parseCookieHeader("no-equals-here; ;;").size).toBe(0);
  });

  it("unquotes quoted values", () => {
    expect(parseCookieHeader('a="hello"').get("a")).toBe("hello");
    // A lone quote is not a quoted pair.
    expect(parseCookieHeader('a="x').get("a")).toBe('"x');
  });

  it("keeps values containing '='", () => {
    expect(parseCookieHeader("t=abc=def==").get("t")).toBe("abc=def==");
  });

  it("treats conflicting duplicate names as absent (ambiguity is rejected)", () => {
    const jar = parseCookieHeader(`${SESSION_COOKIE}=real; ${SESSION_COOKIE}=forged; other=1`);
    expect(jar.has(SESSION_COOKIE)).toBe(false);
    expect(jar.get("other")).toBe("1");
  });

  it("collapses duplicate names with identical values", () => {
    expect(parseCookieHeader("a=same; a=same").get("a")).toBe("same");
  });

  it("is exact about names — near-miss shadow cookies do not match", () => {
    const jar = parseCookieHeader(`session=evil; __host-session=evil; _Host-session=evil`);
    expect(jar.has(SESSION_COOKIE)).toBe(false);
    expect(jar.get("session")).toBe("evil"); // present, but nothing reads it
  });
});

describe("serializers", () => {
  it("emits __Host- compliant attributes (Secure, Path=/, no Domain)", () => {
    const cookie = serializeSessionCookie("abc123", 3600);
    expect(cookie).toBe(
      `${SESSION_COOKIE}=abc123; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=3600`,
    );
    expect(cookie).not.toContain("Domain");

    expect(serializeFlowCookie("x.y.z", 600)).toContain(`${FLOW_COOKIE}=x.y.z; Path=/; Secure`);
  });

  it("clears with Max-Age=0 and the same attributes", () => {
    expect(clearSessionCookie()).toBe(
      `${SESSION_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`,
    );
    expect(clearFlowCookie()).toContain("Max-Age=0");
  });

  it("refuses values outside the emitted charset (header-injection guard)", () => {
    expect(() => serializeSessionCookie("evil;Path=/x", 60)).toThrow(/charset/);
    expect(() => serializeSessionCookie("a\r\nSet-Cookie: b", 60)).toThrow(/charset/);
    expect(() => serializeFlowCookie("", 60)).toThrow(/charset/);
  });
});

describe("per-attempt consent cookies", () => {
  it("names both families from h(state): 22 chars of base64url(SHA-256(state))", () => {
    const state = "s".repeat(43);
    const hash = consentCookieHash(state);
    expect(hash).toHaveLength(22);
    expect(hash).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(consentOidcCookieName(state)).toBe(`__Host-consent-oidc-${hash}`);
    expect(consentBindingCookieName(state)).toBe(`__Host-consent-${hash}`);
    // The two families never collide for the same state.
    expect(consentOidcCookieName(state)).not.toBe(consentBindingCookieName(state));
  });

  it("serializes with the exact __Host- attribute set and no Domain", () => {
    const name = consentBindingCookieName("s".repeat(43));
    const line = serializeConsentCookie(name, "secret-value");
    expect(line).toBe(`${name}=secret-value; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=300`);
    expect(line).not.toContain("Domain");
    expect(clearConsentCookie(name)).toBe(
      `${name}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`,
    );
  });

  it("refuses jws-invalid or non-consent cookie names and values", () => {
    expect(() => serializeConsentCookie("__Host-consent-short", "x")).toThrow();
    expect(() => serializeConsentCookie(consentOidcCookieName("s".repeat(43)), "")).toThrow();
    expect(() =>
      serializeConsentCookie(consentOidcCookieName("s".repeat(43)), "evil;Path=/x"),
    ).toThrow();
  });

  it("clears excess cookies of the same family when setting a new one, bounded by the caps", () => {
    const oidcNames = Array.from({ length: CONSENT_OIDC_COOKIE_CAP }, (_, i) =>
      consentOidcCookieName(`state-${i}-${"x".repeat(35)}`),
    );
    const newName = consentOidcCookieName(`state-new-${"y".repeat(34)}`);
    const bindingName = consentBindingCookieName("b".repeat(43));
    const header = [...oidcNames, bindingName].map((n) => `${n}=v`).join("; ");
    const clears = consentCookieClearLines(header, "oidc", newName, CONSENT_OIDC_COOKIE_CAP);
    // Four existing OIDC cookies + the new one exceeds the cap of four: the
    // earliest is cleared, and the binding family is never touched.
    expect(clears).toEqual([`${oidcNames[0]}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`]);
    expect(clears.join("\n")).not.toContain(bindingName);

    const bindingNames = Array.from({ length: CONSENT_BINDING_COOKIE_CAP }, (_, i) =>
      consentBindingCookieName(`bind-${i}-${"z".repeat(35)}`),
    );
    const newBinding = consentBindingCookieName(`bind-new-${"w".repeat(34)}`);
    const bindingHeader = bindingNames.map((n) => `${n}=v`).join("; ");
    const bindingClears = consentCookieClearLines(
      bindingHeader,
      "binding",
      newBinding,
      CONSENT_BINDING_COOKIE_CAP,
    );
    expect(bindingClears).toHaveLength(1);
    expect(bindingClears[0]).toContain(`${bindingNames[0]}=;`);
    // OIDC cookies are a different family and are never cleared as binding excess.
    expect(
      consentCookieClearLines(
        oidcNames.map((n) => `${n}=v`).join("; "),
        "binding",
        newBinding,
        CONSENT_BINDING_COOKIE_CAP,
      ),
    ).toEqual([]);
  });

  it("clears nothing when the family is under its cap", () => {
    const one = consentOidcCookieName("a".repeat(43));
    const two = consentOidcCookieName("b".repeat(43));
    expect(consentCookieClearLines(`${one}=v`, "oidc", two, CONSENT_OIDC_COOKIE_CAP)).toEqual([]);
  });

  it("ignores malformed names in a consent family instead of throwing on hostile input", () => {
    const valid = consentOidcCookieName("a".repeat(43));
    const header = [
      "__Host-consent-oidc-short=v",
      "__Host-consent-short=v",
      "__Host-consent-bad-alias=v",
      `${valid}=v`,
    ].join("; ");
    expect(
      consentCookieClearLines(header, "oidc", consentOidcCookieName("b".repeat(43)), 4),
    ).toEqual([]);
    expect(
      consentCookieClearLines(header, "binding", consentBindingCookieName("c".repeat(43)), 8),
    ).toEqual([]);
  });
});
