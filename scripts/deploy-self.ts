// `pnpm deploy-self [ref] [reason] [--rollback]`: asks the running supervisor to gate and switch to ref (default HEAD).
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { defaultPaths } from "../src/config/paths.ts";
import { writeDeployRequest } from "../src/supervisor/state.ts";

const repo = fileURLToPath(new URL("..", import.meta.url));
const args = process.argv.slice(2);
const rollback = args.includes("--rollback");
const [ref = "HEAD", reason = "manual deploy"] = args.filter((a) => a !== "--rollback");
const sha = execFileSync("git", ["-C", repo, "rev-parse", "--verify", `${ref}^{commit}`], { encoding: "utf8" }).trim();
const { dataDir } = defaultPaths();
// The supervisor treats the queue as a merge queue: at dequeue it merges the running good version into a ref that lacks
// it (2026-12-03: six self-deployed commits vanished, and again when a manual request waited while an agent deploy went
// good), so no check is made here, where good may still move. --rollback goes back as-is.
const file = writeDeployRequest(dataDir, { sha, reason, ...(rollback ? { rollback: true as const } : {}) });
console.log(`requested deploy of ${sha}: ${file}`);
