// Checks: the guide melody of a karaoke clip is raised where the backing would hide it and only there, and a song without a tuning file gets its notes from the singing. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { raisedOver, RATE, type GuideNote } from "../../src/media/karaoke-guide.ts";
import { melodyOf, VOICE_RATE } from "../../src/media/karaoke-melody.ts";
import { finish } from "../check-light.ts";

let passed = false;
try {
  // Regression caught: a melody low under a dense band played at one level for all songs and could not be heard.
  const line: GuideNote[] = [[0.1, 0.4, 64], [0.5, 0.8, 66], [2.6, 2.9, 64], [3, 3.3, 66]];
  // A chord with many overtones in the melody's register, for the first half only.
  const chord = Float32Array.from({ length: 3.6 * RATE }, (_, i) => (i > 1.6 * RATE ? 0 : [330, 370, 415].reduce((n, hz) => n + [1, 2, 3, 4, 5, 6].reduce((m, k) => m + Math.sin((2 * Math.PI * hz * k * i) / RATE) / k, 0), 0) * 0.12));
  const raise = raisedOver(line, 3.6, chord);
  assert.ok(raise[0]! > 5 && raise[1]! > 5 && raise.every((x) => x <= 10), `under the band: ${raise.join(" ")}`);
  assert.deepEqual(raise.slice(2), [0, 0]);

  // Sung with overtones stronger than the pitch itself, a slight tremble and a consonant's gap: two syllables on one pitch are two notes, and a slide is not many.
  const sung = [[0.1, 0.5, 69], [0.5, 0.9, 69], [1, 1.4, 64], [1.4, 1.8, 71]] as const;
  let phase = 0;
  const voice = Float32Array.from({ length: 2.2 * VOICE_RATE }, (_, i) => {
    const t = i / VOICE_RATE;
    const note = sung.find(([a, b]) => t >= a && t < b);
    if (note === undefined) return 0;
    phase += (2 * Math.PI * 440 * 2 ** ((note[2] - 69 + 0.25 * Math.sin(2 * Math.PI * 6 * t)) / 12)) / VOICE_RATE;
    return 0.1 * Math.sin(phase) + 0.25 * Math.sin(2 * phase) + 0.15 * Math.sin(3 * phase);
  });
  const heard = melodyOf(voice, [0.1, 0.5, 1, 1.4]);
  assert.deepEqual(heard.map((n) => n[2]), [69, 69, 64, 71]);
  assert.ok(heard.every(([a, b], i) => Math.abs(a - sung[i]![0]) < 0.05 && Math.abs(b - sung[i]![1]) < 0.05), JSON.stringify(heard));
  assert.deepEqual(melodyOf(new Float32Array(VOICE_RATE), []), []);
  passed = true;
} finally {
  await finish(passed);
}
