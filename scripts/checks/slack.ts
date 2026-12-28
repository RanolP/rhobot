// Checks: the Slack interface. Its live talk, guests and kept state: slack-talk, slack-guest, kept. Run alone:
// node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import type { Event } from "../../src/orchestrator/event.ts";
import { finish } from "../check-light.ts";

let passed = false;
try {
    // Slack: a guest answer cannot ping a channel, Telegram HTML becomes mrkdwn, and the bot's own mention leaves the question.
    {
      const { htmlToSlack, slackRichText,slackToPlain, slackRule, slackButtons, slackDecision, loungeCron, seoulClock, missingScopes } = await import("../../src/interfaces/slack.ts");
      // A restart names every missing scope at once: the token seen on the day the lounge could not join lacked these two.
      const seenScopes = "app_mentions:read,chat:write,im:write,reactions:write,im:history,im:read,channels:history,groups:history,users:read";
      assert.deepEqual(missingScopes(seenScopes, true), ["chat:write.customize", "files:write", "files:read", "code_channels:manage", "channels:join", "channels:read"]);
      assert.deepEqual(missingScopes(seenScopes, false), ["chat:write.customize", "files:write", "files:read", "code_channels:manage"]);
      // A code channel is one lasting guest thread: its next message goes on in the open one, its answers land in the channel
      // itself, and only a real mention elsewhere is offered a new channel.
      {
        const { createSlack, isCodeChannel } = await import("../../src/interfaces/slack.ts");
        const { codeChannelTool } = await import("../../src/threads/code-channel.ts");
        const { isGuestOrigin: guestOrigin } = await import("../../src/threads/origins.ts");
        assert.equal(guestOrigin({ interface: "Slack", address: "code:C9" }), true);
        assert.equal(isCodeChannel({ channel: { properties: { record_channel: { record_type: "agent_channel" } } } }), true);
        assert.equal(isCodeChannel({ channel: { properties: {} } }), false);
        const said = { source: "Slack", type: "slack.mention", payload: { channel: "C9", codeChannel: true, guest: true, text: "q" } } as never;
        assert.deepEqual(slackRule(() => "main-1", () => {}, () => undefined).evaluate(said), { route: { newThread: { interface: "Slack", address: "code:C9" } } });
        assert.deepEqual(slackRule(() => "main-1", () => {}, (a) => (a === "code:C9" ? "t9" : undefined)).evaluate(said), { route: { thread: "t9" } });
        const asked: unknown[] = [];
        const open = async (r: unknown) => (asked.push(r), { channel: "C9" });
        await codeChannelTool({ type: "slack.mention", payload: { channel: "C1", messageId: "1.2", threadTs: "1.0", asker: "kim" } }, open).openCodeChannel?.("n", "b");
        assert.deepEqual(asked, [{ channel: "C1", messageId: "1.2", name: "n", brief: "b", threadTs: "1.0", asker: "kim" }]);
        for (const off of [{ codeChannel: true }, { chatter: true }]) assert.deepEqual(codeChannelTool({ type: "slack.mention", payload: { channel: "C1", messageId: "1.2", ...off } }, open), {});
        const { iface } = createSlack({ botToken: "t", appToken: "a", log: () => {} });
        const realFetch = globalThis.fetch;
        const sent: { url: string; body: URLSearchParams }[] = [];
        globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
          sent.push({ url: String(url), body: new URLSearchParams(String(init?.body)) });
          return new Response(JSON.stringify({ ok: true, ts: "2.0" }));
        }) as typeof fetch;
        try {
          await iface.deliver({ type: "message", payload: { text: "답" } } as never, { address: "code:C9" } as never);
          const post = sent.find((s) => s.url.endsWith("chat.postMessage"));
          assert.deepEqual([post?.body.get("channel"), post?.body.get("thread_ts")], ["C9", null]);
        } finally {
          globalThis.fetch = realFetch;
        }
      }
      // The progress tool's steps show in the owner's DM as one message updated in place, and leave when the answer comes: the
      // answer takes their place while the user is still looking, and is posted anew (it notifies) when they have been up a while.
      {
        const { createSlack } = await import("../../src/interfaces/slack.ts");
        const { ResourceBroker } = await import("../../src/orchestrator/resources.ts");
        const { KeptMap } = await import("../../src/durable/kept.ts");
        const realNow = Date.now;
        const realFetch = globalThis.fetch;
        const calls: string[] = [];
        let refuse = "";
        globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
          const method = String(url).split("/").pop() ?? "";
          const body = new URLSearchParams(String(init?.body));
          if (method.startsWith("chat.")) calls.push(`${method} ${body.get("ts") ?? body.get("thread_ts")} ${body.get("text") ?? ""}`.trim());
          return new Response(JSON.stringify(method === refuse ? { ok: false, error: "refused" } : { ok: true, ts: "9.0", messages: [{ ts: "1.0", user: "U1" }] }));
        }) as typeof fetch;
        const settle = () => new Promise((r) => setTimeout(r, 20));
        try {
          const maps = new Map<string, InstanceType<typeof KeptMap>>();
          const keep = ((name: string) => maps.get(name) ?? maps.set(name, new KeptMap(name)).get(name)) as never;
          const { iface, start, stop } = createSlack({ botToken: "t", appToken: "a", ownerId: "U1", keep, log: () => {} });
          const broker = new ResourceBroker();
          const steps = broker.handle("k", iface.resources!["draft"]!, "dm:D1", "t1");
          const deliver = (payload: object) => iface.deliver({ type: "message", threadId: "t1", payload } as never, { address: "dm:D1" } as never);
          steps.use({ text: "⏳ 읽기" });
          await settle();
          steps.use({ text: "✅ 읽기" });
          steps.use({ text: "✅ 읽기" });
          await settle();
          // The front's quick answer in between is its own message.
          await deliver({ text: "잠깐", front: true });
          await deliver({ text: "답" });
          steps.release();
          await settle();
          assert.deepEqual(calls.splice(0), ["chat.postMessage 1.0 ⏳ 읽기", "chat.update 9.0 ✅ 읽기", "chat.postMessage 1.0 잠깐", "chat.update 9.0 답"]);
          // An answer right behind the first steps waits for them to land, so none stay beside it.
          steps.use({ text: "⏳ 둘" });
          await deliver({ text: "답 둘" });
          steps.release();
          assert.deepEqual(calls.splice(0), ["chat.postMessage 1.0 ⏳ 둘", "chat.update 9.0 답 둘"]);
          // Up for long: the user may have left, and only a new message notifies them.
          steps.use({ text: "⏳ 셋" });
          await settle();
          Date.now = () => realNow() + 5 * 60_000;
          await deliver({ text: "답 셋" });
          Date.now = realNow;
          steps.release();
          assert.deepEqual(calls.splice(0), ["chat.postMessage 1.0 ⏳ 셋", "chat.delete 9.0", "chat.postMessage 1.0 답 셋"]);
          // A turn that ends without an answer leaves no steps.
          steps.use({ text: "⏳ 넷" });
          await settle();
          steps.release();
          await settle();
          assert.deepEqual(calls.splice(0), ["chat.postMessage 1.0 ⏳ 넷", "chat.delete 9.0"]);
          // Slack refuses the update: the answer still arrives, once.
          steps.use({ text: "⏳ 다섯" });
          await settle();
          refuse = "chat.update";
          await deliver({ text: "답 다섯" });
          steps.release();
          assert.deepEqual(calls.splice(0), ["chat.postMessage 1.0 ⏳ 다섯", "chat.update 9.0 답 다섯", "chat.delete 9.0", "chat.postMessage 1.0 답 다섯"]);
          // Others read a channel: no steps there.
          broker.handle("g", iface.resources!["draft"]!, "guest:C1:1.0", "t2").use({ text: "⏳ 채널" });
          await settle();
          assert.deepEqual(calls.splice(0), []);
          // Cut by a restart: the next process takes them down.
          steps.use({ text: "⏳ 여섯" });
          await settle();
          refuse = "auth.test";
          await assert.rejects(start(() => undefined));
          stop();
          await settle();
          assert.deepEqual(calls.splice(0), ["chat.postMessage 1.0 ⏳ 여섯", "chat.delete 9.0"]);
        } finally {
          Date.now = realNow;
          globalThis.fetch = realFetch;
        }
      }
      // Right after a restart nothing remembers the talk's thread: a deploy result still goes into the one the owner last wrote
      // in, not under the DM's newest message (the bot's own stray post) or outside any thread.
      {
        const { createSlack } = await import("../../src/interfaces/slack.ts");
        const bot = (ts: string) => ({ ts, user: "B1", bot_id: "B" });
        const owner = (ts: string) => ({ ts, user: "U1" });
        const realFetch = globalThis.fetch;
        /** Where two answers land after a restart, given the channel's threads (each its root and replies). */
        const landing = async (address: string, talks: { ts: string }[][]) => {
          const { iface } = createSlack({ botToken: "t", appToken: "a", ownerId: "U1", log: () => {} });
          const sent: { method: string; thread: string | null }[] = [];
          globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
            const method = String(url).split("/").pop() ?? "";
            const body = new URLSearchParams(String(init?.body));
            sent.push({ method, thread: body.get("thread_ts") });
            const messages = method === "conversations.replies" ? talks.find((t) => t[0]?.ts === body.get("ts")) : talks.map((t) => ({ ...t[0], ...(t.length > 1 ? { latest_reply: t.at(-1)?.ts } : {}) }));
            return new Response(JSON.stringify({ ok: true, ts: "60.0", messages }));
          }) as typeof fetch;
          for (const text of ["배포됐어", "하나 더"]) await iface.deliver({ type: "message", payload: { text } } as never, { address } as never);
          assert.equal(sent.filter((s) => s.method === "conversations.history").length, 1);
          return sent.filter((s) => s.method === "chat.postMessage").map((s) => s.thread);
        };
        try {
          // An agent DM's thread has the bot's own root.
          assert.deepEqual(await landing("dm:D1", [[bot("50.0")], [owner("30.0"), bot("31.0")], [bot("10.0"), owner("39.0"), bot("40.0")]]), ["10.0", "10.0"]);
          // The bot's later reply in an old thread does not outrank what the owner wrote since.
          assert.deepEqual(await landing("dm:D1", [[owner("35.0")], [bot("10.0"), owner("20.0"), bot("40.0")]]), ["35.0", "35.0"]);
          // A code channel follows a person's reply into its thread, and answers a top-level message in the channel itself.
          assert.deepEqual(await landing("code:C9", [[owner("30.0")], [owner("10.0"), bot("11.0"), owner("40.0")]]), ["10.0", "10.0"]);
          assert.deepEqual(await landing("code:C9", [[owner("30.0"), bot("31.0")], [owner("10.0"), owner("20.0")]]), [null, null]);
        } finally {
          globalThis.fetch = realFetch;
        }
      }
      // A sent file is uploaded into the question's thread with its caption; before, only the caption or "[파일 name]" showed.
      {
        const { createSlack } = await import("../../src/interfaces/slack.ts");
        const { iface } = createSlack({ botToken: "t", appToken: "a", log: () => {} });
        const file = { type: "file", payload: { content: "a,b", fileName: "x.csv", caption: "<b>표</b>", text: "[파일 x.csv]" } };
        const realFetch = globalThis.fetch;
        let denied = false;
        const sent: { url: string; body: string }[] = [];
        globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
          sent.push({ url: String(url), body: init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : String(init?.body) });
          return new Response(JSON.stringify(denied && String(url).includes("getUploadURL") ? { ok: false, error: "missing_scope" } : { ok: true, upload_url: "https://up.test/1", file_id: "F1" }));
        }) as typeof fetch;
        try {
          await iface.deliver(file as never, { address: "guest:C1:1.2" } as never);
          assert.deepEqual(sent.map((s) => s.url.split("/").pop()), ["files.getUploadURLExternal", "1", "files.completeUploadExternal"]);
          assert.equal(sent[1]?.body, "a,b");
          const done = JSON.parse(sent[2]?.body ?? "{}") as Record<string, unknown>;
          assert.deepEqual([done["channel_id"], done["thread_ts"], done["initial_comment"], done["files"]], ["C1", "1.2", "*표*", [{ id: "F1", title: "x.csv" }]]);
          // Without the scope the text still arrives and says the file is missing.
          denied = true;
          sent.length = 0;
          await iface.deliver(file as never, { address: "guest:C1:1.2" } as never);
          assert.ok(sent.at(-1)?.url.endsWith("chat.postMessage") && new URLSearchParams(sent.at(-1)?.body).get("text")?.includes("a,b"));
        } finally {
          globalThis.fetch = realFetch;
        }
      }
      // Block Kit blocks go out as one message, a refusal names the wrong field, and what is pressed comes back as words.
      {
        const { createSlack, slackPress } = await import("../../src/interfaces/slack.ts");
        const { blocksRefusal } = await import("../../src/threads/slack-blocks.ts");
        const { iface } = createSlack({ botToken: "t", appToken: "a", log: () => {} });
        const realFetch = globalThis.fetch;
        const sent: Record<string, unknown>[] = [];
        let bad = false;
        globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
          if (String(url).endsWith("chat.postMessage")) sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return new Response(JSON.stringify(bad ? { ok: false, error: "invalid_blocks", response_metadata: { messages: ["[ERROR] missing title"] } } : { ok: true }));
        }) as typeof fetch;
        try {
          const chart = [{ type: "data_visualization", title: "t", chart: { type: "pie", segments: [{ label: "a", value: 1 }] } }];
          const message = { type: "message", payload: { text: "요약", blocks: chart } };
          await iface.deliver(message as never, { address: "guest:C1:1.2" } as never);
          assert.deepEqual(sent.map((s) => [s["thread_ts"], s["text"], s["blocks"]]), [["1.2", "요약", chart]]);
          bad = true;
          await assert.rejects(async () => { await iface.deliver(message as never, { address: "guest:C1:1.2" } as never); }, /missing title/);
        } finally {
          globalThis.fetch = realFetch;
        }
        assert.ok(blocksRefusal([{ type: "layout", rows: [{ items: [{ block: { type: "alert" } }] }] }])?.includes("alert"));
        assert.ok(blocksRefusal([{ type: "actions", block_id: "decision:r1", elements: [] }]) !== undefined);
        assert.equal(blocksRefusal([{ type: "section", text: { type: "mrkdwn", text: "a" } }]), undefined);
        const press = (action: Record<string, unknown>, blocks: unknown[] = []) => slackPress({ type: "block_actions", user: { id: "U1" }, channel: { id: "C1" }, message: { ts: "2.0", thread_ts: "1.0", blocks }, actions: [{ action_ts: "3.0", ...action }] });
        assert.deepEqual(press({ action_id: "ask_user_question_submit", value: '{"어디?":"Staging","왜?":""}' }), { user: "U1", channel: "C1", ts: "2.0", threadTs: "1.0", at: "3.0", text: "[질문 답]\n- 어디?: Staging\n- 왜?: (건너뜀)" });
        assert.ok(press({ action_id: "pick", value: "row-3", text: { type: "plain_text", text: "고르기" } })?.text.includes("row-3"));
        assert.equal(press({ action_id: "decision:0", block_id: "decision:r1", value: "deploy" }), undefined);
        assert.equal(press({ action_id: "open" }, [{ type: "actions", elements: [{ type: "button", action_id: "open", url: "https://a.test" }] }]), undefined);
      }
      // An answered question never stands without a reaction: ✅ has landed before 👀 comes off, even when Slack is slow with it.
      {
        const { seenToDone } = await import("../../src/interfaces/slack.ts");
        const on = new Set(["eyes"]);
        let fewest = on.size;
        await seenToDone(async (method, body) => {
          if (method === "reactions.add") await new Promise((r) => setTimeout(r, 5));
          if (method === "reactions.add") on.add(String(body["name"]));
          else on.delete(String(body["name"]));
          fewest = Math.min(fewest, on.size);
        }, "C1", "1.2");
        assert.deepEqual([[...on], fewest], [["white_check_mark"], 1]);
      }
      // A message answered with a reaction alone kept its 👀 for good, as if still being worked on. A refused reaction leaves the 👀.
      {
        const { createSlack } = await import("../../src/interfaces/slack.ts");
        const { iface } = createSlack({ botToken: "t", appToken: "a", ownerId: "U1", log: () => {} });
        const realFetch = globalThis.fetch;
        let refused: string | undefined;
        const calls: string[] = [];
        globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
          const method = String(url).split("/").pop() ?? "";
          const raw = String(init?.body);
          const body = raw.startsWith("{") ? (JSON.parse(raw) as Record<string, unknown>) : Object.fromEntries(new URLSearchParams(raw));
          if (method.startsWith("reactions.")) calls.push(`${method} ${String(body["timestamp"])} ${String(body["name"])}`);
          return new Response(JSON.stringify(refused !== undefined && method === "reactions.add" ? { ok: false, error: refused } : { ok: true, messages: [] }));
        }) as typeof fetch;
        const react = async (emoji: string, address = "guest:C1:1.0") => { await iface.deliver({ type: "reaction", payload: { messageId: "1.2", emoji } } as never, { address } as never); return calls.splice(0); };
        try {
          assert.deepEqual(await react("🙏"), ["reactions.add 1.2 pray", "reactions.remove 1.2 eyes"]);
          assert.deepEqual(await react("👀"), ["reactions.add 1.2 eyes"]);
          // In the owner's DM a 👌 comes before the work: the 👀 stays.
          assert.deepEqual(await react("👌", "dm:D1"), ["reactions.add 1.2 ok_hand"]);
          refused = "message_not_found";
          // Regression caught: a refused or unnameable reaction was swallowed, and the agent was told "Reaction sent.".
          await assert.rejects(() => react("🙏"), /message_not_found/);
          assert.deepEqual(calls.splice(0), ["reactions.add 1.2 pray"]);
          await assert.rejects(() => react("🦄"), /use one of .*👌/);
          await iface.deliver({ type: "reaction", payload: { messageId: "1.2", emoji: "🦄", front: true } } as never, { address: "guest:C1:1.0" } as never);
          assert.deepEqual(calls.splice(0), []);
          // The same reaction asked for twice already stands: that is an answer, not a refusal.
          refused = "already_reacted";
          assert.deepEqual(await react("🙏"), ["reactions.add 1.2 pray", "reactions.remove 1.2 eyes"]);
        } finally {
          globalThis.fetch = realFetch;
        }
      }
      // The lounge speaks on its own only on the plain cron: weekdays 15:00 Seoul, the news on Wednesday, nothing otherwise.
      const at = (iso: string) => Date.parse(iso);
      assert.equal(loungeCron(at("2026-12-21T06:00:00Z")), "chatter"); // Mon 15:00 KST
      assert.equal(loungeCron(at("2026-12-23T06:00:30Z")), "news"); // Wed 15:00 KST
      assert.equal(loungeCron(at("2026-12-21T06:01:00Z")), undefined);
      assert.equal(loungeCron(at("2026-12-21T04:00:00Z")), undefined);
      assert.equal(loungeCron(at("2026-12-26T06:00:00Z")), undefined); // Sat
      let fires = 0;
      for (let t = at("2026-12-21T00:00:00Z"); t < at("2026-12-22T00:00:00Z"); t += 60_000) if (loungeCron(t) !== undefined) fires++;
      assert.equal(fires, 1);
      // A message nobody @mentioned is the bot's only when the judge says so; an unclear answer keeps the bot quiet.
      const { parseAddressed, addressedPrompt, claudeAddressed } = await import("../../src/interfaces/slack-addressed.ts");
      const judged = [{ from: "마리", text: "배포는 금요일이에요", self: true }, { from: "kim", text: "그럼 롤백은요?", fresh: true }];
      assert.equal(parseAddressed('{"addressed": 2}', judged), 1);
      // None, a message already read, one that is not there, no JSON.
      for (const unclear of ['{"addressed": 0}', '{"addressed": 1}', '{"addressed": 9}', "yes"]) assert.equal(parseAddressed(unclear, judged), undefined);
      const judgePrompt = addressedPrompt(judged, "이오치 마리");
      assert.ok(judgePrompt.includes("이오치 마리 (the bot): 배포는 금요일이에요") && judgePrompt.trimEnd().endsWith("[2] kim: 그럼 롤백은요?"));
      let judgeBody = "";
      const judge = claudeAddressed({ oauthToken: "t", fetchImpl: (async (_url: unknown, init?: { body?: unknown }) => { judgeBody = String(init?.body); return new Response(JSON.stringify({ content: [{ type: "text", text: '{"addressed": 1}' }] })); }) as typeof fetch });
      assert.equal(await judge([{ from: "kim", text: "마리야 이거 알아?", fresh: true }], "이오치 마리"), 0);
      assert.ok(judgeBody.includes("마리야 이거 알아?"));
      // 01:00 UTC Monday is 10:00 Monday in Seoul.
      assert.deepEqual(seoulClock(Date.UTC(2026, 11, 14, 1)), { day: "2026-12-14", hour: 10, minute: 600, weekday: 1 });
      // A lounge post without a thread goes to the channel itself.
      const posted = slackRule(() => "main-1", () => {}).evaluate({ source: "Slack", type: "slack.mention", payload: { channel: "C1", guest: true } } as never);
      assert.deepEqual(posted, { route: { newThread: { interface: "Slack", address: "guest:C1" } } });
      // A decision's buttons carry the request and the full option, so the click answers it with no state kept (a long label is cut, the choice is not).
      const long = "아주 ".repeat(30) + "긴 선택지";
      const block = slackButtons({ id: "req-9", options: ["deploy", long] }, { text: "열기", url: "https://x.dev" }) as { block_id: string; elements: { action_id: string; value?: string; url?: string; text: { text: string } }[] };
      assert.equal(block.block_id, "decision:req-9");
      assert.deepEqual(block.elements.map((e) => e.action_id), ["decision:0", "decision:1", "link"]);
      assert.ok((block.elements[1]?.text.text.length ?? 0) <= 75);
      assert.equal(slackButtons(undefined, undefined), undefined);
      const click = slackDecision({ type: "block_actions", user: { id: "U1" }, channel: { id: "D1" }, message: { ts: "9.9", text: "배포할까?" }, actions: [{ action_id: "decision:1", block_id: "decision:req-9", value: block.elements[1]?.value }] });
      assert.deepEqual(click && { requestId: click.requestId, choice: click.choice, channel: click.channel, ts: click.ts }, { requestId: "req-9", choice: long, channel: "D1", ts: "9.9" });
      assert.equal(slackDecision({ type: "block_actions", user: { id: "U1" }, channel: { id: "D1" }, message: { ts: "9.9" }, actions: [{ action_id: "link", block_id: "link:1" }] }), undefined);
      assert.equal(htmlToSlack("<i>한글</i>조사 <b>굵게</b>는 **둘**도"), "_한글_​조사 *굵게*​는 *둘*​도");
      assert.equal(htmlToSlack("앞<b>뒤</b>"), "앞​*뒤*");
      assert.equal(slackRichText("*굵게* 그대로"), undefined);
      assert.deepEqual(slackRichText(htmlToSlack("<i>한글</i>조사 &lt;3 <a href=\"https://x.dev\">글</a>")), { type: "rich_text", elements: [{ type: "rich_text_section", elements: [
        { type: "text", text: "한글", style: { italic: true } }, { type: "text", text: "조사 <3 " }, { type: "link", url: "https://x.dev", text: "글" },
      ] }] });
      // A quote or a code block in a rich_text answer showed its "> " and inline code instead of a quote bar and a code box.
      assert.deepEqual(slackRichText(htmlToSlack("<b>결론</b>은\n<blockquote>인용 <b>둘</b>\n셋</blockquote>\n끝\n<pre><code>a &lt; b\n  c</code></pre>\n뒤")), { type: "rich_text", elements: [
        { type: "rich_text_section", elements: [{ type: "text", text: "결론", style: { bold: true } }, { type: "text", text: "은" }] },
        { type: "rich_text_quote", elements: [{ type: "text", text: "인용 " }, { type: "text", text: "둘", style: { bold: true } }, { type: "text", text: "\n셋" }] },
        { type: "rich_text_section", elements: [{ type: "text", text: "끝" }] },
        { type: "rich_text_preformatted", elements: [{ type: "text", text: "a < b\n  c" }] },
        { type: "rich_text_section", elements: [{ type: "text", text: "뒤" }] },
      ] });
      // A footnote written as "name (url)" or a bare URL under a rich_text answer showed as dead text, not a link.
      assert.equal(htmlToSlack("끊을 수 있어요¹.\n\n¹ 설정 가이드 (https://x.dev/a.html)"), "끊을 수 있어요¹.\n\n¹ <https://x.dev/a.html|설정 가이드>");
      assert.equal(htmlToSlack("[글](https://x.dev/b)"), "<https://x.dev/b|글>");
      assert.equal(htmlToSlack("¹ &lt;https://x.dev/d|가이드&gt; &lt;3"), "¹ <https://x.dev/d|가이드> &lt;3");
      assert.deepEqual(slackRichText(htmlToSlack("<b>콘솔</b>에서 https://x.dev/c.")), { type: "rich_text", elements: [{ type: "rich_text_section", elements: [
        { type: "text", text: "콘솔", style: { bold: true } }, { type: "text", text: "에서 " }, { type: "link", url: "https://x.dev/c" }, { type: "text", text: "." },
      ] }] });
      // One styled word touching a particle sends the whole answer as rich_text: a range or a snake_case name elsewhere in it
      // was struck out or slanted, and a link or code inside bold showed its raw markup.
      assert.deepEqual(slackRichText(htmlToSlack("<b>휴가</b>는 2/5~2/6, 3~5일이고 a_b_c야")), { type: "rich_text", elements: [{ type: "rich_text_section", elements: [
        { type: "text", text: "휴가", style: { bold: true } }, { type: "text", text: "는 2/5~2/6, 3~5일이고 a_b_c야" },
      ] }] });
      assert.deepEqual(slackRichText(htmlToSlack("<b><a href=\"https://x.dev/e\">글</a>과 <code>k</code> <i>셋</i></b>을 <s>뺌</s>")), { type: "rich_text", elements: [{ type: "rich_text_section", elements: [
        { type: "link", url: "https://x.dev/e", text: "글", style: { bold: true } }, { type: "text", text: "과 ", style: { bold: true } }, { type: "text", text: "k", style: { bold: true, code: true } },
        { type: "text", text: " ", style: { bold: true } }, { type: "text", text: "셋", style: { bold: true, italic: true } }, { type: "text", text: "을 " }, { type: "text", text: "뺌", style: { strike: true } },
      ] }] });
      assert.equal(htmlToSlack("<b>결론</b> <a href=\"https://x.dev/a\">글</a> <code>x</code> &lt;3 <!channel> <!here|here> <!subteam^S1>"), "*결론* <https://x.dev/a|글> `x` &lt;3 @channel @here @group");
      assert.equal(slackToPlain("<@UBOT> 이거 <https://a.dev|봐> &amp; 요약", "UBOT"), "이거 봐 (https://a.dev) & 요약");
      // A permalink names its message: p + 16 digits is the ts with the dot after ten; thread_ts names the thread a reply sits in.
      const { parsePermalink } = await import("../../src/interfaces/slack.ts");
      assert.deepEqual(parsePermalink("https://team.slack.com/archives/C0ABC/p1797394048410839"), { channel: "C0ABC", ts: "1797394048.410839" });
      assert.deepEqual(parsePermalink("https://team.slack.com/archives/C0ABC/p1797394048410839?thread_ts=1797390000.000100&cid=C0ABC"), { channel: "C0ABC", ts: "1797394048.410839", threadTs: "1797390000.000100" });
      assert.equal(parsePermalink("https://team.slack.com/messages/general"), undefined);
      // A channel link reads the channel's latest talk, oldest first; before, only a message whose link was at hand could be read.
      {
        const { createSlack } = await import("../../src/interfaces/slack.ts");
        const slack = createSlack({ botToken: "t", appToken: "a", log: () => {} });
        const realFetch = globalThis.fetch;
        const asked: string[] = [];
        globalThis.fetch = (async (url: unknown) => {
          asked.push(String(url).split("/").pop() ?? "");
          return new Response(JSON.stringify({ ok: true, messages: [{ ts: "2.0", username: "b", text: "둘" }, { ts: "1.0", username: "a", text: "하나", reply_count: 3, reactions: [{ name: "white_check_mark", count: 2, users: ["U1", "U2"] }] }] }));
        }) as typeof fetch;
        try {
          const got = (await slack.read("https://team.slack.com/archives/C0ABC")) as { messages: { text: string; ts?: string; replies?: number; reactions?: string[] }[] };
          assert.deepEqual(got.messages.map((m) => [m.text, m.ts, m.replies, m.reactions]), [["하나", "1.0", 3, ["white_check_mark 2"]], ["둘", "2.0", undefined, undefined]]);
          await slack.read("https://team.slack.com/archives/C0ABC/p1797394048410839");
          assert.deepEqual(asked, ["conversations.history", "conversations.replies"]);
        } finally {
          globalThis.fetch = realFetch;
        }
      }
      // A profile photo by id or by name: an exact name wins, an ambiguous one is asked back, and the bot token stays off the photo's CDN.
      {
        const { createSlack } = await import("../../src/interfaces/slack.ts");
        const slack = createSlack({ botToken: "t", appToken: "a", log: () => {} });
        const realFetch = globalThis.fetch;
        const member = (id: string, name: string, extra: object = {}) => ({ id, name: id.toLowerCase(), profile: { display_name: name, image_512: `https://cdn.test/${id}.png` }, ...extra });
        const [kim, kimchi, gone] = [member("U0000001", "Kim"), member("U0000002", "Kimchi"), member("U0000003", "Kim", { deleted: true })];
        const photoInits: unknown[] = [];
        globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
          if (String(url).startsWith("https://cdn.test/")) {
            photoInits.push(init);
            return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } });
          }
          if (String(url).endsWith("users.info")) return new Response(JSON.stringify({ ok: true, user: kimchi }));
          const second = String(init?.body).includes("cursor=next");
          return new Response(JSON.stringify({ ok: true, members: second ? [kimchi, gone] : [kim], response_metadata: { next_cursor: second ? "" : "next" } }));
        }) as typeof fetch;
        try {
          assert.deepEqual((await slack.profile("<@U0000002>")).photo, { data: "AQID", mimeType: "image/png" });
          assert.equal((await slack.profile("@kim")).user.id, "U0000001");
          assert.equal((await slack.profile("chi")).user.id, "U0000002");
          await assert.rejects(slack.profile("ki"), /U0000001.*U0000002/);
          await assert.rejects(slack.profile("lee"), /no Slack member/);
          assert.deepEqual(photoInits, [undefined, undefined, undefined]);
        } finally {
          globalThis.fetch = realFetch;
        }
      }
      // An image in Slack: its message (subtype file_share) is heard, its text names the file, and slack_image opens it. Before, a picture was dropped without a word.
      {
        const { createSlack, slackImageUrl } = await import("../../src/interfaces/slack.ts");
        const [realFetch, realSocket] = [globalThis.fetch, globalThis.WebSocket];
        const png = { id: "F1", name: "chart.png", mimetype: "image/png", size: 10, url_private: "https://files.slack.com/F1.png", channels: ["C1"] };
        let hear: ((msg: { data: string }) => void) | undefined;
        let page = false;
        const auth: unknown[] = [];
        globalThis.fetch = (async (url: unknown, init?: { headers?: Record<string, string> }) => {
          if (String(url).startsWith("https://files.slack.com/")) {
            auth.push(init?.headers?.["Authorization"]);
            return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": page ? "text/html" : "image/png" } });
          }
          return new Response(JSON.stringify({ ok: true, url: "wss://x.test/", user_id: "UBOT", file: png, messages: [{ ts: "1.0", username: "a", text: "이거", files: [png, { id: "F2", name: "a.pdf", mimetype: "application/pdf" }] }] }));
        }) as typeof fetch;
        globalThis.WebSocket = class {
          addEventListener(type: string, fn: (msg: { data: string }) => void) {
            if (type === "message") hear = fn;
          }
          send() {}
          close() {}
        } as unknown as typeof WebSocket;
        const slack = createSlack({ botToken: "t", appToken: "a", ownerId: "U1", log: () => {} });
        try {
          const got: { type: string; payload?: unknown }[] = [];
          await slack.start(((_s: string, e: { type: string; payload?: unknown }) => void got.push(e)) as never);
          hear?.({ data: JSON.stringify({ type: "events_api", payload: { event: { type: "message", subtype: "file_share", channel_type: "im", channel: "D1", user: "U1", ts: "2.0", text: "", files: [png] } } }) });
          await new Promise((r) => setTimeout(r, 10));
          assert.deepEqual(got.map((e) => [e.type, (e.payload as { text: string }).text]), [["slack.message", "[이미지: chart.png (slack_image F1)]"]]);
          const read = (await slack.read("https://team.slack.com/archives/C1/p1797394048410839")) as { messages: { text: string }[] };
          assert.equal(read.messages[0]?.text, "이거\n[이미지: chart.png (slack_image F1)]\n[파일: a.pdf]");
          assert.deepEqual(await slack.image("F1", "C1"), { name: "chart.png", data: "AQID", mimeType: "image/png" });
          assert.deepEqual(auth, ["Bearer t"]);
          await assert.rejects(slack.image("F1", "C2"), /not shared in this channel/);
          page = true;
          await assert.rejects(slack.image("F1"), /text\/html/);
        } finally {
          slack.stop();
          globalThis.fetch = realFetch;
          globalThis.WebSocket = realSocket;
        }
        // Too large or a type no model takes: Slack's own copy. The token never goes to another host.
        const thumb = "https://files.slack.com/t.png";
        assert.equal(slackImageUrl({ ...png, original_w: 4000, thumb_1024: thumb }), thumb);
        assert.equal(slackImageUrl({ ...png, mimetype: "image/heic", thumb_720: thumb }), thumb);
        assert.equal(slackImageUrl({ ...png, url_private: "https://evil.test/slack.com/x.png" }), undefined);
      }
      // An answer posted from another thread: a link to a reply lands under the thread's first message, and a credential is never posted.
      {
        const { createSlack } = await import("../../src/interfaces/slack.ts");
        const realFetch = globalThis.fetch;
        const posts: Record<string, unknown>[] = [];
        globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
          if (String(url).endsWith("chat.postMessage")) posts.push(Object.fromEntries(new URLSearchParams(String(init?.body))));
          return new Response(JSON.stringify({ ok: true, ts: "9.000001", messages: [{ ts: "1797394048.410839", thread_ts: "1797394000.000001", text: "질문" }] }));
        }) as typeof fetch;
        try {
          const slack = createSlack({ botToken: "t", appToken: "a", ownerId: "U1", log: () => {} });
          const link = "https://team.slack.com/archives/C1/p1797394048410839";
          assert.deepEqual(await slack.reply(link, "<b>답</b>"), { posted: "https://team.slack.com/archives/C1/p9000001?thread_ts=1797394000.000001&cid=C1" });
          assert.deepEqual(posts.map((p) => [p["channel"], p["thread_ts"], p["text"]]), [["C1", "1797394000.000001", "*답*"]]);
          await assert.rejects(slack.reply(link, `xoxb-${"1234567890-".repeat(3)}abcdefghijklmnop`), /not posted/);
          await assert.rejects(slack.reply("https://team.slack.com/archives/C1", "답"), /permalink/);
          assert.equal(posts.length, 1);
        } finally {
          globalThis.fetch = realFetch;
        }
      }
      // The owner's DM hands out the search token under assistant_thread, a mention at the top: with only the top read, links to channels the bot is not in failed right after a DM.
      {
        const { createSlack } = await import("../../src/interfaces/slack.ts");
        const [realFetch, realSocket] = [globalThis.fetch, globalThis.WebSocket];
        const tokens: (string | null)[] = [];
        let hear: ((msg: { data: string }) => void) | undefined;
        let searched = "";
        globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
          if (String(url).endsWith("conversations.replies")) return new Response(JSON.stringify({ ok: false, error: "not_in_channel" }));
          if (String(url).endsWith("assistant.search.context")) {
            searched = decodeURIComponent(String(init?.body));
            // As Slack does: a bot's post comes only when bots are asked for.
            if (/include_bots"?[=:]true/.test(searched)) return new Response(JSON.stringify({ ok: true, results: { messages: [{ channel_id: "C0ABC", message_ts: "1797394048.410839", content: "", blocks: [{ type: "image", alt_text: "그래프" }] }] } }));
          }
          if (String(url).endsWith("assistant.search.context")) tokens.push(/action_token"?[=:]"?([\w.-]+)/.exec(String(init?.body))?.[1] ?? null);
          return new Response(JSON.stringify({ ok: true, url: "wss://x.test/", user_id: "UBOT" }));
        }) as typeof fetch;
        globalThis.WebSocket = class {
          addEventListener(type: string, fn: (msg: { data: string }) => void) {
            if (type === "message") hear = fn;
          }
          send() {}
          close() {}
        } as unknown as typeof WebSocket;
        const ring = new Map<string, string>();
        const secrets = { get: async (n: string) => ring.get(n), set: async (n: string, v: string) => void ring.set(n, v) };
        const slack = createSlack({ botToken: "t", appToken: "a", ownerId: "U1", secrets, log: () => {} });
        try {
          await slack.start(() => true);
          const say = (event: Record<string, unknown>) => hear?.({ data: JSON.stringify({ type: "events_api", payload: { event: { user: "U1", text: "hi", ...event } } }) });
          say({ type: "message", channel_type: "im", channel: "D1", ts: "1.0", assistant_thread: { action_token: "dm.1" } });
          await slack.search("q");
          say({ type: "app_mention", channel: "C1", ts: "2.0", action_token: "mention.2" });
          await slack.search("q");
          // After a restart the search works before the owner says anything.
          await createSlack({ botToken: "t", appToken: "a", ownerId: "U1", secrets, log: () => {} }).search("q");
          assert.deepEqual(tokens, ["dm.1", "mention.2", "mention.2"]);
          // A linked bot post in a channel the bot is not in: read with bots included, held to that channel.
          const linked = (await slack.read("https://team.slack.com/archives/C0ABC/p1797394048410839")) as { messages: { text: string }[] };
          assert.deepEqual(linked.messages.map((m) => m.text), ["그래프"]);
          assert.ok(searched.includes("in:<#C0ABC>"), searched);
          await new Promise((r) => setTimeout(r, 10));
        } finally {
          slack.stop();
          globalThis.fetch = realFetch;
          globalThis.WebSocket = realSocket;
        }
      }
      // A mention sent while the bot was restarting is caught up on connect: unanswered ones only, never twice.
      const { missedMentions } = await import("../../src/interfaces/slack.ts");
      const ms = [
        { ts: "10.0", user: "U1", text: "<@UBOT> 안녕" },
        { ts: "11.0", user: "U2", text: "<@UBOT> 답한 거" },
        { ts: "12.0", user: "U3", text: "멘션 아님" },
        { ts: "13.0", user: "U4", text: "<@UBOT> 이미 받은 거" },
        { ts: "14.0", user: "UBOT", text: "<@UBOT> 나" },
      ];
      const replied = { ts: "11.5", user: "UBOT", text: "네" };
      const missed = missedMentions(ms, (m) => (m["ts"] === "11.0" ? [ms[1]!, replied] : [m]), "UBOT", undefined, (ts) => ts === "13.0");
      assert.deepEqual(missed.map((m) => m["ts"]), ["10.0"]);
      const rule = slackRule(() => "main-1", () => {});
      const mention = rule.evaluate({ id: "e1", type: "slack.mention", source: "Slack", payload: { channel: "C1", threadTs: "1.2", guest: true, text: "q" }, createdAt: "" } as Event);
      assert.deepEqual(mention, { route: { newThread: { interface: "Slack", address: "guest:C1:1.2" } } });
      const dm = rule.evaluate({ id: "e2", type: "slack.message", source: "Slack", payload: { channel: "D1", text: "hi" }, createdAt: "" } as Event);
      assert.deepEqual(dm, { route: { thread: "main-1" } });
    }
  passed = true;
} finally {
  await finish(passed);
}
