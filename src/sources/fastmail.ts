import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { EventInput } from "../orchestrator/event.ts";
import type { SourceStatus } from "./status.ts";

/** server: the mcpServers entry (oauth: true) whose browser login also opens Fastmail's JMAP API; no separate token is issued. */
export type FastmailSource = { everyMin: number; server: string };
export const FASTMAIL_SOURCE = "Fastmail";
export const MAIL_EVENT = "mail.received";
const SESSION_URL = "https://api.fastmail.com/jmap/session";
const PAGE = 50;
const KEEP_SEEN = 500;
const USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"];

type State = { lastSeen: string; seen: string[] };
type Inbox = { token: string; apiUrl: string; accountId: string; mailboxId: string };
type Address = { name?: string | null; email?: string };
type Email = { id?: string; threadId?: string; from?: Address[] | null; subject?: string | null; preview?: string; receivedAt?: string; keywords?: Record<string, boolean> };

function sender(from: Address[] | null | undefined): string {
  const a = from?.[0];
  if (!a) return "";
  return a.name ? `${a.name} <${a.email ?? ""}>` : (a.email ?? "");
}

/**
 * Event source: every everyMin minutes asks Fastmail over JMAP for the inbox's newest mail and emits mail.received
 * { id, threadId, from, subject, preview, receivedAt } oldest first for each unread message received since the last poll.
 * The first poll only records the baseline; state is saved after emitting, so a crash repeats an event rather than losing it.
 * The access token is the OAuth login of the Fastmail MCP server (one login for tools and events); a missing login or failed
 * poll leaves the state as it was and shows in status.
 */
export class FastmailWatch {
  readonly #file: string;
  readonly #emit: (input: EventInput) => void;
  readonly #log: (message: string) => void;
  readonly #accessToken: (server: string) => Promise<string>;
  readonly #fetch: typeof fetch;
  readonly #now: () => Date;
  #state: State | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;
  #key = "";
  #source: FastmailSource | undefined;
  #polling = false;
  #stopped = false;
  #inbox: Inbox | undefined;
  #last: { at: string; error?: string } | undefined;

  constructor(options: { stateFile: string; emit: (input: EventInput) => void; log: (message: string) => void; accessToken: (server: string) => Promise<string>; fetch?: typeof fetch; now?: () => Date }) {
    this.#file = options.stateFile;
    this.#emit = options.emit;
    this.#log = options.log;
    this.#accessToken = options.accessToken;
    this.#fetch = options.fetch ?? fetch;
    this.#now = options.now ?? (() => new Date());
    try {
      this.#state = JSON.parse(readFileSync(this.#file, "utf8")) as State;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.#log(`fastmail state ${this.#file} unreadable, starting from a baseline: ${(error as Error).message}`);
    }
  }

