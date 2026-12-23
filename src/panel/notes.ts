/**
 * One document of the 노트 tree. id is its memory path without ".md": a folder is a document too, whose text is the
 * index.md in it (or the .md file beside it with its name), so documents nest inside documents. uuid is what it is known by
 * wherever it is moved (none: a folder with no text of its own); id is its place in the tree now.
 */
export type NoteRef = { id: string; title: string; uuid?: string };
export type NoteNode = NoteRef & { kids: boolean };
/** A document opened: file is the memory file its body comes from (none: a folder with no text of its own). */
export type NotePage = NoteNode & { file?: string; body: string; edited?: string; source?: string; crumbs: NoteRef[]; children: NoteNode[]; links: Record<string, NoteRef> };
/** A search hit, with the titles of the documents above it. */
export type NoteHit = NoteRef & { where: string };

/** A document's address on the page: by uuid, so it still opens after a move. */
export const noteHash = (n: { id: string; uuid?: string }): string => `#${n.uuid ?? encodeURI(n.id)}`;

/** Folders with a page or a prompt section of their own: rhobot's always-on blocks and skills, the to-dos, the word filter. */
const HIDDEN = new Set(["blocks", "skills", "todo", "private"]);

/** Whether the 노트 page may show this memory path. */
export function noteVisible(path: string): boolean {
  const parts = path.split("/");
  return parts.length > 1 && path.endsWith(".md") && !parts.some((p) => p === "" || p.startsWith(".") || p.includes("\\")) && !HIDDEN.has(parts[0] as string);
}

/** Whether the work pane may open this memory path to read: the 노트 page's documents, and rhobot's blocks and skills. */
export const noteOpens = (path: string): boolean => noteVisible(path) || /^(?:blocks|skills)\/[^./\\][^/\\]*\.md$/.test(path);

/** The document a memory file is: an index.md is its folder's. */
export const noteId = (path: string): string => path.replace(/(?:\/index)?\.md$/, "");

/** A title as the tree and a page link show it: without the explanation in brackets at its end. */
export const shortTitle = (title: string): string => title.replace(/\s*[(（][^()（）]*(?:\([^()]*\)[^()（）]*)*[)）]\s*$/, "") || title;

/** Memory paths written in a text. */
const PATHS = /(?:[\p{L}\p{N}_.-]+\/)+[\p{L}\p{N}_.-]+?\.md/gu;
export const notePaths = (text: string): string[] => [...new Set(text.match(PATHS) ?? [])];

const esc = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Memory paths in a note's rendered HTML become links named by the document's title, when it exists. Other tags and links stay as they are. */
export function linkNotes(html: string, links: NotePage["links"]): string {
  let inLink = 0;
  return html.replace(/<code>([^<]*)<\/code>/g, (all, c: string) => (links[c] ? c : all)).split(/(<[^>]*>)/).map((part) => {
    if (part.startsWith("<")) {
      if (/^<a[\s>]/i.test(part)) inLink++;
      else if (/^<\/a>/i.test(part)) inLink = Math.max(0, inLink - 1);
      return part;
    }
    if (inLink > 0) return part;
    return part.replace(PATHS, (path) => {
      const to = links[path];
      return to === undefined ? path : `<a class="note-link" href="${esc(noteHash(to))}" title="${esc(path)}">${esc(shortTitle(to.title))}</a>`;
    });
  }).join("");
}

/**
 * A note's body cut into blocks (a heading, a paragraph, one list item, a quote, a table, a fence), each with its place in
 * the text. depth and mark: a list item's nesting and its marker ("-", "3."); done: a checkbox item.
 */
export type NoteBlock = { from: number; to: number; kind: "text" | "item"; text: string; depth: number; mark: string; done?: boolean };
const ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
/** What a new list item right after this one starts with ("  - ", "4. ", "- [ ] "); "" after anything else. */
export function nextMark(source: string): string {
  const m = /^(\s*)([-*+]|(\d+)([.)]))(\s+)(\[[ xX]\]\s+)?/.exec(source);
  return m ? `${m[1]}${m[3] === undefined ? m[2] : `${Number(m[3]) + 1}${m[4]}`}${m[5]}${m[6] === undefined ? "" : "[ ] "}` : "";
}
/** Whether a block's source is a list item with nothing written in it yet. */
export const bareMark = (source: string): boolean => /^\s*(?:[-*+]|\d+[.)])(?:\s+(?:\[[ xX]\])?\s*)?$/.test(source);

const alone = (line: string) => /^#{1,4}\s/.test(line) || /^---+\s*$/.test(line);
const starts = (line: string) => alone(line) || /^```/.test(line) || /^>/.test(line) || /^\s*\|.*\|\s*$/.test(line) || ITEM.test(line);
export function noteBlocks(body: string): NoteBlock[] {
  const lines = body.split("\n");
  const at: number[] = [];
  let pos = 0;
  for (const l of lines) {
    at.push(pos);
    pos += l.length + 1;
  }
  const out: NoteBlock[] = [];
  let indents: number[] = [];
  for (let i = 0; i < lines.length; ) {
    const line = lines[i] as string;
    if (line.trim() === "") {
      i++;
      continue;
    }
    const first = i++;
    const next = () => lines[i] as string;
    const item = ITEM.exec(line);
    if (item) {
      const indent = (item[1] as string).replace(/\t/g, "  ").length;
      while (indents.length > 0 && indent < (indents.at(-1) as number)) indents.pop();
      if (indents.length === 0 || indent > (indents.at(-1) as number)) indents.push(indent);
      while (i < lines.length && next().trim() !== "" && /^\s/.test(next()) && !ITEM.test(next())) i++;
      const text = [item[3] as string, ...lines.slice(first + 1, i).map((l) => l.trim())].join(" ");
      const box = /^\[([ xX])\]\s+/.exec(text);
      out.push({ from: at[first] as number, to: (at[i - 1] as number) + (lines[i - 1] as string).length, kind: "item", text: box ? text.slice(box[0].length) : text, depth: indents.length - 1, mark: item[2] as string, ...(box ? { done: box[1] !== " " } : {}) });
      continue;
    }
    indents = [];
    if (/^```/.test(line)) {
      while (i < lines.length && !/^```/.test(next())) i++;
      if (i < lines.length) i++;
    } else if (/^>/.test(line)) while (i < lines.length && /^>/.test(next())) i++;
    else if (/^\s*\|.*\|\s*$/.test(line)) while (i < lines.length && /^\s*\|.*\|\s*$/.test(next())) i++;
    else if (!alone(line)) while (i < lines.length && next().trim() !== "" && !starts(next())) i++;
    const to = (at[i - 1] as number) + (lines[i - 1] as string).length;
    out.push({ from: at[first] as number, to, kind: "text", text: body.slice(at[first], to), depth: 0, mark: "" });
  }
  return out;
}
