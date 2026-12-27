// Keeps the Cloudflare relay in step with relay/ in the running source: at startup, when worker.js or wrangler.toml
// differ from what was last deployed, runs `wrangler deploy` with the host's wrangler login. The first setup
// (host key, HOST_KEY secret, relay-url) stays scripts/relay-deploy.ts; until relay-url exists nothing runs here.
// The Worker's HOST_KEY secret survives a deploy, and the RelayClient reconnects on its own when the deploy drops it.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const FILES = ["worker.js", "wrangler.toml"];

export function relaySourceHash(relayDir: string): string {
  const hash = createHash("sha256");
  for (const file of FILES) hash.update(file).update("\0").update(readFileSync(join(relayDir, file))).update("\0");
  return hash.digest("hex");
}

export type RelayAutoDeployOptions = {
  relayDir: string;
  /** Holds the hash of the last deployed relay/ ({ hash }). */
  stateFile: string;
  /** Whether the relay was ever set up (relay-url in the keychain). */
  configured: () => Promise<boolean>;
  log: (message: string) => void;
  /** Runs wrangler with args in relayDir; resolves with its output or rejects on a non-zero exit. */
  wrangler?: (args: string[], cwd: string) => Promise<string>;
};

/** Deploys relay/ when it changed since the last deploy; returns what it did. Never throws. */
export async function relayAutoDeploy(options: RelayAutoDeployOptions): Promise<"deployed" | "unchanged" | "unconfigured" | "failed"> {
  try {
    if (!(await options.configured())) return "unconfigured";
    const hash = relaySourceHash(options.relayDir);
    const last = existsSync(options.stateFile) ? (JSON.parse(readFileSync(options.stateFile, "utf8")) as { hash?: unknown }).hash : undefined;
    if (last === hash) return "unchanged";
    options.log("relay: relay/ changed since the last deploy; running wrangler deploy");
    await (options.wrangler ?? runWrangler)(["deploy"], options.relayDir);
    writeFileSync(options.stateFile, `${JSON.stringify({ hash, deployedAt: new Date().toISOString() })}\n`);
    options.log("relay: deployed");
    return "deployed";
  } catch (error) {
    options.log(`relay: auto deploy failed (run node scripts/relay-deploy.ts by hand): ${error instanceof Error ? error.message : String(error)}`);
    return "failed";
  }
}

/** An exact version: wrangler runs with the Cloudflare credentials, and a floating spec (@4) would install whatever 4.x was just published. Bump it on purpose. */
export const WRANGLER_SPEC = "wrangler@4.173.1";

/** The npx next to this node, run by this node, so a supervisor's thin PATH needs neither; output is kept for the error. */
export function runWrangler(args: string[], cwd: string, timeoutMs = 5 * 60_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const npx = join(dirname(process.execPath), "npx");
    const child = existsSync(npx)
      ? spawn(process.execPath, [realpathSync(npx), "--yes", WRANGLER_SPEC, ...args], { cwd, stdio: ["ignore", "pipe", "pipe"] })
      : spawn("npx", ["--yes", WRANGLER_SPEC, ...args], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (out += chunk.toString()));
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else {
        // wrangler ends every failure with a bug-report and log-file footer, which would push the cause out of the last lines.
        const lines = out.split("\n").filter((line) => line.trim() !== "" && !/If you think this is a bug|Logs were written to/.test(line));
        reject(Object.assign(new Error(`wrangler ${args.join(" ")} exited with ${code}: ${lines.slice(-5).join(" | ")}`), { output: out }));
      }
    });
  });
}
