import { CONSENT_NONCE_ENTRY_PATH } from "@azx-pbc/shared";
import {
  test,
  expect,
  contextAsUser,
  openAppAndConnect,
  resultOf,
  signInAtIdp,
  waitForResult,
} from "./lane.js";
import { PopupGate } from "./popupGate.js";

/**
 * Browser-bound consent across two real browser contexts: the auth-host entry
 * link and the vendor callback are usable only in the browser that proved the
 * starting user's identity, and the wrong-account retry link re-prompts the
 * dev IdP before binding the same attempt.
 */

function requestWithQuery(urls: readonly string[], accept: (url: URL) => boolean): boolean {
  return urls.some((raw) => {
    try {
      return accept(new URL(raw));
    } catch {
      return false;
    }
  });
}

test("the entry link completes only for the user who started the attempt", async ({
  browser,
  page,
  fx,
  world,
  net,
}) => {
  const popup = await openAppAndConnect(page, fx);
  const entryUrl = await world.pollUntil(
    async () => net.firstUrlIncluding(CONSENT_NONCE_ENTRY_PATH),
    "the starter's auth-host consent entry URL",
  );
  await expect(popup.getByRole("link", { name: "Alice Anders", exact: true })).toBeVisible();

  const { context: bobContext, page: bobPage } = await contextAsUser(
    browser,
    world,
    fx,
    "bob@azx.dev",
  );
  const bobRequests: string[] = [];
  bobContext.on("request", (request) => bobRequests.push(request.url()));
  try {
    await bobPage.goto(entryUrl);
    await signInAtIdp(bobPage, "bob@azx.dev");
    await expect(
      bobPage.getByRole("heading", { name: "This connection link isn't valid for this account" }),
    ).toBeVisible();

    expect(bobPage.url()).toContain(`https://${world.authHost}:${world.edgeTlsPort}`);
    expect(bobRequests.some((url) => url.startsWith(fx.vendorAuthorizeOrigin))).toBe(false);
    expect(fx.vendor.tokenCalls()).toHaveLength(0);
    expect(await world.prisma!.userConnection.count({ where: { providerId: fx.providerId } })).toBe(
      0,
    );
    const pending = await world.prisma!.connectionConsentAttempt.findFirstOrThrow({
      where: { providerId: fx.providerId },
    });
    expect(pending.nonceRedeemedAt).toBeNull();
    expect(pending.browserBindingHash).toBeNull();
  } finally {
    await bobContext.close();
  }

  // The refusal consumed nothing: the starter's own browser completes.
  await signInAtIdp(popup, "alice@azx.dev");
  expect(resultOf(await waitForResult(page, "RESULT:")).outcome).toBe("connected");
  const row = await world.pollUntil(async () => {
    const found = await world.prisma?.userConnection.findFirst({
      where: { userOid: world.userOid, providerId: fx.providerId, env: "prod" },
    });
    return found ?? null;
  }, "the connection row the starter saved");
  expect(row.status).toBe("live");
  expect(await world.prisma!.userConnection.count({ where: { providerId: fx.providerId } })).toBe(
    1,
  );
});

test("a callback completes only in the bound browser, and a failed proof ends the attempt", async ({
  browser,
  context,
  page,
  fx,
  world,
}) => {
  fx.front.armHold();
  const gate = await PopupGate.over(context, "*connections/callback*", "Request");
  try {
    const popup = await openAppAndConnect(page, fx);
    await gate.attached(2);
    await signInAtIdp(popup);
    await fx.front.heldRequest();
    fx.front.releaseHold();

    const held = await gate.next();
    expect(held.url).toContain("/connections/callback");

    const { context: bobContext, page: bobPage } = await contextAsUser(
      browser,
      world,
      fx,
      "bob@azx.dev",
    );
    try {
      await bobPage.goto(held.url);
      await expect(
        bobPage.getByRole("heading", { name: "This connection link isn't valid anymore" }),
      ).toBeVisible();
      expect(fx.vendor.tokenCalls()).toHaveLength(0);
      expect(
        await world.prisma!.userConnection.count({ where: { providerId: fx.providerId } }),
      ).toBe(0);
      expect(
        await world.prisma!.connectionConsentAttempt.findFirst({
          where: { providerId: fx.providerId },
        }),
      ).toBeNull();
    } finally {
      await bobContext.close();
    }

    // The starter's own callback (the held navigation) replays against the
    // burned attempt and is refused too.
    await held.continueRequest();
    await expect(
      popup.getByRole("heading", { name: "This connection link isn't valid anymore" }),
    ).toBeVisible();
    expect(fx.vendor.tokenCalls()).toHaveLength(0);
    expect(await world.prisma!.userConnection.count({ where: { providerId: fx.providerId } })).toBe(
      0,
    );
  } finally {
    fx.front.releaseHold();
    await gate.close();
  }
});

test("bind refusal focuses its heading and the keyboard-activated different-account link re-prompts the IdP and completes", async ({
  browser,
  page,
  fx,
  world,
  net,
}) => {
  const popup = await openAppAndConnect(page, fx);
  const entryUrl = await world.pollUntil(
    async () => net.firstUrlIncluding(CONSENT_NONCE_ENTRY_PATH),
    "the starter's auth-host consent entry URL",
  );
  await expect(popup.getByRole("link", { name: "Alice Anders", exact: true })).toBeVisible();

  const { context: bobContext, page: bobPage } = await contextAsUser(
    browser,
    world,
    fx,
    "bob@azx.dev",
  );
  const bobRequests: string[] = [];
  bobContext.on("request", (request) => bobRequests.push(request.url()));
  try {
    await bobPage.goto(entryUrl);
    await signInAtIdp(bobPage, "bob@azx.dev");
    await expect(
      bobPage.getByRole("heading", { name: "This connection link isn't valid for this account" }),
    ).toBeVisible();
    await expect
      .poll(() => bobPage.evaluate(() => document.activeElement?.tagName ?? ""))
      .toBe("H1");

    await bobPage.keyboard.press("Tab");
    const retry = bobPage.getByRole("link", { name: "Use a different account" });
    await expect(retry).toBeFocused();
    const beforeRetry = bobRequests.length;
    await bobPage.keyboard.press("Enter");

    await expect(bobPage.getByRole("link", { name: "Alice Anders", exact: true })).toBeVisible();
    expect(
      requestWithQuery(
        bobRequests.slice(beforeRetry),
        (url) => url.pathname === "/auth" && url.searchParams.get("prompt") === "select_account",
      ),
    ).toBe(true);

    await signInAtIdp(bobPage, "alice@azx.dev");
    const row = await world.pollUntil(async () => {
      const found = await world.prisma?.userConnection.findFirst({
        where: { userOid: world.userOid, providerId: fx.providerId, env: "prod" },
      });
      return found ?? null;
    }, "the connection row the wrong-account retry saved");
    expect(row.status).toBe("live");
    expect(bobRequests.some((url) => url.startsWith(fx.vendorAuthorizeOrigin))).toBe(true);
    expect(
      fx.vendor.tokenCalls().filter((call) => call.grantType === "authorization_code"),
    ).toHaveLength(1);
    await expect(bobPage.getByRole("heading", { name: "Connected" })).toBeVisible();
  } finally {
    await bobContext.close();
  }
});
