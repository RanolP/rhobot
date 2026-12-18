import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { SEPARATOR, type McpOAuthConfig, type McpServers, type Value } from "../mcp/hub.ts";
import type { FileSource } from "../sources/files.ts";
import type { WatchSource } from "../sources/watch.ts";
import type { JiraSource } from "../sources/jira.ts";
import type { GithubSource } from "../sources/github.ts";
import type { FastmailSource } from "../sources/fastmail.ts";
import { DEFAULT_AGENT } from "../agents/agents.ts";
import { DRIVE_DEFAULTS, type DriveConfig } from "../drive/drive.ts";
import { nextCron } from "../scheduler/scheduler.ts";
import { parseAnnotate, type AnnotateConfig } from "../annotator/annotator.ts";

export type Settings = {
  /** claude: the Claude subscription (default); jev: the TypeSafe jev API (needs baseUrl and an API key). */
  /** agentModel: the Claude model that picks a new thread's agent (agent.choose), always over the Claude subscription. */
  router: { backend: "claude" | "jev"; model: string; baseUrl: string; agentModel: string };
  /** Absolute paths, resolved against the config directory. */
  prompts: { routing: string; agentThread: string };
  /** TelegramDM interface; the bot token is a secret (telegram-bot-token), not a setting. */
  telegram: { enabled: boolean; allowedUserIds: number[] };
  /** usageThreshold: share of the context window (0 < x <= 1) at which the token-usage observer raises usage.threshold. */
  observer: { usageThreshold: number };
  /** External MCP servers, Claude Code .mcp.json entry format; secret values are {"secret": "<name>"} keychain references. */
  mcpServers: McpServers;
  /** The provider's built-in web search (Claude WebSearch/WebFetch) for agent threads; default true. Set false to leave search to MCP servers such as Parallel. */
  webSearch: boolean;
  /** Event sources: files to watch (fs.watch) and urls to poll (web page text or RSS/Atom feed, every everyMin minutes). */
  sources: { files: FileSource[]; watch: WatchSource[]; jira?: JiraSource; github?: GithubSource; fastmail?: FastmailSource };
  /** Control panel on the host: a local HTTP server on 127.0.0.1 only. */
  /** publicHost: the hostname a tunnel serves the panel under (the user sets it); one-time login links point only there. */
  panel: { enabled: boolean; port: number; publicHost?: string };
  /** Agent definition a thread gets when neither the user nor the router picked one (built-in: opus, sonnet, haiku; or a folder under <config>/agents). */
  defaultAgent: string;
  /** Model name → what it is good at, shown when an agent is chosen; laid over the built-in notes (opus, sonnet, haiku). */
  models: Record<string, string>;
  /** Initiative (src/drive): the musing tick, quiet hours and the daily cap of unsolicited interventions. */
  drive: DriveConfig;
  /** The message annotator (src/annotator): off, shadow (log only, the default) or inject, its model, the shortest message and the wait. */
  annotate: AnnotateConfig;
};

/** Validates the drive section over the defaults; throws with the file and path of the first problem. */
export function parseDrive(file: string, json: unknown): DriveConfig {
  if (json === undefined) return { ...DRIVE_DEFAULTS, quietHours: [...DRIVE_DEFAULTS.quietHours] };
  if (typeof json !== "object" || json === null || Array.isArray(json)) throw new Error(`${file}: "drive" must be an object`);
  const d = json as Record<string, unknown>;
  const enabled = d["enabled"] ?? DRIVE_DEFAULTS.enabled;
  if (typeof enabled !== "boolean") throw new Error(`${file}: "drive.enabled" must be true or false`);
  const tickCron = d["tickCron"] ?? DRIVE_DEFAULTS.tickCron;
  if (typeof tickCron !== "string") throw new Error(`${file}: "drive.tickCron" must be a cron expression`);
  try {
    nextCron(tickCron, Date.now());
  } catch {
    throw new Error(`${file}: "drive.tickCron" is not a valid cron expression`);
  }
  const prepareCron = d["prepareCron"] ?? DRIVE_DEFAULTS.prepareCron;
  if (typeof prepareCron !== "string") throw new Error(`${file}: "drive.prepareCron" must be a cron expression or ""`);
  if (prepareCron !== "") {
    try {
      nextCron(prepareCron, Date.now());
    } catch {
      throw new Error(`${file}: "drive.prepareCron" is not a valid cron expression`);
    }
  }
  const quiet = d["quietHours"] ?? DRIVE_DEFAULTS.quietHours;
  if (!Array.isArray(quiet) || quiet.length !== 2 || !quiet.every((h) => Number.isInteger(h) && h >= 0 && h <= 23)) throw new Error(`${file}: "drive.quietHours" must be [startHour, endHour] (0-23)`);
  const dailyCap = d["dailyCap"] ?? DRIVE_DEFAULTS.dailyCap;
  if (typeof dailyCap !== "number" || !Number.isInteger(dailyCap) || dailyCap < 0) throw new Error(`${file}: "drive.dailyCap" must be a whole number`);
  return { enabled, tickCron, prepareCron, quietHours: [quiet[0] as number, quiet[1] as number], dailyCap };
}

