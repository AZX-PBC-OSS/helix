import { isDeepStrictEqual } from "node:util";
import {
  StoredInjectionRecipeSchema,
  SecretStampSchema,
  DeltaSchema,
  isProviderBindingEffective,
  snapshotConflicts,
  type VisibilityState,
  fetchOriginKey,
  parseFetchOriginKey,
  type Capabilities,
  type Delta,
  type SecretStamp,
} from "@azx-pbc/shared";
import type { PrismaClient } from "../db/client.js";
import { AppError } from "../plugins/errors.js";

type Db = Pick<PrismaClient, "appSecret" | "secretConnectionBinding">;

export async function effectiveSecrets(
  db: Pick<PrismaClient, "appSecret">,
  appId: string,
  name: string,
) {
  const rows = await db.appSecret.findMany({
    select: { id: true, injection: true, env: true, scope: true },
    where: {
      name,
      OR: [
        { scope: "app", appId },
        { scope: "global", grants: { some: { appId } } },
      ],
    },
  });
  return (["prod", "dev"] as const).flatMap((env) => {
    const candidates = rows.filter((r) => r.env === env);
    const row = candidates.find((r) => r.scope === "app") ?? candidates[0];
    return row ? [{ ...row, env }] : [];
  });
}

async function readSecretStamps(db: Pick<PrismaClient, "appSecret">, appId: string, name: string) {
  const stamps: SecretStamp[] = [];
  for (const row of await effectiveSecrets(db, appId, name)) {
    const recipe = StoredInjectionRecipeSchema.safeParse(row.injection);
    if (!recipe.success) return null;
    stamps.push({ name, env: row.env, secretId: row.id, injection: recipe.data });
  }
  return stamps;
}

async function resolvedSecretStamps(db: Db, appId: string, name: string) {
  const stamps = await readSecretStamps(db, appId, name);
  if (!stamps) throw new AppError("validation_failed", "connection recipe is unreadable");
  return stamps;
}

export async function stampSecretDeltas(db: Db, appId: string, deltas: Delta[]): Promise<Delta[]> {
  return Promise.all(
    deltas.map(async (d) => {
      if (!d.path.startsWith("fetch.origins[+") || typeof d.to !== "string") return d;
      const name = parseFetchOriginKey(d.to).connection;
      if (!name) return d;
      const secretStamps = await resolvedSecretStamps(db, appId, name);
      if (!secretStamps.length)
        throw new AppError(
          "validation_failed",
          "Create the connection secret or grant it to this app before requesting approval",
        );
      return { ...d, secretStamps };
    }),
  );
}

// Match the edge projection: the last entry for a canonical origin is effective.
export function effectiveFetchOrigins(origins: NonNullable<Capabilities["fetch"]>["origins"]) {
  return new Map(origins.map((entry) => [new URL(entry.origin).origin, entry]));
}

export async function pruneSecretBindings(db: Db, appId: string, caps: Capabilities) {
  const keep = [...effectiveFetchOrigins(caps.fetch?.origins ?? [])].flatMap(([origin, entry]) =>
    entry.connection ? [{ origin, name: entry.connection }] : [],
  );
  await db.secretConnectionBinding.deleteMany({
    where: { appId, ...(keep.length ? { NOT: { OR: keep } } : {}) },
  });
}

export async function secretBindingStatuses(db: Db, appId: string, caps: Capabilities) {
  return Promise.all(
    [...effectiveFetchOrigins(caps.fetch?.origins ?? []).values()]
      .filter((o) => o.connection)
      .map(async (o) => {
        const name = o.connection!;
        const [stamps, bindings] = await Promise.all([
          resolvedSecretStamps(db, appId, name),
          db.secretConnectionBinding.findMany({
            where: { appId, origin: new URL(o.origin).origin, name },
          }),
        ]);
        const effective =
          stamps.length > 0 &&
          stamps.every((s) => bindings.some((b) => b.env === s.env && b.secretId === s.secretId));
        return {
          origin: o.origin,
          name,
          effective,
          missing: stamps.length === 0,
          stamps,
          serviceAccount: stamps.some((s) => s.injection.kind === "oauth-service-account"),
        };
      }),
  );
}

