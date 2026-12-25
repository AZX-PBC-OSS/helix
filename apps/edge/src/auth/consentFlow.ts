import { SignJWT, jwtVerify } from "jose";

/**
 * Consent-entry OIDC round-trip state, carried in the per-attempt
 * `__Host-consent-oidc-<h(state)>` cookie on the auth host. Holds everything
 * the consent branch of `/callback` needs to finish the bind: the OIDC
 * `state` and `nonce` it must verify, the PKCE verifier, and the attempt's
 * entry `consentNonce`.
 *
 * Its own `typ` (`helix-consent-flow+jwt`) keeps it non-interchangeable with
 * the login flow token (`helix-flow+jwt`): a consent return can never satisfy
 * or clear the login flow cookie, and vice versa.
 */

const TYP = "helix-consent-flow+jwt";
const ALG = "HS256";
const TTL_SEC = 300;

export interface ConsentFlowState {
  /** The OIDC `state` for this consent round-trip. */
  state: string;
  /** The OIDC `nonce` for this consent round-trip. */
  nonce: string;
  codeVerifier: string;
  /** The consent attempt's entry nonce (the connect attempt). */
  consentNonce: string;
}

export const CONSENT_FLOW_TTL_SEC = TTL_SEC;

export async function mintConsentFlowToken(flow: ConsentFlowState, key: Buffer): Promise<string> {
  return new SignJWT({ ...flow })
    .setProtectedHeader({ alg: ALG, typ: TYP })
    .setIssuedAt()
    .setExpirationTime(`${TTL_SEC}s`)
    .sign(key);
}

export async function verifyConsentFlowToken(
  token: string,
  key: Buffer,
): Promise<ConsentFlowState | null> {
  try {
    const { payload } = await jwtVerify(token, key, {
      algorithms: [ALG],
      typ: TYP,
      clockTolerance: 5,
    });
    if (typeof payload.exp !== "number") return null;
    const { state, nonce, codeVerifier, consentNonce } = payload;
    if (
      typeof state !== "string" ||
      typeof nonce !== "string" ||
      typeof codeVerifier !== "string" ||
      typeof consentNonce !== "string"
    ) {
      return null;
    }
    return { state, nonce, codeVerifier, consentNonce };
  } catch {
    return null;
  }
}
