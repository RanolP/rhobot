// Checks: what the tools between the memory and a store outside it ask for and hand back (the work itself: scripts/checks/
// github-issues.ts, memory-repos.ts, playlist.ts, memory-import.ts). Run alone: node src/tools/notes/notes.check.ts.
import assert from "node:assert/strict";
import { finish } from "../../../scripts/check-light.ts";
import { githubIssuesTool, memoryImportTool, memoryRepoTool, youtubePlaylistTool } from "./index.ts";

let passed = false;
try {
  const repoOf = (repo: string) => repo.replace("https://github.com/", "");
  const refused: string[] = [];
  const memoryText = async () => ({ assertMemoryText: (tool: string, path: string) => { refused.push(`${tool} ${path}`); } });

  // Issues are staged under the question that lists them, as the note read then; a credential stops it before the question.
  {
    const asked: [string, string[]][] = [];
    const staged: unknown[] = [];
    const run = (titles: Record<string, string>, secret: string[] = []) => githubIssuesTool({
      ask: (question, options) => { asked.push([question, options]); return { id: "q1" }; },
      memory: { read: (note) => { assert.equal(note, "n.md"); return "text"; } },
      threadId: "t1",
      issues: { stage: (...a: unknown[]) => { staged.push(a); } },
      load: async () => ({ ISSUE_CHOICES: ["yes", "no"] as never, isRewrite: (d) => d.key.startsWith("#"), parseIssues: () => Object.entries(titles).map(([key, title]) => ({ key, title, body: "b" })) }),
      guard: { currentPrivateTerms: () => ["ACME"], outboundOffenders: () => secret, outboundRefusal: (tool, found) => `${tool}: ${found.join()}` },
      repoOf,
    }).run({ repo: "https://github.com/o/r", note: "n.md" }) as Promise<unknown>;
    assert.deepEqual(await run({ A: "first", B: "second" }), { requestId: "q1" });
    assert.deepEqual(asked.pop(), ["o/r에 이슈 2개를 새로 등록할까?\nA. first\nB. second", ["yes", "no"]]);
    assert.deepEqual(staged.pop(), ["q1", { threadId: "t1", repo: "o/r", issues: [{ key: "A", title: "first", body: "b" }, { key: "B", title: "second", body: "b" }] }]);
    await run({ "#68": "acme login", A: "x" });
    assert.match(asked.pop()![0], /이슈 1개를 새로 등록하고 있는 이슈 1개의 제목과 본문을 초안으로 교체할까\?\n#68\. acme login\nA\. x\n.*ACME$/);
    staged.pop();
    await assert.rejects(run({ A: "x" }, ["a token"]), /^Error: github_issues: a token$/);
    assert.deepEqual([asked, staged], [[], []]);
  }

  // A folder is named by where it is now, and create, which has no folder, refuses one.
  {
    const calls: unknown[][] = [];
    const call = (name: string) => async (...a: string[]) => { calls.push([name, ...a]); return name; };
    const tool = memoryRepoTool({ create: call("create"), link: call("link"), status: call("status"), pull: call("pull"), unlink: call("unlink"), push: call("push") } as never, { current: (path) => path.replace(/^old\//, "new/") });
    for (const action of ["status", "pull", "unlink", "link", "push"]) assert.equal(await tool.run({ action, prefix: "old", ...(action === "link" ? { repo: "me/x" } : {}), ...(action === "push" ? { message: "m" } : {}) }), action);
    await tool.run({ action: "create", repo: "me/code" });
    assert.deepEqual(calls.splice(0), [["status", "new"], ["pull", "new"], ["unlink", "new"], ["link", "new", "me/x"], ["push", "new", "m"], ["create", "me/code"]]);
    assert.throws(() => tool.run({ action: "create", repo: "me/code", prefix: "projects/code" }), /leave prefix out/);
    for (const [args, needs] of [[{ action: "create" }, /needs repo/], [{ action: "link", prefix: "a" }, /needs repo/], [{ action: "push", prefix: "a" }, /needs message/], [{ action: "status" }, /needs prefix/]] as const) assert.throws(() => tool.run(args), needs);
    assert.deepEqual(calls, []);
  }

  // Strangers' titles come fenced, a page at a time, and an imported note goes through the memory gate.
  {
    const row = (id: string, playable = true) => ({ set: `s${id}`, id, title: `T${id}`, channel: "c", seconds: 1, playable });
    const asked: unknown[] = [];
    const tool = youtubePlaylistTool({
      memory: {} as never,
      playlists: { read: async () => [row("1"), row("2", false), row("3"), row("4")] } as never,
      load: async () => ({
        line: (r: { id: string }) => `song ${r.id}`,
        importPlaylist: async (_m: unknown, _p: unknown, list: string, skip: ReadonlySet<string>, check: (path: string) => void) => { check("music/a.md"); asked.push([list, ...skip]); return { backup: "b.md", added: [row("1")], refused: ["2"] }; },
        emptyPlaylist: async (_m: unknown, _p: unknown, _list: string, limit: number) => { asked.push(limit); return { left: 3, removed: [row("1")], lostOthers: [row("4")] }; },
        createMix: async (_m: unknown, _p: unknown, title: string, picks: string[]) => { asked.push([title, picks]); return { url: "u", rows: [row("3")] }; },
      }) as never,
      memoryText,
      fence: async (text) => `<${text}>`,
    });
    const list = "PL0123456789";
    assert.equal(await tool.run({ action: "read", list, offset: 1, limit: 1 }), `{"rows":4,"unavailable":1}\n<song 3>`);
    assert.equal(await tool.run({ action: "import", list, skip: ["9"] }), `{"backup":"b.md","added":1,"refused":1}\n<refused: 2\nsong 1>`);
    assert.deepEqual(refused.splice(0), ["youtube_playlist music/a.md"]);
    assert.equal(await tool.run({ action: "empty", list }), `{"left":3,"removed":1,"lostOthers":1}\n<also gone, not asked: song 4\nsong 1>`);
    assert.equal(await tool.run({ action: "create", title: "mix", songs: ["3"] }), `{"url":"u","songs":1}\n<song 3>`);
    assert.deepEqual(asked, [[list, "9"], 5, ["mix", ["3"]]]);
    await assert.rejects(async () => tool.run({ action: "read" }), /give list/);
    await assert.rejects(async () => tool.run({ action: "create", songs: ["3"] }), /give title/);
  }

  // The repository is named one way whatever the agent wrote, and every note passes the memory gate under this tool's name.
  {
    const files = [{ from: "a/", to: "wiki/a/" }];
    const seen: unknown[] = [];
    const tool = memoryImportTool({
      memory: {} as never,
      github: {} as never,
      load: async () => ({ importRepository: async (_memory, _github, check, input) => { check("wiki/a/n.md", { type: "wiki" }, "b"); seen.push(input); return { imported: [], unresolved: [], relinked: ["x.md"], skipped: [] }; } }),
      memoryText,
      repoOf,
    });
    assert.deepEqual(JSON.parse(await tool.run({ repo: "https://github.com/me/kb", files }) as string), { imported: [], unresolved: [], relinked: ["x.md"], skipped: [] });
    await tool.run({ repo: "me/kb", root: "memory/wiki", type: "paper", files });
    assert.deepEqual(seen, [{ repo: "me/kb", root: "", type: "wiki", files }, { repo: "me/kb", root: "memory/wiki", type: "paper", files }]);
    assert.deepEqual(refused, ["memory_import wiki/a/n.md", "memory_import wiki/a/n.md"]);
  }
  passed = true;
} finally {
  await finish(passed);
}
