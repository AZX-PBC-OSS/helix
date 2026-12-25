import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { deriveInternalKey } from "../internalJwt.js";
import { testAuthConfig, testEdgeConfig } from "../test/config.js";
import { FakeBlobReader, FakeOidcClient, FakeRegistry, FakeSessionStore } from "../test/fakes.js";
import { callBind } from "./consultCall.js";
import { HttpPortalProvider, type PortalProvider } from "./portalProvider.js";

describe("the internal consent call's response lifetime", () => {
  it("releases the response body when the portal answers non-200", async () => {
    const body = Readable.from([Buffer.from("portal failure")]);
    const portal: PortalProvider = {
      async proxy() {
        return { status: 500, headers: {}, body };
      },
      async close() {},
    };

    await expect(
      callBind(
        portal,
        deriveInternalKey(randomBytes(32)),
        {
          nonce: "0123456789abcdef",
          userOid: "oid-alice",
          bindingHash: "a".repeat(43),
        },
        "request-1",
        new AbortController().signal,
      ),
    ).rejects.toThrow("internal call did not answer 200");
    expect(body.destroyed).toBe(true);
  });

  it.each([
    { label: "a small body", body: JSON.stringify({ error: "unavailable" }) },
    { label: "an empty body", body: "" },
  ])(
    "discards a real 503 response with $label without an uncaught error and keeps serving",
    async ({ body }) => {
      let calls = 0;
      const server = createServer((_req, res) => {
        calls += 1;
        if (calls === 1) {
          res.writeHead(503, { "content-type": "application/json" });
          res.end(body);
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ outcome: "refused" }));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      let portal: HttpPortalProvider | null = null;
      let app: ReturnType<typeof buildApp> | null = null;
      const uncaught: unknown[] = [];
      const onUncaught = (err: unknown): void => {
        uncaught.push(err);
      };
      process.on("uncaughtException", onUncaught);
      try {
        const address = server.address();
        if (address === null || typeof address === "string") {
          throw new Error("loopback portal server never bound");
        }

        const internalSecret = randomBytes(32);
        const internalKey = deriveInternalKey(internalSecret);
        portal = new HttpPortalProvider(`http://127.0.0.1:${address.port}`);
        app = buildApp({
          config: testEdgeConfig({
            auth: testAuthConfig(),
            internalSecret,
          }),
          registry: new FakeRegistry([]),
          blob: new FakeBlobReader(),
          sessions: new FakeSessionStore(),
          oidc: new FakeOidcClient(),
          portal,
        });

        const request = {
          nonce: "0123456789abcdef",
          userOid: "oid-alice",
          bindingHash: "a".repeat(43),
        };
        await expect(
          callBind(portal, internalKey, request, "request-503", new AbortController().signal),
        ).rejects.toThrow("internal call did not answer 200");

        // undici defers the abort error emission on an unread destroyed body.
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setImmediate(resolve));

        expect(uncaught).toEqual([]);

        const next = await callBind(
          portal,
          internalKey,
          request,
          "request-200",
          new AbortController().signal,
        );
        expect(next).toEqual({ outcome: "refused" });

        const health = await app.inject({
          url: "/health",
          headers: { host: "localhost:8080" },
        });
        expect(health.statusCode).toBe(200);
      } finally {
        process.off("uncaughtException", onUncaught);
        try {
          await app?.close();
        } finally {
          try {
            await portal?.close();
          } finally {
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
          }
        }
      }
    },
  );
});
