// What send_blocks may not carry. No imports: the Slack checks read this file, not every tool.

/** Blocks a Slack message cannot carry from here, each with what to do instead (docs.slack.dev/reference/block-kit/blocks). */
const NOT_IN_MESSAGES: Record<string, string> = {
  alert: "alert works only in modals and Home tabs; use a section with an emoji",
  auth_provider: "auth_provider works only in modals and Home tabs",
  file: "file cannot be posted by hand; send the file itself",
  video: "video needs a scope and unfurl domains the app does not have; send the link",
};

/** Why these blocks cannot go, or undefined: an unsupported type at any depth, or an id that would pass for a request_decision button. */
export function blocksRefusal(blocks: unknown): string | undefined {
  if (Array.isArray(blocks)) return blocks.map(blocksRefusal).find((r) => r !== undefined);
  if (typeof blocks !== "object" || blocks === null) return undefined;
  const b = blocks as Record<string, unknown>;
  const type = typeof b["type"] === "string" ? b["type"] : "";
  if (Object.hasOwn(NOT_IN_MESSAGES, type)) return NOT_IN_MESSAGES[type];
  if ([b["block_id"], b["action_id"]].some((id) => typeof id === "string" && id.startsWith("decision:"))) return "ids starting with decision: belong to request_decision; use another id";
  return blocksRefusal(Object.values(b));
}
