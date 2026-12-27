// Checks: what outlives the process (kept maps) and its backup. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { existsSync, readdirSync as listDir, readFileSync as readText, writeFileSync } from "node:fs";
import { join } from "node:path";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
      // What is remembered between events outlives the process, and the next one (built while the first still works) reads it
      // at its first use, not at construction: else it misses the last writes and undoes them with its own.
      {
        const { keepIn } = await import("../../src/durable/kept.ts");
        const { createSlack } = await import("../../src/interfaces/slack.ts");
        const { ElicitGate } = await import("../../src/mcp/elicit.ts");
        const { createTokenUsageObserver } = await import("../../src/observers/token-usage.ts");
        const dir = join(tmp, "kept");
        const next = keepIn(dir)<number>("m", 2);
        const old = keepIn(dir)<number>("m", 2);
        old.set("a", 1).set("b", 2).set("c", 3);
        assert.deepEqual(next.entries(), [["b", 2], ["c", 3]]);
        next.prune((v) => v === 2);
        assert.deepEqual(keepIn(dir)<number>("m").entries(), [["c", 3]]);
        // Keys that look like numbers (message ids) keep their insertion order: a JSON object sorts them, so the newest was dropped.
        next.set("9", 9).set("5", 5);
        assert.deepEqual(next.entries(), [["9", 9], ["5", 5]]);
        // A backup carries the rows still in the WAL, and a directory restored from it reads them.
        {
          const { mkdirSync } = await import("node:fs");
          const { runBackup } = await import("../../src/backup/backup.ts");
          const { execFileSync } = await import("node:child_process");
          const [out, restored] = [join(tmp, "kept-backup"), join(tmp, "kept-restored")];
          const made = await runBackup({ dataDir: dir, dest: { kind: "dir", path: out }, keep: 2 });
          assert.equal(made.ok, true, made.error);
          mkdirSync(restored);
          execFileSync("tar", ["-xzf", join(out, made.name ?? ""), "-C", restored]);
          assert.deepEqual(keepIn(restored)<number>("m").entries(), [["9", 9], ["5", 5]]);
          // A snapshot over the upload limit goes up in parts that join into the whole, a stale oversized one from a failed
          // upload is not sent again, and only the top folder of an excluded name is skipped, not one inside the memory.
          const { randomBytes } = await import("node:crypto");
          const [data, bucket, joined] = [join(tmp, "big-data"), join(tmp, "big-bucket"), join(tmp, "big-restored")];
          for (const d of [join(data, "karaoke"), join(data, "memory/karaoke"), join(data, "backups"), bucket, joined]) mkdirSync(d, { recursive: true });
          const noise = randomBytes(1200);
          writeFileSync(join(data, "karaoke/song.wav"), noise);
          writeFileSync(join(data, "memory/karaoke/note.md"), noise);
          const now = new Date("2026-01-02T00:00:00Z");
          writeFileSync(join(data, "backups/rhobot-2026-01-02.tar.gz"), "stale");
          const wrangler = async (args: string[]) => {
            // The bucket already has the expiry rule: adding it again fails, so it must be looked up instead.
            if (args[3] === "list") return "name: expire-snapshots";
            if (args[3] === "add") throw new Error("rule rejected");
            if (args[1] !== "object") return "";
            const bytes = readText(args[5]!);
            assert.ok(bytes.length <= 100, "a part over the limit");
            writeFileSync(join(bucket, args[3]!.split("/")[1]!), bytes);
            return "";
          };
          const sent = await runBackup({ dataDir: data, dest: { kind: "r2", bucket: "b" }, keep: 2, wrangler, partBytes: 100, now });
          assert.equal(sent.ok, true, sent.error);
          assert.equal(sent.error, undefined, "a rule that is already there is no warning");
          const parts = listDir(bucket).sort();
          assert.ok(parts.length > 1 && parts.every((p) => /^rhobot-2026-01-02\.tar\.gz\.\d+of\d+$/.test(p)), parts.join());
          writeFileSync(join(joined, "all.tar.gz"), Buffer.concat(parts.map((p) => readText(join(bucket, p)))));
          execFileSync("tar", ["-xzf", join(joined, "all.tar.gz"), "-C", joined]);
          assert.deepEqual(readText(join(joined, "memory/karaoke/note.md")), noise);
          assert.equal(existsSync(join(joined, "karaoke")), false);
          assert.deepEqual(listDir(join(data, "backups")), ["rhobot-2026-01-02.tar.gz"]);
        }
        // The channel question's 👀 still becomes ✅ when the answer is written by the process after the restart.
        const standby = createSlack({ botToken: "t", appToken: "a", keep: keepIn(dir), log: () => {} });
        keepIn(dir)<string[]>("slack-picked").set("guest:C1:1.0", ["1.2"]);
        const realFetch = globalThis.fetch;
        const reacted: string[] = [];
        globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
          if (String(url).includes("reactions.")) reacted.push(new URLSearchParams(String(init?.body)).get("timestamp") ?? "");
          return new Response(JSON.stringify({ ok: true, ts: "2.0" }));
        }) as typeof fetch;
        try {
          await standby.iface.deliver({ type: "message", payload: { text: "답" } } as never, { address: "guest:C1:1.0" } as never);
          await new Promise((r) => setTimeout(r, 10));
        } finally {
          globalThis.fetch = realFetch;
        }
        assert.deepEqual(reacted, ["1.2", "1.2"]);
        // An MCP confirmation asked, answered and used in three different processes.
        const gate = () => new ElicitGate({ keep: keepIn(dir) });
        const request = { server: "s", message: "copy?", schema: {} };
        assert.equal(gate().handle(request).action, "decline");
        const pending = gate().pendingFor("s");
        assert.ok(pending !== undefined);
        gate().stage("r1", pending);
        assert.equal(gate().resolve("r1", "허용"), true);
        assert.deepEqual([gate().handle(request).action, gate().handle(request).action], ["accept", "decline"]);
        // One usage.threshold per session, restarts or not.
        const raised: unknown[] = [];
        for (let i = 0; i < 2; i++) createTokenUsageObserver({ threshold: 0.5, keep: keepIn(dir), submit: (_s, e) => raised.push(e), log: () => {} }).report({ threadId: "t1", sessionId: "s1", usedTokens: 9, contextWindow: 10 });
        assert.equal(raised.length, 1);
      }
  passed = true;
} finally {
  await finish(passed);
}
