import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { SecretStore } from "../config/secrets.ts";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { ElicitGate } from "./elicit.ts";

/** A tools/call result kept whole: the SDK's typed schema would strip the stateless round-trip fields (resultType, inputRequests). */
const LooseResult = z.looseObject({});
/** The stateless MCP revision whose tools/call carries capabilities in _meta and returns input_required (multi round-trip). */
const STATELESS_VERSION = "2026-07-28";
import { McpOAuth, parseStaticClient } from "./oauth.ts";

/** A value that is a plain string or a reference to a keychain secret ({"secret": "<name>"}, stored with scripts/set-secret.ts). */
/** A literal, or a keychain secret (with text put before it, e.g. "Bearer " for an Authorization header). */
export type Value = string | { secret: string; prefix?: string };
/**
 * How an http server logs in: true discovers or registers a client; an object names a pre-registered public client the way
 * Claude Code's .mcp.json does (servers without Dynamic Client Registration publish one, with the loopback port it is registered for).
 */
export type McpOAuthConfig = true | { clientId?: string; callbackPort?: number };
/** Same entry format as Claude Code's .mcp.json; secrets are references, so settings.json holds none. */
export type McpServerConfig =
  | { command: string; args?: string[]; env?: Record<string, Value> }
  | { url: string; headers?: Record<string, Value>; oauth?: McpOAuthConfig };
export type McpServers = Record<string, McpServerConfig>;

export type HubTool = { name: string; description?: string; inputSchema: { type: "object"; [key: string]: unknown } };

/** Tool names are server + SEPARATOR + tool, so a server name must not contain the separator. */
export const SEPARATOR = "__";
export const IDLE_MS = 10 * 60_000;

/**
 * A tools/call's _meta protocolVersion must equal the MCP-Protocol-Version header its transport sends (servers reject a mismatch).
 * Only Google Workspace servers get the stateless header (#transport), so only they get the stateless _meta (#callStateless);
 * every other server keeps the version negotiated at initialize.
 */
const speaksStateless = (config: McpServerConfig): boolean => "url" in config && new URL(config.url).hostname.endsWith(".googleapis.com");

const RUNNERS = new Set(["npx", "pnpx", "bunx", "uvx", "npm exec", "pnpm dlx", "yarn dlx", "bun x", "uv tool run", "pipx run"]);
const EXACT = /(@v?\d+\.\d+\.\d+|==\d)[-+.\w]*$/;

/**
 * How a server is reached, for the log: "http", "stdio", or the package runner with every package it fetches without an exact version.
 * A runner downloads at each start, outside the lockfile and the release-age wait, so an unpinned package runs whatever was just
 * published. A pinned one can still pull floating dependencies, so the runner is named either way. Never prints urls, env or other args.
 */
export function launchOf(config: McpServerConfig): string {
  if ("url" in config) return "http";
  const words = [config.command.split("/").at(-1)!, ...(config.args ?? [])];
  const size = [1, 2, 3].find((n) => RUNNERS.has(words.slice(0, n).join(" ")));
  if (size === undefined) return "stdio";
  const packages: string[] = [];
  let named = false; // -p/--package/--from name the package, so the first plain word is only its command
  for (let i = size; i < words.length; i++) {
    const [flag, inline] = words[i]!.startsWith("--") ? words[i]!.split(/=(.*)/s) : [words[i]!];
    if (["-p", "--package", "--from", "--with"].includes(flag!) && !(flag === "-p" && words[0]!.startsWith("uv"))) {
      packages.push(inline ?? words[++i] ?? "");
      if (flag !== "--with") named = true;
    } else if (flag === "--python" || flag === "-p") {
      if (inline === undefined) i++;
    } else if (!flag!.startsWith("-")) {
      if (!named) packages.push(flag!);
      break;
    }
  }
  const floating = packages.filter((p) => !EXACT.test(p));
  return `${words.slice(0, size).join(" ")}${floating.length ? ` UNPINNED ${floating.join(", ")}` : ""}`;
}

