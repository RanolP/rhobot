import { existsSync, readdirSync, statSync } from "node:fs";
import type { OkfMemory } from "../memory/okf.ts";
import { UUID } from "../memory/okf-form.ts";
import { type NoteHit, noteId, type NoteNode, noteOpens, type NotePage, notePaths, type NoteRef, noteVisible } from "./notes.ts";

/** What the top folders are called for the user; a folder with an index.md is called by that document's title. */
const NAMES: Record<string, string> = {
  wiki: "위키", notes: "노트", news: "소식", research: "조사", taste: "취향", bookmarks: "북마크", games: "게임", design: "디자인", discord: "디스코드", prepared: "준비해 둔 초안", mail: "메일", stats: "통계", tumblbug: "텀블벅", accounts: "계정", hobby: "취미", testflight: "TestFlight", decisions: "결정", projects: "프로젝트", "whats-new": "What's New", people: "사람", work: "업무", personal: "개인",shopping: "쇼핑", donations: "후원", memos: "메모", reviews: "회고", ideas: "아이디어", gear: "장비", drive: "드라이브", newsletters: "뉴스레터", "skill-cases": "스킬 사례", watch: "지켜보기", insights: "통찰", experiments: "실험", stickers: "스티커",
};
/** The folders that come before the others, which go by name. */
const FIRST = ["work", "personal", "rhobot", "wiki", "notes"];

/** Every id taken here may be a document's uuid, its place in the tree, or a place it had. */
export type NoteTree = {
  /** The documents right under one ("" for the top). */
  children: (id: string) => NoteNode[];
  page: (id: string) => NotePage | undefined;
  /** page, and rhobot's blocks and skills besides: to look at only, as they have no place in the tree. */
  peek: (id: string) => NotePage | undefined;
  /** Where a document is now; an id that leads nowhere comes back as it is. */
  place: (id: string) => string;
  search: (query: string) => NoteHit[];
  /** Moves when a document is made or removed anywhere, or the text of this one changes. */
  stamp: (id: string) => unknown;
  /** The user's own edit on the page: old at that place of the text becomes text. false: that part changed meanwhile. */
  edit: (id: string, at: number, old: string, text: string) => boolean;
  rename: (id: string, title: string) => void;
  /** A new, empty document inside another; returns its id. */
  create: (parent: string, title: string) => string;
};

