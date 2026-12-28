// Checks: which processes a change restarts. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AgentCatalog } from "../../src/agents/agents.ts";
import { livePrompt, usePrompts } from "../../src/config/prompts.ts";
import { importsOf, unitFiles, unitsChanged } from "../../src/supervisor/units.ts";
import { eventGuides } from "../../src/threads/event-guides.ts";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  // bv1. Regression caught: a change the main process runs (or that no import graph shows: config, dependencies, the
  // supervisor) is taken for a pages-only one and never reaches the running process; or the app's own files are not, and the
  // panel's every tweak restarts everything.
  {
    const root = fileURLToPath(new URL("../..", import.meta.url));
    // What counts as running a file, in each way the sources write it. A type, or the text of a string, runs nothing.
    assert.deepEqual(
      importsOf(`import a, { b, type C } from "./1.ts";\nimport {\n  d,\n} from '../2.ts';\nimport * as e from "./3.ts";\nexport { f } from "./4.ts";\nexport * from "./5.ts";\nimport "./6.css";\n  const g = await import("./7.ts");\nimport type { H } from "./no.ts";\nimport type {\n  I,\n} from "./no.ts";\nexport type { J } from "./no.ts";\nimport type K from "./no.ts";\nexport type L = { m: number }\nimport { n } from "./8.ts";\nimport o from "node:path";\nconst p = "from './no.ts'";\n`).sort(),
      ["../2.ts", "./1.ts", "./3.ts", "./4.ts", "./5.ts", "./6.css", "./7.ts", "./8.ts"],
    );
    // The sources are read once for all these questions: they are the same for each.
    const files = unitFiles(root, root);
    const units = (...changed: string[]) => unitsChanged(root, root, changed, () => files);
    for (const files of [["src/panel/app/main.tsx"], ["src/panel/app/api.ts", "scripts/checks/panel.ts", "docs/x.md"], ["src/panel/web.ts", "src/panel/pages.ts", "src/panel/bundle.ts"], ["src/panel/page.ts"], ["src/panel/confirm-client.ts", "src/panel/surface-client.ts"], ["scripts/checks/deploy.ts"], ["config/agent-thread.md", "config/prompt-budget.json"], ["config/models/gemini.md", "src/panel/page.ts"]]) assert.equal(await units(...files), "web", files.join());
    for (const files of [["src/main.ts"], ["src/panel/panel.ts"], ["src/panel/app/main.tsx", "src/threads/tools.ts"], ["config/agent-thread.md", "src/threads/tools.ts"], ["config/new.json"],["package.json"], ["pnpm-lock.yaml"], ["src/supervisor/supervisor.ts"], ["scripts/check.ts"], ["src/config/secrets.ts"], []]) assert.equal(await units(...files), "all", files.join());
    const old = await mkdtemp(join(tmp, "units-old-"));
    assert.equal(await unitsChanged(old, root, ["src/panel/app/main.tsx"]), "all"); // a release from before the web process
    await mkdir(join(old, "src", "panel"), { recursive: true });
    await writeFile(join(old, "src", "panel", "web.ts"), "");
    await mkdir(join(old, "src", "panel", "app"), { recursive: true });
    await writeFile(join(old, "src", "panel", "app", "main.tsx"), "");
    await writeFile(join(old, "src", "main.ts"), "");
    assert.equal(await unitsChanged(old, root, ["config/agent-thread.md"]), "all"); // one whose main process reads prompts only from its own release

    // Every reader follows the release it was told of; a prompt the user overrides in settings.json stays where it is.
    const next = await mkdtemp(join(tmp, "prompts-next-"));
    await mkdir(join(next, "models"));
    await writeFile(join(next, "agent-thread.md"), "NEXT BASE");
    await writeFile(join(next, "models", "gemini.md"), "NEXT GEMINI");
    await writeFile(join(next, "event-guides.md"), "## backup.failed\nNEXT GUIDE\n");
    const own = join(next, "own.md");
    await writeFile(own, "OWN");
    const catalog = new AgentCatalog({ dir: join(next, "agents") });
    const base = join(root, "config", "agent-thread.md");
    const before = catalog.resolve("gemini-app", base).systemPrompt;
    usePrompts(next);
    try {
      assert.equal(catalog.resolve("gemini-app", base).systemPrompt, "NEXT BASE\n\nNEXT GEMINI\n");
      assert.match(eventGuides({ type: "backup.failed" }, new Set()), /NEXT GUIDE/);
      assert.equal(livePrompt(own), own);
    } finally {
      usePrompts(join(root, "config"));
    }
    assert.equal(catalog.resolve("gemini-app", base).systemPrompt, before);
  }
passed = true;
} finally {
  await finish(passed);
}
