import { describe, expect, it } from "vitest";
import {
  FETCH_ERROR_CODES,
  FetchErrorCodeSchema,
  FetchProxyErrorSchema,
  REQUEST_HEADER_SAFELIST,
} from "./fetch.js";

/** The pre-delegation vocabulary, in order — the widening may not disturb it. */
const LEGACY_CODES = [
  "forbidden",
  "rate_limited",
  "bad_target",
  "blocked",
  "too_large",
  "replay",
  "upstream_error",
] as const;

const DELEGATED_CODES = [
  "connection_required",
  "provider_unavailable",
  "provider_misconfigured",
] as const;

describe("REQUEST_HEADER_SAFELIST", () => {
  it("forwards the standard IETF idempotency header", () => {
    expect(REQUEST_HEADER_SAFELIST).toContain("idempotency-key");
  });

  it("stays canonical lowercase with no duplicates, so lookup by Node's lowercased header keys is unambiguous", () => {
    expect(new Set(REQUEST_HEADER_SAFELIST).size).toBe(REQUEST_HEADER_SAFELIST.length);
    for (const header of REQUEST_HEADER_SAFELIST) {
      expect(header, `${header} must be lowercase`).toBe(header.toLowerCase());
    }
  });

  it("never forwards credential headers", () => {
    expect(REQUEST_HEADER_SAFELIST).not.toContain("cookie");
    expect(REQUEST_HEADER_SAFELIST).not.toContain("authorization");
  });
});

describe("FETCH_ERROR_CODES", () => {
  it("keeps existing codes in order and adds bounded service-account failures", () => {
    expect(FETCH_ERROR_CODES).toEqual([
      ...LEGACY_CODES,
      ...DELEGATED_CODES,
      "service_account_unavailable",
      "service_account_rejected",
    ]);
  });

  it.each(LEGACY_CODES)("parses the legacy code %s unchanged", (code) => {
    expect(FetchErrorCodeSchema.parse(code)).toBe(code);
  });

  it.each(DELEGATED_CODES)("parses the new delegated code %s", (code) => {
    expect(FetchErrorCodeSchema.parse(code)).toBe(code);
  });

  it("still rejects a code the vocabulary never carried", () => {
    expect(FetchErrorCodeSchema.safeParse("unauthorized").success).toBe(false);
    expect(FetchErrorCodeSchema.safeParse("connection_required ").success).toBe(false);
  });
});

describe("FetchProxyErrorSchema", () => {
  it("round-trips a connection_required body with full provider metadata", () => {
    const body = {
      code: "connection_required",
      message: "connect the provider to call this origin",
      provider: { ref: "asana", displayName: "Asana" },
    };
    expect(FetchProxyErrorSchema.parse(body)).toEqual(body);
  });

  it("parses provider metadata with the displayName omitted (the provider_unavailable shape)", () => {
    const body = {
      code: "provider_unavailable",
      message: "provider is unavailable",
      provider: { ref: "asana" },
    };
    expect(FetchProxyErrorSchema.parse(body)).toEqual(body);
  });

  it("parses without provider metadata — the legacy error shape is unchanged", () => {
    const body = { code: "upstream_error", message: "fetch failed" };
    expect(FetchProxyErrorSchema.parse(body)).toEqual(body);
  });

  it("rejects credential-shaped fields smuggled into the provider metadata", () => {
    const smuggled = [
      { ref: "asana", accessToken: "eyJhbGciOi" },
      { ref: "asana", client_secret: "s3cr3t" },
      { ref: "asana", refresh_token: "rt" },
      { ref: "asana", idToken: "x" },
      { ref: "asana", password: "hunter2" },
      { ref: "asana", authorization: "Bearer x" },
    ];
    for (const provider of smuggled) {
      expect(
        FetchProxyErrorSchema.safeParse({ code: "connection_required", message: "m", provider })
          .success,
        `expected ${JSON.stringify(Object.keys(provider))} to be rejected`,
      ).toBe(false);
    }
  });

  it("rejects metadata without a ref, or with a ref that is not a provider ref", () => {
    expect(
      FetchProxyErrorSchema.safeParse({
        code: "connection_required",
        message: "m",
        provider: { displayName: "Asana" },
      }).success,
    ).toBe(false);
    expect(
      FetchProxyErrorSchema.safeParse({
        code: "connection_required",
        message: "m",
        provider: { ref: "Asana Inc" },
      }).success,
    ).toBe(false);
  });
});
