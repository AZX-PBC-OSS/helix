import { test, expect, expectCoopSevered, openAppAndConnect, waitForResult } from "./lane.js";
import type { ConnectResult } from "@azx-pbc/shared";

/**
 * The COOP-hop journeys, browser-proven: the fixture vendor serves an
 * intermediate document with `Cross-Origin-Opener-Policy: same-origin`, so
 * real Chromium severs `window.opener` and flips the opener's `popup.closed`
 * to true while the popup is still open. Consent has no message channel
 * afterwards; recovery is the session-gated status route, and a manual close
 * after the hop settles through the focus-aware cancel path.
 */

function resultOf(line: string): ConnectResult {
  return JSON.parse(line.slice(line.indexOf(":") + 1)) as ConnectResult;
}

test("COOP-hop success: a severed popup completes consent and recovers to connected via status polling", async ({
  page,
  fx,
  world,
  net,
}) => {
  fx.vendor.setModes({ coopHop: "interactive" });

  const popup = await openAppAndConnect(page, fx);
  await expectCoopSevered(popup, page);
  // The hop document is still waiting for the user's continuation: consent
  // has not completed, and the helper has not settled on the false close.
  expect((await page.getByTestId("results").textContent()) ?? "").not.toContain("RESULT:");

  await popup.getByRole("link", { name: "Continue" }).click();

  const result = resultOf(await waitForResult(page, "RESULT:"));
  expect(result).toMatchObject({ outcome: "connected", provider: fx.ref });
  expect(result.attempt).toMatch(/^[0-9a-f]{32}$/);
  expect(net.requested(`/_api/connections/${fx.ref}/status`).length).toBeGreaterThan(0);

  const row = await world.pollUntil(async () => {
    const found = await world.prisma?.userConnection.findFirst({
      where: { userOid: world.userOid, providerId: fx.providerId, env: "prod" },
    });
    return found ?? null;
  }, "the connection row the COOP journey saved");
  expect(row?.status).toBe("live");
  const material = await world.openMaterial(row?.material as string);

  await page.getByTestId("call").click();
  const call = await waitForResult(page, "CALL:");
  expect(call.startsWith("CALL:200:")).toBe(true);
  const echo = JSON.parse(call.slice("CALL:200:".length)) as {
    placement: string;
    token: string | null;
  };
  expect(echo.placement).toBe("header-bearer");
  expect(echo.token).toBe(material.access);
  expect(net.requested("/_api/fetch/")).toHaveLength(1);
  expect(await world.prisma!.userConnection.count({ where: { providerId: fx.providerId } })).toBe(
    1,
  );
});

test("COOP-hop manual close: closing after the severed hop acknowledges cancellation and resolves cancelled", async ({
  page,
  fx,
  world,
  net,
}) => {
  fx.vendor.setModes({ coopHop: "interactive" });

  const popup = await openAppAndConnect(page, fx);
  await expectCoopSevered(popup, page);

  // Playwright enables focus emulation, so the window-manager blur/focus pair
  // the helper watches is delivered explicitly: the popup took focus when it
  // opened, and returns it when it closes.
  await page.evaluate(() => {
    window.dispatchEvent(new Event("blur"));
  });
  await popup.close();
  await page.evaluate(() => {
    window.dispatchEvent(new Event("focus"));
  });

  const result = resultOf(await waitForResult(page, "RESULT:"));
  expect(result).toMatchObject({ outcome: "cancelled", provider: fx.ref });

  await expect.poll(() => net.requested("/_api/connections/attempt/cancel").length > 0).toBe(true);
  expect(await world.prisma!.userConnection.count({ where: { providerId: fx.providerId } })).toBe(
    0,
  );
  expect(net.requested("/_api/fetch/")).toHaveLength(0);
});

test("COOP-hop denial: vendor denial on the severed path collapses to cancelled", async ({
  page,
  fx,
  world,
  net,
}) => {
  fx.vendor.setModes({ coopHop: "interactive", authorizeMode: "deny" });

  const popup = await openAppAndConnect(page, fx);
  await expectCoopSevered(popup, page);

  await page.evaluate(() => {
    window.dispatchEvent(new Event("blur"));
  });
  await popup.getByRole("link", { name: "Continue" }).click();
  await expect(popup.getByRole("heading", { name: "Declined" })).toBeVisible();

  // The denial reached the completion page, but the severed popup has no
  // opener to message; closing it settles the rejected attempt as cancelled.
  await popup.getByRole("button", { name: "Close" }).click();
  await expect.poll(() => popup.isClosed()).toBe(true);
  await page.evaluate(() => {
    window.dispatchEvent(new Event("focus"));
  });

  const result = resultOf(await waitForResult(page, "RESULT:"));
  expect(result).toMatchObject({ outcome: "cancelled", provider: fx.ref });

  await expect.poll(() => net.requested("/_api/connections/attempt/cancel").length > 0).toBe(true);
  expect(await world.prisma!.userConnection.count({ where: { providerId: fx.providerId } })).toBe(
    0,
  );
  expect(net.requested("/_api/fetch/")).toHaveLength(0);
});
