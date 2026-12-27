// Checks: the local copy of the X bookmarks and the Grok Bot runs around it. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finish } from "../check-light.ts";

let passed = false;
try {
  {
    const dir = await mkdtemp(join(tmpdir(), "rhobot-xbm-"));
    /** A copy that already holds these posts. */
    const seed = (file: string, posts: { url: string; text: string }[]) => writeFileSync(file, posts.map((p) => `${JSON.stringify({ ...p, id: p.url.split("/").at(-1) })}\n`).join(""));
    // Regression caught: the local copy could not be searched by tweet id, so removals could not be checked first.
    const { localBookmarks } = await import("../../src/relay/x-bookmarks-import.ts");
    const f2 = join(dir, "c.jsonl");
    seed(f2, [{ url: "https://x.com/a/status/2130937311437484291", text: "hello" }, { url: "https://x.com/b/status/2118893726189945216", text: "bye" }]);
    const byId = localBookmarks(f2, { query: "2130937311437484291" });
    assert.equal(byId.matched, 1);
    assert.equal(byId.rows[0]!.id, "2130937311437484291");
    // The bookmark inbox lists only what is still on X: a removed bookmark leaves it, the copy keeps it marked.
    const { inboxBookmarks, markRemoved } = await import("../../src/relay/x-bookmarks-import.ts");
    assert.equal(inboxBookmarks(f2, {}).left, 2);
    assert.deepEqual(markRemoved(f2, ["2130937311437484291", "999"]), { marked: 1, unknown: ["999"] });
    const inbox = inboxBookmarks(f2, {});
    assert.deepEqual([inbox.left, inbox.rows.map((r) => r.id)], [1, ["2118893726189945216"]]);
    assert.equal(localBookmarks(f2, { query: "2130937311437484291" }).rows[0]!.removed, true);
    assert.equal(markRemoved(f2, ["2130937311437484291"]).marked, 0);
    // New bookmarks land on top in X's order. A walk cut short goes on from its token, so no hole is left under the rows
    // already added; a removed row met again does not end the walk. The flow counts them per KST day.
    const { bookmarkFlow, bookPull, startPull } = await import("../../src/relay/x-bookmarks-import.ts");
    const post = (id: number) => ({ url: `https://x.com/a/status/${id}`, text: `t${id}` });
    const fNew = join(dir, "new.jsonl");
    seed(fNew, [post(2), post(1)]);
    markRemoved(fNew, ["2"], () => "2026-12-21T15:30:00.000Z");
    const pageOf = (ids: number[], next: string) => ({ ok: true, results: [{ ok: true, data: ids.map((id) => ({ id: String(id), author_id: "9", text: `t${id}` })), includes: { users: [{ id: "9", username: "a" }] }, meta: { next_token: next } }] });
    const pagesByToken: Record<string, object> = { top: pageOf([6, 2, 5], "b"), b: pageOf([4, 3], "c"), c: pageOf([1], "d") };
    // Each page's answer comes on its own, long after the request: the pull lives in the requests and the database, not in a call.
    type Asked = Parameters<Parameters<typeof startPull>[3]>[0];
    const asks: Asked[] = [];
    const ask = async (run: Asked) => { asks.push(run); };
    const book = (n: number, result: unknown) => bookPull(fNew, { at: 0, kind: "read", state: "sent", tokenHash: "", ...asks[n]! }, result, ask, Date.parse("2026-12-22T01:00:00Z"));
    await startPull(fNew, "t1", 1, ask);
    assert.deepEqual(await book(0, pagesByToken.top), { added: 2, pages: 1, caughtUp: false });
    await startPull(fNew, "t1", 5, ask);
    assert.match((await book(1, undefined))?.stopped ?? "", /did not answer/);
    // That page came after all: it still counts, and the pull goes on from it; the same page again changes nothing.
    assert.equal(await book(1, pagesByToken.b), undefined);
    assert.equal(await book(1, pagesByToken.b), undefined);
    assert.deepEqual(await book(2, pagesByToken.c), { added: 2, pages: 2, caughtUp: true });
    assert.deepEqual(asks.map((a) => [a.threadId, a.pull?.next ?? "top"]), [["t1", "top"], ["t1", "b"], ["t1", "c"]]);
    assert.deepEqual(localBookmarks(fNew, {}).rows.map((r) => r.id), ["6", "5", "4", "3", "2", "1"]);
    assert.deepEqual(bookmarkFlow(fNew, 2, Date.parse("2026-12-22T01:00:00Z")), { left: 5, waiting: 0, addedSince: "2026-12-22", days: [{ day: "2026-12-22", added: 4, removed: 1 }, { day: "2026-12-21", added: 0, removed: 0 }] });
    // Regression caught: triaged posts stayed in the inbox until X had dropped them. Queued ones leave it at once (also an id
    // the copy does not have yet); one the Bot fails on goes to the back, and what is queued during a run is kept.
    const { queueRemoval, removalDue, removalQueue, settleRemoval, unqueueRemoval } = await import("../../src/relay/x-bookmarks-import.ts");
    assert.deepEqual(queueRemoval(fNew, ["6", "5", "2"]), { queued: 2, waiting: 2 });
    assert.deepEqual(queueRemoval(fNew, ["6", "5", "6", "2", "77"]), { queued: 1, waiting: 3 });
    assert.deepEqual(inboxBookmarks(fNew, {}).rows.map((r) => r.id), ["4", "3", "1"]);
    assert.deepEqual([bookmarkFlow(fNew, 1).left, bookmarkFlow(fNew, 1).waiting], [3, 3]);
    assert.throws(() => queueRemoval(fNew, ["4", "x.com/a"]), /not a tweet id/);
    queueRemoval(fNew, ["4"]); // while the run that asked for 6 is out
    assert.deepEqual([settleRemoval(fNew, ["6"], undefined), removalQueue(fNew)], [{ removed: [], error: "Grok Bot did not answer" }, ["5", "77", "4", "6"]]);
    const off = (id?: string) => ({ ...(id === undefined ? {} : { tweet_id: id }), data: { data: { bookmarked: false } } });
    // A Bot with the earlier skill takes off only the first id and does not name it: the rest stay queued.
    assert.deepEqual([settleRemoval(fNew, ["5", "77", "4"], { ok: true, steps: [off()] }), removalQueue(fNew)], [{ removed: ["5"] }, ["6", "77", "4"]]);
    assert.match(settleRemoval(fNew, ["6"], { steps: [{ data: { data: { bookmarked: true } } }] }).error ?? "", /true/);
    // Regression caught: a Bot that took off every id but named none was booked as "none came off", so the same ids went out again.
    // One nameless step per id, all off: all are off. One short, or one that failed: which is unknown, so none is booked.
    {
      const fAll = join(dir, "nameless.jsonl");
      seed(fAll, [post(41), post(42)]);
      queueRemoval(fAll, ["41", "42"]);
      assert.deepEqual(settleRemoval(fAll, ["41", "42"], { ok: false, steps: [off(), { ok: false }] }).removed, []);
      assert.deepEqual(settleRemoval(fAll, ["41", "42", "43"], { ok: true, steps: [off(), off()] }).removed, []);
      assert.deepEqual([settleRemoval(fAll, ["41", "42"], { ok: true, steps: [off(), off()] }), removalQueue(fAll)], [{ removed: ["41", "42"] }, []]);
    }
    unqueueRemoval(fNew, ["6"]);
    settleRemoval(fNew, ["6"], undefined); // withdrawn while its run was out: it does not come back
    assert.deepEqual([removalQueue(fNew), inboxBookmarks(fNew, {}).rows.map((r) => r.id), localBookmarks(fNew, { query: "5" }).rows[0]!.removed], [["77", "4"], ["6", "3", "1"], true]);
    // Regression caught: the graph counted only what the Bot had taken off X, so it stood still while the Bot was out. A triaged
    // bookmark counts on the day it was queued, and stays on that day once it is off X; the page's stamp moves with the queue.
    {
      const { bookmarkStamp } = await import("../../src/relay/x-bookmarks-import.ts");
      const fG = join(dir, "graph.jsonl");
      seed(fG, [post(31), post(32)]);
      const [day1, day2] = [Date.parse("2026-01-05T03:00:00Z"), Date.parse("2026-01-06T03:00:00Z")];
      const outs = () => bookmarkFlow(fG, 2, day2).days.map((d) => d.removed);
      const stampBefore = JSON.stringify(bookmarkStamp(fG));
      queueRemoval(fG, ["31"], day1);
      assert.notEqual(JSON.stringify(bookmarkStamp(fG)), stampBefore);
      queueRemoval(fG, ["32"], day2);
      assert.deepEqual(outs(), [1, 1]);
      settleRemoval(fG, ["31"], { steps: [off("31")] });
      assert.deepEqual([outs(), removalQueue(fG)], [[1, 1], ["32"]]);
    }
    // Regression caught: each bookmark cost a Bot run of its own, which helped drain the user's weekly allowance. One run takes many
    // off; ids whose step failed stay queued, unnamed steps among several are not guessed at.
    queueRemoval(fNew, ["6", "3"]);
    assert.deepEqual(settleRemoval(fNew, ["77", "4", "6", "3"], { ok: false, steps: [off("4"), off("3"), { tweet_id: "77", ok: false, error: "x" }, off()] }), { removed: ["4", "3"] });
    assert.deepEqual(removalQueue(fNew), ["77", "6"]);
    // Regression caught: a Bot run was held as a call that returns, its state in memory, so a restart lost the answer and removals went
    // out one by one. The queue goes out together once it is quiet, and another process books the answer.
    {
      const { keepIn } = await import("../../src/durable/kept.ts");
      const { GrokBotUsage } = await import("../../src/relay/grokbot-usage.ts");
      const { XSearch } = await import("../../src/relay/x-search.ts");
      const MIN = 60_000;
      const fR = join(dir, "runs.jsonl");
      let t = Date.parse("2026-01-10T12:00:00Z"); // 21:00 KST
      const sent: { req_id: string; tweet_ids?: string[]; callback_url: string }[] = [];
      let status = 200;
      /** A host process: what it knows is only what the database holds. */
      const boot = () => {
        const usage = new GrokBotUsage({ keep: keepIn(dir), now: () => t });
        const x = new XSearch({ store: { async get() { return "k"; }, async set() {} }, relayUrl: () => "https://relay.example", usage, now: () => t, waitMs: 5, onAnswer: (run, result) => { if (run.kind === "remove") settleRemoval(fR, run.ids ?? [], result); }, fetch: (async (_url: string, init: { body: string }) => { sent.push(JSON.parse(init.body)); return new Response("{}", { status }); }) as unknown as typeof fetch });
        return { usage, x, due: () => removalDue(fR, usage, t) };
      };
      const answer = (host: ReturnType<typeof boot>, n: number, result: object) => host.x.receive(new URL(sent[n]!.callback_url).search.slice(1), { req_id: sent[n]!.req_id, ...result }).ok;
      const first = boot();
      queueRemoval(fR, ["11", "12"], t);
      t += 8 * MIN;
      queueRemoval(fR, ["13"], t);
      t += 8 * MIN;
      assert.deepEqual(first.due(), [], "still being added to");
      t += 3 * MIN;
      assert.deepEqual(first.due(), ["11", "12", "13"]);
      await first.x.removeBookmarks(first.due());
      assert.deepEqual([sent[0]!.tweet_ids, first.due()], [["11", "12", "13"], []]);
      const second = boot();
      assert.equal(second.x.receive(`req=${sent[0]!.req_id}&token=wrong`, { req_id: sent[0]!.req_id, ok: true }).ok, false);
      assert.equal(answer(second, 0, { ok: false, steps: [off("11"), off("13")] }), true);
      assert.deepEqual([removalQueue(fR), answer(second, 0, { ok: true })], [["12"], false]);
      queueRemoval(fR, Array.from({ length: 30 }, (_, n) => String(100 + n)), t);
      assert.deepEqual(second.due(), [], "one run in half an hour");
      t += 30 * MIN;
      queueRemoval(fR, ["200"], t);
      assert.equal(second.due().length, 25, "a full batch does not wait for quiet");
      // A refused webhook started no run: nothing to answer, nothing counted, the queue as it was, and no hammering.
      status = 429;
      await assert.rejects(second.x.removeBookmarks(second.due()), /429/);
      assert.deepEqual([removalQueue(fR).length, second.usage.summary(1).days[0]!.runs, second.due()], [32, 1, []]);
      status = 200;
      // Regression caught: with the allowance spent, every request still went out. Two unanswered runs pause them for an hour, a caller
      // that merely left early does not, and a reset time the user reports pauses them until then; all of it survives a restart.
      t += 30 * MIN;
      await second.x.removeBookmarks(second.due());
      assert.match(JSON.stringify(await second.x.search("t1", ["q"])), /pending.*x\.result/);
      second.x.expire();
      assert.equal(second.usage.blocked(), undefined, "a caller that left early");
      t += 7 * MIN;
      second.x.expire();
      assert.deepEqual([removalQueue(fR).length, removalQueue(fR)[0]], [32, "124"], "unanswered ids go to the back");
      const third = boot();
      assert.match(third.usage.blocked() ?? "", /unanswered/);
      const before = sent.length;
      await assert.rejects(third.x.search("t1", ["q"]), /unanswered/);
      assert.equal(sent.length, before, "a paused request reaches the Bot");
      assert.equal(answer(third, 2, { ok: true, steps: [off("12")] }), true, "a late answer still counts");
      assert.equal(removalQueue(fR).includes("12"), false);
      t = Date.parse("2026-01-10T15:01:00Z"); // 00:01 KST the next day
      assert.equal(third.usage.blocked(), undefined);
      third.usage.report(undefined, t + 20 * 60 * MIN);
      assert.match(boot().usage.blocked() ?? "", /spent until 2026-01-11 20:01 KST/);
      assert.deepEqual(third.usage.summary(2).days, [{ day: "2026-01-11", runs: 0, silent: 0, kinds: {} }, { day: "2026-01-10", runs: 3, silent: 1, kinds: { remove: 2, search: 1 } }]);
      t += 20 * 60 * MIN + 1;
      assert.equal(third.usage.blocked(), undefined, "open again after the reset");
      third.usage.report(40, t + 60 * MIN);
      assert.equal(third.usage.blocked(), undefined, "40% used is not spent");
      // Regression caught: the bridge took ten searches to a run, but the tool sent one. Queries share a run, and one failing keeps the others.
      const { readAnswer } = await import("../../src/relay/x-search.ts");
      const calls = sent.length;
      await third.x.search("t1", ["a", "b", "c"]);
      assert.deepEqual([sent.length - calls, (sent.at(-1) as unknown as { queries: { q: string }[] }).queries.map((q) => q.q)], [1, ["a", "b", "c"]]);
      assert.deepEqual(third.usage.get(sent.at(-1)!.req_id)?.queries, ["a", "b", "c"], "an answer after a restart knows what was asked");
      const found = (q: string, id: string) => ({ q, ok: true, data: [{ id, author_id: "9", text: q }], includes: { users: [{ id: "9", username: "u" }] } });
      const read = readAnswer({ kind: "search", queries: ["a", "b", "c"] }, { ok: true, results: [found("b", "2"), { q: "a", ok: false, error: "quota" }] }) as { results: { query: string; error?: string; posts?: { url: string }[] }[] };
      assert.deepEqual(read.results.map((r) => [r.query, r.error ?? r.posts?.[0]?.url]), [["a", "quota"], ["b", "https://x.com/u/status/2"], ["c", "unknown error"]]);
    }
    // Korean drafts: Korean posts are skipped, a post the model leaves out is not asked again in the same run (no endless loop).
    const { translateBookmarks } = await import("../../src/relay/x-bookmarks-translate.ts");
    const f3 = join(dir, "t.jsonl");
    seed(f3, [{ url: "https://x.com/a/status/1", text: "hello world" }, { url: "https://x.com/b/status/2", text: "안녕 세상" }, { url: "https://x.com/c/status/3", text: "skip me" }]);
    let calls = 0;
    const tr = await translateBookmarks(f3, async (items) => { calls++; return Object.fromEntries(items.filter((i) => i.id !== "3").map((i) => [i.id, `KO:${i.text}`])); });
    assert.deepEqual([tr.done, calls], [2, 1]);
    assert.deepEqual(inboxBookmarks(f3, {}).rows.map((r) => r.ko), ["KO:hello world", undefined, undefined]);
    assert.equal(inboxBookmarks(f3, { query: "KO:hello" }).matched, 1);
    // Sorting: the default keeps the copy's (bookmarked) order; new/old by the post's date with undated last; author by handle.
    const f4 = `${dir}/sort.jsonl`;
    writeFileSync(f4,[{ id: "1", url: "u1", author: "zed", date: "2026-03-01T00:00:00Z", text: "a" }, { id: "2", url: "u2", author: "Amy", text: "b" }, { id: "3", url: "u3", author: "bob", date: "2026-05-01T00:00:00Z", text: "c" }, { id: "4", url: "u4", author: "cat", date: "2026-01-01T00:00:00Z", text: "d" }].map((b) => JSON.stringify(b)).join("\n") + "\n");
    const ids = (sort?: "saved" | "new" | "old" | "author") => inboxBookmarks(f4, sort ? { sort } : {}).rows.map((r) => r.id);
    assert.deepEqual([ids(), ids("new"), ids("old"), ids("author")], [["1", "2", "3", "4"], ["3", "1", "4", "2"], ["4", "1", "3", "2"], ["2", "3", "4", "1"]]);
    // Regression caught: search was AND-only, so finding several topics took one call per word. `|` or OR gives alternatives.
    const q = (query: string) => localBookmarks(f4, { query }).rows.map((r) => r.id);
    assert.deepEqual([q("zed | bob"), q("zed OR amy"), q("zed b | amy b"), q("zed bob"), q("| |").length], [["1", "3"], ["1", "2"], ["2"], [], 4]);
    assert.deepEqual(inboxBookmarks(f4, { query: "bob | cat" }).rows.map((r) => r.id), ["3", "4"]);
    // Classifying: rows off X are never sent, a busy answer is retried, one broken row does not lose the rest, and a refusal
    // that would repeat for every row (bad key, no credit) stops the call instead of coming back as failed rows.
    const { classifyBookmarks } = await import("../../src/relay/x-bookmarks-classify.ts");
    const f5 = `${dir}/classify.jsonl`;
    writeFileSync(f5, [{ id: "1", url: "u1", author: "a", text: "one" }, { id: "2", url: "u2", text: "gone", removedAt: "2026-01-01" }, { id: "3", url: "u3", text: "broken" }, { id: "4", url: "u4", text: "later" }].map((b) => JSON.stringify(b)).join("\n") + "\n");
    const sent: string[] = [];
    let busy = true;
    const nexus = (broken: () => Response) => (async (_url: unknown, init: { body: string }) => {
      const { messages } = JSON.parse(init.body) as { messages: { content: string }[] };
      const { text } = JSON.parse(messages.at(-1)!.content) as { text: string };
      sent.push(text);
      if (busy) { busy = false; return new Response("busy", { status: 503 }); }
      return text === "broken" ? broken() : reply({ lane: "pl", p: 0.912, adult: 0.034, minor: 0 });
    }) as unknown as typeof fetch;
    const reply = (answer: unknown) => Response.json({ model: "open-model", choices: [{ message: { content: JSON.stringify(answer) } }], usage: { total_tokens: 10 } });
    const run = (broken: () => Response, limit: number) => classifyBookmarks(f5, { limit }, { key: () => "fw_test", fetch: nexus(broken), sleep: async () => {} });
    const sorted = await run(() => new Response("boom", { status: 500 }), 3);
    assert.deepEqual(sorted.rows, [{ i: 0, id: "1", author: "a", lane: "pl", p: 0.91, flags: { adult: 0.03, minor: 0 }, text: "one" }]);
    assert.deepEqual([sorted.failed.map((f) => f.id), sorted.next, sorted.total, sorted.models, sent.includes("gone")], [["3"], 3, 4, { "open-model": 1 }, false]);
    // A flag left out, or a lane that is not ours, is a failed row: never "not adult" and never a made-up group.
    for (const answer of [{ lane: "pl", p: 0.9, adult: 0 }, { lane: "x", p: 0.9, adult: 0, minor: 0 }]) {
      assert.deepEqual((await run(() => reply(answer), 4)).failed.map((f) => f.id), ["3"]);
    }
    // Refused midway (usage window spent): the rows before it are kept, and next is the refused row, so none is skipped.
    const cut = await run(() => new Response("window spent", { status: 429 }), 4);
    assert.deepEqual([cut.rows.map((r) => r.id), cut.next, cut.failed], [["1"], 2, []]);
    assert.match(cut.stopped ?? "", /429: window spent/);
    await assert.rejects(classifyBookmarks(f5, {},{ key: () => "fw_test", fetch: (async () => new Response("no credit", { status: 402 })) as unknown as typeof fetch }), /402: no credit/);
    await assert.rejects(classifyBookmarks(f5, {},{ key: () => undefined }), /secret_request/);
    // Answers are saved: a second call over the same rows asks nothing (no key needed), and minAdult only trims what comes back.
    const saved = `${dir}/sorted.json`;
    await classifyBookmarks(f5, {}, { key: () => "fw_test", saved, fetch: nexus(() => reply({ lane: "taste", p: 0.9, adult: 0.7, minor: 0 })) });
    const again = await classifyBookmarks(f5, { minAdult: 0.3 }, { key: () => undefined, saved });
    assert.deepEqual([again.rows.map((r) => r.id), again.failed, again.tokens], [["3"], [], 0]);
    // lanes lists one group over the whole copy in one call; a lane that is not ours is an error, not an empty answer.
    const lane = await classifyBookmarks(f5, { lanes: ["pl"], limit: 5000 }, { key: () => undefined, saved });
    assert.deepEqual([lane.rows.map((r) => r.id), lane.next], [["1", "4"], undefined]);
    await assert.rejects(classifyBookmarks(f5, { lanes: ["llm"] }, { key: () => undefined, saved }), /unknown lane llm/);
    await rm(dir, { recursive: true, force: true });
  }
  passed = true;
} finally {
  await finish(passed);
}
