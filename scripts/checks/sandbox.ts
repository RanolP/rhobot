// Checks: the JavaScript sandbox and its limits. Each run is its own worker thread, so they all run at once. Run alone:
// node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { runSandbox } from "../../src/sandbox/sandbox.ts";
import { finish } from "../check-light.ts";

let passed = false;
try {
  const slow = { wait: () => new Promise((r) => setTimeout(() => r(1), 110)) };
  const page = `${"가나다라 마바사\n".repeat(110_000)}찾는 줄`;
  await Promise.all([
    // Regression caught: the JS sandbox leaks host access or fails to stop runaway code.
    (async () => {
      const ok = await runSandbox("console.log('hi'); const r = await tools.add({a:1,b:2}); return {r, t: typeof process + typeof require + typeof fetch};", { tools: { add: (a) => (a as { a: number; b: number }).a + (a as { a: number; b: number }).b } });
      assert.ok(ok.ok && JSON.stringify(ok.value) === '{"r":3,"t":"undefinedundefinedundefined"}' && ok.logs[0] === "hi" && ok.usage.calls === 1, JSON.stringify(ok));
    })(),
    // Regression caught: lines past the log limit vanish without a word, so a cut log is read as the whole output.
    (async () => {
      const cut = await runSandbox("console.log('ab'); console.log('long line'); console.log('c');", { limits: { logBytes: 5 } });
      assert.ok(cut.logs.length === 2 && cut.logs[0] === "ab" && /log cut here/.test(cut.logs[1] ?? ""), JSON.stringify(cut));
    })(),
    (async () => {
      const loop = await runSandbox("while(true){}", { limits: { cpuMs: 50 } });
      assert.ok(!loop.ok && loop.kind === "cpu", JSON.stringify(loop));
    })(),
    // Regression caught: waiting for slow tools used up the code's own time, so a script that only chained reads was killed and lost everything.
    // The two waits together are longer than cpuMs.
    (async () => {
      const waited = await runSandbox("await tools.wait(); await tools.wait(); let s=0; for (let i=0;i<1000;i++) s+=i; return s;", { tools: slow, limits: { cpuMs: 200 } });
      assert.ok(waited.ok && waited.value === 499500 && waited.usage.cpuMs < 200, JSON.stringify(waited));
    })(),
    // Regression caught: a runaway loop after an await, or a promise nobody settles, hangs until the whole-run limit.
    (async () => {
      const late = await runSandbox("await tools.wait(); while(true){}", { tools: slow, limits: { cpuMs: 50, wallMs: 20_000 } });
      assert.ok(!late.ok && late.kind === "cpu", JSON.stringify(late));
    })(),
    (async () => {
      const stuck = await runSandbox("await new Promise(() => {}); return 1;", { limits: { wallMs: 20_000 } });
      assert.ok(!stuck.ok && stuck.kind === "error" && /nothing will settle/.test(stuck.error), JSON.stringify(stuck));
    })(),
    (async () => {
      const never = await runSandbox("await tools.never(); return 1;", { tools: { never: () => new Promise(() => {}) }, limits: { wallMs: 100 } });
      assert.ok(!never.ok && never.kind === "time", JSON.stringify(never));
    })(),
    // Regression caught: the memory limit held for one allocation at a time, so a loop filled 2 GB of the host before it
    // stopped. Few large allocations reach the cap at once; many small ones made QuickJS GC near the cap.
    (async () => {
      const mem = await runSandbox("const a=[]; for (;;) { a.push(new Uint8Array(1<<20)); console.log(a.length); }", { limits: { memoryBytes: 8 * 1024 * 1024, cpuMs: 20_000 } });
      assert.ok(!mem.ok && mem.kind === "memory", JSON.stringify(mem).slice(0, 500));
      assert.ok(mem.logs.length >= 4 && mem.logs.length <= 24, `${mem.logs.length} MB held under a limit of 8 MB (and the 16 MB the module starts with)`);
    })(),
    (async () => {
      const many = await runSandbox("for (let i=0;i<10;i++) await tools.n(i); return 1;", { tools: { n: () => 1 }, limits: { maxCalls: 3 } });
      assert.ok(!many.ok && many.kind === "calls", JSON.stringify(many));
    })(),
    // Regression caught: a script that reads a few megabytes to return one line, which is what code_run is for, was killed and lost everything.
    (async () => {
      const big = await runSandbox("let n = 0; for (let i = 0; i < 4; i++) n += (await tools.page()).split('\\n').filter((l) => l === '찾는 줄').length; return n;", { tools: { page: () => page }, limits: { cpuMs: 20_000 } });
      assert.ok(big.ok && big.value === 4 && big.usage.ioBytes > 3_000_000, JSON.stringify(big));
    })(),
    (async () => {
      const flood = await runSandbox("for (;;) await tools.page();", { tools: { page: () => page }, limits: { maxIoBytes: 2_000_000, cpuMs: 20_000 } });
      assert.ok(!flood.ok && flood.kind === "io", JSON.stringify(flood));
    })(),
    (async () => {
      const bad = await runSandbox("await tools.nope(1)");
      assert.ok(!bad.ok && /not a function/.test(bad.error), JSON.stringify(bad));
    })(),
  ]);
  passed = true;
} finally {
  await finish(passed);
}
