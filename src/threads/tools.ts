import { z } from "zod";
import { CHANNEL_WIDGETS } from "../orchestrator/threads.ts";
import { COLUMN_WIDTHS, columnsFault, PAGE_IDS, type Win, WIN_IDS, WINDOWS, WORK_APPS } from "../panel/window-list.ts";
import { defaultPaths } from "../config/paths.ts";
import { projectDue } from "../memory/projects.ts";
import { nextCron } from "../scheduler/scheduler.ts";
import type { AgentTools } from "./agent-thread.ts";
import { blocksRefusal } from "./slack-blocks.ts";
import { def, STR, type NeutralTool } from "./tool-def.ts";
import { ToolImage, ToolParts } from "./tool-result.ts";
import { improveRequests, isPersonalPath, shareWithWork, WORK_DROPPED, workHubTool } from "./guest.ts";
import type { ToolGroup } from "../agents/agents.ts";
import type { ScrumStore } from "../scrum/store.ts";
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
import { codeTools, type CodeHost } from "../tools/code/index.ts";
import { codeRunTool } from "../tools/code-run/index.ts";
import { inboxTools, routingTools, watchTools, type RoutingHost, type WatchHost } from "../tools/events/index.ts";
import { gated } from "../tools/gate/index.ts";
import { githubTools } from "../tools/github/index.ts";
import { guestTools } from "../tools/guest/index.ts";
import { initiativeTools, type InitiativeHost } from "../tools/initiative/index.ts";
import { jiraTools, type JiraHost } from "../tools/jira/index.ts";
import { mcpTool, ownDirectory } from "../tools/mcp/index.ts";
import { relayTools, type Relay } from "../tools/relay/index.ts";
import { measureTools } from "../tools/measure/index.ts";
import { workRecall, workShareTool } from "../tools/memory/index.ts";
import { githubIssuesTool, memoryImportTool, memoryRepoTool, youtubePlaylistTool } from "../tools/notes/index.ts";
import { reviewTool, selfTools, type DeployHost, type ReviewHost } from "../tools/self/index.ts";
import { coreTools, idsNote } from "../tools/thread/index.ts";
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
  telegram?: {
    set(name: string): Promise<unknown>;
    file(fileId: string): Promise<{ kind: "image"; data: string; mimeType: string } | { kind: "text"; text: string }>;
  };
  /** Slack permalink reads through the company bot (src/interfaces/slack.ts): present when the Slack bot is on. */
  slack?: { read(permalink: string, query?: string): Promise<unknown>; profile?(who: string): Promise<import("../interfaces/slack.ts").SlackProfile>;search?(query: string, opts?: { channel?: string; after?: number; before?: number; limit?: number }): Promise<unknown[]> };
  /** The daily scrum board (src/scrum/store.ts) and its collection run (src/scrum/sync.ts): the scrum tool. */
  scrum?: { store: Pick<ScrumStore, "build" | "command" | "addBatch" | "hasToday" | "carryover">; sync(): Promise<string[]> };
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
  const base =
    tools.guest === true
      ? guestTools(baseCatalog(run), { channel: tools.guestChannel, openCodeChannel: tools.openCodeChannel?.bind(tools), improve: deps.drive === undefined || threadId === undefined ? undefined : { threadId, owner: tools.guestIsOwner === true, filed: improveRequests, agendaAdd: deps.drive.agendaAdd.bind(deps.drive) } })
      : tools.work === true
        ? baseCatalog(run, own).filter((t) => !WORK_DROPPED.has(t.name)).map((t) => (t.name === "recall" ? workRecall(t, { threadId, memory: deps.memory, personal: isPersonalPath }) : t))
        : [...baseCatalog(run, own), workShareTool(deps.memory, shareWithWork)];
  for (const name of [...base.map((t) => t.name), "code_run"]) catalogNames.add(name);
  const guard = deps.intent;
  // jira_edit_apply's arguments say nothing of what it writes: the guard sees the staged edits instead.
  const staged = (tool: string, thread: string) => (tool === "jira_edit_apply" && deps.jira !== undefined ? { detail: deps.jira.edit.status(thread) } : {});
  return gated([...base, codeRunTool(base, { cli: createMcpCli, sandbox: async () => (await import("../sandbox/sandbox.ts")).runSandbox })], {
    threadId, record: deps.review?.calls, preview: inputPreview, refusal: outgoingRefusal, readOnly: tools.readOnly,
    hold: guard === undefined || threadId === undefined ? undefined : { tools: GUARDED_TOOLS, refusal: (tool, args) => writeIntentRefusal(guard, { threadId, tool, args, ...staged(tool, threadId) }) },
  });
}

