// Checks: self_check's and a release's stages. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gate as deployGate, seedBuildInfo, TS_BUILD_INFO } from "../../src/supervisor/releases.ts";
import type { Runner } from "../../src/supervisor/run.ts";
import { selfCheck } from "../../src/supervisor/self-check.ts";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  // bwc2. Regression caught: every release re-typechecks the whole tree from scratch (no incremental state, nothing carried
  // over from the running release), and a deploy outcome does not say which stage took the time.
  {
    const seen: string[][] = [];
    const timings: Record<string, number> = {};
    const run: Runner = async (_command, args) => (seen.push(args), { code: 0, output: "" });
    assert.deepEqual(await deployGate(run, "node", "/rel", ["typecheck", "check"], [], timings), { ok: true });
    const tsc = seen.find((a) => a.includes("--noEmit")) ?? [];
    assert.ok(tsc.includes("--incremental") && tsc[tsc.indexOf("--tsBuildInfoFile") + 1] === TS_BUILD_INFO, "typecheck keeps incremental state in the checkout");
    assert.deepEqual(Object.keys(timings).sort(), ["check", "gate", "typecheck"]); // gate: the whole gate's wall time
    assert.deepEqual(seen.find((a) => a[0] === "scripts/check.ts"), ["scripts/check.ts"]);
    const dir = await mkdtemp(join(tmp, "bwc2-"));
    const [from, to] = [join(dir, "good"), join(dir, "next")];
    await mkdir(from);
    await mkdir(to);
    seedBuildInfo(from, to); // nothing to seed: no file, no throw
    assert.ok(!existsSync(join(to, TS_BUILD_INFO)));
    await writeFile(join(from, TS_BUILD_INFO), "good");
    seedBuildInfo(from, to);
    assert.equal(await readFile(join(to, TS_BUILD_INFO), "utf8"), "good");
    await writeFile(join(from, TS_BUILD_INFO), "newer");
    seedBuildInfo(from, to); // the release's own state is never overwritten
    assert.equal(await readFile(join(to, TS_BUILD_INFO), "utf8"), "good");
  }
  // bwc. Regression caught: self_check runs the probe (the live wiring) in a worktree, skips the check script after a clean
  // typecheck, or hides which stage failed.
  {
    const ran: string[] = [];
    const fake = (fail?: string): Runner => async (command, args) => {
      const name = args.includes("--noEmit") ? "typecheck" : args.includes("--probe") ? "probe" : "check";
      ran.push(name === "check" ? args.join(" ") : name);
      return name === fail ? { code: 1, output: `${command} broke` } : { code: 0, output: "" };
    };
    assert.deepEqual(await selfCheck(fake(), "node", "/wt", undefined), { ok: true, stages: ["typecheck", "check"] });
    assert.deepEqual(ran, ["typecheck", "scripts/check.ts"]);
    const failed = await selfCheck(fake("check"), "node", "/wt", "good1");
    assert.equal(failed.ok ? "" : failed.stage, "check");
    assert.ok(!failed.ok && failed.reason.includes("node broke"));
    // Regression caught: a pass that took minutes did not say which check files ran or how long each took.
    const line = "check: 2/2 files passed in 9.0s (1 changed file(s) reach 2/30 check files; a 8.0s, b 1.0s)";
    const passed = await selfCheck(async (_command, args) => ({ code: 0, output: args[0] === "scripts/check.ts" ? `noise\n${line}\n` : "" }), "node", "/wt", "good1");
    assert.equal(passed.ok ? passed.ran : "", line);
  }
passed = true;
} finally {
  await finish(passed);
}
