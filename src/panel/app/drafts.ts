// Unsent text by thread ("" for a new chat), kept outside the views: it waits while another thread is shown (the box of a
// canvas beside a page, WorkAsk, keeps its own under "canvas:" and the id). It sits in the tab's sessionStorage, so the
// reload that follows a deploy (api.ts) brings it back.

const KEY = "rhobot.drafts";
type Store = Pick<Storage, "getItem" | "setItem">;

function stored(store: Store | undefined): [string, string][] {
  try {
    const all = JSON.parse(store?.getItem(KEY) ?? "[]") as unknown;
    return Array.isArray(all) ? all.filter((d): d is [string, string] => Array.isArray(d) && typeof d[0] === "string" && typeof d[1] === "string") : [];
  } catch (e) {
    if (e instanceof SyntaxError) return [];
    throw e;
  }
}

export function createDrafts(store: Store | undefined) {
  const drafts = new Map(stored(store));
  const hearing = new Set<(id: string, text: string) => void>();
  const draftOf = (id: string) => drafts.get(id) ?? "";
  return {
    draftOf,
    keepDraft(id: string, text: string) {
      if (draftOf(id) === text) return;
      if (text === "") drafts.delete(id);
      else drafts.set(id, text);
      try {
        store?.setItem(KEY, JSON.stringify([...drafts]));
      } catch (e) {
        // A paste past the browser's quota: typing goes on, and only a reload would lose it.
        if (!(e instanceof DOMException)) throw e;
      }
      for (const hear of [...hearing]) hear(id, text);
    },
    /** Calls hear with every change of a draft; returns what stops it. */
    onDraft(hear: (id: string, text: string) => void): () => void {
      hearing.add(hear);
      return () => void hearing.delete(hear);
    },
  };
}

export const { draftOf, keepDraft, onDraft } = createDrafts(typeof document === "undefined" ? undefined : sessionStorage);

type Field = { value?: unknown; isContentEditable?: boolean; querySelector(selector: string): unknown };
/** Whether the focused element is a text field with something in it: an input, a textarea, or the chat's editor (a contenteditable, whose placeholder is an element inside it). */
export function holdsText(el: Field | null): boolean {
  if (el === null) return false;
  if (el.isContentEditable === true) return el.querySelector(".cm-placeholder") === null;
  return typeof el.value === "string" && el.value.trim() !== "";
}
