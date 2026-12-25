import { test, expect, openAppAndConnect, resultOf, waitForResult } from "./lane.js";

/**
 * The IdP hop can send `Cross-Origin-Opener-Policy: same-origin` before the
 * browser reaches the vendor, severing `window.opener`. The helper's documented
 * behavior stands: success recovers through status polling; a denied or
 * abandoned severed popup settles as cancelled; and a late vendor callback for
 * a cancelled attempt exchanges nothing and saves no row. The user can start
 * again in every case.
 */

test("a COOP-severing IdP hop still recovers to connected via status polling and serves a delegated call", async ({
  page,
  fx,
  world,
  net,
}) => {
  world.setIdpInteractionCoop(true);
  try {
    const popup = await openAppAndConnect(page, fx);
    const alice = popup.getByRole("link", { name: "Alice Anders", exact: true });
    await expect(alice).toBeVisible();
    await expect.poll(() => popup.evaluate(() => window.opener === null)).toBe(true);

    await alice.click();
    const result = resultOf(await waitForResult(page, "RESULT:"));
    expect(result).toMatchObject({ outcome: "connected", provider: fx.ref });
    expect(net.requested(`/_api/connections/${fx.ref}/status`).length).toBeGreaterThan(0);

    const row = await world.pollUntil(async () => {
      const found = await world.prisma?.userConnection.findFirst({
        where: { userOid: world.userOid, providerId: fx.providerId, env: "prod" },
      });
      return found ?? null;
    }, "the connection row the COOP-severing IdP journey saved");
    expect(row.status).toBe("live");
    const material = await world.openMaterial(row.material as string);

    await page.getByTestId("call").click();
    const call = await waitForResult(page, "CALL:");
    expect(call.startsWith("CALL:200:")).toBe(true);
    const echo = JSON.parse(call.slice("CALL:200:".length)) as { token: string | null };
    expect(echo.token).toBe(material.access);
    expect(await world.prisma!.userConnection.count({ where: { providerId: fx.providerId } })).toBe(
      1,
    );
  } finally {
    world.setIdpInteractionCoop(false);
  }
});

test("a vendor denial on the COOP-severing IdP hop collapses to cancelled without exchange and the user can start again", async ({
  page,
  fx,
  world,
  net,
}) => {
  world.setIdpInteractionCoop(true);
  fx.vendor.setModes({ authorizeMode: "deny" });
  try {
    const popup = await openAppAndConnect(page, fx);
    const alice = popup.getByRole("link", { name: "Alice Anders", exact: true });
    await expect(alice).toBeVisible();
    await expect.poll(() => popup.evaluate(() => window.opener === null)).toBe(true);

    await page.evaluate(() => {
      window.dispatchEvent(new Event("blur"));
    });
    await alice.click();
    await expect(popup.getByRole("heading", { name: "Declined" })).toBeVisible();
    await popup.getByRole("button", { name: "Close" }).click();
    await expect.poll(() => popup.isClosed()).toBe(true);
    await page.evaluate(() => {
      window.dispatchEvent(new Event("focus"));
    });

    expect(resultOf(await waitForResult(page, "RESULT:"))).toMatchObject({
      outcome: "cancelled",
      provider: fx.ref,
    });
    await expect
      .poll(() => net.requested("/_api/connections/attempt/cancel").length > 0)
      .toBe(true);
    expect(fx.vendor.tokenCalls()).toHaveLength(0);
    expect(await world.prisma!.userConnection.count({ where: { providerId: fx.providerId } })).toBe(
      0,
    );

    // The IdP session is established, so the next explicit Connect completes.
    fx.vendor.setModes({ authorizeMode: "approve" });
    const nextPopup = await openAppAndConnect(page, fx);
    expect(resultOf(await waitForResult(page, "RESULT:")).outcome).toBe("connected");
    await expect.poll(async () => nextPopup.isClosed()).toBe(true);
    expect(await world.prisma!.userConnection.count({ where: { providerId: fx.providerId } })).toBe(
      1,
    );
  } finally {
    world.setIdpInteractionCoop(false);
  }
});

