// Checks: a package stands alone, so a change outside it never runs its check, and a change in it never runs another's. A
// folder of src with a check of its own (<name>.check.ts) is a package. It reads all of src and the checks as text: import
// nothing of src here. Run alone: node scripts/checks/packages.ts.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { finish } from "../check-light.ts";

/** What every package may load: small files that load nothing of src themselves. */
const BASE = ["src/threads/tool-def.ts", "src/threads/tool-result.ts"];
/** What a package's check may load besides. */
const FOR_CHECKS = ["scripts/check-light.ts", "scripts/check-repo.ts"];
/** The core: it keeps what came in and what was done about it (store.ts). */
const CORE = "src/core";
/** The host's own files that may load it, and so open its store, and the checks of those. A plugin is never one: what it needs, it is handed. */
const CORE_HOSTS: readonly string[] = ["src/orchestrator/ledger.ts", "src/orchestrator/ledger-files.ts", "src/backup/backup.ts", "scripts/checks/backup-store.ts", "scripts/checks/ledger.ts", "scripts/check-store.ts"];

/** The files a text names, relative to the checkout; runs: whether it loads that one, now or later, or only takes its types. */
export function named(file: string, text: string): { path: string; runs: boolean }[] {
  const found: { path: string; runs: boolean }[] = [];
  const add = (path: string, runs: boolean) => found.push({ path: normalize(join(dirname(file), path)), runs });
  for (const [, names = "", path = ""] of text.matchAll(/^[ \t]*(?:import|export)\s([\w$\s{},*]*?)\s*from\s*"(\.[^"]+)"/gm)) add(path, !/^type\s/.test(names));
  for (const [, path = ""] of text.matchAll(/^[ \t]*import\s+"(\.[^"]+)"/gm)) add(path, true);
  // import("./x.ts").Name is a type; anything else asks for the module.
  for (const [, path = "", type] of text.matchAll(/\bimport\(\s*"(\.[^"]+)"\s*\)(\.[A-Z])?/g)) add(path, type === undefined);
  for (const [, path = ""] of text.matchAll(/\bnew URL\(\s*[`"](\.[^`"]+)[`"]/g)) add(path, true);
  return found;
}

/** What breaks the rules among files (path to text), each with its fix. */
export function faults(files: ReadonlyMap<string, string>): string[] {
  const packages = [...new Set([...files.keys()].filter((f) => f.startsWith("src/") && f.endsWith(".check.ts")).map((f) => dirname(f)))];
  const ownerOf = (path: string) => packages.find((dir) => path.startsWith(`${dir}/`));
  const wrong = packages.filter((dir) => !files.has(`${dir}/index.ts`)).map((dir) => `${dir} has a check but no index.ts. Fix: name there what others may use of it.`);
  for (const [file, text] of files) {
    const owner = ownerOf(file);
    const isBase = BASE.includes(file) || FOR_CHECKS.includes(file);
    if (owner !== CORE && !CORE_HOSTS.includes(file) && /["'`/]store\.db\b/.test(text)) wrong.push(`${file} names the core's store file. Fix: only ${CORE} opens it; take what it holds as an argument from the host.`);
    if (owner === undefined && !isBase && packages.length === 0) continue;
    for (const { path, runs } of named(file, text)) {
      const to = ownerOf(path);
      if (to !== undefined && to !== owner && path !== `${to}/index.ts`) wrong.push(`${file} reaches into ${to} (${path}). Fix: use its index.ts, and name there what is missing.`);
      if (!runs) continue;
      if (to === CORE && owner !== CORE && !CORE_HOSTS.includes(file)) wrong.push(`${file} loads the core, which can open its store. Fix: take what it needs as an argument from the host; only a file of the host itself goes in CORE_HOSTS (scripts/checks/packages.ts).`);
      if (isBase && path.startsWith("src/")) wrong.push(`${file} loads ${path}, and with it every package does. Fix: keep it free of the rest of src.`);
      if (owner !== undefined && to !== owner && !BASE.includes(path) && !(file.endsWith(".check.ts") && FOR_CHECKS.includes(path))) {
        wrong.push(`${file} loads ${path} from outside its package. Fix: take it as an argument (a small type in ${owner}/index.ts), have the caller pass the real one, and let the check pass a stand-in.`);
      }
    }
  }
  return wrong;
}

let passed = false;
try {
  // Regression caught: each of these brought another part's code under a check, which then ran for every change to that part.
  const pack = { "src/p/index.ts": `export { a } from "./a.ts";`, "src/p/a.ts": `import { def } from "../threads/tool-def.ts";\nimport type { T } from "../big.ts";\nexport type U = import("../big.ts").T;`, "src/p/p.check.ts": `import { a } from "./index.ts";\nimport { finish } from "../../scripts/check-light.ts";` };
  const faultsOf = (more: Record<string, string>) => faults(new Map(Object.entries({ ...pack, ...more }))).map((f) => f.split(" Fix:")[0]);
  assert.deepEqual(faultsOf({ "src/user.ts": `import { a } from "./p/index.ts";` }), []);
  assert.deepEqual(faultsOf({ "src/user.ts": `import type { A } from "./p/a.ts";` }), ["src/user.ts reaches into src/p (src/p/a.ts)."]);
  assert.deepEqual(faultsOf({ "scripts/checks/x.ts": `const { a } = await import("../../src/p/a.ts");` }), ["scripts/checks/x.ts reaches into src/p (src/p/a.ts)."]);
  for (const line of [`import { b } from "../big.ts";`, `import {\n  b,\n} from "../big.ts";`, `const b = await import("../big.ts");`, `import "../big.ts";`, `export * from "../big.ts";`, `new Worker(new URL("../big.ts", import.meta.url));`]) assert.deepEqual(faultsOf({ "src/p/a.ts": line }), ["src/p/a.ts loads src/big.ts from outside its package."], line);
  assert.deepEqual(faultsOf({ "src/p/p.check.ts": `import { b } from "../big.ts";` }), ["src/p/p.check.ts loads src/big.ts from outside its package."]);
  assert.deepEqual(faultsOf({ "src/q/index.ts": "", "src/q/q.check.ts": `import { a } from "../p/index.ts";` }), ["src/q/q.check.ts loads src/p/index.ts from outside its package."]);
  assert.deepEqual(faultsOf({ "src/threads/tool-def.ts": `import { b } from "../big.ts";` }), ["src/threads/tool-def.ts loads src/big.ts, and with it every package does."]);
  assert.deepEqual(faultsOf({ "scripts/check-light.ts": `import { b } from "../src/big.ts";` }), ["scripts/check-light.ts loads src/big.ts, and with it every package does."]);
  assert.deepEqual(faultsOf({ "src/r/r.check.ts": "" }), ["src/r has a check but no index.ts."]);
  // A plugin that opened the store itself could read every thread's messages and write past what the core promises of them.
  const core = { "src/core/index.ts": `export { Store } from "./store.ts";`, "src/core/store.ts": `const f = "store.db";`, "src/core/core.check.ts": `import { Store } from "./index.ts";` };
  assert.deepEqual(faultsOf({ ...core, "src/user.ts": `import type { Touch } from "./core/index.ts";` }), []);
  for (const line of [`import { Store } from "./core/index.ts";`, `const { Store } = await import("./core/index.ts");`]) assert.deepEqual(faultsOf({ ...core, "src/user.ts": line }), ["src/user.ts loads the core, which can open its store."], line);
  for (const line of [`join(dir, "store.db")`, "`${dir}/store.db`"]) assert.deepEqual(faultsOf({ ...core, "src/p/a.ts": line }), ["src/p/a.ts names the core's store file."], line);

  const root = fileURLToPath(new URL("../..", import.meta.url));
  const texts = ["src", "scripts"].flatMap((dir) => readdirSync(join(root, dir), { recursive: true, encoding: "utf8" }).map((f) => join(dir, f))).filter((f) => /\.tsx?$/.test(f) && f !== "scripts/checks/packages.ts").map((f): [string, string] => [f, readFileSync(join(root, f), "utf8")]);
  assert.ok(texts.some(([f]) => f.endsWith(".check.ts")), "no package was found");
  assert.deepEqual(faults(new Map(texts)), []);
  for (const [file, text] of texts) if (file.endsWith(".check.ts")) assert.match(text, /await finish\(passed\)/, `${file} must end with finish(passed)`);
  passed = true;
} finally {
  await finish(passed);
}
