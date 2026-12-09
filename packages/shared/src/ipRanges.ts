import ipaddr from "ipaddr.js";

const V4_LOOPBACK = ipaddr.IPv4.parseCIDR("127.0.0.0/8");
const V6_LOOPBACK = ipaddr.IPv6.parseCIDR("::1/128");

const V4_BLOCKED = [
  "0.0.0.0/8", // this network
  "10.0.0.0/8", // private
  "100.64.0.0/10", // carrier-grade NAT
  "169.254.0.0/16", // link-local, including cloud metadata
  "172.16.0.0/12", // private
  "192.0.0.0/24", // IETF protocol assignments
  "192.168.0.0/16", // private
  "198.18.0.0/15", // benchmarking
  "224.0.0.0/4", // multicast
  "240.0.0.0/4", // reserved
].map((cidr) => ipaddr.IPv4.parseCIDR(cidr));

const V6_MAPPED = ipaddr.IPv6.parseCIDR("::ffff:0:0/96");
const V6_NAT64 = ipaddr.IPv6.parseCIDR("64:ff9b::/96");
const V6_GLOBAL_UNICAST = ipaddr.IPv6.parseCIDR("2000::/3");
const V6_BLOCKED_WITHIN_GLOBAL = [
  "2001::/23", // IETF protocol assignments, including Teredo
  "2001:db8::/32", // documentation
  "2002::/16", // 6to4
  "3fff::/20", // documentation (RFC 9637)
].map((cidr) => ipaddr.IPv6.parseCIDR(cidr));

function isBlockedV4(address: ipaddr.IPv4, allowLoopback: boolean): boolean {
  if (address.match(V4_LOOPBACK)) return !allowLoopback;
  return V4_BLOCKED.some((range) => address.match(range));
}

/** Classify a URL hostname literal or a socket address without resolving DNS. */
export function isBlockedIpLiteral(ip: string, family: 4 | 6, allowLoopback = false): boolean {
  try {
    if (family === 4) {
      const address = ipaddr.IPv4.parse(ip);
      // The URL parser has already canonicalized alternate IPv4 spellings.
      return address.toString() !== ip || isBlockedV4(address, allowLoopback);
    }

    // ipaddr.js rewrites deprecated ::a.b.c.d to ::ffff:a.b.c.d. Refuse
    // that spelling just as we refuse its hexadecimal equivalent in ::/96.
    if (/^::\d+\./.test(ip)) return true;
    const address = ipaddr.IPv6.parse(ip);
    if (allowLoopback && address.match(V6_LOOPBACK)) return false;
    if (address.match(V6_MAPPED) || address.match(V6_NAT64)) {
      // The dev exception applies only to native loopback destinations.
      return isBlockedV4(new ipaddr.IPv4(address.toByteArray().slice(-4)), false);
    }
    return (
      !address.match(V6_GLOBAL_UNICAST) ||
      V6_BLOCKED_WITHIN_GLOBAL.some((range) => address.match(range))
    );
  } catch {
    return true;
  }
}
