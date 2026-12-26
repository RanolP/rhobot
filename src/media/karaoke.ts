/**
 * Random-chorus karaoke videos from a memory note, without a model: the note's songs of one concept are shuffled, each chorus is cut out of
 * its published off-vocal track, timed lyrics come from lrclib, and one clip per song (HyperFrames) is joined into a video with a description
 * for YouTube. Lyrics are fetched for each run; they stay only in the finished picture.
 *
 * A note line: `- 58-85 [title](https://youtu.be/<id>) artist | 반주 <url>#<part of the file name> | 밀기 0.3 | 표기 <credit>`.
 * Seconds are of the linked video. 밀기 is how much later the backing runs than the lyrics' times. A song without 반주 is used only when a
 * file named after its video id or title lies in the backing folder.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, open, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { defaultPaths } from "../config/paths.ts";
import { readZip } from "../mcp/drive-unzip.ts";
import { followPublic } from "../web/read.ts";
import { durationOf } from "./frames.ts";
import { formatOf } from "./measure.ts";
import { ffBinary, videoRender } from "./video.ts";

export type Song = { id: string; title: string; artist: string; from: number; to: number; backing?: string; shift: number; credit?: string };
export type Concept = { name: string; songs: Song[] };
export type Glyph = { ch: string; start: number; end: number };
/** A sung line: its glyphs with the time each is sung. */
export type Line = { start: number; end: number; glyphs: Glyph[] };
type LyricsItem = { duration?: number; hasWordSync?: boolean; syncedLyrics?: string | null; lyricsfile?: string | null };

const FPS = 30;
/** Seconds of backing heard before the first word, so singers can recognise the song and come in. */
const LEAD = 3;
const MAX_BACKING_BYTES = 1_000_000_000;

export function parseSongs(note: string): Concept[] {
  const concepts: Concept[] = [];
  for (const line of note.split("\n")) {
    const head = /^## (.+)$/.exec(line);
    if (head) concepts.push({ name: head[1]!.trim(), songs: [] });
    const m = /^- ([\d.]+)-([\d.]+) \[(.+)\]\(https:\/\/youtu\.be\/([\w-]{11})\) (.+)$/.exec(line);
    if (!m || concepts.length === 0) continue;
    const [artist, ...rest] = m[5]!.split(" | ").map((s) => s.trim());
    const field = (name: string) => rest.find((r) => r.startsWith(`${name} `))?.slice(name.length + 1).trim();
    const [backing, credit, shift] = [field("반주"), field("표기"), Number(field("밀기") ?? 0)];
    if (!Number.isFinite(shift)) throw new Error(`${m[3]}: 밀기 must be seconds`);
    concepts.at(-1)!.songs.push({ id: m[4]!, title: m[3]!, artist: artist!, from: Number(m[1]), to: Number(m[2]), shift, ...(backing ? { backing } : {}), ...(credit ? { credit } : {}) });
  }
  return concepts.filter((c) => c.songs.length > 0);
}

/** How long a character is sung beside a kana; 0 for what is not sung. */
const weight = (ch: string): number =>
  /[ゃゅょぁぃぅぇぉャュョァィゥェォ]/.test(ch) || !/[\p{L}\p{N}ー]/u.test(ch) ? 0 : /\p{Script=Han}/u.test(ch) ? 1.8 : /\p{Script=Latin}/u.test(ch) ? 0.45 : 1;
const weigh = (text: string) => [...text].reduce((n, ch) => n + weight(ch), 0);

/** Spreads a stretch of text over start..end by the weight of its characters. */
function spread(text: string, start: number, end: number): Glyph[] {
  const total = weigh(text);
  let at = start;
  return [...text].map((ch) => {
    const from = at;
    at += total === 0 ? 0 : ((end - start) * weight(ch)) / total;
    return { ch, start: from, end: at };
  });
}

/** Lines of [text, start, latest end] parts. A part is not stretched over the rest that follows it: singing stays under half a second a kana. */
function lineOf(parts: { text: string; start: number }[], end: number): Line {
  const glyphs = parts.flatMap((p, i) => {
    const until = Math.max(p.start, Math.min(parts[i + 1]?.start ?? end, p.start + 0.4 + weigh(p.text) * 0.45));
    return spread(p.text, p.start, until);
  });
  return { start: parts[0]!.start, end: glyphs.at(-1)?.end ?? end, glyphs };
}

