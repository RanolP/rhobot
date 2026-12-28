// Checks: rules on the text of src and of the checks. It reads all of them, so it runs for any change there: keep it to
// reading, no imports of src. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { finish } from "../check-light.ts";

let passed = false;
try {
  // x. Regression caught: a setting read from the process environment creeps back in (only paths.ts and the SDK env line may read it).
  const { existsSync, readdirSync, readFileSync } = await import("node:fs");
  const srcRoot = fileURLToPath(new URL("../..", import.meta.url));
  // The rules below ask about the same few hundred files again and again: each is read, and searched for its imports, once.
  const once = <T>(find: (file: string) => T) => {
    const found = new Map<string, T>();
    return (file: string): T => {
      if (!found.has(file)) found.set(file, find(file));
      return found.get(file) as T;
    };
  };
  const textOf = once((file) => readFileSync(file, "utf8"));
  /** The files a module loads as soon as it is imported. */
  const importedBy = once((file) => [...textOf(file).matchAll(/^(?:import|export)\s([^;"]*?)\s*from\s+"(\.[^"]+\.ts)"/gm)].filter(([, names = ""]) => !names.startsWith("type ")).map(([, , from = ""]) => join(file, "..", from)));
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (p.endsWith(".ts") && textOf(p).includes("process.env") && textOf(p).split("\n").some((line) => line.includes("process.env") && !/^\s*(\/\/|\*|\/\*)/.test(line))) hits.push(p.slice(srcRoot.length));
    }
  };
  walk(join(srcRoot, "src"));
  // The message is written for the agent that trips it: it says how to fix, not just what differs.
  const mayRead = ["src/config/commands.ts", "src/config/on-path.ts", "src/config/paths.ts", "src/git-env.ts", "src/threads/claude-backend.ts", "src/threads/sdk-env.ts"];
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

  // Regression caught: the panel loaded all of the code tasks to pass on a dev server's page, and the video tools for one still
  // picture, so each of its checks ran again for every change to those. The same way every check of the orchestrator or a
  // thread ran for a change to the conversation archive, of which they use only the words of an event, and
  // every check of the tools for a change to the memory store, most checks for a word in what a Slack guest is told, and the git
  // and sips runs behind a few tools for a change to any tool.
  for (const { entry, uses, heavy } of [
    { entry: "src/memory/okf.ts", uses: "src/memory/personal-paths.ts", heavy: ["src/threads/guest.ts"] },
    { entry: "src/threads/tools.ts", uses: "src/threads/guest.ts", heavy: ["src/threads/guest-prompt.ts"] },
    { entry: "src/threads/memory-tools.ts", uses: "src/threads/tool-def.ts", heavy: ["src/threads/tools.ts"] },
    { entry: "scripts/checks/memory-tools.ts", uses: "src/threads/memory-tools.ts", heavy: ["src/threads/tools.ts"] },
    ...[["gemini-app", "gemini-app-backend"], ["gemini-suspend", "gemini-app-backend"], ["pile", "gemini-app-backend"], ["codex-turn", "codex-turn"]].map(([check, name]) => ({ entry: `scripts/checks/${check}.ts`, uses: `src/threads/${name}.ts`, heavy: ["src/threads/tools.ts"] })),
    { entry: "src/threads/tools.ts", uses: "src/panel/window-list.ts", heavy: ["src/panel/windows.ts", "src/panel/desk.ts"] },
    { entry: "src/panel/panel.ts", uses: "src/panel/window-list.ts", heavy: ["src/panel/desk.ts"] },
    { entry: "src/media/karaoke.ts", uses: "src/web/public-url.ts", heavy: ["src/web/read.ts"] },
    // A change to the encoding runs no check of the letters, the frames or the note, and one to how Chrome is asked none that paints its own sheets.
    ...[["video", "still"], ["make", "size"], ["frame", "frame"]].map(([check, name]) => ({ entry: `scripts/checks/karaoke-${check}.ts`, uses: `src/media/karaoke-${name}.ts`, heavy: ["src/media/karaoke-film.ts"] })),
    ...["backdrop", "join"].map((name) => ({ entry: `scripts/checks/karaoke-${name}.ts`, uses: "src/media/karaoke-frame.ts", heavy: ["src/media/karaoke-still.ts"] })),
    { entry: "src/media/karaoke-sheet.ts", uses: "src/media/karaoke-size.ts", heavy: ["src/media/karaoke-frame.ts"] },
    ...[["video", "still"], ["backdrop", "film"], ["join", "join"], ["level", "sound"], ["cut", "cut"]].map(([check, name]) => ({ entry: `scripts/checks/karaoke-${check}.ts`, uses: `src/media/karaoke-${name}.ts`, heavy: ["src/media/karaoke.ts", "src/media/karaoke-sources.ts", ...(name === "cut" ? [] : ["src/media/karaoke-cut.ts"])] })),
    // Nor does a change to how lyrics are read or timed run one of the picture or the sound.
    ...[["video", "still"], ["backdrop", "film"], ["join", "join"], ["level", "sound"], ["place", "picture"], ["film", "film"]].map(([check, name]) => ({ entry: `scripts/checks/karaoke-${check}.ts`, uses: `src/media/karaoke-${name}.ts`, heavy: ["src/media/karaoke-timing.ts", "src/media/karaoke-lyrics.ts"] })),
    ...["cut", "level"].map((name) => ({ entry: `scripts/checks/karaoke-${name}.ts`, uses: "src/media/round.ts", heavy: ["src/media/karaoke-sheet.ts", "src/media/karaoke-film.ts"] })),
    ...["frames", "hls", "measure", "karaoke"].map((name) => ({ entry: `src/media/${name}.ts`, uses: "src/media/ff.ts", heavy: ["src/media/video.ts"] })),
    ...["karaoke", "karaoke-probe"].map((name) => ({ entry: `scripts/checks/${name}.ts`, uses: "src/media/karaoke-lyrics.ts", heavy: ["src/media/karaoke.ts"] })),
    { entry: "src/sources/watch.ts", uses: "src/web/public-url.ts", heavy: ["src/web/read.ts"] },
    // Where the data lies, where commands are found and how a release is made are read apart: each was in one file that a third of all checks read.
    { entry: "scripts/check-git.ts", uses: "src/supervisor/run.ts", heavy: ["src/config/paths.ts", "src/config/commands.ts", "src/supervisor/releases.ts"] },
    // Each step of a self_deploy is read apart, and so are the git that runs and the one that only answers: a change to one runs its checks, not those of all.
    ...[["self-commit", "self-commit"], ["self-squash", "self-commit"], ["self-merge", "self-commit"]].map(([check, name]) => ({ entry: `scripts/checks/${check}.ts`, uses: `src/supervisor/${name}.ts`, heavy: ["src/supervisor/thread-worktree.ts", "src/supervisor/self-restack.ts", "src/supervisor/fork-modules.ts"] })),
    ...[["self-restack", "self-restack"], ["self-discard", "self-restack"], ["worktree", "thread-worktree"], ["worktree-merge", "thread-worktree"]].map(([check, name]) => ({ entry: `scripts/checks/${check}.ts`, uses: `src/supervisor/${name}.ts`, heavy: ["src/supervisor/self-commit.ts", "src/supervisor/self-check.ts"] })),
    ...["check-git", "check-fake-git"].map((name) => ({ entry: `scripts/${name}.ts`, uses: name === "check-git" ? "src/supervisor/run.ts" : `scripts/${name}.ts`, heavy: ["scripts/check-repo.ts", `scripts/${name === "check-git" ? "check-fake-git" : "check-git"}.ts`] })),
    ...["dev-server", "task-shell"].map((name) => ({ entry: `src/code/${name}.ts`, uses: "src/supervisor/inside-dir.ts", heavy: ["src/supervisor/file-permission.ts"] })),
    ...["measure", "measure-voice"].map((name) => ({ entry: `scripts/checks/${name}.ts`, uses: "src/media/measure-run.ts", heavy: ["src/media/measure.ts", "src/media/ff.ts", "src/media/ff-input.ts", "src/web/public-url.ts"] })),
    ...["uv", "karaoke-picture"].map((name) => ({ entry: `src/media/${name}.ts`, uses: "src/config/commands.ts", heavy: ["src/config/paths.ts"] })),
    ...["task-git", "task-sign", "task-push"].map((name) => ({ entry: `src/code/${name}.ts`, uses: "src/config/on-path.ts", heavy: ["src/config/paths.ts", "src/supervisor/releases.ts"] })),
    { entry: "src/config/settings.ts", uses: "src/agents/agent-facts.ts", heavy: ["src/agents/agents.ts"] },
    { entry: "src/orchestrator/orchestrator.ts", uses: "src/agents/agent-facts.ts", heavy: ["src/agents/agents.ts"] },
    { entry: "src/threads/agent-thread.ts", uses: "src/agents/agent-facts.ts", heavy: ["src/agents/agents.ts"] },
    { entry: "src/panel/panel.ts", uses: "src/threads/origins.ts", heavy: ["src/threads/guest.ts"] },
    { entry: "src/orchestrator/orchestrator.ts", uses: "src/threads/origins.ts", heavy: ["src/threads/guest.ts"] },
    { entry: "src/threads/agent-thread.ts", uses: "src/threads/origins.ts", heavy: ["src/threads/guest.ts"] },
    { entry: "src/panel/panel.ts", uses: "src/code/dev-proxy.ts", heavy: ["src/code/code-tasks.ts", "src/media/video.ts", "src/memory/transcript.ts", "src/memory/okf.ts"] },
    ...["panel-log", "news-cards", "thread-import", "main-conversation"].map((name) => ({ entry: `scripts/checks/${name}.ts`, uses: "src/panel/log-items.ts", heavy: ["src/panel/panel.ts"] })),
    ...["panel", "panel-rows", "scrum"].map((name) => ({ entry: `scripts/checks/${name}.ts`, uses: "src/panel/thread-list.ts", heavy: ["src/panel/panel.ts"] })),
    { entry: "scripts/checks/panel-bundle.ts", uses: "src/panel/bundle.ts", heavy: ["src/panel/panel.ts"] },
    { entry: "scripts/checks/video-stream.ts", uses: "src/media/hls.ts", heavy: ["src/panel/panel.ts"] },
    { entry: "scripts/checks/deploy-units.ts", uses: "src/supervisor/units.ts", heavy: ["src/config/paths.ts", "src/agents/agents.ts"] },
    { entry: "src/code/dev-server.ts", uses: "src/code/task-shell.ts", heavy: ["src/code/code-tasks.ts", "src/code/leftovers.ts"] },
    { entry: "scripts/checks/memory-cap.ts", uses: "src/code/task-processes.ts", heavy: ["src/code/leftovers.ts"] },
    { entry: "scripts/checks/leftovers.ts", uses: "src/code/task-processes.ts", heavy: ["src/code/memory-cap.ts"] },
    { entry: "src/threads/tools.ts", uses: "src/drive/stress-signature.ts", heavy: ["src/drive/stress.ts"] },
    ...[["task-git", "task-git"], ["task-files", "task-git"], ["code-sign", "task-sign"], ["code-push", "task-push"], ["leftovers", "leftovers"]].map(([check, name]) => ({ entry: `scripts/checks/${check}.ts`, uses: `src/code/${name}.ts`, heavy: ["src/code/code-tasks.ts"] })),
    { entry: "src/threads/tools.ts", uses: "src/memory/okf-form.ts", heavy: ["src/memory/okf.ts", "src/memory/transcript.ts"] },
    { entry: "src/orchestrator/orchestrator.ts", uses: "src/memory/event-text.ts", heavy: ["src/memory/transcript.ts"] },
    { entry: "src/threads/agent-thread.ts", uses: "src/memory/event-text.ts", heavy: ["src/memory/transcript.ts"] },
  ]) {
    const loaded = new Set([join(srcRoot, entry)]);
    for (const file of loaded) for (const next of importedBy(file)) loaded.add(next);
    assert.ok(loaded.has(join(srcRoot, uses)), `the imports of ${entry} were not followed`);
    for (const file of heavy) assert.ok(!loaded.has(join(srcRoot, file)), `${entry} loads ${file} as soon as it is imported. Fix: import it where it is used (await import), or move what ${entry} needs to a file of its own.`);
  }

  // The same before anyone notices it: a file of src that many checks load runs all of those at each change, and then no change to it is
  // checked within a second. Regression caught: a third of all checks loaded src/config/paths.ts (71), each for one thing in it.
  {
    const MOST = 60;
    const own = readdirSync(join(srcRoot, "scripts/checks")).filter((f) => f.endsWith(".ts")).map((f) => join(srcRoot, "scripts/checks", f));
    const inPackages = readdirSync(join(srcRoot, "src"), { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".check.ts")).map((f) => join(srcRoot, "src", f));
    const readers = new Map<string, number>();
    for (const check of [...own, ...inPackages]) {
      // Some checks hold the text of other modules, whose imports lead nowhere.
      const loaded = new Set([...importedBy(check), ...[...textOf(check).matchAll(/\bimport\("(\.[^"]+\.ts)"\)/g)].map(([, from = ""]) => join(check, "..", from))].filter((file) => existsSync(file)));
      for (const file of loaded) for (const next of importedBy(file)) loaded.add(next);
      for (const file of loaded) readers.set(file, (readers.get(file) ?? 0) + 1);
    }
    const crowded = [...readers].filter(([file, n]) => n > MOST && file.startsWith(join(srcRoot, "src/"))).map(([file, n]) => `${file.slice(srcRoot.length)} (${n} checks)`);
    assert.ok((readers.get(join(srcRoot, "src/durable/kept.ts")) ?? 0) > 20, "the imports of the checks were not followed");
    assert.deepEqual(crowded, [], `more than ${MOST} checks load ${crowded.join(", ")}, so each change to it runs them all. Fix: move the part most of them need to a file of its own, load it only where it is used (await import), or take it as an argument.`);
  }

  // The checks of code-tasks.ts answer for git, so a git command line written there is one no check runs.
  assert.doesNotMatch(textOf(join(srcRoot, "src/code/code-tasks.ts")), /\(\s*"git"/, "src/code/code-tasks.ts runs git itself. Fix: put the command in src/code/task-git.ts and a case with real git in scripts/checks/task-git.ts.");

  // Every check file ends through finish (its leak check on logs and its teardown), so none passes without them.
  const checks = join(srcRoot, "scripts/checks");
  for (const f of readdirSync(checks).filter((n) => n.endsWith(".ts"))) {
    assert.match(readFileSync(join(checks, f), "utf8"), /await finish\(passed\)/, `${f} must end with finish(passed)`);
  }
  passed = true;
} finally {
  await finish(passed);
}