/** The visual sends a guest may use too: data in, message out, never a file path (send_file reads any file). */
function visualTools(tools: AgentTools): NeutralTool[] {
  const sendBlocks = tools.sendBlocks?.bind(tools);
  return [
    def(
      "send_chart",
      "Draw a chart from numbers and send it here as a picture. On Slack prefer send_blocks' data_visualization (hover shows values); use this for what it cannot draw: a scatter, more than 20 x values, unevenly spaced x, printed point labels. kind: bar (compare one value across names; x is the name), scatter (two numbers per item, e.g. price against score; x and y are numbers, label names the point), line (a trend; x is a number or a date/version name). series: one per group (its name is the legend), points {x, y, label?}; on a bar, label replaces the printed value (e.g. \"$1.42\"). x_label/y_label name the axes with their unit. caption: the conclusion in this chat's formatting with its footnotes; it is posted with the picture, so do not send_message the same words again.",
      { ...CHART_SHAPE, caption: STR },
      async ({ caption, ...chart }) => {
        const path = await renderChart(chart);
        return `Chart sent.${idsNote(await tools.sendFile({ path, fileName: "chart.png", caption, asPhoto: true }))}`;
      },
    ),
    ...(sendBlocks === undefined ? [] : [def(
      "send_blocks",
      `Send a Slack message built from Block Kit blocks, for an answer whose shape is not prose. text: the same answer in one or two lines (the notification, and what old clients show); do not send_message it again. Slack checks the blocks and an error names the wrong field: fix it and resend. Up to 50 blocks. Pick by the data:
- numbers with a shape: {type:"data_visualization", title(≤50), chart:{type:"line"|"bar"|"area", series:[{name(≤20), data:[{label, value}]}], axis_config:{categories:[≤20 labels, ≤20 chars], x_label, y_label}}}; every series has exactly one point per category. Share of a whole: chart {type:"pie", segments:[{label, value}]} (≤12). At most 2 charts a message.
- rows to compare: {type:"table", rows:[[cell]], column_settings:[{align, is_wrapped}]} (≤100 rows, first is the header). Rows to sort or page through: {type:"data_table", caption, rows, page_size} (≤200 rows; also {type:"action_cell", element: button}). cell: {type:"raw_text", text} or {type:"raw_number", value, text} or rich_text.
- one item: {type:"card", title, subtitle, body(≤200), subtext, hero_image, icon, actions:[≤3 buttons]} (texts are text objects); several to choose from: {type:"carousel", elements:[≤10 cards]}.
- steps and their state: {type:"plan", title, tasks:[{task_id, title, status:"in_progress"|"complete"|"error", details, output}]} (details/output are rich_text blocks; title is a plain string); a single one: {type:"task_card", ...the same, sources:[{type:"url", url, text}]}.
- long detail to fold away: {type:"container", title:{type:"plain_text", text}, is_collapsible:true, default_collapsed:true, child_blocks:[≤10]}. Side by side: {type:"layout", label, rows:[{items:[{block, width:"narrow"|"standard"|"wide"}]}]} (≤5 rows of ≤3; no markdown inside; a chart, data_table or carousel never shares a row with another of them, and a chart needs more than half the row).
- text: {type:"markdown", text} (standard Markdown with tables, task lists and highlighted code), header, section (text, fields, accessory), context (small print: source, as-of time), divider, image (public image_url, alt_text), rich_text.
- asking: {type:"question", questions:[{question, header(≤30), options:[2-10 {label, description, preview}], multi_select}]}; actions (buttons, selects, date pickers), input beside a button, context_actions (feedback_buttons). What is pressed comes back as a new message in this conversation ("[질문 답]", "[블록 누름]" with action_id and value), so put what you need to know in value. For the owner's approval use request_decision.
A text object is {type:"mrkdwn"|"plain_text", text}.`,
      { blocks: z.array(z.record(z.string(), z.unknown())).min(1).max(50), text: STR },
      async ({ blocks, text }) => {
        const refusal = blocksRefusal(blocks);
        if (refusal !== undefined) throw new Error(refusal);
        return `Blocks sent.${idsNote(await sendBlocks(blocks, text))}`;
      },
    )]),
  ];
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
    ...visualTools(tools),
    ...remembered.shared,
    ...(deps.memory ? [memoryRepoTool(new MemoryRepos(deps.memory.root), deps.memory), youtubePlaylistTool({ memory: deps.memory, playlists: youtubePlaylists(), load: () => import("../music/playlist.ts"), memoryText: () => import("./memory-text.ts"), fence: async (text) => (await import("../browser/hub.ts")).pageContent("https://www.youtube.com", text) })] : []),
    ...(allow("github") && deps.memory && deps.github ? [memoryImportTool({ memory: deps.memory, github: deps.github.reads, load: () => import("../memory/import.ts"), memoryText: () => import("./memory-text.ts"), repoOf })] : []),
    ...remembered.recall,
    ...(deps.drive && threadId !== undefined ? initiativeTools(deps.drive, threadId, { DRIVES, MODES, OUTCOMES, VERDICTS }) : []),
    ...(deps.relay && threadId !== undefined ? relayTools(deps.relay, threadId) : []),
    ...(deps.relay?.mcpConfirm ? [mcpConfirmTool(deps.relay.mcpConfirm, tools)] : []),
    ...(deps.telegram ? telegramTools(deps.telegram) : []),
    ...(deps.scrum ? [def("scrum", "Today's scrum board (the one the user drives on the panel's 스크럼 page). action: show (the board with each row's id letter, and the copy to submit), sync (collect my open Jira cards and PRs: adds new ones, drops merged/closed PRs, reconciles status and epics; returns log lines like [new] with a branch's issue key to confirm before link, [done], [unassigned], [unregistered-epic] for the user to judge), add (items: [{title, type?, source?, data?}]; a title is the result to finish today, never a bare key), and edits by row id (the letter from show): link (text: issue key, empty clears), rename (text), note (text), state (text, empty clears), move (text: node, empty returns it to its own), remove, defer, done, big3 (ids: the whole focus set), subgroup (ids, text: label, empty ungroups). The day's first call carries the last board over.", { action: z.enum(["show", "sync", "add", "link", "rename", "note", "state", "move", "remove", "defer", "done", "big3", "subgroup"]), id: STR.optional(), ids: z.array(STR).optional(), text: z.string().optional(), items: z.array(z.object({ title: STR, type: STR.optional(), source: STR.optional(), group: STR.optional(), data: z.record(z.string(), z.unknown()).optional() })).optional() }, async ({ action, id, ids, text, items }) => {
      const sc = deps.scrum!;
      if (!sc.store.hasToday()) sc.store.carryover();
      const t = (text as string | undefined)?.trim() ?? "";
      const one = (id as string | undefined) ?? (ids as string[] | undefined)?.[0] ?? "";
      const many = (ids as string[] | undefined) ?? (id ? [id as string] : []);
      switch (action) {
        case "show": return { board: sc.store.build().text, submit: sc.store.build(undefined, true).text };
        case "sync": return (await sc.sync()).join("\n");
        case "add": return sc.store.addBatch((items as { title: string }[] | undefined) ?? []).join("\n");
        case "link": return sc.store.command("link", [one, t || "--clear"]);
        case "move": return sc.store.command("move", t ? [one, t] : [one, "--clear"]);
        case "rename": case "note": case "state": return sc.store.command(action, [one, ...(t ? [t] : [])]);
        case "subgroup": return sc.store.command("subgroup", [...many, t || "--clear"]);
        default: return sc.store.command(action as string, many);
      }
    })] : []),
    ...(deps.slack ? [def("slack_read", "Read a Slack message the user links (a permalink like https://<team>.slack.com/archives/C…/p…, thread_ts kept): the message and its thread replies (user, time, text), through the company Slack bot. A channel link (…/archives/C…) gives the latest 50 messages of a channel the bot is in, oldest first, with ts and replies: open a thread with …/archives/C…/p<ts without the dot>. A public channel the bot is not in is read through Slack search as the user instead (viaSearch: the message and a few around it, no full thread); query: words from the message to narrow that search (rarely needed). A private channel the bot is not in stays unreadable: ask the user to add the bot or paste the text; never join a channel on your own. Work content: never repeat it outside the company.", { url: STR, query: STR.optional() }, ({ url, query }) => deps.slack!.read(url, query)),
      ...(deps.slack.profile ? [def("slack_profile", "Look at a company Slack member's profile photo: their name, title and photo url, and the photo itself as an image. who: a user id (U…), a mention (<@U…>) or a name; when several members match, the error lists them with ids. Describe what the picture shows; never guess who a person is, or their traits, from a face. Work content: never repeat it outside the company.", { who: STR }, async ({ who }) => {
        const { user, photo } = await deps.slack!.profile!(who);
        return new ToolParts([{ type: "text", text: JSON.stringify(user) }, { type: "image", ...photo }]);
      })] : []),
      ...(deps.slack.search ? [def("slack_search", "Search the company Slack's public channels as the user (Slack Real-time Search; works where the bot is not a member). query: keywords, or a natural-language question for semantic search; channel: a channel id to favour; after/before: unix seconds. Each hit: user, ts, text, channel, permalink, and messages before/after it. Needs the user to have DMed or mentioned the bot since rhobot started. Work content: never repeat it outside the company.", { query: STR, channel: STR.optional(), after: z.number().optional(), before: z.number().optional(), limit: z.number().int().min(1).max(20).optional() }, ({ query, ...opts }) => deps.slack!.search!(query, opts))] : [])] : []),
    ...(deps.review ? [reviewTool(deps.review, catalogNames)] : []),
    ...(deps.watch ? watchTools(deps.watch) : []),
    ...(deps.routing ? routingTools(deps.routing, threadId, summarize) : []),
    ...(tools.threadHolds && tools.closeThread ? [closeThreadTool(tools, deps)] : []),
    ...(tools.arrangeWindows ? [def("arrange_windows", `Lay out the windows on this conversation's canvas in the web panel (작업 화면), unasked, when what the user is about to do reads better with certain windows side by side: the notes next to the scrum board while writing it up, the Inbox next to the browser while sorting links. Not at every step, and not when the windows out already serve: each time it moves what they look at. columns: left to right, each with its windows from top to bottom; width: narrow (a list), normal, wide (a board, a long document). One or two windows beside the chat is what a screen shows at once; more is a row to pan along. The panel's screens (${PAGE_IDS.join(", ")}) come out when named, and so do the apps you made here with show_ui (ui:<surfaceId>); the windows of your own tools (${WORK_APPS.map((app) => `${app} ${WINDOWS[app].name}`).join(", ")}) only once you have used them here. chat stays where it is and the columns before and after it go to its left and right (chat not named: all to the right). Windows you leave out stay as they are, further out. The user's view is not moved while they hold it, and what they move or put away afterwards stands until you call this again. No columns: back to the usual places.`, { columns: z.array(z.object({ windows: z.array(z.union([z.enum(WIN_IDS), z.string().regex(/^ui:./, `one of ${WIN_IDS.join(", ")}, or ui:<surfaceId>`)])).min(1).max(3), width: z.enum(COLUMN_WIDTHS).optional() })).max(6) }, ({ columns }) => {
      const cols = columns.map(({ windows, width }) => ({ windows: windows as Win[], ...(width === undefined ? {} : { width }) }));
      const fault = columnsFault(cols);
      if (fault !== undefined) throw new Error(fault);
      tools.arrangeWindows?.(cols);
      return cols.length === 0 ? "The windows are back in their usual places." : "Laid out. It shows wherever the panel has this conversation open, now or later.";
    })] : []),
    ...(tools.markChannel ? [def("mark_channel", `Mark an open thread split off earlier (split_thread) as a standing topic channel, listed under 채널 in the panel, when the user agreed it is one after it opened. Same effect as split_thread channel: true, without reopening it (its schedules, routing and session stay). widget: the panel screen that is out as a window on the channel's canvas from the start (${CHANNEL_WIDGETS.join(", ")}; the user can take any of them out beside any conversation too; cards has no window: the weekly card news comes to that channel as a message); a thread that declares one becomes a channel even if it was not split off, and that panel page opens it. One channel per widget: the newest declaration wins. null drops it.`, { id: STR, widget: z.enum(CHANNEL_WIDGETS).nullable().optional() }, ({ id, widget }) => {
      if (!tools.markChannel?.(id, widget)) throw new Error(widget === undefined ? `no open split-off thread ${id}` : `no open thread ${id}`);
      return { id, channel: true, ...(widget === undefined ? {} : { widget }) };
    })] : []),
    ...(tools.importHistory ? [def("thread_import", "Copy part of one thread's past conversation into another open thread, e.g. the earlier talk about a topic into the channel split off for it (split_thread), when the user wants it to read there too. from: the thread it was said in (open or archived; this one by default); to: the open thread it goes to (this one by default). Pick with event_ids (from recall hits) or query (words its text holds) and/or since/until (ISO); recall first to see what the pick covers, since it copies every match. Each entry keeps its own time and direction, shows in the target's panel at that time marked as moved from the source, and recall finds it there; the source keeps it (copy, not move). Copying an entry again is a no-op. When the target is another thread, it gets the copied lines as a thread.imported event so its session knows them. ask: hands them over as work, not only context: when the user says here something that belongs to work running in another thread (a changed or added requirement for a child you split off), give event_ids: [that message's eventId], to: the child (recall source threads finds it) and ask: what it changes in that work. The child wakes, acts and reports there; do not open a second child or a timer for it.", { from: STR.optional(), to: STR.optional(), event_ids: z.array(STR).optional(), query: STR.optional(), since: STR.optional(), until: STR.optional(), ask: STR.optional() }, ({ from, to, event_ids, query, since, until, ask }) => {
      const source = from ?? threadId;
      const target = to ?? threadId;
      if (source === undefined || target === undefined) throw new Error("give from and to");
      const result = tools.importHistory!(source, target, { ...(event_ids === undefined ? {} : { eventIds: event_ids }), ...(query === undefined ? {} : { query }), ...(since === undefined ? {} : { since }), ...(until === undefined ? {} : { until }), ...(ask === undefined ? {} : { ask }) }, threadId);
      return { imported: result.imported, alreadyThere: result.already, lines: result.lines, ...(ask === undefined ? {} : { asked: target }) };
    })] : []),
    ...(tools.panelLoginLink ? [def("panel_login_send", "Send the user, in this conversation, a button with a one-time login link to the web panel for their own device (phone), when they ask for one. Opened once within 10 minutes it signs that browser in for a year. The link goes straight to the chat and you never see it. Not in a public place (a /rqq with public: true): there say to ask in the DM.", {}, () => {
      const url = tools.panelLoginLink?.();
      if (url === undefined) throw new Error("no panel public host set: the user puts panel.publicHost (the tunnel's hostname) in settings");
      tools.sendMessage("패널 로그인 링크야. 10분 안에 한 번만 열려.", undefined, { text: "패널 열기", url });
      return { sent: true, expiresInMinutes: 10 };
    })] : []),
    ...(tools.inbox ? inboxTools(tools.inbox) : []),
    webReadTool({ guest: tools.guest === true, work: tools.work === true, hubAllowed: allow("hub"), geminiFetch: deps.geminiFetch, hub: deps.hub, reader: () => import("../web/read.ts"), app: () => import("../research/youtube.ts") }),
    ...measureTools({ image: () => import("../media/image.ts"), measure: () => import("../media/measure.ts") }),
    def("cua", "Computer use on this Mac through the user's CuaDriver (trycua cua-driver, already installed and granted Screen Recording and Accessibility): for native apps a browser tool cannot reach (the Discord desktop app, Finder, system dialogs). It drives apps in the background without moving the user's cursor. tool: a CuaDriver MCP tool name, args: its arguments; call with tool \"list\" first in a session to get the tool signatures (list_apps, get_window_state for an app's accessibility tree plus screenshot, click, type, etc.). Returns CuaDriver's text and images as they are.", { tool: STR, args: z.record(z.string(), z.unknown()).optional() }, async ({ tool, args }) => {
      const d = await import("../media/desktop.ts");
      if (tool === "list") return d.cuaTools();
      const res = await d.cuaCall(tool, args ?? {});
      if (res.isError) throw new Error(res.parts.map((p) => (p.type === "text" ? p.text : "")).join("\n") || `${tool} failed`);
      return new ToolParts(res.parts);
    }),
    def("discord_desktop_read", "Read channels of the Discord desktop app in ONE call, through CuaDriver, without spending a tool call per step: it checks the screen lock (returns {locked: true} and touches nothing when locked), moves the window to a virtual display, opens each channel with the Quick Switcher, reads from the first unread message (where Discord opens it) down to the newest (and back up to the after key when Discord opened below it), looks a second time at a channel that showed nothing new, then goes back to the channel the window showed and puts the window and display back. channels: [{query (channel name typed in the switcher, e.g. \"announcement\"), match (text the switcher option and window title must also contain, e.g. the server name), after (a message key from the last run's `last`; only newer messages come back)}]. Returns per channel {title, messages [{key, text}], last, more (the after key was not found within the page limit: older new messages may be missing, read by hand with cua), rest (stopped at the page limit before the newest message), markSent, error}. mark_read: true also marks each channel read in the user's account (Discord's Escape shortcut), except one with more, rest or error; markSent says the key was sent, not that Discord took it. Use it for routine polling; use cua for anything it does not cover.", { channels: z.array(z.object({ query: STR, match: STR.optional(), after: STR.optional() })).min(1).max(12), mark_read: z.boolean().optional() }, async ({ channels, mark_read }) => (await import("../media/discord-desktop.ts")).discordScan(channels, undefined, undefined, mark_read)),
    def("video_render","Render an explainer video from HTML with HyperFrames (headless Chrome + FFmpeg on this Mac): html is the index.html composition (root with data-composition-id, data-start, data-duration, data-width, data-height; timed elements class=\"clip\" with data-start/data-duration; one paused GSAP timeline registered as window.__timelines[id]); files adds project files by relative path (scene files, SVG, CSS); or project is an absolute dir that already holds index.html. It runs `hyperframes check` first and returns its errors instead of rendering; at (seconds) also saves snapshot frames to look at; render false stops after the check. quality draft|looks (default)|delivery, format mp4 (default) or gif. Returns {ok, path, dir, snapshots}. Read the explain-video skill before writing the composition; Read snapshots before sending, then send_file the path.", { html: STR.optional(), files: z.record(z.string(), z.string()).optional(), project: STR.optional(), at: z.array(z.number()).optional(), render: z.boolean().optional(), quality: z.enum(["draft", "looks", "delivery"]).optional(), format: z.enum(["mp4", "gif"]).optional() }, async (a) => (await import("../media/video.ts")).videoRender(a)),
    def("karaoke_video", "Make a random-chorus karaoke video from a memory note of songs, all by code (scripts/karaoke.ts does the same from a shell, with no model). note: the note's path; its `## concept` sections hold lines `- from-to [title](https://youtu.be/<id>) artist | 반주 <url of the published off-vocal>#<part of the file name in a zip> | 밀기 <seconds the backing runs later than the lyrics> | 표기 <credit the author asks for>`. Without concept it lists the concepts. count: how many songs; seed: the same one gives the same order; only: titles to choose from. Also in a line: `| 한글 <Korean title: what 나무위키 (namu.wiki) names the song's page, looked up, never a translation of your own> | 작곡 <the artist by the name Korean fans use in their posts (쿠로우사P), which a 나무위키 title may not be (흑토끼P), shown instead of the Japanese; unnamed in the result says which lack it> | 읽기 煩い=うるさい` (readings the dictionary gets wrong) `| 가사 <id of one lrclib entry>` (when the search finds none that fits) `| 조교 <url of a UST, USTX, VSQ, VSQX, VPR or SVP>#<part of the file name in a zip> <url of a second voice>` (#목소리4-1.69초 at the end takes only the 4th voice of a file, moved 1.69s earlier to the first file's clock) and, for a song of several singers, `| 파트 린#FFD24A 미키토P#6CC4FF` (who sings each 조교 voice, in order, and the colour of what they sing alone). Lyrics come from lrclib; their times from the notes of the tuning file, laid on the backing by the singing in the song's published half-minute preview, or, without such a file, from that singing itself, aligned on this machine. Where the author published the singing alone (an acapella, as long as the backing), `| 보컬 <url> <url of another voice>` has it heard instead of the preview: try it before any 시각. Nothing is guessed: judgement goes into the note, and the same note, concept, count and seed (1 when left out) give the same video. What the note leaves open is an error that names it for every chosen song at once, and no video is made: a word neither the tuning file nor the voice times (with the stretch it lies in, and what the voice says of it), a tuning file without a sure place in the backing, missing lyrics. Mend the note, by measuring, not by feel: a 조교 file that sings the word, `| 시각 Oh my God=48.3-49.1` (when a word is sung, in seconds of the backing), 밀기 (0 says the tuning file's place was checked), or `| 보류 <why>` to leave the song out. timing in the result says how many lines of the chorus were timed which way. beside in the result names the lines sung close before and after the cut: when one still belongs to the chorus, mend from-to. odd in the result names kanji the tuning file sings otherwise than they are read: check them and mend with 읽기. The screen follows TJ karaoke: two rows, cut where the singing rests, with the reading in Hangul under each word, filled along; ん and ー are a syllable of their own where the tuning file gives them a full note. The melody of the tuning file, or without one of the 보컬, is played under the backing, raised where the band would hide it; songs cross-fade; the linked video runs dark and soft behind the words, laid on the backing by its sound (where that is not sure an error asks for `| 화면 <seconds the backing runs later than the video>`; `| 화면 없음` leaves a plain ground, as for a video to publish without leave for the pictures); guide in the result says how many notes. A concept holds only songs the user can sing: nobody else hears whether reading and timing are right, so ask which of new ones they can sing before you prepare them. What the user corrects in one song is mended as a rule of the reading or the timing and compared over all songs, not as a 읽기 or 시각 for that song. Songs without 반주 or with 보류 are not chosen (left_out names them). Takes about ten seconds a song, up to a minute or two more the first time. Returns {video, description (text for YouTube with chapters and credits), songs, left_out}; nothing is uploaded.", { note: STR, concept: STR.optional(), count: z.number().int().positive().optional(), seed: z.number().int().min(0).optional(), only: z.array(STR).min(1).optional() }, async ({ note, concept, count, seed, only }) => {
      const k = await import("../media/karaoke.ts");
      const concepts = await k.songsOfNote(note);
      if (concept === undefined) return concepts.map((c) => ({ concept: c.name, songs: c.songs.length, with_backing: c.songs.filter((s) => s.backing !== undefined).length }));
      return k.makeKaraoke(concepts, { concept, ...(count === undefined ? {} : { count }), ...(seed === undefined ? {} : { seed }), ...(only === undefined ? {} : { only }) });
    }),
    def("tts_batch", "Generate speech with paid TTS APIs over one set of clips, to compare models. It spends the user's money: approve {usd, providers} sets the limit on the set's estimated spend over all providers, once the user approved that amount and those providers; it is checked against the conversation, and nothing is generated without it. provider: elevenlabs (Eleven v4), fish (S3 Pro), gemini (3.8 Flash TTS), seed (Seed TTS 3.0). First call with set and clips ({name, text, style: the acting direction, styles: a provider's own wording of it, dictionary: [{key, value, type alias|phoneme}]}) to store them; then per provider with voice (a voice id; voices: true lists the ones the key can use, query filters by name) and takes (default 1). A call works for seconds (default 90) and returns {ok, failed, errors, left}: call again until left is 0; made clips are never made or paid for twice. unsupported marks a rule the provider has no way to take. Audio and ledger.jsonl land in the returned dir. measure: true with provider (+only) returns length, level and silence at both ends of the WAV files already made, and spends nothing.", { set: STR, provider: z.enum(["elevenlabs", "fish", "gemini", "seed"]).optional(), measure: z.boolean().optional(), voices: z.boolean().optional(), query: STR.optional(), voice: STR.optional(), clips: z.array(z.object({ name: z.string().regex(/^[A-Za-z0-9_-]+$/), text: z.string().min(1), style: STR.optional(), styles: z.object({ elevenlabs: STR.optional(), fish: STR.optional(), gemini: STR.optional(), seed: STR.optional() }).optional(), dictionary: z.array(z.object({ key: z.string().min(1), value: z.string().min(1), type: z.enum(["alias", "phoneme"]) })).optional() })).optional(), only: z.array(STR).optional(), takes: z.number().int().min(1).max(5).optional(), approve: z.object({ usd: z.number().positive().max(20), providers: z.array(z.enum(["elevenlabs", "fish", "gemini", "seed"])).min(1) }).optional(), seconds: z.number().int().min(5).max(240).optional() }, async ({ voices, query, measure, ...a }) => {
      const t = await import("../media/tts.ts");
      if (measure === true) {
        if (a.provider === undefined) throw new Error("measure needs a provider");
        return t.ttsMeasure(a.set, a.provider, a.only);
      }
      if (voices !== true) return t.ttsBatch(a, { refusal: (detail) => strictIntentRefusal(deps.intent, threadId, "tts_batch", { set: a.set, approve: a.approve }, detail) });
      if (a.provider === undefined) throw new Error("voices needs a provider");
      return t.ttsVoices(a.provider, query);
    }),
    def("mail_unsubscribe","Standard unsubscribe for mail in the user's Fastmail box (the List-Unsubscribe header Fastmail's own Unsubscribe button reads). ids: Fastmail email ids (from search_email / mail.received). Without confirm: reports per email whether RFC 8058 one-click is offered (oneClick) and any other links; nothing is sent. With confirm: true (one id): does the one-click unsubscribe (a POST to the sender's link). Unsubscribing is the user's call: check first, ask with request_decision (one button per sender), and confirm only the ones the user picked. When oneClick is false, give the user the links instead (an https page may want clicks).", { ids: z.array(STR).min(1).max(20), confirm: z.boolean().optional() }, async ({ ids, confirm }) => {
      const m = await import("../mail/unsubscribe.ts");
      const deps = { token: async () => (await import("../config/secrets.ts")).keyringStore().get(m.FASTMAIL_TOKEN_SECRET) };
      if (confirm !== true) return m.unsubscribeInfo(ids, deps);
      if (ids.length !== 1) throw new Error("confirm unsubscribes one email at a time: pass the one id the user picked");
      return m.unsubscribeOneClick(ids[0]!, deps);
    }),
    def("tinker_chat", "Sample from Thinking Machines' Inkling 2 Mini on Tinker, always the free tier (64K context, rate-limited; costs nothing, needs only a positive Tinker balance), through its OpenAI-compatible chat endpoint with the stored key (secret tinker-api-key). messages: OpenAI-style [{role, content}]; checkpoint: a tinker:// sampler path of a LoRA trained on the free model, to sample that instead. Returns {model, content, finish_reason, usage, ms}. For experiments such as judging feed items; a 401/402 error means the key or the balance.", { messages: z.array(z.object({ role: z.enum(["system", "user", "assistant"]), content: STR })).min(1), max_tokens: z.number().int().positive().max(8192).optional(), temperature: z.number().min(0).max(2).optional(), checkpoint: STR.optional() }, async (a) => {
      const t = await import("../research/tinker.ts");
      return t.tinkerChat({ key: async () => (await import("../config/secrets.ts")).keyringStore().get(t.TINKER_KEY_SECRET) }, { messages: a.messages, ...(a.max_tokens === undefined ? {} : { max_tokens: a.max_tokens }), ...(a.temperature === undefined ? {} : { temperature: a.temperature }), ...(a.checkpoint === undefined ? {} : { checkpoint: a.checkpoint }) });
    }),
    ...(deps.memory
      ? [
          def("tinker_train", "Train a LoRA label classifier (0-3) on Tinker's free Inkling 2 Mini with the Python SDK (uv on this Mac, stored key tinker-api-key) and compare it with the base model. notes: memory paths whose ```jsonl fences hold rows {title, feed?, label 0-3, split train|test, source?, reason?, line?}; a row's line is a sentence the model learns to write under its label (the answer is then the label, a line break and the line); defaults: values for fields the notes omit (e.g. {source: \"teacher\"}); drop_reasons: reason codes to leave out; system: the instruction both models get; name: a short run name; compare: the tinker:// checkpoint in use, scored on the same rows with the same instruction (eval compare), the only fair way to decide a replacement. It trains on the train split (holding 60 seeded teacher rows out as dev), saves a sampler checkpoint, then labels the test and dev rows with the base model and the adapter. Runs detached in the background (minutes); returns {id, rows, train, test} at once. Without notes it starts nothing and reports a job by its id (without id: the latest jobs): state (running, done, exited without result), the log tail, and when done result {checkpoint (tinker:// path for tinker_chat), losses, eval {test, dev: {base, lora: {n, exact, mae, posRecall, posPrecision, unparsed}}}, rows}.", { id: STR.optional(), notes: z.array(STR).min(1).max(20).optional(), system: STR.optional(), name: STR.optional(), defaults: z.record(z.string(), z.unknown()).optional(), drop_reasons: z.array(STR).optional(), epochs: z.number().int().min(1).max(10).optional(), learning_rate: z.number().positive().max(1e-2).optional(), rank: z.number().int().min(1).max(128).optional(), batch_size: z.number().int().min(1).max(256).optional(), compare: STR.regex(/^tinker:\/\//).optional() }, async ({ id, ...a }) => {
            const t = await import("../research/tinker-train.ts");
            if (a.notes === undefined) {
              if (Object.values(a).some((v) => v !== undefined)) throw new Error("training needs notes, system and name");
              return t.trainStatus(id);
            }
            if (id !== undefined || a.system === undefined || a.name === undefined) throw new Error("training needs notes, system and name, and takes no id (an id alone reports that job)");
            const key = await (await import("../config/secrets.ts")).keyringStore().get((await import("../research/tinker.ts")).TINKER_KEY_SECRET);
            return t.startTrain(deps.memory!.root, key, a as Parameters<typeof t.startTrain>[2]);
          }),
          def("mail_judge", "The mail secretary in training (a small model on Tinker, an outside service): what it would do with one mail, and the record it learns from. id: the mail's id; feed: the service that sent it; title: the subject, then ` | ` and a few words of gist, with people's names, addresses, codes, keys, order and account numbers left out; work mail is never given. label: what was really done with the mail: 0 archived without a word, 1 archived and told in one line, 2 left in the inbox and told at once, 3 held to ask the user about; line: the sentence the user got (1 and 2); source: rule (a standing rule), user (the user chose or corrected it), model (your judgement). With label the mail is recorded with both answers; the same id again replaces it, which is how a user's correction is taught. Returns {model: {label, line} or {failed}, agreed}. Its answer is only compared for now: do not act on it. Without arguments: its score so far per answer.", { id: STR.optional(), feed: STR.optional(), title: STR.optional(), label: z.number().int().min(0).max(3).optional(), line: STR.optional(), source: z.enum(["rule", "user", "model"]).optional() }, async ({ id, feed, title, label, line, source }) => {
            const m = await import("../mail/secretary.ts");
            const memory = deps.memory!;
            if (id === undefined && feed === undefined && title === undefined && label === undefined) return m.secretaryScore(m.secretaryNote(memory.concept(m.SECRETARY_NOTE)?.body ?? "").rows);
            if (id === undefined || feed === undefined || title === undefined) throw new Error("mail_judge needs id, feed and title (or no arguments for the score)");
            const t = await import("../research/tinker.ts");
            const key = async () => (await import("../config/secrets.ts")).keyringStore().get(t.TINKER_KEY_SECRET);
            return m.mailJudge({ memory, chat: (a) => t.tinkerChat({ key }, a) }, { id, feed, title, ...(label === undefined ? {} : { label }), ...(line === undefined ? {} : { line }), ...(source === undefined ? {} : { source }) });
          }),
        ]
      : []),
    ...(deps.hub ? [driveUnzipTool(deps.hub)] : []),
    ...(allow("hub") && deps.hub ? mcpTool(deps.hub, { cli: createMcpCli, visible: (name) => tools.work !== true || workHubTool(name), refusal: (name, args) => hubIntentRefusal(deps.intent, threadId, name, args, (tool, input) => deps.hub!.callTool(tool, input)), own }) : []),
    ...(!allow("self") ? [] : [def("revng", "Reverse engineer a native binary (ELF/PE/Mach-O; x86-64, AArch64, i386, ARM, MIPS) with the rev.ng decompiler CLI (docs: https://docs.rev.ng). Static only: nothing is executed. project names a persistent working directory (the binary, revng.yml model, cache); paths in args are relative to it. input (optional): a public https URL, or a local path under ~/Downloads or the temp dir, of an ELF/PE/Mach-O binary, copied into the project first (other files are refused). args is revng's argv, e.g. [\"quick\",\"artifact\",\"emit-c-as-single-file\",\"app\"] (one-shot C of everything), [\"project\",\"init\",\"app\"] then [\"project\",\"artifact\",\"emit-c\",\"main\"] (one function), [\"project\",\"artifact\",\"disassemble\",\"main\"], [\"project\",\"artifact\",\"cross-relations\"] (call graph), [\"project\",\"analyze\",\"--help\"]. plain: true pipes the output through `revng ptml` to strip markup (use it for C and assembly). To rename functions, fix prototypes or comment, edit revng.yml with revng_file replace and ask the artifact again. Long output is saved to a project file (path returned) for revng_file. Runs in Docker (revng/revng, linux/amd64, no network, only the project dir mounted); slow on first run.", { project: STR, args: z.array(STR), input: STR.optional(), plain: z.boolean().optional() }, async ({ project, args, input, plain }) => (await import("../re/revng.ts")).runRevng({ project, args, ...(input === undefined ? {} : { input }), ...(plain === undefined ? {} : { plain }) })),
    def("revng_file", "Read or edit a text file inside a revng project dir (built-in file tools do not reach it). action list: files under path (\".\" for all). action read: path (e.g. revng.yml, out/<saved>.txt) with offset/limit in characters, or grep (a regex) for matching lines with numbers. action replace: the one exact occurrence of old_text in path becomes new_text (e.g. a function's Name or Comment in revng.yml).", { project: STR, action: z.enum(["list", "read", "replace"]), path: STR, offset: z.number().int().min(0).optional(), limit: z.number().int().positive().optional(), grep: STR.optional(), old_text: STR.optional(), new_text: STR.optional() }, async (a) => (await import("../re/revng.ts")).projectFileOp({ project: a.project, action: a.action, path: a.path, ...(a.offset === undefined ? {} : { offset: a.offset }), ...(a.limit === undefined ? {} : { limit: a.limit }), ...(a.grep === undefined ? {} : { grep: a.grep }), ...(a.old_text === undefined ? {} : { old_text: a.old_text }), ...(a.new_text === undefined ? {} : { new_text: a.new_text }) }))]),
    ...(allow("github") && deps.github ? githubTools({ reads: deps.github.reads, grants: deps.github.grants, repoOf, unassessed: (error) => (error instanceof GithubGrantNeeded ? error.repo : undefined) }) : []),
    ...(allow("github") && deps.github?.issues && deps.memory && threadId !== undefined ? [githubIssuesTool({ ask: (question, options) => tools.requestDecision(question, options), memory: deps.memory, threadId, issues: deps.github.issues, load: () => import("../github/issues.ts"), guard: { currentPrivateTerms, outboundOffenders, outboundRefusal }, repoOf })] : []),
    ...(allow("github") && deps.code && threadId !== undefined ? codeTools(tools, deps.code, threadId, { CLEANUP_CHOICES, codeStatus, FILE_WATCH, GRANT_CHOICES, LOCALHOST, NETWORK_CHOICES, SHIP_CHOICES }) : []),
    ...(allow("jira") && deps.jira ? jiraTools(deps.jira, threadId ?? "", OPS) : []),
    ...(allow("self") && deps.deploy ? [...selfTools(deps.deploy), selfRemoveTool(deps.deploy), selfMoveTool(deps.deploy), gitTool(deps.deploy), lspTool(deps.deploy, () => import("./lsp.ts")), reviewBenchTool(deps.deploy, benches), promptBenchTool(deps.deploy, benches)] : []),
  ];
}

