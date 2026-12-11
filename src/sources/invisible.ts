/**
 * Characters a reader never sees but a model still reads: zero-width space, direction marks and overrides,
 * word joiners, BOM and the Unicode tag block (used to smuggle hidden instructions into page text).
 * ZWJ/ZWNJ (U+200C/D) stay: emoji sequences and several scripts need them.
 * Idea from Scrapling's main-content sanitizer (BSD-3, idea only, no code taken).
 * Ranges are code point numbers, not literal characters, so the source itself stays visible.
 */
const RANGES: [number, number][] = [
  [0x200b, 0x200b], [0x200e, 0x200f], [0x202a, 0x202e], [0x2060, 0x2064], [0x2066, 0x2069], [0xfeff, 0xfeff], [0xe0000, 0xe007f],
];

const hex = (n: number): string => `\\u{${n.toString(16)}}`;
const INVISIBLE = new RegExp(`[${RANGES.map(([a, b]) => (a === b ? hex(a) : `${hex(a)}-${hex(b)}`)).join("")}]`, "gu");

/** Page text without characters that are invisible on screen, so hidden text cannot reach the model unseen. */
export function stripInvisible(text: string): string {
  return text.replace(INVISIBLE, "");
}
