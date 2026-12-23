import { Cron } from "croner";
import { randomUUID } from "node:crypto";
import { JsonlFile } from "../durable/journal.ts";

export const TIMEZONE = "Asia/Seoul";
const KST_OFFSET_MS = 9 * 3_600_000;

/** Exactly one of at / in / cron / after. A zone-less `at` is read as Asia/Seoul. */
export type ScheduleSpec = { at?: string; in?: string; cron?: string; after?: string; text: string; skill?: string };

/** at: absolute due time (ms) of a one-shot; after: a one-shot with no time, fired by threadDone() of that thread; cron: recurring; cursor: the time up to which a cron has been evaluated (created, or last fired); skill: a skill the run follows. */
export type Schedule = { id: string; threadId: string; text: string; createdAt: number; at?: number; after?: string; cron?: string; cursor: number; skill?: string; paused?: boolean };

/** ran: a run started by hand (run now); it is history only and leaves the cron cursor where it was. paused: paused or resumed at `at` (a resumed cron skips the runs it missed). */
type Record = { kind: "added"; schedule: Schedule } | { kind: "fired"; id: string; at: number } | { kind: "ran"; id: string; at: number } | { kind: "cancelled"; id: string } | { kind: "paused"; id: string; paused: boolean; at: number } | { kind: "outcome"; id: string; ok: boolean; note?: string } | { kind: "adopted"; id: string; threadId: string };
/** One past run: when, how it started, and (once the run's turn reported it) whether it did its job. */
export type ScheduleRun = { at: number; by: "due" | "manual"; ok?: boolean; note?: string };
/** How many past runs list() shows per schedule. */
const HISTORY = 5;

const UNITS: { [unit: string]: number } = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** "10m", "1h30m", "2d". */
export function parseDuration(text: string): number {
  if (!/^(\d+[smhd])+$/.test(text)) throw new Error(`in: "${text}" is not a duration like 10m, 1h30m or 2d`);
  let total = 0;
  for (const [, n, unit] of text.matchAll(/(\d+)([smhd])/g)) total += Number(n) * (UNITS[unit as string] as number);
  if (total <= 0) throw new Error(`in: "${text}" must be longer than zero`);
  return total;
}

export function parseAt(input: string): number {
  // A bare date (agenda due/expires are often just a day) means 09:00 KST that day.
  const text = /^\d{4}-\d{2}-\d{2}$/.test(input) ? `${input}T09:00` : input;
  const zoned = /(Z|[+-]\d{2}:?\d{2})$/.test(text);
  if (!zoned && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text)) throw new Error(`at: "${text}" is not an ISO datetime like 2026-12-01T09:00`);
  const ms = Date.parse(zoned ? text : `${text}+09:00`);
  if (Number.isNaN(ms)) throw new Error(`at: "${text}" is not a valid datetime`);
  return ms;
}

/** ISO text in Asia/Seoul (+09:00), the zone every time shown to the agent uses. */
export function kst(ms: number): string {
  return new Date(ms + KST_OFFSET_MS).toISOString().replace("Z", "+09:00");
}

export function nextCron(expression: string, after: number): number | undefined {
  return new Cron(expression, { timezone: TIMEZONE, paused: true }).nextRun(new Date(after))?.getTime();
}

/** What happened in the thread an `after` schedule waits on: its deploy landed or failed, or it ended with no deploy left to wait for. */
export type ThreadDone = { thread: string; what: "deploy.succeeded" | "deploy.failed" | "ended"; sha?: string };

export type SchedulerOptions = {
  /** JSONL file in the state dir; the schedules are rebuilt from it at construction. */
  file: string;
  now?: () => number;
  /** Called once per due schedule. Called before the fired record, so a crash in between repeats a fire rather than losing it. */
  fire: (schedule: Schedule, cause?: ThreadDone) => void;
  log?: (message: string) => void;
};

/**
 * Persistent one-shot and cron schedules. tick() fires whatever is due; start() runs it at startup (so anything missed while
 * down fires then, a recurrence once however many runs were missed) and again whenever the next schedule falls due.
 */
export class Scheduler {
  readonly #file: JsonlFile;
  readonly #now: () => number;
  readonly #fire: SchedulerOptions["fire"];
  readonly #log: (message: string) => void;
  readonly #active = new Map<string, Schedule>();
  /** The latest runs per schedule id, oldest first: when and whether it fell due or was run by hand. */
  readonly #runs = new Map<string, ScheduleRun[]>();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #started = false;

