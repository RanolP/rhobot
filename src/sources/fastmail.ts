import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { EventInput } from "../orchestrator/event.ts";
import type { SourceStatus } from "./status.ts";

/** server: the mcpServers entry (oauth: true) of Fastmail's MCP server; its search_email tool is the mailbox reader. */
export type FastmailSource = { everyMin: number; server: string };
export const FASTMAIL_SOURCE = "Fastmail";
export const MAIL_EVENT = "mail.received";
/**
 * Memory notes holding the user's standing mail rules (pre-approved record-then-archive routines, unsubscribed senders).
 * Carried in every mail.received so the thread that classifies it, whatever its model, sees where the rules are before
 * deciding: a thread that skipped them announced a receipt the rules say to record and archive silently.
 */
export const TRIAGE_NOTES = ["triage-rules", "unsubscribed-senders", "unsubscribed-senders-2", "cold-outreach"].map((n) => `personal/mail/${n}.md`);
const PAGE = 50;
const KEEP_SEEN = 500;

/** Header facts of one email read over JMAP (src/mail/unsubscribe.ts): its mailing list and whether one-click unsubscribe works. */
export type MailHeaders = { id: string; listId?: string; oneClick: boolean };
/** One inbox message as the panel's Inbox widget lists it. */
export type InboxMail = { id: string; threadId: string; from: string; subject: string; preview: string; receivedAt: string; read: boolean };
type State ={ lastSeen: string; seen: string[] };
type Address = { name?: string | null; email?: string };
type Email = { id?: string; threadId?: string; from?: Address[] | Address | string | null; subject?: string | null; preview?: string; receivedAt?: string; isRead?: boolean };

function sender(from: Email["from"]): string {
  if (typeof from === "string") return from;
  const a = Array.isArray(from) ? from[0] : from;
  if (!a) return "";
  return a.name ? `${a.name} <${a.email ?? ""}>` : (a.email ?? "");
}

/** The results array of a search_email MCP call result (structuredContent or JSON text content). */
export function searchResults(result: unknown): Email[] {
  const r = (typeof result === "object" && result !== null ? result : {}) as { isError?: boolean; structuredContent?: unknown; content?: { type?: string; text?: string }[] };
  const text = r.content?.find((c) => c.type === "text")?.text;
  if (r.isError) throw new Error(`search_email failed: ${(text ?? "").slice(0, 200)}`);
  let body: unknown = r.structuredContent;
  if (body === undefined && text !== undefined) body = JSON.parse(text);
  const results = (body as { results?: unknown } | undefined)?.results;
  if (!Array.isArray(results)) throw new Error("search_email returned no results array");
  return results as Email[];
}

/**
 * Event source: every everyMin minutes lists the inbox's newest unread mail through the Fastmail MCP server's search_email tool
 * (the MCP login's token does not open JMAP directly) and emits mail.received { id, threadId, from, subject, preview, receivedAt }
 * oldest first for each message not seen before. The first poll only records the baseline; state is saved after emitting, so a
 * crash repeats an event rather than losing it. A missing login or failed poll leaves the state as it was and shows in status.
 */
export class FastmailWatch {
  readonly #file: string;
  readonly #emit: (input: EventInput) => void;
  readonly #log: (message: string) => void;
  readonly #search: (server: string, args: Record<string, unknown>) => Promise<unknown>;
  readonly #now: () => Date;
  readonly #headers: ((ids: string[]) => Promise<MailHeaders[]>) | undefined;
  #state: State | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;
  #key = "";
  #source: FastmailSource | undefined;
  #polling = false;
  #stopped = false;
  #last: { at: string; error?: string } | undefined;

  constructor(options: { stateFile: string; emit: (input: EventInput) => void; log: (message: string) => void; search: (server: string, args: Record<string, unknown>) => Promise<unknown>; now?: () => Date; headers?: (ids: string[]) => Promise<MailHeaders[]> }) {
    this.#headers = options.headers;
    this.#file = options.stateFile;
    this.#emit = options.emit;
    this.#log = options.log;
    this.#search = options.search;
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

  /**
   * The inbox as it stands (read and unread, newest first, one page) for the panel's Inbox widget; undefined when the
   * mail source is not configured. Throws when the search fails, so the page can say it could not read the mailbox.
   */
  async inbox(limit = PAGE): Promise<InboxMail[] | undefined> {
    if (!this.#source) return undefined;
    return searchResults(await this.#search(this.#source.server, { query: "in:inbox", limit }))
      .filter((e): e is Email & { id: string } => typeof e.id === "string")
      .map((e) => ({ id: e.id, threadId: e.threadId ?? "", from: sender(e.from), subject: e.subject ?? "", preview: e.preview ?? "", receivedAt: e.receivedAt ?? "", read: e.isRead === true }));
  }

  /** One poll; never throws, and overlapping polls are skipped. */
  async poll(source: FastmailSource): Promise<void> {
    if (this.#polling) return;
    this.#polling = true;
    try {
      const list = searchResults(await this.#search(source.server, { query: "in:inbox is:unread", limit: PAGE }))
        .filter((e): e is Email & { id: string; receivedAt: string } => typeof e.id === "string" && typeof e.receivedAt === "string");
      if (this.#stopped) return;
      if (list.length >= PAGE) this.#log(`fastmail: ${list.length} unread messages in one page, older ones are not checked`);
      const seen = new Set(this.#state?.seen ?? []);
      const next: State = { lastSeen: this.#state?.lastSeen ?? this.#now().toISOString(), seen: [...seen] };
      if (this.#state) {
        const fresh = list.filter((e) => !seen.has(e.id) && e.isRead !== true && e.receivedAt > (this.#state?.lastSeen ?? "")).sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
        const extra = new Map<string, MailHeaders>();
        if (fresh.length > 0 && this.#headers) {
          try {
            for (const h of await this.#headers(fresh.map((e) => e.id))) extra.set(h.id, h);
          } catch (error) {
            // Headers only sharpen triage; without them (no API token, JMAP down) the event still goes out.
            this.#log(`fastmail: headers skipped: ${error instanceof Error ? error.message : String(error)}`);
          }
          if (this.#stopped) return;
        }
        for (const e of fresh) {
          const h = extra.get(e.id);
          this.#emit({ type: MAIL_EVENT, payload: { rules: TRIAGE_NOTES, id: e.id, threadId: e.threadId ?? "", from: sender(e.from), subject: e.subject ?? "", preview: e.preview ?? "", receivedAt: e.receivedAt, ...(h?.listId === undefined ? {} : { listId: h.listId }), ...(h === undefined ? {} : { oneClickUnsubscribe: h.oneClick }) } });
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
    } finally {
      this.#polling = false;
    }
  }
}
