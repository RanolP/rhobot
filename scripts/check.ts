// The deploy gate's check: runs the files under scripts/checks (one process each, in parallel) that have not passed yet on
// what they would read now; see check-runner.ts. A single file runs alone: node scripts/checks/<file>.ts.
import { fileURLToPath } from "node:url";
import { runChecks } from "./check-runner.ts";

process.exit(await runChecks(fileURLToPath(new URL("./checks/", import.meta.url))));
