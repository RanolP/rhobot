// mcpcli: the tools code_run may call, as a small command line inside the sandbox (after openai/mcpfs, which mounts MCP
// tools as executables with --help and a catalog search). No shell exists here, so the commands are parsed on the host:
//   mcp("ls")                         every tool, one line each (name and first sentence)
//   mcp("search jira")                tools whose name or description holds the words
//   mcp("jira search --help")         one tool's manual: options from its schema
//   mcp("jira search --jql 'x' --max 5 | grep -i bug | head 3")
// A tool name may be typed with spaces for its underscores (jira search = jira_search). Options are --name value or
// --name=value, or one JSON object argument. Values that are not valid as text for their field are read as JSON (numbers,
// booleans, arrays). After the call, | stages filter the text before it reaches the model: grep [-i] [-v] PATTERN,
// head N, tail N, wc -l, jq .a.b[0] (a path into JSON). Disclosure is gradual: ls and search cost a line per tool, a
// schema only comes with --help.
import { z, type ZodRawShape, type ZodType } from "zod";

export type CliTool = { name: string; description: string; shape: ZodRawShape; call: (args: Record<string, unknown>) => Promise<string> };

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

const firstSentence = (text: string) => (/^[\s\S]*?[.!?](\s|$)/.exec(text)?.[0] ?? text).replace(/\s+/g, " ").trim().slice(0, 160);

function help(tool: CliTool): string {
  const schema = z.toJSONSchema(z.object(tool.shape), { unrepresentable: "any" }) as { properties?: Record<string, { type?: unknown; description?: string; enum?: unknown[] }>; required?: string[] };
  const required = new Set(schema.required ?? []);
  const lines = Object.entries(schema.properties ?? {}).map(([name, p]) => {
    const type = p.enum !== undefined ? p.enum.map(String).join("|") : Array.isArray(p.type) ? p.type.join("|") : String(p.type ?? "json");
    return `  --${name} <${type}>${required.has(name) ? " (required)" : ""}${p.description ? `  ${p.description.replace(/\s+/g, " ")}` : ""}`;
  });
  return [`${tool.name.replace(/_/g, " ")} — ${tool.description}`, "", "options:", ...(lines.length > 0 ? lines : ["  (none)"]), "", "or pass one JSON object: mcp('" + tool.name + " {\"key\": \"value\"}')"].join("\n");
}

/** Reads raw as its field wants it: text when the field takes text, else JSON (numbers, booleans, arrays, objects). */
function value(field: ZodType | undefined, raw: string): unknown {
  if (field === undefined || field.safeParse(raw).success) return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function args(tool: CliTool, rest: string[]): Record<string, unknown> {
  if (rest.length === 1 && (rest[0] as string).trim().startsWith("{")) return JSON.parse(rest[0] as string) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i] as string;
    if (!w.startsWith("--")) throw new Error(`unexpected ${JSON.stringify(w)}: options are --name value (see ${tool.name.replace(/_/g, " ")} --help)`);
    const eq = w.indexOf("=");
    const name = eq < 0 ? w.slice(2) : w.slice(2, eq);
    const field = tool.shape[name] as ZodType | undefined;
    if (field === undefined) throw new Error(`no option --${name} (see ${tool.name.replace(/_/g, " ")} --help)`);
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
  for (let n = Math.min(w.length, 4); n >= 1; n--) {
    const tool = tools.get(w.slice(0, n).join("_"));
    if (tool !== undefined) return { tool, rest: w.slice(n) };
  }
  return undefined;
}

/** The mcp command for code_run over these tools: one line in, text out; a bad command throws with what would work. */
export function createMcpCli(list: readonly CliTool[]): (line: string) => Promise<string> {
  const tools = new Map(list.map((t) => [t.name, t]));
  const ls = () => list.map((t) => `${t.name.replace(/_/g, " ").padEnd(16)} ${firstSentence(t.description)}`).join("\n");
  return async (line) => {
    const [head = "", ...filters] = stages(line);
    const w = words(head);
    let out: string;
    if (w.length === 0 || w[0] === "ls" || w[0] === "help" || w[0] === "--help") out = `${ls()}\n\nmcp('<tool> --help') for a tool's options; | grep, head, tail, wc -l, jq .path filter the output.`;
    else if (w[0] === "search") {
      const terms = w.slice(1).map((t) => t.toLowerCase());
      out = list.filter((t) => terms.every((term) => `${t.name} ${t.description}`.toLowerCase().includes(term))).map((t) => `${t.name.replace(/_/g, " ").padEnd(16)} ${firstSentence(t.description)}`).join("\n");
    } else if (/^[\w ]+\{/.test(head) && resolve(tools, words(head.slice(0, head.indexOf("{"))))?.rest.length === 0) {
      // A bare JSON object after the name is taken as written (quote stripping would break it).
      const found = resolve(tools, words(head.slice(0, head.indexOf("{")))) as { tool: CliTool };
      out = await found.tool.call(JSON.parse(head.slice(head.indexOf("{"))) as Record<string, unknown>);
    } else {
      const found = resolve(tools, w);
      if (found === undefined) throw new Error(`no tool ${JSON.stringify(w.slice(0, 2).join(" "))}; mcp('ls') lists them`);
      out = found.rest.includes("--help") ? help(found.tool) : await found.tool.call(args(found.tool, found.rest));
    }
    for (const f of filters) out = filter(out, f);
    return out;
  };
}
