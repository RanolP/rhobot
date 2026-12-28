// Checks: what image_measure and voice_measure open, and what they hand on to be measured (the measuring: measure.ts, measure-voice.ts; both at once: measure-moving.ts). Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { copyFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { imageMeasure, voiceMeasure } from "../../src/media/measure.ts";
import { finish, tmp, together } from "../check-light.ts";
import { writeWav } from "../check-sound.ts";

const picture = { path: "", data: "", mimeType: "" };
/** Stands for the measuring: what it was asked, and the sound it was given. */
const heard = async (dir: string, asked: object) => {
  const wav = readFileSync(join(dir, "a.wav"));
  const at = wav.indexOf("data", 12, "latin1") + 8;
  const samples = Array.from({ length: (wav.length - at) >> 1 }, (_, i) => wav.readInt16LE(at + 2 * i));
  return { result: { asked, channels: wav.readUInt16LE(22), rate: wav.readUInt32LE(24), seconds: samples.length / wav.readUInt32LE(24), silent: samples.filter((s) => s === 0).length / samples.length }, picture };
};

let passed = false;
try {
  await together(
    // A playlist that names other files is no format this opens, and an address on this network is not read.
    async () => {
      const list = join(tmp, "x.wav");
      writeFileSync(list, "#EXTM3U\n/etc/passwd\n");
      await assert.rejects(voiceMeasure({ source: list }), /Not a picture, video or sound/);
      await assert.rejects(imageMeasure({ source: "http://127.0.0.1:1/a.png", op: "colors" }), /local/);
    },
    // A cut starts at the second asked for and lasts as long as asked: here where the sound begins.
    async () => {
      const source = writeWav(join(tmp, "late.wav"), 2, (t) => (t < 1 ? 0 : 0.5));
      const { result } = await voiceMeasure({ source, from: 1, to: 1.5, floor: 90 }, assert.fail, heard);
      assert.deepEqual(result, { asked: { start: 1, floor: 90 }, channels: 1, rate: 44_100, seconds: 0.5, silent: 0 });
    },
    // A song is measured by the voice taken out of it (vocals.ts is the check of the real one).
    async () => {
      const voice = writeWav(join(tmp, "voice.wav"), 1, () => 0.25);
      const separate = async (job: string) => (assert.equal(readFileSync(join(job, "mix.wav")).readUInt16LE(22), 2, "a song goes in stereo"), copyFileSync(voice, join(job, "a.wav")), { path: "the vocal" });
      const { result } = await voiceMeasure({ source: writeWav(join(tmp, "song.wav"), 2, () => 0), song: true }, separate, heard);
      assert.deepEqual([result["vocal"], result["silent"], result["seconds"]], [{ path: "the vocal" }, 0, 1]);
    },
    // Two pictures go in as they are; diff without a second one says so.
    async () => {
      const [a, b] = ["a", "b"].map((name) => {
        const file = join(tmp, `${name}.png`);
        writeFileSync(file, `\x89PNG\r\n\x1a\n${name}`, "latin1");
        return file;
      }) as [string, string];
      const { result } = await imageMeasure({ source: a, op: "diff", other: b }, async (dir) => ({ result: Object.fromEntries(readdirSync(dir).map((f) => [f, readFileSync(join(dir, f), "latin1").at(-1)])), picture }));
      assert.deepEqual(result, { "a.img": "a", "b.img": "b" });
      await assert.rejects(imageMeasure({ source: a, op: "diff" }), /diff needs other/);
    },
  );
  passed = true;
} finally {
  await finish(passed);
}