/** lrclib's line times ([mm:ss.xx] text); an empty line ends the one before it. */
export function parseLrc(lrc: string): Line[] {
  const rows = lrc.split("\n").flatMap((l) => {
    const m = /^\[(\d+):(\d+(?:\.\d+)?)\]\s*(.*?)\s*$/.exec(l);
    return m ? [{ start: Number(m[1]) * 60 + Number(m[2]), text: m[3]! }] : [];
  });
  return rows.flatMap((r, i) => (r.text === "" ? [] : [lineOf([r], rows[i + 1]?.start ?? r.start + 8)]));
}

const unquote = (s: string): string => {
  if (s.startsWith("'") && s.endsWith("'") && s.length > 1) return s.slice(1, -1).replaceAll("''", "'");
  if (!s.startsWith('"')) return s;
  try {
    return String(JSON.parse(s));
  } catch {
    return s.slice(1, -1);
  }
};

/** lrclib's word times: the `lines:` part of its lyricsfile, in the fixed YAML shape it is written in. */
export function parseLyricsfile(yaml: string): Line[] {
  type Raw = { start: number; end: number; words: { text: string; start: number }[] };
  const raws: Raw[] = [];
  let inside = false;
  for (const l of yaml.split("\n")) {
    if (/^\S/.test(l) && !l.startsWith("- ")) inside = l.startsWith("lines:");
    if (!inside) continue;
    const raw = raws.at(-1);
    let m: RegExpExecArray | null;
    if (/^- /.test(l)) raws.push({ start: NaN, end: NaN, words: [] });
    else if (raw && (m = /^  (start|end)_ms: (\d+)/.exec(l))) raw[m[1] as "start" | "end"] = Number(m[2]) / 1000;
    else if (raw && (m = /^  - text: (.*)$/.exec(l))) raw.words.push({ text: unquote(m[1]!), start: NaN });
    else if (raw && (m = /^    start_ms: (\d+)/.exec(l)) && raw.words.length > 0) raw.words.at(-1)!.start = Number(m[1]) / 1000;
  }
  return raws.filter((r) => r.words.length > 0 && r.words.every((w) => Number.isFinite(w.start))).map((r) => lineOf(r.words, Number.isFinite(r.end) ? r.end : r.words.at(-1)!.start + 2));
}

/** The lyrics that fit a track of this length: word times before line times, then the closest length. */
export function pickLyrics(items: LyricsItem[], seconds: number): { lines: Line[]; words: boolean; seconds: number } | undefined {
  const off = (i: LyricsItem) => Math.abs((i.duration ?? 0) - seconds);
  const near = items.filter((i) => off(i) <= 3).sort((a, b) => Number(b.hasWordSync ?? false) - Number(a.hasWordSync ?? false) || off(a) - off(b));
  for (const i of near) {
    const byWord = i.hasWordSync && i.lyricsfile ? parseLyricsfile(i.lyricsfile) : [];
    const lines = byWord.length > 0 ? byWord : parseLrc(i.syncedLyrics ?? "");
    if (lines.length > 0) return { lines, words: byWord.length > 0, seconds: i.duration! };
  }
  return undefined;
}

/** The part of the lyrics a chorus covers and the stretch of backing to cut for it, both in the backing's time. */
export function chorusOf(song: Pick<Song, "from" | "to" | "shift">, lyrics: Line[]): { start: number; seconds: number; lines: Line[] } | undefined {
  const moved = lyrics.map((l) => ({ start: l.start + song.shift, end: l.end + song.shift, glyphs: l.glyphs.map((g) => ({ ...g, start: g.start + song.shift, end: g.end + song.shift })) }));
  const [from, to] = [song.from + song.shift, song.to + song.shift];
  const first = moved.filter((l) => Math.abs(l.start - from) <= 2.5).sort((a, b) => Math.abs(a.start - from) - Math.abs(b.start - from))[0] ?? moved.find((l) => l.start >= from);
  if (first === undefined) return undefined;
  const lines = moved.filter((l) => l.start >= first.start && l.start < to - 0.5);
  if (lines.length === 0) return undefined;
  const last = Math.max(...lines.map((l) => l.end));
  const start = Math.max(0, first.start - LEAD);
  // Whole tenths are whole frames at 30 fps, so picture and sound of the joined clips cannot drift apart.
  const seconds = Math.ceil((Math.max(last + 0.8, Math.min(to, last + 1.5)) - start) * 10) / 10;
  return { start, seconds, lines };
}

