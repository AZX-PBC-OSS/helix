import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { Pool } from "pg";
import { startDevOAuthVendor } from "@azx-pbc/dev-oauth-vendor";
import { LiveProviders } from "@azx-pbc/egress/providerListener";
import { test, expect, openAppAndConnect, resultOf, signInAtIdp, waitForResult } from "./lane.js";
import { PopupGate } from "./popupGate.js";
import { LaneWorld } from "./world.js";

/**
 * The failure-signaling journeys, browser-proven: timeout on an
 * already-expired attempt (arranged through the DB row
 * — the arrange surface — never by waiting wall-clock), the lost completion
 * signaling with the saved connection still usable, and forged success
 * notifications rejected by the helper's receiver rules.
 *
 * The deterministic freeze point is the fixture's VendorFront (the lane-owned
 * TLS terminator the popup's authorize hop rides): holding there freezes the
 * popup AFTER the consult has committed and BEFORE the vendor is asked — which
 * is also the window the popup-gate (CDP Fetch, for the callback hops whose
 * requests are redirect continuations Playwright's route layer never sees)
 * uses to arm itself.
 */

test("timeout — completion at/after expiry cannot establish a connection, and the app's wait ends legibly", async ({
  page,
  fx,
  world,
  net,
}) => {
  // Freeze the popup at the vendor front: the consult has committed its
  // attempt row, and the browser's authorize navigation is held there — the
  // vendor answered, but the popup cannot move on.
  fx.front.armHold();
  const popup = await openAppAndConnect(page, fx);
  await signInAtIdp(popup);
  await fx.front.heldRequest();

  // Backdate the attempt's expiry THROUGH THE ARRANGE SURFACE (the row is
  // arrange state; the five-minute prod TTL value is asserted at
  // packages/shared/src/consent.test.ts, in the shared contract's own suite —
  // the lane does not wait wall-clock 5 minutes).
  const attempt = await world.pollUntil(async () => {
    const found =
      (await world.prisma?.connectionConsentAttempt.findFirst({
        where: { providerId: fx.providerId },
      })) ?? null;
    return found;
  }, "the pending consent attempt row");
  await world.prisma!.connectionConsentAttempt.update({
    where: { id: attempt?.id },
    data: { expiresAt: new Date(Date.now() - 1_000) },
  });

  // Release: the vendor approves, the callback arrives AT/AFTER expiry, the
  // claim refuses, and the Expired completion page posts the helper's
  // `timeout` outcome — the app's wait ends with no fabricated success.
  fx.front.releaseHold();
  const line = await waitForResult(page, "RESULT:");
  expect(resultOf(line)).toMatchObject({ outcome: "timeout", provider: fx.ref });
  // The popup landed on the Expired completion page — it stays open (only the
  // connected page auto-closes), showing the reason.
  await expect(popup.getByRole("heading", { name: "Expired" })).toBeVisible();

  expect(await world.prisma!.userConnection.count({ where: { providerId: fx.providerId } })).toBe(
    0,
  );
  expect(net.requested("/_api/fetch/")).toHaveLength(0);
});

