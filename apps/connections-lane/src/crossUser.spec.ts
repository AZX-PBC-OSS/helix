import { findFixtureUser } from "@azx-pbc/dev-idp";
import { test, expect, expectCoopSevered, openAppAndConnect, waitForResult } from "./lane.js";
import type { ConnectResult } from "@azx-pbc/shared";

/**
 * Cross-user status isolation, browser-proven: two real browser contexts
 * authenticated as distinct dev-IdP fixture principals against the same
 * hosted app and provider. The status route is session-scoped, so one user's
 * completed connection must never satisfy the other's polling.
 */

function resultOf(line: string): ConnectResult {
  return JSON.parse(line.slice(line.indexOf(":") + 1)) as ConnectResult;
}

interface StatusAnswer {
  at: number;
  status: string | null;
}

test("cross-user isolation: another user's completed connection never satisfies this session's status polling", async ({
  page,
  browser,
  fx,
  world,
  net,
}) => {
  fx.vendor.setModes({ coopHop: "interactive" });

  const aliceStatus: StatusAnswer[] = [];
  page.on("response", (response) => {
    if (!response.url().includes(`/_api/connections/${fx.ref}/status`)) return;
    const at = Date.now();
    void response.json().then(
      (body: { status?: string }) => {
        aliceStatus.push({ at, status: body.status ?? null });
      },
      () => {
        aliceStatus.push({ at, status: null });
      },
    );
  });

  // Alice opens a COOP-severed flow and leaves it pending at the hop page.
  const alicePopup = await openAppAndConnect(page, fx);
  await expectCoopSevered(alicePopup, page);
  await world.pollUntil(
    () => Promise.resolve(aliceStatus.length > 0 ? true : null),
    "Alice's initial status poll",
    10_000,
  );
  expect(aliceStatus[0]?.status).toBe("not_connected");
  expect((await page.getByTestId("results").textContent()) ?? "").not.toContain("RESULT:");

  // Bob, in a separate browser context, completes consent for the same app
  // and provider.
  const bob = findFixtureUser("bob@azx.dev")!;
  const bobContext = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const bobCookie = await world.seedSession(fx.appId, bob);
    await bobContext.addCookies([
      {
        name: "__Host-session",
        value: bobCookie,
        url: fx.appOrigin,
        secure: true,
        sameSite: "Lax",
      },
    ]);
    const bobPage = await bobContext.newPage();
    const bobPopup = await openAppAndConnect(bobPage, fx);
    await expectCoopSevered(bobPopup, bobPage);
    await bobPopup.getByRole("link", { name: "Continue" }).click();
    expect(resultOf(await waitForResult(bobPage, "RESULT:")).outcome).toBe("connected");

    const bobRow = await world.pollUntil(async () => {
      const found = await world.prisma?.userConnection.findFirst({
        where: { userOid: bob.oid, providerId: fx.providerId, env: "prod" },
      });
      return found ?? null;
    }, "Bob's connection row");
    const bobSavedAt = Date.now();
    expect(bobRow.status).toBe("live");

    // Alice's polling continues after Bob's row exists and still reads
    // not_connected; she has not settled to connected from his connection.
    await world.pollUntil(
      () => Promise.resolve(aliceStatus.some((answer) => answer.at >= bobSavedAt) ? true : null),
      "Alice's status poll after Bob's connection was saved",
      10_000,
    );
    expect(
      aliceStatus
        .filter((answer) => answer.at >= bobSavedAt)
        .every((a) => a.status === "not_connected"),
    ).toBe(true);
    expect((await page.getByTestId("results").textContent()) ?? "").not.toContain("RESULT:");
    expect(
      await world.prisma!.userConnection.count({
        where: { userOid: world.userOid, providerId: fx.providerId },
      }),
    ).toBe(0);

    // Bob's delegated call succeeds with his own sealed token.
    await bobPage.getByTestId("call").click();
    const bobCall = await waitForResult(bobPage, "CALL:");
    expect(bobCall.startsWith("CALL:200:")).toBe(true);
    const bobEcho = JSON.parse(bobCall.slice("CALL:200:".length)) as { token: string | null };
    expect(bobEcho.token).toBe(
      await world.openMaterial(bobRow.material as string).then((material) => material.access),
    );

    // Alice closes her still-pending popup: she settles to cancelled and her
    // API call is refused with connection_required.
    await page.evaluate(() => {
      window.dispatchEvent(new Event("blur"));
    });
    await alicePopup.close();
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

    await page.getByTestId("call").click();
    const aliceCall = await waitForResult(page, "CALL:");
    expect(aliceCall.startsWith("CALL:403:")).toBe(true);
    const err = JSON.parse(aliceCall.slice("CALL:403:".length)) as {
      code: string;
      provider: { ref: string };
    };
    expect(err.code).toBe("connection_required");
    expect(err.provider.ref).toBe(fx.ref);

    expect(
      await world.prisma!.userConnection.count({
        where: { userOid: bob.oid, providerId: fx.providerId },
      }),
    ).toBe(1);
  } finally {
    await bobContext.close();
  }
});
