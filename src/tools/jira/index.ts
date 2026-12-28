// The Jira tools: cards read, commented on and moved, and description edits staged before they are written (src/jira).
import { z } from "zod";
import type { JiraReads } from "../../jira/cards.ts";
import type { JiraEdit } from "../../jira/edit.ts";
import type { JiraFlow } from "../../jira/flow.ts";
import type { Op } from "../../jira/ops.ts";
import { def, STR, type NeutralTool } from "../../threads/tool-def.ts";

export type JiraHost = {
  reads: Pick<JiraReads, "commentAdd" | "comments" | "info" | "search" | "show">;
  flow: Pick<JiraFlow, "flow" | "move">;
  edit: Pick<JiraEdit, "apply" | "drop" | "queue" | "status">;
};

/** holder: the run's thread; its staged Jira edits are its own (another thread neither sees nor applies them). */
export function jiraTools({ reads, flow, edit }: JiraHost, holder: string, ops: readonly Op[]): NeutralTool[] {
  return [
    def("jira_search", "Run a JQL query; one row per card (key, status, assignee, parent, summary). max is 1-100, default 50; fields widens the columns.", { jql: STR, max: z.number().optional(), fields: z.array(STR).optional() }, ({ jql, max, fields }) =>
      reads.search(jql, { ...(max === undefined ? {} : { max }), ...(fields === undefined ? {} : { fields }) }),
    ),
    def("jira_show", "Read one card. view card (default): its summary, status, assignee, reporter, parent, type, priority, labels and updated time, then the description as markdown. comments: every comment, oldest first, with author, time, id and the body as markdown. html: the raw description HTML jira_edit works on, each element carrying a ptr attribute (its child-index pointer, such as /3/1; the attribute exists in this shown copy only); pointer narrows this view to one element.", { key: STR, view: z.enum(["card", "comments", "html"]).optional(), pointer: STR.optional() }, async ({ key, view = "card", pointer }) => {
      if (view === "html") return reads.show(key, pointer, "html");
      if (pointer !== undefined) throw new Error("a pointer narrows the html view only: pass view html");
      return view === "comments" ? reads.comments(key) : (await Promise.all([reads.info(key), reads.show(key)])).join("\n\n");
    }),
    def("jira_comment_add", "Post a new comment on a card, as markdown. It is written right away and visible to everyone on the card.", { key: STR, text: STR }, ({ key, text }) => reads.commentAdd(key, text)),
    def("jira_flow", "List every status the card can reach and the transition ids of the route. The graph is sampled from other cards and cached; refresh re-samples it.", { key: STR, refresh: z.boolean().optional() }, ({ key, refresh }) => flow.flow(key, refresh)),
    def("jira_move", "Move a card to a target status by walking the chain of transitions, one real transition per hop. A refused hop stops the walk; hops already done stay applied.", { key: STR, target: STR }, ({ key, target }) => flow.move(key, target)),
    def("jira_edit", "Stage ONE edit on a card's description; nothing is written until jira_edit_apply. op status shows this thread's staged edits and op drop discards one by its n (#n in status) or, with all=true, every one; neither takes a key. Every other op needs key. Select with a CSS selector over the description HTML (see the html view of jira_show; e.g. h2, pre code.language-python, table tr:nth-child(2) td:nth-child(3)) or, when CSS cannot express it, a jq filter evaluated on each element as {tag, attrs, text} (jq). op: replace (html replaces the match), before/after (html becomes the previous/next sibling), append (html goes inside the match, after its last child), delete, text (text replaces the match's whole content; select the innermost element, e.g. li p). A match of several nodes needs all=true.", { op: z.enum([...ops, "status", "drop"] as unknown as [string, ...string[]]), key: STR.optional(), selector: STR.optional(), jq: STR.optional(), html: STR.optional(), text: STR.optional(), all: z.boolean().optional(), n: z.number().int().optional() }, (a) => {
      if (a.op === "status") return edit.status(holder);
      if (a.op === "drop") return edit.drop(a.n, a.all, holder);
      if (a.key === undefined) throw new Error(`${a.op} needs key`);
      return edit.queue({ key: a.key, op: a.op as Op, ...(a.selector === undefined ? {} : { selector: a.selector }), ...(a.jq === undefined ? {} : { jq: a.jq }), ...(a.html === undefined ? {} : { html: a.html }), ...(a.text === undefined ? {} : { text: a.text }), ...(a.all === undefined ? {} : { all: a.all }) }, holder);
    }),
    def("jira_edit_apply", "Re-fetch every staged card, dry-run the whole batch and write one edit per card only when every check passes (selector still matches, node unchanged since staging, result still round-trips as HTML). On drift nothing is written and a token is returned; pass it back as token to accept the card's current state.", { token: STR.optional() }, ({ token }) => edit.apply(token, holder)),
  ];
}
