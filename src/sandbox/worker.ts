// Runs inside a worker_thread: one QuickJS (WASM) VM per run. No fs, net, process or shell exists in the VM;
// the only way out is the single host bridge `__call(name, json)` that the host answers over the message port.
import { parentPort } from "node:worker_threads";
import { getQuickJS, shouldInterruptAfterDeadline, type QuickJSContext } from "quickjs-emscripten";

export type WorkerIn =
  | { type: "run"; code: string; toolNames: string[]; cpuMs: number; memoryBytes: number; stackBytes: number; logBytes: number }
  | { type: "result"; id: number; ok: boolean; json: string };
export type WorkerOut =
  | { type: "call"; id: number; name: string; json: string }
  | { type: "done"; ok: true; json: string; logs: string[]; cpuMs: number }
  | { type: "done"; ok: false; error: string; kind: "cpu" | "memory" | "error"; logs: string[]; cpuMs: number };

const port = parentPort!;
const pending = new Map<number, (r: { ok: boolean; json: string }) => void>();
let nextId = 1;

port.on("message", (m: WorkerIn) => {
  if (m.type === "result") {
    pending.get(m.id)?.({ ok: m.ok, json: m.json });
    pending.delete(m.id);
  } else void run(m);
});

async function run(m: Extract<WorkerIn, { type: "run" }>): Promise<void> {
  const started = Date.now();
  const logs: string[] = [];
  let logged = 0;
  const done = (o: WorkerOut) => port.postMessage(o);
  const QuickJS = await getQuickJS();
  const rt = QuickJS.newRuntime();
  rt.setMemoryLimit(m.memoryBytes);
  rt.setMaxStackSize(m.stackBytes);
  const deadline = started + m.cpuMs;
  rt.setInterruptHandler(shouldInterruptAfterDeadline(deadline));
  const vm: QuickJSContext = rt.newContext();
  try {
    const log = vm.newFunction("__log", (...args) => {
      const line = args.map((a) => vm.getString(a)).join(" ");
      logged += line.length + 1;
      if (logged <= m.logBytes) logs.push(line);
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
        rt.executePendingJobs();
      });
      port.postMessage({ type: "call", id, name, json } satisfies WorkerOut);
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
    const promise = vm.unwrapResult(vm.evalCode(wrapped));
    const settled = vm.resolvePromise(promise);
    promise.dispose();
    rt.executePendingJobs();
    const result = await settled;
    if (result.error) {
      const err = vm.dump(result.error);
      result.error.dispose();
      throw new Error(typeof err === "object" && err ? `${err.name ?? "Error"}: ${err.message ?? JSON.stringify(err)}${err.stack ? `\n${err.stack}` : ""}` : String(err));
    }
    const json = vm.getString(result.value);
    result.value.dispose();
    done({ type: "done", ok: true, json, logs, cpuMs: Date.now() - started });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const kind = /interrupted/i.test(msg) ? "cpu" : /out of memory|memory/i.test(msg) ? "memory" : "error";
    done({ type: "done", ok: false, error: msg, kind, logs, cpuMs: Date.now() - started });
  } finally {
    pending.clear();
    try { vm.dispose(); rt.dispose(); } catch { /* disposing a runtime that hit its limit can throw; the worker is discarded anyway */ }
  }
}
