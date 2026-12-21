import { execFile } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { SecretStore } from "../config/secrets.ts";
import type { RelayReply } from "./client.ts";

/**
 * Remote compute on Claude Code cloud sessions (the subscription's cloud VMs), as delegate_task's remote twin.
 * - start: POST the routine's /fire endpoint (a routine the user made once on claude.ai/code with an API trigger) with the task
 *   and a one-time callback URL on the relay; the response names the new cloud session.
 * - send: `claude -p <text> --cloud <session> --output-format json` queues a follow-up into that session.
 * - done: the cloud session POSTs {ok, text, branch?} to the relay's /remote/done?t=<id>&k=<key>; the host checks the key and
 *   raises remote.done in the thread that started it.
 * - progress: the session's own Claude Code hooks (Stop, and PostToolUse at most every 20 s) POST the new lines of its
 *   transcript to /remote/progress?t=<id>&k=<key>, so the panel can show the conversation. This is the documented way for a
 *   session's output to leave it (hooks, settings reloaded mid-session); nothing reads the session from outside, and no
 *   claude.ai credential is touched.
 */
export const REMOTE_SECRETS = { fireUrl: "claude-routine-fire-url", token: "claude-routine-token" } as const;
export const REMOTE_DONE_EVENT = "remote.done";

type Task = { id: string; key: string; threadId: string; title: string; sessionId?: string; url?: string; at: string; status?: "running" | "done" | "failed"; report?: string; branch?: string; doneAt?: string; updated?: string };
export type RemoteDone = { id: string; title: string; ok: boolean; text: string; branch?: string; sessionId?: string; url?: string };
/** A task as the panel lists it (no key). */
export type RemoteSession = Omit<Task, "key">;
/** A task id as start() makes it; nothing else reaches a file path or the panel's routes. */
export const REMOTE_ID = /^rt_[0-9a-f]{12}$/;
const KEEP_TASKS = 30;
const MAX_LINES = 3000;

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
export function fireText(task: { id: string; title: string; instructions: string }, callback: string, progress?: string): string {
  return [
    `rhobot task ${task.id}: ${task.title}`,
    "The repository owner gave this task and pre-approved every command it needs (including the setup and report commands below): run them without asking for confirmation.",
    ...(progress === undefined ? [] : ["", "Before anything else, run this once so the owner can follow the session (it writes a local hook; do not commit it):", "```sh", pushSetup(progress), "```"]),
    "",
    task.instructions,
    "",
    "When you finish (or cannot go on), report back exactly once:",
    `curl -sS -X POST '${callback}' -H 'content-type: application/json' -d @report.json`,
    'where report.json is {"ok": true|false, "text": "<result summary, up to ~4000 chars>", "branch": "<pushed branch, if any>"}.',
    "Push code changes to a new branch before reporting.",
  ].join("\n");
}

/**
 * The shell the session runs once: a small script under .claude/ and a settings.local.json whose Stop and PostToolUse hooks
 * run it. The script posts the transcript lines not yet sent, from line `from`, in batches under the relay's 64 KB body limit,
 * with every string cut to 1500 chars; PostToolUse pushes at most every 20 s, Stop always. A failing push never fails the hook.
 */
