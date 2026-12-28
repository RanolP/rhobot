// Checks: a voice's pitch measured against one whose right answer is known (a video's motion: measure-moving.ts). Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { voiceMeasure } from "../../src/media/measure.ts";
import { finish } from "../check-light.ts";
import { writeWav } from "../check-sound.ts";

let passed = false;
const dir = mkdtempSync(join(tmpdir(), "check-measure-"));
const near = (got: unknown, want: number, within: number, what: string) => assert.ok(typeof got === "number" && Math.abs(got - want) <= within, `${what}: ${String(got)}, expected ${want}±${within}`);
/** A 16-bit mono WAV of a harmonic tone whose pitch is hz(t). */
const tone = (name: string, seconds: number, hz: (t: number) => number) => {
  let [phase, last] = [0, 0];
  return writeWav(join(dir, `${name}.wav`), seconds, (t) => {
    phase += 2 * Math.PI * hz(t) * (t - last);
    last = t;
    let v = 0;
    for (let k = 1; k <= 8; k++) v += Math.sin(k * phase) / k;
    return v / 4;
  });
};
type Row = Record<string, number & string>;

try {
  // A held A3, then a glide of four semitones up and back.
  const glide = (t: number) => 220 * 2 ** ((t < 1 ? 0 : t < 1.2 ? (t - 1) * 20 : t < 1.4 ? (1.4 - t) * 20 : 0) / 12);
  const source = tone("glide", 2, glide);
  // A song is measured by the voice taken out of it, here the glide out of another tone (vocals.ts is the check of the real one).
  const separate = async (job: string) => (assert.equal(readFileSync(join(job, "mix.wav")).readUInt16LE(22), 2, "a song goes in stereo"), copyFileSync(source, join(job, "a.wav")), { path: "the vocal" });
  const [voice, later, song] = await Promise.all([voiceMeasure({ source }).then((r) => r.result), voiceMeasure({ source, from: 1, to: 1.5 }).then((r) => r.result), voiceMeasure({ source: tone("other", 2, () => 330), song: true }, separate).then((r) => r.result)]);
  near((song["pitch"] as Record<string, Row>)["median"]?.["hz"], 220, 0.5, "the voice's pitch, not the song's");
  assert.deepEqual(song["vocal"], { path: "the vocal" });
  const pitch = voice["pitch"] as Record<string, Row>;
  near(pitch["median"]?.["hz"], 220, 0.5, "held pitch");
  assert.match(String(pitch["median"]?.["note"]), /^A3[+-]\d$/);
  near(pitch["highest"]?.["hz"], 220 * 2 ** (4 / 12), 5, "top of the glide");
  const turns = (voice["stretches"] as { turns: [number, number, string][] }[])[0]!.turns;
  near(turns.reduce((a, b) => (b[1] > a[1] ? b : a))[0], 1.2, 0.02, "when it tops");
  near((later["stretches"] as { turns: [number, number, string][] }[])[0]!.turns.reduce((a, b) => (b[1] > a[1] ? b : a))[0], 1.2, 0.02, "the same moment in a cut");
  passed = true;
} finally {
  rmSync(dir, { recursive: true, force: true });
  await finish(passed);
}
