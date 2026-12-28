// The tools over what reaches rhobot: subscriptions, the inbox of events the router could not place, and the router's own record.
import { z } from "zod";
import type * as Recording from "../../router/recording.ts";
import type { AgentTools } from "../../threads/agent-thread.ts";
import { def, STR, type NeutralTool } from "../../threads/tool-def.ts";

/** Web page and feed subscriptions (src/sources/watch.ts). */
export type WatchHost = {
  subscribe(entry: { url: string; kind: "page" | "rss"; everyMin: number; note?: string; title?: string; group?: string }): Promise<unknown>;
  unsubscribe(url: string): boolean;
  relabel(url: string, label: { title?: string; group?: string }): boolean;
  list(): unknown;
};

/** Route record and replay (src/router/recording.ts): every router choice and dispatch, and re-running a recorded choice. */
export type RoutingHost = {
  records(): readonly Recording.RouteRecord[];
  replay(id: string, options: { times: number; instructions?: string }): Promise<Recording.ReplayResult>;
  /** Teacher labels (route_label) and the student check against them (route_eval); optional so older wirings still build. */
  label?(by: string, input: { ref: string; expected: string; why: string }): unknown;
  evaluate?(options: { instructions?: string; labels: number; regressions: number }): Promise<unknown>;
  /** Path of the routing prompt the live router runs with. */
  promptFile: string;
};

/** Subscriptions the agent manages itself: feeds and pages polled by the Watch source, apart from settings.json. */
export function watchTools(watch: WatchHost): NeutralTool[] {
  return [
    def("watch_add", "Subscribe to a blog/news feed or a web page for the user. kind rss: new posts arrive as rss.item events (an HTML page's advertised feed is found by itself); kind page: text changes arrive as watch.changed; it is fetched without JavaScript and link addresses are not compared, and the result's sees {chars, start} is the text it gets: when the part you wait for cannot be in it (only a site title), watch_remove it and use a schedule that opens the page in the browser. every_min: poll interval (default 60 for rss, 180 for page). note: why (the user's interest it serves), shown in watch_list. The first poll only records what is there, so old posts are not sent. Replaces an earlier subscription of the same url. title: what the source is in a few Korean words (e.g. \"OpenAI 공식 뉴스\"); group: a short category shared with similar sources (reuse one watch_list already shows, e.g. \"AI 소식\", \"agent 업데이트\", \"개발 도구\"); both label it in the panel's list.", { url: STR, kind: z.enum(["rss", "page"]).optional(), every_min: z.number().int().min(5).max(10_080).optional(), note: STR.optional(), title: STR.optional(), group: STR.optional() }, ({ url, kind = "rss", every_min, note, title, group }) => watch.subscribe({ url, kind, everyMin: every_min ?? (kind === "rss" ? 60 : 180), ...(note === undefined ? {} : { note }), ...(title === undefined ? {} : { title }), ...(group === undefined ? {} : { group }) })),
    def("watch_label", "Set the panel label of a watch_add subscription without re-fetching it: title (what it is, a few Korean words) and/or group (a short shared category).", { url: STR, title: STR.optional(), group: STR.optional() }, ({ url, title, group }) => (watch.relabel(url, { ...(title === undefined ? {} : { title }), ...(group === undefined ? {} : { group }) }) ? "Labelled." : "No watch_add subscription of that url.")),
    def("watch_list", "Every subscribed feed and page: the agent's own (watch_add, with note and addedAt) and settings.json's sources.watch, with the last poll and error.", {}, () => watch.list()),
    def("watch_remove", "Unsubscribe a url added with watch_add (settings.json entries stay; those the user edits).", { url: STR }, ({ url }) => (watch.unsubscribe(url) ? "Unsubscribed." : "No watch_add subscription of that url.")),
  ];
}

/** The Unspecified inbox: events the router could not place, parked until someone sends them to a thread or drops them. */
export function inboxTools(inbox: NonNullable<AgentTools["inbox"]>): NeutralTool[] {
  const brief = (payload: unknown): string => {
    const text = JSON.stringify(payload ?? null) ?? "null";
    return text.length > 600 ? `${text.slice(0, 600)}…` : text;
  };
  return [
    def(
      "inbox_list",
      "The Unspecified inbox, oldest first: events the router could not place (it did not know which thread or interface they belonged to), parked until someone handles them. Each row: id, receivedAt, type, source, threadId (the thread it was meant for, if any) and the payload (cut at 600 chars). Judge each with inbox_resolve.",
      {},
      () => inbox.list().map(({ receivedAt, event }) => ({ id: event.id, receivedAt, type: event.type, source: event.source, ...(event.threadId === undefined ? {} : { threadId: event.threadId }), payload: brief(event.payload) })),
    ),
    def(
      "inbox_resolve",
      "Handle one parked event of the Unspecified inbox. action send: deliver it to an open thread (thread: its id from recall source threads, the one whose conversation it continues) or, with new_thread, to a new thread (an event that still needs acting on but belongs to no thread). action drop: discard it (stale, a duplicate, already handled elsewhere, or a notice nobody needs). why: one line on the judgement. Also route_label a misrouted user message so the router learns.",
      { id: STR, action: z.enum(["send", "drop"]), thread: STR.optional(), new_thread: z.boolean().optional(), why: STR },
      async ({ id, action, thread, new_thread, why }) => {
        if (action === "drop") {
          inbox.drop(id);
          return { id, dropped: true, why };
        }
        if ((thread === undefined) === (new_thread !== true)) throw new Error("send needs exactly one of thread or new_thread");
        const threadId = await inbox.send(id, thread !== undefined ? { threadId: thread } : { newThread: true });
        return { id, sentTo: threadId, why };
      },
    ),
  ];
}

