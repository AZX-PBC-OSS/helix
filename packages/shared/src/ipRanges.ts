/** Parse an IPv4 dotted quad to its 32-bit integer, or null if not IPv4. */
function ipv4ToInt(ip: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const o = m.slice(1).map(Number);
  if (o.some((n) => n > 255)) return null;
  return ((o[0]! << 24) | (o[1]! << 16) | (o[2]! << 8) | o[3]!) >>> 0;
}

function inV4Cidr(ipInt: number, base: string, bits: number): boolean {
  const baseInt = ipv4ToInt(base)!;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

/** IPv4 ranges that must never be reachable through the proxy. */
const V4_BLOCKED: [string, number][] = [
  ["0.0.0.0", 8], // "this host"
  ["10.0.0.0", 8], // RFC 1918
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local — includes 169.254.169.254 (IMDS)
  ["172.16.0.0", 12], // RFC 1918
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.168.0.0", 16], // RFC 1918
  ["198.18.0.0", 15], // benchmarking
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved
];

/** True if a 32-bit IPv4 integer falls in any blocked v4 range. */
function isBlockedV4Int(ipInt: number): boolean {
  return V4_BLOCKED.some(([base, bits]) => inV4Cidr(ipInt, base, bits));
}

const MAX128 = (1n << 128n) - 1n;

/**
 * Expand a format-valid IPv6 literal to its 128-bit value. Precondition: the
 * caller has validated the IPv6 literal, so we only expand — we do not
 * re-validate. `isIP` accepts a `%zone` suffix (only ever on non-global scopes,
 * which the blocklist catches regardless), so strip it before parsing.
 *
 * A textual embedded-IPv4 tail (`::a.b.c.d`, `::ffff:a.b.c.d`) is folded into two
 * hex groups via the existing {@link ipv4ToInt}, keeping all v4 parsing in one
 * place. Hex forms (`::ffff:7f00:1`) need no special handling — the WHATWG URL
 * parser normalizes dotted-mapped literals to hex anyway, so hex is the form that
 * actually arrives.
 */
function ipv6ToBigInt(ip: string): bigint {
  const bare = ip.includes("%") ? ip.slice(0, ip.indexOf("%")) : ip;

  // Fold a trailing dotted-quad (the last colon-group containing a ".") into hex.
  const lastColon = bare.lastIndexOf(":");
  const tail = bare.slice(lastColon + 1);
  let text = bare;
  if (tail.includes(".")) {
    const v4 = ipv4ToInt(tail);
    if (v4 !== null) {
      const hi = (v4 >>> 16).toString(16);
      const lo = (v4 & 0xffff).toString(16);
      text = `${bare.slice(0, lastColon + 1)}${hi}:${lo}`;
    }
  }

  let groups: string[];
  if (text.includes("::")) {
    const [head, rest] = text.split("::");
    const headParts = head ? head.split(":") : [];
    const tailParts = rest ? rest.split(":") : [];
    const fill = 8 - headParts.length - tailParts.length;
    groups = [...headParts, ...Array<string>(fill).fill("0"), ...tailParts];
  } else {
    groups = text.split(":");
  }

  return groups.reduce((acc, g) => (acc << 16n) | BigInt(parseInt(g || "0", 16)), 0n);
}

function inV6Cidr(val: bigint, base: bigint, bits: number): boolean {
  const mask = bits === 0 ? 0n : (~0n << BigInt(128 - bits)) & MAX128;
  return (val & mask) === (base & mask);
}

/**
 * IPv6 ranges (IANA IPv6 Special-Purpose Registry) that must never be reachable.
 * Embedded-IPv4 forms (`::ffff:/96` mapped, `64:ff9b::/96` NAT64, `::/96` compat)
 * are handled by extraction in {@link isBlockedIpLiteral}, not here, so a *public*
 * embedded target stays allowed while an internal one is blocked.
 */
const V6_BLOCKED: [string, number][] = [
  ["::1", 128], // loopback (also caught by ::/96 extraction — kept for clarity)
  ["::", 128], // unspecified (ditto)
  ["fe80::", 10], // link-local — fixes the old `fe80`-prefix miss (e.g. fea0::1)
  ["fec0::", 10], // site-local (deprecated, RFC 3879)
  ["fc00::", 7], // unique-local (ULA)
  ["64:ff9b:1::", 48], // NAT64 local-use (RFC 8215) — block wholesale
  ["100::", 64], // discard-only (RFC 6666)
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4 (deprecated, RFC 7526)
  ["2001::", 23], // Teredo / ORCHIDv2 / benchmarking (defense-in-depth)
  ["ff00::", 8], // multicast (parity with v4 224.0.0.0/4)
];

// Parse the blocklist bases to their numeric values once, at module load.
const V6_BLOCKED_NUM: [bigint, number][] = V6_BLOCKED.map(([base, bits]) => [
  ipv6ToBigInt(base),
  bits,
]);

const V6_MAPPED = ipv6ToBigInt("::ffff:0:0"); // ::ffff:0:0/96
const V6_NAT64 = ipv6ToBigInt("64:ff9b::"); // 64:ff9b::/96

/** Classify an IP literal after URL parsing or socket address-family detection. */
export function isBlockedIpLiteral(ip: string, family: 4 | 6): boolean {
  if (family === 4) {
    const v4 = ipv4ToInt(ip);
    return v4 === null || isBlockedV4Int(v4);
  }

  const val = ipv6ToBigInt(ip);
  // Extract the embedded IPv4 and re-check it, regardless of hex/dotted notation.
  if (inV6Cidr(val, V6_MAPPED, 96)) return isBlockedV4Int(Number(val & 0xffffffffn)); // ::ffff:a.b.c.d
  if (inV6Cidr(val, V6_NAT64, 96)) return isBlockedV4Int(Number(val & 0xffffffffn)); // 64:ff9b::a.b.c.d
  if (val >> 32n === 0n) return isBlockedV4Int(Number(val)); // ::a.b.c.d compat (covers ::, ::1)
  return V6_BLOCKED_NUM.some(([base, bits]) => inV6Cidr(val, base, bits));
}
