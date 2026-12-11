// A small prose linter for what send_message puts in front of the user, after Vale (vale.sh): a rule is a regex with a
// level and a message, and it runs on a scope, so code spans and links are not judged as prose. Only rules a regex can
// decide without reading the context live here (Markdown that Telegram does not render, local file paths); tone and
// length stay a judgement for the model. An error blocks the send once with the reason; sending the same text again is
// taken as a deliberate override (a false positive must never trap a reply).

export type LintHit = { rule: string; match: string; message: string };

type Rule = { id: string; scope: "prose" | "all"; pattern: RegExp; message: string };

const RULES: Rule[] = [
  { id: "markdown-bold", scope: "prose", pattern: /\*\*[^*\n]+\*\*/, message: "Markdown is not rendered on Telegram: use <b>…</b>." },
  { id: "markdown-code", scope: "prose", pattern: /`[^`\n]+`/, message: "Markdown is not rendered on Telegram: use <code>…</code>." },
  { id: "markdown-link", scope: "prose", pattern: /\[[^\]\n]+\]\((?:https?:)?[^)\s]+\)/, message: "Markdown links are not rendered: use <a href=\"…\">…</a>." },
  { id: "local-path", scope: "all", pattern: /(?:^|[\s(>"'])((?:\/Users\/|~\/|\/private\/|\/var\/folders\/)[^\s<"')]+)/, message: "Local file paths mean nothing to the user: name a public link or say it in words." },
  { id: "memory-path", scope: "all", pattern: /(?:^|[\s(>"'])((?:research|prepared|notes|memory|skills|private|stickers)\/[\w.\-/]*\.md)\b/, message: "Memory paths are not for the user: say \"기억해 뒀어\" or link a public page." },
];

/** The text with URLs removed (links are fine), and for prose also code and pre blocks (code is not prose). */
const scoped = (text: string, scope: Rule["scope"]): string => {
  let t = text.replace(/https?:\/\/[^\s<>"']+/g, " ");
  if (scope === "prose") t = t.replace(/<pre[\s>][\s\S]*?<\/pre>/gi, " ").replace(/<code>[\s\S]*?<\/code>/gi, " ");
  return t;
};

export const lintMessage = (text: string): LintHit[] => {
  const hits: LintHit[] = [];
  for (const rule of RULES) {
    const m = rule.pattern.exec(scoped(text, rule.scope));
    if (m) hits.push({ rule: rule.id, match: (m[1] ?? m[0]).trim(), message: rule.message });
  }
  return hits;
};

/** Remembers the last blocked text per thread so an identical resend goes through. */
export const createMessageLintGate = () => {
  let blocked: string | undefined;
  return (text: string): void => {
    const hits = lintMessage(text);
    if (hits.length === 0 || blocked === text) {
      blocked = undefined;
      return;
    }
    blocked = text;
    throw new Error(`Not sent (message lint): ${hits.map((h) => `${h.rule} "${h.match}": ${h.message}`).join(" ")} Fix it and send again; if this is a false positive, send the identical text again to override.`);
  };
};
