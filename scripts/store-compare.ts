// Compares the core's store with the JSONL journals it is written beside: node scripts/store-compare.ts [data directory].
// Reads only, also while rhobot runs. Prints counts and event ids, never what a message says or where it went. Exits 1 on a difference.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { defaultPaths } from "../src/config/paths.ts";
import { compare } from "../src/orchestrator/ledger-files.ts";

const dataDir = process.argv[2] ?? defaultPaths().dataDir;
if (!existsSync(join(dataDir, "events"))) {
  console.error("no journals there");
  process.exit(2);
}
const result = await compare(dataDir);
console.log(JSON.stringify(result, null, 2));
if (!result.same) process.exitCode = 1;
