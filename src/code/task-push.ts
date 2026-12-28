// Sends an approved code task to GitHub (code-tasks.ts asks the user first and calls this only on a yes).
import type { Runner } from "../supervisor/releases.ts";
import { fetchBranch, gitOut, headSha } from "./task-git.ts";

/** sha: the commit the user was asked about; only that commit is pushed (absent on ships staged before it was recorded). */
/** direct: push the commits onto the base branch as a fast-forward (a repo the user commits to directly), no PR. */
export type ShipInput = { id: string; title: string; body: string; draft: boolean; direct?: boolean; sha?: string };

/** Pushes the branch and opens its pull request, or pushes onto the base (direct). Returns the url of what it made. */
export async function pushTask(run: Runner, task: { id: string; repo: string; base: string; branch: string; dir: string }, input: ShipInput): Promise<string> {
  // The approval covers the commits the question counted: a commit added after it (a code_send) needs a new question.
  const head0 = await headSha(run, task.dir);
  if (input.sha !== undefined && head0 !== input.sha) throw new Error(`${task.id} has new commits since the ship question (approved ${input.sha.slice(0, 8)}, now ${head0.slice(0, 8)}); nothing was pushed, code_ship again`);
  if (input.direct === true) {
    // Straight onto the base: git refuses a non-fast-forward push without --force, and the explicit check names the cause.
    await fetchBranch(run, task.dir, task.base);
    const behind = await gitOut(run, ["rev-list", "--count", `${head0}..origin/${task.base}`], task.dir);
    if (behind !== "0") throw new Error(`origin/${task.base} moved ${behind} commit(s) since the task branched; nothing was pushed. code_send ${task.id} to rebase onto origin/${task.base}, then code_ship again`);
    await gitOut(run, ["push", "origin", `${head0}:refs/heads/${task.base}`], task.dir);
    return `https://github.com/${task.repo}/commit/${head0}`;
  }
  const ref = `${head0}:refs/heads/${task.branch}`;
  // A repo the user cannot push to (an outside project) goes through their fork: the PR then comes from <login>:<branch>.
  let head = task.branch;
  try {
    await gitOut(run, ["push", "-u", "origin", ref], task.dir);
  } catch (pushError) {
    // Only a refused push means "not yours"; a network or other failure surfaces as it was.
    if (!(pushError instanceof Error) || !/permission|denied|403|not allowed/i.test(pushError.message)) throw pushError;
    const login = await run("gh", ["api", "user", "--jq", ".login"], task.dir);
    const user = login.output.trim().split("\n").pop() ?? "";
    if (login.code !== 0 || !/^[A-Za-z0-9-]+$/.test(user)) throw pushError;
    const fork = await run("gh", ["repo", "fork", task.repo, "--clone=false"], task.dir);
    if (fork.code !== 0) throw new Error(`push to origin failed and gh repo fork failed: ${fork.output.slice(-1000)}`);
    const name = task.repo.split("/")[1] ?? "";
    await gitOut(run, ["push", `https://github.com/${user}/${name}.git`, ref], task.dir);
    head = `${user}:${task.branch}`;
  }
  const body = `${input.body.trim()}\n\n---\n_rhobot code task ${task.id}_`;
  const r = await run("gh", ["pr", "create", "--repo", task.repo, "--head", head, "--base", task.base, "--title", input.title, "--body", body, ...(input.draft ? ["--draft"] : [])], task.dir);
  if (r.code !== 0) throw new Error(`gh pr create failed (the branch is pushed): ${r.output.slice(-1500)}`);
  return /https:\/\/github\.com\/\S+\/pull\/\d+/.exec(r.output)?.[0] ?? r.output.trim().split("\n").pop() ?? "";
}
