/**
 * The work pane (작업 화면): what rhobot is doing now, as a desk per running thing (a thread's turn, a coding task) with a
 * window for each kind of tool it used there.
 * Pure functions only: the app bundles this file too, so what needs the server's own code comes in as an argument.
 */
import type { Layout } from "./desk.ts";
import type { Req } from "./log-types.ts";
import { noteId, noteOpens } from "./notes.ts";
import { type ToolFile, toolUse, type ToolUse } from "./tool-fs.ts";

/** The windows a desk can have. A call belongs to exactly one. */
export type WorkApp = "terminal" | "editor" | "browser" | "web" | "memory" | "tools";

/** Looking through code is the editor's search, not something typed in a terminal. */
const SEARCH = new Set(["Grep", "Glob", "lsp"]);
const EDITS = new Set(["Read", "Edit", "Write", "NotebookEdit"]);
const SHELL = new Set(["Bash", "git", "self_check"]);
/** What a code search looks for; undefined for any other call. */
export function searchOf(tool: string, input: Record<string, unknown>): string | undefined {
  if (tool === "Grep" || tool === "Glob") return typeof input["pattern"] === "string" ? input["pattern"] : undefined;
  if (tool !== "git" || input["command"] !== "grep" || !Array.isArray(input["args"])) return undefined;
  return input["args"].find((a): a is string => typeof a === "string" && !a.startsWith("-"));
}
/** The window a tool (its short name) is used in; what has no window of its own goes to the toolbox. */
export function appOf(tool: string, input: Record<string, unknown> = {}): WorkApp {
  if (SEARCH.has(tool) || EDITS.has(tool) || searchOf(tool, input) !== undefined) return "editor";
  if (SHELL.has(tool)) return "terminal";
  if (tool.startsWith("browser_")) return "browser";
  if (/^(WebSearch|WebFetch|(parallel-search__)?web_\w+|executor__parallel|x_search)$/.test(tool)) return "web";
  if (tool === "recall" || tool.startsWith("memory_") || tool.startsWith("skill_")) return "memory";
  return "tools";
}

/** The document a memory call opens (its id, as noteId gives it) or the words it looks for; wrote: it changes the document. */
export function docOf(tool: string, input: Record<string, unknown>): { doc?: string; find?: string; wrote?: true } {
  const s = (key: string) => (typeof input[key] === "string" && input[key] !== "" ? (input[key] as string) : undefined);
  const at = (path: string | undefined, wrote: boolean) => (path === undefined ? {} : { doc: noteId(path.replace(/^\/+|\/+$/g, "")), ...(wrote ? { wrote: true as const } : {}) });
  if (tool === "recall") {
    if (s("source") !== "memory") return {};
    const find = s("query");
    return s("path") !== undefined ? at(s("path"), false) : find === undefined ? {} : { find };
  }
  if (tool.startsWith("skill_")) return s("name") === undefined ? {} : at(`skills/${s("name")}.md`, tool !== "skill_read");
  if (tool.startsWith("memory_block_")) return s("label") === undefined ? {} : at(`blocks/${s("label")}.md`, true);
  if (tool === "memory_move") {
    const to = Array.isArray(input["moves"]) ? (input["moves"].at(-1) as { to?: unknown } | undefined)?.to : undefined;
    return at(typeof to === "string" ? to : undefined, true);
  }
  return tool.startsWith("memory_") ? at(s("path"), true) : {};
}

/** One line of the memory window's tree. doc: it can be opened; folder: others are in it. */
export type DocRow = { id: string; name: string; depth: number; doc: boolean; folder: boolean };
/** Documents as the rows of a tree, each folder above what is in it, folders before documents. */
export function docRows(ids: readonly string[]): DocRow[] {
  const docs = new Set(ids.filter((id) => id !== ""));
  const kids = new Map<string, Set<string>>();
  for (const id of docs) {
    const parts = id.split("/");
    parts.forEach((_, i) => {
      const up = parts.slice(0, i).join("/");
      kids.set(up, (kids.get(up) ?? new Set()).add(parts.slice(0, i + 1).join("/")));
    });
  }
  const under = (up: string, depth: number): DocRow[] =>
    [...(kids.get(up) ?? [])]
      .sort((a, b) => Number(kids.has(b)) - Number(kids.has(a)) || a.localeCompare(b, "ko", { numeric: true }))
      .flatMap((id) => [{ id, name: id.split("/").at(-1) as string, depth, doc: docs.has(id), folder: kids.has(id) }, ...under(id, depth + 1)]);
  return under("", 0);
}

