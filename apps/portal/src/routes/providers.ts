import { z } from "zod";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  CONFIRM_INVALIDATION_FIELD,
  ConfirmationRequiredDetailsSchema,
  ConnectionProviderSchema,
  ProviderCreateRequestSchema,
  ProviderDeleteRequestSchema,
  ProviderExportDocumentSchema,
  ProviderImportPreviewDiffEntrySchema,
  ProviderImportPreviewRequestSchema,
  ProviderImportRequestSchema,
  ProviderImpactSchema,
  ProviderMetadataSchema,
  ProviderUpdateRequestSchema,
  type ConnectionProvider,
  type ProviderConfig,
  type ProviderCreateRequest,
  type ProviderExportDocument,
  type ProviderImpact,
  type ProviderMetadata,
  type ProviderUpdateRequest,
  type SensitiveProviderField,
} from "@azx-pbc/shared";
import { parseRequest, portal, responseBody } from "@azx-pbc/shared/contracts";
import type { SecretStore } from "@azx-pbc/secret-store";
import { Prisma, type PrismaClient } from "../db/client.js";
import { requireAdmin, type Actor } from "../plugins/auth.js";
import { contractRoute } from "../plugins/contractRoute.js";
import { AppError } from "../plugins/errors.js";
import { isUniqueViolation } from "../db/errors.js";
import { connectionsCallbackUrl } from "../deployment.js";

