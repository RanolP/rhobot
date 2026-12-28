// Checks: what the tools that cut and measure hand back (the work itself: scripts/checks/image-edit.ts, measure.ts). Run alone: node src/tools/measure/measure.check.ts.
import assert from "node:assert/strict";
import { finish } from "../../../scripts/check-light.ts";
import { toolResult } from "../../threads/tool-result.ts";
import { measureTools } from "./index.ts";

let passed = false;
try {
  // Regression caught: only a temp path comes back (agents cannot Read there, so a cut that misses the face is sent unseen).
  const asked: unknown[] = [];
  const picture = { data: "AA", mimeType: "image/png" };
  const measured = async (a: unknown) => { asked.push(a); return { result: { found: 1 }, picture: { path: "/t/p.png", ...picture } }; };
  const tools = measureTools({
    image: async () => ({ imageEdit: async (a) => { asked.push(a); return { path: "/t/out.png", source: { width: 2, height: 2 }, result: { width: 1, height: 1 }, preview: picture }; } }),
    measure: async () => ({ imageMeasure: measured, voiceMeasure: measured }),
  });
  const says: Record<string, object> = {
    image_edit: { path: "/t/out.png", source: { width: 2, height: 2 }, result: { width: 1, height: 1 } },
    image_measure: { found: 1, path: "/t/p.png" },
    voice_measure: { found: 1, path: "/t/p.png" },
  };
  assert.deepEqual(tools.map((t) => t.name), Object.keys(says));
  for (const tool of tools) {
    const args = { source: `of ${tool.name}`, ...(tool.name === "image_measure" ? { op: "colors" } : {}) };
    const { content, isError } = await toolResult(() => tool.run(args));
    assert.equal(isError, undefined, JSON.stringify(content));
    const [text, image] = content;
    assert.ok(text?.type === "text");
    assert.deepEqual(JSON.parse(text.text), says[tool.name]);
    assert.deepEqual(image, { type: "image", ...picture }, tool.name);
    assert.deepEqual(asked.pop(), args);
  }
  passed = true;
} finally {
  await finish(passed);
}
