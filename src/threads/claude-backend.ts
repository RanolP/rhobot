import { mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createSdkMcpServer, getSessionInfo, getSessionMessages, query, SYSTEM_PROMPT_DYNAMIC_BOUNDARY, tool, type HookCallbackMatcher, type HookEvent } from "@anthropic-ai/claude-agent-sdk";
import { defaultPaths } from "../config/paths.ts";
import { livePrompt } from "../config/prompts.ts";
import { serveRunRoutes, type RunRoutes } from "../mcp/run-routes.ts";
import { selfToolPermission } from "../supervisor/file-permission.ts";
import { isNexusModel, NEXUS_TOOLS, nexusModelId, type ToolGroup } from "../agents/agents.ts";
import { CallSampler, firstCallOf, statsOf } from "../observers/usage-ledger.ts";
import type { RateLimitInfo } from "../observers/budget.ts";
import { BACKEND, oldest, type AgentBackend, type AgentRun } from "./agent-thread.ts";
import { toolResult } from "./tool-result.ts";
import { toolCatalog, type NeutralTool, type ToolDeps } from "./tools.ts";
import { GUEST_PROMPT, WORK_PERSONA } from "./guest.ts";
import { TELEGRAM_PERSONA } from "./persona.ts";
import { CORE_TOOLS } from "./core-tools.ts";
import { runEnv, tokenFor } from "./run-env.ts";
import { sdkEnv, transcriptStamp } from "./sdk-env.ts";
import { withBlocks } from "./system-prompt.ts";
import { contentBlocks, toolCallsOf, toolUseIds, turnFinished, type ToolCallRecord } from "./tool-calls.ts";
import { refusalLine, stopDecision } from "./turn-end.ts";

export type ClaudeAgentSdkOptions = {
  /** File read on every run, so edits apply to the next event. */
  systemPromptFile: string;
  /** Working directory of the agent; the SDK keys stored sessions by it, so it must stay fixed to resume them. */
  cwd: string;
  /** What the tools reach, the same object every backend gets: passed whole, so a new field cannot be left out here. */
  deps?: Omit<ToolDeps, "deploy">;
  /** Claude OAuth token from the secret store. */
  oauthToken: string;
  /** The token of a named Claude account (an agent definition's account); undefined when none is stored. */
  accountToken?: (account: string) => string | undefined;
  /** The Fireworks key a Nexus agent (isNexusModel) runs with; undefined when none is stored. */
  nexusKey?: () => string | undefined;
  /**
   * Self-editing: the built-in file tools are offered, limited to the thread's own worktree of rhobot's own source, plus self_deploy.
   * The worktree is created lazily: ensure runs (memoized per thread) before the thread's first file tool. forkBefore / forkAfter
   * give the thread private dependencies at the moment it modifies them (see supervisor/self.ts).
   */
  self?: {
    worktreeFor(threadId: string): string;
    ensure(threadId: string): Promise<string>;
    forkBefore(threadId: string, path: string): Promise<void>;
    forkAfter(threadId: string, path: string): Promise<void>;
    /** The gate's typecheck and check script in the thread's worktree (self_check); absent: no self_check tool. */
    check?(threadId: string): Promise<unknown>;
  };
  /** The provider's own search: Claude's built-in WebSearch (default on). Parallel and other search servers come through the hub (settings.json mcpServers). */
  webSearch?: boolean;
  /** Every rate_limit_event the SDK streams (claude.ai plan windows: status, utilization, resetsAt). */
  onRateLimit?: (info: RateLimitInfo) => void;
};

/** Search only: pages are read with web_read, so the built-in WebFetch (a small model's summary) is not offered beside it. */
const WEB_TOOLS = ["WebSearch"];
/** When the plan's /usage windows were last polled (process-wide, so threads share one poll every 10 minutes). */
let lastUsagePoll = 0;
const FILE_TOOLS = ["Read", "Edit", "Write", "Glob", "Grep"];

/** The file path a hook's tool_input names (Edit and Write: file_path), absolute or relative. */
const toolPath = (input: unknown): string | undefined => {
  const path = typeof input === "object" && input !== null ? (input as Record<string, unknown>)["file_path"] : undefined;
  return typeof path === "string" ? path : undefined;
};
/** Tools whose call counts as reaching the user (or ending/transferring the thread) in a turn. */
export const USER_FACING_TOOLS = ["send_message", "react", "send_sticker", "send_file", "send_chart", "send_blocks", "show_ui", "request_input", "request_decision", "handoff", "exit"] as const;


