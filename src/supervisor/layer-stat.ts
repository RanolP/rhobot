import type { Runner } from "./run.ts";

/** One layer's size for the stack log, e.g. "3 files +40 −12"; empty when git cannot tell. */
export async function layerStat(run: Runner, worktree: string, base: string | undefined, sha: string): Promise<string> {
  const r = await run("git", ["diff", "--shortstat", base ?? `${sha}^`, sha], worktree);
  if (r.code !== 0) return "";
  const n = (re: RegExp) => Number(re.exec(r.output)?.[1] ?? 0);
  const files = n(/(\d+) files? changed/);
  return files === 0 ? "" : `${files} files +${n(/(\d+) insertions?/)} −${n(/(\d+) deletions?/)}`;
}
