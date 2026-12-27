// Checks: the user's slips over the panel's routes; the slip itself: slips.ts. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { finish, tmp } from "../check-light.ts";
import { get, openPanel, post } from "../check-panel.ts";

let passed = false;
const panel = await openPanel({ chatSend: () => "th-new" }, { uploadDir: join(tmp, "uploads") });
try {
  // Each on its own conversation's canvas, the shelf's beside all of them, an empty chat's gone along with its first message.
  const slip = (id: string, thread: string, more: object = {}) => ({ id: `slip-${id}-0`, thread, x: 1, y: 2, text: id, at: "2026-12-20T00:00:00.000Z", ...more });
  /** Posts and reads the answer, so its connection does not outlive the panel. */
  const send = async (path: string, body: object) => { const got = await post(panel, path, body); await got.arrayBuffer(); return got.status; };
  const put = (s: object) => send("/api/slips", { put: s });
  const on = async (thread: string) => ((await (await get(panel, `/api/slips?thread=${thread}`)).json()) as { slips: { text: string; thread: string; image?: string; file?: string }[] }).slips;
  assert.deepEqual([await put(slip("mine", "th-a")), await put(slip("other", "th-b")), await put(slip("shelf", "")), await put(slip("early", "new"))], [200, 200, 200, 200]);
  assert.deepEqual((await on("th-a")).map((s) => s.text), ["mine", "shelf"]);
  // Moved onto another canvas it leaves the first; thrown away it is on none, and put again it is back.
  await put(slip("shelf", "th-b"));
  assert.deepEqual([(await on("th-a")).map((s) => s.text), (await on("th-b")).map((s) => s.text)], [["mine"], ["other", "shelf"]]);
  const picture = { image: `data:image/png;base64,${Buffer.from("png").toString("base64")}` };
  assert.equal(await put(slip("pic", "th-c", picture)), 200);
  const [pic] = await on("th-c");
  assert.ok(pic?.image?.startsWith("/api/slips/image?id=") && pic.file === undefined, JSON.stringify(pic));
  await send("/api/slips", { drop: "slip-pic-0" });
  assert.deepEqual(await on("th-c"), []);
  await put(slip("pic", "th-c", { image: pic?.image }));
  const shown = await get(panel, (await on("th-c"))[0]?.image ?? "");
  assert.deepEqual([shown.status, shown.headers.get("content-type"), await shown.text()], [200, "image/png", "png"]);
  // It shows this panel's pictures only, and a file of the host's is never named by the browser.
  for (const bad of [slip("x", "th-a", { image: "https://elsewhere.example/a.png" }), slip("x", "th-a", { image: "/api/state" }), slip("x", "../a"), { ...slip("x", "th-a"), x: "1" }]) assert.equal(await put(bad), 400, JSON.stringify(bad));
  await put(slip("file", "th-d", { file: "/etc/hosts" }));
  const hosts = await get(panel, "/api/slips/image?id=slip-file-0");
  assert.equal(hosts.status, 404, await hosts.text());
  const begun = (await (await post(panel, "/api/chat/send", { newThread: true, fresh: true, text: "begin" })).json()) as { threadId: string };
  assert.deepEqual([begun.threadId, (await on("new")).length, (await on("th-new")).map((s) => s.text)], ["th-new", 0, ["early"]]);
  passed = true;
} finally {
  await panel.close();
  await finish(passed);
}
