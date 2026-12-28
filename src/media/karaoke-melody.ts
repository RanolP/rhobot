/** The melody of a song without a tuning file, heard from its published singing: the pitch every hundredth of a second (YIN), then the notes that explain it best. */
import type { GuideNote } from "./karaoke-guide.ts";

/** Samples a second of the singing this listens to. */
export const VOICE_RATE = 16_000;
const HOP = VOICE_RATE / 100;
const WINDOW = 640;
/** Lags of about 1140 to 90 Hz. */
const [SHORTEST, LONGEST] = [14, 178];
const [LOWEST, HIGHEST] = [42, 88];

/** The pitch of each hundredth of a second as a MIDI number with its fraction, undefined where nothing with a pitch sounds. */
export function pitchesOf(voice: Float32Array): (number | undefined)[] {
  const frames = Math.max(0, Math.floor((voice.length - WINDOW - LONGEST - 1) / HOP));
  let loudest = 0;
  const power = Array.from({ length: frames }, (_, f) => {
    let sum = 0;
    for (let j = 0; j < WINDOW; j++) sum += voice[f * HOP + j]! ** 2;
    loudest = Math.max(loudest, sum);
    return sum;
  });
  /** The lags at which a frame repeats itself, each with how badly it does (0 is a pure tone). */
  const found = power.map((p, f) => {
    if (p < loudest * 1e-4) return [];
    const off = new Float64Array(LONGEST + 2);
    let sum = 0;
    for (let lag = 1; lag <= LONGEST + 1; lag++) {
      let d = 0;
      for (let j = f * HOP; j < f * HOP + WINDOW; j++) d += (voice[j]! - voice[j + lag]!) ** 2;
      sum += d;
      off[lag] = sum === 0 ? 1 : (d * lag) / sum;
    }
    const out: { pitch: number; cost: number }[] = [];
    for (let lag = SHORTEST; lag <= LONGEST; lag++) {
      const [a, b, c] = [off[lag - 1]!, off[lag]!, off[lag + 1]!];
      if (b >= 0.45 || b > a || b >= c) continue;
      const between = lag + (a - c) / (2 * (a - 2 * b + c));
      out.push({ pitch: 69 + 12 * Math.log2(VOICE_RATE / between / 440), cost: b });
    }
    // Twice the lag repeats as well: of two that do, the shorter is the pitch.
    return out.map((x, i) => ({ ...x, cost: x.cost + 0.01 * i }));
  });
  // The path through them that leaps least; the last choice of each frame is that it has no pitch.
  let costs = [0];
  const from: number[][] = [];
  for (const [f, here] of found.entries()) {
    const before = found[f - 1] ?? [];
    const next: number[] = [];
    from.push([]);
    for (let i = 0; i <= here.length; i++) {
      let [best, by] = [Infinity, 0];
      for (let k = 0; k <= before.length; k++) {
        const [now, then] = [here[i], before[k]];
        const cost = costs[k]! + (now && then ? Math.min(0.6, Math.abs(now.pitch - then.pitch) * 0.05) : now || then ? 0.15 : 0);
        if (cost < best) [best, by] = [cost, k];
      }
      next.push(best + (here[i]?.cost ?? 0.3));
      from[f]!.push(by);
    }
    costs = next;
  }
  const out: (number | undefined)[] = Array.from({ length: frames });
  for (let f = frames - 1, i = costs.indexOf(Math.min(...costs)); f >= 0; i = from[f]![i]!, f--) out[f] = found[f]![i]?.pitch;
  return out;
}

/** The notes sung, in seconds of the voice. onsets: when a syllable begins, so that two on one pitch are two notes. */
export function melodyOf(voice: Float32Array, onsets: readonly number[]): GuideNote[] {
  const pitches = pitchesOf(voice);
  const states = HIGHEST - LOWEST + 2;
  const rest = states - 1;
  let costs = Array.from({ length: states }, () => 0);
  const from: Int16Array[] = [];
  for (const pitch of pitches) {
    const cheapest = costs.indexOf(Math.min(...costs));
    const by = new Int16Array(states);
    costs = costs.map((cost, s) => {
      // A slide or a tremble must not make notes of its own; a consonant without a pitch does not end one.
      const turned = costs[cheapest]! + (s === rest || cheapest === rest ? 1 : 3);
      by[s] = turned < cost ? cheapest : s;
      const off = pitch === undefined ? (s === rest ? 0 : 0.5) : s === rest ? 1 : Math.min(1.5, Math.abs(pitch - LOWEST - s));
      return Math.min(cost, turned) + off;
    });
    from.push(by);
  }
  const path: number[] = [];
  for (let f = pitches.length - 1, s = costs.indexOf(Math.min(...costs)); f >= 0; s = from[f]![s]!, f--) path[f] = s;
  const begins = new Set(onsets.map((t) => Math.round(t * 100)));
  const notes: GuideNote[] = [];
  /** A window's pitch is that of its middle. */
  const middle = WINDOW / 2 / VOICE_RATE;
  for (let f = 0, first = 0; f < path.length; f++) {
    const next = f + 1;
    // An onset beside a turn of the pitch is that turn.
    const again = begins.has(next + Math.round(middle * 100)) && next - first >= 6 && path.slice(next, next + 6).every((s) => s === path[f]) && next + 6 < path.length;
    if (next < path.length && path[next] === path[f] && !again) continue;
    if (path[f] !== rest && next - first >= 5) notes.push([first / 100 + middle, next / 100 + middle, LOWEST + path[f]!]);
    first = next;
  }
  return notes;
}
