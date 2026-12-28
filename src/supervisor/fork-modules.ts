import { realpathSync, rmSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { insideDir, isLink } from "./inside-dir.ts";
import type { Runner } from "./run.ts";

/**
 * Fork at the moment of modification, before the write: a write under node_modules replaces the shared link with a private
 * APFS clone of what it pointed at (a plain copy where cloning is unavailable), so the shared release is never touched.
 */
export async function forkBeforeWrite(run: Runner, worktree: string, path: string): Promise<void> {
  const modules = join(worktree, "node_modules");
  if (!isLink(modules) || !insideDir(modules, path)) return;
  const target = realpathSync(modules);
  unlinkSync(modules);
  const clone = await run("cp", ["-cR", target, modules], worktree);
  if (clone.code !== 0) {
    rmSync(modules, { recursive: true, force: true });
    const copy = await run("cp", ["-R", target, modules], worktree);
    if (copy.code !== 0) throw new Error(`cp -R ${target} exited ${copy.code}: ${copy.output.slice(-1000)}`);
  }
}

/** After package.json or pnpm-lock.yaml changed: the thread needs its own dependencies, so the shared link becomes a private pnpm install (not frozen: the edit is the point). */
export async function forkAfterWrite(run: Runner, worktree: string, path: string): Promise<void> {
  const resolved = resolve(worktree, path);
  if (resolved !== join(worktree, "package.json") && resolved !== join(worktree, "pnpm-lock.yaml")) return;
  const modules = join(worktree, "node_modules");
  if (isLink(modules)) unlinkSync(modules);
  const r = await run("pnpm", ["install"], worktree);
  if (r.code !== 0) throw new Error(`pnpm install exited ${r.code}: ${r.output.slice(-2000)}`);
}
