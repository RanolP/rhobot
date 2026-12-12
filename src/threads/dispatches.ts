import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * A dispatch (파견, the delegate_task tool): a fork of a thread's session doing one job in the background. The panel shows it
 * as a child thread of the thread that sent it: its instructions, the fork's tool calls (read from sessionId) and its report.
 */
/**
 * sessionId: the fork's session, recorded as soon as the run names it. suspended: a drain stopped it at a suspension point.
 * resumes: how many processes have carried it on, so one that keeps dying with its process is given up.
 */
export type Dispatch = { id: string; threadId: string; title: string; instructions: string; startedAt: string; finishedAt?: string; ok?: boolean; text?: string; sessionId?: string; backend?: string; agentId?: string; suspended?: boolean; resumes?: number };

/** How many times an unfinished dispatch is resumed in a new process before it counts as cut off. */
const MAX_RESUMES = 3;

/** Dispatches kept in one JSON file (tmp+rename), the most recent keep of them. */
export class DispatchLog {
  readonly #file: string;
  readonly #keep: number;
  #items: Dispatch[] = [];
  #interrupted: Dispatch[] = [];
  #resumable: Dispatch[] = [];

  constructor(file: string, keep = 200) {
    this.#file = file;
    this.#keep = keep;
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
      if (Array.isArray(raw)) this.#items = raw.filter((d): d is Dispatch => typeof d === "object" && d !== null && typeof (d as Dispatch).id === "string" && typeof (d as Dispatch).threadId === "string");
    } catch { /* none yet */ }
    // A fork still unfinished when the process ended: with a session (suspended by the drain, or lost mid-run) it resumes in
    // this process; without one, or past its resumes, it never reports, and takeInterrupted hands it to main to tell its thread.
    for (const d of this.#items) {
      if (d.finishedAt !== undefined) continue;
      if (d.sessionId !== undefined && (d.resumes ?? 0) < MAX_RESUMES) this.#resumable.push(d);
      else { Object.assign(d, { finishedAt: new Date().toISOString(), ok: false, text: "rhobot이 재시작돼서 파견이 도중에 끊겼어. 결과는 없으니 필요하면 다시 파견해라." }); this.#interrupted.push(d); }
    }
    if (this.#interrupted.length > 0) this.#save();
  }

  /** The dispatches the last restart cut off, once: their threads still wait for a task.done. */
  takeInterrupted(): Dispatch[] {
    const out = this.#interrupted;
    this.#interrupted = [];
    return out;
  }

  /** The unfinished dispatches with a session to carry on, once; each is counted as resumed (and no longer suspended). */
  takeResumable(): Dispatch[] {
    const out = this.#resumable;
    this.#resumable = [];
    for (const d of out) {
      d.resumes = (d.resumes ?? 0) + 1;
      delete d.suspended;
    }
    if (out.length > 0) this.#save();
    return out;
  }

  /** A dispatch that cannot resume after all (its thread is gone): finished as cut off. */
  abandon(id: string, text: string): void {
    const d = this.#items.find((x) => x.id === id);
    if (d === undefined || d.finishedAt !== undefined) return;
    Object.assign(d, { finishedAt: new Date().toISOString(), ok: false, text });
    this.#save();
  }

  start(d: { id: string; threadId: string; title: string; instructions: string; agentId?: string }): void {
    this.#items.push({ ...d, startedAt: new Date().toISOString() });
    this.#save();
  }

  /** The fork's session id, as soon as its run names it. */
  session(id: string, sessionId: string): void {
    const d = this.#items.find((x) => x.id === id);
    if (d === undefined || d.sessionId === sessionId) return;
    d.sessionId = sessionId;
    this.#save();
  }

  /** Stopped at a suspension point by a drain: left unfinished with its session for the next process. */
  suspend(id: string, sessionId: string): void {
    const d = this.#items.find((x) => x.id === id);
    if (d === undefined) return;
    Object.assign(d, { sessionId, suspended: true });
    this.#save();
  }

  finish(id: string, r: { ok: boolean; text: string; sessionId?: string; backend?: string }): void {
    const d = this.#items.find((x) => x.id === id);
    if (d === undefined) return;
    Object.assign(d, { finishedAt: new Date().toISOString(), ok: r.ok, text: r.text }, r.sessionId === undefined ? {} : { sessionId: r.sessionId }, r.backend === undefined ? {} : { backend: r.backend });
    this.#save();
  }

  get(id: string): Dispatch | undefined {
    return this.#items.find((x) => x.id === id);
  }

  list(): readonly Dispatch[] {
    return this.#items;
  }

  #save(): void {
    this.#items = this.#items.slice(-this.#keep);
    mkdirSync(dirname(this.#file), { recursive: true });
    const tmp = `${this.#file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.#items));
    renameSync(tmp, this.#file);
  }
}