/** Validates the sources section; throws with the file and path of the first problem. */
export function parseSources(file: string, json: unknown): Settings["sources"] {
  if (json === undefined) return { files: [], watch: [] };
  if (typeof json !== "object" || json === null || Array.isArray(json)) throw new Error(`${file}: "sources" must be an object`);
  const root = json as Record<string, unknown>;
  const rows = (key: string): Record<string, unknown>[] => {
    const v = root[key] ?? [];
    if (!Array.isArray(v) || !v.every((row) => typeof row === "object" && row !== null && !Array.isArray(row))) throw new Error(`${file}: "sources.${key}" must be an array of objects`);
    return v as Record<string, unknown>[];
  };
  const files = rows("files").map((row, i) => {
    const path = row["path"];
    if (typeof path !== "string" || !isAbsolute(path)) throw new Error(`${file}: "sources.files[${i}].path" must be an absolute path`);
    if (row["recursive"] !== undefined && typeof row["recursive"] !== "boolean") throw new Error(`${file}: "sources.files[${i}].recursive" must be true or false`);
    return { path, ...(row["recursive"] === undefined ? {} : { recursive: row["recursive"] }) };
  });
  const watch = rows("watch").map((row, i) => {
    const url = row["url"];
    try {
      if (typeof url !== "string" || !/^https?:$/.test(new URL(url).protocol)) throw new Error();
    } catch {
      throw new Error(`${file}: "sources.watch[${i}].url" must be an http(s) URL`);
    }
    if (row["kind"] !== "page" && row["kind"] !== "rss") throw new Error(`${file}: "sources.watch[${i}].kind" must be "page" or "rss"`);
    if (typeof row["everyMin"] !== "number" || !(row["everyMin"] > 0)) throw new Error(`${file}: "sources.watch[${i}].everyMin" must be a number above 0`);
    return { url, kind: row["kind"], everyMin: row["everyMin"] } as WatchSource;
  });
  let jira: JiraSource | undefined;
  if (root["jira"] !== undefined) {
    const row = root["jira"];
    if (typeof row !== "object" || row === null || Array.isArray(row)) throw new Error(`${file}: "sources.jira" must be an object`);
    const { jql, everyMin } = row as Record<string, unknown>;
    if (typeof jql !== "string" || jql.trim() === "") throw new Error(`${file}: "sources.jira.jql" must be a non-empty string`);
    if (typeof everyMin !== "number" || !(everyMin > 0)) throw new Error(`${file}: "sources.jira.everyMin" must be a number above 0`);
    jira = { jql, everyMin };
  }
  let github: GithubSource | undefined;
  if (root["github"] !== undefined) {
    const row = root["github"];
    if (typeof row !== "object" || row === null || Array.isArray(row)) throw new Error(`${file}: "sources.github" must be an object`);
    const { everyMin = 2, reasons, repos } = row as Record<string, unknown>;
    if (typeof everyMin !== "number" || !(everyMin > 0)) throw new Error(`${file}: "sources.github.everyMin" must be a number above 0`);
    for (const [name, list] of [["reasons", reasons], ["repos", repos]] as const) {
      if (list !== undefined && (!Array.isArray(list) || !list.every((x) => typeof x === "string" && x !== ""))) throw new Error(`${file}: "sources.github.${name}" must be an array of non-empty strings`);
    }
    github = { everyMin, ...(reasons === undefined ? {} : { reasons: reasons as string[] }), ...(repos === undefined ? {} : { repos: repos as string[] }) };
  }
  let fastmail: FastmailSource | undefined;
  if (root["fastmail"] !== undefined) {
    const row = root["fastmail"];
    if (typeof row !== "object" || row === null || Array.isArray(row)) throw new Error(`${file}: "sources.fastmail" must be an object`);
    const { everyMin = 2, server = "fastmail" } = row as Record<string, unknown>;
    if (typeof everyMin !== "number" || !(everyMin > 0)) throw new Error(`${file}: "sources.fastmail.everyMin" must be a number above 0`);
    if (typeof server !== "string" || server === "") throw new Error(`${file}: "sources.fastmail.server" must be the name of an oauth mcpServers entry`);
    fastmail = { everyMin, server };
  }
  return { files, watch, ...(jira ? { jira } : {}), ...(github ? { github } : {}), ...(fastmail ? { fastmail } : {}) };
}

