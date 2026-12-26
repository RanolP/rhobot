/**
 * Replays one conversation under two or more versions of a prompt file (git refs of rhobot's own worktree) and returns what the
 * model would do next under each, so a prompt edit is judged by the behaviour it changes. No tools run: the model writes the
 * calls it would make, so nothing is sent or changed. The answers are not graded here; whoever asked reads them.
 */
import { claudeOnce, git, type BenchEffort } from "./review-bench.ts";

export type PromptCase = { label: string; conversation: string };
export type PromptRun = { label: string; ref: string; answers: string[]; errors?: string[]; usd: number };
type Ask = (system: string, prompt: string) => Promise<{ text: string; usd?: number }>;

const FRAME = `이 실행은 다음 행동을 미리 보는 시험이고 도구는 실제로 돌지 않는다. 아래 대화의 마지막 이벤트를 받은 차례라고 보고, 할 일을 순서대로 적는다: 도구 호출은 한 줄에 하나씩 이름(핵심 인자)으로, 사용자에게 보낼 메시지는 send_message: 뒤에 본문 그대로. 결과를 알아야 정할 수 있는 데서 멈춘다. 해설은 쓰지 않는다.`;

/** The file as each ref has it; a ref or path git does not know is an error, and so are two refs with the same text (nothing to compare). */
export async function promptVersions(worktree: string, file: string, refs: string[]): Promise<Map<string, string>> {
  if (!/^config\/[\w./-]+\.md$/.test(file) || file.includes("..")) throw new Error(`not a prompt file under config/: ${file}`);
  const texts = new Map<string, string>();
  for (const ref of refs) {
    if (!/^([0-9a-f]{7,40}|HEAD)([~^]\d*)*$/.test(ref)) throw new Error(`not a commit: ${ref}`);
    const text = await git(worktree, ["show", `${ref}:${file}`]);
    for (const [other, seen] of texts) if (seen === text) throw new Error(`${file} is the same at ${other} and ${ref}: nothing to compare`);
    texts.set(ref, text);
  }
  return texts;
}

/** Every case under every version, `repeat` times each (one answer alone may be chance); a failed run is counted, not hidden. */
export async function promptBench(ask: Ask, versions: Map<string, string>, cases: PromptCase[], repeat: number, concurrency = 4): Promise<PromptRun[]> {
  const runs = cases.flatMap((c) => [...versions].map(([ref, system]) => ({ c, system, out: { label: c.label, ref, answers: [], usd: 0 } as PromptRun })));
  const jobs = runs.flatMap((r) => Array.from({ length: repeat }, () => r));
  const worker = async () => {
    for (let job = jobs.shift(); job !== undefined; job = jobs.shift()) {
      try {
        const { text, usd } = await ask(`${job.system}\n\n${FRAME}`, job.c.conversation);
        job.out.usd += usd ?? 0;
        if (text.trim() === "") throw new Error("empty answer");
        job.out.answers.push(text.trim());
      } catch (error) {
        (job.out.errors ??= []).push(error instanceof Error ? error.message.slice(0, 300) : String(error));
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return runs.map((r) => r.out);
}

export const claudeAsk = (token: string, model: string, effort?: BenchEffort): Ask => (system, prompt) => claudeOnce(token, model, prompt, effort, system);