/** The `connection_providers` row as the route reads it (Prisma's Date columns). */
interface ProviderRow {
  id: string;
  ref: string;
  kind: string;
  displayName: string;
  authorizeEndpoint: string;
  tokenEndpoint: string;
  requestedScopes: unknown;
  apiOrigins: unknown;
  tokenPlacement: unknown;
  env: string;
  clientIdMaterial: string;
  clientAuthentication: string;
  clientSecretMaterial: string | null;
  revision: number;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Thrown inside the edit transaction when the CAS matches zero rows, so the
 * transaction rolls back whole; the route catches it to release the
 * just-sealed credentials and answer the stale-save 409.
 */
class CasLost extends Error {}

/**
 * The stored row through its one shared definition (`ConnectionProviderSchema`)
 * — the parse the sensitive-delta comparison runs against, so a drifted row
 * fails loudly instead of comparing as silently unsensitive.
 */
function parseStoredRow(row: ProviderRow): ConnectionProvider {
  return ConnectionProviderSchema.parse({
    ...row,
    env: row.env === "dev" ? "dev" : "prod",
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

const sortedCopy = (values: string[]): string[] => [...values].sort();

/**
 * The sensitive fields the update request would change — the edit route's
 * half of `SENSITIVE_PROVIDER_FIELDS`' single definition: `clientId` by **presence** in the request (the stored identity is
 * sealed material no read returns), every other field by comparing the stored
 * row against the parsed request. Array fields compare as sets — scope and
 * destination order carries no meaning, and letting a reordering manufacture
 * an invalidation would train the form to fear field order.
 */
function sensitiveDelta(
  stored: ConnectionProvider,
  body: ProviderUpdateRequest,
): SensitiveProviderField[] {
  const delta: SensitiveProviderField[] = [];
  if (
    body.clientAuthentication !== undefined &&
    stored.clientAuthentication !== body.clientAuthentication
  )
    delta.push("clientAuthentication");
  if (body.clientId !== undefined) delta.push("clientId");
  if (stored.authorizeEndpoint !== body.authorizeEndpoint) delta.push("authorizeEndpoint");
  if (stored.tokenEndpoint !== body.tokenEndpoint) delta.push("tokenEndpoint");
  if (
    JSON.stringify(sortedCopy(stored.requestedScopes)) !==
    JSON.stringify(sortedCopy(body.requestedScopes))
  ) {
    delta.push("requestedScopes");
  }
  if (
    JSON.stringify(sortedCopy(stored.apiOrigins)) !== JSON.stringify(sortedCopy(body.apiOrigins))
  ) {
    delta.push("apiOrigins");
  }
  // Both sides parse through the same TokenPlacementSchema, so identity
  // serialization is a sound deep-equality here.
  if (JSON.stringify(stored.tokenPlacement) !== JSON.stringify(body.tokenPlacement)) {
    delta.push("tokenPlacement");
  }
  return delta;
}

/**
 * The imported document's fields as an update request — the shape the shared
 * apply path ({@link applyProviderUpdate}) and its `sensitiveDelta` consume.
 * The document carries no credential and no acknowledgement, so both arrive
 * only from the import request's own optional fields; `revision` is the CAS
 * input the caller owns (the target revision the preview showed).
 */
function importUpdateRequest(
  provider: ProviderConfig,
  revision: number,
  extra: Pick<ProviderUpdateRequest, "clientId" | "clientSecret" | "confirmInvalidation"> = {},
): ProviderUpdateRequest {
  return {
    displayName: provider.displayName,
    authorizeEndpoint: provider.authorizeEndpoint,
    tokenEndpoint: provider.tokenEndpoint,
    requestedScopes: provider.requestedScopes,
    apiOrigins: provider.apiOrigins,
    tokenPlacement: provider.tokenPlacement,
    clientAuthentication: provider.clientAuthentication,
    revision,
    ...extra,
  };
}

/**
 * The import preview's full diff: every editable field whose
 * imported value differs from the target's, one line each. The comparisons
 * are the sensitive-delta's — set-compared arrays, identity placement
 * serialization — so a field absent here can never turn sensitive at apply,
 * and an empty diff is exactly the apply path's no-op.
 */
function previewDiff(
  stored: ConnectionProvider,
  imported: ProviderConfig,
): z.output<typeof ProviderImportPreviewDiffEntrySchema>[] {
  const diff: z.output<typeof ProviderImportPreviewDiffEntrySchema>[] = [];
  if (stored.clientAuthentication !== imported.clientAuthentication) {
    diff.push({
      field: "clientAuthentication",
      current: stored.clientAuthentication,
      imported: imported.clientAuthentication,
    });
  }
  if (stored.displayName !== imported.displayName) {
    diff.push({
      field: "displayName",
      current: stored.displayName,
      imported: imported.displayName,
    });
  }
  if (stored.authorizeEndpoint !== imported.authorizeEndpoint) {
    diff.push({
      field: "authorizeEndpoint",
      current: stored.authorizeEndpoint,
      imported: imported.authorizeEndpoint,
    });
  }
  if (stored.tokenEndpoint !== imported.tokenEndpoint) {
    diff.push({
      field: "tokenEndpoint",
      current: stored.tokenEndpoint,
      imported: imported.tokenEndpoint,
    });
  }
  if (
    JSON.stringify(sortedCopy(stored.requestedScopes)) !==
    JSON.stringify(sortedCopy(imported.requestedScopes))
  ) {
    diff.push({
      field: "requestedScopes",
      current: stored.requestedScopes,
      imported: imported.requestedScopes,
    });
  }
  if (
    JSON.stringify(sortedCopy(stored.apiOrigins)) !==
    JSON.stringify(sortedCopy(imported.apiOrigins))
  ) {
    diff.push({ field: "apiOrigins", current: stored.apiOrigins, imported: imported.apiOrigins });
  }
  if (JSON.stringify(stored.tokenPlacement) !== JSON.stringify(imported.tokenPlacement)) {
    diff.push({
      field: "tokenPlacement",
      current: stored.tokenPlacement,
      imported: imported.tokenPlacement,
    });
  }
  return diff;
}

/**
 * The connection invalidation, as ONE UPDATE (ADR-0031 amendment item 12):
 * the status
 * flip to `invalidated` and the retirement-ledger mark — the row's own sealed
 * material, for the egress sweep to destroy — commit together, never
 * as separate steps. Scoped to this provider id and its env partition; rows
 * already invalidated are tombstones, not impact. Bounded residual in the
 * ledger's single field: a row with a retirement already pending (an egress
 * rotation racing this write) loses the older reference from the ledger —
 * the same accepted residual class as the seal→write window.
 */
function invalidateConnections(
  tx: Prisma.TransactionClient,
  provider: { id: string; env: string },
): Promise<number> {
  return tx.$executeRaw`
    UPDATE user_connections
    SET status = 'invalidated', "pendingRetire" = "material", "updatedAt" = now()
    WHERE "providerId" = ${provider.id}::uuid AND "env" = ${provider.env}
      AND status <> 'invalidated'`;
}

/**
 * The pending-attempt invalidation: an attempt dies by `cancelledAt` — the
 * marker the claim probe already refuses (a claimed-or-cancelled attempt can
 * never complete) — so a killed attempt can never be claimed by anyone,
 * whatever its TTL said. Expired attempts are already dead; this only marks
 * the ones that could still have completed.
 */
function killPendingAttempts(
  tx: Prisma.TransactionClient,
  provider: { id: string; env: string },
): Promise<number> {
  return tx.connectionConsentAttempt
    .updateMany({
      where: { providerId: provider.id, env: provider.env, cancelledAt: null },
      data: { cancelledAt: new Date() },
    })
    .then((r) => r.count);
}

/**
 * The confirmation dialog's blast radius: the apps bound to the
 * provider's ref in their effective manifests, the not-yet-invalidated
 * connection count, and the still-claimable pending-attempt count. Served by
 * `GET …/impact` and carried in the `confirmation_required` rejection, so the
 * review panel renders without a second fetch.
 */
async function providerImpact(prisma: PrismaClient, row: ProviderRow): Promise<ProviderImpact> {
  const [boundApps, connections, pendingAttempts] = await Promise.all([
    // The manifest binding is a ref (manifests never carry ids), so
    // the bound set is the apps whose capabilities JSON declares a
    // provider-bound origin with this ref. Containment against a one-element
    // candidate array matches any origin element carrying the provider key.
    prisma.$queryRaw<Array<{ id: string; slug: string; displayName: string }>>(
      Prisma.sql`SELECT id, "slug", "displayName"
        FROM apps
        WHERE capabilities->'fetch'->'origins' @> ${JSON.stringify([{ provider: row.ref }])}::jsonb
        ORDER BY "slug"`,
    ),
    prisma.userConnection.count({
      where: { providerId: row.id, env: row.env, status: { not: "invalidated" } },
    }),
    prisma.connectionConsentAttempt.count({
      where: {
        providerId: row.id,
        env: row.env,
        cancelledAt: null,
        expiresAt: { gt: new Date() },
      },
    }),
  ]);
  return ProviderImpactSchema.parse({
    providerId: row.id,
    ref: row.ref,
    env: row.env === "dev" ? "dev" : "prod",
    displayName: row.displayName,
    revision: row.revision,
    boundApps,
    connections,
    pendingAttempts,
  });
}

/**
 * The proof a given id was removed by THIS surface: the `provider.deleted`
 * audit event, written in the same transaction as the removal. Repeat
 * deletions are answered from it (`already_removed`), which is also what
 * keeps the answer id-scoped — a replacement provider recreated under the
 * same ref carries a new surrogate id and never matches.
 */
async function removedProviderEventExists(prisma: PrismaClient, id: string): Promise<boolean> {
  const event = await prisma.auditEvent.findFirst({
    where: {
      action: "provider.deleted",
      metadata: { path: ["providerId"], equals: id },
    },
    select: { id: true },
  });
  return event !== null;
}

/**
 * Connection-provider CRUD — the administrator's vendor OAuth registrations.
 * Admin-direct and audited
 * like global secrets; every route gates on
 * `requireAdmin`, including the management reads.
 *
 * **Metadata-only reads**: a client's credentials cross the API boundary only
 * on create and edit, sealed by the {@link SecretStore} onto the row
 * (the portal is the kv-connections Officer, egress opens),
 * and `toMetadata` maps every response through `ProviderMetadataSchema`,
 * whose shape structurally omits both material fields. There is no route that
 * reads them back.
 *
 * **Concurrency**: the edit CASes on the loaded `revision` and —
 * for an edit that supplies credentials — on the row's current sealed
 * material, the `rotateOrRelease` pattern: two concurrent rotations cannot
 * both land, and the loser's just-sealed material is released rather than
 * stranded live in the vault.
 *
 * **Sensitive edits and deletion**: a delta over
 * `SENSITIVE_PROVIDER_FIELDS` is refused with 409 `confirmation_required`
 * (carrying the impact payload) until the request carries the
 * `CONFIRM_INVALIDATION_FIELD` acknowledgement; with it — and for every
 * acknowledged deletion — the revision bump, the connection invalidations
 * (status + the retirement-ledger mark in one UPDATE), the
 * pending-attempt kills, and the removal all commit as **one transaction**.
 * The vault is never inside that boundary:
 * credentials are sealed before it and released after it, so an interrupted
 * mutation leaves revision, connections, and attempts exactly as before
 * and strands nothing.
 *
 * **Import and export**: the export is a credential-free read of one
 * provider's editable configuration against the shared document schema — a
 * failed or drifted read is an export failure, never a partial file, and
 * repeating it changes nothing. Import applies one document with an explicit
 * mode: create (credentials required — they are never imported) rides
 * {@link sealAndCreateProvider}, the form's sealed, audited create path;
 * update names the administrator-selected target by id and rides
 * {@link applyProviderUpdate}, the form's PUT path — validation, the revision
 * CAS, the confirmation gate, and the invalidation transaction included — so
 * an imported sensitive edit and a form edit are indistinguishable in effect.
 * The preview parses and proposes without applying; a name collision never
 * selects a target.
 */
export async function providerRoutes(app: FastifyInstance): Promise<void> {
  /**
   * Provider bodies reject with **422**, not the portal's generic zod-path
   * 400: the SPA's
   * edit form renders the issues inline on the inputs
   * (field-level errors).
   */
  const parseBody = <S extends z.ZodType>(schema: S, body: unknown): z.output<S> => {
    const result = schema.safeParse(body);
    if (!result.success) {
      throw new AppError(
        "validation_failed",
        "provider request validation failed",
        result.error.issues,
        422,
      );
    }
    return result.data;
  };

  /**
   * The import preview's parse rejects with **400**, not the module's
   * 422 — its job is telling the SPA a picked file is not a provider
   * export, a request-shape mistake, while the apply route below keeps the
   * create/PUT convention (422, field errors render on form inputs). The zod
   * issues ride `details` either way.
   */
  const parsePreviewBody = <S extends z.ZodType>(schema: S, body: unknown): z.output<S> => {
    const result = schema.safeParse(body);
    if (!result.success) {
      throw new AppError(
        "validation_failed",
        "import preview request is malformed",
        result.error.issues,
        400,
      );
    }
    return result.data;
  };

  /**
   * The params of a route whose body takes the 422 path above. `parseRequest`
   * would reject the body with the generic 400, so it reads the params alone.
   */
  const idParam = (
    contract: typeof portal.updateProvider | typeof portal.deleteProvider,
    req: FastifyRequest,
  ): string => parseRequest({ ...contract, body: undefined }, req).params.id;

  // Custody must be configured (a KEK in dev / Key Vault in prod) to seal.
  const store = (): SecretStore => {
    if (!app.secretStore) {
      throw new AppError("capability_unavailable", "secret store is not configured");
    }
    return app.secretStore;
  };

  const audit = (action: string, actor: string, metadata: object = {}) =>
    app.prisma.auditEvent.create({ data: { appId: null, actor, action, metadata } });

  /**
   * Map a row to its metadata — **constructed field-by-field, never spread**,
   * so the sealed material cannot ride into a payload even if the row grows a
   * column; the strict `ProviderMetadataSchema` parse then fails loudly if the
   * mapped shape and the wire contract ever drift.
   */
  const toMetadata = (row: ProviderRow): ProviderMetadata =>
    ProviderMetadataSchema.parse({
      id: row.id,
      ref: row.ref,
      kind: row.kind,
      displayName: row.displayName,
      authorizeEndpoint: row.authorizeEndpoint,
      tokenEndpoint: row.tokenEndpoint,
      requestedScopes: row.requestedScopes,
      apiOrigins: row.apiOrigins,
      tokenPlacement: row.tokenPlacement,
      clientAuthentication: row.clientAuthentication,
      env: row.env === "dev" ? "dev" : "prod",
      revision: row.revision,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    });

  /**
   * The export document, from the stored row — field-by-field like
   * `toMetadata`, never a spread, so a future credential column cannot ride
   * into the one artifact administrators move between deployments. A row that
   * fails the shared document schema is a data-integrity failure: reported as
   * an internal export failure (a failed read is never a
   * successful partial export), issues logged, never echoed.
   */
  const toExportDocument = (row: ProviderRow): ProviderExportDocument => {
    const parsed = ProviderExportDocumentSchema.safeParse({
      version: 1,
      provider: {
        ref: row.ref,
        kind: row.kind,
        displayName: row.displayName,
        authorizeEndpoint: row.authorizeEndpoint,
        tokenEndpoint: row.tokenEndpoint,
        requestedScopes: row.requestedScopes,
        apiOrigins: row.apiOrigins,
        tokenPlacement: row.tokenPlacement,
        clientAuthentication: row.clientAuthentication,
      },
    });
    if (!parsed.success) {
      app.log.error(
        {
          event: "provider.export_read_failed",
          providerId: row.id,
          ref: row.ref,
          issues: parsed.error.issues,
        },
        "stored provider configuration failed the export document schema",
      );
      throw new AppError(
        "internal",
        `provider "${row.ref}" could not be exported — its stored configuration is invalid`,
      );
    }
    return parsed.data;
  };

  type ReleaseReason = "create-rollback" | "edit-rollback" | "rotate" | "delete";
  type CredentialRelease = { material: string; field: "clientId" | "clientSecret" };

  /**
   * Release a superseded or rolled-back `material` — **non-throwing, but never
   * silent**, mirroring the secrets routes: a swallowed failure strands a live
   * kv-connections entry (ADR-0006), so it becomes an operator-visible
   * `provider.destroy_failed` audit event. The vault `ref` is recorded only
   * for `kv:` material; dev envelope ciphertext is never copied anywhere.
   */
  const release = async (
    material: string,
    ctx: {
      actor: string;
      ref: string;
      env: string;
      field: "clientId" | "clientSecret";
      reason: ReleaseReason;
    },
  ): Promise<void> => {
    try {
      await store().destroy(material);
    } catch (err) {
      const vaultRef = material.startsWith("kv:") ? material : undefined;
      app.log.error(
        { event: "provider.destroy_failed", err, ...ctx, vaultRef },
        "provider credential destroy failed — vault entry may be stranded",
      );
      await audit("provider.destroy_failed", ctx.actor, {
        ref: ctx.ref,
        env: ctx.env,
        field: ctx.field,
        reason: ctx.reason,
        ...(vaultRef ? { vaultRef } : {}),
      }).catch((auditErr: unknown) => {
        app.log.error(
          { event: "provider.audit_write_failed", err: auditErr },
          "could not record provider.destroy_failed",
        );
      });
    }
  };

  const releaseAll = async (
    credentials: CredentialRelease[],
    ctx: { actor: string; ref: string; env: string; reason: ReleaseReason },
  ): Promise<void> => {
    for (const { material, field } of credentials) {
      await release(material, { ...ctx, field });
    }
  };

  contractRoute(app, portal.listProviders, async (req) => {
    requireAdmin(req);
    const rows = await app.prisma.connectionProvider.findMany({
      orderBy: [{ env: "asc" }, { ref: "asc" }],
    });
    return responseBody(portal.listProviders, 200, {
      callbackUrl: connectionsCallbackUrl(),
      providers: rows.map(toMetadata),
    });
  });

  /**
   * The create path the form route and the import's create mode
   * share: seal both credentials, land the row, and on any failure release
   * what was sealed — nothing strands an unreferenced vault entry. The 409
   * maps the ref+env uniqueness violation, naming the conflict
   * (the duplicate class).
   */
  function validateCredential(method: string, secret: string | undefined, hasSecret = false) {
    if (method === "none" ? secret !== undefined : secret === undefined && !hasSecret) {
      throw new AppError(
        "validation_failed",
        method === "none"
          ? "Public clients must omit the client secret"
          : "Confidential clients require a client secret",
        undefined,
        422,
      );
    }
  }

  const sealAndCreateProvider = async (
    actor: Actor,
    body: ProviderCreateRequest,
  ): Promise<ProviderRow> => {
    // seal() writes to the vault before the row exists — same window as the
    // secrets routes, so anything that stops the row landing releases both
    // materials (no path strands an unreferenced vault entry).
    validateCredential(body.clientAuthentication, body.clientSecret);
    const clientIdMaterial = await store().seal(body.clientId);
    let clientSecretMaterial: string | null = null;
    let row: ProviderRow;
    try {
      if (body.clientSecret !== undefined)
        clientSecretMaterial = await store().seal(body.clientSecret);
      row = await app.prisma.connectionProvider.create({
        data: {
          ref: body.ref,
          kind: body.kind,
          displayName: body.displayName,
          authorizeEndpoint: body.authorizeEndpoint,
          tokenEndpoint: body.tokenEndpoint,
          requestedScopes: body.requestedScopes,
          apiOrigins: body.apiOrigins,
          tokenPlacement: body.tokenPlacement,
          env: body.env,
          clientIdMaterial,
          clientAuthentication: body.clientAuthentication,
          clientSecretMaterial,
        },
      });
    } catch (err) {
      await releaseAll(
        [
          { material: clientIdMaterial, field: "clientId" },
          ...(clientSecretMaterial === null
            ? []
            : [{ material: clientSecretMaterial, field: "clientSecret" as const }]),
        ],
        { actor: actor.sub, ref: body.ref, env: body.env, reason: "create-rollback" },
      );
      if (isUniqueViolation(err)) {
        throw new AppError(
          "conflict",
          `provider "${body.ref}" already exists in the ${body.env} environment`,
        );
      }
      throw err;
    }
    return row;
  };

  contractRoute(app, portal.createProvider, async (req, reply) => {
    const actor = requireAdmin(req);
    const body = parseBody(ProviderCreateRequestSchema, req.body);
    const row = await sealAndCreateProvider(actor, body);
    await audit("provider.created", actor.sub, { ref: body.ref, env: body.env, kind: body.kind });
    reply.status(201);
    return responseBody(portal.createProvider, 201, toMetadata(row));
  });

  contractRoute(app, portal.getProvider, async (req) => {
    requireAdmin(req);
    const { id } = parseRequest(portal.getProvider, req).params;
    const row = await app.prisma.connectionProvider.findUnique({ where: { id } });
    if (!row) throw new AppError("not_found", `provider "${id}" not found`);
    return responseBody(portal.getProvider, 200, toMetadata(row));
  });

  contractRoute(app, portal.exportProvider, async (req) => {
    const actor = requireAdmin(req);
    const { id } = parseRequest(portal.exportProvider, req).params;
    // The read is the export's failure surface: an unknown id
    // is a 404, a failed or drifted read a 5xx — never a successful partial
    // document the SPA could save as if it were the provider's configuration.
    const row = await app.prisma.connectionProvider.findUnique({ where: { id } });
    if (!row) throw new AppError("not_found", `provider "${id}" not found`);
    const document = toExportDocument(row);
    // A read-only mutation of nothing: repeating an export re-reads the same
    // configuration and changes it nowhere — the audit trail is the only
    // trace (bounded metadata; no endpoint URL, no material).
    await audit("provider.exported", actor.sub, {
      providerId: row.id,
      ref: row.ref,
      env: row.env,
      kind: row.kind,
    });
    return responseBody(portal.exportProvider, 200, document);
  });

  /**
   * The edit path the form route and the import's update mode share:
   * the sensitive-delta detection, the `confirmation_required` gate, the
   * sealed-credential CAS, the one all-or-nothing transaction, and the
   * releases. The audit action is the caller's — `provider.updated` for the
   * form, `provider.imported` for an import — with the same bounded metadata
   * plus the caller's extra. An imported update and a form edit are
   * indistinguishable in effect by construction: there is no second
   * implementation of any of these rules.
   */
  const applyProviderUpdate = async (
    actor: Actor,
    row: ProviderRow,
    body: ProviderUpdateRequest,
    auditEvent: {
      action: "provider.updated" | "provider.imported";
      extra?: Record<string, unknown>;
    },
  ): Promise<ProviderMetadata> => {
    const stored = parseStoredRow(row);
    const method = body.clientAuthentication ?? stored.clientAuthentication;
    validateCredential(method, body.clientSecret, stored.clientSecretMaterial !== null);
    const clearSecret = method === "none" && stored.clientSecretMaterial !== null;
    const delta = sensitiveDelta(stored, body);

    // The acknowledgement gate, BEFORE any custody work: a sensitive delta
    // submitted without the review panel's confirmation applies nothing and
    // must not even seal — the impact payload answers from stored state
    // alone. Display-name changes and secret rotations never reach this
    // (they are not on SENSITIVE_PROVIDER_FIELDS).
    if (delta.length > 0 && body.confirmInvalidation !== true) {
      throw new AppError(
        "confirmation_required",
        `editing ${delta.join(", ")} of provider "${row.ref}" invalidates its ` +
          `existing user connections and pending consent attempts, and affected ` +
          `apps need approval again — confirm to apply`,
        ConfirmationRequiredDetailsSchema.parse({
          impact: await providerImpact(app.prisma, row),
          sensitiveFields: delta,
        }),
      );
    }

    const secretRotated = body.clientSecret !== undefined;
    const clientIdentityChanged = body.clientId !== undefined;
    // Seal any supplied credential before the CAS: a lost race must release
    // what was sealed, and a won race swaps the row to material that already
    // exists. Absent means keep — the stored material is never read back, so
    // "blank" is the only way an edit form says "unchanged". Sealing (a vault
    // write) happens OUTSIDE the transaction below — the all-or-nothing
    // boundary never spans the vault.
    const clientIdMaterial = body.clientId === undefined ? null : await store().seal(body.clientId);
    const clientSecretMaterial = await (async () => {
      try {
        return body.clientSecret === undefined ? null : await store().seal(body.clientSecret);
      } catch (error) {
        if (clientIdMaterial !== null)
          await release(clientIdMaterial, {
            actor: actor.sub,
            ref: row.ref,
            env: row.env,
            field: "clientId",
            reason: "edit-rollback",
          });
        throw error;
      }
    })();
    const supplied: CredentialRelease[] = [
      ...(clientIdMaterial !== null
        ? [{ material: clientIdMaterial, field: "clientId" as const }]
        : []),
      ...(clientSecretMaterial !== null
        ? [{ material: clientSecretMaterial, field: "clientSecret" as const }]
        : []),
    ];

    // The mutation itself, all-or-nothing: the CAS'd settings write — with the revision bump when
    // the delta is sensitive — plus the connection and attempt
    // invalidations, in one transaction. An interrupted edit leaves
    // revision, connections, and attempts exactly as before, and nothing
    // intermediate is observable.
    let updated: ProviderRow;
    let invalidatedConnections = 0;
    let killedAttempts = 0;
    try {
      const applied = await app.prisma.$transaction(async (tx) => {
        // The CAS: the loaded revision, plus — for each supplied credential —
        // the row's current material, so two concurrent rotations arbitrate
        // even though neither advances the revision (the `rotateOrRelease`
        // pattern; without it, both land and the loser's sealed material is
        // stranded).
        const { count } = await tx.connectionProvider.updateMany({
          where: {
            id: row.id,
            revision: body.revision,
            ...(clientIdMaterial !== null ? { clientIdMaterial: row.clientIdMaterial } : {}),
            ...(clientSecretMaterial !== null || clearSecret
              ? { clientSecretMaterial: row.clientSecretMaterial }
              : {}),
          },
          data: {
            displayName: body.displayName,
            authorizeEndpoint: body.authorizeEndpoint,
            tokenEndpoint: body.tokenEndpoint,
            requestedScopes: body.requestedScopes,
            apiOrigins: body.apiOrigins,
            tokenPlacement: body.tokenPlacement,
            ...(clientIdMaterial !== null ? { clientIdMaterial } : {}),
            clientAuthentication: method,
            ...(clientSecretMaterial !== null || clearSecret ? { clientSecretMaterial } : {}),
            // Only a sensitive mutation advances the revision —
            // the bump IS the binding block:
            // isProviderBindingEffective turns false for every stamp filed
            // against the old revision, which is what the manifest read's
            // reapproval-needed badge and the consult's not_available
            // outcome report. No separate blocked-state storage exists.
            ...(delta.length > 0 ? { revision: { increment: 1 } } : {}),
          },
        });
        if (count === 0) throw new CasLost();

        if (delta.length > 0) {
          invalidatedConnections = await invalidateConnections(tx, row);
          killedAttempts = await killPendingAttempts(tx, row);
        }

        return tx.connectionProvider.findUniqueOrThrow({ where: { id: row.id } });
      });
      updated = applied;
    } catch (err) {
      // Every failure path releases what was sealed — nothing referenced the
      // new materials, so no path strands them (the create/CAS-loss
      // discipline, widened to the whole transaction).
      await releaseAll(supplied, {
        actor: actor.sub,
        ref: row.ref,
        env: row.env,
        reason: "edit-rollback",
      });
      if (err instanceof CasLost) {
        throw new AppError(
          "conflict",
          `provider "${row.ref}" changed since it was loaded — reload the current settings, review them, and confirm again`,
        );
      }
      throw err;
    }

    // Post-commit: the swapped-out materials are unreferenced now — release
    // the old, like a secret rotation. The identity half is sealed too, so a
    // client-id change retires its material the same way.
    if (clientIdentityChanged) {
      await release(row.clientIdMaterial, {
        actor: actor.sub,
        ref: row.ref,
        env: row.env,
        field: "clientId",
        reason: "rotate",
      });
    }
    if ((secretRotated || clearSecret) && row.clientSecretMaterial !== null) {
      await release(row.clientSecretMaterial, {
        actor: actor.sub,
        ref: row.ref,
        env: row.env,
        field: "clientSecret",
        reason: "rotate",
      });
    }

    await audit(auditEvent.action, actor.sub, {
      ref: row.ref,
      env: row.env,
      secretRotated,
      clientIdentityChanged,
      sensitive: delta.length > 0,
      ...(delta.length > 0
        ? { sensitiveFields: delta, invalidatedConnections, killedAttempts }
        : {}),
      ...(auditEvent.extra ?? {}),
    });
    return toMetadata(updated);
  };

  contractRoute(app, portal.updateProvider, async (req) => {
    const actor = requireAdmin(req);
    const id = idParam(portal.updateProvider, req);
    const body = parseBody(ProviderUpdateRequestSchema, req.body);
    const row = await app.prisma.connectionProvider.findUnique({ where: { id } });
    if (!row) throw new AppError("not_found", `provider "${id}" not found`);
    return responseBody(
      portal.updateProvider,
      200,
      await applyProviderUpdate(actor, row, body, { action: "provider.updated" }),
    );
  });

  contractRoute(app, portal.previewProviderImport, async (req) => {
    requireAdmin(req);
    const body = parsePreviewBody(ProviderImportPreviewRequestSchema, req.body);
    const imported = body.document.provider;
    // The cross-field consistency the request schema deliberately leaves to
    // the route (see the schema's docblock) — one readable 400 per mistake.
    const malformed = (message: string) =>
      new AppError("validation_failed", message, undefined, 400);
    if (body.mode === undefined) {
      if (body.env !== undefined || body.targetId !== undefined) {
        throw malformed("a preview without a mode proposes nothing — drop env and targetId");
      }
      // The file-picker's validate-only call: the document parsed against the
      // shared schema — no mode chosen, nothing proposed yet.
      return responseBody(portal.previewProviderImport, 200, { mode: null, provider: imported });
    }
    if (body.mode === "create") {
      if (body.env === undefined) {
        throw malformed(
          "a create-mode preview names the environment the provider would be created in",
        );
      }
      if (body.targetId !== undefined) {
        throw malformed("a create-mode proposal targets nothing — drop targetId");
      }
      // The collision preview: an existing ref+env
      // row is surfaced here, before apply — a collision never becomes an
      // implicit update; the administrator switches modes or environments.
      const existing = await app.prisma.connectionProvider.findUnique({
        where: { ref_env: { ref: imported.ref, env: body.env } },
      });
      return responseBody(portal.previewProviderImport, 200, {
        mode: "create",
        env: body.env,
        provider: imported,
        collision: existing
          ? {
              providerId: existing.id,
              ref: existing.ref,
              env: existing.env === "dev" ? "dev" : "prod",
            }
          : null,
      });
    }
    if (body.targetId === undefined) {
      throw malformed(
        "an update-mode preview names its target provider explicitly — a name collision never selects one",
      );
    }
    if (body.env !== undefined) {
      throw malformed("an update applies to the target's own environment — drop env");
    }
    const row = await app.prisma.connectionProvider.findUnique({
      where: { id: body.targetId },
    });
    if (!row) throw new AppError("not_found", `provider "${body.targetId}" not found`);
    const stored = parseStoredRow(row);
    return responseBody(portal.previewProviderImport, 200, {
      mode: "update",
      target: {
        providerId: row.id,
        ref: row.ref,
        env: row.env === "dev" ? "dev" : "prod",
        displayName: row.displayName,
        revision: row.revision,
      },
      diff: previewDiff(stored, imported),
      // The same comparison the apply path's confirmation gate runs — the
      // panel's sensitive-field list can never disagree with the 409.
      sensitiveFields: sensitiveDelta(stored, importUpdateRequest(imported, row.revision)),
    });
  });

  contractRoute(app, portal.importProvider, async (req, reply) => {
    const actor = requireAdmin(req);
    const body = parseBody(ProviderImportRequestSchema, req.body);
    if (body.mode === "create") {
      // The document supplies the configuration, the request the partition and
      // the required credentials — the only place credential input is accepted
      // on this surface.
      const row = await sealAndCreateProvider(actor, {
        ...body.document.provider,
        env: body.env,
        clientId: body.clientId,
        clientSecret: body.clientSecret,
      });
      await audit("provider.imported", actor.sub, {
        mode: "create",
        ref: row.ref,
        env: row.env,
        kind: row.kind,
      });
      reply.status(201);
      return responseBody(portal.importProvider, 201, {
        outcome: "created",
        provider: toMetadata(row),
      });
    }
    const row = await app.prisma.connectionProvider.findUnique({
      where: { id: body.targetId },
    });
    if (!row) throw new AppError("not_found", `provider "${body.targetId}" not found`);
    const confirm = body[CONFIRM_INVALIDATION_FIELD];
    const provider = await applyProviderUpdate(
      actor,
      row,
      importUpdateRequest(body.document.provider, body.revision, {
        ...(body.clientId !== undefined ? { clientId: body.clientId } : {}),
        ...(body.clientSecret !== undefined ? { clientSecret: body.clientSecret } : {}),
        ...(confirm !== undefined ? { confirmInvalidation: confirm } : {}),
      }),
      { action: "provider.imported", extra: { mode: "update", providerId: row.id } },
    );
    return responseBody(portal.importProvider, 200, { outcome: "updated", provider });
  });

  contractRoute(app, portal.getProviderImpact, async (req) => {
    requireAdmin(req);
    const { id } = parseRequest(portal.getProviderImpact, req).params;
    const row = await app.prisma.connectionProvider.findUnique({ where: { id } });
    if (!row) throw new AppError("not_found", `provider "${id}" not found`);
    return responseBody(portal.getProviderImpact, 200, await providerImpact(app.prisma, row));
  });

  contractRoute(app, portal.deleteProvider, async (req) => {
    const actor = requireAdmin(req);
    const id = idParam(portal.deleteProvider, req);
    // An absent body parses as no acknowledgement — deletion's confirmation
    // is never optional, and the 409 below is the outcome that teaches it.
    const body = parseBody(ProviderDeleteRequestSchema, req.body ?? {});
    const row = await app.prisma.connectionProvider.findUnique({ where: { id } });
    if (!row) {
      // Distinguishable repeat: the id this call names was
      // removed here — answered from the audit event, never from a ref
      // match, so a replacement provider recreated under the same ref (a new
      // surrogate id) is untouched by an old id's repeat deletion.
      if (await removedProviderEventExists(app.prisma, id)) {
        return responseBody(portal.deleteProvider, 200, { outcome: "already_removed" });
      }
      throw new AppError("not_found", `provider "${id}" not found`);
    }

    if (body[CONFIRM_INVALIDATION_FIELD] !== true) {
      throw new AppError(
        "confirmation_required",
        `deleting provider "${row.ref}" invalidates its existing user connections ` +
          `and pending consent attempts, and affected apps need approval again — confirm to delete`,
        ConfirmationRequiredDetailsSchema.parse({
          impact: await providerImpact(app.prisma, row),
        }),
      );
    }

    const boundApps = (await providerImpact(app.prisma, row)).boundApps.length;
    await app.prisma.$transaction(async (tx) => {
      // The invalidations, the removal, and the audit row: one transaction,
      // all-or-nothing. The audit row is what a repeat
      // deletion is answered from, so it commits with the removal or not at
      // all.
      const invalidatedConnections = await invalidateConnections(tx, row);
      const killedAttempts = await killPendingAttempts(tx, row);
      const { count } = await tx.connectionProvider.deleteMany({ where: { id: row.id } });
      if (count === 0) {
        // A concurrent removal won; roll everything back — the loser answers
        // from the audit event on its next call.
        throw new CasLost();
      }
      await tx.auditEvent.create({
        data: {
          appId: null,
          actor: actor.sub,
          action: "provider.deleted",
          // Bounded metadata: refs,
          // env, ids, and counts — never a credential, sealed material, or
          // endpoint URL.
          metadata: {
            ref: row.ref,
            env: row.env,
            providerId: row.id,
            boundApps,
            connections: invalidatedConnections,
            pendingAttempts: killedAttempts,
          },
        },
      });
    });

    // The row is gone — its sealed credentials are unreferenced. Released
    // OUTSIDE the transaction (the vault is never inside the
    // all-or-nothing boundary); a failed destroy is reported as
    // provider.destroy_failed and never un-deletes the row.
    await releaseAll(
      [
        { material: row.clientIdMaterial, field: "clientId" },
        ...(row.clientSecretMaterial === null
          ? []
          : [{ material: row.clientSecretMaterial, field: "clientSecret" as const }]),
      ],
      { actor: actor.sub, ref: row.ref, env: row.env, reason: "delete" },
    );
    return responseBody(portal.deleteProvider, 200, { outcome: "deleted" });
  });
}