/** Something the pane can show: a thread's session or a coding task. threadId: the chat it belongs to. */
export type WorkSource = { id: string; kind: "thread" | "task"; threadId: string; title: string; running: boolean };

export type WorkEntry = { id: string } & (
  /** What started the calls below it: the message or event the turn answers. */
  | { kind: "turn"; at: string; text: string }
  /**
   * One tool call, in the window app. cmd: typed at the prompt (a shell command, git); otherwise verb and target say it.
   * diff: the lines an edit took out and put in, with a little around them. out: what came back, its first lines, with
   * the remaining lines in rest; cut: the stored result itself was cut short. pending: it has not come back.
   * doc, find, wrote: what a memory call opens, looks for, changes (docOf); find is also a code search's words.
   * use: what a call of the toolbox does there (tool-fs.ts), its cmd being the command line it amounts to.
   */
  | { kind: "call"; app: WorkApp; verb: string; target?: string; doc?: string; find?: string; wrote?: true; use?: ToolUse; cmd?: string; diff?: string; out?: string; rest?: string; cut?: true; failed?: true; shot?: string; pending?: true }
);
/**
 * heard: the user's last words in the conversation the source belongs to; they may start no turn (sent into a running one)
 * and never show in a coding task's own log. said: rhobot's last words since then, in full; asks: what it waits on the user for.
 * layout: how rhobot laid that conversation's windows out. apps: the ones it made there that have a window of their own.
 */
export type WorkLog = { id: string; stamp: string; running: boolean; entries: WorkEntry[]; more: number; heard?: Words; said?: Words; asks: Req[]; layout?: Layout; apps?: MadeApp[] };
/** An A2UI surface (show_ui) given a window; id is its surfaceId. */
export type MadeApp = { id: string; title: string; rev: number; components: unknown[]; dataModel: unknown };
export type Words = { id: string; at: string; text: string };
/** What the work is for: the user's last words, also when an event has started a turn since; where they said nothing, what started the last turn. */
export function askedFor(log: Pick<WorkLog, "entries" | "heard"> | undefined): { at: string; text: string } | undefined {
  const turn = log?.entries.findLast((e) => e.kind === "turn");
  return log?.heard ?? (turn?.kind === "turn" ? turn : undefined);
}

type Call = { name: string; input: unknown; result?: { text?: string; image?: string; error?: true } };
type Turn = { key: string; at?: string; text?: string; calls: readonly Call[]; shot?: (index: number) => string };
/** The panel's own wording of a call (panel.ts): describe names it, view says what of its result the chat shows, hidden ones are the conversation itself. */
type Wording = {
  tool: (name: string) => string;
  describe: (name: string, input: unknown) => { title: string; target?: string; preview?: string };
  view: (call: Call) => { result?: string; mark?: string };
  hidden: ReadonlySet<string>;
  /** Where a document named by a uuid or an old place is now. */
  place?: (doc: string) => string;
  /** Every tool known, for what a search among them finds. */
  tools?: () => readonly ToolFile[];
};

