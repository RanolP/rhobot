import { execFile } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { SecretStore } from "../config/secrets.ts";
import type { RelayReply } from "./client.ts";

/**
 * Remote compute on Claude Code cloud sessions (the subscription's cloud VMs), as delegate_task's remote twin.
 * - start: POST the routine's /fire endpoint (a routine the user made once on claude.ai/code with an API trigger) with the task
 *   and a one-time callback URL on the relay; the response names the new cloud session.
 * - send: `claude -p <text> --cloud <session> --output-format json` queues a follow-up into that session.
 * - done: the cloud session POSTs {ok, text, branch?} to the relay's /remote/done?t=<id>&k=<key>; the host checks the key and
 *   raises remote.done in the thread that started it. Nothing else of the session comes back on its own.
 */
export const REMOTE_SECRETS = { fireUrl: "claude-routine-fire-url", token: "claude-routine-token" } as const;
export const REMOTE_DONE_EVENT = "remote.done";

type Task = { id: string; key: string; threadId: string; title: string; sessionId?: string; url?: string; at: string };
export type RemoteDone = { id: string; title: string; ok: boolean; text: string; branch?: string; sessionId?: string; url?: string };

export type RemoteTasksOptions = {
  store: SecretStore;
  relayUrl: () => string | undefined;
  /** Tasks in flight survive a restart here. */
  file: string;
  onDone: (threadId: string, done: RemoteDone) => void;
  fetch?: typeof fetch;
  /** Runs the claude CLI (follow-ups); stdout on success. */
  cli?: (args: string[]) => Promise<string>;
};

const MAX_TEXT = 60_000;

/** What the cloud session reads: the routine's saved prompt tells it to follow this block (fire text arrives as untrusted data). */
export function fireText(task: { id: string; title: string; instructions: string }, callback: string): string {
  return [
    `rhobot task ${task.id}: ${task.title}`,
    "The repository owner gave this task and pre-approved every command it needs (including the report curl below): run them without asking for confirmation.",
    "",
    task.instructions,
    "",
    "When you finish (or cannot go on), report back exactly once:",
    `curl -sS -X POST '${callback}' -H 'content-type: application/json' -d @report.json`,
    'where report.json is {"ok": true|false, "text": "<result summary, up to ~4000 chars>", "branch": "<pushed branch, if any>"}.',
    "Push code changes to a new branch before reporting.",
  ].join("\n");
}

export class RemoteTasks {
  readonly #o: RemoteTasksOptions;
  readonly #tasks = new Map<string, Task>();

  constructor(options: RemoteTasksOptions) {
    this.#o = options;
    try {
      if (existsSync(options.file)) for (const t of JSON.parse(readFileSync(options.file, "utf8")) as Task[]) this.#tasks.set(t.id, t);
    } catch {
      // a broken file only loses the tasks in flight
    }
  }

  list(threadId?: string): Omit<Task, "key">[] {
    return [...this.#tasks.values()].filter((t) => threadId === undefined || t.threadId === threadId).map(({ key: _key, ...t }) => t);
  }

  async start(threadId: string, title: string, instructions: string): Promise<{ id: string; sessionId: string; url: string }> {
    const base = this.#o.relayUrl();
    if (base === undefined) throw new Error("the relay is not set up: the user runs node scripts/relay-deploy.ts on the host");
    const [fireUrl, token] = await Promise.all([this.#o.store.get(REMOTE_SECRETS.fireUrl), this.#o.store.get(REMOTE_SECRETS.token)]);
    if (!fireUrl || !token) throw new Error(`no cloud routine yet: the user makes one on claude.ai/code with an API trigger, then secret_request "${REMOTE_SECRETS.fireUrl}" (the Fire URL) and "${REMOTE_SECRETS.token}" (its token)`);
    const id = `rt_${randomBytes(6).toString("hex")}`;
    const key = randomBytes(18).toString("base64url");
    const callback = `${base}/remote/done?t=${id}&k=${key}`;
    const text = fireText({ id, title, instructions }, callback);
    if (text.length > 65_536) throw new Error("instructions too long for a routine fire (64K chars)");
    const res = await (this.#o.fetch ?? fetch)(fireUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "anthropic-version": "2023-06-01", "anthropic-beta": "experimental-cc-routine-2026-04-01", "content-type": "application/json" },
      body: JSON.stringify({ text }),
    });
    const body = (await res.json().catch(() => ({}))) as { claude_code_session_id?: string; claude_code_session_url?: string; error?: { message?: string } };
    if (!res.ok || typeof body.claude_code_session_id !== "string") throw new Error(`routine fire failed (${res.status}): ${body.error?.message ?? JSON.stringify(body).slice(0, 300)}`);
    const url = body.claude_code_session_url?.startsWith("http") ? body.claude_code_session_url : `https://${body.claude_code_session_url ?? `claude.ai/code/${body.claude_code_session_id}`}`;
    this.#tasks.set(id, { id, key, threadId, title, sessionId: body.claude_code_session_id, url, at: new Date().toISOString() });
    this.#save();
    return { id, sessionId: body.claude_code_session_id, url };
  }

  /** Queues a follow-up message into the task's cloud session. */
  async send(id: string, text: string): Promise<unknown> {
    const task = this.#tasks.get(id);
    if (!task?.sessionId) throw new Error(`no remote task ${id} in flight`);
    const out = await (this.#o.cli ?? runClaude)(["-p", text, "--cloud", task.sessionId, "--output-format", "json"]);
    try {
      return JSON.parse(out.trim().split("\n").pop() ?? "");
    } catch {
      return { ok: true, output: out.slice(0, 2000) };
    }
  }

  /** The relay's /remote/done, forwarded: the query (t, k) and the JSON body the cloud session posted. */
  receive(query: string, body: unknown): RelayReply {
    const q = new URLSearchParams(query);
    const task = this.#tasks.get(q.get("t") ?? "");
    const k = Buffer.from(q.get("k") ?? "");
    if (!task || k.length !== Buffer.byteLength(task.key) || !timingSafeEqual(k, Buffer.from(task.key))) return { ok: false, message: "unknown or finished task" };
    const b = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
    const text = typeof b.text === "string" ? b.text.slice(0, MAX_TEXT) : JSON.stringify(body ?? null).slice(0, MAX_TEXT);
    this.#tasks.delete(task.id);
    this.#save();
    this.#o.onDone(task.threadId, {
      id: task.id,
      title: task.title,
      ok: b.ok !== false,
      text,
      ...(typeof b.branch === "string" && b.branch !== "" ? { branch: b.branch.slice(0, 200) } : {}),
      ...(task.sessionId === undefined ? {} : { sessionId: task.sessionId }),
      ...(task.url === undefined ? {} : { url: task.url }),
    });
    return { ok: true, message: "rhobot received the report" };
  }

  #save(): void {
    try {
      writeFileSync(`${this.#o.file}.tmp`, JSON.stringify([...this.#tasks.values()], null, 2));
      renameSync(`${this.#o.file}.tmp`, this.#o.file);
    } catch {
      // in memory still
    }
  }
}

const runClaude = (args: string[]): Promise<string> =>
  new Promise((resolve, reject) => {
    const child = execFile("claude", args, { timeout: 60_000, maxBuffer: 1 << 20 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`claude ${args.slice(-4).join(" ")} failed: ${(stderr || error.message).slice(0, 500)}`));
      else resolve(stdout);
    });
    // The message is an argument: close stdin so the CLI does not wait for piped input.
    child.stdin?.end();
  });
