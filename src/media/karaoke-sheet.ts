// The screen of a karaoke clip: how the lyrics are cut into rows, how the Hangul lies under them, and the sheet that is filmed (karaoke-film.ts).
import { HEIGHT, WIDTH, type Sheet, type Show, type Sweep } from "./karaoke-film.ts";
import type { Song } from "./karaoke-lyrics.ts";
import { later, type Glyph, type Line, type Phrase } from "./karaoke-timing.ts";

/** Seconds the title card stands, of those before the first word (LEAD in karaoke-lyrics.ts). */
const CARD = 3.8;

const em = (ch: string) => (/[\s\u3000]/.test(ch) ? 0.35 : /[A-Z@&%]/.test(ch) ? 0.75 : /[\u0020-\u007e]/.test(ch) ? 0.55 : 1);
const widthOf = (glyphs: Glyph[]) => glyphs.reduce((n, g) => n + em(g.ch), 0);
/** The rows' font size and what of the 1470 px between the margins one holds before it is cut. */
const [ROW_PX, ROW_WIDTH] = [126, 1470];
const ROW_EM = 13;
/** A phrase as it is sung and as it is read in Hangul. */
export type Word = { glyphs: Glyph[]; hangul: Glyph[] };
export type Row = Word[];

const blank = (g: Glyph | undefined) => g !== undefined && /[\s\u3000]/.test(g.ch);
const gap = (at: number): Glyph => ({ ch: " ", start: at, end: at });

/**
 * Cuts the chorus into rows where the singing rests, whatever lines the lyrics are written in (次期 / には / 嘘に). Only what is sung on without a rest
 * for longer than a row is cut elsewhere: at the longest breath that leaves rows of a fair length, rather at a written space or line than inside a word.
 */
export function rowsOf(lines: readonly Line[]): Row[] {
  /** rest: seconds unsung before it. seam: how bad a cut there is when it is sung on without a rest. clings: it is read as one word with the phrase before it. */
  type Chunk = Word & { rest: number; seam: number; clings: boolean };
  const chunks: Chunk[] = [];
  for (const [n, line] of lines.entries()) {
    const phrases: Phrase[] = line.phrases?.length ? line.phrases : [[0, []]];
    for (const [i, [from, hangul]] of phrases.entries()) {
      const [before, glyphs] = [chunks.at(-1), line.glyphs.slice(i === 0 ? 0 : from, phrases[i + 1]?.[0])];
      if (glyphs.every(blank)) continue;
      const rest = before ? glyphs.find((g) => !blank(g))!.start - before.glyphs.filter((g) => !blank(g)).at(-1)!.end : 0;
      // A line that begins with a particle or a verb's ending after a line of a word or two goes on with that word.
      const clings = i === 0 && n > 0 && widthOf(lines[n - 1]!.glyphs) < 3.5 && rest < 1 && /[てでにはをがの]/.test(glyphs[0]!.ch);
      if (before && i === 0 && !clings) before.glyphs.push(gap(before.glyphs.at(-1)!.end));
      chunks.push({ glyphs, hangul, clings, rest, seam: clings ? 2.4 : i === 0 ? 0.15 : /[\s\u3000？！?!、。]/.test(before?.glyphs.at(-1)?.ch ?? "") ? 0.8 : 2 });
    }
  }
  // best[i]: the cheapest way to set the first i phrases, and where its last row begins.
  const best: { cost: number; from: number }[] = [{ cost: 0, from: 0 }];
  for (let to = 1; to <= chunks.length; to++) {
    best[to] = { cost: Infinity, from: to - 1 };
    for (let from = to - 1; from >= 0; from--) {
      const own = chunks.slice(from, to);
      const wide = widthOf(own.flatMap((c) => c.glyphs)) - (blank(own.at(-1)!.glyphs.at(-1)) ? 0.35 : 0);
      if (wide > ROW_EM + 1.4 && own.length > 1) break;
      const { rest, seam } = chunks[from]!;
      const cut = from === 0 ? 0 : seam * (1 - Math.min(1, Math.max(0, rest) / 0.35));
      // A rest inside a row; a second voice that sets in before the first has ended has its own row.
      const inside = own.slice(1).reduce((sum, c) => sum + (c.rest < -0.1 ? 10 : Math.min(10, (Math.max(0, c.rest) / 0.35) ** 2)), 0);
      const cost = best[from]!.cost + 0.4 + cut + inside + 1.5 * Math.max(0, 1 - wide / 5) ** 2 + (wide > ROW_EM ? 0.15 : 0);
      if (cost < best[to]!.cost) best[to] = { cost, from };
    }
  }
  const rows: Row[] = [];
  for (let to = chunks.length; to > 0; to = best[to]!.from) {
    const own = chunks.slice(best[to]!.from, to);
    const row: Row = [];
    for (const { glyphs, hangul, clings } of own) {
      const last = row.at(-1);
      if (clings && last) row[row.length - 1] = { glyphs: [...last.glyphs, ...glyphs], hangul: [...last.hangul, ...hangul] };
      else row.push({ glyphs: [...glyphs], hangul });
    }
    while (blank(row[0]!.glyphs[0])) row[0]!.glyphs.shift();
    while (blank(row.at(-1)!.glyphs.at(-1))) row.at(-1)!.glyphs.pop();
    rows.unshift(row);
  }
  return rows;
}