  constructor(options: SchedulerOptions) {
    this.#file = new JsonlFile(options.file);
    this.#now = options.now ?? Date.now;
    this.#fire = options.fire;
    this.#log = options.log ?? ((message) => console.error(message));
    for (const record of this.#file.read(this.#log) as Partial<Record>[]) {
      if (record.kind === "added" && record.schedule) this.#active.set(record.schedule.id, record.schedule);
      else if (record.kind === "cancelled" && record.id !== undefined) this.#active.delete(record.id);
      else if (record.kind === "ran" && record.id !== undefined && record.at !== undefined) this.#ran(record.id, record.at, "manual");
      else if (record.kind === "paused" && record.id !== undefined && record.paused !== undefined && record.at !== undefined) this.#setPaused(record.id, record.paused, record.at);
      else if (record.kind === "outcome" && record.id !== undefined && record.ok !== undefined) this.#outcome(record.id, record.ok, record.note);
      else if (record.kind === "adopted" && record.id !== undefined && record.threadId !== undefined) {
        const schedule = this.#active.get(record.id);
        if (schedule) schedule.threadId = record.threadId;
      }
      else if (record.kind === "fired" && record.id !== undefined) {
        if (record.at !== undefined) this.#ran(record.id, record.at, "due");
        const schedule = this.#active.get(record.id);
        if (schedule?.cron === undefined) this.#active.delete(record.id);
        else if (record.at !== undefined) schedule.cursor = record.at;
      }
    }
  }

  add(threadId: string, spec: ScheduleSpec): { id: string } {
    const given = [spec.at, spec.in, spec.cron, spec.after].filter((v) => v !== undefined).length;
    if (given !== 1) throw new Error("give exactly one of at, in, cron, after");
    if (spec.after === threadId) throw new Error("after: this thread's own deploys already come back to it");
    if (spec.text === "") throw new Error("text must not be empty");
    const now = this.#now();
    const schedule: Schedule = { id: randomUUID().slice(0, 8), threadId, text: spec.text, createdAt: now, cursor: now, ...(spec.skill === undefined ? {} : { skill: spec.skill }) };
    if (spec.at !== undefined) {
      schedule.at = parseAt(spec.at);
      if (schedule.at <= now) throw new Error(`at: ${spec.at} is already past`);
    } else if (spec.in !== undefined) {
      schedule.at = now + parseDuration(spec.in);
    } else if (spec.after !== undefined) {
      schedule.after = spec.after;
    } else if (spec.cron !== undefined) {
      try {
        nextCron(spec.cron, now);
      } catch (error) {
        throw new Error(`cron: "${spec.cron}" is not a valid cron expression (${error instanceof Error ? error.message : String(error)})`);
      }
      schedule.cron = spec.cron;
    }
    this.#file.append({ kind: "added", schedule } satisfies Record);
    this.#active.set(schedule.id, schedule);
    this.#arm();
    return { id: schedule.id };
  }