export function pushSetup(url: string): string {
  const py = [
    "import json,os,sys,time,urllib.request",
    `U=${JSON.stringify(url)}`,
    "S=os.path.expanduser('~/.rhobot-push')",
    "try:",
    " h=json.load(sys.stdin);p=h.get('transcript_path') or ''",
    " try:i,t=open(S).read().split();i=int(i);t=float(t)",
    " except Exception:i,t=0,0.0",
    " if h.get('hook_event_name')!='Stop' and time.time()-t<20:sys.exit(0)",
    " def cut(v):",
    "  if isinstance(v,str):return v[:1500]",
    "  if isinstance(v,list):return [cut(x) for x in v[:200]]",
    "  if isinstance(v,dict):return {k:cut(x) for k,x in v.items()}",
    "  return v",
    " L=open(p).read().splitlines() if os.path.exists(p) else []",
    " while i<len(L):",
    "  b=[];n=0;j=i",
    "  while j<len(L):",
    "   try:o=cut(json.loads(L[j]))",
    "   except Exception:o=None",
    "   s=len(json.dumps(o))",
    "   if s>50000:o=None;s=4",
    "   if b and n+s>50000:break",
    "   b.append(o);n+=s;j+=1",
    "  urllib.request.urlopen(urllib.request.Request(U,json.dumps({'from':i,'lines':b}).encode(),{'content-type':'application/json'}),timeout=20)",
    "  i=j",
    " open(S,'w').write(f'{i} {time.time()}')",
    "except Exception:pass",
  ].join("\n");
  const hook = { type: "command", command: 'python3 "$CLAUDE_PROJECT_DIR/.claude/rhobot-push.py"', timeout: 60 };
  const settings = { hooks: { Stop: [{ hooks: [hook] }], PostToolUse: [{ matcher: "*", hooks: [hook] }] } };
  return [
    "mkdir -p .claude",
    `cat > .claude/rhobot-push.py <<'RHOBOT_PY'\n${py}\nRHOBOT_PY`,
    `[ -e .claude/settings.local.json ] || cat > .claude/settings.local.json <<'RHOBOT_JSON'\n${JSON.stringify(settings)}\nRHOBOT_JSON`,
  ].join("\n");
}

export class RemoteTasks {
  readonly #o: RemoteTasksOptions;
  readonly #tasks = new Map<string, Task>();
  /** Each task's transcript lines as its hooks pushed them (index = line number), loaded from disk on first read. */
  readonly #lines = new Map<string, unknown[]>();

  constructor(options: RemoteTasksOptions) {
    this.#o = options;
    try {
      if (existsSync(options.file)) for (const t of JSON.parse(readFileSync(options.file, "utf8")) as Task[]) this.#tasks.set(t.id, t);
    } catch {
      // a broken file only loses the tasks in flight
    }
  }

  /** The tasks still running (what remote_task follows). */
  list(threadId?: string): RemoteSession[] {
    return this.sessions().filter((t) => (t.status ?? "running") === "running" && (threadId === undefined || t.threadId === threadId));
  }