const HIDE = "••••";
const KEYWORD = String.raw`(?:token|secret|passw(?:or)?d|api[_-]?key|access[_-]?key|private[_-]?key|credentials?|cookie|rhobot_panel)`;
const SECRETS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, HIDE],
  // Keys by their published prefixes. Shorter than real ones on purpose: stored output is cut, and a cut key is still most of a key.
  [/\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{6,}|github_pat_\w{6,}|xox[abeprs]-[\w-]{6,}|xapp-[\w-]{6,}|AKIA[0-9A-Z]{8,}|AIza[\w-]{10,}|npm_[A-Za-z0-9]{10,}|glpat-[\w-]{8,}|eyJ[\w-]{8,}[\w.-]*)/g, HIDE],
  [/(authorization[\\"']*\s*[:=]\s*[\\"']*(?:(?:bearer|basic|token)\s+)?)[^\s"',;\\]{4,}/gi, `$1${HIDE}`],
  [/\b(bearer\s+)(?=\S*\d)[\w.~+/=-]{8,}/gi, `$1${HIDE}`],
  [/(\w:\/\/[^\s/:@]*:)[^\s/@]+@/g, `$1${HIDE}@`],
  [/(\s-u\s+["']?[^\s:"']+:)[^\s"']+/g, `$1${HIDE}`],
  [new RegExp(String.raw`((?:^|\s)--?[\w-]{0,40}${KEYWORD}\s+["']?)(?!-)[^\s"']{4,}`, "gi"), `$1${HIDE}`],
  // name=value and "name": "value". Code that only names a secret (a type, a variable read, a call) stays readable.
  [new RegExp(String.raw`(${KEYWORD}[\w-]{0,20}[\\"']*\s*[:=]\s*[\\"']*)(?!(?:string|number|boolean|undefined|null|true|false|unknown|await|new|async)\b|(?:process|options|this|deps|props|env|input|config)\.|[A-Za-z_]\w*\(|[$({[<=])[^\s"'&,;)}\]\\]{4,}`, "gi"), `$1${HIDE}`],
  // Anything else long that mixes cases and digits like a random token; a git sha or a uuid is lower case and stays.
  [/(?<![\w-])(?=[\w-]*\d)(?=[\w-]*[a-z])(?=[\w-]*[A-Z])[\w-]{32,}/g, HIDE],
];
/** Longer text than this is never shown, so it is dropped before the patterns run over it. */
const READ_MAX = 4000;

/** Text with what looks like a credential covered. */
export function maskSecrets(text: string): string {
  return SECRETS.reduce((s, [re, to]) => s.replace(re, to), text.length > READ_MAX ? `${text.slice(0, READ_MAX)}…` : text);
}

const WORKTREE = /\/Users\/[^/\s]+\/Library\/Application Support\/rhobot\/(?:self\/threads|code\/work)\/[\w-]+(\/(?=[\w.@]))?/g;
/** The agent's own checkout is where it stands: its path goes, and so does the "cd there" every command opens with. */
const tidy = (s: string): string => maskSecrets(s).replace(WORKTREE, (_, inside?: string) => (inside === undefined ? "." : "")).replace(/^cd "?\.\/?"?\s*(?:&&|;|\n)\s*/, "");

const deep = (v: unknown): unknown =>
  typeof v === "string" ? tidy(v)
  : Array.isArray(v) ? v.slice(0, 50).map(deep)
  : typeof v === "object" && v !== null ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x)]))
  : v;