/** Re-reads only sources from <configDir>/settings.json, for hot reload. */
export async function readSources(configDir: string): Promise<Settings["sources"]> {
  const file = join(configDir, "settings.json");
  const json: unknown = JSON.parse(await readFile(file, "utf8"));
  return parseSources(file, typeof json === "object" && json !== null ? (json as Record<string, unknown>)["sources"] : undefined);
}

function value(file: string, path: string, v: unknown): Value {
  if (typeof v === "string") return v;
  if (typeof v === "object" && v !== null && !Array.isArray(v)) {
    const { secret, prefix, ...rest } = v as { secret?: unknown; prefix?: unknown };
    if (typeof secret === "string" && secret !== "" && Object.keys(rest).length === 0 && (prefix === undefined || typeof prefix === "string")) return { secret, ...(typeof prefix === "string" ? { prefix } : {}) };
  }
  throw new Error(`${file}: "${path}" must be a string or { "secret": "<name>", "prefix"?: "<text before it, e.g. Bearer >" }`);
}

/** Validates the mcpServers section; throws with the file and path of the first problem. */
/** An http server's oauth: true/false, or Claude Code's {clientId, callbackPort} naming a pre-registered public client. */
function parseOAuth(file: string, at: string, raw: unknown): McpOAuthConfig | undefined {
  if (raw === undefined || raw === false) return undefined;
  if (raw === true) return true;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error(`${file}: "${at}" must be true, false or {clientId, callbackPort}`);
  const { clientId, callbackPort, ...rest } = raw as Record<string, unknown>;
  if (Object.keys(rest).length > 0) throw new Error(`${file}: "${at}" takes only clientId and callbackPort, not ${Object.keys(rest).join(", ")}`);
  if (clientId !== undefined && (typeof clientId !== "string" || clientId === "")) throw new Error(`${file}: "${at}.clientId" must be a non-empty string`);
  if (callbackPort !== undefined && (!Number.isInteger(callbackPort) || (callbackPort as number) < 1 || (callbackPort as number) > 65535)) throw new Error(`${file}: "${at}.callbackPort" must be a port number`);
  return { ...(clientId !== undefined ? { clientId: clientId as string } : {}), ...(callbackPort !== undefined ? { callbackPort: callbackPort as number } : {}) };
}

export function parseMcpServers(file: string, json: unknown): McpServers {
  if (json === undefined) return {};
  if (typeof json !== "object" || json === null || Array.isArray(json)) throw new Error(`${file}: "mcpServers" must be an object`);
  const out: McpServers = {};
  for (const [name, raw] of Object.entries(json)) {
    const at = `mcpServers.${name}`;
    if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(name) || name.includes(SEPARATOR)) throw new Error(`${file}: "${at}": server names use letters, digits and single hyphens (tool names are server${SEPARATOR}tool)`);
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error(`${file}: "${at}" must be an object`);
    const entry = raw as Record<string, unknown>;
    const map = (key: string) => {
      const m = entry[key];
      if (m === undefined) return undefined;
      if (typeof m !== "object" || m === null || Array.isArray(m)) throw new Error(`${file}: "${at}.${key}" must be an object`);
      return Object.fromEntries(Object.entries(m).map(([k, v]) => [k, value(file, `${at}.${key}.${k}`, v)]));
    };
    if (typeof entry["command"] === "string" && entry["command"] !== "") {
      const args = entry["args"] ?? [];
      if (!Array.isArray(args) || !args.every((a) => typeof a === "string")) throw new Error(`${file}: "${at}.args" must be an array of strings`);
      const env = map("env");
      out[name] = { command: entry["command"], args: args as string[], ...(env ? { env } : {}) };
    } else if (typeof entry["url"] === "string" && entry["url"] !== "") {
      try {
        new URL(entry["url"]);
      } catch {
        throw new Error(`${file}: "${at}.url" is not a URL`);
      }
      const headers = map("headers");
      const oauth = parseOAuth(file, `${at}.oauth`, entry["oauth"]);
      out[name] = { url: entry["url"], ...(headers ? { headers } : {}), ...(oauth !== undefined ? { oauth } : {}) };
    } else throw new Error(`${file}: "${at}" needs "command" (stdio) or "url" (http)`);
  }
  return out;
}