  configure(source: FastmailSource | undefined): void {
    const key = source ? JSON.stringify(source) : "";
    if (key === this.#key) return;
    clearInterval(this.#timer);
    this.#timer = undefined;
    this.#key = key;
    this.#source = source;
    this.#inbox = undefined;
    if (!source) return;
    this.#timer = setInterval(() => void this.poll(source), source.everyMin * 60_000).unref();
    void this.poll(source);
  }

  stop(): void {
    this.#stopped = true;
    this.configure(undefined);
  }

  status(): SourceStatus[] {
    if (!this.#source) return [];
    return [{ source: FASTMAIL_SOURCE, target: "inbox", ...(this.#last ? { lastPollAt: this.#last.at } : {}), ...(this.#last?.error === undefined ? {} : { lastError: this.#last.error }) }];
  }

  async #json(url: string, token: string, body?: unknown): Promise<Record<string, unknown>> {
    const response = await this.#fetch(url, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}: ${text.slice(0, 200)}`);
    return JSON.parse(text) as Record<string, unknown>;
  }

  async #call(token: string, apiUrl: string, methodCalls: unknown[]): Promise<unknown[][]> {
    const res = await this.#json(apiUrl, token, { using: USING, methodCalls });
    const responses = res["methodResponses"] as unknown[][] | undefined;
    if (!Array.isArray(responses)) throw new Error("JMAP response has no methodResponses");
    for (const r of responses) if (r[0] === "error") throw new Error(`JMAP error: ${JSON.stringify(r[1]).slice(0, 200)}`);
    return responses;
  }

  async #resolveInbox(token: string): Promise<Inbox> {
    if (this.#inbox?.token === token) return this.#inbox;
    const session = await this.#json(SESSION_URL, token);
    const apiUrl = session["apiUrl"];
    const accountId = (session["primaryAccounts"] as Record<string, string> | undefined)?.["urn:ietf:params:jmap:mail"];
    if (typeof apiUrl !== "string" || typeof accountId !== "string") throw new Error("JMAP session has no mail account (does the token have the mail scope?)");
    const [query] = await this.#call(token, apiUrl, [["Mailbox/query", { accountId, filter: { role: "inbox" } }, "m"]]);
    const mailboxId = ((query?.[1] as { ids?: string[] } | undefined)?.ids ?? [])[0];
    if (!mailboxId) throw new Error("no inbox mailbox found");
    this.#inbox = { token, apiUrl, accountId, mailboxId };
    return this.#inbox;
  }

  /** One poll; never throws, and overlapping polls are skipped. */
  async poll(source: FastmailSource): Promise<void> {
    if (this.#polling) return;
    this.#polling = true;
    try {
      const token = await this.#accessToken(source.server);
      const inbox = await this.#resolveInbox(token);
      const after = this.#state?.lastSeen;
      const responses = await this.#call(token, inbox.apiUrl, [
        ["Email/query", { accountId: inbox.accountId, filter: { inMailbox: inbox.mailboxId, ...(after ? { after } : {}) }, sort: [{ property: "receivedAt", isAscending: false }], limit: PAGE }, "q"],
        ["Email/get", { accountId: inbox.accountId, "#ids": { resultOf: "q", name: "Email/query", path: "/ids" }, properties: ["id", "threadId", "from", "subject", "preview", "receivedAt", "keywords"] }, "g"],
      ]);
      if (this.#stopped) return;
      const list = ((responses[1]?.[1] as { list?: Email[] } | undefined)?.list ?? []).filter((e): e is Email & { id: string; receivedAt: string } => typeof e.id === "string" && typeof e.receivedAt === "string");
      if (list.length >= PAGE) this.#log(`fastmail: ${list.length} messages in one page, the oldest may be missed`);
      const seen = new Set(this.#state?.seen ?? []);
      const next: State = { lastSeen: this.#state?.lastSeen ?? this.#now().toISOString(), seen: [...seen] };
      if (this.#state) {
        const fresh = list.filter((e) => !seen.has(e.id) && e.keywords?.["$seen"] !== true).sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
        for (const e of fresh) {
          this.#emit({ type: MAIL_EVENT, payload: { id: e.id, threadId: e.threadId ?? "", from: sender(e.from), subject: e.subject ?? "", preview: e.preview ?? "", receivedAt: e.receivedAt } });
        }
      }
      for (const e of list) {
        if (!seen.has(e.id)) next.seen.push(e.id);
        if (e.receivedAt > next.lastSeen) next.lastSeen = e.receivedAt;
      }
      next.seen = next.seen.slice(-KEEP_SEEN);
      this.#state = next;
      mkdirSync(dirname(this.#file), { recursive: true });
      writeFileSync(`${this.#file}.tmp`, JSON.stringify(next));
      renameSync(`${this.#file}.tmp`, this.#file);
      this.#last = { at: new Date().toISOString() };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#log(`fastmail: ${message}`);
      this.#last = { at: new Date().toISOString(), error: message };
      this.#inbox = undefined;
    } finally {
      this.#polling = false;
    }
  }
}
