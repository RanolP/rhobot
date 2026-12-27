import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join, relative, resolve, sep } from "node:path";
import { inPersonalFolder } from "../threads/guest.ts";

/** The concept fields this memory writes: OKF v0.1 frontmatter (type is the only required field, the rest optional). when: a to-do's time (src/todo/when.ts). */
export type MemoryConcept = { type: string; title?: string; description?: string; tags?: string[]; when?: string; basis?: MemoryBasis; source?: string };

/**
 * How a concept's claim is known (provenance label, after Ask-Forget-Repair arXiv 2611.36401: showing where a memory came
 * from cuts acting on stale or wrong memory): observed (rhobot saw it in a tool result or file), told (the user said it),
 * inferred (rhobot's own guess or summary).
 */
export const MEMORY_BASES = ["observed", "told", "inferred"] as const;
export type MemoryBasis = (typeof MEMORY_BASES)[number];

/** tokens: rough cost of reading the whole concept (UTF-8 bytes / 4), shown so the reader can weigh which hits to open (claude-mem's progressive disclosure: show what exists and what it costs). */
/**
 * matched: query words the concept holds, of all ("2/3" is a near match, not an answer). lines: the one or two lines holding
 * the most query words, with their line numbers, so a hit can be judged without opening the whole concept (ReMe's
 * path:line results, deja-vu's stated match quality): most searches ended with no concept opened.
 * edited: when it was last written and how long ago, so an old claim is checked before it is acted on (Letta Code #6391).
 */
export type MemoryHit = MemoryConcept & { path: string; edited?: string; tokens: number; matched: string; lines: { line: number; text: string }[] };

/** key: the file as it was when read. head, body: lower case, as words are looked for. */
type SearchedConcept = { path: string; key: string; text: string; tokens: number; head: string; body: string };

/** A concept's last write as "2026-12-15 (7d ago)" (Asia/Seoul calendar days); nothing when its timestamp is missing or broken. */
export function editedAge(text: string, now: Date): { edited?: string } {
  const at = Date.parse(String(fields(text)["timestamp"]));
  if (Number.isNaN(at)) return {};
  const day = (ms: number) => Math.floor((ms + 9 * 3_600_000) / 86_400_000);
  const days = day(now.getTime()) - day(at);
  return { edited: `${new Date(day(at) * 86_400_000).toISOString().slice(0, 10)} (${days <= 0 ? "today" : `${days}d ago`})` };
}

/** The lines of text holding the most query words (ties: earlier first), cut to about 200 chars around the first match. */
export function matchLines(text: string, words: string[], max = 2): { line: number; text: string }[] {
  const scored: { line: number; text: string; n: number; at: number }[] = [];
  text.split("\n").forEach((raw, i) => {
    const lower = raw.toLowerCase();
    const hits = words.map((w) => lower.indexOf(w)).filter((at) => at !== -1);
    if (hits.length > 0) scored.push({ line: i + 1, text: raw, n: hits.length, at: Math.min(...hits) });
  });
  scored.sort((a, b) => b.n - a.n || a.line - b.line);
  return scored.slice(0, max).sort((a, b) => a.line - b.line).map(({ line, text: t, at }) => ({ line, text: cut(t, at) }));
}

/** text cut to about 200 chars around the position at. */
function cut(text: string, at: number): string {
  const chars = [...text.trim()];
  if (chars.length <= 200) return chars.join("");
  const start = Math.max(0, Math.min(at - 60, chars.length - 200));
  return (start > 0 ? "…" : "") + chars.slice(start, start + 200).join("") + (start + 200 < chars.length ? "…" : "");
}

/**
 * What a hit shows of its concept. The lines come from the body when it holds a query word: the title and description are
 * in the hit already, and showing them again took two of five lines. A long source or description is cut around its first
 * query word: some list every origin of a wiki in thousands of chars.
 */
function shown(text: string, words: string[]): MemoryConcept & Pick<MemoryHit, "lines"> {
  const front = frontmatter(text);
  const near = (value: string) => {
    const lower = value.toLowerCase();
    const hits = words.map((w) => lower.indexOf(w)).filter((at) => at !== -1);
    return cut(value, hits.length === 0 ? 0 : Math.min(...hits));
  };
  const end = text.startsWith("---") ? text.indexOf("\n---", 3) : -1;
  const headLines = end === -1 ? 0 : text.slice(0, end + 1).split("\n").length;
  const inBody = matchLines(text.split("\n").slice(headLines).join("\n"), words).map((l) => ({ ...l, line: l.line + headLines }));
  return {
    ...front,
    ...(front.description === undefined ? {} : { description: near(front.description) }),
    ...(front.source === undefined ? {} : { source: near(front.source) }),
    lines: inBody.length > 0 ? inBody : matchLines(text, words),
  };
}

/**
 * The shared memory, kept as an OKF bundle (github.com/open-knowledge-format): one markdown file per concept, with YAML
 * frontmatter. Every thread reads and writes the same directory, so a concept written in one thread is found from another.
 * Paths are relative to the bundle root and may not leave it.
 */
export class OkfMemory {
  readonly #root: string;

