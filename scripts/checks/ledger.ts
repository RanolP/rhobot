// Checks: the store says what the JSONL journals say, whichever version wrote them last, and a store that fails holds up nothing.
// Run alone: node scripts/checks/ledger.ts; with a number it goes that many random histories: node scripts/checks/ledger.ts 200.
import assert from "node:assert/strict";
import fs, { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Mirror, STORE_DB } from "../../src/core/index.ts";
import { DeliveryJournals, EventJournal, isoWeek } from "../../src/durable/journal.ts";
import type { Event } from "../../src/orchestrator/event.ts";
import { compare, exportJournals } from "../../src/orchestrator/ledger-files.ts";
import { Ledger } from "../../src/orchestrator/ledger.ts";
import { Orchestrator } from "../../src/orchestrator/orchestrator.ts";
import { ScriptedRouter } from "../../src/router/scripted.ts";
import { finish, tmp } from "../check-light.ts";

const rounds = Number(process.argv[2] ?? 0) || 3;
const WEEK = 7 * 86_400_000;
const event = (id: string, at: number, text = id): Event => ({ id, type: "work", source: "check", payload: { text }, createdAt: new Date(at).toISOString() });

/** The version before: the journals alone. */
function before(dir: string, now: () => number) {
  const deliveries = new DeliveryJournals(join(dir, "deliveries"), join(dir, "archive", "deliveries"), () => {});
  const events = new EventJournal({ dir: join(dir, "events"), archiveDir: join(dir, "archive", "events"), now, warn: () => {}, doneIds: (d) => deliveries.scan(d).done });
  return { deliveries, append: events.append.bind(events), attempt: deliveries.attempt.bind(deliveries), done: deliveries.done.bind(deliveries), close() {}, unfinished: () => events.unfinished().map(({ event: e, destination }) => ({ id: e.id, destination, attempts: destination === undefined ? 0 : (deliveries.scan(destination).attempts.get(e.id) ?? 0) })) };
}
const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : 1);

