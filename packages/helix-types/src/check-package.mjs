import { copyFileSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { parseArgs } from "node:util";
import Ajv2020 from "ajv/dist/2020.js";
const { values } = parseArgs({ options: { out: { type: "string" } } });
const require = createRequire(import.meta.url);
const dir = mkdtempSync(join(tmpdir(), "helix-types-"));
try {
  execFileSync("pnpm", ["pack", "--out", join(dir, "package.tgz")], { stdio: "inherit" });
  execFileSync("tar", ["-xzf", join(dir, "package.tgz"), "-C", dir]);
  const schema = JSON.parse(
    readFileSync(join(dir, "package/generated/manifest.schema.json"), "utf8"),
  );
  const validate = new Ajv2020({ strict: false, validateFormats: false }).compile(schema);
  for (const value of [{ capabilities: {} }, { capabilities: {}, reason: "Request access" }]) {
    if (!validate(value)) throw new Error("Valid manifest rejected");
  }
  for (const value of [
    {},
    { capabilities: { llm: { models: ["model"] } } },
    { capabilities: { llm: { dollarsPerDay: 0 } } },
    { capabilities: { data: { sharedWritePrefixes: ["record:"] } } },
    { capabilities: false },
    { capabilities: {}, reason: 42 },
  ]) {
    if (validate(value)) throw new Error("Invalid manifest accepted");
  }
  const pkg = JSON.parse(readFileSync(join(dir, "package/package.json"), "utf8"));
  if (pkg.dependencies || pkg.peerDependencies) throw new Error("Unexpected dependencies");
  execFileSync("mkdir", ["-p", join(dir, "node_modules/@azx-pbc")]);
  execFileSync("mv", [join(dir, "package"), join(dir, "node_modules/@azx-pbc/helix-types")]);
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  writeFileSync(
    join(dir, "consumer.ts"),
    `
import type { ManifestUpdate, ConnectResult, MeResponse, paths } from "@azx-pbc/helix-types";
import type {} from "@azx-pbc/helix-types/global";
const update: ManifestUpdate = { capabilities: {} };
const capped: ManifestUpdate = { capabilities: {llm: {models:["model"], dollarsPerDay:10}} };
// @ts-expect-error a submitted LLM block needs an explicit spend cap
const uncapped: ManifestUpdate = { capabilities: {llm: {models:["model"]}} };
const outcome: ConnectResult["outcome"] = "connected";
type Me = paths["/_api/me"]["get"];
// @ts-expect-error capabilities is required
const missing: ManifestUpdate = {};
// @ts-expect-error invalid outcome
const bad: ConnectResult["outcome"] = "invented";
// @ts-expect-error helper may be absent
window.helix.connect("provider");
if (window.helix) window.helix.connect("provider");
`,
  );
  for (const mode of ["NodeNext", "Bundler"]) {
    execFileSync(
      process.execPath,
      [
        require.resolve("typescript/bin/tsc"),
        "--noEmit",
        "--strict",
        "--skipLibCheck",
        "false",
        "--moduleResolution",
        mode,
        "--module",
        mode === "Bundler" ? "ESNext" : "NodeNext",
        "--target",
        "ES2023",
        join(dir, "consumer.ts"),
      ],
      { cwd: dir, stdio: "inherit" },
    );
  }
  // Retain the exact checked bytes for CI artifacts and publishing.
  if (values.out) copyFileSync(join(dir, "package.tgz"), values.out);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
