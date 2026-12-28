// mcpcli: tools as a small command line (after openai/mcpfs, which mounts MCP tools as executables with --help and a
// catalog search). Two callers: code_run over its read tools (src/tools/code-run), and the mcp tool (src/tools/mcp) over every connected
// MCP server, whose tools are named <server>__<tool>: there the servers are the directories, so `ls` lists servers and
// `ls <server>` its tools. No shell exists here, so the commands are parsed on the host:
//   mcp("ls")                         every tool, one line each (name and first sentence)
//   mcp("search jira")                tools whose name or description holds the words
//   mcp("grep -i jira")               the rows of ls, in every directory, that match a pattern
//   mcp("jira search --help")         one tool's manual: options from its schema
//   mcp("jira search --jql 'x' --max 5 | grep -i bug | head 3")
// A tool name may be typed with spaces for its underscores (jira search = jira_search). Options are --name value or
// --name=value, or one JSON object argument. Values that are not valid as text for their field are read as JSON (numbers,
// booleans, arrays). After the call, | stages filter the text before it reaches the model: grep [-i] [-v] PATTERN,
// head N, tail N, wc -l, jq .a.b[0] (a path into JSON). Disclosure is gradual: ls and search cost a line per tool, a
// schema only comes with --help.
type Prop = { type?: unknown; description?: string; enum?: unknown[]; items?: unknown; anyOf?: unknown[]; oneOf?: unknown[] };
/** schema: the JSON schema of the arguments. */
export type CliTool = { name: string; description: string; schema: { [key: string]: unknown }; call: (args: Record<string, unknown>) => Promise<string> };

const propsOf = (tool: CliTool) => tool.schema["properties"] as Record<string, Prop> | undefined;
/** As typed: a server's tool keeps its own name after the server (las calendar_list_events), any other has spaces (jira search). */
const typed = (name: string) => (name.includes("__") ? name.replace("__", " ") : name.replace(/_/g, " "));
/** jira_search, las__calendar_list_events, las/calendar_list_events and mcp__rhobot-hub__las__calendar_list_events all name their tool. */
const key = (name: string) => name.replace(/^mcp__rhobot-hub__/, "").replace(/[_/]+/g, "_");

/** Splits a command line into words: single and double quotes group, a backslash escapes the next character. */
export function words(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let has = false;
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const c = line[i] as string;
    if (quote !== undefined) {
      if (c === quote) quote = undefined;
      else if (c === "\\" && quote === '"' && i + 1 < line.length) cur += line[++i];
      else cur += c;
    } else if (c === "'" || c === '"') (quote = c), (has = true);
    else if (c === "\\" && i + 1 < line.length) (cur += line[++i]), (has = true);
    else if (/\s/.test(c)) {
      if (has || cur !== "") out.push(cur);
      cur = "";
      has = false;
    } else cur += c;
  }
  if (quote !== undefined) throw new Error(`unclosed ${quote}`);
  if (has || cur !== "") out.push(cur);
  return out;
}

