// Checks: runner (scripts/check-runner.ts runs again only the check files whose inputs changed). Run alone: node scripts/checks/runner.ts.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Checkout, PASS_LIFE_MS, Passes } from "../check-cache.ts";
import { finish, tmp } from "../check-light.ts";
import { checkAll, toRun } from "../check-runner.ts";
import { stripAhead, stripped } from "../check-strip.ts";

const put = (root: string, path: string, text: string) => (mkdirSync(join(root, path, ".."), { recursive: true }), writeFileSync(join(root, path), text));
const url = (path: string) => `new URL("../../${path}", import.meta.url)`;
const names = (ran: string[]) => ran.map((n) => n.replace(".ts", ""));

/** A checkout with checks that each read in their own way. */
function checkout(): string {
  const root = join(tmp, "first");
  const files: Record<string, string> = {
    "release/node_modules/dep/index.js": `export { dep } from "./inner.js";`,
    "release/node_modules/dep/inner.js": `import { readFileSync } from "node:fs"; readFileSync(new URL("./table.bin", import.meta.url)); export const dep = 1;`,
    "release/node_modules/dep/table.bin": "1",
    "release/node_modules/dep/package.json": `{"name":"dep","type":"module","exports":"./index.js"}`,
    "src/deep.ts": "export const n: number = 1;",
    "src/a.ts": `import { n } from "./deep.ts"; export const a = n;`,
    "src/unread.ts": "export {};",
    "src/worker.ts": `import { parentPort } from "node:worker_threads"; import { w } from "./in-worker.ts"; parentPort?.postMessage(w);`,
    "src/in-worker.ts": "export const w = 1;",
    "src/tool.ts": `import { t } from "./in-tool.ts"; console.log(t);`,
    "src/in-tool.ts": "export const t = 1;",
    // A package: its check stands beside its code.
    "src/pack/index.ts": "export const q = 1;",
    "src/pack/pack.check.ts": `import { q } from "./index.ts"; if (q < 0) throw new Error("q is below zero");`,
    "config/prompt.md": "hi",
    "scripts/shared.ts": "export const shared = 1;",
    "scripts/checks/imports.ts": `import { a } from "../../src/a.ts"; import "../shared.ts";if (a < 0) throw new Error("a is below zero");`,
    "scripts/checks/prompt.ts": `import { readFile } from "node:fs/promises"; import { existsSync } from "node:fs"; await readFile(${url("config/prompt.md")}, "utf8"); existsSync(${url("config/extra.md")});`,
    "scripts/checks/names.ts": `import { readdirSync } from "node:fs"; import { dep } from "dep"; readdirSync(${url("src")}); console.log(dep);`,
    // What a check before it in the process had read, by a module that keeps it, and loaded, of a dependency: it reads them too.
    "src/kept.ts": `import { readFileSync } from "node:fs"; let text: string | undefined; export const kept = () => (text ??= readFileSync(new URL("../config/kept.md", import.meta.url), "utf8"));`,
    "config/kept.md": "kept",
    "scripts/checks/again.ts": `import { kept } from "../../src/kept.ts"; import { dep } from "dep"; kept(); console.log(dep);`,
    "scripts/checks/kept.ts": `import { kept } from "../../src/kept.ts"; kept();`,
    "scripts/checks/worker.ts": `import { Worker } from "node:worker_threads"; import { once } from "node:events"; const w = new Worker(${url("src/worker.ts")}); await once(w, "message"); await w.terminate();`,
    "scripts/checks/tool.ts": `import { execFile } from "node:child_process"; import { promisify } from "node:util"; import { fileURLToPath } from "node:url"; const { stdout } = await promisify(execFile)(process.execPath, [fileURLToPath(${url("src/tool.ts")})]); if (!stdout) throw new Error("promisify lost its shape");`,
    "src/page.ts": `import { p } from "./in-page.ts"; console.log(p);`,
    "src/in-page.ts": "export const p = 1;",
    "scripts/checks/bundle.ts": `import { fileURLToPath } from "node:url"; import { build } from "esbuild"; const { outputFiles } = await build({ entryPoints: [fileURLToPath(${url("src/page.ts")})], bundle: true, write: false }); if (!outputFiles[0]?.text.includes("p = 1")) throw new Error("not bundled");`,
    "scripts/checks/tree.ts":`import { execFileSync } from "node:child_process"; import { fileURLToPath } from "node:url"; execFileSync("ls", { cwd: fileURLToPath(${url("src")}) });`,
  };
  for (const [path, text] of Object.entries(files)) {
    put(root, path, text);
    utimesSync(join(root, path), 1, 1); // one written in the millisecond the run begins may be another text than the one that passed
  }
  symlinkSync(realpathSync(new URL("../../node_modules/esbuild", import.meta.url)), join(root, "release/node_modules/esbuild"));
  symlinkSync(join(root, "release/node_modules"), join(root, "node_modules"));
  return root;
}

