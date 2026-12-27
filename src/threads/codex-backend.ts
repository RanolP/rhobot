import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, readFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { Codex, type ThreadEvent } from "@openai/codex-sdk";
import { z } from "zod";
import { BACKEND, CODEX_BACKEND, GEMINI_APP_BACKEND, type AgentBackend, type AgentRun } from "./agent-thread.ts";
import { withBlocks } from "./system-prompt.ts";
import { toolResult } from "./tool-result.ts";
import { toolCatalog, type ToolDeps, type ToolRun } from "./tools.ts";
import type { ResolvedAgent } from "../agents/agents.ts";
import { livePrompt } from "../config/prompts.ts";

/** An agent runs on Codex when its model is an OpenAI one (gpt-*, o-series, codex-*); every other model runs on Claude. */
export const isCodexModel = (model: string): boolean => /^(gpt|codex|o\d)/i.test(model);

export type CodexBackendOptions = {
  /** Working directory of Codex sessions; Codex keys its stored sessions by it, so keep it fixed to resume them. */
  cwd: string;
  /** Fallback system prompt file, used when a run carries no agent settings. */
  systemPromptFile: string;
  /** The model when a run's agent names none; absent: Codex's own default. */
  model?: string;
  /** The Jira and GitHub backends the shared tools (tools.ts) reach, the same ones the Claude backend gets. */
  deps?: ToolDeps;
};

/** The Codex items that are work being done; the others (reasoning, messages, the todo list) are the model's own output. */
const CODEX_CALLS = new Set(["command_execution", "mcp_tool_call", "file_change", "web_search"]);

/**
 * Reads one Codex turn to its end, or to the suspension point a suspend asks for. Codex reports a call's end before its result
 * is surely in the session file, so the point is the model's next output after it: by then the model has read the result.
 */
export async function followCodexTurn(events: AsyncIterable<ThreadEvent>, stop: () => void, suspendable?: Parameters<AgentBackend["run"]>[0]["suspendable"]): Promise<{ text: string; usage: unknown; suspended?: "clean" | "cut" }> {
  const open = new Map<string, number>();
  let settled = true; // no result waits to be read by the model
  let started = false; // the model has put something out, so the prompt is in the session
  let asked = false;
  let suspended: "clean" | "cut" | undefined;
  let text = "";
  let usage: unknown;
  const tryStop = () => {
    if (!asked || suspended !== undefined || open.size > 0 || !settled) return;
    suspended = started ? "clean" : "cut";
    stop();
  };
  suspendable?.(() => { asked = true; tryStop(); }, () => (open.size === 0 ? undefined : Math.min(...open.values())));
  try {
    for await (const event of events) {
      if (event.type === "turn.failed") throw new Error(event.error.message);
      if (event.type === "turn.completed") {
        usage = event.usage;
        suspended = undefined; // it ended before the stop reached it
        break;
      }
      if (event.type !== "item.started" && event.type !== "item.updated" && event.type !== "item.completed") continue;
      const { item } = event;
      started = true;
      if (CODEX_CALLS.has(item.type)) {
        if (event.type === "item.completed") {
          open.delete(item.id);
          settled = false;
        } else if (!open.has(item.id)) open.set(item.id, Date.now());
        continue;
      }
      if (event.type === "item.completed" && item.type === "agent_message") text = item.text;
      if (item.type === "agent_message" || item.type === "reasoning") {
        settled = true;
        // The answer itself is the turn's end: let it finish instead of asking for it again.
        if (item.type === "reasoning") tryStop();
      }
    }
  } catch (error) {
    if (suspended === undefined) throw error;
  }
  return suspended === undefined ? { text, usage } : { text: "", usage, suspended };
}

/**
 * Real backend over the official Codex SDK (@openai/codex-sdk), using the Codex login of the machine.
 * Each run gets a short-lived route on a local MCP server carrying the run's shared tool set (tools.ts), so the rhobot tools
 * reach Codex the same way they reach Claude, the connected MCP servers among them (the mcp tool).
 * Isolation: Codex writes only inside options.cwd (workspace-write sandbox, network off by default), never asks for approval,
 * and each thread's sessions share that one directory, which nothing else of the host is mounted into.
 */
