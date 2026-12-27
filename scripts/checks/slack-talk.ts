// Checks: the bot in a Slack channel's live talk. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { mock } from "node:test";
import { finish } from "../check-light.ts";

let passed = false;
try {
      // A channel is a live chat: the bot answers a talk once it has gone quiet, having read all of it, not each message.
      {
        const { createSlack } = await import("../../src/interfaces/slack.ts");
        const { dueAt, QUIET } = await import("../../src/interfaces/slack-quiet.ts");
        const { KeptMap } = await import("../../src/durable/kept.ts");
        const line = (user: string, ts: string) => ({ ts, user, text: "t" });
        assert.equal(dueAt({ channel: "C", since: 0, last: 1000, said: [line("a", "1"), line("a", "2")] }), 1000 + QUIET.solo);
        assert.equal(dueAt({ channel: "C", since: 0, last: 1000, said: [line("a", "1"), line("b", "2")] }), 1000 + QUIET.group);
        assert.equal(dueAt({ channel: "C", since: 0, last: QUIET.max, said: [line("a", "1"), line("b", "2")] }), QUIET.max);

        const [realFetch, realSocket] = [globalThis.fetch, globalThis.WebSocket];
        let hear: ((msg: { data: string }) => void) | undefined;
        const thread: Record<string, unknown>[] = [];
        globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
          const body = new URLSearchParams(String(init?.body));
          const method = String(url).split("/").pop();
          // Two pages: the latest messages are on the last one.
          const messages = method !== "conversations.replies" ? [] : body.get("cursor") === "p2" ? thread.slice(1) : thread.slice(0, 1);
          return new Response(JSON.stringify({ ok: true, url: "wss://x.test/", user_id: "UBOT", messages, ...(method === "conversations.replies" && body.get("cursor") === null ? { response_metadata: { next_cursor: "p2" } } : {}) }));
        }) as typeof fetch;
        globalThis.WebSocket = class {
          addEventListener(type: string, fn: (msg: { data: string }) => void) {
            if (type === "message") hear = fn;
          }
          send() {}
          close() {}
        } as unknown as typeof WebSocket;
        // The clock moves only here, 10 ms at a time, and whatever that set off is over before it moves on (every reply above is at once).
        mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
        const settled = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
        const wait = async (ms: number) => {
          await settled();
          for (let at = 0; at < ms; at += 10) {
            mock.timers.tick(10);
            await settled();
          }
        };
        const maps = new Map<string, InstanceType<typeof KeptMap>>();
        const keep = ((name: string) => maps.get(name) ?? maps.set(name, new KeptMap(name)).get(name)) as never;
        type Got = { messageId: string; text: string; threadTs: string; addressed?: boolean; threadContext?: { text: string; new?: boolean }[] };
        const got: Got[] = [];
        let judgedNow: number | undefined;
        let judgements = 0;
        const open = () => createSlack({ botToken: "t", appToken: "a", ownerId: "U1", keep, log: () => {}, quiet: { solo: 60, group: 60, max: 5_000 }, addressed: async () => (judgements++, judgedNow) });
        const submit = (_s: string, e: { payload?: unknown }) => void got.push(e.payload as Got);
        const say = (user: string, ts: string, text: string) => {
          const event = { user, ts, text, channel: "C1", thread_ts: "1.0" };
          thread.push(event);
          hear?.({ data: JSON.stringify({ type: "events_api", payload: { event: { ...event, type: text.includes("<@UBOT>") ? "app_mention" : "message", channel_type: "channel" } } }) });
        };
        let slack = open();
        try {
          await slack.start(submit as never);
          thread.push({ user: "U9", ts: "1.0", text: "첫 글" });
          say("U1", "2.0", "<@UBOT> 이거 봐 줘");
          await wait(20);
          say("U2", "3.0", "아 그거 말고");
          await wait(20);
          say("U1", "4.0", "두 번째 거");
          await wait(30);
          assert.equal(got.length, 0);
          await wait(120);
          // One answer for three messages, to the mention, with the whole thread, what is unread marked.
          assert.deepEqual(got.map((g) => [g.messageId, g.text.trim(), g.threadTs]), [["2.0", "이거 봐 줘", "1.0"]]);
          assert.deepEqual(got[0]?.threadContext?.map((l) => [l.text.trim(), l.new === true]), [["첫 글", false], ["이거 봐 줘", true], ["아 그거 말고", true], ["두 번째 거", true]]);
          // People go on among themselves in a thread the bot spoke in: one judgement for all of it, and no answer.
          thread.push({ user: "UBOT", ts: "5.0", text: "답" });
          got.length = 0;
          say("U1", "6.0", "점심?");
          say("U2", "7.0", "좋아");
          await wait(150);
          assert.deepEqual([got.length, judgements], [0, 1]);
          // The judge names the message said to the bot, not simply the last one.
          judgedNow = 7;
          say("U1", "8.0", "마리야 근거는?");
          say("U2", "9.0", "나도 궁금");
          await wait(150);
          assert.deepEqual(got.map((g) => [g.messageId, g.addressed]), [["8.0", true]]);
          // A restart while the talk was still going: the next process answers it, once.
          got.length = 0;
          say("U1", "10.0", "<@UBOT> 하나 더");
          await wait(10);
          slack.stop();
          await wait(120);
          assert.equal(got.length, 0);
          slack = open();
          await slack.start(submit as never);
          await wait(150);
          assert.deepEqual(got.map((g) => g.messageId), ["10.0"]);
        } finally {
          slack.stop();
          mock.timers.reset();
          globalThis.fetch = realFetch;
          globalThis.WebSocket = realSocket;
        }
      }
  passed = true;
} finally {
  await finish(passed);
}
