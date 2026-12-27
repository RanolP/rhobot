import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import { connect } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { miseShimsDir } from "../config/paths.ts";
import type { Keep, KeptMap } from "../durable/kept.ts";
import type { Runner } from "../supervisor/releases.ts";
import { insideDir } from "../supervisor/file-permission.ts";
import { CODE_SECRET_PATHS, CODE_TOOLCHAIN_PATHS, coderEnv, listableParents, taskZdotdir, withShims } from "./code-tasks.ts";
import { parsePs } from "./leftovers.ts";
import { FILE_WATCH, LOCALHOST } from "./network.ts";

/**
 * A dev server of a code task's worktree that the user works in from the panel (code_serve). The task's own processes end with
 * its run (leftovers.ts); this one is rhobot's child, so it stays until it is stopped, and a restart of rhobot starts it again.
 * - It runs in its own Seatbelt profile: writes only the worktree and the cache, reaches only this machine's localhost.
 * - The panel passes its pages on under /api/dev/<key>/ (forwardDev), so it opens wherever the panel does, a tunnel included.
 */
export const DEV_PATH = /^\/api\/dev\/([0-9a-f]{32})(\/.*)$/;

/** pid, startedAt (epoch seconds): the process group running it, to stop one a crash of rhobot left behind. */
type Row = { threadId: string; command: string; port: number; key: string; pid?: number; startedAt?: number };
export type DevPlace = { repo: string; dir: string; gitDir: string; cacheDir: string };
export type DevServersOptions = {
  keep: Keep;
  run: Runner;
  /** Where a task's worktree is; undefined once it is gone. */
  place: (id: string) => Promise<DevPlace | undefined>;
  /** The repo's extra sandbox entries (network.ts): a server needs localhost there, and file-watch to watch files. */
  network: (repo: string) => string[];
  env: Record<string, string | undefined>;
  /** rhobot's own config and data, unreadable but for the task's folders. */
  privateDirs: string[];
  readyMs?: number;
};

const LOG_CHARS = 4_000;
const READY_MS = 90_000;
const MAX_SERVERS = 5;
/** Restarts of a server that keeps ending on its own, before it is left stopped. */
const MAX_RESTARTS = 3;

const real = (path: string): string => (existsSync(path) ? realpathSync(path) : path);
const home = (path: string): string => path.replace(/^~(?=\/)/, homedir());
const subpaths = (paths: readonly string[]): string => paths.map((p) => `(subpath ${JSON.stringify(real(home(p)))})`).join(" ");
/** Every folder above the paths, up to the root. */
const above = (paths: readonly string[]): string[] => {
  const found = new Set<string>();
  for (const path of paths) for (let d = dirname(path); !found.has(d); d = dirname(d)) found.add(d);
  return [...found];
};

/** The Seatbelt profile of a dev server; a later rule wins over an earlier one. */
export function devProfile(place: Pick<DevPlace, "dir" | "gitDir" | "cacheDir">, options: { privateDirs: readonly string[]; watch: boolean }): string {
  const dir = real(place.dir);
  const privateDirs = options.privateDirs.map(real);
  const parents = listableParents(dir, privateDirs).map((p) => `(regex #"^${p.replace(/[.+()]/g, "\\$&")}$")`).join(" ");
  const toolchains = CODE_TOOLCHAIN_PATHS.map(home);
  const secretsInside = CODE_SECRET_PATHS.map(home).filter((p) => toolchains.some((t) => insideDir(t, p)));
  const services = ["com.apple.system.opendirectoryd.libinfo", "com.apple.system.notification_center", "com.apple.system.logger", "com.apple.logd", ...(options.watch ? ["com.apple.FSEvents"] : [])];
  return [
    "(version 1)(allow default)",
    `(deny file-write*)(allow file-write* ${subpaths([dir, place.cacheDir])} (literal "/dev/null") (literal "/dev/tty") (literal "/dev/dtracehelper"))`,
    `(deny file-read* ${subpaths([...CODE_SECRET_PATHS, ...privateDirs])})(allow file-read-metadata ${subpaths(privateDirs)})`,
    `(allow file-read* ${subpaths([dir, place.gitDir, place.cacheDir, ...CODE_TOOLCHAIN_PATHS])} ${parents})`,
    // git resolves its paths with an lstat of every folder above them, denied ones (~/Library/Application Support) too: that they exist, not what is in them.
    `(allow file-read-metadata ${above([dir, real(place.gitDir), real(place.cacheDir), ...toolchains.map(real)]).map((p) => `(literal ${JSON.stringify(p)})`).join(" ")})`,
    ...(secretsInside.length === 0 ? [] : [`(deny file-read* ${subpaths(secretsInside)})`]),
    '(deny network*)(allow network-bind (local ip "localhost:*"))(allow network-inbound (local ip "localhost:*"))(allow network-outbound (remote ip "localhost:*"))',
    `(deny mach-lookup)(allow mach-lookup ${services.map((s) => `(global-name "${s}")`).join(" ")})`,
    "(deny appleevent-send)(deny signal)(allow signal (target same-sandbox))",
  ].join("");
}

