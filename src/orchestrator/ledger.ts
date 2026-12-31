import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Mirror, STORE_DB, type DeliveryState, type Touch } from "../core/index.ts";
import { DeliveryJournals, EventJournal, JsonlFile, type EventLocator, type EventRecord } from "../durable/journal.ts";
import type { Event } from "./event.ts";
import { deliveryStates, journalsOf, merged, weekStates } from "./ledger-files.ts";

/** An event the process before left unfinished. children: the events handling it already made. */
export type Unfinished = { event: Event; destination?: string; attempts: number; children: string[] };

/** Brings the store up to the journals: a version that knew only them may have run since, or this one was cut off between the two. Returns how many entries it lacked. */
export function catchUp(mirror: Mirror, dataDir: string, warn: (message: string) => void): number {
  const read = mirror.read();
  const { weeks, deliveries } = journalsOf(dataDir);
  let lacked = 0;
  // A destination's journal that moved to the archive may have been added to one already there, so its attempts are counted over both.
  const changed = new Set(deliveries.filter(({ path, size }) => read.get(path) !== size).map(({ dest }) => dest));
  const states = new Map<string, Map<string, DeliveryState>>();
  for (const { path, size, dest } of deliveries) {
    if (!changed.has(dest)) continue;
    const all = states.get(dest) ?? new Map<string, DeliveryState>();
    for (const [id, state] of deliveryStates(join(dataDir, path), warn)) all.set(id, merged(all.get(id), state));
    states.set(dest, all);
    lacked += mirror.deliveries(path, size, dest, all);
  }
  // A later week's word on an event holds over an earlier one's, so from the first file that changed on all are read again.
  const from = weeks.findIndex(({ path, size }) => read.get(path) !== size);
  if (from === -1) return lacked;
  let newest: ReadonlyMap<string, unknown> = new Map();
  for (const { path, size } of weeks.slice(from)) {
    const { events, dropped } = weekStates(join(dataDir, path), warn);
    lacked += mirror.week(path, size, events, dropped);
    newest = events;
  }
  // What is open is written into each new week, so an event that is not in the newest one is over, also when nothing says how
  // (an early version kept less): the journals would never bring it back, and the store must not either.
  for (const { id } of mirror.waiting()) if (!newest.has(id)) mirror.dropped(id);
  return lacked;
}

/**
 * What came in and what became of it, written to the JSONL journals and then to the core's store. The version before reads
 * only the journals, so until turns move into the store (#6) both are written, the journals first: they never lack anything,
 * and the store catches up with them at the next start.
 *
 * The store says what is left to do. When it cannot be opened, written or trusted, this process goes on with the journals
 * alone, as the version before did: a message is never lost or held up by the second copy.
 */
export class Ledger {
  readonly deliveries: DeliveryJournals;
  readonly #events: EventJournal;
  readonly #log: (message: string) => void;
  #mirror: Mirror | undefined;
  /** What threads read while there was no store to write it to. The next start takes it in. */
  readonly #unwritten: JsonlFile;