test("lost completion signaling: the completion response lost in flight, server-verified connected recovery, and the saved connection serves the next call", async ({
  page,
  fx,
  world,
  net,
}) => {
  // Freeze the popup at the vendor, and arm the popup gate on the callback's
  // RESPONSE stage while the popup cannot move: the freeze is the window that
  // makes the gate's attach deterministic.
  fx.front.armHold();
  const gate = await PopupGate.over(page.context(), "*connections/callback*", "Response");
  const popup = await openAppAndConnect(page, fx);
  await signInAtIdp(popup);
  await fx.front.heldRequest();
  await gate.attached(2);
  fx.front.releaseHold();

  // Hold the callback's RESPONSE: the real callback ran (the exchange, the
  // CAS save — all committed), but the completion page never reaches the
  // popup. The signaling is lost in flight; the popup never posts.
  const completion = await gate.next();
  expect(completion.url).toContain("/connections/callback");

  // The save is real (the request was processed server-side before its
  // response could be delivered).
  const row = await world.pollUntil(async () => {
    const found = await world.prisma?.userConnection.findFirst({
      where: { userOid: world.userOid, providerId: fx.providerId, env: "prod" },
    });
    return found ?? null;
  }, "the connection row saved before the signaling was lost");
  expect(row?.status).toBe("live");

  // Deliver the completion page WITHOUT its script: the popup renders the
  // success — and the app hears nothing.
  const html = await completion.responseBody();
  await completion.respondModified(
    200,
    "text/html; charset=utf-8",
    html.replace(/<script>[\s\S]*?<\/script>/g, ""),
  );
  await expect(popup.getByRole("heading", { name: "Connected" })).toBeVisible();
  expect(await page.getByTestId("results").textContent()).not.toContain("RESULT:");

  // The user closes the un-closing popup: the helper sees the closure without
  // a completion message, checks the session-gated status route, and recovers
  // to `connected` from the server's saved live row, never a fabricated success.
  await popup.close();
  const line = await waitForResult(page, "RESULT:");
  const result = resultOf(line);
  expect(result).toMatchObject({ outcome: "connected", provider: fx.ref });
  expect(result.attempt).toMatch(/^[0-9a-f]{32}$/);
  expect(net.requested("/_api/connections/").some((r) => r.includes(`/${fx.ref}/status`))).toBe(
    true,
  );

  // And the saved connection WORKS: the next explicit call rides it.
  await page.getByTestId("call").click();
  const call = await waitForResult(page, "CALL:");
  expect(call.startsWith("CALL:200:")).toBe(true);
  expect(net.requested("/_api/fetch/")).toHaveLength(1);
  await gate.close();
});

test("forged success from the app's own window is rejected — never reads as successful consent", async ({
  page,
  fx,
  world,
}) => {
  // Freeze the popup at the vendor while a connect is in flight.
  fx.front.armHold();
  const popup = await openAppAndConnect(page, fx);
  await signInAtIdp(popup);
  await fx.front.heldRequest();

  // The app posts a PERFECT success message — right source, version, provider,
  // outcome — from the app's own window (what a sibling window or the app
  // itself can produce). The receiver rules discard it: the sender is not the
  // popup this call opened.
  await page.getByTestId("forge").click();
  await expect(page.getByTestId("results")).toHaveText(/FORGED/);
  await expect
    .poll(async () => (await page.getByTestId("results").textContent())?.includes("RESULT:"), {
      timeout: 1_500,
      message: "the forged message must never resolve the helper's promise",
    })
    .toBe(false);

  // The real journey still completes: exactly one outcome, the real one.
  fx.front.releaseHold();
  const line = await waitForResult(page, "RESULT:");
  expect(resultOf(line)).toMatchObject({ outcome: "connected", provider: fx.ref });
  const lines = (await page.getByTestId("results").textContent()) ?? "";
  expect(lines.split("\n").filter((l) => l.startsWith("RESULT:"))).toHaveLength(1);
  await expect.poll(async () => popup.isClosed()).toBe(true);
  expect(await world.prisma!.userConnection.count({ where: { providerId: fx.providerId } })).toBe(
    1,
  );
});

test("forged success from the vendor's page is rejected by the origin rule", async ({
  page,
  fx,
  world,
}) => {
  // The front answers the popup's authorize navigation ITSELF — a page AT THE
  // VENDOR ORIGIN that posts a perfect success message to the opener, then
  // hands the user a Continue link back to the real (pumped) authorize flow.
  const forged = JSON.stringify({
    source: "helix-connect",
    version: 1,
    provider: fx.ref,
    outcome: "connected",
    reason: null,
  });
  const answered = fx.front.respondNextAuthorize(
    (target) => `<!doctype html><html><body><h1>the vendor's page</h1>
<script>window.opener.postMessage(${forged}, "*");</script>
<a id="go" href="${target}">Continue</a></body></html>`,
  );

  const popup = await openAppAndConnect(page, fx);
  await signInAtIdp(popup);
  await answered;
  // The forged message was posted — and did not resolve the helper.
  await expect
    .poll(async () => (await page.getByTestId("results").textContent())?.includes("RESULT:"), {
      timeout: 1_500,
      message: "the vendor's forged message must never read as consent",
    })
    .toBe(false);

  // Resume the real flow: the real completion is the only outcome.
  await popup.click("#go");
  const line = await waitForResult(page, "RESULT:");
  expect(resultOf(line)).toMatchObject({ outcome: "connected", provider: fx.ref });
  expect(await world.prisma!.userConnection.count({ where: { providerId: fx.providerId } })).toBe(
    1,
  );
});

