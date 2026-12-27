// Checks: tts_batch. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { finish } from "../check-light.ts";

let passed = false;
try {
  // tts_batch: a made clip is never paid for twice, the budget holds across providers, and the key stays out of the ledger.
  {
    const { applyAliases, audioOf, planClip, ttsBatch, wavStats } = await import("../../src/media/tts.ts");
    {
      // 0.5 s silence, 1 s at half scale, 0.5 s silence; a streamed file declares more data than it holds.
      const wav = (declared: number, level: number) => {
        const b = Buffer.alloc(44 + 32000);
        b.write("RIFF", 0, "latin1"); b.write("WAVEfmt ", 8, "latin1"); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
        b.writeUInt32LE(8000, 24); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36, "latin1"); b.writeUInt32LE(declared, 40);
        for (let i = 4000; i < 12000; i++) b.writeInt16LE(i % 2 ? level : -level, 44 + i * 2);
        return b;
      };
      assert.deepEqual(wavStats(wav(32000, 16384)), { seconds: 2, rate: 8000, channels: 1, peak_db: -6.02, rms_db: -9.03, lead_s: 0.5, tail_s: 0.5 });
      const streamed = wavStats(wav(0xffffffff, 0));
      assert.ok(streamed.seconds === 2 && streamed.peak_db === -120 && streamed.lead_s === 2 && streamed.header !== undefined);
      assert.throws(() => wavStats(Buffer.alloc(100)), /not a WAV/);
    }
    const { mkdtemp, readFile, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    // The longest key wins at each place, and a replacement is not replaced again.
    assert.equal(applyAliases("明日、明日香が", [{ key: "明日", value: "みょうにち", type: "alias" }, { key: "明日香", value: "あすか", type: "alias" }]), "みょうにち、あすかが");
    const accent = { name: "x", text: "はしが見える。", dictionary: [{ key: "はしが", value: "ha1shi0ga0", type: "phoneme" as const }] };
    assert.ok("unsupported" in planClip("elevenlabs", accent) && !("unsupported" in planClip("fish", accent)));
    const chunk = Buffer.alloc(1200, 1).toString("base64");
    assert.equal(audioOf("seed", Buffer.from(`{"event":"ready"}\n{"event":"audio","audio":"${chunk}"}\n{"event":"final"}\n`)).length, 1200);
    assert.throws(() => audioOf("seed", Buffer.from(`{"event":"audio","audio":"${chunk}"}\n`)), /final/);

    const root = await mkdtemp(join(tmpdir(), "rhobot-tts-"));
    const dir = join(root, "t");
    try {
      let calls = 0, refuse = true, held: string | undefined, asked: unknown;
      const io = { dir, refusal: async (detail: unknown) => { asked = detail; return held; }, secret: async () => "SECRETKEY", fetch: (async () => { calls++; return refuse ? new Response("bad SECRETKEY", { status: 500 }) : new Response(Buffer.alloc(2000)); }) as unknown as typeof fetch };
      const clips = [{ name: "a", text: "あ" }, { name: "b", text: "い" }];
      const make = (provider: "fish" | "seed" = "fish") => ttsBatch({ set: "t", provider, voice: "v", takes: 2 }, io) as Promise<Record<string, unknown>>;
      const go = async (usd: number) => { await ttsBatch({ set: "t", approve: { usd, providers: ["fish"] } }, io); return make(); };
      await ttsBatch({ set: "t", clips }, io);
      // Regression caught: the agent alone decides what may be spent. No budget, a refused one or an unlisted provider sends nothing.
      await assert.rejects(make(), /approved no spending/);
      held = "held by the guard";
      await assert.rejects(go(1), /held by the guard/);
      await assert.rejects(make(), /approved no spending/);
      held = undefined;
      await ttsBatch({ set: "t", approve: { usd: 1, providers: ["fish"] } }, io);
      await assert.rejects(make("seed"), /approved no spending on seed/);
      assert.equal(calls, 0);
      // A second set is judged with the first one's budget in sight.
      await ttsBatch({ set: "u", clips, approve: { usd: 2, providers: ["fish"] } }, { ...io, dir: join(root, "u") });
      assert.match(JSON.stringify(asked), /"other_sets":\[\{"set":"t","usd":1/);
      // Without a guard, or when it cannot judge, the budget is held; a sleeping turn and a work term never get through.
      const { strictIntentRefusal } = await import("../../src/guard/intent.ts");
      assert.match((await strictIntentRefusal(undefined, "g", "tts_batch", {})) ?? "", /held/);
      assert.match((await strictIntentRefusal(async () => ({ ok: true, verdict: "error" }), "g", "tts_batch", {})) ?? "", /held/);
      assert.equal(await strictIntentRefusal(async () => ({ ok: true, verdict: "asked" }), "g", "tts_batch", {}), undefined);
      const { OUTWARD_TOOLS } = await import("../../src/threads/tools.ts");
      const { OUTBOUND_GATED, outsideWorkOffenders } = await import("../../src/guard/outbound.ts");
      assert.ok(OUTWARD_TOOLS.has("tts_batch") && OUTBOUND_GATED.has("tts_batch"));
      assert.equal(outsideWorkOffenders("tts_batch", { clips: [{ text: "ACME의 대본" }] }, ["acme"]).length, 1);
      assert.equal((await go(1))["failed"], 4);
      assert.ok(!(await readFile(join(dir, "fish", "ledger.jsonl"), "utf8")).includes("SECRETKEY"));
      refuse = false;
      calls = 0;
      // Each clip is 3 bytes at $15 per million: room for two of the four.
      const short = await go(0.0001);
      assert.deepEqual([short["ok"], short["left"], short["stopped"]], [2, 2, "budget"]);
      const rest = await go(1);
      assert.deepEqual([rest["ok"], rest["left"], calls], [2, 0, 4]);
      assert.equal((await go(1))["ok"], 0);
      assert.equal(calls, 4);
    } finally {
      await rm(root,{ recursive: true, force: true });
    }
  }
  passed = true;
} finally {
  await finish(passed);
}
