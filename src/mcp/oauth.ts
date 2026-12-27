import { createHash, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { SecretStore } from "../config/secrets.ts";

/** The redirect URI is registered with the client, so a login uses a fixed port. */
export const CALLBACK_PORT = 8765;

export class McpOAuthError extends Error {}

/** resource and scopes come from the protected-resource metadata; some authorization servers refuse an authorize request without them. */
export type Endpoints = { register: string; authorize: string; token: string; resource?: string; scopes?: string };
/** Everything the keychain holds for one OAuth-protected MCP server, as one JSON secret: never in settings. */
export type McpCredentials = {
  client_id: string;
  endpoints: Endpoints;
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  /** Seconds since the epoch. */
  obtained_at?: number;
  scope?: string;
  /** The redirect URI the client was registered with; absent: the local callback of older logins. */
  redirect_uri?: string;
  /** Secret of a static (user-created) client; absent for a dynamically registered public client. */
  client_secret?: string;
};

/** A client the user created at the provider (Google has no Dynamic Client Registration). */
export type StaticClient = { client_id: string; client_secret?: string; /** The loopback port the client is registered for (its redirect is http://localhost:<port>/callback). */ callback_port?: number };

/**
 * Reads a static client from what the user pasted: the JSON a provider's console downloads ({"web": {...}} or
 * {"installed": {...}} for Google) or a bare {"client_id", "client_secret"}. undefined when it holds no client_id.
 */
export function parseStaticClient(raw: string | undefined): StaticClient | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const outer = asRecord(json);
  const inner = asRecord(outer["web"] ?? outer["installed"] ?? outer);
  const id = inner["client_id"];
  const secret = inner["client_secret"];
  if (typeof id !== "string" || id === "") return undefined;
  return { client_id: id, ...(typeof secret === "string" && secret !== "" ? { client_secret: secret } : {}) };
}
export type McpOAuthOptions = {
  store: SecretStore;
  mcpUrl: string;
  /** Keychain name of the credentials JSON. */
  secretName: string;
  /** client_name sent at registration. */
  clientName: string;
  /** Cloudflare fronts some MCP hosts and refuses the default fetch agent; any named agent gets through. */
  userAgent: string;
  /** Which advertised scopes to ask for; absent keeps every one. */
  wantedScope?: (scope: string) => boolean;
  /** Name used in error texts; defaults to clientName. */
  label?: string;
  /** Sentence naming where to log in, used in error texts. */
  loginHint?: string;
  /** The static client to use instead of registering one; consulted at each login. */
  staticClient?: () => Promise<StaticClient | undefined>;
  fetch?: Fetch;
  now?: () => number;
};

/** Where the authorization code of one login comes back: the redirect URI to register and the result once it arrives. */
export type OAuthCallback = { redirect: string; arrived: Promise<{ code?: string; error?: string }>; close(): void };
/** Builds the callback of a login from its state (the callback must reject any other state). */
export type OAuthCallbackFactory = (state: string) => OAuthCallback | Promise<OAuthCallback>;

/** The result a callback query (the redirect's search params) carries for a login waiting on state. */
export function callbackResult(query: URLSearchParams, state: string): { code?: string; error?: string } {
  if (query.has("error")) return { error: `authorization error: ${query.get("error")} ${query.get("error_description") ?? ""}` };
  if (query.get("state") !== state) return { error: "state mismatch: possible CSRF, aborting" };
  return { code: query.get("code") ?? "" };
}

/** The default callback: a local HTTP server on 127.0.0.1 (the redirect names localhost), reachable only from the host's own browser. */
const pendingLocal = new Map<string, (result: { code?: string; error?: string }) => void>();

/**
 * Finishes a loopback login from the redirect URL the user copied out of a browser on another device
 * (the localhost page does not open there, but its address carries code and state).
 */
export function pasteCallback(redirectUrl: string): { ok: boolean; error?: string } {
  let query: URLSearchParams;
  try {
    query = new URL(redirectUrl.trim()).searchParams;
  } catch {
    return { ok: false, error: "not a URL" };
  }
  const finish = pendingLocal.get(query.get("state") ?? "");
  if (finish === undefined) return { ok: false, error: "no login waiting for this state (expired or already finished)" };
  finish(callbackResult(query, query.get("state") ?? ""));
  return { ok: true };
}

