// The sidebar's threads: what each is called, which are listed, and under which.
import type { Event } from "../orchestrator/event.ts";
import type { Dispatch } from "../threads/dispatches.ts";
import type { ScheduleRow } from "./schedules.ts";

/** What names an event in its payload, best first. */
export const TITLE_KEYS = ["title", "summary", "what", "name", "message", "reason"];

/** How long a finished dispatch stays in the thread list after it ends. */
export const DISPATCH_LINGER_MS = 30 * 60_000;

/** How long a temporary topic (a split-off thread that is not a standing channel, or a Slack mention's thread) stays under its chat in the sidebar after it last moved. */
export const TOPIC_LINGER_MS = 72 * 3_600_000;
/** The same for one that has ended: it shows dimmed this long after its end (a split with a message still unread: TOPIC_LINGER_MS, so its result is not lost). */
export const ENDED_TOPIC_LINGER_MS = 3_600_000;
/** A thread split off for one job, not a standing channel: it ends when the job is done. */
export const isTopic = (t: { causeType?: string; channel?: boolean }): boolean => t.causeType === "thread.split" && t.channel !== true;

/**
 * kind dispatch: a 파견 (delegate_task fork), not a thread of its own; it stays under its parent while the parent shows.
 * temp: a temporary topic to list under its chat now. Hiding is only this flag going away: the thread stays as it is, and moving again brings it back.
 * A Slack mention's thread (guest) is one too. Both end once their work is done and keep the flag for a while after that.
 */
type TreeNode = { id: string; title?: string; topic?: string; open: boolean; origin: { interface: string }; agent?: string; auto?: boolean; parent?: string; causeType?: string; channel?: true; temp?: true; widget?: string; kind?: "dispatch"; at: string };
type TreeRow = { node: TreeNode; depth: number };

/**
 * Threads as a caller tree: each thread under the thread whose work opened it. live holds every open thread, with an ended
 * ancestor kept (dimmed) when it has open descendants; ended holds the rest. Roots run most recent first (last activity); children run oldest first, like calls.
 */
export function threadForest(open: readonly { id: string; title?: string; topic?: string; origin: { interface: string }; agent?: string; auto?: boolean; parent?: string; causeType?: string; channel?: boolean; widget?: string; createdAt?: string; lastActivity?: string; guest?: boolean }[], ended: readonly { id: string; title?: string; origin: { interface: string }; agent?: string; parent?: string; causeType?: string; channel?: boolean; endedAt: string; guest?: boolean; unread?: boolean }[], _waiting: ReadonlyMap<string, number> = new Map(), dispatches: readonly Dispatch[] = [], now = Date.now()): { live: TreeRow[]; ended: TreeRow[] } {
  // A finished dispatch is history: it shows under its parent only for a while after it ends, then leaves the list (its page stays reachable from the parent's report).
  dispatches = dispatches.filter((d) => d.finishedAt === undefined || now - Date.parse(d.finishedAt) < DISPATCH_LINGER_MS);
  const nodes = new Map<string, TreeNode>();
  for (const t of ended) nodes.set(t.id, { id: t.id, ...(t.title === undefined ? {} : { title: t.title }), open: false, origin: t.origin, ...(t.agent === undefined ? {} : { agent: t.agent }), ...(t.parent === undefined ? {} : { parent: t.parent }), at: t.endedAt });
  for (const t of open) nodes.set(t.id, { id: t.id, ...(t.title === undefined ? {} : { title: t.title }), ...(t.topic === undefined ? {} : { topic: t.topic }), open: true, origin: t.origin, ...(t.agent === undefined ? {} : { agent: t.agent }), ...(t.auto ? { auto: true } : {}), ...(t.parent === undefined ? {} : { parent: t.parent }), ...(t.causeType === undefined ? {} : { causeType: t.causeType }), ...(t.channel === true ? { channel: true } : {}), ...(t.widget === undefined ? {} : { widget: t.widget }), at: t.lastActivity ?? t.createdAt ?? "" });
  for (const n of nodes.values()) if (n.open && isTopic(n) && n.widget === undefined && now - Date.parse(n.at) < TOPIC_LINGER_MS) n.temp = true;
  for (const t of ended) {
    const n = nodes.get(t.id);
    if (n?.open === false && isTopic(t) && now - Date.parse(t.endedAt) < (t.unread === true ? TOPIC_LINGER_MS : ENDED_TOPIC_LINGER_MS)) n.temp = true;
  }
  for (const t of [...ended, ...open]) {
    const n = nodes.get(t.id);
    if (t.guest === true && n !== undefined && now - Date.parse(n.at) < (n.open ? TOPIC_LINGER_MS : ENDED_TOPIC_LINGER_MS)) n.temp = true;
  }
  // A dispatch hangs under the thread that sent it; one whose thread is gone from the list is not shown at all.
  for (const d of dispatches) if (nodes.has(d.threadId) && !nodes.has(d.id)) nodes.set(d.id, { id: d.id, title: d.title, open: d.finishedAt === undefined, origin: { interface: "dispatch" }, parent: d.threadId, causeType: "파견", kind: "dispatch", at: d.startedAt });
  const children = new Map<string, TreeNode[]>();
  const roots: TreeNode[] = [];
  for (const n of nodes.values()) {
    // A parent outside the known set, or a cycle back to self, makes the node a root.
    if (n.parent !== undefined && n.parent !== n.id && nodes.has(n.parent)) (children.get(n.parent) ?? children.set(n.parent, []).get(n.parent) as TreeNode[]).push(n);
    else roots.push(n);
  }
  const subtree = (n: TreeNode, seen = new Set<string>()): TreeNode[] => {
    if (seen.has(n.id)) return [];
    seen.add(n.id);
    return [n, ...(children.get(n.id) ?? []).flatMap((c) => subtree(c, seen))];
  };
  const hasOpen = (n: TreeNode) => subtree(n).some((x) => x.open);
  const latest = (n: TreeNode) => subtree(n).reduce((m, x) => (x.at > m ? x.at : m), "");
  const walk = (n: TreeNode, depth: number, keep: (n: TreeNode) => boolean, out: TreeRow[], seen: Set<string>) => {
    if (seen.has(n.id) || !keep(n)) return;
    seen.add(n.id);
    out.push({ node: n, depth });
    for (const c of [...(children.get(n.id) ?? [])].sort((a, b) => a.at.localeCompare(b.at))) walk(c, depth + 1, keep, out, seen);
  };
  const order = (a: TreeNode, b: TreeNode) => latest(b).localeCompare(latest(a));
  const live: TreeRow[] = [];
  const liveSeen = new Set<string>();
  // A finished dispatch stays under its live parent, like a child thread's finished turn, instead of moving to the ended list.
  for (const r of roots.filter(hasOpen).sort(order)) walk(r, 0, (n) => hasOpen(n) || n.kind === "dispatch", live, liveSeen);
  const rest: TreeRow[] = [];
  const restSeen = new Set(liveSeen);
  // An ended thread already shown above as an ancestor is not repeated; its ended children root here under their own id.
  const endedRoots = [...nodes.values()].filter((n) => !restSeen.has(n.id) && !n.open && (n.parent === undefined || !nodes.has(n.parent) || restSeen.has(n.parent)));
  for (const r of endedRoots.sort((a, b) => latest(b).localeCompare(latest(a)))) walk(r, 0, (n) => !n.open, rest, restSeen);
  return { live, ended: rest };
}

