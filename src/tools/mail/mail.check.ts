// Checks: a sender's list is left only on a confirmed single mail, and what the mail secretary is asked. Run alone: node src/tools/mail/mail.check.ts.
import assert from "node:assert/strict";
import { finish } from "../../../scripts/check-light.ts";
import { mailJudgeTool, unsubscribeTool } from "./index.ts";

let passed = false;
try {
  const calls: unknown[][] = [];
  const secret = async (name: string) => `secret of ${name}`;
  const noting = (name: string) => async (what: unknown, { token }: { token: () => Promise<string | undefined> }) => { calls.push([name, what, await token()]); return name; };
  const unsubscribe = unsubscribeTool({ load: async () => ({ FASTMAIL_TOKEN_SECRET: "mail-token", unsubscribeInfo: noting("info"), unsubscribeOneClick: noting("leave") }) as never, secret });
  assert.equal(await unsubscribe.run({ ids: ["a", "b"] }), "info");
  await assert.rejects(async () => unsubscribe.run({ ids: ["a", "b"], confirm: true }), /one email at a time/);
  assert.equal(await unsubscribe.run({ ids: ["a"], confirm: true }), "leave");
  assert.deepEqual(calls.splice(0), [["info", ["a", "b"], "secret of mail-token"], ["leave", "a", "secret of mail-token"]]);

  const judge = mailJudgeTool({
    load: async () => ({
      SECRETARY_NOTE: "live.md", secretaryNote: (body: string) => ({ rows: [body] }), secretaryScore: (rows: unknown[]) => ({ rows }),
      mailJudge: async (host: { chat(a: unknown): Promise<unknown> }, args: unknown) => { calls.push([args]); return host.chat("mail"); },
    }) as never,
    tinker: async () => ({ TINKER_KEY_SECRET: "model-key", tinkerChat: async ({ key }: { key(): Promise<string> }, a: unknown) => [await key(), a] }) as never,
    secret,
    memory: { concept: (path: string) => ({ body: `body of ${path}` }) } as never,
  });
  assert.deepEqual(await judge.run({}), { rows: ["body of live.md"] });
  assert.deepEqual(calls, [], "the score asks no model");
  await assert.rejects(async () => judge.run({ id: "m1", label: 0 }), /needs id, feed and title/);
  assert.deepEqual(await judge.run({ id: "m1", feed: "f", title: "t", label: 0 }), ["secret of model-key", "mail"]);
  assert.deepEqual(calls, [[{ id: "m1", feed: "f", title: "t", label: 0 }]]);
  passed = true;
} finally {
  await finish(passed);
}