/** The text a steering hook hands the model: the user's messages that came in during the turn; undefined when there are none. */
export function steerText(messages: string[]): string | undefined {
  if (messages.length === 0) return undefined;
  return `[steering] 사용자가 네가 작업하는 동안 아래 메시지를 더 보냈다. 지금 하던 일에 반영하거나(방향 수정, 추가 요청, 취소) 필요하면 바로 답해라. 이 메시지들은 이 턴에서 처리되며 따로 다시 오지 않는다.\n\n${messages.join("\n\n")}`;
}

/** Concatenates the hook matchers of both sets per event. */
const mergeHooks = (a: Partial<Record<HookEvent, HookCallbackMatcher[]>>, b: Partial<Record<HookEvent, HookCallbackMatcher[]>>) => {
  const out: Partial<Record<HookEvent, HookCallbackMatcher[]>> = { ...a };
  for (const [event, matchers] of Object.entries(b) as [HookEvent, HookCallbackMatcher[]][]) out[event] = [...(out[event] ?? []), ...matchers];
  return out;
};
/** The in-process server of CORE_TOOLS: mcp__rhobot-core__<name>. */
const SERVER = "rhobot-core";
/**
 * The tools outside CORE_TOOLS, one HTTP server per domain (src/mcp/run-routes.ts) so ToolSearch and the reader see what
 * each is for: mcp__rhobot-<domain>__<name>. First match wins; a tool no rule names goes to rhobot-etc.
 */
const DOMAINS: readonly [string, RegExp][] = [
  ["jira", /^jira_/],
  ["browser", /^(browser_|device_run$|ego_browser$|youtube_playlist$)/],
  ["code", /^code_(?!run$)/],
  ["github", /^github_/],
  ["chat", /^(send_file|send_chart|send_blocks|send_sticker|show_ui|arrange_windows|pin_message|topic_manage|telegram_)/],
  ["research", /^watch_/],
  ["re", /^revng(_file)?$/],
  ["routing", /^(route_|inbox_)/],
  ["drive", /^(initiative_|drive_|correction_)/],
  ["threads", /^(close_thread|mark_channel|thread_import|panel_login_send|delegate_task|remote_)/],
  ["self", /^(skill_|self_review_data$|lsp$|code_run$|memory_block_(rethink|append)$|self_deploy_withdraw$)/],
];
export const domainServer = (name: string): string => `rhobot-${DOMAINS.find(([, re]) => re.test(name))?.[0] ?? "etc"}`;
/**
 * Per session: the system prompt it started with (base: the config prompt it was built on) and the blocks-and-skills prompt
 * the session has last been shown. In memory only: after a restart a session's first turn takes the fresh prompt once.
 */
const PINNED_PROMPTS = new Map<string, { base: string; prompt: string; shown: string }>();
const MAX_PINNED = 100; // the prompts run to tens of KB each; an evicted session takes the fresh prompt once

function pinPrompt(sessionId: string, entry: { base: string; prompt: string; shown: string }): void {
  PINNED_PROMPTS.delete(sessionId);
  PINNED_PROMPTS.set(sessionId, entry);
  while (PINNED_PROMPTS.size > MAX_PINNED) {
    const oldest = PINNED_PROMPTS.keys().next().value;
    if (oldest === undefined) break;
    PINNED_PROMPTS.delete(oldest);
  }
}

/**
 * The current memory blocks and skill index, as a note on a turn whose pinned system prompt holds an older copy. Lookup is by
 * the session resumed (a fork reads its parent's pin) and the pin is stored under the session the run ended in.
 */
export function memoryUpdate(basePrompt: string, fresh: string): string {
  const tail = fresh.startsWith(basePrompt.trimEnd()) ? fresh.slice(basePrompt.trimEnd().length).trim() : fresh;
  return `[memory update] 이 세션이 시작된 뒤 상시 기억(memory blocks)이나 스킬 목록이 바뀌었다. 아래가 현재 전문이고, 시스템 프롬프트 끝의 같은 절보다 이것이 최신이다.\n\n${tail}\n\n[/memory update]`;
}
/** A system prompt as [static config prompt, boundary, dynamic rest] when withBlocks added something after the config prompt; else the whole prompt. */
export function splitPrompt(base: string, full: string): string | string[] {
  const head = base.trimEnd();
  if (!full.startsWith(head)) return full;
  const rest = full.slice(head.length).trim();
  return rest === "" ? full : [head, SYSTEM_PROMPT_DYNAMIC_BOUNDARY, rest];
}

