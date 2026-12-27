import type { OkfMemory } from "../memory/okf.ts";
import { formatWhen, isPast, nudgeAt, parseWhen, wall, whenLabel, whenOrder } from "./when.ts";

/** One of the user's own to-dos: a memory note under todo/. when: how loosely its time is known (src/todo/when.ts). */
export type Todo = { path: string; title: string; description?: string; someday?: boolean; when?: string };
/** Something on the user's calendar, read only: it stands among the to-dos by time. */
export type CalendarEvent = { title: string; when: string };

const FOLDER = "todo/";

/** The to-dos, those with a time first and in its order, the rest as the folder lists them. */
export function userTodos(memory: OkfMemory): Todo[] {
  const order = (t: Todo) => {
    const w = t.when === undefined ? undefined : parseWhen(t.when);
    return w === undefined ? Number.POSITIVE_INFINITY : whenOrder(w);
  };
  return memory
    .list(FOLDER)
    .map((c) => ({ path: c.path, title: c.title ?? c.path, ...(c.description === undefined ? {} : { description: c.description }), ...(c.tags?.includes("someday") ? { someday: true } : {}), ...(c.when === undefined || parseWhen(c.when) === undefined ? {} : { when: c.when }) }))
    .map((t) => ({ t, at: order(t) }))
    .sort((a, b) => (a.at === b.at ? 0 : a.at - b.at))
    .map(({ t }) => t);
}

/** Writes a new to-do from the to-do window; returns its path. */
export function addTodo(memory: OkfMemory, title: string, when: string | undefined): string {
  const slug = title.normalize("NFC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "todo";
  const taken = new Set(memory.list(FOLDER).map((c) => c.path));
  let path = `${FOLDER}${slug}.md`;
  for (let n = 2; taken.has(path); n++) path = `${FOLDER}${slug}-${n}.md`;
  return memory.write(path, { type: "todo", title, basis: "told", source: "할 일 창", ...(when === undefined ? {} : { when }) }, "").path;
}

/** Gives a to-do another time, or none; false when there is no such to-do. */
export function setTodoWhen(memory: OkfMemory, path: string, when: string | undefined): boolean {
  if (!memory.list(FOLDER).some((c) => c.path === path)) return false;
  memory.setFields(path, { when });
  return true;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

type Seen = { seen: number; told?: true };
type Kept = { get(key: string): Seen | undefined; set(key: string, value: Seen): unknown };

/**
 * Speaks up once for a to-do whose time comes near (nudgeAt). kept outlives the process: a restart neither repeats one nor
 * drops one that fell due meanwhile. One written after its moment to speak is not told: the user has just said it.
 */
export class TodoNudger {
  readonly #todos: () => Todo[];
  readonly #kept: Kept;
  readonly #say: (text: string) => boolean;

  constructor(options: { todos: () => Todo[]; kept: Kept; say: (text: string) => boolean }) {
    this.#todos = options.todos;
    this.#kept = options.kept;
    this.#say = options.say;
  }

  run(nowMs: number = Date.now()): void {
    const now = wall(nowMs);
    for (const t of this.#todos()) {
      const w = t.when === undefined || t.someday ? undefined : parseWhen(t.when);
      if (w === undefined || isPast(w, now)) continue;
      const key = `${t.path}|${formatWhen(w)}`;
      const had = this.#kept.get(key);
      if (had === undefined) this.#kept.set(key, { seen: now });
      else if (had.told !== true && had.seen < nudgeAt(w) && now >= nudgeAt(w) && this.#say(`<b>${esc(whenLabel(w, now))}</b> ${esc(t.title)}`)) this.#kept.set(key, { ...had, told: true });
    }
  }
}

type RawEvent = { title?: unknown; start?: unknown; duration?: unknown; timeZone?: unknown; isAllDay?: unknown; participants?: unknown };

/** A wall clock time in another zone, in Seoul's. */
function toSeoul(local: string, zone: string): number {
  const asUtc = Date.parse(`${local}Z`);
  if (zone === "" || zone === "Asia/Seoul") return asUtc / 60_000;
  const shown = new Intl.DateTimeFormat("sv-SE", { timeZone: zone, dateStyle: "short", timeStyle: "medium" }).format(asUtc);
  return wall(asUtc - (Date.parse(`${shown.replace(" ", "T")}Z`) - asUtc));
}

/** search_events' answer as calendar rows. An event its own organizer declined is off. */
export function parseEvents(result: unknown): CalendarEvent[] | undefined {
  const r = result as { content?: { type: string; text?: string }[]; isError?: boolean } | undefined;
  if (!r || r.isError) return undefined;
  let rows: unknown;
  try {
    rows = JSON.parse((r.content ?? []).map((c) => c.text ?? "").join(""));
  } catch {
    return undefined;
  }
  if (!Array.isArray(rows)) return undefined;
  return (rows as RawEvent[]).flatMap((e) => {
    if (typeof e.title !== "string" || typeof e.start !== "string") return [];
    const people = Array.isArray(e.participants) ? (e.participants as { status?: string; roles?: { owner?: boolean } }[]) : [];
    if (people.some((p) => p.roles?.owner === true && p.status === "declined")) return [];
    const start = toSeoul(e.start.slice(0, 19), e.isAllDay === true ? "" : String(e.timeZone ?? ""));
    if (Number.isNaN(start)) return [];
    const d = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:\d+S)?)?$/.exec(String(e.duration ?? ""));
    const long = d ? Number(d[1] ?? 0) * 10_080 + Number(d[2] ?? 0) * 1440 + Number(d[3] ?? 0) * 60 + Number(d[4] ?? 0) : 0;
    const when = e.isAllDay === true
      ? long > 1440 ? formatWhen({ from: { at: start, day: true }, to: { at: start + long - 1440, day: true } }) : formatWhen({ at: { at: start, day: true } })
      : long > 1 ? formatWhen({ from: { at: start }, to: { at: start + long } }) : formatWhen({ at: { at: start } });
    return [{ title: e.title, when }];
  });
}

/**
 * The next week of the user's calendar. Whoever asks gets what was read last at once; a read older than ttlMs starts
 * another behind it. Only an open panel asks, so nothing is read while no one looks.
 */
export function calendarReader(call: (name: string, args: Record<string, unknown>) => Promise<unknown>, options: { ttlMs?: number; now?: () => number; log?: (m: string) => void } = {}): () => CalendarEvent[] {
  const now = options.now ?? Date.now;
  let events: CalendarEvent[] = [];
  let at = Number.NEGATIVE_INFINITY;
  return () => {
    if (now() - at >= (options.ttlMs ?? 10 * 60_000)) {
      at = now();
      call("fastmail__search_events", { after: "today", before: "7 days from now", limit: 50 }).then(
        (result) => {
          const read = parseEvents(result);
          if (read === undefined) options.log?.("calendar: search_events gave no list");
          else events = read;
        },
        (error: unknown) => options.log?.(`calendar: read failed: ${error instanceof Error ? error.message : String(error)}`),
      );
    }
    const t = wall(now());
    return events.filter((e) => {
      const w = parseWhen(e.when);
      return w !== undefined && !isPast(w, t);
    });
  };
}
