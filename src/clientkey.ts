/**
 * What the per-client limits count: the address for IPv4, and its /64 network
 * for IPv6. A home or a server is normally given a whole /64, so its single
 * addresses say nothing about who is asking. An IPv4 address written as IPv6
 * (`::ffff:203.0.113.7`) counts as the IPv4 address.
 */
export function clientKey(ip: string): string {
  if (!ip.includes(":")) return ip;
  if (ip.includes(".")) return ip.slice(ip.lastIndexOf(":") + 1);
  const [head = "", tail] = ip.split("::");
  const groups = head === "" ? [] : head.split(":");
  if (tail !== undefined) {
    const rest = tail === "" ? [] : tail.split(":");
    while (groups.length + rest.length < 8) groups.push("0");
    groups.push(...rest);
  }
  const network = groups
    .slice(0, 4)
    .map((g) => (parseInt(g, 16) || 0).toString(16));
  return `${network.join(":")}::/64`;
}
