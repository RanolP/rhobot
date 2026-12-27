// Checks: chat resources (typing, drafts) held by several threads. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import type { Interface } from "../../src/interfaces/interface.ts";
import { createWebChat } from "../../src/interfaces/web-chat.ts";
import { Orchestrator } from "../../src/orchestrator/orchestrator.ts";
import { ResourceBroker } from "../../src/orchestrator/resources.ts";
import { ScriptedRouter } from "../../src/router/scripted.ts";
import { createAgentThread, type AgentBackend } from "../../src/threads/agent-thread.ts";
import { finish, logs, tmp, until } from "../check-light.ts";

let passed = false;
try {
  // e3. Regression caught: threads sharing one chat switch each other's typing off, mix their drafts up, or keep a resource after their turn.
  {
    const drawn: { kind: string; address: unknown; holders: string[]; texts: unknown[] }[] = [];
    const spec = (kind: string, policy: "shared" | "mux" | "exclusive") => ({ policy, render: (address: unknown, hs: readonly { holder: string; state: unknown }[]) => { drawn.push({ kind, address, holders: hs.map((h) => h.holder), texts: hs.map((h) => h.state) }); } });
    const broker = new ResourceBroker({ log: (m) => logs.push(m) });
    const typingSpec = spec("typing", "shared");
    const ta = broker.handle(ResourceBroker.key("I", 1, "typing"), typingSpec, 1, "A");
    const tb = broker.handle(ResourceBroker.key("I", 1, "typing"), typingSpec, 1, "B");
    ta.use(); tb.use(); ta.use();
    assert.equal(drawn.length, 1); // shared: only the first take draws
    ta.release();
    assert.equal(drawn.length, 1); // B still holds it: stays on
    tb.release();
    assert.deepEqual(drawn.at(-1)?.holders, []);
    drawn.length = 0;
    const draftSpec = spec("draft", "mux");
    const da = broker.handle(ResourceBroker.key("I", 1, "draft"), draftSpec, 1, "A");
    const db = broker.handle(ResourceBroker.key("I", 1, "draft"), draftSpec, 1, "B");
    da.use({ text: "a1" }); db.use({ text: "b1" }); da.use({ text: "a2" });
    assert.deepEqual(drawn.at(-1)?.texts, [{ text: "a2" }, { text: "b1" }]); // mux: each holder's latest, in acquisition order
    broker.releaseAll("A");
    assert.deepEqual(drawn.at(-1)?.texts, [{ text: "b1" }]);
    const exSpec = spec("lock", "exclusive");
    const xa = broker.handle(ResourceBroker.key("I", 0, "lock"), exSpec, 0, "A");
    const xb = broker.handle(ResourceBroker.key("I", 0, "lock"), exSpec, 0, "B");
    await xa.acquire();
    assert.equal(xb.use(), false);
    let bGot = false;
    const waiting = xb.acquire().then(() => { bGot = true; });
    await Promise.resolve();
    assert.equal(bGot, false);
    xa.release();
    await waiting;
    assert.ok(bGot && xb.held() && !xa.held());
    broker.stop();

    // Regression caught: a web chat page showed the progress of every thread sharing its address.
    const web = createWebChat();
    const webBroker = new ResourceBroker({ log: (m) => logs.push(m) });
    const hold = (kind: "typing" | "draft", holder: string) => webBroker.handle(ResourceBroker.key("WebChat", "c", kind), web.iface.resources![kind]!, "c", holder);
    hold("typing", "A").use(); hold("typing", "B").use(); hold("draft", "A").use({ text: "A step" });
    assert.deepEqual(["A", "B", "C"].map((t) => web.composing("c", t)), ["A step", true, false]);
    webBroker.releaseAll("A");
    assert.deepEqual(["A", "B"].map((t) => web.composing("c", t)), [false, true]);
    webBroker.stop();

    // Through the orchestrator: two threads on one Telegram-like chat; A's turn ends while B still writes.
    const seen: string[] = [];
    const shared: Interface = {
      name: "Shared", describe: "s",
      addressOf: (event) => (event.payload as { chat: number }).chat,
      deliver() {},
      resources: {
        typing: { policy: "shared", render: (_a, hs) => { seen.push(`typing:${hs.length}`); } },
        draft: { policy: "mux", render: (_a, hs) => { seen.push(`draft:${hs.map((h) => (h.state as { text: string }).text).join("|")}`); } },
      },
    };
    let releaseB: () => void = () => {};
    const bHeld = new Promise<void>((resolve) => { releaseB = resolve; });
    let gateB: () => void = () => {};
    const bGate = new Promise<void>((resolve) => { gateB = resolve; });
    const sharedBackend: AgentBackend = {
      async run({ prompt, tools }) {
        tools.startMessage();
        tools.progress?.(prompt.includes("\"b\"") ? "B step" : "A step");
        if (prompt.includes("\"b\"")) { releaseB(); await bGate; }
        return { sessionId: prompt.includes("\"b\"") ? "sb" : "sa", text: "", usage: {} };
      },
    };
    const dirSh = join(tmp, "durable-shared");
    const shOrch = new Orchestrator({ router: new ScriptedRouter(() => "새 스레드"), interfaces: () => [], builtinInterfaces: [shared], threadHandler: createAgentThread(sharedBackend), unspecifiedFile: join(dirSh, "u.jsonl"), dataDir: dirSh, log: (m) => logs.push(m) });
    shOrch.start();
    shOrch.submit("Shared", { type: "x", payload: { chat: 1, who: "b" } });
    await bHeld;
    shOrch.submit("Shared", { type: "x", payload: { chat: 1, who: "a" } });
    await until(() => seen.includes("draft:B step|A step") && seen.at(-1) === "draft:B step", "A's turn to end");
    assert.ok(!seen.includes("typing:0")); // B still composes: typing never went off
    assert.equal(shOrch.resources.list().find((r) => r.key.endsWith("typing"))?.holders.length, 1);
    gateB();
    await shOrch.idle();
    assert.ok(seen.includes("typing:0"));
    assert.equal(seen.at(-1), "draft:");
    assert.deepEqual(shOrch.resources.list(), []);
    await shOrch.stop();
  }
  passed = true;
} finally {
  await finish(passed);
}
