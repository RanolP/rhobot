// The tools of the small model on Tinker: asked, and trained.
import { z } from "zod";
import type * as Train from "../../research/tinker-train.ts";
import type * as Tinker from "../../research/tinker.ts";
import { def, STR, type NeutralTool } from "../../threads/tool-def.ts";

type TinkerHost = {
  tinker(): Promise<Pick<typeof Tinker, "TINKER_KEY_SECRET" | "tinkerChat">>;
  /** A stored secret by its name. */
  secret(name: string): Promise<string | undefined>;
};

export const tinkerChatTool = ({ tinker, secret }: TinkerHost): NeutralTool => def("tinker_chat", "Sample from Thinking Machines' Inkling 2 Mini on Tinker, always the free tier (64K context, rate-limited; costs nothing, needs only a positive Tinker balance), through its OpenAI-compatible chat endpoint with the stored key (secret tinker-api-key). messages: OpenAI-style [{role, content}]; checkpoint: a tinker:// sampler path of a LoRA trained on the free model, to sample that instead. Returns {model, content, finish_reason, usage, ms}. For experiments such as judging feed items; a 401/402 error means the key or the balance.", { messages: z.array(z.object({ role: z.enum(["system", "user", "assistant"]), content: STR })).min(1), max_tokens: z.number().int().positive().max(8192).optional(), temperature: z.number().min(0).max(2).optional(), checkpoint: STR.optional() }, async (a) => {
  const t = await tinker();
  return t.tinkerChat({ key: () => secret(t.TINKER_KEY_SECRET) }, { messages: a.messages, ...(a.max_tokens === undefined ? {} : { max_tokens: a.max_tokens }), ...(a.temperature === undefined ? {} : { temperature: a.temperature }), ...(a.checkpoint === undefined ? {} : { checkpoint: a.checkpoint }) });
});

/** root: the memory's folder, whose notes hold the rows. */
export const tinkerTrainTool = ({ tinker, secret, train, root }: TinkerHost & { train(): Promise<Pick<typeof Train, "startTrain" | "trainStatus">>; root: string }): NeutralTool => def("tinker_train", "Train a LoRA label classifier (0-3) on Tinker's free Inkling 2 Mini with the Python SDK (uv on this Mac, stored key tinker-api-key) and compare it with the base model. notes: memory paths whose ```jsonl fences hold rows {title, feed?, label 0-3, split train|test, source?, reason?, line?}; a row's line is a sentence the model learns to write under its label (the answer is then the label, a line break and the line); defaults: values for fields the notes omit (e.g. {source: \"teacher\"}); drop_reasons: reason codes to leave out; system: the instruction both models get; name: a short run name; compare: the tinker:// checkpoint in use, scored on the same rows with the same instruction (eval compare), the only fair way to decide a replacement. It trains on the train split (holding 60 seeded teacher rows out as dev), saves a sampler checkpoint, then labels the test and dev rows with the base model and the adapter. Runs detached in the background (minutes); returns {id, rows, train, test} at once. Without notes it starts nothing and reports a job by its id (without id: the latest jobs): state (running, done, exited without result), the log tail, and when done result {checkpoint (tinker:// path for tinker_chat), losses, eval {test, dev: {base, lora: {n, exact, mae, posRecall, posPrecision, unparsed}}}, rows}.", { id: STR.optional(), notes: z.array(STR).min(1).max(20).optional(), system: STR.optional(), name: STR.optional(), defaults: z.record(z.string(), z.unknown()).optional(), drop_reasons: z.array(STR).optional(), epochs: z.number().int().min(1).max(10).optional(), learning_rate: z.number().positive().max(1e-2).optional(), rank: z.number().int().min(1).max(128).optional(), batch_size: z.number().int().min(1).max(256).optional(), compare: STR.regex(/^tinker:\/\//).optional() }, async ({ id, ...a }) => {
  const t = await train();
  if (a.notes === undefined) {
    if (Object.values(a).some((v) => v !== undefined)) throw new Error("training needs notes, system and name");
    return t.trainStatus(id);
  }
  if (id !== undefined || a.system === undefined || a.name === undefined) throw new Error("training needs notes, system and name, and takes no id (an id alone reports that job)");
  const key = await secret((await tinker()).TINKER_KEY_SECRET);
  return t.startTrain(root, key, a as Parameters<typeof t.startTrain>[2]);
});
