import type { FastifyReply } from "fastify";

/**
 * The fixed scriptless refusal page the portal's callback renders for a state
 * that claims nothing (forged/reused/cross-context) or a missing/mismatched
 * browser proof. Expired and cancelled attempts with a matching proof instead
 * render their own completion pages. Reached through the edge's
 * `/connections/*` reverse proxy after the internal-JWT gate.
 *
 * The refusal content is a CONSTANT: no interpolation, no scripts, and every
 * shape of nothing renders identically (the indistinguishable-denial posture:
 * a failed claim must not become an oracle for which states exist), so nothing
 * untrusted can reach the markup and the CSP needs no script slot. The edge's
 * `renderAuthPage` is the visual reference; the portal renders its own minimal
 * page because the shared chrome is edge-side code.
 */

const PAGE_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

const PAGE_STYLE = `
:root { color-scheme: dark; }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 16px;
       font: 15px/1.55 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
       color: #f6f2f5; background: #08090b; }
main { max-width: 480px; text-align: center; }
h1 { font-size: 19px; font-weight: 600; margin: 0 0 8px; }
p { margin: 0; color: #b6aeb4; font-size: 13.5px; }
p.foot { margin: 18px 0 0; font-size: 11px; color: #756f77;
         font-family: ui-monospace, "SF Mono", Menlo, monospace; letter-spacing: .12em; }
`;

const REFUSAL_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connection link not valid</title>
<style>${PAGE_STYLE}</style>
</head>
<body>
<main>
<h1>This connection link isn't valid anymore</h1>
<p>If you were connecting an app, close this window and select Connect again in the app.</p>
<p class="foot">AZX · Helix connect</p>
</main>
</body>
</html>
`;

/** The fixed refusal page: every fixed-refusal result answers it, at 200: the
 * page IS the answer, and a 4xx would distinguish states the contract keeps
 * indistinguishable. */
export function sendConsentRefusalPage(reply: FastifyReply): void {
  reply
    .status(200)
    .header("cache-control", "no-store")
    .header("referrer-policy", "no-referrer")
    .header("content-security-policy", PAGE_CSP)
    .type("text/html; charset=utf-8")
    .send(REFUSAL_PAGE);
}
