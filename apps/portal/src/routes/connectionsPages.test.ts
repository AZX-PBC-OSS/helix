import { createHash, randomBytes, randomUUID } from "node:crypto";
import { SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DevEnvelopeSecretStore } from "@azx-pbc/secret-store";
import {
  CONSENT_PROOF_HEADER,
  INTERNAL_AUDIENCE,
  INTERNAL_AUTH_HEADER,
  INTERNAL_JWT_TYP,
} from "@azx-pbc/shared";
import { deriveInternalKey, resolveInternalSecret } from "../internalJwt.js";
import { buildTestApp, uniqueSlug, type TestApp } from "../test/harness.js";

/**
 * The portal's consent callback route: internal-JWT gated (a direct call is a
 * 401 that touches nothing), GET-only (HEAD is not exposed), and proof-aware
 * (the browser binding header decides claim vs. burn).
 */

const ADMIN_GROUP = "platform-admin";
const OID_TAG = randomUUID().slice(0, 8);
const userOid = `oid-callback-page-user-${OID_TAG}`;
const CLIENT_ID = "page-fixture-client";
const CLIENT_SECRET = "PLANTED-CLIENT-SECRET-VALUE";
const PROOF = "0123456789abcdef";
const PROOF_HASH = createHash("sha256").update(PROOF).digest("base64url");
const CALLBACK_URL = "/connections/callback";
const CONSULT_URL = "/internal/connections/consult";
const BIND_URL = "/internal/connections/bind";
const ENTRY_URL = "/connections/consent/start";
const INTERNAL_KEY = deriveInternalKey(resolveInternalSecret());

const store = new DevEnvelopeSecretStore({ masterKey: randomBytes(32) });
let sealedClientSecret = "";
let t: TestApp;

const createdProviderIds: string[] = [];
const createdRefs: string[] = [];
const createdSlugs: string[] = [];

async function seededReady(tag: string): Promise<{
  slug: string;
  ref: string;
  providerId: string;
  appId: string;
}> {
  const ref = `p-${OID_TAG}-${tag}`;
  const slug = uniqueSlug("page");
  createdRefs.push(ref);
  createdSlugs.push(slug);
  const created = await t.app.inject({
    method: "POST",
    url: "/api/v1/apps",
    headers: { authorization: "Bearer owner" },
    payload: { slug, displayName: "Page fixture", visibility: { mode: "internal" } },
  });
  expect(created.statusCode).toBe(201);
  const appId = created.json().id as string;
  const provider = await t.prisma.connectionProvider.create({
    data: {
      ref,
      kind: "rest-delegated",
      displayName: "Fixture vendor",
      authorizeEndpoint: "https://vendor.example/oauth/authorize",
      tokenEndpoint: "https://vendor.example/oauth/token",
      requestedScopes: ["read"],
      apiOrigins: ["https://api.asana.com"],
      tokenPlacement: { kind: "header-bearer" },
      env: "prod",
      clientIdMaterial: await store.seal(CLIENT_ID),
      clientSecretMaterial: sealedClientSecret,
    },
  });
  createdProviderIds.push(provider.id);
  const put = await t.app.inject({
    method: "PUT",
    url: `/api/v1/apps/${slug}/manifest`,
    headers: { authorization: "Bearer owner" },
    payload: {
      capabilities: {
        mcp: [],
        externalOrigins: [],
        fetch: { shim: false, origins: [{ origin: "https://api.asana.com", provider: ref }] },
      },
    },
  });
  expect(put.statusCode).toBe(200);
  const approve = await t.app.inject({
    method: "POST",
    url: `/api/v1/approvals/${put.json().pending}/approve`,
    headers: { authorization: "Bearer admin" },
  });
  expect(approve.statusCode).toBe(200);
  return { slug, ref, providerId: provider.id, appId };
}

