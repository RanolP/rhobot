// The deploy gate's check: runs every file under scripts/checks (one process each, in parallel; see check-runner.ts).
// With --since <rev> only the files a change since rev can reach run. A single file runs alone: node scripts/checks/<file>.ts.
import { fileURLToPath } from "node:url";
import { runChecks } from "./check-runner.ts";

const since = process.argv.indexOf("--since");
process.exit(await runChecks(fileURLToPath(new URL("./checks/", import.meta.url)), since < 0 ? undefined : process.argv[since + 1]));
