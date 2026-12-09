import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

/**
 * A small LSP client over stdio for code navigation in a worktree: one language server per root, shared by every call
 * (and every thread on that root) until it sits idle for IDLE_MS. The server is TypeScript's own native one
 * (typescript 7's tsc --lsp --stdio) from the root's node_modules. Sharing it per root in-process plays lspmux's part.
 */

const IDLE_MS = 10 * 60_000;
const REQUEST_MS = 30_000;

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };
export type Location = { path: string; line: number; character: number; text: string };

/** The language server command for a root: the root's typescript native binary in LSP mode. */
function serverCommand(root: string): { command: string; args: string[] } {
  const require = createRequire(join(root, "package.json"));
  let pkgJson: string;
  try {
    pkgJson = require.resolve(`@typescript/typescript-${process.platform}-${process.arch}/package.json`, { paths: [dirname(require.resolve("typescript/package.json"))] });
  } catch {
    throw new Error(`no native TypeScript language server for ${process.platform}-${process.arch} under ${root}`);
  }
  const exe = join(dirname(pkgJson), "lib", "tsc");
  if (!existsSync(exe)) throw new Error(`TypeScript native binary missing at ${exe}`);
  return { command: exe, args: ["--lsp", "--stdio"] };
}

class LspServer {
  readonly root: string;
  readonly #child: ChildProcess;
  readonly #pending = new Map<number, Pending>();
  readonly #opened = new Map<string, number>();
  readonly #diagnostics = new Map<string, { at: number; items: unknown[] }>();
  readonly #diagnosticWaiters = new Map<string, (() => void)[]>();
  #buffer = Buffer.alloc(0);
  #nextId = 1;
  #idle: ReturnType<typeof setTimeout> | undefined;
  #dead: string | undefined;
  readonly ready: Promise<void>;
  readonly onExit: () => void;

  constructor(root: string, onExit: () => void) {
    this.root = root;
    this.onExit = onExit;
    const { command, args } = serverCommand(root);
    this.#child = spawn(command, args, { cwd: root, stdio: ["pipe", "pipe", "ignore"] });
    this.#child.stdout!.on("data", (chunk: Buffer) => this.#read(chunk));
    this.#child.on("exit", (code) => this.#die(`language server exited (${code})`));
    this.#child.on("error", (error) => this.#die(`language server failed to start: ${error.message}`));
    this.ready = this.request("initialize", {
      processId: process.pid,
      rootUri: pathToFileURL(root).toString(),
      workspaceFolders: [{ uri: pathToFileURL(root).toString(), name: "root" }],
      capabilities: { textDocument: { definition: {}, references: {}, hover: { contentFormat: ["plaintext", "markdown"] }, documentSymbol: { hierarchicalDocumentSymbolSupport: true }, publishDiagnostics: {}, diagnostic: {} } },
    }).then(() => this.#notify("initialized", {}));
    this.#touch();
  }

  #die(reason: string): void {
    if (this.#dead !== undefined) return;
    this.#dead = reason;
    clearTimeout(this.#idle);
    for (const p of this.#pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
    this.#pending.clear();
    this.onExit();
  }

  #touch(): void {
    clearTimeout(this.#idle);
    this.#idle = setTimeout(() => this.stop(), IDLE_MS);
    this.#idle.unref?.();
  }

  stop(): void {
    if (this.#dead !== undefined) return;
    this.#notify("exit", undefined);
    this.#child.kill();
    this.#die("stopped");
  }

  #send(message: object): void {
    const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }), "utf8");
    this.#child.stdin!.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]));
  }

  #notify(method: string, params: unknown): void {
    if (this.#dead === undefined) this.#send({ method, ...(params === undefined ? {} : { params }) });
  }

