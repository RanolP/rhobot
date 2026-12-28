// A song's part of a karaoke video, written out for the checks of its picture and sound, so that a change to how a note, its lyrics or their times
// are read runs none of those. That the steps before give the same: karaoke-cut.ts holds the songs and the cut against them, karaoke-probe.ts the rows.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Cut } from "../src/media/karaoke-cut.ts";
import type { Line } from "../src/media/karaoke-lines.ts";
import type { Song } from "../src/media/karaoke-lyrics.ts";
import { writeWav } from "./check-sound.ts";

export const SONGS: Song[] = [
  { id: "aaaaaaaaaaa", title: "ひとつ", artist: "作者", from: 2.6, to: 8.1, backing: "https://example.com/a.wav", credit: "© 作者", shift: 0 },
  { id: "bbbbbbbbbbb", title: "ふたつ", artist: "作者", from: 2.6, to: 8.1, shift: 0 },
];

/** How a row's words are read: the first letter's number, then a letter for each. */
const READ: Record<string, [number, string][]> = { あいうえ: [[0, "아이우에"]], かきくけ: [[0, "카키"], [2, "쿠케"]], さし: [[0, "사시"]] };
/** A row sung from a second on, every kana for 0.45s. voice: which singer sings it alone. */
export function row(text: keyof typeof READ, start: number, voice?: number): Line {
  const glyph = (ch: string, k: number) => ({ ch, start: start + k * 0.45, end: start + (k + 1) * 0.45, ...(voice === undefined ? {} : { voice }) });
  return { start, end: start + text.length * 0.45, glyphs: [...text].map(glyph), phrases: READ[text]!.map(([from, said]) => [from, [...said].map((ch, k) => glyph(ch, from + k))]) };
}

/** Those lines as a song's cut. */
export function cutOf(song: Song, file: string, lines: Line[]): Cut {
  const start = Math.max(0, lines[0]!.start - 6.4);
  return { song, file, timing: "", odd: [], guide: [], moved: 0, start, seconds: Math.ceil((lines.at(-1)!.end + 2.8 - start) * 10) / 10, lines, beside: [] };
}

/** Without what adding up fractions in another order leaves: for deepEqual. */
export const near = (x: unknown): unknown => JSON.parse(JSON.stringify(x, (_, v: unknown) => (typeof v === "number" ? Math.round(v * 1e9) / 1e9 : v)));

/** Brings the tone of toneIn (-21 dB) about where loudnorm does. The karaoke-level check runs that one. */
export const LEVEL = "volume=7dB";

export const newDir = (): string => mkdtempSync(join(tmpdir(), "check-karaoke-"));
/** Twelve seconds of 440 Hz. */
export const toneIn = (dir: string): string => writeWav(join(dir, "tone.wav"), 12, (t) => Math.sin(2 * Math.PI * 440 * t) / 8);