// A request with a stale policy snapshot will bounce at decision time and cannot
// stand in for a new filing, even when its secret identities still match.
export async function pendingSecretRequests(
  db: Pick<PrismaClient, "approvalRequest" | "connectionProvider" | "appSecret">,
  appId: string,
  effective: Capabilities,
  visibility: VisibilityState,
) {
  const rows = await db.approvalRequest.findMany({
    where: { appId, status: "pending" },
    select: { id: true, deltas: true, baseSnapshot: true },
    orderBy: { createdAt: "asc" },
  });
  const candidates = rows.flatMap((row) => {
    if (snapshotConflicts(row.baseSnapshot, effective, visibility)) return [];
    const parsed = DeltaSchema.array().safeParse(row.deltas);
    return parsed.success && parsed.data.some((d) => d.secretStamps?.length)
      ? [{ id: row.id, deltas: parsed.data }]
      : [];
  });
  // The admin decides a whole request at once. A stale sibling credential
  // makes all its deltas ineligible for reuse, including a still-current one.
  const deltas = candidates.flatMap((request) => request.deltas);
  const names = new Set(deltas.flatMap((d) => d.secretStamps?.map((s) => s.name) ?? []));
  const current = new Map(
    await Promise.all(
      [...names].map(async (name) => [name, await readSecretStamps(db, appId, name)] as const),
    ),
  );
  const providers = deltas.flatMap((d) => d.providerStamps ?? []);
  const providerRows = providers.length
    ? await db.connectionProvider.findMany({
        where: { id: { in: providers.map((s) => s.providerId) } },
        select: { id: true, ref: true, revision: true },
      })
    : [];
  const byId = new Map(providerRows.map((row) => [row.id, row]));
  return candidates.filter((request) =>
    request.deltas.every((d) => {
      if (d.publicApp !== undefined && d.publicApp !== (visibility.mode === "public")) return false;
      if (d.providerStamps?.some((s) => !isProviderBindingEffective(s, byId.get(s.providerId))))
        return false;
      if (!d.path.startsWith("fetch.origins[+") || typeof d.to !== "string") return true;
      const { connection } = parseFetchOriginKey(d.to);
      if (!connection) return true;
      return !!d.secretStamps?.length && isDeepStrictEqual(d.secretStamps, current.get(connection));
    }),
  );
}

export function hasPendingSecretDelta(
  request: { deltas: Delta[] },
  path: string,
  stamps: SecretStamp[],
) {
  return request.deltas.some((d) => d.path === path && isDeepStrictEqual(d.secretStamps, stamps));
}

export async function restampSecretBindings(
  db: Db,
  appId: string,
  caps: Capabilities,
  deltas: Delta[],
): Promise<Delta[]> {
  const statuses = await secretBindingStatuses(db, appId, caps);
  return statuses
    .filter((s) => !s.effective && !s.missing)
    .flatMap((s) => {
      const key = fetchOriginKey({ origin: s.origin, connection: s.name });
      const path = `fetch.origins[+${key}]`;
      return deltas.some((d) => d.path === path) ? [] : [{ path, to: key, risk: "high" as const }];
    });
}

/** Recheck inside the approval transaction, then publish the identities egress may spend. */
export async function approveSecretBindings(db: Db, appId: string, deltas: Delta[]): Promise<void> {
  for (const d of deltas) {
    if (!d.path.startsWith("fetch.origins[+") || typeof d.to !== "string") continue;
    const binding = parseFetchOriginKey(d.to);
    if (!binding.connection) continue;
    const current = await resolvedSecretStamps(db, appId, binding.connection);
    const stamps = (d.secretStamps ?? []).map((s) => SecretStampSchema.parse(s));
    if (!stamps.length || !isDeepStrictEqual(stamps, current)) {
      throw new AppError("conflict", "the connection changed after filing; resubmit the manifest");
    }
    for (const s of stamps) {
      const key = { appId, origin: new URL(binding.origin).origin, name: s.name, env: s.env };
      await db.secretConnectionBinding.upsert({
        where: { appId_origin_name_env: key },
        create: { ...key, secretId: s.secretId },
        update: { secretId: s.secretId },
      });
    }
  }
}