const em = (ch: string) => (ch === " " ? 0.35 : /[\u0020-\u007e]/.test(ch) ? 0.6 : 1);
const widthOf = (glyphs: Glyph[]) => glyphs.reduce((n, g) => n + em(g.ch), 0);
const ROW_EM = 18;

/** Cuts a line into rows that fit the screen, at spaces where it has them. */
export function rowsOf(line: Line): Glyph[][] {
  const words: Glyph[][] = [[]];
  for (const g of line.glyphs) {
    if (/[\s\u3000]/.test(g.ch)) words.push([]);
    else words.at(-1)!.push(g);
  }
  const rows: Glyph[][] = [];
  for (const word of words.filter((w) => w.length > 0)) {
    const row = rows.at(-1);
    if (row && widthOf(row) + 0.35 + widthOf(word) <= ROW_EM) {
      const at = row.at(-1)!.end;
      row.push({ ch: " ", start: at, end: at }, ...word);
      continue;
    }
    const pieces = Math.ceil(widthOf(word) / ROW_EM);
    const size = Math.ceil(word.length / Math.max(1, pieces));
    for (let i = 0; i < word.length; i += size) rows.push(word.slice(i, i + size));
  }
  return rows;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const LOOKS = [["#17344F", "#FFC247"], ["#5B1F3A", "#7FE3D4"], ["#1D4A3C", "#FF9E8A"], ["#3B2A63", "#FFD84D"], ["#6A3414", "#9BE0FF"]] as const;
const n2 = (n: number) => Number(n.toFixed(3));

/** One song's clip as a HyperFrames composition: two rows at a time, each character filled while it is sung. */
export function clipHtml(a: { concept: string; song: Pick<Song, "title" | "artist">; index: number; total: number; start: number; seconds: number; lines: Line[] }): string {
  const [ground, sung] = LOOKS[a.index % LOOKS.length]!;
  const rows = a.lines.flatMap(rowsOf).map((glyphs) => glyphs.map((g) => ({ ch: g.ch, start: g.start - a.start, end: g.end - a.start })));
  const ends = rows.map((r) => r.at(-1)!.end);
  const fills: [number, number][] = [];
  const body = rows.map((r, i) => {
    const show = i < 2 ? 0.2 : Math.min(ends[i - 2]! + 0.15, r[0]!.start - 0.1);
    const next = rows[i + 2];
    const hide = next === undefined ? a.seconds : Math.min(ends[i]! + 0.15, next[0]!.start - 0.1);
    const size = Math.min(96, Math.floor(1640 / widthOf(r)));
    const chars = r.map((g) => {
      if (g.ch === " ") return `<b class="gap"></b>`;
      fills.push([n2(g.start), n2(Math.max(0.04, g.end - g.start))]);
      return `<b>${esc(g.ch)}<i>${esc(g.ch)}</i></b>`;
    }).join("");
    return `<div id="row${i}" class="clip row ${i % 2 === 0 ? "up" : "down"}" data-start="${n2(show)}" data-duration="${n2(Math.max(0.1, hide - show))}" data-track-index="${2 + (i % 2)}" style="font-size:${size}px"><span class="line">${chars}</span></div>`;
  }).join("\n");
  const first = rows[0]?.[0]?.start ?? 0;
  return `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><style>
@font-face { font-family: JP; src: local('Hiragino Sans W7'), local('HiraginoSans-W7'); }
@font-face { font-family: KR; src: local('Apple SD Gothic Neo Bold'), local('AppleSDGothicNeo-Bold'); }
html, body { margin: 0; background: ${ground}; }
#root { position: relative; width: 1920px; height: 1080px; overflow: hidden; background: ${ground}; color: #fff; font-family: JP, KR, sans-serif; font-weight: 700; }
#title { position: absolute; left: 120px; top: 96px; width: 1300px; font-size: 76px; line-height: 1.25; }
#artist { font-size: 40px; margin-top: 12px; color: ${sung}; }
#count { position: absolute; right: 120px; top: 100px; width: 420px; text-align: right; font-size: 40px; line-height: 1.5; }
.row { position: absolute; left: 120px; width: 1680px; line-height: 1.3; white-space: nowrap; }
.up { top: 580px; text-align: left; }
.down { top: 780px; text-align: right; }
.row b { position: relative; display: inline-block; font-weight: 700; }
.row .gap { width: 0.35em; }
.row i { position: absolute; left: 0; top: 0; font-style: normal; color: ${sung}; clip-path: inset(-10% 100% -10% 0%); }
#dots { position: absolute; left: 124px; top: 510px; width: 200px; height: 32px; }
#dots u { position: absolute; top: 0; width: 28px; height: 28px; border-radius: 50%; background: ${sung}; }
#bar { position: absolute; left: 0; top: 1068px; width: 1920px; height: 12px; background: ${sung}; transform-origin: 0 50%; }
</style></head><body>
<div id="root" data-composition-id="main" data-start="0" data-duration="${a.seconds}" data-width="1920" data-height="1080">
<div id="head" class="clip" data-start="0" data-duration="${a.seconds}" data-track-index="1"><div id="title">${esc(a.song.title)}<div id="artist">${esc(a.song.artist)}</div></div><div id="count">${a.index + 1} / ${a.total}<br>${esc(a.concept)}</div><div id="bar"></div></div>
${first >= 1.5 ? `<div id="dots" class="clip" data-start="0" data-duration="${n2(first)}" data-track-index="4"><u id="d0" style="left:0"></u><u id="d1" style="left:52px"></u><u id="d2" style="left:104px"></u></div>` : ""}
${body}
<script src="https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js"></script>
<script>
const tl = gsap.timeline({ paused: true });
tl.fromTo("#bar", { scaleX: 0 }, { scaleX: 1, duration: ${a.seconds}, ease: "none" }, 0);
${first >= 1.5 ? [2, 1, 0].map((d, i) => `tl.fromTo("#d${d}", { opacity: 1 }, { opacity: 0, duration: 0.15 }, ${n2((first * (i + 1)) / 3 - 0.16)});`).join("\n") : ""}
const fills = ${JSON.stringify(fills)};
document.querySelectorAll(".row i").forEach((el, k) => tl.fromTo(el, { clipPath: "inset(-10% 100% -10% 0%)" }, { clipPath: "inset(-10% 0% -10% 0%)", duration: fills[k][1], ease: "none" }, fills[k][0]));
window.__timelines = window.__timelines || {};
window.__timelines["main"] = tl;
</script></div></body></html>`;
}

/** The one off-vocal track in a downloaded folder: the file the note names, else the plain mix rather than a stem or another key. */
export function chooseTrack(paths: string[], want: string): string | undefined {
  const audio = paths.filter((p) => /\.(wav|mp3|m4a|flac|ogg|aac)$/i.test(p));
  const name = (p: string) => p.split("/").at(-1)!;
  const plain = audio.filter((p) => /off.?vo|inst|karaoke|オフボ|オケ/i.test(name(p)) && !/[+＋±-]\s?\d|key|キー|stem|drum|ドラム|minus|no.?master|ハモ|chorus/i.test(p));
  const pool = want !== "" ? audio.filter((p) => name(p).includes(want)) : plain.length > 0 ? plain : audio.length === 1 ? audio : [];
  return pool.sort((x, y) => x.split("/").length - y.split("/").length || Number(/\.wav$/i.test(y)) - Number(/\.wav$/i.test(x)) || x.length - y.length)[0];
}

export const karaokeDir = (): string => join(defaultPaths().dataDir, "karaoke");

async function backingFile(song: Song, dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const same = (f: string) => [song.id, song.title.normalize("NFC")].includes(f.normalize("NFC").replace(/\.[^.]+$/, ""));
  const have = (await readdir(dir)).find(same);
  if (have !== undefined) return join(dir, have);
  if (song.backing === undefined) throw new Error("no backing track: give 반주 in the note or put the file in the backing folder");
  const [address, part = ""] = song.backing.split("#") as [string, string?];
  const url = new URL(address);
  if (/(^|\.)dropbox\.com$/.test(url.hostname)) url.searchParams.set("dl", "1");
  const { res } = await followPublic(url.href, { signal: AbortSignal.timeout(600_000), headers: { "user-agent": "Mozilla/5.0 rhobot" } });
  if (!res.ok) throw new Error(`backing: HTTP ${res.status}`);
  if (Number(res.headers.get("content-length") ?? 0) > MAX_BACKING_BYTES) throw new Error("backing: the download is over 1 GB");
  let bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.subarray(0, 2).toString("latin1") === "PK") {
    const entries = readZip(bytes);
    const want = decodeURIComponent(part);
    const path = chooseTrack(entries.map((e) => e.path), want);
    if (path === undefined) throw new Error(`backing: which file? Name one after # in 반주: ${entries.map((e) => e.path).slice(0, 30).join(", ")}`);
    bytes = Buffer.from(entries.find((e) => e.path === path)!.data);
  }
  const format = formatOf(bytes);
  if (format === undefined || format === "image") throw new Error("backing: the address gave no sound file (a page or a login?)");
  const file = join(dir, `${song.id}.${format}`);
  await writeFile(file, bytes);
  return file;
}