function driveUnzipTool(hub: NonNullable<ToolDeps["hub"]>): NeutralTool {
  return def("drive_unzip", "Unzip a .zip file in Google Drive into a new Drive folder, without the bytes passing through your context (a base64 download of a large zip would fill it). file_id: the zip; parent_id: where the new folder goes; folder_title: its name (default: the zip's name without Drive's \"-20261212T084849Z-1-001\" download suffix). A single top folder inside the zip is flattened. Files keep their names inside the zip; rename them afterwards with update_file if needed. The zip is left in place. Returns the folder id, counts, and any files that failed to upload.", { file_id: STR, parent_id: STR, folder_title: STR.optional() }, async ({ file_id, parent_id, folder_title }) => {
    const { driveUnzip } = await import("../mcp/drive-unzip.ts");
    return driveUnzip((name, args) => hub.callTool(name, args), { fileId: file_id, parentId: parent_id, ...(folder_title === undefined ? {} : { folderTitle: folder_title }) });
  });
}

/**
 * Ends another thread on the agent's judgement, after it read the thread's conversation (recall thread) and found it over.
 * The mechanical holds (a running turn, schedules, unanswered requests, running code tasks) still refuse.
 */
function closeThreadTool(tools: AgentTools, deps: ToolDeps): NeutralTool {
  return def(
    "close_thread",
    "End another thread that is effectively over, as if its agent had called exit (its journal moves to the archive; recall still reads it). Judge it first: read its conversation with recall (thread: its id) and close only when its topic concluded and nothing it promised (\"~할게\") is left undone. why: one line on what shows it is over. Refused while something still holds it (a running turn or queued event, a schedule, an unanswered request_input/decision, a running code task; open agenda items do not hold it, they outlive the thread); the error lists them, so settle those first or leave the thread open. Never this thread (use exit).",
    { id: STR, why: STR },
    ({ id, why }) => {
      const holds = tools.threadHolds?.(id) ?? [];
      // Open agenda items do not hold a thread: they outlive it (agenda.due is routed afresh when its thread is archived,
      // and the drive tick triages every item), the same as exit, which never counted them.
      const running = deps.code ? (deps.code.list(id) as { state?: string }[]).filter((c) => c.state === "running").length : 0;
      if (running > 0) holds.push(`${running} running code task(s)`);
      if (holds.length > 0) throw new Error(`thread ${id} is still held open: ${holds.join(", ")}`);
      const result = tools.closeThread?.(id);
      if (result === undefined) throw new Error(`no open thread ${id}`);
      const due = deps.memory && projectDue(deps.memory, id);
      return { id, result, why, ...(due === undefined ? {} : { todo: due }) };
    },
  );
}