  request(method: string, params: unknown): Promise<unknown> {
    if (this.#dead !== undefined) return Promise.reject(new Error(this.#dead));
    this.#touch();
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, REQUEST_MS);
      this.#pending.set(id, { resolve, reject, timer });
      this.#send({ id, method, params });
    });
  }

  #read(chunk: Buffer): void {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    for (;;) {
      const end = this.#buffer.indexOf("\r\n\r\n");
      if (end < 0) return;
      const length = Number(/Content-Length:\s*(\d+)/i.exec(this.#buffer.subarray(0, end).toString("ascii"))?.[1]);
      if (!Number.isFinite(length)) {
        this.#buffer = this.#buffer.subarray(end + 4);
        continue;
      }
      if (this.#buffer.length < end + 4 + length) return;
      const body = this.#buffer.subarray(end + 4, end + 4 + length).toString("utf8");
      this.#buffer = this.#buffer.subarray(end + 4 + length);
      let message: { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: { message?: string } };
      try {
        message = JSON.parse(body) as typeof message;
      } catch {
        continue;
      }
      this.#dispatch(message);
    }
  }

  #dispatch(message: { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: { message?: string } }): void {
    if (message.method !== undefined && message.id !== undefined) {
      // A request from the server (configuration, capability registration, progress): answered with an empty result.
      this.#send({ id: message.id, result: message.method === "workspace/configuration" ? [] : null });
      return;
    }
    if (message.method === "textDocument/publishDiagnostics") {
      const p = message.params as { uri?: string; diagnostics?: unknown[] } | undefined;
      if (p?.uri !== undefined) {
        this.#diagnostics.set(p.uri, { at: Date.now(), items: p.diagnostics ?? [] });
        for (const wake of this.#diagnosticWaiters.get(p.uri) ?? []) wake();
        this.#diagnosticWaiters.delete(p.uri);
      }
      return;
    }
    if (typeof message.id !== "number") return;
    const pending = this.#pending.get(message.id);
    if (pending === undefined) return;
    this.#pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) pending.reject(new Error(message.error.message ?? "language server error"));
    else pending.resolve(message.result);
  }

  /** Opens (or refreshes, when the file changed on disk) a document so the server sees its current text. */
  sync(file: string): string {
    const uri = pathToFileURL(file).toString();
    const text = readFileSync(file, "utf8");
    const version = this.#opened.get(uri);
    if (version === undefined) {
      this.#opened.set(uri, 1);
      this.#notify("textDocument/didOpen", { textDocument: { uri, languageId: languageOf(file), version: 1, text } });
    } else {
      this.#opened.set(uri, version + 1);
      this.#notify("textDocument/didChange", { textDocument: { uri, version: version + 1 }, contentChanges: [{ text }] });
    }
    return uri;
  }

  /** Diagnostics of a file: a pull request when the server supports it, else the next push (waiting up to waitMs). */
  async diagnostics(uri: string, waitMs = 4_000): Promise<unknown[]> {
    try {
      const report = (await this.request("textDocument/diagnostic", { textDocument: { uri } })) as { items?: unknown[] } | null;
      if (report && Array.isArray(report.items)) return report.items;
    } catch {
      // Pull diagnostics unsupported: fall back to the pushed ones.
    }
    const since = Date.now();
    const known = this.#diagnostics.get(uri);
    if (known !== undefined && known.at >= since - 1_000) return known.items;
    await new Promise<void>((done) => {
      const timer = setTimeout(done, waitMs);
      this.#diagnosticWaiters.set(uri, [...(this.#diagnosticWaiters.get(uri) ?? []), () => { clearTimeout(timer); done(); }]);
    });
    return this.#diagnostics.get(uri)?.items ?? [];
  }
}

function languageOf(file: string): string {
  if (/\.tsx$/.test(file)) return "typescriptreact";
  if (/\.(ts|mts|cts)$/.test(file)) return "typescript";
  if (/\.jsx$/.test(file)) return "javascriptreact";
  if (/\.(js|mjs|cjs)$/.test(file)) return "javascript";
  if (/\.rs$/.test(file)) return "rust";
  return "plaintext";
}

const servers = new Map<string, LspServer>();

function serverFor(root: string): LspServer {
  let server = servers.get(root);
  if (server === undefined) {
    server = new LspServer(root, () => servers.delete(root));
    servers.set(root, server);
  }
  return server;
}

/** Stops every language server (host shutdown). */
export function stopLspServers(): void {
  for (const server of [...servers.values()]) server.stop();
}

