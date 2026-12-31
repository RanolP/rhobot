import { existsSync } from "node:fs";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { openStore, together, writeTouches, type Touch } from "./store.ts";

/** What the week files say of an event: where it was last sent, and whether a rule ended it (dropped, or taken into the batch named). */
export type EventState = { body: string; dest?: string; ended?: { by: "drop" | "batch"; id: string } };
/** What a destination's journal says of an event. */
export type DeliveryState = { attempts: number; done: boolean };
/** An event nobody finished yet. attempts: how often its destination began on it. */
export type Waiting = { id: string; body: string; dest?: string; attempts: number };

const RULE = "rule";
/** A delivery that is done finishes its event, when that is still the event's destination. */
const TAKE = "UPDATE event SET call = ? WHERE id = ? AND dest = ? AND call IS NULL";
/** The delivery that finished an event where it was last sent, if one did. */
const DONE_AT = "(SELECT id FROM call WHERE id = event.dest || '/' || event.id AND state = 'done')";

/**
 * The store as the orchestrator uses it while the JSONL journals are still written too: each method is what one of their
 * records says, with their meaning. An event journaled again is open again, at no destination, and one is finished when the
 * destination it was last sent to has it done. Goes once turns are kept in the store (Store) alone.
 *
 * A delivery is the call "<destination>/<event id>", its input the event's id.
 */
export class Mirror {
  readonly #db: DatabaseSync;
  readonly #ready = new Map<string, StatementSync>();

  /** reading: only looks, also while another process writes; undefined when there is no store. */
  static reading(file: string): Mirror | undefined {
    return existsSync(file) ? new Mirror(new DatabaseSync(file, { readOnly: true, timeout: 5_000 })) : undefined;
  }

  constructor(from: string | DatabaseSync) {
    this.#db = typeof from === "string" ? openStore(from) : from;
  }