  constructor(root: string) {
    this.#root = resolve(root);
    mkdirSync(this.#root, { recursive: true });
  }

  /** The bundle's directory (absolute). */
  get root(): string {
    return this.#root;
  }

  #file(ref: string): string {
    return resolve(this.#root, this.current(ref));
  }

  /** The file a path names as written, whatever was moved. */
  #plain(path: string): string {
    const full = resolve(this.#root, path);
    if (!full.startsWith(this.#root + sep) || !full.endsWith(".md")) throw new Error(`memory path must be a .md file inside the memory: ${path}`);
    return full;
  }

  /**
   * Where a concept is now. It is known by its uuid (frontmatter), which it keeps wherever it is moved; its path is only its
   * place. A path it had before (moved_from) still leads to it, since schedules, agenda items and running threads hold old
   * paths no relinking reaches, and a new note named into a moved folder joins it there. A file at the path itself wins.
   */
  current(ref: string): string {
    if (UUID.test(ref)) {
      const uuid = ref.toLowerCase();
      const at = (fresh: boolean): string | undefined => {
        const path = this.#index(fresh).ids.get(uuid);
        return path !== undefined && existsSync(join(this.#root, path)) && fields(readFileSync(join(this.#root, path), "utf8"))["uuid"] === uuid ? path : undefined;
      };
      const path = at(false) ?? at(true);
      if (path === undefined) throw new Error(`no memory concept with uuid ${ref}`);
      return path;
    }
    // A uuid's first group, as ids are written short elsewhere: good while it names one concept.
    if (/^[0-9a-f]{8}$/i.test(ref)) {
      const like = (fresh: boolean) => [...this.#index(fresh).ids.keys()].filter((id) => id.startsWith(`${ref.toLowerCase()}-`));
      const found = like(false).length > 0 ? like(false) : like(true);
      if (found.length !== 1) throw new Error(found.length === 0 ? `no memory concept with uuid ${ref}…` : `${found.length} memory concepts have a uuid starting with ${ref}: give it whole`);
      return this.current(found[0]!);
    }
    const full = this.#plain(ref);
    const path = relative(this.#root, full);
    if (existsSync(full)) return path;
    const moved = this.#index().moved.get(path);
    if (moved !== undefined && existsSync(join(this.#root, moved))) return moved;
    const forward = this.#forward(path);
    return forward === undefined ? path : this.current(forward);
  }

  /** A path inside a folder that was moved whole and is empty now, at the folder's new place. */
  #forward(path: string): string | undefined {
    for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) {
      const dir = path.slice(0, i + 1);
      const to = this.#index().moved.get(dir);
      const full = join(this.#root, dir);
      if (to !== undefined && !(existsSync(full) && this.#all(full).length > 0)) return to + path.slice(dir.length);
    }
    return undefined;
  }

  #known: { ids: Map<string, string>; moved: Map<string, string> } | undefined;

  /** Every concept's place by uuid and by the places it had. A folder's old name is kept by its index.md. */
  #index(fresh = false): { ids: Map<string, string>; moved: Map<string, string> } {
    if (this.#known !== undefined && !fresh) return this.#known;
    const ids = new Map<string, string>();
    const moved = new Map<string, string>();
    for (const path of this.#all()) {
      const f = fields(readFileSync(join(this.#root, path), "utf8"));
      if (typeof f["uuid"] === "string" && !ids.has(f["uuid"])) ids.set(f["uuid"], path);
      for (const old of movedFrom(f)) {
        if (!old.endsWith("/")) moved.set(old, path);
        else if (path.endsWith("/index.md")) moved.set(old, path.slice(0, -"index.md".length));
      }
    }
    return (this.#known = { ids, moved });
  }

  /** Gives a uuid to every concept that has none (written before uuids, or by hand); returns how many. Blocks and skills go by name. */
  assignIds(): number {
    const seen = new Set<string>();
    let given = 0;
    for (const path of this.#all()) {
      if (isBlockPath(path) || isSkillPath(path)) continue;
      const file = join(this.#root, path);
      const text = readFileSync(file, "utf8");
      const uuid = fields(text)["uuid"];
      // A copied file carries its original's uuid: the second one gets its own.
      if (typeof uuid === "string" && UUID.test(uuid) && !seen.has(uuid)) {
        seen.add(uuid);
        continue;
      }
      writeFileSync(`${file}.tmp`, withFields(text, { uuid: randomUUID() }));
      renameSync(`${file}.tmp`, file);
      given++;
    }
    this.#known = undefined;
    return given;
  }

  /** Every concept file path, relative to the bundle root, in a stable order. */
  #all(dir = this.#root, out: string[] = []): string[] {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      // A dot folder (.git of a linked memory repo) holds no concepts.
      if (statSync(full).isDirectory()) {
        if (!name.startsWith(".")) this.#all(full, out);
      }
      else if (name.endsWith(".md")) out.push(relative(this.#root, full));
    }
    return out;
  }

  #read = new Map<string, SearchedConcept>();

  /**
   * A concept as search reads it, read again only when its file changed: reading every file for each search held rhobot's one
   * thread for over half a second. The file's change time moves even when a sync sets its modification time back.
   */
  #searched(path: string): SearchedConcept {
    const file = join(this.#root, path);
    const { mtimeMs, ctimeMs, size, ino } = statSync(file);
    const key = `${mtimeMs}:${ctimeMs}:${size}:${ino}`;
    const had = this.#read.get(path);
    if (had?.key === key) return had;
    const raw = readFileSync(file, "utf8");
    // A short word ("3d") would match a uuid by chance.
    const text = raw.replace(/^uuid: .*$/m, "uuid:");
    const lower = text.toLowerCase();
    const end = lower.startsWith("---") ? lower.indexOf("\n---", 3) : -1;
    const doc = { path, key, text, tokens: Math.ceil(Buffer.byteLength(raw, "utf8") / 4), head: path.toLowerCase() + "\n" + (end === -1 ? "" : lower.slice(0, end)), body: end === -1 ? lower : lower.slice(end + 4) };
    this.#read.set(path, doc);
    return doc;
  }

  /** Reads every concept ahead of the first search, letting other work in between files: right after a start that search took seconds. */
  async warm(): Promise<void> {
    for (const path of this.#all()) {
      if (existsSync(join(this.#root, path))) this.#searched(path);
      await new Promise((next) => setImmediate(next));
    }
  }

  /**
   * Concepts ranked by how well they match the query words (case-insensitive substrings). Concepts holding every word
   * come first, as before; concepts holding only some follow instead of vanishing, so one stray or misspelt word no longer
   * turns a search into nothing. Within a coverage level, a word counts more when it is rare across the bundle (idf) and
   * when it sits in the path or frontmatter (title, description, tags) rather than only the body (after Hindsight's
   * keyword channel, arXiv 2512.12818: rank, not a fixed first-N in file order).
   */
  search(query: string, limit = 20, track?: AccessTrack): MemoryHit[] {
    const words = [...new Set(query.toLowerCase().split(/\s+/).filter((w) => w !== ""))];
    if (words.length === 0) throw new Error("memory search needs a query");
    const docs = this.#all().map((path) => this.#searched(path));
    // Only the concepts still there are kept.
    this.#read = new Map(docs.map((d) => [d.path, d]));
    const df = words.map((w) => docs.filter((d) => d.head.includes(w) || d.body.includes(w)).length);
    const scored: { doc: (typeof docs)[number]; covered: number; score: number }[] = [];
    for (const doc of docs) {
      let covered = 0;
      let score = 0;
      words.forEach((w, i) => {
        const inHead = doc.head.includes(w);
        const inBody = occurrences(doc.body, w);
        if (!inHead && inBody === 0) return;
        covered++;
        score += Math.log(1 + docs.length / (df[i] ?? 1)) * ((inHead ? 2 : 0) + Math.log1p(inBody));
      });
      if (covered > 0) scored.push({ doc, covered, score });
    }
    scored.sort((a, b) => b.covered - a.covered || b.score - a.score || a.doc.path.localeCompare(b.doc.path));
    const top = scored.slice(0, limit);
    // The ranking experiment's data (src/memory/rank-eval.ts): each agent search with every hit's coverage, score and
    // write time, so other rankers can re-order the same candidates offline.
    if (track) this.#access({ kind: "search", query, ...track, hits: top.map(({ doc, covered, score }) => ({ path: doc.path, covered, score: Math.round(score * 1000) / 1000, ...(typeof fields(doc.text)["timestamp"] === "string" ? { ts: fields(doc.text)["timestamp"] } : {}) })) });
    const now = new Date();
    return top.map(({ doc, covered }) => {
      const { lines, ...front } = shown(doc.text, words);
      return { path: doc.path, ...front, ...editedAge(doc.text, now), tokens: doc.tokens, matched: `${covered}/${words.length}`, lines };
    });
  }

  /**
   * Every concept under a folder (prefix ending in "/", e.g. news/2026-12-12/), in path order, with its frontmatter and
   * cost: a sweep over a folder (re-check every note of a day) cannot rely on word search, which misses notes worded
   * differently.
   */
  list(prefix: string): (MemoryConcept & { path: string; edited?: string; tokens: number })[] {
    const dir = prefix.replace(/^\/+/, "");
    if (!dir.endsWith("/")) throw new Error(`memory list needs a folder ending in "/": ${prefix}`);
    const full = resolve(this.#root, dir);
    if (full !== this.#root && !full.startsWith(this.#root + sep)) throw new Error(`memory folder must be inside the memory: ${prefix}`);
    const paths = existsSync(full) && statSync(full).isDirectory() ? this.#all(full) : [];
    if (paths.length === 0) {
      const to = this.#forward(`${relative(this.#root, full)}/`);
      return to === undefined ? [] : this.list(to);
    }
    return paths.map((path) => {
      const text = readFileSync(join(this.#root, path), "utf8");
      return { path, ...frontmatter(text), ...editedAge(text, new Date()), tokens: Math.ceil(Buffer.byteLength(text, "utf8") / 4) };
    });
  }

  /** The full text of one concept file (frontmatter and body), as stored. track: log the read as an agent's open (rank-eval's label). */
  read(path: string, track?: AccessTrack): string {
    const at = this.current(path);
    const text = readFileSync(join(this.#root, at), "utf8");
    if (track) this.#access({ kind: "read", path: at, ...track });
    return text;
  }

  /**
   * Part of a concept, as whole numbered lines: those within radius of line around (a search hit's line), or the limit
   * lines holding the most query words with radius lines beside each. A topic wiki runs to tens of thousands of tokens,
   * and a search hit or a patch needs a few lines of it.
   */
  readLines(path: string, pick: { around?: number; query?: string; radius?: number; limit?: number }, track?: AccessTrack): string {
    const lines = this.read(path, track).split("\n");
    const words = [...new Set((pick.query ?? "").toLowerCase().split(/\s+/).filter((w) => w !== ""))];
    if (pick.around === undefined && words.length === 0) throw new Error("reading part of a concept needs around (a line number) or query");
    if (pick.around !== undefined && !(Number.isInteger(pick.around) && pick.around >= 1 && pick.around <= lines.length)) throw new Error(`with path, around is a line number of the concept (1-${lines.length})`);
    const centers = pick.around !== undefined ? [pick.around] : matchLines(lines.join("\n"), words, Math.max(1, pick.limit ?? 10)).map((l) => l.line);
    const radius = Math.max(0, pick.radius ?? (pick.around === undefined ? 0 : 5));
    const shown = lines.map((text, i) => ({ n: i + 1, text })).filter(({ n }) => centers.some((c) => Math.abs(c - n) <= radius));
    const head = `[part of ${this.current(path)}: ${shown.length} of ${lines.length} lines, each after its number and a tab]`;
    return [head, ...shown.map(({ n, text }) => `${n}\t${text}`)].join("\n");
  }

  /** One concept with its frontmatter fields and body apart, path being where it is now; undefined when there is none at path. */
  concept(ref: string): (MemoryConcept & { path: string; uuid?: string; edited?: string; body: string }) | undefined {
    const path = this.current(ref);
    const file = join(this.#root, path);
    if (!existsSync(file)) return undefined;
    const text = readFileSync(file, "utf8");
    const uuid = fields(text)["uuid"];
    return { path, ...(typeof uuid === "string" ? { uuid } : {}), ...frontmatter(text), ...editedAge(text, new Date()), body: body(text) };
  }

  /** Which text a note holds now: its lasting id (it may move) and a hash of the whole file; undefined when there is none. */
  version(ref: string): { id: string; hash: string } | undefined {
    const path = this.current(ref);
    const file = join(this.#root, path);
    if (!existsSync(file)) return undefined;
    const text = readFileSync(file, "utf8");
    const uuid = fields(text)["uuid"];
    return { id: typeof uuid === "string" ? uuid : path, hash: createHash("sha256").update(text).digest("hex") };
  }

  /** Agent searches and opens, append-only at the bundle root (MEMORY_ACCESS); a failed append never breaks the call. */
  #access(entry: Record<string, unknown>): void {
    try {
      appendFileSync(join(this.#root, MEMORY_ACCESS), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
    } catch {
      // logging is best effort
    }
  }

  /** A concept's size in bytes, wherever it is now; undefined when it is gone. */
  size(ref: string): number | undefined {
    const file = join(this.#root, this.current(ref));
    return existsSync(file) ? statSync(file).size : undefined;
  }

  /** The access log rows (searches and opens), oldest first; torn lines skipped. */
  accessLog(): unknown[] {
    const file = join(this.#root, MEMORY_ACCESS);
    if (!existsSync(file)) return [];
    const out: unknown[] = [];
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (line === "") continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        // skip a torn line
      }
    }
    return out;
  }

  /** Throws when ref is a block or a skill, which only their own tools write. */
  assertNote(ref: string): void {
    if (isBlockPath(ref)) throw new Error(`${ref} is a memory block: change it with memory_block_append / memory_block_replace / memory_block_rethink`);
    if (isSkillPath(ref)) throw new Error(`${ref} is a skill: change it with skill_write / skill_patch`);
  }

  /** Writes (or replaces) one concept: the frontmatter carries the type and the optional fields, a timestamp, and the body follows. Returns where it is and its uuid. */
  write(ref: string, concept: MemoryConcept, body: string, now: Date = new Date(), extra: Record<string, unknown> = {}): { path: string; uuid: string } {
    this.assertNote(ref);
    const path = this.current(ref);
    this.#put(path, concept, body, extra, now);
    return { path, uuid: String(fields(readFileSync(join(this.#root, path), "utf8"))["uuid"]) };
  }

  /**
   * Replaces the one exact occurrence of old in a concept's body, keeping its front matter. A long note (a topic wiki) must
   * not need a whole rewrite for one added line: a rewrite costs its size again and silently drops what another thread
   * wrote in between.
   */
  patch(path: string, old: string, replacement: string, now: Date = new Date()): string {
    if (isBlockPath(path)) throw new Error(`${path} is a memory block: change it with memory_block_replace`);
    if (isSkillPath(path)) throw new Error(`${path} is a skill: change it with skill_patch`);
    const file = this.#file(path);
    if (!existsSync(file)) throw new Error(`no memory concept at ${path}`);
    if (old === "") throw new Error("old_text is empty");
    const b = body(readFileSync(file, "utf8"));
    const at = b.indexOf(old);
    if (at === -1) throw new Error(`old_text not found in ${path}; read it (recall source memory with path) and copy exactly`);
    if (b.indexOf(old, at + 1) !== -1) throw new Error(`old_text occurs more than once in ${path}; include more context`);
    this.#rewrite(path, { body: b.slice(0, at) + replacement + b.slice(at + old.length) }, now);
    return `Patched ${path}.`;
  }

  /**
   * An edit made on the page itself: old at its place in the body becomes text. When the body moved meanwhile (a thread
   * wrote to it), old still lands if it occurs once; otherwise false, and nothing is written over. old is whole lines: a
   * line someone else made longer is another line, not a place for it.
   */
  editAt(path: string, at: number, old: string, text: string, now: Date = new Date()): boolean {
    const b = body(this.read(path));
    if (old === "" && b !== "") return false;
    const whole = (i: number) => (i === 0 || b[i - 1] === "\n") && (i + old.length === b.length || b[i + old.length] === "\n");
    const places: number[] = [];
    for (let i = b.indexOf(old); i !== -1 && places.length < 2; i = old === "" ? -1 : b.indexOf(old, i + 1)) if (whole(i)) places.push(i);
    const from = b.startsWith(old, at) && whole(at) ? at : places.length === 1 ? (places[0] as number) : -1;
    if (from === -1) return false;
    this.#rewrite(path, { body: b.slice(0, from) + text + b.slice(from + old.length) }, now);
    return true;
  }

  /** Gives a concept another title, its text and other fields as they were. */
  retitle(path: string, title: string, now: Date = new Date()): void {
    this.#rewrite(path, { title }, now);
  }

  /** Sets frontmatter fields of the concept's own kind (a song's state), its text and other fields as they were. */
  setFields(path: string, extra: Record<string, unknown>, now: Date = new Date()): void {
    this.#rewrite(path, { extra }, now);
  }

  /** Writes a concept again with another body, title or extra fields, keeping every other frontmatter field. */
  #rewrite(path: string, change: { body?: string; title?: string; extra?: Record<string, unknown> }, now: Date): void {
    if (isBlockPath(path) || isSkillPath(path)) throw new Error(`${path} is a memory block or a skill: it has its own edit tools`);
    const file = this.#file(path);
    const text = readFileSync(file, "utf8");
    const had = fields(text);
    // The other lines stay as written: a list over several lines (providers of a note brought in from elsewhere) is not
    // something fields() can read, so building the head anew from it would drop the list.
    const head = withFields(text, {
      ...change.extra,
      ...(typeof had["type"] === "string" && had["type"] !== "" ? {} : { type: "note" }),
      ...(typeof had["uuid"] === "string" && UUID.test(had["uuid"]) ? {} : { uuid: randomUUID() }),
      ...(change.title === undefined ? {} : { title: change.title }),
      timestamp: now.toISOString(),
    });
    writeFileSync(file, `${head.slice(0, head.indexOf("\n---", 3) + 4)}\n\n${(change.body ?? body(text)).trimEnd()}\n`);
  }

  /**
   * Deletes one concept. A wrong or superseded note keeps steering every reader that finds it, and a "do not" note added
   * next to it only adds a second thing to read, so removal must be as easy as writing. The removed text is kept under
   * .history/<path>/<time>.deleted (not .md, so search never sees it) with the reason, to restore it if needed.
   */
  remove(path: string, why: string, now: Date = new Date()): string {
    if (isBlockPath(path)) throw new Error(`${path} is a memory block: delete lines with memory_block_replace (empty new_content)`);
    if (isSkillPath(path)) throw new Error(`${path} is a skill: change it with skill_patch`);
    const file = this.#file(path);
    if (!existsSync(file)) throw new Error(`no memory concept at ${path}`);
    const dir = join(this.#root, HISTORY_DIR, relative(this.#root, file).replace(/\.md$/, ""));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${now.toISOString().replace(/[:.]/g, "-")}.deleted`), `why: ${why}\n\n${readFileSync(file, "utf8")}`);
    unlinkSync(file);
    this.#known = undefined;
    return `Deleted ${path}.`;
  }

  /**
   * Moves concepts to other paths, texts untouched, and points the notes that name the old path at the new one. from and to
   * are both .md files or both folders ending in "/". Everything is checked before the first file moves. Blocks and skills
   * steer every turn and have guarded edit tools, so those that name an old path are only returned (stale), not rewritten.
   * Each concept keeps its uuid and notes the place it left (moved_from); a folder's is noted by its index.md, made if absent.
   */
  move(asked: { from: string; to: string }[]): { moved: number; relinked: string[]; stale: string[] } {
    const moves = asked.map(({ from, to }) => ({ from: UUID.test(from) ? this.current(from) : from, to }));
    const files: { from: string; to: string }[] = [];
    for (const { from, to } of moves) {
      for (const p of [from, to]) {
        if (p.split("/").some((s) => s.startsWith(".")) || p.startsWith("/") || p.includes("//") || /^(?:blocks|skills|private)\//.test(p)) throw new Error(`cannot move from or to ${p}`);
      }
      if (from.endsWith("/") !== to.endsWith("/")) throw new Error(`give two .md files or two folders ending in "/": ${from} -> ${to}`);
      const found = from.endsWith("/") ? this.list(from).map((c) => c.path).filter((p) => p.startsWith(from)) : existsSync(this.#plain(from)) ? [from] : [];
      if (found.length === 0) throw new Error(`no memory concept at ${from}`);
      for (const f of found) files.push({ from: f, to: to + f.slice(from.length) });
    }
    if (new Set(files.map((f) => f.from)).size !== files.length) throw new Error("a concept is moved twice");
    if (new Set(files.map((f) => f.to)).size !== files.length) throw new Error("two concepts would land on one path");
    for (const f of files) {
      if (inPersonalFolder(f.from) && !inPersonalFolder(f.to)) throw new Error(`${f.from} is personal by its folder: moving it to ${f.to} would open it to the work chat`);
      if (existsSync(this.#plain(f.to))) throw new Error(`${f.to} already exists`);
    }
    const whole = moves.filter((m) => m.from.endsWith("/") && !moves.some((o) => o.to.startsWith(m.from)) && !existsSync(join(this.#root, m.to)));
    for (const { from } of moves) {
      if (from.endsWith("/") && existsSync(join(this.#root, from, ".git")) && !whole.some((m) => m.from === from)) throw new Error(`${from} is its own repository: it moves only as a whole, to a folder that does not exist yet`);
    }
    // A folder goes as it is, with what is not a concept in it (a linked repository's .git), and leaves nothing behind.
    for (const { from, to } of whole) {
      mkdirSync(dirname(join(this.#root, to)), { recursive: true });
      if (!existsSync(join(this.#root, to))) renameSync(join(this.#root, from), join(this.#root, to));
    }
    for (const f of files) {
      if (!existsSync(this.#plain(f.from))) continue;
      mkdirSync(dirname(this.#plain(f.to)), { recursive: true });
      renameSync(this.#plain(f.from), this.#plain(f.to));
    }
    const left = new Map(files.map((f) => [f.to, [f.from]]));
    for (const { from, to } of moves) {
      if (!to.endsWith("/")) continue;
      const index = `${to}index.md`;
      if (!existsSync(this.#plain(index))) writeFileSync(this.#plain(index), withFields("", { type: "note", uuid: randomUUID(), timestamp: new Date().toISOString() }));
      left.set(index, [...(left.get(index) ?? []), from]);
    }
    const names = new Set([...left.values()].flat());
    // One pass over all old paths, the longest first, so a new path is never taken for another move's old one.
    const target = new Map(moves.map((m) => [m.from, m.to]));
    const patterns = [...target.keys()].sort((a, b) => b.length - a.length).map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const old = new RegExp(`(?<![\\w/.-])(?:${patterns.join("|")})`, "g");
    const relinked: string[] = [];
    const stale: string[] = [];
    for (const path of this.#all()) {
      const text = readFileSync(join(this.#root, path), "utf8");
      const had = movedFrom(fields(text));
      // The places a concept had are history, not links: they stay as they were.
      const line = /^moved_from: .*$/m.exec(text)?.[0];
      const linked = text.replace(old, (n) => target.get(n) ?? n);
      const next = line === undefined ? linked : linked.replace(/^moved_from: .*$/m, () => line);
      if (isBlockPath(path) || isSkillPath(path)) {
        if (next !== text) stale.push(path);
        continue;
      }
      if (next !== text) relinked.push(path);
      // An old name leads to the concept that left it last, and never away from where one is.
      const places = [...had.filter((n) => !names.has(n)), ...(left.get(path) ?? [])].filter((n) => n !== path && n !== `${dirname(path)}/`);
      const out = places.join("\n") === had.join("\n") ? next : withFields(next, { moved_from: places.length === 0 ? undefined : places });
      if (out !== text) writeFileSync(join(this.#root, path), out);
    }
    this.#known = undefined;
    return { moved: files.length, relinked, stale };
  }

  #put(path: string, concept: MemoryConcept, body: string, extra: Record<string, unknown>, now: Date = new Date()): void {
    const file = this.#file(path);
    const lines = ["---", `type: ${JSON.stringify(concept.type)}`];
    // Whoever writes it, a concept keeps its uuid and the places it had. Blocks and skills go by name.
    if (!isBlockPath(path) && !isSkillPath(path)) {
      const kept = existsSync(file) ? fields(readFileSync(file, "utf8")) : {};
      const uuid = typeof kept["uuid"] === "string" && UUID.test(kept["uuid"]) ? kept["uuid"] : randomUUID();
      lines.push(`uuid: ${JSON.stringify(uuid)}`);
      const places = movedFrom(kept);
      if (places.length > 0) lines.push(`moved_from: ${JSON.stringify(places)}`);
      this.#known?.ids.set(uuid, relative(this.#root, file));
    }
    if (concept.title !== undefined) lines.push(`title: ${JSON.stringify(concept.title)}`);
    if (concept.description !== undefined) lines.push(`description: ${JSON.stringify(concept.description)}`);
    if (concept.tags !== undefined) lines.push(`tags: ${JSON.stringify(concept.tags)}`);
    if (concept.when !== undefined) lines.push(`when: ${JSON.stringify(concept.when)}`);
    if (concept.basis !== undefined) lines.push(`basis: ${JSON.stringify(concept.basis)}`);
    if (concept.source !== undefined) lines.push(`source: ${JSON.stringify(concept.source)}`);
    for (const [key, value] of Object.entries(extra)) lines.push(`${key}: ${JSON.stringify(value)}`);
    lines.push(`timestamp: ${now.toISOString()}`, "---", "", body.trimEnd(), "");
    mkdirSync(dirname(file), { recursive: true });
    this.#keepPrevious(path, file, now);
    writeFileSync(file, lines.join("\n"));
  }

  /**
   * Blocks and skills are rhobot's prompt layer: they steer every later turn, and an edit leaves no other trace (a write
   * from a thread that read poisoned external text would silently persist). So the text they replace is kept under
   * .history/<path>/<time>.prev (not .md, so search never sees it) to diff and roll back.
   */
  #keepPrevious(path: string, file: string, now: Date): void {
    const rel = path.replace(/^\.?\//, "");
    if (!(rel.startsWith(`${BLOCK_DIR}/`) || rel.startsWith(`${SKILL_DIR}/`)) || !existsSync(file)) return;
    try {
      const dir = join(this.#root, HISTORY_DIR, rel.replace(/\.md$/, ""));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${now.toISOString().replace(/[:.]/g, "-")}.prev`), readFileSync(file, "utf8"));
    } catch {
      // keeping history must never block the edit itself
    }
  }

  // Memory blocks (after Letta's core memory, docs.letta.com/guides/agents/memory-blocks): a few small labelled texts,
  // each with a description and a character limit, rendered into every session's system prompt. Kept in the same bundle
  // under blocks/<label>.md (type memory-block), so memory_search finds them too; only the block methods may write them.

  /** Every block, the default ones created on first use; ordered defaults first, then by label. */
  blocks(): MemoryBlock[] {
    for (const d of DEFAULT_BLOCKS) if (!existsSync(join(this.#root, blockPath(d.label)))) this.#putBlock({ ...d, readOnly: false, value: "" });
    const dir = join(this.#root, BLOCK_DIR);
    const labels = readdirSync(dir).filter((n) => n.endsWith(".md")).map((n) => n.slice(0, -3)).filter((l) => LABEL.test(l));
    const rank = (l: string) => { const i = DEFAULT_BLOCKS.findIndex((d) => d.label === l); return i === -1 ? DEFAULT_BLOCKS.length : i; };
    return labels.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b)).map((l) => this.#block(l)).filter((b): b is MemoryBlock => b !== undefined);
  }

  #block(label: string): MemoryBlock | undefined {
    const file = join(this.#root, blockPath(label));
    if (!existsSync(file)) return undefined;
    const text = readFileSync(file, "utf8");
    const f = fields(text);
    const limit = typeof f["limit"] === "number" && f["limit"] > 0 ? f["limit"] : DEFAULT_LIMIT;
    return { label, description: typeof f["description"] === "string" ? f["description"] : "", limit, readOnly: f["read_only"] === true, value: body(text) };
  }

  #putBlock(block: MemoryBlock): void {
    this.#put(blockPath(block.label), { type: "memory-block", title: block.label, description: block.description }, block.value, { limit: block.limit, read_only: block.readOnly });
  }

  #editable(label: string): MemoryBlock {
    if (!LABEL.test(label)) throw new Error(`bad block label: ${label} (lowercase letters, digits, - and _)`);
    this.blocks();
    const block = this.#block(label);
    if (block === undefined) throw new Error(`no memory block ${label}; memory_block_rethink with a description creates one`);
    if (block.readOnly) throw new Error(`memory block ${label} is read-only`);
    return block;
  }

  /** Set while blockCheck runs an edit through every validation without writing it. */
  #dry = false;

  /**
   * Runs a block edit's validations (label, old text found once, size limit) without saving; throws what the real write
   * would throw. A guarded write calls it before asking the user, so an approval is never spent on an edit that cannot land.
   */
  blockCheck(edit: () => string): void {
    this.#dry = true;
    try { edit(); } finally { this.#dry = false; }
  }

  #save(block: MemoryBlock, value: string): string {
    const v = value.trim();
    if (v.length > block.limit) throw new Error(`memory block ${block.label} would hold ${v.length} chars, over its limit of ${block.limit}: condense it with memory_block_rethink, or move details to a memory concept (memory_write) and keep a pointer`);
    if (this.#dry) return "";
    this.#putBlock({ ...block, value: v });
    return `Saved block ${block.label} (${v.length}/${block.limit} chars). It shows in the system prompt from the next turn.`;
  }

  /** Adds content on a new line at the end of the block. */
  blockAppend(label: string, content: string): string {
    const block = this.#editable(label);
    return this.#save(block, block.value === "" ? content : `${block.value}\n${content}`);
  }

  /** Replaces the one exact occurrence of old with new (empty new deletes it). */
  blockReplace(label: string, old: string, replacement: string): string {
    const block = this.#editable(label);
    if (old === "") throw new Error("old_content is empty");
    const at = block.value.indexOf(old);
    if (at === -1) throw new Error(`old_content not found in block ${label}; copy it exactly from the system prompt`);
    if (block.value.indexOf(old, at + 1) !== -1) throw new Error(`old_content occurs more than once in block ${label}; include more context`);
    return this.#save(block, block.value.slice(0, at) + replacement + block.value.slice(at + old.length));
  }

  /** Rewrites the whole block (to reorganize or condense it); creates the block when it does not exist yet, which needs a description. */
  blockRethink(label: string, value: string, options: { description?: string; limit?: number } = {}): string {
    if (!LABEL.test(label)) throw new Error(`bad block label: ${label} (lowercase letters, digits, - and _)`);
    this.blocks();
    const existing = this.#block(label);
    if (existing === undefined) {
      if (options.description === undefined || options.description.trim() === "") throw new Error(`no memory block ${label}: give a description to create it`);
      if (this.blocks().length >= MAX_BLOCKS) throw new Error(`already ${MAX_BLOCKS} blocks; fold this into an existing one`);
    }
    if (existing?.readOnly === true) throw new Error(`memory block ${label} is read-only`);
    const limit = Math.min(options.limit ?? existing?.limit ?? DEFAULT_LIMIT, MAX_LIMIT);
    const block: MemoryBlock = { label, description: options.description ?? existing?.description ?? "", limit, readOnly: false, value: existing?.value ?? "" };
    return this.#save(block, value);
  }

  /** The blocks as a system prompt section, read fresh so an edit in any thread shows on every thread's next turn. */
  renderBlocks(): string {
    const parts = this.blocks().map((b) => [`<${b.label}>`, `<description>${b.description}</description>`, `<metadata>chars_current=${b.value.length} chars_limit=${b.limit}${b.readOnly ? " read_only=true" : ""}</metadata>`, "<value>", b.value, "</value>", `</${b.label}>`].join("\n"));
    return [
      "# Memory blocks",
      "",
      "아래는 모든 스레드가 공유하는 상시 기억(memory block)이다. 매 턴 최신 값이 여기 들어온다. 고칠 때는 memory_block_append(덧붙이기), memory_block_replace(일부 바꾸기·지우기), memory_block_rethink(전체 다시 쓰기·새 블록)를 쓴다. 한도를 넘기면 줄이거나 세부는 memory_write 노트로 내리고 경로만 남긴다.",
      "",
      "<memory_blocks>",
      ...parts,
      "</memory_blocks>",
      "",
    ].join("\n");
  }

  // Skills (after Hermes Agent's procedural memory): reusable procedures kept under skills/<name>.md (type skill). Only
  // the name and the description (when to use it) are in every system prompt; skill_read loads the full procedure.

  /** Every skill's name and description, by name. */
  skills(): SkillInfo[] {
    const dir = join(this.#root, SKILL_DIR);
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter((n) => n.endsWith(".md")).map((n) => n.slice(0, -3)).filter((n) => SKILL_NAME.test(n)).sort().map((name) => {
      const f = fields(readFileSync(join(dir, `${name}.md`), "utf8"));
      return { name, description: typeof f["description"] === "string" ? f["description"] : "" };
    });
  }

  /** One skill's full procedure (description and body). threadId: the reading thread, so a correction is credited only to its own reads. */
  skillRead(name: string, options: { threadId?: string; track?: boolean } = {}): string {
    const file = join(this.#root, skillPath(checkSkillName(name)));
    if (!existsSync(file)) throw new Error(`no skill ${name}; the list is under # Skills in the system prompt`);
    const text = readFileSync(file, "utf8");
    const f = fields(text);
    // track false: a lookup that only checks the skill exists (schedule's validation) is no use of it.
    if (options.track !== false) this.#log({ kind: "read", skill: name, ...(options.threadId === undefined ? {} : { threadId: options.threadId }) });
    return `# skill ${name}\n${typeof f["description"] === "string" ? f["description"] : ""}\n\n${body(text)}`;
  }

  /** Skills one thread read since a time, newest first (a new session after a handoff starts without the procedures its predecessor followed). */
  skillsReadBy(threadId: string, sinceMs: number): string[] {
    const reads = this.#ledger().filter((e) => e.kind === "read" && e.threadId === threadId && Date.parse(e.at) >= sinceMs);
    return [...new Set(reads.reverse().map((e) => e.skill))];
  }

  // Skill evaluation (after SkillRL's utility tracking, SkillForge's evidence-based verification, and "Do Self-Evolving Skills
  // Generalize to Held-Out Tasks?": an edit's gain on the case that prompted it says little, so edits carry evidence and
  // skills are scored on what they say, not on how they were learned). The ledger is append-only JSONL at the bundle root.

  #log(entry: Record<string, unknown>, now: Date = new Date()): void {
    try {
      appendFileSync(join(this.#root, LEDGER), `${JSON.stringify({ at: now.toISOString(), ...entry })}\n`);
    } catch {
      // a ledger failure must never break the skill call itself
    }
  }

  #ledger(): LedgerEntry[] {
    const file = join(this.#root, LEDGER);
    if (!existsSync(file)) return [];
    const out: LedgerEntry[] = [];
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (line === "") continue;
      try {
        const e = JSON.parse(line) as LedgerEntry;
        if (typeof e.at === "string" && typeof e.skill === "string" && typeof e.kind === "string") out.push(e);
      } catch {
        // skip a torn line
      }
    }
    return out;
  }

  /**
   * Per-skill health from the ledger and the text. Usage: reads, reads since the last edit, last read, edits. Repair signal: a
   * patch within 30 minutes of a read means the skill was wrong when used. Overfit lint (cheap, deterministic): literal ids,
   * dates, absolute paths, numbers and quoted one-off names are what makes a skill carry over badly. Structure lint: a check
   * or pitfall section, size. The judge pass (reading the skill against the rubric) is the agent's, per skill-review.
   */
  skillStats(now: Date = new Date()): SkillStat[] {
    const ledger = this.#ledger();
    return this.skills().map(({ name, description }) => {
      const text = readFileSync(join(this.#root, skillPath(name)), "utf8");
      const b = body(text);
      const mine = ledger.filter((e) => e.skill === name);
      const reads = mine.filter((e) => e.kind === "read");
      const edits = mine.filter((e) => e.kind === "patch" || e.kind === "write");
      const patches = mine.filter((e) => e.kind === "patch");
      const lastEdit = edits.at(-1)?.at;
      const repairs = patches.filter((p) => reads.some((r) => { const d = Date.parse(p.at) - Date.parse(r.at); return d >= 0 && d <= 30 * 60_000; })).length;
      const corrected = mine.filter((e) => e.kind === "corrected");
      const noEvidence = patches.filter((p) => typeof p.evidence !== "string" || p.evidence.trim() === "").length;
      const specifics = (b.match(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){0,3}\b|\b\d{4}-\d{2}-\d{2}\b|(?:\/Users|\/home)\/\S+|\b\d{5,}\b/g) ?? []).length;
      // Canary (after frev's: the last edit is judged by use after it against use before it; no auto-revert, a report only).
      // The unit is repairs per read (a patch within 30 minutes of a read). Fewer than CANARY_NEED reads after the edit: pending.
      const lastEditAt = lastEdit;
      const repairedAt = (p: LedgerEntry, from: LedgerEntry[]) => from.some((r) => { const d = Date.parse(p.at) - Date.parse(r.at); return d >= 0 && d <= 30 * 60_000; });
      let canary: SkillStat["canary"] = "no-edit";
      if (lastEditAt !== undefined) {
        const preReads = reads.filter((r) => r.at <= lastEditAt);
        const postReads = reads.filter((r) => r.at > lastEditAt);
        const preRepairs = patches.filter((p) => p.at < lastEditAt && repairedAt(p, preReads)).length + corrected.filter((c) => c.at <= lastEditAt).length;
        const postRepairs = patches.filter((p) => p.at > lastEditAt && repairedAt(p, postReads)).length + corrected.filter((c) => c.at > lastEditAt).length;
        if (postReads.length < CANARY_NEED) canary = "pending";
        else if (preReads.length === 0) canary = "inconclusive-no-baseline";
        else if (preRepairs === 0 && postRepairs === 0) canary = "inconclusive-zero-tie";
        else canary = postRepairs / postReads.length <= preRepairs / preReads.length ? "validated" : "regressed";
      }
      const flags: string[] = [];
      if (canary === "regressed") flags.push("canary-regressed");
      if (reads.length === 0) flags.push("never-read");
      else if (now.getTime() - Date.parse(reads.at(-1)?.at ?? "") > 60 * 86_400_000) flags.push("stale-60d");
      if (repairs >= 2) flags.push("often-repaired");
      if (corrected.filter((c) => lastEdit === undefined || c.at > lastEdit).length >= 1) flags.push("corrected-since-edit");
      if (patches.length >= 3 && noEvidence > 0) flags.push("patched-without-evidence");
      if (specifics >= 3) flags.push("overfit-literals");
      if (!/(함정|pitfall|check|확인|검증)/i.test(b)) flags.push("no-checks");
      if (b.length > 6000) flags.push("long");
      if (description.length > 160 || description.length < 15) flags.push("description-length");
      return { name, reads: reads.length, readsSinceEdit: reads.filter((r) => lastEdit === undefined || r.at > lastEdit).length, lastRead: reads.at(-1)?.at ?? null, edits: edits.length, repairs, corrections: corrected.length, patchesWithoutEvidence: noEvidence, literals: specifics, chars: b.length, canary, flags };
    });
  }

  /** Creates or replaces a skill. description says when to use it; body is the procedure in markdown. */
  skillWrite(name: string, description: string, procedure: string, now: Date = new Date(), patching = false): string {
    checkSkillName(name);
    if (description.trim() === "") throw new Error("a skill needs a description: when to use it, in one line");
    if (procedure.trim() === "") throw new Error("a skill needs a body: the procedure");
    if (procedure.length > SKILL_MAX) throw new Error(skillTooBig(procedure.length));
    const existed = existsSync(join(this.#root, skillPath(name)));
    this.#put(skillPath(name), { type: "skill", title: name, description: description.trim() }, procedure, {}, now);
    if (!patching) this.#log({ kind: "write", skill: name, created: !existed, chars: procedure.length }, now);
    return `${existed ? "Updated" : "Created"} skill ${name}. It is listed under # Skills from the next session turn.`;
  }

  /** Replaces the one exact occurrence of old in a skill's body (empty new deletes it). */
  skillPatch(name: string, old: string, replacement: string, evidence?: string, dryRun = false): string {
    const file = join(this.#root, skillPath(checkSkillName(name)));
    if (!existsSync(file)) throw new Error(`no skill ${name}`);
    if (old === "") throw new Error("old_text is empty");
    const text = readFileSync(file, "utf8");
    const b = body(text);
    const at = b.indexOf(old);
    if (at === -1) throw new Error(`old_text not found in skill ${name}; skill_read it and copy exactly`);
    if (b.indexOf(old, at + 1) !== -1) throw new Error(`old_text occurs more than once in skill ${name}; include more context`);
    const f = fields(text);
    if (dryRun) {
      const size = b.length - old.length + replacement.length;
      if (size > SKILL_MAX) throw new Error(skillTooBig(size, true));
      return "ok";
    }
    const result = this.skillWrite(name, typeof f["description"] === "string" ? f["description"] : name, b.slice(0, at) + replacement + b.slice(at + old.length), new Date(), true);
    this.#log({ kind: "patch", skill: name, removed: old.length, added: replacement.length, ...(evidence === undefined || evidence.trim() === "" ? {} : { evidence: evidence.trim().slice(0, 500) }) });
    return result;
  }

  // Correction ledger: every time the user corrects how rhobot works (tone, format, behavior, a wrong habit), one line goes
  // here with a stable kind. A block line alone only patches the next turn; the ledger is what lets corrections pile up into
  // structural fixes (config prompt, skill, code): the same kind seen twice, or seen again after a fix, escalates.

  #corrections(): CorrectionEntry[] {
    const file = join(this.#root, CORRECTIONS);
    if (!existsSync(file)) return [];
    const out: CorrectionEntry[] = [];
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (line === "") continue;
      try {
        const e = JSON.parse(line) as CorrectionEntry;
        if (typeof e.at === "string" && typeof e.kind === "string" && (e.type === "correction" || e.type === "fix")) out.push(e);
      } catch {
        // skip a torn line
      }
    }
    return out;
  }

  /** Records one user correction; returns the kind's history and whether it now calls for a structural fix. */
  correctionLog(entry: { kind: string; what: string; rule: string; evidence?: string; threadId?: string }, now: Date = new Date()): CorrectionKindStat & { escalate: boolean; advice: string; skills?: string[] } {
    const kind = checkKind(entry.kind);
    if (entry.what.trim() === "" || entry.rule.trim() === "") throw new Error("a correction needs what (what the user corrected) and rule (the general rule it implies)");
    appendFileSync(join(this.#root, CORRECTIONS), `${JSON.stringify({ at: now.toISOString(), type: "correction", kind, what: entry.what.trim().slice(0, 500), rule: entry.rule.trim().slice(0, 500), ...(entry.evidence === undefined || entry.evidence.trim() === "" ? {} : { evidence: entry.evidence.trim().slice(0, 300) }) })}\n`);
    const stat = this.correctionStats().find((s) => s.kind === kind);
    if (!stat) throw new Error("correction ledger write failed");
    // Outcome credit (after Skill1's single task-outcome signal and SKILL-KD's teacher-student gap): the user is the teacher,
    // a correction is the failed outcome, and a skill read in the 30 minutes before it was the procedure in use. Each such
    // skill gets a "corrected" ledger line, which skill_stats counts as a failure next to repairs.
    const since = now.getTime() - 30 * 60_000;
    // Only reads of the correcting thread count when both sides know their thread (a read in another thread was not in use here).
    const sameThread = (e: LedgerEntry) => entry.threadId === undefined || e.threadId === undefined || e.threadId === entry.threadId;
    const skills = [...new Set(this.#ledger().filter((e) => e.kind === "read" && sameThread(e) && Date.parse(e.at) >= since && Date.parse(e.at) <= now.getTime()).map((e) => e.skill))];
    for (const skill of skills) this.#log({ kind: "corrected", skill, correction: kind }, now);
    const escalate = stat.openSinceFix >= 2 || stat.recurredAfterFix;
    const skillNote = skills.length === 0 ? "" : ` Skills read just before this correction (credited as a failed use): ${skills.join(", ")}. If one of them led to what the user corrected, skill_patch it now with this correction as evidence.`;
    const advice = (stat.recurredAfterFix
      // EvalOpt (arXiv 2612.02431): a failed fix is evidence, not noise. Keep the correction's direction, diagnose why the
      // implementation missed, and carry that diagnosis into the next attempt instead of starting over.
      ? `The last fix (${stat.lastFix?.ref ?? "?"}${stat.lastFix?.note ? `: ${stat.lastFix.note}` : ""}) did not hold: this kind came back after it. Keep the same direction (the rule the user wants) and first diagnose why that fix missed this case (not loaded where the turn happened? stated too weakly? the wrong layer?). Then fix it with a different means that answers the diagnosis (a plainer prompt rule with an example, a check, or code), self_deploy, and correction_resolve with the diagnosis in note so the next attempt starts from it.`
      : escalate
        ? `Seen ${stat.openSinceFix} times without a structural fix. Fix it now for the whole kind, not this case, at the highest layer that works: make it impossible in code (a tool contract, a guard), else a check in scripts/checks/ that fails on this past case, and only for a judgment call a rule with an example in config/agent-thread.md or a skill. self_deploy, then correction_resolve with the sha or skill and, in note, which layer and why a higher one did not fit.`
        : "First time for this kind: the block line or skill patch is enough for now.") + skillNote;
    return { ...stat, escalate, advice, ...(skills.length === 0 ? {} : { skills }) };
  }

  /** Marks a correction kind as structurally fixed (ref: a deploy sha, skill name or config path). */
  correctionResolve(kind: string, ref: string, note?: string, now: Date = new Date()): string {
    checkKind(kind);
    if (!this.#corrections().some((e) => e.type === "correction" && e.kind === kind)) throw new Error(`no correction of kind ${kind}; see correction_stats`);
    if (ref.trim() === "") throw new Error("ref is empty: give the deploy sha, skill name or config path of the fix");
    appendFileSync(join(this.#root, CORRECTIONS), `${JSON.stringify({ at: now.toISOString(), type: "fix", kind, ref: ref.trim().slice(0, 200), ...(note === undefined || note.trim() === "" ? {} : { note: note.trim().slice(0, 300) }) })}\n`);
    return `Resolved ${kind} with ${ref.trim()}. A correction of this kind after now counts as the fix not holding.`;
  }

  /** Per kind: corrections, fixes, corrections since the last fix, whether it recurred after a fix, the latest rules. Most open first. */
  correctionStats(): CorrectionKindStat[] {
    const byKind = new Map<string, CorrectionEntry[]>();
    for (const e of this.#corrections()) byKind.set(e.kind, [...(byKind.get(e.kind) ?? []), e]);
    const out: CorrectionKindStat[] = [];
    for (const [kind, list] of byKind) {
      const corrections = list.filter((e) => e.type === "correction");
      const fixes = list.filter((e) => e.type === "fix");
      const lastFix = fixes.at(-1);
      const open = corrections.filter((c) => lastFix === undefined || c.at > lastFix.at);
      out.push({
        kind,
        corrections: corrections.length,
        fixes: fixes.length,
        openSinceFix: open.length,
        recurredAfterFix: lastFix !== undefined && open.length > 0,
        lastAt: list.at(-1)?.at ?? "",
        lastFix: lastFix === undefined ? null : { at: lastFix.at, ref: lastFix.ref ?? "", ...(lastFix.note ? { note: lastFix.note } : {}) },
        recent: corrections.slice(-3).map((c) => ({ at: c.at, what: c.what ?? "", rule: c.rule ?? "", ...(c.evidence === undefined ? {} : { evidence: c.evidence }) })),
      });
    }
    return out.sort((a, b) => b.openSinceFix - a.openSinceFix || b.lastAt.localeCompare(a.lastAt));
  }

  /**
   * correction_stats as a tool reads it. The full ledger outgrew a tool result (every kind with its last three rules), so a
   * caller could not read the open kinds it was asked for: open kinds (corrections since the last fix) come in full, settled
   * kinds as one row with their latest rule, enough to reuse a kind name. kind: that one kind in full.
   */
  correctionDigest(kind?: string): unknown {
    const stats = this.correctionStats();
    if (kind !== undefined && kind.trim() !== "") {
      const one = stats.find((s) => s.kind === kind.trim());
      if (!one) throw new Error(`no correction of kind ${kind}; call correction_stats without kind for the list`);
      return one;
    }
    const open = stats.filter((s) => s.openSinceFix > 0);
    const settled = stats
      .filter((s) => s.openSinceFix === 0)
      .map((s) => ({ kind: s.kind, corrections: s.corrections, fixes: s.fixes, lastAt: s.lastAt.slice(0, 10), rule: (s.recent.at(-1)?.rule ?? "").slice(0, 160) }));
    return { open, settled };
  }

  /** The skill index as a system prompt section; empty when there are no skills. */
  renderSkills(): string {
    const list = this.skills();
    const lines = [
      "# Skills",
      "",
      "스킬은 공유 메모리의 절차 기억이다(skills/<name>.md). 아래 목록에 맞는 일이 오면 먼저 skill_read(name)로 절차를 읽고 따른다. 여러 단계를 거쳐 겨우 풀었거나, 사용자가 방식을 정정했거나, 다시 올 만한 일을 해냈으면 skill_write로 절차를 남긴다(이미 있으면 skill_read 뒤 skill_patch로 고친다). 절차가 틀렸거나 낡았으면 그 자리에서 고친다. 스킬을 쓰거나 고칠 때는 세 가지를 담는다: 이 일이 실제로 어디서 어떻게 실패했는지(실패 메커니즘), 바로 실행할 구체적 단계, 하면 안 되는 고위험 행동. 문장이 매끄럽고 그럴듯한지는 스킬이 먹히는지를 예측하지 못한다(SkillLens).",
      "",
    ];
    if (list.length === 0) lines.push("(아직 스킬 없음)");
    else for (const s of list) lines.push(`- ${s.name}: ${s.description}`);
    lines.push("");
    return lines.join("\n");
  }
}

export type SkillInfo = { name: string; description: string };

const LEDGER = ".skill-ledger.jsonl";
const HISTORY_DIR = ".history";
const MEMORY_ACCESS = ".memory-access.jsonl";

/** Who searched or opened: given only by the agent-facing tool, so internal reads stay out of the experiment's data. */
export type AccessTrack = { threadId?: string };
type LedgerEntry = { at: string; kind: string; skill: string; evidence?: string; threadId?: string };
export type SkillStat = { name: string; reads: number; readsSinceEdit: number; lastRead: string | null; edits: number; repairs: number; corrections: number; patchesWithoutEvidence: number; literals: number; chars: number; canary: "no-edit" | "pending" | "validated" | "regressed" | "inconclusive-no-baseline" | "inconclusive-zero-tie"; flags: string[] };
const CANARY_NEED = 5;

const CORRECTIONS = ".corrections.jsonl";
type CorrectionEntry = { at: string; type: "correction" | "fix"; kind: string; what?: string; rule?: string; evidence?: string; ref?: string; note?: string };
export type CorrectionKindStat = { kind: string; corrections: number; fixes: number; openSinceFix: number; recurredAfterFix: boolean; lastAt: string; lastFix: { at: string; ref: string; note?: string } | null; recent: { at: string; what: string; rule: string; evidence?: string }[] };
const KIND = /^[a-z][a-z0-9-]{0,39}$/;
const checkKind = (kind: string) => {
  if (!KIND.test(kind)) throw new Error(`bad correction kind: ${kind} (a short stable lowercase-with-dashes name, e.g. message-tone, message-length, asks-instead-of-doing)`);
  return kind;
};

const SKILL_DIR = "skills";
const SKILL_NAME = /^[a-z][a-z0-9-]{0,63}$/;
export const SKILL_MAX = 8000;
/**
 * A skill that outgrew the limit holds more than one responsibility. Squeezing its wording to fit loses rules and
 * keeps the mix, so the error points at a split by responsibility (a new skill the old one names) instead.
 */
export const skillTooBig = (size: number, patch = false): string =>
  `skill body ${patch ? "would be" : "is"} ${size} chars, over ${SKILL_MAX}: a skill this big mixes responsibilities. Do not squeeze wording to fit; move one responsibility (e.g. a sub-procedure only one step uses) into its own skill with skill_write and leave a one-line pointer to it here`;
const skillPath = (name: string) => `${SKILL_DIR}/${name}.md`;
const isSkillPath = (path: string) => path.replace(/^\.?\//, "").startsWith(`${SKILL_DIR}/`);
const checkSkillName = (name: string) => {
  if (!SKILL_NAME.test(name)) throw new Error(`bad skill name: ${name} (lowercase letters, digits and -, e.g. jira-release-notes)`);
  return name;
};

export type MemoryBlock = { label: string; description: string; limit: number; readOnly: boolean; value: string };

const BLOCK_DIR = "blocks";
const LABEL = /^[a-z][a-z0-9_-]{0,39}$/;
const DEFAULT_LIMIT = 2000;
const MAX_LIMIT = 5000;
const MAX_BLOCKS = 8;
const blockPath = (label: string) => `${BLOCK_DIR}/${label}.md`;
const isBlockPath = (path: string) => path.replace(/^\.?\//, "").startsWith(`${BLOCK_DIR}/`);

/** The blocks every bundle starts with. */
const DEFAULT_BLOCKS: { label: string; description: string; limit: number }[] = [
  { label: "human", description: "사용자에 대해 매번 알아야 할 것: 이름·역할·일하는 맥락, 말투와 형식 취향, 싫어하는 것, 반복해서 정정받은 것. 한 번뿐인 일이나 세부 사항은 넣지 않는다.", limit: 2000 },
  { label: "rhobot", description: "rhobot 자신이 매번 알아야 할 것: 환경과 도구의 사실, 정한 규칙, 하다가 배운 함정과 그 해결. 긴 절차는 memory 노트로 두고 여기엔 경로만 남긴다.", limit: 2000 },
];

/** A concept's lasting name, in its uuid field. */
export const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** The places a concept was moved from; a folder's ends in "/". */
const movedFrom = (f: Record<string, unknown>): string[] => (Array.isArray(f["moved_from"]) ? (f["moved_from"] as unknown[]).map(String) : []);

/** The text with these frontmatter fields set (undefined: removed), every other line as it was. */
function withFields(text: string, set: Record<string, unknown>): string {
  const match = /^---\n([\s\S]*?)\n---/.exec(text);
  let replaced = false; // a value running over several lines goes with its key
  const others = (match?.[1] ?? "").split("\n").filter((l) => {
    if (!/^(\s|-(\s|$))/.test(l)) replaced = Object.hasOwn(set, l.split(":", 1)[0] as string);
    return l !== "" && !replaced;
  });
  const given = Object.entries(set).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}: ${JSON.stringify(v)}`);
  return `---\n${[...given, ...others].join("\n")}\n---${match ? text.slice(match[0].length) : `\n\n${text}`}`;
}

/** Every frontmatter field, JSON-parsed where it parses. */
function fields(text: string): Record<string, unknown> {
  const match = /^---\n([\s\S]*?)\n---/.exec(text);
  const out: Record<string, unknown> = {};
  for (const line of (match?.[1] ?? "").split("\n")) {
    const m = /^(\w+):\s*(.*)$/.exec(line);
    if (m?.[1] === undefined) continue;
    try {
      out[m[1]] = JSON.parse(m[2] ?? "");
    } catch {
      out[m[1]] = m[2];
    }
  }
  return out;
}

/** The text after the frontmatter, trimmed. */
function body(text: string): string {
  const match = /^---\n[\s\S]*?\n---\n?/.exec(text);
  return (match ? text.slice(match[0].length) : text).trim();
}

/** How many times word occurs in text (non-overlapping), capped so one long note cannot drown the ranking. */
function occurrences(text: string, word: string): number {
  let n = 0;
  for (let at = text.indexOf(word); at !== -1 && n < 50; at = text.indexOf(word, at + word.length)) n++;
  return n;
}

/** The frontmatter fields memory_search reports. Values are JSON strings (JSON is valid YAML), so a plain parse suffices. */
function frontmatter(text: string): MemoryConcept {
  const out = fields(text);
  return { type: typeof out["type"] === "string" ? out["type"] : "", ...(typeof out["title"] === "string" ? { title: out["title"] } : {}), ...(typeof out["description"] === "string" ? { description: out["description"] } : {}), ...(Array.isArray(out["tags"]) ? { tags: out["tags"] as string[] } : {}), ...(typeof out["when"] === "string" ? { when: out["when"] } : {}), ...(typeof out["basis"] === "string" && (MEMORY_BASES as readonly string[]).includes(out["basis"]) ? { basis: out["basis"] as MemoryBasis } : {}), ...(typeof out["source"] === "string" ? { source: out["source"] } : {}) };
}
