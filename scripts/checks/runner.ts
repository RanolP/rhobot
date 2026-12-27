// Checks: runner (scripts/check-runner.ts runs again only the check files whose inputs changed). Run alone: node scripts/checks/runner.ts.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Checkout, PASS_LIFE_MS, Passes } from "../check-cache.ts";
import { checkAll, runOne } from "../check-runner.ts";

// Regression caught: a check file ran again although nothing it reads had changed (one prompt edited, and all of them ran),
// or did not run although something it reads had: through an import, a data file, a file that was missing, a folder's
// names, a worker thread, a dependency, or a program pointed at the checkout.
async function rerun(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "rhobot-passes-"));
  const cache = join(root, ".tmp-cache");
  const put = (path: string, text: string) => (mkdirSync(join(root, path, ".."), { recursive: true }), writeFileSync(join(root, path), text));
  const url = (path: string) => `new URL("../../${path}", import.meta.url)`;
  try {
    put("release/node_modules/dep/index.js", "export const dep = 1;");
    put("release/node_modules/dep/package.json", `{"name":"dep","type":"module","exports":"./index.js"}`);
    symlinkSync(join(root, "release/node_modules"), join(root, "node_modules"));
    put("src/deep.ts", "export const n: number = 1;");
    put("src/a.ts", `import { n } from "./deep.ts"; export const a = n;`);
    put("src/unread.ts", "export {};");
    put("src/worker.ts", `import { parentPort } from "node:worker_threads"; import { w } from "./in-worker.ts"; parentPort?.postMessage(w);`);
    put("src/in-worker.ts", "export const w = 1;");
    put("src/tool.ts", `import { t } from "./in-tool.ts"; console.log(t);`);
    put("src/in-tool.ts", "export const t = 1;");
    put("config/prompt.md", "hi");
    put("scripts/shared.ts", "export const shared = 1;");
    put("scripts/checks/imports.ts", `import { a } from "../../src/a.ts"; import "../shared.ts";if (a < 0) throw new Error("a is below zero");`);
    put("scripts/checks/prompt.ts", `import { readFile } from "node:fs/promises"; import { existsSync } from "node:fs"; await readFile(${url("config/prompt.md")}, "utf8"); existsSync(${url("config/extra.md")});`);
    put("scripts/checks/names.ts", `import { readdirSync } from "node:fs"; import { dep } from "dep"; readdirSync(${url("src")}); console.log(dep);`);
    put("scripts/checks/worker.ts", `import { Worker } from "node:worker_threads"; import { once } from "node:events"; const w = new Worker(${url("src/worker.ts")}); await once(w, "message"); await w.terminate();`);
    put("scripts/checks/tool.ts", `import { execFile } from "node:child_process"; import { promisify } from "node:util"; import { fileURLToPath } from "node:url"; const { stdout } = await promisify(execFile)(process.execPath, [fileURLToPath(${url("src/tool.ts")})]); if (!stdout) throw new Error("promisify lost its shape");`);
    put("scripts/checks/tree.ts", `import { execFileSync } from "node:child_process"; import { fileURLToPath } from "node:url"; execFileSync("ls", { cwd: fileURLToPath(${url("src")}) });`);
    const ran = async () => (await checkAll(join(root, "scripts/checks"), cache)).ran.map((n) => n.replace(".ts", ""));
    const all = ["imports", "names", "prompt", "tool", "tree", "worker"];
    assert.deepEqual(await ran(), all, "nothing kept yet");
    assert.deepEqual(await ran(), [], "nothing changed");
    const after = async (path: string, text: string) => (put(path, text), await ran());
    assert.deepEqual(await after("src/unread.ts", "export const x = 1;"), ["tree"]);
    assert.deepEqual(await after("src/deep.ts", "export const n: number = 2;"), ["imports", "tree"]);
    assert.deepEqual(await after("src/deep.ts", "export const n: number = 1;"), [], "back to what had passed");
    assert.deepEqual(await after("scripts/shared.ts","export const shared = 2;"), ["imports", "tree"]);
    assert.deepEqual(await after("config/prompt.md", "hello"), ["prompt", "tree"]);
    assert.deepEqual(await after("config/extra.md", "new"), ["prompt", "tree"], "a file it looked for and missed");
    assert.deepEqual(await after("src/new.ts", ""), ["names", "tree"], "a new name in a folder it lists");
    assert.deepEqual(await after("src/in-worker.ts", "export const w = 2;"), ["tree", "worker"]);
    assert.deepEqual(await after("src/in-tool.ts", "export const t = 2;"), ["tool", "tree"]);
    assert.deepEqual(await after("release/node_modules/dep/index.js", "export const dep = 2;"), ["names"]);
    // A failure is told every time, and never kept.
    assert.deepEqual(await after("src/deep.ts", "export const n: number = -1;"), ["imports", "tree"]);
    const failed = await checkAll(join(root, "scripts/checks"), cache);
    assert.deepEqual([failed.code, failed.ran], [1, ["imports.ts"]]);
    assert.match(failed.output, /imports\.ts failed[^]*a is below zero/);
    assert.match(failed.summary, /^check: 5\/6 files passed in .*ran 1, 5 read nothing that changed/);

    // Regression caught: a hash kept from an earlier run stood in for a file changed since, its size and its time set back.
    {
      const file = join(root, "src/timed.ts");
      put("src/timed.ts", "one");
      const long = Date.now() - 60_000;
      utimesSync(file, long / 1000, long / 1000);
      const seen = () => {
        const c = new Checkout(root, cache);
        const state = c.state("file", "src/timed.ts");
        c.save();
        return state;
      };
      const one = seen();
      put("src/timed.ts", "two");
      utimesSync(file, long / 1000, long / 1000);
      assert.notEqual(seen(), one);
      put("src/timed.ts", "one");
      assert.equal(seen(), one);
    }

    // A pass is good for a week, and only for the runner and node it was made with.
    const checkout = new Checkout(root);
    const kept = (harness: string, now: number) => new Passes(join(root, ".tmp-kept"), harness, () => now).find("prompt.ts", checkout) !== undefined;
    new Passes(join(root, ".tmp-kept"), "one", () => 1000).keep("prompt.ts", [["file", "scripts/checks/prompt.ts", checkout.state("file", "scripts/checks/prompt.ts")]], 1);
    assert.deepEqual([kept("one", 2000), kept("two", 2000), kept("one", 1000 + PASS_LIFE_MS)], [true, false, false]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// Regression caught: a check that passed but left a timer running held self_check and the deploy gate for hours.
async function leaking(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "rhobot-runner-"));
  try {
    writeFileSync(join(dir, "leak.ts"), `console.log("asserted"); setTimeout(() => {}, 20_000);`);
    writeFileSync(join(dir, "fine.ts"), `console.log("asserted");`);
    const [leak, fine] = await Promise.all([runOne(dir, "leak.ts", 1_000), runOne(dir, "fine.ts")]);
    assert.ok(leak.code === 1 && leak.ms < 10_000 && /asserted[\s\S]*still running after 1s/.test(leak.output), JSON.stringify(leak));
    assert.equal(fine.code, 0, fine.output);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
await Promise.all([rerun(), leaking()]);
console.log("check runner: ok");