export async function codexBackend(options: CodexBackendOptions): Promise<AgentBackend & { close(): Promise<void> }> {
  const routes = new Map<string, ToolRun>();
  const http = createServer((req: IncomingMessage, res: ServerResponse) => {
    const match = /^\/run\/([0-9a-f]{48})\/mcp$/.exec(req.url ?? "");
    const run = match?.[1] === undefined ? undefined : routes.get(match[1]);
    if (run === undefined) {
      res.writeHead(404).end();
      return;
    }
    const server = new Server({ name: "rhobot", version: "1.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: toolCatalog(run).map((t) => ({ name: t.name, description: t.description, inputSchema: z.toJSONSchema(z.object(t.shape)) as { type: "object"; [key: string]: unknown } })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const tool = toolCatalog(run).find((t) => t.name === request.params.name);
      if (tool === undefined) return { isError: true, content: [{ type: "text" as const, text: `unknown tool ${request.params.name}` }] };
      return toolResult(() => tool.run(request.params.arguments ?? {}));
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => void transport.close());
    void server.connect(transport).then(() => transport.handleRequest(req, res));
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const { port } = http.address() as AddressInfo;
  const localUrl = (token: string) => `http://127.0.0.1:${port}/run/${token}/mcp`;

  return {
    async run({ prompt, sessionId, tools, agent, threadId, fork, suspendable }): Promise<AgentRun> {
      // Resuming would write into the live session; a fork is Claude-only for now.
      if (fork === true) throw new Error("forking a session is not supported by the Codex backend");
      // Codex has no compaction command here: a /compact for a Codex session is a no-op that keeps the session id.
      if (prompt === "/compact" || prompt.startsWith("/compact ")) {
        if (sessionId === undefined) throw new Error("nothing to compact: no Codex session");
        return { sessionId, text: "", usage: undefined, backend: CODEX_BACKEND };
      }
      const token = randomBytes(24).toString("hex");
      routes.set(token, { tools, deps: options.deps ?? {}, groups: agent?.tools, threadId });
      try {
        mkdirSync(options.cwd, { recursive: true });
        const codex = new Codex({ configOverrides: [`mcp_servers.rhobot.url = "${localUrl(token)}"`] } as ConstructorParameters<typeof Codex>[0]);
        const model = agent?.model ?? options.model;
        const threadOptions = {
          workingDirectory: options.cwd,
          skipGitRepoCheck: true,
          sandboxMode: "workspace-write",
          approvalPolicy: "never",
          ...(model === undefined ? {} : { model }),
        } as Parameters<Codex["startThread"]>[0];
        const thread = sessionId === undefined ? codex.startThread(threadOptions) : codex.resumeThread(sessionId);
        // Codex takes no separate system prompt here: a new session opens with the agent's prompt in its first message.
        // Memory blocks: a snapshot at session start (Codex has no per-turn system prompt).
        const system = sessionId === undefined ? withBlocks(agent?.systemPrompt ?? readFileSync(livePrompt(options.systemPromptFile), "utf8"), options.deps?.memory) : undefined;
        const abort = new AbortController();
        const { events } = await thread.runStreamed(system === undefined ? prompt : `${system}\n\n---\n\n${prompt}`, { signal: abort.signal });
        const turn = await followCodexTurn(events, () => abort.abort(), suspendable);
        if (thread.id === null || thread.id === undefined) throw new Error("codex thread has no id after the run");
        return { sessionId: thread.id, text: turn.text, usage: turn.usage, backend: CODEX_BACKEND, ...(turn.suspended === undefined ? {} : { suspended: turn.suspended }) };
      } finally {
        suspendable?.(undefined);
        routes.delete(token);
      }
    },
    close: () => new Promise<void>((resolve) => { http.close(() => resolve()); http.closeAllConnections(); }),
  };
}

/**
 * One backend for the thread handler: an agent whose model is a Codex one runs on Codex, every other on Claude.
 * The session tag tells a thread's record which side holds its session, so a handoff across the two starts a new session.
 */
export function routedBackend(claude: AgentBackend, codex: AgentBackend, geminiApp?: AgentBackend): AgentBackend {
  return {
    run(request) {
      const model = request.agent?.model;
      if (model !== undefined && isCodexModel(model)) return codex.run(request);
      // gemini-app (and gemini-app-*) agents run on the Gemini app's native protocol (src/threads/gemini-app-backend.ts).
      if (model !== undefined && geminiApp !== undefined && /^gemini-app\b/i.test(model)) return geminiApp.run(request);
      return claude.run(request);
    },
    // The session's tag names the side holding it: Claude's (BACKEND, or an old record without a tag) or the Gemini app's.
    async toolCalls(sessionId, backend) {
      const side = backend === undefined || backend === BACKEND ? claude : backend === GEMINI_APP_BACKEND ? geminiApp : undefined;
      return (await side?.toolCalls?.(sessionId, backend)) ?? new Map();
    },
    liveSession: (threadId) => claude.liveSession?.(threadId) ?? geminiApp?.liveSession?.(threadId),
    async finishedTurn(sessionId, marker) {
      // Only Claude sessions have a stored transcript to check; a Codex session id finds nothing there.
      try {
        return (await claude.finishedTurn?.(sessionId, marker)) ?? false;
      } catch {
        return false;
      }
    },
  };
}
