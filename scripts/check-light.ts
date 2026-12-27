// What every check file needs: a temp folder, a log and the closing finish. It imports nothing of src, so a check loads, and
// runs again for, only the code it checks.
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const tmp = await mkdtemp(join(tmpdir(), "rhobot-check-"));
export const logs: string[] = [];

// The real one, whatever clock a check puts in its place (node:test mock.timers) for the code it checks.
const { setTimeout } = globalThis;

export async function until(condition: () => boolean, what: string): Promise<void> {
  // 15 s: fs.watch-driven loads (plugins) took over 5 s while another deploy ran on the host (deploy 0e01e263).
  const deadline = Date.now() + 15_000;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

/** Runs scenarios that share nothing side by side. All are over before the first failure is thrown: one still writing would make the temp folder's removal fail and hide it. */
export async function together(...scenarios: (() => Promise<void>)[]): Promise<void> {
  for (const end of await Promise.allSettled(scenarios.map((run) => run()))) if (end.status === "rejected") throw end.reason;
}

export const readAll = async (dir: string) => (await Promise.all((await readdir(dir)).map((f) => readFile(join(dir, f), "utf8")))).join("");

/** How long a check may live on after its finish: a timer or child nobody closed is waited for by every self_check. */
const LINGER_MS = 200;

/** Ends a check file: a passing one must have logged nothing unexpected; stop and the temp folder's removal run either way. */
export async function finish(passed: boolean, stop?: () => Promise<void>): Promise<void> {
  try {
    if (!passed) return;
    // Regression caught: a router, plugin, interface or thread-handler failure was swallowed without a log line.
    logs.splice(0, logs.length, ...logs.filter((m) => !m.includes("dropping re-emitted"))); // expected from the redelivery scenarios k and l
    assert.deepEqual(logs, []);
  } finally {
    await stop?.();
    await rm(tmp, { recursive: true, force: true });
    // Regression caught: a 5 s limit left running after its race was won held a check that was over (agents, 2026-12).
    // One of several checks in a process (its modules carry a number) is not over with it: check-worker.ts looks then.
    if (!import.meta.url.includes("?")) setTimeout(() => {
      console.error(`still open ${LINGER_MS / 1000}s after finish, close it or unref it: ${process.getActiveResourcesInfo().join(", ")}`);
      process.exit(1);
    }, LINGER_MS).unref();
  }
}
