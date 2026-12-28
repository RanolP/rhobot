// Signs a code task's commits the way the user's git config says (code-tasks.ts says when).
import { onPath } from "../config/on-path.ts";
import { packageBinPath } from "../config/commands.ts";
import { WHOLE_DIFF, type Runner } from "../supervisor/run.ts";
import { gitOut, headSha } from "./task-git.ts";

/**
 * The sandbox holds no signing key, so the agent's commits are unsigned: when the user's git config signs commits
 * (commit.gpgsign, read here outside the sandbox, which turns it off), those not yet on the remote are written again signed,
 * on the host, as soon as the run that made them ends, and the branch moves to them: every later step (report, review,
 * approval, push) sees the final shas. Tree, message, author and dates stay; only the shas change. Commits already signed or
 * committed by someone else are kept as they are, unless a parent changed. Returns old sha → signed sha; a failure throws
 * and leaves the branch.
 */
export async function signCommits(run: Runner, dir: string): Promise<Map<string, string>> {
  const signed = new Map<string, string>();
  if ((await run("git", ["config", "--type=bool", "--get", "commit.gpgsign"], dir)).output.trim() !== "true") return signed;
  const [head, email] = await Promise.all([headSha(run, dir), gitOut(run, ["config", "--get", "user.email"], dir)]);
  const range = (await run("git", ["rev-list", "--reverse", "--topo-order", head, "--not", "--remotes=origin"], dir, WHOLE_DIFF)).output;
  for (const sha of range.split("\n").filter((l) => l !== "")) {
    const raw = (await run("git", ["cat-file", "commit", sha], dir, WHOLE_DIFF)).output;
    const split = raw.indexOf("\n\n");
    const headers = raw.slice(0, split).split("\n");
    const tree = headers.find((l) => l.startsWith("tree "))?.slice(5);
    const parents = headers.filter((l) => l.startsWith("parent ")).map((l) => l.slice(7));
    const person = (role: string) => headers.map((l) => new RegExp(`^${role} (.*) <(.*)> (\\d+ [+-]\\d{4})$`).exec(l)).find((m) => m !== null);
    const author = person("author");
    const committer = person("committer");
    if (split < 0 || tree === undefined || author === undefined || committer === undefined) throw new Error(`cannot read commit ${sha.slice(0, 8)} to sign it`);
    const mine = committer[2] === email;
    const moved = parents.some((p) => signed.has(p));
    if (!moved && (!mine || headers.some((l) => l.startsWith("gpgsig")))) continue;
    const env = [
      `PATH=${packageBinPath()}`,
      `GIT_AUTHOR_NAME=${author[1]}`, `GIT_AUTHOR_EMAIL=${author[2]}`, `GIT_AUTHOR_DATE=@${author[3]}`,
      `GIT_COMMITTER_NAME=${committer[1]}`, `GIT_COMMITTER_EMAIL=${committer[2]}`, `GIT_COMMITTER_DATE=@${committer[3]}`,
    ];
    const args = ["commit-tree", ...(mine ? ["-S"] : []), ...parents.flatMap((p) => ["-p", signed.get(p) ?? p]), "-m", raw.slice(split + 2), tree];
    const r = await withinSigningTime(run("env", [...env, onPath("git"), ...args], dir));
    const made = r.code === 0 ? r.output.match(/^[0-9a-f]{40,64}$/gm)?.at(-1) : undefined;
    if (made === undefined) throw new Error(`signing commit ${sha.slice(0, 8)} failed: ${r.output.slice(-1000)}`);
    signed.set(sha, made);
  }
  const tip = signed.get(head);
  if (tip !== undefined) await gitOut(run, ["update-ref", "-m", "rhobot: sign", "HEAD", tip, head], dir);
  return signed;
}

/** A locked key asks for its passphrase on the Mac's screen; with nobody there git would wait forever and the task never report. */
async function withinSigningTime<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("signing got no answer for 3 minutes (the key may be waiting for its passphrase on the Mac)")), 180_000);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}
