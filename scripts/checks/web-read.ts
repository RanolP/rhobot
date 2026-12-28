// Checks: web_read's readers and in which order they are asked. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { finish } from "../check-light.ts";

let passed = false;
try {
  // Regression caught: web_read stopped at the first refusal or empty page and told the agent which tool to try next, and
  // excerpts came back looking like the full text.
  {
    const { carriesKey, excerptText, paperRef, readWeb } = await import("../../src/web/read.ts");
    const { WebReadError } = await import("../../src/web/public-url.ts");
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
    // Regression caught: a site that had begun to refuse every page (GeekNews, asked too fast) was asked for page after page, a browser each time.
    {
      let asked = 0;
      let clock = 0;
      const now = () => clock;
      const at = (host: string, n: number, status: number) => readWeb({ url: `https://${host}/${n}` }, { now, fetch: async () => { asked++; return refused(status); }, render: shown("", "", status) });
      const asks = async (host: string, n: number, status: number) => { asked = 0; await assert.rejects(at(host, n, status), /Could not read/); return asked; };
      for (const n of [1, 1, 1, 2, 3]) assert.equal(await asks("busy.example", n, 403), 2, "the same page again is no sign of a block");
      await assert.rejects(at("busy.example", 4, 403), /not asked: busy\.example refused the last 3 pages.*15 more min/);
      assert.equal(await asks("busy.example", 4, 403), 0);
      assert.equal(await asks("other.example", 1, 403), 2, "only that site is left alone");
      assert.match(String(await readWeb({ url: "https://busy.example/5" }, { now, fetch: no, render: no, excerpts: async () => "part" })), /^\[EXCERPTS/);
      clock = 15 * 60_000;
      assert.equal(await asks("busy.example", 4, 403), 2, "asked again after the wait");
      // A page read in between clears it, and pages that only want a login (401) never count.
      for (const n of [1, 2]) await asks("fine.example", n, 403);
      await readWeb({ url: "https://fine.example/ok" }, { now, fetch: async () => html(article("fine")), render: no });
      assert.equal(await asks("fine.example", 3, 403), 2);
      assert.equal(await asks("fine.example", 4, 403), 2);
      for (const n of [1, 2, 3, 4]) assert.equal(await asks("login.example", n, 401), 2);
    }
    const { withScheme } = await import("../../src/web/read.ts");
    assert.equal(paperRef(withScheme("arxiv.org/abs/2401.12345")), "https://arxiv.org/abs/2401.12345");
    for (const p of ["math.AG/0601001", "10.1145/3292500.3330701", "arXiv:2401.12345v2", "http://a.example/", "file:///etc/passwd", "그냥 글"]) assert.equal(withScheme(p), p);
  }
  passed = true;
} finally {
  await finish(passed);
}
