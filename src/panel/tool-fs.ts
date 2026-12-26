/**
 * The toolbox as a file system (after mcpfs): servers and families of tools are folders, tools are the files run from them.
 * Pure functions only: the app bundles this file too.
 */
import { stages, words } from "../sandbox/mcpcli.ts";

/** A tool where it stands, "jira/search". cli: the mcp command line reaches it, so its ls, grep and search can find it. about: its description's first sentence, text: all of it. */
export type ToolFile = { path: string; about: string; text: string; cli?: true };
/** A folder and what is known to be in it; a server nobody has listed yet has none. */
export type ToolDir = { name: string; tools: { path: string; about: string }[] };
/** What one call did in the toolbox. open: read a tool's manual or took it out to use. at: the tools (for an ls, the folder). hits: what a search found. done: it came back. */
export type ToolUse = { op: "run" | "open" | "find"; at: string[]; find?: string; hits?: string[]; done?: true };

/** Tools whose name does not begin with their folder's. Any other lies in the folder its first word names (jira_search: jira/search). */
const HOMES: readonly [string, RegExp][] = [
  ["schedule", /^schedule$/],
  ["deploy", /^(self_(deploy\w*|check|rm)|(review|prompt)_bench)$/],
  ["thread", /^(exit|handoff|(split|close)_thread|mark_channel|thread_import|delegate_task|remote_task)$/],
  ["chat", /^(send_\w+|start_message|react|progress|request_(input|decision|withdraw)|show_(ui|widget)|arrange_windows|pin_message|topic_manage|telegram_\w+|panel_login_send|work_share)$/],
  ["initiative", /^drive_(status|dial)$/],
  ["route", /^inbox_\w+$/],
  ["memory", /^recall$/],
  ["web", /^(paper|pdf|youtube)_read$|^Web(Search|Fetch)$/],
  ["x", /^grokbot(_usage)?$/],
  ["media", /^(image_edit|(image|voice)_measure|video_render|karaoke_video|tts_batch)$/],
  ["desktop", /^(cua|device_run|ego_browser|discord_desktop_read)$/],
  ["revng", /^revng$/],
  ["scrum", /^scrum$/],
  ["self", /^(code_run|lsp|git|self_review_data|secret_request|improve_request|log_tail)$/],
];
/** Schedules once had a tool per action; they are all the one tool now. */
const OLD_SCHEDULE = /^(?:(?:report|cancel|pause|resume|run)_schedule|list_schedules)$/;

/** Where a tool is, whichever of its names it is called by: mcp__server__tool, server__tool or rhobot's own. One with no folder (the agent's built-in ones) stands at the top. */
export function placeOf(name: string): string {
  const bare = name.replace(/^mcp__rhobot(?:-[a-z]+)?__/, "");
  const far = /^(?:mcp__)?(.+?)__(.+)$/.exec(bare);
  if (far) return `${far[1]}/${far[2]}`;
  const own = OLD_SCHEDULE.test(bare) ? "schedule" : bare;
  const home = HOMES.find(([, re]) => re.test(own))?.[0];
  if (home !== undefined) return `${home}/${own}`;
  const cut = own.indexOf("_");
  return cut > 0 ? `${own.slice(0, cut)}/${own.slice(cut + 1)}` : own;
}
export const dirOf = (path: string): string => path.split("/")[0] as string;
/** As typed at the prompt: "jira search"; a tool named like its folder is said once. */
const typed = (path: string) => { const [dir, ...name] = path.split("/"); return name.length === 0 || name.join("/") === dir ? (dir as string) : `${dir} ${name.join("/")}`; };

export function toolDirs(files: readonly ToolFile[], servers: readonly string[]): ToolDir[] {
  const dirs = new Map<string, ToolDir>(servers.map((name) => [name, { name, tools: [] }]));
  for (const { path, about } of files) {
    if (!path.includes("/")) continue;
    const name = dirOf(path);
    const dir = dirs.get(name) ?? { name, tools: [] };
    dirs.set(name, dir);
    if (!dir.tools.some((t) => t.path === path)) dir.tools.push({ path, about });
  }
  return [...dirs.values()];
}

