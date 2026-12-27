// Checks: web_read, its readers and the charset of a page. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTools } from "../../src/threads/agent-thread.ts";
import { finish } from "../check-light.ts";

let passed = false;
try {
  // Regression caught: web_read opened any address, so an external page could have the agent read a local service
  // (127.0.0.1, the LAN, link-local metadata) back into the conversation, directly, by DNS, or through a redirect.
  {
    const { assertPublicUrl, privateAddress, bodyKind } = await import("../../src/web/read.ts");
    // Regression caught: a raw README (text/plain) was refused as "Not an HTML page", so its tail past the GitHub API cap
    // was readable only as an excerpt.
    assert.equal(bodyKind("text/plain; charset=utf-8"), "text");
    assert.equal(bodyKind("text/html; charset=utf-8"), "html");
    assert.equal(bodyKind("application/json"), "json");
    assert.deepEqual(["image/png", "application/pdf", "application/javascript", "application/rss+xml", "application/xhtml+xml"].map(bodyKind), ["image", "pdf", "text", "text", "html"]);
    assert.throws(() => bodyKind("audio/mpeg"));
    // Regression caught: a video file was refused, so a post whose content is only in its video was filed as having none.
    assert.equal(bodyKind("video/mp4"), "video");
    // The last one is how a URL spells ::ffff:127.0.0.1; it passed as a public address.
    for (const ip of ["::ffff:7f00:1","127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.0.1", "169.254.169.254", "100.100.1.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1"]) assert.equal(privateAddress(ip), true, ip);
    for (const ip of ["8.8.8.8", "172.32.0.1", "2606:4700::1111"]) assert.equal(privateAddress(ip), false, ip);
    const pub = async () => ["93.184.216.34"];
    const toLoopback = async () => ["127.0.0.1"];
    for (const bad of ["http://127.0.0.1:8765/api", "http://localhost:3000/", "http://[::1]/", "http://printer.local/", "file:///etc/passwd"]) {
      await assert.rejects(assertPublicUrl(bad, pub), bad);
    }
    await assert.rejects(assertPublicUrl("https://rebind.example/", toLoopback));
    assert.equal((await assertPublicUrl("https://example.com/a?b=1", pub)).hostname, "example.com");
  }

  // Regression caught: web_read stopped at the first refusal or empty page and told the agent which tool to try next, and
  // excerpts came back looking like the full text.
  {
    const { WebReadError, carriesKey, excerptText, paperRef, readWeb } = await import("../../src/web/read.ts");
    const article = (word: string) => `<html><head><title>T</title></head><body><article><h1>T</h1><p>${`${word} `.repeat(400)}</p></article></body></html>`;
    const html = (body: string) => ({ kind: "html" as const, body, finalUrl: "https://a.example/x" });
    const refused = (status: number) => { throw new WebReadError(`HTTP ${status}`, { status, refused: true }); };
    const shown = (body: string, text = "", status = 200) => async () => ({ status, finalUrl: "https://a.example/x", html: body, text });
    const no = async () => { throw new Error("not to be reached"); };
    const url = "https://a.example/x";
    const uas: string[] = [];
    assert.match(String(await readWeb({ url }, { fetch: async (_u, ua) => { uas.push(ua); return uas.length === 1 ? refused(403) : html(article("plain")); }, render: no })), /plain plain/);
    assert.ok(uas.length === 2 && uas[1]!.startsWith("rhobot/"), "a refused fetch is tried once more under rhobot's own name");
    // An empty shell goes to the browser at once; what is no article there still gives its visible text, and says so.
    let fetches = 0;
    const shell = async () => { fetches++; return html("<html><body><div id=app></div></body></html>"); };
    assert.match(String(await readWeb({ url }, { fetch: shell, render: shown(article("rendered")) })), /read in a browser[\s\S]*rendered rendered/);
    assert.equal(fetches, 1);
    assert.match(String(await readWeb({ url }, { fetch: shell, render: shown("<html><body></body></html>", "월요일 편성표 ".repeat(40)) })), /all visible text, menus included[\s\S]*편성표/);
    // Regression caught: a blog whose page is only a frame around the post (Naver) gave no text at all. Another site's frame (an ad) is not the post.
    const framed = (src: string) => async (u: string) => (u === url ? html(`<html><body><iframe src="${src}"></iframe></body></html>`) : u === "https://a.example/post?a=1&b=2" ? html(article("framed")) : html(article("advert")));
    assert.match(String(await readWeb({ url }, { fetch: framed("/post?a=1&amp;b=2"), render: no })), /read from the page's frame[\s\S]*framed framed/);
    await assert.rejects(readWeb({ url }, { fetch: framed("https://ads.example/x"), render: shown("", "", 403) }), /no article body.*browser: HTTP 403/);
    // Excerpts come last and are named as such; a site that said "too many requests" gets no browser.
    let rendered = 0;
    const cutUp = await readWeb({ url }, { fetch: async () => refused(429), render: async () => { rendered++; throw new Error("x"); }, excerpts: async () => "part one ... part two" });
    assert.ok(String(cutUp).startsWith("[EXCERPTS, not the full text") && String(cutUp).includes("part two") && rendered === 0, String(cutUp));
    await assert.rejects(readWeb({ url }, { fetch: async () => refused(403), render: shown("", "", 403) }), /Could not read .*HTTP 403.*browser: HTTP 403/);
    // A missing page and a private address end it; a link with a key in it never goes to the excerpts service.
    await assert.rejects(readWeb({ url }, { fetch: async () => { throw new WebReadError("HTTP 404", { status: 404, final: true }); }, render: no, excerpts: no }), /HTTP 404/);
    // Regression caught: a protected account's post (the post API says 404 or 401) was written off as unreadable though the user's own login opens it.
    const post = "https://api.fxtwitter.com/2/conversation/123";
    await assert.rejects(readWeb({ url: post }, { fetch: async () => { throw new WebReadError("HTTP 404", { status: 404, final: true }); }, render: no }), /HTTP 404.*ego_browser open https:\/\/x\.com\/i\/status\/123 /);
    await assert.rejects(readWeb({ url: post }, { fetch: async () => refused(401), render: shown("", "", 401) }), /ego_browser open https:\/\/x\.com\/i\/status\/123 /);
    await assert.rejects(readWeb({ url }, { fetch: async () => refused(401), render: shown("", "", 401) }), (e: Error) => !e.message.includes("ego_browser"));
    await assert.rejects(readWeb({ url: "http://127.0.0.1:7333/" }, { render: no, excerpts: no }), /private network/);
    let handed = 0;
    await assert.rejects(readWeb({ url: `${url}?token=abc` }, { fetch: async () => refused(403), render: shown("", "", 403), excerpts: async () => { handed++; return "x"; } }));
    assert.equal(handed, 0);
    assert.deepEqual(["https://a.example/?q=1", "https://a.example/?X-Amz-Signature=1", "https://u:p@a.example/"].map(carriesKey), [false, true, true]);
    assert.equal(excerptText(JSON.stringify({ results: [{ title: "T", publish_date: null, excerpts: ["a", "b"] }] })), "# T\n\na\n\nb");
    // One url, the right reader: JSON keeps its bare body and pages by offset, a video goes to the Gemini app, PDF options need a PDF.
    const json = async () => ({ kind: "json" as const, body: '{"a":12345}', finalUrl: url });
    assert.equal(await readWeb({ url }, { fetch: json }), '{"a":12345}');
    assert.match(String(await readWeb({ url, offset: 2, max_chars: 3 }, { fetch: json })), /^a":\n\n\[truncated: 6 more chars; call again with offset 5\]$/);
    assert.match(String(await readWeb({ url: "https://youtu.be/dQw4w9WgXcQ", question: "몇 분?" }, { fetch: no, youtube: async (_u, q) => `답: ${q}` })), /답: 몇 분\?/);
    // Regression caught: with the Gemini app refusing, a video gave nothing at all, though its page has the captions.
    const refusing = async () => { throw new Error("Gemini app 502: X"); };
    assert.match(String(await readWeb({ url: "https://youtu.be/dQw4w9WgXcQ" }, { fetch: async () => html(article("caption")), render: no, youtube: refusing })), /^\[NOT WATCHED \(Gemini app 502: X\)[\s\S]*caption caption/);
    await assert.rejects(readWeb({ url: "https://youtu.be/dQw4w9WgXcQ" }, { fetch: async () => refused(403), render: shown("", "", 403), youtube: refusing }), /Gemini app 502: X.*Could not read/);
    await assert.rejects(readWeb({ url, pages: "2" }, { fetch: json }), /not a PDF/);
    assert.deepEqual(await readWeb({ url }, { fetch: async () => ({ kind: "image" as const, data: "AQID", mimeType: "image/png" }) }), { data: "AQID", mimeType: "image/png" });
    for (const p of ["2401.12345", "arXiv:2401.12345v2", "hep-th/9901001", "10.1145/3292500.3330701", "https://arxiv.org/abs/2401.12345", "https://huggingface.co/papers/2401.12345", "https://doi.org/10.1145/1"]) assert.equal(paperRef(p), p);
    for (const p of ["https://arxiv.org/list/cs.AI/recent", "https://dl.acm.org/doi/10.1145/1", "https://blog.example/2401.12345"]) assert.equal(paperRef(p), undefined, p);
    // Regression caught: an address without https:// was refused as "Not a url".
    let opened = "";
    await readWeb({ url: " a.example/x?q=1 " }, { fetch: async (u) => { opened = u; return json(); } });
    assert.equal(opened, "https://a.example/x?q=1");
    // Regression caught: a Naver blog post's desktop address gave 0 words, in the browser too.
    for (const [asked, read] of [["https://blog.naver.com/someone/123", "https://m.blog.naver.com/someone/123"], ["blog.naver.com/PostView.naver?blogId=a&logNo=1", "https://m.blog.naver.com/PostView.naver?blogId=a&logNo=1"], ["https://m.blog.naver.com/someone/123", "https://m.blog.naver.com/someone/123"], ["https://a.example/?u=https://blog.naver.com/a/1", "https://a.example/?u=https://blog.naver.com/a/1"]] as const) {
      await readWeb({ url: asked }, { fetch: async (u) => { opened = u; return json(); } });
      assert.equal(opened, read);
    }
    const { withScheme } = await import("../../src/web/read.ts");
    assert.equal(paperRef(withScheme("arxiv.org/abs/2401.12345")), "https://arxiv.org/abs/2401.12345");
    for (const p of ["math.AG/0601001", "10.1145/3292500.3330701", "arXiv:2401.12345v2", "http://a.example/", "file:///etc/passwd", "그냥 글"]) assert.equal(withScheme(p), p);

    // Regression caught: a guest's reads spent the user's Gemini plan or reached the personal servers once web_read held those readers.
    const { toolCatalog } = await import("../../src/threads/tools.ts");
    let spent = 0;
    const deps = { geminiFetch: async () => { spent++; return undefined; }, hub: { serverNames: () => ["parallel-search"], listTools: async () => [], callTool: async () => { spent++; return {}; } } } as never;
    const reader = (tools: object) => toolCatalog({ tools: tools as AgentTools, deps }).find((t) => t.name === "web_read")!;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;
    try {
      await assert.rejects(async () => reader({}).run({ url: "https://youtu.be/dQw4w9WgXcQ" }), /logged out/);
      assert.equal(spent, 1);
      await assert.rejects(async () => reader({ guest: true }).run({ url: "https://youtu.be/dQw4w9WgXcQ" }));
    } finally { globalThis.fetch = realFetch; }
    assert.equal(spent, 1, "a guest's video link is read as a page");
    // Regression caught: a Nexus run had only the built-in WebSearch, which Fireworks refuses, so it could not search at all.
    const asked: unknown[] = [];
    const hub = { serverNames: () => ["parallel-search"], listTools: async () => [], callTool: async (name: string, args: unknown) => { asked.push([name, args]); return { content: [{ type: "text", text: "found" }] }; } };
    const named = (ownSearch: boolean) => toolCatalog({ tools: {} as AgentTools, deps: { hub } as never, groups: ["web"], ownSearch, ...(ownSearch ? { pageChars: 24_000 } : {}) });
    assert.equal(await named(true).find((t) => t.name === "web_search")?.run({ objective: "o", queries: ["q"] }), "found");
    assert.deepEqual(asked, [["parallel-search__web_search_preview", { objective: "o", search_queries: ["q"] }]]);
    assert.equal(named(true).some((t) => t.name === "mcp"), false, "the rest of the hub stays closed");
    assert.equal(named(false).some((t) => t.name === "web_search"), false);
    // Regression caught: a long page was moved to a file the Nexus run has no tool to open, so the rest of it was lost.
    globalThis.fetch = (async () => new Response(JSON.stringify({ rows: "x".repeat(70_000) }), { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
    try {
      const page = String(await named(true).find((t) => t.name === "web_read")?.run({ url: "https://a.example/tree.json", max_chars: 60_000 }));
      assert.ok(page.length < 25_000 && /offset 24000/.test(page), page.slice(-200));
      assert.ok(String(await named(false).find((t) => t.name === "web_read")?.run({ url: "https://a.example/tree.json" })).length > 50_000);
    } finally { globalThis.fetch = realFetch; }
    const work = toolCatalog({ tools: { work: true } as AgentTools, deps: { hub } as never, groups: ["web"], ownSearch: true });
    assert.equal(work.some((t) => t.name === "web_search"), false, "the work chat's queries stay off the personal search server");
  }

  // Regression caught: web_read and the watcher decoded every page as UTF-8, so EUC-KR and Shift_JIS pages came back as replacement characters.
  {
    const { decodeBody } = await import("../../src/web/charset.ts");
    const { Watch } = await import("../../src/sources/watch.ts");
    const bytes = (...parts: (string | number[])[]) => new Uint8Array(parts.flatMap((p) => (typeof p === "string" ? [...Buffer.from(p, "utf8")] : p))).buffer;
    const korean = [0xc7, 0xd1, 0xb1, 0xdb]; // "한글" in EUC-KR
    const japanese = [0x94, 0x4c]; // "猫" in Shift_JIS
    assert.match(decodeBody(bytes("<p>", korean), "text/html; charset=EUC-KR"), /한글/);
    assert.match(decodeBody(bytes('<meta http-equiv="Content-Type" content="text/html; charset=Shift_JIS"><p>', japanese), "text/html"), /猫/);
    assert.match(decodeBody(bytes('<?xml version="1.0" encoding="euc-kr"?><t>', korean), "application/xml"), /한글/);
    assert.match(decodeBody(bytes(`<!--${"x".repeat(1200)}--><meta charset="euc-kr"><p>`, korean), "text/html"), /한글/);
    // UTF-8 stays the answer when nothing, something unknown, or only a comment or a Markdown example declares otherwise.
    assert.match(decodeBody(bytes("<p>한글"), "text/html"), /한글/);
    assert.match(decodeBody(bytes('<meta charset="nope"><p>한글'), "text/html"), /한글/);
    assert.match(decodeBody(bytes('<!-- <meta charset="euc-kr"> --><p>한글'), "text/html"), /한글/);
    assert.match(decodeBody(bytes('`<meta charset="euc-kr">` 한글'), "text/markdown"), /한글/);

    const dir = await mkdtemp(join(tmpdir(), "rhobot-charset-"));
    const seen: unknown[] = [];
    let price = "1";
    const watch = new Watch({ stateFile: join(dir, "s.json"), emit: (e) => void seen.push(e.payload), log: () => {}, fetch: (async () => new Response(bytes("<p>", korean, ` price ${price} won now`), { headers: { "content-type": "text/html; charset=euc-kr" } })) as unknown as typeof fetch });
    const page = { url: "https://example.com/", kind: "page" as const, everyMin: 60 };
    await watch.poll(page);
    price = "2";
    await watch.poll(page);
    assert.match(JSON.stringify(seen), /한글 price 2/);
  }
  passed = true;
} finally {
  await finish(passed);
}
