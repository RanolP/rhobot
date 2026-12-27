// JS-only sandbox v0 (design/sandbox-v0): code runs in QuickJS inside a worker_thread, with no fs/net/shell,
// and may only call the host functions in `tools` (JSON in, JSON out). Limits: cpu deadline, memory, stack, calls, bytes, log size.
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";
import type { WorkerIn, WorkerOut } from "./worker.ts";

export type SandboxLimits = {
  cpuMs: number; // time the code itself may run, enforced inside the VM (interrupt handler); tool waits do not count
  wallMs: number; // the whole run, tool waits included; the worker is killed here whatever it is doing
  memoryBytes: number; // QuickJS heap
  stackBytes: number;
  maxCalls: number; // host bridge calls
  maxIoBytes: number; // total JSON bytes crossing the bridge in both directions
  logBytes: number;
};

export const DEFAULT_LIMITS: SandboxLimits = {
  // A stop for a runaway loop too: a few context regexes over a page already take 5 to 10 s in QuickJS, and a killed script loses every read it made.
  cpuMs: 30_000,
  wallMs: 120_000,
  memoryBytes: 64 * 1024 * 1024,
  stackBytes: 512 * 1024,
  maxCalls: 50,
  // A stop for a runaway loop, not a budget: reading megabytes to keep a few lines is what scripts are for, and the heap limit bounds what one holds.
  maxIoBytes: 16 * 1024 * 1024,
  logBytes: 64 * 1024,
};

export type SandboxTool = (args: unknown) => unknown | Promise<unknown>;

export type SandboxResult =
  | { ok: true; value: unknown; logs: string[]; usage: SandboxUsage }
  | { ok: false; kind: "cpu" | "time" | "memory" | "calls" | "io" | "error"; error: string; logs: string[]; usage: SandboxUsage };
export type SandboxUsage = { cpuMs: number; calls: number; ioBytes: number };

/** QuickJS compiled once and shared by the workers: each compiled it for itself, most of what a short run took. */
let compiled: Promise<WebAssembly.Module> | undefined;
function quickjs(): Promise<WebAssembly.Module> {
  const from = createRequire(import.meta.url).resolve("quickjs-emscripten");
  compiled ??= readFile(createRequire(from).resolve("@jitl/quickjs-wasmfile-release-sync/wasm")).then((bytes) => WebAssembly.compile(bytes));
  return compiled;
}

export function runSandbox(code: string, opts: { tools?: Record<string, SandboxTool>; limits?: Partial<SandboxLimits> } = {}): Promise<SandboxResult> {
  const limits = { ...DEFAULT_LIMITS, ...opts.limits };
  const tools = opts.tools ?? {};
  let cpuMs = 0; // as the worker last reported it
  const worker = new Worker(new URL("./worker.ts", import.meta.url), { resourceLimits: { maxOldGenerationSizeMb: limits.memoryBytes / 1024 / 1024 + 64 } });
  let calls = 0;
  let ioBytes = code.length;
  let finished = false;

  return new Promise<SandboxResult>((resolve) => {
    const usage = (): SandboxUsage => ({ cpuMs, calls, ioBytes });
    const finish = (r: SandboxResult) => {
      if (finished) return;
      finished = true;
      clearTimeout(kill);
      void worker.terminate();
      resolve(r);
    };
    const fail = (kind: Extract<SandboxResult, { ok: false }>["kind"], error: string, logs: string[] = []) => finish({ ok: false, kind, error, logs, usage: usage() });
    // The in-VM interrupt handler is the normal stop for busy code; this covers tools that never answer and a worker stuck outside it.
    const kill = setTimeout(() => fail("time", `the run took over ${limits.wallMs} ms, tool waits included (worker terminated)`), limits.wallMs);

    worker.on("error", (e) => fail(/memory/i.test(String(e)) ? "memory" : "error", String(e instanceof Error ? e.message : e)));
    worker.on("exit", (c) => fail("error", `worker exited (${c})`));
    worker.on("message", (m: WorkerOut) => {
      cpuMs = m.cpuMs;
      if (m.type === "done") {
        if (m.ok) finish({ ok: true, value: JSON.parse(m.json), logs: m.logs, usage: usage() });
        else finish({ ok: false, kind: m.kind, error: m.error, logs: m.logs, usage: usage() });
        return;
      }
      calls += 1;
      ioBytes += m.json.length;
      const reply = (ok: boolean, json: string) => {
        if (finished) return;
        ioBytes += json.length;
        if (ioBytes > limits.maxIoBytes) return fail("io", `io limit exceeded (${limits.maxIoBytes} bytes)`);
        worker.postMessage({ type: "result", id: m.id, ok, json } satisfies WorkerIn);
      };
      if (calls > limits.maxCalls) return fail("calls", `call limit exceeded (${limits.maxCalls})`);
      if (ioBytes > limits.maxIoBytes) return fail("io", `io limit exceeded (${limits.maxIoBytes} bytes)`);
      const tool = Object.hasOwn(tools, m.name) ? tools[m.name] : undefined;
      if (!tool) return reply(false, JSON.stringify(`unknown tool ${m.name}`));
      void (async () => {
        try {
          const out = await tool(JSON.parse(m.json));
          reply(true, JSON.stringify(out === undefined ? null : out));
        } catch (e) {
          reply(false, JSON.stringify(e instanceof Error ? e.message : String(e)));
        }
      })();
    });
    void quickjs().then(
      (wasm) => finished || worker.postMessage({ type: "run", wasm, code, toolNames: Object.keys(tools), cpuMs: limits.cpuMs, memoryBytes: limits.memoryBytes, stackBytes: limits.stackBytes, logBytes: limits.logBytes } satisfies WorkerIn),
      (error: unknown) => fail("error", String(error)),
    );
  });
}
