// Checks: what the code task tools ask the user before they act, and what they pass on (the tasks: scripts/checks). Run alone: node src/tools/code/code.check.ts.
import assert from "node:assert/strict";
import { finish } from "../../../scripts/check-light.ts";
import { codeTools } from "./index.ts";

let passed = false;
try {
  const calls: unknown[][] = [];
  const asked: [string, string[]][] = [];
  const call = (name: string) => (...a: unknown[]) => { calls.push([name, ...a]); return name; };
  const pending = new Map<string, string>();
  const tools = codeTools(
    { requestDecision: (question: string, options: string[]) => { asked.push([question, options]); return { id: `q${asked.length}` }; } } as never,
    {
      start: call("start"), send: call("send"), stop: (id: string) => id === "c1", list: (thread?: string) => [thread ?? "all"],
      stageShip: async (_input: unknown, ask: (q: string) => string) => ask("ship?"), stageCleanup: (_input: unknown, ask: (q: string) => string) => ask("clean?"),
      review: call("review"), verify: call("verify"),
      grants: { allowed: (repo: string) => repo === "o/ok", pendingFor: (repo: string) => pending.get(repo), stage: (id: string, repo: string) => { pending.set(repo, id); } },
      network: { list: () => "every repo", domains: () => ["a.dev"], missing: (_repo: string, add: string[]) => add.filter((d) => d !== "a.dev"), remove: call("remove"), stage: call("stage") },
      dev: { list: () => "servers", stop: async () => true, serve: call("serve") },
    } as never,
    "t",
    { GRANT_CHOICES: ["yes", "no"], SHIP_CHOICES: ["ship", "no"], CLEANUP_CHOICES: ["clean", "no"], NETWORK_CHOICES: ["open", "no"], LOCALHOST: "localhost", FILE_WATCH: "file-watch", codeStatus: (list: unknown, id?: string) => [list, id] } as never,
  );
  const run = async (name: string, args: object) => { const tool = tools.find((t) => t.name === name); assert.ok(tool, name); return tool.run(args); };
  const task = { title: "x", instructions: "y" };

  // A repository not allowed yet, or a source of the task, is asked for once; the task starts only after that.
  await assert.rejects(run("code_task", { repo: "o/new", ...task }), /request q1\).*says "yes"/);
  await assert.rejects(run("code_task", { repo: "o/ok", sources: ["o/new"], ...task }), /request q1\)/);
  await assert.rejects(run("code_review", { repo: "o/new", pr: 1 }), /request q1\)/);
  assert.equal(asked.length, 1);
  assert.match(asked[0]![0], /o\/new를 이 맥에 clone/);
  assert.deepEqual([asked.shift()![1], calls], [["yes", "no"], []]);
  await run("code_task", { repo: "o/ok", ...task, goal: "g" });
  assert.deepEqual(calls.shift(), ["start", "t", { repo: "o/ok", ...task, goal: "g" }]);

  // Shipping and cleaning up are asked with their own answers.
  assert.deepEqual([await run("code_ship", { id: "c1", title: "t", body: "b" }), await run("code_cleanup", {})], ["q1", "q2"]);
  assert.deepEqual(asked.splice(0), [["ship?", ["ship", "no"]], ["clean?", ["clean", "no"]]]);

  await run("code_review", { id: "c1" });
  await run("code_review", { id: "r1", verify: true, focus: "f" });
  await assert.rejects(run("code_review", { verify: true }), /verify needs id/);
  assert.deepEqual(calls.splice(0), [["review", "t", { id: "c1" }], ["verify", "t", { id: "r1", focus: "f" }]]);

  // A wider network is asked for, naming what each kind of domain opens; narrowing is not.
  assert.deepEqual(await run("code_network", { repo: "o/ok", add: ["a.dev"], remove: ["b.dev"] }), { repo: "o/ok", domains: ["a.dev"] });
  assert.deepEqual([asked, calls.splice(0)], [[], [["remove", "o/ok", ["b.dev"]]]]);
  await run("code_network", { repo: "o/ok", add: ["a.dev", "c.dev", "localhost", "file-watch"] });
  const [question, options] = asked.pop()!;
  assert.deepEqual([question.split("\n").map((l) => /c\.dev에도|로컬 포트|지켜보게/.exec(l)?.[0]), options], [["c.dev에도", "로컬 포트", "지켜보게"], ["open", "no"]]);
  assert.deepEqual(calls.shift(), ["stage", "q1", "o/ok", ["c.dev", "localhost", "file-watch"]]);
  await run("code_network", { repo: "o/ok", add: ["localhost"] });
  assert.doesNotMatch(asked.pop()![0], /에도 접속하게 열어|지켜보게/);
  calls.length = 0;

  await assert.rejects(run("code_serve", { id: "c1", command: "pnpm dev" }), /command and port/);
  await run("code_serve", { id: "c1", command: "pnpm dev", port: 3000 });
  assert.deepEqual([calls.shift(), await run("code_serve", {}), await run("code_serve", { id: "c1", stop: true })], [["serve", "t", { id: "c1", command: "pnpm dev", port: 3000 }], "servers", { stopped: true }]);
  // Without all or an id, only this thread's tasks.
  assert.deepEqual([await run("code_status", {}), await run("code_status", { all: true }), await run("code_status", { id: "c9" })], [[["t"], undefined], [["all"], undefined], [["all"], "c9"]]);
  assert.deepEqual(await run("code_stop", { id: "c1" }), { stopped: true });
  passed = true;
} finally {
  await finish(passed);
}
