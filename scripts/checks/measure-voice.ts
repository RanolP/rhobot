// Checks: a voice's pitch measured against one whose right answer is known (a video's motion: measure-moving.ts). Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { inJob, measureVoice } from "../../src/media/measure-run.ts";
import { finish } from "../check-light.ts";
import { writeWav } from "../check-sound.ts";

let passed = false;
const near = (got: unknown, want: number, within: number, what: string) => assert.ok(typeof got === "number" && Math.abs(got - want) <= within, `${what}: ${String(got)}, expected ${want}±${within}`);
/** A job's sound: a harmonic tone whose pitch is hz(t). */
const tone = (dir: string, seconds: number, hz: (t: number) => number) => {
  let [phase, last] = [0, 0];
  return writeWav(join(dir, "a.wav"), seconds, (t) => {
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
  const measure = (seconds: number, start: number) => inJob((dir) => (tone(dir, seconds, (t) => glide(t + start)), measureVoice(dir, { start }))).then((r) => r.result);
  const [voice, later] = await Promise.all([measure(2, 0), measure(0.5, 1)]);
  const pitch = voice["pitch"] as Record<string, Row>;
  near(pitch["median"]?.["hz"], 220, 0.5, "held pitch");
  assert.match(String(pitch["median"]?.["note"]), /^A3[+-]\d$/);
  near(pitch["highest"]?.["hz"], 220 * 2 ** (4 / 12), 5, "top of the glide");
  const turns = (voice["stretches"] as { turns: [number, number, string][] }[])[0]!.turns;
  near(turns.reduce((a, b) => (b[1] > a[1] ? b : a))[0], 1.2, 0.02, "when it tops");
  near((later["stretches"] as { turns: [number, number, string][] }[])[0]!.turns.reduce((a, b) => (b[1] > a[1] ? b : a))[0], 1.2, 0.02, "the same moment in a cut");
  passed = true;
} finally {
  await finish(passed);
}