const readWidth = (hangul: Glyph[]) => hangul.reduce((n, g) => n + (/[가-힣]/.test(g.ch) ? 0.92 : 0.55), 0);
/** Between two words that are written together the row is opened by this much of a character, so that the words can be told apart in the Hangul too. */
const WORD_GAP = 0.25;
const opens = (row: Row, k: number) => k < row.length - 1 && !blank(row[k]!.glyphs.at(-1));
const rowWidth = (row: Row) => row.reduce((n, w, k) => n + widthOf(w.glyphs) + (opens(row, k) ? WORD_GAP : 0), 0);

/** Where a word's characters end, before the space after it. */
const endOf = (word: Word) => word.glyphs.findLastIndex((g) => !blank(g)) + 1;

/** How the Hangul of a row lies under it, each word's in one piece so that it can be read at a glance: its font size, and how far each word's stands off the middle of its own Japanese where neighbours need the room. */
export function readingOf(row: Row, size: number): { px: number; off: number[] } {
  /** room: what it keeps from the word before it, in Hangul letters. */
  const reads: { middle: number; width: number; room: number }[] = [];
  let x = 0;
  for (const [k, w] of row.entries()) {
    reads.push({ middle: x + (widthOf(w.glyphs.slice(0, endOf(w))) * size) / 2, width: readWidth(w.hangul), room: k === 0 ? 0 : 0.35 });
    x += (widthOf(w.glyphs) + (opens(row, k) ? WORD_GAP : 0)) * size;
  }
  const px = Math.min(60, Math.floor((x + 100) / (reads.reduce((n, r) => n + r.width + r.room, 0) || 1)));
  const at = reads.map((r) => r.middle);
  for (let round = 0; round < 200; round++) {
    for (let k = 1; k < at.length; k++) {
      const over = at[k - 1]! + ((reads[k - 1]!.width + reads[k]!.width) / 2 + reads[k]!.room) * px - at[k]!;
      if (over > 0) [at[k - 1], at[k]] = [at[k - 1]! - over / 2, at[k]! + over / 2];
    }
  }
  // To the left of the row is the count.
  for (const [k, { width, room }] of reads.entries()) at[k] = Math.max(at[k]!, (k === 0 ? -10 : at[k - 1]! + (reads[k - 1]!.width / 2 + room) * px) + (width / 2) * px);
  return { px, off: at.map((v, k) => Math.round(v - reads[k]!.middle)) };
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
/** Sung characters, on every ground. */
const SUNG = "#FFA8FF";
/** Dark ground, two lights on it, and the title card's two ends. */
const LOOKS = [["#0B1730", "#2E6FA8", "#7A4FC0", "#1F6FA8", "#7A4FC0"], ["#22101E", "#B0486E", "#5B3FA0", "#B25A10", "#B0404A"], ["#0A201C", "#2C8C74", "#2F5FA0", "#1E7A62", "#2F6FA8"], ["#170F2C", "#6A48C8", "#B0487A", "#5A3FB0", "#B0487A"], ["#24140A", "#B8692A", "#8A2F4A", "#A8561A", "#A03A50"]] as const;
export const n2 = (n: number) => Number(n.toFixed(3));

/** Where the two rows stand on the screen: the room of one with its ruby and Hangul, beside the count. In it, from its top, what of a letter's kind is filled. All in eights (copy in karaoke-film.ts). */
const [SLOT_X, SLOT_H, SLOT_TOPS] = [240, 296, [232, 584]] as const;
const BANDS = { ruby: [0, 64], sung: [64, 200], read: [200, SLOT_H] } as const;

/** One song's clip, to be filmed (karaoke-film.ts): a title card, a count of four, then two rows at a time, each character filled while it is sung. */
export function clipSheet(a: { concept: string; song: Pick<Song, "title" | "artist" | "korean" | "maker" | "parts">; index: number; total: number; start: number; seconds: number; lines: Line[]; video?: boolean }): Sheet {
  const [ground, light, light2, left, right] = LOOKS[a.index % LOOKS.length]!;
  const rows = rowsOf(a.lines).map((r) => r.map((w): Word => ({ hangul: w.hangul.map((g) => later(g, -a.start)), glyphs: w.glyphs.map((g) => later(g, -a.start)) })));
  const starts = rows.map((r) => r[0]!.glyphs[0]!.start);
  const ends = rows.map((r) => r.at(-1)!.glyphs.at(-1)!.end);
  const first = starts[0] ?? 0;
  const cardEnd = Math.max(0.5, Math.min(CARD, first - 2.2));
  const counts = first - 2 > cardEnd;
  const shows: Show[] = [];
  const sweeps: Sweep[] = [];
  // The sheet: pieces of the screen on their ground, one under the other.
  const panels: string[] = [];
  let height = 0;
  const piece = (inner: string, y: number, h: number): number => {
    panels.push(`<div class="panel" style="height:${h}px"><div class="screen" style="top:${-y}px">${a.video ? "" : `<div class="light" id="l1"></div><div class="light" id="l2"></div>`}${inner}</div></div>`);
    height += h;
    return height - h;
  };
  const [name, maker] = [a.song.korean ?? a.song.title, a.song.maker ?? a.song.artist];
  const titleSize = Math.min(120, Math.floor(1400 / widthOf([...a.song.title].map((ch) => ({ ch, start: 0, end: 0 })))));
  const card = `<div id="box"><div id="title" style="font-size:${titleSize}px">${esc(a.song.title)}</div>${a.song.korean ? `<div id="korean">${esc(a.song.korean)}</div>` : ""}<div id="artist">${esc(maker)}</div></div><div class="info" style="left:180px;width:1050px"><em>랜덤사비</em>${esc(a.concept)}</div><div class="info" style="left:1290px;width:450px"><em>곡</em>${a.index + 1} / ${a.total}</div>`;
  const now = `<div id="now">${esc(name)} · ${esc(maker)}${a.song.parts ? [...a.song.parts, { name: "같이", color: SUNG }].map((p) => `<span style="color:${p.color}">${esc(p.name)}</span>`).join("") : ""}</div>`;
  shows.push({ at: 0, x: 0, y: 0, w: WIDTH, h: HEIGHT, sheetY: piece(card, 0, HEIGHT) });
  const bare = piece(now, 0, HEIGHT);
  shows.push({ at: cardEnd, x: 0, y: 0, w: WIDTH, h: HEIGHT, sheetY: bare });
  if (counts) {
    const strips = piece(["", "on", "past"].map((state, s) => `<div class="count ${state}" style="left:${s * SLOT_X}px">${[4, 3, 2, 1].map((n) => `<b>${n}</b>`).join("")}</div>`).join(""), 0, HEIGHT);
    shows.push({ at: first - 2, x: 0, y: 0, w: SLOT_X, h: HEIGHT, sheetY: strips });
    for (let k = 0; k < 4; k++) for (const s of [1, 2]) shows.push({ at: first - 2.5 + (k + s) * 0.5, x: k * 60, y: 0, w: 60, h: HEIGHT, sheetX: s * SLOT_X + k * 60, sheetY: strips });
    shows.push({ at: first, x: 0, y: 0, w: SLOT_X, h: HEIGHT, sheetY: bare });
  }
  for (const [i, r] of rows.entries()) {
    const show = i < 2 ? cardEnd : Math.min(ends[i - 2]! + 0.15, starts[i]! - 0.1);
    const hide = rows[i + 2] === undefined ? a.seconds : Math.min(ends[i]! + 0.15, starts[i + 2]! - 0.1);
    const size = Math.min(ROW_PX, Math.floor(ROW_WIDTH / rowWidth(r)));
    const { px, off } = readingOf(r, size);
    const top = SLOT_TOPS[i % 2]!;
    const filledAt = height + SLOT_H;
    const letter = (g: Glyph, kind: keyof typeof BANDS, over = ""): string => {
      if (blank(g)) return `<b class="gap"></b>`;
      // Two voices at once may need the row's place before it is sung out: it still leaves the screen filled.
      const [from, to] = [Math.min(g.start, hide - 0.15), Math.min(g.end, hide - 0.1)];
      const points = [[from, 0], ...(g.via ?? []).filter(([t]) => t > from + 0.01 && t < to - 0.01), [Math.max(from + 0.04, to), 1]] as [number, number][];
      const [from_, to_] = BANDS[kind];
      const n = sweeps.push({ points, after: show, y: top + from_, h: to_ - from_, sheetY: filledAt + from_, plainY: filledAt - SLOT_H + from_ }) - 1;
      const part = g.voice === undefined ? undefined : a.song.parts?.[g.voice];
      return `<b${part ? ` style="--part:${part.color}"` : ""} data-sweep="${n}" data-ch="${esc(g.ch)}">${over}${esc(g.ch)}</b>`;
    };
    const sung = (g: Glyph) => {
      if (!g.ruby) return letter(g, "sung");
      // A reading wider than its kanji may lean a little over the neighbours; a longer one is drawn smaller.
      const { kana, over } = g.ruby;
      const small = Math.min(0.36, (over + 0.4) / kana.reduce((n, k) => n + k.ch.length, 0));
      return letter(g, "sung", `<em style="font-size:${n2(small)}em;width:${n2((over + 1) / small)}em;left:${n2(-0.5 / small)}em">${kana.map((k) => letter(k, "ruby")).join("")}</em>`);
    };
    let html = "";
    for (const [k, w] of r.entries()) {
      const end = endOf(w);
      html += `<span class="word">${w.glyphs.slice(0, end).map(sung).join("")}<span class="read" style="font-size:${px}px;margin-left:${off[k]}px">${w.hangul.map((g) => letter(g, "read")).join("")}</span></span>`;
      html += w.glyphs.slice(end).map(sung).join("") + (opens(r, k) ? `<b class="open"></b>` : "");
    }
    const row = (state: string) => piece(`<div class="row ${i % 2 === 0 ? "up" : "down"} ${state}" style="font-size:${size}px">${html}</div>`, top, SLOT_H);
    // It stays until the next row of its place covers it.
    shows.push({ at: show, x: SLOT_X, y: top, w: WIDTH - SLOT_X, h: SLOT_H, sheetY: row("") });
    row("done");
  }
  const html = `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><style>
@font-face { font-family: JP; src: local('Hiragino Sans W7'), local('HiraginoSans-W7'); }
@font-face { font-family: KR; src: local('Apple SD Gothic Neo Bold'), local('AppleSDGothicNeo-Bold'); }
body { margin: 0; }
::-webkit-scrollbar { display: none; }
.panel { position: relative; width: ${WIDTH}px; overflow: hidden; }
.screen { position: absolute; left: 0; width: ${WIDTH}px; height: ${HEIGHT}px; overflow: hidden; ${a.video ? "" : `background: ${ground}; `}color: #fff; font-family: JP, KR, sans-serif; font-weight: 700; }
.light { position: absolute; width: 1500px; height: 1500px; border-radius: 50%; opacity: 0.55; }
#l1 { left: -150px; top: -570px; background: radial-gradient(circle, ${light} 0%, transparent 68%); }
#l2 { left: 520px; top: 80px; background: radial-gradient(circle, ${light2} 0%, transparent 68%); }
#box { position: absolute; left: 180px; top: 270px; width: 1560px; height: 380px; background: linear-gradient(90deg, ${left}, ${right}); display: flex; flex-direction: column; align-items: center; justify-content: center; }
#title { line-height: 1.3; white-space: nowrap; }
#korean { font-family: KR; font-size: 52px; line-height: 1.4; }
#artist { font-family: KR, JP; font-size: 44px; line-height: 1.4; margin-top: 10px; }
.info { position: absolute; top: 676px; height: 62px; border-bottom: 2px solid #ffffff99; font-family: KR; font-size: 38px; line-height: 1.4; white-space: nowrap; }
.info em { font-style: normal; color: #FFE680; margin-right: 18px; }
#now { position: absolute; left: 255px; top: 72px; width: 1470px; font-family: KR, JP; font-size: 38px; line-height: 1.4; white-space: nowrap; }
.info, #now { text-shadow: 0 0 6px #0C0814, 0 0 6px #0C0814, 0 0 14px #0C0814; }
.row { position: absolute; left: 255px; width: ${ROW_WIDTH}px; height: 166px; line-height: 166px; white-space: nowrap; isolation: isolate; }
.up { top: ${SLOT_TOPS[0] + 40}px; text-align: left; }
.down { top: ${SLOT_TOPS[1] + 40}px; text-align: right; }
.word { position: relative; display: inline-block; }
.read { position: absolute; top: 166px; left: 50%; transform: translateX(-50%); font-family: KR, JP; line-height: 1.3; }
#now span { margin-left: 28px; }
.row b { position: relative; display: inline-block; font-weight: 700; color: color-mix(in srgb, var(--part, #fff) 25%, #fff); }
.done b { color: var(--part, ${SUNG}); }
.row b::before { content: attr(data-ch); position: absolute; left: 0; top: 0; z-index: -1; color: #0C0814; -webkit-text-stroke: 10px #0C0814; }
.row .gap { width: 0.35em; }
.row .open { width: ${WORD_GAP}em; }
.row em { position: absolute; top: -34px; line-height: 1.2; text-align: center; font-style: normal; }
.row em b::before { -webkit-text-stroke-width: 8px; }
.count { position: absolute; top: 0; width: ${SLOT_X}px; height: ${HEIGHT}px; display: flex; }
.count b { width: 60px; box-sizing: border-box; padding-top: 505px; text-align: center; font-size: 56px; line-height: 70px; font-style: italic; background: #4B3A8073; }
.count.on b { background: #9673FF; }
.count.past b { background: #654DA8AA; }
</style></head><body>${panels.join("\n")}</body></html>`;
  return { html, height, seconds: a.seconds, shows, sweeps };
}