  #ran(id: string, at: number, by: "due" | "manual"): void {
    this.#runs.set(id, [...(this.#runs.get(id) ?? []), { at, by }].slice(-HISTORY));
  }

  #outcome(id: string, ok: boolean, note: string | undefined): boolean {
    const last = this.#runs.get(id)?.at(-1);
    if (!last) return false;
    last.ok = ok;
    if (note === undefined) delete last.note;
    else last.note = note;
    return true;
  }

  /**
   * Moves a schedule to the thread that took its run. A fire whose owner thread had closed is placed in another thread by the
   * router; that thread is the one handling the routine now, so it must be able to report, pause and cancel it, and the next
   * fire goes straight to it. false when there is no such schedule or it already belongs there.
   */
  adopt(id: string, threadId: string): boolean {
    const schedule = this.#active.get(id);
    if (!schedule || schedule.threadId === threadId) return false;
    this.#file.append({ kind: "adopted", id, threadId } satisfies Record);
    schedule.threadId = threadId;
    return true;
  }

  /** Records whether the schedule's latest run did its job (note: why not, e.g. an expired login). false when the thread has no such schedule or it has not run. */
  report(threadId: string, id: string, ok: boolean, note?: string): boolean {
    const schedule = this.#active.get(id);
    if (!schedule || schedule.threadId !== threadId || !this.#runs.get(id)?.length) return false;
    this.#file.append({ kind: "outcome", id, ok, ...(note === undefined ? {} : { note }) } satisfies Record);
    return this.#outcome(id, ok, note);
  }

  /** The schedule's latest runs before now, oldest first (Asia/Seoul), with their reported outcomes. */
  history(id: string): { at: string; by: "due" | "manual"; ok?: boolean; note?: string }[] {
    return (this.#runs.get(id) ?? []).map((r) => ({ at: kst(r.at), by: r.by, ...(r.ok === undefined ? {} : { ok: r.ok }), ...(r.note === undefined ? {} : { note: r.note }) }));
  }

  /** The thread's own schedules with their next due time and latest runs (Asia/Seoul). A paused one shows next: null and paused: true. */
  list(threadId: string): { id: string; text: string; next: string | null; cron?: string; after?: string; skill?: string; paused?: true; runs?: { at: string; by: "due" | "manual"; ok?: boolean; note?: string }[] }[] {
    return [...this.#active.values()]
      .filter((s) => s.threadId === threadId)
      .map((s) => {
        const next = this.#due(s);
        const runs = this.history(s.id);
        return { id: s.id, text: s.text, next: next === undefined ? null : kst(next), ...(s.cron === undefined ? {} : { cron: s.cron }), ...(s.after === undefined ? {} : { after: s.after }), ...(s.skill === undefined ? {} : { skill: s.skill }), ...(s.paused ? { paused: true as const } : {}), ...(runs.length === 0 ? {} : { runs }) };
      });
  }

  #setPaused(id: string, paused: boolean, at: number): void {
    const schedule = this.#active.get(id);
    if (!schedule) return;
    if (paused) schedule.paused = true;
    else {
      delete schedule.paused;
      if (schedule.cron !== undefined) schedule.cursor = Math.max(schedule.cursor, at);
    }
  }

  /** Pauses (or resumes) the thread's schedule: a paused one never falls due; a resumed cron skips what it missed, a resumed past one-shot fires at once. false when the thread has no such schedule. */
  pause(threadId: string, id: string, paused: boolean): boolean {
    const schedule = this.#active.get(id);
    if (!schedule || schedule.threadId !== threadId) return false;
    const now = this.#now();
    this.#file.append({ kind: "paused", id, paused, at: now } satisfies Record);
    this.#setPaused(id, paused, now);
    this.#arm();
    return true;
  }

  /** Fires the thread's schedule now, as if due, without moving its next due time. false when the thread has no such schedule. */
  run(threadId: string, id: string): boolean {
    const schedule = this.#active.get(id);
    if (!schedule || schedule.threadId !== threadId) return false;
    const now = this.#now();
    this.#fire(schedule);
    this.#file.append({ kind: "ran", id, at: now } satisfies Record);
    this.#ran(id, now, "manual");
    return true;
  }

  /** Every thread's schedules with their next due time and latest runs (Asia/Seoul), like list. */
  listAll(): { id: string; threadId: string; text: string; next: string | null; cron?: string; after?: string; skill?: string; paused?: true; runs?: { at: string; by: "due" | "manual"; ok?: boolean; note?: string }[] }[] {
    return [...this.#active.values()].map((s) => {
      const next = this.#due(s);
      const runs = this.history(s.id);
      return { id: s.id, threadId: s.threadId, text: s.text, next: next === undefined ? null : kst(next), ...(s.cron === undefined ? {} : { cron: s.cron }), ...(s.after === undefined ? {} : { after: s.after }), ...(s.skill === undefined ? {} : { skill: s.skill }), ...(s.paused ? { paused: true as const } : {}), ...(runs.length === 0 ? {} : { runs }) };
    });
  }

  /** false when the thread has no such schedule. */
  cancel(threadId: string, id: string): boolean {
    const schedule = this.#active.get(id);
    if (!schedule || schedule.threadId !== threadId) return false;
    this.#file.append({ kind: "cancelled", id } satisfies Record);
    this.#active.delete(id);
    this.#arm();
    return true;
  }

  #due(schedule: Schedule): number | undefined {
    if (schedule.paused) return undefined;
    return schedule.cron === undefined ? schedule.at : nextCron(schedule.cron, schedule.cursor);
  }

  tick(): void {
    const now = this.#now();
    for (const schedule of [...this.#active.values()]) {
      const due = this.#due(schedule);
      if (due === undefined || due > now) continue;
      try {
        this.#fire(schedule);
      } catch (error) {
        this.#log(`schedule ${schedule.id} fire failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      this.#file.append({ kind: "fired", id: schedule.id, at: now } satisfies Record);
      this.#ran(schedule.id, now, "due");
      if (schedule.cron === undefined) this.#active.delete(schedule.id);
      else schedule.cursor = now;
    }
    this.#arm();
  }

  /** Fires, once, every schedule waiting on that thread (after). Paused ones keep waiting. */
  threadDone(cause: ThreadDone): void {
    const now = this.#now();
    for (const schedule of [...this.#active.values()]) {
      if (schedule.after !== cause.thread || schedule.paused) continue;
      try {
        this.#fire(schedule, cause);
      } catch (error) {
        this.#log(`schedule ${schedule.id} fire failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      this.#file.append({ kind: "fired", id: schedule.id, at: now } satisfies Record);
      this.#ran(schedule.id, now, "due");
      this.#active.delete(schedule.id);
    }
  }

  start(): void {
    this.#started = true;
    this.tick();
  }

  stop(): void {
    this.#started = false;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#file.close();
  }

  #arm(): void {
    if (!this.#started) return;
    clearTimeout(this.#timer);
    const dues = [...this.#active.values()].map((s) => this.#due(s)).filter((d): d is number => d !== undefined);
    if (dues.length === 0) return;
    const delay = Math.min(Math.max(Math.min(...dues) - this.#now(), 0), 2 ** 31 - 1);
    this.#timer = setTimeout(() => this.tick(), delay);
    this.#timer.unref();
  }
}
