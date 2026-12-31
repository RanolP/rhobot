import { CHANNEL_WIDGETS } from "../orchestrator/threads.ts";
import { COLUMN_WIDTHS, columnsFault, PAGE_IDS, WIN_IDS, WINDOWS, WORK_APPS } from "../panel/window-list.ts";
import { defaultPaths } from "../config/paths.ts";
import { projectDue } from "../memory/projects.ts";
import { nextCron } from "../scheduler/scheduler.ts";
import type { AgentTools } from "./agent-thread.ts";
import { blocksRefusal } from "./slack-blocks.ts";
import type { NeutralTool } from "./tool-def.ts";
import { improveRequests, isPersonalPath, shareWithWork, WORK_DROPPED, workHubTool } from "./guest.ts";
import type { ToolGroup } from "../agents/agents.ts";
import { OPS } from "../jira/ops.ts";
import { GithubGrantNeeded, repoOf, type GithubReads } from "../github/reads.ts";
import { GRANT_CHOICES, type GithubGrants } from "../github/grants.ts";
import type { GithubIssues } from "../github/issues.ts";
import { CONFIRM_CHOICES, type ElicitGate } from "../mcp/elicit.ts";
import type { OkfMemory } from "../memory/okf.ts";
import { MemoryRepos } from "../memory/repos.ts";
import { youtubePlaylists } from "../music/youtube.ts";
import type { Transcript } from "../memory/transcript.ts";
import { DRIVES, MODES, OUTCOMES, VERDICTS } from "../drive/drive.ts";
import { summarize } from "../router/recording.ts";
import { GUARDED_TOOLS, hubIntentRefusal, strictIntentRefusal, writeIntentRefusal, type IntentGuard } from "../guard/intent.ts";
import type { McpHub } from "../mcp/hub.ts";
import { createMcpCli } from "../cli/index.ts";
import { CLEANUP_CHOICES, codeStatus, SHIP_CHOICES } from "../code/code-status.ts";
import { FILE_WATCH, LOCALHOST, NETWORK_CHOICES } from "../code/network.ts";
import { CHART_SHAPE, renderChart } from "../media/chart.ts";
import { inputPreview } from "../observers/tool-calls.ts";
import { currentPrivateTerms, outboundOffenders, outboundRefusal, outgoingRefusal } from "../guard/outbound.ts";
import type { RuleCritic } from "../memory/rule-critic.ts";
import type { SupersedeJudge } from "../memory/supersede.ts";
import { memoryCatalog } from "./memory-tools.ts";
import { canvasTools, closeThreadTool, mcpConfirmTool, telegramTools, visualTools, type TelegramHost } from "../tools/chat/index.ts";
import { codeTools, type CodeHost } from "../tools/code/index.ts";
import { codeRunTool } from "../tools/code-run/index.ts";
import { scrumTool, slackTools, type ScrumHost, type SlackHost } from "../tools/company/index.ts";
import { desktopTools } from "../tools/desktop/index.ts";
import { inboxTools, routingTools, watchTools, type RoutingHost, type WatchHost } from "../tools/events/index.ts";
import { gated } from "../tools/gate/index.ts";
import { touching, type Touched } from "./touches.ts";
import { githubTools } from "../tools/github/index.ts";
import { guestTools } from "../tools/guest/index.ts";
import { initiativeTools, type InitiativeHost } from "../tools/initiative/index.ts";
import { jiraTools, type JiraHost } from "../tools/jira/index.ts";
import { mailJudgeTool, unsubscribeTool } from "../tools/mail/index.ts";
import { makeTools } from "../tools/make/index.ts";
import { driveUnzipTool, mcpTool, ownDirectory } from "../tools/mcp/index.ts";
import { relayTools, type Relay } from "../tools/relay/index.ts";
import { measureTools } from "../tools/measure/index.ts";
import { workRecall, workShareTool } from "../tools/memory/index.ts";
import { githubIssuesTool, memoryImportTool, memoryRepoTool, youtubePlaylistTool } from "../tools/notes/index.ts";
import { revngTools } from "../tools/revng/index.ts";
import { reviewTool, selfTools, type DeployHost, type ReviewHost } from "../tools/self/index.ts";
import { coreTools, idsNote } from "../tools/thread/index.ts";
import { tinkerChatTool, tinkerTrainTool } from "../tools/tinker/index.ts";
import { webReadTool } from "../tools/web/index.ts";
import { gitTool, lspTool, promptBenchTool, reviewBenchTool, selfMoveTool, selfRemoveTool } from "../tools/worktree/index.ts";
import { createMessageLintGate } from "./message-lint.ts";

