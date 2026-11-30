import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import openapiTS, { astToString } from "openapi-typescript";
import { format, resolveConfig } from "prettier";
import { z } from "zod";
import { buildDocument } from "@azx-pbc/openapi";
import { SetManifestRequestSchema, AppManifestSchema, ConnectResultSchema } from "@azx-pbc/shared";

const check = process.argv.includes("--check");
const directory = fileURLToPath(new URL("../generated/", import.meta.url));
const manifest = z.toJSONSchema(SetManifestRequestSchema, { io: "input" });
const supplemental = {
  openapi: "3.1.0",
  info: { title: "Helix author contracts", version: "1" },
  paths: {},
  components: {
    schemas: {
      ManifestUpdate: manifest,
      AppManifest: z.toJSONSchema(AppManifestSchema),
      ConnectResult: z.toJSONSchema(ConnectResultSchema),
    },
  },
};
const api = buildDocument("app");
const declarations = astToString(
  await openapiTS(JSON.stringify(api), { defaultNonNullable: false }),
);
const extra = astToString(
  await openapiTS(JSON.stringify(supplemental), { defaultNonNullable: false }),
);
const aliases = Object.keys(api.components?.schemas ?? {})
  .filter((name) => /^[A-Za-z_$][\w$]*$/.test(name))
  .filter((name) => !["ConnectResult", "AppManifest", "ManifestUpdate"].includes(name))
  .map((name) => `export type ${name} = ApiComponents["schemas"]["${name}"];`)
  .join("\n");
const files: Record<string, string> = {
  "api.d.ts": declarations,
  "supplemental.d.ts": extra,
  "index.d.ts": `import type { components as ApiComponents } from "./api.js";
import type { components as ExtraComponents } from "./supplemental.js";
export type { paths, operations, components } from "./api.js";
${aliases}
export type MeResponse = import("./api.js").operations["getMe"]["responses"][200]["content"]["application/json"];
export type ConnectResult = ExtraComponents["schemas"]["ConnectResult"];
export type AppManifest = ExtraComponents["schemas"]["AppManifest"];
export type ManifestUpdate = ExtraComponents["schemas"]["ManifestUpdate"];
export interface Helix { connect(providerRef: string): Promise<ConnectResult>; }
`,
  "global.d.ts": `import type { Helix } from "./index.js";
declare global { interface Window { helix?: Helix; } }
export {};
`,
  "manifest.schema.json": JSON.stringify(manifest),
};
if (!check) mkdirSync(directory, { recursive: true });
for (const [name, content] of Object.entries(files)) {
  const next = await format(content, {
    ...(await resolveConfig(directory)),
    parser: name.endsWith(".json") ? "json" : "typescript",
  });
  const path = `${directory}/${name}`;
  if (check) {
    if (readFileSync(path, "utf8") !== next) throw new Error(`Stale ${name}; run pnpm app-types`);
  } else writeFileSync(path, next);
}