type Live = { client: Client; lastUsed: number; inflight: number };

/**
 * One router for the host: each configured server gets one connection (a stdio process or an HTTP session) shared by every thread,
 * opened on the first call, closed after IDLE_MS without calls and opened again by the next one. The tool list of a server is kept
 * after the connection closes, so listing never wakes an idle server; it changes only with the server's config.
 */
export class McpHub {
  readonly #secret: (name: string) => Promise<string | undefined>;
  readonly #now: () => number;
  readonly #log: (message: string) => void;
  #servers: McpServers = {};
  readonly #live = new Map<string, Live>();
  readonly #connecting = new Map<string, Promise<Live>>();
  readonly #tools = new Map<string, HubTool[]>();
  /** Last failure to open or list a server; cleared when it opens again. */
  readonly #failed = new Map<string, string>();
  #timer: ReturnType<typeof setInterval> | undefined;
  readonly #store: SecretStore | undefined;
  readonly #fetch: typeof fetch | undefined;
  /** One OAuth client per server that logs in; dropped when the server's config changes. */
  readonly #oauth = new Map<string, McpOAuth>();
  /** Answers servers' confirmation requests (src/mcp/elicit.ts); absent: the hub does not offer elicitation. */
  readonly #gate: ElicitGate | undefined;
  /** Servers whose current call had a confirmation declined, so its result tells the agent to ask the user. */
  readonly #declined = new Set<string>();

  constructor(options: { secret: (name: string) => Promise<string | undefined>; store?: SecretStore; fetch?: typeof fetch; now?: () => number; log?: (message: string) => void; gate?: ElicitGate }) {
    this.#gate = options.gate;
    this.#secret = options.secret;
    this.#store = options.store;
    this.#fetch = options.fetch;
    this.#now = options.now ?? Date.now;
    this.#log = options.log ?? ((message) => console.error(message));
  }

  /** Replaces the server set; a removed or changed server is closed and forgotten, the rest keep running. */
  async configure(servers: McpServers): Promise<void> {
    const before = this.#servers;
    this.#servers = servers;
    const launches = (set: McpServers) => Object.entries(set).map(([name, config]) => `${name} ${launchOf(config)}`).join("; ");
    if (launches(servers) !== launches(before)) this.#log(`mcp servers: ${launches(servers) || "none"}`);
    for (const name of Object.keys(before)) {
      if (JSON.stringify(before[name]) === JSON.stringify(servers[name])) continue;
      this.#tools.delete(name);
      this.#failed.delete(name);
      this.#oauth.delete(name);
      await this.#close(name);
    }
  }