/** What a run may reach: the Jira and GitHub backends, and self-deploy where the run's worktree exists. */
export type ToolDeps = {
  /** The shared memory (src/memory/okf.ts): every thread reads and writes it, whatever its agent's tool groups. */
  memory?: OkfMemory;
  /** Reviews every skill and memory-block edit before it lands (src/memory/rule-critic.ts); absent: edits land unreviewed. */
  ruleCritic?: RuleCritic;
  /** After each memory_write, deletes the older notes it contradicts or replaces (src/memory/supersede.ts); absent: notes only accumulate. */
  supersede?: SupersedeJudge;
  /** The conversation archive (src/memory/transcript.ts): recall searches it. */
  transcript?: Pick<Transcript, "search"> & Partial<Pick<Transcript, "incomingTypes">>;
  /** Initiative (src/drive/drive.ts): the agenda, the intervention gate and the ledger of how the user took each initiative. */
  drive?: InitiativeHost;
  jira?: JiraHost;
  github?: { reads: GithubReads; grants: GithubGrants; issues?: Pick<GithubIssues, "stage"> };
  /** Telegram sticker reads (src/interfaces/telegram-dm.ts telegramStickers): present when the Telegram bot is on. */
  telegram?: TelegramHost;
  /** Slack permalink reads through the company bot (src/interfaces/slack.ts): present when the Slack bot is on. */
  slack?: SlackHost;
  /** The daily scrum board (src/scrum/store.ts) and its collection run (src/scrum/sync.ts): the scrum tool. */
  scrum?: ScrumHost;
  /** Present only where a run may commit and deploy rhobot's own source (the worktree it names). */
  deploy?: DeployHost;
  /** Self-review data the host keeps outside the agent's reach: model usage and cost, deploys, the feedback classifier's verdicts. */
  review?: ReviewHost;
  /** Route record and replay (src/router/recording.ts): every router choice and dispatch, and re-running a recorded choice. */
  routing?: RoutingHost;
  /** The relay (src/relay): MCP logins, secret pages and cloud sessions; and what the MCP confirmation tool needs of it. */
  relay?: Relay & {
    /** Confirmations MCP servers asked for mid-call (src/mcp/elicit.ts): mcp_confirm asks the user about the pending one. */
    mcpConfirm?: Pick<ElicitGate, "pendingFor" | "stage">;
  };
  /** The intent guard (src/guard/intent.ts): a classifier outside the model checks each Jira write against the conversation. */
  intent?: IntentGuard;
  /** Code tasks (src/code/code-tasks.ts): a sandboxed coding agent per task on a GitHub repo, in its own worktree; results come back as code.done events. */
  code?: CodeHost;
  /** The MCP hub (src/mcp/hub.ts): every connected server behind the one mcp tool, and drive_unzip, which moves bytes between servers without passing them through the model. */
  hub?: Pick<McpHub, "callTool" | "listTools" | "serverNames">;
  /** The Gemini app's chat-completions fetch (src/threads/gemini-app-auth.ts), for web_read of a YouTube video;resolves undefined while logged out. */
  geminiFetch?: () => Promise<typeof fetch | undefined>;
  /** Web page and feed subscriptions (src/sources/watch.ts): changes come back as watch.changed / rss.item events. */
  watch?: WatchHost;
  /** Written down for each tool a thread calls and each note and thread it reads (touches.ts). */
  touched?: Touched;
};

/**
 * One run's tool set: its AgentTools, its dependencies, the agent's tool groups (absent: every group the host offers) and its thread.
 */
export type ToolRun = { tools: AgentTools; deps: ToolDeps; groups?: readonly ToolGroup[]; threadId?: string };

/** The tool set of one run, in the order the agent sees it. Group gating: a group the agent does not name is not offered. */
export function toolCatalog(run: ToolRun): NeutralTool[] {
  // The mcp tool reads own when it is called: by then it holds the finished tools, so a call typed there passes the same
  // work filter, read-only refusal, credential gate and intent guard as the tool called by its name.
  const own: NeutralTool[] = [];
  const catalog = gatedCatalog(run, own);
  own.push(...catalog.filter((t) => ownDirectory(t.name) !== undefined));
  return catalog;
}

