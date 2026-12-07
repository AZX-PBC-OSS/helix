import type { Agent } from "undici";
import { ServiceOAuthManager, type ServiceOAuthTarget } from "./serviceOAuth.js";
import { serviceTokenExchange, ServiceOAuthError } from "./serviceOAuthTransport.js";
import { Pool } from "pg";
import {
  type Env,
  type InjectionRecipe,
  StoredInjectionRecipeSchema,
  type InstructionCapability,
  validateMaterialForRecipe,
} from "@azx-pbc/shared";
import type { SecretStore } from "@azx-pbc/secret-store";

import { createEgressPool, type EgressPoolOpts } from "./pool.js";

/**
 * Fetch resolution requires the approved secret ID for the app, tier and origin.
 * An app-scoped row takes precedence over a global grant for the same name.
 * LLM credentials are platform-scoped across tiers. The proxy checks the
 * operator's exact destination pair before calling either credential resolver.
 */
export interface ResolvedConnection {
  value: string;
  injection: InjectionRecipe;
  /**
   * Where the credential came from: `secret` (a sealed `app_secrets` row) or
   * `managed-identity` (an Entra token minted at call time, ADR-0046). A span
   * dimension only — bounded to those two values.
   */
  source?: "secret" | "managed-identity";
  oauth?: {
    generation: number;
    recovered: boolean;
    replaySafePostPaths: string[];
    recover(): Promise<ResolvedConnection | null>;
    reject(): Promise<void>;
  };
}

/**
 * The stored material does not fit its stored recipe (see the drift check in
 * `resolve`). Typed so the proxy can tell it apart from a genuine custody
 * failure: it is not a vault problem, and logging it beside `vaultStatus` /
 * `vaultCode` probes would point an operator at the wrong subsystem.
 *
 * The message is a fixed string and must stay one — the value that failed is a
 * credential.
 */
export class RecipeDriftError extends Error {
  constructor() {
    super("stored material does not fit its injection recipe");
    this.name = "RecipeDriftError";
  }
}

export interface SecretResolver {
  configureTransport?(dispatcher: Agent): void;
  /**
   * `origin` is the instruction's edge-signed target origin. The Postgres
   * resolver checks approval bindings; the managed-identity wrapper (ADR-0046) checks it
   * against the rule's host suffix before minting a token, so a connection
   * name alone can never draw a token onto a foreign origin.
   */
  resolve(
    appId: string,
    connection: string,
    capability: InstructionCapability,
    env: Env,
    origin: string,
    transport?: { dispatcher: Agent },
  ): Promise<ResolvedConnection | null>;
  close(): Promise<void>;
}

export class PgSecretResolver implements SecretResolver {
  readonly #pool: Pool;
  readonly #store: SecretStore;
  readonly #tokenStore: SecretStore | null;
  readonly #oauthPool: Pool;
  #oauth: ServiceOAuthManager | undefined;

  constructor(
    databaseUrl: string,
    store: SecretStore,
    opts: EgressPoolOpts & { tokenStore?: SecretStore | null } = {},
  ) {
    this.#pool = createEgressPool(databaseUrl, { ...opts, max: opts.max ?? 5 });
    this.#store = store;
    this.#tokenStore = opts.tokenStore ?? null;
    this.#oauthPool = createEgressPool(databaseUrl, { ...opts, max: 2, label: "service-oauth" });
  }

  configureTransport(dispatcher: Agent): void {
    if (!this.#tokenStore) return;
    this.#oauth ??= new ServiceOAuthManager(
      this.#pool,
      this.#store,
      this.#tokenStore,
      serviceTokenExchange(dispatcher),
      this.#oauthPool,
    );
    this.#oauth.start();
  }

