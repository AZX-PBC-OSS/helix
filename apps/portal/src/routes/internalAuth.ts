import type { FastifyRequest } from "fastify";
import { INTERNAL_AUTH_HEADER } from "@azx-pbc/shared";
import { AppError } from "../plugins/errors.js";
import { verifyInternalToken } from "../internalJwt.js";

/**
 * The internal-JWT gate shared by every edge→portal route: no internal or
 * edge-proxied route accepts a call without a verified token. The key is
 * derived once at registration; boot already failed on a missing/short
 * secret (`assertInternalJwtSecrets`).
 */
export function makeInternalAuth(key: Buffer) {
  return async (req: FastifyRequest): Promise<void> => {
    const raw = req.headers[INTERNAL_AUTH_HEADER];
    const token = typeof raw === "string" ? raw : raw?.[0];
    if (!(await verifyInternalToken(token, key))) {
      throw new AppError("unauthorized", "internal call rejected");
    }
  };
}
