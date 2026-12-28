// Checks: notes taken in from a GitHub repository, word for word. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  // mi. memory_import copies notes word for word: the body is the source's (only wikilinks change), nothing is written when
  // one target is taken or one file fails, and a credential in a note is refused like in any memory write.
  {
    const { OkfMemory } = await import("../../src/memory/okf.ts");
    const { importRepository } = await import("../../src/memory/import.ts");
    const { assertMemoryText } = await import("../../src/threads/memory-text.ts");
    const mem = new OkfMemory(join(tmp, "mi-memory"));
    mem.write("taste/paper/old.md", { type: "paper", source: "KB memory/wiki/논문/old.md (u-1, 17)" }, "x");
    // A note that cites the file among other sources is not the file moved.
    mem.write("notes/cites.md", { type: "note", source: "asked in chat; KB memory/wiki/없는/글.md, web" }, "x");
    const files: Record<string, string> = {
      "memory/wiki/기술/a.md": '---\nid: id-a\ntitle: "A: 제목"\ntags:\n- tech\n- topic/plt\n---\n\n# A\n\n| 표 | [[기술/b]] |\n  들여쓰기 [[논문/old|옛 논문]] [[없는/글]]\n',
      "memory/wiki/기술/b.md": "---\ntitle: B\ntags: [x, y]\n---\n본문 --- 그대로\n",
      "memory/wiki/기술/key.md": `---\ntitle: K\n---\nghp_${"a".repeat(36)}\n`,
    };
    const github = { file: async (_repo: string, path: string) => files[path] ?? Promise.reject(new Error(`404 ${path}`)), paths: async (_repo: string, folder: string) => Object.keys(files).filter((p) => p.startsWith(folder)) };
    const take = (pairs: { from: string; to: string }[]) => importRepository(mem, github, (path, concept, body) => assertMemoryText("memory_import", path, concept, body), { repo: "me/kb", root: "memory/wiki", type: "wiki", files: pairs });
    const run = (names: string[]) => take(names.map((n) => ({ from: `memory/wiki/기술/${n}.md`, to: `wiki/pl/${n}.md` })));
    await assert.rejects(run(["a", "gone"]), /404/);
    assert.equal(mem.concept("wiki/pl/a.md"), undefined);
    assert.deepEqual((await run(["a", "b"])).unresolved, ["없는/글"]);
    const a = mem.concept("wiki/pl/a.md")!;
    assert.deepEqual([a.title, a.tags, a.source], ["A: 제목", ["tech", "topic/plt"], "me/kb memory/wiki/기술/a.md (id-a)"]);
    assert.equal(a.body.trim(), "# A\n\n| 표 | wiki/pl/b.md |\n  들여쓰기 옛 논문(taste/paper/old.md) [[없는/글]]");
    assert.equal(mem.concept("wiki/pl/b.md")!.body.trim(), "본문 --- 그대로");
    await assert.rejects(run(["b"]), /taken/);
    files["memory/wiki/기술/c.md"] = "C\n";
    await assert.rejects(run(["c", "key"]), /credential/);
    // Shapes only the outbound credential gate knows (built here so the file itself carries none).
    for (const secret of [`-----BEGIN ${"RSA PRIVATE"} KEY-----`, `123456789:${"AA"}${"b".repeat(33)}`]) {
      files["memory/wiki/기술/key.md"] = `K\n\n${secret}\n`;
      await assert.rejects(run(["c", "key"]), /credential/);
    }
    assert.deepEqual(["c", "key"].map((n) => mem.concept(`wiki/pl/${n}.md`)), [undefined, undefined]);
    // A target only another tool may write is refused before the notes ahead of it are written.
    for (const to of ["blocks/x.md", "skills/x.md"]) {
      await assert.rejects(take([{ from: "memory/wiki/기술/c.md", to: "wiki/pl/c.md" }, { from: "memory/wiki/기술/b.md", to }]), /is a (memory block|skill)/);
      assert.equal(mem.concept("wiki/pl/c.md"), undefined);
    }
    // A folder pair takes its notes along, says what it left, and a link an earlier import could not follow now can.
    Object.assign(files, { "memory/wiki/없는/글.md": "글\n", "memory/wiki/없는/안/속.md": "속 [[없는/글]]\n", "memory/wiki/없는/따로.md": "따로\n", "memory/wiki/없는/index.md": "목차\n", "memory/wiki/없는/그림.png": "x" });
    const folder = await take([{ from: "memory/wiki/없는/", to: "wiki/new/" }, { from: "memory/wiki/없는/따로.md", to: "notes/따로.md" }]);
    assert.deepEqual(folder.imported.map((i) => i.path).sort(), ["notes/따로.md", "wiki/new/글.md", "wiki/new/안/속.md"]);
    assert.deepEqual([folder.skipped.sort(), folder.relinked, folder.unresolved], [["memory/wiki/없는/index.md", "memory/wiki/없는/그림.png"], ["wiki/pl/a.md"], []]);
    assert.match(mem.concept("wiki/pl/a.md")!.body, /옛 논문\(taste\/paper\/old\.md\) wiki\/new\/글\.md/);
    assert.deepEqual([mem.concept("wiki/pl/a.md")!.title, mem.concept("wiki/new/안/속.md")!.body.trim()], ["A: 제목", "속 wiki/new/글.md"]);
    // read() describes a symlink or a binary in words; file() must not hand those words over as the note.
    const { GithubReads } = await import("../../src/github/reads.ts");
    const reads = (body: unknown) => new GithubReads({ gh: async () => ({ code: 0, stdout: JSON.stringify(body), stderr: "" }) as never });
    const b64 = (s: string) => ({ type: "file", encoding: "base64", content: Buffer.from(s).toString("base64") });
    assert.equal(await reads(b64("가\n")).file("me/kb", "a.md"), "가\n");
    for (const body of [{ type: "symlink", target: "b.md" }, { type: "submodule" }, [], b64("a\0b")]) await assert.rejects(reads(body).file("me/kb", "a.md"), /is not a file|is binary/);
  }
  passed = true;
} finally {
  await finish(passed);
}
