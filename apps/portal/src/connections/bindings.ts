import {
  secretBindingStatuses,
  hasPendingSecretDelta,
  pendingSecretRequests,
} from "./secretBindings.js";
import { z } from "zod";
import {
  DeltaSchema,
  fetchOriginKey,
  isProviderBindingEffective,
  parseFetchOriginKey,
  type AppManifest,
  type Capabilities,
  type ProviderBindingStatus,
  type ProviderStamp,
} from "@azx-pbc/shared";
import type { PrismaClient } from "../db/client.js";

/**
 * Per-binding effectiveness on the manifest read — the data
 * behind the SPA's Reapproval-needed badge. A stored manifest declaring a
 * provider binding that is no longer effective (the provider was deleted, or
 * a sensitive edit stale-dated the filing stamp) reports `effective: false`
 * here; the owner resubmits by saving the manifest again — which, since the
 * re-stamp amendment, mechanically files the recovery: the write-gate
 * re-elevates a stale binding on any save that still requests it
 * (`approvals/service.ts`).
 *
 * The comparison is {@link isProviderBindingEffective} — the one
 * definition, consumed exactly as the consent consult consumes it
 * (`connections/consent.ts`): collect the provider stamps the app's APPROVED
 * requests filed for the bound ref, and call the binding effective when any
 * current row under that ref still matches a filed stamp. A binding is
 * env-agnostic on the manifest (it resolves in the caller's tier at call
 * time), so the read asks the same question per row rather than per tier.
 *
 * The result attaches to the manifest payload as `providerBindings`, computed
 * at serve time — never stored, and omitted entirely when the manifest
 * declares no provider binding, so every binding-free payload keeps its
 * original shape.
 */

/**
 * The provider stamps an approved request filed for provider-bound origin
 * adds under one ref. A malformed deltas record parses as no stamps — a
 * broken approval row must report the binding ineffective (fail closed),
 * never grant a badge-less read off an unreadable grant.
 */
function stampsFor(deltas: unknown, ref: string): ProviderStamp[] {
  const parsed = z.array(DeltaSchema).safeParse(deltas);
  if (!parsed.success) return [];
  const out: ProviderStamp[] = [];
  for (const d of parsed.data) {
    if (typeof d.to !== "string" || !d.path.startsWith("fetch.origins[+")) continue;
    if (parseFetchOriginKey(d.to).provider !== ref) continue;
    for (const stamp of d.providerStamps ?? []) {
      if (stamp.ref === ref) out.push(stamp);
    }
  }
  return out;
}

/**
 * Compute `providerBindings` for a manifest's capabilities and attach it —
 * the single serve-time wrapper both manifest reads (the GET route and the
 * write-gate's PUT response) go through, so the badge cannot disagree between
 * them.
 */
export async function manifestWithBindings(
  prisma: PrismaClient,
  appId: string,
  manifest: AppManifest,
): Promise<AppManifest> {
  const bindings = await providerBindingStatuses(prisma, appId, manifest.capabilities);
  // Omitted when the manifest declares no provider binding, so every
  // binding-free manifest response keeps its exact original shape.
  const secretBindings = await secretBindingStatuses(prisma, appId, manifest.capabilities);
  const pending = secretBindings.some((b) => !b.missing && !b.effective)
    ? await pendingSecretRequests(prisma, appId, manifest.capabilities, manifest.visibility)
    : [];
  return {
    ...manifest,
    ...(secretBindings.length
      ? {
          secretBindings: secretBindings.map(({ stamps, ...binding }) => {
            const path = `fetch.origins[+${fetchOriginKey({ origin: binding.origin, connection: binding.name })}]`;
            const request =
              !binding.effective &&
              !binding.missing &&
              pending.find((r) => hasPendingSecretDelta(r, path, stamps));
            return { ...binding, ...(request ? { pending: request.id } : {}) };
          }),
        }
      : {}),
    ...(bindings.length > 0 ? { providerBindings: bindings } : {}),
  };
}

/**
 * Per-binding effectiveness for one capabilities blob — exported because the
 * write-gate's re-stamp rule asks the SAME question of
 * the REQUESTED capabilities on every manifest PUT: a provider-bound origin
 * whose approved stamps are all stale re-elevates on resubmit, which is the
 * only recovery path the sensitive-edit invalidation leaves open. The client
 * is narrowed to the two delegates the reads need so a transaction client
 * (the write-gate calls this inside its own transaction, against the state
 * that transaction just read) satisfies the same signature.
 */
export async function providerBindingStatuses(
  prisma: Pick<PrismaClient, "connectionProvider" | "approvalRequest">,
  appId: string,
  capabilities: Capabilities,
): Promise<ProviderBindingStatus[]> {
  const bound = (capabilities.fetch?.origins ?? []).filter((o) => o.provider !== undefined);
  if (bound.length === 0) return [];
  const refs = [...new Set(bound.map((o) => o.provider as string))];

  const [rows, approved] = await Promise.all([
    prisma.connectionProvider.findMany({ where: { ref: { in: refs } } }),
    prisma.approvalRequest.findMany({
      where: { appId, status: "approved" },
      select: { deltas: true },
    }),
  ]);
  const stampsByRef = new Map<string, ProviderStamp[]>();
  for (const row of approved) {
    for (const ref of refs) {
      const stamps = stampsFor(row.deltas, ref);
      if (stamps.length === 0) continue;
      const list = stampsByRef.get(ref) ?? [];
      list.push(...stamps);
      stampsByRef.set(ref, list);
    }
  }

  return bound.map((o) => {
    const ref = o.provider as string;
    const effective = rows.some(
      (row) =>
        row.ref === ref &&
        (stampsByRef.get(ref) ?? []).some((stamp) =>
          isProviderBindingEffective(stamp, { id: row.id, ref: row.ref, revision: row.revision }),
        ),
    );
    return { origin: o.origin, ref, effective };
  });
}
