import type { IncomingMessage, ServerResponse } from "node:http";
import type Provider from "oidc-provider";
import { FIXTURE_USERS, findFixtureUser, pairwiseSub } from "./fixtures.js";

/**
 * The one interaction the dev IdP ever renders: a fixture-user picker
 * (consent is auto-granted in provider.ts). `GET /interaction/:uid?user=
 * alice@azx.dev` completes the login non-interactively — the deterministic
 * hook integration tests and curl sessions use.
 */

function pickerHtml(): string {
  const rows = FIXTURE_USERS.map(
    (u) =>
      `<li><a href="?user=${encodeURIComponent(u.email)}">${u.name ?? u.email}</a>` +
      ` &mdash; ${u.email} [${u.groups.join(", ") || "no groups"}]</li>`,
  ).join("\n");
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Helix dev IdP</title></head>
<body>
<h1>Helix dev IdP — pick a user</h1>
<p>This is the local development identity provider. It is never deployed.</p>
<ul>
${rows}
</ul>
</body></html>`;
}

function send(res: ServerResponse, status: number, body: string, coop: boolean): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    ...(coop ? { "cross-origin-opener-policy": "same-origin" } : {}),
  });
  res.end(body);
}

/**
 * Handle `GET /interaction/:uid`; returns false if the path is not ours.
 * `coop` models an IdP whose interaction document severs `window.opener`.
 */
export async function handleInteraction(
  provider: Provider,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  opts: { coop?: boolean } = {},
): Promise<boolean> {
  const coop = opts.coop === true;
  if (!/^\/interaction\/[^/]+$/.test(url.pathname)) {
    return false;
  }

  const details = await provider.interactionDetails(req, res).catch(() => undefined);
  if (!details) {
    send(res, 400, "<p>Unknown or expired interaction. Restart sign-in.</p>", coop);
    return true;
  }
  const promptName = details.prompt.name;
  if (promptName !== "login" && promptName !== "select_account") {
    // Consent is auto-granted via loadExistingGrant; anything else is a bug.
    send(res, 500, `<p>Unexpected interaction prompt: ${promptName}</p>`, coop);
    return true;
  }

  const requested = url.searchParams.get("user");
  if (!requested) {
    send(res, 200, pickerHtml(), coop);
    return true;
  }

  const user = findFixtureUser(requested);
  if (!user) {
    send(res, 400, `<p>No fixture user: ${requested}</p>`, coop);
    return true;
  }

  // The account id the login completes with is what oidc-provider will present
  // as `sub` forever after (ID token, access token, refresh) — so it is minted
  // **pairwise for this client** (fixtures.ts, ADR-0048 decision 7): the same
  // human picks the same login on the edge's flow and the portal's and becomes
  // two different subjects, exactly as against real Entra. The interaction's
  // params carry the requesting client for both the code and device flows.
  const clientId = details.params.client_id;
  if (typeof clientId !== "string" || clientId === "") {
    send(res, 500, "<p>Interaction carried no client_id: cannot mint a subject.</p>", coop);
    return true;
  }

  const accountId = pairwiseSub(clientId, user);
  const result =
    promptName === "select_account"
      ? { select_account: {}, login: { accountId } }
      : { login: { accountId } };
  await provider.interactionFinished(req, res, result, { mergeWithLastSubmission: false });
  return true;
}
