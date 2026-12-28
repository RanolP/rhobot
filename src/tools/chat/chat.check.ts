// Checks: the tools of the conversation itself, on a chat that only notes what it is told. Run alone: node src/tools/chat/chat.check.ts.
import assert from "node:assert/strict";
import { z } from "zod";
import { finish } from "../../../scripts/check-light.ts";
import type { NeutralTool } from "../../threads/tool-def.ts";
import { ToolImage } from "../../threads/tool-result.ts";
import { canvasTools, closeThreadTool, mcpConfirmTool, telegramTools, visualTools } from "./index.ts";

let passed = false;
try {
  const calls: unknown[][] = [];
  const caller = (tools: NeutralTool[]) => async (name: string, args: object = {}) => { const tool = tools.find((t) => t.name === name); assert.ok(tool, name); return tool.run(args); };

  // A chart goes out as a photo; bad blocks are refused before anything is sent, and only Slack has them.
  const drawn = { CHART_SHAPE: { title: z.string() }, renderChart: async (c: object) => { calls.push(["draw", c]); return "/c.png"; }, blocksRefusal: (blocks: unknown) => (JSON.stringify(blocks).includes("bad") ? "block 1 is bad" : undefined), idsNote: (sent: unknown) => ` (${String(sent)})` } as never;
  const send = { sendFile: async (file: object) => { calls.push(["file", file]); return "m1"; }, sendBlocks: async (...a: unknown[]) => { calls.push(["blocks", ...a]); return "m2"; } } as never;
  const visual = caller(visualTools(send, drawn));
  assert.equal(await visual("send_chart", { title: "t", caption: "c" }), "Chart sent. (m1)");
  assert.deepEqual(calls.splice(0), [["draw", { title: "t" }], ["file", { path: "/c.png", fileName: "chart.png", caption: "c", asPhoto: true }]]);
  await assert.rejects(visual("send_blocks", { blocks: [{ type: "bad" }], text: "t" }), /block 1 is bad/);
  assert.equal(calls.length, 0);
  assert.equal(await visual("send_blocks", { blocks: [{ type: "card" }], text: "t" }), "Blocks sent. (m2)");
  assert.deepEqual(calls.splice(0), [["blocks", [{ type: "card" }], "t"]]);
  assert.deepEqual(visualTools({ sendFile: async () => undefined } as never, drawn).map((t) => t.name), ["send_chart"]);

  // The canvas: a layout that cannot stand is refused, history goes to this thread unless told, a login link is never shown to the agent.
  const words = { CHANNEL_WIDGETS: ["scrum"], windows: { COLUMN_WIDTHS: ["narrow", "wide"], columnsFault: (cols: unknown[]) => (cols.length > 1 ? "too many" : undefined), PAGE_IDS: ["notes"], WIN_IDS: ["chat", "notes"], WINDOWS: {}, WORK_APPS: [] } } as never;
  assert.deepEqual(canvasTools({ sendMessage: () => undefined } as never, "t", words), [], "a chat without the panel has none of them");
  let link: string | undefined = "https://p/once";
  const chat = {
    arrangeWindows: (cols: unknown) => { calls.push(["arrange", cols]); }, markChannel: (id: string) => id === "t1", panelLoginLink: () => link, sendMessage: (...a: unknown[]) => { calls.push(["say", ...a]); },
    importHistory: (...a: unknown[]) => { calls.push(["import", ...a]); return { imported: 1, already: 0, lines: ["l"] }; },
  } as never;
  const canvas = caller(canvasTools(chat, "t", words));
  await assert.rejects(canvas("arrange_windows", { columns: [{ windows: ["chat"] }, { windows: ["notes"] }] }), /too many/);
  await assert.rejects(canvas("arrange_windows", { columns: [{ windows: ["nowhere"] }] }));
  assert.match(String(await canvas("arrange_windows", { columns: [{ windows: ["ui:a"], width: "wide" }] })), /^Laid out/);
  assert.match(String(await canvas("arrange_windows", { columns: [] })), /usual places/);
  assert.deepEqual(calls.splice(0), [["arrange", [{ windows: ["ui:a"], width: "wide" }]], ["arrange", []]]);
  assert.deepEqual(await canvas("mark_channel", { id: "t1", widget: "scrum" }), { id: "t1", channel: true, widget: "scrum" });
  await assert.rejects(canvas("mark_channel", { id: "t2" }), /no open split-off thread t2/);
  assert.deepEqual(await canvas("thread_import", { from: "a", query: "q" }), { imported: 1, alreadyThere: 0, lines: ["l"] });
  assert.deepEqual(await canvas("thread_import", { to: "b", ask: "do" }), { imported: 1, alreadyThere: 0, lines: ["l"], asked: "b" });
  assert.deepEqual(calls.splice(0), [["import", "a", "t", { query: "q" }, "t"], ["import", "t", "b", { ask: "do" }, "t"]]);
  await assert.rejects(caller(canvasTools(chat, undefined, words))("thread_import", { from: "a" }), /from and to/);
  assert.ok(!JSON.stringify(await canvas("panel_login_send")).includes("once"));
  assert.deepEqual((calls.splice(0)[0] as unknown[])[3], { text: "패널 열기", url: "https://p/once" });
  link = undefined;
  await assert.rejects(canvas("panel_login_send"), /no panel public host/);

  // Another thread ends only when nothing holds it, and what its project still wants written comes back.
  const holds: Record<string, string[]> = { busy: ["a schedule"], coding: [], done: [] };
  const close = closeThreadTool({ threadHolds: (id: string) => [...(holds[id] ?? [])], closeThread: (id: string) => (id in holds ? "archived" : undefined) } as never, { running: (id) => (id === "coding" ? 2 : 0), projectDue: (id) => (id === "done" ? "write it" : undefined) });
  assert.deepEqual(await close.run({ id: "done", why: "w" }), { id: "done", result: "archived", why: "w", todo: "write it" });
  for (const [id, why] of [["busy", /a schedule/], ["coding", /2 running code task/], ["none", /no open thread none/]] as const) assert.throws(() => close.run({ id, why: "w" }), why);

  // A server's own words are shown as text, never as markup, and the pending call is staged under the question.
  const pending = { message: "**Share** <b>x</b> & y" };
  const confirm = mcpConfirmTool({ pendingFor: (server: string) => (server === "drive" ? pending : undefined), stage: (...a: unknown[]) => { calls.push(a); } } as never, { requestDecision: (question: string, options: string[]) => { calls.push([question, options]); return { id: "q" }; } } as never, ["yes", "no"] as never);
  await confirm.run({ server: "drive", why: "공유" });
  assert.deepEqual(calls.splice(0), [["<b>drive 허용 요청</b>: 공유\n<i>Share &lt;b&gt;x&lt;/b&gt; &amp; y</i>", ["yes", "no"]], ["q", pending]]);
  assert.throws(() => confirm.run({ server: "slack", why: "w" }), /no confirmation waiting/);

  const telegram = caller(telegramTools({ set: async (name) => name, file: async (id) => (id === "p" ? { kind: "image", data: "AA", mimeType: "image/png" } : { kind: "text", text: "hello" }) }));
  assert.ok(await telegram("telegram_file_read", { file_id: "p" }) instanceof ToolImage);
  assert.deepEqual([await telegram("telegram_file_read", { file_id: "t" }), await telegram("telegram_sticker_set", { name: "s" })], ["hello", "s"]);
  passed = true;
} finally {
  await finish(passed);
}
