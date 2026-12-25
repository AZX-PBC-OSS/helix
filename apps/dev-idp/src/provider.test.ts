import { get } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startDevIdp, type RunningDevIdp } from "./start.js";
import {
  ALL_SCOPES,
  CLI_CLIENT_ID,
  EDGE_CLIENT_ID,
  EDGE_CLIENT_SECRET_DEFAULT,
  PORTAL_AUDIENCE,
  WEB_CLIENT_ID,
  findFixtureUser,
  pairwiseSub,
} from "./fixtures.js";
import { decodeJwtPayload, runAuthCodeFlow, runDeviceFlow } from "./testing.js";

const REDIRECT_URI = "https://auth.local.helix.azxlabs.io:8080/callback";
const WEB_REDIRECT_URI = "http://localhost:5173/auth/callback";
const WEB_ORIGIN = "http://localhost:5173";

let idp: RunningDevIdp;

beforeAll(async () => {
  idp = await startDevIdp({
    port: 0,
    edgeRedirectUris: [REDIRECT_URI],
    webRedirectUris: [WEB_REDIRECT_URI],
  });
});

afterAll(async () => {
  await idp.close();
});

describe("discovery", () => {
  // Node's fetch supplies its own Host header. Use http.get to exercise the wire value.
  function discoveryStatus(...hosts: string[]): Promise<number | undefined> {
    return new Promise((resolve, reject) => {
      const url = new URL("/.well-known/openid-configuration", idp.issuer);
      const headers = hosts.flatMap((host) => ["Host", host]);
      get(url, { headers }, (res) => {
        res.resume();
        resolve(res.statusCode);
      }).on("error", reject);
    });
  }

  it("accepts the issuer host regardless of case", async () => {
    expect(await discoveryStatus(new URL(idp.issuer).host.toUpperCase())).toBe(200);
  });

  it.each(["/", "\\", "?", "#"])(
    "rejects a Host containing %s before discovery",
    async (delimiter) => {
      const authority = new URL(idp.issuer).host;
      expect(await discoveryStatus("other.example" + delimiter + authority)).toBe(400);
    },
  );

  it("rejects an unexpected hostname or port", async () => {
    expect(await discoveryStatus("other.example:" + idp.port)).toBe(400);
    expect(await discoveryStatus("localhost:1")).toBe(400);
  });

  it("rejects duplicate Host headers even when the first matches", async () => {
    expect(await discoveryStatus(new URL(idp.issuer).host, "other.example")).toBe(400);
  });

  it("serves a discovery document with the bound-port issuer", async () => {
    const res = await fetch(`${idp.issuer}/.well-known/openid-configuration`);
    expect(res.status).toBe(200);
    const doc = (await res.json()) as Record<string, unknown>;
    expect(doc.issuer).toBe(idp.issuer);
    expect(doc.device_authorization_endpoint).toBe(`${idp.issuer}/device/auth`);
    expect(doc.jwks_uri).toBe(`${idp.issuer}/jwks`);
  });

  it("serves a JWKS with an RS256 signing key", async () => {
    const res = await fetch(`${idp.issuer}/jwks`);
    const jwks = (await res.json()) as { keys: Array<Record<string, unknown>> };
    expect(jwks.keys.length).toBeGreaterThan(0);
    expect(jwks.keys[0]?.alg).toBe("RS256");
    expect(jwks.keys[0]?.use).toBe("sig");
    // The private half must never be served.
    expect(jwks.keys[0]?.d).toBeUndefined();
  });
});

