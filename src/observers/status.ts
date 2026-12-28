import type { AgendaItem } from "../drive/drive.ts";
import type { DeployRecord } from "../supervisor/state.ts";
import { kst } from "../scheduler/scheduler.ts";
import { parseWhen, wall, whenLabel } from "../todo/when.ts";

/**
 * The /status board (Muse's Goals tab, Duet's Tasks): what rhobot is tracking, built from state without a model call, so it
 * answers at once and costs nothing. Telegram HTML.
 */
export type RunningTask = { id: string; threadId: string; title: string; at: number };

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}…` : s);
const AGENDA_SHOWN = 8;

/** A stack layer as the log shows it. */
export type StackLayer = { sha: string; reason: string; stat?: string };

/**
 * A self-deploy stack as a commit log (newest layer on top, like git log --oneline): one line per layer, so the user reviews
 * layer by layer. mark: the sha of the layer being asked about, drawn as ●.
 */
export function stackLog(layers: readonly StackLayer[], options: { html?: boolean; mark?: string } = {}): string[] {
  const code = (s: string) => (options.html ? `<code>${s}</code>` : s);
  const text = (s: string) => (options.html ? esc(s) : s);
  return [...layers].reverse().map((l) => `${l.sha === options.mark ? "●" : "○"} ${code(l.sha.slice(0, 8))} ${text(l.reason)}${l.stat ? ` (${l.stat})` : ""}`);
}

/** A code task (src/code/code-tasks.ts) as the board shows it: running ones with their latest tool call. */
export type BoardCodeTask = { title: string; repo: string; state: string; startedAt: string; activity: readonly string[]; progress?: { text: string }; rounds?: number };

/**
 * The panel's 할 일 as the board shows it: the user's own to-dos (memory todo/, someday wishes apart) and the questions
 * threads wait on, so the Telegram menu button shows what is on the user's plate, not only what rhobot is doing.
 */
export type BoardTodos = { mine: readonly { title: string; someday?: boolean; when?: string }[]; asks: readonly { question: string }[] };

const TODO_SHOWN = 10;

function todoLines(todos: BoardTodos, at: number): string[] {
  const timed = (m: BoardTodos["mine"][number]) => {
    const when = m.when === undefined ? undefined : parseWhen(m.when);
    return when === undefined ? m.title : `${whenLabel(when, wall(at))} · ${m.title}`;
  };
  const now = todos.mine.filter((m) => m.someday !== true);
  const someday = todos.mine.filter((m) => m.someday === true);
  const lines: string[] = [];
  const section = (title: string, items: readonly string[]) => {
    if (items.length === 0) return;
    lines.push("", `<b>${title} ${items.length}개</b>`);
    for (const item of items.slice(0, TODO_SHOWN)) lines.push(`• ${esc(clip(item.split("\n")[0] ?? item, 80))}`);
    if (items.length > TODO_SHOWN) lines.push(`<i>외 ${items.length - TODO_SHOWN}개</i>`);
  };
  section("내가 할 것", now.map(timed));
  section("답할 것", todos.asks.map((a) => a.question));
  section("언젠가", someday.map((m) => m.title));
  return lines;
}

export function statusBoard(input: { agenda: readonly AgendaItem[]; tasks: readonly RunningTask[]; deploys: readonly DeployRecord[]; stacks?: readonly (readonly StackLayer[])[]; busyThreads?: number; code?: readonly BoardCodeTask[]; todos?: BoardTodos; now: number }): string {
  const waiting = input.deploys.filter((d) => d.status === "awaiting-approval");
  const deploying = input.deploys.filter((d) => d.status === "deploying");
  const coding = (input.code ?? []).filter((c) => c.state === "running");
  const lines: string[] = [`<b>진행 중 ${input.tasks.length + deploying.length + coding.length + (input.busyThreads ?? 0)}개, 너 필요한 거 ${waiting.length}개</b>`];
  if (input.todos !== undefined) lines.push(...todoLines(input.todos, input.now));
  if (coding.length > 0) {
    lines.push("", "<b>코딩 중</b>");
    for (const c of coding) {
      const mins = Math.max(1, Math.round((input.now - Date.parse(c.startedAt)) / 60_000));
      const last = c.activity.at(-1);
      lines.push(`• ${esc(clip(c.title, 60))} <i>(${esc(c.repo)}, ${mins}분째${c.rounds ? `, ${c.rounds + 1}회차` : ""})</i>${c.progress !== undefined ? `\n  ${esc(clip(c.progress.text, 200))}` : last === undefined ? "" : `\n  <code>${esc(clip(last, 80))}</code>`}`);
    }
  }
  if (input.stacks !== undefined && input.stacks.some((s) => s.length > 0)) {
    for (const stack of input.stacks.filter((s) => s.length > 0)) {
      lines.push("", `<b>승인 대기 스택 ${stack.length}층</b>`, ...stackLog(stack, { html: true }));
    }
  } else if (waiting.length > 0) {
    lines.push("", "<b>승인 대기 배포</b>");
    for (const d of waiting) lines.push(`• ${esc(clip(d.reason ?? d.sha?.slice(0, 7) ?? d.id, 90))}`);
  }
  if (deploying.length > 0) lines.push("", `<b>배포 중</b> ${deploying.map((d) => esc(clip(d.reason ?? d.id, 60))).join(", ")}`);
  if (input.tasks.length > 0) {
    lines.push("", "<b>백그라운드 작업</b>");
    for (const t of input.tasks) lines.push(`• ${esc(clip(t.title, 80))} <i>(${Math.max(1, Math.round((input.now - t.at) / 60_000))}분째)</i>`);
  }
  if (input.agenda.length > 0) {
    lines.push("", `<b>챙기는 일 ${input.agenda.length}개</b>`);
    for (const a of input.agenda.slice(0, AGENDA_SHOWN)) lines.push(`• ${esc(clip(a.what, 80))}${a.due === undefined ? "" : ` <i>(${kst(a.due).slice(5, 16).replace("T", " ")})</i>`}`);
    if (input.agenda.length > AGENDA_SHOWN) lines.push(`<i>외 ${input.agenda.length - AGENDA_SHOWN}개</i>`);
  }
  if (lines.length === 1) lines.push("지금 챙기는 일 없어.");
  return lines.join("\n");
}
