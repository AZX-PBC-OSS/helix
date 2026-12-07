import { FetchCapabilitySchema, StoredInjectionRecipeSchema } from "@azx-pbc/shared";
import type { PrismaClient } from "../db/client.js";
import { effectiveFetchOrigins, effectiveSecrets } from "./secretBindings.js";

type Decision = {
  app: string;
  origin?: string;
  name?: string;
  env?: string;
  outcome: "carry_forward" | "approved" | "review" | "remove";
};

export async function destinationCutover(db: PrismaClient, apply: boolean) {
  return db.$transaction(
    async (tx) => {
      if (apply) {
        // Concurrent claims can fail serialization. Retrying after a committed cutover is a no-op.
        if (!(await tx.credentialDestinationCutover.deleteMany({ where: { version: 1 } })).count)
          return [];
      } else if (!(await tx.credentialDestinationCutover.count({ where: { version: 1 } })))
        return [];

      const decisions: Decision[] = [];
      const apps = await tx.app.findMany({
        select: { id: true, slug: true, archivedAt: true, capabilities: true },
      });
      for (const app of apps) {
        const raw = app.capabilities;
        const fetch =
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? FetchCapabilitySchema.safeParse(raw.fetch === undefined ? {} : raw.fetch)
            : null;
        if (!fetch?.success) {
          if (apply)
            throw new Error(`Invalid fetch manifest for ${app.slug}. Repair it before cutover.`);
          decisions.push({ app: app.slug, outcome: "review" });
          continue;
        }
        const origins = effectiveFetchOrigins(fetch.data.origins);
        const existing = await tx.secretConnectionBinding.findMany({ where: { appId: app.id } });
        for (const { origin, name, env } of existing) {
          if (origins.get(origin)?.connection === name) continue;
          decisions.push({ app: app.slug, origin, name, env, outcome: "remove" });
          if (apply)
            await tx.secretConnectionBinding.delete({
              where: { appId_origin_name_env: { appId: app.id, origin, name, env } },
            });
        }
        for (const [origin, { connection: name }] of origins) {
          if (!name) continue;
          const secrets = await effectiveSecrets(tx, app.id, name);
          if (!secrets.length) decisions.push({ app: app.slug, origin, name, outcome: "review" });
          for (const secret of secrets) {
            const { env, id: secretId } = secret;
            const recipe = StoredInjectionRecipeSchema.safeParse(secret.injection);
            const bound = existing.find(
              (b) => b.origin === origin && b.name === name && b.env === env,
            );
            let outcome: Decision["outcome"];
            if (!recipe.success) outcome = "review";
            else if (bound?.secretId === secretId) outcome = "approved";
            else if (bound || app.archivedAt || recipe.data.kind === "oauth-service-account")
              outcome = "review";
            else outcome = "carry_forward";
            decisions.push({ app: app.slug, origin, name, env, outcome });
            if (apply && outcome === "carry_forward")
              await tx.secretConnectionBinding.create({
                data: { appId: app.id, origin, name, env, secretId },
              });
          }
        }
      }
      return decisions;
    },
    { isolationLevel: "Serializable", timeout: 300_000 },
  );
}