/** The built-in that loads a deferred tool's schema: offered and allowed explicitly, since `tools` narrows the built-ins and dontAsk denies the rest. */
const SEARCH_TOOL = "ToolSearch";
/**
 * Opt-in raw request capture for cache debugging: thread runs dump every Messages API request/response
 * (OTEL_LOG_RAW_API_BODIES=file:<dir>) so the cache prefix of two sessions can be diffed. On when the operator sets
 * RHOBOT_CAPTURE_API_BODIES=<absolute dir>, or (the operator asked rhobot to run it itself) while
 * `<dataDir>/memory/ops/capture-api-bodies.md` is younger than CAPTURE_WINDOW_MS: then the dump goes only to the fixed
 * `<dataDir>/capture-api-bodies/` (0700), never a path from the file, and switches itself off when the window passes.
 * Telemetry has to be on for it, which also re-enables Claude Code's other telemetry; the OTLP exporter points at a dead
 * local port. An explicit DISABLE_TELEMETRY in rhobot's environment wins and turns the capture off.
 */
export const CAPTURE_WINDOW_MS = 2 * 60 * 60_000;
export const CAPTURE_KEEP_MS = 24 * 60 * 60_000;
/** The flag sits in the shared memory bundle because rhobot can only write there (memory_write ops/capture-api-bodies.md). */
export const CAPTURE_FLAG = "memory/ops/capture-api-bodies.md";
export function threadEnv(oauthToken: string, dataDir?: string, now: number = Date.now()): Record<string, string | undefined> {
  // No ENABLE_TOOL_SEARCH override: "true" deferred nothing of the in-process server and even loaded the hub's tools in full (capture 2026-12-08, 80993 bytes).
  const base = sdkEnv(oauthToken);
  if (process.env.DISABLE_TELEMETRY !== undefined) return base;
  let dir = process.env.RHOBOT_CAPTURE_API_BODIES?.trim();
  if ((dir === undefined || dir === "") && dataDir !== undefined) {
    try {
      const age = now - statSync(join(dataDir, CAPTURE_FLAG)).mtimeMs;
      if (age < CAPTURE_WINDOW_MS) dir = join(dataDir, "capture-api-bodies");
      // The dumps hold whole prompts: a day after the window opened they are deleted on their own.
      // The flag goes with them, so a finished capture leaves no note behind in the memory bundle.
      else if (age > CAPTURE_KEEP_MS) {
        rmSync(join(dataDir, "capture-api-bodies"), { recursive: true, force: true });
        rmSync(join(dataDir, CAPTURE_FLAG), { force: true });
      }
    } catch {
      // no flag: capture off
    }
  }
  if (dir === undefined || !dir.startsWith("/")) return base;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    return base;
  }
  const { DISABLE_TELEMETRY: _off, ...rest } = base;
  return {
    ...rest,
    CLAUDE_CODE_ENABLE_TELEMETRY: "1",
    OTEL_LOG_RAW_API_BODIES: `file:${dir}`,
    OTEL_LOGS_EXPORTER: "otlp",
    OTEL_METRICS_EXPORTER: "none",
    OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
    OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:9",
  };
}

/**
 * Asks the SDK one trivial question with this token. false only when the server rejected the token
 * (authentication_failed); any other failure (network, rate limit) throws so it never triggers re-entry.
 */
export async function checkClaudeToken(oauthToken: string): Promise<boolean> {
  const stream = query({
    prompt: "ok",
    options: { maxTurns: 1, tools: [], settingSources: [], env: sdkEnv(oauthToken) },
  });
  for await (const message of stream) {
    if (message.type === "assistant" && message.error === "authentication_failed") return false;
    if (message.type !== "result") continue;
    if (message.subtype === "success" && !message.is_error) return true;
    throw new Error(`token check failed (${message.subtype}): ${"result" in message ? message.result : JSON.stringify(message)}`);
  }
  throw new Error("token check ended without a result message");
}

/**
 * Real backend over the Claude Agent SDK. The token comes from the secret store and reaches the SDK child process
 * through options.env, the only channel the SDK reads it from.
 */
