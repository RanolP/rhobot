import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { MemoryConcept, OkfMemory } from "../memory/okf.ts";

/** One line of a playlist. set: the line's own id (a video can stand twice). playable false: private or deleted, title and channel unknown. */
export type Row = { set: string; id: string; title: string; channel: string; seconds: number; playable: boolean };

/** The user's YouTube playlists, as their logged-in browser sees them (src/music/youtube.ts). */
export type Playlists = {
  read(list: string): Promise<Row[]>;
  remove(list: string, sets: string[]): Promise<void>;
  /** A new private playlist; returns its id. */
  create(title: string, videoIds: string[]): Promise<string>;
};

const FOLDER = "personal/taste/music/";
const backupFile = (memory: OkfMemory, list: string) => join(memory.root, FOLDER, "backup", `${list}.jsonl`);

type Song = { path: string; state: string | undefined };

/** The library's songs by YouTube video id. The front matter is read as text: a note brought in from elsewhere has its providers over several lines. */
function songs(memory: OkfMemory): Map<string, Song> {
  const out = new Map<string, Song>();
  for (const { path, type } of memory.list(FOLDER)) {
    if (type !== "music") continue;
    const song = { path, state: undefined as string | undefined };
    const head = /^---\n([\s\S]*?)\n---/.exec(memory.read(path))?.[1] ?? "";
    song.state = /^state: *["']?(\w+)/m.exec(head)?.[1];
    for (const m of head.matchAll(/\byoutube["']?: *["']?([\w-]{11})(?![\w-])/g)) if (!out.has(m[1]!)) out.set(m[1]!, song);
  }
  return out;
}

/** Without the Hangul fillers, which show as nothing yet count as letters: some titles are only those. */
const seen = (title: string) => title.replace(/[\u115f\u1160\u3164\uffa0]/g, "").trim();

/** A file name from a title; empty when the title has no letter. */
export function slug(title: string): string {
  const words = seen(title).normalize("NFC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-");
  return [...words].slice(0, 50).join("").replace(/^-+|-+$/g, "");
}

const clock = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
export const line = (r: Row) => `${seen(r.title) || "(제목 없음)"}— ${r.channel} (${clock(r.seconds)}, ${r.id})`;

function backedUp(file: string): Set<string> {
  if (!existsSync(file)) return new Set();
  return new Set(readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => (JSON.parse(l) as Row).set));
}

/**
 * Takes a playlist's songs into the library as songs the user listens to (state active). Every line not yet in the
 * playlist's backup is added there first, in the playlist's order: once lines are removed from YouTube it is the only copy.
 * A song already there keeps its note, only seeded becomes active (done and dropped are the user's own word).
 * refuse: throws on text the memory must not hold; that song is left out and reported.
 */
export async function importPlaylist(memory: OkfMemory, playlists: Playlists, list: string, skip: ReadonlySet<string>, refuse: (path: string, concept: MemoryConcept, body: string) => void, now = new Date()) {
  const rows = await playlists.read(list);
  const file = backupFile(memory, list);
  const kept = backedUp(file);
  const fresh = rows.flatMap((r, at) => (kept.has(r.set) ? [] : [JSON.stringify({ ...r, at, read: now.toISOString() })]));
  if (fresh.length > 0) {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${fresh.join("\n")}\n`);
  }
  const have = songs(memory);
  const added: Row[] = [];
  const refused: string[] = [];
  let activated = 0;
  let already = 0;
  let n = 0;
  for (const r of rows) {
    // Thousands of small writes in a row would hold up every other thread.
    if (++n % 100 === 0) await new Promise((go) => setImmediate(go));
    if (!r.playable || skip.has(r.id)) continue;
    const song = have.get(r.id);
    if (song !== undefined) {
      if (song.state === undefined || song.state === "seeded") {
        memory.setFields(song.path, { state: "active" }, now);
        song.state = "active";
        activated++;
      } else already++;
      continue;
    }
    const title = seen(r.title) === "" ? r.id : r.title;
    const name = slug(r.title);
    let path = `${FOLDER}${name === "" || name === "index" ? r.id : name}.md`;
    if (memory.concept(path) !== undefined) path = `${FOLDER}${name}-${r.id}.md`;
    const concept: MemoryConcept = { type: "music", title, tags: ["music"], basis: "observed", source: `YouTube playlist ${list}` };
    const text = `# ${title}\n\n채널: ${r.channel}. 길이 ${clock(r.seconds)}. https://www.youtube.com/watch?v=${r.id}`;
    try {
      refuse(path, concept, text);
    } catch (error) {
      refused.push(`${line(r)}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    memory.write(path, concept, text, now, { aliases: [], state: "active", providers: [{ youtube: r.id }], relations: [] });
    have.set(r.id, { path, state: "active" });
    added.push(r);
  }
  return { rows: rows.length, unavailable: rows.filter((r) => !r.playable).length, added, activated, already, refused };
}

/**
 * Takes lines off a playlist, only those whose song is on disk as a listened one and whose line is in the backup. The
 * playlist is read again afterwards: what YouTube answered is not what counts, but that these lines are gone and no other.
 */
export async function emptyPlaylist(memory: OkfMemory, playlists: Playlists, list: string, limit: number, settle = 5000) {
  const before = await playlists.read(list);
  const have = songs(memory);
  const kept = backedUp(backupFile(memory, list));
  const safe = before.filter((r) => r.playable && have.get(r.id)?.state === "active" && kept.has(r.set));
  const go = safe.slice(0, limit);
  if (go.length === 0) return { removed: [], left: before.length, more: 0, stillThere: 0, lostOthers: [] };
  let failed: string | undefined;
  await playlists.remove(list, go.map((r) => r.set)).catch((error: unknown) => { failed = error instanceof Error ? error.message : String(error); });
  const asked = new Set(go.map((r) => r.set));
  const look = async () => {
    const after = await playlists.read(list);
    const now = new Set(after.map((r) => r.set));
    return {
      removed: go.filter((r) => !now.has(r.set)),
      left: after.length,
      stillThere: go.filter((r) => now.has(r.set)).length,
      lostOthers: before.filter((r) => !asked.has(r.set) && !now.has(r.set)),
    };
  };
  let seen = await look();
  // Read right after a removal, some pages still come from before it: lines look kept and as many others look gone.
  if (seen.stillThere > 0 || seen.lostOthers.length > 0) {
    await new Promise((go) => setTimeout(go, settle));
    seen = await look();
  }
  return { ...seen, more: safe.length - go.length, ...(failed === undefined ? {} : { failed }) };
}

/** A new private playlist from library songs, each named by its note's path or its video id. */
export async function createMix(memory: OkfMemory, playlists: Playlists, title: string, picks: string[]) {
  const have = songs(memory);
  const byPath = new Map([...have].map(([id, s]) => [s.path, id]));
  const ids = picks.map((p) => (have.has(p) ? p : byPath.get(p)));
  const unknown = picks.filter((_, i) => ids[i] === undefined);
  if (unknown.length > 0) throw new Error(`not songs of the library: ${unknown.join(", ")}`);
  const want = [...new Set(ids as string[])];
  const list = await playlists.create(title, want);
  const rows = await playlists.read(list);
  const got = new Set(rows.map((r) => r.id));
  return { url: `https://music.youtube.com/playlist?list=${list}`, rows, missing: want.filter((id) => !got.has(id)) };
}