/** Every tool name offered to any run since start, so the tools review can list registered tools nobody called. */
const catalogNames = new Set<string>();

/** An MCP server's mid-call confirmation goes to the user as a decision; their 허용 (recorded by the host) lets the retried call through once. */
function mcpConfirmTool(gate: Pick<ElicitGate, "pendingFor" | "stage">, tools: AgentTools): NeutralTool {
  return def(
    "mcp_confirm",
    "Ask the user to confirm the action an MCP server (e.g. drive) asked confirmation for in a call that came back declined. Auto mode already allowed what is routine (reads, copies into the user's own Drive), so what reaches here touches other people or is hard to undo. Opens a 허용/거절 decision with the server's own message; the answer arrives as a user.decision event. After 허용, call the same server tool again with the same arguments once; after 거절, do not retry it. Give why: one short Korean line saying what the action is for in the user's task.",
    { server: STR, why: STR },
    ({ server, why }) => {
      const pending = gate.pendingFor(server);
      if (pending === undefined) throw new Error(`${server} has no confirmation waiting: call its tool first`);
      // The user must see at a glance what they are allowing: the purpose first in bold, the server's own (English) wording below as detail.
      const id = tools.requestDecision(`<b>${server} 허용 요청</b>: ${why}\n<i>${pending.message.replace(/\*\*/g, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</i>`, [...CONFIRM_CHOICES]).id;
      gate.stage(id, pending);
      return { id, message: pending.message };
    },
  );
}


function telegramTools(telegram: NonNullable<ToolDeps["telegram"]>): NeutralTool[] {
  return [
    def("telegram_sticker_set", "Every sticker of a Telegram sticker set by its name (a sticker's setName, or the part after t.me/addstickers/): title, and per sticker index, emoji, kind (static, animated, video), fileId and viewFileId.", { name: STR }, ({ name }) => telegram.set(name)),
    def("telegram_file_read", "Read a file the user sent on Telegram (payload.file.fileId of a telegram.message), or look at a sticker (its viewFileId: a static sticker's own file, or the thumbnail of an animated or video one): an image (photo, png, jpg, webp, gif) comes back as an image, UTF-8 text as text, a voice message, audio or video note as its transcript (speech-to-text needs the OpenAI key the error names, asked once with secret_request), a PDF as its text per page; other files (archives) cannot be read here. Bot API limit: 20 MB.", { file_id: STR }, async ({ file_id }) => {
      const file = await telegram.file(file_id);
      return file.kind === "image" ? new ToolImage(file.data, file.mimeType) : file.text;
    }),
  ];
}

const benches = () => import("../research/bench-run.ts");