/** Re-reads only drive from <configDir>/settings.json, for hot reload. */
export async function readDrive(configDir: string): Promise<DriveConfig> {
  const file = join(configDir, "settings.json");
  const json: unknown = JSON.parse(await readFile(file, "utf8"));
  return parseDrive(file, typeof json === "object" && json !== null ? (json as Record<string, unknown>)["drive"] : undefined);
}

/** Re-reads only annotate from <configDir>/settings.json, for hot reload. */
export async function readAnnotate(configDir: string): Promise<AnnotateConfig> {
  const file = join(configDir, "settings.json");
  const json: unknown = JSON.parse(await readFile(file, "utf8"));
  return parseAnnotate(file, typeof json === "object" && json !== null ? (json as Record<string, unknown>)["annotate"] : undefined);
}

function parsePublicHost(file: string, value: unknown): string | undefined {
  if (value !== undefined && (typeof value !== "string" || !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(value))) throw new Error(`${file}: "panel.publicHost" must be a bare hostname like panel.example.com`);
  return value;
}

/** Re-reads only panel.publicHost from <configDir>/settings.json, for hot reload. */
export async function readPanelPublicHost(configDir: string): Promise<string | undefined> {
  const file = join(configDir, "settings.json");
  const json: unknown = JSON.parse(await readFile(file, "utf8"));
  const panel = typeof json === "object" && json !== null ? (json as Record<string, unknown>)["panel"] : undefined;
  return parsePublicHost(file, typeof panel === "object" && panel !== null ? (panel as Record<string, unknown>)["publicHost"] : undefined);
}

/** Re-reads only mcpServers from <configDir>/settings.json, for hot reload. */
export async function readMcpServers(configDir: string): Promise<McpServers> {
  const file = join(configDir, "settings.json");
  const json: unknown = JSON.parse(await readFile(file, "utf8"));
  return parseMcpServers(file, typeof json === "object" && json !== null ? (json as Record<string, unknown>)["mcpServers"] : undefined);
}

/**
 * Adds (or replaces) one http MCP server in <configDir>/settings.json; the settings watcher hot-reloads the hub.
 * Only url servers: a stdio entry would let an agent run any command on the host, so those stay a hand edit.
 * Writes through tmp+rename so a crash never leaves a cut-off settings.json.
 */
export async function addMcpServer(configDir: string, name: string, entry: { url: string; oauth?: boolean | McpOAuthConfig; headers?: Record<string, Value> }): Promise<{ added: string; replaced: boolean }> {
  const file = join(configDir, "settings.json");
  const json: unknown = JSON.parse(await readFile(file, "utf8"));
  if (typeof json !== "object" || json === null || Array.isArray(json)) throw new Error(`${file}: the root must be an object`);
  const root = json as Record<string, unknown>;
  const servers = (root["mcpServers"] ?? {}) as Record<string, unknown>;
  const raw = { url: entry.url, ...(entry.headers ? { headers: entry.headers } : {}), ...(entry.oauth !== undefined && entry.oauth !== false ? { oauth: entry.oauth } : {}) };
  parseMcpServers(file, { [name]: raw }); // validate the new entry before touching the file
  const replaced = name in servers;
  root["mcpServers"] = { ...servers, [name]: raw };
  const tmp = `${file}.tmp-${process.pid}`;
  await writeFile(tmp, `${JSON.stringify(root, null, 2)}\n`);
  await rename(tmp, file);
  return { added: name, replaced };
}

const PROMPT_FILES = { routing: "routing-prompt.md", agentThread: "agent-thread.md" } as const;

const DEFAULTS = {
  router: { backend: "claude", model: "haiku" },
  telegram: { enabled: false, allowedUserIds: [] },
  observer: { usageThreshold: 0.7 },
  panel: { enabled: true, port: 7333 },
};

/**
 * Loads <configDir>/settings.json. First run writes the defaults;
 * an existing settings file or prompt is never overwritten.
 */
