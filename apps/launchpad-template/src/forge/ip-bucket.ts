/**
 * LOCKED ZONE. SERVER ONLY. Rate-limit key of a client address, shared by the per-IP limits of
 * `/api/upload` (`create/server-guards.ts`) and the per-client limits of the FORGE site Worker
 * (`worker/site-worker.ts`). Pure: no import, so the site Worker can load it at startup without
 * evaluating the route handlers.
 */

const MAX_IP_CHARS = 45;
const IPV4_RE = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/** The eight 16-bit groups of an IPv6 address (embedded IPv4 tail accepted), or null. */
function ipv6Groups(address: string): number[] | null {
  let text = address.toLowerCase();
  const lastColon = text.lastIndexOf(':');
  if (lastColon < 0) return null;
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    if (!IPV4_RE.test(tail)) return null;
    const [a, b, c, d] = tail.split('.').map(Number) as [number, number, number, number];
    const hex = (hi: number, lo: number) => ((hi << 8) | lo).toString(16);
    text = `${text.slice(0, lastColon + 1)}${hex(a, b)}:${hex(c, d)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parse = (part: string): number[] | null => {
    if (part === '') return [];
    const out: number[] = [];
    for (const group of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
      out.push(parseInt(group, 16));
    }
    return out;
  };
  const head = parse(halves[0] ?? '');
  const rest = halves.length === 2 ? parse(halves[1] ?? '') : [];
  if (head === null || rest === null) return null;
  const known = head.length + rest.length;
  if (halves.length === 1) return known === 8 ? head : null;
  if (known > 7) return null;
  return [...head, ...new Array<number>(8 - known).fill(0), ...rest];
}

/**
 * Rate-limit key of one address: an IPv4 address as is, an IPv6 address by its /64 prefix (one
 * subscriber line usually holds a whole /64; keying on the full address would let one client
 * rotate through 2^64 keys), an IPv4-mapped IPv6 address (`::ffff:a.b.c.d`) as its IPv4 address.
 * Null for anything that is not an IP address. Same keys as the FORGE web app (`client-ip.ts`).
 */
export function ipBucket(address: string): string | null {
  const value = address.trim();
  if (value.length === 0 || value.length > MAX_IP_CHARS) return null;
  if (IPV4_RE.test(value)) return value;
  if (!value.includes(':')) return null;
  const groups = ipv6Groups(value);
  if (groups === null) return null;
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    const [hi, lo] = [groups[6] ?? 0, groups[7] ?? 0];
    return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  }
  return `${groups
    .slice(0, 4)
    .map((g) => g.toString(16))
    .join(':')}::/64`;
}
