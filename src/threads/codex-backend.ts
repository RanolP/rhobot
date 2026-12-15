import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, readFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { Codex } from "@openai/codex-sdk";
import { z } from "zod";
import { BACKEND, CODEX_BACKEND, GEMINI_APP_BACKEND, codexEnv, withBlocks, type AgentBackend, type AgentRun, type AgentTools } from "./agent-thread.ts";
import { toolCatalog, toolResult, type ToolDeps, type ToolRun } from "./tools.ts";
import type { ResolvedAgent } from "../agents/agents.ts";
import { HUB_SERVER, type HubBinding, type HubCheck } from "../mcp/hub-server.ts";
import { hubIntentRefusal } from "../guard/intent.ts";
import { workHubTool } from "./guest.ts";

/** An agent runs on Codex when its model is an OpenAI one (gpt-*, o-series, codex-*); every other model runs on Claude. */
export const isCodexModel = (model: string): boolean => /^(gpt|codex|o\d)/i.test(model);

/** The environment variable that carries the hub's Authorization header, so the token never sits in the config TOML. */
const HUB_AUTH_ENV = "RHOBOT_CODEX_HUB_AUTH";

export type CodexBackendOptions = {
  /** Working directory of Codex sessions; Codex keys its stored sessions by it, so keep it fixed to resume them. */
  cwd: string;
  /** Fallback system prompt file, used when a run carries no agent settings. */
  systemPromptFile: string;
  /** The model when a run's agent names none; absent: Codex's own default. */
  model?: string;
  /** The host's MCP hub (serveHub().config), attached to every Codex thread as "rhobot-hub". */
  hub?: { type: "http"; url: string; headers: Record<string, string> };
  /** Mints a run-bound hub credential whose destructive calls pass the intent guard (serveHub().bind). Codex has no hook to guard them, so without it the hub is not attached. */
  hubBind?: (check: HubCheck, visible?: (name: string) => boolean) => HubBinding;
  /** The Jira and GitHub backends the shared tools (tools.ts) reach, the same ones the Claude backend gets. */
  deps?: ToolDeps;
};

/**
 * Real backend over the official Codex SDK (@openai/codex-sdk), using the Codex login of the machine.
 * Each run gets a short-lived route on a local MCP server carrying the run's shared tool set (tools.ts), so the rhobot tools
 * reach Codex the same way they reach Claude. The hub is attached through config overrides.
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

  const overridesFor = (url: string, withHub: boolean): string[] => {
    const overrides = [`mcp_servers.rhobot.url = "${url}"`];
    // The header value goes through the child's environment (codexEnv); the TOML names only the variable.
    if (options.hub && withHub) overrides.push(`mcp_servers.${HUB_SERVER}.url = "${options.hub.url}"`, `mcp_servers.${HUB_SERVER}.env_http_headers = { Authorization = "${HUB_AUTH_ENV}" }`);
    return overrides;
  };

  return {
    async run({ prompt, sessionId, tools, agent, threadId, fork }: { threadId: string; prompt: string; sessionId?: string; tools: AgentTools; agent?: ResolvedAgent; fork?: boolean }): Promise<AgentRun> {
      // Resuming would write into the live session; a fork is Claude-only for now.
      if (fork === true) throw new Error("forking a session is not supported by the Codex backend");
      // Codex has no compaction command here: a /compact for a Codex session is a no-op that keeps the session id.
      if (prompt === "/compact" || prompt.startsWith("/compact ")) {
        if (sessionId === undefined) throw new Error("nothing to compact: no Codex session");
        return { sessionId, text: "", usage: undefined, backend: CODEX_BACKEND };
      }
      const token = randomBytes(24).toString("hex");
      routes.set(token, { tools, deps: options.deps ?? {}, groups: agent?.tools, threadId });
      // Fail closed: the hub goes on only with a run-bound credential the guard sits behind.
      const intent = options.deps?.intent;
      const binding = options.hub && options.hubBind && intent ? options.hubBind(async (name, args) =>
        // A work-only chat reaches the executor server only; a guest none of the hub.
        tools.guest === true || (tools.work === true && !workHubTool(name)) ? "업무 채팅에선 개인 메일·드라이브·캘린더를 쓰지 않는다. executor 도구만 된다." : hubIntentRefusal(intent, threadId, name, args), tools.work === true ? workHubTool : undefined) : undefined;
      try {
        mkdirSync(options.cwd, { recursive: true });
        const codex = new Codex({ configOverrides: overridesFor(localUrl(token), binding !== undefined), env: codexEnv(binding?.authorization) } as ConstructorParameters<typeof Codex>[0]);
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
        const system = sessionId === undefined ? withBlocks(agent?.systemPrompt ?? readFileSync(options.systemPromptFile, "utf8"), options.deps?.memory) : undefined;
        const turn = await thread.run(system === undefined ? prompt : `${system}\n\n---\n\n${prompt}`);
        if (thread.id === null || thread.id === undefined) throw new Error("codex thread has no id after the run");
        return { sessionId: thread.id, text: turn.finalResponse, usage: turn.usage, backend: CODEX_BACKEND };
      } finally {
        routes.delete(token);
        binding?.release();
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