/** One navigation query in root: positions are 1-based; symbol (a name on that line) may stand in for character. */
export async function lspQuery(root: string, input: { action: "definition" | "references" | "hover" | "diagnostics" | "symbols"; path: string; line?: number; character?: number; symbol?: string }): Promise<unknown> {
  const file = isAbsolute(input.path) ? input.path : resolve(root, input.path);
  const rel = relative(root, file);
  if (rel.startsWith("..") || isAbsolute(rel)) throw new Error("path must be inside the worktree");
  if (!existsSync(file)) throw new Error(`no such file: ${rel}`);
  const server = serverFor(root);
  await server.ready;
  const uri = server.sync(file);
  const lines = readFileSync(file, "utf8").split("\n");
  const where = (): { line: number; character: number } => {
    if (input.line === undefined) throw new Error(`${input.action} needs line (1-based)`);
    const text = lines[input.line - 1];
    if (text === undefined) throw new Error(`${rel} has ${lines.length} lines`);
    if (input.symbol !== undefined) {
      const at = new RegExp(`(?<![\\w$])${input.symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w$])`).exec(text)?.index;
      if (at === undefined) throw new Error(`${input.symbol} is not on line ${input.line}: ${text.trim().slice(0, 200)}`);
      return { line: input.line - 1, character: at };
    }
    return { line: input.line - 1, character: Math.max(0, (input.character ?? 1) - 1) };
  };
  const show = (loc: { uri?: string; targetUri?: string; range?: Range; targetSelectionRange?: Range }): Location | undefined => {
    const u = loc.targetUri ?? loc.uri;
    const range = loc.targetSelectionRange ?? loc.range;
    if (u === undefined || range === undefined) return undefined;
    const path = fileURLToPath(u);
    let text = "";
    try {
      text = (readFileSync(path, "utf8").split("\n")[range.start.line] ?? "").trim().slice(0, 200);
    } catch {
      // A file outside reach (a lib .d.ts that vanished): the location alone.
    }
    const r = relative(root, path);
    return { path: r.startsWith("..") ? path : r, line: range.start.line + 1, character: range.start.character + 1, text };
  };
  switch (input.action) {
    case "definition": {
      const result = await server.request("textDocument/definition", { textDocument: { uri }, position: where() });
      return (Array.isArray(result) ? result : result ? [result] : []).map(show).filter(Boolean);
    }
    case "references": {
      const result = await server.request("textDocument/references", { textDocument: { uri }, position: where(), context: { includeDeclaration: true } });
      const all = (Array.isArray(result) ? result : []).map(show).filter(Boolean);
      return all.length > 100 ? { count: all.length, first: all.slice(0, 100) } : all;
    }
    case "hover": {
      const result = (await server.request("textDocument/hover", { textDocument: { uri }, position: where() })) as { contents?: unknown } | null;
      const c = result?.contents;
      const text = typeof c === "string" ? c : Array.isArray(c) ? c.map((x) => (typeof x === "string" ? x : (x as { value?: string }).value ?? "")).join("\n") : typeof c === "object" && c !== null ? ((c as { value?: string }).value ?? "") : "";
      return text === "" ? "No hover information here." : text;
    }
    case "diagnostics": {
      const items = (await server.diagnostics(uri)) as { range?: Range; severity?: number; message?: string; code?: unknown }[];
      if (items.length === 0) return "No diagnostics.";
      const severity = ["", "error", "warning", "info", "hint"];
      return items.slice(0, 100).map((d) => ({ line: (d.range?.start.line ?? 0) + 1, character: (d.range?.start.character ?? 0) + 1, severity: severity[d.severity ?? 1] ?? "error", message: d.message ?? "", ...(d.code === undefined ? {} : { code: d.code }) }));
    }
    case "symbols": {
      const result = await server.request("textDocument/documentSymbol", { textDocument: { uri } });
      const out: string[] = [];
      const walk = (items: unknown, depth: number) => {
        for (const s of Array.isArray(items) ? (items as { name?: string; kind?: number; range?: Range; location?: { range?: Range }; children?: unknown }[]) : []) {
          const range = s.range ?? s.location?.range;
          out.push(`${"  ".repeat(depth)}${s.name ?? "?"} (${SYMBOL_KINDS[s.kind ?? 0] ?? "symbol"}) :${(range?.start.line ?? 0) + 1}`);
          if (out.length >= 300) return;
          walk(s.children, depth + 1);
        }
      };
      walk(result, 0);
      return out.length === 0 ? "No symbols." : out.join("\n");
    }
  }
}

type Range = { start: { line: number; character: number }; end: { line: number; character: number } };

const SYMBOL_KINDS = ["", "file", "module", "namespace", "package", "class", "method", "property", "field", "constructor", "enum", "interface", "function", "variable", "constant", "string", "number", "boolean", "array", "object", "key", "null", "enum member", "struct", "event", "operator", "type parameter"];