/** The shared memory as a tree of documents: folders and files read where they are, one level at a time. */
export function noteTree(memory: OkfMemory): NoteTree {
  const shown = (id: string) => noteVisible(id.includes("/") ? `${id}.md` : `${id}/x.md`);
  const isDir = (id: string) => existsSync(`${memory.root}/${id}`) && statSync(`${memory.root}/${id}`).isDirectory();
  const fileOf = (id: string) => [`${id}.md`, `${id}/index.md`].find((p) => noteVisible(p) && existsSync(`${memory.root}/${p}`));
  /** Whether a folder has any document at any depth: a move leaves the old folders behind, empty. */
  const holds = (id: string): boolean =>
    readdirSync(`${memory.root}/${id}`, { withFileTypes: true }).some((e) => !e.name.startsWith(".") && (e.isDirectory() ? holds(`${id}/${e.name}`) : e.name.endsWith(".md")));
  /** Names under a folder: its folders that hold a document, and its files other than its own text. */
  const names = (id: string): string[] => {
    if (id !== "" && !isDir(id)) return [];
    const found = readdirSync(id === "" ? memory.root : `${memory.root}/${id}`, { withFileTypes: true })
      .filter((e) => (e.isDirectory() && !e.name.startsWith(".") && holds(id === "" ? e.name : `${id}/${e.name}`)) || (id !== "" && e.name.endsWith(".md") && e.name !== "index.md"))
      .map((e) => (e.isDirectory() ? e.name : e.name.slice(0, -3)));
    return [...new Set(found)].filter((n) => shown(id === "" ? n : `${id}/${n}`));
  };
  /** Where the document is now. */
  const place = (ref: string): string => {
    if (UUID.test(ref)) {
      try {
        return noteId(memory.current(ref));
      } catch {
        return ref;
      }
    }
    if (ref === "" || !shown(ref) || names(ref).length > 0 || fileOf(ref) !== undefined) return ref;
    const moved = [`${ref}.md`, `${ref}/index.md`].map((p) => memory.current(p)).find((p) => existsSync(`${memory.root}/${p}`));
    return moved === undefined ? ref : noteId(moved);
  };
  const refOf = (id: string): NoteRef => {
    const file = fileOf(id);
    const name = id.split("/").at(-1) as string;
    const c = file === undefined ? undefined : memory.concept(file);
    // A folder's own text is often titled as its list of contents: in the tree it is the folder.
    return { id, title: c?.title?.replace(/(?<=\S)\s+(?:목차|색인)$/, "") ?? NAMES[id] ?? name, ...(c?.uuid === undefined ? {} : { uuid: c.uuid }) };
  };
  const node = (id: string): NoteNode => ({ ...refOf(id), kids: names(id).length > 0 });
  const rank = (id: string) => (FIRST.includes(id) ? FIRST.indexOf(id) : FIRST.length);
  const dated = (id: string) => /(?:^|\/)\d{4}-[^/]*$/.test(id);
  const children = (id: string): NoteNode[] =>
    names(id)
      .map((n) => node(id === "" ? n : `${id}/${n}`))
      // Named by date: the latest first. The rest by title.
      .sort((a, b) => rank(a.id) - rank(b.id) || (dated(a.id) && dated(b.id) ? b.id.localeCompare(a.id) : a.title.localeCompare(b.title, "ko", { numeric: true })));
  const above = (id: string) => {
    const parts = id.split("/");
    return parts.slice(1).map((_, i) => parts.slice(0, i + 1).join("/")).map(refOf);
  };
  const page = (id: string): NotePage | undefined => {
    if (!shown(id)) return undefined;
    const file = fileOf(id);
    if (file === undefined && !isDir(id)) return undefined;
    const c = file === undefined ? undefined : memory.concept(file);
    const body = c?.body ?? "";
    const links = Object.fromEntries(notePaths(body).filter((p) => noteVisible(p) && existsSync(`${memory.root}/${p}`)).map((p) => {
      const to = memory.concept(p);
      return [p, { id: noteId(p), title: to?.title ?? p, ...(to?.uuid === undefined ? {} : { uuid: to.uuid }) }];
    }));
    return { ...node(id), ...(file === undefined ? {} : { file }), body, ...(c?.edited === undefined ? {} : { edited: c.edited.slice(0, 10) }), ...(c?.source === undefined ? {} : { source: c.source }), crumbs: above(id), children: children(id), links };
  };
  const peek = (id: string): NotePage | undefined => {
    const c = noteVisible(`${id}.md`) || !noteOpens(`${id}.md`) ? undefined : memory.concept(`${id}.md`);
    return c === undefined ? page(id) : { id, title: c.title ?? (id.split("/").at(-1) as string), kids: false, body: c.body, crumbs: [], children: [], links: {} };
  };
  const folders = (id: string): string[] =>
    readdirSync(`${memory.root}/${id}`, { withFileTypes: true }).filter((e) => e.isDirectory() && shown(`${id}${e.name}`)).flatMap((e) => [`${id}${e.name}`, ...folders(`${id}${e.name}/`)]);
  /** The file a document's text is written to; a folder with none gets its index.md. */
  const writable = (id: string): string => {
    if (page(id) === undefined) throw new Error(`no document ${id}`);
    const file = fileOf(id);
    if (file !== undefined) return file;
    memory.write(`${id}/index.md`, { type: "note", title: refOf(id).title }, "");
    return `${id}/index.md`;
  };
  return {
    children: (id) => children(place(id)),
    page: (id) => page(place(id)),
    peek: (id) => peek(place(id)),
    place,
    edit: (id, at, old, text) => memory.editAt(writable(place(id)), at, old, text),
    rename: (id, title) => memory.retitle(writable(place(id)), title),
    create: (inside, title) => {
      const parent = place(inside);
      if (page(parent) === undefined) throw new Error(`no document ${parent}`);
      const slug = title.normalize("NFC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "doc";
      const taken = (id: string) => id.endsWith("/index") || fileOf(id) !== undefined || isDir(id);
      let id = `${parent}/${slug}`;
      for (let n = 2; taken(id); n++) id = `${parent}/${slug}-${n}`;
      memory.write(`${id}.md`, { type: "note", title, basis: "told" }, "");
      return id;
    },
    search: (query) => memory.search(query, 200).filter((c) => noteVisible(c.path)).slice(0, 50).map((c) => {
      const id = noteId(c.path);
      return { ...refOf(id), title: c.title ?? c.path, where: above(id).map((x) => x.title).join(" / ") };
    }),
    stamp: (id) => [id === "" ? undefined : page(place(id)), folders("").map((f) => statSync(`${memory.root}/${f}`).mtimeMs)],
  };
}