function mintToken(): Promise<string> {
  return new SignJWT({})
    .setProtectedHeader({ alg: "HS256", typ: INTERNAL_JWT_TYP })
    .setAudience(INTERNAL_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("30s")
    .sign(INTERNAL_KEY);
}

async function authedJson(): Promise<Record<string, string>> {
  return {
    [INTERNAL_AUTH_HEADER]: await mintToken(),
    "content-type": "application/json",
  };
}

async function consult(
  fixture: { slug: string; ref: string },
  nonce: string,
): Promise<{ state: string; nonce: string; authorizeUrl: string }> {
  const res = await t.app.inject({
    method: "POST",
    url: CONSULT_URL,
    headers: await authedJson(),
    payload: {
      identity: { kind: "user", userOid, nonce },
      appSlug: fixture.slug,
      providerRef: fixture.ref,
      openerOrigin: "https://app.example.test",
      callbackUrl: "https://auth.example.test/connections/callback",
    },
  });
  expect(res.statusCode).toBe(200);
  const authorizeUrl = res.json().authorizeUrl as string;
  return {
    state: new URL(authorizeUrl).searchParams.get("state") as string,
    nonce,
    authorizeUrl,
  };
}

async function bind(nonce: string): Promise<void> {
  const res = await t.app.inject({
    method: "POST",
    url: BIND_URL,
    headers: await authedJson(),
    payload: { nonce, userOid, bindingHash: PROOF_HASH },
  });
  expect(res.statusCode).toBe(200);
  expect(res.json()).toMatchObject({ outcome: "bound" });
}

beforeAll(async () => {
  process.env.PORTAL_ADMIN_GROUP_ID = ADMIN_GROUP;
  sealedClientSecret = await store.seal(CLIENT_SECRET);
  t = buildTestApp({
    auth: {
      verifiers: [
        {
          verify: async (token) =>
            token === "owner"
              ? { oid: userOid, sub: "owner@azx.io", via: "oidc", groups: [] }
              : token === "admin"
                ? { oid: "oid-admin", sub: "admin@azx.io", via: "oidc", groups: [ADMIN_GROUP] }
                : null,
        },
      ],
      publicConfig: null,
    },
    secretStore: store,
  });
  await t.app.ready();
});

afterAll(async () => {
  await t.prisma.connectionConsentAttempt.deleteMany({
    where: { providerId: { in: createdProviderIds } },
  });
  await t.prisma.auditEvent.deleteMany({ where: { actor: { in: [userOid] } } });
  await t.prisma.userConnection.deleteMany({
    where: { providerId: { in: createdProviderIds } },
  });
  await t.prisma.approvalRequest.deleteMany({ where: { app: { slug: { in: createdSlugs } } } });
  await t.prisma.app.deleteMany({ where: { slug: { in: createdSlugs } } });
  await t.prisma.connectionProvider.deleteMany({ where: { ref: { in: createdRefs } } });
  await t.close();
});

describe("route surface", () => {
  it("serves no nonce entry route", async () => {
    const res = await t.app.inject({ url: `${ENTRY_URL}?nonce=0123456789abcdef` });
    expect(res.statusCode).toBe(404);
  });

  it("refuses HEAD on the callback and does not touch an attempt", async () => {
    const fixture = await seededReady("head");
    const { state, nonce } = await consult(fixture, "head-nonce-123456");
    await bind(nonce);
    const res = await t.app.inject({
      method: "HEAD",
      url: `${CALLBACK_URL}?error=access_denied&state=${state}`,
      headers: { [INTERNAL_AUTH_HEADER]: await mintToken() },
    });
    expect(res.statusCode).toBe(404);
    expect(
      (await t.prisma.connectionConsentAttempt.findUnique({ where: { state } }))
        ?.browserBindingHash,
    ).toBe(PROOF_HASH);
  });

  it("refuses a direct callback without the internal token: 401, nothing read or modified", async () => {
    const fixture = await seededReady("no-jwt");
    const { state, nonce } = await consult(fixture, "no-jwt-nonce-123456");
    await bind(nonce);
    const res = await t.app.inject({
      url: `${CALLBACK_URL}?error=access_denied&state=${state}`,
      headers: { [CONSENT_PROOF_HEADER]: PROOF },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("unauthorized");
    const row = await t.prisma.connectionConsentAttempt.findUniqueOrThrow({ where: { state } });
    expect(row.browserBindingHash).toBe(PROOF_HASH);
  });
});

describe("proof-aware callback", () => {
  it("accepts a matching proof and completes the claim (declined page here)", async () => {
    const fixture = await seededReady("match");
    const { state, nonce } = await consult(fixture, "match-nonce-123456");
    await bind(nonce);
    const res = await t.app.inject({
      url: `${CALLBACK_URL}?error=access_denied&state=${state}`,
      headers: {
        [INTERNAL_AUTH_HEADER]: await mintToken(),
        [CONSENT_PROOF_HEADER]: PROOF,
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("You declined the connection");
    expect(await t.prisma.connectionConsentAttempt.findUnique({ where: { state } })).toBeNull();
  });

  it("burns the attempt and renders the fixed refusal when the proof is missing", async () => {
    const fixture = await seededReady("missing");
    const { state, nonce } = await consult(fixture, "missing-nonce-1234");
    await bind(nonce);
    const res = await t.app.inject({
      url: `${CALLBACK_URL}?error=access_denied&state=${state}`,
      headers: { [INTERNAL_AUTH_HEADER]: await mintToken() },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("isn't valid anymore");
    expect(res.body).not.toContain("postMessage");
    expect(await t.prisma.connectionConsentAttempt.findUnique({ where: { state } })).toBeNull();
    const audit = await t.prisma.auditEvent.findFirstOrThrow({
      where: { action: "connection.consent_rejected", appId: fixture.appId },
    });
    expect(audit.metadata).toMatchObject({ reason: "unbound_browser" });
  });

  it("burns the attempt when the proof does not match", async () => {
    const fixture = await seededReady("mismatch");
    const { state, nonce } = await consult(fixture, "mismatch-nonce-1234");
    await bind(nonce);
    const res = await t.app.inject({
      url: `${CALLBACK_URL}?error=access_denied&state=${state}`,
      headers: {
        [INTERNAL_AUTH_HEADER]: await mintToken(),
        [CONSENT_PROOF_HEADER]: "other-proof",
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("isn't valid anymore");
    expect(await t.prisma.connectionConsentAttempt.findUnique({ where: { state } })).toBeNull();
  });
});
