// The process core.check.ts kills: takes numbered messages from a source, tells the source it has each only once the store
// keeps it, and answers every third with a turn over all that wait. After a restart the source sends again from the last one it was told of.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Store, STORE_DB } from "./index.ts";

const dir = process.argv[2] as string;
const told = join(dir, "told.log");
const store = new Store(join(dir, STORE_DB));
const dest = "thread:t";

const text = existsSync(told) ? readFileSync(told, "utf8") : "";
for (let n = text.split("\n").length; ; n++) {
  store.accept({ id: `source:${n}`, body: { n, text: "x".repeat(300) }, dest });
  appendFileSync(told, `${n}\n`);
  if (n % 3 !== 0) continue;
  const events = store.waiting(dest);
  const first = events[0];
  if (first === undefined) continue;
  const turn = { id: `turn:${first.id}`, dest, op: "turn", input: null };
  if (store.begin(turn) === undefined) throw new Error(`${turn.id} was done, yet ${first.id} still waits`);
  store.finish(turn.id, { state: "done", output: { upTo: (events.at(-1)?.body as { n: number }).n } }, events.map((e) => e.id));
}