export function localCallback(port = CALLBACK_PORT): OAuthCallbackFactory {
  return async (state) => {
    // Loaded at a login only: it is a fifth of what loading every tool costs.
    const { createServer } = await import("node:http");
    let resolveArrived: (result: { code?: string; error?: string }) => void = () => undefined;
    const arrived = new Promise<{ code?: string; error?: string }>((resolve) => (resolveArrived = resolve));
    const finish = (result: { code?: string; error?: string }) => { pendingLocal.delete(state); resolveArrived(result); };
    pendingLocal.set(state, finish);
    const server = createServer((req, res) => {
      const result = callbackResult(new URL(req.url ?? "/", "http://127.0.0.1").searchParams, state);
      res.writeHead(result.error ? 400 : 200, { "Content-Type": "text/plain; charset=utf-8" }).end(result.error ?? "Authorized. You can close this tab.");
      finish(result);
    });
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", resolve));
    return {
      redirect: `http://localhost:${(server.address() as AddressInfo).port}/callback`,
      arrived,
      close: () => { pendingLocal.delete(state); server.close(); server.closeAllConnections(); },
    };
  };
}

type Fetch = typeof fetch;
const b64url = (buffer: Buffer) => buffer.toString("base64url");

/** Status and body text of a response; a rejection keeps its body because the endpoints name the exact field they refused. */
async function read(response: Response): Promise<{ status: number; text: string; json: unknown }> {
  const text = await response.text();
  let json: unknown = text;
  try {
    json = text.trim() === "" ? {} : JSON.parse(text);
  } catch {
    // not JSON: the text stays as the body
  }
  return { status: response.status, text, json };
}

const asRecord = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {});

/**
 * Dynamic Client Registration plus PKCE against the Atlassian MCP endpoint: no app to register and no secret to keep.
 * The first login registers a public client; the refresh token renews access silently afterwards.
 */
export class McpOAuth<C extends McpCredentials = McpCredentials> {
  readonly #store: SecretStore;
  readonly #secretName: string;
  readonly #clientName: string;
  readonly #userAgent: string;
  readonly #label: string;
  readonly #loginHint: string;
  readonly #wantedScope: (scope: string) => boolean;
  readonly #mcpUrl: string;
  readonly #fetch: Fetch;
  readonly #now: () => number;
  readonly #staticClient: () => Promise<StaticClient | undefined>;
  #refreshing: Promise<C> | undefined;
  #refreshError: string | undefined;

  constructor(options: McpOAuthOptions) {
    this.#store = options.store;
    this.#secretName = options.secretName;
    this.#clientName = options.clientName;
    this.#userAgent = options.userAgent;
    this.#label = options.label ?? options.clientName;
    this.#loginHint = options.loginHint ?? "log in from the control panel";
    this.#wantedScope = options.wantedScope ?? (() => true);
    this.#mcpUrl = options.mcpUrl;
    this.#fetch = options.fetch ?? fetch;
    this.#now = options.now ?? Date.now;
    this.#staticClient = options.staticClient ?? (async () => undefined);
  }

  async credentials(): Promise<C | undefined> {
    const raw = await this.#store.get(this.#secretName);
    return raw === undefined ? undefined : (JSON.parse(raw) as C);
  }

  async save(credentials: C): Promise<void> {
    await this.#store.set(this.#secretName, JSON.stringify(credentials));
    this.#refreshError = undefined;
  }

