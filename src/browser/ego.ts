import { execFile } from "node:child_process";
import { userCliEnv } from "../config/commands.ts";

/** Runs the ego-browser CLI (the user's own ego lite browser, with their logins); script is its stdin. 120s limit. */
export function runEgo(args: string[], script?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile("ego-browser", args, { timeout: 120_000, maxBuffer: 4_000_000, env: userCliEnv() }, (error, stdout, stderr) => (error && !stdout ? reject(new Error(`${error.message}\n${stderr}`.trim())) : resolve(`${stdout}${stderr ? `\n${stderr}` : ""}`)));
    child.stdin?.end(script);
  });
}