const listening = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", () => resolve(false));
  });
/** Whether anything is left of a process group; one of ended processes nobody waited for still counts. */
const groupLeft = (pgid: number): boolean => {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
};
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class DevServers {
  readonly #o: DevServersOptions;
  /** By code task: a worktree has one server. */
  readonly #rows: KeptMap<Row>;
  readonly #live = new Map<string, { child: ChildProcess; log: string; ended: boolean }>();
  readonly #restarts = new Map<string, number>();
  #stopped = false;

  constructor(options: DevServersOptions) {
    this.#o = options;
    this.#rows = options.keep<Row>("dev-servers");
  }

  /** Starts (or replaces) the task's server and waits until its port answers. site: the path it has in the panel. */
  async serve(threadId: string, input: { id: string; command: string; port: number }): Promise<{ site: string; port: number; log: string }> {
    const { id, command, port } = input;
    await this.stop(id);
    if (this.#rows.size >= MAX_SERVERS) throw new Error(`${MAX_SERVERS} dev servers run already (${this.#rows.entries().map(([k]) => k).join(", ")}); stop one with code_serve stop`);
    if (await listening(port)) throw new Error(`port ${port} is taken by another process; give another`);
    const row: Row = { threadId, command, port, key: randomBytes(16).toString("hex") };
    this.#rows.set(id, row);
    try {
      await this.#start(id);
      const until = Date.now() + (this.#o.readyMs ?? READY_MS);
      while (!(await listening(port))) {
        const live = this.#live.get(id);
        if (live === undefined || live.ended) throw new Error(`the command ended before port ${port} answered:\n${live?.log ?? ""}`);
        if (Date.now() > until) throw new Error(`port ${port} did not answer in time; build first with code_send, then serve. Its output:\n${live.log}`);
        await sleep(25);
      }
    } catch (error) {
      await this.stop(id);
      throw error;
    }
    return { site: `/api/dev/${row.key}/`, port, log: this.#live.get(id)?.log ?? "" };
  }

  async #start(id: string): Promise<void> {
    const row = this.#rows.get(id);
    if (row === undefined || this.#stopped) return;
    const place = await this.#o.place(id);
    if (place === undefined) {
      this.#rows.delete(id);
      throw new Error(`no worktree for ${id}`);
    }
    const allowed = this.#o.network(place.repo);
    if (!allowed.includes(LOCALHOST)) throw new Error(`${place.repo} may not open local ports yet: code_network add localhost asks the user`);
    const tmp = join(place.cacheDir, "dev-tmp");
    mkdirSync(tmp, { recursive: true });
    const env = Object.fromEntries(Object.entries(coderEnv(this.#o.env)).filter(([name]) => !name.startsWith("CLAUDE_")));
    const profile = devProfile(place, { privateDirs: this.#o.privateDirs, watch: allowed.includes(FILE_WATCH) });
    const child = spawn("/usr/bin/sandbox-exec", ["-p", profile, "/bin/zsh", "-c", row.command], {
      cwd: place.dir,
      env: { ...env, PATH: withShims(this.#o.env["PATH"], miseShimsDir()), TMPDIR: tmp, XDG_CACHE_HOME: place.cacheDir, ZDOTDIR: taskZdotdir(join(place.cacheDir, "zdotdir"), miseShimsDir()) },
      stdio: ["ignore", "pipe", "pipe"],
      // A group of its own, so that what the command starts is stopped with it.
      detached: true,
    });
    const live = { child, log: "", ended: false };
    this.#live.set(id, live);
    const startedAt = Date.now() / 1000;
    if (child.pid !== undefined) this.#rows.set(id, { ...row, pid: child.pid, startedAt });
    const note = (chunk: Buffer) => { live.log = (live.log + chunk.toString()).slice(-LOG_CHARS); };
    child.stdout.on("data", note);
    child.stderr.on("data", note);
    child.on("error", (error) => { live.log += error.message; live.ended = true; });
    child.on("exit", (code, signal) => {
      live.ended = true;
      // Replaced or stopped on purpose: that one is no longer the live one.
      if (this.#live.get(id) !== live || this.#stopped) return;
      console.error(`dev-server: ${id} ended (${signal ?? code}): ${live.log.slice(-500)}`);
      // One that never came up is serve's to report; one that had run is brought back.
      const n = this.#restarts.get(id) ?? 0;
      if (Date.now() / 1000 - startedAt < 10 || n >= MAX_RESTARTS) return;
      this.#restarts.set(id, n + 1);
      setTimeout(() => { if (this.#live.get(id) === live) this.#start(id).catch((e: unknown) => console.error(`dev-server: ${id} not restarted: ${String(e)}`)); }, 1_000).unref();
    });
  }

  /** Ends the group a row names, unless its pid is another program's by now. */
  async #end(row: Row): Promise<void> {
    if (row.pid === undefined || row.startedAt === undefined) return;
    const pid = row.pid, since = row.startedAt;
    const ours = async () => {
      const r = await this.#o.run("/bin/ps", ["-g", String(pid), "-ww", "-o", "pid=,ppid=,pgid=,etime=,command="], "/", 64_000_000);
      if (r.code !== 0 && r.output.trim() !== "") throw new Error(`ps exited ${r.code}: ${r.output.slice(-500)}`); // 1 and nothing said: no such group
      const group = parsePs(r.output, Date.now() / 1000).filter((p) => p.pgid === pid && !p.command.endsWith("<defunct>"));
      // The system gives a pid out again: only a group whose leader is as old as the row, or whose members are no older, is ours.
      const leader = group.find((p) => p.pid === pid);
      return group.length > 0 && group.every((p) => p.started >= since - 2) && (leader === undefined || leader.started <= since + 2);
    };
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      if (!(await ours())) return;
      try {
        process.kill(-pid, signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
      for (const end = Date.now() + 1_000; Date.now() < end; await sleep(10)) if (!groupLeft(pid)) return;
    }
  }

  /** Stops the task's server for good; false when it had none. */
  async stop(id: string): Promise<boolean> {
    const row = this.#rows.get(id);
    if (row === undefined) return false;
    this.#live.delete(id);
    this.#restarts.delete(id);
    this.#rows.delete(id);
    await this.#end(row);
    return true;
  }

  /** After a restart of rhobot: every server comes back on its port and under its key, so a page open in the panel goes on. */
  async recover(): Promise<void> {
    for (const [id, row] of this.#rows.entries()) {
      try {
        await this.#end(row);
        await this.#start(id);
      } catch (error) {
        console.error(`dev-server: ${id} not started again: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /** Before this process ends: the servers end too, their rows stay for the next one. */
  async stopping(): Promise<void> {
    this.#stopped = true;
    await Promise.all(this.#rows.values().map((row) => this.#end(row).catch((error: unknown) => console.error(`dev-server: not stopped: ${String(error)}`))));
  }

  list(): { id: string; threadId: string; command: string; port: number; site: string; running: boolean; log: string }[] {
    return this.#rows.entries().map(([id, r]) => {
      const live = this.#live.get(id);
      return { id, threadId: r.threadId, command: r.command, port: r.port, site: `/api/dev/${r.key}/`, running: live !== undefined && !live.ended, log: live?.log ?? "" };
    });
  }

  /** The port behind a key of DEV_PATH. */
  port(key: string): number | undefined {
    return this.#rows.values().find((r) => r.key === key)?.port;
  }
}

/** Runs first in every page passed on: the server writes its paths from its own root ("/api/list"), which here is the panel's. */
const devScript = (base: string): string =>
  `<script>(()=>{const b=${JSON.stringify(base)},o=location.origin;const f=(u)=>{const s=String(u);if(s.startsWith(b)||s.startsWith("//"))return u;if(s.startsWith("/"))return b+s.slice(1);if(s.startsWith(o+"/")&&!s.startsWith(o+b))return o+b+s.slice(o.length+1);return u};` +
  `const F=window.fetch;window.fetch=(u,i)=>F(u instanceof Request?u:f(u),i);const E=window.EventSource;window.EventSource=class extends E{constructor(u,i){super(f(u),i)}};` +
  `const O=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u,...r){return O.call(this,m,f(u),...r)}})()</script>`;

/** A page of the server as the panel passes it on. */
export function devPage(html: string, base: string): string {
  const rebased = html.replace(/(\s(?:src|href|action)=)(["'])\/(?!\/)/gi, (_, name: string, quote: string) => `${name}${quote}${base}`)
    // Fonts and pictures named in its styles, and in a script's new FontFace(name, 'url("/x")').
    .replace(/\burl\((["']?)\/(?!\/)/g, (_, quote: string) => `url(${quote}${base}`);
  const at = /<head[^>]*>/i.exec(rebased) ?? /<!doctype[^>]*>/i.exec(rebased);
  const cut = at === null ? 0 : at.index + at[0].length;
  return rebased.slice(0, cut) + devScript(base) + rebased.slice(cut);
}

/**
 * Passes one request on to the dev server at port. The page must not act as the panel: every answer carries a CSP sandbox, so
 * even opened on its own it has an opaque origin, without the panel's cookie. Such a page is a stranger to its own server too,
 * so the answers allow any origin; the unguessable key in the path is what lets a request in. No cookie goes either way.
 */
export function forwardDev(req: IncomingMessage, res: ServerResponse, o: { port: number; base: string; path: string; waitMs?: number }): void {
  const cors: OutgoingHttpHeaders = { "Access-Control-Allow-Origin": "*", "Content-Security-Policy": "sandbox allow-scripts allow-forms allow-modals allow-downloads", "Referrer-Policy": "no-referrer" };
  if (req.method === "OPTIONS") return void res.writeHead(204, { ...cors, "Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, PATCH, DELETE", "Access-Control-Allow-Headers": "content-type" }).end();
  const { cookie: _c, authorization: _a, origin, referer: _r, connection: _n, ...headers } = req.headers;
  const own = `127.0.0.1:${o.port}`;
  const read = req.method === "GET" || req.method === "HEAD";
  const until = Date.now() + (o.waitMs ?? 20_000);
  const send = () => {
    if (res.destroyed) return;
    const up = httpRequest({ host: "127.0.0.1", port: o.port, method: req.method, path: o.path, headers: { ...headers, host: own, "accept-encoding": "identity", ...(origin === undefined ? {} : { origin: `http://${own}` }) } }, (answer) => {
      const { "set-cookie": _s, connection: _k, ...rest } = answer.headers;
      const status = answer.statusCode ?? 500;
      if (typeof rest.location === "string") rest.location = rest.location.replace(`http://${own}/`, "/").replace(/^\/(?!\/)/, o.base);
      answer.on("error", () => res.destroy());
      if (!/^text\/html\b/i.test(rest["content-type"] ?? "") || req.method === "HEAD") {
        res.writeHead(status, { ...rest, ...cors });
        return void answer.pipe(res);
      }
      const chunks: Buffer[] = [];
      answer.on("data", (c: Buffer) => chunks.push(c));
      answer.on("end", () => {
        const body = Buffer.from(devPage(Buffer.concat(chunks).toString("utf8"), o.base));
        const { "transfer-encoding": _t, etag: _e, ...plain } = rest;
        res.writeHead(status, { ...plain, ...cors, "content-length": body.length }).end(body);
      });
    });
    up.on("error", (error: NodeJS.ErrnoException) => {
      if (res.headersSent) return void res.destroy();
      // It starts again with rhobot: a page left open waits for it, since an EventSource answered with an error never asks again.
      if (read && error.code === "ECONNREFUSED" && Date.now() < until) return void setTimeout(send, 50);
      res.writeHead(503, { "content-type": "text/plain; charset=utf-8", ...cors }).end("개발 서버가 응답하지 않아");
    });
    res.on("close", () => up.destroy());
    if (read) up.end();
    else req.pipe(up);
  };
  send();
}