/** A made-up history: what the orchestrator does to its journals, over weeks, by this version and the one before in turns. */
async function history(dir: string, seed: number): Promise<void> {
  let state = seed;
  const random = (n: number) => (state = (state * 48271) % 2147483647) % n;
  let clock = Date.UTC(2026, 0, 5);
  let next = 0;
  const said: string[] = [];
  for (let start = 0; start < 8; start++) {
    // What this version is to do is what the one before would do at the same start.
    const expected = before(dir, () => clock).unfinished();
    const old = start > 0 && random(3) === 0;
    const ledger = old ? undefined : new Ledger(dir, { now: () => clock, log: (m) => said.push(m) });
    if (ledger !== undefined) {
      const found = ledger.unfinished();
      assert.deepEqual(found.map(({ event: e, destination, attempts }) => ({ id: e.id, destination, attempts })).sort(byId), expected.sort(byId), `seed ${seed}, start ${start}`);
      const { same, differences } = await compare(dir, 0);
      assert.ok(same, `seed ${seed}, start ${start}: ${JSON.stringify(differences)}`);
    }
    const now = ledger ?? before(dir, () => clock);
    const open = new Map(expected.map((e) => [e.id, e.destination]));
    const parked: string[] = [];
    for (let step = 0; step < 25; step++) {
      const ids = [...open.keys()];
      const id = ids[random(Math.max(1, ids.length))];
      const what = random(10);
      if (what < 4 || id === undefined) {
        const fresh = `e${next++}`;
        now.append({ kind: "event", event: event(fresh, clock) });
        open.set(fresh, undefined);
      } else if (open.get(id) === undefined) {
        const members = ids.filter((each) => open.get(each) === undefined).slice(0, 3);
        if (what === 4) {
          now.append({ kind: "dropped", id });
          open.delete(id);
        } else if (what === 5) {
          now.append({ kind: "released", ids: members, event: event(`batch-${id}`, clock) });
          for (const each of members) open.delete(each);
          open.set(`batch-${id}`, undefined);
        } else {
          const destination = ["sink:Unspecified", "thread:a", "thread:b/c", "interface:x"][random(4)] as string;
          now.append({ kind: "routed", id, destination });
          open.set(id, destination);
        }
      } else {
        const destination = open.get(id) as string;
        now.attempt(destination, id);
        if (what > 6) {
          now.done(destination, id);
          open.delete(id);
          if (destination.startsWith("sink:")) parked.push(id);
          else if (what === 9) now.append({ kind: "event", event: event(`${id}.0`, clock) }), open.set(`${id}.0`, undefined);
        }
      }
      // A person takes a parked event out of the inbox, or a failed turn says so again under the same id.
      const again = random(8) === 0 ? parked.pop() : undefined;
      if (again !== undefined && random(2) === 0) now.append({ kind: "dropped", id: again });
      else if (again !== undefined) {
        const destination = random(2) === 0 ? "sink:Unspecified" : "thread:a";
        now.append({ kind: "event", event: event(again, clock, `${again} again`) });
        if (random(4) > 0) now.append({ kind: "routed", id: again, destination });
        // At a destination that has it done already it is finished at once, as the journals have it.
        break;
      }
      if (random(40) === 0) clock += WEEK;
      if (random(30) === 0 && ![...open.values()].includes("thread:a")) now.deliveries.archive("thread:a");
    }
    // As it was written, before a next start could put it right.
    if (!old) {
      const { same, differences } = await compare(dir, 0);
      assert.ok(same, `seed ${seed}, after start ${start}: ${JSON.stringify(differences)}`);
    }
    // Cut off in the middle of a line.
    if (random(3) === 0) for (const name of readdirSync(join(dir, "events"))) appendFileSync(join(dir, "events", name), '{"kind":"eve');
    now.close();
  }
  assert.deepEqual(said.filter((m) => !m.startsWith("store: took") && !m.includes("unparseable")), [], `seed ${seed}`);
}

// What is written here a thousand times need not reach the drive, which takes milliseconds each on macOS: core.check.ts and durable.ts check that.
{
  fs.fdatasyncSync = () => {};
  fs.fsyncSync = () => {};
  syncBuiltinESMExports();
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (sql) {
    exec.call(this, sql.replace("synchronous = FULL", "synchronous = OFF"));
  };
}