/**
 * Debugging the orchestrator's routing from inside: route_log lists what was placed where and why (newest first) and,
 * by id, gives one record's full recorded input; route_replay re-runs a recorded choice (with the live prompt or a candidate one).
 */
export function routingTools(routing: RoutingHost, threadId: string | undefined, summarize: typeof Recording.summarize): NeutralTool[] {
  const { label, evaluate } = routing;
  return [
    ...(label && threadId !== undefined
      ? [
          def(
            "route_label",
            "Teacher label for the router (the student): say an event this thread received was routed wrong and where it belonged. Use it the moment you see a misroute: a message that continues another thread's conversation landed here (or opened a new thread), a new topic was pushed into this thread, or a notice nobody needed reached you. ref: the eventId you received (or a choose record id from route_log); expected: one of the option labels the router saw (e.g. thread:<id>, 새 스레드, Null; route_log with the record's id lists them), or any of these three forms when a code rule placed the event without the router (a message to the main conversation); why: one line on the clue the router missed. Labels feed route_eval and the router-distill skill.",
            { ref: STR, expected: STR, why: STR },
            (a) => label(threadId, { ref: a.ref, expected: a.expected, why: a.why }),
          ),
        ]
      : []),
    ...(evaluate
      ? [
          def(
            "route_eval",
            "Check a routing prompt against the teacher labels: every labeled choice (latest labels first, up to labels, default 10) should now give the expected destination (fixed), and recent unlabeled choices (up to regressions, default 10) should keep their recorded choice (kept). instructions: a candidate routing prompt; without it the live prompt. One real model call per case. Use it before deploying a routing-prompt change: fixed must rise and kept must not fall.",
            { instructions: STR.optional(), labels: z.number().int().min(0).max(20).optional(), regressions: z.number().int().min(0).max(20).optional() },
            ({ instructions, labels = 10, regressions = 10 }) => evaluate({ labels, regressions, ...(instructions === undefined ? {} : { instructions }) }),
          ),
        ]
      : []),
    def(
      "route_log",
      `The orchestrator's route log, newest first: dispatch records (eventId, type, source, via: replay|rule|notice|target|threadId|router, destination such as thread:<id>, sink:<name>, interface:<name>, and a note when a fallback or a new thread was involved) and choose records (each router call: the state's gist, the offered option labels, the choice, the router's one-line reason, error, ms). Filter by query (words in the record's JSON, e.g. an event id, a thread id, a message text), kind, or since (ISO). id (a record's id from this list): that one record in full instead; for a choose record the exact state event and criteria (option label to description) the router saw, its answer and reason. Kept 14 days. The live routing prompt is config/routing-prompt.md of the running release (edit it in your worktree).`,
      { id: STR.optional(), query: STR.optional(), kind: z.enum(["choose", "dispatch", "label"]).optional(), since: STR.optional(), limit: z.number().int().min(1).max(200).optional() },
      ({ id, query, kind, since, limit = 30 }) => {
        if (id !== undefined) {
          const record = routing.records().find((r) => r.id === id);
          if (!record) throw new Error(`no route record ${id}: give a record's id from route_log; for an event or thread id use query`);
          return record;
        }
        const words = (query ?? "").toLowerCase().split(/\s+/).filter((w) => w !== "");
        const from = since === undefined ? undefined : Date.parse(since);
        return routing
          .records()
          .filter((r) => (kind === undefined || r.kind === kind) && (from === undefined || Date.parse(r.at) >= from))
          .filter((r) => {
            if (words.length === 0) return true;
            const text = JSON.stringify(r).toLowerCase();
            return words.every((w) => text.includes(w));
          })
          .reverse()
          .slice(0, limit)
          .map(summarize);
      },
    ),
    def(
      "route_replay",
      "Re-run a recorded router choice (a choose record id from route_log) with its recorded input, times times (default 3, max 5) to see whether the choice is stable. instructions: a candidate routing prompt to try instead of the live one; without it the live prompt runs. Same choice under the live prompt points at the prompt or the offered options (code), a different one at nondeterminism or a prompt change since. Each run is a real model call.",
      { id: STR, times: z.number().int().min(1).max(5).optional(), instructions: STR.optional() },
      ({ id, times = 3, instructions }) => routing.replay(id, { times, ...(instructions === undefined ? {} : { instructions }) }),
    ),
  ];
}
