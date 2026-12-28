import type { MemoryConcept, OkfMemory } from "./okf.ts";

/** A note of another knowledge base: its frontmatter fields memory keeps, and the body as written. */
export type SourceNote = { title?: string; id?: string; tags: string[]; body: string };

/** Reads title, id and tags (inline or one per line) from the YAML head; everything after the head is the body, untouched. */
export function parseNote(text: string): SourceNote {
  const head = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (head === null) return { tags: [], body: text };
  const yaml = head[1] as string;
  const bare = (s: string) => s.trim().replace(/^(["'])(.*)\1$/, "$2");
  const one = (key: string) => {
    const m = new RegExp(`^${key}:[ \\t]*(\\S.*)$`, "m").exec(yaml);
    return m === null ? undefined : bare(m[1] as string);
  };
  const inline = /^tags:[ \t]*\[(.*)\][ \t]*$/m.exec(yaml);
  const block = /^tags:[ \t]*\r?\n((?:[ \t]*-[ \t]+.*(?:\r?\n|$))+)/m.exec(yaml);
  const tags = inline !== null ? (inline[1] as string).split(",") : block !== null ? (block[1] as string).split(/\r?\n/).map((l) => l.replace(/^[ \t]*-[ \t]+/, "")) : [];
  const title = one("title");
  const id = one("id");
  return { ...(title === undefined ? {} : { title }), ...(id === undefined ? {} : { id }), tags: tags.map(bare).filter((t) => t !== ""), body: text.slice(head[0].length).replace(/^\r?\n/, "") };
}

export type ImportFile = { from: string; to: string };

/**
 * Pairs of folders (both ending in "/") become pairs of their notes, each keeping its place under the folder. A note named
 * on its own keeps the target given to it. skipped: what a folder pair leaves behind (index.md, written anew for the
 * memory's own tree, and files that are not notes), so nothing is dropped unseen.
 */
export async function expandFolders(files: ImportFile[], paths: (folder: string) => Promise<string[]>): Promise<{ files: ImportFile[]; skipped: string[] }> {
  const out = files.filter((f) => !f.from.endsWith("/") && !f.to.endsWith("/"));
  const named = new Set(out.map((f) => f.from));
  const skipped: string[] = [];
  for (const { from, to } of files) {
    if (!from.endsWith("/") && !to.endsWith("/")) continue;
    if (!from.endsWith("/") || !to.endsWith("/")) throw new Error(`give two .md files or two folders ending in "/": ${from} -> ${to}`);
    const found = await paths(from);
    if (found.length === 0) throw new Error(`no files under ${from}`);
    for (const path of found) {
      if (named.has(path)) continue;
      if (!path.endsWith(".md") || path.endsWith("/index.md")) skipped.push(path);
      else {
        named.add(path);
        out.push({ from: path, to: to + path.slice(from.length) });
      }
    }
  }
  return { files: out, skipped };
}

/** The body with each wikilink links knows turned into the memory path; missing hears the others. */
function relink(body: string, links: ReadonlyMap<string, string>, missing: (target: string) => void = () => {}): string {
  return body.replace(/\[\[([^\]|#\n]+)(#[^\]|\n]*)?(\|[^\]\n]*)?\]\]/g, (whole, target: string, anchor = "", name = "") => {
    const path = links.get(target.trim().replace(/\.md$/, ""));
    if (path === undefined) missing(target.trim());
    return path === undefined ? whole : name === "" ? `${path}${anchor}` : `${name.slice(1)}(${path}${anchor})`;
  });
}

/** Points links that earlier imports of repo left as written at notes imported since. Returns the notes changed. */
export function relinkImported(memory: OkfMemory, repo: string, root: string): string[] {
  const links = importedLinks(memory, repo, root);
  return memory.list("./").flatMap((c) => {
    if (c.source?.startsWith(`${repo} `) !== true) return [];
    const old = memory.concept(c.path)?.body ?? "";
    const now = relink(old, links);
    if (now === old) return [];
    memory.patch(c.path, old, now);
    return [c.path];
  });
}

const rootOf = (root: string) => (root === "" ? "" : `${root.replace(/^\/+|\/+$/g, "")}/`);
const keyIn = (root: string, path: string) => (path.startsWith(root) ? path.slice(root.length) : path).replace(/\.md$/, "");

/** Wikilink target to memory path, for every note known by its source to come from repo. */
function importedLinks(memory: OkfMemory, repo: string, rootFolder: string): Map<string, string> {
  const root = rootOf(rootFolder);
  const links = new Map<string, string>();
  // A moved note's source is one file and nothing else, after the repository or a short name for it (the taste library was
  // moved with "PWM memory/wiki/…"); a note that only cites files among its sources is not one of them.
  for (const c of memory.list("./")) {
    const from = /^(\S+) (\S.*?\.md)(?: \([^()]*\))?$/.exec(c.source ?? "");
    if (from === null) continue;
    const path = from[2] as string;
    if (from[1] === repo || (root !== "" && path.startsWith(root))) links.set(keyIn(root, path), c.path);
  }
  return links;
}

/**
 * Copies notes of a GitHub repository into the memory as they are written. A model retyping hundreds of KB would cost its
 * size in output and drop or reword lines; here the text never passes through one. Every file is read and checked before
 * the first is written. Wikilinks are pointed at the imported notes, those of this call and of earlier ones (known by
 * their source); a link to a note not in memory stays as written and is reported.
 */
export async function importNotes(
  memory: OkfMemory,
  read: (path: string) => Promise<string>,
  write: (path: string, concept: MemoryConcept, body: string) => unknown,
  input: { repo: string; root: string; type: string; files: ImportFile[] },
): Promise<{ imported: { path: string; chars: number }[]; unresolved: string[] }> {
  const keyOf = (path: string) => keyIn(rootOf(input.root), path);
  const label = (from: string) => `${input.repo} ${from}`;
  const targets = new Set<string>();
  const links = importedLinks(memory, input.repo, input.root);
  for (const { from, to } of input.files) {
    if (!from.endsWith(".md") || !to.endsWith(".md")) throw new Error(`only .md notes are imported: ${from} -> ${to}`);
    const place = memory.current(to);
    memory.assertNote(place);
    if (targets.has(place) || memory.concept(place) !== undefined) throw new Error(`${to} is taken; nothing was imported`);
    targets.add(place);
    links.set(keyOf(from), to);
  }
  const notes: { from: string; to: string; note: SourceNote }[] = [];
  for (const { from, to } of input.files) {
    notes.push({ from, to, note: parseNote(await read(from)) });
  }
  const unresolved = new Set<string>();
  const imported = notes.map(({ from, to, note }) => {
    const body = relink(note.body, links, (target) => unresolved.add(target));
    write(to, { type: input.type, title: note.title ?? keyOf(from).split("/").at(-1) as string, ...(note.tags.length === 0 ? {} : { tags: note.tags }), basis: "observed", source: `${label(from)}${note.id === undefined ? "" : ` (${note.id})`}` }, body);
    return { path: to, chars: body.length };
  });
  return { imported, unresolved: [...unresolved].sort() };
}

/**
 * importNotes for whole folders too, all or nothing: check hears every note (it throws on text memory may not hold) before the
 * first is written, and earlier notes of repo then get the links they were missing.
 */
export async function importRepository(
  memory: OkfMemory,
  github: { file(repo: string, path: string): Promise<string>; paths(repo: string, folder: string): Promise<string[]> },
  check: (path: string, concept: MemoryConcept, body: string) => void,
  { repo, root, type, files }: { repo: string; root: string; type: string; files: ImportFile[] },
): Promise<Awaited<ReturnType<typeof importNotes>> & { relinked: string[]; skipped: string[] }> {
  const passed: { path: string; concept: MemoryConcept; body: string }[] = [];
  const all = await expandFolders(files, (folder) => github.paths(repo, folder));
  const done = await importNotes(memory, (path) => github.file(repo, path), (path, concept, body) => {
    check(path, concept, body);
    passed.push({ path, concept, body });
  }, { repo, root, type, files: all.files });
  for (const { path, concept, body } of passed) memory.write(path, concept, body);
  return { ...done, relinked: relinkImported(memory, repo, root), skipped: all.skipped };
}
