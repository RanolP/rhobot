import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { taskZdotdir } from "../src/code/task-shell.ts";
import { runCommand, type Runner } from "../src/supervisor/releases.ts";

/** Real shells of code tasks for a check, and what they leave running. */

export const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

export function taskShells(name: string) {
  const dir = mkdtempSync(join(tmpdir(), `rhobot-${name}-`));
  const strays: number[] = [];
  const ZDOTDIR = taskZdotdir(join(dir, "zdotdir"), "/nowhere"); // written once, before the shells that read it start together
  /**
   * A shell command run as a code task's: zsh in its own process group, inside a sandbox, ended before this returns. Prints the
   * pids it leaves. It leaves only what ends by itself: a check killed halfway cleans up nothing, and two `yes` left that way
   * took half a core until somebody looked (a limit on their CPU time, ulimit -t, did not stop them).
   */
  const shell = (command: string, env: Record<string, string>): Promise<number[]> =>
    new Promise((resolve, reject) => {
      const child = spawn("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/bin/zsh", "-c", command], { env: { PATH: "/usr/bin:/bin", ZDOTDIR, ...env }, stdio: ["ignore", "pipe", "inherit"], detached: true });
      let out = "";
      child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
      child.on("error", reject);
      child.on("close", () => { const pids = out.trim().split(/\s+/).map(Number); strays.push(...pids); resolve(pids); });
    });
  /** Lists what the shells left and this process, instead of the hundreds of processes of the machine (0.1 s each time). */
  const ours: Runner = (command, args, ...rest) => runCommand(command, args.flatMap((arg) => (arg === "-A" ? ["-p", [process.pid, ...strays].join(",")] : [arg])), ...rest);
  const clean = () => {
    for (const pid of strays) if (pid > 0 && alive(pid)) process.kill(pid, "SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, shell, ours, clean };
}