export function claudeAgentSdkBackend(options: ClaudeAgentSdkOptions): AgentBackend {
  // Started at the first run; when it cannot start, every tool stays in the in-process server as before.
  let more: Promise<RunRoutes | undefined> | undefined;
  // threadId → the session its own running turn (no fork, no dispatch) writes, for liveSession.
  const running = new Map<string, string>();
  return {
    liveSession: (threadId) => {
      const sessionId = running.get(threadId);
      return sessionId === undefined ? undefined : { sessionId, backend: BACKEND };
    },
    async run({ prompt, sessionId, tools, agent, threadId, fork, textIsReport, effort, onSession, onResumable, suspendable }) {
      more ??= serveRunRoutes("rhobot").catch((error: unknown) => {
        console.warn(`deferred tool server failed to start: ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
      });
      const routes = await more;
      mkdirSync(options.cwd, { recursive: true });
      // The agent definition can only narrow what this host offers.
      // A guest (someone other than the user) gets reads only: no self-editing, no hub (the user's mail, drive, calendar).
      // A work-only chat (the company Slack DM) gets the hub's executor server only; the catalog's mcp tool holds it to that.
      const guest = tools.guest === true;
      const workOnly = !guest && tools.work === true;
      const allow = (group: ToolGroup) => (guest ? group !== "self" && group !== "hub" : true) && (agent?.tools === undefined || agent.tools.includes(group));
      const self = allow("self") ? options.self : undefined;
      const worktree = self?.worktreeFor(threadId);
      const deploy = tools.selfDeploy;
      const check = self?.check;
      // A Nexus run's every tool result leaves for a third party: a task there reads public pages and nothing else.
      const nexus = agent !== undefined && isNexusModel(agent.model);
      // Fireworks refuses the built-in WebSearch ("400 Invalid request"): a Nexus run searches through rhobot's web_search.
      const web = options.webSearch !== false && allow("web") && !nexus;
      // The shared tool set (tools.ts): the groups the agent names, with this host's deps; self-deploy needs the worktree.
      const catalog = toolCatalog({
        tools,
        ...(nexus ? { ownSearch: options.webSearch !== false && allow("web"), pageChars: 24_000 } : {}),
        groups: agent?.tools,
        threadId,
        deps: {
          ...options.deps,
          ...(self && worktree && deploy ? { deploy: { worktree, run: deploy, ensure: () => self.ensure(threadId), ...(tools.selfWithdraw ? { withdraw: tools.selfWithdraw } : {}),...(check ? { check: () => check(threadId) } : {}) } } : {}),
        },
      }).filter((t) => !nexus || (textIsReport === true ? t.name === "web_read" || t.name === "web_search" : NEXUS_TOOLS.has(t.name)));
      // Core tools in process (always in the prompt); the rest on this run's HTTP route, which the SDK defers behind ToolSearch.
      const core = routes === undefined ? catalog : catalog.filter((t) => CORE_TOOLS.has(t.name));
      const rest = routes === undefined ? [] : catalog.filter((t) => !CORE_TOOLS.has(t.name));
      const byDomain = new Map<string, NeutralTool[]>();
      for (const t of rest) byDomain.set(domainServer(t.name), [...(byDomain.get(domainServer(t.name)) ?? []), t]);
      // alwaysLoad: once any tool is deferred, tool search turns on and would defer the in-process server too (send_message, exit behind ToolSearch).
      const server = createSdkMcpServer({
        name: SERVER,
        alwaysLoad: true,
        tools: core.map((t) => tool(t.name, t.description, t.shape, async (args) => toolResult(() => t.run(args)))),
      });
      const qualified = (name: string) => `mcp__${CORE_TOOLS.has(name) || routes === undefined ? SERVER : domainServer(name)}__${name}`;
      // The SDK may reject an additionalDirectories entry that does not exist, and the worktree is only created at the first file tool: an empty directory stands in (git worktree add accepts an empty one).
      if (self && worktree) mkdirSync(worktree, { recursive: true });
      // One query call is one turn: PostToolUse (successful calls only) marks that a user-facing tool ran; Stop pushes a text-only ending back to the tools.
      let reached = false;
      let stopBlocked = false;
      // Meter (after FreeHand, arXiv 2612.02442): every METER_EVERY tool calls the model sees how long this turn has run and how full its context is, so a long turn can plan before the next event's [budget] line.
      const turnStart = Date.now();
      let toolCount = 0;
      const meter = (): string | undefined => {
        toolCount += 1;
        if (toolCount % METER_EVERY !== 0) return undefined;
        const used = compacted ?? contextTokens(lastCall);
        const window = seenSession === undefined ? undefined : CONTEXT_WINDOWS.get(seenSession);
        return meterLine({ calls: toolCount, minutes: (Date.now() - turnStart) / 60_000, ...(used === undefined ? {} : { used }), ...(window === undefined ? {} : { window }) });
      };
      // Suspension (suspendable): the calls in flight by tool use id (when each began), and whether a suspend waits for them.
      // A call is over when its own result reaches the stream (it is in the session by then), a denied or failed one's too: a
      // hook ends earlier, and with parallel calls the first result says nothing of the others.
      const openCalls = new Map<string, number>();
      let suspendAsked = false;
      let suspended: "clean" | "cut" | undefined;
      // Reaction to each action: a slow (or unusually quick) call comes back with its [cost] line. A guest's run gets none.
      const startedAt = new Map<string, number>();
      const cost = (id: string, name: string): string | undefined => {
        const at = startedAt.get(id);
        startedAt.delete(id);
        return at === undefined || guest ? undefined : options.deps?.review?.felt?.(name.replace(/^mcp__.+?__/, ""), Date.now() - at);
      };
      const turnHooks: Partial<Record<HookEvent, HookCallbackMatcher[]>> = {
        // Activity: the tool in flight, for the main session's status answers while this turn runs.
        PreToolUse: [
          { hooks: [async (input) => { if (input.hook_event_name === "PreToolUse") { startedAt.set(input.tool_use_id, Date.now()); if (!openCalls.has(input.tool_use_id)) openCalls.set(input.tool_use_id, Date.now()); tools.activity?.({ tool: input.tool_name }); } return {}; }] },
        ],
        PostToolUseFailure: [{ hooks: [async () => { tools.activity?.({ tool: null }); return {}; }] }],
        PostToolUse: [
          { hooks: [async () => { tools.activity?.({ tool: null }); return {}; }] },
          { matcher: USER_FACING_TOOLS.map(qualified).join("|"), hooks: [async () => { reached = true; return {}; }] },
          // Steering: user messages that arrived mid-turn reach the model after the next tool call.
          { hooks: [async (input) => {
            if (input.hook_event_name !== "PostToolUse") return {};
            const text = [steerText(tools.steer?.() ?? []), cost(input.tool_use_id, input.tool_name), meter()].filter((t): t is string => t !== undefined).join("\n\n");
            return text !== "" ? { hookSpecificOutput: { hookEventName: "PostToolUse" as const, additionalContext: text } } : {};
          }] },
        ],
        Stop: [{
          hooks: [async (input) => {
            if (input.hook_event_name !== "Stop") return {};
            // A message that came in as the turn ends keeps it going.
            const text = steerText(tools.steer?.() ?? []);
            if (text !== undefined) return { decision: "block" as const, reason: text };
            if (textIsReport === true) return {};
            const verdict = stopDecision({ lastText: input.last_assistant_message, reached, active: input.stop_hook_active, blocked: stopBlocked });
            if (verdict !== undefined) stopBlocked = true;
            return verdict ?? {};
          }],
        }],
      };
      // Interrupt: the main session can cut the turn short; the session up to that point stays resumable.
      const abort = new AbortController();
      // Memory blocks and skills are read fresh every turn, but a resumed session keeps the system prompt it started with
      // (pinned): a block edit in any thread would otherwise rewrite every session's cached prefix. What changed since
      // reaches the session as an update ahead of the turn's prompt instead, so it still shows on the next turn everywhere.
      // A guest's session never sees the user's prompt, memory blocks or skills: what it cannot read it cannot repeat.
      const basePrompt = guest ? GUEST_PROMPT : (agent?.systemPrompt ?? readFileSync(livePrompt(options.systemPromptFile), "utf8")) + (workOnly ? WORK_PERSONA : tools.telegram === true ? TELEGRAM_PERSONA : "");
      // A Nexus session's prompt leaves for a third party (Fireworks): it gets no memory blocks, which hold the user's private facts.
      const fresh = guest || nexus ? basePrompt : withBlocks(basePrompt, options.deps?.memory);
      const pin = sessionId === undefined ? undefined : PINNED_PROMPTS.get(sessionId);
      const pinned = pin !== undefined && pin.base === basePrompt ? pin : undefined;
      const systemPrompt = pinned?.prompt ?? fresh;
      // After the prompt, not before: a turn's prompt must start with its "[event <id>]" marker (finishedTurn, sessionToolCalls),
      // and a slash command (/compact) must stay the whole prompt, so it gets no update and the pin keeps the old shown.
      const slash = prompt.startsWith("/");
      if (pinned !== undefined && pinned.shown !== fresh && !slash) prompt = `${prompt}\n\n${memoryUpdate(basePrompt, fresh)}`;
      const shown = slash && pinned !== undefined ? pinned.shown : fresh;
      // Its hash goes with the first call's cache usage into the usage ledger, so a cache miss can be blamed on a prompt change.
      const promptHash = createHash("sha1").update(systemPrompt).digest("hex").slice(0, 12);
      // Opened last, right before the query; a throw before the run's own try/finally closes them here.
      const domainRoutes = routes === undefined ? [] : [...byDomain].map(([name, list]) => ({ name, route: routes.open(list) }));
      const closeRoutes = () => { for (const { route } of domainRoutes) route.close(); };
      let stream: ReturnType<typeof query>;
      try {
      stream = query({
        prompt,
        options: {
          abortController: abort,
          // The config prompt is the same for every thread of an agent: before the boundary it gets cross-session cache scope, so a new thread reads it
          // from the cache instead of writing it again; memory blocks and skills, which edits change, follow the boundary.
          systemPrompt: { type: "custom", prompt: splitPrompt(basePrompt, systemPrompt) },
          ...(agent === undefined ? {} : { model: isNexusModel(agent.model) ? nexusModelId(agent.model) : agent.model }),
          ...(effort === undefined ? {} : { effort }),
          ...(sessionId === undefined ? {} : { resume: sessionId, ...(fork === true ? { forkSession: true } : {}) }),
          mcpServers: { [SERVER]: server, ...Object.fromEntries(domainRoutes.map(({ name, route }) => [name, route.config])) },
          // Built-in tools only for self-editing, and only on paths inside the self worktree (canUseTool below); otherwise the harness is MCP only.
          tools: [SEARCH_TOOL, ...(self ? FILE_TOOLS : []), ...(web ? WEB_TOOLS : [])],
          hooks: turnHooks,
          ...(self && worktree
            ? {
                additionalDirectories: [worktree],
                canUseTool: async (name: string, input: Record<string, unknown>, { blockedPath }: { blockedPath?: string }) => selfToolPermission(worktree, name, input, blockedPath, undefined, join(defaultPaths().dataDir, "uploads")),
                // sdk.d.ts: Options.hooks (HookCallbackMatcher[] per HookEvent). PreToolUse runs before the permission check and canUseTool,
                // and the SDK awaits it, so the worktree exists (and a write under node_modules has forked its link) by then.
                hooks: mergeHooks(turnHooks, {
                  PreToolUse: [
                    {
                      matcher: FILE_TOOLS.join("|"),
                      hooks: [
                        async (input) => {
                          if (input.hook_event_name !== "PreToolUse") return {};
                          try {
                            await self.ensure(threadId);
                            const path = toolPath(input.tool_input);
                            if ((input.tool_name === "Edit" || input.tool_name === "Write") && path !== undefined) await self.forkBefore(threadId, path);
                            return {};
                          } catch (error) {
                            return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `your worktree is not ready: ${error instanceof Error ? error.message : String(error)}` } };
                          }
                        },
                      ],
                    },
                  ],
                  PostToolUse: [
                    {
                      matcher: "Edit|Write",
                      hooks: [
                        async (input) => {
                          if (input.hook_event_name !== "PostToolUse") return {};
                          const path = toolPath(input.tool_input);
                          if (path === undefined) return {};
                          try {
                            await self.forkAfter(threadId, path);
                            return {};
                          } catch (error) {
                            return { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: `installing your own dependencies failed: ${error instanceof Error ? error.message : String(error)}` } };
                          }
                        },
                      ],
                    },
                  ],
                }),
              }
            : {}),
          allowedTools: [SEARCH_TOOL, ...catalog.map((t) => qualified(t.name)), ...(web ? WEB_TOOLS : [])],
          // dontAsk denies whatever allowedTools misses without asking canUseTool, so self-editing needs default mode for its path check.
          permissionMode: self ? "default" : "dontAsk",
          settingSources: [],
          // Stream events time each model call (TTFT, tok/s) for the usage ledger; the loop below ignores them otherwise.
          includePartialMessages: true,
          cwd: options.cwd,
          env: runEnv(threadEnv(tokenFor(options, agent?.account), defaultPaths().dataDir), agent?.model, options.nexusKey),
        },
      });
      } catch (error) {
        closeRoutes();
        throw error;
      }
      let lastCall: unknown; // usage of the last model call: its prompt is the current context size (result.usage sums every call of the run)
      let compacted: number | undefined; // context size right after a compaction in this run
      let summarized = false; // whether one happened at all: compacted is unset again by the next model call
      let firstCall: unknown; // usage of the run's first model call: whether the session prefix came from the cache
      let seenSession: string | undefined = fork === true ? undefined : sessionId;
      const ownTurn = fork !== true && textIsReport !== true;
      let resumable = false;
      let toolsHash: string | undefined;
      const sampler = new CallSampler();
      const interrupted = (): AgentRun | undefined => {
        if (!abort.signal.aborted || seenSession === undefined) return undefined;
        const used = compacted ?? contextTokens(lastCall);
        return { sessionId: seenSession, text: "", usage: undefined, ...(suspended === undefined ? {} : { suspended }), ...(summarized ? { compacted: true as const } : {}), ...(used === undefined ? {} : { usedTokens: used }) };
      };
      tools.interruptible?.(() => abort.abort());
      // An interrupt that came first keeps its own meaning: the user stopped that turn, so it must not resume.
      const stopFor = (how: "clean" | "cut") => {
        if (abort.signal.aborted) return;
        suspended = how;
        abort.abort();
      };
      suspendable?.(() => {
        suspendAsked = true;
        // Before the session's first message the prompt may not be in it yet: nothing to resume from.
        if (openCalls.size === 0) stopFor(resumable || lastCall !== undefined ? "clean" : "cut");
      }, () => oldest(openCalls.values()));
      try {
      for await (const message of stream) {
        if ("session_id" in message && typeof message.session_id === "string") {
          if (seenSession !== message.session_id) onSession?.(message.session_id);
          seenSession = message.session_id;
          // A fork or a dispatch (forked, fresh or resumed) shares the thread id but is not the thread's own session.
          if (ownTurn) running.set(threadId, seenSession);
        }
        if (message.type === "assistant" && message.parent_tool_use_id === null) { lastCall = message.message.usage; compacted = undefined; firstCall ??= message.message.usage; sampler.add(message.message); }
        // Per-call timing (TTFT, tok/s): the stream events of top-level calls, and tool results as the moment the next request goes out.
        if (message.type === "stream_event" && message.parent_tool_use_id === null) sampler.stream(message.event);
        if (message.type === "user" && message.parent_tool_use_id === null) {
          sampler.sent();
          if (!resumable && seenSession !== undefined) { resumable = true; onResumable?.(seenSession); }
        }
        if (message.type === "assistant" && message.parent_tool_use_id === null) {
          for (const id of toolUseIds(message.message, "tool_use")) if (!openCalls.has(id)) openCalls.set(id, Date.now());
        }
        if (message.type === "user" && message.parent_tool_use_id === null) {
          for (const id of toolUseIds(message.message, "tool_result")) openCalls.delete(id);
          // A suspension point: every call's result is in the session.
          if (suspendAsked && openCalls.size === 0) stopFor("clean");
        }
        if (message.type === "system" && message.subtype === "compact_boundary") { compacted = message.compact_metadata.post_tokens; lastCall = undefined; summarized = true; }
        const refused = refusalLine(threadId, message);
        if (refused !== undefined) console.warn(refused);
        // The usage windows rhobot tracks are the default account's; another account's would read as that plan's.
        if (message.type === "rate_limit_event" && agent?.account === undefined && !nexus) options.onRateLimit?.(message.rate_limit_info);
        // The tool list and MCP status the session starts with: a new thread can only share the cached prefix when these match too.
        if (message.type === "system" && message.subtype === "init") {
          toolsHash = createHash("sha1").update(JSON.stringify([message.tools, message.mcp_servers.map((s) => `${s.name}:${s.status}`)])).digest("hex").slice(0, 12);
        }
        // rate_limit_event carries utilization only near a limit, so poll the /usage data (plan windows with reset times) at most every 10 minutes.
        if (message.type === "system" && message.subtype === "init" && options.onRateLimit && !nexus && Date.now() - lastUsagePoll > 600_000) {
          lastUsagePoll = Date.now();
          const report = options.onRateLimit;
          stream.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }).then(
            (usage) => {
              for (const [type, window] of Object.entries(usage.rate_limits ?? {})) {
                if (window === null || Array.isArray(window) || typeof window !== "object" || !("resets_at" in window)) continue;
                if (typeof window.utilization !== "number") continue;
                const resets = window.resets_at === null ? NaN : Date.parse(window.resets_at);
                // /usage gives 0-100; hand it on as a share so budget's 0-1 / 0-100 guess cannot misread a value under 1%.
                report({ rateLimitType: type, utilization: Math.min(window.utilization, 100) / 100,...(Number.isFinite(resets) ? { resetsAt: resets } : {}) });
              }
            },
            (error: unknown) => console.warn(`usage poll failed: ${error instanceof Error ? error.message : String(error)}`),
          );
        }
        if (message.type !== "result") continue;
        if (message.subtype !== "success" || message.is_error) {
          const cut = interrupted();
          if (cut) return cut;
          throw new Error(`agent run failed (${message.subtype}): ${"result" in message ? message.result : JSON.stringify(message)}`);
        }
        const used = compacted ?? contextTokens(lastCall ?? message.usage);
        const window = contextWindowOf(message.modelUsage);
        if (window !== undefined) CONTEXT_WINDOWS.set(message.session_id, window);
        const run = statsOf(message);
        const cache = firstCallOf(firstCall, promptHash, toolsHash);
        pinPrompt(message.session_id, { base: basePrompt, prompt: systemPrompt, shown });
        const stats = run === undefined ? undefined : { ...run, session: { id: message.session_id, ...(sessionId === undefined ? {} : { from: sessionId }) }, ...(cache === undefined ? {} : { cache }), effort: effort ?? "default", calls: sampler.samples() };
        return { sessionId: message.session_id, text: message.result, usage: message.usage, ...(summarized ? { compacted: true as const } : {}), ...(used === undefined ? {} : { usedTokens: used }), ...(window === undefined ? {} : { contextWindow: window }), ...(stats === undefined ? {} : { stats }) };
      }
      } catch (error) {
        const cut = interrupted();
        if (cut) return cut;
        throw error;
      } finally {
        tools.interruptible?.(undefined);
        suspendable?.(undefined);
        closeRoutes();
        if (ownTurn && seenSession !== undefined && running.get(threadId) === seenSession) running.delete(threadId);
      }
      const cut = interrupted();
      if (cut) return cut;
      throw new Error("agent run ended without a result message");
    },
    toolCalls: (sessionId) => sessionToolCalls(sessionId, options.cwd),
    async finishedTurn(sessionId, marker) {
      return turnFinished(await getSessionMessages(sessionId, { dir: options.cwd }), marker);
    },
  };
}
/** How often (in tool calls within one turn) the meter line rides on a tool result. */
const METER_EVERY = 10;
/** The context window each session's model reported at its last result, for the in-turn meter. */
const CONTEXT_WINDOWS = new Map<string, number>();

/** The in-turn meter: tool calls so far, minutes elapsed, context use (percent when the window is known). */
export function meterLine(m: { calls: number; minutes: number; used?: number; window?: number }): string {
  const ctx = m.used === undefined ? undefined : m.window ? `ctx ${Math.round((m.used / m.window) * 100)}%` : `ctx ${Math.round(m.used / 1000)}k tokens`;
  return `[meter] this turn: ${m.calls} tool calls · ${Math.round(m.minutes)} min${ctx === undefined ? "" : ` · ${ctx}`}`;
}

function contextTokens(usage: unknown): number | undefined {
  if (typeof usage !== "object" || usage === null) return undefined;
  const u = usage as Record<string, unknown>;
  const n = (key: string) => (typeof u[key] === "number" ? u[key] : 0);
  return typeof u["input_tokens"] === "number" ? n("input_tokens") + n("cache_read_input_tokens") + n("cache_creation_input_tokens") : undefined;
}

/** SDKResultMessage.modelUsage[model].contextWindow; with several models the one that handled the most tokens is the main model. */
function contextWindowOf(modelUsage: Record<string, { contextWindow: number; inputTokens: number; cacheReadInputTokens: number; cacheCreationInputTokens: number }> | undefined): number | undefined {
  const total = (m: { inputTokens: number; cacheReadInputTokens: number; cacheCreationInputTokens: number }) => m.inputTokens + m.cacheReadInputTokens + m.cacheCreationInputTokens;
  const main = Object.values(modelUsage ?? {}).sort((a, b) => total(b) - total(a))[0];
  return typeof main?.contextWindow === "number" ? main.contextWindow : undefined;
}

/**
 * The tool calls of a stored session, grouped by the event whose turn made them: a prompt starts with "[event <id>]",
 * and every assistant tool_use until the next prompt belongs to that event. For the panel's conversation page.
 * whole: a session no event drives (a code task's): every call in it, under the one key "".
 */
export async function sessionToolCalls(sessionId: string, cwd: string, whole = false): Promise<Map<string, ToolCallRecord[]>> {
  // The panel polls a thread every few seconds; an unchanged transcript (same mtime and size) is not parsed again.
  // A stat of the transcript where Claude Code keeps it; getSessionInfo also reads the file for its title and costs
  // hundreds of ms on a long-lived thread's many sessions, so it is only the fallback when that path is not there.
  const stamp = transcriptStamp(sessionId, cwd) ?? (await getSessionInfo(sessionId, { dir: cwd }).then((info) => info === undefined ? undefined : `${info.lastModified}:${info.fileSize ?? ""}`).catch(() => undefined));
  const key = `${cwd}\0${sessionId}${whole ? "\0whole" : ""}`;
  const hit = toolCallCache.get(key);
  if (stamp !== undefined && hit?.stamp === stamp) return hit.calls;
  const calls = toolCallsOf(await getSessionMessages(sessionId, { dir: cwd }), whole);
  if (stamp !== undefined) {
    toolCallCache.delete(key);
    toolCallCache.set(key, { stamp, calls });
    if (toolCallCache.size > 64) toolCallCache.delete(toolCallCache.keys().next().value as string);
  }
  return calls;
}
const toolCallCache = new Map<string, { stamp: string; calls: Map<string, ToolCallRecord[]> }>();
