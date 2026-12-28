/**
 * Which of the windows (window-list.ts) a call of rhobot's belongs to, and the words it is said in there. Pure
 * functions only: the app bundles this file too.
 */
import { words } from "../sandbox/mcpcli.ts";
import { placeOf, readLine } from "./tool-fs.ts";
import { type Say, WINDOWS, WORK_APPS, type WorkApp } from "./window-list.ts";

/** What was said to the user or shown to them is in the chat: no window has it. The same tools do have ways to speak to others. */
const IN_CHAT = /^(?:chat\/(?!send_to_chat$|send_blocks$|telegram_|work_share$)|thread\/(?:exit|handoff)$)/;
const HOMES = new Map(WORK_APPS.flatMap((app) => Object.entries(WINDOWS[app].tools).map(([path, say]) => [path, { app, say }] as const)));
const homeOf = (path: string) => HOMES.get(path) ?? HOMES.get(`${path.split("/")[0]}/*`);

/** What a code search looks for; undefined for any other call. */
export function searchOf(tool: string, input: Record<string, unknown>): string | undefined {
  if (tool === "Grep" || tool === "Glob") return typeof input["pattern"] === "string" ? input["pattern"] : undefined;
  if (tool !== "git" || input["command"] !== "grep" || !Array.isArray(input["args"])) return undefined;
  return input["args"].find((a): a is string => typeof a === "string" && !a.startsWith("-"));
}

const SETUP = new Set(["cd", "export", "echo", "printf", "date", "true", "set", "source", ".", "command", "which", "readlink", "pwd", "sleep", "mkdir", "unset", "wait", "exit"]);
const LOOKS = new Set(["cat", "head", "tail", "grep", "rg", "ls", "find", "sed", "nl", "wc", "tree", "diff", "stat", "file"]);
const RUNNERS = new Set(["pnpm", "npm", "yarn", "bun", "npx", "cargo", "go", "make", "just", "lake", "gradle", "./gradlew"]);
const CHECKS = /^(?:test|check|lint|typecheck|type-check|build|clippy|tsc|vitest|jest|eslint|biome|playwright|pytest)(?::[\w:-]+)?$/;

/** A shell line's commands, each only as far as its first pipe: what comes after filters its output. Here-documents are left out. */
function commandsIn(line: string): string[] {
  const text = line.replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\n|$)/g, "$3").replace(/\\\n/g, " ");
  const out: string[] = [];
  let cur = "";
  let quote: string | undefined;
  let piped = false;
  const end = () => {
    if (cur.trim() !== "") out.push(cur.trim());
    cur = "";
    piped = false;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    const two = text.slice(i, i + 2);
    if (quote !== undefined) {
      if (c === quote) quote = undefined;
    } else if (c === "'" || c === '"') quote = c;
    else if (c === "\n" || c === ";") { end(); continue; }
    else if (two === "&&" || two === "||") { end(); i++; continue; }
    else if (c === "|") piped = true;
    if (!piped) cur += c;
    if (c === "\\" && quote !== "'" && i + 1 < text.length) { i++; if (!piped) cur += text[i]; }
  }
  end();
  return out;
}

/**
 * The window a shell line is really used in, and the command that says so: the one its commands agree on, whatever sets it up
 * and whatever is only looked at on the way. A check is what a line that has one is for. A script, or commands of several kinds, stay in the terminal.
 */
export function shellUse(line: string): { app: WorkApp; verb?: string } {
  const found = new Map<WorkApp, string>();
  for (const command of commandsIn(line)) {
    let argv: string[];
    try {
      argv = words(command);
    } catch {
      return { app: "terminal" };
    }
    while (/^\w+=/.test(argv[0] ?? "")) argv.shift();
    const name = argv[0]?.split("/").at(-1);
    if (name === undefined || name === "" || SETUP.has(name)) continue;
    const kept = argv.some((w, i) => /^1?>{1,2}(?!&)/.test(w) && !/\/dev\/null$/.test(w) && argv[i + 1] !== "/dev/null");
    const check = RUNNERS.has(name) || argv[0] === "./gradlew" ? argv.slice(1, 6).find((w) => CHECKS.test(w)) : CHECKS.test(name) && name !== "test" ? "" : undefined;
    const say = (app: WorkApp, verb: string) => void (found.has(app) || found.set(app, verb));
    if (check !== undefined) say("ship", `${name} ${check}`.trim());
    else if (name === "git") {
      const sub = argv.slice(1).find((w, i, all) => !w.startsWith("-") && all[i - 1] !== "-C" && all[i - 1] !== "-c") ?? "";
      say(sub === "grep" ? "editor" : "repo", `git ${sub}`.trim());
    } else if (LOOKS.has(name) && !kept && !(name === "sed" && argv.some((w) => /^-i|^--in-place/.test(w))) && !(name === "find" && argv.some((w) => /^-(?:delete|exec)/.test(w)))) say("editor", name);
    else say("terminal", name);
  }
  if (found.has("ship")) return { app: "ship", verb: found.get("ship") as string };
  if (found.size > 1) found.delete("editor");
  const [only] = found;
  return only === undefined || found.size > 1 || only[0] === "terminal" ? { app: "terminal" } : { app: only[0], verb: only[1] };
}

