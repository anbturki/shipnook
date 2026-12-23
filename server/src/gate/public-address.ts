import { BlockList, isIP } from "node:net";

/**
 * Never dialled: the IANA IPv4 and IPv6 special-purpose address registries
 * (RFC 6890), multicast, and the cloud metadata addresses outside them.
 * IPv6 outside 2000::/3 is refused as a whole, so it needs no entries.
 */
const DENIED_IPV4 = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "168.63.129.16/32",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.31.196.0/24",
  "192.52.193.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "192.175.48.0/24",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4",
] as const;
const DENIED_IPV6 = [
  "2001::/23",
  "2001:db8::/32",
  "2002::/16",
  "2620:4f:8000::/48",
  "3fff::/20",
] as const;
/** RFC 4291 section 2.4: the only IPv6 range handed out to hosts on the internet. */
const GLOBAL_IPV6 = ["2000::/3"] as const;

function listOf(prefixes: readonly string[], family: "ipv4" | "ipv6") {
  const list = new BlockList();
  for (const prefix of prefixes) {
    const [network = "", bits] = prefix.split("/");
    list.addSubnet(network, Number(bits), family);
  }
  return list;
}

const deniedIPv4 = listOf(DENIED_IPV4, "ipv4");
const deniedIPv6 = listOf(DENIED_IPV6, "ipv6");
const globalIPv6 = listOf(GLOBAL_IPV6, "ipv6");

export type AddressCheck = (address: string) => boolean;

/** Whether an address may be dialled: a public one, outside the ranges the operator denies. */
export function createAddressCheck(denied: readonly string[]): AddressCheck {
  const isIPv6 = (range: string) => range.includes(":");
  const ownIPv4 = listOf(
    denied.filter((range) => !isIPv6(range)),
    "ipv4",
  );
  const ownIPv6 = listOf(denied.filter(isIPv6), "ipv6");
  return (address) => {
    const isDenied =
      isIP(address) === 4
        ? ownIPv4.check(address, "ipv4")
        : ownIPv6.check(address, "ipv6");
    return isPublicAddress(address) && !isDenied;
  };
}

/** An IPv4 address written as IPv6 (`::ffff:a.b.c.d`) is outside 2000::/3, so it is refused. */
function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !deniedIPv4.check(address, "ipv4");
  if (family !== 6 || address.includes("%")) return false;
  return (
    globalIPv6.check(address, "ipv6") && !deniedIPv6.check(address, "ipv6")
  );
}
