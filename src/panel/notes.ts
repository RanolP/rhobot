/** One row of the 노트 list: a memory concept without its body. */
export type NoteRow = { path: string; title: string; description?: string; edited?: string };
/** An open note: its body is markdown. */
export type Note = NoteRow & { source?: string; body: string };

/** Folders with a page or a prompt section of their own: rhobot's always-on blocks and skills, the to-dos, the word filter. */
const HIDDEN = new Set(["blocks", "skills", "todo", "private"]);

/** Whether the 노트 page may show this memory path. */
export function noteVisible(path: string): boolean {
  const parts = path.split("/");
  return parts.length > 1 && path.endsWith(".md") && !parts.some((p) => p === "" || p.startsWith(".") || p.includes("\\")) && !HIDDEN.has(parts[0] as string);
}

/** Memory paths written in a note's rendered HTML become buttons that open that note, when it exists. Tags and links stay as they are. */
export function linkNotes(html: string, exists: (path: string) => boolean): string {
  let inLink = 0;
  return html.split(/(<[^>]*>)/).map((part) => {
    if (part.startsWith("<")) {
      if (/^<a[\s>]/i.test(part)) inLink++;
      else if (/^<\/a>/i.test(part)) inLink = Math.max(0, inLink - 1);
      return part;
    }
    if (inLink > 0) return part;
    return part.replace(/(?:[\p{L}\p{N}_.-]+\/)+[\p{L}\p{N}_.-]+?\.md/gu, (path) => (exists(path) ? `<button type="button" class="note-link" data-note="${path}">${path}</button>` : path));
  }).join("");
}
