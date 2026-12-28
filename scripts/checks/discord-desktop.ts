// Checks: the fixed Discord desktop read (parsers and the step flow against a fake CuaDriver). Run alone: node scripts/checks/discord-desktop.ts.
import assert from "node:assert/strict";
import { backTo, discordScan, parseMessages, parseOptions, sinceKey } from "../../src/media/discord-desktop.ts";
import { finish } from "../check-light.ts";

let passed = false;
try {

const tree = `window_id=1 pid=2 elements=9 snapshot_id=s00000009 ui_tree_revision=1
- [0] AXWindow "#news | Acme - Discord" [actions=[raise]]
  - AXGroup "news (채널)"
    - AXHeading "news 채팅"
    - AXList "news의 메시지"
      - AXGroup "Bot 앱 , v1.2 "quoted" release
second line , 2026. 12. 17. 오전 5:05"
        - AXGroup "Bot 앱 , v1.2 "quoted" release
second line , 2026. 12. 17. 오전 5:05" [help="반응 1개"]
          - AXHeading "Bot 앱 2026. 12. 17. 오전 5:05"
      - AXGroup "Ann , hello , 오전 10:47"
        - AXGroup "Ann , hello , 오전 10:47"
          - AXHeading "Ann 오전 10:47"`;

const now0 = new Date();
const ann = `Ann ${now0.getFullYear()}. ${now0.getMonth() + 1}. ${now0.getDate()}. 오전 10:47`;
const msgs = parseMessages(tree);
assert.deepEqual(msgs.map((m) => m.key), ["Bot 앱 2026. 12. 17. 오전 5:05", ann], "a time-only heading is today's");
assert.ok(msgs[0]?.text.includes('"quoted" release\nsecond line'), "multi-line body with quotes is kept whole");
assert.ok(!msgs[0]?.text.includes("AXGroup"), "outer group does not swallow the inner one");

assert.deepEqual(sinceKey(msgs, "Bot 앱 2026. 12. 17. 오전 5:05").messages.map((m) => m.key), [ann]);
assert.equal(sinceKey(msgs, ann).messages.length, 0);
assert.equal(sinceKey(msgs, "gone").more, true);

// a key read as "어제 …" must still match the next day, when Discord shows the full date
const day1 = new Date(2026, 11, 21, 12, 0);
const day2 = new Date(2026, 11, 22, 12, 0);
const rel = `- AXGroup "P , hi , 어제 오전 2:08"\n  - AXHeading "P 어제 오전 2:08"`;
const abs = `- AXGroup "P , hi , 2026. 12. 20. 오전 2:08"\n  - AXHeading "P 2026. 12. 20. 오전 2:08"`;
const k1 = parseMessages(rel, day1)[0]?.key;
assert.equal(k1, "P 2026. 12. 20. 오전 2:08");
assert.equal(sinceKey(parseMessages(abs, day2), k1).more, false, "yesterday key matches the dated key a day later");
assert.equal(parseMessages(`- AXGroup "Q , x , 오늘 오후 1:00"\n  - AXHeading "Q 오늘 오후 1:00"`, day2)[0]?.key, "Q 2026. 12. 22. 오후 1:00");
// a time-only key read today matches tomorrow's "어제 …" heading
const k2 = parseMessages(`- AXGroup "D , x , 오전 12:57"\n  - AXHeading "D 오전 12:57"`, day1)[0]?.key;
assert.equal(sinceKey(parseMessages(`- AXGroup "D , x , 어제 오전 12:57"\n  - AXHeading "D 어제 오전 12:57"`, day2), k2).more, false);

// a follow-up by the same author has no heading: it takes the author and date of the message above
const followUp = `- AXGroup "Ann tag , first

post , 2026. 12. 12. 오전 10:14"
  - AXSplitter "2026년 12월 12일"
  - AXGroup "Ann tag , first

post , 2026. 12. 12. 오전 10:14" [help="반응 1개"]
    - AXHeading "Ann tag 2026. 12. 12. 오전 10:14"
- AXGroup "Ann tag , second
line , 오전 10:15"
  - AXGroup "Ann tag , second
line , 오전 10:15" [help="반응 1개"]
    - AXStaticText = "second"`;
assert.deepEqual(parseMessages(followUp, day2).map((m) => m.key), ["Ann tag 2026. 12. 12. 오전 10:14", "Ann tag 2026. 12. 12. 오전 10:15"]);

// a reply has the quoted message between its group and its heading: the key is still the replier's own
const reply = `${followUp}
- AXGroup "Bob 님이 Ann 님에게 답장 , sure , 오전 10:20"
  - AXGroup "Bob 님이 Ann 님에게 답장 , sure , 오전 10:20"
    - [5] AXButton "Ann" [actions=[press]]
    - AXStaticText = "second"
    - AXHeading "Bob 2026. 12. 13. 오전 10:20"`;
assert.equal(parseMessages(reply, day2).at(-1)?.key, "Bob 2026. 12. 13. 오전 10:20");

assert.deepEqual(parseOptions(`- [4] AXStaticText = "news, 공지 채널, Acme" [id=qs-option-0 actions=[pick,press]]`), [{ row: "4", text: "news, 공지 채널, Acme" }]);
assert.deepEqual(backTo("#news | Acme - Discord"), { query: "news", match: "Acme" });
assert.deepEqual(backTo("@Someone - Discord"), { query: "Someone", match: "Someone" });

// Flow against a fake driver: the window title follows the last clicked option.
const listText = `- Discord (pid 2) "@Someone - Discord" [window_id: 1] [off-screen]structuredContent: {"windows":[{"bounds":{"height":736,"width":1164,"x":34,"y":-910}}]}`;
const run = async (locked: boolean, otherSpace = false, blank = false, pages: string[] = [tree], markRead = false, after?: string, refuse: string[] = []) => {
  const calls: string[] = [];
  let page = 0;
  let marks = 0;
  let title = "@Someone - Discord";
  let typed = "";
  const result = await discordScan([{ query: "news", match: "Acme", ...(after ? { after } : {}) }, { query: "missing" }], async (tool, args) => {
    calls.push(tool);
    if (tool === "press_key" && title.startsWith("#news") && typed === "news") marks++;
    if (tool === "scroll") page = Math.min(page + 1, pages.length - 1);
    if (tool === "list_windows") return { text: listText, isError: false };
    if (tool === "agent_display") return { text: args["action"] === "create" ? `structuredContent: {"display_id":7,"height":900,"width":1400,"x":-1400,"y":0}` : "ok", isError: false };
    if (tool === "run_steps") {
      // like CuaDriver, a batch holding a tool it does not allow is refused before anything runs
      const refused = (args["steps"] as { tool: string }[]).find((s) => refuse.includes(s.tool) || !["click", "hover", "set_value", "type_text", "press_key", "scroll", "drag"].includes(s.tool));
      if (refused) return { text: `run_steps rejected before running anything: \`${refused.tool}\` cannot run in a batch`, isError: true };
      typed = String(((args["steps"] as { args: { text?: string } }[])[1]?.args.text) ?? "");
      return { text: "ok", isError: false };
    }
    if (tool === "click") {
      title = typed === "news" ? "#news | Acme - Discord" : "@Someone - Discord";
      return { text: "ok", isError: false };
    }
    if (tool === "get_window_state") {
      if (locked) return { text: "background_input status screen_locked", isError: true };
      if (otherSpace && !calls.includes("agent_display")) return { text: "0 of 0 elements match query \"AXHeading\".\nThis window is on another Space", isError: true };
      if (args["query"] === "qs-option") {
        const opts = typed === "news" ? `- [4] AXStaticText = "news, 공지 채널, Acme" [id=qs-option-0 actions=[pick,press]]` : typed === "Someone" ? `- [4] AXStaticText = "Someone, 사용자" [id=qs-option-0 actions=[pick,press]]` : "";
        return { text: `snapshot_id=s1\n${opts}`, isError: false };
      }
      // like CuaDriver, a query keeps only the matching lines, so multi-line labels survive only without one
      if (args["query"] === undefined) return { text: blank ? `- [0] AXWindow "${title}"` : pages[page]!, isError: false };
      return { text: `snapshot_id=s2\n- [0] AXWindow "${title}"`, isError: false };
    }
    return { text: "ok", isError: false };
  }, async () => {}, markRead);
  return { result, calls, marks };
};

const locked = await run(true);
assert.equal(locked.result.locked, true);
assert.ok(!locked.calls.includes("agent_display"), "a locked screen gets no virtual display");

const open = await run(false);
assert.equal(open.result.locked, false);
if (!open.result.locked) {
  assert.equal(open.result.channels[0]?.title, "#news | Acme - Discord");
  assert.equal(open.result.channels[0]?.last, ann);
  assert.match(open.result.channels[1]?.error ?? "", /no Quick Switcher option/);
  assert.equal(open.result.restored, true);
  assert.deepEqual(open.result.notes, []);
}
assert.equal(open.calls.filter((c) => c === "agent_display").length, 2, "display created and removed");
assert.equal(open.calls.filter((c) => c === "set_window_frame").length, 2, "window moved and put back");

// a step the driver refuses is reported with its reason, not as a missing channel
const refusedRun = await run(false, false, false, [tree], false, undefined, ["press_key"]);
if (!refusedRun.result.locked) assert.match(refusedRun.result.channels[0]?.error ?? "", /could not open the Quick Switcher: .*cannot run in a batch/);

// a window on another Space reads empty before it is moved: that is not a lock
const space = await run(false, true);
assert.equal(space.result.locked, false, "another Space is not a locked screen");
if (!space.result.locked) assert.equal(space.result.channels[0]?.last, ann);

// a channel opens at its first unread message: the read goes on down to the newest one, overlap read once
const at = (n: number) => `- AXGroup "U${n} , m${n} , 2026. 12. 20. 오전 1:0${n}"\n  - AXHeading "U${n} 2026. 12. 20. 오전 1:0${n}"`;
const long = await run(false, false, false, [[1, 2], [2, 3], [3, 4]].map((p) => p.map(at).join("\n")));
if (!long.result.locked) {
  const read = long.result.channels[0];
  assert.deepEqual(read?.messages.map((m) => m.key.slice(0, 2)), ["U1", "U2", "U3", "U4"]);
  assert.equal(read?.last, "U4 2026. 12. 20. 오전 1:04");
  assert.equal(read?.rest, undefined, "the bottom was reached");
}

// a channel where nothing could be read is an error, not "no new messages"
const empty = await run(false, false, true);
if (!empty.result.locked) assert.match(empty.result.channels[0]?.error ?? "", /no messages could be read/);

// marking read is opt-in and only for a channel read to its newest message with no gap: it would hide what was missed
assert.equal(open.marks, 0, "no mark unless asked");
const marked = await run(false, false, false, [tree], true);
assert.equal(marked.marks, 1);
if (!marked.result.locked) assert.equal(marked.result.channels[0]?.markSent, true);
assert.equal((await run(false, false, false, [tree], true, "gone")).marks, 0, "a gap since the last read is not marked");
assert.equal((await run(false, false, true, [tree], true)).marks, 0, "an unreadable channel is not marked");
const endless = Array.from({ length: 60 }, (_, i) => `- AXGroup "U , m${i} , 2026. 12. 20. 오전 1:00"\n  - AXHeading "U 2026. 12. 20. 오전 1:00"`);
assert.equal((await run(false, false, false, endless, true)).marks, 0, "a channel not read to the newest message is not marked");

// two behaviours of the real app that a page list alone cannot show: where a channel opens, and an old copy shown first
const visit = async (opens: number, pages: string[], after: string, stalePage?: string) => {
  let visits = 0;
  let page = opens;
  let title = "@Someone - Discord";
  let typed = "";
  const marksAt: number[] = [];
  const result = await discordScan([{ query: "news", match: "Acme", after }], async (tool, args) => {
    const ok = (text: string) => ({ text, isError: false });
    if (tool === "list_windows") return ok(listText);
    if (tool === "agent_display") return ok(`{"display_id":7,"height":900,"width":1400,"x":-1400,"y":0}`);
    if (tool === "run_steps") typed = String((args["steps"] as { args: { text?: string } }[])[1]?.args.text);
    if (tool === "scroll") page = Math.max(0, Math.min(pages.length - 1, page + (args["direction"] === "up" ? -1 : 1)));
    if (tool === "press_key" && title.startsWith("#news")) marksAt.push(visits);
    if (tool === "click") {
      title = typed === "news" ? "#news | Acme - Discord" : "@Someone - Discord";
      if (typed === "news") visits++;
      page = opens;
    }
    if (tool !== "get_window_state") return ok("ok");
    if (args["query"] === "qs-option") return ok(`snapshot_id=s1\n- [4] AXStaticText = "${typed === "news" ? "news, 공지 채널, Acme" : "Someone, 사용자"}" [id=qs-option-0 actions=[press]]`);
    if (args["query"] !== undefined) return ok(`- [0] AXWindow "${title}"`);
    return ok(stalePage !== undefined && visits === 1 ? stalePage : pages[page]!);
  }, async () => {}, true);
  if (result.locked) throw new Error("not locked");
  return { read: result.channels[0]!, marksAt };
};
const key = (n: number) => `U${n} 2026. 12. 20. 오전 1:0${n}`;
const up = await visit(2, [[1, 2], [3, 4], [5, 6]].map((p) => p.map(at).join("\n")), key(1));
assert.deepEqual(up.read.messages.map((m) => m.key), [2, 3, 4, 5, 6].map(key), "a channel opened at its newest message is read back up to the last key");
assert.equal(up.read.more, undefined);
const old = await visit(0, [[1, 2].map(at).join("\n")], key(1), at(1));
assert.deepEqual(old.read.messages.map((m) => m.key), [key(2)], "a channel that showed nothing new is looked at again");
assert.deepEqual(old.marksAt, [2], "it is marked read only after the second look");
// a page can open in the middle of one author's run, with no date on screen: the date comes from the message above, not from today
const run2 = `- AXGroup "U1 , more , 오전 1:02"\n  - AXGroup "U1 , more , 오전 1:02"\n    - AXStaticText = "more"`;
const run2Key = "U1 2026. 12. 20. 오전 1:02";
const down = await run(false, false, false, [at(1), run2]);
if (!down.result.locked) assert.equal(down.result.channels[0]?.last, run2Key, "paging down, the message above is the last one read");
const mid = await visit(1, [`${at(1)}\n${run2}`, `${run2}\n${at(3)}`], run2Key);
assert.deepEqual(mid.read.messages, [{ key: key(3), text: "U3 , m3 , 2026. 12. 20. 오전 1:03" }], "paging up, a guessed date is corrected and the last key is found");
assert.equal(mid.read.more, undefined);
// the guess carries over to the next page down, and is settled for the whole run
const run3 = run2.replaceAll("1:02", "1:03");
const chain = await visit(1, [`${at(1)}\n${run2}`, run2, run3], key(1));
assert.deepEqual(chain.read.messages.map((m) => m.key), [run2Key, "U1 2026. 12. 20. 오전 1:03"], "a run read over two pages below its heading gets the heading's date");
assert.equal(chain.read.last, "U1 2026. 12. 20. 오전 1:03");
passed = true;
} finally {
  await finish(passed);
}
