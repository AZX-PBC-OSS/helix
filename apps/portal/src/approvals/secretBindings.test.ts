import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DevEnvelopeSecretStore } from "@azx-pbc/secret-store";
import type { TokenVerifier } from "../plugins/auth.js";
import type { PrismaClient } from "../db/client.js";
import { buildTestApp, createTestPrisma, uniqueSlug, type TestApp } from "../test/harness.js";

const verifiers: TokenVerifier[] = [
  {
    verify: async (token) =>
      token === "owner"
        ? { oid: "oauth-owner", sub: "oauth-owner", via: "oidc", groups: [] }
        : token === "admin"
          ? { oid: "oauth-admin", sub: "oauth-admin", via: "oidc", groups: ["oauth-admins"] }
          : null,
  },
];
const owner = { authorization: "Bearer owner" },
  admin = { authorization: "Bearer admin" };
const store = new DevEnvelopeSecretStore({ masterKey: randomBytes(32) });
let t: TestApp;
const recipe = {
  kind: "oauth-service-account",
  tokenEndpoint: "https://identity.example/token",
  grantType: "password",
  clientAuthentication: "none",
  scopes: ["read"],
};
const value = JSON.stringify({
  kind: recipe.kind,
  username: "username-SENTINEL",
  password: "password-SENTINEL",
});
beforeAll(async () => {
  process.env.PORTAL_ADMIN_GROUP_ID = "oauth-admins";
  t = buildTestApp({ auth: { verifiers, publicConfig: null }, secretStore: store });
  await t.app.ready();
});
afterAll(async () => t.close());
async function setup() {
  const slug = uniqueSlug();
  const res = await t.app.inject({
    method: "POST",
    url: "/api/v1/apps",
    headers: owner,
    payload: { slug, displayName: "OAuth test" },
  });
  expect(res.statusCode).toBe(201);
  return { slug, appId: res.json().id as string };
}
const create = (slug: string, env = "prod") =>
  t.app.inject({
    method: "POST",
    url: `/api/v1/apps/${slug}/secrets`,
    headers: owner,
    payload: { name: "service", injection: recipe, value, env },
  });
const save = (slug: string, origin = "https://api.example") =>
  t.app.inject({
    method: "PUT",
    url: `/api/v1/apps/${slug}/manifest`,
    headers: owner,
    payload: {
      capabilities: {
        fetch: { origins: [{ origin, connection: "service" }] },
      },
    },
  });
const approve = (id: string) =>
  t.app.inject({ method: "POST", url: `/api/v1/approvals/${id}/approve`, headers: admin });

