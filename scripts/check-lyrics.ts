// readLines for the checks that ask it many times: each time starts mise, uv and Python with its dictionary, and that was nearly
// all of what those checks took. The script and what is given to it are the real ones; karaoke-probe.ts also starts it the real way.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLines as alone } from "../src/media/karaoke-timing.ts";
import { uvRun, type Ran } from "../src/media/uv.ts";

type Asked = { dir: string; resolve: (ran: Ran) => void; reject: (error: unknown) => void };
let waiting: Asked[] = [];

async function runAll(asked: readonly Asked[], script: string, packages: readonly string[], limitMs: number): Promise<Ran> {
  const dir = await mkdtemp(join(tmpdir(), "check-lyrics-"));
  try {
    // Read here, not by Python: so the runner sees that these checks hang on it (check-trace.ts).
    const code = await readFile(new URL(`../src/media/${script}`, import.meta.url), "utf8");
    await writeFile(join(dir, "jobs.json"), JSON.stringify({ code, jobs: asked.map((a) => a.dir) }));
    return await uvRun(dir, "../../scripts/check-lyrics.py", packages, limitMs);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Runs the script on a job dir together with all others asked for within a moment of it: ask side by side, not one after the other. */
const inOne: typeof uvRun = (dir, script, packages, limitMs) =>
  new Promise((resolve, reject) => {
    if (waiting.push({ dir, resolve, reject }) > 1) return;
    setTimeout(() => {
      const asked = waiting;
      waiting = [];
      runAll(asked, script, packages, limitMs).then((ran) => asked.forEach((a) => a.resolve(ran)), (e: unknown) => asked.forEach((a) => a.reject(e)));
    }, 10);
  });

export const readLines = (...[lines, readings, scores]: Parameters<typeof alone>) => alone(lines, readings, scores, inOne);
