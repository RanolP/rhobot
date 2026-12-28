import { spawn } from "node:child_process";
import { onPath } from "../config/on-path.ts";

export type RunResult = { code: number | null; output: string };
/**
 * Runs a command to completion; output is stdout and stderr interleaved, its last `keep` characters (default 20,000: enough
 * for a log tail). Pass more when the output is read from its start, like a diff: the cut takes the front and leaves no mark.
 */
export type Runner = (command: string, args: string[], cwd: string, keep?: number) => Promise<RunResult>;
/** `keep` for a diff that a reader judges as a whole. */
export const WHOLE_DIFF = 2_000_000;

export const runCommand: Runner = (command, args, cwd, keep = 20_000) =>
  new Promise((resolve) => {
    const child = spawn(onPath(command), args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const add = (chunk: Buffer) => (output = (output + chunk.toString()).slice(-keep));
    child.stdout.on("data", add);
    child.stderr.on("data", add);
    child.on("error", (error) => resolve({ code: null, output: `${output}${error.message}` }));
    child.on("close", (code) => resolve({ code, output }));
  });
