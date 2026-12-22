import { isBlockedIpLiteral } from "@azx-pbc/shared/ipRanges";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { Agent, buildConnector } from "undici";

/**
 * SSRF hardening (fetch-proxy design §6). An outbound proxy driven by untrusted
 * apps is an SSRF engine if built naively — the Capital One IMDS vector. The
 * controls here are the network-layer belt to the edge's application-layer
 * suspenders: resolve the host ourselves, refuse private/link-local/metadata
 * targets, and pin the connection to the validated address so a DNS rebind
 * between check and connect can't slip through.
 *
 * `allowPrivate` is a deliberate **test/dev** seam: integration tests point the
 * proxy at a loopback upstream, and dev may too. It is false in prod and in the
 * adversarial suite, where 127.0.0.1 / 169.254.169.254 must be refused.
 */

export class SsrfBlockedError extends Error {
  constructor(reason: string) {
    super(`egress refused target: ${reason}`);
    this.name = "SsrfBlockedError";
  }
}

/** Refuse unrecognized input as well as addresses in a blocked range. */
export function isBlockedAddress(ip: string, allowLoopback = false): boolean {
  return isBlockedIpLiteral(ip, isIP(ip) === 6 ? 6 : 4, allowLoopback);
}

export interface ValidatedTarget {
  /** The pinned address to connect to (defeats rebind). */
  address: string;
  family: 4 | 6;
}

/**
 * Resolve a hostname and validate **every** returned address, returning the
 * validated set in resolver order. An IP literal is validated directly.
 * Throws {@link SsrfBlockedError} if anything resolves into a blocked range —
 * refusing the whole host if any address is blocked, so a dual-A-record trick
 * can't pick the public one for the check and the private one for the connect.
 */
export async function resolveAndValidate(
  hostname: string,
  allowLoopback: boolean,
): Promise<ValidatedTarget[]> {
  // URL.hostname keeps IPv6 brackets ("[::1]"); strip them for isIP/lookup.
  const host =
    hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  const literal = isIP(host);
  if (literal) {
    if (isBlockedAddress(host, allowLoopback)) {
      throw new SsrfBlockedError(`${host} is a blocked address`);
    }
    return [{ address: host, family: literal === 6 ? 6 : 4 }];
  }

  const addrs = await dnsLookup(host, { all: true });
  if (addrs.length === 0) throw new SsrfBlockedError(`${host} did not resolve`);
  for (const a of addrs) {
    if (isBlockedAddress(a.address, allowLoopback)) {
      throw new SsrfBlockedError(`${hostname} resolves to blocked ${a.address}`);
    }
  }
  return addrs.map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }));
}

/**
 * A shared connector that resolves + validates the target host and **pins the
 * socket to the validated IP** on every new connection, then hands off to
 * undici's default connector — so one long-lived {@link Agent} keeps connection
 * pooling (keep-alive across requests to the same origin) without losing the
 * SSRF IP-pin (ADR-0005 perf note). We dial the real origin (undici pools by
 * origin and sets SNI/Host from it); the connector only rewrites the socket
 * target to the validated IP.
 *
 * Validation runs per *new* socket. A pooled/keep-alive socket is already bonded
 * to a validated IP, so reuse can only ever reach that same address — a DNS
 * rebind between requests cannot redirect a live connection, and the next fresh
 * connection re-resolves and re-validates. `resolveAndValidate` throws
 * {@link SsrfBlockedError} for a blocked or unresolvable host; undici propagates
 * it verbatim to the `request()` rejection, where the handler maps it to a 403
 * `blocked` (preserving the old upfront-check semantics).
 *
 * This is the ONE definition of the pinned transport: the fetch-proxy's
 * dispatcher and the exchange operation's
 * `customFetch` adapter both build on it, so the SSRF controls survive every
 * outbound hop this plane makes — an OAuth library's own fetch would not
 * inherit them.
 */
export function makeValidatingConnector(
  allowLoopback: boolean,
  timeoutMs: number,
): buildConnector.connector {
  const base = buildConnector({ timeout: timeoutMs });
  return function connect(opts, callback): void {
    resolveAndValidate(opts.hostname, allowLoopback).then(
      (targets) => {
        // Dial the validated addresses in resolver order; the first that
        // CONNECTS wins. A host legitimately publishes ::1 and 127.0.0.1 while
        // the service listens on one family, and a resolver that orders the
        // other family first made every call to addrs[0] dead (measured:
        // ECONNREFUSED ::1 on GitHub's runners against an IPv4-only dev
        // fixture). undici's own happy-eyeballs cannot help here — the pin
        // hands it a single IP literal — so the fallback is ours. Every
        // candidate was validated above, so whichever socket wins is bonded to
        // a checked address; a live connection is never re-pointed (the
        // anti-rebind property is per-connection, and the next fresh
        // connection re-resolves and re-validates).
        let index = 0;
        const attempt = (lastErr: Error): void => {
          const target = targets[index];
          index += 1;
          if (target === undefined) {
            // Unreachable: resolveAndValidate refuses an empty resolution.
            callback(lastErr, null);
            return;
          }
          // Dial the validated IP literal; keep SNI + cert identity on the real
          // hostname. undici leaves `servername` unset for the connector, so it
          // must be pinned here exactly as the old per-request `connect.servername`
          // did — otherwise the default connector would derive SNI from the IP.
          // An IP literal target has no DNS name to carry in SNI, and Node
          // rejects an IP in `servername`, so leave it unset for those.
          const requestedName = opts.servername ?? opts.hostname;
          const bareName =
            requestedName.startsWith("[") && requestedName.endsWith("]")
              ? requestedName.slice(1, -1)
              : requestedName;
          const servername = isIP(bareName) === 0 ? requestedName : undefined;
          base({ ...opts, hostname: target.address, servername }, (err, socket) => {
            // undici's failure path calls back with the error and NO socket,
            // sometimes one-arg (socket undefined), which is why the guard is
            // loose rather than `socket === null`.
            if (err !== null && err !== undefined) {
              attempt(err instanceof Error ? err : new Error(String(err)));
              return;
            }
            if (socket === null || socket === undefined) {
              attempt(new Error(`${target.address}: dial returned no socket`));
              return;
            }
            callback(null, socket);
          });
        };
        attempt(new Error(`${opts.hostname}: no validated address connected`));
      },
      (err: unknown) => callback(err instanceof Error ? err : new Error(String(err)), null),
    );
  };
}

/** An {@link Agent} over {@link makeValidatingConnector} — the pinned dispatcher. */
export function makePinnedDispatcher(allowLoopback: boolean, timeoutMs: number): Agent {
  return new Agent({
    connect: makeValidatingConnector(allowLoopback, timeoutMs),
  });
}
