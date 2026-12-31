// Checks: a backup carries the core's store whole while it is written to, and a directory restored from it goes on from there.
// Run alone: node scripts/checks/backup-store.ts; with a number it goes that many rounds and prints the counts: node scripts/checks/backup-store.ts 20.
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { runBackup } from "../../src/backup/backup.ts";
import { Store, STORE_DB } from "../../src/core/index.ts";
import { finish, tmp, until } from "../check-light.ts";

const rounds = Number(process.argv[2] ?? 0) || 0;
const counts = { backups: 0, written: 0, missing: 0, holes: 0, unsound: 0, backupsKilled: 0, copiesLeftBehind: 0, archivesLeft: 0, restoresKilled: 0 };

const start = (what: "write" | "backup" | "restore", data: string, other: string) => spawn(process.execPath, [fileURLToPath(new URL("../check-store.ts", import.meta.url)), what, data, other], { stdio: ["ignore", "pipe", "inherit"] });
async function kill(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const gone = once(child, "exit");
  child.kill("SIGKILL");
  await gone;
}
/** Kills it at a random moment within ms of its first step. */
async function killSoon(child: ChildProcess, ms: number): Promise<void> {
  await once(child.stdout as NonNullable<typeof child.stdout>, "data");
  await new Promise((next) => setTimeout(next, Math.random() * ms));
  await kill(child);
}
const day = (n: number) => new Date(Date.UTC(2025, 0, 1 + n));
let restored = 0;
/** The directory an archive unpacks to. */
function unpack(archive: string): string {
  const dir = join(tmp, `restored-${restored++}`);
  mkdirSync(dir);
  execFileSync("tar", ["-xzf", archive, "-C", dir]);
  return dir;
}
/** The numbers of the messages in a store, in its order. */
function kept(dir: string): number[] {
  const db = new DatabaseSync(join(dir, STORE_DB));
  if (Object.values(db.prepare("PRAGMA integrity_check").get() ?? {})[0] !== "ok") counts.unsound++;
  const numbers = db.prepare("SELECT json_extract(body, '$.n') AS n FROM event WHERE id <> 'after' ORDER BY seq").all().map((row) => Number(row["n"]));
  db.close();
  return numbers;
}
/** Counts what a restored store lacks of the first `told` messages, and holes in what it has. */
function count(dir: string, told: number): void {
  const has = kept(dir);
  const set = new Set(has);
  for (let n = 1; n <= told; n++) if (!set.has(n)) counts.missing++;
  counts.holes += has.filter((n, i) => n !== i + 1).length;
}

let passed = false;
let writer: ChildProcess | undefined;
try {
  const [data, out, told] = [join(tmp, "data"), join(tmp, "out"), join(tmp, "told.log")];
  const toldNow = () => (existsSync(told) ? readFileSync(told, "utf8").split("\n").length - 1 : 0);
  mkdirSync(data);

  // Before anything opened the store there is none to back up, and the rest is backed up as ever.
  writeFileSync(join(data, "note.md"), "note");
  const none = await runBackup({ dataDir: data, dest: { kind: "dir", path: join(tmp, "none") }, keep: 2 });
  assert.equal(none.ok, true, none.error);
  assert.deepEqual(readdirSync(unpack(join(tmp, "none", none.name ?? ""))), ["note.md"]);

  // While messages keep coming in: what was kept before the backup began is all in the copy, and what came later up to one point.
  writer = start("write", data, told);
  for (let i = 0; i < (rounds || 1); i++) {
    const from = toldNow();
    await until(() => toldNow() > from + 20, "more messages");
    const before = toldNow();
    const made = await runBackup({ dataDir: data, dest: { kind: "dir", path: out }, keep: 1_000, now: day(i) });
    assert.equal(made.ok, true, made.error);
    await until(() => toldNow() > before, "a message after the backup began");
    const dir = unpack(join(out, made.name ?? ""));
    // The file itself, with or without its WAL, may be torn or behind: only the copy goes in.
    assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith(STORE_DB)), [`${STORE_DB}.snapshot`]);
    assert.equal(statSync(join(dir, `${STORE_DB}.snapshot`)).mode & 0o777, 0o600);
    assert.equal(existsSync(join(data, `${STORE_DB}.snapshot`)), false);

    // Backed up again before anyone opened it, the copy is all there is of the store: it goes in and stays.
    const twice = await runBackup({ dataDir: dir, dest: { kind: "dir", path: `${dir}-out` }, keep: 2 });
    assert.equal(twice.ok, true, twice.error);
    const second = unpack(join(`${dir}-out`, twice.name ?? ""));

    // Killed while it opens a restored directory: the next start still has every message.
    const cut = `${dir}-cut`;
    cpSync(dir, cut, { recursive: true });
    await killSoon(start("restore", cut, ""), 6);
    counts.restoresKilled++;
    for (const each of [dir, second, cut]) {
      new Store(join(each, STORE_DB)).close();
      assert.equal(existsSync(join(each, `${STORE_DB}.snapshot`)), false);
      count(each, before);
    }
    counts.backups++;

    // Killed while it backs up: the store it reads is unhurt, each archive under its final name is whole, and the next backup is made.
    const cutOut = join(tmp, `cut-out-${i}`);
    await killSoon(start("backup", data, cutOut), rounds ? 150 : 20);
    counts.backupsKilled++;
    if (existsSync(join(data, `${STORE_DB}.snapshot`))) counts.copiesLeftBehind++;
    for (const name of existsSync(cutOut) ? readdirSync(cutOut).filter((n) => n.endsWith(".tar.gz")) : []) {
      const whole = unpack(join(cutOut, name));
      new Store(join(whole, STORE_DB)).close();
      count(whole, before);
      counts.archivesLeft++;
    }
    const next = await runBackup({ dataDir: data, dest: { kind: "dir", path: cutOut }, keep: 1_000, now: day(1_000) });
    assert.equal(next.ok, true, next.error);
    assert.deepEqual(readdirSync(data).filter((name) => name.endsWith(".snapshot")), []);
  }
  await kill(writer);
  counts.written = toldNow();
  count(data, counts.written);
  if (rounds) console.log(counts);
  assert.deepEqual([counts.missing, counts.holes, counts.unsound], [0, 0, 0], JSON.stringify(counts));
  passed = true;
} finally {
  if (writer !== undefined) await kill(writer);
  await finish(passed);
}
