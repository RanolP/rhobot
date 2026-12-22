import { keepNothing, type Keep, type KeptMap } from "../durable/kept.ts";

/**
 * Every request rhobot sends the user's Grok Bot (src/relay/x-search.ts), kept in the state database. A request is not a call that
 * returns: the Bot answers through the relay when it is done, maybe to the process after this one, so the row holds what the
 * answer needs. The same rows count what rhobot spends: each is one agent run on a weekly allowance the user's own Grok use
 * shares. The Bot tells its usage percent only to its owner in a private chat (docs.grok.com/grok-bot/settings-and-notifications),
 * and a spent allowance shows here only as silence. So this also takes the percent and reset time the user reads off the app,
 * and holds requests back while the Bot is out.
 */
export type RunKind = "search" | "read" | "remove" | "edit";
/** sent: no answer yet; silent: none came while the request was valid (a late one still counts); refused: the webhook did not take it, so no run started. */
export type RunState = "sent" | "ok" | "failed" | "silent" | "refused";
export type Run = {
  at: number;
  kind: RunKind;
  state: RunState;
  /** sha256 (hex) of the one-time token the answer must carry. */
  tokenHash: string;
  /** When it was answered or given up. */
  doneAt?: number;
  /** remove: the bookmarks asked to come off. */
  ids?: string[];
  /** The thread that asked: an answer it no longer waits for reaches it as an x.result event. */
  threadId?: string;
  /** search: the queries, in the order asked. */
  queries?: string[];
  /** read: the bookmark folders were asked for, not posts. */
  folders?: boolean;
  /** read: a page of a pull of new bookmarks (bookPull): the token it asked with, pages it may still take, what it did so far. */
  pull?: { next?: string; left: number; pages: number; added: number };
};
/** What the user read in the Bot's app; without a percent, the allowance is spent until resetsAt. */
type Report = { at: number; percent?: number; resetsAt?: number };

export type GrokBotUsageSummary = {
  days: { day: string; runs: number; silent: number; kinds: Partial<Record<RunKind, number>> }[];
  blocked?: string;
  reported?: { at: string; percent?: number; resetsAt?: string };
};

const HOUR = 3_600_000;
/** This many unanswered runs in a row mean the Bot is out (allowance spent, routine paused); then one try an hour finds out. */
const SILENT_RUNS = 2;
const kst = (ms: number) => new Date(ms + 9 * HOUR).toISOString();

export class GrokBotUsage {
  readonly #runs: KeptMap<Run>;
  readonly #reports: KeptMap<Report>;
  readonly #now: () => number;

  constructor(options: { keep?: Keep; now?: () => number } = {}) {
    const keep = options.keep ?? keepNothing;
    this.#runs = keep<Run>("grokbot-runs", 5_000);
    this.#reports = keep<Report>("grokbot-report", 1);
    this.#now = options.now ?? Date.now;
  }

  get(id: string): Run | undefined {
    return this.#runs.get(id);
  }

  start(id: string, run: Omit<Run, "at" | "state">): void {
    this.#runs.set(id, { ...run, at: this.#now(), state: "sent" });
  }

  finish(id: string, state: Exclude<RunState, "sent">): void {
    const run = this.#runs.get(id);
    if (run !== undefined) this.#runs.set(id, { ...run, state, doneAt: this.#now() });
  }

  /** Requests of the last ms that started a run, for the Bot's hourly cap. */
  startedWithin(ms: number): number {
    const from = this.#now() - ms;
    return this.#runs.values().filter((r) => r.at > from && r.state !== "refused").length;
  }

  /** Requests still unanswered ms after they were sent. */
  unanswered(ms: number): [string, Run][] {
    const before = this.#now() - ms;
    return this.#runs.entries().filter(([, r]) => r.state === "sent" && r.at <= before);
  }

  inFlight(kind: RunKind): boolean {
    return this.#runs.values().some((r) => r.kind === kind && r.state === "sent");
  }

  /** Whether a pull of new bookmarks waits for a page. */
  pulling(): boolean {
    return this.#runs.values().some((r) => r.pull !== undefined && r.state === "sent");
  }

  /** When a request of this kind was last sent, taken or not (0: never), so a paced job keeps its pace over a restart. */
  lastAt(kind: RunKind): number {
    return this.#runs.values().reduce((at, r) => (r.kind === kind ? Math.max(at, r.at) : at), 0);
  }

  /** The percent and reset time the user read in the app. */
  report(percent: number | undefined, resetsAt: number | undefined): void {
    this.#reports.set("last", { at: this.#now(), ...(percent === undefined ? {} : { percent }), ...(resetsAt === undefined ? {} : { resetsAt }) });
  }

  /** Why a request should not go out now; undefined when it may. */
  blocked(): string | undefined {
    const now = this.#now();
    const r = this.#reports.get("last");
    if (r?.resetsAt !== undefined && r.resetsAt > now && (r.percent ?? 100) >= 100) {
      return `the user's weekly Grok Bot usage is spent until ${kst(r.resetsAt).slice(0, 16).replace("T", " ")} KST; try after that`;
    }
    const last = this.#runs.values().filter((x) => x.state !== "sent" && x.state !== "refused").sort((a, b) => (a.doneAt ?? 0) - (b.doneAt ?? 0)).slice(-SILENT_RUNS);
    const at = last.at(-1)?.doneAt ?? 0;
    if (last.length === SILENT_RUNS && last.every((x) => x.state === "silent") && at > now - HOUR && (r?.resetsAt === undefined || r.resetsAt > now || at > r.resetsAt)) {
      return `Grok Bot left the last ${SILENT_RUNS} requests unanswered, so its weekly usage is probably spent; requests pause until ${kst(at + HOUR).slice(11, 16)} KST. Ask the user for the percent and reset time in the Grok Bot app (Settings, Usage & billing) and record them with grokbot_usage`;
    }
    return undefined;
  }

  /** Runs per KST day, newest first. */
  summary(days = 7): GrokBotUsageSummary {
    const now = this.#now();
    const rows = Array.from({ length: days }, (_, n) => ({ day: kst(now - n * 24 * HOUR).slice(0, 10), runs: 0, silent: 0, kinds: {} as Partial<Record<RunKind, number>> }));
    const byDay = new Map(rows.map((d) => [d.day, d]));
    for (const r of this.#runs.values()) {
      const d = byDay.get(kst(r.at).slice(0, 10));
      if (d === undefined || r.state === "refused") continue;
      d.runs++;
      if (r.state === "silent") d.silent++;
      d.kinds[r.kind] = (d.kinds[r.kind] ?? 0) + 1;
    }
    const blocked = this.blocked();
    const rep = this.#reports.get("last");
    return {
      days: rows,
      ...(blocked === undefined ? {} : { blocked }),
      ...(rep === undefined ? {} : { reported: { at: new Date(rep.at).toISOString(), ...(rep.percent === undefined ? {} : { percent: rep.percent }), ...(rep.resetsAt === undefined ? {} : { resetsAt: new Date(rep.resetsAt).toISOString() }) } }),
    };
  }
}
