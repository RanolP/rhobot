// The tools of the conversation itself: pictures and blocks sent, the panel's canvas, other threads, and what the chat app asks or holds.
import { z } from "zod";
import type { CONFIRM_CHOICES, ElicitGate } from "../../mcp/elicit.ts";
import type { CHART_SHAPE, renderChart } from "../../media/chart.ts";
import type { CHANNEL_WIDGETS } from "../../orchestrator/threads.ts";
import type * as Windows from "../../panel/window-list.ts";
import type { AgentTools } from "../../threads/agent-thread.ts";
import { def, STR, type NeutralTool } from "../../threads/tool-def.ts";
import { ToolImage } from "../../threads/tool-result.ts";

type Visuals = {
  CHART_SHAPE: typeof CHART_SHAPE;
  renderChart: typeof renderChart;
  /** What is wrong with the blocks, if anything. */
  blocksRefusal(blocks: unknown): string | undefined;
  /** What a sent message's ids add to the answer. */
  idsNote(sent: unknown): string;
};

/** The visual sends a guest may use too: data in, message out, never a file path (send_file reads any file). */
export function visualTools(tools: Pick<AgentTools, "sendBlocks" | "sendFile">, { CHART_SHAPE, renderChart, blocksRefusal, idsNote }: Visuals): NeutralTool[] {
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

type CanvasTools = Pick<AgentTools, "arrangeWindows" | "importHistory" | "markChannel" | "panelLoginLink" | "sendMessage">;
type CanvasWords = { CHANNEL_WIDGETS: typeof CHANNEL_WIDGETS; windows: Pick<typeof Windows, "COLUMN_WIDTHS" | "columnsFault" | "PAGE_IDS" | "WIN_IDS" | "WINDOWS" | "WORK_APPS"> };

/** What the web panel and its channels add: the windows laid out, a channel marked, history copied, a login link. */
export function canvasTools(tools: CanvasTools, threadId: string | undefined, { CHANNEL_WIDGETS, windows: { COLUMN_WIDTHS, columnsFault, PAGE_IDS, WIN_IDS, WINDOWS, WORK_APPS } }: CanvasWords): NeutralTool[] {
  return [
    ...(tools.arrangeWindows ? [def("arrange_windows", `Lay out the windows on this conversation's canvas in the web panel (작업 화면), unasked, when what the user is about to do reads better with certain windows side by side: the notes next to the scrum board while writing it up, the Inbox next to the browser while sorting links. Not at every step, and not when the windows out already serve: each time it moves what they look at. columns: left to right, each with its windows from top to bottom; width: narrow (a list), normal, wide (a board, a long document). One or two windows beside the chat is what a screen shows at once; more is a row to pan along. The panel's screens (${PAGE_IDS.join(", ")}) come out when named, and so do the apps you made here with show_ui (ui:<surfaceId>); the windows of your own tools (${WORK_APPS.map((app) => `${app} ${WINDOWS[app].name}`).join(", ")}) only once you have used them here. chat stays where it is and the columns before and after it go to its left and right (chat not named: all to the right). Windows you leave out stay as they are, further out. The user's view is not moved while they hold it, and what they move or put away afterwards stands until you call this again. No columns: back to the usual places.`, { columns: z.array(z.object({ windows: z.array(z.union([z.enum(WIN_IDS), z.string().regex(/^ui:./, `one of ${WIN_IDS.join(", ")}, or ui:<surfaceId>`)])).min(1).max(3), width: z.enum(COLUMN_WIDTHS).optional() })).max(6) }, ({ columns }) => {
      const cols = columns.map(({ windows, width }) => ({ windows: windows as Windows.Win[], ...(width === undefined ? {} : { width }) }));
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
  ];
}

/**
 * Ends another thread on the agent's judgement, after it read the thread's conversation (recall thread) and found it over.
 * The mechanical holds (a running turn, schedules, unanswered requests, running code tasks) still refuse.
 */
export function closeThreadTool(tools: Pick<AgentTools, "closeThread" | "threadHolds">, { running: runningTasks, projectDue }: { running(thread: string): number; projectDue(thread: string): string | undefined }): NeutralTool {
  return def(
    "close_thread",
    "End another thread that is effectively over, as if its agent had called exit (its journal moves to the archive; recall still reads it). Judge it first: read its conversation with recall (thread: its id) and close only when its topic concluded and nothing it promised (\"~할게\") is left undone. why: one line on what shows it is over. Refused while something still holds it (a running turn or queued event, a schedule, an unanswered request_input/decision, a running code task; open agenda items do not hold it, they outlive the thread); the error lists them, so settle those first or leave the thread open. Never this thread (use exit).",
    { id: STR, why: STR },
    ({ id, why }) => {
      const holds = tools.threadHolds?.(id) ?? [];
      // Open agenda items do not hold a thread: they outlive it (agenda.due is routed afresh when its thread is archived,
      // and the drive tick triages every item), the same as exit, which never counted them.
      const running = runningTasks(id);
      if (running > 0) holds.push(`${running} running code task(s)`);
      if (holds.length > 0) throw new Error(`thread ${id} is still held open: ${holds.join(", ")}`);
      const result = tools.closeThread?.(id);
      if (result === undefined) throw new Error(`no open thread ${id}`);
      const due = projectDue(id);
      return { id, result, why, ...(due === undefined ? {} : { todo: due }) };
    },
  );
}

/** An MCP server's mid-call confirmation goes to the user as a decision; their 허용 (recorded by the host) lets the retried call through once. */
export function mcpConfirmTool(gate: Pick<ElicitGate, "pendingFor" | "stage">, tools: Pick<AgentTools, "requestDecision">, choices: typeof CONFIRM_CHOICES): NeutralTool {
  return def(
    "mcp_confirm",
    "Ask the user to confirm the action an MCP server (e.g. drive) asked confirmation for in a call that came back declined. Auto mode already allowed what is routine (reads, copies into the user's own Drive), so what reaches here touches other people or is hard to undo. Opens a 허용/거절 decision with the server's own message; the answer arrives as a user.decision event. After 허용, call the same server tool again with the same arguments once; after 거절, do not retry it. Give why: one short Korean line saying what the action is for in the user's task.",
    { server: STR, why: STR },
    ({ server, why }) => {
      const pending = gate.pendingFor(server);
      if (pending === undefined) throw new Error(`${server} has no confirmation waiting: call its tool first`);
      // The user must see at a glance what they are allowing: the purpose first in bold, the server's own (English) wording below as detail.
      const id = tools.requestDecision(`<b>${server} 허용 요청</b>: ${why}\n<i>${pending.message.replace(/\*\*/g, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</i>`, [...choices]).id;
      gate.stage(id, pending);
      return { id, message: pending.message };
    },
  );
}

export type TelegramHost = {
  set(name: string): Promise<unknown>;
  file(fileId: string): Promise<{ kind: "image"; data: string; mimeType: string } | { kind: "text"; text: string }>;
};

/** Reads of the Telegram stickers and files the user sends. */
export function telegramTools(telegram: TelegramHost): NeutralTool[] {
  return [
    def("telegram_sticker_set", "Every sticker of a Telegram sticker set by its name (a sticker's setName, or the part after t.me/addstickers/): title, and per sticker index, emoji, kind (static, animated, video), fileId and viewFileId.", { name: STR }, ({ name }) => telegram.set(name)),
    def("telegram_file_read", "Read a file the user sent on Telegram (payload.file.fileId of a telegram.message), or look at a sticker (its viewFileId: a static sticker's own file, or the thumbnail of an animated or video one): an image (photo, png, jpg, webp, gif) comes back as an image, UTF-8 text as text, a voice message, audio or video note as its transcript (speech-to-text needs the OpenAI key the error names, asked once with secret_request), a PDF as its text per page; other files (archives) cannot be read here. Bot API limit: 20 MB.", { file_id: STR }, async ({ file_id }) => {
      const file = await telegram.file(file_id);
      return file.kind === "image" ? new ToolImage(file.data, file.mimeType) : file.text;
    }),
  ];
}
