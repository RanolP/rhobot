// Checks: the small model is asked with the stored key, and a training starts only when all it needs is given. Run alone: node src/tools/tinker/tinker.check.ts.
import assert from "node:assert/strict";
import { finish } from "../../../scripts/check-light.ts";
import { tinkerChatTool, tinkerTrainTool } from "./index.ts";

let passed = false;
try {
  const calls: unknown[][] = [];
  const host = {
    tinker: async () => ({ TINKER_KEY_SECRET: "model-key", tinkerChat: async ({ key }: { key(): Promise<string> }, a: unknown) => { calls.push([await key(), a]); return "answer"; } }) as never,
    secret: async (name: string) => `secret of ${name}`,
  };
  const messages = [{ role: "user", content: "hi" }];
  assert.equal(await tinkerChatTool(host).run({ messages, temperature: 0 }), "answer");
  assert.deepEqual(calls.splice(0), [["secret of model-key", { messages, temperature: 0 }]]);

  const train = tinkerTrainTool({ ...host, root: "/memory", train: async () => ({ trainStatus: async (id?: string) => `status ${id}`, startTrain: async (...a: unknown[]) => { calls.push(a); return { id: "j1" }; } }) as never });
  const run = async (args: object) => train.run(args);
  assert.deepEqual([await run({}), await run({ id: "j1" })], ["status undefined", "status j1"]);
  for (const args of [{ name: "n" }, { notes: ["a.md"], name: "n" }, { notes: ["a.md"], system: "s", name: "n", id: "j1" }]) await assert.rejects(run(args), /training needs notes, system and name/);
  assert.deepEqual(calls, []);
  await run({ notes: ["a.md"], system: "s", name: "n" });
  assert.deepEqual(calls, [["/memory", "secret of model-key", { notes: ["a.md"], system: "s", name: "n" }]]);
  passed = true;
} finally {
  await finish(passed);
}
