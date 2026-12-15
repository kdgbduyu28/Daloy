import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export type Resolver = (host: string) => Promise<string[]>;

const defaultResolve: Resolver = async (host) => (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((n, part) => (n << 8) + Number(part), 0) >>> 0;
}

const V4_BLOCKED: [string, number][] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, incl. cloud metadata
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, broadcast
];

function blockedV4(ip: string): boolean {
  const n = ipv4ToInt(ip);
  return V4_BLOCKED.some(([base, bits]) => (n & (bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0)) >>> 0 === ipv4ToInt(base));
}

function blockedV6(ip: string): boolean {
  const a = ip.toLowerCase();
  // IPv4-mapped (::ffff:1.2.3.4) and IPv4-compatible forms: judge the IPv4 address.
  const mapped = a.match(/^::(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return blockedV4(mapped[1]!);
  if (a === '::' || a === '::1') return true;
  const first = parseInt(a.split(':')[0] || '0', 16);
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((first & 0xff00) === 0xff00) return true; // multicast
  return false;
}

export function isPrivateAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return blockedV4(ip);
  if (kind === 6) return blockedV6(ip);
  return true;
}

const ALLOWED_PORTS = new Set(['', '443', '80', '8443']);

/**
 * May Daloy send webhooks to this URL? Checked when a subscription is saved and again before every
 * delivery, because a hostname can be pointed at an internal address after it was accepted.
 */
export async function checkWebhookUrl(
  raw: string,
  opts: { allowPrivate: boolean; resolve?: Resolver },
): Promise<{ ok: true } | { ok: false; reason: string }> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, reason: 'not a valid URL' };
  }
  if (u.protocol !== 'https:' && !(opts.allowPrivate && u.protocol === 'http:')) return { ok: false, reason: 'must use https' };
  if (u.username || u.password) return { ok: false, reason: 'must not contain credentials' };
  if (raw.length > 2000) return { ok: false, reason: 'too long' };
  if (opts.allowPrivate) return { ok: true };
  if (!ALLOWED_PORTS.has(u.port)) return { ok: false, reason: 'port must be 443, 80 or 8443' };
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) {
    return { ok: false, reason: 'host is not public' };
  }
  let addrs: string[];
  try {
    addrs = isIP(host) ? [host] : await (opts.resolve ?? defaultResolve)(host);
  } catch {
    return { ok: false, reason: 'host does not resolve' };
  }
  if (addrs.length === 0) return { ok: false, reason: 'host does not resolve' };
  if (addrs.some(isPrivateAddress)) return { ok: false, reason: 'host resolves to a private or reserved address' };
  return { ok: true };
}

type LookupAddress = { address: string; family: number };
type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/**
 * A `lookup` for net/tls connections that refuses private and reserved addresses at connect time.
 *
 * checkWebhookUrl vets the host first, but fetch would resolve it again when it connects, so a
 * hostname with a short TTL could answer with a public address for the check and an internal one
 * for the connection (DNS rebinding). Connecting through this lookup means the address that is
 * checked is the address that is dialled. The URL's hostname is untouched, so the Host header and
 * TLS SNI/certificate checks still use it.
 */
export function guardedLookup(opts: { allowPrivate: boolean; resolve?: Resolver }) {
  return (hostname: string, options: { all?: boolean } | number | undefined, callback: LookupCallback): void => {
    const all = typeof options === 'object' && options !== null && options.all === true;
    const host = hostname.replace(/^\[|\]$/g, '');
    const resolving = isIP(host) ? Promise.resolve([host]) : (opts.resolve ?? defaultResolve)(host);
    resolving.then(
      (addrs) => {
        if (addrs.length === 0) {
          callback(Object.assign(new Error(`${host} does not resolve`), { code: 'ENOTFOUND' }), '');
          return;
        }
        if (!opts.allowPrivate) {
          const bad = addrs.find(isPrivateAddress);
          if (bad !== undefined) {
            callback(Object.assign(new Error(`url_not_allowed: ${host} resolves to a private or reserved address`), { code: 'EPRIVATEADDR' }), '');
            return;
          }
        }
        const list = addrs.map((address) => ({ address, family: isIP(address) }));
        if (all) callback(null, list);
        else callback(null, list[0]!.address, list[0]!.family);
      },
      (err: NodeJS.ErrnoException) => callback(err, ''),
    );
  };
}