async function lyricsFor(song: Song): Promise<LyricsItem[]> {
  const q = `${song.title.replace(/【.*?】/g, "")} ${song.artist}`;
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`https://lrclib.net/api/search?q=${encodeURIComponent(q)}`, { signal: AbortSignal.timeout(30_000), headers: { "user-agent": "rhobot karaoke" } }).catch(() => undefined);
    const got = res?.ok ? ((await res.json().catch(() => undefined)) as unknown) : undefined;
    if (Array.isArray(got)) return got as LyricsItem[];
    if (attempt === 3) throw new Error("lrclib did not answer");
    await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
  }
}

const ffmpeg = async (args: string[]): Promise<string> => {
  const bin = ffBinary("ffmpeg");
  if (bin === undefined) throw new Error("FFmpeg is not installed");
  return new Promise((resolve) => execFile(bin, ["-hide_banner", "-nostdin", ...args], { timeout: 600_000, maxBuffer: 20_000_000 }, (_e, _out, err) => resolve(String(err))));
};
/** The track as FFmpeg input: its demuxer is named and it may open no other file. */
const inputOf = async (file: string): Promise<string[]> => {
  const head = Buffer.alloc(16);
  const h = await open(file);
  await h.read(head, 0, 16, 0).finally(() => h.close());
  const format = formatOf(head);
  if (format === undefined || format === "image") throw new Error(`not a sound file this opens: ${file}`);
  return ["-protocol_whitelist", "file", "-f", format, "-i", file];
};
const made = (file: string, err: string) => {
  if (!existsSync(file)) throw new Error(`FFmpeg: ${err.trim().split("\n").slice(-3).join(" ")}`);
};

