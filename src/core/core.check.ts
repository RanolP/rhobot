// Checks: the store keeps what it said it has, once and in order, through a kill at any moment. Run alone:
// node src/core/core.check.ts; with a number it kills that many times and prints what it found: node src/core/core.check.ts 60.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { finish, tmp, until } from "../../scripts/check-light.ts";
import { Store, STORE_DB } from "./index.ts";

const rounds = Number(process.argv[2] ?? 0) || 0;

/** Kills the child at a random moment of its work, times over, each new one going on where the last was. Then counts what is wrong. */
async function killed(dir: string, times: number, withinMs: number) {
  mkdirSync(dir);
  const told = join(dir, "told.log");
  const size = () => (existsSync(told) ? statSync(told).size : 0);
  for (let i = 0; i < times; i++) {
    const before = size();
    const child = spawn(process.execPath, [fileURLToPath(new URL("./crash-child.ts", import.meta.url)), dir], { stdio: ["ignore", "ignore", "pipe"] });
    const gone = once(child, "exit");
    let said = "";
    child.stderr.on("data", (d: Buffer) => (said += d.toString()));
    await until(() => size() > before || child.exitCode !== null, "the child to take a message");
    await new Promise((next) => setTimeout(next, Math.random() * withinMs));
    child.kill("SIGKILL");
    await gone;
    assert.equal(child.signalCode, "SIGKILL", `it ended by itself: ${said}`);
  }
  const db = new DatabaseSync(join(dir, STORE_DB));
  const all = (sql: string) => db.prepare(sql).all().map((row) => Object.values(row));
  const kept = all("SELECT json_extract(body, '$.n'), id FROM event ORDER BY seq").map(([n]) => Number(n));
  const have = new Set(kept);
  const last = readFileSync(told, "utf8").trim().split("\n").length;
  const counts = {
    kills: times,
    told: last,
    lost: Array.from({ length: last }, (_, i) => i + 1).filter((n) => !have.has(n)).length,
    doubled: kept.length - have.size,
    outOfOrder: kept.filter((n, i) => i > 0 && n < (kept[i - 1] as number)).length,
    /** Taken by a turn that is not done, or a done turn whose answer does not reach exactly its last event. */
    halfWritten: all("SELECT 1 FROM event e JOIN call c ON c.id = e.call WHERE c.state <> 'done'").length + all("SELECT 1 FROM call c WHERE state = 'done' AND json_extract(output, '$.upTo') IS NOT (SELECT max(json_extract(body, '$.n')) FROM event WHERE call = c.id)").length,
    turnsRunAgain: all("SELECT 1 FROM call WHERE attempt > 1").length,
    sound: all("PRAGMA integrity_check").flat().join(),
  };
  db.close();
  return counts;
}

/** What keeping a message takes, and what it would without fullfsync: on macOS the first is far slower, or it does not reach the drive. */
function speed(dir: string) {
  const per = (keep: (n: number) => void) => {
    const at = performance.now();
    for (let n = 0; n < 200; n++) keep(n);
    return Number(((performance.now() - at) / 200).toFixed(3));
  };
  const store = new Store(join(dir, STORE_DB));
  const kept = per((n) => void store.accept({ id: `speed:${n}`, body: "x".repeat(300) }));
  store.close();
  const db = new DatabaseSync(join(dir, STORE_DB));
  db.exec("PRAGMA synchronous = FULL; PRAGMA fullfsync = OFF");
  const add = db.prepare("INSERT INTO event (id, body) VALUES (?, ?)");
  const without = per((n) => void add.run(`without:${n}`, JSON.stringify("x".repeat(300))));
  db.close();
  return { store: kept, withoutFullfsync: without };
}

