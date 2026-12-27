// Checks: what nothing times is an error that names it, for every song at once, and no video; a time in the note that fits no such word is an error too. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeKaraoke, type Song } from "../../src/media/karaoke.ts";
import { concepts, heard, newDir, songsWith, sourcesIn } from "../check-karaoke.ts";
import { finish } from "../check-light.ts";

let passed = false;
const dir = newDir();
try {
  const deaf = { ...sourcesIn(dir), timing: async (_s: Song, _f: string, _n: number, lines: Parameters<typeof heard>[0]) => heard(lines, [1]) };
  const failed = async (more: Partial<Song> = {}) => makeKaraoke(songsWith(() => more), { concept: "시험" }, deaf).then(() => "", (e: Error) => e.message);
  const [open, misfit] = await Promise.all([failed(), failed({ given: [["さし", 6, 7]] })]);
  assert.match(open, /2 of 2 songs[^]*ひとつ: .*"かきくけ" \(somewhere in [^]*ふたつ: .*"かきくけ"/);
  assert.match(misfit, /시각 さし=6-7 fits no word/);
  await assert.rejects(makeKaraoke(concepts, { concept: "시험", only: ["ふたつ"] }), /ふたつ: no backing track/);
  assert.ok(!existsSync(join(dir, "시험-1")));
  passed = true;
} finally {
  rmSync(dir, { recursive: true, force: true });
  await finish(passed);
}
