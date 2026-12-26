// Checks: watch. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ResourceBroker } from "../../src/orchestrator/resources.ts";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { Watch, htmlToText, nextSeen, parseFeed, type WatchSource } from "../../src/sources/watch.ts";
import type { EventInput } from "../../src/orchestrator/event.ts";
import { keepIn } from "../../src/durable/kept.ts";
import { McpHub } from "../../src/mcp/hub.ts";
import { parseMcpServers, parseSources } from "../../src/config/settings.ts";
import { tmp, until, orchestrator, finish } from "./fixture.ts";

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

  // bk2. Regression caught: an oauth: true HTTP MCP server (Parallel search) is opened without a login and fails opaquely, never sends the stored Bearer token, or a 401 is not answered by exactly one refresh and retry with the new token.
  {
    const secrets = new Map<string, string>();
    const store = { get: async (n: string) => secrets.get(n), set: async (n: string, v: string) => void secrets.set(n, v) };
    const clock = 1_000_000_000_000;
    let accepted = "tok1";
    let tokenCalls = 0;
    const seen: { method: string; auth: string | null }[] = [];
    const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
    const fake = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === "https://as.test/token") {
        tokenCalls++;
        assert.equal(new URLSearchParams(String(init?.body)).get("refresh_token"), "ref1");
        accepted = "tok2";
        return json({ access_token: "tok2", refresh_token: "ref1", expires_in: 3600 });
      }
      assert.equal(url, "https://search.test/mcp");
      if (init?.method !== "POST") return new Response("", { status: 405 });
      const auth = new Headers(init.headers).get("authorization");
      const rpc = JSON.parse(String(init.body));
      seen.push({ method: rpc.method, auth });
      if (auth !== `Bearer ${accepted}`) return new Response("nope", { status: 401 });
      if (rpc.method === "initialize") return json({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: rpc.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } } });
      if (rpc.method === "tools/list") return json({ jsonrpc: "2.0", id: rpc.id, result: { tools: [{ name: "web_search", inputSchema: { type: "object" } }] } });
      if (rpc.method === "tools/call") return json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "found" }] } });
      return new Response("", { status: 202 });
    }) as typeof fetch;
    const hubLogs: string[] = [];
    const loginHub = new McpHub({ secret: async () => undefined, store, fetch: fake, now: () => clock, log: (m) => hubLogs.push(m) });
    await loginHub.configure({ search: { url: "https://search.test/mcp", oauth: true } });
    // (a) no login: the failure names the way out and nothing reaches the server.
    assert.deepEqual(await loginHub.listTools(), []);
    // Regression caught: a server nobody logged in to was logged as a failure at every listing, until the pile woke a thread (drive.stress).
    assert.deepEqual(hubLogs.filter((m) => m.includes("cannot list tools")), []);
    const failedRow = (await loginHub.status())[0];
    assert.equal(failedRow?.state, "failed");
    assert.match(failedRow?.lastError ?? "", /log in from the control panel \(MCP section\)/);
    assert.equal(failedRow?.auth, "not-logged-in");
    assert.equal(seen.length, 0);
    // (b) after login the tools/list request carries the stored token.
    secrets.set("mcp-oauth:search", JSON.stringify({ client_id: "cid", endpoints: { register: "https://as.test/register", authorize: "https://as.test/authorize", token: "https://as.test/token" }, access_token: "tok1", refresh_token: "ref1", expires_in: 3600, obtained_at: clock / 1000 }));
    await loginHub.loggedIn("search");
    assert.deepEqual((await loginHub.listTools()).map((t) => t.name), ["search__web_search"]);
    assert.equal(seen.find((s) => s.method === "tools/list")?.auth, "Bearer tok1");
    assert.equal(tokenCalls, 0);
    // (c) the token is revoked server-side: one refresh, and the retry carries the new token.
    accepted = "revoked";
    const callsBefore = seen.length;
    const result = (await loginHub.callTool("search__web_search", {})) as { content: { text: string }[] };
    assert.equal(result.content[0]?.text, "found");
    assert.equal(tokenCalls, 1);
    const afterRevoke = seen.slice(callsBefore).filter((s) => s.method === "tools/call");
    assert.deepEqual(afterRevoke.map((s) => s.auth), ["Bearer tok1", "Bearer tok2"]);
    await loginHub.stop();
    // A server that is logged in and still cannot be listed stays a logged failure.
    const downLogs: string[] = [];
    const downHub = new McpHub({ secret: async () => undefined, store, fetch: (async () => { throw new Error("server down"); }) as typeof fetch, now: () => clock, log: (m) => downLogs.push(m) });
    await downHub.configure({ search: { url: "https://search.test/mcp", oauth: true } });
    assert.deepEqual(await downHub.listTools(), []);
    assert.ok(downLogs.some((m) => /search: cannot list tools: .*server down/.test(m)), downLogs.join("\n"));
    await downHub.stop();
    // (d) settings accept oauth: true and reject anything else.
    assert.deepEqual(parseMcpServers("s", { p: { url: "https://search.test/mcp", oauth: true } }), { p: { url: "https://search.test/mcp", oauth: true } });
    assert.throws(() => parseMcpServers("s", { p: { url: "https://search.test/mcp", oauth: "yes" } }), /oauth/);
  }

  // bk3. Regression caught: with the confirmation gate on, the hub stamped the stateless (Google) protocol version into every server's tools/call _meta
  // while the header kept the negotiated one, so a strict server (Executor) refused every call ("MCP-Protocol-Version header does not match").
  {
    const { ElicitGate } = await import("../../src/mcp/elicit.ts");
    const clock = 1_000_000_000_000;
    const secrets = new Map<string, string>([["mcp-oauth:ex", JSON.stringify({ client_id: "cid", endpoints: { register: "https://as.test/register", authorize: "https://as.test/authorize", token: "https://as.test/token" }, access_token: "tok", refresh_token: "ref", expires_in: 3600, obtained_at: clock / 1000 })]]);
    const store = { get: async (n: string) => secrets.get(n), set: async (n: string, v: string) => void secrets.set(n, v) };
    const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
    const strict = (async (_input: string | URL | Request, init?: RequestInit) => {
      if (init?.method !== "POST") return new Response("", { status: 405 });
      const rpc = JSON.parse(String(init.body));
      if (rpc.method === "initialize") return json({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: rpc.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "strict", version: "1" } } });
      if (rpc.method === "tools/list") return json({ jsonrpc: "2.0", id: rpc.id, result: { tools: [{ name: "web_search", inputSchema: { type: "object" } }] } });
      if (rpc.method === "tools/call") {
        const metaVersion = rpc.params?._meta?.["io.modelcontextprotocol/protocolVersion"];
        if (metaVersion !== undefined && metaVersion !== new Headers(init.headers).get("mcp-protocol-version")) return json({ jsonrpc: "2.0", id: rpc.id, error: { code: -32020, message: "MCP-Protocol-Version header does not match request metadata" } });
        return json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "found" }] } });
      }
      return new Response("", { status: 202 });
    }) as typeof fetch;
    const gatedHub = new McpHub({ secret: async () => undefined, store, fetch: strict, now: () => clock, log: () => undefined, gate: new ElicitGate() });
    await gatedHub.configure({ ex: { url: "https://executor.test/mcp", oauth: true } });
    const found = (await gatedHub.callTool("ex__web_search", {})) as { content: { text: string }[] };
    assert.equal(found.content[0]?.text, "found");
    await gatedHub.stop();
  }

  // bl. Regression caught: the login sends no PKCE challenge or ignores the state, so a forged callback is accepted; or the tokens end up anywhere but the keychain secret.
  {
    const { JiraAuth } = await import("../../src/jira/auth.ts");
    const { JiraMcp } = await import("../../src/jira/mcp.ts");
    const { JiraReads, fieldValue, commentHead } = await import("../../src/jira/cards.ts");
    const { createHash } = await import("node:crypto");
    const secrets = new Map<string, string>();
    const store = { get: async (n: string) => secrets.get(n), set: async (n: string, v: string) => void secrets.set(n, v) };
    let clock = 1_000_000_000_000;
    const sent: { url: string; body: string }[] = [];
    let accepted = "tok1"; // the access token the fake MCP currently honours
    let tokenSeq = 1;
    let verifierSeen = "";
    let challengeSeen = "";
    const sites = [{ id: "cloud-1", url: "https://acme.atlassian.net" }];
    const issueRows = [{ key: "P-1", fields: { status: { name: "To Do" }, assignee: { displayName: "Ann" }, parent: null, summary: "First" } }];
    const fake = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const body = String(init?.body ?? "");
      sent.push({ url, body });
      const j = (status: number, value: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(value), { status, headers });
      if (url === "https://mcp.atlassian.com/v2/mcp") {
        if (body === "{}") return new Response("", { status: 401, headers: { "www-authenticate": 'Bearer resource_metadata="https://as.test/prm"' } });
        if ((init?.headers as Record<string, string>)["Authorization"] !== `Bearer ${accepted}`) return new Response("expired", { status: 401 });
        const rpc = JSON.parse(body);
        if (rpc.method === "initialize") return j(200, { jsonrpc: "2.0", id: 1, result: {} }, { "mcp-session-id": "sess" });
        if (rpc.method === "notifications/initialized") return new Response("", { status: 202 });
        const { name, arguments: args } = rpc.params;
        const reply = (value: unknown) => new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(value) }] } })}\n\n`, { status: 200 });
        if (name === "getAccessibleAtlassianResources") return reply(sites);
        if (name === "searchJiraIssuesUsingJql") return reply({ issues: issueRows, args });
        if (name === "listJiraIssueComments") return reply({ startAt: args.startAt, maxResults: 100, total: 1, isLast: true, comments: [{ id: "9", created: "2026-11-01T09:30:00.000+0900", updated: "2026-11-02T09:30:00.000+0900", author: { displayName: "Ann" }, body: "hi" }] });
        // v2 reads "fields" as custom field ids unless fieldsByKeys is true, and answers fields: {} otherwise.
        if (name === "getJiraIssue") return reply({ key: args.issueIdOrKey, fields: args.fieldsByKeys !== true ? {} : args.fields[0] === "description" ? { description: args.responseContentFormat === "html" ? '<p data-local-id="a1">hi</p>' : "hi" } : { summary: "S", labels: [], status: { name: "Done" } } });
        if (name === "addOrEditJiraIssueComment") return reply({ id: "5", created: "2026-11-03T09:30:00.000+0900", author: { displayName: "Bot" }, args });
      }
      if (url === "https://as.test/prm") return j(200, { resource: "https://mcp.atlassian.com/v2/mcp", authorization_servers: ["https://as.test"], scopes_supported: ["read:me", "offline_access", "read:jira:agent-interface", "read:confluence:agent-interface"] });
      if (url === "https://as.test/.well-known/oauth-authorization-server") return j(200, { registration_endpoint: "https://as.test/register", authorization_endpoint: "https://as.test/authorize", token_endpoint: "https://as.test/token" });
      if (url === "https://as.test/register") return j(201, { client_id: "cid" });
      if (url === "https://as.test/token") {
        const form = new URLSearchParams(body);
        if (form.get("grant_type") === "authorization_code") {
          verifierSeen = form.get("code_verifier") ?? "";
          if (form.get("code") !== "the-code") return j(400, { error: "invalid_grant" });
        } else assert.equal(form.get("refresh_token"), "ref1");
        tokenSeq++;
        accepted = `tok${tokenSeq}`;
        return j(200, { access_token: accepted, refresh_token: "ref1", expires_in: 3600, scope: "x" });
      }
      return j(404, {});
    }) as typeof fetch;
    const auth = new JiraAuth({ store, fetch: fake, now: () => clock });
    const open = (mutate: (u: URL) => void) => async (href: string) => {
      const u = new URL(href);
      challengeSeen = u.searchParams.get("code_challenge") ?? "";
      assert.equal(u.searchParams.get("code_challenge_method"), "S256");
      assert.equal(u.searchParams.get("client_id"), "cid");
      // Regression caught: v2's authorization server answers invalid_request to classic scopes (read:jira-work) or a missing resource.
      assert.equal(u.searchParams.get("scope"), "read:me offline_access read:jira:agent-interface");
      assert.equal(u.searchParams.get("resource"), "https://mcp.atlassian.com/v2/mcp");
      const cb = new URL(u.searchParams.get("redirect_uri") as string);
      cb.hostname = "127.0.0.1";
      cb.searchParams.set("code", "the-code");
      cb.searchParams.set("state", u.searchParams.get("state") as string);
      mutate(cb);
      await (await globalThis.fetch(cb)).text();
    };
    await assert.rejects(auth.login({ callbackPort: 0, openBrowser: open((cb) => cb.searchParams.set("state", "forged")) }), /state mismatch/);
    assert.equal(secrets.size, 0);
    const creds = await auth.login({ callbackPort: 0, force: true, openBrowser: open(() => undefined) });
    assert.equal(createHash("sha256").update(verifierSeen).digest("base64url"), challengeSeen);
    assert.deepEqual([...secrets.keys()], ["jira-credentials"]);
    assert.equal(creds.endpoints.token, "https://as.test/token");
    assert.equal(JSON.parse(secrets.get("jira-credentials") as string).refresh_token, "ref1");

    // bm. Regression caught: an expired access token is sent as is (every call 401s) or concurrent callers each burn the single-use refresh token.
    clock += 3600_000;
    const tokenCallsBefore = sent.filter((s) => s.url === "https://as.test/token").length;
    const [a1, a2] = await Promise.all([auth.accessToken(), auth.accessToken()]);
    assert.equal(a1, a2);
    assert.equal(sent.filter((s) => s.url === "https://as.test/token").length, tokenCallsBefore + 1);

    // bn. Regression caught: a 401 mid-session surfaces as an error instead of one refresh and retry; the lone site is not remembered; the search table loses columns.
    const mcp = new JiraMcp({ auth, fetch: fake });
    const reads = new JiraReads(mcp);
    accepted = "revoked-server-side"; // the stored token is now rejected, the refresh hands out a new one
    const table = await reads.search("project = P");
    assert.equal(table, ["KEY  STATUS  ASSIGNEE  PARENT  SUMMARY", "P-1  To Do   Ann       -       First", "", "1 cards"].join("\n"));
    assert.equal(JSON.parse(secrets.get("jira-credentials") as string).cloud_id, "cloud-1");
    await assert.rejects(reads.search("x", { max: 101 }), /max must be/);
    assert.match(await reads.info("P-2"), /^key\s+P-2\nsummary\s+S\nstatus\s+Done\n/);
    assert.equal(await reads.comments("P-1"), `${"─".repeat(72)}\n#0  Ann  2026-11-01 09:30  (edited)  id=9\nhi\n\n1 comments`);

    // Regression caught: overlapping requests share a JSON-RPC id, which the real server answers with one request's result for both (jira_show read a card's fields and description at once and lost the fields).
    const before = sent.length;
    await Promise.all([reads.info("P-2"), reads.show("P-1")]);
    const ids = sent.slice(before).map((s) => (JSON.parse(s.body) as { id: number }).id);
    assert.equal(ids.length, 2);
    assert.notEqual(ids[0], ids[1]);

    // bo. Regression caught: the description views lose the pointer attribute or the markdown read, or a comment post is not markdown through addOrEditJiraIssueComment.
    assert.equal(fieldValue(null), "-");
    assert.equal(fieldValue([{ name: "a" }, { value: "b" }]), "a,b");
    assert.equal(commentHead({ id: "1" }), "-  -  id=1");
    assert.equal(await reads.show("P-1"), "hi");
    assert.equal(await reads.show("P-1", undefined, "html"), '<p data-local-id="a1" ptr="/0">hi</p>');
    assert.equal(await reads.show("P-1", "/0", "html"), '<p data-local-id="a1" ptr="/0">hi</p>');
    await assert.rejects(reads.show("P-1", "/9", "html"), /does not resolve/);
    await assert.rejects(reads.show("P-1", "/0"), /html view only/);
    assert.equal(await reads.commentAdd("P-1", "**ok**"), "posted: Bot  2026-11-03 09:30  id=5");
    const posted = JSON.parse(sent.filter((s) => s.body.includes("addOrEditJiraIssueComment")).at(-1)?.body as string).params.arguments;
    assert.deepEqual([posted.commentBody, posted.contentFormat, posted.issueIdOrKey], ["**ok**", "markdown", "P-1"]);
  }


  // bp. Regression caught: the baseline poll emits every matching issue, an update emits twice (or again after a restart), or the changes diff is wrong.
  {
    const { JiraWatch, jiraDebounce, windowedJql } = await import("../../src/sources/jira.ts");
    const { parseSources } = await import("../../src/config/settings.ts");
    const stateFile = join(tmp, "jira-state.json");
    const jqls: string[] = [];
    const row = (key: string, status: string, updated: string, assignee: string | null = "Ann", summary = "S") => ({ key, fields: { summary, status: { name: status }, assignee: assignee ? { displayName: assignee } : null, priority: { name: "High" }, labels: [], updated } });
    let rows = [row("P-1", "To Do", "2026-11-01T09:00:00.000+0900"), row("P-2", "To Do", "2026-11-01T08:00:00.000+0900")];
    const emitted: { type: string; payload: Record<string, unknown> }[] = [];
    const jiraLogs: string[] = [];
    const make = () => new JiraWatch({ stateFile, emit: (e) => void emitted.push(e as never), log: (m) => void jiraLogs.push(m), search: async (jql) => (jqls.push(jql), { issues: rows }), now: () => Date.parse("2026-11-01T00:00:00Z") });
    const source = { jql: "project = P ORDER BY created", everyMin: 5 };
    let jw = make();
    await jw.poll(source);
    assert.equal(emitted.length, 0);
    assert.equal(jqls[0], "(project = P) ORDER BY updated DESC");
    rows = [row("P-1", "In Progress", "2026-11-01T10:00:00.000+0900", null, "S2"), row("P-2", "To Do", "2026-11-01T08:00:00.000+0900"), row("P-3", "To Do", "2026-11-01T10:30:00.000+0900")];
    await jw.poll(source);
    assert.deepEqual(emitted.map((e) => e.payload), [
      { key: "P-1", summary: "S2", status: "In Progress", updated: "2026-11-01T10:00:00.000+0900", changes: [{ field: "summary", from: "S", to: "S2" }, { field: "status", from: "To Do", to: "In Progress" }, { field: "assignee", from: "Ann", to: "-" }] },
      { key: "P-3", summary: "S", status: "To Do", assignee: "Ann", updated: "2026-11-01T10:30:00.000+0900" },
    ]);
    assert.equal(emitted[0]?.type, "jira.issue.updated");
    assert.match(jqls[1] as string, /^\(project = P\) AND updated >= "2026-10-31 00:00" ORDER BY updated DESC$/);
    await jw.poll(source);
    jw = make();
    await jw.poll(source);
    assert.equal(emitted.length, 2); // same poll again, and after a restart: nothing new
    rows = [row("P-2", "Done", "2026-11-01T11:00:00.000+0900"), ...rows.slice(0, 1), ...rows.slice(2)];
    await jw.poll(source);
    assert.equal(emitted.length, 3);
    assert.deepEqual(emitted[2]?.payload["changes"], [{ field: "status", from: "To Do", to: "Done" }]);
    await jw.poll({ jql: "project = Q", everyMin: 5 }); // another query is a new baseline: no events for what it returns
    assert.equal(emitted.length, 3);
    assert.equal(windowedJql("a = b", undefined), "(a = b) ORDER BY updated DESC");
    const rule = jiraDebounce();
    assert.deepEqual(rule.evaluate({ type: "jira.issue.updated", payload: { key: "P-1" } } as never), { key: "jira:P-1", quietMs: 60_000, maxWaitMs: 600_000 });
    assert.equal(rule.evaluate({ type: "file.changed", payload: { key: "P-1" } } as never), "pass");
    assert.deepEqual(parseSources("f", { jira: { jql: "a = b", everyMin: 2 } }).jira, { jql: "a = b", everyMin: 2 });
    assert.throws(() => parseSources("f", { jira: { jql: "", everyMin: 2 } }), /sources.jira.jql/);
    assert.throws(() => parseSources("f", { jira: { jql: "x", everyMin: 0 } }), /sources.jira.everyMin/);
    assert.equal(jiraLogs.length, 0);
    jw.stop();
  }


  // bq. Regression caught: move applies a hop the card itself refuses, loses count of the hops already applied, or skips the final status check; flow lists the self-loop or hides an unroutable status.
  {
    const { JiraFlow, arrow } = await import("../../src/jira/flow.ts");
    const { JiraReads } = await import("../../src/jira/cards.ts");
    const cacheFile = join(tmp, "flow", "workflow.json");
    let status = "To Do";
    let blockDevDone = false;
    let postFunction = false;
    const applied: string[] = [];
    const graph: Record<string, { id: string; to: string }[]> = { "To Do": [{ id: "151", to: "To Do" }, { id: "31", to: "In Progress" }], "In Progress": [{ id: "111", to: "Dev Done" }, { id: "5", to: "In QA" }], "Dev Done": [], "In QA": [] };
    const statusOf = (key: string) => (key === "P-1" ? status : key.slice(2));
    const comments: unknown[] = [];
    const mcp = {
      call: async (name: string, args: Record<string, any>) => {
        if (name === "getJiraIssue") return { fields: { project: { key: "P" }, issuetype: { name: "Task" }, status: { name: statusOf(args.issueIdOrKey) } } };
        if (name === "searchJiraIssuesUsingJql") {
          const wanted = /status = "([^"]+)"/.exec(args.jql)?.[1] as string;
          return { issues: wanted === "In QA" ? [] : [{ key: `S-${wanted}` }] }; // no card sits in In QA: unexplored
        }
        if (name === "executeRead" && args.name === "listJiraIssueTransitions") {
          const rows = (graph[statusOf(args.inputs.issueIdOrKey)] ?? []).filter((t) => !(blockDevDone && t.to === "Dev Done"));
          return { transitions: rows.map((t) => ({ id: t.id, name: `to ${t.to}`, to: { name: t.to }, isAvailable: true })) };
        }
        if (name === "transitionJiraIssue") {
          const t = (graph[status] ?? []).find((x) => x.id === args.transitionId);
          if (!t) throw new Error("bad transition");
          applied.push(t.id);
          status = postFunction && t.to === "Dev Done" ? "Done" : t.to;
          return "";
        }
        throw new Error(`unexpected ${name}`);
      },
      addComment: async (key: string, text: string) => (comments.push([key, text]), { id: "77", created: "c", author: { displayName: "Bot" } }),
    };
    const flow = new JiraFlow({ mcp: mcp as never, cacheFile });
    assert.equal(arrow(["31"]), "--31-->");
    assert.equal(arrow(["31", "111"]), "==31==111==>");
    assert.equal(
      await flow.flow("P-1"),
      ["P-1  P:Task", "", "Current: To Do", "You can:", "    --31--> In Progress", "    ==31==111==> Dev Done", "    ==31==5==> In QA", "and you may have future transitions."].join("\n"),
    );
    assert.ok(existsSync(cacheFile));
    blockDevDone = true; // the sampled graph says Dev Done is next, the card itself says no
    await assert.rejects(flow.move("P-1", "dev done"), /only 1 of 2 hops were applied/);
    assert.deepEqual(applied, ["31"]);
    assert.equal(status, "In Progress");
    blockDevDone = false;
    assert.match(await flow.move("P-1", "Dev Done"), /done 1\/1 Dev Done  \[111 to Dev Done\]\n\nP-1 is now in Dev Done$/);
    assert.deepEqual(applied, ["31", "111"]);
    assert.match(await flow.move("P-1", "Dev Done"), /already in Dev Done/);
    status = "To Do";
    postFunction = true;
    await assert.rejects(flow.move("P-1", "Dev Done"), /expected Dev Done but the card is in Done/);
    await assert.rejects(flow.move("P-1", "Nowhere"), /no status "Nowhere"/);
    await assert.rejects(flow.move("P-1", "In "), /matches several statuses/);
    const reads = new JiraReads(mcp as never);
    assert.equal(await reads.commentAdd("P-1", "done it"), "posted: Bot  c  id=77");
    assert.deepEqual(comments, [["P-1", "done it"]]);
    await assert.rejects(reads.commentAdd("P-1", "  "), /empty/);
  }

  // br. Regression caught: a selector matches the wrong elements or returns pointers that no longer address them, a delete leaves later pointers stale, the HTML written back loses data-local-id or entities, or apply writes anything before every card has passed the drift pre-flight (and the write must be editJiraIssue with the whole HTML and contentFormat html).
  {
    const { select, selectJq, annotated, locate, applyOp, sortKey, parse, serialize } = await import("../../src/jira/html-edit.ts");
    const { JiraEdit, driftToken } = await import("../../src/jira/edit.ts");
    const { JiraMcp } = await import("../../src/jira/mcp.ts");
    const html = '<p data-local-id="a1">셀프체크용 고정 문서입니다.</p><h1 data-local-id="a2">제목</h1><p data-local-id="a3">평범한 <strong>강조</strong> 텍스트</p><h2 data-local-id="a4">첫째</h2><pre data-local-id="a5"><code class="language-python">x = 1\n</code></pre><h2 data-local-id="a6">둘째</h2><table data-local-id="a7"><tbody><tr><td><p>a</p></td><td><p>b</p></td></tr><tr><td><p>c</p></td><td><p>d</p></td><td><p>e</p></td></tr></tbody></table><hr><ul data-local-id="a8"><li data-local-id="a9"><p data-local-id="b1">하나 &amp; 둘</p></li></ul>';
    const doc = parse(html);
    assert.equal(serialize(doc), html, "an untouched description must serialize byte-identical");
    assert.deepEqual(select(doc, "h2"), ["/3", "/5"]);
    assert.deepEqual(select(doc, "tr:nth-child(2) td:nth-child(3)"), ["/6/0/1/2"]);
    assert.deepEqual(select(doc, "strong"), ["/2/1"]);
    assert.deepEqual(select(doc, "pre code.language-python"), ["/4/0"]);
    assert.deepEqual(select(doc, '[data-local-id="a2"]'), ["/1"]);
    assert.throws(() => select(doc, "h2["), /bad selector/);
    assert.deepEqual(selectJq(doc, '.tag == "h2"'), ["/3", "/5"]);
    assert.deepEqual(selectJq(doc, '.attrs["data-local-id"] == "a2" and .text == "제목"'), ["/1"]);
    assert.throws(() => selectJq(doc, "(("), /jq exited/);
    // jq quits on a bad expression without reading its input; more input than a pipe holds makes that an EPIPE every time.
    assert.throws(() => selectJq(parse(`<p>${"x".repeat(4_000_000)}</p>`), "(("), /jq exited \d+:\n.*error/);
    assert.ok(annotated(html).includes('<h2 data-local-id="a4" ptr="/3">첫째</h2>'));
    assert.equal(annotated(html, "/3"), '<h2 data-local-id="a4" ptr="/3">첫째</h2>');
    assert.ok(!serialize(doc).includes("ptr="), "the ptr attribute exists in the shown copy only");
    // pointer ops: deleting /0 shifts later siblings; after lands at index+1 and keeps fragment order; root refused
    const d = parse(html);
    applyOp(d, "/0", "delete", null);
    assert.equal((locate(d, "/0").node as { name: string }).name, "h1");
    applyOp(d, "/0", "after", "<p>x</p><p>y</p>");
    assert.equal(serialize(d).startsWith('<h1 data-local-id="a2">제목</h1><p>x</p><p>y</p><p data-local-id="a3">'), true);
    assert.throws(() => applyOp(d, "", "delete", null), /document root/);
    assert.throws(() => applyOp(d, "/0", "replace", "  "), /needs html/);
    assert.deepEqual(["/2", "/10", "/2/0"].sort(sortKey), ["/2", "/2/0", "/10"]);
    const t = parse(html);
    applyOp(t, "/2/1", "text", "새 강조");
    assert.ok(serialize(t).includes("<strong>새 강조</strong>"));

    // apply pre-flight through the real JiraMcp read and write calls: one editJiraIssue per card, zero on drift
    let card = html;
    const calls: { name: string; args: Record<string, any> }[] = [];
    const mcp = new JiraMcp({ auth: {} as never });
    mcp.call = async (name: string, args: Record<string, any>) => {
      calls.push({ name, args });
      if (name === "getJiraIssue") return { key: args.issueIdOrKey, fields: args.fieldsByKeys === true && args.fields[0] === "description" && args.responseContentFormat === "html" ? { description: card } : {} };
      if (name === "editJiraIssue") return {};
      throw new Error(`unexpected ${name}`);
    };
    const writes = () => calls.filter((c) => c.name === "editJiraIssue");
    const edit = new JiraEdit({ mcp, queueFile: join(tmp, "jira-edit", "queue.json") });
    await assert.rejects(edit.queue({ key: "P-1", op: "delete", selector: "h2" }), /matched 2 nodes/);
    await assert.rejects(edit.queue({ key: "P-1", op: "delete", selector: "nothing" }), /matched nothing/);
    await assert.rejects(edit.queue({ key: "P-1", op: "delete" }), /exactly one of selector/);
    await assert.rejects(edit.queue({ key: "P-1", op: "replace", selector: "h1" }), /needs html/);
    await edit.queue({ key: "P-1", op: "delete", selector: "pre" });
    await edit.queue({ key: "P-1", op: "text", selector: "h1", text: "새 제목" });
    await edit.queue({ key: "P-1", op: "append", jq: '.tag == "ul"', html: "<li><p>셋</p></li>" });
    await edit.queue({ key: "P-1", op: "append", jq: '.tag == "nothing"', html: "<li/>" }).catch(() => undefined); // matches nothing: not staged
    assert.match(edit.status(), /#1 {2}P-1 {2}delete {2}pre[\s\S]*#2 {2}P-1 {2}text[\s\S]*#3 {2}P-1 {2}append/);
    card = html.replace("제목</h1>", "남이 바꾼 제목</h1>"); // someone else edits the staged heading
    const refused = await edit.apply().catch((e: Error) => e.message);
    assert.match(refused, /큐에 담을 때와 내용이 다릅니다/);
    assert.equal(writes().length, 0, "drift must write nothing");
    const token = /token=([0-9a-f]{8})/.exec(refused)?.[1] as string;
    assert.ok(token);
    await assert.rejects(edit.apply("deadbeef"), /맞지 않습니다/);
    assert.equal(writes().length, 0);
    assert.equal(driftToken([{ key: "P-1", ptr: "/1", now: '<h1 data-local-id="a2">남이 바꾼 제목</h1>' }]), token);
    assert.match(await edit.apply(token), /P-1 반영 완료[\s\S]*3건 적용/);
    assert.equal(writes().length, 1, "one write per card, however many entries");
    assert.deepEqual(writes()[0]?.args, {
      issueIdOrKey: "P-1",
      fields: { description: html.replace('<pre data-local-id="a5"><code class="language-python">x = 1\n</code></pre>', "").replace("제목</h1>", "새 제목</h1>").replace("</p></li></ul>", "</p></li><li><p>셋</p></li></ul>") },
      contentFormat: "html",
    });
    assert.equal(edit.status(), "큐가 비어 있습니다.");

    // a css-selected replace on the description sends exactly the expected HTML with contentFormat html
    card = html;
    await edit.queue({ key: "P-1", op: "replace", selector: "h1", html: '<h1 data-local-id="a2">바뀐 제목</h1>' });
    assert.match(await edit.apply(), /P-1 반영 완료[\s\S]*1건 적용/);
    assert.equal(writes().length, 2);
    assert.deepEqual(writes()[1], { name: "editJiraIssue", args: { issueIdOrKey: "P-1", fields: { description: html.replace("제목</h1>", "바뀐 제목</h1>") }, contentFormat: "html" } });
    await edit.queue({ key: "P-1", op: "delete", selector: "hr" });
    assert.match(edit.drop(1, false), /버렸습니다/);
    assert.equal(edit.status(), "큐가 비어 있습니다.");

    // each thread has its own staged queue: another thread's status, drop and apply never see it
    await edit.queue({ key: "P-1", op: "delete", selector: "hr" }, "t-a");
    assert.equal(edit.status("t-b"), "큐가 비어 있습니다.");
    assert.equal(edit.drop(undefined, true, "t-b"), "0건을 버렸습니다.");
    assert.equal(await edit.apply(undefined, "t-b"), "큐가 비어 있습니다.");
    assert.match(edit.status("t-a"), /#1 {2}P-1 {2}delete {2}hr/);
    assert.match(edit.drop(undefined, true, "t-a"), /1건을 버렸습니다/);
    // the old single-array file belongs to holder ""
    const legacyFile = join(tmp, "jira-edit", "legacy.json");
    await writeFile(legacyFile, JSON.stringify([{ key: "P-9", selector: "hr", mode: "css", op: "delete", content: null, all: false, pointers: ["/0"], snapshots: ["<hr>"] }]));
    const legacy = new JiraEdit({ mcp, queueFile: legacyFile });
    assert.match(legacy.status(), /P-9/);
    assert.equal(legacy.status("t-a"), "큐가 비어 있습니다.");

    // ResourceBroker.lock: a second holder on the same name waits until the first returns it; other names do not wait
    const { ResourceBroker } = await import("../../src/orchestrator/resources.ts");
    const broker = new ResourceBroker({ log: () => undefined });
    const order: string[] = [];
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const first = broker.lock("jira-card:P-1", "t-a", async () => { order.push("a-in"); await gate; order.push("a-out"); });
    const second = broker.lock("jira-card:P-1", "t-b", async () => { order.push("b-in"); });
    await broker.lock("jira-card:P-2", "t-c", async () => { order.push("c"); });
    assert.deepEqual(broker.list().find((r) => r.key.includes("P-1"))?.waiting, ["t-b"]);
    open();
    await Promise.all([first, second]);
    assert.deepEqual(order, ["a-in", "c", "a-out", "b-in"]);
    assert.deepEqual(broker.list(), []);
    // a failing body still returns the lock
    await assert.rejects(broker.lock("x", "t-a", async () => { throw new Error("boom"); }), /boom/);
    assert.deepEqual(broker.list(), []);
  }

  // bt. Regression caught: the first gh poll emits every old notification, an update emits twice (or again after a restart), the reasons/repos filters leak, a gh failure (missing, logged out, non-zero exit) crashes or advances the state, or the failure text hides the gh arguments and exit code.
  {
    const { GithubWatch, githubDebounce, htmlUrl } = await import("../../src/sources/github.ts");
    const dir = join(tmp, "github");
    const stateFile = join(dir, "github-state.json");
    const note = (id: string, updated: string, reason: string, repo: string, api: string | null = `https://api.github.com/repos/${repo}/pulls/${id}`) => ({ id, reason, updated_at: updated, subject: { title: `t${id}`, type: "PullRequest", url: api }, repository: { full_name: repo, html_url: `https://github.com/${repo}` } });
    let rows: unknown[] = [note("1", "2026-12-01T00:00:00Z", "mention", "o/r")];
    let fail: { code: number | null; stderr: string; missing?: boolean } | undefined;
    const calls: string[][] = [];
    const gh = async (args: string[]) => {
      calls.push(args);
      return fail ? { code: fail.code, stdout: "", stderr: fail.stderr, ...(fail.missing ? { missing: true } : {}) } : { code: 0, stdout: JSON.stringify(rows), stderr: "" };
    };
    const emitted: { type: string; payload: Record<string, unknown> }[] = [];
    const logsG: string[] = [];
    const mkG = () => new GithubWatch({ stateFile, emit: (i) => emitted.push(i as never), log: (m) => logsG.push(m), gh, now: () => new Date("2026-12-01T00:00:00Z") });
    const src = { everyMin: 2 };
    const g1 = mkG();
    await g1.poll(src);
    assert.equal(emitted.length, 0); // baseline
    assert.ok(!calls[0]?.some((a) => a.startsWith("since=")));
    rows = [note("2", "2026-12-01T00:05:00Z", "review_requested", "o/r"), note("1", "2026-12-01T00:00:00Z", "mention", "o/r")];
    await g1.poll(src);
    assert.deepEqual(emitted.map((e) => e.payload), [{ id: "2", reason: "review_requested", repo: "o/r", type: "PullRequest", title: "t2", url: "https://github.com/o/r/pull/2", updatedAt: "2026-12-01T00:05:00Z" }]);
    assert.ok(calls.at(-1)?.includes("since=2026-12-01T00:00:00Z"));
    await g1.poll(src);
    await mkG().poll(src); // restart
    assert.equal(emitted.length, 1);
    // same thread updated again: a new event; filters apply to emission only
    rows = [note("3", "2026-12-01T00:10:00Z", "subscribed", "o/x"), note("4", "2026-12-01T00:11:00Z", "ci_activity", "o/r", null), note("2", "2026-12-01T00:12:00Z", "comment", "o/r")];
    await mkG().poll({ everyMin: 2, reasons: ["ci_activity", "comment"], repos: ["o/r"] });
    assert.deepEqual(emitted.slice(1).map((e) => [e.payload["id"], e.payload["url"]]), [["4", "https://github.com/o/r"], ["2", "https://github.com/o/r/pull/2"]]);
    assert.equal(htmlUrl("https://api.github.com/repos/o/r/issues/7", undefined), "https://github.com/o/r/issues/7");
    // failures keep the state and are named
    const before = await readFile(stateFile, "utf8");
    const g2 = mkG();
    g2.configure(undefined);
    fail = { code: 1, stderr: "x".repeat(300) };
    rows = [note("9", "2026-12-02T00:00:00Z", "mention", "o/r")];
    await g2.poll(src);
    assert.equal(await readFile(stateFile, "utf8"), before);
    assert.ok(logsG.some((m) => m.includes("api --method GET notifications") && m.includes("exited 1") && m.includes("x".repeat(200)) && !m.includes("x".repeat(201))));
    fail = { code: null, stderr: "spawn gh ENOENT", missing: true };
    await g2.poll(src);
    fail = { code: 4, stderr: "To get started with GitHub CLI, please run:  gh auth login" };
    await g2.poll(src);
    fail = undefined;
    await g2.poll(src);
    assert.deepEqual(emitted.slice(3).map((e) => e.payload["id"]), ["9"]); // recovered: the update missed while failing arrives
    assert.deepEqual(githubDebounce().evaluate({ type: "github.notification", payload: { url: "https://github.com/o/r/pull/2" } } as never), { key: "github:https://github.com/o/r/pull/2", quietMs: 60_000, maxWaitMs: 600_000 });
    const g3 = new GithubWatch({ stateFile: join(dir, "s3.json"), emit: () => {}, log: () => {}, gh: async () => ({ code: 4, stdout: "", stderr: "run gh auth login" }) });
    g3.configure({ everyMin: 60 });
    await g3.poll({ everyMin: 60 });
    assert.equal(g3.status()[0]?.lastError, "run gh auth login");
    g3.stop();
    assert.deepEqual(parseSources("f", { github: {} }).github, { everyMin: 2 });
    assert.deepEqual(parseSources("f", { github: { everyMin: 5, reasons: ["mention"], repos: ["o/r"] } }).github, { everyMin: 5, reasons: ["mention"], repos: ["o/r"] });
    assert.throws(() => parseSources("f", { github: { reasons: "mention" } }), /sources.github.reasons/);
  }

  passed = true;
} finally {
  await finish(passed);
}
