/**
 * The notes of a tuning file (조교 파일): what a voice synthesizer was given to sing a song, each note with its time and its kana or romaji.
 * Reads UTAU's UST, OpenUtau's USTX, VOCALOID's VSQ, VSQX and VPR, and Synthesizer V's SVP, alone or in a zip. karaoke-lyrics.py lays the lyrics on them.
 */
import { readZip } from "../mcp/drive-unzip.ts";

/** Start and end in seconds of the file's own time, the lyric as written, and the MIDI note number. */
export type Note = [number, number, string, number];
/** Ticks in a quarter note, in all formats but SVP. */
const QUARTER = 480;

/** Ticks to seconds over the tempo changes. */
function clock(tempos: { tick: number; bpm: number }[]): (tick: number) => number {
  const marks = [...tempos].filter((t) => t.bpm > 0).sort((a, b) => a.tick - b.tick);
  if (marks.length === 0) throw new Error("the tuning file has no tempo");
  return (tick) => {
    let at = 0;
    for (const [i, m] of marks.entries()) {
      const from = i === 0 ? 0 : m.tick;
      if (i > 0 && from >= tick) break;
      at += ((Math.min(tick, marks[i + 1]?.tick ?? Infinity) - from) * 60) / (m.bpm * QUARTER);
    }
    return at;
  };
}

const decode = (bytes: Uint8Array): string => {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("shift_jis").decode(bytes);
  }
};

