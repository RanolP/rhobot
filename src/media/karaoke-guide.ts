/** The guide melody of a karaoke clip: the notes of the tuning file (or of the singing, karaoke-melody.ts) played by a soft synthesizer voice, to lie under the backing and still be heard. */

/** Start and end in seconds, and the MIDI note number. */
export type GuideNote = [number, number, number];

export const RATE = 48_000;
/** How loud the notes are where the backing leaves them room: about 9 dB under a backing brought to -14 LUFS. */
const LEVEL = 10 ** (-26 / 20);
/** How far a note must stand above what the backing hides there, and the most it is raised for it, in dB. A melody that stood 8 above it in the middle was still not heard by a listener. */
const [CLEAR, MOST] = [15, 10];
/** The strength of each overtone: hollow like a flute, with enough above to be heard through a band. */
const OVERTONES = [1, 0.35, 0.3, 0.12, 0.08];

/** One melody line: a note ends where the next begins, and none is too short to be heard as a pitch. */
export function guideLine(notes: readonly GuideNote[], from: number, to: number): GuideNote[] {
  const own = notes.filter((n) => n[0] >= from && n[0] < to).sort((a, b) => a[0] - b[0]);
  return own.map((n, i): GuideNote => [n[0], Math.min(n[1], own[i + 1]?.[0] ?? to), n[2]]).filter((n) => n[1] - n[0] >= 0.03);
}

/** A turn of the voice shorter than a syllable (slight: from and to) is no note of its own, or a word sounds a syllable too long: it and the note before it are one, at the pitch of the longer. */
export function smoothed(line: readonly GuideNote[], slight: readonly (readonly [number, number])[]): GuideNote[] {
  const out: { note: GuideNote; longest: number }[] = [];
  for (const n of line) {
    const [last, lasts] = [out.at(-1), n[1] - n[0]];
    if (last && n[0] - last.note[1] < 0.05 && slight.some(([a, b]) => n[0] > a - 0.01 && n[0] < b - 0.01)) {
      last.note = [last.note[0], n[1], lasts > last.longest ? n[2] : last.note[2]];
      last.longest = Math.max(last.longest, lasts);
    } else out.push({ note: n, longest: lasts });
  }
  return out.map((x) => x.note);
}

const FRAME = 4096;
/** Half Barks up to about 11 kHz. */
const BANDS = 44;
const bandOf = Array.from({ length: FRAME / 2 }, (_, i) => {
  const hz = (i * RATE) / FRAME;
  return Math.floor(2 * (13 * Math.atan(0.00076 * hz) + 3.5 * Math.atan((hz / 7500) ** 2)));
});

/** What the ear gets of the frame that begins at a sample: the power in each half Bark, with what spreads there from the others, upwards further than down. */
function heardAt(wave: ArrayLike<number>, first: number): number[] {
  const [re, im] = [new Float64Array(FRAME), new Float64Array(FRAME)];
  for (let i = 0, j = 0; i < FRAME; i++) {
    re[j] = (wave[first + i] ?? 0) * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FRAME));
    let bit = FRAME >> 1;
    for (; (j & bit) !== 0; bit >>= 1) j ^= bit;
    j ^= bit;
  }
  for (let size = 2; size <= FRAME; size *= 2) {
    for (let k = 0; k < size / 2; k++) {
      const [c, s] = [Math.cos((2 * Math.PI * k) / size), -Math.sin((2 * Math.PI * k) / size)];
      for (let a = k; a < FRAME; a += size) {
        const b = a + size / 2;
        const x = re[b]! * c - im[b]! * s;
        const y = re[b]! * s + im[b]! * c;
        re[b] = re[a]! - x;
        im[b] = im[a]! - y;
        re[a] = re[a]! + x;
        im[a] = im[a]! + y;
      }
    }
  }
  const power = Array.from({ length: BANDS }, () => 0);
  for (let i = 2; i < FRAME / 2; i++) if (bandOf[i]! < BANDS) power[bandOf[i]!]! += re[i]! ** 2 + im[i]! ** 2;
  return power.map((_, z) => power.reduce((n, x, y) => n + x * 10 ** (-(z >= y ? 0.5 : 1.25) * Math.abs(z - y)), 0));
}

