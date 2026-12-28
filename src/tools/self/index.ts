// The tools rhobot changes and reviews itself with: checking and deploying its own source, and its own numbers.
import { z } from "zod";
import { def, STR, type NeutralTool } from "../../threads/tool-def.ts";

/** Present only where a run may commit and deploy rhobot's own source (the worktree it names). */
export type DeployHost = { worktree: string; ensure?(): Promise<unknown>; run(message: string, reviewReply?: string, expect?: string, ran?: string): Promise<{ sha: string; committed: boolean; approvalRequest: string; stackedOn?: string[]; autoApproved?: boolean; llmReview?: boolean; reviewRound?: number }>; check?(): Promise<unknown>; withdraw?(requestId: string, why: string): Promise<{ withdrawn: boolean }> };

/** Self-review data the host keeps outside the agent's reach. */
export type ReviewHost = {
  usage(days: number): unknown;
  deploys(limit: number): unknown;
  feedback(days: number): unknown;
  /** The plan's rate-limit windows (5h, 7d, ...) as the SDK last reported them: use and reset time. */
  limits?: () => unknown;
  /** A digest of the raw API request dumps, while capture is on (src/observers/capture.ts). */
  capture?: () => unknown;
  /** Records one tool call (src/observers/tool-calls.ts); with it, every tool of the run is timed. */
  calls?: (row: { threadId?: string; tool: string; ms: number; ok: boolean; error?: string; sandbox?: unknown; chars?: number }) => void;
  /** The tool-call ledger summed per tool over the last days. */
  tools?: (days: number) => unknown;
  /** What a call that just ended cost, as a line for the agent; undefined when it is nothing to notice (feltCost). */
  felt?: (tool: string, ms: number) => string | undefined;
  /** The LLM deploy review's rounds: stacks approved, sent to the user, passed on a rebuttal alone, rounds taken. */
  deployReviews?: (days: number) => unknown;
  /** User-felt response latency from the conversation archive (ack and reply p50/p90, unanswered). */
  latency?: (days: number) => unknown;
  /** The running process's own log (stdout and stderr), when it has one: log_tail is offered only then. */
  logs?: (options: import("../../observers/process-log.ts").LogQuery) => string;
};

/** A self_deploy message is one line of the stack log the user reviews, like a commit subject. */
const DEPLOY_MESSAGE_MAX = 60;
function deployMessageProblem(message: string): string | undefined {
  const line = message.trim();
  if (line === "") return "the message is empty";
  if (/[\r\n]/.test(line)) return "the message has more than one line";
  if ([...line].length > DEPLOY_MESSAGE_MAX) return `the message is ${[...line].length} characters long`;
  return undefined;
}

export function selfTools(deploy: DeployHost): NeutralTool[] {
  const check = deploy.check;
  return [
    ...(check ? [def("self_check", `Run the deploy gate's typecheck (tsc --noEmit -p .) and check script (scripts/check.ts, running the files under scripts/checks that have not passed yet on what they would read now) in your worktree as it stands, uncommitted edits included. Returns {ok:true, stages, ran: how many check files ran and each one's seconds} or {ok:false, stage, reason} with the log tail. Takes a while; run it before self_deploy and fix what fails.`, {}, () => check())] : []),
    selfDeployTool(deploy),
    ...(deploy.withdraw ? [selfWithdrawTool(deploy.withdraw)] : []),
  ];
}

function selfWithdrawTool(withdraw: NonNullable<DeployHost["withdraw"]>): NeutralTool {
  return def(
    "self_deploy_withdraw",
    "Withdraw one of your own self-deploy layers that still waits for approval, when it no longer matches what the user wants (they corrected the direction after you sent it) or a newer layer replaces it. request_id: the approvalRequest self_deploy returned; why: one line the user sees on the retired approval. It is the same as the user pressing discard: the layer's commits leave your worktree, the layers above are replayed onto the one below and keep their approvals, and a user.decision with choice discard follows in this thread. Withdraw before you stack the corrected change, so the user is not asked to approve a direction they already rejected.",
    { request_id: STR, why: STR },
    async ({ request_id, why }) => withdraw(request_id.trim(), why.trim()),
  );
}

