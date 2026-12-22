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
  const root = input.root === "" ? "" : `${input.root.replace(/^\/+|\/+$/g, "")}/`;
  const keyOf = (path: string) => (path.startsWith(root) ? path.slice(root.length) : path).replace(/\.md$/, "");
  const label = (from: string) => `${input.repo} ${from}`;
  const targets = new Set<string>();
  const links = new Map<string, string>();
  // A moved note's source is one file and nothing else, after the repository or a short name for it (the taste library was
  // moved with "PWM memory/wiki/…"); a note that only cites files among its sources is not one of them.
  for (const c of memory.list("./")) {
    const from = /^(\S+) (\S.*?\.md)(?: \([^()]*\))?$/.exec(c.source ?? "");
    if (from === null) continue;
    const path = from[2] as string;
    if (from[1] === input.repo || (root !== "" && path.startsWith(root))) links.set(keyOf(path), c.path);
  }
  for (const { from, to } of input.files) {
    if (!from.endsWith(".md") || !to.endsWith(".md")) throw new Error(`only .md notes are imported: ${from} -> ${to}`);
    if (targets.has(to) || memory.concept(to) !== undefined) throw new Error(`${to} is taken; nothing was imported`);
    targets.add(to);
    links.set(keyOf(from), to);
  }
  const notes: { from: string; to: string; note: SourceNote }[] = [];
  for (const { from, to } of input.files) {
    const text = await read(from);
    if (/\n… \(truncated at \d+ of \d+ characters\)$/.test(text)) throw new Error(`${from} is too long to read whole; nothing was imported`);
    notes.push({ from, to, note: parseNote(text) });
  }
  const unresolved = new Set<string>();
  const imported = notes.map(({ from, to, note }) => {
    const body = note.body.replace(/\[\[([^\]|#\n]+)(#[^\]|\n]*)?(\|[^\]\n]*)?\]\]/g, (whole, target: string, anchor = "", name = "") => {
      const path = links.get(target.trim().replace(/\.md$/, ""));
      if (path === undefined) unresolved.add(target.trim());
      return path === undefined ? whole : name === "" ? `${path}${anchor}` : `${name.slice(1)}(${path}${anchor})`;
    });
    write(to, { type: input.type, title: note.title ?? keyOf(from).split("/").at(-1) as string, ...(note.tags.length === 0 ? {} : { tags: note.tags }), basis: "observed", source: `${label(from)}${note.id === undefined ? "" : ` (${note.id})`}` }, body);
    return { path: to, chars: body.length };
  });
  return { imported, unresolved: [...unresolved].sort() };
}
