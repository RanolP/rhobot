// Writes the core's store out as the JSONL journals a version without it reads: node scripts/store-export.ts <empty folder> [data directory].
// Reads the store only, also while rhobot runs. To go back to such a version, stop rhobot, export, and put the folder's
// events/, deliveries/ and archive/ in place of the data directory's own events/, deliveries/, archive/events/ and archive/deliveries/.
import { defaultPaths } from "../src/config/paths.ts";
import { exportJournals } from "../src/orchestrator/ledger-files.ts";

const [to, dataDir = defaultPaths().dataDir] = process.argv.slice(2);
if (to === undefined) {
  console.error("usage: node scripts/store-export.ts <empty folder> [data directory]");
  process.exit(2);
}
console.log(JSON.stringify(exportJournals(dataDir, to)));
