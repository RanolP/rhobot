/**
 * The mail secretary being taught: a LoRA on Tinker's free Inkling 2 Mini that answers one mail (service, subject and gist) with what to do
 * and the line to tell the user. For now it runs beside the thread that handles the mail: every handled mail becomes a row of the live
 * note with what was done and what the model would have done, so the note is both its score on mail it never saw and the next training set.
 * The note also names the checkpoint and holds its instruction, so a retrained model takes over without a deploy.
 */
import type { OkfMemory } from "../memory/okf.ts";
import type { TinkerMessage } from "../research/tinker.ts";

export const SECRETARY_NOTE = "research/experiments/tinker-mail-secretary/live.md";

export type MailRow = { id: string; feed: string; title: string; label: number; source: string; line?: string; pred?: number; predLine?: string; at: string };
export type SecretaryDeps = { memory: OkfMemory; chat: (args: { checkpoint: string; messages: TinkerMessage[]; max_tokens: number; temperature: number }) => Promise<{ content: string }>; now?: () => Date };

/** What must not reach Tinker or the note whatever the thread wrote: mail addresses, links, and digit runs (codes, phones, accounts, receipts). */
export function privateBits(text: string): string[] {
  const out: string[] = [];
  if (/[\w.+-]+@[\w-]+(\.[\w-]+)*\.[A-Za-z]{2,}/.test(text)) out.push("a mail address");
  if (/https?:\/\//i.test(text)) out.push("a link");
  if (/\d(?:[ -]?\d){5,}/.test(text.replace(/\d{4}-\d{2}-\d{2}/g, ""))) out.push("a long number");
  return out;
}

/** The answer format the training script teaches: the label, then the user's line on the next line when there is one. */
export function parseAnswer(content: string): { label?: number; line?: string } {
  const m = /^\s*([0-3])\b[^\S\n]*(?:\n([\s\S]*))?$/.exec(content);
  if (!m) return {};
  const line = m[2]?.trim();
  return { label: Number(m[1]), ...(line ? { line } : {}) };
}

const FENCE = /```jsonl\n([\s\S]*?)```/;

export function secretaryNote(body: string): { checkpoint?: string; system?: string; rows: MailRow[] } {
  const checkpoint = /^checkpoint: (tinker:\/\/\S+)$/m.exec(body)?.[1];
  const system = /```system\n([\s\S]*?)\n```/.exec(body)?.[1];
  const rows = (FENCE.exec(body)?.[1] ?? "").split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as MailRow);
  return { ...(checkpoint ? { checkpoint } : {}), ...(system ? { system } : {}), rows };
}

/** Per label the model gave: how often the handling agreed, and the mails it got wrong. A label it is always right on is one it can be trusted with. */
export function secretaryScore(rows: MailRow[]): Record<string, unknown> {
  const judged = rows.filter((r) => r.pred !== undefined);
  return {
    rows: rows.length,
    judged: judged.length,
    byAnswer: Object.fromEntries([0, 1, 2, 3].map((p) => {
      const mine = judged.filter((r) => r.pred === p);
      return [p, { n: mine.length, right: mine.filter((r) => r.label === p).length, wrong: mine.filter((r) => r.label !== p).map((r) => `${r.feed} | ${r.title} (${r.label})`) }];
    })),
    // The costly error: a mail the user had to see that the model would have put away without a word.
    silentlyLost: judged.filter((r) => r.label === 2 && r.pred === 0).map((r) => `${r.feed} | ${r.title}`),
  };
}

export async function mailJudge(deps: SecretaryDeps, args: { id: string; feed: string; title: string; label?: number; line?: string; source?: string }): Promise<Record<string, unknown>> {
  const leaks = privateBits([args.feed, args.title, args.line ?? ""].join("\n"));
  if (leaks.length > 0) throw new Error(`mail_judge refused: ${leaks.join(", ")} would leave for Tinker. Write the subject and gist without it`);
  const body = () => {
    const note = deps.memory.concept(SECRETARY_NOTE);
    if (note === undefined) throw new Error(`no ${SECRETARY_NOTE}: it holds the checkpoint, the instruction and the rows`);
    return note.body;
  };
  const { checkpoint, system, rows } = secretaryNote(body());
  const before = rows.find((r) => r.id === args.id);
  let pred: { label?: number; line?: string } = before?.pred === undefined ? {} : { label: before.pred, ...(before.predLine ? { line: before.predLine } : {}) };
  let failed: string | undefined;
  if (pred.label === undefined) {
    if (checkpoint === undefined || system === undefined) failed = "the note names no checkpoint or instruction yet";
    else {
      try {
        const { content } = await deps.chat({ checkpoint, messages: [{ role: "system", content: system }, { role: "user", content: `feed: ${args.feed}\ntitle: ${args.title}` }], max_tokens: 300, temperature: 0 });
        pred = parseAnswer(content);
        if (pred.label === undefined) failed = `unreadable answer: ${content.slice(0, 120)}`;
      } catch (error) {
        // The handling is worth keeping as a training row even when the model is down; the answer says so.
        failed = error instanceof Error ? error.message : String(error);
      }
    }
  }
  const model = { ...(pred.label === undefined ? {} : { label: pred.label }), ...(pred.line ? { line: pred.line } : {}), ...(failed ? { failed } : {}) };
  if (args.label === undefined) return { model };
  const row: MailRow = {
    id: args.id, feed: args.feed, title: args.title, label: args.label, source: args.source ?? "model", ...(args.line ? { line: args.line } : {}),
    ...(pred.label === undefined ? {} : { pred: pred.label }), ...(pred.line ? { predLine: pred.line } : {}), at: before?.at ?? (deps.now ?? (() => new Date()))().toISOString(),
  };
  // Read again: another mail may have been recorded while the model answered.
  const fence = FENCE.exec(body())?.[0];
  if (fence === undefined) throw new Error(`${SECRETARY_NOTE} has no jsonl fence to record in`);
  const kept = secretaryNote(fence).rows.filter((r) => r.id !== args.id);
  deps.memory.patch(SECRETARY_NOTE, fence, `\`\`\`jsonl\n${[...kept, row].map((r) => JSON.stringify(r)).join("\n")}\n\`\`\``);
  return { model, recorded: true, ...(pred.label === undefined ? {} : { agreed: pred.label === args.label }) };
}