  async resolve(
    appId: string,
    connection: string,
    capability: InstructionCapability,
    env: Env,
    origin: string,
    transport?: { dispatcher: Agent; rejectedGeneration?: number },
  ): Promise<ResolvedConnection | null> {
    const query =
      capability === "llm"
        ? {
            text: `SELECT id, material, injection, "credentialGeneration" FROM app_secrets
                   WHERE scope = 'platform' AND name = $1`,
            values: [connection],
          }
        : {
            // Select the effective identity before joining its approval. An unapproved
            // app-scoped shadow must block the previously approved global secret.
            text: `SELECT s.id, s.material, s.injection, s."credentialGeneration" FROM (
                     SELECT id, material, injection, "credentialGeneration" FROM app_secrets
                     WHERE name = $2 AND env = $3 AND (
                       (scope = 'app' AND "appId" = $1) OR (scope = 'global' AND EXISTS (
                         SELECT 1 FROM app_secret_grants WHERE "secretId" = app_secrets.id AND "appId" = $1)))
                     ORDER BY (scope = 'app') DESC LIMIT 1
                   ) s JOIN secret_connection_bindings b ON b."secretId" = s.id
                   WHERE b."appId" = $1 AND b.name = $2 AND b.env = $3 AND b.origin = $4`,
            values: [appId, connection, env, origin],
          };
    const {
      rows: [row],
    } = await this.#pool.query<{
      id: string;
      material: string;
      injection: unknown;
      credentialGeneration: number;
    }>(query);
    if (!row) return null;
    const injection = StoredInjectionRecipeSchema.parse(row.injection);
    if (injection.kind === "oauth-service-account") {
      if (capability !== "fetch" || !transport) return null;
      if (!this.#tokenStore) throw new ServiceOAuthError("temporary_failure");
      this.configureTransport(transport.dispatcher);
      const target: ServiceOAuthTarget = { ...row, env, recipe: injection };
      const token = await this.#oauth!.resolve(target, transport.rejectedGeneration);
      // Every hit and every completed recovery rechecks current identity, generation and grant.
      const authorized = await this.#pool.query(
        `SELECT 1 FROM app_secrets s
        JOIN secret_connection_bindings b ON b."secretId" = s.id AND b."appId" = $2 AND b.origin = $3 AND b.env = $4 AND b.name = s.name
        WHERE s.id = $1 AND s."credentialGeneration" = $5 AND
          ((s.scope = 'app' AND s."appId" = $2) OR (s.scope = 'global' AND
           EXISTS (SELECT 1 FROM app_secret_grants g WHERE g."secretId" = s.id AND g."appId" = $2) AND
           NOT EXISTS (SELECT 1 FROM app_secrets a WHERE a.scope = 'app' AND a."appId" = $2 AND a.env = $4 AND a.name = s.name)))`,
        [row.id, appId, origin, env, row.credentialGeneration],
      );
      if (authorized.rowCount !== 1) throw new ServiceOAuthError("not_authorized");
      await this.#pool
        .query(`UPDATE app_secrets SET "lastUsedAt" = now() WHERE id = $1`, [row.id])
        .catch(() => {});
      return {
        value: token.value,
        injection: { kind: "header-bearer" },
        source: "secret",
        oauth: {
          ...token,
          replaySafePostPaths: injection.replaySafePostPaths,
          recover: () =>
            this.resolve(appId, connection, capability, env, origin, {
              ...transport,
              rejectedGeneration: token.generation,
            }),
          reject: () => this.#oauth!.reject(target, token.generation, token.recovered),
        },
      };
    }
    const value = await this.#store.open(row.material);
    // Defence in depth against recipe⇄material drift. The portal validates this
    // before sealing, but the recipe is fixed at create while the material is
    // rotatable, and rows written before that check existed are still out there.
    // Failing closed here matters most in the quiet direction: an hmac credential
    // blob under a *static* recipe would present verbatim, sending the private
    // half of the key pair to the third-party upstream in cleartext.
    //
    // This runs inside `resolve`, so the throw is caught by the proxy's *resolve*
    // guard — not the nothing-binding injection guard downstream. That guard logs
    // vault probes, so it is handed a typed error to branch on instead.
    try {
      validateMaterialForRecipe(injection, value);
    } catch {
      throw new RecipeDriftError();
    }
    // Stamp last-used (the only column egress may UPDATE). Fail-soft: a metering
    // hiccup must not break a working credential.
    await this.#pool
      .query(`UPDATE app_secrets SET "lastUsedAt" = now() WHERE id = $1`, [row.id])
      .catch(() => {});
    return { value, injection, source: "secret" };
  }

  /**
   * How many rows hold material the configured custody backend cannot open — a count
   * only, never the material. Under Key Vault every row should be `kv:`; rows left over
   * from a dev-envelope run fail individually with an opaque 502, and without this the
   * operator has no way to see that the cause is *every row being under the other
   * backend* rather than corruption in one. Best-effort: a failed count is not a reason
   * to refuse to boot.
   */
  async countForeignMaterial(scheme: string): Promise<number | null> {
    return this.#pool
      .query<{ n: string }>(
        `SELECT count(*)::text AS n FROM app_secrets WHERE material NOT LIKE $1`,
        [`${scheme}:%`],
      )
      .then((r) => Number(r.rows[0]?.n ?? 0))
      .catch(() => null);
  }

  async close(): Promise<void> {
    await this.#oauth?.close();
    await Promise.all([this.#pool.end(), this.#oauthPool.end()]);
  }
}
