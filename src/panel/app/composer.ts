// The chat composer: a CodeMirror 6 editor over the message's markdown text. One editor does the wrapping, the caret,
// IME composition and the highlighting in every browser (a textarea with a painted backdrop wrapped lines differently
// from the backdrop in Firefox, so the caret drifted off the visible text on each soft wrap).
// Mentions: typing @ lists the user's repos, picking one writes @owner/repo; typing # lists threads (id or title) and
// writes #<thread id>. A finished mention (a known repo or thread) is one unit: Backspace removes it whole.
// Enter sends, Shift+Enter breaks the line; while the mention list is open Enter and Tab pick.

import { acceptCompletion, autocompletion, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, insertNewline } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { EditorState, Prec } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, keymap, MatchDecorator, placeholder, tooltips, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import type { Hint } from "../feedforward.ts";
import { feedforward } from "./hints.ts";

// Thread candidates for #-mentions: the sidebar's live then ended threads, re-read at most every 15 seconds.
type Cand = { insert: string; label: string; hint?: string };
let threads: { at: number; list: Cand[] } | null = null;
const loadThreads = async (): Promise<Cand[]> => {
  if (threads && Date.now() - threads.at < 15_000) return threads.list;
  type Row = { node: { id: string; title?: string; open: boolean } };
  type Side = { live?: Row[]; ended?: Row[] };
  const d: Side = await fetch("/api/sidebar").then((r): Promise<Side> | Side => (r.ok ? (r.json() as Promise<Side>) : {})).catch((): Side => ({}));
  const rows = [...(d.live ?? []), ...(d.ended ?? [])];
  const here = /^\/threads\/([^/]+)/.exec(location.pathname)?.[1];
  const list = rows.filter((r) => /^[0-9a-f]{8}$/.test(r.node.id) && r.node.id !== here)
    .map((r) => ({ insert: `#${r.node.id}`, label: `#${r.node.id}`, hint: `${r.node.title ?? ""}${r.node.open ? "" : " (ended)"}`.trim() }));
  threads = { at: Date.now(), list };
  return list;
};

let repos: string[] | null = null;
let reposLoading: Promise<string[]> | null = null;
const loadRepos = () =>
  reposLoading ??
  (reposLoading = fetch("/api/github/repos")
    .then((r) => (r.ok ? (r.json() as Promise<string[]>) : []))
    .catch(() => [] as string[])
    .then((list) => (repos = list)));
const knownRepo = (name: string) => !!repos && repos.some((r) => r.toLowerCase() === name.toLowerCase());
const knownThread = (id: string) => !!threads && threads.list.some((c) => c.insert === `#${id}`);