/** How far each note (its middle) stands above what the backing hides, in dB, where in the spectrum it does most. */
export function standing(notes: readonly GuideNote[], guide: ArrayLike<number>, backing: ArrayLike<number>): number[] {
  return notes.map(([start, end]) => {
    const at = Math.max(0, Math.floor(((start + end) / 2) * RATE - FRAME / 2));
    const under = heardAt(backing, at);
    return Math.max(...heardAt(guide, at).map((x, z) => 10 * Math.log10((x + 1e-9) / (under[z]! + 1e-6))));
  });
}

/** The notes (seconds of the clip) as sound of the clip's length, at the level of LEVEL while they sound; each is raised by its dB of raise. */
function played(notes: readonly GuideNote[], seconds: number, raise?: readonly number[]): Float64Array {
  const total = Math.round(seconds * RATE);
  const [wave, plain] = [new Float64Array(total), new Float64Array(total)];
  for (const [n, [start, end, pitch]] of notes.entries()) {
    const hz = 440 * 2 ** ((pitch - 69) / 12);
    const more = 10 ** ((raise?.[n] ?? 0) / 20);
    const [first, length] = [Math.round(start * RATE), end - start];
    for (let i = 0; i < (length + 0.04) * RATE; i++) {
      if (first + i < 0 || first + i >= total) continue;
      const t = i / RATE;
      const loud = Math.min(1, t / 0.008) * (0.6 + 0.4 * Math.exp(-t / 0.25)) * (t < length ? 1 : 1 - (t - length) / 0.04);
      const x = loud * OVERTONES.reduce((sum, a, k) => sum + (hz * (k + 1) < 12_000 ? a * Math.sin(2 * Math.PI * hz * (k + 1) * t) : 0), 0);
      plain[first + i]! += x;
      wave[first + i]! += x * more;
    }
  }
  const sounding = plain.filter((x) => x !== 0);
  const gain = LEVEL / Math.max(1e-9, Math.sqrt(sounding.reduce((n, x) => n + x * x, 0) / Math.max(1, sounding.length)));
  return wave.map((x) => x * gain);
}

/** How much each note is raised to be heard over the backing: as much as those within a second of it need on the average, so that the melody swells with the band and no single note jumps out. */
export function raisedOver(notes: readonly GuideNote[], seconds: number, backing: ArrayLike<number>): number[] {
  const needs = standing(notes, played(notes, seconds), backing).map((over) => Math.min(MOST, Math.max(0, CLEAR - over)));
  return notes.map(([at]) => {
    const near = needs.filter((_, i) => Math.abs(notes[i]![0] - at) <= 1);
    return near.reduce((n, x) => n + x, 0) / near.length;
  });
}

/** The notes (seconds of the clip) as a stereo WAV of the clip's length, each raised by its dB of raise. */
export function guideWav(notes: readonly GuideNote[], seconds: number, raise?: readonly number[]): Buffer {
  const wave = played(notes, seconds, raise);
  const total = wave.length;
  const out = Buffer.alloc(44 + total * 4);
  out.write("RIFF", 0);
  out.writeUInt32LE(36 + total * 4, 4);
  out.write("WAVEfmt ", 8);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(2, 22);
  out.writeUInt32LE(RATE, 24);
  out.writeUInt32LE(RATE * 4, 28);
  out.writeUInt16LE(4, 32);
  out.writeUInt16LE(16, 34);
  out.write("data", 36);
  out.writeUInt32LE(total * 4, 40);
  for (let i = 0; i < total; i++) {
    const x = Math.round(Math.max(-1, Math.min(1, wave[i]!)) * 32_767);
    out.writeInt16LE(x, 44 + i * 4);
    out.writeInt16LE(x, 46 + i * 4);
  }
  return out;
}
