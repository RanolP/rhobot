// The processes checks/backup-store.ts starts and kills: node scripts/check-store.ts <what> <data directory> <a second path>.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runBackup } from "../src/backup/backup.ts";
import { Store, STORE_DB } from "../src/core/index.ts";

const [what, data, other] = process.argv.slice(2) as [string, string, string];

if (what === "write") {
  // Takes numbered messages without end. Each goes in the file `other` once the store has it. The rests keep the store small enough to back up often.
  const store = new Store(join(data, STORE_DB));
  for (let n = existsSync(other) ? readFileSync(other, "utf8").split("\n").length : 1; ; n++) {
    store.accept({ id: `source:${n}`, body: { n, text: "x".repeat(300) }, dest: "thread:t" });
    appendFileSync(other, `${n}\n`);
    if (n % 20 === 0) await new Promise((next) => setTimeout(next, 2));
  }
} else if (what === "backup") {
  // One day's backup after another into the folder `other`.
  process.stdout.write("ready");
  for (let day = 0; ; day++) {
    const made = await runBackup({ dataDir: data, dest: { kind: "dir", path: other }, keep: 1_000, now: new Date(Date.UTC(2026, 0, 1 + day)) });
    if (!made.ok) throw new Error(made.error);
  }
} else {
  // Opens a restored directory and takes one more message.
  process.stdout.write("ready");
  const store = new Store(join(data, STORE_DB));
  store.accept({ id: "after", body: null });
  store.close();
}
