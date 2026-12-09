import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fieldValue } from "../jira/cards.ts";
import type { Json } from "../jira/mcp.ts";
import type { EventInput } from "../orchestrator/event.ts";
import type { Rule } from "../orchestrator/pipeline.ts";
import type { SourceStatus } from "./status.ts";

export type JiraSource = { jql: string; everyMin: number };
export const JIRA_SOURCE = "Jira";
export const JIRA_EVENT = "jira.issue.updated";
const TRACKED = ["summary", "status", "assignee", "priority", "labels"];
const FIELDS = [...TRACKED, "updated"];
const KEEP_ISSUES = 5000;
const DAY = 86_400_000;

type Snapshot = { [field: string]: string };
type State = { jql: string; lastSeen: number; issues: { [key: string]: Snapshot } };

/** Jira writes offsets as +0900, which not every Date.parse accepts; normalize to +09:00. */
const when = (updated: string) => Date.parse(updated.replace(/([+-]\d\d)(\d\d)$/, "$1:$2"));

/** JQL minutes in UTC; the window starts a day early so the user's profile timezone (up to 14 h off) can never hide an issue. */
const jqlMinute = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");

/** Appends the update window to the user's JQL, which may end in its own ORDER BY. */
export function windowedJql(jql: string, lastSeen: number | undefined): string {
  const base = jql.replace(/\s+order\s+by\s[\s\S]*$/i, "").trim();
  return `(${base})${lastSeen === undefined ? "" : ` AND updated >= "${jqlMinute(lastSeen - DAY)}"`} ORDER BY updated DESC`;
}

/**
 * Event source: runs the JQL every everyMin minutes (the first poll right at start) and emits jira.issue.updated
 * { key, summary, status, assignee?, updated, changes?: [{field, from, to}] } for each issue updated after the last-seen timestamp, oldest first.
 * The first poll only records the baseline. changes compares tracked fields (summary, status, assignee, priority, labels) with the snapshot of the previous poll;
 * it is absent for an issue with no earlier snapshot. State (last-seen and snapshots) is saved after emitting, so a crash in between repeats an event rather than losing it.
 * A failed poll (not logged in, network) is logged and leaves the state as it was.
 */
export class JiraWatch {
  readonly #file: string;
  readonly #emit: (input: EventInput) => void;
  readonly #log: (message: string) => void;
  readonly #search: (jql: string, fields: string[], max: number) => Promise<Json>;
  readonly #now: () => number;
  #timer: ReturnType<typeof setInterval> | undefined;
  #key = "";
  #state: State | undefined;
  #polling = false;
  #stopped = false;
  #source: JiraSource | undefined;
  #last: { at: string; error?: string } | undefined;

  constructor(options: { stateFile: string; emit: (input: EventInput) => void; log: (message: string) => void; search: (jql: string, fields: string[], max: number) => Promise<Json>; now?: () => number }) {
    this.#file = options.stateFile;
    this.#emit = options.emit;
    this.#log = options.log;
    this.#search = options.search;
    this.#now = options.now ?? Date.now;
    try {
      this.#state = JSON.parse(readFileSync(this.#file, "utf8")) as State;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.#log(`jira state ${this.#file} unreadable, starting from a baseline: ${(error as Error).message}`);
    }
  }

  /** Polls the given source now and every everyMin; undefined stops polling. */
  configure(source: JiraSource | undefined): void {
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

  /** The configured query with its last poll; empty when Jira is not configured. */
  status(): SourceStatus[] {
    if (!this.#source) return [];
    return [{ source: JIRA_SOURCE, target: this.#source.jql, ...(this.#last ? { lastPollAt: this.#last.at } : {}), ...(this.#last?.error === undefined ? {} : { lastError: this.#last.error }) }];
  }

  /** One poll; never throws, and overlapping polls are skipped. */
  async poll(source: JiraSource): Promise<void> {
    if (this.#polling) return;
    this.#polling = true;
    try {
      const previous = this.#state?.jql === source.jql ? this.#state : undefined; // another query has another baseline
      const res = await this.#search(windowedJql(source.jql, previous?.lastSeen), FIELDS, 100);
      if (this.#stopped) return;
      const issues = ((res["issues"] as Json[] | undefined) ?? []).map((raw) => {
        const fields = (raw["fields"] as Json | undefined) ?? {};
        const snapshot: Snapshot = Object.fromEntries(TRACKED.map((f) => [f, fieldValue(fields[f])]));
        const updated = String(fields["updated"] ?? "");
        return { key: String(raw["key"]), updated, at: when(updated), snapshot };
      });
      if (res["nextPageToken"]) this.#log(`jira ${source.jql}: more than 100 issues in the window, the oldest are missed`);
      const next: State = { jql: source.jql, lastSeen: previous?.lastSeen ?? this.#now(), issues: { ...previous?.issues } };
      const fresh = previous ? issues.filter((i) => i.at > previous.lastSeen).sort((a, b) => a.at - b.at) : [];
      for (const issue of fresh) {
        const before = previous?.issues[issue.key];
        const changes = before ? TRACKED.filter((f) => before[f] !== issue.snapshot[f]).map((field) => ({ field, from: before[field] as string, to: issue.snapshot[field] as string })) : [];
        const assignee = issue.snapshot["assignee"] as string;
        this.#emit({
          type: JIRA_EVENT,
          payload: { key: issue.key, summary: issue.snapshot["summary"], status: issue.snapshot["status"], ...(assignee === "-" ? {} : { assignee }), updated: issue.updated, ...(changes.length === 0 ? {} : { changes }) },
        });
      }
      for (const issue of issues) {
        delete next.issues[issue.key]; // re-insert last so the oldest entries are the ones dropped below
        next.issues[issue.key] = issue.snapshot;
        if (Number.isFinite(issue.at)) next.lastSeen = Math.max(next.lastSeen, issue.at);
      }
      for (const key of Object.keys(next.issues).slice(0, Math.max(0, Object.keys(next.issues).length - KEEP_ISSUES))) delete next.issues[key];
      this.#state = next;
      mkdirSync(dirname(this.#file), { recursive: true });
      writeFileSync(`${this.#file}.tmp`, JSON.stringify(next));
      renameSync(`${this.#file}.tmp`, this.#file);
      this.#last = { at: new Date().toISOString() };
    } catch (error) {
      this.#log(`jira ${source.jql}: ${error instanceof Error ? error.message : String(error)}`);
      this.#last = { at: new Date().toISOString(), error: error instanceof Error ? error.message : String(error) };
    } finally {
      this.#polling = false;
    }
  }
}

/** Official rule: updates of one issue are held until quietMs without news (or maxWaitMs since the first), then arrive as one batch. */
export function jiraDebounce(quietMs = 60_000, maxWaitMs = 600_000): Rule {
  return {
    name: "jira-debounce",
    evaluate: (event) => {
      const key = (event.payload as { key?: unknown } | null)?.key;
      return event.type === JIRA_EVENT && typeof key === "string" ? { key: `jira:${key}`, quietMs, maxWaitMs } : "pass";
    },
  };
}
