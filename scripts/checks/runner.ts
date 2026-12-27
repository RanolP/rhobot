// Checks: runner (scripts/check-runner.ts runs again only the check files whose inputs changed). Run alone: node scripts/checks/runner.ts.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Checkout, PASS_LIFE_MS, Passes } from "../check-cache.ts";
import { finish, tmp, together } from "../check-light.ts";
import { checkAll } from "../check-runner.ts";

const put = (root: string, path: string, text: string) => (mkdirSync(join(root, path, ".."), { recursive: true }), writeFileSync(join(root, path), text));
const url = (path: string) => `new URL("../../${path}", import.meta.url)`;
const runAll = (root: string) => checkAll(join(root, "scripts/checks"), join(root, ".tmp-cache"));
const names = (ran: string[]) => ran.map((n) => n.replace(".ts", ""));

/** A checkout with six checks, each reading in its own way. */
function checkout(): string {
  const root = join(tmp, "first");
  const files: Record<string, string> = {
    "release/node_modules/dep/index.js": "export const dep = 1;",
    "release/node_modules/dep/package.json": `{"name":"dep","type":"module","exports":"./index.js"}`,
    "src/deep.ts": "export const n: number = 1;",
    "src/a.ts": `import { n } from "./deep.ts"; export const a = n;`,
    "src/unread.ts": "export {};",
    "src/worker.ts": `import { parentPort } from "node:worker_threads"; import { w } from "./in-worker.ts"; parentPort?.postMessage(w);`,
    "src/in-worker.ts": "export const w = 1;",
    "src/tool.ts": `import { t } from "./in-tool.ts"; console.log(t);`,
    "src/in-tool.ts": "export const t = 1;",
    "config/prompt.md": "hi",
    "scripts/shared.ts": "export const shared = 1;",
    "scripts/checks/imports.ts": `import { a } from "../../src/a.ts"; import "../shared.ts";if (a < 0) throw new Error("a is below zero");`,
    "scripts/checks/prompt.ts": `import { readFile } from "node:fs/promises"; import { existsSync } from "node:fs"; await readFile(${url("config/prompt.md")}, "utf8"); existsSync(${url("config/extra.md")});`,
    "scripts/checks/names.ts": `import { readdirSync } from "node:fs"; import { dep } from "dep"; readdirSync(${url("src")}); console.log(dep);`,
    "scripts/checks/worker.ts": `import { Worker } from "node:worker_threads"; import { once } from "node:events"; const w = new Worker(${url("src/worker.ts")}); await once(w, "message"); await w.terminate();`,
    "scripts/checks/tool.ts": `import { execFile } from "node:child_process"; import { promisify } from "node:util"; import { fileURLToPath } from "node:url"; const { stdout } = await promisify(execFile)(process.execPath, [fileURLToPath(${url("src/tool.ts")})]); if (!stdout) throw new Error("promisify lost its shape");`,
    "scripts/checks/tree.ts": `import { execFileSync } from "node:child_process"; import { fileURLToPath } from "node:url"; execFileSync("ls", { cwd: fileURLToPath(${url("src")}) });`,
  };
  for (const [path, text] of Object.entries(files)) put(root, path, text);
  symlinkSync(join(root, "release/node_modules"), join(root, "node_modules"));
  return root;
}

let passed = false;
try {
  // Regression caught: a check file ran again although nothing it reads had changed (one prompt edited, and all of them ran),
  // or did not run although something it reads had: through an import, a data file, a file that was missing, a folder's
  // names, a worker thread, a dependency, or a program pointed at the checkout.
  const first = checkout();
  assert.deepEqual(names((await runAll(first)).ran), ["imports", "names", "prompt", "tool", "tree", "worker"], "nothing kept yet");
  // Each case has a checkout of its own, with the passes of the first: they hold for any checkout of the same files.
  let copies = 0;
  const copy = () => {
    const root = join(tmp, `copy-${copies++}`);
    cpSync(first, root, { recursive: true, filter: (from) => from !== join(first, "node_modules") });
    symlinkSync(join(root, "release/node_modules"), join(root, "node_modules"));
    return root;
  };
  const after = async (root: string, files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) put(root, path, text);
    return names((await runAll(root)).ran);
  };
  const reruns = (files: Record<string, string>, expected: string[], what?: string) => async () => assert.deepEqual(await after(copy(), files), expected, what);
  await together(
    reruns({}, [], "nothing changed"),
    reruns({ "src/unread.ts": "export const x = 1;" }, ["tree"]),
    async () => {
      const root = copy();
      assert.deepEqual(await after(root, { "src/deep.ts": "export const n: number = 2;" }), ["imports", "tree"]);
      assert.deepEqual(await after(root, { "src/deep.ts": "export const n: number = 1;" }), [], "back to what had passed");
    },
    // Two changes at a time, each read by other checks.
    reruns({ "scripts/shared.ts": "export const shared = 2;", "src/in-worker.ts": "export const w = 2;" }, ["imports", "tree", "worker"]),
    reruns({ "config/prompt.md": "hello", "release/node_modules/dep/index.js": "export const dep = 2;" }, ["names", "prompt", "tree"]),
    reruns({ "config/extra.md": "new", "src/in-tool.ts": "export const t = 2;" }, ["prompt", "tool", "tree"], "a file it looked for and missed"),
    reruns({ "src/new.ts": "" }, ["names", "tree"], "a new name in a folder it lists"),
    async () => {
      // A failure is told every time, and never kept.
      const root = copy();
      assert.deepEqual(await after(root, { "src/deep.ts": "export const n: number = -1;" }), ["imports", "tree"]);
      const failed = await runAll(root);
      assert.deepEqual([failed.code, failed.ran], [1, ["imports.ts"]]);
      assert.match(failed.output, /imports\.ts failed[^]*a is below zero/);
      assert.match(failed.summary, /^check: 5\/6 files passed in .*ran 1, 5 read nothing that changed/);
    },
  );
  hashes(first);
  life(first);
  passed = true;
} finally {
  rmSync(join(tmp, "first/node_modules"), { force: true });
  await finish(passed);
}

/** Regression caught: a hash kept from an earlier run stood in for a file changed since, its size and its time set back. */
function hashes(root: string): void {
  const file = join(root, "src/timed.ts");
  const long = (Date.now() - 60_000) / 1000;
  const seen = (text: string) => {
    writeFileSync(file, text);
    utimesSync(file, long, long);
    const c = new Checkout(root, join(root, ".tmp-cache"));
    const state = c.state("file", "src/timed.ts");
    c.save();
    return state;
  };
  const one = seen("one");
  assert.notEqual(seen("two"), one);
  assert.equal(seen("one"), one);
}

/** A pass is good for a week, and only for the runner and node it was made with. */
function life(root: string): void {
  const now = new Checkout(root);
  const kept = (harness: string, at: number) => new Passes(join(root, ".tmp-kept"), harness, () => at).find("prompt.ts", now) !== undefined;
  new Passes(join(root, ".tmp-kept"), "one", () => 1000).keep("prompt.ts", [["file", "scripts/checks/prompt.ts", now.state("file", "scripts/checks/prompt.ts")]], 1);
  assert.deepEqual([kept("one", 2000), kept("two", 2000), kept("one", 1000 + PASS_LIFE_MS)], [true, false, false]);
}
