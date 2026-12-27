// Runs inside a worker_thread: one QuickJS (WASM) VM per run. No fs, net, process or shell exists in the VM;
// the only way out is the single host bridge `__call(name, json)` that the host answers over the message port.
import { parentPort } from "node:worker_threads";
import { newQuickJSWASMModule, newVariant, RELEASE_SYNC, type QuickJSContext } from "quickjs-emscripten";

const WASM_PAGE = 64 * 1024;
/** What the WASM module starts with (16 MB), QuickJS itself included. */
const BASE_PAGES = 256;

export type WorkerIn =
  | { type: "run"; wasm: WebAssembly.Module; code: string; toolNames: string[]; cpuMs: number; memoryBytes: number; stackBytes: number; logBytes: number }
  | { type: "result"; id: number; ok: boolean; json: string };
export type WorkerOut =
  | { type: "call"; id: number; name: string; json: string; cpuMs: number }
  | { type: "done"; ok: true; json: string; logs: string[]; cpuMs: number }
  | { type: "done"; ok: false; error: string; kind: "cpu" | "memory" | "error"; logs: string[]; cpuMs: number };

const port = parentPort!;
const pending = new Map<number, (r: { ok: boolean; json: string }) => void>();
let nextId = 1;

port.on("message", (m: WorkerIn) => {
  if (m.type === "result") {
    const settle = pending.get(m.id);
    pending.delete(m.id);
    settle?.({ ok: m.ok, json: m.json });
  } else void run(m);
});

async function run(m: Extract<WorkerIn, { type: "run" }>): Promise<void> {
  // Time the VM itself ran: every entry into it goes through inVm, so waiting for a tool costs the code nothing.
  let spent = 0;
  let entered: number | undefined;
  const cpuMs = () => spent + (entered === undefined ? 0 : Date.now() - entered);
  const inVm = <T>(f: () => T): T => {
    entered = Date.now();
    try { return f(); } finally { spent = cpuMs(); entered = undefined; }
  };
  const logs: string[] = [];
  let logged = 0;
  const done = (o: WorkerOut) => port.postMessage(o);
  // setMemoryLimit alone stops only a single allocation over the limit (in WASM QuickJS cannot tell how much it has given
  // out), so code that kept allocating grew to 2 GB. The memory the module gets has the limit as its end.
  const wasmMemory = new WebAssembly.Memory({ initial: BASE_PAGES, maximum: BASE_PAGES + Math.ceil(m.memoryBytes / WASM_PAGE) });
  const QuickJS = await newQuickJSWASMModule(newVariant(RELEASE_SYNC, { wasmModule: m.wasm, wasmMemory }));
  const rt = QuickJS.newRuntime();
  rt.setMemoryLimit(m.memoryBytes);
  rt.setMaxStackSize(m.stackBytes);
  rt.setInterruptHandler(() => cpuMs() > m.cpuMs);
  const vm: QuickJSContext = rt.newContext();
  let stop!: (e: Error) => void;
  const stopped = new Promise<never>((_, reject) => { stop = reject; });
  stopped.catch(() => {});
  // An interrupted job never settles the code's promise, so its error has to end the run here; the same goes for code
  // left waiting with no tool call out, which nothing can wake.
  const runJobs = () => {
    const r = inVm(() => rt.executePendingJobs());
    if (r.error) {
      const err = vm.dump(r.error);
      r.error.dispose();
      stop(new Error(typeof err === "object" && err ? `${err.name ?? "Error"}: ${err.message ?? ""}` : String(err)));
    } else if (pending.size === 0) setImmediate(() => stop(new Error("the code awaits a promise that nothing will settle")));
  };
  try {
    const log = vm.newFunction("__log", (...args) => {
      const line = args.map((a) => vm.getString(a)).join(" ");
      const full = logged > m.logBytes;
      logged += line.length + 1;
      if (logged <= m.logBytes) logs.push(line);
      // Said once, or a cut log reads as everything the code printed.
      else if (!full) logs.push(`[log cut here: over ${m.logBytes} bytes; print less, or return the value]`);
    });
    vm.setProp(vm.global, "__log", log);
    log.dispose();

    const call = vm.newFunction("__call", (nameH, jsonH) => {
      const name = vm.getString(nameH);
      const json = vm.getString(jsonH);
      const deferred = vm.newPromise();
      const id = nextId++;
      pending.set(id, (r) => {
        if (!vm.alive) return;
        if (r.ok) deferred.resolve(vm.newString(r.json));
        else deferred.reject(vm.newString(r.json));
        runJobs();
      });
      port.postMessage({ type: "call", id, name, json, cpuMs: cpuMs() } satisfies WorkerOut);
      return deferred.handle;
    });
    vm.setProp(vm.global, "__call", call);
    call.dispose();

    const prelude = `
      const __tools = {};
      for (const n of ${JSON.stringify(m.toolNames)}) {
        __tools[n] = async (a) => {
          try { return JSON.parse(await __call(n, JSON.stringify(a === undefined ? null : a))); }
          catch (e) { throw new Error(typeof e === "string" ? e : String(e && e.message || e)); }
        };
      }
      globalThis.tools = Object.freeze(__tools);
      // mcpcli (src/sandbox/mcpcli.ts): mcp("jira search --help"), mcp("ls | grep jira"): one command line in, text out.
      if (__tools.mcp) globalThis.mcp = (line) => __tools.mcp(String(line));
      globalThis.console = { log: (...a) => __log(a.map((x) => typeof x === "string" ? x : JSON.stringify(x)).join(" ")) };
      delete globalThis.__call; delete globalThis.__log;
    `;
    // __call/__log are captured by the prelude closures before being deleted from the global object.
    const capture = `const __call = globalThis.__call, __log = globalThis.__log;`;
    vm.unwrapResult(vm.evalCode(`${capture}\n${prelude}`)).dispose();

    const wrapped = `(async () => { ${m.code}\n})().then((v) => JSON.stringify(v === undefined ? null : v))`;
    const promise = vm.unwrapResult(inVm(() => vm.evalCode(wrapped)));
    const settled = vm.resolvePromise(promise);
    promise.dispose();
    runJobs();
    const result = await Promise.race([settled, stopped]);
    if (result.error) {
      const err = vm.dump(result.error);
      result.error.dispose();
      throw new Error(typeof err === "object" && err ? `${err.name ?? "Error"}: ${err.message ?? JSON.stringify(err)}${err.stack ? `\n${err.stack}` : ""}` : String(err));
    }
    const json = vm.getString(result.value);
    result.value.dispose();
    done({ type: "done", ok: true, json, logs, cpuMs: cpuMs() });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const kind = /interrupted/i.test(msg) ? "cpu" : /out of memory|memory/i.test(msg) ? "memory" : "error";
    done({ type: "done", ok: false, error: kind === "cpu" ? `the code itself ran past ${m.cpuMs} ms (tool waits not counted): ${msg}` : msg, kind, logs, cpuMs: cpuMs() });
  } finally {
    pending.clear();
    try { vm.dispose(); rt.dispose(); } catch { /* disposing a runtime that hit its limit can throw; the worker is discarded anyway */ }
  }
}
