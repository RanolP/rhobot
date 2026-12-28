// Opening an address of the public web and no other. A file of its own: what only downloads (the sound and picture tools, the
// watched pages) needs none of web_read (read.ts), and its checks are among the slowest.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

const MAX_REDIRECTS = 5;

export class WebReadError extends Error {
  override name = "WebReadError";
  /** final: no other reader may or could do better (a private address, a missing page). refused: the site turned this client away. */
  readonly final: boolean;
  readonly refused: boolean;
  readonly status: number | undefined;
  constructor(message: string, about: { final?: boolean; refused?: boolean; status?: number } = {}) {
    super(message);
    this.final = about.final === true;
    this.refused = about.refused === true;
    this.status = about.status;
  }
}

/** Loopback, private, link-local, CGNAT or unspecified: an address on this Mac or its network, not the public web. */
export function privateAddress(ip: string): boolean {
  const v = ip.toLowerCase().replace(/^\[|\]$/g, "");
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v);
  if (mapped) return privateAddress(mapped[1]!);
  // The same mapping as a URL writes it (::ffff:7f00:1).
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(v);
  if (hex) { const [hi, lo] = [parseInt(hex[1]!, 16), parseInt(hex[2]!, 16)]; return privateAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`); }
  if (isIP(v) === 4) {
    const [a, b] = v.split(".").map(Number) as [number, number];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (isIP(v) === 6) return v === "::" || v === "::1" || /^f[cd]/.test(v) || /^fe[89ab]/.test(v);
  return false;
}

type Resolve = (host: string) => Promise<string[]>;
const resolveHost: Resolve = async (h) => (await lookup(h, { all: true })).map((a) => a.address);

/** The addresses of a public host; throws when it is, or resolves to, one on this Mac or its network. Empty: it does not resolve. */
async function publicAddresses(hostname: string, resolve: Resolve): Promise<string[]> {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) throw new WebReadError(`rhobot does not open local addresses (${host}).`, { final: true });
  const addresses = isIP(host) ? [host] : await resolve(host).catch(() => [] as string[]);
  if (addresses.some(privateAddress)) throw new WebReadError(`rhobot does not open local or private network addresses (${host}).`, { final: true });
  return addresses;
}

/**
 * A page the agent picks the address of may not reach this Mac or its network (SSRF): an external page that injects
 * "read http://127.0.0.1:<port>/..." would otherwise get the answer of a local service back into the conversation.
 * Checked on every redirect hop, after DNS, so a public name pointing at 127.0.0.1 does not pass either.
 */
export async function assertPublicUrl(raw: string, resolve: Resolve = resolveHost): Promise<URL> {
  let url: URL;
  try { url = new URL(raw); } catch { throw new WebReadError(`Not a url: ${raw}`, { final: true }); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new WebReadError("web_read needs an http(s) url.", { final: true });
  await publicAddresses(url.hostname, resolve);
  return url;
}

/** Where the rendering browser may connect for a host: the same rule, held to the address that was checked. */
export async function publicAddress(host: string, resolve: Resolve = resolveHost): Promise<string> {
  const [address] = await publicAddresses(host, resolve);
  if (address === undefined) throw new WebReadError(`${host} does not resolve.`);
  return address;
}

/** Fetches a url, following redirects by hand so check (assertPublicUrl) sees every hop before it is opened. */
export async function followPublic(url: string, init: RequestInit = {}, get: typeof fetch = fetch, check: (url: string) => Promise<unknown> = assertPublicUrl): Promise<{ res: Response; finalUrl: string }> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await check(current);
    const res = await get(current, { ...init, redirect: "manual" });
    const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (!location) return { res, finalUrl: current };
    await res.body?.cancel();
    current = new URL(location, current).toString();
  }
  throw new WebReadError(`Too many redirects from ${url}.`);
}
