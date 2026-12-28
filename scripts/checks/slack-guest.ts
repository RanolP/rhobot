// Checks: what a Slack guest and the work chat may reach. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { readFileSync as readText, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finish } from "../check-light.ts";

let passed = false;
try {
      // A guest thread gets only the read tools: no memory, recall, agenda, schedules or writes, whatever deps the host has.
      const { toolCatalog } = await import("../../src/threads/tools.ts");
      const { GUEST_TOOLS, isPersonalPath } = await import("../../src/threads/guest.ts");
      const { isGuestOrigin, isWorkOrigin } = await import("../../src/threads/origins.ts");
      assert.equal(isGuestOrigin({ interface: "Slack", address: "guest:C1:1.2" }), true);
      assert.equal(isGuestOrigin({ interface: "Slack", address: "dm:D1" }), false);
      const noop = () => { throw new Error("unused"); };
      const guestTools = toolCatalog({ tools: { guest: true, handoff: noop, exit: () => {}, startMessage: () => {}, sendMessage: noop, progress: noop, sendFile: noop, react: noop, sendSticker: noop, schedule: noop, listSchedules: noop, cancelSchedule: noop, listThreads: noop, requestInput: noop, requestDecision: noop, showUi: noop } as never, threadId: "g1", deps: {} });
      const names = guestTools.map((t) => t.name);
      assert.ok(names.length > 0 && names.every((n) => GUEST_TOOLS.has(n)), `guest tools: ${names.join(",")}`);
      assert.ok(!names.includes("schedule") && !names.includes("mail_unsubscribe") && names.includes("send_message"));
      // A guest draws from numbers only: no file path reaches it, and its words are escaped in the picture.
      assert.ok(names.includes("send_chart") && !names.includes("send_file") && !names.includes("send_blocks"));
      // The owner's DM draws too, not only a channel mention; blocks only where the chat is Slack.
      const drawing = (extra: object) => toolCatalog({ tools: { ...extra, handoff: noop, sendFile: noop, sendMessage: noop, requestDecision: noop } as never, threadId: "d1", deps: {} }).map((t) => t.name).filter((n) => n === "send_chart" || n === "send_blocks");
      assert.deepEqual(drawing({ work: true, sendBlocks: noop }), ["send_chart", "send_blocks"]);
      assert.deepEqual(drawing({ guest: true, sendBlocks: noop }), ["send_chart", "send_blocks"]);
      assert.deepEqual(drawing({ work: true }), ["send_chart"]);
      {
        // Bytes that are not UTF-8 (a MIDI file) reach the user unchanged; a name with a folder in it is refused.
        const sent: { path?: string; fileName?: string }[] = [];
        const sendFile = toolCatalog({ tools: { handoff: noop, sendMessage: noop, requestDecision: noop, sendFile: (f: { path?: string; fileName?: string }) => { sent.push(f); return {}; } } as never, threadId: "d1", deps: {} }).find((t) => t.name === "send_file")!;
        const bytes = Buffer.from([0x4d, 0x54, 0x90, 0xff, 0x2f, 0x00]);
        const [home, own] = [process.env["HOME"], await mkdtemp(join(tmpdir(), "sent-"))];
        process.env["HOME"] = own;
        await sendFile.run({ content_base64: bytes.toString("base64"), file_name: "a.mid" });
        assert.equal(sent[0]?.fileName, "a.mid");
        assert.deepEqual(readText(sent[0]!.path!), bytes);
        await assert.rejects(async () => sendFile.run({ content_base64: "AAAA", file_name: "../a.mid" }), /file_name/);
        await assert.rejects(async () => sendFile.run({ content_base64: "not base64!", file_name: "a.mid" }), /base64/);
        // A credential inside the encoded bytes is refused as it is in plain content, and nothing goes out.
        const hidden = Buffer.from(`\x00\xff key 123456789:${"AA"}${"b".repeat(33)}\n`, "latin1").toString("base64");
        await assert.rejects(async () => sendFile.run({ content_base64: hidden, file_name: "a.mid" }), /credential gate/);
        assert.equal(sent.length, 1);
        // What was sent stays as it was sent, under its name, though the original is written over and then deleted.
        const film = join(own, "film.mp4");
        writeFileSync(film, "first");
        await sendFile.run({ path: film });
        writeFileSync(film, "second");
        await rm(film);
        assert.equal(readText(sent[1]!.path!, "utf8"), "first");
        assert.ok(sent[1]!.path!.endsWith("/film.mp4"));
        process.env["HOME"] = home;
        await rm(own, { recursive: true, force: true });
      }
      {
        const { chartSvg, ticks } = await import("../../src/media/chart.ts");        assert.deepEqual(ticks(54, 65), [52.5, 55, 57.5, 60, 62.5, 65]);
        assert.deepEqual(ticks(5, 5).length > 1, true);
        const { svg } = chartSvg({ kind: "scatter", title: "<script>", series: [{ name: "a", points: [{ x: 1.4, y: 59, label: "low" }, { x: 11.5, y: 65, label: "max" }] }] });
        assert.ok(svg.includes("&lt;script&gt;") && !svg.includes("<script>") && svg.includes(">low<") && !svg.includes("NaN"));
        assert.throws(() => chartSvg({ kind: "scatter", title: "t", series: [{ name: "a", points: [{ x: "월", y: 1 }] }] }), /number/);
        for (const kind of ["bar", "line"] as const) assert.ok(!chartSvg({ kind, title: "t", series: [{ name: "a", points: [{ x: "월", y: 0 }] }] }).svg.includes("NaN"), kind);
        // A long line is a curve: a dot only where a point is labelled.
        const hourly = Array.from({ length: 150 }, (_, i) => ({ x: i - 150, y: i, ...(i === 149 ? { label: "end" } : {}) }));
        assert.equal(chartSvg({ kind: "line", title: "t", series: [{ name: "a", points: hourly }] }).svg.split("<circle").length - 1, 1);
      }
      // A guest reads Slack only in its own channel, and a wish to improve rhobot becomes an agenda item the owner decides on.
      {
        const added: { implementable?: boolean }[] = [];
        const guestTools2 = (owner: boolean) => toolCatalog({ tools: { guest: true, guestChannel: "C1", ...(owner ? { guestIsOwner: true } : {}), handoff: noop, exit: () => {}, startMessage: () => {}, sendMessage: noop, progress: noop, sendFile: noop, react: noop, sendSticker: noop, schedule: noop, listSchedules: noop, cancelSchedule: noop, listThreads: noop, requestInput: noop, requestDecision: noop, showUi: noop } as never, threadId: "g1", deps: { slack: { read: async (url: string) => ({ read: url }) }, drive: { agendaAdd: (_t: string, spec: { implementable?: boolean }) => (added.push(spec), { id: "a1" }) } } as never });
        const read = guestTools2(false).find((t) => t.name === "slack_read");
        assert.ok(read !== undefined);
        assert.deepEqual(await read.run({ url: "https://x.slack.com/archives/C1/p1797394048410839" }), { read: "https://x.slack.com/archives/C1/p1797394048410839" });
        assert.ok("error" in (await read.run({ url: "https://x.slack.com/archives/C2/p1797394048410839" }) as object));
        await guestTools2(false).find((t) => t.name === "improve_request")?.run({ what: "w", why: "y" });
        await guestTools2(true).find((t) => t.name === "improve_request")?.run({ what: "w", why: "y" });
        // Channel text shapes the request even when the owner asks, so it is never auto-built; and a thread files at most 3.
        assert.deepEqual(added.map((s) => s.implementable), [false, false]);
        await guestTools2(false).find((t) => t.name === "improve_request")?.run({ what: "w", why: "y" });
        const fourth = await guestTools2(false).find((t) => t.name === "improve_request")?.run({ what: "w", why: "y" });
        assert.equal(added.length, 3);
        assert.ok("error" in (fourth as object));
      }
      // The user's company Slack DM is work-only: personal memory and other chats stay out, unless shared from another chat.
      const { workRecall } = await import("../../src/threads/memory-tools.ts");
      assert.equal(isWorkOrigin({ interface: "Slack", address: "dm:D1" }), true);
      assert.equal(isWorkOrigin({ interface: "Slack", address: "guest:C1:1.2" }), false);
      assert.equal(isWorkOrigin({ interface: "Telegram", address: "dm:D1" }), false);
      const workNames = toolCatalog({ tools: { work: true, handoff: noop, exit: () => {}, startMessage: () => {}, sendMessage: noop, progress: noop, sendFile: noop, react: noop, sendSticker: noop, schedule: noop, listSchedules: noop, cancelSchedule: noop, listThreads: noop, requestInput: noop, requestDecision: noop, showUi: noop } as never, threadId: "w1", deps: {} }).map((t) => t.name);
      assert.ok(!workNames.includes("mail_unsubscribe") && !workNames.includes("work_share") && workNames.includes("schedule"), `work tools: ${workNames.join(",")}`);
      const plainNames = toolCatalog({ tools: { handoff: noop, exit: () => {}, startMessage: () => {}, sendMessage: noop, progress: noop, sendFile: noop, react: noop, sendSticker: noop, schedule: noop, listSchedules: noop, cancelSchedule: noop, listThreads: noop, requestInput: noop, requestDecision: noop, showUi: noop } as never, threadId: "t1", deps: {} }).map((t) => t.name);
      assert.ok(plainNames.includes("work_share"));
      const fakeRecall = { name: "recall", description: "", shape: {}, run: async () => [{ path: "finance/x.md" }, { path: "research/y.md" }, { path: "taste/vn/z.md" }] } as never;
      const wr = workRecall(fakeRecall, "w1");
      assert.deepEqual(await wr.run({ source: "memory", query: "q" }), [{ path: "research/y.md" }]);
      assert.ok(/personal memory/.test(JSON.stringify(await wr.run({ source: "memory", path: "./finance/x.md" }))));
      assert.ok(/only its own conversation/.test(JSON.stringify(await wr.run({ all_threads: true }))));
      assert.ok(/only its own conversation/.test(JSON.stringify(await wr.run({ thread: "other" }))));
      assert.ok(Array.isArray(await wr.run({ thread: "w1" })));
      assert.equal(isPersonalPath("research/a.md"), false);
      const share = toolCatalog({ tools: { handoff: noop, exit: () => {}, startMessage: () => {}, sendMessage: noop, progress: noop, sendFile: noop, react: noop, sendSticker: noop, schedule: noop, listSchedules: noop, cancelSchedule: noop, listThreads: noop, requestInput: noop, requestDecision: noop, showUi: noop } as never, threadId: "t1", deps: {} }).find((t) => t.name === "work_share")!;
      await share.run({ path: "taste/vn/z.md" });
      assert.equal(isPersonalPath("taste/vn/z.md"), false);
      assert.equal(isPersonalPath("taste/vn/other.md"), true);
  passed = true;
} finally {
  await finish(passed);
}
