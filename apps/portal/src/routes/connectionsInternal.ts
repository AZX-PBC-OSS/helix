import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  BindRequestSchema,
  BindResponseSchema,
  CancelRequestSchema,
  CancelResponseSchema,
  ConnectionStatusRequestSchema,
  ConnectionStatusResponseSchema,
  ConsultRequestSchema,
  ConsultResponseSchema,
  type BindRequest,
  type CancelRequest,
  type ConnectionStatusRequest,
  type ConsultRequest,
} from "@azx-pbc/shared";
import type { SecretStore } from "@azx-pbc/secret-store";
import { AppError } from "../plugins/errors.js";
import { deriveInternalKey, resolveInternalSecret } from "../internalJwt.js";
import {
  bindConsentAttempt,
  cancelConsentAttempt,
  connectionStatus,
  consultConsent,
} from "../connections/consent.js";
import { makeInternalAuth } from "./internalAuth.js";

/**
 * The internal edge→portal consent seam: the START CONSULT, the BIND, the
 * CANCEL, and the connection-status read, called by the edge with a per-call
 * minted internal JWT (`aud: azx-portal`, minted by
 * `apps/edge/src/internalJwt.ts`). These are service-to-service routes — no
 * browser reaches them (the vendor callback rides the `/connections/*`
 * reverse proxy instead, guarded by the same internal JWT), and every one of
 * them fails closed on an unverified, wrong-audience, or expired token: 401,
 * never a degraded read.
 *
 * The state decisions live in the consent store (`connections/consent.ts`);
 * this module is authorization, parsing, and the app's wiring of prisma +
 * custody. Responses are parsed through the shared response schemas on the
 * way out, so the wire contract is asserted at the boundary, not merely
 * constructed.
 *
 * The vendor callback lives in `routes/connectionsPages.ts` under the
 * `/connections/*` proxy prefix, gated by the same internal JWT; its
 * claim-shaped probe lives in the consent store.
 */

export async function connectionsInternalRoutes(app: FastifyInstance): Promise<void> {
  const auth = makeInternalAuth(deriveInternalKey(resolveInternalSecret()));

  /** Custody is required to open a provider's client id for the authorize URL. */
  const store = (): SecretStore => {
    if (!app.secretStore) {
      throw new AppError("capability_unavailable", "secret store is not configured");
    }
    return app.secretStore;
  };

  /** Internal bodies reject with a plain 400: the caller is the edge, not a form. */
  const parseBody = <S extends z.ZodType>(schema: S, body: unknown): z.output<S> => {
    const result = schema.safeParse(body);
    if (!result.success) {
      throw new AppError("validation_failed", "internal request validation failed");
    }
    return result.data;
  };

  app.post("/internal/connections/consult", { preHandler: auth }, async (req) => {
    const body = parseBody(ConsultRequestSchema, req.body) as ConsultRequest;
    return ConsultResponseSchema.parse(await consultConsent(app.prisma, store(), body));
  });

  app.post("/internal/connections/bind", { preHandler: auth }, async (req) => {
    const body = parseBody(BindRequestSchema, req.body) as BindRequest;
    return BindResponseSchema.parse(await bindConsentAttempt(app.prisma, store(), body));
  });

  app.post("/internal/connections/cancel", { preHandler: auth }, async (req) => {
    const body = parseBody(CancelRequestSchema, req.body) as CancelRequest;
    return CancelResponseSchema.parse(await cancelConsentAttempt(app.prisma, body));
  });

  // The connection-status read (ADR-0031 as amended): read-only, no custody —
  // deliberately the one status operation here that never touches the store.
  app.post("/internal/connections/status", { preHandler: auth }, async (req) => {
    const body = parseBody(ConnectionStatusRequestSchema, req.body) as ConnectionStatusRequest;
    return ConnectionStatusResponseSchema.parse(await connectionStatus(app.prisma, body));
  });
}
