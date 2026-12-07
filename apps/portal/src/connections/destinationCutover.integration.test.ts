import { it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { createPrismaClient } from "../db/client.js";
import { createScratchPortalDatabase } from "../test/scratchPortalDatabase.js";
import { destinationCutover } from "./destinationCutover.js";

it("previews current use, preserves conflicting identity pins and consumes grandfathering once", async () => {
  const scratch = await createScratchPortalDatabase("helix_destinations");
  const db = createPrismaClient(scratch.url);
  try {
    const app = await db.app.create({
      data: {
        visibilityMode: "internal",
        slug: "legacy",
        displayName: "Legacy",
        capabilities: {
          fetch: {
            origins: [
              { origin: "https://API.example:443/", connection: "shared" },
              { origin: "https://stale.example", connection: "shared" },
              { origin: "https://also.example", connection: "missing" },
            ],
          },
        },
      },
    });
    const secret = await db.appSecret.create({
      data: {
        scope: "global",
        env: "prod",
        name: "shared",
        injection: { kind: "header-bearer" },
        material: "unused",
        createdBy: "fixture",
      },
    });
    await db.appSecretGrant.create({
      data: { appId: app.id, secretId: secret.id, grantedBy: "fixture" },
    });
    await db.secretConnectionBinding.createMany({
      data: ["https://stale.example", "https://withdrawn.example"].map((origin) => ({
        appId: app.id,
        origin,
        name: "shared",
        env: "prod",
        secretId: randomUUID(),
      })),
    });
    // The migration leaves fresh installs closed. Model an existing installation.
    expect(await destinationCutover(db, true)).toEqual([]);
    await db.credentialDestinationCutover.create({ data: { version: 1 } });
    const preview = await destinationCutover(db, false);
    expect(preview).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ origin: "https://api.example", outcome: "carry_forward" }),
        expect.objectContaining({ origin: "https://stale.example", outcome: "review" }),
        expect.objectContaining({ origin: "https://also.example", outcome: "review" }),
        expect.objectContaining({ origin: "https://withdrawn.example", outcome: "remove" }),
      ]),
    );
    expect(await db.secretConnectionBinding.count()).toBe(2);
    const malformed = await db.app.create({
      data: {
        visibilityMode: "internal",
        slug: "malformed",
        displayName: "Malformed",
        capabilities: { fetch: { origins: "bad" } },
      },
    });
    const pin = await db.secretConnectionBinding.create({
      data: {
        appId: malformed.id,
        origin: "https://kept.example",
        name: "shared",
        env: "prod",
        secretId: secret.id,
      },
    });
    expect((await destinationCutover(db, false)).filter((d) => d.app === "malformed")).toEqual([
      { app: "malformed", outcome: "review" },
    ]);
    await expect(destinationCutover(db, true)).rejects.toThrow(/malformed/);
    expect(await db.secretConnectionBinding.count({ where: pin })).toBe(1);
    expect(await db.credentialDestinationCutover.count()).toBe(1);
    await db.app.delete({ where: { id: malformed.id } });
    expect(await destinationCutover(db, true)).toEqual(preview);
    const pins = await db.secretConnectionBinding.findMany({ orderBy: { origin: "asc" } });
    expect(pins.map((b) => b.origin)).toEqual(["https://api.example", "https://stale.example"]);
    expect(pins[0]?.secretId).toBe(secret.id);
    await db.secretConnectionBinding.deleteMany();
    expect(await destinationCutover(db, true)).toEqual([]);
    expect(await db.secretConnectionBinding.count()).toBe(0);
  } finally {
    await db.$disconnect();
    await scratch.drop();
  }
}, 60_000);
