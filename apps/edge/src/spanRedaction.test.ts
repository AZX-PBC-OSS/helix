import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { startRecordingTelemetry, type RecordingTelemetry } from "@azx-pbc/telemetry/testing";
import { DataCapabilitySchema, INTERNAL_AUTH_HEADER } from "@azx-pbc/shared";
import { hashDevToken } from "@azx-pbc/shared/devToken";
import { spanUrlAttributes } from "@azx-pbc/shared/logging";
import { ATTR_OUTCOME, FORBIDDEN_URL_ATTRS } from "@azx-pbc/shared/telemetry";
import {
  SPAN_AUTH_CALLBACK,
  SPAN_CONSENT_ENTRY,
  SPAN_CONSENT_STATUS_DEV,
  SPAN_CONSENT_STATUS_EDGE,
  SPAN_JOBS_CANCEL_EDGE,
  SPAN_JOBS_RESULT_EDGE,
  SPAN_JOBS_SNAPSHOT_EDGE,
  SPAN_JOBS_SUBMIT_DEV,
  SPAN_JOBS_SUBMIT_EDGE,
} from "@azx-pbc/shared/telemetry";
import { withRootSpan } from "./telemetry.js";
import { buildApp } from "./app.js";
import { buildDevGateway } from "./devGateway/app.js";
import type { DevTokenStore } from "./devGateway/devTokenStore.js";
import { SESSION_COOKIE, consentBindingCookieName, consentOidcCookieName } from "./auth/cookies.js";
import { hashSessionToken, newSessionToken } from "./auth/sessions.js";
import { testAuthConfig, testDevGatewayConfig, testEdgeConfig } from "./test/config.js";
import {
  FakeAppDataStore,
  FakeBlobReader,
  FakeOidcClient,
  FakePortalProvider,
  FakeRegistry,
  FakeSessionStore,
  FakeUsageStore,
  registryEntry,
} from "./test/fakes.js";
import {
  buildDevJobsEdge,
  buildJobsEdge,
  FakeJobsForwarder,
  JOBS_DEV_BEARER,
  JOBS_DEV_ORIGIN,
  JOBS_HOST,
  JOBS_ORIGIN,
  seedJobsSession,
} from "./test/jobsGateway.js";
import { assertConformance } from "./test/conformance.js";

afterEach(assertConformance);

/**
 * ADR-0037 decision 10's redaction case — the direct sibling of
 * `apps/edge/src/logging.test.ts`, and written the same way on purpose: it
 * scans **every attribute of every span** for the planted secret rather than
 * checking one field. A per-field assertion passes forever while a span added
 * later leaks; a global scan fails.
 *
 * Decision 6 is the rule this enforces, and the ADR's own consequences call it
 * "the most likely way the decision decays" — a rule someone must keep applying
 * at each new span. This is the part that does not depend on remembering.
 */

let recording: RecordingTelemetry;

beforeAll(() => {
  recording = startRecordingTelemetry();
});
afterEach(() => {
  recording.reset();
});
afterAll(async () => {
  await recording.restore();
});

/** Distinctive enough that a substring match cannot be a false negative. */
const HANDOFF_TOKEN = "eyJhbGciOiJIUzI1NiJ9.PLANTED-HANDOFF-TOKEN.signature";
const OIDC_CODE = "PLANTED-OIDC-AUTHORIZATION-CODE";
const CONSENT_ENTRY_NONCE = "PLANTED-CONSENT-ENTRY-NONCE";
const CONSENT_BINDING_PROOF = "PLANTED-BROWSER-BINDING-PROOF";
const UPSTREAM_KEY = "sk-PLANTED-UPSTREAM-API-KEY";
const SAS_SIG = "PLANTED-AZURE-SAS-SIGNATURE";

/** Every credential-bearing URL the platform actually produces. */
const CREDENTIAL_URLS = [
  `/_auth/complete?token=${HANDOFF_TOKEN}&rd=/`,
  `/connections/consent/start?nonce=${CONSENT_ENTRY_NONCE}`,
  `/callback?code=${OIDC_CODE}&state=abc`,
  `/callback?error=access_denied&error_description=${OIDC_CODE}`,
  `/_api/fetch/https://api.vendor.test/v1/users?api_key=${UPSTREAM_KEY}`,
  `/_api/fetch/https://acct.blob.core.windows.net/c/b.txt?sig=${SAS_SIG}&se=2026-01-01`,
  // Percent-encoded target: the whole thing hides in the path, where a
  // parameter scan never runs.
  `/_api/fetch/https%3A%2F%2Fapi.vendor.test%2Fv1%3Fapi_key%3D${UPSTREAM_KEY}`,
  // Userinfo in the target — `origin` strips it, but assert rather than assume.
  `/_api/fetch/https://user:${UPSTREAM_KEY}@api.vendor.test/v1`,
];

const SECRETS = [HANDOFF_TOKEN, OIDC_CODE, CONSENT_ENTRY_NONCE, UPSTREAM_KEY, SAS_SIG];