  /** A valid access token: the stored one, or a refreshed one when it expires within a minute. */
  async accessToken(): Promise<string> {
    const creds = await this.credentials();
    if (!creds) throw new McpOAuthError(`no ${this.#label} credentials: ${this.#loginHint}`);
    const expiry = (creds.obtained_at ?? 0) + (creds.expires_in ?? 0);
    if (!creds.access_token || (creds.obtained_at !== undefined && this.#now() / 1000 > expiry - 60)) return (await this.refresh()).access_token as string;
    return creds.access_token;
  }

  /** Exchanges the refresh token for a new access token; concurrent callers share one exchange. */
  refresh(): Promise<C> {
    this.#refreshing ??= this.#doRefresh()
      .then(
        (creds) => ((this.#refreshError = undefined), creds),
        (error: unknown) => {
          this.#refreshError = error instanceof Error ? error.message : String(error);
          throw error;
        },
      )
      .finally(() => (this.#refreshing = undefined));
    return this.#refreshing;
  }

  /** Whether a login is stored, and whether the last token refresh failed. */
  async status(): Promise<{ state: "not-logged-in" | "ok" | "refresh-failing"; error?: string }> {
    if (!(await this.credentials())) return { state: "not-logged-in" };
    return this.#refreshError === undefined ? { state: "ok" } : { state: "refresh-failing", error: this.#refreshError };
  }

  async #doRefresh(): Promise<C> {
    const creds = await this.credentials();
    if (!creds?.refresh_token) throw new McpOAuthError(`no ${this.#label} refresh token: ${this.#loginHint}`);
    const { status, json, text } = await this.#form(creds.endpoints.token, { grant_type: "refresh_token", refresh_token: creds.refresh_token, client_id: creds.client_id, ...(creds.client_secret ? { client_secret: creds.client_secret } : {}), ...(creds.endpoints.resource ? { resource: creds.endpoints.resource } : {}) });
    if (status !== 200 || typeof asRecord(json)["access_token"] !== "string") throw new McpOAuthError(`${this.#label} token refresh failed: HTTP ${status}\n${text.slice(0, 400)}\n  ${this.#loginHint.replace(/^log in/, "log in again")}`);
    const next: C = { ...creds, ...(json as Partial<C>), obtained_at: Math.floor(this.#now() / 1000) };
    await this.save(next);
    return next;
  }

  /**
   * Finds the authorization server of the MCP resource: the protected-resource metadata (RFC 9728, named by the 401's
   * WWW-Authenticate or at its well-known path), then that server's metadata (RFC 8414). Nothing about v2's URLs is assumed.
   */
  async discover(): Promise<Endpoints> {
    const url = new URL(this.#mcpUrl);
    const candidates: string[] = [];
    const probe = await this.#fetch(this.#mcpUrl, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "User-Agent": this.#userAgent }, body: "{}" });
    const challenge = /resource_metadata="([^"]+)"/.exec(probe.headers.get("www-authenticate") ?? "");
    await probe.text();
    if (challenge?.[1]) candidates.push(challenge[1]);
    candidates.push(`${url.origin}/.well-known/oauth-protected-resource${url.pathname}`, `${url.origin}/.well-known/oauth-protected-resource`);
    let issuer: string | undefined;
    let resource: Pick<Endpoints, "resource" | "scopes"> = {};
    for (const candidate of candidates) {
      const { status, json } = await this.#get(candidate);
      const prm = asRecord(json);
      const servers = prm["authorization_servers"];
      if (status === 200 && Array.isArray(servers) && typeof servers[0] === "string") {
        issuer = servers[0];
        const supported = prm["scopes_supported"];
        if (typeof prm["resource"] === "string") resource.resource = prm["resource"];
        if (Array.isArray(supported)) resource.scopes = supported.filter((s): s is string => typeof s === "string" && this.#wantedScope(s)).join(" ");
        break;
      }
    }
    if (!issuer) throw new McpOAuthError(`cannot find the authorization server of ${this.#mcpUrl}: tried ${candidates.join(", ")}`);
    const base = new URL(issuer);
    const metadataUrls = [`${base.origin}/.well-known/oauth-authorization-server${base.pathname === "/" ? "" : base.pathname}`, `${base.origin}/.well-known/oauth-authorization-server`];
    for (const metadataUrl of metadataUrls) {
      const { status, json } = await this.#get(metadataUrl);
      const meta = asRecord(json);
      // No registration endpoint (Google): register stays empty and only a static client can log in.
      if (status === 200 && typeof meta["authorization_endpoint"] === "string" && typeof meta["token_endpoint"] === "string") {
        return { register: typeof meta["registration_endpoint"] === "string" ? meta["registration_endpoint"] : "", authorize: meta["authorization_endpoint"], token: meta["token_endpoint"], ...resource };
      }
    }
    // Google's issuer publishes OpenID metadata only.
    const { status, json } = await this.#get(`${base.origin}/.well-known/openid-configuration`);
    const oidc = asRecord(json);
    if (status === 200 && typeof oidc["authorization_endpoint"] === "string" && typeof oidc["token_endpoint"] === "string") {
      return { register: typeof oidc["registration_endpoint"] === "string" ? oidc["registration_endpoint"] : "", authorize: oidc["authorization_endpoint"], token: oidc["token_endpoint"], ...resource };
    }
    throw new McpOAuthError(`authorization server ${issuer} publishes no authorization and token endpoints (tried ${metadataUrls.join(", ")}, openid-configuration)`);
  }

  /**
   * Interactive login: registers a client (once, or again with force), sends the user's browser to the authorization URL
   * and takes the code on the callback: a local server on 127.0.0.1 by default, or the given one (e.g. the relay's, src/relay).
   * A client registered for another redirect URI registers again.
   */
  async login(options: { openBrowser: (url: string) => void | Promise<void>; force?: boolean; callbackPort?: number; callback?: OAuthCallbackFactory; timeoutMs?: number; log?: (message: string) => void }): Promise<C> {
    const log = options.log ?? (() => undefined);
    const existing = await this.credentials();
    const state = b64url(randomBytes(24));
    const fixed = await this.#staticClient();
    // A pre-registered client is bound to its own loopback port; any other port is a redirect the provider refuses.
    const callback = await (options.callback ?? localCallback(options.callbackPort ?? fixed?.callback_port))(state);
    const { redirect } = callback;
    // Credentials saved before discovery recorded the resource point at the v1 server; those log in afresh, as does a client registered for another redirect.
    const reuse = !options.force && existing?.endpoints.resource !== undefined && (existing.redirect_uri ?? `http://localhost:${CALLBACK_PORT}/callback`) === redirect;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const arrived = Promise.race([callback.arrived, new Promise<{ code?: string; error?: string }>((resolve) => (timeout = setTimeout(() => resolve({ error: "no authorization code arrived in time" }), options.timeoutMs ?? 300_000)))]);
    try {
      // A static client is registered at the provider for loopback redirects only; the "redirect" in this error sends mcp_login to its loopback fallback.
      if (fixed && !redirect.startsWith("http://localhost")) throw new McpOAuthError(`${this.#label} uses a static client registered for the loopback redirect only, not ${redirect}`);
      const endpoints = reuse && existing ? existing.endpoints : await this.discover();
      let clientId = fixed ? fixed.client_id : reuse ? existing?.client_id : undefined;
      if (!clientId && endpoints.register === "") throw new McpOAuthError(`${this.#label}'s authorization server has no Dynamic Client Registration: store the client the user created at the provider (its downloaded JSON) as the secret mcp-client:${this.#label}`);
      if (!clientId) {
        const { status, json, text } = await this.#json(endpoints.register, {
          client_name: this.#clientName,
          redirect_uris: [redirect],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
          // Some servers (Fastmail) refuse a registration without the scopes it will ask for.
          ...(endpoints.scopes ? { scope: endpoints.scopes } : {}),
        });
        const id = asRecord(json)["client_id"];
        if (![200, 201].includes(status) || typeof id !== "string") throw new McpOAuthError(`client registration failed: HTTP ${status}\n${text.slice(0, 400)}`);
        clientId = id;
        log(`registered client_id=${clientId}`);
      }
      const verifier = b64url(randomBytes(64));
      const url = new URL(endpoints.authorize);
      for (const [key, value] of Object.entries({ response_type: "code", client_id: clientId, redirect_uri: redirect, state, code_challenge: b64url(createHash("sha256").update(verifier).digest()), code_challenge_method: "S256" })) url.searchParams.set(key, value);
      if (endpoints.scopes) url.searchParams.set("scope", endpoints.scopes);
      if (endpoints.resource) url.searchParams.set("resource", endpoints.resource);
      // Google issues a refresh token only for offline access, and again only on a fresh consent.
      if (fixed) for (const [key, value] of Object.entries({ access_type: "offline", prompt: "consent" })) url.searchParams.set(key, value);
      log(`Approve in the browser: ${url.href}`);
      await options.openBrowser(url.href);
      const result = await arrived;
      if (result.error) throw new McpOAuthError(result.error);
      if (!result.code) throw new McpOAuthError("the callback carried no authorization code");
      const { status, json, text } = await this.#form(endpoints.token, { grant_type: "authorization_code", code: result.code, redirect_uri: redirect, client_id: clientId, code_verifier: verifier, ...(fixed?.client_secret ? { client_secret: fixed.client_secret } : {}), ...(endpoints.resource ? { resource: endpoints.resource } : {}) });
      if (status !== 200 || typeof asRecord(json)["access_token"] !== "string") throw new McpOAuthError(`token exchange failed: HTTP ${status}\n${text.slice(0, 400)}`);
      const creds = ({ ...(existing?.client_id === clientId ? existing : {}), ...(json as Partial<C>), client_id: clientId, ...(fixed?.client_secret ? { client_secret: fixed.client_secret } : {}), endpoints, redirect_uri: redirect, obtained_at: Math.floor(this.#now() / 1000) }) as C;
      await this.save(creds);
      return creds;
    } finally {
      clearTimeout(timeout);
      callback.close();
    }
  }

  async #get(url: string) {
    return read(await this.#fetch(url, { headers: { Accept: "application/json", "User-Agent": this.#userAgent } }));
  }

  async #json(url: string, payload: unknown) {
    return read(await this.#fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json", "User-Agent": this.#userAgent }, body: JSON.stringify(payload) }));
  }

  async #form(url: string, fields: Record<string, string>) {
    return read(await this.#fetch(url, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", "User-Agent": this.#userAgent }, body: new URLSearchParams(fields) }));
  }
}
