// Checks: running work as the panel serves it: a job in its thread, the work pane and its stream. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import type { Event } from "../../src/orchestrator/event.ts";
import type { Item } from "../../src/panel/log-types.ts";
import type { WorkLog } from "../../src/panel/work.ts";
import { finish } from "../check-light.ts";
import { get, openPanel } from "../check-panel.ts";

let passed = false;
try {
  const fake = "Zq8".repeat(12);
        const root = "/Users/me/Library/Application Support/rhobot/code/work/ct_1";
        const calls: import("../../src/panel/panel.ts").ToolCall[] = [
          { name: "Bash", input: { command: `cd "${root}"; ./go.sh ${root}/a.ts` }, result: { text: Array.from({ length: 14 }, (_, i) => `l${i}`).join("\n") } },
          { name: "Read", input: { file_path: `${root}/src/a.ts` }, result: { text: "the file's words" } },
          { name: "mcp__r__send_message", input: { text: "hi" }, result: { text: "sent" } },
          { name: "mcp__rhobot-core__mcp", input: { line: `las check_in --token ${fake} --note x`, input: { note: "private words" } }, result: { text: "what came back" } },
          { name: "Bash", input: { command: `X_TOKEN=${fake} go` } },
        ];
        const busy = new Set<string>(["th"]);
        const log = [{ direction: "in" as const, event: { id: "m1", type: "webchat.message", source: "s", createdAt: "2026-12-20T10:00:00+09:00", payload: { text: "고쳐 줘" } } as unknown as Event }];
        let stamp = "a";
        const asked: { id: string; threadId: string; kind: "input" | "decision"; question: string; options?: string[] }[] = [];
        const pw = await openPanel({ requests: () => asked, threads: () => [{ id: "th", origin: { interface: "WebChat" }, lastActivity: "2026-12-20T01:00:00.000Z" }], busy: () => busy, conversation: (id) => (id === "th" ? { open: true, log, ui: [] } : undefined), toolCalls: async () => new Map([["m1", calls]]), codeTasks: () => [{ id: "ct_1", threadId: "th", title: "job", startedAt: "2026-12-20T02:00:00.000Z", running: true }], codeTaskStamp: () => stamp, codeTaskCalls: async () => calls }, { beatMs: 5 });
        const read = async (id: string, n = 120) => (await (await get(pw, `/api/work?id=${id}&n=${n}`)).json()) as WorkLog;
        const task = await read("ct_1");
        const [sh, file, ran, last] = task.entries;
        // A tool run from the command line: the line without its secret, never what was nested in it or came back.
        assert.ok(ran?.kind === "call" && ran.app === "work" && ran.cmd === "las check_in --token •••• --note x --note …" && ran.use?.at[0] === "las/check_in" && ran.use.done && !/private words|came back/.test(JSON.stringify(task)), JSON.stringify(ran));
        // The checkout's path and the cd into it go; a script run from it keeps its own "./".
        assert.ok(sh?.kind === "call" && sh.cmd === "./go.sh a.ts" && sh.out?.split("\n").length === 10 && sh.rest === "l10\nl11\nl12\nl13", JSON.stringify(sh));
        // A read shows which file, never what is in it; messages are the chat's.
        assert.ok(file?.kind === "call" && file.target === "src/a.ts" && file.out === undefined, JSON.stringify(file));
        assert.ok(last?.kind === "call" && last.pending === true && !JSON.stringify(task).includes("Zq8Zq8"), JSON.stringify(last));
        assert.equal(task.entries.length, 4);
        // However few are asked for, the toolbox's record is whole; only the other windows' older calls stay out.
        assert.deepEqual([(await read("ct_1", 1)).entries.map((x) => x.id), (await read("ct_1", 1)).more], [[ran.id, last.id], 2]);
        // A thread's turn opens with what asked for it. Once it is over, a call that never came back is not shown as running.
        const turn = (await read("th")).entries;
        assert.ok(turn[0]?.kind === "turn" && turn[0].text === "고쳐 줘");
        busy.clear();
        assert.ok(!JSON.stringify(await read("th")).includes("pending"));
        assert.equal((await get(pw, "/api/work?id=nope")).status, 404);
        // A coding task's desk hears its conversation, which its own log never shows: what the user says moves its stamp too.
        assert.deepEqual([task.heard?.id, task.heard?.text], ["m1", "고쳐 줘"]);
        log.push({ direction: "in", event: { id: "m2", type: "webchat.message", source: "s", createdAt: "2026-12-20T10:05:00+09:00", payload: { text: "그건 빼" } } as unknown as Event });
        const heard = await read("ct_1");
        assert.ok(heard.heard?.text === "그건 빼" && heard.stamp !== task.stamp, JSON.stringify(heard.heard));
        // rhobot's bubble: its last words since the user's, never an older answer nor the question that is already among asks.
        const out = (id: string, payload: unknown) => ({ direction: "out" as const, event: { id, type: "message", source: "s", createdAt: "2026-12-20T10:06:00+09:00", payload } as unknown as Event });
        const talk: { direction: "in" | "out"; event: Event }[] = log;
        assert.equal(heard.said, undefined);
        talk.push(out("o1", { text: `뺐어 <b>확인</b> A_SECRET=${fake}` }), out("o2", { text: "올릴까?", request: { id: "q1" } }));
        asked.push({ id: "q1", threadId: "th", kind: "decision", question: "올릴까?", options: ["응"] }, { id: "q2", threadId: "elsewhere", kind: "input", question: "x" });
        const told = await read("ct_1");
        assert.ok(told.said?.id === "o1" && told.said.text.startsWith("뺐어 <b>확인</b>") && !told.said.text.includes("Zq8") && told.stamp !== heard.stamp, JSON.stringify(told.said));
        assert.deepEqual(told.asks.map((r) => r.id), ["q1"]);
        talk.push({ direction: "in", event: { id: "m3", type: "webchat.message", source: "s", createdAt: "2026-12-20T10:07:00+09:00", payload: { text: "응" } } as unknown as Event });
        assert.equal((await read("ct_1")).said, undefined);
        asked.length = 0;
        log.length = 1;
        // The stream carries the sources only to an open pane, and pushes again when the shown work moves.
        const r = ((await get(pw, "/api/stream?work=ct_1")).body as ReadableStream<Uint8Array>).getReader();
        let text = "";
        const pushes = () => [...text.matchAll(/event: work\ndata: ([^\n]*)\n/g)].map((m) => JSON.parse(m[1] as string) as { sources: { id: string }[]; stamp?: string });
        const late = new Promise<never>((_, no) => setTimeout(() => no(new Error(`the stream pushed no more work: ${text}`)), 15_000).unref());
        const more = async (n: number) => { while (pushes().length < n) text += new TextDecoder().decode((await Promise.race([r.read(), late])).value); };
        await more(1);
        assert.deepEqual([pushes()[0]?.sources.map((s) => s.id), pushes()[0]?.stamp], [["ct_1", "th"], task.stamp]);
        stamp = "b";
        await more(2);
        assert.notEqual(pushes()[1]?.stamp, task.stamp);
        await r.cancel();
        await pw.close();
        // A chat too old for the list still has its desk when it is the one on screen.
        const many = Array.from({ length: 9 }, (_, i) => ({ id: `t${i}`, origin: { interface: "WebChat" }, lastActivity: `2026-12-20T01:00:0${9 - i}.000Z` }));
        const po = await openPanel({ threads: () => many, conversation: () => ({ open: true, log, ui: [] }), toolCalls: async () => new Map([["m1", calls]]) });
        assert.equal((await get(po, "/api/work?id=t8")).status, 200);
        const ro = ((await get(po, "/api/stream?work=&thread=t8")).body as ReadableStream<Uint8Array>).getReader();
        text = "";
        while (pushes().length < 1) text += new TextDecoder().decode((await ro.read()).value);
        assert.deepEqual(pushes()[0]?.sources.map((s) => s.id), ["t0", "t1", "t2", "t3", "t4", "t5", "t8"]);
        await ro.cancel();
        await po.close();
      // Regression caught: a thread that handed out a coding task showed nothing while it ran, as if it had stopped.
      {
        const { toolCallsOf } = await import("../../src/threads/tool-calls.ts");
        const use = (n: number) => ({ type: "assistant", message: { content: [{ type: "tool_use", id: `u${n}`, name: "Bash", input: { command: `step ${n}` } }] } });
        // A task's session has no event marker of its own (its brief may quote one): every call counts.
        const messages = [{ type: "user", message: { content: "do [event zz] this" } }, ...[1, 2, 3, 4, 5, 6, 7].map(use), { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u1", content: [{ type: "image", source: { data: "AAAA", media_type: "image/png" } }], is_error: true }] } }];
        const calls = toolCallsOf(messages, true).get("") ?? [];
        assert.equal(calls.length, 7);
        const at = (id: string, type: string, payload: unknown) => ({ direction: "in" as const, event: { id, type, source: "s", createdAt: "2026-12-20T10:00:00+09:00", payload } as unknown as Event });
        const log = [at("m1", "webchat.message", { text: "go" }), at("d1", "code.done", { id: "ct_1", title: "job", ok: true, text: "r1" }), at("d2", "code.done", { id: "ct_1", title: "job", ok: true, text: "r2" }), at("m2", "webchat.message", { text: "next" })];
        let running = true;
        let stamp = "a";
        const pj = await openPanel({ conversation: (id) => (id === "th" ? { open: true, log, ui: [] } : undefined), codeTasks: () => [{ id: "ct_1", threadId: "th", title: "job", startedAt: "2026-12-20T01:00:00.000Z", running }, { id: "ct_2", threadId: "elsewhere", title: "other", startedAt: "2026-12-20T01:00:00.000Z", running: false }], codeTaskStamp: () => stamp, codeTaskCalls: async () => calls });
        const read = async () => (await (await get(pj, "/api/threads/th/view")).json()) as { stamp: string; log: Item[] };
        const busyNow = async () => ((await (await get(pj, "/api/sidebar")).json()) as { busy: string[] }).busy;
        const live = await read();
        const job = live.log.at(-1);
        // While it runs: at the end of the log, its last steps in sight, and the thread marked as working.
        assert.ok(job?.kind === "job" && job.count === 7 && job.failed === 1 && job.recent?.length === 5 && job.recent.at(-1)?.preview === "step 7", JSON.stringify(job));
        assert.ok(!JSON.stringify(live).includes("AAAA"));
        assert.deepEqual(await busyNow(), ["th"]);
        // The page reads again when the task moves, and only then.
        assert.equal((await read()).stamp, live.stamp);
        stamp = "b";
        assert.notEqual((await read()).stamp, live.stamp);
        // Once done: above its last report, folded.
        running = false;
        const done = (await read()).log;
        assert.deepEqual(done.map((x) => x.id), ["day:2026-12-20", "m1", "d1", "job:ct_1", "d2", "m2"]);
        assert.ok(done[3]?.kind === "job" && done[3].recent === undefined);
        assert.deepEqual(await busyNow(), []);
        await pj.close();
      }
  passed = true;
} finally {
  await finish(passed);
}