// @ after a word, @, ., / or - is part of an address; # after a word, &, / or # is a fragment, an entity or a heading.
const mentions = async (ctx: CompletionContext): Promise<CompletionResult | null> => {
  const m = ctx.matchBefore(/[@#][^\s@#]*/);
  if (!m) return null;
  const prev = ctx.state.sliceDoc(Math.max(0, m.from - 1), m.from);
  const kind = m.text[0] === "@" ? "repo" : "thread";
  if (kind === "repo" ? /[\w@./-]/.test(prev) || !/^@[\w.-]*(?:\/[\w.-]*)?$/.test(m.text) : /[\w&/#]/.test(prev)) return null;
  const q = m.text.slice(1).toLowerCase();
  const starts = (s: string | undefined) => Number((s ?? "").toLowerCase().startsWith(q));
  // Threads match on id or title, in the sidebar's order (live first); repos on name, prefix matches first.
  const items: Cand[] = kind === "thread"
    ? (await loadThreads()).filter((c) => c.insert.slice(1).startsWith(q) || (c.hint ?? "").toLowerCase().includes(q)).slice(0, 8)
    : (repos ?? (await loadRepos())).filter((r) => r.toLowerCase().includes(q))
        .sort((a, b) => starts(b) - starts(a) || starts(b.split("/")[1]) - starts(a.split("/")[1]))
        .slice(0, 8)
        .map((r) => ({ insert: `@${r}`, label: `@${r}` }));
  if (items.length === 0) return null;
  const spaced = /^\s/.test(ctx.state.sliceDoc(ctx.pos, ctx.pos + 1));
  return {
    from: m.from,
    filter: false,
    options: items.map((c, i) => ({ label: c.label, ...(c.hint ? { detail: c.hint } : {}), apply: spaced ? c.insert : `${c.insert} `, boost: -i })),
  };
};

// Finished mentions are styled and atomic (the caret steps over them, Backspace takes them whole).
const mentionMark = Decoration.mark({ class: "cm-mention" });
const mentionDeco = new MatchDecorator({
  regexp: /(?<![\w@./-])@([A-Za-z0-9][A-Za-z0-9-]{0,38}\/[\w.-]*[\w-])|(?<![\w&/#])#([0-9a-f]{8})(?![\w-])/g,
  decorate: (add, from, to, match) => {
    if (match[1] ? knownRepo(match[1]) : match[2] && knownThread(match[2])) add(from, to, mentionMark);
  },
});
const mentionPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = mentionDeco.createDeco(view);
    }
    update(u: ViewUpdate) {
      this.decorations = mentionDeco.updateDeco(u, this.decorations);
    }
  },
  {
    decorations: (p) => p.decorations,
    provide: (p) => EditorView.atomicRanges.of((view) => view.plugin(p)?.decorations ?? Decoration.none),
  },
);

const style = HighlightStyle.define([
  { tag: t.monospace, background: "rgba(127,127,127,.22)", borderRadius: "3px" },
  { tag: t.heading, color: "#7c3aed", fontWeight: "600" },
  { tag: t.strong, color: "#c2410c", fontWeight: "600" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: [t.link, t.url], color: "#2563eb", textDecoration: "underline" },
]);

const theme = EditorView.theme({
  "&": { flex: "1", minWidth: "0", font: "inherit", color: "var(--text)", background: "transparent" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "inherit", lineHeight: "inherit", maxHeight: "40dvh", overflow: "auto" },
  ".cm-content": { padding: ".375rem .5rem", minHeight: "1.5em", caretColor: "var(--text)" },
  ".cm-line": { padding: "0" },
  ".cm-placeholder": { color: "var(--muted)" },
  ".cm-mention": { color: "#15803d", background: "rgba(22,163,74,.14)", borderRadius: "3px" },
  ".cm-tooltip-autocomplete": { border: "1px solid var(--border-strong)", borderRadius: "var(--radius-sm)", background: "var(--surface)", overflow: "hidden" },
  ".cm-tooltip-autocomplete > ul > li": { padding: ".25rem .6rem" },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": { background: "var(--accent)", color: "#fff" },
  ".cm-completionDetail": { opacity: "0.6", fontStyle: "normal", marginLeft: ".5em" },
});

/** Unsent text by thread ("" for a new chat), kept outside the views: it waits while another thread is shown, and is the same in the chat window and in the canvas's box, which take over from each other (beside a page the box keeps its own under "canvas:" and the id). */
const drafts = new Map<string, string>();
const hearing = new Set<(id: string, text: string) => void>();
export const draftOf = (id: string) => drafts.get(id) ?? "";
export function keepDraft(id: string, text: string) {
  if (draftOf(id) === text) return;
  if (text === "") drafts.delete(id);
  else drafts.set(id, text);
  for (const hear of [...hearing]) hear(id, text);
}
/** Calls hear with every change of a draft, whichever box it was typed in; returns what stops it. */
export function onDraft(hear: (id: string, text: string) => void): () => void {
  hearing.add(hear);
  return () => void hearing.delete(hear);
}

export type Composer = {
  readonly value: string;
  /** Replace the text (a draft restored, the box cleared after a send); the caret goes to the end. */
  set(text: string): void;
  focus(): void;
  dispose(): void;
};

/** Where the mention list and the hint cards may open: on the screen, and in a chat window inside it, which would cut them off. */
const listRoom = (view: EditorView) => {
  const page = document.documentElement;
  const win = view.dom.closest(".chat-win")?.getBoundingClientRect();
  return { left: Math.max(0, win?.left ?? 0), top: Math.max(0, win?.top ?? 0), right: Math.min(page.clientWidth, win?.right ?? Infinity), bottom: Math.min(page.clientHeight, win?.bottom ?? Infinity) };
};

export function createComposer(host: HTMLElement, opts: {
  /** Which draft (keepDraft) it shows and writes. */
  draft: string;
  placeholder: string;
  onSubmit(): void;
  /** Files pasted or dropped into the editor; true when they were taken (the editor then ignores the event). */
  onFiles(files: FileList | null | undefined): boolean;
  /** Which words of the text typed so far are open to a guess; without it nothing is marked. */
  hints?(text: string): Promise<Hint[]>;
}): Composer {
  void loadRepos();
  void loadThreads();
  const start = draftOf(opts.draft);
  const view = new EditorView({
    parent: host,
    state: EditorState.create({
      doc: start,
      selection: { anchor: start.length },
      extensions: [
        history(),
        EditorView.lineWrapping,
        placeholder(opts.placeholder),
        markdown({ base: markdownLanguage }),
        syntaxHighlighting(style),
        mentionPlugin,
        opts.hints ? feedforward(opts.hints) : [],
        autocompletion({ override: [mentions], icons: false }),
        // Below the completion keymap (highest), above the defaults: Enter sends unless the mention list takes it.
        Prec.high(keymap.of([
          { key: "Enter", run: () => (opts.onSubmit(), true) },
          { key: "Shift-Enter", run: insertNewline },
          { key: "Tab", run: acceptCompletion },
        ])),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        EditorView.domEventHandlers({
          paste: (e) => {
            if (!opts.onFiles(e.clipboardData?.files)) return false;
            e.preventDefault();
            return true;
          },
          // Taken here, not by the form around it: the editor would otherwise read a dropped file in as text.
          drop: (e) => {
            if (!opts.onFiles(e.dataTransfer?.files)) return false;
            e.preventDefault();
            e.stopPropagation();
            return true;
          },
        }),
        EditorView.updateListener.of((u) => {
          if (u.docChanged) keepDraft(opts.draft, u.state.doc.toString());
        }),
        tooltips({ tooltipSpace: listRoom }),
        EditorView.contentAttributes.of({ "aria-label": opts.placeholder }),
        theme,
      ],
    }),
  });
  const set = (text: string) => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: { anchor: text.length } });
  // The same draft typed in the other box, sent from there, or put back after a send that failed.
  const deaf = onDraft((id, text) => {
    if (id === opts.draft && view.state.doc.toString() !== text) set(text);
  });
  return {
    get value() {
      return view.state.doc.toString();
    },
    set,
    focus() {
      view.focus();
    },
    dispose() {
      deaf();
      view.destroy();
    },
  };
}