let passed = false;
try {
  for (let seed = 1; seed <= rounds; seed++) await history(join(tmp, `history-${seed}`), seed);

  const NOW = Date.UTC(2026, 0, 5);
  const now = () => NOW;
  // Cut off between the two writes: the journals have an entry the store lacks, and the next start takes it over.
  const cut = join(tmp, "cut");
  {
    const said: string[] = [];
    const first = new Ledger(cut, { now, log: (m) => said.push(m) });
    first.append({ kind: "event", event: event("a", NOW) });
    first.append({ kind: "routed", id: "a", destination: "thread:t" });
    first.attempt("thread:t", "a");
    first.append({ kind: "event", event: event("a.0", NOW) });
    first.close();
    first.append({ kind: "event", event: event("b", NOW) });
    first.append({ kind: "routed", id: "b", destination: "thread:t" });
    first.done("thread:t", "a");
    const { differences } = await compare(cut, 0);
    assert.deepEqual([differences.notInStore?.ids, differences.open?.ids], [["b"], ["a"]]);
    const second = new Ledger(cut, { now, log: (m) => said.push(m) });
    assert.deepEqual(second.unfinished().map(({ event: e, destination }) => [e.id, destination]), [["a.0", undefined], ["b", "thread:t"]]);
    assert.deepEqual([...second.destinations(new Set(["a", "a.0", "b"]))], [["a", "thread:t"], ["b", "thread:t"]]);
    assert.deepEqual(second.open("thread:t"), ["b"]);
    assert.equal(said.length, 1);
    assert.match(said[0] ?? "", /^store: took 2 entries/);
    second.close();
    const third = new Ledger(cut, { now, log: (m) => said.push(m) });
    third.close();
    assert.equal(said.length, 1, "nothing is taken twice");
  }

  // The files of earlier weeks: one left open there and not taken into the next week is over, as it is for the journals; and a start
  // cut off after it read an earlier week again reads the later ones again too, which say what became of its events.
  {
    const dir = join(tmp, "weeks");
    const write = (path: string, records: unknown[]) => (mkdirSync(join(dir, path, ".."), { recursive: true }), writeFileSync(join(dir, path), records.map((r) => `${JSON.stringify(r)}\n`).join("")));
    write("archive/events/2026-W01.jsonl", [{ kind: "event", event: event("forgotten", NOW) }, { kind: "event", event: event("carried", NOW) }]);
    write("events/2026-W02.jsonl", [{ kind: "event", event: event("carried", NOW) }, { kind: "routed", id: "carried", destination: "thread:t" }]);
    write("deliveries/thread%3At.jsonl", [{ kind: "attempt", id: "carried" }, { kind: "done", id: "carried" }]);
    const said: string[] = [];
    const open = () => new Ledger(dir, { now, log: (m) => said.push(m) });
    const first = open();
    assert.deepEqual(first.unfinished(), []);
    first.close();
    appendFileSync(join(dir, "archive/events/2026-W01.jsonl"), "\n");
    const real = Mirror.prototype.week;
    Mirror.prototype.week = function (file, ...rest) {
      if (file.includes("W02")) throw new Error("cut off");
      return real.call(this, file, ...rest);
    };
    open().close();
    Mirror.prototype.week = real;
    assert.match(said.splice(0).join(), /cut off/);
    const last = open();
    assert.deepEqual(last.unfinished(), []);
    last.close();
    assert.ok(said.every((m) => m.startsWith("store: took")), said.join("\n"));
    assert.ok((await compare(dir, 0)).same);
  }

  // Whatever is wrong with the store, the messages go on in the journals, and it is said once.
  const broken: [string, (dir: string, ledger: () => Ledger) => Ledger, RegExp][] = [
    ["unreadable", (dir, ledger) => (writeFileSync(join(dir, STORE_DB), "not a database at all, and long enough to be read as one ".repeat(20)), ledger()), /^store: open failed/],
    ["restored over a wal", (dir, ledger) => (renameSync(join(dir, STORE_DB), join(dir, `${STORE_DB}.snapshot`)), writeFileSync(join(dir, `${STORE_DB}-wal`), "x"), ledger()), /^store: open failed.*move it out/],
    ["wrong", (dir, ledger) => {
      const db = new DatabaseSync(join(dir, STORE_DB));
      db.exec("DELETE FROM event WHERE id = 'b'");
      db.close();
      return ledger();
    }, /^store: open failed.*it has 1 events open and the journals 2/],
    ["full", (_dir, ledger) => {
      const started = ledger();
      const real = Mirror.prototype.event;
      Mirror.prototype.event = () => {
        Mirror.prototype.event = real;
        throw new Error("database or disk is full");
      };
      return started;
    }, /^store: write failed.*disk is full/],
  ];
  for (const [what, breaks, says] of broken) {
    const dir = join(tmp, what);
    for (const part of ["events", "deliveries"]) {
      mkdirSync(join(dir, part), { recursive: true });
      for (const name of readdirSync(join(cut, part))) copyFileSync(join(cut, part, name), join(dir, part, name));
    }
    copyFileSync(join(cut, STORE_DB), join(dir, STORE_DB));
    const said: string[] = [];
    const ledger = breaks(dir, () => new Ledger(dir, { now, log: (m) => said.push(m) }));
    assert.deepEqual(ledger.unfinished().map(({ event: e, destination, attempts }) => [e.id, destination, attempts]), [["a.0", undefined, 0], ["b", "thread:t", 0]], what);
    ledger.append({ kind: "event", event: event("c", NOW) });
    ledger.append({ kind: "routed", id: "c", destination: "thread:t" });
    ledger.attempt("thread:t", "c");
    assert.deepEqual(ledger.open("thread:t"), ["b", "c"], what);
    ledger.done("thread:t", "c");
    assert.deepEqual([...ledger.destinations(new Set(["c"]))], [["c", "thread:t"]], what);
    ledger.close();
    assert.equal(said.length, 1, `${what}: ${said.join("\n")}`);
    assert.match(said[0] ?? "", says, what);
    assert.deepEqual(before(dir, now).unfinished().map(({ id }) => id), ["a.0", "b"], what);
    // The next start has a store again, unless a person has to look at the file.
    if (what === "wrong" || what === "full") {
      new Ledger(dir, { now, log: () => {} }).close();
      assert.ok((await compare(dir, 0)).same, what);
    }
  }

  // Regression caught: what threads read while there was no store is not known later, so something they must keep to themselves looks harmless.
  {
    const dir = join(tmp, "reads");
    const start = () => new Orchestrator({ router: new ScriptedRouter(() => "Unspecified"), interfaces: () => [], builtinInterfaces: [], threadHandler: { name: "AgentThread", receive: async () => {} }, unspecifiedFile: join(dir, "unspecified.jsonl"), dataDir: dir, log: () => {} });
    const o = start();
    const db = new DatabaseSync(join(dir, STORE_DB));
    const read = () => new Set(db.prepare("SELECT thread, kind, name FROM touch").all().map((r) => Object.values(r).join(" ")));
    const { id: a } = o.threads.open({ interface: "Console" });
    const { id: b } = o.threads.open({ interface: "Console" });
    o.submit("Slack", { type: "note", threadId: a, payload: { text: "secret words" } });
    o.start();
    await o.idle();
    o.touch(a, "tool", ["recall", "recall"]);
    o.importHistory(a, b, { query: "" }, b);
    assert.deepEqual(read(), new Set([`${a} source Slack`, `${a} tool recall`, `${b} thread ${a}`]));
    db.exec("DROP TABLE touch");
    o.touch(a, "note", ["people/x.md"]);
    assert.ok(existsSync(join(dir, "touches.jsonl")));
    start();
    assert.deepEqual(read(), new Set([`${a} note people/x.md`]));
    assert.ok(!existsSync(join(dir, "touches.jsonl")));
    db.close();
  }

  // Written out as journals, the store is what a version without it goes on from.
  {
    const from = join(tmp, "history-1");
    new Ledger(from, { now: () => NOW + 60 * WEEK, log: () => {} }).close();
    const to = join(tmp, "exported");
    assert.throws(() => exportJournals(from, from), /not empty/);
    const at = NOW + 60 * WEEK;
    const counts = exportJournals(from, to, at);
    const old = before(from, () => at).unfinished();
    assert.equal(counts.open, old.length);
    assert.deepEqual(before(to, () => at).unfinished().sort(byId), old.sort(byId));
    assert.deepEqual(readdirSync(join(to, "events")), old.length === 0 ? [] : [`${isoWeek(at)}.jsonl`]);
    copyFileSync(join(from, STORE_DB), join(to, STORE_DB));
    for (const [way, { ids }] of Object.entries((await compare(to, 0)).differences)) assert.deepEqual(ids, [], way);
  }

  // The comparison is pasted into a chat: ids and counts, nothing of what was said.
  assert.equal(JSON.stringify(await compare(cut, 0)).includes("thread:t"), false);
  assert.equal(existsSync(join(tmp, "nothing", STORE_DB)), false);
  assert.equal((await compare(join(tmp, "nothing"), 0)).same, false);
  assert.equal(existsSync(join(tmp, "nothing")), false, "looking makes nothing");
  passed = true;
} finally {
  await finish(passed);
}
