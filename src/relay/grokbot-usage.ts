import { appendFileSync, existsSync, readFileSync } from "node:fs";

/**
 * What rhobot spends of the user's Grok Bot plan. Every bridge call (src/relay/x-search.ts) starts one agent run there, and
 * runs draw on a weekly allowance the user's own Grok use shares. The Bot tells its usage percent only to its owner in a private
 * chat (docs.grok.com/grok-bot/settings-and-notifications), and a spent allowance shows here only as silence. So this keeps
 * a row per run, takes the percent and reset time the user reads off the app, and holds calls back while the Bot is out.
 */
export type RunKind = "search" | "read" | "remove" | "edit";
type Run = { at: number; kind: RunKind; ms: number; outcome: "ok" | "silent" | "failed" };
/** What the user read in the Bot's app; without a percent, the allowance is spent until resetsAt. */
type Report = { at: number; report: true; percent?: number; resetsAt?: number };

export type GrokBotUsageSummary = {
  days: { day: string; runs: number; silent: number; kinds: Partial<Record<RunKind, number>> }[];
  blocked?: string;
  reported?: { at: string; percent?: number; resetsAt?: string };
};

const HOUR = 3_600_000;
/** This many unanswered runs in a row mean the Bot is out (allowance spent, routine paused); then one try an hour finds out. */
const SILENT_RUNS = 2;
/** A caller that waited less than this may just have left before a slow run ended. */
const FAIR_WAIT_MS = 120_000;
const kst = (ms: number) => new Date(ms + 9 * HOUR).toISOString();

export class GrokBotUsage {
  readonly #file: string;
  readonly #now: () => number;
  readonly #runs: Run[] = [];
  #report: Report | undefined;

  constructor(file: string, now: () => number = Date.now) {
    this.#file = file;
    this.#now = now;
    if (!existsSync(file)) return;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line) continue;
      try {
        const row = JSON.parse(line) as Run | Report;
        if ("report" in row) this.#report = row;
        else this.#runs.push(row);
      } catch {
        // A line cut off by a crash loses that one row, not the ledger.
      }
    }
  }

  /** One finished run; ms is how long the caller waited. */
  record(kind: RunKind, ms: number, outcome: Run["outcome"]): void {
    const run: Run = { at: this.#now(), kind, ms, outcome: outcome === "silent" && ms < FAIR_WAIT_MS ? "failed" : outcome };
    this.#runs.push(run);
    appendFileSync(this.#file, `${JSON.stringify(run)}\n`);
  }

  /** The percent and reset time the user read in the app. */
  report(percent: number | undefined, resetsAt: number | undefined): void {
    this.#report = { at: this.#now(), report: true, ...(percent === undefined ? {} : { percent }), ...(resetsAt === undefined ? {} : { resetsAt }) };
    appendFileSync(this.#file, `${JSON.stringify(this.#report)}\n`);
  }

  /** Why a call should not start now; undefined when it may. */
  blocked(): string | undefined {
    const now = this.#now();
    const r = this.#report;
    if (r?.resetsAt !== undefined && r.resetsAt > now && (r.percent ?? 100) >= 100) {
      return `the user's weekly Grok Bot usage is spent until ${kst(r.resetsAt).slice(0, 16).replace("T", " ")} KST; try after that`;
    }
    const last = this.#runs.slice(-SILENT_RUNS);
    const at = last.at(-1)?.at ?? 0;
    if (last.length === SILENT_RUNS && last.every((x) => x.outcome === "silent") && at > now - HOUR && (r?.resetsAt === undefined || r.resetsAt > now || at > r.resetsAt)) {
      return `Grok Bot left the last ${SILENT_RUNS} runs unanswered, so its weekly usage is probably spent; calls pause until ${kst(at + HOUR).slice(11, 16)} KST. Ask the user for the percent and reset time in the Grok Bot app (Settings, Usage & billing) and record them with grokbot_usage`;
    }
    return undefined;
  }

  /** When a run of this kind last ended (0: never), so a paced job keeps its pace over a restart. */
  lastAt(kind: RunKind): number {
    return this.#runs.findLast((r) => r.kind === kind)?.at ?? 0;
  }

  /** Runs per KST day, newest first. */
  summary(days = 7): GrokBotUsageSummary {
    const now = this.#now();
    const rows = Array.from({ length: days }, (_, n) => ({ day: kst(now - n * 24 * HOUR).slice(0, 10), runs: 0, silent: 0, kinds: {} as Partial<Record<RunKind, number>> }));
    const byDay = new Map(rows.map((d) => [d.day, d]));
    for (const r of this.#runs) {
      const d = byDay.get(kst(r.at).slice(0, 10));
      if (d === undefined) continue;
      d.runs++;
      if (r.outcome === "silent") d.silent++;
      d.kinds[r.kind] = (d.kinds[r.kind] ?? 0) + 1;
    }
    const blocked = this.blocked();
    const rep = this.#report;
    return {
      days: rows,
      ...(blocked === undefined ? {} : { blocked }),
      ...(rep === undefined ? {} : { reported: { at: new Date(rep.at).toISOString(), ...(rep.percent === undefined ? {} : { percent: rep.percent }), ...(rep.resetsAt === undefined ? {} : { resetsAt: new Date(rep.resetsAt).toISOString() }) } }),
    };
  }
}
