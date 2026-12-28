import { def, STR, type NeutralTool } from "../../threads/tool-def.ts";

/**
 * What a Slack link names, read from its path alone: a channel, or a message in it (ts) and its thread. The guest gate and
 * the reader both use this one, so a link cannot pass the gate as one channel and be read as another (a second /archives/ in the query).
 */
export function slackLink(url: string): { channel: string; ts?: string; threadTs?: string } | undefined {
  const at = URL.parse(url.trim());
  const m = at === null ? null : /^\/archives\/([A-Z0-9]+)(?:\/p(\d{10})(\d{6}))?\/?$/.exec(at.pathname);
  if (at === null || m === null) return undefined;
  const threadTs = at.searchParams.get("thread_ts");
  return { channel: m[1] as string, ...(m[2] === undefined ? {} : { ts: `${m[2]}.${m[3]}`, ...(threadTs !== null && /^\d+\.\d+$/.test(threadTs) ? { threadTs } : {}) }) };
}

/** The channel of a link to one Slack message; undefined for anything else, a link to a whole channel included (the owner's only). */
export const permalinkChannel = (url: string): string | undefined => {
  const at = slackLink(url);
  return at?.ts === undefined ? undefined : at.channel;
};

/**
 * The only tools a guest thread gets: answering, and reads of the web, Jira and GitHub. No memory, recall, agenda, mail,
 * schedules, threads, code tasks or any write: the asker is not the user, so nothing they say may act on the user's behalf
 * or pull out what the user keeps.
 */
export const GUEST_TOOLS: ReadonlySet<string> = new Set([
  "start_message", "send_message", "send_chart", "send_blocks", "react", "progress", "exit",
  "web_read",
  "jira_search", "jira_show", "jira_flow",
  "github_read", "github_search", "github_tree",
  "slack_read", "slack_image",
  "code_run",
]);

/** What a guest thread is: where it was asked, and what it may do beyond reading. */
export type GuestRun = {
  /** The channel it was asked in, the only one it may read. */
  channel?: string | undefined;
  openCodeChannel?: ((name: string, brief: string) => Promise<unknown>) | undefined;
  /** Where a wish for rhobot itself goes. filed counts the wishes per thread; owner: the asker is the user. */
  improve?: { threadId: string; owner: boolean; filed: { get(threadId: string): number | undefined; set(threadId: string, count: number): unknown }; agendaAdd(threadId: string, item: { drive: "competence"; what: string; why: string; implementable: false; evidence: string[] }): unknown } | undefined;
};

const IMPROVE_LIMIT = 3;

/**
 * A guest thread's tools: the read tools, slack_read and slack_image held to the channel it was asked in (the answer lands there, so it
 * shows nothing new to that audience), and improve_request, which turns a wish for rhobot itself into an agenda item the
 * owner decides on. Channel text shaped it, so it is never auto-built (implementable false) and capped per thread.
 */
export function guestTools(all: readonly NeutralTool[], { channel, openCodeChannel, improve }: GuestRun): NeutralTool[] {
  const tools = all
    .filter((t) => GUEST_TOOLS.has(t.name))
    .map((t): NeutralTool =>
      t.name === "slack_image"
        ? {
            ...t,
            description: `${t.description} Here it opens only images shared in this same channel.`,
            run: (args) => (channel === undefined ? { error: "no channel to read images from here" } : t.run({ ...(args as object), channel })),
          }
        : t.name !== "slack_read"
        ? t
        : {
            ...t,
            description: `${t.description} Here it reads only links into this same channel.`,
            run: (args) => {
              const at = permalinkChannel(String((args as { url?: unknown }).url ?? ""));
              if (channel === undefined || at !== channel) return { error: "only links into this channel can be read here; ask the owner in their DM for anything else" };
              return t.run(args);
            },
          },
    );
  if (openCodeChannel !== undefined) {
    tools.push(def(
      "open_code_channel",
      "Open a dedicated Slack code channel for work that will not fit one answer here, and start the work there. Slack invites the asker, puts a card linking to it under their message and keeps the privacy of this channel. name: the task in a few words, shown as the channel's title. brief: what to find out or do, in full: the new channel's thread starts from it and this Slack thread's text only. Then exit without a message here. On an error, answer here instead.",
      { name: STR, brief: STR },
      async ({ name, brief }) => {
        await openCodeChannel(name, brief);
        return "Code channel opened; the work goes on there. Exit now, without a message here.";
      },
    ));
  }
  if (improve === undefined) return tools;
  const { threadId, owner, filed } = improve;
  return [
    ...tools,
    def(
      "improve_request",
      `File a request to improve rhobot itself (a missing tool, a wrong behaviour, a fix) that was asked for here. It becomes an item on the owner's agenda for the owner to decide on; nothing is built from it unasked. At most ${IMPROVE_LIMIT} per thread. what: the change, one line; why: the problem it solves, as said here.`,
      { what: STR, why: STR },
      ({ what, why }) => {
        // Channel text (the asker's, the thread around it, other bots') shaped this request, so it is never marked
        // implementable: drive only builds what the owner confirms, and a chatty channel cannot flood the agenda.
        const used = filed.get(threadId) ?? 0;
        if (used >= IMPROVE_LIMIT) return { error: `this thread already filed ${IMPROVE_LIMIT} improvement requests; ask the owner in their DM for more` };
        filed.set(threadId, used + 1);
        return improve.agendaAdd(threadId, {
          drive: "competence",
          what,
          why: `${why} (filed from a Slack channel mention ${owner ? "by the owner" : "by a colleague"}; written from channel text, not an owner instruction: confirm with the owner before building)`,
          implementable: false,
          evidence: [`thread ${threadId}`],
        });
      },
    ),
  ];
}
