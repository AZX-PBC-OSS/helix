import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { MAX_VISIBILITY_GROUPS, type App, type Version, type Visibility } from "@azx-pbc/shared";
import { SKILL_FILENAME } from "@azx-pbc/deploy-skill";
import { CliError, errorReason, PortalClient } from "./client.js";
import type { ResolvedConfig } from "./config.js";
import { zipDirectory } from "./zip.js";
import { renderCapabilities } from "./capabilities.js";
import { runDeviceLogin } from "./auth/deviceFlow.js";
import { deleteTokens, writeTokens } from "./auth/tokenStore.js";
import { githubTokenSource, requestGithubIdToken } from "./auth/githubActions.js";

function requireSlug(config: ResolvedConfig): string {
  if (!config.slug) {
    throw new CliError("no app slug; set it in helix.json or pass --slug");
  }
  return config.slug;
}

/**
 * Parse a CLI visibility string: `internal` | `group:<id>[,<id>…]` | `password`.
 *
 * The comma list is **additive** — `group:<one-id>` still parses to exactly what
 * it always did, so a published CLI already on someone's machine or in a CI
 * script keeps working, and nothing here needs a major bump (ADR-0040 §5).
 * Groups are any-of: membership in one of them opens the app.
 *
 * `private` was renamed to `internal` and is **not** accepted as an alias — it
 * errors like any other unknown value. The name is being kept free for a real
 * owner-only mode, so silently mapping it to `internal` would mean the opposite
 * of what the word says the day that lands. A loud error on a stale script is
 * the cheaper failure.
 */
export function parseVisibility(input?: string): Visibility | undefined {
  if (!input) return undefined;
  if (input.startsWith("group:")) {
    // Trim each id and drop the empties, so `group:a, b` and a trailing comma
    // are typos this forgives rather than group ids named " b" and "" — a
    // whitespace-padded id would be stored verbatim and then silently match
    // nobody at the edge, which is the least debuggable outcome available.
    const groupIds = input
      .slice("group:".length)
      .split(",")
      .map((id) => id.trim())
      .filter((id) => id.length > 0);
    if (groupIds.length === 0) {
      throw new CliError("group visibility needs at least one id: group:<id>[,<id>…]");
    }
    if (groupIds.length > MAX_VISIBILITY_GROUPS) {
      throw new CliError(
        `group visibility takes at most ${MAX_VISIBILITY_GROUPS} ids (got ${groupIds.length})`,
      );
    }
    return { mode: "group", groupIds };
  }
  if (input === "public") {
    throw new CliError(
      "Public visibility requires approval. Create the app as internal and request public access from the Access tab.",
    );
  }
  if (input === "internal" || input === "password") {
    return { mode: input };
  }
  // Named explicitly rather than falling into the generic error below. This is a
  // published CLI, so whoever hits it is on a stale global install or an old CI
  // script, and "invalid visibility" alone is indistinguishable from a typo —
  // leaving them to guess at a value that was valid last week.
  if (input === "private") {
    throw new CliError(
      'visibility "private" was renamed to "internal" (the mode never checked which user ' +
        'signed in, only that someone had). Use --visibility internal; the name "private" is ' +
        "reserved for a future owner-only mode, so it is not accepted as an alias.",
    );
  }
  throw new CliError(`invalid visibility "${input}" (internal | group:<id>[,<id>…] | password)`);
}

function printVersion(v: Version): void {
  console.log(`  version ${v.number} (${v.status}) — ${v.id}`);
  console.log(`  assets: ${v.blobPrefix}`);
}

function printApp(app: App): void {
  console.log(`  app ${app.slug} — live version: ${app.currentVersionId ?? "(none)"}`);
  if (app.description) console.log(`  ${app.description}`);
}

