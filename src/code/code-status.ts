// What the tools say about code tasks, apart from running them (code-tasks.ts).
import type { CodeTask } from "./code-tasks.ts";

const REASON_CHARS = 300;

/** Finished rows a listing holds: the whole list outgrew what a tool result can carry, and what spills over is never read. */
const DONE_ROWS = 40;

/** What code_status answers: one task in full by id, else a short row per task, newest first (goals and review reports pile up over finished tasks): every unfinished one and the latest DONE_ROWS done. */
export function codeStatus(tasks: readonly Omit<CodeTask, "dir">[], id?: string): unknown {
  if (id !== undefined) {
    const task = tasks.find((t) => t.id === id);
    if (task === undefined) throw new Error(`no code task ${id}`);
    return task;
  }
  let done = 0;
  const shown = [...tasks].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).filter((t) => t.state !== "done" || ++done <= DONE_ROWS);
  const rows = shown.map((t) => ({
    id: t.id, threadId: t.threadId, repo: t.repo, title: t.title, state: t.state, base: t.base, branch: t.branch, startedAt: t.startedAt,
    finishedAt: t.finishedAt, kind: t.kind, of: t.of, pr: t.pr, costUsd: t.costUsd, rounds: t.rounds, goalMet: t.goalMet,
    ...(t.state === "done" ? {} : { goalCheck: t.goalCheck?.slice(0, REASON_CHARS) }),
    ...(t.state === "running" ? { progress: t.progress, activity: t.activity } : {}),
  }));
  return shown.length === tasks.length ? rows : [...rows, { olderDone: tasks.length - shown.length }];
}

/** The ship question's options; the first approves. */
export const SHIP_CHOICES = ["올려", "말아"] as const;
/** The cleanup question's options; the first approves. */
export const CLEANUP_CHOICES = ["지워", "둬"] as const;
