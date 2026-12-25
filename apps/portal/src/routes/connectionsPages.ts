import type { FastifyInstance } from "fastify";
import { CONNECTIONS_CALLBACK_PATH, CONSENT_PROOF_HEADER } from "@azx-pbc/shared";
import { deriveInternalKey, resolveInternalSecret } from "../internalJwt.js";
import { completeConsentCallback } from "../connections/completion.js";
import { sendCompletionPage } from "../connections/completionPages.js";
import { makeInternalAuth } from "./internalAuth.js";

/**
 * The portal-served consent callback route under the `/connections/*` proxy
 * prefix: the popup's browser-facing control-plane surface. The edge forwards
 * the vendor's redirect here, adds the browser binding proof from the
 * per-attempt cookie on its own side, and signs the hop with the internal JWT.
 * The callback itself requires that token (`internalAuth`): a direct call
 * without it is a 401 and reads or modifies no attempt.
 *
 * The completion state machine in `connections/completion.ts` owns every
 * decision; this module is authorization, query parsing, and response
 * rendering.
 */
export async function connectionsPageRoutes(app: FastifyInstance): Promise<void> {
  const auth = makeInternalAuth(deriveInternalKey(resolveInternalSecret()));

  /** One query value, or null when absent or repeated (a repeated parameter
   * is a probe, not a consent state). */
  const singleParam = (params: URLSearchParams, name: string): string | null => {
    const values = params.getAll(name);
    return values.length === 1 ? (values[0] ?? null) : null;
  };

  app.get(
    CONNECTIONS_CALLBACK_PATH,
    { preHandler: auth, exposeHeadRoute: false },
    async (req, reply) => {
      const params = new URL(req.raw.url ?? "/", "http://page.invalid").searchParams;
      const rawProof = req.headers[CONSENT_PROOF_HEADER];
      const proof = typeof rawProof === "string" && rawProof !== "" ? rawProof : null;
      const completion = await completeConsentCallback(app.prisma, {
        state: singleParam(params, "state"),
        code: singleParam(params, "code"),
        error: singleParam(params, "error"),
        proof,
      });
      sendCompletionPage(reply, completion);
    },
  );
}
