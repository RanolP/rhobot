/** What review_bench and prompt_bench run (src/tools/worktree): the benches on a worktree, with the keys this host keeps. */
import { keyringStore, SECRET_NAMES } from "../config/secrets.ts";
import { startChatgptSignin } from "./openai-signin.ts";
import { claudeAsk, promptBench, promptVersions } from "./prompt-bench.ts";
import { OPENAI_CREDIT_SECRET, OPENAI_SIGNIN_SECRET, openaiModels, reviewBench } from "./review-bench.ts";

type ReviewArgs = Parameters<typeof reviewBench>[1];

/** The verdicts of a reviewer on past commits; or, by the reviewer's name, the models a key can call or a sign-in begun. */
export async function runReviewBench(worktree: string, a: ReviewArgs): Promise<unknown> {
  const store = keyringStore();
  const deps = { worktree, claudeToken: () => store.get(SECRET_NAMES.claudeToken), openaiKey: async () => (await store.get(OPENAI_CREDIT_SECRET)) ?? store.get(OPENAI_SIGNIN_SECRET) };
  if (a.reviewer === "openai:signin") return startChatgptSignin((key) => store.set(OPENAI_SIGNIN_SECRET, key), (outcome) => console.log(`[openai-signin] ${outcome}`));
  if (a.reviewer === "openai:models") return openaiModels(deps);
  return reviewBench(deps, a);
}

export async function runPromptBench(worktree: string, a: { refs: string[]; cases: Parameters<typeof promptBench>[2]; repeat: number; file: string; model: string; effort?: Parameters<typeof claudeAsk>[2] }): Promise<unknown> {
  const token = (await keyringStore().get(SECRET_NAMES.claudeToken))?.trim();
  if (!token) throw new Error("Claude token is not stored");
  return promptBench(claudeAsk(token, a.model, a.effort), await promptVersions(worktree, a.file, a.refs), a.cases, a.repeat);
}
