// Checks: playlists taken into the music library. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync as readText, writeFileSync } from "node:fs";
import { join } from "node:path";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  // yp. A playlist taken into the music library: a song there is found whichever way its note writes the video id, a line
  // leaves the playlist only when its song and its backup are on disk, and what cannot be read stays.
  {
    const { OkfMemory } = await import("../../src/memory/okf.ts");
    const { importPlaylist, emptyPlaylist, createMix, slug } = await import("../../src/music/playlist.ts");
    const mem = new OkfMemory(join(tmp, "yp-memory"));
    const dir = join(mem.root, "personal/taste/music");
    mkdirSync(dir, { recursive: true });
    const old = (name: string, id: string, state: string) => writeFileSync(join(dir, `${name}.md`), `---\ntype: music\ntitle: ${name}\nstate: ${state}\nproviders:\n- vocadb: 1\n- youtube: ${id}\ntags:\n- music\n---\n\n# ${name}\n`);
    old("seeded", "-aaaaaaaaaa", "seeded");
    old("dropped", "bbbbbbbbbbb", "dropped");
    old("same-name", "ccccccccccc", "seeded");
    const row = (n: number, id: string, title: string, playable = true) => ({ set: `S${n}`, id, title, channel: "채널", seconds: 65, playable });
    let rows = [row(0, "-aaaaaaaaaa", "x"), row(1, "bbbbbbbbbbb", "x"), row(2, "ddddddddddd", "Same: Name!"), row(3, "ddddddddddd", "Same: Name!"), row(4, "eeeeeeeeeee", "\u3164 "), row(5, "fffffffffff", "[비공개 동영상]", false), row(6, "ggggggggggg", "강의"), row(7, "hhhhhhhhhhh", "나쁜 제목")];
    let made: string[] = [];
    const lists = { read: async () => (made.length > 0 ? made.map((id, i) => row(i, id, id)) : [...rows]), remove: async (_l: string, sets: string[]) => { rows = rows.filter((r) => !sets.includes(r.set)); }, create: async (_t: string, ids: string[]) => { made = ids; return "PLnew"; } };
    const refuse = (_p: string, c: { title?: string }) => { if (c.title === "나쁜 제목") throw new Error("no"); };
    assert.deepEqual((await emptyPlaylist(mem, lists, "PLx", 9)).removed, []);
    const done = await importPlaylist(mem, lists, "PLx", new Set(["ggggggggggg"]), refuse);
    assert.deepEqual([done.added.map((r) => r.set), done.activated, done.already, done.unavailable, done.refused.length], [["S2", "S4"], 1, 2, 1, 1]);
    assert.match(mem.read("personal/taste/music/seeded.md"), /state: "active"[^]*\n- youtube: -aaaaaaaaaa\n/);
    assert.match(mem.read("personal/taste/music/dropped.md"), /state: dropped/);
    assert.match(mem.read("personal/taste/music/same-name-ddddddddddd.md"), /title: "Same: Name!"[^]*state: "active"\nproviders: \[\{"youtube":"ddddddddddd"\}\]/);
    assert.equal(mem.concept("personal/taste/music/eeeeeeeeeee.md")!.title, "eeeeeeeeeee");
    assert.equal(slug("  [MV] 『夜』 Foo/Bar "), "mv-夜-foo-bar");
    // Again: nothing new, and the backup does not double.
    const again = await importPlaylist(mem, lists, "PLx", new Set(["ggggggggggg", "hhhhhhhhhhh"]), refuse);
    assert.deepEqual([again.added.length, again.activated], [0, 0]);
    assert.equal(readText(join(dir, "backup/PLx.jsonl"), "utf8").trim().split("\n").length, 8);
    const first = await emptyPlaylist(mem, lists, "PLx", 1);
    assert.deepEqual([first.removed.map((r) => r.set), first.more, first.lostOthers], [["S0"], 3, []]);
    // The first read after a removal is a mix of before and after: it is not taken for lost lines.
    let reads = 0;
    const stale = { ...lists, read: async () => (++reads === 2 ? [row(2, "ddddddddddd", "x")] : [...rows]) };
    const rest = await emptyPlaylist(mem, stale, "PLx", 9, 0);
    assert.deepEqual([rest.stillThere, rest.lostOthers, rest.left], [0, [], 4]);
    assert.deepEqual(rows.map((r) => r.set), ["S1", "S5", "S6", "S7"]);
    await assert.rejects(createMix(mem, lists, "t", ["zzzzzzzzzzz"]), /not songs/);
    assert.deepEqual((await createMix(mem, lists, "t", ["personal/taste/music/seeded.md", "ddddddddddd"])).missing, []);
    assert.deepEqual(made, ["-aaaaaaaaaa", "ddddddddddd"]);
  }
  passed = true;
} finally {
  await finish(passed);
}
