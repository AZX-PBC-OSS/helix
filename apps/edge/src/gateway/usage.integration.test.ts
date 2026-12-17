import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PgUsageStore } from "./usage.js";
import { USER_NAME_MAX } from "../auth/identity.js";
import { TEST_DATABASE_URL } from "../test/seed.js";

/**
 * Real-Postgres coverage for the gateway ledger: the windowed spend SUM and the
 * per-call INSERT run against the actual `gateway_calls` table (quoted
 * camelCase columns — a typo only surfaces at runtime). Scoped to a fresh
 * appId per run so it's parallel-safe; rows are cleaned up after.
 */

let pool: Pool;
let store: PgUsageStore;
const appId = randomUUID();
const otherAppId = randomUUID();
// dana's directory oid (ADR-0048): a `user`-kind row's identity half is an
// `oid` claim, not the pairwise `sub` a fixture literal here used to hold.
const DANA_OID = "6b9f4d31-8e2a-4c07-9b5d-444444444444";

beforeAll(() => {
  pool = new Pool({ connectionString: TEST_DATABASE_URL, max: 4 });
  store = new PgUsageStore(TEST_DATABASE_URL, { max: 4 });
});

afterAll(async () => {
  await pool.query(`DELETE FROM gateway_calls WHERE "appId" = ANY($1::uuid[])`, [
    [appId, otherAppId],
  ]);
  await store.close();
  await pool.end();
});

