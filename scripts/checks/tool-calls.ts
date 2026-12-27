// Checks: which sessions are read again for a thread's tool calls. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { finish } from "../check-light.ts";

let passed = false;
try {
      // Regression caught: a thread with more sessions than the per-session cache read all of them again at every step.
      {
        const { mergedSessionCalls } = await import("../../src/threads/tool-calls.ts");
        const merge = mergedSessionCalls();
        const reads: string[] = [];
        const session = (id: string, stamp: string | undefined, ev: string) => ({ id, stamp, read: async () => { reads.push(id); return new Map([[ev, [{ name: id, input: {} }]]]); } });
        const old = Array.from({ length: 80 }, (_, i) => session(`s${i}`, "1", `e${i}`));
        // Asked twice at once (the stream and the page), each session is read once.
        await Promise.all([merge("t", [...old, session("live", "1", "now")]), merge("t", [...old, session("live", "1", "now")])]);
        assert.equal(reads.length, 81);
        reads.length = 0;
        const next = await merge("t", [...old, session("live", "2", "now")]);
        assert.deepEqual([reads, next.size, next.get("e3")?.[0]?.name], [["live"], 81, "s3"]);
      }
      // Regression caught: showing the end of a long thread after a restart read every session it ever ran on.
      {
        const { mergedSessionCalls } = await import("../../src/threads/tool-calls.ts");
        const merge = mergedSessionCalls();
        const reads: string[] = [];
        const session = (id: string, stamp: string | undefined) => ({ id, stamp, read: async () => { reads.push(id); return new Map([[id, [{ name: id, input: {} }]]]); } });
        const all = [session("old", "stat:1000.5:9"), session("edge", "stat:2000:9"), session("now", "stat:3000.25:9"), session("unknown", undefined)];
        assert.deepEqual([[...(await merge("t", all, 2000)).keys()], reads], [["edge", "now", "unknown"], ["edge", "now", "unknown"]]);
        reads.length = 0;
        assert.deepEqual([[...(await merge("t", all)).keys()], reads], [["old", "edge", "now", "unknown"], ["old", "unknown"]], "going further back reads only what was left out");
        reads.length = 0;
        await merge("t", all.slice(0, 3), 2000);
        await merge("t", all.slice(0, 3));
        assert.deepEqual(reads, [], "what was read stays, whichever stretch is asked for");
      }
  passed = true;
} finally {
  await finish(passed);
}