let passed = false;
try {
  // Regression caught: a check file ran again although nothing it reads had changed (one prompt edited, and all of them ran),
  // or did not run although something it reads had: through an import, a data file, a file that was missing, a folder's
  // names, a worker thread, a dependency, or a program pointed at the checkout.
  const first = checkout();
  // One process for all of them, so each comes after others in it.
  const runAll = (root: string) => checkAll(join(root, "scripts/checks"), join(root, ".tmp-cache"), 1000, 1);
  const all = await runAll(first);
  assert.deepEqual([names(all.ran), all.code], [["again", "bundle", "imports", "kept", "names", "prompt", "tool", "tree", "worker", "src/pack/pack.check"], 0], all.output);
  assert.ok(!all.summary.includes("only on their own"), all.summary);
  // Each case has a checkout of its own, with the passes of the first: they hold for any checkout of the same files.
  let copies = 0;
  const copy = () => {
    const root = join(tmp, `copy-${copies++}`);
    cpSync(first, root, { recursive: true, filter: (from) => from !== join(first, "node_modules") });
    symlinkSync(join(root, "release/node_modules"), join(root, "node_modules"));
    return root;
  };
  const after = (root: string, files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) put(root, path, text);
    return names(toRun(join(root, "scripts/checks"), join(root, ".tmp-cache")).ran);
  };
  const reruns = (files: Record<string, string>, expected: string[], what?: string) => assert.deepEqual(after(copy(), files), expected, what);
  reruns({}, [], "nothing changed");
  reruns({ "src/unread.ts": "export const x = 1;" }, ["tree"]);
  reruns({ "scripts/shared.ts": "export const shared = 2;" }, ["imports", "tree"]);
  reruns({ "src/in-worker.ts": "export const w = 2;" }, ["tree", "worker"]);
  reruns({ "config/prompt.md": "hello" }, ["prompt", "tree"]);
  reruns({ "release/node_modules/dep/inner.js": "export const dep = 2;" }, ["again", "names"]);
  reruns({ "release/node_modules/dep/table.bin": "2" }, ["again", "bundle", "names"], "a dependency's file counts for all that come after it in the process and use one");
  reruns({ "config/kept.md": "other" }, ["again", "kept", "tree"]);
  reruns({ "config/extra.md": "new" }, ["prompt", "tree"], "a file it looked for and missed");
  reruns({ "src/in-tool.ts": "export const t = 2;" }, ["tool", "tree"]);
  reruns({ "src/in-page.ts": "export const p = 2;" }, ["bundle", "tree"], "what a bundler read in its own process");
  reruns({ "src/new.ts": "" }, ["names", "tree"], "a new name in a folder it lists");
  reruns({ "src/pack/index.ts": "export const q = 2;" }, ["tree", "src/pack/pack.check"], "the check of a package");
  // A failure is told every time, and never kept; what passed is, also for the text before.
  const root = copy();
  assert.deepEqual(after(root, { "src/deep.ts": "export const n: number = -1;" }), ["imports", "tree"]);
  const failed = await runAll(root);
  assert.deepEqual([failed.code, failed.ran], [1, ["imports.ts", "tree.ts"]]);
  assert.match(failed.output, /imports\.ts failed[^]*a is below zero/);
  assert.match(failed.summary, /^check: 9\/10 files passed in .*ran 2, 8 read nothing that changed/);
  assert.deepEqual(after(root, {}), ["imports"]);
  assert.deepEqual(after(root, { "src/deep.ts": "export const n: number = 1;" }), [], "back to what had passed");
  hashes(first);
  life(first);
  ahead(copy());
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

/** Regression caught: each of the processes stripped the edited file of its types itself, 0.2 s of CPU in every one. */
function ahead(root: string): void {
  const file = join(root, "src/deep.ts");
  const text = "export const n: number = 3;";
  put(root, "src/deep.ts", text);
  const { edited } = toRun(join(root, "scripts/checks"), join(root, ".tmp-cache")).before;
  assert.ok(edited.includes(realpathSync(file)), "the runner does not know what was edited");
  const compiled = join(root, ".tmp-compiled");
  stripAhead([...edited, join(root, "src/gone.ts"), join(root, "config/prompt.md")], compiled);
  const kept = readdirSync(compiled, { recursive: true, encoding: "utf8" }).map((name) => join(compiled, name)).find((path) => statSync(path).isFile() && readFileSync(path, "utf8").includes("n         = 3"));
  assert.ok(kept !== undefined, "it was not stripped");
  writeFileSync(kept, "the kept one");
  assert.equal(stripped(text, compiled), "the kept one");
}

/**
 * A pass is good for a week, and only for the runner and node it was made with. Regression caught: a thread with another runner
 * replaced the passes of the rest, and their next self_check ran everything.
 */
function life(root: string): void {
  const now = new Checkout(root);
  const passes = (harness: string, at: number) => new Passes(join(root, ".tmp-kept"), harness, () => at);
  const kept = (harness: string, at: number) => passes(harness, at).find("prompt.ts", now) !== undefined;
  const keep = (harness: string) => passes(harness, 1000).keep("prompt.ts", [["file", "scripts/checks/prompt.ts", now.state("file", "scripts/checks/prompt.ts")]], 1);
  keep("one");
  assert.deepEqual([kept("one", 2000), kept("two", 2000), kept("one", 1000 + PASS_LIFE_MS)], [true, false, false]);
  keep("two");
  assert.deepEqual([kept("one", 2000), kept("two", 2000)], [true, true]);
}