function gatedCatalog(run: ToolRun, own: readonly NeutralTool[]): NeutralTool[] {
  const { tools, deps, threadId } = run;
  // A guest thread (src/tools/guest) keeps only the read tools, and code_run is built from those alone.
  // A work-only thread (the company Slack DM) loses the personal tools and reads memory and conversations through workRecall.
  const offered =
    tools.guest === true
      ? guestTools(baseCatalog(run), { channel: tools.guestChannel, openCodeChannel: tools.openCodeChannel?.bind(tools), improve: deps.drive === undefined || threadId === undefined ? undefined : { threadId, owner: tools.guestIsOwner === true, filed: improveRequests, agendaAdd: deps.drive.agendaAdd.bind(deps.drive) } })
      : tools.work === true
        ? baseCatalog(run, own).filter((t) => !WORK_DROPPED.has(t.name)).map((t) => (t.name === "recall" ? workRecall(t, { threadId, memory: deps.memory, personal: isPersonalPath }) : t))
        : [...baseCatalog(run, own), workShareTool(deps.memory, shareWithWork)];
  // Under the gates, so a refused call reads nothing, and under code_run, whose script calls these too.
  const noteAt = (ref: string): string => {
    try {
      return deps.memory?.current(ref) ?? ref;
    } catch {
      return ref;
    }
  };
  const base = touching(offered, threadId, deps.touched, noteAt);
  for (const name of [...base.map((t) => t.name), "code_run"]) catalogNames.add(name);
  const guard = deps.intent;
  // jira_edit_apply's arguments say nothing of what it writes: the guard sees the staged edits instead.
  const staged = (tool: string, thread: string) => (tool === "jira_edit_apply" && deps.jira !== undefined ? { detail: deps.jira.edit.status(thread) } : {});
  return gated([...base, ...touching([codeRunTool(base, { cli: createMcpCli, sandbox: async () => (await import("../sandbox/sandbox.ts")).runSandbox })], threadId, deps.touched)], {
    threadId, record: deps.review?.calls, preview: inputPreview, refusal: outgoingRefusal, readOnly: tools.readOnly,
    hold: guard === undefined || threadId === undefined ? undefined : { tools: GUARDED_TOOLS, refusal: (tool, args) => writeIntentRefusal(guard, { threadId, tool, args, ...staged(tool, threadId) }) },
  });
}

