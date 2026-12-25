import { createHash, randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { testAuthConfig, testEdgeConfig } from "../test/config.js";
import {
  FakeBlobReader,
  FakeOidcClient,
  FakeRegistry,
  FakeSessionStore,
  registryEntry,
} from "../test/fakes.js";
import {
  CONSENT_BINDING_COOKIE_CAP,
  CONSENT_OIDC_COOKIE_CAP,
  consentBindingCookieName,
  consentOidcCookieName,
} from "../auth/cookies.js";
import { deriveAuthKeys } from "../auth/secrets.js";
import { mintConsentFlowToken } from "../auth/consentFlow.js";
import type { PortalProvider, PortalProxyRequest, PortalProxyResponse } from "./portalProvider.js";
import type { BindRequest, BindResponse } from "@azx-pbc/shared";

const APP_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SLUG = "demo";
const AUTH_HOST = { host: "auth.local.helix.azxlabs.io" };
const APP_HOST = { host: `${SLUG}.local.helix.azxlabs.io` };
const PLATFORM_HOST = { host: "localhost:8080" };
const NONCE = "0123456789abcdef";
const ATTEMPT_STATE = "a".repeat(43);
const AUTH_ORIGIN = "https://auth.local.helix.azxlabs.io:8080";
const INTERNAL_SECRET = randomBytes(32);
const AUTH_SECRET = Buffer.from("0123456789abcdef0123456789abcdef");
const KEYS = deriveAuthKeys(AUTH_SECRET);

class FakeBindPortal implements PortalProvider {
  readonly requests: { target: string; body: string }[] = [];
  response: BindResponse = {
    outcome: "bound",
    authorizeUrl: `https://vendor.example/authorize?state=${ATTEMPT_STATE}&code_challenge=${"X".repeat(43)}&code_challenge_method=S256`,
  };
  status = 200;
  error: Error | null = null;

  async proxy(req: PortalProxyRequest): Promise<PortalProxyResponse> {
    const chunks: Buffer[] = [];
    if (req.body) {
      for await (const chunk of req.body) chunks.push(chunk as Buffer);
    }
    this.requests.push({ target: req.target, body: Buffer.concat(chunks).toString("utf8") });
    if (this.error) throw this.error;
    return {
      status: this.status,
      headers: { "content-type": "application/json" },
      body: Readable.from([Buffer.from(JSON.stringify(this.response))]),
    };
  }

  async close(): Promise<void> {}
}

function buildEdge(
  opts: {
    portal?: PortalProvider | null;
    internalSecret?: Buffer | null;
    oidc?: FakeOidcClient;
  } = {},
) {
  const portal = opts.portal === undefined ? new FakeBindPortal() : opts.portal;
  const oidc = opts.oidc ?? new FakeOidcClient();
  const blob = new FakeBlobReader();
  blob.set(`apps/b/1/connections/consent/start`, { body: "app asset", contentType: "text/plain" });
  const app = buildApp({
    config: testEdgeConfig({
      auth: testAuthConfig({ secret: AUTH_SECRET }),
      internalSecret: opts.internalSecret === undefined ? INTERNAL_SECRET : opts.internalSecret,
    }),
    registry: new FakeRegistry([
      registryEntry({ appId: APP_ID, slug: SLUG, blobPrefix: "apps/b/1/" }),
    ]),
    blob,
    sessions: new FakeSessionStore(),
    oidc,
    portal,
  });
  return { app, portal: portal as FakeBindPortal, oidc, blob };
}

function setCookies(res: { headers: Record<string, unknown> }): string[] {
  const raw = res.headers["set-cookie"];
  return Array.isArray(raw) ? (raw as string[]) : raw ? [String(raw)] : [];
}

function cookieLine(res: { headers: Record<string, unknown> }, name: string): string | undefined {
  return setCookies(res).find((line) => line.startsWith(`${name}=`));
}

function cookieValue(line: string): string {
  return line.slice(line.indexOf("=") + 1, line.indexOf(";"));
}

async function enter(
  app: Awaited<ReturnType<typeof buildEdge>>["app"],
  opts: { nonce?: string; prompt?: string; cookie?: string } = {},
) {
  const params = new URLSearchParams();
  params.set("nonce", opts.nonce ?? NONCE);
  if (opts.prompt) params.set("prompt", opts.prompt);
  return app.inject({
    url: `/connections/consent/start?${params.toString()}`,
    headers: { ...AUTH_HOST, ...(opts.cookie ? { cookie: opts.cookie } : {}) },
  });
}

describe("the auth-host consent entry", () => {
  it("sets the per-attempt consent OIDC cookie and redirects to the IdP with no prompt by default", async () => {
    const h = buildEdge();
    const res = await enter(h.app);
    expect(res.statusCode).toBe(302);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
    expect(res.headers.location).toMatch(/^https:\/\/idp\.example\/authorize\?/);

    const location = new URL(res.headers.location as string);
    const state = location.searchParams.get("state") as string;
    expect(location.searchParams.get("prompt")).toBeNull();
    const name = consentOidcCookieName(state);
    const line = cookieLine(res, name);
    expect(line).toBeTruthy();
    expect(line).toMatch(
      new RegExp(`^${name}=[A-Za-z0-9_.-]+; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=300$`),
    );
    // The signed token carries the attempt's consent nonce.
    const token = cookieValue(line as string);
    expect(token.split(".")).toHaveLength(3);
    await h.app.close();
  });

  it("passes prompt=select_account through for the wrong-account retry link", async () => {
    const h = buildEdge();
    const res = await enter(h.app, { prompt: "select_account" });
    expect(res.statusCode).toBe(302);
    expect(new URL(res.headers.location as string).searchParams.get("prompt")).toBe(
      "select_account",
    );
    await h.app.close();
  });

  it("400s a malformed or repeated nonce and a bad prompt, contacting nothing", async () => {
    const h = buildEdge();
    for (const url of [
      "/connections/consent/start",
      "/connections/consent/start?nonce=short",
      `/connections/consent/start?nonce=${NONCE}&nonce=${NONCE}`,
      `/connections/consent/start?nonce=${NONCE}&prompt=none`,
      `/connections/consent/start?nonce=${NONCE}&prompt=select_account&prompt=login`,
    ]) {
      const res = await h.app.inject({ url, headers: AUTH_HOST });
      expect(res.statusCode, url).toBe(400);
      expect(res.body).toContain("Invalid connection link");
      expect(setCookies(res)).toEqual([]);
    }
    expect(h.oidc.authorizeRequests).toHaveLength(0);
    await h.app.close();
  });

  it("503s when the auth stack or portal seam is unconfigured", async () => {
    for (const opts of [{ portal: null }, { internalSecret: null }]) {
      const h = buildEdge(opts);
      const res = await enter(h.app);
      expect(res.statusCode).toBe(503);
      expect(res.body).toContain("Couldn&#39;t continue the connection");
      expect(res.headers.location).toBeUndefined();
      await h.app.close();
    }
  });

  it("clears excess cookies of the same family when setting a new one", async () => {
    const h = buildEdge();
    const oldNames = Array.from({ length: CONSENT_OIDC_COOKIE_CAP }, (_, i) =>
      consentOidcCookieName(`old-state-${i}-${"x".repeat(30)}`),
    );
    const res = await enter(h.app, {
      cookie: oldNames.map((n) => `${n}=v`).join("; "),
    });
    expect(res.statusCode).toBe(302);
    const lines = setCookies(res);
    expect(lines).toHaveLength(2);
    expect(lines.some((l) => l.startsWith(`${oldNames[0]}=;`))).toBe(true);
    await h.app.close();
  });

  it("app hosts keep serving the path as an asset and platform hosts 404", async () => {
    const h = buildEdge();
    const asset = await h.app.inject({ url: "/connections/consent/start", headers: APP_HOST });
    expect(asset.statusCode).toBe(200);
    expect(asset.body).toBe("app asset");
    const platform = await h.app.inject({
      url: "/connections/consent/start",
      headers: PLATFORM_HOST,
    });
    expect(platform.statusCode).toBe(404);
    await h.app.close();
  });

  it("refuses HEAD on the entry and never falls through to the portal proxy", async () => {
    const h = buildEdge();
    const res = await h.app.inject({
      method: "HEAD",
      url: "/connections/consent/start",
      headers: AUTH_HOST,
    });
    expect(res.statusCode).toBe(404);
    expect(h.portal.requests).toHaveLength(0);
    await h.app.close();
  });
});

describe("the consent branch of the auth-host callback", () => {
  async function startFlow(h: ReturnType<typeof buildEdge>) {
    const entry = await enter(h.app);
    expect(entry.statusCode).toBe(302);
    const authorize = new URL(entry.headers.location as string);
    const state = authorize.searchParams.get("state") as string;
    const cookieName = consentOidcCookieName(state);
    const line = cookieLine(entry, cookieName) as string;
    const token = cookieValue(line);
    return { state, cookieName, token, cookie: `${cookieName}=${token}` };
  }

  it("binds, sets the per-attempt binding cookie, clears the OIDC cookie, and 303s to the vendor", async () => {
    const h = buildEdge();
    const flow = await startFlow(h);
    const res = await h.app.inject({
      url: `/callback?code=idp-code&state=${flow.state}`,
      headers: { ...AUTH_HOST, cookie: flow.cookie },
    });
    expect(res.statusCode).toBe(303);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
    const location = new URL(res.headers.location as string);
    expect(location.origin).toBe("https://vendor.example");
    expect(location.pathname).toBe("/authorize");
    expect(location.searchParams.get("state")).toBe(ATTEMPT_STATE);

    // The consent OIDC cookie is burned; the binding cookie carries a 43-char
    // secret with the exact __Host- attributes.
    const lines = setCookies(res);
    expect(
      lines.some(
        (l) => l === `${flow.cookieName}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`,
      ),
    ).toBe(true);
    const bindingName = consentBindingCookieName(ATTEMPT_STATE);
    const bindingLine = lines.find((l) => l.startsWith(`${bindingName}=`));
    expect(bindingLine).toBeTruthy();
    expect(bindingLine).toMatch(
      new RegExp(
        `^${bindingName}=[A-Za-z0-9_-]{43}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=300$`,
      ),
    );
    const secret = cookieValue(bindingLine as string);

    // The portal bind carried the attempt nonce, the signed-in oid, and the
    // hash of the cookie secret, never the secret itself.
    expect(h.portal.requests).toHaveLength(1);
    expect(h.portal.requests[0]!.target).toBe("/internal/connections/bind");
    const sent = JSON.parse(h.portal.requests[0]!.body) as BindRequest;
    expect(sent.nonce).toBe(NONCE);
    expect(sent.userOid).toBe(h.oidc.identity.oid);
    expect(sent.bindingHash).toBe(createHash("sha256").update(secret).digest("base64url"));
    expect(h.portal.requests[0]!.body).not.toContain(secret);
    await h.app.close();
  });

  it("refuses HEAD on the consent OIDC callback without binding the attempt", async () => {
    const h = buildEdge();
    const flow = await startFlow(h);
    const res = await h.app.inject({
      method: "HEAD",
      url: `/callback?code=idp-code&state=${flow.state}`,
      headers: { ...AUTH_HOST, cookie: flow.cookie },
    });
    expect(res.statusCode).toBe(404);
    expect(h.portal.requests).toHaveLength(0);
    expect(setCookies(res)).toEqual([]);
    await h.app.close();
  });

  it("does not touch the login flow cookie, and a login return never touches the consent cookie", async () => {
    const h = buildEdge();
    const flow = await startFlow(h);
    const loginCookie = "__Host-oidc-flow=some-login-flow";
    const res = await h.app.inject({
      url: `/callback?code=idp-code&state=${flow.state}`,
      headers: { ...AUTH_HOST, cookie: `${flow.cookie}; ${loginCookie}` },
    });
    expect(res.statusCode).toBe(303);
    const lines = setCookies(res);
    expect(lines.some((l) => l.startsWith("__Host-oidc-flow="))).toBe(false);
    expect(lines.some((l) => l.startsWith(`${flow.cookieName}=;`))).toBe(true);

    // A login callback (no consent cookie for its state) clears only the login
    // flow cookie and never a consent cookie.
    const consentCookie = `${consentOidcCookieName("z".repeat(43))}=still-there`;
    const login = await h.app.inject({
      url: `/callback?code=x&state=${"y".repeat(43)}`,
      headers: { ...AUTH_HOST, cookie: `${loginCookie}; ${consentCookie}` },
    });
    expect(login.statusCode).toBe(400);
    const loginLines = setCookies(login);
    expect(loginLines.some((l) => l.startsWith("__Host-oidc-flow=;"))).toBe(true);
    expect(loginLines.some((l) => l.startsWith("__Host-consent-oidc-"))).toBe(false);
    await h.app.close();
  });

  it("refuses on an OIDC error or a tampered/expired consent cookie, binding nothing", async () => {
    const h = buildEdge();
    const flow = await startFlow(h);
    const errorCase = await h.app.inject({
      url: `/callback?error=access_denied&state=${flow.state}`,
      headers: { ...AUTH_HOST, cookie: flow.cookie },
    });
    expect(errorCase.statusCode).toBe(200);
    expect(errorCase.body).toContain("isn&#39;t valid anymore");
    expect(errorCase.headers.location).toBeUndefined();
    expect(h.portal.requests).toHaveLength(0);

    const tampered = await h.app.inject({
      url: `/callback?code=idp-code&state=${flow.state}`,
      headers: { ...AUTH_HOST, cookie: `${flow.cookieName}=tampered.jws.token` },
    });
    expect(tampered.statusCode).toBe(200);
    expect(tampered.body).toContain("isn&#39;t valid anymore");
    expect(h.portal.requests).toHaveLength(0);
    await h.app.close();
  });

  it("refuses an expired consent OIDC flow token, binding nothing", async () => {
    const h = buildEdge();
    const flow = await startFlow(h);
    const expired = await new SignJWT({
      state: flow.state,
      nonce: "oidc-nonce",
      codeVerifier: "verifier",
      consentNonce: NONCE,
    })
      .setProtectedHeader({ alg: "HS256", typ: "helix-consent-flow+jwt" })
      .setIssuedAt(Math.floor(Date.now() / 1000) - 600)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 300)
      .sign(KEYS.flowKey);
    const res = await h.app.inject({
      url: `/callback?code=idp-code&state=${flow.state}`,
      headers: { ...AUTH_HOST, cookie: `${flow.cookieName}=${expired}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("isn&#39;t valid anymore");
    expect(h.portal.requests).toHaveLength(0);
    await h.app.close();
  });

  it("renders the consent refusal when the consent cookie is missing, without clearing a login flow", async () => {
    const h = buildEdge();
    const flow = await startFlow(h);
    const res = await h.app.inject({
      url: `/callback?code=idp-code&state=${flow.state}`,
      headers: { ...AUTH_HOST, cookie: "__Host-oidc-flow=some-login-flow" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("isn&#39;t valid anymore");
    expect(h.portal.requests).toHaveLength(0);
    expect(setCookies(res).some((line) => line.startsWith("__Host-oidc-flow=;"))).toBe(false);
    await h.app.close();
  });

  it("refuses a consent return with no authorization code", async () => {
    const h = buildEdge();
    const flow = await startFlow(h);
    const res = await h.app.inject({
      url: `/callback?state=${flow.state}`,
      headers: { ...AUTH_HOST, cookie: flow.cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("isn&#39;t valid anymore");
    expect(h.portal.requests).toHaveLength(0);
    await h.app.close();
  });

  it("renders the fixed refusal with a select_account retry link on a bind refusal", async () => {
    const h = buildEdge();
    h.portal.response = { outcome: "refused" };
    const flow = await startFlow(h);
    const res = await h.app.inject({
      url: `/callback?code=idp-code&state=${flow.state}`,
      headers: { ...AUTH_HOST, cookie: flow.cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers.location).toBeUndefined();
    expect(res.body).toContain("This link is not valid for the signed-in account or has expired");
    expect(res.body).toMatch(/close this window and select Connect again in the app/i);
    expect(res.headers["content-security-policy"]).toContain("script-src 'unsafe-inline'");
    expect(res.body).toContain("heading.focus()");
    const hrefMatch = /href="([^"]+)"/.exec(res.body);
    expect(hrefMatch).toBeTruthy();
    const retry = new URL(hrefMatch![1]!.replace(/&amp;/g, "&"), AUTH_ORIGIN);
    expect(retry.pathname).toBe("/connections/consent/start");
    expect(retry.searchParams.get("nonce")).toBe(NONCE);
    expect(retry.searchParams.get("prompt")).toBe("select_account");
    // No binding cookie was set.
    expect(
      setCookies(res).some(
        (l) => l.startsWith("__Host-consent-") && !l.startsWith("__Host-consent-oidc-"),
      ),
    ).toBe(false);
    await h.app.close();
  });

  it("503s couldn't-continue on a failed bind call, setting no binding cookie", async () => {
    const h = buildEdge();
    h.portal.error = new Error("portal failed");
    const flow = await startFlow(h);
    const res = await h.app.inject({
      url: `/callback?code=idp-code&state=${flow.state}`,
      headers: { ...AUTH_HOST, cookie: flow.cookie },
    });
    expect(res.statusCode).toBe(503);
    expect(res.body).toContain("Couldn&#39;t continue the connection");
    expect(res.headers.location).toBeUndefined();
    await h.app.close();
  });

  it.each([
    {
      label: "a plain http authorize URL",
      authorizeUrl: `http://vendor.example/authorize?state=${ATTEMPT_STATE}`,
    },
    {
      label: "an authorize URL with no state",
      authorizeUrl: "https://vendor.example/authorize",
    },
    {
      label: "an authorize URL with an invalid state",
      authorizeUrl: "https://vendor.example/authorize?state=short",
    },
  ])("503s couldn't-continue and sets no binding cookie for $label", async ({ authorizeUrl }) => {
    const h = buildEdge();
    h.portal.response = { outcome: "bound", authorizeUrl };
    const flow = await startFlow(h);
    const res = await h.app.inject({
      url: `/callback?code=idp-code&state=${flow.state}`,
      headers: { ...AUTH_HOST, cookie: flow.cookie },
    });
    expect(res.statusCode).toBe(503);
    expect(res.body).toContain("Couldn&#39;t continue the connection");
    expect(res.headers.location).toBeUndefined();
    expect(
      setCookies(res).some(
        (l) => l.startsWith("__Host-consent-") && !l.startsWith("__Host-consent-oidc-"),
      ),
    ).toBe(false);
    await h.app.close();
  });

  it("clears the oldest existing binding cookie when the cap is reached on callback", async () => {
    const h = buildEdge();
    const flow = await startFlow(h);
    const existing = Array.from({ length: CONSENT_BINDING_COOKIE_CAP }, (_, i) =>
      consentBindingCookieName(`existing-state-${i}-${"x".repeat(30)}`),
    );
    const res = await h.app.inject({
      url: `/callback?code=idp-code&state=${flow.state}`,
      headers: {
        ...AUTH_HOST,
        cookie: [...existing.map((n) => `${n}=v`), flow.cookie].join("; "),
      },
    });
    expect(res.statusCode).toBe(303);
    const lines = setCookies(res);
    const newBinding = lines.find((l) =>
      l.startsWith(`${consentBindingCookieName(ATTEMPT_STATE)}=`),
    );
    expect(newBinding).toBeTruthy();
    expect(
      lines.some((l) => l === `${existing[0]}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`),
    ).toBe(true);
    expect(lines.some((l) => l.startsWith(`${existing[1]}=`))).toBe(false);
    expect(
      lines.some(
        (l) => l === `${flow.cookieName}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`,
      ),
    ).toBe(true);
    await h.app.close();
  });

  it("rejects a consent token minted for a different state", async () => {
    const h = buildEdge();
    const flow = await startFlow(h);
    const otherState = "b".repeat(43);
    const token = await mintConsentFlowToken(
      {
        state: otherState,
        nonce: "oidc-nonce",
        codeVerifier: "verifier",
        consentNonce: NONCE,
      },
      KEYS.flowKey,
    );
    const res = await h.app.inject({
      url: `/callback?code=idp-code&state=${flow.state}`,
      headers: {
        ...AUTH_HOST,
        cookie: `${consentOidcCookieName(flow.state)}=${token}`,
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("isn&#39;t valid anymore");
    expect(h.portal.requests).toHaveLength(0);
    // The state's consent OIDC cookie is burned on the refusal response.
    expect(setCookies(res)).toContain(
      `${consentOidcCookieName(flow.state)}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`,
    );
    await h.app.close();
  });
});
