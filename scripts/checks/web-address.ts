// Checks: which addresses web_read opens, what a body is, and its charset (its readers: web-read.ts). Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  // Regression caught: web_read opened any address, so an external page could have the agent read a local service
  // (127.0.0.1, the LAN, link-local metadata) back into the conversation, directly, by DNS, or through a redirect.
  {
    const { bodyKind } = await import("../../src/web/read.ts");
    const { assertPublicUrl, privateAddress } = await import("../../src/web/public-url.ts");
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

    const seen: unknown[] = [];
    let price = "1";
    const watch = new Watch({ stateFile: join(tmp, "s.json"), emit: (e) => void seen.push(e.payload), log: () => {}, fetch: (async () => new Response(bytes("<p>", korean, ` price ${price} won now`), { headers: { "content-type": "text/html; charset=euc-kr" } })) as unknown as typeof fetch });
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