function selfDeployTool(deploy: DeployHost): NeutralTool {
  return def("self_deploy", `Commit every change in your own source worktree (its path is under Additional working directories in # Environment; created when you first use a file tool) with message and ask the supervisor to deploy it. message is the layer's line in the stack log the user reviews, like a commit subject: one line, at most ${DEPLOY_MESSAGE_MAX} characters, the intent of the change (no how, no background). A change you cannot say in one such line is too big: split it into several layers (edit part, self_deploy, edit the next part, self_deploy) so each layer is reviewed alone. A change that replaces a store, format or way of doing things is done only when the old one is gone: the same stack removes the old code and the prompt lines that describe the old way, not "kept for rollback" (git has them). Old data files are the exception in timing, not in outcome: never delete them by hand or while the running version still reads them; once the deployed version is seen to hold everything in the new store, a follow-up layer deletes them, says so in its message and expect, and waits for the user's approval. Returns {sha, committed, approvalRequest} at once. The review tier comes from the files the stack changes against the running version: when every one is low-risk (docs only) the layer approves itself (autoApproved: true) and only deploy.succeeded/failed follows; when it is a small change to ordinary (non-core) src only (llmReview: true), an LLM reviewer reads the diff and a safe verdict approves it the same way; an unsafe one comes to you first, not the user, as a deploy.reviewed event (summary, findings, round, maxRounds): answer it, like a PR author answering review comments. A finding that holds: fix it and self_deploy again (the new layer's review carries the discussion). A finding that is wrong: check it against the code, then call self_deploy with no new edits, the same message and review_reply (per finding, why it does not hold, with file:line evidence) and the reviewer judges again with your reply. Fix what is right and rebut only what you verified is wrong; do not argue to get through. The user sees nothing of a layer under AI review; after maxRounds without agreement the request goes to them with the dispute written on it (deploy.reviewed escalated: true): do not send it again. In the remaining tier the user is asked to approve (a user.decision event with that requestId follows); only on "deploy" do the gate (typecheck, check script, probe) and the switch run, and the result arrives in this thread as a deploy.succeeded or deploy.failed event. You need not wait for the answer: keep editing the same worktree and call self_deploy again to stack the next change on top, like stacked PRs: each call becomes its own layer with its own approval (stackedOn lists the waiting layers below it). Approving a layer deploys it with every layer below (their approvals close); the layers above keep waiting. Discarding a layer drops only its commits: the layers above are replayed onto the layer below it and keep their approvals (on a replay conflict they are dropped too and the worktree sits at the layer below). expect: what the user should see differently once it is deployed and what sight would mean rolling it back, one short line each in the user's language (e.g. "기대: 메뉴 버튼 화면에 할 일이 보인다\\n되돌릴 신호: 화면이 안 열린다"); it is shown on the approval so the user judges the layer by its effect, not only its intent. ran: what you ran of this change beyond self_check and what you saw, one line; leave it out when nothing (kept as "none" in self_review_data deploys, holds nothing back).`, { message: STR, review_reply: STR.optional(), expect: STR.optional(), ran: STR.optional() }, ({ message, review_reply, expect, ran }) => {
    const problem = deployMessageProblem(message);
    if (problem !== undefined) throw new Error(`${problem}; nothing was committed. Write one line of at most ${DEPLOY_MESSAGE_MAX} characters; if the change needs more, split it into stacked layers.`);
    // Say who approves next in the result itself: the bare tier flags read like any other field, and a
    // habitual "approve it" line followed an AI-reviewed layer the user had nothing to press for.
    return deploy.run(message.trim(), review_reply?.trim() || undefined, expect?.trim().slice(0, 300) || undefined, ran?.trim().slice(0, 300) || undefined).then((result) => ({
      ...result,
      approver: result.autoApproved === true ? "none (approved itself; do not ask the user to approve)"
        : result.llmReview === true ? "AI reviewer (the user has nothing to approve unless it escalates; do not ask the user to approve)"
        : "user (ask in a line, or say nothing)",
    }));
  });
}

/** Offered tools with no call in the window (by the tools summary's per-tool rows), and called ones no longer offered. */
function withUnused(summary: unknown, offered: ReadonlySet<string>): unknown {
  if (typeof summary !== "object" || summary === null) return summary;
  const rows = (summary as { tools?: { tool: string }[] }).tools ?? [];
  const called = new Set(rows.map((r) => r.tool));
  const unused = [...offered].filter((n) => !called.has(n)).sort();
  const stale = rows.map((r) => r.tool).filter((n) => offered.size > 0 && !offered.has(n));
  return { ...summary, unused, notInCatalog: stale };
}

/** rhobot's own numbers for a periodic self-review. offered: every tool name offered to a run so far. */
export function reviewTool(review: ReviewHost, offered: ReadonlySet<string>): NeutralTool {
  return def(
    "self_review_data",
    "Read-only numbers for reviewing rhobot itself over the last days (default 7): usage (model runs of thread turns and the classifier: cost in USD, tokens, cache hit rate, per day, kind, model, event type, top threads and the costliest runs), deploys (the latest self-deploys with message, result, stage and how each was verified; deployReviews: the LLM deploy review's stacks approved, sent to the user, approvedByRebuttal = passed on the agent's written answer with no code change, rounds taken), feedback (the feedback classifier's verdicts on initiatives), limits (the plan's rate-limit windows now: 5h / 7d use and reset time, as the SDK last reported them; empty right after a restart until the next model run), tools (every tool call of agent runs: per tool calls, errors with the three commonest kinds (count, latest case and its input), p50/p95/max ms; code_run sandbox runs, limit hits by kind, cpu and io; the slowest calls; unused: offered tools with no call in the window; notInCatalog: called tools no longer offered, i.e. removed or renamed), latency (user chat messages: seconds to the first ack and the first reply, p50/p90/max, unanswered, slowest). capture (only when asked): per dumped API request, hashes of each tool and system block and where cache_control sits, to diff cache prefixes.",
    { days: z.number().int().min(1).max(60).optional(), section: z.enum(["all", "usage", "deploys", "feedback", "limits", "tools", "latency", "capture"]).optional() },
    ({ days = 7, section = "all" }) => ({
      ...((section === "all" || section === "latency") && review.latency ? { latency: review.latency(days) } : {}),
      ...(section === "capture" && review.capture ? { capture: review.capture() } : {}),
      ...((section === "all" || section === "tools") && review.tools ? { tools: withUnused(review.tools(days), offered) } : {}),
      ...((section === "all" || section === "limits") && review.limits ? { limits: review.limits() } : {}),
      ...(section === "all" || section === "usage" ? { usage: review.usage(days) } : {}),
      ...(section === "all" || section === "deploys" ? { deploys: review.deploys(30), ...(review.deployReviews ? { deployReviews: review.deployReviews(days) } : {}) } : {}),
      ...(section === "all" || section === "feedback" ? { feedback: review.feedback(days) } : {}),
    }),
  );
}
