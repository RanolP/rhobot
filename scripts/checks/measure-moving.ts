// Checks: a video's motion and a voice's pitch measured against ones whose right answer is known (pictures: measure.ts). Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { imageMeasure, voiceMeasure } from "../../src/media/measure.ts";
import { ffBinary } from "../../src/media/video.ts";
import { finish, together } from "../check-light.ts";

let passed = false;
const dir = mkdtempSync(join(tmpdir(), "check-measure-"));
const near = (got: unknown, want: number, within: number, what: string) => assert.ok(typeof got === "number" && Math.abs(got - want) <= within, `${what}: ${String(got)}, expected ${want}±${within}`);
/** A 16-bit mono WAV of a harmonic tone whose pitch is hz(t). */
const tone = (name: string, seconds: number, hz: (t: number) => number) => {
  const rate = 44100;
  const data = Buffer.alloc(seconds * rate * 2);
  for (let i = 0, phase = 0; i < seconds * rate; i++) {
    phase += (2 * Math.PI * hz(i / rate)) / rate;
    let v = 0;
    for (let k = 1; k <= 8; k++) v += Math.sin(k * phase) / k;
    data.writeInt16LE(Math.round(v * 8000), i * 2);
  }
  const head = Buffer.alloc(44);
  head.write("RIFF", 0, "latin1"); head.writeUInt32LE(36 + data.length, 4); head.write("WAVEfmt ", 8, "latin1"); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write("data", 36, "latin1"); head.writeUInt32LE(data.length, 40);
  const out = join(dir, `${name}.wav`);
  writeFileSync(out, Buffer.concat([head, data]));
  return out;
};
type Row = Record<string, number & string>;

try {
  await together(crossing, heldAndGlided);
  passed = true;
} finally {
  rmSync(dir, { recursive: true, force: true });
  await finish(passed);
}

/** A square crossing a video, 100 px a second. */
async function crossing(): Promise<void> {
  const film = join(dir, "film.mp4");
  await promisify(execFile)(ffBinary("ffmpeg")!, ["-loglevel", "error", "-f", "lavfi", "-i", "color=white:size=400x200:rate=25:duration=2", "-f", "lavfi", "-i", "color=red:size=40x40:rate=25:duration=2", "-filter_complex", "[0][1]overlay=x=100*t:y=80", "-pix_fmt", "yuv420p", film]);
  const [frames] = await Promise.all([
    imageMeasure({ source: film, op: "motion", at: 0, to: 2 }).then((r) => r.result["frames"] as Row[]),
    assert.rejects(imageMeasure({ source: film, op: "colors", at: 9 }), /2s long|2\.0\ds long/),
    assert.rejects(voiceMeasure({ source: film }), /no sound track/),
  ]);
  const last = frames.filter((f) => f["x"] !== undefined).at(-1)!;
  near(last["x"]! + last["width"]!, 100 * last["at"]! + 40, 8, "right edge of the moving square");
  near(last["y"], 80, 2, "its top");
}

/** A held A3, then a glide of four semitones up and back. */
async function heldAndGlided(): Promise<void> {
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
}
