// A small prose linter for what send_message puts in front of the user, after Vale (vale.sh): a rule is a regex with a
// level and a message, and it runs on a scope, so code spans and links are not judged as prose. Only rules a regex can
// decide without reading the context live here (Markdown that Telegram does not render, bare local file paths; a path
// put inside <code> or <pre> is shown on purpose and passes); tone and
// length stay a judgement for the model. An error blocks the send once with the reason; sending the same text again is
// taken as a deliberate override (a false positive must never trap a reply).

export type LintHit = { rule: string; match: string; message: string };

// prose: code, pre and URLs removed; markup: code and pre removed but URLs kept (a Markdown link is made of one); all: URLs removed.
type Rule = { id: string; scope: "prose" | "markup" | "all"; pattern: RegExp; message: string };

const RULES: Rule[] = [
  { id: "markdown-bold", scope: "prose", pattern: /\*\*[^*\n]+\*\*/, message: "Markdown is not rendered on Telegram: use <b>…</b>." },
  { id: "markdown-code", scope: "prose", pattern: /`[^`\n]+`/, message: "Markdown is not rendered on Telegram: use <code>…</code>." },
  { id: "markdown-link", scope: "markup", pattern: /\[[^\]\n]+\]\((?:https?:)?[^)\s]+\)/, message: "Markdown links are not rendered: use <a href=\"…\">…</a>." },
  { id: "local-path", scope: "prose", pattern: /(?:^|[\s(>"'])((?:\/Users\/|~\/|\/private\/|\/var\/folders\/)[^\s<"')]+)/, message: "Local file paths mean nothing to the user: name a public link or say it in words." },
  { id: "memory-path", scope: "prose", pattern: /(?:^|[\s(>"'])((?:research|prepared|notes|memory|skills|private|stickers)\/[\w.\-/]*\.md)\b/, message: "Memory paths are not for the user: say \"기억해 뒀어\" or link a public page." },
];

/** The text with URLs removed (links are fine), and for prose also code and pre blocks (code is not prose). */
const scoped = (text: string, scope: Rule["scope"]): string => {
  let t = scope === "markup" ? text : text.replace(/https?:\/\/[^\s<>"']+/g, " ");
  if (scope !== "all") t = t.replace(/<pre[\s>][\s\S]*?<\/pre>/gi, " ").replace(/<code>[\s\S]*?<\/code>/gi, " ");
  return t;
};

/** markdown: the destination renders Markdown (Discord), so the Markdown rules, which only guard Telegram's HTML, are skipped. */
export const lintMessage = (text: string, markdown = false): LintHit[] => {
  const hits: LintHit[] = [];
  for (const rule of RULES) {
    if (markdown && rule.id.startsWith("markdown-")) continue;
    const m = rule.pattern.exec(scoped(text, rule.scope));
    if (m) hits.push({ rule: rule.id, match: (m[1] ?? m[0]).trim(), message: rule.message });
  }
  return hits;
};

// Kept at module level, keyed by thread: some backends (Codex) rebuild the tool catalog on every call, so state held in
// the gate's closure would be lost and the override could never fire.
const blockedByThread = new Map<string, string>();

/** Remembers the last blocked text per thread so an identical resend goes through. */
export const createMessageLintGate = (threadId: string = "") => {
  return (text: string, markdown = false): void => {
    const hits = lintMessage(text, markdown);
    if (hits.length === 0 || blockedByThread.get(threadId) === text) {
      blockedByThread.delete(threadId);
      return;
    }
    blockedByThread.set(threadId, text);
    throw new Error(`Not sent (message lint): ${hits.map((h) => `${h.rule} "${h.match}": ${h.message}`).join(" ")} Fix it and send again; if this is a false positive, send the identical text again to override.`);
  };
};
