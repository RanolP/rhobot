// Checks: rules on the text of src and of the checks. It reads all of them, so it runs for any change there: keep it to
// reading, no imports of src. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { finish } from "../check-light.ts";

let passed = false;
try {
  // x. Regression caught: a setting read from the process environment creeps back in (only paths.ts and the SDK env line may read it).
  const { readdirSync, readFileSync, statSync } = await import("node:fs");
  const srcRoot = fileURLToPath(new URL("../..", import.meta.url));
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".ts") && readFileSync(p, "utf8").split("\n").some((line) => line.includes("process.env") && !/^\s*(\/\/|\*|\/\*)/.test(line))) hits.push(p.slice(srcRoot.length));
    }
  };
  walk(join(srcRoot, "src"));
  // The message is written for the agent that trips it: it says how to fix, not just what differs.
  const mayRead = ["src/config/paths.ts", "src/threads/claude-backend.ts", "src/threads/sdk-env.ts"];
  assert.deepEqual(hits.sort(), mayRead, `process.env read outside src/config/paths.ts in ${hits.filter((h) => !mayRead.includes(h)).join(", ") || "(none; an allowed file stopped reading it, update this list)"}. Fix: add a small reader next to backupEnv()/supervisorCoreEnv() in src/config/paths.ts (or a field on resolvePaths()), and pass its value in through the caller's deps instead of reading process.env.`);

  // Regression caught: a tool gated on a ToolDeps field (deps.X ? ...) never reached Claude sessions because claude-backend.ts did not forward that field.
  {
    // Fields that gate nothing (ruleCritic, supersede) were left out the same way and nothing said so: hence the whole object, never a list.
    const threadSrc = readFileSync(join(srcRoot, "src/threads/claude-backend.ts"), "utf8");
    assert.match(threadSrc, /deps: \{\s*\.\.\.options\.deps,/, "claudeAgentSdkBackend must spread options.deps whole into toolCatalog's deps");
    const mainSrc = readFileSync(join(srcRoot, "src/main.ts"), "utf8");
    for (const backend of ["claudeAgentSdkBackend", "codexBackend", "geminiAppBackend"]) assert.match(mainSrc, new RegExp(`${backend}\\(\\{[^\\n]*\\bdeps: toolDeps\\b`), `${backend} in src/main.ts must get deps: toolDeps`);
    assert.match(mainSrc, /const toolDeps = \{[^\n]*\bruleCritic\b[^\n]*\bsupersede: supersedeJudge\b/);
  }

  // Every check file ends through finish (its leak check on logs and its teardown), so none passes without them.
  const checks = join(srcRoot, "scripts/checks");
  for (const f of readdirSync(checks).filter((n) => n.endsWith(".ts") && n !== "fixture.ts" && n !== "runner.ts")) {
    assert.match(readFileSync(join(checks, f), "utf8"), /await finish\(passed\)/, `${f} must end with finish(passed)`);
  }
  passed = true;
} finally {
  await finish(passed);
}
