import type { Runner } from "./releases.ts";

/**
 * Review tiers for a self-deploy (risk-tiered review: Meta RADAR, arXiv 2605.30208; Corridor AUTO-APPROVE.md; AWS gated
 * review pipeline). The tier comes from what the change touches, decided here in code, never from what the agent declares:
 * - auto: every changed file is on the low-risk allowlist; rhobot may approve the layer itself (the deploy gate, probe and
 *   crashloop rollback still run, and the user still sees the record).
 * - human: anything else; the user approves as before.
 * The diff is taken from the running good version to the layer, so lower layers waiting in the stack count too and a risky
 * change cannot pass by being split into small layers. This file lives under src/supervisor/, which is core: widening the
 * allowlist always needs the user's approval.
 */
export type ReviewTier = { tier: "auto" | "review" | "human"; files: string[]; blocking: string[] };

/** Paths a change may touch and still deploy without the user: documentation only. */
const AUTO_PATHS: RegExp[] = [/^docs\/[^/]+(\/[^/]+)*\.md$/];

/**
 * The middle tier (RADAR's LLM reviewer for low-risk diffs): ordinary source, no core path, small. An LLM reviewer reads the
 * diff; only a safe verdict at high confidence approves it, anything else waits for the user as before.
 */
const REVIEW_PATHS: RegExp[] = [/^src\/[\w./-]+\.tsx?$/, /^config\/[\w./-]+\.(md|json)$/, /^docs\//];
export const REVIEW_MAX_FILES = 12;
export const REVIEW_MAX_LINES = 800;
export const REVIEW_MIN_CONFIDENCE = 8;

/** Paths that always need the user, named here so the approval says why (anything off the allowlist needs them anyway). */
const CORE_PATHS: { re: RegExp; why: string }[] = [
  { re: /^src\/supervisor\//, why: "배포·승인" },
  { re: /^src\/main\.ts$/, why: "배선" },
  { re: /^src\/(requests|guard|sandbox|config|code)\//, why: "승인·권한" },
  { re: /^(scripts\/|package\.json$|pnpm-lock\.yaml$|tsconfig\.json$|mise\.toml$|\.gitignore$)/, why: "빌드·검사" },
  { re: /^relay\//, why: "relay" },
];

/** lines: changed lines (added + deleted) of the whole diff; without it the middle tier is never offered. */
export function classifyTier(files: string[], lines?: number): ReviewTier {
  const blocking = files.filter((file) => !AUTO_PATHS.some((re) => re.test(file)));
  if (files.length > 0 && blocking.length === 0) return { tier: "auto", files, blocking };
  const reviewable =
    files.length > 0 &&
    files.length <= REVIEW_MAX_FILES &&
    lines !== undefined &&
    lines <= REVIEW_MAX_LINES &&
    !files.some((file) => file.includes("..") || CORE_PATHS.some((c) => c.re.test(file))) &&
    blocking.every((file) => REVIEW_PATHS.some((re) => re.test(file)));
  return { tier: reviewable ? "review" : "human", files, blocking };
}

/** One line for the approval message: which tier, and the core areas it touches. */
export function tierLine(t: ReviewTier): string {
  if (t.tier === "auto") return "리뷰 등급: 자동(문서만)";
  if (t.tier === "review") return "리뷰 등급: AI 리뷰(코어 아닌 코드·프롬프트), 안전 판정이면 자동 승인";
  const areas = [...new Set(t.blocking.flatMap((file) => CORE_PATHS.filter((c) => c.re.test(file)).map((c) => c.why)))];
  return areas.length === 0 ? "리뷰 등급: 사람(일반 코드)" : `리뷰 등급: 사람(코어: ${areas.join(", ")})`;
}

/** Files changed from base (the running good version) to sha, renames counted on both sides; undefined when git cannot tell. */
export async function changedFiles(run: Runner, worktree: string, base: string | undefined, sha: string): Promise<string[] | undefined> {
  const r = await run("git", ["diff", "--name-status", "--no-renames", base ?? `${sha}^`, sha], worktree);
  if (r.code !== 0) return undefined;
  return r.output
    .split("\n")
    .map((line) => line.split("\t").slice(1).join("\t").trim())
    .filter((file) => file !== "");
}

/** Added plus deleted lines from base to sha (a binary file counts as over the limit); undefined when git cannot tell. */
export async function changedLines(run: Runner, worktree: string, base: string | undefined, sha: string): Promise<number | undefined> {
  const r = await run("git", ["diff", "--numstat", "--no-renames", base ?? `${sha}^`, sha], worktree);
  if (r.code !== 0) return undefined;
  let total = 0;
  for (const line of r.output.split("\n")) {
    const [added, deleted] = line.split("\t");
    if (added === undefined || deleted === undefined || line.trim() === "") continue;
    if (added === "-" || deleted === "-") return Number.POSITIVE_INFINITY;
    total += Number(added) + Number(deleted);
  }
  return total;
}

export type ReviewVerdict = { safe: boolean; confidence: number; summary: string; findings: string[] };

/** The reviewer's answer: the JSON object in its text. Anything unreadable is unsafe, so it falls back to the user. */
export function parseReview(text: string): ReviewVerdict {
  const json = /\{[\s\S]*\}/.exec(text)?.[0];
  try {
    const v = JSON.parse(json ?? "") as Record<string, unknown>;
    const confidence = typeof v["confidence"] === "number" && Number.isFinite(v["confidence"]) ? v["confidence"] : 0;
    const findings = Array.isArray(v["findings"]) ? v["findings"].filter((f): f is string => typeof f === "string") : [];
    return { safe: v["safe"] === true, confidence, summary: typeof v["summary"] === "string" ? v["summary"] : "", findings };
  } catch {
    return { safe: false, confidence: 0, summary: "리뷰어 답을 읽지 못함", findings: [text.slice(0, 300)] };
  }
}

/** Only a safe verdict at REVIEW_MIN_CONFIDENCE with no findings approves; one doubt sends it to the user. */
export function reviewApproves(v: ReviewVerdict): boolean {
  return v.safe && v.confidence >= REVIEW_MIN_CONFIDENCE && v.findings.length === 0;
}

/**
 * Review rounds before the user decides: an unsafe verdict goes to the agent first, which fixes (a new layer) or answers
 * (review_reply), and the reviewer judges again with that discussion; past this many rounds the request goes to the user.
 */
export const REVIEW_MAX_ROUNDS = 3;

/** One earlier round: what the reviewer found, and the agent's answer (absent when it answered with a new layer). */
export type ReviewRound = { findings: string[]; reply?: string; sha: string };

function discussionText(rounds: ReviewRound[]): string {
  if (rounds.length === 0) return "";
  const body = rounds
    .map((r, i) => `Round ${i + 1} (reviewed ${r.sha.slice(0, 7)}):\nyour findings:\n${r.findings.map((f) => `- ${f}`).join("\n") || "- (none)"}\nauthor's answer: ${r.reply ?? "(no written answer; it pushed a new commit, see the diff)"}`)
    .join("\n\n");
  return `\n\nThis is a re-review. Earlier rounds and the author's answers:\n<discussion>\n${body}\n</discussion>\nThe author's answers are claims, not proof: keep a finding when the diff below does not bear the answer out, drop it when the diff shows it does not hold or was fixed. Do not repeat a finding the diff refutes. Raise new findings only for real problems, not to keep the review going.`;
}

/** The reviewer's prompt: the commit messages and the diff (cut, and a cut diff is never safe), and earlier rounds if any. */
export function reviewPrompt(messages: string, diff: string, max = 80_000, rounds: ReviewRound[] = [], repo?: string): string {
  const cut = diff.length > max;
  return `You review a change an AI agent (rhobot) made to its own source code before it deploys itself. The user approves only risky changes by hand; you decide whether this one is safe to deploy without them.

Safe means all of these hold: the change does what its commit messages say and nothing else; it does not weaken a permission, approval, sandbox, secret handling or a check; it does not send anything outside or delete user data in a new way; it cannot plausibly break startup or the message loop (thrown errors at load, unawaited promises that crash, infinite loops); no hidden behaviour change.
When in doubt after checking, it is not safe. A diff whose intent you cannot tell is not safe.${cut ? "\nThe diff below was cut because it is too long: answer safe false." : ""}

<commit-messages>
${messages}
</commit-messages>
<diff>
${diff.slice(0, max)}
</diff>${discussionText(rounds)}

${
  repo === undefined
    ? "You have no tools and get one turn: judge from the diff above alone (code it does not show counts as unknown, so lean unsafe if it matters), and do not write tool calls."
    : `The repository at the reviewed commit is at ${repo}; you may read it with Read, Grep and Glob (absolute paths inside it). Before you raise a finding or call something unknown, look it up: read the callers of a changed function, the code a new call reaches, the config or prompt a change edits. A finding you could have checked in the repository and did not is not a finding.`
}
After you approve, a deploy gate still runs typecheck, the check script and a startup probe, and a crash loop rolls back to the running version: do not spend findings on what those catch (type errors, a missing import). Spend them on what they cannot see: behaviour that changes beyond the commit messages, a weakened permission or approval, data sent out or deleted, a prompt change that makes the agent act riskier. Style, naming, nitpicks and "could be cleaner" are not findings.
Answer only JSON: {"safe": true|false, "confidence": <0-10, how sure you are of the verdict>, "summary": "<one Korean sentence: what the change does>", "findings": ["<file:line - a concrete problem, in Korean>", ...]} with findings empty only when you see no problem.`;
}
