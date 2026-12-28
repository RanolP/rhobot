// Checks: what the video and speech tools ask of their makers, and that speech is paid for only past the guard. Run alone: node src/tools/make/make.check.ts.
import assert from "node:assert/strict";
import { finish } from "../../../scripts/check-light.ts";
import { makeTools } from "./index.ts";

let passed = false;
try {
  const calls: unknown[][] = [];
  const concepts = [{ name: "rain", songs: [{ backing: "u" }, {}] }];
  const tools = makeTools({
    video: async () => ({ videoRender: async (a) => { calls.push([a]); return "v.mp4"; } }),
    karaoke: async () => ({ songsOfNote: async () => concepts, makeKaraoke: async (...a: unknown[]) => { calls.push(a); return "k.mp4"; } }) as never,
    tts: async () => ({
      ttsBatch: async (a, { refusal }) => { calls.push(["batch", a]); return refusal({ usd: 1 } as never); },
      ttsMeasure: async (...a) => { calls.push(["measure", ...a]); return "m"; },
      ttsVoices: async (...a) => { calls.push(["voices", ...a]); return "v"; },
    }),
    refusal: async (input, detail) => `held ${JSON.stringify([input, detail])}`,
  });
  const run = async (name: string, args: object) => { const tool = tools.find((t) => t.name === name); assert.ok(tool, name); return tool.run(args); };

  assert.equal(await run("video_render", { project: "/p", render: false }), "v.mp4");
  assert.deepEqual(calls.splice(0), [[{ project: "/p", render: false }]]);

  // Without a concept the note's are listed and nothing is made.
  assert.deepEqual(await run("karaoke_video", { note: "n" }), [{ concept: "rain", songs: 2, with_backing: 1 }]);
  assert.deepEqual(calls, []);
  await run("karaoke_video", { note: "n", concept: "rain", seed: 0 });
  assert.deepEqual(calls.splice(0), [[concepts, { concept: "rain", seed: 0 }]]);

  // The guard is shown the set and the approved sum; measuring and listing voices go past the batch.
  const approve = { usd: 2, providers: ["fish"] };
  assert.equal(await run("tts_batch", { set: "s", provider: "fish", approve }), `held ${JSON.stringify([{ set: "s", approve }, { usd: 1 }])}`);
  assert.deepEqual([await run("tts_batch", { set: "s", provider: "fish", measure: true, only: ["a"] }), await run("tts_batch", { set: "s", provider: "fish", voices: true, query: "q" })], ["m", "v"]);
  assert.deepEqual(calls, [["batch", { set: "s", provider: "fish", approve }], ["measure", "s", "fish", ["a"]], ["voices", "fish", "q"]]);
  await assert.rejects(run("tts_batch", { set: "s", measure: true }), /measure needs a provider/);
  await assert.rejects(run("tts_batch", { set: "s", voices: true }), /voices needs a provider/);
  passed = true;
} finally {
  await finish(passed);
}