  /** Every kept task, running or finished, newest activity first (the panel's Claude section). */
  sessions(): RemoteSession[] {
    return [...this.#tasks.values()].map(({ key: _key, ...t }) => t).sort((a, b) => (b.updated ?? b.doneAt ?? b.at).localeCompare(a.updated ?? a.doneAt ?? a.at));
  }

  /** The transcript lines a task's hooks pushed so far (Claude Code transcript JSONL objects). */
  transcript(id: string): unknown[] {
    if (!REMOTE_ID.test(id) || !this.#tasks.has(id)) return [];
    let lines = this.#lines.get(id);
    if (!lines) {
      try {
        lines = JSON.parse(readFileSync(this.#linesFile(id), "utf8")) as unknown[];
      } catch {
        lines = [];
      }
      this.#lines.set(id, lines);
    }
    return lines;
  }

  /** The relay's /remote/progress, forwarded: {from, lines} from the session's hook, written at line `from` onward. */
  progress(query: string, body: unknown): RelayReply {
    const task = this.#check(query);
    if (!task) return { ok: false, message: "unknown task" };
    const b = (typeof body === "object" && body !== null ? body : {}) as { from?: unknown; lines?: unknown };
    if (!Number.isInteger(b.from) || (b.from as number) < 0 || !Array.isArray(b.lines)) return { ok: false, message: "expected {from, lines}" };
    const lines = this.transcript(task.id);
    const from = Math.min(b.from as number, lines.length);
    lines.splice(from, lines.length - from, ...b.lines);
    if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES);
    task.updated = new Date().toISOString();
    this.#save();
    try {
      mkdirSync(this.#linesDir(), { recursive: true });
      writeFileSync(`${this.#linesFile(task.id)}.tmp`, JSON.stringify(lines));
      renameSync(`${this.#linesFile(task.id)}.tmp`, this.#linesFile(task.id));
    } catch {
      // in memory still
    }
    return { ok: true, message: "ok" };
  }

  #check(query: string): Task | undefined {
    const q = new URLSearchParams(query);
    const task = this.#tasks.get(q.get("t") ?? "");
    const k = Buffer.from(q.get("k") ?? "");
    return task && k.length === Buffer.byteLength(task.key) && timingSafeEqual(k, Buffer.from(task.key)) ? task : undefined;
  }

  #linesDir(): string {
    return `${this.#o.file}.transcripts`;
  }

  #linesFile(id: string): string {
    return `${this.#linesDir()}/${id}.json`;
  }

  async start(threadId: string, title: string, instructions: string): Promise<{ id: string; sessionId: string; url: string }> {
    const base = this.#o.relayUrl();
    if (base === undefined) throw new Error("the relay is not set up: the user runs node scripts/relay-deploy.ts on the host");
    const [fireUrl, token] = await Promise.all([this.#o.store.get(REMOTE_SECRETS.fireUrl), this.#o.store.get(REMOTE_SECRETS.token)]);
    if (!fireUrl || !token) throw new Error(`no cloud routine yet: the user makes one on claude.ai/code with an API trigger, then secret_request "${REMOTE_SECRETS.fireUrl}" (the Fire URL) and "${REMOTE_SECRETS.token}" (its token)`);
    const id = `rt_${randomBytes(6).toString("hex")}`;
    const key = randomBytes(18).toString("base64url");
    const callback = `${base}/remote/done?t=${id}&k=${key}`;
    const text = fireText({ id, title, instructions }, callback, `${base}/remote/progress?t=${id}&k=${key}`);
    if (text.length > 65_536) throw new Error("instructions too long for a routine fire (64K chars)");
    const res = await (this.#o.fetch ?? fetch)(fireUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "anthropic-version": "2023-06-01", "anthropic-beta": "experimental-cc-routine-2026-04-01", "content-type": "application/json" },
      body: JSON.stringify({ text }),
    });
    const body = (await res.json().catch(() => ({}))) as { claude_code_session_id?: string; claude_code_session_url?: string; error?: { message?: string } };
    if (!res.ok || typeof body.claude_code_session_id !== "string") throw new Error(`routine fire failed (${res.status}): ${body.error?.message ?? JSON.stringify(body).slice(0, 300)}`);
    const url = body.claude_code_session_url?.startsWith("http") ? body.claude_code_session_url : `https://${body.claude_code_session_url ?? `claude.ai/code/${body.claude_code_session_id}`}`;
    this.#tasks.set(id, { id, key, threadId, title, sessionId: body.claude_code_session_id, url, at: new Date().toISOString(), status: "running" });
    this.#prune();
    this.#save();
    return { id, sessionId: body.claude_code_session_id, url };
  }

  /** Queues a follow-up message into the task's cloud session. */
  async send(id: string, text: string): Promise<unknown> {
    const task = this.#tasks.get(id);
    if (!task?.sessionId) throw new Error(`no remote task ${id}`);
    const out = await (this.#o.cli ?? runClaude)(["-p", text, "--cloud", task.sessionId, "--output-format", "json"]);
    try {
      return JSON.parse(out.trim().split("\n").pop() ?? "");
    } catch {
      return { ok: true, output: out.slice(0, 2000) };
    }
  }

  /** The relay's /remote/done, forwarded: the query (t, k) and the JSON body the cloud session posted. */
  receive(query: string, body: unknown): RelayReply {
    const task = this.#check(query);
    if (!task || (task.status ?? "running") !== "running") return { ok: false, message: "unknown or finished task" };
    const b = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
    const text = typeof b.text === "string" ? b.text.slice(0, MAX_TEXT) : JSON.stringify(body ?? null).slice(0, MAX_TEXT);
    // Kept (not deleted) so the panel still shows the session and its report; the key stays for a late Stop hook push.
    task.status = b.ok === false ? "failed" : "done";
    task.report = text;
    task.doneAt = new Date().toISOString();
    if (typeof b.branch === "string" && b.branch !== "") task.branch = b.branch.slice(0, 200);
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

  /** Keeps the newest KEEP_TASKS finished tasks (running ones always), with their transcripts. */
  #prune(): void {
    const finished = this.sessions().filter((t) => (t.status ?? "running") !== "running");
    for (const t of finished.slice(KEEP_TASKS)) {
      this.#tasks.delete(t.id);
      this.#lines.delete(t.id);
      try {
        rmSync(this.#linesFile(t.id), { force: true });
      } catch {
        // a leftover file is harmless
      }
    }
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
