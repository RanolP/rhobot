import { JiraError, MCP_URL, PROTOCOL_VERSION, USER_AGENT, type JiraAuth } from "./auth.ts";

type Fetch = typeof fetch;
export type Json = Record<string, unknown>;

/** MCP answers either plain JSON or an SSE stream; take the first data frame. */
function unwrap(body: string): Json {
  for (const line of body.split("\n")) if (line.startsWith("data: ")) return JSON.parse(line.slice(6)) as Json;
  return body.trim() === "" ? {} : (JSON.parse(body) as Json);
}

/** The Atlassian MCP endpoint over JSON-RPC: one session, the cloud id of the logged-in site, and the card read and write calls. */
export class JiraMcp {
  readonly #auth: JiraAuth;
  readonly #url: string;
  readonly #fetch: Fetch;
  #session: string | undefined;
  #ready = false;
  /** Each request has its own JSON-RPC id: the server gives two overlapping requests of one session with the same id the same answer. */
  #lastId = 0;
  #cloudId: string | undefined;

  constructor(options: { auth: JiraAuth; mcpUrl?: string; fetch?: Fetch }) {
    this.#auth = options.auth;
    this.#url = options.mcpUrl ?? MCP_URL;
    this.#fetch = options.fetch ?? fetch;
  }