describe("service-account approval and lifecycle", () => {
  it("records immutable recipients in approval, keeps material private, and permits rotation without reapproval", async () => {
    const { slug, appId } = await setup();
    const secret = await create(slug);
    expect(secret.statusCode).toBe(201);
    expect(secret.body).not.toContain("SENTINEL");
    const filed = await save(slug);
    expect(filed.statusCode).toBe(200);
    const pending = await t.prisma.approvalRequest.findUniqueOrThrow({
      where: { id: filed.json().pending },
    });
    expect(JSON.stringify(pending.deltas)).toContain("https://identity.example/token");
    expect(JSON.stringify(pending.deltas)).not.toContain("SENTINEL");
    const decision = await approve(pending.id);
    expect(decision.statusCode, decision.body).toBe(200);
    expect(await t.prisma.secretConnectionBinding.findMany({ where: { appId } })).toMatchObject([
      { secretId: secret.json().id, env: "prod" },
    ]);
    const rotated = await t.app.inject({
      method: "POST",
      url: `/api/v1/apps/${slug}/secrets/service/rotate`,
      headers: owner,
      payload: { value },
    });
    expect(rotated.statusCode).toBe(200);
    expect(
      (await t.prisma.appSecret.findUniqueOrThrow({ where: { id: secret.json().id } }))
        .credentialGeneration,
    ).toBe(2);
    expect((await save(slug)).json().pending).toBeFalsy();
  });
  it("rejects approval after same-name replacement, and re-elevates an already approved replacement", async () => {
    const { slug } = await setup();
    await create(slug);
    const filed = await save(slug);
    await t.app.inject({
      method: "DELETE",
      url: `/api/v1/apps/${slug}/secrets/service`,
      headers: owner,
    });
    await create(slug);
    expect((await approve(filed.json().pending)).statusCode).toBe(409);
    const again = await save(slug);
    expect((await approve(again.json().pending)).statusCode).toBe(200);
    await t.app.inject({
      method: "DELETE",
      url: `/api/v1/apps/${slug}/secrets/service`,
      headers: owner,
    });
    await create(slug);
    const refile = await save(slug);
    expect(refile.json().pending).toBeTruthy();
  });
  it("invalidates an approved global binding when an app secret shadows it", async () => {
    const { slug, appId } = await setup();
    const secret = await t.prisma.appSecret.create({
      data: {
        scope: "global",
        name: "service",
        material: await store.seal(value),
        injection: recipe,
        createdBy: "oauth-admin",
      },
    });
    try {
      await t.prisma.appSecretGrant.create({
        data: { secretId: secret.id, appId, grantedBy: "oauth-admin" },
      });
      const filed = await save(slug);
      expect((await approve(filed.json().pending)).statusCode).toBe(200);
      await create(slug);
      const read = await t.app.inject({
        method: "GET",
        url: `/api/v1/apps/${slug}/manifest`,
        headers: owner,
      });
      expect(read.json().secretBindings).toMatchObject([{ effective: false }]);
      expect((await save(slug)).json().pending).toBeTruthy();
    } finally {
      await t.prisma.appSecret.delete({ where: { id: secret.id } });
    }
  });
  it("requires fresh approval for a new environment and refuses credential/configuration mismatches", async () => {
    const { slug } = await setup();
    await create(slug);
    const filed = await save(slug);
    expect((await approve(filed.json().pending)).statusCode).toBe(200);
    await create(slug, "dev");
    expect((await save(slug)).json().pending).toBeTruthy();
    const bad = await t.app.inject({
      method: "POST",
      url: `/api/v1/apps/${slug}/secrets/service/rotate`,
      headers: owner,
      payload: { value: "SENTINEL-private" },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.body).not.toContain("SENTINEL");
    const staticBlob = await t.app.inject({
      method: "POST",
      url: `/api/v1/apps/${slug}/secrets`,
      headers: owner,
      payload: { name: "bad", value },
    });
    expect(staticBlob.statusCode).toBe(400);
  });
  it("canonicalizes origins for approval, inspection and replacement approval", async () => {
    const { slug, appId } = await setup();
    await create(slug);
    const origin = "https://API.example:443/";
    expect((await approve((await save(slug, origin)).json().pending)).statusCode).toBe(200);
    expect(await t.prisma.secretConnectionBinding.findMany({ where: { appId } })).toMatchObject([
      { origin: "https://api.example" },
    ]);
    const inspect = () =>
      t.app.inject({ method: "GET", url: `/api/v1/apps/${slug}/manifest`, headers: owner });
    expect((await inspect()).json().secretBindings).toMatchObject([{ effective: true }]);
    await t.app.inject({
      method: "DELETE",
      url: `/api/v1/apps/${slug}/secrets/service`,
      headers: owner,
    });
    await create(slug);
    expect((await inspect()).json().secretBindings).toMatchObject([{ effective: false }]);
    const refile = await save(slug, origin);
    expect(refile.json().pending).toBeTruthy();
    expect((await approve(refile.json().pending)).statusCode).toBe(200);
    expect((await inspect()).json().secretBindings).toMatchObject([{ effective: true }]);
  });
  it("requires approval for static and OAuth replacements and prunes removed destinations", async () => {
    const { slug, appId } = await setup();
    const createStatic = () =>
      t.app.inject({
        method: "POST",
        url: `/api/v1/apps/${slug}/secrets`,
        headers: owner,
        payload: { name: "service", value: "static-key" },
      });
    await createStatic();
    expect((await approve((await save(slug)).json().pending)).statusCode).toBe(200);
    expect(await t.prisma.secretConnectionBinding.count({ where: { appId } })).toBe(1);
    await t.app.inject({
      method: "DELETE",
      url: `/api/v1/apps/${slug}/secrets/service`,
      headers: owner,
    });
    await createStatic();
    expect((await approve((await save(slug)).json().pending)).statusCode).toBe(200);
    await t.app.inject({
      method: "DELETE",
      url: `/api/v1/apps/${slug}/secrets/service`,
      headers: owner,
    });
    await create(slug);
    expect((await approve((await save(slug)).json().pending)).statusCode).toBe(200);
    await t.app.inject({
      method: "DELETE",
      url: `/api/v1/apps/${slug}/secrets/service`,
      headers: owner,
    });
    await createStatic();
    const refile = await save(slug);
    expect(refile.json().pending).toBeTruthy();
    expect((await approve(refile.json().pending)).statusCode).toBe(200);
    expect(await t.prisma.secretConnectionBinding.count({ where: { appId } })).toBe(1);
    const removed = await t.app.inject({
      method: "PUT",
      url: `/api/v1/apps/${slug}/manifest`,
      headers: owner,
      payload: { capabilities: {} },
    });
    expect(removed.statusCode).toBe(200);
    expect(await t.prisma.secretConnectionBinding.count({ where: { appId } })).toBe(0);
    expect((await save(slug)).json().pending).toBeTruthy();
  });
  it("requires approval for an existing app-creation declaration when a static key becomes available", async () => {
    const slug = uniqueSlug();
    const caps = { fetch: { origins: [{ origin: "https://api.example", connection: "service" }] } };
    const created = await t.app.inject({
      method: "POST",
      url: "/api/v1/apps",
      headers: owner,
      payload: { slug, displayName: "At creation", capabilities: caps },
    });
    expect(created.statusCode).toBe(201);
    const missing = await save(slug);
    expect(missing.json().manifest.secretBindings).toMatchObject([
      { missing: true, effective: false },
    ]);
    expect(missing.json().pending).toBeNull();
    const baseline = await t.app.inject({
      method: "PUT",
      url: `/api/v1/apps/${slug}/manifest`,
      headers: owner,
      payload: { capabilities: { ...caps, data: { user: true } } },
    });
    expect(baseline.statusCode).toBe(200);
    expect(baseline.json().pending).toBeNull();
    expect(await t.prisma.approvalRequest.count({ where: { appId: created.json().id } })).toBe(0);
    const secret = await t.app.inject({
      method: "POST",
      url: `/api/v1/apps/${slug}/secrets`,
      headers: owner,
      payload: { name: "service", value: "fixture" },
    });
    expect(secret.statusCode).toBe(201);
    const binding = { where: { appId: created.json().id } };
    expect(await t.prisma.secretConnectionBinding.count(binding)).toBe(0);
    const refile = () =>
      t.app.inject({
        method: "PUT",
        url: `/api/v1/apps/${slug}/manifest`,
        headers: owner,
        payload: { capabilities: { ...caps, data: { user: true } } },
      });
    const [filed, repeated] = await Promise.all([refile(), refile()]);
    expect(repeated.json().pending).toBe(filed.json().pending);
    expect(filed.json().manifest.secretBindings[0].pending).toBe(filed.json().pending);
    expect(await t.prisma.approvalRequest.count(binding)).toBe(1);
    expect(
      await t.prisma.auditEvent.count({ where: { ...binding.where, action: "approval.request" } }),
    ).toBe(1);
    expect(filed.json().manifest.secretBindings).toMatchObject([{ effective: false }]);
    expect((await approve(filed.json().pending)).statusCode).toBe(200);
    expect(await t.prisma.secretConnectionBinding.findMany(binding)).toMatchObject([
      { secretId: secret.json().id },
    ]);
    const rotated = await t.app.inject({
      method: "POST",
      url: `/api/v1/apps/${slug}/secrets/service/rotate`,
      headers: owner,
      payload: { value: "rotated-fixture" },
    });
    expect(rotated.statusCode).toBe(200);
    expect((await save(slug)).json().pending).toBeFalsy();
  });

  it("refiles a whole pending request when one of its two credential identities changes", async () => {
    const slug = uniqueSlug();
    const caps = {
      fetch: {
        origins: [
          { origin: "https://one.example", connection: "first" },
          { origin: "https://two.example", connection: "second" },
        ],
      },
    };
    await t.app.inject({
      method: "POST",
      url: "/api/v1/apps",
      headers: owner,
      payload: { slug, displayName: "Bundled", capabilities: caps },
    });
    const add = (name: string) =>
      t.app.inject({
        method: "POST",
        url: `/api/v1/apps/${slug}/secrets`,
        headers: owner,
        payload: { name, value: "fixture" },
      });
    await add("first");
    await add("second");
    const submit = () =>
      t.app.inject({
        method: "PUT",
        url: `/api/v1/apps/${slug}/manifest`,
        headers: owner,
        payload: { capabilities: caps },
      });
    const original = (await submit()).json().pending;
    await t.app.inject({
      method: "DELETE",
      url: `/api/v1/apps/${slug}/secrets/second`,
      headers: owner,
    });
    await add("second");
    expect((await approve(original)).statusCode).toBe(409);
    const replacement = await submit();
    expect(replacement.json().pending).toBeTruthy();
    expect(replacement.json().pending).not.toBe(original);
    expect((await submit()).json().pending).toBe(replacement.json().pending);
    expect((await approve(replacement.json().pending)).statusCode).toBe(200);
    expect((await submit()).json().pending).toBeNull();
  });

  it("lets removal commit while a reapproval is waiting to write app policy", async () => {
    const { slug, appId } = await setup();
    await create(slug);
    expect((await approve((await save(slug)).json().pending)).statusCode).toBe(200);
    await create(slug, "dev");
    const id = (await save(slug)).json().pending;
    let atWrite!: () => void;
    let release!: () => void;
    const reached = new Promise<void>((resolve) => {
      atWrite = resolve;
    });
    const resume = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prisma = createTestPrisma().$extends({
      query: {
        app: {
          async updateMany({ args, query }) {
            atWrite();
            await resume;
            return query(args);
          },
        },
      },
    }) as unknown as PrismaClient;
    const slow = buildTestApp({
      prisma,
      auth: { verifiers, publicConfig: null },
      secretStore: store,
    });
    const decision = slow.app
      .inject({ method: "POST", url: `/api/v1/approvals/${id}/approve`, headers: admin })
      .then((reply) => reply.statusCode);
    try {
      await reached;
      const removed = await t.app.inject({
        method: "PUT",
        url: `/api/v1/apps/${slug}/manifest`,
        headers: owner,
        payload: { capabilities: {} },
      });
      release();
      expect(removed.statusCode).toBe(200);
      expect(await decision).toBe(409);
      expect(await t.prisma.secretConnectionBinding.count({ where: { appId } })).toBe(0);
    } finally {
      release();
      await decision;
      await slow.close();
    }
  });

  it("refuses new and legacy empty secret approval requests", async () => {
    const { slug, appId } = await setup();
    expect((await save(slug)).statusCode).toBe(400);
    await create(slug);
    const id = (await save(slug)).json().pending;
    await t.app.inject({
      method: "DELETE",
      url: `/api/v1/apps/${slug}/secrets/service`,
      headers: owner,
    });
    const request = await t.prisma.approvalRequest.findUniqueOrThrow({ where: { id } });
    const deltas = (request.deltas as Record<string, string>[]).map((d) => ({
      ...d,
      secretStamps: [],
    }));
    await t.prisma.approvalRequest.update({ where: { id }, data: { deltas } });
    expect((await approve(id)).statusCode).toBe(409);
    expect(await t.prisma.secretConnectionBinding.count({ where: { appId } })).toBe(0);
  });

  it("allows global dev credentials and never allows OAuth under platform scope", async () => {
    const name = `oauth-${randomUUID().slice(0, 8)}`;
    const response = await t.app.inject({
      method: "POST",
      url: "/api/v1/secrets",
      headers: admin,
      payload: { name, value, injection: recipe, scope: "global", env: "dev" },
    });
    expect(response.statusCode).toBe(201);
    expect(response.json().env).toBe("dev");
    const list = await t.app.inject({ method: "GET", url: "/api/v1/secrets", headers: admin });
    expect(list.json().find((s: { name: string }) => s.name === name).oauthStatus.status).toBe(
      "unconfigured",
    );
    await t.prisma.appSecret.delete({ where: { id: response.json().id } });
    const denied = await t.app.inject({
      method: "POST",
      url: "/api/v1/secrets",
      headers: admin,
      payload: { name, value, injection: recipe, scope: "platform" },
    });
    expect(denied.statusCode).toBe(400);
  });
});