/** Splits at | outside quotes. */
export function stages(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const c = line[i] as string;
    if (c === "\\" && i + 1 < line.length) {
      cur += c + line[++i];
      continue;
    }
    if (quote !== undefined) {
      if (c === quote) quote = undefined;
    } else if (c === "'" || c === '"') quote = c;
    else if (c === "|") {
      out.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

export const firstSentence = (text: string) => (/^[\s\S]*?[.!?](\s|$)/.exec(text)?.[0] ?? text).replace(/\s+/g, " ").trim().slice(0, 160);

/** A field whose one-line type says everything: a scalar, or a list of them. Any other needs its schema shown. */
const plain = (p: Prop): boolean => p.enum !== undefined || (p.type !== undefined && ![p.type].flat().some((t) => t === "object" || (t === "array" && !(p.items !== undefined && plain(p.items as Prop)))));

function help(tool: CliTool): string {
  const required = new Set((tool.schema["required"] as string[] | undefined) ?? []);
  const props = Object.entries(propsOf(tool) ?? {});
  const lines = props.map(([name, p]) => {
    const type = p.enum !== undefined ? p.enum.map(String).join("|") : p.type === "array" && plain(p) ? `${String([(p.items as Prop).type].flat().join("|"))}[]` : p.type === undefined ? "json" : [p.type].flat().join("|");
    return `  --${name} <${type}>${required.has(name) ? " (required)" : ""}${p.description ? `  ${p.description.replace(/\s+/g, " ")}` : ""}`;
  });
  const nested = props.filter(([, p]) => !plain(p));
  const defs = tool.schema["$defs"] ?? tool.schema["definitions"];
  const shapes = nested.length === 0 ? [] : ["", `schema of the nested options: ${JSON.stringify({ ...Object.fromEntries(nested), ...(defs === undefined ? {} : { $defs: defs }) })}`];
  return [`${typed(tool.name)} — ${tool.description}`, "", "options:", ...(lines.length > 0 ? lines : ["  (none)"]), ...shapes, "", `or pass one JSON object: ${typed(tool.name)} {"key": "value"}`].join("\n");
}

const takesText = (p: Prop): boolean => [p.type].flat().includes("string") || (p.enum ?? []).some((e) => typeof e === "string") || [...(p.anyOf ?? []), ...(p.oneOf ?? [])].some((o) => takesText(o as Prop));

/** Reads raw as its field wants it: text when the field takes text, else JSON (numbers, booleans, arrays, objects). */
function value(field: Prop | undefined, raw: string): unknown {
  if (field === undefined || takesText(field)) return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function args(tool: CliTool, rest: string[]): Record<string, unknown> {
  if (rest.length === 1 && (rest[0] as string).trim().startsWith("{")) return JSON.parse(rest[0] as string) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const props = propsOf(tool);
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i] as string;
    if (!w.startsWith("--")) throw new Error(`unexpected ${JSON.stringify(w)}: options are --name value (see ${typed(tool.name)} --help)`);
    const eq = w.indexOf("=");
    const name = eq < 0 ? w.slice(2) : w.slice(2, eq);
    const field = props !== undefined && Object.hasOwn(props, name) ? props[name] : undefined;
    if (field === undefined) throw new Error(`no option --${name} (see ${typed(tool.name)} --help)`);
    let raw: string;
    if (eq >= 0) raw = w.slice(eq + 1);
    else if (i + 1 < rest.length && !(rest[i + 1] as string).startsWith("--")) raw = rest[++i] as string;
    else raw = "true"; // a bare flag
    out[name] = value(field, raw);
  }
  return out;
}

/** A path like .a.b[0] or .items[].id into JSON text; [] maps over an array. */
function jq(text: string, path: string): string {
  let data: unknown = JSON.parse(text);
  const parts = path === "." ? [] : (path.match(/\.[^.[\]]+|\[\d*\]/g) ?? []);
  let mapped = false;
  const step = (d: unknown, p: string): unknown => {
    if (p === "[]") return d;
    if (p.startsWith("[")) return Array.isArray(d) ? d[Number(p.slice(1, -1))] : undefined;
    return d !== null && typeof d === "object" ? (d as Record<string, unknown>)[p.slice(1)] : undefined;
  };
  for (const p of parts) {
    if (p === "[]") {
      if (!Array.isArray(data)) throw new Error("jq: [] on a non-array");
      mapped = true;
      continue;
    }
    data = mapped && Array.isArray(data) ? data.map((d) => step(d, p)) : step(data, p);
  }
  return typeof data === "string" ? data : JSON.stringify(data, null, 1);
}

function filter(text: string, stage: string): string {
  const [cmd, ...rest] = words(stage);
  const lines = text.split("\n");
  switch (cmd) {
    case "grep": {
      const flags = rest.filter((w) => /^-[iv]+$/.test(w)).join("");
      const pattern = rest.filter((w) => !/^-[iv]+$/.test(w)).join(" ");
      const re = new RegExp(pattern, flags.includes("i") ? "i" : "");
      return lines.filter((l) => re.test(l) !== flags.includes("v")).join("\n");
    }
    case "head":
      return lines.slice(0, Number(rest.find((w) => /^\d+$/.test(w)) ?? 10)).join("\n");
    case "tail":
      return lines.slice(-Number(rest.find((w) => /^\d+$/.test(w)) ?? 10)).join("\n");
    case "wc":
      return String(text === "" ? 0 : lines.length);
    case "jq":
      return jq(text, rest[0] ?? ".");
    default:
      throw new Error(`unknown filter ${cmd ?? ""}: grep [-i] [-v] PATTERN, head N, tail N, wc -l, jq .path`);
  }
}

/** The tool a command starts with, typed either jira_search or jira search; and the words after it. */
function resolve(tools: Map<string, CliTool>, w: string[]): { tool: CliTool; rest: string[] } | undefined {
  for (let n = Math.min(w.length, 8); n >= 1; n--) {
    const tool = tools.get(key(w.slice(0, n).join("_")));
    if (tool !== undefined) return { tool, rest: w.slice(n) };
  }
  return undefined;
}

/**
 * The mcp command over these tools: one line in, text out; a bad command throws with what would work. servers: the
 * directories `ls` shows when the tools belong to servers. input: the arguments as an object, for values too nested to type.
 */
export function createMcpCli(list: readonly CliTool[], servers?: readonly string[]): (line: string, input?: Record<string, unknown>) => Promise<string> {
  const tools = new Map(list.map((t) => [key(t.name), t]));
  const rows = (some: readonly CliTool[]) => some.map((t) => `${typed(t.name).padEnd(16)} ${firstSentence(t.description)}`).join("\n");
  const inside = (server: string) => list.filter((t) => t.name.startsWith(`${server}__`));
  const ls = (dir: string | undefined): string => {
    if (servers === undefined) return rows(list);
    if (dir === undefined) return servers.map((s) => { const names = inside(s).map((t) => t.name.slice(s.length + 2)); return `${s}/ ${names.length} tools: ${names.join(", ").slice(0, 160)}`; }).join("\n");
    if (!servers.includes(dir)) throw new Error(`no server ${JSON.stringify(dir)}; servers: ${servers.join(", ")}`);
    return inside(dir).length > 0 ? rows(inside(dir)) : `${dir} lists no tools now: it is unreachable (the process log says why) or, with no such log line, not logged in (the user logs in from the control panel, MCP section)`;
  };
  return async (line, input) => {
    const [head = "", ...filters] = stages(line);
    const w = words(head);
    let out: string;
    if (w.length === 0 || w[0] === "ls" || w[0] === "help" || w[0] === "--help") out = `${ls(w[1]?.replace(/\/$/, ""))}\n\n<tool> --help for a tool's options; | grep, head, tail, wc -l, jq .path filter the output.`;
    else if (w[0] === "grep" || w[0] === "search") {
      // grep PATTERN alone reads every tool's row, as `grep -r` would over the directories; search matches whole descriptions.
      const terms = w.slice(1).map((t) => t.toLowerCase());
      out = w[0] === "grep" ? filter(rows(list), head) : rows(list.filter((t) => terms.every((term) => `${t.name} ${t.description}`.toLowerCase().includes(term))));
      // Silence reads as a broken command; a pipe still gets the empty text, so wc -l counts 0.
      if (out === "" && filters.length === 0) out = `no tool matches ${JSON.stringify(w.slice(1).join(" "))}; mcp('ls') lists them`;
    } else if (input === undefined && /^[\w /-]+\{/.test(head) && resolve(tools, words(head.slice(0, head.indexOf("{"))))?.rest.length === 0) {
      // A bare JSON object after the name is taken as written (quote stripping would break it).
      const found = resolve(tools, words(head.slice(0, head.indexOf("{")))) as { tool: CliTool };
      out = await found.tool.call(JSON.parse(head.slice(head.indexOf("{"))) as Record<string, unknown>);
    } else {
      const found = resolve(tools, w);
      const server = w[0]?.replace(/\/$/, "") ?? "";
      if (found === undefined && servers?.includes(server)) {
        // A server is a directory: its bare name or --help lists it, and a wrong tool in it is answered with the right names.
        if (w.slice(1).every((x) => x === "--help")) out = ls(server);
        else throw new Error(`no tool ${JSON.stringify(w[1])} in ${server}: ${inside(server).map((t) => t.name.slice(server.length + 2)).join(", ") || ls(server)}`);
      } else if (found === undefined) throw new Error(`no tool ${JSON.stringify(w.slice(0, 2).join(" "))}; mcp('ls') lists them`);
      else out = found.rest.includes("--help") ? help(found.tool) : await found.tool.call({ ...args(found.tool, found.rest), ...input });
    }
    for (const f of filters) out = filter(out, f);
    return out;
  };
}