  async #rpc(method: string, params: unknown, notify = false, retry = true): Promise<Json> {
    const payload: Json = { jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }), ...(notify ? {} : { id: ++this.#lastId }) };
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${await this.#auth.accessToken()}`,
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "User-Agent": USER_AGENT,
    };
    if (this.#session) headers["Mcp-Session-Id"] = this.#session;
    const response = await this.#fetch(this.#url, { method: "POST", headers, body: JSON.stringify(payload) });
    const body = await response.text();
    if (response.status === 401 && retry) {
      await this.#auth.refresh();
      this.#session = undefined;
      this.#ready = false;
      await this.connect();
      return this.#rpc(method, params, notify, false);
    }
    if (response.status !== 200 && response.status !== 202) throw new JiraError(`MCP ${method} failed: HTTP ${response.status}\n${body.slice(0, 400)}`); // a notification is answered 202
    this.#session ??= response.headers.get("mcp-session-id") ?? undefined;
    return notify ? {} : unwrap(body);
  }

  async connect(): Promise<void> {
    if (this.#ready) return;
    await this.#rpc("initialize", { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "rhobot-jira", version: "1.0.0" } });
    await this.#rpc("notifications/initialized", {}, true);
    this.#ready = true;
  }

  /** Calls one MCP tool; a tool-level error becomes a JiraError carrying its text. The result is parsed JSON when the text is JSON. */
  async call(name: string, args: Json, withCloud = true): Promise<unknown> {
    await this.connect();
    const full = withCloud ? { cloudId: await this.cloudId(), ...args } : args;
    const result = ((await this.#rpc("tools/call", { name, arguments: full })) as { result?: { content?: { text?: string }[]; isError?: boolean } }).result ?? {};
    const text = (result.content ?? []).map((c) => c.text ?? "").join("\n");
    if (result.isError) throw new JiraError(`${name} rejected the call:\n${text}`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return text;
    }
    // v2 wraps every answer as {data: ...}; v1 answered the payload itself, which every caller reads.
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && Object.keys(parsed).length === 1 && "data" in parsed) return (parsed as Json)["data"];
    return parsed;
  }

  /** The site chosen at login; with exactly one accessible site it is picked and remembered, with several the login must choose. */
  async cloudId(): Promise<string> {
    if (this.#cloudId) return this.#cloudId;
    const creds = await this.#auth.credentials();
    if (creds?.cloud_id) return (this.#cloudId = creds.cloud_id);
    const sites = await this.sites();
    if (sites.length === 0) throw new JiraError("this login reaches no Atlassian site");
    if (sites.length > 1) throw new JiraError(`several Atlassian sites: log in again from the control panel (Jira section) to choose one:\n${sites.map((s) => `  ${s.url}  ${s.id}`).join("\n")}`);
    const id = (sites[0] as { id: string }).id;
    if (creds) await this.#auth.save({ ...creds, cloud_id: id });
    return (this.#cloudId = id);
  }

  /** Drops the session and the remembered site, for after a login changed the credentials. */
  forget(): void {
    this.#session = undefined;
    this.#ready = false;
    this.#cloudId = undefined;
    this.#account = undefined;
  }

  #account: Promise<{ name?: string; email?: string; site?: string }> | undefined;

  /** Who the login is (atlassianUserInfo) and the chosen site's URL, for the control panel; asked once per login, a failure is asked again next time. */
  account(): Promise<{ name?: string; email?: string; site?: string }> {
    this.#account ??= (async () => {
      const me = (await this.call("atlassianUserInfo", {}, false)) as Json;
      const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);
      const id = (await this.#auth.credentials())?.cloud_id;
      const site = id === undefined ? undefined : (await this.sites().catch(() => [])).find((s) => s.id === id)?.url;
      const out: { name?: string; email?: string; site?: string } = {};
      // The profile may sit under a wrapper (data, user, profile…): take the first name and email found at any depth.
      const find = (v: unknown, keys: string[], depth = 0): string | undefined => {
        if (typeof v !== "object" || v === null || depth > 4) return undefined;
        for (const k of keys) if (str((v as Json)[k])) return str((v as Json)[k]);
        for (const child of Object.values(v as Json)) { const hit = find(child, keys, depth + 1); if (hit) return hit; }
        return undefined;
      };
      // atlassianUserInfo answers only {accountId} on this login; Jira's own current-user call carries the profile.
      // The v2 server refuses it as a direct tool (an empty error) and serves it through executeRead, like the transitions list.
      const accountId = find(me, ["accountId", "account_id"]);
      const tries: [string, Json][] = [
        ["executeRead", { name: "getJiraCurrentUser", inputs: {} }],
        ...(accountId === undefined ? [] : [["executeRead", { name: "getJiraUser", inputs: { accountId } }] as [string, Json]]),
        ["getJiraCurrentUser", {}],
      ];
      let jiraMe: unknown;
      if (id !== undefined) for (const [tool, args] of tries) {
        jiraMe = await this.call(tool, args).catch((error: unknown) => { console.error(`jira: ${tool} ${JSON.stringify(args)} failed: ${error instanceof Error ? error.message : String(error)}`); return undefined; });
        if (find(jiraMe, ["displayName", "emailAddress"]) !== undefined) break;
      }
      const name = find(me, ["name", "displayName", "display_name", "nickname"]) ?? find(jiraMe, ["displayName", "name"]);
      const email = find(me, ["email", "emailAddress", "email_address"]) ?? find(jiraMe, ["emailAddress", "email"]);
      if (name === undefined && email === undefined) console.error(`jira: no user name in atlassianUserInfo ${JSON.stringify(me).slice(0, 200)} or getJiraCurrentUser ${JSON.stringify(jiraMe).slice(0, 200)}`);
      if (name) out.name = name;
      if (email) out.email = email;
      if (site) out.site = site;
      return out;
    })().catch((error: unknown) => {
      this.#account = undefined;
      throw error;
    });
    return this.#account;
  }

  /** The sites this login can reach, for the login's choice. */
  async sites(): Promise<{ id: string; url: string }[]> {
    const raw = await this.call("getAccessibleAtlassianResources", {}, false);
    // v1 answered a bare array of {id, url}; v2 answers {resources: [{cloudId, url, products}]} once call() drops its {data} wrapper.
    const list = Array.isArray(raw) ? raw : (raw as Json | undefined)?.["resources"];
    if (!Array.isArray(list)) throw new JiraError(`unrecognised getAccessibleAtlassianResources answer:\n${JSON.stringify(raw).slice(0, 400)}`);
    return list.map((s: Json) => ({ id: String(s["cloudId"] ?? s["id"]), url: String(s["url"]) }));
  }

  /** A card's description as one string in the given format; "html" is the lossless form jira_edit_* works on, "markdown" the one for reading. An empty description comes back as "". */
  async getDescription(key: string, format: "html" | "markdown"): Promise<string> {
    // fieldsByKeys: without it v2 reads "fields" as custom field ids and answers fields: {} for "description".
    const issue = (await this.call("getJiraIssue", { issueIdOrKey: key, fields: ["description"], fieldsByKeys: true, responseContentFormat: format })) as Json;
    const doc = (issue["fields"] as Json | undefined)?.["description"];
    if (doc === null || doc === undefined) return "";
    if (typeof doc !== "string") throw new JiraError(`${key} description came back as ${typeof doc}, expected ${format} text`);
    return doc;
  }

  /** Every comment on the card, oldest first, bodies as markdown; pages of 100 until the server says it is last. */
  async listComments(key: string): Promise<Json[]> {
    const all: Json[] = [];
    for (;;) {
      const page = (await this.call("listJiraIssueComments", { issueIdOrKey: key, startAt: all.length, maxResults: 100, responseContentFormat: "markdown" })) as Json;
      const items = (page["comments"] as Json[] | undefined) ?? [];
      all.push(...items);
      if (page["isLast"] === true || items.length === 0 || all.length >= Number(page["total"] ?? 0)) return all;
    }
  }

  putDescription(key: string, html: string): Promise<unknown> {
    return this.call("editJiraIssue", { issueIdOrKey: key, fields: { description: html }, contentFormat: "html" });
  }

  addComment(key: string, markdown: string): Promise<unknown> {
    return this.call("addOrEditJiraIssueComment", { issueIdOrKey: key, commentBody: markdown, contentFormat: "markdown" });
  }
}
