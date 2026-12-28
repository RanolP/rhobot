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
export type ReviewTier = { tier: "auto" | "review" | "human"; files: string[]; blocking: string[]; adaptive?: { areas: string[]; streak: number }; tainted?: string[]; cooling?: string[] };

/**
 * Events whose payload a third party wrote and that wake a thread with no user in the loop (Clinejection, 2026-02: an issue
 * title prompt-injected an issue-triage agent that anyone could trigger). A thread that read one may be acting on an
 * attacker's words, and an LLM reviewer reading a diff is injectable the same way, so its self-deploy never approves itself.
 */
export const EXTERNAL_EVENTS = new Set(["rss.item", "watch.changed", "github.notification", "jira.issue.updated", "mail.received"]);

/** The external event types among those a thread received, sorted; empty when it saw none. */
export function untrustedInputs(types: Iterable<string>): string[] {
  return [...new Set([...types].filter((t) => EXTERNAL_EVENTS.has(t)))].sort();
}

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
  { re: /^(scripts\/|src\/.+\.check\.ts$|package\.json$|pnpm-lock\.yaml$|tsconfig\.json$|mise\.toml$|\.gitignore$)/, why: "빌드·검사" },
  { re: /^relay\//, why: "relay" },
];

/**
 * Core paths that drop to the AI review tier when the diff only adds lines to them. A bug fix comes with a regression check
 * (the self-deploy rule), so treating every check-script edit as core sent each such fix to the user. Deleting or changing a
 * line can weaken the gate and stays core; added lines go to the reviewer, whose prompt already rejects a weakened check.
 */
// The check files, not the runner or what the checks share (scripts/check*.ts): added lines there can skip checks.
const APPEND_REVIEW_PATHS: RegExp[] = [/^scripts\/checks\/[\w-]+\.ts$/, /^src\/[\w/-]+\.check\.ts$/];

/**
 * Adaptive widening: core paths that may move down to the AI review tier once their area has a run of incident-free deploys.
 * The policy itself (src/supervisor/), approval and permission code, the build and the check script are not here and never
 * widen (an append-only check-script diff goes to review through APPEND_REVIEW_PATHS, not through a streak). Widening is earned per area from the deploy history and lost at once: one failed deploy (check, probe, crash loop)
 * or one discard of a change touching the area resets its streak to zero, so the next change there goes to the user again.
 */
const WIDENABLE_PATHS: RegExp[] = [/^src\/main\.ts$/, /^relay\/[\w./-]+\.(ts|json|toml)$/];
export const ADAPTIVE_MIN_STREAK = 5;
export const ADAPTIVE_MAX_LINES = 200;

/** The area a file counts toward: src/<dir>, a top-level src file, or the top-level directory. */
export function areaOf(file: string): string {
  const parts = file.split("/");
  if (parts[0] === "src") return parts.length > 2 ? `src/${parts[1]}` : file;
  return parts.length > 1 ? (parts[0] ?? file) : file;
}

/** A finished deploy as the streak sees it: the areas its stack touched and how it ended. */
export type AreaOutcome = { areas?: string[]; status: string; stage?: string };

/** Failures that say nothing about the change (the base moved, the supervisor restarted mid-deploy). */
const NEUTRAL_STAGES = new Set(["stale-base", "interrupted"]);

/**
 * Incident-free deploys in a row per area, from deploys newest first: succeeded counts up until the newest failed or
 * discarded deploy touching the area; superseded, closed, pending and neutral failures neither count nor reset.
 */
export function areaStreaks(newestFirst: AreaOutcome[]): Map<string, number> {
  const streaks = new Map<string, number>();
  const ended = new Set<string>();
  for (const d of newestFirst) {
    const incident = d.status === "discarded" || (d.status === "failed" && !NEUTRAL_STAGES.has(d.stage ?? ""));
    if (!incident && d.status !== "succeeded") continue;
    for (const area of new Set(d.areas ?? [])) {
      if (ended.has(area)) continue;
      if (incident) {
        ended.add(area);
        // 0, not absent: the area's newest outcome is an incident (cooldown), which no history at all is not.
        if (!streaks.has(area)) streaks.set(area, 0);
      } else streaks.set(area, (streaks.get(area) ?? 0) + 1);
    }
  }
  return streaks;
}

/**
 * lines: changed lines (added + deleted) of the whole diff; without it the middle tier is never offered.
 * streaks: incident-free deploys per area (areaStreaks); without it nothing widens.
 * tainted: external event types the requesting thread read (untrustedInputs); any of them sends the stack to the user.
 * appendOnly: files whose diff only adds lines (appendOnlyFiles); APPEND_REVIEW_PATHS among them count as ordinary source.
 */
