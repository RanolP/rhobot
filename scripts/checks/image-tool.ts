// Checks: what the image_edit tool hands back. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { measureTools } from "../../src/threads/measure-tools.ts";
import { toolResult } from "../../src/threads/tool-result.ts";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  // image_edit shows its result. Regression caught: only a temp path comes back (agents cannot Read there, so a cut that misses
  // the face is sent unseen).
  if (process.platform === "darwin") {
    const source = join(tmp, "dot.gif");
    writeFileSync(source, Buffer.from("R0lGODdhAQABAIAAAP8AAAAAACwAAAAAAQABAAACAkQBADs=", "base64"));
    const edit = measureTools().find((t) => t.name === "image_edit")!;
    const { content, isError } = await toolResult(() => edit.run({ source }));
    assert.equal(isError, undefined, JSON.stringify(content));
    const [text, image] = content;
    assert.ok(text?.type === "text" && image?.type === "image" && image.mimeType === "image/png");
    // The source is no PNG: sips tells its size.
    const { path, ...sizes } = JSON.parse(text.text) as { path: string };
    assert.deepEqual(sizes, { source: { width: 1, height: 1 }, result: { width: 1, height: 1 } });
    assert.equal(image.data, readFileSync(path).toString("base64"));
  }
  passed = true;
} finally {
  await finish(passed);
}
