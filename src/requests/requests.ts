import { randomUUID } from "node:crypto";
import { JsonlFile } from "../durable/journal.ts";
import type { EventInput } from "../orchestrator/event.ts";

/** A question an agent asked the user and has not seen answered. */
/** held: someone else answers it first (the AI deploy review); the user neither sees it nor is waited on until release(). */
export type UserRequest = { id: string; threadId: string; kind: "input" | "decision"; question: string; options?: string[]; held?: true };

/** The message payload that puts a request to the user; payload.request tells the interface to render an answer affordance. note: why it comes to them, under the question. */
export function askPayload({ id, kind, question, options }: UserRequest, note?: string): { text: string; request: { id: string; kind: UserRequest["kind"]; options?: string[] } } {
  return { text: note === undefined ? question : `${question}\n\n${note}`, request: { id, kind, ...(options === undefined ? {} : { options }) } };
}

type Record = { kind: "opened"; request: UserRequest } | { kind: "answered"; id: string } | { kind: "closed"; id: string } | { kind: "released"; id: string };

export const ANSWER_TYPES = { input: "user.input", decision: "user.decision" } as const;

const answeredId = ({ type, payload }: { type: string; payload?: unknown }): string | undefined => {
  const id = type === ANSWER_TYPES.input || type === ANSWER_TYPES.decision ? (payload as { requestId?: unknown } | undefined)?.requestId : undefined;
  return typeof id === "string" ? id : undefined;
};

/**
 * Open user requests (request_input / request_decision), persisted so an answer that arrives after a restart still finds its thread.
 * An answer event from an interface carries only the requestId; accept() adds the thread and refuses unknown, repeated or invalid answers.
 * The request stays open on disk until answered() says the answer itself is kept: a crash between the two asks again, it never loses the answer.
 */
export class Requests {
  readonly #file: JsonlFile;
  readonly #log: (message: string) => void;
  readonly #open = new Map<string, UserRequest>();
  /** Requests whose answer was accepted and is being kept: a second press meanwhile answers nothing. */
  readonly #accepted = new Set<string>();

  constructor(file: string, log: (message: string) => void = (message) => console.error(message)) {
    this.#file = new JsonlFile(file);
    this.#log = log;
    for (const record of this.#file.read(log) as Partial<Record>[]) {
      if (record.kind === "opened" && record.request) this.#open.set(record.request.id, record.request);
      else if ((record.kind === "answered" || record.kind === "closed") && record.id !== undefined) this.#open.delete(record.id);
      else if (record.kind === "released" && record.id !== undefined) this.#unhold(record.id);
    }
  }

  open(threadId: string, kind: UserRequest["kind"], question: string, options?: string[], held?: boolean): UserRequest {
    if (kind === "decision" && (options === undefined || options.length === 0)) throw new Error("a decision needs at least one option");
    const request: UserRequest = { id: randomUUID().slice(0, 8), threadId, kind, question, ...(options === undefined ? {} : { options }), ...(held === true ? { held: true as const } : {}) };
    this.#file.append({ kind: "opened", request } satisfies Record);
    this.#open.set(request.id, request);
    return request;
  }

  /** Every request still waiting for an answer, held ones included. */
  all(): UserRequest[] {
    return [...this.#open.values()];
  }

  /** The open requests the user is actually waited on: held ones (still with the AI reviewer) left out. */
  awaitingUser(): UserRequest[] {
    return this.all().filter((request) => request.held !== true);
  }

  /** A held request now goes to the user: returned for the caller to send (askPayload), as nothing was shown while it was held. Undefined when it is not open or not held. */
  release(id: string): UserRequest | undefined {
    if (this.#open.get(id)?.held !== true) return undefined;
    this.#file.append({ kind: "released", id } satisfies Record);
    this.#unhold(id);
    return this.#open.get(id);
  }

  #unhold(id: string): void {
    const request = this.#open.get(id);
    if (request === undefined) return;
    const { held: _held, ...rest } = request;
    this.#open.set(id, rest);
  }

  get(id: string): UserRequest | undefined {
    return this.#open.get(id);
  }

  /** Console form of an answer: the text of an input, or an option's text or 1-based number for a decision. */
  answerInput(id: string, text: string): EventInput | undefined {
    const request = this.#open.get(id);
    if (!request) return undefined;
    if (request.kind === "input") return { type: ANSWER_TYPES.input, payload: { requestId: id, text } };
    const choice = request.options?.[Number(text) - 1] ?? text;
    return { type: ANSWER_TYPES.decision, payload: { requestId: id, choice } };
  }

  /** Non-answer events pass unchanged; an answer returns with its thread set, or undefined (logged) when it must not be submitted. */
  accept(input: EventInput): EventInput | undefined {
    if (input.type !== ANSWER_TYPES.input && input.type !== ANSWER_TYPES.decision) return input;
    const payload = input.payload as { requestId?: unknown; text?: unknown; choice?: unknown } | undefined;
    const request = typeof payload?.requestId === "string" ? this.#open.get(payload.requestId) : undefined;
    if (!request || this.#accepted.has(request.id)) {
      this.#log(`${input.type}: no open request ${String(payload?.requestId)}, answer ignored`);
      return undefined;
    }
    if (ANSWER_TYPES[request.kind] !== input.type) {
      this.#log(`${input.type}: request ${request.id} is a ${request.kind}, answer ignored`);
      return undefined;
    }
    if (request.kind === "decision" && !request.options?.includes(String(payload?.choice))) {
      this.#log(`${input.type}: "${String(payload?.choice)}" is not an option of request ${request.id}, answer ignored`);
      return undefined;
    }
    this.#accepted.add(request.id);
    return { ...input, threadId: request.threadId };
  }

  /** The answer is kept, so its request is over. Any other event is none of its business. */
  answered(answer: { type: string; payload?: unknown }): void {
    const id = answeredId(answer);
    if (id === undefined) return;
    this.#accepted.delete(id);
    if (!this.#open.has(id)) return;
    this.#file.append({ kind: "answered", id } satisfies Record);
    this.#open.delete(id);
  }

  /** The accepted answer could not be kept: the request waits for the next one. */
  unanswered(answer: { type: string; payload?: unknown }): void {
    this.#accepted.delete(answeredId(answer) ?? "");
  }

  /** Drop a request without answering it (no event reaches the agent). False when it is not open. */
  close(id: string): boolean {
    if (!this.#open.has(id)) return false;
    this.#file.append({ kind: "closed", id } satisfies Record);
    this.#open.delete(id);
    return true;
  }

  stop(): void {
    this.#file.close();
  }
}