describe("device flow (the CLI path)", () => {
  it("yields a portal-audience JWT access token with actor claims", async () => {
    const tokens = await runDeviceFlow(idp.issuer, "alice@azx.dev");
    const claims = decodeJwtPayload(tokens.accessToken);
    const alice = findFixtureUser("alice@azx.dev")!;

    expect(claims.iss).toBe(idp.issuer);
    expect(claims.aud).toBe(PORTAL_AUDIENCE);
    // The CLI client's own pairwise subject for alice — opaque, and never the
    // stable cross-client identity (that is the `oid` claim).
    expect(claims.sub).toBe(pairwiseSub(CLI_CLIENT_ID, alice));
    expect(claims.oid).toBe(alice.oid);
    expect(claims.email).toBe("alice@azx.dev");
    expect(claims.name).toBe(alice.name);
    expect(tokens.refreshToken).toBeTruthy();
  });
});

describe("authorization-code flow (the edge path)", () => {
  it("puts oid, groups, email, and name in the ID token itself", async () => {
    const result = await runAuthCodeFlow({
      issuer: idp.issuer,
      clientId: EDGE_CLIENT_ID,
      clientSecret: EDGE_CLIENT_SECRET_DEFAULT,
      redirectUri: REDIRECT_URI,
      userEmail: "bob@azx.dev",
      nonce: "nonce-under-test",
    });
    const bob = findFixtureUser("bob@azx.dev")!;

    expect(result.idTokenClaims.sub).toBe(pairwiseSub(EDGE_CLIENT_ID, bob));
    expect(result.idTokenClaims.oid).toBe(bob.oid);
    expect(result.idTokenClaims.nonce).toBe("nonce-under-test");
    // conformIdTokenClaims: false is what keeps these in the ID token —
    // the edge never calls userinfo (Entra parity).
    expect(result.idTokenClaims.groups).toEqual(["eng-team"]);
    expect(result.idTokenClaims.email).toBe("bob@azx.dev");
    expect(result.idTokenClaims.name).toBe(bob.name);
  });

  it("honours a requestable prompt=select_account", async () => {
    const result = await runAuthCodeFlow({
      issuer: idp.issuer,
      clientId: EDGE_CLIENT_ID,
      clientSecret: EDGE_CLIENT_SECRET_DEFAULT,
      redirectUri: REDIRECT_URI,
      userEmail: "alice@azx.dev",
      prompt: "select_account",
    });
    const alice = findFixtureUser("alice@azx.dev")!;
    expect(result.idTokenClaims.oid).toBe(alice.oid);
  });

  it("denies an unregistered redirect_uri", async () => {
    await expect(
      runAuthCodeFlow({
        issuer: idp.issuer,
        clientId: EDGE_CLIENT_ID,
        clientSecret: EDGE_CLIENT_SECRET_DEFAULT,
        redirectUri: "https://evil.example.com/callback",
        userEmail: "bob@azx.dev",
      }),
    ).rejects.toThrow();
  });

  it("rejects a code exchange without PKCE", async () => {
    // (edge client; the same pkce.required guard covers every client)
    // pkce.required is () => true; an authorize request with no challenge
    // must fail before any login happens.
    const authorize = new URL(`${idp.issuer}/auth`);
    authorize.search = new URLSearchParams({
      client_id: EDGE_CLIENT_ID,
      response_type: "code",
      redirect_uri: REDIRECT_URI,
      scope: ALL_SCOPES,
      state: "s",
      nonce: "n",
    }).toString();
    const res = await fetch(authorize, { redirect: "manual" });
    const location = res.headers.get("location") ?? "";
    expect(location).toContain("error=invalid_request");
  });
});

