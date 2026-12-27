// Checks: watched folders. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { mock } from "node:test";
import { Orchestrator } from "../../src/orchestrator/orchestrator.ts";
import { ScriptedRouter } from "../../src/router/scripted.ts";
import { FileWatcher, fileDebounce } from "../../src/sources/files.ts";
import { finish, logs, tmp, until } from "../check-light.ts";

const { setTimeout: realTimeout } = globalThis;
const rest = () => new Promise<void>((resolve) => realTimeout(resolve, 2));
// The files' events come in their own time; how long the rule then waits for more is ours to say.
mock.timers.enable({ apis: ["setTimeout"] });

let passed = false;
try {
  // bh. Regression caught: a burst of file writes reaches the router as many events instead of one batch (or file.changed loses its root/path/change).
  const watchedDir = join(tmp, "watched");
  await mkdir(watchedDir, { recursive: true });
  const fileRouter = new ScriptedRouter(() => "Null");
  const fileOrch = new Orchestrator({ router: fileRouter, interfaces: () => [], rules: () => [fileDebounce(200, 5000)], unspecifiedFile: join(tmp, "durable-files", "u.jsonl"), dataDir: join(tmp, "durable-files"), log: (m) => logs.push(m) });
  fileOrch.start();
  const seen = new Set<string>();
  const fileWatcher = new FileWatcher({
    emit: (input) => {
      const name = basename((input.payload as { path: string }).path);
      if (!name.startsWith("probe")) fileOrch.submit("FileWatcher", input);
      seen.add(name);
    },
    log: (m) => logs.push(m),
  });
  fileWatcher.configure([{ path: watchedDir, recursive: true }]);
  // macOS FSEvents starts its stream asynchronously: a write right after watch() can be missed, so probe files come first.
  for (let n = 0; n < 500 && !seen.has(`probe-${n - 1}`); n++) {
    await writeFile(join(watchedDir, `probe-${n}`), "");
    for (let i = 0; i < 50 && !seen.has(`probe-${n}`); i++) await rest();
  }
  for (const name of ["a.txt", "b.txt", "c.txt"]) await writeFile(join(watchedDir, name), name);
  await until(() => ["a.txt", "b.txt", "c.txt"].every((name) => seen.has(name)), "the three files' events");
  await fileOrch.idle();
  assert.equal(fileRouter.requests.length, 0); // held until it is quiet
  mock.timers.tick(200);
  await fileOrch.idle();
  assert.equal(fileRouter.requests.length, 1);
  const fileBatch = fileRouter.requests[0]?.state.payload as { key: string; events: { type: string; payload: { root: string; path: string; change: string } }[] };
  assert.equal(fileBatch.key, `file:${watchedDir}`);
  assert.ok(fileBatch.events.length >= 3 && fileBatch.events.every((e) => e.type === "file.changed" && e.payload.root === watchedDir));
  assert.deepEqual([...new Set(fileBatch.events.map((e) => e.payload.path))].sort(), ["a.txt", "b.txt", "c.txt"].map((n) => join(watchedDir, n)));
  assert.ok(fileBatch.events.some((e) => e.payload.change === "add"));
  fileWatcher.stop();
  await fileOrch.stop();
  passed = true;
} finally {
  await finish(passed);
}