const HITS_MAX = 40;
const parts = (line: string): string[] => {
  try {
    return words(line);
  } catch {
    return line.split(/\s+/).filter(Boolean);
  }
};
/** The test a grep stage makes of a tool's row in ls. */
function grep(args: readonly string[]): (f: ToolFile) => boolean {
  const flags = args.filter((w) => /^-[iv]+$/.test(w)).join("");
  try {
    const re = new RegExp(args.filter((w) => !/^-[iv]+$/.test(w)).join(" "), flags.includes("i") ? "i" : "");
    return (f) => re.test(`${typed(f.path)} ${f.about}`) !== flags.includes("v");
  } catch {
    return () => false;
  }
}

/** What a line of the mcp tool does. files: the catalog, asked for only by a search. */
export function readLine(line: string, files: () => readonly ToolFile[]): ToolUse {
  const [head = "", ...filters] = stages(line);
  const [first = "ls", ...rest] = parts(head);
  if (first === "ls" || first === "help" || first === "--help" || first === "grep" || first === "search") {
    const dir = first === "ls" ? rest[0]?.replace(/\/$/, "") : undefined;
    const greps = filters.map(parts).filter((w) => w[0] === "grep").map((w) => w.slice(1));
    const said = [...(first === "grep" || first === "search" ? [rest] : []), ...greps].map((w) => w.filter((x) => !/^-[iv]+$/.test(x)).join(" ")).join(" ");
    const use: ToolUse = { op: "find", at: dir === undefined ? [] : [dir], ...(said === "" ? {} : { find: said }) };
    // A bare ls prints folders, not tools: a filter on it finds none of them.
    if (said === "" || (dir === undefined && first !== "grep" && first !== "search")) return use;
    const terms = rest.map((t) => t.toLowerCase());
    const tests = [...(first === "grep" ? [grep(rest)] : first === "search" ? [(f: ToolFile) => terms.every((t) => `${f.path} ${f.text}`.toLowerCase().includes(t))] : []), ...greps.map(grep)];
    return { ...use, hits: files().filter((f) => f.cli && (dir === undefined || dirOf(f.path) === dir) && tests.every((t) => t(f))).slice(0, HITS_MAX).map((f) => f.path) };
  }
  // Every word up to the first option names the tool: nothing else may stand there.
  const all = parts(head.replace(/\{[\s\S]*$/, ""));
  const end = all.findIndex((w) => w.startsWith("-") || !/^[\w./-]+$/.test(w));
  const [name, ...more] = end < 0 ? all : all.slice(0, end);
  const at = name === undefined ? [] : [/__|\//.test(name) ? [name.replace(/__|\//, "/"), ...more].join("_") : more.length === 0 ? placeOf(name) : `${name}/${more.join("_")}`];
  return { op: parts(head).includes("--help") ? "open" : "run", at };
}

/** What a ToolSearch does: takes tools out by name, or looks for them by words. result: its answer, which names what it found. */
export function readToolSearch(query: string, result: string | undefined): ToolUse {
  const named = /^select:(.*)$/s.exec(query.trim())?.[1];
  if (named !== undefined) return { op: "open", at: named.split(",").map((n) => n.trim()).filter((n) => /^[\w-]+$/.test(n)).map(placeOf) };
  const hits = [...new Set([...(result ?? "").matchAll(/\bmcp__[\w-]+/g)].map((m) => placeOf(m[0])))];
  return { op: "find", at: [], find: query, ...(hits.length === 0 ? {} : { hits: hits.slice(0, HITS_MAX) }) };
}

/** Arguments that say which thing a call is about. The others may carry what was written or read, so only their names show. */
const SAID = new Set(["file_path", "path", "url", "key", "repo", "query", "pattern", "label", "name", "id", "command", "jql", "what", "title", "action", "status", "verdict", "at", "in", "cron", "target", "section", "ref", "tab", "kind", "drive", "view", "source", "project", "operation", "skill", "agendaId", "thread"]);
const OPTIONS_MAX = 8;
const VALUE_MAX = 80;
function options(input: Record<string, unknown>, also: string | undefined): string {
  const given = Object.entries(input).filter(([, v]) => v !== undefined && v !== null && v !== "");
  const shown = given.slice(0, OPTIONS_MAX).map(([k, v]) => {
    if (typeof v === "number" || typeof v === "boolean") return `--${k} ${v}`;
    if (typeof v !== "string" || !(SAID.has(k) || k === also)) return `--${k} …`;
    const one = v.replace(/\s+/g, " ").trim();
    const cut = one.length > VALUE_MAX ? `${one.slice(0, VALUE_MAX)}…` : one;
    return `--${k} ${/[\s'"|]/.test(cut) ? `'${cut}'` : cut}`;
  });
  return [...shown, ...(given.length > OPTIONS_MAX ? ["…"] : [])].join(" ");
}

/** A call as a command line and what it does. name: the tool's full name; input: with secrets already covered. */
export function toolUse(name: string, input: Record<string, unknown>, result: string | undefined, files: () => readonly ToolFile[]): { cmd: string; use: ToolUse } {
  const text = (k: string) => (typeof input[k] === "string" ? (input[k] as string) : "");
  const path = placeOf(name);
  if (path === "ToolSearch") {
    const use = readToolSearch(text("query"), result);
    return { cmd: `ToolSearch ${use.op === "open" ? `select ${use.at.join(" ")}` : text("query")}`, use };
  }
  if (path === "mcp") {
    const nested = input["input"];
    const more = typeof nested === "object" && nested !== null && !Array.isArray(nested) ? options(nested as Record<string, unknown>, undefined) : "";
    return { cmd: [text("line").trim() || "ls", more].filter(Boolean).join(" "), use: readLine(text("line"), files) };
  }
  return { cmd: [typed(path), options(input, path === "deploy/self_deploy" ? "message" : undefined)].filter(Boolean).join(" "), use: { op: "run", at: [path] } };
}

/** One line of the explorer. n: times run on this desk; all: tools in a folder; more: tools of the folder that are not listed. */
export type ToolRow = { id: string; name: string } & ({ kind: "dir"; live: boolean; all: number } | { kind: "tool"; n: number; hit: boolean; taken: boolean; about: string } | { kind: "more"; dir: string; more: number });
const FOUND_MAX = 8;

/**
 * The explorer's lines: the folders in use on this desk first, open on the tools used, taken out or (while rhobot is still
 * looking) found; the rest are closed. wide: the folder the user opened, which lists everything in it.
 */
export function toolRows(dirs: readonly ToolDir[], uses: readonly ToolUse[], wide: string | undefined): ToolRow[] {
  const runs = new Map<string, number>();
  const taken = new Set<string>();
  for (const u of uses) for (const p of u.at) {
    if (u.op === "run") runs.set(p, (runs.get(p) ?? 0) + 1);
    else if (u.op === "open") taken.add(p);
  }
  const last = uses.at(-1);
  const hits = new Set(last?.op === "find" ? (last.hits ?? []) : []);
  const looked = last?.op === "find" ? last.at[0] : undefined;
  const about = new Map(dirs.flatMap((d) => d.tools.map((t) => [t.path, t.about] as const)));
  const paths = new Set([...about.keys(), ...runs.keys(), ...taken, ...hits]);
  const used = (p: string) => runs.has(p) || taken.has(p);
  const file = (id: string): ToolRow => ({ id, name: id.slice(id.indexOf("/") + 1), kind: "tool", n: runs.get(id) ?? 0, hit: hits.has(id), taken: taken.has(id), about: about.get(id) ?? "" });
  const folders = [...new Set([...dirs.map((d) => d.name), ...[...paths].filter((p) => p.includes("/")).map(dirOf)])].map((name) => {
    const inside = [...paths].filter((p) => p.startsWith(`${name}/`)).sort((a, b) => a.localeCompare(b));
    const found = inside.filter((p) => hits.has(p) && !used(p)).slice(0, FOUND_MAX);
    const listed = name === wide ? inside : inside.filter((p) => used(p) || found.includes(p));
    return { name, inside, listed, live: inside.some((p) => used(p) || hits.has(p)) || name === looked };
  }).sort((a, b) => Number(b.live) - Number(a.live) || a.name.localeCompare(b.name));
  const draw = (f: (typeof folders)[number]): ToolRow[] => {
    const more = f.inside.length - f.listed.length;
    return [{ id: f.name, name: f.name, kind: "dir", live: f.live, all: f.inside.length }, ...f.listed.map(file), ...(f.live && more > 0 ? [{ id: `${f.name}/…`, name: "", kind: "more" as const, dir: f.name, more }] : [])];
  };
  return [...folders.filter((f) => f.live).flatMap(draw), ...[...paths].filter((p) => !p.includes("/")).sort().map(file), ...folders.filter((f) => !f.live).flatMap(draw)];
}