test("a vendor front reaches its vendor when another listener owns the same IPv4 port", async ({
  page,
  world,
}) => {
  const ipv4 = createHttpServer((_req, res) => {
    res.writeHead(403, { "content-type": "application/json" });
    res.end('{"error":"wrong listener"}');
  });
  ipv4.listen(0, "127.0.0.1");
  await once(ipv4, "listening");
  const port = (ipv4.address() as { port: number }).port;
  let vendor: Awaited<ReturnType<typeof startDevOAuthVendor>> | undefined;
  try {
    // IPv6 and IPv4 can hold the same port on every runner. The front must
    // still select the fixture, never the IPv4 listener.
    vendor = await startDevOAuthVendor({ port, host: "::1" });
    const front = await world.frontVendorWithTls(vendor);
    const res = await page.goto(`${front.origin}/authorize?client_id=nope`);
    expect(res?.status()).toBe(400);
    expect(await res?.json()).toMatchObject({ error: "invalid_client" });
  } finally {
    await vendor?.close();
    await new Promise<void>((resolve) => ipv4.close(() => resolve()));
  }
});

test("a startup failure after IdP discovery releases the world's listeners", async () => {
  const world = new LaneWorld();
  const envBefore = { ...process.env };
  const startProviders = LiveProviders.prototype.start;
  LiveProviders.prototype.start = async () => {
    throw new Error("provider cache unavailable");
  };
  let cleaned = false;
  try {
    await expect(world.start()).rejects.toThrow("lane world startup failed");
    await expect(
      fetch(`${world.idpIssuer}/.well-known/openid-configuration`, {
        signal: AbortSignal.timeout(1_000),
      }),
    ).rejects.toThrow();
    cleaned = true;
  } finally {
    LiveProviders.prototype.start = startProviders;
    try {
      if (!cleaned) await world.stop();
    } finally {
      for (const key of Object.keys(process.env)) {
        if (!(key in envBefore)) delete process.env[key];
      }
      Object.assign(process.env, envBefore);
    }
  }
});

test("stopping before the TLS listener starts does not wait for it", async () => {
  const world = new LaneWorld();
  const envBefore = { ...process.env };
  try {
    await world.stop();
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in envBefore)) delete process.env[key];
    }
    Object.assign(process.env, envBefore);
  }
});

test("cleanup continues after a close failure and reports it", async () => {
  const world = new LaneWorld();
  const envBefore = { ...process.env };
  const startProviders = LiveProviders.prototype.start;
  const endPool = Pool.prototype.end;
  LiveProviders.prototype.start = async () => {
    Pool.prototype.end = async () => {
      throw new Error("pool close failed");
    };
    throw new Error("provider cache unavailable");
  };
  let cleaned = false;
  try {
    const failure = await world.start().catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe("lane world startup and cleanup failed");
    expect((failure as { cleanupError?: Error }).cleanupError?.message).toBe("pool close failed");
    await expect(
      fetch(`${world.idpIssuer}/.well-known/openid-configuration`, {
        signal: AbortSignal.timeout(1_000),
      }),
    ).rejects.toThrow();
    cleaned = true;
  } finally {
    LiveProviders.prototype.start = startProviders;
    Pool.prototype.end = endPool;
    try {
      if (!cleaned) await world.stop();
    } finally {
      for (const key of Object.keys(process.env)) {
        if (!(key in envBefore)) delete process.env[key];
      }
      Object.assign(process.env, envBefore);
    }
  }
});