/** The scrum session is the thread that holds the running daily scrum schedule, so the page chats with whichever thread owns it. */
export function scrumThread(schedules: readonly ScheduleRow[]): string | null {
  return schedules.find((s) => s.skill === "scrum" && s.paused !== true)?.threadId ?? null;
}

/** Whether a Slack guest thread is a conversation to list: someone spoke to the bot. The bot's own lounge turns (chatter it joined, its visit) are not, even when it spoke. */
export const guestTalk = (log: readonly { direction: "in" | "out"; event: Event }[]): boolean =>
  log.some((e) => {
    const p = e.event.payload as { chatter?: unknown; loungeNews?: unknown } | null;
    return e.direction === "in" && e.event.type === "slack.mention" && p?.chatter !== true && p?.loungeNews !== true;
  });

const decodeEntities = (s: string): string =>
  s.replace(/&(lt|gt|quot|#39|apos|amp);/g, (_, n: string) => ({ lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'", amp: "&" })[n] as string);

/** The fixed topic a thread split off as a channel was opened with (its thread.split title); the title above stays the conversation's own, shown under it. */
export function topicOf(log: { direction: "in" | "out"; event: Event; importedFrom?: string }[]): string | undefined {
  const split = log.find((e) => e.direction === "in" && e.importedFrom === undefined && e.event.type === "thread.split")?.event.payload as { title?: unknown } | undefined;
  return typeof split?.title === "string" && split.title.trim() !== "" ? split.title.trim() : undefined;
}

/** A thread's title from its journaled log: the first incoming message's text cut to one line, else the first event's type. */
export function titleOf(log: { direction: "in" | "out"; event: Event; importedFrom?: string }[]): string | undefined {
  const incoming = log.filter((e) => e.direction === "in" && e.importedFrom === undefined);
  for (const { event } of incoming) {
    const text = (event.payload as { text?: unknown } | undefined)?.text;
    // A mention of someone else stays in the text as <@id>, which names nobody in a title.
    const line = typeof text === "string" ? text.replace(/<@!?\w+>/g, "").trim().replace(/\s+/g, " ") : "";
    if (line !== "") {
      return line.length > 40 ? `${line.slice(0, 40)}…` : line;
    }
  }
  // An event-opened thread (rss.item, agenda.due...) is named by its payload's own title, not by its type, which the sidebar shows anyway.
  for (const { event } of incoming.slice(0, 1)) {
    const payload = event.payload as Record<string, unknown> | undefined;
    const key = TITLE_KEYS.find((k) => typeof payload?.[k] === "string" && (payload[k] as string).trim() !== "");
    if (key) {
      // Feed titles arrive HTML-escaped (&lt;pre&gt;); decode them once so esc() does not show the entities.
      const line = decodeEntities((payload?.[key] as string).trim().replace(/\s+/g, " "));
      return line.length > 40 ? `${line.slice(0, 40)}…` : line;
    }
  }
  return incoming[0]?.event.type;
}
