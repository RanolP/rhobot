// The mail tools: leaving a sender's list, and the mail secretary in training.
import { z } from "zod";
import type * as Secretary from "../../mail/secretary.ts";
import type * as Unsubscribe from "../../mail/unsubscribe.ts";
import type { OkfMemory } from "../../memory/okf.ts";
import type * as Tinker from "../../research/tinker.ts";
import { def, STR, type NeutralTool } from "../../threads/tool-def.ts";

/** A stored secret by its name. */
type Secret = (name: string) => Promise<string | undefined>;
type UnsubscribeHost = { load(): Promise<Pick<typeof Unsubscribe, "FASTMAIL_TOKEN_SECRET" | "unsubscribeInfo" | "unsubscribeOneClick">>; secret: Secret };

export const unsubscribeTool = ({ load, secret }: UnsubscribeHost): NeutralTool => def("mail_unsubscribe", "Standard unsubscribe for mail in the user's Fastmail box (the List-Unsubscribe header Fastmail's own Unsubscribe button reads). ids: Fastmail email ids (from search_email / mail.received). Without confirm: reports per email whether RFC 8058 one-click is offered (oneClick) and any other links; nothing is sent. With confirm: true (one id): does the one-click unsubscribe (a POST to the sender's link). Unsubscribing is the user's call: check first, ask with request_decision (one button per sender), and confirm only the ones the user picked. When oneClick is false, give the user the links instead (an https page may want clicks).", { ids: z.array(STR).min(1).max(20), confirm: z.boolean().optional() }, async ({ ids, confirm }) => {
  const m = await load();
  const deps = { token: () => secret(m.FASTMAIL_TOKEN_SECRET) };
  if (confirm !== true) return m.unsubscribeInfo(ids, deps);
  if (ids.length !== 1) throw new Error("confirm unsubscribes one email at a time: pass the one id the user picked");
  return m.unsubscribeOneClick(ids[0]!, deps);
});

type JudgeHost = {
  load(): Promise<Pick<typeof Secretary, "mailJudge" | "SECRETARY_NOTE" | "secretaryNote" | "secretaryScore">>;
  tinker(): Promise<Pick<typeof Tinker, "TINKER_KEY_SECRET" | "tinkerChat">>;
  secret: Secret;
  memory: OkfMemory;
};

export const mailJudgeTool = ({ load, tinker, secret, memory }: JudgeHost): NeutralTool => def("mail_judge", "The mail secretary in training (a small model on Tinker, an outside service): what it would do with one mail, and the record it learns from. id: the mail's id; feed: the service that sent it; title: the subject, then ` | ` and a few words of gist, with people's names, addresses, codes, keys, order and account numbers left out; work mail is never given. label: what was really done with the mail: 0 archived without a word, 1 archived and told in one line, 2 left in the inbox and told at once, 3 held to ask the user about; line: the sentence the user got (1 and 2); source: rule (a standing rule), user (the user chose or corrected it), model (your judgement). With label the mail is recorded with both answers; the same id again replaces it, which is how a user's correction is taught. Returns {model: {label, line} or {failed}, agreed}. Its answer is only compared for now: do not act on it. Without arguments: its score so far per answer.", { id: STR.optional(), feed: STR.optional(), title: STR.optional(), label: z.number().int().min(0).max(3).optional(), line: STR.optional(), source: z.enum(["rule", "user", "model"]).optional() }, async ({ id, feed, title, label, line, source }) => {
  const m = await load();
  if (id === undefined && feed === undefined && title === undefined && label === undefined) return m.secretaryScore(m.secretaryNote(memory.concept(m.SECRETARY_NOTE)?.body ?? "").rows);
  if (id === undefined || feed === undefined || title === undefined) throw new Error("mail_judge needs id, feed and title (or no arguments for the score)");
  const t = await tinker();
  const key = () => secret(t.TINKER_KEY_SECRET);
  return m.mailJudge({ memory, chat: (a) => t.tinkerChat({ key }, a) }, { id, feed, title, ...(label === undefined ? {} : { label }), ...(line === undefined ? {} : { line }), ...(source === undefined ? {} : { source }) });
});