  constructor(dataDir: string, options: { now: () => number; log: (message: string) => void }) {
    this.#log = options.log;
    this.#unwritten = new JsonlFile(join(dataDir, "touches.jsonl"));
    this.deliveries = new DeliveryJournals(join(dataDir, "deliveries"), join(dataDir, "archive", "deliveries"), options.log);
    this.#events = new EventJournal({
      dir: join(dataDir, "events"),
      archiveDir: join(dataDir, "archive", "events"),
      now: options.now,
      warn: options.log,
      doneIds: (destination) => this.deliveries.scan(destination).done,
    });
    this.#store("open", () => {
      const file = join(dataDir, STORE_DB);
      const first = !existsSync(file);
      const mirror = (this.#mirror = new Mirror(file));
      const started = performance.now();
      // The journals have warned of their torn lines already.
      const lacked = mirror.readingIn(() => catchUp(mirror, dataDir, () => {}));
      if (!first && lacked > 0) this.#log(`store: took ${lacked} entries from the journals that it lacked, in ${Math.round(performance.now() - started)} ms`);
      const key = (id: string, destination: string | undefined) => JSON.stringify([id, destination]);
      const open = new Set(this.#events.pending.map(({ event, destination }) => key(event.id, destination)));
      const waiting = mirror.waiting();
      if (waiting.length !== open.size || !waiting.every(({ id, dest }) => open.has(key(id, dest)))) {
        mirror.forget();
        throw new Error(`it has ${waiting.length} events open and the journals ${open.size}, or not the same ones; it reads all of them again at the next start`);
      }
      mirror.touches(this.#unwritten.read(options.log) as Touch[]);
      rmSync(this.#unwritten.path, { force: true });
    });
  }

  /** What the process before left unfinished, in the order it came. */
  unfinished(): Unfinished[] {
    const stored = this.#store("read", (mirror) => mirror.waiting().map(({ id, body, dest, attempts }): Unfinished => ({
      event: JSON.parse(body) as Event, ...(dest === undefined ? {} : { destination: dest }), attempts, children: dest === undefined ? [] : mirror.children(id),
    })));
    if (stored !== undefined) return stored;
    const scans = new Map<string, ReturnType<DeliveryJournals["scan"]>>();
    const weekIds = this.#events.pending.length > 0 ? this.#events.allIds() : new Set<string>();
    return this.#events.pending.map(({ event, destination }) => {
      if (destination === undefined) return { event, attempts: 0, children: [] };
      const state = scans.get(destination) ?? this.deliveries.scan(destination);
      scans.set(destination, state);
      // A crash between a child's event record and its emitted record leaves the child only in the week file.
      const children = new Set([...(state.emitted.get(event.id) ?? []), ...[...weekIds].filter((id) => id.startsWith(`${event.id}.`))]);
      return { event, destination, attempts: state.attempts.get(event.id) ?? 0, children: [...children] };
    });
  }

  /** Ids of the events sent to a destination that it has not finished. */
  open(destination: string): string[] {
    return this.#store("read", (mirror) => mirror.waiting(destination).map(({ id }) => id)) ?? this.#events.unfinished().filter((entry) => entry.destination === destination).map((entry) => entry.event.id);
  }

  /** Where each of these events was last sent; one that was not is absent. */
  destinations(ids: ReadonlySet<string>): Map<string, string> {
    const stored = this.#store("read", (mirror) => mirror.destinations(ids));
    if (stored !== undefined) return stored;
    const found = new Map<string, string>();
    for (const r of this.#events.records()) if (r.kind === "routed" && r.id !== undefined && r.destination !== undefined && ids.has(r.id)) found.set(r.id, r.destination);
    return found;
  }

  /** The event that came in under this id, if one did. */
  known(id: string): Event | undefined {
    const stored = this.#store("read", (mirror) => ({ body: mirror.body(id) }));
    if (stored === undefined) return this.#events.recent(id);
    return stored.body === undefined ? undefined : (JSON.parse(stored.body) as Event);
  }

  /** Writes down what a thread read. Never throws: the thread has read it either way. */
  touch(touches: readonly Touch[]): void {
    if (touches.length === 0 || this.#store("write", (mirror) => (mirror.touches(touches), true)) === true) return;
    try {
      for (const touch of touches) this.#unwritten.append(touch);
    } catch (error) {
      this.#log(`touch of ${touches[0]?.thread} not written: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  append(record: EventRecord): EventLocator {
    const at = this.#events.append(record);
    this.#store("write", (mirror) => {
      if (record.kind === "event") mirror.event(record.event.id, JSON.stringify(record.event));
      else if (record.kind === "routed") mirror.routed(record.id, record.destination);
      else if (record.kind === "dropped") mirror.dropped(record.id);
      else mirror.released(record.ids, record.event.id, JSON.stringify(record.event));
    });
    return at;
  }

  attempt(destination: string, id: string): void {
    this.deliveries.attempt(destination, id);
    this.#store("write", (mirror) => mirror.attempt(destination, id));
  }

  done(destination: string, id: string): void {
    this.deliveries.done(destination, id);
    this.#store("write", (mirror) => mirror.done(destination, id));
  }

  // Read from the journals: a thread's record (threads/) says where in them each body is, until it moves into the store too (#6).
  records(): Partial<EventRecord>[] {
    return this.#events.records();
  }
  locate(id: string): EventLocator | undefined {
    return this.#events.locate(id);
  }
  read(at: EventLocator, id: string): Event | undefined {
    return this.#events.read(at, id);
  }
  find(ids: ReadonlySet<string>): Map<string, Event> {
    return this.#events.find(ids);
  }

  close(): void {
    this.#unwritten.close();
    this.#mirror?.close();
    this.#mirror = undefined;
  }

  /** Runs one step on the store. The first that fails is the last: undefined from then on, and the journals answer. */
  #store<T>(what: string, run: (mirror: Mirror) => T): T | undefined {
    if (what !== "open" && this.#mirror === undefined) return undefined;
    try {
      return run(this.#mirror as Mirror);
    } catch (error) {
      this.#log(`store: ${what} failed, so this process goes on with the journals alone: ${error instanceof Error ? error.message : String(error)}`);
      try {
        this.close();
      } catch {
        this.#mirror = undefined;
      }
      return undefined;
    }
  }
}