describe("span attributes never carry a credential", () => {
  it("leaks nothing from any credential-bearing URL, across every attribute", async () => {
    for (const url of CREDENTIAL_URLS) {
      await withRootSpan("test.route", spanUrlAttributes(url), async () => {});
    }

    // The global scan: serialize everything and look for the plants.
    const dump = JSON.stringify(recording.spans().map((s) => s.attributes));
    for (const secret of SECRETS) {
      expect(dump, `a span attribute leaked ${secret}`).not.toContain(secret);
    }
  });

  it("records no attribute key that carries a whole URL", async () => {
    for (const url of CREDENTIAL_URLS) {
      await withRootSpan("test.route", spanUrlAttributes(url), async () => {});
    }

    for (const span of recording.spans()) {
      for (const key of Object.keys(span.attributes)) {
        expect(FORBIDDEN_URL_ATTRS, `${key} is a whole-URL attribute`).not.toContain(key);
      }
    }
  });

  it("drops the query wholesale, not by parameter name", async () => {
    // Stronger than the log serializer, deliberately: a credential under a name
    // `SENSITIVE_PARAMS` has never heard of still cannot reach a span.
    const url = "/_auth/complete?unknown_param_name=PLANTED-UNLISTED-SECRET";
    await withRootSpan("test.route", spanUrlAttributes(url), async () => {});

    const dump = JSON.stringify(recording.spans().map((s) => s.attributes));
    expect(dump).not.toContain("PLANTED-UNLISTED-SECRET");
    expect(dump).not.toContain("?");
  });

  it("still records enough path to be worth having", async () => {
    // Redaction that deleted everything would pass every test above and be
    // useless. `url.path` must still say which route ran, and for the
    // fetch-proxy which upstream was called.
    await withRootSpan(
      "test.route",
      spanUrlAttributes(`/_api/fetch/https://api.vendor.test/v1/users?api_key=${UPSTREAM_KEY}`),
      async () => {},
    );

    const path = recording.spans()[0]?.attributes["url.path"];
    expect(path).toContain("api.vendor.test");
    expect(path).toContain("/v1/users");
    expect(path).not.toContain(UPSTREAM_KEY);
  });

  it("keeps the constant auth routes recognisable", async () => {
    await withRootSpan(
      "test.route",
      spanUrlAttributes(`/_auth/complete?token=${HANDOFF_TOKEN}`),
      async () => {},
    );
    expect(recording.spans()[0]?.attributes["url.path"]).toBe("/_auth/complete");
  });

  /**
   * ADR-0042 review finding 1's regression guard. The data routes are the
   * first parameterized routes `spanUrlAttributes` was ever pointed at, and
   * four of them carry an app-chosen KEY as the path's last segment — under
   * prefix grants those keys are unbounded and attacker-choosable, so an
   * `url.path` there is app data written into a retained backend (it fires even
   * on a 404, so an unauthenticated prober chooses the strings). The wrapper
   * (`withDataSpans`) therefore records no path at all — `http.route` plus
   * `helix.data.verb` identify the route. This drives the REAL handlers with a
   * planted key in the URL and scans every attribute of every span, so
   * re-adding a path attribute fails here rather than leaking quietly.
   */
  describe("the app-data gateway's parameterized routes (ADR-0042 finding 1)", () => {
    const APP_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const HOST = "notes.local.helix.azxlabs.io";
    // The edge's Origin check is exact same-origin, port included (as in
    // `data.test.ts` — the host header omits it, the Origin must carry it).
    const ORIGIN = `https://${HOST}:8080`;
    /** A key an app might plausibly derive from a person — the leak case. */
    const PLANTED_KEY = "PLANTED-PATIENT-ssn-123";

    function buildDataEdge() {
      const app = buildApp({
        config: testEdgeConfig({ auth: testAuthConfig(), allowUnauthenticated: false }),
        registry: new FakeRegistry([
          registryEntry({
            appId: APP_ID,
            slug: "notes",
            blobPrefix: "apps/c/1/",
            visibilityMode: "public",
            data: DataCapabilitySchema.parse({
              user: false,
              sharedReadPrefixes: ["record:"],
            }),
          }),
        ]),
        blob: new FakeBlobReader(),
        sessions: new FakeSessionStore(),
        oidc: new FakeOidcClient(),
        usage: new FakeUsageStore(),
        appData: new FakeAppDataStore(),
      });
      return app;
    }

    it("never puts the app-chosen key on a span — not even on a 404 probe", async () => {
      const app = buildDataEdge();
      const res = await app.inject({
        method: "GET",
        // 404 (nothing seeded): the span still fires — that is the point.
        url: `/_api/data/shared/record:${PLANTED_KEY}`,
        headers: { host: HOST },
      });
      expect(res.statusCode).toBe(404);
      await app.close();

      expect(recording.spans().length).toBeGreaterThan(0);
      const dump = JSON.stringify(recording.spans().map((s) => s.attributes));
      expect(dump, "an app-data span leaked the requested key").not.toContain(PLANTED_KEY);
      // And the route is identified without any path at all.
      for (const span of recording.spans()) {
        expect(span.attributes["url.path"]).toBeUndefined();
      }
    });

    it("never puts the key on a successful write's span either", async () => {
      // A user-scope PUT that SUCCEEDS (the authenticated happy path) — the
      // strongest case, because the key is real stored data, not a probe.
      const sessions = new FakeSessionStore();
      const token = newSessionToken();
      const id = randomUUID();
      await sessions.createPending({
        id,
        appId: APP_ID,
        user: {
          oid: "alice",
          displayName: "Alice",
          name: null,
          email: null,
          kind: "user",
          groups: [],
        },
        refreshDueAt: new Date(Date.now() + 60_000),
        expiresAt: new Date(Date.now() + 3_600_000),
      });
      await sessions.redeem(id, APP_ID, hashSessionToken(token));
      const app = buildApp({
        config: testEdgeConfig({ auth: testAuthConfig(), allowUnauthenticated: false }),
        registry: new FakeRegistry([
          registryEntry({
            appId: APP_ID,
            slug: "notes",
            blobPrefix: "apps/c/1/",
            visibilityMode: "internal",
            data: DataCapabilitySchema.parse({ user: true }),
          }),
        ]),
        blob: new FakeBlobReader(),
        sessions,
        oidc: new FakeOidcClient(),
        usage: new FakeUsageStore(),
        appData: new FakeAppDataStore(),
      });
      const put = await app.inject({
        method: "PUT",
        url: `/_api/data/user/draft:${PLANTED_KEY}`,
        headers: {
          host: HOST,
          origin: ORIGIN,
          "content-type": "application/json",
          cookie: `${SESSION_COOKIE}=${token}`,
        },
        payload: { note: "x" },
      });
      expect(put.statusCode).toBe(200);
      await app.close();

      const dump = JSON.stringify(recording.spans().map((s) => s.attributes));
      expect(dump, "an app-data span leaked the written key").not.toContain(PLANTED_KEY);
    });
  });

  /**
   * The auth host's `/connections/*` reverse proxy. The vendor's
   * redirect lands here with `code` and `state` in the URL (this route's
   * spans are fixed to `url.path` only),
   * and the request carries material an attacker can plant themselves — the
   * forged internal header the proxy must strip. Drives the REAL route
   * through `buildApp` with everything planted, then scans every attribute of
   * every span, so a later attribute addition fails here instead of leaking.
   */
  describe("the /connections/* proxy route", () => {
    const CONSENT_CODE = "PLANTED-CONSENT-CODE";
    const CONSENT_STATE = "PLANTED-CONSENT-STATE";
    const FORGED_INTERNAL = "PLANTED-FORGED-INTERNAL-TOKEN";
    const AUTH_HOST = { host: "auth.local.helix.azxlabs.io" };

    function buildProxyEdge() {
      return buildApp({
        config: testEdgeConfig({ auth: testAuthConfig(), internalSecret: Buffer.alloc(32, 7) }),
        registry: new FakeRegistry([
          registryEntry({
            appId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
            slug: "notes",
            blobPrefix: "apps/e/1/",
          }),
        ]),
        blob: new FakeBlobReader(),
        sessions: new FakeSessionStore(),
        oidc: new FakeOidcClient(),
        portal: new FakePortalProvider(),
      });
    }

    it("leaks no code, state, or internal-header value — across every attribute", async () => {
      const app = buildProxyEdge();
      const res = await app.inject({
        method: "GET",
        url: `/connections/callback?code=${CONSENT_CODE}&state=${CONSENT_STATE}`,
        headers: { ...AUTH_HOST, [INTERNAL_AUTH_HEADER]: FORGED_INTERNAL },
      });
      expect(res.statusCode).toBe(200);
      await app.close();

      expect(recording.spans().length).toBeGreaterThan(0);
      const dump = JSON.stringify(recording.spans().map((s) => s.attributes));
      for (const secret of [CONSENT_CODE, CONSENT_STATE, FORGED_INTERNAL]) {
        expect(dump, `a span attribute leaked ${secret}`).not.toContain(secret);
      }
      // The query is dropped wholesale — not even a `?` survives.
      expect(dump).not.toContain("?");
      for (const span of recording.spans()) {
        for (const key of Object.keys(span.attributes)) {
          expect(FORBIDDEN_URL_ATTRS, `${key} is a whole-URL attribute`).not.toContain(key);
        }
      }
      // And the route is still identifiable — `url.path` only, no query.
      const routeSpan = recording.spans().find((s) => s.name === "helix.auth.connections.proxy");
      expect(routeSpan?.attributes["url.path"]).toBe("/connections/callback");
    });

    it("leaks no browser binding proof from the callback hop", async () => {
      const app = buildProxyEdge();
      const state = "q".repeat(43);
      const cookieName = consentBindingCookieName(state);
      const res = await app.inject({
        method: "GET",
        url: `/connections/callback?code=${CONSENT_CODE}&state=${state}`,
        headers: {
          ...AUTH_HOST,
          cookie: `${cookieName}=${CONSENT_BINDING_PROOF}`,
        },
      });
      expect(res.statusCode).toBe(200);
      await app.close();

      const dump = JSON.stringify(recording.spans().map((s) => s.attributes));
      for (const secret of [CONSENT_CODE, state, CONSENT_BINDING_PROOF]) {
        expect(dump, `a span attribute leaked ${secret}`).not.toContain(secret);
      }
      expect(dump).not.toContain("?");
      for (const span of recording.spans()) {
        for (const key of Object.keys(span.attributes)) {
          expect(FORBIDDEN_URL_ATTRS).not.toContain(key);
        }
      }
    });
  });

  /**
   * The auth-host consent entry. Its URL carries the attempt nonce, and the
   * route sets a per-attempt consent flow cookie before redirecting to the
   * IdP: neither may reach a span.
   */
  describe("the consent entry route", () => {
    const AUTH_HOST = { host: "auth.local.helix.azxlabs.io" };

    it("leaks no nonce or consent flow token across every attribute", async () => {
      const app = buildApp({
        config: testEdgeConfig({
          auth: testAuthConfig(),
          internalSecret: Buffer.alloc(32, 7),
        }),
        registry: new FakeRegistry([
          registryEntry({
            appId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
            slug: "notes",
            blobPrefix: "apps/e/1/",
          }),
        ]),
        blob: new FakeBlobReader(),
        sessions: new FakeSessionStore(),
        oidc: new FakeOidcClient(),
        portal: new FakePortalProvider(),
      });
      const res = await app.inject({
        url: `/connections/consent/start?nonce=${CONSENT_ENTRY_NONCE}`,
        headers: AUTH_HOST,
      });
      expect(res.statusCode).toBe(302);
      const rawCookies = res.headers["set-cookie"];
      const cookieLines = Array.isArray(rawCookies) ? rawCookies : [String(rawCookies)];
      const flowSetLine = cookieLines.find((l) => l.startsWith("__Host-consent-oidc-")) as string;
      const flowToken = flowSetLine.slice(flowSetLine.indexOf("=") + 1, flowSetLine.indexOf(";"));
      await app.close();

      const dump = JSON.stringify(recording.spans().map((s) => s.attributes));
      expect(dump).not.toContain(CONSENT_ENTRY_NONCE);
      expect(dump).not.toContain(flowToken);
      expect(dump).not.toContain("?");
      for (const span of recording.spans()) {
        for (const key of Object.keys(span.attributes)) {
          expect(FORBIDDEN_URL_ATTRS).not.toContain(key);
        }
      }
      const routeSpan = recording.spans().find((s) => s.name === SPAN_CONSENT_ENTRY);
      expect(routeSpan?.attributes["url.path"]).toBe("/connections/consent/start");
      expect(routeSpan?.attributes["helix.outcome"]).toBe("redirected");
    });

    it("pins the invalid, unconfigured, and error entry outcomes", async () => {
      const registry = new FakeRegistry([
        registryEntry({
          appId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
          slug: "notes",
          blobPrefix: "apps/e/1/",
        }),
      ]);
      const baseConfig = testEdgeConfig({
        auth: testAuthConfig(),
        internalSecret: Buffer.alloc(32, 7),
      });

      const invalidApp = buildApp({
        config: baseConfig,
        registry,
        blob: new FakeBlobReader(),
        sessions: new FakeSessionStore(),
        oidc: new FakeOidcClient(),
        portal: new FakePortalProvider(),
      });
      const invalid = await invalidApp.inject({
        url: "/connections/consent/start?nonce=short",
        headers: AUTH_HOST,
      });
      expect(invalid.statusCode).toBe(400);
      await invalidApp.close();
      expect(
        recording.spans().find((s) => s.name === SPAN_CONSENT_ENTRY)?.attributes[ATTR_OUTCOME],
      ).toBe("invalid");
      recording.reset();

      const unconfiguredApp = buildApp({
        config: baseConfig,
        registry,
        blob: new FakeBlobReader(),
        sessions: new FakeSessionStore(),
        oidc: new FakeOidcClient(),
        portal: null,
      });
      const unconfigured = await unconfiguredApp.inject({
        url: `/connections/consent/start?nonce=${CONSENT_ENTRY_NONCE}`,
        headers: AUTH_HOST,
      });
      expect(unconfigured.statusCode).toBe(503);
      await unconfiguredApp.close();
      expect(
        recording.spans().find((s) => s.name === SPAN_CONSENT_ENTRY)?.attributes[ATTR_OUTCOME],
      ).toBe("unconfigured");
      recording.reset();

      const throwingOidc = new FakeOidcClient();
      throwingOidc.authorizationUrl = () => {
        throw new Error("idp unavailable");
      };
      const errorApp = buildApp({
        config: baseConfig,
        registry,
        blob: new FakeBlobReader(),
        sessions: new FakeSessionStore(),
        oidc: throwingOidc,
        portal: new FakePortalProvider(),
      });
      const errored = await errorApp.inject({
        url: `/connections/consent/start?nonce=${CONSENT_ENTRY_NONCE}`,
        headers: AUTH_HOST,
      });
      expect(errored.statusCode).toBe(503);
      await errorApp.close();
      expect(
        recording.spans().find((s) => s.name === SPAN_CONSENT_ENTRY)?.attributes[ATTR_OUTCOME],
      ).toBe("error");
    });
  });

  /**
   * The auth-host consent return branch of `/callback`. It carries the IdP
   * code and state in the URL, the consent OIDC flow cookie, and sets the
   * per-attempt binding secret cookie. None of them may reach a span
   * attribute, and a failed exchange must leave a bounded outcome and one
   * fixed warn event.
   */
  describe("the consent return route", () => {
    const AUTH_HOST = { host: "auth.local.helix.azxlabs.io" };
    const CONSENT_RETURN_NONCE = "PLANTED-CONSENT-RETURN-NONCE";
    const IDP_CODE = "PLANTED-IDP-AUTHORIZATION-CODE";
    const VENDOR_STATE = "v".repeat(43);
    const RETRY_APP_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

    function buildReturnEdge(
      portal: FakePortalProvider,
      oidc: FakeOidcClient = new FakeOidcClient(),
    ): FastifyInstance {
      return buildApp({
        config: testEdgeConfig({ auth: testAuthConfig(), internalSecret: Buffer.alloc(32, 7) }),
        registry: new FakeRegistry([
          registryEntry({ appId: RETRY_APP_ID, slug: "notes", blobPrefix: "apps/e/1/" }),
        ]),
        blob: new FakeBlobReader(),
        sessions: new FakeSessionStore(),
        oidc,
        portal,
      });
    }

    async function startEntry(app: FastifyInstance) {
      const entry = await app.inject({
        url: `/connections/consent/start?nonce=${CONSENT_RETURN_NONCE}`,
        headers: AUTH_HOST,
      });
      expect(entry.statusCode).toBe(302);
      const state = new URL(entry.headers.location as string).searchParams.get("state") as string;
      const cookieName = consentOidcCookieName(state);
      const raw = entry.headers["set-cookie"];
      const lines = Array.isArray(raw) ? raw : [String(raw)];
      const line = lines.find((l) => l.startsWith(`${cookieName}=`)) as string;
      const token = line.slice(line.indexOf("=") + 1, line.indexOf(";"));
      return { state, cookieName, token, cookie: `${cookieName}=${token}` };
    }

    it("leaks no IdP code, state, nonce, flow token, vendor state, or binding secret", async () => {
      const portal = new FakePortalProvider();
      portal.headers = { "content-type": "application/json" };
      portal.body = JSON.stringify({
        outcome: "bound",
        authorizeUrl: `https://vendor.example/authorize?state=${VENDOR_STATE}&code_challenge=${"X".repeat(43)}&code_challenge_method=S256`,
      });
      const app = buildReturnEdge(portal);
      const flow = await startEntry(app);
      const res = await app.inject({
        url: `/callback?code=${IDP_CODE}&state=${flow.state}`,
        headers: { ...AUTH_HOST, cookie: flow.cookie },
      });
      expect(res.statusCode).toBe(303);
      const raw = res.headers["set-cookie"];
      const lines = Array.isArray(raw) ? raw : [String(raw)];
      const bindingLine = lines.find((l) =>
        l.startsWith(`${consentBindingCookieName(VENDOR_STATE)}=`),
      ) as string;
      const bindingSecret = bindingLine.slice(
        bindingLine.indexOf("=") + 1,
        bindingLine.indexOf(";"),
      );
      await app.close();

      const dump = JSON.stringify(recording.spans().map((s) => s.attributes));
      for (const secret of [
        IDP_CODE,
        flow.state,
        CONSENT_RETURN_NONCE,
        flow.token,
        VENDOR_STATE,
        bindingSecret,
      ]) {
        expect(dump, `a span attribute leaked ${secret}`).not.toContain(secret);
      }
      expect(dump).not.toContain("?");
      for (const span of recording.spans()) {
        for (const key of Object.keys(span.attributes)) {
          expect(FORBIDDEN_URL_ATTRS, `${key} is a whole-URL attribute`).not.toContain(key);
        }
      }
      const callbackSpan = recording.spans().find((s) => s.name === SPAN_AUTH_CALLBACK);
      expect(callbackSpan?.attributes[ATTR_OUTCOME]).toBe("redirected");
    });

    it("records exchange_failed and logs one fixed warn event with no secret or identity fields", async () => {
      const portal = new FakePortalProvider();
      portal.headers = { "content-type": "application/json" };
      portal.body = JSON.stringify({ outcome: "refused" });
      const oidc = new FakeOidcClient();
      oidc.forcedOutcome = { kind: "invalid" };
      const app = buildReturnEdge(portal, oidc);
      const warnings: Array<{ obj: Record<string, unknown>; msg: string }> = [];
      let wrapped = false;
      app.addHook("onRequest", async (req) => {
        // Under buildApp's test logger every request shares one logger object;
        // wrap its warn once so the callback's event is recorded exactly once.
        if (wrapped) return;
        wrapped = true;
        const original = req.log.warn;
        req.log.warn = ((obj: Record<string, unknown>, msg?: string) => {
          warnings.push({ obj, msg: String(msg ?? "") });
          original.call(req.log, obj, msg);
        }) as typeof req.log.warn;
      });
      const flow = await startEntry(app);
      const res = await app.inject({
        url: `/callback?code=${IDP_CODE}&state=${flow.state}`,
        headers: { ...AUTH_HOST, cookie: flow.cookie },
      });
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain("isn&#39;t valid anymore");
      await app.close();

      const exchangeWarnings = warnings.filter(
        (w) => w.obj.event === "consent.oidc_exchange_failed",
      );
      expect(exchangeWarnings).toHaveLength(1);
      expect(exchangeWarnings[0]!.obj).toEqual({ event: "consent.oidc_exchange_failed" });
      expect(exchangeWarnings[0]!.msg).toBe("consent OIDC code exchange failed");
      const warningDump = JSON.stringify(warnings);
      for (const secret of [IDP_CODE, flow.state, flow.token, CONSENT_RETURN_NONCE, "oid-alice"]) {
        expect(warningDump).not.toContain(secret);
      }
      const spanDump = JSON.stringify(recording.spans().map((s) => s.attributes));
      for (const secret of [IDP_CODE, flow.state, flow.token, CONSENT_RETURN_NONCE]) {
        expect(spanDump).not.toContain(secret);
      }
      const callbackSpan = recording.spans().find((s) => s.name === SPAN_AUTH_CALLBACK);
      expect(callbackSpan?.attributes[ATTR_OUTCOME]).toBe("exchange_failed");
    });
  });

  /**
   * The consent start route. The URL carries an app-chosen `attempt`
   * correlation tag (unbounded, attacker-choosable on a public-URL route — the
   * ADR-0042 finding-1 class of value), and the consult's answer is a vendor
   * authorize URL carrying `state` + the PKCE challenge. The route keeps that
   * URL internal and redirects to the auth-host entry. Neither the query nor
   * either redirect target may reach a span. Drives the REAL route on both the
   * guarded-refusal and the started paths, then scans every attribute of
   * every span.
   */
  describe("the consent start route", () => {
    const APP_ID = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    const HOST = { host: "notes.local.helix.azxlabs.io" };
    const ORIGIN = `https://notes.local.helix.azxlabs.io:8080`;
    const POPUP_HEADERS = {
      "sec-fetch-site": "same-origin",
      referer: `${ORIGIN}/page`,
    };
    const ATTEMPT_TAG = "PLANTED-ATTEMPT-CORRELATION-TAG";
    const VENDOR_STATE = "PLANTED-VENDOR-OAUTH-STATE";
    const VENDOR_CHALLENGE = "PLANTED-PKCE-CHALLENGE";
    const START = `/_api/connections/asana/start?attempt=${ATTEMPT_TAG}`;

    it("leaks no attempt tag or vendor protocol value — on the refusal path", async () => {
      // A cross-site navigation (every hostile header combination refuses) —
      // the cheapest route to the span, and the one a prober drives.
      const app = buildApp({
        config: testEdgeConfig({ auth: testAuthConfig(), internalSecret: Buffer.alloc(32, 7) }),
        registry: new FakeRegistry([
          registryEntry({ appId: APP_ID, slug: "notes", blobPrefix: "apps/f/1/" }),
        ]),
        blob: new FakeBlobReader(),
        sessions: new FakeSessionStore(),
        oidc: new FakeOidcClient(),
        portal: new FakePortalProvider(),
      });
      const res = await app.inject({ method: "GET", url: START, headers: HOST });
      expect(res.statusCode).toBe(403);
      await app.close();

      expect(recording.spans().length).toBeGreaterThan(0);
      const dump = JSON.stringify(recording.spans().map((s) => s.attributes));
      expect(dump, "a span attribute leaked the attempt tag").not.toContain(ATTEMPT_TAG);
      expect(dump).not.toContain("?");
      for (const span of recording.spans()) {
        for (const key of Object.keys(span.attributes)) {
          expect(FORBIDDEN_URL_ATTRS, `${key} is a whole-URL attribute`).not.toContain(key);
        }
      }
    });

    it("leaks nothing from the started path — the authorize URL never touches a span", async () => {
      const sessions = new FakeSessionStore();
      // The consult answers `started` with a vendor authorize URL carrying the
      // state + PKCE challenge; the route keeps both values internal. Neither
      // may reach a span attribute.
      const portal = new FakePortalProvider();
      portal.status = 200;
      portal.headers = { "content-type": "application/json" };
      portal.body = JSON.stringify({
        outcome: "started",
        authorizeUrl: `https://vendor.example/oauth/authorize?state=${VENDOR_STATE}&code_challenge=${VENDOR_CHALLENGE}&code_challenge_method=S256`,
      });

      const token = newSessionToken();
      const id = randomUUID();
      await sessions.createPending({
        id,
        appId: APP_ID,
        user: {
          oid: "alice",
          displayName: "Alice",
          name: null,
          email: null,
          kind: "user",
          groups: [],
        },
        refreshDueAt: new Date(Date.now() + 60_000),
        expiresAt: new Date(Date.now() + 3_600_000),
      });
      await sessions.redeem(id, APP_ID, hashSessionToken(token));
      const app = buildApp({
        config: testEdgeConfig({ auth: testAuthConfig(), internalSecret: Buffer.alloc(32, 7) }),
        registry: new FakeRegistry([
          registryEntry({ appId: APP_ID, slug: "notes", blobPrefix: "apps/f/1/" }),
        ]),
        blob: new FakeBlobReader(),
        sessions,
        oidc: new FakeOidcClient(),
        portal,
      });
      const res = await app.inject({
        method: "GET",
        url: START,
        headers: { ...HOST, cookie: `${SESSION_COOKIE}=${token}`, ...POPUP_HEADERS },
      });
      expect(res.statusCode).toBe(302);
      await app.close();

      const dump = JSON.stringify(recording.spans().map((s) => s.attributes));
      for (const secret of [ATTEMPT_TAG, VENDOR_STATE, VENDOR_CHALLENGE]) {
        expect(dump, `a span attribute leaked ${secret}`).not.toContain(secret);
      }
      expect(dump).not.toContain("?");
      expect(dump).not.toContain("vendor.example");
      const routeSpan = recording.spans().find((s) => s.name === "helix.consent.start");
      expect(routeSpan?.attributes["url.path"]).toBe("/_api/connections/asana/start");
    });
  });

  /**
   * The dev-gateway's consent start route. The whole point of the
   * journey is that the dev bearer token never leaves the authenticated POST —
   * and the popup URL the route returns carries only
   * the single-use nonce, while the consult's vendor state + PKCE challenge
   * stay protocol-internal. Drives the REAL dev-gateway route on the started
   * path with everything planted, then scans every attribute of every span.
   */
  describe("the dev-gateway consent start route", () => {
    const DEV_BEARER = "PLANTED-DEV-BEARER-TOKEN-VALUE";
    const VENDOR_STATE = "PLANTED-VENDOR-OAUTH-STATE";
    const VENDOR_CHALLENGE = "PLANTED-PKCE-CHALLENGE";
    const DEV_APP_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

    function buildDevConsentGateway(portal: FakePortalProvider): FastifyInstance {
      const tokens: DevTokenStore = {
        async resolve(tokenHash) {
          return tokenHash === hashDevToken(DEV_BEARER)
            ? {
                appId: DEV_APP_ID,
                developerOid: "oid-developer",
                origins: ["https://myapp.lovable.app"],
                expiresAt: new Date(Date.now() + 60_000),
                revokedAt: null,
              }
            : null;
        },
        async originAllowed() {
          return false;
        },
        async close() {},
      };
      return buildDevGateway({
        config: testDevGatewayConfig({ internalSecret: Buffer.alloc(32, 7) }),
        registry: new FakeRegistry([
          registryEntry({ appId: DEV_APP_ID, slug: "myapp", blobPrefix: "apps/d/1/" }),
        ]),
        devTokens: tokens,
        appData: null,
        usage: null,
        llmProvider: null,
        egress: null,
        instructionKey: null,
        jobsForwarder: null,
        jobsCallbackBurns: null,
        portal,
      });
    }

    it("leaks no dev bearer token or vendor protocol value — across every attribute", async () => {
      const portal = new FakePortalProvider();
      portal.status = 200;
      portal.headers = { "content-type": "application/json" };
      portal.body = JSON.stringify({
        outcome: "started",
        authorizeUrl: `https://vendor.example/oauth/authorize?state=${VENDOR_STATE}&code_challenge=${VENDOR_CHALLENGE}&code_challenge_method=S256`,
      });
      const app = buildDevConsentGateway(portal);

      const res = await app.inject({
        method: "POST",
        url: "/myapp/_api/connections/asana/start",
        headers: {
          host: "dev-api.local.helix.azxlabs.io",
          authorization: `Bearer ${DEV_BEARER}`,
          origin: "https://myapp.lovable.app",
        },
      });
      expect(res.statusCode).toBe(200);
      const popupUrl = res.json<{ popupUrl: string }>().popupUrl;
      // The response's URL itself is the first scan surface: the bearer token
      // must never leave the authenticated POST.
      expect(popupUrl).not.toContain(DEV_BEARER);
      expect(popupUrl).not.toContain(VENDOR_STATE);
      expect(popupUrl).not.toContain(VENDOR_CHALLENGE);
      await app.close();

      // Then every span on the path — the route span and any it carries.
      const nonce = new URL(popupUrl).searchParams.get("nonce") ?? "absent";
      const dump = JSON.stringify(recording.spans().map((s) => s.attributes));
      for (const secret of [DEV_BEARER, VENDOR_STATE, VENDOR_CHALLENGE, nonce]) {
        expect(dump, `a span attribute leaked ${secret}`).not.toContain(secret);
      }
      expect(dump).not.toContain("?");
      expect(dump).not.toContain("vendor.example");
      for (const span of recording.spans()) {
        for (const key of Object.keys(span.attributes)) {
          expect(FORBIDDEN_URL_ATTRS, `${key} is a whole-URL attribute`).not.toContain(key);
        }
      }
    });
  });

  /**
   * ADR-0031 as amended: the app-facing connection-status read. The route's
   * own response is the status word only, and the internal read carries the
   * session's verified identity — none of which may reach a span attribute.
   */
  describe("the connection-status route (prod + dev)", () => {
    const APP_ID = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    const HOST = { host: "notes.local.helix.azxlabs.io" };

    it("the prod read leaks no identity across every attribute", async () => {
      const sessions = new FakeSessionStore();
      const portal = new FakePortalProvider();
      portal.status = 200;
      portal.headers = { "content-type": "application/json" };
      portal.body = JSON.stringify({ status: "connected" });

      const token = newSessionToken();
      const id = randomUUID();
      await sessions.createPending({
        id,
        appId: APP_ID,
        user: {
          oid: "PLANTED-USER-OID",
          displayName: "Alice",
          name: null,
          email: null,
          kind: "user",
          groups: [],
        },
        refreshDueAt: new Date(Date.now() + 60_000),
        expiresAt: new Date(Date.now() + 3_600_000),
      });
      await sessions.redeem(id, APP_ID, hashSessionToken(token));
      const app = buildApp({
        config: testEdgeConfig({ auth: testAuthConfig(), internalSecret: Buffer.alloc(32, 7) }),
        registry: new FakeRegistry([
          registryEntry({ appId: APP_ID, slug: "notes", blobPrefix: "apps/f/1/" }),
        ]),
        blob: new FakeBlobReader(),
        sessions,
        oidc: new FakeOidcClient(),
        portal,
      });
      const res = await app.inject({
        method: "GET",
        url: "/_api/connections/asana/status",
        headers: { ...HOST, cookie: `${SESSION_COOKIE}=${token}` },
      });
      expect(res.statusCode).toBe(200);
      await app.close();

      const dump = JSON.stringify(recording.spans().map((s) => s.attributes));
      expect(dump, "a span attribute leaked the caller's identity").not.toContain(
        "PLANTED-USER-OID",
      );
      expect(dump).not.toContain("?");
      const routeSpan = recording.spans().find((s) => s.name === SPAN_CONSENT_STATUS_EDGE);
      expect(routeSpan?.attributes["url.path"]).toBe("/_api/connections/asana/status");
      for (const span of recording.spans()) {
        for (const key of Object.keys(span.attributes)) {
          expect(FORBIDDEN_URL_ATTRS, `${key} is a whole-URL attribute`).not.toContain(key);
        }
      }
    });

    it("the dev read leaks no dev bearer token across every attribute", async () => {
      const DEV_BEARER = "PLANTED-DEV-BEARER-TOKEN-VALUE";
      const DEV_APP_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
      const tokens: DevTokenStore = {
        async resolve(tokenHash) {
          return tokenHash === hashDevToken(DEV_BEARER)
            ? {
                appId: DEV_APP_ID,
                developerOid: "oid-developer",
                origins: ["https://myapp.lovable.app"],
                expiresAt: new Date(Date.now() + 60_000),
                revokedAt: null,
              }
            : null;
        },
        async originAllowed() {
          return false;
        },
        async close() {},
      };
      const portal = new FakePortalProvider();
      portal.status = 200;
      portal.headers = { "content-type": "application/json" };
      portal.body = JSON.stringify({ status: "connected" });
      const app = buildDevGateway({
        config: testDevGatewayConfig({ internalSecret: Buffer.alloc(32, 7) }),
        registry: new FakeRegistry([
          registryEntry({ appId: DEV_APP_ID, slug: "myapp", blobPrefix: "apps/d/1/" }),
        ]),
        devTokens: tokens,
        appData: null,
        usage: null,
        llmProvider: null,
        egress: null,
        instructionKey: null,
        jobsForwarder: null,
        jobsCallbackBurns: null,
        portal,
      });

      const res = await app.inject({
        method: "GET",
        url: "/myapp/_api/connections/asana/status",
        headers: {
          host: "dev-api.local.helix.azxlabs.io",
          authorization: `Bearer ${DEV_BEARER}`,
          origin: "https://myapp.lovable.app",
        },
      });
      expect(res.statusCode).toBe(200);
      await app.close();

      const dump = JSON.stringify(recording.spans().map((s) => s.attributes));
      expect(dump, "a span attribute leaked the dev bearer token").not.toContain(DEV_BEARER);
      expect(dump).not.toContain("?");
      const routeSpan = recording.spans().find((s) => s.name === SPAN_CONSENT_STATUS_DEV);
      expect(routeSpan?.attributes["url.path"]).toBe("/myapp/_api/connections/asana/status");
      for (const span of recording.spans()) {
        for (const key of Object.keys(span.attributes)) {
          expect(FORBIDDEN_URL_ATTRS, `${key} is a whole-URL attribute`).not.toContain(key);
        }
      }
    });
  });

  /**
   * The app-facing jobs routes. The caller plants everything here — its
   * session cookie, the submission's retry key, an input body whose URL
   * carries a keyed vendor credential — and the dev tier's POST carries its
   * bearer token. The journey crosses five route spans (submit, snapshot,
   * result and cancel on the edge, submit on the dev gateway); none of the
   * plants may appear on any of their attributes.
   */
  describe("the app-facing jobs routes", () => {
    const PLANTED_RETRY_KEY = "PLANTED-JOBS-RETRY-KEY";
    const PLANTED_INPUT_SECRET = "PLANTED-JOBS-INPUT-SECRET";
    const PLANTED_BODY_URL = `https://api.vendor.test/v1?api_key=${PLANTED_INPUT_SECRET}`;

    it("leaks no session token, retry key, input body or dev bearer — across every attribute", async () => {
      const harness = buildJobsEdge();
      const token = await seedJobsSession(harness.sessions, "alice");

      const submitted = await harness.app.inject({
        method: "POST",
        url: "/_api/jobs/jobs/types/fetch",
        headers: {
          host: JOBS_HOST.host,
          "sec-fetch-mode": "cors",
          "content-type": "application/json",
          origin: JOBS_ORIGIN,
          cookie: `${SESSION_COOKIE}=${token}`,
          "idempotency-key": PLANTED_RETRY_KEY,
        },
        payload: JSON.stringify({ url: PLANTED_BODY_URL }),
      });
      expect(submitted.statusCode).toBe(202);

      const polled = await harness.app.inject({
        method: "GET",
        url: "/_api/jobs/jobs/job-123",
        headers: { host: JOBS_HOST.host, cookie: `${SESSION_COOKIE}=${token}` },
      });
      expect(polled.statusCode).toBe(200);

      const result = await harness.app.inject({
        method: "GET",
        url: "/_api/jobs/jobs/job-123/result",
        headers: { host: JOBS_HOST.host, cookie: `${SESSION_COOKIE}=${token}` },
      });
      expect(result.statusCode).toBe(200);

      const cancelled = await harness.app.inject({
        method: "DELETE",
        url: "/_api/jobs/jobs/job-123",
        headers: {
          host: JOBS_HOST.host,
          origin: JOBS_ORIGIN,
          cookie: `${SESSION_COOKIE}=${token}`,
        },
      });
      expect(cancelled.statusCode).toBe(202);
      await harness.app.close();

      const devApp = await buildDevJobsEdge(new FakeJobsForwarder("jobs"));
      const devSubmitted = await devApp.inject({
        method: "POST",
        url: "/myapp/_api/jobs/jobs/types/fetch",
        headers: {
          host: "dev-api.local.helix.azxlabs.io",
          "content-type": "application/json",
          origin: JOBS_DEV_ORIGIN,
          authorization: `Bearer ${JOBS_DEV_BEARER}`,
        },
        payload: JSON.stringify({ url: PLANTED_BODY_URL }),
      });
      expect(devSubmitted.statusCode).toBe(202);
      await devApp.close();

      // At least one span per operation ran, so the scan below is never
      // vacuous.
      for (const name of [
        SPAN_JOBS_SUBMIT_EDGE,
        SPAN_JOBS_SNAPSHOT_EDGE,
        SPAN_JOBS_RESULT_EDGE,
        SPAN_JOBS_CANCEL_EDGE,
        SPAN_JOBS_SUBMIT_DEV,
      ]) {
        expect(
          recording.spans().some((sp) => sp.name === name),
          name,
        ).toBe(true);
      }

      const dump = JSON.stringify(recording.spans().map((s) => s.attributes));
      for (const secret of [
        token,
        PLANTED_RETRY_KEY,
        PLANTED_BODY_URL,
        PLANTED_INPUT_SECRET,
        JOBS_DEV_BEARER,
      ]) {
        expect(dump, `a span attribute leaked ${secret}`).not.toContain(secret);
      }
      for (const span of recording.spans()) {
        for (const key of Object.keys(span.attributes)) {
          expect(FORBIDDEN_URL_ATTRS, `${key} is a whole-URL attribute`).not.toContain(key);
        }
      }
    });
  });
});