function ust(text: string): Note[][] {
  const tempos: { tick: number; bpm: number }[] = [];
  const raw: Note[] = [];
  let tick = 0;
  for (const block of text.split(/^(?=\[#)/m)) {
    const field = (name: string) => new RegExp(`^${name}=(.*?)\\s*$`, "m").exec(block)?.[1];
    const bpm = Number(field("Tempo")?.replace(",", "."));
    if (bpm > 0) tempos.push({ tick, bpm });
    if (!/^\[#\d+\]/.test(block)) continue;
    const length = Number(field("Length") ?? 0);
    raw.push([tick, tick + length, field("Lyric") ?? "", Number(field("NoteNum") ?? 60)]);
    tick += length;
  }
  const at = clock(tempos);
  return [raw.map(([a, b, lyric, pitch]) => [at(a), at(b), lyric, pitch])];
}

/** The part of USTX's YAML that is needed, in the fixed order OpenUtau writes it. */
function ustx(text: string): Note[][] {
  const listed = /^tempos:\s*\n((?:[ -].*\n)+)/m.exec(text)?.[1] ?? "";
  const tempos = [...listed.matchAll(/position: (\d+)\s+bpm: ([\d.]+)/g)].map((m) => ({ tick: Number(m[1]), bpm: Number(m[2]) }));
  const at = clock(tempos.length > 0 ? tempos : [{ tick: 0, bpm: Number(/^bpm: ([\d.]+)/m.exec(text)?.[1]) }]);
  const tracks = new Map<string, Note[]>();
  const parts = text.split(/^\s*(?:- )?notes:/m);
  for (const [i, part] of parts.entries()) {
    const head = [...(parts[i - 1] ?? "").matchAll(/track_no: (\d+)\s+position: (\d+)/g)].at(-1);
    if (head === undefined) continue;
    const from = Number(head[2]);
    const notes = [...part.matchAll(/position: (\d+)\s+duration: (\d+)\s+tone: (\d+)\s+lyric: (.*)/g)].map((m): Note => [at(from + Number(m[1])), at(from + Number(m[1]) + Number(m[2])), m[4]!.trim().replace(/^(['"])(.*)\1$/, "$2"), Number(m[3])]);
    tracks.set(head[1]!, [...(tracks.get(head[1]!) ?? []), ...notes]);
  }
  return [...tracks.values()];
}

type Vpr = { masterTrack: { tempo: { events: { pos: number; value: number }[] } }; tracks: { parts?: { pos: number; notes?: { pos: number; duration: number; number: number; lyric: string }[] }[] }[] };
function vpr(json: string): Note[][] {
  const song = JSON.parse(json) as Vpr;
  const at = clock(song.masterTrack.tempo.events.map((e) => ({ tick: e.pos, bpm: e.value / 100 })));
  return song.tracks.map((t) => (t.parts ?? []).flatMap((p) => (p.notes ?? []).map((n): Note => [at(p.pos + n.pos), at(p.pos + n.pos + n.duration), n.lyric, n.number])));
}

type SvpGroup = { uuid: string; notes: { onset: number; duration: number; pitch: number; lyrics: string }[] };
type SvpRef = { groupID: string; blickOffset: number; pitchOffset?: number; isInstrumental?: boolean };
type Svp = { time: { tempo: { position: number; bpm: number }[] }; library?: SvpGroup[]; tracks: { mainGroup: SvpGroup; mainRef: SvpRef; groups?: SvpRef[] }[] };
/** Synthesizer V counts in blicks. A track holds its own notes and groups of the library, each laid somewhere. */
function svp(json: string): Note[][] {
  const song = JSON.parse(json) as Svp;
  const ticks = (blicks: number) => (blicks * QUARTER) / 705_600_000;
  const at = clock(song.time.tempo.map((t) => ({ tick: ticks(t.position), bpm: t.bpm })));
  return song.tracks.map((t) =>
    [t.mainRef, ...(t.groups ?? [])].filter((r) => !r.isInstrumental).flatMap((r, i) => {
      const group = i === 0 ? t.mainGroup : song.library?.find((g) => g.uuid === r.groupID);
      return (group?.notes ?? []).map((n): Note => [at(ticks(r.blickOffset + n.onset)), at(ticks(r.blickOffset + n.onset + n.duration)), n.lyrics, n.pitch + (r.pitchOffset ?? 0)]);
    }));
}

/** VOCALOID 3 and 4's XML, whose elements 4 gave shorter names. */
function vsqx(xml: string): Note[][] {
  const at = clock([...xml.matchAll(/<tempo>\s*<(?:posTick|t)>(\d+)<\/\w+>\s*<(?:bpm|v)>(\d+)</g)].map((m) => ({ tick: Number(m[1]), bpm: Number(m[2]) / 100 })));
  const field = (block: string, names: string) => new RegExp(`<(?:${names})>(?:<!\\[CDATA\\[)?(.*?)(?:\\]\\]>)?</`).exec(block)?.[1] ?? "";
  return xml.split("<vsTrack>").slice(1).map((track) => track.split(/<(?:musicalPart|vsPart)>/).slice(1).flatMap((part) => {
    const from = Number(field(part, "posTick|t"));
    return [...part.matchAll(/<note\b[^>]*>(.*?)<\/note>/gs)].map(([, n = ""]): Note => {
      const start = from + Number(field(n, "posTick|t"));
      return [at(start), at(start + Number(field(n, "durTick|dur"))), field(n, "lyric|y"), Number(field(n, "noteNum|n"))];
    });
  }));
}

/** VOCALOID 2's VSQ: a MIDI file whose tracks hold their notes as INI text, cut into text events of `DM:0000:` and a piece. */
function vsq(bytes: Buffer): Note[][] {
  const tempos: { tick: number; bpm: number }[] = [];
  const texts: string[] = [];
  for (let p = 8 + bytes.readUInt32BE(4); p + 8 <= bytes.length; ) {
    const end = Math.min(bytes.length, p + 8 + bytes.readUInt32BE(p + 4));
    const pieces: Buffer[] = [];
    let [tick, status] = [0, 0];
    p += 8;
    const number = () => {
      let n = 0;
      for (let more = true; more && p < end; p++) [n, more] = [n * 128 + (bytes[p]! & 0x7f), bytes[p]! > 0x7f];
      return n;
    };
    while (p < end) {
      tick += number();
      if (bytes[p]! > 0x7f) status = bytes[p++]!;
      if (status < 0xf0) {
        p += status >= 0xc0 && status < 0xe0 ? 1 : 2;
        continue;
      }
      const type = status === 0xff ? bytes[p++] : undefined;
      const size = number();
      const data = bytes.subarray(p, p + size);
      p += size;
      if (type === 0x51) tempos.push({ tick, bpm: 60_000_000 / data.readUIntBE(0, 3) });
      if (type === 0x01) pieces.push(data.subarray(data.indexOf(":", 3) + 1));
    }
    p = end;
    // A piece may end inside a character: they are joined before they are read.
    texts.push(decode(Buffer.concat(pieces)));
  }
  const at = clock(tempos);
  return texts.map((text) => {
    const parts = new Map(text.split(/^(?=\[)/m).map((s) => [/^\[(.+?)\]/.exec(s)?.[1] ?? "", s]));
    return [...(parts.get("EventList") ?? "").matchAll(/^(\d+)=(.+?)\s*$/gm)].flatMap(([, tick, ids]) => ids!.split(",").flatMap((id): Note[] => {
      const own = parts.get(id) ?? "";
      const field = (name: string) => new RegExp(`^${name}=(.*?)\\s*$`, "m").exec(own)?.[1] ?? "";
      if (field("Type") !== "Anote") return [];
      const lyric = /^L0="?(.*?)"?,/m.exec(parts.get(field("LyricHandle")) ?? "")?.[1] ?? "";
      return [[at(Number(tick)), at(Number(tick) + Number(field("Length"))), lyric, Number(field("Note#"))]];
    }));
  });
}

/**
 * The notes of every voice in a tuning file. want: part of the file's name, when a zip holds several; then 목소리<n> for its nth voice alone,
 * and with it, as in 목소리4-1.69초, how much later that voice runs than the song's first tuning file does (files by different hands start at different times).
 */
export function readScore(bytes: Buffer, want = ""): Note[][] {
  const one = /^(.*)목소리(\d+)(?:([+-]\d+(?:\.\d+)?)초)?$/.exec(want);
  if (one !== null) {
    const voices = readScore(bytes, one[1]);
    const voice = voices[Number(one[2]) - 1];
    if (voice === undefined) throw new Error(`the tuning file has ${voices.length} voices, not 목소리${one[2]}`);
    const by = Number(one[3] ?? 0);
    return [voice.map(([a, b, lyric, pitch]): Note => [a + by, b + by, lyric, pitch])];
  }
  if (bytes.subarray(0, 2).toString("latin1") === "PK") {
    const entries = readZip(bytes, "shift_jis");
    const sequence = entries.find((e) => e.path === "Project/sequence.json");
    if (sequence !== undefined) return readScore(Buffer.from(sequence.data));
    const scores = entries.filter((e) => /\.(ustx?|vpr|svp|vsqx?)$/i.test(e.path) && e.path.includes(want));
    if (scores.length !== 1) throw new Error(`which tuning file? Name one after # in 조교: ${entries.map((e) => e.path).slice(0, 30).join(", ")}`);
    return readScore(Buffer.from(scores[0]!.data));
  }
  const midi = bytes.subarray(0, 4).toString("latin1") === "MThd";
  const text = midi ? "" : decode(bytes).replace(/\0+$/, "").replaceAll("\r\n", "\n");
  const tracks = midi ? vsq(bytes) : /<vsq[34]\b/.test(text) ? vsqx(text) : text.startsWith("{") && text.includes('"blickOffset"') ? svp(text) : text.includes("[#SETTING]") ? ust(text) : /^voice_parts:/m.test(text) ? ustx(text) : text.startsWith("{") && text.includes("masterTrack") ? vpr(text) : undefined;
  if (tracks === undefined) throw new Error("the tuning file is not UST, USTX, VSQ, VSQX, VPR or SVP (a page or a login?)");
  const sung = tracks.map((t) => t.filter((n) => n[1] > n[0] && !/^[Rr]?$/.test(n[2])).sort((a, b) => a[0] - b[0])).filter((t) => t.length > 0);
  if (sung.length === 0) throw new Error("the tuning file has no notes");
  return sung;
}