describe("authorization-code flow (the portal SPA path)", () => {
  it("public client + PKCE yields a portal-audience JWT, with CORS for the browser", async () => {
    const result = await runAuthCodeFlow({
      issuer: idp.issuer,
      clientId: WEB_CLIENT_ID,
      // no clientSecret: public client, client_id goes in the body
      redirectUri: WEB_REDIRECT_URI,
      userEmail: "alice@azx.dev",
      origin: WEB_ORIGIN,
    });
    const alice = findFixtureUser("alice@azx.dev")!;
    const claims = decodeJwtPayload(result.accessToken);

    expect(claims.iss).toBe(idp.issuer);
    expect(claims.aud).toBe(PORTAL_AUDIENCE);
    expect(claims.sub).toBe(pairwiseSub(WEB_CLIENT_ID, alice));
    expect(claims.oid).toBe(alice.oid);
    expect(claims.email).toBe("alice@azx.dev");
    // The browser does the code exchange from JS — without this CORS header
    // the SPA login fails silently (oidc-provider denies CORS by default).
    expect(result.tokenResponseHeaders.get("access-control-allow-origin")).toBe(WEB_ORIGIN);
  });

  it("denies an unregistered redirect_uri for the SPA client", async () => {
    await expect(
      runAuthCodeFlow({
        issuer: idp.issuer,
        clientId: WEB_CLIENT_ID,
        redirectUri: "http://evil.example.com/auth/callback",
        userEmail: "alice@azx.dev",
      }),
    ).rejects.toThrow();
  });

  it("refuses browser-origin token requests from non-SPA clients", async () => {
    // Same exchange as the edge test, but with a browser Origin attached: the
    // clientBasedCORS hook must refuse anything that isn't the SPA client —
    // oidc-provider rejects the request outright (400), not just headerless.
    await expect(
      runAuthCodeFlow({
        issuer: idp.issuer,
        clientId: EDGE_CLIENT_ID,
        clientSecret: EDGE_CLIENT_SECRET_DEFAULT,
        redirectUri: REDIRECT_URI,
        userEmail: "bob@azx.dev",
        origin: WEB_ORIGIN,
      }),
    ).rejects.toThrow(/not allowed for client/);
  });
});

describe("pairwise subjects + stable oid (ADR-0048 decision 7)", () => {
  it("presents a different sub to every client for the same user — and the same oid to all", async () => {
    const alice = findFixtureUser("alice@azx.dev")!;
    const device = decodeJwtPayload((await runDeviceFlow(idp.issuer, "alice@azx.dev")).accessToken);
    const edge = (
      await runAuthCodeFlow({
        issuer: idp.issuer,
        clientId: EDGE_CLIENT_ID,
        clientSecret: EDGE_CLIENT_SECRET_DEFAULT,
        redirectUri: REDIRECT_URI,
        userEmail: "alice@azx.dev",
      })
    ).idTokenClaims;
    const web = decodeJwtPayload(
      (
        await runAuthCodeFlow({
          issuer: idp.issuer,
          clientId: WEB_CLIENT_ID,
          redirectUri: WEB_REDIRECT_URI,
          userEmail: "alice@azx.dev",
          origin: WEB_ORIGIN,
        })
      ).accessToken,
    );

    const subs = [device.sub, edge.sub, web.sub];
    // Three clients, three distinct subjects for one human — the Entra
    // behavior this IdP existed without until ADR-0048, and the reason the
    // production identity bug was invisible locally.
    expect(new Set(subs).size).toBe(3);
    for (const sub of subs) {
      expect(sub).toMatch(/^[A-Za-z0-9_-]{43}$/);
    }
    // The cross-client identity is the oid claim, identical everywhere.
    expect([device.oid, edge.oid, web.oid]).toEqual([alice.oid, alice.oid, alice.oid]);
  });
});

describe("omitOidClaim (the fail-closed fixture, ADR-0048 decision 2)", () => {
  let bare: RunningDevIdp;

  beforeAll(async () => {
    bare = await startDevIdp({ port: 0, omitOidClaim: true });
  });

  afterAll(async () => {
    await bare.close();
  });

  it("issues tokens with sub and actor claims but no oid", async () => {
    const tokens = await runDeviceFlow(bare.issuer, "alice@azx.dev");
    const claims = decodeJwtPayload(tokens.accessToken);
    const alice = findFixtureUser("alice@azx.dev")!;

    expect(claims.sub).toBe(pairwiseSub(CLI_CLIENT_ID, alice));
    expect(claims.oid).toBeUndefined();
    expect(claims.email).toBe("alice@azx.dev");
  });
});
