// Checks: watch (pages and feeds that are subscribed to). Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "node:http";
import { Watch, htmlToText, nextSeen, parseFeed, type WatchSource } from "../../src/sources/watch.ts";
import type { EventInput } from "../../src/orchestrator/event.ts";
import { keepIn } from "../../src/durable/kept.ts";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  // Fixture web server: path -> body, status 200 unless failing.
  const site: { [path: string]: { type: string; body: string } } = {};
  let siteStatus = 200;
  const siteServer = createServer((req, res) => {
    res.writeHead(siteStatus, { "content-type": site[req.url ?? ""]?.type ?? "text/plain" }).end(siteStatus === 200 ? (site[req.url ?? ""]?.body ?? "") : "upstream broke");
  });
  await new Promise<void>((resolve) => siteServer.listen(0, "127.0.0.1", resolve));
  const siteBase = `http://127.0.0.1:${(siteServer.address() as { port: number }).port}`;
  const watchState = join(tmp, "durable-watch", "watch-state.json");
  const watchEvents: EventInput[] = [];
  const watchLogs: string[] = [];
  const newWatch = () => new Watch({ stateFile: watchState, emit: (i) => watchEvents.push(i), log: (m) => watchLogs.push(m) });
  const page: WatchSource = { url: `${siteBase}/page`, kind: "page", everyMin: 1 };
  const feed: WatchSource = { url: `${siteBase}/feed`, kind: "rss", everyMin: 1 };
  assert.equal(htmlToText("<style>x{}</style><h1>A&amp;B</h1><p>one  <b>two</b></p><script>1</script>"), "A&B\none two");
  // A JS-rendered page's list in <noscript> is what a no-JS watcher must diff, not just the page chrome.
  assert.equal(htmlToText('<div id="app"></div><noscript><p><a href="/c/1">2026-12-19 Winter event</a></p></noscript><footer>Bot</footer>'), "2026-12-19 Winter event\nBot");

  // bi. Regression caught: the first poll emits the whole page as a change, an unchanged page emits again, or a restart re-emits (state not persisted).
  site["/page"] = { type: "text/html", body: "<p>price 10</p><p>stock ok</p>" };
  let w = newWatch();
  await w.poll(page);
  assert.equal(watchEvents.length, 0);
  await w.poll(page);
  assert.equal(watchEvents.length, 0);
  site["/page"] = { type: "text/html", body: "<p>price 9</p><p>stock ok</p>" };
  await w.poll(page);
  assert.deepEqual(watchEvents, [{ type: "watch.changed", payload: { url: page.url, before: "price 10", after: "price 9" } }]);
  await w.poll(page);
  assert.equal(watchEvents.length, 1);
  w = newWatch(); // restart
  await w.poll(page);
  assert.equal(watchEvents.length, 1);
  // bi2. Regression caught: a vote counter ticking or lines swapping order (huggingface.co/papers) emits a change every poll.
  site["/page"] = { type: "text/html", body: "<p>price 9</p><p>stock ok</p><p>11</p>" };
  await w.poll(page);
  assert.equal(watchEvents.length, 2);
  site["/page"] = { type: "text/html", body: "<p>stock ok</p><p>price 9</p><p>12</p>" };
  await w.poll(page);
  assert.equal(watchEvents.length, 2);
  // bi3. Regression caught: a social profile's follower and post counters or relative times ("476 Followers", "15h") ticking emit a change (and a needless message) every poll.
  site["/page"] = { type: "text/html", body: "<p>stock ok</p><p>price 9</p><p>12</p><p>475 Followers</p><p>2,429 posts</p><p>35m</p>" };
  await w.poll(page);
  watchEvents.length = 2;
  site["/page"] = { type: "text/html", body: "<p>stock ok</p><p>price 9</p><p>12</p><p>476 Followers</p><p>2,430 posts</p><p>15h</p>" };
  await w.poll(page);
  assert.equal(watchEvents.length, 2);
  // bi4. Regression caught: a ">" inside an attribute value ends the tag early, so the page's JSON props leak into the text and every vote or trending reorder emits a change (huggingface.co/papers); or a new entry goes unnoticed.
  const propsPage = (papers: [title: string, votes: number][]) => ({
    type: "text/html",
    body: `<div data-props="${JSON.stringify(papers.map(([title, upvotes]) => ({ title, upvotes, summary: "D1->D4 cliff" }))).replaceAll('"', "&quot;")}">${papers.map(([title, votes]) => `<h3 class="[&>svg]:w-4">${title}</h3><a href=/login>${votes || "-"}</a>`).join("")}</div>`,
  });
  assert.equal(htmlToText(propsPage([["A", 7]]).body), "A\n7");
  assert.equal(htmlToText("<p title=it's>one</p><p>it's 1 < 2</p>"), "one\nit's 1 < 2");
  site["/page"] = propsPage([["A", 7], ["B", 3], ["C", 0]]);
  await w.poll(page);
  watchEvents.length = 2;
  site["/page"] = propsPage([["B", 9], ["A", 8], ["C", 1]]);
  await w.poll(page);
  assert.equal(watchEvents.length, 2);
  site["/page"] = propsPage([["B", 9], ["New", 1], ["A", 8], ["C", 1]]);
  await w.poll(page);
  assert.deepEqual(watchEvents[2]?.payload, { url: page.url, after: "New" });
  // bi5. Regression caught: a formula's hidden MathML annotation (generated speech text) is read as page text, so its rewording emits a change.
  assert.equal(htmlToText('<p>down to <math><semantics><mrow><mn>3</mn><mtext>%</mtext></mrow><annotation encoding="text/plain">the 3 percent</annotation></semantics></math> for</p>'), "down to 3% for");
  // bi6. Regression caught: a page printing today's date emits a change every midnight; or a date moved to another day, or a new post beside the date, is swallowed.
  {
    const DAY = 86_400_000;
    const dated = (at: number, posts = "") => ({ type: "text/html", body: `<p>${new Date(at).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" })}</p>${posts}<p>old post</p>` });
    const ticks: EventInput[] = [];
    const cw = new Watch({ stateFile: join(tmp, "durable-watch", "clock.json"), emit: (i) => ticks.push(i), log: () => undefined });
    const now = Date.now();
    site["/page"] = dated(now - DAY);
    await cw.poll(page);
    site["/page"] = dated(now);
    await cw.poll(page);
    assert.equal(ticks.length, 0);
    site["/page"] = dated(now + 30 * DAY);
    await cw.poll(page);
    assert.equal(ticks.length, 1);
    site["/page"] = dated(now, "<p>new post</p>");
    await cw.poll(page);
    assert.equal(ticks.length, 2);
  }
  // bi7. Regression caught: a byline's relative time ("Today·Name" to "1 day ago·Name") emits a change every day; or a new post with the same byline, another author, or "today" inside a sentence is swallowed.
  {
    const post = (byline: string, title = "Post") => ({ type: "text/html", body: `<h3>${title}</h3><p>${byline}</p>` });
    const aged: EventInput[] = [];
    const aw = new Watch({ stateFile: join(tmp, "durable-watch", "aged.json"), emit: (i) => aged.push(i), log: () => undefined });
    const see = async (next: { type: string; body: string }) => {
      site["/page"] = next;
      await aw.poll(page);
      return aged.length;
    };
    await see(post("Today·Ann"));
    assert.equal(await see(post("1 day ago·Ann")), 0);
    assert.equal(await see(post("2 weeks ago·Ann")), 0);
    assert.equal(await see(post("Today·Ann", "New post")), 1);
    assert.equal(await see(post("Today·Bob", "New post")), 2);
    assert.equal(await see(post("Ships today", "New post")), 3);
    assert.equal(await see(post("Ships yesterday", "New post")), 4);
    // An activity feed: labelled times and the counters after them tick quietly, a new entry or a new size still emits.
    const model = (name: string, act: string, card: string) => ({ type: "text/html", body: `<p>${act}</p><h4>${name}</h4><p>${card}</p>` });
    assert.equal(await see(model("lab/ant-01", "published a model 40 minutes ago", "Text • 0.2B • Updated 35 minutes ago")), 5);
    assert.equal(await see(model("lab/ant-01", "published a model about 1 hour ago", "Text • 0.2B • Updated 40 minutes ago")), 5);
    assert.equal(await see(model("lab/ant-01", "published a model 3 days ago", "Text • 0.2B • Updated 3 days ago • 235 • 4")), 5);
    assert.equal(await see(model("lab/ant-02", "published a model 1 minute ago", "Text • 0.2B • Updated 1 minute ago")), 6);
    assert.equal(await see(model("lab/ant-02", "published a model 1 minute ago", "Text • 2B • Updated 1 minute ago")), 7);
  }
  // A text saved by an older extraction is replaced without an event, and the next real change still emits.
  {
    const stateFile = join(tmp, "durable-watch", "old-text.json");
    await writeFile(stateFile, JSON.stringify({ [page.url]: { hash: "old", text: "leaked props" } }));
    const upgraded: EventInput[] = [];
    const uw = new Watch({ stateFile, emit: (i) => upgraded.push(i), log: () => undefined });
    await uw.poll(page);
    assert.equal(upgraded.length, 0);
    site["/page"] = propsPage([["Newer", 1], ["B", 9], ["New", 1], ["A", 8], ["C", 1]]);
    await uw.poll(page);
    assert.equal(upgraded.length, 1);
  }
  site["/page"] = { type: "text/html", body: "<p>stock ok</p><p>price 9</p>" };
  await w.poll(page);
  watchEvents.length = 1;
  // bj. Regression caught: a failed fetch is treated as an empty page (a false change when it recovers) or its failure goes unlogged.
  siteStatus = 503;
  await w.poll(page);
  siteStatus = 200;
  await w.poll(page);
  assert.equal(watchEvents.length, 1);
  assert.equal(watchLogs.length, 1);
  assert.match(watchLogs[0] ?? "", /status 503: upstream broke/);
  assert.ok(watchLogs[0]?.includes(page.url));

  // bk. Regression caught: a feed's first poll emits every old item, or later polls re-emit items already seen (RSS 2.0 and Atom).
  const rss = (items: string[]) => `<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>${items.map((n) => `<item><title>post ${n}</title><link>https://x/${n}</link><guid>g${n}</guid><pubDate>day ${n}</pubDate></item>`).join("")}</channel></rss>`;
  site["/feed"] = { type: "application/rss+xml", body: rss(["2", "1"]) };
  watchEvents.length = 0;
  await w.poll(feed);
  assert.equal(watchEvents.length, 0);
  site["/feed"] = { type: "application/rss+xml", body: rss(["4", "3", "2", "1"]) };
  await w.poll(feed);
  assert.deepEqual(watchEvents.map((e) => e.payload), [3, 4].map((n) => ({ url: feed.url, title: `post ${n}`, link: `https://x/${n}`, published: `day ${n}` })));
  w = newWatch();
  await w.poll(feed);
  assert.equal(watchEvents.length, 2);
  // bk1. Regression caught: a feed item drops its subscription's note, so a feed watched for one awaited thing reads as plain news and is never told.
  {
    const subscriptionsFile = join(tmp, "durable-watch", "noted-subs.json");
    await writeFile(subscriptionsFile, JSON.stringify([{ ...feed, note: "only the release", addedAt: "2026-12-01T00:00:00Z" }]));
    const noted: EventInput[] = [];
    const nw = new Watch({ stateFile: join(tmp, "durable-watch", "noted-state.json"), subscriptionsFile, checkUrl: async () => undefined, emit: (i) => noted.push(i), log: () => undefined });
    await nw.poll(feed);
    site["/feed"] = { type: "application/rss+xml", body: rss(["5", "4", "3", "2", "1"]) };
    await nw.poll(feed);
    assert.deepEqual(noted.map((e) => e.payload), [{ url: feed.url, title: "post 5", link: "https://x/5", published: "day 5", note: "only the release" }]);
  }
  assert.deepEqual(parseFeed('<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>i1</id><title type="text">A</title><link rel="alternate" href="https://a/1"/><updated>u</updated></entry></feed>'), [{ id: "i1", title: "A", link: "https://a/1", published: "u" }]);
  assert.throws(() => parseFeed("<html></html>"), /not an RSS/);
  // A Naver Cafe board: read counts move on every poll, the article id does not; an error answer is a failure, not an empty feed.
  const cafe = (readCount: number) => JSON.stringify({ message: { status: "200", result: { cafeId: 7, articleList: [{ articleId: 12, subject: "주간 일정", writeDateTimestamp: 0, readCount }] } } });
  assert.deepEqual(parseFeed(cafe(1)), [{ id: "12", title: "주간 일정", link: "https://cafe.naver.com/ca-fe/cafes/7/articles/12", published: "1970-01-01T00:00:00.000Z" }]);
  assert.deepEqual(parseFeed(cafe(2)), parseFeed(cafe(1)));
  assert.throws(() => parseFeed('{"message":{"status":"500","result":{}}}'), /not a Naver Cafe/);
  {
    // A feed longer than the seen cap must not evict its own items and re-emit them on the next poll.
    const big = Array.from({ length: 1200 }, (_, i) => ({ id: `g${i}`, title: "", link: "" }));
    const once = nextSeen([], big);
    const known = new Set(once);
    assert.equal(big.filter((item) => !known.has(item.id)).length, 0);
    assert.deepEqual(nextSeen(["old1", "old2"], [{ id: "n", title: "", link: "" }]), ["old1", "old2", "n"]);
  }
  // bk1b. Regression caught: a restart forgets the failing streak, so a dead page is reported again after every deploy, its recovery never is, or a burst of restarts turns one blip into a failure.
  {
    const stateFile = join(tmp, "durable-watch", "failing-state.json");
    const got: string[] = [];
    let polls = 0;
    const restarted = (ok = false) => new Watch({ keep: keepIn(join(tmp, "durable-watch")), stateFile, emit: (i) => got.push(i.type), log: () => undefined, fetch: (async () => (polls++, new Response("x", { status: ok ? 200 : 500 }))) as typeof fetch });
    for (let i = 0; i < 4; i++) await restarted().poll(page, true);
    assert.deepEqual([got, polls], [[], 4]);
    for (let i = 0; i < 2; i++) await restarted().poll(page);
    assert.deepEqual(got, ["watch.failed"]);
    for (let i = 0; i < 4; i++) await restarted().poll(page);
    assert.deepEqual(got, ["watch.failed"]);
    for (let i = 0; i < 2; i++) await restarted(true).poll(page);
    assert.deepEqual(got, ["watch.failed", "watch.recovered"]);
  }
  // bk1c. Regression caught: subscribing to a JavaScript-built page looks like a working watch, though the fetched text is only its title.
  {
    site["/shell"] = { type: "text/html", body: "<title>App</title><div id=root></div><script>render('notice')</script>" };
    const sw = new Watch({ stateFile: join(tmp, "durable-watch", "shell-state.json"), subscriptionsFile: join(tmp, "durable-watch", "shell-subs.json"), checkUrl: async () => undefined, emit: () => undefined, log: () => undefined });
    const shell = await sw.subscribe({ url: `${siteBase}/shell`, kind: "page", everyMin: 60 });
    assert.deepEqual(shell.sees, { chars: 3, start: "App" });
    assert.equal("sees" in (sw.subscriptions()[0] ?? {}), false);
    sw.stop();
  }
  // bk1d. Regression caught: watch_add (or a later poll of what it added) opens an address on this Mac, directly or through a public page's redirect, and its text reaches the conversation.
  {
    const subscriptionsFile = join(tmp, "durable-watch", "local-subs.json");
    const opened: string[] = [];
    const hop = (async (input: string | URL | Request) => {
      opened.push(String(input));
      return String(input).startsWith("http://93.184.215.14/") ? new Response(null, { status: 302, headers: { location: `${siteBase}/page` } }) : new Response("<p>local secret</p>");
    }) as typeof fetch;
    const make = () => new Watch({ stateFile: join(tmp, "durable-watch", "local-state.json"), subscriptionsFile, fetch: hop, emit: () => undefined, log: () => undefined });
    const lw = make();
    await assert.rejects(lw.subscribe({ url: `${siteBase}/page`, kind: "page", everyMin: 60 }), /does not open local/);
    await assert.rejects(lw.subscribe({ url: "http://93.184.215.14/", kind: "page", everyMin: 60 }), /does not open local/);
    assert.deepEqual([opened, lw.subscriptions()], [["http://93.184.215.14/"], []]);
    await writeFile(subscriptionsFile, JSON.stringify([{ url: "http://93.184.215.14/", kind: "page", everyMin: 60, addedAt: "2026-12-01T00:00:00Z" }]));
    await make().poll({ url: "http://93.184.215.14/", kind: "page", everyMin: 60 });
    assert.deepEqual(opened, ["http://93.184.215.14/", "http://93.184.215.14/"]);
  }
  siteServer.close();
  siteServer.closeAllConnections();
  passed = true;
} finally {
  await finish(passed);
}