const DIFF_LINES = 30;
const DIFF_AROUND = 2;
/** What an edit changes, as "- " and "+ " lines, with the unchanged lines next to them; undefined when nothing it shows differs. */
export function editDiff(before: string, after: string): string | undefined {
  const [a, b] = [before, after].map((s) => (s === "" ? [] : s.split("\n"))) as [string[], string[]];
  let head = 0;
  while (head < Math.min(a.length, b.length) && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < Math.min(a.length, b.length) - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const [out, put] = [a.slice(head, a.length - tail), b.slice(head, b.length - tail)];
  if (out.length + put.length === 0) return undefined;
  const side = (lines: string[], mark: string) => [...lines.slice(0, DIFF_LINES), ...(lines.length > DIFF_LINES ? [`… ${lines.length - DIFF_LINES}줄 더`] : [])].map((l) => `${mark} ${l}`);
  return [...side(a.slice(Math.max(0, head - DIFF_AROUND), head), " "), ...side(out, "-"), ...side(put, "+"), ...side(a.slice(a.length - tail, a.length - tail + DIFF_AROUND), " ")].join("\n");
}

/** Tools whose output is worth watching: the terminal's and a code search's. The rest (mail, memory, web pages, what a file holds) show the call, never what came back. */
const OUT_LINES = 10;
const CMD_MAX = 700;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** Someone's words on one short slip of the desk. */
export const slip = (text: string): string => clip(tidy(text).replace(/\s+/g, " ").trim(), 160);

function callEntry(id: string, c: Call, w: Wording, pending: boolean, shot: string | undefined): WorkEntry {
  const tool = w.tool(c.name);
  const input = (typeof c.input === "object" && c.input !== null ? c.input : {}) as Record<string, unknown>;
  const said = w.describe(c.name, deep(c.input));
  const app = appOf(tool, input);
  const entry: WorkEntry = { id, kind: "call", app, verb: said.title };
  const search = searchOf(tool, input);
  if (search !== undefined) entry.find = clip(tidy(search), 300);
  else if (tool === "Bash" && typeof input["command"] === "string") entry.cmd = clip(tidy(input["command"]), CMD_MAX);
  else if (tool === "git") entry.cmd = clip(tidy(["git", input["command"], ...(Array.isArray(input["args"]) ? input["args"] : [])].join(" ")), CMD_MAX);
  else if (app === "tools") {
    const { cmd, use } = toolUse(c.name, deep(input) as Record<string, unknown>, c.result?.text, w.tools ?? (() => []));
    entry.cmd = clip(tidy(cmd), CMD_MAX);
    entry.use = c.result === undefined ? use : { ...use, done: true };
  } else {
    if (said.target) entry.target = clip(tidy(said.target), 300);
    const words = (key: string) => (typeof input[key] === "string" ? tidy(input[key]) : "");
    let diff = tool === "Edit" ? editDiff(words("old_string"), words("new_string")) : tool === "Write" ? editDiff("", words("content")) : undefined;
    if (app === "memory") {
      const { doc: named, find, wrote } = docOf(tool, input);
      const doc = named === undefined ? undefined : (w.place?.(named) ?? named);
      if (doc !== undefined) entry.doc = doc;
      // A note may be named by its uuid: said by its place instead.
      if (doc !== undefined && /^(?:recall|memory_(?!block_))/.test(tool)) entry.target = doc;
      if (find !== undefined) entry.find = tidy(find);
      if (wrote) entry.wrote = true;
      if (doc !== undefined && noteOpens(`${doc}.md`)) {
        if (tool === "memory_patch" || tool === "skill_patch") diff = editDiff(words("old_text"), words("new_text"));
        else if (tool === "memory_block_replace") diff = editDiff(words("old_content"), words("new_content"));
        else if (tool === "memory_block_append") diff = editDiff("", words("content"));
      }
    }
    if (diff !== undefined) entry.diff = diff;
  }
  if (c.result === undefined) return pending ? { ...entry, pending: true } : entry;
  if (shot !== undefined) entry.shot = shot;
  const text = c.result.text;
  if (c.result.error) entry.failed = true;
  if (text !== undefined && (SHELL.has(tool) || SEARCH.has(tool))) {
    // self_check answers in JSON, its log inside one string: the log's own lines are what to read.
    const lines = tidy(tool === "self_check" ? text.replace(/\\n/g, "\n") : text).split("\n");
    entry.out = lines.slice(0, OUT_LINES).join("\n");
    if (lines.length > OUT_LINES) entry.rest = lines.slice(OUT_LINES).join("\n");
    if (text.length > 2000) entry.cut = true;
  } else {
    const v = w.view(c);
    const line = v.result ?? v.mark;
    if (line !== undefined) entry.out = tidy(line);
  }
  return entry;
}

/**
 * A source's calls as entries, oldest first; only the last turn of a running source can have calls still out.
 * The toolbox's record is all there, a line each; n: how many of the other windows' calls, the latest, come with it (more: those left out).
 */
export function workEntries(turns: readonly Turn[], running: boolean, w: Wording, n: number): { entries: WorkEntry[]; more: number } {
  const boxed = (c: Call) => appOf(w.tool(c.name), (typeof c.input === "object" && c.input !== null ? c.input : {}) as Record<string, unknown>) === "tools";
  const total = turns.reduce((sum, t) => sum + t.calls.filter((c) => !w.hidden.has(w.tool(c.name)) && !boxed(c)).length, 0);
  let skip = Math.max(0, total - n);
  const more = skip;
  const entries: WorkEntry[] = [];
  turns.forEach((t, k) => {
    const last = running && k === turns.length - 1;
    const shown: WorkEntry[] = [];
    t.calls.forEach((c, i) => {
      if (w.hidden.has(w.tool(c.name)) || (!boxed(c) && skip-- > 0)) return;
      shown.push(callEntry(`${t.key}:${i}`, c, w, last, c.result?.image === undefined ? undefined : t.shot?.(i)));
    });
    if (shown.length === 0 && !last) return;
    if (t.text !== undefined && t.at !== undefined) entries.push({ id: `${t.key}:turn`, kind: "turn", at: t.at, text: slip(t.text) });
    entries.push(...shown);
  });
  return { entries, more };
}

/**
 * The source the pane follows by itself. Beside a chat it is always that chat's own: what runs for it, else the desk it
 * shows, else the thread's (listed or not yet). With no chat on screen, whatever runs. It stays on the one it shows
 * while that still runs (or while nothing else does), so the pane does not jump between two running things.
 */
export function pickSource(sources: readonly WorkSource[], now: string | undefined, thread: string | undefined): string | undefined {
  const mine = thread === undefined ? sources : sources.filter((s) => s.threadId === thread);
  const run = mine.filter((s) => s.running);
  const is = (s: WorkSource) => s.id === now;
  return (run.find(is) ?? run[0] ?? mine.find(is))?.id ?? thread ?? sources[0]?.id;
}