test("focus returning on the severed popup acknowledges cancellation, a late vendor callback exchanges nothing, and the user can start again", async ({
  page,
  fx,
  world,
  net,
}) => {
  world.setIdpInteractionCoop(true);
  fx.front.armHold();
  try {
    const popup = await openAppAndConnect(page, fx);
    const alice = popup.getByRole("link", { name: "Alice Anders", exact: true });
    await expect(alice).toBeVisible();
    await expect.poll(() => popup.evaluate(() => window.opener === null)).toBe(true);
    await alice.click();
    await fx.front.heldRequest();

    await page.evaluate(() => {
      window.dispatchEvent(new Event("blur"));
    });
    await page.evaluate(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(resultOf(await waitForResult(page, "RESULT:"))).toMatchObject({
      outcome: "cancelled",
      provider: fx.ref,
    });
    await expect
      .poll(() => net.requested("/_api/connections/attempt/cancel").length > 0)
      .toBe(true);

    // Let the popup go on to the vendor: the callback lands after the
    // cancellation acknowledgement and must exchange and save nothing.
    fx.front.releaseHold();
    await expect(popup.getByRole("heading", { name: "Cancelled" })).toBeVisible();
    expect(fx.vendor.tokenCalls()).toHaveLength(0);
    expect(await world.prisma!.userConnection.count({ where: { providerId: fx.providerId } })).toBe(
      0,
    );

    const nextPopup = await openAppAndConnect(page, fx);
    expect(resultOf(await waitForResult(page, "RESULT:")).outcome).toBe("connected");
    await expect.poll(async () => nextPopup.isClosed()).toBe(true);
    expect(await world.prisma!.userConnection.count({ where: { providerId: fx.providerId } })).toBe(
      1,
    );
  } finally {
    fx.front.releaseHold();
    world.setIdpInteractionCoop(false);
  }
});

test("closing the severed popup acknowledges cancellation, a late vendor callback exchanges nothing, and the user can start again", async ({
  context,
  page,
  fx,
  world,
  net,
}) => {
  world.setIdpInteractionCoop(true);
  fx.front.armHold();
  try {
    const popup = await openAppAndConnect(page, fx);
    const alice = popup.getByRole("link", { name: "Alice Anders", exact: true });
    await expect(alice).toBeVisible();
    await expect.poll(() => popup.evaluate(() => window.opener === null)).toBe(true);
    await alice.click();
    await fx.front.heldRequest();
    const authorizeUrl = popup.url();
    expect(authorizeUrl).toContain("/authorize");

    await page.evaluate(() => {
      window.dispatchEvent(new Event("blur"));
    });
    await popup.close();
    await page.evaluate(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(resultOf(await waitForResult(page, "RESULT:"))).toMatchObject({
      outcome: "cancelled",
      provider: fx.ref,
    });
    await expect
      .poll(() => net.requested("/_api/connections/attempt/cancel").length > 0)
      .toBe(true);

    // A late vendor callback still proves the cancelled attempt: no exchange,
    // no row.
    const latePage = await context.newPage();
    await latePage.goto(authorizeUrl);
    await expect(latePage.getByRole("heading", { name: "Cancelled" })).toBeVisible();
    expect(fx.vendor.tokenCalls()).toHaveLength(0);
    expect(await world.prisma!.userConnection.count({ where: { providerId: fx.providerId } })).toBe(
      0,
    );

    const nextPopup = await openAppAndConnect(page, fx);
    expect(resultOf(await waitForResult(page, "RESULT:")).outcome).toBe("connected");
    await expect.poll(async () => nextPopup.isClosed()).toBe(true);
    expect(await world.prisma!.userConnection.count({ where: { providerId: fx.providerId } })).toBe(
      1,
    );
  } finally {
    fx.front.releaseHold();
    world.setIdpInteractionCoop(false);
  }
});
