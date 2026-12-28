// Checks: the readers web_read hands to a thread (the readers themselves: scripts/checks/web-read.ts). Run alone: node src/tools/web/web.check.ts.
import assert from "node:assert/strict";
import { finish } from "../../../scripts/check-light.ts";
import { ToolImage, ToolParts } from "../../threads/tool-result.ts";
import { webReadTool, type WebRun } from "./index.ts";

let passed = false;
try {
  // Regression caught: a guest's reads spent the user's Gemini plan or reached the personal servers once web_read held those readers.
  let spent = 0;
  let got: Awaited<ReturnType<Awaited<ReturnType<WebRun["reader"]>>["readWeb"]>> = "page";
  let asked: unknown;
  let readers: Parameters<Awaited<ReturnType<WebRun["reader"]>>["readWeb"]>[1] = {};
  const gemini = async () => { spent++; return undefined; };
  const hub = { serverNames: () => ["parallel-search"], callTool: async (name: string) => { spent++; return { content: [{ type: "text", text: name }] }; } };
  const open: WebRun = {
    guest: false, work: false, hubAllowed: true, geminiFetch: gemini, hub,
    reader: async () => ({ readWeb: async (args, given) => { asked = args; readers = given ?? {}; return got; }, excerptText: (raw) => `excerpts of ${raw}` }),
    app: async () => ({ youtubeRead: async (_fetch, url, question) => ({ url, answer: `watched for ${question}` }), videoRead: async () => "heard" }),
  };
  const read = async (run: Partial<WebRun> = {}, args: object = {}) => webReadTool({ ...open, ...run }).run({ url: "https://x.test/", ...args });

  assert.equal(await read({}, { max_chars: 5, pages: "2" }), "page");
  assert.deepEqual(asked, { url: "https://x.test/", max_chars: 5, pages: "2" });
  assert.equal(spent, 0, "a reader costs only when the page needs it");
  assert.deepEqual([await readers?.youtube?.("u", "q"), await readers?.video?.(new Uint8Array(), "video/mp4", "q"), await readers?.excerpts?.("u")], ["watched for q", "heard", "excerpts of parallel-search__web_fetch"]);
  assert.equal(spent, 3);

  const offered = async (run: Partial<WebRun>) => (await read(run), Object.keys(readers ?? {}));
  assert.deepEqual(await offered({ guest: true }), [], "a guest's video link is read as a page");
  assert.deepEqual(await offered({ work: true }), ["youtube", "video"], "the excerpts service is a personal server");
  assert.deepEqual(await offered({ hubAllowed: false }), ["youtube", "video"]);
  assert.deepEqual(await offered({ hub: { ...hub, serverNames: () => ["other"] } }), ["youtube", "video"]);
  assert.deepEqual(await offered({ geminiFetch: undefined, hub: undefined }), []);

  got = { data: "AA", mimeType: "image/png" };
  assert.ok(await read() instanceof ToolImage);
  got = { data: "AA", mimeType: "image/png", note: "nine moments" };
  assert.deepEqual((await read() as ToolParts).parts, [{ type: "text", text: "nine moments" }, { type: "image", data: "AA", mimeType: "image/png" }]);
  passed = true;
} finally {
  await finish(passed);
}
