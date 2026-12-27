// Checks: stored secrets. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { secretsFrom, type SecretStore } from "../../src/config/secrets.ts";
import { finish } from "../check-light.ts";

let passed = false;
try {
  // w. Regression caught: a missing secret is asked on every start, or never stored; no TTY must fail naming the secret.
  const memory = new Map<string, string>();
  const store: SecretStore = { async get(n) { return memory.get(n); }, async set(n, v) { memory.set(n, v); } };
  const asked: string[] = [];
  const secrets = secretsFrom(store, async (n) => { asked.push(n); return "s3cret"; });
  assert.equal(await secrets.require("router-api-key"), "s3cret");
  assert.equal(await secrets.require("router-api-key"), "s3cret");
  assert.deepEqual(asked, ["router-api-key"]);
  await assert.rejects(secretsFrom(store, undefined).require("other-secret"), (e: Error) => e.message.includes("other-secret") && !e.message.includes("s3cret"));
  // Regression caught: a token pasted with terminal line wrapping is stored with spaces/newlines and every API call fails auth.
  assert.equal(await secretsFrom(store, async () => "  sk-ant-oat01-ab\n  cd\r\n ef \t").require("wrapped"), "sk-ant-oat01-abcdef");
  // Regression caught: the missing Claude token error does not tell the user which official command issues it.
  await assert.rejects(secretsFrom(store, undefined).require("claude-code-oauth-token"), (e: Error) => e.message.includes("claude setup-token"));

  // y. Regression caught: a rejected stored token is kept (startup fails forever) or the replacement is stored without being validated.
  const stale = new Map([["claude-code-oauth-token", "old"]]);
  const staleStore: SecretStore = { async get(n) { return stale.get(n); }, async set(n, v) { stale.set(n, v); } };
  const askedY: string[] = [];
  const validY = await secretsFrom(staleStore, async (n) => { askedY.push(n); return "n e\nw"; }).requireValid("claude-code-oauth-token", async (v) => v === "new");
  assert.equal(validY, "new");
  assert.deepEqual(askedY, ["claude-code-oauth-token"]);
  assert.equal(stale.get("claude-code-oauth-token"), "new");

  // z. Regression caught: a rejected new value is stored anyway, or the prompt does not repeat after a bad paste.
  const answers = ["bad", "good"];
  const store2 = new Map([["claude-code-oauth-token", "old"]]);
  const rejectedStore: SecretStore = { async get(n) { return store2.get(n); }, async set(n, v) { store2.set(n, v); } };
  let askCount = 0;
  const got = await secretsFrom(rejectedStore, async () => { askCount++; return answers.shift() ?? ""; }).requireValid("claude-code-oauth-token", async (v) => v === "good");
  assert.equal(got, "good");
  assert.equal(askCount, 2);
  assert.equal(store2.get("claude-code-oauth-token"), "good");

  // aa. Regression caught: with no TTY a rejected token fails silently or without telling the user how to get a new one.
  await assert.rejects(
    secretsFrom(rejectedStore, undefined).requireValid("claude-code-oauth-token", async () => false),
    (e: Error) => e.message.includes("claude-code-oauth-token") && e.message.includes("claude setup-token") && !e.message.includes("good"),
  );
passed = true;
} finally {
  await finish(passed);
}
