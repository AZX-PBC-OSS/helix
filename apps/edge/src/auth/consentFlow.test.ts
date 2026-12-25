import { describe, expect, it } from "vitest";
import { deriveAuthKeys } from "./secrets.js";
import { mintFlowToken, verifyFlowToken, type FlowState } from "./flow.js";
import {
  mintConsentFlowToken,
  verifyConsentFlowToken,
  type ConsentFlowState,
} from "./consentFlow.js";
import { TEST_AUTH_SECRET } from "../test/config.js";

const { flowKey } = deriveAuthKeys(TEST_AUTH_SECRET);

const CONSENT_FLOW: ConsentFlowState = {
  state: "a".repeat(43),
  nonce: "oidc-nonce",
  codeVerifier: "verifier",
  consentNonce: "0123456789abcdef",
};

const LOGIN_FLOW: FlowState = {
  state: "b".repeat(43),
  nonce: "nonce",
  codeVerifier: "verifier",
  app: "demo",
  rd: "/page",
  silent: false,
};

describe("consent flow cookie token", () => {
  it("round-trips the consent flow state", async () => {
    const token = await mintConsentFlowToken(CONSENT_FLOW, flowKey);
    expect(await verifyConsentFlowToken(token, flowKey)).toEqual(CONSENT_FLOW);
  });

  it("is not interchangeable with the login flow token", async () => {
    const consentToken = await mintConsentFlowToken(CONSENT_FLOW, flowKey);
    const loginToken = await mintFlowToken(LOGIN_FLOW, flowKey);
    expect(await verifyFlowToken(consentToken, flowKey)).toBeNull();
    expect(await verifyConsentFlowToken(loginToken, flowKey)).toBeNull();
  });

  it("rejects tampered and structurally wrong payloads", async () => {
    const token = await mintConsentFlowToken(CONSENT_FLOW, flowKey);
    const [h, p, s] = token.split(".") as [string, string, string];
    const payload = JSON.parse(Buffer.from(p, "base64url").toString()) as Record<string, unknown>;
    payload.consentNonce = "changed";
    const forged = [h, Buffer.from(JSON.stringify(payload)).toString("base64url"), s].join(".");
    expect(await verifyConsentFlowToken(forged, flowKey)).toBeNull();
    expect(await verifyConsentFlowToken("junk", flowKey)).toBeNull();
  });
});
