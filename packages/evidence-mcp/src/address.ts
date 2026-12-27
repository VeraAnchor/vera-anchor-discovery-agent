// Which resolved addresses the Explorer transport may connect to (05 rows 7-8). Pure: text in, yes or no out. An address is
// public only when it parses strictly and lies in globally reachable unicast space. Anything unclear is not public.

type Range = readonly [base: readonly number[], prefix: number];

// IPv4 space that is not globally reachable unicast, after the IANA special-purpose registry.
const V4_REFUSED: readonly Range[] = [
  [[0, 0, 0, 0], 8], [[10, 0, 0, 0], 8], [[100, 64, 0, 0], 10], [[127, 0, 0, 0], 8], [[169, 254, 0, 0], 16], [[172, 16, 0, 0], 12],
  [[192, 0, 0, 0], 24], [[192, 0, 2, 0], 24], [[192, 31, 196, 0], 24], [[192, 52, 193, 0], 24], [[192, 88, 99, 0], 24],
  [[192, 168, 0, 0], 16], [[192, 175, 48, 0], 24], [[198, 18, 0, 0], 15], [[198, 51, 100, 0], 24], [[203, 0, 113, 0], 24],
  // Multicast, reserved and broadcast.
  [[224, 0, 0, 0], 3],
];

// IPv6 is an allowlist: 2000::/3, the only space assigned to global unicast, without its special parts. So loopback,
// unspecified, mapped, NAT64, unique local, link-local and multicast addresses are all refused without being named.
const V6_GLOBAL: Range = [[0x20], 3];
const V6_REFUSED: readonly Range[] = [
  [[0x20, 0x01, 0x00], 23], // protocol assignments: Teredo, ORCHID, benchmarking
  [[0x20, 0x01, 0x0d, 0xb8], 32], // documentation
  [[0x20, 0x02], 16], // 6to4: carries an IPv4 address
  [[0x26, 0x20, 0x00, 0x4f, 0x80, 0x00], 48], // AS112
  [[0x3f, 0xff, 0x00], 20], // documentation
];

function within(address: readonly number[], [base, prefix]: Range): boolean {
  for (let bit = 0; bit < prefix; bit += 8) {
    const mask = prefix - bit >= 8 ? 0xff : (0xff << (8 - (prefix - bit))) & 0xff;
    if (((address[bit / 8] ?? 0) & mask) !== ((base[bit / 8] ?? 0) & mask)) return false;
  }
  return true;
}

// Four decimal parts without leading zeros. Null for anything else, the shorthand and octal forms included.
function parseV4(text: string): number[] | null {
  const parts = text.split(".");
  if (parts.length !== 4 || !parts.every((p) => /^(?:0|[1-9][0-9]{0,2})$/.test(p) && Number(p) <= 255)) return null;
  return parts.map(Number);
}

// Colon-separated hexadecimal groups with at most one "::". No zone and no embedded IPv4 part: neither form occurs in
// global unicast space, so null (not public) is the right answer for both.
function parseV6(text: string): number[] | null {
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const groups = halves.map((h) => (h === "" ? [] : h.split(":")));
  if (!groups.every((g) => g.every((x) => /^[0-9a-fA-F]{1,4}$/.test(x)))) return null;
  const head = groups[0] ?? [];
  const tail = groups[1] ?? [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  return [...head, ...Array<string>(missing).fill("0"), ...tail].flatMap((g) => {
    const v = Number.parseInt(g, 16);
    return [v >> 8, v & 0xff];
  });
}

export function isPublicIPv4(text: unknown): boolean {
  const a = typeof text === "string" ? parseV4(text) : null;
  return a !== null && !V4_REFUSED.some((r) => within(a, r));
}

export function isPublicIPv6(text: unknown): boolean {
  const a = typeof text === "string" ? parseV6(text) : null;
  return a !== null && within(a, V6_GLOBAL) && !V6_REFUSED.some((r) => within(a, r));
}