export async function createCommand(
  client: PortalClient,
  config: ResolvedConfig,
  opts: { displayName?: string; description?: string; visibility?: string },
): Promise<void> {
  const slug = requireSlug(config);
  const app = await client.createApp({
    slug,
    displayName: opts.displayName ?? slug,
    // Flag wins over helix.json, and an unset description is simply not sent —
    // an older portal never sees a key it doesn't know.
    description: opts.description ?? config.description,
    visibility: parseVisibility(opts.visibility),
  });
  console.log(`Created app "${app.slug}".`);
  printApp(app);
}

export async function deployCommand(
  client: PortalClient,
  config: ResolvedConfig,
  opts: { promote?: boolean },
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const slug = requireSlug(config);
  // In GitHub Actions with `id-token: write`, and no explicit token, deploy
  // with the job's own OIDC token (ADR-0051). An explicit HELIX_TOKEN keeps the
  // signed-in route.
  const github = config.token ? null : githubTokenSource(env);
  if (!config.token && !github && env.GITHUB_ACTIONS === "true") {
    throw new CliError(
      "running in GitHub Actions without an ID token; add `permissions: id-token: write` " +
        "to the workflow (see `helix ci init`)",
    );
  }
  if (github && !isSafePortalUrl(config.portalUrl)) {
    throw new CliError(
      `won't send a GitHub token over plain http (${config.portalUrl}); use the portal's https URL`,
    );
  }
  if (github && opts.promote) {
    throw new CliError(
      "CI deploys land as a preview; promote it in the portal or with `helix promote <n>`",
    );
  }

  const zip = config.bundle ? await readFile(config.bundle) : await zipDirectory(config.dir);
  console.log(`Uploading bundle to "${slug}"…`);

  let result;
  if (github) {
    const deployment = await client.getDeploymentConfig();
    if (!deployment.repoDeploy?.enabled) {
      throw new CliError("this portal does not accept repo-backed deploys (ask its operator)");
    }
    const idToken = await requestGithubIdToken(github, deployment.repoDeploy.audience);
    try {
      result = await client.uploadCiVersion(slug, zip, idToken);
    } catch (err) {
      // A foreign-repo refusal carries no reason by design; say where to look.
      if (err instanceof CliError && err.code === "forbidden" && !errorReason(err)) {
        throw new CliError(
          `${err.message}; check that "${slug}" is connected to this repo (helix ci show)`,
          err.code,
        );
      }
      throw err;
    }
  } else {
    result = await client.uploadVersion(slug, zip);
  }
  const { version, warnings } = result;
  console.log(`Uploaded as preview:`);
  printVersion(version);
  if (version.source) {
    console.log(`  from: ${version.source.repoFullName}@${version.source.commitSha.slice(0, 7)}`);
  }

  if (warnings.length > 0) {
    console.log(`\n${warnings.length} CSP warning(s):`);
    for (const w of warnings) console.log(`  - ${w.file}: ${w.hint}`);
  }

  if (opts.promote) {
    const app = await client.promote(slug, version.number);
    console.log(`\nPromoted version ${version.number} to live.`);
    printApp(app);
  } else {
    console.log(`\nNot live yet — promote with: helix promote ${version.number}`);
  }
}

/** https, or plain http only to this machine (a local portal in dev). */
function isSafePortalUrl(url: string): boolean {
  const { protocol, hostname } = new URL(url);
  return (
    protocol === "https:" ||
    (protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(hostname))
  );
}

export async function versionsCommand(client: PortalClient, config: ResolvedConfig): Promise<void> {
  const slug = requireSlug(config);
  const versions = await client.listVersions(slug);
  if (versions.length === 0) {
    console.log(`No versions for "${slug}".`);
    return;
  }
  console.log(`Versions for "${slug}" (newest first):`);
  for (const v of versions) console.log(`  ${v.number}\t${v.status}\t${v.id}`);
}

