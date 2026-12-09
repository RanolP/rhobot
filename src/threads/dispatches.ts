import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * A dispatch (파견, the delegate_task tool): a fork of a thread's session doing one job in the background. The panel shows it
 * as a child thread of the thread that sent it: its instructions, the fork's tool calls (read from sessionId) and its report.
 */
export type Dispatch = { id: string; threadId: string; title: string; instructions: string; startedAt: string; finishedAt?: string; ok?: boolean; text?: string; sessionId?: string; backend?: string };

/** Dispatches kept in one JSON file (tmp+rename), the most recent keep of them. */
export class DispatchLog {
  readonly #file: string;
  readonly #keep: number;
  #items: Dispatch[] = [];
  #interrupted: Dispatch[] = [];

  constructor(file: string, keep = 200) {
    this.#file = file;
    this.#keep = keep;
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
      if (Array.isArray(raw)) this.#items = raw.filter((d): d is Dispatch => typeof d === "object" && d !== null && typeof (d as Dispatch).id === "string" && typeof (d as Dispatch).threadId === "string");
    } catch { /* none yet */ }
    // A fork still running when the process ended is gone: it never reports. interrupted() hands them to main, which tells their threads.
    for (const d of this.#items) if (d.finishedAt === undefined) { Object.assign(d, { finishedAt: new Date().toISOString(), ok: false, text: "rhobot이 재시작돼서 파견이 도중에 끊겼어. 결과는 없으니 필요하면 다시 파견해라." }); this.#interrupted.push(d); }
    if (this.#interrupted.length > 0) this.#save();
  }

  /** The dispatches the last restart cut off, once: their threads still wait for a task.done. */
  takeInterrupted(): Dispatch[] {
    const out = this.#interrupted;
    this.#interrupted = [];
    return out;
  }

  start(d: { id: string; threadId: string; title: string; instructions: string }): void {
    this.#items.push({ ...d, startedAt: new Date().toISOString() });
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