function baseCatalog({ tools, deps, groups, threadId }: ToolRun, own: readonly NeutralTool[] = []): NeutralTool[] {
  const allow = (group: ToolGroup) => groups === undefined || groups.includes(group);
  const remembered = memoryCatalog({ tools, deps, ...(threadId === undefined ? {} : { threadId }) });
  return [
    ...coreTools(tools, {
      threadId, memory: deps.memory, nextCron, lint: createMessageLintGate(threadId), dataDir: () => defaultPaths().dataDir,
      projectDue: () => (deps.memory && threadId !== undefined ? projectDue(deps.memory, threadId) : undefined),
      codeTasks: () => (threadId === undefined ? [] : ((deps.code?.list(threadId) ?? []) as { id: string }[]).map((t) => t.id)),
      browser: () => import("../browser/hub.ts"), ego: () => import("../browser/ego.ts"), hls: () => import("../media/hls.ts"),
    }),
    ...visualTools(tools, { CHART_SHAPE, renderChart, blocksRefusal, idsNote }),
    ...remembered.shared,
    ...(deps.memory ? [memoryRepoTool(new MemoryRepos(deps.memory.root), deps.memory), youtubePlaylistTool({ memory: deps.memory, playlists: youtubePlaylists(), load: () => import("../music/playlist.ts"), memoryText: () => import("./memory-text.ts"), fence: async (text) => (await import("../browser/hub.ts")).pageContent("https://www.youtube.com", text) })] : []),
    ...(allow("github") && deps.memory && deps.github ? [memoryImportTool({ memory: deps.memory, github: deps.github.reads, load: () => import("../memory/import.ts"), memoryText: () => import("./memory-text.ts"), repoOf })] : []),
    ...remembered.recall,
    ...(deps.drive && threadId !== undefined ? initiativeTools(deps.drive, threadId, { DRIVES, MODES, OUTCOMES, VERDICTS }) : []),
    ...(deps.relay && threadId !== undefined ? relayTools(deps.relay, threadId) : []),
    ...(deps.relay?.mcpConfirm ? [mcpConfirmTool(deps.relay.mcpConfirm, tools, CONFIRM_CHOICES)] : []),
    ...(deps.telegram ? telegramTools(deps.telegram) : []),
    ...(deps.scrum ? [scrumTool(deps.scrum)] : []),
    ...(deps.slack ? slackTools(deps.slack) : []),
    ...(deps.review ? [reviewTool(deps.review, catalogNames)] : []),
    ...(deps.watch ? watchTools(deps.watch) : []),
    ...(deps.routing ? routingTools(deps.routing, threadId, summarize) : []),
    ...(tools.threadHolds && tools.closeThread ? [closeThreadTool(tools, {
      running: (id) => (deps.code?.list(id) ?? []).filter((c) => c.state === "running").length,
      projectDue: (id) => (deps.memory ? projectDue(deps.memory, id) : undefined),
    })] : []),
    ...canvasTools(tools, threadId, { CHANNEL_WIDGETS, windows: { COLUMN_WIDTHS, columnsFault, PAGE_IDS, WIN_IDS, WINDOWS, WORK_APPS } }),
    ...(tools.inbox ? inboxTools(tools.inbox) : []),
    webReadTool({ guest: tools.guest === true, work: tools.work === true, hubAllowed: allow("hub"), geminiFetch: deps.geminiFetch, hub: deps.hub, reader: () => import("../web/read.ts"), app: () => import("../research/youtube.ts") }),
    ...measureTools({ image: () => import("../media/image.ts"), measure: () => import("../media/measure.ts") }),
    ...desktopTools({ desktop: () => import("../media/desktop.ts"), discord: () => import("../media/discord-desktop.ts") }),
    ...makeTools({
      video: () => import("../media/video.ts"), karaoke: () => import("../media/karaoke.ts"), tts: () => import("../media/tts.ts"),
      refusal: (input, detail) => strictIntentRefusal(deps.intent, threadId, "tts_batch", input, detail),
    }),
    unsubscribeTool({ load: () => import("../mail/unsubscribe.ts"), secret }),
    tinkerChatTool({ tinker, secret }),
    ...(deps.memory ? [
      tinkerTrainTool({ tinker, secret, train: () => import("../research/tinker-train.ts"), root: deps.memory.root }),
      mailJudgeTool({ tinker, secret, load: () => import("../mail/secretary.ts"), memory: deps.memory }),
    ] : []),
    ...(deps.hub ? [driveUnzipTool(deps.hub, () => import("../mcp/drive-unzip.ts"))] : []),
    ...(allow("hub") && deps.hub ? mcpTool(deps.hub, { cli: createMcpCli, visible: (name) => tools.work !== true || workHubTool(name), refusal: async (name, args) => {
      const why = await hubIntentRefusal(deps.intent, threadId, name, args, (tool, input) => deps.hub!.callTool(tool, input));
      // "mcp" says nothing of whose tool this is.
      if (why === undefined && threadId !== undefined) deps.touched?.(threadId, "tool", [name]);
      return why;
    }, own }) : []),
    ...(allow("self") ? revngTools(() => import("../re/revng.ts")) : []),
    ...(allow("github") && deps.github ? githubTools({ reads: deps.github.reads, grants: deps.github.grants, repoOf, unassessed: (error) => (error instanceof GithubGrantNeeded ? error.repo : undefined) }) : []),
    ...(allow("github") && deps.github?.issues && deps.memory && threadId !== undefined ? [githubIssuesTool({ ask: (question, options) => tools.requestDecision(question, options), memory: deps.memory, threadId, issues: deps.github.issues, load: () => import("../github/issues.ts"), guard: { currentPrivateTerms, outboundOffenders, outboundRefusal }, repoOf })] : []),
    ...(allow("github") && deps.code && threadId !== undefined ? codeTools(tools, deps.code, threadId, { CLEANUP_CHOICES, codeStatus, FILE_WATCH, GRANT_CHOICES, LOCALHOST, NETWORK_CHOICES, SHIP_CHOICES }) : []),
    ...(allow("jira") && deps.jira ? jiraTools(deps.jira, threadId ?? "", OPS) : []),
    ...(allow("self") && deps.deploy ? [...selfTools(deps.deploy), selfRemoveTool(deps.deploy), selfMoveTool(deps.deploy), gitTool(deps.deploy), lspTool(deps.deploy, () => import("./lsp.ts")), reviewBenchTool(deps.deploy, benches), promptBenchTool(deps.deploy, benches)] : []),
  ];
}

/** Every tool name offered to any run since start, so the tools review can list registered tools nobody called. */
const catalogNames = new Set<string>();

const tinker = () => import("../research/tinker.ts");
const secret = async (name: string) => (await import("../config/secrets.ts")).keyringStore().get(name);
const benches = () => import("../research/bench-run.ts");
