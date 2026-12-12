/**
 * Standard unsubscribe for mail in the user's Fastmail box: the List-Unsubscribe header (RFC 2369) and its one-click
 * form (RFC 8058, List-Unsubscribe-Post: List-Unsubscribe=One-Click), the same headers Fastmail's own Unsubscribe button
 * reads. The Fastmail MCP server shows no headers, so they are read over JMAP with an API token the user hands over
 * (secret FASTMAIL_TOKEN_SECRET, read-only mail access is enough). Only one-click is done here: a bare https link may be a
 * page that wants clicks, and a mailto needs a send, so both are returned for the user instead.
 */

export const FASTMAIL_TOKEN_SECRET = "fastmail-api-token";
const SESSION_URL = "https://api.fastmail.com/jmap/session";
const MAIL = "urn:ietf:params:jmap:mail";

export type UnsubscribeInfo = {
  id: string;
  subject?: string;
  from?: string;
  /** RFC 8058 one-click is offered: oneClickUrl takes a POST and nothing else is needed. */
  oneClick: boolean;
  oneClickUrl?: string;
  /** Other targets from the header, for the user to open (https pages) or send to (mailto). */
  links: string[];
  /** The List-Id header (RFC 2919) without angle brackets: the mailing list, steadier than the sender address. */
  listId?: string;
  notFound?: true;
};

type Fetch = typeof fetch;
type Deps = { token: () => Promise<string | undefined>; fetch?: Fetch };

async function jmap(deps: Deps): Promise<{ call: (calls: unknown[]) => Promise<unknown[]>; accountId: string }> {
  const token = await deps.token();
  if (!token) throw new Error(`no Fastmail API token: ask the user once with secret_request "${FASTMAIL_TOKEN_SECRET}" (made at https://app.fastmail.com/settings/security/tokens, read-only Email access is enough), then call again`);
  const f = deps.fetch ?? fetch;
  const auth = { Authorization: `Bearer ${token}` };
  const sessionRes = await f(SESSION_URL, { headers: auth });
  if (!sessionRes.ok) throw new Error(`Fastmail JMAP session failed: HTTP ${sessionRes.status} (the token may be revoked or lack mail access)`);
  const session = (await sessionRes.json()) as { apiUrl?: string; primaryAccounts?: Record<string, string> };
  const accountId = session.primaryAccounts?.[MAIL];
  if (!session.apiUrl || !accountId) throw new Error("Fastmail JMAP session has no mail account for this token");
  const apiUrl = session.apiUrl;
  return {
    accountId,
    call: async (calls) => {
      const res = await f(apiUrl, { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ using: ["urn:ietf:params:jmap:core", MAIL], methodCalls: calls }) });
      if (!res.ok) throw new Error(`Fastmail JMAP call failed: HTTP ${res.status}`);
      const body = (await res.json()) as { methodResponses?: unknown[] };
      return body.methodResponses ?? [];
    },
  };
}

/** A URL a POST may go to: https on a public host name (the sender wrote it, so no loopback, private or bare IP hosts). */
export function safeOneClickUrl(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:") return undefined;
  const host = url.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return undefined;
  if (/^[\d.]+$/.test(host) || host.includes(":") || host.startsWith("[")) return undefined;
  if (!host.includes(".")) return undefined;
  return url.toString();
}

function sender(from: unknown): string | undefined {
  const a = Array.isArray(from) ? (from[0] as { name?: string | null; email?: string } | undefined) : undefined;
  if (!a) return undefined;
  return a.name ? `${a.name} <${a.email ?? ""}>` : a.email;
}

/** The unsubscribe options of each email, by its Fastmail id. */
export async function unsubscribeInfo(ids: string[], deps: Deps): Promise<UnsubscribeInfo[]> {
  const { call, accountId } = await jmap(deps);
  const [response] = await call([["Email/get", { accountId, ids, properties: ["id", "subject", "from", "header:List-Unsubscribe:asURLs", "header:List-Unsubscribe-Post:asText", "header:List-Id:asText"] }, "0"]]);
  const [name, result] = (response ?? []) as [string, { list?: Record<string, unknown>[]; notFound?: string[]; description?: string }];
  if (name === "error") throw new Error(`Fastmail Email/get error: ${JSON.stringify(result)}`);
  const out: UnsubscribeInfo[] = [];
  for (const e of result.list ?? []) {
    const urls = ((e["header:List-Unsubscribe:asURLs"] as string[] | null | undefined) ?? []).filter((u) => typeof u === "string");
    const post = String(e["header:List-Unsubscribe-Post:asText"] ?? "").trim();
    const oneClickHeader = /^List-Unsubscribe\s*=\s*One-Click$/i.test(post);
    const oneClickUrl = oneClickHeader ? urls.map(safeOneClickUrl).find((u): u is string => u !== undefined) : undefined;
    const subject = typeof e["subject"] === "string" ? e["subject"] : undefined;
    const from = sender(e["from"]);
    const rawListId = String(e["header:List-Id:asText"] ?? "").trim();
    const listId = (/<([^>]+)>/.exec(rawListId)?.[1] ?? rawListId).trim() || undefined;
    out.push({ id: String(e["id"]), ...(subject === undefined ? {} : { subject }), ...(from === undefined ? {} : { from }), oneClick: oneClickUrl !== undefined, ...(oneClickUrl === undefined ? {} : { oneClickUrl }), links: urls.filter((u) => u !== oneClickUrl), ...(listId === undefined ? {} : { listId }) });
  }
  for (const id of result.notFound ?? []) out.push({ id, oneClick: false, links: [], notFound: true });
  return out;
}

/** RFC 8058 one-click unsubscribe of one email: a POST of List-Unsubscribe=One-Click to its https target, no cookies. */
export async function unsubscribeOneClick(id: string, deps: Deps): Promise<{ id: string; ok: boolean; status?: number; url?: string; reason?: string; links?: string[] }> {
  const [info] = await unsubscribeInfo([id], deps);
  if (info === undefined || info.notFound) return { id, ok: false, reason: "email not found" };
  if (!info.oneClick || info.oneClickUrl === undefined) return { id, ok: false, reason: "no standard one-click unsubscribe; give the user the links to open", links: info.links };
  const f = deps.fetch ?? fetch;
  const res = await f(info.oneClickUrl, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click", redirect: "follow", signal: AbortSignal.timeout(20_000) });
  return { id, ok: res.ok, status: res.status, url: new URL(info.oneClickUrl).origin, ...(res.ok ? {} : { reason: `the sender's server answered HTTP ${res.status}` }) };
}