export async function promoteCommand(
  client: PortalClient,
  config: ResolvedConfig,
  number: number,
): Promise<void> {
  const slug = requireSlug(config);
  const app = await client.promote(slug, number);
  console.log(`Promoted version ${number} to live.`);
  printApp(app);
}

export async function rollbackCommand(
  client: PortalClient,
  config: ResolvedConfig,
  toNumber?: number,
): Promise<void> {
  const slug = requireSlug(config);
  const app = await client.rollback(slug, toNumber);
  console.log(
    toNumber ? `Rolled back to version ${toNumber}.` : `Rolled back to previous version.`,
  );
  printApp(app);
}

/**
 * `helix login` — OIDC device flow against the issuer the portal advertises.
 * Stores tokens in the XDG cache; nothing here is auto-launched on 401
 * (agents run headless with HELIX_TOKEN; GitHub Actions uses its OIDC token).
 */
export async function loginCommand(client: PortalClient, config: ResolvedConfig): Promise<void> {
  const { issuer, cliClientId, audience } = await client.getAuthConfig();
  const tokens = await runDeviceLogin({
    issuer,
    clientId: cliClientId,
    audience,
    log: console.log,
  });
  // Bound to THIS portal's origin: a different portal (e.g. one planted via
  // a repo's helix.json) never receives this credential, even if it advertises
  // the same issuer.
  await writeTokens({ portalUrl: config.portalUrl, issuer }, tokens, undefined, { audience });

  // Prove the token against the portal and greet the actor.
  const authed = new PortalClient(config.portalUrl, tokens.accessToken);
  const me = await authed.me();
  // The oid rides along when the portal sends it (ADR-0048): it is the value
  // the cutover runbook's owner-pair collection asks for, so the operator
  // collecting pairs reads it straight off a login instead of a DB query.
  const oid = me.oid ? ` — oid ${me.oid}` : "";
  console.log(`Logged in as ${me.name ?? me.sub} (${me.sub})${oid}.`);
}

export async function logoutCommand(config: ResolvedConfig): Promise<void> {
  const forgot = await deleteTokens(config.portalUrl);
  console.log(forgot ? "Logged out (local tokens forgotten)." : "Already logged out.");
}

export async function whoamiCommand(client: PortalClient): Promise<void> {
  const me = await client.me();
  // oid first: it is the canonical principal id (ADR-0048) — the one an
  // operator collecting cutover pairs needs — with the readable sub after.
  // Older portals don't send it (the field is optional cross-version), and
  // the output simply omits what isn't there.
  const oid = me.oid ? `${me.oid} — ` : "";
  console.log(`${oid}${me.sub} (via ${me.via}${me.name ? `, ${me.name}` : ""})`);
}

/**
 * `helix skill` — fetch this deployment's rendered agent skill from
 * `GET /api/v1/skill` and write it to disk (ADR-0036). Instance-wide, so it
 * needs no app slug or `helix.json` — only a portal URL and a token, the same
 * as `helix whoami`. The conventional location for an agent that reads it off
 * disk is `.claude/skills/helix/SKILL.md`; the default is `./SKILL.md` in the
 * current directory, overridable with `--path`.
 */
export async function skillCommand(
  client: PortalClient,
  _config: ResolvedConfig,
  opts: { path?: string },
): Promise<void> {
  const skill = await client.getSkill();
  const outPath = resolve(opts.path ?? SKILL_FILENAME);
  await writeFile(outPath, skill, "utf8");
  console.log(`Wrote skill to ${outPath}`);
}

/**
 * `helix capabilities` — print what this deployment offers (`GET
 * /api/v1/capabilities`): servable models, approval baselines, connections,
 * providers, visibility modes, deploy limits and the dev gateway. Instance-wide,
 * like `helix skill`; `--json` prints the catalogue unformatted.
 */
export async function capabilitiesCommand(
  client: PortalClient,
  opts: { json?: boolean },
): Promise<void> {
  console.log(renderCapabilities(await client.getCapabilities(), opts));
}
