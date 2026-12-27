// Checks: what the ledger of tool calls says of them. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { summarizeToolCalls } from "../../src/observers/tool-calls.ts";
import { resultSize, ToolImage, ToolParts } from "../../src/threads/tool-result.ts";
import { finish } from "../check-light.ts";

let passed = false;
try {
  {
    const t0 = Date.parse("2026-12-13T00:00:00Z");
    const at = (s: number) => new Date(t0 + s * 1000).toISOString();
    const s = summarizeToolCalls(
      [
        { at: at(1), threadId: "a", tool: "x", ms: 1, ok: false },
        { at: at(2), threadId: "b", tool: "y", ms: 1, ok: true },
        { at: at(3), threadId: "a", tool: "x", ms: 1, ok: true },
        { at: at(4), threadId: "b", tool: "y", ms: 1, ok: true },
      ],
      t0,
    );
    assert.equal(s.tools.find((t) => t.tool === "x")?.retriesAfterError, 1);
    assert.equal(s.tools.find((t) => t.tool === "y")?.retriesAfterError, undefined);
    // An error that keeps coming back leads, with its count, even when newer one-off errors came after it.
    const failed = (i: number, error: string) => ({ at: at(10 + i), threadId: "a", tool: "z", ms: 1, ok: false, error });
    const common = summarizeToolCalls([1, 2, 3, 4].map((i) => failed(i, `Could not read https://example.com/${"p".repeat(i)}: HTTP 40${i}`)).concat(["one", "two", "three"].map((e, i) => failed(9 + i, e))), t0).tools[0]?.commonErrors;
    assert.deepEqual(common?.map((e) => [e.count, e.error]), [[4, "Could not read https://example.com/pppp: HTTP 404"], [1, "three"], [1, "two"]]);
    // A slow call names its input and its error: without them nobody could tell which address hung.
    const hung = { at: at(5), threadId: "a", tool: "web_read", ms: 900_000, ok: false, input: '{"url":"https://example.com/v"}', error: "no answer" };
    assert.deepEqual(summarizeToolCalls([hung], t0).slowest, [hung]);
    // An image counts as one image, never as the chars of its base64: a screenshot is not text in the context.
    const picture = "A".repeat(900_000);
    assert.deepEqual(resultSize(new ToolImage(picture, "image/png")), { images: 1 });
    assert.deepEqual(resultSize(new ToolParts([{ type: "text", text: "four" }, { type: "image", data: picture, mimeType: "image/png" }])), { chars: 4, images: 1 });
    assert.deepEqual([resultSize("abc"), resultSize({ a: 1 }), resultSize(undefined)], [{ chars: 3 }, { chars: 7 }, {}]);
    const sized = summarizeToolCalls([{ at: at(1), tool: "shot", ms: 1, ok: true, images: 1 }, { at: at(2), tool: "shot", ms: 1, ok: true, images: 1, chars: 4 }], t0);
    assert.deepEqual([sized.tools[0]?.images, sized.tools[0]?.totalChars], [2, 4]);
    // The [cost] line: a slow call says so with the tool's running total, a quick one of a usually slow tool is praised, the rest stay silent.
    const { feltCost, usualTimes } = await import("../../src/observers/tool-calls.ts");
    const slow = usualTimes([1, 2, 3, 4, 5].map((i) => ({ at: at(i), tool: "build", ms: 60_000, ok: true })), t0).get("build");
    assert.equal(feltCost("build", 60_000, slow), "[cost] build took 60s · last 7 days: 5 calls, 5 min in all, usually 60s");
    assert.match(feltCost("build", 5_000, slow) ?? "", /took 5s, usually 60s/);
    assert.equal(feltCost("build", 5_000, undefined), undefined);
    assert.equal(feltCost("recall", 300, { calls: 90, totalMs: 9_000, p50Ms: 100 }), undefined);
    // Repeated hand work: a 3-call run seen in two threads, and a code_run input head seen thrice; one thread alone is not a pattern.
    const { inputPreview } = await import("../../src/observers/tool-calls.ts");
    const seq = (thread: string, base: number) => ["recall", "web_read", "memory_write"].map((tool, i) => ({ at: at(base + i), threadId: thread, tool, ms: 1, ok: true }));
    const runs = [0, 1, 2].map((i) => ({ at: at(50 + i), threadId: `c${i}`, tool: "code_run", ms: 1, ok: true, input: inputPreview("code_run", { code: "const r = await tools.recall({ query: 'x' }); return r.length" }) }));
    const rep = summarizeToolCalls([...seq("a", 10), ...seq("b", 20), ...seq("solo", 30).map((r) => ({ ...r, tool: `${r.tool}_only` })), ...runs], t0).repeats;
    assert.deepEqual(rep.sequences, [{ sequence: "recall → web_read → memory_write", count: 2, threads: 2 }]);
    assert.equal(rep.codeRuns[0]?.count, 3);
    assert.equal(inputPreview("secret_request", { name: "k" }), undefined, "secret tools keep no input");
    assert.ok(inputPreview("web_read", { url: "x", token: "ghp_abcdefghijklmnop1234" })?.includes("[secret]") && !inputPreview("web_read", { token: "ghp_abcdefghijklmnop1234" })?.includes("ghp_"), "credentials are masked");
  }
  passed = true;
} finally {
  await finish(passed);
}
