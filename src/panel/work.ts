/**
 * The work pane (작업 화면): what rhobot is doing now, as a desk per running thing (a thread's turn, a coding task) with a
 * window for each kind of tool it used there.
 * Pure functions only: the app bundles this file too, so what needs the server's own code comes in as an argument.
 */

/** The windows a desk can have. A call belongs to exactly one. */
export type WorkApp = "terminal" | "editor" | "browser" | "web" | "memory" | "tools";

const EDITS = new Set(["Read", "Edit", "Write", "NotebookEdit"]);
const SHELL = new Set(["Bash", "git", "Grep", "Glob", "lsp", "self_check"]);
/** The window a tool (its short name) is used in; what has no window of its own goes to the toolbox. */
export function appOf(tool: string): WorkApp {
  if (SHELL.has(tool)) return "terminal";
  if (EDITS.has(tool)) return "editor";
  if (tool.startsWith("browser_")) return "browser";
  if (/^(WebSearch|WebFetch|(parallel-search__)?web_\w+|executor__parallel|x_search)$/.test(tool)) return "web";
  if (tool === "recall" || tool.startsWith("memory_") || tool.startsWith("skill_")) return "memory";
  return "tools";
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
   */
  | { kind: "call"; app: WorkApp; verb: string; target?: string; cmd?: string; diff?: string; out?: string; rest?: string; cut?: true; failed?: true; shot?: string; pending?: true }
);
export type WorkLog = { id: string; stamp: string; running: boolean; entries: WorkEntry[]; more: number };

type Call = { name: string; input: unknown; result?: { text?: string; image?: string; error?: true } };
type Turn = { key: string; at?: string; text?: string; calls: readonly Call[]; shot?: (index: number) => string };
/** The panel's own wording of a call (panel.ts): describe names it, view says what of its result the chat shows, hidden ones are the conversation itself. */
type Words = {
  tool: (name: string) => string;
  describe: (name: string, input: unknown) => { title: string; target?: string; preview?: string };
  view: (call: Call) => { result?: string; mark?: string };
  hidden: ReadonlySet<string>;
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

/** Tools whose output is worth watching: the terminal's. The rest (mail, memory, web pages, what a file holds) show the call, never what came back. */
const OUT_LINES = 10;
const CMD_MAX = 700;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

function callEntry(id: string, c: Call, w: Words, pending: boolean, shot: string | undefined): WorkEntry {
  const tool = w.tool(c.name);
  const input = (typeof c.input === "object" && c.input !== null ? c.input : {}) as Record<string, unknown>;
  const said = w.describe(c.name, deep(c.input));
  const app = appOf(tool);
  const entry: WorkEntry = { id, kind: "call", app, verb: said.title };
  if (tool === "Bash" && typeof input["command"] === "string") entry.cmd = clip(tidy(input["command"]), CMD_MAX);
  else if (tool === "git") entry.cmd = clip(tidy(["git", input["command"], ...(Array.isArray(input["args"]) ? input["args"] : [])].join(" ")), CMD_MAX);
  else {
    if (said.target) entry.target = clip(tidy(said.target), 300);
    const words = (key: string) => (typeof input[key] === "string" ? tidy(input[key]) : "");
    const diff = tool === "Edit" ? editDiff(words("old_string"), words("new_string")) : tool === "Write" ? editDiff("", words("content")) : undefined;
    if (diff !== undefined) entry.diff = diff;
  }
  if (c.result === undefined) return pending ? { ...entry, pending: true } : entry;
  if (shot !== undefined) entry.shot = shot;
  const text = c.result.text;
  if (c.result.error) entry.failed = true;
  if (text !== undefined && SHELL.has(tool)) {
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

/** A source's calls as entries, oldest first; only the last turn of a running source can have calls still out. */
export function workEntries(turns: readonly Turn[], running: boolean, w: Words, n: number): { entries: WorkEntry[]; more: number } {
  const total = turns.reduce((sum, t) => sum + t.calls.filter((c) => !w.hidden.has(w.tool(c.name))).length, 0);
  let skip = Math.max(0, total - n);
  const more = skip;
  const entries: WorkEntry[] = [];
  turns.forEach((t, k) => {
    const last = running && k === turns.length - 1;
    const shown: WorkEntry[] = [];
    t.calls.forEach((c, i) => {
      if (w.hidden.has(w.tool(c.name)) || skip-- > 0) return;
      shown.push(callEntry(`${t.key}:${i}`, c, w, last, c.result?.image === undefined ? undefined : t.shot?.(i)));
    });
    if (shown.length === 0 && !last) return;
    if (t.text !== undefined && t.at !== undefined) entries.push({ id: `${t.key}:turn`, kind: "turn", at: t.at, text: clip(tidy(t.text).replace(/\s+/g, " ").trim(), 160) });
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