/** A small seeded generator (mulberry32): the same seed gives the same order. */
export function shuffled<T>(items: readonly T[], seed: number): T[] {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

const stamp = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

/** What goes under the video: chapters, then each song's original and backing with the credit its author asks for. */
export function descriptionOf(concept: string, songs: readonly { song: Song; at: number }[]): string {
  return [
    `보컬로이드 랜덤사비 노래방: ${concept}`, "",
    ...songs.map(({ song, at }) => `${stamp(at)} ${song.title} / ${song.artist}`), "",
    ...songs.flatMap(({ song }) => [`${song.title} / ${song.artist}`, `원곡 https://youtu.be/${song.id}`, ...(song.backing === undefined ? [] : [`반주 ${song.backing.split("#")[0]}`]), ...(song.credit === undefined ? [] : [song.credit]), ""]),
  ].join("\n");
}

export type KaraokeOptions = { concept: string; count?: number; seed?: number; only?: string[]; log?: (line: string) => void };
/** Where the songs' sound and lyrics come from and the video goes; the check gives its own. */
export type KaraokeSources = { backing: (song: Song) => Promise<string>; lyrics: (song: Song) => Promise<LyricsItem[]>; out: string };

export async function makeKaraoke(concepts: Concept[], o: KaraokeOptions, given: Partial<KaraokeSources> = {}) {
  const concept = concepts.find((c) => c.name === o.concept);
  if (concept === undefined) throw new Error(`no concept "${o.concept}": ${concepts.map((c) => c.name).join(", ")}`);
  const log = o.log ?? (() => {});
  const seed = o.seed ?? Math.floor(Math.random() * 1e6);
  const backing = given.backing ?? ((s: Song) => backingFile(s, join(karaokeDir(), "backing")));
  const lyrics = given.lyrics ?? lyricsFor;
  const missing = (o.only ?? []).filter((t) => !concept.songs.some((s) => s.title === t));
  if (missing.length > 0) throw new Error(`not in "${concept.name}": ${missing.join(", ")}`);
  const order = shuffled(concept.songs.filter((s) => o.only === undefined || o.only.includes(s.title)), seed);
  const skipped: { title: string; why: string }[] = [];
  const cuts: { song: Song; file: string; words: boolean; lengths: [number, number]; start: number; seconds: number; lines: Line[] }[] = [];
  for (const song of order) {
    if (cuts.length === (o.count ?? Infinity)) break;
    try {
      const file = await backing(song);
      const length = durationOf(await ffmpeg(await inputOf(file)));
      if (length === undefined) throw new Error("the backing's length could not be read");
      const found = pickLyrics(await lyrics(song), length);
      if (found === undefined) throw new Error(`no timed lyrics for a track of ${Math.round(length)}s`);
      const cut = chorusOf(song, found.lines);
      if (cut === undefined) throw new Error("the lyrics have no line in the chorus");
      if (cut.start + cut.seconds > length + 1) throw new Error("the chorus runs past the backing's end");
      cuts.push({ song, file, words: found.words, lengths: [length, found.seconds], ...cut });
      log(`준비 ${song.title}`);
    } catch (e) {
      skipped.push({ title: song.title, why: (e as Error).message });
      log(`건너뜀 ${song.title}: ${(e as Error).message}`);
    }
  }
  if (cuts.length === 0) throw new Error(`no song could be used: ${skipped.map((s) => `${s.title} (${s.why})`).join("; ")}`);

  const work = await mkdtemp(join(tmpdir(), "karaoke-"));
  try {
    let at = 0;
    const songs: { song: Song; at: number }[] = [];
    for (const [i, c] of cuts.entries()) {
      const project = join(work, `p${i}`);
      await mkdir(project);
      await writeFile(join(project, "index.html"), clipHtml({ concept: concept.name, song: c.song, index: i, total: cuts.length, start: c.start, seconds: c.seconds, lines: c.lines }));
      const render = JSON.parse(await videoRender({ project })) as { ok: boolean; path?: string; stage?: string; report?: string; error?: string };
      if (!render.ok || render.path === undefined) throw new Error(`${c.song.title}: ${render.stage} failed: ${render.error ?? render.report ?? ""}`);
      await copyFile(render.path, join(work, `${i}.mp4`));
      const wav = join(work, `${i}.wav`);
      made(wav, await ffmpeg(["-ss", String(c.start), ...(await inputOf(c.file)), "-vn", "-af", `atrim=0:${c.seconds},loudnorm=I=-14:TP=-1.5,afade=t=in:d=0.4,afade=t=out:st=${n2(c.seconds - 0.7)}:d=0.7,apad,atrim=0:${c.seconds}`, "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le", wav]));
      songs.push({ song: c.song, at });
      at += c.seconds;
      log(`${i + 1}/${cuts.length} ${c.song.title}`);
    }
    for (const kind of ["mp4", "wav"]) await writeFile(join(work, `${kind}.txt`), cuts.map((_, i) => `file '${i}.${kind}'`).join("\n"));
    const out = join(given.out ?? join(karaokeDir(), "out"), `${concept.name.replace(/[/\\:]/g, "-")}-${seed}`);
    await rm(out, { recursive: true, force: true });
    await mkdir(out, { recursive: true });
    const video = join(out, "video.mp4");
    made(video, await ffmpeg(["-f", "concat", "-i", join(work, "mp4.txt"), "-f", "concat", "-i", join(work, "wav.txt"), "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-c:a", "aac", "-b:a", "320k", "-movflags", "+faststart", video]));
    await writeFile(join(out, "description.txt"), descriptionOf(concept.name, songs));
    const seconds = durationOf(await ffmpeg(["-i", video]));
    if (seconds === undefined || Math.abs(seconds - at) > 0.5) throw new Error(`the joined video is ${seconds}s long, not ${n2(at)}s`);
    return { video, description: join(out, "description.txt"), seconds: n2(at), fps: FPS, seed, songs: cuts.map((c, i) => ({ title: c.song.title, at: n2(songs[i]!.at), timing: c.words ? "word" : "line", backing_seconds: n2(c.lengths[0]), lyrics_seconds: c.lengths[1] })), skipped };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** The songs of a memory note, by its path in the shared memory. */
export async function songsOfNote(path: string): Promise<Concept[]> {
  const root = join(defaultPaths().dataDir, "memory");
  const file = resolve(root, path);
  const inside = relative(root, file);
  if (inside.startsWith("..") || isAbsolute(inside) || !file.endsWith(".md")) throw new Error(`not a memory note: ${path}`);
  return parseSongs(await readFile(file, "utf8"));
}
