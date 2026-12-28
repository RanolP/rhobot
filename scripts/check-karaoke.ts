// What the checks of a made karaoke video share: two songs of the same four rows over a plain tone, and who times them.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Cut, SongSources } from "../src/media/karaoke-cut.ts";
import { chorusOf, parseSongs, pickLyrics, type Song } from "../src/media/karaoke-lyrics.ts";
import { applyTiming, type Line, type Reading, type Timing } from "../src/media/karaoke-timing.ts";
import { writeWav } from "./check-sound.ts";

const SUNG = "[00:02.60] あいうえ\n[00:04.60] かきくけ\n[00:06.60]";

export const concepts = parseSongs("## 시험\n- 2.6-8.1 [ひとつ](https://youtu.be/aaaaaaaaaaa) 作者 | 반주 https://example.com/a.wav | 표기 © 作者\n- 2.6-8.1 [ふたつ](https://youtu.be/bbbbbbbbbbb) 作者");
/** The songs, timed by nobody but the voice, with what the note says of each beside that. */
export const songsWith = (more: (song: Song, i: number) => Partial<Song> = () => ({})) => [{ name: "시험", songs: concepts[0]!.songs.map((s, i) => ({ ...s, shift: 0, ...more(s, i) })) }];

const kana = (n: number): Reading["units"] => Array.from({ length: n }, (_, i) => [i, i + 1, 1]);
/** What readLines says of the lines sung here, which starts Python for it: karaoke-probe.ts holds this against it. */
export const READ: Record<string, Reading> = {
  あいうえ: { units: kana(4), phrases: [[0, [["아", 0, 0, 0, 1], ["이", 1, 0, 1, 1], ["우", 2, 0, 2, 1], ["에", 3, 0, 3, 1]]]], ruby: [] },
  かきくけ: { units: kana(4), phrases: [[0, [["카", 0, 0, 0, 1], ["키", 1, 0, 1, 1]]], [2, [["쿠", 2, 0, 2, 1], ["케", 3, 0, 3, 1]]]], ruby: [] },
  さし: { units: kana(2), phrases: [[0, [["사", 0, 0, 0, 1], ["시", 1, 0, 1, 1]]]], ruby: [] },
};
/** The lines read and heard: every mora takes 0.45s, but for the lines left out. */
export const heard = (lines: readonly Line[], deaf: number[] = []): Timing => ({
  lines: lines.map((line, i) => {
    const read = READ[line.glyphs.map((g) => g.ch).join("")]!;
    return deaf.includes(i) ? read : { ...read, times: read.units.map((_, k) => [line.start + k * 0.45, line.start + (k + 1) * 0.45, [line.start + k * 0.45]]) };
  }),
  moved: 0,
});

/** A song's cut as cutSong (karaoke-cut.ts) makes it, for the checks of what comes after: nothing is asked, no FFmpeg runs. */
export function cutOf(song: Song, file: string, timing: (lines: readonly Line[]) => Timing, sung = SUNG): Cut {
  const { lines } = pickLyrics([{ duration: 12, syncedLyrics: `${sung}\n[00:10.60] さし` }], 12, song.title)!;
  const timed = applyTiming(lines, timing(lines));
  return { song, file, timing: "", odd: [], guide: [], moved: 0, ...chorusOf(song, timed.lines, timed.moved)! };
}

/** Brings the tone of sourcesIn (-21 dB) about where loudnorm does. The karaoke-level check runs that one. */
export const LEVEL = "volume=7dB";

export const newDir = (): string => mkdtempSync(join(tmpdir(), "check-karaoke-"));
/** Twelve seconds of 440 Hz. */
export const toneIn = (dir: string): string => writeWav(join(dir, "tone.wav"), 12, (t) => Math.sin(2 * Math.PI * 440 * t) / 8);
/** That tone as every song's backing, the lyrics, and nothing behind the words. */
export function sourcesIn(dir: string) {
  const tone = toneIn(dir);
  return { backing: async () => tone, lyrics: async () => [{ duration: 12, syncedLyrics: `${SUNG}\n[00:10.60] さし` }], video: async () => undefined } satisfies Partial<SongSources>;
}
