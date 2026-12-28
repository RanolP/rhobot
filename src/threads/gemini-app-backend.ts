import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { GEMINI_APP_BACKEND, RESUME_PROMPT, type AgentBackend, type AgentRun, type AgentTools } from "./agent-thread.ts";
import { withBlocks } from "./system-prompt.ts";
import type { ToolCallRecord } from "./tool-calls.ts";
import { toolResult } from "./tool-result.ts";
import type { NeutralTool } from "./tool-def.ts";
import type { ToolDeps, ToolRun } from "./tools.ts";
import type { ResolvedAgent } from "../agents/agents.ts";
import { livePrompt } from "../config/prompts.ts";
import type { OkfMemory } from "../memory/okf.ts";
import { usageResetAt, type GeminiAppUsageRow } from "./gemini-app-usage.ts";
import type { GeminiAppAuth, GeminiAppDelta, GeminiAppTurnResult } from "./gemini-app-auth.ts";
/** OpenAI chat-completions messages, the shape opencode-gemini-app's fetch takes and returns. */
type Call = { id: string; type: "function"; function: { name: string; arguments: string } };
export type Message =
  | { role: "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: Call[] }
  | { role: "tool"; tool_call_id: string; content: string };
type Completion = { choices?: { message?: { content?: string | null; tool_calls?: Call[] }; finish_reason?: string | null }[]; usage?: { prompt_tokens?: number; completion_tokens?: number }; error?: { message?: string; code?: string } };
/** The Gemini app's stock apology when a step on its side failed; seen glued in front of a real answer (2026-12-11). */
const CANNED_ERROR = /^\s*I encountered an error doing what you asked\. Could you try again\?\s*/;

export type GeminiAppBackendOptions = {
  /** The chat-completions fetch over the Gemini app's native protocol (src/threads/gemini-app-auth.ts); undefined while logged out. */
  fetch: () => Promise<typeof fetch | undefined>;
  /** Directory of the transcripts this backend keeps, one JSON file per session (the Gemini app keeps no conversation for us). */
  sessionsDir: string;
  /** Fallback system prompt file, used when a run carries no agent settings. */
  systemPromptFile: string;
  /** The shared tools' backends (the same as Claude's). */
  deps: ToolDeps;
  /** The tools of a run (toolCatalog of tools.ts), handed in so that reading this backend does not read every tool. */
  catalog: (run: ToolRun) => NeutralTool[];
  memory?: Pick<OkfMemory, "renderBlocks">;
  /** Most model calls in one turn before it stops. Default 40. */
  maxSteps?: number;
  /** The app's usage report (src/threads/gemini-app-usage.ts), read when a call hits the limit to learn when it lifts. */
  usage?: () => Promise<GeminiAppUsageRow[] | undefined>;
  /** A model call on the package's provider with continuation (src/threads/gemini-app-auth.ts); the fetch is the fallback. */
  turn?: GeminiAppAuth["turn"];
};

/** A session's app-side conversation: the handle, how many transcript messages it holds, and the prompt and tools it began with. */
type ContState = { conversationId: string; bytes: string; upto: number; key: string };

/**
 * The messages to send onto a continued conversation, or undefined when it cannot continue: the prompt or tools changed
 * (the app-side conversation still carries the old ones), or what follows the handle is not only tool results and user messages.
 */
export function continuationDelta(messages: readonly Message[], state: Pick<ContState, "upto" | "key"> | undefined, key: string): GeminiAppDelta | undefined {
  if (state === undefined || state.key !== key || state.upto >= messages.length) return undefined;
  const rest = messages.slice(state.upto);
  if (rest.some((m) => m.role === "assistant")) return undefined;
  return rest as GeminiAppDelta;
}

const isQuota = (code: unknown, status: unknown) => status === 429 || /QUOTA/i.test(String(code ?? ""));

/** The reset of the exhausted pool, or undefined when the report is unavailable or names none (logged, never thrown). */
async function limitReset(usage: GeminiAppBackendOptions["usage"], insufficient: boolean): Promise<number | undefined> {
  if (usage === undefined) return undefined;
  try {
    const rows = await usage();
    if (rows === undefined) return undefined;
    console.error(`gemini-app: usage at limit: ${rows.map((r) => `${r.label} ${r.percent ?? "?"}% → ${r.refreshAt ?? "?"}`).join("; ")}`);
    return usageResetAt(rows, Date.now(), insufficient);
  } catch (error) {
    console.error(`gemini-app: usage report failed: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

const CONTEXT_WINDOW = 512_000;
/**
 * Transcript budget in characters (about 4 per token). Every model call resends the whole transcript and the app's short
 * usage window is what runs out, so the budget is kept well under the context window (about 100k tokens).
 */
const TRANSCRIPT_CHARS = 400_000;
/**
 * One tool result's cap. Every later call in the turn re-bills it (the app's short window is compute-weighted, and
 * NATIVE_QUOTA_INSUFFICIENT refuses a call whose context no longer fits), so a few fetched pages at 40-50k chars each
 * grew one search turn to ~330k chars resent ~35 times. Cut results say so, so the model can ask for a narrower read.
 */
const TOOL_RESULT_CHARS = 16_000;
/** Tool results from earlier turns are resent cut to this; the current turn's stay whole. */
const OLD_TOOL_RESULT_CHARS = 1_500;

/** A user message that begins a turn; the one that resumes a suspended turn goes on with the turn above it. */
const startsTurn = (m: Message | undefined) => m?.role === "user" && !m.content.includes(RESUME_PROMPT);

/** The tools whose use leaves the run's closing text a note to self instead of a reply. */
const ANSWERING = new Set(["send_message", "send_file", "react", "send_sticker", "exit", "handoff"]);
/** Whether the last turn of a transcript already answered: a resumed run must not send its closing text on top. */
export function answeredInTurn(messages: readonly Message[]): boolean {
  const failed = new Set<string>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m === undefined || startsTurn(m)) return false;
    if (m.role === "tool" && m.content.startsWith("ERROR: ")) failed.add(m.tool_call_id);
    if (m.role === "assistant" && m.tool_calls?.some((c) => ANSWERING.has(c.function.name) && !failed.has(c.id))) return true;
  }
  return false;
}

/** The transcript as sent: tool results before the last turn's user message cut short (the saved transcript keeps them whole). */
export function shrinkOld(messages: Message[]): Message[] {
  let last = -1;
  for (let i = messages.length - 1; i >= 0; i--) if (startsTurn(messages[i])) { last = i; break; }
  return messages.map((m, i) =>
    i < last && m.role === "tool" && m.content.length > OLD_TOOL_RESULT_CHARS
      ? { ...m, content: `${m.content.slice(0, OLD_TOOL_RESULT_CHARS)}… [${m.content.length - OLD_TOOL_RESULT_CHARS} chars cut from an earlier turn]` }
      : m);
}

/** gemini-app → gemini-neon; gemini-app-hydrogen or gemini-app/gemini-hydrogen → gemini-hydrogen. */
export function geminiAppModel(model: string | undefined): string {
  const rest = (model ?? "").replace(/^gemini-app[-/]?/i, "");
  if (rest === "") return "gemini-neon";
  return /^gemini-/i.test(rest) ? rest : `gemini-${rest}`;
}

const escapeHtml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * Drops the oldest turns until the transcript fits, always starting at a user message so no tool result loses its call.
 * A single turn longer than the budget is kept whole from its user message: cutting inside it would orphan a tool
 * result, which the app rejects (INVALID_TOOL_RESULT) on every path, failing the turn for good.
 */
export function trim(messages: Message[]): Message[] {
  let size = messages.reduce((n, m) => n + JSON.stringify(m).length, 0);
  let start = 0;
  while (size > TRANSCRIPT_CHARS) {
    let next = start + 1;
    while (next < messages.length && !startsTurn(messages[next])) next++;
    if (next >= messages.length) break;
    for (let i = start; i < next; i++) size -= JSON.stringify(messages[i]).length;
    start = next;
  }
  return messages.slice(start);
}

const sessionFile = (dir: string, id: string) => `${dir}/${id.replace(/[^\w-]/g, "")}.json`;

/** A session's tool calls by the event whose turn made them, for the panel (like sessionToolCalls for Claude sessions). */
export function geminiAppToolCalls(sessionsDir: string, sessionId: string): Map<string, ToolCallRecord[]> {
  const byEvent = new Map<string, ToolCallRecord[]>();
  if (!existsSync(sessionFile(sessionsDir, sessionId))) return byEvent;
  const byCallId = new Map<string, ToolCallRecord>();
  let current: ToolCallRecord[] | undefined;
  for (const m of JSON.parse(readFileSync(sessionFile(sessionsDir, sessionId), "utf8")) as Message[]) {
    if (m.role === "user") {
      const id = /\[event ([^\]]+)\]/.exec(m.content)?.[1];
      if (id !== undefined) byEvent.set(id, (current = byEvent.get(id) ?? []));
    } else if (m.role === "assistant" && current !== undefined) {
      for (const c of m.tool_calls ?? []) {
        let input: unknown = c.function.arguments;
        try { input = JSON.parse(c.function.arguments || "{}"); } catch { /* shown as the raw string */ }
        const call: ToolCallRecord = { name: c.function.name, input };
        current.push(call);
        byCallId.set(c.id, call);
      }
    } else if (m.role === "tool") {
      const call = byCallId.get(m.tool_call_id);
      if (call === undefined) continue;
      const error = m.content.startsWith("ERROR: ");
      const text = (error ? m.content.slice(7) : m.content).trim();
      call.result = { ...(text === "" ? {} : { text: text.length > 2000 ? `${text.slice(0, 2000)}…` : text }), ...(error ? { error: true as const } : {}) };
    }
  }
  return byEvent;
}

/**
 * Backend over the Gemini app's native protocol (opencode-gemini-app, on the user's Google AI subscription): rhobot runs the
 * tool loop itself, declaring its tool catalog as functions and running each call, so no connector, browser or DOM is involved.
 * The Gemini app keeps no conversation for this client: the session id names a transcript file here, resent every turn.
 */
export function geminiAppBackend(options: GeminiAppBackendOptions): AgentBackend {
  mkdirSync(options.sessionsDir, { recursive: true });
  const file = (id: string) => sessionFile(options.sessionsDir, id);
  const load = (id: string): Message[] => {
    if (!existsSync(file(id))) throw new Error(`no Gemini app session ${id}`);
    return JSON.parse(readFileSync(file(id), "utf8")) as Message[];
  };
  const save = (id: string, messages: Message[]) => {
    writeFileSync(`${file(id)}.tmp`, JSON.stringify(messages));
    renameSync(`${file(id)}.tmp`, file(id));
  };
  // The app-side conversation of a session, next to its transcript; gone means the next call replays in full.
  const contFile = (id: string) => `${file(id)}.cont`;
  const loadCont = (id: string): ContState | undefined => {
    try { return existsSync(contFile(id)) ? (JSON.parse(readFileSync(contFile(id), "utf8")) as ContState) : undefined; } catch { return undefined; }
  };
  const saveCont = (id: string, state: ContState | undefined) => {
    if (state === undefined) { if (existsSync(contFile(id))) rmSync(contFile(id)); return; }
    writeFileSync(`${contFile(id)}.tmp`, JSON.stringify(state));
    renameSync(`${contFile(id)}.tmp`, contFile(id));
  };

  return {
    toolCalls: async (sessionId) => geminiAppToolCalls(options.sessionsDir, sessionId),
    async run({ prompt, sessionId, tools: given, agent, threadId, fork, suspendable }): Promise<AgentRun> {
      if (prompt === "/compact" || prompt.startsWith("/compact ")) {
        if (sessionId === undefined) throw new Error("nothing to compact: no Gemini app session");
        save(sessionId, trim(load(sessionId)));
        saveCont(sessionId, undefined);
        return { sessionId, text: "", usage: undefined, backend: GEMINI_APP_BACKEND };
      }
      const f = await options.fetch();
      if (f === undefined) throw new Error("the Gemini App backend is logged out: sign in with Google in the control panel (Gemini App login)");
      // A fork copies the transcript into a new session; the live one is left as is.
      const history = sessionId === undefined ? [] : load(sessionId);
      const id = sessionId === undefined || fork === true ? randomBytes(12).toString("hex") : sessionId;

      let answered = prompt.includes(RESUME_PROMPT) && answeredInTurn(history);
      const mark = <A extends unknown[], R>(g: (...args: A) => R) => (...args: A): R => { answered = true; return g(...args); };
      // exit and handoff end the thread or session: the text after them is a closing note to self (a quiet event pass
      // that chose not to message), never a reply, so it must not be pushed to the user. They count only once they took
      // effect: a refused handoff (no answer yet) throws, and its leftover text must still reach the user.
      const markDone = <A extends unknown[], R>(g: (...args: A) => R) => (...args: A): R => {
        const result = g(...args);
        if (result instanceof Promise) return result.then((value: unknown) => { answered = true; return value; }) as R;
        answered = true;
        return result;
      };
      const tools: AgentTools = {
        ...given, sendMessage: mark(given.sendMessage), sendFile: mark(given.sendFile), react: mark(given.react), sendSticker: mark(given.sendSticker),
        exit: markDone(given.exit), handoff: markDone(given.handoff),
      };
      const catalog = options.catalog({ tools, deps: options.deps, threadId, ...(agent?.tools === undefined ? {} : { groups: agent.tools }) });
      const declared = catalog.map((t) => ({ type: "function" as const, function: { name: t.name, description: t.description, parameters: z.toJSONSchema(z.object(t.shape)) } })).slice(0, 256);
      // The system prompt is built every turn, so the memory blocks are fresh (the transcript keeps no system message).
      const system = withBlocks(agent?.systemPrompt ?? readFileSync(livePrompt(options.systemPromptFile), "utf8"), options.memory);

      // Claude's SDK tells the model today's date; nothing told Gemini, which then dates its searches by its training data. It goes on
      // the turn's message, not the system prompt, whose change would end the app-side conversation (continuationDelta's key).
      const now = new Date().toLocaleString("sv-SE", { timeZone: "Asia/Seoul", dateStyle: "short", timeStyle: "short" });
      const messages: Message[] = [...history, { role: "user", content: `[현재 시각 ${now} KST]\n${prompt}` }];
      const abort = new AbortController();
      tools.interruptible?.(() => abort.abort());
      // Suspension: a model call is dropped at once (the next run asks again), a step's tool calls all run to their results
      // first, so the transcript never holds a call without one.
      let callsSince: number | undefined;
      let suspended = false;
      let finished = false;
      suspendable?.(() => {
        if (abort.signal.aborted) return; // the user's interrupt came first: that turn must not resume
        suspended = true;
        if (callsSince === undefined) abort.abort();
      }, () => callsSince);
      const model = geminiAppModel(agent?.model);
      let text = "";
      let usage: Completion["usage"];
      // The app-side conversation continues only while the prompt and tools it began with are the same (a fork starts its own).
      const key = createHash("sha256").update(JSON.stringify([model, system, declared])).digest("hex");
      let cont = fork === true || sessionId === undefined ? undefined : loadCont(sessionId);
      // A limit names no reset; the app's usage report does. "|<epoch ms>" is what limitResumeAt reads (src/observers/limit-resume.ts).
      const limitError = async (status: number, reason: string) => {
        const reset = status === 429 ? await limitReset(options.usage, /INSUFFICIENT/i.test(reason)) : undefined;
        return new Error(`Gemini app ${status}: ${reason}${reset === undefined ? "" : ` (resets ${new Date(reset).toISOString()})|${reset}`}`);
      };
      const body = () => ({ model, stream: false, messages: [{ role: "system" as const, content: system }, ...trim(shrinkOld(messages))], tools: declared });
      const viaFetch = async (): Promise<GeminiAppTurnResult & { usage?: Completion["usage"] }> => {
        const res = await f("https://gemini-app.local/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body()), signal: abort.signal });
        const out = (await res.json()) as Completion;
        if (!res.ok) throw await limitError(res.status, [out.error?.code, out.error?.message].filter((s) => s !== undefined && s !== "").join(" ") || "request failed");
        const reply = out.choices?.[0]?.message;
        return { content: reply?.content ?? "", calls: reply?.tool_calls ?? [], continued: false, ...(out.usage === undefined ? {} : { usage: out.usage }) };
      };
      // The provider path: the delta alone onto the app-side conversation when there is one, else a full replay that opens one.
      // Any failure but a limit falls back (full replay, then the fetch shim with its own recovery retries), dropping the conversation.
      const call = async (): Promise<GeminiAppTurnResult & { usage?: Completion["usage"] }> => {
        if (options.turn === undefined) return viaFetch();
        const delta = continuationDelta(messages, cont, key);
        for (const continuing of delta === undefined ? [false] : [true, false]) {
          try {
            const r = await options.turn(body(), { signal: abort.signal, ...(continuing && cont !== undefined && delta !== undefined ? { continuation: { conversationId: cont.conversationId, bytes: Buffer.from(cont.bytes, "base64"), delta } } : {}) });
            if (r === undefined) break;
            // The app sometimes puts its stock apology for an internal step that failed in front of the real answer. Alone it is a failed call.
            const canned = r.content.match(CANNED_ERROR);
            if (canned !== null) {
              const rest = r.content.slice(canned[0].length);
              if (rest.trim() === "" && r.calls.length === 0) throw Object.assign(new Error("reply was only the app's stock error"), { code: "CANNED_ERROR" });
              console.error(`gemini-app: stripped the app's stock error from a ${r.continued ? "continued" : "full"} reply`);
              r.content = rest;
            }
            console.error(`gemini-app: ${r.continued ? "continued" : "full"} call, ${continuing ? JSON.stringify(delta).length : JSON.stringify(body()).length} chars sent, handle ${r.continuationHandle === undefined ? "none" : "kept"}`);
            return r;
          } catch (error) {
            const e = error as { code?: unknown; status?: unknown; message?: unknown };
            if (abort.signal.aborted) throw error;
            if (isQuota(e.code, e.status)) throw await limitError(429, [e.code, e.message].filter((s) => typeof s === "string" && s !== "").join(" "));
            console.error(`gemini-app: ${continuing ? "continued" : "provider"} call failed, falling back: ${String(e.code ?? "")} ${String(e.message ?? error)}`);
            cont = undefined;
          }
        }
        cont = undefined;
        return viaFetch();
      };
      try {
        for (let step = 0; ; step++) {
          if (step >= (options.maxSteps ?? 40)) throw new Error(`Gemini app turn stopped after ${step} model calls`);
          tools.activity?.({ tool: "gemini-app" });
          const reply = await call();
          usage = reply.usage;
          const calls = reply.calls;
          messages.push({ role: "assistant", content: reply?.content ?? null, ...(calls.length > 0 ? { tool_calls: calls } : {}) });
          cont = reply.continuationHandle === undefined ? undefined
            : { conversationId: reply.continuationHandle.conversationId, bytes: reply.continuationHandle.bytes.toString("base64"), upto: messages.length, key };
          if (calls.length === 0) {
            text = reply?.content ?? "";
            // A reply that did not go out through a send tool (and was not left by a run that called exit or handoff) is sent to
            // the user as text. A run where sending is unavailable (a forced handoff, idle housekeeping) keeps the text only as
            // its result: the caller reads it, so the turn must not fail. Any other failed delivery still fails the turn.
            if (!answered && text.trim() !== "") {
              try {
                given.startMessage();
                await given.sendMessage(escapeHtml(text.trim()));
              } catch (error) {
                const name = error instanceof Error ? error.name : "";
                if (name === "PileShown") {
                  // The model judges again, as it would on a refused send_message; from here only the tool sends.
                  answered = true;
                  messages.push({ role: "user", content: `${(error as Error).message}\nYour reply text was that message. To send it, call send_message; otherwise end the turn.` });
                  continue;
                }
                if (name !== "SendUnavailable") throw error;
              }
            }
            finished = true;
            break;
          }
          callsSince = Date.now();
          for (const call of calls) {
            const name = call.function.name;
            let args: Record<string, unknown> = {};
            try { args = JSON.parse(call.function.arguments || "{}") as Record<string, unknown>; } catch { /* a bad argument string runs with none and the tool says what is missing */ }
            tools.activity?.({ tool: name });
            const tool = catalog.find((t) => t.name === name);
            let out: Awaited<ReturnType<typeof toolResult>>;
            if (tool !== undefined) out = await toolResult(() => tool.run(args));
            else out = { isError: true, content: [{ type: "text", text: `unknown tool ${name}` }] };
            const full = out.content.map((c) => (c.type === "text" ? c.text : `[image ${c.mimeType}]`)).join("\n");
            const content = full.length > TOOL_RESULT_CHARS
              ? `${full.slice(0, TOOL_RESULT_CHARS)}… [${full.length - TOOL_RESULT_CHARS} chars cut; ask for a narrower part if needed]`
              : full;
            messages.push({ role: "tool", tool_call_id: call.id, content: out.isError === true ? `ERROR: ${content}` : content });
          }
          callsSince = undefined;
          // Saved each step, so the panel shows the calls while the turn still runs.
          save(id, trim(messages));
          if (suspended || abort.signal.aborted) break;
        }
      } catch (error) {
        if (!suspended || !abort.signal.aborted) throw error; // else: the model call the suspension dropped
      } finally {
        tools.interruptible?.(undefined);
        suspendable?.(undefined);
        tools.activity?.({ tool: null });
        const kept = trim(messages);
        save(id, kept);
        // The saved transcript may have lost its oldest messages; the handle's position counts from the saved start.
        const dropped = messages.length - kept.length;
        saveCont(id, cont === undefined || cont.upto - dropped <= 0 ? undefined : { ...cont, upto: cont.upto - dropped });
      }
      if (suspended && !finished) return { sessionId: id, text: "", usage, backend: GEMINI_APP_BACKEND, suspended: "clean" };
      return {
        sessionId: id, text, usage, backend: GEMINI_APP_BACKEND,
        ...(usage?.prompt_tokens === undefined ? {} : { usedTokens: usage.prompt_tokens, contextWindow: CONTEXT_WINDOW }),
      };
    },
  };
}