export async function loadSettings(input: { configDir: string; defaultsDir: string }): Promise<Settings> {
  const file = join(input.configDir, "settings.json");
  await mkdir(input.configDir, { recursive: true });
  try {
    await writeFile(file, JSON.stringify(DEFAULTS, null, 2) + "\n", { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }

  let json: unknown;
  try {
    json = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    throw new Error(`${file}: not valid JSON (${(error as Error).message})`);
  }
  const str = (path: string, value: unknown): string => {
    if (typeof value !== "string" || value === "") throw new Error(`${file}: "${path}" must be a non-empty string`);
    return value;
  };
  const obj = (path: string, value: unknown): Record<string, unknown> => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${file}: "${path}" must be an object`);
    return value as Record<string, unknown>;
  };
  const root = obj("(root)", json);
  const router = obj("router", root["router"]);
  // Prompts ship with the product: a key left out reads the repo's file (defaultsDir) directly, so they never go stale; a path set here overrides.
  const prompts = root["prompts"] === undefined ? {} : obj("prompts", root["prompts"]);
  const promptPath = (key: keyof typeof PROMPT_FILES, value: unknown) => {
    if (value === undefined) return join(input.defaultsDir, PROMPT_FILES[key]);
    const p = str(`prompts.${key}`, value);
    return isAbsolute(p) ? p : resolve(input.configDir, p);
  };
  const backend = router["backend"];
  if (backend !== undefined && backend !== "claude" && backend !== "jev") throw new Error(`${file}: "router.backend" must be "claude" or "jev"`);
  // A file without "backend" predates backends: its model name belongs to jev, so claude falls back to its default.
  const model = backend === undefined ? "haiku" : str("router.model", router["model"]);
  const baseUrl = router["baseUrl"] === undefined ? "https://api.typesafe.ai" : str("router.baseUrl", router["baseUrl"]);
  // A new thread's agent is a weightier call than placing an event: a stronger Claude model weighs the work against the quota.
  const agentModel = router["agentModel"] === undefined ? "opus" : str("router.agentModel", router["agentModel"]);
  const telegram = root["telegram"] === undefined ? {} : obj("telegram", root["telegram"]);
  const enabled = telegram["enabled"] ?? false;
  if (typeof enabled !== "boolean") throw new Error(`${file}: "telegram.enabled" must be true or false`);
  const ids = telegram["allowedUserIds"] ?? [];
  if (!Array.isArray(ids) || !ids.every((id) => Number.isInteger(id))) throw new Error(`${file}: "telegram.allowedUserIds" must be an array of integers`);
  const observer = root["observer"] === undefined ? {} : obj("observer", root["observer"]);
  const usageThreshold = observer["usageThreshold"] ?? DEFAULTS.observer.usageThreshold;
  if (typeof usageThreshold !== "number" || !(usageThreshold > 0 && usageThreshold <= 1)) throw new Error(`${file}: "observer.usageThreshold" must be a number above 0 and at most 1`);
  const panel = root["panel"] === undefined ? {} : obj("panel", root["panel"]);
  const panelEnabled = panel["enabled"] ?? DEFAULTS.panel.enabled;
  if (typeof panelEnabled !== "boolean") throw new Error(`${file}: "panel.enabled" must be true or false`);
  const panelPort = panel["port"] ?? DEFAULTS.panel.port;
  if (typeof panelPort !== "number" || !Number.isInteger(panelPort) || panelPort < 1 || panelPort > 65535) throw new Error(`${file}: "panel.port" must be an integer from 1 to 65535`);
  const publicHost = parsePublicHost(file, panel["publicHost"]);
  const webSearch = root["webSearch"] ?? true;
  if (typeof webSearch !== "boolean") throw new Error(`${file}: "webSearch" must be true or false`);
  const defaultAgent = root["defaultAgent"] === undefined ? DEFAULT_AGENT : str("defaultAgent", root["defaultAgent"]);
  const models = root["models"] === undefined ? {} : obj("models", root["models"]);
  for (const [name, note] of Object.entries(models)) str(`models.${name}`, note);
  return {
    defaultAgent,
    models: models as Record<string, string>,
    drive: parseDrive(file, root["drive"]),
    annotate: parseAnnotate(file, root["annotate"]),
    webSearch,
    panel: { enabled: panelEnabled, port: panelPort, ...(publicHost === undefined ? {} : { publicHost }) },
    telegram: { enabled, allowedUserIds: ids as number[] },
    observer: { usageThreshold },
    mcpServers: parseMcpServers(file, root["mcpServers"]),
    sources: parseSources(file, root["sources"]),
    router: { backend: backend ?? "claude", model, baseUrl, agentModel },
    prompts: { routing: promptPath("routing", prompts["routing"]), agentThread: promptPath("agentThread", prompts["agentThread"]) },
  };
}