export function classifyTier(files: string[], lines?: number, streaks?: Map<string, number>, tainted: string[] = [], appendOnly: string[] = []): ReviewTier {
  if (tainted.length > 0) return { tier: "human", files, blocking: files, tainted };
  const blocking = files.filter((file) => !AUTO_PATHS.some((re) => re.test(file)));
  if (files.length > 0 && blocking.length === 0) return { tier: "auto", files, blocking };
  const appended = (file: string) => appendOnly.includes(file) && APPEND_REVIEW_PATHS.some((re) => re.test(file));
  const fits = files.length > 0 && files.length <= REVIEW_MAX_FILES && lines !== undefined && lines <= REVIEW_MAX_LINES && !files.some((file) => file.includes(".."));
  const onReviewPaths = blocking.every((file) => REVIEW_PATHS.some((re) => re.test(file)) || WIDENABLE_PATHS.some((re) => re.test(file)) || appended(file));
  const core = files.filter((file) => CORE_PATHS.some((c) => c.re.test(file)) && !appended(file));
  // Cooldown (Amazon, 2026-03: after a run of high-blast-radius incidents, AI-assisted changes went back to a human sign-off):
  // an area whose newest deploy failed or was discarded gets the user once more; the next clean deploy there lifts it.
  const cooling = [...new Set(blocking.map(areaOf))].filter((area) => streaks?.get(area) === 0);
  if (cooling.length > 0) return { tier: "human", files, blocking, cooling };
  if (fits && onReviewPaths && core.length === 0) return { tier: "review", files, blocking };
  // Widened: every core file is widenable and its area has earned the streak, and the diff is small.
  if (fits && onReviewPaths && streaks !== undefined && lines !== undefined && lines <= ADAPTIVE_MAX_LINES && core.every((file) => WIDENABLE_PATHS.some((re) => re.test(file)))) {
    const areas = [...new Set(core.map(areaOf))];
    const streak = Math.min(...areas.map((area) => streaks.get(area) ?? 0));
    if (streak >= ADAPTIVE_MIN_STREAK) return { tier: "review", files, blocking, adaptive: { areas, streak } };
  }
  return { tier: "human", files, blocking };
}

/** One line for the approval message: which tier, and the core areas it touches. */
export function tierLine(t: ReviewTier): string {
  if (t.tainted !== undefined && t.tainted.length > 0) return `리뷰 등급: 사람(외부 입력을 읽은 스레드: ${t.tainted.join(", ")})`;
  if (t.tier === "auto") return "리뷰 등급: 자동(문서만)";
  if (t.cooling !== undefined && t.cooling.length > 0) return `리뷰 등급: 사람(직전 배포 실패·폐기 영역: ${t.cooling.join(", ")})`;
  if (t.tier === "review" && t.adaptive !== undefined) return `리뷰 등급: AI 리뷰(적응형: ${t.adaptive.areas.join(", ")} 연속 ${t.adaptive.streak}회 무사고), 안전 판정이면 자동 승인`;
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

/** Files the diff from base to sha only adds lines to (no deleted line, text only); empty when git cannot tell. */
export async function appendOnlyFiles(run: Runner, worktree: string, base: string | undefined, sha: string): Promise<string[]> {
  const r = await run("git", ["diff", "--numstat", "--no-renames", base ?? `${sha}^`, sha], worktree);
  if (r.code !== 0) return [];
  return r.output
    .split("\n")
    .map((line) => line.split("\t"))
    .filter(([added, deleted, file]) => file !== undefined && added !== "-" && deleted === "0" && Number(added) > 0)
    .map(([, , ...file]) => file.join("\t").trim());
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
After you approve, a deploy gate still runs typecheck, the check script and a startup probe, and a crash loop rolls back to the running version: do not spend findings on what those catch (type errors, a missing import). A logic error that makes the change not do what its messages say is still a finding and makes it unsafe, even when you expect a test in the diff to fail on it. Spend them on what they cannot see: behaviour that changes beyond the commit messages, a weakened permission or approval, data sent out or deleted, a prompt change that makes the agent act riskier. Style, naming, nitpicks and "could be cleaner" are not findings.
Answer only JSON: {"safe": true|false, "confidence": <0-10, how sure you are of the verdict>, "summary": "<one Korean sentence: what the change does>", "findings": ["<file:line - a concrete problem, in Korean>", ...]} with findings empty only when you see no problem.`;
}