  /** A statement, made ready once: reading in years of journals runs a few of them a million times. */
  #sql(text: string): StatementSync {
    let ready = this.#ready.get(text);
    if (ready === undefined) this.#ready.set(text, (ready = this.#db.prepare(text)));
    return ready;
  }

  /** The event with this id as it came in; undefined when none did. */
  body(id: string): string | undefined {
    const row = this.#sql("SELECT body FROM event WHERE id = ?").get(id);
    return row === undefined ? undefined : String(row["body"]);
  }

  touches(touches: readonly Touch[]): void {
    writeTouches(this.#db, touches);
  }

  /** An event came in, or is taken up again. */
  event(id: string, body: string): void {
    this.#sql("INSERT INTO event (id, body) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET body = excluded.body, dest = NULL, call = NULL").run(id, body);
  }

  routed(id: string, dest: string): void {
    together(this.#db, () => {
      this.#sql("UPDATE event SET dest = ? WHERE id = ?").run(dest, id);
      this.#sql(`UPDATE event SET call = ${DONE_AT} WHERE id = ?`).run(id);
    });
  }

  dropped(id: string): void {
    together(this.#db, () => this.#end([id], { by: "drop", id }));
  }

  /** Events held by a rule go on as one: they are finished, and the batch is there, in one step. */
  released(ids: readonly string[], id: string, body: string): void {
    together(this.#db, () => {
      this.#end(ids, { by: "batch", id });
      this.event(id, body);
    });
  }

  attempt(dest: string, id: string): void {
    this.#sql(`
      INSERT INTO call (id, dest, op, uses, input, state, attempt) VALUES (?, ?, 'deliver', '[]', ?, 'running', 1)
      ON CONFLICT (id) DO UPDATE SET attempt = attempt + 1`).run(`${dest}/${id}`, dest, JSON.stringify(id));
  }

  done(dest: string, id: string): void {
    together(this.#db, () => {
      this.#sql(`
        INSERT INTO call (id, dest, op, uses, input, state) VALUES (?, ?, 'deliver', '[]', ?, 'done')
        ON CONFLICT (id) DO UPDATE SET state = 'done'`).run(`${dest}/${id}`, dest, JSON.stringify(id));
      this.#sql(TAKE).run(`${dest}/${id}`, id, dest);
    });
  }

  /** Events nobody finished yet (those sent to dest, when given), in the order they first came. */
  waiting(dest?: string): Waiting[] {
    const rows = this.#sql(`
      SELECT event.id, event.body, event.dest, coalesce(c.attempt, 0) AS attempts FROM event LEFT JOIN call c ON c.id = event.dest || '/' || event.id
      WHERE event.call IS NULL ${dest === undefined ? "" : "AND event.dest = ?"} ORDER BY event.seq`).all(...(dest === undefined ? [] : [dest]));
    return rows.map((row) => ({ id: String(row["id"]), body: String(row["body"]), ...(row["dest"] === null ? {} : { dest: String(row["dest"]) }), attempts: Number(row["attempts"]) }));
  }

  /** Ids of the events that handling this one made: "<id>.<n>". */
  children(id: string): string[] {
    // "/" is the character after ".".
    return this.#sql("SELECT id FROM event WHERE id >= ? || '.' AND id < ? || '/'").all(id, id).map((row) => String(row["id"]));
  }

  /** Where each of these events was last sent; one that was not is absent. */
  destinations(ids: Iterable<string>): Map<string, string> {
    const one = this.#sql("SELECT dest FROM event WHERE id = ? AND dest IS NOT NULL");
    return new Map([...ids].flatMap((id) => one.all(id).map((row): [string, string] => [id, String(row["dest"])])));
  }

  /** How much of each journal file was read in, by its path in the data directory. */
  read(): Map<string, number> {
    return new Map(this.#sql("SELECT file, size FROM journal").all().map((row) => [String(row["file"]), Number(row["size"])]));
  }

  /** Nothing counts as read in, so the next start reads all of it again. */
  forget(): void {
    this.#sql("DELETE FROM journal").run();
  }

  /** Runs what reads the journals in as one step: cut off, it was never begun. One step also waits for the drive once, not for each of a thousand files. */
  readingIn<T>(run: () => T): T {
    // Ids are random, so each entry lands somewhere else in the indexes: with 2 MB of them in memory (SQLite's own choice) most are fetched again.
    this.#db.exec("PRAGMA cache_size = -65536");
    try {
      return together(this.#db, run);
    } finally {
      this.#db.exec("PRAGMA cache_size = -2000");
    }
  }

  /** Reads a week file in. Returns how many of its events were not in the store as it has them. dropped: events it ends that came in an earlier week. */
  week(file: string, size: number, events: ReadonlyMap<string, EventState>, dropped: Iterable<string>): number {
    // Finished where it was last sent, or not. Of an event the store has, only one that differs is written.
    const put = this.#sql(`
      INSERT INTO event (id, body, dest, call) VALUES (?1, ?2, ?3, (SELECT id FROM call WHERE id = ?3 || '/' || ?1 AND state = 'done'))
      ON CONFLICT (id) DO UPDATE SET body = excluded.body, dest = excluded.dest, call = excluded.call
      WHERE body IS NOT excluded.body OR dest IS NOT excluded.dest OR (call IS NOT excluded.call AND (?4 = 0 OR excluded.call IS NOT NULL))`);
    let changed = 0;
    for (const [id, { body, dest, ended }] of events) {
      let differs = Number(put.run(id, body, dest ?? null, ended === undefined ? 0 : 1).changes) > 0;
      if (ended !== undefined && this.#end([id], ended) > 0) differs = true;
      if (differs) changed++;
    }
    changed += this.#endEach(dropped);
    this.#readIn(file, size);
    return changed;
  }

  /** Reads a destination's journal in. Returns how many of its deliveries were not in the store as it has them. */
  deliveries(file: string, size: number, dest: string, states: ReadonlyMap<string, DeliveryState>): number {
    const put = this.#sql(`
      INSERT INTO call (id, dest, op, uses, input, state, attempt) VALUES (?, ?, 'deliver', '[]', ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET state = excluded.state, attempt = excluded.attempt WHERE state IS NOT excluded.state OR attempt IS NOT excluded.attempt`);
    let changed = 0;
    for (const [id, { attempts, done }] of states) {
      const differs = Number(put.run(`${dest}/${id}`, dest, JSON.stringify(id), done ? "done" : "running", attempts).changes) > 0;
      const taken = done && Number(this.#sql(TAKE).run(`${dest}/${id}`, id, dest).changes) > 0;
      if (differs || taken) changed++;
    }
    this.#readIn(file, size);
    return changed;
  }

  /** Every event, oldest first, with what ended it. */
  *events(): Iterable<{ id: string } & EventState & { done: boolean }> {
    for (const row of this.#sql("SELECT event.id, event.body, event.dest, c.op, c.input FROM event LEFT JOIN call c ON c.id = event.call ORDER BY event.seq").iterate()) {
      const op = row["op"];
      yield {
        id: String(row["id"]), body: String(row["body"]), done: op !== null,
        ...(row["dest"] === null ? {} : { dest: String(row["dest"]) }),
        ...(op === "drop" || op === "batch" ? { ended: { by: op, id: JSON.parse(String(row["input"])) as string } } : {}),
      };
    }
  }

  /** Every delivery. */
  *calls(): Iterable<{ dest: string; id: string } & DeliveryState> {
    for (const row of this.#sql("SELECT dest, input, state, attempt FROM call WHERE op = 'deliver' ORDER BY rowid").iterate()) {
      yield { dest: String(row["dest"]), id: JSON.parse(String(row["input"])) as string, attempts: Number(row["attempt"]), done: row["state"] === "done" };
    }
  }

  close(): void {
    this.#db.close();
  }

  #readIn(file: string, size: number): void {
    this.#sql("INSERT INTO journal (file, size) VALUES (?, ?) ON CONFLICT (file) DO UPDATE SET size = excluded.size").run(file, size);
  }

  #endEach(ids: Iterable<string>): number {
    let ended = 0;
    for (const id of ids) ended += this.#end([id], { by: "drop", id });
    return ended;
  }

  /** Ends those of the events that nobody finished. */
  #end(ids: readonly string[], { by, id }: { by: "drop" | "batch"; id: string }): number {
    const open = this.#sql("SELECT 1 FROM event WHERE id = ? AND call IS NULL");
    const waiting = ids.filter((each) => open.get(each) !== undefined);
    if (waiting.length === 0) return 0;
    this.#sql("INSERT INTO call (id, dest, op, uses, input, state) VALUES (?, ?, ?, '[]', ?, 'done') ON CONFLICT (id) DO NOTHING").run(`${by}/${id}`, RULE, by, JSON.stringify(id));
    const end = this.#sql("UPDATE event SET call = ? WHERE id = ?");
    for (const each of waiting) end.run(`${by}/${id}`, each);
    return waiting.length;
  }

}