describe("PgUsageStore", () => {
  it("starts at zero and sums today's frozen cost for the app (day + rolling hour)", async () => {
    expect(await store.llmSpendMicroUsd(appId, "prod")).toEqual({ todayMicro: 0, hourMicro: 0 });

    await store.record({
      appId,
      env: "prod",
      userOid: "oid-alice",
      userName: null,
      userEmail: null,
      userKind: "user" as const,
      capability: "llm",
      model: "claude-opus-4-8",
      inputTokens: 100,
      outputTokens: 50,
      costMicroUsd: 150_000,
      outcome: "ok",
    });
    await store.record({
      appId,
      env: "prod",
      userOid: "oid-alice",
      userName: null,
      userEmail: null,
      userKind: "user" as const,
      capability: "llm",
      model: "claude-opus-4-8",
      inputTokens: 10,
      outputTokens: 5,
      costMicroUsd: 15_000,
      outcome: "ok",
    });

    // Both rows are within the trailing hour (just inserted), so both windows match.
    expect(await store.llmSpendMicroUsd(appId, "prod")).toEqual({
      todayMicro: 165_000,
      hourMicro: 165_000,
    });
  });

  it("scopes the budget to one app", async () => {
    await store.record({
      appId: otherAppId,
      env: "prod",
      userOid: "oid-bob",
      userName: null,
      userEmail: null,
      userKind: "user" as const,
      capability: "llm",
      model: "claude-opus-4-8",
      inputTokens: 999,
      outputTokens: 999,
      costMicroUsd: 9_999_999,
      outcome: "ok",
    });
    // The first app's total is unaffected by the other app's usage.
    expect(await store.llmSpendMicroUsd(appId, "prod")).toEqual({
      todayMicro: 165_000,
      hourMicro: 165_000,
    });
  });

  it("records a blocked call with zero cost (still audited)", async () => {
    await store.record({
      appId,
      env: "prod",
      userOid: "oid-alice",
      userName: null,
      userEmail: null,
      userKind: "user" as const,
      capability: "llm",
      model: "claude-opus-4-8",
      inputTokens: 0,
      outputTokens: 0,
      costMicroUsd: 0,
      outcome: "quota_blocked",
    });
    const { rows } = await pool.query(
      `SELECT outcome FROM gateway_calls WHERE "appId" = $1 AND outcome = 'quota_blocked'`,
      [appId],
    );
    expect(rows).toHaveLength(1);
  });

  it("round-trips the captured display half, and caps an oversized claim", async () => {
    // This file exists because the raw INSERT names quoted camelCase columns, so
    // a typo only surfaces at runtime — which makes it the only place a wrong
    // "userName"/"userEmail" identifier is caught.
    const labelledAppId = randomUUID();
    try {
      const longName = "N".repeat(USER_NAME_MAX + 40);
      await store.record({
        appId: labelledAppId,
        env: "prod",
        userOid: DANA_OID,
        userName: longName,
        userEmail: "alice@azx.dev",
        userKind: "user" as const,
        capability: "llm",
        model: "claude-opus-4-8",
        inputTokens: 1,
        outputTokens: 1,
        outcome: "ok",
      });
      const { rows } = await pool.query(
        `SELECT "userOid", "userName", "userEmail" FROM gateway_calls WHERE "appId" = $1`,
        [labelledAppId],
      );
      expect(rows[0].userEmail).toBe("alice@azx.dev");
      // The identity half is stored verbatim — it is a key, not a label.
      expect(rows[0].userOid).toBe(DANA_OID);
      // The display half is bounded, with the ellipsis costing one character.
      expect(rows[0].userName).toHaveLength(USER_NAME_MAX + 1);
      expect(rows[0].userName.endsWith("…")).toBe(true);
    } finally {
      await pool.query(`DELETE FROM gateway_calls WHERE "appId" = $1`, [labelledAppId]);
    }
  });

  it("stores no display half for an anonymous caller", async () => {
    const anonAppId = randomUUID();
    try {
      await store.record({
        appId: anonAppId,
        env: "prod",
        userOid: "anon",
        userName: null,
        userEmail: null,
        userKind: "user" as const,
        capability: "data",
        model: "collection.append",
        inputTokens: 0,
        outputTokens: 0,
        outcome: "ok",
      });
      const { rows } = await pool.query(
        `SELECT "userName", "userEmail" FROM gateway_calls WHERE "appId" = $1`,
        [anonAppId],
      );
      // Null, never a plausible-looking stand-in: a public visitor has no
      // principal at all, and a label would imply one.
      expect(rows[0]).toEqual({ userName: null, userEmail: null });
    } finally {
      await pool.query(`DELETE FROM gateway_calls WHERE "appId" = $1`, [anonAppId]);
    }
  });

  it("round-trips the metering columns (latency, cache, status, stop reason, error)", async () => {
    const meteredAppId = randomUUID();
    try {
      await store.record({
        appId: meteredAppId,
        env: "prod",
        userOid: "oid-alice",
        userName: null,
        userEmail: null,
        userKind: "user" as const,
        capability: "llm",
        model: "claude-opus-4-8",
        inputTokens: 100,
        outputTokens: 50,
        cacheReadInputTokens: 20,
        cacheCreationInputTokens: 10,
        costMicroUsd: 87_654,
        outcome: "ok",
        durationMs: 1234,
        statusCode: null,
        stopReason: "end_turn",
        errorDetail: null,
        path: null,
        method: null,
      });
      const { rows } = await pool.query(
        `SELECT "cacheReadInputTokens", "cacheCreationInputTokens", "costMicroUsd"::int AS "costMicroUsd",
                "durationMs", "statusCode", "stopReason", "errorDetail", path, method
         FROM gateway_calls WHERE "appId" = $1`,
        [meteredAppId],
      );
      expect(rows[0]).toEqual({
        cacheReadInputTokens: 20,
        cacheCreationInputTokens: 10,
        costMicroUsd: 87_654,
        durationMs: 1234,
        statusCode: null,
        stopReason: "end_turn",
        errorDetail: null,
        path: null,
        method: null,
      });
    } finally {
      await pool.query(`DELETE FROM gateway_calls WHERE "appId" = $1`, [meteredAppId]);
    }
  });

  it("round-trips the fetch request line (path + method)", async () => {
    const fetchAppId = randomUUID();
    try {
      await store.record({
        appId: fetchAppId,
        env: "prod",
        userOid: "oid-alice",
        userName: null,
        userEmail: null,
        userKind: "user" as const,
        capability: "fetch",
        model: "https://api.github.com",
        inputTokens: 0,
        outputTokens: 0,
        outcome: "ok",
        statusCode: 200,
        path: "/users/octocat",
        method: "GET",
      });
      const { rows } = await pool.query(
        `SELECT path, method FROM gateway_calls WHERE "appId" = $1`,
        [fetchAppId],
      );
      expect(rows[0]).toEqual({ path: "/users/octocat", method: "GET" });
    } finally {
      await pool.query(`DELETE FROM gateway_calls WHERE "appId" = $1`, [fetchAppId]);
    }
  });

  it("excludes the platform's own pre-egress refusals from the fetch budget", async () => {
    // `requestsPerDay` prices work done at the egress boundary. A `forbidden`
    // row (allowlist denial) mints no instruction and dials nothing, exactly
    // like `quota_blocked` — neither may consume the app's budget. Counting
    // denials would not even bound the ledger: the allowlist check returns
    // before the quota gate, so a denial loop never reaches it.
    const budgetAppId = randomUUID();
    try {
      const base = {
        appId: budgetAppId,
        env: "prod" as const,
        userOid: "oid-alice",
        userName: null,
        userEmail: null,
        userKind: "user" as const,
        capability: "fetch",
        model: "https://api.github.com",
        inputTokens: 0,
        outputTokens: 0,
      };
      await store.record({ ...base, outcome: "ok" });
      await store.record({ ...base, outcome: "error" });
      await store.record({ ...base, outcome: "quota_blocked" });
      await store.record({ ...base, outcome: "forbidden" });
      // A body known to be over the cap before minting: refused pre-egress.
      await store.record({ ...base, outcome: "too_large", statusCode: 413 });
      // A streamed upload that tripped the cap after egress was dialled.
      await store.record({ ...base, outcome: "refusal", statusCode: 413 });

      // ok + error + the streamed 413 count; the three pre-egress refusals do not.
      expect(await store.fetchRequestsToday(budgetAppId, "prod")).toBe(3);
    } finally {
      await pool.query(`DELETE FROM gateway_calls WHERE "appId" = $1`, [budgetAppId]);
    }
  });

  it("defaults the optional metering columns when a caller omits them", async () => {
    const defaultsAppId = randomUUID();
    try {
      // A minimal record (e.g. the data/quota paths) — new columns fall back.
      await store.record({
        appId: defaultsAppId,
        env: "prod",
        userOid: "oid-bob",
        userName: null,
        userEmail: null,
        userKind: "user" as const,
        capability: "data",
        model: "user.put",
        inputTokens: 0,
        outputTokens: 0,
        outcome: "ok",
      });
      const { rows } = await pool.query(
        `SELECT "cacheReadInputTokens", "costMicroUsd"::int AS "costMicroUsd",
                "durationMs", "statusCode", "stopReason"
         FROM gateway_calls WHERE "appId" = $1`,
        [defaultsAppId],
      );
      expect(rows[0]).toEqual({
        cacheReadInputTokens: 0,
        costMicroUsd: 0,
        durationMs: 0,
        statusCode: null,
        stopReason: null,
      });
    } finally {
      await pool.query(`DELETE FROM gateway_calls WHERE "appId" = $1`, [defaultsAppId]);
    }
  });
});

it("drains buffered reads on shutdown and preserves each audit row", async () => {
  const writer = new PgUsageStore(TEST_DATABASE_URL);
  const models = ["user.get", "user.list", "shared.get", "shared.list", "shared.query"];
  for (const model of models) {
    await writer.record({
      appId,
      env: "prod",
      userOid: "batch-user",
      userName: null,
      userEmail: null,
      userKind: "user",
      capability: "data",
      model,
      inputTokens: 0,
      outputTokens: 0,
      outcome: "ok",
    });
  }
  await writer.close();
  const result = await pool.query(
    'SELECT model FROM gateway_calls WHERE "appId"=$1 AND "userOid"=$2',
    [appId, "batch-user"],
  );
  expect(result.rows.map((row) => row.model).sort()).toEqual(models.sort());
});
