// What the steps of a karaoke video hand each other: a sung line with its times, and what is known of when it is sung (found by karaoke-timing.ts).
import type { GuideNote } from "./karaoke-guide.ts";

/** via: [time, share] where a character sung on several notes is part way through. ruby: the reading over this character and the `over - 1` after it. voice: which voice of the tuning files sings it alone. */
export type Glyph = { ch: string; start: number; end: number; voice?: number; via?: [number, number][]; ruby?: { kana: Glyph[]; over: number } };
/** A phrase of a line: its first character and its reading in Hangul. */
export type Phrase = [number, Glyph[]];
/** A letter of the Hangul reading, or っ, ん, ー as they are: the unit and the share of it where its sound begins, and those where it ends. */
export type Syllable = [string, number, number, number, number];
/** A sung line: its glyphs with the time each is sung, and its phrases once it is read. */
export type Line = { start: number; end: number; glyphs: Glyph[]; phrases?: Phrase[] };
/** units: [from, to, how many morae] of characters read together. times are theirs [start, end, the start of each mora, null where no note begins with it, the notes at another pitch its sounds go on to], by the tuning file (by: "score"), the note (by: "given") or the voice. heard: what the voice says of a line the tuning file times, and how well it fits. odd: [characters, our reading, what the tuning file sings]. voices: the voice that sings each unit, null for several. */
export type Reading = { voices?: (number | null)[];units: [number, number, number][]; phrases: [number, Syllable[]][]; ruby?: [number, number, string][]; times?: ([number, number, (number | null)[]?, [number, number][]?] | null)[]; score?: number; heard?: [([number, number] | null)[], number]; by?: "score" | "given"; odd?: [string, string, string][] };
/** offset: where the preview lies in the backing, found with peak. moved: how much later than written the voice is, where the heard lines agree. melody: the tuning file's notes in the backing's time.
 * tuned: how the tuning file was laid on the backing. pairs: how many units the voice was asked for, how many of them agree on one shift, and that shift. band: [by how much, how far the sounds that set in there stand above a usual shift]; fits: how much later than that they set in with the notes too; quarters: how far each quarter of the song is off that. */
export type Timing = { lines: Reading[]; offset?: number; peak?: number; moved?: number; tuned?: { why?: string; by?: string; pairs?: [number, number, number]; band?: [number, number]; fits?: number[]; quarters?: number[] }; melody?: GuideNote[] };
/** When the note itself says a word is sung: [the word, from, to] in seconds of the backing. */
export type Given = [string, number, number];

/** A character, with its reading, sung `by` seconds later. */
export const later = (g: Glyph, by: number): Glyph => ({
  ...g, start: g.start + by, end: g.end + by,
  ...(g.via ? { via: g.via.map(([t, share]): [number, number] => [t + by, share]) } : {}),
  ...(g.ruby ? { ruby: { ...g.ruby, kana: g.ruby.kana.map((k) => later(k, by)) } } : {}),
});

export const plain = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[\s!?！？.・♪☆★'’"]/g, "");
/** A track's name without who sings it: a remix or another version keeps its mark and so its difference. */
export const bareTitle = (name: string): string => plain(name.replace(/【.*?】/g, "").replace(/\s*[（(]?(feat|with)\b.*$/i, ""));
