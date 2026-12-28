// Checks: the whole catalog a run is offered and its wiring to the gates (what each does: the checks in src/tools). The one check that loads every tool. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { OkfMemory } from "../../src/memory/okf.ts";
import { isPersonalPath } from "../../src/threads/guest.ts";
import { toolCatalog, type ToolRun } from "../../src/threads/tools.ts";
import { GUEST_TOOLS } from "../../src/tools/guest/index.ts";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  const noop = () => { throw new Error("unused"); };
  const chat = { handoff: noop, exit: () => {}, startMessage: () => {}, sendMessage: noop, progress: noop, sendFile: noop, react: noop, sendSticker: noop, schedule: noop, listSchedules: noop, cancelSchedule: noop, listThreads: noop, requestInput: noop, requestDecision: noop, showUi: noop };
  const catalog = (tools: object = {}, deps: object = {}, more: Partial<ToolRun> = {}) => toolCatalog({ tools: tools as never, deps: deps as never, threadId: "t", ...more });
  const names = (...run: Parameters<typeof catalog>) => catalog(...run).map((t) => t.name);
  const tool = (list: ReturnType<typeof catalog>, name: string) => { const t = list.find((x) => x.name === name); assert.ok(t, name); return async (args: unknown) => t.run(args); };

  const memory = new OkfMemory(join(tmp, "catalog-mem"));
  const deploy = { worktree: tmp, run: async () => ({ sha: "", committed: false, approvalRequest: "" }) };
  const jql: string[] = [], posted: string[] = [];
  const jira = {
    reads: { info: async () => "INFO", show: async (_k: string, p?: string, v?: string) => (v === "html" ? `HTML${p ?? ""}` : "DESC"), comments: async () => "COMMENTS", search: async (q: string) => (jql.push(q), "A-1 bug\nA-2 task"), commentAdd: async (k: string) => (posted.push(k), "ok") },
    flow: {},
    edit: { status: (h: string) => `staged by ${h}`, drop: (...a: unknown[]) => { steps.push(["drop", ...a]); return "ok"; }, queue: async (...a: unknown[]) => { steps.push(["queue", ...a]); return "ok"; }, apply: async () => { steps.push(["apply"]); return "ok"; } },
  };
  const steps: unknown[][] = [];
  const mails: string[] = [];
  let spent = 0;
  const hub = { serverNames: () => ["executor", "fastmail", "parallel-search"], listTools: async () => [{ name: "fastmail__delete_email", description: "Delete mail.", inputSchema: { type: "object", properties: { id: { type: "string" } } } }], callTool: async (name: string) => { mails.push(name); return { content: [{ type: "text", text: "gone" }] }; } };
  let verdict = "injected";
  const seen: { tool: string; detail?: unknown }[] = [];
  const intent = async (call: { tool: string; detail?: unknown }) => { seen.push(call); return { ok: verdict === "asked", verdict }; };

  // Each family is offered with what it needs of the host, and only then.
  const worktree = ["git", "lsp", "self_move", "self_rm"];
  const has = (offered: string[], wanted: string[]) => assert.deepEqual(wanted.filter((n) => !offered.includes(n)), []);
  has(names({}, { memory, deploy }), [...worktree, "image_edit", "memory_repo", "code_run", "web_read"]);
  assert.deepEqual(names({}, { memory }).filter((n) => worktree.includes(n)), [], "these need a worktree");
  has(names({}, { drive: {}, relay: { xSearch: {}, remote: {}, widget: () => {} } }), ["secret_request", "x_search", "remote_task", "show_widget", "agenda_add", "agenda_assess", "agenda_list", "agenda_close", "initiative_gate", "initiative_log", "initiative_feedback", "drive_status"]);
  assert.deepEqual(names({}, { jira }).filter((n) => n.startsWith("jira_")), ["jira_search", "jira_show", "jira_comment_add", "jira_flow", "jira_move", "jira_edit", "jira_edit_apply"]);
  assert.ok(names({}, { hub }).includes("mcp") && !names({}, { hub }, { groups: ["jira"] }).includes("mcp"));

  // A guest gets only the read tools, whatever deps the host has; blocks only where the chat is Slack. The user's company
  // DM draws too, and loses the personal tools and servers.
  const guest = names({ ...chat, guest: true }, { memory, hub, jira });
  assert.ok(guest.includes("send_message") && guest.includes("send_chart") && guest.every((n) => GUEST_TOOLS.has(n)), `guest tools: ${guest.join(",")}`);
  const drawing = (extra: object) => names({ ...chat, ...extra }).filter((n) => n === "send_chart" || n === "send_blocks");
  assert.deepEqual([{ work: true, sendBlocks: noop }, { guest: true, sendBlocks: noop }, { work: true }].map(drawing), [["send_chart", "send_blocks"], ["send_chart", "send_blocks"], ["send_chart"]]);
  const work = names({ ...chat, work: true });
  assert.ok(!work.includes("mail_unsubscribe") && !work.includes("work_share") && work.includes("schedule"), `work tools: ${work.join(",")}`);
  assert.ok(!catalog({ work: true }, { hub }).find((t) => t.name === "mcp")!.description.includes("fastmail"));
  const added: unknown[] = [];
  const asking = { ...chat, guest: true, guestChannel: "C1", openCodeChannel: noop };
  const inChannel = catalog(asking, { slack: { read: async (url: string) => url }, drive: { agendaAdd: (_t: string, item: unknown) => (added.push(item), { id: "a1" }) } });
  assert.ok(inChannel.some((t) => t.name === "open_code_channel"));
  assert.equal(await tool(inChannel, "slack_read")({ url: "https://x.slack.com/archives/C1/p1797394048410839" }), "https://x.slack.com/archives/C1/p1797394048410839");
  await tool(inChannel, "improve_request")({ what: "w", why: "y" });
  assert.equal(added.length, 1);
  await tool(catalog(chat), "work_share")({ path: "taste/vn/z.md" });
  assert.deepEqual([isPersonalPath("taste/vn/z.md"), isPersonalPath("taste/vn/other.md")], [false, true]);

  // Every gate stands in front of the finished tools, also when they are typed on the mcp command line.
  const token = `ghp_${"a".repeat(36)}`;
  const rows: { tool: string; ok: boolean }[] = [];
  const held = catalog({}, { memory, jira, hub, intent, review: { calls: (row: { tool: string; ok: boolean }) => rows.push(row) } });
  await assert.rejects(tool(held, "memory_write")({ path: "a.md", type: "note", body: token }), /credential gate/);
  await assert.rejects(tool(held, "mcp")({ line: `fastmail delete_email --id ${token}` }), /credential gate/);
  await assert.rejects(tool(held, "jira_comment_add")({ key: "A-1", text: "x" }), /intent guard \(injected\)/);
  await assert.rejects(tool(held, "mcp")({ line: "jira comment_add --key A-1 --text hi" }), /intent guard/);
  await assert.rejects(tool(held, "mcp")({ line: "fastmail delete_email --id m1" }), /intent guard/);
  await assert.rejects(tool(catalog({}, { hub }), "mcp")({ line: "fastmail delete_email --id m1" }), /held/);
  await assert.rejects(tool(held, "jira_edit_apply")({}), /intent guard/);
  assert.deepEqual([seen.at(-1)?.tool, seen.at(-1)?.detail], ["jira_edit_apply", "staged by t"], "the guard sees what apply would write");
  assert.equal(await tool(held, "mcp")({ line: "jira search --jql 'project = A' | grep -i BUG" }), "A-1 bug");
  verdict = "asked";
  assert.equal(await tool(held, "mcp")({ line: "fastmail delete_email --id m1" }), "gone");
  assert.deepEqual([jql, posted, mails], [["project = A"], [], ["fastmail__delete_email"]]);
  assert.ok(rows.some((r) => r.tool === "jira_search" && r.ok));
  const shut = catalog({ readOnly: "asleep" }, { memory, jira, hub, intent });
  assert.deepEqual(shut.map((t) => t.name), catalog({}, { memory, jira, hub, intent }).map((t) => t.name));
  await assert.rejects(tool(shut, "mcp")({ line: "jira comment_add --key A-1 --text hi" }), /refused: asleep/);
  await tool(shut, "memory_write")({ path: "prepared/x.md", type: "note", body: "alpha" });
  assert.match(String(await tool(shut, "recall")({ source: "memory", path: "prepared/x.md" })), /alpha/);

  // web_read is wired to the Gemini app and never spends it for a guest.
  const gemini = { geminiFetch: async () => { spent++; return undefined; } };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;
  try {
    await assert.rejects(tool(catalog({}, gemini), "web_read")({ url: "https://youtu.be/dQw4w9WgXcQ" }), /logged out/);
    await assert.rejects(tool(catalog({ guest: true }, gemini), "web_read")({ url: "https://youtu.be/dQw4w9WgXcQ" }));
  } finally { globalThis.fetch = realFetch; }
  assert.equal(spent, 1);

  // Regression caught: jira_show loses a view, or folding the staged-edit list into jira_edit drops one of its actions.
  steps.length = 0;
  const call = (name: string, args: object) => tool(held, name)(args);
  assert.deepEqual([await call("jira_show", { key: "A-1" }), await call("jira_show", { key: "A-1", view: "comments" }), await call("jira_show", { key: "A-1", view: "html", pointer: "/1" })], ["INFO\n\nDESC", "COMMENTS", "HTML/1"]);
  await assert.rejects(call("jira_show", { key: "A-1", pointer: "/1" }), /html view only/);
  assert.equal(await call("jira_edit", { op: "status" }), "staged by t");
  await call("jira_edit", { op: "drop", n: 2 });
  await call("jira_edit", { op: "delete", key: "A-1", selector: "h2" });
  await assert.rejects(call("jira_edit", { op: "delete", selector: "h2" }), /needs key/);
  assert.deepEqual(steps, [["drop", 2, undefined, "t"], ["queue", { key: "A-1", op: "delete", selector: "h2" }, "t"]]);
  passed = true;
} finally {
  await finish(passed);
}