let passed = false;
try {
  const file = join(tmp, "a", STORE_DB);
  const store = new Store(file);

  // A source that did not hear it was taken sends the same message again, to this process or to the one that takes over.
  const next = new Store(file);
  assert.equal(store.accept({ id: "telegram:1", body: { text: "one" }, dest: "thread:a" }), true);
  assert.equal(next.accept({ id: "telegram:1", body: { text: "again" }, dest: "thread:b" }), false);
  assert.equal(next.accept({ id: "telegram:0", body: "later, though its id sorts first", dest: "thread:a" }), true);
  store.accept({ id: "rss:1", body: undefined });
  assert.deepEqual(next.waiting("thread:a"), [{ id: "telegram:1", body: { text: "one" }, dest: "thread:a" }, { id: "telegram:0", body: "later, though its id sorts first", dest: "thread:a" }]);
  assert.deepEqual(next.waiting("thread:b"), []);

  // A call that failed or was cut off runs again and its events still wait; one that is done never does.
  const turn = { id: "turn:1", dest: "thread:a", op: "turn", input: { prompt: "one" } };
  assert.equal(store.begin(turn), 1);
  store.finish("turn:1", { state: "failed", output: "no" });
  assert.equal(store.waiting("thread:a").length, 2);
  assert.equal(next.begin(turn), 2);
  assert.equal(next.begin(turn), 3);
  assert.equal(next.begin({ id: "tool:1", dest: "thread:a", op: "web.read", input: {}, uses: [{ capability: "web" }], turn: "turn:1" }), 1);
  assert.throws(() => next.begin({ id: "tool:2", dest: "thread:a", op: "x", input: {}, turn: "turn:gone" }), /FOREIGN KEY/);
  next.finish("turn:1", { state: "done", output: { text: "hi" } }, ["telegram:1"]);
  assert.equal(store.begin(turn), undefined);
  assert.deepEqual(store.waiting("thread:a").map((e) => e.id), ["telegram:0"]);

  // An end that cannot be written whole is not written at all: an event another turn took leaves this one running.
  store.begin({ ...turn, id: "turn:2" });
  assert.throws(() => store.finish("turn:2", { state: "done" }, ["telegram:0", "telegram:1"]), /event telegram:1 is not waiting/);
  assert.deepEqual(store.waiting("thread:a").map((e) => e.id), ["telegram:0"]);
  store.finish("turn:2", { state: "done" }, ["telegram:0"]);
  assert.throws(() => store.finish("turn:2", { state: "failed" }), /turn:2 is not running/);

  // What a thread read is kept per moment: a note read again after it changed counts from then.
  const note = { thread: "a", kind: "note", name: "n.md" } as const;
  for (const at of [20, 10, 20]) store.touch({ ...note, at });
  store.touch({ ...note, thread: "b", at: 1 });
  assert.deepEqual(next.touches("a"), [{ ...note, at: 10 }, { ...note, at: 20 }]);
  store.close();
  next.close();

  // Messages are private.
  assert.equal(statSync(file).mode & 0o777, 0o600);

  // A kill leaves what the system has yet to write; a power cut does not. These hold per connection, so the store's own is asked.
  {
    const real = DatabaseSync.prototype.exec;
    let own: DatabaseSync | undefined;
    let asked = "";
    DatabaseSync.prototype.exec = function (sql) {
      // Regression caught: two processes opening a new file at once, one failed to start (1 in 100 starts, four at a time).
      if (own === undefined) {
        own = this;
        throw Object.assign(new Error("database is locked"), { errcode: 5 });
      }
      asked += sql;
      real.call(this, sql);
    };
    const opened = new Store(join(tmp, "settings", STORE_DB));
    DatabaseSync.prototype.exec = real;
    const setting = (name: string) => Object.values(own?.prepare(`PRAGMA ${name}`).get() ?? {})[0];
    assert.deepEqual(["journal_mode", "synchronous", "foreign_keys"].map(setting), ["wal", 2, 1]);
    // Among the other checks it is not left on (scripts/check-trace.ts).
    assert.match(asked, /PRAGMA fullfsync = ON;/);
    opened.close();
  }

  // A restored folder has only the copy: it gets its name back and goes on. Beside a store that is there, a copy is a backup's own and stays out of it.
  {
    const dir = join(tmp, "restored");
    const [live, copy] = [join(dir, STORE_DB), join(dir, `${STORE_DB}.snapshot`)];
    const before = new Store(live);
    before.accept({ id: "e:1", body: 1, dest: "d" });
    before.close();
    renameSync(live, copy);
    const after = new Store(live);
    assert.equal(after.accept({ id: "e:1", body: 1, dest: "d" }), false);
    after.accept({ id: "e:2", body: 2, dest: "d" });
    after.close();
    assert.equal(existsSync(copy), false);
    writeFileSync(copy, "a backup cut off halfway");
    const again = new Store(live);
    assert.deepEqual(again.waiting("d").map((e) => e.id), ["e:1", "e:2"]);
    again.close();
    // Regression caught: SQLite replayed the WAL a removed store left behind over the restored copy, and the file was malformed.
    renameSync(live, copy);
    writeFileSync(`${live}-wal`, "left behind");
    assert.throws(() => new Store(live), /move it out of the folder/);
    rmSync(`${live}-wal`);
    new Store(live).close();
  }

  const counts = await killed(join(tmp, "killed"), rounds || 3, rounds ? 150 : 15);
  if (rounds) console.log(counts, "ms per message:", speed(join(tmp, "speed")));
  assert.deepEqual([counts.lost, counts.doubled, counts.outOfOrder, counts.halfWritten, counts.sound], [0, 0, 0, 0, "ok"], JSON.stringify(counts));
  passed = true;
} finally {
  await finish(passed);
}