  /** The OAuth client of a server configured with oauth: true (login, status), or undefined for any other server. */
  oauth(server: string): McpOAuth | undefined {
    const config = this.#servers[server];
    if (!config || !("url" in config) || config.oauth === undefined) return undefined;
    const declared = config.oauth === true ? {} : config.oauth;
    let client = this.#oauth.get(server);
    if (!client) {
      if (!this.#store) return undefined;
      client = new McpOAuth({
        store: this.#store,
        mcpUrl: config.url,
        secretName: `mcp-oauth:${server}`,
        clientName: `rhobot-${server}`,
        userAgent: "rhobot",
        label: server,
        loginHint: "log in from the control panel (MCP section)",
        // A confidential client the user stored (id and secret) wins; else the public client the config names.
        staticClient: async () => {
          const stored = parseStaticClient(await this.#secret(`mcp-client:${server}`));
          if (stored) return { ...(declared.callbackPort !== undefined ? { callback_port: declared.callbackPort } : {}), ...stored };
          return declared.clientId ? { client_id: declared.clientId, ...(declared.callbackPort !== undefined ? { callback_port: declared.callbackPort } : {}) } : undefined;
        },
        ...(this.#fetch ? { fetch: this.#fetch } : {}),
        now: this.#now,
      });
      this.#oauth.set(server, client);
    }
    return client;
  }

  /** After a login: forget the server's failure and cached tools and close its connection, so the next call opens with the new token. */
  async loggedIn(server: string): Promise<void> {
    this.#failed.delete(server);
    this.#tools.delete(server);
    await this.#close(server);
  }

  /** Checks idle servers every 30 s; call stop() to end it. */
  start(): void {
    this.#timer ??= setInterval(() => void this.sweep(), 30_000).unref();
  }

  async stop(): Promise<void> {
    clearInterval(this.#timer);
    this.#timer = undefined;
    await Promise.all([...this.#live.keys()].map((name) => this.#close(name)));
  }

  /** Closes every server idle for IDLE_MS. */
  async sweep(): Promise<void> {
    const due = [...this.#live].filter(([, live]) => live.inflight === 0 && this.#now() - live.lastUsed >= IDLE_MS).map(([name]) => name);
    await Promise.all(due.map((name) => this.#close(name)));
  }

  /** Every configured server: running (open now), idle (closed after IDLE_MS or never called) or failed (last open failed, with the error). */
  async status(): Promise<{ name: string; state: "running" | "idle" | "failed"; lastError?: string; auth?: "not-logged-in" | "ok" | "refresh-failing" }[]> {
    return Promise.all(
      Object.keys(this.#servers).map(async (name) => {
        const lastError = this.#failed.get(name);
        const auth = await this.oauth(name)?.status();
        const extra = auth ? { auth: auth.state } : {};
        if (this.#live.has(name)) return { name, state: "running" as const, ...extra };
        return lastError === undefined ? { name, state: "idle" as const, ...extra } : { name, state: "failed" as const, lastError, ...extra };
      }),
    );
  }

  /** Names of every configured server. */
  serverNames(): string[] {
    return Object.keys(this.#servers);
  }

  /** Names of servers with an open connection. */
  running(): string[] {
    return [...this.#live.keys()];
  }

  /** The tools of the servers listed so far, without opening any. */
  knownTools(): HubTool[] {
    return [...this.#tools.values()].flat();
  }

  /**
   * Every server's tools as server__tool; a server that cannot be reached is logged and left out. One that nobody has logged
   * in to is left out without a log line: that is a state the panel and `ls <server>` show, not a failure.
   */
  async listTools(): Promise<HubTool[]> {
    const lists = await Promise.all(
      Object.keys(this.#servers).map(async (server) => {
        try {
          return await this.#toolsOf(server);
        } catch (error) {
          // A keychain that cannot be read is not "not logged in": the error is logged then.
          const auth = await this.oauth(server)?.status().catch(() => undefined);
          if (auth?.state !== "not-logged-in") this.#log(`mcp server ${server}: cannot list tools: ${error instanceof Error ? error.message : String(error)}`);
          return [];
        }
      }),
    );
    return lists.flat();
  }

  async callTool(name: string, args: Record<string, unknown> | undefined): Promise<unknown> {
    const at = name.indexOf(SEPARATOR);
    const server = name.slice(0, at);
    if (at <= 0 || !(server in this.#servers)) throw new Error(`unknown tool ${name}`);
    const live = await this.#connection(server);
    live.inflight++;
    this.#declined.delete(server);
    try {
      let result: unknown;
      try {
        result = this.#gate && speaksStateless(this.#servers[server]!) ? await this.#callStateless(server, live.client, name.slice(at + SEPARATOR.length), args ?? {}) : await live.client.callTool({ name: name.slice(at + SEPARATOR.length), arguments: args ?? {} });
      } catch (error) {
        if (this.#declined.has(server)) throw new Error(`${error instanceof Error ? error.message : String(error)}\n${this.#confirmHint(server)}`);
        throw error;
      }
      if (this.#declined.has(server)) {
        const r = result as { content?: unknown[] };
        return { ...r, isError: true, content: [...(Array.isArray(r.content) ? r.content : []), { type: "text", text: this.#confirmHint(server) }] };
      }
      return result;
    } finally {
      this.#declined.delete(server);
      live.inflight--;
      live.lastUsed = this.#now();
    }
  }

  /**
   * tools/call with the stateless (2026-07-28) multi round-trip elicitation Google Workspace servers use: the capability
   * goes in params._meta on every call, and an input_required result is answered (through the gate) by replaying the call
   * with requestState and inputResponses. Servers that answer normally just return their result on the first round.
   */
  async #callStateless(server: string, client: Client, tool: string, args: Record<string, unknown>): Promise<unknown> {
    const gate = this.#gate!;
    const meta = {
      "io.modelcontextprotocol/protocolVersion": STATELESS_VERSION,
      "io.modelcontextprotocol/clientInfo": { name: "rhobot", version: "1.0.0" },
      "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
    };
    let params: Record<string, unknown> = { name: tool, arguments: args, _meta: meta };
    const responses: Record<string, unknown> = {};
    for (let round = 0; round < 4; round++) {
      const raw = (await client.request({ method: "tools/call", params }, LooseResult)) as Record<string, unknown>;
      // Google wraps it as {inputRequiredResult: {resultType: "RESULT_TYPE_INPUT_REQUIRED", inputRequests: {k: {elicitRequest}}}}.
      const result = (raw["inputRequiredResult"] ?? raw) as Record<string, unknown>;
      if (!/input_required/i.test(String(result["resultType"] ?? ""))) return raw;
      type Asked = { message?: string; requestedSchema?: Record<string, unknown> };
      const requests = (result["inputRequests"] ?? {}) as Record<string, { params?: Asked; elicitRequest?: Asked }>;
      for (const [key, request] of Object.entries(requests)) {
        const asked = request.params ?? request.elicitRequest ?? {};
        const answer = await gate.decide({ server, message: asked.message ?? "", schema: asked.requestedSchema ?? {}, tool, args });
        if (answer.action !== "accept") {
          this.#declined.add(server);
          return { isError: true, content: [{ type: "text", text: `declined: ${asked.message ?? key}` }] };
        }
        responses[key] = answer;
      }
      params = { name: tool, arguments: args, _meta: meta, requestState: result["requestState"], inputResponses: responses };
    }
    throw new Error(`${server} kept asking for input after 4 rounds`);
  }

  #confirmHint(server: string): string {
    const pending = this.#gate?.pendingFor(server);
    return `[rhobot] ${server} asked the user to confirm this action${pending?.message ? ` ("${pending.message}")` : ""} and it was declined because no one was asked yet. Call mcp_confirm with server "${server}" to ask the user; after they allow it, call the same tool again with the same arguments.`;
  }

  async #toolsOf(server: string): Promise<HubTool[]> {
    const cached = this.#tools.get(server);
    if (cached) return cached;
    const live = await this.#connection(server);
    live.inflight++;
    try {
      const { tools } = await live.client.listTools();
      const named = tools.map((tool) => ({ name: `${server}${SEPARATOR}${tool.name}`, ...(tool.description === undefined ? {} : { description: tool.description }), inputSchema: tool.inputSchema }));
      if (this.#servers[server] !== undefined) this.#tools.set(server, named);
      return named;
    } finally {
      live.inflight--;
      live.lastUsed = this.#now();
    }
  }

  #connection(server: string): Promise<Live> {
    const live = this.#live.get(server);
    if (live) {
      live.lastUsed = this.#now();
      return Promise.resolve(live);
    }
    let pending = this.#connecting.get(server);
    if (!pending) {
      pending = this.#open(server)
        .catch((error: unknown) => {
          this.#failed.set(server, error instanceof Error ? error.message : String(error));
          throw error;
        })
        .finally(() => this.#connecting.delete(server));
      this.#connecting.set(server, pending);
    }
    return pending;
  }

  async #open(server: string): Promise<Live> {
    const config = this.#servers[server];
    if (!config) throw new Error(`no server ${server}`);
    const gate = this.#gate;
    const client = new Client({ name: "rhobot-hub", version: "1.0.0" }, gate ? { capabilities: { elicitation: { form: {} } } } : {});
    if (gate) {
      client.setRequestHandler(ElicitRequestSchema, async (request) => {
        const params = request.params as { message?: string; requestedSchema?: Record<string, unknown> };
        const result = gate.handle({ server, message: params.message ?? "", schema: params.requestedSchema ?? {} });
        if (result.action !== "accept") this.#declined.add(server);
        return result;
      });
    }
    const live: Live = { client, lastUsed: this.#now(), inflight: 0 };
    client.onclose = () => {
      if (this.#live.get(server) === live) this.#live.delete(server);
    };
    await client.connect(await this.#transport(server, config));
    this.#live.set(server, live);
    this.#failed.delete(server);
    this.#log(`mcp server ${server}: started`);
    return live;
  }

  async #transport(server: string, config: McpServerConfig): Promise<Transport> {
    const resolve = async (values: Record<string, Value> | undefined): Promise<Record<string, string>> => {
      const out: Record<string, string> = {};
      for (const [key, value] of Object.entries(values ?? {})) {
        if (typeof value === "string") out[key] = value;
        else {
          const found = await this.#secret(value.secret);
          if (found === undefined) throw new Error(`server ${server}: secret "${value.secret}" is not stored: run node scripts/set-secret.ts ${value.secret}`);
          out[key] = `${value.prefix ?? ""}${found}`;
        }
      }
      return out;
    };
    if ("command" in config) return new StdioClientTransport({ command: config.command, args: config.args ?? [], env: await resolve(config.env), stderr: "ignore" });
    const headers = await resolve(config.headers);
    if (config.oauth === undefined) return new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers } });
    const oauth = this.oauth(server);
    if (!oauth) throw new Error(`server ${server}: oauth needs the hub's keychain store`);
    // Fail before connecting when nothing is stored, with the way out in the message.
    await oauth.accessToken();
    const base = this.#fetch ?? fetch;
    const send = async (input: string | URL | Request, init: RequestInit | undefined, token: string): Promise<Response> => {
      const merged = new Headers(input instanceof Request ? input.headers : undefined);
      new Headers(init?.headers).forEach((value, key) => merged.set(key, value));
      merged.set("authorization", `Bearer ${token}`);
      return base(input, { ...init, headers: merged });
    };
    const authed = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const response = await send(input, init, await oauth.accessToken());
      if (response.status !== 401) return response;
      // The token may have been revoked or expired early: refresh once and retry once.
      const refreshed = await oauth.refresh();
      return send(input, init, refreshed.access_token as string);
    };
    // Google Workspace MCP servers speak stateless 2026-07-28 and answer approvals in that version's shape only when the header says so
    // (https://developers.google.com/workspace/guides/mcp-elicitation, "Transport and stateless protocol requirements").
    // Only on tools/call: the SDK still opens with a legacy initialize, which these servers reject under the 2026-07-28 header
    // ("Unsupported protocol version", so tools/list never ran), while tools/call carries the stateless _meta (#callStateless).
    const google = speaksStateless(config);
    const versioned = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      if (!google || typeof init?.body !== "string" || !/"method"\s*:\s*"tools\/call"/.test(init.body)) return authed(input, init);
      // 2026-07-28 Streamable HTTP mirrors body fields into headers and rejects a mismatch ("Header mismatch"):
      // MCP-Protocol-Version = _meta protocolVersion, Mcp-Method = method, Mcp-Name = params.name (tool names are plain ASCII).
      const body = JSON.parse(init.body) as { method?: string; params?: { name?: string } };
      const merged = new Headers(init.headers);
      merged.set("MCP-Protocol-Version", STATELESS_VERSION);
      merged.set("Mcp-Method", body.method ?? "tools/call");
      if (typeof body.params?.name === "string") merged.set("Mcp-Name", body.params.name);
      return authed(input, { ...init, headers: merged });
    };
    return new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers }, fetch: versioned as typeof fetch });
  }

  async #close(server: string): Promise<void> {
    const live = this.#live.get(server);
    this.#live.delete(server);
    if (!live) return;
    this.#log(`mcp server ${server}: stopped`);
    await live.client.close().catch(() => undefined);
  }
}
