/** The guide melody of a karaoke clip: the notes of the tuning file played by a soft synthesizer voice, to lie faintly under the backing. */

/** Start and end in seconds, and the MIDI note number. */
export type GuideNote = [number, number, number];

const RATE = 48_000;
/** How loud the notes are while they sound: about 9 dB under a backing brought to -14 LUFS. */
const LEVEL = 10 ** (-26 / 20);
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

/** The notes (seconds of the clip) as a stereo WAV of the clip's length. */
export function guideWav(notes: readonly GuideNote[], seconds: number): Buffer {
  const total = Math.round(seconds * RATE);
  const wave = new Float64Array(total);
  for (const [start, end, pitch] of notes) {
    const hz = 440 * 2 ** ((pitch - 69) / 12);
    const [first, length] = [Math.round(start * RATE), end - start];
    for (let i = 0; i < (length + 0.04) * RATE; i++) {
      if (first + i < 0 || first + i >= total) continue;
      const t = i / RATE;
      const loud = Math.min(1, t / 0.008) * (0.6 + 0.4 * Math.exp(-t / 0.25)) * (t < length ? 1 : 1 - (t - length) / 0.04);
      wave[first + i]! += loud * OVERTONES.reduce((n, a, k) => n + (hz * (k + 1) < 12_000 ? a * Math.sin(2 * Math.PI * hz * (k + 1) * t) : 0), 0);
    }
  }
  const sounding = wave.filter((x) => x !== 0);
  const gain = LEVEL / Math.max(1e-9, Math.sqrt(sounding.reduce((n, x) => n + x * x, 0) / Math.max(1, sounding.length)));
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
    const x = Math.round(Math.max(-1, Math.min(1, wave[i]! * gain)) * 32_767);
    out.writeInt16LE(x, 44 + i * 4);
    out.writeInt16LE(x, 46 + i * 4);
  }
  return out;
}