/** The arguments a line of the mcp tool gives, with those that came beside it. */
function lineArgs(line: string, beside: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  try {
    const nested = /\{[\s\S]*\}/.exec(line);
    if (nested) Object.assign(out, JSON.parse(nested[0]));
  } catch { /* cut short, or no JSON after all: the options say what they say */ }
  try {
    const argv = words(line);
    argv.forEach((w, i) => {
      const [, key, value] = /^--([\w-]+)(?:=([\s\S]*))?$/.exec(w) ?? [];
      if (key !== undefined) out[key] = value ?? (argv[i + 1]?.startsWith("--") === false ? argv[i + 1] : true);
    });
  } catch { /* an unclosed quote */ }
  return typeof beside === "object" && beside !== null && !Array.isArray(beside) ? { ...out, ...beside } : out;
}

/** A call as made to the tool itself. tool: its short name, args: what it was given, also when it went through the mcp command line; app: its window, none for what the chat has. */
export type Used = { tool: string; args: Record<string, unknown>; app: WorkApp | undefined; say?: Say; verb?: string };
export function usedIn(name: string, input: Record<string, unknown> = {}): Used {
  let path = placeOf(name);
  let args = input;
  if (path === "ToolSearch") return { tool: path, args, app: "tools" };
  if (path === "mcp") {
    const line = typeof input["line"] === "string" ? input["line"] : "";
    const use = readLine(line, () => []);
    // Looking for a tool and reading its manual are the toolbox's own.
    if (use.op !== "run" || use.at[0] === undefined) return { tool: "mcp", args, app: "tools" };
    path = use.at[0];
    args = lineArgs(line, input["input"]);
    // Executor calls every app through one tool: the app named in the call's path (tools.<app>.<tool>) is what is used.
    const app = path === "executor/call" ? at(args, ["calls", "path"])[0]?.split(".")[1] : undefined;
    if (app !== undefined) path = `executor/${app}`;
  }
  const tail = path.slice(path.indexOf("/") + 1);
  const tool = placeOf(tail) === path ? tail : path.replace("/", "_");
  if (IN_CHAT.test(path)) return { tool, args, app: undefined };
  if (searchOf(tool, args) !== undefined) return { tool, args, app: "editor" };
  if (tool === "Bash" && typeof args["command"] === "string") return { tool, args, ...shellUse(args["command"]) };
  const home = homeOf(path);
  return { tool, args, app: home?.app ?? "tools", ...(home?.say ? { say: home.say } : {}) };
}

/** Each value at a path into v; lists along the way are gone through. */
function at(v: unknown, path: readonly string[]): string[] {
  if (Array.isArray(v)) return v.flatMap((x) => at(x, path));
  const [key, ...rest] = path;
  if (key === undefined) return typeof v === "string" && v !== "" ? [v] : typeof v === "number" ? [String(v)] : [];
  return typeof v === "object" && v !== null ? at((v as Record<string, unknown>)[key], rest) : [];
}
/** A call in the words its window has for it. names: what the ids seen so far stand for. An id nobody named says nothing, so it is left out. */
export function sayCall(say: Say, args: Record<string, unknown>, names: ReadonlyMap<string, string>): { verb: string; target?: string; note?: string } {
  const [verb, of = [], note = []] = say;
  const named = of.flatMap((key) => {
    const found = [...new Set(at(args, key.split(".")))];
    if (key !== "id" && key !== "ids" && key !== "fileId") return found.length === 0 ? [] : [found.join(", ")];
    const known = found.flatMap((id) => names.get(id) ?? []);
    const rest = found.length - known.length;
    return [...(known.length === 0 ? [] : [known.join(", ")]), ...(rest > 0 && found.length > 1 ? [`${known.length === 0 ? "" : "외 "}${rest}개`] : [])];
  });
  const more = note.flatMap((key) => at(args, key.split("."))).join(" · ");
  return { verb: typeof verb === "string" ? verb : verb(args), ...(named.length === 0 ? {} : { target: named.join(" · ") }), ...(more === "" ? {} : { note: more }) };
}

const NAMES = ["subject", "what", "title", "summary"];
/** Remembers what a call's answer calls the things in it by id, and that a thing just made (its answer is an id) is what the call named it. The answer may be cut short, so it is read as far as it goes. */
export function learnNames(names: Map<string, string>, args: Record<string, unknown>, answer: string): void {
  if (!/"id"\s*:/.test(answer)) return;
  const open: Record<string, string>[] = [];
  const keep = (o: Record<string, string>) => {
    const name = NAMES.map((k) => o[k]).find((n) => n !== undefined && n !== "");
    if (o["id"] !== undefined && name !== undefined) names.set(o["id"], name);
  };
  let first: string | undefined;
  for (const m of answer.matchAll(/[{}]|"((?:[^"\\]|\\.)*)"(?:\s*:\s*"((?:[^"\\]|\\.)*)")?/g)) {
    if (m[0] === "{") open.push({});
    else if (m[0] === "}") keep(open.pop() ?? {});
    else if (m[2] !== undefined) {
      let value = m[2];
      try { value = JSON.parse(`"${m[2]}"`) as string; } catch { /* as it stands */ }
      const o = open.at(-1);
      if (o) o[m[1] as string] ??= value;
      if (m[1] === "id" && open.length === 1) first ??= value;
    }
  }
  open.forEach(keep);
  const given = [...NAMES, "text"].map((k) => args[k]).find((v): v is string => typeof v === "string" && v !== "");
  if (first !== undefined && given !== undefined && !names.has(first)) names.set(first, given);
}
